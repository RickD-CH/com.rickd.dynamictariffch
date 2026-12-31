'use strict';

// Ist ein Tag ausgeschaltet, lädt das Auto an diesem Tag nicht aus dem Netz, auch nicht für das Ziel des nächsten (Befund 27.12.2026: Samstag
// und Sonntag aus, trotzdem 20 kWh in der Nacht auf Sonntag für Montag). Ausnahme: die übrige Zeit reicht nicht.

const test = require('node:test');
const assert = require('node:assert/strict');
const { carPlan, offDays } = require('../lib/ems/planner/carSchedule');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { normalizeConfig } = require('../lib/ems/Config');
const { PriceFeed } = require('../lib/ems/PriceFeed');
const { PvFeed } = require('../lib/ems/PvFeed');
const { ShadowLog } = require('../lib/ems/ShadowLog');
const { translate } = require('../lib/ems/reasons');

const Q = 900000;
const H = 4 * Q;
const TZ = 'Europe/Zurich';
const SAT = Date.UTC(2026, 11, 25, 23); // Samstag 26.12.2026 00:00 Ortszeit
const SUN = SAT + 24 * H;
const MON = SUN + 24 * H;
// echte Preise vom 26. und 27.12.2026 (Rp./kWh)
const P26 = [
  28.33, 28.54, 26.35, 23.5, 24.94, 24.65, 22.53, 20.49, 20.32, 19.09, 18.21, 17.26, 17.43, 16.45, 15.63, 15.08,
  15.26, 15.09, 14.99, 15.41, 16.11, 16.91, 17.83, 18.69, 20.15, 21.48, 22.74, 22.44, 23.45, 24.79, 27.75, 29.06,
  28.25, 29.44, 30.88, 31.38, 32.05, 31.77, 31.33, 29.04, 33.9, 32.34, 30.46, 27.35, 33.17, 29.86, 31.48, 29.13,
  31.07, 29.63, 28.62, 26.24, 29.98, 29.5, 32.89, 33.04, 31.78, 31.77, 35.1, 35.72, 31.5, 32.2, 35.02, 39.17,
  34.58, 37.01, 40.93, 42.55, 36.92, 41.14, 44.49, 44.45, 44.59, 44.43, 43.63, 35.97, 41.85, 39.81, 36.61, 32.76,
  36.43, 34.29, 30.81, 24.85, 30.2, 28.38, 26.37, 19.53, 25.95, 24.63, 23.32, 18.55, 22.7, 21.38, 19.89, 13.43,
];
const P27 = [
  24.34, 20.56, 17.56, 16.05, 20.68, 15.87, 14.84, 14.17, 17.31, 14.74, 13.42, 12.02, 16.06, 13.91, 12.47, 11.64,
  14.65, 13.43, 13.16, 13.41, 13.59, 14.07, 16.01, 17.18, 16.17, 16.62, 19.75, 19.62, 18.97, 20.42, 25.24, 26.11,
  25.05, 26.27, 27.46, 28.16, 28.14, 28.53, 28.79, 28.78, 29.15, 28.67, 27.79, 26.09, 26.25, 26.22, 27.33, 26.71,
  27.54, 26.44, 26.61, 26.63, 27.42, 27.01, 26.39, 26.02, 28.36, 30.48, 32.13, 34.64, 34.44, 34.71, 36.14, 36.96,
  39.16, 40.19, 41.3, 42.64, 44.81, 45.22, 45.24, 44.97, 45.63, 45.34, 45.01, 44.98, 45.34, 44.9, 43.5, 42.34,
  42.78, 39.44, 38, 36.23, 35.79, 34.18, 32.45, 30.98, 31.88, 30.17, 28.64, 27.18, 28.29, 25.73, 24.79, 23.56,
];
const slotsOf = (from, prices) => prices.map((price, k) => ({ start: from + k * Q, end: from + (k + 1) * Q, price }));
const known26 = slotsOf(SAT, P26).concat(slotsOf(SUN, P27)); // Preise vom Sonntag sind am Samstag ab 17 Uhr bekannt
const week = (off = [], over = {}) => ({
  days: Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { on: !off.includes(d), time: ['sat', 'sun'].includes(d) ? '09:00' : '06:30', soc: 90 }])), ...over,
});
const plan = (over) => carPlan({
  schedule: week(['sat', 'sun']), tz: TZ, soc: 27.4, capacityKwh: 54, powerKw: 11.04, efficiency: 0.9, nowMs: SAT + 17 * H, slots: known26, ...over,
});
const inside = (starts, from, to) => starts.filter((t) => t >= from && t < to).length;

test('Samstag und Sonntag aus: alles erst ab Montag 00:00, auch wenn die Nacht auf Sonntag günstig ist', () => {
  for (const nowMs of [SAT + 17 * H, SAT + 23 * H + 3 * Q, SUN + 3 * H, SUN + 12 * H]) {
    const r = plan({ nowMs });
    assert.equal(r.wantOn, false);
    assert.equal(r.starts.length, 14); // 33.8 kWh im Auto = 37.6 kWh an der Wallbox
    assert.ok(r.starts.every((t) => t >= MON && t < MON + 6.5 * H), 'nur in der Nacht auf Montag');
    assert.equal(r.state, 'planned');
    assert.deepEqual(r.off, {
      today: true, from: MON, early: 0, extra: 0,
    });
    assert.equal(r.reason, 'Auto-Ziel 90 % bis 28.12. 06:30 (33.8 kWh), heute aus: Netzladen ab 28.12.');
  }
});

test('Nach Mitternacht wird normal geplant, mit den echten Preisen', () => {
  const real = known26.concat(slotsOf(MON, P27.map((p) => p + 1)));
  const r = plan({ nowMs: MON + 1 * H, slots: real });
  assert.equal(r.off, null);
  assert.equal(r.state, 'planned');
  assert.ok(r.starts.every((t) => t >= MON + 1 * H));
  assert.doesNotMatch(r.reason, /aus/);
});

test('Nur der Tag davor ist aus: heute wird nicht mehr geladen, wenn die Zeit danach reicht (Entscheid 31.12.2026)', () => {
  // Samstag ist an (Abfahrt 09:00 vorbei), Sonntag aus, Ziel Montag: auch ein günstiger Samstagabend zählt nicht
  const cheapNow = known26.map((s) => (s.start >= SAT + 20 * H && s.start < SAT + 22 * H ? { ...s, price: 5 } : s));
  for (const slots of [known26, cheapNow]) {
    const r = plan({ schedule: week(['sun']), slots });
    assert.equal(r.starts.length, 14);
    assert.ok(r.starts.every((t) => t >= MON && t < MON + 6.5 * H), 'nur in der Nacht auf Montag');
    assert.equal(r.state, 'planned');
    assert.deepEqual(r.off, {
      today: false, from: MON, early: 0, extra: 0,
    });
    assert.equal(r.reason, 'Auto-Ziel 90 % bis 28.12. 06:30 (33.8 kWh), Netzladen ab 28.12.');
  }
});

test('Nur der Tag davor ist aus und die Zeit danach reicht nicht: der Rest kommt zuerst heute dran, dann erst am ausgeschalteten Tag', () => {
  const r = plan({ schedule: week(['sun']), powerKw: 3.7 }); // 41 Viertelstunden, ab Montag 00:00 sind es 26, am Samstag ab 17:00 noch 28
  assert.equal(r.starts.length, 41);
  assert.equal(inside(r.starts, MON, MON + 6.5 * H), 26);
  assert.equal(inside(r.starts, SUN, MON), 0, 'am Sonntag nichts');
  const cheapest = P26.map((p, k) => [p, SAT + k * Q]).slice(68).sort((x, y) => x[0] - y[0]).slice(0, 15).map((x) => x[1]).sort((x, y) => x - y);
  assert.deepEqual(r.starts.filter((t) => t < SUN), cheapest, 'die günstigsten Viertelstunden vom Samstag');
  assert.equal(r.off.early, 15);
  assert.equal(r.off.extra, 0);
  assert.match(r.reason, /, lädt zum Teil schon heute, weil die Zeit ab 28\.12\. nicht reicht$/);
  // reicht auch heute nicht, kommt der ausgeschaltete Tag dazu
  const more = plan({ schedule: week(['sun']), powerKw: 1.4 }); // 108 = 26 + 28 + 54
  assert.equal(more.starts.length, 108);
  assert.equal(more.off.early, 28);
  assert.equal(more.off.extra, 54);
  assert.equal(inside(more.starts, SUN, MON), 54);
  assert.match(more.reason, /ausgeschalteten Tag davor/);
  // am letzten Abend spät eingesteckt: heute ist keine Zeit mehr
  const late = plan({ schedule: week(['sun']), powerKw: 3.7, nowMs: SAT + 23 * H + 3 * Q });
  assert.equal(late.off.early + late.off.extra, 15);
  assert.equal(late.off.early, 1);
});

test('Ohne ausgeschaltete Tage ändert sich nichts', () => {
  const r = plan({ schedule: week(), nowMs: SAT + 23 * H });
  assert.equal(r.off, null);
  assert.equal(new Date(r.departure.at).toISOString(), '2026-12-27T08:00:00.000Z');
  assert.ok(inside(r.starts, SUN, SUN + 9 * H) > 0);
});

test('Ausnahme: Reicht die Zeit ab Mitternacht nicht, kommt nur der fehlende Rest auf den Tag davor, in die günstigsten Viertelstunden', () => {
  const r = plan({ powerKw: 3.7, nowMs: SAT + 17 * H }); // 37.6 kWh = 41 Viertelstunden, ab Montag 00:00 sind es 26
  assert.equal(r.starts.length, 41);
  assert.equal(r.off.extra, 15);
  assert.equal(inside(r.starts, MON, MON + 6.5 * H), 26, 'die erlaubte Zeit ganz');
  assert.equal(inside(r.starts, SUN, MON), 15, 'der Rest am Sonntag');
  assert.equal(inside(r.starts, SAT, SUN), 0, 'nicht schon am Samstag');
  const cheapest = P27.map((p, k) => [p, SUN + k * Q]).sort((a, b) => a[0] - b[0]).slice(0, 15).map((x) => x[1]).sort((a, b) => a - b);
  assert.deepEqual(r.starts.filter((t) => t < MON), cheapest);
  assert.equal(r.state, 'planned');
  assert.match(r.reason, /, lädt schon am ausgeschalteten Tag davor, weil die Zeit sonst nicht reicht$/);
});

test('Reicht auch der Tag davor nicht, kommt der zweite dazu; reicht gar nichts, steht es da', () => {
  const two = plan({ powerKw: 1.4, nowMs: SAT + 12 * H }); // 108 Viertelstunden, ab Montag 26, Sonntag 96 -> genügt
  assert.equal(two.starts.length, 108);
  assert.equal(inside(two.starts, SAT, SUN), 0);
  const three = plan({ powerKw: 1.4, soc: 10, nowMs: SAT + 12 * H }); // 138: der Samstag zählt mit, an beiden Tagen zusammen nur der Rest
  assert.equal(three.starts.length, 138);
  assert.equal(inside(three.starts, SAT, MON), 138 - 26);
  assert.ok(inside(three.starts, SAT, SUN) >= 138 - 26 - 96);
  assert.equal(three.state, 'planned');
  const never = plan({ powerKw: 1.4, soc: 10, nowMs: SUN + 20 * H });
  assert.equal(never.state, 'short');
  assert.equal(never.wantOn, true, 'dann lädt es sofort und durchgehend');
});

test('Ferien und «Morgen nicht laden» gelten gleich', () => {
  const hol = plan({ schedule: week([], { holiday: true, holidayUntil: '2026-12-27' }) });
  assert.ok(hol.starts.length === 14 && hol.starts.every((t) => t >= MON));
  const tom = plan({ schedule: week([], { override: { date: '2026-12-27', on: false } }) });
  assert.equal(tom.off.today, false);
  assert.ok(tom.starts.length === 14 && tom.starts.every((t) => t >= MON));
  const only = plan({ schedule: week(['sat', 'sun', 'mon'], { override: { date: '2026-12-28', on: true, time: '06:30', soc: 100 } }) });
  assert.ok(only.starts.every((t) => t >= MON), 'ein einzelnes Ziel für morgen lädt ab Mitternacht');
});

test('Die Sonne von gestern gilt nicht als günstiger Strom von morgen', () => {
  // am Sonntagmittag kräftige Sonne, Abfahrt Montag 14:00: die geschätzten Preise für den Montagmittag sind die Netzpreise vom Sonntag
  const schedule = week(['sat', 'sun']);
  schedule.days.mon.time = '14:00';
  const r = plan({ schedule, nowMs: SUN + 1 * H, pvKwAt: (t) => (t >= SUN + 11 * H && t < SUN + 14 * H ? 9 : 0) });
  assert.equal(inside(r.starts, MON + 10 * H, MON + 14 * H), 0);
});

test('Erwartete Sonne am Tag der Abfahrt zählt als günstig', () => {
  const schedule = week(['sat', 'sun']);
  schedule.days.mon.time = '14:00';
  const r = plan({ schedule, nowMs: SUN + 1 * H, pvKwAt: (t) => (t >= MON + 11 * H && t < MON + 13 * H ? 12 : 0) });
  assert.equal(inside(r.starts, MON + 11 * H, MON + 13 * H), 8);
});

test('Begonnene Viertelstunde an einem ausgeschalteten Tag: nur als Ausnahme zu Ende laden', () => {
  // Rest passt inzwischen in die Zeit ab Mitternacht
  const at = { nowMs: SUN + 3 * H + 5 * 60000, runningQ: SUN + 3 * H, soc: 60 };
  assert.equal(plan(at).wantOn, false, 'Tag eben ausgeschaltet: sofort aufhören');
  const go = plan({ ...at, runningOff: true });
  assert.equal(go.wantOn, true, 'als Ausnahme begonnen: fertig laden');
  assert.equal(go.off.extra, 1);
});

test('Der Lauf merkt sich, ob die Viertelstunde als Ausnahme begonnen hat', async () => {
  const slow = await weekend({ phases: 1, to: SUN + 6 * H });
  const q = slow.on.find((t) => t >= SUN);
  assert.ok(q, 'die Ausnahme lädt am Sonntag');
  const x = await weekend({ phases: 1, to: q + 5 * 60000 });
  assert.equal(x.r._carRun.off, true);
  x.r.carSocEst = 80; // der Rest passt plötzlich in die Zeit ab Mitternacht
  const i = { chargerRead: true, chargerConnected: true, chargerPowerW: 0, carSoc: 80 };
  const cfg = x.r.getConfig();
  assert.equal(x.r._carTarget(cfg, i, q + 6 * 60000).wantOn, true, 'fertig laden');
  // Samstagabend für Montag am Laden, dann wird der Samstag ausgeschaltet: gleiche Abfahrt, trotzdem Schluss
  x.r._carRun = { ...x.r._carRun, off: false };
  assert.equal(x.r._carTarget(cfg, i, q + 7 * 60000).wantOn, false);
});

test('Fehlen alle Preise, ist die Zeit trotzdem kein Problem: geplant, nicht «reicht nicht»', () => {
  const r = plan({ slots: [] });
  assert.equal(r.state, 'planned');
  assert.equal(r.wantOn, false);
  assert.deepEqual(r.starts, []);
});

test('offDays: Zeitumstellung, der 25.10.2026 hat 25 Stunden', () => {
  const from = Date.UTC(2026, 9, 24, 22);
  const r = offDays({
    schedule: week(['sat', 'sun']), nowMs: from + 2 * H, untilMs: from + 31 * H, tz: TZ,
  });
  assert.deepEqual(r, [{ from, to: from + 25 * H }]);
});

test('Die neuen Gründe sind übersetzt', () => {
  for (const r of [plan({}), plan({ powerKw: 3.7 }), plan({ schedule: week(['sun']) }), plan({ schedule: week(['sun']), powerKw: 3.7 })]) {
    for (const lang of ['en', 'fr', 'it']) {
      const t = translate(r.reason, lang);
      assert.doesNotMatch(t, /heute aus|lädt|Netzladen|reicht|Auto-Ziel/, `${lang}: ${t}`);
      assert.match(t, /28\.12\./);
    }
  }
});

/** Von Samstag 17:00 bis Montag 06:30 durchspielen, der Preis für morgen ist je ab 17:00 bekannt. */
async function weekend({ schedule = week(['sat', 'sun']), maxAmps = 16, phases = 3, soc = 27.4, from = SAT + 17 * H, to = MON + 6.5 * H, each = null } = {}) {
  const config = normalizeConfig({
    enabled: true, devices: { meter: { id: 'm' } }, charger: { id: 'wb', live: true, maxAmps, phases, phaseSwitch: false }, car: { deviceId: 'car', capacityKwh: 54, schedule },
  });
  const all = known26.concat(slotsOf(MON, P26));
  let now = from;
  const visible = (s) => s.start < SUN + (now >= SAT + 17 * H ? 24 * H : 0) + (now >= SUN + 17 * H ? 24 * H : 0);
  const priceStore = {
    range: (a, b) => all.filter((s) => visible(s) && s.start >= a.getTime() && s.start < b.getTime()).map((s) => ({ start: new Date(s.start), end: new Date(s.end), v: s.price / 100 })), value: (s) => s.v,
  };
  const i = {
    gridW: 300, houseW: 300, pvW: 0, batterySoc: null, batteryW: 0, chargerRead: true, chargerConnected: true, chargerPowerW: 0, chargerPhases: phases, carSoc: soc, other: null,
  };
  const r = new EmsRunner({
    getConfig: () => config, prices: new PriceFeed(() => ({ priceStore })), pv: new PvFeed(null, () => {}),
    inputs: { chargerInputs: async () => i, consumerStates: async () => new Map() },
    actuators: { charger: async (id, cmd) => ({ cmd: cmd.type }), consumer: async () => ({}) },
    shadowLog: new ShadowLog({ get() {}, set() {} }), store: null, tz: TZ,
  });
  const powerW = maxAmps * phases * 230;
  let real = soc;
  const on = [];
  for (; now < to; now += 60000) {
    if ((now - from) % (10 * 60000) === 0) i.carSoc = Math.round(real * 10) / 10;
    if (each) each({ now, config, i });
    // eslint-disable-next-line no-await-in-loop
    await r.tickCharger(now);
    const want = r.carCurrent.wantOn;
    if (want) on.push(now);
    i.chargerPowerW = want ? powerW : 0;
    if (want) real = Math.min(100, real + ((powerW / 1000 / 60) * 0.9 * 100) / 54);
  }
  return { on, real, r };
}

test('Das Wochenende nachgespielt: bis Sonntag Mitternacht kein Netzladen, am Montag um 06:30 steht das Ziel', async () => {
  const x = await weekend();
  assert.equal(x.on.filter((t) => t < MON).length, 0);
  assert.ok(x.real >= 89.8, `${x.real.toFixed(1)} %`);
});

test('Nur Sonntag aus: am Samstagabend kein Netzladen, am Montag um 06:30 steht das Ziel', async () => {
  const x = await weekend({ schedule: week(['sun']) });
  assert.equal(x.on.filter((t) => t < MON).length, 0);
  assert.ok(x.real >= 89.8, `${x.real.toFixed(1)} %`);
});

test('Langsame Wallbox, nur Sonntag aus: der Rest lädt am Samstagabend, am Sonntag nichts, und das Ziel stimmt', async () => {
  const x = await weekend({ schedule: week(['sun']), phases: 1 });
  const saturday = x.on.filter((t) => t < SUN).length / 60;
  assert.ok(saturday > 3 && saturday <= 4.5, `${saturday.toFixed(2)} h am Samstag`);
  assert.equal(x.on.filter((t) => t >= SUN && t < MON).length, 0);
  assert.ok(x.real >= 89, `${x.real.toFixed(1)} %`);
});

test('Langsame Wallbox: die Ausnahme lädt am Sonntag nur den Rest, und das Ziel stimmt am Montag', async () => {
  const x = await weekend({ phases: 1 }); // 3.7 kW
  const sunday = x.on.filter((t) => t >= SUN && t < MON).length / 60;
  assert.equal(x.on.filter((t) => t < SUN).length, 0, 'am Samstag nichts');
  assert.ok(sunday > 3 && sunday <= 4.5, `${sunday.toFixed(2)} h am Sonntag`);
  assert.ok(x.real >= 89, `${x.real.toFixed(1)} %`);
});

test('Wird der Tag während des Ladens ausgeschaltet, stoppt es sofort und nicht erst nach der Viertelstunde', async () => {
  let offAt = null;
  const schedule = week();
  const x = await weekend({
    schedule,
    to: SUN + 5 * H,
    each: ({ now, config, i }) => {
      if (offAt === null && now >= SUN + 3 * H && i.chargerPowerW > 0 && now % Q === 5 * 60000) {
        config.car.schedule.days.sun.on = false; offAt = now;
      }
    },
  });
  assert.ok(offAt, 'es wurde geladen');
  assert.equal(x.on.filter((t) => t >= offAt).length, 0);
});
