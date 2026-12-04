# All-In Ascent - Rock Climbing Board Game

A digital implementation of the "All-In Ascent" rock climbing board game set at Alpine Indoors gym.

## How to Play

### Starting the Game

1. Open `index.html` in a web browser
2. Select the number of players (1-4)
3. Each player selects a character with unique abilities and stats
4. Click "Start Game" to begin

### Game Overview

This is a worker placement RPG game where players are rock climbers training and attempting routes to gain experience and level up. The game combines strategic resource management with dice-based climbing mechanics.

### Core Mechanics

#### Characters
Choose from 10 unique climbers:
- **The Powerhouse** - Strength-focused power climber
- **The Technician** - Precision and technique specialist
- **The Zen Master** - Mental focus and composure
- **The Contortionist** - Flexibility expert
- **The All-Rounder** - Balanced across all stats
- **The Sprinter** - Fast but burns energy quickly
- **The Iron Lung** - Incredible endurance
- **The Boulderer** - Specializes in bouldering problems
- **The Slab Dancer** - Balance and footwork master
- **The Route Reader** - Studies routes before attempting

Each character has:
- **4 Core Stats**: Strength, Technique, Focus, Flexibility
- **Endurance**: Energy pool for actions
- **Special Ability**: Unique once-per-round power
- **Level Progression**: Gain XP to level up (1-15)

#### Turn Structure

Each round consists of 10 time units. Players take turns based on who has the most time remaining (similar to speed-based initiative). Once all players exhaust their time, the round ends.

#### Actions

**Climbing** - Attempt routes in three areas:
- **Bouldering Wall** (V0-V12): 3 routes available, more random (extra dice rolls)
- **Top Rope** (5.6-5.13c): Limited by belayers (1 at start, unlock more rounds 5 & 12)
- **Lead Climbing** (5.8-5.14a): Highest XP, requires equipment

When attempting a climb:
1. Check if you have enough time and endurance
2. Roll 2d6 (or 3d6 for Boulderer on bouldering routes)
3. Subtract dice total from each stat
4. Meet or exceed all route requirements to succeed
5. Gain XP (more for success, some for failure)
6. Spend time and endurance

**Training** - Visit 4 training areas:
- Grip Board: +5 Focus
- Campus Board: +5 Strength
- Continuous MoonBoard: +5 Technique
- Balance and Core: +5 Flexibility

Training bonuses last until end of round.

**Rest** - Recover full endurance (costs 2 time units)

**Gear Shop** - Purchase equipment with XP:
- Climbing shoes, chalk, harness, rope, etc.
- Permanent stat boosts or special effects
- Can only purchase once per round (1 time unit)

#### Route Clearing

After each round, one climbing area's routes are refreshed in clockwise rotation:
- Round 1 end: Bouldering refreshes
- Round 2 end: Lead Climbing refreshes
- Round 3 end: Top Rope refreshes
- Cycle repeats...

#### Winning

The game continues until players decide to stop. Success is measured by:
- Highest level achieved
- Total XP accumulated
- Hardest routes completed

### Strategy Tips

1. **Balance Resources**: Manage time and endurance carefully
2. **Train Early**: Training bonuses help with harder routes
3. **Attempt Appropriate Routes**: Failing gives less XP than succeeding easier routes
4. **Use Special Abilities**: Each character's ability can turn failure into success
5. **Buy Smart**: Some gear provides permanent stat boosts
6. **Watch the Route Rotation**: Time your visits to areas before routes refresh

### Game Rules Highlights

- **Stat Requirements**: All four stat checks must pass to complete a climb
- **Dice Penalty**: Dice rolls reduce your effective stats for that climb
- **Equipment Effects**: Reduce stat requirements (e.g., -3 Strength with harness)
- **Level Up**: Automatic when reaching XP thresholds, stats increase
- **Endurance Management**: Running out forces you to rest, losing turns

## Implementation Features

### What's Included

- ✅ All 10 characters with full stat progressions (levels 1-15)
- ✅ 13 bouldering routes (V0-V12)
- ✅ 13 top rope routes (5.6-5.13c)
- ✅ 13 lead climbing routes (5.8-5.14a)
- ✅ 4 training areas with stat bonuses
- ✅ 14 equipment items in gear shop
- ✅ Full dice rolling mechanics with visual feedback
- ✅ Turn-based system with time management
- ✅ Endurance and XP tracking
- ✅ Level progression system
- ✅ Route rotation mechanic
- ✅ Belayer unlocking system
- ✅ Game log for action history
- ✅ Responsive UI with animations

### Simplified Elements

For playability in digital format:
- Gear shop shows 3 items at a time (instead of full deck)
- Special abilities are semi-automated (player must apply effects)

## Files

- `index.html` - Main game page: UI structure and styling
- `game.js` - Game data (source of truth for characters, routes, gear) and the browser UI
- `engine/` - The rules engine: `state.js` (setup), `engine.js` (legal actions, applying actions), `helpers.js` (formulas)
- `engine/engine.browser.js` - The engine bundled for the browser (generated; do not edit)
- `online-mode.js`, `online.html`, `backend.js`, `party/` - Online play: browser client and the PartyServer Worker on Cloudflare (`party/server.js`, configured by `wrangler.jsonc`; see DEPLOY.md)
- `dashboard.html`, `dashboard.js`, `telemetry-client.js`, `party/telemetry.js` - Designer telemetry: anonymous match records of finished games and the dashboard that reads them (see DEPLOY.md)
- `engine/notify.js`, `party/slack.js` - Slack notifications: a message per finished game and a daily digest, worded by the engine from the match records (see DEPLOY.md → "Slack notifications")
- `project.html`, `project.js`, `project-store.js`, `engine/content.js`, `review.html`, `review.js`, `party/submissions.js`, `flags.js` - Project Mode (feature flag): the workshop where players build climbers, route cards and gear from rule elements, the review queue for submitted cards, and the feature flags
- `showcase.html`, `showcase.js`, `showcase/`, `engine/showcase.js`, `engine/build-showcase.js`, `.github/workflows/showcase.yml` - the community showcase: submissions become GitHub issues, the `showcase-approved` label publishes a card to `showcase/`, and the page lists every approved card to add to a workshop (setup: DEPLOY.md → Community showcase)
- `sim/`, `analysis/` - Bot playtests and balance reports
- `tests/e2e/` - Browser end-to-end tests

## Development

### One rules engine for every mode

Local hot-seat play, online play and the bots all run the same engine in
`engine/`. `game.js` contains no game rules: it renders the engine's state,
turns clicks into engine actions (`AscentEngine.getLegalActions` /
`applyAction` locally, the Worker's GameRoom online) and shows the events the
engine emits. To change a rule, change `engine/`; to change game data, change
the GAME DATA section of `game.js`. Then run:

```bash
npm run data:build
```

That regenerates `engine/data.js` (data for Node) and
`engine/engine.browser.js` (the engine for the browser, which also works when
`index.html` is opened from disk). Commit both.

### Project Mode (feature flag)

Project Mode lets players build their own **climbers, route cards and gear
cards** and play them in local and online games (online, each player brings
their own workshop to the table and the room merges them). It is off by
default and switched per browser:

```bash
# open the game with the flag on (remembered in that browser), or off
open "index.html?projectMode=on"
open "index.html?projectMode=off"
```

With the flag on, the game's header links to the workshop (`project.html`)
and the setup screen offers the workshop's climbers next to the printed five.
A card is a plain JSON definition: a climber's body (stats, Endurance, growth)
plus **rules**, each `{ when: [conditions], then: [effects] }` built from the
element catalog in `engine/content.js` (conditions: wall, Milestone, route
type, tag, hold/move feature, grade band, route requirement, Level; effects:
stat bonus, requirement change, Time/Endurance cost, XP, extra or ignored
dice, fall penalty, heal on send, 3-of-4 sends, free Lead access, rest bonus,
Beta Boost on rest, Grit/Time each round, training gain and cap, starting
Grit, max Endurance), plus plain Grit numbers (a climber's starting Grit and
Grit each round, the Grit printed on a route). Route cards use the printed
deck's own fields. Every card **compiles** against the engine (`compileCharacter` / `compileRoute` /
`compileGear`): element parameters have ranges, a condition must be able to
decide every effect it is attached to, names must not clash with the printed
deck. `createGame({ content })` refuses a pack that does not compile, keeps
the compiled pack on `state.content`, and the engine's helpers evaluate the
rules at the same points the printed abilities act — so a replay from seed +
characters + content reproduces the game, and `climb_resolved` reports the
rules that applied. Games with workshop content are not recorded for
telemetry.

"Submit for review" posts the card to the `submissions` party
(`party/submissions.js`); `review.html` is the designer's queue (see
DEPLOY.md for its tokens). Online play does not use workshop content yet.

### Tests

```bash
npm test
```

runs everything: the linter, a check that generated files are up to date,
the engine unit tests (including a check that the browser bundle plays
identically to the engine), the server tests (the rooms in Node, then the Worker itself in workerd), and the browser
end-to-end tests. The end-to-end tests play local games through the real UI
and require each one to replay identically through the engine; they also play
an online game against the real GameRoom code. Individually:

```bash
npm run lint
```

```bash
npm run test:engine
```

```bash
npm run test:e2e
```

The end-to-end tests use your installed Google Chrome. Without Chrome, run
`npx playwright install chromium` once and set `PW_CHANNEL=` (empty).

## Browser Compatibility

Works in all modern browsers:
- Chrome/Edge (recommended)
- Firefox
- Safari

## Credits

Game Design: "All-In Ascent" - Alpine Indoors Rock Climbing Board Game
Digital Implementation: Claude Code
