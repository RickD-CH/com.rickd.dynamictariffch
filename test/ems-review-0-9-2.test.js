'use strict';

// Befunde aus dem Review vor 0.9.2.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { EmsController } = require('../lib/ems/EmsController');
const { PriceFeed } = require('../lib/ems/PriceFeed');
const { consumersWidget } = require('../lib/WidgetData');
const { normalizeConfig } = require('../lib/ems/Config');

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 17, 10, 0);
const store = {
  range: () => Array.from({ length: 96 }, (_, i) => ({ start: new Date(T0 + i * 15 * MIN), end: new Date(T0 + (i + 1) * 15 * MIN) })),
  value: () => 0.2,
};

test('Ohne Batterie werden die Preise trotzdem geladen (Ladeprotokoll, Programme, SG-Ready)', async () => {
  const prices = new PriceFeed(() => ({ priceStore: store }));
  const self = { getConfig: () => ({ battery: { deviceId: null } }), prices, _ensurePrices: EmsRunner.prototype._ensurePrices };
  await EmsRunner.prototype._tickBattery.call(self, T0);
  assert.equal(prices.getSlots(T0).length, 96);
});

test('Entladesperre: nicht lesbare Wallbox hebt sie nicht nach 2 Minuten auf, höchstens nach 30', () => {
  const self = {};
  const active = (powerW, t) => {
    self.chargerCurrent = { chargerPowerW: powerW };
    return EmsRunner.prototype._carActive.call(self, T0 + t * MIN);
  };
  assert.equal(active(7000, 0), true);
  assert.equal(active(null, 10), true, 'blind: Laden gilt weiter');
  assert.equal(active(0, 11), true, 'wieder lesbar: die 2 Minuten beginnen neu');
  assert.equal(active(0, 14), false);
  assert.equal(active(7000, 20), true);
  assert.equal(active(null, 51), false, 'länger als 30 Minuten blind');
  assert.equal(active(0, 52), false);
});

test('Ladestand-Mitrechnung: fester Rhythmus von 5 Minuten zählt voll; nicht lesbare Wallbox behält die Schätzung', () => {
  const self = { _carCharged: null, _save() {} };
  const cfg = { car: { capacityKwh: 60 } };
  const now = (t, i = {}) => EmsRunner.prototype._carSocNow.call(self, cfg, {
    carSoc: 50, chargerRead: true, chargerConnected: true, chargerPowerW: 11000, ...i,
  }, T0 + t * MIN);
  let soc = 50;
  for (let t = 0; t <= 60; t += 5) soc = now(t);
  assert.equal(soc, 66.5);
  assert.equal(now(61, { chargerRead: false, chargerConnected: null, chargerPowerW: null }), 66.5);
});

test('«Heute» mit einer vergangenen Zeit wird abgelehnt und lässt den Eintrag für morgen stehen', () => {
  let writes = 0;
  const f = {
    getConfig: () => normalizeConfig({ car: { deviceId: 'car', capacityKwh: 52 } }),
    homey: { clock: { getTimezone: () => 'Europe/Zurich' } },
    putConfig: (c) => { writes += 1; return normalizeConfig(c); },
    _tickChargerSoon() {},
  };
  assert.throws(() => EmsController.prototype.setCarTarget.call(f, { day: 'today', time: '00:00', soc: 80 }), /schon vorbei/);
  assert.equal(writes, 0);
});

test('Auslöser «Ziel erreicht»: ein kurz nicht lesbarer Ladestand löst nicht nochmals aus; gemeldet wird der mitgerechnete Stand', () => {
  const fired = [];
  const f = { _carReached: false, emsDevice: { fireCarTargetReached: (s, t) => fired.push([s, t]) }, app: { error() {} }, _errorKeys: new Set(), _timelineEvents() {} };
  const car = (state) => ({ state, soc: 71, socEst: state === 'no_soc' ? null : 80.2, departure: { soc: 80 } });
  for (const state of ['short', 'reached', 'no_soc', 'reached']) {
    f.runner = { current: { errors: [] }, carCurrent: car(state) };
    EmsController.prototype._fireEvents.call(f, T0);
  }
  assert.deepEqual(fired, [[80.2, 80]]);
});

test('Widget: ein Ladevorgang vom Vortag steht mit Datum', () => {
  const run = (start) => consumersWidget({
    shadow: {
      deviceExists: true, config: normalizeConfig({ enabled: true, charger: { id: 'wb' } }), charger: { current: { chargerPowerW: 11000, mine: { mode: 'instant_ev', reason: '' } } },
      car: { connected: true, soc: 40 }, chargeLog: { current: { start, kwh: 5, solarPct: 0, chf: 1, noPrice: 0 }, month: null },
    },
    consumerCurrent: [], tz: 'Europe/Zurich', nowMs: T0,
  }).car.run.since;
  assert.equal(run(T0 - 60 * MIN), '10:00');
  assert.equal(run(T0 - 24 * 60 * MIN), '16.12. 11:00');
});
