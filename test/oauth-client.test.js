'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { InnostromClient, InnostromError } = require('../lib/InnostromClient');

/** Session-Attrappe mit zählbarem Erneuern. */
function fakeSession() {
  let n = 1;
  return {
    apiBase: 'https://portal.example/api',
    refreshes: 0,
    async getAccessToken() { return `access-${n}`; },
    async refresh() { this.refreshes += 1; n += 1; },
  };
}

function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    const r = responses.shift();
    if (!r) throw new Error('keine Antwort vorbereitet');
    return { ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => (r.body === undefined ? '' : JSON.stringify(r.body)) };
  };
  fn.calls = calls;
  return fn;
}

const PRICES = { publication_timestamp: '2026-12-08T15:00:00+01:00', prices: [] };
const FROM = new Date('2026-12-08T10:00:00Z');
const TO = new Date('2026-12-08T11:00:00Z');

test('OAuth: Preise werden mit ems_instance_id statt metering_code angefragt, Basis kommt von der Session', async () => {
  const f = fakeFetch([{ status: 200, body: PRICES }]);
  const client = new InnostromClient({ emsInstanceId: 'uuid-1', session: fakeSession(), fetch: f });
  await client.getPrices({ from: FROM, to: TO, tariffType: 'integrated' });
  const u = new URL(f.calls[0].url);
  assert.equal(u.origin + u.pathname, 'https://portal.example/api/v3/customerTariffs');
  assert.equal(u.searchParams.get('ems_instance_id'), 'uuid-1');
  assert.equal(u.searchParams.get('metering_code'), null);
  assert.equal(u.searchParams.get('tariff_type'), 'integrated_complete');
  assert.equal(f.calls[0].opts.headers.Authorization, 'Bearer access-1');
});

test('OAuth: 401 erneuert den Token genau einmal und wiederholt die Anfrage', async () => {
  const f = fakeFetch([{ status: 401, body: { error: 'expired' } }, { status: 200, body: PRICES }]);
  const session = fakeSession();
  const client = new InnostromClient({ emsInstanceId: 'u', session, fetch: f });
  const r = await client.getPrices({ from: FROM, to: TO });
  assert.equal(r.slots.length, 0);
  assert.equal(session.refreshes, 1);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].opts.headers.Authorization, 'Bearer access-2');
});

test('OAuth: 401 auch nach dem Erneuern heisst neu anmelden (AUTH mit reauth), keine Schleife', async () => {
  const f = fakeFetch([{ status: 401, body: { error: 'x' } }, { status: 401, body: { error: 'x' } }]);
  const session = fakeSession();
  const client = new InnostromClient({ emsInstanceId: 'u', session, fetch: f });
  await assert.rejects(() => client.getPrices({ from: FROM, to: TO }), (e) => e.code === 'AUTH' && e.reauth === true);
  assert.equal(session.refreshes, 1);
  assert.equal(f.calls.length, 2);
});

test('OAuth: 403 "not linked" ist ein eigener Fehler (NOT_LINKED), 403 sonst AUTH', async () => {
  const f = fakeFetch([
    { status: 403, body: { error: 'EMS instance is not linked to a metering point.' } },
    { status: 403, body: { error: 'Forbidden' } },
  ]);
  const client = new InnostromClient({ emsInstanceId: 'u', session: fakeSession(), fetch: f });
  await assert.rejects(() => client.getPrices({ from: FROM, to: TO }), (e) => e.code === 'NOT_LINKED' && e.httpStatus === 403 && !e.retryable);
  await assert.rejects(() => client.getPrices({ from: FROM, to: TO }), (e) => e.code === 'AUTH' && e.reauth === true);
});

test('Token-Modus bleibt unverändert: metering_code, kein Erneuern, 401 ist AUTH ohne reauth', async () => {
  const f = fakeFetch([{ status: 200, body: PRICES }, { status: 401, body: { message: 'nope' } }]);
  const client = new InnostromClient({ meteringCode: 'CH123', token: 'Bearer tok', fetch: f });
  await client.getPrices({ from: FROM, to: TO });
  const u = new URL(f.calls[0].url);
  assert.equal(u.searchParams.get('metering_code'), 'CH123');
  assert.equal(u.searchParams.get('ems_instance_id'), null);
  assert.equal(f.calls[0].opts.headers.Authorization, 'Bearer tok');
  await assert.rejects(() => client.getPrices({ from: FROM, to: TO }), (e) => e instanceof InnostromError && e.code === 'AUTH' && !e.reauth);
  assert.equal(f.calls.length, 2);
});

test('emsLink: Status und Verbindungsadresse', async () => {
  const f = fakeFetch([
    { status: 200, body: { link_status: 'link_required', linking_process_redirect_uri: 'https://portal.example/ems_link/new?x=1' } },
    { status: 200, body: { link_status: 'link_established' } },
  ]);
  const client = new InnostromClient({ emsInstanceId: 'u', session: fakeSession(), fetch: f });
  const a = await client.getLink('https://cb.example/cb');
  assert.deepEqual(a, { status: 'link_required', url: 'https://portal.example/ems_link/new?x=1' });
  const u = new URL(f.calls[0].url);
  assert.equal(u.pathname, '/api/v3/emsLink');
  assert.equal(u.searchParams.get('ems_instance_id'), 'u');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://cb.example/cb');
  const b = await client.getLink('https://cb.example/cb');
  assert.deepEqual(b, { status: 'link_established', url: null });
});

test('emsLink: Trennen schickt DELETE und meldet link_removed', async () => {
  const f = fakeFetch([{ status: 200, body: { unlink_status: 'link_removed' } }, { status: 200, body: { unlink_status: 'other' } }]);
  const client = new InnostromClient({ emsInstanceId: 'u', session: fakeSession(), fetch: f });
  assert.equal(await client.unlink(), true);
  assert.equal(f.calls[0].opts.method, 'DELETE');
  assert.equal(await client.unlink(), false);
});

test('emsLink gibt es nur mit Anmeldung beim Netzbetreiber', async () => {
  const client = new InnostromClient({ meteringCode: 'CH1', token: 't', fetch: fakeFetch([]) });
  await assert.rejects(() => client.getLink('x'));
  await assert.rejects(() => client.unlink());
});

test('OAuth braucht eine Instanz-ID', () => {
  assert.throws(() => new InnostromClient({ session: fakeSession() }), /emsInstanceId/);
});
