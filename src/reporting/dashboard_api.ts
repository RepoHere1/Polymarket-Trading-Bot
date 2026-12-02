import { WalletState, TradeRecord } from '../types';

export interface PerformanceSnapshot {
  walletId: string;
  realizedPnl: number;
  unrealizedPnl: number;
  totalPnl: number;
  winRate: number;
  winCount: number;
  lossCount: number;
  avgWin: number;
  avgLoss: number;
  profitFactor: number;
  sharpeLike: number;
  totalTrades: number;
  /** Closed outcomes (SELL trades). Win/loss metrics are meaningless below 1. */
  closedTrades: number;
}

export interface WalletDashboardEntry {
  walletId: string;
  displayName: string;
  mode: 'LIVE' | 'PAPER' | 'LIVE_LANE';
  strategy: string;
  capitalAllocated: number;
  availableBalance: number;
  /** LIVE only: exchange-reported USD buying power (undefined = never synced). */
  exchangeUsd?: number;
  /** LIVE only: true once the exchange answered at least one balance request. */
  exchangeSynced?: boolean;
  /** LIVE only: last exchange sync error (cleared on success). */
  exchangeError?: string;
  realizedPnl: number;
  unrealizedPnl: number;
  totalPnl: number;
  paused: boolean;
  openPositions: Array<{
    marketId: string;
    outcome: 'YES' | 'NO';
    size: number;
    avgPrice: number;
    realizedPnl: number;
    unrealizedPnl: number;
  }>;
  riskLimits: {
    maxPositionSize: number;
    maxExposurePerMarket: number;
    maxDailyLoss: number;
    maxOpenTrades: number;
    maxDrawdown: number;
  };
  performance: PerformanceSnapshot;
}

export interface DashboardPayload {
  generatedAt: string;
  totalCapital: number;
  totalPnl: number;
  totalRealizedPnl: number;
  totalUnrealizedPnl: number;
  /** Real money: exchange-reported USD across synced LIVE wallets. null when a
      LIVE wallet exists but none has ever synced — real money is never guessed. */
  liveCapital: number | null;
  /** Real money, one level up: exchange-reported USD across EVERY synced LIVE
      ACCOUNT wallet, whether or not it hosts copy lanes (liveCapital above is the
      LIVE THINGS tab figure and excludes copy lanes, so it can read $0 while the
      account holds cents). LIVE_LANE never contributes: a lane reports the SAME
      account balance, so summing lanes would multiply the account by the number
      of lanes. null = no LIVE account, or none has answered the exchange yet. */
  liveAccountUsd: number | null;
  /** Simulated capital (PAPER wallets only). Not money. */
  paperCapital: number;
  /** PnL from LIVE / LIVE_LANE wallets only (real fills on the exchange). */
  liveRealizedPnl: number;
  liveUnrealizedPnl: number;
  /** PnL from PAPER wallets only (simulation). */
  paperRealizedPnl: number;
  paperUnrealizedPnl: number;
  /** Wallets whose strategy runner is attached AND not paused (the "X of Y" in the header). */
  activeWallets: number;
  /** All wallets known to the manager (running, paused, or runner-less). */
  totalWallets: number;
  /** Paper-only tallies (Dashboard tab): PAPER wallets EXCLUDING copy_trade
      lanes — copy lanes are managed (and their money shown) on the Copy
      Trading tab. */
  paperActiveWallets: number;
  paperTotalWallets: number;
  /** Real-only tallies (LIVE THINGS tab): running/all LIVE + LIVE_LANE wallets
      that are NOT copy lanes — every copy_trade wallet (LIVE account, LIVE
      lane, or paper) lives on the Copy Trading tab exclusively, never
      duplicated here (owner decision 2026-11-14). */
  liveActiveWallets: number;
  liveTotalWallets: number;
  wallets: WalletDashboardEntry[];
}

export function computePerformance(
  wallet: WalletState,
  trades: TradeRecord[],
  unrealizedPnl: number,
): PerformanceSnapshot {
  /* Outcome metrics come from SELL trades only. A BUY's realized PnL is just
     its fee (always ≤ 0) — counting buys as "losses" made holding wallets
     report 0W/30L while actually being up. Open positions are not outcomes. */
  const sells = trades.filter((t) => t.side === 'SELL');
  const wins = sells.filter((t) => t.realizedPnl > 0);
  const losses = sells.filter((t) => t.realizedPnl < 0);
  const closedTrades = sells.length;
  const winRate = closedTrades > 0 ? wins.length / closedTrades : 0;

  const totalWinPnl = wins.reduce((s, t) => s + t.realizedPnl, 0);
  const totalLossPnl = losses.reduce((s, t) => s + t.realizedPnl, 0);
  const avgWin = wins.length > 0 ? totalWinPnl / wins.length : 0;
  const avgLoss = losses.length > 0 ? totalLossPnl / losses.length : 0;
  const profitFactor =
    losses.length > 0 && totalLossPnl !== 0
      ? Math.abs(totalWinPnl / totalLossPnl)
      : wins.length > 0
        ? Infinity
        : 0;

  // Sharpe-like ratio: PnL / capital
  const totalPnl = wallet.realizedPnl + unrealizedPnl;
  const sharpeLike = Number(
    (totalPnl / Math.max(1, wallet.capitalAllocated)).toFixed(4),
  );

  return {
    walletId: wallet.walletId,
    realizedPnl: wallet.realizedPnl,
    unrealizedPnl,
    totalPnl,
    winRate: Number(winRate.toFixed(4)),
    winCount: wins.length,
    lossCount: losses.length,
    avgWin: Number(avgWin.toFixed(4)),
    avgLoss: Number(avgLoss.toFixed(4)),
    profitFactor: profitFactor === Infinity ? 999 : Number(profitFactor.toFixed(4)),
    sharpeLike,
    totalTrades: trades.length,
    closedTrades,
  };
}

export function buildDashboardPayload(
  wallets: WalletState[],
  tradesByWallet: Map<string, TradeRecord[]>,
  marketPrices?: Map<string, number>,
  pausedWallets?: Set<string>,
  displayNames?: Map<string, string>,
  /** Wallets whose runner is attached and NOT paused — omitted → every wallet counts. */
  runningWalletIds?: Set<string>,
): DashboardPayload {
  /* marketPrices maps marketId → YES mid. A NO share's price is 1 − yesMid
     (binary complement). Pricing NO shares with the YES mid inverted PnL. */
  const priceOf = (marketId: string, outcome: 'YES' | 'NO'): number | undefined => {
    const yesMid = marketPrices?.get(marketId);
    if (yesMid === undefined) return undefined;
    return outcome === 'YES' ? yesMid : 1 - yesMid;
  };

  const entries: WalletDashboardEntry[] = wallets.map((w) => {
    const trades = tradesByWallet.get(w.walletId) ?? [];

    // Compute unrealized PnL for each open position (skip zero-size)
    let walletUnrealizedPnl = 0;
    const positions = w.openPositions.filter((p) => p.size > 0).map((p) => {
      // Use the live outcome price if available, otherwise avgPrice (no unrealized PnL)
      const currentPrice = priceOf(p.marketId, p.outcome) ?? p.avgPrice;
      const unrealizedPnl =
        p.size > 0 && p.avgPrice > 0
          ? (currentPrice - p.avgPrice) * p.size
          : 0;
      walletUnrealizedPnl += unrealizedPnl;
      return {
        marketId: p.marketId,
        outcome: p.outcome,
        size: Number(p.size.toFixed(4)),
        avgPrice: Number(p.avgPrice.toFixed(4)),
        realizedPnl: Number(p.realizedPnl.toFixed(4)),
        unrealizedPnl: Number(unrealizedPnl.toFixed(4)),
      };
    });

    return {
      walletId: w.walletId,
      displayName: displayNames?.get(w.walletId) ?? w.walletId,
      mode: w.mode,
      strategy: w.assignedStrategy,
      capitalAllocated: w.capitalAllocated,
      availableBalance: Number(w.availableBalance.toFixed(4)),
      exchangeUsd: w.exchangeUsd,
      exchangeSynced: w.exchangeSynced,
      exchangeError: w.exchangeError,
      realizedPnl: Number(w.realizedPnl.toFixed(4)),
      unrealizedPnl: Number(walletUnrealizedPnl.toFixed(4)),
      totalPnl: Number((w.realizedPnl + walletUnrealizedPnl).toFixed(4)),
      paused: pausedWallets?.has(w.walletId) ?? false,
      openPositions: positions,
      riskLimits: w.riskLimits,
      performance: computePerformance(w, trades, walletUnrealizedPnl),
    };
  });

  const totalRealizedPnl = entries.reduce((s, e) => s + e.realizedPnl, 0);
  const totalUnrealizedPnl = entries.reduce((s, e) => s + e.unrealizedPnl, 0);

  /* LIVE capital is exchange truth (availableBalance, refreshed from the
     exchange), not the configured number. LIVE_LANE keeps its budget — a lane
     can never spend past it even if the shared account holds more. */
  const totalCapital = entries.reduce(
    (s, e) => s + (e.mode === 'LIVE' ? e.availableBalance : e.capitalAllocated),
    0,
  );

  /* ── Real vs simulated split (the header must never blend them) ──
     Real money is ONLY what the exchange answered with (synced LIVE
     wallets' exchangeUsd). An unsynced LIVE wallet contributes nothing —
     its config capital is a label, never money. Paper capital and paper
     PnL are simulation, shown separately. */
  const isRealMode = (e: WalletDashboardEntry) => e.mode === 'LIVE' || e.mode === 'LIVE_LANE';
  const liveEntries = entries.filter(isRealMode);
  const paperEntries = entries.filter((e) => !isRealMode(e));
  /* LIVE THINGS tallies (owner decision 2026-11-14): every copy_trade wallet —
     LIVE account or LIVE lane — lives on the Copy Trading tab ONLY, so it is
     never duplicated here. LIVE THINGS shows real money NOT managed by copy
     trading; the Copy Trading tab (live-first sort) owns the copy view.
     Fleet-wide totals below still count every wallet. */
  const liveTabEntries = liveEntries.filter((e) => e.strategy !== 'copy_trade');
  const syncedLiveTab = liveTabEntries.filter((e) => e.mode === 'LIVE' && e.exchangeSynced);
  /* "Real Capital (LIVE exchange)" is ACCOUNT-level exchange truth: when this
     tab holds no LIVE ACCOUNT wallet at all (only lanes, or nothing), an
     honest $0 is shown — "syncing…" is reserved for an existing LIVE account
     wallet whose exchange answer is still pending (never a fake forever-sync). */
  const liveAccountTabEntries = liveTabEntries.filter((e) => e.mode === 'LIVE');
  const liveCapital: number | null =
    liveAccountTabEntries.length === 0
      ? 0 // no non-copy LIVE account wallet on this tab → $0, never fake "syncing…"
      : syncedLiveTab.length > 0
        ? Number(
            syncedLiveTab.reduce((s, e) => s + (e.exchangeUsd ?? e.availableBalance), 0).toFixed(4),
          )
        : null; // LIVE exists, exchange never answered → unknown, never faked
  /* Dashboard-tab paper tallies exclude copy_trade lanes (they live on the
     Copy Trading tab, which sorts them live-first then paper). */
  const paperTabEntries = paperEntries.filter((e) => e.strategy !== 'copy_trade');
  const paperCapital = Number(paperTabEntries.reduce((s, e) => s + e.capitalAllocated, 0).toFixed(4));
  const liveRealizedPnl = Number(liveTabEntries.reduce((s, e) => s + e.realizedPnl, 0).toFixed(4));
  const liveUnrealizedPnl = Number(liveTabEntries.reduce((s, e) => s + e.unrealizedPnl, 0).toFixed(4));
  const paperRealizedPnl = Number(paperTabEntries.reduce((s, e) => s + e.realizedPnl, 0).toFixed(4));
  const paperUnrealizedPnl = Number(
    paperTabEntries.reduce((s, e) => s + e.unrealizedPnl, 0).toFixed(4),
  );

  /* Real money ACROSS THE ACCOUNTS, for callers that must not blend or double
     count: LIVE account wallets are distinct accounts, each reporting its own
     balance; a LIVE_LANE is a slice of one account and reports that same balance,
     so it is excluded here by construction. */
  const accountEntries = entries.filter((e) => e.mode === 'LIVE');
  const syncedAccounts = accountEntries.filter((e) => e.exchangeSynced);
  const liveAccountUsd: number | null =
    accountEntries.length === 0
      ? null
      : syncedAccounts.length > 0
        ? Number(syncedAccounts.reduce((s, e) => s + (e.exchangeUsd ?? 0), 0).toFixed(4))
        : null;

  return {
    generatedAt: new Date().toISOString(),
    totalCapital,
    liveCapital,
    liveAccountUsd,
    paperCapital,
    liveRealizedPnl,
    liveUnrealizedPnl,
    paperRealizedPnl,
    paperUnrealizedPnl,
    paperActiveWallets: runningWalletIds
      ? paperTabEntries.filter((e) => runningWalletIds.has(e.walletId)).length
      : paperTabEntries.length,
    paperTotalWallets: paperTabEntries.length,
    liveActiveWallets: runningWalletIds
      ? liveTabEntries.filter((e) => runningWalletIds.has(e.walletId)).length
      : liveTabEntries.length,
    liveTotalWallets: liveTabEntries.length,
    totalPnl: Number((totalRealizedPnl + totalUnrealizedPnl).toFixed(4)),
    totalRealizedPnl: Number(totalRealizedPnl.toFixed(4)),
    totalUnrealizedPnl: Number(totalUnrealizedPnl.toFixed(4)),
    activeWallets: runningWalletIds
      ? entries.filter((e) => runningWalletIds.has(e.walletId)).length
      : entries.length,
    totalWallets: entries.length,
    wallets: entries,
  };
}
