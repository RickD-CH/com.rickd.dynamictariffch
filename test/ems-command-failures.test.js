'use strict';

// Scheitert ein Befehl (Fehler oder Zeitüberschreitung), darf kein Gerät unbemerkt falsch stehen bleiben, und Protokoll, Auslöser und Anzeige
// müssen zeigen, was wirklich geschaltet ist. Echter Runner und Controller mit nachgestellten Geräten.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { Actuators } = require('../lib/ems/Actuators');
const { collectRefs } = require('../lib/ems/refCheck');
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

/** Ausgänge, die auf Wunsch scheitern: h.fail(kind, id, live) => true (live = false: nur Testmodus). sent = [kind, id, geklappt, Wert] */
function actuators(h) {
  const go = (kind, id, value, live = true) => {
    const bad = !!h.fail && h.fail(kind, id, live);
    h.sent.push([kind, id, !bad, value]);
    if (bad) throw new Error(typeof bad === 'string' ? bad : 'Zeitüberschreitung');
    if (h.onSent) h.onSent(kind, id, value, live);
    return { cmd: id, live: true };
  };
  return {
    battery: async (d, cmds) => cmds.map((c) => go('battery', c.id, c.values)),
    command: async (id, v) => go('command', id, v),
    charger: async (id, cmd) => go('charger', cmd.type, cmd.amps),
    consumer: async (id, on, { command }) => go('consumer', command || `${id}:${on ? 'on' : 'off'}`),
    program: async (id, cap, val, { live } = {}) => go('program', `${id}=${val}`, undefined, live),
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
  // Ausgänge nachstellen, bevor der Start eine offene Freigabe nachholt
  h.ctl._resumeRelease = () => {
    h.runner = h.ctl.runner;
    h.runner.actuators = actuators(h);
    h.runner.inputs = inputsOf(h);
    EmsController.prototype._resumeRelease.call(h.ctl);
  };
  h.ctl.start();
  h.ctl.attachDevice(dev);
  await flush();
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
    if (id === 'start' && !w.amps) w.amps = 16; // ohne Vorgabe lädt sie mit ihrem eigenen Wert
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
  const tries = [];
  const h = runnerOf({ charger: { ...WB, phases: 3, maxAmps: 10, chargeNow: true } });
  const w = wallbox(h);
  h.fail = (kind, id) => id === 'set';
  const t0 = clock.t;
  for (let k = 0; k < 80; k++, clock.t += 15000) {
    const n = h.sent.length;
    await h.runner.tickCharger(clock.t);
    for (const s of h.sent.slice(n)) if (s[1] === 'set') tries.push((clock.t - t0) / 60000);
  }
  // Ein hängender Flow hält den Lauf 30 s auf: darum nach 1, 2 und dann alle 5 Minuten
  assert.deepEqual(tries.map((x) => x - tries[0]), [0, 1, 3, 8, 13, 18]);
  assert.match(h.runner.chargerCurrent.mine.reason, /Befehl fehlgeschlagen, wird wiederholt$/);
  assert.match(translate(h.runner.chargerCurrent.mine.reason, 'en'), /command failed, will be repeated$/);
  assert.equal(h.sent.filter((s) => s[1] === 'start').length, 1, 'nur der Strom wird wiederholt');
  // Gestartet, aber nie eingestellt: bei der Freigabe trotzdem stoppen
  assert.deepEqual(await h.runner.releaseAreas(h.cfg, ['charger']), ['charger']);
  assert.equal(h.sent.at(-1)[1], 'stop');
  assert.equal(h.runner._setFail, null);
  assert.equal(w.amps, 0);
}));

test('Wallbox: kein Wiederholen, wenn von Hand gestoppt, abgesteckt, nicht erreichbar oder der Wert doch ankam', () => withClock(async (clock) => {
  for (const what of ['manual', 'unplugged', 'away', 'arrived']) {
    const h = runnerOf({ charger: { ...WB, phases: 3, maxAmps: 16 } });
    const w = wallbox(h, { pv: 12500 });
    const run = async (n) => {
      for (let k = 0; k < n; k++, clock.t += 15000) await h.runner.tickCharger(clock.t);
    };
    await run(60);
    h.fail = (kind, id) => id === 'set';
    w.pv = 4800;
    while (!h.runner._setFail) await run(1);
    h.sent.length = 0;
    const snap = h.snap;
    if (what === 'manual') w.amps = 0;
    if (what === 'arrived') w.amps = 6;
    if (what === 'unplugged') h.snap = () => ({ ...snap(), chargerConnected: false, chargerPowerW: 0 });
    if (what === 'away') h.snap = () => ({ ...snap(), chargerRead: false, chargerAway: true });
    await run(what === 'manual' ? 6 : 80); // nach 90 s startet die Planung ein gestopptes Laden selbst neu (wie bisher)
    assert.equal(h.sent.filter((s) => s[1] === 'set').length, 0, what);
  }
}));

test('Wallbox: mehr Strom wird nicht wiederholt, wenn der Zähler ausfällt oder die Sonne schon wieder weg ist', () => withClock(async (clock) => {
  for (const what of ['blind', 'clouds']) {
    const h = runnerOf({ charger: { ...WB, phases: 3, maxAmps: 16, stepDownHoldS: 600 } });
    const w = wallbox(h, { pv: 7000 });
    const run = async (n) => {
      for (let k = 0; k < n; k++, clock.t += 15000) await h.runner.tickCharger(clock.t);
    };
    await run(60);
    const low = w.amps;
    assert.ok(low >= 6 && low < 16);
    h.fail = (kind, id) => id === 'set';
    w.pv = 12500;
    while (!h.runner._setFail) await run(1);
    h.fail = null;
    h.sent.length = 0;
    const snap = h.snap;
    if (what === 'blind') h.snap = () => ({ ...snap(), gridW: null });
    else w.pv = 7000;
    await run(what === 'blind' ? 3 : 20);
    assert.deepEqual(h.sent.filter((s) => s[1] === 'set' && s[3] > low), [], what);
  }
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

test('Hausanschluss: eine gescheiterte Drosselung geht in jedem Lauf nochmals raus, auch bei einem einphasigen Auto und nach früheren Fehlern', () => withClock(async (clock) => {
  const h = runnerOf({ charger: { ...WB, phases: 3, maxAmps: 16, chargeNow: true }, fuse: { enabled: true, live: true, amps: 25, reservePct: 90, holdS: 10, throttle: true, shed: [] } });
  const w = wallbox(h);
  w.houseA = 3;
  // Einphasiges Auto, die Planung rechnet mit drei Phasen: 16 A sind 3680 W, weniger als 10 A auf drei Phasen
  h.snap = () => {
    const p = w.amps * 230;
    return {
      gridW: w.houseA * 690 + p, houseW: w.houseA * 690, pvW: 0, chargerRead: true, chargerConnected: true, chargerPowerW: p, chargerState: 'x', chargerPhases: 1, phaseA: [w.houseA + w.amps, w.houseA, w.houseA],
    };
  };
  for (let k = 0; k < 20; k++, clock.t += 15000) await h.runner.tickCharger(clock.t);
  assert.equal(w.amps, 16);
  let left = 5;
  h.fail = (kind, id) => id === 'set' && left-- > 0;
  h.sent.length = 0;
  w.houseA = 12;
  let over = 0;
  for (let k = 0; k < 60 && w.houseA + w.amps > 22.5; k++, clock.t += 5000) {
    h.runner._snapshot = null;
    await h.runner.tickCharger(clock.t);
    over += 1;
  }
  assert.equal(over, 6, 'fünf Fehler, der sechste Versuch sitzt');
  assert.ok(w.amps > 0 && w.houseA + w.amps <= 22.5);
}));

test('Wallbox: wirkt «mehr Strom» verspätet doch noch, während die Planung schon zurück ist, wird der tiefere Strom gesendet', () => withClock(async (clock) => {
  const h = runnerOf({ charger: { ...WB, phases: 3, maxAmps: 16 } });
  const w = wallbox(h, { pv: 7600 });
  const run = async (n) => {
    for (let k = 0; k < n; k++, clock.t += 15000) await h.runner.tickCharger(clock.t);
  };
  await run(60);
  const low = w.amps;
  h.fail = (kind, id) => id === 'set';
  w.pv = 12500;
  while (!h.runner._setFail) await run(1);
  const high = h.runner.chargerSt.currentAmps;
  assert.ok(high > low);
  h.fail = null;
  w.pv = 7600;
  await run(3);
  assert.equal(h.runner.chargerSt.currentAmps, low);
  w.amps = high; // 45 s nach dem «gescheiterten» Befehl
  await run(8);
  assert.equal(w.amps, low);
  // Bestätigt: stellt später jemand von Hand mehr ein, redet die App nicht drein
  await run(20);
  assert.equal(h.runner._setFail, null);
}));

test('Wallbox: nach zwei Minuten auf dem geplanten Wert gilt ein gescheiterter Befehl als angekommen', () => withClock(async (clock) => {
  const h = runnerOf({ charger: { ...WB, phases: 3, maxAmps: 16 } });
  const w = wallbox(h, { pv: 12500 });
  const run = async (n) => {
    for (let k = 0; k < n; k++, clock.t += 15000) await h.runner.tickCharger(clock.t);
  };
  await run(60);
  h.fail = (kind, id) => id === 'set';
  w.pv = 7600;
  while (!h.runner._setFail) await run(1);
  h.fail = null;
  w.amps = h.runner.chargerSt.currentAmps;
  await run(4);
  assert.ok(h.runner._setFail, 'nach einer Minute noch nicht sicher');
  await run(8);
  assert.equal(h.runner._setFail, null);
  h.sent.length = 0;
  w.amps = 12; // von Hand
  w.pv = 7600 + (12 - h.runner.chargerSt.currentAmps) * 690;
  await run(2);
  assert.deepEqual(h.sent, []);
}));

test('Wallbox: «weniger Strom» geht verloren, während das Auto von sich aus so wenig zieht: danach wird es nachgeholt', () => withClock(async (clock) => {
  const h = runnerOf({ charger: { ...WB, phases: 3, maxAmps: 16 } });
  const w = wallbox(h, { pv: 11900 });
  let limit = 99; // das Auto begrenzt selbst
  h.snap = () => {
    const p = Math.min(w.amps, limit) * 690;
    return {
      gridW: 690 + p - w.pv, houseW: 690, pvW: w.pv, chargerRead: true, chargerConnected: true, chargerPowerW: p, chargerState: 'x', chargerPhases: 3,
    };
  };
  const run = async (n) => {
    for (let k = 0; k < n; k++, clock.t += 15000) await h.runner.tickCharger(clock.t);
  };
  await run(40);
  assert.equal(w.amps, 16);
  limit = 8;
  await run(8);
  h.fail = (kind, id) => id === 'set';
  w.pv = 6300;
  for (let k = 0; k < 40 && !h.runner._setFail; k++) await run(1);
  h.fail = null;
  const plan = h.runner.chargerSt.currentAmps;
  assert.equal(plan, 8);
  await run(20); // fünf Minuten lang sieht es aus, als wäre der Befehl angekommen
  assert.equal(w.amps, 16);
  limit = 99;
  await run(2);
  assert.equal(w.amps, 8);
}));

test('Wallbox: bleibt der Strom nach mehreren Fehlern unter dem geplanten, wird weiter versucht', () => withClock(async (clock) => {
  const h = runnerOf({ charger: { ...WB, phases: 3, maxAmps: 16 } });
  const w = wallbox(h, { pv: 7000 });
  const run = async (n) => {
    for (let k = 0; k < n; k++, clock.t += 15000) await h.runner.tickCharger(clock.t);
  };
  await run(60);
  const low = w.amps;
  h.fail = (kind, id) => id === 'set';
  w.pv = 13000;
  for (let k = 0; k < 40 && !(h.runner._setFail && h.runner.chargerSt.currentAmps === 16); k++) await run(1);
  assert.equal(h.runner.chargerSt.currentAmps, 16);
  w.amps = low + 2; // ein früherer Befehl wirkte verspätet: weder der bestätigte noch der geplante Strom
  h.fail = null;
  await run(6);
  assert.equal(w.amps, 16);
}));

for (const mode of ['immer', 'einmal']) test(`Hausanschluss: hängt die Wallbox 30 Sekunden (${mode}), gehen nur so viele andere Geräte aus wie nötig, und zügig`, () => withClock(async (clock) => {
  const ids = ['d0', 'd1', 'd2', 'd3'];
  const h = runnerOf({
    charger: { ...WB, phases: 3, maxAmps: 16, chargeNow: true },
    fuse: {
      enabled: true, live: true, amps: 25, reservePct: 90, holdS: 10, throttle: true, shed: ids.map((id) => ({ kind: 'device', id, name: id })),
    },
  });
  const w = wallbox(h);
  const on = new Set();
  const load = () => 2 + on.size * 2.5;
  h.snap = () => {
    const p = w.amps * 690;
    return {
      gridW: load() * 690 + p, houseW: load() * 690, pvW: 0, chargerRead: true, chargerConnected: true, chargerPowerW: p, chargerState: 'x', chargerPhases: 3, phaseA: [1, 2, 3].map(() => load() + w.amps),
    };
  };
  h.runner.inputs.shedStates = async () => new Map(ids.map((id) => [id, {
    on: on.has(id), off: !on.has(id), available: true, powerW: on.has(id) ? 1000 : 0,
  }]));
  for (let k = 0; k < 20; k++, clock.t += 15000) await h.runner.tickCharger(clock.t);
  assert.equal(w.amps, 16);
  const org = h.runner.actuators.charger;
  let hung = 0;
  let broken = true;
  h.runner.actuators.charger = async (id, cmd, o) => {
    if (!broken) return org(id, cmd, o);
    hung += 1;
    if (mode === 'einmal') broken = false;
    clock.t += Math.min(30000, o.timeoutMs || 30000);
    throw new Error('Zeitüberschreitung');
  };
  h.onSent = ((prev) => (kind, id, v) => {
    if (kind === 'shed') on.delete(id);
    else if (prev) prev(kind, id, v);
  })(h.onSent);
  ids.forEach((id) => on.add(id));
  const t0 = clock.t;
  const step = async () => {
    const t = clock.t;
    h.runner._snapshot = null;
    await h.runner.tickCharger(t);
    clock.t += 5000;
  };
  if (mode === 'einmal') {
    for (let k = 0; k < 20; k++) await step();
    assert.equal(on.size, 3, 'die Wallbox geht wieder: nur das erste Gerät musste weichen');
    assert.ok(w.amps < 16);
    assert.equal(h.runner.fuseCurrent.over, false);
    return;
  }
  while (on.size > 1 && clock.t - t0 < 600000) await step();
  assert.ok(hung <= 4);
  assert.ok(clock.t - t0 <= 60000, `${(clock.t - t0) / 1000} s`);
  // Ist niemand mehr abzuschalten, geht wieder ein echter Befehl an die Wallbox
  broken = false;
  for (let k = 0; k < 40; k++) await step();
  assert.equal(h.runner.fuseCurrent.over, false);
  assert.equal(h.runner._setFail, null);
  assert.equal(w.amps, h.runner.chargerSt.currentAmps);
}));

test('Hausanschluss: bei Überlast wartet die App nur kurz auf die Wallbox', async () => {
  const a = new Actuators({ i18n: { getLanguage: () => 'de' }, flow: { getTriggerCard: () => ({ trigger: () => new Promise(() => {}) }) } });
  const t0 = Date.now();
  await assert.rejects(a.charger('wb', { type: 'set', amps: 6, phases: 3 }, { live: true, timeoutMs: 30 }), /Zeitüberschreitung/);
  assert.ok(Date.now() - t0 < 5000);
  // Ohne Überlast gilt die übliche Wartezeit
  const h = runnerOf({ charger: { ...WB, chargeNow: true } });
  const seen = [];
  h.runner.actuators.charger = async (id, cmd, o) => { seen.push(o.timeoutMs); };
  await h.runner._execCharger('wb', [{ type: 'stop' }]);
  h.runner.fuseLive = true;
  h.runner.fuseCurrent = { over: true };
  await h.runner._execCharger('wb', [{ type: 'stop' }]);
  assert.deepEqual(seen, [undefined, 10000]);
});

test('Wallbox: kam das gescheiterte Einstellen beim Ladestart doch an, redet die App bei einer Änderung von Hand nicht drein', () => withClock(async (clock) => {
  const h = runnerOf({ charger: { ...WB, phases: 3, maxAmps: 16, chargeNow: true } });
  const w = wallbox(h);
  let bad = 0;
  h.fail = (kind, id) => {
    if (id !== 'set' || bad) return false;
    bad += 1;
    w.amps = 16; // kommt an, nur die Bestätigung nicht
    return true;
  };
  for (let k = 0; k < 40; k++, clock.t += 15000) await h.runner.tickCharger(clock.t);
  assert.equal(bad, 1);
  h.sent.length = 0;
  w.amps = 8; // von Hand
  for (let k = 0; k < 40; k++, clock.t += 15000) await h.runner.tickCharger(clock.t);
  assert.deepEqual(h.sent, []);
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
  // Eigener, späterer Zeitpunkt: sonst gälte er neben einem Ereignis desselben Laufs schon als gesehen und der Auslöser fiele aus
  const others = h.runner.fuseEvents.filter((e) => e.action !== 'shed').map((e) => e.ts);
  assert.ok(!others.includes(shed[0].ts));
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

test('Verbraucher: nach einer Minute noch aus, dann von Hand eingeschaltet: bleibt an', () => withClock(async (clock) => {
  const h = runnerOf({ consumers: [consumer()] });
  let on = false;
  h.snap = () => ({ gridW: -3000, pvW: 3000 });
  h.devices = () => new Map([['d1', {
    actualOn: on, powerW: 0, available: true, values: {},
  }]]);
  h.fail = (kind, id) => id === 'd1:on';
  for (let k = 0; k < 2; k++, clock.t += 30000) await h.runner.tickCharger(clock.t);
  h.snap = () => ({ gridW: 500, pvW: 0 });
  for (let k = 0; k < 4; k++, clock.t += 30000) await h.runner.tickCharger(clock.t);
  on = true;
  h.sent.length = 0;
  for (let k = 0; k < 60; k++, clock.t += 30000) await h.runner.tickCharger(clock.t);
  assert.match(h.runner.consumerCurrent[0].reason, /von Hand eingeschaltet/);
  assert.equal(h.sent.length, 0);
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

test('SG-Ready: ein hängendes Relais wird auch nach einem Neustart erkannt und beim Ausschalten des Moduls gelöst', () => withClock(async (clock) => {
  const h = await sgSetup(clock);
  h.pv = 5000;
  await h.step(clock);
  h.pv = 0;
  h.fail = () => true;
  await h.step(clock);
  h.ctl.stop();
  const n = await controllerOf({}, h.settings);
  n.fail = () => true;
  await n.step(clock);
  assert.equal(n.runner.sgReadyCurrent.state, 'boost', 'das Relais ist noch an');
  n.fail = null;
  n.sent.length = 0;
  n.ctl.putConfig({ sgready: { enabled: false } });
  await flush();
  assert.deepEqual(n.sent.map((s) => s[1]), ['r1=false']);
  n.ctl.stop();
}));

test('SG-Ready: das hängende Relais geht auch dann aus, wenn das Modul rund um einen Neustart ausgeschaltet wird', () => withClock(async (clock) => {
  for (const when of ['after', 'before']) {
    const h = await sgSetup(clock);
    h.pv = 5000;
    await h.step(clock);
    h.pv = 0;
    h.fail = () => true;
    await h.step(clock);
    if (when === 'before') { // ausgeschaltet, aber die App hält an, bevor die Freigabe drankommt
      h.runner._queues.set('charger', new Promise(() => {}));
      h.ctl.putConfig({ sgready: { enabled: false } });
      await flush();
    }
    h.ctl.stop();
    const n = await controllerOf({}, h.settings);
    if (when === 'after') { // neu gestartet und vor dem ersten Lauf ausgeschaltet
      n.ctl.putConfig({ sgready: { enabled: false } });
      await flush();
    }
    assert.deepEqual(n.sent.map((s) => s[1]), ['r1=false'], when);
    assert.equal(n.settings.get('ems.sgOut'), 'off');
    n.ctl.stop();
  }
}));

test('SG-Ready: ein totes Relais wird bei ausgeschaltetem Modul nur mit Pausen und höchstens einen Tag lang versucht', () => withClock(async (clock) => {
  const h = await sgSetup(clock);
  h.pv = 5000;
  await h.step(clock);
  h.pv = 0;
  h.fail = () => true;
  await h.step(clock);
  h.ctl.stop();
  h.settings.set('ems.config', { ...h.settings.get('ems.config'), sgready: { ...h.settings.get('ems.config').sgready, enabled: false } });
  const n = await controllerOf({}, h.settings);
  n.fail = () => true;
  const t0 = clock.t;
  const run = async (until) => {
    for (; clock.t < until; clock.t += 60000) await n.runner.tickCharger(clock.t);
  };
  await run(t0 + 3600000);
  assert.equal(n.sent.length, 12, 'in der ersten Stunde alle fünf Minuten');
  assert.equal(n.runner._sgStillOn(), true);
  await run(t0 + 25 * 3600000);
  assert.equal(n.sent.length, 59, 'danach alle 30 Minuten, der letzte Versuch nach einem Tag');
  assert.equal(n.settings.get('ems.sgOut'), 'off');
  assert.equal(n.runner._sgStillOn(), false);
  const rows = switchRows(n.runner.switchLog.events);
  assert.equal(rows.length, 1, 'eine Serie im Protokoll');
  n.ctl.stop();
}));

test('SG-Ready: Modul während des Laufs ausgeschaltet und das Relais hängt: auch nach den Freigabe-Versuchen wird es noch gelöst', () => withClock(async (clock) => {
  const h = await sgSetup(clock);
  h.pv = 5000;
  await h.step(clock);
  h.fail = () => true;
  h.ctl.putConfig({ sgready: { enabled: false } });
  await flush();
  for (let k = 0; k < 5 && h.ctl._release; k++) { // alle geplanten Versuche der Freigabe scheitern
    clock.t += 60000;
    h.ctl._releaseTimer.f();
    await flush();
    assert.equal(h.runner._sgStillOn(), true);
    await h.runner.tickCharger(clock.t);
  }
  assert.equal(h.ctl._release, null);
  h.fail = null;
  h.sent.length = 0;
  for (let k = 0; k < 10; k++, clock.t += 60000) await h.runner.tickCharger(clock.t);
  assert.deepEqual(h.sent.map((s) => s[1]), ['r1=false']);
  assert.equal(h.runner._sgStillOn(), false);
  h.ctl.stop();
}));

const SG2 = {
  ...SG, forceRelay: { deviceId: 'r2', capability: 'onoff' }, allowForced: true, forcedMinSolarW: 3000,
};

test('SG-Ready: das Zwangs-Relais geht immer vor der Empfehlung aus, auch nach einem Neustart oder wenn sein «ein» scheinbar scheiterte', () => withClock(async (clock) => {
  for (const when of ['restart', 'failedOn', 'failedOnRestart']) {
    const real = { r1: false, r2: false };
    const locks = [];
    const wire = (h) => {
      h.onSent = (kind, id) => {
        const m = /^(r[12])=(true|false)$/.exec(id);
        if (m) real[m[1]] = m[2] === 'true';
        if (real.r2 && !real.r1) locks.push(id);
      };
      h.snap = () => ({ gridW: 500 - h.pv, pvW: h.pv });
    };
    let h = await controllerOf({ sgready: SG2 });
    wire(h);
    h.pv = 0;
    await h.step(clock);
    if (when !== 'restart') {
      h.fail = (kind, id) => {
        if (id !== 'r2=true') return false;
        real.r2 = true; // kommt an, nur die Bestätigung nicht
        return true;
      };
    }
    h.pv = 9000;
    for (let k = 0; k < 6; k++) await h.step(clock);
    assert.deepEqual(real, { r1: true, r2: true }, when);
    if (when !== 'failedOn') {
      h.ctl.stop();
      h = await controllerOf({}, h.settings);
      wire(h);
      h.pv = 9000;
    }
    h.fail = null;
    h.ctl.putConfig({ sgready: { allowForced: false } }); // vor dem ersten Lauf
    await flush();
    for (let k = 0; k < 3; k++) await h.step(clock);
    h.pv = 0;
    for (let k = 0; k < 4; k++) await h.step(clock);
    assert.deepEqual([real, locks], [{ r1: false, r2: false }, []], when);
    h.ctl.stop();
  }
}));

test('SG-Ready: kam «ein» trotz Fehlermeldung an, wird beim Ende «aus» gesendet', () => withClock(async (clock) => {
  for (const output of ['relays', 'flows']) {
    const h = await controllerOf({ sgready: { ...SG, output } });
    h.pv = 0;
    h.snap = () => ({ gridW: 500 - h.pv, pvW: h.pv });
    await h.step(clock);
    await h.step(clock);
    h.fail = () => true;
    h.pv = 5000;
    await h.step(clock);
    h.fail = null;
    h.sent.length = 0;
    h.pv = 0;
    for (let k = 0; k < 3; k++) await h.step(clock);
    assert.deepEqual(h.sent.map((s) => s[1]), [output === 'flows' ? 'sgready.normal' : 'r1=false'], output);
    h.ctl.stop();
  }
}));

test('SG-Ready: kam das «aus» der Empfehlung trotz Fehler an, geht sie vor dem Zwang wieder ein', () => withClock(async (clock) => {
  const real = { r1: false, r2: false };
  const locks = [];
  const note = (id) => {
    const m = /^(r[12])=(true|false)$/.exec(id);
    if (m) real[m[1]] = m[2] === 'true';
    if (real.r2 && !real.r1) locks.push(id);
  };
  const h = await controllerOf({ sgready: SG2 });
  h.onSent = (kind, id) => note(id);
  h.snap = () => ({ gridW: 500 - h.pv, pvW: h.pv });
  h.pv = 0;
  await h.step(clock);
  h.pv = 2000;
  for (let k = 0; k < 3; k++) await h.step(clock);
  assert.deepEqual(real, { r1: true, r2: false });
  h.fail = (kind, id) => {
    if (id !== 'r1=false') return false;
    note(id);
    return true;
  };
  h.pv = 0;
  await h.step(clock);
  assert.equal(h.runner._sgStillOn(), true, 'gilt weiter als nicht gelöst');
  h.pv = 9000;
  for (let k = 0; k < 6; k++) await h.step(clock);
  assert.deepEqual([real, locks], [{ r1: true, r2: true }, []]);
  h.ctl.stop();
}));

test('SG-Ready: ging nur die Empfehlung ein und der zweite Schritt nicht, weiss das auch ein Neustart', () => withClock(async (clock) => {
  const h = await controllerOf({ sgready: SG2 });
  h.snap = () => ({ gridW: 500 - h.pv, pvW: h.pv });
  h.fail = (kind, id) => id === 'r2=false';
  h.pv = 2000;
  for (let k = 0; k < 3; k++) await h.step(clock);
  assert.ok(h.sent.some((s) => s[1] === 'r1=true' && s[2]));
  h.ctl.putConfig({ sgready: { enabled: false } });
  await flush();
  h.ctl.stop();
  h.settings.set('ems.releasePending', null); // die Freigabe hat schon aufgegeben
  const n = await controllerOf({}, h.settings);
  for (let k = 0; k < 2; k++) await n.step(clock);
  assert.deepEqual(n.sent.map((s) => s[1]), ['r2=false', 'r1=false']);
  n.ctl.stop();
}));

test('SG-Ready: Relais hängt, Modul aus und Testmodus: danach live wird es trotzdem noch gelöst', () => withClock(async (clock) => {
  for (const output of ['relays', 'flows']) {
    for (const moduleOn of [true, false]) {
      const off = output === 'flows' ? 'sgready.normal' : 'r1=false';
      const h = await controllerOf({ sgready: { ...SG, output } });
      h.snap = () => ({ gridW: 500 - h.pv, pvW: h.pv });
      h.pv = 5000;
      await h.step(clock);
      await h.step(clock);
      h.fail = (kind, id) => id === off;
      h.ctl.putConfig({ sgready: { enabled: false } });
      await flush();
      await h.step(clock);
      h.ctl.putConfig({ silent: true });
      await flush();
      for (let k = 0; k < 5; k++) await h.step(clock);
      assert.equal(h.runner._sgStillOn(), true);
      h.fail = null;
      h.pv = 0;
      h.sent.length = 0;
      h.ctl.putConfig({ silent: false, sgready: { enabled: moduleOn, live: true } });
      await flush();
      for (let k = 0; k < 15; k++) await h.step(clock);
      assert.deepEqual(h.sent.map((s) => s[1]), [off], `${output} ${moduleOn}`);
      assert.equal(h.runner._sgStillOn(), false);
      h.ctl.stop();
    }
  }
}));

test('SG-Ready: scheitert das Abschalten des Zwangs-Relais durch den Hausanschluss-Schutz, wird es nachgeholt (keine Sperre)', () => withClock(async (clock) => {
  const h = await controllerOf({
    sgready: SG2,
    fuse: {
      enabled: true, live: true, amps: 25, reservePct: 90, holdS: 10, restoreMin: 5, throttle: false, shed: [{ kind: 'device', id: 'r2', name: 'Zwang' }],
    },
  });
  const real = { r1: false, r2: false };
  let house = 5;
  h.snap = () => ({ gridW: 500 - h.pv, pvW: h.pv, phaseA: [house, house, house] });
  h.runner.inputs.shedStates = async () => new Map([['r2', {
    on: real.r2, off: !real.r2, available: true, powerW: null,
  }]]);
  h.onSent = (kind, id) => {
    const m = /^(r[12])=(true|false)$/.exec(id);
    if (m) real[m[1]] = m[2] === 'true';
    if (kind === 'shed') real[id] = false;
  };
  h.pv = 9000;
  for (let k = 0; k < 6; k++) await h.step(clock);
  assert.deepEqual(real, { r1: true, r2: true });
  house = 30;
  h.fail = (kind, id) => /^r2/.test(id);
  for (let k = 0; k < 6 && !h.runner.fuseSt.failed['d:r2']; k++) await h.step(clock);
  assert.ok(h.runner.fuseSt.failed['d:r2']);
  h.fail = null;
  house = 5;
  h.pv = 0;
  for (let k = 0; k < 10; k++) await h.step(clock);
  assert.deepEqual(real, { r1: false, r2: false });
  h.ctl.stop();
}));

test('SG-Ready: ein gelöschtes Zwangs-Relais hält die Empfehlung nicht fest', () => withClock(async (clock) => {
  const h = await controllerOf({ sgready: SG2 });
  h.snap = () => ({ gridW: 500 - h.pv, pvW: h.pv });
  h.fail = (kind, id) => /^r2/.test(id) && 'Not Found: Device';
  h.pv = 9000;
  for (let k = 0; k < 6; k++) await h.step(clock);
  assert.ok(h.sent.some((s) => s[1] === 'r2=true' && !s[2]));
  assert.equal(h.settings.get('ems.sgOut'), 'boost', 'ein fehlendes Gerät kann nicht angegangen sein');
  h.ctl.putConfig({ sgready: { allowForced: false } });
  h.pv = 0;
  for (let k = 0; k < 4; k++) await h.step(clock);
  assert.equal(h.sent.at(-1)[1], 'r1=false');
  assert.equal(h.runner._sgStillOn(), false);
  h.ctl.stop();
}));

test('SG-Ready: was im Testmodus «geschaltet» wurde, zählt beim späteren Lösen nicht (keine Sperre, nichts bleibt an)', () => withClock(async (clock) => {
  for (const pvTest of [0, 2000]) {
    const real = { r1: false, r2: false };
    let locked = false;
    const h = await controllerOf({ sgready: SG2 });
    h.onSent = (kind, id, v, live) => {
      const m = live && /^(r[12])=(true|false)$/.exec(id);
      if (m) real[m[1]] = m[2] === 'true';
      locked = locked || (real.r2 && !real.r1);
    };
    h.snap = () => ({ gridW: 500 - h.pv, pvW: h.pv });
    h.pv = 9000;
    for (let k = 0; k < 6; k++) await h.step(clock);
    assert.deepEqual(real, { r1: true, r2: true });
    h.fail = (kind, id, live) => live && /^r[12]/.test(id);
    h.ctl.putConfig({ silent: true });
    await flush();
    for (let k = 0; k < 5 && h.ctl._release; k++) { // alle Versuche der Freigabe scheitern
      clock.t += 60000;
      h.ctl._releaseTimer.f();
      await flush();
    }
    h.pv = pvTest;
    for (let k = 0; k < 60; k++) await h.step(clock);
    h.ctl.putConfig({ sgready: { enabled: false } });
    await flush();
    for (let k = 0; k < 3; k++) await h.step(clock);
    h.fail = null;
    h.pv = 0;
    h.ctl.putConfig({ silent: false });
    await flush();
    for (let k = 0; k < 30; k++) await h.step(clock);
    assert.deepEqual([real, locked], [{ r1: false, r2: false }, false], `Sonne im Testmodus ${pvTest}`);
    assert.equal(h.settings.get('ems.sgOut'), 'off');
    h.ctl.stop();
  }
}));

test('SG-Ready: aufgegeben mit totem Relais: nach einem Tag gilt der Soll wieder als normal, auch über einen Neustart; gelöst wird es trotzdem noch', () => withClock(async (clock) => {
  const h = await controllerOf({ sgready: SG });
  h.snap = () => ({ gridW: 500 - h.pv, pvW: h.pv });
  h.pv = 5000;
  await h.step(clock);
  await h.step(clock);
  h.fail = () => true;
  h.ctl.putConfig({ sgready: { enabled: false, live: false } });
  await flush();
  h.ctl._release = null;
  const t0 = clock.t;
  for (let k = 0; k < 13; k++, clock.t += 3600000) await h.runner.tickCharger(clock.t);
  assert.equal(h.runner._sgOff.since, t0);
  h.ctl.stop();
  h.settings.set('ems.releasePending', null);
  const n = await controllerOf({}, h.settings);
  for (let k = 0; k < 13; k++, clock.t += 3600000) await n.runner.tickCharger(clock.t);
  assert.equal(n.runner._sgOff.since, t0, 'die Frist läuft über den Neustart weiter');
  assert.ok(clock.t - n.runner._sgOff.since >= 24 * 3600000);
  assert.equal(n.runner._sgStillOn(), true);
  n.sent.length = 0;
  n.ctl.putConfig({ sgready: { enabled: false, live: true } });
  await flush();
  for (let k = 0; k < 3; k++) await n.step(clock);
  assert.deepEqual(n.sent.map((s) => s[1]), ['r1=false']);
  assert.equal(n.runner._sgStillOn(), false);
  n.ctl.stop();
}));

test('SG-Ready: war die App lange aus oder sprang die Uhr zurück, wird ein hängendes Relais danach trotzdem weiter versucht', () => withClock(async (clock) => {
  for (const jump of [30 * 3600000, -5 * 3600000]) {
    const h = await controllerOf({ sgready: SG });
    h.snap = () => ({ gridW: 500 - h.pv, pvW: h.pv });
    h.pv = 5000;
    await h.step(clock);
    await h.step(clock);
    h.fail = () => true;
    h.ctl.putConfig({ sgready: { enabled: false } });
    await flush();
    h.ctl._release = null;
    await h.step(clock);
    assert.equal(h.runner._sgOff.live, true);
    h.ctl.stop();
    h.settings.set('ems.releasePending', null);
    clock.t += jump;
    const n = await controllerOf({}, h.settings);
    n.fail = () => true;
    await n.step(clock);
    assert.deepEqual(n.sent.map((s) => s[1]), ['r1=false']);
    assert.equal(n.runner._sgStillOn(), true, 'noch nicht aufgegeben');
    n.fail = null;
    clock.t += 300000;
    await n.step(clock);
    assert.equal(n.sent.length, 2);
    assert.equal(n.settings.get('ems.sgOut'), 'off');
    n.ctl.stop();
  }
}));

test('Warmwasser: der normale Soll wird wieder gelernt, wenn ein aufgegebenes SG-Ready-Relais seit einem Tag hängt', () => withClock(async (clock) => {
  const h = await controllerOf({
    sgready: SG, dhw: { ...DHW, targetSource: 'device', targetId: 'hp', targetCapability: 'soll' },
  });
  h.snap = () => ({ gridW: 500 - h.pv, pvW: h.pv });
  h.runner.inputs.readNumber = async (id) => (id === 'hp' ? 50 : null);
  h.pv = 5000;
  await h.step(clock);
  await h.step(clock);
  h.runner._dhwSollBase = null;
  h.fail = (kind, id) => /^r1/.test(id);
  h.ctl.putConfig({ sgready: { enabled: false, live: false } });
  await flush();
  h.pv = 0;
  for (let k = 0; k < 23; k++, clock.t += 3600000) await h.runner.tickCharger(clock.t);
  assert.equal(h.runner._dhwSollBase, null);
  for (let k = 0; k < 3; k++, clock.t += 3600000) await h.runner.tickCharger(clock.t);
  assert.equal(h.runner._dhwSollBase, 50);
  h.ctl.stop();
}));

test('SG-Ready: ein gelöschtes Zwangs-Relais schreibt nicht bei jedem Lauf in den Speicher; kommt es wieder, wird es gemerkt', () => withClock(async (clock) => {
  const h = await controllerOf({ sgready: SG2 });
  let writes = 0;
  const { set } = h.settings;
  h.settings.set = function count(k, v) {
    if (k === 'ems.sgOut') writes += 1;
    return set.call(this, k, v);
  };
  h.snap = () => ({ gridW: 500 - h.pv, pvW: h.pv });
  h.fail = (kind, id) => /^r2/.test(id) && 'Not Found: Device';
  h.pv = 9000;
  for (let k = 0; k < 40; k++) await h.step(clock);
  assert.ok(h.sent.filter((s) => s[1] === 'r2=true').length > 20);
  assert.ok(writes <= 4, `${writes} Schreibvorgänge`);
  h.fail = (kind, id) => /^r2/.test(id); // wieder da, aber ohne Bestätigung: könnte an sein
  await h.step(clock);
  assert.equal(h.settings.get('ems.sgOut'), 'forced');
  h.ctl.stop();
}));

test('SG-Ready: Zwangs-Relais während des Zwangs gelöscht und Modul aus: der Verweis wird gemeldet, nach «Verweis entfernen» geht die Empfehlung aus', () => withClock(async (clock) => {
  const h = await controllerOf({ sgready: SG2 });
  h.snap = () => ({ gridW: 500 - h.pv, pvW: h.pv });
  h.pv = 9000;
  for (let k = 0; k < 6; k++) await h.step(clock);
  assert.equal(h.settings.get('ems.sgOut'), 'forced');
  h.fail = (kind, id) => /^r2/.test(id) && 'Not Found: Device';
  h.ctl.putConfig({ sgready: { enabled: false } });
  await flush();
  for (let k = 0; k < 3; k++) await h.step(clock);
  const refs = collectRefs(h.ctl.getConfig(), h.ctl._refOpts());
  assert.ok(refs.some((r) => r.key === 'sgready.forceRelay' && r.id === 'r2'));
  assert.ok(!collectRefs(h.ctl.getConfig()).some((r) => r.area === 'sgready'), 'sonst nur eingeschaltete Module');
  h.ctl.checkRefs = async () => ({});
  await h.ctl.clearRef('sgready.forceRelay');
  await flush();
  h.sent.length = 0;
  for (let k = 0; k < 70; k++) await h.step(clock);
  assert.deepEqual(h.sent.map((s) => s[1]), ['r1=false']);
  assert.equal(h.settings.get('ems.sgOut'), 'off');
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

test('Warmwasser: ein nicht schaltbares SG-Ready-Relais sperrt das Programm höchstens 30 Minuten', () => withClock(async (clock) => {
  const h = await controllerOf({ sgready: SG, dhw: DHW });
  h.pv = 0;
  h.snap = () => ({ gridW: 500 - h.pv, pvW: h.pv });
  await h.step(clock);
  await h.step(clock);
  h.pv = 5000;
  await h.step(clock);
  h.pv = 0;
  h.fail = (kind) => kind === 'program';
  for (let k = 0; k < 20; k++) await h.step(clock);
  h.runner.requestManualStart('dhw');
  await h.step(clock);
  assert.equal(h.runner.dhwCurrent.on, false, 'nach 10 Minuten noch gesperrt: die Wärmepumpe läuft ja noch auf Empfehlung');
  for (let k = 0; k < 45; k++) await h.step(clock);
  h.runner.requestManualStart('dhw');
  await h.step(clock);
  assert.equal(h.runner.dhwCurrent.on, true);
  h.ctl.stop();
}));

test('Warmwasser: der erhöhte Soll eines hängenden SG-Ready-Relais wird nie zum normalen Soll', () => withClock(async (clock) => {
  const h = await controllerOf({ sgready: SG, dhw: { ...DHW, targetSource: 'device', targetId: 'hp', targetCapability: 'soll' } });
  h.num = { hp: 48 };
  h.pv = 0;
  h.snap = () => ({ gridW: 500 - h.pv, pvW: h.pv });
  await h.step(clock);
  await h.step(clock);
  h.pv = 5000;
  await h.step(clock);
  h.num.hp = 60; // die Wärmepumpe zeigt den Soll von SG-Ready
  h.pv = 0;
  h.fail = (kind) => kind === 'program';
  for (let k = 0; k < 70; k++) await h.step(clock);
  assert.equal(h.runner._dhwSollBase, 48);
  // Ein offenes Zurücksetzen gilt nicht als «von Hand gestellt»
  h.runner._dhwNormalCheck = {
    expectC: 48, since: clock.t - 3600000, tries: 0, errors: 1,
  };
  for (let k = 0; k < 30; k++) await h.step(clock);
  assert.ok(h.runner._dhwNormalCheck);
  h.ctl.stop();
}));

test('Warmwasser: «zurück auf Normal» nur live und höchstens einen Tag lang nachholen', () => withClock(async (clock) => {
  const start = (at0, over = {}) => controllerOf({}, new Map([['ems.config', clone({ ...BASE, dhw: DHW, ...over })], ['ems.dhwOut', { on: true, at: at0 }]]));
  const test1 = await start(clock.t - 3600000, { silent: true });
  await test1.step(clock);
  await test1.step(clock);
  assert.deepEqual([test1.runner.hwEvents.length, test1.sent.length], [0, 0], 'im Testmodus kein Eintrag');
  test1.ctl.stop();
  const old = await start(clock.t - 30 * 86400000);
  await old.step(clock);
  assert.equal(old.sent.length, 0);
  old.ctl.stop();
}));

test('Warmwasser: ein von Hand gestellter Soll bleibt, wenn das Zurücksetzen vorher scheiterte', () => withClock(async (clock) => {
  const h = runnerOf({ dhw: { ...DHW, targetSource: 'device', targetId: 'hp', targetCapability: 'soll' } }, mem({ dhwNormalCheck: { expectC: 48, since: at(12), tries: 0 } }));
  h.num = { hp: 30 };
  h.fail = () => true;
  const run = async (n) => {
    for (let k = 0; k < n; k++, clock.t += 60000) await h.runner.tickCharger(clock.t);
  };
  await run(40);
  h.num.hp = 50;
  h.fail = null;
  h.sent.length = 0;
  await run(30);
  assert.equal(h.sent.length, 0);
  assert.deepEqual([h.runner._dhwNormalCheck, h.runner._dhwSollBase], [null, 50]);
  // Ohne Verzögern darf der normale Soll gleich dem (unbenutzten) abgesenkten Wert sein
  h.runner._dhwSollBase = 45;
  assert.equal(h.runner._normalSetpoint({ programC: 52, delayC: 45, normalC: 48 }, false), 45);
  assert.equal(h.runner._normalSetpoint({ programC: 52, delayC: 45, normalC: 48 }, true), 48);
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
  clock.t += 60000;
  const n = await controllerOf({}, settings);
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
  assert.equal(n.sent.length, 0);
  assert.equal(settings.get('ems.releasePending'), null);
  n.ctl.stop();
}));

test('Freigabe in den Testmodus: beim Start sofort, bevor ein Testlauf die Merker löscht; scheitert sie, folgen weitere Versuche', () => withClock(async (clock) => {
  const mk = () => new Map([['ems.config', clone({ ...BASE, consumers: [consumer()] })], ['ems.consumerStates', { d1: { isOn: true, byApp: true, startedAt: at(11) } }]]);
  const interrupt = async (settings) => {
    const h = await controllerOf({}, settings);
    h.runner._queues.set('charger', new Promise(() => {}));
    h.ctl.setSilent(true);
    await flush();
    assert.equal(h.sent.length, 0);
    h.ctl.stop();
  };
  const a = mk();
  await interrupt(a);
  const n = await controllerOf({}, a);
  assert.deepEqual(n.sent.map((s) => s[1]), ['d1:off']);
  assert.equal(a.get('ems.releasePending'), null);
  n.ctl.stop();

  const b = mk();
  await interrupt(b);
  const real = EmsController.prototype._resumeRelease;
  let m;
  EmsController.prototype._resumeRelease = function resume() {
    this.runner.actuators.consumer = async () => { throw new Error('weg'); };
    real.call(this);
  };
  try {
    m = await controllerOf({}, b);
  } finally {
    EmsController.prototype._resumeRelease = real;
  }
  assert.deepEqual(Object.keys(b.get('ems.releasePending').items), ['consumer:d1']);
  m.runner.actuators = actuators(m);
  await m.step(clock); // Testlauf dazwischen
  m.ctl._releaseTimer.f();
  await flush();
  assert.deepEqual(m.sent.map((s) => s[1]), ['d1:off']);
  assert.equal(b.get('ems.releasePending'), null);
  m.ctl.stop();
}));

test('Warmwasser: SG-Ready ausgeschaltet, das Relais hängt: dessen erhöhter Soll wird nicht zum normalen', () => withClock(async (clock) => {
  const h = await controllerOf({ sgready: SG, dhw: { ...DHW, targetSource: 'device', targetId: 'hp', targetCapability: 'soll' } });
  h.num = { hp: 48 };
  h.pv = 0;
  h.snap = () => ({ gridW: 500 - h.pv, pvW: h.pv });
  await h.step(clock);
  await h.step(clock);
  h.pv = 5000;
  await h.step(clock);
  h.num.hp = 60;
  h.pv = 0;
  h.fail = (kind) => kind === 'program';
  await h.step(clock);
  h.ctl.putConfig({ sgready: { enabled: false } });
  await flush();
  for (let k = 0; k < 20; k++) await h.step(clock);
  assert.equal(h.runner.sgReadyCurrent, null);
  assert.equal(h.runner._dhwSollBase, 48);
  h.ctl.stop();
}));

// ---------------------------------------------------------------- Anzeige

test('Freigabe: EMS-Gerät gelöscht und App sofort angehalten: von Hand Eingeschaltetes bleibt an', () => withClock(async () => {
  const settings = new Map([['ems.config', clone({ ...BASE, consumers: [consumer()] })]]);
  const h = await controllerOf({}, settings);
  const cfg = h.ctl.getConfig();
  h.ctl.stop();
  settings.set('ems.releasePending', clone({ items: { 'consumer:d1': cfg }, first: ['consumer:d1'] }));
  const n = await controllerOf({}, settings);
  n.ctl.isActive = () => false; // kein EMS-Gerät mehr, die Einstellungen sind noch «live»
  assert.equal(n.sent.length, 0);
  // Hält die App vor dem ersten Versuch nochmals an, bleibt das gemerkt
  n.ctl._saveRelease();
  assert.deepEqual(settings.get('ems.releasePending').first, ['consumer:d1']);
  n.ctl._releaseTimer.f();
  await flush();
  assert.equal(n.sent.length, 0);
  assert.equal(settings.get('ems.releasePending'), null);
  n.ctl.stop();
}));

test('Freigabe: scheitert vor dem ersten Versuch eine andere, bleibt von Hand Eingeschaltetes trotzdem an', () => withClock(async () => {
  const battery = { deviceId: 'bat', control: { enabled: true, live: true } };
  const settings = new Map([['ems.config', clone({ ...BASE, battery, consumers: [consumer()] })], ['ems.batterySent', 'hold']]);
  const h = await controllerOf({}, settings);
  const cfg = h.ctl.getConfig();
  h.ctl.stop();
  settings.set('ems.releasePending', clone({ items: { 'consumer:d1': cfg }, first: ['consumer:d1'] }));
  const n = await controllerOf({}, settings);
  n.ctl.isActive = () => false;
  n.fail = (kind) => kind === 'battery' || kind === 'command';
  n.ctl.putConfig({ battery: { control: { live: false } } });
  await flush();
  assert.ok(n.ctl._release.items.battery, 'die Freigabe der Batterie ist offen');
  assert.deepEqual(settings.get('ems.releasePending').first, ['consumer:d1']);
  n.fail = null;
  n.ctl._releaseTimer.f();
  await flush();
  assert.equal(n.sent.filter((s) => s[0] === 'consumer').length, 0);
  assert.equal(settings.get('ems.releasePending'), null);
  n.ctl.stop();
}));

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
