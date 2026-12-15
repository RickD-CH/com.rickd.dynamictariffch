'use strict';

// Wallbox-Grenzen, die ein Fehler am teuersten machen würde (Testlücken aus dem Review vom 15.12.2026, Paket P5)

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateCharger, makeChargerState, gridClaimAmps } = require('../lib/ems/planner/charger');

const share = { socLow: 50, socHigh: 80, pctLow: 0, pctHigh: 100, minSoc: 0 };
const baseCharger = {
  id: 'c1', connected: true, powerW: 0, rawPowerW: 0, maxAmps: 16, minAmps: 6, phases: 3,
  phaseSwitch: true, stepHoldMs: 30_000, stepDownHoldMs: 30_000, batFullTopUp: true, batFullOnPct: 97, batFullOffPct: 93,
};
const env = (o = {}) => ({
  gridW: -6000, pvW: 8000, houseW: 1500, battery: { soc: 90, powerW: 0 }, hasBattery: true, share,
  chargeNow: false, forecastGateBlocks: false, gridImportLimitKw: 0, ...o,
});
const T0 = 1_800_000_000_000;
const V = 230;

test('Hauptsicherung: genau an der Netzbezugsgrenze passt die Stufe, ein Watt darunter eine tiefere, nie darüber', () => {
  const exactW = 8 * 3 * V; // 8 A dreiphasig
  const claim = (headroomW, draw = 0) => gridClaimAmps({ gridImportLimitKw: (18000 + headroomW) / 1000, gridCommittedW: 18000 + draw }, 6, 16, 3, draw);
  assert.equal(claim(exactW), 8, 'passt genau');
  assert.ok(claim(exactW - 1) < 8, 'ein Watt zu wenig: eine Stufe tiefer');
  for (let h = 4000; h <= 12000; h += 37) {
    const a = claim(h);
    assert.ok(a === 0 || a * 3 * V <= h, `${h} W: ${a} A`);
  }
  assert.equal(claim(3 * 6 * V - 1), 0, 'nicht mal der Mindeststrom passt: nicht laden');
});

test('Hauptsicherung: die eigene Ladeleistung zählt nicht doppelt (sonst pendelt der Regler)', () => {
  // Haus 6 kW plus Wallbox, die schon mit 8 A (5520 W) lädt: gemeldet sind 11520 W. Grenze 12 kW: Platz für 16 A (11040 W)? Nein, aber 12 kW - 6 kW = 6 kW -> 8 A
  const env1 = { gridImportLimitKw: 12, gridCommittedW: 6000 + 5520 };
  assert.equal(gridClaimAmps(env1, 6, 16, 3, 5520), 8, 'die 5520 W der Wallbox werden vor dem Zuteilen abgezogen');
  const env2 = { gridImportLimitKw: 17.1, gridCommittedW: 6000 + 5520 };
  assert.equal(gridClaimAmps(env2, 6, 16, 3, 5520), 16, 'mit Platz für 6000 + 11040 W darf sie auf 16 A');
  assert.equal(env2.gridCommittedW, 6000 + 16 * 3 * V, 'der neue Stand ist gemerkt');
});

test('Phasenumschaltung: einphasig nie über 16 A, auch wenn die Wallbox 32 A kann', () => {
  const ch = { ...baseCharger, maxAmps: 32 };
  const st = makeChargerState();
  const sets = [];
  let drawn = 0; // die Wallbox führt aus, was ihr gesendet wurde
  // 4 kW Überschuss: einphasig passen rechnerisch 17 A (3910 W), erlaubt sind aber höchstens 16 A (3680 W)
  for (let i = 0; i < 40; i += 1) {
    const e = env({ gridW: -4000, pvW: 5500, houseW: 1500 });
    const r = evaluateCharger({
      charger: { ...ch, powerW: drawn, rawPowerW: drawn }, st, env: e, now: T0 + i * 30_000, shadow: false,
    });
    r.commands.forEach((c) => {
      if (c.type === 'set') { sets.push(c); drawn = c.amps * c.phases * V; }
      if (c.type === 'stop') drawn = 0;
    });
  }
  assert.ok(sets.some((c) => c.phases === 1), 'es wird einphasig geladen');
  for (const c of sets) {
    if (c.phases === 1) assert.ok(c.amps <= 16, `einphasig ${c.amps} A`);
  }
});

test('Anlauf-Wache: ein Lader, der den Start ignoriert, wird nach 90 s nochmals gestartet, nach 5 min gestoppt und eine Zeit lang gesperrt', () => {
  const st = makeChargerState();
  const log = [];
  const run = (sec) => {
    const r = evaluateCharger({
      charger: { ...baseCharger, powerW: 0, rawPowerW: 0 }, st, env: env({ gridW: -6000 }), now: T0 + sec * 1000, shadow: false,
    });
    r.commands.forEach((c) => log.push([sec, c.type]));
    return r;
  };
  for (let s = 0; s <= 60; s += 30) run(s);
  const firstSet = log.find((x) => x[1] === 'set');
  assert.ok(firstSet, 'Start gesendet');
  const t1 = firstSet[0];
  for (let s = 90; s <= 420; s += 15) run(s);
  const sets = log.filter((x) => x[1] === 'set');
  const stop = log.find((x) => x[1] === 'stop');
  assert.ok(sets.length >= 2, 'zweiter Startversuch');
  assert.ok(sets[1][0] - t1 >= 60 && sets[1][0] - t1 <= 150, `Wiederholung nach ${sets[1][0] - t1} s`);
  assert.ok(stop, 'nach 5 Minuten ohne Leistung gestoppt');
  assert.ok(stop[0] - t1 >= 240 && stop[0] - t1 <= 360, `Stopp nach ${stop[0] - t1} s`);
  assert.ok(st.startBlockedUntil > T0 + stop[0] * 1000, 'danach gesperrt');
  const setsAfter = log.filter((x) => x[1] === 'set' && x[0] > stop[0]);
  assert.equal(setsAfter.length, 0, 'in der Sperre kein neuer Start');
  assert.equal(st.ignoredStreak, 1);
});
