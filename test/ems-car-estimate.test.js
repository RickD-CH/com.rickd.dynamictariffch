'use strict';

// Netzladen des Autos, solange die Preise von morgen fehlen: letzte Nacht als Schätzung (Fall vom 24.12.2026)

const test = require('node:test');
const assert = require('node:assert/strict');
const { carPlan } = require('../lib/ems/planner/carSchedule');
const { prices } = require('./fixtures/prices-2026-12-24.json');

const Q = 900000;
const H = 4 * Q;
const TZ = 'Europe/Zurich';
const D24 = Date.UTC(2026, 11, 23, 23); // 24.12. 00:00 Ortszeit
const days = Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((k) => [k, { on: true, time: '08:00', soc: 90 }]));
const daySlots = (start, list) => list.map((price, k) => ({ start: start + k * Q, end: start + (k + 1) * Q, price }));
const today = daySlots(D24, prices);
const at = (h, m = 0) => D24 + h * H + m * 60000;
const plan = (over) => carPlan({
  schedule: { days }, tz: TZ, soc: 88.4, capacityKwh: 54, powerKw: 11.04, nowMs: at(11, 31), slots: today, ...over,
});

test('24.12. um 11:30: letzte Nacht war günstiger als jetzt, das Auto wartet auf die Nacht', () => {
  const r = plan();
  assert.equal(r.wantOn, false);
  assert.equal(r.state, 'planned');
  assert.deepEqual(r.starts.map((t) => (t - D24) / H), [27.75], 'geplant um 03:45 (geschätzt)');
  assert.match(r.reason, /Rest wenn neue Preise da sind$/);
});

test('Ist der Mittag günstiger als letzte Nacht, lädt es sofort', () => {
  const cheapNoon = today.map((s) => (s.start === at(11, 30) ? { ...s, price: 9 } : s));
  const r = plan({ slots: cheapNoon });
  assert.equal(r.wantOn, true);
  assert.doesNotMatch(r.reason, /Rest wenn/);
});

test('Sind die echten Preise da, gelten nur sie', () => {
  const tomorrow = daySlots(D24 + 24 * H, prices.map((p) => p + 20));
  const r = plan({ nowMs: at(17, 10), slots: [...today, ...tomorrow] });
  assert.deepEqual(r.starts.map((t) => (t - D24) / H), [23.75], 'heute 23:45 ist günstiger als die echte Nacht');
});

test('Ohne Preise der letzten Nacht bleibt die alte Regel; ohne Preise bricht nichts ab', () => {
  assert.equal(plan({ slots: today.filter((x) => x.start >= at(11)) }).wantOn, true);
  assert.equal(plan({ slots: null }).wantOn, false);
});

test('Bleiben die neuen Preise ganz aus, wird trotzdem rechtzeitig geladen', () => {
  let soc = 60;
  const on = [];
  for (let t = at(20); t < at(32); t += Q) {
    const r = plan({ nowMs: t + 1000, soc });
    if (r.wantOn) {
      on.push((t - D24) / H);
      soc += ((11.04 / 4) / 54) * 100;
    }
  }
  assert.ok(soc >= 90, `Ladestand bei der Abfahrt ${soc.toFixed(1)} %`);
  assert.ok(on.every((h) => h >= 24 && h < 30), `in der Nacht: ${on.join(' ')}`);
});
