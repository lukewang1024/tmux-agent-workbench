import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { archiveFormat, readArchiveDirectory, readArchiveEntry, validArchiveEntry } from './archive-preview.mjs';
import { Failure } from './state.mjs';

// Base64 stays within the registered node connection's reply limit.
const maxBytes = 768 * 1024;
const maxDownloadBytes = 64 * 1024 * 1024;
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const htmlExtension = /\.html?$/i;

function inside(root, path) {
  const suffix = relative(root, path);
  return suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix);
}

export function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(png)) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (/^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
}

function fileType(filename, bytes) {
  const image = imageType(bytes);
  if (image) return image;
  try {
    if (bytes.includes(0)) throw new Error();
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Failure(415, 'Preview supports UTF-8 text and PNG, JPEG, GIF, or WebP images.', 'file_preview_unsupported');
  }
  if (/\.svg$/i.test(filename)) return 'image/svg+xml';
  if (htmlExtension.test(filename)) return 'text/html';
  return /\.(?:md|markdown)$/i.test(filename) ? 'text/markdown' : 'text/plain';
}

function validPath(path) {
  return typeof path === 'string' && path.length > 0 && path.length <= 8192 && !/[\x00-\x1f\x7f]/.test(path);
}

export function validAbsolutePreviewPath(path) {
  return validPath(path) && /^\/[^/]/.test(path) && !path.includes('\\');
}

export function validRelativePreviewPath(path) {
  return validPath(path) && !isAbsolute(path) && !path.includes('\\');
}

function fileVersion({ dev, ino, size, mtimeMs, ctimeMs }) {
  return [dev, ino, size, mtimeMs, ctimeMs].join(':');
}

export async function readWorkspaceFile(path, cwd, {
  repository = cwd, additionalRoots = [], allowOutsideWorkspace = false, htmlImage, archiveEntry, archiveVersion, download,
} = {}) {
  if (!validPath(path) || htmlImage !== undefined && (!validPath(htmlImage) || isAbsolute(htmlImage))) {
    throw new Failure(400, 'Invalid file path.');
  }
  if (archiveEntry !== undefined && (htmlImage !== undefined || download || !validArchiveEntry(archiveEntry)
      || typeof archiveVersion !== 'string' || !archiveVersion || archiveVersion.length > 256)) {
    throw new Failure(400, 'Invalid archive entry.');
  }
  if (download && (!Number.isSafeInteger(download.offset) || download.offset < 0
      || (download.offset > 0 && (typeof download.version !== 'string' || !download.version || download.version.length > 256)))) {
    throw new Failure(400, 'Invalid file download position.');
  }
  const outside = () => new Failure(403, 'This file is outside the Agent workspace.', 'file_preview_outside');
  const missing = () => new Failure(404, 'The linked file is unavailable on the Agent machine.');
  try {
    let permitted;
    if (!allowOutsideWorkspace) {
      const directory = await realpath(cwd);
      const checkout = await realpath(repository).catch(() => directory);
      const root = inside(checkout, directory) ? checkout : directory;
      permitted = [root, ...await Promise.all(additionalRoots.map((path) => realpath(path).catch(() => null)))];
    }
    let imageRoot;
    const allowed = (path) => (!imageRoot || inside(imageRoot, path)) && (!permitted || permitted.some((root) => root && inside(root, path)));
    let requested = resolve(cwd, path);
    if (htmlImage !== undefined) {
      // The preview may only load raster images alongside an authorized HTML document.
      const document = await realpath(requested);
      if (!allowed(document)) throw outside();
      if (!htmlExtension.test(document) || !(await stat(document)).isFile()) throw missing();
      imageRoot = dirname(document);
      requested = resolve(imageRoot, htmlImage);
      if (!inside(imageRoot, requested)) throw outside();
    }
    const canonical = await realpath(requested);
    if (!allowed(canonical)) throw outside();
    if (!(await stat(canonical)).isFile()) throw new Failure(415, 'Preview requires a regular file.');
    const file = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const initial = await file.stat();
      if (!initial.isFile()) throw new Failure(415, 'Preview requires a regular file.');
      const format = !download && htmlImage === undefined ? archiveFormat(canonical) : undefined;
      if (archiveEntry !== undefined && !format) throw new Failure(415, 'The file is not a supported archive.', 'file_preview_unsupported');
      if (download && initial.size > maxDownloadBytes) throw new Failure(413, 'This file exceeds the 64 MiB download limit.');
      if (!download && !format && initial.size > maxBytes) throw new Failure(413, 'The linked file is too large to preview.');
      const current = await realpath(requested);
      if (!allowed(current)) throw outside();
      const target = await stat(current);
      if (target.dev !== initial.dev || target.ino !== initial.ino) throw missing();
      const version = download ? fileVersion(initial) : null;
      const offset = download?.offset ?? 0;
      const changed = () => new Failure(409, 'The linked file changed. Try opening it again.');
      if (format) {
        const version = fileVersion(initial);
        const archiveChanged = () => new Failure(409, 'The archive changed. Reopen it to see the latest files.', 'archive_changed');
        if (archiveEntry !== undefined) {
          if (archiveVersion !== version) throw archiveChanged();
          const bytes = await readArchiveEntry(file, format, archiveEntry, maxBytes);
          if (fileVersion(await file.stat()) !== version) throw archiveChanged();
          return { path: current, entry: archiveEntry, name: basename(archiveEntry),
            mime: fileType(archiveEntry, bytes), content: bytes.toString('base64') };
        }
        const archive = await readArchiveDirectory(file, format);
        if (fileVersion(await file.stat()) !== version) throw archiveChanged();
        return { path: current, name: basename(current), archive: { ...archive, version } };
      }
      if (download && (offset > initial.size || (offset > 0 && download.version !== version))) throw changed();
      const buffer = Buffer.alloc(download ? Math.min(maxBytes, initial.size - offset) : initial.size + 1);
      let read = 0;
      while (read < buffer.length) {
        const { bytesRead } = await file.read(buffer, read, buffer.length - read, offset + read);
        if (!bytesRead) break;
        read += bytesRead;
      }
      if (download) {
        if (read !== buffer.length || fileVersion(await file.stat()) !== version) throw changed();
        return { name: basename(current), size: initial.size, version, content: buffer.toString('base64') };
      }
      if (read > initial.size) throw changed();
      const bytes = buffer.subarray(0, read);
      const mime = htmlImage === undefined ? fileType(current, bytes) : imageType(bytes);
      if (!mime) throw new Failure(415, 'HTML preview requires a supported raster image.');
      return { path: current, name: basename(current), mime, content: bytes.toString('base64') };
    } finally { await file.close(); }
  } catch (error) {
    if (error instanceof Failure) throw error;
    if (['EACCES', 'EPERM'].includes(error.code)) {
      throw new Failure(403, 'The linked file could not be read.', 'file_preview_access_denied');
    }
    throw missing();
  }
}
