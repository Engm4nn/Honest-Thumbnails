# Security

## What matters most here

The extension holds two secrets on the user's behalf: an OpenAI API key and, optionally, a Gemini
API key. A security problem in this project is first of all anything that could

- send a key to a host other than its own (`api.openai.com`, `generativelanguage.googleapis.com`),
- let a web page, or the part of the extension that runs inside a web page, read a key,
- make the extension spend the user's API allowance without the user looking at anything,
- or let a page inject content into the extension's popup.

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Use GitHub's private reporting instead: on the repository page go to **Security → Report a
vulnerability**. You will get an answer there. If that is not available to you, open an issue that
says only that you have a security report, and a private channel will be arranged.

Please include what you found, how to reproduce it, and which version (see
`extension/manifest.json`) you looked at.

## Supported versions

Only the latest release is maintained.

## How the keys are protected

- Keys are stored in `chrome.storage.local` with access restricted to trusted extension contexts,
  so the content script running in the page cannot read them. A browser test verifies this on
  every run.
- Each key has exactly one function that decides where it may be sent, matched on the exact host.
- The address the extension calls can only be the real service or `localhost`, and for
  `localhost` a fixed dummy token is sent instead of the key.
- The extension never fetches an address supplied by a web page: thumbnail addresses are built
  from a validated video id.
