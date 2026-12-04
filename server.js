'use strict';
/**
 * BATTLE PRIVS — servidor online
 * - Serve o index.html
 * - WebSocket na mesma porta (o jogo conecta em ws(s)://<host>)
 * - Matchmaking (salas públicas), relay em tempo real da partida, ranking global
 * - Amigos  -> friends-server.js
 * - Grupos  -> groups-server.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = +process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const LOBBY_SECS = +process.env.LOBBY_SECS || 15;
const CAP = { 0: 24, 2: 12, 3: 12, 4: 2, 5: 20, 6: 16 }; // máx. de jogadores por modo (igual ao cliente)
const capOf = m => CAP[m] || 12;

// ---------- utilidades ----------
const num = v => typeof v === 'number' && isFinite(v);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const int = (v, a, b, d = 0) => { v = Math.floor(+v); return isFinite(v) ? clamp(v, a, b) : d; };
const clean = (s, n = 12) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, n);
const sid = v => (typeof v === 'string' ? v.slice(0, 40) : num(v) ? v : null);
const V3 = a => Array.isArray(a) && a.length === 3 && a.every(num);

// ---------- banco (arquivo JSON) ----------
let db = { players: {} };
try { const j = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); if (j && j.players) db.players = j.players; } catch (e) {}
db.byPid = {};
const pidOf = uid => crypto.createHash('sha256').update('bp:' + uid).digest('base64url').slice(0, 12);
for (const u in db.players) {
  const p = db.players[u];
  p.fr = p.fr || []; p.inc = p.inc || []; p.out = p.out || [];
  db.byPid[p.pid] = p;
}
let dirty = false, saveT = null;
function save() { dirty = true; if (!saveT) saveT = setTimeout(flush, 3000); }
function flush() {
  saveT = null; if (!dirty) return; dirty = false;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify({ players: db.players }));
    fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
  } catch (e) { console.error('Erro ao salvar:', e.message); }
}

const UID = /^[A-Za-z0-9_-]{6,40}$/;
function upsert(uid, m) {
  if (typeof uid !== 'string' || !UID.test(uid)) return null;
  let p = db.players[uid];
  if (!p) {
    p = db.players[uid] = { uid, pid: pidOf(uid), n: 'Jogador', skin: 0, lv: 1, tro: 0, w: 0, g: 0, rk: 0, fr: [], inc: [], out: [], seen: 0 };
    db.byPid[p.pid] = p;
  }
  if (m) {
    if (m.n != null) p.n = clean(m.n) || 'Jogador';
    if (m.skin != null) p.skin = int(m.skin, 0, 60, p.skin);
    if (m.lv != null) p.lv = int(m.lv, 0, 10000, p.lv);
    if (m.tro != null) p.tro = int(m.tro, 0, 1e7, p.tro);
    if (m.w != null) p.w = int(m.w, 0, 1e7, p.w);
    if (m.g != null) p.g = int(m.g, 0, 1e7, p.g);
  }
  p.seen = Date.now();
  save();
  return p;
}

// ---------- clientes / presença ----------
const clients = new Map();
const online = new Map(); // pid -> Set<client>
let cseq = 0;
const send = (c, o) => { if (c.ws.readyState === 1) { try { c.ws.send(JSON.stringify(o)); } catch (e) {} } };

let friends, groups;
function identify(c, p) {
  if (c.pid === p.pid) return;
  if (c.pid) unident(c);
  c.uid = p.uid; c.pid = p.pid;
  let s = online.get(p.pid); if (!s) online.set(p.pid, s = new Set());
  const first = s.size === 0; s.add(c);
  if (first && friends) for (const f of p.fr) friends.push(f);
}
function unident(c) {
  if (!c.pid) return;
  const s = online.get(c.pid); if (!s) return;
  s.delete(c);
  if (!s.size) {
    online.delete(c.pid);
    const p = db.byPid[c.pid];
    if (p && friends) for (const f of p.fr) friends.push(f);
  }
}

// ---------- partidas ----------
const lobbies = [];
const matches = new Set();
let mseq = 0;

function leaveQueue(c) {
  const L = c.lobby; if (!L) return;
  c.lobby = null;
  const i = L.players.indexOf(c); if (i >= 0) L.players.splice(i, 1);
  if (!L.players.length) { const k = lobbies.indexOf(L); if (k >= 0) lobbies.splice(k, 1); }
  else lobbyInfo(L);
}
function lobbyInfo(L) { for (const p of L.players) send(p, { t: 'lobby', left: L.du ? LOBBY_SECS : L.left, n: L.players.length }); }

function leaveMatch(c) {
  const m = c.match; if (!m) return;
  c.match = null;
  const i = m.players.indexOf(c); if (i >= 0) m.players.splice(i, 1);
  if (!m.players.length) { matches.delete(m); return; }
  for (const p of m.players) send(p, { t: 'left', id: c.id });
  if (m.host === c.id) { m.host = m.players[0].id; for (const p of m.players) send(p, { t: 'host', id: m.host }); }
}

function createMatch(pl, o) {
  for (const p of pl) { leaveMatch(p); leaveQueue(p); }
  const m = { id: 'm' + (++mseq), players: pl.slice(), host: pl[0].id, o };
  matches.add(m);
  pl.forEach(p => { p.match = m; });
  return {
    seed: (Math.random() * 1e9) | 0,
    host: m.host,
    ps: pl.map(p => ({ id: p.id, n: p.name, skin: p.skin, pro: p.pro, cc: p.cc }))
  };
}

// duplas de amigos ficam lado a lado (o cliente forma times por índice: i>>1)
const links = new Map(); // pid -> {p, exp}
function link(a, b) { const exp = Date.now() + 10 * 60e3; links.set(a, { p: b, exp }); links.set(b, { p: a, exp }); }
function partnerIn(c, list) {
  if (!c.pid) return null;
  const l = links.get(c.pid); if (!l || l.exp < Date.now()) return null;
  return list.find(p => p !== c && p.pid === l.p) || null;
}
function orderDuo(pl) {
  const used = new Set(), pairs = [], singles = [];
  for (const p of pl) {
    if (used.has(p)) continue; used.add(p);
    const q = partnerIn(p, pl);
    if (q && !used.has(q)) { used.add(q); pairs.push(p, q); } else singles.push(p);
  }
  return pairs.concat(singles);
}

function joinQueue(c, m) {
  leaveMatch(c); leaveQueue(c);
  if (c.room && groups) { /* continua na sala; só entra na fila pública */ }
  c.name = clean(m.n) || 'Jogador'; c.skin = int(m.skin, 0, 60); c.pro = m.pro ? 1 : 0; c.cc = m.cc ? 1 : 0;
  const mo = int(m.m, 0, 6);
  const du = (mo === 4 || m.du) ? 1 : 0;
  const dq = (!du && mo !== 6 && m.dq) ? 1 : 0;
  const cm = m.c ? 1 : 0;
  const key = [mo, du, cm, dq].join('|');
  const cap = du ? 2 : capOf(mo);
  let L = null;
  if (dq) L = lobbies.find(l => l.key === key && l.players.length < cap && partnerIn(c, l.players));
  if (!L) L = lobbies.find(l => l.key === key && l.players.length < cap && (du || l.left > 3));
  if (!L) { L = { key, mo, du, cm, dq, cap, left: LOBBY_SECS, players: [] }; lobbies.push(L); }
  L.players.push(c); c.lobby = L;
  lobbyInfo(L);
  if (L.players.length >= cap) startLobby(L);
}

function startLobby(L) {
  const i = lobbies.indexOf(L); if (i >= 0) lobbies.splice(i, 1);
  let pl = L.players.slice(); pl.forEach(p => { p.lobby = null; });
  if (!pl.length) return;
  if (L.dq) pl = orderDuo(pl);
  const info = createMatch(pl, { mo: L.mo, du: L.du, dq: L.dq, c: L.cm });
  const msg = { t: 'start', seed: info.seed, c: L.cm, du: L.du, dq: L.dq, host: info.host, ps: info.ps };
  for (const p of pl) send(p, msg);
}

setInterval(() => {
  for (const L of lobbies.slice()) {
    if (L.du) continue; // 1x1 espera o segundo jogador
    if (--L.left <= 0) startLobby(L); else lobbyInfo(L);
  }
}, 1000);

// ---------- relay da partida ----------
function bc(c, o) { const m = c.match; if (!m) return; for (const p of m.players) if (p !== c) send(p, o); }

function game(c, m) {
  const mt = c.match;
  if (m.t === 'leave') { leaveQueue(c); leaveMatch(c); return; }
  if (!mt) return;
  switch (m.t) {
    case 'p':
      if (!(num(m.x) && num(m.y) && num(m.z))) return;
      bc(c, { t: 'p', id: c.id, x: m.x, y: m.y, z: m.z, yaw: +m.yaw || 0, w: m.w | 0, n: m.n ? 1 : 0, c: m.c ? 1 : 0 });
      break;
    case 'b': // estado dos bots: só o host simula
      if (mt.host !== c.id || !Array.isArray(m.a)) return;
      bc(c, { t: 'b', a: m.a.slice(0, 60).filter(a => Array.isArray(a) && a.length >= 7 && a.length <= 10 && a.every(num)) });
      break;
    case 'f':
      if (!V3(m.a) || !V3(m.b)) return;
      bc(c, { t: 'f', a: m.a, b: m.b, w: num(m.w) ? m.w : -1 });
      break;
    case 'dmg': { // dano em outro jogador
      if (!num(m.d)) return;
      const to = mt.players.find(p => p.id === m.to);
      if (to && to !== c) send(to, { t: 'dmg', from: c.id, d: clamp(m.d, 0, 100), bot: m.bot ? 1 : 0 });
      break;
    }
    case 'hit': { // dano em bot -> só o host aplica
      if (!num(m.i) || !num(m.d) || mt.host === c.id) return;
      const h = mt.players.find(p => p.id === mt.host);
      if (h) send(h, { t: 'hit', i: m.i, d: clamp(m.d, 0, 100), from: c.id });
      break;
    }
    case 'd':
      bc(c, { t: 'd', id: c.id, by: sid(m.by) || 0 });
      break;
    case 'pk': case 'sc':
      if (!num(m.i)) return;
      bc(c, { t: m.t, i: m.i });
      break;
    case 'rv':
      if (!((m.a ? num(m.i) : typeof m.i === 'string') && V3(m.p))) return;
      bc(c, { t: 'rv', id: c.id, a: m.a ? 1 : 0, i: m.i, p: m.p });
      break;
    case 'em':
      bc(c, { t: 'em', id: c.id, k: int(m.k, 0, 3) });
      break;
    case 'bcp':
      if (!(num(m.x) && num(m.z))) return;
      bc(c, { t: 'bcp', id: sid(m.id), x: m.x, z: m.z, a: num(m.a) ? m.a : 0, y: num(m.y) ? m.y : 0, o: sid(m.o) });
      break;
    case 'bcd':
      if (!num(m.d)) return;
      bc(c, { t: 'bcd', id: sid(m.id), d: m.d });
      break;
    case 'bcx':
      bc(c, { t: 'bcx', id: sid(m.id) });
      break;
  }
}

// ---------- ranking global ----------
let rkVer = 0, rkCache = null, rkSent = -1;
function rkList() {
  if (rkCache && rkCache.ver === rkVer) return rkCache.list;
  const list = Object.values(db.players).filter(p => p.rk)
    .sort((a, b) => b.tro - a.tro || b.lv - a.lv || b.w - a.w || a.seen - b.seen);
  rkCache = { ver: rkVer, list };
  return list;
}
const rkRow = (p, i, me) => { const r = { p: i + 1, n: p.n, skin: p.skin, tro: p.tro, lv: p.lv, w: p.w }; if (me) r.m = 1; return r; };
function rkSend(c) {
  const list = rkList(), uid = c.uid;
  const idx = uid ? list.findIndex(p => p.uid === uid) : -1;
  send(c, {
    t: 'rk_list',
    top: list.slice(0, 50).map((p, i) => rkRow(p, i, p.uid === uid)),
    me: idx >= 0 ? rkRow(list[idx], idx, 1) : null,
    total: list.length
  });
}
function ranking(c, m) {
  if (m.t === 'rk_up') {
    const p = upsert(m.uid, m); if (!p) return;
    p.rk = 1; rkVer++; identify(c, p);
  } else if (m.t === 'rk_get') {
    if (!c.uid && typeof m.uid === 'string' && db.players[m.uid]) { identify(c, db.players[m.uid]); }
    c.rkSub = m.sub ? 1 : 0;
    rkSend(c);
  } else if (m.t === 'rk_unsub') c.rkSub = 0;
}
setInterval(() => {
  if (rkSent === rkVer) return; rkSent = rkVer;
  for (const c of clients.values()) if (c.rkSub) rkSend(c);
}, 8000);

// ---------- módulos ----------
const ctx = {
  db, clients, send, clean, int, num, save, upsert, identify,
  online: pid => [...(online.get(pid) || [])],
  isOnline: pid => online.has(pid),
  createMatch, leaveMatch, leaveQueue, link, partnerIn
};
friends = require('./friends-server')(ctx);
groups = require('./groups-server')(ctx);

// ---------- HTTP ----------
const INDEX = path.join(__dirname, 'index.html');
let cache = null;
function loadIndex() {
  try {
    const st = fs.statSync(INDEX);
    if (cache && cache.m === st.mtimeMs) return cache;
    const raw = fs.readFileSync(INDEX);
    cache = { m: st.mtimeMs, raw, gz: zlib.gzipSync(raw, { level: 9 }) };
    return cache;
  } catch (e) { return null; }
}
const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  if (u === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: 1, online: clients.size, matches: matches.size, lobbies: lobbies.length }));
  }
  if (u === '/' || u === '/index.html') {
    const f = loadIndex();
    if (!f) { res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('index.html não encontrado ao lado do server.js'); }
    const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    const h = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', vary: 'accept-encoding' };
    if (gz) h['content-encoding'] = 'gzip';
    res.writeHead(200, h);
    return res.end(gz ? f.gz : f.raw);
  }
  res.writeHead(404, { 'content-type': 'text/plain' }); res.end('404');
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024, perMessageDeflate: false });
const perIp = new Map();

wss.on('connection', (ws, req) => {
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
  const n = (perIp.get(ip) || 0) + 1;
  if (n > 30) { ws.close(1013); return; }
  perIp.set(ip, n);

  const c = {
    id: 'p' + (++cseq).toString(36) + crypto.randomBytes(2).toString('hex'),
    ws, ip, alive: true, rt: 0, rc: 0,
    uid: null, pid: null, name: 'Jogador', skin: 0, pro: 0, cc: 0,
    lobby: null, match: null, room: null, rkSub: 0
  };
  clients.set(c.id, c);
  send(c, { t: 'hi', id: c.id });

  ws.on('pong', () => { c.alive = true; });
  ws.on('error', () => {});
  ws.on('message', raw => {
    const now = Date.now();
    if (now - c.rt > 1000) { c.rt = now; c.rc = 0; }
    if (++c.rc > 400) return; // anti-flood
    let m;
    try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    try {
      const t = m.t;
      if (t === 'join') joinQueue(c, m);
      else if (t.startsWith('fr_')) friends.handle(c, m);
      else if (t.startsWith('grp_')) groups.handle(c, m);
      else if (t.startsWith('rk_')) ranking(c, m);
      else game(c, m);
    } catch (e) { console.error('Erro em', m.t, e); }
  });
  ws.on('close', () => {
    leaveQueue(c); leaveMatch(c); groups.close(c); unident(c);
    clients.delete(c.id);
    const k = (perIp.get(ip) || 1) - 1; if (k > 0) perIp.set(ip, k); else perIp.delete(ip);
  });
});

setInterval(() => {
  for (const c of clients.values()) {
    if (!c.alive) { c.ws.terminate(); continue; }
    c.alive = false;
    try { c.ws.ping(); } catch (e) {}
  }
}, 25000);

server.listen(PORT, () => console.log('BATTLE PRIVS online na porta ' + PORT));

function bye() { flush(); process.exit(0); }
process.on('SIGINT', bye);
process.on('SIGTERM', bye);
