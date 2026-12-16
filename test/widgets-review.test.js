'use strict';

// Widgets: Befunde aus dem Review vom 15.12.2026 (Paket P4)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { fuseWidget, protocolWidget, consumersWidget } = require('../lib/WidgetData');
const { ShadowLog } = require('../lib/ems/ShadowLog');

const root = path.join(__dirname, '..');
const TZ = 'Europe/Zurich';
const NOW = Date.UTC(2026, 11, 7, 16, 50);
const locales = Object.fromEntries(['de', 'en', 'fr', 'it'].map((l) => [l, JSON.parse(fs.readFileSync(path.join(root, `locales/${l}.json`), 'utf8'))]));
const lookup = (tree, key) => key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), tree);

/** Widget-Seite ausführen; liefert Zugriff auf die Seite und den Abruf-Timer. */
async function runWidget(file, apiPath, dataFn, { buttons = [] } = {}) {
  const html = fs.readFileSync(path.join(root, file), 'utf8');
  const code = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.includes('function onHomeyReady')).join(';');
  const rootEl = {
    id: 'root', innerHTML: '', textContent: '', style: {}, addEventListener() {}, querySelector: () => null,
    querySelectorAll: (sel) => (sel === 'button[data-id]' || sel === 'button[data-mode]' ? buttons.filter((x) => x.getAttribute(sel.slice(7, -1)) !== null) : []),
  };
  const els = { root: rootEl };
  const el = (id) => els[id] || (els[id] = { id, innerHTML: '', textContent: '', style: {}, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null });
  const timers = [];
  const Homey = {
    __: (k) => { const v = lookup(locales.de, k); return typeof v === 'string' ? v : `«${k}»`; },
    api: async (method, p) => { assert.equal(p, apiPath); return JSON.parse(JSON.stringify(dataFn())); },
    ready() {}, setHeight() {},
  };
  const ctx = vm.createContext({
    document: { getElementById: el, body: { scrollHeight: 100 }, querySelectorAll: () => [], addEventListener() {}, documentElement: { style: {} } },
    window: {}, console, setInterval: (f) => { timers.push(f); return 1; }, setTimeout: () => 0, clearTimeout() {}, Math, JSON, Date, Number, String, Object, Array, isFinite, parseFloat,
  });
  vm.runInContext(`${code}\nthis.__ready = onHomeyReady;`, ctx);
  ctx.__ready(Homey);
  const tick = () => new Promise((r) => setImmediate(r));
  await tick(); await tick();
  return { root: rootEl, timers, tick };
}

const cfg = { enabled: true, silent: false, fuse: { enabled: true, live: true } };
const cur = {
  at: NOW, live: true, limitA: 35, phasesA: [12, 3, 4], maxA: 12, phase: 1, over: false, capAmps: null, shed: [], error: null,
};

test('Hausanschluss: ist das EMS aus, zeigt das Widget das und keine alten Werte', async () => {
  const off = fuseWidget({ shadow: { deviceExists: true, config: cfg, fuse: cur }, tz: TZ, nowMs: NOW + 5000, active: false });
  assert.equal(off.active, false);
  assert.equal(off.maxA, undefined, 'keine alten Ampere-Werte');
  const on = fuseWidget({ shadow: { deviceExists: true, config: cfg, fuse: cur }, tz: TZ, nowMs: NOW + 5000 });
  assert.equal(on.maxA, 12);
  assert.equal(on.active, undefined);
  const page = await runWidget('widgets/fuse/public/index.html', '/fuse', () => off);
  assert.match(page.root.innerHTML, /Energiemanagement ist aus/);
  assert.doesNotMatch(page.root.innerHTML, /12\.0 A|12 A/);
});

test('Hausanschluss: veraltete Werte (älter als 5 Minuten) tragen einen Hinweis', async () => {
  const d = fuseWidget({ shadow: { deviceExists: true, config: cfg, fuse: cur }, tz: TZ, nowMs: NOW + 400000 });
  assert.equal(d.ageS, 400);
  const page = await runWidget('widgets/fuse/public/index.html', '/fuse', () => d);
  assert.match(page.root.innerHTML, /Werte veraltet/);
  const fresh = fuseWidget({ shadow: { deviceExists: true, config: cfg, fuse: cur }, tz: TZ, nowMs: NOW + 40000 });
  const page2 = await runWidget('widgets/fuse/public/index.html', '/fuse', () => fresh);
  assert.doesNotMatch(page2.root.innerHTML, /Werte veraltet/);
});

test('Hausanschluss: die neuen Texte gibt es in allen vier Sprachen', () => {
  for (const l of ['de', 'en', 'fr', 'it']) {
    for (const k of ['emsOff', 'stale']) assert.equal(typeof lookup(locales[l], `fuseWidget.${k}`), 'string', `${l}: fuseWidget.${k}`);
  }
});

test('Protokoll: die Beschriftung «Simulation» gilt für den Zeitpunkt des Eintrags, nicht für den heutigen Stand', () => {
  const log = new ShadowLog({ get() {}, set() {} }, TZ, 'charger');
  log.record({
    nowMs: NOW - 3600000, soc: 50, mine: { mode: 'solar_ev', reason: 'Überschuss' }, connected: true, live: true,
  });
  log.record({
    nowMs: NOW - 1800000, soc: 50, mine: { mode: 'holding', reason: 'wartet' }, connected: true,
  });
  assert.equal(log.events[0].live, true);
  assert.equal('live' in log.events[1], false, 'ohne Angabe bleibt der Eintrag wie früher');
  const d = protocolWidget({
    cfg: { silent: false, consumers: [], charger: { id: 'wb', live: false } }, tz: TZ, nowMs: NOW, chargerEvents: log.events,
  });
  const car = d.rows.filter((r) => r.kind === 'car');
  const live = car.find((r) => r.code === 'car.solar_ev');
  assert.equal(live.sim, false, 'damals live (nicht Simulation), obwohl die Wallbox heute im Testbetrieb ist');
  const old = car.find((r) => r.code === 'car.holding');
  if (old) assert.equal(old.sim, true, 'ohne Angabe gilt der heutige Stand');
});

test('Verbraucher-Widget: Felder, die sich ständig ändern und nie angezeigt werden, sind nicht mehr in der Antwort', () => {
  const shadow = {
    deviceExists: true,
    config: { enabled: true, silent: false, charger: { id: 'wb', live: true }, car: { deviceId: 'car' }, consumers: [] },
    charger: { current: { mine: { mode: 'solar_ev', reason: 'x' }, pvW: 3200, gridW: -2100 } },
    car: { soc: 40, connected: true },
  };
  const w = consumersWidget({ shadow, consumerCurrent: [], tz: TZ, nowMs: NOW });
  assert.ok(w.car);
  for (const k of ['pvW', 'gridW', 'mode']) assert.equal(k in w.car, false, k);
});

test('Verbraucher-Widget: nach dem ersten Druck auf «Jetzt starten» wird die Bestätigung nicht überzeichnet', async () => {
  const consumer = (reason) => ({
    id: 'gwa', name: 'Geschirrspüler', isProgram: true, canStart: true, live: true, blocked: null, armed: false, reason, icon: 'dishwasher',
  });
  let data = { ems: true, refs: null, car: null, sgready: null, dhw: null, consumers: [consumer('A')] };
  let clicked = null;
  const btn = {
    attrs: {}, textContent: 'Jetzt starten', style: {}, disabled: false,
    getAttribute(n) { return this.attrs[n] === undefined ? (n === 'data-id' ? 'gwa' : null) : this.attrs[n]; },
    setAttribute(n, v) { this.attrs[n] = v; },
    removeAttribute(n) { delete this.attrs[n]; },
    addEventListener(t, f) { clicked = f; },
  };
  const page = await runWidget('widgets/consumers/public/index.html', '/consumers', () => data, { buttons: [btn] });
  assert.ok(clicked, 'der Knopf ist verdrahtet');
  const htmlBefore = page.root.innerHTML;
  clicked(); // erster Druck: fragt nach
  assert.equal(btn.getAttribute('data-armed'), '1');
  data = { ...data, consumers: [consumer('B')] }; // der Abruf bringt etwas Neues
  await page.timers[0](); await page.tick();
  assert.equal(page.root.innerHTML, htmlBefore, 'während der Bestätigung nicht neu gezeichnet');
});

test('Verbraucher-Widget: ein Lademodus wird erst nach Bestätigung gesetzt, und nur einer fragt nach', async () => {
  const car = {
    soc: 50, connected: true, targetSoc: null, departureDate: null, departureTime: null, sharePct: null, state: null, reason: '', needKwh: null, window: null, chargeMode: 'auto', carReady: true, live: true, controls: null,
  };
  const data = { ems: true, refs: null, car, sgready: null, dhw: null, consumers: [] };
  const mk = (mode, text) => {
    const b = {
      className: mode === 'auto' ? 'on' : '', attrs: {}, textContent: text, style: {}, disabled: false,
      getAttribute(n) { return this.attrs[n] === undefined ? (n === 'data-mode' ? mode : null) : this.attrs[n]; },
      setAttribute(n, v) { this.attrs[n] = v; },
      removeAttribute(n) { delete this.attrs[n]; },
      addEventListener(t, f) { this.click = f; },
    };
    return b;
  };
  const buttons = [mk('auto', 'Automatik'), mk('surplus', 'Nur Überschuss'), mk('now', 'Sofort')];
  const [auto, surplus, now] = buttons;
  await runWidget('widgets/consumers/public/index.html', '/consumers', () => data, { buttons });
  auto.click(); // schon gewählt: nichts
  assert.equal(auto.getAttribute('data-armed'), null);
  surplus.click();
  assert.equal(surplus.getAttribute('data-armed'), '1');
  assert.notEqual(surplus.textContent, 'Nur Überschuss');
  now.click(); // anderer Modus: der vorige fragt nicht mehr
  assert.equal(surplus.getAttribute('data-armed'), null);
  assert.equal(surplus.textContent, 'Nur Überschuss');
  assert.equal(now.disabled, false, 'noch nicht gesendet');
  now.click(); // Bestätigung
  assert.equal(now.disabled, true, 'gesendet');
});
