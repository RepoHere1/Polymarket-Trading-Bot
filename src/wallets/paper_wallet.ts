import { WalletConfig, WalletState, TradeRecord, OrderFill, TimeInForce } from '../types';
import { OrderbookStream } from '../data/orderbook_stream';
import { ClobFetcher, OrderBook } from '../data/clob_fetcher';
import { matchAgainstBook, takerFeeUsdc } from '../paper_trading/book_matcher';
import { logger } from '../reporting/logs';
import { consoleLog } from '../reporting/console_log';

/** Live market-data sources. PAPER fills are matched against these; nothing is simulated. */
export interface PaperMarketData {
  stream: OrderbookStream;
  clobFetcher: ClobFetcher;
}

export type PaperMarketDataProvider = () => PaperMarketData | undefined;

export interface PaperOrderRequest {
  marketId: string;
  outcome: 'YES' | 'NO';
  side: 'BUY' | 'SELL';
  price: number;
  size: number;
  /** FOK (default) = taker-only. GTC = maker-capable: unfilled size RESTS. */
  timeInForce?: TimeInForce;
}

/** A GTC order's unfilled size resting on the simulated book. */
export interface RestingQuote {
  id: string;
  marketId: string;
  /** CLOB token the quote is priced on (YES/NO resolved at rest time). */
  tokenId: string;
  outcome: 'YES' | 'NO';
  side: 'BUY' | 'SELL';
  /** Maker limit price — also the fill price when the quote is crossed. */
  price: number;
  /** Remaining size. */
  size: number;
  createdAt: number;
  /** Quotes die at TTL even if the strategy stops refreshing them. */
  expiresAt: number;
}

/** How long a resting quote lives without a refresh (market_making re-quotes every ~30 s). */
const RESTING_TTL_MS = 120_000;

/**
 * True when the LIVE book has traded through a resting quote: a resting BUY
 * at P is lifted once the best ask is at/below P; a resting SELL at P is hit
 * once the best bid is at/above P. Standard book-cross approximation for
 * maker fills — the trigger is the real book; the fill price is always the
 * quote's own limit, never a fabricated market price.
 */
export function restingQuoteCrossed(quote: RestingQuote, book: OrderBook): boolean {
  if (quote.side === 'BUY') {
    return book.asks.length > 0 && book.asks[0].price <= quote.price;
  }
  return book.bids.length > 0 && book.bids[0].price >= quote.price;
}

const MAX_TRADES = 1000;

export class PaperWallet {
  private state: WalletState;
  private readonly trades: TradeRecord[] = [];
  private displayName = '';
  private orderSeq = 0;
  /** Resting maker quotes, keyed `${marketId}|${outcome}|${side}` (cancel-and-replace). */
  private readonly resting = new Map<string, RestingQuote>();
  private restingSeq = 0;
  /** Optional persistence hook — fired after every state mutation (fill, balance change, rename). */
  private onStateChange?: () => void;

  constructor(
    config: WalletConfig,
    assignedStrategy: string,
    private readonly marketData: PaperMarketDataProvider = () => undefined,
  ) {
    this.displayName = config.id;
    this.state = {
      walletId: config.id,
      mode: 'PAPER',
      assignedStrategy,
      capitalAllocated: config.capital,
      availableBalance: config.capital,
      openPositions: [],
      realizedPnl: 0,
      riskLimits: {
        maxPositionSize: config.riskLimits?.maxPositionSize ?? 100,
        maxExposurePerMarket: config.riskLimits?.maxExposurePerMarket ?? 200,
        maxDailyLoss: config.riskLimits?.maxDailyLoss ?? 100,
        maxOpenTrades: config.riskLimits?.maxOpenTrades ?? 5,
        maxDrawdown: config.riskLimits?.maxDrawdown ?? 0.2,
      },
    };
  }

  getState(): WalletState {
    return { ...this.state, openPositions: [...this.state.openPositions] };
  }

  getTradeHistory(): TradeRecord[] {
    return [...this.trades];
  }

  updateBalance(delta: number): void {
    this.state.availableBalance += delta;
    this.onStateChange?.();
  }

  /**
   * Set the paper cash balance to an explicit value (dashboard override).
   * Positions and trade history are kept; only the cash figure changes.
   * Rejects non-finite or negative values.
   */
  setBalance(value: number): void {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`PAPER ${this.state.walletId}: balance must be a finite number >= 0 (got ${value})`);
    }
    this.state.availableBalance = value;
    logger.info({ walletId: this.state.walletId, balance: value }, 'PAPER cash balance set manually (dashboard)');
    this.onStateChange?.();
  }

  /**
   * Settle held shares of a RESOLVED market at the redemption payout:
   * the winning outcome pays $1.00/share, the losing outcome $0.
   * Redemption carries no fee on Polymarket (makers/redeemers pay nothing).
   * Returns true when at least one position was settled. This is how
   * hold-to-resolution positions realize their PnL — the honest mirror of
   * the exchange's own redemption flow (OWNER EXIT LAW 2026-11-14).
   */
  settleResolved(marketId: string, winningOutcome: 'YES' | 'NO'): boolean {
    const held = this.state.openPositions.filter((p) => p.marketId === marketId);
    if (held.length === 0) return false;

    for (const pos of held) {
      const payout = pos.outcome === winningOutcome ? 1 : 0;
      const notional = pos.size * payout;
      const realized = (payout - pos.avgPrice) * pos.size;
      pos.realizedPnl += realized;
      this.state.availableBalance += notional; // redemption credit, zero fee
      const timestamp = Date.now();
      const orderId = `paper-${this.state.walletId}-settle-${++this.orderSeq}-${timestamp}`;
      this.state.openPositions = this.state.openPositions.filter((p) => p !== pos);
      this.recordTrade({
        orderId,
        marketId,
        outcome: pos.outcome,
        side: 'SELL',
        price: payout,
        size: pos.size,
        notional,
        fee: 0,
        pnl: realized,
        timestamp,
      });
      consoleLog.success(
        'FILL',
        `[${this.state.walletId}] RESOLUTION ${pos.outcome === winningOutcome ? 'WON' : 'LOST'} — ${pos.outcome} ×${pos.size} redeemed @ $${payout.toFixed(2)} -> PnL $${realized.toFixed(4)} | Bal $${this.state.availableBalance.toFixed(2)}`,
        { walletId: this.state.walletId, marketId, outcome: pos.outcome, payout, size: pos.size, pnl: realized },
      );
    }
    return true;
  }

  getDisplayName(): string {
    return this.displayName;
  }

  setDisplayName(name: string): void {
    const trimmed = name.trim();
    if (!trimmed) return;
    this.displayName = trimmed;
    this.onStateChange?.();
  }

  /** Register the persistence callback fired after every state mutation. */
  attachPersistence(onChange: () => void): void {
    this.onStateChange = onChange;
  }

  /**
   * Rehydrate a persisted snapshot (dashboard wallets survive restarts).
   * Overwrites balance, positions, realised PnL, risk limits, trades, and name.
   */
  restoreState(snapshot: {
    balance: number;
    realizedPnl: number;
    openPositions: WalletState['openPositions'];
    riskLimits: WalletState['riskLimits'];
    trades: TradeRecord[];
    displayName?: string;
  }): void {
    this.state.availableBalance = snapshot.balance;
    this.state.realizedPnl = snapshot.realizedPnl;
    this.state.openPositions = snapshot.openPositions.map((p) => ({ ...p }));
    this.state.riskLimits = { ...snapshot.riskLimits };
    this.trades.length = 0;
    this.trades.push(...snapshot.trades);
    if (snapshot.displayName) this.displayName = snapshot.displayName;
    logger.info(
      { walletId: this.state.walletId, balance: snapshot.balance, trades: snapshot.trades.length },
      'PAPER wallet restored from persisted snapshot',
    );
  }


  /**
   * Fill a PAPER order against the live CLOB book.
   * Returns null when nothing executes (book does not cross, or a SELL with no shares held).
   * Throws when live market data is missing: it never invents a fill.
   */
  async placeOrder(request: PaperOrderRequest): Promise<OrderFill | null> {
    const walletId = this.state.walletId;
    const data = this.marketData();
    if (!data) {
      throw new Error(`PAPER ${walletId}: market data not connected - refusing to simulate a fill`);
    }
    const market = data.stream.getMarket(request.marketId);
    if (!market) {
      throw new Error(`PAPER ${walletId}: market ${request.marketId} not in live cache - refusing to simulate a fill`);
    }
    const tokenId = request.outcome === 'YES' ? market.clobTokenIds[0] : market.clobTokenIds[1];
    if (!tokenId) {
      throw new Error(`PAPER ${walletId}: no CLOB token for ${request.outcome} on ${request.marketId}`);
    }
    const book = await data.clobFetcher.fetchOrderBook(tokenId);
    if (!book) {
      throw new Error(`PAPER ${walletId}: CLOB book unavailable for ${tokenId} - refusing to simulate a fill`);
    }

    const pos = this.state.openPositions.find(
      (p) => p.marketId === request.marketId && p.outcome === request.outcome,
    );
    const held = pos?.size ?? 0;
    // A SELL can only close shares that are actually held. Never mint cash.
    if (request.side === 'SELL' && held <= 0) {
      logger.warn({ walletId, marketId: request.marketId }, 'PAPER SELL rejected: no shares held');
      return null;
    }
    const size = request.side === 'SELL' ? Math.min(request.size, held) : request.size;

    const match = matchAgainstBook(book, { side: request.side, limitPrice: request.price, size });
    if (match.filledSize <= 0) {
      /* GTC (maker-capable): nothing marketable — the size RESTS as a maker
         quote instead of dying. FOK/undefined keeps legacy taker-only rules. */
      if (request.timeInForce === 'GTC') {
        this.restQuote(request, tokenId, size);
      }
      return null;
    }

    const fee = takerFeeUsdc(match.filledSize, match.avgPrice, market.feeRate ?? 0, market.feeExponent ?? 0);
    if (request.side === 'BUY' && match.notional + fee > this.state.availableBalance) {
      logger.warn({ walletId, marketId: request.marketId }, 'PAPER BUY rejected: insufficient balance');
      return null;
    }

    const realized = this.applyFill(request, pos, match.filledSize, match.avgPrice, match.notional, fee);
    const timestamp = Date.now();
    const orderId = `paper-${walletId}-${++this.orderSeq}-${timestamp}`;
    this.recordTrade({
      orderId,
      marketId: request.marketId,
      outcome: request.outcome,
      side: request.side,
      price: match.avgPrice,
      size: match.filledSize,
      notional: match.notional,
      fee,
      pnl: realized - fee,
      timestamp,
    });

    consoleLog.success(
      'FILL',
      `[${walletId}] ${request.side} ${request.outcome} x${match.filledSize} @ $${match.avgPrice.toFixed(4)} (fee ${fee.toFixed(5)} USDC) -> PnL $${(realized - fee).toFixed(4)} | Bal $${this.state.availableBalance.toFixed(2)}`,
      { walletId, marketId: request.marketId, orderId, unfilled: match.unfilledSize },
    );

    /* GTC partial: the taker walk filled what it could; the remainder rests. */
    if (request.timeInForce === 'GTC' && match.unfilledSize > 0) {
      this.restQuote(request, tokenId, match.unfilledSize);
    }

    return {
      orderId,
      marketId: request.marketId,
      outcome: request.outcome,
      side: request.side,
      price: match.avgPrice,
      size: match.filledSize,
      fee,
      feeAsset: 'USDC',
      timestamp,
    };
  }

  /* ━━ Resting maker quotes (true maker simulation — owner ask 2026-11-17) ━━ */

  /** Current resting maker quotes (snapshot). */
  getRestingQuotes(): RestingQuote[] {
    return [...this.resting.values()];
  }

  /** Drop quotes past their TTL. Returns how many expired. */
  expireRestingQuotes(now = Date.now()): number {
    let expired = 0;
    for (const [key, quote] of this.resting) {
      if (quote.expiresAt <= now) {
        this.resting.delete(key);
        expired++;
      }
    }
    return expired;
  }

  /**
   * Rest (or replace) a maker quote: one quote per market+outcome+side — a
   * fresh quote from the strategy cancels the stale one, exactly like a
   * market maker refreshing quotes. Size is honest at post time: a BUY never
   * exceeds what the balance could pay, a SELL never exceeds shares held.
   * In-memory only: quotes are not persisted (strategies re-quote within
   * seconds of a restart).
   */
  private restQuote(request: PaperOrderRequest, tokenId: string, size: number): void {
    const walletId = this.state.walletId;
    if (!(size > 0)) return;

    let restSize = size;
    if (request.side === 'BUY') {
      const affordable = Math.floor(this.state.availableBalance / request.price);
      if (affordable <= 0) {
        logger.warn({ walletId, marketId: request.marketId, price: request.price }, 'PAPER GTC BUY not rested: insufficient balance');
        return;
      }
      restSize = Math.min(restSize, affordable);
    } else {
      const held = this.state.openPositions.find(
        (p) => p.marketId === request.marketId && p.outcome === request.outcome,
      )?.size ?? 0;
      restSize = Math.min(restSize, Math.floor(held));
      if (restSize <= 0) {
        logger.warn({ walletId, marketId: request.marketId }, 'PAPER GTC SELL not rested: no shares held');
        return;
      }
    }

    const key = `${request.marketId}|${request.outcome}|${request.side}`;
    const replaced = this.resting.has(key);
    const now = Date.now();
    this.resting.set(key, {
      id: `paper-${walletId}-rest-${++this.restingSeq}-${now}`,
      marketId: request.marketId,
      tokenId,
      outcome: request.outcome,
      side: request.side,
      price: request.price,
      size: restSize,
      createdAt: now,
      expiresAt: now + RESTING_TTL_MS,
    });
    consoleLog.info(
      'ORDER',
      `[${walletId}] QUOTE RESTING — ${request.side} ${request.outcome} ×${restSize} @ $${request.price.toFixed(4)} (maker GTC, TTL ${Math.round(RESTING_TTL_MS / 1000)}s${replaced ? ', replaced old quote' : ''})`,
      { walletId, marketId: request.marketId, outcome: request.outcome, side: request.side, price: request.price, size: restSize, replaced },
    );
  }

  /**
   * Execute a crossed resting quote as a MAKER fill: at the quote's own
   * limit price with ZERO fee (makers pay nothing). No balance lock exists
   * between rest and fill, so the size is clamped to what the wallet can
   * honestly pay (BUY) or actually holds (SELL); a zero clamp cancels the
   * quote. Returns the OrderFill, or null when cancelled/missing.
   */
  fillResting(id: string): OrderFill | null {
    const walletId = this.state.walletId;
    const quote = [...this.resting.values()].find((q) => q.id === id);
    if (!quote) return null;
    this.resting.delete(`${quote.marketId}|${quote.outcome}|${quote.side}`);

    let size = quote.size;
    if (quote.side === 'BUY') {
      const affordable = Math.floor(this.state.availableBalance / quote.price);
      if (affordable < size) {
        logger.warn({ walletId, marketId: quote.marketId, wanted: size, affordable }, 'PAPER maker BUY clamped to balance at fill time');
        size = Math.max(0, affordable);
      }
    } else {
      const held = this.state.openPositions.find(
        (p) => p.marketId === quote.marketId && p.outcome === quote.outcome,
      )?.size ?? 0;
      size = Math.min(size, Math.floor(held));
    }
    if (size <= 0) {
      consoleLog.warn('ORDER', `[${walletId}] Resting ${quote.side} ${quote.outcome} @ $${quote.price.toFixed(4)} cancelled — nothing to ${quote.side === 'BUY' ? 'buy with' : 'sell'}`, {
        walletId,
        marketId: quote.marketId,
      });
      return null;
    }

    const notional = size * quote.price;
    const pos = this.state.openPositions.find(
      (p) => p.marketId === quote.marketId && p.outcome === quote.outcome,
    );
    const realized = this.applyFill(quote, pos, size, quote.price, notional, 0);
    const timestamp = Date.now();
    const orderId = `paper-${walletId}-maker-${++this.orderSeq}-${timestamp}`;
    this.recordTrade({
      orderId,
      marketId: quote.marketId,
      outcome: quote.outcome,
      side: quote.side,
      price: quote.price,
      size,
      notional,
      fee: 0,
      pnl: realized,
      timestamp,
    });
    consoleLog.success(
      'FILL',
      `[${walletId}] MAKER FILL (resting quote) ${quote.side} ${quote.outcome} ×${size} @ $${quote.price.toFixed(4)} (fee $0.00000 — maker) -> PnL $${realized.toFixed(4)} | Bal $${this.state.availableBalance.toFixed(2)}`,
      { walletId, marketId: quote.marketId, orderId, price: quote.price, size },
    );
    return {
      orderId,
      marketId: quote.marketId,
      outcome: quote.outcome,
      side: quote.side,
      price: quote.price,
      size,
      fee: 0,
      feeAsset: 'USDC',
      timestamp,
    };
  }

  /** Mutates positions and balance. Returns realized gross PnL (before fee). */
  private applyFill(
    request: PaperOrderRequest,
    pos: WalletState['openPositions'][number] | undefined,
    filledSize: number,
    avgPrice: number,
    notional: number,
    fee: number,
  ): number {
    if (request.side === 'BUY') {
      if (pos) {
        const newSize = pos.size + filledSize;
        pos.avgPrice = (pos.avgPrice * pos.size + notional) / newSize;
        pos.size = newSize;
      } else {
        this.state.openPositions.push({
          marketId: request.marketId,
          outcome: request.outcome,
          size: filledSize,
          avgPrice,
          realizedPnl: 0,
        });
      }
      this.state.availableBalance -= notional + fee;
      return 0;
    }

    // SELL: pos is guaranteed to exist and hold shares (checked by caller)
    const realized = (avgPrice - (pos as NonNullable<typeof pos>).avgPrice) * filledSize;
    const held = pos as NonNullable<typeof pos>;
    held.size -= filledSize;
    held.realizedPnl += realized;
    this.state.availableBalance += notional - fee;
    if (held.size <= 1e-9) {
      this.state.openPositions = this.state.openPositions.filter((p) => p !== held);
    }
    return realized;
  }

  private recordTrade(t: {
    orderId: string;
    marketId: string;
    outcome: 'YES' | 'NO';
    side: 'BUY' | 'SELL';
    price: number;
    size: number;
    notional: number;
    fee: number;
    pnl: number;
    timestamp: number;
  }): void {
    this.state.realizedPnl += t.pnl;
    this.trades.push({
      orderId: t.orderId,
      walletId: this.state.walletId,
      marketId: t.marketId,
      outcome: t.outcome,
      side: t.side,
      price: t.price,
      size: t.size,
      cost: t.notional,
      fee: t.fee,
      feeAsset: 'USDC',
      realizedPnl: t.pnl,
      cumulativePnl: this.state.realizedPnl,
      balanceAfter: this.state.availableBalance,
      timestamp: t.timestamp,
    });
    if (this.trades.length > MAX_TRADES) {
      this.trades.splice(0, this.trades.length - MAX_TRADES);
    }
    this.onStateChange?.();
  }
}
