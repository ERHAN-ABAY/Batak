/* Vanilla-JS client for the Batak engine/server. No build step. */

const socket = io();

function getPlayerId() {
  let id = localStorage.getItem('batak.playerId');
  if (!id) {
    id = 'p_' + Math.random().toString(36).slice(2, 10);
    localStorage.setItem('batak.playerId', id);
  }
  return id;
}
const playerId = getPlayerId();

let currentTableId = localStorage.getItem('batak.tableId') || null;
let reconnectToken = localStorage.getItem('batak.reconnectToken') || null;
let latestState = null;
let lastTrickSignature = null;
// A completed trick stays visible on the felt (and the hand stays locked) for
// this long before the next trick's cards are shown - otherwise a fast bot
// can clear the 4 finished cards almost instantly, which is confusing.
const TRICK_FREEZE_MS = 1000;
let trickFreezeUntil = 0;
let trickFreezeTimer = null;
let frozenTrickSignature = null;
let lastChatSig = '';
let unreadChat = 0;
// One game action at a time: a double tap must not send two moves.
let actionPending = false;
let actionPendingTimer = null;
// Touch screens: the first tap lifts a card, the second one plays it.
const IS_TOUCH = window.matchMedia('(hover: none)').matches;
const PHONE = window.matchMedia('(max-width: 640px)');
PHONE.addEventListener('change', () => latestState?.game && renderGame(latestState));
let armedCard = null;

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

function showToast(message) {
  const t = $('#toast');
  t.textContent = message;
  t.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add('hidden'), 3500);
}

function showScreen(name) {
  document.body.classList.toggle('in-game', name === 'game');
  for (const id of ['lobby', 'waiting', 'game']) {
    $('#' + id).classList.toggle('hidden', id !== name);
  }
}

function vibrate(pattern) {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    /* not supported */
  }
}

function releaseAction() {
  actionPending = false;
  clearTimeout(actionPendingTimer);
}

/** Sends a game action. Refuses while offline so stale moves are not replayed after a reconnect. */
function act(event, data = {}) {
  if (actionPending) return false;
  if (!socket.connected) {
    showToast('Bağlantı yok, yeniden bağlanılıyor...');
    socket.connect();
    return false;
  }
  actionPending = true;
  actionPendingTimer = setTimeout(releaseAction, 1500);
  socket.emit(event, { tableId: currentTableId, ...data });
  return true;
}

function tapCard(card) {
  const key = `${card.rank}${card.suit}`;
  if (IS_TOUCH && armedCard !== key) {
    armedCard = key;
    vibrate(10);
    renderGame(latestState);
    return;
  }
  if (!act('card:play', { card })) return;
  armedCard = null;
  vibrate(20);
  sounds.cardPlay();
}

// ---------- Sound (synthesized, no external audio files needed) ----------
let soundOn = localStorage.getItem('batak.sound') !== 'off';
let audioCtx = null;
function ensureAudio() {
  if (!audioCtx) {
    try {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    } catch {
      audioCtx = null;
    }
  }
  return audioCtx;
}
function beep(freq, durationMs, type = 'sine', gainValue = 0.08) {
  if (!soundOn) return;
  const ctx = ensureAudio();
  if (!ctx) return;
  if (ctx.state === 'suspended') ctx.resume();
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  gain.gain.value = gainValue;
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start();
  gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + durationMs / 1000);
  osc.stop(ctx.currentTime + durationMs / 1000);
}
const sounds = {
  cardPlay: () => beep(520, 90, 'triangle'),
  bid: () => beep(660, 100, 'square', 0.05),
  trickWon: () => { beep(440, 90); setTimeout(() => beep(660, 140), 90); },
  yourTurn: () => beep(880, 120, 'sine', 0.06),
  batak: () => { beep(220, 160, 'sawtooth'); setTimeout(() => beep(160, 220, 'sawtooth'), 140); },
  win: () => { [523, 659, 784, 1046].forEach((f, i) => setTimeout(() => beep(f, 180), i * 120)); },
};
function updateSoundBtn() {
  $('#soundToggleBtn').textContent = soundOn ? '🔊' : '🔇';
}
$('#soundToggleBtn').addEventListener('click', () => {
  soundOn = !soundOn;
  localStorage.setItem('batak.sound', soundOn ? 'on' : 'off');
  updateSoundBtn();
  if (soundOn) ensureAudio();
});
updateSoundBtn();

// ---------- Card rendering ----------
const SUIT_SYMBOL = { S: '♠', H: '♥', D: '♦', C: '♣' };
const RED_SUITS = new Set(['H', 'D']);
function rankLabel(rank) {
  if (rank === 14) return 'A';
  if (rank === 13) return 'K';
  if (rank === 12) return 'Q';
  if (rank === 11) return 'J';
  return String(rank);
}
// Suits are drawn as SVG: phone fonts render ♠♥♦♣ unevenly (sometimes as emoji).
const SUIT_PATH = {
  S: 'M50 4C40 24 6 40 6 63c0 14 10 22 22 22 7 0 13-3 18-8-1 9-5 15-12 19h32c-7-4-11-10-12-19 5 5 11 8 18 8 12 0 22-8 22-22C94 40 60 24 50 4Z',
  H: 'M50 94C20 70 4 52 4 31 4 17 15 7 28 7c10 0 18 6 22 15 4-9 12-15 22-15 13 0 24 10 24 24 0 21-16 39-46 63Z',
  D: 'M50 3C62 21 75 36 89 50 75 64 62 79 50 97 38 79 25 64 11 50 25 36 38 21 50 3Z',
  C: 'M50 5a21 21 0 0 1 17 33 21 21 0 1 1-12 37c1 10 5 17 12 21H33c7-4 11-11 12-21a21 21 0 1 1-12-37A21 21 0 0 1 50 5Z',
};
const suitSvg = (suit, cls) => `<svg class="${cls}" viewBox="0 0 100 100" aria-hidden="true"><path fill="currentColor" d="${SUIT_PATH[suit]}"/></svg>`;

/** Court figure for J, Q and K. */
function courtSvg(rank, suit) {
  const ink = '#2b1b10';
  const red = '#c4272e';
  const blue = '#27508f';
  const gold = '#f1b92b';
  const robe = RED_SUITS.has(suit) ? red : blue;
  const trim = RED_SUITS.has(suit) ? blue : red;
  const hat = {
    13: `<path d="M17 27V8l8 9 5-12 5 12 5-12 5 12 8-9v19Z" fill="${gold}"/><path d="M17 23h36" fill="none"/>`,
    12: `<path d="M17 56C10 30 18 12 35 12s25 18 18 44l-8-4V30H25v22Z" fill="#a8641f"/><path d="M22 20l3-11 5 7 5-10 5 10 5-7 3 11Z" fill="${gold}"/>`,
    11: `<path d="M18 27c0-13 8-18 18-18s17 6 17 18Z" fill="${trim}"/><path d="M46 14C52 3 60 4 62 3c-1 9-5 15-12 17Z" fill="${gold}"/><path d="M19 25c-3 8-3 16 1 21l5-5V27ZM51 25c3 8 3 16-1 21l-5-5V27Z" fill="#a8641f"/>`,
  }[rank];
  const beard =
    rank === 13
      ? `<path d="M24 39c0 17 6 24 11 24s11-7 11-24c-3 6-7 4-11 4s-8 2-11-4Z" fill="#e9e4da"/>`
      : '';
  return `<svg class="court" viewBox="0 0 70 100" aria-hidden="true">
    <g stroke="${ink}" stroke-width="1.4" stroke-linejoin="round">
      <rect x="2" y="2" width="66" height="96" rx="4" fill="#fdf3d3"/>
      <path d="M7 98c0-27 10-42 28-42s28 15 28 42Z" fill="${robe}"/>
      <path d="M23 59l12 39 12-39-12 8Z" fill="${gold}"/>
      <path d="M13 72l14 26M57 72L43 98" fill="none" stroke="${gold}" stroke-width="4"/>
      ${rank === 12 ? hat : ''}
      <path d="M24 26h22v17c0 9-5 14-11 14s-11-5-11-14Z" fill="#f6cfa6"/>
      ${rank === 12 ? '' : hat}
      ${beard}
      <path d="M28 35h5M37 35h5M35 37v7h-2M31 49q4 3 8 0" fill="none"/>
    </g>
    <path transform="translate(29 76) scale(.12)" fill="${trim}" stroke="#fff" stroke-width="7" d="${SUIT_PATH[suit]}"/>
  </svg>`;
}

function cardEl(card, { mini = false, disabled = false, selected = false, onClick = null } = {}) {
  const c = el(
    'div',
    'playing-card' +
      (RED_SUITS.has(card.suit) ? ' red' : '') +
      (mini ? ' mini' : '') +
      (card.rank >= 11 && card.rank <= 13 ? ' face' : '') +
      (card.rank === 14 ? ' ace' : '') +
      (disabled ? ' disabled' : '') +
      (onClick && !disabled ? ' playable' : '') +
      (selected ? ' selected' : '')
  );
  c.setAttribute('aria-label', `${rankLabel(card.rank)}${SUIT_SYMBOL[card.suit]}`);
  // Only fixed strings and numbers go into this markup.
  c.innerHTML =
    `<span class="rank">${rankLabel(card.rank)}</span>` +
    suitSvg(card.suit, 'small-suit') +
    (card.rank >= 11 && card.rank <= 13 ? courtSvg(card.rank, card.suit) : suitSvg(card.suit, 'big-suit'));
  if (onClick && !disabled) c.addEventListener('click', onClick);
  return c;
}
function cardBackEl() {
  return el('div', 'card-back');
}

// ---------- Legal-play check (mirrors engine's trick.ts: follow-suit, must-beat, trump-breaking) ----------
function bestCardInTrick(trick, trumpSuit) {
  const ledSuit = trick[0].card.suit;
  const trumpsPlayed = trumpSuit ? trick.filter((tc) => tc.card.suit === trumpSuit) : [];
  const pool = trumpsPlayed.length > 0 ? trumpsPlayed : trick.filter((tc) => tc.card.suit === ledSuit);
  return pool.reduce((best, tc) => (tc.card.rank > best.card.rank ? tc : best), pool[0]);
}
function legalPlays(hand, trick, trumpSuit, trumpBroken) {
  if (trick.length === 0) {
    if (!trumpSuit) return hand;
    if (trumpBroken || hand.every((c) => c.suit === trumpSuit)) return hand;
    const nonTrump = hand.filter((c) => c.suit !== trumpSuit);
    return nonTrump.length > 0 ? nonTrump : hand;
  }
  const ledSuit = trick[0].card.suit;
  const cardsOfLedSuit = hand.filter((c) => c.suit === ledSuit);
  const trumpCards = trumpSuit ? hand.filter((c) => c.suit === trumpSuit) : [];
  const eligible = cardsOfLedSuit.length > 0 ? cardsOfLedSuit : trumpCards.length > 0 ? trumpCards : hand;
  const currentBest = bestCardInTrick(trick, trumpSuit).card;
  const beating = eligible.filter((c) => c.suit === currentBest.suit && c.rank > currentBest.rank);
  return beating.length > 0 ? beating : eligible;
}

// ---------- Team helpers ----------
function teamOf(seat) {
  return seat % 2;
}
function teamClass(seat) {
  return teamOf(seat) === 0 ? 'teamA' : 'teamB';
}

// ---------- Variant metadata ----------
const VARIANT_LABELS = {
  NORMAL_BID: 'Tekli İhale',
  OPEN_BID: 'Açık İhale',
  TEAM_BID: 'Eşli İhaleli Batak',
  TEAM_OPEN_BID: 'Eşli Açık İhale',
  SPADES: 'Koz Maça',
  TEAM_SPADES: 'Eşli Koz Maça',
  BURIED_BID: 'Gömmeli Batak',
};
const VARIANT_HINTS = {
  NORMAL_BID: 'Bireysel ihale, minimum 5. İhaleyi alan koz seçer ve o el sayısını almalıdır.',
  OPEN_BID: 'Bireysel ihale, minimum 5. İhaleyi alan koz seçtiği anda karşısındaki oyuncunun eli herkese açık gösterilir.',
  TEAM_BID: 'Karşılıklı oturan 2 oyuncu bir takımdır (0-2 ve 1-3). Minimum ihale 8; alınan eller takım toplamına yazılır.',
  TEAM_OPEN_BID: 'Eşli İhale + koz seçildiği anda ihaleyi alan oyuncunun ortağının eli herkese açık gösterilir.',
  SPADES: 'Koz her zaman ♠. "Taahhütlü" açıksa her oyuncu kendi el sayısını söyler; kapalıysa ihalesiz oynanır.',
  TEAM_SPADES: 'Eşli + koz her zaman ♠. Takım hedefi bireysel taahhütlerin toplamı ya da doğrudan takım taahhüdü olabilir.',
  BURIED_BID: 'İhaleyi alan oyuncu kenara ayrılan kartları alır ve elinden aynı sayıda kart gömer.',
};
const isTeamVariant = (id) => id === 'TEAM_BID' || id === 'TEAM_OPEN_BID' || id === 'TEAM_SPADES';
const isSpadesVariant = (id) => id === 'SPADES' || id === 'TEAM_SPADES';

function ruleBadges(ruleSet) {
  const frag = document.createDocumentFragment();
  frag.appendChild(el('span', 'badge', VARIANT_LABELS[ruleSet.variantId] || ruleSet.variantId));
  if (ruleSet.isOpenBidding) frag.appendChild(el('span', 'badge', 'Açık El'));
  if (ruleSet.biddingStyle === 'commitment') frag.appendChild(el('span', 'badge', 'Taahhütlü'));
  if (ruleSet.biddingStyle === 'none') frag.appendChild(el('span', 'badge', 'İhalesiz'));
  if (ruleSet.teamBidMode === 'directTeam' && ruleSet.isTeamGame) frag.appendChild(el('span', 'badge', 'Takım Taahhüdü'));
  return frag;
}

// ---------- Variant selector / dynamic form fields ----------
const variantSelect = $('#variantSelect');
const spadesBiddingToggle = $('#spadesBiddingToggle');
const teamBidModeToggle = $('#teamBidModeToggle');
const buriedCountField = $('#buriedCountField');

function refreshCreateFormVisibility() {
  const variantId = variantSelect.value;
  $('#variantHint').textContent = VARIANT_HINTS[variantId] || '';
  spadesBiddingToggle.classList.toggle('hidden', !isSpadesVariant(variantId));
  teamBidModeToggle.classList.toggle('hidden', variantId !== 'TEAM_SPADES');
  buriedCountField.classList.toggle('hidden', variantId !== 'BURIED_BID');
}
variantSelect.addEventListener('change', refreshCreateFormVisibility);
refreshCreateFormVisibility();

// ---------- Lobby ----------
$('#nameInput').value = localStorage.getItem('batak.name') || '';
$('#nameInput').addEventListener('input', () => localStorage.setItem('batak.name', $('#nameInput').value.trim()));

function refreshLobby() {
  if (!socket.connected) return;
  socket.emit('lobby:list', {}, (res) => {
    const ul = $('#openTables');
    ul.innerHTML = '';
    if (!res.tables.length) {
      ul.appendChild(el('li', 'empty', 'Açık masa yok. Yeni bir tane kurabilirsin.'));
      return;
    }
    for (const t of res.tables) {
      const li = el('li');
      const top = el('div');
      top.textContent = `${t.name} [${t.id}] - ${t.seatedCount}/4`;
      li.appendChild(top);
      const badgeRow = el('div', 'badges');
      badgeRow.appendChild(el('span', 'badge', VARIANT_LABELS[t.variantId] || t.variantId));
      li.appendChild(badgeRow);
      const btn = el('button', null, 'Katıl');
      btn.addEventListener('click', () => joinTable(t.id));
      li.appendChild(btn);
      ul.appendChild(li);
    }
  });
}

function currentName() {
  const v = $('#nameInput').value.trim();
  return v || 'Oyuncu';
}

function persistJoin(tableId, token) {
  currentTableId = tableId;
  reconnectToken = token;
  localStorage.setItem('batak.tableId', tableId);
  if (token) localStorage.setItem('batak.reconnectToken', token);
}

/** Drops every trace of the current table and returns to the lobby. */
function resetTable() {
  currentTableId = null;
  reconnectToken = null;
  latestState = null;
  lastTrickSignature = null;
  frozenTrickSignature = null;
  trickFreezeUntil = 0;
  clearTimeout(trickFreezeTimer);
  armedCard = null;
  exchangeSelection = [];
  lastChatSig = '';
  unreadChat = 0;
  updateChatBadge();
  releaseAction();
  closeDrawer();
  $('#confirm').classList.add('hidden');
  $('#chatLog').innerHTML = '';
  localStorage.removeItem('batak.tableId');
  localStorage.removeItem('batak.reconnectToken');
  showScreen('lobby');
  refreshLobby();
}

function leaveTable() {
  if (!currentTableId) return;
  socket.emit('table:leave', { tableId: currentTableId });
  resetTable();
}

// An in-page dialog: window.confirm() does nothing inside the Android WebView.
function askLeave() {
  const running = latestState?.game && latestState.game.phase !== 'MATCH_COMPLETE' && !latestState.isSpectator;
  if (!running) return leaveTable();
  $('#confirm').classList.remove('hidden');
}
$('#confirmYes').addEventListener('click', leaveTable);
$('#confirmNo').addEventListener('click', () => $('#confirm').classList.add('hidden'));
$('#leaveWaitingBtn').addEventListener('click', leaveTable);
$('#leaveGameBtn').addEventListener('click', askLeave);

// ---------- Phone drawer (score table / chat) ----------
function drawerOpen() {
  return $('.game-side').classList.contains('open');
}
function closeDrawer() {
  $('.game-side').classList.remove('open');
}
function openDrawer(which) {
  const side = $('.game-side');
  if (drawerOpen() && side.dataset.show === which) return closeDrawer();
  side.dataset.show = which;
  side.classList.add('open');
  $(which === 'chat' ? '#chat-panel' : '#score-history-panel').open = true;
  if (which === 'chat') {
    unreadChat = 0;
    updateChatBadge();
    $('#chatLog').scrollTop = $('#chatLog').scrollHeight;
  }
}
function updateChatBadge() {
  $('#chatToggleBtn').dataset.unread = unreadChat ? String(Math.min(unreadChat, 9)) : '';
}
$('#scoreToggleBtn').addEventListener('click', () => openDrawer('score'));
$('#chatToggleBtn').addEventListener('click', () => openDrawer('chat'));
$('#drawerCloseBtn').addEventListener('click', closeDrawer);

/** Android back button (called by the app shell). Returns 'exit' when there is nothing left to close. */
window.batakBack = () => {
  if (!$('#confirm').classList.contains('hidden')) $('#confirm').classList.add('hidden');
  else if (drawerOpen()) closeDrawer();
  else if (currentTableId) askLeave();
  else return 'exit';
  return 'handled';
};

function joinTable(tableId) {
  socket.emit('table:join', { playerId, name: currentName(), tableId, reconnectToken }, (res) => {
    if (res.error) return showToast(res.error);
    persistJoin(res.tableId, res.reconnectToken);
    if (res.isSpectator) showToast('Masa dolu - seyirci olarak katıldın.');
  });
}

function createTable({ withBots = false } = {}) {
  if (!socket.connected) return showToast('Sunucuya bağlanılıyor, birazdan tekrar dene');
  if (actionPending) return;
  actionPending = true;
  actionPendingTimer = setTimeout(releaseAction, 1500);
  const tableName = $('#tableNameInput').value.trim();
  const numOrUndef = (v) => (v === '' || v === null ? undefined : Number(v));
  socket.emit(
    'table:create',
    {
      playerId,
      name: currentName(),
      tableName,
      variantId: variantSelect.value,
      allowSpectators: $('#modeSpectators').checked,
      spadesBiddingEnabled: $('#modeSpadesBidding').checked,
      teamBidMode: $('#modeDirectTeamBid').checked ? 'directTeam' : 'individualSum',
      minimumBid: numOrUndef($('#ruleMinBid').value),
      maximumBid: numOrUndef($('#ruleMaxBid').value),
      buriedCardCount: Number($('#ruleBuriedCount').value) || undefined,
      scoreMode: $('#ruleScoreMode').value || undefined,
      allPassAction: $('#ruleAllPassAction').value,
      gameEndMode: $('#ruleGameEndMode').value,
      targetScore: Number($('#ruleTargetScore').value) || undefined,
      maxRounds: Number($('#ruleMaxRounds').value) || undefined,
    },
    (res) => {
      if (res.error) return showToast(res.error);
      persistJoin(res.tableId, res.reconnectToken);
      if (!withBots) return;
      for (let i = 0; i < 3; i++) socket.emit('table:addBot', { tableId: res.tableId });
      socket.emit('game:start', { tableId: res.tableId });
    }
  );
}
$('#createTableBtn').addEventListener('click', () => createTable());
$('#quickPlayBtn').addEventListener('click', () => createTable({ withBots: true }));

$('#joinTableBtn').addEventListener('click', () => {
  const code = $('#joinCodeInput').value.trim().toUpperCase();
  if (!code) return showToast('Masa kodu girin');
  joinTable(code);
});

$('#refreshLobbyBtn').addEventListener('click', refreshLobby);

$('#startGameBtn').addEventListener('click', () => act('game:start'));
$('#addBotBtn').addEventListener('click', () => act('table:addBot'));

// ---------- Rendering the waiting room ----------
function renderWaiting(state) {
  showScreen('waiting');
  $('#waitTableId').textContent = state.tableId;
  $('#waitModeBadges').innerHTML = '';
  const badges = $('#waitModeBadges');
  badges.appendChild(el('span', 'badge', VARIANT_LABELS[state.rules.variantId] || state.rules.variantId));
  if (isSpadesVariant(state.rules.variantId) && state.rules.spadesBiddingEnabled === false) {
    badges.appendChild(el('span', 'badge', 'İhalesiz'));
  }
  if (state.rules.variantId === 'TEAM_SPADES' && state.rules.teamBidMode === 'directTeam') {
    badges.appendChild(el('span', 'badge', 'Takım Taahhüdü'));
  }

  const ul = $('#seatList');
  ul.innerHTML = '';
  const isTeam = isTeamVariant(state.rules.variantId);
  state.seats.forEach((seat, i) => {
    const li = el('li');
    if (isTeam) li.classList.add(teamClass(i));
    if (!seat) {
      li.className += ' empty';
      li.textContent = `Koltuk ${i + 1}: boş`;
    } else {
      if (!seat.connected) li.className += ' disconnected';
      if (seat.isBot) li.className += ' bot';
      li.appendChild(document.createTextNode(`Koltuk ${i + 1}: ${seat.name}`));
      if (!seat.connected) li.appendChild(el('span', 'seat-badge', 'koptu'));
      if (seat.isBot) li.appendChild(el('span', 'seat-badge bot', 'BOT'));
    }
    ul.appendChild(li);
  });

  const iAmHost = state.hostPlayerId === playerId;
  const full = state.seats.every((s) => s !== null);
  $('#startGameBtn').classList.toggle('hidden', !(iAmHost && full));
  $('#addBotBtn').classList.toggle('hidden', !(iAmHost && !full));

  const note = $('#spectatorNote');
  if (state.isSpectator) {
    note.textContent = `Seyircisin. Şu an ${state.spectatorCount} seyirci var.`;
    note.classList.remove('hidden');
  } else {
    note.classList.add('hidden');
  }
}

// ---------- Rendering the game screen ----------
function relPos(seatIndex, mySeat) {
  const base = mySeat === null ? 0 : mySeat;
  const diff = (seatIndex - base + 4) % 4;
  return ['bottom', 'right', 'top', 'left'][diff];
}

/** The trick target this seat is playing for right now, or null if it has none this hand. */
function targetFor(state, seat) {
  const contract = state.game.contract;
  if (!contract) return null;
  if (state.game.ruleSet.isTeamGame) {
    const t = contract.teamTargets[teamOf(seat)];
    return t === undefined ? null : t;
  }
  const t = contract.targets[seat];
  return t === undefined ? null : t;
}

function renderScoreboard(state) {
  $('#modeBadges').innerHTML = '';
  $('#modeBadges').appendChild(ruleBadges(state.game.ruleSet));
  if (state.isSpectator) $('#modeBadges').appendChild(el('span', 'badge', '👁 Seyirci'));

  const header = $('#scoreboard');
  header.innerHTML = '';
  const progressLabel =
    state.game.gameEndMode === 'targetScore'
      ? `El ${state.game.handNumber} · 🎯${state.game.targetScore}`
      : `El ${state.game.handNumber}/${state.game.maxRounds}`;
  header.appendChild(el('div', 'score-chip', progressLabel));

  if (state.game.ruleSet.isTeamGame) {
    // Eşli masalarda takım arkadaşları her zaman aynı skoru paylaşır - tek skor olarak göster.
    for (const team of [0, 1]) {
      const seats = [team, team + 2];
      const names = seats.map((i) => state.game.players[i].name || '(boş)').join(' & ');
      const myTeam = state.mySeat !== null && teamOf(state.mySeat) === team;
      const onTurn = state.game.turn !== null && teamOf(state.game.turn) === team;
      let cls = 'score-chip' + (myTeam ? ' me' : '') + (onTurn ? ' turn' : '') + ' ' + teamClass(seats[0]);
      const chip = el('div', cls);
      const label = el('span', 'name', `Takım ${team === 0 ? 'A' : 'B'}`);
      label.appendChild(el('span', 'team-members', `: ${names}`));
      chip.appendChild(label);
      chip.appendChild(el('span', 'pts', String(state.game.players[seats[0]].score)));
      header.appendChild(chip);
    }
  } else {
    for (let i = 0; i < 4; i++) {
      const p = state.game.players[i];
      const cls = 'score-chip' + (i === state.mySeat ? ' me' : '') + (state.game.turn === i ? ' turn' : '');
      const chip = el('div', cls);
      chip.appendChild(el('span', 'name', p.name || '(boş)'));
      chip.appendChild(el('span', 'pts', String(p.score)));
      header.appendChild(chip);
    }
  }
}

function renderTrumpBadge(state) {
  const badge = $('#trumpBadge');
  const contract = state.game.contract;
  if (!contract) {
    badge.classList.add('hidden');
    return;
  }
  badge.classList.remove('hidden');
  badge.innerHTML = '';
  if (!contract.trumpSuit) {
    badge.classList.add('pending');
    const declarerName = contract.declarer !== null ? state.game.players[contract.declarer]?.name ?? '' : '';
    badge.textContent = `Koz seçiliyor... (${declarerName})`;
    return;
  }

  badge.classList.remove('pending');
  badge.appendChild(document.createTextNode('Koz: '));
  badge.appendChild(
    el('span', 'suit' + (RED_SUITS.has(contract.trumpSuit) ? ' red' : ''), SUIT_SYMBOL[contract.trumpSuit])
  );

  if (contract.declarer !== null) {
    const declarerName = state.game.players[contract.declarer]?.name ?? '';
    const target = targetFor(state, contract.declarer);
    badge.appendChild(document.createTextNode(` — ${declarerName}: ${target} el`));
  } else if (state.game.ruleSet.biddingStyle === 'commitment') {
    badge.appendChild(document.createTextNode(' — herkes kendi elini oynuyor'));
  }
}

function renderSeats(state) {
  const positions = { bottom: $('#seat-bottom'), left: $('#seat-left'), top: $('#seat-top'), right: $('#seat-right') };
  for (const key of Object.keys(positions)) positions[key].innerHTML = '';

  for (let i = 0; i < 4; i++) {
    const pos = relPos(i, state.mySeat);
    const container = positions[pos];
    const p = state.game.players[i];

    let cls = 'seat-pos';
    if (state.game.turn === i) cls += ' turn';
    if (state.game.contract && state.game.contract.declarer === i) cls += ' declarer';
    const stillBidding = state.game.phase === 'BIDDING';
    if (stillBidding && (p.hasPassed || p.hasCommitted)) cls += ' passed';
    container.className = cls;

    const nameEl = el('div', 'seat-name', p.name || '(boş)');
    container.appendChild(nameEl);
    if (state.seats[i] && state.seats[i].isBot) container.appendChild(el('div', 'bot-tag', '🤖 bot'));

    if (state.game.phase === 'BIDDING') {
      const mine = state.game.bids.filter((b) => b.player === i);
      const last = mine[mine.length - 1];
      if (last) container.appendChild(el('div', 'bid-tag', last.type === 'pas' ? 'Pas' : String(last.value)));
    }

    // Tricks taken so far, with the target next to it for whoever has to make one.
    if (state.game.phase === 'PLAYING' || state.game.phase === 'HAND_COMPLETE') {
      const won = state.game.tricksWon;
      const target = state.game.contract ? targetFor(state, i) : null;
      let text = `Aldı: ${won[i]}`;
      let done = false;
      if (target !== null) {
        const team = state.game.ruleSet.isTeamGame;
        const sum = team ? won[i] + won[(i + 2) % 4] : won[i];
        text += team ? `\nTakım: ${sum} / ${target}` : ` / ${target}`;
        done = sum >= target;
      }
      container.appendChild(el('div', 'trick-count' + (done ? ' done' : ''), text));
    }

    if (i !== state.mySeat) {
      const mini = el('div', 'mini-hand');
      const count = Math.min(p.cardCount, 8);
      for (let k = 0; k < count; k++) mini.appendChild(cardBackEl());
      container.appendChild(mini);
      container.appendChild(el('div', 'card-count', `${p.cardCount} kart`));
    }
  }
}

function renderTrick(state, freezeTable) {
  const slots = document.querySelectorAll('.trick-slot');
  slots.forEach((s) => {
    s.innerHTML = '';
    s.classList.remove('winning');
  });
  // While frozen, keep showing the just-finished trick; once the freeze
  // window ends, the felt goes empty again until the next card is played -
  // it must not keep showing the old trick indefinitely.
  const trick = freezeTable ? state.game.lastCompletedTrick || [] : state.game.currentTrick;
  for (const tc of trick) {
    const pos = relPos(tc.player, state.mySeat);
    const slot = document.querySelector(`.trick-slot[data-pos="${pos}"]`);
    if (!slot) continue;
    slot.appendChild(el('div', 'slot-name', state.game.players[tc.player].name));
    slot.appendChild(cardEl(tc.card, { mini: true }));
  }
  if (freezeTable && trick.length === 4) {
    const w = bestCardInTrick(trick, state.game.contract ? state.game.contract.trumpSuit : null);
    const ws = document.querySelector(`.trick-slot[data-pos="${relPos(w.player, state.mySeat)}"]`);
    if (ws) ws.classList.add('winning');
  }

  // sound + highlight when a trick just completed
  const sig = state.game.lastCompletedTrick ? JSON.stringify(state.game.lastCompletedTrick) : null;
  if (sig && sig !== lastTrickSignature && state.game.currentTrick.length === 0) {
    sounds.trickWon();
  }
  lastTrickSignature = sig;

  const contract = state.game.contract;
  const ruleSet = state.game.ruleSet;
  let status = '';
  if (state.game.phase === 'BIDDING') {
    const verb = ruleSet.biddingStyle === 'commitment' ? 'kaç el alacağını söyle' : 'teklif ver';
    status =
      state.game.turn === state.mySeat
        ? `Sıra sende: ${verb}`
        : `Sıra: ${state.game.players[state.game.turn]?.name ?? ''}`;
    if (ruleSet.biddingStyle === 'auction' && state.game.highestBid) {
      const hb = state.game.highestBid;
      status += ` — en yüksek teklif: ${hb.value} (${state.game.players[hb.player]?.name ?? ''})`;
    }
  } else if (state.game.phase === 'EXCHANGE') {
    status = `${state.game.players[contract.declarer].name} gömülen kartları değerlendiriyor...`;
  } else if (state.game.phase === 'CHOOSING_TRUMP') {
    status = `${state.game.players[contract.declarer].name} koz seçiyor...`;
  } else if (state.game.phase === 'PLAYING') {
    let contractDesc;
    if (contract.declarer !== null) {
      const target = targetFor(state, contract.declarer);
      contractDesc = `${state.game.players[contract.declarer].name}: ${target} el${contract.trumpSuit ? ' (' + SUIT_SYMBOL[contract.trumpSuit] + ')' : ''}`;
    } else {
      contractDesc = `Koz: ${contract.trumpSuit ? SUIT_SYMBOL[contract.trumpSuit] : '-'}`;
    }
    status = `${contractDesc} — Sıra: ${state.game.players[state.game.turn]?.name ?? ''}`;
    if (state.game.actor !== null && state.game.actor !== state.game.turn) {
      status += ` (${state.game.players[state.game.actor]?.name ?? ''} oynatır)`;
    }
  } else if (state.game.phase === 'HAND_COMPLETE') {
    status = 'El tamamlandı.';
  } else if (state.game.phase === 'MATCH_COMPLETE') {
    const winner = state.game.matchWinner;
    const winnerLabel = ruleSet.isTeamGame
      ? `Takım ${teamOf(winner) === 0 ? 'A (0-2)' : 'B (1-3)'}`
      : state.game.players[winner].name;
    status = `Oyun bitti! Kazanan: ${winnerLabel}`;
  }
  $('#status-line').textContent = status;
}

function renderOpenHandPanel(state, freezeHand) {
  const panel = $('#open-hand-panel');
  // If the face-up hand is my own, it is already at the bottom of the screen.
  const info = state.game.openHand?.player === state.mySeat ? null : state.game.openHand;
  panel.classList.toggle('hidden', !info);
  if (!info) return;
  panel.innerHTML = '';
  const g = state.game;
  const iPlayIt = g.phase === 'PLAYING' && g.actor === state.mySeat && g.turn === info.player && !freezeHand;
  panel.appendChild(el('h3', null, `Açık El: ${g.players[info.player].name}`));
  const legal = iPlayIt ? legalPlays(info.cards, g.currentTrick, g.contract?.trumpSuit ?? null, g.trumpBroken) : [];
  const row = el('div', 'mini-row');
  for (const card of info.cards) {
    const ok = iPlayIt && legal.some((c) => c.suit === card.suit && c.rank === card.rank);
    row.appendChild(
      cardEl(card, {
        mini: !iPlayIt,
        disabled: iPlayIt && !ok,
        selected: iPlayIt && armedCard === `${card.rank}${card.suit}`,
        onClick: iPlayIt ? () => tapCard(card) : null,
      })
    );
  }
  panel.appendChild(row);
}

let exchangeSelection = [];
function renderExchangePanel(state) {
  const panel = $('#exchange-panel');
  const myTurn = state.game.phase === 'EXCHANGE' && state.game.contract?.declarer === state.mySeat;
  panel.classList.toggle('hidden', !myTurn);
  if (!myTurn) return;

  const need = state.game.ruleSet.buriedCardCount;
  panel.innerHTML = '';
  panel.appendChild(el('h3', null, `Göm: ${need} kart seç ve at`));
  panel.appendChild(el('p', 'hint', `Kenara ayrılan kartlar eline eklendi. Şimdi tam ${need} kart seçip gömmelisin.`));

  const row = el('div', 'mini-row');
  for (const card of state.game.hand) {
    const key = `${card.rank}${card.suit}`;
    const selected = exchangeSelection.includes(key);
    row.appendChild(
      cardEl(card, {
        selected,
        onClick: () => {
          if (selected) {
            exchangeSelection = exchangeSelection.filter((k) => k !== key);
          } else if (exchangeSelection.length < need) {
            exchangeSelection.push(key);
          }
          renderExchangePanel(latestState);
        },
      })
    );
  }
  panel.appendChild(row);

  const submitBtn = el('button', null, `Göm (${exchangeSelection.length}/${need})`);
  submitBtn.disabled = exchangeSelection.length !== need;
  submitBtn.addEventListener('click', () => {
    const discards = state.game.hand.filter((c) => exchangeSelection.includes(`${c.rank}${c.suit}`));
    if (act('exchange:submit', { discards })) exchangeSelection = [];
  });
  panel.appendChild(submitBtn);
}

function renderBidPanel(state) {
  const panel = $('#bid-panel');
  const myTurn = state.game.phase === 'BIDDING' && state.game.turn === state.mySeat;
  panel.classList.toggle('hidden', !myTurn);
  if (!myTurn) return;

  const ruleSet = state.game.ruleSet;
  const isCommitment = ruleSet.biddingStyle === 'commitment';

  panel.innerHTML = '';
  panel.appendChild(el('h3', null, isCommitment ? 'Kaç El Alacaksın?' : 'Teklif Ver'));
  if (ruleSet.fixedTrump) panel.appendChild(el('div', 'hint', `Bu masada koz her zaman ${SUIT_SYMBOL[ruleSet.fixedTrump]}.`));

  const current = state.game.highestBid ? state.game.highestBid.value : null;
  const grid = el('div', 'bid-grid');
  for (let v = ruleSet.minimumBid; v <= ruleSet.maximumBid; v++) {
    const taken = !isCommitment && current !== null && v <= current;
    const b = el('button', 'bid-num', String(v));
    b.disabled = taken;
    b.addEventListener('click', () => {
      if (act('bid:submit', { bid: { type: 'bid', value: v } })) sounds.bid();
    });
    grid.appendChild(b);
  }
  panel.appendChild(grid);

  if (!isCommitment) {
    const passBtn = el('button', 'bid-pass', 'Pas');
    passBtn.addEventListener('click', () => {
      if (act('bid:submit', { bid: { type: 'pas' } })) sounds.bid();
    });
    panel.appendChild(passBtn);
  }
}

function renderTrumpPanel(state) {
  const panel = $('#trump-panel');
  const myTurn = state.game.phase === 'CHOOSING_TRUMP' && state.game.contract?.declarer === state.mySeat;
  panel.classList.toggle('hidden', !myTurn);
  if (!myTurn) return;
  panel.innerHTML = '';
  panel.appendChild(el('h3', null, 'Koz Seç'));
  const row = el('div', 'row');
  for (const suit of ['S', 'H', 'D', 'C']) {
    const b = el('button', RED_SUITS.has(suit) ? 'suit-red' : '', SUIT_SYMBOL[suit]);
    b.style.fontSize = '20px';
    b.addEventListener('click', () => act('trump:select', { suit }));
    row.appendChild(b);
  }
  panel.appendChild(row);
}

function renderHandCompletePanel(state) {
  const panel = $('#hand-complete-panel');
  const show = state.game.phase === 'HAND_COMPLETE';
  panel.classList.toggle('hidden', !show);
  if (!show) return;
  panel.innerHTML = '';
  const r = state.game.lastHandResult;
  if (r) {
    const c = r.contract;
    if (c.declarer !== null) {
      const target = state.game.ruleSet.isTeamGame ? c.teamTargets[teamOf(c.declarer)] : c.targets[c.declarer];
      panel.appendChild(
        el('p', null, `${state.game.players[c.declarer].name} - ${target} el: ${r.tricksWon[c.declarer]} el aldı.`)
      );
    }
    for (let i = 0; i < 4; i++) {
      const side = state.game.ruleSet.isTeamGame ? r.tricksWon[i] + r.tricksWon[(i + 2) % 4] : r.tricksWon[i];
      const noTrick = c.declarer !== null && side === 0 && r.scoreDelta[i] < 0 ? ' (hiç el alamadı, battı)' : '';
      panel.appendChild(el('p', null, `${state.game.players[i].name}: ${r.tricksWon[i]} el, ${r.scoreDelta[i] >= 0 ? '+' : ''}${r.scoreDelta[i]} puan${noTrick}`));
    }
  }
  if (!state.isSpectator) {
    const btn = el('button', null, 'Sonraki Eli Başlat');
    btn.addEventListener('click', () => act('hand:next'));
    panel.appendChild(btn);
  }
}

function renderMatchCompletePanel(state) {
  const panel = $('#match-complete-panel');
  const show = state.game.phase === 'MATCH_COMPLETE';
  panel.classList.toggle('hidden', !show);
  if (!show) return;
  panel.innerHTML = '';
  const winner = state.game.matchWinner;
  const winnerLabel = state.game.ruleSet.isTeamGame
    ? `Takım ${teamOf(winner) === 0 ? 'A (0-2)' : 'B (1-3)'}`
    : state.game.players[winner].name;
  panel.appendChild(el('h3', null, `Kazanan: ${winnerLabel}`));
  const back = el('button', null, 'Lobiye Dön');
  back.addEventListener('click', leaveTable);
  panel.appendChild(back);
}

function renderHand(state, freezeHand) {
  const container = $('#hand');
  container.innerHTML = '';
  if (state.game.phase === 'EXCHANGE') return; // exchange panel handles card selection instead
  const isPlayingTurn =
    !freezeHand && state.game.phase === 'PLAYING' && state.game.turn === state.mySeat && state.game.actor === state.mySeat;
  const legal = isPlayingTurn
    ? legalPlays(state.game.hand, state.game.currentTrick, state.game.contract?.trumpSuit ?? null, state.game.trumpBroken)
    : [];
  const cards = [];
  for (const card of state.game.hand) {
    const isLegal = legal.some((c) => c.suit === card.suit && c.rank === card.rank);
    // Dim only the cards I cannot play on my own turn; at any other time the hand stays fully readable.
    const disabled = isPlayingTurn && !isLegal;
    const clickable = isPlayingTurn && isLegal;
    cards.push(
      cardEl(card, {
        disabled,
        selected: clickable && armedCard === `${card.rank}${card.suit}`,
        onClick: clickable ? () => tapCard(card) : null,
      })
    );
  }
  // Phones hold the hand in two rows so every card stays big enough to tap.
  const perRow = PHONE.matches && cards.length > 7 ? Math.ceil(cards.length / 2) : cards.length;
  for (let i = 0; i < cards.length; i += perRow) {
    const row = el('div', 'hand-row');
    const group = cards.slice(i, i + perRow);
    row.style.setProperty('--n', Math.max(2, group.length));
    row.append(...group);
    container.appendChild(row);
  }
}

function maybePlayTurnSound(state) {
  const g = state.game;
  const iAmUp =
    state.mySeat !== null &&
    (g.actor ?? g.turn) === state.mySeat &&
    (g.phase === 'BIDDING' || g.phase === 'PLAYING' || g.phase === 'CHOOSING_TRUMP');
  const key = [g.turn, g.phase, g.handNumber, g.playedCards.length, g.currentTrick.length].join('|');
  if (iAmUp && maybePlayTurnSound._last !== key) {
    sounds.yourTurn();
    vibrate(60);
  }
  maybePlayTurnSound._last = key;
}

function renderChat(state) {
  const log = $('#chatLog');
  const chat = state.chat || [];
  // The server sends only the last 50 messages, so the length alone stops changing.
  const last = chat[chat.length - 1];
  const sig = last ? `${chat.length}|${last.ts}|${last.name}` : '';
  if (sig !== lastChatSig) {
    if (lastChatSig && last && last.name !== state.seats[state.mySeat]?.name && !drawerOpen()) {
      unreadChat++;
      updateChatBadge();
    }
    log.innerHTML = '';
    for (const m of chat) {
      const row = el('div', 'msg');
      row.appendChild(el('strong', null, m.name + ': '));
      row.appendChild(document.createTextNode(m.text));
      log.appendChild(row);
    }
    log.scrollTop = log.scrollHeight;
    lastChatSig = sig;
  }
}

$('#chatSendBtn').addEventListener('click', sendChat);
$('#chatInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') sendChat();
});
function sendChat() {
  const input = $('#chatInput');
  const text = input.value.trim();
  if (!text || !currentTableId || !socket.connected) return;
  socket.emit('chat:send', { tableId: currentTableId, text });
  input.value = '';
}

/** Running (cumulative) score-by-hand table, shown at the bottom of the game screen. Eşli tables collapse to 2 team columns since teammates always share the same delta. */
function renderScoreHistory(state) {
  const panel = $('#score-history-panel');
  const history = state.game.handHistory || [];
  panel.classList.remove('hidden');
  if (!history.length) {
    $('#scoreHistoryTable').textContent = 'Henüz tamamlanan el yok.';
    return;
  }

  const isTeam = state.game.ruleSet.isTeamGame;
  const container = $('#scoreHistoryTable');
  container.innerHTML = '';

  const table = el('table', 'score-history-table');
  const headRow = document.createElement('tr');
  headRow.appendChild(el('th', null, 'El'));
  if (isTeam) {
    headRow.appendChild(el('th', null, 'Takım A (0-2)'));
    headRow.appendChild(el('th', null, 'Takım B (1-3)'));
  } else {
    for (let i = 0; i < 4; i++) headRow.appendChild(el('th', null, state.game.players[i].name || `Oyuncu ${i + 1}`));
  }
  table.appendChild(headRow);

  const running = { 0: 0, 1: 0, 2: 0, 3: 0 };
  for (const hand of history) {
    const row = document.createElement('tr');
    row.appendChild(el('td', null, String(hand.handNumber)));
    if (isTeam) {
      running[0] += hand.scoreDelta[0];
      running[1] += hand.scoreDelta[1];
      row.appendChild(el('td', null, String(running[0])));
      row.appendChild(el('td', null, String(running[1])));
    } else {
      for (let i = 0; i < 4; i++) {
        running[i] += hand.scoreDelta[i];
        row.appendChild(el('td', null, String(running[i])));
      }
    }
    table.appendChild(row);
  }
  container.appendChild(table);
  container.scrollTop = container.scrollHeight;
}

function renderGame(state, { freezeHand = false } = {}) {
  showScreen('game');
  renderScoreboard(state);
  renderTrumpBadge(state);
  renderSeats(state);
  renderTrick(state, freezeHand);
  renderOpenHandPanel(state, freezeHand);
  renderExchangePanel(state);
  renderBidPanel(state);
  renderTrumpPanel(state);
  renderHandCompletePanel(state);
  renderMatchCompletePanel(state);
  renderHand(state, freezeHand);
  renderChat(state);
  renderScoreHistory(state);
  maybePlayTurnSound(state);
}

socket.on('table:update', (state) => {
  // An update already in flight for a table we have just left must not pull us back.
  if (state.tableId !== currentTableId) return;
  releaseAction();
  state.turnDeadline = state.turnRemainingMs === null ? null : Date.now() + state.turnRemainingMs;
  if (state.game && !(state.game.turn === state.mySeat || state.game.actor === state.mySeat)) armedCard = null;
  latestState = state;
  persistJoin(state.tableId, reconnectToken);
  if (!state.game) {
    renderWaiting(state);
    renderChat(state);
    return;
  }

  const sig = state.game.lastCompletedTrick ? JSON.stringify(state.game.lastCompletedTrick) : null;
  const trickJustCompleted = sig && sig !== frozenTrickSignature && state.game.currentTrick.length === 0;
  if (trickJustCompleted) {
    frozenTrickSignature = sig;
    trickFreezeUntil = Date.now() + TRICK_FREEZE_MS;
  }

  const remaining = trickFreezeUntil - Date.now();
  if (remaining > 0) {
    renderGame(state, { freezeHand: true });
    clearTimeout(trickFreezeTimer);
    trickFreezeTimer = setTimeout(() => {
      if (latestState && latestState.game) renderGame(latestState);
    }, remaining);
  } else {
    renderGame(state);
  }
});

socket.on('table:error', (payload) => {
  releaseAction();
  showToast(payload.message);
});

socket.on('connect', () => {
  $('#offline').classList.add('hidden');
  releaseAction();
  if (currentTableId) {
    socket.emit('table:join', { playerId, name: currentName(), tableId: currentTableId, reconnectToken }, (res) => {
      if (res.error) {
        resetTable();
        showToast('Önceki masa artık yok.');
      } else {
        persistJoin(res.tableId, res.reconnectToken);
      }
    });
  } else {
    refreshLobby();
  }
});

socket.on('disconnect', (reason) => {
  $('#offline').classList.remove('hidden');
  // socket.io does not retry on its own when the server closed the connection.
  if (reason === 'io server disconnect') socket.connect();
});
socket.on('connect_error', () => $('#offline').classList.remove('hidden'));

// Coming back to the app: reconnect at once instead of waiting for the retry backoff.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (!socket.connected) socket.connect();
  keepAwake();
});
window.addEventListener('online', () => socket.connected || socket.connect());

/** Keeps the screen on in browsers that allow it (https only); the Android app does it natively. */
function keepAwake() {
  navigator.wakeLock?.request('screen').catch(() => {});
}
document.addEventListener('pointerdown', () => {
  ensureAudio()?.resume();
  keepAwake();
}, { once: true });

setInterval(() => {
  if (!currentTableId && document.visibilityState === 'visible') refreshLobby();
}, 5000);

// ---------- Turn countdown ----------
setInterval(() => {
  const timerEl = $('#turn-timer');
  if (!timerEl) return;
  const st = latestState;
  const deadline = st && st.turnDeadline;
  const active =
    st &&
    st.game &&
    (st.game.phase === 'BIDDING' || st.game.phase === 'PLAYING' || st.game.phase === 'CHOOSING_TRUMP' || st.game.phase === 'EXCHANGE');
  if (!deadline || !active) {
    timerEl.classList.add('hidden');
    return;
  }
  const secondsLeft = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  timerEl.textContent = `⏱ ${secondsLeft}s`;
  timerEl.classList.remove('hidden');
  timerEl.classList.toggle('low', secondsLeft <= 5);
}, 250);
