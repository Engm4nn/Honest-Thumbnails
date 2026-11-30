// Local stand-in for the two outside services, used only by the browser tests: OpenAI's
// Content Provenance API (the watermark check) and Google's Interactions API (Gemini scoring).
// Answers are derived from the uploaded bytes, so a test can predict them per thumbnail.
import http from 'node:http';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const lib = createRequire(import.meta.url)('../extension/lib.js');

export const MOCK_MODEL = 'gpt-image-mock';

// Roughly half of all images come back as "detected".
export function verdictFor(bytes) {
  return createHash('sha256').update(bytes).digest()[0] % 2 === 0;
}

// The stand-in for Gemini hands out three scores, a third of all images each: clearly high,
// just under the cut-off the browser test sets (75), and low. The rule is independent of
// verdictFor on purpose, so the test sees every combination of score and verdict.
export const MOCK_SCORES = [78, 74, 15];
export function scoreFor(bytes) {
  return MOCK_SCORES[createHash('sha256').update(bytes).digest()[2] % 3];
}

function filePart(body, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!match) return null;
  const boundary = Buffer.from('--' + (match[1] || match[2]));
  const start = body.indexOf(boundary);
  if (start < 0) return null;
  const headerEnd = body.indexOf('\r\n\r\n', start);
  if (headerEnd < 0) return null;
  const headers = body.subarray(start, headerEnd).toString('latin1');
  if (!/name="file"/.test(headers)) return null;
  const end = body.indexOf(Buffer.concat([Buffer.from('\r\n'), boundary]), headerEnd);
  if (end < 0) return null;
  return { headers, bytes: body.subarray(headerEnd + 4, end) };
}

export async function startMock({ port = 0 } = {}) {
  const state = {
    log: [], // every POST to the check endpoint, in arrival order
    failures: [], // queued scripted responses: { status, retryAfter, body }
    limiter: null, // { limit, windowMs, count, windowEnd }: a fixed-window rate limit with headers
    scoringLog: [], // every request to the stand-in for Gemini
    scoringFailures: [], // scripted answers for it: { status, body }
  };

  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type, x-goog-api-key, api-revision',
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-expose-headers':
      'retry-after, x-ratelimit-limit-requests, x-ratelimit-remaining-requests, x-ratelimit-reset-requests',
  };

  const server = http.createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors).end();
      return;
    }
    if (req.method === 'POST' && req.url === '/v1beta/interactions') {
      handleScoring(req, res);
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/content_provenance_checks') {
      res.writeHead(404, cors).end();
      return;
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const part = filePart(body, req.headers['content-type']);
      const entry = {
        at: Date.now(),
        auth: req.headers.authorization || null,
        size: part ? part.bytes.length : 0,
        hash: part ? createHash('sha256').update(part.bytes).digest('hex') : null,
        partHeaders: part ? part.headers : null,
        status: 200,
      };
      state.log.push(entry);

      const send = (status, json, extra = {}) => {
        entry.status = status;
        res.writeHead(status, { ...cors, 'content-type': 'application/json', ...extra });
        res.end(JSON.stringify(json));
      };

      const scripted = state.failures.shift();
      if (scripted) {
        entry.scripted = true;
        const extra = scripted.retryAfter === undefined ? {} : { 'retry-after': String(scripted.retryAfter) };
        send(scripted.status, scripted.body || { error: { code: 'scripted', message: 'scripted failure' } }, extra);
        return;
      }
      // Only the check service's own stand-in token is accepted: a scoring token, or a real key,
      // arriving here would be a mix-up.
      if (entry.auth !== 'Bearer ' + lib.LOCAL_CHECK_TOKEN) {
        send(401, { error: { code: 'invalid_api_key', message: 'wrong or missing key' } });
        return;
      }
      if (!part || part.bytes.length === 0) {
        send(400, { error: { code: 'invalid_file', message: 'no file part' } });
        return;
      }
      let limitHeaders = {};
      if (state.limiter) {
        const limiter = state.limiter;
        const now = Date.now();
        if (now >= limiter.windowEnd) {
          limiter.windowEnd = now + limiter.windowMs;
          limiter.count = 0;
        }
        const leftMs = limiter.windowEnd - now;
        const used = limiter.count >= limiter.limit ? limiter.limit : limiter.count + 1;
        limitHeaders = {
          'x-ratelimit-limit-requests': String(limiter.limit),
          'x-ratelimit-remaining-requests': String(limiter.limit - used),
          'x-ratelimit-reset-requests': (leftMs / 1000).toFixed(1) + 's',
        };
        if (limiter.count >= limiter.limit) {
          send(429, { error: { code: 'rate_limit_exceeded', message: 'mock limit' } }, { ...limitHeaders, 'retry-after': String(Math.ceil(leftMs / 1000)) });
          return;
        }
        limiter.count += 1;
      }
      const detected = verdictFor(part.bytes);
      entry.detected = detected;
      send(200, {
        object: 'content_provenance_check',
        created_at: Math.floor(Date.now() / 1000),
        results: [
          { type: 'c2pa', outcome: 'not_detected', validation_state: 'not_present', issuer: null, model: null, generated_at: null },
          {
            type: 'synthid',
            outcome: detected ? 'detected' : 'not_detected',
            model: detected ? MOCK_MODEL : null,
            generated_at: null,
          },
        ],
      }, limitHeaders);
    });
  });

  // Google's Interactions API, as far as the extension uses it: numbered inline images in,
  // a JSON list of scores out.
  function handleScoring(req, res) {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        body = null;
      }
      const images = body && Array.isArray(body.input) ? body.input.filter((part) => part && part.type === 'image') : [];
      const entry = {
        at: Date.now(),
        key: req.headers['x-goog-api-key'] || null,
        revision: req.headers['api-revision'] || null,
        model: body ? body.model : null,
        thinking: body && body.generation_config ? body.generation_config.thinking_level : null,
        images: images.length,
        hashes: images.map((image) => createHash('sha256').update(Buffer.from(String(image.data), 'base64')).digest('hex')),
        resolutions: images.map((image) => image.resolution),
        raw: JSON.stringify(body || {}).replace(/"data":"[^"]*"/g, '"data":"…"'),
        status: 200,
      };
      state.scoringLog.push(entry);
      const send = (status, json) => {
        entry.status = status;
        res.writeHead(status, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      const scripted = state.scoringFailures.shift();
      if (scripted) {
        send(scripted.status, scripted.body || { error: { code: 'scripted', message: 'scripted failure' } });
        return;
      }
      if (entry.key !== lib.LOCAL_SCORING_TOKEN) {
        send(401, { error: { code: 'authentication', message: 'The API key is missing, invalid, or expired' } });
        return;
      }
      if (!images.length) {
        send(400, { error: { code: 'invalid_argument', message: 'no images' } });
        return;
      }
      const list = images.map((image, index) => ({ i: index + 1, p: scoreFor(Buffer.from(String(image.data), 'base64')) }));
      send(200, {
        id: 'mock-interaction',
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify(list) }] }],
        usage: { total_input_tokens: images.length * 560, total_output_tokens: images.length * 8, total_thought_tokens: 0 },
      });
    });
  }

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const address = server.address();

  return {
    url: `http://127.0.0.1:${address.port}`,
    log: state.log,
    scoringLog: state.scoringLog,
    failNextScoring(status, body) {
      state.scoringFailures.push({ status, body });
    },
    // setLimit({ limit: 3, windowMs: 15000 }) switches the rate limiter on; setLimit(null) off.
    setLimit(options) {
      state.limiter = options ? { limit: options.limit, windowMs: options.windowMs, count: 0, windowEnd: 0 } : null;
    },
    failNext(status, options = {}) {
      state.failures.push({ status, retryAfter: options.retryAfter, body: options.body });
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// `node test/mock-api.mjs 8787` runs it standalone for poking at the extension by hand.
if (import.meta.url === `file://${process.argv[1]}`) {
  const mock = await startMock({ port: Number(process.argv[2]) || 8787 });
  console.log('mock provenance API on', mock.url);
}
