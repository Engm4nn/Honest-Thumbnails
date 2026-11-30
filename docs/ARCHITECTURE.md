# Architecture

Honest Thumbnails is a Manifest V3 Chrome extension with no build step. Four pieces of code, one
shared library, and two outside services.

```
 youtube.com page                         extension                          outside
┌────────────────────┐   messages    ┌───────────────────┐
│ content.js         │ ───────────►  │ background.js     │ ──► i.ytimg.com   (thumbnail images)
│  finds thumbnails  │  lookup       │  (service worker) │ ──► api.openai.com          (check)
│  two small queues  │  check        │  keys, cache,     │ ──► generativelanguage.     (scores)
│  draws badges      │  score        │  pacing, requests │       googleapis.com
└────────────────────┘ ◄───────────  └───────────────────┘
        content.css      replies              ▲
                                              │ chrome.storage.local
                                     ┌───────────────────┐
                                     │ popup.html / .js  │  settings, keys, status
                                     └───────────────────┘
              lib.js: pure functions used by all three, and by the tests
```

## The files

| File | Runs in | Job |
|---|---|---|
| `extension/lib.js` | everywhere | Pure helpers with no browser APIs: parsing ids, reading API answers, pacing rules, the state of a day. Everything with a rule in it lives here so it can be unit-tested in Node. |
| `extension/background.js` | service worker | Owns the two API keys, the result cache and both gates. The only code that talks to OpenAI, Google and the image server. |
| `extension/content.js` | youtube.com pages | Finds thumbnails, keeps the two queues, draws badges. Has no access to storage or keys. |
| `extension/content.css` | youtube.com pages | The two badges. |
| `extension/popup.*` | the toolbar popup | Settings and status. Reads and writes storage directly; the worker picks changes up from storage events. |

## Two facts about a thumbnail

Everything turns on keeping two things apart.

- **Verdict** (`detected`): OpenAI's Content Provenance API found its watermark. Stored under
  `v:<video id>`. Drawn as **Verified AI**.
- **Score** (`score`, 0-100): how AI-made Gemini judged the image to look. Stored under
  `g:<video id>`. A score at or above the user's cut-off is drawn as **Likely AI**. Every score
  also orders the queue for the real check.

A verdict always wins over a score. A negative verdict does not remove "Likely AI", because
OpenAI only recognises its own images.

## Why the queues live in the page

Chrome stops a Manifest V3 service worker after about 30 seconds of inactivity and restarts it on
demand, losing everything in memory. So the worker keeps no queue and never waits:

- The **content script** decides what to ask for next and when.
- The **worker** answers every message at once: with a result, or with "not now, ask again at
  time T". State that must survive (today's counters, a pause, the learned pace) is written to
  storage the moment it changes.

A message that never gets an answer (the worker was stopped mid-request) is treated by the page as
one failed attempt, not as a reason to stall.

## Finding thumbnails

`content.js` does not use YouTube's component names, which change often. It looks at every `<img>`
whose address matches `https://i.ytimg.com/vi/<id>/…` and reads the video id from the address. A
`MutationObserver` triggers a pass (at most every 200 ms) that reconciles what is tracked with what
is on the page; this also handles YouTube reusing a node for another video during in-page
navigation. An `IntersectionObserver` records which tracked images are on screen and since when.

Shorts are skipped: anything inside a `/shorts/` link or a Shorts shelf, or served as `oar*.jpg`.

## The check queue (OpenAI)

One thumbnail at a time, only for thumbnails that have been on screen for half a second, only in
a visible tab.

1. `lookup` asks the worker what is already known for newly seen ids (verdicts and scores).
2. `checkNext` picks the next unchecked thumbnail: by score when scores exist, except every fifth
   pick, which goes top to bottom as a control.
3. The worker downloads the largest thumbnail that exists (`maxresdefault`, `hq720`, `sddefault`,
   `hqdefault`), uploads it, stores the verdict and replies with when the next check may start.

**Pacing** is learned, because OpenAI publishes no limits (`lib.js`, section "pace"):

- start at one check every 2.5 s, measured from when the previous one finished;
- a 429 pauses for `Retry-After` (or a growing back-off) and doubles the gap from then on;
- ten served checks in a row shorten the gap by 20%;
- if a response carries OpenAI's rate-limit headers, the next slot is derived from them instead:
  nothing left means wait for the reset; a short window is spread evenly.

Other outcomes have their own standing pauses, cleared when the user saves a key or switches
scanning off and on: key rejected, organisation without access, account without credit, and an
answer the extension cannot read.

## The score queue (Gemini)

Independent of the check queue: it runs with a Gemini key alone, and keeps running while OpenAI
refuses checks.

1. `requestScores` collects thumbnails on screen that have no score and are not verified. It waits
   until none has arrived for 1.5 s, so one request covers a screen rather than one per row.
2. Up to twelve go in one `score` message. The worker downloads a small copy of each
   (`hqdefault`), sends one request to Google's Interactions API with a JSON schema, and stores
   one entry per image: the score, or "asked, got nothing".
3. A thumbnail is sent once per page view whatever happens, and "asked, got nothing" is remembered
   for a day, so a failing image is not sent on every visit.

Limits: one request in flight, four seconds between requests, 300 requests a day, growing back-off
after errors. A rejected key stops scoring until the key changes and touches nothing else.

## Storage (`chrome.storage.local`)

| Key | Content |
|---|---|
| `settings` | `enabled`, `dailyCap`, `likelyAt`; and `checkBase` / `scoringBase`, which exist for the tests |
| `openaiKey`, `geminiKey` | the two keys |
| `checkRun` | today's check counters, the last check time, any pause, the learned gap, the last 429 |
| `scoringRun` | today's Gemini request count, any pause, and the sorted-versus-control comparison |
| `v:<id>` | verdict: `{ d: 0 or 1, m: model, t: time }`, plus `x: 1` for "image could not be used" |
| `g:<id>` | score: `{ p: number or null, t: time }` |

The worker sets the storage area to `TRUSTED_CONTEXTS`, so the content script, which runs inside
the web page's process, cannot read any of it.

## Where a key may go

Two small functions in `lib.js` decide this and nothing else does: `checkKeyFor` for the OpenAI key
and `scoringKeyFor` for the Gemini key. Each returns the real key only for its one exact host.
The two "base" settings can only be the real host or `http://localhost` / `127.0.0.1`, and for the
local case a fixed dummy token is sent instead of the key. That is how the browser tests run the
whole extension against a local stand-in without a real key ever being involved.

## Tests

- `test/lib.test.js`: unit tests for every rule in `lib.js` (`npm test`).
- `test/e2e.mjs`: the extension in a real Chromium on live youtube.com against a local stand-in
  for OpenAI: badges, pacing, the daily limit, every pause, navigation, Shorts.
- `test/e2e-scoring.mjs`: the same with a stand-in for Gemini as well: the two badges, the order
  of checks, once-only sending, key separation.
- `test/real-check.mjs`, `test/real-score-check.mjs`: small scripts a person runs with a real key.
  Nothing automated calls the real services.

The stand-in (`test/mock-api.mjs`) derives its answers from a hash of the uploaded bytes, so the
tests can predict what the extension should have concluded for each thumbnail without knowing in
advance which videos YouTube will show.
