'use strict';

// Speichern in den Einstellungen: nichts darf verloren gehen oder zurückgesetzt werden (Review 15.12.2026, Paket P1)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { normalizeConfig } = require('../lib/ems/Config');
const { normalizeMeters } = require('../lib/MeterReader');

const emsJs = fs.readFileSync(path.join(__dirname, '../settings/ems.js'), 'utf8');

function makeEnv(responses) {
  const els = new Map();
  const handlers = {};
  const el = (id) => {
    if (!els.has(id)) {
      els.set(id, {
        id, innerHTML: '', textContent: '', value: '', checked: false, hidden: false,
        classList: { contains: () => true, toggle: () => {} },
        addEventListener: (t, f) => { handlers[`${id}:${t}`] = f; },
      });
    }
    return els.get(id);
  };
  const timers = [];
  const absent = new Set(); // Elemente, die in der echten Seite (Bereich zugeklappt) nicht da wären
  const ctx = {
    document: { getElementById: (id) => (absent.has(id) ? null : el(id)) }, window: {}, setInterval: (f) => { timers.push(f); return 1; }, console, Object, Promise, Date, Number, isFinite, String, JSON, Math,
  };
  vm.createContext(ctx);
  vm.runInContext(emsJs, ctx);
  const calls = [];
  const api = (method, p, body) => {
    calls.push([method, p, body]);
    const r = responses[`${method} ${p}`];
    if (typeof r === 'function') return Promise.resolve(r(body));
    return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
  };
  return { ctx, els, el, handlers, api, calls, timers, absent };
}
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const target = (attrs, parent) => ({ getAttribute: (n) => (n in attrs ? attrs[n] : null), parentNode: parent || null, checked: attrs.checked });
const click = (env, view, attrs) => env.handlers[`${view}:click`]({ target: target(attrs) });

const devices = [
  { id: 'em', name: 'Energiezähler', cls: 'other', caps: ['measure_power', 'measure_power.load', 'meter_power'] },
  { id: 'inv', name: 'Wechselrichter', cls: 'solarpanel', caps: ['measure_power', 'meter_power'] },
  { id: 'bat', name: 'Speicher', cls: 'battery', caps: ['measure_battery', 'measure_power'], capTitles: { measure_battery: 'Ladezustand' } },
  { id: 'wb', name: 'Wallbox Garage', cls: 'evcharger', caps: ['evcharger_charging_state', 'target_power', 'meter_power'] },
  { id: 'dry', name: 'Entfeuchter', cls: 'socket', caps: ['onoff', 'measure_power', 'meter_power'] },
  { id: 'boi', name: 'Boiler', cls: 'socket', caps: ['onoff', 'measure_power', 'meter_power'] },
];

const fullCfg = {
  devices: { meter: { id: 'em', capability: 'measure_power' }, house: { id: 'em', capability: 'measure_power.load' }, inverter: { id: 'inv', capability: 'measure_power' } },
  battery: { deviceId: 'bat' },
  charger: { id: 'wb', costName: 'E-Auto' },
  car: { deviceId: '' },
  consumers: [{ id: 'dry', name: 'Entfeuchter', mode: 'soc', socOn: 85, type: 'dehumidifier' }],
};

function scenario({ cfg = {}, meters = {} } = {}) {
  const state = { config: normalizeConfig({ enabled: true, ...cfg }) };
  const mcfg = normalizeMeters(meters);
  const sc = {
    state,
    'GET /ems/shadow': () => ({
      enabled: state.config.enabled, deviceExists: true, shadow: true, config: state.config,
      pv: { source: null, factor: 1, externalAt: null, stale: true, slots: 0 },
      current: { soc: 97, mine: { mode: 'hold' }, other: { mode: 'hold' }, errors: [] },
      charger: { current: { live: false, mine: { mode: 'idle', reason: '' }, gridW: 18, pvW: 514, batterySoc: 97, connected: false, warning: null } },
    }),
    'GET /ems/consumers': { current: [], events: [] },
    'GET /ems/devices': { devices },
    'GET /meters': { config: mcfg, status: {}, consumersManagedByEms: true },
    'PUT /ems/config': (b) => ({ ...state.config, ...b }),
    'PUT /meters': (b) => ({ config: { ...mcfg, ...b }, status: {}, consumersManagedByEms: true }),
  };
  return sc;
}

async function start(sc, absent = []) {
  const env = makeEnv(sc);
  absent.forEach((id) => env.absent.add(id));
  await env.ctx.window.EmsUi.init(env.api, 'de');
  return env;
}

test('Speichern: «Mindest-Gewinn je kWh» kommt am Server an', async () => {
  const env = await start(scenario({ cfg: fullCfg }));
  click(env, 'ems-view-devices', { 'data-ems-open': 'src-bat' });
  env.el('ems-bp-spread').value = '8';
  env.ctx.window.EmsUi._sync();
  assert.equal(env.ctx.window.EmsUi._collect().ems.battery.minSpreadRp, 8);
  click(env, 'ems-view-devices', { 'data-ems-save': '1' });
  await wait(30);
  const put = env.calls.find((c) => c[0] === 'PUT' && c[1] === '/ems/config');
  assert.equal(put[2].battery.minSpreadRp, 8);
  // ohne Eingabe bleibt der bisherige Wert
  const env2 = await start(scenario({ cfg: { ...fullCfg, battery: { deviceId: 'bat', minSpreadRp: 12 } } }));
  assert.equal(env2.ctx.window.EmsUi._collect().ems.battery.minSpreadRp, 12);
});

test('Speichern: der Wochenplan des Autos wird nicht mitgeschickt (das Gerät oder ein Flow kann ihn geändert haben)', async () => {
  const env = await start(scenario({ cfg: fullCfg }));
  const c = env.ctx.window.EmsUi._collect().ems;
  assert.ok(!('schedule' in c.car) || c.car.schedule === undefined);
  assert.equal(JSON.stringify(c.car).includes('schedule'), false);
});

test('Auffrischen: Lademodus (Wochenplan), SG-Ready, Warmwasser und Prognose-Faktor vom Server werden übernommen', async () => {
  const sc = scenario({ cfg: { ...fullCfg, sgready: { enabled: false }, dhw: { enabled: false } } });
  const env = await start(sc, ['ems-sg-on', 'ems-dhw-on', 'ems-pv-factor']);
  assert.equal(env.ctx.window.EmsUi._state.cfg.car.schedule.gridCharge, true);
  // am Gerät auf «Nur Überschuss», im Widget SG-Ready und Warmwasser eingeschaltet, per Flow ein Faktor gesetzt
  sc.state.config = normalizeConfig({
    enabled: true, ...fullCfg, car: { deviceId: '', schedule: { gridCharge: false } }, sgready: { enabled: true }, dhw: { enabled: true }, pv: { factor: 0.8 },
  });
  await env.timers[0]();
  await wait(30);
  const st = env.ctx.window.EmsUi._state.cfg;
  assert.equal(st.car.schedule.gridCharge, false, 'Lademodus «Nur Überschuss» bleibt');
  assert.equal(st.sgready.enabled, true);
  assert.equal(st.dhw.enabled, true);
  assert.equal(st.pv.factor, 0.8);
  const out = env.ctx.window.EmsUi._collect().ems;
  assert.equal(out.sgready.enabled, true);
  assert.equal(out.dhw.enabled, true);
  assert.equal(out.pv.factor, 0.8);
});

test('Zähler-Verbraucher: mit einem gewählten Gerät wird er gesteuert und geht beim Speichern nicht verloren', async () => {
  const env = await start(scenario({
    cfg: fullCfg,
    meters: { enabled: true, consumers: [{ name: 'Boiler', deviceId: 'boi', capability: 'meter_power' }] },
  }));
  const rows = env.ctx.window.EmsUi._state.rows;
  const i = rows.findIndex((r) => r.name === 'Boiler');
  assert.ok(i > 0);
  assert.equal(rows[i].control, false, 'zuerst nur Kostenzähler');
  click(env, 'ems-view-devices', { 'data-ems-open': `row${i}` });
  env.el(`row${i}-dev`).value = 'boi';
  env.ctx.window.EmsUi._sync();
  assert.equal(rows[i].control, true);
  const out = env.ctx.window.EmsUi._collect().ems.consumers;
  assert.ok(out.some((c) => c.id === 'boi'), 'Boiler ist ein gesteuerter Verbraucher');
});

test('Symbol-Wahl: speichert nicht, solange andere Eingaben offen sind', async () => {
  const env = await start(scenario({ cfg: fullCfg }));
  click(env, 'ems-view-devices', { 'data-ems-open': 'row1' });
  env.ctx.window.EmsUi._state.dirty = true; // etwas wurde getippt
  const before = env.calls.filter((c) => c[0] === 'PUT').length;
  click(env, 'ems-view-devices', { 'data-ems-icon': '1:fan' });
  await wait(30);
  assert.equal(env.calls.filter((c) => c[0] === 'PUT').length, before, 'kein Speichern');
  assert.equal(env.ctx.window.EmsUi._state.rows[1].icon, 'fan');
  assert.equal(env.ctx.window.EmsUi._state.dirty, true);
  // ohne offene Eingaben wird die Symbol-Wahl wie bisher gleich gespeichert
  const env2 = await start(scenario({ cfg: fullCfg }));
  click(env2, 'ems-view-devices', { 'data-ems-open': 'row1' });
  click(env2, 'ems-view-devices', { 'data-ems-icon': '1:fan' });
  await wait(40);
  assert.ok(env2.calls.some((c) => c[0] === 'PUT' && c[1] === '/ems/config'));
});

test('Speichern: scheitert das Speichern der Kosten-Zähler, steht das da und es heisst nicht «Gespeichert»', async () => {
  const sc = { ...scenario({ cfg: fullCfg, meters: { enabled: true, consumers: [{ name: 'Sauna', deviceId: 'inv', capability: 'meter_power' }] } }), 'PUT /meters': new Error('Zähler kaputt') };
  const env = await start(sc);
  click(env, 'ems-view-devices', { 'data-ems-save': '1' });
  await wait(40);
  assert.match(env.els.get('ems-msg').textContent, /Fehler: Zähler kaputt/);
  assert.equal(env.ctx.window.EmsUi._state.dirty, true, 'Änderungen gelten weiter als offen');
  const ok = await start(scenario({ cfg: fullCfg, meters: { enabled: true, consumers: [{ name: 'Sauna', deviceId: 'inv', capability: 'meter_power' }] } }));
  click(ok, 'ems-view-devices', { 'data-ems-save': '1' });
  await wait(40);
  assert.equal(ok.els.get('ems-msg').textContent, 'Gespeichert');
});

test('Feineinstellung Ladepausen: wird angezeigt, gespeichert und auf 0 bis 5 begrenzt', async () => {
  const env = await start(scenario({ cfg: { ...fullCfg, battery: { deviceId: 'bat', gapCloseRp: 2.5 } } }));
  assert.equal(env.ctx.window.EmsUi._collect().ems.battery.gapCloseRp, 2.5);
  click(env, 'ems-view-devices', { 'data-ems-open': 'src-bat' });
  assert.ok(env.el('ems-view-devices').innerHTML.includes('data-ems-adv="bp-gap"'), 'zugeklappter Abschnitt ist da');
  env.el('ems-bp-gap').value = '0';
  env.ctx.window.EmsUi._sync();
  assert.equal(normalizeConfig(env.ctx.window.EmsUi._collect().ems).battery.gapCloseRp, 0, '0 = aus bleibt 0');
  assert.equal(normalizeConfig({ battery: {} }).battery.gapCloseRp, 1, 'Standard');
  assert.equal(normalizeConfig({ battery: { gapCloseRp: 99 } }).battery.gapCloseRp, 5);
  assert.equal(normalizeConfig({ battery: { gapCloseRp: -3 } }).battery.gapCloseRp, 0);
});
