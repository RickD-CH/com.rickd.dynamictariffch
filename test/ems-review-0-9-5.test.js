'use strict';

// Funde aus dem Review vom 25.12.2026 (Vorrang und Grenzen der Einstellungen), behoben in 0.9.5

const test = require('node:test');
const assert = require('node:assert/strict');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { EmsController } = require('../lib/ems/EmsController');
const { ShadowLog } = require('../lib/ems/ShadowLog');
const { PriceFeed } = require('../lib/ems/PriceFeed');
const { PvFeed } = require('../lib/ems/PvFeed');
const { normalizeConfig } = require('../lib/ems/Config');
const { evaluateCharger, makeChargerState } = require('../lib/ems/planner/charger');
const { solarAdjusted } = require('../lib/ems/planner/carSchedule');
const { decideBattery } = require('../lib/ems/planner/battery');
const { chargerCapAmps, stepChargerHold } = require('../lib/ems/planner/fuse');
const { decideDelay, normalizeDelay } = require('../lib/ems/planner/dhwDelay');
const { fromLocal } = require('../lib/time');

const Q = 900000;
const MIN = 60000;
const mem = () => {
  const m = new Map();
  return { get: (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), set: (k, v) => m.set(k, JSON.stringify(v)) };
};

/** Runner mit simuliertem Haus: `i` = Messwerte, `devs` = Geräte (Befehle wirken sofort), `calls` = alle Befehle. */
function house({
  cfg = {}, i = {}, devs = {}, numbers = {}, slots = [], pvLeft = null, store = mem(),
} = {}) {
  const w = {
    i: {
      gridW: 0, houseW: 500, pvW: 0, batterySoc: null, batteryW: null, batteryCapacityKwh: null, chargerRead: true, chargerConnected: true, chargerAllowed: true, chargerState: 'x', chargerPowerW: 0, chargerPhases: 3, carSoc: null, phaseA: null, ...i,
    },
    config: normalizeConfig({
      enabled: true, silent: false, devices: { meter: { id: 'm' } }, ...cfg,
    }),
    devs, numbers, slots, pvLeft, calls: [], now: 0, store,
  };
  const dev = (id) => ({
    values: {}, raw: {}, available: true, actualOn: false, powerW: 0, ...w.devs[id],
  });
  const note = (what, on, live) => {
    w.calls.push({ t: w.now, what, on, live });
    if (live && w.devs[what]) w.devs[what].actualOn = on;
    return { live };
  };
  const runner = new EmsRunner({
    getConfig: () => w.config,
    prices: new PriceFeed(() => null),
    pv: new PvFeed(null, () => {}),
    inputs: {
      battery: async () => ({ soc: w.i.batterySoc, capacityKwh: 10, error: null }),
      chargerInputs: async () => ({ ...w.i }),
      consumerStates: async (ids) => new Map(ids.map((id) => [id, dev(id)])),
      shedStates: async (ids) => new Map(ids.map((id) => [id, { available: true, on: dev(id).actualOn, off: !dev(id).actualOn, powerW: dev(id).powerW }])),
      readNumber: async (id) => (w.numbers[id] === undefined ? null : w.numbers[id]),
      readValue: async () => null,
    },
    actuators: {
      charger: async (id, c, o) => {
        w.calls.push({ t: w.now, what: 'wallbox', ...c, live: o.live });
        if (w.onCar) w.onCar(c);
        return { cmd: c.type };
      },
      consumer: async (id, on, o) => note(id, on, o.live),
      shed: async (id, o) => note(id, false, o.live),
      program: async (id, cap, v, o) => note(id, v, o.live),
      trigger: async (id, tr, o) => {
        w.calls.push({ t: w.now, what: id, trigger: tr, live: o.live });
        if (w.onTrigger) w.onTrigger(tr);
        return { live: o.live };
      },
    },
    shadowLog: new ShadowLog(mem()),
    chargerLog: new ShadowLog(mem(), 'Europe/Zurich', 'charger'),
    store,
  });
  runner.prices = {
    getSlots: () => w.slots, range: (a, b) => w.slots.filter((s) => s.end > a && s.start < b), isStale: () => false, refresh: async () => w.slots,
  };
  runner.pv.remainingTodayKwh = () => w.pvLeft;
  runner.pv.isStale = () => w.pvLeft === null;
  w.runner = runner;
  w.tick = async (t) => {
    w.now = t;
    await runner.tickCharger(t);
  };
  w.live = (what) => w.calls.filter((c) => c.live && c.what === what);
  return w;
}
const noon = fromLocal(2026, 12, 14, 12, 0).getTime();
const FUSE = {
  enabled: true, live: true, amps: 40, reservePct: 90, holdS: 10,
};
const daySlots = (d, price) => {
  const t0 = fromLocal(2027, 3, d, 0, 0).getTime();
  return Array.from({ length: 96 }, (_, k) => ({ start: t0 + k * Q, end: t0 + (k + 1) * Q, price: price(k / 4) }));
};
const march = (h, m = 0) => fromLocal(2027, 3, 10, h, m).getTime();

// ---------------------------------------------------------------- Hausanschluss-Schutz

test('Schutz: ein laufendes einphasiges Laden gilt nicht als dreiphasig, der Wechsel bekommt den Strom der freien Phasen', async () => {
  const w = house({
    cfg: { charger: { id: 'wb', live: true, maxAmps: 16, phaseSwitch: true, phaseCapability: 'p', onePhase: 1 }, fuse: FUSE },
    i: { pvW: 3000, chargerPowerW: 1380, chargerPhases: 1, phaseA: [7, 28, 2] },
  });
  for (let k = 0; k < 3; k++) await w.tick(noon + k * 15000);
  assert.equal(w.runner.chargerSt.currentPhases, 1);
  w.config.charger.chargeNow = true;
  await w.tick(noon + 45000);
  const set = w.live('wallbox').find((c) => c.type === 'set');
  assert.deepEqual([set.amps, set.phases], [8, 3], 'Phase 2 hat 8 A frei, obwohl Phase 1 mehr hergibt');
});

test('Schutz: der freie Strom zählt nur auf den Phasen, die das Laden braucht', () => {
  const p = { phasesA: [7, 34, 2], limit: 36, chargerW: 1380, maxAmps: 16, onePhase: 1, chargerPhases: 1 };
  assert.equal(chargerCapAmps({ ...p, targetPhases: 1 }), 16);
  assert.equal(chargerCapAmps({ ...p, targetPhases: 3 }), 2);
});

test('Schutz: er stoppt die Wallbox auch, wenn der Netz-Zähler ausfällt', async () => {
  const w = house({
    cfg: { charger: { id: 'wb', live: true, chargeNow: true, maxAmps: 16 }, fuse: { ...FUSE, meterId: 'phasen' } },
    i: { gridW: 9000, phaseA: [20, 15, 15] },
  });
  await w.tick(noon);
  await w.tick(noon + 15000);
  Object.assign(w.i, { chargerPowerW: 11040, phaseA: [50, 31, 31], gridW: null });
  for (let s = 20; s <= 60; s += 5) await w.tick(noon + s * 1000);
  const stop = w.live('wallbox').find((c) => c.type === 'stop' && c.t > noon + 15000);
  assert.ok(stop, w.runner.chargerCurrent.mine.reason);
});

test('Schutz: nach einem Stopp startet die Wallbox erst, wenn 5 Minuten lang 2 A mehr als nötig frei sind', async () => {
  const st = {};
  const p = (nowMs, cap, stopped = false) => stepChargerHold({ st, stopped, cap, minAmps: 6, maxAmps: 16, nowMs, holdMs: 5 * MIN });
  assert.equal(p(0, 4, true), true);
  assert.equal(p(MIN, 7), true, '7 A sind zu knapp');
  assert.equal(p(2 * MIN, 8), true);
  assert.equal(p(6 * MIN, 7), true, 'Unterbruch: die Zeit beginnt neu');
  assert.equal(p(7 * MIN, 8), true);
  assert.equal(p(12 * MIN, 8), false);
  // im Regelkreis: das Haus pendelt um die Grenze, vorher 30 Starts pro Stunde
  const w = house({ cfg: { charger: { id: 'wb', live: true, chargeNow: true, maxAmps: 16 }, fuse: FUSE }, i: { gridW: 9000 } });
  let amps = 0;
  let starts = 0;
  w.onCar = (c) => {
    if (c.type === 'stop') amps = 0;
    if (c.type === 'set') {
      if (!amps) starts++;
      amps = c.amps;
    }
  };
  for (let s = 0; s < 3600; s += 10) {
    const load = Math.floor(s / 60) % 2 ? 30.6 : 29.6;
    Object.assign(w.i, { chargerPowerW: amps * 690, phaseA: [load + amps, 10 + amps, 10 + amps] });
    await w.tick(noon + s * 1000);
  }
  assert.ok(starts <= 2, `${starts} Starts`);
});

test('Schutz nur simuliert: Wallbox und Verbraucher laufen, als gäbe es ihn nicht', async () => {
  const w = house({
    cfg: {
      charger: { id: 'wb', live: true, chargeNow: true, maxAmps: 16 },
      fuse: { ...FUSE, live: false, restoreMin: 1, shed: [{ kind: 'device', id: 'dry', name: 'Entfeuchter' }, { kind: 'charger' }] },
      battery: { deviceId: 'b' },
      consumers: [{ id: 'dry', name: 'Entfeuchter', live: true, mode: 'soc', socOn: 80, hysteresis: 20, minRunMin: 0, minOffMin: 0, useForecastGate: false }],
    },
    i: { gridW: 9000, batterySoc: 90, batteryW: 0, phaseA: [10, 10, 10] },
    devs: { dry: { actualOn: false, powerW: 800 } },
  });
  await w.tick(noon);
  await w.tick(noon + 15000);
  assert.equal(w.devs.dry.actualOn, true);
  const n = w.live('wallbox').length;
  Object.assign(w.i, { chargerPowerW: 11040, phaseA: [46, 30, 30] });
  for (let s = 20; s <= 60; s += 5) await w.tick(noon + s * 1000);
  assert.equal(w.runner.fuseCurrent.over, true);
  assert.equal(w.live('wallbox').length, n, 'kein echter Befehl an die Wallbox');
  assert.equal(w.runner.consumerCurrent[0].isOn, true, 'der Verbraucher gilt nicht als abgeschaltet');
  Object.assign(w.i, { phaseA: [10, 10, 10], batterySoc: 30 });
  for (let m = 2; m < 10; m++) await w.tick(noon + m * MIN);
  assert.equal(w.devs.dry.actualOn, false, 'und wird unter seiner Schwelle wieder ausgeschaltet');
});

test('Schutz: ein abgeschaltetes Gerät hält danach seine Mindest-Pause ein', async () => {
  const w = house({
    cfg: {
      battery: { deviceId: 'b' },
      fuse: { ...FUSE, restoreMin: 5, shed: [{ kind: 'device', id: 'boiler', name: 'Boiler' }] },
      consumers: [{ id: 'boiler', name: 'Boiler', live: true, mode: 'full', fullSoc: 98, minRunMin: 30, minOffMin: 60 }],
    },
    i: { batterySoc: 100, chargerConnected: false },
    devs: { boiler: { actualOn: false } },
  });
  for (let s = 0; s < 45 * 60; s += 10) {
    w.i.phaseA = [33.5 + (w.devs.boiler.actualOn ? 9 : 0), 5, 5];
    await w.tick(noon + s * 1000);
  }
  assert.equal(w.live('boiler').filter((c) => c.on).length, 1, 'in 45 Minuten nur ein Start');
});

test('Schutz: solange eine Phase überlastet ist, startet nichts Neues', async () => {
  const T = march(12);
  const w = house({
    cfg: {
      fuse: { ...FUSE, shed: [{ kind: 'charger' }] },
      dhw: { enabled: true, live: true, output: 'trigger', sensorId: 'ww', startDelayMin: 0, skipPv: false },
      sgready: { enabled: true, live: true, sensorId: 'ww', startDelayMin: 0, recommendRelay: { deviceId: 'rel', capability: 'onoff' } },
      consumers: [
        { id: 'dry', name: 'Entfeuchter', live: true, mode: 'surplus', humidity: { enabled: true, sensorId: 'hs', onAbove: 65, waitForCheap: false } },
        { id: 'gs', name: 'Geschirrspüler', live: true, mode: 'program', program: { startCapability: 'onoff', startValue: 'true' } },
      ],
    },
    slots: daySlots(10, (h) => (h >= 12 && h < 14 ? 5 : 30)),
    numbers: { ww: 40 },
    devs: { dry: {}, gs: {}, rel: {}, hs: { values: { measure_humidity: 80 } } },
    i: { gridW: 25000, pvW: 6000, phaseA: [44, 40, 40] },
  });
  await w.runner.forceProgramStart('gs');
  await w.tick(T);
  assert.match(w.runner.consumerCurrent.find((c) => c.id === 'gs').reason, /^Hausanschluss/, 'der Druck auf «Start» sagt warum');
  for (let s = 15; s <= 60; s += 15) await w.tick(T + s * 1000);
  assert.deepEqual(w.calls.filter((c) => c.live && (c.on || c.trigger)), []);
  w.i.phaseA = [10, 10, 10];
  for (let m = 2; m < 40; m++) await w.tick(T + m * MIN);
  assert.equal(w.live('dry').some((c) => c.on), true, 'danach startet der Notlauf');
  assert.equal(w.live('gs').some((c) => c.on), false, 'der verfallene Start von Hand kommt nicht verspätet');
});

test('Schutz: schaltet er das Relais der Wärmepumpe ab, zeigt SG-Ready keinen Lauf mehr', async () => {
  const w = house({
    cfg: {
      fuse: { ...FUSE, shed: [{ kind: 'device', id: 'rel', name: 'Relais' }] },
      sgready: { enabled: true, live: true, startDelayMin: 0, minRunMin: 90, sensorId: 'ww', recommendRelay: { deviceId: 'rel', capability: 'onoff' } },
    },
    i: { pvW: 5000, gridW: -3000, phaseA: [5, 5, 5], chargerConnected: false },
    numbers: { ww: 40 },
    devs: { rel: { actualOn: false } },
  });
  await w.tick(noon);
  assert.equal(w.devs.rel.actualOn, true);
  w.i.phaseA = [45, 5, 5];
  for (let s = 10; s <= 40; s += 10) await w.tick(noon + s * 1000);
  assert.equal(w.devs.rel.actualOn, false);
  assert.equal(w.runner.sgReadyState.state, 'off');
});

test('Netzgrenze: mit eingeschaltetem Hausanschluss-Schutz gilt die Sicherung, nicht die feste Grenze von 24 kW', async () => {
  const at = async (fuse) => {
    const w = house({ cfg: { charger: { id: 'wb', live: true, chargeNow: true, maxAmps: 32 }, fuse }, i: { gridW: 8000, houseW: 8000, phaseA: [12, 12, 12] } });
    await w.tick(noon);
    await w.tick(noon + 15000);
    return Math.max(...w.live('wallbox').filter((c) => c.type === 'set').map((c) => c.amps));
  };
  assert.equal(await at({ ...FUSE, amps: 63 }), 32, '63 A Sicherung: 32 A haben Platz');
  assert.equal(await at({ enabled: false }), 23, 'ohne Schutz bleibt die feste Grenze');
});

// ---------------------------------------------------------------- Wallbox und Aufteilung

const RAMP = { socLow: 50, socHigh: 80, pctLow: 0, pctHigh: 100, minSoc: 0 };
/** Regelkreis über 20 Minuten: die Batterie nimmt höchstens `batMax`, der Rest geht ins Netz. */
function loop({ soc, pv = 8000, batMax = 2000, gate = false, share = RAMP, charger = {}, hasBattery = true }) {
  const st = makeChargerState();
  let car = 0;
  let r = null;
  for (let k = 0; k < 80; k++) {
    const net = pv - 500 - car;
    const b = hasBattery ? Math.max(-7000, Math.min(batMax, net)) : 0;
    r = evaluateCharger({
      charger: { id: 'c', connected: true, maxAmps: 16, minAmps: 6, phases: 3, phaseSwitch: true, stepHoldMs: 30000, stepDownHoldMs: 30000, batFullOnPct: 97, batFullOffPct: 93, powerW: car, rawPowerW: car, ...charger },
      st,
      env: { gridW: -(net - b), pvW: pv, houseW: 500, battery: { soc, powerW: hasBattery ? b : null }, hasBattery, share, chargeNow: false, forecastGateBlocks: gate, gridImportLimitKw: 24 },
      now: noon + k * 15000,
      shadow: false,
    });
    car = (st.currentAmps || 0) * (st.currentPhases || 3) * 230;
  }
  const b = Math.max(-7000, Math.min(batMax, pv - 500 - car));
  return { car, batteryW: b, exportW: pv - 500 - car - b, text: r.text, rest: r.rest === true };
}

test('Sonnenrest: was die Batterie nicht aufnimmt und sonst ins Netz ginge, bekommt das Auto', () => {
  for (const [name, o] of [['unter der unteren Grenze', { soc: 40 }], ['mit Prognose-Sperre', { soc: 60, gate: true }]]) {
    const r = loop(o);
    assert.ok(r.car >= 2070, `${name}: ${r.car} W`);
    assert.equal(r.batteryW, 2000, `${name}: die Batterie lädt so schnell wie zuvor`);
    assert.equal(r.rest, true);
  }
  const none = loop({ soc: 40, batMax: 7500 });
  assert.equal(none.car, 0, 'nimmt die Batterie alles, wartet das Auto');
  const empty = loop({ soc: 40, pv: 2000 });
  assert.equal(empty.car, 0);
});

test('Sonnenrest: das Auto bekommt unter der Grenze nie mehr als darüber', () => {
  const car = [40, 49, 50, 52, 60, 65, 80].map((soc) => loop({ soc }).car);
  assert.ok(Math.max(...car.slice(0, 6)) <= car[6], car.join(' '));
});

test('Aufteilung: gleiche oder vertauschte Grenzen schalten den Vorrang der Batterie nicht aus', () => {
  const share = (s) => normalizeConfig({ share: { pctLow: 0, pctHigh: 100, ...s } }).share;
  assert.deepEqual([share({ socLow: 80, socHigh: 80 }).socLow, share({ socLow: 80, socHigh: 80 }).socHigh], [80, 81]);
  assert.deepEqual([share({ socLow: 90, socHigh: 70 }).socLow, share({ socLow: 90, socHigh: 70 }).socHigh], [90, 91]);
  assert.deepEqual([share({ socLow: 100, socHigh: 100 }).socLow, share({ socLow: 100, socHigh: 100 }).socHigh], [99, 100]);
  assert.deepEqual([share({ socLow: 0, socHigh: 0 }).socLow, share({ socLow: 0, socHigh: 0 }).socHigh], [0, 0], '0/0 heisst weiterhin: keine Aufteilung');
  assert.equal(loop({ soc: 15, batMax: 7500, share: share({ socLow: 80, socHigh: 80 }) }).car, 0);
});

test('Phasenumschaltung: mit höherem Mindeststrom bleibt zwischen ein- und dreiphasig keine Lücke', () => {
  for (const pv of [4500, 5900, 6500]) {
    const r = loop({ soc: null, pv, hasBattery: false, charger: { minAmps: 10 } });
    assert.ok(r.car >= 3450, `${pv} W Sonne: ${r.car} W`);
    assert.ok(r.car <= pv - 500, 'nicht mehr als die Sonne hergibt');
  }
});

test('Auto-Plan: eine halb sonnige Viertelstunde ist halb gratis, nicht ganz', () => {
  const slots = [{ start: 0, price: 30 }, { start: Q, price: 12 }];
  const r = solarAdjusted(slots, (t) => (t === 0 ? 6 : 0), 0.5, 1.4, 11);
  assert.equal(r[0].price, 30 * 0.5);
  assert.equal(r[1].price, 12, 'die günstige Netzstunde bleibt die bessere Wahl');
  assert.equal(solarAdjusted(slots, () => 20, 0.5, 1.4, 11)[0].price, 0);
});

test('Sofort laden bis x kWh: ein Neustart der App beginnt nicht von vorne zu zählen', async () => {
  const store = mem();
  const cfg = { charger: { id: 'wb', live: true, chargeNow: true, maxAmps: 16, chargeNowLimit: { kind: 'kwh', value: 20 } } };
  let kwh = 0;
  let off = false;
  let w = null;
  for (let s = 0; s < 4 * 3600 && !off; s += 30) {
    if (s === 0 || s === 5400) {
      w = house({ cfg, store });
      w.runner.onChargeNowOff = () => { off = true; };
    }
    w.i.chargerPowerW = 11040;
    await w.tick(noon + s * 1000);
    kwh += (11.04 * 30) / 3600;
  }
  assert.equal(off, true);
  assert.ok(kwh > 19 && kwh < 21, `${kwh.toFixed(1)} kWh`);
});

// ---------------------------------------------------------------- Hausbatterie

test('Batterie: an der unteren Grenze wird sie nie zum Entladen freigegeben, auch nicht ohne Preise', () => {
  const slots = Array.from({ length: 96 }, (_, k) => ({ start: noon + k * Q, end: noon + (k + 1) * Q, price: k < 12 ? 45 : 20 }));
  const at = (soc, reserveMode, s = slots) => decideBattery({
    cfg: { capacityKwh: 14, reserveMode, reserveHours: 6, floorSoc: 20, bufferPct: 3, solarLimitKwh: 16 }, soc, slots: s, solarKwh: 0, nowMs: noon,
  });
  for (const mode of ['fixed', 'auto']) {
    for (const soc of [20, 15, 8]) assert.notEqual(at(soc, mode).mode, 'normal', `${mode} ${soc} %`);
  }
  assert.equal(at(12, 'auto', []).mode, 'hold');
  assert.match(at(12, 'auto', []).reason, /unterer Ladestand 20 % erreicht/);
  assert.equal(at(80, 'auto').mode, 'normal', 'darüber wie bisher');
});

// ---------------------------------------------------------------- Geräte

const dryer = (o) => ({ id: 'dry', name: 'Entfeuchter', live: true, startSustainS: 0, ...o });
const device = async ({ con, i, pvLeft }) => {
  const w = house({ cfg: { battery: { deviceId: 'b', capacityKwh: 14 }, consumers: [dryer(con)] }, i: { batteryCapacityKwh: 14, chargerConnected: false, ...i }, devs: { dry: {} }, pvLeft });
  for (let k = 0; k < 5; k++) await w.tick(noon + k * 30000);
  return w.runner.consumerCurrent[0].isOn;
};

test('Geräte: bei eigener Grenze entscheidet der Schalter «Prognose-Sperre beachten»', async () => {
  const sun = { batterySoc: 60, batteryW: 3000, pvW: 3500 };
  const own = { mode: 'surplus', batteryFirstSoc: 50 };
  assert.equal(await device({ con: own, i: sun, pvLeft: 1.5 }), false);
  assert.equal(await device({ con: { ...own, useForecastGate: false }, i: sun, pvLeft: 1.5 }), true);
  assert.equal(await device({ con: own, i: { ...sun, batterySoc: 85 }, pvLeft: 1.5 }), false, 'auch über der Grenze des Autos');
  assert.equal(await device({ con: own, i: sun, pvLeft: 20 }), true, 'genug Sonne erwartet');
  // «Aufteilung wie bei der Wallbox» folgt der Regel des Autos
  assert.equal(await device({ con: { mode: 'surplus' }, i: { ...sun, batterySoc: 70 }, pvLeft: 1.5 }), false);
  assert.equal(await device({ con: { mode: 'surplus' }, i: { ...sun, batterySoc: 85 }, pvLeft: 1.5 }), true);
});

test('Feuchte: über der kritischen Schwelle beginnt nach der Mindest-Pause ein neuer Notlauf', async () => {
  const run = async (criticalAbove) => {
    const w = house({
      cfg: {
        consumers: [dryer({
          mode: 'surplus', minOffMin: 10, humidity: { enabled: true, sensorId: 'hs', onAbove: 65, offBelow: 61, runMin: 60, waitForCheap: false, criticalAbove },
        })],
      },
      i: { gridW: 500, chargerConnected: false },
      devs: { dry: {}, hs: { values: { measure_humidity: 80 } } },
    });
    for (let m = 0; m < 6 * 60; m++) await w.tick(noon + m * MIN);
    return w.live('dry').filter((c) => c.on).map((c) => (c.t - noon) / MIN);
  };
  const starts = await run(75);
  assert.ok(starts.length >= 4, `${starts.length} Notläufe in 6 h`);
  assert.ok(starts[1] >= 70, 'dazwischen liegt die Mindest-Pause');
  assert.equal((await run(90)).length, 1, 'unter der kritischen Schwelle bleibt es bei einem');
});

test('Geräte ohne Leistungsmessung und Schwellen nahe am Schutz-SoC takten nicht', async () => {
  const w = house({
    cfg: { consumers: [{ id: 'flow:x', name: 'Heizstab', live: true, controlKind: 'flow', mode: 'surplus', assumedW: 0, minSurplusW: 1000, startSustainS: 60, stopGraceS: 60, minRunMin: 5, minOffMin: 5 }] },
    i: { chargerConnected: false },
  });
  for (let s = 0; s < 4 * 3600; s += 30) {
    const on = w.runner.consumerCurrent && w.runner.consumerCurrent[0] && w.runner.consumerCurrent[0].isOn;
    w.i.gridW = -(1600 - (on ? 1500 : 0));
    await w.tick(noon + s * 1000);
  }
  assert.equal(w.live('flow:x').length, 1, 'bleibt an, solange noch etwas übrig ist');
  w.i.gridW = 300;
  for (let m = 0; m < 20; m++) await w.tick(noon + 4 * 3600000 + m * MIN);
  assert.equal(w.runner.consumerCurrent[0].isOn, false, 'mit Netzbezug geht es aus');

  const b = house({
    cfg: { battery: { deviceId: 'b' }, consumers: [dryer({ mode: 'soc', socOn: 50, hysteresis: 5, protectSoc: 60, minRunMin: 0, minOffMin: 0, useForecastGate: false })] },
    i: { batterySoc: 61, chargerConnected: false },
    devs: { dry: {} },
  });
  for (let m = 0; m < 60; m++) await b.tick(noon + m * MIN);
  assert.equal(b.live('dry').length, 0, 'knapp über dem Schutz-SoC startet es noch nicht');
  b.i.batterySoc = 65;
  await b.tick(noon + 61 * MIN);
  assert.equal(b.devs.dry.actualOn, true);
});

test('Auftrag planen: ein Gerät mit Programm-Automatik nimmt keinen Auftrag an', () => {
  const cfg = normalizeConfig({
    consumers: [{ id: 'gs', name: 'Geschirrspüler', mode: 'program', program: { startCapability: 'onoff', startValue: 'true' } }, { id: 'dry', name: 'Entfeuchter', mode: 'surplus' }],
  });
  const slots = daySlots(10, () => 20);
  const job = (id) => EmsController.prototype._resolveJob.call({ runner: null }, { id, kind: 'consumer', time: '18:00', amount: 1 }, cfg, march(8), 'Europe/Zurich', slots);
  assert.equal(job('gs').error, 'device');
  assert.notEqual(job('dry').error, 'device');
});

// ---------------------------------------------------------------- Wärmepumpe und Warmwasser

const SG = { enabled: true, live: true, sensorId: 'ww', startDelayMin: 0, recommendRelay: { deviceId: 'rel', capability: 'onoff' } };

test('SG-Ready: bleibt mit Einspeisung als Grundlage an, solange noch eingespeist wird', async () => {
  const w = house({
    cfg: { sgready: { ...SG, basis: 'export', minSolarW: 1500, targetTemp: 56 } }, i: { pvW: 4000, chargerConnected: false }, numbers: { ww: 30 }, devs: { rel: {} },
  });
  for (let m = 0; m < 6 * 60; m++) {
    w.i.gridW = -(3500 - (w.devs.rel.actualOn ? 2500 : 0));
    await w.tick(march(9) + m * MIN);
  }
  assert.equal(w.live('rel').filter((c) => c.on).length, 1);
  assert.equal(w.live('rel').filter((c) => c.on === false).length, 0);
});

test('SG-Ready: ohne lesbaren Batteriestand kein neuer Start, und der Grund sagt, woran es liegt', async () => {
  const run = async (soc, ww) => {
    const w = house({
      cfg: { battery: { deviceId: 'b' }, sgready: { ...SG, minSoc: 98 } }, i: { pvW: 7000, gridW: -6000, batterySoc: soc, chargerConnected: false }, numbers: { ww }, devs: { rel: {} },
    });
    await w.tick(noon);
    await w.tick(noon + MIN);
    return { on: w.devs.rel.actualOn === true, reason: w.runner.sgReadyCurrent.reason };
  };
  const blind = await run(null, 40);
  assert.equal(blind.on, false);
  assert.match(blind.reason, /genug Sonne, aber/);
  const warm = await run(100, 50);
  assert.match(warm.reason, /genug Sonne, aber/, 'nicht «zu wenig PV»');
  assert.equal((await run(100, 40)).on, true);
});

test('SG-Ready: «Zwangsladung erlauben» ausgeschaltet beendet auch eine laufende', async () => {
  const w = house({
    cfg: { sgready: { ...SG, output: 'flows', allowForced: true, forcedMinW: 4500, minRunMin: 90, targetTemp: 70 } }, i: { pvW: 7000, gridW: -5000, chargerConnected: false }, numbers: { ww: 40 },
  });
  for (let m = 0; m < 4; m++) await w.tick(noon + m * MIN);
  assert.equal(w.runner.sgReadyCurrent.state, 'forced');
  w.config.sgready.allowForced = false;
  await w.tick(noon + 5 * MIN);
  assert.equal(w.runner.sgReadyCurrent.state, 'boost');
});

const DHW = { enabled: true, live: true, output: 'trigger', sensorId: 'ww', startDelayMin: 0, skipPv: false };

test('Eine Simulation (SG-Ready oder Warmwasser) hält das andere, echte Programm nicht zurück', async () => {
  const run = async (sgLive, dhwLive) => {
    const w = house({
      cfg: { sgready: { ...SG, live: sgLive }, dhw: { ...DHW, live: dhwLive } },
      i: { gridW: 500, chargerConnected: false },
      numbers: { ww: 40 },
      devs: { rel: {} },
      slots: daySlots(10, (h) => (h >= 11.5 && h < 13.5 ? 10 : 30)),
      pvLeft: 5,
    });
    await w.tick(march(12));
    Object.assign(w.i, { pvW: 7000, gridW: -6000 });
    for (let m = 1; m <= 40; m++) await w.tick(march(12) + m * MIN);
    return w;
  };
  assert.equal((await run(true, false)).devs.rel.actualOn, true);
  assert.equal((await run(false, true)).calls.some((c) => c.trigger && c.live), true);
});

test('Warmwasser: das Verzögern gibt frei, wenn keine günstige Stunde mehr kommt, und hält das Programm in der günstigen nicht auf', async () => {
  const run = async (cheapFrom, sum) => {
    const w = house({
      cfg: {
        dhw: {
          ...DHW, skipPv: true, targetSource: 'device', targetId: 'wp', targetCapability: 'soll', targetHyst: 0, belowTemp: 45, cheapHours: 2, delay: { enabled: true },
        },
      },
      i: { chargerConnected: false },
      numbers: { ww: 45.5, wp: 48 },
      slots: daySlots(10, (h) => (h >= cheapFrom && h < cheapFrom + 2 ? 10 : 30)),
    });
    w.onTrigger = (t) => { if (Number.isFinite(t.setpoint)) w.numbers.wp = t.setpoint; };
    let heat = 0;
    let released = null;
    for (let m = 0; m < 13 * 60; m++) {
      const h = 5 + m / 60;
      w.pvLeft = h < 8 ? sum : Math.max(0, (sum * (17 - h)) / 9);
      w.numbers.ww -= 0.8 / 60;
      await w.tick(march(5) + m * MIN);
      if (w.runner.dhwCurrent.on) heat++;
      if (released === null && m > 5 && !w.runner.dhwCurrent.delay.active) released = h;
    }
    return { heat, released };
  };
  const cheap = await run(8.5, 12);
  assert.ok(cheap.heat >= 60, `Programm lief ${cheap.heat} min`);
  const past = await run(2, 3);
  assert.equal(past.released, 12.25, 'Freigabe zur Zeit für wenig Sonne, nicht erst um 16:00');
  // wartet auf eine günstige Stunde: ist die letzte vorbei, endet das Warten
  const waiting = { active: true, kind: 'price', since: march(8), day: '2027-03-10', releaseAt: march(16) };
  const at = (cheapAhead) => decideDelay({ cfg: normalizeDelay({ enabled: true }), st: waiting, nowMs: march(11), tempWW: 42, sollBase: 48, forecastKwh: 8, priceOn: true, cheapAhead }).action;
  assert.deepEqual([at(true), at(false)], ['none', 'release']);
});

test('Warmwasser: ein höherer Soll der Wärmepumpe wird weder gesenkt noch danach vergessen', async () => {
  for (const base of [50, 55]) {
    const w = house({
      cfg: { dhw: { ...DHW, targetSource: 'device', targetId: 'wp', targetCapability: 'soll' } },
      i: { chargerConnected: false },
      numbers: { ww: 40, wp: base },
      slots: daySlots(10, (h) => (h >= 12 && h < 14 ? 10 : 30)),
    });
    w.onTrigger = (t) => { w.numbers.wp = t.setpoint; };
    for (let m = 0; m < 180; m++) await w.tick(march(12) + m * MIN);
    const sent = w.calls.filter((c) => c.trigger).map((c) => c.trigger.setpoint);
    assert.ok(sent.length >= 2, 'Programm und danach normal');
    assert.ok(Math.min(...sent) >= base, `geschrieben ${sent.join(', ')} bei Soll ${base}`);
    assert.equal(w.numbers.wp, base, 'am Schluss gilt wieder der Wert von vorher');
  }
});

test('Warmwasser: einzelne günstige Viertelstunden scheitern nicht an der Einschaltverzögerung', async () => {
  const cheap = [9, 11, 13, 15];
  const w = house({
    cfg: { dhw: { ...DHW, startDelayMin: 15, minRunMin: 0, cheapHours: 1 } },
    i: { chargerConnected: false },
    numbers: { ww: 40 },
    slots: daySlots(10, (h) => (cheap.includes(h) ? 10 : 30)),
  });
  let on = 0;
  for (let m = 0; m < 9 * 60; m++) {
    await w.tick(march(8) + m * MIN);
    if (w.runner.dhwCurrent.on) on++;
  }
  assert.ok(on > 0, 'es lief nie');
});

// ---------------------------------------------------------------- Einstellungen

test('Einstellungen: ungültige Werte der Prognose-Sperre und zu grosse Hysterese werden korrigiert', () => {
  const g = (forecastGate) => normalizeConfig({ forecastGate }).forecastGate;
  const std = normalizeConfig({}).forecastGate;
  assert.deepEqual(g({ mode: 'quatsch', kwh: 'x' }), std);
  assert.deepEqual(g({ mode: 'manual', kwh: 7 }), { mode: 'manual', kwh: 7 });
  assert.equal(g({ mode: 'manual', kwh: -3 }).kwh, 0);
  const c = normalizeConfig({ consumers: [{ id: 'a', name: 'A', mode: 'soc', socOn: 40, hysteresis: 50 }] }).consumers[0];
  assert.ok(c.socOn - c.hysteresis >= 1, 'die Aus-Schwelle bleibt erreichbar');
});
