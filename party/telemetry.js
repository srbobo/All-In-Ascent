// All In Ascent — telemetry store (PartyServer)
//
// Keeps one anonymous match record (engine/match-record.js) per finished game
// for the designer's dashboard (dashboard.html). Everything lives in a single
// room, "global", of the `telemetry` party (wrangler.jsonc → durable_objects):
//
//   POST   /parties/telemetry/global                 store a match record (JSON body)
//   GET    /parties/telemetry/global?records=1        stored records, in pages:
//            [&after=<cursor>] [&limit=<n ≤ 1000>]    → { records, next }  (next = null on the last page)
//   GET    /parties/telemetry/global                 → { count }
//   DELETE /parties/telemetry/global?id=<id>         remove one record (admin)
//   DELETE /parties/telemetry/global?all=1           remove every record (admin)
//
// Replay records (engine/replay-record.js: every move of a game, for the
// learning bot) live beside the match records. Add `kind=replay` to any of
// the requests above to store, count, page or delete replays instead; replay
// pages hold at most 100 records (they are much bigger).
//
// Who records: the GameRoom posts online games itself when they end
// (party/game.js); local hot-seat games are posted by the player's browser
// (telemetry-client.js). Records are checked with validateMatchRecord and
// de-duplicated on their id, so a resend replaces rather than doubles a game.
//
// Access (optional; set with `npx wrangler secret put <NAME>`):
//   TELEMETRY_READ_TOKEN  — when set, GET needs ?token=<value> (the dashboard
//                           asks for it once and remembers it in the browser).
//   TELEMETRY_ADMIN_TOKEN — DELETE needs ?token=<value>; without it DELETE is off.
//
// Slack (optional; see DEPLOY.md → "Slack notifications"):
//   SLACK_WEBHOOK_URL   — when set, every NEW match record of a real game (not
//                         mode 'sim') is posted to that Slack channel, worded by
//                         engine/notify.js, at most SLACK_MAX_PER_HOUR (default 30)
//                         an hour. A resend of the same id posts nothing.
//   sendDigest(now)     — posts the last 24 hours' games (nothing when there were
//                         none). The Worker's cron trigger calls it over RPC
//                         (party/server.js → scheduled); to try it by hand:
//   POST /parties/telemetry/global?digest=1&token=<TELEMETRY_ADMIN_TOKEN>
//   SITE_URL            — where the game is served, for the dashboard link.

import { validateMatchRecord } from '../engine/match-record.js';
import { validateReplayRecord, REPLAY_MAX_BYTES } from '../engine/replay-record.js';
import { CHARACTERS } from '../engine/data.js';
import { shouldNotifyMatch, matchNotification, digestNotification } from '../engine/notify.js';
import { postToSlack } from './slack.js';

export const TELEMETRY_ROOM = 'global';
// What each kind of record is stored under, how big a body may be, how many
// fit on one GET page, and how it is checked.
const KINDS = {
  match: { prefix: 'match:', maxBytes: 64 * 1024, maxPage: 1000, validate: validateMatchRecord },
  replay: { prefix: 'replay:', maxBytes: REPLAY_MAX_BYTES, maxPage: 100, validate: validateReplayRecord },
};
const KNOWN_CHARACTERS = new Set(Object.keys(CHARACTERS));
const SLACK_HOUR_PREFIX = 'slack:hour:';
const SLACK_DEFAULT_PER_HOUR = 30;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...CORS } });
}

// A mixin over a PartyServer `Server` base, like GameRoom (party/game.js):
// party/server.js builds the Worker's class from it, the Node tests build it
// over party/_test-server.js.
export const TelemetryRoom = (Base) => class TelemetryRoom extends Base {

  async onRequest(req) {
    const url = new URL(req.url);
    const env = this.env || {};
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    // One store for the whole game; other room ids are not used.
    if (this.name !== TELEMETRY_ROOM) return json({ error: `use /parties/telemetry/${TELEMETRY_ROOM}` }, 404);
    const kind = KINDS[url.searchParams.get('kind') || 'match'];
    if (!kind) return json({ error: 'kind must be match or replay' }, 400);
    const KEY_PREFIX = kind.prefix;

    if (req.method === 'POST' && url.searchParams.has('digest')) {
      if (!env.TELEMETRY_ADMIN_TOKEN || url.searchParams.get('token') !== env.TELEMETRY_ADMIN_TOKEN) {
        return json({ error: 'admin token required' }, 401);
      }
      return json(await this.sendDigest());
    }

    if (req.method === 'POST') {
      const text = await req.text();
      if (text.length > kind.maxBytes) return json({ error: 'record too large' }, 413);
      let record;
      try { record = JSON.parse(text); } catch { return json({ error: 'body is not JSON' }, 400); }
      const problem = kind.validate(record, KNOWN_CHARACTERS);
      if (problem) return json({ error: problem }, 400);
      // Only a game's first record is announced: the store de-duplicates on id.
      const announce = kind === KINDS.match && !!env.SLACK_WEBHOOK_URL && shouldNotifyMatch(record)
        && (await this.ctx.storage.get(KEY_PREFIX + record.id)) === undefined;
      await this.ctx.storage.put(KEY_PREFIX + record.id, { ...record, receivedAt: Date.now() });
      if (announce) await this.inBackground(this.announceMatch(record));
      return json({ ok: true, id: record.id });
    }

    if (req.method === 'GET') {
      if (env.TELEMETRY_READ_TOKEN && url.searchParams.get('token') !== env.TELEMETRY_READ_TOKEN) {
        return json({ error: 'token required' }, 401);
      }
      if (!url.searchParams.has('records')) {
        const all = await this.ctx.storage.list({ prefix: KEY_PREFIX });
        return json({ count: all.size });
      }
      const limit = Math.min(kind.maxPage, Math.max(1, Number(url.searchParams.get('limit')) || kind.maxPage));
      const after = url.searchParams.get('after');
      // Ask for one extra to know whether another page follows.
      const page = await this.ctx.storage.list({
        prefix: KEY_PREFIX,
        limit: limit + 1,
        ...(after ? { startAfter: KEY_PREFIX + after } : {}),
      });
      const entries = [...page.entries()];
      const more = entries.length > limit;
      const kept = entries.slice(0, limit);
      return json({
        records: kept.map(([, v]) => v),
        next: more ? kept[kept.length - 1][0].slice(KEY_PREFIX.length) : null,
      });
    }

    if (req.method === 'DELETE') {
      if (!env.TELEMETRY_ADMIN_TOKEN || url.searchParams.get('token') !== env.TELEMETRY_ADMIN_TOKEN) {
        return json({ error: 'admin token required' }, 401);
      }
      if (url.searchParams.has('id')) {
        const removed = await this.ctx.storage.delete(KEY_PREFIX + url.searchParams.get('id'));
        return json({ ok: true, removed: removed ? 1 : 0 });
      }
      if (url.searchParams.has('all')) {
        const all = await this.ctx.storage.list({ prefix: KEY_PREFIX });
        const keys = [...all.keys()];
        // Durable Object storage deletes at most 128 keys per call.
        for (let i = 0; i < keys.length; i += 128) await this.ctx.storage.delete(keys.slice(i, i + 128));
        return json({ ok: true, removed: keys.length });
      }
      return json({ error: 'say which: ?id=<id> or ?all=1' }, 400);
    }

    return json({ error: 'method not allowed' }, 405);
  }

  // Let `promise` finish after the response is sent (the Workers runtime keeps
  // the Durable Object alive for it); without waitUntil, wait for it here.
  async inBackground(promise) {
    if (typeof this.ctx.waitUntil === 'function') this.ctx.waitUntil(promise);
    else await promise;
  }

  // Post one finished game to Slack, unless this hour's cap is reached (the
  // telemetry endpoint is open to any browser, so the cap keeps a flood of
  // records from flooding the channel too; the digest still counts them).
  async announceMatch(record, now = Date.now()) {
    const env = this.env || {};
    const cap = Number(env.SLACK_MAX_PER_HOUR) > 0 ? Number(env.SLACK_MAX_PER_HOUR) : SLACK_DEFAULT_PER_HOUR;
    const hourKey = SLACK_HOUR_PREFIX + new Date(now).toISOString().slice(0, 13);
    const sent = (await this.ctx.storage.get(hourKey)) || 0;
    if (sent >= cap) return { ok: false, capped: true };
    const old = [...(await this.ctx.storage.list({ prefix: SLACK_HOUR_PREFIX })).keys()].filter(k => k !== hourKey);
    if (old.length) await this.ctx.storage.delete(old);
    await this.ctx.storage.put(hourKey, sent + 1);
    return postToSlack(env.SLACK_WEBHOOK_URL, matchNotification(record, { siteUrl: env.SITE_URL || null }));
  }

  // Every stored match record, oldest key first.
  async allMatchRecords() {
    const out = [];
    let startAfter = null;
    for (;;) {
      const page = await this.ctx.storage.list({ prefix: KINDS.match.prefix, limit: 1000, ...(startAfter ? { startAfter } : {}) });
      for (const [key, value] of page) { out.push(value); startAfter = key; }
      if (page.size < 1000) return out;
    }
  }

  // The daily digest: the games of the 24 hours before `now`. Called by the
  // Worker's cron trigger over RPC (party/server.js) and by POST ?digest=1.
  async sendDigest(now = Date.now()) {
    const env = this.env || {};
    if (!env.SLACK_WEBHOOK_URL) return { posted: false, reason: 'SLACK_WEBHOOK_URL is not set' };
    const payload = digestNotification(await this.allMatchRecords(), { now, siteUrl: env.SITE_URL || null });
    if (!payload) return { posted: false, reason: 'no games in the last 24 hours' };
    const res = await postToSlack(env.SLACK_WEBHOOK_URL, payload);
    return res.ok ? { posted: true } : { posted: false, reason: `slack answered ${res.status}` };
  }
};
