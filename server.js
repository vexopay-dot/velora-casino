const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
app.use(express.static(__dirname));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const users = new Map();
const parties = new Map();
const chatHistory = [];
const PARTY_COLORS = ['#fce397', '#00e5ff', '#ff80ab'];

function findSocketByNick(nick) {
  const target = nick.trim().toLowerCase();
  for (const [id, u] of users.entries()) {
    if (u.nick.toLowerCase() === target) return id;
  }
  return null;
}

function broadcastLeaderboard() {
  const list = Array.from(users.values())
    .map(u => ({
      nick: u.nick,
      balance: u.balance || 0,
      biggestWin: u.biggestWin || 0,
      title: u.title || null,
      rank: u.rank || 'Brąz'
    }))
    .sort((a, b) => b.balance - a.balance)
    .slice(0, 10);
  io.emit('leaderboard:update', list);
}

function broadcastParty(partyId) {
  const p = parties.get(partyId);
  if (!p) return;
  const safeParty = { id: p.id, leaderId: p.leaderId, inGame: p.inGame, members: p.members };
  p.members.forEach(m => io.to(m.id).emit('party:update', safeParty));
}

function startPartyRouletteLoop(partyId) {
  const p = parties.get(partyId);
  if (!p) return;
  if (p.timerInterval) clearInterval(p.timerInterval);

  p.timeLeft = 15;
  p.spinning = false;

  p.timerInterval = setInterval(() => {
    const party = parties.get(partyId);
    if (!party || !party.inGame || party.members.length === 0) {
      clearInterval(p.timerInterval);
      return;
    }
    if (party.spinning) return;

    party.timeLeft--;
    party.members.forEach(m => io.to(m.id).emit('roulette:timer', { timeLeft: party.timeLeft, spinning: false }));

    if (party.timeLeft <= 0) {
      const anyoneBet = party.members.some(m => m.bets && Object.keys(m.bets).length > 0);
      if (!anyoneBet) {
        party.timeLeft = 15;
        party.members.forEach(m => io.to(m.id).emit('roulette:no_bets'));
        return;
      }

      party.spinning = true;
      const winningIndex = Math.floor(Math.random() * 37);
      party.members.forEach(m => {
        // Najpierw wynik spinu, żeby isSpinning nie zablokowało startu koła!
        io.to(m.id).emit('roulette:spin_result', { winningIndex });
        io.to(m.id).emit('roulette:timer', { timeLeft: 0, spinning: true });
      });

      setTimeout(() => {
        const activeP = parties.get(partyId);
        if (!activeP) return;
        activeP.spinning = false;
        activeP.timeLeft = 15;
        activeP.members.forEach(m => {
          m.bets = {};
          io.to(m.id).emit('roulette:unlock');
        });
        broadcastParty(partyId);
      }, 10000);

    }
  }, 1000);
}

function leaveCurrentParty(socketId) {
  const u = users.get(socketId);
  if (!u || !u.partyId) return;
  const p = parties.get(u.partyId);
  u.partyId = null;
  if (!p) return;

  p.members = p.members.filter(m => m.id !== socketId);
  if (p.members.length === 0) {
    if (p.timerInterval) clearInterval(p.timerInterval);
    parties.delete(p.id);
  } else {
    if (p.leaderId === socketId) p.leaderId = p.members[0].id;
    broadcastParty(p.id);
  }
}

// ==========================================
// GLOBALNY SILNIK CRASH MULTIPLAYER
// ==========================================
const crashState = {
  phase: 'waiting', // 'waiting' | 'flying' | 'crashed'
  timeLeft: 6,
  mult: 1.0,
  crashPoint: 2.0,
  startTime: 0,
  elapsed: 0,
  history: [],
  bets: new Map() // socketId -> { id, nick, bet, cashedOut, mult, win, partyId }
};

function generateCrashPoint() {
  const r = Math.random();
  if (r < 0.03) return 1.00;
  const point = 0.97 / (1 - r);
  return Math.min(100, Math.max(1.01, Math.floor(point * 100) / 100));
}

function getCrashPayload() {
  return {
    phase: crashState.phase,
    timeLeft: Number(crashState.timeLeft.toFixed(1)),
    mult: Number(crashState.mult.toFixed(2)),
    elapsed: Number(crashState.elapsed.toFixed(2)),
    history: crashState.history,
    players: Array.from(crashState.bets.values())
  };
}

setInterval(() => {
  if (crashState.phase === 'waiting') {
    crashState.timeLeft -= 0.1;
    if (crashState.timeLeft <= 0) {
      crashState.phase = 'flying';
      crashState.mult = 1.0;
      crashState.elapsed = 0;
      crashState.crashPoint = generateCrashPoint();
      crashState.startTime = Date.now();
    }
    io.emit('crash:state', getCrashPayload());
  } else if (crashState.phase === 'flying') {
    crashState.elapsed = (Date.now() - crashState.startTime) / 1000;
    crashState.mult = Math.pow(Math.E, 0.125 * crashState.elapsed);

    if (crashState.mult >= crashState.crashPoint) {
      crashState.mult = crashState.crashPoint;
      crashState.phase = 'crashed';
      crashState.timeLeft = 4;
      crashState.history.unshift(Number(crashState.crashPoint.toFixed(2)));
      if (crashState.history.length > 10) crashState.history.pop();
    }
    io.emit('crash:state', getCrashPayload());
  } else if (crashState.phase === 'crashed') {
    crashState.timeLeft -= 0.1;
    if (crashState.timeLeft <= 0) {
      crashState.phase = 'waiting';
      crashState.timeLeft = 6;
      crashState.mult = 1.0;
      crashState.elapsed = 0;
      crashState.bets.clear();
    }
    io.emit('crash:state', getCrashPayload());
  }
}, 100);

// ==========================================
// GLOBALNY SILNIK VELORA LOTTO (CO 30 MINUT)
// ==========================================
const LOTTO_INTERVAL_SEC = 30 * 60; // 30 minut (1800 sekund)
const lottoState = {
  roundId: 1,
  timeLeft: LOTTO_INTERVAL_SEC,
  jackpot: 50000,
  drawing: false,
  lastNumbers: [],
  tickets: new Map() // socketId -> [ [n1,n2,n3,n4,n5,n6], ... ]
};

function getLottoPayload() {
  let totalTickets = 0;
  for (const arr of lottoState.tickets.values()) totalTickets += arr.length;
  return {
    roundId: lottoState.roundId,
    timeLeft: lottoState.timeLeft,
    jackpot: lottoState.jackpot,
    drawing: lottoState.drawing,
    lastNumbers: lottoState.lastNumbers,
    totalTickets
  };
}

setInterval(() => {
  if (lottoState.drawing) return;
  lottoState.timeLeft--;

  if (lottoState.timeLeft <= 0) {
    lottoState.drawing = true;
    const pool = Array.from({ length: 49 }, (_, i) => i + 1);
    const drawn = [];
    for (let i = 0; i < 6; i++) {
      const idx = Math.floor(Math.random() * pool.length);
      drawn.push(pool.splice(idx, 1)[0]);
    }
    lottoState.lastNumbers = drawn;

    io.emit('lotto:draw_start', {
      roundId: lottoState.roundId,
      numbers: drawn,
      jackpot: lottoState.jackpot
    });

    setTimeout(() => {
      let anyJackpotWinner = false;
      const winnersSummary = [];

      for (const [sid, userTickets] of lottoState.tickets.entries()) {
        const u = users.get(sid);
        let totalWon = 0;
        let bestHits = 0;

        for (const nums of userTickets) {
          const hits = nums.filter(n => drawn.includes(n)).length;
          if (hits > bestHits) bestHits = hits;
          if (hits === 2) totalWon += 50;
          else if (hits === 3) totalWon += 350;
          else if (hits === 4) totalWon += 2500;
          else if (hits === 5) totalWon += 15000;
          else if (hits === 6) {
            totalWon += lottoState.jackpot;
            anyJackpotWinner = true;
          }
        }

        if (totalWon > 0) {
          io.to(sid).emit('lotto:payout', {
            roundId: lottoState.roundId,
            totalWon,
            bestHits,
            numbers: drawn
          });
          if (u) winnersSummary.push({ nick: u.nick, totalWon, bestHits });
        }
      }

      if (anyJackpotWinner) lottoState.jackpot = 50000;
      else lottoState.jackpot += 5000;

      lottoState.tickets.clear();
      lottoState.roundId++;
      lottoState.timeLeft = LOTTO_INTERVAL_SEC;
      lottoState.drawing = false;

      io.emit('lotto:round_finished', { winners: winnersSummary, state: getLottoPayload() });
    }, 13000);
  } else {
    io.emit('lotto:state', getLottoPayload());
  }
}, 1000);

// ==========================================
// OBSŁUGA POŁĄCZEŃ SOCKET.IO
// ==========================================
io.on('connection', (socket) => {
  socket.on('register', (data) => {
    const nick = typeof data === 'string' ? data : (data.nick || 'Gracz');
    const balance = typeof data === 'object' ? (data.balance || 1000) : 1000;
    const biggestWin = typeof data === 'object' ? (data.biggestWin || 0) : 0;
    users.set(socket.id, { nick, partyId: null, balance, biggestWin, title: null, rank: 'Brąz' });
    socket.emit('chat:history', chatHistory);
    socket.emit('crash:state', getCrashPayload());
    socket.emit('lotto:state', getLottoPayload());
    broadcastLeaderboard();
  });

  socket.on('user:sync_stats', ({ nick, balance, biggestWin, title, rank }) => {
    const u = users.get(socket.id);
    if (!u) return;
    if (nick) u.nick = nick;
    if (typeof balance === 'number') u.balance = balance;
    if (typeof biggestWin === 'number') u.biggestWin = biggestWin;
    if (title !== undefined) u.title = title;
    if (rank) u.rank = rank;
    broadcastLeaderboard();
  });

  // Czat i szybkie reakcje
  socket.on('chat:send', (text) => {
    const u = users.get(socket.id);
    const clean = String(text || '').trim().slice(0, 140);
    if (!u || !clean) return;
    const now = new Date();
    const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const msg = { nick: u.nick, title: u.title || null, text: clean, time };
    chatHistory.push(msg);
    if (chatHistory.length > 30) chatHistory.shift();
    io.emit('chat:message', msg);
  });

  socket.on('reaction:send', (emoji) => {
    const u = users.get(socket.id);
    if (!u || !emoji) return;
    io.emit('reaction:show', { nick: u.nick, emoji: String(emoji).slice(0, 4) });
  });

  // Crash Multiplayer: zakład i wypłata
  socket.on('crash:bet', ({ bet }) => {
    const u = users.get(socket.id);
    if (!u || crashState.phase !== 'waiting' || crashState.bets.has(socket.id)) return;
    const amount = Math.max(1, Math.floor(Number(bet) || 0));
    crashState.bets.set(socket.id, {
      id: socket.id,
      nick: u.nick,
      bet: amount,
      cashedOut: false,
      mult: 0,
      win: 0,
      partyId: u.partyId || null
    });
    io.emit('crash:state', getCrashPayload());
  });

  socket.on('crash:cashout', () => {
    const entry = crashState.bets.get(socket.id);
    if (!entry || entry.cashedOut || crashState.phase !== 'flying') return;
    entry.cashedOut = true;
    entry.mult = Number(crashState.mult.toFixed(2));
    entry.win = Math.round(entry.bet * entry.mult);

    socket.emit('crash:payout', { win: entry.win, bet: entry.bet, mult: entry.mult });
    io.emit('crash:player_cashed_out', {
      id: entry.id,
      nick: entry.nick,
      win: entry.win,
      mult: entry.mult,
      partyId: entry.partyId
    });
    io.emit('crash:state', getCrashPayload());
  });

  // Party i Ruletka
  socket.on('party:invite', (targetNick) => {
    const sender = users.get(socket.id);
    if (!sender) return;
    const targetId = findSocketByNick(targetNick);
    if (!targetId || targetId === socket.id) {
      socket.emit('party:error', `Nie znaleziono gracza "${targetNick}" online.`);
      return;
    }
    if (!sender.partyId) {
      const pid = 'party_' + socket.id;
      const party = {
        id: pid,
        leaderId: socket.id,
        inGame: false,
        members: [{ id: socket.id, nick: sender.nick, color: PARTY_COLORS[0], ready: false, bets: {} }]
      };
      parties.set(pid, party);
      sender.partyId = pid;
      broadcastParty(pid);
    }
    const party = parties.get(sender.partyId);
    if (party.leaderId !== socket.id) return socket.emit('party:error', 'Tylko lider Party może zapraszać graczy.');
    if (party.members.length >= 3) return socket.emit('party:error', 'Party jest pełne (max 3 osoby).');

    io.to(targetId).emit('party:incoming_invite', { partyId: party.id, fromNick: sender.nick });
    socket.emit('party:info', `Wysłano zaproszenie do ${targetNick}.`);
  });

  socket.on('party:respond_invite', ({ partyId, accept }) => {
    const user = users.get(socket.id);
    const party = parties.get(partyId);
    if (!user || !party) return;
    if (!accept) return io.to(party.leaderId).emit('party:info', `${user.nick} odrzucił(a) zaproszenie.`);
    if (party.members.length >= 3) return socket.emit('party:error', 'To Party jest już pełne.');

    leaveCurrentParty(socket.id);
    const usedColors = party.members.map(m => m.color);
    const color = PARTY_COLORS.find(c => !usedColors.includes(c)) || '#00e5ff';
    party.members.push({ id: socket.id, nick: user.nick, color, ready: false, bets: {} });
    user.partyId = party.id;
    broadcastParty(party.id);
  });

  socket.on('party:toggle_ready', () => {
    const user = users.get(socket.id);
    if (!user || !user.partyId) return;
    const party = parties.get(user.partyId);
    if (!party) return;
    const m = party.members.find(x => x.id === socket.id);
    if (m) m.ready = !m.ready;
    broadcastParty(party.id);
  });

  socket.on('party:start_roulette', () => {
    const user = users.get(socket.id);
    if (!user || !user.partyId) return;
    const party = parties.get(user.partyId);
    if (!party || party.leaderId !== socket.id) return;
    if (!party.members.every(m => m.ready)) return socket.emit('party:error', 'Wszyscy gracze muszą kliknąć GOTOWY!');
    party.inGame = true;
    party.members.forEach(m => { m.bets = {}; });
    broadcastParty(party.id);
    party.members.forEach(m => io.to(m.id).emit('party:enter_roulette'));
    startPartyRouletteLoop(party.id);
  });

  socket.on('roulette:sync_bets', (betsObj) => {
    const user = users.get(socket.id);
    if (!user || !user.partyId) return;
    const party = parties.get(user.partyId);
    if (!party || party.spinning) return;
    const m = party.members.find(x => x.id === socket.id);
    if (m) m.bets = betsObj || {};
    broadcastParty(party.id);
  });

  socket.on('party:leave', () => {
    leaveCurrentParty(socket.id);
    socket.emit('party:update', null);
  });

  // ==========================================
  // POJEDYNKI 1v1 (COINFLIP, RPS, KÓŁKO I KRZYŻYK, 8-BALL BILARD)
  // ==========================================
  if (!global.pvpMatches) global.pvpMatches = new Map();

  socket.on('pvp:challenge', ({ targetNick, game, bet }) => {
    const sender = users.get(socket.id);
    if (!sender) return;
    const targetId = findSocketByNick(targetNick);
    if (!targetId || targetId === socket.id) {
      return socket.emit('pvp:error', `Nie znaleziono gracza "${targetNick}" online.`);
    }
    const stake = Math.max(5, Math.floor(Number(bet) || 25));
    const matchId = 'pvp_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
    global.pvpMatches.set(matchId, {
      id: matchId,
      game,
      bet: stake,
      p1: { id: socket.id, nick: sender.nick },
      p2: { id: targetId, nick: users.get(targetId).nick },
      accepted: false,
      rpsMoves: {},
      tttBoard: Array(9).fill(null),
      tttTurn: socket.id
    });
    io.to(targetId).emit('pvp:incoming', { matchId, fromNick: sender.nick, game, bet: stake });
    socket.emit('pvp:info', `Wysłano wyzwanie (${game}) do ${users.get(targetId).nick} o ${stake} $!`);
  });

  socket.on('pvp:respond', ({ matchId, accept }) => {
    const m = global.pvpMatches.get(matchId);
    if (!m || m.p2.id !== socket.id || m.accepted) return;
    if (!accept) {
      io.to(m.p1.id).emit('pvp:error', `${m.p2.nick} odrzucił(a) wyzwanie 1v1.`);
      global.pvpMatches.delete(matchId);
      return;
    }
    m.accepted = true;

    if (m.game === 'pool') {
      const payload = { matchId, bet: m.bet || 100, p1: m.p1, p2: m.p2, turn: m.p1.id };
      io.to(m.p1.id).emit('pvp:pool_start', payload);
      io.to(m.p2.id).emit('pvp:pool_start', payload);
      return;
    }

    // Coinflip, RPS, TTT -> najpierw wchodzimy na stół wykładać żetony
    m.bet = 0;
    m.ready = { [m.p1.id]: false, [m.p2.id]: false };
    const betPayload = { matchId, game: m.game, bet: m.bet, p1: m.p1, p2: m.p2, ready: m.ready };
    io.to(m.p1.id).emit('pvp:table_bet_start', betPayload);
    io.to(m.p2.id).emit('pvp:table_bet_start', betPayload);
  });

  socket.on('pvp:table_bet', ({ matchId, amount }) => {
    const m = global.pvpMatches.get(matchId);
    if (!m || !m.accepted) return;
    m.bet = Math.max(0, Math.floor(Number(amount) || 0));
    m.ready = { [m.p1.id]: false, [m.p2.id]: false };
    const betPayload = { matchId, game: m.game, bet: m.bet, p1: m.p1, p2: m.p2, ready: m.ready };
    io.to(m.p1.id).emit('pvp:table_bet_update', betPayload);
    io.to(m.p2.id).emit('pvp:table_bet_update', betPayload);
  });

  socket.on('pvp:table_ready', ({ matchId }) => {
    const m = global.pvpMatches.get(matchId);
    if (!m || !m.accepted || m.bet < 5) return;
    m.ready[socket.id] = !m.ready[socket.id];
    const betPayload = { matchId, game: m.game, bet: m.bet, p1: m.p1, p2: m.p2, ready: m.ready };
    io.to(m.p1.id).emit('pvp:table_bet_update', betPayload);
    io.to(m.p2.id).emit('pvp:table_bet_update', betPayload);

    if (m.ready[m.p1.id] && m.ready[m.p2.id]) {
      if (m.game === 'coinflip') {
        const winner = Math.random() < 0.5 ? m.p1 : m.p2;
        const side = winner.id === m.p1.id ? 'ORZEŁ' : 'RESZKA';
        const payload = { matchId, bet: m.bet, p1: m.p1, p2: m.p2, winnerId: winner.id, winnerNick: winner.nick, side };
        io.to(m.p1.id).emit('pvp:coinflip_result', payload);
        io.to(m.p2.id).emit('pvp:coinflip_result', payload);
        global.pvpMatches.delete(matchId);
      } else if (m.game === 'rps') {
        const payload = { matchId, bet: m.bet, p1: m.p1, p2: m.p2 };
        io.to(m.p1.id).emit('pvp:rps_start', payload);
        io.to(m.p2.id).emit('pvp:rps_start', payload);
      } else if (m.game === 'ttt') {
        const payload = { matchId, bet: m.bet, p1: m.p1, p2: m.p2, board: m.tttBoard, turn: m.tttTurn };
        io.to(m.p1.id).emit('pvp:ttt_start', payload);
        io.to(m.p2.id).emit('pvp:ttt_start', payload);
      }
    }
  });


  socket.on('pvp:rps_move', ({ matchId, move }) => {
    const m = global.pvpMatches.get(matchId);
    if (!m || !m.accepted) return;
    m.rpsMoves[socket.id] = move;
    if (m.rpsMoves[m.p1.id] && m.rpsMoves[m.p2.id]) {
      const m1 = m.rpsMoves[m.p1.id];
      const m2 = m.rpsMoves[m.p2.id];
      let winnerId = null;
      if (m1 !== m2) {
        const p1Wins = (m1 === 'rock' && m2 === 'scissors') || (m1 === 'paper' && m2 === 'rock') || (m1 === 'scissors' && m2 === 'paper');
        winnerId = p1Wins ? m.p1.id : m.p2.id;
      }
      const res = { matchId, bet: m.bet, m1, m2, p1: m.p1, p2: m.p2, winnerId };
      io.to(m.p1.id).emit('pvp:rps_result', res);
      io.to(m.p2.id).emit('pvp:rps_result', res);
      if (winnerId) global.pvpMatches.delete(matchId);
      else m.rpsMoves = {};
    }
  });

  socket.on('pvp:ttt_move', ({ matchId, idx }) => {
    const m = global.pvpMatches.get(matchId);
    if (!m || !m.accepted || m.tttTurn !== socket.id || m.tttBoard[idx]) return;
    const mark = socket.id === m.p1.id ? 'X' : 'O';
    m.tttBoard[idx] = mark;
    const wins = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
    let winnerId = null;
    for (const [a,b,c] of wins) {
      if (m.tttBoard[a] && m.tttBoard[a] === m.tttBoard[b] && m.tttBoard[a] === m.tttBoard[c]) {
        winnerId = m.tttBoard[a] === 'X' ? m.p1.id : m.p2.id;
      }
    }
    const isDraw = !winnerId && m.tttBoard.every(x => x !== null);
    m.tttTurn = socket.id === m.p1.id ? m.p2.id : m.p1.id;
    const payload = { matchId, bet: m.bet, board: m.tttBoard, turn: m.tttTurn, winnerId, isDraw, p1: m.p1, p2: m.p2 };
    io.to(m.p1.id).emit('pvp:ttt_update', payload);
    io.to(m.p2.id).emit('pvp:ttt_update', payload);
    if (winnerId || isDraw) global.pvpMatches.delete(matchId);
  });

  // 8-Ball Bilard 1v1
  socket.on('pvp:pool_shoot', ({ matchId, vx, vy }) => {
    const m = global.pvpMatches.get(matchId);
    if (!m || !m.accepted) return;
    const otherId = socket.id === m.p1.id ? m.p2.id : m.p1.id;
    io.to(otherId).emit('pvp:pool_remote_shoot', { matchId, vx, vy });
  });

  socket.on('pvp:pool_place_cue', ({ matchId, x, y }) => {
    const m = global.pvpMatches.get(matchId);
    if (!m || !m.accepted) return;
    const otherId = socket.id === m.p1.id ? m.p2.id : m.p1.id;
    io.to(otherId).emit('pvp:pool_remote_place_cue', { matchId, x, y });
  });

  socket.on('pvp:pool_sync', (data) => {
    const m = global.pvpMatches.get(data.matchId);
    if (!m || !m.accepted) return;
    const otherId = socket.id === m.p1.id ? m.p2.id : m.p1.id;
    io.to(otherId).emit('pvp:pool_state', data);
    if (data.winnerId) global.pvpMatches.delete(data.matchId);
  });

  // ==========================================
  // PRZELEWY MIĘDZY GRACZAMI ONLINE
  // ==========================================
  socket.on('transfer:send', ({ targetNick, amount }) => {
    const sender = users.get(socket.id);
    const val = Math.floor(Number(amount) || 0);
    if (!sender || val < 10) {
      return socket.emit('transfer:error', 'Minimalna kwota przelewu to 10 $.');
    }
    const targetId = findSocketByNick(targetNick);
    if (!targetId || targetId === socket.id) {
      return socket.emit('transfer:error', `Nie znaleziono gracza "${targetNick}" online.`);
    }
    const receiver = users.get(targetId);
    io.to(targetId).emit('transfer:received', { fromNick: sender.nick, amount: val });
    socket.emit('transfer:sent', { toNick: receiver.nick, amount: val });
  });

  // ==========================================
  // VELORA LOTTO: KUPOWANIE KUPONU
  // ==========================================
  socket.on('lotto:buy_ticket', ({ numbers }) => {
    if (lottoState.drawing) return socket.emit('lotto:error', 'Trwa losowanie — poczekaj na nową rundę!');
    if (!Array.isArray(numbers) || numbers.length !== 6) return;
    const clean = [...new Set(numbers.map(n => parseInt(n, 10)).filter(n => n >= 1 && n <= 49))];
    if (clean.length !== 6) return;

    if (!lottoState.tickets.has(socket.id)) lottoState.tickets.set(socket.id, []);
    lottoState.tickets.get(socket.id).push(clean);
    lottoState.jackpot += 35;

    socket.emit('lotto:ticket_confirmed', { numbers: clean, myCount: lottoState.tickets.get(socket.id).length });
    io.emit('lotto:state', getLottoPayload());
  });

  socket.on('disconnect', () => {
    leaveCurrentParty(socket.id);
    users.delete(socket.id);
    broadcastLeaderboard();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Velora Server działa na porcie ${PORT}`));
