'use strict';

// Preise, Auslöser und Kostenrechnung in Ausnahmefällen (Gegenprüfung 12.12.2026).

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

const { PriceStore } = require('../lib/PriceStore');
const { CostTracker } = require('../lib/CostTracker');
const { localTimeOn } = require('../lib/ems/planner/program');
const { fromLocal, localParts, SLOT_MS } = require('../lib/time');

const tz = 'Europe/Zurich';
const at = (d, h, m = 0) => fromLocal(2026, 12, d, h, m, tz);
const fill = (store, fromD, toD, price) => {
  const slots = [];
  for (let t = at(fromD, 0).getTime(); t < at(toD, 0).getTime(); t += SLOT_MS) {
    slots.push({ start: new Date(t), end: new Date(t + SLOT_MS), integrated: price((t - at(fromD, 0).getTime()) / 3600000) });
  }
  store.upsert(slots);
};

function makeDevice() {
  const dev = Object.create(InnostromDevice.prototype);
  const fired = { changed: [], block: [] };
  Object.assign(dev, {
    tz,
    priceStore: new PriceStore({ tz }),
    _vatPercent: 0,
    _fallbackPrice: null,
    _levelThresholds: {
      veryCheap: 0.75, cheap: 0.9, expensive: 1.1, veryExpensive: 1.25,
    },
    _previousDisplayPrice: null,
    _noTomorrowAlarmDate: null,
    hasCapability: () => false,
    getCapabilityValue: () => null,
    _updateCostCapabilities: async () => {},
    _updateBatteryCapabilities: async () => {},
    _triggerPriceChanged: { trigger: async (d, tokens) => { fired.changed.push(tokens); } },
    _triggerPriceBelow: { trigger: async () => {} },
    _triggerPriceAbove: { trigger: async () => {} },
    _triggerNoPricesForTomorrow: { trigger: async () => {} },
    error: () => {},
    log: () => {},
  });
  return { dev, fired };
}

test('Ohne Preis: kein «Preis geändert» mit 0, der letzte Preis bleibt als Vergleich', async () => {
  const { dev, fired } = makeDevice();
  fill(dev.priceStore, 12, 13, () => 0.2);
  await dev._updateCapabilities(at(12, 10));
  await dev._updateCapabilities(at(14, 10)); // Ausfall: kein Preis
  assert.equal(fired.changed.length, 1);
  assert.equal(dev._previousDisplayPrice, 20);
});

test('Günstigster Block: Auslöser erst, wenn alle Preise des Zeitfensters bekannt sind', async () => {
  const { dev, fired } = makeDevice();
  dev._triggerCheapestBlockStarts = {
    getArgumentValues: async () => [{ hours: 2, from: '22:00', to: '06:00' }],
    trigger: async (d, tokens) => { fired.block.push(tokens); },
  };
  fill(dev.priceStore, 12, 13, (h) => (h >= 22 ? 0.12 : 0.3));
  await dev._checkCheapestBlockStarts(at(12, 22));
  assert.equal(fired.block.length, 0, 'morgen fehlt');
  fill(dev.priceStore, 13, 14, () => 0.3);
  await dev._checkCheapestBlockStarts(at(12, 22));
  assert.equal(fired.block.length, 1);
});

test('Tagesabruf: fehlt auch heute etwas, wird ab heute geholt; der nächste Auftrag steht immer', async () => {
  const { dev } = makeDevice();
  const calls = [];
  let scheduled = 0;
  Object.assign(dev, {
    _scheduleDailyFetch: () => { scheduled += 1; },
    _fetchRange: async (from, to) => { calls.push(Math.round((to - from) / 86400000)); },
    setAvailable: async () => {},
    _scheduleRetry: () => {},
    _updateCapabilities: async () => {},
    _tomorrowAnnouncedFor: null,
    _fireTomorrowAvailable: async () => {},
    _status: {},
  });
  await dev._runDailyFetch();
  assert.equal(calls[0], 2, 'heute und morgen');
  assert.ok(scheduled >= 1);
});

// ---------------------------------------------------------------- Referenztarif nachträglich

const costAt = (feedIn) => () => ({ dyn: 26, feedIn });

test('Referenztarif nachträglich eingetragen: gleiche Vergütung auf beiden Seiten', () => {
  const t = new CostTracker({ tz });
  t.feedInFromRef = true;
  t.report('export', 100, at(10, 10), costAt(0), []);
  t.report('export', 120, at(10, 11), costAt(0), []);
  const s = t.summary('2026-12-10', '2026-12-10', [{ from: '', price: 26, feedIn: 10 }]);
  assert.equal(s.netCostDyn, -200);
  assert.equal(s.netCostRef, -200);
  assert.equal(s.savings, 0);
  assert.equal(s.exportRevenueDyn, 200);
});

test('Vergütung aus der API: der gespeicherte Wert bleibt', () => {
  const t = new CostTracker({ tz });
  t.report('export', 100, at(10, 10), costAt(4), []);
  t.report('export', 120, at(10, 11), costAt(4), []);
  assert.equal(t.summary('2026-12-10', '2026-12-10', [{ from: '', price: 26, feedIn: 10 }]).exportRevenueDyn, 80);
});

test('Niedertarif nachträglich eingetragen: erfasste Tage werden neu aufgeteilt', () => {
  const t = new CostTracker({ tz });
  t.report('import', 0, at(10, 1), costAt(0), []);
  t.report('import', 10, at(10, 2), costAt(0), []);
  const ref = [{
    from: '', price: 26, ntPrice: 16, ntFrom: '21:00', ntTo: '07:00',
  }];
  t.resplitTariff(ref);
  assert.ok(Math.abs(t.summary('2026-12-10', '2026-12-10', ref).netCostRef - 160) < 1e-6);
  t.resplitTariff([{ from: '', price: 26 }]);
  assert.ok(Math.abs(t.summary('2026-12-10', '2026-12-10', [{ from: '', price: 26 }]).netCostRef - 260) < 1e-6);
});

test('MWST 0 <-> 8.1: die erfassten dynamischen Beträge werden umgerechnet', () => {
  const t = new CostTracker({ tz });
  t.report('import', 0, at(10, 1), costAt(0), []);
  t.report('import', 10, at(10, 2), costAt(0), []);
  t.rescaleDynamic(1.081);
  assert.ok(Math.abs(t.summary('2026-12-10', '2026-12-10', []).importCostDyn - 281.06) < 1e-6);
});

test('Uhrzeit am Tag der Zeitumstellung stimmt', () => {
  const ref = fromLocal(2027, 3, 28, 1, 0, tz).getTime(); // Nacht der Umstellung auf Sommerzeit
  const p = localParts(new Date(localTimeOn(ref, '10:00', tz)), tz);
  assert.equal(p.hour, 10);
});
