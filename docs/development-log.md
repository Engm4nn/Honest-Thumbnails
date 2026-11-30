> **Planning log, kept as it was written.** This is the working plan the AI assistant kept while
> building the extension: facts gathered, approaches weighed, critiques received and what changed
> as a result. It is long, partly superseded by later revisions, and uses names the code no longer
> has ("AI Thumbnail Check", "sorter", `test/e2e-sorter.mjs`, `test/real-sorter-check.mjs`; today
> "Honest Thumbnails", "scoring", `test/e2e-scoring.mjs`, `test/real-score-check.mjs`). For the
> current state read
> [ARCHITECTURE.md](ARCHITECTURE.md) and [DECISIONS.md](DECISIONS.md).

# AI Thumbnail Check — plan

Chrome extension (Manifest V3) that marks YouTube thumbnails made with OpenAI image models.
Revision 2, after one adversarial critique (see the end).

## Goal

While browsing youtube.com, thumbnails that carry OpenAI's invisible SynthID watermark get a small
"AI · OpenAI" badge, automatically, without the user uploading anything by hand.

## Facts this plan rests on (recon, 2026-11-30)

- YouTube re-encodes thumbnails and strips all metadata. Checked on real files from `i.ytimg.com`
  (JPEG and WebP): no EXIF, XMP, ICC or C2PA/JUMBF. So C2PA Content Credentials never survive;
  only a pixel watermark can.
- The user uploaded two YouTube thumbnails to OpenAI's verify tool by hand and both came back as
  made by OpenAI. So SynthID survives YouTube's re-encode at least at 1280x720.
- OpenAI documents an API for the same check:
  `POST https://api.openai.com/v1/content_provenance_checks`, `Authorization: Bearer <key>`,
  multipart body with a single `file` part (PNG/JPEG/WebP/GIF, max 50 MiB). Response:
  `{ object, created_at, results: [ {type:"c2pa", outcome, validation_state, issuer, model, generated_at},
  {type:"synthid", outcome, model, generated_at} ] }`, `outcome` is `detected` | `not_detected`.
  Errors: 400 bad/unsupported file, 404 organisation without access, 429 `rate_limit_exceeded`
  (honour `Retry-After`). Docs: developers.openai.com/api/docs/guides/content-provenance
- Not documented: price per check, the actual rate limit numbers ("strict rate limits"), CORS.
- The API only detects OpenAI's own content. Google has no public SynthID API (synthid.com is a
  sign-in web page, ~10 checks/day, terms forbid bulk checking by software). Gemini-made
  thumbnails therefore cannot be detected automatically.
- A simple local frequency analysis of the two sample thumbnails does not separate them from
  non-AI thumbnails. No free local pre-filter.
- `i.ytimg.com` sends `access-control-allow-origin: *`. A missing size returns HTTP 404 with a
  120x90 placeholder body. `hq720.jpg` works without the signed query. In three samples it existed
  exactly when `maxresdefault.jpg` did; videos without either only have `sddefault`/`hqdefault`
  (4:3, letterboxed), which is also what the page then shows, cropped.
- Live DOM today: search results use `img < yt-image < a#thumbnail[absolute] < ytd-thumbnail[relative]`,
  Shorts shelves use `img < div.ytThumbnailViewModelImage[absolute] < yt-thumbnail-view-model[relative]`
  with `oar2.jpg`. Thumbnails are `<img>`, lazy-loaded (no `src` until near the viewport). The
  duration label sits bottom-right. A logged-out browser in Denmark gets an in-page consent box
  (`ytd-consent-bump-v2-lightbox`) a few seconds after load.

## Constraints

- Unknown, strict rate limits and unknown price: never fire one request per thumbnail blindly.
- `not_detected` is not "not AI". The UI must never claim a thumbnail is human-made.
- OpenAI's usage rules: no querying to reverse-engineer/evade the watermark, no inferring prompt,
  account or creator from a result. The extension only shows "this image carries the mark".
- The API key is the user's secret: typed by the user, stored only in the browser, readable only
  by the extension's own pages/worker, sent only to `https://api.openai.com`.
- YouTube's DOM changes often and is a single-page app that reuses nodes.

## Approaches considered

**A. Call OpenAI's Content Provenance API from the extension with the user's own key (chosen).**
Fully automatic, gives the same authoritative answer the user got by hand, no server to run.
Costs: needs a key, limited by OpenAI's rate limits, OpenAI-only, key lives in browser storage.

**B. Local AI-image classifier in the browser (ONNX/WebGPU).** Works for every generator and needs
no key, but it is a guess, not a watermark read: photorealistic thumbnails from current models and
heavily edited composites are exactly where such classifiers are weakest, and false accusations
are the worst failure for this tool. Rejected for v1; could be added later as a clearly separate
"looks like AI" signal.

**C. Own backend proxy with a shared cache (e.g. a Worker).** Right design if this is published:
key stays server-side, one check per video for all users. Needs hosting, abuse protection and
pays for everyone's checks. Overkill for a personal tool. A keeps the API call behind one
function so moving to C later is a small change.

**D. Manual hand-off to openai.com/verify or synthid.com.** No key, covers Google too, but it is
the manual process the user wants to get away from. Rejected.

## Design

```
extension/
  manifest.json     MV3; permissions: storage; host_permissions: api.openai.com, i.ytimg.com;
                    content script on https://www.youtube.com/*
  lib.js            pure helpers, loaded as classic script in content + worker + popup, require()-able
  background.js     classic service worker (importScripts lib.js at top level): cache, pacing, API call
  content.js        finds thumbnails, tracks visibility, per-tab queue, draws badges
  content.css
  popup.html/js/css the only settings surface
  icons/
test/
  lib.test.js       node --test
  mock-api.mjs      local stand-in for the OpenAI endpoint (CORS + preflight, scriptable failures);
                    verdict derived from a hash of the uploaded bytes
  e2e.mjs           Playwright bundled Chromium + unpacked extension against real youtube.com
  real-check.mjs    user-run: one video id, every thumbnail size, against the real API
```

**Finding thumbnails (content.js).** Select `img` elements whose `src` matches
`https://i.ytimg.com/vi(_webp)?/<11-char id>/…` instead of YouTube's component selectors, so it
survives layout changes and covers home, search, sidebar, channel pages and Shorts shelves. A
`MutationObserver` (childList + `src` attribute) re-evaluates recycled and lazy-loaded nodes.
Images rendered narrower than 120px are ignored. Shorts are skipped entirely (user decision,
2026-11-30): any image inside a `/shorts/` link or a Shorts shelf, or served as `oar*.jpg`.

**Badges.** The badge is appended to the nearest positioned ancestor that frames the `img` (falling
back to making the img's own wrapper `position: relative`, only when both are in normal flow and the
wrapper is image-sized; otherwise no badge), bottom-left, `pointer-events: none`. Bottom-left because
YouTube puts "New" top-left, hover buttons top-right and the duration bottom-right. Each badge
carries the video id; on every mutation batch any badge whose img is gone or now shows another id
is removed. Not covered and stated as such: thumbnails drawn as CSS backgrounds (player end
screen), and YouTube's hover preview, which covers the badge while it plays.

**What gets checked.** Only thumbnails on screen (IntersectionObserver, 500 ms dwell) and only
while the tab is visible (`document.visibilityState`). One request at a time per tab; anything
scrolled away before its turn leaves the queue. Cached results come from one batched `lookup`
message and are badged immediately.

**Which image is sent (background.js).** By video id: `maxresdefault.jpg`, `hq720.jpg`,
`sddefault.jpg`, `hqdefault.jpg` from `i.ytimg.com/vi/<id>/`, first HTTP 200 wins. The worker
builds these URLs itself from a validated id; it never fetches a URL supplied by the page. The
file part is always named `thumbnail.jpg`; the video id is never sent to OpenAI. Known gap: for
Shorts and A/B-tested thumbnails the image checked can differ from the image shown.

**Pacing (background.js), global across tabs. The worker never waits.**
- At most one API call in flight. The next call may start 2.5 s after the previous one finished
  (constant). A `check` that arrives too early gets `{status:"paused", reason, retryAt}` at once;
  the content script reschedules itself from `retryAt`.
- Daily cap (default 100, user-set) as the guard against unknown pricing. The call is counted
  before the fetch. Resets at local midnight (same day key as the counter).
- 429: paused until `Retry-After`, or exponential back-off 30 s → 15 min when absent; reset on success.
- 401/403 → paused "key rejected"; 404 → paused "organisation has no access"; a 200 the extension
  cannot read → paused "unexpected response". These have no end time: saving a key or switching
  scanning off and on clears them. A verdict about a key the user has since replaced is ignored.
- 400 or no thumbnail found: cached as "nothing found" for 1 day so it is not re-sent every page view.
- 5xx / network / timeout: soft failure, the content script retries that id at most twice per page view.
- API and image fetches abort after 25 s (Chrome kills a worker whose fetch takes 30 s).
- Pause state, counters and the last-call time live in memory, are written through to
  `chrome.storage.local`, and are only updated on the single serialized call path. Expiry of a
  pause is computed when state is read, never by a worker timer.
- Content script: a rejected `sendMessage` (worker killed, extension reloaded) is a retryable
  failure. While paused with no `retryAt` (no key, switched off) it re-asks every 5 s, only when it
  has visible unchecked thumbnails and the tab is visible. No push from the worker to tabs.

**Cache.** `chrome.storage.local`, key `v:<id>` → `{d: 0|1, m: model|null, t: ms, x?: 1}`. TTL 60
days detected, 14 days not detected, 1 day for `x` (unusable file). TTL is checked on read;
expired entries are pruned on `runtime.onStartup`.

**Key handling.** `chrome.storage.local.setAccessLevel({accessLevel: "TRUSTED_CONTEXTS"})` at the
top of the worker on every start, so the content script cannot read storage; it only talks to the
worker by message. The popup shows the key masked. The API base is not a visible setting. The
worker accepts only `https://api.openai.com` or `http://localhost|127.0.0.1:<port>` (the e2e test
writes it to storage directly), and when the base is not OpenAI it sends a fixed dummy bearer
token instead of the stored key.

**Messages.** `lookup {ids}` → cached results. `check {id}` →
`{status:"ok", detected, model}` | `{status:"paused", reason, retryAt?}` | `{status:"error"}`.
`state` / `saveSettings` / `saveKey` / `clearCache` for the popup.

**UI.**
- Badge `AI · OpenAI` (no tooltip: the badge ignores the pointer so the thumbnail stays clickable).
  Nothing is drawn for not detected, pending or failed.
- Popup: on/off, status line (scanning / needs key / rate-limited until hh:mm / key rejected /
  no access / daily cap reached), today's counts (checked of cap, flagged), key field, daily cap,
  clear cache. Fixed footnote: only OpenAI images are detected; no badge does not mean not AI.
- UI language: English.

## Non-goals (v1)

Detecting Gemini/Midjourney/etc., judging video content, hiding or blocking videos, shared or
crowdsourced results, Firefox/Safari, Chrome Web Store publishing, a manual "check this one"
mode, a user-set request interval, checking the exact A/B variant shown.

## Steps

0. Not mine to run: the first thing the user does with their key is `node test/real-check.mjs <id>`
   on a known OpenAI-made thumbnail. It answers the go/no-go unknowns: does the organisation have
   access, what does a check cost (billing page), and which thumbnail sizes keep the watermark.
   The build does not wait for it; defaults are conservative until it is known.
1. `lib.js` + `test/lib.test.js`: id parsing, candidate URLs, response interpretation, HTTP status
   classification, back-off, cache TTL, day key, settings/base validation.
2. `background.js`.
3. `content.js` + `content.css`.
4. Popup.
5. Icons, manifest, short README (install, what it does and does not detect).
6. `mock-api.mjs`, `e2e.mjs`, `real-check.mjs`; run e2e against real YouTube, look at screenshots, fix.
7. Fresh-context review of the code against this plan.

## Risks

- The organisation behind the user's key may not have access to the endpoint (404), or limits may
  be too tight for automatic scanning. Mitigation: clear status in the popup; step 0.
- SynthID may not survive in `sddefault`/`hqdefault`. Accepted; no badge is the safe failure.
- Price unknown. Mitigation: daily cap, visible-only scanning, cache, step 0.
- YouTube DOM changes break badge placement. Mitigation: src-based discovery; e2e test.
- YouTube may show a bot check to the automated test browser. If so that is reported as a
  blocker for the e2e, not worked around.

## Definition of done

1. `node --test test/` passes.
2. `node test/e2e.mjs` passes against real youtube.com (search results page, then a watch page
   reached by clicking) with the mock API. Assertions are relations, not fixed videos:
   a. with no key saved, zero requests reach the mock;
   b. every visible large thumbnail the mock judged "detected" has exactly one visible badge with
      that id, and no thumbnail judged "not detected" has one;
   c. the mock got at most one request per image, and consecutive requests are ≥ 2.4 s apart;
   d. after a mocked 429 with `Retry-After: 6`, no request arrives for ≥ 5.5 s, then scanning resumes;
   e. with the daily cap set to 3 and an empty cache, exactly 3 requests arrive;
   f. after navigating inside YouTube, every badge's id equals the id of the img it sits on;
   g. no badge's box overlaps the duration label's box;
   h. no request carries the stored key (the dummy token is sent to the mock).
3. Screenshots of a results page and of the popup have been looked at: badge legible, popup readable.
4. Explicitly not verified by me: a call to the real OpenAI API (needs the user's key).

## Critique round 1: what changed

Accepted: one call in flight globally and interval measured from completion; worker never holds a
reply; 25 s fetch aborts; count before fetch; visible-tab-only scanning; `hq720` candidate; orphan
badge cleanup by id; API base locked to OpenAI/localhost with a dummy token off-OpenAI and removed
from the popup; daily-cap and overlap tests; 401/404 classification unit-tested; 400 cached for a
day; cut manual mode, the interval setting, the daily prune job and the push to tabs (and with it
the youtube.com host permission); lower default cap (500 → 100).

Changed rather than adopted: "step 0 before building" needs the user's key, so it became a
user-run script delivered with the build instead of a gate.

## Status (2026-11-30)

Built and verified: 21 unit tests pass; `node test/e2e.mjs` passes 36/36 against real youtube.com
(search results, a channel grid including an in-place re-sort, a watch page sidebar, back
navigation) with the mock API; screenshots of grid, watch page and popup looked at.

A fresh-context code review found three blocking issues, all fixed and covered: the badge host
fallback could restyle an element YouTube had positioned; an unreadable 200 was counted and
retried three times per video; a late verdict for a replaced key could lock the new key.

Not verified: any call to the real OpenAI API. `test/real-check.mjs` is the user's first step.

## Revision 3 (2026-11-30, after the user hit a real 429)

The user installed the extension with their own key and got "OpenAI's rate limit was hit" in
normal browsing. So the endpoint is reachable for their organisation, and the fixed 2.5 s pace is
faster than the limit allows. Changes:

- Shorts are skipped (user decision).
- Pace is learned instead of fixed: a 429 doubles the gap between checks (max 2 min), ten served
  checks in a row shorten it by 20% (min 2.5 s). The escalating pause after a 429 is unchanged.
- If responses carry `x-ratelimit-remaining-requests` / `-reset-requests` (not confirmed for this
  endpoint; read when present), the next slot is derived from them: nothing left → wait for the
  reset; a window of at most 5 minutes → spread what is left over it; a longer window is not
  spread, so a daily quota is available while the user browses.
- The worker tells the page when the next check may start (`nextAt`).
- A 429 whose body says `insufficient_quota` (no credit) is a standing pause with its own
  message, not a rate-limit wait. The popup quotes OpenAI's own error text.
- Tried and removed: checking the thumbnail under the pointer first. Hovering starts YouTube's
  preview, which covers thumbnail and badge (user feedback).
- Review fix: only the first 429 of an episode doubles the gap; a new day halves the learned gap.
- Popup: says after how many checks the limit was hit, the pace it has settled on, and what
  OpenAI reports as left, when known.

Still unknown, to be read off the popup after real use: the actual limit (per minute or per day),
and whether the endpoint sends the rate-limit headers.

Candidates not built: a shared result database across users (needs a server and a decision on
who may write to it), skipping videos uploaded before OpenAI began watermarking (May 2026; the
upload date is only on the page as localized text), a manual-only mode.

## Product principle (user decision, 2026-11-30)

A badge means certainty. It is shown only when a watermark check by the provider itself came back
positive (today: OpenAI's Content Provenance API). Anything that only estimates ("probably AI":
a classifier, a vision model asked to judge, Google's AI Content Detection API as documented)
must never produce a badge, because a "probably" can simply be dismissed. Such signals may at most
decide which thumbnails get a real check first.

## Revision 4: a cheap sorter in front of the real check (user decision, 2026-11-30)

**Goal.** OpenAI allows the user only a handful of checks (they reported "15"; unit unknown). Use
them on the thumbnails most likely to carry the watermark first. A cheap vision model looks at a
screenful of thumbnails and scores how AI-made each looks; the queue for the real check is
ordered by that score. The score never produces a badge (see "Product principle").

**Decisions made by the user.** Sorter model: the cheapest, `gemini-3.5-flash-lite` ($0.30 / $2.50
per 1M tokens in/out, free tier exists, stable, no shutdown date; Google's own pick for
"high-volume classification"). Badge = certainty only. Shorts stay skipped.

**Facts (Google's docs, read 2026-11-30; not verified against the live API, no key available).**
- Recommended API: `POST https://generativelanguage.googleapis.com/v1beta/interactions`, header
  `x-goog-api-key`, docs' samples also send `Api-Revision: 2026-05-20`.
- Body: `{ model, input: [ {type:"text", text}, {type:"image", data:<base64>, mime_type:"image/jpeg",
  resolution:"high"} … ], response_format: {type:"text", mime_type:"application/json", schema},
  generation_config: {thinking_level:"minimal"} }`.
- Response: `steps[]`, the one with `type:"model_output"` has `content[] {type:"text", text}`;
  `usage.total_input_tokens` etc.
- Errors: `{error:{code,message}}`; 429 with `rate_limit_exceeded` / `quota_exceeded` /
  `too_many_requests`; 401 `authentication`; 403 `permission_denied`. No retry delay documented.
- An image costs 280 / 560 / 1120 tokens at resolution low / medium / high on Gemini 3 models.
  At high that is about $0.34 per 1,000 thumbnails (own arithmetic). Inline data: 20 MB per request.
- Free-tier request limits for this model are not published. Free-tier content may be used to
  improve Google's products.
- Open risk: the docs say new AI Studio keys are "auth keys" and that unrestricted standard keys
  are rejected. Whether a user's key works from an extension is unknown until tried.

**Approaches considered.**
- A. Score in the extension with the user's own Gemini key (chosen). Works today, same key
  pattern as OpenAI, no server.
- B. Google's AI Content Detection API as the sorter. Purpose-built, but private preview; apply
  and swap in later. The sorter is one function so this is a small change.
- C. A local classifier in the browser. No key and no cost, but a large download and the
  weakest judge; rejected earlier for the same reasons.
- D. No sorter, only the learned pace. Zero complexity, but spends the scarce checks top to
  bottom regardless of content.

**Design.**
- New optional setting: a Gemini API key, typed by the user in the popup, stored like the OpenAI
  key (`chrome.storage.local`, worker-only), sent only to `generativelanguage.googleapis.com`.
  Sorting is on exactly when a Gemini key is saved. A `sorterBase` in storage may point at
  localhost for the automated test; then a dummy token is sent instead of the key.
- Content script: when at least two unchecked thumbnails are on screen (dwell passed, tab
  visible) and have no score, it sends up to 12 ids in one `rank` message. One rank request in
  flight per tab. The pump waits at most 2.5 s for a rank reply that is in flight, then goes on.
  `nextCandidate` picks the highest score; unscored thumbnails count as 50; ties top to bottom.
  Low scores are still checked, last.
- Worker `rank`: cached scores (`g:<id>`, 14 days) are returned as they are; for the rest it
  downloads `sddefault.jpg` (fallback `hqdefault.jpg`) per id, sends one Interactions request with
  numbered images, thinking `minimal`, resolution `high`, a JSON schema `[{i, p}]`, and stores
  the scores. One sorter call in flight globally, 4 s between calls, at most 300 calls a day.
- Failure never touches the real checks: any error pauses only the sorter (429: growing back-off;
  quota: 1 hour; 401/403: until the key changes) and the queue falls back to top to bottom. The
  popup shows Google's own error text.
- Measuring: every time OpenAI serves a verdict for a thumbnail that has a score, counters are
  updated: checked, flagged by Gemini (score ≥ 50), confirmed by OpenAI, and both. The popup
  shows them so the user can see whether the sorter earns its place.
- Not sent to Google: video ids, the user's identity beyond the API key. Sent: the thumbnail
  images (public).

**Steps.** lib helpers + unit tests (request body, score parsing, priority, counters, error
classification) → worker `rank` + sorter gate → content script → popup (key field, counters) →
manifest host permission → mock endpoint + `test/e2e-sorter.mjs` → `test/real-sorter-check.mjs`
(user-run, real key) → full `e2e.mjs` again → fresh-context review.

**Definition of done.**
1. `node --test test/` passes, including a test that the request body matches the documented
   field names.
2. `node test/e2e-sorter.mjs` passes on real youtube.com with mock OpenAI and mock Gemini:
   a. one Gemini request per batch of ≤ 12 images, carrying the dummy token and never the stored key;
   b. for the thumbnails in the first batch, every thumbnail the mock scored high is sent to the
      OpenAI mock before any it scored low;
   c. a thumbnail scored high but not confirmed by OpenAI gets no badge;
   d. the popup's counters match what the mocks saw;
   e. a 401 from the Gemini mock pauses only the sorter: OpenAI checks continue, popup says why;
   f. with the Gemini key removed, no further Gemini requests are made.
3. `node test/e2e.mjs` still passes unchanged (no sorter key saved there).
4. Not verified by me: the real Gemini API. `test/real-sorter-check.mjs` is the user's check.

### Revision 4, critique round: what changed before it was written

Accepted: a thumbnail goes to the sorter at most once per page view and "asked, got nothing" is
remembered for a day; nothing goes to the sorter unless real checks will follow; ranking is asked
for from inside the pump after thumbnails stop arriving (700 ms), and the pump waits at most 10 s
and only when nothing scored is on screen; the two keys have separate storage, separate "may
leave" functions, separate pauses, and the popup refuses a key in the wrong field; the mocks use
different stand-in tokens and reject each other's; `hqdefault` first; resolution "medium"; a
fixed scale in the prompt; base64 in slices; calls counted before the request; sorter state under
its own storage key. The measuring was replaced: no "flagged by Gemini" count (it read like a
finding and was biased by the ordering); instead every fifth check on a page is a control picked
top to bottom, and the popup compares hits in Gemini's order with hits top to bottom.

Not adopted: min/max/maxItems in the JSON schema. Whether Google's API accepts those keywords is
unknown and a rejected schema would break every request; the parser enforces the ranges instead.

Changed while building: the page learns whether sorting is in use from every lookup and check
reply, so the first check after switching on, or after saving a key, is made unsorted and is not
counted in the comparison.

### Revision 4, status (2026-11-30)

Built. 38 unit tests pass; `test/e2e-sorter.mjs` passes 24/24 and `test/e2e.mjs` still passes, both
on real youtube.com with local stand-ins for OpenAI and Gemini.

A fresh-context review found six issues, all fixed: Gemini could be asked while OpenAI's
allowance was used up for hours; after an error the same thumbnails could be sent again; unsorted
picks were counted as "in Gemini's order"; the OpenAI field now only accepts keys starting with
`sk-`; three test assertions were too weak; the user-run script referred to a removed constant.

Not verified: any call to the real Gemini API, including whether a key created in AI Studio is
accepted from an extension. `test/real-sorter-check.mjs` is the user's first step.

## Revision 5: two badges, "Verified AI" and "Likely AI" (user decision, 2026-11-30)

**This replaces the earlier "Product principle".** The user now wants a second, weaker badge:
"Likely AI" when Gemini's score is high, and "Verified AI" when OpenAI's watermark check
confirms. The earlier concern stands and is the reason the two must never look alike: "Likely AI"
is a model's judgement of how the image looks and will sometimes sit on a real photo; only
"Verified AI" is a finding.

**Rules.**
- Verified AI: OpenAI's check came back positive. Unchanged, and always wins over Likely.
- Likely AI: no positive check, and a Gemini score of at least 85 (the prompt's scale calls
  80-100 "clearly generated"; 85 leaves a margin). One constant, `LIKELY_AT`.
- A negative OpenAI check does NOT remove "Likely AI": OpenAI only recognises its own images, so
  a thumbnail made with another generator would rightly stay "likely".
- The two badges differ at a glance: Verified is a solid yellow pill, Likely a dark pill with a
  thin outline and regular weight. Narrow thumbnails get "AI ✓" and "AI ?".
- Wording everywhere (popup, README, aria-labels) says what each one is and that Likely can be wrong.

**Consequence: scoring no longer depends on the checks.** Until now Gemini was only asked while
OpenAI checks were going to follow. With about 15 checks available the label would then almost
never appear. So:
- Gemini is asked whenever scanning is switched on and a Gemini key is saved, whether or not an
  OpenAI key exists or its allowance is used up. A Gemini key alone is now a working setup
  ("Likely AI" only).
- Asking for scores moves out of the check pump into its own small loop in the content script:
  thumbnails on screen (dwell passed, tab visible) that have no score and are not verified are
  collected until none has arrived for 700 ms, then sent, up to 12 per request, once per page
  view each. That includes thumbnails OpenAI has already checked and not confirmed.
- The pump keeps only its short wait for an order (at most 10 s, only when nothing scored is on
  screen) and the sorted/control bookkeeping.
- Limits are unchanged: one request in flight, 4 s between requests, 300 a day, back-off on
  errors, "asked, got nothing" remembered for a day, nothing at all while scanning is off.
- `lookup` also returns cached scores, so "Likely AI" shows at once on a page seen before.
- The worker tells the page two things with every reply: whether new scores may be asked for,
  and whether "Likely AI" may be shown (a Gemini key is saved and scanning is on). Removing the
  key removes the Likely badges.

**Approaches considered.** (A) as above. (B) Show "Likely AI" only from scores that happen to
exist for the check queue: no new traffic to Google, but the badge would be rare and arbitrary.
(C) Run Gemini on everything including Shorts and tiny thumbnails: rejected, quota. A is chosen
because B does not deliver what was asked.

**Definition of done.**
1. Unit tests for `isLikely` and the changed reply shapes pass.
2. `test/e2e-sorter.mjs` on real youtube.com with both stand-ins:
   a. Gemini key only (no OpenAI key): Gemini requests are made, no OpenAI requests, thumbnails
      scored ≥ 85 show "Likely AI", others nothing;
   b. with both keys: a confirmed thumbnail shows "Verified AI" whatever its score; a high-scored
      unconfirmed one shows "Likely AI"; a low-scored unconfirmed one shows nothing;
   c. the two badges have different classes and text, and neither overlaps YouTube's labels;
   d. scanning off: no requests to either stand-in and no new badges;
   e. Gemini key removed: Likely badges go away, Verified badges stay;
   f. the ordering, control-pick, once-only and key-separation checks from Revision 4 still pass.
3. `test/e2e.mjs` (no Gemini key) still passes: only Verified badges exist there.
4. Not verified: the real Gemini API.
