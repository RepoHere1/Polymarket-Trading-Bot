/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   Whale Tracking — Service Orchestrator
   Initialises all whale sub-systems, manages lifecycle,
   exposes a unified API for the dashboard and CLI.
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

import { logger } from '../reporting/logs';
import { WhaleDB, type WhaleListAggregates } from './whale_db';
import { WhaleIngestion } from './whale_ingestion';
import { WhaleAnalytics } from './whale_analytics';
import { WhaleAlerts } from './whale_alerts';
import { WhaleCandidates } from './whale_candidates';
import { ShadowPortfolioManager } from './shadow_portfolio';
import { WhaleReconciliation } from './whale_reconciliation';
import { WhaleScanner } from './whale_scanner';
import { PolywhalerSeeder } from './polywhaler_seeder';
import type {
  WhaleTrackingConfig, Whale, WhaleTrade, WhalePosition,
  WhaleScoreBreakdown, TimingWindow, WhaleCandidate,
  Alert, Signal as WhaleSignal, Watchlist,
  ShadowPortfolio, WhaleMetricsDaily,
  WhaleListItem, WhaleDetailResponse, MarketWhaleActivity,
  ScannerState, ScannedWhaleProfile, WhaleCluster,
  ClusterSignal, WhaleNetworkGraph, CopySimResult, RegimeState,
} from './whale_types';
import type { ReconciliationReport } from './whale_reconciliation';

export class WhaleService {
  private db!: WhaleDB;
  private ingestion!: WhaleIngestion;
  private analytics!: WhaleAnalytics;
  private alerts!: WhaleAlerts;
  private candidates!: WhaleCandidates;
  private shadow!: ShadowPortfolioManager;
  private reconciliation!: WhaleReconciliation;
  private scanner!: WhaleScanner;
  private polywhalerSeeder: PolywhalerSeeder | null = null;
  private config: WhaleTrackingConfig;
  private clobApi: string;
  private gammaApi: string;
  private analyticsTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(config: WhaleTrackingConfig, clobApi: string, gammaApi: string) {
    this.config = config;
    this.clobApi = clobApi;
    this.gammaApi = gammaApi;
  }

  /* ━━━━━━━━━━━━━━ Lifecycle ━━━━━━━━━━━━━━ */

  start(): void {
    if (this.running) return;
    this.running = true;

    // Init DB
    this.db = new WhaleDB(this.config.dbPath);

    // Init sub-systems
    this.ingestion = new WhaleIngestion(this.db, this.config, this.clobApi, this.gammaApi);
    this.analytics = new WhaleAnalytics(this.db, this.config);
    this.alerts = new WhaleAlerts(this.db, this.config);
    this.candidates = new WhaleCandidates(this.db, this.config, this.clobApi);
    this.shadow = new ShadowPortfolioManager(this.db, this.config);
    this.reconciliation = new WhaleReconciliation(this.db, this.config, this.ingestion);
    this.scanner = new WhaleScanner(this.db, this.config, this.gammaApi, this.clobApi);

    // Start background services
    this.ingestion.start();
    this.candidates.start();
    this.reconciliation.start();

    // Auto-start scanner if configured
    if (this.config.scanner.enabled) {
      this.scanner.start();
    }

    // Seed tracked whales from polywhaler.com's public leaderboard API
    // (full 0x addresses + smart-money scores) — feeds the tracker→
    // copy_trade bridge so copy lanes follow REAL proven whales.
    if (this.config.polywhalerSeed?.enabled) {
      this.polywhalerSeeder = new PolywhalerSeeder(this.db, this.config.polywhalerSeed);
      this.polywhalerSeeder.start();
    }

    // Analytics refresh every 5 minutes
    this.analyticsTimer = setInterval(() => {
      void this.refreshAllAnalytics();
    }, 300_000);

    logger.info('WhaleService started — all sub-systems active');
  }

  stop(): void {
    this.running = false;
    this.ingestion?.stop();
    this.candidates?.stop();
    this.reconciliation?.stop();
    this.scanner?.stop();
    this.polywhalerSeeder?.stop();
    if (this.analyticsTimer) { clearInterval(this.analyticsTimer); this.analyticsTimer = null; }
    this.db?.close();
    logger.info('WhaleService stopped');
  }

  isRunning(): boolean { return this.running; }

  /* ━━━━━━━━━━━━━━ Whale management ━━━━━━━━━━━━━━ */

  addWhale(address: string, opts?: { displayName?: string; tags?: string[]; notes?: string }): Whale {
    const whale = this.db.addWhale(address, opts);
    // Trigger backfill
    void this.ingestion.backfillWhale(whale.id, whale.address);
    return whale;
  }

  getWhale(id: number): Whale | undefined {
    return this.db.getWhale(id);
  }

  getWhaleByAddress(address: string): Whale | undefined {
    return this.db.getWhaleByAddress(address);
  }

  listWhales(opts?: {
    starred?: boolean;
    trackingEnabled?: boolean;
    style?: string;
    tag?: string;
    limit?: number;
    offset?: number;
    orderBy?: string;
  }): { whales: WhaleListItem[]; total: number } {
    const result = this.db.listWhales(opts);
    /* Batched aggregates: ~4 GROUP BY queries per 200 whales replace the old
       9-per-whale point queries (450 sync calls / 1.7s+ per 50-row page on the
       production DB — a dashboard-wedge contributor, 2026-11-16). */
    const since30d = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const aggregates = this.db.getWhaleListAggregates(result.whales.map((w) => w.id), since30d);
    const enriched: WhaleListItem[] = result.whales.map((w) =>
      this.enrichWhaleListItem(w, aggregates.get(w.id)),
    );
    return { whales: enriched, total: result.total };
  }

  updateWhale(id: number, updates: Partial<Pick<Whale, 'displayName' | 'starred' | 'trackingEnabled' | 'tags' | 'notes' | 'copyMode'>>): void {
    this.db.updateWhale(id, updates);
  }

  deleteWhale(id: number): void {
    this.db.deleteWhale(id);
  }

  /* ━━━━━━━━━━━━━━ Whale detail ━━━━━━━━━━━━━━ */

  getWhaleDetail(id: number): WhaleDetailResponse | null {
    const whale = this.db.getWhale(id);
    if (!whale) return null;

    const scoreBreakdown = this.analytics.computeScore(id);
    const equityCurve = this.analytics.getEquityCurve(id);
    const recentTrades = this.db.getWhaleTrades(id, { limit: 50 });
    const openPositions = this.db.getPositions(id);
    const timingAnalysis = this.analytics.computeTimingAnalysis(id);

    // Category distribution from trades
    const categoryDistribution = this.computeCategoryDistribution(id);

    return {
      whale,
      scoreBreakdown,
      equityCurve,
      recentTrades,
      openPositions,
      categoryDistribution,
      timingAnalysis,
    };
  }

  /* ━━━━━━━━━━━━━━ Trades ━━━━━━━━━━━━━━ */

  getWhaleTrades(whaleId: number, opts?: { limit?: number; cursor?: string; marketId?: string }): WhaleTrade[] {
    return this.db.getWhaleTrades(whaleId, opts);
  }

  /* ━━━━━━━━━━━━━━ Positions ━━━━━━━━━━━━━━ */

  getWhalePositions(whaleId: number): WhalePosition[] {
    return this.db.getPositions(whaleId);
  }

  /* ━━━━━━━━━━━━━━ Score + analytics ━━━━━━━━━━━━━━ */

  getWhaleScore(whaleId: number): WhaleScoreBreakdown {
    return this.analytics.computeScore(whaleId);
  }

  getTimingAnalysis(whaleId: number): TimingWindow[] {
    return this.analytics.computeTimingAnalysis(whaleId);
  }

  getDailyMetrics(whaleId: number, fromDate?: string, toDate?: string): WhaleMetricsDaily[] {
    return this.db.getDailyMetrics(whaleId, { fromDate, toDate });
  }

  /* ━━━━━━━━━━━━━━ Alerts ━━━━━━━━━━━━━━ */

  getAlerts(opts?: { whaleId?: number; unreadOnly?: boolean; limit?: number; cursor?: string }): Alert[] {
    return this.db.listAlerts(opts);
  }

  markAlertRead(id: number): void {
    this.db.markAlertRead(id);
  }

  markAllAlertsRead(whaleId?: number): void {
    this.db.markAllAlertsRead(whaleId);
  }

  getUnreadAlertCount(): number {
    return this.db.getUnreadAlertCount();
  }

  /* ━━━━━━━━━━━━━━ Signals ━━━━━━━━━━━━━━ */

  getSignals(opts?: { limit?: number; cursor?: string }): WhaleSignal[] {
    return this.db.listSignals(opts);
  }

  /* ━━━━━━━━━━━━━━ Candidates ━━━━━━━━━━━━━━ */

  listCandidates(opts?: { limit?: number; offset?: number }): WhaleCandidate[] {
    return this.db.listCandidates(opts);
  }

  approveCandidate(address: string): Whale {
    this.db.approveCandidate(address);
    return this.addWhale(address, { notes: 'Promoted from candidate pool' });
  }

  muteCandidate(address: string, days?: number): void {
    this.db.muteCandidate(address, days);
  }

  /* ━━━━━━━━━━━━━━ Watchlists ━━━━━━━━━━━━━━ */

  createWatchlist(name: string): Watchlist {
    return this.db.createWatchlist(name);
  }

  listWatchlists(): Watchlist[] {
    return this.db.listWatchlists();
  }

  deleteWatchlist(id: number): void {
    this.db.deleteWatchlist(id);
  }

  addToWatchlist(watchlistId: number, whaleId: number): void {
    this.db.addToWatchlist(watchlistId, whaleId);
  }

  removeFromWatchlist(watchlistId: number, whaleId: number): void {
    this.db.removeFromWatchlist(watchlistId, whaleId);
  }

  getWatchlistItems(watchlistId: number): WhaleListItem[] {
    const whales = this.db.getWatchlistItems(watchlistId);
    return whales.map((w) => this.enrichWhaleListItem(w));
  }

  /* ━━━━━━━━━━━━━━ Shadow portfolios ━━━━━━━━━━━━━━ */

  getShadowPortfolio(whaleId: number): ShadowPortfolio | undefined {
    return this.db.getShadowPortfolio(whaleId);
  }

  /* ━━━━━━━━━━━━━━ Market whale activity ━━━━━━━━━━━━━━ */

  getMarketWhaleActivity(marketId: string): MarketWhaleActivity {
    const trades = this.db.getMarketTrades(marketId, { limit: 500 });

    // Net flow by outcome
    const flowMap = new Map<string, number>();
    for (const t of trades) {
      const current = flowMap.get(t.outcome) ?? 0;
      flowMap.set(t.outcome, current + (t.side === 'BUY' ? t.notionalUsd : -t.notionalUsd));
    }
    const whaleNetFlow = Array.from(flowMap.entries()).map(([outcome, netUsd]) => ({ outcome, netUsd }));

    // Biggest prints
    const biggestPrints = [...trades].sort((a, b) => b.notionalUsd - a.notionalUsd).slice(0, 10);

    // Concentration
    const whaleVol = new Map<number, { address: string; vol: number }>();
    const totalVol = trades.reduce((s, t) => s + t.notionalUsd, 0);
    for (const t of trades) {
      const current = whaleVol.get(t.whaleId) ?? { address: '', vol: 0 };
      current.vol += t.notionalUsd;
      whaleVol.set(t.whaleId, current);
    }
    // Enrich with addresses
    for (const [whaleId, data] of whaleVol) {
      const whale = this.db.getWhale(whaleId);
      if (whale) data.address = whale.address;
    }
    const concentration = Array.from(whaleVol.entries())
      .map(([whaleId, data]) => ({
        whaleId,
        address: data.address,
        pct: totalVol > 0 ? data.vol / totalVol : 0,
      }))
      .sort((a, b) => b.pct - a.pct)
      .slice(0, 10);

    // Recent entries / exits
    const recentEntries = trades.filter((t) => t.side === 'BUY').slice(0, 10);
    const recentExits = trades.filter((t) => t.side === 'SELL').slice(0, 10);

    return { marketId, whaleNetFlow, biggestPrints, concentration, recentEntries, recentExits };
  }

  /* ━━━━━━━━━━━━━━ Scanner ━━━━━━━━━━━━━━ */

  getScannerState(): ScannerState {
    return this.scanner.getState();
  }

  getScannerResults(): ScannedWhaleProfile[] {
    return this.scanner.getResults();
  }

  getScannerClusters(): WhaleCluster[] {
    return this.scanner.getClusters();
  }

  getScannerProfile(address: string): ScannedWhaleProfile | undefined {
    return this.scanner.getProfile(address);
  }

  startScanner(): void {
    this.scanner.start();
  }

  stopScanner(): void {
    this.scanner.stop();
  }

  toggleScanner(): boolean {
    return this.scanner.toggle();
  }

  async triggerScan(): Promise<ScannedWhaleProfile[]> {
    return this.scanner.triggerScan();
  }

  promoteScannedWhale(address: string): Whale {
    return this.addWhale(address, {
      tags: ['scanner_discovered'],
      notes: 'Promoted from scanner results',
    });
  }

  /* ━━━━━━━━━━━━━━ Scanner — Advanced Features ━━━━━━━━━━━━━━ */

  getClusterSignals(): ClusterSignal[] {
    return this.scanner.getClusterSignals();
  }

  getNetworkGraph(): WhaleNetworkGraph | null {
    return this.scanner.getNetworkGraph();
  }

  getCopySimResults(): CopySimResult[] {
    return this.scanner.getCopySimResults();
  }

  getCopySimResult(address: string): CopySimResult | undefined {
    return this.scanner.getCopySimResult(address);
  }

  getRegimeState(): RegimeState | null {
    return this.scanner.getRegimeState();
  }

  getApiPoolStatus(): ReturnType<typeof this.scanner.getApiPoolStatus> {
    return this.scanner.getApiPoolStatus();
  }

  getWalletBalance(address: string): number | undefined {
    return this.scanner.getWalletBalance(address);
  }

  /* ━━━━━━━━━━━━━━ Reconciliation ━━━━━━━━━━━━━━ */

  async runReconciliation(): Promise<ReconciliationReport[]> {
    return this.reconciliation.reconcileCycle();
  }

  /* ━━━━━━━━━━━━━━ Comparison ━━━━━━━━━━━━━━ */

  compareWhales(ids: number[]): Array<{
    whale: Whale;
    score: WhaleScoreBreakdown;
    stats: {
      totalVolume: number;
      tradeCount: number;
      winRate: number;
      settledPnl: number;
      distinctMarkets: number;
    };
  }> {
    return ids.map((id) => {
      const whale = this.db.getWhale(id);
      if (!whale) return null;
      const score = this.analytics.computeScore(id);
      return {
        whale,
        score,
        stats: {
          totalVolume: this.db.getWhaleVolume(id),
          tradeCount: this.db.getWhaleTradeCount(id),
          winRate: this.db.getWinRate(id),
          settledPnl: this.db.getSettledPnl(id),
          distinctMarkets: this.db.getWhaleDistinctMarkets(id),
        },
      };
    }).filter(Boolean) as Array<{
      whale: Whale;
      score: WhaleScoreBreakdown;
      stats: {
        totalVolume: number;
        tradeCount: number;
        winRate: number;
        settledPnl: number;
        distinctMarkets: number;
      };
    }>;
  }

  /* ━━━━━━━━━━━━━━ Summary for dashboard ━━━━━━━━━━━━━━ */

  getSummary(): {
    totalWhales: number;
    trackedWhales: number;
    unreadAlerts: number;
    candidateCount: number;
    totalTradesIngested: number;
    serviceRunning: boolean;
    scannerEnabled: boolean;
    scannerStatus: string;
  } {
    const { total: totalWhales } = this.db.listWhales({ limit: 0 });
    const { total: trackedWhales } = this.db.listWhales({ trackingEnabled: true, limit: 0 });
    const unreadAlerts = this.db.getUnreadAlertCount();
    const candidates = this.db.listCandidates({ limit: 0 });
    const scannerState = this.scanner?.getState();
    return {
      totalWhales,
      trackedWhales,
      unreadAlerts,
      candidateCount: candidates.length,
      totalTradesIngested: 0, // Could be tracked with a counter
      serviceRunning: this.running,
      scannerEnabled: scannerState?.enabled ?? false,
      scannerStatus: scannerState?.status ?? 'idle',
    };
  }

  /* ━━━━━━━━━━━━━━ Internal helpers ━━━━━━━━━━━━━━ */

  private analyticsRefreshRunning = false;
  /* Max wall-clock work per 5-min analytics tick (ms). One heavy whale's
     computeAllMetrics is a SYNCHRONOUS block (measured 1.4–4.4s per whale on
     the 2026-11-16 incident box, worse under write contention); without a
     budget, dozens of changed whales froze the dashboard for minutes and the
     supervisor killed the bot in an endless wedge/restart cycle. Whales past
     the budget defer to the next tick — their watermark is NOT advanced, so
     they are guaranteed to be recomputed later. */
  private analyticsTickBudgetMs = 15_000;
  /* whaleId → trade count at last compute. null until the first tick took a
     baseline (metrics computed by a previous process run stay valid — a
     recompute with unchanged trades is wasted multi-second SQL+CPU). */
  private analyticsWatermark: Map<number, number> | null = null;

  /* STARVATION FIX (2026-11-15, "server turning off" root cause; hardened
     2026-11-16 after the whale corpus grew 172 → 1,122 and the old mitigations
     were outrun): the analytics loop MUST yield the event loop on EVERY
     iteration (including baseline/skip paths), never exceed the per-tick
     budget, skip whales whose trades have not changed (watermark), and never
     overlap runs. */
  private async refreshAllAnalytics(): Promise<void> {
    if (!this.running) return;
    if (this.analyticsRefreshRunning) {
      logger.warn('Analytics refresh still running — skipping this 5-min tick');
      return;
    }
    this.analyticsRefreshRunning = true;
    const baseline = this.analyticsWatermark === null;
    const startedAt = Date.now();
    let computed = 0;
    let deferred = 0;
    try {
      const { whales } = this.db.listWhales({ trackingEnabled: true, limit: 1000 });
      const watermark = baseline ? new Map<number, number>() : new Map(this.analyticsWatermark);
      for (const whale of whales) {
        if (!this.running) break;
        /* Yield FIRST, every iteration — baseline snapshotting and unchanged-
           whale skipping are also synchronous DB reads across 1,000+ whales
           and must not run back-to-back either. */
        await new Promise<void>((resolve) => setImmediate(resolve));
        const count = this.db.getWhaleTradeCount(whale.id);
        if (baseline) {
          // First tick after boot: snapshot only — metrics computed by the
          // previous process run are still valid for unchanged trades.
          watermark.set(whale.id, count);
          continue;
        }
        if (this.analyticsWatermark?.get(whale.id) === count) {
          watermark.set(whale.id, count); // trades unchanged — metrics cannot change
          continue;
        }
        if (Date.now() - startedAt > this.analyticsTickBudgetMs) {
          deferred++; // over budget: leave the OLD watermark so a later tick recomputes
          continue;
        }
        this.analytics.computeAllMetrics(whale.id);
        watermark.set(whale.id, count);
        computed++;
      }
      this.analyticsWatermark = watermark;
      if (baseline) {
        logger.info(
          { whales: whales.length },
          'Analytics baseline snapshotted (metrics from previous runs stay valid; only changed whales recompute)',
        );
      } else {
        logger.debug({ computed, deferred, ms: Date.now() - startedAt }, 'Analytics refresh complete');
      }
    } catch (err) {
      logger.error({ err }, 'Analytics refresh error');
    } finally {
      this.analyticsRefreshRunning = false;
    }
  }

  private enrichWhaleListItem(w: Whale, agg?: WhaleListAggregates): WhaleListItem {
    /* All numbers come from the batched GROUP BY aggregates (identical to the
       per-whale getters — pinned by tests/whale_list_aggregates.test.ts).
       A whale with no rows anywhere aggregates to all-zero defaults, matching
       the old getters' behaviour for empty whales. */
    const tradeCount = agg?.tradeCount ?? 0;
    const winRate = agg?.winRate ?? 0;
    const metricsAvg = {
      avgHold: agg?.avgHoldMinutes ?? 0,
      avgSlippage: agg?.avgSlippageBps ?? 0,
      consistency: agg?.consistencyScore ?? 0,
    };
    const whaleScore = agg?.whaleScore ?? 0;

    return {
      ...w,
      marketsTraded30d: agg?.markets30d ?? 0,
      marketsTraded_lifetime: agg?.marketsLifetime ?? 0,
      totalVolume30d: agg?.volume30d ?? 0,
      totalVolume_lifetime: agg?.volumeLifetime ?? 0,
      realizedPnl30d: agg?.settledPnl30d ?? 0,
      realizedPnl_lifetime: agg?.settledPnl ?? 0,
      unrealizedPnl: 0, // Requires mark-to-market
      winRate,
      avgHoldMinutes: metricsAvg.avgHold,
      avgSlippageBps: metricsAvg.avgSlippage,
      consistencyScore: metricsAvg.consistency,
      whaleScore,
      scoreProvisional: tradeCount < this.config.provisionalMinTrades,
    };
  }

  private computeCategoryDistribution(whaleId: number): { category: string; count: number; volumeUsd: number }[] {
    const trades = this.db.getWhaleTrades(whaleId, { limit: 10000 });
    const byMarket = new Map<string, { count: number; volumeUsd: number }>();

    for (const t of trades) {
      const existing = byMarket.get(t.marketId) ?? { count: 0, volumeUsd: 0 };
      existing.count++;
      existing.volumeUsd += t.notionalUsd;
      byMarket.set(t.marketId, existing);
    }

    // Use marketId as category (in production, would map via metadata)
    return Array.from(byMarket.entries())
      .map(([category, data]) => ({
        category: this.ingestion.getMarketMeta(category)?.slug ?? category.slice(0, 12),
        count: data.count,
        volumeUsd: data.volumeUsd,
      }))
      .sort((a, b) => b.volumeUsd - a.volumeUsd)
      .slice(0, 20);
  }
}
