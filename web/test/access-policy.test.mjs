import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { Auth } from '../auth.mjs';
import { hash, readJson, secret, Store, writeJson } from '../state.mjs';

const origin = new URL('https://workbench.example.test');
const anonymous = { headers: {} };
const owner = { role: 'owner', nodes: [] };
const viewer = { role: 'viewer', nodes: ['local'] };

async function fixture(t, keys = []) {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-grants-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(directory);
  store.writeKeys(keys);
  const auth = new Auth(store, origin);
  return { auth, store };
}

function request(cookieHeader) {
  return { headers: { cookie: cookieHeader.split(';')[0] } };
}

function passkey(auth, id) {
  const browser = request(auth.issueSession(id));
  return { browser, session: auth.session(browser, false) };
}

function invitationToken({ url }) {
  return new URLSearchParams(new URL(url).hash.slice(1)).get('invite');
}

function authenticator() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const credentialKey = isoCBOR.encode(new Map([
    [1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')],
  ]));
  const idBytes = randomBytes(32);
  const id = idBytes.toString('base64url');
  const credential = { id, rawId: id, type: 'public-key' };
  const clientData = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin: origin.origin }));
  const authData = (flags, counter = 0) => {
    const data = Buffer.alloc(37);
    Buffer.from(hash(origin.hostname), 'hex').copy(data);
    data[32] = flags;
    data.writeUInt32BE(counter, 33);
    return data;
  };
  return {
    id,
    registration(challenge) {
      const attestationObject = isoCBOR.encode(new Map([
        ['fmt', 'none'], ['attStmt', new Map()],
        // User presence, verification and attested credential data.
        ['authData', Buffer.concat([authData(0x45), Buffer.alloc(16), Buffer.from([0, idBytes.length]), idBytes, credentialKey])],
      ]));
      return { ...credential, response: {
        attestationObject: Buffer.from(attestationObject).toString('base64url'),
        clientDataJSON: clientData('webauthn.create', challenge).toString('base64url'),
      } };
    },
    assertion(challenge, counter) {
      const data = authData(0x05, counter);
      const client = clientData('webauthn.get', challenge);
      const signature = sign('sha256', Buffer.concat([data, Buffer.from(hash(client), 'hex')]), privateKey);
      return { ...credential, response: {
        authenticatorData: data.toString('base64url'), clientDataJSON: client.toString('base64url'),
        signature: signature.toString('base64url'),
      } };
    },
  };
}

test('Passkey invitations persist validated grants and deny unresolved or malformed scopes', async (t) => {
  const { store } = await fixture(t);
  store.enroll(store.issue('node', 'paired-1'));
  const operator = { role: 'operator', nodes: ['paired-1', 'local', 'paired-1'] };
  const token = invitationToken(store.issuePasskeyLink(origin.origin, operator));
  const path = join(store.invites, hash(token) + '.json');
  const grant = { role: 'operator', nodes: ['paired-1', 'local'] };
  assert.deepEqual(readJson(path).grant, grant);
  assert.deepEqual(new Store(store.directory).invitation(token, 'passkey').grant, grant);
  assert.deepEqual(store.invitation(store.issue('passkey'), 'passkey').grant, owner);
  for (const invalid of [
    null, { role: 'admin', nodes: ['local'] }, { role: 'owner', nodes: ['local'] },
    { role: 'viewer' }, { role: 'viewer', nodes: [] }, { role: 'viewer', nodes: 'local' },
    ...['all', '../paired-1', 'unknown', null].map((node) => ({ role: 'operator', nodes: [node] })),
  ]) {
    assert.throws(() => store.issuePasskeyLink(origin.origin, invalid), { status: 400 });
  }
  const old = secret();
  writeJson(join(store.invites, hash(old) + '.json'), { kind: 'passkey', expires: Date.now() + 60_000 });
  assert.throws(() => store.invitation(old, 'passkey'), { status: 403 });
  store.revokeNode('paired-1');
  assert.throws(() => store.invitation(token, 'passkey', true), { status: 403 });
});

test('management requires an active owner and protects the final owner', async (t) => {
  const { auth, store } = await fixture(t, [
    { id: 'original' }, { id: 'backup' }, { id: 'viewer', grant: viewer }, { id: 'broken', grant: null },
  ]);
  const first = passkey(auth, 'original');
  const second = passkey(auth, 'backup');
  const restricted = passkey(auth, 'viewer');
  assert.deepEqual(auth.authorization(first.session), { credentialId: 'original', ...owner, version: 'legacy' });
  const reloaded = new Auth(store, origin);
  assert.equal(reloaded.session(first.browser, false), first.session);
  assert.deepEqual(reloaded.authorization(restricted.session), { credentialId: 'viewer', ...viewer, version: 'legacy' });
  assert.equal(auth.passkeys(first.session).find(({ id }) => id === 'broken').role, null);
  assert.throws(() => auth.passkeys(null), { status: 401 });
  for (const attempt of [
    () => auth.passkeys(restricted.session),
    () => auth.updateGrant(restricted.session, 'viewer', owner),
    () => auth.revoke(restricted.session, 'original'),
    () => auth.issuePasskeyInvitation(restricted.session, owner),
  ]) {
    assert.throws(attempt, { status: 403 });
  }

  const updated = auth.updateGrant(second.session, 'original', viewer);
  assert.equal(auth.authorization(first.session), null);
  assert.notEqual(updated.version, 'legacy');
  assert.equal(reloaded.authorization(first.session), null);
  assert.throws(() => auth.revoke(first.session, 'backup'), { status: 401 });
  const renewed = passkey(auth, 'original');
  assert.deepEqual(auth.authorization(renewed.session), { credentialId: 'original', ...viewer, version: updated.version });
  assert.throws(() => auth.revoke(second.session, 'backup'), { status: 409 });
  assert.throws(() => auth.updateGrant(second.session, 'backup', viewer), { status: 409 });
  assert.throws(() => auth.revoke(second.session, 'missing'), { status: 404 });
  const repaired = auth.updateGrant(second.session, 'broken', owner);
  assert.equal(repaired.role, 'owner');
  auth.revoke(second.session, 'original');
  assert.equal(auth.authorization(first.session), null);
  assert.equal(reloaded.authorization(first.session), null);
  auth.revoke(second.session, 'backup');
  assert.deepEqual(store.keys().map(({ id }) => id), ['viewer', 'broken']);
});

test('invalid current grant data never inherits legacy owner access', async (t) => {
  const { auth, store } = await fixture(t, [{ id: 'original' }, { id: 'backup' }]);
  const first = passkey(auth, 'original');
  const backup = passkey(auth, 'backup');
  store.enroll(store.issue('node', 'paired-1'));
  for (const bad of [
    { grant: null }, { grant: [] }, { grant: { role: 'unknown' } },
    { grant: { role: 'owner', scope: 'all' } }, { grant: { role: 'viewer', nodes: [] } },
    { grant: { role: 'operator', nodes: ['local', 'local'] } },
    { grant: { role: 'operator', nodes: ['local', 'all'] } },
    { grant: { role: 'owner' }, authorizationVersion: null }, { authorizationVersion: secret() },
    { grant: { role: 'owner' }, sessionBinding: secret() },
  ]) {
    store.writeKeys([{ id: 'original', ...bad }, { id: 'backup' }]);
    assert.equal(auth.authorization(first.session), null);
    assert.equal(auth.session(first.browser, false), null);
    assert.equal(new Auth(store, origin).session(first.browser, false), null);
    assert.throws(() => auth.updateGrant(backup.session, 'backup', viewer), { status: 409 });
  }

  store.writeKeys([{ id: 'original' }, { id: 'backup' }]);
  const scoped = auth.updateGrant(backup.session, 'original', { role: 'operator', nodes: ['local', 'paired-1'] });
  assert.equal(auth.authorization(first.session), null);
  const renewed = passkey(auth, 'original');
  assert.deepEqual(auth.authorization(renewed.session).nodes, scoped.nodes);
  store.revokeNode('paired-1');
  // Removing a connector does not invalidate access to other machines.
  assert.deepEqual(auth.authorization(renewed.session).nodes, scoped.nodes);
});

test('signed-out enrollment uses the invitation grant and consumes it once across concurrent requests', async (t) => {
  const fixtureOwner = { id: 'owner-key' };
  const { auth, store } = await fixture(t, [fixtureOwner]);
  const admin = passkey(auth, fixtureOwner.id);
  const invite = invitationToken(auth.issuePasskeyInvitation(admin.session, viewer));
  const attempts = await Promise.all([1, 2].map(async (device) => {
    const credential = authenticator();
    const { ticket, options } = await auth.registrationOptions(anonymous, { invite, label: 'Device ' + device, grant: owner });
    assert.deepEqual(options.excludeCredentials, []);
    return { credential, ticket, userHandle: options.user.id, response: credential.registration(options.challenge) };
  }));
  assert.equal(attempts[0].userHandle, attempts[1].userHandle);
  const results = await Promise.allSettled(attempts.map(({ ticket, response }) =>
    auth.register(anonymous, { ticket, response, grant: owner })));
  const winner = results.findIndex((result) => result.status === 'fulfilled');
  assert.ok(winner >= 0);
  assert.equal(results[1 - winner].reason.status, 403);
  const browser = request(results[winner].value);
  const session = auth.session(browser, false);
  const device = attempts[winner].credential;
  const saved = store.keys().find(({ id }) => id === device.id);
  assert.deepEqual(saved.grant, viewer);
  assert.equal(auth.authorization(session).role, 'viewer');
  assert.deepEqual(new Auth(store, origin).authorization(session), auth.authorization(session));
  assert.equal(store.keys().length, 2);

  const secondInvite = invitationToken(auth.issuePasskeyInvitation(admin.session, owner));
  await assert.rejects(auth.registrationOptions(browser, {}), { status: 403 });
  await assert.rejects(auth.registrationOptions(browser, { invite: secondInvite }), { status: 403 });
  const options = await auth.registrationOptions(anonymous, { invite: secondInvite });
  assert.notEqual(options.options.user.id, attempts[winner].userHandle);
  await assert.rejects(auth.register(browser, {
    ticket: options.ticket, response: authenticator().registration(options.options.challenge),
  }), { status: 403 });
  assert.deepEqual(store.invitation(secondInvite, 'passkey').grant, owner);

  const signIn = await auth.authenticationOptions();
  const signed = auth.login({ ticket: signIn.ticket, response: device.assertion(signIn.options.challenge, 1) });
  auth.updateGrant(admin.session, device.id, { role: 'operator', nodes: ['local'] });
  await assert.rejects(signed, { status: 403 });
  assert.equal(auth.authorization(session), null);
  const freshOptions = await auth.authenticationOptions();
  const freshCookie = await auth.login({ ticket: freshOptions.ticket, response: device.assertion(freshOptions.options.challenge, 1) });
  assert.equal(auth.authorization(auth.session(request(freshCookie), false)).role, 'operator');
  assert.equal(store.keys().find(({ id }) => id === device.id).counter, 1);

  const signInAgain = await auth.authenticationOptions();
  const pendingLogin = auth.login({ ticket: signInAgain.ticket, response: device.assertion(signInAgain.options.challenge, 2) });
  auth.revoke(admin.session, device.id);
  await assert.rejects(pendingLogin, { status: 403 });
  assert.equal(store.keys().some(({ id }) => id === device.id), false);
});

test('an owner registration rechecks privileges after WebAuthn verification', async (t) => {
  const { auth, store } = await fixture(t, [{ id: 'first' }, { id: 'backup' }]);
  const first = passkey(auth, 'first');
  const backup = passkey(auth, 'backup');
  const direct = await auth.registrationOptions(first.browser, { label: 'A device' });
  const abandoned = authenticator();
  const pending = auth.register(first.browser, { ticket: direct.ticket, response: abandoned.registration(direct.options.challenge) });
  auth.updateGrant(backup.session, 'first', viewer);
  await assert.rejects(pending, { status: 401 });
  assert.equal(store.keys().some(({ id }) => id === abandoned.id), false);

  const authorized = await auth.registrationOptions(backup.browser, { label: 'Another device', grant: viewer });
  const device = authenticator();
  const result = await auth.register(backup.browser, {
    ticket: authorized.ticket, response: device.registration(authorized.options.challenge), grant: viewer,
  });
  assert.equal(result, null);
  assert.deepEqual(store.keys().find(({ id }) => id === device.id).grant, owner);
});
