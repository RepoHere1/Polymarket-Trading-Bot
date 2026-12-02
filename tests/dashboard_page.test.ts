import { describe, it, expect } from 'vitest';
import fs from 'fs';
import { getDashboardHtml, dashboardHtmlPath } from '../src/reporting/ui/dashboard_page';

/* Locks the extraction from KAI_UI_HANDOFF.md §2: the page must stay a real
   file on disk, be reachable from both the src and dist layouts, and still be
   the whole document (not a truncated fragment). Deliberately does not pin a
   hash: the whole point of the move is that the markup gets restyled. */
describe('dashboard page asset wiring', () => {
  it('resolves dashboard.html on disk', () => {
    const p = dashboardHtmlPath();
    expect(p.endsWith('dashboard.html')).toBe(true);
    expect(fs.existsSync(p)).toBe(true);
  });

  it('serves the complete document, not a fragment', () => {
    const html = getDashboardHtml();
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html.trimEnd().endsWith('</html>')).toBe(true);
    expect(html).toContain('data-tab="dashboard"');
  });

  it('keeps the page in one piece (no accidental truncation)', () => {
    const html = getDashboardHtml();
    /* Was 226,344 chars when extracted on 2026-12-02. A floor, not an equality,
       so rows/panels can be added without touching this test. */
    expect(html.length).toBeGreaterThan(150_000);
  });

  it('still wires the endpoints the page calls', () => {
    const html = getDashboardHtml();
    for (const route of ['/api/data', '/api/wallets', '/api/whales', '/api/copy-links', '/api/stream']) {
      expect(html).toContain(route);
    }
  });
});
