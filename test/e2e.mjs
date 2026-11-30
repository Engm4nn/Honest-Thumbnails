// Browser test: the real extension on the real youtube.com, with a local stand-in for OpenAI's API.
// Nothing here talks to OpenAI. Run with `npm run e2e`; set HEADED=1 to watch it.
import { chromium } from 'playwright';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock, verdictFor } from './mock-api.mjs';

const require = createRequire(import.meta.url);
const lib = require('../extension/lib.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionDir = path.resolve(here, '../extension');
const shotsDir = path.resolve(here, 'screenshots');
const DUMMY_KEY = 'sk-e2e-not-a-real-key-0000';
const SEARCH_A = 'https://www.youtube.com/results?search_query=shark+tank+pitch';
// A channel's video grid: a different page layout, and a dozen thumbnails on one screen.
const GRID = 'https://www.youtube.com/@NASA/videos';
// The same channel's Shorts tab: a page where every thumbnail is a Short.
const SHORTS = 'https://www.youtube.com/@NASA/shorts';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? '  — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(label, fn, timeoutMs, everyMs = 500) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('timed out waiting for: ' + label);
    await sleep(everyMs);
  }
}

// What the extension should have concluded for a video: fetch the same image it would, hash it,
// and ask the mock's rule. Keyed by the image, because the image is all the API ever sees.
const expectedCache = new Map();
async function expectedFor(id) {
  if (expectedCache.has(id)) return expectedCache.get(id);
  let expected = { hash: null, detected: false };
  for (const url of lib.candidateUrls(id)) {
    const response = await fetch(url);
    if (response.status === 404) continue;
    const bytes = Buffer.from(await response.arrayBuffer());
    expected = { hash: createHash('sha256').update(bytes).digest('hex'), detected: verdictFor(bytes) };
    break;
  }
  expectedCache.set(id, expected);
  return expected;
}

// Every large thumbnail on the page with what is drawn on it.
function readThumbs(page) {
  return page.evaluate(() => {
    const re = /^https:\/\/i\d?\.ytimg\.com\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})\//;
    const box = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
    const out = [];
    for (const img of document.images) {
      const match = re.exec(img.src || '');
      const rect = img.getBoundingClientRect();
      if (!match || rect.width < 120) continue;
      const seenW = Math.max(0, Math.min(rect.right, innerWidth) - Math.max(rect.left, 0));
      const seenH = Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0));
      const badges = [];
      for (let el = img.parentElement, depth = 0; el && depth < 5; el = el.parentElement, depth += 1) {
        for (const child of el.children) {
          if (child.classList.contains('ht-badge')) badges.push(child);
        }
        if (badges.length) break;
      }
      const frame = img.closest('ytd-thumbnail, yt-thumbnail-view-model, a');
      // Every visible text label YouTube itself draws on this thumbnail (duration, "New", "LIVE"…).
      const labels = [];
      for (const el of frame ? frame.querySelectorAll('*') : []) {
        if (el.children.length || !(el.textContent || '').trim() || el.closest('.ht-badge')) continue;
        const r = el.getBoundingClientRect();
        const shown = r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' && Number(getComputedStyle(el).opacity) > 0;
        const onImage = r.left < rect.right && rect.left < r.right && r.top < rect.bottom && rect.top < r.bottom;
        if (shown && onImage) labels.push({ text: el.textContent.trim().slice(0, 16), ...box(r) });
      }
      out.push({
        id: match[1],
        // Ground truth for "this is a Short": YouTube links it to /shorts/.
        isShort: Boolean(img.closest('a[href*="/shorts/"]')),
        width: Math.round(rect.width),
        onScreen: (seenW * seenH) / (rect.width * rect.height),
        badgeIds: badges.map((badge) => badge.dataset.htId),
        badgeVisible: badges.every((badge) => badge.getBoundingClientRect().width > 0),
        badgeRect: badges[0] ? box(badges[0].getBoundingClientRect()) : null,
        labels,
        imgRect: box(rect),
      });
    }
    return out;
  });
}

// Every badge in the document must sit on a thumbnail of the video it names.
function readBadgeMismatches(page) {
  return page.evaluate(() => {
    const re = /^https:\/\/i\d?\.ytimg\.com\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})\//;
    const wrong = [];
    for (const badge of document.querySelectorAll('.ht-badge')) {
      const imgs = [...badge.parentElement.querySelectorAll('img')].map((img) => (re.exec(img.src || '') || [])[1]);
      if (!imgs.includes(badge.dataset.htId)) wrong.push({ badge: badge.dataset.htId, imgs });
    }
    return { total: document.querySelectorAll('.ht-badge').length, wrong };
  });
}

// Runs a storage read inside the extension's content-script world on the YouTube page, the one
// place the API key must not be reachable from. Returns 'DENIED: …' or 'READ: …'.
async function readStorageAsContentScript(page, extensionId) {
  const cdp = await page.context().newCDPSession(page);
  const worlds = [];
  cdp.on('Runtime.executionContextCreated', (event) => worlds.push(event.context));
  await cdp.send('Runtime.enable');
  await sleep(500);
  const world = worlds.find((context) => String(context.origin).includes(extensionId));
  if (!world) return 'NO CONTENT SCRIPT WORLD FOUND';
  const expression = `(async () => {
    try {
      const all = await chrome.storage.local.get(null);
      return 'READ: ' + Object.keys(all).join(',');
    } catch (error) {
      return 'DENIED: ' + error.message;
    }
  })()`;
  const reply = await cdp.send('Runtime.evaluate', {
    contextId: world.id,
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  await cdp.detach();
  return String(reply.result.value);
}

const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

// YouTube asks about cookies either on its own page (consent.youtube.com) or in a box on top of
// the site. Either way the test declines.
async function dismissConsent(page) {
  const reject = page.getByRole('button', { name: /reject all|afvis alle/i }).first();
  const fullPage = page.url().includes('consent.youtube.com');
  try {
    await reject.waitFor({ state: 'visible', timeout: 15000 });
  } catch {
    if (fullPage) throw new Error('BLOCKED: consent page without a "Reject all" button at ' + page.url());
    return 'no consent box appeared';
  }
  await reject.click();
  if (fullPage) {
    // The form submit goes through a couple of redirects; just wait until we are back on YouTube.
    await waitFor('to leave the consent page', async () => !page.url().includes('consent.'), 20000);
    await page.waitForLoadState('domcontentloaded').catch(() => {});
  } else {
    await reject.waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
  }
  return fullPage ? 'declined on the consent page' : 'declined in the box';
}

// The consent box can appear well after load; decline it if it is up right now.
async function declineConsentIfShown(page) {
  const reject = page.getByRole('button', { name: /reject all|afvis alle/i }).first();
  if (await reject.isVisible().catch(() => false)) {
    await reject.click().catch(() => {});
    await reject.waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
    console.log('consent: declined (late)');
  }
}

async function assertNotBlocked(page) {
  if (page.url().includes('consent.youtube.com')) await dismissConsent(page);
  if (/google\.com\/sorry|consent\.youtube\.com/.test(page.url())) {
    throw new Error('BLOCKED: YouTube sent the test browser to ' + page.url());
  }
}

// Waits until every thumbnail that is (almost) fully on screen has been through the mock.
async function waitForScreenChecked(page, mock, timeoutMs) {
  return waitFor(
    'all thumbnails on screen to be checked',
    async () => {
      const thumbs = (await readThumbs(page)).filter((thumb) => thumb.onScreen >= 0.9 && !thumb.isShort);
      if (thumbs.length < 1) return null;
      const done = new Set(mock.log.filter((entry) => entry.status === 200 && !entry.scripted).map((entry) => entry.hash));
      for (const thumb of thumbs) {
        const expected = await expectedFor(thumb.id);
        if (expected.hash && !done.has(expected.hash)) return null;
      }
      return thumbs;
    },
    timeoutMs,
    1000,
  );
}

async function assertBadgesMatch(page, label) {
  await sleep(1200); // let the last reply be painted
  const thumbs = await readThumbs(page);
  let detected = 0;
  let clean = 0;
  const problems = [];
  for (const thumb of thumbs) {
    if (thumb.isShort) {
      if (thumb.onScreen >= 0.9) seen.shorts.add(thumb.id);
      if (thumb.badgeIds.length) problems.push(`Short ${thumb.id} should have no badge`);
      continue;
    }
    const expected = await expectedFor(thumb.id);
    if (expected.detected && thumb.onScreen >= 0.9) {
      detected += 1;
      seen.flagged.add(thumb.id);
      const ok = thumb.badgeIds.length === 1 && thumb.badgeIds[0] === thumb.id && thumb.badgeVisible;
      if (!ok) problems.push(`${thumb.id} should have one badge, has ${JSON.stringify(thumb.badgeIds)}`);
    }
    if (!expected.detected) {
      clean += 1;
      if (thumb.onScreen >= 0.9) seen.clean.add(thumb.id);
      if (thumb.badgeIds.length) problems.push(`${thumb.id} should have no badge`);
    }
  }
  badgeSamples.push(...thumbs.filter((thumb) => thumb.badgeRect));
  check(`${label}: badges match the verdicts`, problems.length === 0, problems.join('; ') || `${detected} flagged, ${clean} clean`);
  return { thumbs, detected, clean };
}

// ------------------------------------------------------------------------------------------------

const mock = await startMock();
const profile = await mkdtemp(path.join(os.tmpdir(), 'ht-e2e-'));
await mkdir(shotsDir, { recursive: true });

const context = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', // the bundled build; branded Chrome ignores --load-extension
  headless: !process.env.HEADED,
  locale: 'en-US',
  viewport: { width: 1400, height: 1200 },
  args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
});

let failed = false;
let page;
let popup;
const badgeSamples = [];
const seen = { flagged: new Set(), clean: new Set(), shorts: new Set() };
try {
  const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker', { timeout: 15000 }));
  const extensionId = new URL(worker.url()).host;

  // The popup doubles as the test's handle on extension storage.
  popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  const store = (values) => popup.evaluate((v) => chrome.storage.local.set(v), values);
  const load = (keys) => popup.evaluate((k) => chrome.storage.local.get(k), keys);
  await store({ settings: { enabled: true, dailyCap: 1000, checkBase: mock.url } });

  page = context.pages().find((p) => p !== popup) || (await context.newPage());

  // ---- a. no key: nothing is sent ------------------------------------------------------------
  // Settle the cookie question once, up front, so no box turns up half-way through.
  await page.goto(GRID, { waitUntil: 'domcontentloaded' });
  console.log('consent:', await dismissConsent(page));
  await page.goto(SEARCH_A, { waitUntil: 'domcontentloaded' });
  await assertNotBlocked(page);
  await declineConsentIfShown(page);
  await waitFor('thumbnails to load', async () => (await readThumbs(page)).length >= 3, 30000);
  await sleep(8000);
  check('a. no key saved: zero requests', mock.log.length === 0, `${mock.log.length} requests`);
  check('a. no key saved: no badges', (await readBadgeMismatches(page)).total === 0);
  check('a. the content script world cannot read extension storage', (await readStorageAsContentScript(page, extensionId)).startsWith('DENIED'));

  // ---- save a key through the popup ---------------------------------------------------------
  check('popup: asks for a key', /Add an OpenAI key/.test(await popup.locator('#status-text').innerText()));
  await popup.locator('#key').fill(DUMMY_KEY);
  await popup.locator('#key-form button').click();
  await waitFor('key to be stored', async () => (await load('openaiKey')).openaiKey === DUMMY_KEY, 5000);
  check('popup: key is shown masked', (await popup.locator('#key-mask').innerText()) === lib.maskKey(DUMMY_KEY));
  check('popup: the key field is gone once saved', await popup.locator('#key-form').isHidden());

  // ---- b. badges match verdicts -------------------------------------------------------------
  await waitForScreenChecked(page, mock, 150000);
  await assertBadgesMatch(page, 'b. results page');
  await page.screenshot({ path: path.join(shotsDir, 'results.png') });
  check('popup: reports scanning', /Scanning thumbnails/.test(await popup.locator('#status-text').innerText()));
  await popup.locator('body').screenshot({ path: path.join(shotsDir, 'popup.png') });

  // ---- a page full of Shorts: nothing is sent, nothing is badged ------------------------------
  await page.goto(SHORTS, { waitUntil: 'domcontentloaded' });
  await assertNotBlocked(page);
  await declineConsentIfShown(page);
  await waitFor('Shorts to load', async () => (await readThumbs(page)).filter((t) => t.isShort && t.onScreen >= 0.9).length >= 4, 30000);
  const beforeShorts = mock.log.length;
  await sleep(10000);
  const shortsShown = (await readThumbs(page)).filter((t) => t.onScreen >= 0.9);
  check(
    'Shorts page: every thumbnail on it is recognised as a Short by the test',
    shortsShown.length >= 4 && shortsShown.every((t) => t.isShort),
    `${shortsShown.filter((t) => t.isShort).length} of ${shortsShown.length}`,
  );
  check('Shorts page: nothing was sent in 10 s', mock.log.length === beforeShorts, `${mock.log.length - beforeShorts} sent`);
  await assertBadgesMatch(page, 'Shorts page');

  // ---- e. the daily cap is a hard stop -------------------------------------------------------
  const before = (await load('checkRun')).checkRun;
  const capAt = before.checked + 3;
  await store({ settings: { enabled: true, dailyCap: capAt, checkBase: mock.url } });
  const sentBefore = mock.log.length;
  await page.goto(GRID, { waitUntil: 'domcontentloaded' });
  await assertNotBlocked(page);
  await declineConsentIfShown(page);
  await waitFor('three more checks', async () => mock.log.length >= sentBefore + 3, 90000);
  await sleep(12000);
  check('e. with 3 checks left, exactly 3 requests are sent', mock.log.length === sentBefore + 3, `${mock.log.length - sentBefore} sent`);
  const sent = new Set(mock.log.map((entry) => entry.hash));
  let waiting = 0;
  for (const thumb of (await readThumbs(page)).filter((t) => t.onScreen >= 0.9 && !t.isShort)) {
    if (!sent.has((await expectedFor(thumb.id)).hash)) waiting += 1;
  }
  check('e. …while unchecked thumbnails are still on screen', waiting > 0, `${waiting} waiting`);
  check('popup: reports the daily limit', /Daily limit reached/.test(await popup.locator('#status-text').innerText()));
  await popup.locator('body').screenshot({ path: path.join(shotsDir, 'popup-limit.png') });

  // ---- f. navigating inside YouTube ----------------------------------------------------------
  await store({ settings: { enabled: true, dailyCap: 1000, checkBase: mock.url } });
  await waitForScreenChecked(page, mock, 150000);
  await assertBadgesMatch(page, 'f. channel grid');
  await page.screenshot({ path: path.join(shotsDir, 'grid.png') });
  const onScreenIds = async () =>
    (await readThumbs(page)).filter((thumb) => thumb.onScreen >= 0.9).map((thumb) => thumb.id).sort().join(',');

  // Re-sorting swaps the videos inside the same grid: the case where YouTube reuses its nodes.
  const latestIds = await onScreenIds();
  await declineConsentIfShown(page);
  await page.getByText('Popular', { exact: true }).first().click();
  await waitFor('the grid to show other videos', async () => (await onScreenIds()) !== latestIds, 30000);
  await waitForScreenChecked(page, mock, 150000);
  await assertBadgesMatch(page, 'f. grid re-sorted in place');
  let mismatches = await readBadgeMismatches(page);
  check('f. re-sorted grid: every badge sits on its own video', mismatches.wrong.length === 0, JSON.stringify(mismatches));

  // On to a watch page by clicking, as a user would.
  const gridIds = await onScreenIds();
  await page.locator('a[href*="/watch?v="]:has(img[src*="ytimg.com/vi"])').first().click();
  await page.waitForURL(/\/watch\?v=/, { timeout: 20000 });
  await assertNotBlocked(page);
  await waitFor('the grid to leave the screen', async () => (await onScreenIds()) !== gridIds, 30000);
  const hasSidebar = await waitFor('sidebar thumbnails', async () => (await onScreenIds()).split(',').length >= 3, 25000).catch(() => false);
  if (hasSidebar) {
    await waitForScreenChecked(page, mock, 150000);
    await assertBadgesMatch(page, 'f. watch page sidebar');
  } else {
    console.log('– watch page: YouTube showed this browser no recommendations, so the sidebar was not exercised');
  }
  mismatches = await readBadgeMismatches(page);
  check('f. watch page: every badge sits on its own video', mismatches.wrong.length === 0, JSON.stringify(mismatches));
  const strays = await page.evaluate(
    () => [...document.querySelectorAll('.ht-badge')].filter((badge) => badge.getBoundingClientRect().width > 0 && !badge.parentElement.querySelector('img')).length,
  );
  check('f. watch page: no badge is left without a thumbnail', strays === 0, `${strays} stray`);
  await page.screenshot({ path: path.join(shotsDir, 'watch.png') });

  await page.goBack();
  await page.waitForURL(/\/videos/, { timeout: 20000 });
  await sleep(4000);
  await waitForScreenChecked(page, mock, 150000);
  await assertBadgesMatch(page, 'f. back on the channel grid');
  mismatches = await readBadgeMismatches(page);
  check('f. after going back: every badge sits on its own video', mismatches.wrong.length === 0, JSON.stringify(mismatches));

  // ---- d. a 429 pauses everything for Retry-After, and the pace is halved afterwards ----------
  await declineConsentIfShown(page);
  mock.failNext(429, { retryAfter: 6 });
  await page.mouse.wheel(0, 1100);
  const limited = await waitFor('the scripted 429', async () => mock.log.find((entry) => entry.status === 429), 40000);
  const index = mock.log.indexOf(limited);
  await sleep(1500);
  check(
    'popup: says the limit was hit and after how many checks',
    /rate limit was hit after \d+ checks? in \d+ (s|min)\. Resuming at/.test(await popup.locator('#status-text').innerText()),
    await popup.locator('#status-text').innerText(),
  );
  const resumed = await waitFor('scanning to resume after the 429', async () => mock.log[index + 1], 40000);
  const quietMs = resumed.at - limited.at;
  check('d. after a 429 with Retry-After: 6 nothing is sent for ≥ 5.5 s', quietMs >= 5500, `${quietMs} ms`);
  check('d. scanning resumes afterwards', quietMs < 20000 && resumed.status === 200, `${quietMs} ms`);
  const second = await waitFor('the check after that', async () => mock.log[index + 2], 40000);
  check('d. after a 429 the extension waits twice as long between checks', second.at - resumed.at >= 4900, `${second.at - resumed.at} ms`);
  check('popup: says it has slowed down', /one thumbnail every 5 s/.test(await popup.locator('#pace').innerText()), await popup.locator('#pace').innerText());

  // ---- when OpenAI reports its limit, the extension stays under it without ever hitting it ----
  // 3 per 30 s: at the learned pace alone (one every 5 s) the fourth check would be refused.
  mock.setLimit({ limit: 3, windowMs: 30000 });
  await page.mouse.wheel(0, 1100);
  const limitFrom = mock.log.length;
  await waitFor('two checks under the reported limit', async () => mock.log.length >= limitFrom + 2, 60000);
  check('popup: shows what OpenAI reports', /OpenAI reports \d of 3 requests left/.test(await popup.locator('#pace').innerText()), await popup.locator('#pace').innerText());
  await waitFor('seven checks under the reported limit', async () => mock.log.length >= limitFrom + 7, 150000);
  const underLimit = mock.log.slice(limitFrom);
  check(
    'reported limit of 3 per 30 s: more than two windows of checks and not one 429',
    underLimit.every((entry) => entry.status === 200),
    underLimit.map((entry) => entry.status).join(' '),
  );
  const spanMs = underLimit[6].at - underLimit[0].at;
  check('…and it really was held back by the limit', spanMs >= 55000, `${Math.round(spanMs / 1000)} s for 7 checks`);
  mock.setLimit(null);

  // ---- an account without credit is not a rate limit: stop, and say so -------------------------
  const creditFrom = mock.log.length;
  mock.failNext(429, { body: { error: { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', code: 'insufficient_quota' } } });
  await page.mouse.wheel(0, 1100);
  const broke = await waitFor('the scripted no-credit answer', async () => mock.log.slice(creditFrom).find((e) => e.status === 429), 60000);
  await sleep(9000);
  check('no credit: nothing more is sent', mock.log.indexOf(broke) === mock.log.length - 1, `${mock.log.length - 1 - mock.log.indexOf(broke)} more`);
  check('popup: says the account has no credit', /no credit left/.test(await popup.locator('#status-text').innerText()), await popup.locator('#status-text').innerText());
  check('popup: quotes what OpenAI said', /OpenAI said: “You exceeded your current quota/.test(await popup.locator('#pace').innerText()));
  await popup.locator('#enabled').uncheck({ force: true });
  await popup.locator('#enabled').check({ force: true });
  const afterBroke = mock.log.length;
  await waitFor('scanning to resume after switching off and on', async () => mock.log.length > afterBroke, 40000);
  check('no credit: switching off and on resumes', mock.log[afterBroke].status === 200);

  // ---- an answer the extension cannot read stops scanning instead of burning checks ----------
  mock.failNext(200, { body: { something: 'else' } });
  await page.mouse.wheel(0, 1100);
  const odd = await waitFor('the scripted unreadable answer', async () => mock.log.find((e) => e.scripted && e.status === 200), 40000);
  await sleep(9000);
  check('unreadable answer: nothing more is sent', mock.log.indexOf(odd) === mock.log.length - 1, `${mock.log.length - 1 - mock.log.indexOf(odd)} more`);
  check('popup: says scanning stopped', /cannot read/.test(await popup.locator('#status-text').innerText()));
  await popup.locator('#enabled').uncheck({ force: true });
  await popup.locator('#enabled').check({ force: true });
  const afterOdd = mock.log.length;
  await waitFor('scanning to resume after switching off and on', async () => mock.log.length > afterOdd, 30000);
  check('unreadable answer: switching off and on resumes', mock.log[afterOdd].status === 200);

  // ---- a rejected key stops scanning until another key is saved ------------------------------
  mock.failNext(401);
  await page.mouse.wheel(0, 1100);
  const rejected = await waitFor('the scripted 401', async () => mock.log.find((e) => e.status === 401), 40000);
  await sleep(9000);
  check('rejected key: nothing more is sent', mock.log.indexOf(rejected) === mock.log.length - 1, `${mock.log.length - 1 - mock.log.indexOf(rejected)} more`);
  check('popup: says the key was rejected', /rejected this key/.test(await popup.locator('#status-text').innerText()));
  await popup.locator('#remove-key').click();
  await popup.locator('#key').fill(DUMMY_KEY + '-second');
  await popup.locator('#key-form button').click();
  const afterRejected = mock.log.length;
  await waitFor('scanning to resume with the new key', async () => mock.log.length > afterRejected, 30000);
  check('rejected key: a newly saved key resumes scanning', mock.log[afterRejected].status === 200);
  await waitForScreenChecked(page, mock, 150000);
  await assertBadgesMatch(page, 'after the pauses');

  check(
    'b. the run saw both flagged and clean thumbnails',
    seen.flagged.size > 0 && seen.clean.size > 0,
    `${seen.flagged.size} flagged, ${seen.clean.size} clean`,
  );

  // ---- Shorts are skipped: never sent, never badged ------------------------------------------
  const sentHashes = new Set(mock.log.map((entry) => entry.hash));
  let shortsSent = 0;
  for (const id of seen.shorts) {
    const expected = await expectedFor(id);
    if (expected.hash && sentHashes.has(expected.hash)) shortsSent += 1;
  }
  check('Shorts on screen were never sent to the API', seen.shorts.size > 0 && shortsSent === 0, `${seen.shorts.size} Shorts seen, ${shortsSent} sent`);

  // ---- g. badge never covers the duration label ---------------------------------------------
  check(
    'badge sits inside its thumbnail, bottom left',
    badgeSamples.length > 0 &&
      badgeSamples.every(
        (thumb) =>
          thumb.badgeRect.left >= thumb.imgRect.left &&
          thumb.badgeRect.left - thumb.imgRect.left < 20 &&
          thumb.badgeRect.right <= thumb.imgRect.right &&
          thumb.badgeRect.bottom <= thumb.imgRect.bottom &&
          thumb.imgRect.bottom - thumb.badgeRect.bottom < 20,
      ),
    `${badgeSamples.length} badges`,
  );
  const collisions = [];
  let labelled = 0;
  for (const thumb of badgeSamples) {
    if (thumb.labels.length) labelled += 1;
    for (const label of thumb.labels) {
      if (overlaps(thumb.badgeRect, label)) collisions.push(`${thumb.id} "${label.text}"`);
    }
  }
  check(
    "g. badge does not cover any of YouTube's own labels on the thumbnail",
    labelled > 0 && collisions.length === 0,
    collisions.join(', ') || `${badgeSamples.length} flagged thumbnails seen, ${labelled} with labels`,
  );

  // ---- c + h. what the API saw over the whole run --------------------------------------------
  const served = mock.log.filter((entry) => entry.status === 200 && !entry.scripted);
  const hashes = served.map((entry) => entry.hash);
  check('c. no image was sent twice', new Set(hashes).size === hashes.length, `${hashes.length} served`);
  let minGap = Infinity;
  for (let i = 1; i < mock.log.length; i += 1) minGap = Math.min(minGap, mock.log[i].at - mock.log[i - 1].at);
  check('c. requests are never closer than 2.4 s', minGap >= 2400, `closest: ${minGap} ms over ${mock.log.length} requests`);
  check(
    'h. the stored key never left the browser',
    mock.log.every((entry) => entry.auth === 'Bearer ' + lib.LOCAL_CHECK_TOKEN),
  );
  check(
    'the upload is a JPEG named thumbnail.jpg with no video id in it',
    mock.log.every((entry) => /filename="thumbnail\.jpg"/.test(entry.partHeaders || '') && /image\/jpeg/i.test(entry.partHeaders || '')),
  );
} catch (error) {
  failed = true;
  console.error('\n✖ ' + error.message);
  try {
    const thumbs = await readThumbs(page);
    console.error('  url:', page.url());
    console.error('  thumbnails:', thumbs.length, 'on screen:', thumbs.filter((t) => t.onScreen >= 0.9).length);
    console.error('  stored:', JSON.stringify(await popup.evaluate(() => chrome.storage.local.get(['settings', 'checkRun']))));
    console.error('  popup status:', await popup.locator('#status-text').innerText());
    console.error('  requests:', mock.log.length, 'last:', JSON.stringify(mock.log.slice(-3).map((e) => ({ status: e.status, agoMs: Date.now() - e.at }))));
    await page.screenshot({ path: path.join(shotsDir, 'failure.png') });
  } catch (inner) {
    console.error('  (no diagnostics: ' + inner.message + ')');
  }
} finally {
  await context.close().catch(() => {});
  await mock.close();
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}

const bad = results.filter((result) => !result.ok);
console.log(`\n${results.length - bad.length}/${results.length} checks passed${failed ? ', run aborted' : ''}`);
process.exit(failed || bad.length ? 1 : 0);
