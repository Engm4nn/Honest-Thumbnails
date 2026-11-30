# Chrome Web Store listing

Everything needed to submit Honest Thumbnails to the Chrome Web Store, ready to paste.

## Before submitting

1. Register as a Chrome Web Store developer (one-time fee, charged by Google) at
   <https://chrome.google.com/webstore/devconsole>.
2. Run `npm run package` and upload `dist/honest-thumbnails-<version>.zip`.
3. Add at least one real screenshot at 1280×800 (see "Images" below).
4. Paste the texts below. Review usually takes from a few days to a few weeks; extensions that
   request host permissions and handle API keys tend to get the longer review.

## Name

`Honest Thumbnails – AI badges for YouTube`

"for YouTube" is the form Google accepts for third-party tools; a name that starts with "YouTube"
risks rejection on trademark grounds.

## Short description (132 characters maximum)

`See which YouTube thumbnails are AI-made. "Verified AI" from OpenAI's own watermark, "Likely AI" from Gemini. Uses your own keys.`

## Category

Productivity (alternative: Tools).

## Detailed description

```
Honest Thumbnails puts a small badge on YouTube thumbnails that were made with AI, and is clear
about how sure it is.

✓ VERIFIED AI
The thumbnail carries OpenAI's invisible watermark. Every image made with OpenAI's models has one,
and it survives YouTube's processing. The extension asks OpenAI's own verification service, so
this badge is a finding, not a guess.

LIKELY AI (optional)
A vision model (Google Gemini) judges that the thumbnail looks AI-made. This is an opinion and it
can be wrong, which is why it has its own, clearly different badge. You choose how strict it is.

NO BADGE
Nothing was found. That does not mean the thumbnail is not AI.

HOW IT WORKS
• You add your own OpenAI API key, your own Gemini API key, or both. The extension has no server.
• Only thumbnails you actually look at are checked, one at a time, with a daily limit you set.
• Results are remembered, so a video with a result is not sent again for weeks.
• Shorts are skipped.

WHAT IT CANNOT DO
• It cannot verify images made with other generators: only OpenAI offers a public watermark check.
• It cannot prove that a thumbnail is real.

PRIVACY
• Your keys are stored only in your browser and each is sent only to its own service.
• Thumbnails are sent to OpenAI and, if you add a Gemini key, to Google. No video ids, no browsing
  history, nothing about you.
• No analytics, no accounts, nothing sent to the developer.

Open source (MIT): https://github.com/Engm4nn/Honest-Thumbnails
Not affiliated with YouTube, Google or OpenAI.
```

## Single purpose

`Labels YouTube video thumbnails that are AI-generated, using the user's own API keys.`

## Permission justifications

| Permission | Justification |
|---|---|
| `storage` | Stores the user's API keys, settings, daily counters and cached results locally so a video is not checked twice. |
| Host: `https://www.youtube.com/*` (content script) | Finds thumbnail images on YouTube pages and draws the badges on them. |
| Host: `https://i.ytimg.com/*` | Downloads the public thumbnail image of a video so it can be checked. |
| Host: `https://api.openai.com/*` | Sends a thumbnail to OpenAI's Content Provenance API with the user's own key to read OpenAI's watermark. |
| Host: `https://generativelanguage.googleapis.com/*` | Sends thumbnails to the Gemini API with the user's own key to estimate whether they look AI-generated. |

Remote code: **No.** The extension runs only the code in the package.

## Data usage (privacy practices tab)

- Collects: **Authentication information** (the API keys the user enters) and **Website content**
  (thumbnail images on the page). Neither is sent to the developer.
- Certify: data is not sold, is not used for purposes unrelated to the single purpose, and is not
  used for creditworthiness or lending.
- Privacy policy URL: `https://github.com/Engm4nn/Honest-Thumbnails/blob/main/PRIVACY.md`

## Images

- Icon 128×128: `extension/icons/icon128.png`.
- Screenshots, 1280×800: take these from real use. **Do not use the images in `test/screenshots/`**:
  there the badges come from a test stand-in that flags videos at random, and publishing them
  would label real creators' thumbnails falsely. Good subjects: a results page with both badges
  visible, and the popup.
- Small promotional tile, 440×280 (optional): the illustration in `docs/images/badges.png` can be
  cropped for it.

## Notes for the reviewer (optional field)

```
The extension needs the user's own OpenAI and/or Gemini API key to do anything; without a key it
makes no network requests. To test: load any YouTube page, open the popup, save a key. Thumbnails
that carry OpenAI's watermark get a "Verified AI" badge after a few seconds.
```
