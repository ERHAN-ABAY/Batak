import express from 'express';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server, Socket } from 'socket.io';
import { BatakError, Bid, PlayerIndex, Suit, VariantId } from '@batak/engine';
import { decideBotBid, decideBotExchange, decideBotPlay, decideBotTrumpSuit } from './bot.js';
import { allTables, createTable, findTableBySocket, getTable, listOpenTables, removeTable, tableCount } from './rooms.js';
import { Table } from './table.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.use(express.static(path.join(__dirname, '..', 'public')));
app.get('/health', (_req, res) => {
  res.json({ ok: true, tables: tableCount() });
});

const httpServer = createServer(app);
const io = new Server(httpServer, { cors: { origin: '*' }, maxHttpBufferSize: 10_000 });

// --- Timers: AFK turn timeouts (bidding 20s / trump+exchange 20s / play 30s)
// and near-instant bot moves. Reconnect/bot-takeover delays instead come from
// the table's own `reconnectSeconds`/`botTakeoverSeconds` config (§31, §23).
const BID_TIMEOUT_MS = 20_000;
const TRUMP_OR_EXCHANGE_TIMEOUT_MS = 20_000;
const PLAY_TIMEOUT_MS = 30_000;
const DEFAULT_RECONNECT_MS = 30_000;
const HAND_COMPLETE_AUTO_ADVANCE_MS = 8_000;
/** Extra pause before a bot leads, so the finished trick stays readable on the clients. */
const TRICK_PAUSE_MS = 900;
/** A table nobody (human) is connected to is deleted after this long. */
const IDLE_TABLE_TTL_MS = 15 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;
const MAX_TABLES = 500;

interface TurnTimer {
  /** Identifies the game situation the timer was armed for. */
  key: string;
  handle: ReturnType<typeof setTimeout>;
  /** Set only while waiting on a human. */
  deadline: number | null;
}

const turnTimers = new Map<string, TurnTimer>();
const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>(); // key: `${tableId}:${seat}`

function clearTurnTimer(tableId: string): void {
  const t = turnTimers.get(tableId);
  if (t) {
    clearTimeout(t.handle);
    turnTimers.delete(tableId);
  }
}

/** Performs the move for a bot, or for a human whose turn timed out. */
function autoAct(table: Table, turn: PlayerIndex, actor: PlayerIndex, isBot: boolean): void {
  const g = table.game!;
  if (g.phase === 'BIDDING') {
    // AFK human fallback: pass in an auction, or the minimum commitment
    // in Koz Maça taahhütlü mode (where passing isn't allowed, §8 Mod B).
    const fallback: Bid =
      g.config.biddingStyle === 'commitment'
        ? { player: turn, type: 'bid', value: g.config.minimumBid }
        : { player: turn, type: 'pas' };
    if (!isBot) return g.submitBid(turn, fallback);
    try {
      g.submitBid(turn, decideBotBid(g, turn));
    } catch (err) {
      console.error('bot bid failed', err);
      g.submitBid(turn, fallback);
    }
  } else if (g.phase === 'CHOOSING_TRUMP') {
    g.chooseTrump(turn, decideBotTrumpSuit(g, turn));
  } else if (g.phase === 'EXCHANGE') {
    g.exchangeCards(turn, decideBotExchange(g, turn));
  } else if (g.phase === 'PLAYING') {
    const lowest = () => g.getLegalPlays(turn).sort((a, b) => a.rank - b.rank)[0];
    if (!isBot) return g.playCard(actor, lowest());
    try {
      g.playCard(actor, decideBotPlay(g, turn));
    } catch (err) {
      console.error('bot play failed', err);
      g.playCard(actor, lowest());
    }
  }
}

/**
 * Arms the timer for the current game situation. Safe to call after every
 * change: while the situation is the same (chat message, spectator joining,
 * reconnect...) the running timer is left alone, so it cannot be reset.
 */
function scheduleNextActionTimer(table: Table): void {
  const game = table.game;
  // With no human connected the game pauses; it resumes on the next reconnect.
  if (!game || !table.hasConnectedHuman()) return clearTurnTimer(table.id);
  const phase = game.phase;
  if (phase === 'WAITING_FOR_PLAYERS' || phase === 'MATCH_COMPLETE') return clearTurnTimer(table.id);

  const turn = game.whoseTurn();
  const actor = game.actor() ?? turn;
  if (phase !== 'HAND_COMPLETE' && (turn === null || actor === null)) return clearTurnTimer(table.id);
  const isBot = actor !== null && !!table.seats[actor]?.isBot;

  const state = game.getPublicState(null);
  const key = [phase, state.handNumber, turn, actor, state.bids.length, state.currentTrick.length, state.playedCards.length, isBot].join('|');
  if (turnTimers.get(table.id)?.key === key) return;
  clearTurnTimer(table.id);

  let ms: number;
  if (phase === 'HAND_COMPLETE') {
    // Nobody's "turn" here - auto-advance so an AFK table never gets stuck.
    ms = HAND_COMPLETE_AUTO_ADVANCE_MS;
  } else if (isBot) {
    ms = game.config.botTakeoverSeconds * 1000;
    if (phase === 'PLAYING' && state.currentTrick.length === 0 && state.playedCards.length > 0) ms += TRICK_PAUSE_MS;
  } else {
    ms = phase === 'BIDDING' ? BID_TIMEOUT_MS : phase === 'PLAYING' ? PLAY_TIMEOUT_MS : TRUMP_OR_EXCHANGE_TIMEOUT_MS;
  }

  const handle = setTimeout(() => {
    turnTimers.delete(table.id);
    try {
      if (game.phase === 'HAND_COMPLETE') game.startHand();
      else autoAct(table, turn!, actor!, isBot);
    } catch (err) {
      console.error(`auto action failed on table ${table.id}`, err);
    }
    broadcast(table);
  }, ms);
  const deadline = !isBot && phase !== 'HAND_COMPLETE' ? Date.now() + ms : null;
  turnTimers.set(table.id, { key, handle, deadline });
}

/** Simplified game: only these three modes can be created. */
const ALLOWED_VARIANTS: VariantId[] = ['NORMAL_BID', 'TEAM_OPEN_BID', 'SPADES'];

function clearReconnectTimer(tableId: string, seat: PlayerIndex): void {
  const key = `${tableId}:${seat}`;
  const t = reconnectTimers.get(key);
  if (t) {
    clearTimeout(t);
    reconnectTimers.delete(key);
  }
}

function scheduleBotTakeover(table: Table, seat: PlayerIndex): void {
  const key = `${table.id}:${seat}`;
  clearReconnectTimer(table.id, seat);
  // Before the game starts there is nothing to take over; the seat stays reserved.
  if (!table.game) return;
  const ms = table.game.config.reconnectSeconds * 1000 || DEFAULT_RECONNECT_MS;
  const timer = setTimeout(() => {
    reconnectTimers.delete(key);
    const seatInfo = table.seats[seat];
    if (!seatInfo || seatInfo.connected || seatInfo.isBot) return;
    seatInfo.isBot = true;
    broadcast(table);
  }, ms);
  reconnectTimers.set(key, timer);
}

function tableView(table: Table, forPlayerId: string) {
  const mySeat = table.findSeatByPlayerId(forPlayerId);
  const spectator = mySeat === null ? table.findSpectatorByPlayerId(forPlayerId) : undefined;
  const isSpectator = mySeat === null && !!spectator;
  const deadline = turnTimers.get(table.id)?.deadline;

  return {
    tableId: table.id,
    tableName: table.name,
    hostPlayerId: table.hostPlayerId,
    rules: table.rules,
    seats: table.seats.map((s) =>
      s ? { name: s.name, connected: s.connected, isBot: s.isBot } : null
    ),
    spectatorCount: table.spectators.filter((s) => s.connected).length,
    mySeat,
    isSpectator,
    game: table.game
      ? mySeat !== null
        ? table.game.getPublicState(mySeat)
        : isSpectator
          ? table.game.getPublicState(null)
          : null
      : null,
    // Remaining time rather than a timestamp: phone clocks can be off.
    turnRemainingMs: deadline ? Math.max(0, deadline - Date.now()) : null,
    chat: table.chatHistory.slice(-50),
  };
}

function broadcast(table: Table): void {
  // Arm the timer first so the view below carries the up-to-date deadline.
  scheduleNextActionTimer(table);
  for (const person of [...table.seats, ...table.spectators]) {
    if (!person || !person.connected || !person.socketId) continue;
    io.sockets.sockets.get(person.socketId)?.emit('table:update', tableView(table, person.playerId));
  }
}

function destroyTable(table: Table): void {
  clearTurnTimer(table.id);
  for (const seat of [0, 1, 2, 3] as PlayerIndex[]) clearReconnectTimer(table.id, seat);
  removeTable(table.id);
}

/** Removes `socket` from a table: frees the seat before the game, hands it to a bot after. */
function leaveTable(socket: Socket, table: Table): void {
  const seatIdx = table.findSeatBySocketId(socket.id);
  if (seatIdx !== null) {
    clearReconnectTimer(table.id, seatIdx);
    if (!table.game) table.freeSeat(seatIdx);
    else table.abandonSeat(seatIdx); // explicit leave - a bot takes over immediately
  } else {
    table.removeSpectator(socket.id);
  }
  socket.leave(table.id);
  if (table.isEmpty()) destroyTable(table);
  else broadcast(table);
}

/** A socket plays at one table at a time; drop any previous one. */
function leaveOtherTables(socket: Socket, keep?: Table): void {
  const previous = findTableBySocket(socket.id);
  if (previous && previous !== keep) leaveTable(socket, previous);
}

function fail(socket: Socket, err: unknown): void {
  if (err instanceof BatakError) {
    socket.emit('table:error', { code: err.code, message: err.message });
  } else {
    socket.emit('table:error', { code: 'UNKNOWN', message: (err as Error).message });
  }
}

type Payload = Record<string, unknown>;
type Ack = (res: unknown) => void;

/**
 * Registers a handler that can never take the server down: clients may send
 * no payload, the wrong type, or ids of tables that no longer exist.
 */
function on(socket: Socket, event: string, handler: (payload: Payload, ack: Ack) => void): void {
  socket.on(event, (...args: unknown[]) => {
    const last = args[args.length - 1];
    const ack: Ack = typeof last === 'function' ? (last as Ack) : () => {};
    const first = args[0];
    const payload = (first && typeof first === 'object' ? first : {}) as Payload;
    try {
      handler(payload, ack);
    } catch (err) {
      ack({ error: (err as Error).message });
      fail(socket, err);
    }
  });
}

function text(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function requireTable(payload: Payload): Table {
  const table = getTable(text(payload.tableId, 12));
  if (!table) throw new Error('Masa bulunamadı');
  return table;
}

function requireSeat(socket: Socket, payload: Payload) {
  const table = requireTable(payload);
  const seat = table.findSeatBySocketId(socket.id);
  if (seat === null) throw new Error('Bu masada oturmuyorsun');
  const game = table.game;
  if (!game) throw new Error('Oyun henüz başlamadı');
  return { table, seat, game };
}

function requireHost(socket: Socket, payload: Payload): Table {
  const table = requireTable(payload);
  const seat = table.findSeatBySocketId(socket.id);
  if (seat === null || table.seats[seat]!.playerId !== table.hostPlayerId) {
    throw new Error('Bunu yalnızca masayı kuran yapabilir');
  }
  return table;
}

io.on('connection', (socket: Socket) => {
  let lastChatAt = 0;

  on(socket, 'lobby:list', (_payload, ack) => {
    ack({ tables: listOpenTables() });
  });

  on(socket, 'table:create', (payload, ack) => {
    const playerId = text(payload.playerId, 64);
    if (!playerId) throw new Error('playerId gerekli');
    if (tableCount() >= MAX_TABLES) throw new Error('Sunucu dolu, biraz sonra tekrar dene');
    leaveOtherTables(socket);

    const variantId = payload.variantId as VariantId;
    const table = createTable(text(payload.tableName, 24), {
      ...(payload as Record<string, never>),
      variantId: ALLOWED_VARIANTS.includes(variantId) ? variantId : 'NORMAL_BID',
    });
    const res = table.join(playerId, text(payload.name, 20) || 'Oyuncu', socket.id);
    socket.join(table.id);
    ack({ tableId: table.id, reconnectToken: res.reconnectToken });
    broadcast(table);
  });

  on(socket, 'table:join', (payload, ack) => {
    const playerId = text(payload.playerId, 64);
    if (!playerId) throw new Error('playerId gerekli');
    const table = getTable(text(payload.tableId, 12));
    if (!table) {
      ack({ error: 'Masa bulunamadı', code: 'TABLE_NOT_FOUND' });
      return;
    }
    leaveOtherTables(socket, table);
    const token = text(payload.reconnectToken, 64) || undefined;
    const res = table.join(playerId, text(payload.name, 20) || 'Oyuncu', socket.id, token);
    if (res.seat !== null) clearReconnectTimer(table.id, res.seat);
    socket.join(table.id);
    ack({ tableId: table.id, reconnectToken: res.reconnectToken, isSpectator: res.isSpectator });
    broadcast(table);
  });

  on(socket, 'table:addBot', (payload) => {
    const table = requireHost(socket, payload);
    table.addBot();
    broadcast(table);
  });

  on(socket, 'game:start', (payload) => {
    const table = requireHost(socket, payload);
    table.startGame();
    broadcast(table);
  });

  on(socket, 'hand:next', (payload) => {
    const { table, game } = requireSeat(socket, payload);
    // Late/double taps, or the auto-advance having won the race: nothing to do.
    if (game.phase !== 'HAND_COMPLETE') return;
    game.startHand();
    broadcast(table);
  });

  on(socket, 'bid:submit', (payload) => {
    const { table, seat, game } = requireSeat(socket, payload);
    game.submitBid(seat, { ...(payload.bid as Bid), player: seat });
    broadcast(table);
  });

  on(socket, 'trump:select', (payload) => {
    const { table, seat, game } = requireSeat(socket, payload);
    if (!['S', 'H', 'D', 'C'].includes(payload.suit as string)) throw new Error('Geçersiz koz');
    game.chooseTrump(seat, payload.suit as Suit);
    broadcast(table);
  });

  on(socket, 'exchange:submit', (payload) => {
    const { table, seat, game } = requireSeat(socket, payload);
    game.exchangeCards(seat, payload.discards as never);
    broadcast(table);
  });

  on(socket, 'card:play', (payload) => {
    const { table, seat, game } = requireSeat(socket, payload);
    game.playCard(seat, payload.card as never);
    broadcast(table);
  });

  on(socket, 'chat:send', (payload) => {
    const table = requireTable(payload);
    const seatIdx = table.findSeatBySocketId(socket.id);
    const seat = seatIdx !== null ? table.seats[seatIdx] : null;
    const name = seat?.name ?? table.findSpectatorBySocketId(socket.id)?.name;
    if (!name) throw new Error('Bu masada değilsin');

    const message = text(payload.text, 300);
    if (!message || Date.now() - lastChatAt < 500) return;
    lastChatAt = Date.now();
    table.chatHistory.push({ name, text: message, ts: lastChatAt });
    if (table.chatHistory.length > 200) table.chatHistory.splice(0, table.chatHistory.length - 200);
    broadcast(table);
  });

  on(socket, 'table:leave', (payload, ack) => {
    const table = getTable(text(payload.tableId, 12));
    if (table) leaveTable(socket, table);
    ack({ ok: true });
  });

  socket.on('disconnect', () => {
    const table = findTableBySocket(socket.id);
    if (!table) return;
    const seat = table.disconnectSocket(socket.id);
    if (seat !== null) scheduleBotTakeover(table, seat);
    broadcast(table);
  });
});

setInterval(() => {
  const now = Date.now();
  for (const table of allTables()) {
    if (table.hasConnectedHuman()) table.lastHumanAt = now;
    else if (now - table.lastHumanAt > IDLE_TABLE_TTL_MS) destroyTable(table);
  }
}, SWEEP_INTERVAL_MS).unref();

const PORT = Number(process.env.PORT ?? 3000);
httpServer.listen(PORT, () => {
  console.log(`Batak server listening on :${PORT}`);
});
