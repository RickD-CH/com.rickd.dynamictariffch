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
const { pack, unpack, summarize } = require('../lib/CostBackup');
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

// ---------------------------------------------------------------- Nachprüfung (Code-Review 12.12.2026)

test('Zugangsdaten abgelehnt: der Tagesabruf wird gestoppt, ein erfolgreicher Abruf plant ihn wieder', async () => {
  const { dev } = makeDevice();
  const cleared = [];
  Object.assign(dev, {
    homey: { clearTimeout: (t) => cleared.push(t) },
    _scheduleDailyFetch() { this._dailyTimer = 'T'; },
    _fetchRange: async () => { throw new Error('403'); },
    _handleFetchError: async () => 'auth',
    _status: {},
  });
  await dev._runDailyFetch();
  assert.equal(dev._dailyTimer, null);
  assert.deepEqual(cleared, ['T']);
  assert.equal(dev._status.nextPlanned, null);

  // Neue Zugangsdaten bzw. Reparatur: _initialFetch gelingt und plant den Tagesabruf wieder
  Object.assign(dev, { _fetchRange: async () => {}, setAvailable: async () => {}, _updateCapabilities: async () => {} });
  await dev._initialFetch();
  assert.equal(dev._dailyTimer, 'T');
});

test('MWST-Wechsel: die Tagespreise vergangener Tage bleiben erhalten und werden umgerechnet', () => {
  const { dev } = makeDevice();
  const t = new CostTracker({ tz });
  t.report('import', 0, at(9, 1), costAt(0), []);
  t.report('import', 10, at(9, 2), costAt(0), []);
  t.report('import', 20, at(10, 2), costAt(0), []);
  Object.assign(dev, {
    costTracker: t,
    homey: { settings: { get: () => null } },
    _markCostDirty: () => {},
    _refPeriods: () => [{ from: '', price: 26, feedIn: 9 }],
    _vatPercent: 8.1,
  });
  assert.ok(t.shadowDayKeys('2026-12-11').includes('2026-12-10'));
  dev._refreshDayPrices(1.081);
  assert.ok(t.shadowDayKeys('2026-12-11').includes('2026-12-10'), 'Tag bleibt im Batterie-Potenzial');
  const rows = t.dayPriceRows('2026-12-10');
  assert.equal(rows.length, 96);
  assert.equal(rows[8].price, 28.11);
  assert.equal(rows[8].feedIn, 9, 'Vergütung wie Referenztarif');
});

test('Tagespreise: was der Preisspeicher noch kennt, kommt frisch von dort', () => {
  const { dev } = makeDevice();
  const t = new CostTracker({ tz });
  t.report('import', 0, at(10, 1), costAt(0), []);
  t.report('import', 10, at(10, 2), costAt(0), []);
  fill(dev.priceStore, 10, 11, () => 0.2);
  Object.assign(dev, {
    costTracker: t,
    homey: { settings: { get: (k) => (k === 'feed_in_mode' ? 'api' : null) } },
    _markCostDirty: () => {},
    _refPeriods: () => [],
    _vatPercent: 0,
  });
  dev._refreshDayPrices(1.081);
  const rows = t.dayPriceRows('2026-12-10');
  assert.equal(rows[8].price, 20, 'aus dem Preisspeicher, nicht umgerechnet');
  assert.equal(rows[8].feedIn, 0, 'API ohne Einspeisepreis');
});

test('Hoch-/Niedertarif neu aufteilen: Viertelstunden ohne Preis zählen nicht mit', () => {
  const t = new CostTracker({ tz });
  // 01:00 ohne Preis (Niedertarif), 12:00 mit Preis (Hochtarif)
  const priceAt = (s) => ({ dyn: localParts(s, tz).hour === 1 ? null : 26, feedIn: 0 });
  t.report('import', 0, at(10, 1), priceAt, []);
  t.report('import', 10, at(10, 1, 15), priceAt, []);
  t.report('import', 10, at(10, 12), priceAt, []);
  t.report('import', 20, at(10, 12, 15), priceAt, []);
  const ref = [{
    from: '', price: 26, ntPrice: 16, ntFrom: '21:00', ntTo: '07:00',
  }];
  t.resplitTariff(ref);
  assert.ok(Math.abs(t.summary('2026-12-10', '2026-12-10', ref).netCostRef - 260) < 1e-6);
});

test('Backup-Vorschau rechnet die Vergütung wie der Reiter Kosten', () => {
  const t = new CostTracker({ tz });
  t.feedInFromRef = true;
  t.report('export', 100, at(10, 10), costAt(0), []);
  t.report('export', 120, at(10, 11), costAt(0), []);
  const ref_periods = [{ from: '', price: 26, feedIn: 10 }];
  const read = (settings) => summarize(unpack(pack({ cost: t.toJSON(), settings }))).preview.total.netCostDyn;
  assert.equal(read({ ref_periods }), t.summary('2026-12-10', '2026-12-10', ref_periods).netCostDyn);
  assert.equal(read({ ref_periods, feed_in_mode: 'api' }), 0);
});

test('«Preis für Flows»: Auslöser und Bedingung rechnen mit derselben Preisart (Befund 23.12.: Auslöser immer mit dem Gesamtpreis)', async () => {
  const total = [0.3, 0.18, 0.3, 0.3];
  const energy = [0.12, 0.12, 0.05, 0.12];
  for (const [field, expected] of [['integrated', [30, 18, 30]], ['electricity', [12, 5, 12]]]) {
    const { dev, fired } = makeDevice();
    const below = [];
    dev._triggerPriceBelow = { trigger: async (d, tokens, state) => { below.push([tokens.price, state.previousPrice, state.price]); } };
    fill(dev.priceStore, 12, 13, () => 0.3);
    dev.priceStore.upsert(total.map((t, i) => ({
      start: at(12, 10, i * 15), end: at(12, 10, i * 15 + 15), integrated: t, electricity: energy[i], dso: t - energy[i],
    })));
    dev.priceStore.field = field;
    for (let i = 0; i < 4; i++) {
      await dev._updateCapabilities(at(12, 10, i * 15)); // eslint-disable-line no-await-in-loop
    }
    assert.deepEqual(fired.changed.map((t) => t.price), expected, field);
    assert.deepEqual(below.map((b) => b[2]), expected, field);
  }
});

test('«Preis für Flows» umgestellt: kein «fällt unter» allein durch das Umstellen', async () => {
  const { dev } = makeDevice();
  const states = [];
  dev._triggerPriceBelow = { trigger: async (d, tokens, state) => { states.push(state); } };
  const now = Math.floor(Date.now() / SLOT_MS) * SLOT_MS;
  dev.priceStore.upsert([-1, 0, 1].map((i) => ({
    start: new Date(now + i * SLOT_MS), end: new Date(now + (i + 1) * SLOT_MS), integrated: 0.3, electricity: 0.1, dso: 0.2,
  })));
  dev._readVat = () => 0;
  dev.getStoreValue = () => null;
  dev.getData = () => ({ id: 'CH1' });
  await dev.onSettings({ newSettings: { token: 'x', price_field: 'integrated' }, changedKeys: [] });
  await dev.onSettings({ newSettings: { token: 'x', price_field: 'electricity' }, changedKeys: ['price_field'] });
  assert.deepEqual(states, [{ price: 30, previousPrice: null }, { price: 10, previousPrice: null }]);
  // Die Bedingung sieht denselben Preis wie der Auslöser
  assert.equal(dev.conditionPriceBelow({ price: 10.01 }), true);
  assert.equal(dev.conditionPriceBelow({ price: 10 }), false);
});
