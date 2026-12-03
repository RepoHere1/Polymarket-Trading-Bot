import http from 'http';
import path from 'path';
import { WalletManager } from '../wallets/wallet_manager';
import { polyUsaClientFactory, PolymarketWallet } from '../wallets/polymarket_wallet';
import { PaperWallet } from '../wallets/paper_wallet';
import { WalletStore, PersistedPaperWallet } from '../storage/wallet_store';
import { MarketFetcher } from '../data/market_fetcher';
import { buildDashboardPayload } from './dashboard_api';
import { listStrategies } from '../strategies/registry';
import { logger } from './logs';
import { consoleLog } from './console_log';
import type { WhaleAPI } from '../whales/whale_api';
import type { Engine } from '../core/engine';
import { CopyTradeStrategy } from '../strategies/copy_trading/copy_trade_strategy';
import { getDataApiLimiterStats } from '../data/polymarket_data_api';
import { getBrain } from '../brain/ai_brain';
import { getDashboardHtml } from './ui/dashboard_page';

/* ──────────────────────────────────────────────────────────────
   Strategy catalog — rich metadata used by the Strategies tab
   ────────────────────────────────────────────────────────────── */
interface FilterInfo {
  name: string;
  label: string;
  description: string;
  configKeys: string[];
}

interface ExitRule {
  name: string;
  description: string;
  configKeys: string[];
}

interface RiskControl {
  name: string;
  description: string;
  configKey?: string;
}

interface ConfigParam {
  key: string;
  label: string;
  type: 'number' | 'boolean' | 'string';
  default: string | number | boolean;
  unit?: string;
  description: string;
  group: string;
}

interface StrategyCatalogEntry {
  id: string;
  name: string;
  category: string;
  riskLevel: string;
  description: string;
  longDescription?: string;
  howItWorks: string[];
  parameters: Record<string, string>;
  idealFor: string;
  /** Deep-dive metadata for the detail view */
  filters?: FilterInfo[];
  entryLogic?: string[];
  exitRules?: ExitRule[];
  positionSizing?: string[];
  riskControls?: RiskControl[];
  configSchema?: ConfigParam[];
  version?: string;
  author?: string;
  tags?: string[];
}

/* ──────────────────────────────────────────────────────────────
   Wallet Detail Analytics Builder
   Computes comprehensive metrics from wallet state + trade history
   ────────────────────────────────────────────────────────────── */
import type { WalletState, TradeRecord } from '../types';

export function buildWalletDetail(wallet: WalletState, trades: TradeRecord[], marketPrices?: Map<string, number>) {
  const sorted = [...trades].sort((a, b) => a.timestamp - b.timestamp);

  /* marketPrices maps marketId → YES mid; a NO share prices at 1 − yesMid. */
  const priceOf = (marketId: string, outcome: 'YES' | 'NO'): number | undefined => {
    const yesMid = marketPrices?.get(marketId);
    if (yesMid === undefined) return undefined;
    return outcome === 'YES' ? yesMid : 1 - yesMid;
  };

  /* ── Basic stats ── */
  const totalTrades = sorted.length;
  const buyTrades = sorted.filter((t) => t.side === 'BUY');
  const sellTrades = sorted.filter((t) => t.side === 'SELL');
  /* Outcome metrics come from SELL trades only — a BUY's realized PnL is just
     its fee (always ≤ 0), so counting buys made holding wallets show 0W/30L. */
  const wins = sellTrades.filter((t) => t.realizedPnl > 0);
  const losses = sellTrades.filter((t) => t.realizedPnl < 0);
  const closedTrades = sellTrades.length;
  const winRate = closedTrades > 0 ? wins.length / closedTrades : 0;
  const avgWin = wins.length > 0 ? wins.reduce((s, t) => s + t.realizedPnl, 0) / wins.length : 0;
  const avgLoss = losses.length > 0 ? losses.reduce((s, t) => s + t.realizedPnl, 0) / losses.length : 0;
  const profitFactor = losses.length > 0 && avgLoss !== 0
    ? Math.abs(wins.reduce((s, t) => s + t.realizedPnl, 0) / losses.reduce((s, t) => s + t.realizedPnl, 0))
    : wins.length > 0 ? Infinity : 0;
  const largestWin = wins.length > 0 ? Math.max(...wins.map((t) => t.realizedPnl)) : 0;
  const largestLoss = losses.length > 0 ? Math.min(...losses.map((t) => t.realizedPnl)) : 0;

  /* ── Cumulative PnL timeline ── */
  let cumPnl = 0;
  const pnlTimeline: { ts: number; pnl: number; balance: number }[] = [];
  for (const t of sorted) {
    cumPnl += t.realizedPnl;
    pnlTimeline.push({ ts: t.timestamp, pnl: round(cumPnl), balance: round(t.balanceAfter) });
  }

  /* ── Drawdown calculation ── */
  let peak = wallet.capitalAllocated;
  let maxDrawdown = 0;
  let maxDrawdownPct = 0;
  const drawdownTimeline: { ts: number; drawdown: number; drawdownPct: number }[] = [];
  for (const pt of pnlTimeline) {
    if (pt.balance > peak) peak = pt.balance;
    const dd = peak - pt.balance;
    const ddPct = peak > 0 ? dd / peak : 0;
    if (dd > maxDrawdown) maxDrawdown = dd;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;
    drawdownTimeline.push({ ts: pt.ts, drawdown: round(dd), drawdownPct: round4(ddPct) });
  }

  /* ── Streak analysis ── */
  let currentStreak = 0;
  let longestWinStreak = 0;
  let longestLossStreak = 0;
  let ws = 0;
  let ls = 0;
  for (const t of sellTrades) {
    if (t.realizedPnl > 0) { ws++; ls = 0; longestWinStreak = Math.max(longestWinStreak, ws); }
    else if (t.realizedPnl < 0) { ls++; ws = 0; longestLossStreak = Math.max(longestLossStreak, ls); }
  }
  currentStreak = ws > 0 ? ws : -ls;

  /* ── Per-market breakdown ── */
  const byMarket = new Map<string, {
    marketId: string; trades: number; buyVol: number; sellVol: number;
    realizedPnl: number; avgEntry: number; avgExit: number;
    entryQty: number; exitQty: number; outcome: string;
  }>();
  for (const t of sorted) {
    const key = `${t.marketId}:${t.outcome}`;
    if (!byMarket.has(key)) {
      byMarket.set(key, {
        marketId: t.marketId, trades: 0, buyVol: 0, sellVol: 0,
        realizedPnl: 0, avgEntry: 0, avgExit: 0, entryQty: 0, exitQty: 0, outcome: t.outcome,
      });
    }
    const m = byMarket.get(key)!;
    m.trades++;
    m.realizedPnl += t.realizedPnl;
    if (t.side === 'BUY') {
      m.buyVol += t.cost;
      m.avgEntry = (m.avgEntry * m.entryQty + t.price * t.size) / (m.entryQty + t.size);
      m.entryQty += t.size;
    } else {
      m.sellVol += t.cost;
      m.avgExit = (m.avgExit * m.exitQty + t.price * t.size) / (m.exitQty + t.size);
      m.exitQty += t.size;
    }
  }
  const marketBreakdown = [...byMarket.values()]
    .map((m) => ({
      marketId: m.marketId,
      outcome: m.outcome,
      trades: m.trades,
      buyVolume: round(m.buyVol),
      sellVolume: round(m.sellVol),
      realizedPnl: round(m.realizedPnl),
      avgEntryPrice: round4(m.avgEntry),
      avgExitPrice: round4(m.avgExit),
    }))
    .sort((a, b) => Math.abs(b.realizedPnl) - Math.abs(a.realizedPnl));

  /* ── Hourly trade distribution ── */
  const hourlyDist = new Array(24).fill(0);
  for (const t of sorted) {
    hourlyDist[new Date(t.timestamp).getHours()]++;
  }

  /* ── Risk utilization ──
     LIVE: only the exchange's own numbers count. Until the exchange answers
     (exchangeSynced) utilization is UNKNOWN (null) — a 0 balance must never
     render as "100% capital used". PAPER / LIVE_LANE keep budget semantics. */
  const liveAccount = wallet.mode === 'LIVE';
  const capBase = liveAccount
    ? wallet.exchangeSynced
      ? wallet.exchangeUsd ?? wallet.availableBalance
      : null
    : wallet.capitalAllocated;
  const capitalUsed = capBase === null ? null : capBase - wallet.availableBalance;
  const capitalUtilization: number | null =
    capBase !== null && capBase > 0 && capitalUsed !== null
      ? Math.max(0, capitalUsed) / capBase
      : capBase === null
        ? null
        : 0;
  const dailyLossUsed = Math.abs(Math.min(0, wallet.realizedPnl));
  const dailyLossUtilization = wallet.riskLimits.maxDailyLoss > 0 ? dailyLossUsed / wallet.riskLimits.maxDailyLoss : 0;
  const openTradeUtilization = wallet.riskLimits.maxOpenTrades > 0 ? wallet.openPositions.length / wallet.riskLimits.maxOpenTrades : 0;

  return {
    wallet: {
      walletId: wallet.walletId,
      mode: wallet.mode,
      strategy: wallet.assignedStrategy,
      capitalAllocated: wallet.capitalAllocated,
      availableBalance: round(wallet.availableBalance),
      realizedPnl: round(wallet.realizedPnl),
      /* Exchange-truth fields must reach the modal: without them the panel
         says "syncing…" forever with NO reason — the modal needs
         exchangeSynced/exchangeError to render the red LIVE-sync banner. */
      exchangeUsd: wallet.exchangeUsd,
      exchangeSynced: wallet.exchangeSynced,
      exchangeError: wallet.exchangeError,
      openPositions: wallet.openPositions.map((p) => {
        const currentPrice = priceOf(p.marketId, p.outcome) ?? p.avgPrice;
        const uPnl = p.size > 0 && p.avgPrice > 0 ? (currentPrice - p.avgPrice) * p.size : 0;
        return {
          marketId: p.marketId,
          outcome: p.outcome,
          size: Number(p.size.toFixed(4)),
          avgPrice: Number(p.avgPrice.toFixed(4)),
          realizedPnl: Number(p.realizedPnl.toFixed(4)),
          unrealizedPnl: Number(uPnl.toFixed(4)),
          currentPrice: Number(currentPrice.toFixed(4)),
        };
      }),
      riskLimits: wallet.riskLimits,
    },
    stats: {
      totalTrades,
      buyTrades: buyTrades.length,
      sellTrades: sellTrades.length,
      closedTrades,
      winRate: round4(winRate),
      avgWin: round(avgWin),
      avgLoss: round(avgLoss),
      profitFactor: profitFactor === Infinity ? 'Infinity' : round(profitFactor),
      largestWin: round(largestWin),
      largestLoss: round(largestLoss),
      maxDrawdown: round(maxDrawdown),
      maxDrawdownPct: round4(maxDrawdownPct),
      longestWinStreak,
      longestLossStreak,
      currentStreak,
      unrealizedPnl: round(wallet.openPositions.reduce((sum, p) => {
        const cp = priceOf(p.marketId, p.outcome) ?? p.avgPrice;
        return sum + (p.size > 0 && p.avgPrice > 0 ? (cp - p.avgPrice) * p.size : 0);
      }, 0)),
      totalPnl: round(wallet.realizedPnl + wallet.openPositions.reduce((sum, p) => {
        const cp = priceOf(p.marketId, p.outcome) ?? p.avgPrice;
        return sum + (p.size > 0 && p.avgPrice > 0 ? (cp - p.avgPrice) * p.size : 0);
      }, 0)),
      roi: round4((wallet.realizedPnl + wallet.openPositions.reduce((sum, p) => {
        const cp = priceOf(p.marketId, p.outcome) ?? p.avgPrice;
        return sum + (p.size > 0 && p.avgPrice > 0 ? (cp - p.avgPrice) * p.size : 0);
      }, 0)) / Math.max(1, wallet.capitalAllocated)),
    },
    risk: {
      capitalUtilization: capitalUtilization === null ? null : round4(capitalUtilization),
      dailyLossUtilization: round4(dailyLossUtilization),
      openTradeUtilization: round4(openTradeUtilization),
    },
    pnlTimeline,
    drawdownTimeline,
    tradeHistory: sorted.map((t) => ({
      orderId: t.orderId,
      marketId: t.marketId,
      outcome: t.outcome,
      side: t.side,
      price: t.price,
      size: t.size,
      cost: round(t.cost),
      realizedPnl: round(t.realizedPnl),
      cumulativePnl: round(t.cumulativePnl),
      balanceAfter: round(t.balanceAfter),
      timestamp: t.timestamp,
    })),
    marketBreakdown,
    hourlyDistribution: hourlyDist,
  };
}

function round(v: number, d = 2): number { return Number(v.toFixed(d)); }
function round4(v: number): number { return Number(v.toFixed(4)); }

function getStrategyCatalog(): StrategyCatalogEntry[] {
  return [
    {
      id: 'cross_market_arbitrage',
      name: 'Cross-Market Arbitrage',
      category: 'Arbitrage',
      riskLevel: 'Low-Medium',
      description:
        'Detects pricing inconsistencies between related prediction markets. If "Will X happen by March?" is priced higher than "Will X happen by June?", that is an arbitrage opportunity.',
      howItWorks: [
        'Scans all active markets for related pairs (same event, different timeframes)',
        'Compares prices across correlated outcomes',
        'When mispricing exceeds threshold (default 2%), generates buy/sell signals on both legs',
        'Exit ONLY when the arb closes (ARB_CLOSED, signal) — otherwise rides to resolution (owner exit law 2026-11-14)',
      ],
      parameters: {
        minSpread: '2% \u2014 minimum price divergence to trigger',
        maxExposure: 'Per-wallet configurable',
        scanInterval: '30 seconds',
      },
      idealFor: 'Conservative traders seeking market-neutral returns',
    },
    {
      id: 'mispricing_arbitrage',
      name: 'Mispricing Detector',
      category: 'Arbitrage',
      riskLevel: 'Low',
      description:
        'Identifies outcomes whose probabilities don\'t sum correctly. In a binary market (Yes/No), prices should sum to ~$1.00. When they don\'t, there is a risk-free profit.',
      howItWorks: [
        'Fetches all outcomes for each market',
        'Sums the prices (e.g., Yes $0.55 + No $0.40 = $0.95)',
        'If sum < $1.00, buy both sides for guaranteed profit at resolution',
        'If sum > $1.00, identifies the overpriced side to sell',
      ],
      parameters: {
        mispricingThreshold: '1.5% deviation from $1.00',
        minLiquidity: '$50 order-book depth required',
        exitPolicy: 'SPREAD_NORMAL signal exit only — no TP/SL/trailing/time; otherwise rides to resolution (owner law 2026-11-14)',
      },
      idealFor: 'Risk-averse traders seeking near-guaranteed returns',
    },
    {
      id: 'ai_forecast',
      name: 'AI Research Forecast',
      category: 'Research / AI',
      riskLevel: 'Medium-High',
      description:
        'Uses web research and data analysis to estimate the true probability of an event, then trades when the market price diverges significantly from the AI estimate.',
      howItWorks: [
        'Runs a web research pipeline to gather news, data, and expert opinions',
        'Feeds research into a forecasting model to estimate true probability',
        'Compares AI estimate to current market price',
        'If market is mispriced (>5% divergence), generates a trading signal',
        'Sizes position via Kelly criterion based on confidence and edge',
      ],
      parameters: {
        minEdge: '5% divergence between estimate and market price',
        confidenceThreshold: '0.6 minimum model confidence',
        researchInterval: '5 minutes',
        exitPolicy: 'Regime-flip signal exit only (when flat) — no TP/SL/trailing/time; winners ride to resolution (owner law 2026-11-14)',
      },
      idealFor: 'Traders who want AI-driven alpha on event markets',
    },
    {
      id: 'market_making',
      name: 'Market Making (Spread)',
      category: 'Market Making',
      riskLevel: 'Medium',
      description:
        'Places bid and ask orders around estimated fair value to capture the spread. Profits from the difference between buy and sell prices.',
      howItWorks: [
        'Estimates fair value from order-book midpoint and recent trades',
        'Places buy order below fair value (bid) and sell order above (ask)',
        'When both sides fill, captures the spread as profit',
        'Continuously adjusts quotes as the market moves',
        'Inventory management only (spread collapse / inventory caps) — no PnL stops; rides to resolution (owner exit law 2026-11-14)',
      ],
      parameters: {
        spreadWidth: '3% distance between bid and ask',
        orderSize: '5% of capital per order',
        maxInventory: '20% of capital in one direction',
        requoteInterval: '10 seconds',
      },
      idealFor: 'Traders who want steady income from providing liquidity',
    },
    {
      id: 'momentum',
      name: 'Momentum / Trend',
      category: 'Trend Following',
      riskLevel: 'High',
      description:
        'Trades in the direction of recent price movement. Buys when market is trending up, sells when trending down.',
      howItWorks: [
        'Tracks price changes over configurable lookback windows (1h, 4h, 24h)',
        'Calculates momentum score from rate of change and volume',
        'Buy signal when momentum exceeds positive threshold',
        'Sell signal when momentum drops below negative threshold',
        'Exit ONLY on trend reversal (signal) — otherwise rides to resolution (owner exit law 2026-11-14)',
      ],
      parameters: {
        lookbackPeriods: '1h, 4h, 24h',
        momentumThreshold: '3% move to trigger',
        exitPolicy: 'HOLD TO RESOLUTION — trend-reversal signal exit only, no TP/SL/trailing/time (owner law 2026-11-14)',
      },
      idealFor: 'Traders who want to ride big moves in event markets',
    },
    {
      id: 'copy_trade',
      name: 'Copy Trade (Whale Mirroring)',
      category: 'Copy Trading',
      riskLevel: 'Medium',
      version: '1.0.0',
      author: 'Built-in',
      tags: ['whale-tracking', 'copy-trading', 'address-based', 'configurable-risk', 'mirror-or-inverse'],
      description:
        'Automatically mirrors (or inverses) trades made by specified whale wallet addresses on Polymarket. Polls the data API for new whale trades and replicates them with full risk management.',
      longDescription:
        'This strategy watches one or more whale wallet addresses and copies their trades in real-time. ' +
        'When a whale buys YES on a market, the strategy opens a corresponding position. When the whale exits, the strategy can automatically close. ' +
        'Supports two copy modes: "mirror" (trade the same direction) or "inverse" (fade the whale). ' +
        'Three sizing modes let you control position size: fixed dollar amount, proportional to whale size, or Kelly criterion. ' +
        'Comprehensive risk controls include per-whale performance tracking, consecutive-loss cooldowns, drawdown pauses, daily volume caps, and per-market exposure limits. ' +
        'Whales with poor win rates are automatically paused. All whale addresses can be managed live from the dashboard.',
      howItWorks: [
        'Polls the Polymarket data API every N seconds for trades by tracked whale addresses',
        'Filters trades by age, market blacklist, and minimum size',
        'Generates BUY/SELL signals matching (or inversing) each whale trade',
        'Sizes positions using fixed, proportional, or Kelly criterion modes',
        'Tracks per-whale performance (win rate, PnL, consecutive losses)',
        'Manages exits via take-profit, stop-loss, trailing stop, time exit, and whale-exit detection',
        'Pauses copying whales that fall below minimum win rate threshold',
      ],
      parameters: {
        copyMode: 'mirror or inverse — follow or fade the whale',
        sizeMode: 'fixed / proportional / kelly — how to size positions',
        fixedSize: '$10 per copy trade (fixed mode)',
        pollInterval: '30 seconds between whale trade polls',
        exitPolicy: 'HOLD TO RESOLUTION — no TP/SL/trailing/time exits (owner law 2026-11-14)',
        maxDrawdown: '15% — pause all trading if drawdown exceeds this',
      },
      idealFor: 'Traders who want to leverage whale alpha by following profitable wallets',
      entryLogic: [
        'Fetches recent trades from each tracked whale address via the Polymarket data API',
        'Filters out trades older than max_trade_age_seconds (default 5 minutes)',
        'Skips trades on blacklisted markets or below minimum size',
        'In mirror mode: copies the whale\'s exact direction (BUY YES → BUY YES)',
        'In inverse mode: takes the opposite side (whale BUY YES → SELL / BUY NO)',
        'Checks per-whale performance — skips whales below min_whale_win_rate',
        'Checks daily volume cap and max open positions before entering',
      ],
      exitRules: [
        {
          name: 'Whale Exit Mirror (the only SELL)',
          description: 'When the whale exits their position (detected via API polling), mirror their sell at the best bid. This is information-mirroring, not a stop.',
          configKeys: ['exit_on_whale_exit'],
        },
        {
          name: 'Resolution Settlement',
          description: 'Everything else rides to market resolution. The engine redeems resolved positions: winner $1.00/share, loser $0. NO stops, NO trailing, NO take-profit, NO time exits (owner law 2026-11-14).',
          configKeys: [],
        },
      ],
      positionSizing: [
        'Fixed mode: every copy trade uses a flat dollar amount (fixed_size)',
        'Proportional mode: position size = whale_size × proportional_factor',
        'Kelly mode: sizes based on whale win rate and average edge',
        'All sizes capped at max_position_size_usd per trade',
        'Per-market exposure capped at max_exposure_per_market_usd',
        'Total daily volume capped at max_daily_volume_usd',
        'Maximum simultaneous positions enforced by max_open_positions',
      ],
      riskControls: [
        { name: 'Per-Whale Win Rate', description: 'Pauses copying a whale if their win rate drops below threshold', configKey: 'min_whale_win_rate' },
        { name: 'Consecutive Loss Cooldown', description: 'Pauses a whale after N consecutive losing trades for a configurable cooldown period', configKey: 'max_consecutive_losses' },
        { name: 'Max Drawdown', description: 'Pauses all copy trading if total drawdown exceeds threshold', configKey: 'max_drawdown_pct' },
        { name: 'Daily Volume Cap', description: 'Stops opening new positions once daily volume limit is reached', configKey: 'max_daily_volume_usd' },
        { name: 'Max Open Positions', description: 'Limits concurrent open positions to prevent overexposure', configKey: 'max_open_positions' },
        { name: 'Per-Market Exposure', description: 'Caps exposure to any single market', configKey: 'max_exposure_per_market_usd' },
        { name: 'Trade Age Filter', description: 'Ignores whale trades older than max_trade_age_seconds to avoid stale signals', configKey: 'max_trade_age_seconds' },
        { name: 'Market Blacklist', description: 'Skip specific markets that should not be copied' },
      ],
      configSchema: [
        { key: 'copy_mode', label: 'Copy Mode', type: 'string', default: 'mirror', description: 'mirror = follow whale, inverse = fade whale', group: 'General' },
        { key: 'size_mode', label: 'Size Mode', type: 'string', default: 'fixed', description: 'How to size copy positions: fixed, proportional, or kelly', group: 'General' },
        { key: 'fixed_size', label: 'Fixed Size', type: 'number', default: 10, unit: 'USD', description: 'Dollar amount per trade in fixed mode', group: 'Sizing' },
        { key: 'proportional_factor', label: 'Proportional Factor', type: 'number', default: 0.1, description: 'Fraction of whale size to copy in proportional mode', group: 'Sizing' },
        { key: 'max_position_size_usd', label: 'Max Position Size', type: 'number', default: 200, unit: 'USD', description: 'Hard cap on any single copy trade', group: 'Sizing' },
        { key: 'max_exposure_per_market_usd', label: 'Max Market Exposure', type: 'number', default: 500, unit: 'USD', description: 'Max total exposure per market', group: 'Sizing' },
        { key: 'max_daily_volume_usd', label: 'Max Daily Volume', type: 'number', default: 2000, unit: 'USD', description: 'Daily volume cap across all copy trades', group: 'Sizing' },
        { key: 'max_open_positions', label: 'Max Open Positions', type: 'number', default: 10, description: 'Maximum concurrent positions', group: 'Sizing' },
        { key: 'poll_interval_seconds', label: 'Poll Interval', type: 'number', default: 30, unit: 'sec', description: 'Seconds between whale trade API polls', group: 'Polling' },
        { key: 'max_polls_per_tick', label: 'Whales Polled Per Tick', type: 'number', default: 25, description: 'Rotating window — keeps the tick inside the shared data-API budget', group: 'Polling' },
        { key: 'max_trade_age_seconds', label: 'Max Trade Age', type: 'number', default: 900, unit: 'sec', description: 'Ignore whale trades older than this (must exceed worst-case rotation time)', group: 'Polling' },
        { key: 'min_trade_size_usd', label: 'Min Trade Size', type: 'number', default: 10, unit: 'USD', description: 'Ignore whale trades smaller than this', group: 'Polling' },
        { key: 'exit_on_whale_exit', label: 'Mirror Whale Exits', type: 'boolean', default: true, description: 'Sell when the whale sells (the ONLY exit besides resolution — owner law 2026-11-14: no TP/SL/trailing/time exits)', group: 'Exit' },
        { key: 'min_whale_win_rate', label: 'Min Whale Win Rate', type: 'number', default: 0.50, description: 'Pause copying whale if win rate drops below this', group: 'Risk' },
        { key: 'max_drawdown_pct', label: 'Max Drawdown', type: 'number', default: 0.15, description: 'Pause all trading if drawdown exceeds this %', group: 'Risk' },
        { key: 'max_consecutive_losses', label: 'Max Consecutive Losses', type: 'number', default: 5, description: 'Pause whale after this many losses in a row', group: 'Risk' },
        { key: 'cooldown_after_loss_seconds', label: 'Loss Cooldown', type: 'number', default: 300, unit: 'sec', description: 'Cooldown period after consecutive loss limit', group: 'Risk' },
      ],
    },
    {
      id: 'user_defined',
      name: 'User-Defined Strategy',
      category: 'Custom',
      riskLevel: 'Depends on implementation',
      description:
        'A blank framework for implementing your own trading logic. Provides all the hooks (market data, order submission, position management) \u2014 you supply the logic.',
      howItWorks: [
        'Extend the BaseStrategy class in src/strategies/custom/user_defined_strategy.ts',
        'Implement generateSignals() with your custom logic',
        'The framework handles execution, risk checks, and position tracking',
        'Full access to market data, order books, and wallet state',
      ],
      parameters: { custom: 'Defined by your implementation' },
      idealFor: 'Developers who want full control over trading logic',
    },
    {
      id: 'filtered_high_prob_convergence',
      name: 'Filtered High-Probability Convergence',
      category: 'Convergence / Mean-Reversion',
      riskLevel: 'Low-Medium',
      version: '1.0.0',
      author: 'Built-in',
      tags: ['rule-based', 'no-AI', 'microstructure', 'passive-entry', 'prop-style-risk'],
      description:
        'Enters high-probability prediction markets ONLY when market microstructure supports a favorable risk/return profile. Uses 7 cascading filters to reject bad setups, then sizes conservatively via a composite Setup Score.',
      longDescription:
        'This strategy targets markets where the implied probability of the leading outcome is between 65\u201396% (configurable) and the market is likely to converge further toward resolution \u2014 or at least not mean-revert against us. ' +
        'Unlike naive approaches ("buy anything > 69%"), it applies strict liquidity, spread, time-horizon, anti-chasing, flow-confirmation, and correlation filters before ever placing an order. ' +
        'Entry uses passive limit orders near the best bid to avoid paying the spread. Position sizing is driven by a 0\u20131 Setup Score that rewards tight spreads, deep books, supportive order flow, and short time-to-resolution. ' +
        'Positions are HELD to resolution — the engine settlement sweep redeems winners at $1.00 (owner exit law 2026-11-14: no take-profit, stop-loss, or time exits). All decisions are explainable with market data and rules \u2014 no AI, no web research, no black boxes.',
      howItWorks: [
        'Scans all active markets every tick (default 5 seconds)',
        'Applies 7 cascading filters: Liquidity \u2192 Probability Band \u2192 Spread \u2192 Time-to-Resolution \u2192 Anti-Chasing \u2192 Flow/Pressure \u2192 Cluster Exposure',
        'Markets that pass all 7 filters generate a BUY signal on the leading outcome',
        'Computes a Setup Score (0\u20131) from spread tightness, depth, order flow, and time horizon',
        'Sizes position: base_risk_pct \u00d7 capital \u00d7 setup_score, capped by per-market and MLE limits',
        'Places passive limit order near best bid (post-only style) with configurable TTL',
        'Holds every position to market resolution — the engine settlement sweep redeems winners at $1.00 (owner exit law: NO TP/SL/time exits)',
        'Tracks daily/weekly PnL, cluster exposure, and rate limits per wallet',
      ],
      parameters: {
        'min_prob / max_prob': '65\u201396% — probability band for the leading outcome',
        'max_spread_bps': '200 bps — maximum bid-ask spread allowed',
        'max_days_to_resolution': '14 days — prefer short/medium horizons',
        'spike_pct': '8% — reject markets with recent price spikes',
        'min_imbalance': '10% — minimum orderbook imbalance or net flow required',
        'base_risk_pct': '0.5% of capital per trade (before Setup Score scaling)',
        exitPolicy: 'HOLD TO RESOLUTION — no TP/SL/time exits (owner law 2026-11-14)',
      },
      idealFor: 'Conservative traders who want rule-based, explainable entries on high-probability markets without AI/research dependencies',
      filters: [
        {
          name: 'liquidity',
          label: 'A) Liquidity Filter',
          description: 'Requires minimum total liquidity AND estimated orderbook depth within 1% of mid-price. Rejects thin markets where execution would be poor.',
          configKeys: ['min_liquidity_usd', 'min_depth_usd_within_1pct'],
        },
        {
          name: 'probBand',
          label: 'B) Probability Band Filter',
          description: 'Only considers markets where the leading outcome\u2019s implied probability (from midprice) falls within [min_prob, max_prob]. Avoids tiny-upside markets near 0.95\u20130.99 and low-conviction markets below 0.65.',
          configKeys: ['min_prob', 'max_prob'],
        },
        {
          name: 'spread',
          label: 'C) Spread Filter',
          description: 'Rejects markets where the bid-ask spread (in basis points relative to mid) exceeds the configured threshold. Wide spreads eat into profits and signal low market-maker interest.',
          configKeys: ['max_spread_bps'],
        },
        {
          name: 'timeToRes',
          label: 'D) Time-to-Resolution Filter',
          description: 'Prefers markets with known resolution dates within max_days_to_resolution. Skips markets with no endDate or those already past resolution. Short horizons reduce uncertainty and unlock capital faster.',
          configKeys: ['max_days_to_resolution'],
        },
        {
          name: 'antiChase',
          label: 'E) Anti-Chasing Filter',
          description: 'Detects recent abnormal price spikes and high realised volatility. If the price moved more than spike_pct over the lookback window, or if rolling volatility is elevated, the market is skipped to avoid buying the top.',
          configKeys: ['spike_pct', 'spike_lookback_minutes'],
        },
        {
          name: 'flow',
          label: 'F) Flow / Pressure Confirmation',
          description: 'Computes an orderbook imbalance score (bid-size vs ask-size) and a net-buy-flow proxy from recent price action. Requires at least one supportive condition: imbalance \u2265 threshold OR net buy flow \u2265 threshold. No AI \u2014 pure market data.',
          configKeys: ['min_imbalance', 'flow_lookback_minutes', 'min_net_buy_flow_usd'],
        },
        {
          name: 'cluster',
          label: 'G) Correlation / Cluster Exposure Filter',
          description: 'Groups markets by Gamma eventId or seriesSlug. Prevents overexposure to correlated outcomes (e.g., multiple markets on the same event). Enforces max_correlated_exposure_pct per wallet.',
          configKeys: ['max_correlated_exposure_pct'],
        },
      ],
      entryLogic: [
        'Posts passive limit orders near the best bid price (+1 tick for queue priority)',
        'Does NOT cross the spread by default (post-only style)',
        'If allow_take_on_momentum is enabled, permits a small taker fraction when flow is strong',
        'Unfilled orders are cancelled after ttl_seconds and re-quoted on the next tick',
        'Each entry is logged with market ID, outcome, price, size, and cost basis',
      ],
      exitRules: [
        {
          name: 'Take Profit',
          description: 'When the midprice rises by take_profit_bps above entry price, the position is closed. Locks in gains before potential mean reversion.',
          configKeys: ['take_profit_bps'],
        },
        {
          name: 'Stop Loss',
          description: 'When the midprice drops by stop_loss_bps below entry price, the position is closed immediately. Prevents small losses from becoming large ones.',
          configKeys: ['stop_loss_bps'],
        },
        {
          name: 'Time Exit',
          description: 'If a position has been open for time_exit_hours without hitting TP or SL, it is closed. Prevents capital from being locked in stale or illiquid positions.',
          configKeys: ['time_exit_hours'],
        },
        {
          name: 'Spread Widening Near Resolution',
          description: 'If a market is within 1 day of resolution and its spread has widened to 2\u00d7 the max_spread_bps threshold, the position is closed to avoid getting stuck.',
          configKeys: ['max_spread_bps'],
        },
      ],
      positionSizing: [
        'Setup Score is a weighted composite [0\u20131]: 30% spread tightness + 25% depth + 25% order flow + 20% time-to-resolution',
        'Base size = wallet capital \u00d7 base_risk_pct (default 0.5%)',
        'Actual size = base_size \u00d7 setup_score, capped at max_position_usd_per_market',
        'MLE check: per-market max-loss-at-resolution \u2264 max_market_mle_pct of capital',
        'Total MLE across all positions \u2264 max_total_mle_pct of capital',
        'Maximum open positions enforced by max_total_open_positions',
        'Shares = floor(position_usd / entry_price), minimum 1 share',
      ],
      riskControls: [
        { name: 'Daily Loss Limit', description: 'Strategy pauses all new entries if daily realised PnL drops below max_daily_loss_pct of capital', configKey: 'max_daily_loss_pct' },
        { name: 'Weekly Drawdown Limit', description: 'Strategy pauses all new entries if weekly realised PnL drops below max_weekly_drawdown_pct of capital', configKey: 'max_weekly_drawdown_pct' },
        { name: 'Per-Market MLE', description: 'Max loss at resolution for any single market capped at max_market_mle_pct of capital', configKey: 'max_market_mle_pct' },
        { name: 'Total MLE', description: 'Aggregate max loss at resolution across all open positions capped at max_total_mle_pct of capital', configKey: 'max_total_mle_pct' },
        { name: 'Cluster Exposure', description: 'Max exposure to correlated markets (same event/series) capped at max_correlated_exposure_pct of capital', configKey: 'max_correlated_exposure_pct' },
        { name: 'Order Rate Limit', description: 'Max orders per minute per wallet to prevent runaway loops', configKey: 'max_orders_per_minute' },
        { name: 'Cancel Rate Limit', description: 'If cancel rate exceeds max_cancel_rate, new entries are blocked', configKey: 'max_cancel_rate' },
        { name: 'Global Kill Switch', description: 'External kill switch immediately disables all LIVE trading while keeping PAPER running for diagnostics' },
        { name: '5-Minute Cooldown', description: 'Per-market/outcome/side cooldown of 300 seconds prevents repeated re-entry on the same signal' },
      ],
      configSchema: [
        { key: 'enabled', label: 'Enabled', type: 'boolean', default: true, description: 'Master switch for the strategy', group: 'General' },
        { key: 'min_liquidity_usd', label: 'Min Liquidity', type: 'number', default: 10000, unit: 'USD', description: 'Minimum market liquidity to consider', group: 'Filters' },
        { key: 'min_prob', label: 'Min Probability', type: 'number', default: 0.65, description: 'Lower bound of the probability band', group: 'Filters' },
        { key: 'max_prob', label: 'Max Probability', type: 'number', default: 0.96, description: 'Upper bound of the probability band', group: 'Filters' },
        { key: 'max_spread_bps', label: 'Max Spread', type: 'number', default: 200, unit: 'bps', description: 'Maximum bid-ask spread in basis points', group: 'Filters' },
        { key: 'max_days_to_resolution', label: 'Max Days to Resolution', type: 'number', default: 14, unit: 'days', description: 'Reject markets resolving beyond this horizon', group: 'Filters' },
        { key: 'spike_pct', label: 'Spike Threshold', type: 'number', default: 0.08, description: 'Max recent price move before anti-chasing triggers', group: 'Filters' },
        { key: 'spike_lookback_minutes', label: 'Spike Lookback', type: 'number', default: 60, unit: 'min', description: 'Window for spike detection', group: 'Filters' },
        { key: 'min_depth_usd_within_1pct', label: 'Min Depth', type: 'number', default: 500, unit: 'USD', description: 'Estimated orderbook depth within 1% of mid', group: 'Filters' },
        { key: 'min_imbalance', label: 'Min Imbalance', type: 'number', default: 0.10, description: 'Minimum orderbook imbalance ratio', group: 'Filters' },
        { key: 'flow_lookback_minutes', label: 'Flow Lookback', type: 'number', default: 15, unit: 'min', description: 'Window for net buy flow estimation', group: 'Filters' },
        { key: 'min_net_buy_flow_usd', label: 'Min Net Buy Flow', type: 'number', default: 500, unit: 'USD', description: 'Minimum net buy flow in lookback window', group: 'Filters' },
        { key: 'max_correlated_exposure_pct', label: 'Max Cluster Exposure', type: 'number', default: 0.25, description: 'Max % of capital exposed to correlated markets', group: 'Filters' },
        { key: 'base_risk_pct', label: 'Base Risk %', type: 'number', default: 0.005, description: 'Fraction of capital risked per trade (before score scaling)', group: 'Sizing' },
        { key: 'max_position_usd_per_market', label: 'Max Position / Market', type: 'number', default: 200, unit: 'USD', description: 'Hard cap on position size per market', group: 'Sizing' },
        { key: 'max_total_open_positions', label: 'Max Open Positions', type: 'number', default: 10, description: 'Maximum simultaneous open positions', group: 'Sizing' },
        { key: 'ttl_seconds', label: 'Order TTL', type: 'number', default: 120, unit: 'sec', description: 'Seconds before unfilled limit orders are cancelled', group: 'Entry' },
        { key: 'allow_take_on_momentum', label: 'Allow Taker Entries', type: 'boolean', default: false, description: 'Permit crossing the spread when flow is strong', group: 'Entry' },
        { key: 'take_profit_bps', label: 'Take Profit', type: 'number', default: 200, unit: 'bps', description: 'Close position when midprice rises this much', group: 'Exit' },
        { key: 'stop_loss_bps', label: 'Stop Loss', type: 'number', default: 150, unit: 'bps', description: 'Close position when midprice drops this much', group: 'Exit' },
        { key: 'time_exit_hours', label: 'Time Exit', type: 'number', default: 48, unit: 'hours', description: 'Close position after this many hours regardless', group: 'Exit' },
        { key: 'max_daily_loss_pct', label: 'Max Daily Loss', type: 'number', default: 0.03, description: 'Pause entries if daily loss exceeds this % of capital', group: 'Risk' },
        { key: 'max_weekly_drawdown_pct', label: 'Max Weekly Drawdown', type: 'number', default: 0.08, description: 'Pause entries if weekly loss exceeds this % of capital', group: 'Risk' },
        { key: 'max_market_mle_pct', label: 'Max Market MLE', type: 'number', default: 0.05, description: 'Max loss at resolution per market as % of capital', group: 'Risk' },
        { key: 'max_total_mle_pct', label: 'Max Total MLE', type: 'number', default: 0.15, description: 'Aggregate max loss at resolution as % of capital', group: 'Risk' },
        { key: 'max_orders_per_minute', label: 'Max Orders/Min', type: 'number', default: 10, description: 'Rate limit on orders per wallet per minute', group: 'Risk' },
        { key: 'max_cancel_rate', label: 'Max Cancel Rate', type: 'number', default: 0.5, description: 'Max ratio of cancels to orders in a 5-min window', group: 'Risk' },
      ],
    },
  ];
}

/* ──────────────────────────────────────────────────────────────
   Helpers
   ────────────────────────────────────────────────────────────── */
function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk: Buffer) => (data += chunk.toString()));
    req.on('end', () => {
      try {
        resolve(JSON.parse(data) as Record<string, unknown>);
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    /* charset matters: without it PowerShell 5.1 and other clients guess
       Latin-1 and shatter every non-ASCII character in the payload (the bot's
       "x1 share" multiply sign arrived as two replacement characters on the
       tape). The body IS UTF-8 — say so. */
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(body, null, 2));
}

/* ──────────────────────────────────────────────────────────────
   Dashboard Server class
   ────────────────────────────────────────────────────────────── */
export class DashboardServer {
  private server?: http.Server;
  private whaleApi?: WhaleAPI;
  private engine?: Engine;
  private sseClients: Set<http.ServerResponse> = new Set();
  private sseInterval?: ReturnType<typeof setInterval>;
  private readonly walletDisplayNames = new Map<string, string>();
  /** LIVE walletId → polyUSA API keyId it trades with (keyId only — never the secret). */
  private readonly liveApiKeyByWallet = new Map<string, string>();
  /** LIVE/LIVE_LANE wallet ids running on the server's .env credentials (persisted record, zero secrets). */
  private readonly liveEnvWalletIds = new Set<string>();
  /** LIVE_LANE wallet id -> parent LIVE account wallet id (needed for restore). */
  private readonly liveLaneParents = new Map<string, string>();
  /** SQLite persistence for PAPER wallets (dashboard wallets survive restarts). */
  private walletStore?: WalletStore;
  /** Wallets born in the dashboard — full-state persistence; config.yaml wallets persist pause-only. */
  private readonly dashboardWalletIds = new Set<string>();
  /** Runner operations deferred until the engine is wired (engine attaches after start()). */
  private pendingRestoredRunners: Array<{
    walletId: string;
    strategy: string;
    paused: boolean;
    /** false = config.yaml wallet whose runner already exists — only the pause flag is applied. */
    attachRunner: boolean;
    /** Per-wallet copy_trade whale addresses (create form) — re-applied on restore. */
    whaleAddresses?: string[];
  }> = [];
  /** Wallet id → copy_trade whale addresses its operator entered at creation. */
  private readonly walletWhaleAddresses = new Map<string, string[]>();
  /** Periodic LIVE balance refresh so every surface shows exchange truth. */
  private liveBalanceTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly walletManager: WalletManager,
    private readonly port = 3000,
  ) { }

  setWhaleApi(api: WhaleAPI): void {
    this.whaleApi = api;
  }

  setEngine(engine: Engine): void {
    this.engine = engine;
    /* Attach strategy runners for wallets restored from disk — the engine is
       wired AFTER dashboardServer.start(), so restoration had to defer these. */
    for (const r of this.pendingRestoredRunners) {
      this.attachRestoredRunner(r.walletId, r.strategy, r.paused, r.attachRunner, r.whaleAddresses);
    }
    this.pendingRestoredRunners = [];

    /* Re-apply the operator's copy-link OFF choices. Every whale the operator
       turned off for a lane stays off after a restart, and the 60s whale
       tracker bridge cannot re-add it (addWhaleAddress refuses denied
       addresses). */
    try {
      for (const [walletId, addrs] of this.store().listWhaleDenies()) {
        const inst = engine.getRunnerStrategy(walletId);
        if (inst instanceof CopyTradeStrategy) {
          for (const a of addrs) inst.denyWhaleAddress(a);
        }
      }
    } catch {
      /* store unavailable or empty — nothing to re-apply */
    }
  }

  private store(): WalletStore {
    if (!this.walletStore) {
      /* Anchor the default DB to the repo root (this file lives in
         <root>/src|dist/reporting) so a different process CWD can never
         split the wallet DB in two. WALLETS_DB_PATH still overrides. */
      const dbPath = process.env.WALLETS_DB_PATH
        ? path.resolve(process.env.WALLETS_DB_PATH)
        : path.resolve(__dirname, '..', '..', '.runtime', 'wallets.db');
      this.walletStore = new WalletStore(dbPath);
    }
    return this.walletStore;
  }

  /** Wallets whose strategy runner is attached AND not paused — the "X of Y" the header reports. */
  private getRunningWalletIds(): Set<string> {
    if (!this.engine) return new Set();
    const paused = this.engine.getPausedWallets();
    return new Set(this.engine.listRunnerWalletIds().filter((id) => !paused.has(id)));
  }

  /** Refresh LIVE wallet balances from the exchange (TTL-guarded inside the wallet). */
  private async refreshLiveBalances(): Promise<void> {
    for (const state of this.walletManager.listWallets()) {
      if (state.mode !== 'LIVE' && state.mode !== 'LIVE_LANE') continue;
      const wallet = this.walletManager.getWallet(state.walletId);
      if (wallet instanceof PolymarketWallet) {
        try {
          await wallet.refreshState();
        } catch {
          /* refreshState(force=false) keeps the last known balance on failure. */
        }
      }
    }
  }

  /** Snapshot a wallet (state + trades + name + paused) into SQLite.
      PAPER wallets always. LIVE / LIVE_LANE wallets only when they run on
      the server's .env credentials: the row stores the wallet RECORD only,
      never any secret - restore re-wires the .env client. Config.yaml LIVE
      wallets persist pause-choice rows (source 'config' restores the pause
      flag only and never resurrects a wallet). */
  private persistPaperWallet(walletId: string): void {
    const wallet = this.walletManager.getWallet(walletId);
    if (!wallet) return;
    const state = wallet.getState();
    const mode = state.mode;
    if (mode !== 'PAPER' && mode !== 'LIVE' && mode !== 'LIVE_LANE') return;
    const isDashboard = this.dashboardWalletIds.has(walletId);
    /* Imported-credential LIVE wallet: the secret lives only in memory and
       must never touch disk - nothing restorable exists, skip entirely. */
    if (mode !== 'PAPER' && !this.liveEnvWalletIds.has(walletId) && isDashboard) return;
    this.store().savePaperWallet({
      walletId,
      displayName: this.walletDisplayNames.get(walletId) ?? (wallet.getDisplayName?.() ?? walletId),
      strategy: state.assignedStrategy,
      capital: state.capitalAllocated,
      balance: state.availableBalance,
      realizedPnl: state.realizedPnl,
      openPositions: state.openPositions,
      riskLimits: state.riskLimits,
      trades: this.walletManager.getTradeHistory(walletId),
      paused: this.engine?.isRunnerPaused(walletId) ?? false,
      source: isDashboard ? 'dashboard' : 'config',
      whaleAddresses: this.walletWhaleAddresses.get(walletId) ?? [],
      mode,
      parentWalletId: mode === 'LIVE_LANE' ? this.liveLaneParents.get(walletId) : undefined,
    });
  }
  /** Rehydrate PAPER wallets from SQLite so they survive restarts. */
  private restorePersistedWallets(): void {
    const persisted = this.store().listPaperWallets();
    let restoredCount = 0;
    const liveRows: PersistedPaperWallet[] = [];
    for (const p of persisted) {
      const existing = this.walletManager.getWallet(p.walletId);

      if (existing) {
        /* A config.yaml wallet with the same id ALWAYS wins over the row.
           A dashboard row colliding with config is dropped (config is truth);
           a config row survives only to restore the operator's pause choice. */
        if (p.source === 'dashboard') {
          this.store().deleteWallet(p.walletId);
        } else if (p.paused) {
          this.pendingRestoredRunners.push({
            walletId: p.walletId,
            strategy: existing.getState().assignedStrategy,
            paused: true,
            attachRunner: false,
          });
        }
        continue;
      }

      if (p.source === 'config') {
        /* The wallet is gone from config.yaml — the row must NOT resurrect it. */
        this.store().deleteWallet(p.walletId);
        logger.info({ walletId: p.walletId }, 'Stale config wallet row deleted (wallet removed from config.yaml)');
        continue;
      }

      /* LIVE / LIVE_LANE rows restore in a second pass (accounts first, then
         lanes - a lane needs its parent wallet alive). */
      if (p.mode === 'LIVE' || p.mode === 'LIVE_LANE') {
        liveRows.push(p);
        continue;
      }

      /* Dashboard-created wallet: created once, restored forever. */
      const wallet = this.walletManager.createPaperWallet(
        { id: p.walletId, mode: 'PAPER', strategy: p.strategy, capital: p.capital, riskLimits: p.riskLimits },
        p.strategy,
      );
      wallet.restoreState({
        balance: p.balance,
        realizedPnl: p.realizedPnl,
        openPositions: p.openPositions,
        riskLimits: p.riskLimits,
        trades: p.trades,
        displayName: p.displayName,
      });
      wallet.attachPersistence(() => this.persistPaperWallet(p.walletId));
      this.walletManager.addWallet(wallet);
      this.walletDisplayNames.set(p.walletId, p.displayName);
      this.dashboardWalletIds.add(p.walletId);
      this.pendingRestoredRunners.push({ walletId: p.walletId, strategy: p.strategy, paused: p.paused, attachRunner: true, whaleAddresses: p.whaleAddresses });
      restoredCount++;
      logger.info(
        { walletId: p.walletId, strategy: p.strategy, balance: p.balance, trades: p.trades.length },
        'PAPER wallet restored from disk',
      );
    }
    if (restoredCount > 0) {
      consoleLog.success('WALLET', `Restored ${restoredCount} persisted PAPER wallet(s) from disk`, {
        count: restoredCount,
        wallets: persisted.filter((p) => this.dashboardWalletIds.has(p.walletId)).map((p) => p.walletId),
      });
    }

    /* LIVE wallets restore in two passes: accounts first, then lanes (a lane
       needs its parent alive). Rows on an unarmed server are KEPT with a
       warning - they come back the next time the server boots armed. */
    for (const p of liveRows.filter((r) => r.mode === 'LIVE')) this.restoreLiveWalletRow(p);
    for (const p of liveRows.filter((r) => r.mode === 'LIVE_LANE')) this.restoreLiveLaneRow(p);
  }

  /** Re-wire a persisted env-credential LIVE wallet (armed servers only). */
  private restoreLiveWalletRow(p: PersistedPaperWallet): void {
    const envKey = process.env.POLYMARKET_API_KEY ?? '';
    const envSecret = process.env.POLYMARKET_API_SECRET ?? '';
    if (!envKey || !envSecret) {
      logger.warn(
        { walletId: p.walletId, hasEnvCreds: false },
        `LIVE wallet "${p.walletId}" NOT restored (row kept) - .env polyUSA credentials are missing. Orders are preview-only until the server is armed anyway.`,
      );
      return;
    }
    const wallet = this.walletManager.createLiveWallet(
      { id: p.walletId, mode: 'LIVE', strategy: p.strategy, capital: p.capital, riskLimits: p.riskLimits },
      p.strategy,
      undefined, // .env credential factory - no secret is ever read from the row
    );
    this.walletManager.addWallet(wallet);
    this.liveApiKeyByWallet.set(p.walletId, envKey);
    this.liveEnvWalletIds.add(p.walletId);
    this.dashboardWalletIds.add(p.walletId);
    this.walletDisplayNames.set(p.walletId, p.displayName);
    if ((p.whaleAddresses ?? []).length > 0) this.walletWhaleAddresses.set(p.walletId, p.whaleAddresses as string[]);
    this.pendingRestoredRunners.push({
      walletId: p.walletId,
      strategy: p.strategy,
      paused: p.paused,
      attachRunner: true,
      whaleAddresses: p.whaleAddresses ?? [],
    });
    logger.info(
      { walletId: p.walletId, strategy: p.strategy, paused: p.paused },
      'LIVE wallet restored from disk (.env credentials, no secrets stored)',
    );
    /* Pull exchange truth immediately; the 15s refresh keeps it current. */
    void wallet.refreshState(true).catch(() => { /* retried by the periodic refresh */ });
  }

  /** Re-wire a persisted LIVE lane under its parent account wallet. */
  private restoreLiveLaneRow(p: PersistedPaperWallet): void {
    const parentId = p.parentWalletId ?? '';
    const parent = parentId ? this.walletManager.getWallet(parentId) : undefined;
    if (!parent || parent.getState().mode !== 'LIVE') {
      logger.warn(
        { walletId: p.walletId, parentId },
        `LIVE lane "${p.walletId}" NOT restored (row kept) - parent "${parentId}" is not a LIVE wallet on this server`,
      );
      return;
    }
    const lane = this.walletManager.createLiveLaneWallet(
      parentId,
      { id: p.walletId, mode: 'LIVE_LANE', strategy: p.strategy, capital: p.capital, riskLimits: p.riskLimits },
      p.strategy,
    );
    this.walletManager.addWallet(lane);
    this.walletManager.registerLiveLane(parentId, p.walletId, p.capital);
    this.liveEnvWalletIds.add(p.walletId);
    this.liveLaneParents.set(p.walletId, parentId);
    this.dashboardWalletIds.add(p.walletId);
    if ((p.whaleAddresses ?? []).length > 0) this.walletWhaleAddresses.set(p.walletId, p.whaleAddresses as string[]);
    /* Boot-time mirror of the creation gate: an account wallet and its lanes
       must not both run (double-spend). If the parent is not restored paused,
       the lane comes back PAUSED with a warning; the operator resumes it
       after pausing the parent. */
    const parentPaused = this.pendingRestoredRunners.some((r) => r.walletId === parentId && r.paused);
    const lanePaused = p.paused || !parentPaused;
    if (!p.paused && !parentPaused) {
      logger.warn(
        { walletId: p.walletId, parentId },
        `LIVE lane "${p.walletId}" restored PAUSED - its parent account wallet "${parentId}" is running (pause the parent, then resume the lane)`,
      );
    }
    this.pendingRestoredRunners.push({
      walletId: p.walletId,
      strategy: p.strategy,
      paused: lanePaused,
      attachRunner: true,
      whaleAddresses: p.whaleAddresses ?? [],
    });
    logger.info(
      { walletId: p.walletId, parentId, budget: p.capital, paused: lanePaused },
      'LIVE lane restored from disk',
    );
  }

  private attachRestoredRunner(
    walletId: string,
    strategy: string,
    paused: boolean,
    attachRunner = true,
    whaleAddresses?: string[],
  ): void {
    if (!this.engine) return;
    if (whaleAddresses && whaleAddresses.length > 0) this.walletWhaleAddresses.set(walletId, whaleAddresses);
    if (attachRunner) {
      this.engine.addRunner(walletId, strategy, whaleAddresses?.length ? { whale_addresses: whaleAddresses } : undefined);
    }
    if (paused) this.engine.pauseRunner(walletId);
  }

  /** Build a live price map from the orderbook stream cache */
  private getLiveMarketPrices(): Map<string, number> {
    const prices = new Map<string, number>();
    if (this.engine) {
      for (const m of this.engine.getStream().getAllMarkets()) {
        prices.set(m.marketId, m.midPrice);
      }
    }
    return prices;
  }

  /** Copy instances eligible for whale-wiring ops ("add to every lane" /
   *  bulk remove / tracker aggregate writes): everything EXCEPT whole-account
   *  LIVE wallets. The one LIVE account wallet never auto-copies whales —
   *  real-money copying runs on LIVE lanes the operator explicitly creates. */
  private getWhaleWireableCopyInstances(): CopyTradeStrategy[] {
    const liveAccounts = new Set(
      this.walletManager.listWallets().filter((w) => w.mode === 'LIVE').map((w) => w.walletId),
    );
    return this.getCopyTradeInstances().filter((s) => !liveAccounts.has(s.getWalletId()));
  }

  /** Get all running CopyTradeStrategy instances from the engine */
  private getCopyTradeInstances(): CopyTradeStrategy[] {
    if (!this.engine) return [];
    return this.engine.getStrategiesByName('copy_trade')
      .filter((s): s is CopyTradeStrategy => s instanceof CopyTradeStrategy);
  }

  start(): void {
    if (this.server) return;

    /* Bring dashboard-created PAPER wallets back from disk before serving. */
    this.restorePersistedWallets();

    /* Keep LIVE wallet balances fresh — every surface (list, detail, totals)
       shows the exchange's number, not the configured one. */
    this.liveBalanceTimer = setInterval(() => {
      void this.refreshLiveBalances();
    }, 15_000);

    this.server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

      /* preflight */
      if (req.method === 'OPTIONS') {
        json(res, 204, '');
        return;
      }

      try {
        await this.route(req, res, url);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error({ err: msg }, 'Dashboard request error');
        json(res, 500, { ok: false, error: 'Internal server error' });
      }
    });

    this.server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        logger.error(
          { port: this.port },
          'Dashboard port already in use — another bot instance is running. ' +
          'Use watch.ps1 to stream its log, or stop it before starting a new one.',
        );
        consoleLog.error(
          'SYSTEM',
          `Port ${this.port} is already in use by another bot instance. ` +
          'This duplicate is exiting; the existing instance keeps running.',
        );
        process.exit(1);
      }
      logger.error({ err: err.message }, 'Dashboard server error');
    });

    this.server.listen(this.port, () => {
      logger.info(
        { port: this.port, url: `http://localhost:${this.port}/dashboard` },
        'Dashboard server listening',
      );
    });

    // Broadcast dashboard data to SSE clients every second
    this.sseInterval = setInterval(() => {
      if (this.sseClients.size === 0) return;
      const payload = buildDashboardPayload(
        this.walletManager.listWallets(),
        this.walletManager.getAllTradeHistories(),
        this.getLiveMarketPrices(),
        this.engine?.getPausedWallets(),
        this.walletDisplayNames,
        this.getRunningWalletIds(),
      );
      const data = `event: dashboard\ndata: ${JSON.stringify(payload)}\n\n`;
      for (const client of this.sseClients) {
        try {
          client.write(data);
        } catch {
          this.sseClients.delete(client);
        }
      }
    }, 1000);
  }

  stop(): void {
    if (this.sseInterval) {
      clearInterval(this.sseInterval);
      this.sseInterval = undefined;
    }
    for (const client of this.sseClients) {
      try { client.end(); } catch { /* ignore */ }
    }
    this.sseClients.clear();
    if (!this.server) return;
    this.server.close();
    this.server = undefined;
    if (this.liveBalanceTimer) {
      clearInterval(this.liveBalanceTimer);
      this.liveBalanceTimer = null;
    }
    this.walletStore?.close();
    this.walletStore = undefined;
  }

  /* ── Router ── */
  private async route(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<void> {
    const method = req.method ?? 'GET';
    const path = url.pathname;

    /* ─── HTML pages ─── */
    if (path === '/' || path === '/dashboard') {
      /* no-store: the dashboard ships as one inline HTML+JS blob; a cached
         copy would hide every UI fix until a manual hard-refresh. */
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store, must-revalidate' });
      res.end(getDashboardHtml());
      return;
    }

    /* ─── JSON: overview data (used by Dashboard tab) ─── */
    if (path === '/api/data' && method === 'GET') {
      json(res, 200, buildDashboardPayload(
        this.walletManager.listWallets(),
        this.walletManager.getAllTradeHistories(),
        this.getLiveMarketPrices(),
        this.engine?.getPausedWallets(),
        this.walletDisplayNames,
        this.getRunningWalletIds(),
      ));
      return;
    }

    /* ─── JSON: wallet list ─── */
    if (path === '/api/wallets' && method === 'GET') {
      json(res, 200, this.walletManager.listWallets());
      return;
    }

    /* ─── JSON: create wallet ─── */
    if (path === '/api/wallets' && method === 'POST') {
      const body = await readBody(req);
      const walletId = String(body.walletId ?? '').trim();
      const strategy = String(body.strategy ?? '').trim();
      const capital = Number(body.capital ?? 0);
      const mode = String(body.mode ?? 'PAPER').toUpperCase();

      /* NaN capital (e.g. "1,000") must be rejected too: NaN <= 0 is false,
         so a bare `capital <= 0` check would silently let it through. */
      if (!walletId || !strategy || !Number.isFinite(capital) || capital <= 0) {
        const problems: string[] = [];
        if (!walletId) problems.push('walletId (string)');
        if (!strategy) problems.push('strategy (string)');
        if (!Number.isFinite(capital) || capital <= 0) problems.push('capital (number > 0)');
        json(res, 400, {
          ok: false,
          error:
            `Invalid create-wallet request — missing or invalid: ${problems.join(', ')}. ` +
            'If the form looks correctly filled in, hard-refresh the page (Ctrl+F5): a stale cached ' +
            'dashboard can still submit an outdated payload.',
          received: { walletId: walletId || null, strategy: strategy || null, capital: body.capital ?? null, mode },
        });
        return;
      }

      const knownStrategies = listStrategies();
      if (!knownStrategies.includes(strategy)) {
        json(res, 400, {
          ok: false,
          error: `Unknown strategy "${strategy}". Available: ${knownStrategies.join(', ')}`,
        });
        return;
      }

      /* ── Whale addresses for copy_trade wallets (create form box) ──
         Real Polymarket proxy wallet addresses (0x + 40 hex). Accepted as an
         array or comma/space/newline-separated string; strictly validated —
         anything malformed is refused (never guessed, never faked). */
      let whaleAddresses: string[] = [];
      const rawWhales: unknown = body.whaleAddresses;
      if (rawWhales !== undefined && rawWhales !== null && rawWhales !== '') {
        if (strategy !== 'copy_trade') {
          json(res, 400, { ok: false, error: 'whaleAddresses only applies to the copy_trade strategy.' });
          return;
        }
        const parts = Array.isArray(rawWhales) ? rawWhales.map((x) => String(x)) : String(rawWhales).split(/[\s,;]+/);
        for (const part of parts) {
          const addr = part.trim().toLowerCase();
          if (!addr) continue;
          if (!/^0x[0-9a-f]{40}$/.test(addr)) {
            json(res, 400, {
              ok: false,
              error: `"${part.trim()}" is not a valid whale wallet address. Expected 0x followed by 40 hex characters — a real Polymarket proxy wallet ADDRESS (not a username).`,
            });
            return;
          }
          if (!whaleAddresses.includes(addr)) whaleAddresses.push(addr);
        }
        if (whaleAddresses.length > 50) {
          json(res, 400, { ok: false, error: 'Too many whale addresses (max 50 per wallet).' });
          return;
        }
      }

      /* ONE LIVE MODE, INSTANT WIRING: creating a LIVE wallet is always
         allowed - no arming requirement at creation. Real orders remain
         independently gated inside PolymarketWallet.placeOrder
         (ENABLE_LIVE_TRADING === 'true' AND POLYMARKET_DRY_RUN === 'false');
         everything else is preview-only dry run. */

      const existing = this.walletManager.listWallets().find((w) => w.walletId === walletId);
      if (existing) {
        json(res, 409, { ok: false, error: `Wallet "${walletId}" already exists` });
        return;
      }

      const maxPos = Number(body.maxPositionSize ?? capital * 0.2);
      const maxExp = Number(body.maxExposurePerMarket ?? capital * 0.3);
      const maxLoss = Number(body.maxDailyLoss ?? capital * 0.1);
      const maxTrades = Number(body.maxOpenTrades ?? 10);
      const maxDd = Number(body.maxDrawdown ?? 0.2);
      const riskLimits = {
        maxPositionSize: maxPos,
        maxExposurePerMarket: maxExp,
        maxDailyLoss: maxLoss,
        maxOpenTrades: maxTrades,
        maxDrawdown: maxDd,
      };

      /* ─── LIVE Lane: budget sub-allocation on an existing LIVE account ───
         One polymarket.us account, many strategy lanes. The lane shares the
         parent's client (one identity) but can never spend past its budget:
         effective balance = min(account buying power, budget − spent). */
      if (mode === 'LIVE_LANE') {
        const parentWalletId = String(body.parentWalletId ?? '').trim();
        if (!parentWalletId) {
          json(res, 400, {
            ok: false,
            error: 'LIVE Lane needs parentWalletId — the LIVE account wallet it runs under. Create (and pause) a LIVE wallet first.',
          });
          return;
        }
        const parentState = this.walletManager.listWallets().find((w) => w.walletId === parentWalletId);
        if (!parentState || parentState.mode !== 'LIVE') {
          json(res, 400, {
            ok: false,
            error: `Parent "${parentWalletId}" is not a LIVE account wallet. Create the LIVE wallet first, pause it, then add lanes.`,
          });
          return;
        }
        if (this.walletManager.liveLaneParent(parentWalletId)) {
          json(res, 400, { ok: false, error: `"${parentWalletId}" is itself a lane — lanes cannot nest.` });
          return;
        }
        const paused = this.engine?.getPausedWallets().has(parentWalletId) ?? false;
        if (!paused) {
          json(res, 409, {
            ok: false,
            error: `Pause the parent wallet "${parentWalletId}" first (⏸ on its card). An account wallet either trades itself OR hosts lanes — running both would double-spend the account.`,
          });
          return;
        }
        /* OPERATOR LAW (2026-11-12): lane creation is NEVER blocked by the
           account's buying power — the operator sets ANY budget; the STOP
           button is the safety zone. The real balance is still read for the
           receipt and the truth is logged (warnings, never refusal), and
           order time still floors every lane at the account's actual buying
           power — spendable = min(buying power, budget − spent) — so an
           over-subscribed lane set simply shares what the account really
           has. Nothing here can spend money that does not exist. */
        const balance = await this.walletManager.getLiveAccountBalance(parentWalletId);
        const committed = this.walletManager.getLiveLanes(parentWalletId).reduce((sum, l) => sum + l.budget, 0);
        if (balance === null) {
          console.warn(
            `[live-lane] account balance unreadable — creating lane "${walletId}" anyway (operator law 2026-11-12: budgets are never blocked). Existing lanes commit $${committed.toFixed(2)}.`,
          );
        } else if (committed + capital > balance) {
          console.warn(
            `[live-lane] lanes over-subscribed: new $${capital} + existing $${committed.toFixed(2)} vs real buying power $${balance.toFixed(2)} — creating anyway (operator law 2026-11-12: the STOP button is the safety zone).`,
          );
        }
        const lane = this.walletManager.createLiveLaneWallet(
          parentWalletId,
          { id: walletId, mode: 'LIVE_LANE', strategy, capital, riskLimits },
          strategy,
        );
        this.walletManager.addWallet(lane);
        this.walletManager.registerLiveLane(parentWalletId, walletId, capital);
        if (whaleAddresses.length > 0) this.walletWhaleAddresses.set(walletId, whaleAddresses);
        if (this.engine) {
          this.engine.addRunner(walletId, strategy, whaleAddresses.length > 0 ? { whale_addresses: whaleAddresses } : undefined);
        }
        /* Persist the lane RECORD (no secrets): it is restored automatically
           whenever the server restarts armed (.\start_bot.ps1 -Live). */
        this.liveLaneParents.set(walletId, parentWalletId);
        this.liveEnvWalletIds.add(walletId);
        this.dashboardWalletIds.add(walletId);
        this.persistPaperWallet(walletId);
        this.store().clearTombstone(walletId); // a fresh create always outranks an old operator delete
        json(res, 201, {
          ok: true,
          message: `LIVE lane "${walletId}" created on account "${parentWalletId}" (${strategy}, budget $${capital}${balance !== null ? ` of $${balance.toFixed(2)} buying power` : ''}). The lane can never spend past its budget — keep the parent paused. Orders stay preview-only until POLYMARKET_DRY_RUN=false.`,
        });
        return;
      }

      /* Imported polyUSA credentials (in-memory only, never logged or echoed). */
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      const apiSecret = typeof body.apiSecret === 'string' ? body.apiSecret.trim() : '';
      const importedCreds = mode === 'LIVE' && apiKey.length > 0 && apiSecret.length > 0;
      const envCreds = Boolean(process.env.POLYMARKET_API_KEY && process.env.POLYMARKET_API_SECRET);
      if (mode === 'LIVE' && !importedCreds && !envCreds) {
        json(res, 400, {
          ok: false,
          error:
            'LIVE wallet needs polyUSA API credentials: import them in the form, or set POLYMARKET_API_KEY / POLYMARKET_API_SECRET in .env. (Seed phrases / private keys are not used — polyUSA signs orders with API keys.)',
        });
        return;
      }

      /* One LIVE wallet per exchange account: two wallets on the same API key
         would each see (and each spend) the account's full balance. */
      const liveKeyId = importedCreds ? apiKey : process.env.POLYMARKET_API_KEY ?? '';
      if (mode === 'LIVE' && liveKeyId) {
        const clash = [...this.liveApiKeyByWallet.entries()].find(
          ([id, key]) => key === liveKeyId && id !== walletId,
        );
        if (clash) {
          json(res, 409, {
            ok: false,
            error: `LIVE wallet "${clash[0]}" already trades this polymarket.us account (same API key). Use ONE LIVE wallet per account: two wallets sharing an account each see (and each spend) the account's full balance, so combined orders can overdraw it. Want several strategies on this one account? Pick mode "LIVE Lane" in the create form — each lane is one strategy with its own budget (the parent stays paused).`,
          });
          return;
        }
      }

      const wallet =
        mode === 'LIVE'
          ? this.walletManager.createLiveWallet(
              { id: walletId, mode: 'LIVE', strategy, capital, riskLimits },
              strategy,
              importedCreds ? polyUsaClientFactory(apiKey, apiSecret) : undefined,
            )
          : this.walletManager.createPaperWallet(
              { id: walletId, mode: 'PAPER', strategy, capital, riskLimits },
              strategy,
            );
      this.walletManager.addWallet(wallet);
      if (mode === 'LIVE' && liveKeyId) {
        this.liveApiKeyByWallet.set(walletId, liveKeyId);
      }

      /* Connect the new wallet to the engine so its strategy runs. A copy_trade
         wallet created with whale addresses starts following them from its
         FIRST tick (per-wallet config override, merged over config.yaml). */
      if (whaleAddresses.length > 0) this.walletWhaleAddresses.set(walletId, whaleAddresses);
      if (this.engine) {
        this.engine.addRunner(walletId, strategy, whaleAddresses.length > 0 ? { whale_addresses: whaleAddresses } : undefined);
      }

      /* Persist PAPER wallets so they survive restarts. Env-credential LIVE
         wallets persist their RECORD (never any secret) so they survive
         restarts too - restored whenever the server boots armed. LIVE wallets
         with imported credentials stay in-memory only (secret never on disk). */
      if (wallet instanceof PaperWallet) {
        this.dashboardWalletIds.add(walletId);
        wallet.attachPersistence(() => this.persistPaperWallet(walletId));
        this.persistPaperWallet(walletId);
      }
      if (mode === 'LIVE') {
        this.dashboardWalletIds.add(walletId);
        if (!importedCreds) {
          this.liveEnvWalletIds.add(walletId);
          this.persistPaperWallet(walletId);
        }
      }

      /* PROOF OF LIVE WIRE - HONEST VERSION: verified ONLY when the exchange
         actually answers with a real number. Any rejection logs the
         exchange's own error so a bad Key ID / Secret pair is visible
         immediately - never the config capital dressed up as a balance. */
      if (wallet instanceof PolymarketWallet) {
        void wallet
          .getExchangeUsdBalance()
          .then((usd) => {
            if (usd === null) {
              const err = wallet.getState().exchangeError ?? 'exchange returned no USD balance';
              logger.error({ walletId, err }, 'LIVE WIRE NOT VERIFIED - polymarket.us rejected the request');
              consoleLog.warn(
                'WALLET',
                `LIVE wire NOT verified for "${walletId}": polymarket.us rejected the request (${err}). The wallet stays wired and shows "syncing..." until the exchange accepts the credentials - verify the Key ID / Secret Key pair (polymarket.us/developer) matches exactly.`,
                { walletId },
              );
            } else {
              logger.info({ walletId, exchangeUsd: usd }, 'LIVE WIRE VERIFIED - polymarket.us account reachable');
              consoleLog.success(
                'WALLET',
                `LIVE wire VERIFIED for "${walletId}": polymarket.us account reachable, exchange buying power $${usd.toFixed(2)}`,
                { walletId, exchangeUsd: usd },
              );
            }
          })
          .catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            logger.error({ walletId, err: msg }, 'LIVE WIRE NOT VERIFIED - balance request failed');
            consoleLog.warn('WALLET', `LIVE wire NOT verified for "${walletId}" (${msg})`, { walletId });
          });
      }

      this.store().clearTombstone(walletId); // a fresh create always outranks an old operator delete
      const message =
        mode === 'LIVE'
          ? `LIVE wallet "${walletId}" created (${strategy}). Balance is EXCHANGE TRUTH: the real USD figure appears the moment polymarket.us accepts the credentials - until then the dashboard honestly shows "syncing..." (hover it for the exchange's answer). Credentials: ${
              importedCreds
                ? 'imported (in-memory only - after a restart you must recreate the wallet; credentials are never written to disk)'
                : 'environment (.env) - the wallet RECORD is persisted without secrets and is restored automatically on every restart'
            }. Orders stay preview-only until POLYMARKET_DRY_RUN=false.`
          : `Wallet "${walletId}" created (PAPER, ${strategy}, $${capital})`;
      json(res, 201, { ok: true, message });
      return;
    }

    /* ─── JSON: delete wallet ─── */
    if (path.startsWith('/api/wallets/') && !path.includes('/detail') && !path.includes('/pause') && !path.includes('/resume') && method === 'DELETE') {
      const walletId = decodeURIComponent(path.slice('/api/wallets/'.length));
      /* Capture provenance BEFORE the bookkeeping below wipes it: config.yaml
         wallets need a tombstone or the next boot resurrects them — the
         operator's DELETE is law and must survive restarts. */
      const wasDashboardWallet = this.dashboardWalletIds.has(walletId);
      const hostedLanes = this.walletManager.getLiveLanes(walletId);
      if (hostedLanes.length > 0) {
        json(res, 409, {
          ok: false,
          error: `Wallet "${walletId}" still hosts ${hostedLanes.length} LIVE lane(s): ${hostedLanes.map((l) => l.walletId).join(', ')}. Delete the lanes first.`,
        });
        return;
      }
      this.liveApiKeyByWallet.delete(walletId);
      this.dashboardWalletIds.delete(walletId);
      this.walletWhaleAddresses.delete(walletId);
      this.liveEnvWalletIds.delete(walletId);
      this.liveLaneParents.delete(walletId);
      this.walletStore?.deleteWallet(walletId); // forget persisted PAPER wallets too
      if (!wasDashboardWallet) {
        /* config.yaml wallet: tombstone it so boot can never resurrect it. */
        this.store().tombstoneWallet(walletId);
      }
      if (this.engine) {
        this.engine.removeRunner(walletId);
      }
      const removed = this.walletManager.removeWallet(walletId);
      if (removed) {
        json(res, 200, {
          ok: true,
          message: wasDashboardWallet
            ? `Wallet "${walletId}" removed permanently`
            : `Wallet "${walletId}" removed permanently — it will NOT come back on restart (config.yaml entry is operator-disabled; re-create it here to bring it back)`,
        });
      } else {
        json(res, 404, { ok: false, error: `Wallet "${walletId}" not found` });
      }
      return;
    }

    /* ─── JSON: pause wallet runner ─── */
    if (path.match(/^\/api\/wallets\/[^/]+\/pause$/) && method === 'POST') {
      const walletId = decodeURIComponent(path.split('/')[3]);
      if (!this.engine) {
        json(res, 500, { ok: false, error: 'Engine not available' });
        return;
      }
      const ok = this.engine.pauseRunner(walletId);
      if (ok) {
        this.persistPaperWallet(walletId);
        json(res, 200, { ok: true, paused: true, message: `Wallet "${walletId}" paused` });
      } else {
        json(res, 404, { ok: false, error: `Runner for "${walletId}" not found` });
      }
      return;
    }

    /* ─── JSON: resume wallet runner ─── */
    if (path.match(/^\/api\/wallets\/[^/]+\/resume$/) && method === 'POST') {
      const walletId = decodeURIComponent(path.split('/')[3]);
      if (!this.engine) {
        json(res, 500, { ok: false, error: 'Engine not available' });
        return;
      }
      const ok = this.engine.resumeRunner(walletId);
      if (ok) {
        this.persistPaperWallet(walletId);
        json(res, 200, { ok: true, paused: false, message: `Wallet "${walletId}" resumed` });
      } else {
        json(res, 404, { ok: false, error: `Runner for "${walletId}" not found or not paused` });
      }
      return;
    }

    /* ─── JSON: wallet detail (comprehensive analytics) ─── */
    if (path.match(/^\/api\/wallets\/[^/]+\/detail$/) && method === 'GET') {
      const walletId = decodeURIComponent(path.split('/')[3]);
      const walletState = this.walletManager.listWallets().find((w) => w.walletId === walletId);
      if (!walletState) {
        json(res, 404, { ok: false, error: `Wallet "${walletId}" not found` });
        return;
      }
      const trades = this.walletManager.getTradeHistory(walletId);
      const detail = buildWalletDetail(walletState, trades, this.getLiveMarketPrices());
      /* Augment with display name and paused state */
      const walletObj = this.walletManager.getWallet(walletId);
      (detail.wallet as Record<string, unknown>).displayName =
        this.walletDisplayNames.get(walletId) ??
        (typeof walletObj?.getDisplayName === 'function' ? walletObj.getDisplayName() : walletId);
      (detail.wallet as Record<string, unknown>).paused =
        this.engine?.isRunnerPaused(walletId) ?? false;
      (detail.wallet as Record<string, unknown>).whaleAddresses =
        this.walletWhaleAddresses.get(walletId) ?? [];
      /* The EFFECTIVE list this strategy follows right now: form whales PLUS
         everything the Whale Tracker bridge pushed in (polywhaler leaderboard
         whales arrive through that bridge) - so the operator can SEE them. */
      if (walletState.assignedStrategy === 'copy_trade') {
        const inst = this.engine?.getRunnerStrategy(walletId);
        if (inst instanceof CopyTradeStrategy) {
          (detail.wallet as Record<string, unknown>).effectiveWhaleAddresses = inst.getWhaleAddresses();
        }
      }
      json(res, 200, detail);
      return;
    }

    /* ─── JSON: update wallet settings (PATCH) ─── */
    if (path.match(/^\/api\/wallets\/[^/]+$/) && method === 'PATCH') {
      const walletId = decodeURIComponent(path.slice('/api/wallets/'.length));
      const wallet = this.walletManager.getWallet(walletId);
      if (!wallet) {
        json(res, 404, { ok: false, error: `Wallet "${walletId}" not found` });
        return;
      }
      const body = await readBody(req);
      const changes: string[] = [];

      /* Display name */
      if (typeof body.displayName === 'string') {
        const name = body.displayName.trim();
        if (name) {
          this.walletDisplayNames.set(walletId, name);
          if (typeof wallet.setDisplayName === 'function') wallet.setDisplayName(name);
          changes.push(`displayName → "${name}"`);
        }
      }

      /* Risk limits */
      if (body.riskLimits && typeof body.riskLimits === 'object') {
        if (typeof wallet.updateRiskLimits === 'function') {
          const rl: Record<string, number> = {};
          const rlBody = body.riskLimits as Record<string, unknown>;
          for (const key of ['maxPositionSize', 'maxExposurePerMarket', 'maxDailyLoss', 'maxOpenTrades', 'maxDrawdown']) {
            if (rlBody[key] !== undefined && typeof rlBody[key] === 'number') {
              rl[key] = rlBody[key] as number;
            }
          }
          if (Object.keys(rl).length > 0) {
            wallet.updateRiskLimits(rl);
            changes.push(`riskLimits updated: ${Object.entries(rl).map(([k, v]) => `${k}=${v}`).join(', ')}`);
          }
        } else {
          json(res, 400, { ok: false, error: 'This wallet type does not support risk limit updates' });
          return;
        }
      }

      /* Available balance (PAPER only — a LIVE wallet's balance is owned by the exchange) */
      if (body.balance !== undefined) {
        const bal = Number(body.balance);
        if (!Number.isFinite(bal) || bal < 0) {
          json(res, 400, { ok: false, error: 'balance must be a finite number >= 0' });
          return;
        }
        if (typeof wallet.setBalance !== 'function') {
          json(res, 403, {
            ok: false,
            error: `Wallet "${walletId}" is LIVE — its balance is owned by the exchange and cannot be set manually. Fund it with USDC on polymarket.us.`,
          });
          return;
        }
        wallet.setBalance(bal);
        changes.push(`balance → $${bal}`);
      }

      if (changes.length === 0) {
        json(res, 400, { ok: false, error: 'No valid fields to update. Supported: displayName, riskLimits, balance' });
        return;
      }

      this.persistPaperWallet(walletId); // PAPER only — persists new name/balance immediately
      json(res, 200, { ok: true, message: `Wallet "${walletId}" updated: ${changes.join('; ')}` });
      return;
    }

    /* ─── JSON: get wallet display names ─── */
    if (path === '/api/wallets/display-names' && method === 'GET') {
      const names: Record<string, string> = {};
      for (const [id, name] of this.walletDisplayNames) {
        names[id] = name;
      }
      json(res, 200, names);
      return;
    }

    /* ─── JSON: strategy catalog ─── */
    if (path === '/api/strategies' && method === 'GET') {
      json(res, 200, getStrategyCatalog());
      return;
    }

    /* ─── JSON: strategy detail (by id) ─── */
    if (path.startsWith('/api/strategies/') && method === 'GET') {
      const stratId = decodeURIComponent(path.slice('/api/strategies/'.length));
      const catalog = getStrategyCatalog();
      const entry = catalog.find((s) => s.id === stratId);
      if (!entry) {
        json(res, 404, { ok: false, error: `Strategy "${stratId}" not found` });
        return;
      }
      /* Attach live config from YAML if available */
      const liveConfig = this.walletManager
        ? this.walletManager.listWallets()
          .filter((w) => w.assignedStrategy === stratId)
          .map((w) => ({
            walletId: w.walletId,
            mode: w.mode,
            capital: w.capitalAllocated,
            balance: Number(w.availableBalance.toFixed(4)),
            pnl: Number(w.realizedPnl.toFixed(4)),
            openPositions: w.openPositions.length,
          }))
        : [];
      json(res, 200, { ...entry, liveWallets: liveConfig });
      return;
    }

    /* ─── JSON: Copy Trade whale addresses — GET ─── */
    if (path === '/api/copy-trade/whales' && method === 'GET') {
      const instances = this.getCopyTradeInstances();
      if (instances.length === 0) {
        json(res, 200, { ok: true, addresses: [], stats: null, whalePerformance: [] });
        return;
      }
      /* Aggregate across ALL copy_trade lanes — since the create-form whale
         box, every lane carries its OWN whale list (config wallet, dashboard
         PAPER wallets, LIVE lanes). Union of addresses; per-address
         performance comes from the lane that actually follows that address. */
      const addresses: string[] = [];
      for (const inst of instances) {
        for (const a of inst.getWhaleAddresses()) {
          if (!addresses.includes(a)) addresses.push(a);
        }
      }
      const allStats = instances.map((i) => i.getStats());
      const stats = {
        totalCopied: allStats.reduce((s, x) => s + (x.totalCopied ?? 0), 0),
        openPositions: allStats.reduce((s, x) => s + (x.openPositions ?? 0), 0),
        cumulativePnlBps: allStats.reduce((s, x) => s + (x.cumulativePnlBps ?? 0), 0),
        drawdownPct: Math.max(0, ...allStats.map((x) => x.drawdownPct ?? 0)),
        dailyVolumeUsd: allStats.reduce((s, x) => s + (x.dailyVolumeUsd ?? 0), 0),
        drawdownPaused: allStats.some((x) => x.drawdownPaused),
      };
      const whalePerformance = addresses.map((a: string) => {
        const p = instances
          .map((i) => i.getWhalePerformance().get(a.toLowerCase()))
          .find((x) => x !== undefined);
        return {
          address: a,
          tradesCopied: p?.tradesCopied ?? 0,
          wins: p?.wins ?? 0,
          losses: p?.losses ?? 0,
          winRate: p && (p.wins + p.losses) > 0 ? p.wins / (p.wins + p.losses) : 0,
          totalPnlBps: p?.totalPnlBps ?? 0,
          consecutiveLosses: p?.consecutiveLosses ?? 0,
          paused: p ? p.pausedUntil > Date.now() : false,
        };
      });
      json(res, 200, { ok: true, addresses, stats, whalePerformance });
      return;
    }

    /* ─── JSON: Copy Trade whale addresses — POST (add) ─── */
    if (path === '/api/copy-trade/whales' && method === 'POST') {
      const body = await readBody(req);
      const address = (body.address as string || '').trim();
      if (!address) {
        json(res, 400, { ok: false, error: 'Missing "address" field' });
        return;
      }
      const instances = this.getWhaleWireableCopyInstances();
      if (instances.length === 0) {
        json(res, 404, { ok: false, error: 'No copy_trade strategy instances running' });
        return;
      }
      let added = false;
      for (const inst of instances) {
        if (inst.addWhaleAddress(address)) added = true;
      }
      if (added) {
        json(res, 200, { ok: true, message: `Whale address "${address}" added to ${instances.length} copy trade instance(s)` });
      } else {
        json(res, 409, { ok: false, error: `Address "${address}" is already being tracked` });
      }
      return;
    }

    /* ─── JSON: Copy Trade whale addresses — DELETE (remove) ─── */
    if (path.startsWith('/api/copy-trade/whales/') && method === 'DELETE') {
      const address = decodeURIComponent(path.slice('/api/copy-trade/whales/'.length)).trim();
      if (!address) {
        json(res, 400, { ok: false, error: 'Missing address in URL' });
        return;
      }
      const instances = this.getWhaleWireableCopyInstances();
      if (instances.length === 0) {
        json(res, 404, { ok: false, error: 'No copy_trade strategy instances running' });
        return;
      }
      let removed = false;
      for (const inst of instances) {
        if (inst.removeWhaleAddress(address)) removed = true;
      }
      if (removed) {
        json(res, 200, { ok: true, message: `Whale address "${address}" removed` });
      } else {
        json(res, 404, { ok: false, error: `Address "${address}" not found` });
      }
      return;
    }

    /* ─── JSON: live data-API budget state (token bucket + 429 penalty) ───
       One honest choke point shared by every /v2/trades caller — see
       src/data/polymarket_data_api.ts. */
    if (path === '/api/data-api-limiter' && method === 'GET') {
      json(res, 200, getDataApiLimiterStats());
      return;
    }

    /* ─── JSON: THE BRAIN (one model, continuous) ───
       The tape and the page both read this: whether the brain is on, which
       single model it is, how many calls succeeded/failed, and what the last
       error was. An offline brain reports its reason rather than a zero. */
    if (path === '/api/brain' && method === 'GET') {
      const brain = getBrain();
      json(res, 200, brain
        ? brain.stats()
        : { enabled: false, provider: 'none', model: 'none', reason: 'brain not initialised in this process' });
      return;
    }

    /* ─── JSON: per-lane copy links (operator control panel) ───
       Every copy_trade lane (PAPER and LIVE) with the whale addresses it
       follows right now, plus the links the operator turned OFF. */
    if (path === '/api/copy-links' && method === 'GET') {
      const denies = this.store().listWhaleDenies();
      const lanes: Array<{
        walletId: string;
        displayName: string;
        mode: string;
        paused: boolean;
        links: Array<{ address: string; enabled: boolean }>;
        copied: number;
        openCopies: number;
      }> = [];
      for (const state of this.walletManager.listWallets()) {
        if (state.assignedStrategy !== 'copy_trade') continue;
        const inst = this.engine?.getRunnerStrategy(state.walletId);
        const following =
          inst instanceof CopyTradeStrategy
            ? inst.getWhaleAddresses()
            : this.walletWhaleAddresses.get(state.walletId) ?? [];
        const seen = new Set<string>();
        const links: Array<{ address: string; enabled: boolean }> = [];
        for (const a of following) {
          const addr = a.toLowerCase();
          if (seen.has(addr)) continue;
          seen.add(addr);
          links.push({ address: addr, enabled: true });
        }
        for (const a of denies.get(state.walletId) ?? []) {
          const addr = a.toLowerCase();
          if (seen.has(addr)) continue;
          seen.add(addr);
          links.push({ address: addr, enabled: false });
        }
        const cs = inst instanceof CopyTradeStrategy ? inst.getStats() : null;
        lanes.push({
          walletId: state.walletId,
          displayName: this.walletDisplayNames.get(state.walletId) ?? state.walletId,
          mode: state.mode,
          paused: this.engine?.getPausedWallets().has(state.walletId) ?? false,
          links,
          copied: cs?.totalCopied ?? 0,
          openCopies: cs?.openPositions ?? 0,
        });
      }
      json(res, 200, { ok: true, lanes });
      return;
    }

    /* ─── JSON: per-lane copy link toggle (operator ON/OFF, persists) ─── */
    if (path === '/api/copy-links/toggle' && method === 'POST') {
      const body = await readBody(req);
      const walletId = ((body.walletId as string) || '').trim();
      const address = ((body.address as string) || '').toLowerCase().trim();
      const enable = body.enabled === true;
      if (!walletId || !/^0x[0-9a-f]{40}$/.test(address)) {
        json(res, 400, { ok: false, error: 'Need "walletId" and a valid 0x… whale address' });
        return;
      }
      const inst = this.engine?.getRunnerStrategy(walletId);
      if (!(inst instanceof CopyTradeStrategy)) {
        json(res, 404, { ok: false, error: `Wallet "${walletId}" is not a running copy_trade lane` });
        return;
      }
      if (enable) {
        inst.allowWhaleAddress(address);
        if (!inst.addWhaleAddress(address)) {
          json(res, 409, { ok: false, error: `Address ${address.slice(0, 10)}… is already followed on this lane` });
          return;
        }
        this.store().setWhaleDenied(walletId, address, false);
      } else {
        inst.denyWhaleAddress(address); // stops following immediately AND blocks the tracker bridge
        this.store().setWhaleDenied(walletId, address, true);
      }
      json(res, 200, {
        ok: true,
        walletId,
        address,
        enabled: enable,
        following: inst.getWhaleAddresses().length,
      });
      return;
    }

    /* ─── JSON: per-lane copy link ADD (operator wires ONE whale to ONE lane) ─── */
    if (path === '/api/copy-links/add' && method === 'POST') {
      const body = await readBody(req);
      const walletId = ((body.walletId as string) || '').trim();
      const address = ((body.address as string) || '').toLowerCase().trim();
      if (!walletId || !/^0x[0-9a-f]{40}$/.test(address)) {
        json(res, 400, { ok: false, error: 'Need "walletId" and a valid 0x… whale address' });
        return;
      }
      const inst = this.engine?.getRunnerStrategy(walletId);
      if (!(inst instanceof CopyTradeStrategy)) {
        json(res, 404, { ok: false, error: `Wallet "${walletId}" is not a running copy_trade lane` });
        return;
      }
      /* An explicit operator ADD clears any stale OFF first — the button push
         is the authority, not an old deny row. */
      inst.allowWhaleAddress(address);
      if (!inst.addWhaleAddress(address)) {
        json(res, 409, { ok: false, error: `Address ${address.slice(0, 10)}… is already followed on this lane` });
        return;
      }
      this.store().setWhaleDenied(walletId, address, false);
      json(res, 200, { ok: true, walletId, address, following: inst.getWhaleAddresses().length });
      return;
    }

    /* ─── JSON: per-lane copy link REMOVE (operator unwires ONE whale from ONE lane) ───
       This is NOT a block: the 60s tracker bridge may re-add a tracked whale —
       the OFF toggle is the permanent block. Remove also clears the OFF row so
       the whale vanishes from the lane's link list entirely. */
    if (path === '/api/copy-links/remove' && method === 'POST') {
      const body = await readBody(req);
      const walletId = ((body.walletId as string) || '').trim();
      const address = ((body.address as string) || '').toLowerCase().trim();
      if (!walletId || !/^0x[0-9a-f]{40}$/.test(address)) {
        json(res, 400, { ok: false, error: 'Need "walletId" and a valid 0x… whale address' });
        return;
      }
      const inst = this.engine?.getRunnerStrategy(walletId);
      if (!(inst instanceof CopyTradeStrategy)) {
        json(res, 404, { ok: false, error: `Wallet "${walletId}" is not a running copy_trade lane` });
        return;
      }
      inst.allowWhaleAddress(address);
      inst.removeWhaleAddress(address);
      this.store().setWhaleDenied(walletId, address, false);
      json(res, 200, { ok: true, walletId, address, following: inst.getWhaleAddresses().length });
      return;
    }

    /* ─── JSON: per-lane bulk prune of UNTRACKED (manual, no-stats) whales ───
       The operator picks which addresses from the client (the client derives
       the untracked list from the whale tracker). Each prune is an unwire,
       NOT a block — the OFF toggle remains the permanent block. */
    if (path === '/api/copy-links/prune-manual' && method === 'POST') {
      const body = await readBody(req);
      const walletId = ((body.walletId as string) || '').trim();
      const addresses = Array.isArray(body.addresses)
        ? (body.addresses as unknown[]).map((a) => String(a).toLowerCase().trim())
        : [];
      if (!walletId || addresses.length === 0) {
        json(res, 400, { ok: false, error: 'Need "walletId" and a non-empty "addresses" array' });
        return;
      }
      const inst = this.engine?.getRunnerStrategy(walletId);
      if (!(inst instanceof CopyTradeStrategy)) {
        json(res, 404, { ok: false, error: `Wallet "${walletId}" is not a running copy_trade lane` });
        return;
      }
      let pruned = 0;
      for (const address of addresses) {
        if (!/^0x[0-9a-f]{40}$/.test(address)) continue;
        inst.allowWhaleAddress(address);
        if (inst.removeWhaleAddress(address)) pruned++;
        this.store().setWhaleDenied(walletId, address, false);
      }
      json(res, 200, { ok: true, walletId, pruned, following: inst.getWhaleAddresses().length });
      return;
    }

    /* ─── JSON: unwire EVERY whale from one lane (operator bulk reset) ───
       Used to fully disconnect a lane from the whale universe (e.g. the
       whole-account LIVE wallet must never copy whales). Unwire semantics:
       deny rows are cleared, so a later explicit add CAN re-wire — but the
       tracker bridge and "add to every lane" skip whole-account LIVE wallets
       entirely, so a LIVE account wallet stays at zero until the operator
       deliberately re-adds whales lane by lane. */
    if (path === '/api/copy-links/clear' && method === 'POST') {
      const body = await readBody(req);
      const walletId = ((body.walletId as string) || '').trim();
      if (!walletId) {
        json(res, 400, { ok: false, error: 'Need "walletId"' });
        return;
      }
      const inst = this.engine?.getRunnerStrategy(walletId);
      if (!(inst instanceof CopyTradeStrategy)) {
        json(res, 404, { ok: false, error: `Wallet "${walletId}" is not a running copy_trade lane` });
        return;
      }
      const addresses = inst.getWhaleAddresses();
      for (const address of addresses) {
        inst.allowWhaleAddress(address);
        inst.removeWhaleAddress(address);
        this.store().setWhaleDenied(walletId, address, false);
      }
      this.walletWhaleAddresses.delete(walletId);
      this.persistPaperWallet(walletId); // persist the emptied list — no restore-resurrection
      json(res, 200, {
        ok: true,
        walletId,
        unwired: addresses.length,
        following: inst.getWhaleAddresses().length,
      });
      return;
    }

    /* ─── JSON: promote a PAPER copy lane to a LIVE twin ───
       Operator action from the Copy Trading tab: creates a LIVE_LANE on the
       one polymarket.us account that copies the SAME whale set, with its own
       budget (LIVE ALLOTTED) and its own mandatory ON/OFF button. Mirrors the
       POST /api/wallets LIVE_LANE creation law (parent paused; budgets are
       the operator's call — creation is NEVER blocked by buying power). */
    if (path === '/api/copy-links/promote-live' && method === 'POST') {
      const body = await readBody(req);
      const walletId = ((body.walletId as string) || '').trim();
      const budget = Number(body.budget ?? 0);
      if (!walletId || !Number.isFinite(budget) || budget <= 0) {
        json(res, 400, { ok: false, error: 'Need "walletId" and a "budget" number > 0' });
        return;
      }
      const paper = this.walletManager.listWallets().find((w) => w.walletId === walletId);
      if (!paper || paper.mode !== 'PAPER' || paper.assignedStrategy !== 'copy_trade') {
        json(res, 400, { ok: false, error: `"${walletId}" is not a PAPER copy lane` });
        return;
      }
      const twinId = `${walletId}_live`;
      if (this.walletManager.listWallets().some((w) => w.walletId === twinId)) {
        json(res, 409, { ok: false, error: `LIVE twin "${twinId}" already exists — it is in the REAL MONEY section above.` });
        return;
      }
      const parent = this.walletManager
        .listWallets()
        .find((w) => w.mode === 'LIVE' && !this.walletManager.liveLaneParent(w.walletId));
      if (!parent) {
        json(res, 400, { ok: false, error: 'No LIVE account wallet found. Create (and pause) the LIVE account wallet first — lanes live under it.' });
        return;
      }
      const pausedParent = this.engine?.getPausedWallets().has(parent.walletId) ?? false;
      if (!pausedParent) {
        json(res, 409, { ok: false, error: `Pause the account wallet "${parent.walletId}" first (\u23F8 on its card). An account wallet either trades itself OR hosts lanes — never both.` });
        return;
      }
      /* OPERATOR LAW (2026-11-12): twin creation is NEVER blocked by the
         account's buying power — any budget, the STOP button is the safety
         zone. Truth still logged; order time still floors spend at the
         account's real buying power. */
      const balance = await this.walletManager.getLiveAccountBalance(parent.walletId);
      const committed = this.walletManager.getLiveLanes(parent.walletId).reduce((sum, l) => sum + l.budget, 0);
      if (balance === null) {
        console.warn(
          `[live-twin] account balance unreadable — creating twin "${twinId}" anyway (operator law 2026-11-12: budgets are never blocked). Existing lanes commit $${committed.toFixed(2)}.`,
        );
      } else if (committed + budget > balance) {
        console.warn(
          `[live-twin] lanes over-subscribed: new $${budget} + existing $${committed.toFixed(2)} vs real buying power $${balance.toFixed(2)} — creating anyway (operator law 2026-11-12: the STOP button is the safety zone).`,
        );
      }
      const paperInst = this.engine?.getRunnerStrategy(walletId);
      const whales = paperInst instanceof CopyTradeStrategy ? paperInst.getWhaleAddresses() : [];
      const riskLimits = {
        maxPositionSize: budget * 0.2,
        maxExposurePerMarket: budget * 0.3,
        maxDailyLoss: budget * 0.1,
        maxOpenTrades: 10,
        maxDrawdown: 0.2,
      };
      let lane;
      try {
        lane = this.walletManager.createLiveLaneWallet(
          parent.walletId,
          { id: twinId, mode: 'LIVE_LANE', strategy: 'copy_trade', capital: budget, riskLimits },
          'copy_trade',
        );
      } catch (e) {
        json(res, 503, { ok: false, error: `Could not attach the twin to the account (${e instanceof Error ? e.message : String(e)}). Restart the bot armed so the account factory exists, then retry.` });
        return;
      }
      this.walletManager.addWallet(lane);
      this.walletManager.registerLiveLane(parent.walletId, twinId, budget);
      if (whales.length > 0) this.walletWhaleAddresses.set(twinId, whales);
      if (this.engine) {
        this.engine.addRunner(twinId, 'copy_trade', whales.length > 0 ? { whale_addresses: whales } : undefined);
      }
      this.liveLaneParents.set(twinId, parent.walletId);
      this.liveEnvWalletIds.add(twinId);
      this.dashboardWalletIds.add(twinId);
      this.persistPaperWallet(twinId);
      this.store().clearTombstone(twinId);
      json(res, 201, {
        ok: true,
        twinId,
        message: `LIVE twin "${twinId}" created on account "${parent.walletId}" — budget $${budget}${balance !== null ? ` of $${balance.toFixed(2)} buying power` : ''}, copying the same ${whales.length} whale(s). Its ON/OFF button is on its card in the REAL MONEY section. Orders stay preview-only until the bot is armed.`,
      });
      return;
    }

    /* ─── JSON: all trades across all wallets (for Trade Log) ─── */
    if (path === '/api/trades/all' && method === 'GET') {
      const allTradesMap = this.walletManager.getAllTradeHistories();
      const wallets = this.walletManager.listWallets();
      const allTrades: Array<{
        orderId: string;
        walletId: string;
        walletName: string;
        strategy: string;
        marketId: string;
        outcome: string;
        side: string;
        price: number;
        size: number;
        cost: number;
        realizedPnl: number;
        cumulativePnl: number;
        balanceAfter: number;
        timestamp: number;
      }> = [];
      for (const [walletId, trades] of allTradesMap) {
        const ws = wallets.find((w) => w.walletId === walletId);
        const walletName =
          this.walletDisplayNames.get(walletId) ?? ws?.assignedStrategy ?? walletId;
        const strategy = ws?.assignedStrategy ?? 'unknown';
        for (const t of trades) {
          allTrades.push({
            orderId: t.orderId,
            walletId: t.walletId,
            walletName,
            strategy,
            marketId: t.marketId,
            outcome: t.outcome,
            side: t.side,
            price: t.price,
            size: t.size,
            cost: t.cost,
            realizedPnl: t.realizedPnl,
            cumulativePnl: t.cumulativePnl,
            balanceAfter: t.balanceAfter,
            timestamp: t.timestamp,
          });
        }
      }
      allTrades.sort((a, b) => a.timestamp - b.timestamp);
      const totalRealizedPnl = wallets.reduce((s, w) => s + w.realizedPnl, 0);
      const totalTrades = allTrades.length;
      const winCount = allTrades.filter((t) => t.realizedPnl > 0).length;
      const lossCount = allTrades.filter((t) => t.realizedPnl < 0).length;
      const totalVolume = allTrades.reduce((s, t) => s + t.cost, 0);
      json(res, 200, {
        trades: allTrades,
        summary: {
          totalTrades,
          totalRealizedPnl: Number(totalRealizedPnl.toFixed(4)),
          winCount,
          lossCount,
          totalVolume: Number(totalVolume.toFixed(4)),
        },
      });
      return;
    }

    /* ─── JSON: trade history for a specific wallet ─── */
    if (path.startsWith('/api/trades/') && method === 'GET') {
      const walletId = decodeURIComponent(path.slice('/api/trades/'.length));
      const trades = this.walletManager.getTradeHistory(walletId);
      const walletState = this.walletManager.listWallets().find((w) => w.walletId === walletId);
      if (!walletState) {
        json(res, 404, { ok: false, error: `Wallet "${walletId}" not found` });
        return;
      }

      /* compute summary stats */
      const totalTrades = trades.length;
      const buys = trades.filter((t) => t.side === 'BUY').length;
      const sells = trades.filter((t) => t.side === 'SELL').length;
      const totalPnl = walletState.realizedPnl;
      const winningTrades = trades.filter((t) => t.realizedPnl > 0).length;
      const losingTrades = trades.filter((t) => t.realizedPnl < 0).length;
      const winRate = sells > 0 ? winningTrades / sells : 0;
      const totalVolume = trades.reduce((s, t) => s + t.cost, 0);
      const avgTradeSize = totalTrades > 0 ? totalVolume / totalTrades : 0;
      const bestTrade = trades.reduce((best, t) => (t.realizedPnl > best ? t.realizedPnl : best), 0);
      const worstTrade = trades.reduce((worst, t) => (t.realizedPnl < worst ? t.realizedPnl : worst), 0);

      json(res, 200, {
        walletId,
        strategy: walletState.assignedStrategy,
        mode: walletState.mode,
        summary: {
          totalTrades,
          buys,
          sells,
          totalPnl: Number(totalPnl.toFixed(4)),
          winningTrades,
          losingTrades,
          winRate: Number(winRate.toFixed(4)),
          totalVolume: Number(totalVolume.toFixed(4)),
          avgTradeSize: Number(avgTradeSize.toFixed(4)),
          bestTrade: Number(bestTrade.toFixed(4)),
          worstTrade: Number(worstTrade.toFixed(4)),
          capitalAllocated: walletState.capitalAllocated,
          availableBalance: Number(walletState.availableBalance.toFixed(4)),
        },
        trades,
      });
      return;
    }

    /* ─── JSON: live markets from Polymarket Gamma API ─── */
    if (path === '/api/markets' && method === 'GET') {
      try {
        const fetcher = new MarketFetcher();
        const markets = await fetcher.fetchSnapshot();
        json(res, 200, markets);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        json(res, 500, { ok: false, error: msg });
      }
      return;
    }

    /* ─── Whale API routes (delegated) ─── */
    if (path.startsWith('/api/whales') && this.whaleApi) {
      const handled = await this.whaleApi.handleRequest(req, res);
      if (handled) return;
    }

    /* ─── Console API routes ─── */
    if (path === '/api/console/stream' && method === 'GET') {
      consoleLog.addSSEClient(res);
      return;                // SSE connection stays open
    }

    if (path === '/api/console/logs' && method === 'GET') {
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
      const limit = Number(url.searchParams.get('limit')) || 500;
      const offset = Number(url.searchParams.get('offset')) || 0;
      json(res, 200, consoleLog.getEntries(limit, offset));
      return;
    }

    if (path === '/api/console/stats' && method === 'GET') {
      json(res, 200, consoleLog.getStats());
      return;
    }

    /* ─── SSE: Real-time dashboard data stream ─── */
    if (path === '/api/stream' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });
      res.write(':\n\n');  // comment to establish connection

      this.sseClients.add(res);
      req.on('close', () => this.sseClients.delete(res));

      // Send initial data immediately
      const payload = buildDashboardPayload(
        this.walletManager.listWallets(),
        this.walletManager.getAllTradeHistories(),
        this.getLiveMarketPrices(),
        this.engine?.getPausedWallets(),
        this.walletDisplayNames,
        this.getRunningWalletIds(),
      );
      res.write(`event: dashboard\ndata: ${JSON.stringify(payload)}\n\n`);
      return;
    }

    json(res, 404, { error: 'Not found' });
  }
}

/* The dashboard page itself is src/reporting/ui/dashboard.html, loaded by
   ./ui/dashboard_page (imported at the top of this file). Keep THIS file to
   routing + API only: the page is 226 KB of markup and belongs in an editor
   that understands HTML. See KAI_UI_HANDOFF.md 2. */

