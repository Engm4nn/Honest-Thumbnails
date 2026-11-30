// Zips the extension folder into dist/honest-thumbnails-<version>.zip: the file attached to a
// GitHub release and the file uploaded to the Chrome Web Store. Nothing is transformed; the zip
// holds exactly the files in extension/.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(readFileSync(path.join(root, 'extension/manifest.json'), 'utf8'));
const out = path.join(root, 'dist', `honest-thumbnails-${version}.zip`);

mkdirSync(path.dirname(out), { recursive: true });
rmSync(out, { force: true });
// -X leaves out extra file attributes, -r recurses; .DS_Store files are excluded.
execFileSync('zip', ['-X', '-r', out, 'extension', '-x', '*.DS_Store'], { cwd: root, stdio: 'inherit' });
console.log(`\n${path.relative(root, out)}  ${(statSync(out).size / 1024).toFixed(1)} kB`);
