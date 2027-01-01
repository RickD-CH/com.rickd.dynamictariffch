'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { translate } = require('../lib/ems/reasons');
const { decideBattery, effectiveTarget } = require('../lib/ems/planner/battery');
const { selectCheapest, selectExpensive } = require('../lib/ems/planner/slots');
const { sumKwh } = require('../lib/ems/PvFeed');
const { fromLocal } = require('../lib/time');

const Q = 15 * 60 * 1000;
const day0 = fromLocal(2026, 11, 10, 0, 0).getTime();
const at = (h, m = 0) => day0 + (h * 60 + m) * 60 * 1000;

/** 96 Viertelstunden: Nacht 02-06 billig (15 Rp.), Tag 25, Abend 17-21 teuer (40). */
function dayPrices(from = day0) {
  const slots = [];
  for (let i = 0; i < 96; i += 1) {
    const h = i / 4;
    let price = 25;
    if (h >= 2 && h < 6) price = 15;
    if (h >= 17 && h < 21) price = 40;
    slots.push({ start: from + i * Q, end: from + (i + 1) * Q, price });
  }
  return slots;
}

const cfg = { capacityKwh: 13.8, targetSoc: 90, chargePowerKw: 5, reserveHours: 6, solarLimitKwh: 16 };

test('ohne Preise: normal', () => {
  const r = decideBattery({ cfg, soc: 50, slots: [], nowMs: at(3) });
  assert.equal(r.mode, 'normal');
});

test('SoC unbekannt: normal', () => {
  const r = decideBattery({ cfg, soc: null, slots: dayPrices(), nowMs: at(3) });
  assert.equal(r.mode, 'normal');
});

test('nachts im billigsten Slot: laden', () => {
  const slots = [...dayPrices(), ...dayPrices(day0 + 96 * Q)];
  // 50 % -> 90 % = 5.5 kWh = 1.1 h = 5 Viertelstunden, alle im Fenster 02:00-06:00
  const r = decideBattery({ cfg, soc: 50, slots, solarKwh: 3, nowMs: at(3, 5) });
  assert.equal(r.mode, 'charge');
  assert.ok(r.chargeSlots.length >= 5 && r.chargeSlots.length <= 6);
  assert.ok(r.chargeSlots.every((s) => s.start >= at(2) && s.start < at(6)));
});

test('Mittag, nicht im billigen Fenster: halten oder normal, nicht laden', () => {
  const slots = [...dayPrices(), ...dayPrices(day0 + 96 * Q)];
  const r = decideBattery({ cfg, soc: 50, slots, solarKwh: 3, nowMs: at(12) });
  assert.notEqual(r.mode, 'charge');
});

test('Reserve: in den teuersten Slots Entladung erlaubt, sonst halten', () => {
  const slots = [...dayPrices(), ...dayPrices(day0 + 96 * Q)];
  const c4 = { ...cfg, reserveHours: 4 };
  const cheap = decideBattery({ cfg: c4, soc: 90, slots, solarKwh: 3, nowMs: at(10) });
  assert.equal(cheap.mode, 'hold');
  const peak = decideBattery({ cfg: c4, soc: 90, slots, solarKwh: 3, nowMs: at(18) });
  assert.equal(peak.mode, 'normal');
  assert.equal(peak.reserveSlots.length, 16);
});

test('Solar-Tor hart: Prognose >= Schwelle blockiert das Netzladen', () => {
  const slots = [...dayPrices(), ...dayPrices(day0 + 96 * Q)];
  const r = decideBattery({ cfg, soc: 40, slots, solarKwh: 16.1, nowMs: at(3) });
  assert.notEqual(r.mode, 'charge');
  assert.match(r.reason, /kein Netzladen/);
});

test('Solar-Tor veraltet (null): bleibt offen', () => {
  const slots = [...dayPrices(), ...dayPrices(day0 + 96 * Q)];
  const r = decideBattery({ cfg, soc: 40, slots, solarKwh: null, nowMs: at(3) });
  assert.equal(r.mode, 'charge');
});

test('weicher Solar-Tor: Ziel sinkt linear zwischen min und Schwelle', () => {
  const c = { targetSoc: 90, targetSocMin: 50, solarMinKwh: 4, solarLimitKwh: 16 };
  assert.equal(effectiveTarget(c, 3).target, 90);
  assert.equal(effectiveTarget(c, 4).target, 90);
  assert.equal(effectiveTarget(c, 10).target, 70);
  assert.equal(effectiveTarget(c, 15.9).target, 50);
  assert.equal(effectiveTarget(c, 16).blocked, true);
  // ohne solarMinKwh: harter Solar-Tor, kein Übergang
  assert.equal(effectiveTarget({ ...c, solarMinKwh: 0 }, 10).target, 90);
});

test('weicher Solar-Tor senkt die Ladung: weniger Slots bei mehr Sonne', () => {
  const slots = [...dayPrices(), ...dayPrices(day0 + 96 * Q)];
  const soft = { ...cfg, solarMinKwh: 4 };
  const low = decideBattery({ cfg: soft, soc: 50, slots, solarKwh: 3, nowMs: at(3) });
  const mid = decideBattery({ cfg: soft, soc: 50, slots, solarKwh: 10, nowMs: at(3) });
  assert.ok(mid.chargeSlots.length < low.chargeSlots.length);
  assert.equal(mid.targetEff, 70);
});

test('begonnener Ladeslot wird zu Ende geladen (commitSlot)', () => {
  const slots = [...dayPrices(), ...dayPrices(day0 + 96 * Q)];
  const nowMs = at(3, 5);
  const first = decideBattery({ cfg, soc: 88, slots, solarKwh: 3, nowMs });
  // 88 % -> 90 % = 0.28 kWh: ein Slot genügt; Auswahl kann den aktuellen verlassen,
  // aber nach "charge" im selben Slot bleibt es bei charge
  const prev = { mode: 'charge', slotStart: at(3) };
  const again = decideBattery({ cfg, soc: 89, slots, solarKwh: 3, prev, nowMs });
  assert.equal(again.mode, 'charge');
  const off = decideBattery({ cfg: { ...cfg, commitSlot: false }, soc: 89, slots, solarKwh: 3, prev, nowMs });
  assert.ok(['charge', 'hold', 'normal'].includes(off.mode));
  assert.ok(first);
});

test('Ziel erreicht: nicht mehr laden', () => {
  const slots = [...dayPrices(), ...dayPrices(day0 + 96 * Q)];
  const r = decideBattery({ cfg, soc: 90, slots, solarKwh: 3, prev: { mode: 'charge', slotStart: at(3) }, nowMs: at(3, 5) });
  assert.notEqual(r.mode, 'charge');
});

test('Auswahl: billigste und teuerste Slots, früher bei Gleichstand', () => {
  const s = [0, 1, 2, 3].map((i) => ({ start: i * Q, end: (i + 1) * Q, price: i === 2 ? 5 : 10 }));
  assert.deepEqual([...selectCheapest(s, 0.5)].sort(), [Q * 0, Q * 2].sort());
  assert.deepEqual([...selectExpensive(s, 0.5)].sort(), [0, Q].sort());
});

test('sumKwh: Slots mit Ende im Fenster', () => {
  const slots = [{ end: 1000, kw: 2, h: 0.5 }, { end: 2000, kw: 4, h: 0.5 }, { end: 3000, kw: 6, h: 0.5 }];
  assert.equal(sumKwh(slots, 1000, 3000), 5);
});

// ---------------------------------------------------------------- Notstrom-Reserve

test('Notstrom-Reserve: unter dem Ziel laden (egal zu welchem Preis), überstimmt den Fahrplan', () => {
  const c = { ...cfg, backupReserve: { active: true, soc: 60 } };
  const r = decideBattery({ cfg: c, soc: 40, slots: dayPrices(), nowMs: at(19) }); // 19 Uhr: sonst teure Zeit -> entladen
  assert.equal(r.mode, 'charge');
  assert.equal(r.targetEff, 60);
  assert.match(r.reason, /Notstrom-Reserve.*60/);
  assert.equal(r.backupReserve, true);
});

test('Notstrom-Reserve: untere Grenze, darüber gilt die normale Planung (ab 0.9.8)', () => {
  for (const reserveMode of ['fixed', 'auto']) {
    const c = { ...cfg, reserveMode, backupReserve: { active: true, soc: 60 } };
    const at60 = decideBattery({ cfg: c, soc: 60, slots: dayPrices(), nowMs: at(19) });
    assert.equal(at60.mode, 'hold', reserveMode);
    assert.match(at60.reason, /60 %/);
    const above = decideBattery({ cfg: c, soc: 80, slots: dayPrices(), nowMs: at(19) });
    assert.equal(above.mode, 'normal', `${reserveMode}: teure Zeit, über der Reserve wird entladen`);
    assert.equal(above.backupReserve, true);
  }
  // die eigene untere Grenze liegt höher: sie bleibt massgebend
  const own = decideBattery({ cfg: { ...cfg, floorSoc: 30, backupReserve: { active: true, soc: 20 } }, soc: 30, slots: dayPrices(), nowMs: at(19) });
  assert.equal(own.mode, 'hold');
  assert.match(own.reason, /unterer Ladestand 30 %/);
});

test('Notstrom-Reserve: einmal erreicht, lösen kleine Verluste kein teures Nachladen aus', () => {
  const c = { ...cfg, reserveMode: 'auto', backupReserve: { active: true, soc: 20 } };
  const run = (soc, prev) => decideBattery({
    cfg: c, soc, slots: dayPrices(), nowMs: at(19), prev,
  });
  assert.equal(run(19, null).mode, 'charge', 'beim Einschalten bis zur Reserve laden');
  assert.equal(run(19, { mode: 'normal', reserve: false }).mode, 'charge');
  assert.equal(run(19, { mode: 'hold', reserve: true }).mode, 'hold');
  assert.equal(run(19, { mode: 'normal', reserve: true }).mode, 'hold', 'beim Entladen knapp darunter: halten');
  assert.equal(run(16, { mode: 'hold', reserve: true }).mode, 'hold', 'Verlust beim Halten: noch nicht nachladen');
  const low = run(15, { mode: 'hold', reserve: true });
  assert.deepEqual([low.mode, low.targetEff, low.refill], ['charge', 20, true]);
  assert.equal(run(19, {
    mode: 'charge', reserve: true, refill: true, target: 20,
  }).mode, 'charge', 'begonnenes Nachladen läuft bis zur Reserve');
  assert.equal(run(19, { mode: 'charge', reserve: true, target: 19 }).mode, 'hold', 'ein Laden nach Plan wird nicht teuer verlängert');
  // kleine Reserve: höchstens ein Viertel darunter
  const small = (soc) => decideBattery({
    cfg: { ...c, floorSoc: 5, backupReserve: { active: true, soc: 8 } }, soc, slots: dayPrices(), nowMs: at(19), prev: { mode: 'hold', reserve: true },
  }).mode;
  assert.deepEqual([small(7), small(6)], ['hold', 'charge']);
  // eben nachgeladen: das eine Prozent darüber nicht gleich wieder als Puffer entladen; eine begonnene Entladung läuft bis zur Reserve
  const buffer = (soc, prev) => decideBattery({
    cfg: { ...c, capacityKwh: 13.8, bufferPct: 9 }, soc, slots: dayPrices(), nowMs: at(19), prev, pvKwAt: (t) => (t >= at(22) ? 5 : 0), loadKwAt: () => 1.5,
  }).mode;
  assert.equal(buffer(22, { mode: 'charge', reserve: true, refill: true, target: 20 }), 'hold');
  assert.equal(buffer(21, { mode: 'normal', reserve: true, buffer: true }), 'normal');
  assert.equal(buffer(26, { mode: 'hold', reserve: true }), 'normal');
});

test('Grund beim Halten: Puffer, Notstrom-Reserve oder unterer Ladestand, in allen Sprachen', () => {
  const why = (soc, active, prev = { mode: 'hold', atReserve: true, reserve: active }) => decideBattery({
    cfg: {
      // Mindestspanne 12 Rp.: um 01:00 (25 Rp.) lohnt es sich nicht, den Puffer zu entladen
      ...cfg, reserveMode: 'auto', floorSoc: 10, bufferPct: 9, minSpreadRp: 12, backupReserve: { active, soc: 20 },
    },
    soc, slots: dayPrices(), nowMs: at(1), prev, pvKwAt: () => 0, loadKwAt: () => 1.5,
  }).reason;
  assert.equal(why(19, false), 'Puffer erreicht (19 %), nächstes Laden um 02:00');
  assert.equal(why(10, false), 'unterer Ladestand erreicht (10 %), nächstes Laden um 02:00');
  assert.equal(why(20, true), 'Notstrom-Reserve erreicht (20 %), nächstes Laden um 02:00');
  for (const lang of ['en', 'fr', 'it']) {
    for (const text of [why(19, false), why(10, false), why(20, true), 'Puffer erreicht (19 %)', 'teure Zeit: entladen (Rest bis 19 %)']) {
      assert.doesNotMatch(translate(text, lang), /erreicht|nächstes|Rest bis|teure/, `${lang}: ${text}`);
    }
  }
});

test('Notstrom-Reserve: der Puffer kommt nicht obendrauf, es gilt der höhere Wert', () => {
  const run = (soc, reserve, floorSoc = 10) => decideBattery({
    cfg: {
      ...cfg, reserveMode: 'auto', floorSoc, bufferPct: 9, minSpreadRp: 12, backupReserve: { active: reserve !== null, soc: reserve },
    },
    soc, slots: dayPrices(), nowMs: at(20), prev: { mode: 'normal', reserve: reserve !== null }, pvKwAt: () => 0, loadKwAt: () => 1.5,
  });
  assert.equal(run(24, 20).mode, 'normal', 'über 20 % wird in der teuren Zeit entladen');
  assert.deepEqual([run(20, 20).mode, run(20, 20).reason], ['hold', 'Notstrom-Reserve erreicht (20 %)']);
  assert.equal(run(54, 50).mode, 'normal', 'Reserve 50 %: bis 50 %, nicht bis 59 %');
  assert.equal(run(50, 50).mode, 'hold');
  // Untergrenze plus Puffer (19 %) liegt über der Reserve: der Puffer bleibt
  assert.equal(run(19, 15).reason, 'Puffer erreicht (19 %)');
  assert.equal(run(39, 20, 30).reason, 'Puffer erreicht (39 %)');
  assert.equal(run(19, null).reason, 'Puffer erreicht (19 %)', 'ohne Reserve wie bisher');
});

test('Notstrom-Reserve: nur ein Minimum, über der Reserve entscheidet die App gleich wie ohne', () => {
  for (const reserveMode of ['fixed', 'auto']) {
    for (const soc of [45, 60, 89]) {
      for (let h = 0; h < 24; h += 1) {
        const run = (active) => decideBattery({
          // eigene Untergrenze plus Puffer = Reserve: dann muss alles gleich sein
          cfg: { ...cfg, reserveMode, floorSoc: active ? 10 : 20, bufferPct: 0, backupReserve: { active, soc: 20 } }, soc, slots: dayPrices(), nowMs: at(h), pvKwAt: () => 0, loadKwAt: () => 1.5,
        });
        const [on, off] = [run(true), run(false)];
        assert.deepEqual([on.mode, on.targetEff, on.chargeSlots, on.reserveSlots], [off.mode, off.targetEff, off.chargeSlots, off.reserveSlots], `${reserveMode} ${soc} % ${h} Uhr`);
      }
    }
  }
});

test('Notstrom-Reserve: ohne Preise und mit 100 %', () => {
  const c = { ...cfg, backupReserve: { active: true, soc: 20 } };
  assert.equal(decideBattery({ cfg: c, soc: 20, slots: [], nowMs: at(19) }).mode, 'hold', 'ohne Preise nie tiefer');
  for (const reserveMode of ['fixed', 'auto']) {
    const full = { ...cfg, reserveMode, targetSoc: 90, backupReserve: { active: true, soc: 100 } };
    const r = decideBattery({ cfg: full, soc: 95, slots: dayPrices(), nowMs: at(19) });
    assert.deepEqual([r.mode, r.targetEff], ['charge', 100], 'auch über das Lade-Ziel hinaus');
    assert.equal(decideBattery({ cfg: full, soc: 100, slots: dayPrices(), nowMs: at(19) }).mode, 'hold');
  }
});

test('Notstrom-Reserve: einen Tag durchgespielt, nie tiefer als die Reserve und kein ständiges Umschalten', () => {
  const play = (active) => {
    const c = {
      ...cfg, reserveMode: 'auto', capacityKwh: 13.8, chargePowerKw: 5, floorSoc: 10, bufferPct: 9, backupReserve: { active, soc: 20 },
    };
    let soc = 70; let prev = null; let changes = 0; let min = 100; let out = 0;
    for (let now = at(8); now < at(24); now += 5 * 60000) {
      const r = decideBattery({
        cfg: c, soc: Math.round(soc), slots: dayPrices(), nowMs: now, prev, pvKwAt: () => 0, loadKwAt: () => 1.5,
      });
      if (prev && prev.mode !== r.mode) changes += 1;
      prev = {
        mode: r.mode, slotStart: Math.floor(now / 900000) * 900000, target: Number.isFinite(r.targetEff) ? r.targetEff : null, atReserve: !!r.atReserve, buffer: !!r.buffer, reserve: !!r.backupReserve, refill: !!r.refill,
      };
      const kwh = r.mode === 'normal' ? -1.5 / 12 : (r.mode === 'charge' ? 5 / 12 : -0.003);
      if (r.mode === 'normal') out -= kwh;
      soc += (kwh / 13.8) * 100;
      min = Math.min(min, soc);
    }
    return { min, changes, out };
  };
  const on = play(true);
  const off = play(false);
  assert.ok(on.min >= 18, `tiefster Stand ${on.min.toFixed(1)} %`);
  assert.ok(off.min < on.min, 'ohne Reserve geht es tiefer');
  assert.ok(on.out > 3, `es wird weiter entladen (${on.out.toFixed(1)} kWh)`);
  assert.ok(on.changes <= off.changes + 3, `${on.changes} statt ${off.changes} Wechsel`);
});

test('Notstrom-Reserve: aus = normale Planung (Fahrplan oder feste Reserve) läuft wie bisher', () => {
  const c = { ...cfg, backupReserve: { active: false, soc: 60 } };
  const r = decideBattery({ cfg: c, soc: 40, slots: dayPrices(), nowMs: at(19) });
  assert.equal(r.mode, 'normal', 'teure Abendstunde, Reserve aus: normal entladen wie ohne das Feld');
  assert.equal(r.backupReserve, undefined);
});

test('Notstrom-Reserve: wirkt auch im Fahrplan-Modus (reserveMode auto)', () => {
  const c = { ...cfg, reserveMode: 'auto', backupReserve: { active: true, soc: 50 } };
  const r = decideBattery({ cfg: c, soc: 20, slots: dayPrices(), nowMs: at(19) });
  assert.equal(r.mode, 'charge');
  assert.equal(r.targetEff, 50);
});
