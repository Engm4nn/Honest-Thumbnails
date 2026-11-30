# Why Gemini 3.5 Flash-Lite, and what it costs

The "Likely AI" badge and the order in which thumbnails are checked both come from a vision model
that looks at thumbnails and says how AI-made each one looks. This page explains why that model is
Google's `gemini-3.5-flash-lite`, what else was considered, and what to expect of it.

All prices and model facts were read from Google's own documentation on 30 November 2026.

## What the job is

For every screenful of thumbnails: look at up to twelve small images and return one number per
image, 0 to 100. That happens for nearly every thumbnail a user looks at, so the job is high
volume, low stakes per item, and has to come back within a couple of seconds. The answer never
decides "Verified AI"; it decides "Likely AI" and the order of the real checks.

## Why this model

| | Gemini 3.5 Flash-Lite | Gemini 4 Hydrogen | Gemini 3.1 Flash-Lite | Gemini 2.5 Flash-Lite |
|---|---|---|---|---|
| Input / output, per 1M tokens | $0.30 / $2.50 | $1.50 / $7.50 | $0.25 / $1.50 | $0.10 / $0.40 |
| Status | stable, no shutdown date | stable | shuts down 7 May 2027 | closed to new users |
| Lowest thinking level | minimal | low | minimal | off |
| Free tier | yes | yes | yes | yes |

- **It is the cheapest model a new user can rely on.** The two cheaper ones are either being shut
  down or are not open to new accounts.
- **It is the model Google itself points to for this kind of work.** Google's guidance for the
  Gemini 4 generation is to keep Flash-Lite "for high-volume classification, routing, and
  sub-second latency targets".
- **It can skip the thinking.** Thinking tokens are billed as output, at more than eight times
  the input price. Flash-Lite runs at thinking level "minimal"; Hydrogen cannot go below "low".
- **It accepts a JSON schema**, so the answer is a list of numbers rather than prose to parse.

Hydrogen is very likely the better judge. It was not chosen because it costs roughly five times as
much per image plus thinking tokens, and because nobody has measured how much better it is at
this particular task. The model name is one constant (`SCORING_MODEL` in `extension/lib.js`), so
trying another is a one-line change.

## What was considered instead of Gemini

- **Google's AI Content Detection API.** Purpose-built for exactly this, but in private preview:
  access is by application. It also returns an estimate rather than a watermark reading. If it
  opens up, it can replace the scoring request without touching the rest.
- **A classifier running in the browser.** No key and no cost, but a large download and a weaker
  judge than a current vision model.
- **Third-party "AI detector" APIs.** The ones looked at either read file metadata, which YouTube
  strips from thumbnails, or return the same kind of estimate at several hundred times the price.
- **Automating Google's SynthID Detector website.** That would give a real watermark answer for
  Google-made images, but the site's terms forbid programmatic use, so this project does not.

## How good is it?

Honestly: unknown for this exact task, and probably mediocre. Independent studies of vision
models asked to spot AI-generated images report accuracy below 80% on images with text in them,
and worse once images have been recompressed, which every YouTube thumbnail has been. A
low-cost model at minimal thinking will not beat that.

That is why:

- the badge says **Likely**, looks different from **Verified**, and its wording says it can be wrong;
- the cut-off is a setting (90 out of 100 by default), so it can be made stricter;
- every fifth watermark check ignores Gemini's order, and the popup shows how often the watermark
  was found in Gemini's order and how often top to bottom. If those two numbers are no different
  after a week of use, the ordering is not helping.

You can see the scores for thumbnails you know with:

```bash
GEMINI_API_KEY=... node test/real-score-check.mjs <video id or YouTube URL> [more…]
```

## What it costs

Each request carries a fixed instruction and up to twelve images at "medium" resolution.

| Part | Tokens | Price |
|---|---|---|
| One image at medium resolution | 560 | $0.000168 |
| Its share of the instruction and numbering | about 30 | $0.000009 |
| Its share of the answer | about 10 output tokens | $0.000025 |
| **One thumbnail** | | **about $0.0002** |

So 1,000 thumbnails cost about 20 cents. The extension sends at most 300 requests a day, which is
3,600 thumbnails and about 72 cents; someone who hit that ceiling every day would pay about $22 a
month. Ordinary use is far below that, and each video is only scored once in 14 days.

Resolution is the main lever. "Low" (280 tokens) would halve the cost and "high" (1,120 tokens)
would double it. "Medium" was chosen because the images sent are small (480 pixels wide) and
would gain little from more.

Google also offers a free tier for this model. Its request limits are not published, and content
sent on the free tier may be used to improve Google's products.
