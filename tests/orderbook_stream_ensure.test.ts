import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { OrderbookStream } from '../src/data/orderbook_stream';
import { MarketData } from '../src/types';

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   OrderbookStream.ensureMarket — on-demand gamma metadata backfill.

   The copy-trade fleet stalled for days because whale markets live
   outside the broadcast snapshot and the engine's depth gate dropped
   every one of their orders ("market not in live cache"). ensureMarket
   is the fix: real gamma rows on demand, negative-cached misses, never
   fabricated data.
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

function gammaRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    question: 'Will X?',
    slug: 'will-x',
    outcomes: JSON.stringify(['Yes', 'No']),
    outcomePrices: JSON.stringify(['0.6', '0.4']),
    clobTokenIds: JSON.stringify(['tok-1', 'tok-2']),
    bestBid: 0.59,
    bestAsk: 0.61,
    volume24hr: 1234,
    liquidityNum: 9999,
    ...overrides,
  };
}

describe('OrderbookStream.ensureMarket — on-demand gamma backfill', () => {
  let stream: OrderbookStream;
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    stream = new OrderbookStream('http://gamma.test', 60_000);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetches a real gamma row, caches it for getMarket, and emits update', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => [gammaRow()] });
    const updates: string[] = [];
    stream.on('update', (m: MarketData) => updates.push(m.marketId));

    const m = await stream.ensureMarket('cond-1');

    expect(m).toBeDefined();
    expect(m?.clobTokenIds).toEqual(['tok-1', 'tok-2']);
    expect(m?.ask).toBeCloseTo(0.61, 6);
    expect(stream.getMarket('cond-1')?.marketId).toBe('cond-1');
    expect(updates).toContain('cond-1');

    // second call is served from cache — no extra gamma request
    await stream.ensureMarket('cond-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('negative-caches ids gamma cannot resolve — one request per TTL window', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => [] });

    expect(await stream.ensureMarket('nope')).toBeUndefined();
    expect(await stream.ensureMarket('nope')).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses unusable rows (missing clob tokens) instead of fabricating a market', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => [gammaRow({ clobTokenIds: '[]' })] });

    expect(await stream.ensureMarket('bad-1')).toBeUndefined();
    expect(stream.getMarket('bad-1')).toBeUndefined();
  });

  it('a network failure resolves to undefined without throwing', async () => {
    fetchMock.mockRejectedValue(new Error('boom'));

    await expect(stream.ensureMarket('err-1')).resolves.toBeUndefined();
  });

  it('concurrent calls share one in-flight request', async () => {
    fetchMock.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return { ok: true, json: async () => [gammaRow()] };
    });

    const [a, b] = await Promise.all([
      stream.ensureMarket('cond-2'),
      stream.ensureMarket('cond-2'),
    ]);

    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
