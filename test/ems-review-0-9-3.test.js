'use strict';

// Befunde aus der Prüfung vom 23.12.2026: Hausanschluss-Schutz, Batterie, E-Auto.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { EmsController } = require('../lib/ems/EmsController');
const { Inputs, chargerConnected, phasesOf } = require('../lib/ems/Inputs');
const { chargerCapAmps } = require('../lib/ems/planner/fuse');
const { ShadowLog } = require('../lib/ems/ShadowLog');
const { PriceFeed } = require('../lib/ems/PriceFeed');
const { PvFeed } = require('../lib/ems/PvFeed');
const { normalizeConfig } = require('../lib/ems/Config');
const { carPlan } = require('../lib/ems/planner/carSchedule');
const { protocolWidget } = require('../lib/WidgetData');
const { translate } = require('../lib/ems/reasons');
const { fromLocal } = require('../lib/time');

const TZ = 'Europe/Zurich';
const Q = 15 * 60000;
const day0 = fromLocal(2026, 12, 21, 0, 0).getTime();
const at = (h, m = 0, s = 2) => day0 + (h * 60 + m) * 60000 + s * 1000;
// Mittags 32.5 Rp., ab 14:15 34.5 Rp. (weniger als 3 Rp. mehr), Abend 42 Rp., Nacht 14 Rp.
const priceAt = (h) => (h < 6 ? 0.14 : (h < 9 ? 0.36 : (h < 14.25 ? 0.325 : (h < 17 ? 0.345 : (h < 21 ? 0.42 : 0.33)))));
const priceStore = {
  range: (a, b) => Array.from({ length: 192 }, (_, n) => ({ start: new Date(day0 + n * Q), end: new Date(day0 + (n + 1) * Q), integrated: priceAt((n % 96) / 4) })).filter((s) => s.start >= a && s.start < b),
  value: (s) => s.integrated,
};
const mem = () => {
  const m = new Map(); return { get: (k) => m.get(k), set: (k, v) => m.set(k, JSON.parse(JSON.stringify(v))) };
};

function setup(cfg, values = {}, { store = mem(), shed = null, onChargeFinished = null, isActive } = {}) {
  const calls = [];
  const state = {
    sauna: true,
    i: {
      gridW: 500, houseW: 500, pvW: 0, batterySoc: 45, batteryW: 0, batteryCapacityKwh: 13.8, chargerRead: true, chargerConnected: true, chargerState: 'x', chargerPowerW: 0, chargerPhases: 3, ...values,
    },
  };
  const config = normalizeConfig({ enabled: true, silent: false, devices: { meter: { id: 'm' } }, ...cfg });
  const runner = new EmsRunner({
    getConfig: () => config,
    prices: new PriceFeed(() => ({ priceStore })),
    pv: new PvFeed(null, () => {}),
    inputs: {
      battery: async () => ({ soc: state.i.batterySoc, capacityKwh: 13.8, error: null }),
      chargerInputs: async () => ({ ...state.i }),
      consumerStates: async () => new Map(),
      shedStates: async (ids) => new Map(ids.map((id) => [id, { available: true, on: state.sauna, ...(state.shedState || {}) }])),
    },
    actuators: {
      charger: async (id, c) => { calls.push(c.type); return { cmd: c.type }; },
      consumer: async () => ({}),
      shed: async (id) => { calls.push(`shed ${id}`); if (shed) shed(state); return { cmd: 'off' }; },
      battery: async (id, c) => { calls.push(c[0].id); return []; },
    },
    shadowLog: new ShadowLog(mem()),
    store,
    onChargeFinished,
    ...(isActive ? { isActive } : {}),
    tz: TZ,
  });
  return {
    runner, calls, state, config,
  };
}

// ---------------------------------------------------------------- Hausanschluss-Schutz

const FUSE = {
  charger: { id: '', enabled: false },
  fuse: {
    enabled: true, live: true, amps: 25, reservePct: 100, holdS: 10, restoreMin: 5, shed: [{ kind: 'device', id: 'sauna', name: 'Sauna' }],
  },
};
const sheds = (r) => r.fuseEvents.filter((e) => e.action === 'shed');

test('Schutz: scheitert das Ausschalten, wird es alle 30 s wiederholt, einmal gemeldet und gilt nicht als abgeschaltet', async () => {
  const { runner, calls, state } = setup(FUSE, { phaseA: [32, 5, 5] }, { shed: (s) => { if (s.fail !== false) throw new Error('Zeitüberschreitung'); s.sauna = false; } });
  for (let s = 0; s <= 120; s += 5) await runner.tickCharger(at(20, 0, s));
  assert.equal(calls.length, 4, 'nach 10, 40, 70 und 100 s');
  assert.deepEqual(runner.fuseCurrent.shed, [], 'läuft noch: nicht «aus»');
  assert.equal(runner.fuseCurrent.warning, 'Sauna lässt sich nicht ausschalten');
  assert.equal(translate(runner.fuseCurrent.warning, 'en'), 'Sauna cannot be switched off');
  assert.equal(sheds(runner).length, 1, 'die Wiederholungen füllen das Protokoll nicht');
  assert.equal(sheds(runner)[0].error, 'Zeitüberschreitung');
  // Der nächste Versuch klappt
  state.fail = false;
  await runner.tickCharger(at(20, 0, 130));
  await runner.tickCharger(at(20, 0, 135));
  assert.equal(runner.fuseCurrent.warning, null);
  assert.deepEqual(runner.fuseCurrent.shed, ['Sauna']);
  assert.deepEqual(sheds(runner).map((e) => !!e.error), [true, false], 'jetzt steht «ausgeschaltet» im Protokoll');
});

test('Schutz: Befehl ohne Wirkung wird gemeldet; von Hand wieder eingeschaltet = neues Abschalten, kein Fehler', async () => {
  const dead = setup(FUSE, { phaseA: [32, 5, 5] });
  for (let s = 0; s <= 95; s += 5) await dead.runner.tickCharger(at(20, 0, s));
  assert.equal(dead.calls.length, 3, 'nach 10, 40 und 70 s');
  assert.deepEqual([sheds(dead.runner).length, dead.runner.fuseCurrent.warning], [1, null], 'drei Befehle abwarten: manche Geräte melden sich selten');
  await dead.runner.tickCharger(at(20, 0, 100));
  assert.equal(dead.runner.fuseCurrent.warning, 'Sauna lässt sich nicht ausschalten');
  assert.deepEqual(sheds(dead.runner).map((e) => e.error), [null, 'läuft trotz Befehl weiter']);

  const hand = setup(FUSE, { phaseA: [32, 5, 5] }, { shed: (s) => { s.sauna = false; } });
  for (let s = 0; s <= 15; s += 5) await hand.runner.tickCharger(at(20, 0, s));
  hand.state.i.phaseA = [10, 5, 5];
  await hand.runner.tickCharger(at(20, 0, 30));
  hand.state.sauna = true; hand.state.i.phaseA = [32, 5, 5];
  for (let s = 60; s <= 80; s += 5) await hand.runner.tickCharger(at(20, 0, s));
  assert.equal(hand.calls.length, 2);
  assert.deepEqual(sheds(hand.runner).map((e) => e.error), [null, null]);
  assert.equal(hand.runner.fuseCurrent.warning, null);
});

test('Schutz: Wiederholung nur live; zuerst kommt der nächste Eintrag der Liste', async () => {
  const silent = setup({ ...FUSE, silent: true }, { phaseA: [32, 5, 5] });
  for (let s = 0; s <= 120; s += 5) await silent.runner.tickCharger(at(20, 0, s));
  assert.equal(silent.calls.length, 1, 'simuliert: das Gerät läuft ja weiter');
  assert.equal(silent.runner.fuseCurrent.warning, null);

  const two = setup({ ...FUSE, fuse: { ...FUSE.fuse, shed: [{ kind: 'device', id: 'sauna', name: 'Sauna' }, { kind: 'device', id: 'boiler', name: 'Boiler' }] } }, { phaseA: [32, 5, 5] });
  for (let s = 0; s <= 45; s += 5) await two.runner.tickCharger(at(20, 0, s));
  assert.deepEqual(two.calls.slice(0, 3), ['shed sauna', 'shed boiler', 'shed sauna']);
});

test('Schutz: eine von Hand ladende Wallbox wird auch gestoppt, wenn das EMS sie steuert', async () => {
  const { runner, calls, state } = setup({ charger: { id: 'c', live: true }, fuse: { ...FUSE.fuse, throttle: false, shed: [{ kind: 'charger' }] } }, { phaseA: [20, 5, 5], batterySoc: 95 });
  await runner.tickCharger(at(20));
  // Genug Sonne: ohne den Schutz liesse das EMS dieses Laden in Ruhe
  Object.assign(state.i, {
    chargerPowerW: 7000, phaseA: [32, 15, 15], gridW: -3000, pvW: 11000, houseW: 1000,
  });
  await runner.tickCharger(at(20, 0, 15));
  await runner.tickCharger(at(20, 0, 20));
  assert.deepEqual(calls, []);
  await runner.tickCharger(at(20, 0, 25));
  assert.deepEqual(calls, ['stop']);
  assert.match(runner.chargerCurrent.mine.reason, /Hausanschluss: gestoppt/);
});

test('Schutz: von Hand gestartetes Laden ohne freien Strom wird sofort gestoppt, bei Bedarf alle 30 s', async () => {
  const { runner, calls, state } = setup({ charger: { id: 'c', live: true }, fuse: { ...FUSE.fuse, shed: [] } }, { phaseA: [5, 5, 5], batterySoc: 95 });
  await runner.tickCharger(at(20));
  Object.assign(state.i, {
    chargerPowerW: 7000, phaseA: [32, 15, 15], gridW: -3000, pvW: 11000, houseW: 1000,
  });
  await runner.tickCharger(at(20, 0, 15));
  assert.deepEqual(calls, ['stop']);
  await runner.tickCharger(at(20, 0, 30));
  assert.equal(calls.length, 1);
  await runner.tickCharger(at(20, 0, 45));
  assert.equal(calls.length, 2);
});

test('Schutz: kein freier Strom beim Sofortladen sendet nur einen Stopp, danach läuft es wieder an', async () => {
  const { runner, calls, state } = setup({ charger: { id: 'c', live: true, chargeNow: true }, fuse: { ...FUSE.fuse, shed: [] } }, { phaseA: [5, 5, 5] });
  await runner.tickCharger(at(20));
  await runner.tickCharger(at(20, 0, 15));
  assert.deepEqual(calls, ['start', 'set']);
  calls.length = 0;
  state.i.phaseA = [22, 5, 5];
  for (let s = 30; s <= 330; s += 15) await runner.tickCharger(at(20, 0, s));
  assert.deepEqual(calls, ['stop'], 'vorher alle 15 s');
  assert.match(runner.chargerCurrent.mine.reason, /Hausanschluss: gestoppt/);
  // Lädt die Wallbox trotzdem weiter, wird der Stopp nach 30 s wiederholt
  calls.length = 0;
  state.i.chargerPowerW = 4200; state.i.phaseA = [27, 11, 11];
  for (let s = 345; s <= 405; s += 15) await runner.tickCharger(at(20, 0, s));
  assert.deepEqual(calls, ['stop', 'stop', 'stop']);
  calls.length = 0;
  state.i.chargerPowerW = 0; state.i.phaseA = [5, 5, 5];
  await runner.tickCharger(at(20, 0, 420));
  assert.deepEqual(calls, ['start', 'set']);
});

test('Schutz: fällt der eigene Phasenzähler aus, gilt er als nicht lesbar, und die letzte Wallbox-Grenze bleibt', async () => {
  const dev = {
    m: { available: true, capabilitiesObj: { measure_power: { value: 500 } } },
    f: { available: false, capabilitiesObj: { 'measure_current.phase1': { value: 4 }, 'measure_current.phase2': { value: 4 }, 'measure_current.phase3': { value: 4 } } },
  };
  const inp = new Inputs({}, () => {});
  inp._api = async () => ({ devices: { getDevice: async ({ id }) => dev[id] } });
  const cfg = normalizeConfig({ devices: { meter: { id: 'm' } }, fuse: { enabled: true, meterId: 'f' } });
  const x = await inp.chargerInputs(cfg);
  assert.deepEqual(x.phaseA, [null, null, null]);
  assert.equal(x.gridW, 500);

  const { runner, state } = setup({ charger: { id: 'c', live: true }, fuse: { ...FUSE.fuse, shed: [] } }, { phaseA: [17, 5, 5] });
  await runner.tickCharger(at(20));
  assert.equal(runner.fuseCapAmps, 8);
  state.i.phaseA = [null, null, null];
  await runner.tickCharger(at(20, 6));
  assert.equal(runner.fuseCapAmps, 8);
  await runner.tickCharger(at(20, 12));
  assert.equal(runner.fuseCurrent.error, 'Phasenströme nicht lesbar');
  assert.ok(runner.fuseCurrent.blindMin >= 5, 'ab 5 Minuten wird es gemeldet');
});

test('Schutz: ein Fehlschlag löst den Fehler-Auslöser aus und steht nicht als «ausgeschaltet» in Timeline und Widget', () => {
  const fired = [];
  const timeline = [];
  const self = Object.assign(Object.create(EmsController.prototype), {
    app: { error() {} },
    homey: { i18n: { getLanguage: () => 'de' } },
    emsDevice: { fireError: (a, m) => fired.push([a, m]), fireFuse: (a, p, text) => fired.push(['fuse-event', text]) },
    _timeline: (k, v) => timeline.push([k, v && (v.message || v.name)]),
    runner: { fuseEvents: [], fuseCurrent: { live: true, warning: null } },
  });
  self._fireEvents(1000);
  const event = {
    ts: 2000, action: 'shed', name: 'Sauna', phase: 1, maxA: 32, live: true, error: 'x',
  };
  self.runner.fuseEvents.push(event);
  self.runner.fuseCurrent = { live: true, warning: 'Sauna lässt sich nicht ausschalten' };
  self._fireEvents(2000);
  self._fireEvents(3000);
  assert.deepEqual(fired, [['fuse', 'Sauna lässt sich nicht ausschalten'], ['fuse-event', 'Sauna lässt sich nicht ausschalten']]);
  assert.deepEqual(timeline, [['error', 'Sauna lässt sich nicht ausschalten']]);
  assert.ok(JSON.stringify(protocolWidget({ cfg: normalizeConfig({}), fuseEvents: [event], nowMs: 3000 })).includes('fuse.shed_fail'));
});

// ---------------------------------------------------------------- Hausbatterie

const BATTERY = {
  battery: {
    deviceId: 'b', reserveMode: 'auto', capacityKwh: 13.8, targetSoc: 90, floorSoc: 10, bridgeLoadKw: 1, bridgeLoadMode: 'fixed', chargePowerKw: 5, control: { enabled: true, live: true },
  },
};

test('Batterie: fehlt der Ladestand kurz, bleibt «Halten» und kommt danach nicht abhanden', async () => {
  const { runner, state, calls } = setup(BATTERY);
  const modes = [];
  for (let m = 0; m <= 50; m += 5) {
    state.i.batterySoc = m === 10 || m === 15 ? null : 45;
    const r = await runner.tick(at(13, m));
    modes.push(r.mine.mode);
    if (m === 10) assert.equal(r.mine.reason, 'SoC unbekannt - letzter Modus bleibt');
  }
  assert.deepEqual([...new Set(modes)], ['hold']);
  assert.ok(!calls.includes('battery.normal'));
  assert.equal(translate('SoC unbekannt - letzter Modus bleibt', 'en'), 'SoC unknown - last mode stays');
});

test('Batterie: nach 30 Minuten ohne Ladestand «Normal»; ist er wieder da, plant sie ohne diese Vorgeschichte', async () => {
  const { runner, state } = setup(BATTERY);
  await runner.tick(at(13, 0));
  state.i.batterySoc = null;
  assert.equal((await runner.tick(at(13, 25))).mine.mode, 'hold');
  const late = await runner.tick(at(13, 35));
  assert.deepEqual([late.mine.mode, late.mine.reason], ['normal', 'SoC unbekannt']);
  state.i.batterySoc = 45;
  assert.equal((await runner.tick(at(13, 40))).mine.mode, 'hold', 'vorher: «Rest der Viertelstunde» entladen');
});

test('Batterie: nach einem Neustart ohne lesbaren Ladestand gilt ein zuletzt gesendetes «Halten»', async () => {
  const store = mem();
  store.set('batterySent', 'hold');
  const { runner, state, calls } = setup(BATTERY, { batterySoc: null }, { store });
  assert.equal((await runner.tick(at(13, 0))).mine.mode, 'hold');
  await runner.tick(at(13, 5));
  assert.equal((await runner.tick(at(13, 35))).mine.mode, 'normal', 'höchstens 30 Minuten');
  assert.ok(calls.includes('battery.hold'));
  state.i.batterySoc = 45;
  const fresh = setup(BATTERY, { batterySoc: null });
  assert.equal((await fresh.runner.tick(at(13, 0))).mine.mode, 'normal', 'ohne Vorgeschichte wie bisher');
});

test('Batterie: «Laden» wird ohne Ladestand nur in geplanten Viertelstunden weitergeführt', async () => {
  const keep = (over) => EmsRunner.prototype._keepBatteryMode.call({
    _socMissingSince: null, _batterySent: null, _lastBattery: { mine: { mode: 'charge', chargeSlots: [{ start: at(3, 15, 0) }] }, at: at(3, 10), slotStart: at(3, 0, 0) },
  }, { start: over }, at(3, 20));
  assert.equal(keep(at(3, 15, 0)).mode, 'charge');
  assert.equal(keep(at(3, 30, 0)), null);
});

test('Batterie: nach «EMS aus» geht kein Befehl mehr raus, auch nicht aus einem noch laufenden Durchgang', async () => {
  let active = true;
  const { runner, calls, config } = setup(BATTERY, {}, { isActive: () => active });
  await runner.tick(at(13, 0));
  await runner.tick(at(13, 5));
  assert.deepEqual(calls, ['battery.hold']);
  active = false;
  await runner.releaseAreas(config, ['battery'], at(13, 6));
  await runner.tick(at(13, 10));
  assert.deepEqual(calls, ['battery.hold', 'battery.normal']);
});

test('Batterie-Takt: Einstellung während eines Laufs gespeichert ergibt keinen zweiten Timer', async () => {
  const timers = new Map();
  let n = 0;
  const settings = new Map([['ems.config', { enabled: true, battery: { deviceId: 'b' } }]]);
  const homey = {
    settings: { get: (k) => settings.get(k), set: (k, v) => settings.set(k, JSON.parse(JSON.stringify(v))), unset: (k) => settings.delete(k) },
    setTimeout: (f) => { n += 1; timers.set(n, f); return n; },
    clearTimeout: (id) => timers.delete(id),
    clock: { getTimezone: () => TZ },
    i18n: { getLanguage: () => 'de' },
    drivers: { getDriver: () => ({ getDevices: () => [] }) },
    notifications: { createNotification: async () => {} },
    __: (k) => k,
  };
  const c = new EmsController({ homey, log() {}, error() {} });
  c.start();
  c.emsDevice = { publish: async () => {}, fireError() {} };
  let finish;
  c.runner.tick = () => new Promise((r) => { finish = r; });
  c.runner.tickCharger = async () => 300000;
  c.runner.releaseAreas = async () => [];
  c._reschedule();
  const battery = () => [...timers.entries()].filter(([, f]) => /runner\.tick\(\)/.test(String(f)));
  assert.equal(battery().length, 1);
  const [id, run] = battery()[0];
  timers.delete(id);
  const running = run();
  c.putConfig({ refreshS: 30 });
  finish();
  await running;
  assert.equal(battery().length, 1);
  c.putConfig({ enabled: false });
  assert.equal(battery().length, 0);
});

// ---------------------------------------------------------------- E-Auto

const days = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { on: true, time: '08:00', soc: 90 }]));
const slots = Array.from({ length: 192 }, (_, k) => ({ start: day0 + k * Q, end: day0 + (k + 1) * Q, price: priceAt((k % 96) / 4) * 100 }));

test('Auto: bis 2 Prozentpunkte unter dem Ziel beginnt kein Netzladen mehr, ein laufendes geht bis zum Ziel', () => {
  const plan = (soc, over = {}) => carPlan({
    schedule: { days }, nowMs: at(1), tz: TZ, soc, capacityKwh: 54, powerKw: 11, slots, ...over,
  });
  assert.equal(plan(87.9).state, 'planned');
  for (const soc of [88, 89.4]) {
    const r = plan(soc);
    assert.deepEqual([r.state, r.wantOn, r.starts], ['near', false, []]);
    assert.equal(translate(r.reason, 'en'), 'almost at the target (90 %): no grid charging');
  }
  assert.equal(plan(90).state, 'reached');
  const now = plan(87).starts[0] + 60000;
  assert.equal(plan(89, { nowMs: now, charging: true }).wantOn, true, 'läuft weiter');
  assert.equal(plan(89, { nowMs: at(20), charging: true }).state, 'near', 'teure Zeit: für den Rest nicht später neu starten');
  assert.equal(plan(null, { fallbackKwh: 0.5 }).state, 'planned', 'ohne Ladestand gilt die Energie');
  assert.equal(plan(89, { schedule: { days, gridCharge: false } }).state, 'solar_only');
});

test('Auto: Fall vom 18.12. - nach erreichtem Ziel startet die Wallbox nicht für 0.2 kWh neu', async () => {
  const { runner, calls, state } = setup({
    charger: { id: 'c', live: true, maxAmps: 16, minAmps: 6 }, car: { deviceId: 'car', capacityKwh: 54, schedule: { days } },
  }, { carSoc: 87, gridW: 300 });
  const start = carPlan({
    schedule: { days }, nowMs: at(0, 5), tz: TZ, soc: 87, capacityKwh: 54, powerKw: 11.04, slots,
  }).starts[0];
  await runner.tickCharger(start + 1000);
  await runner.tickCharger(start + 16000);
  assert.deepEqual(calls, ['start', 'set']);
  state.i.chargerPowerW = 11040;
  state.i.carSoc = 89;
  await runner.tickCharger(start + 60000);
  assert.equal(runner.carCurrent.wantOn, true, 'laufendes Laden endet nicht bei 88 %');
  state.i.carSoc = 90;
  await runner.tickCharger(start + 120000);
  assert.equal(runner.carCurrent.state, 'reached');
  state.i.chargerPowerW = 0;
  calls.length = 0;
  state.i.carSoc = 89.6; // die nächste Meldung liegt knapp darunter
  for (let k = 0; k < 6; k++) await runner.tickCharger(start + 150000 + k * 15000);
  assert.equal(runner.carCurrent.state, 'near');
  assert.ok(!calls.includes('start') && !calls.includes('set'));
});

test('Auto: «Ziel erreicht» löst nicht erneut aus, wenn der Ladestand knapp unter dem Ziel pendelt', () => {
  let fired = 0;
  const self = Object.assign(Object.create(EmsController.prototype), {
    app: { error() {} }, homey: { i18n: { getLanguage: () => 'de' } }, emsDevice: { fireError() {}, fireCarTargetReached: () => { fired += 1; } }, _timeline() {}, runner: {},
  });
  for (const state of ['planned', 'reached', 'near', 'reached']) {
    self.runner = { carCurrent: { state, soc: 90, departure: { soc: 90 } } };
    self._fireEvents(1000);
  }
  assert.equal(fired, 1);
});

test('Ladebericht: mitten im Laden abgesteckt zählt der gerechnete Ladestand; eine neue Meldung des Autos geht vor', async () => {
  const run = async (socAtUnplug) => {
    const done = [];
    const { runner, state } = setup({ charger: { id: 'c', live: false }, car: { deviceId: 'car', capacityKwh: 50 } }, { carSoc: 40, chargerPowerW: 11000, gridW: 11500 }, { onChargeFinished: (s) => done.push(s) });
    for (let m = 0; m <= 60; m++) await runner.tickCharger(at(20, m));
    state.i = {
      ...state.i, chargerConnected: false, chargerPowerW: 0, gridW: 500, carSoc: socAtUnplug,
    };
    await runner.tickCharger(at(21, 1));
    return [done[0].socFrom, done[0].socTo];
  };
  assert.deepEqual(await run(40), [40, 59.8]);
  assert.deepEqual(await run(58), [40, 58]);
});

test('Wallbox: ohne lesbaren Batteriestand steht «Batterie nicht lesbar» statt «0% < 70%»', async () => {
  const { runner } = setup({
    battery: { deviceId: 'b' }, charger: { id: 'c', live: true }, share: {
      socLow: 70, socHigh: 100, pctLow: 0, pctHigh: 100,
    },
  }, { batterySoc: null });
  await runner.tickCharger(at(12));
  assert.equal(runner.chargerCurrent.mine.reason, 'Batterie nicht lesbar');
});

// ---------------------------------------------------------------- Andere Geräte als die eigenen

const inputsOf = (devices) => {
  const inp = new Inputs({}, () => {});
  inp._api = async () => ({ devices: { getDevice: async ({ id }) => ({ available: true, capabilitiesObj: devices[id] }) } });
  return inp;
};

test('Schutz: nach dem Befehl zählt der Schalter, nicht die Standby-Leistung', async () => {
  const st = await inputsOf({
    a: { onoff: { value: false }, measure_power: { value: 60 } },
    b: { thermostat_mode: { value: 'off' }, measure_power: { value: 900 } },
    c: { measure_power: { value: 60 } },
    d: { onoff: { value: true }, measure_power: { value: 0 } },
  }).shedStates(['a', 'b', 'c', 'd']);
  assert.deepEqual(['a', 'b', 'c', 'd'].map((k) => [st.get(k).on, st.get(k).off]), [[true, true], [true, true], [true, false], [true, false]]);

  // Aus, aber 60 W Standby: ein Befehl, keine falsche Meldung
  const { runner, calls, state } = setup(FUSE, { phaseA: [32, 5, 5] }, { shed: (s) => { s.shedState = { on: true, off: true, powerW: 60 }; } });
  for (let s = 0; s <= 120; s += 5) await runner.tickCharger(at(20, 0, s));
  assert.equal(calls.length, 1);
  assert.equal(runner.fuseCurrent.warning, null);
  assert.deepEqual(runner.fuseCurrent.shed, ['Sauna']);
  assert.ok(state.shedState);

  // Eigener Aus-Flow, der Schalter in Homey bleibt auf «ein»: keine Leistung mehr genügt
  const flow = setup({ ...FUSE, fuse: { ...FUSE.fuse, shed: [{ kind: 'device', id: 'sauna', name: 'Sauna', offFlow: { id: 'f' } }] } }, { phaseA: [32, 5, 5] }, { shed: (s) => { s.shedState = { on: true, off: false, powerW: 3 }; } });
  for (let s = 0; s <= 120; s += 5) await flow.runner.tickCharger(at(20, 0, s));
  assert.equal(flow.calls.length, 1);
  assert.equal(flow.runner.fuseCurrent.warning, null);
});

test('Hausbatterie: ein Ladestand von 0 bis 1 wird zu Prozent, auch für die Wallbox', async () => {
  const cfg = normalizeConfig({ battery: { deviceId: 'b' } });
  const frac = inputsOf({ b: { measure_battery: { value: 0.45, max: 1 } } });
  assert.equal((await frac.battery(cfg.battery)).soc, 45);
  assert.equal((await frac.chargerInputs(cfg)).batterySoc, 45);
  const pct = inputsOf({ b: { measure_battery: { value: 1, max: 100 } } });
  assert.equal((await pct.battery(cfg.battery)).soc, 1, 'ein echtes Prozent bleibt');
  assert.equal((await inputsOf({ b: { measure_battery: { value: 0.6 } } }).battery(cfg.battery)).soc, 0.6, 'ohne Bereich wird nichts geraten');
});

test('Wallbox: «nicht angesteckt» in verschiedenen Schreibweisen, unbekannte Wörter gelten als angesteckt', () => {
  for (const s of ['plugged_out', 'Disconnected', 'not_connected', 'Not connected', 'not-connected', 'Available', 'A', ' standby ', 'Nicht angesteckt', false, null, undefined, '']) assert.equal(chargerConnected(s), false, String(s));
  for (const s of ['plugged_in', 'plugged_in_charging', 'plugged_in_paused', 'connected', 'Charging', 'B', 'C2', true, 'complete']) assert.equal(chargerConnected(s), true, String(s));
});

test('Wallbox: Phasenzahl 1, 2 (Stufe) oder 3 (Anzahl)', () => {
  assert.deepEqual([1, '1', 2, '2', 3, '3', 0, null, 'auto'].map(phasesOf), [1, 1, 3, 3, 3, 3, null, null, null]);
});

test('Einphasige Wallbox: der Schutz rechnet mit der eingestellten Phase', async () => {
  const p = (onePhase) => chargerCapAmps({
    phasesA: [5, 34, 20], limit: 36, chargerW: 3680, chargerPhases: 1, maxAmps: 32, onePhase,
  });
  assert.deepEqual([p(undefined), p(1), p(2), p(3)], [32, 32, 18, 32]);
  assert.deepEqual([undefined, 1, 2, '3', 4, 'x'].map((v) => normalizeConfig({ charger: { onePhase: v } }).charger.onePhase), [1, 1, 2, 3, 1, 1]);
  const { runner } = setup({ charger: { id: 'c', phases: 1, onePhase: 2 }, fuse: { ...FUSE.fuse, shed: [] } }, { phaseA: [5, 17, 5], chargerPhases: null });
  await runner.tickCharger(at(20));
  assert.equal(runner.fuseCapAmps, 8);
});
