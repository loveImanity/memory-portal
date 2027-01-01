import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  writeFileSync,
} from 'node:fs';
import {isAbsolute, join, resolve} from 'node:path';
import {check, MemoryError} from './domain.mjs';

export const FORMAT_FILE = 'portal-format.json';
export const FORMAT_VERSION = 4;

const MAX_MARKER_BYTES = 1024;
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const utf8 = new TextDecoder('utf-8', {fatal: true});

function validateArgs(dir, kind) {
  check(kind === 'personal' || kind === 'team', 'invalid_scope');
  check(typeof dir === 'string' && isAbsolute(dir), 'absolute_data_dir_required');
  return resolve(dir);
}

function readAndValidateMarker(dir, expectedKind) {
  const markerPath = join(dir, FORMAT_FILE);
  const info = lstatSync(markerPath, {throwIfNoEntry: false});
  check(info && info.isFile() && info.size > 0 && info.size <= MAX_MARKER_BYTES, 'incompatible_library');

  let fd;
  try {
    fd = openSync(markerPath, constants.O_RDONLY | O_NOFOLLOW);
  } catch {
    throw new MemoryError('incompatible_library');
  }

  let raw;
  try {
    const opened = fstatSync(fd);
    check(opened.isFile() && opened.size > 0 && opened.size <= MAX_MARKER_BYTES, 'incompatible_library');
    const buffer = Buffer.alloc(MAX_MARKER_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, total);
      if (read === 0) break;
      total += read;
    }
    check(total > 0 && total <= MAX_MARKER_BYTES, 'incompatible_library');
    raw = buffer.subarray(0, total);
  } finally {
    closeSync(fd);
  }

  let parsed;
  try {
    parsed = JSON.parse(utf8.decode(raw));
  } catch {
    throw new MemoryError('incompatible_library');
  }

  check(
    parsed !== null &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    (Object.getPrototypeOf(parsed) === Object.prototype || Object.getPrototypeOf(parsed) === null),
    'incompatible_library',
  );
  const keys = Object.keys(parsed);
  check(
    keys.length === 2 &&
    Object.hasOwn(parsed, 'kind') &&
    Object.hasOwn(parsed, 'version') &&
    parsed.kind === expectedKind &&
    Number.isInteger(parsed.version) &&
    parsed.version === FORMAT_VERSION,
    'incompatible_library',
  );
}

/** Read-only check: returns false for missing/empty dirs, true for valid marker, throws incompatible_library otherwise. */
export function inspectFormat(dir, kind) {
  const root = validateArgs(dir, kind);
  const info = lstatSync(root, {throwIfNoEntry: false});
  if (!info) return false;
  check(info.isDirectory(), 'incompatible_library');
  if (readdirSync(root).length === 0) return false;
  readAndValidateMarker(root, kind);
  return true;
}

/** Exclusively initialize an empty/missing dir with portal-format.json, or verify an existing same-version dir. */
export function openFormat(dir, kind) {
  const root = validateArgs(dir, kind);
  const info = lstatSync(root, {throwIfNoEntry: false});
  if (!info) {
    mkdirSync(root, {recursive: true, mode: 0o700});
  } else {
    check(info.isDirectory(), 'incompatible_library');
  }

  if (readdirSync(root).length > 0) {
    readAndValidateMarker(root, kind);
    return;
  }

  const markerPath = join(root, FORMAT_FILE);
  let fd;
  try {
    fd = openSync(markerPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, 0o600);
  } catch (error) {
    if (error?.code === 'EEXIST') {
      readAndValidateMarker(root, kind);
      return;
    }
    throw error;
  }
  try {
    writeFileSync(fd, JSON.stringify({kind, version: FORMAT_VERSION}) + '\n', 'utf8');
  } finally {
    closeSync(fd);
  }
}
