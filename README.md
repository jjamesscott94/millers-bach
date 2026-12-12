# The Miller Cup ⛳

Ryder Cup-style scoring app for Luke Miller's bachelor party golf day —
Miller & His Mice go to Scottsdale. 12 golfers, one Talon round, skins,
drinking games, and bragging rights.

**Live site:** https://millers-bach.surge.sh

## The format

| Round | Course | Where | Format |
|---|---|---|---|
| 1 | Grayhawk Talon | Real life — Sat, June 13 | Four-ball (2v2 net best ball), 3 matches |

3 points up for grabs — first team to **2** takes the Cup.

- **Rosters:** 6 a side — **Team Miller** vs **The Mice** — split roughly
  evenly by handicap. Everybody plays the Talon round. The Commissioner sets
  pairings.
- **Handicaps** are seeded from the trip sheet (Pauley had none listed, so he
  starts at 20). Each man can edit only his own.
- **Skins** are opt-in per round: $10 buy-in (tap "Buy in" on the round's
  Skins tab; cash settles at the bar). Every hole is 1 skin — lowest unique
  *net* score wins it, ties carry forward. Each round's pot (buy-ins ×
  entrants) splits across the skins won, all tracked automatically.
- **Competitions:** closest to the pin on every par 3, longest drive on the
  big par 5. Honor system entry in the Comps tab.
- **Drinking games** for all 18 holes, editable by the Commissioner.

## How players use it

1. Open the site, tap your name, set a 4-digit PIN (first login claims the slot).
   Forgot it? The Commissioner resets your PIN, then you claim the slot again.
2. Enter scores hole by hole in **Play → Scores**. Anyone in your group can
   keep the card. Everything saves automatically and syncs to all phones.
3. Check **Matches** for live Ryder Cup status, **Skins** for the money board,
   **Games** for the hole-by-hole drinking rules, **Comps** for CTP/long drive.

## Commissioner

Unlock from the **Me** tab. Initial PIN: **1313** — change it right away.
The Commissioner can rename players, move guys between teams, change the round
course, set matchups, reset forgotten PINs, edit handicaps, change skin values,
and wipe a round's scores.

## Tech notes

- React + Vite front end plus a small dependency-free Node server
  (`server/index.mjs`) that serves the built site and the `/api` data
  endpoints. To run it: `npm run build && npm run seed && SESSION_SECRET=<long random string> npm start`
  (`PORT`, `DATA_FILE`, and `STATIC_DIR` are optional). Host it anywhere that
  runs Node; static-only hosts (surge.sh, GitHub Pages) can no longer serve
  the app on their own.
- Shared state lives in the server's JSON data file, polled every 15s. Every
  read needs a signed-in session, PIN hashes never leave the server, and each
  write is checked against `src/lib/policy.js`: players can edit their own
  profile and skins entry, drinks, comps, and group scores; only the
  Commissioner can change the event setup, other profiles, or wipe a card.
  Writes are queued in `localStorage` and retried, so spotty course wifi
  won't lose scores.
- `npm run seed` initializes the data file (`--force` re-seeds config without
  touching scores). `npm run dev` for local dev (proxies `/api` to a running
  `npm start`), `node scripts/check-engine.mjs` for scoring-engine tests,
  `node scripts/e2e-check.mjs [url]` for a smoke test (Playwright).
