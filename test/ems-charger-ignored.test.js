'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateCharger, makeChargerState } = require('../lib/ems/planner/charger');
const { translate } = require('../lib/ems/reasons');

const wb = (w = 0, o = {}) => ({
  id: 'c1', connected: true, powerW: w, rawPowerW: w, maxAmps: 16, minAmps: 6, phases: 3,
  phaseSwitch: true, stepHoldMs: 30_000, stepDownHoldMs: 30_000, ...o,
});
const env = (o = {}) => ({
  gridW: 0, pvW: 0, houseW: 500, battery: { soc: 50, powerW: 0 }, hasBattery: true,
  share: { socLow: 70, socHigh: 80, pctLow: 20, pctHigh: 80 }, chargeNow: true, gridImportLimitKw: 0, ...o,
});
const T0 = 1_800_000_000_000;
const MIN = 60_000;

/** Läufe alle 30 s von `from` bis `to` Minuten; liefert die gesendeten Befehle mit Zeit und das letzte Ergebnis. */
function drive(st, from, to, power = 0, o = {}) {
  const sent = [];
  let last = null;
  for (let t = from * MIN; t <= to * MIN; t += 30_000) {
    last = evaluateCharger({
      charger: wb(power, o.charger), st, env: env(o.env), now: T0 + t, shadow: o.shadow === true,
    });
    if (last.commands.length) sent.push({ min: t / MIN, types: last.commands.map((c) => c.type) });
  }
  return { sent, last };
}

test('Sofortladen ohne Leistung: Befehl nach 90 s, 5 min und dann alle 30 min wiederholt, Warnung ab 5 min', () => {
  const st = makeChargerState();
  const early = drive(st, 0, 4.5);
  assert.deepEqual(early.sent.map((s) => s.min), [0, 1.5]);
  assert.equal(early.last.warning, undefined);
  const later = drive(st, 5, 70);
  assert.deepEqual(later.sent.map((s) => s.min), [5, 35, 65]);
  assert.ok(later.sent.every((s) => s.types.join() === 'start,set'));
  assert.equal(later.last.mode, 'instant_ev');
  assert.match(later.last.warning, /lädt nicht/);
  // lädt die Wallbox wieder, ist die Warnung weg
  assert.equal(drive(st, 71, 72, 11000).last.warning, undefined);
});

test('Sofortladen: lief das Laden und endet von selbst (Auto voll), gibt es keine Wiederholung und keine Warnung', () => {
  const st = makeChargerState();
  drive(st, 0, 0);
  drive(st, 0.5, 20, 11000);
  const after = drive(st, 20.5, 90);
  assert.deepEqual(after.sent, []);
  assert.equal(after.last.warning, undefined);
  // auch im nächsten verlangten Fenster ruhig, solange dasselbe Auto steckt ...
  drive(st, 91, 92, 0, { env: { chargeNow: false, gridW: 500 } });
  assert.equal(drive(st, 93, 110).last.warning, undefined);
  // ... nach dem Abstecken wird wieder überwacht
  drive(st, 111, 112, 0, { charger: { connected: false } });
  assert.match(drive(st, 113, 130).last.warning, /lädt nicht/);
});

test('Sofortladen: ein nur kurz angenommener Befehl zählt nicht als geladen', () => {
  const st = makeChargerState();
  drive(st, 0, 0);
  drive(st, 0.5, 1, 11000);
  assert.match(drive(st, 1.5, 10).last.warning, /lädt nicht/);
});

test('Sofortladen: volles Auto (ab 99 %) und Testmodus warnen nicht', () => {
  const full = drive(makeChargerState(), 0, 40, 0, { env: { carSoc: 99.5 } });
  assert.deepEqual(full.sent.map((s) => s.min), [0]);
  assert.equal(full.last.warning, undefined);
  assert.equal(drive(makeChargerState(), 0, 40, 0, { shadow: true }).last.warning, undefined);
});

test('Die Warnung wird übersetzt', () => {
  const st = makeChargerState();
  const { warning } = drive(st, 0, 10).last;
  for (const lang of ['en', 'fr', 'it']) assert.notEqual(translate(warning, lang), warning, lang);
});

test('Ignorierte Wallbox: Fehler-Auslöser je Vorfall einmal und Warnzeile im Widget «Verbraucher»', () => {
  const EmsController = require('../lib/ems/EmsController'); // eslint-disable-line global-require
  const { consumersWidget } = require('../lib/WidgetData'); // eslint-disable-line global-require
  const { normalizeConfig } = require('../lib/ems/Config'); // eslint-disable-line global-require
  const Ctrl = EmsController.EmsController || EmsController;
  const ctrl = new Ctrl({
    homey: {
      settings: { get: () => undefined, set: () => {} }, clock: { getTimezone: () => 'Europe/Zurich' }, drivers: { getDriver: () => ({ getDevices: () => [] }) }, setTimeout: () => 1, clearTimeout: () => {},
    },
    log() {},
    error() {},
  });
  const fired = [];
  ctrl.emsDevice = { publish: async () => {}, fireError: (a, m) => fired.push([a, m]), fireCarTargetReached: () => {} };
  const warning = 'Wallbox lädt nicht: Lademodus der Wallbox und das Auto prüfen';
  ctrl.runner = {
    current: { errors: [] }, chargerCurrent: { mine: { mode: 'instant_ev', reason: '16A/3ph' }, warning }, batteryControl: null, carCurrent: null,
  };
  ctrl._fireEvents(0);
  ctrl._fireEvents(60_000);
  assert.deepEqual(fired, [['charger', warning]]);

  const widget = consumersWidget({
    shadow: {
      deviceExists: true,
      config: normalizeConfig({ enabled: true, charger: { id: 'wb' } }),
      charger: { current: { warning, mine: { mode: 'instant_ev', reason: '' } } },
    },
    consumerCurrent: [],
    tz: 'Europe/Zurich',
    nowMs: T0,
  });
  assert.equal(widget.car.warning, warning);
});

test('Warnung «Wallbox lädt nicht» je Einstecken nur einmal, auch über mehrere Ladeblöcke', () => {
  const st = makeChargerState();
  assert.match(drive(st, 0, 10).last.warning, /lädt nicht/);
  drive(st, 10.5, 20, 0, { env: { chargeNow: false } });
  assert.equal(drive(st, 21, 40).last.warning, undefined, 'zweiter Block: keine neue Warnung');
  drive(st, 41, 42, 0, { charger: { connected: false }, env: { chargeNow: false } });
  assert.match(drive(st, 43, 55).last.warning, /lädt nicht/, 'nach neuem Einstecken wieder');
});
