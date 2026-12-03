import { logger } from '../reporting/logs';
import { consoleLog } from '../reporting/console_log';

/* ━━━ THE BRAIN ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   ONE brain, ONE provider, ONE model, thinking all the time.

   There is deliberately no panel, no ensemble of models, no voting, no
   "ask three and average": the owner's instruction is a single superpowered AI
   doing one specialised job. (The existing `ai_forecast` strategy is a NUMERIC
   factor ensemble — it never called an LLM at all; this is the model that
   actually thinks.)

   Shape, and why:
     * The engine tick is SYNCHRONOUS. An HTTP call must never sit inside it.
       So the brain runs its own loop: strategies `watch()` a market (sync, free),
       the brain thinks in the background, and strategies READ the latest verdict
       synchronously via `verdict()`. No await ever enters a strategy.
     * ONE request in flight, spaced by `minIntervalMs`, with a per-market TTL.
       A 45-lane bot cannot afford a stampede against a provider.
     * NO FABRICATION. If the call fails, times out, or the model returns
       something that is not a probability, there is simply NO verdict — and the
       strategy treats "no verdict" as "do not act". A made-up number is worse
       than no number.
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

export interface BrainInput {
  marketId: string;
  question: string;
  /** Current YES mid-price, 0..1, from the real book. */
  yesPrice: number;
  /** Recent YES prices, oldest → newest, from the real book. */
  history?: number[];
  liquidityUsd?: number;
  volumeUsd?: number;
  /** Market close time (ISO) when known. */
  endDate?: string;
}

export interface BrainVerdict {
  marketId: string;
  /** P(YES resolves true), strictly inside (0,1). */
  probability: number;
  /** The model's own confidence, clamped to [0,1]. */
  confidence: number;
  reasoning: string;
  model: string;
  provider: string;
  at: number;
  expiresAt: number;
}

export interface BrainStats {
  enabled: boolean;
  provider: string;
  model: string;
  calls: number;
  ok: number;
  failed: number;
  cached: number;
  pending: number;
  lastError: string | null;
  lastCallAt: number | null;
  reason?: string;
}

export interface BrainConfig {
  enabled: boolean;
  provider: 'openrouter' | 'deepseek';
  model: string;
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  minIntervalMs: number;
  verdictTtlMs: number;
  maxWatch: number;
  /** Reply budget. Keep it small: the answer is one JSON object, and a large
   *  max_tokens is rejected outright by providers on a thin balance. */
  maxTokens: number;
  reason?: string;
}

const DEFAULTS = {
  timeoutMs: 60_000,
  minIntervalMs: 3_000,
  verdictTtlMs: 10 * 60_000,
  maxWatch: 60,
  /* 300 tokens is ample for {"probability":..,"confidence":..,"reasoning":..}.
     It is also deliberately frugal: a provider with a thin balance rejects a
     request whose max_tokens exceeds what the account can afford (OpenRouter
     answers 402 at 700), and a brain that cannot afford to answer is a brain
     that silently stops producing verdicts. */
  maxTokens: 300,
};

/**
 * Resolve the single brain from the environment. `BRAIN_PROVIDER` selects the
 * provider and it is the ONLY provider used — there is no fallback list, because
 * a quiet failover to a different model is how "the brain" stops being one thing.
 */
export function resolveBrainConfig(env: NodeJS.ProcessEnv = process.env): BrainConfig {
  const provider = ((env.BRAIN_PROVIDER ?? 'openrouter').trim().toLowerCase() === 'deepseek')
    ? 'deepseek'
    : 'openrouter';

  const apiKey = provider === 'deepseek'
    ? (env.DEEPSEEK_API_KEY ?? '').trim()
    : (env.OPENROUTER_API_KEY ?? '').trim();

  const baseUrl = provider === 'deepseek'
    ? (env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com').trim()
    : (env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1').trim();

  const model = (env.BRAIN_MODEL ?? env.OPENROUTER_MODEL ?? '').trim();
  /* One model, and the NAME has to belong to the provider that was chosen.
     The only translation worth doing is the real collision: a DeepSeek-native id
     ("deepseek-reasoner") handed to OpenRouter, which wants "vendor/model" and
     4xxs otherwise. Anything else is passed through VERBATIM - silently swapping
     in a different model would make "one brain" a lie. A bad id fails loudly. */
  const deepSeekNative = /^deepseek-/.test(model) && !model.includes('/');
  const fallbackModel = (env.OPENROUTER_MODEL ?? 'deepseek/deepseek-chat').trim();
  const modelForProvider = provider === 'deepseek'
    ? (model || 'deepseek-reasoner')
    : (deepSeekNative || !model ? fallbackModel : model);

  const timeoutSec = Number(env.LLM_TIMEOUT_SECONDS ?? '');
  const cfg: BrainConfig = {
    enabled: true,
    provider,
    model: modelForProvider,
    baseUrl: baseUrl.replace(/\/+$/, ''),
    apiKey,
    timeoutMs: Number.isFinite(timeoutSec) && timeoutSec > 0 ? timeoutSec * 1000 : DEFAULTS.timeoutMs,
    minIntervalMs: Number(env.BRAIN_MIN_INTERVAL_MS ?? '') > 0
      ? Number(env.BRAIN_MIN_INTERVAL_MS)
      : DEFAULTS.minIntervalMs,
    verdictTtlMs: Number(env.BRAIN_TTL_MINUTES ?? '') > 0
      ? Number(env.BRAIN_TTL_MINUTES) * 60_000
      : DEFAULTS.verdictTtlMs,
    maxWatch: Number(env.BRAIN_MAX_WATCH ?? '') > 0 ? Number(env.BRAIN_MAX_WATCH) : DEFAULTS.maxWatch,
    maxTokens: Number(env.BRAIN_MAX_TOKENS ?? '') > 0 ? Number(env.BRAIN_MAX_TOKENS) : DEFAULTS.maxTokens,
  };

  if (!apiKey) {
    cfg.enabled = false;
    cfg.reason = `no API key for provider "${provider}" (expected ${provider === 'deepseek' ? 'DEEPSEEK_API_KEY' : 'OPENROUTER_API_KEY'})`;
  } else if (!model) {
    cfg.enabled = false;
    cfg.reason = 'no model configured (set BRAIN_MODEL)';
  }
  return cfg;
}

/** Pull a JSON object out of a model reply, tolerating ```json fences and prose. */
export function extractJson(text: string): unknown | null {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** Validate a model reply. Anything that is not a real probability is rejected. */
export function parseVerdict(marketId: string, text: string): { probability: number; confidence: number; reasoning: string } | null {
  const obj = extractJson(text) as Record<string, unknown> | null;
  if (!obj) return null;

  const probability = Number(obj.probability);
  // A probability of exactly 0 or 1 cannot be bet against and is almost always
  // the model being glib; refuse it rather than let it become a max-size order.
  if (!Number.isFinite(probability) || probability <= 0 || probability >= 1) return null;

  const rawConf = Number(obj.confidence);
  const confidence = Number.isFinite(rawConf) ? Math.max(0, Math.min(1, rawConf)) : 0.5;

  const reasoning = String(obj.reasoning ?? obj.rationale ?? '').slice(0, 800);
  void marketId;
  return { probability, confidence, reasoning };
}

const SYSTEM_PROMPT = [
  'You are the forecasting brain of a single Polymarket trading book.',
  'Your ONLY job: given a market and its current real order-book price, estimate the',
  'probability that the YES outcome resolves true, on the real facts of the world.',
  '',
  'Rules:',
  '- Answer with ONE json object and nothing else. No prose outside it.',
  '- probability: P(YES resolves true), a decimal strictly between 0 and 1. Never 0 or 1.',
  '- confidence: how much of your own estimate you believe, 0..1.',
  '- reasoning: at most 300 characters, naming the concrete facts you relied on.',
  '- The market price is INFORMATION, not truth: say so when you disagree with it,',
  '  and never just echo it back.',
  '- If you cannot form a view from what you know, return a probability close to the',
  '  market price with LOW confidence. Never invent facts, sources or numbers.',
  '',
  'Schema: {"probability": <number>, "confidence": <number>, "reasoning": "<string>"}',
].join('\n');

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** How long the brain idles after a 401/402 from the provider. */
const FAILURE_COOLDOWN_MS = 10 * 60_000;

export class AiBrain {
  private readonly cfg: BrainConfig;
  private readonly fetchImpl: FetchLike;
  private readonly pending = new Map<string, { input: BrainInput; queuedAt: number }>();
  private readonly cache = new Map<string, BrainVerdict>();
  private readonly nextEligibleAt = new Map<string, number>();
  private running = false;
  private loopDone?: Promise<void>;
  private calls = 0;
  private okCount = 0;
  private failedCount = 0;
  private lastError: string | null = null;
  private lastCallAt: number | null = null;
  /** After an auth/credit rejection there is no point asking again for a while:
   *  the answer will be identical and every attempt is noise. */
  private failureCooldownUntil = 0;

  constructor(cfg: BrainConfig, deps: { fetchImpl?: FetchLike } = {}) {
    this.cfg = cfg;
    this.fetchImpl = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  get enabled(): boolean {
    return this.cfg.enabled;
  }

  get config(): BrainConfig {
    return this.cfg;
  }

  /**
   * Ask the brain to think about a market. SYNCHRONOUS and free — it only queues.
   * Callable from inside a strategy's signal loop without touching the tick.
   */
  watch(input: BrainInput): void {
    if (!this.cfg.enabled) return;
    if (!input?.marketId || !input.question) return;
    /* A rejected key or an empty balance is not a per-market problem, so do not
       queue work that is guaranteed to fail. think() sets this after a 401/402. */
    if (Date.now() < this.failureCooldownUntil) return;
    if ((this.nextEligibleAt.get(input.marketId) ?? 0) > Date.now()) return;
    const cached = this.cache.get(input.marketId);
    if (cached && Date.now() < cached.expiresAt) return;

    this.pending.set(input.marketId, { input, queuedAt: Date.now() });
    /* Bound the watchlist: with 45 lanes the queue must never grow without limit. */
    while (this.pending.size > this.cfg.maxWatch) {
      let oldestKey: string | null = null;
      let oldestAt = Infinity;
      for (const [key, entry] of this.pending) {
        if (entry.queuedAt < oldestAt) { oldestAt = entry.queuedAt; oldestKey = key; }
      }
      if (!oldestKey) break;
      this.pending.delete(oldestKey);
    }
  }

  /** The latest fresh verdict, or undefined. An EXPIRED verdict is never returned. */
  verdict(marketId: string): BrainVerdict | undefined {
    const v = this.cache.get(marketId);
    if (!v) return undefined;
    if (Date.now() >= v.expiresAt) {
      this.cache.delete(marketId);
      return undefined;
    }
    return v;
  }

  stats(): BrainStats {
    return {
      enabled: this.cfg.enabled,
      provider: this.cfg.provider,
      model: this.cfg.model,
      calls: this.calls,
      ok: this.okCount,
      failed: this.failedCount,
      cached: this.cache.size,
      pending: this.pending.size,
      lastError: this.lastError,
      lastCallAt: this.lastCallAt,
      reason: this.cfg.reason,
    };
  }

  start(): void {
    if (!this.cfg.enabled || this.running) return;
    this.running = true;
    this.loopDone = this.loop();
    logger.info(
      { provider: this.cfg.provider, model: this.cfg.model, baseUrl: this.cfg.baseUrl },
      'BRAIN started (single model, continuous)',
    );
    consoleLog.info('SYSTEM', `BRAIN online — ${this.cfg.provider}:${this.cfg.model} (one brain, continuous)`);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.loopDone) await this.loopDone.catch(() => undefined);
    this.loopDone = undefined;
  }

  /* ── internals ──────────────────────────────────────────────────────────── */

  private async loop(): Promise<void> {
    while (this.running) {
      const next = this.take();
      /* Nothing to think about: idle briefly. 100ms keeps a freshly watched
         market responsive without spinning a busy loop. */
      if (!next) { await sleep(100); continue; }

      const sinceLast = this.lastCallAt === null ? Infinity : Date.now() - this.lastCallAt;
      const wait = this.cfg.minIntervalMs - sinceLast;
      if (wait > 0) {
        /* Spacing is absolute: put the market back and wait, so a burst of lanes
           cannot turn into a burst of API calls. */
        this.pending.set(next.marketId, { input: next, queuedAt: Date.now() });
        await sleep(Math.min(wait, 1000));
        continue;
      }

      this.lastCallAt = Date.now();
      await this.think(next);
    }
  }

  private take(): BrainInput | undefined {
    let picked: BrainInput | undefined;
    let oldest = Infinity;
    for (const entry of this.pending.values()) {
      if (entry.queuedAt < oldest) { oldest = entry.queuedAt; picked = entry.input; }
    }
    if (picked) this.pending.delete(picked.marketId);
    return picked;
  }

  /** One model call. A failure produces NO verdict — never a substitute number. */
  private async think(input: BrainInput): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.cfg.timeoutMs);
    this.calls += 1;

    try {
      const history = (input.history ?? []).slice(-30).map((p) => Number(p.toFixed(4)));
      const user = [
        `Market: ${input.question}`,
        `Current YES price: ${input.yesPrice.toFixed(4)}`,
        history.length ? `Recent YES prices (oldest first): ${history.join(', ')}` : '',
        input.liquidityUsd ? `Book liquidity: $${Math.round(input.liquidityUsd)}` : '',
        input.volumeUsd ? `24h volume: $${Math.round(input.volumeUsd)}` : '',
        input.endDate ? `Closes: ${input.endDate}` : '',
      ].filter(Boolean).join('\n');

      const res = await this.fetchImpl(`${this.cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.cfg.apiKey}`,
        },
        body: JSON.stringify({
          model: this.cfg.model,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: user },
          ],
          temperature: 0.2,
          max_tokens: this.cfg.maxTokens,
          response_format: { type: 'json_object' },
        }),
      });

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`${res.status} ${res.statusText} ${body.slice(0, 160)}`.trim());
      }

      const payload = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
      const content = payload?.choices?.[0]?.message?.content ?? '';
      const parsed = parseVerdict(input.marketId, content);
      if (!parsed) {
        throw new Error(`unusable reply (not a probability): ${content.slice(0, 160)}`);
      }

      const now = Date.now();
      this.cache.set(input.marketId, {
        marketId: input.marketId,
        probability: parsed.probability,
        confidence: parsed.confidence,
        reasoning: parsed.reasoning,
        model: this.cfg.model,
        provider: this.cfg.provider,
        at: now,
        expiresAt: now + this.cfg.verdictTtlMs,
      });
      this.okCount += 1;
      this.lastError = null;
      this.nextEligibleAt.set(input.marketId, now + this.cfg.verdictTtlMs);

      logger.debug(
        { marketId: input.marketId, p: parsed.probability, confidence: parsed.confidence },
        'BRAIN verdict',
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.failedCount += 1;
      this.lastError = msg;
      /* 401/402 is an account-level fault (bad key, no credit). Retrying will
         fail identically for minutes, so idle instead of hammering: the brain
         goes quiet, /api/brain and the tape keep showing exactly why. */
      if (/^(401|402)\b/.test(msg)) {
        this.failureCooldownUntil = Date.now() + FAILURE_COOLDOWN_MS;
        logger.error({ err: msg, cooldownMs: FAILURE_COOLDOWN_MS },
          'BRAIN account-level failure — going quiet until the credit/key is fixed');
      }
      /* No verdict is cached: the strategy sees "no opinion" and does not act.
         Retry after a cooldown rather than hot-looping a broken call. */
      this.nextEligibleAt.set(input.marketId, Date.now() + Math.min(this.cfg.verdictTtlMs, 120_000));
      logger.warn({ marketId: input.marketId, err: msg }, 'BRAIN call failed — no verdict produced');
    } finally {
      clearTimeout(timer);
    }
  }
}

/* ── ONE brain for the whole process ──────────────────────────────────────────
   A module-level singleton, because the strategy registry builds strategies with
   `new ()` — there is no constructor injection point. One instance also means one
   queue and one rate limit, which is exactly the point of a single brain. */
let instance: AiBrain | undefined;

export function initBrain(env: NodeJS.ProcessEnv = process.env, deps: { fetchImpl?: FetchLike } = {}): AiBrain {
  instance = new AiBrain(resolveBrainConfig(env), deps);
  return instance;
}

export function getBrain(): AiBrain | undefined {
  return instance;
}

export interface BrainProbeResult { ok: boolean; reason?: string }

/**
 * Validate a key with the smallest possible REAL call.
 *
 * Not `/models`: OpenRouter serves that publicly, so a 200 there proves nothing
 * about the key. One token of a chat completion is the only honest test — and it
 * runs once at boot, so the cost is a rounding error.
 */
export async function probeProvider(
  cfg: BrainConfig,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<BrainProbeResult> {
  if (!cfg.apiKey) return { ok: false, reason: 'no API key' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model: cfg.model,
        messages: [{ role: 'user', content: 'reply with the single word: ok' }],
        max_tokens: 8,
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { ok: false, reason: `${res.status} ${body.slice(0, 140)}`.trim() };
    }
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Boot-time provider selection. Exactly ONE provider survives, and the choice is
 * printed together with the reason the others were rejected.
 *
 * This is NOT mid-flight failover: it happens once, before the brain thinks, and
 * the outcome is visible on /api/brain and on the tape. A key that stopped
 * working at 03:00 still produces "no verdict" for every market — it never
 * quietly changes which model is making the decisions.
 */
export async function initBrainAuto(
  env: NodeJS.ProcessEnv = process.env,
  deps: { fetchImpl?: FetchLike } = {},
): Promise<{ brain: AiBrain; probes: Array<{ provider: string; ok: boolean; reason?: string }> }> {
  const preferred = (env.BRAIN_PROVIDER ?? 'auto').trim().toLowerCase();
  const order: Array<'openrouter' | 'deepseek'> = preferred === 'deepseek'
    ? ['deepseek', 'openrouter']
    : ['openrouter', 'deepseek'];

  const probes: Array<{ provider: string; ok: boolean; reason?: string }> = [];

  for (const provider of order) {
    const cfg = resolveBrainConfig({ ...env, BRAIN_PROVIDER: provider } as NodeJS.ProcessEnv);
    if (!cfg.enabled) {
      probes.push({ provider, ok: false, reason: cfg.reason });
      continue;
    }
    const res = await probeProvider(cfg, deps.fetchImpl);
    probes.push({ provider, ok: res.ok, reason: res.reason });
    if (!res.ok) continue;

    if (provider !== order[0]) {
      logger.warn(
        { used: provider, rejected: probes.filter((p) => !p.ok).map((p) => `${p.provider}: ${p.reason}`) },
        'BRAIN provider chosen at boot — the first choice was rejected',
      );
      consoleLog.warn('SYSTEM', `BRAIN fell back to ${provider} at boot (${probes.filter((p) => !p.ok).map((p) => p.provider).join(', ')} rejected)`);
    }
    const brain = new AiBrain(cfg, deps);
    instance = brain;
    return { brain, probes };
  }

  const disabledCfg = resolveBrainConfig({ ...env, BRAIN_PROVIDER: order[0] } as NodeJS.ProcessEnv);
  disabledCfg.enabled = false;
  disabledCfg.reason = probes.map((p) => `${p.provider}: ${p.reason ?? 'rejected'}`).join(' | ');
  const brain = new AiBrain(disabledCfg, deps);
  instance = brain;
  return { brain, probes };
}
