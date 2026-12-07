import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import tar from 'tar-stream';
import zip from 'yauzl';
import { Failure } from './state.mjs';

const entryLimit = 1000;
// Keep names and their JSON escaping well below the connector's reply limit.
const directoryLimit = 256 * 1024;
const tarScanLimit = 64 * 1024 * 1024;
const scanLimit = new Error('Archive preview limit reached.');

export function archiveFormat(path) {
  if (/\.zip$/i.test(path)) return 'zip';
  if (/\.(?:tar\.gz|tgz)$/i.test(path)) return 'tgz';
  if (/\.tar$/i.test(path)) return 'tar';
}

function archivePath(name, directory) {
  if (!name || name.length > 1024 || /^[\/]|^[a-z]:/i.test(name) || /[\\\x00-\x1f\x7f]/.test(name)) return;
  const segments = name.split('/').filter((segment) => segment && segment !== '.');
  if (!segments.length || segments.length > 32 || segments.includes('..')) return;
  return segments.join('/') + (directory ? '/' : '');
}

async function listZip(file, add) {
  // Keep ownership of the descriptor with the file-preview reader.
  const archive = await zip.fromFdPromise(file.fd, { autoClose: false, lazyEntries: true });
  await new Promise((resolve, reject) => {
    archive.once('error', reject);
    archive.once('end', resolve);
    archive.on('entry', ({ fileName }) => {
      try {
        add(fileName, fileName.endsWith('/'));
        archive.readEntry();
      } catch (error) { reject(error); }
    });
    archive.readEntry();
  });
}

async function* tarBytes(file) {
  for (let offset = 0; offset <= tarScanLimit;) {
    const buffer = Buffer.alloc(Math.max(1, Math.min(64 * 1024, tarScanLimit - offset)));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    if (!bytesRead) return;
    offset += bytesRead;
    if (offset > tarScanLimit) throw scanLimit;
    yield buffer.subarray(0, bytesRead);
  }
}

async function listTar(file, format, add) {
  let scanned = 0;
  const budget = new Transform({
    transform(chunk, _encoding, done) {
      scanned += chunk.length;
      if (scanned > tarScanLimit) done(scanLimit);
      else done(null, chunk);
    },
  });
  const headers = tar.extract();
  headers.on('entry', (header, entry, next) => {
    entry.on('error', () => {}); // Report errors through the parser pipeline.
    try { add(header.name, header.type === 'directory'); }
    catch (error) { headers.destroy(error); return; }
    entry.once('end', next);
    entry.resume();
  });
  const streams = [Readable.from(tarBytes(file))];
  if (format === 'tgz') streams.push(createGunzip());
  await pipeline([...streams, budget, headers], { signal: AbortSignal.timeout(5000) });
}

export async function readArchiveDirectory(file, format) {
  const entries = [];
  let examined = 0;
  let bytes = 0;
  const add = (name, directory) => {
    if (++examined > entryLimit) throw scanLimit;
    const display = archivePath(name, directory);
    if (!display) return;
    bytes += Buffer.byteLength(JSON.stringify(display)) + 1;
    if (bytes > directoryLimit) throw scanLimit;
    entries.push(display);
  };
  try {
    if (format === 'zip') await listZip(file, add);
    else await listTar(file, format, add);
    return { entries, truncated: false };
  } catch (error) {
    if (error === scanLimit || error.name === 'AbortError') return { entries, truncated: true };
    throw new Failure(415, 'The archive directory could not be read.', 'file_preview_unsupported');
  }
}
