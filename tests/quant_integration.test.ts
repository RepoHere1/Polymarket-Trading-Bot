import { describe, it, expect } from 'vitest';
import { BaseStrategy } from '../src/strategies/strategy_interface';
import { MomentumStrategy } from '../src/strategies/trend/momentum_strategy';
import { AiForecastStrategy } from '../src/strategies/research_ai/ai_forecast_strategy';
import { MispricingArbitrageStrategy } from '../src/strategies/arbitrage/mispricing_detector';
import { UserDefinedStrategy } from '../src/strategies/custom/user_defined_strategy';
import { Signal, MarketData, WalletState } from '../src/types';
import {
  kellyBankrollFraction,
  kellyShareCount,
  marketFeePerShare,
} from '../src/quant/kalshibot_formulas';

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   kalshibot formula INTEGRATION — every strategy's sizing path must
   produce exactly what the ported formula library computes for the
   same inputs. Expected values are RECOMPUTED via the library inside
   the test (plus hand-derived spot checks) so any drift between a
   strategy and the library fails immediately.
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

function mkMarket(overrides: Partial<MarketData> = {}): MarketData {
  return {
    marketId: 'mkt-1',
    question: 'Will X happen?',
    slug: 'will-x-happen',
    outcomes: ['Yes', 'No'],
    outcomePrices: [0.55, 0.45],
    clobTokenIds: ['tok-1', 'tok-2'],
    midPrice: 0.55,
    bid: 0.54,
    ask: 0.56,
    spread: 0.02,
    volume24h: 50_000,
    liquidity: 20_000,
    timestamp: Date.now(),
    ...overrides,
  };
}

function mkWallet(overrides: Partial<WalletState> = {}): WalletState {
  return {
    walletId: 'paper_quant_test',
    mode: 'PAPER',
    assignedStrategy: 'user_defined',
    capitalAllocated: 1_000,
    availableBalance: 1_000,
    openPositions: [],
    realizedPnl: 0,
    riskLimits: {
      maxPositionSize: 500,
      maxExposurePerMarket: 1_000,
      maxDailyLoss: 500,
      maxOpenTrades: 50,
      maxDrawdown: 0.1,
    },
    ...overrides,
  };
}

/* ── Base strategy default sizing (quarter-Kelly; SpreadStrategy
      inherits this via super()) ─────────────────────────────────── */
class TestBaseStrategy extends BaseStrategy {
  readonly name = 'test_base';
  generateSignals(): Signal[] {
    return [];
  }
}

describe('base strategy sizing — exact quarter-Kelly (kalshibot port)', () => {
  it('sizes from the formula library: kelly shares × liquidity cap, min 1', () => {
    const s = new TestBaseStrategy();
    s.initialize({ wallet: mkWallet(), config: {} });
    const market = mkMarket(); // yes 0.55, liquidity 20k
    s.onMarketUpdate(market);

    const signal: Signal = { marketId: 'mkt-1', outcome: 'YES', side: 'BUY', confidence: 0.6, edge: 0.1 };
    const orders = s.sizePositions([signal]);
    expect(orders).toHaveLength(1);

    const price = 0.55;
    const winProb = 0.6;
    const expectedKelly = kellyShareCount(winProb, price, 1_000, Math.min(1_000 * 0.05, 1_000), 0, 1, 0.25);
    const expectedLiqCap = Math.floor((20_000 * 0.005) / price);
    expect(orders[0].size).toBe(Math.max(1, Math.min(expectedKelly, expectedLiqCap)));
    // hand-derived: fullKelly 0.1111 × 0.25 = 0.02778 → $27.78 → 50 shares
    expect(orders[0].size).toBe(50);
  });

  it('respects a real Gamma fee schedule when one exists', () => {
    const s = new TestBaseStrategy();
    s.initialize({ wallet: mkWallet(), config: {} });
    const market = mkMarket({ feeRate: 0.07, feeExponent: 1 });
    s.onMarketUpdate(market);

    const signal: Signal = { marketId: 'mkt-1', outcome: 'YES', side: 'BUY', confidence: 0.6, edge: 0.1 };
    const orders = s.sizePositions([signal]);
    expect(orders).toHaveLength(1);

    const price = 0.55;
    const feeRate = 0.07;
    const expectedKelly = kellyShareCount(0.6, price, 1_000, Math.min(1_000 * 0.05, 1_000), feeRate, 1, 0.25);
    expect(orders[0].size).toBeLessThan(50); // fees shrink the position
    expect(orders[0].size).toBe(Math.max(1, Math.min(expectedKelly, Math.floor((20_000 * 0.005) / price))));
  });

  it('never sizes above 0.5% of book liquidity', () => {
    const s = new TestBaseStrategy();
    s.initialize({ wallet: mkWallet(), config: {} });
    const market = mkMarket({ liquidity: 500 }); // cap = floor(2.5/0.55) = 4
    s.onMarketUpdate(market);
    const signal: Signal = { marketId: 'mkt-1', outcome: 'YES', side: 'BUY', confidence: 0.9, edge: 0.2 };
    expect(s.sizePositions([signal])[0].size).toBe(4);
  });
});

/* ── Momentum: exact half-Kelly sizing + trend-multiplied edges ── */
describe('momentum — exact fee-adjusted half-Kelly sizing', () => {
  it('replaces the old edge/(1−edge) approximation', () => {
    const s = new MomentumStrategy();
    s.initialize({ wallet: mkWallet({ assignedStrategy: 'momentum' }), config: {} });
    s.onMarketUpdate(mkMarket({ marketId: 'mkt-1', outcomePrices: [0.5, 0.5], midPrice: 0.5 }));

    const signal: Signal = { marketId: 'mkt-1', outcome: 'YES', side: 'BUY', confidence: 0.5, edge: 0.01 };
    const orders = s.sizePositions([signal]);
    expect(orders).toHaveLength(1);

    // old formula: (0.01/0.99)·0.5 → $5.05 → 10 shares
    // exact Kelly: q=0.51 at p=0.5 → full 0.02 → half 0.01 → $10 → 20 shares
    const halfKelly = kellyBankrollFraction(0.51, 0.5, 0, 0.5);
    const maxDollars = Math.min(1_000 * Math.min(halfKelly, 0.04), 1_000 * 0.2);
    expect(orders[0].size).toBe(Math.min(Math.max(1, Math.floor(maxDollars / 0.5)), 30));
    expect(orders[0].size).toBe(20);
    expect(orders[0].price).toBe(0.5);
  });
});

describe('momentum — kalshibot trend multiplier on entry edges', () => {
  it('Path A bullish signal gets edge ×1.25 when the trend confirms', () => {
    const s = new MomentumStrategy();
    s.initialize({ wallet: mkWallet({ assignedStrategy: 'momentum' }), config: {} });

    // Rising-with-dips series: EMA(8) > EMA(20), ROC ≫ 0.02%, RSI ≈ 66.7 (< 70 gate)
    let price = 0.4;
    let t = 1_700_000_000_000;
    for (let i = 0; i < 30; i++) {
      price += i % 2 === 0 ? 0.02 : -0.01; // net +0.005/sample
      t += 1_000;
      s.onMarketUpdate(
        mkMarket({
          marketId: 'mkt-1',
          outcomePrices: [Number(price.toFixed(4)), Number((1 - price).toFixed(4))],
          midPrice: Number(price.toFixed(4)),
          volume24h: 6_000,
          liquidity: 1_000,
          oneDayPriceChange: 0.05,
          timestamp: t,
        }),
      );
    }

    const signals = s.generateSignals();
    expect(signals.length).toBeGreaterThan(0);
    const yes = signals.find((sig) => sig.outcome === 'YES');
    expect(yes).toBeDefined();
    // base edge 0.05·0.4 = 0.02 → ×1.25 with-trend boost = 0.025
    expect(yes!.edge).toBeCloseTo(0.025, 6);
  });
});

/* ── AI forecast: exact half-Kelly + the new GBM trend factor ──── */
class TestAiForecast extends AiForecastStrategy {
  public gbm(prices: number[]) {
    return this.gbmTrendFactor(prices);
  }
}

describe('ai_forecast — factor 7 (GBM trend significance)', () => {
  it('rising real series → YES with high strength', () => {
    const s = new TestAiForecast();
    const rising = Array.from({ length: 30 }, (_, i) => 0.4 + i * 0.01);
    const f = s.gbm(rising);
    expect(f.direction).toBe('YES');
    expect(f.strength).toBeGreaterThan(0.5);
    expect(f.name).toBe('gbm_trend');
  });

  it('falling real series → NO; flat/short series → NEUTRAL', () => {
    const s = new TestAiForecast();
    expect(s.gbm(Array.from({ length: 30 }, (_, i) => 0.7 - i * 0.01)).direction).toBe('NO');
    expect(s.gbm(Array.from({ length: 30 }, () => 0.5)).direction).toBe('NEUTRAL');
    expect(s.gbm([0.5, 0.51, 0.52]).direction).toBe('NEUTRAL'); // < MIN_HISTORY
  });
});

describe('ai_forecast — exact half-Kelly sizing', () => {
  it('sizes from the formula library, regime-adjusted and capped at 3%', () => {
    const s = new AiForecastStrategy();
    s.initialize({ wallet: mkWallet({ assignedStrategy: 'ai_forecast' }), config: {} });
    const market = mkMarket({ marketId: 'mkt-1', outcomePrices: [0.5, 0.5], midPrice: 0.5, bid: 0.5, ask: 0.52 });
    for (let i = 0; i < 12; i++) s.onMarketUpdate({ ...market, timestamp: 1_700_000_000_000 + i * 1000 });

    const signal: Signal = { marketId: 'mkt-1', outcome: 'YES', side: 'BUY', confidence: 0.6, edge: 0.04 };
    const orders = s.sizePositions([signal]);
    expect(orders).toHaveLength(1);

    // flat history → 'ranging' regime (0.7 multiplier)
    const safeExec = 0.5; // min(0.5+0.04, bid 0.5)
    const frac = kellyBankrollFraction(0.54, safeExec, marketFeePerShare(market, safeExec), 0.5);
    const expected = Math.max(1, Math.floor(Math.min(1_000 * Math.min(frac * 0.7, 0.03), 20_000 * 0.003, 40)));
    expect(orders[0].size).toBe(expected);
    expect(orders[0].size).toBe(28); // hand-derived
    expect(orders[0].price).toBe(0.5);
  });
});

/* ── Mispricing: sizing must equal the library for the same signal ── */
describe('mispricing_arbitrage — exact half-Kelly sizing', () => {
  function feedSnapshots(strategy: MispricingArbitrageStrategy, market: MarketData, prices: number[]): void {
    let volume = 10_000;
    let t = 1_700_000_000_000;
    for (const p of prices) {
      volume += 1_000;
      t += 1000;
      strategy.onMarketUpdate({
        ...market,
        midPrice: p,
        outcomePrices: [p, Number((1 - p).toFixed(2))],
        volume24h: volume,
        timestamp: t,
      });
    }
  }

  it('NO BUY order size equals the library computation on its own signal', () => {
    const s = new MispricingArbitrageStrategy();
    s.initialize({ wallet: mkWallet({ assignedStrategy: 'mispricing_arbitrage' }), config: {} });
    const m = mkMarket(); // yes 0.55, bid 0.54 ask 0.56
    feedSnapshots(s, m, [0.3, 0.3, 0.3, 0.3]); // VWAP low → NO looks cheap
    s.onMarketUpdate(m);

    const signals = s.generateSignals();
    const noSignal = signals.find((sig) => sig.outcome === 'NO' && sig.side === 'BUY');
    expect(noSignal).toBeDefined();

    const orders = s.sizePositions([noSignal!]);
    const no = orders.find((o) => o.outcome === 'NO');
    expect(no).toBeDefined();
    expect(no!.price).toBeCloseTo(0.44, 4); // 1 − YES ask — the honest NO price

    const frac = kellyBankrollFraction(
      Math.max(0.01, Math.min(0.99, 0.5 + noSignal!.edge)),
      0.44,
      marketFeePerShare(m, 0.44),
      0.5,
    );
    const expected = Math.max(1, Math.floor(Math.min(1_000 * Math.min(frac, 0.05), 20_000 * 0.008, 50)));
    expect(no!.size).toBe(expected);
  });
});

/* ── User-defined: kelly (default) vs fixed sizing modes ───────── */
describe('user_defined — sizing modes (kalshibot port)', () => {
  const signal: Signal = { marketId: 'mkt-1', outcome: 'YES', side: 'BUY', confidence: 0.6, edge: 0.04 };
  const feed = (s: UserDefinedStrategy) => {
    s.onMarketUpdate(mkMarket({ marketId: 'mkt-1', outcomePrices: [0.5, 0.5], midPrice: 0.5, bid: 0.5, ask: 0.52 }));
  };

  it("default sizing='kelly': quarter-Kelly clamped at 2.5× positionSizePct", () => {
    const s = new UserDefinedStrategy();
    s.initialize({ wallet: mkWallet({ assignedStrategy: 'user_defined' }), config: {} });
    feed(s);

    const orders = s.sizePositions([signal]);
    expect(orders).toHaveLength(1);
    // q=0.54 at p=0.5, fee 0 → full 0.08 → quarter 0.02 → $20 → /0.5 = 40 shares
    expect(orders[0].size).toBe(40);
    expect(orders[0].price).toBe(0.5);
  });

  it("sizing='fixed' keeps the legacy positionSizePct × confidence path", () => {
    const s = new UserDefinedStrategy();
    s.initialize({ wallet: mkWallet({ assignedStrategy: 'user_defined' }), config: { sizing: 'fixed' } });
    feed(s);

    const orders = s.sizePositions([signal]);
    // legacy: $1000 × 0.02 × 0.6 = $12 → floor(12 / 0.5) = 24 shares
    expect(orders[0].size).toBe(24);
  });

  it('kelly_fraction is config-tunable (snake_case accepted)', () => {
    const s = new UserDefinedStrategy();
    s.initialize({ wallet: mkWallet({ assignedStrategy: 'user_defined' }), config: { kelly_fraction: 0.5 } });
    feed(s);

    const orders = s.sizePositions([signal]);
    // half-Kelly: full 0.08 × 0.5 = 0.04 → $40 → floor(min(40, 60, 40)/0.5) = 80
    expect(orders[0].size).toBe(80);
  });
});
