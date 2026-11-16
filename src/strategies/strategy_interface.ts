import { MarketData, OrderOutcome, OrderRequest, Signal, WalletState } from '../types';
import {
  PROB_CEILING,
  PROB_FLOOR,
  kellyShareCount,
} from '../quant/kalshibot_formulas';

export interface StrategyContext {
  wallet: WalletState;
  config: Record<string, unknown>;
}

export interface StrategyInterface {
  readonly name: string;
  initialize(context: StrategyContext): Promise<void> | void;
  onMarketUpdate(data: MarketData): Promise<void> | void;
  onTimer(): Promise<void> | void;
  generateSignals(): Promise<Signal[]> | Signal[];
  sizePositions(signals: Signal[]): Promise<OrderRequest[]> | OrderRequest[];
  submitOrders(orders: OrderRequest[]): Promise<void> | void;
  notifyFill(order: OrderRequest): void;
  managePositions(): Promise<void> | void;
  drainExitOrders(): OrderRequest[];
  shutdown(): Promise<void> | void;
  /**
   * OPERATOR LAW HOOK: called by the engine ONLY when the human operator
   * presses START/RESUME on this wallet's lane in the dashboard.
   * Implementations MUST clear software self-stops (drawdown pauses, loss
   * cooldowns) — the operator's START outranks them. No automated path may
   * ever call this.
   */
  onOperatorResume?(): void;
  /**
   * Resolution hook: the engine calls this when a market this wallet held
   * shares in has RESOLVED and the PAPER wallet redeemed the shares
   * (winner $1.00 / loser $0.00). Strategies use it to clear internal
   * position tracking and book the result. HOLD-TO-RESOLUTION is the
   * owner's exit law (2026-11-14): winners are realized HERE, not sold
   * early.
   */
  onMarketResolved?(marketId: string, winningOutcome: OrderOutcome): void;
}

export abstract class BaseStrategy implements StrategyInterface {
  abstract readonly name: string;
  protected context?: StrategyContext;

  /** Live market cache populated by onMarketUpdate() */
  protected markets = new Map<string, MarketData>();

  /**
   * Exit orders queued by managePositions() — the engine drains and
   * routes these through the wallet after each tick.
   */
  protected pendingExits: OrderRequest[] = [];

  /**
   * Per-market cooldown: prevents trading the same market more than once
   * within a cooldown window (default 60 seconds).
   */
  protected tradeCooldowns = new Map<string, number>();
  protected cooldownMs = 60_000;

  initialize(context: StrategyContext): void {
    this.context = context;
  }

  onMarketUpdate(data: MarketData): void {
    this.markets.set(data.marketId, data);
  }

  onTimer(): void {
    return;
  }

  /**
   * OPERATOR LAW HOOK: no-op default. The engine calls this ONLY when the
   * human operator presses START/RESUME on this lane. Override to clear
   * software self-stops (drawdown pauses, cooldowns) — the operator's
   * START outranks them.
   */
  onOperatorResume(): void {
    return;
  }

  /** Resolution hook: no-op default. See StrategyInterface.onMarketResolved. */
  onMarketResolved(_marketId: string, _winningOutcome: OrderOutcome): void {
    return;
  }

  abstract generateSignals(): Signal[];

  /** Filter signals through cooldown, then size them */
  sizePositions(signals: Signal[]): OrderRequest[] {
    const now = Date.now();
    const walletId = this.context?.wallet.walletId ?? 'unknown';

    // Filter out signals for markets still in cooldown
    const filtered = signals.filter((s) => {
      const key = `${s.marketId}:${s.outcome}:${s.side}`;
      const lastTrade = this.tradeCooldowns.get(key) ?? 0;
      return now - lastTrade > this.cooldownMs;
    });

    return filtered.map((signal) => {
      // Record cooldown
      const key = `${signal.marketId}:${signal.outcome}:${signal.side}`;
      this.tradeCooldowns.set(key, now);

      // Use actual market price when available, fall back to 0.5 + edge
      const market = this.markets.get(signal.marketId);
      let price: number;
      if (market) {
        price = signal.outcome === 'YES'
          ? market.outcomePrices[0]
          : (market.outcomePrices[1] ?? 1 - market.outcomePrices[0]);
      } else {
        price = Number((0.5 + signal.edge).toFixed(4));
      }
      price = Number(Math.max(0.01, Math.min(0.99, price)).toFixed(4));

      /* Default sizing (2026-11-16): exact fee-adjusted QUARTER-Kelly
         from the kalshibot formula port (brandononchain/kalshibot) —
         fullKelly = q − (1−q)·risk/winProfit on the executable price,
         ×0.25 fraction, clamped by 5% of allocated capital and 0.5% of
         real book liquidity. Replaces the old floor(10·confidence)
         heuristic that ignored price, odds, fees and capital.
         Strategies overriding sizePositions (all of them today) are
         unaffected; SpreadStrategy inherits this via super() before its
         inventory-skew adjustment. */
      const wallet = this.context?.wallet;
      const winProb = Math.max(PROB_FLOOR, Math.min(PROB_CEILING, 0.5 + signal.edge));
      const bankroll = wallet?.availableBalance ?? 0;
      const capital = wallet?.capitalAllocated ?? bankroll;
      const kellyShares = bankroll > 0
        ? kellyShareCount(
            winProb,
            price,
            bankroll,
            Math.min(capital * 0.05, bankroll),
            market?.feeRate ?? 0,
            1,
            0.25,
          )
        : 0;
      const liquidityCap =
        market && market.liquidity > 0
          ? Math.floor((market.liquidity * 0.005) / Math.max(price, 0.01))
          : kellyShares;
      const size = Math.max(1, Math.min(kellyShares, liquidityCap));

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

  submitOrders(_orders: OrderRequest[]): void {
    return;
  }

  /**
   * Called by the engine after a successful fill.
   * Override in subclasses to track positions.
   */
  notifyFill(_order: OrderRequest): void {
    return;
  }

  managePositions(): void {
    return;
  }

  /** Return and clear any exit orders queued during managePositions() */
  drainExitOrders(): OrderRequest[] {
    const exits = this.pendingExits;
    this.pendingExits = [];
    return exits;
  }

  shutdown(): void {
    return;
  }
}
