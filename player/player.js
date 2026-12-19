/* Routecast bus screen player.
 * Runs in the Android shell's WebView (or any browser for testing).
 * - Pulls its config (route, stops, ads) from the server and keeps a local copy for offline use.
 * - Caches every ad file on the device so playback never waits on 4G.
 * - Tracks the bus along its route from GPS and shows the next stop along the bottom.
 * - Plays songs under the ads; an ad with its own sound pauses the song and the song picks up after it.
 * - Logs every ad play with time and place, and uploads logs in batches.
 * URL options: ?key=rc_…  &sim=1 (simulated drive)  &diag=1 (status overlay)
 */
(() => {
  'use strict';
  const APP_VERSION = 'web-1.1.0';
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
    music.sync();
  }
  const setting = (k, d) => { const v = cfg?.settings?.[k]; return v === undefined || v === null || Number.isNaN(v) ? d : v; };

  // ---------- media cache (Cache Storage) ----------
  const CACHE = 'rc-media-v1';
  const blobUrls = new Map(); // url -> objectURL
  async function cacheMedia() {
    if (!cfg || !('caches' in window)) return;
    const urls = new Set();
    for (const it of [...(cfg.items || []), ...(cfg.house || [])]) if (it.creative?.url) urls.add(it.creative.url);
    for (const s of cfg.stops || []) if (s.audio_url) urls.add(s.audio_url);
    for (const s of cfg.songs || []) if (s.url) urls.add(s.url);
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
        const r = await cache.match(u);
        // Not on the device yet: play straight from the server now; cacheMedia() keeps a copy for next time.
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

  let lastCmd = store.get('rc_cmd');
  function runCmd(cmd) { if (String(cmd).startsWith('sound-test:')) soundTest(cmd); }

  async function pollTracker() {
    if (KEY) {
      try {
        const r = await fetch(`${API}/api/player/position`, { headers: { 'X-Device-Key': KEY }, cache: 'no-store' });
        if (r.status === 200) {
          const p = await r.json();
          if (p.cmd && p.cmd !== lastCmd) { lastCmd = p.cmd; store.set('rc_cmd', p.cmd); runCmd(p.cmd); }
          diag.tracker = p.linked === false ? 'not linked' : `${p.age_s}s old`;
          if (p.linked !== false && p.age_s <= 30 && !qs.get('sim')) {
            trackerAt = Date.now();
            if (p.ts !== trackerTs) { trackerTs = p.ts; onFix(+p.lat, +p.lng, p.speed == null ? NaN : +p.speed, null, Date.now() - p.age_s * 1000); }
          }
        } else diag.tracker = r.status === 204 ? 'not linked' : 'error ' + r.status;
      } catch { diag.tracker = 'offline'; }
    }
    setTimeout(pollTracker, 2000);
  }

  function startGps() {
    pollTracker(); // also carries commands from the dashboard
    if (qs.get('sim')) return startSim();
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
        if (setting('stop_announce', 0)) arrive(ns);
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
    const near = !!(ns && pos && dist(pos, ns) <= (cfg?.settings?.arrive_radius_m || 150));
    body.classList.toggle('near', near);
    $('fb-label').textContent = !ns ? (cfg?.route ? 'ROUTE' : '') : near ? 'ARRIVING NOW' : 'NEXT STOP';
    $('fb-name').textContent = ns ? ns.name_en : (cfg?.route ? `${cfg.route.code} · ${cfg.route.name}` : 'Routecast');
    $('fb-ml').textContent = ns?.name_ml || '';
    const m = ns ? etaMinutes(track.next) : null;
    $('fb-min').textContent = m === null || near ? '' : `${Math.max(1, Math.round(m))} min`;
  }
  setInterval(renderStops, 5000);

  // ---------- sound ----------
  // One speaker, three users. Highest first: a test or stop announcement, an ad with its own sound, the songs.
  // Whoever is higher pauses the ones below, and they pick up where they stopped.
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const sound = { autoplay: null, chime: null, test: null };

  // A two-note chime, built once as a small WAV so it plays the same way as every other sound.
  let chimeUrl = null;
  function chimeSrc() {
    if (chimeUrl) return chimeUrl;
    const rate = 22050, n = Math.floor(rate * 0.95), pcm = new Int16Array(n);
    for (const [f, at] of [[880, 0], [660, 0.3]]) {
      for (let i = 0; i < rate * 0.6; i++) {
        const k = Math.floor(at * rate) + i; if (k >= n) break;
        const t = i / rate;
        pcm[k] += Math.round(Math.sin(2 * Math.PI * f * t) * Math.min(1, t / 0.015) * Math.exp(-t * 6) * 11000);
      }
    }
    const h = new DataView(new ArrayBuffer(44)), str = (o, x) => { for (let i = 0; i < x.length; i++) h.setUint8(o + i, x.charCodeAt(i)); };
    str(0, 'RIFF'); h.setUint32(4, 36 + n * 2, true); str(8, 'WAVEfmt '); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
    h.setUint32(24, rate, true); h.setUint32(28, rate * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true); str(36, 'data'); h.setUint32(40, n * 2, true);
    chimeUrl = URL.createObjectURL(new Blob([h.buffer, pcm.buffer], { type: 'audio/wav' }));
    return chimeUrl;
  }
  // Plays one sound to its end. Answers 'ok', 'blocked' (the TV refused to start sound), 'error' or 'timeout'.
  function playClip(src, vol = 1, maxMs = 20000) {
    return new Promise((res) => {
      let done = false; const a = new Audio();
      const end = (r) => { if (done) return; done = true; clearTimeout(t); try { a.pause(); } catch {} res(r); };
      const t = setTimeout(() => end('timeout'), maxMs);
      a.volume = vol; a.onended = () => end('ok'); a.onerror = () => end('error'); a.src = src;
      try { const p = a.play(); if (p && p.catch) p.catch((e) => end(e && e.name === 'NotAllowedError' ? 'blocked' : 'error')); } catch { end('error'); }
    });
  }
  function voices() {
    if (window.RoutecastNative?.voice) { try { return 'tv ' + window.RoutecastNative.voice(); } catch {} }
    if (!('speechSynthesis' in window)) return 'none';
    const v = speechSynthesis.getVoices();
    const has = (l) => v.some((x) => x.lang && x.lang.toLowerCase().startsWith(l));
    return v.length ? `${v.length}${has('en') ? ' en' : ''}${has('ml') ? ' ml' : ''}` : 'none';
  }
  function speak(text, lang) {
    return new Promise((res) => {
      if (!('speechSynthesis' in window)) return res('unsupported');
      try {
        const u = new SpeechSynthesisUtterance(text); u.lang = lang; u.rate = 0.95;
        const v = speechSynthesis.getVoices().find((x) => x.lang && x.lang.toLowerCase().startsWith(lang.slice(0, 2)));
        if (v) u.voice = v; else if (lang.startsWith('ml')) return res('no-voice'); // no Malayalam voice installed
        u.onend = () => res('ok'); u.onerror = () => res('error'); speechSynthesis.speak(u); setTimeout(() => res('timeout'), 12000);
      } catch { res('error'); }
    });
  }
  async function say(en, ml) {
    // Inside the Android app, use Android's own text-to-speech (it has Malayalam voices).
    if (window.RoutecastNative?.announce) { try { window.RoutecastNative.announce(en, ml || ''); await sleep(2500 + 75 * (en.length + (ml || '').length)); return 'tv'; } catch {} }
    const r = await speak(en, 'en-IN');
    if (ml) await speak(ml, 'ml-IN');
    return r;
  }
  async function announce(stop) {
    sound.chime = await playClip(chimeSrc(), 1, 3000);
    if (stop.audio_url && (await playClip(await mediaSrc(stop.audio_url), 1, 30000)) === 'ok') return;
    const sp = sponsorFor(stop.id);
    await say(`Next stop, ${stop.name_en}.${sp ? ` Brought to you by ${sp}.` : ''}`, stop.name_ml ? `അടുത്ത സ്റ്റോപ്പ്, ${stop.name_ml}` : '');
  }

  // Songs: audio files play one after another under the ads. Anything in `blocks` (an ad with sound, a test) pauses them.
  const music = {
    el: null, cur: null, order: [], blocks: new Set(), fadeT: null, gen: 0, fails: 0, state: 'off',
    list() { return setting('music_on', 1) ? (cfg?.songs || []).filter((x) => x.mime.startsWith('audio')) : []; },
    vol() { return Math.max(0, Math.min(1, setting('music_volume', 70) / 100)); },
    sync() {
      const list = this.list();
      if (!list.length || (this.cur && !list.some((x) => x.id === this.cur.id))) {
        this.gen++; this.cur = null; clearInterval(this.fadeT);
        if (this.el) { try { this.el.pause(); } catch {} }
        this.state = list.length ? 'idle' : 'off';
        if (!list.length) return;
      }
      if (this.blocks.size) return this.pause();
      if (!this.cur) return this.nextSong();
      this.play();
    },
    block(why) { this.blocks.add(why); this.sync(); },
    unblock(why) { if (this.blocks.delete(why)) this.sync(); },
    fade(to, ms, then) {
      clearInterval(this.fadeT);
      const a = this.el; if (!a) return;
      const from = a.volume, t0 = Date.now();
      this.fadeT = setInterval(() => {
        const k = Math.min(1, (Date.now() - t0) / ms);
        try { a.volume = from + (to - from) * k; } catch {}
        if (k >= 1) { clearInterval(this.fadeT); if (then) then(); }
      }, 50);
    },
    async nextSong() {
      const list = this.list(); if (!list.length) return;
      const my = ++this.gen;
      if (!this.order.length) {
        this.order = list.map((x) => x.id).sort(() => Math.random() - 0.5);
        if (list.length > 1 && this.cur && this.order[0] === this.cur.id) this.order.push(this.order.shift());
      }
      const id = this.order.shift();
      const song = list.find((x) => x.id === id) || list[0];
      this.cur = song;
      if (!this.el) {
        this.el = new Audio(); this.el.preload = 'auto';
        this.el.onended = () => { this.fails = 0; this.nextSong(); };
        this.el.onerror = () => { this.state = 'error'; this.fails++; const g = this.gen; setTimeout(() => { if (g === this.gen) this.nextSong(); }, Math.min(60000, 3000 * this.fails)); };
      }
      const src = await mediaSrc(song.url);
      if (my !== this.gen) return;
      this.el.src = src;
      if (this.blocks.size) { this.state = 'paused'; return; }
      this.play();
    },
    play() {
      const a = this.el; if (!a || !this.cur) return;
      if (!a.paused) { this.state = 'playing'; return this.fade(this.vol(), 400); }
      try { a.volume = 0; } catch {}
      const p = a.play();
      const ok = () => { this.state = 'playing'; sound.autoplay = 'ok'; this.fade(this.vol(), 600); };
      if (p && p.then) p.then(ok, (e) => { if (e && e.name === 'NotAllowedError') { this.state = 'blocked'; sound.autoplay = 'blocked'; } });
      else ok();
    },
    pause() {
      const a = this.el; if (!a || a.paused) { if (this.cur) this.state = 'paused'; return; }
      this.state = 'paused';
      this.fade(0, 300, () => { if (this.blocks.size) try { a.pause(); } catch {} });
    },
  };

  // A stop takes over the screen and speaks only when "Announce stops" is switched on. Whatever was playing waits and then carries on.
  function arrive(stop) {
    $('ar-name').textContent = stop.name_en;
    $('ar-ml').textContent = stop.name_ml ? `${stop.name_ml} എത്തി` : '';
    const sp = sponsorFor(stop.id);
    $('ar-sponsor').textContent = sp ? `Brought to you by ${sp}` : '';
    const after = track.dir ? stops[stops.indexOf(stop) + track.dir] : null;
    $('strip-l').textContent = 'Please check your belongings';
    $('strip-r').textContent = after ? `Next: ${after.name_en}` : (cfg?.settings?.house_strip_contact || 'routecast.in');
    body.classList.add('arriving');
    player.hold('stop'); music.block('stop');
    const t0 = Date.now();
    announce(stop).then(async () => {
      await sleep(Math.max(0, (cfg?.settings?.arrive_seconds || 10) * 1000 - (Date.now() - t0)));
      body.classList.remove('arriving');
      $('strip-l').textContent = cfg?.settings?.house_strip_text || 'Advertise on this route';
      $('strip-r').textContent = cfg?.settings?.house_strip_contact || 'routecast.in';
      player.release('stop'); music.unblock('stop');
    });
  }

  // Asked for from the dashboard: prove this TV can make sound, and report exactly what happened.
  let testing = false;
  async function soundTest(id) {
    if (testing) return; testing = true;
    const res = { id, at: new Date().toISOString() };
    $('toast').textContent = 'Sound test: you should hear a chime, then a voice'; body.classList.add('toast');
    player.hold('test'); music.block('test');
    await sleep(400);
    res.chime = await playClip(chimeSrc(), 1, 3000);
    res.voices = voices();
    res.speech = await say('This is a Routecast sound test.', '');
    sound.test = res;
    body.classList.remove('toast');
    player.release('test'); music.unblock('test');
    testing = false;
    report();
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
    // Free Wi-Fi slide: after every N items, when this bus has Wi-Fi set up.
    const wifi = cfg?.wifi;
    let wifiCount = 0;
    if (wifi?.ssid && typeof qrcode === 'function') {
      const every = Math.max(2, Number(wifi.every) || 6);
      for (let k = every; k <= out.length; k += every + 1) { out.splice(k, 0, { tier: 'house', kind: 'wifi', mode: 'full', builtin: true }); wifiCount++; }
      if (!wifiCount) { out.push({ tier: 'house', kind: 'wifi', mode: 'full', builtin: true }); wifiCount = 1; }
    }
    loop = out; li = 0;
    diag.loop = `${prem.length}P ${std.length}S ${houseCount}H ${wifiCount}W`;
  }

  const videoSongs = () => (setting('music_on', 1) ? (cfg?.songs || []).filter((x) => x.mime.startsWith('video')) : []);

  const player = {
    timer: null, current: null, el: null, gen: 0, holds: new Set(),
    remaining: 0, endsAt: 0, segStart: 0, playedMs: 0, firstAt: 0, sinceSong: 0, songI: 0,
    get held() { return this.holds.size > 0; },
    async next() {
      clearTimeout(this.timer);
      if (this.held) { this.finishLog(); this.current = null; return; } // release() starts the next one
      if (!loop.length) buildLoop();
      const vs = videoSongs(), every = setting('video_song_every', 4);
      let it;
      if (vs.length && every > 0 && this.sinceSong >= every) {
        it = { kind: 'song', tier: 'song', mode: 'full', creative: vs[this.songI++ % vs.length] }; this.sinceSong = 0;
      } else { it = loop[li % loop.length]; li++; this.sinceSong++; }
      await this.show(it);
    },
    async show(it) {
      this.finishLog();
      const my = ++this.gen;
      clearTimeout(this.timer);
      this.current = it; this.el = null; this.playedMs = 0; this.segStart = 0; this.firstAt = Date.now();
      const slot = it.mode === 'full' ? $('full-slot') : $('panel-slot');
      body.classList.toggle('mode-full', it.mode === 'full');
      if (it.mode === 'panel') $('full-slot').innerHTML = ''; else $('panel-slot').innerHTML = houseHtml('panel');
      slot.innerHTML = '';
      const cap = Math.max(5, setting('max_ad_seconds', 30)); // no ad slot runs longer than this
      let secs = Math.min(cap, it.creative?.duration_s || cfg?.settings?.default_image_seconds || 15);
      if (it.kind === 'wifi') {
        slot.innerHTML = wifiHtml();
        secs = 15;
        music.unblock('ad');
      } else if (it.builtin || !it.creative) {
        slot.innerHTML = houseHtml(it.mode);
        secs = 12;
        music.unblock('ad');
      } else if (it.creative.mime.startsWith('video')) {
        const song = it.kind === 'song';
        secs = song ? 900 : cap; // an ad video plays to its end or to the slot limit, whichever comes first
        this.remaining = secs * 1000;
        const v = document.createElement('video');
        v.playsInline = true; v.preload = 'auto'; v.className = 'fade';
        v.muted = !(song || setting('ad_sound', 1));
        try { v.volume = Math.max(0, Math.min(1, (song ? setting('music_volume', 70) : setting('ad_volume', 100)) / 100)); } catch {}
        const src = await mediaSrc(it.creative.url);
        if (my !== this.gen) return;
        v.onended = () => { if (my === this.gen) this.next(); };
        v.onerror = () => { if (my === this.gen) this.next(); };
        v.onloadedmetadata = () => {
          if (my !== this.gen) return;
          // Only a video that really has sound takes the speaker from the songs.
          if (!v.muted && v.mozHasAudio !== false) music.block('ad'); else music.unblock('ad');
          if (song && isFinite(v.duration) && v.duration > 0) { this.remaining = (v.duration - v.currentTime + 5) * 1000; if (!this.held) this.arm(); }
        };
        v.src = src;
        slot.appendChild(v); this.el = v;
        if (!this.held) this.playVideo();
      } else {
        this.remaining = secs * 1000;
        const img = document.createElement('img'); img.className = 'fade'; img.alt = '';
        const src = await mediaSrc(it.creative.url);
        if (my !== this.gen) return;
        img.src = src;
        slot.appendChild(img); this.el = img;
        music.unblock('ad');
      }
      this.remaining = secs * 1000;
      if (!this.held) this.arm();
      renderStops();
    },
    playVideo() {
      const v = this.el; if (!v || v.tagName !== 'VIDEO') return;
      const p = v.play();
      if (p && p.catch) p.then(() => { if (!v.muted) sound.autoplay = 'ok'; }, (e) => {
        // The TV refused to start a video with sound by itself: show it silent instead of a blank screen.
        if (e && e.name === 'NotAllowedError' && !v.muted) { sound.autoplay = 'blocked'; v.muted = true; music.unblock('ad'); v.play().catch(() => {}); }
      });
    },
    arm() {
      clearTimeout(this.timer);
      this.segStart = Date.now(); this.endsAt = Date.now() + this.remaining;
      this.timer = setTimeout(() => this.next(), this.remaining);
    },
    // Freeze the current ad or song exactly where it is…
    hold(why) {
      const was = this.held; this.holds.add(why); if (was) return;
      clearTimeout(this.timer);
      if (this.segStart) { this.playedMs += Date.now() - this.segStart; this.remaining = Math.max(1500, this.endsAt - Date.now()); this.segStart = 0; }
      if (this.el && this.el.tagName === 'VIDEO') try { this.el.pause(); } catch {}
    },
    // …and carry on from the same point.
    release(why) {
      if (!this.holds.delete(why) || this.held) return;
      if (!this.current) return this.next();
      this.playVideo(); this.arm();
    },
    finishLog() {
      const it = this.current; if (!it || !this.firstAt) return;
      const ms = this.playedMs + (this.segStart ? Date.now() - this.segStart : 0), at = this.firstAt;
      this.firstAt = 0; this.playedMs = 0; this.segStart = 0;
      if (it.tier === 'house' || !it.booking_id || ms < 3000) return;
      logPlay(it, ms / 1000, at);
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
  // QR codes as SVG, drawn on the screen with no network needed.
  function qrSvg(text) {
    const q = qrcode(0, 'M');
    q.addData(text);
    q.make();
    return q.createSvgTag({ cellSize: 8, margin: 2, scalable: true });
  }
  const wifiEsc = (v) => String(v).replace(/([\\;,:"])/g, '\\$1');
  function wifiHtml() {
    const w = cfg.wifi;
    const join = w.password ? `WIFI:T:WPA;S:${wifiEsc(w.ssid)};P:${wifiEsc(w.password)};;` : `WIFI:T:nopass;S:${wifiEsc(w.ssid)};;`;
    return `<div class="wifi">
      <div class="wl">
        <div class="eb">FREE WI-FI ON THIS BUS</div>
        <div class="h">Scan to connect.</div>
        <div class="p">Point your phone camera at the code, then sign up with your name and number.</div>
        <div class="p ml">സൗജന്യ വൈഫൈ — ക്യാമറ കൊണ്ട് സ്കാൻ ചെയ്യൂ</div>
        <div class="net">Network <b>${escapeHtml(w.ssid)}</b></div>
      </div>
      <div class="codes">
        <figure><div class="qr">${qrSvg(join)}</div><figcaption>1 · Join Wi-Fi</figcaption></figure>
        <figure><div class="qr">${qrSvg(w.signup_url)}</div><figcaption>2 · Sign up</figcaption></figure>
      </div></div>`;
  }
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- logging & reporting ----------
  let plays = store.get('rc_plays', []);
  let positions = [];
  let seq = store.get('rc_seq', 0);
  function logPlay(it, secs, at) {
    seq++; store.set('rc_seq', seq);
    plays.push({
      client_id: `${Date.now().toString(36)}-${seq}`,
      booking_id: it.booking_id, creative_id: it.creative?.id, advertiser_id: it.advertiser_id, tier: it.tier,
      played_at: new Date(at || Date.now() - secs * 1000).toISOString(), duration_s: Math.round(secs * 10) / 10,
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
      sound: { autoplay: sound.autoplay, music: music.state, song: music.cur?.title || null, voices: voices(), test: sound.test },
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
      `sound ${sound.autoplay || '-'}  music ${music.state}${music.cur ? ' · ' + music.cur.title : ''}  voices ${voices()}`,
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
      setInterval(cacheMedia, 10 * 60 * 1000); // picks up files that failed to download earlier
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
  window.__rc = { track, get loop() { return loop; }, get pos() { return pos; }, arrive, player, music, sound, soundTest };
})();
