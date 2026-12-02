import { describe, it, expect } from 'vitest';
import { bookMode, assertConfigMatchesBook, assertLiveOrderAllowed } from '../src/core/book_mode';
import type { AppConfig } from '../src/types';

/* The two-process split (KAI_UI_HANDOFF.md §4): the DRY book must be unable to
   send a live order, and each book must refuse the other book's config.
   These are the tests that make "provably cannot spend" a fact, not a claim. */

const limits = {
  maxPositionSize: 10, maxExposurePerMarket: 10, maxDailyLoss: 10,
  maxOpenTrades: 10, maxDrawdown: 0.2,
};
const cfg = (modes: Array<'PAPER' | 'LIVE' | 'LIVE_LANE'>): AppConfig => ({
  environment: { enableLiveTrading: false },
  wallets: modes.map((mode, i) => ({
    id: 'w' + i, mode, strategy: 'momentum', capital: 100, riskLimits: limits,
  })),
  strategyConfig: {},
  polymarket: { gammaApi: 'g', clobApi: 'c' },
});

describe('book mode', () => {
  it('is undefined when undeclared (legacy single-book behaviour)', () => {
    expect(bookMode({})).toBeUndefined();
  });

  it('parses DRY / LIVE case-insensitively and rejects anything else', () => {
    expect(bookMode({ BOOK_MODE: 'dry' })).toBe('DRY');
    expect(bookMode({ BOOK_MODE: ' Live ' })).toBe('LIVE');
    expect(() => bookMode({ BOOK_MODE: 'PAPER' })).toThrow(/DRY or LIVE/);
  });

  it('DRY refuses a config that carries live wallets', () => {
    expect(() => assertConfigMatchesBook(cfg(['PAPER', 'LIVE']), { BOOK_MODE: 'DRY' }))
      .toThrow(/DRY book refuses to start/);
    expect(() => assertConfigMatchesBook(cfg(['PAPER', 'LIVE_LANE']), { BOOK_MODE: 'DRY' }))
      .toThrow(/LIVE_LANE/);
    expect(() => assertConfigMatchesBook(cfg(['PAPER', 'PAPER']), { BOOK_MODE: 'DRY' })).not.toThrow();
  });

  it('LIVE refuses a config that carries paper wallets', () => {
    expect(() => assertConfigMatchesBook(cfg(['LIVE', 'PAPER']), {
      BOOK_MODE: 'LIVE', ENABLE_LIVE_TRADING: 'true',
    })).toThrow(/LIVE book refuses to start/);
    expect(() => assertConfigMatchesBook(cfg(['LIVE', 'LIVE_LANE']), {
      BOOK_MODE: 'LIVE', ENABLE_LIVE_TRADING: 'true',
    })).not.toThrow();
  });

  it('LIVE refuses to boot unless ENABLE_LIVE_TRADING is exactly "true"', () => {
    for (const value of [undefined, '', 'True', '1', 'yes']) {
      expect(() => assertConfigMatchesBook(cfg(['LIVE']), { BOOK_MODE: 'LIVE', ENABLE_LIVE_TRADING: value }))
        .toThrow(/ENABLE_LIVE_TRADING/);
    }
  });

  it('the LIVE refusal says it will never arm itself (AGENTS.md)', () => {
    let msg = '';
    try {
      assertConfigMatchesBook(cfg(['LIVE']), { BOOK_MODE: 'LIVE' });
    } catch (e) {
      msg = e instanceof Error ? e.message : String(e);
    }
    expect(msg).toMatch(/never set that variable itself/);
  });

  it('an undeclared book is not policed (tests and tooling keep working)', () => {
    expect(() => assertConfigMatchesBook(cfg(['PAPER', 'LIVE']), {})).not.toThrow();
    expect(() => assertLiveOrderAllowed({})).not.toThrow();
  });

  it('the DRY book cannot place a live order — the runtime fence', () => {
    expect(() => assertLiveOrderAllowed({ BOOK_MODE: 'DRY' })).toThrow(/refusing to send a live order/);
    expect(() => assertLiveOrderAllowed({ BOOK_MODE: 'LIVE' })).not.toThrow();
  });
});
