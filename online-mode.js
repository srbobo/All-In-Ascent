// online-mode.js — turns index.html into an online client (PartySocket) when the
// URL contains ?online=1. The same renderers, the same UI — just driven by
// server state instead of local mutations.
//
// Loading order: include this script BEFORE game.js so the OnlineMode global
// exists when game.js's action functions guard against it. The init then
// runs on DOMContentLoaded so the local setup form (#gameSetup, #gameBoard)
// are in the DOM and can be hidden / repurposed.
//
// Architecture:
//   - Connects via the vendored partysocket (same lib online.html uses).
//   - On 'welcome' captures host status + character list, and shares this
//     browser's Project Mode workshop (project-store.js contentPack, the pack
//     local play uses) with the room when the projectMode flag is on.
//   - On 'lobby' renders the room lobby (seats, character pick — the printed
//     climbers plus every workshop climber at the table — the table's
//     workshop cards, host controls).
//   - On 'state' (phase = in_progress | completed) hands the server's engine
//     state to game.js (window.setGameState) and calls renderGameBoard().
//     Local play renders the same engine state shape, so no adapting is needed.
//   - User clicks (Climb, Train, Rest, Milestone, Buy Gear) — game.js's
//     dispatchAction hands them to OnlineMode.sendAction, which finds the
//     matching entry in `legalActions` with the engine's own matcher
//     (AscentEngine.findLegalAction, the one local play uses) and sends its
//     index to the server.
//   - Server processes, broadcasts new state, the cycle repeats.

(function () {
  const params = new URLSearchParams(window.location.search);
  const isOnline = params.get('online') === '1';

  const OnlineMode = (window.OnlineMode = {
    active: false,
    socket: null,
    serverState: null,
    legalActions: [],
    seats: [],
    me: { id: null, username: null, isHost: false },
    characters: [],
    workshop: { cards: [], dropped: [] },
    phase: 'init',
    selectedCharacterKey: null,
    sendAction: null, // populated below
  });

  if (!isOnline) return;

  const host = params.get('host');
  const room = params.get('room');
  const username = params.get('user');
  const password = params.get('password') || '';

  if (!host || !room || !username) {
    window.addEventListener('DOMContentLoaded', () => {
      document.body.innerHTML =
        '<div style="padding:48px;font-family:sans-serif;max-width:560px;margin:60px auto;">' +
        '<h2 style="font-family:Bricolage Grotesque,sans-serif;">Missing online params</h2>' +
        '<p>This page expected ?online=1 with host, room, and user. ' +
        'Visit <a href="online.html">online.html</a> to start a session.</p></div>';
    });
    return;
  }

  OnlineMode.active = true;
  window.addEventListener('DOMContentLoaded', () => bootstrap({ host, room, username, password }));

  // -------------------------------------------------------------------------
  // Bootstrap — hide local setup, show a placeholder, open the socket.
  // -------------------------------------------------------------------------
  async function bootstrap({ host, room, username, password }) {
    const setup = document.getElementById('gameSetup');
    if (setup) setup.style.display = 'none';
    ensureLobbyContainer();
    setLobbyMessage('Connecting…');

    let PartySocket;
    try {
      const mod = await import('./online/vendor/partysocket/index.js');
      PartySocket = mod.default || mod.PartySocket;
    } catch (e) {
      setLobbyMessage('Failed to load network library: ' + (e?.message || e));
      return;
    }

    const ws = new PartySocket({
      host,
      room,
      query: { username, password },
    });
    OnlineMode.socket = ws;

    ws.addEventListener('open', () => setLobbyMessage('Connected. Awaiting lobby…'));
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      handleMessage(msg);
    });
    ws.addEventListener('close', () => toast('Disconnected — refresh to retry.', 8000));
    ws.addEventListener('error', () => toast('Connection error', 5000));
  }

  // -------------------------------------------------------------------------
  // Message dispatch
  // -------------------------------------------------------------------------
  function handleMessage(msg) {
    switch (msg.type) {
      case 'welcome':
        OnlineMode.me = { id: msg.yourId, username: msg.username, isHost: msg.isHost };
        OnlineMode.characters = msg.characters || [];
        // Our rating (profile kept in this browser) so an Adaptive CPU can
        // play at it. Only the number leaves the browser.
        if (window.AscentProfile) send({ type: 'set_rating', rating: window.AscentProfile.load().rating });
        shareWorkshop();
        break;

      case 'lobby':
        OnlineMode.phase = msg.phase;
        OnlineMode.seats = msg.seats || [];
        if (Array.isArray(msg.characters)) OnlineMode.characters = msg.characters;
        if (msg.workshop) OnlineMode.workshop = msg.workshop;
        if (msg.phase === 'lobby') {
          ensureLobbyContainer();
          renderLobby();
        }
        break;

      case 'state':
        OnlineMode.phase = msg.phase;
        OnlineMode.seats = msg.seats || [];
        OnlineMode.legalActions = msg.legalActions || [];
        OnlineMode.serverState = msg.state;
        if (msg.phase === 'in_progress' || msg.phase === 'completed') {
          enterGameMode(msg.state, msg.terminal);
        }
        break;

      case 'error':
        toast(msg.message || 'Server error', 6000);
        break;
    }
  }

  // Project Mode: bring this browser's workshop cards to the table (the same
  // pack a local game is created with). The room merges every player's.
  function shareWorkshop() {
    const on = window.AscentFlags && window.AscentFlags.isOn('projectMode') && window.AscentWorkshop;
    if (!on) return;
    const { pack } = window.AscentWorkshop.contentPack();
    if (pack) send({ type: 'share_content', pack });
  }

  // -------------------------------------------------------------------------
  // Lobby UI — server-driven seat list + character pick + host controls
  // -------------------------------------------------------------------------
  function ensureLobbyContainer() {
    if (document.getElementById('onlineLobby')) return;
    const setup = document.getElementById('gameSetup');
    const board = document.getElementById('gameBoard');
    const lobby = document.createElement('div');
    lobby.id = 'onlineLobby';
    lobby.className = 'online-lobby';
    lobby.innerHTML = `
      <div class="ol-room">
        <div class="ol-room-label">Room</div>
        <div class="ol-room-name" id="ol-room-name">${escapeHtml(room)}</div>
        <div class="ol-you-tag">
          You: <strong>${escapeHtml(username)}</strong>
          <span class="ol-role" id="ol-role"></span>
        </div>
      </div>
      <div class="ol-message" id="ol-message">Connecting…</div>
      <div class="ol-seats" id="ol-seats"></div>
      <div class="ol-character-pick" id="ol-character-pick"></div>
      <div class="ol-workshop" id="ol-workshop" data-testid="online-workshop" hidden></div>
      <div class="ol-controls" id="ol-controls"></div>
    `;
    if (setup && setup.parentNode) setup.parentNode.insertBefore(lobby, setup);
    else if (board && board.parentNode) board.parentNode.insertBefore(lobby, board);
    else document.body.appendChild(lobby);
  }

  function setLobbyMessage(text) {
    const m = document.getElementById('ol-message');
    if (m) m.textContent = text;
  }

  function renderLobby() {
    // Make sure the local game board is hidden.
    const board = document.getElementById('gameBoard');
    if (board) board.style.display = 'none';
    document.body.classList.remove('playing');

    setLobbyMessage(OnlineMode.me.isHost
      ? 'Waiting for everyone to choose a character. You can add bots or start when ready.'
      : 'Waiting for the host to start the game.');

    const roleEl = document.getElementById('ol-role');
    if (roleEl) roleEl.textContent = OnlineMode.me.isHost ? '· Host' : '';

    // Seats list
    const seatHost = document.getElementById('ol-seats');
    seatHost.innerHTML = '';
    OnlineMode.seats.forEach((seat, idx) => {
      const div = document.createElement('div');
      div.className = 'ol-seat';
      if (!seat) {
        div.classList.add('empty');
        div.innerHTML = `<span class="ol-seat-num">Seat ${idx + 1}</span><span class="ol-seat-name">— open —</span>`;
      } else {
        const me = !seat.isBot && seat.username === OnlineMode.me.username;
        div.classList.toggle('me', me);
        div.classList.toggle('bot', !!seat.isBot);
        const charName = seat.characterKey
          ? (OnlineMode.characters.find(c => c.key === seat.characterKey)?.name || seat.characterKey)
          : '— no character —';
        const tags = [
          seat.isBot ? '<span class="ol-tag bot">BOT</span>' : '',
          me ? '<span class="ol-tag you">YOU</span>' : '',
          !seat.isBot && !seat.connected ? '<span class="ol-tag off">offline</span>' : '',
        ].join('');
        div.innerHTML = `
          <span class="ol-seat-num">Seat ${idx + 1}</span>
          <span class="ol-seat-name">${escapeHtml(seat.username)} ${tags}</span>
          <span class="ol-seat-char">${escapeHtml(charName)}</span>
        `;
        if (OnlineMode.me.isHost && seat.isBot) {
          const removeBtn = document.createElement('button');
          removeBtn.type = 'button';
          removeBtn.className = 'ol-remove-bot';
          removeBtn.textContent = 'Remove';
          removeBtn.onclick = () => send({ type: 'remove_bot', seatIndex: idx });
          div.appendChild(removeBtn);
        }
      }
      seatHost.appendChild(div);
    });

    // Character picker — show only my pickable choices, mark taken.
    const charHost = document.getElementById('ol-character-pick');
    charHost.innerHTML = '<h3>Pick your character</h3>';
    const taken = new Set(OnlineMode.seats.filter(s => s?.characterKey).map(s => s.characterKey));
    const mySeat = OnlineMode.seats.find(s => s && !s.isBot && s.username === OnlineMode.me.username);
    const myCurrent = mySeat?.characterKey;
    const grid = document.createElement('div');
    grid.className = 'ol-char-grid';
    OnlineMode.characters.forEach(c => {
      const isMine = c.key === myCurrent;
      const takenByOther = taken.has(c.key) && !isMine;
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'ol-char-card';
      if (isMine) card.classList.add('mine');
      if (takenByOther) card.classList.add('taken');
      card.disabled = takenByOther;
      if (c.custom) card.classList.add('custom');
      card.innerHTML = `
        <div class="ol-char-name">${escapeHtml(c.name)}</div>
        <div class="ol-char-passive">${escapeHtml(c.passive?.name || '')}</div>
        ${c.custom ? `<div class="ol-char-tag custom">Workshop${c.by ? ` · ${escapeHtml(c.by)}` : ''}</div>` : ''}
        ${isMine ? '<div class="ol-char-tag">Your pick</div>' : ''}
        ${takenByOther ? '<div class="ol-char-tag taken">Taken</div>' : ''}
      `;
      card.onclick = () => send({ type: 'select_character', characterKey: isMine ? null : c.key });
      grid.appendChild(card);
    });
    charHost.appendChild(grid);
    renderWorkshop();

    // Host controls
    const ctlHost = document.getElementById('ol-controls');
    ctlHost.innerHTML = '';
    if (OnlineMode.me.isHost) {
      const filled = OnlineMode.seats.filter(s => s !== null).length;
      const allHaveChar = OnlineMode.seats.filter(s => s !== null).every(s => s.characterKey);
      const canStart = filled >= 2 && allHaveChar;
      // CPU difficulty: the engine's CPU ladder (AscentEngine.CPU_LEVELS,
      // engine/cpu.js), the same levels local play offers. The chosen level
      // rides along on the add_bot message. Keeps the host's last choice
      // across lobby re-renders.
      const diffSel = document.createElement('select');
      diffSel.className = 'ol-bot-difficulty';
      diffSel.title = 'CPU difficulty';
      window.AscentEngine.CPU_LEVEL_KEYS.forEach((v) => {
        const opt = document.createElement('option');
        opt.value = v;
        opt.textContent = `${window.AscentEngine.CPU_LEVELS[v].label} CPU`;
        diffSel.appendChild(opt);
      });
      diffSel.value = OnlineMode.botDifficulty || 'medium';
      diffSel.onchange = () => { OnlineMode.botDifficulty = diffSel.value; };
      ctlHost.appendChild(diffSel);
      const addBot = document.createElement('button');
      addBot.type = 'button';
      addBot.className = 'ol-btn ol-btn-secondary';
      addBot.textContent = 'Add Bot';
      addBot.onclick = () => send({ type: 'add_bot', difficulty: diffSel.value });
      ctlHost.appendChild(addBot);
      const startBtn = document.createElement('button');
      startBtn.type = 'button';
      startBtn.className = 'ol-btn ol-btn-primary';
      startBtn.textContent = 'Start Game';
      startBtn.disabled = !canStart;
      if (!canStart) {
        startBtn.title = filled < 2 ? 'Need at least 2 seats filled' : 'Every seat needs a character';
      }
      startBtn.onclick = () => send({ type: 'start_game' });
      ctlHost.appendChild(startBtn);
    }
  }

  // The table's workshop cards (Project Mode), and any of mine left out.
  function renderWorkshop() {
    const host = document.getElementById('ol-workshop');
    if (!host) return;
    const { cards = [], dropped = [] } = OnlineMode.workshop || {};
    const mine = dropped.filter(d => d.by === OnlineMode.me.username);
    host.hidden = cards.length === 0 && mine.length === 0;
    if (host.hidden) { host.innerHTML = ''; return; }
    const KIND = { character: 'climber', route: 'route', gear: 'gear' };
    host.innerHTML = `
      <h3>Workshop cards at this table</h3>
      ${cards.length ? `<ul>${cards.map(c => `<li>${escapeHtml(c.name)} <span class="ol-workshop-meta">${KIND[c.kind] || c.kind}${c.by ? ` · from ${escapeHtml(c.by)}` : ''}</span></li>`).join('')}</ul>` : ''}
      ${mine.map(d => `<p class="ol-workshop-dropped">Left out${d.name ? ` “${escapeHtml(d.name)}”` : ''}: ${escapeHtml(d.reason)}</p>`).join('')}
    `;
  }

  // -------------------------------------------------------------------------
  // Game mode — server state -> local renderer
  // -------------------------------------------------------------------------
  function enterGameMode(serverState, terminal) {
    if (!serverState) return;

    // Hide the lobby UI.
    const lobby = document.getElementById('onlineLobby');
    if (lobby) lobby.style.display = 'none';

    // Show the game board chrome.
    const setup = document.getElementById('gameSetup');
    if (setup) setup.style.display = 'none';
    const board = document.getElementById('gameBoard');
    if (board) board.style.display = 'block';
    document.body.classList.add('playing');

    // Push the server's engine state into game.js via the exposed setter
    // (gameState is declared with `let` inside game.js and is NOT a window
    // property, so direct `window.gameState = ...` would silently no-op for
    // the renderer).
    if (typeof window.setGameState === 'function') {
      window.setGameState(serverState);
    } else {
      console.error('window.setGameState not available — game.js may not have loaded yet');
      return;
    }
    try {
      if (typeof window.renderGameBoard === 'function') window.renderGameBoard();
      else if (typeof renderGameBoard === 'function') renderGameBoard();
    } catch (e) {
      console.error('renderGameBoard failed:', e);
    }

    // Game over: the same post-game summary local play shows (game.js
    // showGameSummary), with the players' usernames.
    if (serverState.gameEnded && !OnlineMode.summaryShown) {
      OnlineMode.summaryShown = true;
      const names = {};
      const seatsByPlayer = OnlineMode.seats.filter(Boolean);
      serverState.players.forEach((p, i) => { if (seatsByPlayer[i]) names[p.playerNum] = seatsByPlayer[i].username; });
      const mine = seatsByPlayer.findIndex(s => !s.isBot && s.username === OnlineMode.me.username);
      // Fold the game into our profile (engine updateProfile) when we were the
      // only human at the table, as local play does.
      let rating = null;
      const humans = seatsByPlayer.filter(s => !s.isBot).length;
      if (mine >= 0 && humans === 1 && window.AscentProfile) {
        const seats = seatsByPlayer.map(s => (s.isBot
          ? { controller: 'bot', botLevel: s.botLevel, rating: s.botRating }
          : { controller: 'human' }));
        rating = window.AscentProfile.record(serverState, mine, seats);
      }
      window.showGameSummary(serverState, {
        names,
        you: mine >= 0 ? serverState.players[mine].playerNum : null,
        online: true,
        ...(rating && rating.counted ? { rating } : {}),
      });
    }
  }

  // -------------------------------------------------------------------------
  // Action dispatcher — called from game.js action functions in online mode.
  // -------------------------------------------------------------------------
  function sendAction(match) {
    if (!OnlineMode.active) return;
    if (!Array.isArray(OnlineMode.legalActions) || OnlineMode.legalActions.length === 0) {
      toast('No legal actions known yet — waiting on server state.', 4000);
      return;
    }
    // A Route Reader stat shift rides alongside the base climb action: the
    // menu only lists one suggested shift per route, but the player may pick
    // any valid one, so we match the plain climb and send the shift
    // separately for the server to validate.
    const legal = window.AscentEngine.findLegalAction(OnlineMode.legalActions, match);
    if (!legal) {
      const why = OnlineMode.serverState && window.AscentEngine.explainIllegalAction(OnlineMode.serverState, match);
      toast(why || `Action not currently legal: ${JSON.stringify(match)}`, 4000);
      return;
    }
    const idx = OnlineMode.legalActions.indexOf(legal);
    send(match.shift ? { type: 'action', actionIndex: idx, shift: match.shift } : { type: 'action', actionIndex: idx });
  }
  OnlineMode.sendAction = sendAction;

  function send(msg) {
    if (OnlineMode.socket && OnlineMode.socket.readyState === 1) {
      OnlineMode.socket.send(JSON.stringify(msg));
    }
  }

  // -------------------------------------------------------------------------
  // Toast notifications (uses the same #toast container if it exists,
  // otherwise builds its own).
  // -------------------------------------------------------------------------
  function toast(msg, ms = 4000) {
    let el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      el.className = 'ol-toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), ms);
  }

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({
      '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
    }[c]));
  }
})();
