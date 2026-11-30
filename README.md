# Honest Thumbnails

**AI badges for YouTube thumbnails.** A Chrome extension that tells you which thumbnails were
made with AI, and is clear about how sure it is.

![Two thumbnails, one with a "Verified AI" badge and one with a "Likely AI" badge](docs/images/badges.png)

| Badge | What it means | Where it comes from |
|---|---|---|
| **✓ Verified AI** | The image carries OpenAI's invisible watermark. This is a finding, not a guess. | OpenAI's own watermark check |
| **Likely AI** | The image looks AI-made to a vision model. This is a judgement and it can be wrong. | Google Gemini |
| *(no badge)* | Nothing was found. That does **not** mean the thumbnail is not AI. | |

## Why two badges

OpenAI embeds an invisible watermark (SynthID) in every image its models produce. YouTube strips
all metadata from thumbnails, but that watermark is in the pixels and survives. OpenAI offers an
API that reads it, the same check as [openai.com/verify](https://openai.com/verify). When it says
yes, the answer is certain: that is **Verified AI**.

The check only recognises OpenAI's own images, and OpenAI allows few checks. So an optional
second step asks Gemini how AI-made each thumbnail *looks*. A high score becomes **Likely AI**,
and decides which thumbnails get the scarce real check first. Gemini's answer is an opinion: it
will sometimes mark a real photo and miss a generated one. The two badges look different on
purpose, so one is never mistaken for the other.

## What it cannot do

- **Verify images from other generators.** Google has no public API for its watermark, so a
  thumbnail made with Gemini or Midjourney can at most be *Likely AI*.
- **Prove a thumbnail is real.** No badge means nothing was found, not that nothing is there.
- **Check Shorts.** They are skipped: their thumbnail is almost always a frame of the video.
- **Check the exact A/B-test variant shown.** The video's default thumbnail is what gets checked.

## Install

The extension is not on the Chrome Web Store yet. Until it is, load it from source:

1. [Download the latest release](https://github.com/Engm4nn/Honest-Thumbnails/releases/latest)
   and unzip it, or clone this repository.
2. Open `chrome://extensions` and switch on **Developer mode** (top right).
3. Click **Load unpacked** and choose the `extension` folder.
4. Pin **Honest Thumbnails** from the puzzle-piece menu so its icon stays visible.

There is no build step. The folder you load is the code you can read.

## Set up

You bring your own API keys. They are stored only in your browser and each is sent only to its
own service. You can use either key alone or both together.

### OpenAI key, for "Verified AI"

1. Create an API key at [platform.openai.com/api-keys](https://platform.openai.com/api-keys).
   This is a developer key, separate from a ChatGPT subscription, and the account needs credit.
2. Click the extension's icon, paste the key under **OpenAI API key**, and press **Save**.
3. Optional but worth doing once: confirm that your account can use the check, on a thumbnail
   you know was made with OpenAI. This makes up to four real checks, one per thumbnail size.

   ```bash
   OPENAI_API_KEY=sk-... node test/real-check.mjs <video id or YouTube URL>
   ```

### Gemini key, for "Likely AI" (optional)

1. Create an API key in [Google AI Studio](https://aistudio.google.com/apikey).
2. Paste it under **Gemini API key** in the popup and press **Save**.
3. Optional: see what scores it gives thumbnails you know. This makes one real request.

   ```bash
   GEMINI_API_KEY=... node test/real-score-check.mjs <video id or YouTube URL> [more…]
   ```

The popup has a setting **Show "Likely AI" from score** (90 by default). Raise it if real photos
get the badge; lower it if obvious AI images do not.

<img src="docs/images/popup.png" alt="The popup with both keys saved" width="320">

*The popup with both keys saved. The numbers are from a test run.*

## What it costs

Prices below were read from the providers' own pages on 30 November 2026. Check them before you
rely on them.

**OpenAI's watermark check.** OpenAI publishes neither a price nor its rate limits for this API.
The extension therefore has a daily limit (100 checks by default) that you set yourself. Look at
your OpenAI usage page after the first day.

**Gemini.** The extension uses `gemini-3.5-flash-lite`, the cheapest current model that accepts
images ($0.30 per million input tokens, $2.50 per million output tokens). One thumbnail costs
about 590 input tokens and 10 output tokens.

| Use | Thumbnails scored | Estimated cost |
|---|---|---|
| Per thumbnail | 1 | about $0.0002 |
| Light browsing, per day | 300 | about $0.06 |
| Heavy browsing, per day | 1,500 | about $0.30 |
| The built-in ceiling, per day | 3,600 (300 requests of 12) | about $0.72 |

These are estimates from the published token prices. Google also has a free tier for this model;
its limits are not published, and content sent on the free tier may be used to improve Google's
products. Each video is scored once and remembered for 14 days, so regular browsing costs less
over time than these figures suggest.

Why this model, and what was considered instead, is in [docs/GEMINI.md](docs/GEMINI.md).

## Privacy

- **Your keys** stay in this browser's extension storage. The page you are on cannot read them.
  The OpenAI key is sent only to `api.openai.com`, the Gemini key only to
  `generativelanguage.googleapis.com`.
- **What OpenAI receives:** the thumbnail image of videos being checked. No video id.
- **What Google receives, if you add a Gemini key:** a small copy of nearly every thumbnail you
  look at: anything that stays on screen for a moment (half a second when a full screen is
  waiting, otherwise about two seconds). No video id is sent, but Google runs YouTube and the
  images are public.
- **What the author receives:** nothing. There is no server, no analytics and no account.

Full details are in [PRIVACY.md](PRIVACY.md).

## Limits built in

- Only thumbnails on screen in the tab you are looking at are sent anywhere. Scroll past quickly
  and nothing is sent.
- One check at a time. The pace adjusts itself: when OpenAI answers "too many requests" the
  extension waits as long as it is told to and then goes slower; after ten checks without trouble
  it tries a little faster again.
- A daily limit on checks that you set, and a fixed ceiling of 300 Gemini requests a day.
- Every result is remembered (60 days when verified, 14 days otherwise), so a video with a
  result is not sent again in that time. An image a service could not use is tried again after
  a day.
- Switch the extension off in the popup and nothing is sent to anyone.

When checks are scarce, thumbnails with a high Gemini score are checked first. Every fifth check
ignores the score and goes top to bottom, and the popup shows how often the watermark was found
each way, so you can see for yourself whether the ordering helps.

## Questions

**A thumbnail I know is AI has no badge.** It may come from a generator other than OpenAI's, the
watermark may not have survived in the sizes YouTube keeps, or it has not been checked yet.
Without a Gemini key only OpenAI-made images can be recognised at all.

**A real photo says "Likely AI".** That is Gemini being wrong, which is why the badge says
*likely*. Raise the score setting in the popup.

**The popup says the rate limit was hit.** OpenAI's allowance for this API is small. The
extension slows down by itself and shows OpenAI's own message. Organisations with a public-interest
use can apply for a higher limit at
[openai.com/form/content-provenance-api](https://openai.com/form/content-provenance-api/).

**Can it verify Gemini-made images too?** Not until Google opens its watermark detector.
[synthid.com](https://synthid.com) is a web page for people; its terms forbid automating it, and
this project does not.

## Open problems: help wanted

Three things would make this extension much better, and none has an obvious answer. Ideas,
pointers and corrections are welcome in the issues:

- **[OpenAI allows very few watermark checks.](https://github.com/Engm4nn/Honest-Thumbnails/issues/1)**
  How can each one count for more, without getting around the limit?
- **["Likely AI" costs a little money and needs a second key.](https://github.com/Engm4nn/Honest-Thumbnails/issues/2)**
  Can a score be produced for free, ideally inside the browser?
- **[Google's watermark detector is closed to programs.](https://github.com/Engm4nn/Honest-Thumbnails/issues/3)**
  Is there a way to use it that Google allows?

## Development

```bash
npm install
npx playwright install chromium

npm test             # unit tests for the shared logic
npm run e2e          # the extension on real youtube.com, with a local stand-in for OpenAI
npm run e2e:scoring   # the same, with stand-ins for both OpenAI and Gemini
npm run package      # zip the extension folder for a release
```

The browser tests drive a real Chromium with the extension loaded against the live YouTube site,
but never call OpenAI or Google: a local server plays both. That stand-in flags images at random,
so badges in `test/screenshots/` are test data and say nothing about those videos.

How the pieces fit together is described in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), and the
reasoning behind the main choices in [docs/DECISIONS.md](docs/DECISIONS.md). Contributions are
welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).

## How this was built

Openly: the code in this repository was written by an AI coding assistant (Claude, by Anthropic)
working under the direction of the project's author, who set the goals, made the product
decisions and tested it in real use. Plans were criticised and code was reviewed by separate AI
reviewers before being accepted, and the behaviour is pinned down by the automated tests above.
The planning log from that process is kept, unedited, in
[docs/development-log.md](docs/development-log.md).

If you find a mistake, please [open an issue](https://github.com/Engm4nn/Honest-Thumbnails/issues).

## License

[MIT](LICENSE). Not affiliated with YouTube, Google or OpenAI.
