// All In Ascent — browser telemetry client (classic script, works from file://).
//
// Sends the anonymous match record of a finished LOCAL game
// (AscentEngine.buildMatchRecord) to the telemetry party (party/telemetry.js)
// for the designer's dashboard, and its replay record
// (AscentEngine.buildReplayRecord: the moves, no names) for the learning CPU. Online games are recorded by the
// GameRoom itself, so online play never calls this.
//
// Where records go (same host logic as online.html):
//   ?telemetry=off          → nothing is sent from this page
//   ?telemetry=<host>       → that backend host (e.g. 127.0.0.1:1999)
//   page on localhost       → the same origin (`npm run online:dev`, the e2e server)
//   anywhere else / file:// → the production backend host (backend.js)
//
// Players can switch sharing off for their browser (the footer checkbox in
// index.html); the choice is kept in localStorage.

(function () {
  const STORAGE_KEY = 'all-in-ascent.telemetry';
  const PATH = '/parties/telemetry/global';
  // Project Mode submissions (party/submissions.js) live on the same host.
  const SUBMISSIONS_PATH = '/parties/submissions/global';

  // The URL of `path` on the backend host this page talks to (see above).
  function endpointFor(path) {
    const override = new URLSearchParams(window.location.search).get('telemetry');
    if (override === 'off') return null;
    if (override) {
      const host = override.trim();
      const local = /^(127\.0\.0\.1|localhost|0\.0\.0\.0)(:|$)/.test(host);
      return `${local ? 'http' : 'https'}://${host}${path}`;
    }
    const h = window.location.hostname;
    if (h === '127.0.0.1' || h === 'localhost' || h === '0.0.0.0') return window.location.origin + path;
    return `https://${window.AscentBackend.PRODUCTION_HOST}${path}`;
  }

  function endpoint() {
    return endpointFor(PATH);
  }

  function enabled() {
    try { return localStorage.getItem(STORAGE_KEY) !== 'off'; } catch { return true; }
  }

  function setEnabled(on) {
    try { localStorage.setItem(STORAGE_KEY, on ? 'on' : 'off'); } catch { /* storage blocked: stays on */ }
  }

  function newId(prefix) {
    const rand = (window.crypto && window.crypto.randomUUID)
      ? window.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    return `${prefix}-${rand}`;
  }

  // POST a record. text/plain keeps it a "simple" request (no CORS
  // preflight). keepalive lets it finish if the page closes, but browsers
  // cap the keepalive bodies IN FLIGHT AT ONCE at 64 KB in total (a match
  // record and a long replay are sent together), and a request over the cap
  // fails outright. So keepalive is used only while the in-flight total stays
  // under the cap; anything else is sent as a normal request.
  // Resolves to true when the server stored it; never throws.
  const KEEPALIVE_BUDGET = 60000;
  let keepaliveInFlight = 0;
  async function post(url, record) {
    if (!url || !enabled()) return false;
    const body = JSON.stringify(record);
    const keepalive = keepaliveInFlight + body.length < KEEPALIVE_BUDGET;
    if (keepalive) keepaliveInFlight += body.length;
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body, keepalive });
      return res.ok;
    } catch {
      return false;
    } finally {
      if (keepalive) keepaliveInFlight -= body.length;
    }
  }

  function sendMatch(record) {
    return post(endpoint(), record);
  }

  // The game's replay record (AscentEngine.buildReplayRecord): every move, so
  // the learning CPU can replay and learn from it. Same opt-out as matches.
  function sendReplay(record) {
    const url = endpoint();
    return post(url && `${url}?kind=replay`, record);
  }

  // Send a Project Mode card for the designer's review (not covered by the
  // match-record opt-out: the player asks for it). Resolves to
  // { ok, id, error } and never throws.
  async function sendSubmission(submission) {
    const url = endpointFor(SUBMISSIONS_PATH);
    if (!url) return { ok: false, error: 'submissions are off on this page' };
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(submission) });
      const body = await res.json().catch(() => ({}));
      return res.ok ? { ok: true, id: body.id, issue: body.issue || null } : { ok: false, error: body.error || `HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : 'network error' };
    }
  }

  // Footer opt-out checkbox (index.html #telemetryOptIn).
  function bindToggle() {
    const box = document.getElementById('telemetryOptIn');
    if (!box) return;
    box.checked = enabled();
    box.addEventListener('change', () => setEnabled(box.checked));
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindToggle);
  else bindToggle();

  window.AscentTelemetry = { endpoint, endpointFor, enabled, setEnabled, newId, sendMatch, sendReplay, sendSubmission, SUBMISSIONS_PATH };
})();
