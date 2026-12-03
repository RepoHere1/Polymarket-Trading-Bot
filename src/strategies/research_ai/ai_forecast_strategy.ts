import { BaseStrategy } from '../strategy_interface';
import { Signal, MarketData, OrderRequest } from '../../types';
import { getBrain } from '../../brain/ai_brain';
import {
  normalCDF,
  kellyBankrollFraction,
  logReturnStdDev,
  marketFeePerShare,
} from '../../quant/kalshibot_formulas';

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   AI Forecast Strategy – Enhanced Multi-Factor Ensemble
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

   A quantitative ensemble strategy that combines multiple independent
   factors, weights them by current market regime, and only fires
   when multiple factors agree.

   Factors:
   1. Momentum – price trend direction & strength (EMA crossover)
   2. Mean-Reversion – deviation from rolling VWAP (z-score)
   3. Volume-Price Divergence – volume surge with stagnant price
   4. Volatility Regime – adapts thresholds based on realized vol
   5. Sentiment Proxy – price change velocity (acceleration)
   6. Liquidity Quality – bid-ask dynamics and depth
    7. GBM Trend Significance – Φ(cumReturn/(σ·√n)) probability the
       observed drift is statistically real (brandononchain/kalshibot)

   Regime detection:
   • TRENDING: momentum and mean-reversion agree on direction
   • RANGING: low momentum, price oscillates around mean
   • VOLATILE: high realized vol, widen thresholds

    Risk management (OWNER EXIT LAW 2026-11-14):
    * NO take-profit, NO stop-loss, NO trailing stop, NO time exit
    * Only signal exit: the market regime flipped while flat - winners
      ride to resolution ($1.00 / $0.00 redemption)
     * Exact fee-adjusted half-Kelly sizing (kalshibot port) capped at 3%
     * Factor agreement gate: minimum 3 of 7 factors must agree
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

const MIN_VOLUME = 1_500;
const MIN_LIQUIDITY = 300;
const MIN_HISTORY = 10;
const MAX_HISTORY = 60;
const PRICE_FLOOR = 0.06;
const PRICE_CEILING = 0.94;
const MAX_POSITIONS = 10;
const MAX_CONFIDENCE = 0.90;
/* How far the brain's P(YES) must sit from 0.5, in the direction of the trade,
   before the ensemble's signal is allowed through. A coin-flip verdict is a veto,
   not an endorsement. */
const BRAIN_MIN_EDGE = 0.02;

type Regime = 'trending' | 'ranging' | 'volatile';

interface FactorResult {
  direction: 'YES' | 'NO' | 'NEUTRAL';
  strength: number; // 0-1
  name: string;
}

interface ManagedPosition {
  marketId: string;
  outcome: 'YES' | 'NO';
  side: 'BUY' | 'SELL';
  entryPrice: number;
  size: number;
  regime: Regime;
}

export class AiForecastStrategy extends BaseStrategy {
  readonly name = 'ai_forecast';
  protected override cooldownMs = 150_000; // 2.5 min

  private priceHistory = new Map<string, number[]>();
  private volumeHistory = new Map<string, number[]>();
  private positions: ManagedPosition[] = [];
  /** Throttle for the at-cap brain sweep (see hydrateBrain). */
  private lastBrainSweepAt = 0;

  /* ── Market update ──────────────────────────────────────────── */
  override onMarketUpdate(data: MarketData): void {
    super.onMarketUpdate(data);

    const prices = this.priceHistory.get(data.marketId) ?? [];
    prices.push(data.midPrice);
    if (prices.length > MAX_HISTORY) prices.shift();
    this.priceHistory.set(data.marketId, prices);

    const vols = this.volumeHistory.get(data.marketId) ?? [];
    vols.push(data.volume24h);
    if (vols.length > MAX_HISTORY) vols.shift();
    this.volumeHistory.set(data.marketId, vols);
  }

  /* ── Signal generation ──────────────────────────────────────── */
  /**
   * Keep the brain's standing view warm while this lane is at its position cap.
   *
   * The brain costs real money per call, so this is throttled three ways: at most
   * one sweep per 10s, at most 5 markets per sweep (most liquid first), and the
   * brain itself caches each market for its TTL and spaces every call. In steady
   * state that is a handful of calls per ten minutes, not a flood — but the brain
   * is always working, which is the point of having one.
   */
  private hydrateBrain(): void {
    const brain = getBrain();
    if (!brain || !brain.enabled) return;
    const now = Date.now();
    if (now - this.lastBrainSweepAt < 10_000) return;
    this.lastBrainSweepAt = now;

    const candidates: Array<{ market: MarketData; prices: number[] }> = [];
    for (const [marketId, market] of this.markets) {
      const prices = this.priceHistory.get(marketId) ?? [];
      if (prices.length < MIN_HISTORY) continue;
      candidates.push({ market, prices });
    }
    candidates.sort((a, b) => (b.market.liquidity ?? 0) - (a.market.liquidity ?? 0));

    for (const c of candidates.slice(0, 5)) {
      brain.watch({
        marketId: c.market.marketId,
        question: c.market.question,
        yesPrice: Number(c.market.outcomePrices[0] ?? c.market.midPrice ?? 0.5),
        history: c.prices.slice(-30),
        liquidityUsd: c.market.liquidity,
        volumeUsd: c.market.volume24h,
        endDate: c.market.endDate,
      });
    }
  }

  generateSignals(): Signal[] {
    const signals: Signal[] = [];
    /* At the position cap this lane cannot open anything — but the brain must
       not go dark, or a freed slot starts from a cold cache. Keep a standing
       view of the most liquid markets this lane is watching (throttled). */
    if (this.positions.length >= MAX_POSITIONS) {
      this.hydrateBrain();
      return signals;
    }

    for (const [marketId, market] of this.markets) {
      if (!this.passesFilters(market)) continue;

      const prices = this.priceHistory.get(marketId) ?? [];
      const volumes = this.volumeHistory.get(marketId) ?? [];
      if (prices.length < MIN_HISTORY) continue;

      // Detect regime
      const regime = this.detectRegime(prices);

      // Run all factors
      const factors = this.runFactors(marketId, market, prices, volumes, regime);

      // Count agreeing factors
      const yesFactors = factors.filter((f) => f.direction === 'YES');
      const noFactors = factors.filter((f) => f.direction === 'NO');

      const yesStrength = yesFactors.reduce((s, f) => s + f.strength, 0);
      const noStrength = noFactors.reduce((s, f) => s + f.strength, 0);

      // Factor agreement gate: need at least 3 factors agreeing
      const minFactorCount = regime === 'volatile' ? 4 : 3;

      let outcome: 'YES' | 'NO';
      let factorCount: number;
      let totalStrength: number;

      if (yesFactors.length >= minFactorCount && yesStrength > noStrength * 1.3) {
        outcome = 'YES';
        factorCount = yesFactors.length;
        totalStrength = yesStrength;
      } else if (noFactors.length >= minFactorCount && noStrength > yesStrength * 1.3) {
        outcome = 'NO';
        factorCount = noFactors.length;
        totalStrength = noStrength;
      } else {
        continue; // No clear consensus
      }

      // Edge: weighted average factor strength, scaled by agreement ratio
      const agreementRatio = factorCount / factors.length;
      const avgStrength = totalStrength / factorCount;
      const edge = Math.min(0.06, avgStrength * agreementRatio * 0.1);

      // Confidence based on factor count, agreement, and regime
      const regimeBonus = regime === 'trending' ? 0.1 : regime === 'ranging' ? 0.05 : -0.05;
      const confidence = Math.min(
        MAX_CONFIDENCE,
        0.3 + agreementRatio * 0.3 + avgStrength * 0.2 + regimeBonus,
      );

      /* ── THE BRAIN DECIDES ────────────────────────────────────────────────
         The factor ensemble SCREENS (it decides which markets are worth a look);
         the single model has the final say on direction. This stays synchronous
         and cheap: watch() only queues, verdict() reads a cache. The HTTP call
         happens on the brain's own loop, never inside this tick.

         No verdict yet -> ask and DO NOT TRADE this market on this tick. An
         absent opinion is not permission. A verdict that disagrees -> the signal
         is dropped: the brain outranks the factors by design. */
      let finalConfidence = confidence;
      const brain = getBrain();
      if (brain && brain.enabled) {
        brain.watch({
          marketId,
          question: market.question,
          yesPrice: Number(market.outcomePrices[0] ?? market.midPrice ?? 0.5),
          history: prices.slice(-30),
          liquidityUsd: market.liquidity,
          volumeUsd: market.volume24h,
          endDate: market.endDate,
        });
        const verdict = brain.verdict(marketId);
        if (!verdict) continue;
        const agrees = outcome === 'YES'
          ? verdict.probability > 0.5 + BRAIN_MIN_EDGE
          : verdict.probability < 0.5 - BRAIN_MIN_EDGE;
        if (!agrees) continue;
        // The brain's own confidence scales the signal, it never inflates it.
        finalConfidence = Math.min(MAX_CONFIDENCE, confidence * (0.5 + 0.5 * verdict.confidence));
      }

      signals.push({
        marketId,
        outcome,
        side: 'BUY',
        confidence: finalConfidence,
        edge,
      });
    }

    signals.sort((a, b) => b.confidence * b.edge - a.confidence * a.edge);
    return signals.slice(0, MAX_POSITIONS - this.positions.length);
  }

  /* ── Factor 1: Momentum (EMA crossover) ─────────────────────── */
  private factorMomentum(prices: number[]): FactorResult {
    const emaShort = this.ema(prices, 5);
    const emaLong = this.ema(prices, 15);

    if (emaShort.length < 2 || emaLong.length < 2) {
      return { direction: 'NEUTRAL', strength: 0, name: 'momentum' };
    }

    const currentDiff = emaShort[emaShort.length - 1] - emaLong[emaLong.length - 1];
    const prevDiff = emaShort[emaShort.length - 2] - emaLong[emaLong.length - 2];

    // Strength: how much the crossover is widening
    const strength = Math.min(1, Math.abs(currentDiff) * 30);

    if (currentDiff > 0.001 && currentDiff > prevDiff) {
      return { direction: 'YES', strength, name: 'momentum' };
    } else if (currentDiff < -0.001 && currentDiff < prevDiff) {
      return { direction: 'NO', strength, name: 'momentum' };
    }
    return { direction: 'NEUTRAL', strength: 0, name: 'momentum' };
  }

  /* ── Factor 2: Mean-Reversion (z-score from rolling mean) ──── */
  private factorMeanReversion(prices: number[]): FactorResult {
    const lookback = Math.min(prices.length, 30);
    const recent = prices.slice(-lookback);
    const mean = recent.reduce((a, b) => a + b, 0) / recent.length;
    const variance = recent.reduce((s, p) => s + (p - mean) ** 2, 0) / recent.length;
    const stdDev = Math.sqrt(variance);

    if (stdDev < 0.002) {
      return { direction: 'NEUTRAL', strength: 0, name: 'mean_reversion' };
    }

    const current = prices[prices.length - 1];
    const zScore = (current - mean) / stdDev;

    // Mean reversion triggers at |z| > 1.5
    const strength = Math.min(1, Math.max(0, (Math.abs(zScore) - 1) / 2));

    if (zScore > 1.5) {
      // Price is above mean → expect reversion down → NO
      return { direction: 'NO', strength, name: 'mean_reversion' };
    } else if (zScore < -1.5) {
      // Price is below mean → expect reversion up → YES
      return { direction: 'YES', strength, name: 'mean_reversion' };
    }
    return { direction: 'NEUTRAL', strength: 0, name: 'mean_reversion' };
  }

  /* ── Factor 3: Volume-Price Divergence ──────────────────────── */
  private factorVolumePriceDivergence(
    prices: number[],
    volumes: number[],
  ): FactorResult {
    if (prices.length < 5 || volumes.length < 5) {
      return { direction: 'NEUTRAL', strength: 0, name: 'vol_price_div' };
    }

    const recentPrices = prices.slice(-5);
    const recentVols = volumes.slice(-5);

    const priceChange = recentPrices[recentPrices.length - 1] - recentPrices[0];
    const priceChangeAbs = Math.abs(priceChange);

    const volStart = recentVols[0];
    const volEnd = recentVols[recentVols.length - 1];
    const volChange = volStart > 0 ? (volEnd - volStart) / volStart : 0;

    // Volume surging (>15%) but price barely moving (<0.5%)
    if (volChange > 0.15 && priceChangeAbs < 0.005) {
      // Divergence detected – price will likely move in the direction
      // indicated by the volume. Use last price direction as hint.
      const lastMove = prices[prices.length - 1] - prices[prices.length - 2];
      const strength = Math.min(1, volChange * 2);
      if (lastMove > 0) {
        return { direction: 'YES', strength, name: 'vol_price_div' };
      } else if (lastMove < 0) {
        return { direction: 'NO', strength, name: 'vol_price_div' };
      }
    }

    // Volume declining with strong price move → exhaustion, expect reversal
    if (volChange < -0.1 && priceChangeAbs > 0.01) {
      const strength = Math.min(1, priceChangeAbs * 20);
      if (priceChange > 0) {
        return { direction: 'NO', strength: strength * 0.7, name: 'vol_price_div' };
      } else {
        return { direction: 'YES', strength: strength * 0.7, name: 'vol_price_div' };
      }
    }

    return { direction: 'NEUTRAL', strength: 0, name: 'vol_price_div' };
  }

  /* ── Factor 4: Volatility regime filter ─────────────────────── */
  private factorVolatility(prices: number[], regime: Regime): FactorResult {
    // In volatile regimes, use mean-reversion bias (price likely to snap back)
    if (regime === 'volatile') {
      const recent = prices.slice(-5);
      const avg = recent.reduce((a, b) => a + b, 0) / recent.length;
      const current = prices[prices.length - 1];
      const dev = current - avg;

      if (Math.abs(dev) > 0.01) {
        const strength = Math.min(1, Math.abs(dev) * 20);
        return {
          direction: dev > 0 ? 'NO' : 'YES',
          strength: strength * 0.6, // lower weight in volatile markets
          name: 'volatility',
        };
      }
    }

    // In trending regimes, momentum is confirmed
    if (regime === 'trending') {
      const trend = prices[prices.length - 1] - prices[Math.max(0, prices.length - 10)];
      if (Math.abs(trend) > 0.005) {
        return {
          direction: trend > 0 ? 'YES' : 'NO',
          strength: Math.min(1, Math.abs(trend) * 20) * 0.5,
          name: 'volatility',
        };
      }
    }

    return { direction: 'NEUTRAL', strength: 0, name: 'volatility' };
  }

  /* ── Factor 5: Price Acceleration (sentiment proxy) ─────────── */
  private factorAcceleration(prices: number[]): FactorResult {
    if (prices.length < 6) {
      return { direction: 'NEUTRAL', strength: 0, name: 'acceleration' };
    }

    // First derivative: velocity
    const v1 = prices[prices.length - 1] - prices[prices.length - 3];
    const v2 = prices[prices.length - 3] - prices[prices.length - 5];

    // Second derivative: acceleration
    const acceleration = v1 - v2;
    const absAccel = Math.abs(acceleration);

    if (absAccel < 0.002) {
      return { direction: 'NEUTRAL', strength: 0, name: 'acceleration' };
    }

    const strength = Math.min(1, absAccel * 50);
    return {
      direction: acceleration > 0 ? 'YES' : 'NO',
      strength,
      name: 'acceleration',
    };
  }

  /* ── Factor 6: Liquidity Quality ────────────────────────────── */
  private factorLiquidity(market: MarketData): FactorResult {
    // Asymmetric spread: if bid is closer to mid than ask, buying pressure
    const bidDist = market.midPrice - market.bid;
    const askDist = market.ask - market.midPrice;

    if (bidDist === 0 || askDist === 0) {
      return { direction: 'NEUTRAL', strength: 0, name: 'liquidity' };
    }

    const ratio = bidDist / askDist;
    // ratio < 1 → bid is closer → buying pressure → YES
    // ratio > 1 → ask is closer → selling pressure → NO

    if (ratio < 0.7) {
      return { direction: 'YES', strength: Math.min(1, (1 - ratio) * 2), name: 'liquidity' };
    } else if (ratio > 1.4) {
      return { direction: 'NO', strength: Math.min(1, (ratio - 1) * 2), name: 'liquidity' };
    }

    return { direction: 'NEUTRAL', strength: 0, name: 'liquidity' };
  }

  /* ── Factor 7: GBM trend significance (kalshibot port) ──────── */
  /* brandononchain's GBM implied-probability shape applied to this
     market's OWN realized price series: the probability the cumulative
     drift is statistically real is Φ(z) with
     z = cumReturn / (σ·√(n−1)), σ = log-return stdev of the series.
     Real history only — flat/short series return NEUTRAL. */
  protected gbmTrendFactor(prices: number[]): FactorResult {
    if (prices.length < MIN_HISTORY) {
      return { direction: 'NEUTRAL', strength: 0, name: 'gbm_trend' };
    }
    const sigma = logReturnStdDev(prices);
    if (sigma <= 0) {
      return { direction: 'NEUTRAL', strength: 0, name: 'gbm_trend' };
    }
    const cumReturn = (prices[prices.length - 1] - prices[0]) / Math.max(prices[0], 0.01);
    const z = cumReturn / (sigma * Math.sqrt(prices.length - 1));
    const prob = normalCDF(z);
    const strength = Math.min(1, Math.abs(prob - 0.5) * 2);
    if (strength < 0.1) {
      return { direction: 'NEUTRAL', strength: 0, name: 'gbm_trend' };
    }
    return {
      direction: cumReturn > 0 ? 'YES' : 'NO',
      strength,
      name: 'gbm_trend',
    };
  }

  /* ── Run all factors ────────────────────────────────────────── */
  private runFactors(
    _marketId: string,
    market: MarketData,
    prices: number[],
    volumes: number[],
    regime: Regime,
  ): FactorResult[] {
    return [
      this.factorMomentum(prices),
      this.factorMeanReversion(prices),
      this.factorVolumePriceDivergence(prices, volumes),
      this.factorVolatility(prices, regime),
      this.factorAcceleration(prices),
      this.factorLiquidity(market),
      this.gbmTrendFactor(prices),
    ];
  }

  /* ── Regime detection ───────────────────────────────────────── */
  private detectRegime(prices: number[]): Regime {
    if (prices.length < 10) return 'ranging';

    // Realized volatility (standard deviation of returns)
    const returns: number[] = [];
    for (let i = 1; i < prices.length; i++) {
      returns.push((prices[i] - prices[i - 1]) / Math.max(prices[i - 1], 0.01));
    }
    const avgReturn = returns.reduce((a, b) => a + b, 0) / returns.length;
    const variance = returns.reduce((s, r) => s + (r - avgReturn) ** 2, 0) / returns.length;
    const vol = Math.sqrt(variance);

    // Directional bias: cumulative return over lookback
    const cumReturn = (prices[prices.length - 1] - prices[0]) / Math.max(prices[0], 0.01);
    const absReturn = Math.abs(cumReturn);

    if (vol > 0.015) return 'volatile';
    if (absReturn > 0.02 && vol < 0.01) return 'trending';
    return 'ranging';
  }

  /* ── Sizing: half-Kelly capped at 3% ────────────────────────── */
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
        const prices = this.priceHistory.get(signal.marketId) ?? [];
        const regime = this.detectRegime(prices);

        /* Exact fee-adjusted half-Kelly (brandononchain/kalshibot port):
           fullKelly = q − (1−q)·risk/winProfit on the executable price,
           fee from the market's real Gamma schedule. Replaces the old
           (winProb·2−1)/2 approximation. */
        const winProb = Math.max(0.01, Math.min(0.99, 0.5 + signal.edge));
        const execPrice = signal.side === 'BUY'
          ? Math.min(0.5 + signal.edge, market?.bid ?? 0.5)
          : Math.max(0.5 - signal.edge, market?.ask ?? 0.5);
        const safeExec = Number(Math.max(0.01, Math.min(0.99, execPrice)).toFixed(4));
        const kellyFrac = kellyBankrollFraction(
          winProb,
          safeExec,
          market ? marketFeePerShare(market, safeExec) : 0,
          0.5,
        );

        // Regime adjustment
        const regimeMult = regime === 'trending' ? 1.0 : regime === 'ranging' ? 0.7 : 0.5;

        const maxFromCapital = capital * Math.min(kellyFrac * regimeMult, 0.03);
        const maxFromLiquidity = liquidity * 0.003;
        const size = Math.max(1, Math.floor(Math.min(maxFromCapital, maxFromLiquidity, 40)));

        return {
          walletId,
          marketId: signal.marketId,
          outcome: signal.outcome,
          side: signal.side,
          price: safeExec,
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
    const prices = this.priceHistory.get(order.marketId) ?? [];
    const regime = this.detectRegime(prices);

    this.positions.push({
      marketId: order.marketId,
      outcome: order.outcome,
      side: order.side,
      entryPrice: order.price,
      size: order.size,
      regime,
    });
  }

  /** Legacy — position tracking now handled by notifyFill */
  override submitOrders(_orders: OrderRequest[]): void {
    return;
  }

  /* -- Manage positions (OWNER EXIT LAW 2026-11-14) ------------------
     NO take-profit, NO stop-loss, NO trailing stop, NO time exit.
     The ensemble's premise is the entry REGIME; when the regime flips
     while the position is roughly flat we take the signal exit (priced
     to cross the book). Everything else - winners included - rides to
     resolution, where the engine's settlement sweep redeems. */
  override managePositions(): void {
    const toRemove: number[] = [];

    for (let i = 0; i < this.positions.length; i++) {
      const pos = this.positions[i];
      const market = this.markets.get(pos.marketId);
      if (!market) continue;

      const currentPrice = pos.outcome === 'YES'
        ? market.outcomePrices[0]
        : market.outcomePrices[1];

      const edgeBps = pos.side === 'BUY'
        ? (currentPrice - pos.entryPrice) * 10_000
        : (pos.entryPrice - currentPrice) * 10_000;

      // -- The ONLY exit: regime flipped AND position not meaningfully in
      //    profit (winners ride). Never a price-level or time trigger. --
      let exitReason: string | undefined;
      const prices = this.priceHistory.get(pos.marketId) ?? [];
      const currentRegime = this.detectRegime(prices);
      if (currentRegime !== pos.regime && edgeBps < 20) {
        exitReason = 'REGIME_CHANGE (' + pos.regime + ' -> ' + currentRegime + ')';
      }

      if (exitReason) {
        // Honest taker exit - cross the real book, never a mark price.
        // No crossing price on the book -> no honest exit -> hold and retry.
        const exitSide: 'BUY' | 'SELL' = pos.side === 'BUY' ? 'SELL' : 'BUY';
        const bid = pos.outcome === 'YES' ? market.bid : 1 - market.ask;
        const ask = pos.outcome === 'YES' ? market.ask : 1 - market.bid;
        const exitPrice = exitSide === 'SELL' ? bid : ask;
        if (!(exitPrice > 0)) continue;

        toRemove.push(i);
        this.pendingExits.push({
          walletId: this.context?.wallet.walletId ?? 'unknown',
          marketId: pos.marketId,
          outcome: pos.outcome,
          side: exitSide,
          price: Number(exitPrice.toFixed(4)),
          size: pos.size,
          strategy: this.name,
        });
      }
    }

    for (let i = toRemove.length - 1; i >= 0; i--) {
      this.positions.splice(toRemove[i], 1);
    }
  }

  /** Resolution cleanup: the engine redeemed this market - drop tracking. */
  override onMarketResolved(marketId: string): void {
    this.positions = this.positions.filter((p) => p.marketId !== marketId);
  }

  /* ── Helpers ────────────────────────────────────────────────── */

  private ema(prices: number[], period: number): number[] {
    if (prices.length < period) return [];
    const k = 2 / (period + 1);
    const result: number[] = [];

    // Seed with SMA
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

  private passesFilters(market: MarketData): boolean {
    if (market.volume24h < MIN_VOLUME) return false;
    if (market.liquidity < MIN_LIQUIDITY) return false;
    const yesPrice = market.outcomePrices[0] ?? 0.5;
    if (yesPrice < PRICE_FLOOR || yesPrice > PRICE_CEILING) return false;
    return true;
  }
}
