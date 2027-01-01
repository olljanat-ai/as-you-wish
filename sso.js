// Sign-in with the company's own accounts, through OpenID Connect. The provider decides who gets in, this app what they may do here.
import * as oidc from 'openid-client';

const { OIDC_ISSUER: issuer, OIDC_CLIENT_ID: client, OIDC_CLIENT_SECRET: secret, OIDC_OWNERS: owners, OIDC_SCOPE: scope = 'openid profile email', OIDC_GROUPS: groupsIn = 'groups' } = process.env;
export const sso = !!issuer;
if (sso && !(client && secret && owners)) throw new Error('OIDC_ISSUER also needs OIDC_CLIENT_ID, OIDC_CLIENT_SECRET and OIDC_OWNERS');
const bosses = (owners ?? '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);

let found;
async function provider() {
  // Looked up when first needed: the app must be able to start while the provider is away.
  if (!found) {
    const url = new URL(issuer), here = ['localhost', '127.0.0.1'].includes(url.hostname);
    const config = await oidc.discovery(url, client, secret, undefined, here ? { execute: [oidc.allowInsecureRequests] } : undefined);
    oidc.enableNonRepudiationChecks(config); // checks the signature as well, not only where the answer came from
    found = config;
  }
  return found;
}
const back = origin => `${origin}/sso/back`;

// `keep` goes into a cookie. It ties the answer to this browser, so nobody can be signed in with someone else's answer.
export async function begin(origin) {
  const config = await provider(), state = oidc.randomState(), nonce = oidc.randomNonce(), verifier = oidc.randomPKCECodeVerifier();
  const url = oidc.buildAuthorizationUrl(config, { redirect_uri: back(origin), scope, state, nonce,
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256' });
  return { url: url.href, keep: [state, nonce, verifier].join('.') };
}

export async function finish(origin, query, keep) {
  const [expectedState, expectedNonce, pkceCodeVerifier] = (keep ?? '').split('.');
  if (!pkceCodeVerifier) throw new Error('the cookie is missing');
  const got = await oidc.authorizationCodeGrant(await provider(), new URL(back(origin) + query), { expectedState, expectedNonce, pkceCodeVerifier, idTokenExpected: true });
  const c = got.claims(), groups = [c[groupsIn] ?? []].flat().map(String), email = String(c.email ?? '').toLowerCase();
  // Entra ID sends a link instead of the groups when someone is in very many. Without them there is no proof, so those roles are gone.
  if (c._claim_names?.[groupsIn]) console.error(`Sign-in: the provider left out the groups of someone who is in too many. Let it send only the groups this app uses.`);
  return { groups, email: c.email_verified !== false && /^[^\s@<>,;"]+@[^\s@<>,;"]+$/.test(email) ? email : null, sub: `${c.iss} ${c.sub}`, name: String(c.name || c.preferred_username || c.email || 'Someone').slice(0, 60),
    owner: c.email_verified !== false && bosses.includes(email) };
}
