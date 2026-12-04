// Tests for the Slack messages (engine/notify.js): the per-game message is
// worded from a real finished game's match record, and every digest number is
// the dashboard's (aggregateMatches) for the same window.
//
// Run:  npm run test:engine  (runs all engine tests in sequence)

import { createGame } from './state.js';
import { getLegalActions, applyAction } from './engine.js';
import { buildMatchRecord } from './match-record.js';
import { aggregateMatches } from './match-report.js';
import { GRIT_RULES } from './helpers.js';
import { CHARACTERS } from './data.js';
import {
  shouldNotifyMatch, matchNotification, digestNotification, digestReport, digestTopCharacters,
  escapeSlack, formatDuration, DIGEST_WINDOW_MS, SLACK_TEXT_LIMIT,
} from './notify.js';
import { createPlannerAgent } from '../sim/agents/planner.js';

const results = [];
function check(label, cond, detail) {
  results.push({ label, pass: !!cond });
  console.log(`${cond ? '✓' : '✗'} ${label}${!cond && detail ? ` — ${detail}` : ''}`);
}

async function playToEnd(seed, characterKeys) {
  let { state } = createGame({ seed, characterKeys, rules: GRIT_RULES });
  const agents = characterKeys.map((_, i) => createPlannerAgent({ seed: seed + i }));
  for (let i = 0; i < 4000 && !state.gameEnded; i++) {
    const legal = getLegalActions(state);
    const { actionIndex } = await agents[state.currentPlayerIndex].chooseAction({ state, legalActions: legal });
    ({ state } = applyAction(state, legal[actionIndex]));
  }
  return state;
}

const allText = (payload) => [payload.text, ...payload.blocks.flatMap(b => (b.text ? [b.text.text] : (b.elements || []).map(e => e.text)))].join('\n');
const blockTexts = (payload) => payload.blocks.flatMap(b => (b.text ? [b.text.text] : (b.elements || []).map(e => e.text)));

// ---------------------------------------------------------------------------
// One finished game
// ---------------------------------------------------------------------------
const keys = ['ironLung', 'routeReader', 'freeSolo'];
const state = await playToEnd(21, keys);
check('game finished', state.gameEnded);
const seats = [{ controller: 'human' }, { controller: 'bot', botLevel: 'hard' }, { controller: 'bot', botLevel: 'adaptive', botRating: 1480 }];
const NOW = Date.UTC(2026, 11, 4, 14, 0, 0);
const record = buildMatchRecord(state, { id: 'online-abc', mode: 'online', startedAt: NOW - 3600000 - 13 * 60000, finishedAt: NOW - 3600000, seats });
const winner = record.players.find(p => p.won);
const msg = matchNotification(record, { siteUrl: 'https://example.test/' });
const text = allText(msg);

check('real games are notified, simulator records are not',
  shouldNotifyMatch(record) && shouldNotifyMatch({ ...record, mode: 'local' }) && !shouldNotifyMatch({ ...record, mode: 'sim' }) && !shouldNotifyMatch(null));
check('message is a Slack payload: fallback text plus blocks',
  typeof msg.text === 'string' && msg.text.length > 0 && Array.isArray(msg.blocks) && msg.blocks.length === 3);
check('names the winner and the game', msg.text === `${CHARACTERS[winner.characterKey].name} won a 3-player online game in ${record.rounds} rounds.`
  && blockTexts(msg)[0] === `🧗 *${CHARACTERS[winner.characterKey].name}* won a 3-player online game`, msg.text);
const standings = blockTexts(msg)[1].split('\n');
check('lists every climber by placement with Level and milestones',
  standings.length === 3 && record.players.every(p => standings[p.placement - 1]
    === `${p.placement}. ${CHARACTERS[p.characterKey].name}: Level ${p.final.level}, ${p.final.milestonesCompleted} milestone${p.final.milestonesCompleted === 1 ? '' : 's'} (${['human', 'Hard CPU', 'Adaptive CPU (1480)'][p.seat - 1]})`),
  standings.join(' | '));
const facts = blockTexts(msg)[2];
check('context line: rounds, length, seats, version, id and dashboard link',
  facts.includes(`${record.rounds} rounds`) && facts.includes('13 min') && facts.includes('1 human, 1 Hard CPU, 1 Adaptive CPU')
  && facts.includes(`engine v${record.engineVersion}`) && facts.includes('`online-abc`')
  && facts.includes('<https://example.test/dashboard.html|Dashboard>'), facts);
check('no dashboard link without a site URL', !allText(matchNotification(record)).includes('dashboard.html'));
check('a game without a winner says so', matchNotification({ ...record, endReason: 'forfeit', players: record.players.map(p => ({ ...p, won: false })) }).text
  === 'A 3-player online game ended with no winner.');
check('every block fits Slack\'s limit', blockTexts(msg).every(t => t.length <= SLACK_TEXT_LIMIT));
check('message does not contain raw control characters', !/[<>]/.test(text.replace(/<https:\/\/example\.test\/dashboard\.html\|Dashboard>/, '')));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
check('escapeSlack escapes & < >', escapeSlack('a & <b>') === 'a &amp; &lt;b&gt;');
check('formatDuration', formatDuration(754000) === '13 min' && formatDuration(4020000) === '1 h 7 min'
  && formatDuration(3600000) === '1 h' && formatDuration(10000) === '1 min' && formatDuration(null) === null && formatDuration(0) === null);
const long = matchNotification({ ...record, id: 'x'.repeat(5000) });
check('long text is clipped to the limit', blockTexts(long).every(t => t.length <= SLACK_TEXT_LIMIT));

// ---------------------------------------------------------------------------
// Digest
// ---------------------------------------------------------------------------
const state2 = await playToEnd(22, ['technician', 'sprinter']);
const at = (id, mode, finishedAt, s = state2, seatList = [{ controller: 'human' }, { controller: 'human' }]) =>
  buildMatchRecord(s, { id, mode, startedAt: finishedAt - 600000, finishedAt, seats: seatList });
const records = [
  record,                                         // online, 1 h ago
  at('local-1', 'local', NOW - 2 * 3600000),      // local, 2 h ago
  at('local-2', 'local', NOW - 20 * 3600000),     // local, 20 h ago
  at('local-old', 'local', NOW - 30 * 3600000),   // yesterday's digest
  at('sim-1', 'sim', NOW - 3600000),              // simulator: never counted
  at('local-future', 'local', NOW + 3600000),     // clock ahead: a later digest
];
const digest = digestNotification(records, { now: NOW, siteUrl: 'https://example.test' });
const expected = aggregateMatches([record, records[1], records[2]], { playerCount: 'all' });
const { window: report, allTime } = digestReport(records, { now: NOW });
check('digest window is the last 24 hours', DIGEST_WINDOW_MS === 864e5);
check('digest report equals the dashboard\'s report of the same games',
  JSON.stringify(report.overview) === JSON.stringify({ ...expected.overview, totalGames: 4 })
  && JSON.stringify(report.characters) === JSON.stringify(expected.characters), JSON.stringify(report.overview));
check('all-time count leaves out simulator and future records', allTime.overview.games === 4);
const [summary, climbers, footer] = blockTexts(digest);
check('digest headline and fallback', digest.text === 'All In Ascent: 3 games finished in the last 24 hours.'
  && summary.startsWith('📊 *All In Ascent: the last 24 hours*\n*3 games* (2 local, 1 online)'), summary);
check('digest seats and rounds come from the report',
  summary.includes(`${expected.overview.humanSeats} human seats, ${expected.overview.botSeats} CPU seats`)
  && summary.includes(`${expected.overview.avgRounds.toFixed(1)} rounds on average`)
  && summary.includes(`median length ${formatDuration(expected.overview.medianDurationMs)}`), summary);
const top = digestTopCharacters(report);
check('digest lists the characters who played, most wins first',
  top.length === 5 && top.every(c => c.games > 0) && top.every((c, i) => i === 0 || top[i - 1].wins >= c.wins)
  && climbers.split('\n').length === 6
  && climbers.split('\n')[1] === `1. ${CHARACTERS[top[0].key].name}: ${top[0].wins}/${top[0].games} game${top[0].games === 1 ? '' : 's'} won, win index ${top[0].winIndex.toFixed(2)}`, climbers);
check('digest footer: all-time total and dashboard link', footer === 'All time: 4 games · <https://example.test/dashboard.html|Dashboard>', footer);
check('no games in the window → no digest',
  digestNotification(records, { now: NOW + 10 * DIGEST_WINDOW_MS }) === null && digestNotification([], { now: NOW }) === null);
check('simulator-only window → no digest', digestNotification([records[4]], { now: NOW }) === null);
check('a shorter window counts fewer games', digestNotification(records, { now: NOW, windowMs: 3 * 3600000 }).text
  === 'All In Ascent: 2 games finished in the last 3 hours.');

// ---------------------------------------------------------------------------
const failed = results.filter(r => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} notify checks passed`);
if (failed.length) process.exit(1);
