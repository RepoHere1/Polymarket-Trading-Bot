import { describe, it, expect } from 'vitest';
import { Engine } from '../src/core/engine';
import { OrderRouter } from '../src/execution/order_router';
import { TradeExecutor } from '../src/execution/trade_executor';
import { RiskEngine } from '../src/risk/risk_engine';
import { KillSwitch } from '../src/risk/kill_switch';
import { WalletManager } from '../src/wallets/wallet_manager';
import { PaperWallet, PaperMarketData } from '../src/wallets/paper_wallet';
import { ClobFetcher, OrderBook } from '../src/data/clob_fetcher';
import { OrderbookStream } from '../src/data/orderbook_stream';
import { AppConfig, MarketData, WalletConfig } from '../src/types';

/* ── Resolution settlement sweep (OWNER EXIT LAW 2026-11-14) ──
   Hold-to-resolution needs someone to PAY the position out when the market
   resolves. These tests pin the whole chain: gamma closed+pinned row →
   Engine.resolutionWinner → PaperWallet.settleResolved → strategy hook. */

const walletConfig: WalletConfig = { id: 'w1', mode: 'PAPER', strategy: 'copy_trade', capital: 1000 };

const book: OrderBook = {
  asks: [{ price: 0.5, size: 100 }],
  bids: [{ price: 0.5, size: 100 }],
};

const openMarket: MarketData = {
  marketId: 'mkt-1',
  question: 'Will X happen?',
  slug: 'will-x-happen',
  outcomes: ['Yes', 'No'],
  outcomePrices: [0.6, 0.4],
  clobTokenIds: ['tok-yes', 'tok-no'],
  midPrice: 0.6,
  bid: 0.59,
  ask: 0.61,
  spread: 0.02,
  volume24h: 1000,
  liquidity: 5000,
  timestamp: Date.now(),
};

function resolvedMarket(winner: 'YES' | 'NO'): MarketData {
  return { ...openMarket, outcomePrices: winner === 'YES' ? [1, 0] : [0, 1], closed: true };
}

const clobStub = { fetchOrderBook: async () => book } as unknown as ClobFetcher;

/** A stream whose ensureMarket always returns the given row. */
function fakeStream(market: MarketData): OrderbookStream {
  return {
    ensureMarket: async () => market,
    getMarket: () => market,
    getAllMarkets: () => [market],
  } as unknown as OrderbookStream;
}

function buildEngine(pw: PaperWallet): Engine {
  const manager = new WalletManager();
  manager.registerExternalWallet('w1', pw);
  const config: AppConfig = {
    environment: { enableLiveTrading: false },
    wallets: [{ id: 'w1', mode: 'PAPER', strategy: 'copy_trade', capital: 1000 }],
    strategyConfig: { copy_trade: { whale_addresses: [], poll_interval_seconds: 0 } },
    polymarket: { gammaApi: 'http://gamma.test', clobApi: 'http://clob.test' },
  };
  return new Engine(
    config,
    manager,
    new OrderRouter(manager, new RiskEngine(new KillSwitch()), new TradeExecutor()),
    clobStub,
  );
}

function swapStream(engine: Engine, stream: OrderbookStream): void {
  Object.defineProperty(engine, 'stream', { value: stream });
}

describe('Engine.resolutionWinner — closed + pinned prices only, never a guess', () => {
  it('YES wins when closed and pinned [1, 0]', () => {
    expect(Engine.resolutionWinner(resolvedMarket('YES'))).toBe('YES');
  });

  it('NO wins when closed and pinned [0, 1]', () => {
    expect(Engine.resolutionWinner(resolvedMarket('NO'))).toBe('NO');
  });

  it('an open market is never resolved, even at extreme prices', () => {
    expect(Engine.resolutionWinner({ ...openMarket, outcomePrices: [0.995, 0.005] })).toBeUndefined();
  });

  it('a closed market WITHOUT pinned prices is not settled (no guessing)', () => {
    expect(Engine.resolutionWinner({ ...openMarket, closed: true })).toBeUndefined();
  });
});

describe('Engine settlement sweep — redeems resolved PAPER positions', () => {
  it('credits a WON position $1.00/share through the sweep', async () => {
    const data: PaperMarketData = {
      stream: fakeStream(openMarket),
      clobFetcher: clobStub,
    };
    const pw = new PaperWallet(walletConfig, 'copy_trade', () => data);
    await pw.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.6, size: 10 }); // fills @ 0.5

    const engine = buildEngine(pw);
    await engine.initialize();
    swapStream(engine, fakeStream(resolvedMarket('YES')));

    await (engine as unknown as { settleResolvedPositions(): Promise<void> }).settleResolvedPositions();

    const s = pw.getState();
    expect(s.openPositions).toHaveLength(0);
    expect(s.availableBalance).toBeCloseTo(1000 - 5 + 10, 6); // buy @0.5, redeem @1.0
    expect(s.realizedPnl).toBeCloseTo(5, 6);
  });

  it('redeems a LOST position at $0 and removes it', async () => {
    const data: PaperMarketData = { stream: fakeStream(openMarket), clobFetcher: clobStub };
    const pw = new PaperWallet(walletConfig, 'copy_trade', () => data);
    await pw.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.6, size: 10 });

    const engine = buildEngine(pw);
    await engine.initialize();
    swapStream(engine, fakeStream(resolvedMarket('NO')));

    await (engine as unknown as { settleResolvedPositions(): Promise<void> }).settleResolvedPositions();

    const s = pw.getState();
    expect(s.openPositions).toHaveLength(0);
    expect(s.availableBalance).toBeCloseTo(995, 6); // the buy cost is the whole loss
    expect(s.realizedPnl).toBeCloseTo(-5, 6);
  });

  it('touches nothing while the market is still open', async () => {
    const data: PaperMarketData = { stream: fakeStream(openMarket), clobFetcher: clobStub };
    const pw = new PaperWallet(walletConfig, 'copy_trade', () => data);
    await pw.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.6, size: 10 });
    const before = pw.getState();

    const engine = buildEngine(pw);
    await engine.initialize();
    swapStream(engine, fakeStream(openMarket)); // still trading

    await (engine as unknown as { settleResolvedPositions(): Promise<void> }).settleResolvedPositions();

    expect(pw.getState().openPositions).toHaveLength(1);
    expect(pw.getState().availableBalance).toBeCloseTo(before.availableBalance, 6);
  });
});
