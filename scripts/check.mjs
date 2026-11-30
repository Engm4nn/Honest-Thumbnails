// Cheap checks that need no browser: every script parses, the manifest is valid and complete,
// and the version is the same everywhere. Run by `npm run check` and in CI.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];

for (const dir of ['extension', 'test', 'scripts']) {
  for (const name of readdirSync(path.join(root, dir))) {
    if (!/\.(js|mjs)$/.test(name)) continue;
    try {
      execFileSync(process.execPath, ['--check', path.join(root, dir, name)], { stdio: 'pipe' });
    } catch (error) {
      problems.push(`${dir}/${name} does not parse: ${String(error.stderr).split('\n')[0]}`);
    }
  }
}

const manifest = JSON.parse(readFileSync(path.join(root, 'extension/manifest.json'), 'utf8'));
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
if (manifest.version !== pkg.version) problems.push(`manifest version ${manifest.version} differs from package.json ${pkg.version}`);

const referenced = [
  manifest.background.service_worker,
  manifest.action.default_popup,
  ...Object.values(manifest.icons),
  ...Object.values(manifest.action.default_icon),
  ...manifest.content_scripts.flatMap((entry) => [...(entry.js || []), ...(entry.css || [])]),
];
for (const file of new Set(referenced)) {
  if (!existsSync(path.join(root, 'extension', file))) problems.push(`manifest refers to a missing file: ${file}`);
}

// The extension may only ever talk to these hosts.
const allowed = ['https://api.openai.com/*', 'https://i.ytimg.com/*', 'https://generativelanguage.googleapis.com/*'];
for (const host of manifest.host_permissions) {
  if (!allowed.includes(host)) problems.push(`unexpected host permission: ${host}`);
}

if (problems.length) {
  console.error(problems.map((line) => '✖ ' + line).join('\n'));
  process.exit(1);
}
console.log(`✔ scripts parse, manifest is consistent, version ${manifest.version}`);
