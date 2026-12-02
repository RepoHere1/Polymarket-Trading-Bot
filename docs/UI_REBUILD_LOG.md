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



