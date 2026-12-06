// Зіпсований телефон / Broken Phone — сервер без залежностей. Запуск: node server.js
// Змінна середовища ALLOW_MULTI_DEVICE=1 вимикає обмеження "один пристрій — один гравець" (для тестування).
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), os = require('os');
const PORT = process.env.PORT || 3000;
const ALLOW_MULTI = process.env.ALLOW_MULTI_DEVICE === '1';
const rooms = {};

// Кількість слів у списку WORDS на клієнті (index.html). Сервер зберігає лише індекс слова,
// а клієнт показує його мовою інтерфейсу. Тримай число синхронізованим зі списками в index.html.
const WORD_COUNT = 46;
const MAX_ROUNDS = 20; // раундів може бути більше, ніж гравців: тоді ланцюжки повертаються до тих, хто вже грав
// Номінації: для малюнків — 2,3,5,6; для описів — 1,4,5.
// 1 Олень року, 2 Святковий Ван Гог, 3 Майстер мандаринового абстракціонізму, 4 Дух Різдва, 5 Зламаний телефон, 6 Пікассо на мінімалках
const NOMS = { draw: [2, 3, 5, 6], write: [1, 4, 5] };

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

// ---- ідентифікатор пристрою (cookie) ----
function parseCookies(req) {
  const o = {};
  (req.headers.cookie || '').split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) { try { o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } catch (e) { } }
  });
  return o;
}
function deviceCookie(req, res) {
  let id = parseCookies(req).bpdev;
  if (!/^[a-f0-9]{16,64}$/.test(id || '')) {
    id = crypto.randomBytes(16).toString('hex');
    res.setHeader('Set-Cookie', 'bpdev=' + id + '; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly');
  }
  return id;
}

// Поточний елемент, який показує ведучий (крок 1..E = запис ланцюжка); null — нема за що голосувати.
function curItem(room) {
  if (room.phase !== 'reveal') return null;
  const { c, s } = room.rv, ch = room.chains[c];
  if (!ch || s < 1 || s > ch.entries.length) return null;
  const e = ch.entries[s - 1];
  if (e.content === null || e.content === '') return null;
  return { key: c + ':' + (s - 1), kind: e.type, by: e.by, c, i: s - 1 };
}
function view(room, pid, withChains) {
  const pi = room.players.findIndex(p => p.id === pid);
  const v = {
    now: Date.now(), code: room.code, phase: room.phase, host: pi === 0,
    players: room.players.map(p => ({ uid: p.uid, name: p.name, done: room.phase === 'play' && p.id in room.sub })),
    settings: { rounds: room.rounds, drawSeconds: room.drawSeconds, writeSeconds: room.writeSeconds },
    round: room.round, deadline: room.deadline, name: room.players[pi].name,
  };
  if (room.phase === 'play') {
    const ch = room.chains[chainOf(room, pi, room.round)];
    v.type = isDraw(room.round) ? 'draw' : 'write';
    v.prompt = room.round === 1 ? ch.word : ch.entries[room.round - 2].content;
    v.promptType = room.round === 1 ? 'word' : ch.entries[room.round - 2].type; // word | draw | write
    v.submitted = pid in room.sub;
  }
  if (room.phase === 'reveal' || room.phase === 'awards') {
    v.rv = room.rv;                                 // який ланцюжок і який крок зараз показує ведучий
    if (pi === 0 && withChains) v.chains = room.chains; // зміст результатів (малюнки) бачить і отримує лише ведучий
    if (room.phase === 'awards') v.awards = room.awards;
    const cur = curItem(room);
    if (room.phase === 'reveal' && cur) { // учасникам — лише дані для голосування, без самого змісту
      const votes = room.votes[cur.key] || {};
      v.cur = { key: cur.key, kind: cur.kind, own: cur.by === room.players[pi].name, mine: votes[pid] || 0 };
      if (pi === 0) {
        v.cur.voted = Object.keys(votes).length;
        v.cur.eligible = room.players.filter(p => p.name !== cur.by).length;
      }
    }
  }
  return v;
}
function push(room, c) {
  const host = room.players[0].id === c.pid;
  const wc = host && (room.phase === 'reveal' || room.phase === 'awards') && !c.sentChains;
  if (wc) c.sentChains = true;
  try { c.res.write('data: ' + JSON.stringify(view(room, c.pid, wc)) + '\n\n'); } catch (e) { }
}
function broadcast(room) { for (const c of room.clients) push(room, c); }
function dropClients(room, pred) { // повідомляє клієнтів, що вони більше не в кімнаті, і закриває потік
  for (const c of [...room.clients]) if (pred(c)) { try { c.res.write('data: {"gone":true}\n\n'); c.res.end(); } catch (e) { } room.clients.delete(c); }
}

// ---- підсумки голосування ----
function computeAwards(room) {
  const t = {}; for (let n = 1; n <= 6; n++) t[n] = { player: {}, chain: {}, item: {}, total: 0 };
  for (const [key, vs] of Object.entries(room.votes)) {
    const [c, i] = key.split(':').map(Number), e = room.chains[c] && room.chains[c].entries[i]; if (!e) continue;
    for (const n of Object.values(vs)) {
      const x = t[n]; x.total++;
      x.player[e.by] = (x.player[e.by] || 0) + 1; x.chain[c] = (x.chain[c] || 0) + 1; x.item[key] = (x.item[key] || 0) + 1;
    }
  }
  const names = c => [...new Set(room.chains[c].entries.map(e => e.by))];
  return [1, 2, 3, 4, 5, 6].map(nom => {
    const x = t[nom], byChain = nom === 4, map = byChain ? x.chain : x.player;
    const rows = Object.entries(map).sort((a, b) => b[1] - a[1]), max = rows.length ? rows[0][1] : 0, top = rows.filter(r => r[1] === max);
    let winners = [], ref = null;
    if (rows.length) {
      if (byChain) { winners = [...new Set(top.flatMap(r => names(+r[0])))]; ref = { c: +top[0][0], i: -1 }; }
      else {
        winners = top.map(r => r[0]);
        const best = Object.entries(x.item).filter(([k]) => winners.includes(room.chains[+k.split(':')[0]].entries[+k.split(':')[1]].by)).sort((a, b) => b[1] - a[1])[0];
        if (best) { const [c, i] = best[0].split(':').map(Number); ref = { c, i }; }
      }
    }
    return { nom, winners, votes: max, total: x.total, top: ref,
      ranking: rows.slice(0, 6).map(([k, v]) => ({ name: byChain ? names(+k).join(' → ') : k, votes: v })) };
  });
}
function saveStats(room) { // статистика голосів дописується у файл votes-stats.jsonl (по рядку на гру)
  try {
    const items = Object.entries(room.votes).map(([key, vs]) => {
      const [c, i] = key.split(':').map(Number), e = room.chains[c].entries[i], per = {};
      Object.values(vs).forEach(n => per[n] = (per[n] || 0) + 1);
      return { chain: c + 1, step: i + 1, by: e.by, kind: e.type, votes: per };
    });
    fs.appendFileSync(path.join(__dirname, 'votes-stats.jsonl'), JSON.stringify({ time: new Date().toISOString(), room: room.code,
      players: room.players.map(p => p.name), rounds: room.rounds, awards: room.awards, items }) + '\n');
  } catch (e) { }
}
function toLobby(room) {
  clearTimeout(room.timer);
  room.phase = 'lobby'; room.round = 0; room.chains = []; room.rv = { c: 0, s: 0 }; room.sub = {}; room.votes = {}; room.awards = null;
  for (const c of room.clients) c.sentChains = false;
  broadcast(room);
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
  if (r >= room.rounds) { room.phase = 'reveal'; room.rv = { c: 0, s: 0 }; broadcast(room); }
  else { room.round++; startRound(room); }
}

function body(req) {
  return new Promise((ok, no) => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 3e6) { no(new Error('big')); req.destroy(); } });
    req.on('end', () => { try { ok(JSON.parse(d || '{}')); } catch (e) { no(e); } });
  });
}
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

// Помилки віддаються кодами — клієнт перекладає їх обраною мовою.
const handlers = {
  create(b, room, pid, ids) {
    const code = newCode(), id = rid();
    rooms[code] = {
      code, phase: 'lobby', players: [{ id, uid: rid().slice(0, 8), name: String(b.name || '').trim().slice(0, 20) || 'Player' }],
      rounds: 5, drawSeconds: 60, writeSeconds: 30, round: 0, chains: [], sub: {}, clients: new Set(), last: Date.now(),
      devices: new Map(ids.map(i => [i, id])), rv: { c: 0, s: 0 }, votes: {}, awards: null,
    };
    return { code, pid: id };
  },
  join(b, room, pid, ids) {
    const r = rooms[String(b.code || '').toUpperCase()];
    if (!r) throw [404, 'room_not_found'];
    const ex = ids.map(i => r.devices.get(i)).find(Boolean); // гравець, який уже приєднався з цього пристрою
    if (!ALLOW_MULTI && ex && b.rejoin && r.players.some(p => p.id === ex)) return { code: r.code, pid: ex }; // повернення у свою гру
    if (r.phase !== 'lobby') throw [400, 'game_started'];
    if (!ALLOW_MULTI && ex) throw [409, 'device_joined'];
    let name = String(b.name || '').trim().slice(0, 20) || 'Player', n = name, i = 2;
    while (r.players.some(p => p.name === n)) n = name + ' ' + i++;
    const id = rid(); r.players.push({ id, uid: rid().slice(0, 8), name: n }); ids.forEach(d => r.devices.set(d, id)); r.last = Date.now(); broadcast(r);
    return { code: r.code, pid: id };
  },
  start(b, room, pid) {
    if (room.players[0].id !== pid) throw [403, 'host_only'];
    if (room.phase !== 'lobby') throw [400, 'in_game'];
    const N = room.players.length; if (N < 2) throw [400, 'need_two'];
    room.rounds = clamp(b.rounds, 1, MAX_ROUNDS, Math.min(N, 5));
    room.drawSeconds = clamp(b.drawSeconds, 10, 600, 60);
    room.writeSeconds = clamp(b.writeSeconds, 10, 600, 30);
    const words = shuffle(Array.from({ length: WORD_COUNT }, (_, i) => i));
    room.chains = room.players.map((p, i) => ({ owner: p.name, word: words[i % words.length], entries: [] }));
    room.votes = {}; room.awards = null;
    room.phase = 'play'; room.round = 1; startRound(room); return {};
  },
  submit(b, room, pid) {
    if (room.phase !== 'play' || b.round !== room.round || pid in room.sub) return {};
    let c = String(b.content || '');
    if (isDraw(room.round)) { if (!c.startsWith('data:image/jpeg;base64,') || c.length > 1.5e6) c = null; }
    else c = c.trim().slice(0, 200); // порожній опис клієнт покаже як "(нічого не написано)"
    room.sub[pid] = c;
    if (room.players.every(p => p.id in room.sub)) endRound(room, room.round); else broadcast(room);
    return {};
  },
  // Ведучий керує послідовним показом результатів: dir=+1/-1 (крок вперед/назад) або to=<номер ланцюжка>.
  // Кроки ланцюжка: 0 — лише початкове слово; 1..E — відкриті записи; E+1 — порівняння "початок / кінець".
  rv(b, room, pid) {
    if (room.players[0].id !== pid) throw [403, 'host_only'];
    if (room.phase !== 'reveal') return {};
    const n = room.chains.length; let { c, s } = room.rv;
    if (b.to !== undefined && b.to !== null) { c = clamp(b.to, 0, n - 1, c); s = 0; }
    else {
      const E = room.chains[c].entries.length;
      if (+b.dir > 0) { if (s < E + 1) s++; else if (c < n - 1) { c++; s = 0; } }
      else { if (s > 0) s--; else if (c > 0) { c--; s = room.chains[c].entries.length + 1; } }
    }
    room.rv = { c, s }; broadcast(room); return {};
  },
  // Ведучий може завершити гру в будь-який момент: усі повертаються в лобі цієї ж кімнати.
  end(b, room, pid) { if (room.players[0].id !== pid) throw [403, 'host_only']; toLobby(room); return {}; },
  reset(b, room, pid) { return handlers.end(b, room, pid); },
  // Видалення гравця з кімнати (лише в лобі, не можна видалити ведучого).
  kick(b, room, pid) {
    if (room.players[0].id !== pid) throw [403, 'host_only'];
    if (room.phase !== 'lobby') throw [400, 'in_game'];
    const i = room.players.findIndex(p => p.uid === b.uid);
    if (i <= 0) throw [400, 'bad_request'];
    const gone = room.players.splice(i, 1)[0];
    for (const [d, id] of [...room.devices]) if (id === gone.id) room.devices.delete(d);
    dropClients(room, c => c.pid === gone.id); broadcast(room); return {};
  },
  // Закрити кімнату для всіх (ведучий створює нову).
  close(b, room, pid) {
    if (room.players[0].id !== pid) throw [403, 'host_only'];
    clearTimeout(room.timer); dropClients(room, () => true); delete rooms[room.code]; return {};
  },
  // Голос учасника за поточний елемент: один голос на елемент, повторний клік по тій же номінації знімає голос.
  vote(b, room, pid) {
    const cur = curItem(room); if (!cur || cur.key !== b.key) throw [409, 'stale'];
    const me = room.players.find(p => p.id === pid);
    if (cur.by === me.name) throw [403, 'own_item'];
    const nom = +b.nom, vs = room.votes[cur.key] || (room.votes[cur.key] = {});
    if (!NOMS[cur.kind].includes(nom)) throw [400, 'bad_request'];
    if (vs[pid] === nom) delete vs[pid]; else vs[pid] = nom;
    broadcast(room); return {};
  },
  awards(b, room, pid) {
    if (room.players[0].id !== pid) throw [403, 'host_only'];
    if (room.phase !== 'reveal') return {};
    room.awards = computeAwards(room); room.phase = 'awards'; saveStats(room); broadcast(room); return {};
  },
};

// Фонова музика: поклади свої аудіофайли (mp3/ogg/m4a/wav) у папку music/ поруч із server.js.
const MUSIC_DIR = path.join(__dirname, 'music');
const MUSIC_TYPES = { '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.wav': 'audio/wav' };
function listMusic() { try { return fs.readdirSync(MUSIC_DIR).filter(f => MUSIC_TYPES[path.extname(f).toLowerCase()]).sort(); } catch (e) { return []; } }
function serveMusic(req, res, name) {
  const file = path.join(MUSIC_DIR, path.basename(name)), type = MUSIC_TYPES[path.extname(file).toLowerCase()];
  let st; try { st = fs.statSync(file); } catch (e) { } // Range потрібен Safari/iOS для відтворення аудіо
  if (!type || !st || !st.isFile()) { res.writeHead(404); return res.end(); }
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  let a = 0, z = st.size - 1, code = 200;
  if (m) { code = 206; if (m[1]) a = +m[1]; if (m[2]) z = Math.min(+m[2], z); if (!m[1] && m[2]) { a = Math.max(0, st.size - +m[2]); z = st.size - 1; } }
  if (a > z) { res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }); return res.end(); }
  const h = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': z - a + 1, 'Cache-Control': 'public, max-age=3600' };
  if (code === 206) h['Content-Range'] = 'bytes ' + a + '-' + z + '/' + st.size;
  res.writeHead(code, h); fs.createReadStream(file, { start: a, end: z }).pipe(res);
}

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/qrcode.js': ['qrcode.js', 'application/javascript; charset=utf-8'],
};

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && u.pathname === '/api/events') {
      const room = rooms[(u.searchParams.get('code') || '').toUpperCase()], pid = u.searchParams.get('pid');
      if (!room || !room.players.some(p => p.id === pid)) return send(res, 404, { error: 'room_not_found' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      const c = { pid, res, sentChains: false }; room.clients.add(c); push(room, c);
      const hb = setInterval(() => res.write(': hb\n\n'), 15000);
      req.on('close', () => { clearInterval(hb); room.clients.delete(c); });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/state') {
      const room = rooms[(u.searchParams.get('code') || '').toUpperCase()], pid = u.searchParams.get('pid');
      if (!room || !room.players.some(p => p.id === pid)) return send(res, 404, { error: 'room_not_found' });
      return send(res, 200, view(room, pid, u.searchParams.get('wc') === '1'));
    }
    if (req.method === 'GET' && u.pathname === '/api/music') return send(res, 200, { files: listMusic() });
    if (req.method === 'GET' && u.pathname.startsWith('/music/')) return serveMusic(req, res, decodeURIComponent(u.pathname.slice(7)));
    if (u.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (req.method === 'POST' && u.pathname.startsWith('/api/')) {
      const name = u.pathname.slice(5), b = await body(req), h = Object.prototype.hasOwnProperty.call(handlers, name) ? handlers[name] : null;
      if (!h) return send(res, 404, { error: 'bad_request' });
      const ids = [deviceCookie(req, res), String(b.deviceId || '').slice(0, 64)].filter(Boolean);
      let room, pid = b.pid;
      if (name !== 'create' && name !== 'join') {
        room = rooms[String(b.code || '').toUpperCase()];
        if (!room || !room.players.some(p => p.id === pid)) return send(res, 404, { error: 'room_not_found' });
        room.last = Date.now();
      }
      return send(res, 200, h(b, room, pid, ids));
    }
    if (req.method === 'GET' && STATIC[u.pathname]) {
      const [file, type] = STATIC[u.pathname];
      const headers = { 'Content-Type': type };
      if (file === 'index.html') deviceCookie(req, res); // видаємо cookie-ідентифікатор пристрою
      res.writeHead(200, headers);
      return res.end(fs.readFileSync(path.join(__dirname, file)));
    }
    res.writeHead(404); res.end('Not found');
  } catch (e) {
    if (Array.isArray(e)) send(res, e[0], { error: e[1] }); else send(res, 400, { error: 'bad_request' });
  }
}).listen(PORT, () => {
  console.log('Гра запущена: http://localhost:' + PORT);
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) console.log('  у локальній мережі (для телефонів і QR): http://' + i.address + ':' + PORT);
});

// прибирання старих кімнат
setInterval(() => { for (const c in rooms) if (Date.now() - rooms[c].last > 6 * 3600e3) delete rooms[c]; }, 600e3);
