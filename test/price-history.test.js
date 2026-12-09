'use strict';

// Tagesliste der Preise: Datenbasis für spätere Entscheide über die Preisstufen (flache Tage, negative Preise).
const test = require('node:test');
const assert = require('node:assert/strict');
const { PriceStore } = require('../lib/PriceStore');
const { PriceHistory, MAX_DAYS, LEVELS } = require('../lib/PriceHistory');
const { fromLocal, addLocalDays, startOfLocalDay } = require('../lib/time');

const TZ = 'Europe/Zurich';
const Q = 15 * 60 * 1000;

/** Slots eines lokalen Tages; `f(i)` liefert den Preis des i-ten Slots. */
function daySlots(y, m, d, f) {
  const from = startOfLocalDay(fromLocal(y, m, d, 12, 0), TZ);
  const to = addLocalDays(from, 1, TZ);
  const out = [];
  for (let t = from.getTime(), i = 0; t < to.getTime(); t += Q, i++) out.push({ start: new Date(t), end: new Date(t + Q), integrated: f(i) / 100 }); // Eingabe in Rp., der PriceStore rechnet in CHF
  return out;
}
const storeWith = (...days) => {
  const s = new PriceStore({ field: 'integrated', tz: TZ });
  for (const d of days) s.upsert(d);
  return s;
};
const noon = (y, m, d) => fromLocal(y, m, d, 12, 0);

test('Eintrag: Minimum, Mittel, Maximum, Anzahl und Verteilung der Stufen eines vollständigen Tages', () => {
  const store = storeWith(daySlots(2026, 12, 9, (i) => 10 + (i % 24)));
  const h = new PriceHistory();
  assert.equal(h.record(store, noon(2026, 12, 9)), true);
  const [e] = h.toJSON();
  assert.equal(e.date, '2026-12-09');
  assert.equal(e.n, 96);
  assert.equal(e.min, 10);
  assert.equal(e.max, 33);
  assert.equal(e.avg, 21.5);
  assert.equal(e.negative, 0);
  assert.equal(LEVELS.reduce((a, l) => a + e.levels[l], 0), 96, 'jede Viertelstunde hat genau eine Stufe');
  assert.equal(e.noLevel, undefined);
});

test('Unvollständige Tage werden nicht eingetragen', () => {
  const part = daySlots(2026, 12, 10, () => 20).slice(0, 60);
  const store = storeWith(part);
  assert.equal(new PriceHistory().record(store, noon(2026, 12, 10)), false);
});

test('Nochmaliger Eintrag desselben Tages: gleicher Inhalt = keine Änderung, neuer Inhalt ersetzt', () => {
  const h = new PriceHistory();
  const s1 = storeWith(daySlots(2026, 12, 9, (i) => 10 + (i % 24)));
  assert.equal(h.record(s1, noon(2026, 12, 9)), true);
  assert.equal(h.record(s1, noon(2026, 12, 9)), false, 'kein Schreiben nötig');
  const s2 = storeWith(daySlots(2026, 12, 9, (i) => 12 + (i % 24)));
  assert.equal(h.record(s2, noon(2026, 12, 9)), true);
  assert.equal(h.toJSON().length, 1);
  assert.equal(h.toJSON()[0].min, 12);
});

test('Negative Preise werden gezählt; Tagesmittel <= 0 ergibt Slots ohne Stufe statt eines Fehlers', () => {
  const store = storeWith(daySlots(2026, 12, 11, (i) => (i < 60 ? -5 : 2)));
  const h = new PriceHistory();
  h.record(store, noon(2026, 12, 11));
  const [e] = h.toJSON();
  assert.equal(e.negative, 60);
  assert.ok(e.avg < 0);
  assert.equal(e.noLevel, 96, 'heute gibt es bei Mittel <= 0 keine Stufe');
  assert.equal(LEVELS.reduce((a, l) => a + e.levels[l], 0), 0);
});

test('Zeitumstellung: Tage mit 92 und 100 Slots zählen vollständig', () => {
  const spring = daySlots(2027, 3, 28, () => 20); // 23 Stunden
  const autumn = daySlots(2026, 10, 25, () => 20); // 25 Stunden
  assert.equal(spring.length, 92);
  assert.equal(autumn.length, 100);
  const h = new PriceHistory();
  h.record(storeWith(spring), noon(2027, 3, 28));
  h.record(storeWith(autumn), noon(2026, 10, 25));
  assert.deepEqual(h.toJSON().map((d) => d.n), [100, 92]);
});

test('Gestern, heute, morgen in einem Zug; Reihenfolge nach Datum', () => {
  const store = storeWith(
    daySlots(2026, 12, 8, () => 20), daySlots(2026, 12, 9, () => 21), daySlots(2026, 12, 10, () => 22),
  );
  const h = new PriceHistory();
  assert.equal(h.recordAround(store, noon(2026, 12, 9)), true);
  assert.deepEqual(h.toJSON().map((d) => d.date), ['2026-12-08', '2026-12-09', '2026-12-10']);
  assert.equal(h.recordAround(store, noon(2026, 12, 9)), false, 'zweiter Lauf ohne neue Daten ändert nichts');
});

test('Speichern und Laden; Obergrenze von 400 Tagen, die ältesten fallen weg', () => {
  const h = new PriceHistory();
  for (let i = 0; i < MAX_DAYS + 5; i++) {
    const day = new Date(Date.UTC(2026, 0, 1) + i * 86400000);
    h.days.set(day.toISOString().slice(0, 10), { date: day.toISOString().slice(0, 10), avg: 20, min: 10, max: 30, n: 96 });
  }
  const store = storeWith(daySlots(2027, 3, 1, () => 20));
  h.record(store, noon(2027, 3, 1));
  const arr = h.toJSON();
  assert.equal(arr.length, MAX_DAYS);
  assert.equal(arr[arr.length - 1].date, '2027-03-01');
  const back = PriceHistory.fromJSON(JSON.parse(JSON.stringify(arr)));
  assert.deepEqual(back.toJSON(), arr);
  assert.deepEqual(PriceHistory.fromJSON(null).toJSON(), []);
  assert.deepEqual(PriceHistory.fromJSON([{ date: 5 }, null, { date: '2026-01-01', avg: 'x' }]).toJSON(), [], 'kaputte Einträge werden ignoriert');
});
