'use strict';

// 0.9.3: ausgefallene Geräte («nicht verfügbar»), gescheiterte Freigabe beim Ausschalten, Preise für morgen nach einer Störung.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const origLoad = Module._load;
Module._load = function patched(request, ...rest) {
  if (request === 'homey') return { Device: class {}, Driver: class {}, App: class {} };
  return origLoad.call(this, request, ...rest);
};
const InnostromDevice = require('../drivers/innostrom/device');
Module._load = origLoad;

const { EmsRunner } = require('../lib/ems/EmsRunner');
const { EmsController } = require('../lib/ems/EmsController');
const { Inputs } = require('../lib/ems/Inputs');
const { PvAccuracy } = require('../lib/ems/PvAccuracy');
const { PlanAccuracy } = require('../lib/ems/PlanAccuracy');
const { ShadowLog } = require('../lib/ems/ShadowLog');
const { PriceFeed } = require('../lib/ems/PriceFeed');
const { PvFeed } = require('../lib/ems/PvFeed');
const { normalizeConfig } = require('../lib/ems/Config');
const { PriceStore } = require('../lib/PriceStore');
const { fromLocal, SLOT_MS } = require('../lib/time');

const TZ = 'Europe/Zurich';
const at = (h, m = 0, s = 0) => fromLocal(2026, 12, 21, h, m, TZ).getTime() + s * 1000;
const mem = () => {
  const m = new Map();
  return { get: (k) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : null), set: (k, v) => m.set(k, JSON.parse(JSON.stringify(v))), m };
};
const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); };

// ---------------------------------------------------------------- Eingänge

const inputsOf = (devices) => {
  const inp = new Inputs({}, () => {});
  inp._api = async () => ({ devices: { getDevice: async ({ id }) => devices[id] } });
  return inp;
};
const CFG = normalizeConfig({
  devices: { meter: { id: 'm', capability: 'measure_power' }, house: { id: 'm', capability: 'measure_power' }, inverter: { id: 'i', capability: 'measure_power' } },
  battery: { deviceId: 'b' },
  charger: { id: 'c' },
});
const devs = (gone = []) => Object.fromEntries(Object.entries({
  m: { measure_power: { value: 300 } },
  i: { measure_power: { value: 2400 } },
  b: { measure_battery: { value: 60 }, measure_power: { value: 900 } },
  c: { [CFG.charger.powerCapability]: { value: 7000 }, [CFG.charger.stateCapability]: { value: 'plugged_in_charging' } },
}).map(([id, capabilitiesObj]) => [id, { available: !gone.includes(id), capabilitiesObj }]));

test('Eingänge: ein Gerät, das Homey als «nicht verfügbar» meldet, liefert keine alten Werte', async () => {
  const ok = await inputsOf(devs()).chargerInputs(CFG);
  assert.deepEqual([ok.pvW, ok.batterySoc, ok.chargerPowerW, ok.chargerRead, ok.chargerConnected], [2400, 60, 7000, true, true]);
  assert.deepEqual([ok.pvAway, ok.batteryAway, ok.chargerAway, ok.pvLastW, ok.chargerLastW], [false, false, false, null, null]);

  const gone = await inputsOf(devs(['i', 'b', 'c'])).chargerInputs(CFG);
  assert.deepEqual([gone.gridW, gone.pvW, gone.batterySoc, gone.batteryW, gone.chargerPowerW, gone.chargerRead], [300, null, null, null, null, false]);
  assert.deepEqual([gone.pvAway, gone.batteryAway, gone.chargerAway, gone.pvLastW, gone.chargerLastW], [true, true, true, 2400, 7000]);

  const bat = await inputsOf(devs(['b'])).battery(CFG.battery);
  assert.deepEqual([bat.soc, bat.powerW, bat.direction, bat.error], [null, null, null, 'Batterie nicht lesbar']);
  assert.equal((await inputsOf(devs()).battery(CFG.battery)).soc, 60);
});

// ---------------------------------------------------------------- Lauf

function setup(cfg = {}, values = {}, { nowKw = 1.5 } = {}) {
  const calls = [];
  const i = {
    gridW: 200, houseW: 700, pvW: 0, batterySoc: 60, batteryW: 0, batteryCapacityKwh: 13.8, chargerRead: true, chargerConnected: true, chargerState: 'x', chargerPowerW: 0, chargerPhases: 3, phaseA: null, ...values,
  };
  const config = normalizeConfig({
    enabled: true, silent: false, devices: { meter: { id: 'm' } }, battery: { deviceId: 'b' }, charger: { id: 'c', live: true, chargeNow: true, phases: 3 }, ...cfg,
  });
  const pv = new PvFeed(null, () => {});
  pv.nowKw = () => nowKw;
  const runner = new EmsRunner({
    getConfig: () => config,
    prices: new PriceFeed(() => null),
    pv,
    inputs: { battery: async () => ({ soc: i.batterySoc, capacityKwh: 13.8, error: null }), chargerInputs: async () => ({ ...i }), consumerStates: async () => new Map(), shedStates: async () => new Map() },
    actuators: { charger: async (id, c) => { calls.push(c.type === 'set' ? `${c.amps}A` : c.type); return { cmd: c.type }; }, battery: async () => [], shed: async () => ({}), consumer: async () => ({}) },
    shadowLog: new ShadowLog(mem()),
    store: mem(),
    tz: TZ,
  });
  const goAway = () => Object.assign(i, {
    chargerAway: true, chargerLastW: i.chargerPowerW, chargerRead: false, chargerConnected: false, chargerPowerW: null,
  });
  return {
    runner, calls, i, goAway, config,
  };
}

async function charging(x) {
  await x.runner.tickCharger(at(12));
  await x.runner.tickCharger(at(12, 0, 15));
  x.i.chargerPowerW = 7000;
  await x.runner.tickCharger(at(12, 0, 30));
  assert.ok(x.runner.chargerSt.currentAmps > 6, 'lädt');
  x.calls.length = 0;
}

test('Wallbox ausgefallen: 30 Minuten keine Befehle, danach der Notfallschutz; kommt sie zurück, geht es normal weiter', async () => {
  const x = setup();
  await charging(x);
  x.config.charger.chargeNow = false; // der Notfallschutz stoppt nur ohne ausdrückliches Sofortladen
  x.goAway();
  for (let m = 1; m <= 30; m += 1) await x.runner.tickCharger(at(12, m));
  assert.deepEqual(x.calls, []);
  assert.equal(x.runner.chargerCurrent.mine.reason, 'Wallbox nicht lesbar');
  for (let m = 31; m <= 40; m += 1) await x.runner.tickCharger(at(12, m));
  assert.deepEqual(x.calls, ['6A', 'stop']);

  const y = setup();
  await charging(y);
  y.goAway();
  for (let m = 1; m <= 20; m += 1) await y.runner.tickCharger(at(12, m));
  Object.assign(y.i, { chargerAway: false, chargerRead: true, chargerConnected: true, chargerPowerW: 7000 });
  await y.runner.tickCharger(at(12, 21));
  assert.equal(y.runner.chargerCurrent.mine.mode, 'instant_ev');
  assert.equal(y.runner._chargerAwaySince, null);
  assert.ok(!y.calls.includes('stop'));
});

test('Wallbox ausgefallen: kein neues Laden, auch nicht mit «Sofort laden»', async () => {
  const x = setup({ charger: { id: 'c', live: true, chargeNow: false, phases: 3 } });
  await x.runner.tickCharger(at(12));
  await x.runner.tickCharger(at(12, 1));
  x.goAway();
  x.config.charger.chargeNow = true;
  for (let m = 2; m <= 50; m += 1) await x.runner.tickCharger(at(12, m));
  assert.deepEqual(x.calls, []);
});

test('Wallbox und Netzzähler ausgefallen: der Notfallschutz greift wie bisher sofort', async () => {
  const x = setup();
  await charging(x);
  x.goAway(); x.i.gridW = null;
  for (let s = 0; s <= 120; s += 15) await x.runner.tickCharger(at(12, 1, s));
  assert.deepEqual(x.calls, ['6A']);
});

test('Wallbox ausgefallen: der Hausanschluss-Schutz stoppt bei Überlast trotzdem', async () => {
  const x = setup({ fuse: { enabled: true, live: true, amps: 25, reservePct: 100, holdS: 10, throttle: true, caps: ['p1', 'p2', 'p3'], shed: [{ kind: 'charger' }] } }, { phaseA: [12, 12, 12] });
  await charging(x);
  x.goAway();
  await x.runner.tickCharger(at(12, 1));
  assert.deepEqual(x.calls, [], 'ohne Überlast nichts');
  x.i.phaseA = [40, 12, 12];
  for (let s = 0; s <= 60; s += 5) await x.runner.tickCharger(at(12, 2, s));
  assert.ok(x.calls.includes('stop'), JSON.stringify(x.calls));
});

test('Batterie ausgefallen: der letzte Ladestand gilt 30 Minuten, die Leistung ist unbekannt', async () => {
  const x = setup();
  await x.runner.tickCharger(at(12));
  Object.assign(x.i, { batteryAway: true, batterySoc: null, batteryW: null });
  await x.runner.tickCharger(at(12, 20));
  assert.deepEqual([x.runner.chargerCurrent.batterySoc, x.runner.chargerCurrent.batteryW], [60, null]);
  await x.runner.tickCharger(at(12, 31));
  assert.equal(x.runner.chargerCurrent.batterySoc, null);
});

test('PV ausgefallen: am Tag unbekannt, nachts 0 W; ohne Prognose zählt der letzte Wert', async () => {
  const read = async (nowKw, last) => {
    const x = setup({}, { pvW: null, pvAway: true, pvLastW: last }, { nowKw });
    const d = await x.runner._readSnapshot(x.config, at(12));
    return [d.pvW, d.pvMissing];
  };
  assert.deepEqual(await read(1.5, 0), [null, true], 'Ausfall in der Nacht, hält am Tag an');
  assert.deepEqual(await read(0, 80), [0, false], 'am Abend mit 80 W abgeschaltet');
  assert.deepEqual(await read(null, 0), [0, false]);
  assert.deepEqual(await read(null, 2400), [null, true]);
});

test('PV ausgefallen: der Tag zählt nicht fürs Lernen, ein schlafender Wechselrichter in der Nacht schon', () => {
  const day = (missing) => {
    const acc = new PvAccuracy(mem(), TZ);
    const plan = new PlanAccuracy(mem(), TZ);
    for (let m = 0; m < 24 * 60; m += 5) {
      const t = at(0, m);
      const h = m / 60;
      const gone = missing(h);
      const pvW = gone ? null : (h > 8 && h < 16 ? 2000 : 0);
      acc.record({ nowMs: t, pvW, remainingKwh: Math.max(0, Math.min(16, (16 - h) * 2)), factor: 1, missing: gone });
      plan.record({ nowMs: t, houseW: 500, pvW, remainingKwh: 5, loadProfile: null, pvMissing: gone });
    }
    return { gap: Object.values(acc.days)[0].gap / 60000, counted: acc.view(at(26)).rows[0].counted, planGap: Object.values(plan.days)[0].gap / 60000 };
  };
  const out = day((h) => h >= 12 && h < 15);
  assert.equal(out.counted, false);
  assert.ok(Math.abs(out.gap - 180) <= 5 && Math.abs(out.planGap - 180) <= 5, JSON.stringify(out));
  // Fällt er bis Mitternacht aus, kommt kein weiterer Messwert: die Lücke zählt trotzdem
  assert.equal(day((h) => h >= 12 && h < 24).counted, false);
  assert.deepEqual(day(() => false), { gap: 0, counted: true, planGap: 0 });
});

// ---------------------------------------------------------------- Freigabe

function controller({ broken = true, stored = null, cfg = {} } = {}) {
  const st = mem();
  const sent = [];
  const timers = [];
  const notes = [];
  const errors = [];
  const config = normalizeConfig({
    enabled: true,
    silent: false,
    battery: { deviceId: 'b', control: { enabled: true, live: true } },
    charger: { id: 'c', live: true },
    sgready: { enabled: true, live: true, output: 'flows' },
    dhw: { enabled: true, live: true, output: 'trigger', setpoint: { programC: 52, delayC: 30, normalC: 48 } },
    consumers: [{ id: 'k', name: 'Boiler', mode: 'surplus', enabled: true, live: true }],
    ...cfg,
  });
  st.set('ems.config', config);
  if (stored) for (const [k, v] of Object.entries(stored)) st.set(k, v);
  const ctl = Object.create(EmsController.prototype);
  const state = { broken };
  const go = (name) => { sent.push(name); if (state.broken) throw new Error('Zeitüberschreitung'); return {}; };
  ctl.homey = {
    settings: st,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
    __: (k, v) => `${k}${v ? ` ${JSON.stringify(v)}` : ''}`,
    notifications: { createNotification: async (n) => { notes.push(n.excerpt); } },
  };
  ctl.app = { log() {}, error() {} };
  ctl.emsDevice = { fireError: (a, m) => errors.push([a, m]), publish: async () => {} };
  ctl._publish = () => {};
  ctl._reschedule = () => {};
  const mk = () => new EmsRunner({
    getConfig: () => ctl.getConfig(),
    prices: {},
    pv: {},
    inputs: {},
    actuators: {
      battery: async (id, c) => [go(c[0].id)],
      charger: async (id, c) => go(`charger.${c.type}`),
      consumer: async (id, on, o) => go(o.command || `consumer.${id}.${on ? 'on' : 'off'}`),
      trigger: async (id, t) => go(`dhw.${t.kind}`),
    },
    shadowLog: null,
    store: { get: (k) => st.get(`ems.${k}`), set: (k, v) => st.set(`ems.${k}`, v) },
  });
  ctl.runner = mk();
  const fire = async () => { const t = timers.filter((x) => x.fn).pop(); const { fn, ms } = t; t.fn = null; fn(); await settle(); return ms / 60000; };
  const open = () => timers.filter((x) => x.fn).length;
  return {
    ctl, st, sent, timers, notes, errors, state, fire, open, mk,
  };
}

const pending = (x) => Object.keys((x.st.get('ems.releasePending') || { items: {} }).items);

test('Freigabe scheitert beim Ausschalten: neue Versuche nach 1, 5 und 15 Minuten, dann eine Meldung', async () => {
  const x = controller({ stored: { 'ems.batterySent': 'hold' } });
  x.ctl.setEnabled(false);
  await settle();
  assert.deepEqual(x.sent, ['battery.normal']);
  assert.deepEqual(pending(x), ['battery']);
  assert.deepEqual([await x.fire(), await x.fire()], [1, 4]);
  assert.equal(x.notes.length, 0);
  assert.equal(await x.fire(), 10);
  assert.equal(x.sent.length, 4);
  assert.deepEqual(x.notes, ['ems.notify.releaseFailed {"names":"ems.notify.area.battery"}']);
  assert.equal(x.errors[0][0], 'battery');
  assert.equal(x.open(), 0, 'keine weiteren Versuche');
  assert.equal(x.st.get('ems.releasePending'), null);
  assert.equal(x.st.get('ems.batterySent'), 'hold', 'der Merker bleibt ehrlich');
});

test('Freigabe klappt beim zweiten Versuch: keine Meldung, nichts mehr offen', async () => {
  const x = controller({ stored: { 'ems.batterySent': 'hold' } });
  x.ctl.setEnabled(false);
  await settle();
  x.state.broken = false;
  await x.fire();
  assert.deepEqual(x.sent, ['battery.normal', 'battery.normal']);
  assert.equal(x.st.get('ems.batterySent'), 'normal');
  assert.deepEqual([x.open(), x.notes.length, pending(x).length], [0, 0, 0]);
});

test('Freigabe: das EMS wird wieder eingeschaltet, dann entfällt der offene Versuch', async () => {
  const x = controller({ stored: { 'ems.batterySent': 'hold' } });
  x.ctl.setEnabled(false);
  await settle();
  x.ctl.setEnabled(true);
  await x.fire();
  assert.deepEqual(x.sent, ['battery.normal'], 'kein zweites «Normal» in den laufenden Betrieb');
  assert.deepEqual([x.open(), pending(x).length], [0, 0]);
});

test('Freigabe: ein Neustart setzt die offenen Versuche fort', async () => {
  const a = controller({ stored: { 'ems.batterySent': 'hold' } });
  a.ctl.setEnabled(false);
  await settle();
  const b = controller({ broken: false, stored: Object.fromEntries(a.st.m) });
  assert.equal(b.ctl.getConfig().enabled, false);
  b.ctl._resumeRelease();
  assert.equal(await b.fire(), 1);
  assert.deepEqual(b.sent, ['battery.normal']);
  assert.equal(b.st.get('ems.batterySent'), 'normal');
  assert.equal(b.open(), 0);
  // ohne offene Freigabe passiert nach dem Start nichts
  const c = controller();
  c.ctl._resumeRelease();
  assert.equal(c.open(), 0);
});

test('Freigabe: Wallbox, Warmwasser, SG-Ready und Verbraucher werden ebenfalls wiederholt', async () => {
  const x = controller({
    stored: {
      'ems.chargerSent': { id: 'c', amps: 10, phases: 3 }, 'ems.dhwState': { state: 'dhw' }, 'ems.sgReadyState': { state: 'boost' }, 'ems.consumerStates': { k: { isOn: true, byApp: true } },
    },
  });
  x.ctl.setEnabled(false);
  await settle();
  const all = ['charger', 'consumer:k', 'dhw', 'sgready'];
  assert.deepEqual(pending(x).sort(), all);
  assert.equal(x.st.get('ems.sgReadyState').state, 'boost', 'der Zustand bleibt, solange die Ausgabe nicht geklappt hat');
  x.sent.length = 0; x.state.broken = false;
  await x.fire();
  assert.deepEqual(x.sent.sort(), ['charger.stop', 'consumer.k.off', 'dhw.normal', 'sgready.normal']);
  assert.deepEqual([x.open(), pending(x).length], [0, 0]);
});

test('Freigabe in den Testmodus: ein Testlauf dazwischen überschreibt die Merker, gesendet wird trotzdem', async () => {
  const x = controller({ stored: { 'ems.sgReadyState': { state: 'boost' } } });
  x.ctl.putConfig({ silent: true });
  await settle();
  x.ctl.runner.sgReadyState.state = 'off';
  x.ctl.runner._sgReadyFlowState = 'off';
  x.sent.length = 0; x.state.broken = false;
  await x.fire();
  assert.deepEqual(x.sent, ['sgready.normal']);
});

test('Freigabe: Meldung nennt den Namen des Verbrauchers, Texte in allen vier Sprachen', async () => {
  const x = controller({ stored: { 'ems.consumerStates': { k: { isOn: true, byApp: true } } } });
  x.ctl.setEnabled(false);
  await settle();
  for (let n = 0; n < 3; n += 1) await x.fire();
  assert.match(x.notes[0], /Boiler/);
  assert.equal(x.errors[0][0], 'consumer');
  for (const l of ['de', 'en', 'fr', 'it']) {
    const n = require(`../locales/${l}.json`).ems.notify; // eslint-disable-line global-require
    assert.match(n.releaseFailed, /__names__/);
    for (const k of ['battery', 'charger', 'dhw', 'sgready']) assert.ok(n.area[k], `${l} ${k}`);
  }
});

// ---------------------------------------------------------------- Preise für morgen

function priceDevice(now) {
  const RealDate = Date;
  const dev = Object.create(InnostromDevice.prototype);
  const fired = [];
  let fetches = 0;
  const slots = (d0, d1) => {
    const out = [];
    for (let t = fromLocal(2026, 12, d0, 0, 0, TZ).getTime(); t < fromLocal(2026, 12, d1, 0, 0, TZ).getTime(); t += SLOT_MS) out.push({ start: new RealDate(t), end: new RealDate(t + SLOT_MS), integrated: 0.2 });
    return out;
  };
  Object.assign(dev, {
    tz: TZ, priceStore: new PriceStore({ tz: TZ }), _status: {}, _retryTimer: null, _tomorrowAnnouncedFor: null, _dailyTimer: 'T', log() {}, error() {}, getAvailable: () => true, setAvailable: async () => {},
    _syncOptionalCapabilities: async () => {}, _updateCapabilities: async () => {}, _checkCheapestBlockStarts: async () => {}, _checkReports: async () => {}, _checkDigest: async () => {},
    _scheduleDailyFetch() {}, _scheduleRetry() { this._retryTimer = 'R'; },
    _toDisplay: (v) => v,
    _triggerTomorrowAvailable: { trigger: async () => { fired.push('tomorrow'); } },
    _fetchRange: async () => { fetches += 1; if (dev.next) dev.priceStore.upsert(dev.next); },
  });
  dev.priceStore.upsert(slots(21, 22));
  const withClock = async (fn) => {
    global.Date = class extends RealDate { constructor(...a) { if (a.length) super(...a); else super(now.t); } static now() { return now.t; } };
    try { await fn(); await settle(); } finally { global.Date = RealDate; }
  };
  return {
    dev, fired, slots, withClock, count: () => fetches,
  };
}

test('Preise für morgen fehlen am Abend: der Viertelstunden-Takt ruft weiter ab, bis sie da sind', async () => {
  const now = { t: at(18, 0, 2) };
  const x = priceDevice(now);
  x.dev._scheduleRetry = () => {};
  await x.withClock(() => x.dev._onTick());
  assert.equal(x.count(), 1);
  now.t = at(18, 15, 2);
  x.dev.next = x.slots(22, 23);
  await x.withClock(() => x.dev._onTick());
  assert.deepEqual([x.count(), x.fired.length], [2, 1]);
  now.t = at(18, 30, 2);
  await x.withClock(() => x.dev._onTick());
  assert.deepEqual([x.count(), x.fired.length], [2, 1], 'vollständig: kein Abruf, kein zweiter Auslöser');
});

test('Preise für morgen: kein zusätzlicher Abruf vor 17:05, nach 23:45, mit geplanter Wiederholung oder laufendem Abruf', async () => {
  const run = async (t, over = {}) => {
    const x = priceDevice({ t });
    Object.assign(x.dev, over);
    await x.withClock(() => x.dev._onTick());
    return x.count();
  };
  assert.equal(await run(at(17, 0, 2)), 0);
  assert.equal(await run(at(17, 15, 2)), 1);
  assert.equal(await run(at(23, 45, 2)), 0);
  assert.equal(await run(at(18, 0, 2), { _retryTimer: 'R' }), 0);
  assert.equal(await run(at(18, 0, 2), { _fetching: 1 }), 0);
  assert.equal(await run(at(18, 0, 2), { getAvailable: () => false }), 0);
});

test('App-Start am Abend: kommen die Preise für morgen beim ersten Abruf, feuert der Auslöser einmal', async () => {
  const x = priceDevice({ t: at(18, 0, 2) });
  x.dev.next = x.slots(22, 23);
  await x.withClock(() => x.dev._initialFetch());
  await x.withClock(() => x.dev._initialFetch());
  assert.equal(x.fired.length, 1);
});
