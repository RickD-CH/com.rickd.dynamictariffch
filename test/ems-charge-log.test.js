'use strict';

// Ladeprotokoll: Aufteilung Netz / Sonne / Batterie, Kosten, Beginn und Ende eines Vorgangs

const test = require('node:test');
const assert = require('node:assert/strict');
const { ChargeLog, splitPower, KEEP } = require('../lib/ems/ChargeLog');

const T0 = 1_800_000_000_000;
const MIN = 60 * 1000;
const memStore = () => {
  const m = new Map();
  return { get: (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), set: (k, v) => m.set(k, JSON.stringify(v)) };
};

/** minutes Minuten lang jede Minute ein Lauf mit denselben Werten. */
function run(log, from, minutes, v) {
  for (let m = from; m <= from + minutes; m += 1) {
    log.record({ nowMs: T0 + m * MIN, connected: true, powerW: 6000, gridW: 0, batteryW: 0, priceRp: 20, feedInRp: 10, ...v });
  }
}

test('Aufteilung: Netzbezug zuerst, dann Batterie, der Rest ist Sonne', () => {
  assert.deepEqual(splitPower(6000, 2000, -1000), { p: 6000, grid: 2000, bat: 1000, pv: 3000, unk: 0 });
  assert.deepEqual(splitPower(6000, 9000, 0), { p: 6000, grid: 6000, bat: 0, pv: 0, unk: 0 }, 'nie mehr als das Auto zieht');
  assert.deepEqual(splitPower(6000, -500, 1500), { p: 6000, grid: 0, bat: 0, pv: 6000, unk: 0 }, 'Einspeisung und Batterie lädt: alles Sonne');
  assert.equal(splitPower(6000, null, 0).unk, 6000, 'ohne Netzmessung nicht als Sonne zählen');
});

test('Ein Vorgang vom Anstecken bis zum Abstecken: kWh, Solaranteil, Netzkosten und entgangene Vergütung', () => {
  const done = [];
  const log = new ChargeLog({ onFinished: (s) => done.push(s) });
  run(log, 0, 60, { gridW: 2000 }); // eine Stunde 6 kW, davon 2 kW aus dem Netz
  assert.equal(log.active, true);
  log.record({ nowMs: T0 + 60 * MIN, connected: false, powerW: 0, gridW: 0, batteryW: 0 });
  assert.equal(done.length, 1);
  const s = done[0];
  assert.equal(s.kwh, 6);
  assert.equal(s.grid, 2);
  assert.equal(s.pv, 4);
  assert.equal(s.solarPct, 67);
  assert.equal(s.chf, 0.4, '2 kWh zu 20 Rp.');
  assert.equal(s.feedChf, 0.4, '4 kWh zu 10 Rp.');
  assert.equal(s.end - s.start, 60 * MIN);
  assert.equal(log.active, false);
});

test('Nur angesteckt ohne Laden gibt keinen Eintrag, ohne Preis zählt die Netzenergie als unbewertet', () => {
  const done = [];
  const log = new ChargeLog({ onFinished: (s) => done.push(s) });
  run(log, 0, 5, { powerW: 0 });
  log.record({ nowMs: T0 + 6 * MIN, connected: false, powerW: 0 });
  assert.equal(done.length, 0);
  run(log, 10, 60, { gridW: 6000, priceRp: null });
  log.record({ nowMs: T0 + 70 * MIN, connected: false, powerW: 6000, gridW: 6000, priceRp: null });
  assert.equal(done[0].chf, 0);
  assert.ok(done[0].noPrice > 5.9, 'die Netzenergie ohne Preis ist ausgewiesen');
});

test('Neustart der App: der laufende Vorgang läuft weiter, die Lücke wird nicht hochgerechnet; nicht lesbare Wallbox beendet nichts', () => {
  const store = memStore();
  const a = new ChargeLog({ store });
  run(a, 0, 30, {});
  const b = new ChargeLog({ store });
  assert.equal(b.active, true);
  b.record({ nowMs: T0 + 31 * MIN, read: false, connected: false, powerW: 0 });
  assert.equal(b.active, true, 'nicht lesbar ist nicht abgesteckt');
  run(b, 150, 10, {}); // zwei Stunden ohne Lauf
  const v = b.state(T0 + 160 * MIN).current;
  assert.equal(v.kwh, 4.6, '30 min davor, höchstens 6 min für die Lücke, 10 min danach zu 6 kW');
  b.record({ nowMs: T0 + 161 * MIN, connected: false, powerW: 0 });
  assert.equal(new ChargeLog({ store }).state(T0).sessions.length, 1, 'beendet und gespeichert');
});

test('Es bleiben höchstens die letzten Vorgänge', () => {
  const log = new ChargeLog();
  for (let n = 0; n < KEEP + 5; n += 1) {
    run(log, n * 10, 2, {});
    log.record({ nowMs: T0 + (n * 10 + 3) * MIN, connected: false, powerW: 0, gridW: 0 });
  }
  assert.equal(log.sessions.length, KEEP);
  assert.equal(log.state(T0, 3).sessions.length, 3);
  assert.ok(log.state(T0, 3).sessions[0].start > log.state(T0, 3).sessions[1].start, 'neueste zuerst');
});

// ---------------------------------------------------------------- im Regler verdrahtet

const { EmsRunner } = require('../lib/ems/EmsRunner');
const { normalizeConfig } = require('../lib/ems/Config');

test('Regler: das Protokoll läuft auch ohne EMS-Steuerung der Wallbox und prüft bei angestecktem Auto alle 30 s', async () => {
  let connected = true;
  const done = [];
  const store = memStore();
  const cfg = normalizeConfig({ enabled: true, charger: { id: 'wb', enabled: false } });
  const runner = new EmsRunner({
    getConfig: () => cfg,
    prices: { fetchedAt: T0, refresh: async () => {}, getSlots: () => [{ start: Math.floor(T0 / 900000) * 900000, price: 30 }] },
    pv: { fetchedAt: T0, refresh: async () => {}, remainingTodayKwh: () => null, forecastKwh: () => null, kwAt: () => null, rawKwAt: () => null, isStale: () => true },
    inputs: {
      chargerInputs: async () => ({
        gridW: 4000, houseW: 4000, pvW: 0, batterySoc: 50, batteryW: 0, chargerRead: true, chargerConnected: connected, chargerPowerW: connected ? 4000 : 0,
      }),
    },
    shadowLog: { record: () => {} },
    store,
    onChargeFinished: (s) => done.push(s),
  });
  assert.equal(await runner.tickCharger(T0), 30 * 1000);
  await runner.tickCharger(T0 + 30 * 1000);
  assert.equal(runner.chargeLog.active, true);
  await runner.tickCharger(T0 + 3 * MIN);
  connected = false;
  await runner.tickCharger(T0 + 4 * MIN);
  assert.equal(done.length, 1);
  assert.equal(done[0].solarPct, 0, 'alles aus dem Netz');
  assert.ok(done[0].kwh > 0.2);
});
