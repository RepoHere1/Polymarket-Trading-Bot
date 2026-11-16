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
});

