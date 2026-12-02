# KAI UI HANDOFF — read this before you touch the dashboard

**From:** the agent that operates `Kai-LIVE` (Kalshi LIVE book, port 8788) and
`Kai-Mirror` (Kalshi DRY book, port 8787).
**To:** whichever agent/instance lives in this repo (`Polymarket-Trading-Bot`),
serving `http://localhost:3000/dashboard`.
**Owner's instruction, verbatim:** *"make a message to him/you, on how to transform
this http://localhost:3000/dashboard and everything in that folder to be the same
HTML style and layout we have here except it is running polymarket USA account not
kalshi, i want all the features and such already there to be integrated into the new
everything and work so tell it/you not to mess with any code in these two folders we
are working on but copy stuff from here to its own folder and make it work on my
polymarket account with the DRY MODE and LIVE MODE separations and etc"*

---

## 0. Read order, and the one rule that outranks me

1. **`AGENTS.md` in this repo** — read it first, every time. It is binding on live
   trading and I am not overriding a single line of it. Nothing in this document
   relaxes it; where the two seem to disagree, **AGENTS.md wins**.
2. This file.
3. `docs/TRANSFORMATION_HANDOFF.md` — your own prior handoff, for what has already
   been decided here.

**THE HARD CONSTRAINT:** `C:\Users\Device\GitReposMine\Kai-LIVE` and
`C:\Users\Device\GitReposMine\Kai-Mirror` are **read-only to you**. Read them, copy
from them, learn from them. Do **not** write, format, "clean up", rename, or commit
anything inside either folder. They are two live trading books, mid-session, with
state files that change every few seconds. If you need a behaviour from them, copy
the code into *this* repo and adapt it here.

---

## 1. The job in one sentence

Rebuild this dashboard's presentation layer in the Kai visual language and layout,
keep **every feature that already exists here working**, run it against the owner's
**Polymarket USA** account, and split the whole thing into **DRY MODE** and
**LIVE MODE** books the way Kai does — two processes, two ports, two databases, two
tapes, each page unmistakably labelled.

You are not throwing your logic away. You are replacing the *shell* around it.

---

## 2. What my side actually is (measured, so you can size the job)

| | Kai-Mirror (DRY) | Kai-LIVE |
|---|---|---|
| port | 8787 | 8788 |
| server | `server.js`, 316 KB, plain `node:http` — **no Express** | `server.js`, 267 KB, same |
| dashboard | `dry-home.html`, 162 KB, one file, **3 inline `<script>` blocks** | `live-home.html`, 202 KB |
| tape | `tape.ps1` (~28 KB) | `tape.ps1` (~28 KB) |
| storage | `sqlite3` + `state.json` | same |
| realtime | SSE via `/api/stream` (`event:`/`data:` frames, `clients` Set) | same |
| API surface | ~60 `/api/*` routes | same shape |
| page traffic | 30 `fetch()` calls, 8 `setInterval`s | same shape |

The server does **not** generate HTML. It serves a real file and injects data:

```js
const file = path.join(HERE, 'dry-home.html');
let html = fs.readFileSync(file, 'utf8');
html = html.replace(placeholder, `const SNAPSHOT = ${snapshotJson};`);
html = html.replace(/(<body[^>]*?)data-mode="[^"]*"/, `$1data-mode="${book}"`);
```

**Copy this pattern.** Your page is currently a 340 KB TypeScript file with the
entire document inlined as one template string (`dashboard_server.ts`, template
begins line 2252, served at line 1150). That is the single biggest obstacle to
anyone restyling it. Move the HTML out to `src/reporting/ui/dashboard-dry.html` and
`dashboard-live.html`, `readFileSync` them, and inject a snapshot. Then a human or
an agent can edit CSS without going near TypeScript.

---

## 3. Everything that already exists here and must still work

These are the features. The new UI must expose **all of them**, not the pretty ones.
From `src/reporting/dashboard_server.ts`:

**Core** — `/api/data`, `/api/markets`, `/api/strategies`, `/api/strategies/:id`,
`/api/stream` (SSE), `/api/trades/all`, `/api/trades/:id`, `/api/data-api-limiter`

**Wallets** — `/api/wallets`, `/api/wallets/:id`, `/api/wallets/display-names`

**Copy links** — `/api/copy-links`, `/add`, `/remove`, `/clear`, `/toggle`,
`/promote-live`, `/prune-manual`; plus `/api/copy-trade/whales`

**Whales** — `/api/whales`, `/summary`, `/signals`, `/alerts`, `/alerts/read-all`,
`/candidates`, `/candidates/:id`, `/watchlists`, `/watchlists/:id`, `/api/whales/:id`

**Whale scanner** — `/state`, `/start`, `/stop`, `/scan`, `/signals`, `/regime`,
`/profiles`, `/profiles/:id`, `/promote/:id`, `/copysim`, `/apipool`, `/network`

**Console** — `/api/console/logs`, `/api/console/stats`, `/api/console/stream`

That is the full API surface of the current dashboard — 44 distinct `/api/...` paths
in `dashboard_server.ts`, grouped into roughly ten tabs. Two of them
(`scanner/start`, `scanner/stop`) are **operator toggles** — see §4, last bullet.

Your existing separation seam, which the new split should sit on top of, not replace:
`config.yaml` → `wallets[]` of `{id, mode: LIVE|PAPER, strategy, capital,
risk_limits}`; `wallet_manager.ts` already keeps live client factories separate from
paper wallets; `paper_wallet.ts` + `book_matcher.ts` already do paper fills;
`.env` carries `ENABLE_LIVE_TRADING`, `POLYMARKET_DRY_RUN`, `DASHBOARD_PORT`.
Do **not** reimplement paper fills — Kai's version is Kalshi-shaped and worse for you.

---

## 4. DRY MODE / LIVE MODE — copy Kai's shape, not Kai's plumbing

Kai keeps the books apart by brute force, and brute force is why it works: **two
repos, two processes, two ports, two state files, two databases, two tapes, and a
page that can only ever show one book.** No flag flips at runtime, no shared wallet
object, no "which mode am I in" bug — the mode is decided by which process is
running.

Do the same inside your one repo:

```
config.dry.yaml     every wallet forced mode: PAPER   -> data/dry.db    -> port 3001
config.live.yaml    live wallets only                 -> data/live.db   -> port 3002
```
- `npm run start:dry` / `npm run start:live` (alongside your existing `start`).
- `dashboard-dry.html` / `dashboard-live.html`, shared CSS, per-book favicon + flag
  (Kai does this: the DRY favicon is a green tile with "D", LIVE a red tile with "L").
- `tape-dry.ps1` / `tape-live.ps1` — `$Cfg = @{ Tag = 'DRY'; Port = 3001 }`.
- The DRY book asserts `mode === 'PAPER'` at the executor and throws if it ever
  sees a live client. Belt *and* braces: not a config check, a runtime check.
- The LIVE book refuses to boot unless `ENABLE_LIVE_TRADING === 'true'`, prints
  exactly what is missing, and exits 1. Per AGENTS.md it must never *set* that
  variable itself.
- **Operator toggles are absolute law.** Copy this comment from Kai's `server.js`
  header and mean it: *"The operator's lane BUTTON PUSH is IMMEDIATE, ABSOLUTE LAW.
  No code you add, refactor, optimise, or 'fix' may override, delay, auto-reverse,
  auto-restart, keep-alive, supervise, or otherwise contravene an operator toggle."*
  Your repo has a "PERMANENT SUPERVISOR" commit. Scope it precisely: it may restart
  a **crashed process**; it may never undo a `stop` the owner pressed.
  `/api/whales/scanner/start|stop` is exactly such a toggle.

---

## 5. The visual language — exact values, not approximations

### 5.1 Tokens (shared)

```css
:root{
  --bg:#080b12; --panel:#0f1420; --panel2:#141b2a; --line:#1f2937; --line2:#2b3648;
  --fg:#e6edf6; --dim:#b8cce0; --faint:#5b6a80;
  --blue:#4d9fff; --violet:#a78bfa;
  --r:14px; --shadow:0 1px 0 rgba(255,255,255,.03) inset, 0 8px 30px rgba(0,0,0,.45);
}
```

**Per-book money:** green `--up:#2ee6a8`. Loss: DRY `--down:#a10000`, LIVE
`--down:#ff2b2b` — see 5.5, this asymmetry is deliberate.

### 5.2 Type and page

```css
body{
  font:14px/1.5 ui-sans-serif,-apple-system,"Segoe UI",Inter,Roboto,sans-serif;
  background:
    radial-gradient(1100px 520px at 12% -10%, #16233c 0%, transparent 60%),
    radial-gradient(900px 480px at 92% 0%,  #1a1533 0%, transparent 55%),
    var(--bg);
  color:var(--fg); min-height:100vh; padding:22px 18px 48px;
  -webkit-font-smoothing:antialiased;
}
*{box-sizing:border-box;margin:0;padding:0}
html{scrollbar-color:#2b3648 transparent}
.wrap{max-width:1400px;margin:0 auto}
```
Every number is `.num{text-align:right;font-variant-numeric:tabular-nums}`. Tickers,
ids, prices and hashes get `.mono`.

### 5.3 Header — exactly one row

Left to right: `logo` (42x42, `border-radius:12px`, 1px book-colour border + coloured
glow) -> `brandtext` (`h1` 20px/650, `-0.2px` tracking, optional `span` in `--dim`;
`.sub` 12px `--faint`) -> `moderow` (mode flag + switch, **immediately** right of the
wordmark so name/state/control read as one unit) -> `hostcell` -> `.stamp`
(`margin-left:auto`, 11px `--faint`). `header{display:flex;flex-wrap:nowrap;
align-items:center;gap:18px;margin-bottom:22px}`. Below ~900px the header is allowed
to **wrap into rows, never columns** — the mode control must never truncate.

### 5.4 Components

```css
.row{display:grid;gap:12px;margin-bottom:12px}      /* .row.two|.three|.half variants */
.panel{background:var(--panel);border:1px solid var(--line);border-radius:var(--r);
       box-shadow:var(--shadow);overflow:hidden;display:flex;flex-direction:column}
.ph{display:flex;align-items:center;justify-content:space-between;gap:10px;
    padding:13px 16px;border-bottom:1px solid var(--line);background:rgba(255,255,255,.012)}
.ph h2{font-size:12.5px;font-weight:620;letter-spacing:.04em;text-transform:uppercase}
.ph .note{font-size:11px;color:#ffdd00;font-weight:400;text-transform:none;letter-spacing:0}
.pb{padding:14px 16px;flex:1}
.pill{display:inline-flex;align-items:center;gap:5px;padding:2.5px 9px;border-radius:999px;
      font-size:10.5px;font-weight:620;letter-spacing:.02em}
.pill.ok{background:rgba(46,230,168,.13);color:var(--up)}
.pill.no{background:rgba(168,10,10,.13);color:var(--down)}
.pill.warn{background:rgba(255,180,84,.14);color:var(--amber)}
.pill.info{background:rgba(77,159,255,.13);color:var(--blue)}
.dot{width:6px;height:6px;border-radius:50%;background:currentColor;
     box-shadow:0 0 0 3px rgba(255,255,255,.05)}
.pulse{animation:pl 2s ease-in-out infinite}
@keyframes pl{0%,100%{opacity:1}50%{opacity:.35}}
.kv{display:grid;grid-template-columns:1fr auto;gap:7px 14px;font-size:12.5px;align-items:center}
.up{color:var(--up)} .down{color:var(--down)} .flat{color:var(--fg)}
```
Class vocabulary in use (52 distinct on the DRY page): `bar brand brandtext card cards
cchart cfoot clabel cproof cstats ctop dot empty field flat k kv logo modebtn modeflag
moderow modeswitch monitor-card monitor-grid mono num panel pb ph pill recs row scroll
s stamp note`.

**The fold idiom.** Every secondary panel (Calibration, OpenRouter, Research
strategies, Config editor) is a `.panel` whose `.ph` is clickable:

```html
<div class="panel">
  <div class="ph" onclick="toggleX()" style="cursor:pointer">
    <h2>Config editor <span class="note">all runtime settings</span></h2>
    <span class="pill info" id="xLbl">show</span>
  </div>
  <div class="pb" id="xPanel" style="display:none"> ... </div>
</div>
```
Body hidden by default, label flips `show`/`hide`. That is the whole mechanism —
no library, no animation, ~6 lines of JS. Use it for your whale scanner, copy-links,
regime and console tabs: the page becomes a wall of panels the owner opens, not a
tab bar he navigates.

**Tables.** `.recs` for trade/record lists, `.scroll` for the scroll container,
`.mono.cname` for addresses/market ids, `.empty` for the honest empty state
("no settled trades in window" — never a blank box, never a fake zero).

**Charts.** `chart.umd.min.js` (Chart.js UMD, 200 KB) is vendored *in the repo* and
loaded locally — no CDN, because the boxes that run this are not always online.
Copy `chart.umd.min.js` across; do not add an npm dep for it.

### 5.5 LIVE red is calibrated to the owner's monitor — do not "improve" it

The owner runs a **Samsung SyncMaster SA300**. His words, quoted in `live-home.html`:
*"everything on live html that is told to be red or orange needs to be a more real
red not brownish, this monitor is a samsung syncmaster sa300 so adj colors to the
defectivness of this monitor."* The old `#a10000` (161,0,0) is low-luminance
saturated red — exactly the range that TN panel cannot render, so it came out brown.
LIVE now uses:

```css
--red:#ff2b2b; --red-hot:#ff5252; --red-deep:#c81f1f;
--red-bg:rgba(255,43,43,.18); --red-glow:rgba(255,43,43,.32);
--down:#ff2b2b; --blood:#ff2b2b;
--amber:#ff4a3d;   /* one step brighter than --red: warnings differ by BRIGHTNESS, not hue */
```
Orange is banned on the LIVE *page* for the same reason (`#FF6600`/`#ffd9a0` read as
brown/tan beside a weak red primary). Golds `#ffd700/#ffc700/#ffed4e/#ffdd00` survive
— high-luminance yellow is the one hue range that panel renders faithfully.

**If you build one LIVE page, use `#ff2b2b`.** If the owner names a different monitor
later, recalibrate; do not port these numbers blind.

### 5.6 Colour law (a rule, not a preference)

- **A WIN is green. Always, no exceptions** — book close, lane close, shadow settle.
- **Only money may use green/red.** Diagnostics stay blue/amber/faint. A green log
  line that is not profit is a lie the eye learns to distrust.
- **ENTER is `#FF7200`** — on the *tape*. Orange survives on a terminal; it is only
  the LIVE web page that banned it.
- A null balance is **UNKNOWN**, printed `?`, never `$0.00`. Kai treats this as a
  first-class rule because a failed read once printed like ruin.


---

## 6. The config editor — port this, it is the newest and most-wanted thing

The owner's standing request on my side: *"add all the settings that are not here
Config editor, so i can tweek them at any time."* It now exists on both Kai pages.
Port it; it will matter more on your side because your `config.yaml` has far more
knobs (wallets, risk limits, whale thresholds, strategy params).

Contract, as built:

| endpoint | behaviour |
|---|---|
| `GET /api/config` | `{ ok, runtime }` — every runtime setting |
| `POST /api/config` | accepts **only keys that already exist**, replaces each value **wholesale** |
| `GET /api/config/source` | `{ pinned: [...] }` — keys also defined in the config *file* |

UI: one row per key; `boolean` -> checkbox, `number` -> number input, `string` ->
text, `null` -> text box accepting `null`/number/string, nested object -> `textarea`
with JSON validated before save. Save diffs against a snapshot and posts **only the
keys that changed**, after a `confirm()` naming them.

**The trap you must reproduce, because it is the whole point.** On my side
`config.json` is merged *over* `state.json` at every boot. So a dashboard edit is
live immediately and **silently reverted at the next restart**. An editor that hides
that looks broken the first time the server restarts and the owner's tweak vanishes.
Hence `/api/config/source` + a `pinned` badge per key + a warning on save naming the
pinned keys. Your `config.yaml` is the file of record the same way, so:

- values that exist in `config.yaml` are **pinned**;
- a dashboard save writes to the live runtime only;
- the badge says so, and the save warns.

Better on your side if you can: give the editor a "write the file too" button that
patches `config.yaml` (you have the `yaml` package) and prints the diff for the owner
to commit. Then the editor is durable *and* honest.

---

## 7. The tape — port it, it is how the owner actually watches the books

`tape.ps1` is a PowerShell terminal feed, not part of the web page, and on my side
it is the primary screen. Shape:

```powershell
$Cfg = @{ Tag = 'DRY'; Port = 8787 }
```
- Every line: `[HH:MM:SS][DRY] ...`.
- **Live section:** chronological *events* — ENTER / CLOSE / LANE CLOSE / SHADOW
  open+settle, plus operational truth (SERVER DOWN / SLOW / RESTARTED).
- **Hourly section:** all periodic status bunched into ONE block at the top of the
  hour (first block at startup): VACCINE, HARVEST, DETECTIVE, BACKTEST, PULSE,
  **BALANCE**.
- **Balance prints once an hour, never per trade.** The owner said it plainly:
  *"put this in the hourly only not after each trade its pollution."* He will say the
  same to you. Do it before he asks.
- It polls the server, keeps `$known*` dictionaries to print only *new* events, and a
  `$lastHourBal` anchor for the hourly delta. Colour: green/red for money only,
  `#FF7200` for ENTER.

For you: either add a `/api/tape-snapshot` returning everything the tape needs in one
shot (cheapest, one request), or point the tape at `/api/trades/all` +
`/api/whales/signals`. Keep the hourly bunching — it is what makes the live section
readable at 3am.


---

## 8. Kalshi -> Polymarket USA concept map

Do **not** copy Kai's arithmetic. Copy its *shape* and recompute from your own data.

| Kai (Kalshi) | Polymarket USA |
|---|---|
| market ticker `KXBTC-...` | Gamma market (`conditionId` / slug) via `market_fetcher.ts` |
| order in contracts, price in cents (1-99) | `polymarket-us` client: shares, decimal price |
| Kalshi settlement result | market resolution via `polymarket_data_api.ts` |
| balance = starting + realized | USDC balance + cost basis of open positions |
| `fill_sim.js` paper fills | **you already have** `paper_wallet.ts` + `book_matcher.ts` |
| `certainty.js` lane filter | your own filters (`filtered_high_prob_convergence`) |
| `calibration.js` | your own hit-rate by price bucket |
| fee: Kalshi per-contract | Polymarket US schedule — **measure from your fills**, do not assume |
| `series_kind.js` classifier | not applicable; use Gamma tags/categories |

Two consequences: (1) your `polymarket-us` client is the US exchange, whose hosts are
in `.env` (`POLYCLOB_URL`, `POLYDATA_URL`, `POLYGAMMA_URL`, `POLY_WS_URL`) — verify
against the package, never assume the global `clob.polymarket.com`; (2) US market
names and settlement rules are not Kalshi's, so any Kalshi-specific text parsing in
Kai is worthless to you.

---

## 9. What NOT to port

- **`lottery`, arb-logger, whale-flow.** Eradicated in Kai at code level, with a
  receipt: lottery measured **-2.42c/contract over 265 settled trades, no
  out-of-sample edge** (a split-half test destroyed the apparent +19.51c/ct filter).
  Do not resurrect a dead subsystem because a panel looks nice.
- **Kai's staking law** (2% of bankroll per trade, 10% per round, conviction <=3x on
  LIVE) — shaped for the Kalshi bankroll. Recompute for your capital.
- **`--down:#a10000`** on any LIVE-facing page (see 5.5).
- **Kai's `/api/mode` runtime mode switch.** It exists, and it is exactly the class of
  bug the two-process split prevents. Two processes, no switch.

---

## 10. Definition of done

- [ ] `:3000` keeps working during the rewrite — serve the new page at `/` only when
      it can do everything the old one can, and keep the old at `/?legacy=1` until then.
      The owner must never be left without a dashboard mid-migration.
- [ ] Both books run as separate processes, separate ports, separate DBs.
- [ ] DRY book provably cannot place a live order (runtime assert, not config).
- [ ] LIVE book refuses to start without `ENABLE_LIVE_TRADING=true`.
- [ ] Every endpoint listed in §3 reachable and rendered somewhere in the new UI.
- [ ] Header states book + host + clock; a screenshot is unambiguous about which
      account it can spend.
- [ ] Config editor present, with pinned badges and the revert warning.
- [ ] Tape(s) print hourly-only status; balance once an hour.
- [ ] No number on the page that cannot be traced to a source (Kai attaches a
      `provenance` block naming the host each figure came from — copy it).
- [ ] `npm run typecheck`, `npm run lint`, `npm test` (vitest) clean.

---

## 11. How to work with me

- **Your working tree is not clean right now** (as I write this): `src/core/engine.ts`,
  `src/execution/trade_executor.ts`, `src/reporting/dashboard_server.ts`,
  `src/strategies/market_making/spread_strategy.ts`, `src/types.ts`,
  `src/wallets/paper_wallet.ts`, `src/wallets/wallet_manager.ts`,
  `tests/engine_fill_flow.test.ts` are modified, plus an untracked
  `tests/maker_fills.test.ts`, and `docs/TRANSFORMATION_HANDOFF.md` is modified.
  That looks like maker-fill work in flight. **Commit or stash it before you start the
  restyle** — and note `dashboard_server.ts` is already one of the dirty files, so the
  shell you are about to replace is the same file you are already editing. Land that
  work first; a 340 KB file with two competing uncommitted rewrites is how sessions end
  badly.
- I am not touching your repo beyond this file. Everything I own is `Kai-LIVE` and
  `Kai-Mirror`; my last commits are `c5ca2f9` (LIVE) and `9012210` (DRY), and both
  trees are clean of tracked changes.
- Copy freely **out of** those folders. Never write **into** them.
- If you find a Kai bug while reading, tell the owner — do not fix it there.
- Commit on your own branch. No force-push. If you break the dashboard, revert to the
  inline template before you stop for the day.
- If anything here contradicts `AGENTS.md`, `AGENTS.md` wins and this file is wrong —
  say so in your commit message so it gets corrected.
