import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { favoriteNameLimit, favoriteURL, validFavoriteFile } from './public/favorite-url.js';
import { validArchiveEntry } from './archive-preview.mjs';
import { Failure, readJson, writeJson } from './state.mjs';

const maxFavorites = 200;

export class Favorites {
  constructor(directory) {
    this.path = join(directory, 'favorites.json');
  }

  read() {
    return readJson(this.path, { revision: 0, links: [] });
  }

  add(input) {
    const url = input?.kind === 'file' ? null : favoriteURL(input?.url);
    const file = input?.kind === 'file' && validFavoriteFile(input.path, input.node, input.line)
      && (input.entry === undefined || validArchiveEntry(input.entry))
      ? { kind: 'file', node: input.node, path: input.path, ...(input.line && { line: input.line }),
        ...(input.entry && { entry: input.entry }) } : null;
    if (!url && !file) {
      throw new Failure(400, 'Enter a valid link or absolute file path.', 'invalid_favorite_url');
    }
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if ((input.name !== undefined && typeof input.name !== 'string')
        || name.length > favoriteNameLimit || /[\x00-\x1f\x7f]/.test(name)) {
      throw new Failure(400, 'Enter a valid link name.', 'invalid_favorite_name');
    }
    const snapshot = this.read();
    if (snapshot.links.some((link) => url ? link.url === url.href
      : link.kind === 'file' && link.node === file.node && link.path === file.path
        && link.line === input.line && link.entry === input.entry)) {
      return { ...snapshot, added: false };
    }
    if (snapshot.links.length >= maxFavorites) throw new Failure(409, 'The favorites list is full.', 'favorites_full');
    const link = url ? { id: randomUUID(), url: url.href, name: name || url.hostname }
      : { id: randomUUID(), ...file, name: name || (file.entry || file.path).split('/').at(-1) || file.path };
    return { ...this.#save(snapshot, [link, ...snapshot.links]), added: true };
  }

  remove(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) {
      throw new Failure(400, 'Invalid favorite link.');
    }
    const snapshot = this.read();
    const links = snapshot.links.filter((link) => link.id !== id);
    return links.length === snapshot.links.length ? snapshot : this.#save(snapshot, links);
  }

  #save(snapshot, links) {
    // A single local, synchronous read/modify/write keeps concurrent requests
    // on this gateway from clobbering each other.
    const next = { revision: snapshot.revision + 1, links };
    writeJson(this.path, next);
    return next;
  }
}
