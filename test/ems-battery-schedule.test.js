'use strict';

// Batterie-Fahrplan (reserveMode 'auto'): Ladung in die teuersten Viertelstunden bis zum nächsten Nachladen.
// Szenario mit den echten Werten vom 12./13.11.2026: Abend 33 bis 36 Rp., Nacht ab 11.9 Rp., Morgen bis 43 Rp.,
// Sonne 24.6 kWh am 13.11.

const test = require('node:test');
const assert = require('node:assert/strict');
const { planSchedule } = require('../lib/ems/planner/batterySchedule');
const { decideBattery } = require('../lib/ems/planner/battery');
const { normalizeConfig } = require('../lib/ems/Config');
const { fromLocal } = require('../lib/time');
const NIGHT_1129 = require('./fixtures/night-2026-11-29.json');
const NIGHT_1201 = require('./fixtures/night-2026-12-01.json');
const EVENING_1214 = require('./fixtures/evening-2026-12-14.json');

const Q = 900000;
const at = (d, h, m = 0) => fromLocal(2026, 11, d, h, m).getTime();
const P12 = {
  19: 36.3, 20: 35.3, 21: 33, 22: 28, 23: 25,
};
const P13 = [24.0, 21.6, 16.2, 13.5, 11.9, 14.8, 24.5, 38.8, 43.0, 38.8, 32.6, 26.8, 23.1, 17.5, 16.1, 23.4, 27.3, 34.7, 41.7, 43.7, 43.0, 35.3, 27.4, 25.0];
const PV13 = [0, 0, 0, 0, 0, 0, 0, 0, 0.3, 1.8, 3.1, 3.9, 4.0, 4.0, 3.5, 2.6, 1.3, 0, 0, 0, 0, 0, 0, 0];
const slots = [];
for (let h = 19; h < 24; h++) for (let q = 0; q < 4; q++) slots.push({ start: at(12, h, q * 15), end: at(12, h, q * 15) + Q, price: P12[h] });
for (let h = 0; h < 24; h++) for (let q = 0; q < 4; q++) slots.push({ start: at(13, h, q * 15), end: at(13, h, q * 15) + Q, price: P13[h] });
const pvKwAt = (t) => (t < at(13, 0) ? 0 : PV13[Math.floor((t - at(13, 0)) / 3600000)] || 0);
const c = {
  reserveMode: 'auto', capacityKwh: 13.8, targetSoc: 90, floorSoc: 10, chargePowerKw: 5, efficiency: 0.9, bridgeLoadKw: 1.3, minSpreadRp: 3,
};
const idx = (r, t) => r.slots.findIndex((s) => s.start === t);

test('Fahrplan: Abend entladen, nachts günstig nachladen, Morgen decken, Sonne füllt (statt Abend halten)', () => {
  const r = planSchedule({
    slots, nowMs: at(12, 19, 1), soc: 36, c, pvKwAt, feedInRp: 8,
  });
  assert.ok(r.discharge[idx(r, at(12, 20))] > 0, '20:00 zu 35 Rp.: entladen (das andere EMS hielt)');
  assert.ok(r.discharge[idx(r, at(12, 21))] > 0);
  assert.ok(r.charge[idx(r, at(13, 4))] > 0, 'nachts um 04:00 zu 11.9 Rp. nachladen');
  assert.equal(r.charge[idx(r, at(13, 5))], 0, '14.8 Rp. lohnt sich nach Verlust und Mindestspanne nicht');
  for (const h of [7, 8]) assert.ok(r.discharge[idx(r, at(13, h))] > 0, `${h}:00 teurer Morgen gedeckt`);
  assert.ok(r.slots.every((s, i) => r.charge[i] === 0 || s.price < 15), 'nur günstig nachladen');
  const socAt = (t) => (r.energy[idx(r, t)] / r.cap) * 100;
  assert.ok(socAt(at(13, 15, 45)) > 95, 'die Sonne füllt die Batterie bis am Nachmittag');
  assert.ok(Math.min(...r.energy) >= (10 / 100) * 13.8 - 0.01, 'nie unter der Untergrenze');
});

test('Fahrplan: ohne Preisunterschied kein Netzladen; leere Batterie und kein Nutzen = kein Plan', () => {
  const flat = slots.map((s) => ({ ...s, price: 20 }));
  const r = planSchedule({
    slots: flat, nowMs: at(12, 19, 1), soc: 50, c, pvKwAt: null,
  });
  assert.equal(r.charge.reduce((a, b) => a + b, 0), 0);
  assert.ok(r.discharge.reduce((a, b) => a + b, 0) > 0, 'vorhandene Ladung wird trotzdem genutzt');
});

test('decideBattery automatisch: Entscheid je Tageszeit mit verständlichem Grund', () => {
  const d = (nowMs, soc) => decideBattery({
    cfg: c, soc, slots, nowMs, pvKwAt, tz: 'Europe/Zurich', feedInRp: 8,
  });
  const evening = d(at(12, 20, 5), 33);
  assert.equal(evening.mode, 'normal');
  assert.equal(evening.reason, 'teure Zeit: entladen');
  const night = d(at(13, 2, 5), 10);
  assert.equal(night.mode, 'hold');
  assert.equal(night.reason, 'Reserve erreicht (10 %), nächstes Laden um 04:00');
  const charge = d(at(13, 4, 5), 10);
  assert.equal(charge.mode, 'charge');
  assert.match(charge.reason, /^günstig laden bis \d+ % für teure Zeit ab 0[5-7]:\d\d$/);
  assert.ok(charge.targetEff > 10 && charge.targetEff <= 90);
  const noon = d(at(13, 12, 5), 50);
  assert.equal(noon.mode, 'normal');
  assert.equal(noon.reason, 'Sonne deckt das Haus');
  assert.ok(evening.schedule.chargeKwh > 0);
  assert.ok(evening.schedule.dischargeAvg > evening.schedule.chargeAvg, 'entladen teurer als laden');
  assert.ok(evening.schedule.valueChf > 0);
});

test('Config: Fahrplan ist der neue Standard, feste Spitzenstunden bleiben wählbar', () => {
  assert.equal(normalizeConfig({}).battery.reserveMode, 'auto');
  assert.equal(normalizeConfig({ battery: { reserveMode: 'fixed' } }).battery.reserveMode, 'fixed');
  const fixed = decideBattery({
    cfg: { ...c, reserveMode: 'fixed', reserveHours: 6 }, soc: 33, slots, nowMs: at(12, 20, 5), pvKwAt, tz: 'Europe/Zurich',
  });
  assert.equal(fixed.schedule, undefined, 'fest = bisheriger Planer');
});

// ---------------------------------------------------------------- Anzeige

async function ui(battery, shadowExtra) {
  const fs = require('node:fs'); // eslint-disable-line global-require
  const path = require('node:path'); // eslint-disable-line global-require
  const vm = require('node:vm'); // eslint-disable-line global-require
  const emsJs = fs.readFileSync(path.join(__dirname, '../settings/ems.js'), 'utf8');
  const els = new Map();
  const handlers = {};
  const el = (id) => {
    if (!els.has(id)) els.set(id, { id, innerHTML: '', textContent: '', value: '', checked: false, hidden: false, classList: { contains: () => true, toggle() {} }, addEventListener: (t, f) => { handlers[`${id}:${t}`] = f; } });
    return els.get(id);
  };
  const ctx = { document: { getElementById: el }, window: {}, setInterval: () => 0, console, Object, Promise, Date, Number, isFinite, String, JSON, Math };
  vm.createContext(ctx);
  vm.runInContext(emsJs, ctx);
  const config = normalizeConfig({ enabled: true, compare: true, devices: { meter: { id: 'em' } }, battery: { deviceId: 'bat', ...battery } });
  const res = {
    'GET /ems/shadow': {
      enabled: true, deviceExists: true, shadow: true, config, pv: {}, charger: { current: null }, ...shadowExtra,
    },
    'GET /ems/consumers': { current: [], events: [] },
    'GET /ems/devices': { devices: [{ id: 'bat', name: 'Batterie', caps: ['measure_battery'] }] },
    'GET /ems/flows': { flows: [] },
    'GET /meters': null,
  };
  await ctx.window.EmsUi.init((m, p) => Promise.resolve(res[`${m} ${p}`]), 'de');
  handlers['ems-view-devices:click']({ target: { getAttribute: (n) => (n === 'data-ems-open' ? 'src-bat' : null), parentNode: null } });
  return { ctx, els, el };
}

test('Anzeige: Spitzenstunden «automatisch (Fahrplan)» als Standard mit Vorschau; feste Felder nur bei «feste Anzahl»', async () => {
  const schedule = {
    chargeKwh: 2.5, chargeFrom: at(13, 4), chargeTo: at(13, 4, 45), chargeAvg: 11.9, dischargeKwh: 6.1, dischargeAvg: 38.2, valueChf: 2.03,
  };
  const u = await ui({}, { current: { soc: 36, mine: { mode: 'normal', reason: 'teure Zeit: entladen', schedule } } });
  const html = u.els.get('ems-view-devices').innerHTML;
  assert.match(html, /<option value="auto" selected>automatisch \(Fahrplan\)<\/option>/);
  assert.doesNotMatch(html, /id="ems-bp-reserve"|id="ems-bp-solar"|id="ems-bp-bridge"/, 'feste Felder versteckt');
  assert.match(html, /Fahrplan: lädt 2\.5 kWh von 04:00 bis 04:45 \(Schnitt 11\.9 Rp\.\), gibt 6\.1 kWh in die teuersten Viertelstunden ab \(Schnitt 38\.2 Rp\.\)\. Nutzen ca\. 2\.03 CHF\./);
  u.el('ems-bp-mode').value = 'fixed';
  assert.equal(u.ctx.window.EmsUi._collect().ems.battery.reserveMode, 'fixed');
});

// Befund 17./18.11.2026: Die Ladung in den billigsten Viertelstunden (02:15 bis 04:45) überfüllte die Batterie, der Planer
// hielt das für fehlende Energie und plante davor weitere, teurere Viertelstunden (bis 17.35 Rp.). Echte Schnappschüsse.
test('Fahrplan: das Netzladen füllt die Batterie nie über das Ziel und nimmt nur die billigsten Viertelstunden (echte Nacht 17./18.11.)', () => {
  const snaps = require('./fixtures/plan-snapshots-2026-11-18.json');
  assert.equal(snaps.length, 4);
  for (const x of snaps) {
    const sl = x.rows.map((r) => ({ start: r[0], end: r[0] + Q, price: r[1] }));
    const pv = new Map(x.rows.map((r) => [r[0], r[2]]));
    const ld = new Map(x.rows.map((r) => [r[0], r[3]]));
    const r = planSchedule({
      slots: sl, nowMs: x.at, soc: x.soc, c: x.cfg, pvKwAt: (t) => pv.get(t) || 0, loadKwAt: (t) => ld.get(t) || 0, feedInRp: 0,
    });
    const peak = Math.max(...r.energy) / r.cap * 100;
    assert.ok(peak <= x.cfg.targetSoc + 0.5, `Ladestand ${peak.toFixed(0)} % über dem Ziel (Schnappschuss ${new Date(x.at).toISOString()})`);
    const kwh = r.charge.reduce((u, v) => u + v, 0);
    const dear = r.charge.reduce((u, v, i) => u + (r.slots[i].price >= 14.2 ? v : 0), 0);
    const avg = r.charge.reduce((u, v, i) => u + v * r.slots[i].price, 0) / kwh;
    assert.ok(kwh > 0);
    assert.ok(dear / kwh < 0.1, `höchstens 10 % der Ladung in teureren Viertelstunden, waren ${((dear / kwh) * 100).toFixed(0)} %`);
    assert.ok(avg < 13.5, `mittlerer Ladepreis unter 13.5 Rp., war ${avg.toFixed(1)}`);
  }
});

test('Puffer: der Fahrplan hält zusätzlich Ladung in Reserve, ein höherer Puffer lädt mehr nach oder entlädt weniger', () => {
  const d = (bufferPct) => decideBattery({
    cfg: { ...c, bufferPct }, soc: 36, slots, nowMs: at(12, 19, 1), pvKwAt, tz: 'Europe/Zurich', feedInRp: 8,
  });
  const none = d(0);
  const five = d(5);
  const fifteen = d(15);
  const net = (x) => x.schedule.chargeKwh - x.schedule.dischargeKwh;
  assert.ok(net(five) >= net(none) - 1e-9, 'mit Puffer bleibt unter dem Strich mehr in der Batterie');
  assert.ok(net(fifteen) > net(none), '15 % Puffer: spürbar mehr Reserve');
  assert.ok(fifteen.schedule.dischargeKwh < none.schedule.dischargeKwh || fifteen.schedule.chargeKwh > none.schedule.chargeKwh);
  assert.equal(d(0).schedule.chargeKwh, decideBattery({
    cfg: c, soc: 36, slots, nowMs: at(12, 19, 1), pvKwAt, tz: 'Europe/Zurich', feedInRp: 8,
  }).schedule.chargeKwh, 'Puffer 0 = wie bisher');
});

test('Puffer: das Ladeziel der echten Nacht 17./18.11. steigt mit dem Puffer, bleibt aber unter dem Zielwert', () => {
  const snaps = require('./fixtures/plan-snapshots-2026-11-18.json');
  const x = snaps[0]; // 23:55, Batterie bei 10 %
  const sl = x.rows.map((r) => ({ start: r[0], end: r[0] + Q, price: r[1] }));
  const pv = new Map(x.rows.map((r) => [r[0], r[2]]));
  const ld = new Map(x.rows.map((r) => [r[0], r[3]]));
  const run = (bufferPct) => decideBattery({
    cfg: { ...x.cfg, bufferPct, enabled: true }, soc: x.soc, slots: sl, nowMs: x.at, pvKwAt: (t) => pv.get(t) || 0, loadKwAt: (t) => ld.get(t) || 0, tz: 'Europe/Zurich', feedInRp: 0,
  });
  const a = run(0).schedule;
  const b = run(6).schedule;
  assert.ok(b.chargeKwh >= a.chargeKwh, `mehr oder gleich viel Ladung (war ${a.chargeKwh} und ${b.chargeKwh})`);
  assert.ok(b.chargeAvg < 15, 'weiterhin nur günstige Viertelstunden');
});

test('Anzeige: Puffer «Automatik (aktuell n %)» mit Messwert, ohne Messung der Standardwert, fester Wert einstellbar', async () => {
  const measured = await ui({}, { buffer: { mode: 'auto', pct: 4, kwh: 0.55, days: 7, basis: 'e', measured: true }, current: { soc: 36, mine: { mode: 'normal', reason: 'x' } } });
  let html = measured.els.get('ems-view-devices').innerHTML;
  assert.match(html, /<option value="auto" selected>Automatik \(aktuell 4 %\)<\/option>/);
  assert.match(html, /Aktuell 4 % \(0\.6 kWh\): so viel mehr als erwartet brauchte das Haus abends an 3 von 4 Tagen \(7 Tage gemessen\)\./);
  assert.doesNotMatch(html, /id="ems-bp-buffer"/, 'bei Automatik kein Feld');
  const waiting = await ui({}, { buffer: { mode: 'auto', pct: 3, kwh: 0.41, days: null, basis: null, measured: false }, current: { soc: 36, mine: { mode: 'normal', reason: 'x' } } });
  html = waiting.els.get('ems-view-devices').innerHTML;
  assert.match(html, /Automatik \(aktuell 3 %\)/);
  assert.match(html, /Noch zu wenig gemessen \(braucht 5 vollständige Tage\): bis dahin 3 % \(0\.4 kWh\)\./);
  waiting.el('ems-bp-bufmode').value = 'fixed';
  assert.equal(waiting.ctx.window.EmsUi._collect().ems.battery.bufferMode, 'fixed');
  const fixed = await ui({ bufferMode: 'fixed', bufferPct: 6 }, { buffer: { mode: 'fixed', pct: 6, kwh: 0.83, days: null, basis: null, measured: false }, current: { soc: 36, mine: { mode: 'normal', reason: 'x' } } });
  html = fixed.els.get('ems-view-devices').innerHTML;
  assert.match(html, /<option value="fixed" selected>fester Wert<\/option>/);
  assert.match(html, /id="ems-bp-buffer" type="number" value="6"/);
  assert.match(html, /Fest 6 % \(0\.8 kWh\)\./);
  fixed.el('ems-bp-bufmode').value = 'fixed';
  fixed.el('ems-bp-buffer').value = '9';
  assert.equal(fixed.ctx.window.EmsUi._collect().ems.battery.bufferPct, 9);
});

test('Config: Puffer ist standardmässig automatisch mit 3 % bis zur ersten Messung, fester Wert auf 0 bis 15 % begrenzt', () => {
  const d = normalizeConfig({}).battery;
  assert.equal(d.bufferMode, 'auto');
  assert.equal(d.bufferPct, 3);
  assert.equal(normalizeConfig({ battery: { bufferMode: 'fixed', bufferPct: 40 } }).battery.bufferPct, 15);
  assert.equal(normalizeConfig({ battery: { bufferMode: 'fixed', bufferPct: -2 } }).battery.bufferPct, 0);
  assert.equal(normalizeConfig({ battery: { bufferMode: 'quatsch' } }).battery.bufferMode, 'auto');
});

// Befund Nacht 28./29.11.2026: Laden und Halten wechselten 37 Mal, Ladeblöcke von 5 bis 10 Minuten in teureren
// Viertelstunden. Ursache: Eine Viertelstunde, die über das Ziel gefüllt hätte, fiel ganz weg; gewählt wurde dann die
// angebrochene laufende Viertelstunde, weil ihr Rest gerade passte. Nachgespielt mit den echten Preisen, alle 5 Minuten.
function replayNight(fixture, {
  from = Date.UTC(2026, 10, 28, 21, 50), to = Date.UTC(2026, 10, 29, 4, 35), soc: soc0 = 26, holdDrift = 0, wholeSoc = false,
} = {}) {
  const sl = fixture.rows.map((r) => ({ start: r[0], end: r[0] + Q, price: r[1] }));
  const pv = new Map(fixture.rows.map((r) => [r[0], r[2]]));
  const ld = new Map(fixture.rows.map((r) => [r[0], r[3]]));
  const cfg = { ...fixture.cfg, enabled: true };
  let soc = soc0;
  let prev = null;
  let last = null;
  let switches = 0;
  const charged = [];
  const log = [];
  for (let t = from; t <= to; t += 5 * 60000) {
    const socIn = wholeSoc ? Math.floor(soc) : soc;
    const d = decideBattery({
      cfg, soc: socIn, slots: sl, prev, nowMs: t, pvKwAt: (x) => pv.get(Math.floor(x / Q) * Q) || 0, loadKwAt: (x) => ld.get(Math.floor(x / Q) * Q) || 1.4, tz: 'Europe/Zurich', feedInRp: 10.2,
    });
    const cur = sl.find((s) => s.start <= t && t < s.end);
    if (d.mode !== last) {
      switches += 1;
      last = d.mode;
    }
    log.push({ t, mode: d.mode, soc });
    prev = { mode: d.mode, slotStart: cur.start, target: d.targetEff };
    if (d.mode === 'charge') {
      charged.push(cur.price);
      soc = Math.min(d.targetEff, soc + ((5 * (5 / 60) * Math.sqrt(0.9)) / cfg.capacityKwh) * 100);
    } else if (d.mode === 'hold') soc -= holdDrift;
    else soc -= ((1.4 / 12) / cfg.capacityKwh / Math.sqrt(0.9)) * 100;
  }
  return {
    switches, charged, soc, log,
  };
}

test('Fahrplan: ruhige Nacht ohne Hin und Her, geladen nur in den günstigen Viertelstunden (echte Nacht 28./29.11.)', () => {
  const n = replayNight(NIGHT_1129);
  assert.ok(n.switches <= 8, `höchstens 8 Wechsel, waren ${n.switches} (vorher 23 in der Nachrechnung, 37 echt)`);
  assert.ok(n.charged.length > 0);
  assert.ok(Math.max(...n.charged) < 18, `nur unter 18 Rp. geladen, teuerste war ${Math.max(...n.charged)}`);
  assert.ok(n.soc >= 80, `vor dem Morgen genug geladen (${Math.round(n.soc)} %)`);
});

test('Fahrplan: das Netzladen nutzt eine Viertelstunde teilweise, wenn sie ganz über das Ziel füllen würde', () => {
  const fx = NIGHT_1129;
  const sl = fx.rows.map((r) => ({ start: r[0], end: r[0] + Q, price: r[1] }));
  for (const [now, soc] of [[Date.UTC(2026, 10, 29, 0, 30), 49], [Date.UTC(2026, 10, 29, 0, 35), 49]]) {
    const r = planSchedule({
      slots: sl, nowMs: now, soc, c: fx.cfg, pvKwAt: () => 0, loadKwAt: () => 1.4, feedInRp: 10.2,
    });
    const i = r.slots.findIndex((s) => s.start <= now && now < s.end);
    assert.equal(r.charge[i], 0, `${new Date(now).toISOString()}: die laufende Viertelstunde (20.59 Rp.) wird nicht geladen`);
    assert.ok(r.slots.every((s, k) => r.charge[k] < 1e-3 || s.price < 18), 'nur günstige Viertelstunden');
    assert.ok((Math.max(...r.energy) / r.cap) * 100 <= fx.cfg.targetSoc + 0.5, 'nie über das Ziel');
  }
});

test('decideBattery automatisch: eine begonnene Lade-Viertelstunde wird bis zum Ziel des letzten Laufs zu Ende geladen', () => {
  const fx = NIGHT_1129;
  const sl = fx.rows.map((r) => ({ start: r[0], end: r[0] + Q, price: r[1] }));
  const cfg = { ...fx.cfg, enabled: true };
  const slot = Date.UTC(2026, 10, 29, 0, 30); // 01:30 MEZ, 20.59 Rp.: der Fahrplan lädt hier nicht
  const d = (soc, prev) => decideBattery({
    cfg, soc, slots: sl, prev, nowMs: slot + 10 * 60000, pvKwAt: () => 0, loadKwAt: () => 1.4, tz: 'Europe/Zurich', feedInRp: 10.2,
  });
  assert.equal(d(49, null).mode, 'hold', 'ohne Vorgeschichte: halten');
  const kept = d(49, { mode: 'charge', slotStart: slot, target: 55 });
  assert.equal(kept.mode, 'charge');
  assert.equal(kept.reason, 'Ladeviertelstunde zu Ende (bis 55 %)');
  assert.equal(kept.targetEff, 55);
  assert.equal(d(55, { mode: 'charge', slotStart: slot, target: 55 }).mode, 'hold', 'Ziel erreicht');
  assert.equal(d(49, { mode: 'charge', slotStart: slot - Q, target: 55 }).mode, 'hold', 'neue Viertelstunde: neu entscheiden');
  assert.equal(d(49, { mode: 'charge', slotStart: slot, target: 95 }).targetEff, 90, 'nie über das eingestellte Ziel');
});

// Befund Nacht 14./15.12.2026: geplant war 02:45 laden, 03:00 Pause, ab 03:15 wieder laden (13.48 / 13.72 / 13.07 Rp.)
test('Fahrplan: eine einzelne Viertelstunde Pause im Netzladen wird geschlossen, wenn das höchstens 1 Rp. mehr kostet', () => {
  const night = (gapPrice, extra = {}) => {
    // 02:00 bis 04:00 günstig mit einer etwas teureren Viertelstunde bei 02:30, ab 06:00 teuer
    const price = (h, m) => {
      if (h === 2) return m === 30 ? gapPrice : 12.5;
      if (h === 3) return 12;
      if (h >= 6 && h < 9) return 40;
      return 25;
    };
    const sl = [];
    for (let h = 0; h < 10; h++) for (let q = 0; q < 4; q++) sl.push({ start: at(13, h, q * 15), end: at(13, h, q * 15) + Q, price: price(h, q * 15) });
    const r = planSchedule({
      // Verbrauch nur am teuren Morgen (sonst deckt die Sonne genau das Haus): dafür reichen sieben der acht günstigen
      slots: sl, nowMs: at(13, 1), soc: 15, c: { ...c, ...extra }, loadKwAt: () => 2.7, pvKwAt: (t) => (t >= at(13, 6) && t < at(13, 9) ? 0 : 2.7),
    });
    return r.slots.filter((s, i) => r.charge[i] > 1e-3).map((s) => s.start);
  };
  const gaps = (list) => list.slice(1).filter((t, i) => t - list[i] === 2 * Q).length;
  const open = night(13, { gapCloseRp: 0 });
  assert.equal(gaps(open), 1, 'ohne Schliessen bleibt die Lücke');
  const closed = night(13);
  assert.equal(gaps(closed), 0, 'Lücke geschlossen');
  assert.equal(closed.length, open.length, 'gleich viele Ladeviertelstunden');
  assert.ok(closed.includes(at(13, 2, 30)));
  assert.equal(gaps(night(14)), 1, 'über 1 Rp. Aufpreis bleibt die Pause');
});

// Läuft die Lücke schon (Sekunden nach dem Beginn), passt nicht mehr die ganze Menge hinein: trotzdem weiterladen
test('Fahrplan: nach einer Lade-Viertelstunde wird eine einzelne Pause auch in der laufenden Viertelstunde geschlossen', () => {
  const sl = [13, 12.5, 12, 12].map((price, q) => ({ start: at(13, 2, 30 + q * 15), end: at(13, 2, 30 + q * 15) + Q, price }));
  for (let q = 0; q < 12; q++) sl.push({ start: at(13, 6, q * 15), end: at(13, 6, q * 15) + Q, price: 40 });
  const run = (chargingSlot) => planSchedule({
    slots: sl, nowMs: at(13, 2, 30) + 2000, soc: 15, c, loadKwAt: () => 1.3, pvKwAt: (t) => (t >= at(13, 6) ? 0 : 1.3), chargingSlot,
  });
  assert.equal(run(null).charge[0], 0, 'ohne Ladung davor: die teurere Viertelstunde bleibt frei');
  assert.ok(run(at(13, 2, 15)).charge[0] > 1, 'eben geladen: ohne Pause weiterladen');
});

// Befund Nacht 15./16.12.2026: 02:45 laden (13.65 Rp.), zwei Viertelstunden Pause, ab 03:30 wieder laden
test('Fahrplan: eine allein stehende Lade-Viertelstunde rückt an den Hauptblock, statt mit zwei Viertelstunden Pause zu laden', () => {
  const nightly = [16.94, 15.32, 14.46, 13.65, 15.05, 13.78, 13.05, 12.47, 12.86, 12.59, 12.79, 13.58, 14.61, 17.24]; // ab 02:00
  const night = (prices, gapCloseRp) => {
    const sl = [];
    for (let q = 0; q < 80; q++) {
      const price = q < prices.length ? prices[q] : (q < 20 ? 28 : 36);
      sl.push({ start: at(13, 2) + q * Q, end: at(13, 2) + (q + 1) * Q, price });
    }
    const cfg = {
      enabled: true, reserveMode: 'auto', targetSoc: 90, floorSoc: 10, bufferPct: 3, chargePowerKw: 5, capacityKwh: 13.8, efficiency: 0.9, minSpreadRp: 8, topUpGapPct: 2, gapCloseRp,
    };
    // wie im Betrieb: alle 5 Minuten neu entscheiden, die Batterie folgt dem Entscheid
    let soc = 32;
    let prev = null;
    const phases = [];
    for (let t = at(13, 2, 45); t < at(13, 6, 30); t += 300000) {
      const r = decideBattery({
        cfg, soc, slots: sl, prev, nowMs: t + 1000, loadKwAt: () => 1,
      });
      if (r.mode === 'charge') {
        if (!prev || prev.mode !== 'charge') phases.push(t);
        soc = Math.min(r.targetEff || 90, soc + (5 * 0.9 / 12 / cfg.capacityKwh) * 100);
      }
      prev = { mode: r.mode, slotStart: sl.find((x) => x.start <= t && t < x.end).start, target: r.targetEff };
    }
    return { phases, soc };
  };
  const moved = night(nightly, 1);
  assert.equal(moved.phases.length, 1, 'ein Ladeblock statt zwei');
  assert.equal(moved.phases[0], at(13, 3, 15), 'Beginn um 03:15 (13.78 Rp., 0.13 Rp. mehr als 02:45)');
  assert.ok(moved.soc > 89, 'gleich viel geladen');
  assert.equal(night(nightly, 0).phases.length, 2, 'ohne Schliessen: wie in der Nacht beobachtet');
  const expensive = nightly.slice();
  expensive[5] = 15; // 03:15 wäre 1.35 Rp. teurer als 02:45
  assert.equal(night(expensive, 1).phases.length, 2, 'über 1 Rp. Aufpreis bleibt es wie geplant');
});

// Befund Nacht 30.11./1.12.2026: nach dem Laden auf 90 % fiel der Ladestand beim Halten auf 89 %, darauf folgten
// 5-Minuten-Ladestösse «bis 90 %» (4 von 8 Wechseln). Nachgespielt mit ganzen Prozent und dem gemessenen Absinken
// beim Halten (etwa 1 % pro Stunde), von 23:05 bis 08:15.
test('Fahrplan: kein Mini-Nachladen, wenn der Ladestand nach dem Laden knapp unter das Ziel fällt (echte Nacht 30.11./1.12.)', () => {
  const n = replayNight(NIGHT_1201, {
    from: Date.UTC(2026, 10, 30, 22, 5), to: Date.UTC(2026, 11, 1, 7, 15), soc: 40, holdDrift: 0.1, wholeSoc: true,
  });
  const full = n.log.findIndex((x) => x.soc >= NIGHT_1201.cfg.targetSoc - 0.01);
  assert.ok(full > 0, 'das Ziel wird in der Nacht erreicht');
  const after = n.log.slice(full + 1).filter((x) => x.mode === 'charge');
  assert.equal(after.length, 0, `nach Erreichen des Ziels nicht mehr nachgeladen (${after.length} Mal)`);
  assert.ok(n.switches <= 8, `höchstens 8 Wechsel, waren ${n.switches} (vorher 22 in der Nachrechnung)`);
  assert.ok(Math.max(...n.charged) < 16, `nur unter 16 Rp. geladen, teuerste war ${Math.max(...n.charged)}`);
});

test('decideBattery automatisch: knapp unter dem Ziel wird nicht neu geladen, eine laufende Ladung läuft weiter', () => {
  const sl = NIGHT_1201.rows.map((r) => ({ start: r[0], end: r[0] + Q, price: r[1] }));
  const slot = Date.UTC(2026, 11, 1, 4, 0); // 05:00 MEZ, 14.41 Rp.: der Fahrplan lädt hier noch
  const d = (soc, prev, cfg = {}) => decideBattery({
    cfg: { ...NIGHT_1201.cfg, enabled: true, ...cfg }, soc, slots: sl, prev, nowMs: slot + 5 * 60000, pvKwAt: () => 0, loadKwAt: () => 1.4, tz: 'Europe/Zurich', feedInRp: 10.2,
  });
  const hold = { mode: 'hold', slotStart: slot, target: null };
  assert.equal(d(89, hold, { topUpGapPct: 0 }).mode, 'charge', 'ohne Abstand: lädt für 1 %');
  assert.equal(d(89, hold).mode, 'hold', '1 % unter dem Ziel: nicht neu laden');
  assert.equal(d(88, hold).mode, 'hold', '2 % unter dem Ziel: nicht neu laden');
  assert.equal(d(87, hold).mode, 'charge', '3 % unter dem Ziel: laden');
  assert.equal(d(89, { mode: 'charge', slotStart: slot - Q, target: 90 }).mode, 'charge', 'laufende Ladung läuft weiter');
});

// Befund 1.12.2026 (16:10, 16:25, 07:25): 5 Minuten halten für eine Viertelstunde, die nur 1 bis 2 Rp. teurer ist.
test('decideBattery automatisch: den Rest einer Viertelstunde nur aufsparen, wenn es mindestens 3 Rp. bringt', () => {
  const sl = NIGHT_1201.rows.map((r) => ({ start: r[0], end: r[0] + Q, price: r[1] }));
  const slot = Date.UTC(2026, 11, 1, 15, 15); // 16:15 MEZ, 38.28 Rp.; 16:30 kostet 39.75 Rp.
  const d = (prev, cfg = {}, at = slot + 5 * 60000) => decideBattery({
    cfg: { ...NIGHT_1201.cfg, enabled: true, ...cfg }, soc: 50, slots: sl, prev, nowMs: at, pvKwAt: () => 0, loadKwAt: () => 1.4, tz: 'Europe/Zurich', feedInRp: 10.2,
  });
  const normal = { mode: 'normal', slotStart: slot, target: null };
  assert.equal(d(normal, { holdGainRp: 0 }).mode, 'hold', 'ohne Schwelle: hält für 1.5 Rp. mehr');
  const kept = d(normal);
  assert.equal(kept.mode, 'normal');
  assert.equal(kept.reason, 'teure Zeit: entladen (Rest der Viertelstunde)');
  assert.equal(d(normal, { holdGainRp: 1 }).mode, 'hold', 'Schwelle 1 Rp.: 1.5 Rp. mehr reicht zum Halten');
  assert.equal(d({ mode: 'hold', slotStart: slot, target: null }).mode, 'hold', 'hält schon: bleibt beim Halten');
});

// Befund 2.12.2026: Von 21:10 bis 02:30 stand die Batterie auf der Planungs-Untergrenze (10 % plus 9 % Puffer = 19 %),
// als Grund stand trotzdem «Ladung aufsparen»; und die Planansicht zeigte ein Laden, das wegen des Abstands nicht stattfand.
test('decideBattery automatisch: auf der Planungs-Untergrenze (mit Puffer) heisst es «Reserve erreicht», ein ausgelassenes Nachladen steht nicht im Plan', () => {
  const sl = NIGHT_1201.rows.map((r) => ({ start: r[0], end: r[0] + Q, price: r[1] }));
  const d = (soc, at, prev = null) => decideBattery({
    cfg: { ...NIGHT_1201.cfg, enabled: true, bufferPct: 9 }, soc, slots: sl, prev, nowMs: at, pvKwAt: () => 0, loadKwAt: () => 1.4, tz: 'Europe/Zurich', feedInRp: 10.2,
  });
  assert.equal(d(19, Date.UTC(2026, 10, 30, 20, 10)).buffer, true, '21:10 MEZ, 33 Rp. gegen 14 Rp. Nachladen: der Puffer wird genutzt');
  const empty = d(19, Date.UTC(2026, 10, 30, 22, 30)); // 23:30 MEZ, 22.8 Rp.: lohnt sich nicht mehr
  assert.equal(empty.mode, 'hold');
  assert.match(empty.reason, /^Reserve erreicht \(19 %\), nächstes Laden um 0\d:\d\d$/);
  const near = d(21, Date.UTC(2026, 10, 30, 22, 30)); // 23:30 MEZ: 2 % über der Reserve (Befund 3.12.)
  assert.match(near.reason, /^Reserve erreicht/);
  const slot = Date.UTC(2026, 11, 1, 4, 0); // 05:00 MEZ: der Fahrplan lädt hier noch
  const skipped = d(89, slot + 5 * 60000, { mode: 'hold', slotStart: slot, target: null });
  assert.equal(skipped.mode, 'hold');
  assert.ok(!skipped.chargeSlots.some((x) => x.start === slot), 'die ausgelassene Viertelstunde steht nicht als Ladeviertelstunde im Plan');
  const started = d(80, slot + 5 * 60000, { mode: 'hold', slotStart: slot, target: null });
  assert.equal(started.mode, 'charge');
  assert.ok(started.chargeSlots.some((x) => x.start === slot), 'bei einer echten Ladung bleibt sie im Plan');
});

// Befund 13.12.2026: an der Reserve wechselte die Batterie um 19:45, 19:55 und 20:05 zwischen Halten und Entladen
test('decideBattery automatisch: ist die Reserve erreicht, bleibt die Batterie auf Halten, bis wieder nachgeladen ist', () => {
  const sl = [];
  for (let q = 0; q < 16; q++) sl.push({ start: at(13, 17, q * 15), end: at(13, 17, q * 15) + Q, price: 40 });
  const cfg = { ...c, enabled: true, bufferPct: 9 };
  const d = (soc, prev) => decideBattery({
    cfg, soc, slots: sl, prev, nowMs: at(13, 17, 1), loadKwAt: () => 1.5, pvKwAt: () => 0, tz: 'Europe/Zurich',
  });
  const reached = d(19, { mode: 'normal', slotStart: at(13, 17), target: null });
  assert.equal(reached.mode, 'hold');
  assert.match(reached.reason, /^Reserve erreicht \(19 %\)/);
  assert.equal(reached.atReserve, true);
  const held = { mode: 'hold', slotStart: at(13, 17), target: null, atReserve: true };
  assert.equal(d(22, null).mode, 'normal', 'ohne Vorgeschichte: 0.4 kWh über der Reserve werden entladen');
  assert.equal(d(22, held).mode, 'hold', 'Reserve war erreicht: nicht für den Rest wieder entladen');
  assert.equal(d(22, held).atReserve, true);
  assert.equal(d(30, held).mode, 'normal', 'nach dem Nachladen wieder entladen');
  assert.equal(d(22, { ...held, atReserve: false }).mode, 'normal', 'sonst gehaltene Ladung darf raus');
  const draining = d(22, { mode: 'normal', slotStart: at(13, 17), target: null });
  assert.equal(draining.mode, 'normal', 'wird schon entladen: den Rest am Stück nutzen');
  assert.equal(draining.reason, 'teure Zeit: entladen (Rest bis zur Reserve)');
});

// Befund 14.12.2026 (Simulation mit den echten Preisen): Fehlte beim ergänzten Nachladen nur noch ein winziger Rest, fiel die
// ganze Entladung der laufenden Viertelstunde weg, obwohl 0.4 kWh frei waren, und die Batterie wechselte im Minutentakt
test('Fahrplan: ein winziger Rest beim Nachladen streicht nicht die ganze Entladung der teuren Viertelstunde', () => {
  const sl = EVENING_1214.rows.map((r) => ({ start: r[0], end: r[0] + Q, price: r[1] }));
  const cfg = { ...EVENING_1214.cfg };
  const from = Date.UTC(2026, 11, 14, 18, 50); // 19:50 MEZ
  for (let t = from; t <= from + 20 * 60000; t += 60000) {
    const r = planSchedule({
      slots: sl, nowMs: t + 2000, soc: 22, c: cfg, loadKwAt: () => 1.8, pvKwAt: () => 0, feedInRp: 10.2,
    });
    assert.ok(r.discharge[r.index] > 0.01, `${new Date(t).toISOString()}: laufende Viertelstunde wird entladen (${r.discharge[r.index].toFixed(3)} kWh)`);
  }
});

test('Anzeige: Fahrplan nennt jeden Ladeblock einzeln und sagt «morgen» (Befund 23.12.: «um 02:45 bis 12:00» für zwei Blöcke)', async () => {
  const { addLocalDays, startOfLocalDay, localParts } = require('../lib/time'); // eslint-disable-line global-require
  const today = startOfLocalDay(new Date(), 'Europe/Zurich');
  const tomorrow = addLocalDays(today, 1, 'Europe/Zurich').getTime() + 12 * 3600000; // Mittag: keine Zeitumstellung dazwischen
  const block = (from, n) => Array.from({ length: n }, (_, i) => ({ start: from + i * Q, end: from + (i + 1) * Q, price: 15 }));
  const text = async (chargeSlots) => {
    const last = chargeSlots[chargeSlots.length - 1];
    const schedule = {
      chargeKwh: 13.8, chargeFrom: chargeSlots[0].start, chargeTo: last.end, chargeAvg: 17.1, dischargeKwh: 11.2, dischargeAvg: 37.7, valueChf: 1.9,
    };
    const u = await ui({}, { current: { soc: 10, mine: { mode: 'hold', reason: 'x', schedule, chargeSlots } } });
    return u.els.get('ems-view-devices').innerHTML;
  };
  assert.match(await text([...block(tomorrow, 10), ...block(tomorrow + 5 * 3600000, 2)]), /lädt 13\.8 kWh morgen von 12:00 bis 14:30 und von 17:00 bis 17:30 \(Schnitt/);
  const noon = today.getTime() + 12 * 3600000;
  const h = localParts(new Date(noon), 'Europe/Zurich').hour; // am Tag der Zeitumstellung 11 oder 13
  assert.match(await text(block(noon, 4)), new RegExp(`lädt 13\\.8 kWh von ${h}:00 bis ${h + 1}:00 \\(`), 'nur heute: ohne Tag');
  assert.match(await text([...block(noon, 4), ...block(tomorrow, 4)]), new RegExp(`kWh heute von ${h}:00 bis ${h + 1}:00 und morgen von 12:00 bis 13:00 \\(`));
});
