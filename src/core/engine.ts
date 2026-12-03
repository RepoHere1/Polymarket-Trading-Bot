import { Scheduler } from './scheduler';
import { OrderbookStream } from '../data/orderbook_stream';
import { ClobFetcher, OrderBook } from '../data/clob_fetcher';
import { WalletManager } from '../wallets/wallet_manager';
import { OrderRouter } from '../execution/order_router';
import { StrategyInterface } from '../strategies/strategy_interface';
import { STRATEGY_REGISTRY } from '../strategies/registry';
import { AppConfig, MarketData, OrderOutcome, OrderRequest } from '../types';
import { logger } from '../reporting/logs';
import { consoleLog } from '../reporting/console_log';
import { matchAgainstBook } from '../paper_trading/book_matcher';
import { PaperWallet, restingQuoteCrossed } from '../wallets/paper_wallet';
import { getBrain } from '../brain/ai_brain';

interface StrategyRunner {
  strategy: StrategyInterface;
  walletId: string;
  config: Record<string, unknown>;
}

/* ── Depth visibility (owner ask 2026-11-17: "make depth visible, get better
      eyes") — a drop at the depth gate must carry the REAL book it was judged
      against plus a precise reason. Snapshot is log-only: never used for
      pricing, sizing, or fills. ── */

interface DepthLevel {
  price: number;
  size: number;
}

/** Compact snapshot of the live CLOB book as the depth check saw it. */
interface DepthBookView {
  bestBid: DepthLevel | null;
  bestAsk: DepthLevel | null;
  bidLevels: number;
  askLevels: number;
  /** Best level on the side this order must cross (ask for BUY, bid for SELL). */
  touch: DepthLevel | null;
  /** Cumulative size across every level on the crossing side. */
  crossingDepth: number;
  /** First three levels of the crossing side, best first. */
  topLevels: DepthLevel[];
}

function roundLevel(level: DepthLevel): DepthLevel {
  return { price: Number(level.price.toFixed(4)), size: Number(level.size.toFixed(2)) };
}

function summarizeDepthBook(book: OrderBook, side: 'BUY' | 'SELL'): DepthBookView {
  const crossing = side === 'BUY' ? book.asks : book.bids;
  return {
    bestBid: book.bids[0] ? roundLevel(book.bids[0]) : null,
    bestAsk: book.asks[0] ? roundLevel(book.asks[0]) : null,
    bidLevels: book.bids.length,
    askLevels: book.asks.length,
    touch: crossing[0] ? roundLevel(crossing[0]) : null,
    crossingDepth: Number(crossing.reduce((sum, l) => sum + l.size, 0).toFixed(2)),
    topLevels: crossing.slice(0, 3).map(roundLevel),
  };
}

/**
 * Explains exactly WHY a taker walk of the live book found nothing. A
 * maker-style quote that simply does not cross is the common case
 * (market_making quotes inside the spread on purpose) — the reason must say
 * so with real numbers instead of a generic shrug.
 */
function noVisibleDepthReason(order: { side: 'BUY' | 'SELL'; price: number }, book: OrderBook): string {
  if (order.side === 'BUY') {
    if (book.asks.length === 0) {
      return 'no visible depth at limit — book has no asks (one-sided/empty book)';
    }
    const best = book.asks[0];
    if (best.price > order.price) {
      const gap = best.price - order.price;
      return `no visible depth at limit — best ask ${best.price.toFixed(4)} (size ${best.size.toFixed(2)}) sits +${gap.toFixed(4)} above the BUY limit — non-marketable (maker-style quote)`;
    }
    const crossable = book.asks.filter((a) => a.price <= order.price);
    return `no visible depth at limit — ${crossable.length} ask level(s) at/below the limit carry zero size`;
  }
  if (book.bids.length === 0) {
    return 'no visible depth at limit — book has no bids (one-sided/empty book)';
  }
  const best = book.bids[0];
  if (best.price < order.price) {
    const gap = order.price - best.price;
    return `no visible depth at limit — best bid ${best.price.toFixed(4)} (size ${best.size.toFixed(2)}) sits -${gap.toFixed(4)} below the SELL limit — non-marketable (maker-style quote)`;
  }
  const crossable = book.bids.filter((b) => b.price >= order.price);
  return `no visible depth at limit — ${crossable.length} bid level(s) at/above the limit carry zero size`;
}

export class Engine {
  private readonly scheduler = new Scheduler();
  private readonly stream: OrderbookStream;
  private readonly clobFetcher: ClobFetcher;
  private readonly runners: StrategyRunner[] = [];
  private readonly pausedWallets = new Set<string>();

  constructor(
    private readonly config: AppConfig,
    private readonly walletManager: WalletManager,
    private readonly orderRouter: OrderRouter,
    /** Optional override so tests can inject a stubbed book source */
    clobFetcher?: ClobFetcher,
  ) {
    // Pass Gamma API URL from config to the OrderbookStream
    this.stream = new OrderbookStream(config.polymarket.gammaApi);
    this.clobFetcher = clobFetcher ?? new ClobFetcher(config.polymarket.clobApi);
    this.walletManager.setPaperDependencies(this.stream, this.clobFetcher);
  }

  /**
   * Step B: size orders against real executable depth. A marketable limit
   * order is only as good as the book behind it. We walk the live CLOB book
   * exactly the way the PAPER matcher will: if nothing crosses the limit,
   * the order is dropped up front; if only part of the size is visible,
   * that is flagged and the wallet fills whatever is really there.
   */
  private async checkDepth(order: OrderRequest): Promise<{ filledSize: number; reason?: string; book?: DepthBookView }> {
    /* Whale-copy markets can live outside the broadcast snapshot — backfill
       REAL gamma metadata on demand instead of dropping the order. Fills are
       still matched against the live CLOB book; this is metadata only. */
    const market = this.stream.getMarket(order.marketId)
      ?? (await this.stream.ensureMarket(order.marketId));
    if (!market) {
      return { filledSize: 0, reason: 'market not in live cache or gamma' };
    }
    const tokenId = order.outcome === 'YES' ? market.clobTokenIds[0] : market.clobTokenIds[1];
    if (!tokenId) {
      return { filledSize: 0, reason: `no CLOB token for ${order.outcome}` };
    }
    const book = await this.clobFetcher.fetchOrderBook(tokenId);
    if (!book) {
      return { filledSize: 0, reason: 'order book unavailable' };
    }
    const match = matchAgainstBook(book, { side: order.side, limitPrice: order.price, size: order.size });
    return {
      filledSize: match.filledSize,
      reason: match.filledSize === 0 ? noVisibleDepthReason(order, book) : undefined,
      book: summarizeDepthBook(book, order.side),
    };
  }

  async initialize(): Promise<void> {
    for (const wallet of this.config.wallets) {
      const StrategyCtor = STRATEGY_REGISTRY[wallet.strategy];
      if (!StrategyCtor) {
        logger.warn({ strategy: wallet.strategy }, 'Unknown strategy; skipping');
        consoleLog.warn('ENGINE', `Unknown strategy "${wallet.strategy}" — skipping wallet ${wallet.id}`);
        continue;
      }
      const walletState = this.walletManager.getWallet(wallet.id)?.getState();
      if (!walletState) {
        continue;
      }
      const strategy = new StrategyCtor();
      strategy.initialize({
        wallet: walletState,
        config: this.config.strategyConfig[wallet.strategy] ?? {},
      });
      this.runners.push({
        strategy,
        walletId: wallet.id,
        config: this.config.strategyConfig[wallet.strategy] ?? {},
      });
      consoleLog.info('STRATEGY', `Initialized "${wallet.strategy}" for wallet ${wallet.id}`, {
        walletId: wallet.id,
        strategy: wallet.strategy,
        capital: walletState.capitalAllocated,
        mode: walletState.mode,
      });
    }

    this.stream.on('update', (data) => this.handleMarketUpdate(data));
  }

  start(): void {
    this.stream.start();
    this.scheduler.start(() => this.tick());
    logger.info({ wallets: this.runners.length }, 'Engine started with LIVE Polymarket data');
    consoleLog.success('ENGINE', `Engine started — ${this.runners.length} strategy runners active`, {
      runners: this.runners.length,
      strategies: [...new Set(this.runners.map((r) => r.strategy.name))],
    });
  }

  stop(): void {
    this.scheduler.stop();
    this.stream.stop();
    logger.info('Engine stopped');
    consoleLog.warn('ENGINE', 'Engine stopped');
  }

  /** Expose the stream so the dashboard can query live market data */
  getStream(): OrderbookStream {
    return this.stream;
  }

  /* ━━━━━━━━━━━━━━ Runtime runner management ━━━━━━━━━━━━━━ */

  /**
   * Add a strategy runner for a wallet that was created at runtime
   * (e.g. via the dashboard).  The runner immediately receives all
   * cached market data so the strategy has context for its first tick.
   */
  addRunner(walletId: string, strategyKey: string, strategyConfigOverride?: Record<string, unknown>): boolean {
    // Prevent duplicate runners for the same wallet
    if (this.runners.some((r) => r.walletId === walletId)) {
      logger.warn({ walletId }, 'Runner already exists for wallet');
      return false;
    }

    const StrategyCtor = STRATEGY_REGISTRY[strategyKey];
    if (!StrategyCtor) {
      logger.warn({ walletId, strategy: strategyKey }, 'Unknown strategy; cannot add runner');
      return false;
    }

    const walletState = this.walletManager.getWallet(walletId)?.getState();
    if (!walletState) {
      logger.warn({ walletId }, 'Wallet not found in WalletManager');
      return false;
    }

    const strategy = new StrategyCtor();
    /* Per-wallet config override (e.g. copy_trade whale addresses entered in
       the create form) merged OVER the strategy's global config.yaml block. */
    const cfg = strategyConfigOverride
      ? { ...(this.config.strategyConfig[strategyKey] ?? {}), ...strategyConfigOverride }
      : (this.config.strategyConfig[strategyKey] ?? {});
    strategy.initialize({ wallet: walletState, config: cfg });

    this.runners.push({ strategy, walletId, config: cfg });

    // Back-fill cached market data so the strategy can evaluate immediately
    for (const market of this.stream.getAllMarkets()) {
      strategy.onMarketUpdate(market);
    }

    logger.info(
      { walletId, strategy: strategyKey, cachedMarkets: this.stream.getAllMarkets().length },
      `Runtime runner added for wallet ${walletId} (${strategyKey})`,
    );
    consoleLog.success('WALLET', `Runtime runner added: ${walletId} → ${strategyKey}`, {
      walletId,
      strategy: strategyKey,
      cachedMarkets: this.stream.getAllMarkets().length,
    });
    return true;
  }

  /**
   * Remove the strategy runner for a wallet (e.g. on wallet deletion).
   */
  removeRunner(walletId: string): boolean {
    const idx = this.runners.findIndex((r) => r.walletId === walletId);
    if (idx === -1) return false;

    const runner = this.runners[idx];
    runner.strategy.shutdown();
    this.runners.splice(idx, 1);
    logger.info({ walletId }, `Runtime runner removed for wallet ${walletId}`);
    consoleLog.warn('WALLET', `Runner removed: ${walletId} (${runner.strategy.name})`, {
      walletId,
      strategy: runner.strategy.name,
      remainingRunners: this.runners.length,
    });
    return true;
  }

  /** Number of active strategy runners (for dashboard display). */
  getRunnerCount(): number {
    return this.runners.length;
  }

  /** IDs of wallets that currently have a strategy runner (running OR paused). */
  listRunnerWalletIds(): string[] {
    return this.runners.map((r) => r.walletId);
  }

  /** Get all strategy instances that match a given strategy name (for runtime config). */
  getStrategiesByName(strategyName: string): StrategyInterface[] {
    return this.runners
      .filter((r) => r.config === this.config.strategyConfig[strategyName] || r.strategy.name === strategyName)
      .map((r) => r.strategy);
  }

  /** Get the strategy instance running for one specific wallet (if any). */
  getRunnerStrategy(walletId: string): StrategyInterface | undefined {
    return this.runners.find((r) => r.walletId === walletId)?.strategy;
  }

  /* ━━━━━━━━━━━━━━ Pause / Resume ━━━━━━━━━━━━━━ */

  /**
   * Pause a wallet's strategy runner.  The runner stays in the list
   * (and still receives market updates to stay in-sync) but will not
   * generate signals, size positions, or place orders.
   *
   * OPERATOR LAW: only the operator's dashboard PAUSE button (or restoring
   * the operator's own persisted pause choice at boot) may call this.
   */
  pauseRunner(walletId: string): boolean {
    if (!this.runners.some((r) => r.walletId === walletId)) return false;
    this.pausedWallets.add(walletId);
    consoleLog.warn('ENGINE', `Runner paused: ${walletId}`, { walletId });
    return true;
  }

  /**
   * Resume a previously paused wallet runner.
   *
   * OPERATOR LAW: this runs ONLY from the operator's dashboard START button.
   * The operator's START outranks every software self-stop: the strategy's
   * internal auto-pauses (e.g. copy-trade drawdown breaker, per-whale loss
   * cooldowns) are cleared via onOperatorResume() so the lane actually
   * trades again. No automated path may call this.
   */
  resumeRunner(walletId: string): boolean {
    if (!this.pausedWallets.has(walletId)) return false;
    this.pausedWallets.delete(walletId);
    const runner = this.runners.find((r) => r.walletId === walletId);
    if (typeof runner?.strategy.onOperatorResume === 'function') {
      try {
        runner.strategy.onOperatorResume();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error({ walletId, err: msg }, 'onOperatorResume hook failed (lane still resumed)');
      }
    }
    consoleLog.success('ENGINE', `Runner resumed by OPERATOR: ${walletId} — software self-stops cleared`, { walletId });
    return true;
  }

  /** Check whether a specific wallet runner is paused. */
  isRunnerPaused(walletId: string): boolean {
    return this.pausedWallets.has(walletId);
  }

  /** Return the set of all currently paused wallet IDs. */
  getPausedWallets(): Set<string> {
    return new Set(this.pausedWallets);
  }

  /* ━━━━━━━━━━━━━━ Resting maker quotes (true maker simulation — owner ask
     2026-11-17) ━━━━━━━━━━━━━━
     GTC orders whose taker walk found nothing REST on the wallet's simulated
     book. This sweep checks every resting quote against the LIVE CLOB book
     each tick and fills it as a MAKER when the book crosses it: a resting
     BUY is lifted once the best ask reaches its limit; a resting SELL is
     hit once the best bid reaches its limit. Fill price is always the
     quote's own limit; maker fee is zero (makers pay nothing). PAPER only —
     on LIVE the exchange itself rests and fills GTC orders. */

  private restingSweepInFlight = false;

  private async sweepRestingQuotes(): Promise<void> {
    if (this.restingSweepInFlight) return;
    this.restingSweepInFlight = true;
    try {
      for (const runner of this.runners) {
        try {
          const wallet = this.walletManager.getWallet(runner.walletId);
          if (!(wallet instanceof PaperWallet)) continue; // LIVE resting is exchange-side

          const expired = wallet.expireRestingQuotes();
          if (expired > 0) {
            consoleLog.debug('ORDER', `[${runner.strategy.name}] ${expired} resting quote(s) expired unfilled (TTL)`, {
              walletId: runner.walletId,
              expired,
            });
          }

          const quotes = wallet.getRestingQuotes();
          if (quotes.length === 0) continue;

          /* OPERATOR LAW: a lane the operator paused never trades. Its
             resting quotes idle here and age out via TTL — they must not
             fill while the lane is paused. */
          if (this.pausedWallets.has(runner.walletId)) continue;

          const books = new Map<string, OrderBook | null>();
          for (const quote of quotes) {
            if (!books.has(quote.tokenId)) {
              // Real book or nothing — never fabricate a cross.
              books.set(quote.tokenId, await this.clobFetcher.fetchOrderBook(quote.tokenId));
            }
            const book = books.get(quote.tokenId);
            if (!book || !restingQuoteCrossed(quote, book)) continue;

            const fill = wallet.fillResting(quote.id);
            if (!fill) continue; // clamped to zero at fill time (balance/shares)

            /* Same honesty rule as the entry path: the strategy is told the
               REAL fill (its own limit price, the filled size). */
            const filledOrder: OrderRequest = {
              walletId: runner.walletId,
              marketId: quote.marketId,
              outcome: quote.outcome,
              side: quote.side,
              price: fill.price,
              size: fill.size,
              strategy: runner.strategy.name,
            };
            try {
              runner.strategy.notifyFill(filledOrder);
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              logger.error({ walletId: runner.walletId, strategy: runner.strategy.name, err: msg }, 'notifyFill failed on maker fill (fill stands)');
            }

            logger.info({
              walletId: runner.walletId,
              strategy: runner.strategy.name,
              marketId: quote.marketId,
              side: quote.side,
              outcome: quote.outcome,
              price: fill.price,
              size: fill.size,
              fee: fill.fee,
            }, 'Maker fill — resting quote crossed by the live book');
            consoleLog.success('FILL', `[${runner.strategy.name}] MAKER FILL — ${quote.side} ${quote.outcome} ×${fill.size} @ $${fill.price.toFixed(4)} (fee $${fill.fee.toFixed(5)} maker) on ${runner.walletId}`, {
              walletId: runner.walletId,
              marketId: quote.marketId,
              side: quote.side,
              outcome: quote.outcome,
              price: fill.price,
              size: fill.size,
              fee: fill.fee,
            });
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.error(
            { walletId: runner.walletId, strategy: runner.strategy.name, err: msg },
            'Resting-quote sweep error isolated — lane stays up (operator law)',
          );
        }
      }
    } finally {
      this.restingSweepInFlight = false;
    }
  }

  private tickCount = 0;
  private marketUpdateCount = 0;
  private lastScanLog = 0;
  private lastMarketErrLog = 0;

  /** Throttle for the engine's brain sweep (see brainSweep). */
  private lastBrainSweepAt = 0;

  /**
   * Feed the brain the market universe, not just whatever a lane happens to be
   * able to trade. Bounded and throttled: 5 most-liquid markets per 10s, and the
   * brain's own per-market TTL means each one is asked about once per TTL at
   * most. Nothing here blocks the tick — watch() only queues.
   */
  private brainSweep(): void {
    const brain = getBrain();
    if (!brain || !brain.enabled) return;
    const now = Date.now();
    if (now - this.lastBrainSweepAt < 10_000) return;
    this.lastBrainSweepAt = now;

    const markets = this.stream.getAllMarkets();
    if (!markets || markets.length === 0) return;
    const top = [...markets]
      .sort((a, b) => (b.liquidity ?? 0) - (a.liquidity ?? 0))
      .slice(0, 5);

    for (const m of top) {
      brain.watch({
        marketId: m.marketId,
        question: m.question,
        yesPrice: Number(m.outcomePrices?.[0] ?? m.midPrice ?? 0.5),
        liquidityUsd: m.liquidity,
        volumeUsd: m.volume24h,
        endDate: m.endDate,
      });
    }
  }

  private async tick(): Promise<void> {
    this.tickCount++;

    /* Resolution settlement sweep — HOLD-TO-RESOLUTION (owner exit law
       2026-11-14): winners realize at $1.00 redemption, not by selling.
       Fire-and-forget with an in-flight guard; per-market gamma lookups are
       TTL-cached by OrderbookStream so this cannot burst the API budget. */
    void this.settleResolvedPositions();

    /* Maker-quote sweep — resting GTC quotes are checked against the live
       CLOB book every tick and filled as MAKERS (their own limit price,
       zero fee) when the book crosses them. Fire-and-forget with an
       in-flight guard, exactly like the settlement sweep. */
    void this.sweepRestingQuotes();

    /* ── THE BRAIN SWEEP ──────────────────────────────────────────────────
       One model, always working. Every 10s the brain is handed the most liquid
       markets in the stream (5 of them), independent of any lane's position cap
       - so it is never idle just because the book is full, and a freed slot
       finds a fresh verdict instead of a cold cache. The brain dedupes per
       market via its TTL and spaces every call, so this cannot burst the
       provider, and it never blocks this tick (watch() only queues). */
    void this.brainSweep();

    // Log a periodic scan summary every 12 ticks (~60 s at 5 s interval)
    if (this.tickCount % 12 === 0) {
      consoleLog.debug('ENGINE', `Tick #${this.tickCount} — ${this.runners.length} runners, ${this.stream.getAllMarkets().length} cached markets, ${this.marketUpdateCount} updates since last summary`);
      this.marketUpdateCount = 0;
    }

    for (const runner of this.runners) {
      /* OPERATOR LAW: a lane the operator paused never trades. */
      if (this.pausedWallets.has(runner.walletId)) continue;

      /* OPERATOR LAW: a crashing strategy must never take other lanes down
         with it. Before 2026-11-11 one throwing runner aborted the whole
         tick, silently starving every wallet below it in this list — a lane
         "turning off" without the operator's permission. Each runner is now
         isolated: the error is logged and the lane stays attached (only the
         operator may pause or remove it). */
      try {
        runner.strategy.onTimer();
        await this.processSignals(runner);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(
          { walletId: runner.walletId, strategy: runner.strategy.name, err: msg },
          'Strategy runner error isolated — lane stays up per operator law',
        );
        consoleLog.error('ENGINE', `[${runner.strategy.name}] Runner error on ${runner.walletId} isolated — lane stays up (operator law): ${msg}`, {
          walletId: runner.walletId,
          strategy: runner.strategy.name,
        });
      }
    }
  }

  /* ━━━━━━━━━━━━━━ Resolution settlement (OWNER EXIT LAW 2026-11-14) ━━━━━━━━━━━━━━
     No stops, no trailing stops, no take-profit, no time exits. Positions
     ride to resolution; this sweep redeems resolved markets the way the
     exchange does: winner $1.00/share, loser $0. PAPER wallets only — on
     LIVE the exchange itself redeems and balances reflect it. */

  private settleSweepInFlight = false;

  private async settleResolvedPositions(): Promise<void> {
    if (this.settleSweepInFlight) return;
    this.settleSweepInFlight = true;
    try {
      for (const runner of this.runners) {
        const wallet = this.walletManager.getWallet(runner.walletId);
        if (!(wallet instanceof PaperWallet)) continue; // LIVE redemption is exchange-side
        const open = wallet.getState().openPositions;
        if (open.length === 0) continue;

        const marketIds = [...new Set(open.map((p) => p.marketId))];
        for (const marketId of marketIds) {
          /* ensureMarket refreshes rows older than 60 s by condition id (no
             closed=false filter — the broadcast snapshot never carries
             resolved markets, the by-id lookup does). Real gamma data or a
             skip; nothing is ever fabricated. */
          const market = await this.stream.ensureMarket(marketId);
          if (!market?.closed) continue;
          const winner = Engine.resolutionWinner(market);
          if (!winner) continue;

          if (wallet.settleResolved(marketId, winner)) {
            logger.info({
              walletId: runner.walletId,
              strategy: runner.strategy.name,
              marketId,
              winningOutcome: winner,
            }, 'Market resolved — PAPER position redeemed (hold-to-resolution)');
            try {
              runner.strategy.onMarketResolved?.(marketId, winner);
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              logger.error(
                { walletId: runner.walletId, strategy: runner.strategy.name, err: msg },
                'onMarketResolved hook error isolated — settlement itself is complete',
              );
            }
          }
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn({ err: msg }, 'Resolution settlement sweep failed — retried next tick');
    } finally {
      this.settleSweepInFlight = false;
    }
  }

  /** A closed market whose prices are pinned to $1/$0 is resolved: the
   *  side at $1 is the winner. Anything else (still trading, mid-priced)
   *  is NOT resolved — never guess a payout. */
  static resolutionWinner(market: MarketData): OrderOutcome | undefined {
    if (!market.closed) return undefined;
    const yes = market.outcomePrices[0] ?? 0;
    const no = market.outcomePrices[1] ?? 1 - yes;
    if (yes >= 0.999 && no <= 0.001) return 'YES';
    if (no >= 0.999 && yes <= 0.001) return 'NO';
    return undefined;
  }

  private handleMarketUpdate(data: MarketData): void {
    this.marketUpdateCount++;

    // Throttle per-market update logs to at most once every 30 s
    const now = Date.now();
    if (now - this.lastScanLog > 30_000) {
      consoleLog.debug('SCAN', `Market update: ${data.marketId?.slice(0, 12)}… — ${data.outcomes?.length ?? 0} outcomes`, {
        marketId: data.marketId,
        question: data.question?.slice(0, 80),
      });
      this.lastScanLog = now;
    }

    /* Per-runner isolation (operator law): one bad strategy must not block
       market data for the others. Error log throttled to 1/30 s. */
    for (const runner of this.runners) {
      try {
        runner.strategy.onMarketUpdate(data);
      } catch (err: unknown) {
        const now = Date.now();
        if (now - this.lastMarketErrLog > 30_000) {
          this.lastMarketErrLog = now;
          const msg = err instanceof Error ? err.message : String(err);
          logger.error(
            { walletId: runner.walletId, strategy: runner.strategy.name, err: msg },
            'onMarketUpdate error isolated — other lanes keep receiving data',
          );
        }
      }
    }
  }

  private async processSignals(runner: StrategyRunner): Promise<void> {
    const signals = await runner.strategy.generateSignals();
    if (signals.length > 0) {
      consoleLog.info('SIGNAL', `[${runner.strategy.name}] Generated ${signals.length} signal(s) for wallet ${runner.walletId}`, {
        walletId: runner.walletId,
        strategy: runner.strategy.name,
        signals: signals.map((s) => ({
          market: s.marketId.slice(0, 12) + '…',
          outcome: s.outcome,
          side: s.side,
          confidence: Number((s.confidence ?? 0).toFixed(3)),
          edge: Number((s.edge ?? 0).toFixed(4)),
        })),
      });
    }

    const orders = await runner.strategy.sizePositions(signals);
    if (orders.length > 0) {
      consoleLog.info('ORDER', `[${runner.strategy.name}] Sized ${orders.length} order(s) for wallet ${runner.walletId}`, {
        walletId: runner.walletId,
        strategy: runner.strategy.name,
        orders: orders.map((o) => ({
          market: o.marketId.slice(0, 12) + '…',
          outcome: o.outcome,
          side: o.side,
          price: o.price,
          size: o.size,
        })),
      });
    }

    for (const order of orders) {
      try {
        /* ── Step B: check executable depth before sending ── */
        const depth = await this.checkDepth(order);
        if (depth.filledSize <= 0 && order.timeInForce === 'GTC') {
          /* GTC maker quote: "not marketable now" is NORMAL — it will REST
             on the simulated book and fill as a maker when the market
             crosses it. Visible (book snapshot attached), never dropped. */
          logger.info({
            walletId: order.walletId,
            strategy: runner.strategy.name,
            marketId: order.marketId,
            side: order.side,
            outcome: order.outcome,
            price: order.price,
            size: order.size,
            reason: depth.reason,
            book: depth.book,
          }, 'GTC maker quote not marketable — will rest, not dropped');
          consoleLog.info('DEPTH', `[${runner.strategy.name}] Maker quote will REST — ${order.side} ${order.outcome} ×${order.size} @ $${order.price.toFixed(4)} — ${depth.reason}`, {
            walletId: order.walletId,
            marketId: order.marketId,
            side: order.side,
            outcome: order.outcome,
            price: order.price,
            size: order.size,
            book: depth.book,
          });
        } else if (depth.filledSize <= 0) {
          /* Pino too — drops were only reaching the dashboard ring buffer
             (consoleLog), which kept the copy-fleet stall invisible in
             bot_out.log. The book snapshot makes the drop self-explaining. */
          logger.warn({
            walletId: order.walletId,
            strategy: runner.strategy.name,
            marketId: order.marketId,
            side: order.side,
            outcome: order.outcome,
            price: order.price,
            size: order.size,
            reason: depth.reason,
            book: depth.book,
          }, 'Order dropped at depth check');
          consoleLog.warn('DEPTH', `[${runner.strategy.name}] Dropped ${order.side} ${order.outcome} ×${order.size} @ $${order.price.toFixed(4)} — ${depth.reason}`, {
            walletId: order.walletId,
            marketId: order.marketId,
            side: order.side,
            outcome: order.outcome,
            price: order.price,
            size: order.size,
            reason: depth.reason,
            book: depth.book,
          });
          continue;
        }
        if (depth.filledSize < order.size && !(order.timeInForce === 'GTC' && depth.filledSize === 0)) {
          consoleLog.warn('DEPTH', `[${runner.strategy.name}] Thin book — only ${depth.filledSize}/${order.size} visible at $${order.price.toFixed(4)} for ${order.side} ${order.outcome}`, {
            walletId: order.walletId,
            marketId: order.marketId,
            visible: depth.filledSize,
            requested: order.size,
            book: depth.book,
          });
        }

        /* ── Step A: route and use the REAL fill result ── */
        const fill = await this.orderRouter.route(order);
        if (!fill) {
          if (order.timeInForce === 'GTC') {
            /* Expected for maker quotes — the wallet rested the order (its
               QUOTE RESTING / not-rested log is the authoritative detail). */
            consoleLog.info('ORDER', `[${runner.strategy.name}] GTC quote handed to the book — no immediate fill (${order.side} ${order.outcome} ×${order.size} @ $${order.price.toFixed(4)})`, {
              walletId: order.walletId,
              marketId: order.marketId,
              side: order.side,
              outcome: order.outcome,
              price: order.price,
              size: order.size,
            });
            continue;
          }
          logger.warn({
            walletId: order.walletId,
            strategy: runner.strategy.name,
            marketId: order.marketId,
            side: order.side,
            outcome: order.outcome,
            price: order.price,
            size: order.size,
          }, 'Order routed but not filled');
          consoleLog.warn('ORDER', `[${runner.strategy.name}] No fill — ${order.side} ${order.outcome} ×${order.size} @ $${order.price.toFixed(4)} did not cross the book`, {
            walletId: order.walletId,
            marketId: order.marketId,
            side: order.side,
            outcome: order.outcome,
            price: order.price,
            size: order.size,
          });
          continue;
        }

        // Notify the strategy with the ACTUAL fill (average price, filled size) — never the raw request
        const filledOrder: OrderRequest = { ...order, price: fill.price, size: fill.size };
        runner.strategy.notifyFill(filledOrder);
        consoleLog.success('FILL', `[${runner.strategy.name}] Filled ${order.side} ${order.outcome} ×${fill.size} @ $${fill.price.toFixed(4)} (fee $${fill.fee} ${fill.feeAsset})`, {
          walletId: order.walletId,
          strategy: order.strategy,
          marketId: order.marketId,
          outcome: order.outcome,
          side: order.side,
          price: fill.price,
          size: fill.size,
          fee: fill.fee,
          cost: Number((fill.price * fill.size).toFixed(4)),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        consoleLog.error('ORDER', `[${runner.strategy.name}] Order failed: ${msg}`, {
          walletId: order.walletId,
          marketId: order.marketId,
          error: msg,
        });
      }
    }

    await runner.strategy.managePositions();

    /* ── Route exit orders produced by managePositions() ── */
    const exitOrders = runner.strategy.drainExitOrders();
    if (exitOrders.length > 0) {
      consoleLog.info('ORDER', `[${runner.strategy.name}] ${exitOrders.length} exit order(s) for wallet ${runner.walletId}`, {
        walletId: runner.walletId,
        strategy: runner.strategy.name,
        exits: exitOrders.map((o) => ({
          market: o.marketId.slice(0, 12) + '…',
          outcome: o.outcome,
          side: o.side,
          price: o.price,
          size: o.size,
        })),
      });
    }

    for (const exitOrder of exitOrders) {
      try {
        const fill = await this.orderRouter.route(exitOrder);
        if (!fill) {
          consoleLog.warn('ORDER', `[${runner.strategy.name}] Exit not filled — ${exitOrder.side} ${exitOrder.outcome} ×${exitOrder.size} @ $${exitOrder.price.toFixed(4)} did not cross the book`, {
            walletId: exitOrder.walletId,
            marketId: exitOrder.marketId,
            side: exitOrder.side,
            outcome: exitOrder.outcome,
            price: exitOrder.price,
            size: exitOrder.size,
          });
          continue;
        }
        consoleLog.success('FILL', `[${runner.strategy.name}] Exit filled ${exitOrder.outcome} ×${fill.size} @ $${fill.price.toFixed(4)} (fee $${fill.fee} ${fill.feeAsset})`, {
          walletId: exitOrder.walletId,
          strategy: exitOrder.strategy,
          marketId: exitOrder.marketId,
          outcome: exitOrder.outcome,
          side: exitOrder.side,
          price: fill.price,
          size: fill.size,
          fee: fill.fee,
          proceeds: Number((fill.price * fill.size).toFixed(4)),
        });

        // Notify the strategy with the ACTUAL exit fill (average price,
        // filled size) — same honesty rule as the entry path. Hold-until-
        // fill strategies (copy-trade whale-exit mirrors, market-making
        // inventory) complete their lifecycle here; remove-at-queue
        // strategies ignore SELL fills via their own notifyFill guard.
        const filledExit: OrderRequest = { ...exitOrder, price: fill.price, size: fill.size };
        runner.strategy.notifyFill(filledExit);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        consoleLog.error('ORDER', `[${runner.strategy.name}] Exit order failed: ${msg}`, {
          walletId: exitOrder.walletId,
          marketId: exitOrder.marketId,
          error: msg,
        });
      }
    }
  }
}
