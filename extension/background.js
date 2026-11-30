// Service worker. Owns the two API keys, everything that is remembered, and both gates. It is
// the only code that talks to OpenAI, to Google and to YouTube's image server.
//
// It never waits and never keeps a queue: Chrome may stop a worker at any moment, and a timer
// here would die with it. A request that may not run now is answered at once with when to ask
// again, and state that must survive is written to storage the moment it changes.
//
// Two jobs, kept strictly apart:
//   checks   OpenAI's watermark check. Its result is a verdict, drawn as "Verified AI".
//   scoring  Gemini's judgement of how AI-made an image looks. Its result is a score, drawn as
//            "Likely AI" when high, and used to order the checks.
importScripts('lib.js');

const L = self.HonestThumbnails;
const { STORE, VERDICT_PREFIX, SCORE_PREFIX } = L;
const FETCH_TIMEOUT_MS = 25000; // Chrome stops a worker whose fetch takes 30 s to answer.
const SCORING_DOWNLOAD_BUDGET_MS = 10000; // for all the thumbnails of one scoring request together
const MAX_LOOKUP = 200;

// The content script gets no storage access of its own; it can only message this worker.
// Set on every start: nothing documents that the level survives a browser restart.
chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});

let settings = L.normalizeSettings();

let openaiKey = '';
let checkRun = L.freshCheckRun(Date.now());
let checkInFlight = false;

let geminiKey = '';
let scoringRun = L.freshScoringRun(Date.now());
let scoringInFlight = false;

const loaded = chrome.storage.local.get(Object.values(STORE)).then((got) => {
  settings = L.normalizeSettings(got[STORE.settings]);
  openaiKey = typeof got[STORE.openaiKey] === 'string' ? got[STORE.openaiKey] : '';
  checkRun = L.rollCheckRun(got[STORE.checkRun], Date.now());
  geminiKey = typeof got[STORE.geminiKey] === 'string' ? got[STORE.geminiKey] : '';
  scoringRun = L.rollScoringRun(got[STORE.scoringRun], Date.now());
});

// The popup writes settings and keys straight to storage; this keeps the copies here current
// and tells open YouTube tabs.
chrome.storage.onChanged.addListener((changes, area) => {
  const relevant = changes[STORE.settings] || changes[STORE.openaiKey] || changes[STORE.geminiKey];
  if (area !== 'local' || !relevant) return;
  loaded.then(() => {
    if (changes[STORE.geminiKey]) {
      // The Gemini key only ever affects scoring state, never the checks.
      const value = changes[STORE.geminiKey].newValue;
      geminiKey = typeof value === 'string' ? value : '';
      scoringRun.pause = null;
      scoringRun.backoffMs = 0;
      saveScoringRun();
    }
    if (changes[STORE.settings]) {
      const wasEnabled = settings.enabled;
      settings = L.normalizeSettings(changes[STORE.settings].newValue);
      if (!wasEnabled && settings.enabled) clearStandingCheckPause();
    }
    if (changes[STORE.openaiKey]) {
      const value = changes[STORE.openaiKey].newValue;
      openaiKey = typeof value === 'string' ? value : '';
      clearStandingCheckPause();
    }
    broadcastPageState();
  });
});

// A check pause with no end time (key rejected, no access, no credit, unreadable answer) waits
// for the user. Saving a key or switching scanning back on is the user saying "try again".
function clearStandingCheckPause() {
  if (checkRun.pause && typeof checkRun.pause.until !== 'number') {
    checkRun.pause = null;
    saveCheckRun();
  }
}

chrome.runtime.onStartup.addListener(async () => {
  const all = await chrome.storage.local.get(null);
  const now = Date.now();
  const stale = Object.keys(all).filter(
    (key) =>
      (key.startsWith(VERDICT_PREFIX) && !L.isFreshVerdict(all[key], now)) ||
      (key.startsWith(SCORE_PREFIX) && !L.isFreshScore(all[key], now)),
  );
  if (stale.length) await chrome.storage.local.remove(stale);
});

function saveCheckRun() {
  return chrome.storage.local.set({ [STORE.checkRun]: checkRun }).catch(() => {});
}

function saveScoringRun() {
  return chrome.storage.local.set({ [STORE.scoringRun]: scoringRun }).catch(() => {});
}

// ---- what is remembered per video -----------------------------------------------------------

// Fresh entries stored under `prefix` for these ids, as { id: entry }. Expired ones are removed.
async function readEntries(prefix, ids, isFresh) {
  const got = await chrome.storage.local.get(ids.map((id) => prefix + id));
  const now = Date.now();
  const fresh = {};
  const stale = [];
  for (const id of ids) {
    const entry = got[prefix + id];
    if (!entry) continue;
    if (isFresh(entry, now)) fresh[id] = entry;
    else stale.push(prefix + id);
  }
  if (stale.length) chrome.storage.local.remove(stale).catch(() => {});
  return fresh;
}

// { id: { detected, model } } for the videos whose watermark check is remembered.
async function readVerdicts(ids) {
  const entries = await readEntries(VERDICT_PREFIX, ids, L.isFreshVerdict);
  const verdicts = {};
  for (const [id, entry] of Object.entries(entries)) verdicts[id] = { detected: entry.d === 1, model: entry.m || null };
  return verdicts;
}

function writeVerdict(id, entry) {
  return chrome.storage.local.set({ [VERDICT_PREFIX + id]: entry }).catch(() => {});
}

// { id: score } for the videos Gemini has been asked about. The score is a number, or null for
// "asked, got nothing".
async function readScores(ids) {
  const entries = await readEntries(SCORE_PREFIX, ids, L.isFreshScore);
  const scores = {};
  for (const [id, entry] of Object.entries(entries)) scores[id] = entry.p;
  return scores;
}

// "Asked, got nothing": remembered for a day, so a thumbnail that has been sent once is not
// sent again on the next page view.
function markAsked(ids) {
  if (!ids.length) return Promise.resolve();
  const now = Date.now();
  const marks = {};
  for (const id of ids) marks[SCORE_PREFIX + id] = L.scoreEntry(null, now);
  return chrome.storage.local.set(marks).catch(() => {});
}

function unmarkAsked(ids) {
  return chrome.storage.local.remove(ids.map((id) => SCORE_PREFIX + id)).catch(() => {});
}

// ---- what the pages need to know ------------------------------------------------------------

// Sent with every reply, and pushed to open YouTube tabs when a setting or key changes:
//   scoring     may the page ask for scores right now?
//   likelyAt    from which score a thumbnail is shown as "Likely AI"
//   showScores  false once the Gemini key is gone: scores must then not be shown at all
function pageState() {
  return { scoring: scoringInUse(Date.now()), likelyAt: settings.likelyAt, showScores: Boolean(geminiKey) };
}

// No "tabs" permission is needed for this: without it Chrome hides each tab's address, but the
// message only reaches tabs where this extension's content script is listening anyway.
async function broadcastPageState() {
  const message = { type: 'state', ...pageState() };
  const tabs = await chrome.tabs.query({}).catch(() => []);
  for (const tab of tabs) chrome.tabs.sendMessage(tab.id, message).catch(() => {});
}

async function lookup(ids) {
  await loaded;
  const valid = Array.isArray(ids) ? ids.filter(L.isVideoId).slice(0, MAX_LOOKUP) : [];
  const results = valid.length ? await readVerdicts(valid) : {};
  // Without a Gemini key no "Likely AI" is drawn, not even from scores remembered earlier.
  const scores = valid.length && geminiKey ? await readScores(valid) : {};
  return { status: 'ok', results, scores, ...pageState() };
}

// ---- checks (OpenAI) ------------------------------------------------------------------------

// The largest copy of the thumbnail that exists, or null when the video has none.
// Addresses are built here from the validated id; nothing the page says is ever fetched.
async function fetchThumbnail(id) {
  for (const url of L.candidateUrls(id)) {
    const response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (response.status === 404) continue;
    if (!response.ok) throw new Error('thumbnail HTTP ' + response.status);
    const blob = await response.blob();
    if (blob.size === 0 || !blob.type.startsWith('image/')) continue;
    return blob;
  }
  return null;
}

function requestCheck(blob, base, key) {
  const form = new FormData();
  // Fixed name: the video id is never sent along.
  form.append('file', blob, 'thumbnail.jpg');
  return fetch(base + L.CHECK_PATH, {
    method: 'POST',
    // checkKeyFor is the one place that decides whether the real key may leave.
    headers: { Authorization: 'Bearer ' + L.checkKeyFor(base, key) },
    body: form,
    credentials: 'omit',
    cache: 'no-store',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
}

// One watermark check. Replies:
//   { status: 'ok', detected, model, cached? , served?, nextAt? }
//   { status: 'paused', reason, retryAt? }   not now; ask again at retryAt, or when the user acts
//   { status: 'error', permanent? }          this attempt failed; the page may try again
// `order` is how the page picked this thumbnail while scores are in use: 'byScore' or 'control'.
// It is only counted, for the comparison in the popup, and never acted on.
async function check(id, order) {
  const reply = await attemptCheck(id);
  // Tell the page when the next check may start, so it does not have to ask to find out.
  if (reply.status === 'ok' && !reply.cached) reply.nextAt = L.nextSlot(checkRun, Date.now());
  if (reply.served && geminiKey && (order === 'byScore' || order === 'control')) {
    scoringRun = L.rollScoringRun(scoringRun, Date.now());
    scoringRun.stats = L.countCheck(scoringRun.stats, order, reply.detected);
    saveScoringRun();
  }
  return Object.assign(reply, pageState());
}

async function attemptCheck(id) {
  await loaded;
  if (!L.isVideoId(id)) return { status: 'error', permanent: true };

  const known = (await readVerdicts([id]))[id];
  if (known) return { status: 'ok', cached: true, ...known };

  // From here to `checkInFlight = true` there is no await, so two checks cannot both take the slot.
  const now = Date.now();
  checkRun = L.rollCheckRun(checkRun, now);
  if (checkInFlight) return { status: 'paused', reason: 'busy', retryAt: now + 700 };
  const block = L.blockReason(settings, Boolean(openaiKey), checkRun, now);
  if (block) return { status: 'paused', ...block };

  checkInFlight = true;
  let called = false;
  try {
    const blob = await fetchThumbnail(id);
    if (!blob) {
      await writeVerdict(id, L.verdictEntry(false, null, Date.now(), true));
      return { status: 'ok', detected: false, model: null };
    }
    // The user may have switched off or removed the key while the image was downloading.
    if (!settings.enabled) return { status: 'paused', reason: 'disabled' };
    if (!openaiKey) return { status: 'paused', reason: 'no_key' };

    // Counted before the call: a call whose reply is lost may still have been billed.
    called = true;
    checkRun.checked += 1;
    await saveCheckRun();

    const usedKey = openaiKey;
    const response = await requestCheck(blob, settings.checkBase, usedKey);
    const kind = L.classifyStatus(response.status);
    const body = await response.json().catch(() => null);
    const quota = L.readQuota((name) => response.headers.get(name), Date.now());
    if (quota) checkRun.quota = quota;

    if (kind === 'ok') {
      const verdict = L.interpret(body);
      if (!verdict) {
        // A 200 this version cannot read is not a hiccup: every further call would be paid for
        // and thrown away. Stop until the user says otherwise.
        checkRun.pause = { reason: 'unexpected_response' };
        return { status: 'paused', reason: 'unexpected_response' };
      }
      checkRun.backoffMs = 0;
      Object.assign(checkRun, L.afterServed(checkRun, Date.now()));
      if (verdict.detected) checkRun.verified += 1;
      await writeVerdict(id, L.verdictEntry(verdict.detected, verdict.model, Date.now()));
      return { status: 'ok', served: true, detected: verdict.detected, model: verdict.model };
    }

    if (kind === 'bad_file') {
      await writeVerdict(id, L.verdictEntry(false, null, Date.now(), true));
      return { status: 'ok', detected: false, model: null };
    }
    if (kind === 'retry') return { status: 'error' };

    // Refused outright (rate limit, key, access), so not a check that was served.
    checkRun.checked = Math.max(0, checkRun.checked - 1);
    const said = L.readCheckError(body);
    const at = Date.now();
    // A refusal is about the key that was sent. If the user saved another one meanwhile, that
    // one must not be blamed for it.
    const keyReplaced = openaiKey !== usedKey;

    if (kind === 'rate_limited') {
      // Only the first 429 after served checks describes the pace. A retry after a long pause
      // that is refused again keeps the numbers of the first one.
      const firstOfEpisode = !checkRun.backoffMs;
      const earlier = checkRun.last429 || {};
      const info = {
        at,
        afterServed: firstOfEpisode ? checkRun.streak || 0 : earlier.afterServed || 0,
        overMs: firstOfEpisode ? (checkRun.streak && checkRun.streakFrom ? at - checkRun.streakFrom : 0) : earlier.overMs || 0,
        code: said.code,
        message: said.message,
      };
      if (said.kind === 'no_credit') {
        // Not a pace problem and waiting will not fix it: stop until the user acts.
        if (keyReplaced) return { status: 'paused', reason: 'no_credit', retryAt: at + 1000 };
        checkRun.last429 = { ...info, waitMs: 0 };
        checkRun.pause = { reason: 'no_credit' };
        return { status: 'paused', reason: 'no_credit' };
      }
      const pause = L.pauseAfter429(response.headers.get('retry-after'), checkRun.backoffMs, at);
      checkRun.backoffMs = pause.backoffMs;
      checkRun.last429 = { ...info, waitMs: pause.waitMs };
      if (firstOfEpisode) Object.assign(checkRun, L.afterRateLimit(checkRun)); // and go slower from here on
      checkRun.pause = { reason: 'rate_limited', until: at + pause.waitMs };
      return { status: 'paused', reason: 'rate_limited', retryAt: checkRun.pause.until };
    }

    // 'auth' or 'no_access'
    if (keyReplaced) return { status: 'paused', reason: kind, retryAt: at + 1000 };
    checkRun.pause = { reason: kind, message: said.message };
    return { status: 'paused', reason: kind };
  } catch (error) {
    return { status: 'error' };
  } finally {
    checkInFlight = false;
    if (called) checkRun.lastDoneAt = Date.now();
    await saveCheckRun();
  }
}

// ---- scoring (Gemini) -----------------------------------------------------------------------

// May the page ask for scores? Scoring runs on its own: it needs a Gemini key and scanning
// switched on, and does not depend on whether checks are possible right now. Not while the key
// stands rejected or today's requests are used up.
function scoringInUse(now) {
  if (!geminiKey || !settings.enabled) return false;
  scoringRun = L.rollScoringRun(scoringRun, now);
  if (scoringRun.pause && typeof scoringRun.pause.until !== 'number') return false;
  return scoringRun.calls < L.SCORING_DAILY_CALLS;
}

async function toBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  // In slices: one call with every byte as an argument would overflow the stack.
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

async function fetchScoringImage(id, signal) {
  for (const url of L.scoringThumbUrls(id)) {
    const response = await fetch(url, { credentials: 'omit', signal });
    if (!response.ok) continue;
    const blob = await response.blob();
    if (blob.size === 0 || !blob.type.startsWith('image/')) continue;
    return { data: await toBase64(blob), mimeType: blob.type };
  }
  return null;
}

// Rests scoring after trouble: as long as Google said, an hour for a used-up quota, and
// otherwise a pause that grows each time.
function pauseScoring(reason, message, retryMs) {
  let waitMs = retryMs;
  if (!waitMs && reason === 'quota') waitMs = 60 * 60 * 1000;
  if (!waitMs) {
    const pause = L.backoffPause(scoringRun.backoffMs);
    scoringRun.backoffMs = pause.backoffMs;
    waitMs = pause.waitMs;
  }
  scoringRun.pause = { reason, until: Date.now() + waitMs, message };
  return scoringRun.pause.until;
}

// Scores for up to SCORING_BATCH thumbnails in one request. Replies, each with `scores`
// ({ id: score } for what is known; an id missing from it has no score):
//   { status: 'ok' }               every id has been dealt with; do not ask about them again
//   { status: 'error' }            the request went out and no answer came back; do not ask again
//   { status: 'paused', retryAt? } nothing was judged; ask again at retryAt
//   { status: 'off' }              scoring is not in use
// `called: true` is added when a request to Google was made, so the page knows the next one has
// to wait SCORING_GAP_MS.
async function scoreThumbnails(ids) {
  await loaded;
  if (!geminiKey || !settings.enabled) return { status: 'off' };

  const valid = [...new Set(Array.isArray(ids) ? ids.filter(L.isVideoId) : [])].slice(0, L.SCORING_BATCH);
  const scores = {};
  if (!valid.length) return { status: 'ok', scores };

  const known = await readScores(valid);
  const missing = [];
  for (const id of valid) {
    if (!(id in known)) missing.push(id);
    else if (typeof known[id] === 'number') scores[id] = known[id];
  }
  if (!missing.length) return { status: 'ok', scores };

  // No await between reading the gate and taking the slot.
  const at = Date.now();
  scoringRun = L.rollScoringRun(scoringRun, at);
  if (scoringInFlight) return { status: 'paused', reason: 'busy', retryAt: at + 1000, scores };
  const block = L.scoringBlock(scoringRun, true, at);
  if (block) return { status: 'paused', ...block, scores };

  scoringInFlight = true;
  let called = false;
  const sent = []; // image number - 1 -> video id, for exactly the images that go out
  try {
    // Only what was actually downloaded is sent.
    const budget = AbortSignal.timeout(SCORING_DOWNLOAD_BUDGET_MS);
    const downloads = await Promise.allSettled(missing.map((id) => fetchScoringImage(id, budget)));
    const images = [];
    const failed = [];
    downloads.forEach((result, index) => {
      if (result.status === 'fulfilled' && result.value) {
        sent.push(missing[index]);
        images.push(result.value);
      } else {
        failed.push(missing[index]);
      }
    });
    await markAsked(failed);
    if (!images.length) return { status: 'ok', scores };
    // Things may have changed while the images were downloading.
    if (!geminiKey || !settings.enabled) return { status: 'off' };

    // Counted, and the thumbnails marked as asked, before the request leaves: if the worker is
    // stopped mid-way, the request may still have been billed and must not be repeated on the
    // next page view. An answer overwrites the marks.
    called = true;
    scoringRun.calls += 1;
    await saveScoringRun();
    await markAsked(sent);

    const usedKey = geminiKey;
    const base = settings.scoringBase;
    const response = await fetch(base + L.INTERACTIONS_PATH, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // In a header only, never in the address. scoringKeyFor is the one place that decides
        // whether the real key may leave.
        'x-goog-api-key': L.scoringKeyFor(base, usedKey),
        'api-revision': L.GEMINI_API_REVISION,
      },
      body: JSON.stringify(L.buildScoreRequest(images)),
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const body = await response.json().catch(() => null);

    if (!response.ok) {
      // Refused: nothing was judged, so these thumbnails may be asked about again once the
      // pause is over. The pause is what keeps that from becoming a loop.
      await unmarkAsked(sent);
      const problem = L.classifyScoringError(response.status, body);
      if (problem.kind === 'auth') {
        // About the key that was sent; a key saved meanwhile is not blamed.
        if (geminiKey !== usedKey) return { status: 'paused', reason: 'auth', retryAt: Date.now() + 1000, scores };
        scoringRun.pause = { reason: 'auth', message: problem.message };
        return { status: 'paused', reason: 'auth', scores };
      }
      const reason = problem.kind === 'other' ? 'error' : problem.kind;
      const retryAt = pauseScoring(reason, problem.message, problem.retryMs);
      return { status: 'paused', reason, retryAt, called: true, scores };
    }

    // Every image that was sent gets an entry, a score or "nothing", so none is sent twice.
    const list = L.readScoreReply(body, images.length);
    const now = Date.now();
    const entries = {};
    sent.forEach((id, index) => {
      const score = list ? list[index] : null;
      entries[SCORE_PREFIX + id] = L.scoreEntry(score, now);
      if (typeof score === 'number') scores[id] = score;
    });
    await chrome.storage.local.set(entries).catch(() => {});
    if (list) scoringRun.backoffMs = 0;
    // An answer that cannot be read will not get better by asking faster.
    else pauseScoring('error', 'The answer could not be read as scores.');
    return { status: 'ok', called: true, scores };
  } catch (error) {
    // The request may have arrived even though no answer came back: the marks stay.
    if (called) pauseScoring('error', 'The request did not get through.');
    return { status: 'error', called, scores };
  } finally {
    scoringInFlight = false;
    if (called) scoringRun.lastDoneAt = Date.now();
    await saveScoringRun();
  }
}

// ---- messages from the pages ----------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !message || typeof message.type !== 'string') return undefined;
  let work;
  if (message.type === 'lookup') work = lookup(message.ids);
  else if (message.type === 'check') work = check(message.id, message.order);
  else if (message.type === 'score') work = scoreThumbnails(message.ids);
  else return undefined;
  work.then(sendResponse, () => sendResponse({ status: 'error' }));
  return true; // the reply is sent asynchronously
});
