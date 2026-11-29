// Tests for workshop content at an online table (party/game.js
// `share_content`): each player brings their Project Mode workshop, the room
// merges them with the engine and the game is created with the merged pack.
// Runs the room in-process over party/_test-server.js. Not deployed.
//
//   BOT_MOVE_DELAY_MS=0 node party/_workshop-test.js   (npm run test:party)

import { GameRoom } from './game.js';
import { TestServer } from './_test-server.js';
import { CONTENT_SCHEMA } from '../engine/content.js';
import { getLegalActions } from '../engine/engine.js';
import { buildReplayRecord, replayRecordState } from '../engine/replay-record.js';

const results = [];
function check(label, cond, detail) {
  results.push({ label, pass: !!cond });
  console.log(`${cond ? '✓' : '✗'} ${label}${!cond && detail ? ` — ${detail}` : ''}`);
}

const CRIMP = {
  name: 'The Crimp Queen', archetype: 'Finger strength', description: 'Tiny holds.', portrait: 'sprinter', accent: 'teal',
  startingStats: { strength: 18, technique: 20, focus: 16, flexibility: 14 }, startingEndurance: 95,
  growth: { strength: 2.5, technique: 3, focus: 2, flexibility: 2, endurance: 6 },
  specialAbility: { name: 'Crimp Grip' },
  rules: [{ when: [{ type: 'holdFeature', value: 'Crimp' }], then: [{ type: 'statBonus', stat: 'technique', amount: 4 }] }],
};
const SLAB = { ...CRIMP, name: 'Slab Wizard', description: 'Balance.', specialAbility: { name: 'Feather Feet' } };
const CHALK = {
  name: 'Chalk Line', area: 'bouldering', grade: 'V2', strength: 24, technique: 28, focus: 24, flexibility: 20, time: 2, endurance: 18,
  xpSuccess: 40, xpFail: 15, rollEffect: [{ stat: 'technique', modifier: -1 }], routeType: 'Vertical', holdFeatures: ['Crimp'], moveFeatures: [], tag: 'Pinch/Crimp',
};
const PADS = { name: 'Kneebar Pads', category: 'Specialized Gear', cost: 110, gritCost: 4, description: 'Rest.', rules: [{ when: [], then: [{ type: 'maxEndurance', amount: 10 }] }] };
const pack = (characters = [], routes = [], gear = []) => ({ schema: CONTENT_SCHEMA, characters, routes, gear });

function makeRoom() {
  const recorded = [];
  const room = new (class extends GameRoom(TestServer) {
    broadcast(msg) { this.last = JSON.parse(msg); if (this.last.type === 'lobby') this.lobby = this.last; }
    telemetry() { return { fetch: async (req) => { recorded.push(req.url); return new Response('{}'); } }; }
  })({ name: 'workshop', env: { BOT_MOVE_DELAY_MS: 0 } });
  room.recorded = recorded;
  return room;
}
function join(room, username) {
  const conn = { id: `c-${username}`, sent: [], send(m) { this.sent.push(JSON.parse(m)); }, close() { this.closed = true; } };
  room.onConnect(conn, { request: { url: `ws://x/party?username=${username}&password=pw` } });
  return conn;
}
const say = (room, conn, msg) => room.onMessage(conn, JSON.stringify(msg));
const choice = (room, key) => room.lobby.characters.find(c => c.key === key);

{
  const room = makeRoom();
  const ana = join(room, 'ana');
  const bob = join(room, 'bob');
  const cy = join(room, 'cy');
  check('without workshops the lobby offers the printed climbers', room.lobby.characters.every(c => !c.custom) && room.lobby.workshop.cards.length === 0);

  await say(room, ana, { type: 'share_content', pack: pack([CRIMP], [CHALK]) });
  await say(room, bob, { type: 'share_content', pack: pack([CRIMP, SLAB], [], [PADS]) });
  const crimp = choice(room, 'custom-the-crimp-queen');
  check('the lobby offers each workshop climber at the table, saying who brought it', crimp && crimp.custom && crimp.by === 'ana' && choice(room, 'custom-slab-wizard').by === 'bob');
  check('a custom climber shows its ability name', crimp.passive.name === 'Crimp Grip');
  check('the lobby lists the table\'s workshop cards once each', room.lobby.workshop.cards.map(c => c.name).join() === 'The Crimp Queen,Chalk Line,Slab Wizard,Kneebar Pads', room.lobby.workshop.cards.map(c => c.name).join());

  await say(room, cy, { type: 'share_content', pack: pack([{ ...CRIMP, startingEndurance: 110 }]) });
  const d = room.lobby.workshop.dropped;
  check('a clashing card is left out and the lobby says whose and why', d.length === 1 && d[0].by === 'cy' && /different "The Crimp Queen"/.test(d[0].reason));

  cy.sent.length = 0;
  await say(room, cy, { type: 'share_content', pack: pack([{ ...CRIMP, startingStats: { ...CRIMP.startingStats, strength: 99 } }]) });
  check('a workshop that does not compile is refused with the reason', cy.sent.some(m => m.type === 'error' && /could not come to this table/.test(m.message)) && room.lobby.workshop.dropped.length === 0);
  await say(room, cy, { type: 'share_content', pack: { characters: [{ ...CRIMP, description: 'x'.repeat(200 * 1024) }] } });
  check('an oversized workshop is refused', cy.sent.some(m => m.type === 'error' && /too large/.test(m.message)));

  await say(room, bob, { type: 'select_character', characterKey: 'custom-crimp-ghost' });
  check('a custom climber nobody brought cannot be picked', room.seats[1].characterKey === null);
  await say(room, bob, { type: 'select_character', characterKey: 'custom-the-crimp-queen' });
  await say(room, cy, { type: 'select_character', characterKey: 'custom-slab-wizard' });
  check('any player may pick a climber another player brought', room.seats[1].characterKey === 'custom-the-crimp-queen' && room.seats[2].characterKey === 'custom-slab-wizard');

  room.onClose(bob);
  check('a player who leaves the lobby takes their cards, and picks of them are cleared',
    !choice(room, 'custom-slab-wizard') && room.seats[2].characterKey === null && choice(room, 'custom-the-crimp-queen')
    && !room.lobby.workshop.cards.some(c => c.name === 'Kneebar Pads'));

  await say(room, ana, { type: 'select_character', characterKey: 'custom-the-crimp-queen' });
  await say(room, cy, { type: 'select_character', characterKey: 'technician' });
  await say(room, ana, { type: 'add_bot', difficulty: 'easy' });
  await say(room, ana, { type: 'start_game' });
  check('the game is created with the table\'s workshop', room.phase === 'in_progress' && room.state.content
    && room.state.content.characters['custom-the-crimp-queen'] && room.state.players[0].character.custom);
  const meta = room.events.find(e => e.kind === 'run_meta');
  check('the event log records the workshop cards in play', meta.workshop && meta.workshop.some(c => c.name === 'Chalk Line'));

  // Play it out: humans take their first legal action.
  const byName = { ana, cy };
  const conns = Object.fromEntries(room.seats.map((st, i) => [i, st && byName[st.username]]).filter(([, c]) => c));
  for (let guard = 0; guard < 5000 && room.phase === 'in_progress'; guard++) {
    const seat = room.state.currentPlayerIndex;
    if (!conns[seat]) { await room.maybePlayBot(); continue; }
    await say(room, conns[seat], { type: 'action', actionIndex: guard % getLegalActions(room.state).length });
  }
  check("the online game with workshop content plays to the end", room.phase === "completed", `phase ${room.phase}, round ${room.state.round}, player ${room.state.currentPlayerIndex}`);
  check('a game with workshop content records no telemetry, as in local play', room.recorded.length === 0, room.recorded.join());

  // The finished game replays from seed + characters + content + moves, as
  // local play does.
  const replayed = replayRecordState(buildReplayRecord(room.state, { id: 'online-test', mode: 'online' }));
  check('the online game replays identically from its replay record (with its content)', JSON.stringify(replayed) === JSON.stringify(room.state));
}

{
  // Players without Project Mode never send share_content: the printed game,
  // with telemetry, exactly as before.
  const room = makeRoom();
  const ana = join(room, 'ana');
  await say(room, ana, { type: 'select_character', characterKey: 'technician' });
  await say(room, ana, { type: 'add_bot', difficulty: 'easy' });
  await say(room, ana, { type: 'share_content', pack: null });
  await say(room, ana, { type: 'start_game' });
  check('without workshops the game has no content pack', room.state && !room.state.content);
}

const failed = results.filter(r => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} workshop checks passed`);
if (failed.length) process.exit(1);
