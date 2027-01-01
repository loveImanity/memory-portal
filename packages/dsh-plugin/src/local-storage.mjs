import {spawnSync} from 'node:child_process';
import {randomInt} from 'node:crypto';
import {closeSync, linkSync, mkdirSync, mkdtempSync, openSync, rmSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, isAbsolute, join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {check} from './domain.mjs';
import {inspectFormat, openFormat} from './learning/format.mjs';
import {APPLICATION_IDS, inspectLocalFiles, LEGACY} from './local-library-probe.mjs';

export const LOCAL_ACTOR_ID = 'local';
export const LOCAL_DATA_DIR_NAME = '.memory-portal-learning-04';
export const LOCAL_LIBRARY_FILES = Object.freeze({
  personal: 'personal.sqlite',
  origins: 'origins.sqlite',
  progress: 'session-progress.sqlite',
});

const connectionIds = new WeakMap();
const wait = new Int32Array(new SharedArrayBuffer(4));

export function isSqliteBusy(error) {
  return error?.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(error.errcode & 0xff);
}

export function requireLocalWal(db, timeout = 5000) {
  const deadline = performance.now() + timeout;
  for (let delay = 10; ; delay = Math.min(delay * 2, 100)) {
    try {
      const {journal_mode} = db.prepare('PRAGMA journal_mode=WAL').get();
      check(journal_mode === 'wal' || journal_mode === 'memory', 'progress_wal_required');
      return;
    } catch (error) {
      const remaining = deadline - performance.now();
      if (remaining <= 0 || !isSqliteBusy(error)) throw error;
      Atomics.wait(wait, 0, 0, Math.min(delay, remaining));
    }
  }
}

// The WAL format itself has no main-file identity. Every local write must
// include a page-one frame carrying the primary's instance stamp.
export function stampLocalWrite(db) {
  const instance = connectionIds.get(db);
  if (instance !== undefined) db.exec(`PRAGMA user_version=${instance}`);
}

function absolutePath(path) {
  check(typeof path === 'string' && isAbsolute(path), 'absolute_data_dir_required');
  return resolve(path);
}

export function resolveLocalDataDir(dataDir, env = process.env) {
  if (dataDir !== undefined) return resolve(absolutePath(dataDir), LOCAL_DATA_DIR_NAME);
  // Match DSH's resolveDshHome: preserve a nonblank override, expand leading
  // tilde, and resolve relative environment overrides against the current cwd.
  const override = env.DSH_HOME;
  let home = override?.trim() ? override : join(homedir(), '.dsh');
  if (home === '~') home = homedir();
  else if (home.startsWith('~/') || home.startsWith('~\\')) home = join(homedir(), home.slice(2));
  return resolve(home, LOCAL_DATA_DIR_NAME);
}

const PROBE_TIMEOUT_MS = 15000;
const PROBE_SCRIPT = fileURLToPath(new URL('./local-library-probe.mjs', import.meta.url));
const libraryRequests = dir => Object.entries(LOCAL_LIBRARY_FILES).map(([kind, name]) => [join(dir, name), kind]);

function inspectFiles(requests) {
  if (process.platform === 'win32') return inspectLocalFiles(requests);
  // On POSIX closing a raw database fd can release this process's locks held
  // by SQLite on other fds to the same inode, even through aliases or workers.
  // Keep all raw inspection in a separate, read-only OS process instead.
  const env = {...process.env};
  delete env.NODE_OPTIONS;
  delete env.NODE_COMPILE_CACHE;
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  const result = spawnSync(process.execPath, [PROBE_SCRIPT], {
    env, shell: false, windowsHide: true, input: JSON.stringify(requests),
    stdio: ['pipe', 'pipe', 'ignore'], encoding: 'utf8',
    timeout: PROBE_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 4096,
  });
  check(result.error?.code !== 'ETIMEDOUT', 'local_library_probe_timeout');
  check(!result.error, 'local_library_probe_unavailable');
  check(result.status !== 3, 'incompatible_library');
  check(result.status !== 2, LEGACY);
  check(result.status === 0, 'local_library_probe_unavailable');
  let instances;
  try { instances = JSON.parse(result.stdout); } catch { /* fail closed below */ }
  check(Array.isArray(instances) && instances.length === requests.length && instances.every(value =>
    value === null || Number.isInteger(value) && value > 0 && value <= 0x7fffffff), 'local_library_probe_unavailable');
  return instances;
}

/** Preflight a local store directory via portal-format.json without opening SQLite files to guess type. */
export function prepareLocalLibrary(dataDir) {
  inspectFormat(absolutePath(dataDir), 'personal');
}

// Publish a closed, already-marked database atomically without replacing a
// competing initializer's file or ever exposing an unmarked empty file.
function initialize(filename, kind) {
  const dir = dirname(filename);
  mkdirSync(dir, {recursive: true, mode: 0o700});
  const scratch = mkdtempSync(join(dir, '.memory-portal-init-'));
  try {
    const temp = join(scratch, 'database');
    closeSync(openSync(temp, 'wx', 0o600));
    const db = new DatabaseSync(temp);
    try {
      const instance = randomInt(1, 0x80000000);
      db.exec(`PRAGMA application_id=${APPLICATION_IDS[kind]}; PRAGMA user_version=${instance};`);
      requireLocalWal(db);
    }
    finally { db.close(); }
    try { linkSync(temp, filename); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally { rmSync(scratch, {recursive: true, force: true}); }
}

// Used only by the local repositories. Team MemoryStore continues to use its
// established schema, fixtures and backup format without these local checks.
export function openLocalDatabase(filename, kind) {
  if (filename === ':memory:') return new DatabaseSync(filename);
  const path = resolve(filename), target = [path, kind];
  openFormat(dirname(path), 'personal');
  const siblings = libraryRequests(dirname(path)).filter(([file, type]) => file !== path || type !== kind);
  // Inspect the target last, in the same preflight as the siblings. Only first
  // creation needs a second probe to check the file published by the winner.
  let instance = inspectFiles([...siblings, target]).at(-1);
  if (!instance) {
    initialize(path, kind);
    [instance] = inspectFiles([target]);
  }
  check(instance, LEGACY);
  const db = new DatabaseSync(path);
  connectionIds.set(db, instance);
  return db;
}
