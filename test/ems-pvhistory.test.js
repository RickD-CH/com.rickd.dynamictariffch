'use strict';

// PV-Verlauf je Viertelstunde: Prognose (roh) und Messung aufzeichnen.

const test = require('node:test');
const assert = require('node:assert/strict');
const { PvHistory } = require('../lib/ems/PvHistory');
const { PvFeed } = require('../lib/ems/PvFeed');
const { fromLocal } = require('../lib/time');

const TZ = 'Europe/Zurich';
const Q = 900000;
const at = (y, m, d, h, mi = 0) => fromLocal(y, m, d, h, mi, TZ).getTime();
const mem = () => {
  const o = {};
  return { get: (k) => (k in o ? JSON.parse(JSON.stringify(o[k])) : null), set: (k, v) => { o[k] = JSON.parse(JSON.stringify(v)); }, o };
};

test('PV-Verlauf: trägt abgeschlossene Viertelstunden ein, die laufende nicht', () => {
  const h = new PvHistory(mem(), TZ);
  const t0 = at(2026, 12, 15, 12, 0);
  const entries = [{ t: t0, p: 3500, pn: 3 }, { t: t0 + Q, p: 3600, pn: 2 }, { t: t0 + 2 * Q, p: 100, pn: 1 }];
  const n = h.update({ nowMs: t0 + 2 * Q + 60000, entries, forecastAt: (t) => (t === t0 ? 1.75 : 1.8) });
  assert.equal(n, 2, 'die Viertelstunde 12:30 läuft noch');
  const d = h.view().days[0];
  assert.equal(d.day, '2026-12-15');
  assert.equal(d.f[48], 1.75);
  assert.equal(d.a[48], 3.5);
  assert.equal(d.a[49], 3.6);
  assert.equal(d.a[50], null);
  assert.equal(d.n, 2);
  assert.equal(d.fcKwh, 0.89); // (1.75 + 1.8) / 4
  assert.equal(d.actKwh, 1.78); // (3.5 + 3.6) / 4
});

test('PV-Verlauf: überspringt ohne Messung, ohne Prognose und was schon drin ist', () => {
  const h = new PvHistory(mem(), TZ);
  const t0 = at(2026, 12, 15, 12, 0);
  const now = t0 + 3 * Q;
  assert.equal(h.update({ nowMs: now, entries: [{ t: t0 }], forecastAt: () => 1 }), 0, 'ohne Messung');
  assert.equal(h.update({ nowMs: now, entries: [{ t: t0, p: 1000, pn: 1 }], forecastAt: () => null }), 0, 'ohne (frische) Prognose');
  assert.equal(h.update({ nowMs: now, entries: [{ t: t0, p: 1000, pn: 1 }], forecastAt: () => 1 }), 1);
  assert.equal(h.update({ nowMs: now, entries: [{ t: t0, p: 9000, pn: 5 }], forecastAt: () => 5 }), 0, 'schon eingetragen, bleibt');
  assert.equal(h.view().days[0].a[48], 1);
});

test('PV-Verlauf: nach einem Neustart nur die letzten 3 Stunden nachtragen', () => {
  const h = new PvHistory(mem(), TZ);
  const now = at(2026, 12, 15, 15, 0);
  const entries = [at(2026, 12, 15, 10, 0), at(2026, 12, 15, 12, 15), at(2026, 12, 15, 14, 45)].map((t) => ({ t, p: 1000, pn: 2 }));
  assert.equal(h.update({ nowMs: now, entries, forecastAt: () => 1 }), 2);
});

test('PV-Verlauf: speichert kompakt, lädt wieder, hält 60 Tage und verdichtet ältere zu Tageswerten', () => {
  const store = mem();
  const h = new PvHistory(store, TZ);
  const feed = (m, d) => h.update({ nowMs: at(2026, m, d, 13, 20), entries: [{ t: at(2026, m, d, 13, 0), p: 2000, pn: 3 }], forecastAt: () => 4 });
  for (let d = 1; d <= 28; d++) feed(11, d);
  for (let d = 1; d <= 28; d++) feed(12, d);
  h.flush(at(2026, 12, 28, 14));
  const again = new PvHistory(store, TZ);
  assert.equal(Object.keys(again.days).length, 56, 'unter 60 Tagen bleibt alles roh');
  assert.equal(Object.keys(again.daily).length, 0);
  for (let d = 1; d <= 8; d++) h.update({ nowMs: at(2027, 1, d, 13, 20), entries: [{ t: at(2027, 1, d, 13, 0), p: 2000, pn: 3 }], forecastAt: () => 4 });
  h.flush(at(2027, 1, 8, 14));
  const later = new PvHistory(store, TZ);
  assert.equal(Object.keys(later.days).length, 60);
  assert.equal(Object.keys(later.daily).length, 4, 'die ältesten 4 Tage wurden verdichtet');
  assert.deepEqual(later.daily['2026-11-01'], [1, 0.5, 1], 'Prognose 4 kW, gemessen 2 kW, eine Viertelstunde');
  assert.equal(Object.keys(later.days).sort()[0], '2026-11-05');
  assert.equal(later.view(14).days.length, 14);
  assert.equal(later.view().days[0].day, '2027-01-08', 'neuester zuerst');
});

test('PV-Verlauf: gespeichert wird nur der Teil mit Sonne, geladen ist wieder der ganze Tag', () => {
  const store = mem();
  const h = new PvHistory(store, TZ);
  const t0 = at(2026, 12, 15, 9, 0);
  const entries = [];
  for (let i = 0; i < 12; i++) entries.push({ t: t0 + i * Q, p: 1000 + i * 100, pn: 3 });
  h.update({ nowMs: t0 + 12 * Q, entries, forecastAt: () => 2 });
  h.flush(t0 + 12 * Q);
  const raw = store.o.pvHistory.days['2026-12-15'];
  assert.equal(raw.o, 36, '9:00 = Viertelstunde 36');
  assert.equal(raw.a.length, 12, 'kein Nachtanteil gespeichert');
  const again = new PvHistory(store, TZ);
  const d = again.days['2026-12-15'];
  assert.equal(d.a.length, 96);
  assert.equal(d.a[36], 1);
  assert.equal(d.a[47], 2.1);
  assert.equal(d.a[10], null);
  // das ältere, volle Format (erste Fassung) lässt sich weiter lesen
  const old = mem();
  old.set('pvHistory', { days: { '2026-12-15': { s: at(2026, 12, 15, 0), f: new Array(96).fill(1), a: new Array(96).fill(2) } } });
  assert.equal(new PvHistory(old, TZ).days['2026-12-15'].a[95], 2);
});

test('PV-Verlauf: stats und clear', () => {
  const store = mem();
  const h = new PvHistory(store, TZ);
  h.update({ nowMs: at(2026, 12, 15, 13, 20), entries: [{ t: at(2026, 12, 15, 13, 0), p: 2000, pn: 3 }], forecastAt: () => 4 });
  h.flush(at(2026, 12, 15, 14));
  const st = h.stats();
  assert.equal(st.rawDays, 1);
  assert.ok(st.bytes > 20 && st.bytes < 400, `Grösse ${st.bytes}`);
  h.clear();
  assert.deepEqual(h.stats().rawDays, 0);
  assert.equal(new PvHistory(store, TZ).stats().rawDays, 0, 'auch im Speicher weg');
});

// Tag mit Einbruch: Prognose (roh) bis 16 Uhr, Messung gleich bis 14 Uhr, dann nur noch 10 %
function dropDay({ cloudy = false } = {}) {
  const s = at(2026, 12, 15, 0);
  const f = new Array(96).fill(0);
  const a = new Array(96).fill(0);
  for (let i = 34; i <= 68; i++) {
    f[i] = Math.max(0, 3.2 - Math.abs(i - 51) * 0.16);
    a[i] = f[i] * 0.5; // üblich: halb so viel wie roh prognostiziert (Korrekturfaktor)
    if (i >= 56) a[i] = f[i] * 0.05;
    if (cloudy) a[i] = f[i] * (0.3 + 0.2 * Math.sin(i));
  }
  return { s, f, a };
}

test('PV-Verlauf: erkennt den Einbruch durch Abschattung und nennt den Sonnenstand dazu', () => {
  const store = mem();
  store.set('pvHistory', { days: { '2026-12-15': dropDay() } });
  const h = new PvHistory(store, TZ);
  const v = h.view(14, { lat: 47.4, lon: 8.0 });
  const drop = v.days[0].drop;
  assert.ok(drop, 'Einbruch gefunden');
  assert.equal(drop.t, at(2026, 12, 15, 14, 0));
  assert.ok(drop.pct <= 15);
  assert.ok(drop.sun.azimuth >= 195 && drop.sun.azimuth <= 210, `Azimut ${drop.sun.azimuth}`);
  assert.ok(drop.sun.elevation >= 14 && drop.sun.elevation <= 18, `Höhe ${drop.sun.elevation}`);
  assert.equal(h.view(14, null).days[0].drop.sun, null, 'ohne Ort kein Sonnenstand');
});

test('PV-Verlauf: kein Einbruch an einem gleichmässigen oder unruhigen Tag, nicht bei zu wenig Daten', () => {
  const calm = dropDay();
  for (let i = 56; i <= 68; i++) calm.a[i] = calm.f[i] * 0.5;
  assert.equal(PvHistory.findDrop(calm), null, 'gleichmässig');
  const mixed = dropDay({ cloudy: true });
  assert.equal(PvHistory.findDrop(mixed), null, 'Wolken: kein vierfacher Einbruch nach drei guten Viertelstunden');
  const partial = dropDay();
  for (let i = 0; i < 52; i++) { partial.f[i] = null; partial.a[i] = null; }
  assert.equal(PvHistory.findDrop(partial), null, 'der Tag begann mittendrin: zu wenig Daten');
});

test('PV-Verlauf: Tage mit Zeitumstellung haben 92 und 100 Viertelstunden', () => {
  const h = new PvHistory(mem(), TZ);
  h.update({ nowMs: at(2027, 3, 28, 13, 20), entries: [{ t: at(2027, 3, 28, 13, 0), p: 1000, pn: 1 }], forecastAt: () => 1 });
  h.update({ nowMs: at(2026, 10, 25, 13, 20), entries: [{ t: at(2026, 10, 25, 13, 0), p: 1000, pn: 1 }], forecastAt: () => 1 });
  assert.equal(h.days['2027-03-28'].a.length, 92);
  assert.equal(h.days['2026-10-25'].a.length, 100);
  assert.equal(h.days['2027-03-28'].a[52 - 4], 1, '13:00 liegt wegen der fehlenden Stunde 4 Viertelstunden früher');
  assert.equal(h.days['2026-10-25'].a[52 + 4], 1, '13:00 liegt wegen der doppelten Stunde 4 Viertelstunden später');
});

test('PvFeed.rawKwAt: ohne Korrekturfaktor und ohne Nowcast, null bei veralteter Prognose', () => {
  const feed = new PvFeed({}, () => {}, null);
  const t0 = at(2026, 12, 15, 12, 0);
  feed.slots = [{ end: t0 + Q, kw: 1.06, h: 0.25 }, { end: t0 + 2 * Q, kw: 2.12, h: 0.25 }];
  feed.factor = 0.53;
  feed.fetchedAt = t0;
  feed.stale = false;
  feed.source = 'external';
  feed.setNowcast({ ratio: 2, fromMs: t0 - 1000, toMs: t0 + 10 * Q });
  feed.stale = false;
  feed.fetchedAt = t0;
  assert.equal(feed.rawKwAt(t0, t0 + 60000), 2);
  assert.equal(feed.rawKwAt(t0 + Q, t0 + 60000), 4);
  assert.equal(feed.rawKwAt(t0 + 5 * Q, t0 + 60000), 0, 'ausserhalb der Slots');
  assert.equal(feed.rawKwAt(t0, t0 + 30 * 3600000), null, 'veraltet');
});

// ---------------------------------------------------------------- Anzeige

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { normalizeConfig } = require('../lib/ems/Config');

test('Anzeige: PV-Verlauf unter der Solarprognose, mit Tagessummen und ohne undefined/NaN', async () => {
  const els = new Map();
  const handlers = {};
  const el = (id) => {
    if (!els.has(id)) els.set(id, { id, innerHTML: '', textContent: '', value: '', checked: false, hidden: false, classList: { contains: () => true, toggle: () => {} }, addEventListener: (t, f) => { handlers[`${id}:${t}`] = f; }, querySelectorAll: () => [], querySelector: () => null, setAttribute: () => {}, style: {} });
    return els.get(id);
  };
  const ctx = { document: { getElementById: el }, window: {}, setInterval: () => 0, console, Object, Promise, Date, Number, isFinite, String, JSON, Math };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../settings/ems.js'), 'utf8'), ctx);
  const config = normalizeConfig({ enabled: true, devices: { meter: { id: 'em' } } });
  // Ein Tag mit Kante um 14:00: Prognose weiter hoch, Messung bricht ein
  const s = at(2026, 12, 15, 0);
  const f = new Array(96).fill(0);
  const a = new Array(96).fill(0);
  for (let i = 36; i <= 68; i++) {
    f[i] = Math.max(0, 3.6 - Math.abs(i - 50) * 0.25);
    a[i] = i < 56 ? f[i] : 0.2;
  }
  const hist = { keep: 60, enabled: true, rawDays: 2, dailyDays: 31, bytes: 24800, days: [{ day: '2026-12-15', s, f, a, n: 33, fcKwh: 18.1, actKwh: 14.8, drop: { t: s + 56 * 900000, pct: 12, sun: { azimuth: 203, elevation: 16 } } }, { day: '2026-12-14', s: s - 86400000, f: new Array(96).fill(null), a: new Array(96).fill(null), n: 0, fcKwh: 0, actKwh: 0 }] };
  const res = {
    'GET /ems/shadow': {
      enabled: true, deviceExists: true, shadow: true, config, pv: {}, current: null, charger: { current: null }, pvAccuracy: { recommend: { factor: null, days: 2, needed: 7 }, rows: [], compare: null }, pvHistory: hist,
    },
    'GET /ems/consumers': { current: [], events: [] }, 'GET /meters': null, 'GET /ems/devices': { devices: [] }, 'GET /ems/plan': { days: [] },
  };
  await ctx.window.EmsUi.init((m, p) => Promise.resolve(res[`${m} ${p}`]), 'de');
  handlers['ems-view-devices:click']({ target: { getAttribute: (n) => (n === 'data-ems-open' ? 'src-fc' : null), parentNode: null } });
  const html = els.get('ems-view-devices').innerHTML;
  assert.match(html, /PV-Verlauf je Viertelstunde/);
  assert.match(html, /15\.12\.: Prognose 18\.1 kWh, gemessen 14\.8 kWh/);
  assert.doesNotMatch(html, /14\.12\.: Prognose/, 'Tag ohne Aufzeichnung wird nicht gezeigt');
  assert.match(html, /Mögliche Abschattung ab 14:00.*12 %.*Sonne bei 203° \(SSW?\), 16° hoch|Mögliche Abschattung ab 14:00.*12 %.*Sonne bei 203° \(S[SW]*\), 16° hoch/s);
  assert.match(html, /2 Tage je Viertelstunde, 31 ältere Tageswerte, zusammen ca. 25 kB/);
  assert.match(html, /id="ems-pv-history"/);
  assert.match(html, /Aufzeichnung löschen/);
  assert.doesNotMatch(html, /undefined|NaN/);
  // Ohne Aufzeichnung: Hinweis statt leerer Fläche
  res['GET /ems/shadow'].pvHistory = { keep: 60, enabled: false, rawDays: 0, dailyDays: 0, bytes: 0, days: [] };
  await ctx.window.EmsUi.init((m, p) => Promise.resolve(res[`${m} ${p}`]), 'de'); // der Abschnitt bleibt offen
  assert.match(els.get('ems-view-devices').innerHTML, /Die Aufzeichnung ist aus/);
});

// ---------------------------------------------------------------- Sonnenstand und Opt-in

const { sunPosition, sunTimes } = require('../lib/ems/SolarCurve');

test('Sonnenstand: Höhe am Mittag passt zur Jahreszeit (90° - Breite ± Deklination), Süden um 180°', () => {
  const lat = 47.4; const lon = 8.0;
  const noonOf = (y, m, d) => {
    const st = sunTimes(y, m, d, lat, lon);
    return (st.sunrise + st.sunset) / 2;
  };
  const dec = sunPosition(noonOf(2026, 12, 21), lat, lon);
  assert.ok(Math.abs(dec.elevation - (90 - lat - 23.44)) < 0.6, `Dezember ${dec.elevation}`);
  assert.ok(Math.abs(dec.azimuth - 180) < 2, `Azimut ${dec.azimuth}`);
  const mar = sunPosition(noonOf(2027, 3, 20), lat, lon);
  assert.ok(Math.abs(mar.elevation - (90 - lat)) < 0.8, `März ${mar.elevation}`);
  const jun = sunPosition(noonOf(2027, 6, 21), lat, lon);
  assert.ok(Math.abs(jun.elevation - (90 - lat + 23.44)) < 0.6, `Juni ${jun.elevation}`);
});

test('Sonnenstand: Vormittag im Osten, Nachmittag im Westen, nachts unter dem Horizont', () => {
  const lat = 47.4; const lon = 8.0;
  const am = sunPosition(at(2027, 6, 21, 8, 0), lat, lon);
  const pm = sunPosition(at(2027, 6, 21, 17, 0), lat, lon);
  assert.ok(am.azimuth > 60 && am.azimuth < 120, `morgens ${am.azimuth}`);
  assert.ok(pm.azimuth > 240 && pm.azimuth < 300, `abends ${pm.azimuth}`);
  assert.ok(sunPosition(at(2026, 12, 15, 2, 0), lat, lon).elevation < 0);
  // Gegenprobe: im Winter um 14:00 niedriger und weiter westlich als um 12:30
  const w1 = sunPosition(at(2026, 12, 15, 12, 30), lat, lon);
  const w2 = sunPosition(at(2026, 12, 15, 14, 0), lat, lon);
  assert.ok(w2.elevation < w1.elevation && w2.azimuth > w1.azimuth);
});

test('Opt-in: die Aufzeichnung ist standardmässig aus und nur mit true an', () => {
  const { normalizeConfig } = require('../lib/ems/Config');
  assert.equal(normalizeConfig({}).pv.history, false);
  assert.equal(normalizeConfig({ pv: { history: 'yes' } }).pv.history, false);
  assert.equal(normalizeConfig({ pv: { history: true } }).pv.history, true);
});
