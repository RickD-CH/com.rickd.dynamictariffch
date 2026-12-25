'use strict';

// Hausanschluss-Grenzen und Prognose-Sperre direkt (Testlücken aus dem Review vom 15.12.2026, Paket P5)

const test = require('node:test');
const assert = require('node:assert/strict');
const { stepFuse, makeFuseState } = require('../lib/ems/planner/fuse');
const { forecastGate } = require('../lib/ems/planner/forecastGate');
const { evaluateCharger, makeChargerState } = require('../lib/ems/planner/charger');

const entries = () => [{ key: 'a', active: true }, { key: 'b', active: true }];

test('Hausanschluss: genau auf der Grenze ist noch nichts, schon 0.1 A darüber wird nach der Wartezeit abgeschaltet', () => {
  const st = makeFuseState();
  const at36 = stepFuse({ st, phasesA: [36, 2, 2], limit: 36, nowMs: 0, holdMs: 0, restoreMs: 1000, entries: entries() });
  assert.equal(at36.over, false);
  assert.equal(at36.action, 'none');
  const over = stepFuse({ st, phasesA: [36.1, 2, 2], limit: 36, nowMs: 1000, holdMs: 0, restoreMs: 1000, entries: entries() });
  assert.equal(over.over, true, '36.1 A bei Grenze 36 ist eine Überlast');
  assert.equal(over.action, 'shed');
  assert.equal(over.entry.key, 'a');
  // mit Wartezeit: erst danach
  const st2 = makeFuseState();
  const w1 = stepFuse({ st: st2, phasesA: [36.1, 0, 0], limit: 36, nowMs: 0, holdMs: 10000, restoreMs: 1000, entries: entries() });
  assert.equal(w1.action, 'none');
  const w2 = stepFuse({ st: st2, phasesA: [36.1, 0, 0], limit: 36, nowMs: 10000, holdMs: 10000, restoreMs: 1000, entries: entries() });
  assert.equal(w2.action, 'shed');
});

test('Hausanschluss: auch ohne Wartezeit werden nie zwei Geräte im selben 5-Sekunden-Fenster abgeschaltet (Relais)', () => {
  const st = makeFuseState();
  const run = (t) => stepFuse({ st, phasesA: [40, 0, 0], limit: 36, nowMs: t, holdMs: 0, restoreMs: 1000, entries: entries() });
  assert.equal(run(1000).action, 'shed');
  assert.equal(run(2000).action, 'none', '1 s später: noch nicht');
  assert.equal(run(5900).action, 'none', 'noch im Fenster');
  assert.equal(run(6000).action, 'shed', 'nach 5 s das nächste');
  assert.deepEqual(st.shed, ['a', 'b']);
});

test('Hausanschluss: Freigabe erst, wenn alle Phasen 2 A unter der Grenze sind und die Wartezeit um ist', () => {
  const st = makeFuseState();
  stepFuse({ st, phasesA: [40, 0, 0], limit: 36, nowMs: 0, holdMs: 0, restoreMs: 60000, entries: entries() });
  assert.equal(st.shed.length, 1);
  const near = stepFuse({ st, phasesA: [35, 0, 0], limit: 36, nowMs: 1000, holdMs: 0, restoreMs: 60000, entries: entries() });
  assert.equal(near.action, 'none');
  assert.equal(st.clearSince, null, '35 A ist unter der Grenze, aber nicht 2 A darunter');
  stepFuse({ st, phasesA: [34, 0, 0], limit: 36, nowMs: 2000, holdMs: 0, restoreMs: 60000, entries: entries() });
  assert.equal(st.clearSince, 2000);
  const early = stepFuse({ st, phasesA: [34, 0, 0], limit: 36, nowMs: 61000, holdMs: 0, restoreMs: 60000, entries: entries() });
  assert.equal(early.action, 'none', '59 s: zu früh');
  const done = stepFuse({ st, phasesA: [34, 0, 0], limit: 36, nowMs: 62000, holdMs: 0, restoreMs: 60000, entries: entries() });
  assert.equal(done.action, 'release');
});

test('Prognose-Sperre manuell: unter der Schwelle gesperrt, genau darauf offen, danach mit 1 kWh Hysterese', () => {
  const p = (remainingKwh, wasBlocked = false) => forecastGate({
    mode: 'manual', kwh: 5, soc: 50, capacityKwh: 10, remainingKwh, stale: false, hasBattery: true, wasBlocked,
  });
  assert.equal(p(4.9).blocked, true);
  assert.equal(p(5).blocked, false, 'genau auf der Schwelle: offen');
  assert.equal(p(5.5, true).blocked, true, 'war gesperrt: erst mit 1 kWh Reserve wieder offen');
  assert.equal(p(5.5, true).reason, 'hysteresis');
  assert.equal(p(6, true).blocked, false);
});

test('Prognose-Sperre adaptiv: Schwelle ist die Lücke zur vollen Batterie, ohne Batterie, Ladestand, Kapazität oder frische Prognose nie gesperrt', () => {
  const p = (o) => forecastGate({
    mode: 'adaptive', soc: 40, capacityKwh: 10, remainingKwh: 5.9, stale: false, hasBattery: true, wasBlocked: false, ...o,
  });
  const blocked = p({});
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.thresholdKwh, 6);
  assert.equal(p({ remainingKwh: 6 }).blocked, false);
  assert.equal(p({ soc: 100 }).blocked, false, 'Batterie voll: Schwelle 0');
  assert.equal(p({ hasBattery: false }).reason, 'no_battery');
  assert.equal(p({ soc: null }).reason, 'no_soc');
  assert.equal(p({ capacityKwh: 0 }).reason, 'no_capacity');
  assert.equal(p({ stale: true }).reason, 'forecast_stale');
  assert.equal(p({ remainingKwh: null }).reason, 'forecast_stale');
  assert.equal(forecastGate({ mode: 'off', remainingKwh: 0, hasBattery: true }).blocked, false);
});

test('Prognose-Sperre bei der Wallbox: hält einen Start zurück, ohne Aufteilung stoppt sie ein laufendes Laden nicht', () => {
  const share = { socLow: 50, socHigh: 80, pctLow: 0, pctHigh: 100, minSoc: 0 };
  const charger = {
    id: 'c1', connected: true, powerW: 0, rawPowerW: 0, maxAmps: 16, minAmps: 6, phases: 3, phaseSwitch: true, stepHoldMs: 30000, stepDownHoldMs: 30000, batFullTopUp: true, batFullOnPct: 97, batFullOffPct: 93,
  };
  const env = (gate) => ({
    gridW: -6000, pvW: 8000, houseW: 1500, battery: { soc: 79, powerW: 0 }, hasBattery: true, share, chargeNow: false, forecastGateBlocks: gate, gridImportLimitKw: 0,
  });
  const T0 = 1_800_000_000_000;
  // gesperrt, nichts läuft: es startet nichts
  const idle = makeChargerState();
  const cmds = [];
  // die Batterie nimmt fast alles auf: ins Netz geht nur wenig
  const taken = { ...env(true), gridW: -500, battery: { soc: 79, powerW: 5500 } };
  for (let i = 0; i < 6; i += 1) cmds.push(...evaluateCharger({ charger, st: idle, env: taken, now: T0 + i * 30000, shadow: false }).commands);
  assert.equal(cmds.filter((c) => c.type === 'start' || c.type === 'set').length, 0, 'kein Start trotz Überschuss');
  // läuft schon (Wallbox zieht 4.6 kW) und es gibt keine Grenze, unter die die Batterie fallen könnte: die Sperre stoppt nichts
  // (mit Aufteilung stoppt sie es, siehe ems-gate-full-battery.test.js)
  Object.assign(share, { socLow: 0, socHigh: 0 });
  const st = makeChargerState();
  let drawn = 0;
  const all = [];
  for (let i = 0; i < 4; i += 1) {
    const r = evaluateCharger({ charger: { ...charger, powerW: drawn, rawPowerW: drawn }, st, env: env(false), now: T0 + i * 30000, shadow: false });
    r.commands.forEach((c) => { if (c.type === 'set') drawn = c.amps * c.phases * 230; });
  }
  assert.ok(drawn > 0, 'es lädt');
  const before = drawn;
  let last = null;
  for (let i = 4; i < 10; i += 1) {
    last = evaluateCharger({ charger: { ...charger, powerW: drawn, rawPowerW: drawn }, st, env: env(true), now: T0 + i * 30000, shadow: false });
    all.push(...last.commands);
    assert.notEqual(last.mode, 'holding', 'die Sperre hält ein laufendes Laden nicht an');
  }
  assert.ok(last.allocatedW >= before - 1, `der Strom wird nicht gedrosselt (vorher ${before} W, jetzt ${last.allocatedW} W)`);
  assert.equal(all.filter((c) => c.type === 'stop').length, 0);
});
