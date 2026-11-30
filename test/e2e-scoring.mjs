// Browser test for the Gemini side: the real extension on the real youtube.com, with local
// stand-ins for BOTH OpenAI's check and Google's Gemini. Nothing here talks to either company.
// Run with `npm run e2e:scoring`; set HEADED=1 to watch it.
//
// What it establishes:
//   - "Likely AI" is drawn from a high Gemini score, "Verified AI" only from the check;
//   - scores decide which thumbnail is checked first, with every fifth check as a control;
//   - a thumbnail is sent to Gemini once, and nothing is sent while scanning is switched off;
//   - the two API keys never reach the wrong service.
import { chromium } from 'playwright';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock, verdictFor, scoreFor, MOCK_SCORES } from './mock-api.mjs';

const require = createRequire(import.meta.url);
const lib = require('../extension/lib.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionDir = path.resolve(here, '../extension');
const shotsDir = path.resolve(here, 'screenshots');
const GRID = 'https://www.youtube.com/@NASA/videos';
const OPENAI_KEY = 'sk-e2e-not-a-real-key-0000';
const GEMINI_KEY = 'gm-e2e-not-a-real-key-0000';
// "Likely AI" from 75 up in this test: the stand-in's scores are 78 (likely), 74 (just not) and 15.
const LIKELY_AT = 75;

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
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

// What each stand-in will say about a video, worked out the same way the extension gets there:
// the check sees the largest thumbnail, Gemini a small one.
const verdicts = new Map();
async function verdictOf(id) {
  if (!verdicts.has(id)) {
    let found = { hash: null, detected: false };
    for (const url of lib.candidateUrls(id)) {
      const response = await fetch(url);
      if (response.status === 404) continue;
      const bytes = Buffer.from(await response.arrayBuffer());
      found = { hash: sha(bytes), detected: verdictFor(bytes) };
      break;
    }
    verdicts.set(id, found);
  }
  return verdicts.get(id);
}
const scoreViews = new Map();
async function scoreViewOf(id) {
  if (!scoreViews.has(id)) {
    let found = { hash: null, score: null };
    for (const url of lib.scoringThumbUrls(id)) {
      const response = await fetch(url);
      if (!response.ok) continue;
      const bytes = Buffer.from(await response.arrayBuffer());
      found = { hash: sha(bytes), score: scoreFor(bytes) };
      break;
    }
    scoreViews.set(id, found);
  }
  return scoreViews.get(id);
}

// Regular (non-Shorts) thumbnails with their place on screen and the kind of badge on them.
function readThumbs(page) {
  return page.evaluate(() => {
    const re = /^https:\/\/i\d?\.ytimg\.com\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})\//;
    const out = [];
    for (const img of document.images) {
      const match = re.exec(img.src || '');
      const rect = img.getBoundingClientRect();
      if (!match || rect.width < 120 || img.closest('a[href*="/shorts/"]')) continue;
      const seenW = Math.max(0, Math.min(rect.right, innerWidth) - Math.max(rect.left, 0));
      const seenH = Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0));
      const badges = [];
      for (let el = img.parentElement, depth = 0; el && depth < 5 && !badges.length; el = el.parentElement, depth += 1) {
        for (const child of el.children) {
          if (!child.classList.contains('ht-badge')) continue;
          const shown = [...child.children].find((part) => getComputedStyle(part).display !== 'none');
          badges.push({ id: child.dataset.htId, kind: child.dataset.htKind, text: shown ? shown.textContent : '' });
        }
      }
      out.push({ id: match[1], onScreen: (seenW * seenH) / (rect.width * rect.height), top: rect.top, left: rect.left, badges });
    }
    return out;
  });
}
const kindOf = (thumb) => (thumb.badges.length === 1 && thumb.badges[0].id === thumb.id ? thumb.badges[0].kind : thumb.badges.length ? 'WRONG' : 'none');

async function declineConsent(page) {
  const reject = page.getByRole('button', { name: /reject all|afvis alle/i }).first();
  const fullPage = page.url().includes('consent.youtube.com');
  try {
    await reject.waitFor({ state: 'visible', timeout: fullPage ? 15000 : 6000 });
  } catch {
    if (fullPage) throw new Error('BLOCKED: consent page without a "Reject all" button');
    return;
  }
  await reject.click();
  if (fullPage) {
    await waitFor('to leave the consent page', async () => !page.url().includes('consent.'), 20000);
    await page.waitForLoadState('domcontentloaded').catch(() => {});
  }
}

const mock = await startMock();
const profile = await mkdtemp(path.join(os.tmpdir(), 'ht-scoring-'));
await mkdir(shotsDir, { recursive: true });
const context = await chromium.launchPersistentContext(profile, {
  channel: 'chromium',
  headless: !process.env.HEADED,
  locale: 'en-US',
  viewport: { width: 1400, height: 1200 },
  args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
});

let failed = false;
let page;
let popup;
try {
  const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker', { timeout: 15000 }));
  const extensionId = new URL(worker.url()).host;
  popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  const store = (values) => popup.evaluate((v) => chrome.storage.local.set(v), values);
  const load = (keys) => popup.evaluate((k) => chrome.storage.local.get(k), keys);
  const settings = { enabled: true, dailyCap: 1000, likelyAt: LIKELY_AT, checkBase: mock.url, scoringBase: mock.url };
  await store({ settings });
  const scoringText = () => popup.locator('#scoring-text').innerText();

  page = context.pages().find((p) => p !== popup) || (await context.newPage());
  const onScreen = async () => (await readThumbs(page)).filter((thumb) => thumb.onScreen >= 0.9);
  const served = () => mock.log.filter((entry) => entry.status === 200);
  const servedHashes = () => served().map((entry) => entry.hash);
  const scoredHashes = (from = 0) => new Set(mock.scoringLog.slice(from).flatMap((entry) => entry.hashes));

  // Scrolls on until at least four thumbnails that have not been on screen before are showing.
  // One scroll is not always enough: YouTube loads further rows only when the end comes near.
  const seenIds = new Set();
  async function revealFresh() {
    for (const thumb of await readThumbs(page)) if (thumb.onScreen >= 0.5) seenIds.add(thumb.id);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await page.mouse.wheel(0, 1100);
      await sleep(2000);
      const fresh = (await onScreen()).filter((thumb) => !seenIds.has(thumb.id));
      if (fresh.length >= 4) return fresh;
    }
    throw new Error('could not scroll to thumbnails that had not been on screen before');
  }
  // Waits until Gemini's stand-in has been sent every thumbnail now fully on screen.
  async function waitForScored(label) {
    return waitFor(
      label,
      async () => {
        const shown = await onScreen();
        const sent = scoredHashes();
        for (const thumb of shown) if (!sent.has((await scoreViewOf(thumb.id)).hash)) return null;
        return shown.length ? shown : null;
      },
      60000,
      1000,
    );
  }
  // Waits until the check's stand-in has answered for every thumbnail now fully on screen.
  async function waitForChecked(label) {
    return waitFor(
      label,
      async () => {
        const shown = await onScreen();
        const done = new Set(servedHashes());
        for (const thumb of shown) if (!done.has((await verdictOf(thumb.id)).hash)) return null;
        return shown.length ? shown : null;
      },
      200000,
      1000,
    );
  }
  // The badge each fully visible thumbnail should carry, from what the stand-ins say.
  async function badgeProblems({ checked }) {
    await sleep(1500); // let the last replies be painted
    const problems = [];
    const seen = { verified: 0, likely: 0, none: 0 };
    for (const thumb of await onScreen()) {
      const score = (await scoreViewOf(thumb.id)).score;
      const detected = checked && (await verdictOf(thumb.id)).detected;
      const want = detected ? 'verified' : score >= LIKELY_AT ? 'likely' : 'none';
      seen[want] += 1;
      if (kindOf(thumb) !== want) problems.push(`${thumb.id} (score ${score}${detected ? ', confirmed' : ''}) shows ${kindOf(thumb)}, expected ${want}`);
    }
    return { problems, seen };
  }

  await page.goto(GRID, { waitUntil: 'domcontentloaded' });
  await declineConsent(page);
  await waitFor('the grid', async () => (await onScreen()).length >= 6, 40000);

  // ---- the popup refuses a key pasted into the wrong field -----------------------------------
  await popup.locator('#gkey').fill('sk-this-is-an-openai-style-key');
  await popup.locator('#gkey-form button').click();
  check('popup: an OpenAI-style key is refused in the Gemini field', !(await load('geminiKey')).geminiKey && /not saved/.test(await popup.locator('#gkey-hint').innerText()));
  await popup.locator('#key').fill('AIzaThisIsAGoogleStyleKey');
  await popup.locator('#key-form button').click();
  check('popup: a key that is not an OpenAI key is refused in the OpenAI field', !(await load('openaiKey')).openaiKey && /not saved/.test(await popup.locator('#key-hint').innerText()));

  // ---- a Gemini key alone is a working setup: "Likely AI" badges and no checks ----------------
  await popup.locator('#gkey').fill(GEMINI_KEY);
  await popup.locator('#gkey-form button').click();
  await waitFor('the Gemini key to be stored', async () => (await load('geminiKey')).geminiKey === GEMINI_KEY, 5000);
  const firstScreen = await waitForScored('the first screen to be scored');
  let outcome = await badgeProblems({ checked: false });
  check('Gemini key only: high scores show "Likely AI", the rest nothing', outcome.problems.length === 0 && outcome.seen.likely > 0 && outcome.seen.none > 0, outcome.problems.join('; ') || JSON.stringify(outcome.seen));
  check('Gemini key only: nothing goes to the check service', mock.log.length === 0, `${mock.log.length} check requests`);
  check('one screen is covered by few requests, not one per row', mock.scoringLog.length <= Math.ceil(firstScreen.length / 4) + 1, `${mock.scoringLog.length} requests for ${firstScreen.length} thumbnails on screen`);
  const likelyBadge = (await onScreen()).find((thumb) => kindOf(thumb) === 'likely');
  check('the "Likely AI" badge says so', Boolean(likelyBadge) && likelyBadge.badges[0].text === 'Likely AI', likelyBadge ? likelyBadge.badges[0].text : 'no such badge');
  await page.screenshot({ path: path.join(shotsDir, 'likely-only.png') });

  // ---- the popup's settings reach an open page at once, without a reload -----------------------
  const hasLikely = async () => (await onScreen()).some((thumb) => kindOf(thumb) === 'likely');
  await popup.locator('#likely-at').fill('79');
  await popup.locator('#likely-at').blur();
  check('raising the cut-off above the scores removes "Likely AI" at once', Boolean(await waitFor('badges to go', async () => !(await hasLikely()), 6000).catch(() => false)));
  await popup.locator('#likely-at').fill(String(LIKELY_AT));
  await popup.locator('#likely-at').blur();
  check('lowering it again brings them back', Boolean(await waitFor('badges to return', hasLikely, 6000).catch(() => false)));

  await popup.locator('#remove-gkey').click();
  check('removing the Gemini key takes "Likely AI" away at once', Boolean(await waitFor('badges to go', async () => !(await hasLikely()), 6000).catch(() => false)));
  const requestsBefore = mock.scoringLog.length;
  await popup.locator('#gkey').fill(GEMINI_KEY);
  await popup.locator('#gkey-form button').click();
  const back = await waitFor('badges to return', hasLikely, 15000).catch(() => false);
  check('saving it again brings them back from memory, without asking Gemini again', Boolean(back) && mock.scoringLog.length === requestsBefore, `${mock.scoringLog.length - requestsBefore} new requests`);

  // ---- order: known scores decide which thumbnail is checked first ----------------------------
  // Give the thumbnails on screen known scores, highest at the bottom, so the order by score is
  // the opposite of top to bottom. Then load the page afresh with both keys saved but scanning
  // switched off, and switch it on only when all of them are on screen: that way each pick has
  // the same thumbnails to choose from, however slowly the page loaded them.
  const seeded = (await onScreen()).sort((a, b) => a.top - b.top || a.left - b.left);
  // All above the stand-in's own top score, so a partly visible thumbnail that was not seeded
  // can never outrank a seeded one; and all high enough to be "likely".
  const seedScore = new Map(seeded.map((thumb, index) => [thumb.id, Math.max(...MOCK_SCORES) + 2 + index]));
  await page.goto('about:blank');
  const stamp = Date.now();
  await store(Object.fromEntries([...seedScore].map(([id, score]) => ['g:' + id, { p: score, t: stamp }])));
  await popup.locator('#key').fill(OPENAI_KEY);
  await popup.locator('#key-form button').click();
  await waitFor('the OpenAI key to be stored', async () => (await load('openaiKey')).openaiKey === OPENAI_KEY, 5000);
  for (const id of seedScore.keys()) await Promise.all([verdictOf(id), scoreViewOf(id)]);

  await store({ settings: { ...settings, enabled: false } });
  const scoringWhileOff = mock.scoringLog.length;
  await page.goto(GRID, { waitUntil: 'domcontentloaded' });
  const seededHashes = new Map();
  for (const id of seedScore.keys()) seededHashes.set((await verdictOf(id)).hash, id);
  await waitFor(
    'the seeded thumbnails to be back on screen',
    async () => {
      const shown = new Set((await onScreen()).map((thumb) => thumb.id));
      return [...seedScore.keys()].every((id) => shown.has(id));
    },
    40000,
  );
  await sleep(3500);
  check('scanning off: nothing goes to either service', mock.scoringLog.length === scoringWhileOff && mock.log.length === 0, `${mock.scoringLog.length - scoringWhileOff} to Gemini, ${mock.log.length} checks`);
  const beforeChecks = new Map((await onScreen()).filter((thumb) => seedScore.has(thumb.id)).map((thumb) => [thumb.id, kindOf(thumb)]));
  check('scanning off: scores already known still show as "Likely AI"', beforeChecks.size === seedScore.size && [...beforeChecks.values()].every((kind) => kind === 'likely'), [...beforeChecks.values()].join(' '));

  await popup.locator('#enabled').check({ force: true });
  await waitFor(
    'every seeded thumbnail to be checked',
    async () => {
      const done = new Set(servedHashes());
      return [...seededHashes.keys()].every((hash) => done.has(hash));
    },
    180000,
    1000,
  );
  const sequence = servedHashes();
  // The page hears that scores are in use the moment scanning is switched on, so normally even
  // the first check goes by score. If that check happened to leave a few milliseconds before the
  // news arrived it went top to bottom instead, so the first one is left out of the order test.
  // After it, every fifth check on the page is the control and all the others go by score.
  const scoreAt = (index) => seedScore.get(seededHashes.get(sequence[index]));
  const isControl = (index) => (index + 1) % lib.CONTROL_EVERY === 0;
  const byScore = sequence.map((hash, index) => index).filter((index) => index > 0 && !isControl(index) && seededHashes.has(sequence[index])).map(scoreAt);
  check('order: thumbnails are checked from the highest score down', byScore.length >= 4 && byScore.every((score, index) => index === 0 || score <= byScore[index - 1]), byScore.join(' '));
  const remaining = [...seedScore].filter(([id]) => id !== seededHashes.get(sequence[0])).map(([, score]) => score);
  check('order: the first check by score is the highest-scored thumbnail left, not the next one down the page', scoreAt(1) === Math.max(...remaining), `it had ${scoreAt(1)}, highest left was ${Math.max(...remaining)}`);
  // A control pick ignores the scores: it must be the top-most seeded thumbnail still unchecked,
  // which here is the one with the LOWEST score left (scores were handed out rising down the page).
  const controlProblems = [];
  let controls = 0;
  sequence.forEach((hash, index) => {
    if (!isControl(index)) return;
    const left = [...seedScore].filter(([id]) => !sequence.slice(0, index).some((earlier) => seededHashes.get(earlier) === id)).map(([, score]) => score);
    if (!left.length) return;
    controls += 1;
    if (scoreAt(index) !== Math.min(...left)) controlProblems.push(`check ${index + 1} had ${scoreAt(index)}, lowest left was ${Math.min(...left)}`);
  });
  check('control: every fifth check takes the top-most thumbnail whatever its score', controls >= 1 && controlProblems.length === 0, controlProblems.join('; ') || `${controls} control check(s)`);

  // ---- the two badges: the check decides "Verified", the score only "Likely" ------------------
  await sleep(1500);
  const afterChecks = new Map((await onScreen()).filter((thumb) => seedScore.has(thumb.id)).map((thumb) => [thumb.id, thumb]));
  const badgeMistakes = [];
  let upgraded = 0;
  let stayedLikely = 0;
  for (const [id, thumb] of afterChecks) {
    const detected = (await verdictOf(id)).detected;
    const want = detected ? 'verified' : 'likely';
    if (kindOf(thumb) !== want) badgeMistakes.push(`${id} shows ${kindOf(thumb)}, expected ${want}`);
    if (detected && beforeChecks.get(id) === 'likely') upgraded += 1;
    if (!detected) stayedLikely += 1;
  }
  check('badges: a confirmed thumbnail shows "Verified AI", an unconfirmed high score stays "Likely AI"', badgeMistakes.length === 0, badgeMistakes.join('; '));
  check('badges: "Likely AI" turns into "Verified AI" on the same thumbnail once the check confirms', upgraded > 0, `${upgraded} upgraded`);
  check('badges: a negative check does not remove "Likely AI"', stayedLikely > 0, `${stayedLikely} stayed`);
  const verifiedBadge = [...afterChecks.values()].find((thumb) => kindOf(thumb) === 'verified');
  check('the "Verified AI" badge says so', Boolean(verifiedBadge) && verifiedBadge.badges[0].text === '✓ Verified AI', verifiedBadge ? verifiedBadge.badges[0].text : 'no such badge');
  const sentSinceReload = scoredHashes(scoringWhileOff);
  check('scores already known were not asked for again', [...seedScore.keys()].every((id) => !sentSinceReload.has(scoreViews.get(id).hash)));
  await page.screenshot({ path: path.join(shotsDir, 'scoring-grid.png') });

  // ---- the popup's comparison matches what the stand-ins saw ----------------------------------
  // Checks keep arriving while this is read, so look until popup and stand-in agree at one
  // moment. Every check is in the comparison, except possibly the very first (see above).
  const agreed = await waitFor(
    'the popup comparison to match what the stand-in saw',
    async () => {
      const text = await scoringText();
      const counted = /In Gemini’s order: watermark in (\d+) of (\d+) checked\. Top to bottom: (\d+) of (\d+)\./.exec(text);
      const now = served();
      if (!counted || !now.length) return null;
      const total = Number(counted[2]) + Number(counted[4]);
      const hits = Number(counted[1]) + Number(counted[3]);
      const allHits = now.filter((entry) => entry.detected).length;
      const everyCheck = total === now.length && hits === allHits;
      const allButFirst = total === now.length - 1 && hits === allHits - (now[0].detected ? 1 : 0);
      const controls = Number(counted[4]) === Math.floor(now.length / lib.CONTROL_EVERY);
      return (everyCheck || allButFirst) && controls ? text : null;
    },
    20000,
    300,
  ).catch(() => null);
  check('popup: the comparison adds up to the checks that were made', Boolean(agreed), agreed || (await scoringText()));
  await popup.locator('body').screenshot({ path: path.join(shotsDir, 'popup-scoring.png') });

  // ---- a new screen: sent to Gemini once, in few requests, and the answer decides order and badges
  const scoringBefore = mock.scoringLog.length;
  await revealFresh();
  await waitForScored('the new screen to be scored');
  const request = mock.scoringLog.slice(scoringBefore).sort((a, b) => b.images - a.images)[0];
  check(
    'request to Gemini: one batch, the stand-in token, the documented settings',
    request.status === 200 && request.images <= lib.SCORING_BATCH && request.key === lib.LOCAL_SCORING_TOKEN && request.model === lib.SCORING_MODEL && request.thinking === 'minimal' && request.resolutions.every((value) => value === 'medium') && request.revision === lib.GEMINI_API_REVISION,
    `${request.images} images, model ${request.model}`,
  );
  check('request to Gemini: carries no video id', !/[?&]v=|ytimg|watch/.test(request.raw) && !(await onScreen()).some((thumb) => request.raw.includes(thumb.id)));
  await sleep(1500);
  let stored = 0;
  let matching = 0;
  const batchByCheckHash = new Map();
  for (const thumb of await onScreen()) {
    const view = await scoreViewOf(thumb.id);
    if (!request.hashes.includes(view.hash)) continue;
    stored += 1;
    const entry = (await load('g:' + thumb.id))['g:' + thumb.id];
    if (entry && entry.p === view.score) matching += 1;
    batchByCheckHash.set((await verdictOf(thumb.id)).hash, thumb.id);
  }
  check('scores are stored per video', stored >= 3 && matching === stored, `${matching} of ${stored}`);

  await waitForChecked('the new screen to be checked');
  const live = [];
  served().forEach((entry, index) => {
    if (entry.at <= request.at || isControl(index) || !batchByCheckHash.has(entry.hash)) return;
    live.push(scoreViews.get(batchByCheckHash.get(entry.hash)).score);
  });
  live.shift(); // the first one may have been picked just before the answer arrived
  check('order from a live answer: on a new screen, higher scores are checked before lower ones', new Set(live).size >= 2 && live.every((score, index) => index === 0 || score <= live[index - 1]), live.join(' '));
  outcome = await badgeProblems({ checked: true });
  check(
    'badges on the new screen: confirmed → Verified, high score → Likely, just under the cut-off or low → none',
    outcome.problems.length === 0 && outcome.seen.verified > 0 && outcome.seen.none > 0,
    outcome.problems.join('; ') || JSON.stringify(outcome.seen),
  );
  check('neither key ever left the browser', mock.scoringLog.every((entry) => entry.key === lib.LOCAL_SCORING_TOKEN) && mock.log.every((entry) => entry.auth === 'Bearer ' + lib.LOCAL_CHECK_TOKEN));
  await page.screenshot({ path: path.join(shotsDir, 'two-badges.png') });

  // ---- scoring goes on while OpenAI refuses checks ---------------------------------------------
  mock.failNext(429, { retryAfter: 30 });
  const refusedFrom = mock.log.length;
  await revealFresh();
  const refusal = await waitFor('the refused check', async () => mock.log.slice(refusedFrom).find((entry) => entry.status === 429), 40000);
  // Now, with checks paused, move on to thumbnails that have not been seen: they must still be scored.
  const scoredFrom = mock.scoringLog.length;
  await revealFresh();
  await waitForScored('the screen to be scored while checks are refused');
  const inPause = (entry) => entry.at > refusal.at && entry.at < refusal.at + 28000;
  const scoredInPause = mock.scoringLog.slice(scoredFrom).filter(inPause);
  const checksInPause = mock.log.filter(inPause);
  check('checks refused by OpenAI: Gemini still scores what is on screen', scoredInPause.length >= 1 && checksInPause.length === 0, `${scoredInPause.length} requests to Gemini, ${checksInPause.length} checks in the pause`);

  // ---- an answer that covers only some images: the rest are not sent again ---------------------
  mock.failNextScoring(200, { status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: '[{"i":1,"p":70},{"i":99,"p":50},{"i":1,"p":5}]' }] }] });
  const partialFrom = mock.scoringLog.length;
  await revealFresh();
  const partial = await waitFor('the partly answered request', async () => mock.scoringLog[partialFrom], 60000);
  await sleep(14000);
  const later = scoredHashes(partialFrom + 1);
  check('a partly answered request is not repeated for the unanswered thumbnails', partial.images >= 2 && partial.hashes.every((hash) => !later.has(hash)), `${partial.images} images, ${mock.scoringLog.length - partialFrom - 1} later requests`);

  // ---- a thumbnail verified from memory is never sent to Gemini --------------------------------
  // Forget every score, reload the top of the page: the checks made there are remembered, so the
  // confirmed thumbnails are "Verified AI" at once and need no score; the others get one.
  await popup.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    await chrome.storage.local.remove(Object.keys(all).filter((key) => key.startsWith('g:')));
  });
  const reloadFrom = mock.scoringLog.length;
  await page.goto(GRID, { waitUntil: 'domcontentloaded' });
  await waitFor('the grid again', async () => (await onScreen()).length >= 6, 40000);
  await waitFor('the reloaded screen to be scored', async () => mock.scoringLog.length > reloadFrom, 60000);
  await sleep(6000);
  const resent = scoredHashes(reloadFrom);
  let verifiedSent = 0;
  let verifiedSeen = 0;
  let cleanSent = 0;
  for (const thumb of await onScreen()) {
    if (!seedScore.has(thumb.id)) continue;
    const wasSent = resent.has(scoreViews.get(thumb.id).hash);
    if ((await verdictOf(thumb.id)).detected) {
      verifiedSeen += 1;
      if (wasSent) verifiedSent += 1;
    } else if (wasSent) {
      cleanSent += 1;
    }
  }
  check('a thumbnail verified from memory is not sent to Gemini', verifiedSeen > 0 && verifiedSent === 0, `${verifiedSent} of ${verifiedSeen} verified thumbnails sent`);
  check('…while an unconfirmed one without a score is', cleanSent > 0, `${cleanSent} sent`);

  // ---- Google rejecting the key stops the scoring and nothing else ------------------------------
  mock.failNextScoring(401, { error: { code: 'authentication', message: 'The API key is missing, invalid, or expired' } });
  const rejectedFrom = mock.scoringLog.length;
  const checksBefore = mock.log.length;
  await revealFresh();
  await waitFor('the rejected request', async () => mock.scoringLog[rejectedFrom], 60000);
  await sleep(12000);
  check('rejected Gemini key: no further requests to Gemini', mock.scoringLog.length === rejectedFrom + 1, `${mock.scoringLog.length - rejectedFrom - 1} more`);
  check('rejected Gemini key: the checks go on', mock.log.length > checksBefore && mock.log.slice(checksBefore).every((entry) => entry.status === 200), `${mock.log.length - checksBefore} checks meanwhile`);
  check('popup: says Google did not accept the key and quotes it', /did not accept this key/.test(await scoringText()) && /Google said: “The API key is missing/.test(await scoringText()), await scoringText());
  check('popup: the main status is untouched by Gemini’s trouble', /Scanning thumbnails|Going slowly/.test(await popup.locator('#status-text').innerText()), await popup.locator('#status-text').innerText());

  // ---- with the Gemini key removed: no requests, and after a reload no "Likely AI" -------------
  await popup.locator('#remove-gkey').click();
  await waitFor('the Gemini key to be removed', async () => !(await load('geminiKey')).geminiKey, 5000);
  const removedFrom = mock.scoringLog.length;
  await page.goto(GRID, { waitUntil: 'domcontentloaded' });
  await waitFor('the grid once more', async () => (await onScreen()).length >= 6, 40000);
  await sleep(8000);
  const kindsAfterRemoval = (await onScreen()).map(kindOf);
  check('Gemini key removed: nothing more goes to Gemini', mock.scoringLog.length === removedFrom, `${mock.scoringLog.length - removedFrom} requests`);
  check('Gemini key removed: no "Likely AI" after a reload, "Verified AI" stays', !kindsAfterRemoval.includes('likely') && kindsAfterRemoval.includes('verified'), kindsAfterRemoval.join(' '));

  // ---- with scanning switched off nothing goes anywhere ----------------------------------------
  await popup.locator('#gkey').fill(GEMINI_KEY);
  await popup.locator('#gkey-form button').click();
  await waitFor('the Gemini key to be stored again', async () => (await load('geminiKey')).geminiKey === GEMINI_KEY, 5000);
  await popup.locator('#enabled').uncheck({ force: true });
  await sleep(4000); // let a request that was already under way finish
  const offScoring = mock.scoringLog.length;
  const offChecks = mock.log.length;
  await revealFresh();
  await sleep(10000);
  check('scanning off: nothing goes to either service', mock.scoringLog.length === offScoring && mock.log.length === offChecks, `${mock.scoringLog.length - offScoring} to Gemini, ${mock.log.length - offChecks} checks`);
  check('popup: says nothing is sent while switched off', /nothing is sent to Google/.test(await scoringText()), await scoringText());
} catch (error) {
  failed = true;
  console.error('\n✖ ' + error.message);
  try {
    console.error('  url:', page.url());
    console.error('  checks:', mock.log.length, 'requests to Gemini:', mock.scoringLog.length, JSON.stringify(mock.scoringLog.slice(-3).map((e) => ({ status: e.status, images: e.images }))));
    console.error('  stored:', JSON.stringify(await popup.evaluate(() => chrome.storage.local.get(['settings', 'checkRun', 'scoringRun']))));
    await page.screenshot({ path: path.join(shotsDir, 'scoring-failure.png') });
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
