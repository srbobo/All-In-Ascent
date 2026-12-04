// Slack notifications — the words of the messages the telemetry server posts
// to a Slack channel (party/telemetry.js, through an incoming webhook):
//
//   shouldNotifyMatch(record)                → is this a real game worth a message?
//   matchNotification(record, { siteUrl })   → Slack payload for one finished game
//   digestNotification(records, { now, windowMs, siteUrl })
//                                            → Slack payload for the games of the
//                                              last day, or null when there were none
//
// A payload is { text, blocks }: `text` is the plain fallback Slack shows in
// notifications, `blocks` the formatted message (Block Kit, mrkdwn). Both are
// built only from match records (engine/match-record.js), and every digest
// number comes from aggregateMatches (engine/match-report.js), so Slack and
// the dashboard always agree. Server-only: not part of the browser bundle.

import { CHARACTERS } from './data.js';
import { CPU_LEVELS } from './cpu.js';
import { aggregateMatches } from './match-report.js';

export const DIGEST_WINDOW_MS = 24 * 60 * 60 * 1000;
// How many characters the digest lists.
export const DIGEST_TOP_CHARACTERS = 5;
// Slack refuses a section whose text is longer than this.
export const SLACK_TEXT_LIMIT = 3000;

// Simulator records (sim/, `npm run telemetry:sample -- --post`) are not games
// anyone played, so they get no message and stay out of the digest.
export function shouldNotifyMatch(record) {
  return !!record && record.mode !== 'sim';
}

// Slack mrkdwn treats & < > as control characters.
export function escapeSlack(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const clip = (text) => (text.length > SLACK_TEXT_LIMIT ? `${text.slice(0, SLACK_TEXT_LIMIT - 1)}…` : text);
const characterName = (key) => escapeSlack(CHARACTERS[key]?.name || key || 'Unknown climber');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// 754000 → "13 min", 4_000_000 → "1 h 7 min"; null when unknown.
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const minutes = Math.max(1, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

// "human", "Hard CPU", "Adaptive CPU (1480)".
function controllerLabel(p) {
  if (p.controller !== 'bot') return 'human';
  const level = CPU_LEVELS[p.botLevel]?.label;
  const name = level ? `${level} CPU` : 'CPU';
  return Number.isFinite(p.botRating) ? `${name} (${p.botRating})` : name;
}

// "2 humans, 1 Hard CPU" — the seats of one game, CPUs grouped by level.
function seatsLine(players) {
  const humans = players.filter(p => p.controller !== 'bot').length;
  const cpus = new Map();
  for (const p of players) {
    if (p.controller !== 'bot') continue;
    const label = CPU_LEVELS[p.botLevel]?.label || '';
    cpus.set(label, (cpus.get(label) || 0) + 1);
  }
  const parts = humans ? [plural(humans, 'human')] : [];
  for (const [label, n] of cpus) parts.push(`${n} ${label ? `${label} ` : ''}${n === 1 ? 'CPU' : 'CPUs'}`);
  return parts.join(', ');
}

function dashboardLink(siteUrl) {
  return siteUrl ? `<${String(siteUrl).replace(/\/+$/, '')}/dashboard.html|Dashboard>` : null;
}

// One finished game.
export function matchNotification(record, { siteUrl = null } = {}) {
  const players = [...(record.players || [])].sort((a, b) => a.placement - b.placement);
  const winner = players.find(p => p.won) || null;
  const game = `${record.playerCount}-player ${record.mode} game`;
  const headline = winner
    ? `*${characterName(winner.characterKey)}* won a ${game}`
    : `A ${game} ended with no winner${record.endReason ? ` (${escapeSlack(record.endReason)})` : ''}`;

  const standings = players.map(p => {
    const milestones = plural(p.final?.milestonesCompleted ?? 0, 'milestone');
    return `${p.placement}. ${characterName(p.characterKey)}: Level ${p.final?.level ?? '?'}, ${milestones} (${controllerLabel(p)})`;
  }).join('\n');

  const facts = [
    plural(record.rounds, 'round'),
    formatDuration(record.durationMs),
    seatsLine(players),
    record.engineVersion ? `engine v${escapeSlack(record.engineVersion)}` : null,
    record.id ? `\`${escapeSlack(record.id)}\`` : null,
    dashboardLink(siteUrl),
  ].filter(Boolean).join(' · ');

  const plain = winner
    ? `${CHARACTERS[winner.characterKey]?.name || winner.characterKey} won a ${game} in ${plural(record.rounds, 'round')}.`
    : `A ${game} ended with no winner.`;

  return {
    text: plain,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: clip(`🧗 ${headline}`) } },
      { type: 'section', text: { type: 'mrkdwn', text: clip(standings || '_No players recorded._') } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: clip(facts) }] },
    ],
  };
}

// The real games (no simulator records) that finished in the window ending at
// `now`, and the dashboard's report of them. Records from a browser whose
// clock runs ahead (finishedAt after `now`) wait for a later digest.
export function digestReport(records, { now, windowMs = DIGEST_WINDOW_MS } = {}) {
  const real = records.filter(r => shouldNotifyMatch(r) && !(r.finishedAt > now));
  return {
    window: aggregateMatches(real, { since: now - windowMs, playerCount: 'all' }),
    allTime: aggregateMatches(real, { playerCount: 'all' }),
  };
}

// The characters who played in the window, most wins first (ties: higher
// fair-share win index, then more games), at most DIGEST_TOP_CHARACTERS.
export function digestTopCharacters(report) {
  return report.characters
    .filter(c => c.games > 0)
    .sort((a, b) => b.wins - a.wins || (b.winIndex ?? 0) - (a.winIndex ?? 0) || b.games - a.games)
    .slice(0, DIGEST_TOP_CHARACTERS);
}

// The games of the last day (windowMs ending at `now`); null when none.
export function digestNotification(records, { now, windowMs = DIGEST_WINDOW_MS, siteUrl = null } = {}) {
  const { window: report, allTime } = digestReport(records, { now, windowMs });
  const o = report.overview;
  if (!o.games) return null;

  const hours = Math.round(windowMs / 3600000);
  const period = hours === 24 ? 'the last 24 hours' : `the last ${plural(hours, 'hour')}`;
  const modes = Object.entries(o.byMode).sort((a, b) => b[1] - a[1]).map(([m, n]) => `${n} ${escapeSlack(m)}`).join(', ');
  const duration = formatDuration(o.medianDurationMs);
  const summary = [
    `*${plural(o.games, 'game')}* (${modes})`,
    `${plural(o.humanSeats, 'human seat')}, ${plural(o.botSeats, 'CPU seat')}`,
    `${o.avgRounds === null ? '?' : o.avgRounds.toFixed(1)} rounds on average${duration ? `, median length ${duration}` : ''}`,
  ].join('\n');

  const top = digestTopCharacters(report).map((c, i) => {
    const index = c.winIndex === null ? '' : `, win index ${c.winIndex.toFixed(2)}`;
    return `${i + 1}. ${characterName(c.key)}: ${c.wins}/${plural(c.games, 'game')} won${index}`;
  }).join('\n');

  const footer = [`All time: ${plural(allTime.overview.games, 'game')}`, dashboardLink(siteUrl)].filter(Boolean).join(' · ');

  return {
    text: `All In Ascent: ${plural(o.games, 'game')} finished in ${period}.`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: clip(`📊 *All In Ascent: ${period}*\n${summary}`) } },
      { type: 'section', text: { type: 'mrkdwn', text: clip(`*Climbers*\n${top}`) } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: clip(footer) }] },
    ],
  };
}
