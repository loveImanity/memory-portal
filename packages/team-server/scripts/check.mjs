import {mkdtempSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const root = fileURLToPath(new URL('..', import.meta.url));
const walk = dir => readdirSync(dir, {withFileTypes: true}).flatMap(entry =>
  entry.isDirectory() ? walk(resolve(dir, entry.name)) : [resolve(dir, entry.name)]);
const files = ['src', 'bin', 'scripts'].flatMap(dir => walk(resolve(root, dir))).filter(file => file.endsWith('.mjs'));
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], {stdio: 'inherit'});
  if (result.status !== 0) process.exit(result.status ?? 1);
}
const {createTeamServer} = await import('../src/server.mjs');
const tempDir = mkdtempSync(join(tmpdir(), 'portal-team-check-'));
const app = createTeamServer({dataDir: tempDir});
try {
  await app.listen();
} finally {
  await app.close();
  rmSync(tempDir, {recursive: true, force: true});
}
console.log(`Checked ${files.length} native ESM files; server listen/close verified. No bundle is required.`);
