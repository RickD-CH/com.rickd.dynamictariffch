'use strict';

// Funde aus der Prüfung der beiden Geräte und der Einstellungen vom 30.12.2026, behoben in 0.9.7

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

class FakeDevice {
  constructor(homey, caps = {}) { this.homey = homey; this._caps = { ...caps }; this.errors = []; }

  hasCapability(c) { return c in this._caps; }

  async addCapability(c) { this._caps[c] = null; }

  async removeCapability(c) { delete this._caps[c]; }

  getCapabilityValue(c) { return this._caps[c] === undefined ? null : this._caps[c]; }

  async setCapabilityValue(c, v) { this._caps[c] = v; }

  error(...a) { this.errors.push(a.join(' ')); }
}
const origLoad = Module._load;
Module._load = function patched(request, ...rest) {
  if (request === 'homey') return { Device: FakeDevice, Driver: class {}, App: class {} };
  return origLoad.call(this, request, ...rest);
};
const InnostromDevice = require('../drivers/innostrom/device');
const EmsDevice = require('../drivers/ems/device');
Module._load = origLoad;

const { PriceStore } = require('../lib/PriceStore');
const { CostTracker, MAX_CONSUMERS } = require('../lib/CostTracker');
const { optimalCost, bestDayCost, noBatteryCost, analyzeDay } = require('../lib/ShadowBattery');
const { buildDeviceState } = require('../lib/ems/DeviceState');
const { EmsController } = require('../lib/ems/EmsController');
const { PvFeed } = require('../lib/ems/PvFeed');
const { evaluateCharger, makeChargerState } = require('../lib/ems/planner/charger');
const { normalizeConfig } = require('../lib/ems/Config');
const { consumersWidget } = require('../lib/WidgetData');
const { translate } = require('../lib/ems/reasons');
const { fromLocal, SLOT_MS } = require('../lib/time');
const api = require('../api');

const tz = 'Europe/Zurich';
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const at = (d, h, m = 0) => fromLocal(2026, 12, d, h, m, tz);

// ---------------------------------------------------------------- Batterie-Effizienz

test('Batterie-Maximum: auch kleiner Hausverbrauch wird gedeckt (früher 0, darum immer 100 %)', () => {
  const r = Array(96).fill(0.125); // 500 W
  const p = Array.from({ length: 96 }, (_, i) => (i < 24 ? 12 : 36));
  const f = Array(96).fill(10);
  const day = { r, p, f, capacityKwh: 13.8, powerKw: 7, roundTrip: 0.9, minFrac: 0.05, maxFrac: 0.9, startFrac: 0.05 };
  const gain = noBatteryCost({ r, p, f }) - optimalCost({ ...day, allowGridCharge: true });
  // Von Hand: 18 h × 0.5 kWh = 9 kWh teuer gedeckt (324 Rp.), dafür 10 kWh günstig geladen (120 Rp.) = 204 Rp.
  assert.ok(gain > 196 && gain <= 204.01, String(gain));
  // Kleiner Solar-Überschuss (300 W) geht in die Batterie, ohne Netzladen
  const sun = r.map((v, i) => (i >= 40 && i < 60 ? -0.075 : v));
  const pv = noBatteryCost({ r: sun, p, f }) - optimalCost({ ...day, r: sun, allowGridCharge: false });
  assert.ok(pv > 30 && pv < 35, `1.5 kWh Überschuss: ${pv}`); // 1.5 × 0.9 × 36 − 1.5 × 10 = 33.6
});

test('Batterie-Maximum: der Ladestand um Mitternacht ist nicht auf 50 % festgelegt', () => {
  const r = Array(96).fill(0.25); // 1 kW
  const p = Array.from({ length: 96 }, (_, i) => (i < 24 ? 12 : 36));
  const f = Array(96).fill(10);
  const params = { capacityKwh: 13.8, powerKw: 7, roundTrip: 0.9, minFrac: 0.05, maxFrac: 0.9 };
  const o = { r, p, f, ...params, allowGridCharge: true };
  const half = optimalCost({ ...o, startFrac: 0.5 });
  const best = bestDayCost(o);
  assert.ok(half - best > 90, `leer beginnen und nachts füllen bringt mehr: ${half} gegen ${best}`);
  for (const s of [0.05, 0.2, 0.35, 0.5, 0.7, 0.9]) assert.ok(best <= optimalCost({ ...o, startFrac: s }) + 1.5, String(s));
  assert.equal(analyzeDay({ key: 'x', r, p, f, actual: 0 }, params).withGrid, best);
});

// ---------------------------------------------------------------- Strompreis-Gerät

function priceDevice(settings = {}, caps = {}) {
  const dev = new InnostromDevice({ __: (k) => k, settings: { get: () => null } }, caps);
  const store = {};
  Object.assign(dev, {
    tz,
    getData: () => ({ id: 'CH1' }),
    getSettings: () => settings,
    getSetting: (k) => settings[k],
    getStoreValue: (k) => store[k],
    setStoreValue: async (k, v) => { store[k] = v; },
    log: () => {},
    costTracker: new CostTracker({ tz }),
    _previousDisplayPrice: null,
    _noTomorrowAlarmDate: null,
  });
  for (const t of ['_triggerPriceChanged', '_triggerPriceBelow', '_triggerPriceAbove', '_triggerNoPricesForTomorrow']) {
    dev[t] = { calls: [], trigger: async (d, tokens) => { dev[t].calls.push(tokens); } };
  }
  dev._applySettings({ token: 'x', ...settings });
  dev._vatPercent = 0;
  dev.priceStore = new PriceStore({ field: dev._storeField, tz });
  return dev;
}
const fillDay = (store) => {
  const from = at(12, 0).getTime();
  store.upsert(Array.from({ length: 96 }, (_, i) => ({
    start: new Date(from + i * SLOT_MS), end: new Date(from + (i + 1) * SLOT_MS), electricity: 0.12, grid: 0.1 + i / 1000, dso: 0.17 + i / 1000, integrated: 0.29 + i / 1000,
  })));
};
const PRICE_CAPS = {
  measure_price_total: null, measure_price_energy: null, measure_price_grid: null, measure_price_next: null, measure_price_min_today: null, measure_price_max_today: null, measure_price_avg_today: null,
};

test('«Nur Netz (inkl. Abgaben)»: Flows rechnen mit dem angezeigten Netzpreis; Tagesstatistik bleibt der Gesamtpreis', async () => {
  for (const [field, flow] of [['grid', 17], ['electricity', 12], ['integrated', 29]]) {
    const dev = priceDevice({ price_field: field }, PRICE_CAPS);
    fillDay(dev.priceStore);
    await dev._updateCapabilities(at(12, 0));
    assert.equal(dev._triggerPriceChanged.calls[0].price, flow, field);
    assert.equal(dev.getCapabilityValue('measure_price_grid'), 17);
    assert.equal(dev.getCapabilityValue('measure_price_total'), 29);
    assert.equal(dev.getCapabilityValue('measure_price_min_today'), 29, field);
    assert.equal(dev.getCapabilityValue('measure_price_max_today'), 38.5, field);
  }
});

test('Einheitstarif: nur der Gesamtpreis, Energie- und Netzpreis bleiben ohne Preisdaten leer', async () => {
  const dev = priceDevice({ fallback_price: 0.25 }, PRICE_CAPS);
  await dev._updateCapabilities(at(12, 10));
  assert.equal(dev.getCapabilityValue('measure_price_total'), 25);
  assert.equal(dev.getCapabilityValue('measure_price_energy'), null);
  assert.equal(dev.getCapabilityValue('measure_price_grid'), null);
});

test('Einstellungen: widersprüchliche Schwellen und ein leerer Token werden abgelehnt, ohne etwas zu übernehmen', async () => {
  const dev = priceDevice();
  const before = dev._levelThresholds;
  const set = (s, keys) => dev.onSettings({ newSettings: { token: 'x', ...s }, changedKeys: keys });
  await assert.rejects(set({ level_very_cheap_percent: 95, level_cheap_percent: 80 }, ['level_very_cheap_percent']), /device\.errorLevelCheap/);
  await assert.rejects(set({ level_expensive_percent: 150, level_very_expensive_percent: 120 }, ['level_expensive_percent']), /device\.errorLevelExpensive/);
  await assert.rejects(set({ token: ' ', price_field: 'electricity' }, ['token', 'price_field']), /device\.errorTokenMissing/);
  assert.equal(dev._levelThresholds, before);
  assert.equal(dev._priceField, 'integrated');
  for (const l of ['de', 'en', 'fr', 'it']) {
    const d = JSON.parse(read(`locales/${l}.json`)).device;
    for (const k of ['errorLevelCheap', 'errorLevelExpensive', 'errorTokenMissing']) assert.ok(d[k], `${l} ${k}`);
    assert.match(d.errorConsumerLimit, new RegExp(`\\b${MAX_CONSUMERS}\\b`), l);
    // Rückmeldung der Store-Prüfung zu 0.9.6: Texte nannten 6 statt 12; dieselbe Zahl steht im Hinweis der Flow-Karte
    const { hint } = JSON.parse(read('.homeycompose/flow/actions/report_consumer.json'));
    assert.match(hint[l], new RegExp(`\\b${MAX_CONSUMERS} (consumers|Verbraucher|consommateurs|consumatori)`), l);
  }
});

test('Zählerbasis zurücksetzen oder Daten löschen: auf «auto» bleiben die Werte am Gerät, leer statt 0', async () => {
  const caps = { battery_efficiency: 80, grid_charge_value: 1, cost_today: 2, savings_today: 1, savings_month: 1, cost_ref_today: 3, avg_import_price_today: 20 };
  const dev = priceDevice({ show_feedin: false }, caps);
  dev.costTracker.reset();
  await dev._syncOptionalCapabilities();
  assert.deepEqual(Object.keys(dev._caps).sort(), Object.keys(caps).sort());
  dev._refPeriods = () => [];
  await dev._updateCostCapabilities(new Date());
  assert.equal(dev.getCapabilityValue('cost_today'), null);
  // Selbst auf «nie» gestellt: weg
  await dev._syncOptionalCapabilities({ show_battery: 'never', show_feedin: false }, { changed: true });
  assert.equal(dev.hasCapability('battery_efficiency'), false);
});

// ---------------------------------------------------------------- EMS-Gerät

const charger = (o = {}) => ({ mine: { mode: 'solar_ev', reason: '10A/3ph' }, live: true, gridW: -500, batteryW: 0, pvW: 5000, houseW: 500, releasedW: 500, ...o });

test('Solar-Überschuss: Strom aus der Batterie zählt nicht', () => {
  const s = (gridW, batteryW) => buildDeviceState({ enabled: true, charger: charger({ gridW, batteryW }) }).surplusW;
  assert.equal(s(-15, -2942), 0);
  assert.equal(s(-3000, -1000), 2000);
  assert.equal(s(-3000, 2000), 3000, 'die Batterie lädt: alles, was ins Netz geht, ist Überschuss');
  assert.equal(s(-3000, null), 3000);
});

test('Testmodus und wirkungslose Notstrom-Reserve stehen im Statustext', () => {
  assert.equal(buildDeviceState({ enabled: true, charger: charger({ live: false }) }).text, 'Testmodus · 10A/3ph');
  assert.equal(buildDeviceState({ enabled: true, charger: charger() }).text, '10A/3ph');
  assert.equal(buildDeviceState({ enabled: true, charger: charger({ live: false, mine: { mode: 'holding', reason: 'x' } }) }).text, 'x');
  assert.match(buildDeviceState({ enabled: true, charger: charger(), reserveIdle: true }).text, /Notstrom-Reserve ohne Wirkung/);
});

test('Ohne gesteuerte Wallbox zeigt das Gerät trotzdem die Messwerte', () => {
  const s = buildDeviceState({ enabled: true, charger: null, readings: { gridW: 300, pvW: 0, houseW: 300, batteryW: 0, releasedW: 0 } });
  assert.equal(s.mode, 'idle');
  assert.equal(s.houseW, 300);
  assert.equal(s.pending, undefined);
});

test('Netzbezugsgrenze erreicht: der Modus heisst nicht «Lädt mit voller Leistung»', () => {
  const r = evaluateCharger({
    charger: { enabled: true, connected: true, minAmps: 6, maxAmps: 16, phases: 3, powerW: 0 }, st: makeChargerState(), env: { chargeNow: true, gridImportLimitKw: 1, gridCommittedW: 5000 }, now: 1e12, shadow: true,
  });
  assert.equal(r.text, 'Netzbezugsgrenze erreicht');
  assert.equal(r.mode, 'holding');
});

const emsDev = (caps) => {
  const fired = [];
  const dev = new EmsDevice({ flow: { getDeviceTriggerCard: (id) => ({ trigger: async (d, t) => { fired.push([id, t]); } }) } }, caps);
  return { dev, fired };
};

test('EMS-Gerät: fehlt ein Messwert länger als 5 Minuten, wird er leer; ausgeschaltet sofort', async (t) => {
  // Eigene Uhr statt `t.mock.timers`: Node 18 (GitHub-Prüfung) kennt das noch nicht mit Date
  let clock = 1e12;
  t.mock.method(Date, 'now', () => clock);
  const { dev } = emsDev({ onoff: true, ems_mode: 'solar_ev', ems_grid_power: null, ems_price: null });
  const state = (o) => buildDeviceState({ enabled: true, charger: charger(o), priceRp: 28 });
  await dev.publish(state({ gridW: -4000 }));
  await dev.publish(state({ gridW: null }));
  clock += 4 * 60000;
  await dev.publish(state({ gridW: null }));
  assert.equal(dev.getCapabilityValue('ems_grid_power'), -4000, 'kurzer Aussetzer');
  clock += 2 * 60000;
  await dev.publish(state({ gridW: null }));
  assert.equal(dev.getCapabilityValue('ems_grid_power'), null);
  await dev.publish(state({ gridW: 100 }));
  assert.equal(dev.getCapabilityValue('ems_grid_power'), 100);
  await dev.publish(buildDeviceState({ enabled: false, charger: null, priceRp: 28 }));
  assert.equal(dev.getCapabilityValue('ems_grid_power'), null);
  assert.equal(dev.getCapabilityValue('ems_price'), null);
});

test('EMS-Gerät: vor dem ersten Lauf kein falscher Moduswechsel', async () => {
  const { dev, fired } = emsDev({ onoff: true, ems_mode: 'holding', ems_surplus: 700 });
  dev._lastMode = 'holding';
  await dev.publish(buildDeviceState({ enabled: true, charger: null }));
  assert.equal(dev.getCapabilityValue('ems_mode'), 'holding');
  assert.equal(dev.getCapabilityValue('ems_surplus'), 700);
  await dev.publish(buildDeviceState({ enabled: true, charger: charger({ mine: { mode: 'holding', reason: 'x' } }) }));
  assert.deepEqual(fired, []);
});

test('Controller: Preis auch ohne Batterie; ausgeschaltet vergisst er den alten Zustand', async () => {
  const now = Date.now();
  const states = [];
  const saved = { 'ems.config': { enabled: true } };
  const homey = {
    settings: { get: (k) => (saved[k] === undefined ? null : saved[k]), set: (k, v) => { saved[k] = v; } }, clock: { getTimezone: () => tz }, setTimeout: () => 1, clearTimeout: () => {},
  };
  const c = new EmsController({ homey, log: () => {}, error: () => {} });
  c.runner = { chargerCurrent: charger(), readings: {}, current: null, prices: { getSlots: () => [{ start: now - 60000, end: now + 60000, price: 29.2 }] } };
  c.emsDevice = { publish: async (s) => { states.push(s); } };
  c._fireEvents = () => {};
  c._publish();
  assert.equal(states[0].priceRp, 29.2);
  saved['ems.config'] = { enabled: false };
  c._publish();
  saved['ems.config'] = { enabled: true };
  c._publish();
  assert.equal(states[2].pending, true, 'nicht der Zustand von vor dem Ausschalten');
});

test('Solarprognose morgen: unbekannt ist nicht 0 kWh', () => {
  const now = at(12, 0, 10).getTime();
  const pv = new PvFeed(null, () => {});
  pv.isStale = () => false;
  pv.slots = [{ end: at(12, 12).getTime(), h: 0.25, kw: 2 }];
  assert.equal(pv.tomorrowKwh(now, tz), null);
  pv.slots.push({ end: at(13, 12).getTime(), h: 0.25, kw: 2 });
  assert.equal(pv.tomorrowKwh(now, tz), 0.5);
});

// ---------------------------------------------------------------- Einstellungen, Widget, Diagnose

test('Verbraucher-Name: ein Leerschlag am Ende trennt den Zähler nicht mehr ab', () => {
  const c = normalizeConfig({ consumers: [{ id: 'a', name: 'Entfeuchter ' }, { id: 'b', name: '  ' }], charger: { costName: 'x'.repeat(45) } });
  assert.deepEqual(c.consumers.map((x) => x.name), ['Entfeuchter', 'Verbraucher']);
  assert.equal(c.charger.costName.length, 45);
});

test('Widget: ausgeschaltetes SG-Ready und Warmwasser bleiben sichtbar, auch mit Ausgabe über Befehle oder Auslöser', () => {
  const show = (sgready, dhw) => consumersWidget({ shadow: { deviceExists: true, silent: true, config: { consumers: [], sgready, dhw } }, consumerCurrent: [], tz });
  const w = show({ enabled: false, output: 'flows' }, { enabled: false, output: 'trigger' });
  assert.equal(w.sgready.enabled, false);
  assert.equal(w.dhw.enabled, false);
  const none = show({ enabled: false, output: 'relays' }, { enabled: false, output: 'flows' });
  assert.equal(none.sgready, null);
  assert.equal(none.dhw, null);
});

test('Überwachung: so viele Verbraucher wie erfasst werden können', async () => {
  const set = {};
  const homey = { settings: { get: () => null, set: (k, v) => { set[k] = v; } } };
  const names = (n) => Array.from({ length: n }, (_, i) => `V${i}`);
  await api.putAppConfig({ homey, body: { monitorConsumers: names(MAX_CONSUMERS) } });
  assert.equal(set.monitor_consumers.length, MAX_CONSUMERS);
  await assert.rejects(api.putAppConfig({ homey, body: { monitorConsumers: names(MAX_CONSUMERS + 1) } }));
});

test('Texte: Stopp der Wallbox ist ein eigener Befehl, Wegweiser nennen die heutigen Reiter', () => {
  const ems = read('settings/ems.js');
  assert.doesNotMatch(ems, /(Stopp|stop|arrêt) = 0 W/);
  assert.doesNotMatch(ems + read('settings/meters.js') + read('settings/index.html'), /Setup → |Preis-App»|Price app"/);
  assert.match(translate('Wallbox noch nicht gewählt', 'en'), /charger not selected/);
});
