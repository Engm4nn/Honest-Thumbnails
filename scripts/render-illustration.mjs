// Renders docs/illustration/badges.html to docs/images/badges.png, the picture in the README.
// The page uses the extension's real stylesheet, so the picture cannot drift from the badges.
import { chromium } from 'playwright';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1120, height: 400 }, deviceScaleFactor: 2 });
await page.goto(pathToFileURL(path.join(root, 'docs/illustration/badges.html')).href);
await page.locator('body').screenshot({ path: path.join(root, 'docs/images/badges.png') });
await browser.close();
console.log('docs/images/badges.png written');
