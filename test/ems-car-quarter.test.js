'use strict';

// Netzladen des Autos ohne Unterbrüche: begonnene Viertelstunde fertig laden, Ladeverlust in der Ladezeit (Befund Nacht 25.12.2026)

const test = require('node:test');
const assert = require('node:assert/strict');
const { carPlan } = require('../lib/ems/planner/carSchedule');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { normalizeConfig } = require('../lib/ems/Config');
const { PriceFeed } = require('../lib/ems/PriceFeed');
const { PvFeed } = require('../lib/ems/PvFeed');
const { ShadowLog } = require('../lib/ems/ShadowLog');

const Q = 900000;
const H = 4 * Q;
const TZ = 'Europe/Zurich';
const D25 = Date.UTC(2026, 11, 24, 23); // 25.12. 00:00 Ortszeit
// echte Preise der Nacht, 00:00 bis 09:00 (Rp./kWh)
const NIGHT = [27.87, 22.85, 19.73, 17.68, 22.98, 19.46, 16.87, 15.03, 17.02, 15.25, 14.15, 12.9, 14.21, 13.63, 12.89, 12.03, 13.14, 13.08,
  13.36, 14.11, 14.5, 16.09, 17.79, 19.08, 20.21, 22.2, 23.8, 25.79, 25.6, 27.62, 30.93, 32.48, 32.12, 33.02, 33.4, 33.45];
const slots = NIGHT.map((price, k) => ({ start: D25 + k * Q, end: D25 + (k + 1) * Q, price }));
const at = (h, m = 0) => D25 + h * H + m * 60000;
const hm = (t) => `${String(Math.floor((t - D25) / H)).padStart(2, '0')}:${String(((t - D25) % H) / 60000).padStart(2, '0')}`;
const days = Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((k) => [k, { on: true, time: '08:00', soc: 90 }]));
const plan = (over) => carPlan({
  schedule: { days }, tz: TZ, soc: 84.3, capacityKwh: 54, powerKw: 11.04, nowMs: at(3), slots, ...over,
});

test('Der Ladeverlust verlängert die Ladezeit, die angezeigte Energie bleibt die des Autos', () => {
  const r = plan({ soc: 85, nowMs: at(1), efficiency: 0.9 }); // 2.7 kWh im Auto = 3.0 kWh an der Wallbox, eine Viertelstunde liefert 2.76
  assert.equal(r.needKwh, 2.7);
  assert.deepEqual(r.starts.map(hm), ['03:30', '03:45']);
  assert.deepEqual(plan({ soc: 85, nowMs: at(1) }).starts.map(hm), ['03:45'], 'ohne Verlust wäre es eine zu wenig');
});

test('Die feste Energiemenge ohne Ladestand ist schon an der Wallbox gemessen: kein Verlust dazu', () => {
  const r = plan({ soc: null, fallbackKwh: 2.7, nowMs: at(1), efficiency: 0.9 });
  assert.equal(r.byEnergy, true);
  assert.deepEqual(r.starts.map(hm), ['03:45']);
});

test('Eine begonnene Viertelstunde läuft zu Ende, auch wenn der Rest in die günstigere passt', () => {
  const nowMs = at(3, 40);
  assert.equal(plan({ soc: 86, nowMs }).wantOn, false, 'ohne Merker: Abbruch');
  const r = plan({ soc: 86, nowMs, runningQ: at(3, 30) });
  assert.equal(r.wantOn, true);
  assert.deepEqual(r.starts.map(hm), ['03:30', '03:45'], 'der Rest folgt in der günstigsten');
  assert.equal(r.state, 'planned');
  assert.deepEqual(plan({ soc: 89.5, nowMs, runningQ: at(3, 30) }).starts.map(hm), ['03:30'], 'reicht der Rest der Viertelstunde, folgt nichts mehr');
  assert.equal(plan({ soc: 86, nowMs, runningQ: at(3, 15) }).wantOn, false, 'eine vergangene Viertelstunde zählt nicht');
});

test('Der Merker lädt nie über das Ziel, und nicht bei «Netz nachladen» aus', () => {
  const run = { nowMs: at(3, 40), runningQ: at(3, 30) };
  assert.equal(plan({ ...run, soc: 90 }).state, 'reached');
  assert.equal(plan({ ...run, soc: 90 }).wantOn, false);
  assert.equal(plan({ ...run, schedule: { days, gridCharge: false } }).wantOn, false);
  const last = plan({ nowMs: at(7, 50), runningQ: at(7, 45), soc: 60 });
  assert.equal(last.wantOn, true, 'letzte Viertelstunde vor der Abfahrt');
  assert.equal(last.state, 'short');
});

/** Die Nacht durchspielen: Auto mit echtem Ladestand, meldet alle `reportMin` Minuten, nur `arrives` der Wallbox-Energie kommt an. */
async function night({ soc = 84.3, arrives = 0.78, reportMin = 10, powerW = 9900, from = at(3), to = at(8), each = null } = {}) {
  const schedule = { days: JSON.parse(JSON.stringify(days)) };
  const config = normalizeConfig({
    enabled: true, devices: { meter: { id: 'm' } }, charger: { id: 'wb', live: true }, car: { deviceId: 'car', capacityKwh: 54, schedule },
  });
  const priceStore = {
    range: (a, b) => slots.filter((s) => s.start >= a.getTime() && s.start < b.getTime()).map((s) => ({ start: new Date(s.start), end: new Date(s.end), v: s.price / 100 })), value: (s) => s.v,
  };
  const i = {
    gridW: 300, houseW: 300, pvW: 0, batterySoc: null, batteryW: 0, chargerRead: true, chargerConnected: true, chargerPowerW: 0, chargerPhases: 3, carSoc: soc, other: null,
  };
  const r = new EmsRunner({
    getConfig: () => config, prices: new PriceFeed(() => ({ priceStore })), pv: new PvFeed(null, () => {}),
    inputs: { chargerInputs: async () => i, consumerStates: async () => new Map() },
    actuators: { charger: async (id, cmd) => ({ cmd: cmd.type }), consumer: async () => ({}) },
    shadowLog: new ShadowLog({ get() {}, set() {} }), store: null, tz: TZ,
  });
  let real = soc;
  let on = false;
  const starts = [];
  let end = null;
  for (let t = from; t < to; t += 15000) {
    if ((t - from) % (reportMin * 60000) === 0) i.carSoc = Math.round(real * 10) / 10;
    if (each) each({ t, i, r, config });
    // eslint-disable-next-line no-await-in-loop
    await r.tickCharger(t);
    const want = r.carCurrent.wantOn && i.chargerConnected;
    if (want && !on) starts.push(hm(Math.floor(t / 60000) * 60000));
    if (!want && on) end = t;
    on = want;
    i.chargerPowerW = on ? powerW : 0;
    if (on) real += ((powerW / 1000) * (15 / 3600) * arrives * 100) / 54;
  }
  return { starts, end, real, r, config };
}

test('Nacht vom 25.12. nachgespielt: stimmt der Ladeverlust, startet das Laden einmal, sonst höchstens zweimal (vorher viermal)', async () => {
  // 0.9 = angenommener Anteil, 0.87 und 0.78 = gemessene Nächte vom 17. und 25.12.; mehr Verlust heisst: die nächste Meldung liegt unter dem Ziel
  for (const [arrives, max] of [[0.9, 1], [0.87, 1], [0.78, 2]]) {
    for (const reportMin of [3, 5, 10]) {
      // eslint-disable-next-line no-await-in-loop
      const x = await night({ arrives, reportMin });
      const label = `${arrives}, Meldung alle ${reportMin} Min.: ${x.starts.join(' ')}`;
      assert.equal(x.starts[0], '03:30', label);
      assert.ok(x.starts.length <= max, label);
      assert.ok(x.real >= 89.8 && x.real < 90.2, `${label}, Ladestand ${x.real.toFixed(1)} %`);
    }
  }
});

test('Wird das Auto ausgesteckt oder das Ziel geändert, gilt der Merker nicht mehr', async () => {
  const x = await night({ to: at(3, 36) });
  assert.ok(x.r._carRun, 'lädt gerade');
  x.r.carSocEst = 86;
  const i = { chargerRead: true, chargerConnected: false, chargerPowerW: 0, carSoc: 86 };
  assert.equal(x.r._carTarget(x.config, i, at(3, 37)).wantOn, false, 'ausgesteckt: neu geplant');
  assert.equal(x.r._carRun, null);
  const z = await night({ to: at(3, 36) });
  z.r.carSocEst = 86;
  assert.equal(z.r._carTarget(z.config, { ...i, chargerRead: false }, at(3, 37)).wantOn, true, 'Wallbox kurz nicht lesbar: läuft weiter');
  const y = await night({ to: at(3, 36) });
  y.r.carSocEst = 86;
  y.config.car.schedule.days.fri.soc = 87;
  assert.equal(y.r._carTarget(y.config, { ...i, chargerConnected: true }, at(3, 37)).wantOn, false, 'neues Ziel: neu geplant');
});
