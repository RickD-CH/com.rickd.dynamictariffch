'use strict';

// Ladeprotokoll: Aufteilung Netz / Sonne / Batterie, Kosten, Beginn und Ende eines Vorgangs

const test = require('node:test');
const assert = require('node:assert/strict');
const { ChargeLog, splitPower, KEEP } = require('../lib/ems/ChargeLog');

const T0 = 1_800_000_000_000;
const MIN = 60 * 1000;
const memStore = () => {
  const m = new Map();
  return { get: (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), set: (k, v) => m.set(k, JSON.stringify(v)) };
};

/** minutes Minuten lang jede Minute ein Lauf mit denselben Werten. */
function run(log, from, minutes, v) {
  for (let m = from; m <= from + minutes; m += 1) {
    log.record({ nowMs: T0 + m * MIN, connected: true, powerW: 6000, gridW: 0, batteryW: 0, priceRp: 20, feedInRp: 10, planned: !!(v && v.goalAt), ...v });
  }
}

test('Aufteilung: Netzbezug zuerst, dann Batterie, der Rest ist Sonne', () => {
  assert.deepEqual(splitPower(6000, 2000, -1000), { p: 6000, grid: 2000, bat: 1000, pv: 3000, unk: 0 });
  assert.deepEqual(splitPower(6000, 9000, 0), { p: 6000, grid: 6000, bat: 0, pv: 0, unk: 0 }, 'nie mehr als das Auto zieht');
  assert.deepEqual(splitPower(6000, -500, 1500), { p: 6000, grid: 0, bat: 0, pv: 6000, unk: 0 }, 'Einspeisung und Batterie lädt: alles Sonne');
  assert.equal(splitPower(6000, null, 0).unk, 6000, 'ohne Netzmessung nicht als Sonne zählen');
});

test('Ein Vorgang vom Anstecken bis zum Abstecken: kWh, Solaranteil, Netzkosten und entgangene Vergütung', () => {
  const done = [];
  const log = new ChargeLog({ onFinished: (s) => done.push(s) });
  run(log, 0, 60, { gridW: 2000 }); // eine Stunde 6 kW, davon 2 kW aus dem Netz
  assert.equal(log.active, true);
  log.record({ nowMs: T0 + 60 * MIN, connected: false, powerW: 0, gridW: 0, batteryW: 0 });
  assert.equal(done.length, 1);
  const s = done[0];
  assert.equal(s.kwh, 6);
  assert.equal(s.grid, 2);
  assert.equal(s.pv, 4);
  assert.equal(s.solarPct, 67);
  assert.equal(s.chf, 0.4, '2 kWh zu 20 Rp.');
  assert.equal(s.feedChf, 0.4, '4 kWh zu 10 Rp.');
  assert.equal(s.end - s.start, 60 * MIN);
  assert.equal(log.active, false);
});

test('Nur angesteckt ohne Laden gibt keinen Eintrag, ohne Preis zählt die Netzenergie als unbewertet', () => {
  const done = [];
  const log = new ChargeLog({ onFinished: (s) => done.push(s) });
  run(log, 0, 5, { powerW: 0 });
  log.record({ nowMs: T0 + 6 * MIN, connected: false, powerW: 0 });
  assert.equal(done.length, 0);
  run(log, 10, 60, { gridW: 6000, priceRp: null });
  log.record({ nowMs: T0 + 70 * MIN, connected: false, powerW: 6000, gridW: 6000, priceRp: null });
  assert.equal(done[0].chf, 0);
  assert.ok(done[0].noPrice > 5.9, 'die Netzenergie ohne Preis ist ausgewiesen');
});

test('Neustart der App: der laufende Vorgang läuft weiter, die Lücke wird nicht hochgerechnet; nicht lesbare Wallbox beendet nichts', () => {
  const store = memStore();
  const a = new ChargeLog({ store });
  run(a, 0, 30, {});
  const b = new ChargeLog({ store });
  assert.equal(b.active, true);
  b.record({ nowMs: T0 + 31 * MIN, read: false, connected: false, powerW: 0 });
  assert.equal(b.active, true, 'nicht lesbar ist nicht abgesteckt');
  run(b, 150, 10, {}); // zwei Stunden ohne Lauf
  const v = b.state(T0 + 160 * MIN).current;
  assert.equal(v.kwh, 4.6, '30 min davor, höchstens 6 min für die Lücke, 10 min danach zu 6 kW');
  b.record({ nowMs: T0 + 161 * MIN, connected: false, powerW: 0 });
  assert.equal(new ChargeLog({ store }).state(T0).sessions.length, 1, 'beendet und gespeichert');
});

test('Es bleiben höchstens die letzten Vorgänge', () => {
  const log = new ChargeLog();
  for (let n = 0; n < KEEP + 5; n += 1) {
    run(log, n * 10, 2, {});
    log.record({ nowMs: T0 + (n * 10 + 3) * MIN, connected: false, powerW: 0, gridW: 0 });
  }
  assert.equal(log.sessions.length, KEEP);
  assert.equal(log.state(T0, 3).sessions.length, 3);
  assert.ok(log.state(T0, 3).sessions[0].start > log.state(T0, 3).sessions[1].start, 'neueste zuerst');
});

// ---------------------------------------------------------------- im Regler verdrahtet

const { EmsRunner } = require('../lib/ems/EmsRunner');
const { normalizeConfig } = require('../lib/ems/Config');

test('Regler: das Protokoll läuft auch ohne EMS-Steuerung der Wallbox und prüft bei angestecktem Auto alle 30 s', async () => {
  let connected = true;
  const done = [];
  const store = memStore();
  const cfg = normalizeConfig({ enabled: true, charger: { id: 'wb', enabled: false } });
  const runner = new EmsRunner({
    getConfig: () => cfg,
    prices: { fetchedAt: T0, refresh: async () => {}, getSlots: () => [{ start: Math.floor(T0 / 900000) * 900000, price: 30 }] },
    pv: { fetchedAt: T0, refresh: async () => {}, remainingTodayKwh: () => null, forecastKwh: () => null, kwAt: () => null, rawKwAt: () => null, isStale: () => true },
    inputs: {
      chargerInputs: async () => ({
        gridW: 4000, houseW: 4000, pvW: 0, batterySoc: 50, batteryW: 0, chargerRead: true, chargerConnected: connected, chargerPowerW: connected ? 4000 : 0,
      }),
    },
    shadowLog: { record: () => {} },
    store,
    onChargeFinished: (s) => done.push(s),
  });
  assert.equal(await runner.tickCharger(T0), 30 * 1000);
  await runner.tickCharger(T0 + 30 * 1000);
  assert.equal(runner.chargeLog.active, true);
  await runner.tickCharger(T0 + 3 * MIN);
  connected = false;
  await runner.tickCharger(T0 + 4 * MIN);
  assert.equal(done.length, 1);
  assert.equal(done[0].solarPct, 0, 'alles aus dem Netz');
  assert.ok(done[0].kwh > 0.2);
});

test('Ladebericht kommt bei erreichtem Ziel, ein späteres Laden ist ein neuer Vorgang, Abstecken danach meldet nichts mehr', () => {
  const done = [];
  const log = new ChargeLog({ onFinished: (s) => done.push(s) });
  run(log, 0, 60); // 1 h mit 6 kW = 6 kWh
  run(log, 61, 3, { powerW: 0, targetReached: true });
  assert.equal(done.length, 0, 'erst nach 5 Minuten ohne Leistung');
  run(log, 65, 1, { powerW: 0, targetReached: true });
  assert.equal(done.length, 1);
  assert.ok(done[0].kwh >= 6 && done[0].kwh < 6.1, 'die Minute des Auslaufens zählt noch mit');
  assert.equal(done[0].end, T0 + 60 * MIN, 'Ende = letzte Ladeleistung');
  run(log, 67, 30, { powerW: 0, targetReached: true });
  log.record({ nowMs: T0 + 98 * MIN, connected: false, powerW: 0, gridW: 0, batteryW: 0 });
  assert.equal(done.length, 1, 'kein leerer zweiter Bericht beim Abstecken');
  run(log, 200, 30); // am Mittag mit Überschuss nochmals 3 kWh
  log.record({ nowMs: T0 + 231 * MIN, connected: false, powerW: 0, gridW: 0, batteryW: 0 });
  assert.equal(done.length, 2);
  assert.ok(done[1].kwh >= 2.9 && done[1].kwh <= 3.1);
});

test('Ladebericht ohne Ziel: nach 30 Minuten ohne Ladeleistung; kurze Pausen (Wolken) beenden nichts', () => {
  const done = [];
  const log = new ChargeLog({ onFinished: (s) => done.push(s) });
  run(log, 0, 30);
  run(log, 31, 20, { powerW: 0 });
  run(log, 52, 10);
  assert.equal(done.length, 0, '20 Minuten Pause: noch derselbe Vorgang');
  run(log, 63, 31, { powerW: 0 });
  assert.equal(done.length, 1);
  assert.equal(done[0].end, T0 + 62 * MIN);
  const keep = new ChargeLog({ onFinished: (s) => done.push(s) });
  run(keep, 0, 3, { powerW: 600 }); // 0.03 kWh
  run(keep, 4, 60, { powerW: 0 });
  assert.equal(done.length, 1, 'unter 0.1 kWh gibt es nie einen Bericht');
});

test('Sonne nie mehr als die Anlage liefert: nachts ohne PV ist der Rest Netz (Messunschärfe beim Anstecken)', () => {
  assert.deepEqual(splitPower(3700, 0, -544, 0), { p: 3700, grid: 3156, bat: 544, pv: 0, unk: 0 }, 'PV 0 W: nichts davon ist Sonne');
  assert.deepEqual(splitPower(6000, 2000, 0, 5000), { p: 6000, grid: 2000, bat: 0, pv: 4000, unk: 0 }, 'Mittag: PV reicht, keine Änderung');
  assert.deepEqual(splitPower(6000, 0, 0, 1000), { p: 6000, grid: 5000, bat: 0, pv: 1000, unk: 0 }, 'schwache PV: höchstens 1 kW Sonne');
  assert.equal(splitPower(6000, 0, 0, null).pv, 6000, 'PV nicht lesbar: wie bisher');
  assert.equal(splitPower(6000, null, 0, 0).unk, 6000, 'ohne Netzmessung bleibt es unbekannt');
  const done = [];
  const log = new ChargeLog({ onFinished: (s) => done.push(s) });
  run(log, 0, 60, { gridW: 0, pvW: 0 }); // Zählerwert hinkt, PV steht bei 0
  log.record({ nowMs: T0 + 61 * MIN, connected: false, powerW: 0, gridW: 0, batteryW: 0 });
  assert.equal(done[0].solarPct, 0);
  assert.equal(done[0].pv, 0);
  assert.ok(done[0].grid >= 6 && done[0].grid < 6.2);
});

test('Bericht: Ladedauer, Durchschnittspreis und Ladestand von/bis', () => {
  const done = [];
  const log = new ChargeLog({ onFinished: (s) => done.push(s) });
  run(log, 0, 10, { powerW: 0, socPct: 62 }); // 10 Minuten nur angesteckt
  run(log, 11, 30, { gridW: 6000, socPct: 70 }); // 30 Minuten laden mit 6 kW zu 20 Rp.
  run(log, 42, 20, { powerW: 0, socPct: 80 }); // danach Pause
  log.record({ nowMs: T0 + 63 * MIN, connected: false, powerW: 0, gridW: 0, batteryW: 0 });
  const s = done[0];
  assert.ok(s.chargeMin >= 30 && s.chargeMin <= 32, 'nur die Zeit mit Leistung: ' + s.chargeMin);
  assert.equal(s.start, T0 + 11 * MIN, 'Beginn = erstes Laden, nicht das Anstecken');
  assert.equal(s.end, T0 + 41 * MIN, 'Ende = letztes Laden, nicht das Abstecken 22 Minuten später');
  assert.equal(s.avgRp, 20);
  assert.equal(s.socFrom, 62);
  assert.equal(s.socTo, 80);
  const none = new ChargeLog({ onFinished: (x) => done.push(x) });
  run(none, 0, 30);
  none.record({ nowMs: T0 + 31 * MIN, connected: false, powerW: 0, gridW: 0, batteryW: 0 });
  const t = done[done.length - 1];
  assert.equal(t.socFrom, null, 'ohne Ladestand');
  assert.equal(t.avgRp, null, 'ohne Netzenergie kein Durchschnittspreis');
});

// ---------------------------------------------------------------- geplante Pausen (0.9.7, Befund Nacht 29.12.2026: zwei Berichte für eine Ladung)

const H = 60 * MIN;

test('Geplante Pause: solange der Plan bis zur Abfahrt weiterladen will, bleibt es ein Vorgang', () => {
  const done = [];
  const log = new ChargeLog({ onFinished: (s) => done.push(s) });
  const goalAt = T0 + 10 * H;
  run(log, 0, 100, { powerW: 0, goalAt }); // angesteckt, wartet auf die günstige Zeit
  run(log, 101, 30, { gridW: 6000, goalAt });
  run(log, 132, 90, { powerW: 0, goalAt });
  assert.equal(done.length, 0, '90 Minuten geplante Pause beenden nichts');
  run(log, 223, 60, { gridW: 6000, goalAt });
  run(log, 284, 10, { powerW: 0, targetReached: true });
  assert.equal(done.length, 1, 'ein Bericht, sobald das Ziel erreicht ist');
  assert.equal(done[0].start, T0 + 101 * MIN);
  assert.equal(done[0].end, T0 + 283 * MIN);
  assert.ok(done[0].kwh > 8.9 && done[0].kwh < 9.3, String(done[0].kwh));
  assert.equal(done[0].avgRp, 20);
});

test('Ziel nicht erreicht: der Bericht kommt nach der Abfahrtszeit, auch wenn der Plan schon die nächste Abfahrt nennt', () => {
  const done = [];
  const log = new ChargeLog({ onFinished: (s) => done.push(s) });
  const first = T0 + 3 * H;
  const next = first + 24 * H;
  run(log, 0, 60, { goalAt: first });
  run(log, 61, 118, { powerW: 0, goalAt: first });
  assert.equal(done.length, 0, 'vor der Abfahrt offen');
  run(log, 180, 1, { powerW: 0, goalAt: next });
  assert.equal(done.length, 1);
  assert.equal(done[0].end, T0 + 60 * MIN);
  // Das Auto bleibt angesteckt: die nächste Nacht ist ein eigener Vorgang, wieder mit Pause
  run(log, 182, 600, { powerW: 0, goalAt: next });
  run(log, 783, 30, { goalAt: next });
  run(log, 814, 60, { powerW: 0, goalAt: next });
  assert.equal(done.length, 1);
  run(log, 875, 30, { goalAt: next });
  run(log, 906, 6, { powerW: 0, targetReached: true });
  assert.equal(done.length, 2);
  assert.equal(done[1].start, T0 + 783 * MIN);
});

test('Lädt das Auto über die Abfahrt hinaus, gelten danach wieder die 30 Minuten', () => {
  const done = [];
  const log = new ChargeLog({ onFinished: (s) => done.push(s) });
  const first = T0 + H;
  run(log, 0, 59, { goalAt: first });
  run(log, 60, 20, { goalAt: first + 24 * H });
  run(log, 81, 28, { powerW: 0, goalAt: first + 24 * H });
  assert.equal(done.length, 0);
  run(log, 110, 2, { powerW: 0, goalAt: first + 24 * H });
  assert.equal(done.length, 1);
});

test('Ziel während der Pause gelöscht oder Abfahrt verschoben: es gilt der neue Stand', () => {
  const done = [];
  const log = new ChargeLog({ onFinished: (s) => done.push(s) });
  run(log, 0, 30, { goalAt: T0 + 2 * H });
  run(log, 31, 60, { powerW: 0, goalAt: T0 + 5 * H }); // später abfahren
  run(log, 92, 60, { powerW: 0, goalAt: T0 + 5 * H }); // über die alte Zeit hinaus
  assert.equal(done.length, 0);
  run(log, 153, 1, { powerW: 0, goalAt: null }); // kein Ziel mehr
  assert.equal(done.length, 1);
});

test('In der geplanten Pause ausgesteckt: ein Bericht, Ende = letztes Laden; ein Neustart ändert nichts', () => {
  const done = [];
  const store = memStore();
  const a = new ChargeLog({ store });
  run(a, 0, 30, { goalAt: T0 + 9 * H });
  run(a, 31, 20, { powerW: 0, goalAt: T0 + 9 * H });
  const b = new ChargeLog({ store, onFinished: (s) => done.push(s) });
  run(b, 52, 60, { powerW: 0, goalAt: T0 + 9 * H });
  assert.equal(done.length, 0);
  b.record({ nowMs: T0 + 113 * MIN, connected: false, powerW: 0, gridW: 0, batteryW: 0 });
  assert.equal(done.length, 1);
  assert.equal(done[0].start, T0);
  assert.equal(done[0].end, T0 + 30 * MIN);
});

test('Vorgang aus der Zeit vor 0.9.7 (ohne firstLoad) behält seinen Beginn', () => {
  const store = memStore();
  store.set('chargeSessions', { sessions: [], current: { start: T0 - H, last: T0, lastLoad: T0, kwh: 4, grid: 4, pv: 0, bat: 0, unk: 0, rp: 80, feedRp: 0, noPrice: 0, chargeMs: H } });
  const log = new ChargeLog({ store });
  run(log, 1, 5, {});
  assert.equal(log.state(T0 + 6 * MIN).current.start, T0 - H);
});

test('Sonne am Nachmittag und geplantes Netzladen in der Nacht: zwei Einträge, die Pausen der Nacht trennen nicht', () => {
  const done = [];
  const log = new ChargeLog({ onFinished: (s) => done.push(s) });
  const goalAt = T0 + 15 * H;
  run(log, 0, 60, { pvW: 7000, goalAt, planned: false }); // Sonne, der Plan will erst in der Nacht
  run(log, 61, 20, { powerW: 0, goalAt, planned: false }); // Wolke
  run(log, 82, 30, { pvW: 7000, goalAt, planned: false });
  run(log, 113, 31, { powerW: 0, goalAt, planned: false });
  assert.equal(done.length, 1, '30 Minuten nach der Sonne');
  assert.equal(done[0].solarPct, 100);
  assert.equal(done[0].avgRp, null);
  assert.equal(done[0].chf, 0);
  assert.equal(done[0].end, T0 + 112 * MIN);
  run(log, 145, 400, { powerW: 0, goalAt, planned: false });
  run(log, 546, 30, { gridW: 6000, goalAt });
  log.record({ nowMs: T0 + 577 * MIN, connected: true, powerW: 6000, gridW: 6000, batteryW: 0, priceRp: 20, goalAt, planned: false }); // Ende der Viertelstunde, Strom fliesst noch
  run(log, 578, 45, { powerW: 0, goalAt, planned: false });
  run(log, 624, 30, { gridW: 6000, goalAt });
  run(log, 655, 6, { powerW: 0, targetReached: true });
  assert.equal(done.length, 2);
  assert.equal(done[1].start, T0 + 546 * MIN);
  assert.equal(done[1].solarPct, 0);
  assert.equal(done[1].avgRp, 20);
});

test('Sonne in einer langen Pause des Netzladens ist ein eigener Eintrag, unter 30 Minuten Abstand gehört sie dazu', () => {
  const done = [];
  const log = new ChargeLog({ onFinished: (s) => done.push(s) });
  const goalAt = T0 + 20 * H;
  run(log, 0, 30, { gridW: 6000, goalAt });
  run(log, 31, 10, { powerW: 0, goalAt, planned: false });
  run(log, 42, 10, { pvW: 7000, goalAt, planned: false });
  run(log, 53, 200, { powerW: 0, goalAt, planned: false });
  assert.equal(done.length, 0, 'der Plan will noch laden');
  run(log, 254, 30, { pvW: 7000, goalAt, planned: false });
  assert.equal(done.length, 1);
  assert.equal(done[0].end, T0 + 52 * MIN);
  assert.ok(done[0].solarPct > 0 && done[0].solarPct < 50);
  run(log, 285, 31, { powerW: 0, goalAt, planned: false });
  assert.equal(done.length, 2);
  assert.equal(done[1].start, T0 + 254 * MIN);
  assert.equal(done[1].solarPct, 100);
  const total = done[0].kwh + done[1].kwh;
  assert.ok(total > 6.9 && total < 7.4, 'keine Energie doppelt oder verloren: ' + total);
});

/** Nacht auf den 29.12.2026 mit den echten Preisen: Laden 02:30–03:00, 03:30–04:45, 05:00–05:08. */
async function night(charger) {
  const start = Date.parse('2026-12-29T00:00:00+01:00');
  const rp = [24.2, 21.08, 19.09, 17.6, 23.28, 18.12, 16.2, 14.92, 18.27, 15.54, 14.34, 13.11, 16.67, 15.7, 13.12, 12.08, 15.1, 13.41, 14.71, 16.63, 14.82, 16.62, 20.04, 26.98, 23.74, 26.62, 31.13, 33.87, 31.1, 35.38];
  const slots = rp.map((price, n) => ({ start: start + n * 15 * MIN, end: start + (n + 1) * 15 * MIN, price }));
  const day = { on: true, time: '06:30', soc: 90 };
  const cfg = normalizeConfig({
    enabled: true,
    silent: false,
    charger: { id: 'wb', enabled: true, live: true, maxAmps: 16, phases: 3, ...charger },
    car: { deviceId: 'car', socCapability: 'measure_battery', capacityKwh: 54, schedule: { days: Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, day])), gridCharge: true } },
  });
  const done = [];
  let kwh = 0;
  let powerW = 0;
  const loads = [];
  const runner = new EmsRunner({
    getConfig: () => cfg,
    prices: {
      fetchedAt: start, refresh: async () => {}, getSlots: () => slots, range: (a, b) => slots.filter((s) => s.end > a && s.start < b),
    },
    pv: { fetchedAt: start, refresh: async () => {}, remainingTodayKwh: () => null, forecastKwh: () => null, kwAt: () => null, rawKwAt: () => null, isStale: () => true },
    inputs: {
      chargerInputs: async () => ({
        gridW: powerW + 500, houseW: 500 + powerW, pvW: 0, batterySoc: 50, batteryW: 0, chargerRead: true, chargerConnected: true, chargerPowerW: powerW, carSoc: 58.4 + ((kwh * 0.9) / 54) * 100,
      }),
    },
    shadowLog: { record: () => {} },
    store: memStore(),
    onChargeFinished: (s) => done.push(s),
  });
  for (let t = start; t < start + 7 * H; t += 30 * 1000) {
    await runner.tickCharger(t);
    const on = !!(runner.carCurrent && runner.carCurrent.wantOn); // die Wallbox folgt dem Plan
    if (on !== (powerW > 0)) loads.push(t);
    powerW = on ? 10000 : 0;
    kwh += (powerW * 30) / 3600 / 1000;
  }
  return { done, loads };
}

test('Regler, Nacht 29.12.2026: Pausen im Plan, trotzdem ein einziger Bericht mit Beginn, Ende und Durchschnittspreis', async () => {
  const { done, loads } = await night({});
  assert.ok(loads.length >= 4, 'die Nacht hat mindestens eine Pause');
  assert.equal(done.length, 1);
  assert.equal(done[0].start - loads[0] <= MIN, true);
  assert.ok(Math.abs(done[0].end - loads[loads.length - 1]) <= MIN);
  assert.ok(done[0].kwh > 18 && done[0].kwh < 20, String(done[0].kwh));
  assert.ok(done[0].avgRp > 13 && done[0].avgRp < 14.5, String(done[0].avgRp));
});

test('Regler: steuert die App die Wallbox nicht wirklich, zählt der gerechnete Plan nicht (30 Minuten wie bisher)', async () => {
  const { done } = await night({ live: false });
  assert.ok(done.length >= 2, String(done.length));
});
