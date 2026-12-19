// Routecast backend — one Node process: API, media files, dashboard and player hosting.
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import bcrypt from 'bcryptjs';
import { SignJWT, jwtVerify } from 'jose';
import nodemailer from 'nodemailer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { openDb, getSettings } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

// ---------- config ----------
const env = process.env;
const DATA_DIR = path.resolve(env.DATA_DIR || path.join(ROOT, 'backend', 'data'));
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const DOCS_DIR = path.join(DATA_DIR, 'docs');   // bus papers: never served publicly
const DASHBOARD_DIR = path.resolve(env.DASHBOARD_DIR || path.join(ROOT, 'dashboard', 'dist'));
const PLAYER_DIR = path.resolve(env.PLAYER_DIR || path.join(ROOT, 'player'));
const WEBSITE_DIR = env.WEBSITE_DIR ? path.resolve(env.WEBSITE_DIR) : null; // only for local testing
const PORT = Number(env.PORT || 8090);
const HOST = env.HOST || '127.0.0.1';
const ALLOWED_ORIGINS = (env.ALLOWED_ORIGINS || 'https://routecast.in,https://www.routecast.in')
  .split(',').map((s) => s.trim()).filter(Boolean);
const NOTIFY_EMAIL = env.NOTIFY_EMAIL || 'hello@routecast.in';
const PUBLIC_APP_URL = (env.PUBLIC_APP_URL || 'https://app.routecast.in').replace(/\/$/, '');
const SUMMARY_TO = (env.SUMMARY_TO || '').trim();   // comma-separated; the daily summary email goes here
const TZ = 'Asia/Kolkata';

fs.mkdirSync(MEDIA_DIR, { recursive: true });
fs.mkdirSync(DOCS_DIR, { recursive: true });
const db = openDb(DATA_DIR);

// JWT secret: from env, else generated once and kept in the data folder.
function loadSecret() {
  if (env.JWT_SECRET) return env.JWT_SECRET;
  const f = path.join(DATA_DIR, '.jwt-secret');
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(48).toString('hex'), { mode: 0o600 });
  return fs.readFileSync(f, 'utf8').trim();
}
const JWT_KEY = new TextEncoder().encode(loadSecret());

const mailer = env.SMTP_HOST
  ? nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: Number(env.SMTP_PORT || 465),
      secure: Number(env.SMTP_PORT || 465) === 465,
      auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    })
  : null;

// ---------- helpers ----------
const todayIST = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date()); // YYYY-MM-DD
// Indian mobile numbers are stored as +91 and ten digits, so the owner can log in typing it any way.
function normPhone(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? '+91' + d : null;
}
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const newKey = () => 'rc_' + crypto.randomBytes(18).toString('base64url');
const one = (sql, ...a) => db.prepare(sql).get(...a);
const all = (sql, ...a) => db.prepare(sql).all(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);

function httpError(code, message) {
  const e = new Error(message);
  e.statusCode = code;
  return e;
}

function haversineM(lat1, lng1, lat2, lng2) {
  const R = 6371000, toR = (d) => (d * Math.PI) / 180;
  const dLat = toR(lat2 - lat1), dLng = toR(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toR(lat1)) * Math.cos(toR(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function mediaUrl(file) {
  return file ? `/media/${file}` : null;
}

// ---------- app ----------
const app = Fastify({
  logger: { level: env.LOG_LEVEL || 'info' },
  bodyLimit: 5 * 1024 * 1024,
  trustProxy: true,
});

await app.register(cors, {
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);
    cb(null, ALLOWED_ORIGINS.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin));
  },
});
await app.register(rateLimit, { global: false });
await app.register(multipart, { limits: { fileSize: 300 * 1024 * 1024, files: 1 } });

app.setErrorHandler((err, req, reply) => {
  const code = err.statusCode || 500;
  if (code >= 500) req.log.error(err);
  reply.code(code).send({ error: code >= 500 ? 'Server error' : err.message });
});

// ---------- auth ----------
async function signToken(user) {
  return new SignJWT({ uid: user.id, role: user.role })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('14d')
    .sign(JWT_KEY);
}

async function requireUser(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) throw httpError(401, 'Please log in');
  try {
    const { payload } = await jwtVerify(token, JWT_KEY);
    const user = one('SELECT id, email, name, role FROM users WHERE id = ?', payload.uid);
    if (!user) throw new Error('gone');
    req.user = user;
  } catch {
    throw httpError(401, 'Session expired, please log in again');
  }
}

function requireRole(...roles) {
  return async (req) => {
    if (!roles.includes(req.user.role)) throw httpError(403, 'Not allowed for your role');
  };
}

async function requireScreen(req) {
  const key = req.headers['x-device-key'] || req.query.key;
  const screen = key ? one('SELECT * FROM screens WHERE device_key = ?', String(key)) : null;
  if (!screen) throw httpError(401, 'Unknown screen key');
  req.screen = screen;
}

app.post('/api/auth/login', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
  const { email, password } = req.body || {};
  const user = email ? one('SELECT * FROM users WHERE email = ?', String(email).trim()) : null;
  if (!user || !bcrypt.compareSync(String(password || ''), user.password_hash)) {
    throw httpError(401, 'Wrong email or password');
  }
  return { token: await signToken(user), user: { id: user.id, email: user.email, name: user.name, role: user.role } };
});

// ---------- generic CRUD ----------
// fields: writable columns. filters: allowed ?query filters.
const RESOURCES = {
  routes: { table: 'routes', fields: ['code', 'name', 'notes'], order: 'code', roles: ['admin', 'tech', 'sales'] },
  stops: {
    table: 'stops', fields: ['route_id', 'seq', 'name_en', 'name_ml', 'lat', 'lng', 'radius_m'],
    filters: ['route_id'], order: 'route_id, seq', roles: ['admin', 'tech'],
  },
  buses: {
    table: 'buses', fields: ['reg_no', 'name', 'route_id', 'owner_name', 'owner_phone', 'status', 'notes', 'tracker_imei',
      'owner_id', 'rent_month', 'live_date', 'wifi_ssid', 'wifi_password',
      'make_model', 'seats', 'permit_no', 'permit_valid_to', 'contact_name', 'contact_phone'],
    filters: ['route_id', 'status', 'owner_id'], order: 'reg_no', roles: ['admin', 'tech', 'sales'],
  },
  screens: { table: 'screens', fields: ['bus_id', 'label'], filters: ['bus_id'], order: 'label', roles: ['admin', 'tech'] },
  advertisers: {
    table: 'advertisers', fields: ['name', 'contact_name', 'phone', 'email', 'business_type', 'lat', 'lng', 'notes'],
    order: 'name', roles: ['admin', 'sales'],
  },
  creatives: {
    table: 'creatives', fields: ['advertiser_id', 'title', 'duration_s', 'is_house', 'active'],
    filters: ['advertiser_id', 'is_house'], order: 'id DESC', roles: ['admin', 'sales'],
  },
  bookings: {
    table: 'bookings',
    fields: ['advertiser_id', 'creative_id', 'tier', 'bus_id', 'route_id', 'stop_id', 'sponsor_line',
      'start_date', 'end_date', 'price_month', 'status', 'notes'],
    filters: ['advertiser_id', 'status', 'tier', 'bus_id', 'route_id'], order: 'start_date DESC, id DESC',
    roles: ['admin', 'sales'],
  },
  songs: { table: 'songs', fields: ['title', 'active'], order: 'id', roles: ['admin', 'sales', 'tech'] },
  owners: { table: 'owners', fields: ['name', 'phone', 'email'], order: 'name', roles: ['admin', 'sales'] },
  rent_payments: {
    table: 'rent_payments', fields: ['bus_id', 'month', 'amount', 'paid_on', 'reference', 'notes'],
    filters: ['bus_id'], order: 'month DESC, id DESC', roles: ['admin'],
  },
  wifi_signups: { table: 'wifi_signups', fields: [], filters: ['bus_id', 'route_id'], order: 'id DESC', roles: ['admin', 'sales'] },
  enquiries: { table: 'enquiries', fields: ['status'], filters: ['status', 'kind'], order: 'id DESC', roles: ['admin', 'sales'] },
};

function pick(body, fields) {
  const out = {};
  for (const f of fields) if (body && Object.prototype.hasOwnProperty.call(body, f)) {
    let v = body[f];
    if (v === '') v = null;
    out[f] = v;
  }
  return out;
}

const readable = (role, r) => r.roles.includes(role) || role === 'admin';

for (const [name, r] of Object.entries(RESOURCES)) {
  const base = `/api/admin/${name}`;
  const guard = { preHandler: [requireUser] };
  const canWrite = async (req) => { if (!readable(req.user.role, r)) throw httpError(403, 'Not allowed for your role'); };

  app.get(base, guard, async (req) => {
    const where = [], args = [];
    for (const f of r.filters || []) if (req.query[f] !== undefined && req.query[f] !== '') { where.push(`${f} = ?`); args.push(req.query[f]); }
    const sql = `SELECT * FROM ${r.table}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY ${r.order} LIMIT 2000`;
    return decorate(name, all(sql, ...args));
  });

  app.get(`${base}/:id`, guard, async (req) => {
    const row = one(`SELECT * FROM ${r.table} WHERE id = ?`, req.params.id);
    if (!row) throw httpError(404, 'Not found');
    return decorate(name, [row])[0];
  });

  if (name !== 'creatives' && name !== 'screens' && name !== 'songs') {
    app.post(base, { preHandler: [requireUser, canWrite] }, async (req, reply) => {
      const data = pick(req.body, r.fields);
      validate(name, data, null);
      const cols = Object.keys(data);
      if (!cols.length) throw httpError(400, 'Nothing to save');
      const res = run(`INSERT INTO ${r.table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, ...cols.map((c) => data[c]));
      reply.code(201);
      return decorate(name, [one(`SELECT * FROM ${r.table} WHERE id = ?`, res.lastInsertRowid)])[0];
    });
  }

  app.patch(`${base}/:id`, { preHandler: [requireUser, canWrite] }, async (req) => {
    const existing = one(`SELECT * FROM ${r.table} WHERE id = ?`, req.params.id);
    if (!existing) throw httpError(404, 'Not found');
    const data = pick(req.body, r.fields);
    validate(name, data, existing);
    const cols = Object.keys(data);
    if (cols.length) run(`UPDATE ${r.table} SET ${cols.map((c) => `${c} = ?`).join(',')} WHERE id = ?`, ...cols.map((c) => data[c]), req.params.id);
    return decorate(name, [one(`SELECT * FROM ${r.table} WHERE id = ?`, req.params.id)])[0];
  });

  app.delete(`${base}/:id`, { preHandler: [requireUser, canWrite] }, async (req) => {
    const row = one(`SELECT * FROM ${r.table} WHERE id = ?`, req.params.id);
    if (!row) throw httpError(404, 'Not found');
    run(`DELETE FROM ${r.table} WHERE id = ?`, req.params.id);
    if ((name === 'creatives' || name === 'songs') && row.file) fs.rm(path.join(MEDIA_DIR, row.file), { force: true }, () => {});
    return { ok: true };
  });
}

function decorate(name, rows) {
  if (name === 'creatives' || name === 'songs') return rows.map((r) => ({ ...r, url: mediaUrl(r.file) }));
  if (name === 'stops') return rows.map((r) => ({ ...r, audio_url: mediaUrl(r.audio_file) }));
  if (name === 'owners') return rows.map(({ password_hash, ...r }) => ({ ...r, has_password: Boolean(password_hash) }));
  if (name === 'screens') {
    const now = Date.now();
    return rows.map((r) => ({
      ...r,
      online: r.last_seen ? now - Date.parse(r.last_seen + 'Z') < 5 * 60 * 1000 : false,
      status: r.status_json ? safeJson(r.status_json) : null,
    }));
  }
  return rows;
}

function safeJson(s) { try { return JSON.parse(s); } catch { return null; } }

// ---------- validation ----------
function validate(name, d, existing) {
  const m = { ...(existing || {}), ...d };
  const need = (f, label) => { if (m[f] === undefined || m[f] === null || m[f] === '') throw httpError(400, `${label} is required`); };
  if (name === 'routes') { need('code', 'Route number'); need('name', 'Route name'); }
  if (name === 'stops') {
    need('route_id', 'Route'); need('name_en', 'Stop name'); need('lat', 'Latitude'); need('lng', 'Longitude');
    if (m.seq === undefined || m.seq === null) {
      const r = one('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM stops WHERE route_id = ?', m.route_id);
      d.seq = r.n;
    }
  }
  if (name === 'buses') { need('reg_no', 'Registration number'); if (d.reg_no) d.reg_no = String(d.reg_no).toUpperCase().replace(/\s+/g, ' ').trim(); }
  if (name === 'advertisers') need('name', 'Advertiser name');
  if (name === 'buses') {
    if (d.live_date !== undefined && d.live_date !== null && !isDate(d.live_date)) throw httpError(400, 'Go-live date must be YYYY-MM-DD');
    if (d.rent_month !== undefined) d.rent_month = Math.max(0, Math.round(Number(d.rent_month) || 0));
    if (d.owner_id && !one('SELECT id FROM owners WHERE id = ?', d.owner_id)) throw httpError(400, 'Owner not found');
  }
  if (name === 'owners') {
    need('name', 'Owner name'); need('phone', 'Phone number');
    if (d.phone !== undefined) {
      d.phone = normPhone(d.phone);
      if (!d.phone) throw httpError(400, 'Give a 10-digit mobile number');
      const dup = one('SELECT id FROM owners WHERE phone = ?', d.phone);
      if (dup && dup.id !== existing?.id) throw httpError(409, 'Another owner already has that number');
    }
  }
  if (name === 'rent_payments') {
    need('bus_id', 'Bus'); need('month', 'Month'); need('amount', 'Amount'); need('paid_on', 'Paid on');
    if (!/^\d{4}-\d{2}$/.test(String(m.month))) throw httpError(400, 'Month must be YYYY-MM');
    if (!isDate(m.paid_on)) throw httpError(400, 'Paid on must be YYYY-MM-DD');
    if (!existing && one('SELECT id FROM rent_payments WHERE bus_id = ? AND month = ?', m.bus_id, m.month)) throw httpError(409, 'Rent for that month is already recorded');
  }
  if (name === 'bookings') {
    need('advertiser_id', 'Advertiser'); need('tier', 'Tier'); need('start_date', 'Start date'); need('end_date', 'End date');
    if (!isDate(m.start_date) || !isDate(m.end_date)) throw httpError(400, 'Dates must be YYYY-MM-DD');
    if (m.end_date < m.start_date) throw httpError(400, 'End date is before start date');
    if (m.tier === 'sponsor') { need('stop_id', 'Stop'); need('sponsor_line', 'Sponsor line'); }
    else need('creative_id', 'Ad creative');
    if (m.creative_id) {
      const c = one('SELECT advertiser_id FROM creatives WHERE id = ?', m.creative_id);
      if (!c) throw httpError(400, 'Creative not found');
      if (c.advertiser_id && Number(c.advertiser_id) !== Number(m.advertiser_id)) throw httpError(400, 'That creative belongs to another advertiser');
    }
    if (m.price_month === undefined || m.price_month === null) {
      const s = getSettings(db);
      d.price_month = Number(m.tier === 'premium' ? s.premium_price : m.tier === 'standard' ? s.standard_price : 0);
    }
    if ((m.status || 'active') === 'active' && m.tier !== 'sponsor') checkCapacity(m, existing?.id);
  }
}

// Which buses does a booking cover?
function busesFor(b) {
  if (b.bus_id) return all("SELECT id, reg_no FROM buses WHERE id = ?", b.bus_id);
  if (b.route_id) return all("SELECT id, reg_no FROM buses WHERE route_id = ? AND status = 'active'", b.route_id);
  return all("SELECT id, reg_no FROM buses WHERE status = 'active'");
}

function usedSlots(busId, tier, start, end, excludeId) {
  const bus = one('SELECT route_id FROM buses WHERE id = ?', busId);
  return one(
    `SELECT COUNT(*) AS n FROM bookings
     WHERE status = 'active' AND tier = ? AND start_date <= ? AND end_date >= ? AND id IS NOT ?
       AND (bus_id = ? OR (bus_id IS NULL AND route_id = ?) OR (bus_id IS NULL AND route_id IS NULL))`,
    tier, end, start, excludeId ?? null, busId, bus?.route_id ?? -1,
  ).n;
}

function checkCapacity(b, excludeId) {
  const s = getSettings(db);
  const cap = Number(b.tier === 'premium' ? s.premium_slots_per_bus : s.standard_slots_per_bus);
  const full = busesFor(b).filter((bus) => usedSlots(bus.id, b.tier, b.start_date, b.end_date, excludeId) >= cap);
  if (full.length) {
    throw httpError(409, `No ${b.tier} slots left on ${full.map((x) => x.reg_no).join(', ')} for those dates`);
  }
}

// ---------- creatives upload ----------
const MIME_OK = /^(image\/(jpeg|png|webp|gif)|video\/(mp4|webm))$/;

async function saveUpload(part, allow, dir = MEDIA_DIR) {
  if (!allow.test(part.mimetype)) throw httpError(400, `File type ${part.mimetype} isn't supported`);
  const ext = (path.extname(part.filename || '') || '').toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 6);
  const file = `${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}${ext}`;
  await pipeline(part.file, fs.createWriteStream(path.join(dir, file)));
  if (part.file.truncated) { fs.rmSync(path.join(dir, file), { force: true }); throw httpError(413, 'File too large'); }
  return { file, mime: part.mimetype, name: String(part.filename || '').slice(0, 120) };
}

async function readMultipart(req, allow, dir) {
  const fields = {}; let saved = null;
  for await (const part of req.parts()) {
    if (part.type === 'file') saved = await saveUpload(part, allow, dir);
    else fields[part.fieldname] = part.value;
  }
  return { fields, saved };
}

app.post('/api/admin/creatives', { preHandler: [requireUser, requireRole('admin', 'sales')] }, async (req, reply) => {
  const { fields, saved } = await readMultipart(req, MIME_OK);
  if (!saved) throw httpError(400, 'Choose an image or video file');
  const isHouse = fields.is_house === '1' || fields.is_house === 'true' ? 1 : 0;
  if (!isHouse && !fields.advertiser_id) { fs.rmSync(path.join(MEDIA_DIR, saved.file), { force: true }); throw httpError(400, 'Advertiser is required'); }
  const s = getSettings(db);
  const res = run(
    'INSERT INTO creatives (advertiser_id, title, file, mime, duration_s, is_house) VALUES (?,?,?,?,?,?)',
    isHouse ? null : Number(fields.advertiser_id), fields.title || 'Untitled', saved.file, saved.mime,
    Number(fields.duration_s) || Number(s.default_image_seconds) || 15, isHouse,
  );
  reply.code(201);
  return decorate('creatives', [one('SELECT * FROM creatives WHERE id = ?', res.lastInsertRowid)])[0];
});

app.post('/api/admin/stops/:id/audio', { preHandler: [requireUser, requireRole('admin', 'tech')] }, async (req) => {
  const stop = one('SELECT * FROM stops WHERE id = ?', req.params.id);
  if (!stop) throw httpError(404, 'Stop not found');
  const { saved } = await readMultipart(req, /^audio\/(mpeg|mp3|mp4|aac|ogg|wav|x-wav|webm)$/);
  if (!saved) throw httpError(400, 'Choose an audio file');
  if (stop.audio_file) fs.rm(path.join(MEDIA_DIR, stop.audio_file), { force: true }, () => {});
  run('UPDATE stops SET audio_file = ? WHERE id = ?', saved.file, stop.id);
  return decorate('stops', [one('SELECT * FROM stops WHERE id = ?', stop.id)])[0];
});

// ---------- songs ----------
const SONG_OK = /^(audio\/(mpeg|mp3|mp4|x-m4a|m4a|aac|ogg|wav|x-wav|webm)|video\/(mp4|webm))$/;
app.post('/api/admin/songs', { preHandler: [requireUser] }, async (req, reply) => {
  const { fields, saved } = await readMultipart(req, SONG_OK);
  if (!saved) throw httpError(400, 'Choose a song file (MP3, M4A or MP4)');
  const mime = /m4a/.test(saved.mime) ? 'audio/mp4' : saved.mime === 'audio/mp3' ? 'audio/mpeg' : saved.mime;
  const res = run('INSERT INTO songs (title, file, mime) VALUES (?,?,?)', String(fields.title || '').trim() || 'Untitled', saved.file, mime);
  reply.code(201);
  return decorate('songs', [one('SELECT * FROM songs WHERE id = ?', res.lastInsertRowid)])[0];
});

// Ask one screen to play a test sound. It picks this up with its next position check (every 2 s) and reports back.
const screenCmd = new Map();
app.post('/api/admin/screens/:id/sound-test', { preHandler: [requireUser] }, async (req) => {
  const scr = one('SELECT id FROM screens WHERE id = ?', req.params.id);
  if (!scr) throw httpError(404, 'Screen not found');
  const cmd = `sound-test:${Date.now()}`;
  screenCmd.set(scr.id, { cmd, at: Date.now() });
  return { ok: true, cmd };
});

app.post('/api/admin/stops/reorder', { preHandler: [requireUser, requireRole('admin', 'tech')] }, async (req) => {
  const ids = (req.body?.ids || []).map(Number);
  db.exec('BEGIN');
  try { ids.forEach((id, i) => run('UPDATE stops SET seq = ? WHERE id = ?', i + 1, id)); db.exec('COMMIT'); }
  catch (e) { db.exec('ROLLBACK'); throw e; }
  return { ok: true };
});

// ---------- screens ----------
app.post('/api/admin/screens', { preHandler: [requireUser, requireRole('admin', 'tech')] }, async (req, reply) => {
  const { label, bus_id } = req.body || {};
  if (!label) throw httpError(400, 'Label is required');
  const res = run('INSERT INTO screens (label, bus_id, device_key) VALUES (?,?,?)', label, bus_id || null, newKey());
  reply.code(201);
  return decorate('screens', [one('SELECT * FROM screens WHERE id = ?', res.lastInsertRowid)])[0];
});

app.post('/api/admin/screens/:id/rotate-key', { preHandler: [requireUser, requireRole('admin', 'tech')] }, async (req) => {
  run('UPDATE screens SET device_key = ? WHERE id = ?', newKey(), req.params.id);
  return decorate('screens', [one('SELECT * FROM screens WHERE id = ?', req.params.id)])[0];
});

// ---------- users ----------
app.get('/api/admin/users', { preHandler: [requireUser, requireRole('admin')] }, async () =>
  all('SELECT id, email, name, role, created_at FROM users ORDER BY name'));

app.post('/api/admin/users', { preHandler: [requireUser, requireRole('admin')] }, async (req, reply) => {
  const { email, name, role = 'sales', password } = req.body || {};
  if (!email || !name || !password) throw httpError(400, 'Email, name and password are required');
  if (String(password).length < 8) throw httpError(400, 'Password needs at least 8 characters');
  if (one('SELECT id FROM users WHERE email = ?', email)) throw httpError(409, 'That email already has an account');
  const res = run('INSERT INTO users (email, name, role, password_hash) VALUES (?,?,?,?)', email.trim(), name, role, bcrypt.hashSync(password, 10));
  reply.code(201);
  return one('SELECT id, email, name, role FROM users WHERE id = ?', res.lastInsertRowid);
});

app.patch('/api/admin/users/:id', { preHandler: [requireUser, requireRole('admin')] }, async (req) => {
  const { name, role, password } = req.body || {};
  if (name) run('UPDATE users SET name = ? WHERE id = ?', name, req.params.id);
  if (role) run('UPDATE users SET role = ? WHERE id = ?', role, req.params.id);
  if (password) {
    if (String(password).length < 8) throw httpError(400, 'Password needs at least 8 characters');
    run('UPDATE users SET password_hash = ? WHERE id = ?', bcrypt.hashSync(password, 10), req.params.id);
  }
  return one('SELECT id, email, name, role FROM users WHERE id = ?', req.params.id);
});

app.delete('/api/admin/users/:id', { preHandler: [requireUser, requireRole('admin')] }, async (req) => {
  if (Number(req.params.id) === req.user.id) throw httpError(400, "You can't delete yourself");
  run('DELETE FROM users WHERE id = ?', req.params.id);
  return { ok: true };
});

app.get('/api/admin/me', { preHandler: [requireUser] }, async (req) => req.user);

app.post('/api/admin/me/password', { preHandler: [requireUser] }, async (req) => {
  const { current, password } = req.body || {};
  const u = one('SELECT * FROM users WHERE id = ?', req.user.id);
  if (!bcrypt.compareSync(String(current || ''), u.password_hash)) throw httpError(400, 'Current password is wrong');
  if (String(password || '').length < 8) throw httpError(400, 'New password needs at least 8 characters');
  run('UPDATE users SET password_hash = ? WHERE id = ?', bcrypt.hashSync(password, 10), u.id);
  return { ok: true };
});

// ---------- settings ----------
app.get('/api/admin/settings', { preHandler: [requireUser] }, async () => getSettings(db));
app.put('/api/admin/settings', { preHandler: [requireUser, requireRole('admin')] }, async (req) => {
  const s = getSettings(db);
  for (const [k, v] of Object.entries(req.body || {})) if (k in s) run('UPDATE settings SET value = ? WHERE key = ?', String(v), k);
  return getSettings(db);
});

// ---------- inventory & overview ----------
app.get('/api/admin/inventory', { preHandler: [requireUser] }, async (req) => {
  const start = isDate(req.query.start) ? req.query.start : todayIST();
  const end = isDate(req.query.end) ? req.query.end : start;
  const s = getSettings(db);
  const pCap = Number(s.premium_slots_per_bus), sCap = Number(s.standard_slots_per_bus);
  return all("SELECT b.id, b.reg_no, b.name, b.route_id, r.code AS route_code FROM buses b LEFT JOIN routes r ON r.id = b.route_id WHERE b.status = 'active' ORDER BY b.reg_no")
    .map((b) => ({
      ...b,
      premium: { used: usedSlots(b.id, 'premium', start, end), total: pCap },
      standard: { used: usedSlots(b.id, 'standard', start, end), total: sCap },
    }));
});

app.get('/api/admin/overview', { preHandler: [requireUser] }, async () => {
  const today = todayIST();
  const s = getSettings(db);
  const buses = one("SELECT COUNT(*) n FROM buses WHERE status = 'active'").n;
  const screens = decorate('screens', all('SELECT * FROM screens'));
  const active = all("SELECT * FROM bookings WHERE status = 'active' AND start_date <= ? AND end_date >= ?", today, today);
  let premiumSold = 0, standardSold = 0;
  for (const b of active) {
    const n = busesFor(b).length;
    if (b.tier === 'premium') premiumSold += n; else if (b.tier === 'standard') standardSold += n;
  }
  const monthly = active.reduce((sum, b) => sum + Number(b.price_month || 0) * Math.max(1, b.tier === 'sponsor' ? 1 : busesFor(b).length), 0);
  return {
    today,
    buses,
    screens: { total: screens.length, online: screens.filter((x) => x.online).length },
    bookings_active: active.length,
    slots: {
      premium: { sold: premiumSold, total: buses * Number(s.premium_slots_per_bus) },
      standard: { sold: standardSold, total: buses * Number(s.standard_slots_per_bus) },
    },
    revenue_month: monthly,
    plays_today: one("SELECT COUNT(*) n FROM play_logs WHERE date(played_at, '+5 hours', '+30 minutes') = ?", today).n,
    enquiries_new: one("SELECT COUNT(*) n FROM enquiries WHERE status = 'new'").n,
  };
});

// ---------- reports ----------
function playsQuery(q) {
  const where = [], args = [];
  if (q.advertiser_id) { where.push('p.advertiser_id = ?'); args.push(q.advertiser_id); }
  if (q.booking_id) { where.push('p.booking_id = ?'); args.push(q.booking_id); }
  if (q.bus_id) { where.push('p.bus_id = ?'); args.push(q.bus_id); }
  const from = isDate(q.from) ? q.from : null, to = isDate(q.to) ? q.to : null;
  if (from) { where.push("date(p.played_at, '+5 hours', '+30 minutes') >= ?"); args.push(from); }
  if (to) { where.push("date(p.played_at, '+5 hours', '+30 minutes') <= ?"); args.push(to); }
  return { where: where.length ? 'WHERE ' + where.join(' AND ') : '', args };
}

app.get('/api/admin/reports/plays', { preHandler: [requireUser] }, async (req) => {
  const { where, args } = playsQuery(req.query);
  const total = one(`SELECT COUNT(*) n, COALESCE(SUM(duration_s),0) secs FROM play_logs p ${where}`, ...args);
  const byDay = all(`SELECT date(p.played_at, '+5 hours', '+30 minutes') day, COUNT(*) n FROM play_logs p ${where} GROUP BY day ORDER BY day`, ...args);
  const byBus = all(`SELECT p.bus_id, b.reg_no, COUNT(*) n FROM play_logs p LEFT JOIN buses b ON b.id = p.bus_id ${where} GROUP BY p.bus_id ORDER BY n DESC`, ...args);
  const points = all(`SELECT p.lat, p.lng FROM play_logs p ${where} ${where ? 'AND' : 'WHERE'} p.lat IS NOT NULL ORDER BY p.id DESC LIMIT 3000`, ...args);
  let nearShop = null;
  if (req.query.advertiser_id) {
    const adv = one('SELECT lat, lng FROM advertisers WHERE id = ?', req.query.advertiser_id);
    if (adv?.lat && adv?.lng) {
      const radius = Number(req.query.radius_m || 500);
      const pts = all(`SELECT p.lat, p.lng FROM play_logs p ${where} ${where ? 'AND' : 'WHERE'} p.lat IS NOT NULL`, ...args);
      nearShop = { radius_m: radius, plays: pts.filter((p) => haversineM(adv.lat, adv.lng, p.lat, p.lng) <= radius).length };
    }
  }
  const byRoute = all(`SELECT r.code, r.name, COUNT(*) n FROM play_logs p LEFT JOIN buses b ON b.id = p.bus_id LEFT JOIN routes r ON r.id = b.route_id ${where} GROUP BY r.id ORDER BY n DESC`, ...args);
  const byCreative = all(`SELECT c.title, COUNT(*) n, COALESCE(SUM(p.duration_s),0) secs FROM play_logs p LEFT JOIN creatives c ON c.id = p.creative_id ${where} GROUP BY p.creative_id ORDER BY n DESC`, ...args);
  const advertiser = req.query.advertiser_id ? one('SELECT id, name, contact_name, phone, business_type FROM advertisers WHERE id = ?', req.query.advertiser_id) : null;
  const bookings = req.query.advertiser_id
    ? all(`SELECT bk.id, bk.tier, bk.start_date, bk.end_date, bk.price_month, bk.status, b.reg_no, r.code route_code, c.title creative
        FROM bookings bk LEFT JOIN buses b ON b.id = bk.bus_id LEFT JOIN routes r ON r.id = bk.route_id LEFT JOIN creatives c ON c.id = bk.creative_id
        WHERE bk.advertiser_id = ? ORDER BY bk.start_date DESC`, req.query.advertiser_id)
    : [];
  return { total: total.n, seconds: Math.round(total.secs), by_day: byDay, by_bus: byBus, by_route: byRoute, by_creative: byCreative, points, near_shop: nearShop, advertiser, bookings };
});

app.get('/api/admin/reports/plays.csv', { preHandler: [requireUser] }, async (req, reply) => {
  const { where, args } = playsQuery(req.query);
  const rows = all(
    `SELECT p.played_at, b.reg_no, a.name advertiser, c.title creative, p.tier, p.duration_s, p.lat, p.lng
     FROM play_logs p LEFT JOIN buses b ON b.id = p.bus_id LEFT JOIN advertisers a ON a.id = p.advertiser_id
     LEFT JOIN creatives c ON c.id = p.creative_id ${where} ORDER BY p.played_at`, ...args);
  const esc = (v) => (v === null || v === undefined ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const lines = ['played_at_utc,bus,advertiser,creative,tier,seconds,lat,lng',
    ...rows.map((r) => [r.played_at, r.reg_no, r.advertiser, r.creative, r.tier, r.duration_s, r.lat, r.lng].map(esc).join(','))];
  reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="routecast-plays.csv"');
  return lines.join('\n');
});

app.get('/api/admin/positions', { preHandler: [requireUser] }, async (req) => {
  const sid = Number(req.query.screen_id);
  const since = req.query.since || new Date(Date.now() - 6 * 3600 * 1000).toISOString();
  return all('SELECT ts, lat, lng, speed FROM positions WHERE screen_id = ? AND ts >= ? ORDER BY ts LIMIT 5000', sid, since);
});

// ---------- player API ----------
function playerConfig(screen) {
  const today = todayIST();
  const s = getSettings(db);
  const bus = screen.bus_id ? one('SELECT * FROM buses WHERE id = ?', screen.bus_id) : null;
  const route = bus?.route_id ? one('SELECT * FROM routes WHERE id = ?', bus.route_id) : null;
  const stops = route ? decorate('stops', all('SELECT * FROM stops WHERE route_id = ? ORDER BY seq', route.id)) : [];
  const bookings = bus
    ? all(
        `SELECT bk.*, c.file, c.mime, c.duration_s, c.title, a.name AS advertiser_name
         FROM bookings bk
         JOIN advertisers a ON a.id = bk.advertiser_id
         LEFT JOIN creatives c ON c.id = bk.creative_id
         WHERE bk.status = 'active' AND bk.start_date <= ? AND bk.end_date >= ?
           AND (bk.bus_id = ? OR (bk.bus_id IS NULL AND bk.route_id = ?) OR (bk.bus_id IS NULL AND bk.route_id IS NULL))
         ORDER BY bk.id`,
        today, today, bus.id, bus.route_id ?? -1,
      )
    : [];
  const items = bookings
    .filter((b) => b.tier !== 'sponsor' && b.file)
    .map((b) => ({
      booking_id: b.id, advertiser_id: b.advertiser_id, advertiser: b.advertiser_name, tier: b.tier,
      creative: { id: b.creative_id, title: b.title, url: mediaUrl(b.file), mime: b.mime, duration_s: b.duration_s },
    }));
  const sponsors = bookings
    .filter((b) => b.tier === 'sponsor')
    .map((b) => ({ booking_id: b.id, advertiser_id: b.advertiser_id, stop_id: b.stop_id, line: b.sponsor_line }));
  const house = all('SELECT * FROM creatives WHERE is_house = 1 AND active = 1 ORDER BY id').map((c) => ({
    creative: { id: c.id, title: c.title, url: mediaUrl(c.file), mime: c.mime, duration_s: c.duration_s },
  }));
  const songs = all('SELECT * FROM songs WHERE active = 1 ORDER BY id').map((x) => ({ id: x.id, title: x.title, url: mediaUrl(x.file), mime: x.mime }));
  const payload = {
    screen: { id: screen.id, label: screen.label },
    bus: bus ? { id: bus.id, reg_no: bus.reg_no, name: bus.name } : null,
    route: route ? { id: route.id, code: route.code, name: route.name } : null,
    stops: stops.map((x) => ({ id: x.id, seq: x.seq, name_en: x.name_en, name_ml: x.name_ml, lat: x.lat, lng: x.lng, radius_m: x.radius_m, audio_url: x.audio_url })),
    items, sponsors, house, songs,
    wifi: bus?.wifi_ssid && Number(s.wifi_on ?? 1)
      ? { ssid: bus.wifi_ssid, password: bus.wifi_password || '', every: Number(s.wifi_every || 6), signup_url: `${PUBLIC_APP_URL}/wifi/?b=${bus.id}` }
      : null,
    settings: {
      arrive_radius_m: Number(s.arrive_radius_m), arrive_seconds: Number(s.arrive_seconds),
      default_image_seconds: Number(s.default_image_seconds),
      house_strip_text: s.house_strip_text, house_strip_contact: s.house_strip_contact,
      music_on: Number(s.music_on ?? 1), music_volume: Number(s.music_volume ?? 70),
      ad_sound: Number(s.ad_sound ?? 1), ad_volume: Number(s.ad_volume ?? 100),
      video_song_every: Number(s.video_song_every ?? 4), stop_announce: Number(s.stop_announce ?? 0),
      max_ad_seconds: Number(s.max_ad_seconds) || 30,
    },
  };
  payload.version = crypto.createHash('sha1').update(JSON.stringify(payload)).digest('hex').slice(0, 12);
  payload.server_time = new Date().toISOString();
  return payload;
}

app.get('/api/player/config', { preHandler: [requireScreen] }, async (req) => playerConfig(req.screen));

app.post('/api/player/report', { preHandler: [requireScreen], bodyLimit: 10 * 1024 * 1024 }, async (req) => {
  const { plays = [], positions = [], status = null } = req.body || {};
  const scr = req.screen;
  const insPlay = db.prepare(
    `INSERT OR IGNORE INTO play_logs (screen_id, bus_id, booking_id, creative_id, advertiser_id, tier, played_at, duration_s, lat, lng, client_id)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const insPos = db.prepare('INSERT INTO positions (screen_id, ts, lat, lng, speed) VALUES (?,?,?,?,?)');
  let accepted = 0;
  db.exec('BEGIN');
  try {
    for (const p of plays.slice(0, 5000)) {
      if (!p || !p.played_at) continue;
      const r = insPlay.run(scr.id, scr.bus_id, p.booking_id ?? null, p.creative_id ?? null, p.advertiser_id ?? null,
        p.tier ?? null, String(p.played_at), Number(p.duration_s) || null, numOrNull(p.lat), numOrNull(p.lng), p.client_id ? String(p.client_id) : null);
      accepted += Number(r.changes);
    }
    for (const q of positions.slice(0, 5000)) {
      if (numOrNull(q?.lat) === null || numOrNull(q?.lng) === null) continue;
      insPos.run(scr.id, String(q.ts || new Date().toISOString()), Number(q.lat), Number(q.lng), numOrNull(q.speed));
    }
    const last = positions.length ? positions[positions.length - 1] : null;
    run(
      `UPDATE screens SET last_seen = datetime('now'), app_version = COALESCE(?, app_version), status_json = COALESCE(?, status_json),
         last_lat = COALESCE(?, last_lat), last_lng = COALESCE(?, last_lng), last_speed = COALESCE(?, last_speed) WHERE id = ?`,
      status?.app_version ?? null, status ? JSON.stringify(status) : null,
      numOrNull(last?.lat), numOrNull(last?.lng), numOrNull(last?.speed), scr.id,
    );
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { ok: true, accepted, version: playerConfig(scr).version };
});

// ---------- GPS tracker feed (Trackntraces / GPSWOX API) ----------
// Set TNT_API_URL (…/api/get_devices) and TNT_API_HASH in the env file. The server asks Trackntraces for the
// latest position of every tracker on that account, and screens read their bus's position from here.
const TNT_URL = (env.TNT_API_URL || '').trim();
const TNT_HASH = (env.TNT_API_HASH || '').trim();
const TNT_EVERY = Math.max(2, Number(env.TNT_POLL_SECONDS || 3)) * 1000;
const tracker = { configured: Boolean(TNT_URL && TNT_HASH), latest: new Map(), lastOk: null, lastError: null, stored: new Map() };

function trackerDevices(json) {
  const out = [], seen = new Set();
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 6) return;
    if (Array.isArray(o)) { for (const x of o) walk(x, depth + 1); return; }
    const imei = o.device_data?.imei ?? o.imei ?? o.uniqueId;
    const lat = Number(o.lat ?? o.latitude), lng = Number(o.lng ?? o.lon ?? o.longitude);
    if (imei && Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0) && !seen.has(String(imei))) {
      seen.add(String(imei));
      let ts = Number(o.timestamp) > 0 ? Number(o.timestamp) * (Number(o.timestamp) < 1e11 ? 1000 : 1) : Date.parse(o.time || o.device_time || '');
      if (!Number.isFinite(ts)) ts = Date.now();
      out.push({ imei: String(imei), name: String(o.name ?? o.title ?? imei), lat, lng, speed_kmh: numOrNull(o.speed), ts });
      return;
    }
    for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v, depth + 1);
  };
  walk(json, 0);
  return out;
}

async function pollTracker() {
  try {
    const url = new URL(TNT_URL);
    url.searchParams.set('user_api_hash', TNT_HASH);
    if (!url.searchParams.has('lang')) url.searchParams.set('lang', 'en');
    const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`Trackntraces answered ${res.status}`);
    const devices = trackerDevices(await res.json());
    const linked = new Set(all("SELECT tracker_imei FROM buses WHERE tracker_imei IS NOT NULL AND tracker_imei <> ''").map((r) => String(r.tracker_imei)));
    for (const d of devices) {
      tracker.latest.set(d.imei, d);
      if (linked.has(d.imei) && tracker.stored.get(d.imei) !== d.ts) {
        tracker.stored.set(d.imei, d.ts);
        run('INSERT INTO tracker_positions (imei, ts, lat, lng, speed_kmh) VALUES (?,?,?,?,?)', d.imei, new Date(d.ts).toISOString(), d.lat, d.lng, d.speed_kmh);
      }
    }
    tracker.lastOk = Date.now(); tracker.lastError = null;
  } catch (e) {
    tracker.lastError = e.name === 'TimeoutError' ? 'Trackntraces did not answer in time' : e.message;
  }
}
if (tracker.configured && process.argv[2] !== 'create-admin') {
  const loop = async () => { await pollTracker(); setTimeout(loop, TNT_EVERY).unref(); };
  loop();
  setInterval(() => {
    try { run('DELETE FROM tracker_positions WHERE ts < ?', new Date(Date.now() - 60 * 86400 * 1000).toISOString()); } catch {}
  }, 6 * 3600 * 1000).unref();
}

// Screen asks: where is my bus? Answers with the tracker's latest position ({linked:false} when there is none),
// plus any command waiting for this screen.
app.get('/api/player/position', { preHandler: [requireScreen] }, async (req) => {
  const bus = req.screen.bus_id ? one('SELECT tracker_imei FROM buses WHERE id = ?', req.screen.bus_id) : null;
  const d = bus?.tracker_imei ? tracker.latest.get(String(bus.tracker_imei)) : null;
  const c = screenCmd.get(req.screen.id);
  const cmd = c && Date.now() - c.at < 120000 ? c.cmd : undefined;
  if (!d) return { linked: false, cmd };
  return { lat: d.lat, lng: d.lng, speed: d.speed_kmh === null ? null : d.speed_kmh / 3.6, ts: d.ts, age_s: Math.max(0, Math.round((Date.now() - d.ts) / 1000)), cmd };
});

app.get('/api/admin/tracker/devices', { preHandler: [requireUser] }, async () => ({
  configured: tracker.configured,
  last_ok_s: tracker.lastOk ? Math.round((Date.now() - tracker.lastOk) / 1000) : null,
  error: tracker.lastError,
  devices: [...tracker.latest.values()].map((d) => ({ ...d, age_s: Math.max(0, Math.round((Date.now() - d.ts) / 1000)) }))
    .sort((a, b) => a.name.localeCompare(b.name)),
}));

function trackerPoints(q) {
  const imei = String(q.imei || '');
  if (!imei) throw httpError(400, 'Choose a tracker');
  const to = q.to ? new Date(q.to) : new Date();
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - 3 * 3600 * 1000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw httpError(400, 'Bad date');
  return all('SELECT ts, lat, lng, speed_kmh FROM tracker_positions WHERE imei = ? AND ts >= ? AND ts <= ? ORDER BY ts LIMIT 20000',
    imei, from.toISOString(), to.toISOString());
}
const metres = (a, b) => {
  const R = 6371000, r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

app.get('/api/admin/tracker/track', { preHandler: [requireUser] }, async (req) => trackerPoints(req.query));

// Places where the bus stood still on that trip: the candidates for stops.
app.get('/api/admin/tracker/halts', { preHandler: [requireUser] }, async (req) => {
  const pts = trackerPoints(req.query);
  const minS = Math.max(5, Number(req.query.min_seconds || 15));
  const halts = [];
  let cur = null;
  const close = () => {
    if (cur && (cur.end - cur.start) / 1000 >= minS) {
      halts.push({ lat: +(cur.lat / cur.n).toFixed(6), lng: +(cur.lng / cur.n).toFixed(6),
        start: new Date(cur.start).toISOString(), end: new Date(cur.end).toISOString(), seconds: Math.round((cur.end - cur.start) / 1000) });
    }
    cur = null;
  };
  for (const p of pts) {
    const t = Date.parse(p.ts);
    const still = p.speed_kmh !== null ? p.speed_kmh <= 3 : (cur ? metres({ lat: cur.lat / cur.n, lng: cur.lng / cur.n }, p) < 25 : true);
    if (still && cur && metres({ lat: cur.lat / cur.n, lng: cur.lng / cur.n }, p) < 40 && t - cur.end < 120000) {
      cur.lat += p.lat; cur.lng += p.lng; cur.n += 1; cur.end = t;
    } else {
      close();
      if (still) cur = { lat: p.lat, lng: p.lng, n: 1, start: t, end: t };
    }
  }
  close();
  return { points: pts.length, halts };
});


// ---------- bus owners ----------
async function signOwnerToken(o) {
  return new SignJWT({ oid: o.id, kind: 'owner' }).setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime('30d').sign(JWT_KEY);
}
async function requireOwner(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) throw httpError(401, 'Please log in');
  try {
    const { payload } = await jwtVerify(token, JWT_KEY);
    if (payload.kind !== 'owner' || !payload.oid) throw new Error('not an owner');
    const o = one('SELECT id, name, phone, email FROM owners WHERE id = ?', payload.oid);
    if (!o) throw new Error('gone');
    req.owner = o;
  } catch {
    throw httpError(401, 'Session expired, please log in again');
  }
}

app.post('/api/admin/owners/:id/password', { preHandler: [requireUser, requireRole('admin', 'sales')] }, async (req) => {
  const pw = String(req.body?.password || '');
  if (pw.length < 8) throw httpError(400, 'Password needs at least 8 characters');
  const r = run('UPDATE owners SET password_hash = ? WHERE id = ?', bcrypt.hashSync(pw, 10), req.params.id);
  if (!r.changes) throw httpError(404, 'Owner not found');
  return { ok: true };
});

app.get('/api/admin/rent', { preHandler: [requireUser, requireRole('admin')] }, async () => {
  const today = todayIST();
  return all("SELECT b.*, o.name owner_name2 FROM buses b LEFT JOIN owners o ON o.id = b.owner_id ORDER BY b.reg_no")
    .map((b) => ({ id: b.id, reg_no: b.reg_no, owner: b.owner_name2 || b.owner_name || null, rent_month: b.rent_month, live_date: b.live_date, ...rentFor(b, today) }));
});

app.post('/api/owner/login', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
  const phone = normPhone(req.body?.phone);
  const o = phone ? one('SELECT * FROM owners WHERE phone = ?', phone) : null;
  if (!o || !o.password_hash || !bcrypt.compareSync(String(req.body?.password || ''), o.password_hash)) {
    throw httpError(401, 'Wrong phone number or password');
  }
  return { token: await signOwnerToken(o), owner: { name: o.name, phone: o.phone } };
});

app.post('/api/owner/password', { preHandler: [requireOwner] }, async (req) => {
  const o = one('SELECT * FROM owners WHERE id = ?', req.owner.id);
  if (!bcrypt.compareSync(String(req.body?.current || ''), o.password_hash || '')) throw httpError(400, 'Current password is wrong');
  if (String(req.body?.password || '').length < 8) throw httpError(400, 'New password needs at least 8 characters');
  run('UPDATE owners SET password_hash = ? WHERE id = ?', bcrypt.hashSync(String(req.body.password), 10), o.id);
  return { ok: true };
});

const IST_DAY = "date(played_at, '+5 hours', '+30 minutes')";
function monthsBetween(fromYm, toYm) {
  const out = [];
  let [y, m] = fromYm.split('-').map(Number);
  const [ty, tm] = toYm.split('-').map(Number);
  while (y < ty || (y === ty && m <= tm)) { out.push(`${y}-${String(m).padStart(2, '0')}`); m++; if (m > 12) { m = 1; y++; } }
  return out;
}
function rentFor(bus, today) {
  if (!bus.live_date) return { months: [], due: 0 };
  const pays = new Map(all('SELECT * FROM rent_payments WHERE bus_id = ?', bus.id).map((p) => [p.month, p]));
  const thisMonth = today.slice(0, 7);
  // Rent for a month is paid in the following month, so the current month is shown as "running".
  const months = monthsBetween(bus.live_date.slice(0, 7), thisMonth).reverse().map((ym) => {
    const p = pays.get(ym);
    let amount = bus.rent_month;
    if (ym === bus.live_date.slice(0, 7)) {
      const [y, m] = ym.split('-').map(Number), days = new Date(y, m, 0).getDate();
      amount = Math.round((bus.rent_month * (days - Number(bus.live_date.slice(8)) + 1)) / days);
    }
    return {
      month: ym, amount, status: p ? 'paid' : ym === thisMonth ? 'running' : 'due',
      paid_on: p?.paid_on || null, paid_amount: p?.amount ?? null, reference: p?.reference || null,
    };
  });
  return { months, due: months.filter((x) => x.status === 'due').reduce((a, x) => a + x.amount, 0) };
}
function liveSpot(bus, screens) {
  const d = bus.tracker_imei ? tracker.latest.get(String(bus.tracker_imei)) : null;
  if (d) return { lat: d.lat, lng: d.lng, speed_kmh: d.speed_kmh, age_s: Math.max(0, Math.round((Date.now() - d.ts) / 1000)), source: 'tracker' };
  const sc = screens.find((x) => x.last_lat !== null && x.last_seen);
  if (sc) return { lat: sc.last_lat, lng: sc.last_lng, speed_kmh: sc.last_speed === null ? null : sc.last_speed * 3.6, age_s: Math.max(0, Math.round((Date.now() - Date.parse(sc.last_seen + 'Z')) / 1000)), source: 'screen' };
  return null;
}

app.get('/api/owner/me', { preHandler: [requireOwner] }, async (req) => {
  const today = todayIST();
  const monthStart = today.slice(0, 8) + '01';
  const week = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(Date.now() - 6 * 86400000));
  const buses = all('SELECT b.*, r.code route_code, r.name route_name FROM buses b LEFT JOIN routes r ON r.id = b.route_id WHERE b.owner_id = ? ORDER BY b.reg_no', req.owner.id)
    .map((b) => {
      const screens = decorate('screens', all('SELECT * FROM screens WHERE bus_id = ? ORDER BY label', b.id));
      const count = (from) => one(`SELECT COUNT(*) n FROM play_logs WHERE bus_id = ? AND ${IST_DAY} >= ?`, b.id, from).n;
      const days = all(`SELECT ${IST_DAY} day, COUNT(*) n FROM play_logs WHERE bus_id = ? AND ${IST_DAY} >= ? GROUP BY day ORDER BY day`, b.id, week);
      const ads = all(`SELECT COALESCE(a.name, 'Routecast') name, COUNT(*) n FROM play_logs p LEFT JOIN advertisers a ON a.id = p.advertiser_id
        WHERE p.bus_id = ? AND date(p.played_at, '+5 hours', '+30 minutes') >= ? GROUP BY p.advertiser_id ORDER BY n DESC LIMIT 12`, b.id, monthStart);
      const stops = b.route_id ? routeStops(b.route_id) : [];
      const spot = liveSpot(b, screens);
      const here = spot && stops.length > 1 ? alongRoute(stops, spot.lat, spot.lng) : null;
      const near = here && here.off_m < 1500 ? stops.reduce((a, s) => (Math.abs(s.km - here.km) < Math.abs(a.km - here.km) ? s : a), stops[0]) : null;
      return {
        id: b.id, reg_no: b.reg_no, name: b.name, route: b.route_code ? `${b.route_code} · ${b.route_name}` : null,
        profile: { name: b.name, make_model: b.make_model, seats: b.seats, permit_no: b.permit_no, permit_valid_to: b.permit_valid_to, contact_name: b.contact_name, contact_phone: b.contact_phone },
        documents: all('SELECT * FROM bus_documents WHERE bus_id = ? ORDER BY id DESC', b.id).map(docRow),
        stops: stops.map((s) => ({ name: s.name_en, lat: s.lat, lng: s.lng })),
        near_stop: near ? near.name_en : null,
        live_date: b.live_date, rent_month: b.rent_month,
        screens: screens.map((x) => ({ label: x.label, online: x.online, last_seen: x.last_seen ? x.last_seen.replace(' ', 'T') + 'Z' : null })),
        plays: { today: count(today), week: count(week), month: count(monthStart), by_day: days },
        ads_month: ads,
        rent: rentFor(b, today),
        location: spot,
      };
    });
  return { owner: { name: req.owner.name, phone: req.owner.phone }, today, buses };
});


// ---------- bus documents (RC, permit, AVIS permit) ----------
const DOC_OK = /^(application\/pdf|image\/(jpeg|png|webp|heic|heif))$/;
const DOC_KINDS = { rc: 'RC book', permit: 'Permit', avis: 'AVIS permit', other: 'Other' };
const docRow = (d) => ({ id: d.id, bus_id: d.bus_id, kind: d.kind, kind_label: DOC_KINDS[d.kind], original_name: d.original_name, mime: d.mime, uploaded_by: d.uploaded_by, created_at: d.created_at.replace(' ', 'T') + 'Z' });
async function addDocument(req, busId, by, allowedKinds) {
  const { fields, saved } = await readMultipart(req, DOC_OK, DOCS_DIR);
  if (!saved) throw httpError(400, 'Choose a PDF or a photo');
  if (fs.statSync(path.join(DOCS_DIR, saved.file)).size > 15 * 1024 * 1024) { fs.rmSync(path.join(DOCS_DIR, saved.file), { force: true }); throw httpError(413, 'Keep documents under 15 MB'); }
  const kind = String(fields.kind || '');
  if (!allowedKinds.includes(kind)) { fs.rmSync(path.join(DOCS_DIR, saved.file), { force: true }); throw httpError(400, 'Pick what the document is'); }
  const r = run('INSERT INTO bus_documents (bus_id, kind, file, mime, original_name, uploaded_by) VALUES (?,?,?,?,?,?)', busId, kind, saved.file, saved.mime, saved.name || null, by);
  return docRow(one('SELECT * FROM bus_documents WHERE id = ?', r.lastInsertRowid));
}
function sendDocument(reply, d, bus) {
  const ext = (path.extname(d.file) || (d.mime === 'application/pdf' ? '.pdf' : '')).toLowerCase();
  const name = `${(bus?.reg_no || 'bus').replace(/[^A-Za-z0-9]+/g, '-')}-${DOC_KINDS[d.kind].replace(/[^A-Za-z0-9]+/g, '-')}${ext}`;
  reply.header('Content-Type', d.mime).header('Content-Disposition', `attachment; filename="${name}"`).header('Cache-Control', 'private, no-store');
  return reply.send(fs.createReadStream(path.join(DOCS_DIR, d.file)));
}
function removeDocument(d) { run('DELETE FROM bus_documents WHERE id = ?', d.id); fs.rm(path.join(DOCS_DIR, d.file), { force: true }, () => {}); }

app.get('/api/admin/buses/:id/documents', { preHandler: [requireUser] }, async (req) =>
  all('SELECT * FROM bus_documents WHERE bus_id = ? ORDER BY id DESC', req.params.id).map(docRow));
app.post('/api/admin/buses/:id/documents', { preHandler: [requireUser, requireRole('admin', 'sales')] }, async (req, reply) => {
  if (!one('SELECT id FROM buses WHERE id = ?', req.params.id)) throw httpError(404, 'Bus not found');
  reply.code(201);
  return addDocument(req, Number(req.params.id), 'routecast', Object.keys(DOC_KINDS));
});
app.get('/api/admin/documents/:id', { preHandler: [requireUser] }, async (req, reply) => {
  const d = one('SELECT * FROM bus_documents WHERE id = ?', req.params.id);
  if (!d) throw httpError(404, 'Document not found');
  return sendDocument(reply, d, one('SELECT reg_no FROM buses WHERE id = ?', d.bus_id));
});
app.delete('/api/admin/documents/:id', { preHandler: [requireUser, requireRole('admin', 'sales')] }, async (req) => {
  const d = one('SELECT * FROM bus_documents WHERE id = ?', req.params.id);
  if (!d) throw httpError(404, 'Document not found');
  removeDocument(d);
  return { ok: true };
});

// The owner may only touch buses linked to their login.
function ownBus(req, id) {
  const b = one('SELECT * FROM buses WHERE id = ? AND owner_id = ?', id, req.owner.id);
  if (!b) throw httpError(404, 'Bus not found');
  return b;
}
const OWNER_BUS_FIELDS = ['name', 'make_model', 'seats', 'permit_no', 'permit_valid_to', 'contact_name', 'contact_phone'];
app.patch('/api/owner/buses/:id', { preHandler: [requireOwner] }, async (req) => {
  const b = ownBus(req, req.params.id);
  const d = req.body || {}, set = {};
  for (const f of OWNER_BUS_FIELDS) if (d[f] !== undefined) set[f] = d[f] === '' ? null : d[f];
  if (set.name !== undefined && set.name !== null) set.name = String(set.name).trim().slice(0, 60) || null;
  if (set.make_model) set.make_model = String(set.make_model).trim().slice(0, 80);
  if (set.permit_no) set.permit_no = String(set.permit_no).trim().slice(0, 40);
  if (set.contact_name) set.contact_name = String(set.contact_name).trim().slice(0, 80);
  if (set.seats !== undefined && set.seats !== null) { set.seats = Math.round(Number(set.seats)); if (!(set.seats > 0 && set.seats < 200)) throw httpError(400, 'Seats must be a number'); }
  if (set.permit_valid_to && !isDate(set.permit_valid_to)) throw httpError(400, 'Permit valid till must be a date');
  if (set.contact_phone) { set.contact_phone = normPhone(set.contact_phone); if (!set.contact_phone) throw httpError(400, 'Give a 10-digit contact number'); }
  const keys = Object.keys(set);
  if (keys.length) run(`UPDATE buses SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...keys.map((k) => set[k]), b.id);
  return { ok: true };
});
app.post('/api/owner/buses/:id/documents', { preHandler: [requireOwner] }, async (req, reply) => {
  const b = ownBus(req, req.params.id);
  reply.code(201);
  return addDocument(req, b.id, 'owner', ['rc', 'permit']);
});
app.get('/api/owner/documents/:id', { preHandler: [requireOwner] }, async (req, reply) => {
  const d = one('SELECT * FROM bus_documents WHERE id = ?', req.params.id);
  if (!d) throw httpError(404, 'Document not found');
  return sendDocument(reply, d, ownBus(req, d.bus_id));
});
app.delete('/api/owner/documents/:id', { preHandler: [requireOwner] }, async (req) => {
  const d = one('SELECT * FROM bus_documents WHERE id = ?', req.params.id);
  if (!d) throw httpError(404, 'Document not found');
  ownBus(req, d.bus_id);
  if (d.uploaded_by !== 'owner') throw httpError(403, 'Only Routecast can remove this document');
  removeDocument(d);
  return { ok: true };
});

// ---------- free Wi-Fi sign-up (public) ----------
app.get('/api/public/wifi-info', async (req) => {
  const b = one('SELECT b.id, b.name, b.reg_no, r.code, r.name route_name FROM buses b LEFT JOIN routes r ON r.id = b.route_id WHERE b.id = ?', Number(req.query.b) || -1);
  return b ? { bus: b.name || b.reg_no, route: b.code ? `${b.code} · ${b.route_name}` : null } : { bus: null, route: null };
});

app.post('/api/public/wifi-signup', { config: { rateLimit: { max: 6, timeWindow: '1 minute' } } }, async (req, reply) => {
  const b = req.body || {};
  if (b.website) return { ok: true }; // honeypot
  const name = String(b.name || '').trim().slice(0, 80);
  const phone = normPhone(b.phone);
  if (!name) throw httpError(400, 'Please type your name');
  if (!phone) throw httpError(400, 'Please type a 10-digit mobile number');
  const bus = one('SELECT id, route_id FROM buses WHERE id = ?', Number(b.bus) || -1);
  // One sign-up per phone per bus per day is enough.
  const dup = one("SELECT id FROM wifi_signups WHERE phone = ? AND COALESCE(bus_id, 0) = ? AND created_at >= datetime('now', '-1 day')", phone, bus?.id ?? 0);
  if (!dup) run('INSERT INTO wifi_signups (name, phone, bus_id, route_id, offers_ok) VALUES (?,?,?,?,?)', name, phone, bus?.id ?? null, bus?.route_id ?? null, b.offers_ok ? 1 : 0);
  reply.code(201);
  return { ok: true };
});

app.get('/api/admin/wifi-signups.csv', { preHandler: [requireUser, requireRole('admin', 'sales')] }, async (req, reply) => {
  const rows = all(`SELECT w.created_at, w.name, w.phone, w.offers_ok, b.reg_no, r.code route FROM wifi_signups w
    LEFT JOIN buses b ON b.id = w.bus_id LEFT JOIN routes r ON r.id = w.route_id ORDER BY w.id DESC`);
  const esc = (v) => (v === null || v === undefined ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="routecast-wifi-signups.csv"');
  return ['signed_up_utc,name,phone,offers_ok,bus,route', ...rows.map((r) => [r.created_at, r.name, r.phone, r.offers_ok ? 'yes' : 'no', r.reg_no, r.route].map(esc).join(','))].join('\n');
});

// ---------- live bus tracking (public) ----------
// Where along the route is a point? Projects it onto the line through the stops and answers
// { km, off_m }: distance in km from the first stop, and how far off the line it is.
function alongRoute(stops, lat, lng) {
  let best = null, cum = 0;
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i], b = stops[i + 1];
    const kx = 111320 * Math.cos((a.lat * Math.PI) / 180), ky = 110540;
    const ax = 0, ay = 0, bx = (b.lng - a.lng) * kx, by = (b.lat - a.lat) * ky, px = (lng - a.lng) * kx, py = (lat - a.lat) * ky;
    const len2 = bx * bx + by * by;
    const t = len2 ? Math.max(0, Math.min(1, (px * bx + py * by) / len2)) : 0;
    const off = Math.hypot(px - (ax + t * bx), py - (ay + t * by));
    const seg = Math.sqrt(len2);
    if (!best || off < best.off_m) best = { km: (cum + t * seg) / 1000, off_m: off };
    cum += seg;
  }
  return best;
}
function routeStops(routeId) {
  const stops = all('SELECT id, seq, name_en, name_ml, lat, lng FROM stops WHERE route_id = ? ORDER BY seq', routeId);
  let cum = 0;
  return stops.map((s, i) => {
    if (i) cum += haversineM(stops[i - 1].lat, stops[i - 1].lng, s.lat, s.lng);
    return { ...s, km: Math.round(cum) / 1000 };
  });
}
function liveBuses(routeId, stops) {
  return all("SELECT * FROM buses WHERE route_id = ? AND status = 'active' ORDER BY reg_no", routeId).map((b) => {
    const screens = decorate('screens', all('SELECT * FROM screens WHERE bus_id = ?', b.id));
    const spot = liveSpot(b, screens);
    if (!spot || spot.age_s > 600) return null;
    const here = stops.length > 1 ? alongRoute(stops, spot.lat, spot.lng) : null;
    if (here && here.off_m > 1500) return null; // not on this route right now
    // Direction: compare with where the tracker was a few minutes ago.
    let dir = 0;
    if (here && b.tracker_imei) {
      const old = one('SELECT lat, lng FROM tracker_positions WHERE imei = ? AND ts <= ? ORDER BY ts DESC LIMIT 1',
        String(b.tracker_imei), new Date(Date.now() - 3 * 60000).toISOString());
      if (old) { const then = alongRoute(stops, old.lat, old.lng); if (then && Math.abs(here.km - then.km) > 0.15) dir = here.km > then.km ? 1 : -1; }
    }
    return { id: b.id, name: b.name || b.reg_no, reg_no: b.reg_no, lat: spot.lat, lng: spot.lng, speed_kmh: spot.speed_kmh, age_s: spot.age_s, km: here ? Math.round(here.km * 1000) / 1000 : null, dir };
  }).filter(Boolean);
}
app.get('/api/public/routes', async () => all('SELECT id, code, name FROM routes ORDER BY code').map((r) => {
  const stops = routeStops(r.id);
  return { ...r, stops: stops.length, live: stops.length > 1 ? liveBuses(r.id, stops).length : 0 };
}));
app.get('/api/public/routes/:id', async (req) => {
  const r = one('SELECT id, code, name FROM routes WHERE id = ?', req.params.id);
  if (!r) throw httpError(404, 'Route not found');
  const stops = routeStops(r.id);
  return { route: r, stops, buses: liveBuses(r.id, stops), server_time: new Date().toISOString() };
});

// ---------- daily summary for the partners ----------
function dailySummary(day) {
  const screens = decorate('screens', all('SELECT s.*, b.reg_no FROM screens s LEFT JOIN buses b ON b.id = s.bus_id ORDER BY s.label'));
  const istDay = (utc) => new Date(Date.parse(utc + 'Z') + 19800000).toISOString().slice(0, 10);
  const silent = screens.filter((x) => !x.last_seen || istDay(x.last_seen) < day)
    .map((x) => ({ label: x.label, bus: x.reg_no, last_seen: x.last_seen ? x.last_seen.replace(' ', 'T') + 'Z' : null }));
  const plays = one(`SELECT COUNT(*) n FROM play_logs WHERE ${IST_DAY} = ?`, day).n;
  const byBus = all(`SELECT b.reg_no, COUNT(*) n FROM play_logs p LEFT JOIN buses b ON b.id = p.bus_id WHERE date(p.played_at, '+5 hours', '+30 minutes') = ? GROUP BY p.bus_id ORDER BY n DESC`, day);
  const byAdv = all(`SELECT COALESCE(a.name, 'Routecast house ads') name, COUNT(*) n FROM play_logs p LEFT JOIN advertisers a ON a.id = p.advertiser_id WHERE date(p.played_at, '+5 hours', '+30 minutes') = ? GROUP BY p.advertiser_id ORDER BY n DESC`, day);
  const enquiries = all("SELECT kind, name, company, phone FROM enquiries WHERE date(created_at, '+5 hours', '+30 minutes') = ? ORDER BY id", day);
  const wifi = one("SELECT COUNT(*) n FROM wifi_signups WHERE date(created_at, '+5 hours', '+30 minutes') = ?", day).n;
  const active = all("SELECT * FROM bookings WHERE status = 'active' AND start_date <= ? AND end_date >= ?", day, day);
  const revenue = active.reduce((sum, b) => sum + Number(b.price_month || 0) * Math.max(1, b.tier === 'sponsor' ? 1 : busesFor(b).length), 0);
  const ending = all("SELECT b.end_date, a.name FROM bookings b JOIN advertisers a ON a.id = b.advertiser_id WHERE b.status = 'active' AND b.end_date >= ? AND b.end_date <= date(?, '+7 days') ORDER BY b.end_date", day, day);
  let rentDue = 0, rentBuses = 0;
  for (const b of all("SELECT * FROM buses WHERE status = 'active'")) { const r = rentFor(b, day); if (r.due) { rentDue += r.due; rentBuses++; } }
  const out = {
    day, screens: { total: screens.length, online: screens.filter((x) => x.online).length, silent },
    plays, by_bus: byBus, by_advertiser: byAdv, enquiries, wifi_signups: wifi,
    bookings_active: active.length, revenue_month: revenue, ending_soon: ending, rent: { due: rentDue, buses: rentBuses },
  };
  const inr = (n) => '₹' + Number(n).toLocaleString('en-IN');
  const lines = [
    `*Routecast daily summary, ${day}*`,
    `Screens online now: ${out.screens.online}/${out.screens.total}`,
    ...(silent.length ? [`Not heard from today: ${silent.map((x) => x.bus || x.label).join(', ')}`] : []),
    `Ads played: ${plays}`,
    ...byAdv.slice(0, 8).map((a) => `  • ${a.name}: ${a.n}`),
    `New enquiries: ${enquiries.length}${enquiries.length ? ' (' + enquiries.map((e) => e.company || e.name).join(', ') + ')' : ''}`,
    `Wi-Fi sign-ups: ${wifi}`,
    `Active bookings: ${active.length}, ${inr(revenue)} a month`,
    ...(ending.length ? [`Ending this week: ${ending.map((e) => `${e.name} (${e.end_date})`).join(', ')}`] : []),
    `Owner rent due: ${rentDue ? `${inr(rentDue)} on ${rentBuses} bus${rentBuses === 1 ? '' : 'es'}` : 'none'}`,
  ];
  out.text = lines.join('\n');
  return out;
}
app.get('/api/admin/reports/daily', { preHandler: [requireUser] }, async (req) => {
  const s = dailySummary(isDate(req.query.date) ? req.query.date : todayIST());
  s.email = { configured: Boolean(mailer && SUMMARY_TO), to: SUMMARY_TO || null };
  return s;
});
app.post('/api/admin/reports/daily/send', { preHandler: [requireUser, requireRole('admin')] }, async (req) => {
  if (!mailer || !SUMMARY_TO) throw httpError(400, 'Email is not set up on the server yet (SMTP_* and SUMMARY_TO in /etc/routecast.env)');
  await sendSummary(isDate(req.body?.date) ? req.body.date : todayIST());
  return { ok: true, to: SUMMARY_TO };
});
async function sendSummary(day) {
  const s = dailySummary(day);
  await mailer.sendMail({ from: `Routecast <${env.SMTP_USER}>`, to: SUMMARY_TO, subject: `Routecast daily summary, ${day}`, text: s.text.replace(/\*/g, '') + `\n\nFull report: ${PUBLIC_APP_URL}/reports/` });
}
// Sends the summary by email once a day after 9 pm IST, when email is set up.
if (mailer && SUMMARY_TO && process.argv[2] !== 'create-admin') {
  setInterval(async () => {
    const now = new Date(Date.now() + 19800000), day = now.toISOString().slice(0, 10);
    if (now.getUTCHours() < 21 || getSettings(db).summary_last_sent === day) return;
    run("UPDATE settings SET value = ? WHERE key = 'summary_last_sent'", day);
    try { await sendSummary(day); } catch (e) { app.log.warn({ err: e }, 'daily summary email failed'); }
  }, 5 * 60 * 1000).unref();
}

function numOrNull(v) { const n = Number(v); return v === null || v === undefined || v === '' || Number.isNaN(n) ? null : n; }

// ---------- public enquiry form ----------
app.post('/api/enquiries', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
  const b = req.body || {};
  if (b.website) return { ok: true }; // honeypot: bots fill hidden fields
  const name = String(b.name || '').trim().slice(0, 120);
  const phone = String(b.phone || '').trim().slice(0, 30);
  const email = String(b.email || '').trim().slice(0, 160);
  if (!name || (!phone && !email)) throw httpError(400, 'Please give your name and a phone number or email');
  const kind = ['advertiser', 'bus_owner', 'other'].includes(b.kind) ? b.kind : 'other';
  const res = run('INSERT INTO enquiries (kind, name, phone, email, company, message) VALUES (?,?,?,?,?,?)',
    kind, name, phone || null, email || null, String(b.company || '').slice(0, 160) || null, String(b.message || '').slice(0, 3000) || null);
  if (mailer) {
    mailer.sendMail({
      from: `Routecast website <${env.SMTP_USER}>`,
      to: NOTIFY_EMAIL,
      replyTo: email || undefined,
      subject: `New ${kind.replace('_', ' ')} enquiry: ${name}`,
      text: `Name: ${name}\nPhone: ${phone}\nEmail: ${email}\nCompany: ${b.company || ''}\nType: ${kind}\n\n${b.message || ''}\n\nOpen the dashboard to follow up.`,
    }).catch((e) => req.log.warn({ err: e }, 'enquiry email failed'));
  }
  reply.code(201);
  return { ok: true, id: Number(res.lastInsertRowid) };
});

app.get('/api/health', async () => ({ ok: true, time: new Date().toISOString() }));

// ---------- static hosting ----------
await app.register(fastifyStatic, { root: MEDIA_DIR, prefix: '/media/', decorateReply: false, maxAge: '30d', immutable: true });
if (fs.existsSync(PLAYER_DIR)) {
  await app.register(fastifyStatic, { root: PLAYER_DIR, prefix: '/player/', decorateReply: false, maxAge: 0 });
}
if (WEBSITE_DIR && fs.existsSync(WEBSITE_DIR)) {
  await app.register(fastifyStatic, { root: WEBSITE_DIR, prefix: '/site/', decorateReply: false });
}
if (fs.existsSync(DASHBOARD_DIR)) {
  await app.register(fastifyStatic, { root: DASHBOARD_DIR, prefix: '/', decorateReply: true });
  app.setNotFoundHandler((req, reply) => {
    if (req.raw.url.startsWith('/api/') || req.raw.url.startsWith('/media/')) return reply.code(404).send({ error: 'Not found' });
    return reply.sendFile('index.html');
  });
}

// ---------- housekeeping: keep 60 days of positions ----------
setInterval(() => {
  try { run("DELETE FROM positions WHERE ts < ?", new Date(Date.now() - 60 * 86400 * 1000).toISOString()); } catch {}
}, 6 * 3600 * 1000).unref();

// ---------- CLI: create the first admin ----------
if (process.argv[2] === 'create-admin') {
  const [, , , email, name, password] = process.argv;
  if (!email || !name || !password) { console.error('Usage: create-admin <email> <name> <password>'); process.exit(1); }
  if (one('SELECT id FROM users WHERE email = ?', email)) {
    run('UPDATE users SET password_hash = ?, role = ? WHERE email = ?', bcrypt.hashSync(password, 10), 'admin', email);
    console.log(`Updated admin ${email}`);
  } else {
    run('INSERT INTO users (email, name, role, password_hash) VALUES (?,?,?,?)', email, name, 'admin', bcrypt.hashSync(password, 10));
    console.log(`Created admin ${email}`);
  }
  process.exit(0);
}

await app.listen({ port: PORT, host: HOST });
