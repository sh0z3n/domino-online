// domino online, the algerian way
// duel: 2 players, souk to dig in. teams: 4 players 2v2, no souk.
// first to 100 bent wins the match. the server checks every move,
// clients just display what they get.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUB = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.webp': 'image/webp', '.png': 'image/png', '.css': 'text/css' };

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  // static files from public/ (the site + three.min.js)
  let file = req.url === '/' ? '/index.html' : req.url.split('?')[0];
  file = path.normalize(path.join(PUB, file));
  if (!file.startsWith(PUB)) { res.writeHead(403); res.end('no'); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });
const rooms = new Map();

function makeDeck() {
  const deck = [];
  for (let a = 0; a <= 6; a++)
    for (let b = a; b <= 6; b++) deck.push([a, b]);
  return deck;
}

function shuffle(deck) {
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = deck[i]; deck[i] = deck[j]; deck[j] = tmp;
  }
  return deck;
}

function pips(hand) {
  let s = 0;
  for (const t of hand) s += t[0] + t[1];
  return s;
}

function makeCode() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = '';
    for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  } while (rooms.has(code));
  return code;
}

function newRoom(mode) {
  const room = {
    code: makeCode(),
    mode: mode,
    seats: mode === 'duel' ? 2 : 4,
    players: [],        // { name, ws, connected }
    scores: [0, 0],     // duel: one per player. teams: one per team
    started: false,
    round: 0,
    hands: [],
    souk: [],
    chain: [],          // tiles on the table, oriented [left, right]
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
  // last round winner starts. first round: whoever holds the biggest double
  if (room.lastWinner !== null) {
    room.turn = room.lastWinner;
  } else {
    let best = -1, holder = 0;
    room.hands.forEach((hand, i) => {
      for (const t of hand) if (t[0] === t[1] && t[0] > best) { best = t[0]; holder = i; }
    });
    room.turn = holder;
  }
  room.log = ['round ' + room.round + ' started'];
}

function ends(room) {
  if (!room.chain.length) return null;
  return { L: room.chain[0][0], R: room.chain[room.chain.length - 1][1] };
}

function playable(room, seat) {
  const e = ends(room);
  if (!e) return room.hands[seat].slice();
  return room.hands[seat].filter(t => t[0] === e.L || t[1] === e.L || t[0] === e.R || t[1] === e.R);
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function broadcast(room, extra) {
  extra = extra || {};
  room.players.forEach((p, seat) => {
    if (!p) return;
    send(p.ws, Object.assign({
      type: 'state',
      code: room.code,
      mode: room.mode,
      started: room.started,
      round: room.round,
      seat: seat,
      names: room.players.map(x => x ? x.name : null),
      connected: room.players.map(x => x ? x.connected : false),
      hand: room.hands[seat] || [],
      counts: room.hands.map(h => h.length),
      souk: room.souk.length,
      chain: room.chain,
      ends: ends(room),
      turn: room.turn,
      scores: room.scores,
      canPlay: room.started ? playable(room, seat).length > 0 : false,
      log: room.log.slice(-6)
    }, extra));
  });
}

function endRound(room, winner, blocked) {
  let points = 0;
  if (room.mode === 'duel') {
    const loser = 1 - winner;
    points = blocked
      ? Math.max(0, pips(room.hands[loser]) - pips(room.hands[winner]))
      : pips(room.hands[loser]);
    room.scores[winner] += points;
  } else {
    const team = winner % 2;
    let opp = 0, mine = 0;
    room.hands.forEach((h, i) => { if (i % 2 === team) mine += pips(h); else opp += pips(h); });
    points = blocked ? Math.max(0, opp - mine) : opp;
    room.scores[team] += points;
  }
  room.lastWinner = winner;
  const matchOver = room.scores.some(s => s >= 100);
  room.log.push((blocked ? 'tblouki' : 'domino') + ': seat ' + winner + ' wins ' + points);
  broadcast(room, { roundEnd: { winner: winner, points: points, blocked: blocked, matchOver: matchOver, scores: room.scores.slice() } });
  if (matchOver) {
    room.started = false;
    room.scores = [0, 0];
    room.lastWinner = null;
    room.round = 0;
  } else {
    setTimeout(() => {
      if (rooms.has(room.code)) { startRound(room); broadcast(room); }
    }, 4000);
  }
}

// everyone passed in a row? the table is blocked (tblouki)
function checkBlocked(room) {
  if (room.passesInRow < room.seats) return false;
  if (room.mode === 'duel') {
    const p0 = pips(room.hands[0]), p1 = pips(room.hands[1]);
    if (p0 === p1) {
      room.log.push('tblouki tie: no points');
      broadcast(room, { roundEnd: { winner: -1, points: 0, blocked: true, matchOver: false, scores: room.scores.slice() } });
      setTimeout(() => { if (rooms.has(room.code)) { startRound(room); broadcast(room); } }, 4000);
      return true;
    }
    endRound(room, p0 < p1 ? 0 : 1, true);
  } else {
    const t0 = pips(room.hands[0]) + pips(room.hands[2]);
    const t1 = pips(room.hands[1]) + pips(room.hands[3]);
    if (t0 === t1) {
      room.log.push('tblouki tie: no points');
      broadcast(room, { roundEnd: { winner: -1, points: 0, blocked: true, matchOver: false, scores: room.scores.slice() } });
      setTimeout(() => { if (rooms.has(room.code)) { startRound(room); broadcast(room); } }, 4000);
      return true;
    }
    endRound(room, t0 < t1 ? 0 : 1, true);
  }
  return true;
}

wss.on('connection', (ws) => {
  let myRoom = null, mySeat = -1;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }

    if (msg.type === 'create') {
      const mode = msg.mode === 'teams' ? 'teams' : 'duel';
      const room = newRoom(mode);
      room.players[0] = { name: String(msg.name || 'Player').slice(0, 20), ws: ws, connected: true };
      myRoom = room; mySeat = 0;
      send(ws, { type: 'created', code: room.code, seat: 0, mode: mode });
      broadcast(room);
      return;
    }

    if (msg.type === 'join') {
      const room = rooms.get(String(msg.code || '').toUpperCase());
      if (!room) return send(ws, { type: 'error', msg: 'room not found' });
      let name = String(msg.name || 'Player').slice(0, 20);

      // same name coming back after a disconnect? give them their seat back.
      // but if that player is still connected, this is a different person
      // who just kept the default name, so they get their own seat.
      const old = room.players.findIndex(p => p && p.name === name && !p.connected);
      if (old >= 0) {
        room.players[old].ws = ws;
        room.players[old].connected = true;
        myRoom = room; mySeat = old;
        send(ws, { type: 'joined', code: room.code, seat: old, mode: room.mode });
        broadcast(room);
        return;
      }

      // name already taken by someone connected: add a number
      if (room.players.some(p => p && p.name === name)) {
        let n = 2;
        while (room.players.some(p => p && p.name === name + ' ' + n)) n++;
        name = name + ' ' + n;
      }

      let seat = room.players.findIndex(p => !p);
      if (seat < 0) seat = room.players.length;
      if (seat >= room.seats) return send(ws, { type: 'error', msg: 'room full' });

      room.players[seat] = { name: name, ws: ws, connected: true };
      myRoom = room; mySeat = seat;
      send(ws, { type: 'joined', code: room.code, seat: seat, mode: room.mode });

      if (room.players.filter(Boolean).length === room.seats && !room.started) {
        room.started = true;
        startRound(room);
      }
      broadcast(room);
      return;
    }

    if (!myRoom || mySeat < 0) return;
    const room = myRoom;
    if (!room.started) return;
    if (room.turn !== mySeat) return send(ws, { type: 'error', msg: 'not your turn' });

    if (msg.type === 'play') {
      const tile = msg.tile;
      const end = msg.end === 'L' ? 'L' : 'R';
      if (!Array.isArray(tile) || tile.length !== 2) return;
      const idx = room.hands[mySeat].findIndex(t =>
        (t[0] === tile[0] && t[1] === tile[1]) || (t[0] === tile[1] && t[1] === tile[0]));
      if (idx < 0) return send(ws, { type: 'error', msg: 'tile not in hand' });
      const t = room.hands[mySeat][idx];
      const e = ends(room);
      let placed;
      if (!e) {
        placed = [t[0], t[1]];
        room.chain.push(placed);
      } else if (end === 'L') {
        if (t[1] === e.L) placed = [t[0], t[1]];
        else if (t[0] === e.L) placed = [t[1], t[0]];
        else return send(ws, { type: 'error', msg: 'tile does not match left end' });
        room.chain.unshift(placed);
      } else {
        if (t[0] === e.R) placed = [t[0], t[1]];
        else if (t[1] === e.R) placed = [t[1], t[0]];
        else return send(ws, { type: 'error', msg: 'tile does not match right end' });
        room.chain.push(placed);
      }
      room.hands[mySeat].splice(idx, 1);
      room.passesInRow = 0;
      room.log.push('seat ' + mySeat + ' played ' + placed[0] + '|' + placed[1]);
      if (room.hands[mySeat].length === 0) return endRound(room, mySeat, false);
      room.turn = (room.turn + 1) % room.seats;
      broadcast(room);
      return;
    }

    if (msg.type === 'dig') {
      if (room.mode !== 'duel') return;
      if (playable(room, mySeat).length > 0) return send(ws, { type: 'error', msg: 'you have a playable tile' });
      if (!room.souk.length) return send(ws, { type: 'error', msg: 'souk empty, pass' });
      room.hands[mySeat].push(room.souk.pop());
      room.log.push('seat ' + mySeat + ' digs (tahfer)');
      broadcast(room);
      return;
    }

    if (msg.type === 'pass') {
      if (playable(room, mySeat).length > 0) return send(ws, { type: 'error', msg: 'you have a playable tile' });
      if (room.mode === 'duel' && room.souk.length > 0) return send(ws, { type: 'error', msg: 'dig first (tahfer)' });
      room.passesInRow++;
      room.log.push('seat ' + mySeat + ' passes');
      if (checkBlocked(room)) return;
      room.turn = (room.turn + 1) % room.seats;
      broadcast(room);
      return;
    }
  });

  ws.on('close', () => {
    if (myRoom && mySeat >= 0 && myRoom.players[mySeat]) {
      myRoom.players[mySeat].connected = false;
      broadcast(myRoom);
      // nobody left? drop the room after 10 minutes
      const room = myRoom;
      setTimeout(() => {
        if (room.players.every(p => !p || !p.connected)) rooms.delete(room.code);
      }, 10 * 60 * 1000);
    }
  });
});

server.listen(PORT, () => console.log('domino online listening on port ' + PORT));
