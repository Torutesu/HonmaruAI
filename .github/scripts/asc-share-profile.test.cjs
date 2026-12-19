const {test} = require('node:test');
const assert = require('node:assert/strict');
const {generateKeyPairSync, verify} = require('node:crypto');
const {readFileSync} = require('node:fs');

const load = () => import('../../scripts/asc-share-profile.mjs');
const {privateKey, publicKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
const env = {
  API_KEY: 'KEY', API_ISSUER: 'issuer',
  API_P8: privateKey.export({type: 'pkcs8', format: 'pem'}),
  CERT_DER: 'Q0VSVA==',
};

// A stand-in for App Store Connect: answers from `state`, records each call.
function apple(state) {
  const calls = [];
  const fetch = async (url, {method, body}) => {
    const path = url.replace('https://api.appstoreconnect.apple.com', '');
    calls.push(`${method} ${path.split('?')[0]}`);
    const reply = (status, json) => ({status, ok: status < 300, json: async () => json});
    if (method === 'GET' && path.startsWith('/v1/certificates')) return reply(200, {data: state.certificates});
    if (method === 'GET' && path.startsWith('/v1/bundleIds')) return reply(200, {data: state.bundleIds});
    if (method === 'POST' && path === '/v1/bundleIds') {
      const made = {id: 'B-new', attributes: JSON.parse(body).data.attributes};
      state.bundleIds.push(made);
      return reply(201, {data: made});
    }
    if (method === 'GET' && path.startsWith('/v1/profiles')) return reply(200, {data: state.profiles});
    if (method === 'DELETE') return reply(204, null);
    if (method === 'POST' && path === '/v1/profiles') {
      state.made = JSON.parse(body).data;
      return reply(201, {data: {attributes: {profileContent: 'TkVX'}}});
    }
    return reply(404, {errors: [{detail: 'unexpected'}]});
  };
  return {fetch, calls};
}

const cert = {id: 'C1', attributes: {certificateContent: 'Q0VS\nVA=='}};
const share = {id: 'B1', attributes: {identifier: 'com.honmaru.ai.share'}};
const profile = (overrides = {}) => ({
  id: 'P1',
  attributes: {name: 'HonmaruShare AppStore', profileState: 'ACTIVE', profileType: 'IOS_APP_STORE', profileContent: 'T0xE'},
  relationships: {bundleId: {data: {id: 'B1'}}, certificates: {data: [{id: 'C1'}]}},
  ...overrides,
});

test('the token is an ES256 JWT for App Store Connect, signed by the key', async () => {
  const {token} = await load();
  const jwt = token({key: 'KEY', issuer: 'issuer', p8: env.API_P8, now: 1_000_000});
  const [head, body, signature] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(head, 'base64url')), {alg: 'ES256', kid: 'KEY', typ: 'JWT'});
  assert.deepEqual(JSON.parse(Buffer.from(body, 'base64url')), {iss: 'issuer', iat: 1000, exp: 2200, aud: 'appstoreconnect-v1'});
  assert.ok(verify('sha256', Buffer.from(`${head}.${body}`), {key: publicKey, dsaEncoding: 'ieee-p1363'}, Buffer.from(signature, 'base64url')));
});

test('an active profile for this certificate is reused as it is', async () => {
  const {shareProfile} = await load();
  const {fetch, calls} = apple({certificates: [cert], bundleIds: [share], profiles: [profile()]});
  assert.equal(await shareProfile({env, fetch, log: () => {}}), 'T0xE');
  assert.ok(!calls.some(call => call.startsWith('POST') || call.startsWith('DELETE')));
});

test('a missing bundle id is registered and the profile made for it', async () => {
  const {shareProfile} = await load();
  const state = {certificates: [cert], bundleIds: [], profiles: []};
  const {fetch, calls} = apple(state);
  assert.equal(await shareProfile({env, fetch, log: () => {}}), 'TkVX');
  assert.ok(calls.includes('POST /v1/bundleIds'));
  assert.equal(state.made.attributes.profileType, 'IOS_APP_STORE');
  assert.equal(state.made.relationships.bundleId.data.id, 'B-new');
  assert.deepEqual(state.made.relationships.certificates.data, [{type: 'certificates', id: 'C1'}]);
});

test('a profile made for another certificate is replaced', async () => {
  const {shareProfile} = await load();
  const stale = profile({relationships: {bundleId: {data: {id: 'B1'}}, certificates: {data: [{id: 'C-old'}]}}});
  const {fetch, calls} = apple({certificates: [cert], bundleIds: [share], profiles: [stale]});
  assert.equal(await shareProfile({env, fetch, log: () => {}}), 'TkVX');
  assert.ok(calls.indexOf('DELETE /v1/profiles/P1') < calls.indexOf('POST /v1/profiles'));
});

test('a certificate the team no longer has stops the build before anything changes', async () => {
  const {shareProfile} = await load();
  const {fetch, calls} = apple({certificates: [], bundleIds: [share], profiles: []});
  await assert.rejects(shareProfile({env, fetch, log: () => {}}), /not one of this team's distribution certificates/);
  assert.deepEqual(calls, ['GET /v1/certificates']);
});

test('the TestFlight workflow makes the profile only when the secret is not set', () => {
  const workflow = readFileSync('.github/workflows/testflight.yml', 'utf8');
  assert.ok(workflow.includes('node scripts/asc-share-profile.mjs'));
  assert.ok(workflow.includes('[ -n "$SHARE_PROFILE" ] ||'));
  assert.doesNotMatch(workflow, /for name in [^\n]*SHARE_PROFILE[^\n]*; do\n\s*\[ -n/);
});
