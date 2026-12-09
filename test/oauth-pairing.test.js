'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { OAuthPairing, DEFAULT_TTL_MS } = require('../lib/OAuthPairing');

function jwt(claims) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'RS256' })}.${enc(claims)}.sig`;
}

/** Server-Attrappe: Token-Endpunkt, Widerruf und emsLink. */
function fakeServer() {
  const s = {
    linkStatus: 'link_required',
    tokenFails: false,
    emsFails: false,
    calls: [],
    revoked: 0,
    unlinked: 0,
  };
  s.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    const method = opts.method || 'GET';
    s.calls.push(`${method} ${u.pathname}`);
    const reply = (status, body) => ({ ok: status < 300, status, text: async () => JSON.stringify(body ?? null) });
    if (u.pathname.endsWith('/token/')) {
      if (s.tokenFails) return reply(400, { error: 'invalid_grant' });
      return reply(200, {
        access_token: jwt({ subject_key: 'swisspower-CH1011701234500000000000002125892' }), refresh_token: 'r1', expires_in: 86400,
      });
    }
    if (u.pathname.endsWith('/revoke/')) { s.revoked += 1; return reply(200, null); }
    if (u.pathname.endsWith('/emsLink')) {
      if (s.emsFails) return reply(403, { error: 'EMS instance is not linked to a metering point.' });
      if (method === 'DELETE') { s.unlinked += 1; return reply(200, { unlink_status: 'link_removed' }); }
      return reply(200, { link_status: s.linkStatus, linking_process_redirect_uri: 'https://portal.example/ems_link/new?x=1' });
    }
    return reply(404, {});
  };
  return s;
}

function make(overrides = {}) {
  const server = fakeServer();
  const timers = [];
  let t = 1_000_000;
  const logs = [];
  const pairing = new OAuthPairing({
    clientId: 'cid',
    clientSecret: 'secret',
    redirectUri: 'https://relay.example/cb',
    linkRedirectUri: 'https://page.example/verbunden.html',
    fetch: server.fetch,
    now: () => t,
    setTimer: (fn, ms) => { const h = { fn, ms, cleared: false }; timers.push(h); return h; },
    clearTimer: (h) => { h.cleared = true; },
    log: (...a) => logs.push(a.join(' ')),
    ...overrides,
  });
  return { pairing, server, timers, logs, advance: (ms) => { t += ms; } };
}

async function loggedIn(ctx) {
  await ctx.pairing.begin();
  return ctx.pairing.complete('CODE');
}

test('begin liefert die Login-Adresse mit PKCE und dem Rücksprung', async () => {
  const { pairing } = make();
  const url = new URL(await pairing.begin());
  assert.equal(url.hostname, 'swisspower.authentik.code-fabrik.ch');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://relay.example/cb');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(url.searchParams.get('code_challenge'));
});

test('complete: Tokens getauscht, Messpunkt aus dem Token, Frist läuft', async () => {
  const ctx = make();
  const r = await loggedIn(ctx);
  assert.equal(r.meteringCode, 'CH1011701234500000000000002125892');
  assert.equal(ctx.timers.length, 1);
  assert.equal(ctx.timers[0].ms, DEFAULT_TTL_MS);
  assert.equal(DEFAULT_TTL_MS, 5 * 60 * 1000);
  assert.ok(ctx.pairing.pending);
});

test('complete ohne begin ist ein Fehler, ein fehlgeschlagener Tausch hinterlässt keinen Stand', async () => {
  const a = make();
  await assert.rejects(() => a.pairing.complete('X'), /Kein Anmeldevorgang/);
  const b = make();
  await b.pairing.begin();
  b.server.tokenFails = true;
  await assert.rejects(() => b.pairing.complete('X'), (e) => e.code === 'AUTH' && e.reauth === true);
  assert.equal(b.pairing.pending, null);
  assert.equal(b.timers.length, 0);
});

test('prepareLink legt die Instanz einmal an und liefert Adresse und Status', async () => {
  const ctx = make();
  await loggedIn(ctx);
  const a = await ctx.pairing.prepareLink();
  assert.equal(a.status, 'link_required');
  assert.equal(a.url, 'https://portal.example/ems_link/new?x=1');
  const id = ctx.pairing.pending.instance;
  assert.match(id, /^[0-9a-f-]{36}$/);
  await ctx.pairing.prepareLink();
  assert.equal(ctx.pairing.pending.instance, id, 'dieselbe Instanz bei erneutem Aufruf');
});

test('checkLink meldet den Status', async () => {
  const ctx = make();
  await loggedIn(ctx);
  await ctx.pairing.prepareLink();
  ctx.server.linkStatus = 'link_established';
  assert.deepEqual(await ctx.pairing.checkLink(), { status: 'link_established' });
});

test('info: ohne Stand nichts, mit Stand der Status beim Netzbetreiber', async () => {
  const ctx = make();
  assert.deepEqual(await ctx.pairing.info(), { pending: false, status: null });
  await loggedIn(ctx);
  assert.deepEqual(await ctx.pairing.info(), { pending: true, status: 'link_required' }, 'angemeldet, Verbindungsseite noch nicht begonnen');
  await ctx.pairing.prepareLink();
  ctx.server.linkStatus = 'link_established';
  assert.deepEqual(await ctx.pairing.info(), { pending: true, status: 'link_established' });
});

test('info: ist der Stand beim Netzbetreiber nicht mehr gültig, wird er aufgeräumt', async () => {
  const ctx = make();
  await loggedIn(ctx);
  await ctx.pairing.prepareLink();
  ctx.server.emsFails = true;
  assert.deepEqual(await ctx.pairing.info(), { pending: false, status: null });
  assert.equal(ctx.pairing.pending, null);
  assert.equal(ctx.server.revoked, 1);
});

test('resume: verbunden → Geräteliste, noch nicht verbunden → Verbindungsseite, nichts → keine Seite', async () => {
  const ctx = make();
  assert.deepEqual(await ctx.pairing.resume(), { view: null });
  await loggedIn(ctx);
  assert.deepEqual(await ctx.pairing.resume(), { view: 'link' });
  await ctx.pairing.prepareLink();
  assert.deepEqual(await ctx.pairing.resume(), { view: 'link' });
  ctx.server.linkStatus = 'link_established';
  assert.deepEqual(await ctx.pairing.resume(), { view: 'list_devices' });
});

test('peek liefert die Daten fürs Gerät und beendet den Stand nicht', async () => {
  const ctx = make();
  await loggedIn(ctx);
  await ctx.pairing.prepareLink();
  const d = ctx.pairing.peek();
  assert.equal(d.meteringCode, 'CH1011701234500000000000002125892');
  assert.equal(d.utility, 'swisspower');
  assert.equal(d.environment, 'production');
  assert.equal(d.emsInstanceId, ctx.pairing.pending.instance);
  assert.equal(d.tokens.refreshToken, 'r1');
  assert.ok(ctx.pairing.pending, 'Stand bleibt, bis das Gerät hinzugefügt ist');
  assert.equal(JSON.stringify(d).includes('secret'), false, 'kein Client-Secret');
});

test('peek ohne Verbindungsseite ist ein Fehler', async () => {
  const ctx = make();
  await loggedIn(ctx);
  assert.throws(() => ctx.pairing.peek(), /Keine angefangene Anmeldung/);
});

test('confirm: Stand vergessen, Frist gestoppt, nichts getrennt oder widerrufen', async () => {
  const ctx = make();
  await loggedIn(ctx);
  await ctx.pairing.prepareLink();
  ctx.pairing.confirm();
  assert.equal(ctx.pairing.pending, null);
  assert.equal(ctx.timers[0].cleared, true);
  assert.equal(ctx.server.unlinked, 0);
  assert.equal(ctx.server.revoked, 0);
});

test('Frist abgelaufen: trennen und widerrufen', async () => {
  const ctx = make();
  await loggedIn(ctx);
  await ctx.pairing.prepareLink();
  ctx.timers[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(ctx.pairing.pending, null);
  assert.equal(ctx.server.unlinked, 1);
  assert.equal(ctx.server.revoked, 1);
});

test('Neu beginnen: ein alter Stand wird getrennt und widerrufen, der neue Anlauf startet leer', async () => {
  const ctx = make();
  await loggedIn(ctx);
  await ctx.pairing.prepareLink();
  await ctx.pairing.begin();
  assert.equal(ctx.pairing.pending, null);
  assert.equal(ctx.server.unlinked, 1);
  assert.equal(ctx.server.revoked, 1);
  assert.equal(ctx.timers[0].cleared, true);
});

test('Aufräumen ohne Verbindungsseite widerruft nur (nichts zu trennen)', async () => {
  const ctx = make();
  await loggedIn(ctx);
  assert.equal(await ctx.pairing.discard('Abbruch'), true);
  assert.equal(ctx.server.unlinked, 0);
  assert.equal(ctx.server.revoked, 1);
  assert.equal(await ctx.pairing.discard('nochmals'), false, 'zweites Aufräumen tut nichts');
});

test('Aufräumen: schlägt das Trennen fehl, wird trotzdem widerrufen und nur ins Log geschrieben', async () => {
  const ctx = make();
  await loggedIn(ctx);
  await ctx.pairing.prepareLink();
  ctx.server.emsFails = true;
  assert.equal(await ctx.pairing.discard('Test'), true);
  assert.equal(ctx.server.revoked, 1);
  assert.ok(ctx.logs.some((l) => l.includes('Trennen fehlgeschlagen')));
});

test('Unbekannte Umgebung wird abgewiesen', () => {
  assert.throws(() => new OAuthPairing({
    clientId: 'a', clientSecret: 'b', environment: 'x', redirectUri: 'r', linkRedirectUri: 'l', setTimer() {}, clearTimer() {},
  }), /Unbekannte Umgebung/);
});

test('Netzbetreiber: die Wahl bestimmt den Login-Server und wird bei der Verbindung gemerkt', async () => {
  const ctx = make();
  const url = new URL(await ctx.pairing.begin('aewaargau'));
  assert.equal(url.host, 'aewaargau.authentik.code-fabrik.ch');
  await ctx.pairing.complete('CODE');
  await ctx.pairing.prepareLink();
  assert.equal(ctx.pairing.peek().utility, 'aewaargau');
  // Erneuern, Verbinden und Widerruf gehen an denselben Server
  await ctx.pairing.discard('Test');
  assert.ok(ctx.server.calls.length > 0);
});

test('Netzbetreiber: unbekannte oder fehlende Kennung fällt auf den Standard-Login-Server zurück', async () => {
  for (const wrong of [undefined, '', 'gibtsnicht', 'evil.example.com/x']) {
    const { pairing } = make();
    const url = new URL(await pairing.begin(wrong));
    assert.equal(url.host, 'swisspower.authentik.code-fabrik.ch', `Eingabe «${wrong}»`);
  }
});

test('Netzbetreiber: Liste im Echtbetrieb mit sechs Einträgen, in der Testumgebung keine Auswahl und fester Server', async () => {
  const prod = make().pairing;
  const list = prod.utilities();
  assert.deepEqual(list.map((u) => u.id), ['aewaargau', 'egaettenschwil', 'ewhoefe', 'enthun', 'ibbrugg', 'swisspower']);
  assert.ok(list.every((u) => u.name));
  list[0].name = 'verändert'; // Kopie: die Liste im Modul bleibt unberührt
  assert.notEqual(prod.utilities()[0].name, 'verändert');

  const preview = make({ environment: 'preview' }).pairing;
  assert.deepEqual(preview.utilities(), []);
  const url = new URL(await preview.begin('aewaargau'));
  assert.equal(url.host, 'swisspowerpreview.authentik.code-fabrik.ch');
});
