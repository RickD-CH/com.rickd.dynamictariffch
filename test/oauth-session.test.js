'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  OAuthSession, createPkce, challengeFor, randomToken, jwtClaims, meteringCodeFromClaims,
} = require('../lib/OAuthSession');
const { InnostromError } = require('../lib/InnostromClient');
const { idpHost, OAUTH_ENVIRONMENTS } = require('../lib/Utilities');

function jwt(claims) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'RS256' })}.${enc(claims)}.sig`;
}

/** Fake-fetch mit Antworten der Reihe nach. Merkt sich die Anfragen. */
function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts, form: opts && opts.body ? Object.fromEntries(new URLSearchParams(opts.body)) : null });
    const r = responses.shift();
    if (r instanceof Error) throw r;
    if (!r) throw new Error('keine Antwort vorbereitet');
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? null)),
    };
  };
  fn.calls = calls;
  return fn;
}

function tokenBody(n, extra = {}) {
  return { access_token: jwt({ n, subject_key: 'aewaargau-CH1011701234500000000000002125892' }), refresh_token: `refresh-${n}`, expires_in: 86400, token_type: 'Bearer', ...extra };
}

function make(fetch, opts = {}) {
  const saved = [];
  let t = 1_000_000;
  const session = new OAuthSession({
    clientId: 'cid', clientSecret: 'secret', utility: 'aewaargau', fetch, now: () => t,
    onTokens: async (tok) => { saved.push(tok); }, ...opts,
  });
  return { session, saved, advance: (ms) => { t += ms; }, time: () => t };
}

test('PKCE: Challenge stimmt mit dem Beispiel aus RFC 7636 überein', () => {
  assert.equal(challengeFor('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
});

test('PKCE: Verifier ist 86 Zeichen URL-sicher, Challenge gehört dazu', () => {
  const { verifier, challenge } = createPkce();
  assert.match(verifier, /^[A-Za-z0-9_-]{86}$/);
  assert.equal(challenge, challengeFor(verifier));
  assert.notEqual(createPkce().verifier, verifier);
  assert.match(randomToken(), /^[A-Za-z0-9_-]{22}$/);
});

test('Login-Server: Host aus der Kennung, ungültige Kennung wird abgewiesen', () => {
  assert.equal(idpHost('aewaargau'), 'aewaargau.authentik.code-fabrik.ch');
  assert.throws(() => idpHost('evil.example.com/x'));
  assert.throws(() => idpHost(''));
  assert.equal(OAUTH_ENVIRONMENTS.production.utility, 'swisspower');
  assert.ok(OAUTH_ENVIRONMENTS.production.apiBase.startsWith('https://'));
  assert.notEqual(OAUTH_ENVIRONMENTS.production.slug, OAUTH_ENVIRONMENTS.preview.slug);
});

test('Autorisierungs-URL: Host des Netzbetreibers, PKCE S256, Scopes', () => {
  const { session } = make(fakeFetch([]));
  const url = new URL(session.buildAuthorizeUrl({ redirectUri: 'https://cb.example/cb', challenge: 'CH', state: 'S', nonce: 'N' }));
  assert.equal(url.origin, 'https://aewaargau.authentik.code-fabrik.ch');
  assert.equal(url.pathname, '/application/o/authorize/');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('client_id'), 'cid');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://cb.example/cb');
  assert.equal(url.searchParams.get('scope'), 'openid profile offline_access');
  assert.equal(url.searchParams.get('code_challenge'), 'CH');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('state'), 'S');
});

test('Code tauschen: Basic-Auth, Verifier, Tokens werden gespeichert', async () => {
  const f = fakeFetch([{ status: 200, body: tokenBody(1) }]);
  const { session, saved, time } = make(f);
  const tok = await session.exchangeCode({ code: 'CODE', verifier: 'VER', redirectUri: 'https://cb.example/cb' });
  const c = f.calls[0];
  assert.equal(c.url, 'https://aewaargau.authentik.code-fabrik.ch/application/o/token/');
  assert.equal(c.opts.method, 'POST');
  assert.equal(c.opts.headers.Authorization, `Basic ${Buffer.from('cid:secret').toString('base64')}`);
  assert.deepEqual(c.form, { grant_type: 'authorization_code', code: 'CODE', redirect_uri: 'https://cb.example/cb', code_verifier: 'VER' });
  assert.equal(tok.refreshToken, 'refresh-1');
  assert.equal(tok.expiresAt, time() + 86400 * 1000);
  assert.equal(saved.length, 1);
  assert.equal(meteringCodeFromClaims(session.claims), 'CH1011701234500000000000002125892');
});

test('Ohne Code: AUTH', async () => {
  const { session } = make(fakeFetch([]));
  await assert.rejects(() => session.exchangeCode({ verifier: 'V', redirectUri: 'x' }), (e) => e.code === 'AUTH');
});

test('Access-Token: gültiger wird ohne Anfrage geliefert, ablaufender wird erneuert und der neue Refresh-Token sofort gespeichert', async () => {
  const f = fakeFetch([{ status: 200, body: tokenBody(1) }, { status: 200, body: tokenBody(2) }]);
  const { session, saved, advance } = make(f);
  await session.exchangeCode({ code: 'C', verifier: 'V', redirectUri: 'r' });

  const first = await session.getAccessToken();
  assert.equal(f.calls.length, 1, 'kein zweiter Aufruf');
  advance(23 * 3600 * 1000 + 56 * 60 * 1000); // weniger als 5 Minuten bis zum Ablauf
  const second = await session.getAccessToken();
  assert.notEqual(second, first);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[1].form, { grant_type: 'refresh_token', refresh_token: 'refresh-1' });
  assert.equal(saved.length, 2);
  assert.equal(saved[1].refreshToken, 'refresh-2', 'rotierter Refresh-Token gespeichert');
});

test('Gleichzeitige Erneuerungen laufen zu einer Anfrage zusammen (rotierender Refresh-Token)', async () => {
  const f = fakeFetch([{ status: 200, body: tokenBody(2) }]);
  const { session, saved } = make(f, { tokens: { accessToken: jwt({}), refreshToken: 'refresh-1', expiresAt: 0 } });
  const [a, b, c] = await Promise.all([session.getAccessToken(), session.getAccessToken(), session.refresh().then(() => session.tokens.accessToken)]);
  assert.equal(f.calls.length, 1);
  assert.equal(a, b);
  assert.equal(b, c);
  assert.equal(saved.length, 1);
});

test('Erneuerung ohne neuen Refresh-Token behält den alten', async () => {
  const body = tokenBody(2);
  delete body.refresh_token;
  const f = fakeFetch([{ status: 200, body }]);
  const { session } = make(f, { tokens: { accessToken: jwt({}), refreshToken: 'refresh-1', expiresAt: 0 } });
  await session.refresh();
  assert.equal(session.tokens.refreshToken, 'refresh-1');
});

test('invalid_grant: neue Anmeldung nötig (AUTH mit reauth), Tokens bleiben unverändert', async () => {
  const f = fakeFetch([{ status: 400, body: { error: 'invalid_grant', error_description: 'The provided authorization grant is invalid' } }]);
  const { session, saved } = make(f, { tokens: { accessToken: jwt({}), refreshToken: 'alt', expiresAt: 0 } });
  await assert.rejects(() => session.getAccessToken(), (e) => e instanceof InnostromError && e.code === 'AUTH' && e.reauth === true && !e.retryable);
  assert.equal(saved.length, 0);
  assert.equal(session.tokens.refreshToken, 'alt');
});

test('Netzwerkfehler und Serverfehler beim Erneuern sind wiederholbar, kein reauth', async () => {
  const { session } = make(fakeFetch([new Error('ECONNRESET'), { status: 503, body: { error: 'down' } }]), { tokens: { accessToken: jwt({}), refreshToken: 'r', expiresAt: 0 } });
  await assert.rejects(() => session.refresh(), (e) => e.code === 'NETWORK' && e.retryable && !e.reauth);
  await assert.rejects(() => session.refresh(), (e) => e.code === 'SERVER' && e.retryable && !e.reauth);
});

test('Ohne gespeicherte Tokens: reauth', async () => {
  const { session } = make(fakeFetch([]));
  await assert.rejects(() => session.getAccessToken(), (e) => e.code === 'AUTH' && e.reauth === true);
});

test('Widerrufen: schickt den Refresh-Token, wirft nie', async () => {
  const f = fakeFetch([{ status: 200, body: null }, new Error('offline')]);
  const { session } = make(f, { tokens: { accessToken: jwt({}), refreshToken: 'r1', expiresAt: 0 } });
  assert.equal(await session.revoke(), true);
  assert.equal(f.calls[0].url, 'https://aewaargau.authentik.code-fabrik.ch/application/o/revoke/');
  assert.deepEqual(f.calls[0].form, { token: 'r1', token_type_hint: 'refresh_token' });
  assert.equal(await session.revoke(), false, 'Netzwerkfehler wird verschluckt');
});

test('JWT-Claims und Messpunkt aus subject_key', () => {
  assert.equal(jwtClaims('kein-jwt'), null);
  assert.equal(jwtClaims(null), null);
  assert.equal(meteringCodeFromClaims({ subject_key: 'aewaargau-CH1011701234500000000000002125892' }), 'CH1011701234500000000000002125892');
  assert.equal(meteringCodeFromClaims({ subject_key: 'x' }), null);
  assert.equal(meteringCodeFromClaims(null), null);
});

test('toJSON enthält Tokens, aber nie das Client-Secret', async () => {
  const f = fakeFetch([{ status: 200, body: tokenBody(1) }]);
  const { session } = make(f);
  await session.exchangeCode({ code: 'C', verifier: 'V', redirectUri: 'r' });
  const json = JSON.stringify(session.toJSON());
  assert.ok(!json.includes('secret'));
  assert.deepEqual(Object.keys(session.toJSON()).sort(), ['accessToken', 'expiresAt', 'refreshToken']);
});
