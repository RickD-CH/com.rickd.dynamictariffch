'use strict';

// Entladesperre, solange das Auto lädt: auch wenn die Batterie schon auf «Normal» steht (Befund am echten Auto, 16.12.2026).

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildCommands, makeBatteryControlState, stepBatteryControl, markSent,
} = require('../lib/ems/planner/batteryControl');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { ShadowLog } = require('../lib/ems/ShadowLog');
const { PriceFeed } = require('../lib/ems/PriceFeed');
const { PvFeed } = require('../lib/ems/PvFeed');
const { normalizeConfig } = require('../lib/ems/Config');
const { protocolWidget } = require('../lib/WidgetData');
const { translate } = require('../lib/ems/reasons');
const { fromLocal } = require('../lib/time');

const MIN = 60_000;
const T0 = fromLocal(2026, 12, 16, 12, 0).getTime();
const at = (m) => T0 + m * MIN;

test('Beginnt das Auto zu laden, wird «Normal» mit gesperrter Entladung gesendet, wiederholt und danach freigegeben', () => {
  const st = makeBatteryControlState();
  const step = (m, carCharging, mode = 'normal') => {
    const r = stepBatteryControl({ st, mode, nowMs: at(m), carCharging, live: true });
    if (r.send) markSent(st, mode, at(m), buildCommands(mode, { normal_discharge: 7000 }, { carCharging }));
    return r.send ? r.reason : null;
  };
  step(0, false);
  assert.equal(step(5, false), 'Start: normal');
  assert.equal(step(6, true), 'Entladung sperren (Auto lädt)');
  assert.equal(step(7, true), null);
  assert.equal(step(16, true), 'Wiederholung');
  assert.equal(step(17, false), 'Entladung freigeben (Auto lädt nicht mehr)');
  assert.equal(step(18, false), null);
});

function setup({ mode = 'normal' } = {}) {
  const sent = [];
  const car = { w: 0 };
  const m = new Map();
  const config = {
    enabled: true, silent: false, devices: { meter: { id: 'meter' } }, charger: { id: 'wb', enabled: true }, battery: { deviceId: 'bat', control: { enabled: true, live: true, normalDischargeW: 7000 } },
  };
  const runner = new EmsRunner({
    getConfig: () => normalizeConfig(config),
    prices: new PriceFeed(() => null),
    pv: new PvFeed(null, () => {}),
    inputs: {
      chargerInputs: async () => ({
        gridW: 0, houseW: 500, pvW: 0, batterySoc: 50, batteryW: 0, chargerRead: true, chargerConnected: true, chargerPowerW: car.w, chargerState: 'plugged_in',
      }),
      consumerStates: async () => new Map(),
    },
    actuators: {
      battery: async (id, cmds) => {
        sent.push(cmds[0].values.discharge); return [];
      },
      charger: async () => ({}),
    },
    shadowLog: new ShadowLog({ get() {}, set() {} }),
    store: { get: (k) => m.get(k), set: (k, v) => m.set(k, JSON.parse(JSON.stringify(v))) },
  });
  // Die Batterie steht schon auf dem Modus (ein früherer Batterie-Lauf hat ihn gesendet)
  Object.assign(runner.batteryCtl, {
    warm: true, liveSeen: true, lastMode: mode, lastSentAt: at(0), pendingRestore: false,
  });
  const tick = async (min) => {
    await runner.tickCharger(at(min));
    await runner.carLockRun;
  };
  return { runner, sent, car, tick };
}

test('Der schnelle Wallbox-Lauf sperrt sofort und gibt erst 2 Minuten nach dem Laden wieder frei', async () => {
  const { runner, sent, car, tick } = setup();
  await tick(1);
  assert.deepEqual(sent, [], 'Auto lädt nicht: nichts zu tun');
  car.w = 11000;
  await tick(2);
  assert.deepEqual(sent, [0]);
  assert.equal(runner.batteryEvents.at(-1).locked, true);
  await tick(2.25);
  assert.deepEqual(sent, [0], 'nicht bei jedem Lauf nochmals');
  car.w = 0; // kurze Pause (Phasenwechsel)
  await tick(3);
  assert.deepEqual(sent, [0]);
  car.w = 11000;
  await tick(3.5);
  car.w = 0;
  await tick(5);
  assert.deepEqual(sent, [0], 'noch keine 2 Minuten');
  await tick(5.75);
  assert.deepEqual(sent, [0, 7000]);
  assert.equal(runner.batteryEvents.at(-1).locked, undefined);
});

test('Bei «Halten» oder «Laden» greift der schnelle Lauf nicht ein', async () => {
  for (const mode of ['hold', 'charge']) {
    const { sent, car, tick } = setup({ mode });
    car.w = 11000;
    await tick(1);
    assert.deepEqual(sent, [], mode);
  }
});

test('Protokoll zeigt die Sperre als eigenen Eintrag, die Gründe sind übersetzt', () => {
  const ev = (m, extra = {}) => ({
    ts: at(m), mode: 'normal', live: true, reason: '', cards: [], ...extra,
  });
  const p = protocolWidget({
    cfg: normalizeConfig({ enabled: true }), batteryEvents: [ev(0), ev(1, { locked: true }), ev(9)], tz: 'Europe/Zurich', nowMs: at(10),
  });
  assert.deepEqual(p.rows.filter((r) => r.code.startsWith('bat.')).map((r) => r.code).reverse(), ['bat.normal', 'bat.locked', 'bat.normal']);
  for (const text of ['Entladung sperren (Auto lädt)', 'Auto lädt', 'Auto lädt nicht mehr']) {
    for (const lang of ['en', 'fr', 'it']) assert.notEqual(translate(text, lang), text, `${lang} ${text}`);
  }
});
