import { describe, it, expect, vi } from 'vitest';
import { Engine } from '../src/core/engine';
import { OrderRouter } from '../src/execution/order_router';
import { TradeExecutor } from '../src/execution/trade_executor';
import { RiskEngine } from '../src/risk/risk_engine';
import { KillSwitch } from '../src/risk/kill_switch';
import { WalletManager } from '../src/wallets/wallet_manager';
import { PaperWallet, PaperMarketData, RestingQuote, restingQuoteCrossed } from '../src/wallets/paper_wallet';
import { ClobFetcher, OrderBook } from '../src/data/clob_fetcher';
import { OrderbookStream } from '../src/data/orderbook_stream';
import { StrategyInterface } from '../src/strategies/strategy_interface';
import { AppConfig, MarketData, OrderRequest, WalletConfig } from '../src/types';

/* ── Shared fixtures ── */

const config: WalletConfig = { id: 'mm-1', mode: 'PAPER', strategy: 'stub', capital: 1000 };

const market = {
  marketId: 'mkt-1',
  clobTokenIds: ['yes-token', 'no-token'],
  feeRate: 0,
  feeExponent: 0,
} as unknown as MarketData;

/* Non-crossing for a BUY @0.5 (best ask 0.6) — the classic passive maker quote. */
const farBook: OrderBook = {
  asks: [{ price: 0.6, size: 50 }],
  bids: [{ price: 0.45, size: 50 }],
};

function dataFor(b: OrderBook | null, m: MarketData = market): PaperMarketData {
  return {
    stream: {
      getMarket: (id: string) => (id === m.marketId ? m : undefined),
    } as unknown as OrderbookStream,
    clobFetcher: { fetchOrderBook: async () => b } as unknown as ClobFetcher,
  };
}

function wallet(data: PaperMarketData | undefined): PaperWallet {
  return new PaperWallet(config, 'stub', () => data);
}

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   PaperWallet — GTC resting quotes (true maker simulation)
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

describe('PaperWallet — GTC resting quotes (maker simulation)', () => {
  it('FOK default is unchanged: a non-crossing order fills nothing and rests nothing', async () => {
    const w = wallet(dataFor(farBook));
    const fill = await w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.5, size: 10 });
    expect(fill).toBeNull();
    expect(w.getRestingQuotes()).toHaveLength(0);
    expect(w.getTradeHistory()).toHaveLength(0);
    expect(w.getState().availableBalance).toBe(1000);
  });

  it('GTC non-crossing size RESTS as a maker quote', async () => {
    const w = wallet(dataFor(farBook));
    const fill = await w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.5, size: 10, timeInForce: 'GTC' });
    expect(fill).toBeNull(); // no immediate taker fill
    const quotes = w.getRestingQuotes();
    expect(quotes).toHaveLength(1);
    expect(quotes[0].price).toBeCloseTo(0.5, 6);
    expect(quotes[0].size).toBe(10);
    expect(quotes[0].side).toBe('BUY');
    expect(quotes[0].tokenId).toBe('yes-token');
    expect(w.getState().availableBalance).toBe(1000); // nothing spent yet
    expect(w.getTradeHistory()).toHaveLength(0);
  });

  it('a refreshed quote REPLACES the stale one (cancel-and-replace, one per side)', async () => {
    const w = wallet(dataFor(farBook));
    await w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.5, size: 10, timeInForce: 'GTC' });
    await w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.52, size: 4, timeInForce: 'GTC' });
    const quotes = w.getRestingQuotes();
    expect(quotes).toHaveLength(1);
    expect(quotes[0].price).toBeCloseTo(0.52, 6);
    expect(quotes[0].size).toBe(4);
  });

  it('GTC partial taker fill rests only the remainder', async () => {
    const thinBook: OrderBook = {
      asks: [{ price: 0.5, size: 4 }, { price: 0.6, size: 50 }],
      bids: [{ price: 0.45, size: 50 }],
    };
    const w = wallet(dataFor(thinBook));
    const fill = await w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.5, size: 10, timeInForce: 'GTC' });
    expect(fill?.size).toBe(4); // took the 4 visible shares immediately
    expect(fill?.price).toBeCloseTo(0.5, 6);
    const quotes = w.getRestingQuotes();
    expect(quotes).toHaveLength(1);
    expect(quotes[0].size).toBe(6); // the remainder rests
  });

  it('restingQuoteCrossed: BUY lifts at/below the limit ask, SELL hits at/above the limit bid', () => {
    const buy: RestingQuote = { id: 'q1', marketId: 'mkt-1', tokenId: 'yes-token', outcome: 'YES', side: 'BUY', price: 0.5, size: 5, createdAt: 0, expiresAt: 0 };
    const sell: RestingQuote = { ...buy, id: 'q2', side: 'SELL', price: 0.55 };
    const book: OrderBook = { asks: [{ price: 0.52, size: 10 }], bids: [{ price: 0.53, size: 10 }] };
    expect(restingQuoteCrossed(buy, book)).toBe(false);                        // best ask 0.52 > 0.50
    expect(restingQuoteCrossed({ ...buy, price: 0.52 }, book)).toBe(true);     // ask reached the limit
    expect(restingQuoteCrossed(sell, book)).toBe(false);                       // best bid 0.53 < 0.55
    expect(restingQuoteCrossed({ ...sell, price: 0.53 }, book)).toBe(true);    // bid reached the limit
    expect(restingQuoteCrossed(buy, { asks: [], bids: book.bids })).toBe(false); // one-sided book never crosses
  });

  it('fillResting executes as a MAKER: limit price, zero fee, honest cash/position', async () => {
    const w = wallet(dataFor(farBook));
    await w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.5, size: 10, timeInForce: 'GTC' });
    const id = w.getRestingQuotes()[0].id;

    const fill = w.fillResting(id);

    expect(fill?.price).toBeCloseTo(0.5, 6); // own limit price — maker
    expect(fill?.size).toBe(10);
    expect(fill?.fee).toBe(0);               // makers pay nothing
    expect(w.getRestingQuotes()).toHaveLength(0); // fully filled → gone
    expect(w.getState().availableBalance).toBeCloseTo(995, 6); // 1000 − 10 × 0.50
    expect(w.getState().openPositions[0]?.size).toBe(10);
    const trade = w.getTradeHistory()[0];
    expect(trade.fee).toBe(0);
    expect(trade.price).toBeCloseTo(0.5, 6);
  });

  it('fillResting clamps a maker BUY to the cash on hand at fill time (no overdraft)', async () => {
    const w = wallet(dataFor(farBook));
    await w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.5, size: 10, timeInForce: 'GTC' });
    const id = w.getRestingQuotes()[0].id;
    w.updateBalance(-999); // cash spent elsewhere between post and fill → 1 USDC left

    const fill = w.fillResting(id);

    expect(fill?.size).toBe(2); // floor(1 / 0.5)
    expect(w.getState().availableBalance).toBeCloseTo(0, 6);
  });

  it('a GTC SELL with no shares held never rests (no phantom inventory to sell)', async () => {
    const w = wallet(dataFor(farBook));
    const fill = await w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'SELL', price: 0.55, size: 5, timeInForce: 'GTC' });
    expect(fill).toBeNull();
    expect(w.getRestingQuotes()).toHaveLength(0);
  });

  it('expireRestingQuotes drops stale quotes past their TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const w = wallet(dataFor(farBook));
      await w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.5, size: 10, timeInForce: 'GTC' });
      expect(w.getRestingQuotes()).toHaveLength(1);
      vi.setSystemTime(Date.now() + 121_000);
      expect(w.expireRestingQuotes()).toBe(1);
      expect(w.getRestingQuotes()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   Engine — depth gate + maker sweep for GTC quotes
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

function buildEngineHarness(initialBook: OrderBook) {
  const order: OrderRequest = {
    walletId: 'mm-1',
    marketId: 'mkt-1',
    outcome: 'YES',
    side: 'BUY',
    price: 0.5,
    size: 10,
    strategy: 'stub',
    timeInForce: 'GTC',
  };

  const fills: OrderRequest[] = [];
  const strategy = {
    name: 'stub',
    initialize(): void {},
    onMarketUpdate(): void {},
    onTimer(): void {},
    generateSignals() {
      return [{ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', confidence: 0.8, edge: 0.02 }];
    },
    sizePositions() {
      return [order];
    },
    submitOrders(): void {},
    notifyFill(o: OrderRequest): void {
      fills.push(o);
    },
    managePositions(): void {},
    drainExitOrders(): OrderRequest[] {
      return [];
    },
    shutdown(): void {},
  } as unknown as StrategyInterface;

  let currentBook = initialBook;
  const clobStub = { fetchOrderBook: async () => currentBook } as unknown as ClobFetcher;
  const streamStub = {
    getMarket: (id: string) => (id === 'mkt-1' ? market : undefined),
  } as unknown as OrderbookStream;

  const paper = new PaperWallet(config, 'stub', () => ({ stream: streamStub, clobFetcher: clobStub }));

  const manager = new WalletManager();
  manager.registerExternalWallet('mm-1', paper);

  const app: AppConfig = {
    environment: { enableLiveTrading: false },
    wallets: [],
    strategyConfig: {},
    polymarket: { gammaApi: 'http://gamma.test', clobApi: 'http://clob.test' },
  };

  const engine = new Engine(
    app,
    manager,
    new OrderRouter(manager, new RiskEngine(new KillSwitch()), new TradeExecutor()),
    clobStub,
  );

  const runner = { strategy, walletId: 'mm-1', config: {} };
  const internals = engine as unknown as {
    runners: unknown[];
    stream: { cache: Map<string, MarketData> };
    processSignals(r: unknown): Promise<void>;
    sweepRestingQuotes(): Promise<void>;
  };
  internals.runners.push(runner);
  internals.stream.cache.set('mkt-1', market);

  return {
    paper,
    fills,
    engine,
    setBook: (b: OrderBook) => {
      currentBook = b;
    },
    processSignals: () => internals.processSignals(runner),
    sweep: () => internals.sweepRestingQuotes(),
  };
}

describe('Engine — maker sweep (GTC quotes)', () => {
  it('does NOT drop a GTC quote at the depth gate — it rests on the wallet', async () => {
    const h = buildEngineHarness(farBook); // best ask 0.6 vs BUY limit 0.5
    await h.processSignals();

    expect(h.paper.getRestingQuotes()).toHaveLength(1); // rested, not dropped
    expect(h.fills).toHaveLength(0);                    // nothing filled yet
    expect(h.paper.getTradeHistory()).toHaveLength(0);
  });

  it('fills the resting quote as a MAKER when the live book crosses it, notifying the strategy with the real fill', async () => {
    const h = buildEngineHarness(farBook);
    await h.processSignals();
    // The ask side sweeps down through the 0.50 quote — a seller took the market.
    h.setBook({ asks: [{ price: 0.48, size: 50 }], bids: [{ price: 0.47, size: 50 }] });

    await h.sweep();

    expect(h.fills).toHaveLength(1);
    expect(h.fills[0].price).toBeCloseTo(0.5, 6); // own limit price — maker
    expect(h.fills[0].size).toBe(10);
    expect(h.paper.getRestingQuotes()).toHaveLength(0);
    expect(h.paper.getState().availableBalance).toBeCloseTo(995, 6);
    const trade = h.paper.getTradeHistory()[0];
    expect(trade.fee).toBe(0); // makers pay nothing
    expect(trade.price).toBeCloseTo(0.5, 6);
  });

  it('does not fill when the book has not crossed the quote', async () => {
    const h = buildEngineHarness(farBook);
    await h.processSignals();
    h.setBook({ asks: [{ price: 0.51, size: 50 }], bids: [{ price: 0.45, size: 50 }] }); // still above 0.50

    await h.sweep();

    expect(h.fills).toHaveLength(0);
    expect(h.paper.getRestingQuotes()).toHaveLength(1);
  });

  it('a PAUSED lane never fills its resting quotes (operator law)', async () => {
    const h = buildEngineHarness(farBook);
    await h.processSignals();
    h.setBook({ asks: [{ price: 0.48, size: 50 }], bids: [{ price: 0.47, size: 50 }] });
    h.engine.pauseRunner('mm-1');

    await h.sweep();

    expect(h.fills).toHaveLength(0);
    expect(h.paper.getRestingQuotes()).toHaveLength(1); // idles; ages out via TTL
  });

  it('expired quotes are swept away unfilled', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const h = buildEngineHarness(farBook);
      await h.processSignals();
      h.setBook({ asks: [{ price: 0.48, size: 50 }], bids: [{ price: 0.47, size: 50 }] });
      vi.setSystemTime(Date.now() + 121_000);

      await h.sweep();

      expect(h.fills).toHaveLength(0);
      expect(h.paper.getRestingQuotes()).toHaveLength(0); // TTL killed it first
    } finally {
      vi.useRealTimers();
    }
  });
});
