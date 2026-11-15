import { describe, it, expect, afterEach, vi } from 'vitest';
import { MomentumStrategy } from '../src/strategies/trend/momentum_strategy';
import { AiForecastStrategy } from '../src/strategies/research_ai/ai_forecast_strategy';
import { UserDefinedStrategy } from '../src/strategies/custom/user_defined_strategy';
import { CrossMarketArbitrageStrategy } from '../src/strategies/arbitrage/cross_market_arbitrage';
import { MarketData, WalletState } from '../src/types';

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   OWNER EXIT LAW — fleet-wide (2026-11-14, extended 2026-11-15):
   "no sl tp ever let everything run"

   NO strategy may exit a position via take-profit, stop-loss,
   trailing stop, partial take, or time. Exits are SIGNAL-based only
   (trend reversal, regime flip, arb closed, spread normalized,
   whale exit) or market RESOLUTION (engine settlement sweep).
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

afterEach(() => {
  vi.useRealTimers();
});

function mkMarket(overrides: Partial<MarketData> = {}): MarketData {
  return {
    marketId: 'mkt-1',
    question: 'Will X happen?',
    slug: 'will-x-happen',
    outcomes: ['Yes', 'No'],
    outcomePrices: [0.50, 0.50],
    clobTokenIds: ['tok-yes', 'tok-no'],
    midPrice: 0.50,
    bid: 0.49,
    ask: 0.51,
    spread: 0.02,
    volume24h: 50_000,
    liquidity: 20_000,
    timestamp: Date.now(),
    ...overrides,
  };
}

function mkWallet(strategy: string): WalletState {
  return {
    walletId: 'paper_' + strategy,
    mode: 'PAPER',
    assignedStrategy: strategy,
    capitalAllocated: 10_000,
    availableBalance: 10_000,
    openPositions: [],
    realizedPnl: 0,
    riskLimits: {
      maxPositionSize: 500,
      maxExposurePerMarket: 1_000,
      maxDailyLoss: 500,
      maxOpenTrades: 50,
      maxDrawdown: 0.2,
    },
  };
}

/** Feed n price snapshots into the strategy's history + market cache. */
function feed<T extends { onMarketUpdate(d: MarketData): void }>(
  s: T, prices: number[], market: MarketData,
): void {
  for (const p of prices) {
    s.onMarketUpdate({
      ...market,
      midPrice: p,
      outcomePrices: [p, Number((1 - p).toFixed(4))],
      bid: Number((p - 0.01).toFixed(4)),
      ask: Number((p + 0.01).toFixed(4)),
      spread: 0.02,
      timestamp: Date.now(),
    });
  }
}

describe('EXIT LAW — momentum', () => {
  const open = (s: MomentumStrategy, price = 0.50, size = 10) =>
    s.notifyFill({
      walletId: 'paper_momentum', marketId: 'mkt-1', outcome: 'YES',
      side: 'BUY', price, size, strategy: 'momentum',
    });

  it('no take-profit: +240 bps pump with intact trend does not exit', () => {
    const s = new MomentumStrategy();
    s.initialize({ wallet: mkWallet('momentum'), config: {} });
    feed(s, [0.50, 0.502, 0.504, 0.506, 0.508, 0.510, 0.511, 0.512], mkMarket());
    open(s, 0.50); // now +240 bps, past the old TP_BPS=100
    s.managePositions();
    expect(s.drainExitOrders()).toEqual([]);
  });

  it('no stop-loss: -160 bps dip without trend reversal does not exit', () => {
    const s = new MomentumStrategy();
    s.initialize({ wallet: mkWallet('momentum'), config: {} });
    // Flat-ish history around 0.492 (short MA = med MA -> no reversal signal)
    feed(s, [0.4925, 0.4915, 0.4925, 0.4915, 0.4925, 0.4915, 0.4925, 0.4915], mkMarket());
    open(s, 0.50); // now -160 bps, past the old SL_BPS=80
    s.managePositions();
    expect(s.drainExitOrders()).toEqual([]);
  });

  it('no time exit: 10-hour-old position without reversal does not exit', () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now());
    const s = new MomentumStrategy();
    s.initialize({ wallet: mkWallet('momentum'), config: {} });
    feed(s, [0.50, 0.50, 0.50, 0.50, 0.50, 0.50, 0.50, 0.50], mkMarket());
    open(s, 0.50);
    vi.advanceTimersByTime(10 * 60 * 60_000); // past the old 45-min TIME_EXIT
    s.managePositions();
    expect(s.drainExitOrders()).toEqual([]);
  });

  it('trend REVERSAL (the only signal exit) sells at the real bid', () => {
    const s = new MomentumStrategy();
    s.initialize({ wallet: mkWallet('momentum'), config: {} });
    // Clear downtrend: short MA falls far below med MA -> BULL reversal
    feed(s, [0.60, 0.58, 0.56, 0.55, 0.53, 0.52, 0.51, 0.50, 0.49, 0.48], mkMarket());

describe('EXIT LAW — ai_forecast', () => {
  const open = (s: AiForecastStrategy, price = 0.50, size = 10) =>
    s.notifyFill({
      walletId: 'paper_ai_forecast', marketId: 'mkt-1', outcome: 'YES',
      side: 'BUY', price, size, strategy: 'ai_forecast',
    });

  it('no take-profit and no time exit: a +4000 bps winner rides', () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now());
    const s = new AiForecastStrategy();
    s.initialize({ wallet: mkWallet('ai_forecast'), config: {} });
    feed(s, [0.50, 0.50, 0.50, 0.50, 0.50, 0.50, 0.50, 0.50, 0.50, 0.50], mkMarket());
    open(s, 0.50);
    // Winner doubles — past every old TP/trailing rung
    feed(s, [0.60, 0.65, 0.70, 0.75, 0.80, 0.85, 0.90], mkMarket());
    vi.advanceTimersByTime(10 * 60 * 60_000); // past every old time-exit bound
    s.managePositions();
    expect(s.drainExitOrders()).toEqual([]); // winners RIDE to resolution
  });
});

describe('EXIT LAW — user_defined', () => {
  it('never exits mechanically: TP/SL/trailing/time exits are gone entirely', () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now());
    const s = new UserDefinedStrategy();
    s.initialize({ wallet: mkWallet('user_defined'), config: {} });
    feed(s, [0.50, 0.50, 0.50, 0.50, 0.50], mkMarket());
    s.notifyFill({
      walletId: 'paper_user_defined', marketId: 'mkt-1', outcome: 'YES',
      side: 'BUY', price: 0.50, size: 10, strategy: 'user_defined',
    });
    feed(s, [0.90, 0.20, 0.50], mkMarket()); // huge win, huge loss, flat
    vi.advanceTimersByTime(24 * 60 * 60_000);
    s.managePositions();
    expect(s.drainExitOrders()).toEqual([]); // rides to resolution only
  });
});

describe('EXIT LAW — cross_market_arbitrage', () => {
  const open = (s: CrossMarketArbitrageStrategy, price = 0.35, size = 10) =>
    s.notifyFill({
      walletId: 'paper_arb', marketId: 'mkt-1', outcome: 'YES',
      side: 'BUY', price, size, strategy: 'cross_market_arbitrage',
    });

  it('no TP/SL/time exits while the arb is still open', () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now());
    const s = new CrossMarketArbitrageStrategy();
    s.initialize({ wallet: mkWallet('cross_market_arbitrage'), config: {} });
    open(s, 0.35);
    // Big favorable move (+1000 bps, past old TP) AND arb still dislocated
    s.onMarketUpdate(mkMarket({
      outcomePrices: [0.45, 0.40], midPrice: 0.45, bid: 0.44, ask: 0.46,
    }));
    vi.advanceTimersByTime(30 * 60_000); // past the old 20-min TIME_EXIT
    s.managePositions();
    expect(s.drainExitOrders()).toEqual([]);
  });

  it('ARB_CLOSED (the only signal exit) sells at the real bid', () => {
    const s = new CrossMarketArbitrageStrategy();
    s.initialize({ wallet: mkWallet('cross_market_arbitrage'), config: {} });
    open(s, 0.35);
    // Sum returns to ~$1.00 -> the arb closed -> signal exit
    s.onMarketUpdate(mkMarket({
      outcomePrices: [0.60, 0.40], midPrice: 0.60, bid: 0.59, ask: 0.61,
    }));
    s.managePositions();
    const exits = s.drainExitOrders();
    expect(exits).toHaveLength(1);
    expect(exits[0].side).toBe('SELL');
    expect(exits[0].price).toBeCloseTo(0.59, 3); // YES bid
  });

  it('resolution cleans up tracking (onMarketResolved)', () => {
    const s = new CrossMarketArbitrageStrategy();
    s.initialize({ wallet: mkWallet('cross_market_arbitrage'), config: {} });
    open(s, 0.35);
    s.onMarketResolved('mkt-1', 'YES');
    s.managePositions();
    expect(s.drainExitOrders()).toEqual([]); // position gone, nothing to exit
  });
});
    open(s, 0.50);
    s.managePositions();
    const exits = s.drainExitOrders();
    expect(exits).toHaveLength(1);
    expect(exits[0].side).toBe('SELL');
    expect(exits[0].price).toBeCloseTo(0.47, 3); // YES bid of the last snapshot (0.48 - 0.01)
  });
});
