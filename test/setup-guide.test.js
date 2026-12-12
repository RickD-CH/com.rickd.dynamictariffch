'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

function load(file) {
  const ctx = { window: {}, document: { getElementById: () => null } };
  vm.createContext(ctx);
  vm.runInContext(read(file), ctx);
  return ctx.window;
}

const guide = () => load('settings/setup.js').SetupGuide;
const fresh = { total: { configured: false, importKwh: 0, exportKwh: 0 }, reports: {}, setup: { meters: false } };

test('SetupGuide: erst Zähler, dann Referenztarif, dann warten', () => {
  const g = guide();
  const html = g.checklistHtml('de', g.state(fresh));
  const order = ['Zähler wählen', 'Referenztarif eintragen', 'Kurz warten'].map((t) => html.indexOf(t));
  assert.ok(order[0] > 0 && order[0] < order[1] && order[1] < order[2], order.join(','));
  assert.match(html, /data-setup-go="meters"/);
  assert.match(html, /data-setup-go="ref"/);
});

test('SetupGuide: Kosten ohne Zähler zeigt eine Karte, mit Zählern ohne Tarif einen Knopf', () => {
  const g = guide();
  const empty = g.state(fresh);
  assert.match(g.costEmptyHtml('de', empty), /noch nicht eingerichtet.*Zwei Angaben fehlen/s);
  assert.equal(g.costRefButtonHtml('de', empty), '');

  const meters = g.state({ ...fresh, setup: { meters: true, nextReadAt: Date.UTC(2026, 11, 12, 13, 45) } });
  assert.equal(g.costEmptyHtml('de', meters), '', 'Tabelle bleibt');
  assert.match(g.costRefButtonHtml('de', meters), /data-setup-go="ref"/);
  assert.match(g.checklistHtml('de', meters), /Nächste Ablesung um 14:45/);

  const done = g.state({ total: { configured: true, importKwh: 3, exportKwh: 0 }, reports: { import: 1 }, setup: { meters: true } });
  assert.equal(g.costEmptyHtml('de', done), '');
  assert.equal(g.costRefButtonHtml('de', done), '');
  assert.doesNotMatch(g.checklistHtml('de', done), /data-setup-go/);
});

test('SetupGuide: per Flow gemeldete Zähler gelten auch ohne gewähltes Gerät', () => {
  const g = guide();
  assert.equal(g.state({ ...fresh, reports: { import: 1700000000000 } }).meters, true);
});

test('SetupGuide: «Nächster Schritt» verschwindet, wenn alles da ist oder weggeklickt', () => {
  const g = guide();
  assert.match(g.nextStepHtml('de', g.state(fresh), false), /Nächster Schritt: Zähler wählen/);
  assert.match(g.nextStepHtml('de', g.state({ ...fresh, setup: { meters: true } }), false), /Nächster Schritt: Referenztarif/);
  assert.equal(g.nextStepHtml('de', g.state(fresh), true), '');
  assert.equal(g.nextStepHtml('de', { meters: true, ref: true }, false), '');
  for (const lang of ['de', 'en', 'fr', 'it']) assert.match(g.nextStepHtml(lang, g.state(fresh), false), /data-setup-dismiss/);
});

test('SetupNav: öffnet auf den Preisen, auf EMS erst mit Gerät und eingerichteten Preisen', () => {
  const els = new Map();
  const el = (id) => {
    if (!els.has(id)) els.set(id, { hidden: false, classList: { toggle: () => {} }, addEventListener: () => {} });
    return els.get(id);
  };
  const ctx = { window: {}, document: { getElementById: el } };
  vm.createContext(ctx);
  vm.runInContext(read('settings/setupnav.js'), ctx);
  const nav = ctx.window.SetupNav;
  nav.preferEms();
  assert.equal(el('setup-view-price').hidden, false, 'Preise noch nicht eingerichtet');
  nav.setPricesReady(true);
  assert.equal(el('setup-view-ems').hidden, false);
  nav.go('price');
  nav.preferEms();
  nav.setPricesReady(true);
  assert.equal(el('setup-view-price').hidden, false, 'eigene Wahl bleibt');
});

test('Hinweis zum Koppeln und Platzhalter in vier Sprachen', () => {
  for (const lang of ['de', 'en', 'fr', 'it']) {
    const j = JSON.parse(read(`locales/${lang}.json`));
    assert.ok(j.device.setupNotification, lang);
    assert.doesNotMatch(j.pair.chooseLogin, /Messpunkt|metering|mesure|misura/i, 'Knopf nennt keine bestimmten Angaben: ' + lang);
  }
  const compose = JSON.parse(read('drivers/innostrom/driver.compose.json'));
  const views = [...compose.pair, ...compose.repair].filter((v) => v.template === 'login_credentials');
  assert.equal(views.length, 2);
  for (const v of views) {
    for (const lang of ['de', 'en', 'fr', 'it']) assert.ok(v.options.usernamePlaceholder[lang] && v.options.passwordPlaceholder[lang], lang);
  }
});

function priceDevice({ settings = {}, meters = null, devices = 1 } = {}) {
  const Module = require('node:module');
  const origLoad = Module._load;
  Module._load = function patched(request, ...rest) {
    if (request === 'homey') return { Device: class {}, Driver: class {}, App: class {} };
    return origLoad.call(this, request, ...rest);
  };
  const InnostromDevice = require('../drivers/innostrom/device');
  Module._load = origLoad;
  const device = new InnostromDevice();
  const store = { ...settings };
  const sent = [];
  device.homey = {
    __: (k) => k,
    app: { meters: meters ? { getConfig: () => meters } : undefined },
    settings: { get: (k) => store[k], set: (k, v) => { store[k] = v; } },
    notifications: { createNotification: async (n) => sent.push(n.excerpt) },
  };
  device.driver = { getDevices: () => Array.from({ length: devices }) };
  return { device, sent };
}

const chosen = (enabled, deviceId = 'm1') => ({
  enabled, intervalMin: 15, sources: { import: { deviceId }, export: { deviceId: '' } },
});

test('Gerät: Zähler gelten erst als gewählt, wenn das Lesen ein ist; nächste Ablesung im Raster', () => {
  const now = new Date(Date.UTC(2026, 11, 12, 13, 37, 30));
  assert.deepEqual(priceDevice().device._setupState(now), { meters: false, nextReadAt: null });
  assert.equal(priceDevice({ meters: chosen(false) }).device._setupState(now).meters, false);
  assert.equal(priceDevice({ meters: chosen(true, '') }).device._setupState(now).meters, false);
  assert.deepEqual(priceDevice({ meters: chosen(true) }).device._setupState(now), { meters: true, nextReadAt: Date.UTC(2026, 11, 12, 13, 45) });
});

test('Gerät: Hinweis nach dem Koppeln kommt genau einmal und nur, wenn noch nichts eingerichtet ist', async () => {
  const first = priceDevice();
  await first.device._notifySetupOnce();
  await first.device._notifySetupOnce();
  assert.deepEqual(first.sent, ['device.setupNotification']);

  for (const opts of [{ devices: 2 }, { meters: chosen(true) }, { settings: { ref_periods: [{ from: '2026-01-01', price: 26, feedIn: 10 }] } }]) {
    const other = priceDevice(opts);
    await other.device._notifySetupOnce();
    assert.deepEqual(other.sent, [], JSON.stringify(Object.keys(opts)));
  }
});

test('Einrichtung: ein eingetragener Referenztarif zählt sofort, nicht erst nach dem ersten verglichenen Tag', () => {
  const g = guide();
  const fresh = { setup: { meters: true, ref: true }, total: { configured: false } };
  assert.equal(g.state(fresh).ref, true);
  assert.doesNotMatch(g.costRefButtonHtml('de', g.state(fresh)), /data-setup-go="ref"/);
  assert.equal(g.state({ setup: { ref: false }, total: {} }).ref, false);
});

test('Kostendaten werden nach einer Ablesung innert einer Minute gesichert', () => {
  const { device } = priceDevice();
  let delay = null;
  device.homey.setTimeout = (fn, ms) => { delay = ms; return 1; };
  device._updateCostCapabilities = async () => {};
  device._markCostDirty();
  assert.ok(delay > 0 && delay <= 60 * 1000, String(delay));
});
