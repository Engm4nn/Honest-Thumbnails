// Pure helpers shared by the service worker, the content script, the popup and the tests.
// Loaded as a classic script (content script list / importScripts / <script>) and require()-able in Node.
(function (root) {
  'use strict';

  const OPENAI_BASE = 'https://api.openai.com';
  const CHECK_PATH = '/v1/content_provenance_checks';
  const GEMINI_BASE = 'https://generativelanguage.googleapis.com';
  // Sent instead of the stored key whenever the API base is not OpenAI (the automated test).
  const LOCAL_CHECK_TOKEN = 'local-test-token';
  // The same for Gemini scoring. A different token, so a mix-up of the two keys shows in the test.
  const LOCAL_SCORING_TOKEN = 'local-scoring-token';

  // Where things are kept in chrome.storage.local.
  const STORE = Object.freeze({
    settings: 'settings',
    openaiKey: 'openaiKey',
    geminiKey: 'geminiKey',
    checkRun: 'checkRun', // today's check counters, the learned pace, any pause
    scoringRun: 'scoringRun', // today's Gemini request count, any pause, the order comparison
  });
  const VERDICT_PREFIX = 'v:'; // + video id: the result of OpenAI's watermark check
  const SCORE_PREFIX = 'g:'; // + video id: Gemini's score

  // The next API call may start this long after the previous one finished. This is the fastest
  // pace; the real pace is learned from how OpenAI answers (see "pace" below).
  const MIN_GAP_MS = 2500;
  const MAX_GAP_MS = 2 * 60 * 1000;
  const SPEEDUP_EVERY = 10; // served checks in a row before trying a little faster again
  const SPREAD_WINDOW_MAX_MS = 5 * 60 * 1000;

  const ID_RE = /^[A-Za-z0-9_-]{11}$/;
  // Still thumbnails only. Animated hover previews live under /an_webp/ and are not the thumbnail.
  const THUMB_RE = /^https:\/\/i\d?\.ytimg\.com\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})\//;
  // Shorts shelves show a vertical "original aspect ratio" copy: /vi/<id>/oar2.jpg, oardefault.jpg…
  const SHORTS_THUMB_RE = /^https:\/\/i\d?\.ytimg\.com\/vi(?:_webp)?\/[A-Za-z0-9_-]{11}\/oar[a-z0-9]*\./;

  const DEFAULTS = Object.freeze({
    enabled: true,
    dailyCap: 100,
    likelyAt: 90, // a Gemini score from here up is shown as "Likely AI"
    checkBase: OPENAI_BASE,
    scoringBase: GEMINI_BASE,
  });

  const DAY = 24 * 60 * 60 * 1000;
  const TTL_DETECTED = 60 * DAY;
  const TTL_NOT_DETECTED = 14 * DAY;
  const TTL_UNUSABLE = DAY;
  const BACKOFF_START = 30 * 1000;
  const BACKOFF_MAX = 15 * 60 * 1000;

  function isVideoId(value) {
    return typeof value === 'string' && ID_RE.test(value);
  }

  function videoIdFromThumbUrl(url) {
    if (typeof url !== 'string') return null;
    const match = THUMB_RE.exec(url);
    return match ? match[1] : null;
  }

  function isShortsThumbUrl(url) {
    return typeof url === 'string' && SHORTS_THUMB_RE.test(url);
  }

  // Largest first: the watermark has the best chance of surviving in the least-shrunk copy.
  function candidateUrls(id) {
    if (!isVideoId(id)) return [];
    const base = 'https://i.ytimg.com/vi/' + id + '/';
    return ['maxresdefault.jpg', 'hq720.jpg', 'sddefault.jpg', 'hqdefault.jpg'].map((name) => base + name);
  }

  // Turns the API response into { detected, model }. Returns null when the body is not a
  // provenance check, so a malformed answer is never cached as "nothing found".
  function interpret(body) {
    if (!body || typeof body !== 'object' || !Array.isArray(body.results)) return null;
    let detected = false;
    let model = null;
    for (const result of body.results) {
      if (!result || result.outcome !== 'detected') continue;
      if (result.type === 'synthid') {
        detected = true;
      } else if (result.type === 'c2pa') {
        // A manifest that fails validation proves nothing.
        if (result.validation_state !== 'trusted' && result.validation_state !== 'valid') continue;
        detected = true;
      } else {
        continue;
      }
      if (!model && typeof result.model === 'string' && result.model) model = result.model;
    }
    return { detected, model };
  }

  // What an HTTP status from the check endpoint means for the scanner.
  function classifyStatus(status) {
    if (status >= 200 && status < 300) return 'ok';
    if (status === 429) return 'rate_limited';
    if (status === 401 || status === 403) return 'auth';
    if (status === 404) return 'no_access';
    if (status === 400 || status === 413 || status === 415 || status === 422) return 'bad_file';
    return 'retry';
  }

  function nextBackoff(previousMs) {
    if (!previousMs || previousMs < BACKOFF_START) return BACKOFF_START;
    return Math.min(previousMs * 2, BACKOFF_MAX);
  }

  // Retry-After is either seconds or an HTTP date. Returns milliseconds to wait, or null.
  function retryAfterMs(header, now) {
    if (header === null || header === undefined || header === '') return null;
    const text = String(header).trim();
    let ms = null;
    if (/^\d+(\.\d+)?$/.test(text)) {
      ms = Number(text) * 1000;
    } else {
      const at = Date.parse(text);
      if (!Number.isNaN(at)) ms = at - now;
    }
    if (ms === null || !Number.isFinite(ms)) return null;
    return Math.min(Math.max(ms, 1000), 60 * 60 * 1000);
  }

  // A growing pause for trouble that says nothing about how long to wait: 30 s, doubling, up to
  // 15 min.
  function backoffPause(previousMs) {
    const backoffMs = nextBackoff(previousMs);
    return { waitMs: backoffMs, backoffMs };
  }

  // How long to stay quiet after a 429. The first one trusts Retry-After; repeated ones never wait
  // less than the growing back-off, so a short Retry-After cannot turn into a retry loop.
  function pauseAfter429(retryAfterHeader, previousBackoffMs, now) {
    const backoffMs = nextBackoff(previousBackoffMs);
    const asked = retryAfterMs(retryAfterHeader, now);
    const repeated = Boolean(previousBackoffMs);
    let waitMs;
    if (asked === null) waitMs = backoffMs;
    else waitMs = repeated ? Math.max(asked, backoffMs) : asked;
    return { waitMs, backoffMs };
  }

  // `unusable` marks an image the API could not take (or that does not exist): remembered as
  // "nothing found", but only for a day.
  function verdictEntry(detected, model, now, unusable) {
    const entry = { d: detected ? 1 : 0, m: model || null, t: now };
    if (unusable) entry.x = 1;
    return entry;
  }

  function isFreshVerdict(entry, now) {
    if (!entry || typeof entry.t !== 'number') return false;
    const ttl = entry.x ? TTL_UNUSABLE : entry.d ? TTL_DETECTED : TTL_NOT_DETECTED;
    return now - entry.t < ttl;
  }

  function dayKey(now) {
    const date = new Date(now);
    const pad = (n) => String(n).padStart(2, '0');
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
  }

  function nextLocalMidnight(now) {
    const date = new Date(now);
    date.setHours(24, 0, 0, 0);
    return date.getTime();
  }

  function maskKey(key) {
    if (typeof key !== 'string' || !key) return '';
    if (key.length <= 8) return '••••';
    return key.slice(0, 3) + '…' + key.slice(-4);
  }

  // The key is only ever sent to OpenAI. The only other base accepted is this machine, for the
  // automated test, and then checkKeyFor() swaps the key for a dummy token.
  function isAllowedCheckBase(value) {
    if (value === OPENAI_BASE) return true;
    return typeof value === 'string' && /^http:\/\/(localhost|127\.0\.0\.1):\d{2,5}$/.test(value);
  }

  function checkKeyFor(checkBase, key) {
    return checkBase === OPENAI_BASE ? key : LOCAL_CHECK_TOKEN;
  }

  function clampInt(value, min, max, fallback) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(Math.max(n, min), max);
  }

  function normalizeSettings(raw) {
    const input = raw && typeof raw === 'object' ? raw : {};
    return {
      enabled: input.enabled === undefined ? DEFAULTS.enabled : Boolean(input.enabled),
      dailyCap: clampInt(input.dailyCap, 1, 100000, DEFAULTS.dailyCap),
      likelyAt: clampInt(input.likelyAt, 50, 100, DEFAULTS.likelyAt),
      checkBase: isAllowedCheckBase(input.checkBase) ? input.checkBase : OPENAI_BASE,
      scoringBase: isAllowedScoringBase(input.scoringBase) ? input.scoringBase : GEMINI_BASE,
    };
  }

  // --- run state: today's counters, the last call, and any pause -------------------------------

  function freshCheckRun(now) {
    return {
      day: dayKey(now),
      checked: 0,
      verified: 0,
      lastDoneAt: 0,
      pause: null,
      backoffMs: 0,
      gapMs: MIN_GAP_MS, // learned wait between checks
      streak: 0, // checks served since the last 429
      streakFrom: 0, // when the first of those was served
      quota: null, // what OpenAI's rate-limit headers last said, if it sends any
      last429: null, // { at, afterServed, waitMs } for the popup
    };
  }

  // --- pace: staying under a rate limit nobody has published ----------------------------------

  function gapOf(run) {
    const gap = Number(run && run.gapMs);
    if (!Number.isFinite(gap)) return MIN_GAP_MS;
    return Math.min(Math.max(gap, MIN_GAP_MS), MAX_GAP_MS);
  }

  // A 429 right after served checks means the pace was too fast: wait twice as long between
  // checks from now on. Only for the first 429 of an episode. The single retries that follow a
  // long pause say nothing about the pace and must not push the gap to its maximum.
  function afterRateLimit(run) {
    return { gapMs: Math.min(gapOf(run) * 2, MAX_GAP_MS), streak: 0, streakFrom: 0 };
  }

  // Each served check counts; after SPEEDUP_EVERY in a row, try 20% faster. The pace settles
  // just under the limit and only rarely touches it.
  function afterServed(run, now) {
    const before = Number(run && run.streak) || 0;
    const streak = before + 1;
    let gapMs = gapOf(run);
    if (streak % SPEEDUP_EVERY === 0) gapMs = Math.max(MIN_GAP_MS, Math.round(gapMs * 0.8));
    return { gapMs, streak, streakFrom: before && run.streakFrom ? run.streakFrom : now };
  }

  // What a 429 body says. OpenAI uses 429 both for "too fast" and for "this account has no
  // credit"; the second never clears by waiting.
  function readCheckError(body) {
    const error = body && typeof body === 'object' && body.error && typeof body.error === 'object' ? body.error : {};
    const code = String(error.code || error.type || '').slice(0, 60);
    const message = typeof error.message === 'string' ? error.message.slice(0, 300) : '';
    const noCredit = /insufficient_quota|billing/i.test(code + ' ' + String(error.type || ''));
    return { kind: noCredit ? 'no_credit' : 'rate_limit', code, message };
  }

  // "6m0s", "1h2m3s", "250ms", "1.5s", or plain seconds. Null when it is none of those.
  function parseDurationMs(value) {
    if (value === null || value === undefined) return null;
    const text = String(value).trim();
    if (!text) return null;
    if (/^\d+(\.\d+)?$/.test(text)) return Number(text) * 1000;
    const unit = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
    const part = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/g;
    let total = 0;
    let consumed = 0;
    let match;
    while ((match = part.exec(text))) {
      total += Number(match[1]) * unit[match[2]];
      consumed += match[0].length;
    }
    return consumed === text.length ? total : null;
  }

  // OpenAI's usual rate-limit headers, when a response carries them. `get` reads one header.
  function readQuota(get, now) {
    const remainingText = get('x-ratelimit-remaining-requests');
    const resetMs = parseDurationMs(get('x-ratelimit-reset-requests'));
    if (remainingText === null || remainingText === undefined || !/^\d+$/.test(String(remainingText).trim())) return null;
    if (resetMs === null || resetMs <= 0) return null;
    const limitText = get('x-ratelimit-limit-requests');
    const limit = limitText !== null && limitText !== undefined && /^\d+$/.test(String(limitText).trim()) ? Number(limitText) : null;
    return { limit, remaining: Number(remainingText), at: now, resetAt: now + Math.min(resetMs, DAY) };
  }

  function liveQuota(run, now) {
    const quota = run && run.quota;
    if (!quota || typeof quota.at !== 'number' || typeof quota.resetAt !== 'number') return null;
    if (!Number.isFinite(quota.remaining) || quota.resetAt <= quota.at || now >= quota.resetAt) return null;
    return quota;
  }

  // The earliest moment the next check may start.
  function nextSlot(run, now) {
    const last = (run && run.lastDoneAt) || 0;
    let slot = last + gapOf(run);
    const quota = liveQuota(run, now);
    if (quota) {
      const windowMs = quota.resetAt - quota.at;
      if (quota.remaining <= 0) {
        // Nothing left: asking again before the reset would only earn a 429.
        slot = Math.max(slot, quota.resetAt);
      } else if (windowMs <= SPREAD_WINDOW_MAX_MS) {
        // A short window: spread what is left over it instead of using it up at once. A long
        // window (a daily quota) is not spread, so checks are there when the user is browsing.
        slot = Math.max(slot, last + windowMs / (quota.remaining + 1));
      }
    }
    return slot;
  }

  // Returns the run state as it stands at `now`: counters reset on a new day, an expired pause
  // dropped. Never relies on a timer having fired.
  function rollCheckRun(raw, now) {
    const run = Object.assign(freshCheckRun(now), raw && typeof raw === 'object' ? raw : {});
    const today = dayKey(now);
    if (run.day !== today) {
      run.day = today;
      run.checked = 0;
      run.verified = 0;
      // Yesterday's lesson about the pace fades: start the day at half the learned wait.
      run.gapMs = Math.max(MIN_GAP_MS, Math.round(gapOf(run) / 2));
    }
    if (run.pause && typeof run.pause.until === 'number' && now >= run.pause.until) run.pause = null;
    if (run.pause && typeof run.pause.reason !== 'string') run.pause = null;
    return run;
  }

  // Why no check may start right now, or null. `run` must already be rolled to `now`.
  // Reasons without retryAt (disabled, no_key, auth, no_access) end only when the user acts.
  function blockReason(settings, hasKey, run, now) {
    if (!settings.enabled) return { reason: 'disabled' };
    if (!hasKey) return { reason: 'no_key' };
    if (run.pause) {
      const block = { reason: run.pause.reason };
      if (typeof run.pause.until === 'number') block.retryAt = run.pause.until;
      return block;
    }
    if (run.checked >= settings.dailyCap) return { reason: 'daily_cap', retryAt: nextLocalMidnight(now) };
    const slot = nextSlot(run, now);
    if (now < slot) return { reason: 'pacing', retryAt: slot };
    return null;
  }

  // --- scoring: Gemini judges how AI-made a thumbnail looks ------------------------------------
  // A high score is shown as "Likely AI", and every score orders the queue for the real check.
  // A score never produces "Verified AI".

  const INTERACTIONS_PATH = '/v1beta/interactions';
  const GEMINI_API_REVISION = '2026-05-20';
  const SCORING_MODEL = 'gemini-3.5-flash-lite';
  const SCORING_BATCH = 12; // thumbnails per request
  const SCORING_GAP_MS = 4000; // between two scoring requests
  const SCORING_DAILY_CALLS = 300;
  const NEUTRAL_SCORE = 50; // where a thumbnail without a score stands in the queue
  const CONTROL_EVERY = 5; // every fifth check ignores the scores, to measure whether sorting helps
  const TTL_SCORE = 14 * DAY;
  const TTL_NO_SCORE = DAY; // "tried, got nothing": do not ask again for a day

  const SCORE_PROMPT = [
    'You are looking at YouTube video thumbnails. Each image below is preceded by its number.',
    'For every image, estimate how likely it is (0 to 100) that the picture itself was produced by an',
    'AI image generator: people, objects or scenes synthesised by a model rather than photographed or',
    'filmed, with tell-tale signs such as waxy or airbrushed skin, impossible anatomy or geometry,',
    'details that melt into each other, or a uniform rendered look across the whole frame.',
    'Thumbnails are normally heavily edited: bright saturated colours, sharpening, cut-out people on a',
    'new background, added text, arrows, logos and emoji are ordinary editing and are NOT evidence of',
    'AI generation; score those low unless the picture underneath is itself synthetic.',
    'Use the same scale for every image: 0-20 clearly a real photo or video frame, 40-60 cannot tell,',
    '80-100 clearly generated. Reserve 90 and above for images you are confident about.',
    'Answer with JSON only: one object per image, {"i": image number, "p": score}.',
  ].join(' ');

  const SCORE_SCHEMA = {
    type: 'array',
    items: {
      type: 'object',
      properties: { i: { type: 'integer' }, p: { type: 'integer' } },
      required: ['i', 'p'],
    },
  };

  // Same rule as for the OpenAI key: the real host, or this machine for the automated test.
  function isAllowedScoringBase(value) {
    if (value === GEMINI_BASE) return true;
    return typeof value === 'string' && /^http:\/\/(localhost|127\.0\.0\.1):\d{2,5}$/.test(value);
  }

  // The real key leaves only for exactly Google's host. Its own function on purpose: the OpenAI
  // rule must never be reused for this key, nor this rule for that one.
  function scoringKeyFor(base, key) {
    return base === GEMINI_BASE ? key : LOCAL_SCORING_TOKEN;
  }

  // Small copies are enough to judge the look, and these always exist.
  function scoringThumbUrls(id) {
    if (!isVideoId(id)) return [];
    const base = 'https://i.ytimg.com/vi/' + id + '/';
    return [base + 'hqdefault.jpg', base + 'mqdefault.jpg'];
  }

  // The request body for Google's Interactions API. `images` is [{ data: base64, mimeType }].
  function buildScoreRequest(images) {
    const input = [{ type: 'text', text: SCORE_PROMPT }];
    images.forEach((image, index) => {
      input.push({ type: 'text', text: 'Image ' + (index + 1) + ':' });
      input.push({ type: 'image', data: image.data, mime_type: image.mimeType || 'image/jpeg', resolution: 'medium' });
    });
    return {
      model: SCORING_MODEL,
      input,
      response_format: { type: 'text', mime_type: 'application/json', schema: SCORE_SCHEMA },
      generation_config: { thinking_level: 'minimal' },
    };
  }

  // Scores for `count` images, in order; null where the model gave nothing usable. Returns null
  // when the reply holds no usable score at all.
  function readScoreReply(body, count) {
    if (!body || typeof body !== 'object' || !Array.isArray(body.steps)) return null;
    let text = '';
    for (const step of body.steps) {
      if (!step || step.type !== 'model_output' || !Array.isArray(step.content)) continue;
      for (const part of step.content) {
        if (part && part.type === 'text' && typeof part.text === 'string') text += part.text;
      }
    }
    let list;
    try {
      list = JSON.parse(text);
    } catch (error) {
      return null;
    }
    if (!Array.isArray(list)) return null;
    const scores = new Array(count).fill(null);
    let usable = 0;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const index = Number(item.i);
      const score = Number(item.p);
      if (!Number.isInteger(index) || index < 1 || index > count) continue;
      if (!Number.isFinite(score) || score < 0 || score > 100) continue;
      if (scores[index - 1] !== null) continue; // the first answer for an image stands
      scores[index - 1] = Math.round(score);
      usable += 1;
    }
    return usable ? scores : null;
  }

  // What a refused scoring request means. Google answers in more than one shape: the documented
  //   { error: { code: "authentication", message } }
  // and the older
  //   { error: { code: 400, status: "INVALID_ARGUMENT", message: "API key not valid…", details } }
  // where a wrong key is a 400 and a used-up quota is "RESOURCE_EXHAUSTED". Both are read.
  //   kind: 'auth' (the key), 'rate' (too fast), 'quota' (used up for now), 'other'
  //   retryMs: how long Google says to wait, when it says
  function classifyScoringError(status, body) {
    const error = body && typeof body === 'object' && body.error && typeof body.error === 'object' ? body.error : {};
    const details = Array.isArray(error.details) ? error.details.filter((item) => item && typeof item === 'object') : [];
    const names = [error.code, error.status, ...details.map((item) => item.reason)].filter((part) => typeof part === 'string' && part);
    const code = (names.join(' ') || String(error.code || '')).slice(0, 60);
    const message = typeof error.message === 'string' ? error.message.slice(0, 300) : '';
    const text = names.join(' ') + ' ' + message;

    let kind = 'other';
    if (status === 401 || status === 403) kind = 'auth';
    else if (status === 429 || /RESOURCE_EXHAUSTED|rate_limit|too_many_requests|quota/i.test(text)) {
      kind = /quota_exceeded|per day|per-day|daily/i.test(text) ? 'quota' : 'rate';
    } else if (/API_KEY|api key|authentication|unauthenticated|permission_denied/i.test(text)) kind = 'auth';

    let retryMs = null;
    for (const item of details) {
      const delay = parseDurationMs(item.retryDelay);
      if (delay) retryMs = Math.min(delay, 60 * 60 * 1000);
    }
    return { kind, code, message, retryMs };
  }

  // `score` null records "asked, got nothing usable", so the same thumbnail is not sent again
  // on every page view.
  function scoreEntry(score, now) {
    return { p: typeof score === 'number' ? score : null, t: now };
  }

  function isFreshScore(entry, now) {
    if (!entry || typeof entry.t !== 'number') return false;
    if (typeof entry.p === 'number') return now - entry.t < TTL_SCORE;
    return entry.p === null && now - entry.t < TTL_NO_SCORE;
  }

  // Is this score high enough to show "Likely AI"? Only ever a judgement of how the image
  // looks; "Verified AI" comes from the watermark check alone.
  function isLikely(score, likelyAt) {
    const from = typeof likelyAt === 'number' && Number.isFinite(likelyAt) ? likelyAt : DEFAULTS.likelyAt;
    return typeof score === 'number' && Number.isFinite(score) && score >= from;
  }

  // Where a thumbnail stands in the queue for the real check: higher goes first.
  function priorityOf(score) {
    return typeof score === 'number' && Number.isFinite(score) ? score : NEUTRAL_SCORE;
  }

  function freshScoringRun(now) {
    return {
      day: dayKey(now),
      calls: 0,
      lastDoneAt: 0,
      pause: null, // { reason, until?, message? }
      backoffMs: 0,
      // Does ordering by score find more? Checks picked by score against the control checks
      // picked top to bottom, each with how many had the watermark.
      stats: freshOrderStats(),
    };
  }

  function freshOrderStats() {
    return { byScore: { n: 0, hits: 0 }, control: { n: 0, hits: 0 } };
  }

  function cleanOrderStats(raw) {
    const stats = freshOrderStats();
    for (const order of ['byScore', 'control']) {
      const from = raw && typeof raw === 'object' && raw[order] && typeof raw[order] === 'object' ? raw[order] : {};
      stats[order].n = Number.isInteger(from.n) && from.n > 0 ? from.n : 0;
      stats[order].hits = Number.isInteger(from.hits) && from.hits > 0 ? Math.min(from.hits, stats[order].n) : 0;
    }
    return stats;
  }

  function rollScoringRun(raw, now) {
    const run = Object.assign(freshScoringRun(now), raw && typeof raw === 'object' ? raw : {});
    run.stats = cleanOrderStats(run.stats);
    const today = dayKey(now);
    if (run.day !== today) {
      run.day = today;
      run.calls = 0;
    }
    if (run.pause && typeof run.pause.until === 'number' && now >= run.pause.until) run.pause = null;
    if (run.pause && typeof run.pause.reason !== 'string') run.pause = null;
    return run;
  }

  // Why no scoring request may start now, or null. Reason 'off' means no key: do not ask again soon.
  function scoringBlock(run, hasKey, now) {
    if (!hasKey) return { reason: 'off' };
    if (run.pause) {
      const block = { reason: run.pause.reason };
      if (typeof run.pause.until === 'number') block.retryAt = run.pause.until;
      return block;
    }
    if (run.calls >= SCORING_DAILY_CALLS) return { reason: 'daily_cap', retryAt: nextLocalMidnight(now) };
    const slot = (run.lastDoneAt || 0) + SCORING_GAP_MS;
    if (now < slot) return { reason: 'pacing', retryAt: slot };
    return null;
  }

  // One real verdict, filed under how the thumbnail was picked: 'byScore' or 'control'.
  function countCheck(stats, order, detected) {
    const next = cleanOrderStats(stats);
    if (order !== 'byScore' && order !== 'control') return next;
    next[order].n += 1;
    if (detected) next[order].hits += 1;
    return next;
  }

  // Is check number `served + 1` on this page a control check (picked top to bottom)?
  function isControlPick(served) {
    return (served + 1) % CONTROL_EVERY === 0;
  }

  const api = {
    STORE,
    VERDICT_PREFIX,
    SCORE_PREFIX,
    OPENAI_BASE,
    CHECK_PATH,
    LOCAL_CHECK_TOKEN,
    LOCAL_SCORING_TOKEN,
    MIN_GAP_MS,
    MAX_GAP_MS,
    DEFAULTS,
    isVideoId,
    videoIdFromThumbUrl,
    isShortsThumbUrl,
    candidateUrls,
    interpret,
    classifyStatus,
    nextBackoff,
    retryAfterMs,
    backoffPause,
    pauseAfter429,
    verdictEntry,
    isFreshVerdict,
    dayKey,
    nextLocalMidnight,
    maskKey,
    isAllowedCheckBase,
    checkKeyFor,
    normalizeSettings,
    freshCheckRun,
    rollCheckRun,
    blockReason,
    gapOf,
    afterRateLimit,
    afterServed,
    readCheckError,
    parseDurationMs,
    readQuota,
    liveQuota,
    nextSlot,
    GEMINI_BASE,
    INTERACTIONS_PATH,
    GEMINI_API_REVISION,
    SCORING_MODEL,
    SCORING_BATCH,
    SCORING_GAP_MS,
    SCORING_DAILY_CALLS,
    NEUTRAL_SCORE,
    CONTROL_EVERY,
    isAllowedScoringBase,
    scoringKeyFor,
    scoringThumbUrls,
    buildScoreRequest,
    readScoreReply,
    classifyScoringError,
    scoreEntry,
    isFreshScore,
    priorityOf,
    isLikely,
    freshScoringRun,
    rollScoringRun,
    scoringBlock,
    freshOrderStats,
    countCheck,
    isControlPick,
  };

  root.HonestThumbnails = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
