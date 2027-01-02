'use strict';

// Schalt-Sicherheit: ohne Netzmessung, gescheiterte Befehle, Wechsel Test/live, Neustart, Freigabe (Gegenprüfung 12.12.2026).

const test = require('node:test');
const assert = require('node:assert/strict');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { EmsController } = require('../lib/ems/EmsController');
const { ShadowLog } = require('../lib/ems/ShadowLog');
const { PriceFeed } = require('../lib/ems/PriceFeed');
const { PvFeed } = require('../lib/ems/PvFeed');
const { normalizeConfig } = require('../lib/ems/Config');
const { makeConsumerState } = require('../lib/ems/planner/consumer');
const { fromLocal } = require('../lib/time');

const day0 = fromLocal(2026, 12, 12, 0, 0).getTime();
const at = (h, m = 0) => day0 + (h * 60 + m) * 60000;

function memStore() {
  const m = new Map();
  return { get: (k) => m.get(k), set: (k, v) => m.set(k, JSON.parse(JSON.stringify(v))), m };
}

function makeRunner({
  config, inputs = {}, actuators = {}, store = null, events = [],
}) {
  let cfg = config;
  const runner = new EmsRunner({
    getConfig: () => normalizeConfig(cfg),
    prices: new PriceFeed(() => null),
    pv: new PvFeed(null, () => {}),
    inputs: {
      chargerInputs: async () => ({
        gridW: -2500, houseW: 300, pvW: 3000, batterySoc: 50, batteryW: 0, chargerRead: false, chargerConnected: false, chargerPowerW: 0,
      }),
      consumerStates: async (ids) => new Map(ids.map((id) => [id, {
        actualOn: false, powerW: 0, available: true, values: {}, raw: {},
      }])),
      ...inputs,
    },
    actuators,
    onConsumerEvent: (e) => events.push(e),
    shadowLog: new ShadowLog({ get() {}, set() {} }),
    store,
  });
  return { runner, events, setConfig: (c) => { cfg = c; } };
}

const base = (extra) => ({
  enabled: true, silent: false, devices: { meter: { id: 'm' } }, charger: { enabled: false }, ...extra,
});

// ---------------------------------------------------------------- ohne Netzmessung

const dishwasher = {
  id: 'gwa', name: 'Geschirrspüler', mode: 'program', live: true, program: { enabled: true, minSurplusW: 2000, startSustainS: 0, maxWaitH: 8 },
};
const blind = (batteryW) => async () => ({
  gridW: null, houseW: null, pvW: 0, batterySoc: 50, batteryW, chargerRead: false,
});

test('Netzzähler nicht lesbar: die Batterieladung startet kein Programm «bei PV-Überschuss»', async () => {
  const started = [];
  const { runner } = makeRunner({
    config: base({ consumers: [dishwasher] }),
    inputs: { chargerInputs: blind(5000) },
    actuators: { program: async (...a) => { started.push(a); return { live: true }; } },
  });
  runner.consumerStates.set('gwa', Object.assign(makeConsumerState(), { programArmed: true, armedAt: at(20) }));
  await runner.tickCharger(at(23));
  assert.equal(started.length, 0);
});

test('Netzzähler nicht lesbar: kein neuer Start, ein laufender Überschuss-Verbraucher geht nach der Karenz aus', async () => {
  const calls = [];
  let grid = -2000;
  const { runner } = makeRunner({
    config: base({
      battery: { deviceId: 'bat' },
      consumers: [{
        id: 'ebike', name: 'eBike', mode: 'surplus', live: true, batteryFirstSoc: 0, startSustainS: 0, stopGraceS: 120, minRunMin: 0, minSurplusW: 200, useForecastGate: false,
      }],
    }),
    inputs: {
      chargerInputs: async () => ({
        gridW: grid, houseW: 300, pvW: 3000, batterySoc: 50, batteryW: 5000, chargerRead: false,
      }),
      // Das Gerät meldet, was zuletzt geschaltet wurde
      consumerStates: async () => new Map([['ebike', {
        actualOn: calls.length ? calls[calls.length - 1] : false, powerW: 0, available: true, values: {},
      }]]),
    },
    actuators: { consumer: async (id, on) => { calls.push(on); return { live: true }; } },
  });
  grid = null;
  await runner.tickCharger(at(23));
  await runner.tickCharger(at(23, 1));
  assert.deepEqual(calls, [], 'ohne Messung kein Start');
  assert.match(runner.consumerCurrent[0].reason, /Netzzähler nicht lesbar/);
  grid = -2000;
  await runner.tickCharger(at(23, 2));
  await runner.tickCharger(at(23, 3));
  assert.deepEqual(calls, [true]);
  grid = null;
  await runner.tickCharger(at(23, 4));
  await runner.tickCharger(at(23, 7));
  assert.deepEqual(calls, [true, false], 'nach der Karenz aus');
});

// ---------------------------------------------------------------- gescheiterter Programmstart

test('Programmstart scheitert: Automatik bleibt, neuer Versuch erst nach 5 Minuten, nach drei Versuchen Schluss', async () => {
  let tries = 0;
  const { runner, events } = makeRunner({
    config: base({ consumers: [dishwasher] }),
    actuators: { program: async () => { tries += 1; throw new Error('Zeitüberschreitung'); } },
  });
  const st = Object.assign(makeConsumerState(), { programArmed: true, armedAt: at(20) });
  runner.consumerStates.set('gwa', st);
  await runner.tickCharger(at(20, 1));
  assert.equal(tries, 1);
  assert.equal(st.programArmed, true, 'Automatik bleibt an');
  assert.equal(st.programStartedAt, null, 'nichts als gestartet gemerkt');
  assert.equal(events.length, 0, 'kein Ereignis «eingeschaltet»');
  assert.match(runner.safetyStops.get('gwa'), /Programmstart fehlgeschlagen/);
  await runner.tickCharger(at(20, 2));
  assert.equal(tries, 1, 'Pause nach dem Fehlschlag');
  await runner.tickCharger(at(20, 7));
  await runner.tickCharger(at(20, 13));
  assert.equal(tries, 3);
  assert.equal(st.programArmed, false, 'nach drei Versuchen aus');
  await runner.tickCharger(at(20, 30));
  assert.equal(tries, 3);
});

test('Programmstart gelingt beim zweiten Versuch: Fehler ist weg, ein Ereignis', async () => {
  let tries = 0;
  const { runner, events } = makeRunner({
    config: base({ consumers: [dishwasher] }),
    actuators: {
      program: async () => {
        tries += 1;
        if (tries === 1) throw new Error('weg');
        return { live: true };
      },
    },
  });
  const st = Object.assign(makeConsumerState(), { programArmed: true, armedAt: at(20) });
  runner.consumerStates.set('gwa', st);
  await runner.tickCharger(at(20, 1));
  await runner.tickCharger(at(20, 7));
  assert.equal(st.programStartedAt, at(20, 7));
  assert.equal(st.programArmed, false);
  assert.equal(runner.safetyStops.size, 0);
  assert.equal(events.length, 1);
});

// ---------------------------------------------------------------- Testmodus -> live

const sgCfg = (live) => base({
  sgready: {
    enabled: true, live, output: 'relays', recommendRelay: { deviceId: 'r1', capability: 'onoff' }, minSolarW: 1000, startDelayMin: 0, basis: 'pv',
  },
});

test('SG-Ready: im Testmodus gestartet, dann live: das Relais wird wirklich geschaltet', async () => {
  const writes = [];
  const { runner, setConfig } = makeRunner({
    config: sgCfg(false),
    inputs: { readNumber: async () => 40, readValue: async () => null },
    actuators: { program: async (id, cap, v, o) => { writes.push({ v, live: o.live }); return { live: o.live }; } },
  });
  await runner.tickCharger(at(11));
  await runner.tickCharger(at(11, 1));
  assert.equal(runner.sgReadyCurrent.state, 'boost');
  setConfig(sgCfg(true));
  await runner.tickCharger(at(11, 2));
  assert.ok(writes.some((w) => w.live === true && w.v === true), 'echter Schaltbefehl');
});

// ---------------------------------------------------------------- Neustart

test('Neustart: der zuletzt gesendete Batterie-Halt wird beim Umschalten auf Test freigegeben', async () => {
  const sent = [];
  const store = memStore();
  store.set('batterySent', 'hold');
  const config = base({ battery: { deviceId: 'bat', capacityKwh: 13.8, control: { enabled: true, live: true } } });
  const { runner } = makeRunner({
    config, store, actuators: { battery: async (id, cmds, o) => { sent.push({ id: cmds[0].id, live: o.live }); return []; } },
  });
  const done = await runner.releaseAreas(normalizeConfig(config), ['battery'], at(18));
  assert.deepEqual(done, ['battery']);
  assert.deepEqual(sent, [{ id: 'battery.normal', live: true }]);
  assert.equal(store.get('batterySent'), 'normal');
});

test('Wallbox nach Neustart, Zähler weg: selbst gestartetes Laden wird gedrosselt und gestoppt', async () => {
  const cmds = [];
  const store = memStore();
  store.set('chargerSent', { amps: 16, phases: 3 });
  const { runner } = makeRunner({
    config: base({ charger: { enabled: true, id: 'wb', live: true } }),
    store,
    inputs: {
      chargerInputs: async () => ({
        gridW: null, pvW: null, houseW: null, batterySoc: null, batteryW: null, chargerRead: true, chargerConnected: true, chargerPowerW: 11000,
      }),
    },
    actuators: { charger: async (id, c) => { cmds.push(c); return { cmd: c.type, live: true }; } },
  });
  await runner.tickCharger(at(10));
  await runner.tickCharger(at(10, 2));
  await runner.tickCharger(at(10, 6));
  assert.deepEqual(cmds.map((c) => c.type), ['set', 'stop']);
  assert.equal(store.get('chargerSent'), null);
});

// ---------------------------------------------------------------- Freigabe der Verbraucher

test('Nicht mehr live: selbst eingeschaltete Verbraucher gehen aus, von Hand eingeschaltete und Programme bleiben', async () => {
  const calls = [];
  const consumers = [
    { id: 'a', name: 'Entfeuchter', mode: 'surplus', live: true },
    { id: 'b', name: 'Lampe', mode: 'surplus', live: true },
    { ...dishwasher },
  ];
  const config = base({ consumers });
  const { runner } = makeRunner({ config, actuators: { consumer: async (id, on) => { calls.push([id, on]); return { live: true }; } } });
  runner.consumerStates.set('a', Object.assign(makeConsumerState(), { isOn: true, byApp: true }));
  runner.consumerStates.set('b', Object.assign(makeConsumerState(), { isOn: true, byApp: false }));
  runner.consumerStates.set('gwa', Object.assign(makeConsumerState(), { isOn: true, byApp: true }));
  const done = await runner.releaseAreas(normalizeConfig(config), ['consumer:a', 'consumer:b', 'consumer:gwa'], at(12));
  assert.deepEqual(done, ['consumer:a']);
  assert.deepEqual(calls, [['a', false]]);
  assert.equal(runner.consumerStates.get('a').isOn, false);
});

test('Gerät löschen gibt alle Bereiche frei, die die App gerade steuert', () => {
  const released = [];
  const ctl = Object.create(EmsController.prototype);
  const device = {};
  ctl.emsDevice = device;
  ctl.getConfig = () => normalizeConfig(base({ consumers: [{ id: 'a', name: 'A', live: true }], sgready: { enabled: true, live: true } }));
  ctl.runner = { releaseAreas: async (old, areas) => { released.push(...areas); return areas; } };
  ctl.app = { log() {}, error() {} };
  ctl._reschedule = () => {};
  ctl._saveRelease = () => {};
  ctl.deleteDevice(device);
  assert.deepEqual(released.sort(), ['consumer:a', 'sgready']);
  assert.equal(ctl.emsDevice, null);
});

// ---------------------------------------------------------------- nie zwei Läufe gleichzeitig

test('Gleichzeitige Läufe der Wallbox und Verbraucher laufen nacheinander', async () => {
  let active = 0;
  let max = 0;
  const { runner } = makeRunner({
    config: base({ consumers: [] }),
    inputs: {
      chargerInputs: async () => {
        active += 1; max = Math.max(max, active);
        await new Promise((r) => { setTimeout(r, 5); });
        active -= 1;
        return {
          gridW: 0, pvW: 0, houseW: 0, batterySoc: null, batteryW: 0, chargerRead: false,
        };
      },
    },
  });
  await Promise.all([runner.tickCharger(at(10)), runner.tickCharger(at(10)), runner.tickCharger(at(10))]);
  assert.equal(max, 1);
});

// ---------------------------------------------------------------- Hausanschluss ohne Phasenströme

test('Hausanschluss-Schutz ohne Phasenströme: die blinde Zeit wird gezählt', async () => {
  const { runner } = makeRunner({ config: base({ fuse: { enabled: true, amps: 25 } }) });
  await runner.tickCharger(at(10));
  assert.equal(runner.fuseCurrent.blindMin, 0);
  await runner.tickCharger(at(10, 6));
  assert.equal(runner.fuseCurrent.blindMin, 6);
  assert.match(runner.fuseCurrent.error, /Phasenströme/);
});

// ---------------------------------------------------------------- Nachprüfung (Code-Review 12.12.2026)

test('Wallbox: eigenes Laden ist nach 10 Minuten ohne Leistung vorbei, ein späteres Laden von Hand bleibt nach Neustart unberührt', async () => {
  const cmds = [];
  const store = memStore();
  store.set('chargerSent', {
    id: 'wb', amps: 16, phases: 3, at: at(9),
  });
  let inp = {
    gridW: -500, pvW: 0, houseW: 300, batterySoc: null, batteryW: null, chargerRead: true, chargerConnected: true, chargerPowerW: 0,
  };
  const opts = () => ({
    config: base({ charger: { enabled: true, id: 'wb', live: true } }),
    store,
    inputs: { chargerInputs: async () => inp },
    actuators: { charger: async (id, c) => { cmds.push(c); return { cmd: c.type, live: true }; } },
  });
  const full = makeRunner(opts()).runner; // Auto voll, Wallbox hat selbst beendet
  await full.tickCharger(at(10));
  assert.ok(store.get('chargerSent'), 'ein einzelner Messwert genügt nicht');
  await full.tickCharger(at(10, 10));
  assert.equal(store.get('chargerSent'), null);

  // Am Morgen: Laden von Hand, dann Neustart und Netzzähler weg
  inp = { ...inp, gridW: null, chargerPowerW: 11000 };
  const { runner } = makeRunner(opts());
  await runner.tickCharger(at(11));
  await runner.tickCharger(at(11, 2));
  await runner.tickCharger(at(11, 6));
  assert.deepEqual(cmds, []);
});

test('Wallbox: kurz nach dem eigenen Befehl ohne Leistung (Auto wacht auf) bleibt das eigene Laden gemerkt', async () => {
  const store = memStore();
  store.set('chargerSent', {
    id: 'wb', amps: 16, phases: 3, at: at(9, 55),
  });
  const { runner } = makeRunner({
    config: base({ charger: { enabled: true, id: 'wb', live: true } }),
    store,
    inputs: {
      chargerInputs: async () => ({
        gridW: -500, pvW: 0, houseW: 300, batterySoc: null, batteryW: null, chargerRead: true, chargerConnected: true, chargerPowerW: 0,
      }),
    },
    actuators: { charger: async (id, c) => ({ cmd: c.type, live: true }) },
  });
  await runner.tickCharger(at(10));
  assert.equal(store.get('chargerSent').amps, 16);
});

test('Wallbox: der Merker einer anderen Wallbox löst keinen Notfallschutz aus', async () => {
  const cmds = [];
  const store = memStore();
  store.set('chargerSent', {
    id: 'alt', amps: 16, phases: 3, at: at(9),
  });
  const { runner } = makeRunner({
    config: base({ charger: { enabled: true, id: 'wb', live: true } }),
    store,
    inputs: {
      chargerInputs: async () => ({
        gridW: null, pvW: null, houseW: null, batterySoc: null, batteryW: null, chargerRead: true, chargerConnected: true, chargerPowerW: 11000,
      }),
    },
    actuators: { charger: async (id, c) => { cmds.push(c); return { cmd: c.type, live: true }; } },
  });
  await runner.tickCharger(at(10));
  await runner.tickCharger(at(10, 2));
  await runner.tickCharger(at(10, 6));
  assert.deepEqual(cmds, []);
});

test('Wallbox: eine kurze Ladepause lange nach dem eigenen Befehl behält das eigene Laden', async () => {
  const store = memStore();
  store.set('chargerSent', {
    id: 'wb', amps: 16, phases: 3, at: at(8),
  });
  let power = 0;
  const { runner } = makeRunner({
    config: base({ charger: { enabled: true, id: 'wb', live: false } }),
    store,
    inputs: {
      chargerInputs: async () => ({
        gridW: -500, pvW: 0, houseW: 300, batterySoc: null, batteryW: null, chargerRead: true, chargerConnected: true, chargerPowerW: power,
      }),
    },
  });
  await runner.tickCharger(at(10));
  power = 11000;
  await runner.tickCharger(at(10, 5));
  power = 0;
  await runner.tickCharger(at(10, 11));
  assert.ok(store.get('chargerSent'));
});

test('Batterie-Freigabe wartet auf einen laufenden Batterie-Lauf; ein Testmodus-Lauf dazwischen verdeckt nichts', async () => {
  const sent = [];
  const config = base({ battery: { deviceId: 'bat', capacityKwh: 13.8, control: { enabled: true, live: true } } });
  const { runner } = makeRunner({ config, actuators: { battery: async (id, cmds) => { sent.push(cmds[0].id); return []; } } });
  // laufender Batterie-Lauf, der erst noch «Halten» sendet
  const running = runner._serial('battery', async () => {
    await new Promise((r) => { setTimeout(r, 10); });
    runner._batterySent = 'hold';
    runner.batteryCtl.lastMode = 'normal'; // Stand eines Testmodus-Laufs
  });
  const done = await runner.releaseAreas(normalizeConfig(config), ['battery'], at(18));
  await running;
  assert.deepEqual(done, ['battery']);
  assert.deepEqual(sent, ['battery.normal']);
});

// ---------------------------------------------------------------- EMS aus: nichts mehr schalten (Review 15.12.2026, Paket P2)

test('EMS aus: Handbefehle (Jetzt rechnen, Programm starten, Automatik, SG-Ready/Warmwasser) schalten nichts und melden es', async () => {
  const ticks = [];
  const ctl = Object.create(EmsController.prototype);
  ctl.runner = { tickCharger: async () => ticks.push('charger'), tick: async () => ticks.push('tick'), forceProgramStart: async () => ticks.push('force'), setProgramArmed: () => ticks.push('arm'), requestManualStart: () => ticks.push('manual'), setPaused: () => ticks.push('pause') };
  ctl.getConfig = () => normalizeConfig(base({ enabled: false, consumers: [dishwasher], dhw: { enabled: true, live: true } }));
  ctl.emsDevice = {};
  ctl._publish = () => {};
  assert.equal(ctl.isActive(), false);
  for (const run of [
    () => ctl.runNow(),
    () => ctl.startProgramNow('gwa'),
    () => ctl.setProgramArmed('gwa', true),
    () => ctl.startModuleNow('dhw'),
    () => ctl.setModulePaused('dhw', true),
  ]) await assert.rejects(run, /ausgeschaltet/);
  assert.deepEqual(ticks, [], 'kein Lauf, kein Befehl');
  // eingeschaltet geht es wie bisher
  ctl.getConfig = () => normalizeConfig(base({ enabled: true, consumers: [dishwasher], dhw: { enabled: true, live: true } }));
  await ctl.setModulePaused('dhw', true);
  assert.deepEqual(ticks, ['pause', 'charger']);
});

test('Batterie freigeben: auch «Normal» mit gesperrter Entladung (Auto lud) wird freigegeben, auch nach einem Neustart', async () => {
  const sent = [];
  const mk = (store) => {
    const config = base({ battery: { deviceId: 'bat', control: { enabled: true, live: true, normalDischargeW: 7000 } } });
    return {
      config,
      ...makeRunner({ config, store, actuators: { battery: async (id, cmds, { live }) => { cmds.forEach((c) => sent.push([c.id, c.values.discharge, live])); return []; } } }),
    };
  };
  const store = memStore();
  const a = mk(store);
  // zuletzt gesendet: «Normal» mit gesperrter Entladung
  a.runner.batteryCtl.lastMode = 'normal'; a.runner.batteryCtl.pendingRestore = true; a.runner._noteBatterySent('normal', true);
  assert.equal(store.get('batterySent'), 'normal_locked');
  await a.runner.releaseBattery(normalizeConfig(a.config), at(3, 6));
  assert.deepEqual(sent, [['battery.normal', 7000, true]]);
  assert.equal(store.get('batterySent'), 'normal', 'danach gilt «Normal» ohne Sperre');
  sent.length = 0;
  assert.equal(await a.runner.releaseBattery(normalizeConfig(a.config), at(3, 7)), null, 'nichts mehr freizugeben');
  // nach einem Neustart: nur der Speicher weiss es
  const store2 = memStore();
  store2.set('batterySent', 'normal_locked');
  const b = mk(store2);
  assert.equal(b.runner.batteryCtl.pendingRestore, false);
  await b.runner.releaseBattery(normalizeConfig(b.config), at(3, 8));
  assert.deepEqual(sent, [['battery.normal', 7000, true]]);
  // ein ungesperrtes «Normal» bleibt wie bisher unberührt
  sent.length = 0;
  const store3 = memStore();
  store3.set('batterySent', 'normal');
  const c = mk(store3);
  assert.equal(await c.runner.releaseBattery(normalizeConfig(c.config), at(3, 9)), null);
  assert.deepEqual(sent, []);
});

test('Wallbox freigeben: lädt die App selbst, wird beim Ausschalten, Silent oder «Befehle senden» aus gestoppt; Laden von Hand bleibt', async () => {
  const cmds = [];
  const config = base({ charger: { enabled: true, id: 'wb', live: true } });
  const mk = (store) => makeRunner({ config, store, actuators: { charger: async (id, c) => { cmds.push([id, c.type]); return { cmd: c.type, live: true }; } } });
  // die App hat Strom gesetzt
  const store = memStore();
  store.set('chargerSent', { id: 'wb', amps: 10, phases: 3 });
  const a = mk(store);
  assert.deepEqual(await a.runner.releaseAreas(normalizeConfig(config), ['charger'], at(12)), ['charger']);
  assert.deepEqual(cmds, [['wb', 'stop']]);
  assert.equal(store.get('chargerSent'), null);
  // von Hand gestartet (die App hat nichts gesendet): nichts tun
  cmds.length = 0;
  const b = mk(memStore());
  assert.deepEqual(await b.runner.releaseAreas(normalizeConfig(config), ['charger'], at(12)), []);
  // eine andere Wallbox gehört der App nicht
  const store3 = memStore();
  store3.set('chargerSent', { id: 'other', amps: 10, phases: 3 });
  const c = mk(store3);
  assert.deepEqual(await c.runner.releaseAreas(normalizeConfig(config), ['charger'], at(12)), []);
  assert.deepEqual(cmds, []);
  // der Controller zählt die Wallbox zu den gesteuerten Bereichen
  const ctl = Object.create(EmsController.prototype);
  const live = normalizeConfig(base({ charger: { enabled: true, id: 'wb', live: true } }));
  assert.equal(ctl._liveAreas(live).charger, true);
  assert.equal(ctl._liveAreas({ ...live, silent: true }).charger, false);
  assert.equal(ctl._liveAreas({ ...live, enabled: false }).charger, false);
  assert.equal(ctl._liveAreas({ ...live, charger: { ...live.charger, live: false } }).charger, false);
});

test('Fehlgeschlagenes «aus»: das Gerät gilt nicht als von Hand eingeschaltet, der Befehl wird wiederholt', async () => {
  const calls = [];
  let failOff = true;
  let grid = -2000;
  const { runner } = makeRunner({
    config: base({
      battery: { deviceId: 'bat' },
      consumers: [{
        id: 'ebike', name: 'eBike', mode: 'surplus', live: true, batteryFirstSoc: 0, startSustainS: 0, stopGraceS: 120, minRunMin: 0, minSurplusW: 200, useForecastGate: false,
      }],
    }),
    inputs: {
      chargerInputs: async () => ({
        gridW: grid, houseW: 300, pvW: 3000, batterySoc: 50, batteryW: 5000, chargerRead: false,
      }),
      consumerStates: async () => new Map([['ebike', {
        actualOn: calls.length ? calls[calls.length - 1] : false, powerW: 0, available: true, values: {},
      }]]),
    },
    actuators: {
      consumer: async (id, on) => {
        if (!on && failOff) { failOff = false; throw new Error('Rate-Limit'); }
        calls.push(on); return { live: true };
      },
    },
  });
  await runner.tickCharger(at(23));
  await runner.tickCharger(at(23, 1));
  await runner.tickCharger(at(23, 2));
  await runner.tickCharger(at(23, 3));
  assert.deepEqual(calls, [true]);
  grid = null;
  await runner.tickCharger(at(23, 4));
  await runner.tickCharger(at(23, 7)); // nach der Karenz: «aus» scheitert
  assert.deepEqual(calls, [true]);
  assert.equal(runner.consumerStates.get('ebike').isOn, true, 'weiter als eingeschaltet geführt');
  await runner.tickCharger(at(23, 8));
  assert.deepEqual(calls, [true, false], 'neuer Versuch klappt');
});

test('Hausanschluss-Abwurf der Wallbox: ist die Wallbox-Steuerung aus, stoppt der Abwurf die Wallbox selbst', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../lib/ems/EmsRunner.js'), 'utf8');
  assert.match(src, /const chargerByEms = cfg\.charger\.enabled !== false && cfg\.charger\.live === true/);
});

// ---------------------------------------------------------------- Silent schlägt live, in jedem Bereich (Testlücke aus dem Review, Paket P5)

function spyActuators(calls) {
  return new Proxy({}, {
    get: (t, name) => async (...args) => {
      const opts = args.find((a) => a && typeof a === 'object' && !Array.isArray(a) && 'live' in a) || {};
      calls.push([String(name), opts.live === true, typeof args[0] === 'string' ? args[0] : (opts.command || '')]);
      return { live: opts.live === true };
    },
  });
}

async function driveAreas(silent, area) {
  const calls = [];
  let grid = -2000;
  const sensor = { sensorId: 'ww', tempCapability: 'measure_temperature' };
  const { runner } = makeRunner({
    config: base({
      silent,
      battery: { deviceId: 'bat' },
      consumers: area === 'consumer' ? [{
        id: 'ebike', name: 'eBike', mode: 'surplus', live: true, batteryFirstSoc: 0, startSustainS: 0, stopGraceS: 120, minRunMin: 0, minSurplusW: 200, useForecastGate: false,
      }] : [],
      sgready: { enabled: area === 'sg', live: true, output: 'flows', ...sensor },
      dhw: {
        enabled: area === 'dhw', live: true, output: 'trigger', ...sensor, setpoint: { programC: 52, delayC: 30, normalC: 48 },
      },
    }),
    inputs: {
      chargerInputs: async () => ({
        gridW: grid, houseW: 300, pvW: 3000, batterySoc: 50, batteryW: 5000, chargerRead: false,
      }),
      readNumber: async () => 40,
      readValue: async () => null,
    },
    actuators: spyActuators(calls),
  });
  if (area === 'sg') runner.requestManualStart('sgready');
  if (area === 'dhw') runner.requestManualStart('dhw');
  for (let m = 0; m < 6; m += 1) await runner.tickCharger(at(23, m));
  grid = null;
  for (let m = 6; m < 12; m += 1) await runner.tickCharger(at(23, m));
  return calls;
}

for (const [area, label] of [['consumer', 'Verbraucher'], ['sg', 'SG-Ready'], ['dhw', 'Warmwasser']]) {
  test(`Silent schlägt live: ${label} sendet bei Silent nie einen echten Befehl`, async () => {
    const live = await driveAreas(false, area);
    assert.ok(live.some(([, l]) => l), `ohne Silent geht bei ${label} ein echter Befehl raus (sonst prüft der Test nichts)`);
    const silent = await driveAreas(true, area);
    assert.deepEqual(silent.filter(([, l]) => l), [], 'bei Silent geht nichts live raus');
  });
}

// ---------------------------------------------------------------- erster Lauf nach dem Start (Testlücke aus dem Review, Paket P5)

test('Wallbox: der erste Lauf nach dem Start oder Umschalten auf live beobachtet nur, erst der zweite sendet (auch bei «Sofort laden»)', async () => {
  const cmds = [];
  const { runner } = makeRunner({
    config: base({ charger: { enabled: true, id: 'wb', live: true, chargeNow: true } }),
    inputs: {
      chargerInputs: async () => ({
        gridW: 800, pvW: 0, houseW: 800, batterySoc: 60, batteryW: 0, chargerRead: true, chargerConnected: true, chargerPowerW: 0,
      }),
    },
    actuators: { charger: async (id, c) => { cmds.push(c.type); return { cmd: c.type, live: true }; } },
  });
  await runner.tickCharger(at(10));
  assert.deepEqual(cmds, [], 'erster Lauf: nur beobachten');
  await runner.tickCharger(at(10, 1));
  assert.ok(cmds.includes('start') || cmds.includes('set'), `zweiter Lauf sendet: ${JSON.stringify(cmds)}`);
});

test('Wallbox: im Trockenlauf wird auch bei «Sofort laden» nie ein Befehl gesendet', async () => {
  const cmds = [];
  const { runner } = makeRunner({
    config: base({ charger: { enabled: true, id: 'wb', live: false, chargeNow: true } }),
    inputs: {
      chargerInputs: async () => ({
        gridW: 800, pvW: 0, houseW: 800, batterySoc: 60, batteryW: 0, chargerRead: true, chargerConnected: true, chargerPowerW: 0,
      }),
    },
    actuators: { charger: async (id, c) => { cmds.push(c.type); return { cmd: c.type, live: true }; } },
  });
  for (let m = 0; m < 5; m += 1) await runner.tickCharger(at(10, m));
  assert.deepEqual(cmds, []);
});
