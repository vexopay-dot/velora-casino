const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
app.use(express.static(__dirname)); // Udostępnia index.html, logo.png, muzyka.mp3

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });


const users = new Map(); // socket.id -> { nick, partyId }
const parties = new Map(); // partyId -> { id, leaderId, members: [{ id, nick, color, ready, bets }], inGame: false }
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
  p.members.forEach(m => io.to(m.id).emit('party:update', p));
}

function leaveCurrentParty(socketId) {
  const u = users.get(socketId);
  if (!u || !u.partyId) return;
  const p = parties.get(u.partyId);
  u.partyId = null;
  if (!p) return;

  p.members = p.members.filter(m => m.id !== socketId);
  if (p.members.length === 0) {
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

  // 1. Wysłanie zaproszenia do drugiego gracza
  socket.on('party:invite', (targetNick) => {
    const sender = users.get(socket.id);
    if (!sender) return;

    const targetId = findSocketByNick(targetNick);
    if (!targetId || targetId === socket.id) {
      socket.emit('party:error', `Nie znaleziono gracza "${targetNick}" online.`);
      return;
    }

    // Jeśli wysyłający nie ma jeszcze Party, utwórz je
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

    io.to(targetId).emit('party:incoming_invite', {
      partyId: party.id,
      fromNick: sender.nick
    });
    socket.emit('party:info', `Wysłano zaproszenie do ${targetNick}.`);
  });

  // 2. Akceptacja lub odrzucenie zaproszenia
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

  // 3. Gotowość w Party
  socket.on('party:toggle_ready', () => {
    const user = users.get(socket.id);
    if (!user || !user.partyId) return;
    const party = parties.get(user.partyId);
    if (!party) return;
    const m = party.members.find(x => x.id === socket.id);
    if (m) m.ready = !m.ready;
    broadcastParty(party.id);
  });

  // 4. Lider klika START -> wszyscy wchodzą na Ruletkę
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
  });

  // 5. Synchronizacja postawionych żetonów na Ruletce
  socket.on('roulette:sync_bets', (betsObj) => {
    const user = users.get(socket.id);
    if (!user || !user.partyId) return;
    const party = parties.get(user.partyId);
    if (!party) return;
    const m = party.members.find(x => x.id === socket.id);
    if (m) m.bets = betsObj || {};
    broadcastParty(party.id);
  });

  // 6. Opuszczenie Party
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

