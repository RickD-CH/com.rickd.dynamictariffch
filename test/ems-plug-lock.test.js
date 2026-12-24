'use strict';

// Einstellung «Beim Einstecken nicht von selbst laden»: Wallbox ohne Auto sperren (Messung vom 24.12.2026)

const test = require('node:test');
const assert = require('node:assert/strict');
const { makePlugLock, stepPlugLock, WARN_LOCK } = require('../lib/ems/planner/plugLock');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { Inputs } = require('../lib/ems/Inputs');
const { PriceFeed } = require('../lib/ems/PriceFeed');
const { PvFeed } = require('../lib/ems/PvFeed');
const { ShadowLog } = require('../lib/ems/ShadowLog');
const { normalizeConfig } = require('../lib/ems/Config');
const { translate } = require('../lib/ems/reasons');

const T0 = Date.UTC(2026, 11, 24, 10, 42);
const mem = () => {
  const m = new Map();
  return { get: (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), set: (k, v) => m.set(k, JSON.stringify(v)) };
};

function make({
  plugLock = true, store = mem(), live = true, obeys = true, resets = 1,
} = {}) {
  const calls = [];
  const box = { connected: true, allowed: false, resets };
  const state = {
    config: null,
    i: {
      gridW: 500, houseW: 500, pvW: 0, batterySoc: 40, batteryW: 0, chargerRead: true, chargerState: 'x', chargerPowerW: 0, chargerPhases: 3,
    },
  };
  const set = (over = {}, top = {}) => {
    state.config = normalizeConfig({
      enabled: true,
      silent: false,
      devices: { meter: { id: 'm' } },
      charger: {
        id: 'c', enabled: true, live, plugLock, ...over,
      },
      ...top,
    });
  };
  set();
  const runner = new EmsRunner({
    getConfig: () => state.config,
    prices: new PriceFeed(() => null),
    pv: new PvFeed(null, () => {}),
    inputs: { chargerInputs: async () => ({ ...state.i, chargerConnected: box.connected, chargerAllowed: box.allowed }), consumerStates: async () => new Map() },
    actuators: {
      charger: async (id, c) => {
        calls.push(c.type);
        if (obeys) box.allowed = c.type !== 'stop';
        return { cmd: c.type };
      },
      consumer: async () => ({}),
    },
    shadowLog: new ShadowLog(mem()),
    store,
  });
  const ticks = async (from, to) => {
    for (let s = from; s <= to; s += 30) await runner.tickCharger(T0 + s * 1000);
  };
  return {
    runner, calls, box, state, set, store, ticks,
  };
}

test('Ablauf wie gemessen: 30 s nach dem Abstecken gibt sich die Wallbox frei, die App sperrt einmal, das Einstecken lädt nichts', async () => {
  const x = make();
  await x.ticks(0, 30);
  x.box.connected = false;
  await x.ticks(60, 60);
  assert.deepEqual(x.calls, [], 'noch gesperrt: kein Befehl');
  x.box.allowed = true;
  await x.ticks(90, 600);
  assert.deepEqual(x.calls, ['stop'], 'genau ein Befehl');
  assert.match(x.runner.chargerCurrent.mine.reason, /Wallbox gesperrt$/);
  assert.match(translate(x.runner.chargerCurrent.mine.reason, 'en'), /wallbox locked$/);
  x.box.connected = true;
  await x.ticks(630, 700);
  assert.equal(x.box.allowed, false);
  assert.deepEqual(x.calls, ['stop']);
  assert.doesNotMatch(x.runner.chargerCurrent.mine.reason, /gesperrt/);
});

test('Ausgeschaltet, nicht live oder ohne Meldung der Wallbox: kein Befehl', async () => {
  for (const o of [{ plugLock: false }, { live: false }, {}]) {
    const x = make(o);
    x.box.connected = false;
    x.box.allowed = Object.keys(o).length ? true : null;
    await x.ticks(0, 300);
    assert.deepEqual(x.calls, []);
  }
  // Standard ein, auch für bestehende Konfigurationen ohne den Wert; ausgeschaltet bleibt aus
  assert.deepEqual([undefined, true, false].map((v) => normalizeConfig({ charger: { plugLock: v } }).charger.plugLock), [true, true, false]);
});

test('Ohne Wirkung: höchstens drei Versuche je Abstecken, dann eine Meldung; nach dem nächsten Auto beginnt es neu', async () => {
  const x = make({ obeys: false });
  x.box.connected = false;
  x.box.allowed = true;
  await x.ticks(0, 900);
  assert.deepEqual(x.calls, ['stop', 'stop', 'stop']);
  assert.equal(x.runner.chargerCurrent.warning, WARN_LOCK);
  assert.notEqual(translate(WARN_LOCK, 'fr'), WARN_LOCK);
  x.box.connected = true; x.box.allowed = false;
  await x.ticks(930, 930);
  assert.equal(x.runner.chargerCurrent.warning, null);
  x.box.connected = false; x.box.allowed = true;
  await x.ticks(960, 960);
  assert.equal(x.calls.length, 4);
});

test('Der Merker wird nur bei einer Änderung gespeichert', async () => {
  const store = mem();
  const writes = [];
  const { set } = store;
  store.set = (k, v) => {
    if (/plugLock/.test(k)) writes.push(v);
    set(k, v);
  };
  const x = make({ store });
  await x.ticks(0, 60);
  x.box.connected = false; x.box.allowed = true;
  await x.ticks(90, 900);
  x.box.connected = true;
  await x.ticks(930, 1200);
  assert.deepEqual(writes, ['c', null]);
});

test('Einstellung ausgeschaltet: die eigene Sperre wird aufgehoben, auch nach einem Neustart', async () => {
  const store = mem();
  const a = make({ store });
  a.box.connected = false; a.box.allowed = true;
  await a.ticks(0, 120);
  assert.deepEqual(a.calls, ['stop']);
  const b = make({ store, plugLock: false });
  b.box.connected = false; b.box.allowed = false;
  await b.ticks(0, 120);
  assert.deepEqual(b.calls, ['start']);
  assert.equal(b.box.allowed, true);
});

test('EMS aus oder Testmodus: die Sperre wird aufgehoben; scheitert der Befehl, bleibt sie für einen neuen Versuch gemerkt', async () => {
  const x = make();
  x.box.connected = false; x.box.allowed = true;
  await x.ticks(0, 60);
  const real = x.runner.actuators.charger;
  x.runner.actuators.charger = async () => {
    throw new Error('Zeitüberschreitung');
  };
  const failed = [];
  assert.deepEqual(await x.runner.releaseAreas(x.state.config, ['charger'], T0 + 70000, { failed }), []);
  assert.deepEqual(failed, ['charger']);
  x.runner.actuators.charger = real;
  assert.deepEqual(await x.runner.releaseAreas(x.state.config, ['charger'], T0 + 80000), ['charger']);
  assert.deepEqual(x.calls, ['stop', 'start']);
  assert.deepEqual(await x.runner.releaseAreas(x.state.config, ['charger'], T0 + 90000), [], 'nur einmal');
});

test('stepPlugLock: nicht bei «Sofort laden», unbekanntem Zustand oder fliessendem Strom; andere Wallbox vergisst die Sperre', () => {
  const step = (over, st = makePlugLock()) => stepPlugLock({
    st, on: true, chargerId: 'c', connected: false, stateKnown: true, allowed: true, powerW: 0, chargeNow: false, nowMs: T0, ...over,
  }).cmd;
  assert.equal(step({}), 'stop');
  assert.equal(step({ chargeNow: true }), null);
  assert.equal(step({ stateKnown: false }), null);
  assert.equal(step({ powerW: 9900 }), null);
  assert.equal(step({ on: false, chargerId: 'neu', allowed: false }, makePlugLock('alt')), null);
});

test('Inputs: Freigabe der Wallbox, null wenn sie sie nicht meldet', async () => {
  const cfg = normalizeConfig({ charger: { id: 'w' } });
  const read = async (caps, available = true) => {
    const inp = new Inputs({}, () => {});
    inp._device = async () => ({ available, caps });
    return (await inp.chargerInputs(cfg)).chargerAllowed;
  };
  assert.equal(await read({ evcharger_charging: { value: true } }), true);
  assert.equal(await read({ evcharger_charging: { value: false } }), false);
  assert.equal(await read({}), null);
  assert.equal(await read({ evcharger_charging: { value: true } }, false), null);
});
