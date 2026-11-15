import { EventEmitter } from 'events';
import { MarketData } from '../types';
import { MarketFetcher } from './market_fetcher';
import { logger } from '../reporting/logs';
import { consoleLog } from '../reporting/console_log';

/**
 * Polls the Polymarket Gamma API at a configurable interval and emits
 * real MarketData updates for every tracked market.
 */
export class OrderbookStream extends EventEmitter {
  private timer?: NodeJS.Timeout;
  private readonly fetcher: MarketFetcher;
  private readonly pollMs: number;
  /** Cache of latest data keyed by marketId so strategies see history */
  private readonly cache = new Map<string, MarketData>();
  private pollCount = 0;
  private isPolling = false;
  /** Gamma base URL for on-demand single-market lookups (ensureMarket). */
  private readonly gammaApi?: string;
  /** On-demand gamma lookups in flight, keyed by marketId (dedupe). */
  private readonly ensureInFlight = new Map<string, Promise<MarketData | undefined>>();
  /** Negative cache: marketIds gamma could not resolve, with expiry ts. */
  private readonly ensureNegative = new Map<string, number>();
  /** A backfilled row older than this is refreshed on next use. */
  private static readonly ENSURE_REFRESH_MS = 60_000;
  /** How long an unresolvable marketId stays negative-cached. */
  private static readonly ENSURE_NEGATIVE_MS = 5 * 60_000;

  constructor(gammaApi?: string, pollMs = 15_000) {
    super();
    this.fetcher = new MarketFetcher(gammaApi);
    this.gammaApi = gammaApi;
    this.pollMs = pollMs;
  }

  /** Start polling. First poll fires immediately. */
  start(): void {
    if (this.timer) return;
    // Fire immediately, then at interval
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.pollMs);
    logger.info({ pollMs: this.pollMs }, 'OrderbookStream started (live Gamma polling)');
    consoleLog.success('SCAN', `OrderbookStream started — polling Gamma every ${this.pollMs / 1000}s`);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
      logger.info('OrderbookStream stopped');
      consoleLog.warn('SCAN', 'OrderbookStream stopped');
    }
  }

  getMarket(marketId: string): MarketData | undefined {
    return this.cache.get(marketId);
  }

  getAllMarkets(): MarketData[] {
    return [...this.cache.values()];
  }

  /** On-demand market metadata backfill by condition id.
   *
   * Whale-copy markets may never be part of the broadcast snapshot — before
   * this existed, the engine's depth gate dropped EVERY copy order with
   * "market not in live cache" (the entire copy fleet sat idle while whales
   * traded). This fetches the REAL gamma row once, caches it for
   * getMarket() (so paper fills and exits work too), and negative-caches
   * ids gamma cannot resolve. Fills still come from the live CLOB book per
   * order — this is metadata only, never fabricated data. */
  async ensureMarket(marketId: string): Promise<MarketData | undefined> {
    const cached = this.cache.get(marketId);
    const now = Date.now();
    if (cached && now - cached.timestamp < OrderbookStream.ENSURE_REFRESH_MS) {
      return cached;
    }

    const neg = this.ensureNegative.get(marketId);
    if (neg && now < neg) return undefined;

    const inFlight = this.ensureInFlight.get(marketId);
    if (inFlight) return inFlight;

    const pending = this.fetchMarketById(marketId)
      .then((m) => {
        if (m) {
          this.cache.set(marketId, m);
          this.emit('update', m);
        } else if (!cached) {
          // Unknown market — remember the miss so we don't hammer gamma.
          this.ensureNegative.set(marketId, Date.now() + OrderbookStream.ENSURE_NEGATIVE_MS);
        }
        return m;
      })
      .finally(() => this.ensureInFlight.delete(marketId));
    this.ensureInFlight.set(marketId, pending);
    return pending;
  }

  /** Fetch a single market row from gamma by condition id. Real data or
   *  nothing: unusable/missing rows resolve to undefined, never a guess. */
  private async fetchMarketById(marketId: string): Promise<MarketData | undefined> {
    if (!this.gammaApi) return undefined;
    try {
      const url = `${this.gammaApi}/markets?condition_ids=${encodeURIComponent(marketId)}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`gamma HTTP ${res.status}`);
      const rows = (await res.json()) as Array<Record<string, unknown>>;
      const m = rows[0];
      if (!m) return undefined;

      const parseNum = (v: unknown): number => {
        const n = Number(v);
        return Number.isFinite(n) ? n : NaN;
      };
      const parseArr = (v: unknown): string[] => {
        if (Array.isArray(v)) return v.map(String);
        if (typeof v === 'string') {
          try {
            const j: unknown = JSON.parse(v);
            return Array.isArray(j) ? j.map(String) : [];
          } catch {
            return [];
          }
        }
        return [];
      };

      const outcomes = parseArr(m.outcomes);
      const prices = parseArr(m.outcomePrices).map(parseNum);
      const tokens = parseArr(m.clobTokenIds);
      if (outcomes.length < 2 || prices.length < 2 || tokens.length < 2) return undefined;
      if (!prices.slice(0, 2).every(Number.isFinite)) return undefined;

      const bid = parseNum(m.bestBid);
      const ask = parseNum(m.bestAsk);
      const hasQuote = Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > bid;
      const mid = hasQuote ? (bid + ask) / 2 : prices[0];

      logger.info({ marketId, question: String(m.question ?? '').slice(0, 60) }, 'OrderbookStream backfilled market from gamma');
      return {
        marketId,
        question: String(m.question ?? ''),
        slug: String(m.slug ?? ''),
        outcomes,
        outcomePrices: prices,
        clobTokenIds: tokens,
        midPrice: Number(mid.toFixed(4)),
        bid: hasQuote ? bid : Number(mid.toFixed(4)),
        ask: hasQuote ? ask : Number(mid.toFixed(4)),
        spread: hasQuote ? Number((ask - bid).toFixed(4)) : 0,
        volume24h: parseNum(m.volume24hr) || 0,
        liquidity: parseNum(m.liquidityNum) || 0,
        timestamp: Date.now(),
        closed: m.closed === true,
      };
    } catch (err) {
      logger.warn({ marketId, err: (err as Error).message }, 'OrderbookStream.ensureMarket gamma fetch failed');
      return undefined;
    }
  }

  private async poll(): Promise<void> {
    if (this.isPolling) return;
    this.isPolling = true;
    try {
      const markets = await this.fetcher.fetchSnapshot();
      const prevSize = this.cache.size;
      for (const m of markets) {
        this.cache.set(m.marketId, m);
        this.emit('update', m);
      }
      this.pollCount++;
      const newMarkets = this.cache.size - prevSize;
      consoleLog.info('SCAN', `Poll #${this.pollCount} complete — ${markets.length} markets fetched, ${this.cache.size} cached${newMarkets > 0 ? `, ${newMarkets} new` : ''}`, {
        pollNumber: this.pollCount,
        fetched: markets.length,
        cached: this.cache.size,
        newMarkets,
      });
    } catch (error) {
      logger.error({ error }, 'OrderbookStream poll failed');
      const msg = error instanceof Error ? error.message : String(error);
      consoleLog.error('SCAN', `Poll failed: ${msg}`, { error: msg });
    } finally {
      this.isPolling = false;
    }
  }
}
