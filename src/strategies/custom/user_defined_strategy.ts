import { BaseStrategy, StrategyContext } from '../strategy_interface';
import { Signal, MarketData, OrderRequest } from '../../types';
import {
  PROB_CEILING,
  PROB_FLOOR,
  kellyBankrollFraction,
  marketFeePerShare,
} from '../../quant/kalshibot_formulas';

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   User-Defined Strategy – Configurable Template
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

   A fully configurable strategy shell with:
   • Tunable parameters via config (or sensible defaults)
   • Built-in helpers: EMA, RSI, z-score, volume trend
   • Price history tracking
    • OWNER EXIT LAW 2026-11-14: NO TP/SL/trailing/time exits — positions ride to resolution
   • Example logic: simple EMA crossover + volume confirmation

   Users can modify generateSignals() to implement any custom logic
   while leveraging the built-in infrastructure.

   Configuration (via strategyConfig.user_defined in config.yaml):
   {
     minVolume: 1000,         // Minimum 24h volume
     minLiquidity: 200,       // Minimum market liquidity
     priceFloor: 0.08,        // Don't trade below this YES price
     priceCeiling: 0.92,      // Don't trade above this YES price
     emaShort: 5,             // Short EMA period
     emaLong: 15,             // Long EMA period
     rsiPeriod: 14,           // RSI lookback
     rsiOverbought: 70,       // RSI sell threshold
     rsiOversold: 30,         // RSI buy threshold
     maxPositions: 8,         // Max simultaneous positions
     positionSizePct: 0.02,   // fixed-mode % of capital per position
      sizing: 'kelly',         // 'kelly' (kalshibot port) | 'fixed'
      kelly_fraction: 0.25,    // fraction of full Kelly (0.25 = quarter)
   }
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

/** Default parameters – overridden by config */
interface UserParams {
  minVolume: number;
  minLiquidity: number;
  priceFloor: number;
  priceCeiling: number;
  emaShort: number;
  emaLong: number;
  rsiPeriod: number;
  rsiOverbought: number;
  rsiOversold: number;
  maxPositions: number;
  /** 'kelly' = exact fee-adjusted fractional Kelly (kalshibot port);
   *  'fixed' = legacy positionSizePct × confidence sizing. */
  sizing: 'fixed' | 'kelly';
  /** Fraction of full Kelly when sizing === 'kelly' (0.25 = quarter). */
  kellyFraction: number;
  positionSizePct: number;
}

const DEFAULTS: UserParams = {
  minVolume: 1_000,
  minLiquidity: 200,
  priceFloor: 0.08,
  priceCeiling: 0.92,
  emaShort: 5,
  emaLong: 15,
  rsiPeriod: 14,
  rsiOverbought: 70,
  rsiOversold: 30,
  maxPositions: 8,
  sizing: 'kelly',
  kellyFraction: 0.25,
  positionSizePct: 0.02,
};

interface UserPosition {
  marketId: string;
  outcome: 'YES' | 'NO';
  side: 'BUY' | 'SELL';
  entryPrice: number;
  size: number;
}

export class UserDefinedStrategy extends BaseStrategy {
  readonly name = 'user_defined';
  protected override cooldownMs = 120_000;

  private params: UserParams = { ...DEFAULTS };
  private priceHistory = new Map<string, number[]>();
  private volumeHistory = new Map<string, number[]>();
  private positions: UserPosition[] = [];

  /* ── Initialization: merge user config over defaults ─────────── */
  override initialize(context: StrategyContext): void {
    super.initialize(context);
    const userCfg = (context.config ?? {}) as Partial<UserParams> & {
      kelly_fraction?: number;
    };
    this.params = {
      ...DEFAULTS,
      ...userCfg,
      kellyFraction: userCfg.kelly_fraction ?? userCfg.kellyFraction ?? DEFAULTS.kellyFraction,
    };
  }

  /* ── Market update ──────────────────────────────────────────── */
  override onMarketUpdate(data: MarketData): void {
    super.onMarketUpdate(data);

    const prices = this.priceHistory.get(data.marketId) ?? [];
    prices.push(data.midPrice);
    if (prices.length > 60) prices.shift();
    this.priceHistory.set(data.marketId, prices);

    const vols = this.volumeHistory.get(data.marketId) ?? [];
    vols.push(data.volume24h);
    if (vols.length > 30) vols.shift();
    this.volumeHistory.set(data.marketId, vols);
  }

  /* ── Signal generation ──────────────────────────────────────── */
  /*
   * DEFAULT LOGIC: EMA crossover + RSI confirmation + volume trend.
   * Replace or extend this method with your own custom logic.
   */
  generateSignals(): Signal[] {
    const { params } = this;
    const signals: Signal[] = [];
    if (this.positions.length >= params.maxPositions) return signals;

    for (const [marketId, market] of this.markets) {
      // ── Filters ────────────────────────────────────────────
      if (market.volume24h < params.minVolume) continue;
      if (market.liquidity < params.minLiquidity) continue;

      const yesPrice = market.outcomePrices[0] ?? 0.5;
      if (yesPrice < params.priceFloor || yesPrice > params.priceCeiling) continue;

      const prices = this.priceHistory.get(marketId) ?? [];
      if (prices.length < params.emaLong + 2) continue;

      // ── Indicators ─────────────────────────────────────────
      const emaShort = this.computeEMA(prices, params.emaShort);
      const emaLong = this.computeEMA(prices, params.emaLong);
      if (emaShort.length < 2 || emaLong.length < 2) continue;

      const shortCurrent = emaShort[emaShort.length - 1];
      const longCurrent = emaLong[emaLong.length - 1];
      const shortPrev = emaShort[emaShort.length - 2];
      const longPrev = emaLong[emaLong.length - 2];

      const rsi = this.computeRSI(prices, params.rsiPeriod);
      const volumeRising = this.isVolumeRising(marketId);

      // ── EMA crossover: short crosses above long → bullish ──
      const bullishCross = shortPrev <= longPrev && shortCurrent > longCurrent;
      const bearishCross = shortPrev >= longPrev && shortCurrent < longCurrent;

      if (bullishCross && rsi < params.rsiOverbought && volumeRising) {
        const edge = Math.min(0.05, Math.abs(shortCurrent - longCurrent) * 10);
        const confidence = Math.min(0.85, 0.4 + (market.volume24h / 30_000) + edge * 3);
        signals.push({
          marketId,
          outcome: 'YES',
          side: 'BUY',
          confidence,
          edge,
        });
      }

      if (bearishCross && rsi > params.rsiOversold && volumeRising) {
        const edge = Math.min(0.05, Math.abs(shortCurrent - longCurrent) * 10);
        const confidence = Math.min(0.85, 0.4 + (market.volume24h / 30_000) + edge * 3);
        signals.push({
          marketId,
          outcome: 'NO',
          side: 'BUY',
          confidence,
          edge,
        });
      }

      // ── RSI extremes (mean-reversion) ──────────────────────
      if (rsi > params.rsiOverbought + 5) {
        const edge = Math.min(0.04, (rsi - params.rsiOverbought) / 500);
        signals.push({
          marketId,
          outcome: 'NO',
          side: 'BUY',
          confidence: Math.min(0.7, 0.3 + edge * 5),
          edge,
        });
      } else if (rsi < params.rsiOversold - 5) {
        const edge = Math.min(0.04, (params.rsiOversold - rsi) / 500);
        signals.push({
          marketId,
          outcome: 'YES',
          side: 'BUY',
          confidence: Math.min(0.7, 0.3 + edge * 5),
          edge,
        });
      }
    }

    signals.sort((a, b) => b.confidence * b.edge - a.confidence * a.edge);
    return signals.slice(0, params.maxPositions - this.positions.length);
  }

  /* ── Sizing ─────────────────────────────────────────────────── */
  override sizePositions(signals: Signal[]): OrderRequest[] {
    const capital = this.context?.wallet.availableBalance ?? 100;
    const walletId = this.context?.wallet.walletId ?? 'unknown';
    const now = Date.now();

    return signals
      .filter((s) => {
        const key = `${s.marketId}:${s.outcome}:${s.side}`;
        const last = this.tradeCooldowns.get(key) ?? 0;
        return now - last > this.cooldownMs;
      })
      .map((signal) => {
        const market = this.markets.get(signal.marketId);
        const liquidity = market?.liquidity ?? 500;

        const price = signal.side === 'BUY'
          ? Number(Math.min(0.5 + signal.edge, market?.bid ?? 0.5).toFixed(4))
          : Number(Math.max(0.5 - signal.edge, market?.ask ?? 0.5).toFixed(4));
        const safePrice = Math.max(0.01, Math.min(0.99, price));

        /* Sizing: 'kelly' = exact fee-adjusted fractional Kelly on the
           executable price (brandononchain/kalshibot port — fullKelly =
           q − (1−q)·risk/winProfit, fee from the real Gamma schedule),
           clamped at 2.5× positionSizePct so config stays in control;
           'fixed' = the legacy positionSizePct × confidence sizing. */
        let dollars: number;
        if (this.params.sizing === 'kelly') {
          const winProb = Math.max(PROB_FLOOR, Math.min(PROB_CEILING, 0.5 + signal.edge));
          const fee = market ? marketFeePerShare(market, safePrice) : 0;
          const frac = kellyBankrollFraction(winProb, safePrice, fee, this.params.kellyFraction);
          dollars = capital * Math.min(frac, this.params.positionSizePct * 2.5);
        } else {
          dollars = capital * this.params.positionSizePct * signal.confidence;
        }
        const maxFromLiquidity = liquidity * 0.003;
        const size = Math.max(1, Math.floor(Math.min(dollars, maxFromLiquidity, 40) / safePrice));

        return {
          walletId,
          marketId: signal.marketId,
          outcome: signal.outcome,
          side: signal.side,
          price,
          size,
          strategy: this.name,
        };
      });
  }

  /* ── Position tracking via engine callback ──────────────────── */
  override notifyFill(order: OrderRequest): void {
    if (order.strategy !== this.name) return;
    /* Only ENTRY (BUY) fills open tracked positions. The engine now
       notifies exit fills too — a filled exit SELL must never be pushed
       as a new (phantom) position. */
    if (order.side !== 'BUY') return;
    this.positions.push({
      marketId: order.marketId,
      outcome: order.outcome,
      side: order.side,
      entryPrice: order.price,
      size: order.size,
    });
  }

  /** Legacy — position tracking now handled by notifyFill */
  override submitOrders(_orders: OrderRequest[]): void {
    return;
  }

  /* -- Manage positions (OWNER EXIT LAW 2026-11-14) ------------------
     NO TP / SL / trailing / time exits exist in this strategy. Positions
     are held until the market resolves; the engine's settlement sweep
     redeems them and calls onMarketResolved to clear our tracking. */
  /** Resolution cleanup: the engine redeemed this market - drop tracking. */
  override onMarketResolved(marketId: string): void {
    this.positions = this.positions.filter((p) => p.marketId !== marketId);
  }

  /* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
     Built-in indicator helpers
     ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

  /** Exponential Moving Average */
  protected computeEMA(prices: number[], period: number): number[] {
    if (prices.length < period) return [];
    const k = 2 / (period + 1);
    const result: number[] = [];
    let sum = 0;
    for (let i = 0; i < period; i++) sum += prices[i];
    let prev = sum / period;
    result.push(prev);
    for (let i = period; i < prices.length; i++) {
      const val = prices[i] * k + prev * (1 - k);
      result.push(val);
      prev = val;
    }
    return result;
  }

  /** Relative Strength Index */
  protected computeRSI(prices: number[], period: number): number {
    if (prices.length < period + 1) return 50;
    let gains = 0;
    let losses = 0;
    const start = prices.length - period - 1;
    for (let i = start + 1; i < prices.length; i++) {
      const change = prices[i] - prices[i - 1];
      if (change > 0) gains += change;
      else losses += Math.abs(change);
    }
    const avgGain = gains / period;
    const avgLoss = losses / period;
    if (avgLoss === 0) return 100;
    const rs = avgGain / avgLoss;
    return 100 - 100 / (1 + rs);
  }

  /** Z-score: how many stdevs the current price is from rolling mean */
  protected computeZScore(prices: number[], lookback: number): number {
    if (prices.length < lookback) return 0;
    const recent = prices.slice(-lookback);
    const mean = recent.reduce((a, b) => a + b, 0) / recent.length;
    const variance = recent.reduce((s, p) => s + (p - mean) ** 2, 0) / recent.length;
    const stdDev = Math.sqrt(variance);
    if (stdDev === 0) return 0;
    return (prices[prices.length - 1] - mean) / stdDev;
  }

  /** Check if volume is rising over recent snapshots */
  protected isVolumeRising(marketId: string): boolean {
    const vols = this.volumeHistory.get(marketId) ?? [];
    if (vols.length < 3) return true; // Assume OK with insufficient data
    const recent = vols.slice(-5);
    let rising = 0;
    for (let i = 1; i < recent.length; i++) {
      if (recent[i] >= recent[i - 1]) rising++;
    }
    return rising >= (recent.length - 1) * 0.5;
  }

  /* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
     kalshibot trend helpers (brandononchain/kalshibot port) —
     available for custom generateSignals() logic
     ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

  /** Rate of Change over the last `windowSamples` snapshots, in %
   *  (his bot/trend.js ROC: (current − past) / past × 100). */
  protected computeROC(prices: number[], windowSamples = 15): number {
    if (prices.length < 2) return 0;
    const past = prices[Math.max(0, prices.length - 1 - windowSamples)];
    if (!(past > 0)) return 0;
    return ((prices[prices.length - 1] - past) / past) * 100;
  }

  /** Trend strength from the normalized EMA spread (his formula:
   *  |fast − slow| / slow, where a 0.5% spread = full strength 1.0).
   *  Returns 0 until both EMAs exist. */
  protected computeTrendStrength(
    prices: number[],
    fastPeriod = 5,
    slowPeriod = 15,
    fullStrengthSpread = 0.005,
  ): number {
    const fast = this.computeEMA(prices, fastPeriod);
    const slow = this.computeEMA(prices, slowPeriod);
    if (fast.length === 0 || slow.length === 0) return 0;
    const f = fast[fast.length - 1];
    const s = slow[slow.length - 1];
    if (!(s > 0)) return 0;
    const spread = Math.abs(f - s) / s;
    return Math.min(spread / fullStrengthSpread, 1.0);
  }
}
