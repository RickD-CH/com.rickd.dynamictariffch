'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  SETTING_KEY, pickPriceDevice, listPriceDevices, getPriceDevice,
} = require('../lib/PriceDevice');

const dev = (id, name, oauth = false) => ({
  getData: () => ({ id }),
  getName: () => name,
  getStoreValue: (k) => (k === 'oauth' && oauth ? { tokens: {} } : null),
});

test('Preis-Gerät: ohne Wahl gilt das erste Gerät (wie bisher)', () => {
  const a = dev('a', 'Alt');
  const b = dev('b', 'Neu', true);
  assert.equal(pickPriceDevice([a, b], undefined), a);
  assert.equal(pickPriceDevice([a, b], ''), a);
  assert.equal(pickPriceDevice([a, b], null), a);
});

test('Preis-Gerät: die Wahl gilt, auch wenn das Gerät nicht das erste ist', () => {
  const a = dev('a', 'Alt');
  const b = dev('b', 'Neu', true);
  assert.equal(pickPriceDevice([a, b], 'b'), b);
});

test('Preis-Gerät: ein gelöschtes gewähltes Gerät fällt auf das erste zurück, ohne Geräte null', () => {
  const a = dev('a', 'Alt');
  assert.equal(pickPriceDevice([a], 'gelöscht'), a);
  assert.equal(pickPriceDevice([], 'a'), null);
  assert.equal(pickPriceDevice(undefined, 'a'), null);
});

test('Preis-Gerät: Auswahlliste unterscheidet Anmeldung und API-Token', () => {
  const list = listPriceDevices([dev('a', 'Alt'), dev('b', 'Neu', true)]);
  assert.deepEqual(list, [
    { id: 'a', name: 'Alt', mode: 'token' },
    { id: 'b', name: 'Neu', mode: 'oauth' },
  ]);
});

test('Preis-Gerät: getPriceDevice liest die App-Einstellung und übersteht einen fehlenden Treiber', () => {
  const a = dev('a', 'Alt');
  const b = dev('b', 'Neu');
  const homey = (sel) => ({
    settings: { get: (k) => (k === SETTING_KEY ? sel : undefined) },
    drivers: { getDriver: () => ({ getDevices: () => [a, b] }) },
  });
  assert.equal(getPriceDevice(homey('b')), b);
  assert.equal(getPriceDevice(homey(undefined)), a);
  const broken = { settings: { get: () => undefined }, drivers: { getDriver: () => { throw new Error('kein Treiber'); } } };
  assert.equal(getPriceDevice(broken), null);
});

test('Alle Stellen benutzen den gemeinsamen Helfer statt getDevices()[0]', () => {
  const root = path.join(__dirname, '..');
  for (const f of ['api.js', 'widgets/price/api.js', 'widgets/prices/api.js', 'widgets/cost/api.js', 'lib/MeterReader.js', 'lib/ems/EmsController.js']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    assert.ok(!src.includes("getDriver('innostrom').getDevices()[0]"), `${f}: nimmt noch das erste Gerät fest`);
    assert.ok(src.includes('getPriceDevice') || src.includes('PriceDevice.'), `${f}: benutzt den Helfer nicht`);
  }
});
