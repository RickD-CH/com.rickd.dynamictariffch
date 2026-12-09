'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  makeFollowState, expectation, stepBatteryFollow,
} = require('../lib/ems/planner/batteryFollow');

const MIN = 60 * 1000;
const T0 = Date.UTC(2026, 11, 9, 1, 0, 0);

/** Lässt die Prüfung im 5-Minuten-Takt laufen und gibt das Ergebnis der letzten Runde zurück. */
function run(st, steps, base) {
  let last = null;
  for (const s of steps) last = stepBatteryFollow({ st, live: true, ...base, ...s });
  return last;
}

const every5 = (n, f) => Array.from({ length: n }, (_, i) => ({ nowMs: T0 + i * 5 * MIN, ...f(i) }));

test('Erwartung: Laden, Halten und gesperrtes Normal werden geprüft, freies Normal nicht', () => {
  assert.equal(expectation('charge', false), 'charge');
  assert.equal(expectation('hold', false), 'lock');
  assert.equal(expectation('normal', true), 'lock');
  assert.equal(expectation('normal', false), null);
  assert.equal(expectation(null, false), null);
});

test('Nicht live oder ohne Prüfmodus: aus, Zustand wird geleert', () => {
  const st = makeFollowState();
  assert.equal(stepBatteryFollow({ st, mode: 'charge', live: false, nowMs: T0, soc: 40 }).state, 'off');
  assert.equal(stepBatteryFollow({ st, mode: 'normal', locked: false, live: true, nowMs: T0, soc: 40 }).state, 'off');
  assert.deepEqual(st.samples, []);
});

test('Laden: in der Anlaufzeit wird nichts gemeldet', () => {
  const st = makeFollowState();
  const r = run(st, every5(3, () => ({ soc: 40, powerW: 0 })), { mode: 'charge', target: 90 });
  assert.equal(r.state, 'waiting');
});

test('Laden: Ladestand steigt -> ok (auch ohne Batterieleistung)', () => {
  const st = makeFollowState();
  const r = run(st, every5(7, (i) => ({ soc: 40 + i * 2, powerW: null })), { mode: 'charge', target: 90 });
  assert.equal(r.state, 'ok');
});

test('Laden: Batterie lädt mit Leistung, Ladestand rundet noch -> ok', () => {
  const st = makeFollowState();
  const r = run(st, every5(6, () => ({ soc: 40, powerW: 3000 })), { mode: 'charge', target: 90 });
  assert.equal(r.state, 'ok');
});

test('Laden: Ladestand steht, Leistung null -> folgt nicht', () => {
  const st = makeFollowState();
  const r = run(st, every5(6, () => ({ soc: 40, powerW: 0 })), { mode: 'charge', target: 90 });
  assert.equal(r.state, 'deviates');
  assert.equal(r.kind, 'charge');
});

test('Laden: nur Ladestand (keine Leistung), steht -> folgt nicht, aber erst nach der Anlaufzeit', () => {
  const st = makeFollowState();
  const early = run(st, every5(4, () => ({ soc: 40, powerW: null })), { mode: 'charge', target: 90 }); // 15 Minuten
  assert.equal(early.state, 'waiting');
  const late = run(st, [{ nowMs: T0 + 20 * MIN, soc: 40, powerW: null }], { mode: 'charge', target: 90 }); // 20 Minuten, Verlauf deckt 20
  assert.equal(late.state, 'deviates');
});

test('Laden: Ziel schon erreicht -> ok, kein Alarm', () => {
  const st = makeFollowState();
  const r = run(st, every5(6, () => ({ soc: 90, powerW: 0 })), { mode: 'charge', target: 90 });
  assert.equal(r.state, 'ok');
});

test('Laden: Ladestand und Leistung unbekannt -> unknown statt Fehlalarm', () => {
  const st = makeFollowState();
  const r = run(st, every5(6, () => ({ soc: null, powerW: null })), { mode: 'charge', target: 90 });
  assert.equal(r.state, 'unknown');
});

test('Anderes Ziel allein startet die Anlaufzeit nicht neu, ein anderer Modus schon', () => {
  const st = makeFollowState();
  run(st, every5(6, () => ({ soc: 40, powerW: 0 })), { mode: 'charge', target: 90 });
  const same = stepBatteryFollow({
    st, mode: 'charge', live: true, nowMs: T0 + 30 * MIN, soc: 40, powerW: 0, target: 80,
  });
  assert.equal(same.state, 'deviates');
  const other = stepBatteryFollow({
    st, mode: 'hold', live: true, nowMs: T0 + 35 * MIN, soc: 40, powerW: 0,
  });
  assert.equal(other.state, 'waiting');
});

test('Halten: Batterie entlädt trotz Sperre -> folgt nicht', () => {
  const st = makeFollowState();
  const r = run(st, every5(4, () => ({ soc: 60, powerW: -900 })), { mode: 'hold' });
  assert.equal(r.state, 'deviates');
  assert.equal(r.kind, 'lock');
});

test('Halten: Batterie ruht -> ok', () => {
  const st = makeFollowState();
  const r = run(st, every5(4, () => ({ soc: 60, powerW: -10 })), { mode: 'hold' });
  assert.equal(r.state, 'ok');
});

test('Halten: nur ein kurzer Entladestoss -> ok', () => {
  const st = makeFollowState();
  const r = run(st, every5(4, (i) => ({ soc: 60, powerW: i === 3 ? -900 : -20 })), { mode: 'hold' });
  assert.equal(r.state, 'ok');
});

test('Halten ohne Batterieleistung: unknown', () => {
  const st = makeFollowState();
  const r = run(st, every5(4, () => ({ soc: 60, powerW: null })), { mode: 'hold' });
  assert.equal(r.state, 'unknown');
});

test('Normal mit gesperrter Entladung (Auto lädt): wird wie Halten geprüft', () => {
  const st = makeFollowState();
  const r = run(st, every5(4, () => ({ soc: 60, powerW: -700 })), { mode: 'normal', locked: true });
  assert.equal(r.state, 'deviates');
});

test('Zurück auf ok nach Abweichung, wenn die Batterie wieder folgt', () => {
  const st = makeFollowState();
  const bad = run(st, every5(6, () => ({ soc: 40, powerW: 0 })), { mode: 'charge', target: 90 });
  assert.equal(bad.state, 'deviates');
  const good = stepBatteryFollow({
    st, mode: 'charge', live: true, nowMs: T0 + 30 * MIN, soc: 41, powerW: 2500, target: 90,
  });
  assert.equal(good.state, 'ok');
});

test('Alte Messwerte werden verworfen (Speicher bleibt klein)', () => {
  const st = makeFollowState();
  run(st, every5(40, () => ({ soc: 40, powerW: 3000 })), { mode: 'charge', target: 90 });
  assert.ok(st.samples.length <= 10);
});
