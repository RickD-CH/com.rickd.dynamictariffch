'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { normalizeSchedule, nextDeparture, carPlan } = require('../lib/ems/planner/carSchedule');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { ShadowLog } = require('../lib/ems/ShadowLog');
const { PriceFeed } = require('../lib/ems/PriceFeed');
const { PvFeed } = require('../lib/ems/PvFeed');
const { normalizeConfig } = require('../lib/ems/Config');
const { fromLocal } = require('../lib/time');

const TZ = 'Europe/Zurich';
const Q = 15 * 60 * 1000;
// Dienstag, 10.11.2026
const tue = (h, m = 0) => fromLocal(2026, 11, 10, h, m).getTime();
const wed = (h, m = 0) => fromLocal(2026, 11, 11, h, m).getTime();
const weekdays = (on, time = '06:00', soc = 80) => ({ days: Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((d) => [d, { on, time, soc }])) });

/** Nachts 10 Rp., tags 25 Rp. (Di und Mi). */
function slots() {
  const out = [];
  const d0 = tue(0);
  for (let i = 0; i < 192; i++) {
    const h = (i % 96) / 4;
    out.push({ start: d0 + i * Q, end: d0 + (i + 1) * Q, price: h < 5 ? 10 : 25 });
  }
  return out;
}

// ---------------------------------------------------------------- Kalender

test('normalizeSchedule: Standard alle Tage aus, 06:00, 80 %, Netz nachladen an; ungültiges wird bereinigt', () => {
  const s = normalizeSchedule(undefined);
  assert.equal(s.days.mon.on, false);
  assert.equal(s.days.sun.time, '06:00');
  assert.equal(s.days.sat.soc, 80);
  assert.equal(s.gridCharge, true);
  assert.equal(s.holiday, false);
  assert.equal(s.override, null);
  const b = normalizeSchedule({ days: { mon: { on: true, time: '25:00', soc: 150 } }, gridCharge: false, override: { date: 'kaputt' } });
  assert.equal(b.days.mon.time, '06:00');
  assert.equal(b.days.mon.soc, 100);
  assert.equal(b.gridCharge, false);
  assert.equal(b.override, null);
});

test('nextDeparture: nächster Kalendertag; heute vor der Uhrzeit zählt heute; Ferien pausieren; Wochenende aus', () => {
  const sc = weekdays(true);
  assert.equal(nextDeparture({ schedule: sc, nowMs: tue(20), tz: TZ }).at, wed(6), 'Di abends -> Mi 06:00');
  assert.equal(nextDeparture({ schedule: sc, nowMs: tue(5), tz: TZ }).at, tue(6), 'Di 05:00 -> Di 06:00');
  const fri = fromLocal(2026, 11, 13, 20, 0).getTime();
  assert.equal(nextDeparture({ schedule: sc, nowMs: fri, tz: TZ }).at, fromLocal(2026, 11, 16, 6, 0).getTime(), 'Fr abends -> Mo (Wochenende aus)');
  assert.equal(nextDeparture({ schedule: { ...sc, holiday: true }, nowMs: tue(20), tz: TZ }), null, 'Ferien');
  assert.equal(nextDeparture({ schedule: weekdays(false), nowMs: tue(20), tz: TZ }), null, 'nichts eingetragen');
});

test('nextDeparture: «Nächste Abfahrt» überschreibt den Kalender an diesem Tag, auch mit «kein Laden»', () => {
  const sc = { ...weekdays(true), override: { date: '2026-11-11', on: true, time: '07:30', soc: 60 } };
  const d = nextDeparture({ schedule: sc, nowMs: tue(20), tz: TZ });
  assert.equal(d.at, wed(7, 30));
  assert.equal(d.soc, 60);
  assert.equal(d.source, 'override');
  const off = nextDeparture({ schedule: { ...weekdays(true), override: { date: '2026-11-11', on: false } }, nowMs: tue(20), tz: TZ });
  assert.equal(off.at, fromLocal(2026, 11, 12, 6, 0).getTime(), 'Mi ausgelassen -> Do 06:00');
  // Auch an einem Tag ohne Kalender-Eintrag (z. B. Samstag)
  const sat = nextDeparture({ schedule: { ...weekdays(false), override: { date: '2026-11-14', on: true, time: '09:00', soc: 90 } }, nowMs: tue(20), tz: TZ });
  assert.equal(sat.at, fromLocal(2026, 11, 14, 9, 0).getTime());
});

// ---------------------------------------------------------------- Planung

test('carPlan: Auto kommt mit 40 % nach Hause, soll morgen um 06:00 80 % haben - lädt in den günstigen Nachtstunden', () => {
  const r = carPlan({ schedule: weekdays(true), nowMs: tue(18), tz: TZ, soc: 40, capacityKwh: 60, powerKw: 11, slots: slots() });
  assert.equal(r.state, 'planned');
  assert.equal(r.needKwh, 24);
  assert.equal(r.starts.length, Math.ceil((24 / 11) * 4));
  assert.ok(r.starts.every((t) => t >= wed(0) && t < wed(5)), 'nur in der Nacht (10 Rp.)');
  assert.equal(r.wantOn, false, 'um 18:00 noch nicht');
  assert.match(r.reason, /Auto-Ziel 80 % bis 11\.11\. 06:00 \(24 kWh\)/);
  const night = carPlan({ schedule: weekdays(true), nowMs: r.starts[0] + 60000, tz: TZ, soc: 40, capacityKwh: 60, powerKw: 11, slots: slots() });
  assert.equal(night.wantOn, true, 'in der gewählten Viertelstunde laden');
});

test('carPlan: neu gerechnet mit dem aktuellen Ladestand; Ziel erreicht = nicht laden; Netz nachladen aus = nur Solar', () => {
  const r = carPlan({ schedule: weekdays(true), nowMs: wed(1), tz: TZ, soc: 70, capacityKwh: 60, powerKw: 11, slots: slots() });
  assert.equal(r.needKwh, 6);
  assert.equal(r.starts.length, Math.ceil((6 / 11) * 4));
  const done = carPlan({ schedule: weekdays(true), nowMs: wed(2), tz: TZ, soc: 80, capacityKwh: 60, powerKw: 11, slots: slots() });
  assert.equal(done.state, 'reached');
  assert.equal(done.wantOn, false);
  const solar = carPlan({ schedule: { ...weekdays(true), gridCharge: false }, nowMs: tue(18), tz: TZ, soc: 40, capacityKwh: 60, powerKw: 11, slots: slots() });
  assert.equal(solar.state, 'solar_only');
  assert.deepEqual(solar.starts, []);
  assert.equal(carPlan({ schedule: weekdays(true), nowMs: tue(18), tz: TZ, soc: null, capacityKwh: 60, powerKw: 11, slots: slots() }).state, 'no_soc');
  assert.equal(carPlan({ schedule: weekdays(true), nowMs: tue(18), tz: TZ, soc: 40, capacityKwh: 0, powerKw: 11, slots: slots() }).state, 'no_capacity');
  assert.equal(carPlan({ schedule: weekdays(false), nowMs: tue(18), tz: TZ, soc: 40, capacityKwh: 60, powerKw: 11, slots: slots() }).state, 'none');
  const short = carPlan({ schedule: weekdays(true), nowMs: wed(5, 30), tz: TZ, soc: 10, capacityKwh: 60, powerKw: 11, slots: slots() });
  assert.equal(short.state, 'short', 'zu wenig Zeit bis 06:00');
  assert.equal(short.wantOn, true, 'lädt trotzdem, was geht');
});

// ---------------------------------------------------------------- Runner

function runner({ soc = 40, connected = true, gridCharge = true } = {}) {
  const priceStore = { range: (a, b) => slots().filter((s) => s.start >= a.getTime() && s.start < b.getTime()).map((s) => ({ start: new Date(s.start), end: new Date(s.end), integrated: s.price / 100 })), value: (s) => s.integrated };
  const config = normalizeConfig({
    enabled: true, devices: { meter: { id: 'm' } }, charger: { id: 'wb' },
    car: { deviceId: 'car', capacityKwh: 60, schedule: { ...weekdays(true), gridCharge } },
  });
  const i = { gridW: 300, houseW: 300, pvW: 0, batterySoc: null, batteryW: 0, chargerRead: true, chargerConnected: connected, chargerPowerW: 0, chargerPhases: 3, carSoc: soc, other: null };
  const r = new EmsRunner({
    getConfig: () => config, prices: new PriceFeed(() => ({ priceStore })), pv: new PvFeed(null, () => {}),
    inputs: { chargerInputs: async () => i, consumerStates: async () => new Map() },
    actuators: { charger: async (id, cmd) => ({ cmd: cmd.type }), consumer: async () => ({}) },
    shadowLog: new ShadowLog({ get() {}, set() {} }), store: null, tz: TZ,
  });
  return { r, i };
}

test('Runner: in einer geplanten Viertelstunde lädt die Wallbox für das Auto-Ziel (Silent: nur simuliert)', async () => {
  const { r } = runner();
  const plan = carPlan({ schedule: weekdays(true), nowMs: tue(18), tz: TZ, soc: 40, capacityKwh: 60, powerKw: (16 * 3 * 230) / 1000, slots: slots() });
  await r.tickCharger(plan.starts[0] + 60000);
  assert.equal(r.carCurrent.state, 'planned');
  assert.equal(r.carCurrent.wantOn, true);
  assert.equal(r.chargerCurrent.mine.mode, 'instant_ev');
  assert.match(r.chargerCurrent.mine.reason, /^Auto-Ziel 80 %/);
  assert.equal(r.chargerCurrent.live, false, 'Silent-Modus: nichts gesendet');
});

test('Runner: ohne angestecktes Auto oder mit erreichtem Ziel wird nicht geladen', async () => {
  const plan = carPlan({ schedule: weekdays(true), nowMs: tue(18), tz: TZ, soc: 40, capacityKwh: 60, powerKw: 11.04, slots: slots() });
  const away = runner({ connected: false });
  await away.r.tickCharger(plan.starts[0] + 60000);
  assert.notEqual(away.r.chargerCurrent.mine.mode, 'instant_ev');
  assert.equal(away.r.carCurrent.connected, false);
  const full = runner({ soc: 85 });
  await full.r.tickCharger(plan.starts[0] + 60000);
  assert.equal(full.r.carCurrent.state, 'reached');
  assert.notEqual(full.r.chargerCurrent.mine.mode, 'instant_ev');
});

// ---------------------------------------------------------------- Oberfläche

async function ui(car, carState) {
  const emsJs = fs.readFileSync(path.join(__dirname, '../settings/ems.js'), 'utf8');
  const els = new Map();
  const handlers = {};
  const el = (id) => { if (!els.has(id)) els.set(id, { id, innerHTML: '', textContent: '', value: '', checked: false, hidden: false, classList: { contains: () => true, toggle() {} }, addEventListener: (t, f) => { handlers[`${id}:${t}`] = f; } }); return els.get(id); };
  const ctx = { document: { getElementById: el }, window: {}, setInterval: () => 0, setTimeout, clearTimeout, console, Object, Promise, Date, Number, isFinite, String, JSON, Math };
  vm.createContext(ctx);
  vm.runInContext(emsJs, ctx);
  const config = normalizeConfig({ enabled: true, devices: { meter: { id: 'em' } }, charger: { id: 'wb' }, car });
  const calls = [];
  const res = {
    'GET /ems/shadow': { enabled: true, deviceExists: true, shadow: true, config, pv: {}, current: null, charger: { current: null }, car: carState },
    'GET /ems/consumers': { current: [], events: [] }, 'GET /ems/flows': { flows: [] }, 'GET /meters': null,
    'GET /ems/devices': { devices: [{ id: 'car', name: 'Auto', cls: 'car', caps: ['measure_battery'] }] },
    // wie der echte Server: Gespeichertes kommt beim nächsten Lesen wieder
    'PUT /ems/config': (b) => { res['GET /ems/shadow'].config = normalizeConfig({ ...config, ...b, car: { ...config.car, ...(b && b.car) } }); return res['GET /ems/shadow'].config; },
  };
  await ctx.window.EmsUi.init((m, p, b) => { calls.push([m, p, b]); const x = res[`${m} ${p}`]; return Promise.resolve(typeof x === 'function' ? x(b) : x); }, 'de');
  return { ctx, els, el, handlers, calls, res };
}

test('Anzeige: «Heute» zeigt eine kurze Auto-Zeile; «Ausblick» die Auto-Karte mit Status und «Heute/Morgen», das ein Übersteuern speichert', async () => {
  const car = { deviceId: 'car', capacityKwh: 60, schedule: weekdays(true) };
  const state = { state: 'planned', soc: 40, connected: false, needKwh: 24, starts: [wed(0), wed(0, 15)], departure: { at: wed(6), soc: 80, source: 'calendar', date: '2026-11-11' } };
  const u = await ui(car, state);
  const today = u.els.get('ems-view-main').innerHTML;
  assert.match(today, /id="ems-car-line"/);
  assert.match(today, /<p class="lbl">E-AUTO<\/p><div class="ems-list"><div class="ems-item" id="ems-car-line">/, 'eigener Abschnitt E-Auto');
  assert.match(today, /Auto 40 % <span class="car-badge"[^>]*>nicht angesteckt<\/span><\/span>/, 'Name, Ladestand und Zustand als Badge');
  assert.match(today, /80 % bis .* - Geplant: 11\.11\. 00:00–00:30<\/span>/, 'Zustand nicht mehr im Text');
  assert.doesNotMatch(today, /data-ems-carf|Wochenvorlage/, 'kein Formular unter «Heute»');
  const plan = u.els.get('ems-view-plan').innerHTML;
  assert.match(plan, /E-AUTO/);
  assert.match(plan, /<b>Auto 40 %<\/b><span class="car-badge"[^>]*>nicht angesteckt<\/span>/, 'Name, Ladestand und Badge');
  assert.match(plan, /Nächstes Ziel: 80 % bis .*\(Vorlage\)/);
  assert.match(plan, /Netzladen: 11\.11\. 00:00–00:30 \(24 kWh\)/);
  assert.match(plan, /Heute oder morgen anders/);
  assert.doesNotMatch(plan, /Wochenvorlage \(|data-ems-carcal="mon:/, 'die Wochentage stehen unter «Einrichten»');
  const change = (f, value, checked) => u.handlers['ems-view-plan:change']({ target: { getAttribute: (n) => (n === 'data-ems-carf' ? f : null), value, checked, parentNode: null } });
  change('time', '07:30');
  change('soc', '60');
  u.handlers['ems-view-plan:click']({ target: { getAttribute: (n) => (n === 'data-ems-car' ? 'save' : null), parentNode: null } });
  await new Promise((r) => setTimeout(r, 20));
  const put = u.calls.find((c) => c[0] === 'PUT' && c[1] === '/ems/config');
  const o = put[2].car.schedule.override;
  assert.equal(o.time, '07:30');
  assert.equal(o.soc, 60);
  assert.equal(o.on, true);
  assert.match(o.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(Object.keys(put[2].car), ['schedule'], 'nur der Wochenplan wird geschickt, Ungespeichertes bleibt unberührt');
  assert.equal(put[2].car.schedule.days.mon.on, true, 'Vorlage bleibt');
});

test('Anzeige: Ladeziele als eigene Zeile unter «Einrichten», je Tag eigenes Ziel; jede Änderung wird sofort gespeichert und behält «Heute/Morgen»', async () => {
  const car = { deviceId: 'car', capacityKwh: 60, schedule: { ...weekdays(true), override: { date: '2026-11-11', on: true, time: '07:00', soc: 70 } } };
  const u = await ui(car, null);
  const click = (name, value) => u.handlers['ems-view-devices:click']({ target: { getAttribute: (n) => (n === name ? value : null), parentNode: null } });
  let setup = u.els.get('ems-view-devices').innerHTML;
  assert.match(setup, /<p class="lbl">E-AUTO LADEZIELE<\/p>/);
  assert.match(setup, /id="ems-cartpl-sum">Mo–Fr 06:00 auf 80 %</, 'Kurzfassung in der Zeile');
  assert.doesNotMatch(setup, /data-ems-carcal/, 'zugeklappt');
  click('data-ems-open', 'cartpl');
  setup = u.els.get('ems-view-devices').innerHTML;
  assert.doesNotMatch(setup, /Vorlage speichern|Verwerfen/, 'kein Speichern-Knopf für die Vorlage');
  assert.match(setup, /Ist ein Tag aus, lädt die App von 00:00 bis 24:00 nicht aus dem Netz/);
  for (const d of ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So']) assert.match(setup, new RegExp('<td>' + d + '</td>'));
  assert.match(setup, /data-ems-carcal="grid" checked/, 'Netz nachladen standardmässig an');
  assert.doesNotMatch(setup, /data-ems-carcal="holiday"/, 'Ferien bleiben im Ausblick');
  // Freitag: anderes Ziel, Samstag einschalten
  const change = (cc, value, checked) => u.handlers['ems-view-devices:change']({ target: { getAttribute: (n) => (n === 'data-ems-carcal' ? cc : null), value, checked, parentNode: null } });
  change('fri:soc', '100');
  change('fri:time', '05:30');
  change('sat:on', null, true);
  change('sat:time', '09:00');
  u.ctx.window.EmsUi._render();
  assert.match(u.els.get('ems-view-devices').innerHTML, /data-ems-carcal="fri:soc" value="100"/, 'noch nicht gespeicherte Änderung übersteht das Neuzeichnen');
  assert.equal(u.calls.filter((c) => c[0] === 'PUT').length, 0, 'mehrere schnelle Änderungen werden gebündelt');
  await new Promise((r) => setTimeout(r, 650));
  const puts = u.calls.filter((c) => c[0] === 'PUT' && c[1] === '/ems/config');
  assert.equal(puts.length, 1, 'ein Speichern für vier Änderungen');
  assert.deepEqual(Object.keys(puts[0][2].car), ['schedule']);
  const sc = puts[0][2].car.schedule;
  assert.deepEqual(JSON.parse(JSON.stringify(sc.days.fri)), { on: true, time: '05:30', soc: 100 });
  assert.deepEqual(JSON.parse(JSON.stringify(sc.days.sat)), { on: true, time: '09:00', soc: 80 });
  assert.equal(sc.days.mon.soc, 80);
  assert.equal(sc.override.time, '07:00', '«Heute/Morgen» bleibt beim Speichern der Vorlage');
  assert.equal(u.els.get('ems-cartpl-sum').textContent, 'Mo–Do 06:00 auf 80 %, Fr 05:30 auf 100 %, Sa 09:00 auf 80 %');
  // Datenquelle «E-Auto»: nur Gerät, Wert, Grösse und Hinweis
  click('data-ems-open', 'cartpl');
  click('data-ems-open', 'src-car');
  setup = u.els.get('ems-view-devices').innerHTML;
  assert.match(setup, /unter «E-Auto Ladeziele» ein/);
  assert.doesNotMatch(setup, /data-ems-carcal/);
  const none = await ui({}, null);
  assert.doesNotMatch(none.els.get('ems-view-main').innerHTML + none.els.get('ems-view-plan').innerHTML + none.els.get('ems-view-devices').innerHTML, /E-AUTO|ems-car-line/);
});

test('Anzeige: Ferien-Schalter im Ausblick; aktive Ferien stehen auf der Karte und unter «Heute»', async () => {
  const u = await ui({ deviceId: 'car', capacityKwh: 60, schedule: { ...weekdays(true), holiday: true, holidayUntil: '2099-11-20' } }, null);
  const plan = u.els.get('ems-view-plan').innerHTML;
  assert.match(plan, /data-ems-carcal="holiday" checked/);
  assert.match(plan, /Ferien bis 20\.11\./);
  assert.match(u.els.get('ems-view-main').innerHTML, /Ferien bis 20\.11\./);
});

test('Anzeige: Netzladen mit Pausen erscheint in einzelnen Blöcken; ohne Bedarf steht der Grund da', async () => {
  const car = { deviceId: 'car', capacityKwh: 60, schedule: weekdays(true) };
  const departure = { at: wed(6), soc: 80, source: 'calendar', date: '2026-11-11' };
  const gaps = await ui(car, { state: 'planned', soc: 40, connected: true, needKwh: 24, starts: [wed(3, 30), wed(1), wed(1, 15)], departure });
  assert.match(gaps.els.get('ems-view-plan').innerHTML, /Netzladen: 11\.11\. 01:00–01:30, 03:30–03:45 \(24 kWh\)/);
  const full = await ui(car, { state: 'reached', soc: 96.5, connected: true, needKwh: null, starts: [], departure });
  assert.match(full.els.get('ems-view-plan').innerHTML, /Kein Netzladen nötig: Auto 97 %, Ziel 80 %/);
  assert.doesNotMatch(full.els.get('ems-view-plan').innerHTML, /Heute aus|reicht nicht für das Ziel/);
  // Ausgeschaltete Tage vor der Abfahrt: unter «Ausblick» und «Heute»
  const base = { state: 'planned', soc: 40, connected: true, needKwh: 24, starts: [wed(1)], departure };
  const off = await ui(car, { ...base, off: { today: true, from: wed(0), extra: 0 } });
  assert.match(off.els.get('ems-view-plan').innerHTML, /Heute aus: Netzladen erst wieder ab 11\.11\.,? 00:00/);
  assert.match(off.els.get('ems-view-main').innerHTML, /Heute aus: Netzladen erst wieder ab 11\.11\.,? 00:00/);
  const extra = await ui(car, { ...base, off: { today: true, from: wed(0), extra: 3 } });
  assert.match(extra.els.get('ems-view-plan').innerHTML, /Die Zeit ab 11\.11\.,? 00:00 reicht nicht für das Ziel/);
  assert.doesNotMatch(extra.els.get('ems-view-plan').innerHTML, /Heute aus/);
});

test('carPlan: Abfahrt weit hinter den bekannten Preisen - nur den Anteil der bekannten Zeit belegen, Rest wenn neue Preise da sind', () => {
  // Bekannt ist nur der Rest vom Dienstag; Abfahrt Mittwoch 18:00
  const late = { days: { tue: { on: true, time: '08:00', soc: 80 }, wed: { on: true, time: '18:00', soc: 80 } } };
  const known = slots().filter((s) => s.start < tue(24)).map((s) => ({ ...s, price: 25 + ((s.start / Q) % 4) }));
  const r = carPlan({ schedule: late, nowMs: tue(19), tz: TZ, soc: 20, capacityKwh: 60, powerKw: 11, slots: known });
  assert.equal(r.state, 'planned');
  assert.ok(r.plan.patient);
  assert.ok(r.starts.length > 0 && r.starts.length < Math.ceil((36 / 11) * 4), 'nicht alles im Voraus');
  assert.ok(r.starts.every((t) => known.find((s) => s.start === t).price === 25), 'nur die günstigsten bekannten');
  assert.match(r.reason, /Rest wenn neue Preise da sind/);
  // Nur Freitag aktiv: an den ausgeschalteten Tagen davor wird nicht mehr geladen (Entscheid 27.12.2026, siehe ems-car-off-days.test.js)
  const fri = { days: { fri: { on: true, time: '06:00', soc: 80 } } };
  const off = carPlan({ schedule: fri, nowMs: tue(8), tz: TZ, soc: 20, capacityKwh: 60, powerKw: 11, slots: slots() });
  assert.ok(off.starts.length && off.starts.every((t) => t >= tue(72)));
  // Abfahrt morgen früh (Lücke unter 12 h): normale Planung wie bisher
  const soon = carPlan({ schedule: weekdays(true), nowMs: tue(18), tz: TZ, soc: 40, capacityKwh: 60, powerKw: 11, slots: slots() });
  assert.ok(!soon.plan.patient);
});

// ---------------------------------------------------------------- Auf neue Preise warten (Abfahrt hinter den bekannten Preisen, aber unter 12 h)

/** Preise bis Mitternacht wie am echten Tag (23.11.2026): tags um 27 Rp., abends fallend bis 22.5 Rp. */
function knownToMidnight(from) {
  const evening = { 22: [29.67, 28.63, 27, 25.7], 23: [25.3, 24.97, 24, 22.49] };
  const out = [];
  for (let t = from; t < tue(24); t += Q) {
    const lp = new Date(t);
    const h = Number(lp.toLocaleString('en-GB', { timeZone: TZ, hour: '2-digit', hour12: false }));
    const q = Math.floor(Number(lp.toLocaleString('en-GB', { timeZone: TZ, minute: '2-digit' })) / 15);
    const price = evening[h] ? evening[h][q] : (h === 12 && q >= 2 ? 27.3 : 30 + (h % 5));
    out.push({ start: t, end: t + Q, price });
  }
  return out;
}

test('carPlan: Preise reichen nicht bis zur Abfahrt - jetzt nur klar günstige Viertelstunden (bis 10 % über der günstigsten), den Rest später', () => {
  const known = knownToMidnight(tue(10, 45));
  const r = carPlan({ schedule: weekdays(true), nowMs: tue(10, 45), tz: TZ, soc: 40, capacityKwh: 52, powerKw: 11.04, slots: known });
  assert.equal(r.state, 'planned');
  assert.ok(r.plan.patient, 'nicht alles jetzt');
  const prices = r.starts.map((t) => known.find((s) => s.start === t).price);
  assert.ok(prices.every((p) => p <= 22.49 * 1.1 + 1e-9), `nur Preise bis 24.7 Rp.: ${prices}`);
  assert.ok(!r.starts.includes(tue(12, 30)), 'das Mittagsloch (27 Rp.) ist nicht klar günstig');
  assert.ok(r.starts.length < r.plan.need, 'der Rest folgt mit den neuen Preisen');
  assert.match(r.reason, /Rest wenn neue Preise da sind/);
});

test('carPlan: ist die noch unbekannte Zeit zu kurz für den Rest, wird der Rest aus den bekannten Preisen erzwungen', () => {
  // 12 h Bedarf (48 Viertelstunden) bei nur 6 h Frist hinter den bekannten Preisen (24 Viertelstunden unbekannt): 24 müssen jetzt gewählt werden
  const known = knownToMidnight(tue(18));
  const r = carPlan({ schedule: weekdays(true), nowMs: tue(18), tz: TZ, soc: 0, capacityKwh: 158, powerKw: 11.04, slots: known });
  assert.ok(r.plan.need > 24 && r.plan.need <= 48, `Bedarf ${r.plan.need}`);
  assert.ok(r.starts.length >= r.plan.need - 24, `mindestens 24 jetzt (nur 24 bekannt): ${r.starts.length}`);
});

test('carPlan: sind die Preise bis zur Abfahrt bekannt, gilt weiter die günstigsten Viertelstunden insgesamt', () => {
  const r = carPlan({ schedule: weekdays(true), nowMs: tue(18), tz: TZ, soc: 40, capacityKwh: 60, powerKw: 11, slots: slots() });
  assert.ok(!r.plan.patient);
  assert.equal(r.starts.length, r.plan.need);
});

// ---------------------------------------------------------------- Auto ohne Ladestand: feste Energie je Abfahrt

test('carPlan ohne Ladestand: plant die Energie je Abfahrt minus bereits geladen, sonst wie bisher', () => {
  const base = { schedule: weekdays(true), nowMs: tue(18), tz: TZ, soc: null, capacityKwh: 0, powerKw: 11, slots: slots() };
  const r = carPlan({ ...base, fallbackKwh: 20, chargedKwh: 5 });
  assert.equal(r.state, 'planned');
  assert.equal(r.byEnergy, true);
  assert.equal(r.needKwh, 15);
  assert.equal(r.starts.length, Math.ceil((15 / 11) * 4));
  assert.ok(r.starts.every((t) => t >= wed(0) && t < wed(5)), 'in den günstigen Nachtstunden');
  assert.match(r.reason, /Auto: 15 kWh bis 11\.11\. 06:00/);
  assert.equal(carPlan({ ...base, fallbackKwh: 20, chargedKwh: 20 }).state, 'reached');
  assert.equal(carPlan({ ...base, fallbackKwh: 0 }).state, 'no_soc', '0 = aus');
  assert.equal(carPlan({ ...base, fallbackKwh: 20, schedule: { ...weekdays(true), gridCharge: false } }).state, 'solar_only');
  const withSoc = carPlan({ ...base, soc: 70, capacityKwh: 60, fallbackKwh: 20 });
  assert.equal(withSoc.byEnergy, false, 'meldet das Auto einen Ladestand, gilt der Ladestand');
  assert.equal(withSoc.needKwh, 6);
});

test('Runner: geladene Energie seit dem Einstecken - zählt mit, Abstecken und erreichte Abfahrt setzen zurück', () => {
  const saved = [];
  const self = { _carSession: null, _save: (k, v) => saved.push([k, v]) };
  const count = (i, now, dep) => EmsRunner.prototype._carSessionKwh.call(self, i, now, dep);
  const on = (w) => ({ chargerRead: true, chargerConnected: true, chargerPowerW: w });
  const dep = wed(6);
  assert.equal(count(on(11000), tue(22), dep), 0, 'erster Lauf: Start');
  assert.ok(Math.abs(count(on(11000), tue(22) + 60000, dep) - 11000 / 60 / 1000) < 1e-9, '1 Minute mit 11 kW');
  assert.ok(Math.abs(count(on(11000), tue(22) + 60000 + 600000, dep) - (11000 / 60 / 1000) * 7) < 1e-9, 'Lücke höchstens 6 Minuten gezählt (fester Rhythmus von 5 Minuten zählt voll)');
  assert.ok(count({ chargerRead: false }, tue(23), dep) > 0, 'Wallbox nicht lesbar: Stand bleibt');
  assert.equal(count(on(0), wed(6) + 1, wed(6) + 24 * 3600000), 0, 'nach der Abfahrt beginnt die Zählung neu');
  count(on(11000), wed(7), wed(6) + 24 * 3600000);
  assert.equal(count({ chargerRead: true, chargerConnected: false, chargerPowerW: 0 }, wed(8), null), 0, 'abgesteckt');
  assert.equal(self._carSession, null);
  assert.deepEqual(saved[saved.length - 1], ['carSession', null]);
});

test('Config: Mindeststrom nie über dem Maximalstrom, alte Karten-Felder fallen weg, Phasenumschaltung standardmässig aus', () => {
  const c = normalizeConfig({ charger: { maxAmps: 10, minAmps: 16, startCard: 'x', powerCard: 'y', powerArg: 'z' }, car: { fallbackKwh: 999 } });
  assert.equal(c.charger.minAmps, 10);
  assert.equal(c.charger.startCard, undefined);
  assert.equal(c.charger.powerArg, undefined);
  assert.equal(normalizeConfig({}).charger.phaseSwitch, false);
  assert.equal(normalizeConfig({ charger: { phaseSwitch: true } }).charger.phaseSwitch, true);
  assert.equal(c.car.fallbackKwh, 200);
  assert.equal(normalizeConfig({}).car.fallbackKwh, 0);
});

test('Runner: meldet das Auto den Ladestand nicht nach, rechnet die App die geladene Energie dazu und hört beim Ziel auf', async () => {
  const { r, i } = runner({ soc: 71 }); // 60 kWh: bis 80 % fehlen 5,4 kWh in der Batterie, rund 6 kWh an der Wallbox
  const plan = carPlan({ schedule: weekdays(true), nowMs: tue(18), tz: TZ, soc: 71, capacityKwh: 60, powerKw: 11.04, slots: slots() });
  i.chargerPowerW = 11040;
  let t = plan.starts[0];
  let kwh = 0;
  for (; t < wed(6); t += 60000) {
    await r.tickCharger(t);
    if (r.carCurrent.state === 'reached') break;
    kwh = r._carCharged.kwh;
  }
  assert.equal(r.carCurrent.state, 'reached', 'vor der Abfahrt fertig');
  assert.ok(t < plan.starts[0] + 45 * 60000, 'nach gut einer halben Stunde, nicht bis 06:00');
  assert.ok(kwh > 5.5 && kwh < 6.5, `an der Wallbox rund 6 kWh, war ${kwh}`);
  assert.equal(r.carCurrent.soc, 71, 'angezeigt bleibt der gemeldete Wert');
  assert.equal(r.carCurrent.socEst, 80);
  // Neue Meldung des Autos gilt wieder
  i.carSoc = 76;
  await r.tickCharger(t + 60000);
  assert.equal(r.carCurrent.state, 'planned');
  assert.equal(r.carCurrent.socEst, null);
  // Abstecken setzt die Mitrechnung zurück
  i.chargerConnected = false;
  await r.tickCharger(t + 120000);
  assert.equal(r._carCharged, null);
});

test('Runner: «Sofort laden bis 80 %» stoppt auch ohne neue Meldung des Autos; nach einem Neustart bleibt die Mitrechnung', async () => {
  const stored = new Map();
  const store = { get: (k) => stored.get(k), set: (k, v) => stored.set(k, v) };
  const make = () => {
    const x = runner({ soc: 71 });
    x.r.store = store;
    x.r._savedJson.clear();
    return x;
  };
  const a = make();
  a.i.chargerPowerW = 11040;
  for (let n = 0; n <= 15; n++) await a.r.tickCharger(tue(12) + n * 60000);
  assert.ok(stored.get('carCharged').kwh >= 2.5, 'gespeichert');
  const b = new EmsRunner({ getConfig: a.r.getConfig, prices: a.r.prices, pv: a.r.pv, inputs: a.r.inputs, actuators: a.r.actuators, shadowLog: a.r.shadowLog, store, tz: TZ });
  await b.tickCharger(tue(12, 17));
  assert.ok(b.carSocEst > 74, `nach dem Neustart weitergerechnet, war ${b.carSocEst}`);
});

test('Runner: bei Ziel 100 % meldet die Mitrechnung nie selbst «voll», das tut nur das Auto', async () => {
  const { r, i } = runner({ soc: 97 });
  i.chargerPowerW = 11040;
  for (let n = 0; n <= 20; n++) await r.tickCharger(tue(12) + n * 60000);
  assert.equal(r.carSocEst, 99);
  i.carSoc = 100;
  await r.tickCharger(tue(12, 21));
  assert.equal(r.carSocEst, 100);
});

test('Flow-Karte: Ziel in der Wochenvorlage setzen ändert nur den Ladestand der gewählten Tage', () => {
  const { EmsController } = require('../lib/ems/EmsController');
  let cfg = normalizeConfig({ car: { deviceId: 'car', capacityKwh: 60, schedule: { ...weekdays(true, '06:30', 80), override: { date: '2026-11-11', on: true, time: '07:00', soc: 70 } } } });
  const self = { getConfig: () => cfg, putConfig: (p) => { cfg = normalizeConfig({ ...cfg, ...p }); return cfg; } };
  const set = (days, soc) => EmsController.prototype.setCarWeeklySoc.call(self, { days, soc });
  set(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], 90);
  for (const d of ['mon', 'fri', 'sat', 'sun']) assert.equal(cfg.car.schedule.days[d].soc, 90, d);
  assert.equal(cfg.car.schedule.days.mon.time, '06:30');
  assert.equal(cfg.car.schedule.days.sat.on, false);
  assert.equal(cfg.car.schedule.override.soc, 70, '«Heute/Morgen» bleibt');
  set(['fri'], 100);
  assert.equal(cfg.car.schedule.days.fri.soc, 100);
  assert.equal(cfg.car.schedule.days.thu.soc, 90);
  set([{ id: 'sat' }, { id: 'sun' }], 60); // auch als Objekte mit id
  assert.deepEqual([cfg.car.schedule.days.sat.soc, cfg.car.schedule.days.sun.soc, cfg.car.schedule.days.fri.soc], [60, 60, 100]);
  assert.throws(() => set(['mon'], 5));
  assert.throws(() => set(['x'], 80));
  assert.throws(() => set([], 80));
});

test('Anzeige: «Heute/Morgen» schlägt die Werte der Wochenvorlage vor; eine abgelaufene Ausnahme verschwindet', async () => {
  const keys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const dayKey = (off) => new Date(Date.now() + off * 86400000).toLocaleDateString('sv-SE', { timeZone: TZ });
  const wd = (off) => keys[new Date(`${dayKey(off)}T12:00:00Z`).getUTCDay()];
  const days = Object.fromEntries(keys.map((d, i) => [d, { on: true, time: `0${i}:15`, soc: 50 + i * 5 }]));
  const form = (u) => {
    const h = u.els.get('ems-view-plan').innerHTML;
    return {
      time: /data-ems-carf="time" value="([^"]*)"/.exec(h)[1], soc: Number(/data-ems-carf="soc" value="([^"]*)"/.exec(h)[1]), clear: /data-ems-car="clear"/.test(h),
    };
  };
  const change = (u, f, value) => u.handlers['ems-view-plan:change']({ target: { getAttribute: (n) => (n === 'data-ems-carf' ? f : null), value, parentNode: null } });
  const save = async (u) => {
    u.handlers['ems-view-plan:click']({ target: { getAttribute: (n) => (n === 'data-ems-car' ? 'save' : null), parentNode: null } });
    await new Promise((r) => setTimeout(r, 20));
    return u.calls.filter((c) => c[0] === 'PUT').pop()[2].car.schedule.override;
  };

  const old = await ui({ deviceId: 'car', schedule: { days, override: { date: '2020-01-01', on: true, time: '03:00', soc: 20 } } }, null);
  assert.deepEqual(form(old), { time: days[wd(1)].time, soc: days[wd(1)].soc, clear: false }, 'abgelaufen: Vorlage von morgen');
  change(old, 'day', 'today');
  assert.deepEqual([form(old).time, form(old).soc], [days[wd(0)].time, days[wd(0)].soc], 'Tag gewechselt: Vorlage von heute');
  change(old, 'soc', '100');
  change(old, 'day', 'tomorrow');
  assert.deepEqual([form(old).time, form(old).soc], [days[wd(1)].time, 100], 'selbst Eingegebenes bleibt');

  const plain = await ui({ deviceId: 'car', schedule: { days } }, null);
  const o = await save(plain);
  assert.deepEqual([o.date, o.time, o.soc], [dayKey(1), days[wd(1)].time, days[wd(1)].soc], '«Übernehmen» speichert, was angezeigt wird');

  const set = await ui({ deviceId: 'car', schedule: { days, override: { date: dayKey(1), on: true, time: '05:30', soc: 70 } } }, null);
  assert.deepEqual(form(set), { time: '05:30', soc: 70, clear: true }, 'gültige Ausnahme wird angezeigt');
});

test('Anzeige: «Heute» mit vergangener Zeit wird nicht gespeichert, die Karte sagt warum', async () => {
  const u = await ui({ deviceId: 'car', capacityKwh: 60, schedule: weekdays(true) }, { state: 'planned', soc: 40, connected: false });
  const change = (f, value) => u.handlers['ems-view-plan:change']({ target: { getAttribute: (n) => (n === 'data-ems-carf' ? f : null), value, parentNode: null } });
  change('day', 'today');
  change('time', '00:00');
  u.handlers['ems-view-plan:click']({ target: { getAttribute: (n) => (n === 'data-ems-car' ? 'save' : null), parentNode: null } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(u.calls.filter((c) => c[0] === 'PUT').length, 0);
  assert.match(u.els.get('ems-view-plan').innerHTML, /heute schon vorbei/);
});

test('Anzeige: eine zweite Änderung an den Ladezielen während des Speicherns geht nicht verloren', async () => {
  const u = await ui({ deviceId: 'car', capacityKwh: 60, schedule: weekdays(true) }, null);
  const normal = u.res['PUT /ems/config'];
  u.res['PUT /ems/config'] = (b) => new Promise((r) => setTimeout(() => r(normal(b)), 300)); // langsamer Server
  u.handlers['ems-view-devices:click']({ target: { getAttribute: (n) => (n === 'data-ems-open' ? 'cartpl' : null), parentNode: null } });
  const change = (cc, value) => u.handlers['ems-view-devices:change']({ target: { getAttribute: (n) => (n === 'data-ems-carcal' ? cc : null), value, parentNode: null } });
  change('mon:soc', '60');
  await new Promise((r) => setTimeout(r, 600)); // erstes Speichern läuft
  change('tue:soc', '70');
  await new Promise((r) => setTimeout(r, 1200));
  const puts = u.calls.filter((c) => c[0] === 'PUT' && c[1] === '/ems/config');
  assert.equal(puts.length, 2);
  const days = puts[1][2].car.schedule.days;
  assert.deepEqual([days.mon.soc, days.tue.soc], [60, 70]);
});
