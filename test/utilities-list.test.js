'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseUtilityList, fetchUtilityList, UTILITIES, idpHost } = require('../lib/Utilities');
const { OAuthPairing } = require('../lib/OAuthPairing');
const { UTILITIES_URL } = require('../lib/OAuthConfig');

const reply = (status, body) => async () => ({ ok: status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

test('Liste: gültige Einträge werden übernommen, Name wird gekürzt von Leerraum', () => {
  const l = parseUtilityList({ utilities: [{ id: 'aewaargau', name: ' AEW ' }, { id: 'neuerversorger', name: 'Neuer Versorger' }] });
  assert.deepEqual(l, [{ id: 'aewaargau', name: 'AEW' }, { id: 'neuerversorger', name: 'Neuer Versorger' }]);
});

test('Liste: Kennungen mit Punkt, Schrägstrich, Grossbuchstaben, Leerzeichen oder Länge ausserhalb 2-40 werden verworfen', () => {
  const bad = ['evil.example.com', 'a/b', 'AEW', 'a b', 'x', 'a'.repeat(41), '', 'ab-cd', 'ab:cd', 'ab@cd'];
  const l = parseUtilityList({ utilities: [...bad.map((id) => ({ id, name: 'X' })), { id: 'gut', name: 'Gut' }] });
  assert.deepEqual(l, [{ id: 'gut', name: 'Gut' }]);
});

test('Liste: ungültige Namen, doppelte Kennungen und falsche Typen werden verworfen', () => {
  const l = parseUtilityList({ utilities: [
    { id: 'aa', name: '' }, { id: 'bb', name: 'x'.repeat(41) }, { id: 'cc', name: '<b>Fett</b>' }, { id: 'dd', name: 5 },
    { id: 7, name: 'Zahl' }, null, 'text', { id: 'ee', name: 'Eins' }, { id: 'ee', name: 'Zwei' },
  ] });
  assert.deepEqual(l, [{ id: 'ee', name: 'Eins' }]);
});

test('Liste: unbrauchbare Dateien ergeben null (dann gilt die eingebaute Liste)', () => {
  for (const raw of [null, undefined, 'x', 5, [], {}, { utilities: 'x' }, { utilities: [] }, { utilities: [{ id: 'A', name: 'x' }] }]) {
    assert.equal(parseUtilityList(raw), null, JSON.stringify(raw));
  }
});

test('Liste: höchstens 100 Einträge', () => {
  const many = Array.from({ length: 150 }, (_, i) => ({ id: `v${String(i).padStart(3, '0')}`, name: `V${i}` }));
  assert.equal(parseUtilityList({ utilities: many }).length, 100);
});

test('Kennung bleibt immer ein Teilname des festen Login-Servers (keine fremde Adresse möglich)', () => {
  const l = parseUtilityList({ utilities: [{ id: 'abc123', name: 'X' }] });
  assert.equal(idpHost(l[0].id), 'abc123.authentik.code-fabrik.ch');
  assert.throws(() => idpHost('evil.example.com'));
});

test('Laden: Erfolg, Fehlerstatus, kaputte Datei und Netzfehler', async () => {
  const good = await fetchUtilityList('https://x/n.json', { fetch: reply(200, { utilities: [{ id: 'abc', name: 'Abc' }] }) });
  assert.deepEqual(good, [{ id: 'abc', name: 'Abc' }]);
  assert.equal(await fetchUtilityList('https://x', { fetch: reply(404, {}) }), null);
  assert.equal(await fetchUtilityList('https://x', { fetch: reply(200, 'kein json') }), null);
  assert.equal(await fetchUtilityList('https://x', { fetch: async () => { throw new Error('offline'); } }), null);
});

test('Adresse der Liste ist https', () => {
  assert.ok(UTILITIES_URL.startsWith('https://') && UTILITIES_URL.endsWith('.json'));
});

function make(loader, now = () => 1000) {
  return new OAuthPairing({
    clientId: 'c', clientSecret: 's', redirectUri: 'https://r', linkRedirectUri: 'https://l', setTimer: () => 0, clearTimer: () => {}, now, loadRemoteUtilities: loader, fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }),
  });
}

test('Pairing: ohne Netz oder mit kaputter Datei gilt die eingebaute Liste', async () => {
  for (const loader of [null, async () => null, async () => [], async () => { throw new Error('offline'); }]) {
    const p = make(loader);
    const l = await p.loadUtilities();
    assert.deepEqual(l.map((u) => u.id), UTILITIES.map((u) => u.id));
  }
});

test('Pairing: ein neuer Netzbetreiber aus der Datei erscheint in der Auswahl und lässt sich wählen', async () => {
  const p = make(async () => [{ id: 'aewaargau', name: 'AEW' }, { id: 'neuerversorger', name: 'Neuer' }]);
  const l = await p.loadUtilities();
  assert.deepEqual(l.map((u) => u.id), ['aewaargau', 'neuerversorger']);
  const url = new URL(await p.begin('neuerversorger'));
  assert.equal(url.host, 'neuerversorger.authentik.code-fabrik.ch');
  // ein Eintrag, der nicht in der Liste steht, fällt auf den Standard zurück
  const url2 = new URL(await p.begin('egaettenschwil'));
  assert.equal(url2.host, 'swisspower.authentik.code-fabrik.ch');
});

test('Pairing: die Liste wird höchstens alle 10 Minuten neu geladen', async () => {
  let t = 1000;
  let calls = 0;
  const p = make(async () => { calls += 1; return [{ id: 'aaa', name: 'A' }]; }, () => t);
  await p.loadUtilities(); await p.loadUtilities();
  assert.equal(calls, 1);
  t += 11 * 60 * 1000;
  await p.loadUtilities();
  assert.equal(calls, 2);
});

test('Pairing: die Testumgebung hat keine Auswahl und lädt nichts', async () => {
  let calls = 0;
  const p = new OAuthPairing({
    clientId: 'c', clientSecret: 's', environment: 'preview', redirectUri: 'https://r', linkRedirectUri: 'https://l', setTimer: () => 0, clearTimer: () => {}, loadRemoteUtilities: async () => { calls += 1; return [{ id: 'aaa', name: 'A' }]; },
  });
  assert.deepEqual(await p.loadUtilities(), []);
  assert.equal(calls, 0);
});
