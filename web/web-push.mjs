import { ECDH } from 'node:crypto';
import { join } from 'node:path';
import webPush from 'web-push';
import { limitCompletionSummary } from './completion-summary.mjs';
import { hasThread } from './history.mjs';
import { completionHref } from './public/push-route.js';
import { Failure, hash, readJson, writeJson } from './state.mjs';

const windowsPushHost = /^[a-z0-9-]+\.notify\.windows\.com$/;
const registrationLimit = 32;
const interval = 3000;
const maxAge = 5 * 60_000;
const clockSkew = 30_000;
const completionKey = (node, event) => hash(JSON.stringify([node, event]));
const completionPattern = /^[0-9a-f-]{36}\.\d{1,20}$/;
const devicePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const loopbackPushOwner = 'loopback';

function sharedSummary(read) {
  let task;
  return () => task ??= new Promise((resolve) => {
    const timeout = setTimeout(resolve, 2500);
    Promise.resolve().then(read).then(limitCompletionSummary).catch(() => undefined).then((summary) => {
      clearTimeout(timeout);
      resolve(summary);
    });
  });
}

function validEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 4096) return false;
  let url;
  try { url = new URL(endpoint); } catch { return false; }
  if (url.href !== endpoint || url.protocol !== 'https:' || url.username || url.password
      || url.port || endpoint.includes('#')) return false;
  const { hostname, pathname, search } = url;
  // Restrict dispatch to browser push services and their subscription paths.
  if (hostname === 'fcm.googleapis.com') return /^\/(?:fcm\/send|wp)\/[^/]+$/.test(pathname) && !search;
  if (hostname === 'updates.push.services.mozilla.com') return /^\/wpush\/v[12]\/[^/]+$/.test(pathname) && !search;
  if (/^[a-z0-9-]+\.push\.apple\.com$/.test(hostname)) return /^\/[^/]+$/.test(pathname) && !search;
  const query = new URLSearchParams(search);
  return windowsPushHost.test(hostname) && /^\/w\/?$/.test(pathname)
    && query.size === 1 && Boolean(query.get('token'));
}

function keyOfSize(value, size) {
  if (typeof value !== 'string' || value.length !== Math.ceil(size * 4 / 3)) return false;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === size && bytes.toString('base64url') === value;
}

function validPublicKey(value) {
  if (!keyOfSize(value, 65) || Buffer.from(value, 'base64url')[0] !== 4) return false;
  try { ECDH.convertKey(Buffer.from(value, 'base64url'), 'prime256v1'); } catch { return false; }
  return true;
}

function validateSubscription(input, now) {
  const { endpoint, expirationTime = null, keys } = input || {};
  if (!validEndpoint(endpoint)) throw new Failure(400, 'Unsupported browser push service.', 'push-endpoint');
  if (!validPublicKey(keys?.p256dh) || !keyOfSize(keys?.auth, 16)
      || (expirationTime !== null && (!Number.isSafeInteger(expirationTime) || expirationTime <= now))) {
    throw new Failure(400, 'Invalid push subscription.', 'push-subscription');
  }
  return { endpoint, expirationTime, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

function validDevice(device) {
  return typeof device === 'string' && devicePattern.test(device);
}

export class CompletionPush {
  #timer;
  #checking = false;
  #stop = new AbortController();
  #lastWarning = 0;

  constructor(directory, origin, { request = fetch } = {}) {
    this.path = join(directory, 'web-push-' + hash(origin.origin) + '.json');
    this.subject = origin.protocol === 'https:' && !['localhost', '127.0.0.1'].includes(origin.hostname)
      ? origin.origin : 'https://github.com/lukewang1024/tmux-agent-workbench';
    this.request = request;
  }

  #read() {
    return readJson(this.path, { devices: {}, sent: {} });
  }

  #save(state) {
    writeJson(this.path, state);
  }

  status(owner, device) {
    const state = this.#read();
    if (!state.vapid) this.#save({ ...state, vapid: webPush.generateVAPIDKeys() });
    const record = validDevice(device) ? state.devices[device] : null;
    const enabled = record?.owner === owner && (!record.subscription.expirationTime
      || record.subscription.expirationTime > Date.now());
    return { publicKey: this.#read().vapid.publicKey, enabled: Boolean(enabled),
      ...(enabled && { endpointId: hash(record.subscription.endpoint), includeSummary: record.includeSummary === true }) };
  }

  subscribe(owner, device, input) {
    if (!validDevice(device)) throw new Failure(400, 'Invalid push device.', 'push-subscription');
    const now = Date.now();
    const subscription = validateSubscription(input, now);
    const state = this.#read();
    const devices = Object.fromEntries(Object.entries(state.devices).filter(([, record]) =>
      !record.subscription.expirationTime || record.subscription.expirationTime > now));
    const existing = Object.entries(devices).find(([, record]) => record.subscription.endpoint === subscription.endpoint);
    if ((devices[device] && devices[device].owner !== owner) || (existing && existing[1].owner !== owner)) {
      throw new Failure(409, 'Push subscription belongs to a different sign-in.', 'push-owner');
    }
    if (existing?.[0] === device && JSON.stringify(existing[1].subscription) === JSON.stringify(subscription)) {
      return this.status(owner, device);
    }
    if (existing && existing[0] !== device) delete devices[existing[0]];
    if (!devices[device] && Object.keys(devices).length >= registrationLimit) {
      throw new Failure(409, 'Too many devices have push enabled.', 'push-limit');
    }
    devices[device] = { owner, subscription, enabledAt: existing?.[1].enabledAt ?? now,
      ...(existing?.[0] === device && existing[1].includeSummary === true && { includeSummary: true }) };
    this.#save({ ...state, devices, vapid: state.vapid || webPush.generateVAPIDKeys() });
    return this.status(owner, device);
  }

  setSummary(owner, device, includeSummary) {
    if (!validDevice(device) || typeof includeSummary !== 'boolean') {
      throw new Failure(400, 'Invalid push preference.', 'push-subscription');
    }
    const state = this.#read();
    const record = state.devices[device];
    if (!record || record.owner !== owner || (record.subscription.expirationTime && record.subscription.expirationTime <= Date.now())) {
      throw new Failure(409, 'Enable background notifications on this device first.', 'push-subscription');
    }
    if (includeSummary !== (record.includeSummary === true)) {
      this.#save({ ...state, devices: { ...state.devices, [device]: { ...record, includeSummary } } });
    }
    return { includeSummary };
  }

  remove(owner, device) {
    if (!validDevice(device)) return;
    const state = this.#read();
    if (state.devices[device]?.owner === owner) this.#remove(device);
  }

  #remove(device) {
    const state = this.#read();
    const devices = { ...state.devices };
    delete devices[device];
    this.#save({ ...state, devices });
  }

  start(readCatalogs, readOwners, titleFor, readSummary) {
    const check = async () => {
      if (this.#checking) return;
      this.#checking = true;
      try {
        if (!Object.keys(this.#read().devices).length) return;
        const owners = readOwners();
        const state = this.#read();
        const devices = Object.fromEntries(Object.entries(state.devices).filter(([, { owner, subscription }]) =>
          owners.has(owner) && (!subscription.expirationTime || subscription.expirationTime > Date.now())
          && validEndpoint(subscription.endpoint)));
        if (Object.keys(devices).length !== Object.keys(state.devices).length) this.#save({ ...state, devices });
        if (!Object.keys(devices).length) return;
        const now = Date.now();
        const after = Math.max(now - maxAge, Math.min(...Object.values(devices).map(({ enabledAt }) => enabledAt)));
        const pending = (node, events) => events.some((event) => typeof event === 'string' && completionPattern.test(event)
          && !(state.sent[completionKey(node, event)] > now));
        const { nodes } = await readCatalogs(after, pending);
        if (!this.#stop.signal.aborted) await this.#dispatch(nodes, readOwners, titleFor, readSummary);
      } catch {
        this.#warn('could not check for Agent completions');
      } finally { this.#checking = false; }
    };
    this.#timer = setInterval(check, interval);
  }

  close() {
    clearInterval(this.#timer);
    this.#stop.abort();
  }

  async #dispatch(nodes, readOwners, titleFor, readSummary) {
    const state = this.#read();
    const now = Date.now();
    const sent = Object.fromEntries(Object.entries(state.sent).filter(([, until]) => until > now));
    const jobs = [];
    const grants = readOwners();
    const allowed = (grant, node) => grant?.role === 'owner' || grant?.nodes.includes(node);
    for (const node of nodes) {
      if (node.state !== 'online' || !node.snapshotAvailable) continue;
      for (const agent of node.agents || []) {
        const { completion, completionAt } = agent;
        if (agent.state !== 'done' || agent.exited || agent.stale || typeof completion !== 'string'
            || !completionPattern.test(completion) || !Number.isSafeInteger(completionAt)
            || completionAt <= now - maxAge || completionAt > now + clockSkew) continue;
        const url = completionHref(node.id, agent);
        if (!url) continue;
        const key = completionKey(node.id, completion);
        if (Object.hasOwn(sent, key)) continue;
        const devices = Object.entries(state.devices).filter(([, record]) =>
          record.enabledAt < completionAt && allowed(grants.get(record.owner), node.id));
        if (!devices.length) continue;
        sent[key] = completionAt + maxAge;
        const label = typeof agent.title === 'string' && agent.title.trim() ? agent.title.trim() : agent.id;
        const message = { title: titleFor([...label].slice(0, 120).join('')), url };
        const summary = agent.kind === 'codex' && hasThread(agent.thread)
          ? sharedSummary(() => readSummary(node.id, agent)) : null;
        for (const [device, record] of devices) jobs.push({ device, record, message, summary, node: node.id });
      }
    }
    // Claim the exact completion before submitting it. A timeout can occur after
    // the provider accepts the request, so repeating it could duplicate an alert.
    if (jobs.length || Object.keys(sent).length !== Object.keys(state.sent).length) this.#save({ ...state, sent });
    for (let index = 0; index < jobs.length && !this.#stop.signal.aborted; index += 8) {
      const owners = readOwners();
      await Promise.all(jobs.slice(index, index + 8).filter(({ record, node }) => allowed(owners.get(record.owner), node))
        .map((job) => this.#send(job, () => allowed(readOwners().get(job.record.owner), job.node))));
    }
  }

  async #send({ device, record, message, summary }, authorized) {
    const { owner, subscription } = record;
    const current = () => {
      const active = this.#read().devices[device];
      if (active?.owner === owner && active.enabledAt === record.enabledAt
          && JSON.stringify(active.subscription) === JSON.stringify(subscription)
          && (!subscription.expirationTime || subscription.expirationTime > Date.now())) return active;
    };
    const deviceAtStart = current();
    if (!deviceAtStart) return;
    try {
      const excerpt = summary && deviceAtStart.includeSummary === true ? await summary() : undefined;
      const active = current();
      if (!active || !authorized() || this.#stop.signal.aborted) return;
      const payload = JSON.stringify({ ...message, ...(excerpt && active.includeSummary === true && { body: excerpt }) });
      const { endpoint, method, headers, body } = webPush.generateRequestDetails(subscription, payload, {
        TTL: maxAge / 1000, vapidDetails: { subject: this.subject, ...this.#read().vapid },
      });
      if (windowsPushHost.test(new URL(endpoint).hostname)) {
        headers['X-WNS-Type'] = 'wns/raw';
        headers['Content-Type'] = 'application/octet-stream';
      }
      const signal = AbortSignal.any([this.#stop.signal, AbortSignal.timeout(5000)]);
      const response = await this.request(endpoint, { method, headers, body, signal, redirect: 'error' });
      if ([404, 410].includes(response.status) && current()) this.#remove(device);
      else if (!response.ok) this.#warn('provider returned HTTP ' + response.status);
      await response.body?.cancel();
    } catch {
      if (!this.#stop.signal.aborted) this.#warn('could not send an encrypted notification');
    }
  }

  #warn(message) {
    if (Date.now() - this.#lastWarning < 60_000) return;
    this.#lastWarning = Date.now();
    console.warn('Workbench Web Push: ' + message + '.');
  }
}
