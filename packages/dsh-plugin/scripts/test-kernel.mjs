import {readdirSync,readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const mode = process.argv.includes('--unit') ? 'unit' : process.argv.includes('--native') ? 'native' : 'all';
const allFiles = readdirSync(new URL('../test/', import.meta.url))
  .filter(name => name.endsWith('.test.mjs'))
  .sort();

const isNativeSuite = name => {
  const source = readFileSync(new URL(`../test/${name}`, import.meta.url), 'utf8');
  return /\brunInstalled\b|\bverifyNativeHost\b|support\/installed\.mjs|smoke-host\.mjs/u.test(source);
};

const selected = allFiles
  .filter(name => mode === 'all' ? true : mode === 'native' ? isNativeSuite(name) : !isNativeSuite(name))
  .map(name => `test/${name}`);

if (mode === 'native' && (!process.env.DSH_INSTALL_DIR || !process.env.DSH_NODE_EXECUTABLE)) {
  console.error('Native DSH contract tests require DSH_INSTALL_DIR and DSH_NODE_EXECUTABLE to be set.');
  process.exit(1);
}

console.log(`Kernel (${mode}): ${selected.length} of ${allFiles.length} suites`);
const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...selected], {cwd: root, stdio: 'inherit'});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
