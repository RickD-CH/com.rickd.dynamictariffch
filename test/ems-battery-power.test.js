'use strict';

// Batterieleistung universell lesen: ein Wert (+ lädt), Zustand ohne Leistung, zwei Werte (Laden/Entladen getrennt),
// Vorzeichen umkehren. Dazu die Wirkungsprüfung mit Richtung statt Leistung, Vorzeichen-Abgleich und «fast voll».
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { normalizePower, readBatteryPower, directionOfState } = require('../lib/ems/planner/batteryPower');
const { makeFollowState, stepBatteryFollow } = require('../lib/ems/planner/batteryFollow');
const { normalizeConfig } = require('../lib/ems/Config');
const { Inputs } = require('../lib/ems/Inputs');

const caps = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { value: v }]));

test('Lesen automatisch: measure_power (+ lädt, - entlädt), sonst Zustand, sonst nichts', () => {
  assert.deepEqual(readBatteryPower(caps({ measure_power: 2400 }), {}), { powerW: 2400, direction: 'charging', source: 'power' });
  assert.deepEqual(readBatteryPower(caps({ measure_power: -1800 }), undefined), { powerW: -1800, direction: 'discharging', source: 'power' });
  assert.equal(readBatteryPower(caps({ measure_power: 20 }), {}).direction, 'idle', 'unter 50 W ruht die Batterie');
  assert.deepEqual(readBatteryPower(caps({ battery_charging_state: 'discharging' }), {}), { powerW: null, direction: 'discharging', source: 'state' });
  assert.equal(readBatteryPower(caps({ battery_charging_state: 'charging' }), {}).direction, 'charging');
  assert.equal(readBatteryPower(caps({ battery_charging_state: 'idle' }), {}).direction, 'idle');
  assert.deepEqual(readBatteryPower(caps({ measure_battery: 50 }), {}), { powerW: null, direction: null, source: 'none' });
  assert.equal(readBatteryPower(caps({ measure_power: 100, battery_charging_state: 'discharging' }), {}).source, 'power', 'Leistung geht vor Zustand');
  assert.equal(readBatteryPower(caps({ measure_power: null }), {}).powerW, null);
  assert.equal(directionOfState('Entladen (discharging)'), 'discharging');
  assert.equal(directionOfState('xyz'), null);
});

test('Lesen mit Vorzeichen umkehren: Leistung und Zustand drehen', () => {
  const inv = { invert: true };
  assert.equal(readBatteryPower(caps({ measure_power: -3000 }), inv).powerW, 3000);
  assert.equal(readBatteryPower(caps({ measure_power: -3000 }), inv).direction, 'charging');
  assert.equal(readBatteryPower(caps({ battery_charging_state: 'charging' }), inv).direction, 'discharging');
});

test('Lesen mit zwei Feldern: Laden minus Entladen, Beträge (auch wenn das Entladen negativ gemeldet wird)', () => {
  const split = { mode: 'split', chargeCapability: 'measure_power.batt_charge', dischargeCapability: 'measure_power.batt_discharge' };
  assert.deepEqual(readBatteryPower(caps({ 'measure_power.batt_charge': 0, 'measure_power.batt_discharge': 2400 }), split), { powerW: -2400, direction: 'discharging', source: 'split' });
  assert.equal(readBatteryPower(caps({ 'measure_power.batt_charge': 3000, 'measure_power.batt_discharge': 0 }), split).powerW, 3000);
  assert.equal(readBatteryPower(caps({ 'measure_power.batt_charge': 0, 'measure_power.batt_discharge': -900 }), split).powerW, -900);
  assert.equal(readBatteryPower(caps({ 'measure_power.batt_charge': 1200 }), split).powerW, 1200, 'ein Feld genügt');
  assert.equal(readBatteryPower(caps({ measure_power: 500 }), split).source, 'none', 'im Modus «zwei Werte» zählt measure_power nicht');
  assert.equal(readBatteryPower(caps({}), split).powerW, null);
});

test('Einstellung: ungültige Werte werden zu Standard, Config trägt sie mit', () => {
  assert.deepEqual(normalizePower(null), { mode: 'auto', invert: false, powerCapability: '', chargeCapability: '', dischargeCapability: '' });
  assert.equal(normalizePower({ mode: 'quatsch' }).mode, 'auto');
  assert.equal(normalizePower({ mode: 'split', chargeCapability: ' a ' }).chargeCapability, 'a');
  assert.deepEqual(normalizeConfig({}).battery.power, { mode: 'auto', invert: false, powerCapability: '', chargeCapability: '', dischargeCapability: '' });
  const c = normalizeConfig({ battery: { power: { mode: 'split', chargeCapability: 'x', dischargeCapability: 'y', invert: true } } }).battery.power;
  assert.deepEqual(JSON.parse(JSON.stringify(c)), { mode: 'split', invert: true, powerCapability: '', chargeCapability: 'x', dischargeCapability: 'y' });
});

test('Inputs: Batterie liest nach Einstellung, auch das EMS-Eingangsabbild batteryW', async () => {
  const devices = {
    bat: { available: true, capabilitiesObj: { measure_battery: { value: 40 }, measure_power: { value: 111 }, 'measure_power.batt_charge': { value: 0 }, 'measure_power.batt_discharge': { value: 2500 } } },
    em: { available: true, capabilitiesObj: { measure_power: { value: 300 } } },
  };
  const inputs = new Inputs({}, () => {});
  inputs._api = async () => ({ devices: { getDevice: async ({ id }) => { if (!devices[id]) throw new Error('nix'); return devices[id]; } } });
  const base = { devices: { meter: { id: 'em' }, house: { id: 'em' }, inverter: { id: '' } }, charger: { id: '' } };
  const auto = normalizeConfig({ ...base, battery: { deviceId: 'bat' } });
  const a = await inputs.battery(auto.battery);
  assert.equal(a.soc, 40);
  assert.equal(a.powerW, 111);
  assert.equal(a.powerSource, 'power');
  assert.equal((await inputs.chargerInputs(auto)).batteryW, 111);
  const split = normalizeConfig({ ...base, battery: { deviceId: 'bat', power: { mode: 'split', chargeCapability: 'measure_power.batt_charge', dischargeCapability: 'measure_power.batt_discharge' } } });
  const s = await inputs.battery(split.battery);
  assert.equal(s.powerW, -2500);
  assert.equal(s.direction, 'discharging');
  assert.equal((await inputs.chargerInputs(split)).batteryW, -2500, 'das EMS rechnet überall mit derselben Messung');
});

// ---------------------------------------------------------------- Wirkungsprüfung

const MIN = 60000;
const T0 = Date.UTC(2026, 11, 9, 1, 0, 0);
const every5 = (st, n, f, base) => {
  let last = null;
  for (let i = 0; i < n; i++) last = stepBatteryFollow({ st, live: true, nowMs: T0 + i * 5 * MIN, ...base, ...f(i) });
  return last;
};

test('Prüfung ohne Leistung: «lädt» und «entlädt» als Richtung genügen', () => {
  const ok = every5(makeFollowState(), 6, () => ({ soc: 40, powerW: null, direction: 'charging' }), { mode: 'charge', target: 90 });
  assert.equal(ok.state, 'ok');
  const bad = every5(makeFollowState(), 6, () => ({ soc: 40, powerW: null, direction: 'idle' }), { mode: 'charge', target: 90 });
  assert.equal(bad.state, 'deviates');
  const lockBad = every5(makeFollowState(), 4, () => ({ soc: 60, powerW: null, direction: 'discharging' }), { mode: 'hold' });
  assert.equal(lockBad.state, 'deviates');
  const lockOk = every5(makeFollowState(), 4, () => ({ soc: 60, powerW: null, direction: 'idle' }), { mode: 'hold' });
  assert.equal(lockOk.state, 'ok');
});

test('Prüfung «Halten»: steigender Ladestand widerspricht «entlädt» -> unbekannt statt Alarm; fallender bleibt Alarm', () => {
  const flipped = every5(makeFollowState(), 6, (i) => ({ soc: 50 + i, powerW: -900 }), { mode: 'hold' });
  assert.equal(flipped.state, 'unknown');
  assert.match(flipped.reason, /Vorzeichen/);
  const real = every5(makeFollowState(), 6, (i) => ({ soc: 50 - i, powerW: -900 }), { mode: 'hold' });
  assert.equal(real.state, 'deviates');
});

test('Prüfung «Laden»: ab 95 % gilt der Befehl als erfüllt (fast voll), auch ohne Leistung', () => {
  const r = every5(makeFollowState(), 6, () => ({ soc: 97, powerW: 40 }), { mode: 'charge', target: 100 });
  assert.equal(r.state, 'ok');
  assert.equal(r.reason, 'fast voll');
  const low = every5(makeFollowState(), 6, () => ({ soc: 80, powerW: 40 }), { mode: 'charge', target: 100 });
  assert.equal(low.state, 'deviates', 'bei 80 % ist es kein Auslauf');
});

// ---------------------------------------------------------------- Einstellungsseite

async function ui(battery, current, devCaps) {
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
      enabled: true, deviceExists: true, shadow: true, config, pv: {}, charger: { current: null }, current,
    },
    'GET /ems/consumers': { current: [], events: [] },
    'GET /ems/devices': { devices: [{ id: 'bat', name: 'Batterie', caps: devCaps }] },
    'GET /ems/flows': { flows: [] },
    'GET /meters': null,
  };
  await ctx.window.EmsUi.init((m, p) => Promise.resolve(res[`${m} ${p}`]), 'de');
  handlers['ems-view-devices:click']({ target: { getAttribute: (n) => (n === 'data-ems-open' ? 'src-bat' : null), parentNode: null } });
  return { ctx, els, el, handlers };
}

const DEV_CAPS = ['measure_battery', 'measure_power', 'measure_power.batt_charge', 'measure_power.batt_discharge'];

test('Einstellungen: Box «Batterieleistung lesen» zeigt die letzte Messung und die Vorzeichen-Option', async () => {
  const { els } = await ui({}, { batteryReading: { powerW: -2400, direction: 'discharging', source: 'power' } }, DEV_CAPS);
  const html = els.get('ems-view-devices').innerHTML;
  assert.match(html, /Batterieleistung lesen/);
  assert.match(html, /Letzte Messung:<\/b> -2400 W, entlädt/);
  assert.match(html, /id="ems-bpw-invert"/);
  assert.doesNotMatch(html, /id="ems-bpw-ch"/, 'Felder für Laden/Entladen nur im Modus «zwei Werte»');
});

test('Einstellungen: «zwei Werte» zeigt die Feldwahl, Speichern trägt Modus und Felder', async () => {
  const power = { mode: 'split', chargeCapability: 'measure_power.batt_charge', dischargeCapability: 'measure_power.batt_discharge' };
  const { ctx, els, el } = await ui({ power }, { batteryReading: null }, DEV_CAPS);
  const html = els.get('ems-view-devices').innerHTML;
  assert.match(html, /id="ems-bpw-ch"/);
  assert.match(html, /<option value="measure_power.batt_charge" selected>/);
  assert.match(html, /kein Wert lesbar/);
  el('ems-bpw-mode').value = 'split';
  el('ems-bpw-ch').value = 'measure_power.batt_charge';
  el('ems-bpw-dis').value = 'measure_power.batt_discharge';
  const body = ctx.window.EmsUi._collect().ems.battery;
  assert.deepEqual(JSON.parse(JSON.stringify(body.power)), { mode: 'split', invert: false, powerCapability: '', chargeCapability: 'measure_power.batt_charge', dischargeCapability: 'measure_power.batt_discharge' });
  el('ems-bpw-mode').value = 'auto';
  el('ems-bpw-invert').checked = true;
  const back = ctx.window.EmsUi._collect().ems.battery.power;
  assert.equal(back.mode, 'auto');
  assert.equal(back.invert, true);
});

test('Einstellungen: Texte der Box gibt es in allen vier Sprachen', () => {
  const src = fs.readFileSync(path.join(__dirname, '../settings/ems.js'), 'utf8');
  for (const k of ['batPowField', 'batPow', 'batPowMode', 'batPowAuto', 'batPowSplit', 'batPowInvert', 'batPowCharge', 'batPowDischarge', 'batPowNow', 'batPowCharging', 'batPowDischarging', 'batPowIdle', 'batPowNone', 'batPowHint']) {
    assert.equal((src.match(new RegExp(`\\b${k}:`, 'g')) || []).length, 4, k);
  }
});

test('Batterieleistung: freies Feld im Modus «automatisch» (kombiniertes Gerät, measure_power ist dort die Solarleistung)', async () => {
  const combined = { measure_power: { value: 4200 }, measure_battery_power: { value: -1500 }, measure_battery: { value: 55 } };
  assert.equal(readBatteryPower(combined, {}).powerW, 4200, 'ohne Feldwahl wie bisher');
  assert.deepEqual(readBatteryPower(combined, { powerCapability: 'measure_battery_power' }), { powerW: -1500, direction: 'discharging', source: 'power' });
  assert.equal(readBatteryPower(combined, { powerCapability: 'measure_battery_power', invert: true }).powerW, 1500, 'Umkehr gilt auch hier');
  assert.equal(readBatteryPower({ measure_power: { value: 900 } }, { powerCapability: 'gibt_es_nicht' }).source, 'none', 'fehlendes Feld: kein Wert, kein Ersatz durch measure_power');
  const devices = { bat: { available: true, capabilitiesObj: combined }, em: { available: true, capabilitiesObj: { measure_power: { value: 300 } } } };
  const inputs = new Inputs({}, () => {});
  inputs._api = async () => ({ devices: { getDevice: async ({ id }) => devices[id] } });
  const cfg = normalizeConfig({ devices: { meter: { id: 'em' }, house: { id: 'em' }, inverter: { id: '' } }, charger: { id: '' }, battery: { deviceId: 'bat', power: { powerCapability: 'measure_battery_power' } } });
  assert.equal((await inputs.chargerInputs(cfg)).batteryW, -1500);
});

test('Einstellungen: Feld der Batterieleistung wählbar, measure_battery_power steht zur Wahl, Standard speichert leer', async () => {
  const caps = ['measure_battery', 'measure_power', 'measure_battery_power', 'measure_solar_power'];
  const { ctx, els, el } = await ui({ power: { powerCapability: 'measure_battery_power' } }, { batteryReading: null }, caps);
  const html = els.get('ems-view-devices').innerHTML;
  assert.match(html, /id="ems-bpw-cap"/);
  assert.match(html, /<option value="measure_battery_power" selected>/);
  assert.match(html, /<option value="measure_solar_power"/, 'alle Leistungsfelder zur Wahl');
  const sel = html.slice(html.indexOf('id="ems-bpw-cap"'));
  assert.doesNotMatch(sel.slice(0, sel.indexOf('</select>')), /value="measure_battery"/, 'der Ladestand ist keine Leistung');
  el('ems-bpw-mode').value = 'auto';
  el('ems-bpw-cap').value = 'measure_battery_power';
  assert.equal(ctx.window.EmsUi._collect().ems.battery.power.powerCapability, 'measure_battery_power');
  el('ems-bpw-cap').value = 'measure_power';
  assert.equal(ctx.window.EmsUi._collect().ems.battery.power.powerCapability, '', 'measure_power = Standard = leer');
});

test('Netzzähler nicht verfügbar: Homey behält den letzten Wert, die App zählt ihn als nicht lesbar', async () => {
  const devices = {
    em: { available: false, capabilitiesObj: { measure_power: { value: -2500 }, 'measure_current.l1': { value: 3 } } },
    wb: { available: true, capabilitiesObj: { evcharger_charging_state: { value: 'plugged_in_charging' }, measure_power: { value: 4000 } } },
    inv: { available: true, capabilitiesObj: { measure_power: { value: 6000 } } },
  };
  const inputs = new Inputs({}, () => {});
  inputs._api = async () => ({ devices: { getDevice: async ({ id }) => devices[id] } });
  const cfg = normalizeConfig({ devices: { meter: { id: 'em' }, house: { id: 'em' }, inverter: { id: 'inv' } }, charger: { id: 'wb' }, fuse: { enabled: true, caps: ['measure_current.l1'] } });
  let i = await inputs.chargerInputs(cfg);
  assert.equal(i.gridW, null, 'nicht verfügbar = nicht lesbar');
  assert.equal(i.houseW, null, 'derselbe Zähler liefert auch den Hausverbrauch nicht');
  assert.ok(Array.isArray(i.phaseA) && i.phaseA.length > 0 && i.phaseA.every((v) => v === null), 'und keine Phasenströme');
  assert.equal(i.pvW, 6000, 'andere Geräte bleiben unberührt');
  assert.equal(i.chargerPowerW, 4000);
  devices.em.available = true;
  inputs._devCache.clear();
  i = await inputs.chargerInputs(cfg);
  assert.equal(i.gridW, -2500, 'wieder verfügbar: Wert gilt');
});
