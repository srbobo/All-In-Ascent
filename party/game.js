// All In Ascent — GameRoom (PartyServer)
//
// One Durable Object instance per room (room ID = path segment of the
// WebSocket URL the client connects to, /parties/main/<room>). Holds the
// authoritative game state in memory; clients send actions and receive state
// broadcasts.
//
// GameRoom is a mixin over a PartyServer `Server` base: party/server.js (the
// Worker) builds `class Main extends GameRoom(Server)`, and the Node tests
// build it over party/_test-server.js, which needs no Workers runtime.
//
// Phases:
//   'lobby'       — players join, pick characters, host can add bots and start
//   'in_progress' — turn-by-turn play through engine.applyAction
//   'completed'   — terminal reached; logs shipped to webhook (if configured)
//
// Auth-lite:
//   - First connection to a fresh room becomes host and sets the password.
//   - Subsequent connections must supply { username, password } to join.
//   - Username + password are tracked per connection; usernames must be unique
//     within the room.
//
// Workshop content (Project Mode, engine/content.js):
//   - Each player whose browser has Project Mode on shares their workshop
//     (`share_content` with a raw content pack) in the lobby. The room merges
//     every seated player's workshop with the engine (mergeContentPacks): the
//     same card brought twice is kept once, a clashing one is left out and
//     the lobby says why. Every player may pick any custom climber at the
//     table, and the game is created with the merged pack (createGame
//     ({ content })), exactly as local play creates one from a single
//     workshop. A player leaving the lobby takes their cards with them.
//   - Games with workshop content are experiments: no telemetry, as in local
//     play.
//
// Bots:
//   - Host can add a CPU (Easy / Medium / Hard, engine/cpu.js — the same
//     ladder local play uses) in any open seat from the lobby.
//   - Bots play immediately on their turn with an 800ms artificial delay so
//     human players can follow what happened.
//
// Log shipping:
//   - When the game ends, the full JSONL event stream is POSTed to
//     env.LOG_WEBHOOK_URL (set via `npx wrangler secret put LOG_WEBHOOK_URL`).
//   - If no webhook is set, the log is stored in DO storage under
//     `log:<finishedAt>` for later retrieval.

import { createGame } from '../engine/state.js';
import { getLegalActions, applyAction, isTerminal } from '../engine/engine.js';
import { CHARACTERS } from '../engine/data.js';
import { compileContentPack, mergeContentPacks, hasCustomContent } from '../engine/content.js';
import { isWellFormedStatShift, canUseStatShift, GRIT_RULES } from '../engine/helpers.js';
import { buildMatchRecord } from '../engine/match-record.js';
import { buildReplayRecord } from '../engine/replay-record.js';
import { TELEMETRY_ROOM } from './telemetry.js';
import { CPU_LEVELS, CPU_MODEL, START_RATING, cpuLevel, cpuRating, cpuSeed, createCpuAgent } from '../engine/cpu.js';
import { RATING_MIN, RATING_MAX } from '../engine/player-profile.js';

const MAX_SEATS = 4;
// A shared workshop is a few KB; anything far bigger is refused.
const MAX_CONTENT_BYTES = 128 * 1024;
const NO_CONTENT = Object.freeze({ pack: null, cards: [], dropped: [], characters: {} });
// Pause between bot moves so humans can read what happened. Headless runs set
// BOT_MOVE_DELAY_MS=0: Node tests in the process environment (party/_smoke.js),
// the Worker as a var (party/_worker-test.js, or .dev.vars for `wrangler dev`).
const BOT_MOVE_DELAY_MS = Number(globalThis.process?.env?.BOT_MOVE_DELAY_MS ?? 800);

export const GameRoom = (Base) => class GameRoom extends Base {
  // The game lives in memory (no storage round-trips per move), so the
  // Durable Object must not hibernate between messages.
  static options = { hibernate: false };

  constructor(...args) {
    super(...args);
    this.phase = 'lobby';
    this.password = null;            // set by host on creation
    this.hostId = null;              // first connection's id
    // seats: array of MAX_SEATS slots, each null or:
    //   { id, username, isBot, characterKey, connected }
    // For bots, id is `bot:<seat>`.
    this.seats = Array(MAX_SEATS).fill(null);
    this.state = null;               // engine state once started
    this.events = [];                // full JSONL event log for this game
    this.startedAt = null;
    this.finishedAt = null;
    this.botAgents = {};             // seat → CPU agent (engine/cpu.js)
    this.botRunning = false;         // re-entrancy guard for bot loop
    // The table's workshop content, merged from every seat's shared pack
    // (seat.content): { pack, cards, dropped, characters (compiled, by key) }.
    this.content = NO_CONTENT;
  }

  // ------------------------------------------------------------------
  // Connection lifecycle
  // ------------------------------------------------------------------

  onConnect(conn, ctx) {
    // Parse ?username=...&password=... from connection URL.
    const url = new URL(ctx.request.url);
    const username = (url.searchParams.get('username') || '').trim().slice(0, 24);
    const password = url.searchParams.get('password') || '';

    if (!username) {
      conn.send(JSON.stringify({ type: 'error', message: 'username required' }));
      conn.close();
      return;
    }

    // First connection bootstraps the room (becomes host, sets password).
    if (this.hostId === null) {
      this.hostId = conn.id;
      this.password = password;
    } else if (password !== this.password) {
      conn.send(JSON.stringify({ type: 'error', message: 'wrong room password' }));
      conn.close();
      return;
    }

    // Reject duplicate usernames (unless this is a reconnect of the same seat).
    const existing = this.seats.find(s => s && !s.isBot && s.username === username);
    if (existing && existing.id !== conn.id) {
      // If their previous connection dropped, allow takeover.
      if (!existing.connected) {
        existing.id = conn.id;
        existing.connected = true;
        this.sendWelcome(conn, username, /*isHost*/ existing.id === this.hostId);
        this.broadcastLobby();
        if (this.phase === 'in_progress') this.sendState(conn);
        return;
      }
      conn.send(JSON.stringify({ type: 'error', message: 'username already taken' }));
      conn.close();
      return;
    }

    // Phase = in_progress and this isn't a reconnect → spectator-only is not
    // supported in v1; reject.
    if (this.phase !== 'lobby' && !existing) {
      conn.send(JSON.stringify({ type: 'error', message: 'game already in progress' }));
      conn.close();
      return;
    }

    // Allocate a seat (lobby phase only).
    if (this.phase === 'lobby' && !existing) {
      const seatIndex = this.seats.findIndex(s => s === null);
      if (seatIndex < 0) {
        conn.send(JSON.stringify({ type: 'error', message: 'room full' }));
        conn.close();
        return;
      }
      this.seats[seatIndex] = {
        id: conn.id,
        username,
        isBot: false,
        characterKey: null,
        connected: true,
      };
    }

    this.sendWelcome(conn, username, /*isHost*/ conn.id === this.hostId);
    this.broadcastLobby();
  }

  onClose(conn) {
    const seat = this.seats.find(s => s && s.id === conn.id);
    if (!seat) return;
    seat.connected = false;
    // If we're still in lobby, free the seat entirely.
    if (this.phase === 'lobby') {
      const idx = this.seats.indexOf(seat);
      this.seats[idx] = null;
      if (seat.content) this.syncContent();
    }
    this.broadcastLobby();
  }

  // ------------------------------------------------------------------
  // Message dispatch
  // ------------------------------------------------------------------

  async onMessage(conn, message) {
    let msg;
    try { msg = JSON.parse(message); } catch { return; }
    const seat = this.seats.find(s => s && s.id === conn.id);
    const isHost = conn.id === this.hostId;

    switch (msg.type) {
      case 'select_character':
        if (this.phase !== 'lobby' || !seat) return;
        // Enforce uniqueness across seats.
        if (msg.characterKey && this.seats.some(s => s && s !== seat && s.characterKey === msg.characterKey)) {
          conn.send(JSON.stringify({ type: 'error', message: 'character already chosen' }));
          return;
        }
        if (msg.characterKey && !CHARACTERS[msg.characterKey] && !this.content.characters[msg.characterKey]) return;
        seat.characterKey = msg.characterKey || null;
        this.broadcastLobby();
        break;

      // The player's workshop (Project Mode), as a raw content pack, or null
      // to take it back. It must compile on its own; the table merges it.
      case 'share_content': {
        if (this.phase !== 'lobby' || !seat || seat.isBot) return;
        let pack = msg.pack || null;
        if (pack) {
          let problem = null;
          if (JSON.stringify(pack).length > MAX_CONTENT_BYTES) problem = 'it is too large';
          else {
            const compiled = compileContentPack(pack);
            if (!compiled.ok) problem = compiled.errors[0].message;
            else if (!hasCustomContent(compiled.value)) pack = null;
          }
          if (problem) {
            conn.send(JSON.stringify({ type: 'error', message: `Your workshop could not come to this table: ${problem}` }));
            pack = null;
          }
        }
        seat.content = pack;
        this.syncContent();
        this.broadcastLobby();
        break;
      }

      case 'add_bot':
        if (!isHost || this.phase !== 'lobby') return;
        this.addBot(msg.difficulty);
        this.broadcastLobby();
        break;

      // A player's rating from their own profile (kept in their browser,
      // player-profile-store.js). Only the number is sent; Adaptive CPUs
      // play at the mean rating of the humans at the table.
      case 'set_rating':
        if (!seat || seat.isBot || this.phase !== 'lobby') return;
        if (typeof msg.rating === 'number' && Number.isFinite(msg.rating)) {
          seat.rating = Math.round(Math.min(RATING_MAX, Math.max(RATING_MIN, msg.rating)));
        }
        break;

      case 'remove_bot':
        if (!isHost || this.phase !== 'lobby') return;
        if (typeof msg.seatIndex === 'number' && this.seats[msg.seatIndex]?.isBot) {
          this.seats[msg.seatIndex] = null;
          this.broadcastLobby();
        }
        break;

      case 'start_game':
        if (!isHost || this.phase !== 'lobby') return;
        await this.startGame(conn);
        break;

      case 'action':
        if (this.phase !== 'in_progress' || !seat) return;
        await this.handleAction(seat, msg.actionIndex, msg.shift);
        break;

      case 'leave':
        conn.close();
        break;
    }
  }

  // ------------------------------------------------------------------
  // Lobby helpers
  // ------------------------------------------------------------------

  addBot(difficulty) {
    const seatIndex = this.seats.findIndex(s => s === null);
    if (seatIndex < 0) return;
    // Unknown/missing difficulty plays as Easy (engine cpuLevel), so old
    // clients that send bare {type:'add_bot'} keep working.
    const level = cpuLevel(difficulty);
    // Pick the first available character we haven't claimed yet.
    const taken = new Set(this.seats.filter(s => s).map(s => s.characterKey).filter(Boolean));
    const characterKey = Object.keys(CHARACTERS).find(k => !taken.has(k)) || null;
    this.seats[seatIndex] = {
      id: `bot:${seatIndex}`,
      username: `Bot ${seatIndex + 1} (${CPU_LEVELS[level].label})`,
      isBot: true,
      botDifficulty: level,
      characterKey,
      connected: true,
    };
  }

  // Merge the seated players' workshops (in seat order) into the table's
  // content, and clear any pick of a custom climber that left with its owner.
  syncContent() {
    const entries = this.seats.filter(s => s && !s.isBot && s.content).map(s => ({ owner: s.username, pack: s.content }));
    if (!entries.length) {
      this.content = NO_CONTENT;
    } else {
      const merged = mergeContentPacks(entries);
      const compiled = compileContentPack(merged.pack);
      const usable = compiled.ok && hasCustomContent(compiled.value);
      this.content = {
        pack: usable ? merged.pack : null,
        cards: usable ? merged.cards : [],
        dropped: merged.dropped,
        characters: usable ? compiled.value.characters : {},
      };
    }
    for (const s of this.seats) {
      if (s && s.characterKey && !CHARACTERS[s.characterKey] && !this.content.characters[s.characterKey]) s.characterKey = null;
    }
  }

  // Every climber a seat may pick: the printed ones, then the table's
  // workshop climbers with who brought them.
  characterChoices() {
    const printed = Object.keys(CHARACTERS).map(k => ({ key: k, name: CHARACTERS[k].name, passive: CHARACTERS[k].passive }));
    const custom = Object.values(this.content.characters).map(c => ({
      key: c.key, name: c.name, archetype: c.archetype, custom: true,
      passive: { name: c.specialAbility.name, description: c.specialAbility.description },
      by: (this.content.cards.find(x => x.kind === 'character' && x.key === c.key) || {}).owner || null,
    }));
    return [...printed, ...custom];
  }

  sendWelcome(conn, username, isHost) {
    conn.send(JSON.stringify({
      type: 'welcome',
      yourId: conn.id,
      username,
      isHost,
      characters: Object.keys(CHARACTERS).map(k => ({
        key: k, name: CHARACTERS[k].name, passive: CHARACTERS[k].passive,
      })),
    }));
  }

  broadcastLobby() {
    const payload = {
      type: 'lobby',
      phase: this.phase,
      hostId: this.hostId,
      seats: this.seats.map(s => s && ({
        username: s.username,
        isBot: s.isBot,
        characterKey: s.characterKey,
        connected: s.connected,
      })),
      characters: this.characterChoices(),
      // The table's workshop cards and any left out, with who brought them.
      workshop: {
        cards: this.content.cards.map(c => ({ kind: c.kind, name: c.name, by: c.owner })),
        dropped: this.content.dropped.map(d => ({ kind: d.kind, name: d.name, by: d.owner, reason: d.reason })),
      },
    };
    this.broadcast(JSON.stringify(payload));
  }

  // ------------------------------------------------------------------
  // Game start
  // ------------------------------------------------------------------

  async startGame(conn) {
    const filled = this.seats.filter(s => s !== null);
    if (filled.length < 2) {
      conn.send(JSON.stringify({ type: 'error', message: 'need at least 2 players or bots to start' }));
      return;
    }
    if (filled.some(s => !s.characterKey)) {
      conn.send(JSON.stringify({ type: 'error', message: 'every seat must pick a character' }));
      return;
    }

    // Compact seats to remove holes (engine expects contiguous players 1..N).
    const orderedSeats = filled.slice();
    this.seats = Array(MAX_SEATS).fill(null);
    orderedSeats.forEach((s, i) => { this.seats[i] = s; });

    const seed = Math.floor(Math.random() * 1e9);
    // Every game is played with the Grit rules, as in local play.
    const { state, events } = createGame({
      seed,
      characterKeys: orderedSeats.map(s => s.characterKey),
      rules: GRIT_RULES,
      ...(this.content.pack ? { content: this.content.pack } : {}),
    });
    this.state = state;
    this.events = events.slice();
    this.events.push({
      kind: 'run_meta',
      ts: Date.now(),
      mode: 'online',
      seed,
      players: orderedSeats.map((s, i) => ({
        seat: i, username: s.username, isBot: s.isBot,
        botDifficulty: s.isBot ? (s.botDifficulty || 'easy') : null,
        characterKey: s.characterKey,
      })),
      ...(this.content.pack ? { workshop: this.content.cards.map(c => ({ kind: c.kind, name: c.name, by: c.owner })) } : {}),
    });

    // Set up bot agents for bot seats, by difficulty level (engine/cpu.js),
    // seeded from the game so their choices are reproducible. Adaptive bots
    // play at the mean rating the humans sent (set_rating), or a new
    // player's rating if nobody did.
    const ratings = orderedSeats.filter(s => !s.isBot && Number.isFinite(s.rating)).map(s => s.rating);
    const tableRating = ratings.length ? ratings.reduce((a, b) => a + b, 0) / ratings.length : START_RATING;
    this.botAgents = {};
    for (let i = 0; i < orderedSeats.length; i++) {
      const s = orderedSeats[i];
      if (s.isBot) {
        s.botRating = cpuLevel(s.botDifficulty) === 'adaptive' ? Math.round(cpuRating('adaptive', tableRating)) : null;
        this.botAgents[i] = createCpuAgent(s.botDifficulty, { seed: cpuSeed(seed, i), rating: s.botRating });
      }
    }

    this.phase = 'in_progress';
    this.startedAt = Date.now();
    this.broadcastState();
    // Kick off bot loop if seat 0 is a bot.
    this.maybePlayBot();
  }

  // ------------------------------------------------------------------
  // Action handling
  // ------------------------------------------------------------------

  async handleAction(seat, actionIndex, shift) {
    const seatIndex = this.seats.indexOf(seat);
    if (seatIndex !== this.state.currentPlayerIndex) {
      // Not their turn — silently ignore.
      return;
    }
    const legal = getLegalActions(this.state);
    if (typeof actionIndex !== 'number' || actionIndex < 0 || actionIndex >= legal.length) {
      return;
    }
    let action = legal[actionIndex];
    // Route Reader stat shift: attach a client-chosen shift to a legal climb or
    // Milestone attempt (Versatility works on both since 1.1.0). Anything
    // malformed or not allowed right now is ignored.
    if (shift !== undefined) {
      const char = this.state.players[seatIndex].character;
      const clean = shift && { from: shift.from, to: shift.to, amount: shift.amount };
      const isMilestone = action.type === 'milestone';
      if ((action.type !== 'climb' && !isMilestone) || !isWellFormedStatShift(clean) || !canUseStatShift(char, isMilestone)) return;
      action = { ...action, shift: clean };
    }
    this.advance(action);
    await this.maybePlayBot();
  }

  advance(action) {
    const { state: nextState, events: delta } = applyAction(this.state, action);
    this.state = nextState;
    for (const e of delta) this.events.push(e);

    const term = isTerminal(this.state);
    if (term.done) {
      this.endGame(term);
    } else {
      this.broadcastState();
    }
  }

  async maybePlayBot() {
    if (this.botRunning || this.phase !== 'in_progress') return;
    this.botRunning = true;
    try {
      while (this.phase === 'in_progress') {
        const seatIndex = this.state.currentPlayerIndex;
        const agent = this.botAgents[seatIndex];
        if (!agent) break; // current player is human
        const legal = getLegalActions(this.state);
        if (legal.length === 0) break;
        const { actionIndex } = await agent.chooseAction({ state: this.state, legalActions: legal });
        // Brief delay so humans can read what happened.
        await new Promise(r => setTimeout(r, Number(this.env?.BOT_MOVE_DELAY_MS ?? BOT_MOVE_DELAY_MS)));
        if (this.phase !== 'in_progress') break;
        this.advance(legal[actionIndex]);
      }
    } catch (err) {
      // A bot-agent or engine throw must not escape as an unhandled rejection —
      // maybePlayBot() is fire-and-forget from startGame(). Log and leave the
      // room alive; the stalled bot seat surfaces on the next human action.
      console.error(`[GameRoom ${this.name}] bot loop error:`, err);
    } finally {
      this.botRunning = false;
    }
  }

  // ------------------------------------------------------------------
  // Game end
  // ------------------------------------------------------------------

  async endGame(term) {
    this.phase = 'completed';
    this.finishedAt = Date.now();
    this.events.push({
      kind: 'run_summary',
      ts: this.finishedAt,
      winner: term.winner,
      reason: term.reason,
      rounds: this.state.round,
      finalPlayers: this.state.players.map(p => ({
        playerNum: p.playerNum,
        characterKey: p.character.key,
        // Count COMPLETED milestones (truthy values), not keys — the map is
        // {beginner:bool, intermediate:bool, expert:bool}, so keys().length
        // was always 3 and corrupted every recorded game's summary.
        milestonesDone: Object.values(p.character?.milestonesCompleted || p.milestonesCompleted || {})
          .filter(Boolean).length,
      })),
    });

    // Broadcast final state with terminal info.
    this.broadcastState({ terminal: term });

    // Ship logs and the dashboard's match record.
    await this.shipLogs();
    await this.recordMatch();
  }

  // The telemetry server (party/telemetry.js) this room records finished
  // games in — a Durable Object stub with fetch(). party/server.js returns
  // getServerByName(env.Telemetry, TELEMETRY_ROOM); null records nothing.
  telemetry() {
    return null;
  }

  // The match record (dashboard) and the replay record (every move, for the
  // learning bot) share one id, so they can be joined.
  async recordMatch() {
    // Games with workshop content are experiments, not balance data (as in
    // local play, game.js recordLocalGame).
    if (this.state.content) return;
    const telemetry = await this.telemetry();
    if (!telemetry) return;
    const meta = {
      id: `online-${crypto.randomUUID()}`,
      mode: 'online',
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      seats: this.seats.filter(Boolean).map(s => (s.isBot
        ? { controller: 'bot', botLevel: cpuLevel(s.botDifficulty), botModel: CPU_MODEL, ...(s.botRating != null ? { botRating: s.botRating } : {}) }
        : { controller: 'human' })),
    };
    const post = async (what, query, record) => {
      try {
        const res = await telemetry.fetch(new Request(`https://telemetry.internal/parties/telemetry/${TELEMETRY_ROOM}${query}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(record),
        }));
        if (!res.ok) console.error(`telemetry rejected the ${what}`, res.status, await res.text());
      } catch (err) {
        console.error(`telemetry failed (${what})`, err);
      }
    };
    await post('match record', '', buildMatchRecord(this.state, meta));
    await post('replay record', '?kind=replay', buildReplayRecord(this.state, meta));
  }

  async shipLogs() {
    const jsonl = this.events.map(e => JSON.stringify(e)).join('\n');
    const webhook = this.env?.LOG_WEBHOOK_URL;
    if (webhook) {
      try {
        await fetch(webhook, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            room: this.name,
            startedAt: this.startedAt,
            finishedAt: this.finishedAt,
            log: jsonl,
          }),
        });
        return;
      } catch (err) {
        // Fall through to storage.
        console.error('log webhook failed', err);
      }
    }
    // No webhook (or webhook failed) — keep in DO storage for retrieval.
    try {
      await this.ctx.storage.put(`log:${this.finishedAt}`, jsonl);
    } catch (err) {
      console.error('log storage failed', err);
    }
  }

  // ------------------------------------------------------------------
  // Log retrieval over HTTP — lets the training pipeline harvest recorded
  // games without a webhook:
  //   GET /parties/main/<room>?logs=1      → JSON array of stored log keys
  //   GET /parties/main/<room>?log=<ts>    → that game's JSONL event stream
  // Auth-lite like the rest of the room: logs contain no secrets (game
  // events only), so reads are open — same trust level as spectating.
  // ------------------------------------------------------------------

  async onRequest(req) {
    const url = new URL(req.url);
    if (req.method === 'GET' && url.searchParams.has('logs')) {
      const list = await this.ctx.storage.list({ prefix: 'log:' });
      const keys = [...list.keys()].map(k => k.slice('log:'.length));
      return new Response(JSON.stringify(keys), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (req.method === 'GET' && url.searchParams.has('log')) {
      const jsonl = await this.ctx.storage.get(`log:${url.searchParams.get('log')}`);
      if (!jsonl) return new Response('log not found', { status: 404 });
      return new Response(jsonl, {
        headers: { 'content-type': 'application/x-ndjson' },
      });
    }
    return new Response('All In Ascent game room', { status: 200 });
  }

  // ------------------------------------------------------------------
  // State broadcasts
  // ------------------------------------------------------------------

  sendState(conn) {
    conn.send(JSON.stringify(this.stateMessage()));
  }

  broadcastState(extra = {}) {
    this.broadcast(JSON.stringify({ ...this.stateMessage(), ...extra }));
  }

  stateMessage() {
    // Send the full state — it's already JSON-clean by design (state.js note).
    // Include the legal-action menu for the current player so clients don't
    // have to import the engine.
    const legalActions = this.phase === 'in_progress' ? getLegalActions(this.state) : [];
    return {
      type: 'state',
      phase: this.phase,
      state: this.state,
      legalActions,
      // Bots' level and Adaptive rating let each client update its own
      // profile (player-profile.js) when the game ends.
      seats: this.seats.map(s => s && ({
        username: s.username,
        isBot: s.isBot,
        characterKey: s.characterKey,
        connected: s.connected,
        ...(s.isBot ? { botLevel: cpuLevel(s.botDifficulty), botRating: s.botRating ?? null } : {}),
      })),
    };
  }
};
