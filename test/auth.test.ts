import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CredentialStore, type OuraCredentials } from '../src/auth/credential_store.js';
import { createAuthorizationRequest, exchangeCode, readAuthorizationCode, type Fetch } from '../src/auth/oauth.js';
import { OuraAuth } from '../src/auth/oura_auth.js';

const newStore = async () => new CredentialStore(join(await mkdtemp(join(tmpdir(), 'oura-')), 'config', 'credentials.json'));

const credentials = (overrides: Partial<OuraCredentials> = {}): OuraCredentials => ({
  clientId: 'id', clientSecret: 'sec', accessToken: 'old', refreshToken: 'r0', expiresAt: Date.now() + 3_600_000, ...overrides
});

// Behaves like Oura: every refresh token works exactly once.
function tokenEndpoint() {
  const state = { calls: 0, valid: 'r0', bodies: [] as URLSearchParams[] };
  const fetchFn = (async (_url: unknown, init: RequestInit) => {
    const body = init.body as URLSearchParams;
    state.bodies.push(body);
    await new Promise(resolve => setTimeout(resolve, 20));
    if (body.get('refresh_token') !== state.valid) return new Response('{"detail":"sec"}', { status: 400 });
    state.calls++;
    state.valid = `r${state.calls}`;
    return Response.json({ access_token: `new${state.calls}`, refresh_token: state.valid, expires_in: 3600 });
  }) as unknown as Fetch;
  return { state, fetchFn };
}

test('credentials are private to the user and leave no temporary files', { skip: process.platform === 'win32' }, async () => {
  const store = await newStore();
  assert.equal(await store.read(), undefined);
  await store.write(credentials());
  assert.equal((await stat(store.path)).mode & 0o777, 0o600);
  assert.equal((await stat(join(store.path, '..'))).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(join(store.path, '..')), ['credentials.json']);
});

test('a damaged credentials file is reported without quoting it', async () => {
  const store = await newStore();
  await store.write(credentials());
  await writeFile(store.path, '{"clientSecret":"topsecret"');
  await assert.rejects(store.read(), (e: Error) => /damaged/.test(e.message) && !e.message.includes('topsecret'));
});

test('a valid token is used without contacting Oura', async () => {
  const store = await newStore();
  await store.write(credentials());
  const { state, fetchFn } = tokenEndpoint();
  assert.equal(await new OuraAuth({ store, fetch: fetchFn }).getAccessToken(), 'old');
  assert.equal(state.bodies.length, 0);
});

test('parallel servers refresh an expired token only once', async () => {
  const store = await newStore();
  await store.write(credentials({ expiresAt: 0 }));
  const { state, fetchFn } = tokenEndpoint();
  const tokens = await Promise.all(Array.from({ length: 8 }, () =>
    new OuraAuth({ store: new CredentialStore(store.path), fetch: fetchFn }).getAccessToken()));
  assert.deepEqual(new Set(tokens), new Set(['new1']));
  assert.equal(state.calls, 1);
  assert.equal((await store.read())?.refreshToken, 'r1');
  assert.equal(state.bodies[0].get('client_secret'), 'sec');
});

test('a rejected token is refreshed even before it expires', async () => {
  const store = await newStore();
  await store.write(credentials());
  assert.equal(await new OuraAuth({ store, fetch: tokenEndpoint().fetchFn }).getAccessToken('old'), 'new1');
});

test('a lock left behind by a crash is cleared', async () => {
  const store = await newStore();
  await store.write(credentials());
  await writeFile(`${store.path}.lock`, '');
  const old = new Date(Date.now() - 120_000);
  await utimes(`${store.path}.lock`, old, old);
  assert.equal(await store.withLock(async () => 'ran'), 'ran');
});

test('refresh failures do not reveal the response or credentials', async () => {
  const store = await newStore();
  await store.write(credentials({ expiresAt: 0, refreshToken: 'used' }));
  await assert.rejects(new OuraAuth({ store, fetch: tokenEndpoint().fetchFn }).getAccessToken(),
    (e: Error) => /login/.test(e.message) && !e.message.includes('sec') && !e.message.includes('used'));
});

test('a fixed token wins over the store and is never refreshed', async () => {
  const auth = new OuraAuth({ accessToken: ' pat ', store: await newStore() });
  assert.equal(await auth.getAccessToken(), 'pat');
  assert.equal(await auth.getAccessToken('pat'), undefined);
});

test('without credentials the error says how to sign in', async () => {
  await assert.rejects(new OuraAuth({ store: await newStore() }).getAccessToken(), /npm run login/);
});

test('the authorization request uses state and PKCE', () => {
  const request = createAuthorizationRequest('id', 'http://localhost:8765/callback');
  const params = new URL(request.url).searchParams;
  assert.equal(params.get('state'), request.state);
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.equal(params.get('code_challenge'), createHash('sha256').update(request.codeVerifier).digest('base64url'));
  assert.ok(!request.url.includes(request.codeVerifier));
});

test('the sign-in response is checked', () => {
  const at = (query: string) => new URL(`http://localhost:8765/callback?${query}`);
  assert.equal(readAuthorizationCode(at('code=c&state=s'), 's'), 'c');
  assert.throws(() => readAuthorizationCode(at('code=c&state=x'), 's'), /state mismatch/);
  assert.throws(() => readAuthorizationCode(at('code=c'), 's'), /state mismatch/);
  assert.throws(() => readAuthorizationCode(at('error=access_denied&state=s'), 's'), /denied/);
  assert.throws(() => readAuthorizationCode(at('state=s'), 's'), /no authorization code/);
});

test('an unexpected token response is refused', async () => {
  const fetchFn = (async () => Response.json({ access_token: 'a' })) as unknown as Fetch;
  await assert.rejects(exchangeCode({ clientId: 'i', clientSecret: 's' }, 'c', 'v', 'http://localhost', fetchFn), /unexpected/);
});
