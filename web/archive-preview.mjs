import { addAbortSignal, Readable, Transform } from 'node:stream';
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
const stopScan = new Error('Archive entry read.');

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

async function scanZip(file, visit) {
  // Keep ownership of the descriptor with the file-preview reader.
  const archive = await zip.fromFdPromise(file.fd, { autoClose: false, lazyEntries: true });
  let examined = 0;
  for await (const entry of archive.eachEntry()) {
    if (++examined > entryLimit) throw scanLimit;
    if (await visit(entry, archive)) return;
  }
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

async function scanTar(file, format, visit) {
  let scanned = 0;
  let examined = 0;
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
    if (++examined > entryLimit) { headers.destroy(scanLimit); return; }
    Promise.resolve().then(() => visit(header, entry)).then((done) => {
      if (done) { headers.destroy(stopScan); return; }
      entry.once('end', next);
      entry.resume();
    }, (error) => headers.destroy(error));
  });
  const streams = [Readable.from(tarBytes(file))];
  if (format === 'tgz') streams.push(createGunzip());
  try { await pipeline([...streams, budget, headers], { signal: AbortSignal.timeout(5000) }); }
  catch (error) { if (error !== stopScan) throw error; }
}

export async function readArchiveDirectory(file, format) {
  const entries = [];
  let bytes = 0;
  const add = (name, directory) => {
    const display = archivePath(name, directory);
    if (!display) return;
    bytes += Buffer.byteLength(JSON.stringify(display)) + 1;
    if (bytes > directoryLimit) throw scanLimit;
    entries.push(display);
  };
  try {
    if (format === 'zip') await scanZip(file, ({ fileName }) => add(fileName, fileName.endsWith('/')));
    else await scanTar(file, format, (header) => add(header.name, header.type === 'directory'));
    return { entries, truncated: false };
  } catch (error) {
    if (error === scanLimit || error.name === 'AbortError') return { entries, truncated: true };
    throw new Failure(415, 'The archive directory could not be read.', 'file_preview_unsupported');
  }
}

export function validArchiveEntry(name) {
  return typeof name === 'string' && archivePath(name, false) === name;
}

function entryTooLarge() {
  return new Failure(413, 'The archive entry exceeds the preview limit.');
}

async function readEntryBytes(stream, limit) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > limit) throw entryTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

export async function readArchiveEntry(file, format, name, limit) {
  let content;
  const unsupported = () => new Failure(415, 'The archive entry cannot be previewed.', 'file_preview_unsupported');
  try {
    if (format === 'zip') {
      const signal = AbortSignal.timeout(5000);
      await scanZip(file, async (entry, archive) => {
        signal.throwIfAborted();
        if (archivePath(entry.fileName, entry.fileName.endsWith('/')) !== name) return;
        const type = (entry.externalFileAttributes >>> 16) & 0o170000;
        if ((type && type !== 0o100000) || (entry.externalFileAttributes & 0x10)) throw unsupported();
        if (entry.uncompressedSize > limit || entry.compressedSize > 2 * limit) throw entryTooLarge();
        const stream = addAbortSignal(signal, await archive.openReadStreamPromise(entry));
        content = await readEntryBytes(stream, limit);
        return true;
      });
    } else {
      await scanTar(file, format, async (header, entry) => {
        if (archivePath(header.name, header.type === 'directory') !== name) return;
        if (header.type !== 'file') throw unsupported();
        if (header.size > limit) throw entryTooLarge();
        content = await readEntryBytes(entry, limit);
        return true;
      });
    }
  } catch (error) {
    if (error instanceof Failure) throw error;
    if (error === scanLimit || ['AbortError', 'TimeoutError'].includes(error.name)) throw entryTooLarge();
    throw unsupported();
  }
  if (!content) throw new Failure(404, 'The archive entry is unavailable.', 'archive_entry_missing');
  return content;
}
