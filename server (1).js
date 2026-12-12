// Сервер игры: мировой рейтинг + аккаунты (ник/пароль) с облачным сохранением.
// Без зависимостей: только Node.js 18+.
//
// Переменные окружения:
//   PORT                       - порт (Render ставит сам)
//   ADMIN_KEY                  - секретный код админа (необязательно)
//   UPSTASH_REDIS_REST_URL     - адрес базы Upstash (чтобы данные не пропадали!)
//   UPSTASH_REDIS_REST_TOKEN   - токен базы Upstash
// Без Upstash данные хранятся в файле data.json: на бесплатном Render он стирается при засыпании.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const scrypt = promisify(crypto.scrypt);

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const DATA_DIR = process.env.DATA_DIR || __dirname;
const FILE = path.join(DATA_DIR, 'data.json');
const UP_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, '');
const UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const USE_UP = !!(UP_URL && UP_TOKEN);
const MAXSAVE = 400000;

let users = {};   // рейтинг: id -> {token,nick,k,m,adm}
let accs = {};    // аккаунты: ник(lower) -> {n,s,h,tk[],save,ts,by}
const dirtyU = new Set(), dirtyA = new Set();

async function up(p, body) {
  const r = await fetch(UP_URL + p, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + UP_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error('upstash ' + r.status);
  return r.json();
}
function pairs(x) {
  const o = {};
  if (Array.isArray(x)) for (let i = 0; i + 1 < x.length; i += 2) o[x[i]] = x[i + 1];
  else if (x && typeof x === 'object') Object.assign(o, x);
  return o;
}
async function load() {
  if (USE_UP) {
    const a = await up('', ['HGETALL', 'users']);
    const b = await up('', ['HGETALL', 'accs']);
    for (const [k, v] of Object.entries(pairs(a.result))) { try { users[k] = JSON.parse(v); } catch (e) {} }
    for (const [k, v] of Object.entries(pairs(b.result))) { try { accs[k] = JSON.parse(v); } catch (e) {} }
  } else {
    try {
      const d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      if (d.users || d.accs) { users = d.users || {}; accs = d.accs || {}; } else users = d;
    } catch (e) {}
  }
}
let flushing = false;
async function flush() {
  if (flushing) return;
  if (!dirtyU.size && !dirtyA.size) return;
  if (!USE_UP) {
    dirtyU.clear(); dirtyA.clear();
    try { fs.writeFileSync(FILE, JSON.stringify({ users, accs })); } catch (e) {}
    return;
  }
  const U = [...dirtyU], A = [...dirtyA], cmds = [];
  U.forEach(k => users[k] && cmds.push(['HSET', 'users', k, JSON.stringify(users[k])]));
  A.forEach(k => accs[k] && cmds.push(['HSET', 'accs', k, JSON.stringify(accs[k])]));
  dirtyU.clear(); dirtyA.clear();
  if (!cmds.length) return;
  flushing = true;
  try {
    const res = await up('/pipeline', cmds);
    if (Array.isArray(res) && res.some(x => x && x.error)) throw new Error('pipeline error');
  } catch (e) {
    U.forEach(k => dirtyU.add(k)); A.forEach(k => dirtyA.add(k));
    console.log('flush failed:', e.message);
  }
  flushing = false;
}
setInterval(flush, 30000);
async function bye() { try { await flush(); } catch (e) {} process.exit(0); }
process.on('SIGTERM', bye); process.on('SIGINT', bye);

const nk = s => String(s == null ? '' : s).replace(/[^\p{L}\p{N} _\-.]/gu, '').trim().slice(0, 16);
const cleanNick = t => nk(t) || 'Игрок';
const int = (v, max) => Math.max(0, Math.min(max, Math.floor(Number(v)) || 0));
const idOk = s => typeof s === 'string' && /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/.test(s);
const th = t => crypto.createHash('sha256').update(String(t)).digest('hex');
const rnd = n => crypto.randomBytes(n).toString('hex');
const hashPw = async (pw, salt) => (await scrypt(pw, salt, 32)).toString('hex');
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const validSave = s => { if (typeof s !== 'string' || s.length > MAXSAVE) return false; try { const o = JSON.parse(s); return !!o && typeof o === 'object'; } catch (e) { return false; } };
const verifyTok = (a, t) => !!a && typeof t === 'string' && a.tk.includes(th(t));

const rl = new Map();
function limited(ip, max) {
  const t = Date.now(); let e = rl.get(ip);
  if (!e || t - e.t > 600000) { e = { t, c: 0 }; rl.set(ip, e); }
  e.c++; return e.c > max;
}
setInterval(() => { const t = Date.now(); for (const [k, e] of rl) if (t - e.t > 600000) rl.delete(k); }, 60000);

function send(res, code, obj) {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(obj));
}
function readBody(req, limit) {
  return new Promise(resolve => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > limit) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch (e) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
function auth(b) {
  const u = idOk(b.id) && users[b.id];
  return u && typeof b.token === 'string' && u.token === b.token ? u : null;
}

async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const P = url.pathname;
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (P === '/') return send(res, 200, { ok: true, players: Object.keys(users).length, accounts: Object.keys(accs).length, storage: USE_UP ? 'upstash' : 'file' });

  if (P === '/leaders' && req.method === 'GET') {
    const by = url.searchParams.get('by') === 'm' ? 'm' : 'k';
    const list = Object.entries(users)
      .map(([id, u]) => ({ n: u.nick, v: u[by] | 0, i: id.slice(-4) }))
      .filter(e => e.v > 0).sort((a, b) => b.v - a.v).slice(0, 50);
    return send(res, 200, { list });
  }
  if (req.method !== 'POST') return send(res, 404, {});
  const b = await readBody(req, P.startsWith('/acc/') ? MAXSAVE + 5000 : 10000);

  // ---------- рейтинг ----------
  if (P === '/register') {
    if (!idOk(b.id) || users[b.id]) return send(res, 200, { taken: true });
    const token = rnd(16);
    users[b.id] = { token, nick: cleanNick(b.nick), k: 0, m: 0, adm: 0 };
    dirtyU.add(b.id);
    return send(res, 200, { ok: true, token });
  }
  if (P === '/sync') {
    const u = auth(b);
    if (!u) return send(res, 403, {});
    u.nick = cleanNick(b.nick);
    const k = int(b.k, 1e9);
    if (k >= u.k) u.k = k;
    u.m = int(b.m, 1e12);
    dirtyU.add(b.id);
    return send(res, 200, { ok: true, adm: !!u.adm });
  }
  if (P === '/admin/login') {
    const u = auth(b);
    if (!u) return send(res, 403, {});
    if (ADMIN_KEY && b.key === ADMIN_KEY) { u.adm = 1; dirtyU.add(b.id); return send(res, 200, { ok: true }); }
    return send(res, 200, { ok: false });
  }

  // ---------- аккаунты ----------
  if (P === '/acc/auth') {          // вход или создание: ник + пароль
    if (limited(ip, 40)) return send(res, 429, { ok: false, err: 'rate' });
    const n = nk(b.nick), p = b.pass;
    if (n.length < 3 || typeof p !== 'string' || p.length < 4 || p.length > 100) return send(res, 200, { ok: false, err: 'bad' });
    const key = n.toLowerCase();
    let a = accs[key], created = false;
    if (a) {
      if (!safeEq(await hashPw(p, a.s), a.h)) return send(res, 200, { ok: false, err: 'pass' });
    } else {
      const s = rnd(16), h = await hashPw(p, s);
      if (accs[key]) return send(res, 200, { ok: false, err: 'pass' });
      a = accs[key] = { n, s, h, tk: [], save: validSave(b.init) ? b.init : JSON.stringify({ nick: n }), ts: Date.now(), by: '' };
      created = true;
    }
    const token = rnd(24);
    a.tk.push(th(token)); if (a.tk.length > 10) a.tk.shift();
    dirtyA.add(key);
    return send(res, 200, { ok: true, created, token, nick: a.n, save: a.save, ts: a.ts });
  }
  if (P === '/acc/save') {          // сохранение прогресса
    const key = nk(b.nick).toLowerCase(), a = accs[key];
    if (!verifyTok(a, b.token)) return send(res, 403, { ok: false });
    if (!validSave(b.save)) return send(res, 200, { ok: false, err: 'bad' });
    const dev = typeof b.dev === 'string' ? b.dev.slice(0, 40) : '';
    if (typeof b.base === 'number' && b.base < a.ts && a.by !== dev) return send(res, 200, { ok: false, err: 'stale', save: a.save, ts: a.ts });
    a.save = b.save; a.ts = Math.max(Date.now(), a.ts + 1); a.by = dev;
    dirtyA.add(key);
    return send(res, 200, { ok: true, ts: a.ts });
  }
  if (P === '/acc/reset') {         // новый пароль (нужен токен прошлого входа)
    if (limited(ip, 40)) return send(res, 429, { ok: false, err: 'rate' });
    const key = nk(b.nick).toLowerCase(), a = accs[key];
    if (!verifyTok(a, b.token) || typeof b.pass !== 'string' || b.pass.length < 4 || b.pass.length > 100) return send(res, 200, { ok: false });
    a.s = rnd(16); a.h = await hashPw(b.pass, a.s); a.tk = [th(b.token)];
    dirtyA.add(key);
    return send(res, 200, { ok: true });
  }
  send(res, 404, {});
}

load().then(() => {
  http.createServer((req, res) => { handler(req, res).catch(e => { console.log('error', e && e.message); try { send(res, 500, {}); } catch (x) {} }); })
    .listen(PORT, () => console.log('Server on port ' + PORT + ' | storage: ' + (USE_UP ? 'Upstash' : 'file (данные могут пропасть!)')));
}).catch(e => { console.log('load failed:', e.message); process.exit(1); });
