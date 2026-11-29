// The community showcase on disk: showcase/<characters|routes|gear>/<id>.json,
// one approved card each (engine/showcase.js showcaseEntry), and
// showcase/index.js, the generated index showcase.html loads.
//
//   node engine/build-showcase.js           check every card, regenerate showcase/index.js
//   node engine/build-showcase.js --check   exit 1 if a card no longer compiles or the index is stale
//   node engine/build-showcase.js --publish --issue=<n> --body-file=<path> [--approved-at=<YYYY-MM-DD>]
//       read an approved GitHub issue (submissionIssue format), check the card,
//       write its file and regenerate the index. The GitHub Action
//       (.github/workflows/showcase.yml) runs this when the designer labels an
//       issue `showcase-approved`. Writes `file`, `name`, `kind` (or `error`)
//       to $GITHUB_OUTPUT when set.
//
// --check runs in `npm test` (data:check): a rule change that breaks a
// published card fails the build instead of the showcase.

import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync, appendFileSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  KIND_DIRS, parseSubmissionIssue, showcaseEntry, showcasePath, validateShowcaseEntry, showcaseConflict,
  buildShowcaseIndex, showcaseIndexScript,
} from './showcase.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// SHOWCASE_DIR points it elsewhere (engine/test-showcase.js publishes into a temp folder).
const dir = process.env.SHOWCASE_DIR || join(root, 'showcase');
const indexPath = join(dir, 'index.js');
const arg = (name) => {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};

function readEntries() {
  const entries = [];
  const problems = [];
  for (const [kind, sub] of Object.entries(KIND_DIRS)) {
    const d = join(dir, sub);
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d).filter(n => n.endsWith('.json')).sort()) {
      const rel = `${sub}/${f}`;
      let entry;
      try { entry = JSON.parse(readFileSync(join(d, f), 'utf8')); } catch (e) { problems.push(`${rel}: not JSON (${e.message})`); continue; }
      const problem = validateShowcaseEntry(entry);
      if (problem) { problems.push(`${rel}: ${problem}`); continue; }
      if (entry.kind !== kind) { problems.push(`${rel}: a ${entry.kind} card in the ${sub} folder`); continue; }
      if (showcasePath(entry) !== rel) { problems.push(`${rel}: should be named ${showcasePath(entry)}`); continue; }
      const clash = entries.find(e => e.kind === entry.kind && e.name.toLowerCase() === entry.name.toLowerCase());
      if (clash) { problems.push(`${rel}: shares its name with ${showcasePath(clash)}`); continue; }
      entries.push(entry);
    }
  }
  return { entries, problems };
}

const indexText = (entries) => showcaseIndexScript(buildShowcaseIndex(entries));

function output(pairs) {
  if (!process.env.GITHUB_OUTPUT) return;
  for (const [k, v] of Object.entries(pairs)) appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${String(v).replace(/[\r\n]+/g, ' ')}\n`);
}

function fail(message) {
  console.error(`build-showcase: ${message}`);
  output({ error: message });
  process.exit(1);
}

if (process.argv.includes('--publish')) {
  const issue = Number(arg('issue'));
  const bodyFile = arg('body-file');
  if (!Number.isInteger(issue) || issue < 1 || !bodyFile) fail('say --issue=<n> --body-file=<path>');
  const parsed = parseSubmissionIssue(readFileSync(bodyFile, 'utf8'));
  if (!parsed.ok) fail(parsed.error);
  const { entries, problems } = readEntries();
  if (problems.length) fail(`the showcase has problems to fix first: ${problems.join('; ')}`);
  const entry = showcaseEntry(parsed.submission, { issue, approvedAt: arg('approved-at') || new Date().toISOString().slice(0, 10) });
  const conflict = showcaseConflict(entries, entry);
  if (conflict) fail(conflict);
  // The same issue approved again replaces its earlier card (even renamed).
  const kept = entries.filter(e => e.issue !== issue);
  const rel = showcasePath(entry);
  for (const e of entries) if (e.issue === issue && showcasePath(e) !== rel) unlinkSync(join(dir, showcasePath(e)));
  mkdirSync(join(dir, KIND_DIRS[entry.kind]), { recursive: true });
  writeFileSync(join(dir, rel), JSON.stringify(entry, null, 2) + '\n');
  writeFileSync(indexPath, indexText([...kept, entry]));
  console.log(`build-showcase: published ${entry.kind} "${entry.name}" from issue #${issue} as showcase/${rel}`);
  output({ file: `showcase/${rel}`, name: entry.name, kind: entry.kind });
} else {
  const { entries, problems } = readEntries();
  const text = indexText(entries);
  if (process.argv.includes('--check')) {
    const current = existsSync(indexPath) ? readFileSync(indexPath, 'utf8') : '';
    if (current !== text) problems.push('showcase/index.js is stale — run `npm run data:build`');
    if (problems.length) {
      console.error(`build-showcase --check failed:\n  ${problems.join('\n  ')}`);
      process.exit(1);
    }
    console.log(`build-showcase --check: ${entries.length} showcase card${entries.length === 1 ? '' : 's'} compile and the index is current`);
  } else {
    if (problems.length) {
      console.error(`build-showcase: left out of the index:\n  ${problems.join('\n  ')}`);
      process.exitCode = 1;
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(indexPath, text);
    console.log(`build-showcase: wrote showcase/index.js (${entries.length} card${entries.length === 1 ? '' : 's'})`);
  }
}
