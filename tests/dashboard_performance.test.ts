import { describe, it, expect } from 'vitest';
import { computePerformance, buildDashboardPayload } from '../src/reporting/dashboard_api';
import { buildWalletDetail } from '../src/reporting/dashboard_server';
import { WalletState, TradeRecord } from '../src/types';

function state(over: Partial<WalletState> = {}): WalletState {
  return {
    walletId: 'w1',
    mode: 'PAPER',
    assignedStrategy: 'test',
    capitalAllocated: 50,
    availableBalance: 30,
    openPositions: [],
    realizedPnl: -0.62,
    riskLimits: {
      maxPositionSize: 10,
      maxExposurePerMarket: 15,
      maxDailyLoss: 5,
      maxOpenTrades: 10,
      maxDrawdown: 0.2,
    },
    ...over,
  };
}

let seq = 0;
function trade(side: 'BUY' | 'SELL', realizedPnl: number, over: Partial<TradeRecord> = {}): TradeRecord {
  seq += 1;
  return {
    orderId: `o${seq}`,
    walletId: 'w1',
    marketId: 'm1',
    outcome: 'NO',
    side,
    price: 0.5,
    size: 10,
    cost: 5,
    fee: 0.02,
    feeAsset: 'USDC',
    realizedPnl,
    cumulativePnl: realizedPnl,
    balanceAfter: 30,
    timestamp: 1_000 + seq,
    ...over,
  };
}

describe('dashboard performance metrics are outcome-based (SELLs only)', () => {
  it('does not count BUY fees as losses — a holding-only wallet has 0 closed trades', () => {
    const buys = [
      trade('BUY', -0.02),
      trade('BUY', -0.03),
      trade('BUY', -0.02), // 3 buys, each "realized" is just the fee
    ];
    const p = computePerformance(state(), buys, 39.03);
    expect(p.totalTrades).toBe(3);
    expect(p.closedTrades).toBe(0);
    expect(p.winCount).toBe(0);
    expect(p.lossCount).toBe(0); // the lie: used to be 0W/3L
    expect(p.winRate).toBe(0);
    expect(p.profitFactor).toBe(0);
    expect(p.totalPnl).toBeCloseTo(38.41, 4);
  });

  it('classifies wins/losses from SELL outcomes only', () => {
    const trades = [
      trade('BUY', -0.02),
      trade('SELL', 1.5),
      trade('BUY', -0.03),
      trade('SELL', -0.75),
      trade('SELL', 0.5),
    ];
    const p = computePerformance(state(), trades, 0);
    expect(p.totalTrades).toBe(5);
    expect(p.closedTrades).toBe(3);
    expect(p.winCount).toBe(2);
    expect(p.lossCount).toBe(1);
    expect(p.winRate).toBeCloseTo(2 / 3, 4);
    expect(p.profitFactor).toBeCloseTo(Math.abs(2.0 / -0.75), 4); // from SELLs only
    expect(p.avgWin).toBeCloseTo(1.0, 4);
    expect(p.avgLoss).toBeCloseTo(-0.75, 4);
  });
});

describe('dashboard summary — running wallets and LIVE capital truth', () => {
  it('activeWallets counts only RUNNING runners; totalWallets counts everything', () => {
    const payload = buildDashboardPayload(
      [state({ walletId: 'w1' }), state({ walletId: 'w2' }), state({ walletId: 'w3' })],
      new Map([['w1', []], ['w2', []], ['w3', []]]),
      undefined,
      new Set(['w2']), // paused
      undefined,
      new Set(['w1']), // running = runner attached AND not paused
    );
    expect(payload.totalWallets).toBe(3);
    expect(payload.activeWallets).toBe(1); // only w1 runs; w2 is paused, w3 has no runner
  });

  it('without running info every wallet counts (back-compat)', () => {
    const payload = buildDashboardPayload([state()], new Map([['w1', []]]));
    expect(payload.activeWallets).toBe(1);
    expect(payload.totalWallets).toBe(1);
  });

  it('LIVE capital is the exchange balance, not the configured number', () => {
    const payload = buildDashboardPayload(
      [
        state({ walletId: 'live1', mode: 'LIVE', capitalAllocated: 100, availableBalance: 250.5 }),
        state({ walletId: 'paper1', capitalAllocated: 1000, availableBalance: 900 }),
      ],
      new Map([['live1', []], ['paper1', []]]),
    );
    // 250.5 (exchange truth for the LIVE wallet) + 1000 (paper capital)
    expect(payload.totalCapital).toBeCloseTo(1250.5, 4);
    // that LIVE wallet has NOT synced → real money is unknown, never the config number
    expect(payload.liveCapital).toBeNull();
    expect(payload.paperCapital).toBeCloseTo(1000, 4);
  });

  it('liveCapital stays null (not a guess) while the exchange rejects the key', () => {
    const payload = buildDashboardPayload(
      [
        state({
          walletId: 'live1',
          mode: 'LIVE',
          capitalAllocated: 100,
          availableBalance: 0,
          realizedPnl: 0,
          exchangeSynced: false,
          exchangeError: 'Invalid API key signature',
        }),
        state({ walletId: 'paper1', capitalAllocated: 1000, availableBalance: 900, realizedPnl: -2.5 }),
      ],
      new Map([['live1', []], ['paper1', []]]),
    );
    expect(payload.liveCapital).toBeNull(); // the old lie: header summed config capital as money
    expect(payload.paperCapital).toBeCloseTo(1000, 4);
    expect(payload.paperRealizedPnl).toBeCloseTo(-2.5, 4);
    expect(payload.paperUnrealizedPnl).toBeCloseTo(0, 4);
    expect(payload.liveRealizedPnl).toBeCloseTo(0, 4);
    expect(payload.liveUnrealizedPnl).toBeCloseTo(0, 4);
  });

  it('liveCapital sums exchangeUsd once the exchange answers', () => {
    const payload = buildDashboardPayload(
      [
        state({
          walletId: 'live1',
          mode: 'LIVE',
          capitalAllocated: 100,
          availableBalance: 240,
          exchangeSynced: true,
          exchangeUsd: 250.5,
        }),
        state({ walletId: 'paper1', capitalAllocated: 1000 }),
      ],
      new Map([['live1', []], ['paper1', []]]),
    );
    expect(payload.liveCapital).toBeCloseTo(250.5, 4);
    expect(payload.paperCapital).toBeCloseTo(1000, 4);
  });

  it('with no LIVE wallets liveCapital is a real $0 (not "syncing")', () => {
    const payload = buildDashboardPayload([state()], new Map([['w1', []]]));
    expect(payload.liveCapital).toBeCloseTo(0, 4);
  });

  it('paper tallies exclude copy_trade lanes; fleet totals still count them', () => {
    const payload = buildDashboardPayload(
      [
        state({ walletId: 'p1', capitalAllocated: 100 }),
        state({ walletId: 'p2', capitalAllocated: 200 }),
        state({ walletId: 'copy1', assignedStrategy: 'copy_trade', capitalAllocated: 5 }),
      ],
      new Map([
        ['p1', []],
        ['p2', []],
        ['copy1', []],
      ]),
    );
    expect(payload.paperTotalWallets).toBe(2);
    expect(payload.paperActiveWallets).toBe(2);
    expect(payload.paperCapital).toBeCloseTo(300, 4);
    expect(payload.totalWallets).toBe(3); // fleet-wide totals stay whole
  });

  it('LIVE THINGS tallies exclude every copy wallet (Copy Trading tab owns them); fleet totals still count them', () => {
    const payload = buildDashboardPayload(
      [
        state({ walletId: 'live1', mode: 'LIVE', capitalAllocated: 100, availableBalance: 240, exchangeSynced: true, exchangeUsd: 250.5, realizedPnl: 0 }),
        state({ walletId: 'lane1', mode: 'LIVE_LANE', capitalAllocated: 50, realizedPnl: 2 }),
        // a whole-account LIVE copy wallet — its exchange USD is real, but the Copy Trading tab shows it
        state({ walletId: 'copyacct', mode: 'LIVE', assignedStrategy: 'copy_trade', capitalAllocated: 1000, availableBalance: 12, exchangeSynced: true, exchangeUsd: 12.5, realizedPnl: 9 }),
        // a LIVE copy lane — real budget, owned by the Copy Trading tab too
        state({ walletId: 'copylane', mode: 'LIVE_LANE', assignedStrategy: 'copy_trade', capitalAllocated: 50, realizedPnl: 7 }),
        state({ walletId: 'p1', capitalAllocated: 100 }),
      ],
      new Map([
        ['live1', []],
        ['lane1', []],
        ['copyacct', []],
        ['copylane', []],
        ['p1', []],
      ]),
    );
    expect(payload.liveTotalWallets).toBe(2); // live1 + lane1 only — copyacct & copylane excluded
    expect(payload.liveCapital).toBeCloseTo(250.5, 4); // copy account exchange USD not shown here
    expect(payload.liveRealizedPnl).toBeCloseTo(2, 4); // copylane's 7 and copyacct's 9 excluded
    expect(payload.liveUnrealizedPnl).toBeCloseTo(0, 4);
    expect(payload.paperTotalWallets).toBe(1); // p1 only — copy paper lanes stay off the Dashboard tab
    expect(payload.totalWallets).toBe(5); // fleet-wide totals still count every wallet
  });

  it('LIVE THINGS shows a real $0 (not fake "syncing…") when the only LIVE account wallet is a copy wallet', () => {
    const payload = buildDashboardPayload(
      [
        state({ walletId: 'copyacct', mode: 'LIVE', assignedStrategy: 'copy_trade', capitalAllocated: 1000, availableBalance: 12, exchangeSynced: true, exchangeUsd: 12.5 }),
        state({ walletId: 'lane1', mode: 'LIVE_LANE', capitalAllocated: 5 }),
      ],
      new Map([
        ['copyacct', []],
        ['lane1', []],
      ]),
    );
    expect(payload.liveTotalWallets).toBe(1); // just lane1 — the copy account is on the Copy Trading tab
    expect(payload.liveCapital).toBeCloseTo(0, 4); // honest $0 — nothing on this tab holds account money
    expect(payload.totalWallets).toBe(2);
  });
});

describe('wallet detail risk utilization is exchange-truth for LIVE', () => {
  it('unsynced LIVE: capital utilization is null — never a fake 100%', () => {
    const d = buildWalletDetail(
      state({ mode: 'LIVE', capitalAllocated: 100, availableBalance: 0, exchangeSynced: false }),
      [],
    );
    expect(d.risk.capitalUtilization).toBeNull();
  });

  it('synced LIVE: utilization is computed against exchangeUsd, not config capital', () => {
    const d = buildWalletDetail(
      state({ mode: 'LIVE', capitalAllocated: 100, availableBalance: 150, exchangeSynced: true, exchangeUsd: 200 }),
      [],
    );
    expect(d.risk.capitalUtilization).toBeCloseTo(0.25, 4); // 50 of 200 exchange USD committed
  });

  it('PAPER keeps budget semantics (capitalAllocated basis)', () => {
    const d = buildWalletDetail(state(), []); // 50 allocated, 30 available
    expect(d.risk.capitalUtilization).toBeCloseTo(0.4, 4);
  });

  it('detail.wallet carries exchangeSynced/exchangeError so the modal can say WHY it is syncing', () => {
    const d = buildWalletDetail(
      state({ mode: 'LIVE', exchangeSynced: false, exchangeError: 'Invalid API key signature' }),
      [],
    );
    expect(d.wallet.exchangeSynced).toBe(false);
    expect(d.wallet.exchangeError).toBe('Invalid API key signature');
    expect(d.wallet.exchangeUsd).toBeUndefined();
  });
});

describe('dashboard NO positions price at 1 − YES mid', () => {
  const positions = [
    { marketId: 'mNO', outcome: 'NO' as const, size: 10, avgPrice: 0.6, realizedPnl: 0 },
    { marketId: 'mYES', outcome: 'YES' as const, size: 10, avgPrice: 0.3, realizedPnl: 0 },
    { marketId: 'mUnknown', outcome: 'NO' as const, size: 5, avgPrice: 0.4, realizedPnl: 0 },
  ];
  const prices = new Map<string, number>([
    ['mNO', 0.3], // YES mid 0.30 → NO price 0.70
    ['mYES', 0.3],
  ]);

  it('buildDashboardPayload marks NO at the complement price', () => {
    const payload = buildDashboardPayload(
      [state({ openPositions: positions })],
      new Map([['w1', []]]),
      prices,
    );
    const e = payload.wallets[0];
    // NO: (0.70 − 0.60) × 10 = +1.0 (the old code lied: (0.30 − 0.60) × 10 = −3.0)
    expect(e.openPositions[0].unrealizedPnl).toBeCloseTo(1.0, 4);
    // YES: (0.30 − 0.30) × 10 = 0
    expect(e.openPositions[1].unrealizedPnl).toBeCloseTo(0, 4);
    // unknown market: no live price → 0 (no fake PnL)
    expect(e.openPositions[2].unrealizedPnl).toBeCloseTo(0, 4);
    expect(e.unrealizedPnl).toBeCloseTo(1.0, 4);
  });

  it('buildWalletDetail prices NO positions and counts outcomes from SELLs', () => {
    const trades = [
      trade('BUY', -0.02, { marketId: 'mNO' }),
      trade('SELL', 1.5, { marketId: 'mNO' }),
      trade('BUY', -0.02, { marketId: 'mYES' }),
    ];
    const d = buildWalletDetail(state({ openPositions: positions }), trades, prices);
    const noPos = d.wallet.openPositions.find((p) => p.marketId === 'mNO');
    expect(noPos?.currentPrice).toBeCloseTo(0.7, 4); // 1 − 0.30, not 0.30
    expect(noPos?.unrealizedPnl).toBeCloseTo(1.0, 4);
    expect(d.stats.closedTrades).toBe(1);
    expect(d.stats.totalTrades).toBe(3);
    expect(d.stats.buyTrades).toBe(2);
    expect(d.stats.sellTrades).toBe(1);
    expect(d.stats.longestLossStreak).toBe(0); // BUY fees no longer fake a loss streak
    expect(d.stats.longestWinStreak).toBe(1);
  });
});
