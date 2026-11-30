// Asks the REAL Gemini API to score a few thumbnails, exactly the way the extension does.
// Run it once after creating a Gemini API key, to see that the key works from your machine,
// what the scores look like on thumbnails you know, and how many tokens a request uses.
//
//   GEMINI_API_KEY=... node test/real-score-check.mjs <video id or YouTube URL> [more…]
//
// Makes ONE API call for up to 12 thumbnails.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const lib = require('../extension/lib.js');

const key = process.env.GEMINI_API_KEY;
const ids = process.argv
  .slice(2)
  .map((arg) => (lib.isVideoId(arg) ? arg : (/(?:v=|youtu\.be\/|\/shorts\/|\/vi\/)([A-Za-z0-9_-]{11})/.exec(arg) || [])[1]))
  .filter(Boolean)
  .slice(0, lib.SCORING_BATCH);

if (!key || !ids.length) {
  console.error('usage: GEMINI_API_KEY=... node test/real-score-check.mjs <video id or YouTube URL> [more…]');
  process.exit(2);
}

const images = [];
const used = [];
for (const id of ids) {
  let found = false;
  for (const url of lib.scoringThumbUrls(id)) {
    const response = await fetch(url);
    if (!response.ok) continue;
    const bytes = Buffer.from(await response.arrayBuffer());
    images.push({ data: bytes.toString('base64'), mimeType: 'image/jpeg' });
    used.push(id);
    found = true;
    break;
  }
  if (!found) console.log(`${id}  no thumbnail found, skipped`);
}
if (!images.length) process.exit(1);

const started = Date.now();
const response = await fetch(lib.GEMINI_BASE + lib.INTERACTIONS_PATH, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-goog-api-key': key,
    'api-revision': lib.GEMINI_API_REVISION,
  },
  body: JSON.stringify(lib.buildScoreRequest(images)),
});
const took = Date.now() - started;
const body = await response.json().catch(() => null);

if (!response.ok) {
  const problem = lib.classifyScoringError(response.status, body);
  console.log(`HTTP ${response.status} ${problem.code}: ${problem.message || JSON.stringify(body).slice(0, 300)}`);
  if (problem.kind === 'auth') console.log('→ Google did not accept the key for this request.');
  if (problem.kind === 'quota') console.log('→ The key is out of quota for now.');
  if (problem.kind === 'rate') console.log('→ Too many requests; wait and try again.');
  process.exit(1);
}

const scores = lib.readScoreReply(body, images.length);
if (!scores) {
  console.log('The answer could not be read as a list of scores. Raw answer:');
  console.log(JSON.stringify(body).slice(0, 1200));
  process.exit(1);
}

console.log(`model ${lib.SCORING_MODEL}, ${images.length} thumbnail(s), ${took} ms`);
used.forEach((id, index) => {
  const score = scores[index];
  console.log(`${id}  ${score === null ? '  – (no score)' : String(score).padStart(3)}`);
});
console.log(`Higher is checked first. A thumbnail without a score stands at ${lib.NEUTRAL_SCORE}.`);
if (body.usage) {
  const usage = body.usage;
  console.log(`tokens: ${usage.total_input_tokens ?? '?'} in, ${usage.total_output_tokens ?? '?'} out, ${usage.total_thought_tokens ?? 0} thinking`);
}
