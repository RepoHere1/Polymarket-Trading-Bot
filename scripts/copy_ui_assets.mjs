/* Copy the dashboard's static assets into dist.
 *
 * tsc only emits .js, and `dist/` is gitignored, so a fresh `npm run build`
 * would otherwise leave dist/reporting/ui empty and the dashboard with no
 * page to serve. src/reporting/ui/dashboard_page.ts falls back to the source
 * tree, but shipping the copy keeps `node dist/cli.js` self-contained.
 *
 * No dependencies: runs on plain node, same as the rest of the toolchain.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FROM = path.join(ROOT, 'src', 'reporting', 'ui');
const TO = path.join(ROOT, 'dist', 'reporting', 'ui');

const ASSET_EXT = new Set(['.html', '.css', '.js', '.svg', '.png', '.ico', '.woff2']);

if (!fs.existsSync(FROM)) {
  console.error(`copy_ui_assets: missing ${FROM}`);
  process.exit(1);
}

fs.mkdirSync(TO, { recursive: true });

let copied = 0;
for (const entry of fs.readdirSync(FROM, { withFileTypes: true })) {
  if (!entry.isFile()) continue;
  if (!ASSET_EXT.has(path.extname(entry.name).toLowerCase())) continue;
  fs.copyFileSync(path.join(FROM, entry.name), path.join(TO, entry.name));
  copied += 1;
  console.log(`copied ${entry.name} -> dist/reporting/ui/`);
}

/* A dashboard with no page is a broken dashboard: fail the build, loudly. */
if (!fs.existsSync(path.join(TO, 'dashboard.html'))) {
  console.error('copy_ui_assets: dashboard.html did not make it into dist');
  process.exit(1);
}

console.log(`copy_ui_assets: ${copied} asset(s) copied`);
