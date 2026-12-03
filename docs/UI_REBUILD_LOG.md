# UI REBUILD LOG — Polymarket dashboard, Kai visual language

Working record for the rebuild requested in `KAI_UI_HANDOFF.md`. One section
per session, newest last. Every number here was measured on this box, not
estimated. `AGENTS.md` outranks both this file and the handoff.

---

## Session 1 — 2026-12-02 — Phase 1: lift the page out of the TypeScript

### 1.1 Baseline measured before any edit

All three gates were **already green on the dirty tree**, which means the
in-flight maker-fill work is landable and was not the obstacle the handoff
feared:

| gate | command | result |
|---|---|---|
| typecheck | `node node_modules\typescript\bin\tsc -p tsconfig.json --noEmit` | exit 0 |
| lint | `npm run lint` | exit 0 |
| tests | `node node_modules\vitest\vitest.mjs run` | 33 files / 388 tests passed |

The in-flight diff (`git diff --stat`) was `engine.ts +233`, `paper_wallet.ts
+199`, `dashboard_server.ts +3/-3`, plus small changes in `trade_executor.ts`,
`spread_strategy.ts`, `types.ts`, `wallet_manager.ts`, `engine_fill_flow.test.ts`
and an untracked `maker_fills.test.ts`.

**The `dashboard_server.ts` part of that dirty work was only 3 lines, and both
were inside the page itself** — two `fetch()` calls given an `AbortController`
timeout (`ctWalletMap`, `loadCopyTrade`). They travelled into
`dashboard.html` intact, so there was never a "two competing rewrites" hazard
in the server code: the risk was entirely inside the template literal, and the
template literal is exactly what this phase moved.

### 1.2 What landed

| before | after |
|---|---|
| `src/reporting/dashboard_server.ts` — 347,757 B, 5,967 lines, page inlined as one template literal from line 2252 | 114,315 B, 2,253 lines — router + API only |
| — | `src/reporting/ui/dashboard.html` — 228,954 B, 3,714 lines, real editable HTML |
| — | `src/reporting/ui/dashboard_page.ts` — loads the page, throws if missing |
| — | `scripts/copy_ui_assets.mjs` — `npm run build` now copies `ui/` into `dist/` |
| — | `tests/dashboard_page.test.ts` — 4 tests locking the wiring |

`getDashboardHtml()` is still the name the router calls
(`res.end(getDashboardHtml())`, line ~1148); it is now imported from
`./ui/dashboard_page` instead of being a template literal. Nothing else in
`dashboard_server.ts` changed.

### 1.3 Proof the move changed no behaviour

The page is byte-identical, proven three independent ways:

1. **Extraction is self-verifying.** `.runtime/ui_extract.mjs` isolates the
   template literal escape-aware, then materialises it through
   `new Function('return ' + literal)()` — i.e. it evaluates the *actual*
   literal rather than copy/pasting characters, so escape sequences and
   CRLF->LF normalisation are handled by the same rules the runtime uses.
2. **sha256 against the running server.** Extracted page
   `f70b9e23deb24bbe75dcfefada45acf67963eb7e3692ef568944b67b1a065cfe`
   = what `:3000/dashboard` was serving at that moment (226,344 chars).
3. **End-to-end on the compiled build.** `.runtime/e2e_page_probe.mjs` boots
   the real `DashboardServer` on port 3999 (with `WALLETS_DB_PATH` pointed at a
   throwaway file and no `ENABLE_LIVE_TRADING` in the environment, so no wallet
   is restored and no exchange call can happen) and checks:

   ```
   PASS  GET /dashboard -> 200
   PASS  content-type is html          text/html; charset=utf-8
   PASS  cache-control no-store        no-store, must-revalidate
   PASS  page bytes match golden baseline
   PASS  GET / still serves the dashboard
   PASS  GET /api/data -> json
   PASS  GET /api/wallets -> 200
   PASS  unknown route -> 404
   ```

Gates after the change: typecheck 0, lint 0, **34 files / 392 tests passed**
(388 existing + the 4 new ones).

A real bug was caught this way: the first version of the loader resolved
`dashboard.html` only via `process.cwd()`, because the asset sits *beside*
`dashboard_page.js` in `dist`, not in a `ui/` subdirectory. Fixed — it now
resolves next to the module first, then falls back.

### 1.4 Corrections to `KAI_UI_HANDOFF.md` (measured, not guessed)

| handoff says | actually |
|---|---|
| `.env` carries `ENABLE_LIVE_TRADING`, `POLYMARKET_DRY_RUN`, `DASHBOARD_PORT` | **`POLYMARKET_DRY_RUN` is not in `.env` at all.** Dry run is the default because `polymarket_wallet.ts` places a real order only when `POLYMARKET_DRY_RUN === 'false'`. `ENABLE_LIVE_TRADING` exists and is **blank** -> LIVE is disarmed. |
| "44 distinct `/api/...` paths in `dashboard_server.ts`" | The **router** has **20 exact paths + 5 prefix families**; everything under `/api/whales*` is delegated wholesale to `WhaleAPI`. The 44+ figure came from counting path strings in the whole file, which included the page's own `fetch()` targets. |
| served at line 1150 | `createServer` at 1053, page served at **1151** (`res.end(getDashboardHtml())`). Trivial, but line references age fast — cite symbols, not lines. |
| "config.yaml is the file of record the same way" as Kai's `config.json` | `config.yaml` has `environment.enable_live_trading: true` **and** a real `live_cross_market_arb` LIVE wallet (capital 100). `config_loader.ts` ANDs that flag with `ENABLE_LIVE_TRADING === 'true'`, so the net state is disarmed — but a `config.live.yaml` split must not simply *copy* `config.yaml`, and a DRY book forcing `mode: PAPER` would silently convert that LIVE wallet. This is why the handoff's runtime assert (not config check) is the right call. |

Confirmed as described: `polymarket-us@0.1.1` + `polyUsaClientFactory` +
`PolymarketWallet` (USA account is already the target), `paper_wallet.ts` +
`book_matcher.ts` do paper fills, `src/reporting/dashboard_server.ts` was
339.6 KB with the page starting at line **2252 exactly**.

### 1.5 Safety statement for this session

- No order path touched. No live arming. `ENABLE_LIVE_TRADING` left blank,
  `POLYMARKET_DRY_RUN` never created, `config.yaml` untouched.
- No lane state touched: nothing calls `pauseRunner` / `resumeRunner` /
  `addRunner` / `removeRunner`.
- The supervisor task and the running bot (PID 1168) were not stopped,
  restarted or duplicated. `:3000` served HTTP 200 / 228,954 B throughout.
- The Kai folders were **not** written to, and nothing was read out of them in
  this session either — phase 1 needed no Kai source.
- Nothing committed: the owner's in-flight work plus phase 1 sit in one working
  tree for them to review and land together.

### 1.6 Note on an unrelated pre-existing condition

`.runtime/supervisor.log` shows intermittent `health check FAILED (1/3)` at
10:08, 10:11, 10:14 and 10:40 — with healthy heartbeats in between and the
same PID (1168, up since 07:13) throughout. A `:3000/dashboard` request from
this session timed out once and succeeded on retry. That is the known
event-loop starvation / wedge pattern the handoff already tracks; it predates
this session and is **not** caused by the extraction. It does matter for the
rebuild: the new page must not add per-poll `fetch()` load (Kai's page makes
30 `fetch()` calls and runs 8 `setInterval`s — do not port that shape blindly
onto this server).

---

## Remaining phases (not started)

Ordered so the dashboard is never down, per handoff §10.

2. **Restyle, one book.** Port the Kai tokens/header/panel/fold CSS (§5) onto
   `dashboard.html`, keeping every existing tab reachable. Serve the new page
   at `/` only when it can do everything the old one can; keep the old one at
   `/?legacy=1` until then.
3. **Two books, two processes.** `config.dry.yaml` (every wallet forced PAPER,
   `data/dry.db`, port 3001) and `config.live.yaml` (LIVE only, `data/live.db`,
   port 3002); `npm run start:dry` / `start:live`; per-book favicon, mode flag
   and header label; DRY asserts `mode === 'PAPER'` at the executor; LIVE
   refuses to boot unless `ENABLE_LIVE_TRADING === 'true'` **and** prints what
   is missing (it must never set the variable itself).
4. **Config editor** — `GET/POST /api/config`, `GET /api/config/source` with
   `pinned` badges for anything that also lives in `config.yaml`, plus a
   "write the file too" path using the already-present `yaml` package.
5. **Tape** — `tape-dry.ps1` / `tape-live.ps1`, `[HH:MM:SS][DRY]` prefix,
   events streamed live, all periodic status bunched into one hourly block,
   balance once an hour and never per trade.
6. **Provenance + honest empty states** — no figure on the page without a
   named source; `?` for an unreadable balance, never `$0.00`; `.empty`
   states instead of blank boxes.

Open questions for the owner before phase 3:

- Should `live_cross_market_arb` (capital 100) appear in the LIVE book as-is,
  or be re-created as a LIVE LANE with an explicit budget?
- Ports 3001/3002 as the handoff proposes, or keep `:3000` as the DRY book and
  give LIVE the second port (the tape and the owner's bookmarks already point
  at 3000)?

---

## Session 2 — 2026-12-02 — The tape (`tape.ps1`)

### 2.1 What landed

`tape.ps1` (repo root, ~390 lines) — the terminal feed from handoff §7, built in
the Kai shape against *this* server. Read-only: it only GETs.

```
.\tape.ps1                      # DRY book on :3000
.\tape.ps1 -Port 3002 -Tag LIVE # for the two-process split to come
.\tape.ps1 -Once                # print the hourly report once and exit
```

* every line `[HH:mm:ss][DRY] ...`
* **live section** — ENTER / EXIT fills, RISK rejections, WALLET and ENGINE
  lifecycle, errors, and SERVER DOWN / SLOW / RESTARTED
* **hourly section** — BAL / EXCH / LANES / FILLS / WHALES / LIMIT / QUIET in one
  block at the top of the hour, first block at startup
* **balance prints once an hour**, never per trade
* ENTER is `#FF7200` truecolor with a Yellow fallback, green/red are money only,
  a balance that is not known prints `?`

### 2.2 Why it polls what it polls (the wedge matters)

`/api/trades/all` is **343 KB / ~400 ms** and `/api/data` is **80 KB / ~300 ms**;
`/api/console/logs` is **~50 KB / 32 ms**. So:

* the live feed reads the **console ring buffer** (cheap) every 4 s, not the trade
  ledger — polling 343 KB every few seconds would feed the exact event-loop
  starvation that already bites this box;
* `/api/data` + `/api/trades/all` are fetched **once an hour** for the report, and
  once more only when an exit needs its P&L;
* on an EXIT the realised P&L is taken from the server's own ledger rows (the same
  ones the dashboard prints), cached 5 s — never re-derived here. Two accountants
  on one book is how numbers start disagreeing.
* routine chatter (`SIGNAL` "Generated 50 signal(s)", `ORDER` sizing, `DEPTH`
  drops, no-fills) is **counted, not printed**, and reported as the hourly `QUIET`
  line — so silence is never mistaken for inactivity, and the one line that
  matters is not buried.

### 2.3 Three bugs found by actually running it

| symptom | cause | fix |
|---|---|---|
| `BUY NO ??1` instead of `x1` | the server sends `application/json` with no charset, so PowerShell 5.1 guesses Latin-1 and shatters the bot's `×` into two replacement chars *before* the script sees it | `J()` now decodes `RawContentStream` bytes as UTF-8 explicitly; a `Sanitize()` pass also transliterates `×`/em-dash/curly quotes so a legacy code page cannot mangle a line |
| "tape attached at event #0" then 200 old lines | a busy-start made the seed call return null, and the loop then replayed the whole ring buffer | failed seed now sets the mark on the **first good poll** instead of replaying |
| tape appeared frozen after the banner | not a bug — the server was mid-wedge and the seed request waited out its timeout | kept (honest), and the tape now distinguishes DOWN (refused connect) from SLOW (open port, no answer) |

**Server-side nit worth fixing later:** `json()` in `dashboard_server.ts` should
send `application/json; charset=utf-8`. Every non-browser client that sniffs the
charset will otherwise mis-decode non-ASCII in messages.

### 2.4 What the tape says about the DRY book right now (measured 2026-12-02 12:13)

```
BAL    paper equity $344.77 = capital $350.00 + realized -4.72 unreal -0.51 | LIVE capital $0.00
EXCH   4 LIVE wallet(s), exchange truth $0.08
LANES  41/45 running | 4 paused | PAPER 41 LIVE 1 LANE 3 | open positions 169
FILLS  738 trades | volume $245.86 | W 11 L 577 | realized -5.01
WHALES scanning | scan 75.0% 379/455 mkts | qualified 116 promoted 17 | batch 16 | err none
LIMIT  1.1 rps | tokens 0.07/8 | penalty none
```

**DRY is on, and this is why it cannot spend:** `ENABLE_LIVE_TRADING` is blank in
`.env`, and `config_loader.ts` computes `enableLiveTrading = configFlag AND env`,
so the `environment.enable_live_trading: true` in `config.yaml` is inert. Even if
it were armed, `polymarket_us` orders stay `preview()` until
`POLYMARKET_DRY_RUN === 'false'`, and that variable does not exist. The 4
LIVE/LIVE_LANE wallets holding $0.08 of exchange truth are the only objects that
could ever move real money, and neither gate is open.

**Two things the tape revealed that the dashboard's "41 running" hides:**

1. **The book is risk-saturated.** Most lanes that fire a signal are rejected:
   `Risk rejected: Max open trades exceeded` (PolyFake-01/06/07) and
   `Risk rejected: Insufficient balance: need $0.18, have $0.00` (PolyFake-03).
   169 open positions across 41 paper lanes, and `max_open_trades` is reached on
   the busiest ones. "Running" means the runner is attached; it does not mean the
   strategy can open anything. Fills are therefore rare in a short sample — that
   is book state, not a tape fault, and no line was invented to fill the screen.
2. **4 lanes are paused** (operator choice, preserved across restarts). Resuming
   them is the owner's START button only — `AGENTS.md` forbids any agent from
   changing lane state, so this session left them paused.

### 2.5 Not done yet

* `/api/tape-snapshot` — one atomic request for the tape (handoff §7's "cheapest"
  option). Today the tape makes 1 small poll every 4 s plus one heavy pair per
  hour; a snapshot endpoint would make the hourly block cheap too.
* `tape-dry.ps1` / `tape-live.ps1` — the script already takes `-Port`/`-Tag`, so
  the split is two thin wrappers once phase 3 exists.

---

## Session 3 — 2026-12-02 — Two books, two repos, two folders

### 3.1 What landed

| | DRY book | LIVE book |
|---|---|---|
| folder | `C:\Users\Device\GitReposMine\Polymarket-Trading-Bot` | `C:\Users\Device\GitReposMine\Polymarket-LIVE` |
| remote | `RepoHere1/Polymarket-Trading-Bot` | `RepoHere1/Polymarket-LIVE` |
| dashboard | `:3000` | `:3002` |
| tape | `.\tape.ps1` — tag DRY | `.\tape.ps1` — tag LIVE (defaults changed) |
| config.yaml | PAPER wallets only, `enable_live_trading: false` | LIVE wallet only, `enable_live_trading: true` |
| `.env` | unchanged | own copy: `DASHBOARD_PORT=3002`, `BOOK_MODE=LIVE`, **`ENABLE_LIVE_TRADING` left blank** |
| data | its own `.runtime\` | its own `.runtime\` (empty — no DB copied) |
| `node_modules` | its own | its own (100 MB bootstrap copy, then independent) |

Nothing is shared. The LIVE tree was exported with `git archive HEAD` — no `.git`,
no `.runtime`, no `node_modules`, no `.env` travelled with it, so no database or
secret is shared by construction.

### 3.2 The fence, in code and proven

`src/core/book_mode.ts`, driven by `BOOK_MODE` (set by each repo's start scripts):

* **DRY refuses live wallets in config** — `assertConfigMatchesBook` throws, naming
  the offending wallets.
* **DRY refuses to send a live order** — `PolymarketWallet.placeOrder` calls
  `bookMode(env)` *before any other gate* and throws. This is the fence that
  actually protects money: config can be edited by anyone, a throw at send time
  cannot. (Deliberately a *send-time* check, not a construction-time check —
  refusing to construct would crash the DRY bot on boot while live lanes are
  still being cleaned up.)
* **LIVE refuses paper wallets in config**, and **refuses to boot at all unless
  the owner has armed `ENABLE_LIVE_TRADING=true`**. It never sets that variable;
  the error message says so verbatim (AGENTS.md rule 2).

Verified against the compiled output of both repos, not just the source:

```
DRY  config: 11 wallets, modes=PAPER, enableLiveTrading=false
DRY  boot assert: PASS
LIVE boot assert rejects the DRY config: PASS
DRY  order fence: PASS - "DRY book: refusing to send a live order..."

LIVE config: 1 wallet, modes=LIVE
LIVE disarmed boot REFUSED: "LIVE book refuses to start: ENABLE_LIVE_TRADING is not true..."
LIVE armed boot: PASS
DRY  mode refuses the LIVE config: PASS
```

`tests/book_mode.test.ts` locks all of it (8 tests). Gates in both repos:
typecheck 0, lint 0, build 0, **DRY 35 files / 400 tests** and **LIVE 400 tests**.

### 3.3 The card curve (both books)

Every wallet card now carries the Kai-style cumulative-PnL curve at the top of the
card, above the rest of its data. Implementation notes:

* **Curved, not straight** — the same Catmull-Rom spline (`ctCurvedPath`) that Kai
  gets from Chart.js `tension: 0.3`.
* **Inline SVG, not a Chart.js canvas.** This page replaces `#wallets` and
  `#wallets-live` innerHTML on every 1 s SSE tick, so a canvas chart would be
  destroyed and rebuilt ~41 times a second. An SVG path re-renders with the card,
  costs nothing, and never blinks. Chart.js's 200 KB UMD bundle is therefore not
  vendored — it would be dead weight.
* **One request for every card**: a single `/api/trades/all` every 30 s, not one
  call per card. The curve only moves when a fill closes.
* **Honest empty state** (Kai's own fix): a visible flat line at $0 captioned
  "no closed trades yet" / "1 closed trade", never a bare box and never a fake line.
* **Per book**: DRY negative is `#a30808`, LIVE negative is `#ff2b2b` (the owner's
  SyncMaster calibration, handoff §5.5). The LIVE page also carries a fixed
  `LIVE BOOK · :3002 · REAL MONEY` stamp, a `LIVE` logo and its own title.

`.runtime/spark_test.mjs` renders the curve headlessly and asserts all of the
above: empty / one-fill / many-fills, curve is cubic, winning=green, losing=red,
and every point stays inside the 54 px viewBox.

### 3.4 Push status — DRY done, LIVE blocked on one thing

| repo | commit | pushed? |
|---|---|---|
| DRY `Polymarket-Trading-Bot` | `e340f7e` | **yes** — `origin/main` matches local |
| LIVE `Polymarket-LIVE` | `3715d87` (local) | **no** — `remote: Repository not found` |

`gh` has an invalid `GH_TOKEN` (`Failed to log in to github.com using token`) and
is not otherwise authenticated, so no agent can create the new repository. Git
Credential Manager *can* push (that is how DRY got there), but only to a repo that
already exists. `RepoHere1/Polymarket-LIVE` plus four plausible alternative names
were probed — none exist.

**Owner action, one time:** create an EMPTY repo `RepoHere1/Polymarket-LIVE`
(no README, no .gitignore — the history is already committed locally), then:

```powershell
cd 'C:\Users\Device\GitReposMine\Polymarket-LIVE'
git push -u origin main
```

Nothing else is pending: the LIVE tree is committed, its `origin` is already set
to that URL, and its gates are green.

### 3.5 Two consequences of "never share data" worth knowing

1. **The 3 LIVE_LANE wallets still live in the DRY book's `wallets.db`.** Their
   rows were deliberately *not* copied into the LIVE repo — copying would move
   paper-adjacent operator state into the live book and break the one-way rule.
   Consequences: the DRY dashboard still lists 1 LIVE + 3 LIVE_LANE rows until the
   owner deletes them there (the dashboard DELETE button is the only authority);
   and those lanes must be **re-created in the LIVE book** to keep running. No
   money moves with a row — the USDC sits on the polymarket.us account either way.
   Note the DRY boot assert only polices *config*, not DB-restored rows, on
   purpose: throwing on restored rows would take the DRY bot down at startup.
   The send-time fence still makes those rows unable to spend.
2. **The supervisor belongs to the DRY book.** `PolymarketBotSupervisor` health-checks
   :3000 and relaunches `Polymarket-Trading-Bot`. Do not point it at the LIVE repo;
   the LIVE book is started by hand, deliberately, and refuses to boot unarmed.
   A LIVE supervisor is a separate decision for a later session.

---

## Session 4 — 2026-12-02 — "the charts are not there" / "9 fake cents"

Both complaints were correct, and both had one root cause each. Recorded because
each is the kind of thing that looks like a code bug and isn't.

### 4.1 The charts were never being served

`:3000` was serving the **pre-extraction page** (226,344 bytes, no `.cchart`,
no `sparkSvg`). The process had been running since 07:13 — before the page moved
out of the TypeScript file — and it holds its code in memory. Nothing was wrong
with the chart; the page the owner was looking at had never contained it.

**The rule this establishes:** a page change is not visible until
`npm run build` **and** a process restart. Verify with a live fetch, not with the
file on disk:

```
:3000  ->  230,994 bytes, .cchart yes, sparkSvg yes, sparkBoot yes
```

Then proven against real data (not synthetic series): `/api/trades/all` from the
running bot, the page's own `sparkSvg`, every wallet rendered —
**33 cards with a real curve, 4 on the honest empty state, 0 malformed**.

### 4.2 The "$0.08" was my bug: one account counted four times

Every LIVE wallet shares ONE polymarket.us account and the exchange reports the
**same** balance to each. The tape summed `exchangeUsd` across all four:

```
live_main        $0.02038
Poly-LIVE-01     $0.02038   <- same account
Poly-LIVE-02     $0.02038   <- same account
vinii-b9197f     $0.02038   <- same account
                ---------
tape printed     $0.0815    = the account x 4
```

Fixed: the account is counted **once** (account wallets only), and lane
allotments are shown as allotments, never as money:

```
LIVE   account $0.02 (exchange truth, 1 account(s) - not per-lane) | 3 lane(s) allotted $60.00, lane cash $0.06
```

The same double-count risk existed on the page in reverse: `liveCapital` is the
**LIVE THINGS tab** figure and excludes copy lanes, so it rendered **$0** while
the account held two cents. Added one authoritative field to the payload —
`liveAccountUsd` — used by both the page and the tape, so there is exactly one
number with one meaning. Real money also renders at 2dp now: `$0.02` must never
round to `$0`.

### 4.3 "$350 on the page vs $344 in the tape" was a labelling failure

`$350` is capital **allocated** to the 7 non-copy paper lanes, not cash. The tape
said "equity ... capital 350" and invited exactly the wrong reading. It now
reconciles the page's own headline instead of contradicting it:

```
BAL  paper cash $205.90 + positions $139.39 = equity $344.76 | realized -4.72 unreal -0.53 | allocated $350.00 over 7 lanes
```

`cash` = Σ availableBalance, `positions` = Σ size × avgPrice, `equity` = cash +
positions + unrealized. All three read from `/api/data`; nothing re-derived.

### 4.4 One more untruth spotted while looking

The whale line printed `scan 10.0% 4/0 mkts` right after a restart — a scanner
with counts but no denominator. It now says what is actually known:
`WHALES scanning | warming up - 4 market(s) seen, no batch yet`.

Both books carry identical logic; LIVE keeps only its own deltas (title, stamp,
logo, `#ff2b2b`, port 3002, tag LIVE).

### 4.5 `??1` — and a correction to §2.3

The owner asked what the `??` in `Risk rejected ... BUY YES ??1` meant. It was the
multiply sign in "×1 share", destroyed on the way to the screen — **and my §2.3
fix was the wrong fix**, so this section supersedes it.

What actually happens: the server wrote correct UTF-8 (`×` = `C3 97`); the body
carried no charset, so PowerShell 5.1 decoded it as Latin-1 and handed back a
**re-encoded** stream. §2.3 then decoded *that* as UTF-8 — a double decode — which
turned one `×` into two replacement characters. Hence `??`.

Two independent fixes, because each stands on its own:

1. **Server** (`dashboard_server.ts`): `Content-Type: application/json; charset=utf-8`.
   The body always was UTF-8; now it says so, for every client, not just this tape.
2. **Tape** (`J()`): read the raw wire bytes with `HttpWebRequest` and decode them
   as UTF-8 once. It no longer relies on PowerShell's charset sniffing at all, so
   it stays correct against an older server too (timeouts preserved: 15 s connect,
   15 s read).

Verified live: `BUY NO x1`, `BUY YES x2`, and **zero** `??` occurrences in a
20-second run.

---

## Session 5 — 2026-12-02 — THE BRAIN (one model, continuous)

### 5.1 What was actually there

Nothing. `grep` for `openrouter.ai`, `chat/completions`, `api.openai`,
`anthropic` across `src/` returned **zero** real usages. `AiForecastStrategy` is
a numeric factor ensemble — EMA crossover, GBM significance, half-Kelly sizing —
that had an AI name and never called a model. `OPENROUTER_API_KEY` sat in `.env`
unused. There was no panel to dismantle because there was no panel: a multi-AI
system would have been something to replace; there was only a name.

The owner's environment already declares the right shape, so the brain follows
it rather than inventing a convention:

```
BRAIN_PROVIDER = deepseek
BRAIN_MODEL    = deepseek-reasoner
LLM_TIMEOUT_SECONDS = 180
```

### 5.2 What was built

`src/brain/ai_brain.ts` — **one** provider, **one** model, thinking continuously.

* **It cannot block a tick.** The engine tick is synchronous, so an HTTP call can
  never sit inside it. Strategies call `watch()` (synchronous, queues) and read
  `verdict()` (synchronous, cache). The model call happens on the brain's own loop.
* **One request in flight**, spaced by `BRAIN_MIN_INTERVAL_MS` (default 3 s),
  with a per-market TTL (`BRAIN_TTL_MINUTES`, default 10) and a bounded watchlist
  (`BRAIN_MAX_WATCH`, default 60). 45 lanes cannot stampede a provider.
* **No fabrication.** A non-2xx, a timeout, or a reply that is not a probability
  produces **no verdict at all**. `probability` of exactly 0 or 1 is rejected (it
  cannot be bet against and is almost always the model being glib). Failures are
  retried after a cooldown, and the last error is exposed.
* **No silent failover.** If `BRAIN_PROVIDER=deepseek` there is no list of
  alternates to fall back to — a quiet switch to a different model is how "one
  brain" stops being one thing.

### 5.3 How it decides

`ai_forecast` now has two layers with different jobs:

| layer | job |
|---|---|
| factor ensemble | **screens** — which markets are worth a look, and which direction |
| the brain | **decides** — must agree with that direction before a signal survives |

```
YES signal survives only if P(YES) > 0.52
NO  signal survives only if P(YES) < 0.48
no verdict yet        -> ask, and DO NOT TRADE that market this tick
```

An absent opinion is not permission. The brain's own confidence *scales* the
signal (`confidence × (0.5 + 0.5·brainConfidence)`) — it can damp a trade, never
inflate one. Everything is still subject to the exit law: the brain decides the
ENTRY, positions still exit only on a regime flip or resolution.

While a lane is at its position cap it now runs `hydrateBrain()`: a sweep every
10 s over the 5 most liquid markets it watches, so the brain keeps a standing
view warm instead of going dark and greeting every freed slot with a cold cache.

### 5.4 Where you can see it

* `GET /api/brain` → `{enabled, provider, model, calls, ok, failed, cached, pending, lastError}`.
* The tape's hourly block prints it:

  ```
  BRAIN  deepseek:deepseek-reasoner | calls 12 ok 12 failed 0 | cached 9 pending 0
  BRAIN  OFF - no API key for provider "openrouter" (expected OPENROUTER_API_KEY)
  ```

  A disabled brain says why. It never prints as a silent zero, because an offline
  brain is exactly why an `ai_forecast` lane would stop trading.

Live on `:3000` right now:

```json
{"enabled":true,"provider":"deepseek","model":"deepseek-reasoner","calls":0,...}
```

`calls: 0` at boot is correct and worth understanding: the sweep needs 10 price
ticks per market (~2.5 min at the 15 s book poll) before a market is worth asking
about, and every `ai_forecast` lane started at its position cap. The wiring is
proven instead by test: `hydrateBrain()` queues the liquid markets, the brain is
started, a call happens, a verdict is cached.

### 5.5 Tests — 19, all green

`tests/ai_brain.test.ts`: config resolution (both providers, missing key/model,
timeout), verdict parsing (fences, prose, 0/1/out-of-range/non-numeric,
confidence clamping), and behaviour (verdict cached, asked once per TTL, no
verdict on 429, no verdict on prose, no verdict on timeout, calls spaced out,
verdicts expire, disabled brain does nothing, single process-wide instance,
and the `ai_forecast → brain` wiring end to end).

Both books carry the identical brain; LIVE keeps only its own deltas.

### 5.6 Two things only a live run could have found

**The DeepSeek key in `D:\master.env` is dead.** `401 Authentication Fails,
your api key: ****f578 is invalid`. Because `Merge-EnvFile` is last-wins and
`master.env` is merged last, `BRAIN_PROVIDER=deepseek` was forced on every start
— so the brain had a provider that could never answer. `OPENROUTER_API_KEY`, in
the same file, is valid.

The fix is deliberately NOT failover: the brain probes each provider **once at
boot** with a single 1-token call, keeps exactly one, and logs the reason the
others were rejected:

```
BRAIN provider chosen at boot — the first choice was rejected
BRAIN started (single model, continuous)
BRAIN provider accepted        →  provider=openrouter model=deepseek/deepseek-chat
```

A key that dies *later* produces no verdicts; it never quietly swaps models
mid-flight. `/api/brain` and the tape show which single model is thinking.

**The OpenRouter balance is nearly empty.** With `max_tokens: 700` every call
came back `402 — you requested up to 700 tokens, but can only afford 480`. The
reply budget is now 300 (`BRAIN_MAX_TOKENS`), which fits and is ample for one
JSON object. Result on the live DRY book:

```json
{"enabled":true,"provider":"openrouter","model":"deepseek/deepseek-chat",
 "calls":4,"ok":3,"failed":0,"cached":3,"pending":2,"lastError":null}
```

Three real verdicts cached, more queued. **This will run dry**: ~480 affordable
tokens is a handful of calls. Top up OpenRouter credits, or fix the DeepSeek key
and set `BRAIN_PROVIDER=deepseek` — either way the brain keeps working and says
so when it cannot.

Also: the brain used to be fed only by a lane that had a free slot, so with every
`ai_forecast` lane at its position cap it sat at `calls: 0`. The engine now hands
it the 5 most liquid markets every 10s, independent of lane state — "constantly
using the cloud AI" is a property of the loop, not of whether the book is full.

---

## Session 6 — 2026-12-02 — Positions belong behind the click

The wallet **card** carried a `📊 Top Positions` strip (top 10 by PnL: market id,
outcome, size, total PnL). Operator: *"move all this TOP POSITIONS info to the
area after i click the card … will show after click on card not this main page."*

It was a duplicate. Clicking a card already opens a **Positions** tab with a
fuller table — every open position, average price, realised / unrealised / total
PnL, and a drill-down per row. So the card block was **removed**, not relocated:
`walletCard()` no longer computes it or renders it (20 lines gone, no ~10-row
list rebuilt for 41 cards every second).

One behavioural change, to match the request exactly: a card click now lands on
that **Positions** tab when the lane holds anything, and on Overview when it does
not — an empty lane should not open on an empty table.

Verified on the served page: no `posHtml`, no `Top Positions` markup, detail
table intact, the click-target expression present, sparkline curve still there,
`node --check` clean on the inline script. Same change in both books.

The eight `.pos-*` CSS rules that only that block used are gone too — checked
first that nothing else referenced them (the page builds markup inside JS strings,
so a `class="pos-…"` grep alone would have missed usages), then removed:
`pos-sec · pos-title · pos-list · pos-row · pos-mkt · pos-out · pos-sz · pos-pnl`.
The served page shrank 230,538 → 229,724 bytes with nothing lost.










