# Changelog

Notable changes to Honest Thumbnails. Versions follow [semantic versioning](https://semver.org/).

## 0.1.0 — 2026-11-30

First public release.

### Badges

- **Verified AI**: the thumbnail carries OpenAI's invisible watermark, confirmed by OpenAI's
  Content Provenance API with the user's own key.
- **Likely AI** (optional): Gemini 3.5 Flash-Lite judges the thumbnail to look AI-made, with the
  user's own Gemini key. The cut-off score is a setting, 90 by default.
- The two badges differ in shape, weight and wording, and a positive check always replaces
  "Likely AI".

### Being careful with the user's allowance

- Only thumbnails on screen in the visible tab are sent, after a short dwell; Shorts are skipped.
- One watermark check at a time, at a pace that adapts to OpenAI's answers, with a daily limit.
- One Gemini request per screenful of up to twelve thumbnails, at most 300 requests a day.
- Results and scores are remembered so no video is sent twice within the cache period.
- Thumbnails with a high score are checked first; every fifth check is a control, and the popup
  compares how often the watermark was found each way.

### Honest about failure

- Separate, plainly worded states for: rate limit, account without credit, rejected key, no access
  to the API, an answer that cannot be read, and the daily limit. The popup quotes the provider's
  own message whenever the provider sent one.
- Trouble with Gemini never affects the watermark checks, and the reverse.

### Privacy and safety

- Keys are stored locally, are unreadable from the web page, and are each sent to one host only.
- No server, no analytics, no account.
