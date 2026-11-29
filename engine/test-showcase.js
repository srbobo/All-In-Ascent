// Tests for the community showcase (engine/showcase.js, engine/build-showcase.js)
// and for merging several players' workshops at one table
// (content.js mergeContentPacks, used by online play).
//
// Run:  npm run test:engine  (runs all engine tests in sequence)

import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  submissionIssue, parseSubmissionIssue, showcaseEntry, showcasePath, validateShowcaseEntry, showcaseConflict,
  buildShowcaseIndex, showcaseIndexScript, plainMarkdown, cardSummary, compileCard, SHOWCASE_SCHEMA, APPROVE_LABEL, SUBMISSION_LABEL,
} from './showcase.js';
import { mergeContentPacks, compileContentPack, SUBMISSION_SCHEMA, CONTENT_SCHEMA, LIMITS } from './content.js';
import { createGame } from './state.js';
import { getLegalActions, applyAction, isTerminal } from './engine.js';
import { GRIT_RULES } from './helpers.js';
import { ENGINE_VERSION_STRING } from './version.js';

const results = [];
function check(label, cond, detail) {
  results.push({ label, pass: !!cond });
  console.log(`${cond ? '✓' : '✗'} ${label}${!cond && detail ? ` — ${detail}` : ''}`);
}

const CRIMP = {
  name: 'The Crimp Queen', archetype: 'Finger strength', description: 'Tiny holds, no problem.', portrait: 'sprinter', accent: 'teal',
  startingStats: { strength: 18, technique: 20, focus: 16, flexibility: 14 }, startingEndurance: 95,
  growth: { strength: 2.5, technique: 3, focus: 2, flexibility: 2, endurance: 6 },
  rules: [{ when: [{ type: 'holdFeature', value: 'Crimp' }], then: [{ type: 'statBonus', stat: 'technique', amount: 4 }] }],
};
const CHALK = {
  name: 'Chalk Line', area: 'bouldering', grade: 'V2', strength: 24, technique: 28, focus: 24, flexibility: 20, time: 2, endurance: 18,
  xpSuccess: 40, xpFail: 15, rollEffect: [{ stat: 'technique', modifier: -1 }], routeType: 'Vertical', holdFeatures: ['Crimp'], moveFeatures: [], tag: 'Pinch/Crimp',
};
const PADS = {
  name: 'Kneebar Pads', category: 'Specialized Gear', cost: 110, gritCost: 4, description: 'Rest on the roof.',
  rules: [{ when: [], then: [{ type: 'maxEndurance', amount: 10 }] }],
};
const sub = (kind, definition, extra = {}) => ({
  schema: SUBMISSION_SCHEMA, id: `sub-${kind}-test01`, kind, engineVersion: ENGINE_VERSION_STRING,
  author: 'ana', note: 'my first climber', submittedAt: 1700000000000, definition, ...extra,
});

// =============================================================================
// The GitHub issue
// =============================================================================
{
  const s = sub('character', CRIMP);
  const issue = submissionIssue(s);
  check('the issue is titled with the kind, the name and the author', issue.title === 'Climber: The Crimp Queen by ana', issue.title);
  check('the issue is labelled for the review queue', issue.labels.length === 1 && issue.labels[0] === SUBMISSION_LABEL);
  check('the issue says what the card does', issue.body.includes('On routes with Crimp: \\+4 Technique') || issue.body.includes('+4 Technique'), issue.body);
  check('the issue tells the designer how to approve', issue.body.includes(APPROVE_LABEL));
  const back = parseSubmissionIssue(issue.body);
  check('the submission reads back from the issue unchanged', back.ok && JSON.stringify(back.submission) === JSON.stringify(s), back.error);

  for (const [kind, def] of [['route', CHALK], ['gear', PADS]]) {
    const r = parseSubmissionIssue(submissionIssue(sub(kind, def)).body);
    check(`a ${kind} submission round-trips through its issue`, r.ok && r.submission.kind === kind && r.submission.definition.name === def.name, r.error);
  }

  // A player's text cannot ping people, inject markup or close the code fence.
  const nasty = sub('character', { ...CRIMP, description: '<img src=x> @octocat' }, { author: '@octocat', note: 'see [this](http://x) ```` and\n# heading @team' });
  const nb = submissionIssue(nasty).body;
  const outsideFence = nb.slice(0, nb.indexOf('<details>'));
  check('@mentions in player text are broken so nobody is notified', !/@[A-Za-z]/.test(outsideFence) && !/@[A-Za-z]/.test(submissionIssue(nasty).title), outsideFence);
  check('markdown and HTML in player text are escaped', !outsideFence.includes('<img') && outsideFence.includes('\\[this\\]') && !/\n# heading/.test(outsideFence));
  const nr = parseSubmissionIssue(nb);
  check('backticks in player text do not break the card block', nr.ok && nr.submission.note === nasty.note, nr.error);
  check('plainMarkdown keeps text on one line', plainMarkdown('a\nb\r\nc') === 'a b c');

  check('an issue without the card block is refused', /no `json aia-submission` block/.test(parseSubmissionIssue('hello').error));
  const broken = issue.body.replace('"schema"', 'schema');
  check('an issue whose card JSON was broken by an edit is refused', /not valid JSON/.test(parseSubmissionIssue(broken).error));
  const unfit = issue.body.replace('"strength": 18', '"strength": 99');
  check('an issue edited into a card that does not compile is refused with the reason', /does not compile/.test(parseSubmissionIssue(unfit).error));
  const tweaked = parseSubmissionIssue(issue.body.replace('"amount": 4', '"amount": 3'));
  check('the designer may correct the card in the issue before approving', tweaked.ok && tweaked.submission.definition.rules[0].then[0].amount === 3);
  check('a card that does not compile is still filed, saying why', /does not compile/.test(submissionIssue(sub('character', { ...CRIMP, startingEndurance: 1 })).body));
}

// =============================================================================
// Showcase entries and the index
// =============================================================================
{
  const e = showcaseEntry(sub('character', CRIMP), { issue: 7, approvedAt: '2026-11-29' });
  check('a climber entry is keyed by its climber key', e.id === 'the-crimp-queen' && showcasePath(e) === 'characters/the-crimp-queen.json', showcasePath(e));
  check('an entry keeps the author, the issue and the definition', e.schema === SHOWCASE_SCHEMA && e.author === 'ana' && e.issue === 7 && e.definition === CRIMP);
  check('a valid entry validates', validateShowcaseEntry(e) === null, validateShowcaseEntry(e));
  check('an entry whose card no longer compiles is caught', /does not compile/.test(validateShowcaseEntry({ ...e, definition: { ...CRIMP, startingEndurance: 1 } })));
  check('an entry renamed by hand is caught', /does not match/.test(validateShowcaseEntry({ ...e, name: 'Someone Else' })));
  const route = showcaseEntry(sub('route', CHALK), { issue: 8 });
  const gear = showcaseEntry(sub('gear', PADS), { issue: 9 });
  check('route and gear entries are named by slug', showcasePath(route) === 'routes/chalk-line.json' && showcasePath(gear) === 'gear/kneebar-pads.json');

  check('a second card of a kind under a taken name is refused', /already has a climber called "The Crimp Queen"/.test(showcaseConflict([e], { ...e, issue: 11 })));
  check('the same issue may replace its own card', showcaseConflict([e], { ...e }) === null);
  check('a route may share a climber\'s name', showcaseConflict([e], { ...route, name: 'The Crimp Queen' }) === null);

  const index = buildShowcaseIndex([gear, route, e]);
  check('the index lists climbers, then routes, then gear', index.cards.map(c => c.kind).join() === 'character,route,gear');
  const script = showcaseIndexScript(index);
  const win = {};
  new Function('window', script)(win);
  check('the index script defines window.AIA_SHOWCASE', win.AIA_SHOWCASE && win.AIA_SHOWCASE.cards.length === 3);
  check('cardSummary words each kind', /STR 18/.test(cardSummary('character', compileCard('character', CRIMP).value))
    && /Bouldering · V2/.test(cardSummary('route', compileCard('route', CHALK).value))
    && /4 Grit/.test(cardSummary('gear', compileCard('gear', PADS).value)));
}

// =============================================================================
// build-showcase.js --publish, as the GitHub Action runs it
// =============================================================================
{
  const here = dirname(fileURLToPath(import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), 'aia-showcase-'));
  const dir = join(tmp, 'showcase');
  mkdirSync(dir);
  const run = (...args) => spawnSync(process.execPath, [join(here, 'build-showcase.js'), ...args], { env: { ...process.env, SHOWCASE_DIR: dir, GITHUB_OUTPUT: join(tmp, 'out') }, encoding: 'utf8' });
  const bodyFile = join(tmp, 'issue.md');
  writeFileSync(bodyFile, submissionIssue(sub('character', CRIMP)).body);
  const r = run('--publish', '--issue=12', `--body-file=${bodyFile}`, '--approved-at=2026-11-29');
  check('--publish writes the card and the index', r.status === 0 && existsSync(join(dir, 'characters', 'the-crimp-queen.json')) && existsSync(join(dir, 'index.js')), r.stderr);
  check('--publish reports the file for the pull request', readFileSync(join(tmp, 'out'), 'utf8').includes('file=showcase/characters/the-crimp-queen.json'));
  check('the published showcase passes --check', run('--check').status === 0);

  writeFileSync(bodyFile, submissionIssue(sub('character', { ...CRIMP, description: 'copycat' }, { id: 'sub-character-other1' })).body);
  const dup = run('--publish', '--issue=13', `--body-file=${bodyFile}`);
  check('--publish refuses a second climber with a taken name, saying why', dup.status === 1 && readFileSync(join(tmp, 'out'), 'utf8').includes('error=the showcase already has a climber'), dup.stderr);

  writeFileSync(bodyFile, submissionIssue(sub('character', { ...CRIMP, name: 'The Crimp Empress' })).body);
  const renamed = run('--publish', '--issue=12', `--body-file=${bodyFile}`);
  check('approving the same issue again replaces its card', renamed.status === 0
    && readdirSync(join(dir, 'characters')).join() === 'the-crimp-empress.json' && run('--check').status === 0, renamed.stderr);

  writeFileSync(join(dir, 'characters', 'the-crimp-empress.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, 'characters', 'the-crimp-empress.json'), 'utf8')), definition: { ...CRIMP, name: 'The Crimp Empress', startingEndurance: 1 } }));
  check('--check fails when a published card no longer compiles', run('--check').status === 1);
  rmSync(tmp, { recursive: true, force: true });
}

// =============================================================================
// Several workshops at one table (online play)
// =============================================================================
{
  const anaPack = { schema: CONTENT_SCHEMA, characters: [CRIMP], routes: [CHALK], gear: [] };
  const bobPack = { schema: CONTENT_SCHEMA, characters: [CRIMP, { ...CRIMP, name: 'Slab Wizard', description: 'balance' }], routes: [], gear: [PADS] };
  const m = mergeContentPacks([{ owner: 'ana', pack: anaPack }, { owner: 'bob', pack: bobPack }]);
  check('the table gets every player\'s cards', m.pack.characters.length === 2 && m.pack.routes.length === 1 && m.pack.gear.length === 1);
  check('the same card brought twice is kept once, with no complaint', m.dropped.length === 0 && m.cards.filter(c => c.name === 'The Crimp Queen').length === 1);
  check('each card says who brought it', m.cards.find(c => c.name === 'Slab Wizard').owner === 'bob' && m.cards.find(c => c.name === 'The Crimp Queen').owner === 'ana');
  check('a merged pack compiles', compileContentPack(m.pack).ok);

  const clash = mergeContentPacks([{ owner: 'ana', pack: anaPack }, { owner: 'cy', pack: { characters: [{ ...CRIMP, startingEndurance: 110 }] } }]);
  check('a different card under a name the table has is left out, saying why', clash.pack.characters.length === 1 && clash.dropped.length === 1
    && clash.dropped[0].owner === 'cy' && /different "The Crimp Queen"/.test(clash.dropped[0].reason));

  const bad = mergeContentPacks([{ owner: 'dee', pack: { characters: [{ ...CRIMP, startingEndurance: 1 }] } }, { owner: 'ana', pack: anaPack }]);
  check('a workshop that does not compile is left out whole', bad.dropped[0].owner === 'dee' && bad.dropped[0].kind === 'pack' && bad.pack.characters.length === 1);

  const many = Array.from({ length: LIMITS.charactersPerPack }, (_, i) => ({ ...CRIMP, name: `Climber ${String.fromCharCode(65 + i)}` }));
  const full = mergeContentPacks([{ owner: 'ana', pack: { characters: many } }, { owner: 'bob', pack: { characters: [{ ...CRIMP, name: 'One Too Many' }] } }]);
  check('cards past the pack limits are left out, saying why', full.pack.characters.length === LIMITS.charactersPerPack && /already has 8 workshop climbers/.test(full.dropped[0].reason), JSON.stringify(full.dropped));
  check('no workshops make an empty pack', mergeContentPacks([]).cards.length === 0);

  // A game from the merged pack plays to the end and replays from its seed.
  const keys = ['custom-the-crimp-queen', 'custom-slab-wizard'];
  const play = () => {
    let { state } = createGame({ seed: 4242, characterKeys: keys, rules: GRIT_RULES, content: m.pack });
    for (let i = 0; i < 4000 && !isTerminal(state).done; i++) {
      const legal = getLegalActions(state);
      state = applyAction(state, legal[(i * 7) % legal.length]).state;
    }
    return state;
  };
  const a = play();
  check('a game with two players\' climbers plays to the end', isTerminal(a).done && a.players.every(p => p.character.custom));
  check('it replays identically from seed, climbers and the merged pack', JSON.stringify(a) === JSON.stringify(play()));
}

const failed = results.filter(r => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} showcase checks passed`);
if (failed.length) process.exit(1);
