'use strict';

// Messprotokoll zum Ladestand des Autos: nur Aufzeichnung (gemeldet, gerechnet, Energie der Wallbox)

const test = require('node:test');
const assert = require('node:assert/strict');
const { CarSocLog, KEEP } = require('../lib/ems/CarSocLog');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { Inputs } = require('../lib/ems/Inputs');
const { normalizeConfig } = require('../lib/ems/Config');

const T0 = Date.UTC(2026, 11, 24, 2, 0);
const S = 1000;
const mem = () => {
  const m = new Map();
  let writes = 0;
  return {
    get: (k) => (m.has(k) ? JSON.parse(m.get(k)) : null),
    set: (k, v) => {
      writes += 1; m.set(k, JSON.stringify(v));
    },
    writes: () => writes,
  };
};
const base = {
  read: true, connected: true, powerW: 0, soc: 80, carAt: T0 - 60 * S, est: 80, meterKwh: 100, mode: 'idle', state: 'planned',
};

test('Eintrag bei Beginn, Meldung, Ende der Ladeleistung und Abstecken; bei einer Meldung gilt der gerechnete Stand davor', () => {
  const store = mem();
  const log = new CarSocLog({ store });
  log.record({ ...base, nowMs: T0 });
  for (let k = 1; k <= 20; k += 1) {
    log.record({
      ...base, nowMs: T0 + k * 30 * S, powerW: 12000, est: 80 + k * 0.1, meterKwh: 100 + k * 0.1,
    });
  }
  const t = T0 + 21 * 30 * S;
  log.record({
    ...base, nowMs: t, powerW: 12000, soc: 81.5, carAt: t - 5 * S, est: 81.5, meterKwh: 102.1,
  });
  log.record({
    ...base, nowMs: t + 30 * S, powerW: 0, soc: 81.5, carAt: t - 5 * S, est: 81.6, meterKwh: 102.1,
  });
  log.record({
    ...base, nowMs: t + 60 * S, connected: false, soc: 81.5, carAt: t - 5 * S, est: 81.6, meterKwh: 102.1,
  });
  assert.deepEqual(log.entries.map((e) => e.kind), ['watch', 'start', 'report', 'stop', 'end']);
  const r = log.entries[2];
  assert.equal(r.soc, 81.5);
  assert.equal(r.est, 82, 'gerechnet unmittelbar vor der Meldung');
  assert.ok(Math.abs(r.kwh - 2.1) < 0.001, `21 Läufe zu 0.1 kWh, war ${r.kwh}`);
  assert.equal(r.meter, 102.1);
  assert.equal(r.carAt, t - 5 * S);
  assert.equal(store.writes(), 5, 'nur bei Ereignissen gespeichert');
  assert.equal(new CarSocLog({ store }).entries.length, 5, 'übersteht einen Neustart');
});

test('Gleicher Wert mit neuem Zeitpunkt ist eine Meldung, gleicher Zeitpunkt nicht', () => {
  const log = new CarSocLog();
  log.record({ ...base, nowMs: T0 });
  log.record({ ...base, nowMs: T0 + 30 * S });
  assert.equal(log.entries.length, 1);
  log.record({ ...base, nowMs: T0 + 60 * S, carAt: T0 + 50 * S });
  assert.deepEqual(log.entries.map((e) => e.kind), ['watch', 'report']);
});

test('Nicht angesteckt oder Wallbox nicht lesbar: nichts schreiben, die Lücke nicht hochrechnen', () => {
  const log = new CarSocLog();
  log.record({ ...base, nowMs: T0, connected: false });
  assert.equal(log.entries.length, 0);
  log.record({ ...base, nowMs: T0, powerW: 12000 });
  log.record({
    ...base, nowMs: T0 + 60 * S, read: false, connected: false, powerW: null,
  });
  log.record({ ...base, nowMs: T0 + 120 * S, powerW: 0 });
  assert.deepEqual(log.entries.map((e) => [e.kind, e.kwh]), [['watch', 0], ['stop', 0]]);
});

test('Höchstens 300 Einträge', () => {
  const log = new CarSocLog();
  for (let k = 0; k <= KEEP + 20; k += 1) log.record({ ...base, nowMs: T0 + k * S, carAt: T0 + k * S });
  assert.equal(log.entries.length, KEEP);
});

test('Inputs: Zeitpunkt der Meldung und Zählerstand der Wallbox; fehlen sie, null', async () => {
  const cfg = normalizeConfig({ charger: { id: 'w' }, car: { deviceId: 'a', socCapability: 'measure_battery' } });
  const read = async (devs) => {
    const inp = new Inputs({ log: () => {} });
    inp._device = async (id) => devs[id] || null;
    return inp.chargerInputs(cfg);
  };
  const at = '2026-12-24T02:00:00.000Z';
  const a = await read({ a: { available: true, caps: { measure_battery: { value: 88.4, lastUpdated: at } } }, w: { available: true, caps: { meter_power: { value: 22.4 } } } });
  assert.deepEqual([a.carSoc, a.carSocAt, a.chargerMeterKwh], [88.4, Date.parse(at), 22.4]);
  const b = await read({ a: { available: true, caps: { measure_battery: { value: 88.4 } } }, w: { available: true, caps: {} } });
  assert.deepEqual([b.carSocAt, b.chargerMeterKwh], [null, null]);
});

test('EmsRunner schreibt mit, sobald Auto und Wallbox gewählt sind, und nur dann', () => {
  const call = (car) => {
    const r = Object.create(EmsRunner.prototype);
    Object.assign(r, {
      carSocLog: new CarSocLog(), carSocEst: 88.4, chargerCurrent: { mine: { mode: 'idle' } }, carCurrent: { state: 'planned' }, log: () => {},
    });
    r._recordCarSoc(normalizeConfig({ charger: { id: 'w' }, car }), {
      chargerRead: true, chargerConnected: true, chargerPowerW: 0, carSoc: 88.4, carSocAt: T0, chargerMeterKwh: 22.4,
    }, T0);
    return r.carSocLog.entries;
  };
  assert.deepEqual(call({ deviceId: 'a', capacityKwh: 54 }), [{
    at: T0, kind: 'watch', soc: 88.4, carAt: T0, est: 88.4, kwh: 0, meter: 22.4, w: 0, mode: 'idle', car: 'planned',
  }]);
  assert.equal(call({ deviceId: '' }).length, 0);
});
