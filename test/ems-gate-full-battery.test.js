'use strict';

// Prognose-Sperre bei voller Hausbatterie: Überschuss geht ins Auto statt ins Netz (Fund vom 25.12.2026)

const test = require('node:test');
const assert = require('node:assert/strict');
const { forecastGate } = require('../lib/ems/planner/forecastGate');
const { gateHoldsCar } = require('../lib/ems/planner/charger');
const { consumersWidget } = require('../lib/WidgetData');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { PriceFeed } = require('../lib/ems/PriceFeed');
const { PvFeed } = require('../lib/ems/PvFeed');
const { ShadowLog } = require('../lib/ems/ShadowLog');
const { normalizeConfig } = require('../lib/ems/Config');

const T0 = Date.UTC(2026, 11, 25, 11, 30);
const mem = () => {
  const m = new Map();
  return { get: (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), set: (k, v) => m.set(k, JSON.stringify(v)) };
};

test('ab 97 % ist die Sperre offen, auch wenn sie vorher zu war, in beiden Modi', () => {
  const p = (o) => forecastGate({
    mode: 'adaptive', kwh: 5, soc: 97, capacityKwh: 13.8, remainingKwh: 0.3, stale: false, hasBattery: true, wasBlocked: true, ...o,
  });
  assert.deepEqual([p({}).blocked, p({}).reason], [false, 'battery_full']);
  assert.equal(p({ soc: 100 }).blocked, false);
  assert.equal(p({ mode: 'manual' }).blocked, false);
  assert.equal(p({ soc: 96 }).blocked, true, 'darunter gilt die normale Regel');
  assert.equal(p({ mode: 'manual', soc: 96 }).blocked, true);
  assert.equal(p({ mode: 'manual', soc: null }).blocked, true, 'ohne Ladestand gilt sie nicht als voll');
});

const SHARE = {
  socLow: 70, socHigh: 80, pctLow: 20, pctHigh: 80, minSoc: 0,
};

function make({ soc = 85, share = SHARE, restKwh = 0.8 } = {}) {
  const calls = [];
  const i = {
    gridW: 0,
    houseW: 2383,
    pvW: 5000,
    batterySoc: soc,
    batteryW: 2638,
    batteryCapacityKwh: 13.8,
    chargerRead: true,
    chargerConnected: true,
    chargerAllowed: false,
    chargerState: 'x',
    chargerPowerW: 0,
    chargerPhases: 1,
  };
  const config = normalizeConfig({
    enabled: true,
    silent: false,
    devices: { meter: { id: 'm' } },
    battery: { deviceId: 'b', capacityKwh: 13.8 },
    share,
    charger: {
      id: 'c', enabled: true, live: true, phaseSwitch: true,
    },
  });
  const pv = new PvFeed(null, () => {});
  pv.remainingTodayKwh = () => restKwh;
  const runner = new EmsRunner({
    getConfig: () => config,
    prices: new PriceFeed(() => null),
    pv,
    inputs: { chargerInputs: async () => ({ ...i }), consumerStates: async () => new Map() },
    actuators: {
      charger: async (id, c) => {
        calls.push(c);
        return { cmd: c.type };
      },
      consumer: async () => ({}),
    },
    shadowLog: new ShadowLog(mem()),
    store: mem(),
  });
  let t = 0;
  const run = async (s) => {
    for (const end = t + s; t < end; t += 30) await runner.tickCharger(T0 + t * 1000);
  };
  const widget = () => consumersWidget({
    shadow: {
      deviceExists: true, config, car: { connected: true }, charger: { current: runner.chargerCurrent }, shareInfo: runner.shareInfo,
    },
    consumerCurrent: [],
    tz: 'Europe/Zurich',
  }).car.sharePct;
  return {
    config, runner, calls, i, run, widget, started: () => calls.some((c) => c.type === 'start'),
  };
}

test('die Sperre hält das Auto nur unter der oberen Grenze der Aufteilung zurück', () => {
  assert.equal(gateHoldsCar(true, SHARE, 79), true);
  assert.equal(gateHoldsCar(true, SHARE, 80), false, 'genau auf der Grenze gilt die Aufteilung');
  assert.equal(gateHoldsCar(false, SHARE, 75), false);
  assert.equal(gateHoldsCar(true, SHARE, null), true, 'ohne Ladestand wie gemeldet');
  assert.equal(gateHoldsCar(true, { socLow: 0, socHigh: 0 }, 90), true, 'ohne Aufteilung wie gemeldet');
});

test('Messwerte vom 25.12. um 11:28: bei 85 % lädt das Auto trotz Sperre einphasig mit seinem Anteil', async () => {
  const x = make();
  await x.run(180);
  assert.equal(x.runner.gateBlocked, true, 'die Sperre selbst ist weiter aktiv (für Geräte)');
  assert.equal(x.started(), true, x.runner.chargerCurrent.mine.reason);
  const set = x.calls.find((c) => c.type === 'set');
  assert.equal(set.phases, 1);
  assert.ok(set.amps * 230 <= 0.8 * 5000, 'höchstens 80 % der Sonne');
  assert.equal(x.runner.shareInfo.held, false);
  assert.equal(x.widget(), 80);
});

test('zwischen den Grenzen wartet das Auto, die Anzeige sagt es, ab der oberen Grenze lädt es', async () => {
  const x = make({ soc: 78 });
  await x.run(180);
  assert.match(x.runner.chargerCurrent.mine.reason, /Prognose-Sperre/);
  assert.equal(x.started(), false);
  assert.equal(x.runner.shareInfo.held, true);
  assert.equal(x.widget(), 0, 'das Widget verspricht keinen Anteil');
  x.i.batterySoc = 80;
  await x.run(180);
  assert.equal(x.started(), true);
  assert.equal(x.runner.shareInfo.held, false);
  // fällt die Batterie darunter, gilt der Anteil nicht mehr: das Laden stoppt, und die Anzeige sagt es
  Object.assign(x.i, { batterySoc: 79, chargerPowerW: 2070, batteryW: 500 });
  await x.run(60);
  assert.equal(x.calls[x.calls.length - 1].type, 'stop');
  assert.equal(x.runner.shareInfo.held, true);
  assert.equal(x.widget(), 0);
  Object.assign(x.i, { batterySoc: 80, chargerPowerW: 0, batteryW: 2638 });
  const n = x.calls.length;
  await x.run(600);
  assert.equal(x.calls.length, n, 'nach dem Stopp 15 Minuten Pause');
  assert.equal(x.runner.shareInfo.held, true);
  assert.ok(x.runner.shareInfo.pauseMin >= 1 && x.runner.shareInfo.pauseMin <= 6);
  assert.match(x.runner.chargerCurrent.mine.reason, /Prognose-Sperre · Pause \(\d+ min\)/);
  await x.run(400);
  assert.equal(x.calls.length > n, true, 'dann geht es ab der Grenze weiter');
  assert.equal(x.runner.shareInfo.held, false);
});

test('unter der unteren Grenze und bei genug Sonne meldet die Anzeige keine Sperre', async () => {
  const low = make({ soc: 60 });
  await low.run(60);
  assert.equal(low.runner.shareInfo.held, false, 'Anteil 0 % sagt schon alles');
  const sunny = make({ soc: 78, restKwh: 20 });
  await sunny.run(60);
  assert.equal(sunny.runner.shareInfo.held, false);
});

test('obere Grenze 100 %: das Auto wartet bis 97 %, dann geht der Überschuss ins Auto statt ins Netz', async () => {
  const x = make({ soc: 90, share: { ...SHARE, socHigh: 100 } });
  await x.run(180);
  assert.equal(x.started(), false);
  Object.assign(x.i, { batterySoc: 97, batteryW: 0, gridW: -2600 });
  await x.run(180);
  assert.equal(x.runner.gateBlocked, false);
  assert.equal(x.started(), true, x.runner.chargerCurrent.mine.reason);
});

test('genug Sonne erwartet (Sperre offen): unter der oberen Grenze lädt es mit dem kleineren Anteil weiter', async () => {
  const x = make({ soc: 82, restKwh: 20 });
  await x.run(180);
  assert.equal(x.started(), true);
  Object.assign(x.i, { batterySoc: 78, chargerPowerW: 2530, batteryW: 100 });
  await x.run(300);
  assert.equal(x.calls.some((c) => c.type === 'stop'), false, x.runner.chargerCurrent.mine.reason);
});

test('Sofortladen läuft unter der Grenze weiter, danach gilt für die Sonne die normale Grenze', async () => {
  const x = make({ soc: 60 });
  x.config.charger.chargeNow = true;
  await x.run(60);
  x.i.chargerPowerW = 11000;
  await x.run(300);
  assert.equal(x.calls.some((c) => c.type === 'stop'), false);
  assert.equal(x.runner.shareInfo.held, false);
  x.config.charger.chargeNow = false;
  Object.assign(x.i, { batterySoc: 79 });
  await x.run(60);
  assert.equal(x.calls[x.calls.length - 1].type, 'stop');
});
