# Contributing

Thanks for wanting to help. This is a small project with a few firm rules; the rest is flexible.

## Getting set up

```bash
git clone https://github.com/Engm4nn/Honest-Thumbnails.git
cd Honest-Thumbnails
npm install
npx playwright install chromium   # only needed for the browser tests
```

Load the `extension` folder in `chrome://extensions` (Developer mode → Load unpacked). There is no
build step: edit a file, press the reload arrow on the extension's card, reload the YouTube tab.

## Before you open a pull request

```bash
npm run check        # scripts parse, manifest is consistent
npm test             # unit tests
npm run e2e          # real youtube.com with a local stand-in for OpenAI   (about 9 minutes)
npm run e2e:scoring  # the same with a stand-in for Gemini as well         (about 6 minutes)
```

The browser tests open the live YouTube site, so they need a network connection and occasionally
fail because YouTube changed something. If one fails on a line unrelated to your change, say so in
the pull request rather than chasing it.

Nothing in the test suite calls OpenAI or Google. Please keep it that way.

## The rules that do not bend

1. **"Verified AI" comes only from a provider's own watermark check.** Nothing that estimates
   may ever produce it, and the two badges must stay visibly different.
2. **A key goes to exactly one host.** `checkKeyFor` and `scoringKeyFor` in `extension/lib.js` are
   the only places that decide where a key may be sent. Do not add another.
3. **Nothing is sent that the user is not looking at**, and nothing at all while the extension is
   switched off.
4. **No working around a provider's limits or terms**: no automating websites that forbid it, no
   rotating keys or accounts.
5. **No build step, no dependencies in the extension.** The folder Chrome loads is the code people
   read. Development dependencies for testing are fine.

## How the code is organised

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) first; it is short.

- Anything with a rule in it (parsing, limits, what an answer means) belongs in `extension/lib.js`
  as a pure function, with a unit test in `test/lib.test.js`.
- `extension/background.js` does the talking to the outside world. It never waits and never keeps
  a queue, because Chrome may stop it at any time.
- `extension/content.js` owns the queues and the badges. It finds thumbnails by image address,
  not by YouTube's component names.

## Style

- Plain modern JavaScript, two-space indentation, single quotes, semicolons.
- Comments say *why*, or state a constraint the code cannot show. They do not narrate.
- Names say what a thing is in the vocabulary of the docs: a *check* is OpenAI's watermark check,
  a *score* is Gemini's judgement, a *verdict* is the result of a check.
- User-facing text is plain and specific. Never imply that a thumbnail is *not* AI.

## Ideas that would be welcome

- An answer to one of the three [open problems](README.md#open-problems-help-wanted): OpenAI's
  small rate limit, a free "Likely AI" score, and a legitimate way to use Google's detector.
- A shared result service, so each video is checked once for everyone and users need no key
  (see decision 3 in [docs/DECISIONS.md](docs/DECISIONS.md)).
- Support for another provider's watermark check, if one becomes publicly available.
- Translations of the popup.
- A Firefox build.

## AI-assisted contributions

This project was itself written with an AI assistant, and AI-assisted pull requests are welcome.
The bar is the same as for any other: you have run the tests, you understand the change, and you
can explain it.

## Reporting problems

Bugs and ideas: [open an issue](https://github.com/Engm4nn/Honest-Thumbnails/issues).
Security problems: see [SECURITY.md](SECURITY.md).
