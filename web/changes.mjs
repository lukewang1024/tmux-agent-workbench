// One watcher per gateway, independent of the number of browser tabs.
// A WAL write can precede COMMIT, or be maintenance. Publish only committed
// revision changes, coalesce bursts, and periodically recover missed events.
import { watch } from 'node:fs';
import { join, dirname } from 'node:path';
import { boardVersion, document, activityVersion } from './state-db.mjs';

export class Changes {
  #clients = new Map();
  #timer;
  #watch;
  #heartbeat;
  #previous;

  constructor(board, invalidate, socket) {
    this.socket = socket;
    this.board = board;
    this.invalidate = invalidate;
    this.available = Boolean(board && document(join(board, 'tasks.json')));
  }

  #read() {
    return [boardVersion(this.board), activityVersion(this.board, this.socket)];
  }

  #notify(heartbeat = false) {
    try {
      const next = this.#read();
      const kind = next[0] !== this.#previous[0] ? 'board' : next[1] !== this.#previous[1] ? 'live' : null;
      this.#previous = next;
      if (kind) this.invalidate(kind);
      if (!kind && !heartbeat) return;
      for (const [res, check] of this.#clients) {
        try {
          check();
          if (!res.write(kind ? 'data: ' + kind + '\n\n' : ': keepalive\n\n')) res.end();
        } catch { res.end(); }
      }
    } catch { this.close(); }
  }

  subscribe(res, check) {
    if (!this.available || this.#clients.size >= 64) return res.writeHead(204).end();
    if (!this.#clients.size) {
      this.#previous = this.#read();
      try {
        this.#watch = watch(join(dirname(this.board), 'sqlite-v1'), { persistent: false }, (_, file) => {
          if (file && !['state.sqlite', 'state.sqlite-wal'].includes(file)) return;
          this.#timer ??= setTimeout(() => {
            this.#timer = undefined;
            this.#notify();
          }, 90).unref();
        });
        this.#watch.on('error', () => this.close());
      } catch { return res.writeHead(204).end(); }
      this.#heartbeat = setInterval(() => this.#notify(true), 10_000).unref();
    }
    this.#clients.set(res, check);
    res.once('close', () => {
      this.#clients.delete(res);
      if (!this.#clients.size) this.close();
    });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.write(': connected\n\n');
  }

  close() {
    this.#watch?.close();
    clearTimeout(this.#timer);
    this.#timer = undefined;
    clearInterval(this.#heartbeat);
    for (const res of this.#clients.keys()) res.end();
    this.#clients.clear();
  }
}
