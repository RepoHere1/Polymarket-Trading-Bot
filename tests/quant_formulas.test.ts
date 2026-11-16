import { describe, it, expect } from 'vitest';
import {
  PROB_FLOOR,
  PROB_CEILING,
  REALIZED_VOL_FALLBACK,
  TrendIndicator,
  estimateTakerFeeDollars,
  expectedValuePerContract,
  gbmImpliedProbability,
  kellyBankrollFraction,
  kellyShareCount,
  logReturnStdDev,
  normalCDF,
  realizedVolatility,
} from '../src/quant/kalshibot_formulas';

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   kalshibot formula ports — unit tests.
   The economics assertions mirror brandononchain/kalshibot's own
   tests/kalshi-economics.test.js verbatim (rate 0.07 = Kalshi's
   standard schedule); the rest pin the exact port behavior.
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

const ts = (i: number) => 1_700_000_000_000 + i * 1000; // 1s apart

describe('kalshibot economics — verbatim ports of his test expectations', () => {
  it('standard taker fee is rounded up to cents', () => {
    expect(estimateTakerFeeDollars(0.5, 100, 0.07)).toBe(1.75);
    expect(estimateTakerFeeDollars(0.5, 1, 0.07)).toBe(0.02);
  });

  it('expected value subtracts executable ask and fee', () => {
    expect(Math.abs(expectedValuePerContract(0.6, 0.5, 0.02) - 0.08)).toBeLessThan(1e-12);
    expect(Math.abs(expectedValuePerContract(0.52, 0.5, 0.02))).toBeLessThan(1e-12);
  });

  it('fractional Kelly uses contract price and fee, not probability-implied odds', () => {
    const halfKelly = kellyBankrollFraction(0.75, 0.65, 0, 0.5);
    expect(Math.abs(halfKelly - 0.5 * (0.75 - (0.25 * 0.65) / 0.35))).toBeLessThan(1e-12);
    const feeAdjusted = kellyBankrollFraction(0.75, 0.65, 0.02, 0.08);
    expect(feeAdjusted).toBeGreaterThan(0);
    expect(feeAdjusted).toBeLessThan(0.03);
  });

  it('sizing cannot exceed budget after order-level fee rounding', () => {
    const count = kellyShareCount(0.75, 0.5, 100, 5, 0.07, 1, 0.08);
    expect(count).toBeGreaterThan(0);
    expect(count * 0.5 + estimateTakerFeeDollars(0.5, count, 0.07)).toBeLessThanOrEqual(5);
  });
});

describe('kalshibot economics — local refusal semantics', () => {
  it('Polymarket default: no taker fee unless a real schedule says otherwise', () => {
    expect(estimateTakerFeeDollars(0.5, 100)).toBe(0);
    expect(estimateTakerFeeDollars(0.5, 100, 0)).toBe(0);
  });

  it('invalid fee inputs return Infinity (skip, never free)', () => {
    expect(estimateTakerFeeDollars(1.2, 10, 0.07)).toBe(Infinity);
    expect(estimateTakerFeeDollars(0.5, 0, 0.07)).toBe(Infinity);
  });

  it('Kelly refuses degenerate inputs with 0', () => {
    expect(kellyBankrollFraction(0, 0.5)).toBe(0);
    expect(kellyBankrollFraction(0.5, 0, 0)).toBe(0);
    expect(kellyBankrollFraction(0.6, 0.5, 0, 0)).toBe(0);
    // price+fee ≥ 1 → no win profit → refuse
    expect(kellyBankrollFraction(0.9, 0.98, 0.05)).toBe(0);
  });

  it('Kelly clamps the post-fraction result to 25% of bankroll', () => {
    // q=0.99 at p=0.5 → fullKelly 0.98; ×1.0 fraction would be 0.98 → clamped 0.25
    expect(kellyBankrollFraction(0.99, 0.5, 0, 1)).toBe(0.25);
  });

  it('expected value refuses invalid inputs with -Infinity', () => {
    expect(expectedValuePerContract(1.5, 0.5)).toBe(-Infinity);
    expect(expectedValuePerContract(0.5, -0.1)).toBe(-Infinity);
  });
});

describe('normalCDF — Abramowitz & Stegun 26.2.17 port', () => {
  it('matches known Φ values within the documented accuracy', () => {
    expect(normalCDF(0)).toBeCloseTo(0.5, 8); // coefficients sum to 0.999999999 → ~5e−10 offset
    expect(normalCDF(1.96)).toBeCloseTo(0.9750021, 5);
    expect(normalCDF(-1.645)).toBeCloseTo(0.0499847, 5);
    expect(normalCDF(1)).toBeCloseTo(0.8413447, 5);
  });

  it('is symmetric and clamps at ±8', () => {
    for (const x of [-3, -1.2, 0.4, 2.7]) {
      expect(normalCDF(x) + normalCDF(-x)).toBeCloseTo(1, 10);
    }
    expect(normalCDF(-9)).toBe(0);
    expect(normalCDF(9)).toBe(1);
  });
});

describe('gbmImpliedProbability — GBM P(UP) = Φ(move/(σ·√t)) port', () => {
  it('computes the exact z-score and probability', () => {
    // move 1%, σ 2%, half the time remaining → σ_rem = 2%·√0.5, z = 1%/(2%·√0.5)
    const expectedZ = 0.01 / (0.02 * Math.sqrt(0.5));
    const r = gbmImpliedProbability({
      currentPrice: 101,
      referencePrice: 100,
      timeRemainingMs: 450_000,
      totalDurationMs: 900_000,
      sigma: 0.02,
    });
    expect(r.z).toBeCloseTo(expectedZ, 10);
    expect(r.probUp).toBeCloseTo(normalCDF(expectedZ), 10);
    expect(r.probDown).toBeCloseTo(1 - normalCDF(expectedZ), 10);
    expect(r.move).toBeCloseTo(0.01, 10);
  });

  it('is symmetric around zero move', () => {
    const up = gbmImpliedProbability({ currentPrice: 101, referencePrice: 100, timeRemainingMs: 1, totalDurationMs: 4, sigma: 0.02 });
    const down = gbmImpliedProbability({ currentPrice: 99, referencePrice: 100, timeRemainingMs: 1, totalDurationMs: 4, sigma: 0.02 });
    expect(up.probUp + down.probUp).toBeCloseTo(1, 10);
  });

  it('clamps to [0.01, 0.99] on extreme z', () => {
    const r = gbmImpliedProbability({ currentPrice: 150, referencePrice: 100, timeRemainingMs: 900_000, totalDurationMs: 900_000, sigma: 0.001 });
    expect(r.probUp).toBe(PROB_CEILING);
    expect(r.probDown).toBe(PROB_FLOOR);
  });

  it('degenerate remaining time: the current move decides', () => {
    const r = gbmImpliedProbability({ currentPrice: 101, referencePrice: 100, timeRemainingMs: 1_000, totalDurationMs: 900_000, sigma: 0 });
    expect(r.probUp).toBe(0.99);
    const d = gbmImpliedProbability({ currentPrice: 99, referencePrice: 100, timeRemainingMs: 1_000, totalDurationMs: 900_000, sigma: 0 });
    expect(d.probUp).toBe(0.01);
  });

  it('missing inputs → 50/50, never an invented number', () => {
    const r = gbmImpliedProbability({ currentPrice: 0, referencePrice: 100, timeRemainingMs: 1, totalDurationMs: 2, sigma: 0.01 });
    expect(r.probUp).toBe(0.5);
    expect(r.probDown).toBe(0.5);
  });
});

describe('realizedVolatility — log-return stdev port', () => {
  it('falls back to his documented constant below the minimum sample count', () => {
    const few = [100, 101, 100].map((price, i) => ({ price, timestamp: ts(i) }));
    expect(realizedVolatility(few, 300)).toBe(REALIZED_VOL_FALLBACK);
    expect(realizedVolatility([], 300)).toBe(REALIZED_VOL_FALLBACK);
  });

  it('scales per-sample stdev to the window via the average interval', () => {
    // alternating ±1%: per-sample log-return stdev ≈ ln(1.01)
    const samples: { price: number; timestamp: number }[] = [];
    for (let i = 0; i < 100; i++) {
      samples.push({ price: i % 2 === 0 ? 100 : 101, timestamp: ts(i) });
    }
    const sigma = realizedVolatility(samples, 100, 10);
    expect(sigma).toBeCloseTo(Math.log(1.01) * Math.sqrt(100), 3);
  });

  it('logReturnStdDev (timestamp-free core) matches on the same series', () => {
    const prices: number[] = [];
    for (let i = 0; i < 100; i++) prices.push(i % 2 === 0 ? 100 : 101);
    // odd sample count (99 returns) leaves a tiny mean offset — 5 digits
    expect(logReturnStdDev(prices)).toBeCloseTo(Math.log(1.01), 5);
    expect(logReturnStdDev([100, 100, 100])).toBe(0);
    expect(logReturnStdDev([100, 101])).toBe(0); // <3 samples
  });
});

describe('TrendIndicator — dual EMA + ROC confirmation port', () => {
  const mk = (opts?: ConstructorParameters<typeof TrendIndicator>[0]) => new TrendIndicator(opts);

  it('stays NEUTRAL during warmup (half the slow period)', () => {
    const ti = mk({ fastPeriod: 4, slowPeriod: 8, rocWindow: 6 });
    for (let i = 0; i < 3; i++) ti.update(100 + i, ts(i));
    expect(ti.getTrend().warmup).toBe(false);
    expect(ti.getTrend().trend).toBe('NEUTRAL');
    ti.update(104, ts(3));
    expect(ti.getTrend().warmup).toBe(true);
  });

  it('flat series → NEUTRAL (ROC cannot confirm)', () => {
    const ti = mk({ fastPeriod: 4, slowPeriod: 8, rocWindow: 6 });
    for (let i = 0; i < 12; i++) ti.update(100, ts(i));
    const st = ti.getTrend();
    expect(st.warmup).toBe(true);
    expect(st.trend).toBe('NEUTRAL');
    expect(st.roc).toBeCloseTo(0, 10);
  });

  it('rising series → BULLISH with strength from the EMA spread', () => {
    const ti = mk({ fastPeriod: 4, slowPeriod: 8, rocWindow: 6 });
    for (let i = 0; i < 16; i++) ti.update(100 + i * 0.5, ts(i));
    const st = ti.getTrend();
    expect(st.trend).toBe('BULLISH');
    expect(st.roc).toBeGreaterThan(0.02);
    expect(st.strength).toBeGreaterThan(0);
    expect(st.strength).toBeLessThanOrEqual(1);
  });

  it('falling series → BEARISH', () => {
    const ti = mk({ fastPeriod: 4, slowPeriod: 8, rocWindow: 6 });
    for (let i = 0; i < 16; i++) ti.update(100 - i * 0.5, ts(i));
    expect(ti.getTrend().trend).toBe('BEARISH');
  });

  it('edge multiplier: boost with-trend, penalty counter-trend, 1.0 neutral/warmup', () => {
    const flat = mk({ fastPeriod: 4, slowPeriod: 8, rocWindow: 6 });
    for (let i = 0; i < 12; i++) flat.update(100, ts(i));
    expect(flat.getTrendMultiplier('YES')).toBe(1.0); // neutral

    const bull = mk({ fastPeriod: 4, slowPeriod: 8, rocWindow: 6 });
    for (let i = 0; i < 16; i++) bull.update(100 + i * 0.5, ts(i));
    expect(bull.getTrendMultiplier('YES')).toBeCloseTo(1.25, 10); // his default boost
    expect(bull.getTrendMultiplier('NO')).toBeCloseTo(0.6, 10); // his default penalty
    expect(bull.getTrendMultiplier('YES', { boost: 0.5 })).toBeCloseTo(1.5, 10);
    expect(bull.getTrendMultiplier('YES', { enabled: false })).toBe(1.0);
  });
});
