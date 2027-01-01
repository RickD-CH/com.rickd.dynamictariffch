'use strict';

// Puffer: eingeplant wird er beim Laden, genutzt darf er werden, wenn das Haus mehr braucht (Befund 17.12.2026: 19 % bei 37 Rp. gehalten).

const test = require('node:test');
const assert = require('node:assert/strict');
const { decideBattery } = require('../lib/ems/planner/battery');
const { translate } = require('../lib/ems/reasons');
const { fromLocal } = require('../lib/time');

const Q = 900000;
const at = (d, h, m = 0) => fromLocal(2026, 12, d, h, m).getTime();
const price = (d, h) => {
  if (d === 17) return 37 - (h - 20);
  if (h >= 2 && h < 5) return 14;
  if (h >= 7 && h < 11) return 41;
  return 30;
};
const make = (fn) => {
  const out = [];
  for (const [d, from, to] of [[17, 20, 24], [18, 0, 18]]) {
    for (let h = from; h < to; h++) for (let q = 0; q < 4; q++) out.push({ start: at(d, h, q * 15), end: at(d, h, q * 15) + Q, price: fn(d, h) });
  }
  return out;
};
const slots = make(price);
const cfg = {
  reserveMode: 'auto', capacityKwh: 13.8, targetSoc: 90, floorSoc: 10, bufferPct: 9, chargePowerKw: 5, efficiency: 0.9, bridgeLoadKw: 1.5, minSpreadRp: 8,
};
const d = (soc, { prev = null, nowMs = at(17, 20, 16), s = slots, c = {} } = {}) => decideBattery({
  cfg: { ...cfg, ...c }, soc, slots: s, nowMs, prev, tz: 'Europe/Zurich',
});

test('Puffer am Planungs-Boden: bei teurem Strom entladen, auch wenn die Reserve schon erreicht war', () => {
  const r = d(19);
  assert.equal(r.mode, 'normal');
  assert.equal(r.buffer, true);
  assert.equal(r.reason, 'teure Zeit: Puffer entladen');
  assert.equal(d(19, { prev: { mode: 'hold', atReserve: true } }).mode, 'normal');
  assert.equal(d(15, { prev: { mode: 'normal', buffer: true } }).buffer, true, 'eine begonnene Entladung läuft weiter');
  assert.ok(r.reserveSlots.some((x) => x.start === at(17, 20, 15)), 'die laufende Viertelstunde gilt als Entladezeit');
  for (const lang of ['en', 'fr', 'it']) assert.notEqual(translate(r.reason, lang), r.reason, lang);
});

test('Puffer: ohne Puffer unverändert, an der echten Untergrenze ist Schluss', () => {
  assert.equal(d(10, { c: { bufferPct: 0 } }).mode, 'hold');
  const r = d(10, { prev: { mode: 'normal', buffer: true } });
  assert.equal(r.mode, 'hold');
  assert.equal(r.reason, 'unterer Ladestand erreicht (10 %), nächstes Laden um 02:00');
});

test('Puffer: kein Entladen, wenn der Strom nur wenig teurer ist als beim Nachladen', () => {
  const cheapNow = make((day, h) => (day === 17 ? 20 : price(day, h)));
  assert.equal(d(19, { s: cheapNow }).mode, 'hold');
  assert.equal(d(19, { s: cheapNow, prev: { mode: 'normal', buffer: true } }).mode, 'hold', 'auch eine begonnene Entladung endet');
});

test('Puffer: wird für eine teurere Viertelstunde vor dem Nachladen aufgespart', () => {
  const later = make((day, h) => (day === 17 && h === 22 ? 60 : price(day, h)));
  assert.equal(d(12, { s: later }).mode, 'hold', 'der kleine Rest gehört der teuersten Stunde');
});

test('Puffer angebraucht: beim günstigen Laden wird er wieder aufgefüllt', () => {
  const night = { nowMs: at(18, 2, 1) };
  const full = d(19, night);
  const empty = d(10, night);
  assert.equal(full.mode, 'charge');
  assert.equal(empty.mode, 'charge');
  assert.ok(empty.schedule.chargeKwh >= full.schedule.chargeKwh + 1, `${empty.schedule.chargeKwh} statt ${full.schedule.chargeKwh} kWh`);
});

test('Puffer: ohne Nachladen in Sicht bleibt er liegen; Sonne zählt als Nachladen', () => {
  const flat = make(() => 40).filter((x) => x.start < at(18, 2));
  assert.equal(d(19, { s: flat }).mode, 'hold');
  const sunny = decideBattery({
    cfg, soc: 19, slots: flat.concat(make(() => 40).filter((x) => x.start >= at(18, 2))), nowMs: at(17, 20, 16), tz: 'Europe/Zurich', feedInRp: 10,
    pvKwAt: (t) => (t >= at(18, 9) && t < at(18, 15) ? 6 : 0),
  });
  assert.equal(sunny.buffer, true);
});
