import fs from 'fs';
import path from 'path';

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   Dashboard page — the markup lives in a real .html file now.

   Until 2026-12-02 the entire page (226 KB, CSS + client JS + markup)
   was one template literal inside dashboard_server.ts, which made the
   file 340 KB and made restyling it a TypeScript refactor. It is now
   src/reporting/ui/dashboard.html; this module only loads it.

   The extracted file was proven byte-identical (sha256) to the page the
   server had been serving, so this move changed no behaviour.
   See KAI_UI_HANDOFF.md §2.
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

const UI_FILE = 'dashboard.html';

/* Every layout this repo actually runs in. The page is copied to dist by
   `npm run build` and sits BESIDE the compiled module, exactly as it sits
   beside the .ts source, so the same-directory candidate covers both:
     dev  (tsx/vitest) -> <repo>/src/reporting/ui/dashboard.html
     prod (node dist)  -> <repo>/dist/reporting/ui/dashboard.html
   The rest are fallbacks for a stale/missing dist copy (dist is gitignored)
   or a process started from somewhere other than the repo root. */
function uiCandidates(): string[] {
  return [
    path.join(__dirname, UI_FILE),
    path.resolve(__dirname, '..', '..', '..', 'src', 'reporting', 'ui', UI_FILE),
    path.join(process.cwd(), 'src', 'reporting', 'ui', UI_FILE),
    path.join(process.cwd(), 'dist', 'reporting', 'ui', UI_FILE),
  ];
}

/** Absolute path of the page actually in use. Throws if the asset is missing. */
export function dashboardHtmlPath(): string {
  const tried = uiCandidates();
  for (const candidate of tried) {
    if (fs.existsSync(candidate)) return path.resolve(candidate);
  }
  throw new Error(
    `dashboard.html not found. Looked in:\n  ${tried.join('\n  ')}\n` +
    'Run `npm run build` (it copies the ui assets into dist) or restore ' +
    'src/reporting/ui/dashboard.html.',
  );
}

/**
 * The dashboard document.
 *
 * Read from disk on every request — deliberately NOT cached. The page is
 * served with `Cache-Control: no-store` so a UI fix shows up on Ctrl+F5;
 * a module-level cache would reintroduce exactly the "my edit did nothing
 * until I restarted the bot" problem that comment exists to prevent.
 * ~229 KB per page load is nothing next to the per-second SSE traffic.
 */
export function getDashboardHtml(): string {
  return fs.readFileSync(dashboardHtmlPath(), 'utf8');
}
