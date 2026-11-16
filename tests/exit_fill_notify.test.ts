import { describe, it, expect } from 'vitest';
import { Engine } from '../src/core/engine';
import { OrderRouter } from '../src/execution/order_router';
import { TradeExecutor } from '../src/execution/trade_executor';
import { RiskEngine } from '../src/risk/risk_engine';
import { KillSwitch } from '../src/risk/kill_switch';
import { WalletManager } from '../src/wallets/wallet_manager';
import { StrategyInterface } from '../src/strategies/strategy_interface';
import { ClobFetcher, OrderBook } from '../src/data/clob_fetcher';
import { AppConfig, MarketData, OrderFill, OrderRequest, WalletState } from '../src/types';
import { SpreadStrategy } from '../src/strategies/market_making/spread_strategy';
import { CrossMarketArbitrageStrategy } from '../src/strategies/arbitrage/cross_market_arbitrage';
import { MispricingArbitrageStrategy } from '../src/strategies/arbitrage/mispricing_detector';
import { AiForecastStrategy } from '../src/strategies/research_ai/ai_forecast_strategy';
import { UserDefinedStrategy } from '../src/strategies/custom/user_defined_strategy';
import { FilteredHighProbConvergenceStrategy } from '../src/strategies/convergence/filtered_high_prob_convergence';

function mkMarket(overrides: Partial<MarketData> = {}): MarketData {
  return {
    marketId: 'mkt-1',
    question: 'Will X happen?',
    slug: 'will-x-happen',
    outcomes: ['Yes', 'No'],
    outcomePrices: [0.5, 0.5],
    clobTokenIds: ['tok-yes', 'tok-no'],
    midPrice: 0.5,
    bid: 0.49,
    ask: 0.51,
    spread: 0.02,
    volume24h: 50_000,
    liquidity: 20_000,
    timestamp: Date.now(),
    ...overrides,
  };
}

function mkWallet(strategy: string): WalletState {
  return {
    walletId: 'paper_' + strategy,
    mode: 'PAPER',
    assignedStrategy: strategy,
    capitalAllocated: 10_000,
    availableBalance: 10_000,
    openPositions: [],
    realizedPnl: 0,
    riskLimits: {
      maxPositionSize: 500,
      maxExposurePerMarket: 1_000,
      maxDailyLoss: 500,
      maxOpenTrades: 50,
      maxDrawdown: 0.2,
    },
  };
}

interface PlaceOrderRequest {
  marketId: string;
  outcome: 'YES' | 'NO';
  side: 'BUY' | 'SELL';
  price: number;
  size: number;
}

class RecordingWallet {
  public calls = 0;
  constructor(
    private readonly state: WalletState,
    public nextFill: OrderFill | null = null,
  ) {}
  getState(): WalletState {
    return this.state;
  }
  getTradeHistory() {
    return [];
  }
  updateBalance(): void {
    return;
  }
  async placeOrder(_request: PlaceOrderRequest): Promise<OrderFill | null> {
    this.calls++;
    return this.nextFill;
  }
}

const exitOrder: OrderRequest = {
  walletId: 'w1',
  marketId: 'mkt-1',
  outcome: 'YES',
  side: 'SELL',
  price: 0.5,
  size: 10,
  strategy: 'stub',
};

/* The engine reports the REAL fill: 6 of 10 sold @ 0.55 (request was 10 @ 0.50) */
const realSellFill: OrderFill = {
  orderId: 'f-exit',
  marketId: 'mkt-1',
  outcome: 'YES',
  side: 'SELL',
  price: 0.55,
  size: 6,
  fee: 0.01,
  feeAsset: 'USDC',
  timestamp: Date.now(),
};

function buildExitHarness(nextFill: OrderFill | null) {
  const fills: OrderRequest[] = [];
  const strategy = {
    name: 'stub',
    initialize(): void {},
    onMarketUpdate(): void {},
    onTimer(): void {},
    generateSignals() {
      return [];
    },
    sizePositions() {
      return [];
    },
    submitOrders(): void {},
    notifyFill(o: OrderRequest): void {
      fills.push(o);
    },
    managePositions(): void {},
    drainExitOrders(): OrderRequest[] {
      return [exitOrder];
    },
    shutdown(): void {},
  } as unknown as StrategyInterface;

  const wallet = new RecordingWallet(mkWallet('stub'), nextFill);
  const manager = new WalletManager();
  manager.registerExternalWallet('w1', wallet);

  const clobStub = { fetchOrderBook: async () => ({ bids: [], asks: [] }) as OrderBook } as unknown as ClobFetcher;
  const config: AppConfig = {
    environment: { enableLiveTrading: false },
    wallets: [],
    strategyConfig: {},
    polymarket: { gammaApi: 'http://gamma.test', clobApi: 'http://clob.test' },
  };

  const engine = new Engine(
    config,
    manager,
    new OrderRouter(manager, new RiskEngine(new KillSwitch()), new TradeExecutor()),
    clobStub,
  );

  const runner = { strategy, walletId: 'w1', config: {} };
  const internals = engine as unknown as {
    runners: unknown[];
    stream: { cache: Map<string, MarketData> };
    processSignals(r: unknown): Promise<void>;
  };
  internals.runners.push(runner);
  internals.stream.cache.set('mkt-1', mkMarket());

  return { wallet, fills, processSignals: () => internals.processSignals(runner) };
}

describe('Engine exit-fill notification (parity with entry fills)', () => {
  it('notifies the strategy with the ACTUAL exit fill price and size', async () => {
    const h = buildExitHarness(realSellFill);

    await h.processSignals();

    expect(h.wallet.calls).toBe(1);
    expect(h.fills.length).toBe(1);
    expect(h.fills[0].price).toBe(0.55);
    expect(h.fills[0].size).toBe(6);
    expect(h.fills[0].side).toBe('SELL');
    expect(h.fills[0].strategy).toBe('stub');
  });

  it('does NOT notify the strategy when the exit does not fill', async () => {
    const h = buildExitHarness(null);

    await h.processSignals();

    expect(h.wallet.calls).toBe(1);
    expect(h.fills.length).toBe(0);
  });
});

function invOf(s: SpreadStrategy): { yesShares: number; noShares: number; totalCost: number } {
  return (s as unknown as {
    inventory: Map<string, { yesShares: number; noShares: number; totalCost: number }>;
  }).inventory.get('mkt-1')!;
}

function spreadWithInventory(): SpreadStrategy {
  const s = new SpreadStrategy();
  s.initialize({ wallet: mkWallet('market_making'), config: {} });
  s.onMarketUpdate(mkMarket());
  s.notifyFill({
    walletId: 'paper_market_making', marketId: 'mkt-1', outcome: 'YES',
    side: 'BUY', price: 0.5, size: 100, strategy: 'market_making',
  });
  return s;
}

describe('SpreadStrategy - fill-based inventory accounting', () => {
  it('queuing an exit does NOT decrement inventory (unfilled exits stay real)', () => {
    const s = spreadWithInventory();
    s.onMarketUpdate(mkMarket({ bid: 0.4995, ask: 0.5005, spread: 0.001, midPrice: 0.5 }));
    s.managePositions();

    const exits = s.drainExitOrders();
    expect(exits.length).toBe(1);
    expect(exits[0].side).toBe('SELL');
    expect(exits[0].size).toBe(100);
    expect(invOf(s).yesShares).toBe(100);
  });

  it('the ACTUAL exit fill decrements inventory at the filled size; remainder retries', () => {
    const s = spreadWithInventory();
    s.onMarketUpdate(mkMarket({ bid: 0.4995, ask: 0.5005, spread: 0.001, midPrice: 0.5 }));
    s.managePositions();
    const [exit] = s.drainExitOrders();
    expect(exit).toBeDefined();

    s.notifyFill({ ...exit, price: 0.55, size: 60 });

    const inv = invOf(s);
    expect(inv.yesShares).toBe(40);
    expect(inv.totalCost).toBeCloseTo(50 - 0.55 * 60, 6);

    s.managePositions();
    const retry = s.drainExitOrders();
    expect(retry.length).toBe(1);
    expect(retry[0].size).toBe(40);
  });
});

function positionsOf(s: unknown): unknown[] {
  return (s as { positions?: unknown[] }).positions ?? [];
}

describe('exit-fill SELL guards - no phantom positions', () => {
  const sellFill = (strategy: string): OrderRequest => ({
    walletId: 'w', marketId: 'mkt-1', outcome: 'YES',
    side: 'SELL', price: 0.55, size: 10, strategy,
  });
  const buyFill = (strategy: string): OrderRequest => ({
    walletId: 'w', marketId: 'mkt-1', outcome: 'YES',
    side: 'BUY', price: 0.4, size: 10, strategy,
  });

  it('cross_market_arbitrage ignores SELL fills, tracks BUY fills', () => {
    const s = new CrossMarketArbitrageStrategy();
    s.initialize({ wallet: mkWallet('cross_market_arbitrage'), config: {} });
    s.notifyFill(sellFill('cross_market_arbitrage'));
    expect(positionsOf(s).length).toBe(0);
    s.notifyFill(buyFill('cross_market_arbitrage'));
    expect(positionsOf(s).length).toBe(1);
  });

  it('mispricing_arbitrage ignores SELL fills, tracks BUY fills', () => {
    const s = new MispricingArbitrageStrategy();
    s.initialize({ wallet: mkWallet('mispricing_arbitrage'), config: {} });
    s.notifyFill(sellFill('mispricing_arbitrage'));
    expect(positionsOf(s).length).toBe(0);
    s.notifyFill(buyFill('mispricing_arbitrage'));
    expect(positionsOf(s).length).toBe(1);
  });

  it('ai_forecast ignores SELL fills, tracks BUY fills', () => {
    const s = new AiForecastStrategy();
    s.initialize({ wallet: mkWallet('ai_forecast'), config: {} });
    s.notifyFill(sellFill('ai_forecast'));
    expect(positionsOf(s).length).toBe(0);
    s.notifyFill(buyFill('ai_forecast'));
    expect(positionsOf(s).length).toBe(1);
  });

  it('user_defined ignores SELL fills, tracks BUY fills', () => {
    const s = new UserDefinedStrategy();
    s.initialize({ wallet: mkWallet('user_defined'), config: {} });
    s.notifyFill(sellFill('user_defined'));
    expect(positionsOf(s).length).toBe(0);
    s.notifyFill(buyFill('user_defined'));
    expect(positionsOf(s).length).toBe(1);
  });

  it('filtered_high_prob_convergence ignores SELL fills, tracks BUY fills', () => {
    const s = new FilteredHighProbConvergenceStrategy();
    s.initialize({ wallet: mkWallet('filtered_high_prob_convergence'), config: {} });
    s.notifyFill(sellFill('filtered_high_prob_convergence'));
    expect(s.getManagedPositions().length).toBe(0);
    s.notifyFill(buyFill('filtered_high_prob_convergence'));
    expect(s.getManagedPositions().length).toBe(1);
  });
});
