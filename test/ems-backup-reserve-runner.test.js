'use strict';

// Notstrom-Reserve im echten Ablauf (EmsRunner, alle 5 Minuten): Befunde aus der Prüfung vom 1.1.2027.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { ShadowLog } = require('../lib/ems/ShadowLog');
const { PriceFeed } = require('../lib/ems/PriceFeed');
const { PvFeed } = require('../lib/ems/PvFeed');
const { normalizeConfig } = require('../lib/ems/Config');
const { translate } = require('../lib/ems/reasons');
const { fromLocal } = require('../lib/time');

const Q = 15 * 60000;
const day0 = fromLocal(2026, 12, 21, 0, 0).getTime();
const at = (h, m = 0) => day0 + (h * 60 + m) * 60000 + 2000;
// Nacht 14 Rp., Tag 29 Rp., Abend 40 Rp.
const priceAt = (h) => (h >= 2 && h < 5 ? 0.14 : (h >= 17 && h < 21 ? 0.4 : 0.29));
const mem = () => {
  const m = new Map();
  return { get: (k) => m.get(k), set: (k, v) => m.set(k, v) };
};

/** Läuft alle 5 Minuten; die Batterie folgt dem Entscheid (Laden 5 kW, Entladen `loadKw`). `change` greift vor jedem Lauf ein. */
async function play({
  from, to, soc, reserve, battery = {}, loadKw = 2, prices = true, change = () => {},
}) {
  const state = { soc, reserve, known: true };
  const slots = Array.from({ length: 192 }, (_, n) => ({ start: new Date(day0 + n * Q), end: new Date(day0 + (n + 1) * Q), integrated: priceAt((n % 96) / 4) }));
  const runner = new EmsRunner({
    getConfig: () => normalizeConfig({
      enabled: true,
      silent: false,
      battery: {
        deviceId: 'b', reserveMode: 'auto', capacityKwh: 13.8, targetSoc: 90, floorSoc: 10, bufferMode: 'fixed', bufferPct: 9, bridgeLoadKw: 1.2, bridgeLoadMode: 'fixed', chargePowerKw: 5,
        ...battery,
        backupReserve: { active: state.reserve !== null, soc: state.reserve === null ? 20 : state.reserve },
      },
    }),
    prices: new PriceFeed(() => ({ priceStore: { range: (a, b) => (prices ? slots.filter((s) => s.start >= a && s.start < b) : []), value: (s) => s.integrated } })),
    pv: new PvFeed(null, () => {}),
    inputs: { battery: async () => ({ soc: state.known ? Math.round(state.soc) : null, capacityKwh: 13.8, error: null }) },
    shadowLog: new ShadowLog(mem()),
    store: mem(),
    tz: 'Europe/Zurich',
  });
  const log = [];
  for (let now = at(...from); now < at(...to); now += 5 * 60000) {
    change(now, state);
    const { mine } = await runner.tick(now); // eslint-disable-line no-await-in-loop
    log.push({
      now, soc: state.soc, mode: mine.mode, reason: mine.reason, target: mine.targetEff, chargeSlots: mine.chargeSlots,
    });
    const kw = mine.mode === 'charge' ? 5 : (mine.mode === 'normal' ? -loadKw : 0);
    state.soc = Math.max(0, state.soc + (kw / 12 / 13.8) * 100);
  }
  return { log, min: Math.min(...log.map((x) => x.soc), state.soc), modes: log.map((x) => x.mode).filter((m, i, a) => m !== a[i - 1]) };
}

test('Notstrom-Reserve: ohne lesbaren Ladestand wird nicht entladen, auch nicht nach 30 Minuten', async () => {
  const change = (now, s) => { s.known = now < at(18); };
  const on = await play({ from: [17, 30], to: [20], soc: 27, reserve: 20, change });
  assert.ok(on.min > 19, `tiefster Stand ${on.min.toFixed(1)} %`);
  assert.equal(on.log[on.log.length - 1].reason, 'Notstrom-Reserve: hält, bis der SoC wieder bekannt ist');
  for (const lang of ['en', 'fr', 'it']) assert.doesNotMatch(translate(on.log[on.log.length - 1].reason, lang), /hält|bekannt/);
  // mitten im Nachladen: danach halten, nicht entladen
  const refill = await play({
    from: [18], to: [19, 30], soc: 10, reserve: 20, change: (now, s) => { s.known = now < at(18, 10); },
  });
  assert.deepEqual(refill.modes, ['charge', 'hold']);
  // ohne Reserve wie bisher
  const off = await play({ from: [17, 30], to: [18, 30], soc: 40, reserve: null, change });
  assert.equal(off.log[off.log.length - 1].mode, 'normal');
});

test('Notstrom-Reserve: kommt der Ladestand wieder, läuft ein begonnenes Nachladen weiter, ein kleiner Verlust löst keines aus', async () => {
  const gap = (now, s) => { s.known = now < at(18, 10) || now >= at(18, 50); };
  const refill = await play({ from: [18], to: [19, 30], soc: 10, reserve: 20, change: gap });
  assert.deepEqual(refill.modes, ['charge', 'hold', 'charge', 'hold']);
  assert.ok(refill.log[refill.log.length - 1].soc >= 19.5);
  const held = await play({ from: [18], to: [19, 30], soc: 20, reserve: 20, change: (now, s) => { gap(now, s); if (now >= at(18, 50)) s.soc = 18; } });
  assert.deepEqual(held.modes, ['hold']);
});

test('Notstrom-Reserve: Nachladen endet an der Reserve, nicht am Ende der Viertelstunde', async () => {
  const lower = await play({
    from: [18], to: [19], soc: 12, reserve: 50, change: (now, s) => { if (now >= at(18, 20)) s.reserve = 20; },
  });
  assert.notEqual(lower.log.find((x) => x.now === at(18, 20)).mode, 'charge', 'Wert von 50 auf 20 % gesenkt');
  assert.ok(lower.log[lower.log.length - 1].soc < 25, 'nicht weiter geladen');
  const off = await play({
    from: [18], to: [19], soc: 12, reserve: 50, change: (now, s) => { if (now >= at(18, 20)) s.reserve = null; },
  });
  assert.notEqual(off.log.find((x) => x.now === at(18, 20)).mode, 'charge', 'ausgeschaltet');
  const fixed = await play({
    from: [18], to: [19], soc: 19, reserve: 20, battery: { reserveMode: 'fixed' },
  });
  assert.deepEqual(fixed.log.filter((x) => x.mode === 'charge').map((x) => x.target), [20], 'feste Stunden: ein Lauf bis 20 %, nicht weiter bis 90 %');
});

test('Notstrom-Reserve: ohne Preise löst kurzes Unterschreiten kein Nachladen aus', async () => {
  const r = await play({
    from: [18], to: [19], soc: 24, reserve: 20, prices: false, loadKw: 4,
  });
  assert.deepEqual(r.modes, ['normal', 'hold']);
});

test('Notstrom-Reserve: erhöht, während sie ein ist, lädt sofort bis zum neuen Wert', async () => {
  const r = await play({
    from: [18], to: [19], soc: 48, reserve: 20, loadKw: 0.3, change: (now, s) => { if (now >= at(18, 10)) s.reserve = 50; },
  });
  const first = r.log.find((x) => x.now === at(18, 10));
  assert.deepEqual([first.mode, first.target], ['charge', 50]);
  assert.ok(first.chargeSlots.length > 0, 'die Vorschau zeigt die geplanten Ladezeiten danach');
  assert.deepEqual(r.modes.slice(-2), ['charge', 'hold']);
});

test('Notstrom-Reserve: unter der eigenen Untergrenze sperrt sie den Puffer nicht', async () => {
  const mode = async (reserve) => (await play({ from: [18], to: [18, 5], soc: 12, reserve })).log[0].mode;
  assert.equal(await mode(5), await mode(null));
  assert.equal(await mode(5), 'normal');
});

test('Notstrom-Reserve: meldet ein, geändert und aus je einmal an das Batteriesystem, im Testmodus nichts', async () => {
  const store = mem();
  const sent = [];
  let fail = false;
  let active = true;
  const base = { deviceId: 'b', control: { enabled: true, live: true }, backupReserve: { active: false, soc: 20 } };
  let cfg;
  const set = (battery, over = {}) => { cfg = normalizeConfig({ enabled: true, silent: false, battery: { ...base, ...battery }, ...over }); };
  const make = () => new EmsRunner({
    getConfig: () => cfg,
    isActive: () => active,
    prices: new PriceFeed(() => ({ priceStore: { range: () => [], value: () => 0 } })),
    pv: new PvFeed(null, () => {}),
    inputs: { battery: async () => ({ soc: 60, capacityKwh: 13.8, error: null }) },
    actuators: {
      battery: async () => [],
      command: async (id, v) => { if (fail) throw new Error('weg'); sent.push([id, v.target_soc]); },
    },
    shadowLog: new ShadowLog(mem()),
    store,
    tz: 'Europe/Zurich',
  });
  let runner = make();
  let n = 0;
  const run = async () => { n += 1; await runner.tick(at(8, n * 5)); return sent.splice(0); };
  const on = (soc) => ({ backupReserve: { active: true, soc } });
  set({});
  assert.deepEqual(await run(), [], 'nie eingeschaltet: ein fest eingestellter Wert am Gerät bleibt');
  set(on(20), { silent: true });
  assert.deepEqual(await run(), [], 'Testmodus');
  set(on(20));
  assert.deepEqual(await run(), [['reserve.on', 20]]);
  assert.deepEqual(await run(), [], 'keine Wiederholung');
  runner = make();
  assert.deepEqual(await run(), [], 'auch nicht nach einem Neustart');
  set(on(30)); fail = true;
  assert.deepEqual(await run(), []);
  fail = false;
  assert.deepEqual(await run(), [['reserve.on', 30]], 'nach einem Fehler nochmals');
  set({});
  assert.deepEqual(await run(), [['reserve.off', undefined]]);
  // EMS aus: die gemeldete Reserve wird zurückgenommen
  set(on(20));
  await run();
  active = false;
  assert.deepEqual(await runner.releaseAreas(cfg, ['battery'], at(10)), ['battery']);
  assert.deepEqual(sent.filter((x) => x[0].startsWith('reserve')), [['reserve.off', undefined]]);
});
