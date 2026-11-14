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
        'Profits when prices converge to their correct relationship',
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
        'Includes inventory management to limit directional risk',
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
        'Uses trailing stops to protect profits',
      ],
      parameters: {
        lookbackPeriods: '1h, 4h, 24h',
        momentumThreshold: '3% move to trigger',
        trailingStop: '5% reversal to exit',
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
        stopLoss: '500 bps (5%) — maximum loss before auto-exit',
        takeProfit: '300 bps (3%) — profit target for auto-exit',
        trailingStop: '150 bps — trailing stop after activation',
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
          name: 'Take Profit',
          description: 'Closes position when PnL exceeds take_profit_bps above entry price.',
          configKeys: ['take_profit_bps'],
        },
        {
          name: 'Stop Loss',
          description: 'Closes position when PnL drops below stop_loss_bps from entry price.',
          configKeys: ['stop_loss_bps'],
        },
        {
          name: 'Trailing Stop',
          description: 'Activates after trailing_activate_bps profit, then exits if price retraces by trailing_stop_bps from the high-water mark.',
          configKeys: ['trailing_stop_bps', 'trailing_activate_bps'],
        },
        {
          name: 'Time Exit',
          description: 'Closes position after time_exit_minutes regardless of PnL to prevent capital lock-up.',
          configKeys: ['time_exit_minutes'],
        },
        {
          name: 'Whale Exit Detection',
          description: 'When the whale exits their position (detected via API polling), automatically closes the copy position.',
          configKeys: ['exit_on_whale_exit'],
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
        { key: 'stop_loss_bps', label: 'Stop Loss', type: 'number', default: 500, unit: 'bps', description: 'Close position on this much loss', group: 'Exit' },
        { key: 'take_profit_bps', label: 'Take Profit', type: 'number', default: 300, unit: 'bps', description: 'Close position on this much profit', group: 'Exit' },
        { key: 'trailing_stop_bps', label: 'Trailing Stop', type: 'number', default: 150, unit: 'bps', description: 'Trailing stop distance from high-water mark', group: 'Exit' },
        { key: 'trailing_activate_bps', label: 'Trailing Activation', type: 'number', default: 200, unit: 'bps', description: 'Profit needed before trailing stop activates', group: 'Exit' },
        { key: 'time_exit_minutes', label: 'Time Exit', type: 'number', default: 120, unit: 'min', description: 'Close position after this many minutes', group: 'Exit' },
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
        'Three exit rules (take-profit, stop-loss, time-exit) ensure capital is not locked in stale positions. All decisions are explainable with market data and rules \u2014 no AI, no web research, no black boxes.',
      howItWorks: [
        'Scans all active markets every tick (default 5 seconds)',
        'Applies 7 cascading filters: Liquidity \u2192 Probability Band \u2192 Spread \u2192 Time-to-Resolution \u2192 Anti-Chasing \u2192 Flow/Pressure \u2192 Cluster Exposure',
        'Markets that pass all 7 filters generate a BUY signal on the leading outcome',
        'Computes a Setup Score (0\u20131) from spread tightness, depth, order flow, and time horizon',
        'Sizes position: base_risk_pct \u00d7 capital \u00d7 setup_score, capped by per-market and MLE limits',
        'Places passive limit order near best bid (post-only style) with configurable TTL',
        'Monitors open positions for take-profit (+200 bps), stop-loss (-150 bps), and time exit',
        'Tracks daily/weekly PnL, cluster exposure, and rate limits per wallet',
      ],
      parameters: {
        'min_prob / max_prob': '65\u201396% — probability band for the leading outcome',
        'max_spread_bps': '200 bps — maximum bid-ask spread allowed',
        'max_days_to_resolution': '14 days — prefer short/medium horizons',
        'spike_pct': '8% — reject markets with recent price spikes',
        'min_imbalance': '10% — minimum orderbook imbalance or net flow required',
        'base_risk_pct': '0.5% of capital per trade (before Setup Score scaling)',
        'take_profit / stop_loss': '+200 / -150 bps from entry',
        'time_exit_hours': '48h — close stale positions',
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
    'Content-Type': 'application/json',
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

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   Full HTML Dashboard — three-tab SPA
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
function getDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>PolyMarket Strategies</title>
<style>
/* ═══ Design tokens ═══ */
:root {
  --bg:       #0b0e11;
  --surface:  #151a21;
  --surface2: #1c2330;
  --border:   #1e2630;
  --text:     #e4e8ed;
  --muted:    #8892a0;
  --accent:   #4f8ff7;
  --accent2:  #6366f1;
  --green:    #00d68f;
  --red:      #ff4d6a;
  --yellow:   #ffc107;
  --orange:   #f97316;
  --purple:   #a855f7;
  --radius:   12px;
  --radius-sm:8px;
}
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:var(--bg);color:var(--text);min-height:100vh}

/* ═══ Header / Nav ═══ */
.header{display:flex;align-items:center;padding:0 32px;height:60px;background:var(--surface);border-bottom:1px solid var(--border);gap:32px}
.header .logo{font-size:18px;font-weight:800;letter-spacing:-.5px;white-space:nowrap}
.header .logo span{color:var(--accent)}
.tabs{display:flex;gap:2px}
.tab-btn{background:transparent;border:none;color:var(--muted);padding:18px 20px;font-size:13px;font-weight:600;cursor:pointer;border-bottom:2px solid transparent;transition:all .2s;letter-spacing:.3px}
.tab-btn:hover{color:var(--text)}
.tab-btn.active{color:var(--accent);border-bottom-color:var(--accent)}
.header-right{margin-left:auto;display:flex;align-items:center;gap:14px}
.pulse{width:8px;height:8px;border-radius:50%;background:var(--green);display:inline-block;animation:pulse-anim 2s ease-in-out infinite}
@keyframes pulse-anim{0%,100%{opacity:1}50%{opacity:.3}}
.header-ts{font-size:11px;color:var(--muted)}

/* ═══ Main container ═══ */
.main{max-width:1440px;margin:0 auto;padding:24px 32px}
.tab-pane{display:none}
.tab-pane.active{display:block}

/* ═══ Summary cards ═══ */
.summary-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px;margin-bottom:24px}
.s-card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:20px}
.s-card .label{font-size:11px;text-transform:uppercase;letter-spacing:.6px;color:var(--muted);margin-bottom:6px}
.s-card .value{font-size:26px;font-weight:700}
.pnl-pos{color:var(--green)}.pnl-neg{color:var(--red)}.pnl-zero{color:var(--muted)}

/* ═══ Wallet cards ═══ */
.wallet-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(420px,1fr));gap:18px}
.w-card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);overflow:hidden;transition:border-color .2s}
.w-card:hover{border-color:var(--accent)}
.w-hdr{display:flex;justify-content:space-between;align-items:center;padding:14px 18px;border-bottom:1px solid var(--border)}
.w-hdr .w-left{display:flex;align-items:center;gap:10px}
.w-id{font-weight:700;font-size:15px}.w-strat{color:var(--accent);font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.4px}
.badge{font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;padding:3px 8px;border-radius:4px}
.badge-PAPER{background:rgba(0,214,143,.12);color:var(--green)}
.badge-LIVE{background:rgba(255,77,106,.12);color:var(--red)}
.badge-LIVE_LANE{background:rgba(255,159,64,.14);color:#ff9f43}
.w-body{padding:14px 18px}
.m-row{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:14px}
.m-cell{text-align:center}.m-label{font-size:10px;text-transform:uppercase;letter-spacing:.4px;color:var(--muted);margin-bottom:3px}.m-val{font-size:17px;font-weight:700}
.risk-sec{margin-bottom:12px}.risk-sec .r-title{font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:var(--muted);margin-bottom:8px}
.risk-bars{display:flex;flex-direction:column;gap:5px}
.rb-row{display:flex;align-items:center;gap:8px}
.rb-row .rb-label{width:110px;font-size:11px;color:var(--muted);flex-shrink:0}
.rb-track{flex:1;height:5px;background:rgba(255,255,255,.06);border-radius:3px;overflow:hidden}
.rb-fill{height:100%;border-radius:3px;transition:width .5s}
.bar-ok{background:var(--green)}.bar-warn{background:var(--yellow)}.bar-danger{background:var(--red)}
.rb-row .rb-val{width:48px;text-align:right;font-size:11px;font-weight:600}
.pos-sec .p-title{font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:var(--muted);margin-bottom:6px}
.pos-sec{margin-top:10px;border-top:1px solid var(--border);padding-top:10px}
.pos-title{font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:var(--muted);margin-bottom:6px;font-weight:600}
.pos-list{display:flex;flex-direction:column;gap:3px}
.pos-row{display:flex;align-items:center;gap:8px;font-size:11px;padding:3px 0;border-bottom:1px solid rgba(255,255,255,.03)}
.pos-mkt{flex:1;color:var(--text);font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:160px}
.pos-out{width:30px;font-weight:700;font-size:10px}
.pos-sz{width:50px;text-align:right;color:var(--muted);font-size:10px}
.pos-pnl{width:65px;text-align:right;font-weight:700;font-size:11px}
table{width:100%;border-collapse:collapse}th{font-size:10px;text-transform:uppercase;letter-spacing:.4px;color:var(--muted);text-align:left;padding:5px 0;border-bottom:1px solid var(--border)}
td{font-size:12px;padding:5px 0;border-bottom:1px solid var(--border)}.o-YES{color:var(--green);font-weight:600}.o-NO{color:var(--red);font-weight:600}
.empty{color:var(--muted);font-size:12px;font-style:italic}

/* ═══ Toggle switch ═══ */
.toggle-btn{display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:20px;border:none;font-size:11px;font-weight:700;cursor:pointer;transition:all .2s;text-transform:uppercase;letter-spacing:.4px}
.toggle-btn.running{background:rgba(0,214,143,.12);color:var(--green);border:1px solid rgba(0,214,143,.25)}
.toggle-btn.running:hover{background:rgba(0,214,143,.2)}
.toggle-btn.paused{background:rgba(255,193,7,.12);color:var(--yellow);border:1px solid rgba(255,193,7,.25)}
.toggle-btn.paused:hover{background:rgba(255,193,7,.2)}
.toggle-dot{width:6px;height:6px;border-radius:50%;animation:pulse-anim 2s ease-in-out infinite}
.toggle-btn.running .toggle-dot{background:var(--green)}
.toggle-btn.paused .toggle-dot{background:var(--yellow);animation:none}

/* ═══ Wallets Tab ═══ */
.section-title{font-size:20px;font-weight:700;margin-bottom:18px;display:flex;align-items:center;gap:10px}
.section-title .icon{font-size:22px}
.form-box{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:24px;margin-bottom:24px}
.form-box h3{font-size:16px;font-weight:700;margin-bottom:16px}
.form-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:14px;margin-bottom:16px}
.fg label{display:block;font-size:11px;text-transform:uppercase;letter-spacing:.4px;color:var(--muted);margin-bottom:5px}
.fg input,.fg select{width:100%;background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius-sm);padding:9px 12px;color:var(--text);font-size:13px;outline:none;transition:border-color .2s}
.fg input:focus,.fg select:focus{border-color:var(--accent)}
.fg select{-webkit-appearance:none;appearance:none;cursor:pointer}
.form-actions{display:flex;gap:12px;align-items:center;flex-wrap:wrap}
.btn{padding:10px 22px;border-radius:var(--radius-sm);border:none;font-size:13px;font-weight:600;cursor:pointer;transition:all .15s}
.btn-primary{background:var(--accent);color:#fff}.btn-primary:hover{background:#3b7ce6}
.btn-danger{background:rgba(255,77,106,.15);color:var(--red);border:1px solid rgba(255,77,106,.25)}.btn-danger:hover{background:rgba(255,77,106,.25)}
.btn-sm{padding:6px 14px;font-size:11px}
.form-msg{font-size:13px;padding:8px 14px;border-radius:var(--radius-sm);display:none}
.form-msg.ok{display:block;background:rgba(0,214,143,.1);color:var(--green);border:1px solid rgba(0,214,143,.2)}
.form-msg.err{display:block;background:rgba(255,77,106,.1);color:var(--red);border:1px solid rgba(255,77,106,.2)}
.wallet-table{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);overflow:hidden}
.wallet-table table{width:100%}
.wallet-table th{padding:12px 18px;background:var(--surface2);font-size:11px}
.wallet-table td{padding:12px 18px;font-size:13px}
.wallet-table tr:hover td{background:rgba(79,143,247,.04)}
.wallet-table tbody tr{cursor:pointer;transition:background .15s}
.wallet-table tbody tr:hover td{background:rgba(79,143,247,.08)}

/* ═══ Copy Trading Tab ═══ */
.ct-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(420px,1fr));gap:14px}
.ct-card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:14px;display:flex;flex-direction:column;gap:10px}
.ct-card.live{border-color:rgba(255,77,106,.45);box-shadow:inset 3px 0 0 var(--red)}
.ct-card.paper{border-color:var(--border);box-shadow:inset 3px 0 0 var(--blue)}
.ct-sub{font-size:11px;color:var(--muted);line-height:1.5}

/* ═══ Strategies Tab ═══ */
.strat-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(440px,1fr));gap:18px}
.strat-card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);overflow:hidden;transition:border-color .2s}
.strat-card:hover{border-color:var(--accent2)}
.strat-hdr{padding:18px 20px;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;align-items:flex-start;gap:12px}
.strat-hdr .strat-name{font-size:17px;font-weight:700}
.strat-hdr .strat-cat{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.5px;color:var(--accent2);margin-top:3px}
.strat-risk{font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;padding:4px 10px;border-radius:20px;white-space:nowrap;flex-shrink:0;margin-top:2px}
.risk-Low{background:rgba(0,214,143,.12);color:var(--green)}
.risk-Low-Medium{background:rgba(0,214,143,.08);color:#5cd6a5}
.risk-Medium{background:rgba(255,193,7,.12);color:var(--yellow)}
.risk-Medium-High{background:rgba(249,115,22,.12);color:var(--orange)}
.risk-High{background:rgba(255,77,106,.12);color:var(--red)}
.risk-Depends{background:rgba(168,85,247,.12);color:var(--purple)}
.strat-body{padding:18px 20px}
.strat-desc{font-size:13px;color:var(--muted);line-height:1.6;margin-bottom:16px}
.strat-section-label{font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:var(--accent);font-weight:600;margin-bottom:8px}
.strat-steps{list-style:none;margin-bottom:16px}
.strat-steps li{font-size:12px;color:var(--text);padding:4px 0 4px 18px;position:relative;line-height:1.5}
.strat-steps li::before{content:'';position:absolute;left:0;top:11px;width:6px;height:6px;border-radius:50%;background:var(--accent2)}
.param-grid{display:grid;grid-template-columns:1fr 1fr;gap:6px 16px;margin-bottom:14px}
.param-grid .pk{font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:.3px}
.param-grid .pv{font-size:12px;color:var(--text)}
.strat-ideal{font-size:12px;color:var(--green);font-style:italic;margin-top:4px}
.strat-wallets{margin-top:12px;padding-top:12px;border-top:1px solid var(--border)}
.strat-wallets .sw-label{font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:var(--muted);margin-bottom:6px}
.sw-tags{display:flex;gap:6px;flex-wrap:wrap}
.sw-tag{font-size:11px;padding:3px 8px;border-radius:4px;background:var(--surface2);color:var(--text);border:1px solid var(--border)}
.sw-none{font-size:11px;color:var(--muted);font-style:italic}
.use-btn{margin-top:12px}.use-btn .btn{font-size:12px;padding:7px 16px;background:var(--accent2);color:#fff;border:none;border-radius:var(--radius-sm);cursor:pointer}
.use-btn .btn:hover{background:#5558e6}

/* ═══ Strategy Detail Panel ═══ */
.strat-detail{display:none;animation:slideIn .25s ease-out}
.strat-detail.open{display:block}
@keyframes slideIn{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:translateY(0)}}
.strat-detail-hdr{display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:24px;gap:16px}
.strat-detail-hdr .strat-detail-left{flex:1}
.strat-detail-hdr .strat-detail-title{font-size:28px;font-weight:800;letter-spacing:-.5px;margin-bottom:4px}
.strat-detail-hdr .strat-detail-meta{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:8px}
.strat-detail-tag{font-size:10px;padding:3px 8px;border-radius:12px;background:var(--surface2);color:var(--muted);border:1px solid var(--border)}
.strat-detail-long{font-size:14px;line-height:1.7;color:var(--muted);margin-bottom:28px}
.strat-detail-grid{display:grid;grid-template-columns:1fr 1fr;gap:20px;margin-bottom:28px}
@media(max-width:900px){.strat-detail-grid{grid-template-columns:1fr}}
.strat-detail-section{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:20px}
.strat-detail-section h4{font-size:14px;font-weight:700;margin-bottom:14px;display:flex;align-items:center;gap:8px}
.strat-detail-section h4 .sd-icon{font-size:16px}
.filter-pipeline{display:flex;flex-direction:column;gap:10px}
.filter-item{background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius-sm);padding:14px;transition:border-color .2s}
.filter-item:hover{border-color:var(--accent)}
.filter-item .fi-label{font-size:13px;font-weight:700;color:var(--accent);margin-bottom:4px}
.filter-item .fi-desc{font-size:12px;color:var(--muted);line-height:1.5}
.filter-item .fi-keys{margin-top:6px;display:flex;gap:4px;flex-wrap:wrap}
.filter-item .fi-key{font-size:10px;padding:2px 6px;border-radius:3px;background:rgba(79,143,247,.1);color:var(--accent);font-family:monospace}
.exit-rule{padding:12px 0;border-bottom:1px solid var(--border)}
.exit-rule:last-child{border-bottom:none}
.exit-rule .er-name{font-size:13px;font-weight:600;color:var(--text);margin-bottom:4px}
.exit-rule .er-desc{font-size:12px;color:var(--muted);line-height:1.5}
.sizing-steps{list-style:none;counter-reset:step}
.sizing-steps li{font-size:12px;color:var(--text);padding:6px 0 6px 28px;position:relative;line-height:1.5;counter-increment:step}
.sizing-steps li::before{content:counter(step);position:absolute;left:0;top:6px;width:20px;height:20px;border-radius:50%;background:var(--accent2);color:#fff;font-size:10px;font-weight:700;display:flex;align-items:center;justify-content:center}
.risk-item{display:flex;gap:10px;padding:8px 0;border-bottom:1px solid var(--border)}
.risk-item:last-child{border-bottom:none}
.risk-item .ri-badge{flex-shrink:0;width:8px;height:8px;border-radius:50%;background:var(--red);margin-top:5px}
.risk-item .ri-name{font-size:12px;font-weight:600;color:var(--text);min-width:140px;flex-shrink:0}
.risk-item .ri-desc{font-size:12px;color:var(--muted);line-height:1.4}
.config-table{width:100%;border-collapse:collapse}
.config-table th{font-size:10px;text-transform:uppercase;letter-spacing:.4px;color:var(--muted);text-align:left;padding:8px 6px;border-bottom:2px solid var(--border);background:var(--surface2)}
.config-table td{font-size:12px;padding:8px 6px;border-bottom:1px solid var(--border)}
.config-table tr:hover td{background:rgba(79,143,247,.03)}
.config-table .cfg-key{font-family:monospace;color:var(--accent);font-weight:600;font-size:11px}
.config-table .cfg-val{font-weight:700}
.config-group-hdr td{background:var(--surface2);font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:var(--accent2);padding:10px 6px}
.live-wallet-card{background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius-sm);padding:12px;display:flex;justify-content:space-between;align-items:center;margin-bottom:8px}
.live-wallet-card .lw-id{font-weight:700;font-size:13px}
.live-wallet-card .lw-stats{display:flex;gap:16px;font-size:12px;color:var(--muted)}

/* ═══ Whale Address Management ═══ */
.whale-mgmt{margin-top:20px}
.whale-mgmt-section{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:20px}
.whale-add-form{display:flex;gap:10px;margin-bottom:16px}
.whale-add-form input{flex:1;background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius-sm);padding:10px 14px;color:var(--text);font-size:13px;font-family:monospace;outline:none;transition:border-color .2s}
.whale-add-form input:focus{border-color:var(--accent)}
.whale-add-form input::placeholder{color:var(--muted);font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif}
.whale-add-btn{background:var(--accent2);color:#fff;border:none;border-radius:var(--radius-sm);padding:10px 20px;font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap;transition:background .2s}
.whale-add-btn:hover{background:#5558e6}
.whale-add-btn:disabled{opacity:.5;cursor:not-allowed}
.whale-list{display:flex;flex-direction:column;gap:8px}
.whale-item{display:flex;align-items:center;justify-content:space-between;background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius-sm);padding:12px 16px;transition:border-color .2s}
.whale-item:hover{border-color:var(--accent)}
.whale-item-left{display:flex;align-items:center;gap:12px;flex:1;min-width:0}
.whale-addr{font-family:monospace;font-size:13px;color:var(--accent);word-break:break-all}
.whale-stats{display:flex;gap:12px;align-items:center;flex-shrink:0}
.whale-stat{font-size:11px;color:var(--muted);white-space:nowrap}
.whale-stat .ws-val{font-weight:700;color:var(--text)}
.whale-stat.positive .ws-val{color:var(--green)}
.whale-stat.negative .ws-val{color:var(--red)}
.whale-badge{font-size:10px;padding:2px 8px;border-radius:10px;font-weight:600;text-transform:uppercase;letter-spacing:.3px}
.whale-badge.active{background:rgba(0,214,143,.12);color:var(--green)}
.whale-badge.paused{background:rgba(255,193,7,.12);color:var(--yellow)}
.whale-remove-btn{background:transparent;border:1px solid var(--border);border-radius:var(--radius-sm);padding:6px 12px;color:var(--red);font-size:11px;cursor:pointer;transition:all .2s;margin-left:12px}
.whale-remove-btn:hover{background:rgba(255,77,106,.1);border-color:var(--red)}
.whale-empty{color:var(--muted);font-size:13px;font-style:italic;text-align:center;padding:24px}
.whale-msg{font-size:12px;padding:8px 12px;border-radius:var(--radius-sm);margin-bottom:12px;display:none}
.whale-msg.ok{background:rgba(0,214,143,.1);color:var(--green);display:block}
.whale-msg.err{background:rgba(255,77,106,.1);color:var(--red);display:block}

/* ═══ Footer ═══ */
footer{text-align:center;padding:24px;color:var(--muted);font-size:11px;border-top:1px solid var(--border)}

/* ═══ Responsive ═══ */
@media(max-width:900px){
  .header{padding:0 16px;gap:16px}
  .main{padding:16px}
  .wallet-grid,.strat-grid{grid-template-columns:1fr}
  .m-row{grid-template-columns:repeat(2,1fr)}
  .form-grid{grid-template-columns:1fr 1fr}
}
@media(max-width:600px){
  .tabs{gap:0}
  .tab-btn{padding:16px 12px;font-size:12px}
  .form-grid{grid-template-columns:1fr}
  .param-grid{grid-template-columns:1fr}
}

/* ═══ Analytics Tab ═══ */
.chart-bar{position:absolute;bottom:0;background:var(--accent);border-radius:2px 2px 0 0;min-width:2px;transition:height .3s}
.chart-bar.neg{background:var(--red)}
.chart-line-container{position:relative;width:100%;height:100%}
.chart-line-container svg{width:100%;height:100%}
.an-stat-card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:16px;text-align:center}
.an-stat-card .label{font-size:10px;text-transform:uppercase;letter-spacing:.5px;color:var(--muted);margin-bottom:5px}
.an-stat-card .value{font-size:22px;font-weight:700}
.an-stat-card .sub{font-size:11px;color:var(--muted);margin-top:3px}

/* ═══ Wallet Detail Overlay ═══ */
#wallet-detail-overlay{display:none;position:fixed;top:0;left:0;right:0;bottom:0;background:var(--bg);z-index:1000;overflow-y:auto}
#wallet-detail-overlay.active{display:block}
.wd-header{display:flex;align-items:center;justify-content:space-between;padding:20px 32px;border-bottom:1px solid var(--border);position:sticky;top:0;background:var(--bg);z-index:10}
.wd-header h2{font-size:20px;font-weight:700;display:flex;align-items:center;gap:10px}
.wd-back{background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius-sm);padding:8px 16px;color:var(--text);font-size:13px;cursor:pointer;font-weight:600}
.wd-back:hover{background:var(--surface)}
.wd-content{padding:24px 32px;max-width:1400px;margin:0 auto}
.wd-summary{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:12px;margin-bottom:24px}
.wd-stat{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-sm);padding:14px;text-align:center}
.wd-stat .label{font-size:10px;text-transform:uppercase;letter-spacing:.5px;color:var(--muted);margin-bottom:4px}
.wd-stat .value{font-size:20px;font-weight:700}
.wd-section{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:20px;margin-bottom:20px}
.wd-section h3{font-size:15px;font-weight:700;margin-bottom:14px;display:flex;align-items:center;gap:8px}
.wd-chart{width:100%;height:200px;background:var(--surface2);border-radius:var(--radius-sm);overflow:hidden;position:relative}
.wd-chart svg{width:100%;height:100%}
.wd-risk-bars{display:flex;flex-direction:column;gap:10px;margin-top:10px}
.wd-rb{display:flex;align-items:center;gap:10px}
.wd-rb .lbl{width:140px;font-size:12px;color:var(--muted)}
.wd-rb .track{flex:1;height:8px;background:rgba(255,255,255,.06);border-radius:4px;overflow:hidden}
.wd-rb .fill{height:100%;border-radius:4px;transition:width .5s}
.wd-rb .val{width:60px;text-align:right;font-size:12px;font-weight:600}
.wd-trades-table{width:100%;border-collapse:collapse}
.wd-trades-table th{font-size:10px;text-transform:uppercase;letter-spacing:.5px;color:var(--muted);text-align:left;padding:8px 10px;border-bottom:1px solid var(--border);position:sticky;top:0;background:var(--surface)}
.wd-trades-table td{font-size:12px;padding:8px 10px;border-bottom:1px solid var(--border)}
.wd-trades-table tr:hover td{background:rgba(79,143,247,.04)}
.wd-mkt-table{width:100%;border-collapse:collapse}
.wd-mkt-table th{font-size:10px;text-transform:uppercase;letter-spacing:.5px;color:var(--muted);text-align:left;padding:8px 10px;border-bottom:1px solid var(--border)}
.wd-mkt-table td{font-size:12px;padding:8px 10px;border-bottom:1px solid var(--border)}
.wd-2col{display:grid;grid-template-columns:1fr 1fr;gap:20px}
@media(max-width:900px){.wd-2col{grid-template-columns:1fr}}

/* ═══ Wallet Detail Drill-Down Modal ═══ */
#wd-drill-modal{display:none;position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.65);z-index:2000;overflow-y:auto}
#wd-drill-modal.active{display:block}
.wd-drill-box{max-width:900px;margin:40px auto;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:28px;position:relative;animation:slideIn .2s ease-out}
.wd-drill-close{position:absolute;top:14px;right:18px;background:none;border:none;color:var(--muted);font-size:22px;cursor:pointer;line-height:1}
.wd-drill-close:hover{color:var(--text)}
.wd-drill-title{font-size:18px;font-weight:700;margin-bottom:6px;display:flex;align-items:center;gap:10px}
.wd-drill-subtitle{font-size:12px;color:var(--muted);margin-bottom:20px;word-break:break-all}
.wd-drill-stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:10px;margin-bottom:22px}
.wd-drill-stat{background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius-sm);padding:12px;text-align:center}
.wd-drill-stat .label{font-size:10px;text-transform:uppercase;letter-spacing:.5px;color:var(--muted);margin-bottom:4px}
.wd-drill-stat .value{font-size:18px;font-weight:700}
.wd-drill-table{width:100%;border-collapse:collapse;margin-top:12px}
.wd-drill-table th{font-size:10px;text-transform:uppercase;letter-spacing:.4px;color:var(--muted);text-align:left;padding:8px 10px;border-bottom:1px solid var(--border);background:var(--surface2);position:sticky;top:0}
.wd-drill-table td{font-size:12px;padding:8px 10px;border-bottom:1px solid var(--border)}
.wd-drill-table tr:hover td{background:rgba(79,143,247,.04)}
.clickable-row{cursor:pointer;transition:background .15s}
.clickable-row:hover td{background:rgba(79,143,247,.08) !important}

/* ═══ Wallet Detail Tabs ═══ */
.wd-tabs{display:flex;gap:0;border-bottom:2px solid var(--border);margin-bottom:24px;position:sticky;top:0;background:var(--bg);z-index:5;padding-top:4px}
.wd-tab{padding:12px 24px;font-size:13px;font-weight:600;color:var(--muted);cursor:pointer;border:none;background:none;border-bottom:2px solid transparent;margin-bottom:-2px;transition:all .2s;white-space:nowrap}
.wd-tab:hover{color:var(--text);background:rgba(79,143,247,.04)}
.wd-tab.active{color:var(--accent);border-bottom-color:var(--accent)}
.wd-tab-panel{display:none}
.wd-tab-panel.active{display:block}

/* ═══ Wallet Settings Form ═══ */
.ws-section{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:24px;margin-bottom:20px}
.ws-section h3{font-size:15px;font-weight:700;margin-bottom:16px;display:flex;align-items:center;gap:8px}
.ws-form-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:16px}
.ws-field{display:flex;flex-direction:column;gap:6px}
.ws-field label{font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:var(--muted);font-weight:600}
.ws-field input,.ws-field select{background:var(--surface2);border:1px solid var(--border);border-radius:var(--radius-sm);padding:10px 14px;color:var(--text);font-size:14px;font-weight:500;transition:border-color .2s}
.ws-field input:focus,.ws-field select:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px rgba(79,143,247,.15)}
.ws-field input:disabled{opacity:.5;cursor:not-allowed}
.ws-field .hint{font-size:10px;color:var(--muted);margin-top:2px}
.ws-actions{display:flex;gap:10px;margin-top:18px;align-items:center}
.ws-msg{font-size:12px;margin-left:auto;padding:6px 12px;border-radius:var(--radius-sm)}
.ws-msg.ok{color:var(--green);background:rgba(0,214,143,.08)}
.ws-msg.err{color:var(--red);background:rgba(255,77,106,.08)}

/* Status/Toggle in detail panel */
.wd-status-bar{display:flex;align-items:center;gap:16px;padding:16px 20px;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);margin-bottom:20px}
.wd-status-indicator{width:12px;height:12px;border-radius:50%;flex-shrink:0}
.wd-status-indicator.running{background:var(--green);box-shadow:0 0 8px rgba(0,214,143,.4)}
.wd-status-indicator.paused{background:var(--yellow);box-shadow:0 0 8px rgba(255,193,7,.4)}
.wd-status-text{font-size:14px;font-weight:600;flex:1}
.wd-status-text .sub{font-size:12px;color:var(--muted);font-weight:400;margin-left:8px}

/* Danger zone */
.ws-danger{background:rgba(255,77,106,.04);border:1px solid rgba(255,77,106,.2);border-radius:var(--radius);padding:24px;margin-top:20px}
.ws-danger h3{color:var(--red)}
.ws-danger p{font-size:12px;color:var(--muted);margin-bottom:14px}

/* ═══ Console Sub-Tabs ═══ */
.con-sub-tabs{display:flex;gap:0;border-bottom:2px solid var(--border);margin-bottom:16px}
.con-sub-tab{padding:10px 22px;font-size:13px;font-weight:600;color:var(--muted);cursor:pointer;border:none;background:none;border-bottom:2px solid transparent;margin-bottom:-2px;transition:all .2s;white-space:nowrap;display:flex;align-items:center;gap:6px}
.con-sub-tab:hover{color:var(--text);background:rgba(79,143,247,.04)}
.con-sub-tab.active{color:var(--accent);border-bottom-color:var(--accent)}
.con-sub-panel{display:none}
.con-sub-panel.active{display:block}

/* ═══ Trade Log ═══ */
.tl-total-banner{background:linear-gradient(135deg,var(--surface) 0%,var(--surface2) 100%);border:1px solid var(--border);border-radius:var(--radius);padding:28px 32px;margin-bottom:20px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:16px}
.tl-total-pnl{font-size:42px;font-weight:800;font-family:'JetBrains Mono','Fira Code',monospace;letter-spacing:-1px}
.tl-total-label{font-size:11px;text-transform:uppercase;letter-spacing:1px;color:var(--muted);margin-bottom:4px}
.tl-stats-row{display:flex;gap:24px;flex-wrap:wrap;align-items:center}
.tl-stat{text-align:center}
.tl-stat .label{font-size:10px;text-transform:uppercase;letter-spacing:.5px;color:var(--muted);margin-bottom:2px}
.tl-stat .value{font-size:18px;font-weight:700}
.tl-toolbar{display:flex;align-items:center;gap:10px;margin-bottom:12px;flex-wrap:wrap}
.tl-toolbar select,.tl-toolbar input{background:var(--surface2);color:var(--text);border:1px solid var(--border);padding:6px 10px;border-radius:6px;font-size:12px}
.tl-toolbar input{flex:1;min-width:140px}
.tl-table-wrap{overflow-y:auto;max-height:calc(100vh - 380px);border:1px solid var(--border);border-radius:var(--radius-sm)}
.tl-table{width:100%;border-collapse:collapse;font-size:12px}
.tl-table th{font-size:10px;text-transform:uppercase;letter-spacing:.5px;color:var(--muted);text-align:left;padding:10px 12px;border-bottom:1px solid var(--border);background:var(--surface);position:sticky;top:0;z-index:1}
.tl-table td{padding:8px 12px;border-bottom:1px solid rgba(255,255,255,.04);white-space:nowrap}
.tl-table tbody tr{transition:background .15s}
.tl-table tbody tr:hover td{background:rgba(79,143,247,.05)}
.tl-table .side-buy{color:var(--green);font-weight:600}
.tl-table .side-sell{color:var(--red);font-weight:600}
.tl-table .pnl-cell{font-weight:600;font-family:'JetBrains Mono','Fira Code',monospace}
.tl-empty{text-align:center;padding:60px 20px;color:var(--muted);font-size:14px}
.tl-empty .icon{font-size:40px;margin-bottom:12px}
.tl-live-dot{width:8px;height:8px;border-radius:50%;background:var(--green);display:inline-block;animation:pulse 2s infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.3}}
.tl-badge{font-size:10px;font-weight:700;padding:2px 8px;border-radius:10px;display:inline-block}
.tl-badge-buy{background:rgba(0,214,143,.12);color:var(--green)}
.tl-badge-sell{background:rgba(255,77,106,.12);color:var(--red)}
.tl-wallet-tag{font-size:11px;padding:2px 8px;border-radius:8px;background:rgba(79,143,247,.1);color:var(--accent);font-weight:500;display:inline-block;max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tl-market-id{font-size:11px;color:var(--muted);max-width:180px;overflow:hidden;text-overflow:ellipsis;display:inline-block;vertical-align:middle}
.tl-footer{display:flex;justify-content:space-between;align-items:center;margin-top:12px;font-size:11px;color:var(--muted)}
</style>
</head>
<body>

<!-- ═══ WALLET DETAIL OVERLAY ═══ -->
<div id="wallet-detail-overlay">
  <div class="wd-header">
    <h2><span>\uD83D\uDCB0</span> <span id="wd-title">Wallet Detail</span></h2>
    <button class="wd-back" onclick="closeWalletDetail()">\u2190 Back to Dashboard</button>
  </div>
  <div class="wd-content" id="wd-content"></div>
</div>

<!-- ═══ DRILL-DOWN MODAL ═══ -->
<div id="wd-drill-modal">
  <div class="wd-drill-box">
    <button class="wd-drill-close" onclick="closeDrillDown()">\u2715</button>
    <div id="wd-drill-content"></div>
  </div>
</div>

<!-- ═══ HEADER ═══ -->
<div class="header">
  <div class="logo"><span>Poly</span>Market Strategies</div>
  <div class="tabs">
    <button class="tab-btn active" data-tab="dashboard">Dashboard</button>
    <button class="tab-btn" data-tab="live">&#128308; LIVE THINGS</button>
    <button class="tab-btn" data-tab="copytrade">🤖 Copy Trading</button>
    <button class="tab-btn" data-tab="markets">Markets</button>
    <button class="tab-btn" data-tab="wallets">Wallets</button>
    <button class="tab-btn" data-tab="strategies">Strategies</button>
    <button class="tab-btn" data-tab="analytics">Analytics</button>
    <button class="tab-btn" data-tab="whales">🐋 Whales</button>
    <button class="tab-btn" data-tab="console">📟 Console</button>
  </div>
  <div class="header-right">
    <span class="pulse"></span>
    <span class="header-ts" id="hdr-ts">Loading\u2026</span>
  </div>
</div>

<!-- ═══ MAIN CONTENT ═══ -->
<div class="main">

<!-- ═════════════ TAB 1: DASHBOARD ═════════════ -->
<div class="tab-pane active" id="pane-dashboard">
  <div class="summary-row" id="summary"></div>
  <div class="wallet-grid" id="wallets"></div>
</div>

<!-- ═════════════ TAB 1B: LIVE THINGS (real money only) ═════════════ -->
<div class="tab-pane" id="pane-live">
  <div class="summary-row" id="summary-live"></div>
  <div class="wallet-grid" id="wallets-live"></div>
</div>

<!-- ═════════════ TAB 2: WALLETS ═════════════ -->
<div class="tab-pane" id="pane-wallets">
  <div class="section-title"><span class="icon">\uD83D\uDCB0</span> Wallet Management</div>

  <div class="form-box">
    <h3>Create New Wallet</h3>
    <div class="form-grid">
      <div class="fg"><label>Wallet ID</label><input id="cw-id" placeholder="e.g. wallet_4"></div>
      <div class="fg"><label>Mode</label>
        <select id="cw-mode"><option value="PAPER">PAPER (live book, no real orders)</option><option value="LIVE">LIVE (your polymarket.us account - wired immediately)</option><option value="LIVE_LANE">LIVE Lane (one strategy with its own budget on your LIVE account)</option></select>
      </div>
      <div class="fg" id="cw-parent-row" style="display:none;grid-column:1 / -1"><label>LIVE Account (parent wallet)</label><select id="cw-parent"></select><div style="font-size:11px;opacity:.7;margin-top:4px">The parent stays PAUSED and only hosts lanes. Each lane runs ONE strategy with its own budget; the lane's START/PAUSE button turns that strategy on/off.</div></div>
      <div class="fg"><label>Strategy</label><select id="cw-strategy"></select></div>
      <div class="fg"><label>Capital ($)</label><input id="cw-capital" type="number" min="1" value="500" placeholder="500"></div>
      <div class="fg"><label>Max Position Size</label><input id="cw-maxpos" type="number" placeholder="auto"></div>
      <div class="fg"><label>Max Exposure / Market</label><input id="cw-maxexp" type="number" placeholder="auto"></div>
      <div class="fg"><label>Max Daily Loss</label><input id="cw-maxloss" type="number" placeholder="auto"></div>
      <div class="fg"><label>Max Open Trades</label><input id="cw-maxtrades" type="number" value="10" placeholder="10"></div>
      <div class="fg" id="cw-whales-row" style="display:none;grid-column:1 / -1"><label>🐋 Whale Wallet Addresses (this wallet will copy-trade them)</label><textarea id="cw-whales" rows="2" placeholder="0x… 0x… — real Polymarket proxy wallet ADDRESSES (not usernames). Separate with commas, spaces, or new lines. Leave empty to follow the Whale Tracker's promoted whales automatically." spellcheck="false"></textarea></div>
      <div class="fg" id="cw-cred-key" style="display:none"><label>PolyUSA API Key</label><input id="cw-apikey" placeholder="blank = server .env keys" autocomplete="off" spellcheck="false"></div>
      <div class="fg" id="cw-cred-secret" style="display:none"><label>PolyUSA API Secret</label><input id="cw-apisecret" type="password" placeholder="blank = server .env keys" autocomplete="off"></div>
    </div>
    <div id="cw-live-note" class="form-msg" style="display:none;text-align:left">LIVE wallets trade your polymarket.us account: fund with USDC there (balance is read from the exchange). polyUSA signs orders with API keys — seed phrases / private keys are not used, so "importing a wallet" = pasting that account's API key + secret below (create keys in your polymarket.us account under Developer/API settings). Leave both blank to use the server's .env credentials. ONE LIVE wallet per polymarket.us account — two wallets sharing an account would each spend its full balance. Orders stay preview-only until POLYMARKET_DRY_RUN=false.</div>
    <div id="cw-lane-note" class="form-msg" style="display:none;text-align:left">A LIVE Lane is ONE strategy running on your existing LIVE account wallet with its own budget: the lane can never spend past its budget, and its START/PAUSE button turns just that strategy on/off. The parent account wallet must be PAUSED (it either trades itself or hosts lanes — never both). Creating a lane reads the account's real buying power from polymarket.us, so the API keys must be working. Orders stay preview-only until POLYMARKET_DRY_RUN=false.</div>
    <div class="form-actions">
      <button class="btn btn-primary" id="cw-submit">Create Wallet</button>
      <div class="form-msg" id="cw-msg"></div>
    </div>
  </div>

  <div class="wallet-table" id="wallet-table">
    <table>
      <thead><tr>
        <th>Wallet ID</th><th>Mode</th><th>Strategy</th><th>Capital</th><th>Balance</th><th>PnL</th><th>Positions</th><th>Actions</th>
      </tr></thead>
      <tbody id="wt-body"></tbody>
    </table>
  </div>
</div>

<!-- ═════════════ TAB 3: STRATEGIES ═════════════ -->
<div class="tab-pane" id="pane-strategies">
  <div class="section-title" id="strat-list-title"><span class="icon">\uD83E\uDDE0</span> Strategy Library</div>
  <div class="strat-grid" id="strat-grid"></div>

  <!-- Strategy Detail Panel (hidden by default) -->
  <div class="strat-detail" id="strat-detail">
    <div style="margin-bottom:16px">
      <button class="btn btn-sm" id="strat-back" style="background:var(--surface2);color:var(--text);border:1px solid var(--border);font-size:12px;padding:8px 16px;border-radius:6px;cursor:pointer">\u2190 Back to Strategy Library</button>
    </div>

    <div class="strat-detail-hdr">
      <div class="strat-detail-left">
        <div class="strat-detail-title" id="sd-title"></div>
        <div class="strat-detail-meta">
          <span class="strat-risk" id="sd-risk"></span>
          <span style="font-size:12px;color:var(--accent2);font-weight:600" id="sd-category"></span>
          <span style="font-size:11px;color:var(--muted)" id="sd-version"></span>
        </div>
        <div class="strat-detail-meta" id="sd-tags"></div>
      </div>
      <div class="use-btn"><button class="btn" id="sd-create-btn">+ Create Wallet With This Strategy</button></div>
    </div>

    <div class="strat-detail-long" id="sd-long-desc"></div>

    <!-- How It Works -->
    <div class="strat-detail-section" style="margin-bottom:20px">
      <h4><span class="sd-icon">\u2699\uFE0F</span> How It Works</h4>
      <ul class="strat-steps" id="sd-how"></ul>
    </div>

    <!-- Live Wallets -->
    <div id="sd-live-wallets-section" style="margin-bottom:20px"></div>

    <!-- Whale Address Management (copy_trade only) -->
    <div id="sd-whale-mgmt" class="whale-mgmt" style="display:none;margin-bottom:20px">
      <div class="whale-mgmt-section">
        <h4 style="font-size:14px;font-weight:700;margin-bottom:14px;display:flex;align-items:center;gap:8px">
          <span class="sd-icon">\uD83D\uDC33</span> Whale Addresses
          <span id="whale-count" style="font-size:12px;color:var(--muted);font-weight:400"></span>
        </h4>
        <div id="whale-msg" class="whale-msg"></div>
        <div class="whale-add-form">
          <input type="text" id="whale-addr-input" placeholder="Enter whale wallet address (0x\u2026)" spellcheck="false" autocomplete="off">
          <button class="whale-add-btn" id="whale-add-btn">\uD83D\uDC33 Add Whale</button>
        </div>
        <div class="whale-list" id="whale-list">
          <div class="whale-empty">No whale addresses configured yet. Add one above to start copy trading.</div>
        </div>
      </div>
    </div>

    <!-- Basic Parameters (shown for strategies without advanced detail) -->
    <div class="strat-detail-section" id="sd-params-section" style="margin-bottom:20px;display:none">
      <h4><span class="sd-icon">\u2699\uFE0F</span> Parameters</h4>
      <div class="param-grid" id="sd-params" style="gap:8px"></div>
    </div>

    <!-- 2-column grid: Filters | Entry + Exits -->
    <div class="strat-detail-grid">
      <!-- Left: Filter Pipeline -->
      <div class="strat-detail-section">
        <h4><span class="sd-icon">\uD83D\uDD0D</span> Filter Pipeline (7 Stages)</h4>
        <div class="filter-pipeline" id="sd-filters"></div>
      </div>

      <!-- Right: Entry + Position Sizing -->
      <div>
        <div class="strat-detail-section" style="margin-bottom:20px">
          <h4><span class="sd-icon">\uD83C\uDFAF</span> Entry Logic</h4>
          <ul class="strat-steps" id="sd-entry"></ul>
        </div>
        <div class="strat-detail-section">
          <h4><span class="sd-icon">\uD83D\uDCCF</span> Position Sizing</h4>
          <ol class="sizing-steps" id="sd-sizing"></ol>
        </div>
      </div>
    </div>

    <!-- 2-column grid: Exit Rules | Risk Controls -->
    <div class="strat-detail-grid" style="margin-top:20px">
      <div class="strat-detail-section">
        <h4><span class="sd-icon">\uD83D\uDEAA</span> Exit Rules</h4>
        <div id="sd-exits"></div>
      </div>
      <div class="strat-detail-section">
        <h4><span class="sd-icon">\uD83D\uDEE1\uFE0F</span> Risk Controls</h4>
        <div id="sd-risks"></div>
      </div>
    </div>

    <!-- Full Config Table -->
    <div class="strat-detail-section" style="margin-top:20px" id="sd-config-section">
      <h4><span class="sd-icon">\u2699\uFE0F</span> Configuration Parameters</h4>
      <div style="overflow-x:auto">
        <table class="config-table" id="sd-config-table">
          <thead><tr><th>Parameter</th><th>Label</th><th>Default</th><th>Unit</th><th>Description</th></tr></thead>
          <tbody id="sd-config-body"></tbody>
        </table>
      </div>
    </div>

    <div style="text-align:center;margin-top:24px">
      <span class="strat-ideal" id="sd-ideal"></span>
    </div>
  </div>
</div>

<!-- ═════════════ TAB: LIVE MARKETS ═════════════ -->
<div class="tab-pane" id="pane-markets">
  <div class="section-title"><span class="icon">\uD83C\uDF0D</span> Live Polymarket Markets</div>
  <p style="color:var(--muted);margin-bottom:16px">Real-time data from the Polymarket Gamma API. Top active markets sorted by 24h volume.</p>
  <button class="btn btn-primary" id="mkts-refresh" style="margin-bottom:16px">\uD83D\uDD04 Refresh Markets</button>
  <div class="table-wrap"><table class="tbl" id="mkts-table">
    <thead><tr>
      <th>Market</th><th>YES</th><th>NO</th><th>Bid</th><th>Ask</th><th>Spread</th><th>24h Vol</th><th>Liquidity</th>
    </tr></thead>
    <tbody id="mkts-body"><tr><td colspan="8" style="text-align:center;color:var(--muted)">Loading markets\u2026</td></tr></tbody>
  </table></div>
</div>

<!-- ═════════════ TAB 4: ANALYTICS ═════════════ -->
<div class="tab-pane" id="pane-analytics">
  <div class="section-title"><span class="icon">\uD83D\uDCCA</span> Trading Analytics</div>

  <div class="form-box" style="margin-bottom:20px">
    <div style="display:flex;align-items:center;gap:16px;flex-wrap:wrap">
      <div class="fg" style="min-width:220px">
        <label>Select Wallet</label>
        <select id="an-wallet"><option value="">-- choose a wallet --</option></select>
      </div>
      <button class="btn btn-primary" id="an-load" style="margin-top:18px">Load History</button>
      <button class="btn" id="an-refresh" style="margin-top:18px;background:var(--surface2);color:var(--text);border:1px solid var(--border)">Auto-refresh: OFF</button>
    </div>
  </div>

  <!-- summary stats -->
  <div id="an-summary" style="display:none">
    <div class="summary-row" id="an-stats" style="margin-bottom:20px"></div>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:20px">
      <!-- PnL curve -->
      <div class="form-box" style="margin-bottom:0">
        <h3 style="font-size:14px;margin-bottom:12px">Cumulative PnL</h3>
        <div id="an-pnl-chart" style="height:180px;position:relative;overflow:hidden"></div>
      </div>
      <!-- Balance curve -->
      <div class="form-box" style="margin-bottom:0">
        <h3 style="font-size:14px;margin-bottom:12px">Balance Over Time</h3>
        <div id="an-bal-chart" style="height:180px;position:relative;overflow:hidden"></div>
      </div>
    </div>

    <!-- trade table -->
    <div class="wallet-table">
      <table>
        <thead><tr>
          <th>#</th><th>Time</th><th>Market</th><th>Side</th><th>Outcome</th><th>Price</th><th>Size</th><th>Cost</th><th>PnL</th><th>Cumulative PnL</th><th>Balance</th>
        </tr></thead>
        <tbody id="an-tbody"></tbody>
      </table>
    </div>
  </div>

  <div id="an-empty" class="form-box" style="text-align:center;color:var(--muted);padding:48px">
    <div style="font-size:36px;margin-bottom:12px">\uD83D\uDCCA</div>
    <div>Select a wallet above and click <strong>Load History</strong> to view trading analytics.</div>
  </div>
</div>

<!-- ═════════════ TAB 6: WHALES ═════════════ -->
<div class="tab-pane" id="pane-whales">
  <div class="section-title"><span class="icon">🐋</span> Whale Tracking Engine</div>

  <!-- Whale summary cards -->
  <div class="summary-row" id="wh-summary" style="margin-bottom:12px">
    <div class="s-card"><div class="label">Tracked Whales</div><div class="value" id="wh-total">-</div></div>
    <div class="s-card"><div class="label">Unread Alerts</div><div class="value" id="wh-alerts">-</div></div>
    <div class="s-card"><div class="label">Candidates</div><div class="value" id="wh-candidates">-</div></div>
    <div class="s-card"><div class="label">Service</div><div class="value" id="wh-status">-</div></div>
    <div class="s-card"><div class="label">Scanner</div><div class="value" id="wh-scanner-status">-</div></div>
  </div>

  <!-- Scanner controls (always visible at top) -->
  <div style="display:flex;gap:8px;align-items:center;margin-bottom:18px;flex-wrap:wrap;padding:12px 16px;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius)">
    <span style="font-size:13px;font-weight:600;color:var(--text);margin-right:4px">\uD83D\uDD0D Scanner:</span>
    <span id="wh-top-scanner-st" style="font-size:12px;font-weight:600;color:var(--muted)">-</span>
    <div style="margin-left:auto;display:flex;gap:6px">
      <button class="btn btn-primary btn-sm" id="wh-top-start" style="font-size:12px;padding:6px 16px">\u25B6 Start Scanner</button>
      <button class="btn btn-sm" id="wh-top-stop" style="background:var(--red);color:#fff;border:none;font-size:12px;padding:6px 16px;border-radius:6px;cursor:pointer">\u25A0 Stop Scanner</button>
      <button class="btn btn-sm" id="wh-top-scan" style="background:var(--surface2);color:var(--text);border:1px solid var(--border);font-size:12px;padding:6px 16px;border-radius:6px;cursor:pointer">\u26A1 Scan Now</button>
    </div>
  </div>

  <!-- Sub-navigation -->
  <div style="display:flex;gap:6px;margin-bottom:18px;flex-wrap:wrap">
    <button class="btn btn-primary wh-sub active" data-sub="list">Whale List</button>
    <button class="btn wh-sub" data-sub="candidates" style="background:var(--surface2);color:var(--text);border:1px solid var(--border)">Candidates</button>
    <button class="btn wh-sub" data-sub="alerts" style="background:var(--surface2);color:var(--text);border:1px solid var(--border)">Alerts</button>
    <button class="btn wh-sub" data-sub="signals" style="background:var(--surface2);color:var(--text);border:1px solid var(--border)">Signals</button>
    <button class="btn wh-sub" data-sub="watchlists" style="background:var(--surface2);color:var(--text);border:1px solid var(--border)">Watchlists</button>
    <button class="btn wh-sub" data-sub="scanner" style="background:var(--surface2);color:var(--text);border:1px solid var(--border)">🔍 Scanner</button>
    <button class="btn wh-sub" data-sub="clusters" style="background:var(--surface2);color:var(--text);border:1px solid var(--border)">🔗 Clusters</button>
    <button class="btn wh-sub" data-sub="network" style="background:var(--surface2);color:var(--text);border:1px solid var(--border)">🕸️ Network</button>
    <button class="btn wh-sub" data-sub="copysim" style="background:var(--surface2);color:var(--text);border:1px solid var(--border)">📋 Copy Estimate</button>
    <button class="btn wh-sub" data-sub="regime" style="background:var(--surface2);color:var(--text);border:1px solid var(--border)">📊 Regime</button>
    <button class="btn wh-sub" data-sub="apipool" style="background:var(--surface2);color:var(--text);border:1px solid var(--border)">⚡ API Pool</button>
    <button class="btn wh-sub" data-sub="add" style="background:var(--surface2);color:var(--text);border:1px solid var(--border)">+ Add Whale</button>
  </div>

  <!-- Sub-views -->
  <div id="wh-view-list" class="wh-view">
    <div class="wallet-table"><table>
      <thead><tr><th>⭐</th><th>Address</th><th>Name</th><th>Style</th><th>Score</th><th>Vol 30d</th><th>PnL 30d</th><th>Win Rate</th><th>Integrity</th><th>Actions</th></tr></thead>
      <tbody id="wh-list-body"><tr><td colspan="10" class="empty">Loading…</td></tr></tbody>
    </table></div>
  </div>

  <div id="wh-view-candidates" class="wh-view" style="display:none">
    <div class="wallet-table"><table>
      <thead><tr><th>Address</th><th>Volume 24h</th><th>Trades 24h</th><th>Max Trade</th><th>Markets 7d</th><th>Rank</th><th>Tags</th><th>Actions</th></tr></thead>
      <tbody id="wh-cand-body"><tr><td colspan="8" class="empty">Loading…</td></tr></tbody>
    </table></div>
  </div>

  <div id="wh-view-alerts" class="wh-view" style="display:none">
    <div style="margin-bottom:10px"><button class="btn btn-sm" id="wh-mark-all-read" style="background:var(--surface2);color:var(--text);border:1px solid var(--border);font-size:12px;padding:6px 14px;border-radius:6px;cursor:pointer">Mark all read</button></div>
    <div class="wallet-table"><table>
      <thead><tr><th>Time</th><th>Type</th><th>Whale</th><th>Details</th><th>Status</th></tr></thead>
      <tbody id="wh-alert-body"><tr><td colspan="5" class="empty">Loading…</td></tr></tbody>
    </table></div>
  </div>

  <div id="wh-view-signals" class="wh-view" style="display:none">
    <div class="wallet-table"><table>
      <thead><tr><th>Time</th><th>Type</th><th>Details</th></tr></thead>
      <tbody id="wh-signal-body"><tr><td colspan="3" class="empty">Loading…</td></tr></tbody>
    </table></div>
  </div>

  <div id="wh-view-watchlists" class="wh-view" style="display:none">
    <div style="margin-bottom:10px;display:flex;gap:8px;align-items:center">
      <input id="wh-wl-name" placeholder="New watchlist name" style="background:var(--surface2);border:1px solid var(--border);border-radius:6px;padding:8px 12px;color:var(--text);font-size:13px;outline:none">
      <button class="btn btn-primary btn-sm" id="wh-wl-create" style="font-size:12px;padding:8px 14px">Create</button>
    </div>
    <div id="wh-wl-list"></div>
  </div>

  <div id="wh-view-scanner" class="wh-view" style="display:none">
    <!-- Scanner controls -->
    <div class="form-box" style="margin-bottom:16px">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
        <h3 style="margin:0">🔍 Liquid Market Scanner</h3>
        <div style="display:flex;gap:6px">
          <button class="btn btn-primary btn-sm" id="wh-scan-start" style="font-size:12px;padding:6px 14px">▶ Start</button>
          <button class="btn btn-sm" id="wh-scan-stop" style="background:var(--red);color:#fff;border:none;font-size:12px;padding:6px 14px;border-radius:6px;cursor:pointer">■ Stop</button>
          <button class="btn btn-sm" id="wh-scan-trigger" style="background:var(--surface2);color:var(--text);border:1px solid var(--border);font-size:12px;padding:6px 14px;border-radius:6px;cursor:pointer">⚡ Scan Now</button>
        </div>
      </div>
      <div class="summary-row" id="wh-scan-stats">
        <div class="s-card"><div class="label">Status</div><div class="value" id="wh-scan-st">-</div></div>
        <div class="s-card"><div class="label">Markets Scanned</div><div class="value" id="wh-scan-mkts">-</div></div>
        <div class="s-card"><div class="label">Total Discovered</div><div class="value" id="wh-scan-disc">-</div></div>
        <div class="s-card"><div class="label">Profiles Found</div><div class="value" id="wh-scan-prof">-</div></div>
        <div class="s-card"><div class="label">Qualified</div><div class="value" id="wh-scan-qual">-</div></div>
        <div class="s-card"><div class="label">Batch</div><div class="value" id="wh-scan-batch">-</div></div>
        <div class="s-card"><div class="label">Last Scan</div><div class="value" id="wh-scan-last" style="font-size:11px">-</div></div>
        <div class="s-card"><div class="label">Duration</div><div class="value" id="wh-scan-dur">-</div></div>
        <div class="s-card"><div class="label">Total Time</div><div class="value" id="wh-scan-total-time">-</div></div>
        <div class="s-card"><div class="label">⚡ Mkts/sec</div><div class="value" id="wh-scan-mps" style="color:var(--blue)">-</div></div>
        <div class="s-card"><div class="label">⚡ Trades/sec</div><div class="value" id="wh-scan-tps" style="color:var(--blue)">-</div></div>
        <div class="s-card"><div class="label">⚡ Avg Latency</div><div class="value" id="wh-scan-lat" style="color:var(--blue)">-</div></div>
        <div class="s-card"><div class="label">⚡ Workers</div><div class="value" id="wh-scan-workers" style="color:var(--blue)">-</div></div>
      </div>
      <div id="wh-scan-err" style="display:none;color:var(--red);font-size:12px;margin-top:8px"></div>
    </div>

    <!-- Discovered profiles table -->
    <div class="form-box">
      <h3 style="margin-bottom:12px">Discovered Whale Profiles <span style="font-size:12px;color:var(--muted)">(click a row for details)</span></h3>
      <div class="wallet-table"><table>
        <thead><tr><th>Address</th><th>Score</th><th>Volume</th><th>Trades</th><th>Markets</th><th>Win Rate</th><th>PnL</th><th>ROI</th><th>Avg Hold</th><th>Tags</th><th>Actions</th></tr></thead>
        <tbody id="wh-scan-profiles"><tr><td colspan="11" class="empty">No scan results yet. Start the scanner or trigger a manual scan.</td></tr></tbody>
      </table></div>
    </div>

    <!-- Profile detail modal -->
    <div id="wh-scan-profile-modal" style="display:none;position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.7);z-index:9999;overflow-y:auto">
      <div style="max-width:800px;margin:40px auto;background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:24px;position:relative">
        <button id="wh-profile-close" style="position:absolute;top:12px;right:16px;background:none;border:none;color:var(--muted);font-size:20px;cursor:pointer">✕</button>
        <div id="wh-profile-content">Loading…</div>
      </div>
    </div>
  </div>

  <!-- ═══ CLUSTER SIGNALS VIEW ═══ -->
  <div id="wh-view-clusters" class="wh-view" style="display:none">
    <div class="form-box" style="margin-bottom:16px">
      <h3 style="margin:0 0 12px 0">🔗 Cluster Signals</h3>
      <p style="font-size:12px;color:var(--muted);margin:0 0 12px 0">When multiple tracked whales converge on the same market within a time window, a cluster signal is generated. Higher confidence = more whales + larger combined size.</p>
      <div class="summary-row" id="wh-cluster-summary">
        <div class="s-card"><div class="label">Active Signals</div><div class="value" id="wh-cl-count">-</div></div>
        <div class="s-card"><div class="label">High Confidence</div><div class="value" id="wh-cl-high">-</div></div>
        <div class="s-card"><div class="label">Avg Confidence</div><div class="value" id="wh-cl-avg">-</div></div>
        <div class="s-card"><div class="label">Markets w/ Clusters</div><div class="value" id="wh-cl-markets">-</div></div>
      </div>
    </div>
    <div class="form-box">
      <div class="wallet-table"><table>
        <thead><tr><th>Market</th><th>Side</th><th>Whales</th><th>Combined Size</th><th>Avg Price</th><th>Confidence</th><th>TTL</th><th>Created</th></tr></thead>
        <tbody id="wh-cluster-body"><tr><td colspan="8" class="empty">Loading cluster signals…</td></tr></tbody>
      </table></div>
    </div>
  </div>

  <!-- ═══ NETWORK GRAPH VIEW ═══ -->
  <div id="wh-view-network" class="wh-view" style="display:none">
    <div class="form-box" style="margin-bottom:16px">
      <h3 style="margin:0 0 12px 0">🕸️ Whale Network Graph</h3>
      <p style="font-size:12px;color:var(--muted);margin:0 0 12px 0">Co-trading adjacency map showing which whales frequently trade the same markets. Stronger edges = more shared markets and higher correlation.</p>
      <div class="summary-row" id="wh-net-summary">
        <div class="s-card"><div class="label">Nodes (Whales)</div><div class="value" id="wh-net-nodes">-</div></div>
        <div class="s-card"><div class="label">Edges</div><div class="value" id="wh-net-edges">-</div></div>
        <div class="s-card"><div class="label">Strongest Link</div><div class="value" id="wh-net-strongest" style="font-size:11px">-</div></div>
        <div class="s-card"><div class="label">Avg Weight</div><div class="value" id="wh-net-avgw">-</div></div>
      </div>
    </div>
    <div class="form-box">
      <h4 style="font-size:13px;color:var(--muted);margin-bottom:10px">Network Edges <span style="font-size:11px">(sorted by weight)</span></h4>
      <div class="wallet-table"><table>
        <thead><tr><th>Whale A</th><th>Whale B</th><th>Shared Markets</th><th>Weight</th><th>Correlation</th></tr></thead>
        <tbody id="wh-net-body"><tr><td colspan="5" class="empty">Loading network graph…</td></tr></tbody>
      </table></div>
    </div>
  </div>

  <!-- ═══ COPY ESTIMATE VIEW (offline replay — not live fills) ═══ -->
  <div id="wh-view-copysim" class="wh-view" style="display:none">
    <div class="form-box" style="margin-bottom:16px">
      <h3 style="margin:0 0 12px 0">📋 Copy-Trade Estimate</h3>
      <p style="font-size:12px;color:var(--muted);margin:0 0 12px 0">Offline replay that ESTIMATES copying each top whale's trades using assumed slippage and delay (config: copySimSlippageBps / copySimDelaySeconds). Derived from historical whale prints — not live fills, not executable results.</p>
      <div class="summary-row" id="wh-cs-summary">
        <div class="s-card"><div class="label">Whales Replayed</div><div class="value" id="wh-cs-count">-</div></div>
        <div class="s-card"><div class="label">Profitable</div><div class="value" id="wh-cs-profit">-</div></div>
        <div class="s-card"><div class="label">Best ROI</div><div class="value" id="wh-cs-best">-</div></div>
        <div class="s-card"><div class="label">Total Est. PnL</div><div class="value" id="wh-cs-total">-</div></div>
      </div>
    </div>
    <div class="form-box">
      <div class="wallet-table"><table>
        <thead><tr><th>Whale</th><th>Trades Replayed</th><th>Est. PnL</th><th>ROI</th><th>Win Rate</th><th>Avg Slippage (assumed)</th><th>Max Drawdown</th><th>Sharpe</th><th>Verdict</th></tr></thead>
        <tbody id="wh-cs-body"><tr><td colspan="9" class="empty">Loading copy-trade estimates…</td></tr></tbody>
      </table></div>
    </div>
  </div>

  <!-- ═══ REGIME STATE VIEW ═══ -->
  <div id="wh-view-regime" class="wh-view" style="display:none">
    <div class="form-box" style="margin-bottom:16px">
      <h3 style="margin:0 0 12px 0">📊 Market Regime</h3>
      <p style="font-size:12px;color:var(--muted);margin:0 0 12px 0">Adaptive regime detection evaluates overall market conditions — BULL, BEAR, CHOPPY, or LOW_ACTIVITY — and adjusts whale scoring thresholds accordingly.</p>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px" id="wh-regime-cards">
        <div class="s-card" style="padding:20px;text-align:center">
          <div class="label">Current Regime</div>
          <div class="value" id="wh-rg-regime" style="font-size:28px;font-weight:700">-</div>
        </div>
        <div class="s-card" style="padding:20px;text-align:center">
          <div class="label">Confidence</div>
          <div class="value" id="wh-rg-confidence">-</div>
        </div>
        <div class="s-card" style="padding:20px;text-align:center">
          <div class="label">Volatility</div>
          <div class="value" id="wh-rg-volatility">-</div>
        </div>
        <div class="s-card" style="padding:20px;text-align:center">
          <div class="label">Avg Price Change</div>
          <div class="value" id="wh-rg-avgchange">-</div>
        </div>
        <div class="s-card" style="padding:20px;text-align:center">
          <div class="label">Active Markets</div>
          <div class="value" id="wh-rg-active">-</div>
        </div>
        <div class="s-card" style="padding:20px;text-align:center">
          <div class="label">Determined At</div>
          <div class="value" id="wh-rg-time" style="font-size:11px">-</div>
        </div>
      </div>
    </div>
    <div class="form-box">
      <h4 style="font-size:13px;color:var(--muted);margin-bottom:10px">Regime-Adjusted Scoring Multipliers</h4>
      <div id="wh-rg-adjustments" style="font-size:13px;color:var(--text)">
        <p class="empty">Loading regime state…</p>
      </div>
    </div>
  </div>

  <!-- ═══ API POOL VIEW ═══ -->
  <div id="wh-view-apipool" class="wh-view" style="display:none">
    <div class="form-box" style="margin-bottom:16px">
      <h3 style="margin:0 0 12px 0">⚡ API Pool Status</h3>
      <p style="font-size:12px;color:var(--muted);margin:0 0 12px 0">Multi-endpoint rotation pool for bypassing rate limits. Requests are distributed across endpoints using the configured strategy. Unhealthy endpoints are auto-disabled and re-tested.</p>
      <div class="summary-row" id="wh-ap-summary">
        <div class="s-card"><div class="label">Strategy</div><div class="value" id="wh-ap-strategy">-</div></div>
        <div class="s-card"><div class="label">Total Endpoints</div><div class="value" id="wh-ap-total">-</div></div>
        <div class="s-card"><div class="label">Healthy</div><div class="value" id="wh-ap-healthy">-</div></div>
        <div class="s-card"><div class="label">Total Requests</div><div class="value" id="wh-ap-reqs">-</div></div>
        <div class="s-card"><div class="label">Total Failures</div><div class="value" id="wh-ap-fails">-</div></div>
        <div class="s-card"><div class="label">Effective RPM</div><div class="value" id="wh-ap-rpm">-</div></div>
      </div>
    </div>
    <div class="form-box">
      <h4 style="font-size:13px;color:var(--muted);margin-bottom:10px">Endpoint Health</h4>
      <div class="wallet-table"><table>
        <thead><tr><th>#</th><th>Base URL</th><th>Status</th><th>Weight</th><th>Requests</th><th>Failures</th><th>Fail Rate</th><th>Rate Limit</th><th>Last Used</th></tr></thead>
        <tbody id="wh-ap-body"><tr><td colspan="9" class="empty">Loading API pool status…</td></tr></tbody>
      </table></div>
    </div>
  </div>

  <div id="wh-view-add" class="wh-view" style="display:none">
    <div class="form-box">
      <h3>Add Whale Address</h3>
      <div class="form-grid">
        <div class="fg"><label>Wallet Address</label><input id="wh-add-addr" placeholder="0x…"></div>
        <div class="fg"><label>Display Name (optional)</label><input id="wh-add-name" placeholder="e.g. Smart Money 1"></div>
        <div class="fg"><label>Tags (comma-separated)</label><input id="wh-add-tags" placeholder="e.g. high_volume,informed"></div>
        <div class="fg"><label>Notes</label><input id="wh-add-notes" placeholder="Optional notes"></div>
      </div>
      <div class="form-actions">
        <button class="btn btn-primary" id="wh-add-btn">Track Whale</button>
        <span id="wh-add-msg" style="color:var(--green);font-size:12px"></span>
      </div>
    </div>
  </div>

  <!-- Whale detail panel (shown when clicking a whale) -->
  <div id="wh-detail" style="display:none" class="form-box">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px">
      <h3 id="wh-det-title">Whale Detail</h3>
      <button class="btn btn-sm" id="wh-det-close" style="background:var(--surface2);color:var(--text);border:1px solid var(--border);font-size:12px;padding:6px 14px;border-radius:6px;cursor:pointer">← Back</button>
    </div>
    <div class="summary-row" id="wh-det-stats" style="margin-bottom:16px"></div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:16px">
      <div><h4 style="font-size:13px;color:var(--muted);margin-bottom:8px">Score Breakdown</h4><div id="wh-det-score"></div></div>
      <div><h4 style="font-size:13px;color:var(--muted);margin-bottom:8px">Equity Curve</h4><div id="wh-det-equity" style="height:140px;position:relative;overflow:hidden"></div></div>
    </div>
    <h4 style="font-size:13px;color:var(--muted);margin-bottom:8px">Recent Trades</h4>
    <div class="wallet-table"><table>
      <thead><tr><th>Time</th><th>Market</th><th>Side</th><th>Price</th><th>Size</th><th>Notional</th><th>Slippage</th></tr></thead>
      <tbody id="wh-det-trades"></tbody>
    </table></div>
  </div>
</div>

<!-- ═══════════ COPY TRADING TAB ═══════════ -->
<div class="tab-pane" id="pane-copytrade">
  <div class="section-title"><span class="icon">🤖</span> Copy Trading — every copy lane, LIVE split from DRY, whales wired per lane</div>
  <p style="color:var(--accent);font-size:12px;margin:0 0 12px;max-width:980px">One card per COPY lane — no per-lane whale bookkeeping: <strong>every lane follows the same whale universe</strong> (added with the bar below + promoted by the 🐋 tracker) and autonomously copies everything those whales do. Whales are ranked best-first (30d PnL); switch a single link <strong>OFF</strong> to block one whale on one lane, <strong>&#10005;</strong> to unwire it. Any DRY-RUN card can spawn a <strong style="color:var(--red)">&#9873; LIVE twin</strong> — same whales, its own real-money budget from the one polymarket.us account, its own mandatory ON/OFF button. The whole-account LIVE wallet itself never auto-copies whales — use the \u2702 Unwire ALL button on its card to disconnect it. Orders stay preview-only until the bot is armed.</p>
  <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:0 0 16px">
    <input id="ct-add-all" placeholder="0x… whale address" style="font-family:monospace;width:340px;padding:8px 10px;background:var(--surface2);border:1px solid var(--border);border-radius:8px;color:var(--text);font-size:12px">
    <button class="btn" onclick="addWhaleAllLanes()">+ Add whale — every lane copies it</button>
    <span id="ct-tracked" style="font-size:11px;color:var(--muted)"></span>
  </div>
  <div id="ct-live-wrap" style="margin-bottom:22px">
    <div class="section-title" style="font-size:14px"><span class="icon">🔴</span> REAL MONEY — LIVE COPY LANES <span style="font-size:11px;color:var(--muted);font-weight:400">(orders settle on polymarket.us; preview-only while disarmed)</span></div>
    <div class="ct-grid" id="ct-live"></div>
  </div>
  <div id="ct-paper-wrap" style="margin-bottom:22px">
    <div class="section-title" style="font-size:14px"><span class="icon">🔵</span> DRY RUN — PAPER COPY LANES <span style="font-size:11px;color:var(--muted);font-weight:400">(simulated fills, no real money)</span></div>
    <div class="ct-grid" id="ct-paper"></div>
  </div>
  <div class="section-title" style="font-size:14px"><span class="icon">📋</span> Copy Activity — latest fills across every copy lane</div>
  <div id="ct-activity"></div>
</div>

<!-- ═══════════ CONSOLE TAB ═══════════ -->
<div class="tab-pane" id="pane-console">
  <!-- Sub-tab navigation -->
  <div class="con-sub-tabs">
    <button class="con-sub-tab active" data-cpanel="console-log">📟 Console Log</button>
    <button class="con-sub-tab" data-cpanel="trade-log">📊 Trade Log <span class="tl-live-dot" style="margin-left:4px"></span></button>
  </div>

  <!-- ── Console Log Sub-Panel ── -->
  <div class="con-sub-panel active" id="cpanel-console-log">
    <!-- Toolbar -->
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:12px;flex-wrap:wrap">
      <select id="con-level" style="background:var(--surface2);color:var(--text);border:1px solid var(--border);padding:6px 10px;border-radius:6px;font-size:12px">
        <option value="">All Levels</option>
        <option value="DEBUG">DEBUG</option>
        <option value="INFO">INFO</option>
        <option value="WARN">WARN</option>
        <option value="ERROR">ERROR</option>
        <option value="SUCCESS">SUCCESS</option>
      </select>
      <select id="con-cat" style="background:var(--surface2);color:var(--text);border:1px solid var(--border);padding:6px 10px;border-radius:6px;font-size:12px">
        <option value="">All Categories</option>
        <option value="SCAN">SCAN</option>
        <option value="SIGNAL">SIGNAL</option>
        <option value="ORDER">ORDER</option>
        <option value="FILL">FILL</option>
        <option value="POSITION">POSITION</option>
        <option value="RISK">RISK</option>
        <option value="ENGINE">ENGINE</option>
        <option value="STRATEGY">STRATEGY</option>
        <option value="WALLET">WALLET</option>
        <option value="SYSTEM">SYSTEM</option>
        <option value="ERROR">ERROR</option>
      </select>
      <input id="con-search" type="text" placeholder="Search logs…" style="background:var(--surface2);color:var(--text);border:1px solid var(--border);padding:6px 12px;border-radius:6px;font-size:12px;flex:1;min-width:140px">
      <label style="display:flex;align-items:center;gap:4px;font-size:12px;color:var(--muted);cursor:pointer;user-select:none">
        <input type="checkbox" id="con-autoscroll" checked> Auto-scroll
      </label>
      <button id="con-pause" class="btn" style="background:var(--surface2);color:var(--text);border:1px solid var(--border);font-size:12px;padding:5px 12px;border-radius:6px;cursor:pointer">⏸ Pause</button>
      <button id="con-clear" class="btn" style="background:var(--surface2);color:var(--text);border:1px solid var(--border);font-size:12px;padding:5px 12px;border-radius:6px;cursor:pointer">🗑 Clear</button>
      <span id="con-count" style="font-size:11px;color:var(--muted)">0 entries</span>
      <span id="con-status" style="font-size:11px;color:var(--green)">● Connected</span>
    </div>
    <!-- Log container -->
    <div id="con-log" style="background:#0a0d10;border:1px solid var(--border);border-radius:8px;font-family:'JetBrains Mono','Fira Code','Cascadia Code',Consolas,monospace;font-size:12px;line-height:1.65;overflow-y:auto;max-height:calc(100vh - 260px);padding:12px 16px;scroll-behavior:smooth"></div>
    <!-- Stats bar -->
    <div id="con-stats" style="display:flex;gap:16px;margin-top:10px;font-size:11px;color:var(--muted)"></div>
  </div>

  <!-- ── Trade Log Sub-Panel ── -->
  <div class="con-sub-panel" id="cpanel-trade-log">
    <!-- Total PnL Banner -->
    <div class="tl-total-banner">
      <div>
        <div class="tl-total-label">Total Realized PnL (All Wallets)</div>
        <div class="tl-total-pnl pnl-zero" id="tl-total-pnl">$0.00</div>
      </div>
      <div class="tl-stats-row">
        <div class="tl-stat"><div class="label">Total Trades</div><div class="value" id="tl-total-count">0</div></div>
        <div class="tl-stat"><div class="label">Winners</div><div class="value pnl-pos" id="tl-win-count">0</div></div>
        <div class="tl-stat"><div class="label">Losers</div><div class="value pnl-neg" id="tl-loss-count">0</div></div>
        <div class="tl-stat"><div class="label">Volume</div><div class="value" id="tl-volume">$0</div></div>
        <div class="tl-stat"><div class="label">Status</div><div class="value"><span class="tl-live-dot"></span> Live</div></div>
      </div>
    </div>

    <!-- Filters -->
    <div class="tl-toolbar">
      <select id="tl-side-filter">
        <option value="">All Sides</option>
        <option value="BUY">BUY</option>
        <option value="SELL">SELL</option>
      </select>
      <select id="tl-wallet-filter">
        <option value="">All Wallets</option>
      </select>
      <input id="tl-search" type="text" placeholder="Search by market, wallet, or ID…">
      <label style="display:flex;align-items:center;gap:4px;font-size:12px;color:var(--muted);cursor:pointer;user-select:none">
        <input type="checkbox" id="tl-autoscroll" checked> Auto-scroll
      </label>
      <span id="tl-last-update" style="font-size:11px;color:var(--muted)">—</span>
    </div>

    <!-- Trade table -->
    <div class="tl-table-wrap" id="tl-table-wrap">
      <table class="tl-table">
        <thead>
          <tr>
            <th>#</th>
            <th>Time</th>
            <th>Wallet</th>
            <th>Market</th>
            <th>Side</th>
            <th>Outcome</th>
            <th>Price</th>
            <th>Size</th>
            <th>Cost</th>
            <th>Realized PnL</th>
            <th>Cumulative PnL</th>
            <th>Balance</th>
          </tr>
        </thead>
        <tbody id="tl-tbody"></tbody>
      </table>
    </div>
    <div class="tl-empty" id="tl-empty" style="display:none">
      <div class="icon">📊</div>
      <div>No trades recorded yet. Trades will appear here in real-time as your strategies execute.</div>
    </div>

    <!-- Footer -->
    <div class="tl-footer">
      <span id="tl-showing">Showing 0 trades</span>
      <span>Refreshes every 2s &middot; Sorted newest first</span>
    </div>
  </div>
</div>

</div><!-- /main -->

<footer>Real-time SSE stream at /api/stream &middot; JSON API at /api/data &middot; Wallet API at /api/wallets &middot; Trades at /api/trades/all | /api/trades/:walletId &middot; Strategy catalog at /api/strategies &middot; Whale API at /api/whales/* &middot; Console SSE at /api/console/stream</footer>

<script>
/* ─── State ─── */
let currentData = null;
let strategies = [];
let walletList = [];

/* ─── Tab switching ─── */
document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById('pane-' + btn.dataset.tab).classList.add('active');
    if(btn.dataset.tab==='markets') loadMarkets();
    if(btn.dataset.tab==='whales') loadWhales();
    if(btn.dataset.tab==='copytrade') loadCopyTrade();
  });
});

/* ─── Helpers ─── */
const $ = s => document.querySelector(s);
const fmt = (v,d=2) => Number(v).toFixed(d);
const usd = (v,d=2) => (Number(v)<0?'-$':'$')+Math.abs(Number(v)||0).toFixed(d);
const pct = v => (v*100).toFixed(1)+'%';
function pnlCls(v){return v>0?'pnl-pos':v<0?'pnl-neg':'pnl-zero'}
function barCls(r){return r<.6?'bar-ok':r<.85?'bar-warn':'bar-danger'}

/* ─── Dashboard Tab (PAPER only) + LIVE THINGS Tab (real money only) ─── */
function renderSummary(d){
  /* DASHBOARD TAB = PAPER ONLY. Real money is never blended in here —
     it lives on the LIVE THINGS tab (renderSummaryLive). */
  const pR=d.paperRealizedPnl||0, pU=d.paperUnrealizedPnl||0, pT=pR+pU;
  $('#summary').innerHTML=
    '<div class="s-card"><div class="label">Active Paper Wallets</div><div class="value">'+(d.paperActiveWallets ?? d.activeWallets)+' <span style="font-size:12px;opacity:.65">of '+(d.paperTotalWallets ?? d.totalWallets ?? 1)+'</span></div></div>'+
    '<div class="s-card"><div class="label">Paper Capital (simulated)</div><div class="value">'+usd(d.paperCapital||0,0)+'</div><div style="font-size:11px;opacity:.6">not real money — real money is on the LIVE THINGS tab</div></div>'+
    '<div class="s-card"><div class="label">Realized PnL (paper)</div><div class="value '+pnlCls(pR)+'">'+usd(pR)+'</div></div>'+
    '<div class="s-card"><div class="label">Unrealized PnL (paper)</div><div class="value '+pnlCls(pU)+'">'+usd(pU)+'</div></div>'+
    '<div class="s-card"><div class="label">Total PnL (paper)</div><div class="value '+pnlCls(pT)+'">'+usd(pT)+'</div></div>'+
    '<div class="s-card"><div class="label">Engine Status</div><div class="value" style="font-size:16px;color:var(--green)">RUNNING</div></div>';
}
function renderSummaryLive(d){
  /* LIVE THINGS TAB = REAL MONEY ONLY. Exchange truth everywhere: capital
     shows "syncing…" (title = the exchange's own error) until the exchange
     answers; PnL shows "—" while unknown — never a guessy $0.00. */
  const liveErr=(d.wallets||[]).filter(w=>w.mode==='LIVE'&&w.exchangeError).map(w=>w.exchangeError).join('; ').replace(/"/g,'&quot;');
  const capTitle=liveErr?('polymarket.us error: '+liveErr):'Real USD reported by polymarket.us';
  const liveCap=(d.liveCapital===null||d.liveCapital===undefined)
    ?'<span style="color:var(--muted)" title="'+capTitle+'">syncing…</span>'
    :usd(d.liveCapital,0);
  const liveSynced=d.liveCapital!==null&&d.liveCapital!==undefined;
  const dashOr=v=>liveSynced?v:'<span style="color:var(--muted)" title="'+capTitle+'">—</span>';
  const liveR=d.liveRealizedPnl||0, liveU=d.liveUnrealizedPnl||0, liveT=liveR+liveU;
  /* Lane allotments here EXCLUDE copy lanes — the Copy Trading tab owns them
     (owner decision 2026-11-14: no copy duplicates on LIVE THINGS). */
  const laneBudgets=((d.wallets)||[]).filter(w=>w.mode==='LIVE_LANE'&&w.strategy!=='copy_trade').reduce((s,w)=>s+(w.capitalAllocated||0),0);
  $('#summary-live').innerHTML=
    '<div class="s-card"><div class="label">Active LIVE Wallets</div><div class="value">'+(d.liveActiveWallets ?? 0)+' <span style="font-size:12px;opacity:.65">of '+(d.liveTotalWallets ?? 0)+'</span></div></div>'+
    '<div class="s-card"><div class="label">Real Capital (LIVE exchange)</div><div class="value" title="'+capTitle+'">'+liveCap+'</div><div style="font-size:11px;opacity:.6">LIVE lane allotments: '+usd(laneBudgets,0)+' of it</div></div>'+
    '<div class="s-card"><div class="label">Realized PnL (real)</div><div class="value '+pnlCls(liveR)+'">'+dashOr(usd(liveR))+'</div></div>'+
    '<div class="s-card"><div class="label">Unrealized PnL (real)</div><div class="value '+pnlCls(liveU)+'">'+dashOr(usd(liveU))+'</div></div>'+
    '<div class="s-card"><div class="label">Total PnL (real)</div><div class="value '+pnlCls(liveT)+'">'+dashOr(usd(liveT))+'</div></div>'+
    '<div class="s-card"><div class="label">Engine Status</div><div class="value" style="font-size:16px;color:var(--green)">RUNNING</div></div>';
}

function walletCard(w){
    const p=w.performance;
    /* LIVE utilization is exchange truth only: null (—) until the exchange
       answers. Config capital minus a 0 balance must never show "100% used". */
    const capR = w.mode==='LIVE'
      ? (w.exchangeSynced
          ? Math.min(1,Math.max(0,(w.exchangeUsd ?? w.availableBalance)-w.availableBalance)/Math.max(0.01,w.exchangeUsd ?? w.availableBalance))
          : null)
      : Math.min(1,(w.capitalAllocated-w.availableBalance)/Math.max(1,w.capitalAllocated));
    const lossR=Math.min(1,Math.abs(Math.min(0,w.realizedPnl))/w.riskLimits.maxDailyLoss);
    const trR=Math.min(1,w.openPositions.length/w.riskLimits.maxOpenTrades);
    const uPnl = w.unrealizedPnl || 0;
    const tPnl = w.totalPnl || w.realizedPnl;
    const isPaused = w.paused || false;
    const toggleCls = isPaused ? 'paused' : 'running';
    const toggleLabel = isPaused ? '\u25B6 Start' : '\u23F8 Running';
    const dName = w.displayName || w.walletId;

    /* ── Money labels that say what the number IS ──
       LIVE_LANE: the number is a HARD BUDGET carved out of the ONE real
       polymarket.us account — never the account balance itself.
       LIVE: whole-account exchange USD. PAPER: simulated capital. */
    let capLabel='Capital', capVal=usdOrSync(w,w.capitalAllocated,0), avLabel='Available', avVal=usdOrSync(w,w.availableBalance,0), moneyStrip='';
    if(w.mode==='LIVE_LANE'){
      capLabel='LIVE ALLOTTED TO THIS LANE';
      capVal='<span style="color:#ff9f43;font-weight:700">$'+fmt(w.capitalAllocated,0)+'</span>';
      avLabel='LANE CASH LEFT';
      avVal='$'+fmt(w.availableBalance,0);
      const acct=(currentData&&currentData.liveCapital!==null&&currentData.liveCapital!==undefined)?('$'+fmt(currentData.liveCapital,0)):'syncing…';
      moneyStrip='<div style="margin:10px 0 4px;padding:8px 10px;border:1px solid rgba(255,159,64,.35);background:rgba(255,159,64,.08);border-radius:8px;font-size:11px;line-height:1.6"><strong style="color:#ff9f43">HARD CAP $'+fmt(w.capitalAllocated,0)+'</strong> — this lane can spend ONLY this allotment of your single polymarket.us account (exchange holds '+acct+' total). The account wallet stays paused; the lane physically cannot overspend past this budget or touch money reserved for other lanes.</div>';
    } else if(w.mode==='LIVE'){
      capLabel='LIVE ACCOUNT USD';
      avLabel='SPENDABLE (EXCHANGE)';
      moneyStrip='<div style="margin:10px 0 4px;padding:8px 10px;border:1px solid rgba(255,77,106,.25);background:rgba(255,77,106,.06);border-radius:8px;font-size:11px;line-height:1.6">This is the <strong>ONE real-money account wallet</strong> — the figure is the whole polymarket.us balance. To run several strategies on it, keep this paused and add <strong>LIVE LANES</strong>: each lane gets its own allotment and cannot touch the others.</div>';
    }

    /* ── Top 10 positions by total PnL ── */
    let posHtml='';
    if(w.openPositions.length>0){
      const sorted=w.openPositions.slice().map(pos=>{
        const up=pos.unrealizedPnl||0;
        return {...pos, totalPnl: pos.realizedPnl+up};
      }).sort((a,b)=>b.totalPnl-a.totalPnl);
      const top10=sorted.slice(0,10);
      const showing=top10.length;
      const total=w.openPositions.length;
      posHtml='<div class="pos-sec"><div class="pos-title">\uD83D\uDCCA Top Positions'+(total>showing?' <span style="font-size:10px;color:var(--muted);font-weight:400">('+showing+' of '+total+')</span>':'')+'</div>'+
        '<div class="pos-list">'+top10.map(pos=>{
          const up=pos.unrealizedPnl||0;
          const tp=pos.realizedPnl+up;
          return '<div class="pos-row"><div class="pos-mkt" title="'+pos.marketId+'">'+pos.marketId.slice(0,20)+(pos.marketId.length>20?'…':'')+'</div>'+
            '<div class="pos-out o-'+pos.outcome+'">'+pos.outcome+'</div>'+
            '<div class="pos-sz">×'+fmt(pos.size,1)+'</div>'+
            '<div class="pos-pnl '+pnlCls(tp)+'">$'+fmt(tp)+'</div></div>';
        }).join('')+'</div></div>';
    }

    return '<div class="w-card" style="cursor:pointer" onclick="openWalletDetail(\\''+w.walletId+'\\')" title="Click for detailed analytics">'+
      '<div class="w-hdr"><div class="w-left"><span class="w-id">'+dName+'</span><span class="w-strat">'+w.strategy+'</span></div><div style="display:flex;align-items:center;gap:8px"><button class="toggle-btn '+toggleCls+'" onclick="event.stopPropagation();toggleWallet(\\''+w.walletId+'\\','+isPaused+')" title="'+(isPaused?'Start':'Pause')+' this wallet"><span class="toggle-dot"></span>'+toggleLabel+'</button><span class="badge badge-'+w.mode+'">'+(w.mode==='LIVE_LANE'?'LIVE LANE':w.mode)+'</span></div></div>'+
      '<div class="w-body">'+moneyStrip+'<div class="m-row">'+
      '<div class="m-cell"><div class="m-label">'+capLabel+'</div><div class="m-val">'+capVal+'</div></div>'+
      '<div class="m-cell"><div class="m-label">'+avLabel+'</div><div class="m-val">'+avVal+'</div></div>'+
      '<div class="m-cell"><div class="m-label">Realized</div><div class="m-val '+pnlCls(p.realizedPnl)+'">$'+fmt(p.realizedPnl)+'</div></div>'+
      '<div class="m-cell"><div class="m-label">Unrealized</div><div class="m-val '+pnlCls(uPnl)+'">$'+fmt(uPnl)+'</div></div>'+
      '<div class="m-cell"><div class="m-label">Total PnL</div><div class="m-val '+pnlCls(tPnl)+'">$'+fmt(tPnl)+'</div></div>'+
      '<div class="m-cell"><div class="m-label">Win Rate</div><div class="m-val">'+(p.closedTrades>0?pct(p.winRate):'N/A')+'</div></div>'+
      '<div class="m-cell"><div class="m-label">Trades</div><div class="m-val">'+p.totalTrades+' <span style="font-size:10px;color:var(--muted)">('+p.closedTrades+' closed: '+p.winCount+'W/'+p.lossCount+'L)</span></div></div>'+
      '<div class="m-cell"><div class="m-label">Profit Factor</div><div class="m-val">'+(p.closedTrades>0?(p.profitFactor>=999?'\u221E':fmt(p.profitFactor,1)):'\u2014')+'</div></div></div>'+
      '<div class="risk-sec"><div class="r-title">Risk Utilization</div><div class="risk-bars">'+
      (capR===null
        ? '<div class="rb-row"><span class="rb-label">Capital Used</span><div class="rb-track"><div class="rb-fill" style="width:0%"></div></div><span class="rb-val" title="'+String(w.exchangeError||'waiting for the exchange to answer').replace(/"/g,'&quot;')+'">—</span></div>'
        : '<div class="rb-row"><span class="rb-label">Capital Used</span><div class="rb-track"><div class="rb-fill '+barCls(capR)+'" style="width:'+(capR*100).toFixed(1)+'%"></div></div><span class="rb-val">'+pct(capR)+'</span></div>')+
      '<div class="rb-row"><span class="rb-label">Daily Loss</span><div class="rb-track"><div class="rb-fill '+barCls(lossR)+'" style="width:'+(lossR*100).toFixed(1)+'%"></div></div><span class="rb-val">'+pct(lossR)+'</span></div>'+
      '<div class="rb-row"><span class="rb-label">Open Trades</span><div class="rb-track"><div class="rb-fill '+barCls(trR)+'" style="width:'+(trR*100).toFixed(1)+'%"></div></div><span class="rb-val">'+w.openPositions.length+'/'+w.riskLimits.maxOpenTrades+'</span></div>'+
      '</div></div>'+
      posHtml+
      '</div></div>';
}
/* DASHBOARD TAB = PAPER ONLY and NO copy lanes — copy_trade wallets are
   managed on the Copy Trading tab (live section first, then paper). */
function renderWallets(wl){
  $('#wallets').innerHTML=wl.filter(w=>w.mode==='PAPER'&&w.strategy!=='copy_trade').map(walletCard).join('');
}
function renderLiveWallets(wl){
  /* LIVE THINGS TAB = real money ONLY and NO copy lanes — every copy_trade
     wallet (LIVE account, LIVE lane, paper lane) is managed on the Copy
     Trading tab exclusively (owner decision 2026-11-14): no duplicates here. */
  const live=wl.filter(w=>(w.mode==='LIVE'||w.mode==='LIVE_LANE')&&w.strategy!=='copy_trade');
  $('#wallets-live').innerHTML=live.length>0
    ?live.map(walletCard).join('')
    :'<p class="empty">No non-copy LIVE wallets yet. Create one in the Wallets tab (LIVE account or LIVE LANE). Copy-trade wallets — real-money ones included — live on the \uD83E\uDD16 Copy Trading tab only.</p>';
}

/* ─── Toggle wallet start/stop ─── */
async function toggleWallet(walletId, isPaused){
  const action = isPaused ? 'resume' : 'pause';
  try{
    const r=await fetch('/api/wallets/'+encodeURIComponent(walletId)+'/'+action,{method:'POST'});
    const j=await r.json();
    if(!j.ok) console.error('Toggle failed:',j.error);
  }catch(e){console.error('Toggle error',e)}
}

/* ─── Wallet Detail Overlay ─── */
let walletDetailId = null;
let walletDetailInterval = null;
let wdActiveTab = 'overview';

async function openWalletDetail(walletId){
  try{
    const r=await fetch('/api/wallets/'+encodeURIComponent(walletId)+'/detail');
    if(!r.ok){alert('Wallet not found');return}
    const d=await r.json();
    walletDetailId = walletId;
    wdActiveTab = 'overview';
    renderWalletDetail(d);
    document.getElementById('wallet-detail-overlay').classList.add('active');
    // Auto-refresh wallet detail every 2s
    if(walletDetailInterval) clearInterval(walletDetailInterval);
    walletDetailInterval = setInterval(async()=>{
      try{
        const rr=await fetch('/api/wallets/'+encodeURIComponent(walletDetailId)+'/detail');
        if(rr.ok){renderWalletDetail(await rr.json())}
      }catch(e){}
    }, 2000);
  }catch(e){console.error(e);alert('Failed to load wallet detail')}
}
function closeWalletDetail(){
  walletDetailId = null;
  if(walletDetailInterval){clearInterval(walletDetailInterval);walletDetailInterval=null}
  document.getElementById('wallet-detail-overlay').classList.remove('active');
}

let lastWalletDetailData = null;

function switchWdTab(tab){
  wdActiveTab = tab;
  document.querySelectorAll('.wd-tab').forEach(t=>t.classList.toggle('active',t.dataset.tab===tab));
  document.querySelectorAll('.wd-tab-panel').forEach(p=>p.classList.toggle('active',p.id==='wdp-'+tab));
}

function renderWalletDetail(d){
  lastWalletDetailData = d;
  const w=d.wallet, s=d.stats, r=d.risk;
  const dName = w.displayName || w.walletId;
  const isPaused = w.paused || false;
  document.getElementById('wd-title').textContent=dName+' \u2014 '+w.strategy+' ('+w.mode+')';

  let html='';

  /* ── Status bar ── */
  const stCls = isPaused ? 'paused' : 'running';
  const stText = isPaused ? 'PAUSED' : 'RUNNING';
  const capWord = w.mode==='LIVE' ? ' exchange' : (w.mode==='LIVE_LANE' ? ' lane budget' : ' paper capital');
  html+='<div class="wd-status-bar">'+
    '<div class="wd-status-indicator '+stCls+'"></div>'+
    '<div class="wd-status-text">'+stText+'<span class="sub">'+w.strategy+' \u00B7 '+w.mode+' \u00B7 '+usdTextOrSync(w,w.capitalAllocated,0)+capWord+'</span></div>'+
    '<button class="toggle-btn '+stCls+'" onclick="toggleWalletFromDetail(\\''+w.walletId+'\\','+isPaused+')"><span class="toggle-dot"></span>'+(isPaused?'\u25B6 Start':'\u23F8 Pause')+'</button>'+
    '</div>';

  /* ── Budget-truth strip: what the money number above actually is ── */
  if(w.mode==='LIVE_LANE'){
    html+='<div style="margin:10px 0 0;padding:10px 12px;border:1px solid rgba(255,159,64,.35);background:rgba(255,159,64,.08);border-radius:8px;font-size:12px;line-height:1.7"><strong style="color:#ff9f43">HARD BUDGET $'+fmt(w.capitalAllocated,0)+'</strong> — this lane spends ONLY its allotment of your single polymarket.us account. Orders settle on the shared account, but the lane can never overspend past this budget or touch money reserved for other lanes.</div>';
  } else if(w.mode==='LIVE'){
    html+='<div style="margin:10px 0 0;padding:10px 12px;border:1px solid rgba(255,77,106,.25);background:rgba(255,77,106,.06);border-radius:8px;font-size:12px;line-height:1.7">Whole-account wallet — the figure above is the <strong>entire polymarket.us balance</strong>. To run several strategies on this one account, pause it and create <strong>LIVE LANES</strong> with separate allotments (Wallets tab &rarr; Create &rarr; LIVE LANE).</div>';
  }

  /* ── LIVE sync-failure banner: say WHY the panel shows "syncing…" forever ── */
  if((w.mode==='LIVE'||w.mode==='LIVE_LANE')&&!w.exchangeSynced&&w.exchangeError){
    html+='<div style="margin:10px 0 0;padding:10px 12px;border:1px solid var(--red);border-radius:8px;background:rgba(255,77,106,.08);font-size:12px;line-height:1.7">'+
      '<strong style="color:var(--red)">&#9888; LIVE sync failed — polymarket.us rejects the credentials</strong><br>'+
      '<span style="font-family:monospace">exchange: '+String(w.exchangeError).split('"').join('&quot;')+'</span><br>'+
      'Capital / Available / PnL below are NOT exchange truth — that is why this wallet only says "syncing…" and trades nothing. Fix: mint a matched Key ID + Secret Key pair at polymarket.us/developer, paste into .env and master.env, restart the bot.'+
      '</div>';
  }

  /* ── Copy-trade whales this wallet follows (per-wallet, from create form) ── */
  if(w.strategy==='copy_trade'){
    const wl=Array.isArray(w.effectiveWhaleAddresses)&&w.effectiveWhaleAddresses.length>0?w.effectiveWhaleAddresses:(Array.isArray(w.whaleAddresses)?w.whaleAddresses:[]);
    html+='<div style="margin:14px 0 0"><h3 style="margin:0 0 6px">\uD83D\uDC33 Whales This Wallet Follows Now ('+wl.length+' - form entries + Whale Tracker / polywhaler bridge)</h3>'+
      '<div style="font-family:monospace;font-size:12px;line-height:1.8;word-break:break-all;padding:10px;border:1px solid var(--border);border-radius:8px">'+
      (wl.length?wl.map(a=>'<div>'+a+'</div>').join(''):'<span style="color:var(--accent)">None entered — follows whales promoted by the \uD83D\uDC33 Whale Tracker automatically.</span>')+
      '</div></div>';
  }

  /* ── Tabs ── */
  html+='<div class="wd-tabs">'+
    '<button class="wd-tab'+(wdActiveTab==='overview'?' active':'')+'" data-tab="overview" onclick="switchWdTab(\\'overview\\')">Overview</button>'+
    '<button class="wd-tab'+(wdActiveTab==='positions'?' active':'')+'" data-tab="positions" onclick="switchWdTab(\\'positions\\')">Positions ('+w.openPositions.length+')</button>'+
    '<button class="wd-tab'+(wdActiveTab==='trades'?' active':'')+'" data-tab="trades" onclick="switchWdTab(\\'trades\\')">Trade History ('+d.tradeHistory.length+')</button>'+
    '<button class="wd-tab'+(wdActiveTab==='settings'?' active':'')+'" data-tab="settings" onclick="switchWdTab(\\'settings\\')">Settings</button>'+
    '</div>';

  /* ═══ TAB: Overview ═══ */
  html+='<div id="wdp-overview" class="wd-tab-panel'+(wdActiveTab==='overview'?' active':'')+'">';

  /* Summary stats — labels say what the money IS (lane allotment vs whole
     account vs paper), so the number can never be misread. */
  html+='<div class="wd-summary">';
  const uPnl = w.openPositions.reduce((s,p) => s + (p.unrealizedPnl||0), 0);
  const tPnl = w.realizedPnl + uPnl;
  const capStatLabel = w.mode==='LIVE_LANE' ? 'LIVE Allotted To This Lane' : (w.mode==='LIVE' ? 'LIVE Account USD' : 'Capital');
  const avStatLabel = w.mode==='LIVE_LANE' ? 'Lane Cash Left' : (w.mode==='LIVE' ? 'Spendable (exchange)' : 'Available');
  const capStatVal = w.mode==='LIVE_LANE' ? ('$'+fmt(w.capitalAllocated,0)) : usdOrSync(w,w.capitalAllocated,0);
  const avStatVal = w.mode==='LIVE_LANE' ? ('$'+fmt(w.availableBalance,2)) : usdOrSync(w,w.availableBalance,2);
  const stats=[
    [capStatLabel,capStatVal,''],
    [avStatLabel,avStatVal,''],
    ['Realized PnL','$'+fmt(w.realizedPnl),pnlCls(w.realizedPnl)],
    ['Unrealized PnL','$'+fmt(uPnl),pnlCls(uPnl)],
    ['Total PnL','$'+fmt(tPnl),pnlCls(tPnl)],
    ['ROI',pct(tPnl/Math.max(1,w.capitalAllocated)),pnlCls(tPnl)],
    ['Total Trades',s.totalTrades,''],
    ['Buys / Sells',s.buyTrades+' / '+s.sellTrades,''],
    ['Closed Trades',s.closedTrades,''],
    ['Win Rate',s.closedTrades>0?pct(s.winRate):'N/A',s.winRate>=0.5?'pnl-pos':'pnl-neg'],
    ['Avg Win','$'+fmt(s.avgWin),'pnl-pos'],
    ['Avg Loss','$'+fmt(Math.abs(s.avgLoss)),'pnl-neg'],
    ['Profit Factor',s.closedTrades>0?(s.profitFactor==='Infinity'?'\\u221E':fmt(s.profitFactor,1)):'N/A',''],
    ['Max Drawdown','$'+fmt(s.maxDrawdown)+' ('+pct(s.maxDrawdownPct)+')','pnl-neg'],
    ['Largest Win','$'+fmt(s.largestWin),'pnl-pos'],
    ['Largest Loss','$'+fmt(Math.abs(s.largestLoss)),'pnl-neg'],
    ['Win Streak',s.longestWinStreak,''],
    ['Loss Streak',s.longestLossStreak,''],
    ['Current Streak',(s.currentStreak>0?'+':'')+s.currentStreak,s.currentStreak>0?'pnl-pos':s.currentStreak<0?'pnl-neg':''],
  ];
  for(const[label,value,cls] of stats){
    html+='<div class="wd-stat"><div class="label">'+label+'</div><div class="value '+(cls||'')+'">'+value+'</div></div>';
  }
  html+='</div>';

  /* Charts row */
  html+='<div class="wd-2col">';
  html+='<div class="wd-section"><h3>\uD83D\uDCC8 Cumulative PnL</h3><div class="wd-chart" id="wd-pnl-chart"></div></div>';
  html+='<div class="wd-section"><h3>\uD83D\uDCC9 Drawdown</h3><div class="wd-chart" id="wd-dd-chart"></div></div>';
  html+='</div>';

  /* Risk utilization */
  html+='<div class="wd-section"><h3>\uD83D\uDEE1 Risk Utilization</h3><div class="wd-risk-bars">';
  const risks=[
    ['Capital Utilization',r.capitalUtilization],
    ['Daily Loss Limit',r.dailyLossUtilization],
    ['Open Trade Slots',r.openTradeUtilization],
  ];
  for(const[label,val] of risks){
    if(val===null||val===undefined){
      html+='<div class="wd-rb"><span class="lbl">'+label+'</span><div class="track"><div class="fill" style="width:0%"></div></div><span class="val" title="Waiting for the exchange — no number until it answers">—</span></div>';
      continue;
    }
    const cls=val<0.6?'bar-ok':val<0.85?'bar-warn':'bar-danger';
    html+='<div class="wd-rb"><span class="lbl">'+label+'</span><div class="track"><div class="fill '+cls+'" style="width:'+(val*100).toFixed(1)+'%"></div></div><span class="val">'+pct(val)+'</span></div>';
  }
  html+='</div></div>';
  html+='</div>'; /* /overview */

  /* ═══ TAB: Positions ═══ */
  html+='<div id="wdp-positions" class="wd-tab-panel'+(wdActiveTab==='positions'?' active':'')+'">';

  /* Open positions (clickable) */
  if(w.openPositions.length>0){
    html+='<div class="wd-section"><h3>\uD83D\uDCCA Open Positions ('+w.openPositions.length+') <span style="font-size:11px;color:var(--accent);font-weight:400;margin-left:8px">Click a row for details</span></h3>';
    html+='<table class="wd-mkt-table"><thead><tr><th>Market ID</th><th>Outcome</th><th>Size</th><th>Avg Price</th><th>Realized PnL</th><th>Unrealized PnL</th><th>Total PnL</th></tr></thead><tbody>';
    for(let i=0;i<w.openPositions.length;i++){
      const p=w.openPositions[i];
      const upnl = p.unrealizedPnl||0;
      const tpnl = p.realizedPnl + upnl;
      html+='<tr class="clickable-row" onclick="drillPosition('+i+')"><td style="font-size:11px;max-width:200px;overflow:hidden;text-overflow:ellipsis" title="'+p.marketId+'">'+p.marketId+'</td><td class="o-'+p.outcome+'">'+p.outcome+'</td><td>'+fmt(p.size,1)+'</td><td>$'+fmt(p.avgPrice,4)+'</td><td class="'+pnlCls(p.realizedPnl)+'">$'+fmt(p.realizedPnl)+'</td><td class="'+pnlCls(upnl)+'">$'+fmt(upnl)+'</td><td class="'+pnlCls(tpnl)+'">$'+fmt(tpnl)+'</td></tr>';
    }
    html+='</tbody></table></div>';
  }else{
    html+='<div class="wd-section"><h3>\uD83D\uDCCA Open Positions</h3><p class="empty">No open positions. The strategy is scanning markets.</p></div>';
  }

  /* Per-market breakdown (clickable) */
  if(d.marketBreakdown.length>0){
    html+='<div class="wd-section"><h3>\uD83C\uDFAF Per-Market Breakdown ('+d.marketBreakdown.length+' markets) <span style="font-size:11px;color:var(--accent);font-weight:400;margin-left:8px">Click a row for details</span></h3>';
    html+='<table class="wd-mkt-table"><thead><tr><th>Market</th><th>Outcome</th><th>Trades</th><th>Buy Vol</th><th>Sell Vol</th><th>Avg Entry</th><th>Avg Exit</th><th>PnL</th></tr></thead><tbody>';
    for(let i=0;i<d.marketBreakdown.length;i++){
      const m=d.marketBreakdown[i];
      html+='<tr class="clickable-row" onclick="drillMarket('+i+')"><td style="font-size:11px;max-width:180px;overflow:hidden;text-overflow:ellipsis">'+m.marketId+'</td><td class="o-'+m.outcome+'">'+m.outcome+'</td><td>'+m.trades+'</td><td>$'+fmt(m.buyVolume)+'</td><td>$'+fmt(m.sellVolume)+'</td><td>$'+fmt(m.avgEntryPrice,4)+'</td><td>$'+fmt(m.avgExitPrice,4)+'</td><td class="'+pnlCls(m.realizedPnl)+'">$'+fmt(m.realizedPnl)+'</td></tr>';
    }
    html+='</tbody></table></div>';
  }
  html+='</div>'; /* /positions */

  /* ═══ TAB: Trade History ═══ */
  html+='<div id="wdp-trades" class="wd-tab-panel'+(wdActiveTab==='trades'?' active':'')+'">';
  html+='<div class="wd-section"><h3>\uD83D\uDCDD Trade History ('+d.tradeHistory.length+' trades) <span style="font-size:11px;color:var(--accent);font-weight:400;margin-left:8px">Click a row for details</span></h3>';
  if(d.tradeHistory.length>0){
    const reversed=d.tradeHistory.slice().reverse();
    html+='<div style="max-height:600px;overflow-y:auto"><table class="wd-trades-table"><thead><tr><th>Time</th><th>Market</th><th>Side</th><th>Outcome</th><th>Price</th><th>Size</th><th>Cost</th><th>PnL</th><th>Cum. PnL</th><th>Balance</th></tr></thead><tbody>';
    for(let i=0;i<reversed.length;i++){
      const t=reversed[i];
      const ts=new Date(t.timestamp).toLocaleString();
      html+='<tr class="clickable-row" onclick="drillTrade('+i+')"><td style="font-size:10px;white-space:nowrap">'+ts+'</td><td style="font-size:10px;max-width:120px;overflow:hidden;text-overflow:ellipsis" title="'+t.marketId+'">'+t.marketId+'</td><td style="font-weight:700;color:'+(t.side==='BUY'?'var(--green)':'var(--red)')+'">'+t.side+'</td><td class="o-'+t.outcome+'">'+t.outcome+'</td><td>$'+fmt(t.price,4)+'</td><td>'+fmt(t.size,1)+'</td><td>$'+fmt(t.cost)+'</td><td class="'+pnlCls(t.realizedPnl)+'">$'+fmt(t.realizedPnl)+'</td><td class="'+pnlCls(t.cumulativePnl)+'">$'+fmt(t.cumulativePnl)+'</td><td>$'+fmt(t.balanceAfter)+'</td></tr>';
    }
    html+='</tbody></table></div>';
  }else{
    html+='<p class="empty">No trades yet. The strategy is scanning markets and will place trades when it finds opportunities.</p>';
  }
  html+='</div>';
  html+='</div>'; /* /trades */

  /* ═══ TAB: Settings ═══ */
  html+='<div id="wdp-settings" class="wd-tab-panel'+(wdActiveTab==='settings'?' active':'')+'">';

  /* Wallet Identity */
  html+='<div class="ws-section"><h3>\u270F\uFE0F Wallet Identity</h3>'+
    '<div class="ws-form-grid">'+
    '<div class="ws-field"><label>Wallet ID</label><input type="text" value="'+w.walletId+'" disabled><div class="hint">Internal identifier (cannot be changed)</div></div>'+
    '<div class="ws-field"><label>Display Name</label><input type="text" id="ws-display-name" value="'+dName+'" placeholder="Enter a friendly name"></div>'+
    '<div class="ws-field"><label>Strategy</label><input type="text" value="'+w.strategy+'" disabled><div class="hint">Strategy cannot be changed after creation</div></div>'+
    '<div class="ws-field"><label>Mode</label><input type="text" value="'+w.mode+'" disabled><div class="hint">Trading mode (PAPER / LIVE)</div></div>'+
    '</div>'+
    '<div class="ws-actions"><button class="btn" onclick="saveWalletName(\\''+w.walletId+'\\')">Save Name</button><span id="ws-name-msg" class="ws-msg" style="display:none"></span></div>'+
    '</div>';

  /* Risk Limits */
  const rl = w.riskLimits;
  html+='<div class="ws-section"><h3>\uD83D\uDEE1 Risk Limits</h3>'+
    '<div class="ws-form-grid">'+
    '<div class="ws-field"><label>Max Position Size ($)</label><input type="number" id="ws-rl-maxPositionSize" value="'+rl.maxPositionSize+'" min="0" step="10"><div class="hint">Maximum dollar size per position</div></div>'+
    '<div class="ws-field"><label>Max Exposure Per Market ($)</label><input type="number" id="ws-rl-maxExposurePerMarket" value="'+rl.maxExposurePerMarket+'" min="0" step="10"><div class="hint">Maximum exposure to any single market</div></div>'+
    '<div class="ws-field"><label>Max Daily Loss ($)</label><input type="number" id="ws-rl-maxDailyLoss" value="'+rl.maxDailyLoss+'" min="0" step="10"><div class="hint">Kill switch threshold for daily losses</div></div>'+
    '<div class="ws-field"><label>Max Open Trades</label><input type="number" id="ws-rl-maxOpenTrades" value="'+rl.maxOpenTrades+'" min="1" step="1"><div class="hint">Maximum concurrent open positions</div></div>'+
    '<div class="ws-field"><label>Max Drawdown (%)</label><input type="number" id="ws-rl-maxDrawdown" value="'+(rl.maxDrawdown*100).toFixed(1)+'" min="0" max="100" step="0.5"><div class="hint">Maximum portfolio drawdown percentage</div></div>'+
    '</div>'+
    '<div class="ws-actions"><button class="btn" onclick="saveRiskLimits(\\''+w.walletId+'\\')">Save Risk Limits</button><span id="ws-risk-msg" class="ws-msg" style="display:none"></span></div>'+
    '</div>';

  /* Paper Balance override (PAPER only — LIVE balance is exchange truth) */
  if(w.mode==='PAPER'){
    html+='<div class="ws-section"><h3>\uD83D\uDCB0 Paper Balance</h3>'+
      '<div class="ws-form-grid">'+
      '<div class="ws-field"><label>Set Available Balance ($)</label><input type="number" id="ws-balance" value="'+w.availableBalance+'" min="0" step="1"><div class="hint">Instantly sets this paper wallet\u2019s cash balance to any value. Positions and trade history are kept.</div></div>'+
      '</div>'+
      '<div class="ws-actions"><button class="btn" onclick="saveBalance(\\''+w.walletId+'\\')">Set Balance</button><span id="ws-balance-msg" class="ws-msg" style="display:none"></span></div>'+
      '</div>';
  }

  /* Wallet Performance Summary (read-only) */
  html+='<div class="ws-section"><h3>\uD83D\uDCCA Performance Snapshot</h3>'+
    '<div class="ws-form-grid">'+
    '<div class="ws-field"><label>Capital Allocated</label><input type="text" value="'+usdTextOrSync(w,w.capitalAllocated,2)+'" disabled></div>'+
    '<div class="ws-field"><label>Available Balance</label><input type="text" value="'+usdTextOrSync(w,w.availableBalance,2)+'" disabled></div>'+
    '<div class="ws-field"><label>Realized PnL</label><input type="text" value="$'+fmt(w.realizedPnl,4)+'" disabled style="color:'+(w.realizedPnl>=0?'var(--green)':'var(--red)')+'"></div>'+
    '<div class="ws-field"><label>Open Positions</label><input type="text" value="'+w.openPositions.length+'" disabled></div>'+
    '<div class="ws-field"><label>Total Trades</label><input type="text" value="'+s.totalTrades+'" disabled></div>'+
    '<div class="ws-field"><label>Win Rate</label><input type="text" value="'+(s.closedTrades>0?pct(s.winRate):'N/A')+'" disabled></div>'+
    '</div></div>';

  /* Danger Zone */
  html+='<div class="ws-danger"><h3>\u26A0\uFE0F Danger Zone</h3>'+
    '<p>Permanently remove this wallet and all its data. This action cannot be undone.</p>'+
    '<button class="btn btn-danger" onclick="deleteWalletFromDetail(\\''+w.walletId+'\\')">Delete Wallet</button>'+
    '</div>';

  html+='</div>'; /* /settings */

  /* Preserve a focused input across the 2s auto-refresh so typing is not clobbered */
  const ae=document.activeElement;
  let focusInfo=null;
  if(ae&&ae.id&&(ae.tagName==='INPUT'||ae.tagName==='SELECT')){focusInfo={id:ae.id,value:ae.value,ss:ae.selectionStart,se:ae.selectionEnd}}
  document.getElementById('wd-content').innerHTML=html;
  if(focusInfo){
    const fel=document.getElementById(focusInfo.id);
    if(fel&&fel.tagName==='INPUT'&&!fel.disabled){
      fel.value=focusInfo.value;
      try{fel.focus()}catch(e){}
      try{fel.setSelectionRange(focusInfo.ss,focusInfo.se)}catch(e){}
    }
  }

  /* ── Render SVG charts (only if overview tab is active) ── */
  if(wdActiveTab==='overview'){
    if(d.pnlTimeline.length>1){
      renderSvgLine('wd-pnl-chart',d.pnlTimeline.map(p=>p.pnl),'PnL',true);
    }else{
      const el=document.getElementById('wd-pnl-chart');
      if(el) el.innerHTML='<div style="display:flex;align-items:center;justify-content:center;height:100%;color:var(--muted);font-size:12px">No trade data yet</div>';
    }
    if(d.drawdownTimeline.length>1){
      renderSvgLine('wd-dd-chart',d.drawdownTimeline.map(p=>-p.drawdown),'Drawdown',true);
    }else{
      const el=document.getElementById('wd-dd-chart');
      if(el) el.innerHTML='<div style="display:flex;align-items:center;justify-content:center;height:100%;color:var(--muted);font-size:12px">No trade data yet</div>';
    }
  }
}

/* ─── Settings save functions ─── */
async function toggleWalletFromDetail(walletId, isPaused){
  const action = isPaused ? 'resume' : 'pause';
  try{
    const r=await fetch('/api/wallets/'+encodeURIComponent(walletId)+'/'+action,{method:'POST'});
    const j=await r.json();
    if(!j.ok) console.error('Toggle failed:',j.error);
  }catch(e){console.error('Toggle error',e)}
}

async function saveWalletName(walletId){
  const name=document.getElementById('ws-display-name').value.trim();
  if(!name){showWsMsg('ws-name-msg','err','Name cannot be empty');return}
  try{
    const r=await fetch('/api/wallets/'+encodeURIComponent(walletId),{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({displayName:name})});
    const j=await r.json();
    showWsMsg('ws-name-msg',j.ok?'ok':'err',j.message||j.error);
  }catch(e){showWsMsg('ws-name-msg','err','Network error')}
}

async function saveRiskLimits(walletId){
  const rl={};
  const fields=['maxPositionSize','maxExposurePerMarket','maxDailyLoss','maxOpenTrades','maxDrawdown'];
  for(const f of fields){
    const el=document.getElementById('ws-rl-'+f);
    if(el){
      let v=parseFloat(el.value);
      if(isNaN(v)||v<0){showWsMsg('ws-risk-msg','err','Invalid value for '+f);return}
      if(f==='maxDrawdown') v=v/100; /* convert % to decimal */
      rl[f]=v;
    }
  }
  try{
    const r=await fetch('/api/wallets/'+encodeURIComponent(walletId),{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({riskLimits:rl})});
    const j=await r.json();
    showWsMsg('ws-risk-msg',j.ok?'ok':'err',j.message||j.error);
  }catch(e){showWsMsg('ws-risk-msg','err','Network error')}
}

async function saveBalance(walletId){
  const el=document.getElementById('ws-balance');
  const v=parseFloat(el&&el.value);
  if(isNaN(v)||v<0){showWsMsg('ws-balance-msg','err','Balance must be a number >= 0');return}
  try{
    const r=await fetch('/api/wallets/'+encodeURIComponent(walletId),{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({balance:v})});
    const j=await r.json();
    showWsMsg('ws-balance-msg',j.ok?'ok':'err',j.message||j.error);
  }catch(e){showWsMsg('ws-balance-msg','err','Network error')}
}

async function deleteWalletFromDetail(walletId){
  if(!confirm('Delete wallet "'+walletId+'"? This cannot be undone.'))return;
  try{
    const r=await fetch('/api/wallets/'+encodeURIComponent(walletId),{method:'DELETE'});
    const j=await r.json();
    if(j.ok){closeWalletDetail();refresh()}
    else{alert(j.error||'Failed to delete')}
  }catch(e){alert('Network error')}
}

function showWsMsg(id,type,msg){
  const el=document.getElementById(id);
  if(!el)return;
  el.textContent=msg;
  el.className='ws-msg '+type;
  el.style.display='inline-block';
  setTimeout(()=>{el.style.display='none'},4000);
}

function renderSvgLine(containerId,data,label,showZero){
  const el=document.getElementById(containerId);
  if(!el||data.length<2)return;
  const W=el.clientWidth||600,H=el.clientHeight||200;
  const pad={t:20,r:20,b:25,l:55};
  const w=W-pad.l-pad.r,h=H-pad.t-pad.b;
  let mn=Math.min(...data),mx=Math.max(...data);
  if(showZero){mn=Math.min(mn,0);mx=Math.max(mx,0)}
  if(mn===mx){mn-=1;mx+=1}
  const xScale=i=>pad.l+(i/(data.length-1))*w;
  const yScale=v=>pad.t+h-(((v-mn)/(mx-mn))*h);
  const pts=data.map((v,i)=>xScale(i)+','+yScale(v)).join(' ');
  const posColor='#00d68f',negColor='#ff4d6a';
  const lastVal=data[data.length-1];
  const color=lastVal>=0?posColor:negColor;
  let svg='<svg viewBox="0 0 '+W+' '+H+'" xmlns="http://www.w3.org/2000/svg">';
  /* Grid lines */
  const steps=4;
  for(let i=0;i<=steps;i++){
    const v=mn+(mx-mn)*(i/steps);
    const y=yScale(v);
    svg+='<line x1="'+pad.l+'" y1="'+y+'" x2="'+(W-pad.r)+'" y2="'+y+'" stroke="rgba(255,255,255,0.05)" />';
    svg+='<text x="'+(pad.l-8)+'" y="'+(y+4)+'" fill="rgba(255,255,255,0.3)" font-size="9" text-anchor="end">$'+Number(v).toFixed(2)+'</text>';
  }
  /* Zero line */
  if(showZero&&mn<0&&mx>0){
    const zy=yScale(0);
    svg+='<line x1="'+pad.l+'" y1="'+zy+'" x2="'+(W-pad.r)+'" y2="'+zy+'" stroke="rgba(255,255,255,0.15)" stroke-dasharray="4,3" />';
  }
  /* Area fill */
  const areaBase=showZero&&mn<0&&mx>0?yScale(0):(pad.t+h);
  svg+='<polygon points="'+xScale(0)+','+areaBase+' '+pts+' '+xScale(data.length-1)+','+areaBase+'" fill="'+color+'" opacity="0.08" />';
  /* Line */
  svg+='<polyline points="'+pts+'" fill="none" stroke="'+color+'" stroke-width="2" stroke-linejoin="round" />';
  /* End dot */
  svg+='<circle cx="'+xScale(data.length-1)+'" cy="'+yScale(lastVal)+'" r="4" fill="'+color+'" />';
  /* Label */
  svg+='<text x="'+pad.l+'" y="'+(H-4)+'" fill="rgba(255,255,255,0.3)" font-size="9">'+label+' ('+data.length+' points)</text>';
  svg+='</svg>';
  el.innerHTML=svg;
}

/* ─── Drill-Down Functions ─── */
function openDrillDown(html){
  document.getElementById('wd-drill-content').innerHTML=html;
  document.getElementById('wd-drill-modal').classList.add('active');
}
function closeDrillDown(){
  document.getElementById('wd-drill-modal').classList.remove('active');
}
/* Close drill-down on backdrop click */
document.getElementById('wd-drill-modal').addEventListener('click',function(e){
  if(e.target.id==='wd-drill-modal') closeDrillDown();
});

function drillPosition(idx){
  if(!lastWalletDetailData) return;
  const w=lastWalletDetailData.wallet;
  const p=w.openPositions[idx];
  if(!p) return;
  const upnl=p.unrealizedPnl||0;
  const tpnl=p.realizedPnl+upnl;
  const costBasis=p.avgPrice*p.size;
  const currentValue=costBasis+upnl;
  const returnPct=costBasis>0?((upnl/costBasis)*100).toFixed(2):'0.00';

  /* Find related trades for this market */
  const relatedTrades=lastWalletDetailData.tradeHistory.filter(t=>t.marketId===p.marketId);
  const buys=relatedTrades.filter(t=>t.side==='BUY');
  const sells=relatedTrades.filter(t=>t.side==='SELL');

  /* Find matching market breakdown */
  const mkt=lastWalletDetailData.marketBreakdown.find(m=>m.marketId===p.marketId);

  let h='<div class="wd-drill-title">\uD83D\uDCCA Position Detail</div>';
  h+='<div class="wd-drill-subtitle">'+p.marketId+'</div>';

  h+='<div class="wd-drill-stats">';
  h+='<div class="wd-drill-stat"><div class="label">Outcome</div><div class="value o-'+p.outcome+'">'+p.outcome+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Size</div><div class="value">'+fmt(p.size,1)+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Avg Price</div><div class="value">$'+fmt(p.avgPrice,4)+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Cost Basis</div><div class="value">$'+fmt(costBasis)+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Current Value</div><div class="value">$'+fmt(currentValue)+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Realized PnL</div><div class="value '+pnlCls(p.realizedPnl)+'">$'+fmt(p.realizedPnl)+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Unrealized PnL</div><div class="value '+pnlCls(upnl)+'">$'+fmt(upnl)+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Total PnL</div><div class="value '+pnlCls(tpnl)+'">$'+fmt(tpnl)+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Return</div><div class="value '+pnlCls(upnl)+'">'+returnPct+'%</div></div>';
  h+='</div>';

  if(mkt){
    h+='<div style="margin-bottom:16px"><h4 style="font-size:14px;margin-bottom:10px">\uD83C\uDFAF Market Statistics</h4>';
    h+='<div class="wd-drill-stats">';
    h+='<div class="wd-drill-stat"><div class="label">Total Trades</div><div class="value">'+mkt.trades+'</div></div>';
    h+='<div class="wd-drill-stat"><div class="label">Buy Volume</div><div class="value">$'+fmt(mkt.buyVolume)+'</div></div>';
    h+='<div class="wd-drill-stat"><div class="label">Sell Volume</div><div class="value">$'+fmt(mkt.sellVolume)+'</div></div>';
    h+='<div class="wd-drill-stat"><div class="label">Avg Entry</div><div class="value">$'+fmt(mkt.avgEntryPrice,4)+'</div></div>';
    h+='<div class="wd-drill-stat"><div class="label">Avg Exit</div><div class="value">$'+fmt(mkt.avgExitPrice,4)+'</div></div>';
    h+='</div></div>';
  }

  if(relatedTrades.length>0){
    h+='<h4 style="font-size:14px;margin-bottom:10px">\uD83D\uDCDD Trade History for This Market ('+relatedTrades.length+' trades)</h4>';
    h+='<div style="max-height:300px;overflow-y:auto"><table class="wd-drill-table"><thead><tr><th>Time</th><th>Side</th><th>Outcome</th><th>Price</th><th>Size</th><th>Cost</th><th>PnL</th></tr></thead><tbody>';
    for(const t of relatedTrades.slice().reverse()){
      const ts=new Date(t.timestamp).toLocaleString();
      h+='<tr><td style="font-size:10px;white-space:nowrap">'+ts+'</td><td style="font-weight:700;color:'+(t.side==='BUY'?'var(--green)':'var(--red)')+'">'+t.side+'</td><td class="o-'+t.outcome+'">'+t.outcome+'</td><td>$'+fmt(t.price,4)+'</td><td>'+fmt(t.size,1)+'</td><td>$'+fmt(t.cost)+'</td><td class="'+pnlCls(t.realizedPnl)+'">$'+fmt(t.realizedPnl)+'</td></tr>';
    }
    h+='</tbody></table></div>';
    h+='<div style="margin-top:10px;font-size:12px;color:var(--muted)">'+buys.length+' buy(s) totalling $'+fmt(buys.reduce((s,t)=>s+t.cost,0))+' &middot; '+sells.length+' sell(s) totalling $'+fmt(sells.reduce((s,t)=>s+t.cost,0))+'</div>';
  }else{
    h+='<p class="empty" style="margin-top:12px">No trade history found for this market yet.</p>';
  }

  openDrillDown(h);
}

function drillMarket(idx){
  if(!lastWalletDetailData) return;
  const m=lastWalletDetailData.marketBreakdown[idx];
  if(!m) return;
  const netVolume=m.buyVolume-m.sellVolume;
  const spread=m.avgExitPrice>0?((m.avgExitPrice-m.avgEntryPrice)*100).toFixed(2):'N/A';

  /* Related trades */
  const relatedTrades=lastWalletDetailData.tradeHistory.filter(t=>t.marketId===m.marketId);
  const buys=relatedTrades.filter(t=>t.side==='BUY');
  const sells=relatedTrades.filter(t=>t.side==='SELL');

  /* Check for open position */
  const openPos=lastWalletDetailData.wallet.openPositions.find(p=>p.marketId===m.marketId);

  let h='<div class="wd-drill-title">\uD83C\uDFAF Market Breakdown Detail</div>';
  h+='<div class="wd-drill-subtitle">'+m.marketId+'</div>';

  h+='<div class="wd-drill-stats">';
  h+='<div class="wd-drill-stat"><div class="label">Outcome</div><div class="value o-'+m.outcome+'">'+m.outcome+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Total Trades</div><div class="value">'+m.trades+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Buy Volume</div><div class="value">$'+fmt(m.buyVolume)+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Sell Volume</div><div class="value">$'+fmt(m.sellVolume)+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Net Volume</div><div class="value '+pnlCls(netVolume)+'">$'+fmt(netVolume)+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Avg Entry</div><div class="value">$'+fmt(m.avgEntryPrice,4)+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Avg Exit</div><div class="value">$'+fmt(m.avgExitPrice,4)+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Entry→Exit Spread</div><div class="value">'+spread+'%</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Realized PnL</div><div class="value '+pnlCls(m.realizedPnl)+'">$'+fmt(m.realizedPnl)+'</div></div>';
  h+='</div>';

  if(openPos){
    const opUpnl=openPos.unrealizedPnl||0;
    h+='<div style="background:rgba(79,143,247,.06);border:1px solid rgba(79,143,247,.15);border-radius:8px;padding:14px;margin-bottom:16px">';
    h+='<h4 style="font-size:13px;margin-bottom:8px;color:var(--accent)">\uD83D\uDFE2 Open Position</h4>';
    h+='<div style="display:flex;gap:20px;flex-wrap:wrap;font-size:12px">';
    h+='<span>Size: <strong>'+fmt(openPos.size,1)+'</strong></span>';
    h+='<span>Avg Price: <strong>$'+fmt(openPos.avgPrice,4)+'</strong></span>';
    h+='<span>Unrealized: <strong class="'+pnlCls(opUpnl)+'">$'+fmt(opUpnl)+'</strong></span>';
    h+='</div></div>';
  }

  if(relatedTrades.length>0){
    h+='<h4 style="font-size:14px;margin-bottom:10px">\uD83D\uDCDD All Trades for This Market ('+relatedTrades.length+')</h4>';
    h+='<div style="max-height:350px;overflow-y:auto"><table class="wd-drill-table"><thead><tr><th>Time</th><th>Side</th><th>Outcome</th><th>Price</th><th>Size</th><th>Cost</th><th>PnL</th><th>Cum. PnL</th><th>Balance</th></tr></thead><tbody>';
    for(const t of relatedTrades.slice().reverse()){
      const ts=new Date(t.timestamp).toLocaleString();
      h+='<tr><td style="font-size:10px;white-space:nowrap">'+ts+'</td><td style="font-weight:700;color:'+(t.side==='BUY'?'var(--green)':'var(--red)')+'">'+t.side+'</td><td class="o-'+t.outcome+'">'+t.outcome+'</td><td>$'+fmt(t.price,4)+'</td><td>'+fmt(t.size,1)+'</td><td>$'+fmt(t.cost)+'</td><td class="'+pnlCls(t.realizedPnl)+'">$'+fmt(t.realizedPnl)+'</td><td class="'+pnlCls(t.cumulativePnl)+'">$'+fmt(t.cumulativePnl)+'</td><td>$'+fmt(t.balanceAfter)+'</td></tr>';
    }
    h+='</tbody></table></div>';
    h+='<div style="margin-top:10px;font-size:12px;color:var(--muted)">'+buys.length+' buy(s) &middot; '+sells.length+' sell(s)</div>';
  }

  openDrillDown(h);
}

function drillTrade(reversedIdx){
  if(!lastWalletDetailData) return;
  const reversed=lastWalletDetailData.tradeHistory.slice().reverse();
  const t=reversed[reversedIdx];
  if(!t) return;
  const ts=new Date(t.timestamp).toLocaleString();
  const timeSince=((Date.now()-new Date(t.timestamp).getTime())/60000);
  const timeAgo=timeSince<60?Math.round(timeSince)+'m ago':timeSince<1440?(timeSince/60).toFixed(1)+'h ago':(timeSince/1440).toFixed(1)+'d ago';

  /* Find matching position */
  const openPos=lastWalletDetailData.wallet.openPositions.find(p=>p.marketId===t.marketId);

  /* Find all trades for same market */
  const marketTrades=lastWalletDetailData.tradeHistory.filter(tr=>tr.marketId===t.marketId);
  const tradeIdx=marketTrades.indexOf(t);
  const mktBreakdown=lastWalletDetailData.marketBreakdown.find(m=>m.marketId===t.marketId);

  let h='<div class="wd-drill-title">\uD83D\uDCDD Trade Detail</div>';
  h+='<div class="wd-drill-subtitle">'+t.marketId+'</div>';

  h+='<div class="wd-drill-stats">';
  h+='<div class="wd-drill-stat"><div class="label">Time</div><div class="value" style="font-size:13px">'+ts+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Age</div><div class="value" style="font-size:14px">'+timeAgo+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Side</div><div class="value" style="color:'+(t.side==='BUY'?'var(--green)':'var(--red)')+'">'+t.side+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Outcome</div><div class="value o-'+t.outcome+'">'+t.outcome+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Price</div><div class="value">$'+fmt(t.price,4)+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Size</div><div class="value">'+fmt(t.size,1)+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Cost</div><div class="value">$'+fmt(t.cost)+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Realized PnL</div><div class="value '+pnlCls(t.realizedPnl)+'">$'+fmt(t.realizedPnl,4)+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Cumulative PnL</div><div class="value '+pnlCls(t.cumulativePnl)+'">$'+fmt(t.cumulativePnl)+'</div></div>';
  h+='<div class="wd-drill-stat"><div class="label">Balance After</div><div class="value">$'+fmt(t.balanceAfter)+'</div></div>';
  h+='</div>';

  if(t.strategy){
    h+='<div style="margin-bottom:16px;font-size:12px;color:var(--muted)">Strategy: <strong style="color:var(--accent)">'+t.strategy+'</strong></div>';
  }

  if(openPos){
    const opUpnl=openPos.unrealizedPnl||0;
    h+='<div style="background:rgba(79,143,247,.06);border:1px solid rgba(79,143,247,.15);border-radius:8px;padding:14px;margin-bottom:16px">';
    h+='<h4 style="font-size:13px;margin-bottom:8px;color:var(--accent)">\uD83D\uDFE2 Current Open Position on This Market</h4>';
    h+='<div style="display:flex;gap:20px;flex-wrap:wrap;font-size:12px">';
    h+='<span>Size: <strong>'+fmt(openPos.size,1)+'</strong></span>';
    h+='<span>Avg Price: <strong>$'+fmt(openPos.avgPrice,4)+'</strong></span>';
    h+='<span>Realized: <strong class="'+pnlCls(openPos.realizedPnl)+'">$'+fmt(openPos.realizedPnl)+'</strong></span>';
    h+='<span>Unrealized: <strong class="'+pnlCls(opUpnl)+'">$'+fmt(opUpnl)+'</strong></span>';
    h+='</div></div>';
  }

  if(mktBreakdown){
    h+='<div style="background:var(--surface2);border:1px solid var(--border);border-radius:8px;padding:14px;margin-bottom:16px">';
    h+='<h4 style="font-size:13px;margin-bottom:8px">\uD83C\uDFAF Market Summary</h4>';
    h+='<div style="display:flex;gap:20px;flex-wrap:wrap;font-size:12px">';
    h+='<span>Total Trades: <strong>'+mktBreakdown.trades+'</strong></span>';
    h+='<span>Buy Vol: <strong>$'+fmt(mktBreakdown.buyVolume)+'</strong></span>';
    h+='<span>Sell Vol: <strong>$'+fmt(mktBreakdown.sellVolume)+'</strong></span>';
    h+='<span>Realized PnL: <strong class="'+pnlCls(mktBreakdown.realizedPnl)+'">$'+fmt(mktBreakdown.realizedPnl)+'</strong></span>';
    h+='</div></div>';
  }

  if(marketTrades.length>1){
    h+='<h4 style="font-size:14px;margin-bottom:10px">\uD83D\uDD17 Other Trades on This Market ('+marketTrades.length+' total)</h4>';
    h+='<div style="max-height:250px;overflow-y:auto"><table class="wd-drill-table"><thead><tr><th>Time</th><th>Side</th><th>Price</th><th>Size</th><th>Cost</th><th>PnL</th></tr></thead><tbody>';
    for(const ot of marketTrades.slice().reverse()){
      const isCurrent=ot===t;
      const otTs=new Date(ot.timestamp).toLocaleString();
      h+='<tr style="'+(isCurrent?'background:rgba(79,143,247,.1);':'')+'"><td style="font-size:10px;white-space:nowrap">'+otTs+(isCurrent?' \u25C0':'')+'</td><td style="font-weight:700;color:'+(ot.side==='BUY'?'var(--green)':'var(--red)')+'">'+ot.side+'</td><td>$'+fmt(ot.price,4)+'</td><td>'+fmt(ot.size,1)+'</td><td>$'+fmt(ot.cost)+'</td><td class="'+pnlCls(ot.realizedPnl)+'">$'+fmt(ot.realizedPnl)+'</td></tr>';
    }
    h+='</tbody></table></div>';
  }

  openDrillDown(h);
}

/* ─── Wallets Tab ─── */
function renderWalletTable(wl){
  /* Build paused lookup from SSE data */
  const pausedMap = {};
  if(currentData && currentData.wallets){
    currentData.wallets.forEach(cw => { pausedMap[cw.walletId] = cw.paused || false; });
  }
  $('#wt-body').innerHTML=wl.map(w=>{
    const isPaused = pausedMap[w.walletId] || false;
    const toggleCls = isPaused ? 'paused' : 'running';
    const toggleLabel = isPaused ? '\u25B6 Start' : '\u23F8 Running';
    return '<tr onclick="openWalletDetail(\\''+w.walletId+'\\')" title="Click for detailed analytics">'+
      '<td><strong>'+w.walletId+'</strong> <span style="font-size:10px;color:var(--accent)">\uD83D\uDD0D</span></td>'+
      '<td><span class="badge badge-'+w.mode+'">'+(w.mode==='LIVE_LANE'?'LIVE LANE':w.mode)+'</span></td>'+
      '<td>'+w.assignedStrategy+'</td>'+
      (w.mode==='LIVE_LANE'
        ?'<td title="Hard cap carved from the single polymarket.us account — this lane can spend ONLY this much"><strong style="color:#ff9f43">$'+fmt(w.capitalAllocated,0)+'</strong> <span style="font-size:10px;color:var(--muted)">lane cap</span></td><td>$'+fmt(w.availableBalance,2)+' <span style="font-size:10px;color:var(--muted)">left</span></td>'
        :'<td>'+usdOrSync(w,w.capitalAllocated,0)+'</td><td>'+usdOrSync(w,w.availableBalance,2)+'</td>')+
      '<td class="'+pnlCls(w.realizedPnl)+'">$'+fmt(w.realizedPnl)+'</td>'+
      '<td>'+w.openPositions.length+'</td>'+
      '<td style="display:flex;gap:6px;align-items:center"><button class="toggle-btn '+toggleCls+'" onclick="event.stopPropagation();toggleWallet(\\''+w.walletId+'\\','+isPaused+')" title="'+(isPaused?'Start':'Pause')+' this wallet"><span class="toggle-dot"></span>'+toggleLabel+'</button><button class="btn btn-danger btn-sm" onclick="event.stopPropagation();deleteWallet(\\''+w.walletId+'\\')">Remove</button></td>'+
      '</tr>';
  }).join('');
}

async function deleteWallet(id){
  if(!confirm('Remove wallet "'+id+'"? This cannot be undone.'))return;
  try{
    const r=await fetch('/api/wallets/'+encodeURIComponent(id),{method:'DELETE'});
    const j=await r.json();
    showMsg('cw-msg',j.ok?'ok':'err',j.message||j.error);
    refresh();
  }catch(e){showMsg('cw-msg','err','Network error')}
}

/* ─── Strategies Tab ─── */
let stratDetailOpen=false;

function renderStrategies(strats, wl){
  /* Skip re-render when the detail panel is visible */
  if(stratDetailOpen) return;

  const walletsByStrat={};
  wl.forEach(w=>{
    const s=w.assignedStrategy||w.strategy;
    if(!walletsByStrat[s])walletsByStrat[s]=[];
    walletsByStrat[s].push(w.walletId||w.walletId);
  });

  const grid=$('#strat-grid');
  grid.innerHTML=strats.map(s=>{
    const riskKey=s.riskLevel.replace(/[^a-zA-Z]/g,'-').replace(/--+/g,'-');
    const wallets=walletsByStrat[s.id]||[];
    const params=Object.entries(s.parameters).map(([k,v])=>'<span class="pk">'+k+'</span><span class="pv">'+v+'</span>').join('');
    const steps=s.howItWorks.map(h=>'<li>'+h+'</li>').join('');
    const wTags=wallets.length
      ? wallets.map(wid=>'<span class="sw-tag">'+wid+'</span>').join('')
      : '<span class="sw-none">No wallets assigned</span>';
    return '<div class="strat-card" data-strat-id="'+s.id+'" style="cursor:pointer">'+
      '<div class="strat-hdr"><div><div class="strat-name">'+s.name+'</div><div class="strat-cat">'+s.category+'</div></div>'+
      '<span class="strat-risk risk-'+riskKey+'">'+s.riskLevel+'</span></div>'+
      '<div class="strat-body"><p class="strat-desc">'+s.description+'</p>'+
      '<div class="strat-section-label">How It Works</div><ul class="strat-steps">'+steps+'</ul>'+
      '<div class="strat-section-label">Parameters</div><div class="param-grid">'+params+'</div>'+
      '<div class="strat-ideal">\u2714 Ideal for: '+s.idealFor+'</div>'+
      '<div style="font-size:11px;color:var(--accent);margin-top:8px">\u2139\uFE0F Click card for detailed breakdown</div>'+
      '<div class="strat-wallets"><div class="sw-label">Active Wallets Using This Strategy</div><div class="sw-tags">'+wTags+'</div></div>'+
      '<div class="use-btn"><button class="btn strat-create-btn" data-strat="'+s.id+'">+ Create Wallet With This Strategy</button></div>'+
      '</div></div>';
  }).join('');
}

/* Event delegation: click on strategy card → show detail */
$('#strat-grid').addEventListener('click',function(e){
  /* If the Create button was clicked, handle that instead */
  const createBtn=e.target.closest('.strat-create-btn');
  if(createBtn){
    e.stopPropagation();
    useStrategy(createBtn.getAttribute('data-strat'));
    return;
  }
  const card=e.target.closest('.strat-card[data-strat-id]');
  if(!card)return;
  const stratId=card.getAttribute('data-strat-id');
  if(stratId) showStrategyDetail(stratId);
});

async function showStrategyDetail(stratId){
  try{
    const r=await fetch('/api/strategies/'+encodeURIComponent(stratId));
    if(!r.ok){console.error('Strategy detail fetch failed:',r.status);return}
    const s=await r.json();
    renderStrategyDetail(s);
  }catch(e){console.error('Failed to load strategy detail',e)}
}

function renderStrategyDetail(s){
  /* Hide grid, show detail */
  stratDetailOpen=true;
  $('#strat-grid').style.display='none';
  $('#strat-list-title').style.display='none';
  const panel=$('#strat-detail');
  panel.classList.add('open');

  const riskKey=s.riskLevel.replace(/[^a-zA-Z]/g,'-').replace(/--+/g,'-');
  $('#sd-title').textContent=s.name;
  $('#sd-risk').className='strat-risk risk-'+riskKey;
  $('#sd-risk').textContent=s.riskLevel;
  $('#sd-category').textContent=s.category;
  $('#sd-version').textContent=s.version?'v'+s.version:'';
  $('#sd-long-desc').textContent=s.longDescription||s.description;

  /* Tags */
  $('#sd-tags').innerHTML=(s.tags||[]).map(t=>'<span class="strat-detail-tag">'+t+'</span>').join('');

  /* How it works */
  $('#sd-how').innerHTML=(s.howItWorks||[]).map(h=>'<li>'+h+'</li>').join('');

  /* Ideal for */
  $('#sd-ideal').textContent='\u2714 Ideal for: '+s.idealFor;

  /* Create button */
  $('#sd-create-btn').onclick=function(e){e.stopPropagation();useStrategy(s.id)};

  /* Live wallets */
  const lwSection=$('#sd-live-wallets-section');
  if(s.liveWallets&&s.liveWallets.length>0){
    lwSection.innerHTML='<div class="strat-detail-section"><h4><span class="sd-icon">\uD83D\uDCB0</span> Active Wallets ('+s.liveWallets.length+')</h4>'+
      s.liveWallets.map(w=>{
        return '<div class="live-wallet-card">'+
          '<div><span class="lw-id">'+w.walletId+'</span> <span class="badge badge-'+w.mode+'">'+(w.mode==='LIVE_LANE'?'LIVE LANE':w.mode)+'</span></div>'+
          '<div class="lw-stats">'+
            '<span>Capital: $'+fmt(w.capital,0)+'</span>'+
            '<span>Balance: $'+fmt(w.balance)+'</span>'+
            '<span class="'+pnlCls(w.pnl)+'">PnL: $'+fmt(w.pnl)+'</span>'+
            '<span>Positions: '+w.openPositions+'</span>'+
          '</div></div>';
      }).join('')+'</div>';
  }else{
    lwSection.innerHTML='<div class="strat-detail-section"><h4><span class="sd-icon">\uD83D\uDCB0</span> Active Wallets</h4><div class="empty">No wallets using this strategy yet</div></div>';
  }

  /* Whale Address Management (copy_trade only) */
  const whaleMgmt=$('#sd-whale-mgmt');
  if(s.id==='copy_trade'){
    whaleMgmt.style.display='block';
    loadWhaleAddresses();
  }else{
    whaleMgmt.style.display='none';
  }

  /* Basic Parameters (show for all strategies, especially useful for ones without advanced detail) */
  const paramsSection=$('#sd-params-section');
  const paramsEl=$('#sd-params');
  const hasAdvanced=s.filters||s.entryLogic||s.exitRules||s.configSchema;
  if(s.parameters&&Object.keys(s.parameters).length>0&&!hasAdvanced){
    paramsSection.style.display='';
    paramsEl.innerHTML=Object.entries(s.parameters).map(function(kv){return '<span class="pk">'+kv[0]+'</span><span class="pv">'+kv[1]+'</span>'}).join('');
  }else{
    paramsSection.style.display='none';
  }

  /* Filter Pipeline */
  const filtersEl=$('#sd-filters');
  if(s.filters&&s.filters.length>0){
    filtersEl.innerHTML=s.filters.map((f,i)=>{
      const keys=f.configKeys.map(k=>'<span class="fi-key">'+k+'</span>').join('');
      return '<div class="filter-item">'+
        '<div class="fi-label">'+(i+1)+'. '+f.label+'</div>'+
        '<div class="fi-desc">'+f.description+'</div>'+
        '<div class="fi-keys">'+keys+'</div></div>';
    }).join('');
    filtersEl.closest('.strat-detail-section').style.display='';
  }else{
    filtersEl.closest('.strat-detail-section').style.display='none';
  }

  /* Entry Logic */
  const entryEl=$('#sd-entry');
  if(s.entryLogic&&s.entryLogic.length>0){
    entryEl.innerHTML=s.entryLogic.map(e=>'<li>'+e+'</li>').join('');
    entryEl.closest('.strat-detail-section').style.display='';
  }else{
    entryEl.closest('.strat-detail-section').style.display='none';
  }

  /* Position Sizing */
  const sizingEl=$('#sd-sizing');
  if(s.positionSizing&&s.positionSizing.length>0){
    sizingEl.innerHTML=s.positionSizing.map(p=>'<li>'+p+'</li>').join('');
    sizingEl.closest('.strat-detail-section').style.display='';
  }else{
    sizingEl.closest('.strat-detail-section').style.display='none';
  }

  /* Exit Rules */
  const exitsEl=$('#sd-exits');
  if(s.exitRules&&s.exitRules.length>0){
    exitsEl.innerHTML=s.exitRules.map(r=>{
      return '<div class="exit-rule"><div class="er-name">'+r.name+'</div><div class="er-desc">'+r.description+'</div></div>';
    }).join('');
    exitsEl.closest('.strat-detail-section').style.display='';
  }else{
    exitsEl.closest('.strat-detail-section').style.display='none';
  }

  /* Risk Controls */
  const risksEl=$('#sd-risks');
  if(s.riskControls&&s.riskControls.length>0){
    risksEl.innerHTML=s.riskControls.map(r=>{
      return '<div class="risk-item"><div class="ri-badge"></div><div class="ri-name">'+r.name+'</div><div class="ri-desc">'+r.description+(r.configKey?' <code style="font-size:10px;color:var(--accent)">'+r.configKey+'</code>':'')+'</div></div>';
    }).join('');
    risksEl.closest('.strat-detail-section').style.display='';
  }else{
    risksEl.closest('.strat-detail-section').style.display='none';
  }

  /* Config Table */
  const configSection=$('#sd-config-section');
  const configBody=$('#sd-config-body');
  if(s.configSchema&&s.configSchema.length>0){
    configSection.style.display='';
    let lastGroup='';
    configBody.innerHTML=s.configSchema.map(c=>{
      let groupRow='';
      if(c.group!==lastGroup){lastGroup=c.group;groupRow='<tr class="config-group-hdr"><td colspan="5">'+c.group+'</td></tr>'}
      return groupRow+'<tr>'+
        '<td class="cfg-key">'+c.key+'</td>'+
        '<td>'+c.label+'</td>'+
        '<td class="cfg-val">'+c.default+'</td>'+
        '<td>'+(c.unit||'-')+'</td>'+
        '<td style="color:var(--muted)">'+c.description+'</td></tr>';
    }).join('');
  }else{
    configSection.style.display='none';
  }
}

$('#strat-back').addEventListener('click',()=>{
  stratDetailOpen=false;
  $('#strat-detail').classList.remove('open');
  $('#strat-grid').style.display='';
  $('#strat-list-title').style.display='';
});

/* ─── Whale Address Management ─── */
async function loadWhaleAddresses(){
  try{
    const r=await fetch('/api/copy-trade/whales');
    if(!r.ok)return;
    const data=await r.json();
    renderWhaleList(data);
  }catch(e){console.error('Failed to load whale addresses',e)}
}

function renderWhaleList(data){
  const list=$('#whale-list');
  const countEl=$('#whale-count');
  const addrs=data.addresses||[];
  const perfArr=data.whalePerformance||[];
  countEl.textContent='('+addrs.length+' tracked)';
  if(addrs.length===0){
    list.innerHTML='<div class="whale-empty">\uD83D\uDC33 No whale addresses configured yet. Add one above to start copy trading.</div>';
    return;
  }
  list.innerHTML=perfArr.map(function(w){
    const winPct=w.tradesCopied>0?((w.winRate*100).toFixed(0)+'%'):'—';
    const pnlCls=w.totalPnlBps>0?'positive':w.totalPnlBps<0?'negative':'';
    const statusCls=w.paused?'paused':'active';
    const statusText=w.paused?'Paused':'Active';
    const shortAddr=w.address.length>16?(w.address.slice(0,8)+'\u2026'+w.address.slice(-6)):w.address;
    return '<div class="whale-item" data-addr="'+w.address+'">'+
      '<div class="whale-item-left">'+
        '<span class="whale-badge '+statusCls+'">'+statusText+'</span>'+
        '<span class="whale-addr" title="'+w.address+'">'+shortAddr+'</span>'+
      '</div>'+
      '<div class="whale-stats">'+
        '<span class="whale-stat"><span class="ws-val">'+w.tradesCopied+'</span> trades</span>'+
        '<span class="whale-stat"><span class="ws-val">'+winPct+'</span> win</span>'+
        '<span class="whale-stat '+pnlCls+'"><span class="ws-val">'+(w.totalPnlBps>0?'+':'')+w.totalPnlBps+'</span> bps</span>'+
        '<span class="whale-stat"><span class="ws-val">'+w.consecutiveLosses+'</span> streak</span>'+
      '</div>'+
      '<button class="whale-remove-btn" onclick="removeWhale(&quot;'+w.address+'&quot;)">\u2716 Remove</button>'+
    '</div>';
  }).join('');
}

function showWhaleMsg(type,msg){
  const el=$('#whale-msg');
  el.className='whale-msg '+type;
  el.textContent=msg;
  setTimeout(()=>{el.style.display='none';el.className='whale-msg'},4000);
}

$('#whale-add-btn').addEventListener('click',async()=>{
  const input=$('#whale-addr-input');
  const address=input.value.trim();
  if(!address){showWhaleMsg('err','Please enter a wallet address');return}
  const btn=$('#whale-add-btn');
  btn.disabled=true;
  try{
    const r=await fetch('/api/copy-trade/whales',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({address})});
    const j=await r.json();
    if(j.ok){
      showWhaleMsg('ok','\uD83D\uDC33 '+j.message);
      input.value='';
      loadWhaleAddresses();
    }else{
      showWhaleMsg('err',j.error||'Failed to add address');
    }
  }catch(e){showWhaleMsg('err','Network error')}
  btn.disabled=false;
});

$('#whale-addr-input').addEventListener('keydown',function(e){
  if(e.key==='Enter'){e.preventDefault();$('#whale-add-btn').click()}
});

async function removeWhale(address){
  if(!confirm('Remove whale address '+address.slice(0,12)+'\u2026 from copy trading?'))return;
  try{
    const r=await fetch('/api/copy-trade/whales/'+encodeURIComponent(address),{method:'DELETE'});
    const j=await r.json();
    if(j.ok){
      showWhaleMsg('ok','\u2716 '+j.message);
      loadWhaleAddresses();
    }else{
      showWhaleMsg('err',j.error||'Failed to remove');
    }
  }catch(e){showWhaleMsg('err','Network error')}
}

function useStrategy(stratId){
  /* Switch to wallets tab and pre-fill the strategy */
  document.querySelectorAll('.tab-btn').forEach(b=>b.classList.remove('active'));
  document.querySelectorAll('.tab-pane').forEach(p=>p.classList.remove('active'));
  document.querySelector('[data-tab="wallets"]').classList.add('active');
  document.getElementById('pane-wallets').classList.add('active');
  document.getElementById('cw-strategy').value=stratId;
  cwToggleWhales(); /* programmatic preselect fires NO change event — toggle manually */
  document.getElementById('cw-id').focus();
}

/* ─── Create wallet form ─── */
async function populateStrategyDropdown(){
  try{
    const r=await fetch('/api/strategies');
    strategies=await r.json();
    const sel=$('#cw-strategy');
    sel.innerHTML=strategies.map(s=>'<option value="'+s.id+'">'+s.name+'</option>').join('');
    cwToggleWhales();
  }catch(e){console.error(e)}
}

/* Show the whale-addresses box only when COPY TRADE is the picked strategy. */
function cwToggleWhales(){
  const row=document.getElementById('cw-whales-row');
  if(row)row.style.display=$('#cw-strategy').value==='copy_trade'?'':'none';
}

function liveUsdCell(w,dec){if(w.mode!=='LIVE')return null;if(w.exchangeSynced&&typeof w.exchangeUsd==='number'&&isFinite(w.exchangeUsd))return '$'+fmt(w.exchangeUsd,dec);return '<span style="color:var(--accent)" title="'+(w.exchangeError?('exchange: '+String(w.exchangeError).split('"').join('')):'waiting for the exchange to accept the credentials')+'">syncing...</span>';}
function usdOrSync(w,fallback,dec){const c=liveUsdCell(w,dec);return c!==null?c:('$'+fmt(fallback,dec));}
function usdTextOrSync(w,fallback,dec){if(w.mode!=='LIVE')return '$'+fmt(fallback,dec);if(w.exchangeSynced&&typeof w.exchangeUsd==='number'&&isFinite(w.exchangeUsd))return '$'+fmt(w.exchangeUsd,dec);return 'syncing...';}
function cwToggleCreds(){
  const mode=$('#cw-mode').value;
  const live=mode==='LIVE';
  $('#cw-cred-key').style.display=live?'':'none';
  $('#cw-cred-secret').style.display=live?'':'none';
  $('#cw-live-note').style.display=live?'':'none';
  const lane=mode==='LIVE_LANE';
  $('#cw-parent-row').style.display=lane?'':'none';
  $('#cw-lane-note').style.display=lane?'':'none';
  if(lane)void cwPopulateParents();
}
async function cwPopulateParents(){
  const sel=$('#cw-parent');
  try{
    const d=await (await fetch('/api/data')).json();
    const lives=(d.wallets||[]).filter(w=>w.mode==='LIVE');
    if(lives.length===0){sel.innerHTML='<option value="">- no LIVE account wallet yet: create one first (mode LIVE) -</option>';return}
    sel.innerHTML=lives.map(w=>{
      const paused=w.paused===true;
      return '<option value="'+w.walletId+'">'+w.walletId+(paused?' (paused - ready to host lanes)':' (RUNNING - pause it first)')+'</option>';
    }).join('');
  }catch(e){sel.innerHTML='<option value="">- could not list wallets -</option>'}
}
$('#cw-mode').addEventListener('change',cwToggleCreds);
cwToggleCreds();
$('#cw-strategy').addEventListener('change',cwToggleWhales);

$('#cw-submit').addEventListener('click',async()=>{
  const id=$('#cw-id').value.trim();
  if(!id){showMsg('cw-msg','err','Enter a Wallet ID');return}
  const strat=$('#cw-strategy').value;
  if(!strat){showMsg('cw-msg','err','Pick a strategy');return}
  const capRaw=$('#cw-capital').value.trim();
  const cap=Number(capRaw.replace(/[$,\s]/g,''));
  if(!Number.isFinite(cap)||cap<=0){showMsg('cw-msg','err','Capital must be a number > 0. You typed "'+capRaw+'" - digits only (no $ sign, no commas).');return}
  const body={
    walletId:id,
    mode:$('#cw-mode').value,
    strategy:strat,
    capital:cap,
  };
  if(body.mode==='LIVE'){
    const k=$('#cw-apikey').value.trim();
    const s=$('#cw-apisecret').value.trim();
    if(k)body.apiKey=k;
    if(s)body.apiSecret=s;
  }
  if(body.mode==='LIVE_LANE'){
    const parent=$('#cw-parent').value;
    if(!parent){showMsg('cw-msg','err','Pick the LIVE account wallet this lane runs on');return}
    body.parentWalletId=parent;
  }
  const num=f=>{const v=$('#'+f).value.trim();if(!v)return undefined;const n=Number(v.replace(/[$,\s]/g,''));return Number.isFinite(n)?n:undefined};
  const mp=num('cw-maxpos');if(mp!==undefined&&mp>0)body.maxPositionSize=mp;
  const me=num('cw-maxexp');if(me!==undefined&&me>0)body.maxExposurePerMarket=me;
  const ml=num('cw-maxloss');if(ml!==undefined&&ml>0)body.maxDailyLoss=ml;
  const mt=num('cw-maxtrades');if(mt!==undefined&&mt>0)body.maxOpenTrades=mt;
  if(body.strategy==='copy_trade'){const wv=$('#cw-whales').value.trim();if(wv)body.whaleAddresses=wv}

  try{
    const r=await fetch('/api/wallets',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const j=await r.json();
    showMsg('cw-msg',j.ok?'ok':'err',j.message||j.error);
    if(j.ok){$('#cw-id').value='';$('#cw-capital').value='500';$('#cw-apisecret').value='';$('#cw-whales').value='';refresh()}
  }catch(e){showMsg('cw-msg','err','Network error')}
});

function showMsg(id,type,msg){
  const el=document.getElementById(id);
  el.className='form-msg '+type;
  el.textContent=msg;
  el.style.display='block';
  setTimeout(()=>{el.style.display='none'},5000);
}

/* ─── Markets Tab ─── */
async function loadMarkets(){
  try{
    const res=await fetch('/api/markets');
    const markets=await res.json();
    const tbody=$('#mkts-body');
    if(!markets.length){tbody.innerHTML='<tr><td colspan="8" style="text-align:center;color:var(--muted)">No markets found</td></tr>';return;}
    tbody.innerHTML=markets.map(m=>{
      const yes=(m.outcomePrices[0]*100).toFixed(1);
      const no=(m.outcomePrices[1]*100).toFixed(1);
      const spread=(m.spread*100).toFixed(2);
      const vol=m.volume24h>=1000?(m.volume24h/1000).toFixed(1)+'k':m.volume24h.toFixed(0);
      const liq=m.liquidity>=1000?(m.liquidity/1000).toFixed(1)+'k':m.liquidity.toFixed(0);
      const q=m.question.length>80?m.question.slice(0,77)+'...':m.question;
      const yesColor=m.outcomePrices[0]>0.6?'#4ade80':m.outcomePrices[0]<0.4?'#f87171':'#facc15';
      const noColor=m.outcomePrices[1]>0.6?'#4ade80':m.outcomePrices[1]<0.4?'#f87171':'#facc15';
      return '<tr>'+
        '<td style="max-width:320px;white-space:normal;line-height:1.3"><strong>'+q+'</strong><br><span style="color:var(--muted);font-size:11px">ID: '+m.marketId+'</span></td>'+
        '<td style="color:'+yesColor+';font-weight:600">'+yes+'%</td>'+
        '<td style="color:'+noColor+';font-weight:600">'+no+'%</td>'+
        '<td>'+m.bid.toFixed(3)+'</td>'+
        '<td>'+m.ask.toFixed(3)+'</td>'+
        '<td>'+spread+'%</td>'+
        '<td>$'+vol+'</td>'+
        '<td>$'+liq+'</td>'+
        '</tr>';
    }).join('');
  }catch(e){console.error('Failed to load markets',e);}
}
$('#mkts-refresh').addEventListener('click',loadMarkets);

/* ─── Analytics Tab ─── */
let anAutoRefresh=false;
let anInterval=null;
let lastAnWallet='';

function populateAnalyticsDropdown(){
  const sel=$('#an-wallet');
  const cur=sel.value;
  const opts='<option value="">-- choose a wallet --</option>'+walletList.map(w=>'<option value="'+w.walletId+'"'+(w.walletId===cur?' selected':'')+'>'+w.walletId+' ('+w.mode+' / '+w.assignedStrategy+')</option>').join('');
  sel.innerHTML=opts;
}

$('#an-load').addEventListener('click',()=>{
  const wid=$('#an-wallet').value;
  if(!wid)return;
  lastAnWallet=wid;
  loadAnalytics(wid);
});

$('#an-refresh').addEventListener('click',()=>{
  anAutoRefresh=!anAutoRefresh;
  $('#an-refresh').textContent='Auto-refresh: '+(anAutoRefresh?'ON':'OFF');
  $('#an-refresh').style.borderColor=anAutoRefresh?'var(--green)':'var(--border)';
  $('#an-refresh').style.color=anAutoRefresh?'var(--green)':'var(--text)';
  if(anAutoRefresh&&lastAnWallet){
    anInterval=setInterval(()=>loadAnalytics(lastAnWallet),3000);
  }else{
    if(anInterval){clearInterval(anInterval);anInterval=null}
  }
});

async function loadAnalytics(wid){
  try{
    const r=await fetch('/api/trades/'+encodeURIComponent(wid));
    if(!r.ok){$('#an-empty').style.display='block';$('#an-summary').style.display='none';return}
    const d=await r.json();
    renderAnalytics(d);
  }catch(e){console.error(e)}
}

function renderAnalytics(d){
  $('#an-empty').style.display='none';
  $('#an-summary').style.display='block';
  const s=d.summary;

  /* stats row */
  $('#an-stats').innerHTML=
    '<div class="an-stat-card"><div class="label">Total Trades</div><div class="value">'+s.totalTrades+'</div><div class="sub">'+s.buys+' buys / '+s.sells+' sells</div></div>'+
    '<div class="an-stat-card"><div class="label">Total PnL</div><div class="value '+pnlCls(s.totalPnl)+'">$'+fmt(s.totalPnl)+'</div><div class="sub">Best: $'+fmt(s.bestTrade)+' / Worst: $'+fmt(s.worstTrade)+'</div></div>'+
    '<div class="an-stat-card"><div class="label">Win Rate</div><div class="value">'+(s.winRate*100).toFixed(1)+'%</div><div class="sub">'+s.winningTrades+'W / '+s.losingTrades+'L</div></div>'+
    '<div class="an-stat-card"><div class="label">Volume Traded</div><div class="value">$'+fmt(s.totalVolume,0)+'</div><div class="sub">Avg size: $'+fmt(s.avgTradeSize)+'</div></div>'+
    '<div class="an-stat-card"><div class="label">Capital</div><div class="value">'+usdOrSync(s,s.capitalAllocated,0)+'</div><div class="sub">Available: '+usdOrSync(s,s.availableBalance,2)+'</div></div>';

  /* PnL chart */
  renderMiniChart('an-pnl-chart',d.trades.map(t=>t.cumulativePnl),'pnl');

  /* Balance chart */
  renderMiniChart('an-bal-chart',d.trades.map(t=>t.balanceAfter),'balance');

  /* trade table */
  const rows=d.trades.map((t,i)=>{
    const time=new Date(t.timestamp).toLocaleTimeString();
    return '<tr>'+
      '<td>'+(i+1)+'</td>'+
      '<td>'+time+'</td>'+
      '<td>'+t.marketId+'</td>'+
      '<td><span style="color:'+(t.side==='BUY'?'var(--green)':'var(--red)')+'">'+t.side+'</span></td>'+
      '<td class="o-'+t.outcome+'">'+t.outcome+'</td>'+
      '<td>$'+fmt(t.price,4)+'</td>'+
      '<td>'+fmt(t.size,1)+'</td>'+
      '<td>$'+fmt(t.cost,2)+'</td>'+
      '<td class="'+pnlCls(t.realizedPnl)+'">$'+fmt(t.realizedPnl,4)+'</td>'+
      '<td class="'+pnlCls(t.cumulativePnl)+'">$'+fmt(t.cumulativePnl,4)+'</td>'+
      '<td>$'+fmt(t.balanceAfter,2)+'</td>'+
      '</tr>';
  }).reverse().join('');
  $('#an-tbody').innerHTML=rows||'<tr><td colspan="11" class="empty">No trades yet</td></tr>';
}

function renderMiniChart(containerId,values,type){
  const el=document.getElementById(containerId);
  if(!values.length){el.innerHTML='<div class="empty" style="padding:20px;text-align:center">No data</div>';return}
  const w=el.clientWidth||400;
  const h=el.clientHeight||180;
  const pad=4;
  const mn=Math.min(...values);
  const mx=Math.max(...values);
  const range=mx-mn||1;
  const pts=values.map((v,i)=>{
    const x=pad+(i/(Math.max(1,values.length-1)))*(w-pad*2);
    const y=h-pad-((v-mn)/range)*(h-pad*2);
    return x.toFixed(1)+','+y.toFixed(1);
  }).join(' ');
  const zeroY=h-pad-((0-mn)/range)*(h-pad*2);
  const color=type==='pnl'?(values[values.length-1]>=0?'var(--green)':'var(--red)'):'var(--accent)';
  const fillPts=pad.toFixed(1)+','+(h-pad)+' '+pts+' '+(w-pad).toFixed(1)+','+(h-pad);
  el.innerHTML='<svg viewBox="0 0 '+w+' '+h+'" preserveAspectRatio="none" style="width:100%;height:100%">'+
    '<defs><linearGradient id="g-'+containerId+'" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="'+color+'" stop-opacity="0.3"/><stop offset="100%" stop-color="'+color+'" stop-opacity="0.02"/></linearGradient></defs>'+
    (type==='pnl'&&mn<0&&mx>0?'<line x1="'+pad+'" y1="'+zeroY.toFixed(1)+'" x2="'+(w-pad)+'" y2="'+zeroY.toFixed(1)+'" stroke="var(--muted)" stroke-width="0.5" stroke-dasharray="4,3"/>':'')+
    '<polygon points="'+fillPts+'" fill="url(#g-'+containerId+')"/>'+
    '<polyline points="'+pts+'" fill="none" stroke="'+color+'" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>'+
    '</svg>';
}

/* ─── WHALE TAB ─── */
let whaleDetailOpen=false;

/* Sub-navigation */
document.querySelectorAll('.wh-sub').forEach(btn=>{
  btn.addEventListener('click',()=>{
    document.querySelectorAll('.wh-sub').forEach(b=>{b.classList.remove('active');b.style.background='var(--surface2)';b.style.color='var(--text)'});
    document.querySelectorAll('.wh-view').forEach(v=>v.style.display='none');
    btn.classList.add('active');btn.style.background='';btn.style.color='';
    const sub=btn.dataset.sub;
    const el=document.getElementById('wh-view-'+sub);
    if(el)el.style.display='block';
    document.getElementById('wh-detail').style.display='none';
    whaleDetailOpen=false;
    if(sub==='list')loadWhaleList();
    if(sub==='candidates')loadCandidates();
    if(sub==='alerts')loadAlerts();
    if(sub==='signals')loadSignals();
    if(sub==='watchlists')loadWatchlists();
    if(sub==='scanner')loadScanner();
    if(sub==='clusters')loadClusterSignals();
    if(sub==='network')loadNetworkGraph();
    if(sub==='copysim')loadCopySim();
    if(sub==='regime')loadRegime();
    if(sub==='apipool')loadApiPool();
  });
});

async function ctWalletMap(){
  if(!currentData){ try{ const r=await fetch('/api/data'); if(r.ok) currentData=await r.json(); }catch(e){/* fall back to links payload alone */} }
  const m={};
  if(currentData&&Array.isArray(currentData.wallets)) for(const w of currentData.wallets) m[w.walletId]=w;
  return m;
}
function ctMoney(w){
  if(!w) return '<span class="ct-sub">money figures waiting for first dashboard sync\u2026</span>';
  if(w.mode==='LIVE_LANE') return '<span style="color:#ff9f43;font-weight:700">$'+fmt(w.capitalAllocated,0)+' LIVE ALLOTTED to this lane</span> &middot; $'+fmt(w.availableBalance,0)+' cash left';
  if(w.mode==='LIVE') return usdOrSync(w,w.capitalAllocated,0)+' LIVE ACCOUNT USD &middot; '+usdOrSync(w,w.availableBalance,0)+' spendable';
  return '$'+fmt(w.capitalAllocated,0)+' paper capital &middot; $'+fmt(w.availableBalance,0)+' cash left';
}
function ctProvBadge(w){
  const isPoly=w&&Array.isArray(w.tags)&&w.tags.indexOf('polywhaler')!==-1;
  return isPoly?'<span class="badge" style="background:rgba(0,214,143,.12);color:var(--green)">polywhaler</span>':(w?'<span class="badge badge-PAPER">tracker</span>':'<span class="badge badge-PAPER">manual</span>');
}

const ctExpanded=new Set();let ctWmapNow={},ctLanesNow=[];
function ctWhaleRow(walletId,l,wmap){
  const w=wmap[l.address];
  const name=w&&w.displayName?('<strong>'+w.displayName+'</strong> '):'';
  const stats=w?('WR '+Math.round((w.winRate||0)*100)+'% &middot; 30d PnL $'+Number(w.realizedPnl30d||0).toFixed(0)+' &middot; 30d Vol $'+Math.round(w.totalVolume30d||0)):'';
  return '<div style="display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--border);font-size:11px">'+
    '<div style="flex:1;min-width:0">'+name+ctProvBadge(w)+'<br><span style="font-family:monospace;word-break:break-all">'+l.address+'</span>'+(stats?'<br><span style="color:var(--accent)">'+stats+'</span>':'')+'</div>'+
    '<button class="toggle-btn '+(l.enabled?'running':'paused')+'" onclick="toggleCopyLink(\\''+walletId+'\\',\\''+l.address+'\\','+l.enabled+')" title="'+(l.enabled?'OFF: stop copying this whale on this lane — permanent, survives restarts':'ON: resume copying this whale')+'"><span class="toggle-dot"></span>'+(l.enabled?'ON':'OFF')+'</button>'+
    '<button class="btn btn-danger btn-sm" onclick="removeCopyLink(\\''+walletId+'\\',\\''+l.address+'\\')" title="Unwire this whale from this lane (a tracked whale can come back — use OFF to block permanently)">&#10005;</button>'+
    '</div>';
}
function ctCard(ln,w,wmap){
  const p=(w&&w.performance)||{realizedPnl:0,winRate:0,closedTrades:0};
  const uPnl=(w&&w.unrealizedPnl)||0, tPnl=(w&&w.totalPnl)||p.realizedPnl;
  const isLive=ln.mode==='LIVE'||ln.mode==='LIVE_LANE';
  const paused=((w&&w.paused)||ln.paused||false);
  const on=ln.links.filter(l=>l.enabled).length;
  const off=ln.links.length-on;
  /* Autonomous model: one shared whale universe per card. Tracked whales
     (with stats) rank by 30d PnL best-first; untracked (manual) sink last. */
  const sorted=ln.links.slice().sort((a,b)=>{
    const wa=wmap[a.address],wb=wmap[b.address];
    if(wa&&wb)return Number(wb.realizedPnl30d||0)-Number(wa.realizedPnl30d||0);
    if(wa)return -1; if(wb)return 1;
    return a.address<b.address?-1:1;
  });
  const untracked=ln.links.filter(l=>!wmap[l.address]).length;
  const expanded=ctExpanded.has(ln.walletId);
  const visible=expanded?sorted:sorted.slice(0,8);
  const twinBudget=(w&&w.capitalAllocated)||50;
  return '<div class="ct-card '+(isLive?'live':'paper')+'">'+
    '<div style="display:flex;align-items:center;gap:8px"><strong style="flex:1;font-size:14px;cursor:pointer" onclick="openWalletDetail(\\''+ln.walletId+'\\')" title="Open full analytics">'+(ln.displayName||ln.walletId)+'</strong>'+
    '<span class="badge badge-'+ln.mode+'">'+(ln.mode==='LIVE_LANE'?'LIVE LANE':ln.mode)+'</span>'+
    '<button class="toggle-btn '+(paused?'paused':'running')+'" onclick="ctToggleWallet(\\''+ln.walletId+'\\','+paused+')" title="'+(paused?'Start':'Pause')+' this lane"><span class="toggle-dot"></span>'+(paused?'\u25B6 Start':'\u23F8 Running')+'</button></div>'+
    (w
      /* Same metric grid as Dashboard / LIVE THINGS wallet cards. */
      ?'<div class="m-row">'+
        '<div class="m-cell"><div class="m-label">'+(w.mode==='LIVE_LANE'?'LIVE ALLOTTED':(w.mode==='LIVE'?'LIVE ACCOUNT USD':'Capital'))+'</div><div class="m-val">'+usdOrSync(w,w.capitalAllocated,0)+'</div></div>'+
        '<div class="m-cell"><div class="m-label">'+(w.mode==='PAPER'?'Available':'Cash Left')+'</div><div class="m-val">'+usdOrSync(w,w.availableBalance,2)+'</div></div>'+
        '<div class="m-cell"><div class="m-label">Realized</div><div class="m-val '+pnlCls(p.realizedPnl)+'">$'+fmt(p.realizedPnl)+'</div></div>'+
        '<div class="m-cell"><div class="m-label">Unrealized</div><div class="m-val '+pnlCls(uPnl)+'">$'+fmt(uPnl)+'</div></div>'+
        '<div class="m-cell"><div class="m-label">Total PnL</div><div class="m-val '+pnlCls(tPnl)+'">$'+fmt(tPnl)+'</div></div>'+
        '<div class="m-cell"><div class="m-label">Win Rate</div><div class="m-val">'+(p.closedTrades>0?pct(p.winRate):'N/A')+'</div></div>'+
        '<div class="m-cell"><div class="m-label">Trades</div><div class="m-val">'+(p.totalTrades||0)+' <span style="font-size:10px;color:var(--muted)">('+(p.closedTrades||0)+' closed: '+(p.winCount||0)+'W/'+(p.lossCount||0)+'L)</span></div></div>'+
        '<div class="m-cell"><div class="m-label">Whale Fills</div><div class="m-val" title="Whale fills this lane copied / open copy positions">'+(ln.copied||0)+' <span style="font-size:10px;color:var(--muted)">copied \u00B7 '+(ln.openCopies||0)+' open</span></div></div>'+
        '</div>'
      :'<div style="font-size:12px">'+ctMoney(w)+'</div>')+
    '<div id="ct-spark-'+ln.walletId+'" style="margin:8px 0 2px"></div>'+
    '<div><div style="font-size:11px;color:var(--muted);margin-bottom:2px">\uD83D\uDC33 Whales this lane follows — '+(paused
      ?'<strong style="color:var(--red)">\u23F8 PAUSED — '+on+' wired, nothing copies until START</strong>'
      :'<strong>'+on+' following now</strong>')+' \u00B7 '+off+' OFF-blocked \u00B7 of '+ln.links.length+' wired'+(untracked>0?' \u00B7 <span style="color:var(--red)">'+untracked+' untracked (no stats)</span>':'')+'</div>'+
    (sorted.length>0
      ?'<div style="max-height:'+(expanded?'420px':'170px')+';overflow-y:auto">'+visible.map(l=>ctWhaleRow(ln.walletId,l,wmap)).join('')+'</div>'
      :'<div class="ct-sub">None yet — add a whale with the bar above; every copy lane follows the same whale universe automatically.</div>')+
    (sorted.length>8?'<button class="btn btn-sm" style="margin-top:4px;background:var(--surface2);color:var(--text);border:1px solid var(--border);font-size:11px;padding:4px 10px" onclick="ctToggleExpand(\\''+ln.walletId+'\\')">'+(expanded?'\u2212 Collapse':'+ Show all '+sorted.length+' whales')+'</button>':'')+
    '<div style="display:flex;gap:6px;margin-top:6px;flex-wrap:wrap">'+
    (!isLive?'<button class="btn btn-sm" style="background:rgba(255,77,109,.12);color:#ff4d6d;border:1px solid rgba(255,77,109,.35)" onclick="promoteLiveTwin(\\''+ln.walletId+'\\','+twinBudget+')" title="Create a LIVE twin lane on the polymarket.us account with the same whales — you set its budget, it gets its own ON/OFF button">\u2691 LIVE twin</button>':'')+
    (untracked>0?'<button class="btn btn-sm" style="background:var(--surface2);color:var(--text);border:1px solid var(--border)" onclick="pruneManualLane(\\''+ln.walletId+'\\')" title="Unwire the '+untracked+' untracked (no-stats) whales from this lane — tracked whales stay">\uD83E\uDDF9 Unwire '+untracked+' untracked</button>':'')+
    (ln.links.length>0?'<button class="btn btn-sm" style="background:rgba(255,77,109,.08);color:var(--red);border:1px solid rgba(255,77,109,.35)" onclick="clearCopyLinks(\\''+ln.walletId+'\\')" title="Unwire EVERY whale from this lane — full reset of this lane\\u2019s whale wiring (whole-account LIVE wallets stay at zero: the tracker never re-wires them)">\u2702 Unwire ALL ('+ln.links.length+')</button>':'')+
    '</div></div>'+
    '</div>';
}
/* ── Real-fill sparklines for copy cards ──
   Data = the lane's OWN trade history (/api/trades/:id, cumulative realized
   PnL per REAL fill). Curved Catmull-Rom path, green when net ≥ 0, red when
   net down. No synthetic points: fewer than 2 closed trades shows an honest
   placeholder instead of a fake flat line. Present on every card by default
   (existing and newly created) because it is part of the card renderer. */
const ctSparkCache=new Map();
async function ctRenderSparks(lanes){
  for(const ln of lanes){
    const wid=ln.walletId;
    const c=ctSparkCache.get(wid);
    if(!c||Date.now()-c.at>15000){
      try{
        const r=await fetch('/api/trades/'+encodeURIComponent(wid));
        if(r.ok){
          const d=await r.json();
          const tr=(d&&d.trades)||[];
          ctSparkCache.set(wid,{at:Date.now(),vals:tr.map(t=>Number(t.cumulativePnl)||0)});
        }
      }catch(e){}
    }
    ctPaintSpark(wid);
  }
}
function ctPaintSpark(wid){
  const el=document.getElementById('ct-spark-'+wid);
  if(!el)return;
  const c=ctSparkCache.get(wid);
  const vals=(c&&c.vals)||[];
  if(vals.length<2){
    el.innerHTML='<div style="font-size:11px;color:var(--muted);padding:6px 0;border:1px dashed var(--border);border-radius:8px;text-align:center">\uD83D\uDCC8 PnL curve appears from real fills — '+(vals.length===1?'1 closed trade so far':'none yet')+'</div>';
    return;
  }
  const W=460,H=52,pad=6;
  const mn=Math.min(0,Math.min.apply(null,vals));
  const mx=Math.max(0,Math.max.apply(null,vals));
  const range=(mx-mn)||1;
  const pts=vals.map((v,i)=>[pad+(i/(vals.length-1))*(W-pad*2), H-pad-((v-mn)/range)*(H-pad*2)]);
  const last=vals[vals.length-1];
  const color=last>=0?'var(--green)':'var(--red)';
  const d=ctCurvedPath(pts);
  const zeroY=(H-pad-((0-mn)/range)*(H-pad*2)).toFixed(1);
  const area=d+'L'+(W-pad).toFixed(1)+','+(H-pad)+' L'+pad.toFixed(1)+','+(H-pad)+' Z';
  el.innerHTML='<div style="display:flex;justify-content:space-between;font-size:10px;color:var(--muted);margin-bottom:2px"><span>\uD83D\uDCC8 Realized PnL by real fill ('+vals.length+' trades)</span><span class="'+pnlCls(last)+'">$'+fmt(last)+'</span></div>'+
    '<svg viewBox="0 0 '+W+' '+H+'" preserveAspectRatio="none" style="width:100%;height:'+H+'px;display:block">'+
    '<line x1="'+pad+'" y1="'+zeroY+'" x2="'+(W-pad)+'" y2="'+zeroY+'" stroke="var(--border)" stroke-dasharray="3,4" stroke-width="1"/>'+
    '<path d="'+area+'" fill="'+(last>=0?'rgba(46,204,113,.10)':'rgba(255,77,106,.10)')+'" stroke="none"/>'+
    '<path d="'+d+'" fill="none" stroke="'+color+'" stroke-width="2" stroke-linecap="round"/>'+
    '<circle cx="'+pts[pts.length-1][0].toFixed(1)+'" cy="'+pts[pts.length-1][1].toFixed(1)+'" r="2.6" fill="'+color+'"/>'+
    '</svg>';
}
function ctCurvedPath(pts){
  let d='M'+pts[0][0].toFixed(1)+','+pts[0][1].toFixed(1);
  for(let i=0;i<pts.length-1;i++){
    const p0=pts[Math.max(0,i-1)],p1=pts[i],p2=pts[i+1],p3=pts[Math.min(pts.length-1,i+2)];
    d+='C'+(p1[0]+(p2[0]-p0[0])/6).toFixed(1)+','+(p1[1]+(p2[1]-p0[1])/6).toFixed(1)+' '
       +(p2[0]-(p3[0]-p1[0])/6).toFixed(1)+','+(p2[1]-(p3[1]-p1[1])/6).toFixed(1)+' '
       +p2[0].toFixed(1)+','+p2[1].toFixed(1);
  }
  return d;
}
async function loadCopyTrade(){
  try{
    const clP=(async()=>{try{const r=await fetch('/api/copy-links');return r.ok?await r.json():null}catch(e){return null}})();
    const wmapP=(async()=>{const m={};try{const wr=await fetch('/api/whales');if(wr.ok){const wd=await wr.json();const list=Array.isArray(wd)?wd:(wd.whales||[]);for(const w of list){if(w&&w.address)m[String(w.address).toLowerCase()]=w}}}catch(e){}return m})();
    const [cl,wmap,walletMap]=await Promise.all([clP,wmapP,ctWalletMap()]);
    ctWmapNow=wmap;
    const tc=document.getElementById('ct-tracked');
    if(tc) tc.textContent=Object.keys(wmap).length>0?(Object.keys(wmap).length+' whales tracked by the \uD83D\uDC33 tracker — stats below come from it'):'';
    if(!cl||!cl.ok){document.getElementById('ct-live').innerHTML='<p class="empty">Copy lanes unavailable.</p>';document.getElementById('ct-paper').innerHTML='';return}
    const lanes=cl.lanes||[];
    ctLanesNow=lanes;
    const live=lanes.filter(l=>l.mode==='LIVE'||l.mode==='LIVE_LANE');
    const paper=lanes.filter(l=>!(l.mode==='LIVE'||l.mode==='LIVE_LANE'));
    document.getElementById('ct-live').innerHTML=live.length>0
      ?live.map(ln=>ctCard(ln,walletMap[ln.walletId],wmap)).join('')
      :'<p class="empty">No LIVE copy lanes. Create one: Wallets tab &rarr; Create &rarr; strategy COPY TRADE with mode LIVE LANE.</p>';
    document.getElementById('ct-paper').innerHTML=paper.length>0
      ?paper.map(ln=>ctCard(ln,walletMap[ln.walletId],wmap)).join('')
      :'<p class="empty">No DRY-RUN copy lanes.</p>';
    loadCopyActivity(lanes);
    ctRenderSparks(lanes);
  }catch(e){console.error(e)}
}

async function ctToggleWallet(walletId,isPaused){ await toggleWallet(walletId,isPaused); setTimeout(loadCopyTrade,400); }
async function toggleCopyLink(walletId,address,enabled){
  try{
    const r=await fetch('/api/copy-links/toggle',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({walletId:walletId,address:address,enabled:!enabled})});
    if(!r.ok){const j=await r.json().catch(()=>({}));alert(j.error||('Toggle failed ('+r.status+')'));return}
    loadCopyTrade();
  }catch(e){console.error(e)}
}
function ctToggleExpand(walletId){ if(ctExpanded.has(walletId))ctExpanded.delete(walletId);else ctExpanded.add(walletId); loadCopyTrade(); }
async function pruneManualLane(walletId){
  const ln=ctLanesNow.find(l=>l.walletId===walletId); if(!ln)return;
  const addrs=ln.links.filter(l=>!ctWmapNow[l.address]).map(l=>l.address);
  if(addrs.length===0){alert('No untracked whales on this lane.');return}
  if(!confirm('Unwire '+addrs.length+' UNTRACKED (no-stats) whales from '+walletId+'?\\nTracked whales stay. This is an unwire, not a block — a tracker-promoted whale may return; re-add any address with the bar above.'))return;
  try{
    const r=await fetch('/api/copy-links/prune-manual',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({walletId:walletId,addresses:addrs})});
    const j=await r.json().catch(()=>({}));
    if(!r.ok){alert(j.error||('Prune failed ('+r.status+')'));return}
    loadCopyTrade();
  }catch(e){alert('Prune failed — network error')}
}
async function promoteLiveTwin(walletId,suggested){
  const raw=prompt('Create a LIVE twin of "'+walletId+'" — it copies the SAME whales with REAL orders (preview-only until the bot is armed).\\n\\nLIVE ALLOTTED budget for this twin, in USD (drawn from the one polymarket.us account balance):',String(Math.max(1,Math.round(suggested||50))));
  if(raw===null)return;
  const budget=Number(raw);
  if(!isFinite(budget)||budget<=0){alert('Enter a positive number for the budget.');return}
  try{
    const r=await fetch('/api/copy-links/promote-live',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({walletId:walletId,budget:budget})});
    const j=await r.json().catch(()=>({}));
    if(!r.ok){alert(j.error||('Create failed ('+r.status+')'));return}
    loadCopyTrade();
  }catch(e){alert('Create failed — network error')}
}
async function clearCopyLinks(walletId){
  if(!confirm('Unwire EVERY whale from '+walletId+'? The lane stops copying everything until whales are re-added. (Whole-account LIVE wallets stay at zero — the tracker and the add-bar never re-wire them; real-money copying runs on LIVE lanes you create.)'))return;
  try{
    const r=await fetch('/api/copy-links/clear',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({walletId:walletId})});
    const j=await r.json().catch(()=>({}));
    if(!r.ok){alert(j.error||('Clear failed ('+r.status+')'));return}
    loadCopyTrade();
  }catch(e){alert('Clear failed — network error')}
}
async function removeCopyLink(walletId,address){
  if(!confirm('Unwire '+address.slice(0,10)+'\u2026 from this lane? A tracker-promoted whale can come back on its own — turn the link OFF instead to block it permanently.'))return;
  try{
    const r=await fetch('/api/copy-links/remove',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({walletId:walletId,address:address})});
    const j=await r.json().catch(()=>({}));
    if(!r.ok){alert(j.error||('Remove failed ('+r.status+')'));return}
    loadCopyTrade();
  }catch(e){alert('Remove failed — network error')}
}
async function addWhaleAllLanes(){
  const inp=document.getElementById('ct-add-all'); if(!inp)return;
  const address=(inp.value||'').trim(); if(!address){alert('Paste a 0x\u2026 whale address first.');return}
  try{
    const r=await fetch('/api/copy-trade/whales',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({address:address})});
    const j=await r.json().catch(()=>({}));
    if(!r.ok){alert(j.error||('Add failed ('+r.status+')'));return}
    inp.value='';
    loadCopyTrade();
  }catch(e){alert('Add failed — network error')}
}
async function loadCopyActivity(lanes){
  const el=document.getElementById('ct-activity');
  try{
    const r=await fetch('/api/trades/all');
    if(!r.ok){el.innerHTML='<p class="empty">Activity unavailable ('+r.status+').</p>';return}
    const d=await r.json();
    const ids={}; for(const l of lanes) ids[l.walletId]=true;
    const trades=(d.trades||[]).filter(t=>ids[t.walletId]||t.strategy==='copy_trade').slice(-15).reverse();
    if(trades.length===0){el.innerHTML='<p class="empty">No copy fills yet — lanes copy when followed whales trade.</p>';return}
    el.innerHTML='<div class="wallet-table" style="max-height:420px;overflow-y:auto"><table><thead><tr><th>Time</th><th>Lane</th><th>Market</th><th>Side</th><th>Outcome</th><th>Price</th><th>Size</th><th>PnL</th></tr></thead><tbody>'+
      trades.map(t=>'<tr><td style="font-size:11px;white-space:nowrap">'+new Date(t.timestamp).toLocaleString()+'</td><td style="font-size:11px">'+t.walletName+'</td><td style="font-size:11px;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="'+t.marketId+'">'+t.marketId+'</td><td>'+t.side+'</td><td>'+t.outcome+'</td><td>'+fmt(t.price,3)+'</td><td>'+fmt(t.size,1)+'</td><td class="'+pnlCls(t.realizedPnl)+'">$'+fmt(t.realizedPnl)+'</td></tr>').join('')+
      '</tbody></table></div>';
  }catch(e){el.innerHTML='<p class="empty">Activity unavailable.</p>'}
}

async function loadWhales(){
  try{
    const r=await fetch('/api/whales/summary');
    if(!r.ok)return;
    const s=await r.json();
    document.getElementById('wh-total').textContent=s.trackedWhales;
    document.getElementById('wh-alerts').textContent=s.unreadAlerts;
    document.getElementById('wh-candidates').textContent=s.candidateCount;
    document.getElementById('wh-status').innerHTML=s.serviceRunning?'<span style="color:var(--green)">Running</span>':'<span style="color:var(--red)">Stopped</span>';
    const ss=s.scannerStatus||'off';
    const ssColor=ss==='scanning'?'var(--blue)':ss==='idle'?'var(--green)':'var(--muted)';
    document.getElementById('wh-scanner-status').innerHTML='<span style="color:'+ssColor+'">'+ss.charAt(0).toUpperCase()+ss.slice(1)+'</span>';
    loadWhaleList();
    /* Also refresh scanner state for top-level controls */
    loadScanner();
  }catch(e){console.error('Whale load error',e)}
}

async function loadWhaleList(){
  try{
    const r=await fetch('/api/whales?limit=50');
    if(!r.ok)return;
    const d=await r.json();
    const tbody=document.getElementById('wh-list-body');
    if(!d.whales||d.whales.length===0){tbody.innerHTML='<tr><td colspan="10" class="empty">No whales tracked yet. Add one to get started.</td></tr>';return}
    tbody.innerHTML=d.whales.map(w=>{
      const addr=w.address.slice(0,6)+'…'+w.address.slice(-4);
      const star=w.starred?'⭐':'☆';
      const scoreCls=w.whaleScore>=60?'pnl-pos':w.whaleScore>=30?'pnl-zero':'pnl-neg';
      const intCls=w.dataIntegrity==='HEALTHY'?'pnl-pos':w.dataIntegrity==='DEGRADED'?'pnl-neg':'';
      return '<tr style="cursor:pointer" onclick="showWhaleDetail('+w.id+')">'+
        '<td>'+star+'</td>'+
        '<td><code style="font-size:11px">'+addr+'</code></td>'+
        '<td>'+(w.displayName||'-')+'</td>'+
        '<td><span style="font-size:11px;text-transform:uppercase;color:var(--muted)">'+w.style+'</span></td>'+
        '<td class="'+scoreCls+'">'+(w.scoreProvisional?'~':'')+fmt(w.whaleScore,0)+'</td>'+
        '<td>$'+fmt(w.totalVolume30d,0)+'</td>'+
        '<td class="'+pnlCls(w.realizedPnl30d)+'">$'+fmt(w.realizedPnl30d)+'</td>'+
        '<td>'+(w.winRate*100).toFixed(0)+'%</td>'+
        '<td class="'+intCls+'">'+w.dataIntegrity+'</td>'+
        '<td><button onclick="event.stopPropagation();toggleStar('+w.id+','+!w.starred+')" style="background:none;border:none;cursor:pointer;font-size:14px">'+(w.starred?'★':'☆')+'</button></td>'+
        '</tr>';
    }).join('');
  }catch(e){console.error(e)}
}

async function showWhaleDetail(id){
  try{
    const r=await fetch('/api/whales/'+id+'/detail');
    if(!r.ok)return;
    const d=await r.json();
    whaleDetailOpen=true;
    document.querySelectorAll('.wh-view').forEach(v=>v.style.display='none');
    const det=document.getElementById('wh-detail');
    det.style.display='block';
    document.getElementById('wh-det-title').textContent=(d.whale.displayName||d.whale.address.slice(0,10)+'…')+' Detail';
    /* Stats */
    const pos=d.openPositions||[];
    document.getElementById('wh-det-stats').innerHTML=
      '<div class="s-card"><div class="label">Score</div><div class="value '+(d.scoreBreakdown.overall>=50?'pnl-pos':'pnl-zero')+'">'+fmt(d.scoreBreakdown.overall,0)+(d.scoreBreakdown.provisional?' <small>(provisional)</small>':'')+'</div></div>'+
      '<div class="s-card"><div class="label">Open Positions</div><div class="value">'+pos.length+'</div></div>'+
      '<div class="s-card"><div class="label">Recent Trades</div><div class="value">'+d.recentTrades.length+'</div></div>'+
      '<div class="s-card"><div class="label">Confidence</div><div class="value">'+(d.scoreBreakdown.confidence*100).toFixed(0)+'%</div></div>';
    /* Score breakdown */
    const c=d.scoreBreakdown.components;
    document.getElementById('wh-det-score').innerHTML=Object.entries(c).map(([k,v])=>{
      const pctVal=Math.min(100,Math.max(0,v));
      return '<div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">'+
        '<span style="width:140px;font-size:11px;color:var(--muted)">'+k+'</span>'+
        '<div style="flex:1;height:6px;background:rgba(255,255,255,.06);border-radius:3px;overflow:hidden"><div style="width:'+pctVal+'%;height:100%;background:var(--accent);border-radius:3px"></div></div>'+
        '<span style="width:30px;text-align:right;font-size:11px;font-weight:600">'+Math.round(v)+'</span>'+
        '</div>';
    }).join('');
    /* Equity curve */
    if(d.equityCurve&&d.equityCurve.length>1){
      renderMiniChart('wh-det-equity',d.equityCurve.map(p=>p.pnl),'pnl');
    }else{
      document.getElementById('wh-det-equity').innerHTML='<div class="empty" style="padding:20px;text-align:center">Not enough data</div>';
    }
    /* Trades */
    document.getElementById('wh-det-trades').innerHTML=(d.recentTrades||[]).slice(0,30).map(t=>{
      const time=new Date(t.ts).toLocaleString();
      return '<tr>'+
        '<td style="font-size:11px">'+time+'</td>'+
        '<td style="font-size:11px">'+t.marketId.slice(0,12)+'…</td>'+
        '<td style="color:'+(t.side==='BUY'?'var(--green)':'var(--red)')+'">'+t.side+'</td>'+
        '<td>$'+fmt(t.price,3)+'</td>'+
        '<td>'+fmt(t.size,1)+'</td>'+
        '<td>$'+fmt(t.notionalUsd)+'</td>'+
        '<td>'+(t.slippageBps!=null?fmt(t.slippageBps,1)+' bps':'-')+'</td>'+
        '</tr>';
    }).join('')||'<tr><td colspan="7" class="empty">No trades yet</td></tr>';
  }catch(e){console.error(e)}
}

document.getElementById('wh-det-close').addEventListener('click',()=>{
  document.getElementById('wh-detail').style.display='none';
  document.getElementById('wh-view-list').style.display='block';
  whaleDetailOpen=false;
});

async function toggleStar(id,starred){
  await fetch('/api/whales/'+id,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({starred})});
  loadWhaleList();
}

async function loadCandidates(){
  try{
    const r=await fetch('/api/whales/candidates?limit=50');
    if(!r.ok)return;
    const list=await r.json();
    const tbody=document.getElementById('wh-cand-body');
    if(!list||list.length===0){tbody.innerHTML='<tr><td colspan="8" class="empty">No candidates discovered yet</td></tr>';return}
    tbody.innerHTML=list.map(c=>{
      const addr=c.address.slice(0,6)+'…'+c.address.slice(-4);
      return '<tr>'+
        '<td><code style="font-size:11px">'+addr+'</code></td>'+
        '<td>$'+fmt(c.volumeUsd24h,0)+'</td>'+
        '<td>'+c.trades24h+'</td>'+
        '<td>$'+fmt(c.maxSingleTradeUsd,0)+'</td>'+
        '<td>'+c.markets7d+'</td>'+
        '<td>'+fmt(c.rankScore,0)+'</td>'+
        '<td style="font-size:11px">'+(c.suggestedTags||[]).join(', ')+'</td>'+
        '<td><button onclick="approveCandidate(\\''+c.address+'\\')" style="background:var(--green);color:#000;border:none;padding:4px 10px;border-radius:4px;font-size:11px;cursor:pointer">Track</button> '+
        '<button onclick="muteCandidate(\\''+c.address+'\\')" style="background:var(--surface2);color:var(--muted);border:1px solid var(--border);padding:4px 10px;border-radius:4px;font-size:11px;cursor:pointer">Mute</button></td>'+
        '</tr>';
    }).join('');
  }catch(e){console.error(e)}
}

async function approveCandidate(addr){
  await fetch('/api/whales/candidates/'+addr+'/approve',{method:'POST'});
  loadCandidates();loadWhales();
}
async function muteCandidate(addr){
  await fetch('/api/whales/candidates/'+addr+'/mute',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  loadCandidates();
}

async function loadAlerts(){
  try{
    const r=await fetch('/api/whales/alerts?limit=50');
    if(!r.ok)return;
    const list=await r.json();
    const tbody=document.getElementById('wh-alert-body');
    if(!list||list.length===0){tbody.innerHTML='<tr><td colspan="5" class="empty">No alerts yet</td></tr>';return}
    tbody.innerHTML=list.map(a=>{
      const time=new Date(a.createdAt).toLocaleString();
      const status=a.readAt?'<span style="color:var(--muted)">Read</span>':'<span style="color:var(--yellow)">Unread</span>';
      const details=Object.entries(a.payload||{}).map(([k,v])=>k+': '+JSON.stringify(v)).join(', ');
      return '<tr style="opacity:'+(a.readAt?'0.6':'1')+'">'+
        '<td style="font-size:11px">'+time+'</td>'+
        '<td><code style="font-size:11px">'+a.type+'</code></td>'+
        '<td>'+(a.whaleId||'-')+'</td>'+
        '<td style="font-size:11px;max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'+details+'</td>'+
        '<td>'+status+'</td></tr>';
    }).join('');
  }catch(e){console.error(e)}
}

document.getElementById('wh-mark-all-read').addEventListener('click',async()=>{
  await fetch('/api/whales/alerts/read-all',{method:'POST'});
  loadAlerts();loadWhales();
});

async function loadSignals(){
  try{
    const r=await fetch('/api/whales/signals?limit=50');
    if(!r.ok)return;
    const list=await r.json();
    const tbody=document.getElementById('wh-signal-body');
    if(!list||list.length===0){tbody.innerHTML='<tr><td colspan="3" class="empty">No signals yet</td></tr>';return}
    tbody.innerHTML=list.map(s=>{
      const time=new Date(s.createdAt).toLocaleString();
      const details=Object.entries(s.payload||{}).map(([k,v])=>k+': '+JSON.stringify(v)).join(', ');
      return '<tr><td style="font-size:11px">'+time+'</td><td><code style="font-size:11px">'+s.type+'</code></td><td style="font-size:11px">'+details+'</td></tr>';
    }).join('');
  }catch(e){console.error(e)}
}

async function loadWatchlists(){
  try{
    const r=await fetch('/api/whales/watchlists');
    if(!r.ok)return;
    const lists=await r.json();
    const container=document.getElementById('wh-wl-list');
    if(!lists||lists.length===0){container.innerHTML='<div class="empty">No watchlists yet. Create one above.</div>';return}
    container.innerHTML=lists.map(wl=>'<div class="form-box" style="margin-bottom:10px"><div style="display:flex;justify-content:space-between;align-items:center"><strong>'+wl.name+'</strong><button onclick="deleteWatchlist('+wl.id+')" style="background:var(--red);color:#fff;border:none;padding:4px 10px;border-radius:4px;font-size:11px;cursor:pointer">Delete</button></div></div>').join('');
  }catch(e){console.error(e)}
}

document.getElementById('wh-wl-create').addEventListener('click',async()=>{
  const name=document.getElementById('wh-wl-name').value.trim();
  if(!name)return;
  await fetch('/api/whales/watchlists',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name})});
  document.getElementById('wh-wl-name').value='';
  loadWatchlists();
});
async function deleteWatchlist(id){
  await fetch('/api/whales/watchlists/'+id,{method:'DELETE'});
  loadWatchlists();
}

/* Add whale form */
document.getElementById('wh-add-btn').addEventListener('click',async()=>{
  const addr=document.getElementById('wh-add-addr').value.trim();
  if(!addr){document.getElementById('wh-add-msg').textContent='Address required';return}
  const name=document.getElementById('wh-add-name').value.trim()||undefined;
  const tags=(document.getElementById('wh-add-tags').value||'').split(',').map(s=>s.trim()).filter(Boolean);
  const notes=document.getElementById('wh-add-notes').value.trim()||undefined;
  try{
    const r=await fetch('/api/whales',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({address:addr,displayName:name,tags:tags.length?tags:undefined,notes})});
    if(r.ok){
      document.getElementById('wh-add-msg').style.color='var(--green)';
      document.getElementById('wh-add-msg').textContent='✓ Whale added & backfilling';
      document.getElementById('wh-add-addr').value='';document.getElementById('wh-add-name').value='';
      document.getElementById('wh-add-tags').value='';document.getElementById('wh-add-notes').value='';
      loadWhales();
    }else{
      const d=await r.json();
      document.getElementById('wh-add-msg').style.color='var(--red)';
      document.getElementById('wh-add-msg').textContent=d.error||'Error';
    }
  }catch(e){document.getElementById('wh-add-msg').textContent='Network error'}
});

/* ─── Scanner ─── */
let scannerPollInterval=null;
async function loadScanner(){
  try{
    const r=await fetch('/api/whales/scanner/state');
    if(!r.ok)return;
    const st=await r.json();
    const stColor=st.status==='scanning'?'var(--blue)':st.status==='idle'?'var(--green)':st.status==='error'?'var(--red)':'var(--muted)';
    const scanDetail=st.status==='scanning'?(st.currentMarket?st.scanProgress+'% · '+st.marketsScanned+'/'+st.marketsInCurrentBatch:st.enabled?'ACTIVE':''):'';
    const stLabel=st.status.toUpperCase()+(scanDetail?' · '+scanDetail:'');
    document.getElementById('wh-scan-st').innerHTML='<span style="color:'+stColor+'">'+stLabel+'</span>';
    document.getElementById('wh-scan-mkts').textContent=String(st.marketsScanned??0);
    document.getElementById('wh-scan-disc').textContent=String(st.totalMarketsDiscovered??0);
    document.getElementById('wh-scan-prof').textContent=String(st.profilesFound??0);
    document.getElementById('wh-scan-qual').textContent=String(st.qualifiedCount??0);
    document.getElementById('wh-scan-batch').textContent=String(st.batchNumber??0);
    document.getElementById('wh-scan-last').textContent=st.lastScanAt?new Date(st.lastScanAt).toLocaleString():(st.status==='scanning'?'In progress…':'Never');
    document.getElementById('wh-scan-dur').textContent=st.scanDurationMs?(st.scanDurationMs/1000).toFixed(1)+'s':(st.status==='scanning'?'Running…':'-');
    const totalSec=st.totalScanTimeMs?Math.round(st.totalScanTimeMs/1000):0;
    document.getElementById('wh-scan-total-time').textContent=totalSec>=60?Math.round(totalSec/60)+'m':totalSec>0?totalSec+'s':'-';
    /* Performance metrics */
    if(st.perf){
      document.getElementById('wh-scan-mps').textContent=st.perf.marketsPerSecond.toFixed(1);
      document.getElementById('wh-scan-tps').textContent=st.perf.tradesPerSecond.toFixed(0);
      document.getElementById('wh-scan-lat').textContent=st.perf.avgFetchLatencyMs+'ms';
      document.getElementById('wh-scan-workers').textContent=String(st.perf.concurrentWorkers);
    }
    const errEl=document.getElementById('wh-scan-err');
    if(st.lastError){errEl.style.display='block';errEl.textContent='Error: '+st.lastError}else{errEl.style.display='none'}
    if(st.currentMarket){errEl.style.display='block';errEl.style.color='var(--muted)';errEl.textContent='Scanning: '+st.currentMarket}
    document.getElementById('wh-top-scanner-st').innerHTML='<span style="color:'+stColor+'">'+stLabel+'</span>'+(st.lastScanAt?' · Last: '+new Date(st.lastScanAt).toLocaleTimeString():'');
    loadScannerProfiles();
    /* Auto-poll while scanning so stats update live */
    if(st.status==='scanning'&&!scannerPollInterval){
      scannerPollInterval=setInterval(loadScanner,4000);
    }else if(st.status!=='scanning'&&scannerPollInterval){
      clearInterval(scannerPollInterval);scannerPollInterval=null;
    }
  }catch(e){console.error('Scanner load error',e)}
}

async function loadScannerProfiles(){
  try{
    const r=await fetch('/api/whales/scanner/profiles?limit=50');
    if(!r.ok)return;
    const profiles=await r.json();
    const tbody=document.getElementById('wh-scan-profiles');
    if(!profiles||profiles.length===0){tbody.innerHTML='<tr><td colspan="11" class="empty">No scan results yet. Start the scanner or trigger a manual scan.</td></tr>';return}
    tbody.innerHTML=profiles.map(p=>{
      const addr=p.address.slice(0,6)+'…'+p.address.slice(-4);
      const scoreCls=p.compositeScore>=65?'pnl-pos':p.compositeScore>=40?'pnl-zero':'pnl-neg';
      const pnlC=p.estimatedPnlUsd>=0?'pnl-pos':'pnl-neg';
      const roiC=p.estimatedRoi>=0?'pnl-pos':'pnl-neg';
      const tags=(p.suggestedTags||[]).slice(0,3).map(t=>'<span style="font-size:10px;background:var(--surface2);padding:2px 6px;border-radius:3px;margin-right:2px">'+t+'</span>').join('');
      const tracked=p.alreadyTracked?'<span style="color:var(--green);font-size:11px">✓ Tracked</span>':'<button onclick="event.stopPropagation();promoteScanned(\\\''+p.address+'\\\')" style="background:var(--blue);color:#fff;border:none;padding:4px 10px;border-radius:4px;font-size:11px;cursor:pointer">Track</button>';
      const holdDisplay=p.avgHoldTimeHrs>0?(p.avgHoldTimeHrs<1?(p.avgHoldTimeHrs*60).toFixed(0)+'m':p.avgHoldTimeHrs<24?p.avgHoldTimeHrs.toFixed(1)+'h':(p.avgHoldTimeHrs/24).toFixed(1)+'d'):'-';
      return '<tr style="cursor:pointer" onclick="openScannerProfile(\\\''+p.address+'\\\')" title="Click for details">'+
        '<td><code style="font-size:11px">'+addr+'</code></td>'+
        '<td class="'+scoreCls+'">'+p.compositeScore.toFixed(0)+'</td>'+
        '<td>$'+fmt(p.totalVolumeUsd,0)+'</td>'+
        '<td>'+p.totalTrades+'</td>'+
        '<td>'+p.distinctMarkets+'</td>'+
        '<td>'+((p.closedTrades||0)>0?(p.estimatedWinRate*100).toFixed(0)+'%':'<span style="opacity:0.5">N/A</span>')+'</td>'+
        '<td class="'+pnlC+'">$'+fmt(p.estimatedPnlUsd)+'</td>'+
        '<td class="'+roiC+'">'+(p.estimatedRoi*100).toFixed(1)+'%</td>'+
        '<td>'+holdDisplay+'</td>'+
        '<td>'+tags+'</td>'+
        '<td>'+tracked+'</td></tr>';
    }).join('');
  }catch(e){console.error(e)}
}

async function openScannerProfile(address){
  const modal=document.getElementById('wh-scan-profile-modal');
  const content=document.getElementById('wh-profile-content');
  modal.style.display='block';
  content.innerHTML='<div style="text-align:center;padding:40px;color:var(--muted)">Loading profile…</div>';
  try{
    const r=await fetch('/api/whales/scanner/profiles/'+address);
    if(!r.ok){content.innerHTML='<div style="color:var(--red)">Failed to load profile</div>';return}
    const p=await r.json();
    const pnlC=p.estimatedPnlUsd>=0?'var(--green)':'var(--red)';
    const roiC=p.estimatedRoi>=0?'var(--green)':'var(--red)';
    const streakC=p.currentStreak>0?'var(--green)':p.currentStreak<0?'var(--red)':'var(--muted)';
    const streakLabel=p.currentStreak>0?p.currentStreak+'W':p.currentStreak<0?Math.abs(p.currentStreak)+'L':'0';
    const holdDisplay=p.avgHoldTimeHrs>0?(p.avgHoldTimeHrs<1?(p.avgHoldTimeHrs*60).toFixed(0)+' min':p.avgHoldTimeHrs<24?p.avgHoldTimeHrs.toFixed(1)+' hrs':(p.avgHoldTimeHrs/24).toFixed(1)+' days'):'-';
    const medianDisplay=p.medianHoldTimeHrs>0?(p.medianHoldTimeHrs<1?(p.medianHoldTimeHrs*60).toFixed(0)+' min':p.medianHoldTimeHrs<24?p.medianHoldTimeHrs.toFixed(1)+' hrs':(p.medianHoldTimeHrs/24).toFixed(1)+' days'):'-';
    const tags=(p.suggestedTags||[]).map(t=>'<span style="font-size:11px;background:var(--surface2);padding:3px 8px;border-radius:4px;margin-right:4px">'+t+'</span>').join('');

    let html='<div style="margin-bottom:16px;display:flex;justify-content:space-between;align-items:flex-start">';
    html+='<div><h2 style="margin:0 0 4px 0;font-size:18px">🐋 Whale Profile</h2>';
    html+='<code style="font-size:13px;color:var(--muted)">'+p.address+'</code></div>';
    html+='<div style="text-align:right"><div style="font-size:32px;font-weight:700;color:'+(p.compositeScore>=65?'var(--green)':p.compositeScore>=40?'var(--yellow)':'var(--red)')+'">'+p.compositeScore+'</div><div style="font-size:11px;color:var(--muted)">Composite Score</div></div>';
    html+='</div>';
    html+='<div style="margin-bottom:12px">'+tags+'</div>';

    // Summary stats grid
    html+='<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;margin-bottom:20px">';
    const stats=[
      ['Total Volume','$'+fmt(p.totalVolumeUsd,0)],
      ['Total Trades',p.totalTrades],
      ['Closed Trades',p.closedTrades||0],
      ['Markets',p.distinctMarkets],
      ['Win Rate',(p.closedTrades||0)>0?(p.estimatedWinRate*100).toFixed(1)+'%':'N/A'],
      ['Est. PnL','<span style="color:'+pnlC+'">$'+fmt(p.estimatedPnlUsd)+'</span>'],
      ['ROI','<span style="color:'+roiC+'">'+(p.estimatedRoi*100).toFixed(2)+'%</span>'],
      ['Avg Hold Time',holdDisplay],
      ['Median Hold',medianDisplay],
      ['Largest Win','<span style="color:var(--green)">$'+fmt(p.largestWinUsd||0)+'</span>'],
      ['Largest Loss','<span style="color:var(--red)">$'+fmt(Math.abs(p.largestLossUsd||0))+'</span>'],
      ['Max Trade','$'+fmt(p.maxSingleTradeUsd,0)],
      ['Avg Trade','$'+fmt(p.avgTradeUsd)],
      ['Win Streak',p.longestWinStreak||0],
      ['Loss Streak',p.longestLossStreak||0],
      ['Current Streak','<span style="color:'+streakC+'">'+streakLabel+'</span>'],
      ['Trading Span',(p.tradingSpanDays||0).toFixed(1)+' days'],
      ['Activity Score',(p.activityScore||0).toFixed(0)],
    ];
    for(const [label,val] of stats){
      html+='<div style="background:var(--surface2);padding:10px;border-radius:8px;text-align:center"><div style="font-size:10px;color:var(--muted);margin-bottom:4px">'+label+'</div><div style="font-size:14px;font-weight:600">'+val+'</div></div>';
    }
    html+='</div>';

    // Timestamps
    html+='<div style="display:flex;gap:16px;margin-bottom:20px;font-size:12px;color:var(--muted)">';
    html+='<span>First trade: '+(p.firstTradeTs?new Date(p.firstTradeTs).toLocaleString():'-')+'</span>';
    html+='<span>Last trade: '+(p.lastTradeTs?new Date(p.lastTradeTs).toLocaleString():'-')+'</span>';
    html+='</div>';

    // Market breakdown
    const mkt=p.marketBreakdown||[];
    if(mkt.length>0){
      html+='<h3 style="margin:0 0 10px 0;font-size:15px">Market Breakdown ('+mkt.length+' markets)</h3>';
      html+='<div style="max-height:400px;overflow-y:auto"><table style="width:100%;border-collapse:collapse;font-size:12px">';
      html+='<thead><tr style="background:var(--surface2);position:sticky;top:0">';
      html+='<th style="padding:6px 8px;text-align:left">Market</th>';
      html+='<th style="padding:6px 8px;text-align:right">Volume</th>';
      html+='<th style="padding:6px 8px;text-align:center">Trades</th>';
      html+='<th style="padding:6px 8px;text-align:center">Side</th>';
      html+='<th style="padding:6px 8px;text-align:right">PnL</th>';
      html+='<th style="padding:6px 8px;text-align:center">Entry</th>';
      html+='<th style="padding:6px 8px;text-align:center">Exit</th>';
      html+='<th style="padding:6px 8px;text-align:center">Hold</th>';
      html+='<th style="padding:6px 8px;text-align:center">Open Size</th>';
      html+='<th style="padding:6px 8px;text-align:center">Status</th>';
      html+='</tr></thead><tbody>';
      for(const m of mkt){
        const mPnlC=(m.estimatedPnlUsd||0)>=0?'var(--green)':'var(--red)';
        const sideC=m.netSide==='BUY'?'var(--green)':m.netSide==='SELL'?'var(--red)':'var(--muted)';
        const statusC=m.positionStatus==='active'?'var(--blue)':'var(--muted)';
        const mHold=(m.avgHoldTimeHrs||0)<1?((m.avgHoldTimeHrs||0)*60).toFixed(0)+'m':(m.avgHoldTimeHrs||0)<24?(m.avgHoldTimeHrs||0).toFixed(1)+'h':((m.avgHoldTimeHrs||0)/24).toFixed(1)+'d';
        html+='<tr style="border-bottom:1px solid var(--border)">';
        html+='<td style="padding:6px 8px;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="'+(m.question||'')+'">'+((m.question||'').slice(0,45)+(m.question&&m.question.length>45?'…':''))+'</td>';
        html+='<td style="padding:6px 8px;text-align:right">$'+fmt(m.volumeUsd,0)+'</td>';
        html+='<td style="padding:6px 8px;text-align:center">'+m.trades+'</td>';
        html+='<td style="padding:6px 8px;text-align:center;color:'+sideC+'">'+m.netSide+'</td>';
        html+='<td style="padding:6px 8px;text-align:right;color:'+mPnlC+'">$'+fmt(m.estimatedPnlUsd||0)+'</td>';
        html+='<td style="padding:6px 8px;text-align:center">'+(m.avgEntryPrice||0).toFixed(3)+'</td>';
        html+='<td style="padding:6px 8px;text-align:center">'+(m.avgExitPrice||0).toFixed(3)+'</td>';
        html+='<td style="padding:6px 8px;text-align:center">'+mHold+'</td>';
        html+='<td style="padding:6px 8px;text-align:center">'+(m.openPositionSize||0).toFixed(1)+'</td>';
        html+='<td style="padding:6px 8px;text-align:center"><span style="color:'+statusC+';font-size:11px">'+((m.positionStatus||'').toUpperCase())+'</span></td>';
        html+='</tr>';
      }
      html+='</tbody></table></div>';
    }

    // Track button
    if(!p.alreadyTracked){
      html+='<div style="margin-top:20px;text-align:center"><button onclick="promoteScanned(\\\''+p.address+'\\\');document.getElementById(\\\'wh-scan-profile-modal\\\').style.display=\\\'none\\\'" style="background:var(--blue);color:#fff;border:none;padding:10px 28px;border-radius:8px;font-size:14px;cursor:pointer;font-weight:600">🐋 Track This Whale</button></div>';
    }else{
      html+='<div style="margin-top:20px;text-align:center;color:var(--green);font-size:14px">✓ Already Tracked</div>';
    }

    content.innerHTML=html;
  }catch(e){
    content.innerHTML='<div style="color:var(--red)">Error loading profile: '+e.message+'</div>';
  }
}

document.getElementById('wh-profile-close').addEventListener('click',()=>{
  document.getElementById('wh-scan-profile-modal').style.display='none';
});
document.getElementById('wh-scan-profile-modal').addEventListener('click',(e)=>{
  if(e.target.id==='wh-scan-profile-modal') e.target.style.display='none';
});

async function promoteScanned(address){
  try{
    const r=await fetch('/api/whales/scanner/promote/'+address,{method:'POST'});
    if(r.ok){loadScanner();loadWhales()}
  }catch(e){console.error(e)}
}

document.getElementById('wh-scan-start').addEventListener('click',async()=>{
  await fetch('/api/whales/scanner/start',{method:'POST'});
  setTimeout(loadScanner,500);
});
document.getElementById('wh-scan-stop').addEventListener('click',async()=>{
  await fetch('/api/whales/scanner/stop',{method:'POST'});
  setTimeout(loadScanner,500);
});
document.getElementById('wh-scan-trigger').addEventListener('click',async()=>{
  document.getElementById('wh-scan-st').innerHTML='<span style="color:var(--blue)">SCANNING…</span>';
  try{
    await fetch('/api/whales/scanner/scan',{method:'POST'});
    loadScanner();
  }catch(e){console.error(e);loadScanner()}
});

/* Top-level scanner controls (always visible at top of Whales tab) */
document.getElementById('wh-top-start').addEventListener('click',async()=>{
  document.getElementById('wh-top-scanner-st').innerHTML='<span style="color:var(--blue)">Starting…</span>';
  await fetch('/api/whales/scanner/start',{method:'POST'});
  setTimeout(loadScanner,500);
});
document.getElementById('wh-top-stop').addEventListener('click',async()=>{
  document.getElementById('wh-top-scanner-st').innerHTML='<span style="color:var(--yellow)">Stopping…</span>';
  await fetch('/api/whales/scanner/stop',{method:'POST'});
  setTimeout(loadScanner,500);
});
document.getElementById('wh-top-scan').addEventListener('click',async()=>{
  document.getElementById('wh-top-scanner-st').innerHTML='<span style="color:var(--blue)">SCANNING…</span>';
  try{
    await fetch('/api/whales/scanner/scan',{method:'POST'});
    loadScanner();
  }catch(e){console.error(e);loadScanner()}
});

/* ─── Cluster Signals ─── */
async function loadClusterSignals(){
  try{
    const r=await fetch('/api/whales/scanner/signals');
    if(!r.ok){document.getElementById('wh-cluster-body').innerHTML='<tr><td colspan="8" class="empty">Failed to load ('+r.status+')</td></tr>';return}
    const signals=await r.json();
    const arr=Array.isArray(signals)?signals:[];
    const high=arr.filter(s=>s.confidence>=0.7).length;
    const avgConf=arr.length>0?(arr.reduce((s,x)=>s+x.confidence,0)/arr.length):0;
    const uniqueMarkets=new Set(arr.map(s=>s.marketId)).size;
    document.getElementById('wh-cl-count').textContent=String(arr.length);
    document.getElementById('wh-cl-high').innerHTML='<span style="color:var(--green)">'+high+'</span>';
    document.getElementById('wh-cl-avg').textContent=(avgConf*100).toFixed(0)+'%';
    document.getElementById('wh-cl-markets').textContent=String(uniqueMarkets);
    const tbody=document.getElementById('wh-cluster-body');
    if(arr.length===0){tbody.innerHTML='<tr><td colspan="8" class="empty">No active cluster signals. Signals appear when multiple whales trade the same market.</td></tr>';return}
    tbody.innerHTML=arr.sort((a,b)=>b.confidence-a.confidence).map(s=>{
      const confCls=s.confidence>=0.7?'pnl-pos':s.confidence>=0.4?'pnl-zero':'pnl-neg';
      const mkt=s.marketId?(s.marketId.length>16?s.marketId.slice(0,8)+'…'+s.marketId.slice(-6):s.marketId):'?';
      const sideCls=s.side==='BUY'?'color:var(--green)':'color:var(--red)';
      const ttlMin=s.ttlMs?Math.round(s.ttlMs/60000):0;
      const created=s.createdAt?new Date(s.createdAt).toLocaleTimeString():'?';
      const whaleAddrs=(s.whaleAddresses||[]).map(a=>a.slice(0,6)+'…').join(', ')||String(s.whaleCount||0)+' whales';
      return '<tr>'+
        '<td style="font-size:11px"><code>'+mkt+'</code></td>'+
        '<td style="'+sideCls+';font-weight:600">'+(s.side||'?')+'</td>'+
        '<td style="font-size:11px" title="'+(s.whaleAddresses||[]).join(', ')+'">'+whaleAddrs+'</td>'+
        '<td>'+fmt(s.combinedSize||0,1)+'</td>'+
        '<td>$'+fmt(s.avgPrice||0,3)+'</td>'+
        '<td class="'+confCls+'">'+(s.confidence*100).toFixed(0)+'%</td>'+
        '<td style="font-size:11px">'+(ttlMin>0?ttlMin+'m':'expired')+'</td>'+
        '<td style="font-size:11px">'+created+'</td>'+
        '</tr>';
    }).join('');
  }catch(e){console.error('Cluster signals error',e);document.getElementById('wh-cluster-body').innerHTML='<tr><td colspan="8" class="empty">Error loading cluster signals</td></tr>'}
}

/* ─── Network Graph ─── */
async function loadNetworkGraph(){
  try{
    const r=await fetch('/api/whales/scanner/network');
    if(!r.ok){document.getElementById('wh-net-body').innerHTML='<tr><td colspan="5" class="empty">Failed to load ('+r.status+')</td></tr>';return}
    const edges=await r.json();
    const arr=Array.isArray(edges)?edges:[];
    const nodes=new Set();
    arr.forEach(e=>{nodes.add(e.whaleA);nodes.add(e.whaleB)});
    const strongest=arr.length>0?arr.reduce((best,e)=>e.weight>best.weight?e:best,arr[0]):null;
    const avgW=arr.length>0?(arr.reduce((s,e)=>s+e.weight,0)/arr.length):0;
    document.getElementById('wh-net-nodes').textContent=String(nodes.size);
    document.getElementById('wh-net-edges').textContent=String(arr.length);
    document.getElementById('wh-net-strongest').textContent=strongest?(strongest.whaleA.slice(0,6)+'↔'+strongest.whaleB.slice(0,6)+' ('+strongest.weight+')'):'-';
    document.getElementById('wh-net-avgw').textContent=avgW.toFixed(1);
    const tbody=document.getElementById('wh-net-body');
    if(arr.length===0){tbody.innerHTML='<tr><td colspan="5" class="empty">No network edges yet. Need at least 2 tracked whales trading shared markets.</td></tr>';return}
    tbody.innerHTML=arr.sort((a,b)=>b.weight-a.weight).slice(0,100).map(e=>{
      const wA=e.whaleA.slice(0,6)+'…'+e.whaleA.slice(-4);
      const wB=e.whaleB.slice(0,6)+'…'+e.whaleB.slice(-4);
      const wCls=e.weight>=5?'pnl-pos':e.weight>=2?'pnl-zero':'pnl-neg';
      const barW=Math.min(100,e.weight*10);
      return '<tr>'+
        '<td><code style="font-size:11px">'+wA+'</code></td>'+
        '<td><code style="font-size:11px">'+wB+'</code></td>'+
        '<td>'+(e.sharedMarkets||e.weight)+'</td>'+
        '<td class="'+wCls+'"><div style="display:flex;align-items:center;gap:6px"><div style="width:60px;height:6px;background:rgba(255,255,255,.06);border-radius:3px;overflow:hidden"><div style="width:'+barW+'%;height:100%;background:var(--accent);border-radius:3px"></div></div>'+e.weight+'</div></td>'+
        '<td>'+(e.correlation!=null?(e.correlation*100).toFixed(0)+'%':'-')+'</td>'+
        '</tr>';
    }).join('');
  }catch(e){console.error('Network graph error',e);document.getElementById('wh-net-body').innerHTML='<tr><td colspan="5" class="empty">Error loading network graph</td></tr>'}
}

/* ─── Copy-Trade Estimate (offline replay — not live fills) ─── */
async function loadCopySim(){
  try{
    const r=await fetch('/api/whales/scanner/copysim');
    if(!r.ok){document.getElementById('wh-cs-body').innerHTML='<tr><td colspan="9" class="empty">Failed to load ('+r.status+')</td></tr>';return}
    const results=await r.json();
    const arr=Array.isArray(results)?results:[];
    const profitable=arr.filter(x=>(x.simPnl||0)>0).length;
    const bestRoi=arr.length>0?Math.max(...arr.map(x=>x.roi||0)):0;
    const totalPnl=arr.reduce((s,x)=>s+(x.simPnl||0),0);
    document.getElementById('wh-cs-count').textContent=String(arr.length);
    document.getElementById('wh-cs-profit').innerHTML='<span style="color:var(--green)">'+profitable+'</span> / '+arr.length;
    document.getElementById('wh-cs-best').innerHTML='<span style="color:'+(bestRoi>=0?'var(--green)':'var(--red)'+'">'+(bestRoi*100).toFixed(1)+'%</span>');
    document.getElementById('wh-cs-total').innerHTML='<span class="'+(totalPnl>=0?'pnl-pos':'pnl-neg')+'">$'+fmt(totalPnl)+'</span>';
    const tbody=document.getElementById('wh-cs-body');
    if(arr.length===0){tbody.innerHTML='<tr><td colspan="9" class="empty">No copy-trade estimates yet. The estimate runs after whale scanning completes.</td></tr>';return}
    tbody.innerHTML=arr.sort((a,b)=>(b.roi||0)-(a.roi||0)).map(x=>{
      const addr=x.whaleAddress?(x.whaleAddress.slice(0,6)+'…'+x.whaleAddress.slice(-4)):'?';
      const pnlC=(x.simPnl||0)>=0?'pnl-pos':'pnl-neg';
      const roiC=(x.roi||0)>=0?'pnl-pos':'pnl-neg';
      const verdict=(x.roi||0)>0.05?'<span style="color:var(--green);font-weight:600">✓ COPY</span>':(x.roi||0)>0?'<span style="color:var(--yellow)">~ Maybe</span>':'<span style="color:var(--red)">✗ Skip</span>';
      return '<tr>'+
        '<td><code style="font-size:11px">'+addr+'</code></td>'+
        '<td>'+fmt(x.tradesCopied||0,0)+'</td>'+
        '<td class="'+pnlC+'">$'+fmt(x.simPnl||0)+'</td>'+
        '<td class="'+roiC+'">'+(x.roi!=null?(x.roi*100).toFixed(1)+'%':'-')+'</td>'+
        '<td>'+(x.winRate!=null?(x.winRate*100).toFixed(0)+'%':'-')+'</td>'+
        '<td>'+(x.avgSlippageBps!=null?fmt(x.avgSlippageBps,1)+' bps':'-')+'</td>'+
        '<td class="pnl-neg">'+(x.maxDrawdown!=null?'$'+fmt(Math.abs(x.maxDrawdown)):'-')+'</td>'+
        '<td>'+(x.sharpe!=null?fmt(x.sharpe,2):'-')+'</td>'+
        '<td>'+verdict+'</td>'+
        '</tr>';
    }).join('');
  }catch(e){console.error('CopySim error',e);document.getElementById('wh-cs-body').innerHTML='<tr><td colspan="9" class="empty">Error loading copy-trade estimates</td></tr>'}
}

/* ─── Regime State ─── */
async function loadRegime(){
  try{
    const r=await fetch('/api/whales/scanner/regime');
    if(!r.ok){document.getElementById('wh-rg-regime').textContent='Error';return}
    const st=await r.json();
    const regimeColors={BULL:'var(--green)',BEAR:'var(--red)',CHOPPY:'var(--yellow)',LOW_ACTIVITY:'var(--muted)'};
    const regimeIcons={BULL:'🐂',BEAR:'🐻',CHOPPY:'🌊',LOW_ACTIVITY:'💤'};
    const regime=st.regime||'UNKNOWN';
    document.getElementById('wh-rg-regime').innerHTML='<span style="color:'+(regimeColors[regime]||'var(--muted)')+'">'+((regimeIcons[regime]||'')+' '+regime)+'</span>';
    document.getElementById('wh-rg-confidence').textContent=st.confidence!=null?(st.confidence*100).toFixed(0)+'%':'-';
    document.getElementById('wh-rg-volatility').textContent=st.volatility!=null?(st.volatility*100).toFixed(1)+'%':'-';
    document.getElementById('wh-rg-avgchange').textContent=st.avgPriceChange!=null?(st.avgPriceChange>=0?'+':'')+fmt(st.avgPriceChange*100,1)+'%':'-';
    document.getElementById('wh-rg-active').textContent=st.activeMarkets!=null?String(st.activeMarkets):'-';
    document.getElementById('wh-rg-time').textContent=st.determinedAt?new Date(st.determinedAt).toLocaleString():'-';
    const adjEl=document.getElementById('wh-rg-adjustments');
    if(st.regime==='BULL'){
      adjEl.innerHTML='<div style="display:grid;gap:8px"><div style="padding:12px;background:var(--surface2);border-radius:8px;border-left:3px solid var(--green)"><strong>🐂 Bull Regime Active</strong><br><span style="color:var(--muted);font-size:12px">Score thresholds lowered to capture momentum-driven whales. Volume multiplier increased. Trend-following trades favored.</span></div></div>';
    }else if(st.regime==='BEAR'){
      adjEl.innerHTML='<div style="display:grid;gap:8px"><div style="padding:12px;background:var(--surface2);border-radius:8px;border-left:3px solid var(--red)"><strong>🐻 Bear Regime Active</strong><br><span style="color:var(--muted);font-size:12px">Score thresholds raised to filter out panic traders. Only high-conviction whales pass. Contrarian signals weighted higher.</span></div></div>';
    }else if(st.regime==='CHOPPY'){
      adjEl.innerHTML='<div style="display:grid;gap:8px"><div style="padding:12px;background:var(--surface2);border-radius:8px;border-left:3px solid var(--yellow)"><strong>🌊 Choppy Regime Active</strong><br><span style="color:var(--muted);font-size:12px">Neutral thresholds. Mean-reversion whales favored. Position sizing reduced to account for whipsaws.</span></div></div>';
    }else if(st.regime==='LOW_ACTIVITY'){
      adjEl.innerHTML='<div style="display:grid;gap:8px"><div style="padding:12px;background:var(--surface2);border-radius:8px;border-left:3px solid var(--muted)"><strong>💤 Low Activity</strong><br><span style="color:var(--muted);font-size:12px">Minimal whale activity detected. Scoring relaxed to capture any meaningful signals. Scanner frequency reduced to conserve rate limits.</span></div></div>';
    }else{
      adjEl.innerHTML='<p class="empty">Regime not yet determined. Run a scan first.</p>';
    }
  }catch(e){console.error('Regime error',e);document.getElementById('wh-rg-regime').textContent='Error'}
}

/* ─── API Pool ─── */
async function loadApiPool(){
  try{
    const r=await fetch('/api/whales/scanner/apipool');
    if(!r.ok){document.getElementById('wh-ap-body').innerHTML='<tr><td colspan="9" class="empty">Failed to load ('+r.status+')</td></tr>';return}
    const pool=await r.json();
    document.getElementById('wh-ap-strategy').textContent=pool.strategy||'-';
    const endpoints=pool.endpoints||[];
    document.getElementById('wh-ap-total').textContent=String(endpoints.length);
    const healthy=endpoints.filter(e=>e.healthy!==false).length;
    document.getElementById('wh-ap-healthy').innerHTML='<span style="color:'+(healthy===endpoints.length?'var(--green)':'var(--yellow)')+'">'+healthy+' / '+endpoints.length+'</span>';
    const totalReqs=endpoints.reduce((s,e)=>s+(e.requests||0),0);
    const totalFails=endpoints.reduce((s,e)=>s+(e.failures||0),0);
    document.getElementById('wh-ap-reqs').textContent=fmt(totalReqs,0);
    document.getElementById('wh-ap-fails').innerHTML=totalFails>0?'<span style="color:var(--red)">'+totalFails+'</span>':'<span style="color:var(--green)">0</span>';
    const rpm=healthy*(pool.rpmPerEndpoint||60);
    document.getElementById('wh-ap-rpm').textContent=String(rpm);
    const tbody=document.getElementById('wh-ap-body');
    if(endpoints.length===0){tbody.innerHTML='<tr><td colspan="9" class="empty">No endpoints configured</td></tr>';return}
    tbody.innerHTML=endpoints.map((ep,i)=>{
      const statusColor=ep.healthy!==false?'var(--green)':'var(--red)';
      const statusLabel=ep.healthy!==false?'● Healthy':'● Down';
      const failRate=(ep.requests||0)>0?((ep.failures||0)/(ep.requests||1)*100).toFixed(1)+'%':'0%';
      const failRateColor=((ep.failures||0)/(ep.requests||1))>0.1?'var(--red)':'var(--green)';
      const lastUsed=ep.lastUsed?new Date(ep.lastUsed).toLocaleTimeString():'-';
      return '<tr>'+
        '<td>'+(i+1)+'</td>'+
        '<td style="font-size:11px"><code>'+(ep.baseUrl||ep.url||'-')+'</code></td>'+
        '<td><span style="color:'+statusColor+';font-weight:600">'+statusLabel+'</span></td>'+
        '<td>'+fmt(ep.weight||1,1)+'</td>'+
        '<td>'+fmt(ep.requests||0,0)+'</td>'+
        '<td>'+(ep.failures||0)+'</td>'+
        '<td style="color:'+failRateColor+'">'+failRate+'</td>'+
        '<td>'+(ep.rateLimit||60)+' rpm</td>'+
        '<td style="font-size:11px">'+lastUsed+'</td>'+
        '</tr>';
    }).join('');
  }catch(e){console.error('ApiPool error',e);document.getElementById('wh-ap-body').innerHTML='<tr><td colspan="9" class="empty">Error loading API pool status</td></tr>'}
}

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   Console tab — real-time SSE log viewer
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
(function initConsole(){
  const conLog = document.getElementById('con-log');
  const conCount = document.getElementById('con-count');
  const conStatus = document.getElementById('con-status');
  const conStats = document.getElementById('con-stats');
  const conLevel = document.getElementById('con-level');
  const conCat = document.getElementById('con-cat');
  const conSearch = document.getElementById('con-search');
  const conAutoScroll = document.getElementById('con-autoscroll');
  const conPause = document.getElementById('con-pause');
  const conClear = document.getElementById('con-clear');

  const allEntries = [];
  let paused = false;
  let pendingRender = false;
  const MAX_DISPLAY = 2000;

  /* ── Colour maps ── */
  const levelColor = {
    DEBUG:'#6b7280', INFO:'#60a5fa', WARN:'#fbbf24',
    ERROR:'#ef4444', SUCCESS:'#34d399'
  };
  const catIcon = {
    SCAN:'🔍', SIGNAL:'📡', ORDER:'📋', FILL:'💰',
    POSITION:'📊', RISK:'🛡️', ENGINE:'⚙️', STRATEGY:'🧠',
    WALLET:'👛', SYSTEM:'🖥️', ERROR:'❌'
  };

  function formatTs(ts){
    const d=new Date(ts);
    return d.toLocaleTimeString('en-US',{hour12:false})+'.'+String(d.getMilliseconds()).padStart(3,'0');
  }

  function entryHtml(e){
    const lc=levelColor[e.level]||'#9ca3af';
    const icon=catIcon[e.category]||'📝';
    const dataStr=e.data?'<span class="con-data" title="'+escHtml(JSON.stringify(e.data,null,2))+'"> {…}</span>':'';
    return '<div class="con-line" data-level="'+e.level+'" data-cat="'+e.category+'" style="border-left:3px solid '+lc+';padding:3px 0 3px 10px;margin:1px 0">'
      +'<span style="color:#6b7280">'+formatTs(e.timestamp)+'</span> '
      +'<span style="color:'+lc+';font-weight:600;min-width:56px;display:inline-block">'+e.level+'</span> '
      +icon+' '
      +'<span style="color:#a78bfa;font-weight:500">['+e.category+']</span> '
      +'<span style="color:#e2e8f0">'+escHtml(e.message)+'</span>'
      +dataStr
      +'</div>';
  }

  function escHtml(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}

  function matchesFilter(e){
    const lv=conLevel.value;
    const ct=conCat.value;
    const q=conSearch.value.toLowerCase();
    if(lv && e.level!==lv) return false;
    if(ct && e.category!==ct) return false;
    if(q && !e.message.toLowerCase().includes(q) && !(e.category||'').toLowerCase().includes(q)) return false;
    return true;
  }

  function renderAll(){
    const filtered=allEntries.filter(matchesFilter);
    const slice=filtered.slice(-MAX_DISPLAY);
    conLog.innerHTML=slice.map(entryHtml).join('');
    conCount.textContent=filtered.length+' entries'+(filtered.length!==allEntries.length?' ('+allEntries.length+' total)':'');
    if(conAutoScroll.checked) conLog.scrollTop=conLog.scrollHeight;
    pendingRender=false;
  }

  function scheduleRender(){
    if(!pendingRender){pendingRender=true;requestAnimationFrame(renderAll)}
  }

  function appendEntry(e){
    allEntries.push(e);
    if(allEntries.length>5000) allEntries.splice(0,allEntries.length-4000);
    if(paused) return;
    if(!matchesFilter(e)) {
      conCount.textContent=allEntries.filter(matchesFilter).length+' entries ('+allEntries.length+' total)';
      return;
    }
    conLog.insertAdjacentHTML('beforeend',entryHtml(e));
    // Trim DOM
    while(conLog.children.length>MAX_DISPLAY) conLog.removeChild(conLog.firstChild);
    conCount.textContent=allEntries.filter(matchesFilter).length+' entries'+(allEntries.length>allEntries.filter(matchesFilter).length?' ('+allEntries.length+' total)':'');
    if(conAutoScroll.checked) conLog.scrollTop=conLog.scrollHeight;
  }

  /* ── SSE connection ── */
  let evtSrc;
  function connectSSE(){
    evtSrc=new EventSource('/api/console/stream');
    evtSrc.onmessage=function(ev){
      try{
        const entry=JSON.parse(ev.data);
        appendEntry(entry);
      }catch(err){console.error('Console SSE parse error',err)}
    };
    evtSrc.onopen=function(){
      conStatus.innerHTML='<span style="color:var(--green)">● Connected</span>';
    };
    evtSrc.onerror=function(){
      conStatus.innerHTML='<span style="color:var(--red)">● Disconnected</span>';
      setTimeout(()=>{evtSrc.close();connectSSE()},3000);
    };
  }
  connectSSE();

  /* ── Controls ── */
  conLevel.addEventListener('change',scheduleRender);
  conCat.addEventListener('change',scheduleRender);
  conSearch.addEventListener('input',scheduleRender);
  conClear.addEventListener('click',()=>{
    allEntries.length=0;
    conLog.innerHTML='';
    conCount.textContent='0 entries';
  });
  conPause.addEventListener('click',()=>{
    paused=!paused;
    conPause.textContent=paused?'▶ Resume':'⏸ Pause';
    if(!paused) scheduleRender();
  });

  /* ── Periodic stats ── */
  async function loadConStats(){
    try{
      const r=await fetch('/api/console/stats');
      const s=await r.json();
      const parts=[];
      parts.push('Total: '+s.total);
      if(s.byLevel){
        for(const[k,v]of Object.entries(s.byLevel)){
          parts.push('<span style="color:'+(levelColor[k]||'#9ca3af')+'">'+k+': '+v+'</span>');
        }
      }
      conStats.innerHTML=parts.join(' &middot; ');
    }catch(e){}
  }
  setInterval(loadConStats,5000);
  loadConStats();

  /* ── Data tooltip on hover ── */
  conLog.addEventListener('mouseover',function(ev){
    const t=ev.target.closest('.con-data');
    if(!t) return;
    t.style.cursor='pointer';
  });
  conLog.addEventListener('click',function(ev){
    const t=ev.target.closest('.con-data');
    if(!t) return;
    const title=t.getAttribute('title');
    if(!title) return;
    // Show data in a floating tooltip
    let tip=document.getElementById('con-tooltip');
    if(!tip){
      tip=document.createElement('div');
      tip.id='con-tooltip';
      tip.style.cssText='position:fixed;z-index:9999;background:#1c2330;border:1px solid var(--border);border-radius:8px;padding:12px 16px;font-size:11px;color:#e2e8f0;max-width:500px;max-height:300px;overflow:auto;white-space:pre-wrap;font-family:monospace;box-shadow:0 8px 32px rgba(0,0,0,.5)';
      document.body.appendChild(tip);
    }
    tip.textContent=title;
    tip.style.display='block';
    const rect=t.getBoundingClientRect();
    tip.style.top=(rect.bottom+4)+'px';
    tip.style.left=Math.min(rect.left,window.innerWidth-520)+'px';
    function hideOnClick(e2){
      if(!tip.contains(e2.target)){tip.style.display='none';document.removeEventListener('click',hideOnClick)}
    }
    setTimeout(()=>document.addEventListener('click',hideOnClick),50);
  });
})();

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   Console sub-tab switching
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
document.querySelectorAll('.con-sub-tab').forEach(btn=>{
  btn.addEventListener('click',()=>{
    document.querySelectorAll('.con-sub-tab').forEach(b=>b.classList.remove('active'));
    document.querySelectorAll('.con-sub-panel').forEach(p=>p.classList.remove('active'));
    btn.classList.add('active');
    const panelId='cpanel-'+btn.dataset.cpanel;
    const panel=document.getElementById(panelId);
    if(panel) panel.classList.add('active');
  });
});

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   Trade Log — live trade feed with total PnL
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
(function initTradeLog(){
  const tbody=document.getElementById('tl-tbody');
  const totalPnlEl=document.getElementById('tl-total-pnl');
  const totalCountEl=document.getElementById('tl-total-count');
  const winCountEl=document.getElementById('tl-win-count');
  const lossCountEl=document.getElementById('tl-loss-count');
  const volumeEl=document.getElementById('tl-volume');
  const showingEl=document.getElementById('tl-showing');
  const emptyEl=document.getElementById('tl-empty');
  const tableWrap=document.getElementById('tl-table-wrap');
  const lastUpdateEl=document.getElementById('tl-last-update');
  const sideFilter=document.getElementById('tl-side-filter');
  const walletFilter=document.getElementById('tl-wallet-filter');
  const searchInput=document.getElementById('tl-search');
  const autoScroll=document.getElementById('tl-autoscroll');

  let allTrades=[];
  let summary={totalTrades:0,totalRealizedPnl:0,winCount:0,lossCount:0,totalVolume:0};
  let knownWallets=new Set();
  const MAX_DISPLAY=1000;

  function tlFmt(v,d){return Number(v).toFixed(d===undefined?2:d)}
  function tlPnlCls(v){return v>0?'pnl-pos':v<0?'pnl-neg':'pnl-zero'}

  function matchesFilter(t){
    const sf=sideFilter.value;
    const wf=walletFilter.value;
    const q=searchInput.value.toLowerCase();
    if(sf && t.side!==sf) return false;
    if(wf && t.walletId!==wf) return false;
    if(q){
      const haystack=(t.marketId+' '+t.walletName+' '+t.walletId+' '+t.orderId+' '+t.strategy).toLowerCase();
      if(!haystack.includes(q)) return false;
    }
    return true;
  }

  function renderTradeRow(t,idx){
    const time=new Date(t.timestamp).toLocaleTimeString('en-US',{hour12:false,hour:'2-digit',minute:'2-digit',second:'2-digit'});
    const date=new Date(t.timestamp).toLocaleDateString('en-US',{month:'short',day:'numeric'});
    const sideCls=t.side==='BUY'?'side-buy':'side-sell';
    const sideBadge=t.side==='BUY'?'tl-badge tl-badge-buy':'tl-badge tl-badge-sell';
    return '<tr>'+
      '<td style="color:var(--muted)">'+idx+'</td>'+
      '<td><div style="font-size:12px">'+time+'</div><div style="font-size:10px;color:var(--muted)">'+date+'</div></td>'+
      '<td><span class="tl-wallet-tag" title="'+escHtml(t.walletId)+'">'+escHtml(t.walletName)+'</span></td>'+
      '<td><span class="tl-market-id" title="'+escHtml(t.marketId)+'">'+escHtml(t.marketId.length>24?t.marketId.slice(0,10)+'…'+t.marketId.slice(-10):t.marketId)+'</span></td>'+
      '<td><span class="'+sideBadge+'">'+t.side+'</span></td>'+
      '<td><span class="o-'+t.outcome+'">'+t.outcome+'</span></td>'+
      '<td>$'+tlFmt(t.price,4)+'</td>'+
      '<td>'+tlFmt(t.size,1)+'</td>'+
      '<td>$'+tlFmt(t.cost,2)+'</td>'+
      '<td class="pnl-cell '+tlPnlCls(t.realizedPnl)+'">'+(t.realizedPnl>=0?'+':'')+tlFmt(t.realizedPnl,4)+'</td>'+
      '<td class="pnl-cell '+tlPnlCls(t.cumulativePnl)+'">'+(t.cumulativePnl>=0?'+':'')+tlFmt(t.cumulativePnl,4)+'</td>'+
      '<td>$'+tlFmt(t.balanceAfter,2)+'</td>'+
      '</tr>';
  }

  function escHtml(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}

  function renderAll(){
    const filtered=allTrades.filter(matchesFilter);
    const display=filtered.slice(-MAX_DISPLAY).reverse();

    if(display.length===0){
      tbody.innerHTML='';
      tableWrap.style.display='none';
      emptyEl.style.display='block';
      showingEl.textContent='Showing 0 trades';
      return;
    }

    tableWrap.style.display='block';
    emptyEl.style.display='none';

    const rows=display.map((t,i)=>renderTradeRow(t,filtered.length-i)).join('');
    tbody.innerHTML=rows;
    showingEl.textContent='Showing '+display.length+(filtered.length>MAX_DISPLAY?' of '+filtered.length:'')+' trades';

    if(autoScroll.checked){
      tableWrap.scrollTop=0; // newest is at top
    }
  }

  function updateSummary(){
    totalPnlEl.textContent=(summary.totalRealizedPnl>=0?'+$':'−$')+Math.abs(summary.totalRealizedPnl).toFixed(2);
    totalPnlEl.className='tl-total-pnl '+tlPnlCls(summary.totalRealizedPnl);
    totalCountEl.textContent=summary.totalTrades;
    winCountEl.textContent=summary.winCount;
    lossCountEl.textContent=summary.lossCount;
    volumeEl.textContent='$'+Number(summary.totalVolume).toFixed(0);
  }

  function updateWalletFilter(){
    for(const t of allTrades){
      if(!knownWallets.has(t.walletId)){
        knownWallets.add(t.walletId);
        const opt=document.createElement('option');
        opt.value=t.walletId;
        opt.textContent=t.walletName||t.walletId;
        walletFilter.appendChild(opt);
      }
    }
  }

  async function fetchTrades(){
    try{
      const r=await fetch('/api/trades/all');
      if(!r.ok) return;
      const d=await r.json();
      allTrades=d.trades||[];
      summary=d.summary||{totalTrades:0,totalRealizedPnl:0,winCount:0,lossCount:0,totalVolume:0};
      updateWalletFilter();
      updateSummary();
      renderAll();
      lastUpdateEl.textContent='Updated '+new Date().toLocaleTimeString();
    }catch(e){
      console.error('Trade log fetch error',e);
    }
  }

  /* ── Controls ── */
  sideFilter.addEventListener('change',renderAll);
  walletFilter.addEventListener('change',renderAll);
  searchInput.addEventListener('input',renderAll);

  /* ── Polling ── */
  fetchTrades();
  setInterval(fetchTrades,2000);
})();

/* ─── Fetch dashboard data via REST (fallback + initial load) ─── */
async function fetchDashboardData(){
  try{
    const r = await fetch('/api/data');
    const d = await r.json();
    currentData = d;
    $('#hdr-ts').textContent = new Date(d.generatedAt).toLocaleString();
    renderSummary(d);
    renderSummaryLive(d);
    renderWallets(d.wallets);
    renderLiveWallets(d.wallets);
  }catch(e){console.error('fetchDashboardData error',e)}
}

/* ─── Real-time SSE stream ─── */
let sse = null;
let sseConnected = false;
function connectSSE(){
  if(sse) sse.close();
  sseConnected = false;
  try{
    sse = new EventSource('/api/stream');
    sse.addEventListener('dashboard', function(ev){
      try{
        sseConnected = true;
        const d = JSON.parse(ev.data);
        currentData = d;
        $('#hdr-ts').textContent = new Date(d.generatedAt).toLocaleString();
        renderSummary(d);
        renderSummaryLive(d);
        renderWallets(d.wallets);
        renderLiveWallets(d.wallets);
      }catch(e){console.error('SSE parse error',e)}
    });
    sse.onerror = function(){
      sseConnected = false;
      sse.close();
      setTimeout(connectSSE, 3000);
    };
  }catch(e){
    sseConnected = false;
    setTimeout(connectSSE, 3000);
  }
}

/* ─── Refresh for non-SSE data (wallet list, etc) ─── */
async function refresh(){
  try{
    const walletsR = await fetch('/api/wallets');
    walletList = await walletsR.json();
    renderWalletTable(walletList);
    populateAnalyticsDropdown();
    if(strategies.length) renderStrategies(strategies, walletList);
    /* If SSE is not connected, poll /api/data as fallback */
    if(!sseConnected) await fetchDashboardData();
  }catch(e){$('#hdr-ts').textContent='Error \u2014 retrying\u2026'}
}

/* ─── Boot ─── */
fetchDashboardData();
populateStrategyDropdown().then(()=>refresh());
connectSSE();
setInterval(refresh, 5000);
</script>
</body>
</html>`;
}

