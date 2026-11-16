import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import fs from 'fs';
import { WhaleDB } from '../src/whales/whale_db';

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   BATCHED LIST AGGREGATES (2026-11-16 dashboard-wedge fix).
   WhaleDB.getWhaleListAggregates replaces 9 point queries per
   whale in enrichWhaleListItem (450 synchronous better-sqlite3
   calls per /api/whales?limit=50 page; 1.7s+ on the production
   DB). These tests pin EXACT parity with the per-whale getters
   the dashboard used to display, including 30-day windows, win
   rates, latest-day score, and empty-whale defaults.
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

const TEST_DB_PATH = path.join(__dirname, '.test_whale_agg.db');

let db: WhaleDB;

beforeEach(() => {
  if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
  db = new WhaleDB(TEST_DB_PATH);
});

afterEach(() => {
  db.close();
  if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
});

function makeTrade(whaleId: number, tradeId: string, notionalUsd: number, ts: string, marketId = 'MKT-A') {
  return {
    whaleId,
    tradeId,
    logicalTradeGroupId: null,
    marketId,
    outcome: 'YES',
    side: 'BUY' as const,
    price: 0.5,
    size: notionalUsd / 0.5,
    notionalUsd,
    feeUsd: 0,
    isFeeEstimated: true,
    ts,
    midpointAtFill: null,
    bestBidAtFill: null,
    bestAskAtFill: null,
    slippageBps: null,
    aggressor: 'UNKNOWN' as const,
  };
}

function makeLedgerEntry(whaleId: number, lotId: string, closeTs: string | null, realizedPnl: number) {
  return {
    whaleId,
    marketId: 'MKT-A',
    outcome: 'YES',
    lotId,
    openTs: '2025-01-01T00:00:00Z',
    closeTs,
    qty: 100,
    entryPrice: 0.5,
    exitPriceOrSettlement: null,
    realizedPnl,
    feeUsd: 0,
    method: 'FIFO' as const,
    isEstimatedFee: false,
  };
}

function makeMetrics(whaleId: number, date: string, avgHold: number, slippage: number, consistency: number, score: number) {
  return {
    whaleId,
    date,
    realizedPnl: 0,
    unrealizedPnl: 0,
    volumeUsd: 0,
    tradesCount: 0,
    winRate: 0,
    avgSlippageBps: slippage,
    avgHoldMinutes: avgHold,
    timingScore: 0,
    consistencyScore: consistency,
    marketSelectionScore: 0,
    score,
    scoreConfidence: 1,
    scoreVersion: '1.0.0',
  };
}

describe('WhaleDB.getWhaleListAggregates — parity with per-whale getters', () => {
  it('matches every per-whale getter on a mixed corpus (in/out of 30d window)', () => {
    const D30 = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const old = '2020-01-01T00:00:00Z'; // far outside the 30d window
    const recent = new Date(Date.now() - 5 * 86_400_000).toISOString();
    const day = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString().slice(0, 10);

    const w1 = db.addWhale('0xagg1');
    const w2 = db.addWhale('0xagg2');
    const w3 = db.addWhale('0xagg3'); // completely empty whale

    // w1: trades inside and outside the window, two markets
    db.insertTrade(makeTrade(w1.id, 't1', 100, old, 'MKT-A'));
    db.insertTrade(makeTrade(w1.id, 't2', 200, recent, 'MKT-B'));
    db.insertTrade(makeTrade(w1.id, 't3', 50, recent, 'MKT-A'));
    // w2: one lifetime trade outside the window
    db.insertTrade(makeTrade(w2.id, 't4', 400, old, 'MKT-C'));

    // ledger: w1 wins/losses in+out of window; w2 only outside
    db.replaceSettlementEntries(w1.id, [
      makeLedgerEntry(w1.id, 'l1', null, 0), // open lot — not counted for win rate
      makeLedgerEntry(w1.id, 'l2', old, 20), // win, outside 30d
      makeLedgerEntry(w1.id, 'l3', recent, -5), // loss, inside 30d
      makeLedgerEntry(w1.id, 'l4', recent, 15), // win, inside 30d
    ]);
    db.replaceSettlementEntries(w2.id, [makeLedgerEntry(w2.id, 'l5', old, 7)]);

    // daily metrics: w1 two recent days + one ancient; w2 only ancient
    db.upsertDailyMetrics(makeMetrics(w1.id, '2020-01-01', 999, 999, 999, 1));
    db.upsertDailyMetrics(makeMetrics(w1.id, day(6), 10, 100, 0.5, 55));
    db.upsertDailyMetrics(makeMetrics(w1.id, day(1), 30, 200, 0.7, 88));
    db.upsertDailyMetrics(makeMetrics(w2.id, '2020-01-01', 42, 42, 0.42, 42));

    const agg = db.getWhaleListAggregates([w1.id, w2.id, w3.id], D30);

    // ── w1: every field equals the per-whale getters ──
    const a1 = agg.get(w1.id)!;
    expect(a1.tradeCount).toBe(db.getWhaleTradeCount(w1.id));
    expect(a1.volumeLifetime).toBe(db.getWhaleVolume(w1.id));
    expect(a1.volume30d).toBe(db.getWhaleVolume(w1.id, D30));
    expect(a1.marketsLifetime).toBe(db.getWhaleDistinctMarkets(w1.id));
    expect(a1.markets30d).toBe(db.getWhaleDistinctMarkets(w1.id, D30));
    expect(a1.settledPnl).toBe(db.getSettledPnl(w1.id));
    expect(a1.settledPnl30d).toBe(db.getSettledPnl(w1.id, D30));
    expect(a1.winRate).toBeCloseTo(db.getWinRate(w1.id), 12); // 2/3 (open lot excluded)
    const m = db.getDailyMetrics(w1.id, { fromDate: D30 });
    expect(a1.avgHoldMinutes).toBeCloseTo(m.reduce((s, x) => s + x.avgHoldMinutes, 0) / m.length, 12);
    expect(a1.avgSlippageBps).toBeCloseTo(m.reduce((s, x) => s + x.avgSlippageBps, 0) / m.length, 12);
    expect(a1.consistencyScore).toBeCloseTo(m.reduce((s, x) => s + x.consistencyScore, 0) / m.length, 12);
    expect(a1.whaleScore).toBe(m[m.length - 1].score); // latest day's score

    // spot values so regressions are readable, not just parity-passing
    expect(a1.tradeCount).toBe(3);
    expect(a1.volumeLifetime).toBe(350);
    expect(a1.volume30d).toBe(250);
    expect(a1.marketsLifetime).toBe(2);
    expect(a1.markets30d).toBe(2);
    expect(a1.settledPnl).toBe(30);
    expect(a1.settledPnl30d).toBe(10);
    expect(a1.winRate).toBeCloseTo(2 / 3, 12);
    expect(a1.whaleScore).toBe(88);

    // ── w2: ancient-only data → 30d windows are zero, lifetime intact ──
    const a2 = agg.get(w2.id)!;
    expect(a2.tradeCount).toBe(1);
    expect(a2.volumeLifetime).toBe(400);
    expect(a2.volume30d).toBe(0);
    expect(a2.markets30d).toBe(0);
    expect(a2.marketsLifetime).toBe(1);
    expect(a2.settledPnl).toBe(7);
    expect(a2.settledPnl30d).toBe(0);
    expect(a2.winRate).toBe(1); // single closed winning lot
    expect(a2.avgHoldMinutes).toBe(0); // no metrics inside the window
    expect(a2.whaleScore).toBe(0); // latest-day score only counted within window

    // ── w3: empty whale → all-zero defaults (old getters returned zeros) ──
    const a3 = agg.get(w3.id)!;
    expect(a3).toEqual({
      tradeCount: 0, volumeLifetime: 0, volume30d: 0, markets30d: 0, marketsLifetime: 0,
      settledPnl: 0, settledPnl30d: 0, winRate: 0, avgHoldMinutes: 0, avgSlippageBps: 0,
      consistencyScore: 0, whaleScore: 0,
    });

    // ids with no rows at all are still present with zero defaults
    const missing = db.getWhaleListAggregates([999_999], D30).get(999_999)!;
    expect(missing.tradeCount).toBe(0);
  });

  it('chunks safely past the SQLite parameter limit (250 whales)', () => {
    const ids: number[] = [];
    for (let i = 0; i < 250; i++) {
      const w = db.addWhale(`0xchunk${i}`);
      ids.push(w.id);
      db.insertTrade(makeTrade(w.id, `t${i}`, 10, new Date().toISOString(), `MKT-${i}`));
    }
    const agg = db.getWhaleListAggregates(ids, new Date(Date.now() - 30 * 86_400_000).toISOString());
    expect(agg.size).toBe(250);
    for (const id of ids) {
      expect(agg.get(id)!.tradeCount).toBe(1);
      expect(agg.get(id)!.volumeLifetime).toBe(10);
    }
  });

  it('opens the whale DB with synchronous=NORMAL (WAL-safe durability, no per-commit fsync)', () => {
    // 1 = NORMAL (2 = FULL, the fsync-per-commit default that stalled the loop)
    const raw = (db as unknown as { db: { pragma: (p: string, o?: { simple?: boolean }) => unknown } }).db;
    expect(raw.pragma('synchronous', { simple: true })).toBe(1);
    expect(raw.pragma('journal_mode', { simple: true })).toBe('wal');
  });
});
