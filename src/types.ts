/** 'LIVE_LANE' = budget sub-allocation ("lane") on an existing LIVE account wallet. */
export type TradingMode = 'LIVE' | 'PAPER' | 'LIVE_LANE';

export interface RiskLimits {
  maxPositionSize: number;
  maxExposurePerMarket: number;
  maxDailyLoss: number;
  maxOpenTrades: number;
  maxDrawdown: number;
}

export interface WalletConfig {
  id: string;
  mode: TradingMode;
  strategy: string;
  capital: number;
  riskLimits?: Partial<RiskLimits>;
}

export interface EnvironmentConfig {
  enableLiveTrading: boolean;
}

export interface PolymarketConfig {
  gammaApi: string;
  clobApi: string;
}

export interface StrategyConfigMap {
  [strategyName: string]: Record<string, unknown> | undefined;
}

export interface AppConfig {
  environment: EnvironmentConfig;
  wallets: WalletConfig[];
  strategyConfig: StrategyConfigMap;
  polymarket: PolymarketConfig;
}

export type OrderSide = 'BUY' | 'SELL';
export type OrderOutcome = 'YES' | 'NO';
/**
 * Time-in-force. FOK (or omitted) = taker-only, the legacy engine behavior:
 * whatever does not cross the live book immediately dies. GTC = maker-
 * capable: unfilled size RESTS on the PAPER wallet's simulated book and is
 * filled as a MAKER (its own limit price, zero fee) when the live book
 * crosses it. Only strategies that quote passively (market_making) set it.
 */
export type TimeInForce = 'FOK' | 'GTC';

export interface OrderRequest {
  walletId: string;
  marketId: string;
  outcome: OrderOutcome;
  side: OrderSide;
  price: number;
  size: number;
  strategy: string;
  /** Optional; FOK/omitted = immediate taker-only execution. */
  timeInForce?: TimeInForce;
}

export interface OrderFill {
  orderId: string;
  marketId: string;
  outcome: OrderOutcome;
  side: OrderSide;
  price: number;
  size: number;
  fee: number;
  feeAsset: 'USDC' | 'SHARES';
  timestamp: number;
}

export interface MarketData {
  marketId: string;
  question: string;
  slug: string;
  outcomes: string[];
  outcomePrices: number[];
  clobTokenIds: string[];
  midPrice: number;
  bid: number;
  ask: number;
  spread: number;
  volume24h: number;
  liquidity: number;
  timestamp: number;
  /** ISO-8601 end / resolution date from Gamma (may be absent) */
  endDate?: string;
  /** Gamma `closed` — trading closed on this market (resolution at/near). */
  closed?: boolean;
  /** Gamma event ID – used for correlation / cluster grouping */
  eventId?: string;
  /** Gamma event slug – human-readable event identifier */
  eventSlug?: string;
  /** Series slug for recurring events (e.g. "nba-2026") */
  seriesSlug?: string;
  /** 1-day price change reported by Gamma */
  oneDayPriceChange?: number;
  /** 1-week price change reported by Gamma */
  oneWeekPriceChange?: number;
  /** Gamma fee schedule: taker fee = C × feeRate × (p(1−p))^feeExponent, USDC */
  feeRate?: number;
  feeExponent?: number;
}

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   Convergence strategy configuration
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

export interface ConvergenceConfig {
  enabled: boolean;
  /* ── Market selection filters ── */
  min_liquidity_usd: number;
  min_prob: number;
  max_prob: number;
  max_spread_bps: number;
  max_days_to_resolution: number;
  spike_pct: number;
  spike_lookback_minutes: number;
  min_depth_usd_within_1pct: number;
  min_imbalance: number;
  flow_lookback_minutes: number;
  min_net_buy_flow_usd: number;
  max_correlated_exposure_pct: number;
  /* ── Position sizing ── */
  base_risk_pct: number;
  max_position_usd_per_market: number;
  max_total_open_positions: number;
  /* ── Entry ── */
  ttl_seconds: number;
  allow_take_on_momentum: boolean;
  /* ── Exit — OWNER LAW 2026-11-14: NO TP/SL/time-exit keys. Positions
     ride to resolution (engine settlement sweep redeems). ── */
  /* ── Risk ── */
  max_daily_loss_pct: number;
  max_weekly_drawdown_pct: number;
  max_market_mle_pct: number;
  max_total_mle_pct: number;
  max_orders_per_minute: number;
  max_cancel_rate: number;
}

export interface Signal {
  marketId: string;
  outcome: OrderOutcome;
  side: OrderSide;
  confidence: number;
  edge: number;
}

export interface Position {
  marketId: string;
  outcome: OrderOutcome;
  size: number;
  avgPrice: number;
  realizedPnl: number;
}

export interface WalletState {
  walletId: string;
  mode: TradingMode;
  assignedStrategy: string;
  capitalAllocated: number;
  availableBalance: number;
  openPositions: Position[];
  realizedPnl: number;
  riskLimits: RiskLimits;
  /** LIVE only: last exchange-reported USD buying power (undefined = never synced). */
  exchangeUsd?: number;
  /** LIVE only: true once the exchange has answered at least one balance request. */
  exchangeSynced?: boolean;
  /** LIVE only: last exchange sync error (cleared on success) - surfaced in the UI. */
  exchangeError?: string;
}

export interface TradeRecord {
  orderId: string;
  walletId: string;
  marketId: string;
  outcome: OrderOutcome;
  side: OrderSide;
  price: number;
  size: number;
  cost: number;
  fee: number;
  feeAsset: 'USDC' | 'SHARES';
  realizedPnl: number;
  cumulativePnl: number;
  balanceAfter: number;
  timestamp: number;
}
