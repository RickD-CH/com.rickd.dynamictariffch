'use strict';

// «Vorzeichen umkehren» für Netzzähler, Solar-Wechselrichter und Hausverbrauch: Standard unverändert, Umkehr nur in
// Inputs.chargerInputs, Anzeige «Die App liest: …» in den Einstellungen und Warnung auf «Heute» bei negativer Erzeugung.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { normalizeConfig } = require('../lib/ems/Config');
const { Inputs } = require('../lib/ems/Inputs');

const emsJs = fs.readFileSync(path.join(__dirname, '../settings/ems.js'), 'utf8');

async function read(values, devices = {}) {
  const dev = (v) => ({ available: true, capabilitiesObj: { measure_power: { value: v } } });
  const all = { em: dev(values.grid), pv: dev(values.pv), hs: dev(values.house) };
  const inputs = new Inputs({}, () => {});
  inputs._api = async () => ({ devices: { getDevice: async ({ id }) => all[id] } });
  const cfg = normalizeConfig({ devices: {
    meter: { id: 'em', ...(devices.meter || {}) }, house: { id: 'hs', ...(devices.house || {}) }, inverter: { id: 'pv', ...(devices.inverter || {}) },
  }, charger: { id: '' } });
  return { cfg, i: await inputs.chargerInputs(cfg) };
}

test('Standard: nichts wird umgekehrt (Netz, Haus, PV unverändert, Haken aus)', async () => {
  const { cfg, i } = await read({ grid: -800, pv: 3200, house: 450 });
  assert.deepEqual([i.gridW, i.pvW, i.houseW], [-800, 3200, 450]);
  assert.deepEqual([cfg.devices.meter.invert, cfg.devices.house.invert, cfg.devices.inverter.invert], [false, false, false]);
});

test('Umkehren wirkt je Gerät einzeln und nur auf das gewählte', async () => {
  let r = await read({ grid: 800, pv: 3200, house: 450 }, { meter: { invert: true } });
  assert.deepEqual([r.i.gridW, r.i.pvW, r.i.houseW], [-800, 3200, 450]);
  r = await read({ grid: 800, pv: -3200, house: -450 }, { inverter: { invert: true }, house: { invert: true } });
  assert.deepEqual([r.i.gridW, r.i.pvW, r.i.houseW], [800, 3200, 450]);
});

test('Umkehren: 0 bleibt 0 (kein «-0»), fehlender Wert bleibt null, nur ein echtes true zählt', async () => {
  const r = await read({ grid: 0, pv: null, house: 5 }, { meter: { invert: true }, inverter: { invert: true } });
  assert.ok(Object.is(r.i.gridW, 0));
  assert.equal(r.i.pvW, null);
  const s = await read({ grid: 500, pv: 1, house: 1 }, { meter: { invert: 'true' } });
  assert.equal(s.i.gridW, 500, 'Text statt true wird nicht als Umkehr gelesen');
  assert.equal(s.cfg.devices.meter.invert, false);
});

test('Ein ausgefallener Zähler bleibt «nicht lesbar», auch mit Umkehr', async () => {
  const inputs = new Inputs({}, () => {});
  inputs._api = async () => ({ devices: { getDevice: async () => ({ available: false, capabilitiesObj: { measure_power: { value: 900 } } }) } });
  const cfg = normalizeConfig({ devices: { meter: { id: 'em', invert: true }, house: { id: 'em' }, inverter: { id: '' } }, charger: { id: '' } });
  assert.equal((await inputs.chargerInputs(cfg)).gridW, null);
});

// ---------------------------------------------------------------- Seite
async function open({ lang = 'de', meter = {}, inverter = {}, house = {}, pvW = null, values = { em: 800, pv: 3200, hs: 450 } }) {
  const els = new Map();
  const handlers = {};
  const el = (id) => {
    if (!els.has(id)) els.set(id, { id, innerHTML: '', textContent: '', value: '', checked: false, hidden: false, classList: { contains: () => true, toggle() {} }, addEventListener: (t, f) => { handlers[id + ':' + t] = f; } });
    return els.get(id);
  };
  const ctx = { document: { getElementById: el }, window: {}, setInterval: () => 0, console, Object, Promise, Date, Number, isFinite, String, JSON, Math };
  vm.createContext(ctx);
  vm.runInContext(emsJs, ctx);
  const config = normalizeConfig({
    enabled: true,
    devices: { meter: { id: 'em', ...meter }, house: { id: 'hs', ...house }, inverter: { id: 'pv', ...inverter } },
    charger: { enabled: true, id: '' },
  });
  const dev = (id, name, v) => ({ id, name, class: 'sensor', available: true, caps: ['measure_power'], values: { measure_power: v }, units: { measure_power: 'W' } });
  const res = {
    'GET /ems/shadow': { enabled: true, deviceExists: true, priceDevice: true, shadow: true, config, pv: {}, current: null, charger: { current: pvW === null ? null : { pvW, mine: { mode: 'idle' } } }, commands: [] },
    'GET /ems/consumers': { current: [], events: [] },
    'GET /ems/devices': { devices: [dev('em', 'Netz', values.em), dev('pv', 'Solar', values.pv), dev('hs', 'Haus', values.hs)] },
    'GET /ems/flows': { flows: [] }, 'GET /meters': null, 'GET /ems/command-flows': { ok: false },
  };
  const api = (m, p) => Promise.resolve(res[`${m} ${p}`]);
  await ctx.window.EmsUi.init(api, lang);
  return { els, ctx, el, main: () => els.get('ems-view-main').innerHTML, devices: () => el('ems-view-devices').innerHTML, handlersFor: () => ({ click: handlers['ems-view-devices:click'], change: handlers['ems-view-devices:change'] }) };
}

test('Heute: Warnung bei negativer Erzeugung (unter −100 W), sonst nicht', async () => {
  assert.match((await open({ pvW: -1200 })).main(), /Der Solar-Wechselrichter meldet -1200 W \(negativ\)\..*Vorzeichen umkehren/);
  assert.doesNotMatch((await open({ pvW: -40 })).main(), /meldet -40 W/, 'kleine Werte (Eigenverbrauch bei Nacht) sind kein Alarm');
  assert.doesNotMatch((await open({ pvW: 2800 })).main(), /negativ/);
  assert.doesNotMatch((await open({ pvW: null })).main(), /negativ/);
});

test('Warnung bei negativer Erzeugung in allen vier Sprachen', async () => {
  const exp = { de: /meldet -900 W \(negativ\)/, en: /reports -900 W \(negative\)/, fr: /indique -900 W \(négatif\)/, it: /indica -900 W \(negativo\)/ };
  for (const [lang, re] of Object.entries(exp)) assert.match((await open({ lang, pvW: -900 })).main(), re, lang);
});

test('Texte zum Umkehren und zur Anzeige in allen vier Sprachen vorhanden', () => {
  for (const key of ['invert', 'invertGridH', 'invertPvH', 'invertHouseH', 'readsGrid', 'dirImport', 'dirExport', 'readsPv', 'readsHouse', 'pvNegWarn']) {
    const n = (emsJs.match(new RegExp('\\b' + key + ": '", 'g')) || []).length;
    assert.equal(n, 4, key + ' in de/en/fr/it');
  }
});

const tgt = (attrs, id) => ({ id, checked: false, getAttribute: (n) => (n in attrs ? attrs[n] : null), parentNode: null });

test('Einrichten: Haken und «Die App liest: …» bei Netz, Solar und Haus; der Haken wirkt auf die Anzeige', async () => {
  const r = await open({});
  // Bereiche aufklappen
  const handlers = r.handlersFor();
  for (const k of ['src-grid', 'src-pv', 'src-house']) handlers.click({ target: tgt({ 'data-ems-open': k }), preventDefault() {} });
  let html = r.devices();
  assert.match(html, /id="ems-inv-grid"/);
  assert.match(html, /id="ems-inv-pv"/);
  assert.match(html, /id="ems-inv-house"/);
  assert.match(html, /Die App liest: Bezug 800 W/);
  assert.match(html, /Die App liest: Erzeugung 3(&#39;|’|\.|,)?200 W/);
  assert.match(html, /Die App liest: Verbrauch 450 W/);
  assert.match(html, /Bezug positiv, Einspeisung negativ/);
  // Haken Netz einschalten -> Anzeige dreht auf Einspeisung (nach dem nächsten Neuzeichnen)
  r.el('ems-inv-grid').checked = true;
  handlers.change({ target: tgt({}, 'ems-inv-grid') });
  handlers.click({ target: tgt({ 'data-ems-open': 'src-house' }), preventDefault() {} });
  handlers.click({ target: tgt({ 'data-ems-open': 'src-house' }), preventDefault() {} });
  html = r.devices();
  assert.match(html, /Die App liest: Einspeisung 800 W/);
  assert.match(html, /id="ems-inv-grid" type="checkbox" checked/);
});
