// Гучні перегони — сервер (Node.js + ws). Без бази даних, усе в пам'яті.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

// ---- налаштування гри ----
const SPEED = 0.09;        // коефіцієнт швидкості (більше — швидший фініш)
const COUNTDOWN_MS = 4000; // відлік перед стартом
const MAX_PLAYERS = 200;
const MESSAGE_WINDOW_MS = 1000;
const MESSAGE_LIMIT = 60;

const server = http.createServer((req, res) => {
  let url;
  try { url = decodeURIComponent((req.url || '/').split('?')[0]); }
  catch { res.writeHead(400); return res.end('Некоректна адреса'); }
  if (url === '/') url = '/host.html';
  if (url === '/health') { res.writeHead(200); return res.end('ok'); }
  const file = path.resolve(PUBLIC, '.' + url);
  if (file !== PUBLIC && !file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Не знайдено'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 2048 });
const rooms = new Map();
const rid = () => Math.random().toString(36).slice(2, 7).toUpperCase().replace(/[O0I1L]/g, 'X');
const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };

function newRoom(id, key) {
  return { id, key, host: null, players: new Map(), phase: 'lobby', pausedFrom: null, pausedAt: 0, cdEnd: 0, raceStart: 0,
    winner: null, ranking: [], touched: Date.now() };
}
function dropOffline(r, afterMs) {
  const now = Date.now();
  for (const [id, p] of r.players) if (!p.bot && !p.ws && now - (p.off || 0) >= afterMs) r.players.delete(id);
}
function resetRoom(r) {
  dropOffline(r, 0);
  r.phase = 'lobby'; r.pausedFrom = null; r.pausedAt = 0; r.winner = null; r.ranking = [];
  for (const p of r.players.values()) { p.pos = 0; p.sm = 0; p.level = 0; }
}
function rank(r) {
  return [...r.players.values()].sort((a, b) => b.pos - a.pos).map(p => p.id);
}

wss.on('connection', (ws, req) => {
  const origin = req.headers.origin;
  if (origin) {
    try { if (new URL(origin).host !== req.headers.host) return ws.close(1008, 'Origin not allowed'); }
    catch { return ws.close(1008, 'Invalid origin'); }
  }
  ws.ctx = null;
  ws.rate = { start: Date.now(), count: 0 };
  ws.on('message', (raw) => {
    const nowMessage = Date.now();
    if (nowMessage - ws.rate.start >= MESSAGE_WINDOW_MS) ws.rate = { start: nowMessage, count: 0 };
    if (++ws.rate.count > MESSAGE_LIMIT) return ws.close(1008, 'Rate limit');
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.t !== 'string') return;
    const ctx = ws.ctx;

    if (m.t === 'host') {
      let r = m.room && rooms.get(String(m.room));
      if (!(r && r.key === m.key)) {
        let id; do { id = rid(); } while (rooms.has(id));
        r = newRoom(id, crypto.randomBytes(8).toString('hex'));
        rooms.set(id, r);
      }
      r.host = ws; r.touched = Date.now();
      ws.ctx = { role: 'host', room: r.id };
      return send(ws, { t: 'room', id: r.id, key: r.key });
    }

    if (m.t === 'join') {
      const r = rooms.get(String(m.room || '').toUpperCase());
      if (!r) return send(ws, { t: 'err', msg: 'Кімнату не знайдено. Скануй QR-код ще раз.' });
      let p = m.pid && r.players.get(m.pid);
      if (!p && r.phase !== 'lobby') return send(ws, { t: 'err', msg: 'Гонка вже почалася. Дочекайся наступного раунду.' });
      if (p && p.ws && p.ws !== ws) return send(ws, { t: 'err', msg: 'Цей профіль уже підключений на іншому пристрої.' });
      if (!p) {
        if (r.players.size >= MAX_PLAYERS) return send(ws, { t: 'err', msg: 'У кімнаті вже забагато гравців.' });
        const id = crypto.randomBytes(4).toString('hex');
        p = { id, name: '', hue: Math.floor(Math.random() * 360), level: 0, sm: 0, pos: 0, ws: null, last: 0, bot: false };
        r.players.set(id, p);
      }
      p.name = String(m.name || 'Гонщик').replace(/[<>]/g, '').trim().slice(0, 14) || 'Гонщик';
      p.ws = ws; p.off = 0; p.last = Date.now(); r.touched = Date.now();
      ws.ctx = { role: 'player', room: r.id, pid: p.id };
      return send(ws, { t: 'joined', pid: p.id, hue: p.hue, phase: r.phase });
    }

    if (!ctx) return;
    const r = rooms.get(ctx.room); if (!r) return;
    r.touched = Date.now();

    if (ctx.role === 'player' && m.t === 'lvl') {
      const p = r.players.get(ctx.pid); if (!p) return;
      const v = Number(m.v); p.level = Math.max(0, Math.min(1, isFinite(v) ? v : 0)); p.last = Date.now();
    }

    if (ctx.role === 'host') {
      if (m.t === 'start' && r.phase === 'lobby') { dropOffline(r, 0); }
      if (m.t === 'start' && r.phase === 'lobby' && r.players.size > 0) {
        r.phase = 'countdown'; r.cdEnd = Date.now() + COUNTDOWN_MS;
      } else if (m.t === 'pause' && (r.phase === 'race' || r.phase === 'countdown')) {
        r.pausedFrom = r.phase; r.pausedAt = Date.now(); r.phase = 'paused';
        for (const p of r.players.values()) p.level = 0;
      } else if (m.t === 'restart' && (r.phase === 'paused' || r.phase === 'race' || r.phase === 'countdown' || r.phase === 'done')) {
        for (const p of r.players.values()) { p.pos = 0; p.sm = 0; p.level = 0; p.last = Date.now(); }
        r.winner = null; r.ranking = []; r.pausedFrom = null; r.pausedAt = 0;
        r.phase = 'countdown'; r.cdEnd = Date.now() + COUNTDOWN_MS; r.raceStart = 0;
      } else if (m.t === 'resume' && r.phase === 'paused') {
        const pausedFor = Date.now() - r.pausedAt;
        if (r.pausedFrom === 'countdown') r.cdEnd += pausedFor;
        if (r.pausedFrom === 'race') r.raceStart += pausedFor;
        r.phase = r.pausedFrom || 'race'; r.pausedFrom = null; r.pausedAt = 0;
        for (const p of r.players.values()) { p.level = 0; p.sm = 0; p.last = Date.now(); }
      } else if (m.t === 'reset') {
        resetRoom(r);
      } else if (m.t === 'bot' && r.players.size < MAX_PLAYERS) {
        const id = crypto.randomBytes(4).toString('hex');
        r.players.set(id, { id, name: 'Тест ' + (r.players.size + 1), hue: Math.floor(Math.random() * 360),
          level: 0, sm: 0, pos: 0, ws: null, last: 0, bot: true, drive: 0.5 });
      } else if (m.t === 'clear') {
        for (const [id, p] of r.players) { if (p.ws) send(p.ws, { t: 'err', msg: 'Гру завершено ведучим.' }); }
        r.players.clear(); resetRoom(r);
      } else if (m.t === 'kick') {
        const p = r.players.get(m.pid);
        if (p) { send(p.ws, { t: 'err', msg: 'Тебе вилучив ведучий.' }); r.players.delete(m.pid); }
      }
    }
  });

  ws.on('close', () => {
    const c = ws.ctx; if (!c) return;
    const r = rooms.get(c.room); if (!r) return;
    if (c.role === 'host' && r.host === ws) r.host = null;
    if (c.role === 'player') { const p = r.players.get(c.pid); if (p && p.ws === ws) { p.ws = null; p.off = Date.now(); } }
  });
  ws.on('error', () => {});
});

// ---- ігровий цикл ----
let tick = 0, last = Date.now();
setInterval(() => {
  const now = Date.now(), dt = Math.min(0.1, (now - last) / 1000); last = now; tick++;
  for (const r of rooms.values()) {
    if (r.phase === 'lobby' && tick % 30 === 0) dropOffline(r, 45000);
    if (r.phase === 'countdown' && now >= r.cdEnd) { r.phase = 'race'; r.raceStart = now; }
    if (r.phase === 'race') {
      for (const p of r.players.values()) {
        if (p.bot) { p.drive += (Math.random() - 0.5) * 0.25; p.drive = Math.max(0.15, Math.min(0.95, p.drive)); p.level = p.drive; }
        else if (now - p.last > 800) p.level = 0;
        p.sm += (p.level - p.sm) * 0.25;
        p.pos = Math.min(1, p.pos + SPEED * Math.pow(p.sm, 1.2) * dt);
      }
      if (![...r.players.values()].some(p => p.bot || p.ws)) { resetRoom(r); continue; }
      const finished = [...r.players.values()].filter(p => p.pos >= 1);
      if (finished.length) {
        r.phase = 'done'; r.ranking = rank(r);
        r.winner = r.ranking[0];
      }
    }
    const order = r.phase === 'done' ? r.ranking : rank(r);
    if (tick % 2 === 0 && r.host) {
      send(r.host, { t: 'state', phase: r.phase, pausedFrom: r.pausedFrom, elapsed: r.raceStart ? Math.max(0, now - r.raceStart) : 0, cd: Math.max(0, Math.ceil((r.cdEnd - now) / 1000)),
        winner: r.winner, ranking: r.phase === 'done' ? r.ranking : [],
        players: [...r.players.values()].map(p => ({ id: p.id, name: p.name, hue: p.hue, pos: +p.pos.toFixed(4),
          lvl: +p.sm.toFixed(2), bot: p.bot, on: p.bot || !!p.ws })) });
    }
    if (tick % 5 === 0) {
      for (const p of r.players.values()) if (p.ws) {
        send(p.ws, { t: 'me', phase: r.phase, cd: Math.max(0, Math.ceil((r.cdEnd - now) / 1000)),
          pos: +p.pos.toFixed(3), place: order.indexOf(p.id) + 1, n: r.players.size,
          win: r.winner === p.id, lvl: +p.sm.toFixed(2) });
      }
    }
  }
  if (tick % 600 === 0) for (const [id, r] of rooms) if (now - r.touched > 6 * 3600 * 1000) rooms.delete(id);
}, 33);

server.listen(PORT, () => console.log('Гучні перегони: http://localhost:' + PORT));
