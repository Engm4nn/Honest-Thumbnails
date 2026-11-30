# Privacy

Honest Thumbnails has no server, no analytics, no account and no advertising. The author of the
extension receives nothing from it. Everything below happens between your browser and the two
services whose API keys you choose to add.

## What the extension stores, and where

All of it is kept in Chrome's extension storage on your own computer (`chrome.storage.local`).
It is not synced to your Google account.

| What | Why | How long |
|---|---|---|
| Your OpenAI API key | To make watermark checks | Until you remove it |
| Your Gemini API key (optional) | To score thumbnails | Until you remove it |
| Your settings | Daily limit, on/off, the "Likely AI" score | Until you change them |
| Per video id: the result of the watermark check | So a video is not checked twice | 60 days if verified, 14 days otherwise |
| Per video id: Gemini's score, or a note that asking brought no score | So a video is not sent twice | 14 days for a score, 1 day for the note |
| Counters, the current pace and any pause | To respect the limits and show them in the popup | Counters restart each day; the record itself stays until the extension is removed |
| The last error message from OpenAI or Google | So the popup can show what the service said | Until the next one replaces it |
| How often the watermark was found in Gemini's order and top to bottom | The comparison shown in the popup | Until the extension is removed |

The web page you are on (youtube.com) cannot read this storage, and neither can the part of the
extension that runs inside the page: only the extension's background worker and its popup can.
**Clear saved results** in the popup deletes the stored results and scores, not the keys,
settings or counters. Removing the extension deletes everything.

## What is sent, and to whom

Nothing is sent unless the extension is switched on **and** you have saved the key for that
service.

**To OpenAI (`api.openai.com`), with your OpenAI key:** the thumbnail image of a video that is on
your screen, one at a time, to OpenAI's Content Provenance API. The image is downloaded from
YouTube's public image server by the extension and uploaded under the fixed name `thumbnail.jpg`.
The video id, the page you are on and anything about you are not included. OpenAI sees your API
key and your IP address, as with any API call. OpenAI's handling of the request is governed by
your agreement with OpenAI.

**To Google (`generativelanguage.googleapis.com`), with your Gemini key:** small copies of the
thumbnails that stay on your screen for a moment (half a second when a full screen of twelve is
waiting, otherwise about two seconds), up to twelve per request, with an
instruction asking how AI-made each looks. The video ids are not included. Google sees your API
key and your IP address. On Google's free tier, submitted content may be used to improve Google's
products; on the paid tier it is not, according to Google's pricing page. Be aware that this means
Google receives an image of nearly every thumbnail you look at while a Gemini key is saved.

**To YouTube's image server (`i.ytimg.com`):** requests for thumbnail images by video id, the same
public images the page itself loads.

Thumbnails are public images. No part of your watch history, account, cookies or page content is
read or sent.

## Permissions the extension asks for

- **Storage:** to keep the items in the table above.
- **Access to youtube.com:** to find thumbnails on the page and draw badges on them.
- **Access to `i.ytimg.com`:** to download thumbnails for checking.
- **Access to `api.openai.com` and `generativelanguage.googleapis.com`:** to call the two services
  with your keys.

## Changes

Changes to this document are recorded in the repository's history. Questions and concerns can be
raised as an [issue](https://github.com/Engm4nn/Honest-Thumbnails/issues).
