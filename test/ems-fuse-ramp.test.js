'use strict';

// Hausanschluss-Schutz: kein Fehlalarm, wenn die Wallbox anläuft (Messwerte vom 24.12.2026)

const test = require('node:test');
const assert = require('node:assert/strict');
const { chargerCapAmps, settleCap, makeFuseState } = require('../lib/ems/planner/fuse');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { EmsController } = require('../lib/ems/EmsController');
const { PriceFeed } = require('../lib/ems/PriceFeed');
const { PvFeed } = require('../lib/ems/PvFeed');
const { ShadowLog } = require('../lib/ems/ShadowLog');
const { normalizeConfig } = require('../lib/ems/Config');

const T0 = Date.UTC(2026, 11, 24, 10, 38);
const mem = () => {
  const m = new Map();
  return { get: (k) => (m.has(k) ? m.get(k) : null), set: (k, v) => m.set(k, v) };
};
const FULL = [29.7, 24.5, 32.5];

test('Gemessen 11:38:41 und 11:30:24: der gerechnete freie Strom ist zu tief, er gilt erst nach der Bestätigung', () => {
  for (const [phasesA, chargerW, raw] of [[FULL, 4506, 10], [[26.2, 20, 20], 2591, 13]]) {
    const cap = (w) => chargerCapAmps({
      phasesA, limit: 36, chargerW: w, chargerPhases: 3, maxAmps: 16,
    });
    assert.equal(cap(chargerW), raw);
    const st = makeFuseState();
    const step = (r, s) => settleCap({
      st, raw: r, maxAmps: 16, commanded: 16, running: true, over: false, nowMs: T0 + s * 1000,
    });
    assert.deepEqual(step(raw, 0), { cap: 16, throttled: false });
    assert.deepEqual(step(cap(9900), 15), { cap: 16, throttled: false }, 'die nächste Messung gibt den vollen Strom frei');
    assert.equal(st.cutSince, null);
  }
});

test('settleCap: bestätigt nach 10 s, sofort bei Überlast und vor dem Start, nie erhöhen', () => {
  const run = (over = {}) => {
    const st = makeFuseState();
    return (raw, s, more = {}) => settleCap({
      st, raw, maxAmps: 16, commanded: 16, running: true, over: false, nowMs: T0 + s * 1000, ...over, ...more,
    });
  };
  const a = run();
  assert.equal(a(12, 0).cap, 16);
  assert.equal(a(12, 5).cap, 16);
  assert.deepEqual(a(12, 15), { cap: 12, throttled: true });
  assert.deepEqual(run()(12, 0, { over: true }), { cap: 12, throttled: true }, 'Überlast');
  assert.equal(run()(7, 0, { running: false, commanded: null }).cap, 7, 'vor dem Start');
  assert.equal(run()(10, 0, { commanded: 8 }).cap, 10, 'lädt mit 8 A: höchstens 10 A');
  assert.equal(run()(6, 0, { commanded: 8 }).cap, 8, 'unbestätigt: bei 8 A bleiben, nicht erhöhen');
  assert.deepEqual(run()(null, 0), { cap: null, throttled: false });
});

function make() {
  const calls = [];
  const i = {
    gridW: 500, houseW: 500, pvW: 0, batterySoc: 90, batteryW: 0, chargerRead: true, chargerConnected: true, chargerState: 'x', chargerPowerW: 0, chargerPhases: 3, phaseA: [15.1, 9.9, 18],
  };
  const config = normalizeConfig({
    enabled: true,
    silent: false,
    devices: { meter: { id: 'm' } },
    charger: {
      id: 'c', enabled: true, live: true, chargeNow: true, maxAmps: 16, minAmps: 6, phases: 3,
    },
    fuse: {
      enabled: true, live: true, amps: 40, reservePct: 90, caps: ['a', 'b', 'c'], shed: [{ kind: 'charger' }],
    },
  });
  const runner = new EmsRunner({
    getConfig: () => config,
    prices: new PriceFeed(() => null),
    pv: new PvFeed(null, () => {}),
    inputs: { chargerInputs: async () => ({ ...i }), consumerStates: async () => new Map(), shedStates: async () => new Map() },
    actuators: {
      charger: async (id, c) => {
        calls.push(c); return { cmd: c.type };
      },
      consumer: async () => ({}),
    },
    shadowLog: new ShadowLog(mem()),
    store: mem(),
  });
  return { runner, calls, i };
}

test('Runner: Anlaufen wie am 24.12. - keine Drosselung, kein Eintrag; echte Überlast drosselt sofort', async () => {
  const { runner, calls, i } = make();
  await runner.tickCharger(T0);
  await runner.tickCharger(T0 + 15000);
  assert.ok(calls.some((c) => c.type === 'set' && c.amps === 16));
  calls.length = 0;
  Object.assign(i, { phaseA: FULL, chargerPowerW: 4506 });
  await runner.tickCharger(T0 + 30000);
  Object.assign(i, { chargerPowerW: 9900 });
  await runner.tickCharger(T0 + 45000);
  assert.deepEqual([calls, runner.fuseEvents, runner.fuseCurrent.capAmps], [[], [], 16]);
  Object.assign(i, { phaseA: [29.7, 24.5, 38] });
  await runner.tickCharger(T0 + 60000);
  assert.deepEqual(calls.map((c) => [c.type, c.amps]), [['set', 12]]);
  assert.deepEqual(runner.fuseEvents.map((e) => [e.action, e.over]), [['over', undefined], ['throttle', true]]);
});

test('Runner: bleibt der freie Strom knapp, wird mit der nächsten Messung vorbeugend gedrosselt', async () => {
  const { runner, calls, i } = make();
  await runner.tickCharger(T0);
  await runner.tickCharger(T0 + 15000);
  calls.length = 0;
  // Leistung schwächer als befohlen (z. B. das Auto begrenzt auf 12 A): das Haus braucht 22 A, 14 A sind frei
  Object.assign(i, { phaseA: [34, 24, 24], chargerPowerW: 12 * 690 });
  await runner.tickCharger(T0 + 30000);
  assert.deepEqual(calls, []);
  await runner.tickCharger(T0 + 45000);
  assert.deepEqual(calls.map((c) => [c.type, c.amps]), [['set', 14]]);
  assert.deepEqual(runner.fuseEvents.map((e) => [e.action, e.over]), [['throttle', false]]);
});

test('Auslöser «überlastet»: nur bei wirklicher Überlast, nicht bei vorbeugendem Drosseln', () => {
  const fired = [];
  const self = Object.assign(Object.create(EmsController.prototype), {
    app: { error() {} }, homey: { i18n: { getLanguage: () => 'de' } }, emsDevice: { fireError() {}, fireFuse: (a, p, text) => fired.push(text) }, _timeline() {}, runner: { fuseEvents: [] },
  });
  self._fireEvents(1);
  const e = (ts, action, over) => ({
    ts, action, over, maxA: 32.5, phase: 3, live: true, capAmps: 10,
  });
  self.runner.fuseEvents = [e(2, 'throttle', false), e(3, 'throttle_end', false)];
  self._fireEvents(3);
  assert.deepEqual(fired, []);
  self.runner.fuseEvents.push(e(4, 'over'), e(5, 'throttle', true));
  self._fireEvents(5);
  assert.deepEqual(fired, ['Grenze überschritten', 'Wallbox auf 10 A gedrosselt']);
});
