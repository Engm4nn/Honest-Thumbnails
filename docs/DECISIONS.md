# Design decisions

The choices that shaped Honest Thumbnails, with what was rejected and why. The unedited planning
log these were distilled from is in [development-log.md](development-log.md).

## 1. Read the watermark, do not guess

**Decision.** "Verified AI" comes only from the provider's own watermark check.

YouTube re-encodes thumbnails and strips every kind of metadata (checked on real files: no EXIF,
XMP or C2PA Content Credentials survive). What does survive is SynthID, the watermark OpenAI
embeds in the pixels, and OpenAI documents an API that reads it. A positive answer from that API
is as close to proof as this problem allows, so it is the only thing allowed to say "verified".

*Rejected:* metadata readers (blind on YouTube), image classifiers as the main signal (an
estimate dressed up as a finding).

## 2. A second, weaker badge, visibly different

**Decision.** "Likely AI" exists, comes from a vision model's judgement, and must never look like
"Verified AI".

The first version had a single badge and the rule that a badge means certainty. In use that
turned out too narrow: the watermark check only knows OpenAI's images and only a handful of
checks are allowed. A second badge was added on the project owner's decision, with these
conditions: different shape and weight, the word "likely" in the name, wording that says it can
be wrong, a user-set cut-off, and a positive check always replacing it.

A negative check does not remove "Likely AI": OpenAI not recognising an image says nothing about
other generators.

## 3. The user's own keys, no server

**Decision.** The extension calls OpenAI and Google directly with keys the user provides.

*Alternative considered:* a small server holding one key and a shared database of results, so
users need no key and each video is checked once for everyone. It is the better product, and the
right next step if the project grows. It was not built first because it means hosting, paying for
everyone's checks, and one key's rate limit shared by all users.

Consequences accepted: setting up keys is a hurdle, and results are not shared between users.

## 4. Check little, check what is looked at

**Decision.** Only thumbnails on screen for half a second in the visible tab are sent anywhere,
one check at a time, with a daily limit and a cache.

OpenAI publishes neither price nor limits for the check. Every design choice around the queue
follows from treating each check as scarce: dwell time, one in flight, the learned pace, never
sending a video twice within the cache period, skipping Shorts.

## 5. Learn the pace instead of fixing it

**Decision.** The gap between checks doubles after a "too many requests" answer and creeps back
after ten good ones; rate-limit headers are used when present.

A fixed pace was either too fast (repeated 429s, which a provider may read as abuse) or
needlessly slow. Only the first 429 of an episode changes the pace: the retries that follow a long
pause say nothing about speed. An answer saying the account has no credit is recognised
separately, because waiting does not fix it.

## 6. Use the scores to order the scarce checks, and measure whether that helps

**Decision.** Thumbnails with a high Gemini score are checked first. Every fifth check ignores
the score, and the popup compares the two hit rates.

Without the control there would be no way to tell whether the ordering finds more watermarks or
merely feels clever. The comparison is deliberately worded as counts, not as a claim about any
thumbnail.

## 7. The cheapest model that can do the job

**Decision.** `gemini-3.5-flash-lite`, minimal thinking, medium resolution, twelve thumbnails per
request. See [GEMINI.md](GEMINI.md).

## 8. Keep the two keys strictly apart

**Decision.** Separate storage keys, separate "may this key leave" functions, separate pause
state, and the popup refuses a key pasted into the wrong field.

A second key doubled the ways a secret could go to the wrong company. Each key has one function
that decides where it may go, matched on the exact host, and the tests run with different dummy
tokens per service so a mix-up fails loudly.

## 9. No build step

**Decision.** Plain JavaScript files that Chrome loads as they are.

Anyone can read exactly what runs, and loading from source needs no tooling. The cost is no
modules in the content script and no TypeScript; the pure logic is concentrated in one file with
unit tests to make up for it.

## 10. Never automate what a provider has closed

**Decision.** Google's SynthID Detector website is not scripted, and no detection limit is worked
around with extra accounts or keys.

It would add verified results for Google-made images, and its terms forbid exactly that. The
project uses documented APIs with the user's own credentials and nothing else.

## 11. Test against the real site, never the real services

**Decision.** Browser tests drive live youtube.com with the extension loaded, while a local server
plays OpenAI and Google.

YouTube's markup is the part most likely to break the extension, so it is tested for real. The
paid services are the part that must not be called by a test run, so they are replaced, and the
"base address" setting that makes this possible can only ever point at the real host or at
localhost.
