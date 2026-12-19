// Routecast database — SQLite via Node's built-in node:sqlite (no native deps).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'routecast.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

const MIGRATIONS = [
  // 1 — core schema
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin','sales','tech')),
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE routes (
    id INTEGER PRIMARY KEY,
    code TEXT NOT NULL,                -- e.g. "12"
    name TEXT NOT NULL,                -- e.g. "Kottayam → Ettumanoor"
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE stops (
    id INTEGER PRIMARY KEY,
    route_id INTEGER NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,              -- order along the route (up direction)
    name_en TEXT NOT NULL,
    name_ml TEXT,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    radius_m INTEGER NOT NULL DEFAULT 60,
    audio_file TEXT,                   -- optional recorded announcement
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX stops_route ON stops(route_id, seq);

  CREATE TABLE buses (
    id INTEGER PRIMARY KEY,
    reg_no TEXT NOT NULL UNIQUE,
    name TEXT,                         -- bus name painted on it
    route_id INTEGER REFERENCES routes(id) ON DELETE SET NULL,
    owner_name TEXT,
    owner_phone TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE screens (
    id INTEGER PRIMARY KEY,
    bus_id INTEGER REFERENCES buses(id) ON DELETE SET NULL,
    label TEXT NOT NULL,
    device_key TEXT NOT NULL UNIQUE,
    last_seen TEXT,
    last_lat REAL, last_lng REAL, last_speed REAL,
    app_version TEXT,
    status_json TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE advertisers (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    contact_name TEXT, phone TEXT, email TEXT, business_type TEXT,
    lat REAL, lng REAL,                -- shop location, for "plays near your shop"
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE creatives (
    id INTEGER PRIMARY KEY,
    advertiser_id INTEGER REFERENCES advertisers(id) ON DELETE CASCADE,  -- NULL = house ad
    title TEXT NOT NULL,
    file TEXT NOT NULL,
    mime TEXT NOT NULL,
    duration_s INTEGER NOT NULL DEFAULT 15,
    is_house INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- A booking = one monthly slot subscription.
  -- Target: one bus (bus_id), every bus on a route (route_id), or the whole network (both NULL).
  CREATE TABLE bookings (
    id INTEGER PRIMARY KEY,
    advertiser_id INTEGER NOT NULL REFERENCES advertisers(id) ON DELETE CASCADE,
    creative_id INTEGER REFERENCES creatives(id) ON DELETE SET NULL,
    tier TEXT NOT NULL CHECK (tier IN ('premium','standard','sponsor')),
    bus_id INTEGER REFERENCES buses(id) ON DELETE CASCADE,
    route_id INTEGER REFERENCES routes(id) ON DELETE CASCADE,
    stop_id INTEGER REFERENCES stops(id) ON DELETE CASCADE,   -- sponsor tier only
    sponsor_line TEXT,                                        -- sponsor tier only
    start_date TEXT NOT NULL,
    end_date TEXT NOT NULL,
    price_month INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','cancelled')),
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX bookings_dates ON bookings(start_date, end_date);

  CREATE TABLE play_logs (
    id INTEGER PRIMARY KEY,
    screen_id INTEGER NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
    bus_id INTEGER,
    booking_id INTEGER,
    creative_id INTEGER,
    advertiser_id INTEGER,
    tier TEXT,
    played_at TEXT NOT NULL,
    duration_s REAL,
    lat REAL, lng REAL,
    client_id TEXT,                    -- de-duplication of retried uploads
    UNIQUE (screen_id, client_id)
  );
  CREATE INDEX play_logs_adv ON play_logs(advertiser_id, played_at);
  CREATE INDEX play_logs_booking ON play_logs(booking_id, played_at);

  CREATE TABLE positions (
    id INTEGER PRIMARY KEY,
    screen_id INTEGER NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
    ts TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL, speed REAL
  );
  CREATE INDEX positions_screen ON positions(screen_id, ts);

  CREATE TABLE enquiries (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'advertiser' CHECK (kind IN ('advertiser','bus_owner','other')),
    name TEXT NOT NULL, phone TEXT, email TEXT, company TEXT, message TEXT,
    status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','contacted','won','lost')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
  INSERT INTO settings (key, value) VALUES
    ('premium_slots_per_bus','30'),
    ('standard_slots_per_bus','15'),
    ('premium_price','2000'),
    ('standard_price','500'),
    ('house_strip_text','Advertise on this route'),
    ('house_strip_contact','routecast.in'),
    ('arrive_radius_m','150'),
    ('arrive_seconds','10'),
    ('default_image_seconds','15');
  `,
  // 2: GPS tracker feed (Trackntraces). A bus is linked to its tracker by IMEI.
  `
  ALTER TABLE buses ADD COLUMN tracker_imei TEXT;
  CREATE TABLE tracker_positions (
    id INTEGER PRIMARY KEY,
    imei TEXT NOT NULL, ts TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL, speed_kmh REAL
  );
  CREATE INDEX tracker_positions_imei ON tracker_positions(imei, ts);
  `,
  // 3: songs between the ads, and sound settings. Stops are shown on screen, not announced, unless stop_announce is 1.
  `
  CREATE TABLE songs (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    file TEXT NOT NULL,
    mime TEXT NOT NULL,                -- audio/* plays under the ads, video/* plays full screen between ads
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  INSERT INTO settings (key, value) VALUES
    ('music_on','1'),
    ('music_volume','70'),
    ('ad_sound','1'),
    ('ad_volume','100'),
    ('video_song_every','4'),
    ('stop_announce','0');
  `,
  // 4: an ad slot never runs longer than this, whatever the length of the uploaded video.
  `
  INSERT INTO settings (key, value) VALUES ('max_ad_seconds','30');
  `,
  // 5: bus owner logins and rent, free Wi-Fi with passenger sign-up, daily summary.
  `
  CREATE TABLE owners (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT NOT NULL UNIQUE,        -- the owner logs in with this
    email TEXT,
    password_hash TEXT,                -- NULL until the admin sets one
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  ALTER TABLE buses ADD COLUMN owner_id INTEGER REFERENCES owners(id) ON DELETE SET NULL;
  ALTER TABLE buses ADD COLUMN rent_month INTEGER NOT NULL DEFAULT 3000;
  ALTER TABLE buses ADD COLUMN live_date TEXT;          -- the day the screen went live; rent counts from here
  ALTER TABLE buses ADD COLUMN wifi_ssid TEXT;
  ALTER TABLE buses ADD COLUMN wifi_password TEXT;
  CREATE TABLE rent_payments (
    id INTEGER PRIMARY KEY,
    bus_id INTEGER NOT NULL REFERENCES buses(id) ON DELETE CASCADE,
    month TEXT NOT NULL,               -- YYYY-MM the rent is for
    amount INTEGER NOT NULL,
    paid_on TEXT NOT NULL,             -- YYYY-MM-DD
    reference TEXT,                    -- UTR / cheque no.
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (bus_id, month)
  );
  CREATE TABLE wifi_signups (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    bus_id INTEGER REFERENCES buses(id) ON DELETE SET NULL,
    route_id INTEGER REFERENCES routes(id) ON DELETE SET NULL,
    offers_ok INTEGER NOT NULL DEFAULT 0,   -- agreed to hear about offers
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX wifi_signups_date ON wifi_signups(created_at);
  INSERT INTO settings (key, value) VALUES
    ('wifi_on','1'),
    ('wifi_every','6'),
    ('summary_last_sent','');
  `,
  // 6: bus profile kept by the owner, and the bus's documents (RC and permit from the owner, AVIS permit from Routecast).
  `
  ALTER TABLE buses ADD COLUMN make_model TEXT;
  ALTER TABLE buses ADD COLUMN seats INTEGER;
  ALTER TABLE buses ADD COLUMN permit_no TEXT;
  ALTER TABLE buses ADD COLUMN permit_valid_to TEXT;
  ALTER TABLE buses ADD COLUMN contact_name TEXT;
  ALTER TABLE buses ADD COLUMN contact_phone TEXT;
  CREATE TABLE bus_documents (
    id INTEGER PRIMARY KEY,
    bus_id INTEGER NOT NULL REFERENCES buses(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('rc','permit','avis','other')),
    file TEXT NOT NULL,                -- stored outside the public media folder
    mime TEXT NOT NULL,
    original_name TEXT,
    uploaded_by TEXT NOT NULL CHECK (uploaded_by IN ('owner','routecast')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX bus_documents_bus ON bus_documents(bus_id);
  `,
];

function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS _migrations (version INTEGER PRIMARY KEY, applied_at TEXT)');
  const row = db.prepare('SELECT MAX(version) AS v FROM _migrations').get();
  let v = row?.v ?? 0;
  for (let i = v; i < MIGRATIONS.length; i++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[i]);
      db.prepare("INSERT INTO _migrations (version, applied_at) VALUES (?, datetime('now'))").run(i + 1);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}

export function getSettings(db) {
  const out = {};
  for (const r of db.prepare('SELECT key, value FROM settings').all()) out[r.key] = r.value;
  return out;
}
