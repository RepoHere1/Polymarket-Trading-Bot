import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { CopyTradeStrategy, DEFAULT_COPY_TRADE_CONFIG, CopyTradeConfig, syncTrackedWhalesIntoCopyTrade } from '../src/strategies/copy_trading/copy_trade_strategy';
import { MarketData, WalletState } from '../src/types';

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   Helpers
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

const WHALE_A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const WHALE_B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function mkMarket(overrides: Partial<MarketData> = {}): MarketData {
  return {
    marketId: 'mkt-1',
    question: 'Will X happen?',
    slug: 'will-x-happen',
    outcomes: ['Yes', 'No'],
    outcomePrices: [0.60, 0.40],
    clobTokenIds: ['tok-1', 'tok-2'],
    midPrice: 0.60,
    bid: 0.59,
    ask: 0.61,
    spread: 0.02,
    volume24h: 20_000,
    liquidity: 5_000,
    timestamp: Date.now(),
    ...overrides,
  };
}

function mkWallet(overrides: Partial<WalletState> = {}): WalletState {
  return {
    walletId: 'paper_copy_trade',
    mode: 'PAPER',
    assignedStrategy: 'copy_trade',
    capitalAllocated: 10_000,
    availableBalance: 10_000,
    openPositions: [],
    realizedPnl: 0,
    riskLimits: {
      maxPositionSize: 500,
      maxExposurePerMarket: 500,
      maxDailyLoss: 500,
      maxOpenTrades: 30,
      maxDrawdown: 0.15,
    },
    ...overrides,
  };
}

describe('syncTrackedWhalesIntoCopyTrade — whale tracker → copy bridge', () => {
  it('adds tracked whales to every instance, skips duplicates and blanks, is idempotent', () => {
    const a = new CopyTradeStrategy();
    const b = new CopyTradeStrategy();
    a.initialize({ wallet: mkWallet(), config: {} });
    b.initialize({ wallet: mkWallet(), config: {} });

    const added = syncTrackedWhalesIntoCopyTrade([a, b], [WHALE_A.toUpperCase(), '  ', WHALE_B]);
    expect(added).toBe(4); // 2 whales × 2 instances

    expect(a.getWhaleAddresses().sort()).toEqual([WHALE_A, WHALE_B].sort());
    expect(b.getWhaleAddresses().length).toBe(2);

    // syncing the same whales again must add nothing
    expect(syncTrackedWhalesIntoCopyTrade([a, b], [WHALE_A, WHALE_B])).toBe(0);
    // blank entries are ignored
    expect(syncTrackedWhalesIntoCopyTrade([a], ['', '   '])).toBe(0);
  });
});

describe('CopyTradeStrategy.getWalletId — identifies its lane (whale-wiring paths skip whole-account LIVE wallets)', () => {
  it('returns the context wallet id, empty before initialize', () => {
    const s = new CopyTradeStrategy();
    expect(s.getWalletId()).toBe('');
    s.initialize({ wallet: mkWallet({ walletId: 'live_main' }), config: {} });
    expect(s.getWalletId()).toBe('live_main');
  });
});

/** Build a mock data-api v2 response for whale trades — { data, pagination }
 *  envelope with snake_case rows, the shape verified live 2026-11-11. */
function mkApiTrades(trades: Array<{
  hash?: string;
  wallet?: string;
  side?: string;
  size?: number;
  price?: number;
  timestamp?: number;
  conditionId?: string;
  outcome?: string;
}>): { data: unknown[]; pagination: { next_cursor: string | null; has_more: boolean } } {
  const rows = trades.map((t) => ({
    transaction_hash: t.hash ?? `0x${Math.random().toString(16).slice(2, 18)}`,
    proxy_wallet: t.wallet ?? WHALE_A,
    side: t.side ?? 'BUY',
    size: t.size ?? 100,
    price: t.price ?? 0.60,
    timestamp: t.timestamp ?? Math.floor(Date.now() / 1000),
    condition_id: t.conditionId ?? 'mkt-1',
    outcome: t.outcome ?? 'Yes',
    token_id: t.conditionId ?? 'mkt-1',
  }));
  return { data: rows, pagination: { next_cursor: null, has_more: false } };
}

function createStrategy(cfgOverrides: Partial<CopyTradeConfig> = {}): CopyTradeStrategy {
  const strategy = new CopyTradeStrategy();
  const config = {
    ...DEFAULT_COPY_TRADE_CONFIG,
    whale_addresses: [WHALE_A],
    ...cfgOverrides,
  };
  strategy.initialize({
    wallet: mkWallet(),
    config: config as unknown as Record<string, unknown>,
  });
  return strategy;
}

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   Mock fetch for data API calls
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => [],
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   1. INITIALISATION
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
describe('CopyTradeStrategy — Initialisation', () => {
  it('initialises with correct name', () => {
    const s = createStrategy();
    expect(s.name).toBe('copy_trade');
  });

  it('registers in strategy registry', async () => {
    const { STRATEGY_REGISTRY } = await import('../src/strategies/registry');
    expect(STRATEGY_REGISTRY.copy_trade).toBeDefined();
    const instance = new STRATEGY_REGISTRY.copy_trade();
    expect(instance.name).toBe('copy_trade');
  });

  it('uses default config when none provided', () => {
    const s = createStrategy();
    const cfg = s.getConfig();
    expect(cfg.copy_mode).toBe('mirror');
    expect(cfg.size_mode).toBe('fixed');
    expect(cfg.fixed_size).toBe(10);
    expect(cfg.max_open_positions).toBe(15);
  });

  it('overrides defaults with provided config', () => {
    const s = createStrategy({
      copy_mode: 'inverse',
      size_mode: 'proportional',
      fixed_size: 25,
      max_open_positions: 5,
    });
    const cfg = s.getConfig();
    expect(cfg.copy_mode).toBe('inverse');
    expect(cfg.size_mode).toBe('proportional');
    expect(cfg.fixed_size).toBe(25);
    expect(cfg.max_open_positions).toBe(5);
  });

  it('initialises per-whale performance trackers', () => {
    const s = createStrategy({ whale_addresses: [WHALE_A, WHALE_B] });
    const perf = s.getWhalePerformance();
    expect(perf.size).toBe(2);
    expect(perf.get(WHALE_A.toLowerCase())).toBeDefined();
    expect(perf.get(WHALE_B.toLowerCase())).toBeDefined();
  });
});

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   2. WHALE TRADE POLLING
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
describe('CopyTradeStrategy — Polling', () => {
  it('polls data API on timer (unknown whale market triggers one gamma fetch)', async () => {
    const s = createStrategy({ poll_interval_seconds: 0 });
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ side: 'BUY', size: 100, price: 0.60 }]),
    });

    await s.onTimer();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain(`user=${WHALE_A}`);
    // second call = on-demand gamma metadata for the whale's market ('mkt-1'
    // was never broadcast to this strategy)
    expect(String(fetchMock.mock.calls[1][0])).toContain('/markets?condition_ids=');
  });

  it('does not poll before interval elapses', async () => {
    const s = createStrategy({ poll_interval_seconds: 9999 });
    await s.onTimer();
    // First call always polls (lastPollAt starts at 0)
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockClear();
    await s.onTimer();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('generates signals from new whale BUY trades', async () => {
    const s = createStrategy({ poll_interval_seconds: 0 });
    s.onMarketUpdate(mkMarket());

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{
        hash: 'tx-001',
        side: 'BUY',
        size: 200,
        price: 0.60,
        conditionId: 'mkt-1',
        outcome: 'Yes',
      }]),
    });

    await s.onTimer();
    const signals = s.generateSignals();
    expect(signals.length).toBe(1);
    expect(signals[0].marketId).toBe('mkt-1');
    expect(signals[0].outcome).toBe('YES');
    expect(signals[0].side).toBe('BUY');
  });

  it('does not duplicate signals for already-seen trades', async () => {
    const s = createStrategy({ poll_interval_seconds: 0 });
    s.onMarketUpdate(mkMarket());

    const trades = mkApiTrades([{ hash: 'tx-dup', side: 'BUY' }]);
    fetchMock.mockResolvedValue({ ok: true, json: async () => trades });

    await s.onTimer();
    const sig1 = s.generateSignals();
    expect(sig1.length).toBe(1);

    // Poll again with same trade
    await s.onTimer();
    const sig2 = s.generateSignals();
    expect(sig2.length).toBe(0); // already seen
  });

  it('ignores whale SELL trades for signal generation', async () => {
    const s = createStrategy({ poll_interval_seconds: 0 });
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ side: 'SELL', size: 100 }]),
    });

    await s.onTimer();
    const signals = s.generateSignals();
    expect(signals.length).toBe(0);
  });

  it('handles API failures gracefully', async () => {
    const s = createStrategy({ poll_interval_seconds: 0 });
    fetchMock.mockRejectedValue(new Error('Network error'));

    // Should not throw
    await expect(s.onTimer()).resolves.not.toThrow();
    const signals = s.generateSignals();
    expect(signals.length).toBe(0);
  });
});

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   3. COPY MODE
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
describe('CopyTradeStrategy — Copy Modes', () => {
  it('mirrors whale direction in mirror mode', async () => {
    const s = createStrategy({ poll_interval_seconds: 0, copy_mode: 'mirror' });
    s.onMarketUpdate(mkMarket());

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ side: 'BUY', outcome: 'Yes' }]),
    });

    await s.onTimer();
    const signals = s.generateSignals();
    expect(signals[0].outcome).toBe('YES');
  });

  it('inverts whale direction in inverse mode', async () => {
    const s = createStrategy({ poll_interval_seconds: 0, copy_mode: 'inverse' });
    s.onMarketUpdate(mkMarket());

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ side: 'BUY', outcome: 'Yes' }]),
    });

    await s.onTimer();
    const signals = s.generateSignals();
    expect(signals[0].outcome).toBe('NO'); // inverted
  });
});

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   4. POSITION SIZING
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
describe('CopyTradeStrategy — Sizing', () => {
  it('sizes with fixed mode (fixed_size is USD notional → shares = $ / price)', async () => {
    const s = createStrategy({ poll_interval_seconds: 0, size_mode: 'fixed', fixed_size: 15 });
    s.onMarketUpdate(mkMarket()); // ask 0.61 — taker price

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-sz1', side: 'BUY', size: 500 }]),
    });

    await s.onTimer();
    const signals = s.generateSignals();
    const orders = s.sizePositions(signals);
    expect(orders.length).toBe(1);
    expect(orders[0].size).toBe(25); // ceil($15 / $0.61 ask) = 25 shares
    // CEIL keeps the notional at or above fixed_size (CLOB $1 minimum)
    expect(orders[0].size * orders[0].price).toBeGreaterThanOrEqual(15);
  });

  it('sizes with proportional mode', async () => {
    const s = createStrategy({
      poll_interval_seconds: 0,
      size_mode: 'proportional',
      proportional_factor: 0.10,
    });
    s.onMarketUpdate(mkMarket());

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-sz2', side: 'BUY', size: 200 }]),
    });

    await s.onTimer();
    const signals = s.generateSignals();
    const orders = s.sizePositions(signals);
    expect(orders.length).toBe(1);
    expect(orders[0].size).toBe(20); // 200 * 0.10
  });

  it('respects max_shares_per_order cap', async () => {
    const s = createStrategy({
      poll_interval_seconds: 0,
      size_mode: 'fixed',
      fixed_size: 999,
      max_shares_per_order: 25,
    });
    s.onMarketUpdate(mkMarket());

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-cap', side: 'BUY' }]),
    });

    await s.onTimer();
    const signals = s.generateSignals();
    const orders = s.sizePositions(signals);
    expect(orders[0].size).toBeLessThanOrEqual(25);
  });

  it('refuses to trade with insufficient balance', async () => {
    const s = new CopyTradeStrategy();
    s.initialize({
      wallet: mkWallet({ availableBalance: 100, capitalAllocated: 10_000 }),
      config: {
        ...DEFAULT_COPY_TRADE_CONFIG,
        whale_addresses: [WHALE_A],
        poll_interval_seconds: 0,
      } as unknown as Record<string, unknown>,
    });
    s.onMarketUpdate(mkMarket());

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-low', side: 'BUY' }]),
    });

    await s.onTimer();
    const orders = s.sizePositions(s.generateSignals());
    expect(orders.length).toBe(0); // 100 < 10000 * 0.05 = 500
  });
});

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   5. FILTERS
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
describe('CopyTradeStrategy — Filters', () => {
  it('rejects trades below min_trade_size_usd', async () => {
    const s = createStrategy({ poll_interval_seconds: 0, min_trade_size_usd: 100 });

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-small', side: 'BUY', size: 10, price: 0.50 }]), // $5
    });

    await s.onTimer();
    expect(s.generateSignals().length).toBe(0);
  });

  it('rejects trades above max_trade_size_usd', async () => {
    const s = createStrategy({ poll_interval_seconds: 0, max_trade_size_usd: 1000 });

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-huge', side: 'BUY', size: 5000, price: 0.60 }]), // $3000
    });

    await s.onTimer();
    expect(s.generateSignals().length).toBe(0);
  });

  it('rejects trades older than max_trade_age_seconds', async () => {
    const s = createStrategy({ poll_interval_seconds: 0, max_trade_age_seconds: 60 });

    const oldTimestamp = Math.floor(Date.now() / 1000) - 300; // 5 min ago
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-old', side: 'BUY', timestamp: oldTimestamp }]),
    });

    await s.onTimer();
    expect(s.generateSignals().length).toBe(0);
  });

  it('rejects blacklisted markets', async () => {
    const s = createStrategy({
      poll_interval_seconds: 0,
      blacklist_markets: ['mkt-1'],
    });

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-bl', side: 'BUY', conditionId: 'mkt-1' }]),
    });

    await s.onTimer();
    expect(s.generateSignals().length).toBe(0);
  });

  it('only trades whitelisted markets when whitelist is set', async () => {
    const s = createStrategy({
      poll_interval_seconds: 0,
      whitelist_markets: ['mkt-allowed'],
    });

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([
        { hash: 'tx-wl1', side: 'BUY', conditionId: 'mkt-1' },       // not whitelisted
        { hash: 'tx-wl2', side: 'BUY', conditionId: 'mkt-allowed' }, // whitelisted
      ]),
    });

    await s.onTimer();
    const signals = s.generateSignals();
    expect(signals.length).toBe(1);
    expect(signals[0].marketId).toBe('mkt-allowed');
  });

  it('rejects trades in markets with low liquidity', async () => {
    const s = createStrategy({ poll_interval_seconds: 0, min_market_liquidity: 10_000 });
    s.onMarketUpdate(mkMarket({ liquidity: 500 })); // below threshold

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-liq', side: 'BUY' }]),
    });

    await s.onTimer();
    const signals = s.generateSignals();
    const orders = s.sizePositions(signals);
    expect(orders.length).toBe(0);
  });
});

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   6. POSITION MANAGEMENT — EXITS (OWNER EXIT LAW 2026-11-14)
   NO stops, NO trailing, NO take-profit, NO time exits. Whale-exit
   mirror (priced at the bid) or resolution settlement — nothing else.
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
describe('CopyTradeStrategy — Exit Logic (owner law: hold to resolution)', () => {
  async function setupWithPosition(cfgOverrides: Partial<CopyTradeConfig> = {}): Promise<CopyTradeStrategy> {
    const s = createStrategy({ poll_interval_seconds: 0, ...cfgOverrides });
    s.onMarketUpdate(mkMarket());

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-pos', side: 'BUY', conditionId: 'mkt-1' }]),
    });

    await s.onTimer();
    const signals = s.generateSignals();
    const orders = s.sizePositions(signals);
    expect(orders.length).toBe(1);

    // Simulate fill
    s.notifyFill(orders[0]);
    expect(s.getPositions().size).toBe(1);

    return s;
  }

  it('rides a massive winner — NO take-profit exit (owner law)', async () => {
    const s = await setupWithPosition();

    // +55% from the 0.61 entry — the old TP at +1.5% sold exactly this
    s.onMarketUpdate(mkMarket({ outcomePrices: [0.95, 0.05], bid: 0.94, ask: 0.96 }));
    s.managePositions();
    expect(s.drainExitOrders().length).toBe(0);  // no sell, no matter the profit
    expect(s.getPositions().size).toBe(1);       // the winner keeps riding to resolution
  });

  it('holds through a collapse — NO stop loss, NO trailing stop (owner law)', async () => {
    const s = await setupWithPosition();

    // −75% from entry — the old SL/trailing liquidated exactly this
    s.onMarketUpdate(mkMarket({ outcomePrices: [0.15, 0.85], bid: 0.14, ask: 0.16 }));
    s.managePositions();
    expect(s.drainExitOrders().length).toBe(0);  // no mechanical exit, ever
    expect(s.getPositions().size).toBe(1);
  });

  it('holds past any age — NO time exit (owner law)', async () => {
    const s = await setupWithPosition();

    await new Promise((r) => setTimeout(r, 30)); // any age — time exits are banned
    s.onMarketUpdate(mkMarket());
    s.managePositions();
    expect(s.drainExitOrders().length).toBe(0);
    expect(s.getPositions().size).toBe(1);
  });

  it('exits ONLY when the whale exits — SELL priced at the bid so it actually crosses', async () => {
    const s = await setupWithPosition({ exit_on_whale_exit: true });

    // Simulate whale sell in same market
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{
        hash: 'tx-exit',
        side: 'SELL',
        conditionId: 'mkt-1',
        wallet: WHALE_A,
      }]),
    });
    await s.onTimer();

    s.onMarketUpdate(mkMarket()); // bid 0.59 / ask 0.61
    s.managePositions();
    const exits = s.drainExitOrders();
    expect(exits.length).toBe(1);
    expect(exits[0].side).toBe('SELL');
    expect(exits[0].price).toBe(0.59);   // the bid — a mark-priced SELL silently no-fills and strands shares
    expect(s.getPositions().size).toBe(1); // retained until the SELL actually fills
  });

  it('prices the whale-exit mirror for a NO position at 1 − ask', async () => {
    // Whale buys NO → copy holds NO; NO's honest taker exit = 1 − YES ask
    const s = createStrategy({ poll_interval_seconds: 0 });
    s.onMarketUpdate(mkMarket());

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-no', side: 'BUY', conditionId: 'mkt-1', outcome: 'No' }]),
    });
    await s.onTimer();
    const orders = s.sizePositions(s.generateSignals());
    expect(orders.length).toBe(1);
    expect(orders[0].outcome).toBe('NO');
    s.notifyFill(orders[0]);

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-no-exit', side: 'SELL', conditionId: 'mkt-1', outcome: 'No', wallet: WHALE_A }]),
    });
    await s.onTimer();

    s.onMarketUpdate(mkMarket()); // YES ask 0.61 → NO exit = 0.39
    s.managePositions();
    const exits = s.drainExitOrders();
    expect(exits.length).toBe(1);
    expect(exits[0].outcome).toBe('NO');
    expect(exits[0].price).toBeCloseTo(1 - 0.61, 4);
  });

  it('re-queues an unfilled whale-exit sell at the FRESH bid next tick (no orphaned shares)', async () => {
    const s = await setupWithPosition({ exit_on_whale_exit: true });

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-exit2', side: 'SELL', conditionId: 'mkt-1', wallet: WHALE_A }]),
    });
    await s.onTimer();

    s.onMarketUpdate(mkMarket());
    s.managePositions();
    expect(s.drainExitOrders().length).toBe(1); // first attempt (no fill in this test)

    s.onMarketUpdate(mkMarket({ bid: 0.55, ask: 0.57, outcomePrices: [0.56, 0.44] }));
    s.managePositions();
    const retry = s.drainExitOrders();
    expect(retry.length).toBe(1);      // retried, never orphaned
    expect(retry[0].price).toBe(0.55); // at the fresh bid
    expect(s.getPositions().size).toBe(1);
  });

  it('the whale-exit SELL fill closes the position and books the result against the whale', async () => {
    const s = await setupWithPosition({ exit_on_whale_exit: true });

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-exit3', side: 'SELL', conditionId: 'mkt-1', wallet: WHALE_A }]),
    });
    await s.onTimer();

    s.onMarketUpdate(mkMarket());
    s.managePositions();
    const [exit] = s.drainExitOrders();
    expect(exit).toBeDefined();

    // Engine reports the ACTUAL fill back through notifyFill
    s.notifyFill({ ...exit, price: 0.59, size: exit.size });
    expect(s.getPositions().size).toBe(0);

    const perf = s.getWhalePerformance().get(WHALE_A.toLowerCase());
    expect(perf?.wins + perf?.losses).toBe(1); // result booked (0.61 → 0.59 = loss)
    expect(perf?.losses).toBe(1);
  });

  it('a partial whale-exit fill shrinks the position; the remainder stays managed', async () => {
    const s = await setupWithPosition({ exit_on_whale_exit: true });

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-exit4', side: 'SELL', conditionId: 'mkt-1', wallet: WHALE_A }]),
    });
    await s.onTimer();

    s.onMarketUpdate(mkMarket());
    s.managePositions();
    const [exit] = s.drainExitOrders();
    expect(exit).toBeDefined();

    s.notifyFill({ ...exit, price: 0.59, size: Math.max(1, Math.floor(exit.size / 2)) }); // half filled
    expect(s.getPositions().size).toBe(1); // remainder still tracked and retried
  });

  it('RESOLUTION wins are realized at $1.00 — not sold early (owner law)', async () => {
    const s = await setupWithPosition();

    // Entry YES @ 0.61; market resolves YES → +64% realized at redemption
    s.onMarketResolved('mkt-1', 'YES');
    expect(s.getPositions().size).toBe(0);

    const perf = s.getWhalePerformance().get(WHALE_A.toLowerCase());
    expect(perf?.wins).toBe(1);
    expect(perf?.losses).toBe(0);
    expect(perf?.totalPnlBps).toBeGreaterThan(6000); // (1 − 0.61)/0.61 ≈ +6393 bps — the REAL winner's payoff
  });

  it('RESOLUTION losses are booked at $0 without ever having sold the dip', async () => {
    const s = await setupWithPosition();

    // Price collapses mid-hold — the law forbids selling it; then it resolves NO
    s.onMarketUpdate(mkMarket({ outcomePrices: [0.10, 0.90], bid: 0.09, ask: 0.11 }));
    s.managePositions();
    expect(s.drainExitOrders().length).toBe(0);

    s.onMarketResolved('mkt-1', 'NO');
    expect(s.getPositions().size).toBe(0);
    const perf = s.getWhalePerformance().get(WHALE_A.toLowerCase());
    expect(perf?.losses).toBe(1);
    expect(perf?.totalPnlBps).toBeLessThanOrEqual(-10000); // −100% — the honest binary outcome
  });

  it('does not exit when whale exit detection is disabled', async () => {
    const s = await setupWithPosition({ exit_on_whale_exit: false });

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-noexit', side: 'SELL', conditionId: 'mkt-1' }]),
    });
    await s.onTimer();

    s.onMarketUpdate(mkMarket());
    s.managePositions();
    const exits = s.drainExitOrders();
    expect(exits.length).toBe(0); // pure hold-to-resolution lane
  });
});

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   7. RISK MANAGEMENT
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
describe('CopyTradeStrategy — Risk Management', () => {
  it('respects max_open_positions', async () => {
    const s = createStrategy({
      poll_interval_seconds: 0,
      max_open_positions: 1,
    });
    s.onMarketUpdate(mkMarket({ marketId: 'mkt-1' }));
    s.onMarketUpdate(mkMarket({ marketId: 'mkt-2' }));

    // First trade
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-r1', side: 'BUY', conditionId: 'mkt-1' }]),
    });
    await s.onTimer();
    const orders1 = s.sizePositions(s.generateSignals());
    expect(orders1.length).toBe(1);
    s.notifyFill(orders1[0]);

    // Second trade — should be rejected (at capacity)
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-r2', side: 'BUY', conditionId: 'mkt-2' }]),
    });
    await s.onTimer();
    const orders2 = s.sizePositions(s.generateSignals());
    expect(orders2.length).toBe(0);
  });

  it('respects max_daily_volume_usd', async () => {
    const s = createStrategy({
      poll_interval_seconds: 0,
      max_daily_volume_usd: 10, // very low
      fixed_size: 100,
    });
    s.onMarketUpdate(mkMarket());

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-vol', side: 'BUY' }]),
    });

    await s.onTimer();
    const orders = s.sizePositions(s.generateSignals());
    expect(orders.length).toBe(0); // 100 * 0.60 = $60 > $10 daily cap
  });

  it('tracks per-whale performance', async () => {
    const s = createStrategy({ poll_interval_seconds: 0 });
    s.onMarketUpdate(mkMarket());

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-perf', side: 'BUY' }]),
    });

    await s.onTimer();
    const orders = s.sizePositions(s.generateSignals());
    s.notifyFill(orders[0]);

    const perf = s.getWhalePerformance().get(WHALE_A.toLowerCase());
    expect(perf?.tradesCopied).toBe(1);
  });

  it('pauses whale after consecutive losses', async () => {
    const s = createStrategy({
      poll_interval_seconds: 0,
      max_consecutive_losses: 2,
      cooldown_after_loss_seconds: 999,
    });

    // Two copied positions that both resolve AGAINST the whale — the only
    // honest loss path now that mechanical exits are banned (owner law)
    for (let i = 0; i < 2; i++) {
      const mktId = `mkt-loss-${i}`;
      s.onMarketUpdate(mkMarket({ marketId: mktId }));
      fetchMock.mockResolvedValue({
        ok: true,
        json: async () => mkApiTrades([{
          hash: `tx-loss-${i}`,
          side: 'BUY',
          conditionId: mktId,
        }]),
      });
      await s.onTimer();
      const orders = s.sizePositions(s.generateSignals());
      if (orders.length > 0) {
        s.notifyFill(orders[0]);
        // Whale bought YES, market resolved NO → full loss at redemption
        s.onMarketResolved(mktId, 'NO');
      }
    }

    const perf = s.getWhalePerformance().get(WHALE_A.toLowerCase());
    expect(perf?.consecutiveLosses).toBe(2);
    expect(perf!.pausedUntil).toBeGreaterThan(Date.now());
  });

  it('reports stats correctly', async () => {
    const s = createStrategy({ poll_interval_seconds: 0 });
    s.onMarketUpdate(mkMarket());

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-stat', side: 'BUY' }]),
    });

    await s.onTimer();
    const orders = s.sizePositions(s.generateSignals());
    s.notifyFill(orders[0]);

    const stats = s.getStats();
    expect(stats.totalCopied).toBe(1);
    expect(stats.openPositions).toBe(1);
    expect(stats.drawdownPaused).toBe(false);
  });
});

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   8. MULTI-WHALE SUPPORT
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
describe('CopyTradeStrategy — Multi-Whale', () => {
  it('follows multiple whales', async () => {
    const s = createStrategy({
      whale_addresses: [WHALE_A, WHALE_B],
      poll_interval_seconds: 0,
    });
    s.onMarketUpdate(mkMarket({ marketId: 'mkt-a' }));
    s.onMarketUpdate(mkMarket({ marketId: 'mkt-b' }));

    let callCount = 0;
    fetchMock.mockImplementation(async (url: string) => {
      callCount++;
      if (url.includes(WHALE_A)) {
        return { ok: true, json: async () => mkApiTrades([{ hash: 'tx-a', side: 'BUY', conditionId: 'mkt-a', wallet: WHALE_A }]) };
      }
      return { ok: true, json: async () => mkApiTrades([{ hash: 'tx-b', side: 'BUY', conditionId: 'mkt-b', wallet: WHALE_B }]) };
    });

    await s.onTimer();
    const signals = s.generateSignals();
    expect(signals.length).toBe(2);
    expect(callCount).toBe(2); // one per whale
  });
});

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   9. EDGE CASES
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
describe('CopyTradeStrategy — Edge Cases', () => {
  it('handles empty whale_addresses gracefully', async () => {
    const s = createStrategy({ whale_addresses: [], poll_interval_seconds: 0 });
    await s.onTimer();
    expect(s.generateSignals().length).toBe(0);
  });

  it('handles non-ok API response', async () => {
    const s = createStrategy({ poll_interval_seconds: 0 });
    fetchMock.mockResolvedValue({ ok: false, status: 500 });

    await s.onTimer();
    expect(s.generateSignals().length).toBe(0);
  });

  it('prunes seen-trade IDs when set grows large', async () => {
    const s = createStrategy({ poll_interval_seconds: 0 });

    // Manually add 10001 seen IDs
    for (let i = 0; i < 10_001; i++) {
      (s as unknown as { seenTradeIds: Set<string> }).seenTradeIds.add(`tx-${i}`);
    }
    expect((s as unknown as { seenTradeIds: Set<string> }).seenTradeIds.size).toBe(10_001);

    fetchMock.mockResolvedValue({ ok: true, json: async () => [] });
    await s.onTimer();

    // Should have been pruned to ~5000
    expect((s as unknown as { seenTradeIds: Set<string> }).seenTradeIds.size).toBeLessThanOrEqual(5_001);
  });

  it('shuts down cleanly', () => {
    const s = createStrategy();
    expect(() => s.shutdown()).not.toThrow();
  });
});

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   10. ROTATING POLL WINDOW (shared data-API budget)
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
describe('CopyTradeStrategy — Rotating poll window', () => {
  const WHALE_C = '0xcccccccccccccccccccccccccccccccccccccccc';
  const WHALE_D = '0xdddddddddddddddddddddddddddddddddddddddd';
  const WHALE_E = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

  function emptyPage(): { data: unknown[]; pagination: { next_cursor: null; has_more: boolean } } {
    return { data: [], pagination: { next_cursor: null, has_more: false } };
  }

  it('covers the universe across ticks in windows, then wraps', async () => {
    const s = createStrategy({
      whale_addresses: [WHALE_A, WHALE_B, WHALE_C, WHALE_D, WHALE_E],
      max_polls_per_tick: 2,
      poll_interval_seconds: 0,
    });
    fetchMock.mockResolvedValue({ ok: true, json: async () => emptyPage() });

    await s.onTimer(); // window 1: A, B
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toContain(`user=${WHALE_A}`);
    expect(String(fetchMock.mock.calls[1][0])).toContain(`user=${WHALE_B}`);
    fetchMock.mockClear();

    await s.onTimer(); // window 2: C, D
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toContain(`user=${WHALE_C}`);
    expect(String(fetchMock.mock.calls[1][0])).toContain(`user=${WHALE_D}`);
    fetchMock.mockClear();

    await s.onTimer(); // window 3: E, then wraps to A within the tick
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toContain(`user=${WHALE_E}`);
    expect(String(fetchMock.mock.calls[1][0])).toContain(`user=${WHALE_A}`);
    fetchMock.mockClear();

    await s.onTimer(); // window 4 continues the rotation: B, C
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toContain(`user=${WHALE_B}`);
    expect(String(fetchMock.mock.calls[1][0])).toContain(`user=${WHALE_C}`);
  });

  it('max_polls_per_tick <= 0 disables rotation (polls every whale each tick)', async () => {
    const s = createStrategy({
      whale_addresses: [WHALE_A, WHALE_B],
      max_polls_per_tick: 0,
      poll_interval_seconds: 0,
    });
    fetchMock.mockResolvedValue({ ok: true, json: async () => emptyPage() });

    await s.onTimer();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('cap larger than the universe polls everything in one tick', async () => {
    const s = createStrategy({
      whale_addresses: [WHALE_A, WHALE_B],
      max_polls_per_tick: 25,
      poll_interval_seconds: 0,
    });
    fetchMock.mockResolvedValue({ ok: true, json: async () => emptyPage() });

    await s.onTimer();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   11. SMALL-LANE VIABILITY — $5 lanes must be able to copy at all
   (old defaults: fixed_size treated as SHARES + 5% capital cap =
   $0.25/trade on $5 → every signal died in sizing, lanes NEVER traded)
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
describe('CopyTradeStrategy — Small-lane viability', () => {
  it('a $5 lane with default caps can still afford a copy order', async () => {
    const s = new CopyTradeStrategy();
    s.initialize({
      wallet: mkWallet({ capitalAllocated: 5, availableBalance: 5 }),
      config: {
        ...DEFAULT_COPY_TRADE_CONFIG,
        whale_addresses: [WHALE_A],
        poll_interval_seconds: 0,
      } as unknown as Record<string, unknown>,
    });
    s.onMarketUpdate(mkMarket()); // price 0.60, liquidity 5k, volume 20k

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-small1', side: 'BUY', size: 1000, price: 0.60 }]),
    });

    await s.onTimer();
    const orders = s.sizePositions(s.generateSignals());
    expect(orders.length).toBe(1);
    // 20% of $5 = $1 cap → floor($1 / $0.61 ask) = 1 share = $0.61 — affordable
    expect(orders[0].size).toBe(1);
    expect(orders[0].size * orders[0].price).toBeCloseTo(0.61, 5);
  });

  it('fixed mode CEILs shares so the notional clears the $1 CLOB minimum when caps allow', async () => {
    const s = new CopyTradeStrategy();
    s.initialize({
      wallet: mkWallet({ capitalAllocated: 100, availableBalance: 100 }),
      config: {
        ...DEFAULT_COPY_TRADE_CONFIG,
        whale_addresses: [WHALE_A],
        poll_interval_seconds: 0,
        fixed_size: 1,
      } as unknown as Record<string, unknown>,
    });
    s.onMarketUpdate(mkMarket({
      outcomePrices: [0.075, 0.925],
      midPrice: 0.075,
      bid: 0.07,
      ask: 0.08,
    }));

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => mkApiTrades([{ hash: 'tx-ceil1', side: 'BUY', size: 1500, price: 0.075 }]),
    });

    await s.onTimer();
    const orders = s.sizePositions(s.generateSignals());
    expect(orders.length).toBe(1);
    // taker ask 0.08 → ceil($1 / $0.08) = 13 shares → $1.04 notional ≥ $1
    expect(orders[0].size).toBe(13);
    expect(orders[0].size * orders[0].price).toBeGreaterThanOrEqual(1);
  });
});

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   12. ON-DEMAND GAMMA MARKET FETCH — whale markets outside the
   engine's broadcast set must still be sizeable (real data or nothing)
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
describe('CopyTradeStrategy — On-demand gamma market fetch', () => {
  it('fetches an unknown whale market from gamma and sizes on it', async () => {
    const s = createStrategy({ poll_interval_seconds: 0 });
    // NOTE: no onMarketUpdate for 'mkt-gamma' — it must come from gamma.

    fetchMock.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.includes('/v2/trades')) {
        return {
          ok: true,
          json: async () => mkApiTrades([{ hash: 'tx-g1', side: 'BUY', size: 2000, price: 0.25, conditionId: 'mkt-gamma' }]),
        };
      }
      if (url.includes('/markets?condition_ids=')) {
        return {
          ok: true,
          json: async () => ([{
            conditionId: 'mkt-gamma',
            question: 'Will gamma test pass?',
            slug: 'will-gamma-test-pass',
            outcomes: JSON.stringify(['Yes', 'No']),
            outcomePrices: JSON.stringify(['0.25', '0.75']),
            clobTokenIds: JSON.stringify(['tok-g-yes', 'tok-g-no']),
            bestBid: 0.24,
            bestAsk: 0.26,
            volume24hr: 50_000,
            liquidityNum: 10_000,
          }]),
        };
      }
      return { ok: true, json: async () => ({ data: [], pagination: { next_cursor: null, has_more: false } }) };
    });

    await s.onTimer();
    // let the fire-and-forget gamma fetch settle
    await new Promise((r) => setTimeout(r, 25));

    const orders = s.sizePositions(s.generateSignals());
    expect(orders.length).toBe(1);
    expect(orders[0].marketId).toBe('mkt-gamma');
    expect(orders[0].price).toBeCloseTo(0.26, 4); // taker ask, not the 0.25 mid
    expect(orders[0].size).toBe(39); // ceil($10 notional / $0.26 ask)
  });

  it('never fabricates a market when gamma returns nothing usable', async () => {
    const s = createStrategy({ poll_interval_seconds: 0 });

    fetchMock.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.includes('/v2/trades')) {
        return {
          ok: true,
          json: async () => mkApiTrades([{ hash: 'tx-g2', side: 'BUY', size: 2000, price: 0.4, conditionId: 'mkt-ghost' }]),
        };
      }
      if (url.includes('/markets?condition_ids=')) {
        return { ok: true, json: async () => [] }; // gamma knows nothing
      }
      return { ok: true, json: async () => ({ data: [], pagination: { next_cursor: null, has_more: false } }) };
    });

    await s.onTimer();
    await new Promise((r) => setTimeout(r, 25));

    const orders = s.sizePositions(s.generateSignals());
    expect(orders.length).toBe(0); // no real market data → no trade, ever
  });
});
