import { describe, it, expect } from 'vitest';
import { WhaleService } from '../src/whales/whale_service';
import { DEFAULT_WHALE_CONFIG, type Whale } from '../src/whales/whale_types';

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   EVENT-LOOP STARVATION (root cause of the "server turning off"
   reports, 2026-11-15): refreshAllAnalytics used to run
   computeAllMetrics for up to 1000+ whales in one synchronous
   loop — the 5-minute timer froze the dashboard (and every other
   timer) for minutes, the supervisor correctly restarted the
   "wedged" bot, and the cycle repeated forever. These tests pin
   the fix: the loop MUST yield the event loop between whales,
   overlapping refresh ticks must be skipped, and unchanged
   whales must not recompute (watermark).
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

interface ServiceInternals {
  running: boolean;
  analyticsTickBudgetMs: number;
  db: {
    listWhales: () => { whales: Whale[] };
    getWhaleTradeCount: (id: number) => number;
  };
  analytics: { computeAllMetrics: (id: number) => void };
  refreshAllAnalytics: () => Promise<void>;
}

function makeService(whaleCount: number): { svc: ServiceInternals; calls: { n: number }; counts: Record<number, number> } {
  const svc = new WhaleService({ ...DEFAULT_WHALE_CONFIG }, 'https://clob.example', 'https://gamma.example');
  const whales = Array.from({ length: whaleCount }, (_, i) => ({ id: i + 1 })) as unknown as Whale[];
  const calls = { n: 0 };
  const counts: Record<number, number> = {};
  for (const w of whales) counts[w.id] = 10;
  const internals = svc as unknown as ServiceInternals;
  internals.running = true;
  internals.db = {
    listWhales: () => ({ whales }),
    getWhaleTradeCount: (id: number) => counts[id] ?? 0,
  };
  internals.analytics = {
    computeAllMetrics: () => {
      calls.n++;
    },
  };
  return { svc: internals, calls, counts };
}

describe('WhaleService.refreshAllAnalytics — event-loop starvation fix', () => {
  it('first tick takes a baseline WITHOUT recomputing (metrics from previous runs stay valid)', async () => {
    const { svc, calls } = makeService(50);
    await svc.refreshAllAnalytics();
    expect(calls.n).toBe(0);
  });

  it('recomputes ONLY whales whose trades changed since the last tick', async () => {
    const { svc, calls, counts } = makeService(50);
    await svc.refreshAllAnalytics(); // baseline
    expect(calls.n).toBe(0);

    // No changes → nothing to do
    await svc.refreshAllAnalytics();
    expect(calls.n).toBe(0);

    // One whale traded → exactly one recompute
    counts[7] = 11;
    await svc.refreshAllAnalytics();
    expect(calls.n).toBe(1);

    // Another whale traded → exactly one more
    counts[42] = 12;
    await svc.refreshAllAnalytics();
    expect(calls.n).toBe(2);
  });

  it('yields the event loop between whales (a queued macrotask interleaves with the loop)', async () => {
    const { svc, calls, counts } = makeService(200);
    await svc.refreshAllAnalytics(); // baseline

    for (let i = 1; i <= 200; i++) counts[i] = 99; // every whale changed
    const refresh = svc.refreshAllAnalytics(); // must NOT run to completion synchronously
    // Queue one macrotask turn after the refresh started.
    await new Promise<void>((resolve) => setImmediate(resolve));

    // OLD CODE: the whole loop finished before ANY macrotask ran → 200 calls.
    // NEW CODE: the refresh is paused at a whale boundary waiting for its own
    // setImmediate, so our marker interleaves well before the end.
    expect(calls.n).toBeLessThan(200);
    expect(calls.n).toBeGreaterThan(0);

    await refresh;
    expect(calls.n).toBe(200); // every changed whale still got its metrics
  });

  it('skips a tick while a refresh is still running (no overlap)', async () => {
    const { svc, calls, counts } = makeService(50);
    await svc.refreshAllAnalytics(); // baseline

    for (let i = 1; i <= 50; i++) counts[i] = 77;
    const first = svc.refreshAllAnalytics();
    const second = svc.refreshAllAnalytics(); // fired while the first is mid-loop
    await Promise.all([first, second]);

    expect(calls.n).toBe(50); // exactly one pass — the second tick was skipped
  });

  it('releases the guard after completion so the next tick runs fully', async () => {
    const { svc, calls, counts } = makeService(30);
    await svc.refreshAllAnalytics(); // baseline

    for (let i = 1; i <= 30; i++) counts[i] = 55;
    await svc.refreshAllAnalytics();
    expect(calls.n).toBe(30);

    for (let i = 1; i <= 30; i++) counts[i] = 66;
    await svc.refreshAllAnalytics();
    expect(calls.n).toBe(60);
  });

  /* ── 2026-11-16 hardening: per-tick compute budget ─────────────
     A single heavy whale's computeAllMetrics is a multi-second
     synchronous block (measured 4.4s for a 9k-trade whale on the
     production DB). Without a budget, a tick with dozens of changed
     whales froze the dashboard for minutes and the supervisor killed
     the bot. Past the budget the tick defers the whale and — crucial
     for correctness — does NOT advance its watermark, so the next
     tick recomputes it. ────────────────────────────────────────── */
  it('stops computing when the tick budget is exhausted and defers the rest', async () => {
    const { svc, calls, counts } = makeService(50);
    await svc.refreshAllAnalytics(); // baseline
    for (let i = 1; i <= 50; i++) counts[i] = 99;

    svc.analyticsTickBudgetMs = -1; // always over budget → everything defers
    await svc.refreshAllAnalytics();
    expect(calls.n).toBe(0); // nothing computed...

    svc.analyticsTickBudgetMs = 60_000; // generous budget → deferred work drains
    await svc.refreshAllAnalytics();
    expect(calls.n).toBe(50); // ...but every whale still gets its metrics
  });

  it('a whale deferred by the budget is recomputed even if it does NOT trade again', async () => {
    const { svc, calls, counts } = makeService(3);
    await svc.refreshAllAnalytics(); // baseline (counts all 10)
    for (let i = 1; i <= 3; i++) counts[i] = 20; // all changed

    svc.analyticsTickBudgetMs = -1;
    await svc.refreshAllAnalytics(); // defers all — watermark must stay stale
    expect(calls.n).toBe(0);

    svc.analyticsTickBudgetMs = 60_000;
    await svc.refreshAllAnalytics(); // same counts (no new trades) — still recomputed
    expect(calls.n).toBe(3);
  });

  it('yields the event loop even on the baseline tick (macrotask interleaves with the snapshot loop)', async () => {
    const { svc } = makeService(100);
    let done = false;
    const refresh = svc.refreshAllAnalytics();
    refresh.then(() => { done = true; });
    /* setImmediate callbacks run FIFO. The baseline loop yields BEFORE each
       whale, so after exactly ONE macrotask turn at most the first whale has
       been snapshotted — the 100-whale pass cannot be finished. (Old code:
       baseline `continue` skipped the yield entirely → one sync block.) */
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(done).toBe(false);
    await refresh;
    expect(done).toBe(true);
  });
});

