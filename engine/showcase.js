// The community showcase: player-made cards the designer has approved.
//
// The path a card takes:
//   1. A player submits a workshop card (project.html). The submissions party
//      (party/submissions.js) stores it and, when GITHUB_ISSUES_TOKEN is set,
//      files it as a GitHub issue built by submissionIssue(): a readable
//      summary for review plus the submission JSON in a fenced block.
//   2. The designer reviews the issue and adds the APPROVE_LABEL label. The
//      GitHub Action (.github/workflows/showcase.yml) runs
//      engine/build-showcase.js --publish, which reads the issue back with
//      parseSubmissionIssue(), checks the card against this engine, writes
//      showcase/<kind dir>/<id>.json (showcaseEntry) and regenerates the
//      index, then opens a pull request.
//   3. Merged and deployed, showcase.html lists every card from the index
//      (showcase/index.js, a classic script so the page works from file://)
//      and adds any of them to the player's workshop, to play locally or
//      bring to an online table.
//
// Everything here is pure; the Node build script and the Worker use it, and
// the browser bundle exposes it on window.AscentEngine.

import {
  CONTENT_KINDS, validateSubmission, compileCharacter, compileRoute, compileGear, describeRules, slugKey,
} from './content.js';

export const SHOWCASE_SCHEMA = 'aia-showcase/1';
export const SUBMISSION_LABEL = 'submission';
export const APPROVE_LABEL = 'showcase-approved';
export const KIND_DIRS = Object.freeze({ character: 'characters', route: 'routes', gear: 'gear' });
export const KIND_LABELS = Object.freeze({ character: 'Climber', route: 'Route', gear: 'Gear' });
const AREA_LABELS = { bouldering: 'Bouldering', topRope: 'Top Rope', leadClimbing: 'Lead' };
const BLOCK_TAG = 'aia-submission';

export function compileCard(kind, definition) {
  if (kind === 'character') return compileCharacter(definition);
  if (kind === 'route') return compileRoute(definition);
  if (kind === 'gear') return compileGear(definition);
  return { ok: false, errors: [{ path: 'kind', message: `unknown kind "${kind}"` }], value: null };
}

// One line of what a card does, from its compiled value.
export function cardSummary(kind, value) {
  if (!value) return '';
  if (kind === 'route') {
    return `${AREA_LABELS[value.area] || value.area} · ${value.grade} · ${value.routeType} · STR ${value.strength} TEC ${value.technique} FOC ${value.focus} FLX ${value.flexibility} · ${value.time} Time, ${value.endurance} END · ${(value.rollEffect || []).length} dice${value.tag ? ` · ${value.tag}` : ''}`;
  }
  const rules = describeRules(value.rules || []) || 'No special rules.';
  if (kind === 'gear') return `${value.category} · ${value.gritCost} Grit · level ${value.prerequisiteLevel}+ · ${rules}`;
  const s = value.startingStats || {};
  return `STR ${s.strength} TEC ${s.technique} FOC ${s.focus} FLX ${s.flexibility} · ${value.startingEndurance} END · ${rules}`;
}

// =============================================================================
// THE GITHUB ISSUE
// =============================================================================

// A player's text, safe to show in markdown: one line, no @mentions (a zero
// width space after @ stops GitHub notifying anyone), markdown and HTML
// characters escaped.
export function plainMarkdown(s, max = 500) {
  return String(s ?? '')
    .slice(0, max)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\\`*_{}[\]()#+!|~]/g, c => `\\${c}`)
    .replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/@/g, '@\u200b')
    .trim();
}

// A code fence longer than any run of backticks inside the text.
function fenceFor(text) {
  const runs = String(text).match(/`+/g) || [];
  return '`'.repeat(Math.max(3, ...runs.map(r => r.length + 1)));
}

// The issue the submissions party files for a submission:
// { title, body, labels }. The body ends with the submission as JSON, which
// parseSubmissionIssue reads back (so the designer may correct it in the
// issue before approving).
export function submissionIssue(sub) {
  const compiled = compileCard(sub.kind, sub.definition);
  const name = (compiled.value && compiled.value.name) || (sub.definition && sub.definition.name) || '(unnamed)';
  const author = sub.author ? plainMarkdown(sub.author, 40) : 'anonymous';
  const kindLabel = KIND_LABELS[sub.kind] || sub.kind;
  const title = `${kindLabel}: ${String(name).replace(/[\r\n]+/g, ' ').replace(/@/g, '@\u200b')} by ${String(sub.author || 'anonymous').replace(/[\r\n]+/g, ' ').replace(/@/g, '@\u200b')}`.slice(0, 200);
  const json = JSON.stringify(sub, null, 2);
  const fence = fenceFor(json);
  const lines = [
    `A player sent this ${kindLabel.toLowerCase()} from the Project Mode workshop.`,
    '',
    '| | |',
    '|---|---|',
    `| Kind | ${kindLabel} |`,
    `| Name | ${plainMarkdown(name, 60)} |`,
    `| From | ${author} |`,
    `| Rules engine | ${plainMarkdown(sub.engineVersion, 20)} |`,
    `| Submission | \`${String(sub.id).replace(/`/g, '')}\` |`,
    '',
    `**What it does:** ${compiled.ok ? plainMarkdown(cardSummary(sub.kind, compiled.value), 2000) : `does not compile: ${plainMarkdown(compiled.errors[0].message)}`}`,
    '',
  ];
  if (sub.definition && sub.definition.description) lines.push(`**Description:** ${plainMarkdown(sub.definition.description, 240)}`, '');
  if (sub.note) lines.push('**Note from the player:**', '', `> ${plainMarkdown(sub.note, 500)}`, '');
  lines.push(
    `To publish it on the community showcase, add the \`${APPROVE_LABEL}\` label: a GitHub Action checks the card against the current rules engine and opens a pull request that adds it to \`showcase/\`. You may edit the JSON below first. To turn it down, close the issue.`,
    '',
    '<details><summary>Card definition (read by the Action)</summary>',
    '',
    `${fence}json ${BLOCK_TAG}`,
    json,
    fence,
    '',
    '</details>',
  );
  return { title, body: lines.join('\n'), labels: [SUBMISSION_LABEL] };
}

// The submission inside an issue body: { ok, submission } or { ok: false, error }.
export function parseSubmissionIssue(body) {
  const m = String(body || '').match(new RegExp(`^(\`{3,})json ${BLOCK_TAG}[ \\t]*\\r?\\n([\\s\\S]*?)\\r?\\n\\1[ \\t]*$`, 'm'));
  if (!m) return { ok: false, error: `no \`json ${BLOCK_TAG}\` block in the issue` };
  let sub;
  try { sub = JSON.parse(m[2]); } catch (e) { return { ok: false, error: `the card definition is not valid JSON: ${e.message}` }; }
  const problem = validateSubmission(sub);
  if (problem) return { ok: false, error: `the card cannot be published: ${problem}` };
  return { ok: true, submission: sub };
}

// =============================================================================
// SHOWCASE ENTRIES AND THE INDEX
// =============================================================================

// The file id of a card: a climber's key without "custom-", else its name as
// a slug.
export function showcaseId(kind, value) {
  const key = kind === 'character' ? value.key : slugKey(value.name);
  return key.replace(/^custom-/, '');
}

export function showcasePath(entry) {
  return `${KIND_DIRS[entry.kind]}/${entry.id}.json`;
}

// The record stored at showcase/<kind dir>/<id>.json for an approved
// submission. `issue` is the GitHub issue number, `approvedAt` a date string.
export function showcaseEntry(sub, { issue = null, approvedAt = null } = {}) {
  const compiled = compileCard(sub.kind, sub.definition);
  if (!compiled.ok) throw new Error(`does not compile: ${compiled.errors[0].message}`);
  return {
    schema: SHOWCASE_SCHEMA,
    id: showcaseId(sub.kind, compiled.value),
    kind: sub.kind,
    name: compiled.value.name,
    author: sub.author || null,
    note: sub.note || null,
    engineVersion: sub.engineVersion,
    submissionId: sub.id,
    issue,
    approvedAt,
    definition: sub.definition,
  };
}

// Null when the entry is well-formed and its card compiles with this engine,
// else the reason.
export function validateShowcaseEntry(entry) {
  if (!entry || typeof entry !== 'object') return 'not an object';
  if (entry.schema !== SHOWCASE_SCHEMA) return 'unknown schema';
  if (!CONTENT_KINDS.includes(entry.kind)) return 'bad kind';
  if (typeof entry.id !== 'string' || !/^[a-z0-9-]{1,40}$/.test(entry.id)) return 'bad id';
  const compiled = compileCard(entry.kind, entry.definition);
  if (!compiled.ok) return `does not compile: ${compiled.errors[0].path}: ${compiled.errors[0].message}`;
  if (compiled.value.name !== entry.name) return `name "${entry.name}" does not match the card ("${compiled.value.name}")`;
  if (showcaseId(entry.kind, compiled.value) !== entry.id) return `id "${entry.id}" does not match the card`;
  return null;
}

// Why `entry` cannot join `entries`, or null. Two cards of a kind may not
// share a name (the game would refuse them together); the same issue may
// replace its own earlier entry.
export function showcaseConflict(entries, entry) {
  const clash = entries.find(e => e.kind === entry.kind && (e.id === entry.id || e.name.toLowerCase() === entry.name.toLowerCase()));
  if (!clash) return null;
  if (clash.issue != null && clash.issue === entry.issue) return null;
  return `the showcase already has a ${KIND_LABELS[entry.kind].toLowerCase()} called "${clash.name}"${clash.issue != null ? ` (issue #${clash.issue})` : ''}`;
}

const KIND_ORDER = { character: 0, route: 1, gear: 2 };

// Every entry, in a stable order (climbers, routes, gear; then by name).
export function buildShowcaseIndex(entries) {
  const cards = [...entries].sort((a, b) => (KIND_ORDER[a.kind] - KIND_ORDER[b.kind]) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { schema: SHOWCASE_SCHEMA, cards };
}

// showcase/index.js: the index as a classic script (window.AIA_SHOWCASE).
export function showcaseIndexScript(index) {
  return '// Generated by engine/build-showcase.js from showcase/*/*.json — do not edit.\n'
    + `window.AIA_SHOWCASE = ${JSON.stringify(index, null, 1)};\n`;
}
