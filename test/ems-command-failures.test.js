'use strict';

// Scheitert ein Befehl (Fehler oder Zeitüberschreitung), darf kein Gerät unbemerkt falsch stehen bleiben, und Protokoll, Auslöser und Anzeige
// müssen zeigen, was wirklich geschaltet ist. Echter Runner und Controller mit nachgestellten Geräten.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { EmsController } = require('../lib/ems/EmsController');
const { ShadowLog } = require('../lib/ems/ShadowLog');
const { PriceFeed } = require('../lib/ems/PriceFeed');
const { PvFeed } = require('../lib/ems/PvFeed');
const { normalizeConfig } = require('../lib/ems/Config');
const { switchRows } = require('../lib/ems/SwitchLog');
const { translate } = require('../lib/ems/reasons');
const { protocolWidget } = require('../lib/WidgetData');
const { fromLocal } = require('../lib/time');

const TZ = 'Europe/Zurich';
const at = (h, m = 0) => fromLocal(2027, 1, 2, h, m, TZ).getTime();
const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
const flush = async () => {
  for (let k = 0; k < 20; k++) await new Promise((r) => { setImmediate(r); });
};
const mem = (init = {}) => {
  const m = new Map(Object.entries(clone(init)));
  return { get: (k) => (m.has(k) ? clone(m.get(k)) : null), set: (k, v) => m.set(k, clone(v)) };
};

/** Die Uhr steht für die Dauer eines Tests (Protokoll und Freigabe lesen Date.now). */
async function withClock(fn) {
  const real = Date.now;
  const clock = { t: at(12) };
  Date.now = () => clock.t;
  try {
    await fn(clock);
  } finally {
    Date.now = real;
  }
}

/** Ausgänge, die auf Wunsch scheitern: h.fail(kind, id) => true. sent = [kind, id, geklappt, Wert] */
function actuators(h) {
  const go = (kind, id, value) => {
    const bad = !!h.fail && h.fail(kind, id);
    h.sent.push([kind, id, !bad, value]);
    if (bad) throw new Error('Zeitüberschreitung');
    if (h.onSent) h.onSent(kind, id, value);
    return { cmd: id, live: true };
  };
  return {
    battery: async (d, cmds) => cmds.map((c) => go('battery', c.id, c.values)),
    command: async (id, v) => go('command', id, v),
    charger: async (id, cmd) => go('charger', cmd.type, cmd.amps),
    consumer: async (id, on, { command }) => go('consumer', command || `${id}:${on ? 'on' : 'off'}`),
    program: async (id, cap, val) => go('program', `${id}=${val}`),
    trigger: async (n, t) => go('trigger', t.kind, t.setpoint),
    shed: async (id) => (h.noSwitch ? { cmd: 'off', live: true, via: 'none', skipped: true } : go('shed', id)),
  };
}

const IDLE = {
  gridW: 500, houseW: 500, pvW: 0, batterySoc: null, batteryW: null, chargerRead: false,
};
const inputsOf = (h) => ({
  chargerInputs: async () => ({ ...IDLE, ...(h.snap ? h.snap() : {}) }),
  consumerStates: async () => (h.devices ? h.devices() : new Map()),
  shedStates: async () => h.shed || new Map(),
  battery: async () => ({ soc: 60, capacityKwh: 14, powerW: 0 }),
  readNumber: async (id) => (h.num && id in h.num ? h.num[id] : null),
  readValue: async () => null,
  solarForecast: async () => null,
});
const BASE = {
  enabled: true, silent: false, devices: { meter: { id: 'm' } }, charger: { enabled: false }, battery: {}, share: { socLow: 0, socHigh: 0 }, forecastGate: { mode: 'off' },
};
const WB = { id: 'wb', live: true, plugLock: false };

function runnerOf(config, store = mem()) {
  const h = { sent: [], events: [], store };
  const cfg = normalizeConfig({ ...BASE, ...config });
  h.cfg = cfg;
  h.runner = new EmsRunner({
    getConfig: () => cfg, prices: new PriceFeed(() => null), pv: new PvFeed(null, () => {}), inputs: inputsOf(h), actuators: actuators(h), shadowLog: new ShadowLog(mem()), store, onConsumerEvent: (e) => h.events.push(e), tz: TZ,
  });
  h.errors = () => switchRows(h.runner.switchLog.events).map((r) => r.text);
  return h;
}

/** Controller mit echtem Runner; `settings` übersteht einen «Neustart» (neuer Controller, gleiche Einstellungen). */
async function controllerOf(config, settings = new Map([['ems.config', clone({ ...BASE, ...config })]])) {
  const h = { sent: [], fired: [], settings };
  const homey = {
    clock: { getTimezone: () => TZ },
    i18n: { getLanguage: () => 'de' },
    __: (k) => k,
    notifications: { createNotification: async () => {} },
    settings: { get: (k) => clone(settings.get(k)), set: (k, v) => settings.set(k, clone(v)), unset: (k) => settings.delete(k) },
    setTimeout: (f) => ({ f }),
    clearTimeout: () => {},
    drivers: { getDriver: () => ({ getDevices: () => [] }) },
    flow: { getTriggerCard: () => ({ trigger: async () => {} }) },
  };
  h.ctl = new EmsController({ homey, log() {}, error() {} });
  const dev = { publish: async () => {} };
  for (const n of ['fireError', 'fireSgReady', 'fireDhw', 'fireFuse', 'fireConsumerSwitched', 'fireProgramExpired', 'fireCarTargetReached']) dev[n] = (...a) => h.fired.push([n, a[0]]);
  h.ctl.start();
  h.ctl.attachDevice(dev);
  await flush();
  h.runner = h.ctl.runner;
  h.runner.actuators = actuators(h);
  h.runner.inputs = inputsOf(h);
  h.step = async (clock, ms = 30000) => {
    await h.runner.tickCharger();
    h.ctl._publish();
    await flush();
    clock.t += ms;
  };
  return h;
}

// ---------------------------------------------------------------- Wallbox

function wallbox(h, { pv = 0, house = 300, connected = true } = {}) {
  const w = { amps: 0, pv, houseA: null };
  h.onSent = (kind, id, v) => {
    if (id === 'set') w.amps = v;
    if (id === 'stop') w.amps = 0;
  };
  h.snap = () => {
    const houseW = w.houseA === null ? house : w.houseA * 690;
    return {
      gridW: houseW + w.amps * 690 - w.pv, houseW, pvW: w.pv, chargerRead: true, chargerConnected: connected, chargerPowerW: w.amps * 690, chargerState: 'x', chargerPhases: 3, ...(w.houseA === null ? {} : { phaseA: [1, 1, 1].map(() => w.houseA + w.amps) }),
    };
  };
  return w;
}

test('Wallbox: scheitert «Strom einstellen» einmal, wird es im nächsten Lauf nachgeholt', () => withClock(async (clock) => {
  const h = runnerOf({ charger: { ...WB, phases: 3, maxAmps: 16 } });
  const w = wallbox(h, { pv: 12500 });
  const run = async (n) => {
    for (let k = 0; k < n; k++, clock.t += 15000) await h.runner.tickCharger(clock.t);
  };
  await run(60);
  assert.equal(w.amps, 16);
  w.pv = 4800; // Wolke
  let bad = 0;
  h.fail = (kind, id) => id === 'set' && ++bad === 1;
  await run(80);
  assert.equal(w.amps, 6, 'nicht mehr mit dem alten Strom');
  const sets = h.sent.filter((s) => s[1] === 'set' && s[3] === 6);
  assert.deepEqual(sets.map((s) => s[2]), [false, true], 'einmal nachgeholt, danach Ruhe');
}));

test('Wallbox: bleibt der Fehler, steht es in der Anzeige, und der Stopp beendet die Wiederholung', () => withClock(async (clock) => {
  const h = runnerOf({ charger: { ...WB, phases: 3, maxAmps: 16, chargeNow: true } });
  wallbox(h);
  h.fail = (kind, id) => id === 'set';
  for (let k = 0; k < 5; k++, clock.t += 15000) await h.runner.tickCharger(clock.t);
  assert.match(h.runner.chargerCurrent.mine.reason, /Befehl fehlgeschlagen, wird wiederholt$/);
  assert.match(translate(h.runner.chargerCurrent.mine.reason, 'en'), /command failed, will be repeated$/);
  assert.equal(h.sent.filter((s) => s[1] === 'start').length, 1, 'nur der Strom wird wiederholt');
  // Gestartet, aber nie eingestellt: bei der Freigabe trotzdem stoppen
  assert.deepEqual(await h.runner.releaseAreas(h.cfg, ['charger']), ['charger']);
  assert.equal(h.sent.at(-1)[1], 'stop');
  assert.equal(h.runner._setFailed, false);
}));

test('Hausanschluss: eine gescheiterte Drosselung wird wiederholt, auch ohne Wallbox in der Abschaltliste', () => withClock(async (clock) => {
  const h = runnerOf({
    charger: { ...WB, chargeNow: true },
    fuse: {
      enabled: true, live: true, amps: 40, holdS: 10, shed: [],
    },
  });
  const w = wallbox(h);
  w.houseA = 3;
  const run = async (n) => {
    for (let k = 0; k < n; k++, clock.t += 15000) await h.runner.tickCharger(clock.t);
  };
  await run(20);
  assert.equal(w.amps, 16);
  let bad = 0;
  h.fail = (kind, id) => id === 'set' && ++bad === 1;
  w.houseA = 26;
  await run(4);
  assert.equal(w.amps, 10);
  assert.equal(h.runner.fuseCurrent.over, false);
}));

test('Hausanschluss: scheitert der Stopp der Wallbox, melden Protokoll und Auslöser das sofort', () => withClock(async (clock) => {
  const h = await controllerOf({ charger: WB, fuse: { enabled: true, live: true, amps: 40, holdS: 10 } });
  const w = wallbox(h, { pv: 40000 });
  w.houseA = 3;
  for (let k = 0; k < 40; k++) await h.step(clock, 5000);
  assert.ok(w.amps > 0);
  h.fail = (kind, id) => id === 'stop';
  w.houseA = 34;
  for (let k = 0; k < 6; k++) await h.step(clock, 5000);
  const shed = h.runner.fuseEvents.filter((e) => e.action === 'shed');
  assert.deepEqual(shed.map((e) => [e.name, e.error]), [['Wallbox', 'Zeitüberschreitung']]);
  assert.match(h.runner.fuseCurrent.warning || '', /Wallbox lässt sich nicht ausschalten/);
  h.ctl.stop();
}));

test('Hausanschluss: ein Gerät ohne Schalter gilt nicht als ausgeschaltet', () => withClock(async (clock) => {
  const h = runnerOf({
    fuse: {
      enabled: true, live: true, amps: 40, holdS: 10, shed: [{ kind: 'device', id: 'dx', name: 'Sauna' }],
    },
  });
  h.noSwitch = true;
  h.snap = () => ({ phaseA: [45, 45, 45] });
  h.shed = new Map([['dx', {
    on: true, off: null, powerW: 9000, available: true,
  }]]);
  for (let k = 0; k < 6; k++, clock.t += 5000) await h.runner.tickCharger(clock.t);
  assert.deepEqual(h.runner.fuseEvents.filter((e) => e.action === 'shed').map((e) => e.error), ['Gerät hat keinen Ein/Aus-Schalter']);
}));

// ---------------------------------------------------------------- Verbraucher

const consumer = (over = {}) => ({
  id: 'd1', name: 'eBike', mode: 'surplus', live: true, batteryFirstSoc: 0, startSustainS: 0, stopGraceS: 0, minRunMin: 0, minOffMin: 0, minSurplusW: 200, useForecastGate: false, protectSoc: 0, ...over,
});

test('Verbraucher: «ein» scheitert, kam aber an: das Gerät gehört der App und geht wieder aus', () => withClock(async (clock) => {
  const h = runnerOf({ consumers: [consumer()] });
  let on = false;
  let gridW = -3000;
  h.snap = () => ({ gridW: gridW + (on ? 2000 : 0), pvW: 3000 });
  h.devices = () => new Map([['d1', {
    actualOn: on, powerW: on ? 2000 : 0, available: true, values: {},
  }]]);
  h.fail = (kind, id) => {
    if (id !== 'd1:on') return false;
    on = true; // der Befehl kommt an, nur die Bestätigung nicht
    return true;
  };
  h.onSent = (kind, id) => { if (id === 'd1:off') on = false; };
  const run = async (n) => {
    for (let k = 0; k < n; k++, clock.t += 30000) await h.runner.tickCharger(clock.t);
  };
  await run(3);
  assert.equal(h.runner.consumerStates.get('d1').byApp, true);
  assert.deepEqual(h.events.map((e) => e.cmd), ['on'], 'einmal «ein», sobald es feststeht');
  gridW = 500;
  await run(10);
  assert.equal(on, false);
  assert.deepEqual(h.events.map((e) => e.cmd), ['on', 'off']);
}));

test('Verbraucher: direkt nach dem gescheiterten «ein» ausgeschaltet: die Freigabe sendet «aus»; später von Hand eingeschaltet bleibt unberührt', () => withClock(async (clock) => {
  const mk = () => {
    const h = runnerOf({ consumers: [consumer()] });
    h.on = false;
    h.snap = () => ({ gridW: -3000, pvW: 3000 });
    h.devices = () => new Map([['d1', {
      actualOn: h.on, powerW: 0, available: true, values: {},
    }]]);
    h.fail = (kind, id) => id === 'd1:on';
    return h;
  };
  const a = mk();
  for (let k = 0; k < 2; k++, clock.t += 30000) await a.runner.tickCharger(clock.t);
  assert.deepEqual(await a.runner.releaseAreas(a.cfg, ['consumer:d1'], clock.t), ['consumer:d1']);
  assert.equal(a.sent.at(-1)[1], 'd1:off');

  const b = mk();
  for (let k = 0; k < 2; k++, clock.t += 30000) await b.runner.tickCharger(clock.t);
  b.snap = () => ({ gridW: 500, pvW: 0 });
  for (let k = 0; k < 20; k++, clock.t += 30000) await b.runner.tickCharger(clock.t);
  b.on = true; // 10 Minuten später von Hand
  await b.runner.tickCharger(clock.t);
  assert.match(b.runner.consumerCurrent[0].reason, /von Hand eingeschaltet/);
}));

test('Programm: drei Fehlversuche von Hand melden keine ausgeschaltete Automatik', () => withClock(async (clock) => {
  const h = runnerOf({ consumers: [consumer({ mode: 'program', program: { startCapability: 'prog', startValue: 'start', durationH: 2 } })] });
  h.devices = () => new Map([['d1', {
    actualOn: null, powerW: 0, available: true, values: {}, raw: {},
  }]]);
  h.fail = () => true;
  for (let k = 0; k < 3; k++, clock.t += 30000) {
    await h.runner.forceProgramStart('d1');
    await h.runner.tickCharger(clock.t);
  }
  assert.deepEqual(h.errors(), ['eBike: Programmstart fehlgeschlagen']);
  assert.equal(h.runner.consumerCurrent[0].reason, 'Start 3-mal fehlgeschlagen');
}));

// ---------------------------------------------------------------- SG-Ready und Warmwasser

const SG = {
  enabled: true, live: true, output: 'relays', recommendRelay: { deviceId: 'r1', capability: 'onoff' }, minSolarW: 1000, minSoc: 0, startDelayMin: 0, minRunMin: 0, stopDelayMin: 0, cooldownMin: 0, windowTo: '23:00',
};
const sgSetup = async (clock) => {
  const h = await controllerOf({ sgready: SG });
  h.pv = 0;
  h.snap = () => ({ gridW: 500 - h.pv, pvW: h.pv });
  await h.step(clock);
  await h.step(clock);
  h.sent.length = 0; h.fired.length = 0;
  return h;
};

test('SG-Ready: erst der gelungene Befehl zählt für Protokoll, Auslöser und Anzeige', () => withClock(async (clock) => {
  const h = await sgSetup(clock);
  h.fail = () => true;
  h.pv = 5000;
  for (let k = 0; k < 3; k++) await h.step(clock);
  assert.deepEqual([h.runner.hwEvents.length, h.fired.length, h.runner.sgReadyCurrent.state], [0, 0, 'off']);
  assert.match(h.runner.sgReadyCurrent.reason, /Befehl fehlgeschlagen, wird wiederholt$/);
  h.fail = null;
  await h.step(clock);
  await h.step(clock);
  assert.deepEqual(h.runner.hwEvents.map((e) => e.state), ['boost']);
  assert.match(h.runner.hwEvents[0].reason, /^Start/, 'der Grund des Wechsels, nicht «hält»');
  assert.deepEqual(h.fired, [['fireSgReady', 'boost']]);
  h.ctl.stop();
}));

test('SG-Ready: «aus» scheitert, dann EMS aus: das Relais wird trotzdem gelöst', () => withClock(async (clock) => {
  const h = await sgSetup(clock);
  h.pv = 5000;
  await h.step(clock);
  h.pv = 0;
  h.fail = () => true;
  await h.step(clock);
  assert.equal(h.runner.sgReadyCurrent.state, 'boost', 'die Anzeige bleibt ehrlich');
  h.fail = null;
  h.sent.length = 0;
  h.ctl.setEnabled(false);
  await flush();
  assert.deepEqual(h.sent.map((s) => s[1]), ['r1=false']);
  assert.equal(h.settings.get('ems.releasePending'), null);
  h.ctl.stop();
}));

const DHW = {
  enabled: true, live: true, output: 'trigger', setpoint: { programC: 52, delayC: 30, normalC: 48 }, delay: { enabled: false },
};

test('Warmwasser: «zurück auf Normal» scheitert und die App startet neu: der normale Soll wird nachgeholt', () => withClock(async (clock) => {
  const h = await controllerOf({ dhw: DHW });
  await h.step(clock);
  await h.step(clock);
  h.runner.requestManualStart('dhw');
  await h.step(clock);
  assert.deepEqual(h.sent.at(-1).slice(1), ['program', true, 52]);
  h.fail = () => true;
  h.runner.setPaused('dhw', true);
  await h.step(clock);
  assert.equal(h.runner.dhwCurrent.on, true, 'noch nicht zurück');
  h.ctl.stop();

  const n = await controllerOf({}, h.settings);
  await n.step(clock);
  await n.step(clock);
  assert.deepEqual(n.sent.filter((s) => s[0] === 'trigger').map((s) => s.slice(1)), [['normal', true, 48]], 'genau einmal');
  assert.equal(n.runner.hwEvents.at(-1).state, 'off');
  n.ctl.stop();
  const again = await controllerOf({}, h.settings);
  await again.step(clock);
  assert.equal(again.sent.length, 0, 'danach nicht bei jedem Start');
  again.ctl.stop();
}));

test('Warmwasser verzögern: ein nicht zurückgesetzter Soll wird weiter versucht und nie zum normalen Soll', () => withClock(async (clock) => {
  clock.t = at(14, 5);
  const store = mem({ dhwNormalCheck: { expectC: 48, since: at(14), tries: 0 } });
  const h = runnerOf({ dhw: { ...DHW, targetSource: 'device', targetId: 'hp', targetCapability: 'soll' } }, store);
  h.num = { hp: 30 };
  h.fail = () => true;
  for (let k = 0; k < 50; k++, clock.t += 60000) await h.runner.tickCharger(clock.t);
  assert.equal(h.runner.dhwCurrent.setpointCheck.state, 'failed', 'nach drei Fehlern gemeldet');
  assert.notEqual(h.runner._dhwSollBase, 30);
  h.fail = null;
  h.sent.length = 0;
  for (let k = 0; k < 11; k++, clock.t += 60000) await h.runner.tickCharger(clock.t);
  assert.deepEqual(h.sent.map((s) => s.slice(1)), [['normal', true, 48]]);
  h.num.hp = 48;
  await h.runner.tickCharger(clock.t);
  assert.equal(h.runner._dhwNormalCheck, null);
  assert.equal(h.runner._normalSetpoint({ programC: 52, delayC: 30, normalC: 47 }), 48);
  h.runner._dhwSollBase = 30;
  assert.equal(h.runner._normalSetpoint({ programC: 52, delayC: 30, normalC: 47 }), 47, 'der abgesenkte Wert ist nie «normal»');
}));

// ---------------------------------------------------------------- Batterie und Freigabe

const BAT = { deviceId: 'bat', control: { enabled: true, live: true } };

test('Batterie: eine scheiternde Entladesperre füllt das Protokoll nicht, der Erfolg danach steht drin', () => withClock(async (clock) => {
  const h = runnerOf({ battery: BAT });
  const ctl = (mode, reason) => h.runner._controlBattery(h.cfg, { mode, reason }, clock.t, null);
  await ctl('normal', 'a');
  await ctl('normal', 'a');
  const before = h.runner.batteryEvents.length;
  h.fail = () => true;
  for (let k = 0; k < 30; k++, clock.t += 15000) await ctl('charge', 'günstig');
  assert.equal(h.runner.batteryEvents.length, before);
  assert.deepEqual(switchRows(h.runner.switchLog.events).map((r) => [r.text, r.n]), [['Batterie: Laden fehlgeschlagen', 30]]);
  h.fail = null;
  await ctl('charge', 'günstig');
  assert.deepEqual([h.runner.batteryEvents.at(-1).mode, h.runner.batteryEvents.at(-1).error], ['charge', null]);
}));

test('Freigabe: hält die App mitten drin an, holt der nächste Start sie nach', () => withClock(async (clock) => {
  const settings = new Map([['ems.config', clone({ ...BASE, battery: BAT })], ['ems.batterySent', 'hold']]);
  const h = await controllerOf({}, settings);
  h.runner._queues.set('charger', new Promise(() => {})); // ein laufender Durchgang hält die Freigabe auf
  h.ctl.setEnabled(false);
  await flush();
  assert.equal(h.sent.length, 0);
  h.ctl.stop();
  const n = await controllerOf({}, settings);
  clock.t += 60000;
  n.ctl._releaseTimer.f();
  await flush();
  assert.deepEqual(n.sent.map((s) => s[1]), ['battery.normal']);
  assert.equal(settings.get('ems.releasePending'), null);
  n.ctl.stop();
}));

test('Freigabe nach einem Neustart: ein von Hand eingeschalteter Verbraucher bleibt an', () => withClock(async () => {
  const settings = new Map([['ems.config', clone({ ...BASE, consumers: [consumer()] })], ['ems.consumerStates', { d1: { isOn: false, byApp: false } }]]);
  const h = await controllerOf({}, settings);
  h.runner._queues.set('charger', new Promise(() => {}));
  h.ctl.setEnabled(false);
  await flush();
  h.ctl.stop();
  const n = await controllerOf({}, settings);
  n.ctl._releaseTimer.f();
  await flush();
  assert.equal(n.sent.length, 0);
  n.ctl.stop();
}));

// ---------------------------------------------------------------- Anzeige

test('Protokoll: Erfolg nach einem Fehler (ältere Einträge), andere Meldung trennt, Serie über Tage mit Datum', () => {
  const view = (p) => protocolWidget({ cfg: normalizeConfig({ ...BASE, battery: BAT, charger: WB }), tz: TZ, nowMs: at(21), ...p }).rows;
  const bat = (m, mode, error = null) => ({
    ts: at(2, m), mode, live: true, reason: 'x', error,
  });
  assert.deepEqual(view({ batteryEvents: [bat(0, 'hold'), bat(1, 'charge', 'weg'), bat(6, 'charge')] }).map((r) => [r.code, r.bad]), [['bat.charge', false], ['bat.charge', true], ['bat.hold', false]]);
  const fail = (ts, error, extra = {}) => ({
    ts, kind: 'car', code: 'fail.charger_set', error, ...extra,
  });
  assert.equal(view({ switchEvents: switchRows([fail(at(7), 'A'), fail(at(20), 'B')]) }).length, 2);
  assert.equal(view({ switchEvents: switchRows([fail(at(7), 'A'), fail(at(20), 'A')]) })[0].since, '07:00');
  assert.equal(view({ switchEvents: switchRows([fail(at(7) - 2 * 86400000, 'A', { n: 9, last: at(8) })]) })[0].since, '31.12. 07:00');
});
