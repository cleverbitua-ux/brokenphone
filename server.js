// Зіпсований телефон — сервер без залежностей. Запуск: node server.js
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const rooms = {};

const WORDS = ['кіт у капелюсі','літаючий слон','піца','замок на скелі','робот-кухар','динозавр на скейті','космонавт','борщ','велосипед','пінгвін','вулкан','корабель-привид','мамонт','бабуся з гітарою','єдиноріг','чайник','паровоз','снігова людина','пірат','бібліотека','сова-професор','тролейбус','водоспад','жираф у светрі','лицар і дракон','морозиво','маяк','ведмідь на пасіці','супермаркет','літак','хата на курячих ніжках','акула','сонячні окуляри','мапа скарбів','вампір на пляжі','гусак-хуліган','новорічна ялинка','лабіринт','інопланетянин','трактор'];

const rid = () => crypto.randomBytes(8).toString('hex');
const clamp = (v, a, b, d) => { v = parseInt(v); return isNaN(v) ? d : Math.max(a, Math.min(b, v)); };
function newCode() {
  const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let c;
  do { c = Array.from({ length: 4 }, () => a[Math.floor(Math.random() * a.length)]).join(''); } while (rooms[c]);
  return c;
}
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const isDraw = r => r % 2 === 1;
const chainOf = (room, pi, r) => { const N = room.players.length; return (((pi - (r - 1)) % N) + N) % N; };
const secs = room => isDraw(room.round) ? room.drawSeconds : room.writeSeconds;

function view(room, pid) {
  const pi = room.players.findIndex(p => p.id === pid);
  const v = {
    now: Date.now(), code: room.code, phase: room.phase, host: pi === 0,
    players: room.players.map(p => ({ name: p.name, done: room.phase === 'play' && p.id in room.sub })),
    settings: { rounds: room.rounds, drawSeconds: room.drawSeconds, writeSeconds: room.writeSeconds },
    round: room.round, deadline: room.deadline, name: room.players[pi].name,
  };
  if (room.phase === 'play') {
    const ch = room.chains[chainOf(room, pi, room.round)];
    v.type = isDraw(room.round) ? 'draw' : 'write';
    v.prompt = room.round === 1 ? ch.word : ch.entries[room.round - 2].content;
    v.promptType = room.round === 1 ? 'text' : ch.entries[room.round - 2].type;
    v.submitted = pid in room.sub;
  }
  if (room.phase === 'reveal') v.chains = room.chains;
  return v;
}
function broadcast(room) {
  for (const c of room.clients) c.res.write('data: ' + JSON.stringify(view(room, c.pid)) + '\n\n');
}
function startRound(room) {
  room.sub = {};
  room.deadline = Date.now() + secs(room) * 1000;
  clearTimeout(room.timer);
  const r = room.round;
  room.timer = setTimeout(() => endRound(room, r), secs(room) * 1000 + 4000);
  broadcast(room);
}
function endRound(room, r) {
  if (room.phase !== 'play' || room.round !== r) return;
  clearTimeout(room.timer);
  const type = isDraw(r) ? 'draw' : 'write';
  room.players.forEach((p, pi) => {
    const c = room.sub[p.id];
    room.chains[chainOf(room, pi, r)].entries.push({ by: p.name, type, content: c === undefined ? null : c });
  });
  if (r >= room.rounds) { room.phase = 'reveal'; broadcast(room); }
  else { room.round++; startRound(room); }
}

function body(req) {
  return new Promise((ok, no) => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 3e6) { no(new Error('big')); req.destroy(); } });
    req.on('end', () => { try { ok(JSON.parse(d || '{}')); } catch (e) { no(e); } });
  });
}
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

const handlers = {
  create(b) {
    const code = newCode(), pid = rid();
    rooms[code] = { code, phase: 'lobby', players: [{ id: pid, name: String(b.name || 'Гравець').trim().slice(0, 20) || 'Гравець' }],
      rounds: 5, drawSeconds: 60, writeSeconds: 30, round: 0, chains: [], sub: {}, clients: new Set(), last: Date.now() };
    return { code, pid };
  },
  join(b) {
    const room = rooms[String(b.code || '').toUpperCase()];
    if (!room) throw [404, 'Кімнату не знайдено'];
    if (room.phase !== 'lobby') throw [400, 'Гра вже почалася'];
    let name = String(b.name || 'Гравець').trim().slice(0, 20) || 'Гравець', n = name, i = 2;
    while (room.players.some(p => p.name === n)) n = name + ' ' + i++;
    const pid = rid(); room.players.push({ id: pid, name: n }); broadcast(room);
    return { code: room.code, pid };
  },
  start(b, room, pid) {
    if (room.players[0].id !== pid) throw [403, 'Лише ведучий']; 
    if (room.phase !== 'lobby') throw [400, 'Вже йде гра'];
    const N = room.players.length; if (N < 2) throw [400, 'Потрібно щонайменше 2 гравці'];
    room.rounds = clamp(b.rounds, 1, N, Math.min(N, 5));
    room.drawSeconds = clamp(b.drawSeconds, 10, 600, 60);
    room.writeSeconds = clamp(b.writeSeconds, 10, 600, 30);
    const words = shuffle(WORDS);
    room.chains = room.players.map((p, i) => ({ owner: p.name, word: words[i % words.length], entries: [] }));
    room.phase = 'play'; room.round = 1; startRound(room); return {};
  },
  submit(b, room, pid) {
    if (room.phase !== 'play' || b.round !== room.round || pid in room.sub) return {};
    let c = String(b.content || '');
    if (isDraw(room.round)) { if (!c.startsWith('data:image/jpeg;base64,') || c.length > 1.5e6) c = null; }
    else c = c.trim().slice(0, 200) || '(нічого не написано)';
    room.sub[pid] = c;
    if (room.players.every(p => p.id in room.sub)) endRound(room, room.round); else broadcast(room);
    return {};
  },
  reset(b, room, pid) {
    if (room.players[0].id !== pid) throw [403, 'Лише ведучий'];
    room.phase = 'lobby'; room.round = 0; room.chains = []; clearTimeout(room.timer); broadcast(room); return {};
  },
};

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && u.pathname === '/api/events') {
      const room = rooms[(u.searchParams.get('code') || '').toUpperCase()], pid = u.searchParams.get('pid');
      if (!room || !room.players.some(p => p.id === pid)) return send(res, 404, { error: 'no room' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      const c = { pid, res }; room.clients.add(c);
      res.write('data: ' + JSON.stringify(view(room, pid)) + '\n\n');
      const hb = setInterval(() => res.write(': hb\n\n'), 15000);
      req.on('close', () => { clearInterval(hb); room.clients.delete(c); });
      return;
    }
    if (req.method === 'POST' && u.pathname.startsWith('/api/')) {
      const name = u.pathname.slice(5), b = await body(req), h = handlers[name];
      if (!h) return send(res, 404, { error: 'unknown' });
      let room, pid = b.pid;
      if (name !== 'create' && name !== 'join') {
        room = rooms[String(b.code || '').toUpperCase()];
        if (!room || !room.players.some(p => p.id === pid)) return send(res, 404, { error: 'Кімнату не знайдено' });
        room.last = Date.now();
      }
      return send(res, 200, h(b, room, pid));
    }
    if (u.pathname === '/' || u.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
    }
    res.writeHead(404); res.end('Not found');
  } catch (e) {
    if (Array.isArray(e)) send(res, e[0], { error: e[1] }); else send(res, 400, { error: 'Некоректний запит' });
  }
}).listen(PORT, () => console.log('Гра запущена: http://localhost:' + PORT));

// прибирання старих кімнат
setInterval(() => { for (const c in rooms) if (Date.now() - rooms[c].last > 6 * 3600e3) delete rooms[c]; }, 600e3);
