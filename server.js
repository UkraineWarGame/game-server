// Сервер лидерборда для игры. Без зависимостей: только Node.js 18+.
// Запуск: node server.js   (порт берётся из переменной PORT)
// Секретный код админа (необязательно): переменная ADMIN_KEY
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const DATA_DIR = process.env.DATA_DIR || __dirname;
const FILE = path.join(DATA_DIR, 'data.json');

let users = {};
try { users = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) {}
let dirty = false;
setInterval(() => {
  if (!dirty) return;
  dirty = false;
  try { fs.writeFileSync(FILE, JSON.stringify(users)); } catch (e) {}
}, 20000);
function flush() { try { fs.writeFileSync(FILE, JSON.stringify(users)); dirty = false; } catch (e) {} }
process.on('SIGTERM', () => { flush(); process.exit(0); });
process.on('SIGINT', () => { flush(); process.exit(0); });

const cleanNick = t => String(t || '').replace(/[^\p{L}\p{N} _\-.]/gu, '').trim().slice(0, 16) || 'Игрок';
const int = (v, max) => Math.max(0, Math.min(max, Math.floor(Number(v)) || 0));
const idOk = s => typeof s === 'string' && /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/.test(s);

function send(res, code, obj) {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise(resolve => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 10000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch (e) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
function auth(b) {
  const u = idOk(b.id) && users[b.id];
  return u && typeof b.token === 'string' && u.token === b.token ? u : null;
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (url.pathname === '/' ) return send(res, 200, { ok: true, players: Object.keys(users).length });

  if (url.pathname === '/leaders' && req.method === 'GET') {
    const by = url.searchParams.get('by') === 'm' ? 'm' : 'k';
    const list = Object.entries(users)
      .map(([id, u]) => ({ n: u.nick, v: u[by] | 0, i: id.slice(-4) }))
      .filter(e => e.v > 0)
      .sort((a, b) => b.v - a.v)
      .slice(0, 50);
    return send(res, 200, { list });
  }

  if (req.method !== 'POST') return send(res, 404, {});
  const b = await readBody(req);

  if (url.pathname === '/register') {
    if (!idOk(b.id)) return send(res, 200, { taken: true });
    if (users[b.id]) return send(res, 200, { taken: true });
    const token = crypto.randomBytes(16).toString('hex');
    users[b.id] = { token, nick: cleanNick(b.nick), k: 0, m: 0, adm: 0 };
    dirty = true;
    return send(res, 200, { ok: true, token });
  }

  if (url.pathname === '/sync') {
    const u = auth(b);
    if (!u) return send(res, 403, {});
    u.nick = cleanNick(b.nick);
    const k = int(b.k, 1e9);
    if (k >= u.k) u.k = k;            // убийства только растут
    u.m = int(b.m, 1e12);
    dirty = true;
    return send(res, 200, { ok: true, adm: !!u.adm });
  }

  if (url.pathname === '/admin/login') {
    const u = auth(b);
    if (!u) return send(res, 403, {});
    if (ADMIN_KEY && b.key === ADMIN_KEY) { u.adm = 1; dirty = true; return send(res, 200, { ok: true }); }
    return send(res, 200, { ok: false });
  }

  send(res, 404, {});
}).listen(PORT, () => console.log('Server on port ' + PORT));
