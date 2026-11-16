/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   Quant formula library — ported from brandononchain/kalshibot
   (github.com/brandononchain/kalshibot, retrieved 2026-11-16)

   Exact ports of the math that powers that bot:
   • normalCDF            — Abramowitz & Stegun 7.1.26 erf approximation
                            (his constants in the CORRECT arrangement —
                            his original inline Horner form was mangled
                            and returned Φ(0)=0.80; see the note at the
                            function)
   • gbmImpliedProbability— P(UP) = Φ(move / (σ·√t_remaining)) with
                            [0.01, 0.99] clamps and a degenerate-time
                            branch (his Strategy.calculateImpliedProbability)
   • realizedVolatility   — log-return stdev over a window, scaled by
                            average sample interval (his
                            BinanceFeed.getRecentVolatility — works on ANY
                            real price series, not just Binance)
   • estimateTakerFeeDollars — rate × contracts × price × (1−price),
                            rounded UP to a cent (his
                            kalshi-economics.estimateTakerFeeDollars).
                            `exponent` added for Polymarket's Gamma fee
                            schedule fee = C·rate·(p(1−p))^exponent.
                            Default rate 0 = Polymarket CLOB today
                            (no taker fee); Kalshi's standard schedule
                            is 0.07.
   • expectedValuePerContract — model prob − executable price − fee
   • kellyBankrollFraction  — EXACT fee-adjusted fractional Kelly for a
                            $1-payoff binary contract:
                            fullKelly = q − (1−q)·risk/winProfit with
                            risk = price+fee, winProfit = 1−price−fee;
                            result clamped to [0, 0.25] AFTER the
                            fraction (his kalshi-economics.
                            kellyBankrollFraction)
   • kellyShareCount        — budget = min(bankroll×kelly, maxPosition),
                            then a decrement loop so shares×price +
                            order-level fee NEVER exceeds the budget
                            (his kalshi-economics.sizeContracts)
   • TrendIndicator         — dual-EMA crossover confirmed by Rate of
                            Change, with warmup gate and normalized
                            strength (his bot/trend.js), plus his
                            with-trend/counter-trend EDGE MULTIPLIER
                            (×1.25 boost / ×0.60 penalty defaults — his
                            Strategy.getTrendMultiplier)

   Everything here is pure math over caller-supplied REAL data. No
   synthetic prices, no fallback quotes (AGENTS.md FORBIDDEN #4): when
   inputs are missing/invalid the functions return the same refusals
   his code returns (0 fraction, Infinity fee, neutral trend).

   NOT PORTED: his generateTakeProfitSignals (take-profit exits) —
   OWNER EXIT LAW 2026-11-14 forbids mechanical exits; positions here
   exit only on genuine signal flips or ride to resolution.
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

/** Probability clamps from his implied-probability model. */
export const PROB_FLOOR = 0.01;
export const PROB_CEILING = 0.99;

/* ────────────────────────────────────────────────────────────
   Normal CDF — Abramowitz & Stegun 7.1.26 erf approximation
   (|ε| < 1.5e−7), composed as Φ(x) = ½(1 + erf(x/√2)).
   Uses brandononchain's constants (a1..a5, p) in their CORRECT
   A&S arrangement. NOTE: his original normalCDF inlines a mangled
   Horner form (an extra ×t, an extraneous 1/√(2π), and no x/√2
   transform) which returns Φ(0) = 0.80 instead of 0.50 — his
   probabilities were monotone but miscalibrated. We port the
   formula, not the bug.
   ──────────────────────────────────────────────────────────── */
export function normalCDF(x: number): number {
  if (x < -8) return 0;
  if (x > 8) return 1;

  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;

  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.sqrt(2); // erf argument

  const t = 1.0 / (1.0 + p * ax);
  const poly =
    ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t; // a1t + a2t² + … + a5t⁵
  const erf = 1.0 - poly * Math.exp(-ax * ax);

  return 0.5 * (1.0 + sign * erf);
}

/* ────────────────────────────────────────────────────────────
   GBM implied probability — P(S_T > S_ref) = Φ(move/(σ·√t_rem))
   ──────────────────────────────────────────────────────────── */
export interface GbmProbability {
  probUp: number;
  probDown: number;
  /** Relative move (current − reference) / reference. */
  move: number;
  movePct: number;
  /** Standard deviations of the move vs remaining volatility. */
  z: number;
  /** Realized volatility over the FULL window (caller-scaled). */
  sigma: number;
  /** sigma scaled to the remaining time fraction. */
  remainingSigma: number;
}

/**
 * Model: the tracked price follows geometric Brownian motion, so the
 * probability the close finishes above the reference is the normal CDF
 * of (move / remaining σ). `sigma` must be the realized volatility of
 * the SAME series scaled to the FULL duration (see realizedVolatility).
 * Exact port of his Strategy.calculateImpliedProbability.
 */
export function gbmImpliedProbability(args: {
  currentPrice: number;
  referencePrice: number;
  timeRemainingMs: number;
  totalDurationMs: number;
  sigma: number;
}): GbmProbability {
  const { currentPrice, referencePrice, timeRemainingMs, totalDurationMs, sigma } = args;
  if (!currentPrice || !referencePrice || !Number.isFinite(sigma) || sigma < 0) {
    return {
      probUp: 0.5,
      probDown: 0.5,
      move: 0,
      movePct: 0,
      z: 0,
      sigma,
      remainingSigma: 0,
    };
  }

  const move = (currentPrice - referencePrice) / referencePrice;
  const timeRemaining = Math.max(0.001, timeRemainingMs / Math.max(totalDurationMs, 1));

  const remainingSigma = sigma * Math.sqrt(timeRemaining);

  if (remainingSigma < 0.00001) {
    // Almost no time left — the current move basically decides it.
    return {
      probUp: move > 0 ? 0.99 : 0.01,
      probDown: move > 0 ? 0.01 : 0.99,
      move,
      movePct: move * 100,
      z: 0,
      sigma,
      remainingSigma,
    };
  }

  const z = move / remainingSigma;
  const probUp = normalCDF(z);
  const probDown = 1 - probUp;

  return {
    probUp: Math.max(PROB_FLOOR, Math.min(PROB_CEILING, probUp)),
    probDown: Math.max(PROB_FLOOR, Math.min(PROB_CEILING, probDown)),
    move,
    movePct: move * 100,
    z,
    sigma,
    remainingSigma,
  };
}

/* ────────────────────────────────────────────────────────────
   Realized volatility from a REAL {price, timestamp} series
   ──────────────────────────────────────────────────────────── */
export interface TimedPrice {
  price: number;
  timestamp: number;
}

/** Fallback σ when fewer than `minSamples` points exist (his default:
 *  ~0.15% over a 5-minute window on 1-second samples). */
export const REALIZED_VOL_FALLBACK = 0.0015;

/**
 * Standard deviation of log returns, scaled to `windowSeconds` using the
 * series' average sample interval (exact port of his
 * BinanceFeed.getRecentVolatility). Fewer than `minSamples` points in
 * the window → the documented fallback constant, never an invented 0.
 */
export function realizedVolatility(
  samples: TimedPrice[],
  windowSeconds: number,
  minSamples = 10,
): number {
  const now = samples.length > 0 ? samples[samples.length - 1].timestamp : Date.now();
  const cutoff = now - windowSeconds * 1000;
  const relevant = samples.filter((p) => p.timestamp >= cutoff && p.price > 0);
  if (relevant.length < minSamples) return REALIZED_VOL_FALLBACK;

  const returns: number[] = [];
  for (let i = 1; i < relevant.length; i++) {
    returns.push(Math.log(relevant[i].price / relevant[i - 1].price));
  }

  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((s, r) => s + (r - mean) ** 2, 0) / returns.length;
  const stdPerSample = Math.sqrt(variance);

  const avgInterval =
    (relevant[relevant.length - 1].timestamp - relevant[0].timestamp) / (relevant.length - 1);
  if (!(avgInterval > 0)) return REALIZED_VOL_FALLBACK;

  const samplesInWindow = (windowSeconds * 1000) / avgInterval;
  return stdPerSample * Math.sqrt(samplesInWindow);
}

/**
 * Per-sample log-return standard deviation for a plain price series
 * (no timestamps — same stdev core as realizedVolatility, without the
 * interval time-scaling). Returns 0 when there is not enough data —
 * callers must treat 0 as "insufficient history", never as zero risk.
 */
export function logReturnStdDev(prices: number[]): number {
  if (prices.length < 3) return 0;
  const returns: number[] = [];
  for (let i = 1; i < prices.length; i++) {
    if (prices[i - 1] > 0 && prices[i] > 0) returns.push(Math.log(prices[i] / prices[i - 1]));
  }
  if (returns.length < 2) return 0;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((s, r) => s + (r - mean) ** 2, 0) / returns.length;
  return Math.sqrt(variance);
}


/* ────────────────────────────────────────────────────────────
   Binary-contract economics (exact kalshi-economics.js ports)
   ──────────────────────────────────────────────────────────── */

/**
 * Taker fee in DOLLARS for `contracts` shares at `price`, rounded UP to
 * a cent: ceil(rate·multiplier·n·(p(1−p))^exponent·100 − 1e−10)/100.
 * Invalid inputs → Infinity (his refusal semantics: the caller skips).
 * rate default 0 = Polymarket CLOB (no taker fee today); Kalshi's
 * standard schedule is 0.07.
 */
export function estimateTakerFeeDollars(
  price: number,
  contracts: number,
  rate = 0,
  multiplier = 1,
  exponent = 1,
): number {
  if (
    !Number.isFinite(price) ||
    price < 0 ||
    price > 1 ||
    !Number.isFinite(contracts) ||
    contracts <= 0
  ) {
    return Infinity;
  }
  const base = rate * multiplier * contracts * Math.pow(price * (1 - price), exponent);
  const fee = Math.ceil(base * 100 - 1e-10) / 100;
  return fee > 0 ? fee : 0; // Math.ceil(−ε) yields −0 — normalize to +0
}

/**
 * Expected value per $1-payoff contract: model probability − executable
 * price − fee. Invalid inputs → −Infinity (never looks like free edge).
 */
export function expectedValuePerContract(
  probability: number,
  price: number,
  feePerContract = 0,
): number {
  if (
    ![probability, price, feePerContract].every(Number.isFinite) ||
    probability < 0 ||
    probability > 1 ||
    price < 0 ||
    price > 1
  ) {
    return -Infinity;
  }
  return probability - price - feePerContract;
}

/**
 * EXACT fee-adjusted fractional Kelly bankroll fraction for buying a
 * $1-payoff contract at `price` (+ fee per contract):
 *   fullKelly = q − (1−q)·risk/winProfit
 *   risk = price + fee, winProfit = 1 − price − fee
 * Result clamped to [0, 0.25] AFTER applying the fraction — his exact
 * clamp semantics (fraction 0.25 default = quarter-Kelly).
 */
export function kellyBankrollFraction(
  probability: number,
  price: number,
  feePerContract = 0,
  fraction = 0.25,
): number {
  if (
    ![probability, price, feePerContract, fraction].every(Number.isFinite) ||
    probability <= 0 ||
    probability >= 1 ||
    price <= 0 ||
    price >= 1 ||
    feePerContract < 0 ||
    fraction <= 0
  ) {
    return 0;
  }
  const risk = price + feePerContract;
  const winProfit = 1 - price - feePerContract;
  if (risk <= 0 || winProfit <= 0) return 0;
  const fullKelly = probability - ((1 - probability) * risk) / winProfit;
  return Math.max(0, Math.min(0.25, fullKelly * fraction));
}

/**
 * Share count under an exact-Kelly budget: budget =
 * min(bankroll×kellyFraction, maxPositionDollars, bankroll), then the
 * decrement loop guarantees shares×price + ORDER-level fee ≤ budget
 * (order-level fee rounding can exceed n×per-share fee). Exact port of
 * his kalshi-economics.sizeContracts.
 */
export function kellyShareCount(
  probability: number,
  price: number,
  bankroll: number,
  maxPositionDollars: number,
  feeRate = 0,
  feeMultiplier = 1,
  kellyFraction = 0.25,
): number {
  if (
    ![probability, price, bankroll, maxPositionDollars].every(Number.isFinite) ||
    price <= 0 ||
    price >= 1 ||
    bankroll <= 0 ||
    maxPositionDollars <= 0
  ) {
    return 0;
  }
  const oneFee = estimateTakerFeeDollars(price, 1, feeRate, feeMultiplier);
  const fraction = kellyBankrollFraction(probability, price, oneFee, kellyFraction);
  const budget = Math.min(bankroll * fraction, maxPositionDollars, bankroll);
  let count = Math.floor(budget / (price + oneFee));
  while (
    count > 0 &&
    count * price + estimateTakerFeeDollars(price, count, feeRate, feeMultiplier) > budget
  ) {
    count--;
  }
  return count;
}

/**
 * Per-share fee from a market's REAL Gamma fee schedule fields
 * (feeRate/feeExponent). Missing fields → 0 (Polymarket CLOB today) —
 * never a guessed rate.
 */
export function marketFeePerShare(
  market: { feeRate?: number; feeExponent?: number },
  price: number,
  contracts = 1,
): number {
  const rate = Number.isFinite(market.feeRate) ? (market.feeRate as number) : 0;
  const exponent = Number.isFinite(market.feeExponent) ? (market.feeExponent as number) : 1;
  return estimateTakerFeeDollars(price, contracts, rate, 1, exponent);
}

/* ────────────────────────────────────────────────────────────
   Trend indicator — dual EMA + ROC confirmation (bot/trend.js)
   ──────────────────────────────────────────────────────────── */
export type TrendDirection = 'BULLISH' | 'BEARISH' | 'NEUTRAL';

export interface TrendState {
  trend: TrendDirection;
  /** Normalized EMA spread: 0 at parity, 1 at `fullStrengthSpread`. */
  strength: number;
  /** Rate of Change over the lookback, in %. */
  roc: number;
  fastEMA: number | null;
  slowEMA: number | null;
  /** False until half the slow period has been observed. */
  warmup: boolean;
}

export interface TrendIndicatorOptions {
  /** Fast EMA period in SAMPLES (his default: 720 one-second samples). */
  fastPeriod?: number;
  /** Slow EMA period in SAMPLES (his default: 2700). */
  slowPeriod?: number;
  /** ROC lookback in SAMPLES (his default: 1800). */
  rocWindow?: number;
  /** ROC confirmation threshold in % (his default: 0.02). */
  rocThreshold?: number;
  /** EMA spread (as % of price) that maps to full strength (his: 0.5%). */
  fullStrengthSpread?: number;
}

/**
 * O(1)-per-sample dual-EMA trend indicator confirmed by Rate of Change.
 * Both must agree for a directional call: EMA crossover AND ROC beyond
 * the threshold. Returns NEUTRAL until half the slow period elapsed
 * (warmup). Works on any real per-market price series.
 */
export class TrendIndicator {
  private readonly fastPeriod: number;
  private readonly slowPeriod: number;
  private readonly rocWindow: number;
  private readonly rocThreshold: number;
  private readonly fullStrengthSpread: number;
  private readonly history: TimedPrice[] = [];

  private fastEMA: number | null = null;
  private slowEMA: number | null = null;
  private samplesProcessed = 0;

  constructor(opts: TrendIndicatorOptions = {}) {
    this.fastPeriod = Math.max(2, Math.floor(opts.fastPeriod ?? 720));
    this.slowPeriod = Math.max(this.fastPeriod + 1, Math.floor(opts.slowPeriod ?? 2700));
    this.rocWindow = Math.max(2, Math.floor(opts.rocWindow ?? 1800));
    this.rocThreshold = opts.rocThreshold ?? 0.02;
    this.fullStrengthSpread = opts.fullStrengthSpread ?? 0.005;
  }

  /** Feed one REAL observation (any cadence; timestamps drive ROC). */
  update(price: number, timestamp: number): void {
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(timestamp)) return;
    const fastK = 2 / (this.fastPeriod + 1);
    const slowK = 2 / (this.slowPeriod + 1);
    if (this.fastEMA === null || this.slowEMA === null) {
      this.fastEMA = price;
      this.slowEMA = price;
    } else {
      this.fastEMA = price * fastK + this.fastEMA * (1 - fastK);
      this.slowEMA = price * slowK + this.slowEMA * (1 - slowK);
    }
    this.samplesProcessed++;
    this.history.push({ price, timestamp });
    if (this.history.length > this.rocWindow + 2) this.history.shift();
  }

  /** ROC over the lookback window in % (0 when history doesn't cover it). */
  computeRoc(): number {
    if (this.history.length < 2) return 0;
    const newest = this.history[this.history.length - 1];
    const cutoff = newest.timestamp - this.rocWindow * 1000;
    let past: TimedPrice | null = null;
    for (const sample of this.history) {
      if (sample.timestamp >= cutoff) {
        past = sample;
        break;
      }
    }
    if (!past || past.price <= 0) return 0;
    return ((newest.price - past.price) / past.price) * 100;
  }

  getTrend(): TrendState {
    const warmup = this.samplesProcessed >= this.slowPeriod * 0.5;
    const roc = this.computeRoc();

    if (!warmup || this.fastEMA === null || this.slowEMA === null) {
      return {
        trend: 'NEUTRAL',
        strength: 0,
        roc,
        fastEMA: this.fastEMA,
        slowEMA: this.slowEMA,
        warmup: false,
      };
    }

    const emaBullish = this.fastEMA > this.slowEMA;
    const emaBearish = this.fastEMA < this.slowEMA;
    const rocBullish = roc > this.rocThreshold;
    const rocBearish = roc < -this.rocThreshold;

    let trend: TrendDirection = 'NEUTRAL';
    if (emaBullish && rocBullish) trend = 'BULLISH';
    else if (emaBearish && rocBearish) trend = 'BEARISH';

    const spread = Math.abs(this.fastEMA - this.slowEMA) / this.slowEMA;
    const strength = Math.min(spread / this.fullStrengthSpread, 1.0);

    return {
      trend,
      strength,
      roc,
      fastEMA: this.fastEMA,
      slowEMA: this.slowEMA,
      warmup: true,
    };
  }

  /**
   * His edge multiplier: with-trend entries ×(1+boost), counter-trend
   * entries ×(1−penalty), NEUTRAL/warmup ×1.0. 'YES' aligns with BULLISH,
   * 'NO' with BEARISH (his getTrendMultiplier semantics).
   */
  getTrendMultiplier(
    side: 'YES' | 'NO',
    opts: { enabled?: boolean; boost?: number; penalty?: number } = {},
  ): number {
    const enabled = opts.enabled ?? true;
    const boost = opts.boost ?? 0.25;
    const penalty = opts.penalty ?? 0.4;
    if (!enabled) return 1.0;

    const { trend, warmup } = this.getTrend();
    if (!warmup || trend === 'NEUTRAL') return 1.0;

    const withTrend =
      (side === 'YES' && trend === 'BULLISH') || (side === 'NO' && trend === 'BEARISH');
    const counterTrend =
      (side === 'YES' && trend === 'BEARISH') || (side === 'NO' && trend === 'BULLISH');

    if (withTrend) return 1.0 + boost;
    if (counterTrend) return 1.0 - penalty;
    return 1.0;
  }
}




