// Asks the REAL OpenAI API about one video's thumbnail, once per size YouTube serves.
// Run it first, on a thumbnail you know was made with OpenAI. It answers three things:
//   1. does your organisation have access to the endpoint,
//   2. which thumbnail sizes still carry the watermark,
//   3. (on your OpenAI billing page afterwards) what a check costs.
//
//   OPENAI_API_KEY=... node test/real-check.mjs <video id or YouTube URL>
//
// Makes at most 4 API calls, 3 seconds apart.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const lib = require('../extension/lib.js');

const key = process.env.OPENAI_API_KEY;
const arg = process.argv[2] || '';
const id = lib.isVideoId(arg) ? arg : (/(?:v=|youtu\.be\/|\/shorts\/|\/vi\/)([A-Za-z0-9_-]{11})/.exec(arg) || [])[1];

if (!key || !id) {
  console.error('usage: OPENAI_API_KEY=... node test/real-check.mjs <video id or YouTube URL>');
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let calls = 0;

for (const url of lib.candidateUrls(id)) {
  const name = url.split('/').pop();
  const image = await fetch(url);
  if (!image.ok) {
    console.log(`${name.padEnd(18)} not available (HTTP ${image.status})`);
    continue;
  }
  const blob = await image.blob();

  if (calls > 0) await sleep(3000);
  calls += 1;
  const form = new FormData();
  form.append('file', blob, 'thumbnail.jpg');
  const started = Date.now();
  const response = await fetch(lib.OPENAI_BASE + lib.CHECK_PATH, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key },
    body: form,
  });
  const took = Date.now() - started;
  const kind = lib.classifyStatus(response.status);
  const body = await response.json().catch(() => null);

  if (kind === 'ok') {
    const verdict = lib.interpret(body);
    const text = !verdict ? 'unexpected response' : verdict.detected ? `DETECTED (model: ${verdict.model || 'not stated'})` : 'not detected';
    console.log(`${name.padEnd(18)} ${String(blob.size).padStart(7)} bytes  ${text}  [${took} ms]`);
    continue;
  }

  const message = (body && body.error && body.error.message) || '';
  console.log(`${name.padEnd(18)} HTTP ${response.status} ${message}`);
  if (kind === 'auth') console.log('→ OpenAI rejected the key.');
  if (kind === 'no_access') console.log('→ This organisation has no access to the Content Provenance API.');
  if (kind === 'rate_limited') console.log(`→ Rate limited. Retry-After: ${response.headers.get('retry-after') || 'not given'}`);
  if (kind === 'auth' || kind === 'no_access' || kind === 'rate_limited') process.exit(1);
}

console.log(`\n${calls} API call(s) made. The extension sends the first size that exists.`);
