// Algerian Domino Online - server
// Modes: duel (2 players, souk to dig in) and teams (4 players, 2 vs 2, no souk)
// Match to 100 bent. Server is authoritative: it validates every move.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(INDEX);
  } else if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  } else {
    res.writeHead(404);
    res.end('not found');
  }
});

const wss = new WebSocketServer({ server });
const rooms = new Map();

function makeDeck() {
  const d = [];
  for (let a = 0; a <= 6; a++) for (let b = a; b <= 6; b++) d.push([a, b]);
  return d;
}
function shuffle(d) {
  for (let i = d.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}
function pips(hand) { return hand.reduce((s, t) => s + t[0] + t[1], 0); }
function roomCode() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let c;
  do { c = Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join(''); }
  while (rooms.has(c));
  return c;
}

function newRoom(mode, hostName) {
  const room = {
    code: roomCode(),
    mode, // 'duel' | 'teams'
    seats: mode === 'duel' ? 2 : 4,
    players: [], // {name, ws, connected}
    scores: mode === 'duel' ? [0, 0] : [0, 0], // duel: per player, teams: per team (seat%2)
    started: false,
    round: 0,
    hands: [],
    souk: [],
    chain: [], // oriented tiles [left,right]
    turn: 0,
    passesInRow: 0,
    lastWinner: null,
    log: []
  };
  rooms.set(room.code, room);
  return room;
}

function startRound(room) {
  const deck = shuffle(makeDeck());
  room.hands = [];
  for (let i = 0; i < room.seats; i++) room.hands.push(deck.splice(0, 7));
  room.souk = room.mode === 'duel' ? deck : [];
  room.chain = [];
  room.passesInRow = 0;
  room.round++;
  // starter: winner of last round, else highest double holder
  if (room.lastWinner !== null) {
    room.turn = room.lastWinner;
  } else {
    let best = -1, holder = 0;
    room.hands.forEach((h, i) => h.forEach(t => { if (t[0] === t[1] && t[0] > best) { best = t[0]; holder = i; } }));
    room.turn = holder;
  }
  room.log = [`round ${room.round} started`];
}

function openEnds(room) {
  if (!room.chain.length) return null;
  return { L: room.chain[0][0], R: room.chain[room.chain.length - 1][1] };
}
function playableTiles(room, seat) {
  const ends = openEnds(room);
  if (!ends) return room.hands[seat].slice();
  return room.hands[seat].filter(t => t[0] === ends.L || t[1] === ends.L || t[0] === ends.R || t[1] === ends.R);
}

function send(ws, obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }

function broadcastState(room, extra = {}) {
  room.players.forEach((p, seat) => {
    if (!p) return;
    send(p.ws, {
      type: 'state',
      code: room.code,
      mode: room.mode,
      started: room.started,
      round: room.round,
      seat,
      names: room.players.map(x => x ? x.name : null),
      connected: room.players.map(x => x ? x.connected : false),
      hand: room.hands[seat] || [],
      counts: room.hands.map(h => h.length),
      souk: room.souk.length,
      chain: room.chain,
      ends: openEnds(room),
      turn: room.turn,
      scores: room.scores,
      canPlay: room.started ? playableTiles(room, seat).length > 0 : false,
      log: room.log.slice(-6),
      ...extra
    });
  });
}

function endRound(room, winnerSeat, blocked) {
  let points = 0;
  if (room.mode === 'duel') {
    const loser = 1 - winnerSeat;
    points = blocked ? Math.max(0, pips(room.hands[loser]) - pips(room.hands[winnerSeat])) : pips(room.hands[loser]);
    room.scores[winnerSeat] += points;
  } else {
    const team = winnerSeat % 2;
    const oppPips = room.hands.reduce((s, h, i) => s + (i % 2 !== team ? pips(h) : 0), 0);
    const teamPips = room.hands.reduce((s, h, i) => s + (i % 2 === team ? pips(h) : 0), 0);
    points = blocked ? Math.max(0, oppPips - teamPips) : oppPips;
    room.scores[team] += points;
  }
  room.lastWinner = winnerSeat;
  const matchOver = room.scores.some(s => s >= 100);
  room.log.push(blocked ? `tblouki: seat ${winnerSeat} wins ${points}` : `domino: seat ${winnerSeat} wins ${points}`);
  broadcastState(room, { roundEnd: { winner: winnerSeat, points, blocked, matchOver, scores: room.scores.slice() } });
  if (matchOver) {
    room.started = false;
    room.scores = [0, 0];
    room.lastWinner = null;
    room.round = 0;
  } else {
    setTimeout(() => { if (rooms.has(room.code)) { startRound(room); broadcastState(room); } }, 4000);
  }
}

function checkBlocked(room) {
  const need = room.mode === 'duel' ? 2 : 4;
  if (room.passesInRow >= need) {
    // lowest pips wins (duel: player, teams: team total)
    if (room.mode === 'duel') {
      const p0 = pips(room.hands[0]), p1 = pips(room.hands[1]);
      if (p0 === p1) { room.log.push('tblouki tie: no points'); broadcastState(room, { roundEnd: { winner: -1, points: 0, blocked: true, matchOver: false, scores: room.scores.slice() } }); setTimeout(() => { if (rooms.has(room.code)) { startRound(room); broadcastState(room); } }, 4000); return true; }
      endRound(room, p0 < p1 ? 0 : 1, true);
    } else {
      const t0 = pips(room.hands[0]) + pips(room.hands[2]);
      const t1 = pips(room.hands[1]) + pips(room.hands[3]);
      if (t0 === t1) { room.log.push('tblouki tie: no points'); broadcastState(room, { roundEnd: { winner: -1, points: 0, blocked: true, matchOver: false, scores: room.scores.slice() } }); setTimeout(() => { if (rooms.has(room.code)) { startRound(room); broadcastState(room); } }, 4000); return true; }
      endRound(room, t0 < t1 ? 0 : 1, true);
    }
    return true;
  }
  return false;
}

function nextTurn(room) { room.turn = (room.turn + 1) % room.seats; }

wss.on('connection', (ws) => {
  let myRoom = null, mySeat = -1;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'create') {
      const mode = msg.mode === 'teams' ? 'teams' : 'duel';
      const room = newRoom(mode);
      room.players[0] = { name: String(msg.name || 'Player').slice(0, 20), ws, connected: true };
      myRoom = room; mySeat = 0;
      send(ws, { type: 'created', code: room.code, seat: 0, mode });
      broadcastState(room);
      return;
    }

    if (msg.type === 'join') {
      const room = rooms.get(String(msg.code || '').toUpperCase());
      if (!room) return send(ws, { type: 'error', msg: 'room not found' });
      const name = String(msg.name || 'Player').slice(0, 20);
      // rejoin same name
      const existing = room.players.findIndex(p => p && p.name === name);
      if (existing >= 0) {
        room.players[existing].ws = ws; room.players[existing].connected = true;
        myRoom = room; mySeat = existing;
        send(ws, { type: 'joined', code: room.code, seat: existing, mode: room.mode });
        broadcastState(room);
        return;
      }
      const seat = room.players.findIndex(p => !p);
      const free = seat >= 0 ? seat : room.players.length;
      if (free >= room.seats) return send(ws, { type: 'error', msg: 'room full' });
      room.players[free] = { name, ws, connected: true };
      myRoom = room; mySeat = free;
      send(ws, { type: 'joined', code: room.code, seat: free, mode: room.mode });
      if (room.players.filter(Boolean).length === room.seats && !room.started) {
        room.started = true;
        startRound(room);
      }
      broadcastState(room);
      return;
    }

    if (!myRoom || mySeat < 0) return;
    const room = myRoom;
    if (!room.started) return;
    if (room.turn !== mySeat) return send(ws, { type: 'error', msg: 'not your turn' });

    if (msg.type === 'play') {
      const tile = msg.tile, end = msg.end === 'L' ? 'L' : 'R';
      if (!Array.isArray(tile) || tile.length !== 2) return;
      const idx = room.hands[mySeat].findIndex(t => (t[0] === tile[0] && t[1] === tile[1]) || (t[0] === tile[1] && t[1] === tile[0]));
      if (idx < 0) return send(ws, { type: 'error', msg: 'tile not in hand' });
      const t = room.hands[mySeat][idx];
      const ends = openEnds(room);
      let placed;
      if (!ends) {
        placed = [t[0], t[1]];
        room.chain.push(placed);
      } else if (end === 'L') {
        if (t[1] === ends.L) placed = [t[0], t[1]];
        else if (t[0] === ends.L) placed = [t[1], t[0]];
        else return send(ws, { type: 'error', msg: 'tile does not match left end' });
        room.chain.unshift(placed);
      } else {
        if (t[0] === ends.R) placed = [t[0], t[1]];
        else if (t[1] === ends.R) placed = [t[1], t[0]];
        else return send(ws, { type: 'error', msg: 'tile does not match right end' });
        room.chain.push(placed);
      }
      room.hands[mySeat].splice(idx, 1);
      room.passesInRow = 0;
      room.log.push(`seat ${mySeat} played ${placed[0]}|${placed[1]}`);
      if (room.hands[mySeat].length === 0) return endRound(room, mySeat, false);
      nextTurn(room);
      broadcastState(room);
      return;
    }

    if (msg.type === 'dig') {
      if (room.mode !== 'duel') return;
      if (playableTiles(room, mySeat).length > 0) return send(ws, { type: 'error', msg: 'you have a playable tile' });
      if (!room.souk.length) return send(ws, { type: 'error', msg: 'souk empty, pass' });
      room.hands[mySeat].push(room.souk.pop());
      room.log.push(`seat ${mySeat} digs (tahfer)`);
      broadcastState(room);
      return;
    }

    if (msg.type === 'pass') {
      if (playableTiles(room, mySeat).length > 0) return send(ws, { type: 'error', msg: 'you have a playable tile' });
      if (room.mode === 'duel' && room.souk.length > 0) return send(ws, { type: 'error', msg: 'dig first (tahfer)' });
      room.passesInRow++;
      room.log.push(`seat ${mySeat} passes`);
      if (checkBlocked(room)) return;
      nextTurn(room);
      broadcastState(room);
      return;
    }
  });

  ws.on('close', () => {
    if (myRoom && mySeat >= 0 && myRoom.players[mySeat]) {
      myRoom.players[mySeat].connected = false;
      broadcastState(myRoom);
      // clean up empty rooms after a while
      setTimeout(() => {
        if (myRoom.players.every(p => !p || !p.connected)) rooms.delete(myRoom.code);
      }, 10 * 60 * 1000);
    }
  });
});

server.listen(PORT, () => console.log(`Domino online listening on port ${PORT}`));
