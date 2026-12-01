import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { timingSafeEqual } from 'node:crypto';
import { ownerGrant } from './access-policy.mjs';
import { Failure, hash, isSecret, secret } from './state.mjs';

const CHALLENGE_AGE = 2 * 60_000;
const SESSION_IDLE = 30 * 60_000;
const SESSION_AGE = 12 * 60 * 60_000;

export class Auth {
  pending = new Map();
  sessions = new Map();
  limits = new Map();

  constructor(store, origin) {
    this.store = store;
    this.origin = origin.origin;
    this.rpID = origin.hostname.startsWith('[') ? 'localhost' : origin.hostname;
    this.secure = origin.protocol === 'https:';
    this.cookie = this.secure ? '__Host-workbench' : 'workbench-local';
    const credentials = new Map(store.keys().map((credential) => [credential.id, credential]));
    const records = store.sessions(this.origin);
    const now = Date.now();
    if (Array.isArray(records)) {
      for (const entry of records) {
        if (!Array.isArray(entry)) continue;
        const [key, session] = entry;
        const credential = credentials.get(session?.credentialId);
        if (typeof key === 'string' && /^[0-9a-f]{64}$/.test(key) && credential
            && this.#activeSession(session, now) && session.binding === credential.sessionBinding) {
          this.sessions.set(key, session);
        }
      }
    }
  }

  persistSessions() {
    this.store.writeSessions(this.origin, [...this.sessions]);
  }

  endSession(key) {
    if (this.sessions.delete(key)) this.persistSessions();
  }

  writeOrigin(request) {
    if (request.headers.origin !== this.origin) throw new Failure(403, 'Unexpected request origin.');
  }

  throttle(request) {
    const ip = request.socket.remoteAddress;
    for (const [key, maximum] of [[ip, 35], ['all', 180]]) {
      const now = Date.now();
      const limit = this.limits.get(key);
      if (!limit || limit.until <= now) this.limits.set(key, { count: 1, until: now + 60_000 });
      else if (++limit.count > maximum) throw new Failure(429, 'Too many authentication attempts. Try again in a minute.');
    }
  }

  cleanup() {
    const now = Date.now();
    for (const [key, record] of this.pending) if (record.until <= now) this.pending.delete(key);
    const before = this.sessions.size;
    for (const [key, session] of this.sessions) if (session.until <= now || session.idle <= now) this.sessions.delete(key);
    if (this.sessions.size !== before) this.persistSessions();
    for (const [key, limit] of this.limits) if (limit.until <= now) this.limits.delete(key);
  }

  session(request, touch = true) {
    const token = request.headers.cookie?.split(/;\s*/).find((value) => value.startsWith(this.cookie + '='))?.slice(this.cookie.length + 1);
    const key = token ? hash(token) : null;
    const session = key ? this.sessions.get(key) : null;
    if (!session || !this.valid(key)) return null;
    if (touch) {
      session.idle = Math.min(Date.now() + SESSION_IDLE, session.until);
      this.persistSessions();
    }
    return key;
  }

  valid(key) {
    return Boolean(this.authorization(key));
  }

  #activeSession(session, now) {
    return session && Number.isSafeInteger(session.until) && Number.isSafeInteger(session.idle)
      && session.until > now && session.idle > now;
  }

  authorization(key) {
    return this.#authorization(key);
  }

  #authorization(key, keys) {
    const session = this.sessions.get(key);
    if (!this.#activeSession(session, Date.now())) return null;
    const credential = (keys ?? this.store.keys()).find(({ id }) => id === session.credentialId);
    if (!credential || session.binding !== credential.sessionBinding) return null;
    const authorization = this.store.credentialAuthorization(credential);
    return authorization ? { credentialId: credential.id, ...authorization } : null;
  }

  #requireOwner(key, keys) {
    const authorization = this.#authorization(key, keys);
    if (!authorization) throw new Failure(401, 'Sign in again.');
    if (authorization.role !== 'owner') throw new Failure(403, 'A Workbench owner must manage passkeys.');
  }

  cookieHeader(value, expires = false) {
    return this.cookie + '=' + value + '; Path=/; HttpOnly; SameSite=Strict'
      + (this.secure ? '; Secure' : '') + '; Max-Age=' + (expires ? '0' : SESSION_AGE / 1000);
  }

  issueSession(credentialId) {
    const credential = this.store.keys().find(({ id }) => id === credentialId);
    if (!this.store.credentialAuthorization(credential)) throw new Failure(403, 'Passkey verification failed.');
    const token = secret();
    const now = Date.now();
    this.sessions.set(hash(token), {
      credentialId, binding: credential.sessionBinding,
      idle: now + SESSION_IDLE, until: now + SESSION_AGE,
    });
    this.persistSessions();
    return this.cookieHeader(token);
  }

  issuePending(kind, extra = {}) {
    this.cleanup();
    const ticket = secret();
    this.pending.set(hash(ticket), { kind, until: Date.now() + CHALLENGE_AGE, ...extra });
    return ticket;
  }

  challenge(kind, options, extra = {}) {
    return { ticket: this.issuePending(kind, { challenge: options.challenge, ...extra }), options };
  }

  take(ticket, kind) {
    if (typeof ticket !== 'string' || ticket.length !== 43) throw new Failure(400, 'Invalid authentication challenge.');
    const key = hash(ticket);
    const record = this.pending.get(key);
    this.pending.delete(key);
    if (record?.kind !== kind || record.until <= Date.now()) {
      throw new Failure(400, 'Authentication challenge has expired.');
    }
    return record;
  }

  async registrationOptions(request, { invite, label }) {
    const session = this.session(request);
    if (session) this.#requireOwner(session);
    const invitation = invite ?? null;
    if (!session || invitation !== null) this.store.invitation(invitation, 'passkey');
    const excludeCredentials = invitation === null
      ? this.store.keys().map(({ id, transports }) => ({ id, transports }))
      : [];
    // Invited devices receive a separate WebAuthn user handle since they cannot list existing credentials.
    const account = invitation === null ? 'workbench-owner' : 'invite:' + invitation;
    const options = await generateRegistrationOptions({
      rpName: 'Workbench Web',
      rpID: this.rpID,
      userName: invitation === null ? 'workbench-owner' : 'workbench',
      userID: Buffer.from(hash(this.rpID + ':' + account), 'hex'),
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials,
    });
    if (session) this.#requireOwner(session);
    return this.challenge('register', options, {
      invite: invitation,
      session,
      label: typeof label === 'string' && label.trim() ? label.trim().slice(0, 64) : 'Passkey',
    });
  }

  async register(request, { ticket, response }) {
    const pending = this.take(ticket, 'register');
    const session = this.session(request);
    if (session) this.#requireOwner(session);
    if (pending.session !== session) throw new Failure(401, 'Sign in again.');
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge: pending.challenge,
        expectedOrigin: this.origin,
        expectedRPID: this.rpID,
        requireUserVerification: true,
      });
    } catch {
      throw new Failure(403, 'Passkey registration failed.');
    }
    if (!verification.verified) throw new Failure(403, 'Passkey registration failed.');
    const { credential } = verification.registrationInfo;
    const keys = this.store.keys();
    // Verification yields to other requests, so check the current owner before writing.
    if (pending.session) this.#requireOwner(pending.session, keys);
    if (keys.some(({ id }) => id === credential.id)) throw new Failure(409, 'This passkey is already registered.');
    const grant = pending.invite === null ? ownerGrant : this.store.invitation(pending.invite, 'passkey', true).grant;
    keys.push({
      id: credential.id, publicKey: Buffer.from(credential.publicKey).toString('base64url'),
      counter: credential.counter, transports: credential.transports,
      grant, authorizationVersion: secret(), sessionBinding: secret(),
      label: pending.label, created: Date.now(),
    });
    this.store.writeKeys(keys);
    return pending.session ? null : this.issueSession(credential.id);
  }

  async authenticationOptions(browserTicket) {
    if (browserTicket !== undefined) this.take(browserTicket, 'browser-sign-in');
    const options = await generateAuthenticationOptions({ rpID: this.rpID, userVerification: 'required' });
    return this.challenge('login', options);
  }

  async login({ ticket, response }) {
    const pending = this.take(ticket, 'login');
    const stored = this.store.keys().find((key) => key.id === response?.id);
    if (!this.store.credentialAuthorization(stored)) throw new Failure(403, 'Passkey verification failed.');
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: pending.challenge,
        expectedOrigin: this.origin,
        expectedRPID: this.rpID,
        requireUserVerification: true,
        credential: { ...stored, publicKey: new Uint8Array(Buffer.from(stored.publicKey, 'base64url')) },
      });
    } catch {
      throw new Failure(403, 'Passkey verification failed.');
    }
    const keys = this.store.keys();
    const current = keys.find((key) => key.id === stored.id);
    if (!verification.verified || !this.store.credentialAuthorization(current)
        || current.counter !== stored.counter || current.publicKey !== stored.publicKey
        || current.sessionBinding !== stored.sessionBinding) {
      throw new Failure(403, 'Passkey verification failed.');
    }
    current.counter = verification.authenticationInfo.newCounter;
    this.store.writeKeys(keys);
    return this.issueSession(current.id);
  }

  #passkeyDetails(credential) {
    const { id, label, created } = credential;
    const authorization = this.store.credentialAuthorization(credential);
    return { id, label, created, ...(authorization ?? { role: null, nodes: [], version: null }) };
  }

  passkeys(key) {
    const keys = this.store.keys();
    this.#requireOwner(key, keys);
    return keys.map((credential) => this.#passkeyDetails(credential));
  }

  issuePasskeyInvitation(key, grant) {
    this.#requireOwner(key);
    return this.store.issuePasskeyLink(this.origin, grant);
  }

  #requireAnotherOwner(keys, target) {
    if (this.store.credentialAuthorization(target)?.role === 'owner'
        && !keys.some((credential) => credential.id !== target.id && this.store.credentialAuthorization(credential)?.role === 'owner')) {
      throw new Failure(409, 'Keep at least one owner passkey.');
    }
  }

  updateGrant(key, id, grant) {
    const keys = this.store.keys();
    this.#requireOwner(key, keys);
    const target = keys.find((credential) => credential.id === id);
    if (!target) throw new Failure(404, 'Passkey not found.');
    const normalized = this.store.validateGrant(grant);
    if (normalized.role !== 'owner') this.#requireAnotherOwner(keys, target);
    target.grant = normalized;
    target.authorizationVersion = secret();
    this.store.writeKeys(keys);
    return this.#passkeyDetails(target);
  }

  revoke(key, id) {
    const keys = this.store.keys();
    this.#requireOwner(key, keys);
    const target = keys.find((credential) => credential.id === id);
    if (!target) throw new Failure(404, 'Passkey not found.');
    this.#requireAnotherOwner(keys, target);
    const kept = keys.filter((credential) => credential.id !== id);
    this.store.writeKeys(kept);
    const before = this.sessions.size;
    for (const [key, session] of this.sessions) if (session.credentialId === id) this.sessions.delete(key);
    if (this.sessions.size !== before) this.persistSessions();
  }
}

export function sameSecret(digest, token) {
  if (!isSecret(token)) return false;
  return timingSafeEqual(Buffer.from(digest, 'hex'), Buffer.from(hash(token), 'hex'));
}
