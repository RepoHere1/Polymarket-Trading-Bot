import { AppConfig } from '../types';

/* ━━━ BOOK SEPARATION ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   Two books, two processes, two folders, two databases — the Kai shape
   (KAI_UI_HANDOFF.md §4). The mode is decided by WHICH PROCESS IS RUNNING, never
   flipped at runtime.

     BOOK_MODE=DRY   paper only. A live order here is a bug, not a setting.
     BOOK_MODE=LIVE  the real polymarket.us account, and nothing else.

   Unset means legacy single-book behaviour: existing tests and tooling that
   never declared a book keep working exactly as before. Each repo's start
   script sets it, so the running bot is never ambiguous.

   AGENTS.md still outranks all of this: neither book ever SETS
   ENABLE_LIVE_TRADING. The LIVE book only reads it, and refuses to boot if it
   is not already 'true'.
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

export type BookMode = 'DRY' | 'LIVE';

/* Any env-shaped bag: NodeJS.ProcessEnv, a test literal, or the injected
   `deps.env` a wallet is constructed with. Index signature (not a closed object
   type) so ProcessEnv stays assignable to it. */
export type BookEnv = { readonly [key: string]: string | undefined };

export function bookMode(env: BookEnv = process.env): BookMode | undefined {
  const raw = (env.BOOK_MODE ?? '').trim().toUpperCase();
  if (raw === '') return undefined;            // legacy / undeclared
  if (raw === 'DRY' || raw === 'LIVE') return raw;
  throw new Error(`BOOK_MODE must be DRY or LIVE (got "${raw}") — refusing to guess which book this is`);
}

/**
 * Fail fast when a book is pointed at the other book's config.
 *
 * This is the CONFIG check. The fence that actually protects money is
 * assertLiveOrderAllowed() in the order path — config can be edited by anyone,
 * a throw at send time cannot.
 */
export function assertConfigMatchesBook(
  config: AppConfig,
  env: BookEnv = process.env,
): void {
  const mode = bookMode(env);
  if (!mode) return;

  if (mode === 'DRY') {
    const offenders = config.wallets.filter((w) => w.mode !== 'PAPER');
    if (offenders.length > 0) {
      throw new Error(
        'DRY book refuses to start: config contains non-PAPER wallet(s) ' +
        `${offenders.map((w) => `${w.id} (${w.mode})`).join(', ')}. ` +
        'Live wallets belong in the LIVE book — its own folder, its own config, its own port.',
      );
    }
    return;
  }

  const offenders = config.wallets.filter((w) => w.mode === 'PAPER');
  if (offenders.length > 0) {
    throw new Error(
      'LIVE book refuses to start: config contains PAPER wallet(s) ' +
      `${offenders.map((w) => w.id).join(', ')}. Paper lanes belong in the DRY book.`,
    );
  }

  if ((env.ENABLE_LIVE_TRADING ?? '').trim() !== 'true') {
    throw new Error(
      'LIVE book refuses to start: ENABLE_LIVE_TRADING is not "true". ' +
      'Per AGENTS.md this process must never set that variable itself — arm it yourself ' +
      '(ENABLE_LIVE_TRADING=true) and start again. Nothing was sent anywhere.',
    );
  }
}

/**
 * The runtime fence on the DRY book: called from the live order path itself.
 * Ordering a real trade from a paper book is exactly the class of bug the
 * two-process split exists to make impossible, so this throws rather than
 * trusting a config file.
 */
export function assertLiveOrderAllowed(env: BookEnv = process.env): void {
  if (bookMode(env) === 'DRY') {
    throw new Error(
      'DRY book: refusing to send a live order. This process is BOOK_MODE=DRY — ' +
      'real orders are only ever sent by the LIVE book, in its own folder, on its own port.',
    );
  }
}
