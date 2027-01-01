import {closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync} from 'node:fs';
import {dirname, isAbsolute, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {check} from './domain.mjs';
import {inspectFormat} from './learning/format.mjs';

export const APPLICATION_IDS = {personal: 0x4d425001, origins: 0x4d424f01, progress: 0x4d425201};
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0');
const APP_ID_OFFSET = 68;
const INSTANCE_OFFSET = 60; // SQLite user_version; fixed for the life of this physical DB.
export const LEGACY = 'legacy_local_library_unsupported';
const WAL_READ_BYTES = 256 * 1024;

const stat = path => lstatSync(path, {throwIfNoEntry: false});

function withReadOnlyFile(path, read) {
  const info = stat(path);
  if (!info) return undefined;
  check(info.isFile(), LEGACY);
  let fd;
  try { fd = openSync(path, 'r'); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  try { return read(fd); }
  finally { closeSync(fd); }
}

function readAt(fd, buffer, size, offset) {
  let total = 0;
  while (total < size) {
    const got = readSync(fd, buffer, total, size - total, offset + total);
    if (!got) break;
    total += got;
  }
  return total;
}

function readFilePart(path, length) {
  return withReadOnlyFile(path, fd => {
    const buffer = Buffer.alloc(length);
    return buffer.subarray(0, readAt(fd, buffer, length, 0));
  });
}

function hasMarker(header, kind, instance) {
  return header.length >= APP_ID_OFFSET + 4 &&
    header.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC) &&
    header[18] === 2 && header[19] === 2 &&
    header.readUInt32BE(APP_ID_OFFSET) === APPLICATION_IDS[kind] &&
    instance > 0 && header.readUInt32BE(INSTANCE_OFFSET) === instance;
}

// SQLite's rolling checksum covers the header's first 24 bytes, then for
// each frame its first 8 bytes and page data. Stored checksums are always BE.
function addChecksum(view, from, to, littleEndian, state) {
  let [first, second] = state;
  for (let offset = from; offset < to; offset += 8) {
    first = (first + view.getUint32(offset, littleEndian) + second) >>> 0;
    second = (second + view.getUint32(offset + 4, littleEndian) + first) >>> 0;
  }
  state[0] = first;
  state[1] = second;
}

function checkWal(path, pageSize, kind, instance) {
  return withReadOnlyFile(path, fd => {
    // Capture a finite extent; an active SQLite writer may append concurrently.
    const size = fstatSync(fd).size;
    if (!size) return true;
    const header = Buffer.alloc(32);
    check(readAt(fd, header, header.length, 0) === header.length, LEGACY);
    const magic = header.readUInt32BE(0);
    check((magic === 0x377f0682 || magic === 0x377f0683) &&
      header.readUInt32BE(4) === 3007000 && header.readUInt32BE(8) === pageSize, LEGACY);
    const littleEndian = magic === 0x377f0682, state = [0, 0];
    addChecksum(new DataView(header.buffer, header.byteOffset, header.length), 0, 24, littleEndian, state);
    check(state[0] === header.readUInt32BE(24) && state[1] === header.readUInt32BE(28), LEGACY);
    const salt = header.subarray(16, 24), frameSize = 24 + pageSize;
    const block = Buffer.alloc(Math.floor(WAL_READ_BYTES / frameSize) * frameSize);
    const view = new DataView(block.buffer, block.byteOffset, block.length);
    const previous = Buffer.alloc(frameSize);
    let stamped = false, foreign = false, previousCommit = false;
    for (let position = header.length; position + frameSize <= size; position += block.length) {
      const count = readAt(fd, block, Math.min(block.length, size - position), position);
      for (let offset = 0; offset + frameSize <= count; offset += frameSize) {
        const page = view.getUint32(offset), commit = view.getUint32(offset + 4);
        if (!page || !block.subarray(offset + 8, offset + 16).equals(salt)) return true;
        const end = offset + frameSize, body = block.subarray(offset + 24, end);
        addChecksum(view, offset, offset + 8, littleEndian, state);
        addChecksum(view, offset + 24, end, littleEndian, state);
        // Recovery stops at the first invalid frame; never interpret its body or later bytes.
        if (state[0] !== view.getUint32(offset + 16) || state[1] !== view.getUint32(offset + 20)) return true;
        if (page === 1) {
          if (hasMarker(body, kind, instance)) stamped = true;
          else foreign = true;
        }
        if (commit) {
          // FULL sync on some VFSes appends exact repeats of the final commit
          // frame to cross a sector boundary. Only the rolling checksum changes.
          const padding = previousCommit && previous.subarray(0, 16).equals(block.subarray(offset, offset + 16)) &&
            previous.subarray(24).equals(body);
          check(!foreign && (stamped || padding), LEGACY);
          block.copy(previous, 0, offset, end);
          stamped = foreign = false;
        }
        previousCommit = commit !== 0;
      }
      if (count < block.length) break;
    }
    return true;
  });
}

function inspect(filename, kind) {
  // Verify the v4 format marker before inspecting any SQLite/sidecar file.
  if (!inspectFormat(dirname(filename), 'personal')) return undefined;
  // Do not use SQLite, not even read-only: its WAL reader can write -shm.
  let header = readFilePart(filename, APP_ID_OFFSET + 4);
  check(!stat(filename + '-journal'), LEGACY);
  const shm = stat(filename + '-shm');
  check(!shm || shm.isFile(), LEGACY);
  const walPath = filename + '-wal';
  if (!header) {
    if (!shm && !stat(walPath)) return undefined;
    header = readFilePart(filename, APP_ID_OFFSET + 4);
    check(header, LEGACY);
  }
  const instance = header.length >= APP_ID_OFFSET + 4 && header.readUInt32BE(INSTANCE_OFFSET);
  check(hasMarker(header, kind, instance), LEGACY);
  const pages = header.readUInt16BE(16), pageSize = pages === 1 ? 65536 : pages;
  check(pageSize >= 512 && (pageSize & (pageSize - 1)) === 0, LEGACY);
  // If a first-open just created a WAL, inspect its bytes too. If last-close
  // removed both sidecars during the check, there is nothing to recover.
  if (!checkWal(walPath, pageSize, kind, instance) && shm) {
    check(checkWal(walPath, pageSize, kind, instance) || !stat(filename + '-shm'), LEGACY);
  }
  return instance;
}

export function inspectLocalFiles(requests) {
  return requests.map(([filename, kind]) => inspect(filename, kind) ?? null);
}

// Executed only as a standalone child. Never invokes the parent entrypoint or SQLite.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const requests = JSON.parse(readFileSync(0, 'utf8'));
    check(Array.isArray(requests) && requests.length > 0 && requests.length <= 4 &&
      requests.every(entry => Array.isArray(entry) && entry.length === 2 &&
        typeof entry[0] === 'string' && isAbsolute(entry[0]) && Object.hasOwn(APPLICATION_IDS, entry[1])),
    'invalid_local_library_probe');
    process.stdout.write(JSON.stringify(inspectLocalFiles(requests)));
  } catch (error) {
    process.exitCode = error?.code === 'incompatible_library' ? 3 : error?.code === LEGACY ? 2 : 1;
  }
}
