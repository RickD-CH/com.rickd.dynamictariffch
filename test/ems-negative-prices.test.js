'use strict';

// Negative Bezugspreise (Wind/Sonne im Überangebot, tagsüber oder nachts): Planer müssen sie als «am günstigsten» behandeln.
// Prozentuale Aufschläge auf negative Preise kehren sich sonst um (-10 * 1.1 = -11 liegt UNTER dem günstigsten Preis).
const test = require('node:test');
const assert = require('node:assert/strict');
const { planSchedule } = require('../lib/ems/planner/batterySchedule');
const { decideBattery } = require('../lib/ems/planner/battery');
const { planJob } = require('../lib/ems/planner/jobs');
const { cheapestBlock } = require('../lib/ems/planner/program');
const { selectCheapest, selectExpensive } = require('../lib/ems/planner/slots');
const { carPlan } = require('../lib/ems/planner/carSchedule');
const { fromLocal } = require('../lib/time');

const Q = 15 * 60 * 1000;
const TZ = 'Europe/Zurich';
const at = (d, h, m = 0) => fromLocal(2026, 12, d, h, m).getTime();

// Rp./kWh je Stunde: nachts 02-05 Uhr negativ, Spitzen morgens und abends
const P = [20, 18, -8, -10, -6, 12, 24, 38, 40, 30, 25, 20, 18, 17, 19, 24, 30, 36, 38, 34, 30, 26, 24, 22];
const slots = [];
for (let d = 12; d <= 13; d++) for (let h = 0; h < 24; h++) for (let q = 0; q < 4; q++) slots.push({ start: at(d, h, q * 15), end: at(d, h, q * 15) + Q, price: P[h] });
const c = {
  reserveMode: 'auto', capacityKwh: 13.8, targetSoc: 90, floorSoc: 10, chargePowerKw: 5, efficiency: 0.9, bridgeLoadKw: 1.0, minSpreadRp: 5,
};
const idx = (r, t) => r.slots.findIndex((s) => s.start === t);
const sum = (a) => a.reduce((x, y) => x + y, 0);

test('Fahrplan: lädt in den Minus-Stunden, entlädt dort nie und kauft nirgends zu teuer', () => {
  const r = planSchedule({
    slots, nowMs: at(12, 20, 1), soc: 30, c, pvKwAt: null, feedInRp: 8,
  });
  for (const h of [2, 3, 4]) {
    for (let q = 0; q < 4; q++) {
      const i = idx(r, at(13, h, q * 15));
      assert.ok(r.charge[i] > 0 || r.energy[i] / r.cap >= 0.89, `${h}:${q * 15} negativ: laden (oder voll)`);
      assert.equal(r.discharge[i], 0, 'bei negativem Preis nicht aus der Batterie entladen');
    }
  }
  const dearCharge = r.slots.filter((s, i) => r.charge[i] > 0 && s.price >= 20);
  assert.equal(dearCharge.length, 0, 'Netzladen nur in den günstigen Viertelstunden (Mittag 17 Rp. für den Abend zu 36 Rp. ist ok)');
  const negKwh = sum(r.slots.map((s, i) => (s.price < 0 ? r.charge[i] : 0)));
  assert.ok(negKwh > 8, 'der grösste Teil der Ladung kommt aus den Minus-Stunden');
  assert.ok(Math.max(...r.energy) / r.cap <= 0.9 + 1e-6, 'nie über das Ziel (90 %)');
  assert.ok(Math.min(...r.energy) >= 0.1 * r.cap - 0.01, 'nie unter der Untergrenze');
});

test('Fahrplan: der Entscheid in der Minus-Stunde lautet «laden»', () => {
  const d = decideBattery({
    cfg: c, soc: 20, slots, nowMs: at(13, 3, 5), pvKwAt: null, tz: TZ, feedInRp: 8,
  });
  assert.equal(d.mode, 'charge');
  assert.ok(d.targetEff > 20);
});

test('Fahrplan: ist die Batterie voll, gibt es auch bei negativem Preis kein Netzladen', () => {
  const r = planSchedule({
    slots, nowMs: at(13, 2, 1), soc: 90, c, pvKwAt: null, feedInRp: 8,
  });
  const i = idx(r, at(13, 3));
  assert.equal(r.charge[i], 0);
  assert.ok(sum(r.charge.slice(0, 16)) < 0.01);
});

test('Auftrag: wartet auf neue Preise, nimmt aber die günstigste (negative) Viertelstunde', () => {
  // Preise nur bis 06:00 bekannt, Frist weit dahinter: nur «klar günstige» Viertelstunden jetzt
  const known = slots.filter((s) => s.start >= at(13, 0) && s.end <= at(13, 6));
  const plan = planJob({
    slots: known, nowMs: at(13, 0, 1), deadlineMs: at(13, 20), hours: 1, waitMargin: 0.1,
  });
  assert.equal(plan.reason, 'ok');
  assert.ok(plan.starts.length > 0, 'die negativen Viertelstunden werden gewählt (früher: keine, Grenze lag unter dem günstigsten Preis)');
  const byStart = new Map(known.map((s) => [s.start, s.price]));
  assert.ok(plan.starts.every((t) => byStart.get(t) <= -9), 'höchstens 10 % (des Betrags) über dem Tiefstwert -10 Rp.');
});

test('Auftrag: positive Preise rechnen unverändert (10 % über dem günstigsten)', () => {
  const known = slots.filter((s) => s.start >= at(13, 12) && s.end <= at(13, 15));
  const plan = planJob({
    slots: known, nowMs: at(13, 12, 1), deadlineMs: at(13, 23), hours: 1, waitMargin: 0.1,
  });
  const byStart = new Map(known.map((s) => [s.start, s.price]));
  assert.ok(plan.starts.length > 0);
  assert.ok(plan.starts.every((t) => byStart.get(t) <= 17 * 1.1 + 1e-9), 'günstigster 17 Rp. -> bis 18.7 Rp.');
});

test('Auto: Ladeplan nimmt die Minus-Viertelstunden zuerst', () => {
  const plan = carPlan({
    schedule: { gridCharge: true, days: Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { on: true, time: '07:00', soc: 80 }])) },
    nowMs: at(12, 21), tz: TZ, soc: 50, capacityKwh: 50, powerKw: 11, slots,
  });
  assert.ok(plan.starts.length > 0);
  const byStart = new Map(slots.map((s) => [s.start, s.price]));
  const prices = plan.starts.map((t) => byStart.get(t));
  assert.ok(prices.filter((p) => p < 0).length >= Math.min(prices.length, 12), 'zuerst die 12 negativen Viertelstunden (02-05 Uhr)');
});

test('Günstigster Block und Auswahl: negative Preise sind am günstigsten, nicht am teuersten', () => {
  const block = cheapestBlock(slots, at(13, 0), at(13, 8), 2);
  assert.ok(block.avg < 0);
  assert.ok(block.start >= at(13, 2) && block.start <= at(13, 3), 'Block mitten in den Minus-Stunden');
  const day = slots.filter((s) => s.start >= at(13, 0) && s.end <= at(14, 0));
  const cheap = selectCheapest(day, 3);
  assert.equal(cheap.size, 12);
  for (const s of day) if (s.price < 0) assert.ok(cheap.has(s.start), 'alle Minus-Viertelstunden gewählt');
  const dear = selectExpensive(day, 1);
  for (const s of day) if (dear.has(s.start)) assert.ok(s.price >= 38);
});
