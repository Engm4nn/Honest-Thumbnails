const test = require('node:test');
const assert = require('node:assert/strict');
const lib = require('../extension/lib.js');

test('videoIdFromThumbUrl reads the id from still thumbnails only', () => {
  const id = 'dQw4w9WgXcQ';
  assert.equal(lib.videoIdFromThumbUrl(`https://i.ytimg.com/vi/${id}/hqdefault.jpg`), id);
  assert.equal(lib.videoIdFromThumbUrl(`https://i.ytimg.com/vi/${id}/hq720.jpg?sqp=-oaymwEc&rs=AOn4`), id);
  assert.equal(lib.videoIdFromThumbUrl(`https://i.ytimg.com/vi_webp/${id}/maxresdefault.webp`), id);
  assert.equal(lib.videoIdFromThumbUrl(`https://i9.ytimg.com/vi/${id}/mqdefault.jpg`), id);
  assert.equal(lib.videoIdFromThumbUrl('https://i.ytimg.com/vi/a-b_c-D_e-F/oar2.jpg'), 'a-b_c-D_e-F');

  assert.equal(lib.videoIdFromThumbUrl(`https://i.ytimg.com/an_webp/${id}/mqdefault_6s.webp`), null);
  assert.equal(lib.videoIdFromThumbUrl(`https://i.ytimg.com/sb/${id}/storyboard3_L1/M0.jpg`), null);
  assert.equal(lib.videoIdFromThumbUrl('https://yt3.ggpht.com/abc=s68-c-k'), null);
  assert.equal(lib.videoIdFromThumbUrl(`https://evil.example/vi/${id}/hqdefault.jpg`), null);
  assert.equal(lib.videoIdFromThumbUrl(`https://i.ytimg.com.evil.example/vi/${id}/hqdefault.jpg`), null);
  assert.equal(lib.videoIdFromThumbUrl('https://i.ytimg.com/vi/short/hqdefault.jpg'), null);
  assert.equal(lib.videoIdFromThumbUrl(''), null);
  assert.equal(lib.videoIdFromThumbUrl(undefined), null);
});

test('candidateUrls are built from a validated id, largest first', () => {
  assert.deepEqual(lib.candidateUrls('dQw4w9WgXcQ'), [
    'https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg',
    'https://i.ytimg.com/vi/dQw4w9WgXcQ/hq720.jpg',
    'https://i.ytimg.com/vi/dQw4w9WgXcQ/sddefault.jpg',
    'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
  ]);
  assert.deepEqual(lib.candidateUrls('../../etc/x'), []);
  assert.deepEqual(lib.candidateUrls('dQw4w9WgXcQ/../x'), []);
  assert.deepEqual(lib.candidateUrls(null), []);
});

test('interpret: SynthID detected', () => {
  const body = {
    object: 'content_provenance_check',
    created_at: 1778000000,
    results: [
      { type: 'c2pa', outcome: 'not_detected', validation_state: 'not_present', issuer: null, model: null, generated_at: null },
      { type: 'synthid', outcome: 'detected', model: 'gpt-image', generated_at: '2026-07-27T18:34:12Z' },
    ],
  };
  assert.deepEqual(lib.interpret(body), { detected: true, model: 'gpt-image' });
});

test('interpret: nothing detected', () => {
  const body = {
    results: [
      { type: 'c2pa', outcome: 'not_detected', validation_state: 'not_present' },
      { type: 'synthid', outcome: 'not_detected', model: null, generated_at: null },
    ],
  };
  assert.deepEqual(lib.interpret(body), { detected: false, model: null });
});

test('interpret: C2PA counts only when it validates', () => {
  const c2pa = (state) => ({ results: [{ type: 'c2pa', outcome: 'detected', validation_state: state, model: 'gpt-image' }] });
  assert.equal(lib.interpret(c2pa('trusted')).detected, true);
  assert.equal(lib.interpret(c2pa('valid')).detected, true);
  assert.equal(lib.interpret(c2pa('invalid')).detected, false);
  assert.equal(lib.interpret(c2pa('invalid')).model, null);
});

test('interpret: detected with no model recorded, and unknown signal types ignored', () => {
  assert.deepEqual(lib.interpret({ results: [{ type: 'synthid', outcome: 'detected', model: null }] }), {
    detected: true,
    model: null,
  });
  assert.deepEqual(lib.interpret({ results: [{ type: 'future_signal', outcome: 'detected', model: 'x' }] }), {
    detected: false,
    model: null,
  });
});

test('interpret: malformed bodies are null, never "not detected"', () => {
  assert.equal(lib.interpret(null), null);
  assert.equal(lib.interpret('ok'), null);
  assert.equal(lib.interpret({}), null);
  assert.equal(lib.interpret({ error: { message: 'nope' } }), null);
  assert.equal(lib.interpret({ results: 'x' }), null);
});

test('nextBackoff doubles from 30 s and stops at 15 min', () => {
  assert.equal(lib.nextBackoff(0), 30000);
  assert.equal(lib.nextBackoff(undefined), 30000);
  assert.equal(lib.nextBackoff(30000), 60000);
  assert.equal(lib.nextBackoff(480000), 900000);
  assert.equal(lib.nextBackoff(900000), 900000);
});

test('retryAfterMs parses seconds and dates, clamps, and rejects junk', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  assert.equal(lib.retryAfterMs('5', now), 5000);
  assert.equal(lib.retryAfterMs(' 120 ', now), 120000);
  assert.equal(lib.retryAfterMs('0', now), 1000);
  assert.equal(lib.retryAfterMs('999999', now), 3600000);
  assert.equal(lib.retryAfterMs('Mon, 30 Nov 2026 12:00:30 GMT', now), 30000);
  assert.equal(lib.retryAfterMs('Mon, 30 Nov 2026 11:00:00 GMT', now), 1000);
  assert.equal(lib.retryAfterMs(null, now), null);
  assert.equal(lib.retryAfterMs('', now), null);
  assert.equal(lib.retryAfterMs('soon', now), null);
});

test('cache entries expire: 60 days when detected, 14 days when not', () => {
  const day = 86400000;
  const now = 1_800_000_000_000;
  assert.deepEqual(lib.verdictEntry(true, 'gpt-image', now), { d: 1, m: 'gpt-image', t: now });
  assert.deepEqual(lib.verdictEntry(false, undefined, now), { d: 0, m: null, t: now });
  assert.equal(lib.isFreshVerdict({ d: 1, m: null, t: now - 59 * day }, now), true);
  assert.equal(lib.isFreshVerdict({ d: 1, m: null, t: now - 61 * day }, now), false);
  assert.equal(lib.isFreshVerdict({ d: 0, m: null, t: now - 13 * day }, now), true);
  assert.equal(lib.isFreshVerdict({ d: 0, m: null, t: now - 15 * day }, now), false);
  assert.equal(lib.isFreshVerdict(undefined, now), false);
  assert.equal(lib.isFreshVerdict({ d: 1 }, now), false);
});

test('an image the API could not use is remembered for one day only', () => {
  const day = 86400000;
  const now = 1_800_000_000_000;
  assert.deepEqual(lib.verdictEntry(false, null, now, true), { d: 0, m: null, t: now, x: 1 });
  assert.equal(lib.isFreshVerdict({ d: 0, m: null, t: now - 0.9 * day, x: 1 }, now), true);
  assert.equal(lib.isFreshVerdict({ d: 0, m: null, t: now - 1.1 * day, x: 1 }, now), false);
});

test('dayKey uses the local calendar day', () => {
  assert.equal(lib.dayKey(new Date(2026, 10, 30, 23, 59).getTime()), '2026-11-30');
  assert.equal(lib.dayKey(new Date(2026, 11, 1, 0, 0).getTime()), '2026-12-01');
  assert.equal(lib.dayKey(new Date(2027, 0, 5, 9, 0).getTime()), '2027-01-05');
});

test('maskKey never shows the middle of the key', () => {
  assert.equal(lib.maskKey('sk-proj-abcdefghijklmnop1234'), 'sk-…1234');
  assert.equal(lib.maskKey('short'), '••••');
  assert.equal(lib.maskKey(''), '');
  assert.equal(lib.maskKey(undefined), '');
});

test('the key can only be sent to OpenAI or to this machine', () => {
  assert.equal(lib.isAllowedCheckBase('https://api.openai.com'), true);
  assert.equal(lib.isAllowedCheckBase('http://localhost:8787'), true);
  assert.equal(lib.isAllowedCheckBase('http://127.0.0.1:8787'), true);
  assert.equal(lib.isAllowedCheckBase('https://api.openai.com.evil.example'), false);
  assert.equal(lib.isAllowedCheckBase('https://evil.example'), false);
  assert.equal(lib.isAllowedCheckBase('http://localhost:8787/x'), false);
  assert.equal(lib.isAllowedCheckBase('http://localhost.evil.example:8787'), false);
  assert.equal(lib.isAllowedCheckBase('http://localhost:8787@evil.example'), false);
  assert.equal(lib.isAllowedCheckBase(undefined), false);
  assert.equal(lib.isAllowedCheckBase(['http://localhost:8787']), false, 'only a string qualifies');
});

test('normalizeSettings fills defaults and clamps', () => {
  assert.deepEqual(lib.normalizeSettings(undefined), {
    enabled: true,
    dailyCap: 100,
    likelyAt: 90,
    checkBase: 'https://api.openai.com',
    scoringBase: 'https://generativelanguage.googleapis.com',
  });
  assert.deepEqual(lib.normalizeSettings({ enabled: false, dailyCap: 0, checkBase: 'https://evil.example' }), {
    enabled: false,
    dailyCap: 1,
    likelyAt: 90,
    checkBase: 'https://api.openai.com',
    scoringBase: 'https://generativelanguage.googleapis.com',
  });
  assert.equal(lib.normalizeSettings({ dailyCap: 'abc' }).dailyCap, 100);
  assert.equal(lib.normalizeSettings({ dailyCap: 12.6 }).dailyCap, 13);
  assert.equal(lib.normalizeSettings({ checkBase: 'http://localhost:8787' }).checkBase, 'http://localhost:8787');
});

test('the stored key is only used against OpenAI itself', () => {
  assert.equal(lib.checkKeyFor('https://api.openai.com', 'sk-real'), 'sk-real');
  assert.equal(lib.checkKeyFor('http://127.0.0.1:8787', 'sk-real'), lib.LOCAL_CHECK_TOKEN);
  assert.equal(lib.checkKeyFor('http://localhost:8787', 'sk-real'), lib.LOCAL_CHECK_TOKEN);
  assert.notEqual(lib.LOCAL_CHECK_TOKEN, 'sk-real');
});

test('classifyStatus maps HTTP statuses to what the scanner does next', () => {
  assert.equal(lib.classifyStatus(200), 'ok');
  assert.equal(lib.classifyStatus(429), 'rate_limited');
  assert.equal(lib.classifyStatus(401), 'auth');
  assert.equal(lib.classifyStatus(403), 'auth');
  assert.equal(lib.classifyStatus(404), 'no_access');
  assert.equal(lib.classifyStatus(400), 'bad_file');
  assert.equal(lib.classifyStatus(413), 'bad_file');
  assert.equal(lib.classifyStatus(500), 'retry');
  assert.equal(lib.classifyStatus(503), 'retry');
  assert.equal(lib.classifyStatus(0), 'retry');
});

test('rollCheckRun resets the counters on a new day and drops an expired pause', () => {
  const morning = new Date(2026, 10, 30, 9, 0).getTime();
  const nextDay = new Date(2026, 11, 1, 9, 0).getTime();
  assert.deepEqual(lib.rollCheckRun(undefined, morning), {
    day: '2026-11-30',
    checked: 0,
    verified: 0,
    lastDoneAt: 0,
    pause: null,
    backoffMs: 0,
    gapMs: lib.MIN_GAP_MS,
    streak: 0,
    streakFrom: 0,
    quota: null,
    last429: null,
  });

  const run = { day: '2026-11-30', checked: 40, verified: 3, lastDoneAt: morning, pause: null, backoffMs: 60000 };
  assert.equal(lib.rollCheckRun(run, morning + 1000).checked, 40);
  const rolled = lib.rollCheckRun(run, nextDay);
  assert.equal(rolled.day, '2026-12-01');
  assert.equal(rolled.checked, 0);
  assert.equal(rolled.verified, 0);
  assert.equal(rolled.backoffMs, 60000);
  assert.equal(lib.rollCheckRun({ ...run, gapMs: 10000 }, nextDay).gapMs, 5000, 'a new day starts at half the learned wait');
  assert.equal(lib.rollCheckRun({ ...run, gapMs: 3000 }, nextDay).gapMs, 2500);
  assert.equal(lib.rollCheckRun({ ...run, gapMs: 10000 }, morning + 1000).gapMs, 10000, 'but not within the day');
  assert.equal(run.checked, 40, 'input is not mutated');

  const paused = { ...run, pause: { reason: 'rate_limited', until: morning + 5000 } };
  assert.deepEqual(lib.rollCheckRun(paused, morning + 4999).pause, { reason: 'rate_limited', until: morning + 5000 });
  assert.equal(lib.rollCheckRun(paused, morning + 5000).pause, null);

  const keyPause = { ...run, pause: { reason: 'auth' } };
  assert.deepEqual(lib.rollCheckRun(keyPause, nextDay).pause, { reason: 'auth' }, 'a pause with no end survives');
  assert.equal(lib.rollCheckRun({ ...run, pause: { until: 'x' } }, morning).pause, null, 'junk pause is dropped');
});

test('blockReason: order of the gates', () => {
  const now = new Date(2026, 10, 30, 9, 0).getTime();
  const settings = lib.normalizeSettings({ dailyCap: 3 });
  const run = lib.rollCheckRun(undefined, now);

  assert.equal(lib.blockReason(settings, true, run, now), null);
  assert.deepEqual(lib.blockReason({ ...settings, enabled: false }, true, run, now), { reason: 'disabled' });
  assert.deepEqual(lib.blockReason(settings, false, run, now), { reason: 'no_key' });

  assert.deepEqual(lib.blockReason(settings, true, { ...run, pause: { reason: 'auth' } }, now), { reason: 'auth' });
  assert.deepEqual(lib.blockReason(settings, true, { ...run, pause: { reason: 'no_access' } }, now), {
    reason: 'no_access',
  });
  assert.deepEqual(lib.blockReason(settings, true, { ...run, pause: { reason: 'unexpected_response' } }, now), {
    reason: 'unexpected_response',
  });
  assert.deepEqual(
    lib.blockReason(settings, true, { ...run, pause: { reason: 'rate_limited', until: now + 6000 } }, now),
    { reason: 'rate_limited', retryAt: now + 6000 },
  );

  assert.equal(lib.blockReason(settings, true, { ...run, checked: 2 }, now), null);
  assert.deepEqual(lib.blockReason(settings, true, { ...run, checked: 3 }, now), {
    reason: 'daily_cap',
    retryAt: new Date(2026, 11, 1, 0, 0).getTime(),
  });

  const justDone = { ...run, lastDoneAt: now - 1000 };
  assert.deepEqual(lib.blockReason(settings, true, justDone, now), {
    reason: 'pacing',
    retryAt: now - 1000 + lib.MIN_GAP_MS,
  });
  assert.equal(lib.blockReason(settings, true, { ...run, lastDoneAt: now - lib.MIN_GAP_MS }, now), null);
});

test('the daily cap lifts by itself the next day', () => {
  const now = new Date(2026, 10, 30, 23, 0).getTime();
  const settings = lib.normalizeSettings({ dailyCap: 3 });
  const capped = { ...lib.rollCheckRun(undefined, now), checked: 3 };
  const block = lib.blockReason(settings, true, capped, now);
  assert.equal(block.reason, 'daily_cap');
  assert.equal(lib.blockReason(settings, true, lib.rollCheckRun(capped, block.retryAt), block.retryAt), null);
});

test('pauseAfter429: first one trusts Retry-After, repeats never undercut the back-off', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  assert.deepEqual(lib.pauseAfter429('6', 0, now), { waitMs: 6000, backoffMs: 30000 });
  assert.deepEqual(lib.pauseAfter429(null, 0, now), { waitMs: 30000, backoffMs: 30000 });
  assert.deepEqual(lib.pauseAfter429('6', 30000, now), { waitMs: 60000, backoffMs: 60000 });
  assert.deepEqual(lib.pauseAfter429('600', 30000, now), { waitMs: 600000, backoffMs: 60000 });
  assert.deepEqual(lib.pauseAfter429(null, 900000, now), { waitMs: 900000, backoffMs: 900000 });
});

test('isShortsThumbUrl recognises the vertical copies Shorts shelves use', () => {
  const id = 'cC--zBzV5iQ';
  assert.equal(lib.isShortsThumbUrl(`https://i.ytimg.com/vi/${id}/oar2.jpg?sqp=-oaymwEoCJUDENAF`), true);
  assert.equal(lib.isShortsThumbUrl(`https://i.ytimg.com/vi/${id}/oar1.jpg`), true);
  assert.equal(lib.isShortsThumbUrl(`https://i.ytimg.com/vi/${id}/oardefault.jpg`), true);
  assert.equal(lib.isShortsThumbUrl(`https://i.ytimg.com/vi_webp/${id}/oar2.webp`), true);
  assert.equal(lib.isShortsThumbUrl(`https://i.ytimg.com/vi/${id}/hq720.jpg`), false);
  assert.equal(lib.isShortsThumbUrl(`https://i.ytimg.com/vi/${id}/maxresdefault.jpg`), false);
  assert.equal(lib.isShortsThumbUrl(`https://evil.example/vi/${id}/oar2.jpg`), false);
  assert.equal(lib.isShortsThumbUrl(undefined), false);
});

test('pace: a 429 doubles the wait, ten served checks in a row win 20% back', () => {
  let run = lib.freshCheckRun(0);
  assert.equal(lib.gapOf(run), 2500);

  Object.assign(run, lib.afterRateLimit(run));
  assert.deepEqual({ gapMs: run.gapMs, streak: run.streak }, { gapMs: 5000, streak: 0 });
  Object.assign(run, lib.afterRateLimit(run));
  assert.equal(run.gapMs, 10000);

  for (let i = 0; i < 9; i += 1) Object.assign(run, lib.afterServed(run, 1000 + i));
  assert.deepEqual({ gapMs: run.gapMs, streak: run.streak }, { gapMs: 10000, streak: 9 });
  assert.equal(run.streakFrom, 1000, 'the streak remembers when it began');
  Object.assign(run, lib.afterServed(run, 5000));
  assert.deepEqual({ gapMs: run.gapMs, streak: run.streak, streakFrom: run.streakFrom }, { gapMs: 8000, streak: 10, streakFrom: 1000 });
  assert.equal(lib.afterRateLimit(run).streakFrom, 0);

  for (let i = 0; i < 200; i += 1) Object.assign(run, lib.afterServed(run, 6000 + i));
  assert.equal(run.gapMs, 2500, 'never faster than the minimum');

  run.gapMs = 100000;
  assert.equal(lib.afterRateLimit(run).gapMs, lib.MAX_GAP_MS, 'never slower than the maximum');
  assert.equal(lib.gapOf({ gapMs: 'junk' }), 2500);
  assert.equal(lib.gapOf({ gapMs: 5 }), 2500);
  assert.equal(lib.gapOf(undefined), 2500);
});

test('parseDurationMs reads the formats rate-limit headers use', () => {
  assert.equal(lib.parseDurationMs('1s'), 1000);
  assert.equal(lib.parseDurationMs('6m0s'), 360000);
  assert.equal(lib.parseDurationMs('1h2m3s'), 3723000);
  assert.equal(lib.parseDurationMs('250ms'), 250);
  assert.equal(lib.parseDurationMs('1.5s'), 1500);
  assert.equal(lib.parseDurationMs('12'), 12000);
  assert.equal(lib.parseDurationMs(' 7s '), 7000);
  assert.equal(lib.parseDurationMs('soon'), null);
  assert.equal(lib.parseDurationMs('5 minutes'), null);
  assert.equal(lib.parseDurationMs(''), null);
  assert.equal(lib.parseDurationMs(null), null);
});

test('readQuota needs both "remaining" and "reset" and tolerates a missing limit', () => {
  const now = 1_800_000_000_000;
  const headers = (map) => (name) => (name in map ? map[name] : null);
  assert.deepEqual(
    lib.readQuota(headers({ 'x-ratelimit-limit-requests': '10', 'x-ratelimit-remaining-requests': '7', 'x-ratelimit-reset-requests': '18s' }), now),
    { limit: 10, remaining: 7, at: now, resetAt: now + 18000 },
  );
  assert.deepEqual(
    lib.readQuota(headers({ 'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '1m0s' }), now),
    { limit: null, remaining: 0, at: now, resetAt: now + 60000 },
  );
  assert.equal(lib.readQuota(headers({}), now), null);
  assert.equal(lib.readQuota(headers({ 'x-ratelimit-remaining-requests': '3' }), now), null);
  assert.equal(lib.readQuota(headers({ 'x-ratelimit-remaining-requests': 'many', 'x-ratelimit-reset-requests': '5s' }), now), null);
  assert.equal(lib.readQuota(headers({ 'x-ratelimit-remaining-requests': '3', 'x-ratelimit-reset-requests': '0s' }), now), null);
  const capped = lib.readQuota(headers({ 'x-ratelimit-remaining-requests': '3', 'x-ratelimit-reset-requests': '90d' }), now);
  assert.equal(capped.resetAt, now + 86400000, 'a reset far away is capped at a day');
});

test('nextSlot: learned gap, spreading a short window, stopping at zero, ignoring stale or long windows', () => {
  const t = 1_800_000_000_000;
  const base = { ...lib.freshCheckRun(t), lastDoneAt: t };
  assert.equal(lib.nextSlot(base, t), t + 2500);
  assert.equal(lib.nextSlot({ ...base, gapMs: 8000 }, t), t + 8000);

  // 2 of 3 left in a 15 s window: one every 5 s instead of every 2.5 s
  const short = { ...base, quota: { limit: 3, remaining: 2, at: t, resetAt: t + 15000 } };
  assert.equal(lib.nextSlot(short, t), t + 5000);
  // plenty left: the learned gap still rules
  assert.equal(lib.nextSlot({ ...base, quota: { limit: 100, remaining: 99, at: t, resetAt: t + 15000 } }, t), t + 2500);
  // nothing left: wait for the reset, however long
  const empty = { ...base, quota: { limit: 3, remaining: 0, at: t, resetAt: t + 40000 } };
  assert.equal(lib.nextSlot(empty, t), t + 40000);
  // a daily quota is not spread over the day…
  const daily = { ...base, quota: { limit: 200, remaining: 50, at: t, resetAt: t + 20 * 3600000 } };
  assert.equal(lib.nextSlot(daily, t), t + 2500);
  // …but is still respected when it runs out
  assert.equal(lib.nextSlot({ ...daily, quota: { ...daily.quota, remaining: 0 } }, t), t + 20 * 3600000);
  // once the reset time has passed, old numbers mean nothing
  assert.equal(lib.nextSlot(empty, t + 40000), t + 2500);
  assert.equal(lib.liveQuota(empty, t + 40000), null);
  assert.equal(lib.liveQuota({ quota: { remaining: 'x', at: t, resetAt: t + 5 } }, t), null);
});

test('blockReason paces by the learned gap and the reported quota', () => {
  const t = new Date(2026, 10, 30, 9, 0).getTime();
  const settings = lib.normalizeSettings();
  const run = { ...lib.rollCheckRun(undefined, t), lastDoneAt: t - 3000, gapMs: 10000 };
  assert.deepEqual(lib.blockReason(settings, true, run, t), { reason: 'pacing', retryAt: t + 7000 });
  assert.equal(lib.blockReason(settings, true, run, t + 7000), null);
  const empty = { ...run, gapMs: 2500, quota: { limit: 5, remaining: 0, at: t - 3000, resetAt: t + 30000 } };
  assert.deepEqual(lib.blockReason(settings, true, empty, t), { reason: 'pacing', retryAt: t + 30000 });
});

test('readCheckError tells "too fast" from "no credit" and keeps what OpenAI said', () => {
  assert.deepEqual(
    lib.readCheckError({ error: { message: 'Rate limit reached: Limit 3, Used 3. Please try again in 20s.', type: 'requests', code: 'rate_limit_exceeded' } }),
    { kind: 'rate_limit', code: 'rate_limit_exceeded', message: 'Rate limit reached: Limit 3, Used 3. Please try again in 20s.' },
  );
  assert.equal(lib.readCheckError({ error: { message: 'You exceeded your current quota', type: 'insufficient_quota', code: 'insufficient_quota' } }).kind, 'no_credit');
  assert.equal(lib.readCheckError({ error: { message: 'x', type: 'insufficient_quota', code: null } }).kind, 'no_credit');
  assert.equal(lib.readCheckError({ error: { code: 'billing_hard_limit_reached' } }).kind, 'no_credit');
  assert.deepEqual(lib.readCheckError(null), { kind: 'rate_limit', code: '', message: '' });
  assert.deepEqual(lib.readCheckError({ error: 'nope' }), { kind: 'rate_limit', code: '', message: '' });
  assert.equal(lib.readCheckError({ error: { message: 'm'.repeat(1000) } }).message.length, 300);
});

// ---- scoring ------------------------------------------------------------------------------------

test('scoring request body uses the field names Google documents for the Interactions API', () => {
  const body = lib.buildScoreRequest([
    { data: 'AAAA', mimeType: 'image/jpeg' },
    { data: 'BBBB', mimeType: 'image/jpeg' },
  ]);
  assert.equal(body.model, 'gemini-3.5-flash-lite');
  assert.deepEqual(body.generation_config, { thinking_level: 'minimal' });
  assert.equal(body.response_format.type, 'text');
  assert.equal(body.response_format.mime_type, 'application/json');
  assert.equal(body.response_format.schema.type, 'array');
  assert.deepEqual(body.response_format.schema.items.required, ['i', 'p']);

  assert.equal(body.input.length, 5, 'instruction, then a number and an image per thumbnail');
  assert.equal(body.input[0].type, 'text');
  assert.deepEqual(body.input[1], { type: 'text', text: 'Image 1:' });
  assert.deepEqual(body.input[2], { type: 'image', data: 'AAAA', mime_type: 'image/jpeg', resolution: 'medium' });
  assert.deepEqual(body.input[3], { type: 'text', text: 'Image 2:' });
  assert.equal(body.input[4].data, 'BBBB');
  assert.doesNotMatch(JSON.stringify(body), /dQw4w9WgXcQ|ytimg/, 'no video id or address goes along');
});

test('readScoreReply maps the model answer back to the images, ignoring what it cannot use', () => {
  const reply = (text) => ({ status: 'completed', steps: [{ type: 'thought' }, { type: 'model_output', content: [{ type: 'text', text }] }] });
  assert.deepEqual(lib.readScoreReply(reply('[{"i":1,"p":90},{"i":2,"p":5},{"i":3,"p":40}]'), 3), [90, 5, 40]);
  assert.deepEqual(lib.readScoreReply(reply('[{"i":2,"p":77.6}]'), 3), [null, 78, null], 'missing images stay unscored');
  assert.deepEqual(
    lib.readScoreReply(reply('[{"i":1,"p":10},{"i":1,"p":99},{"i":0,"p":50},{"i":9,"p":50},{"i":2,"p":150},{"i":3,"p":-1},{"i":"x","p":1}]'), 3),
    [10, null, null],
    'duplicates, out-of-range numbers and impossible scores are dropped',
  );
  // text split over several parts is joined
  assert.deepEqual(
    lib.readScoreReply({ steps: [{ type: 'model_output', content: [{ type: 'text', text: '[{"i":1,' }, { type: 'text', text: '"p":60}]' }] }] }, 1),
    [60],
  );
  assert.equal(lib.readScoreReply(reply('I think the first one is AI.'), 3), null);
  assert.equal(lib.readScoreReply(reply('{"i":1,"p":90}'), 3), null);
  assert.equal(lib.readScoreReply(reply('[]'), 3), null);
  assert.equal(lib.readScoreReply({ steps: [] }, 3), null);
  assert.equal(lib.readScoreReply({ error: { code: 'safety' } }, 3), null);
  assert.equal(lib.readScoreReply(null, 3), null);
});

test('the Gemini key goes to Google only, and the two keys cannot be mixed up', () => {
  assert.equal(lib.isAllowedScoringBase('https://generativelanguage.googleapis.com'), true);
  assert.equal(lib.isAllowedScoringBase('http://127.0.0.1:8787'), true);
  assert.equal(lib.isAllowedScoringBase('https://api.openai.com'), false, "OpenAI's host is not a scoring host");
  assert.equal(lib.isAllowedScoringBase('https://generativelanguage.googleapis.com.evil.example'), false);
  assert.equal(lib.isAllowedScoringBase(['http://localhost:1234']), false);
  assert.equal(lib.isAllowedCheckBase('https://generativelanguage.googleapis.com'), false, "Google's host is not a check host");
  assert.equal(lib.scoringKeyFor('https://generativelanguage.googleapis.com', 'g-key'), 'g-key');
  assert.equal(lib.scoringKeyFor('http://127.0.0.1:8787', 'g-key'), lib.LOCAL_SCORING_TOKEN);
  assert.equal(lib.scoringKeyFor('https://api.openai.com', 'g-key'), lib.LOCAL_SCORING_TOKEN, 'never to OpenAI');
  assert.equal(lib.checkKeyFor('https://generativelanguage.googleapis.com', 'sk-key'), lib.LOCAL_CHECK_TOKEN, 'never to Google');
  assert.notEqual(lib.LOCAL_SCORING_TOKEN, lib.LOCAL_CHECK_TOKEN);
});

test('scoringThumbUrls are built from a validated id', () => {
  assert.deepEqual(lib.scoringThumbUrls('dQw4w9WgXcQ'), [
    'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
    'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg',
  ]);
  assert.deepEqual(lib.scoringThumbUrls('../x'), []);
});

test('classifyScoringError tells rate, quota and key problems apart, in both of Google\'s answer shapes', () => {
  // the shape Google documents for the Interactions API
  assert.deepEqual(lib.classifyScoringError(429, { error: { code: 'rate_limit_exceeded', message: 'slow down' } }), {
    kind: 'rate',
    code: 'rate_limit_exceeded',
    message: 'slow down',
    retryMs: null,
  });
  assert.equal(lib.classifyScoringError(429, { error: { code: 'too_many_requests' } }).kind, 'rate');
  assert.equal(lib.classifyScoringError(429, { error: { code: 'quota_exceeded' } }).kind, 'quota');
  assert.equal(lib.classifyScoringError(401, { error: { code: 'authentication' } }).kind, 'auth');
  assert.equal(lib.classifyScoringError(403, { error: { code: 'permission_denied' } }).kind, 'auth');

  // the older Google API shape: a wrong key is a 400, and limits are RESOURCE_EXHAUSTED
  const wrongKey = {
    error: {
      code: 400,
      status: 'INVALID_ARGUMENT',
      message: 'API key not valid. Please pass a valid API key.',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }],
    },
  };
  assert.equal(lib.classifyScoringError(400, wrongKey).kind, 'auth', 'a mistyped key must not look like a passing error');
  const perMinute = {
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      message: 'You exceeded your current quota. Limit: 15 requests per minute.',
      details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '34s' }],
    },
  };
  assert.equal(lib.classifyScoringError(429, perMinute).kind, 'rate');
  assert.equal(lib.classifyScoringError(429, perMinute).retryMs, 34000, 'Google said how long to wait');
  const perDay = { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded: requests per day.' } };
  assert.equal(lib.classifyScoringError(429, perDay).kind, 'quota');

  assert.equal(lib.classifyScoringError(500, null).kind, 'other');
  assert.equal(lib.classifyScoringError(400, { error: { code: 'invalid_argument', message: 'bad schema' } }).kind, 'other');
  assert.equal(lib.classifyScoringError(400, { error: { code: 'safety', message: 'm'.repeat(999) } }).message.length, 300);
});

test('backoffPause grows from 30 s to 15 min', () => {
  assert.deepEqual(lib.backoffPause(0), { waitMs: 30000, backoffMs: 30000 });
  assert.deepEqual(lib.backoffPause(30000), { waitMs: 60000, backoffMs: 60000 });
  assert.deepEqual(lib.backoffPause(900000), { waitMs: 900000, backoffMs: 900000 });
});

test('a thumbnail without a score stands in the middle of the queue', () => {
  assert.equal(lib.priorityOf(90), 90);
  assert.equal(lib.priorityOf(0), 0);
  assert.equal(lib.priorityOf(undefined), 50);
  assert.equal(lib.priorityOf(null), 50);
  assert.equal(lib.priorityOf(NaN), 50);
  const now = 1_800_000_000_000;
  assert.equal(lib.isFreshScore(lib.scoreEntry(70, now), now + 13 * 86400000), true);
  assert.equal(lib.isFreshScore(lib.scoreEntry(70, now), now + 15 * 86400000), false);
  assert.equal(lib.isFreshScore({ p: '70', t: now }, now), false);
  // "asked, got nothing" is remembered too, but only for a day
  assert.deepEqual(lib.scoreEntry(null, now), { p: null, t: now });
  assert.deepEqual(lib.scoreEntry(undefined, now), { p: null, t: now });
  assert.equal(lib.isFreshScore(lib.scoreEntry(null, now), now + 0.9 * 86400000), true);
  assert.equal(lib.isFreshScore(lib.scoreEntry(null, now), now + 1.1 * 86400000), false);
});

test('scoringBlock: off without a key, then pause, daily calls and the gap between calls', () => {
  const now = new Date(2026, 10, 30, 9, 0).getTime();
  const run = lib.rollScoringRun(undefined, now);
  assert.deepEqual(lib.scoringBlock(run, false, now), { reason: 'off' });
  assert.equal(lib.scoringBlock(run, true, now), null);
  assert.deepEqual(lib.scoringBlock({ ...run, pause: { reason: 'auth' } }, true, now), { reason: 'auth' });
  assert.deepEqual(lib.scoringBlock({ ...run, pause: { reason: 'rate', until: now + 30000 } }, true, now), {
    reason: 'rate',
    retryAt: now + 30000,
  });
  assert.equal(lib.scoringBlock({ ...run, calls: lib.SCORING_DAILY_CALLS }, true, now).reason, 'daily_cap');
  assert.deepEqual(lib.scoringBlock({ ...run, lastDoneAt: now - 1000 }, true, now), {
    reason: 'pacing',
    retryAt: now - 1000 + lib.SCORING_GAP_MS,
  });

  const tomorrow = new Date(2026, 11, 1, 9, 0).getTime();
  const kept = { byScore: { n: 9, hits: 3 }, control: { n: 2, hits: 0 } };
  const used = { ...run, calls: 300, pause: { reason: 'rate', until: now + 30000 }, stats: kept };
  const rolled = lib.rollScoringRun(used, tomorrow);
  assert.equal(rolled.calls, 0, 'the call count is per day');
  assert.equal(rolled.pause, null);
  assert.deepEqual(rolled.stats, kept, 'the comparison keeps counting');
  assert.deepEqual(lib.rollScoringRun({ stats: 'junk' }, now).stats, lib.freshOrderStats());
  assert.deepEqual(lib.rollScoringRun({ stats: { byScore: { n: 2, hits: 9 } } }, now).stats.byScore, { n: 2, hits: 2 }, 'never more hits than checks');
});

test('countCheck files a verdict under how the thumbnail was picked', () => {
  let stats = lib.freshOrderStats();
  stats = lib.countCheck(stats, 'byScore', true);
  stats = lib.countCheck(stats, 'byScore', false);
  stats = lib.countCheck(stats, 'control', false);
  stats = lib.countCheck(stats, 'control', true);
  stats = lib.countCheck(stats, 'byScore', false);
  assert.deepEqual(stats, { byScore: { n: 3, hits: 1 }, control: { n: 2, hits: 1 } });
  assert.deepEqual(lib.countCheck(stats, undefined, true), stats, 'a check made without sorting is not counted');
  assert.deepEqual(lib.countCheck(undefined, 'control', true), { byScore: { n: 0, hits: 0 }, control: { n: 1, hits: 1 } });
});

test('every fifth check on a page is a control pick', () => {
  const picks = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((served) => lib.isControlPick(served));
  assert.deepEqual(picks, [false, false, false, false, true, false, false, false, false, true]);
});

test('settings carry a scoring base that can only be Google or this machine', () => {
  assert.equal(lib.normalizeSettings(undefined).scoringBase, 'https://generativelanguage.googleapis.com');
  assert.equal(lib.normalizeSettings({ scoringBase: 'http://127.0.0.1:9000' }).scoringBase, 'http://127.0.0.1:9000');
  assert.equal(lib.normalizeSettings({ scoringBase: 'https://evil.example' }).scoringBase, 'https://generativelanguage.googleapis.com');
  assert.equal(lib.normalizeSettings({ scoringBase: 'https://api.openai.com' }).scoringBase, 'https://generativelanguage.googleapis.com');
});

test('isLikely: only a high enough score, and never anything that is not a score', () => {
  assert.equal(lib.isLikely(90, 90), true);
  assert.equal(lib.isLikely(89, 90), false);
  assert.equal(lib.isLikely(100, 90), true);
  assert.equal(lib.isLikely(85, 85), true);
  assert.equal(lib.isLikely(84, 85), false);
  assert.equal(lib.isLikely(90), true, 'without a setting the default of 90 applies');
  assert.equal(lib.isLikely(89), false);
  assert.equal(lib.isLikely(null, 50), false);
  assert.equal(lib.isLikely(undefined, 50), false);
  assert.equal(lib.isLikely('95', 50), false);
  assert.equal(lib.isLikely(NaN, 50), false);
  assert.equal(lib.isLikely(95, NaN), true, 'a broken setting falls back to the default');
});

test('the "Likely AI" cut-off is a setting that stays between 50 and 100', () => {
  assert.equal(lib.normalizeSettings(undefined).likelyAt, 90);
  assert.equal(lib.normalizeSettings({ likelyAt: 75 }).likelyAt, 75);
  assert.equal(lib.normalizeSettings({ likelyAt: 10 }).likelyAt, 50);
  assert.equal(lib.normalizeSettings({ likelyAt: 400 }).likelyAt, 100);
  assert.equal(lib.normalizeSettings({ likelyAt: 'x' }).likelyAt, 90);
});
