// All In Ascent — posts a message to Slack through an incoming webhook.
//
// The webhook URL is the SLACK_WEBHOOK_URL secret (`npx wrangler secret put
// SLACK_WEBHOOK_URL`; see DEPLOY.md → "Slack notifications"). The messages
// themselves are worded by the engine (engine/notify.js); this file only
// sends them. Used by the telemetry party (party/telemetry.js).

const TIMEOUT_MS = 8000;

// POST `payload` ({ text, blocks }) to the webhook. Resolves to
// { ok, status } and never throws: a Slack outage must not lose a game's
// record. Failures are logged without the URL (it is a secret).
export async function postToSlack(webhookUrl, payload) {
  if (!webhookUrl) return { ok: false, status: 0 };
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) console.error('slack webhook rejected the message', res.status, await res.text().catch(() => ''));
    return { ok: res.ok, status: res.status };
  } catch (err) {
    console.error('slack webhook failed', err?.name || 'Error', err?.message || '');
    return { ok: false, status: 0 };
  }
}
