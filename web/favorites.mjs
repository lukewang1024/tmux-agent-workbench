import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { favoriteNameLimit, favoriteURL } from './public/favorite-url.js';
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
    const url = favoriteURL(input?.url);
    if (!url) throw new Failure(400, 'Enter a valid HTTP or HTTPS link.', 'invalid_favorite_url');
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if ((input.name !== undefined && typeof input.name !== 'string')
        || name.length > favoriteNameLimit || /[\x00-\x1f\x7f]/.test(name)) {
      throw new Failure(400, 'Enter a valid link name.', 'invalid_favorite_name');
    }
    const snapshot = this.read();
    if (snapshot.links.some((link) => link.url === url.href)) return { ...snapshot, added: false };
    if (snapshot.links.length >= maxFavorites) throw new Failure(409, 'The favorites list is full.', 'favorites_full');
    const link = { id: randomUUID(), url: url.href, name: name || url.hostname };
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
