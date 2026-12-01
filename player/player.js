/* Routecast bus screen player.
 * Runs in the Android shell's WebView (or any browser for testing).
 * - Pulls its config (route, stops, ads) from the server and keeps a local copy for offline use.
 * - Caches every ad file on the device so playback never waits on 4G.
 * - Tracks the bus along its route from GPS and announces each stop.
 * - Logs every ad play with time and place, and uploads logs in batches.
 * URL options: ?key=rc_…  &sim=1 (simulated drive)  &diag=1 (status overlay)
 */
(() => {
  'use strict';
  const APP_VERSION = 'web-1.0.0';
  const W = 1280, H = 720;
  const qs = new URLSearchParams(location.search);
  const $ = (id) => document.getElementById(id);
  const body = document.body;

  // ---------- storage helpers (WebView localStorage can throw) ----------
  const store = {
    get(k, d = null) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
    del(k) { try { localStorage.removeItem(k); } catch {} },
  };

  // ---------- screen key ----------
  let KEY = qs.get('key') || store.get('rc_key');
  if (qs.get('key')) store.set('rc_key', qs.get('key'));
  const API = qs.get('api') || ''; // same origin by default

  // ---------- scale the 1280×720 stage to the display ----------
  function fit() {
    const s = Math.min(innerWidth / W, innerHeight / H);
    $('stage').style.transform = `translate(-50%, -50%) scale(${s})`;
  }
  addEventListener('resize', fit); fit();
  if (qs.get('diag')) body.classList.add('diag');

  // ---------- clock (IST) ----------
  const clockFmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
  setInterval(() => { $('top-clock').textContent = clockFmt.format(new Date()); }, 1000);
  $('top-clock').textContent = clockFmt.format(new Date());

  // ---------- geometry ----------
  const toR = (d) => (d * Math.PI) / 180;
  function dist(a, b) {
    const R = 6371000, dLat = toR(b.lat - a.lat), dLng = toR(b.lng - a.lng);
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(toR(a.lat)) * Math.cos(toR(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  }
  function bearing(a, b) {
    const y = Math.sin(toR(b.lng - a.lng)) * Math.cos(toR(b.lat));
    const x = Math.cos(toR(a.lat)) * Math.sin(toR(b.lat)) - Math.sin(toR(a.lat)) * Math.cos(toR(b.lat)) * Math.cos(toR(b.lng - a.lng));
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }
  const angDiff = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };

  // ---------- config ----------
  let cfg = store.get('rc_config');
  let configVersion = cfg?.version || null;

  async function fetchConfig() {
    if (!KEY) return;
    try {
      const r = await fetch(`${API}/api/player/config`, { headers: { 'X-Device-Key': KEY }, cache: 'no-store' });
      if (r.status === 401) { showSetup('This screen key is not recognised. Check it in the dashboard.'); return; }
      if (!r.ok) throw new Error('config ' + r.status);
      const c = await r.json();
      const changed = c.version !== configVersion;
      cfg = c; configVersion = c.version; store.set('rc_config', c);
      if (changed) { applyConfig(); cacheMedia(); }
    } catch (e) { diag.lastError = String(e.message || e); }
  }

  function applyConfig() {
    if (!cfg) return;
    $('top-route').textContent = cfg.route ? `Route ${cfg.route.code} · ${cfg.route.name}` : (cfg.bus ? cfg.bus.reg_no : 'Routecast');
    $('strip-l').textContent = cfg.settings?.house_strip_text || 'Advertise on this route';
    $('strip-r').textContent = cfg.settings?.house_strip_contact || 'routecast.in';
    stops = (cfg.stops || []).map((s) => ({ ...s }));
    track.reset();
    buildLoop();
    renderStops();
  }

  // ---------- media cache (Cache Storage) ----------
  const CACHE = 'rc-media-v1';
  const blobUrls = new Map(); // url -> objectURL
  async function cacheMedia() {
    if (!cfg || !('caches' in window)) return;
    const urls = new Set();
    for (const it of [...(cfg.items || []), ...(cfg.house || [])]) if (it.creative?.url) urls.add(it.creative.url);
    for (const s of cfg.stops || []) if (s.audio_url) urls.add(s.audio_url);
    try {
      const cache = await caches.open(CACHE);
      for (const u of urls) {
        const hit = await cache.match(u);
        if (!hit) {
          try { const r = await fetch(API + u); if (r.ok) await cache.put(u, r.clone()); } catch {}
        }
      }
      for (const req of await cache.keys()) {
        const path = new URL(req.url).pathname;
        if (!urls.has(path)) { await cache.delete(req); if (blobUrls.has(path)) { URL.revokeObjectURL(blobUrls.get(path)); blobUrls.delete(path); } }
      }
      diag.cached = urls.size;
    } catch (e) { diag.lastError = 'cache ' + e.message; }
  }
  async function mediaSrc(u) {
    if (blobUrls.has(u)) return blobUrls.get(u);
    if ('caches' in window) {
      try {
        const cache = await caches.open(CACHE);
        let r = await cache.match(u);
        if (!r) { const net = await fetch(API + u); if (net.ok) { await cache.put(u, net.clone()); r = net; } }
        if (r) { const url = URL.createObjectURL(await r.blob()); blobUrls.set(u, url); return url; }
      } catch {}
    }
    return API + u;
  }

  // ---------- GPS ----------
  let pos = null;          // latest {lat,lng,speed,acc,ts}
  let prevPos = null;
  let speedAvg = 0;        // m/s, smoothed
  let heading = null;
  function onFix(lat, lng, speed, acc, ts) {
    if (!isFinite(lat) || !isFinite(lng)) return;
    const p = { lat, lng, speed: isFinite(speed) && speed >= 0 ? speed : null, acc: acc ?? null, ts: ts || Date.now() };
    if (pos) {
      const d = dist(pos, p), dt = Math.max(0.5, (p.ts - pos.ts) / 1000);
      if (p.speed === null) p.speed = d / dt;
      if (d > 12) { heading = bearing(pos, p); prevPos = pos; }
    }
    speedAvg = speedAvg ? speedAvg * 0.8 + (p.speed || 0) * 0.2 : (p.speed || 0);
    pos = p;
    diag.fix = Date.now();
    track.update(p);
    renderStops();
  }
  // Android shell pushes fixes here (USB GPS or built-in).
  // The bus's GPS tracker (via the server) wins while it is fresh; the screen's own GPS is the fallback.
  let trackerAt = 0, trackerTs = 0;
  const trackerFresh = () => Date.now() - trackerAt < 15000;
  window.onNativeLocation = (lat, lng, speed, acc, ts) => { if (!trackerFresh()) onFix(+lat, +lng, speed == null ? NaN : +speed, acc == null ? null : +acc, ts ? +ts : Date.now()); };

  async function pollTracker() {
    if (KEY) {
      try {
        const r = await fetch(`${API}/api/player/position`, { headers: { 'X-Device-Key': KEY }, cache: 'no-store' });
        if (r.status === 200) {
          const p = await r.json();
          diag.tracker = `${p.age_s}s old`;
          if (p.age_s <= 30) {
            trackerAt = Date.now();
            if (p.ts !== trackerTs) { trackerTs = p.ts; onFix(+p.lat, +p.lng, p.speed == null ? NaN : +p.speed, null, Date.now() - p.age_s * 1000); }
          }
        } else diag.tracker = r.status === 204 ? 'not linked' : 'error ' + r.status;
      } catch { diag.tracker = 'offline'; }
    }
    setTimeout(pollTracker, 2000);
  }

  function startGps() {
    if (qs.get('sim')) return startSim();
    pollTracker();
    if (window.RoutecastNative) return; // shell will call onNativeLocation
    if ('geolocation' in navigator) {
      navigator.geolocation.watchPosition(
        (g) => { if (!trackerFresh()) onFix(g.coords.latitude, g.coords.longitude, g.coords.speed, g.coords.accuracy, g.timestamp); },
        (e) => { diag.gpsError = e.message; },
        { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 },
      );
    }
  }

  // Simulated drive along the stops, for testing without a bus.
  function startSim() {
    const speed = Number(qs.get('simspeed') || 12); // m/s
    let seg = 0, t = 0, dir = 1;
    setInterval(() => {
      if (!stops.length) return;
      if (stops.length === 1) { onFix(stops[0].lat + 0.002, stops[0].lng, 0, 5); return; }
      const a = stops[seg], b = stops[seg + dir];
      if (!b) { dir = -dir; return; }
      const L = Math.max(1, dist(a, b));
      t += speed / L;
      if (t >= 1) { t = 0; seg += dir; if (!stops[seg + dir]) dir = -dir; return; }
      onFix(a.lat + (b.lat - a.lat) * t, a.lng + (b.lng - a.lng) * t, speed, 5);
    }, 1000);
  }

  // ---------- route tracking ----------
  let stops = [];
  const track = {
    last: null,      // index of last stop we were at
    dir: 0,          // +1 up the list, -1 down, 0 unknown
    next: null,      // index of next stop
    atStop: false,
    announced: null, // index announced for the current approach
    reset() { this.last = null; this.dir = 0; this.next = null; this.atStop = false; this.announced = null; this.minD = Infinity; this.fixes = 0; },
    update(p) {
      if (!stops.length) return;
      // nearest stop
      let n = 0, nd = Infinity;
      stops.forEach((s, i) => { const d = dist(p, s); if (d < nd) { nd = d; n = i; } });
      const inside = nd <= (stops[n].radius_m || 60);
      if (inside) {
        if (this.last !== null && n !== this.last && Math.abs(n - this.last) <= 3) this.dir = Math.sign(n - this.last);
        this.last = n; this.atStop = true;
      } else if (this.atStop) {
        this.atStop = false;
        // leaving a terminus: turn around
        if (this.last === 0 && this.dir === -1) this.dir = 1;
        if (this.last === stops.length - 1 && this.dir === 1) this.dir = -1;
      }
      // guess direction from heading when unknown
      if (!this.dir && heading !== null) {
        const ref = this.last ?? n;
        const up = stops[ref + 1], down = stops[ref - 1];
        const bu = up ? angDiff(heading, bearing(p, up)) : 999;
        const bd = down ? angDiff(heading, bearing(p, down)) : 999;
        if (Math.min(bu, bd) < 70) this.dir = bu <= bd ? 1 : -1;
      }
      // next stop
      let next;
      if (this.last === null) {
        next = n; // heading for the nearest stop until we know better
        if (this.dir && heading !== null && angDiff(heading, bearing(p, stops[n])) > 100 && stops[n + this.dir]) next = n + this.dir;
      } else if (this.dir) {
        next = this.last + this.dir;
        if (!stops[next]) next = this.last - this.dir; // at terminus, about to turn
      } else {
        next = n === this.last ? (stops[n + 1] ? n + 1 : n - 1) : n;
      }
      if (next !== this.next) { this.next = next; this.announced = null; this.minD = Infinity; }
      const ns = stops[this.next];
      const arriveR = cfg?.settings?.arrive_radius_m || 150;
      if (!ns) return;
      const dn = dist(p, ns);
      // Passed a stop without entering its circle (GPS gap, wide road): we got close, now moving away.
      if (this.minD < arriveR && dn > this.minD + 30 && dn > (ns.radius_m || 60)) {
        if (this.last !== null && this.next !== this.last) this.dir = Math.sign(this.next - this.last) || this.dir;
        this.last = this.next; this.minD = Infinity;
        return this.update(p);
      }
      this.minD = Math.min(this.minD ?? Infinity, dn);
      // Don't announce the stop we're parked at when the screen first switches on.
      if ((this.fixes = (this.fixes || 0) + 1) <= 2 && dn <= arriveR) { this.announced = this.next; return; }
      // arrival announcement
      if (this.announced !== this.next && dn <= arriveR) {
        this.announced = this.next;
        arrive(ns);
      }
    },
  };

  // minutes along the route from here to stop index i (via intermediate stops)
  function etaMinutes(i) {
    if (!pos || track.next === null || !stops[i]) return null;
    const v = Math.max(4, speedAvg || 0) ; // assume at least ~15 km/h in traffic
    let m = dist(pos, stops[track.next]) * 1.25;
    const step = track.dir || (i >= track.next ? 1 : -1);
    for (let k = track.next; k !== i && stops[k + step]; k += step) m += dist(stops[k], stops[k + step]) * 1.25;
    return m / v / 60;
  }

  function sponsorFor(stopId) {
    const s = (cfg?.sponsors || []).find((x) => x.stop_id === stopId);
    return s ? s.line : null;
  }

  function renderStops() {
    const has = stops.length > 0;
    const ns = has && track.next !== null ? stops[track.next] : null;
    if (!has) {
      $('ns-name').textContent = cfg?.bus ? 'Route not set' : 'Welcome aboard';
      $('ns-ml').textContent = ''; $('ns-min').textContent = ''; $('ns-unit').textContent = '';
    } else if (!ns) {
      $('ns-name').textContent = pos ? 'Finding route…' : 'Finding location…';
      $('ns-ml').textContent = ''; $('ns-min').textContent = ''; $('ns-unit').textContent = '';
    } else {
      $('ns-name').textContent = ns.name_en;
      $('ns-ml').textContent = ns.name_ml || '';
      const m = etaMinutes(track.next);
      if (m !== null && pos && dist(pos, ns) <= (cfg?.settings?.arrive_radius_m || 150)) { $('ns-min').textContent = 'Now'; $('ns-unit').textContent = ''; }
      else { $('ns-min').textContent = m === null ? '–' : Math.max(1, Math.round(m)); $('ns-unit').textContent = 'min away'; }
    }
    const sp = ns ? sponsorFor(ns.id) : null;
    $('ns-sponsor').textContent = sp ? `Brought to you by ${sp}` : '';
    // upcoming three stops
    const up = $('upcoming'); up.innerHTML = '';
    if (ns && track.dir) {
      for (let k = 1, i = track.next + track.dir; k <= 3 && stops[i]; k++, i += track.dir) {
        const m = etaMinutes(i);
        const d = document.createElement('div'); d.className = 'u';
        d.innerHTML = `<span class="o"></span><span class="n"></span><span class="m"></span>`;
        d.querySelector('.n').textContent = stops[i].name_en;
        d.querySelector('.m').textContent = m === null ? '' : `${Math.max(1, Math.round(m))} min`;
        up.appendChild(d);
      }
    }
    up.style.display = up.children.length ? '' : 'none';
    // full-screen bar
    $('fb-name').textContent = ns ? ns.name_en : (cfg?.route ? `Route ${cfg.route.code}` : 'Routecast');
    $('fb-ml').textContent = ns?.name_ml || '';
    const m = ns ? etaMinutes(track.next) : null;
    $('fb-min').textContent = m === null ? '' : `${Math.max(1, Math.round(m))} min`;
  }
  setInterval(renderStops, 5000);

  // ---------- announcements ----------
  let audioCtx = null;
  function chime() {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const t = audioCtx.currentTime;
      [[880, 0], [660, 0.28]].forEach(([f, d]) => {
        const o = audioCtx.createOscillator(), g = audioCtx.createGain();
        o.frequency.value = f; o.type = 'sine';
        g.gain.setValueAtTime(0.0001, t + d); g.gain.exponentialRampToValueAtTime(0.35, t + d + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.5);
        o.connect(g).connect(audioCtx.destination); o.start(t + d); o.stop(t + d + 0.55);
      });
    } catch {}
  }
  function speak(text, lang) {
    return new Promise((res) => {
      if (!('speechSynthesis' in window)) return res();
      try {
        const u = new SpeechSynthesisUtterance(text); u.lang = lang; u.rate = 0.95;
        const v = speechSynthesis.getVoices().find((x) => x.lang && x.lang.toLowerCase().startsWith(lang.slice(0, 2)));
        if (v) u.voice = v; else if (lang.startsWith('ml')) return res(); // no Malayalam voice installed
        u.onend = res; u.onerror = res; speechSynthesis.speak(u); setTimeout(res, 8000);
      } catch { res(); }
    });
  }
  async function announce(stop) {
    chime();
    await new Promise((r) => setTimeout(r, 900));
    if (stop.audio_url) {
      try { const a = new Audio(await mediaSrc(stop.audio_url)); await a.play(); return; } catch {}
    }
    const sp = sponsorFor(stop.id);
    const en = `Next stop, ${stop.name_en}.${sp ? ` Brought to you by ${sp}.` : ''}`;
    const ml = stop.name_ml ? `അടുത്ത സ്റ്റോപ്പ്, ${stop.name_ml}` : '';
    // Inside the Android app, use Android's own text-to-speech (it has Malayalam voices).
    if (window.RoutecastNative?.announce) { try { window.RoutecastNative.announce(en, ml); return; } catch {} }
    await speak(en, 'en-IN');
    if (ml) await speak(ml, 'ml-IN');
  }

  let arriving = false;
  function arrive(stop) {
    arriving = true;
    $('ar-name').textContent = stop.name_en;
    $('ar-ml').textContent = stop.name_ml ? `${stop.name_ml} എത്തി` : '';
    const sp = sponsorFor(stop.id);
    $('ar-sponsor').textContent = sp ? `Brought to you by ${sp}` : '';
    const after = track.dir ? stops[stops.indexOf(stop) + track.dir] : null;
    $('strip-l').textContent = 'Please check your belongings';
    $('strip-r').textContent = after ? `Next: ${after.name_en}` : (cfg?.settings?.house_strip_contact || 'routecast.in');
    body.classList.add('arriving');
    player.pause();
    announce(stop);
    setTimeout(() => {
      arriving = false;
      body.classList.remove('arriving');
      $('strip-l').textContent = cfg?.settings?.house_strip_text || 'Advertise on this route';
      $('strip-r').textContent = cfg?.settings?.house_strip_contact || 'routecast.in';
      player.resume();
    }, (cfg?.settings?.arrive_seconds || 10) * 1000);
  }

  // ---------- ad loop ----------
  // Every premium booking plays full screen once per loop; every standard booking plays in the
  // panel once per loop; house ads fill in when little is sold.
  let loop = [];
  let li = 0;
  function buildLoop() {
    const items = cfg?.items || [];
    const prem = items.filter((x) => x.tier === 'premium').map((x) => ({ ...x, mode: 'full' }));
    const std = items.filter((x) => x.tier === 'standard').map((x) => ({ ...x, mode: 'panel' }));
    const house = (cfg?.house || []).map((x) => ({ ...x, tier: 'house', mode: 'full' }));
    // interleave premium and standard evenly
    const out = [];
    const total = prem.length + std.length;
    let pi = 0, si = 0;
    for (let k = 0; k < total; k++) {
      const wantP = prem.length && (si >= std.length || (pi + 1) / prem.length <= (si + 1) / std.length);
      out.push(wantP ? prem[pi++] : std[si++]);
    }
    // house ads: one per loop, more when the loop is short
    const fill = house.length ? house : [{ tier: 'house', mode: 'full', builtin: true }];
    const houseCount = Math.max(1, 6 - out.length);
    for (let k = 0; k < houseCount; k++) out.splice(Math.round(((k + 1) * out.length) / (houseCount + 1)), 0, fill[k % fill.length]);
    loop = out; li = 0;
    diag.loop = `${prem.length}P ${std.length}S ${houseCount}H`;
  }

  const player = {
    timer: null, current: null, startedAt: 0, el: null, paused: false,
    async next() {
      clearTimeout(this.timer);
      if (this.paused) return;
      if (!loop.length) buildLoop();
      const it = loop[li % loop.length]; li++;
      await this.show(it);
    },
    async show(it) {
      this.finishLog();
      this.current = it; this.startedAt = Date.now();
      const slot = it.mode === 'full' ? $('full-slot') : $('panel-slot');
      body.classList.toggle('mode-full', it.mode === 'full');
      if (it.mode === 'panel') $('full-slot').innerHTML = ''; else $('panel-slot').innerHTML = houseHtml('panel');
      slot.innerHTML = '';
      let secs = it.creative?.duration_s || cfg?.settings?.default_image_seconds || 15;
      if (it.builtin || !it.creative) {
        slot.innerHTML = houseHtml(it.mode);
        secs = 12;
      } else if (it.creative.mime.startsWith('video')) {
        const v = document.createElement('video');
        v.muted = true; v.playsInline = true; v.autoplay = true; v.className = 'fade';
        v.src = await mediaSrc(it.creative.url);
        v.onended = () => this.next();
        v.onerror = () => this.next();
        slot.appendChild(v); this.el = v;
        v.play().catch(() => {});
        secs = Math.max(secs, 5) + 5; // safety net if 'ended' never fires
      } else {
        const img = document.createElement('img'); img.className = 'fade'; img.alt = '';
        img.src = await mediaSrc(it.creative.url);
        slot.appendChild(img); this.el = img;
      }
      this.timer = setTimeout(() => this.next(), secs * 1000);
      renderStops();
    },
    pause() {
      this.paused = true; clearTimeout(this.timer);
      if (this.el && this.el.tagName === 'VIDEO') try { this.el.pause(); } catch {}
      this.finishLog();
    },
    resume() { this.paused = false; this.next(); },
    finishLog() {
      const it = this.current; if (!it || !this.startedAt) return;
      const secs = (Date.now() - this.startedAt) / 1000;
      this.startedAt = 0;
      if (it.tier === 'house' || !it.booking_id || secs < 3) return;
      logPlay(it, secs);
    },
  };

  function houseHtml(mode) {
    const route = cfg?.route ? `Route ${cfg.route.code}` : 'this route';
    const contact = cfg?.settings?.house_strip_contact || 'routecast.in';
    const big = mode === 'full';
    return `<div class="house" style="--eb:${big ? 20 : 15}px;--h:${big ? 92 : 56}px;--p:${big ? 30 : 20}px">
      <svg viewBox="0 0 300 700" aria-hidden="true"><path d="M280 -10 C 200 80, 190 150, 190 230 C 190 360, 80 400, 60 520 C 50 600, 70 660, 60 720" stroke="#1C2C5C" stroke-width="22" fill="none" stroke-linecap="round"/><circle cx="190" cy="230" r="24" fill="#0B1530" stroke="#C6FF3D" stroke-width="10"/></svg>
      <div class="eb">YOUR BRAND, HERE</div>
      <div class="h">Thousands of eyes.<br>Every single day.</div>
      <div class="p">Advertise on ${escapeHtml(route)}.</div>
      <div class="c">${escapeHtml(contact)}</div></div>`;
  }
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- logging & reporting ----------
  let plays = store.get('rc_plays', []);
  let positions = [];
  let seq = store.get('rc_seq', 0);
  function logPlay(it, secs) {
    seq++; store.set('rc_seq', seq);
    plays.push({
      client_id: `${Date.now().toString(36)}-${seq}`,
      booking_id: it.booking_id, creative_id: it.creative?.id, advertiser_id: it.advertiser_id, tier: it.tier,
      played_at: new Date(Date.now() - secs * 1000).toISOString(), duration_s: Math.round(secs * 10) / 10,
      lat: pos?.lat ?? null, lng: pos?.lng ?? null,
    });
    if (plays.length > 5000) plays = plays.slice(-5000);
    store.set('rc_plays', plays);
  }
  setInterval(() => { if (pos && Date.now() - pos.ts < 30000) positions.push({ ts: new Date(pos.ts).toISOString(), lat: pos.lat, lng: pos.lng, speed: pos.speed }); if (positions.length > 2000) positions = positions.slice(-2000); }, 15000);

  async function report() {
    if (!KEY) return;
    const sendPlays = plays.slice(0, 1000), sendPos = positions.slice(0, 1000);
    const status = {
      app_version: (window.RoutecastNative?.version ? `${window.RoutecastNative.version()} / ` : '') + APP_VERSION,
      screen: `${innerWidth}x${innerHeight}`, uptime_min: Math.round(performance.now() / 60000),
      gps_age_s: diag.fix ? Math.round((Date.now() - diag.fix) / 1000) : null, cached: diag.cached ?? null,
      queue: plays.length, config: configVersion, error: diag.lastError || null,
    };
    try {
      const r = await fetch(`${API}/api/player/report`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Device-Key': KEY },
        body: JSON.stringify({ plays: sendPlays, positions: sendPos, status }),
      });
      if (!r.ok) throw new Error('report ' + r.status);
      const j = await r.json();
      plays = plays.slice(sendPlays.length); store.set('rc_plays', plays);
      positions = positions.slice(sendPos.length);
      diag.lastReport = Date.now(); diag.lastError = null;
      if (j.version && j.version !== configVersion) fetchConfig();
    } catch (e) { diag.lastError = String(e.message || e); }
  }

  // ---------- diagnostics overlay ----------
  const diag = {};
  setInterval(() => {
    if (!body.classList.contains('diag')) return;
    $('diag').textContent = [
      `${APP_VERSION}  key ${KEY ? KEY.slice(0, 7) + '…' : 'none'}`,
      `gps ${pos ? `${pos.lat.toFixed(5)}, ${pos.lng.toFixed(5)}  ${(speedAvg * 3.6).toFixed(0)} km/h  ${Math.round((Date.now() - pos.ts) / 1000)}s ago` : 'no fix'}`,
      `tracker ${diag.tracker || '-'}${trackerFresh() ? '  (in use)' : ''}`,
      `stop last=${track.last} next=${track.next} dir=${track.dir}`,
      `loop ${diag.loop || '-'}  cached ${diag.cached ?? '-'}  queue ${plays.length}`,
      `report ${diag.lastReport ? Math.round((Date.now() - diag.lastReport) / 1000) + 's ago' : 'never'}  ${diag.lastError || ''}`,
    ].join('\n');
  }, 1000);
  // five quick taps toggle the overlay
  let taps = []; addEventListener('pointerdown', () => { const t = Date.now(); taps = taps.filter((x) => t - x < 2000); taps.push(t); if (taps.length >= 5) { body.classList.toggle('diag'); taps = []; } });

  // ---------- setup ----------
  function showSetup(msg) {
    body.classList.add('setup');
    if (msg) $('setup-msg').textContent = msg;
    $('setup-key').value = KEY || '';
  }
  $('setup-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const k = $('setup-key').value.trim(); if (!k) return;
    KEY = k; store.set('rc_key', k); store.del('rc_config'); cfg = null; configVersion = null;
    body.classList.remove('setup'); boot();
  });

  // ---------- boot ----------
  let booted = false;
  async function boot() {
    if (!KEY) { showSetup(); return; }
    if (cfg) applyConfig();
    await fetchConfig();
    if (!booted) {
      booted = true;
      startGps();
      player.next();
      setInterval(fetchConfig, 3 * 60 * 1000);
      setInterval(report, 60 * 1000);
      setTimeout(report, 10 * 1000);
      // reload the page once a day at ~03:30 IST to clear memory
      setInterval(() => { const h = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }); if (h === '03:30') location.reload(); }, 60 * 1000);
    }
  }
  if ('speechSynthesis' in window) speechSynthesis.getVoices();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  boot();

  // expose for testing
  window.__rc = { track, get loop() { return loop; }, get pos() { return pos; }, arrive, player };
})();
