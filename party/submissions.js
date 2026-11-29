// All In Ascent — review queue for Project Mode submissions (PartyServer)
//
// Players who build a climber, route or gear card in Project Mode
// (project.html) can submit it for the designer's review. Each submission
// (engine/content.js SUBMISSION_SCHEMA) is kept in a single room, "global",
// of the `submissions` party (wrangler.jsonc → durable_objects):
//
//   POST   /parties/submissions/global                store a submission (JSON body)
//   GET    /parties/submissions/global?list=1         stored submissions, in pages:
//            [&after=<cursor>] [&limit=<n ≤ 500>]      → { submissions, next }
//   GET    /parties/submissions/global                → { count }
//   PATCH  /parties/submissions/global?id=<id>&status=<new|approved|rejected>
//                                                     set the review status (admin)
//   DELETE /parties/submissions/global?id=<id>        remove one (admin)
//   DELETE /parties/submissions/global?all=1          remove every submission (admin)
//
// Submissions are checked with validateSubmission (the card must compile) and
// de-duplicated on their id, so a resend replaces rather than doubles one.
// A resend keeps the review status already given. New submissions are limited
// per sender (SUBMISSIONS_PER_HOUR, default 10 an hour per IP address).
//
// GitHub issues (the review queue): when GITHUB_ISSUES_TOKEN is set, each
// submission is also filed as an issue on GITHUB_REPO (default
// srbobo/All-In-Ascent), built by engine/showcase.js submissionIssue. A resend
// updates its open issue, or files a new one if the old was closed. The POST
// answers { ok, id, issue: { number, url } } (or issueError when GitHub
// refused; the submission is stored either way). The designer approves an
// issue by labelling it `showcase-approved`, and .github/workflows/showcase.yml
// publishes the card to showcase/.
//
// Access (optional; set with `npx wrangler secret put <NAME>`):
//   GITHUB_ISSUES_TOKEN     — a fine-grained GitHub token with Issues: read and
//                             write on the repository, and nothing else.
//   SUBMISSIONS_READ_TOKEN  — when set, GET needs ?token=<value> (review.html
//                             asks for it once and remembers it in the browser).
//   SUBMISSIONS_ADMIN_TOKEN — PATCH and DELETE need ?token=<value>; without it
//                             they are off.

import { validateSubmission, SUBMISSION_STATUSES } from '../engine/content.js';
import { submissionIssue } from '../engine/showcase.js';

export const SUBMISSIONS_ROOM = 'global';
const KEY_PREFIX = 'sub:';
const MAX_BODY_BYTES = 32 * 1024;
const MAX_PAGE = 500;
const RATE_PREFIX = 'rate:';
const HOUR_MS = 60 * 60 * 1000;
export const DEFAULT_SUBMISSIONS_PER_HOUR = 10;
export const DEFAULT_GITHUB_REPO = 'srbobo/All-In-Ascent';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...CORS } });
}

// A mixin over a PartyServer `Server` base, like GameRoom (party/game.js):
// party/server.js builds the Worker's class from it, the Node tests build it
// over party/_test-server.js.
export const SubmissionsRoom = (Base) => class SubmissionsRoom extends Base {

  async onRequest(req) {
    const url = new URL(req.url);
    const env = this.env || {};
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (this.name !== SUBMISSIONS_ROOM) return json({ error: `use /parties/submissions/${SUBMISSIONS_ROOM}` }, 404);
    const isAdmin = !!env.SUBMISSIONS_ADMIN_TOKEN && url.searchParams.get('token') === env.SUBMISSIONS_ADMIN_TOKEN;

    if (req.method === 'POST') {
      const text = await req.text();
      if (text.length > MAX_BODY_BYTES) return json({ error: 'submission too large' }, 413);
      let sub;
      try { sub = JSON.parse(text); } catch { return json({ error: 'body is not JSON' }, 400); }
      const problem = validateSubmission(sub);
      if (problem) return json({ error: problem }, 400);
      const key = KEY_PREFIX + sub.id;
      const existing = await this.ctx.storage.get(key);
      if (!existing && !(await this.allowSender(req))) return json({ error: 'too many submissions — try again in an hour' }, 429);
      const stored = {
        schema: sub.schema, id: sub.id, kind: sub.kind, engineVersion: sub.engineVersion,
        author: sub.author || null, note: sub.note || null, definition: sub.definition,
        submittedAt: Number.isFinite(sub.submittedAt) ? sub.submittedAt : Date.now(),
        receivedAt: Date.now(),
        status: existing && SUBMISSION_STATUSES.includes(existing.status) ? existing.status : 'new',
        ...(existing && existing.issue ? { issue: existing.issue } : {}),
      };
      const filed = await this.fileIssue(stored, existing && existing.issue);
      if (filed && filed.issue) stored.issue = filed.issue;
      await this.ctx.storage.put(key, stored);
      return json({
        ok: true, id: sub.id,
        ...(stored.issue ? { issue: stored.issue } : {}),
        ...(filed && filed.error ? { issueError: filed.error } : {}),
      });
    }

    if (req.method === 'GET') {
      if (env.SUBMISSIONS_READ_TOKEN && url.searchParams.get('token') !== env.SUBMISSIONS_READ_TOKEN && !isAdmin) {
        return json({ error: 'token required' }, 401);
      }
      if (!url.searchParams.has('list')) {
        const all = await this.ctx.storage.list({ prefix: KEY_PREFIX });
        return json({ count: all.size });
      }
      const limit = Math.min(MAX_PAGE, Math.max(1, Number(url.searchParams.get('limit')) || MAX_PAGE));
      const after = url.searchParams.get('after');
      const page = await this.ctx.storage.list({
        prefix: KEY_PREFIX,
        limit: limit + 1,
        ...(after ? { startAfter: KEY_PREFIX + after } : {}),
      });
      const entries = [...page.entries()];
      const more = entries.length > limit;
      const kept = entries.slice(0, limit);
      return json({
        submissions: kept.map(([, v]) => v),
        next: more ? kept[kept.length - 1][0].slice(KEY_PREFIX.length) : null,
      });
    }

    if (req.method === 'PATCH') {
      if (!isAdmin) return json({ error: 'admin token required' }, 401);
      const id = url.searchParams.get('id');
      const status = url.searchParams.get('status');
      if (!id || !SUBMISSION_STATUSES.includes(status)) return json({ error: `say ?id=<id>&status=<${SUBMISSION_STATUSES.join('|')}>` }, 400);
      const key = KEY_PREFIX + id;
      const existing = await this.ctx.storage.get(key);
      if (!existing) return json({ error: 'no such submission' }, 404);
      await this.ctx.storage.put(key, { ...existing, status, reviewedAt: Date.now() });
      return json({ ok: true, id, status });
    }

    if (req.method === 'DELETE') {
      if (!isAdmin) return json({ error: 'admin token required' }, 401);
      if (url.searchParams.has('id')) {
        const removed = await this.ctx.storage.delete(KEY_PREFIX + url.searchParams.get('id'));
        return json({ ok: true, removed: removed ? 1 : 0 });
      }
      if (url.searchParams.has('all')) {
        const all = await this.ctx.storage.list({ prefix: KEY_PREFIX });
        const keys = [...all.keys()];
        for (let i = 0; i < keys.length; i += 128) await this.ctx.storage.delete(keys.slice(i, i + 128));
        return json({ ok: true, removed: keys.length });
      }
      return json({ error: 'say which: ?id=<id> or ?all=1' }, 400);
    }

    return json({ error: 'method not allowed' }, 405);
  }

  // At most SUBMISSIONS_PER_HOUR new submissions an hour from one address.
  async allowSender(req) {
    const perHour = Number(this.env?.SUBMISSIONS_PER_HOUR) || DEFAULT_SUBMISSIONS_PER_HOUR;
    const who = req.headers.get('cf-connecting-ip') || 'unknown';
    const key = RATE_PREFIX + who;
    const now = Date.now();
    const recent = ((await this.ctx.storage.get(key)) || []).filter(t => now - t < HOUR_MS);
    if (recent.length >= perHour) return false;
    await this.ctx.storage.put(key, [...recent, now]);
    return true;
  }

  // File (or update) the submission's GitHub issue. Returns null when issues
  // are off, { issue: { number, url } } or { error }.
  async fileIssue(sub, previous) {
    const token = this.env?.GITHUB_ISSUES_TOKEN;
    if (!token) return null;
    const api = `https://api.github.com/repos/${this.env.GITHUB_REPO || DEFAULT_GITHUB_REPO}/issues`;
    const { title, body, labels } = submissionIssue(sub);
    const call = (url, method, payload) => fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'all-in-ascent-submissions',
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    try {
      // A resend updates its issue while the designer has not closed it.
      if (previous && previous.number) {
        const res = await call(`${api}/${previous.number}`, 'PATCH', { title, body });
        if (res.ok) {
          const issue = await res.json();
          if (issue.state === 'open') return { issue: { number: issue.number, url: issue.html_url } };
        }
      }
      const res = await call(api, 'POST', { title, body, labels });
      if (!res.ok) return { error: `GitHub answered ${res.status}` };
      const issue = await res.json();
      return { issue: { number: issue.number, url: issue.html_url } };
    } catch (err) {
      return { error: `GitHub could not be reached: ${err.message}` };
    }
  }
};
