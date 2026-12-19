// The Share extension's App Store profile, made from the App Store Connect
// API key and the distribution certificate the TestFlight workflow already
// holds. Without it a build needs a Mac to run scripts/testflight-secrets.sh
// once more, only to add this one profile.
//
//   API_KEY, API_ISSUER, API_P8  the App Store Connect API key
//   CERT_DER                     the distribution certificate, DER in base64
//
// Prints the profile, base64-encoded, on stdout. Registers the bundle id when
// the team does not have it yet, reuses an active profile signed for this
// certificate, and replaces one made for another. Logs say what happened,
// never an id: Actions logs of this repository are public.
import { createPrivateKey, sign } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const API = 'https://api.appstoreconnect.apple.com';
const b64url = value => Buffer.from(value).toString('base64url');

export function token({ key, issuer, p8, now = Date.now() }) {
  const iat = Math.floor(now / 1000);
  const head = b64url(JSON.stringify({ alg: 'ES256', kid: key, typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iss: issuer, iat, exp: iat + 1200, aud: 'appstoreconnect-v1' }));
  const signature = sign('sha256', Buffer.from(`${head}.${body}`), { key: createPrivateKey(p8), dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${signature.toString('base64url')}`;
}

export async function shareProfile({
  env, fetch = globalThis.fetch, log = message => console.error(message),
  bundle = 'com.honmaru.ai.share', name = 'HonmaruShare AppStore',
}) {
  for (const variable of ['API_KEY', 'API_ISSUER', 'API_P8', 'CERT_DER']) {
    if (!env[variable]) throw new Error(`${variable} is not set`);
  }
  const auth = `Bearer ${token({ key: env.API_KEY, issuer: env.API_ISSUER, p8: env.API_P8 })}`;
  const api = async (method, path, body) => {
    const response = await fetch(API + path, {
      method,
      headers: { authorization: auth, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (response.status === 204) return null;
    const json = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = json.errors?.[0]?.detail || json.errors?.[0]?.title || 'no detail';
      throw new Error(`${method} ${path.split('?')[0]} answered ${response.status}: ${detail}`);
    }
    return json;
  };

  const der = env.CERT_DER.replace(/\s+/g, '');
  const certificates = await api('GET', '/v1/certificates?filter[certificateType]=IOS_DISTRIBUTION,DISTRIBUTION&limit=200');
  const certificate = certificates.data.find(c => (c.attributes.certificateContent || '').replace(/\s+/g, '') === der);
  if (!certificate) throw new Error('the certificate in IOS_DIST_CERT_P12 is not one of this team\'s distribution certificates (revoked or expired?)');

  const ids = await api('GET', `/v1/bundleIds?filter[identifier]=${encodeURIComponent(bundle)}&limit=200`);
  let bundleId = ids.data.find(b => b.attributes.identifier === bundle);
  if (!bundleId) {
    bundleId = (await api('POST', '/v1/bundleIds', {
      data: { type: 'bundleIds', attributes: { identifier: bundle, name: 'Honmaru Share', platform: 'IOS' } },
    })).data;
    log(`Registered the bundle id ${bundle}`);
  }

  const profiles = await api('GET', `/v1/profiles?filter[name]=${encodeURIComponent(name)}&include=bundleId,certificates&limit=200`);
  const named = profiles.data.filter(p => p.attributes.name === name);
  const usable = named.find(p => p.attributes.profileState === 'ACTIVE'
    && p.attributes.profileType === 'IOS_APP_STORE'
    && p.relationships?.bundleId?.data?.id === bundleId.id
    && (p.relationships?.certificates?.data || []).some(c => c.id === certificate.id));
  if (usable?.attributes.profileContent) {
    log(`Reusing the profile "${name}"`);
    return usable.attributes.profileContent;
  }
  // Profile names are unique in a team: one made for another certificate or
  // bundle, or expired, has to go before this one can take its name.
  for (const stale of named) await api('DELETE', `/v1/profiles/${stale.id}`);
  if (named.length) log(`Removed ${named.length} outdated profile(s) named "${name}"`);
  const created = await api('POST', '/v1/profiles', {
    data: {
      type: 'profiles',
      attributes: { name, profileType: 'IOS_APP_STORE' },
      relationships: {
        bundleId: { data: { type: 'bundleIds', id: bundleId.id } },
        certificates: { data: [{ type: 'certificates', id: certificate.id }] },
      },
    },
  });
  log(`Created the profile "${name}"`);
  return created.data.attributes.profileContent;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try {
    process.stdout.write(await shareProfile({ env: process.env }));
  } catch (error) {
    console.error(`::error::Share extension profile: ${error.message}`);
    process.exit(1);
  }
}
