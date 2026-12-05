const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
app.use(express.static(__dirname));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const users = new Map();
const parties = new Map();
const PARTY_COLORS = ['#fce397', '#00e5ff', '#ff80ab'];

function findSocketByNick(nick) {
  const target = nick.trim().toLowerCase();
  for (const [id, u] of users.entries()) {
    if (u.nick.toLowerCase() === target) return id;
  }
  return null;
}

function broadcastParty(partyId) {
  const p = parties.get(partyId);
  if (!p) return;
  const safeParty = {
    id: p.id,
    leaderId: p.leaderId,
    inGame: p.inGame,
    members: p.members
  };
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
    party.members.forEach(m => {
      io.to(m.id).emit('roulette:timer', { timeLeft: party.timeLeft, spinning: false });
    });

    if (party.timeLeft <= 0) {
      const anyoneBet = party.members.some(m => m.bets && Object.keys(m.bets).length > 0);
      if (!anyoneBet) {
        party.timeLeft = 15;
        party.members.forEach(m => io.to(m.id).emit('roulette:no_bets'));
        return;
      }

      // Wspólne losowanie jednej liczby (indeks 0..36) dla całego Party
      party.spinning = true;
      const winningIndex = Math.floor(Math.random() * 37);
      party.members.forEach(m => {
        io.to(m.id).emit('roulette:timer', { timeLeft: 0, spinning: true });
        io.to(m.id).emit('roulette:spin_result', { winningIndex });
      });

      // Po 10 sekundach (koniec kręcenia koła) zaczynamy nową rundę 15s
      setTimeout(() => {
        const activeP = parties.get(partyId);
        if (!activeP) return;
        activeP.spinning = false;
        activeP.timeLeft = 15;
        activeP.members.forEach(m => { m.bets = {}; });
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

io.on('connection', (socket) => {
  socket.on('register', (nick) => {
    users.set(socket.id, { nick: nick || 'Gracz', partyId: null });
  });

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
    if (party.leaderId !== socket.id) {
      socket.emit('party:error', 'Tylko lider Party może zapraszać graczy.');
      return;
    }
    if (party.members.length >= 3) {
      socket.emit('party:error', 'Party jest pełne (max 3 osoby).');
      return;
    }

    io.to(targetId).emit('party:incoming_invite', { partyId: party.id, fromNick: sender.nick });
    socket.emit('party:info', `Wysłano zaproszenie do ${targetNick}.`);
  });

  socket.on('party:respond_invite', ({ partyId, accept }) => {
    const user = users.get(socket.id);
    const party = parties.get(partyId);
    if (!user || !party) return;

    if (!accept) {
      io.to(party.leaderId).emit('party:info', `${user.nick} odrzucił(a) zaproszenie.`);
      return;
    }
    if (party.members.length >= 3) {
      socket.emit('party:error', 'To Party jest już pełne.');
      return;
    }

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
    if (!party.members.every(m => m.ready)) {
      socket.emit('party:error', 'Wszyscy gracze muszą kliknąć GOTOWY!');
      return;
    }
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

  socket.on('disconnect', () => {
    leaveCurrentParty(socket.id);
    users.delete(socket.id);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Velora Server działa na porcie ${PORT}`));
