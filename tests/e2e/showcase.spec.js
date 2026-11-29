// The community showcase (showcase.html) and workshop cards in online play.
//
// Approved player-made cards are listed from showcase/index.js (here a
// fixture built with the engine's own showcaseEntry / buildShowcaseIndex),
// added to the player's workshop and played: in a local game (which must
// replay identically through the engine) and at an online table, where the
// room (party/game.js) merges each player's workshop.

import { test, expect } from '@playwright/test';
import { showcaseEntry, buildShowcaseIndex, showcaseIndexScript } from '../../engine/showcase.js';
import { SUBMISSION_SCHEMA } from '../../engine/content.js';
import { ENGINE_VERSION_STRING } from '../../engine/version.js';
import { applyAction } from '../../engine/engine.js';
import { createGame } from '../../engine/state.js';
import {
  seedPageRandom, collectPageErrors, collectDialogs, cardAction, fastEffects, playRandomly, replayInEngine, asJson, uiStep,
} from './support.js';

process.env.BOT_MOVE_DELAY_MS = '0';
const { GameRoom } = await import('../../party/game.js');
const { TestServer } = await import('../../party/_test-server.js');

const CRIMP = {
  name: 'The Crimp Queen', archetype: 'Finger strength', description: 'Tiny holds, no problem.', portrait: 'technician', accent: 'teal',
  startingStats: { strength: 18, technique: 22, focus: 16, flexibility: 14 }, startingEndurance: 95,
  growth: { strength: 2.5, technique: 3, focus: 2, flexibility: 2, endurance: 6 },
  specialAbility: { name: 'Crimp Grip' },
  rules: [{ when: [{ type: 'holdFeature', value: 'Crimp' }], then: [{ type: 'statBonus', stat: 'technique', amount: 4 }] }],
};
const CHALK = {
  name: 'Chalk Line', area: 'bouldering', grade: 'V2', strength: 24, technique: 28, focus: 24, flexibility: 20, time: 2, endurance: 18,
  xpSuccess: 40, xpFail: 15, rollEffect: [{ stat: 'technique', modifier: -1 }], routeType: 'Vertical', holdFeatures: ['Crimp'], moveFeatures: [], tag: 'Pinch/Crimp',
};
const PADS = { name: 'Kneebar Pads', category: 'Specialized Gear', cost: 110, gritCost: 4, description: 'Rest on the roof.', rules: [{ when: [], then: [{ type: 'maxEndurance', amount: 10 }] }] };

const entry = (kind, definition, issue, author) => showcaseEntry({
  schema: SUBMISSION_SCHEMA, id: `sub-${kind}-e2e${issue}`, kind, engineVersion: ENGINE_VERSION_STRING, author, note: null, definition,
}, { issue, approvedAt: '2026-11-29' });
const FIXTURE = buildShowcaseIndex([entry('character', CRIMP, 1, 'ana'), entry('route', CHALK, 2, 'bo'), entry('gear', PADS, 3, null)]);

async function serveShowcase(page, index = FIXTURE) {
  await page.route('**/showcase/index.js', route => route.fulfill({ contentType: 'text/javascript', body: showcaseIndexScript(index) }));
}

test('the showcase lists approved cards and adds them to the workshop, switching Project Mode on', async ({ page }) => {
  const errors = collectPageErrors(page);
  await serveShowcase(page);
  await page.goto('/showcase.html?projectMode=off');
  const cards = page.getByTestId('showcase-card');
  await expect(cards).toHaveCount(3);
  await expect(page.getByTestId('count')).toHaveText('3 cards');
  const crimp = cards.filter({ hasText: 'The Crimp Queen' });
  await expect(crimp.getByTestId('author')).toHaveText('ana');
  await expect(crimp.getByTestId('summary')).toContainText('On routes with Crimp: +4 Technique');
  await expect(crimp.locator('.aia-card__name')).toHaveText('The Crimp Queen');
  await expect(cards.filter({ hasText: 'Kneebar Pads' }).getByTestId('author')).toHaveText('anonymous');

  await page.locator('.sc-filter', { hasText: 'Routes' }).click();
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText('Chalk Line');
  await page.locator('.sc-filter', { hasText: 'All' }).click();

  await crimp.locator('button[data-add]').click();
  await expect(page.locator('#banner')).toContainText('The Crimp Queen is in your workshop');
  await expect(crimp.locator('button[data-add]')).toHaveText('In your workshop ✓');
  // Adding it again refreshes the same workshop card rather than doubling it.
  await crimp.locator('button[data-add]').click();
  await cards.filter({ hasText: 'Chalk Line' }).locator('button[data-add]').click();
  const workshop = await page.evaluate(() => window.AscentWorkshop.load());
  expect(workshop.characters).toHaveLength(1);
  expect(workshop.characters[0].showcaseOf).toBe('character:the-crimp-queen');
  expect(await page.evaluate(() => window.AscentWorkshop.definitionOf(window.AscentWorkshop.load().characters[0]))).toEqual(asJson(CRIMP));
  expect(workshop.routes.map(r => r.name)).toEqual(['Chalk Line']);
  expect(await page.evaluate(() => window.AscentFlags.isOn('projectMode'))).toBe(true);
  expect(errors).toEqual([]);
});

test('the published showcase page loads with no errors', async ({ page }) => {
  const errors = collectPageErrors(page);
  await page.goto('/showcase.html');
  const n = await page.evaluate(() => window.AIA_SHOWCASE.cards.length);
  await expect(page.getByTestId('showcase-card')).toHaveCount(n);
  if (n === 0) await expect(page.locator('#empty')).toBeVisible();
  await expect(page.locator('.site-nav a', { hasText: 'Build your own' })).toBeVisible();
  // The game links to it.
  await page.goto('/index.html');
  await expect(page.locator('.site-nav a', { hasText: 'Community cards' })).toHaveAttribute('href', 'showcase.html');
  expect(errors).toEqual([]);
});

test('a showcase climber plays in a local game that replays identically through the engine', async ({ page }) => {
  const errors = collectPageErrors(page);
  collectDialogs(page);
  await seedPageRandom(page, 91);
  await serveShowcase(page);
  await page.goto('/showcase.html');
  await page.getByTestId('showcase-card').filter({ hasText: 'The Crimp Queen' }).locator('button[data-add]').click();

  await page.goto('/index.html');
  await page.locator('#playerCount input[value="2"]').check({ force: true });
  await page.click('#continueBtn');
  await expect(page.getByTestId('project-mode-note')).toContainText('1 workshop card in this game');
  await cardAction(page, '#characterSelect', 'The Crimp Queen').click();
  await cardAction(page, '#characterSelect', 'The Iron Lung').click();
  await page.click('#startGameBtn');
  await expect(page.locator('#turnIndicator')).toContainText("Player 1's turn");
  await fastEffects(page);
  await expect(page.locator('#player-1-panel')).toContainText('The Crimp Queen');

  await playRandomly(page, 120);
  const browserState = await page.evaluate(() => getGameState());
  expect(browserState.players[0].character.key).toBe('custom-the-crimp-queen');
  expect(asJson(replayInEngine(browserState))).toEqual(asJson(browserState));
  expect(errors).toEqual([]);
});

test('the submit dialog asks for consent to publish and links the GitHub issue', async ({ page }) => {
  const errors = collectPageErrors(page);
  await page.addInitScript((c) => {
    localStorage.setItem('all-in-ascent.workshop', JSON.stringify({ characters: [{ ...c, workshopId: 'character-e2e-0' }], routes: [], gear: [] }));
  }, CRIMP);
  // The submissions party answers as it does with GITHUB_ISSUES_TOKEN set.
  let sent = null;
  await page.route('**/parties/submissions/**', route => {
    sent = JSON.parse(route.request().postData());
    route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, id: sent.id, issue: { number: 57, url: 'https://github.com/srbobo/All-In-Ascent/issues/57' } }) });
  });
  await page.goto('/project.html?projectMode=on');
  await page.locator('#workshopList li', { hasText: 'The Crimp Queen' }).locator('button').first().click();
  await page.click('#submitBtn');
  await expect(page.locator('#submitConsent')).toContainText('posted publicly');
  await expect(page.locator('#submitConsent')).toContainText('community showcase');
  await page.fill('#submitAuthor', 'ana');
  await page.click('#submitSend');
  const link = page.getByTestId('issue-link');
  await expect(link).toHaveText('Follow it on GitHub (#57)');
  await expect(link).toHaveAttribute('href', 'https://github.com/srbobo/All-In-Ascent/issues/57');
  const first = sent.id;
  // Sending it again keeps the submission id, so its issue is updated.
  await page.click('#submitCancel');
  await page.click('#submitBtn');
  await page.click('#submitSend');
  await expect(link).toBeVisible();
  expect(sent.id).toBe(first);
  await expect(page.locator('#editorNote a')).toHaveAttribute('href', 'https://github.com/srbobo/All-In-Ascent/issues/57');
  expect(errors).toEqual([]);
});

// Start a GameRoom and route the page's PartySocket to it (as
// online-play.spec.js does).
async function connectToRoom(page, roomId) {
  const room = new (GameRoom(TestServer))({ name: roomId });
  let n = 0;
  await page.routeWebSocket(new RegExp(`/parties/main/${roomId}`), (ws) => {
    const conn = { id: `conn-${n++}`, send: (m) => ws.send(m), close: () => ws.close() };
    room.connect(conn);
    room.onConnect(conn, { request: { url: ws.url().replace(/^ws/, 'http') } });
    ws.onMessage((m) => room.onMessage(conn, String(m)));
    ws.onClose(() => { room.disconnect(conn); room.onClose(conn); });
  });
  return room;
}

test('a workshop climber comes to an online table and plays, rendered from the server\'s state', async ({ page }) => {
  const errors = collectPageErrors(page);
  page.on('dialog', d => d.accept());
  await seedPageRandom(page, 92);
  await page.addInitScript((data) => {
    localStorage.setItem('all-in-ascent.workshop', JSON.stringify({
      characters: [{ ...data.c, workshopId: 'character-e2e-0' }], routes: [{ ...data.r, workshopId: 'route-e2e-0' }], gear: [],
    }));
  }, { c: CRIMP, r: CHALK });
  const room = await connectToRoom(page, 'e2e-workshop');

  await page.goto('/index.html?online=1&host=localhost:1999&room=e2e-workshop&user=alice&password=pw&projectMode=on');
  const climber = page.locator('.ol-char-card', { hasText: 'The Crimp Queen' });
  await expect(climber).toBeVisible();
  await expect(climber).toContainText('Workshop · alice');
  await expect(page.getByTestId('online-workshop')).toContainText('Chalk Line');
  await climber.click();
  await expect(page.locator('.ol-seat.me')).toContainText('The Crimp Queen');
  await page.selectOption('.ol-bot-difficulty', 'easy');
  await page.locator('button', { hasText: 'Add Bot' }).click();
  await page.locator('#ol-controls button', { hasText: 'Start Game' }).click();
  await expect(page.locator('#gameBoard')).toBeVisible();
  expect(room.state.content.characters['custom-the-crimp-queen']).toBeTruthy();
  expect(room.state.content.routes.bouldering.map(r => r.name)).toEqual(['Chalk Line']);
  await expect(page.locator('.player-sheet').first()).toContainText('The Crimp Queen');
  await fastEffects(page);

  let humanActions = 0;
  for (let i = 0; i < 300 && room.phase === 'in_progress' && humanActions < 25; i++) {
    if (room.state.currentPlayerIndex !== 0 || room.botRunning) { await page.waitForTimeout(10); continue; }
    const before = room.state.events.length;
    const did = await page.evaluate(uiStep);
    if (did.startsWith('click')) {
      await expect.poll(() => room.state.events.length, { timeout: 2000 }).toBeGreaterThanOrEqual(before);
      if (room.state.events.length > before) humanActions++;
    }
    await page.waitForTimeout(10);
  }
  expect(humanActions).toBeGreaterThan(10);
  await expect.poll(async () => JSON.stringify(await page.evaluate(() => getGameState())), { timeout: 5000 })
    .toBe(JSON.stringify(asJson(room.state)));
  // The server's game replays from seed, climbers and the table's content.
  let { state } = createGame({ seed: room.state.seed, characterKeys: room.state.players.map(p => p.character.key), rules: room.state.rules, content: room.content.pack });
  for (const e of room.state.events.filter(ev => ev.type === 'action_chosen')) ({ state } = applyAction(state, e.payload.action));
  expect(asJson(state)).toEqual(asJson(room.state));
  expect(errors).toEqual([]);
});
