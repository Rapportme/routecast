// Shared login + API helper for Routecast admin tool pages. Uses the dashboard's saved login (rc_token).
window.RC = (() => {
  const KEY = 'rc_token';
  const store = { get: () => { try { return localStorage.getItem(KEY); } catch { return null; } }, set: (v) => { try { v ? localStorage.setItem(KEY, v) : localStorage.removeItem(KEY); } catch {} } };
  let token = store.get();
  const $ = (id) => document.getElementById(id);
  const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids.filter((k) => k !== null && k !== undefined)); return n; };
  async function api(path, opts = {}) {
    const res = await fetch('/api' + path, {
      method: opts.method || 'GET',
      headers: { ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    if (res.status === 401 && path !== '/auth/login') { logout(); throw new Error('Please log in again'); }
    if (opts.raw) { if (!res.ok) throw new Error('Download failed'); return res; }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Request failed');
    return data;
  }
  async function download(path, filename) {
    const res = await api(path, { raw: true });
    const url = URL.createObjectURL(await res.blob());
    const a = el('a', { href: url, download: filename }); document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  let startFn = null;
  function logout() { token = null; store.set(null); show(false); }
  function show(on) { $('loginView').classList.toggle('hide', on); $('appView').classList.toggle('hide', !on); $('logout').classList.toggle('hide', !on); }
  function boot(fn) {
    startFn = fn;
    $('logout').onclick = logout;
    $('loginForm').onsubmit = async (e) => {
      e.preventDefault(); $('loginMsg').textContent = '';
      try {
        const r = await api('/auth/login', { method: 'POST', body: { email: $('email').value, password: $('password').value } });
        token = r.token; store.set(token); $('password').value = ''; show(true); startFn();
      } catch (err) { $('loginMsg').textContent = err.message; }
    };
    if (token) { show(true); fn(); } else show(false);
  }
  const say = (id, text, cls) => { const n = $(id); n.textContent = text; n.className = 'msg ' + (cls || ''); };
  const inr = (n) => '₹' + Number(n || 0).toLocaleString('en-IN');
  const ago = (s) => s == null ? '—' : s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 172800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
  const istDate = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
  return { api, download, boot, logout, $, el, say, inr, ago, istDate };
})();
