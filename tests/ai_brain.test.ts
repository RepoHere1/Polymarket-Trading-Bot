import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  AiBrain,
  resolveBrainConfig,
  parseVerdict,
  extractJson,
  initBrain,
  initBrainAuto,
  getBrain,
  type BrainConfig,
} from '../src/brain/ai_brain';
import { AiForecastStrategy } from '../src/strategies/research_ai/ai_forecast_strategy';
import type { MarketData } from '../src/types';

/* THE BRAIN — one model, continuous, no fabrication, never blocking a tick.
   These tests are the honesty contract: no verdict unless the model actually
   returned a valid probability, and nothing invented when it did not. */

const baseCfg = (over: Partial<BrainConfig> = {}): BrainConfig => ({
  enabled: true,
  provider: 'openrouter',
  model: 'deepseek/deepseek-r1',
  baseUrl: 'https://openrouter.ai/api/v1',
  apiKey: 'test-key',
  timeoutMs: 500,
  minIntervalMs: 0,
  verdictTtlMs: 60_000,
  maxWatch: 10,
  maxTokens: 300,
  ...over,
});

const reply = (content: string) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  json: async () => ({ choices: [{ message: { content } }] }),
  text: async () => '',
}) as unknown as Response;

const waitFor = async (cond: () => boolean, ms = 2000): Promise<boolean> => {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return cond();
};

describe('brain config — ONE provider, ONE model', () => {
  it('defaults to openrouter and takes the model from BRAIN_MODEL', () => {
    const c = resolveBrainConfig({ OPENROUTER_API_KEY: 'k', BRAIN_MODEL: 'm1' } as NodeJS.ProcessEnv);
    expect(c.enabled).toBe(true);
    expect(c.provider).toBe('openrouter');
    expect(c.model).toBe('m1');
    expect(c.baseUrl).toBe('https://openrouter.ai/api/v1');
  });

  it('honours BRAIN_PROVIDER=deepseek with its own key and base url', () => {
    const c = resolveBrainConfig({
      BRAIN_PROVIDER: 'deepseek', BRAIN_MODEL: 'deepseek-reasoner',
      DEEPSEEK_API_KEY: 'dk', DEEPSEEK_BASE_URL: 'https://api.deepseek.com',
    } as NodeJS.ProcessEnv);
    expect(c.provider).toBe('deepseek');
    expect(c.baseUrl).toBe('https://api.deepseek.com');
    expect(c.enabled).toBe(true);
  });

  it('disables itself with a reason when the key or the model is missing', () => {
    const noKey = resolveBrainConfig({ BRAIN_MODEL: 'm' } as NodeJS.ProcessEnv);
    expect(noKey.enabled).toBe(false);
    expect(noKey.reason).toMatch(/no API key/);

    const noModel = resolveBrainConfig({ OPENROUTER_API_KEY: 'k' } as NodeJS.ProcessEnv);
    expect(noModel.enabled).toBe(false);
    expect(noModel.reason).toMatch(/no model/);
  });

  it('reads LLM_TIMEOUT_SECONDS', () => {
    const c = resolveBrainConfig({
      OPENROUTER_API_KEY: 'k', BRAIN_MODEL: 'm', LLM_TIMEOUT_SECONDS: '180',
    } as NodeJS.ProcessEnv);
    expect(c.timeoutMs).toBe(180_000);
  });
});

describe('verdict parsing — a probability or nothing', () => {
  it('accepts a clean json object', () => {
    expect(parseVerdict('m', '{"probability":0.62,"confidence":0.7,"reasoning":"poll"}'))
      .toEqual({ probability: 0.62, confidence: 0.7, reasoning: 'poll' });
  });

  it('tolerates ```json fences and surrounding prose', () => {
    const v = parseVerdict('m', 'Here you go:\n```json\n{"probability":0.3,"confidence":0.4}\n```');
    expect(v?.probability).toBe(0.3);
  });

  it('rejects 0, 1, out-of-range, missing and non-numeric probabilities', () => {
    expect(parseVerdict('m', '{"probability":0}')).toBeNull();
    expect(parseVerdict('m', '{"probability":1}')).toBeNull();
    expect(parseVerdict('m', '{"probability":1.4}')).toBeNull();
    expect(parseVerdict('m', '{"probability":-0.2}')).toBeNull();
    expect(parseVerdict('m', '{"confidence":0.9}')).toBeNull();
    expect(parseVerdict('m', '{"probability":"high"}')).toBeNull();
  });

  it('rejects text with no json at all', () => {
    expect(extractJson('I think it will probably happen.')).toBeNull();
    expect(parseVerdict('m', 'no json here')).toBeNull();
  });

  it('clamps confidence into 0..1 and defaults it to 0.5', () => {
    expect(parseVerdict('m', '{"probability":0.5,"confidence":9}')?.confidence).toBe(1);
    expect(parseVerdict('m', '{"probability":0.5,"confidence":-3}')?.confidence).toBe(0);
    expect(parseVerdict('m', '{"probability":0.5}')?.confidence).toBe(0.5);
  });
});

describe('AiBrain — continuous, non-blocking, never fabricates', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('turns a real reply into a cached verdict', async () => {
    const fetchImpl = vi.fn(async () => reply('{"probability":0.71,"confidence":0.8,"reasoning":"strong poll lead"}'));
    const brain = new AiBrain(baseCfg(), { fetchImpl });

    brain.watch({ marketId: 'm1', question: 'Will X happen?', yesPrice: 0.55 });
    expect(brain.verdict('m1')).toBeUndefined();   // sync read never blocks or guesses

    brain.start();
    expect(await waitFor(() => brain.verdict('m1') !== undefined)).toBe(true);
    await brain.stop();

    expect(brain.verdict('m1')?.probability).toBe(0.71);
    expect(brain.verdict('m1')?.model).toBe('deepseek/deepseek-r1');
    expect(brain.stats()).toMatchObject({ calls: 1, ok: 1, failed: 0 });
  });

  it('asks once per market and does not re-ask inside the TTL', async () => {
    const fetchImpl = vi.fn(async () => reply('{"probability":0.6,"confidence":0.5}'));
    const brain = new AiBrain(baseCfg(), { fetchImpl });
    brain.start();
    brain.watch({ marketId: 'm1', question: 'q', yesPrice: 0.5 });
    await waitFor(() => brain.verdict('m1') !== undefined);
    brain.watch({ marketId: 'm1', question: 'q', yesPrice: 0.5 }); // cached → ignored
    await new Promise((r) => setTimeout(r, 60));
    await brain.stop();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('produces NO verdict when the provider errors', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false, status: 429, statusText: 'Too Many Requests',
      text: async () => 'rate limited', json: async () => ({}),
    }) as unknown as Response);
    const brain = new AiBrain(baseCfg(), { fetchImpl });
    brain.start();
    brain.watch({ marketId: 'm1', question: 'q', yesPrice: 0.5 });
    await waitFor(() => brain.stats().failed > 0);
    await brain.stop();

    expect(brain.verdict('m1')).toBeUndefined();
    expect(brain.stats().lastError).toMatch(/429/);
  });

  it('produces NO verdict when the model answers with prose', async () => {
    const fetchImpl = vi.fn(async () => reply('I am not sure, maybe 60%?'));
    const brain = new AiBrain(baseCfg(), { fetchImpl });
    brain.start();
    brain.watch({ marketId: 'm1', question: 'q', yesPrice: 0.5 });
    await waitFor(() => brain.stats().failed > 0);
    await brain.stop();
    expect(brain.verdict('m1')).toBeUndefined();
    expect(brain.stats().lastError).toMatch(/unusable reply/);
  });

  it('times out without a verdict', async () => {
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_ok, bad) => {
      init?.signal?.addEventListener('abort', () => bad(new Error('aborted')));
    }));
    const brain = new AiBrain(baseCfg({ timeoutMs: 40 }), { fetchImpl });
    brain.start();
    brain.watch({ marketId: 'm1', question: 'q', yesPrice: 0.5 });
    await waitFor(() => brain.stats().failed > 0);
    await brain.stop();
    expect(brain.verdict('m1')).toBeUndefined();
  });

  it('spaces calls out instead of stampeding the provider', async () => {
    const fetchImpl = vi.fn(async () => reply('{"probability":0.6,"confidence":0.5}'));
    const brain = new AiBrain(baseCfg({ minIntervalMs: 10_000 }), { fetchImpl });
    brain.start();
    brain.watch({ marketId: 'a', question: 'qa', yesPrice: 0.5 });
    brain.watch({ marketId: 'b', question: 'qb', yesPrice: 0.5 });
    brain.watch({ marketId: 'c', question: 'qc', yesPrice: 0.5 });
    await new Promise((r) => setTimeout(r, 120));
    await brain.stop();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('expires verdicts instead of serving stale opinions', async () => {
    const fetchImpl = vi.fn(async () => reply('{"probability":0.6,"confidence":0.5}'));
    const brain = new AiBrain(baseCfg({ verdictTtlMs: 40 }), { fetchImpl });
    brain.start();
    brain.watch({ marketId: 'm1', question: 'q', yesPrice: 0.5 });
    await waitFor(() => brain.verdict('m1') !== undefined);
    await new Promise((r) => setTimeout(r, 60));
    expect(brain.verdict('m1')).toBeUndefined();
    await brain.stop();
  });

  it('does nothing at all when disabled', () => {
    const brain = new AiBrain(baseCfg({ enabled: false, reason: 'no key' }));
    brain.watch({ marketId: 'm1', question: 'q', yesPrice: 0.5 });
    brain.start();
    expect(brain.stats()).toMatchObject({ enabled: false, calls: 0, pending: 0 });
    expect(brain.verdict('m1')).toBeUndefined();
  });

  it('stops asking after a 402 — no point burning attempts on an empty balance', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false, status: 402, statusText: 'Payment Required',
      text: async () => 'can only afford 139 tokens', json: async () => ({}),
    }) as unknown as Response);
    const brain = new AiBrain(baseCfg(), { fetchImpl });
    brain.start();
    brain.watch({ marketId: 'a', question: 'qa', yesPrice: 0.5 });
    expect(await waitFor(() => brain.stats().failed > 0)).toBe(true);

    const callsAfterFailure = brain.stats().calls;
    brain.watch({ marketId: 'b', question: 'qb', yesPrice: 0.5 }); // must be ignored
    await new Promise((r) => setTimeout(r, 150));
    await brain.stop();

    expect(brain.stats().calls).toBe(callsAfterFailure);
    expect(brain.stats().lastError).toMatch(/402/);
  });

  it('exposes exactly one process-wide instance', () => {
    const b = initBrain({ OPENROUTER_API_KEY: 'k', BRAIN_MODEL: 'm' } as NodeJS.ProcessEnv);
    expect(getBrain()).toBe(b);
  });
});

describe('boot-time provider selection — one provider, chosen once', () => {
  const okRes = () => ({ ok: true, status: 200, text: async () => '', json: async () => ({}) }) as unknown as Response;
  const badRes = (status = 401, body = 'invalid key') => ({
    ok: false, status, text: async () => body, json: async () => ({}),
  }) as unknown as Response;

  it('uses the provider whose key works, and reports why the other lost', async () => {
    const fetchImpl = vi.fn(async (url: string) => (
      url.includes('api.deepseek.com') ? badRes() : okRes()
    ));
    const { brain, probes } = await initBrainAuto({
      BRAIN_PROVIDER: 'deepseek', BRAIN_MODEL: 'deepseek-reasoner',
      DEEPSEEK_API_KEY: 'bad', DEEPSEEK_BASE_URL: 'https://api.deepseek.com',
      OPENROUTER_API_KEY: 'good', OPENROUTER_BASE_URL: 'https://openrouter.ai/api/v1',
    } as NodeJS.ProcessEnv, { fetchImpl });

    expect(brain.enabled).toBe(true);
    expect(brain.config.provider).toBe('openrouter');
    /* The model id must belong to the chosen provider: vendor/model on OpenRouter,
       never the DeepSeek-native "deepseek-reasoner" (instant 4xx). */
    expect(brain.config.model).toContain('/');
    expect(probes[0]).toMatchObject({ provider: 'deepseek', ok: false });
    expect(probes[1]).toMatchObject({ provider: 'openrouter', ok: true });
  });

  it('prefers openrouter by default and does not even probe the other when it works', async () => {
    const fetchImpl = vi.fn(async () => okRes());
    const { brain, probes } = await initBrainAuto({
      OPENROUTER_API_KEY: 'k1', OPENROUTER_MODEL: 'deepseek/deepseek-chat', DEEPSEEK_API_KEY: 'k2',
    } as NodeJS.ProcessEnv, { fetchImpl });

    expect(brain.config.provider).toBe('openrouter');
    expect(brain.config.model).toBe('deepseek/deepseek-chat');
    expect(probes).toHaveLength(1);
  });

  it('disables the brain with BOTH reasons when no key works', async () => {
    const fetchImpl = vi.fn(async () => badRes(401, 'nope'));
    const { brain } = await initBrainAuto({
      OPENROUTER_API_KEY: 'bad', BRAIN_MODEL: 'x', DEEPSEEK_API_KEY: 'bad',
    } as NodeJS.ProcessEnv, { fetchImpl });

    expect(brain.enabled).toBe(false);
    expect(brain.stats().reason).toMatch(/openrouter/);
    expect(brain.stats().reason).toMatch(/deepseek/);
  });
});

describe('ai_forecast actually asks the brain', () => {
  it('hydrateBrain queues the liquid markets the lane watches, and they get thought about', async () => {
    const fetchImpl = vi.fn(async () => reply('{"probability":0.58,"confidence":0.6,"reasoning":"wired"}'));
    const brain = initBrain(
      { OPENROUTER_API_KEY: 'k', BRAIN_MODEL: 'm' } as NodeJS.ProcessEnv,
      { fetchImpl },
    );

    const strategy = new AiForecastStrategy();
    strategy.initialize({
      wallet: { walletId: 'w1', mode: 'PAPER', capitalAllocated: 100, availableBalance: 100 } as never,
      config: {},
    });

    const mkMarket = (id: string, liquidity: number): MarketData => ({
      marketId: id, question: `Will ${id} happen?`, slug: id,
      outcomes: ['Yes', 'No'], outcomePrices: [0.5, 0.5], clobTokenIds: [],
      midPrice: 0.5, bid: 0.49, ask: 0.51, spread: 0.02,
      volume24h: 10_000, liquidity, timestamp: 1_700_000_000_000,
    });

    // 12 ticks so the lane has enough history to have an opinion worth caching.
    for (let i = 0; i < 12; i += 1) {
      strategy.onMarketUpdate({ ...mkMarket('thin', 1_000), timestamp: 1_700_000_000_000 + i * 1000 });
      strategy.onMarketUpdate({ ...mkMarket('deep', 900_000), timestamp: 1_700_000_000_000 + i * 1000 });
    }

    (strategy as unknown as { hydrateBrain: () => void }).hydrateBrain();
    expect(brain.stats().pending).toBeGreaterThan(0);

    brain.start();
    expect(await waitFor(() => brain.stats().calls > 0)).toBe(true);
    await brain.stop();
    expect(brain.stats().ok).toBeGreaterThan(0);
  });
});



