'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { PvFeed } = require('../lib/ems/PvFeed');
const { PlanAccuracy } = require('../lib/ems/PlanAccuracy');
const { LoadProfile } = require('../lib/ems/LoadProfile');
const { ShadowLog } = require('../lib/ems/ShadowLog');
const { PlanLog } = require('../lib/ems/PlanLog');
const { PriceFeed } = require('../lib/ems/PriceFeed');
const { normalizeConfig } = require('../lib/ems/Config');
const { protocolWidget } = require('../lib/WidgetData');
const { fromLocal } = require('../lib/time');

const TZ = 'Europe/Zurich';
const day0 = fromLocal(2026, 11, 10, 0, 0, TZ).getTime();
const at = (h, m = 0) => day0 + (h * 60 + m) * 60 * 1000;
const iso = (h) => new Date(at(h)).toISOString();
const mem = () => {
  const m = new Map();
  return { get: (k) => m.get(k), set: (k, v) => m.set(k, JSON.parse(JSON.stringify(v))) };
};

/** Stündliche Prognose 08-16 Uhr, Summe 10 kWh heute. */
function hourly() {
  return [0.2, 0.8, 1.6, 2.2, 2.4, 1.8, 0.8, 0.2].map((kwh, i) => ({ start: iso(8 + i), kwh }));
}

test('Config: Nachführung der Prognose ist standardmässig an, nur ein ausdrückliches false schaltet sie aus', () => {
  assert.equal(normalizeConfig({}).pv.nowcast, true);
  assert.equal(normalizeConfig({ pv: { factor: 0.8 } }).pv.nowcast, true);
  assert.equal(normalizeConfig({ pv: { nowcast: false } }).pv.nowcast, false);
});

test('PvFeed: Nowcast rechnet nur den Rest ab dem Zeitpunkt mit dem Verhältnis, die Basis bleibt unverändert', () => {
  const feed = new PvFeed(null, () => {}, mem());
  feed.setExternal(hourly(), at(7));
  const now = at(11);
  const base = feed.remainingTodayKwh(now, TZ);
  feed.setNowcast({ ratio: 0.5, fromMs: now, toMs: at(24) });
  assert.ok(Math.abs(feed.remainingTodayKwh(now, TZ) - base * 0.5) < 1e-9, 'Rest halbiert');
  assert.ok(Math.abs(feed.remainingTodayBaseKwh(now, TZ) - base) < 1e-9, 'Basis unverändert');
  assert.ok(Math.abs(feed.nowKw(at(12, 30)) - 1.2) < 1e-9, 'laufender Slot (2.4 kW) mit Verhältnis');
  assert.ok(Math.abs(feed.tomorrowKwh(now, TZ) - 0) < 1e-9, 'morgen unberührt');
  feed.setNowcast(null);
  assert.ok(Math.abs(feed.remainingTodayKwh(now, TZ) - base) < 1e-9, 'aus = wie vorher');
});

test('PvFeed: eine neue Prognose während der Nachführung wird ebenfalls skaliert', () => {
  const feed = new PvFeed(null, () => {}, mem());
  feed.setExternal(hourly(), at(7));
  feed.setNowcast({ ratio: 2, fromMs: at(11), toMs: at(24) });
  feed.setExternal(hourly().map((s) => ({ ...s, kwh: s.kwh * 2 })), at(11, 5));
  assert.ok(Math.abs(feed.remainingTodayKwh(at(11, 10), TZ) - 2 * feed.remainingTodayBaseKwh(at(11, 10), TZ)) < 1e-9);
});

function playMorning(pa, lp, { pvW, remaining, to }) {
  for (let min = 5 * 60; min <= to * 60; min += 5) {
    const t = at(Math.floor(min / 60), min % 60);
    pa.record({
      nowMs: t, houseW: 800, pvW: pvW(min / 60), remainingKwh: remaining(min / 60), loadProfile: lp,
    });
  }
}

test('PlanAccuracy.nowcastToday: erst ab 10:30, Verhältnis gemessen/prognostiziert, begrenzt, ohne Morgenprognose keins', () => {
  const lp = new LoadProfile(mem(), TZ);
  const remaining = (h) => (h < 6 ? 24 : (h > 18 ? 0 : 2 * (18 - h)));
  const pv = (h) => (h >= 5 && h < 18 ? 1000 : 0);
  const early = new PlanAccuracy(mem(), TZ);
  playMorning(early, lp, { pvW: pv, remaining, to: 9 });
  assert.equal(early.nowcastToday(at(9)), null, 'vor 10:30 gibt es nichts');
  const pa = new PlanAccuracy(mem(), TZ);
  playMorning(pa, lp, { pvW: pv, remaining, to: 11 });
  const n = pa.nowcastToday(at(11));
  assert.ok(n, 'nach 10:30 da');
  assert.ok(Math.abs(n.ratio - 0.5) < 0.05, `Verhältnis ca. 0.5, war ${n.ratio}`);
  const strong = new PlanAccuracy(mem(), TZ);
  playMorning(strong, lp, { pvW: () => 9000, remaining, to: 11 });
  assert.equal(strong.nowcastToday(at(11)).ratio, 2, 'nach oben auf 2 begrenzt');
  const dark = new PlanAccuracy(mem(), TZ);
  playMorning(dark, lp, { pvW: () => 10, remaining, to: 11 });
  assert.equal(dark.nowcastToday(at(11)).ratio, 0.3, 'nach unten auf 0.3 begrenzt');
  const flat = new PlanAccuracy(mem(), TZ);
  playMorning(flat, lp, { pvW: pv, remaining: () => 1, to: 11 });
  assert.equal(flat.nowcastToday(at(11)), null, 'Morgenprognose unter 0.5 kWh: kein Urteil');
});

function makeRunner(cfgIn = {}) {
  const config = normalizeConfig({ enabled: true, silent: false, ...cfgIn });
  const pv = new PvFeed(null, () => {});
  pv.setExternal(hourly(), at(7));
  const runner = new EmsRunner({
    planLog: new PlanLog(mem()), getConfig: () => config, prices: new PriceFeed(() => ({})), pv, inputs: {}, actuators: {},
    shadowLog: new ShadowLog(mem()), chargerLog: new ShadowLog(mem(), TZ, 'charger'), store: mem(),
  });
  return { runner, pv, config };
}

test('Runner: Nachführung greift mit dem Tagesverhältnis, schreibt pro Tag genau einen Protokolleintrag, Messung liest die Basis', () => {
  const { runner, pv, config } = makeRunner();
  runner.planAccuracy = { nowcastToday: () => ({ ratio: 0.5, morningFc: 2, morningAct: 1, restFc: 6 }) };
  const base = pv.remainingTodayBaseKwh(at(11), TZ);
  runner._updateNowcast(config, at(11));
  assert.ok(pv.nowcast && pv.nowcast.ratio === 0.5);
  assert.ok(Math.abs(pv.remainingTodayKwh(at(11), TZ) - base / 2) < 1e-9);
  assert.ok(Math.abs(runner._pvRemainingBase(at(11)) - base) < 1e-9, 'Messung bleibt auf den unveränderten Werten');
  assert.equal(runner.sunEvents.length, 1);
  assert.equal(runner.nowcastInfo.ratio, 0.5);
  assert.ok(Math.abs(runner.nowcastInfo.restNow - Math.round(base * 5) / 10) < 0.06);
  runner._updateNowcast(config, at(11, 30));
  runner._updateNowcast(config, at(14));
  assert.equal(runner.sunEvents.length, 1, 'ein Eintrag pro Tag');
  const next = at(11) + 24 * 3600 * 1000;
  pv.setExternal(hourly().map((x) => ({ ...x, start: new Date(Date.parse(x.start) + 24 * 3600 * 1000).toISOString() })), next - 3600 * 1000);
  runner._updateNowcast(config, next);
  assert.equal(runner.sunEvents.length, 2, 'am nächsten Tag wieder einer');
});

test('Runner: ausgeschaltet oder ohne Messung bleibt die Prognose unverändert', () => {
  const off = makeRunner({ pv: { nowcast: false } });
  off.runner.planAccuracy = { nowcastToday: () => ({ ratio: 0.5, morningFc: 2, morningAct: 1, restFc: 6 }) };
  off.runner._updateNowcast(off.config, at(11));
  assert.equal(off.pv.nowcast, null);
  assert.equal(off.runner.nowcastInfo, null);
  assert.equal(off.runner.sunEvents.length, 0);
  const none = makeRunner();
  none.runner.planAccuracy = { nowcastToday: () => null };
  none.runner._updateNowcast(none.config, at(11));
  assert.equal(none.pv.nowcast, null);
  assert.equal(none.runner.sunEvents.length, 0);
  // wieder ausgeschaltet nach einem aktiven Tag
  const { runner, pv, config } = makeRunner();
  runner.planAccuracy = { nowcastToday: () => ({ ratio: 0.5, morningFc: 2, morningAct: 1, restFc: 6 }) };
  runner._updateNowcast(config, at(11));
  config.pv.nowcast = false;
  runner._updateNowcast(config, at(12));
  assert.equal(pv.nowcast, null);
});

test('Protokoll-Widget: Sonnen-Einträge als eigener Bereich mit Prozent und Rest des Tages', () => {
  const cfg = normalizeConfig({ enabled: true, silent: false });
  const d = protocolWidget({
    cfg,
    sunEvents: [{ ts: at(11), day: '2026-11-10', ratio: 0.4, restBase: 3, restNow: 1.2 }],
    consumerEvents: [], batteryEvents: [], hwEvents: [], fuseEvents: [], chargerEvents: [], tz: TZ, nowMs: at(12),
  });
  assert.ok(d.kinds.includes('pv'));
  const r = d.rows.find((x) => x.kind === 'pv');
  assert.equal(r.code, 'pv.nowcast');
  assert.equal(r.pct, 40);
  assert.equal(r.restBase, 3);
  assert.equal(r.restNow, 1.2);
  assert.equal(r.sim, false);
  assert.equal(r.cmd, false);
});

test('Runner: kein Protokolleintrag, wenn die Nachführung nichts ändert (Verhältnis um 1 oder keine Sonne mehr übrig)', () => {
  const near = makeRunner();
  near.runner.planAccuracy = { nowcastToday: () => ({ ratio: 1.05, morningFc: 2, morningAct: 2.1, restFc: 6 }) };
  near.runner._updateNowcast(near.config, at(11));
  assert.equal(near.runner.sunEvents.length, 0, 'Verhältnis 1.05: kein Eintrag');
  assert.ok(near.runner.nowcastInfo, 'die Statusanzeige gibt es trotzdem');
  const late = makeRunner();
  late.runner.planAccuracy = { nowcastToday: () => ({ ratio: 0.3, morningFc: 0.8, morningAct: 0.1, restFc: 0 }) };
  late.runner._updateNowcast(late.config, at(20, 30));
  assert.equal(late.runner.sunEvents.length, 0, 'abends ohne Rest-Sonne: kein Eintrag');
});
