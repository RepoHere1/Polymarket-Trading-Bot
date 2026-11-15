import { describe, it, expect } from 'vitest';
import { PaperWallet, PaperMarketData } from '../src/wallets/paper_wallet';
import { OrderBook, ClobFetcher } from '../src/data/clob_fetcher';
import { OrderbookStream } from '../src/data/orderbook_stream';
import { MarketData, WalletConfig } from '../src/types';

const config: WalletConfig = { id: 'paper_test', mode: 'PAPER', strategy: 'test', capital: 1000 };

const market = {
  marketId: 'mkt-1',
  clobTokenIds: ['yes-token', 'no-token'],
  feeRate: 0,
  feeExponent: 0,
} as unknown as MarketData;

const book: OrderBook = {
  asks: [
    { price: 0.5, size: 10 },
    { price: 0.6, size: 10 },
  ],
  bids: [
    { price: 0.5, size: 10 },
    { price: 0.4, size: 10 },
  ],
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
  return new PaperWallet(config, 'test', () => data);
}

describe('PaperWallet (real book fills)', () => {
  it('fills a BUY at book VWAP and charges the taker fee in USDC', async () => {
    const feeMarket = { ...market, feeRate: 0.07, feeExponent: 1 } as unknown as MarketData;
    const w = wallet(dataFor(book, feeMarket));
    const fill = await w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.6, size: 10 });
    expect(fill?.price).toBeCloseTo(0.5, 10);
    expect(fill?.fee).toBeCloseTo(0.175, 10);
    const s = w.getState();
    expect(s.availableBalance).toBeCloseTo(1000 - 5 - 0.175, 6);
    expect(s.realizedPnl).toBeCloseTo(-0.175, 6);
    expect(s.openPositions[0]?.size).toBe(10);
  });

  it('refuses to sell shares it does not hold (no phantom cash)', async () => {
    const w = wallet(dataFor(book));
    const fill = await w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'SELL', price: 0.4, size: 50 });
    expect(fill).toBeNull();
    expect(w.getState().availableBalance).toBe(1000);
    expect(w.getTradeHistory()).toHaveLength(0);
  });

  it('clamps a SELL to held shares and books realized PnL', async () => {
    const richBook: OrderBook = {
      asks: [{ price: 0.5, size: 100 }],
      bids: [{ price: 0.55, size: 100 }],
    };
    const w = wallet(dataFor(richBook));
    await w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.5, size: 10 });
    const sell = await w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'SELL', price: 0.4, size: 50 });
    expect(sell?.size).toBe(10);
    const s = w.getState();
    expect(s.openPositions).toHaveLength(0);
    expect(s.realizedPnl).toBeCloseTo(0.5, 10);
    expect(s.availableBalance).toBeCloseTo(1000.5, 10);
  });

  it('does not fill when the book does not cross the limit', async () => {
    const w = wallet(dataFor(book));
    const fill = await w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.4, size: 5 });
    expect(fill).toBeNull();
    expect(w.getState().availableBalance).toBe(1000);
  });

  it('throws instead of simulating when market data is not connected', async () => {
    const w = wallet(undefined);
    await expect(
      w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.6, size: 10 }),
    ).rejects.toThrow(/refusing to simulate/);
  });

  it('throws when the live CLOB book is unavailable', async () => {
    const w = wallet(dataFor(null));
    await expect(
      w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.6, size: 10 }),
    ).rejects.toThrow(/refusing to simulate/);
  });
});

describe('PaperWallet.settleResolved (resolution redemption — owner exit law 2026-11-14)', () => {
  it('redeems a WON position at $1.00/share with zero fee and books the PnL', async () => {
    const w = wallet(dataFor(book));
    await w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.6, size: 10 }); // fills @ 0.5
    const before = w.getState().availableBalance;

    expect(w.settleResolved('mkt-1', 'YES')).toBe(true);

    const s = w.getState();
    expect(s.openPositions).toHaveLength(0);
    expect(s.availableBalance).toBeCloseTo(before + 10, 6); // 10 shares × $1.00
    expect(s.realizedPnl).toBeCloseTo(5, 6);                // (1 − 0.5) × 10, fee 0 on both legs
    const trades = w.getTradeHistory();
    expect(trades).toHaveLength(2);
    expect(trades[1].price).toBe(1);
    expect(trades[1].fee).toBe(0);
    expect(trades[1].realizedPnl).toBeCloseTo(5, 6);
  });

  it('redeems a LOST position at $0.00 — the full cost is the loss', async () => {
    const w = wallet(dataFor(book));
    await w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.6, size: 10 }); // @ 0.5
    const before = w.getState().availableBalance;

    expect(w.settleResolved('mkt-1', 'NO')).toBe(true);

    const s = w.getState();
    expect(s.openPositions).toHaveLength(0);
    expect(s.availableBalance).toBeCloseTo(before, 6);  // nothing credited
    expect(s.realizedPnl).toBeCloseTo(-5, 6);           // (0 − 0.5) × 10
  });

  it('is a no-op for markets the wallet holds nothing in', () => {
    const w = wallet(undefined);
    expect(w.settleResolved('mkt-none', 'YES')).toBe(false);
    expect(w.getState().availableBalance).toBe(1000);
    expect(w.getTradeHistory()).toHaveLength(0);
  });

  it('does not double-settle — a second call finds no position', async () => {
    const w = wallet(dataFor(book));
    await w.placeOrder({ marketId: 'mkt-1', outcome: 'YES', side: 'BUY', price: 0.6, size: 10 });
    expect(w.settleResolved('mkt-1', 'YES')).toBe(true);
    const settled = w.getState().availableBalance;
    expect(w.settleResolved('mkt-1', 'YES')).toBe(false);
    expect(w.getState().availableBalance).toBeCloseTo(settled, 6);
    expect(w.getTradeHistory()).toHaveLength(2); // buy + exactly one settlement
  });
});

describe('PaperWallet.setBalance (dashboard override)', () => {
  it('sets the available cash balance to any explicit value', () => {
    const w = wallet(undefined);
    w.setBalance(10000);
    expect(w.getState().availableBalance).toBe(10000);
    w.setBalance(0);
    expect(w.getState().availableBalance).toBe(0);
  });

  it('rejects negative and non-finite values', () => {
    const w = wallet(undefined);
    expect(() => w.setBalance(-5)).toThrow(/finite number/);
    expect(() => w.setBalance(Number.NaN)).toThrow(/finite number/);
    expect(() => w.setBalance(Number.POSITIVE_INFINITY)).toThrow(/finite number/);
    expect(w.getState().availableBalance).toBe(1000);
  });
});
