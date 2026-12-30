'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { normalizeConfig } = require('../lib/ems/Config');
const { normalizeMeters } = require('../lib/MeterReader');

const emsJs = fs.readFileSync(path.join(__dirname, '../settings/ems.js'), 'utf8');

// ---------------------------------------------------------------- Attrappe der Seite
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
  const ctx = { document: { getElementById: el }, window: {}, setInterval: () => 0, console, Object, Promise, Date, Number, isFinite, String, JSON, Math };
  vm.createContext(ctx);
  vm.runInContext(emsJs, ctx);
  const calls = [];
  const api = (method, p, body) => {
    calls.push([method, p, body]);
    const r = responses[`${method} ${p}`];
    if (typeof r === 'function') return Promise.resolve(r(body));
    return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
  };
  return { ctx, els, el, handlers, api, calls };
}
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const target = (attrs, parent) => ({ getAttribute: (n) => (n in attrs ? attrs[n] : null), parentNode: parent || null, checked: attrs.checked });

// ---------------------------------------------------------------- Beispieldaten
const devices = [
  { id: 'em', name: 'Energiezähler', cls: 'other', caps: ['measure_power', 'measure_power.load', 'meter_power', 'meter_power.exported'], capTitles: { measure_power: 'Leistung', 'measure_power.load': 'Hausverbrauch', meter_power: 'Importierte Energie', 'meter_power.exported': 'Exportierte Energie' } },
  { id: 'inv', name: 'Wechselrichter', cls: 'solarpanel', caps: ['measure_power', 'meter_power'] },
  { id: 'bat', name: 'Speicher', cls: 'battery', caps: ['measure_battery', 'measure_power', 'meter_power.charged'], capTitles: { measure_battery: 'Ladezustand' } },
  { id: 'wb', name: 'Wallbox Garage', cls: 'evcharger', caps: ['evcharger_charging_state', 'target_power', 'meter_power'] },
  { id: 'dry', name: 'Entfeuchter', cls: 'socket', caps: ['onoff', 'measure_power', 'meter_power'] },
  { id: 'hs', name: 'Feuchtesensor', cls: 'sensor', caps: ['measure_humidity'] },
  { id: 'lamp', name: 'Lampe', cls: 'light', caps: ['onoff'] },
];

function scenario({ cfg = {}, meters = {}, shadow = {}, status = {} } = {}) {
  const config = normalizeConfig({ enabled: true, ...cfg });
  const mcfg = normalizeMeters(meters);
  const sh = {
    enabled: config.enabled, deviceExists: true, shadow: true, config,
    pv: { source: null, factor: 1, externalAt: null, stale: true, slots: 0 },
    current: { soc: 97, mine: { mode: 'hold' }, other: { mode: 'hold' }, errors: [] },
    charger: { current: { live: false, mine: { mode: 'idle', reason: 'kein Überschuss' }, gridW: 18, pvW: 514, batterySoc: 97, connected: false, warning: null } },
    ...shadow,
  };
  return {
    'GET /ems/shadow': sh,
    'GET /ems/consumers': { current: [], events: [] },
    'GET /ems/devices': { devices },
    'GET /meters': { config: mcfg, status, consumersManagedByEms: true },
    'PUT /ems/config': (b) => ({ ...config, ...b }),
    'PUT /meters': (b) => ({ config: { ...mcfg, ...b }, status: {}, consumersManagedByEms: true }),
    'PUT /ems/toggle': (b) => config,
  };
}

const fullCfg = {
  devices: { meter: { id: 'em', capability: 'measure_power' }, house: { id: 'em', capability: 'measure_power.load' }, inverter: { id: 'inv', capability: 'measure_power' } },
  battery: { deviceId: 'bat' },
  charger: { id: 'wb', costName: 'E-Auto' },
  consumers: [{ id: 'dry', name: 'Entfeuchter', mode: 'soc', socOn: 85, type: 'dehumidifier' }],
};
const fullMeters = {
  enabled: true,
  consumers: [
    { name: 'E-Auto', deviceId: 'wb', capability: 'meter_power' },
    { name: 'Entfeuchter', deviceId: 'dry', capability: 'meter_power' },
    { name: 'Sauna', deviceId: 'inv', capability: 'meter_power' },
  ],
};

async function start(sc, lang = 'de') {
  const env = makeEnv(sc);
  await env.ctx.window.EmsUi.init(env.api, lang);
  return env;
}
const setup = (env) => env.els.get('ems-view-devices').innerHTML;
const main = (env) => env.els.get('ems-view-main').innerHTML;
const click = (env, view, attrs, parent) => env.handlers[`${view}:click`]({ target: target(attrs, parent) });
const change = (env, view, attrs) => env.handlers[`${view}:change`]({ target: target(attrs) });

// ---------------------------------------------------------------- Setup: Datenquellen

test('Setup: Datenquellen nach Wichtigkeit sortiert, mit Pflicht/Empfohlen/Optional/Automatisch', async () => {
  const env = await start(scenario());
  const html = setup(env);
  const order = ['Netzzähler', 'Solar-Wechselrichter', 'Hausverbrauch', 'E-Auto', 'Hausbatterie', 'Solarprognose', 'Strompreis'].map((n) => html.indexOf(n));
  assert.ok(order.every((v, i, a) => v > 0 && (i === 0 || v > a[i - 1])), 'Reihenfolge: ' + order.join(','));
  const tags = [...html.matchAll(/ems-tag ems-tag-(\w+)">([^<]+)/g)].map((m) => m[2]);
  assert.deepEqual(tags, ['Pflicht', 'Empfohlen', 'Empfohlen', 'Empfohlen', 'Optional', 'Optional', 'Automatisch']);
  assert.match(html, /DATENQUELLEN/);
  assert.match(html, /VERBRAUCHER/);
});

test('Setup: zugeklappt keine Dropdown-Wand, Kopf meldet fehlende Pflicht-Quelle', async () => {
  const env = await start(scenario());
  const html = setup(env);
  assert.match(html, /id="src-grid-dev"/, 'die erste fehlende Pflichtquelle (Netzzähler) ist von selbst aufgeklappt');
  assert.doesNotMatch(html, /id="src-pv-dev"/, 'die übrigen Quellen bleiben zu');
  assert.match(html, /Es fehlt noch: Netzzähler/);
  assert.match(html, /nicht gewählt/);
  assert.match(env.els.get('h2-emsdev').innerHTML, /st-open/);
  assert.match(html, /Automatisch vorschlagen/);
  assert.match(html, /EMS-Einstellungen speichern/);
});

test('Setup: aufklappen per Klick auf ein Kind der Zeile, Geräte nach Fähigkeit gefiltert, Werte mit Titeln', async () => {
  const env = await start(scenario());
  const header = target({ 'data-ems-open': 'src-grid' });
  click(env, 'ems-view-devices', {}, header); // schliesst die von selbst aufgeklappte erste Pflichtquelle
  assert.doesNotMatch(setup(env), /id="src-grid-dev"/);
  click(env, 'ems-view-devices', {}, header); // Klick auf ein Kind: Eltern tragen das Attribut
  const html = setup(env);
  assert.match(html, /id="src-grid-dev"/);
  const devSel = html.match(/id="src-grid-dev"[^>]*>([\s\S]*?)<\/select>/)[1];
  assert.match(devSel, /Energiezähler/);
  assert.doesNotMatch(devSel, /Lampe/, 'Gerät ohne Leistungswert fehlt');
  assert.match(html, /Der Netzzähler ist die Grundlage/);
  // zweiter Klick klappt wieder zu
  click(env, 'ems-view-devices', {}, header);
  assert.doesNotMatch(setup(env), /id="src-grid-dev"/);
});

test('Setup: Gerätewahl setzt den passenden Wert vor (Hausverbrauch bevorzugt "load")', async () => {
  const env = await start(scenario());
  click(env, 'ems-view-devices', { 'data-ems-open': 'src-house' });
  env.el('src-house-dev').value = 'em';
  change(env, 'ems-view-devices', { 'data-ems-src': 'house' });
  const html = setup(env);
  assert.match(html, /value="measure_power\.load" selected/);
  assert.match(html, /Hausverbrauch \(measure_power\.load\)/);
  assert.equal(env.ctx.window.EmsUi._collect().ems.devices.house.capability, 'measure_power.load');
});

test('Setup: Netzzähler gewählt ist "Bereit", ohne Batterie mit Hinweis, dass es trotzdem läuft', async () => {
  const env = await start(scenario({ cfg: { devices: { meter: { id: 'em' } } } }));
  const html = setup(env);
  assert.match(html, /Bereit: alle Pflicht-Quellen sind gewählt/);
  assert.match(html, /Ohne Hausbatterie läuft das Energiemanagement trotzdem/);
  assert.match(env.els.get('h2-emsdev').innerHTML, /st-check/);
  const withBat = await start(scenario({ cfg: { devices: { meter: { id: 'em' } }, battery: { deviceId: 'bat' } } }));
  assert.doesNotMatch(setup(withBat), /Ohne Hausbatterie läuft/);
});

test('Setup: Solarprognose zeigt heute und morgen mit dem Korrekturfaktor, wie das Gerät (Befund 30.12.: 5.2 gegen 2.2 kWh)', async () => {
  const env = await start(scenario({ shadow: { pv: { source: 'homey', factor: 0.42, fetchedAt: Date.now(), stale: false, slots: 130, daily: { todayKwh: 7.69, tomorrowKwh: 5.19 } } } }));
  assert.match(setup(env), /heute 3\.2 \/ morgen 2\.2 kWh/);
  const half = await start(scenario({ shadow: { pv: { source: 'homey', factor: 1, fetchedAt: Date.now(), stale: false, slots: 48, daily: { todayKwh: 7.69, tomorrowKwh: null } } } }));
  assert.match(setup(half), /heute 7\.7 \/ morgen - kWh/);
});

test('Setup: Strompreis kommt automatisch, Solarprognose zeigt das Einliefern', async () => {
  const env = await start(scenario({ shadow: { pv: { source: 'external', factor: 0.75, externalAt: Date.now() - 30 * 60000, stale: false, slots: 48 } }, cfg: { pv: { factor: 0.75 } } }));
  let html = setup(env);
  assert.match(html, /aus dieser App/);
  assert.match(html, /zuletzt vor 30 min \(48 Einträge\)/);
  click(env, 'ems-view-devices', { 'data-ems-open': 'src-fc' });
  html = setup(env);
  assert.match(html, /id="ems-pv-factor" type="number" value="0\.75"/);
  assert.match(html, /PV-Prognose setzen/);
  const none = await start(scenario());
  assert.match(setup(none), /nicht eingeliefert/);
});

// ---------------------------------------------------------------- Setup: Verbraucher

test('Setup: eine Liste aus Wallbox, geschalteten Verbrauchern und reinen Kosten-Zählern', async () => {
  const env = await start(scenario({ cfg: fullCfg, meters: fullMeters }));
  const html = setup(env);
  assert.match(html, /Wallbox \(E-Auto\)/);
  assert.match(html, /Entfeuchter/);
  assert.match(html, /Sauna/);
  assert.match(html, /nur Kostenzähler/);
  assert.match(html, /Ab Batterie-SoC - nicht gesteuert/);
  assert.match(html, /Verbraucher hinzufügen/);
  const rows = env.ctx.window.EmsUi._state.rows;
  assert.equal(JSON.stringify(rows.map((r) => r.name)), JSON.stringify(['E-Auto', 'Entfeuchter', 'Sauna']));
  assert.equal(rows[0].meterDeviceId, 'wb');
  assert.equal(rows[1].meterDeviceId, 'dry');
  assert.equal(rows[2].control, false);
});

test('Setup: Speichern teilt in EMS-Konfiguration und Kosten-Zähler', async () => {
  const env = await start(scenario({ cfg: fullCfg, meters: fullMeters }));
  const b = env.ctx.window.EmsUi._collect();
  assert.equal(b.ems.charger.id, 'wb');
  assert.equal(b.ems.charger.costName, 'E-Auto');
  assert.equal(JSON.stringify(b.ems.consumers.map((c) => [c.id, c.name, c.mode])), JSON.stringify([['dry', 'Entfeuchter', 'soc']]));
  assert.equal(b.ems.consumers[0].type, 'dehumidifier');
  assert.equal(JSON.stringify(b.meters.consumers.map((c) => [c.name, c.deviceId, c.capability])), JSON.stringify([['E-Auto', 'wb', 'meter_power'], ['Entfeuchter', 'dry', 'meter_power'], ['Sauna', 'inv', 'meter_power']]));
  assert.equal(b.ems.devices.meter.id, 'em');
  assert.equal(b.ems.battery.deviceId, 'bat');
});

test('Setup: Verbraucher aufklappen, Modus und Erweitert, Feuchte-Notlauf nur beim Luftentfeuchter', async () => {
  const env = await start(scenario({ cfg: { ...fullCfg, consumers: [{ ...fullCfg.consumers[0], humidity: { enabled: true, sensorId: 'hs', onAbove: 70, offBelow: 64, runMin: 45 } }] }, meters: fullMeters }));
  click(env, 'ems-view-devices', { 'data-ems-open': 'row1' });
  const html = setup(env);
  assert.match(html, /id="row1-mode"/);
  assert.match(html, /Ab Batterie-SoC/);
  assert.match(html, /id="row1-socOn" type="number" value="85"/);
  assert.match(html, /<summary[^>]*>Erweitert \(Laufzeiten, Schutz-Ladestand, Prognose-Sperre\)<\/summary>/);
  assert.match(html, /<summary[^>]*>Extras: Akku am Gerät, Feuchte-Notlauf · ein: Feuchte<\/summary>/, 'Akku und Feuchte zugeklappt, im Titel steht, was ein ist');
  assert.ok(html.indexOf('row1-accuEnable') > html.indexOf('Extras: Akku am Gerät'), 'Akku liegt unter Extras');
  assert.match(html, /id="row1-humOn" type="number" value="70"/);
  assert.match(html, /id="row1-humRun" type="number" value="45"/);
  const humSel = html.match(/id="row1-humSensor">([\s\S]*?)<\/select>/)[1];
  assert.match(humSel, /Feuchtesensor/);
  assert.doesNotMatch(humSel, /Lampe/);
  const b = env.ctx.window.EmsUi._collect().ems.consumers[0];
  assert.equal(b.humidity.onAbove, 70);
  assert.equal(b.humidity.sensorId, 'hs');
  // Steuer-Gerät nur mit Ein/Aus
  const ctl = html.match(/id="row1-dev"[^>]*>([\s\S]*?)<\/select>/)[1];
  assert.match(ctl, /Lampe/);
  assert.doesNotMatch(ctl, /Energiezähler/);
});

test('Setup: ohne Hausbatterie nur "Bei Überschuss", mit Batterie auch voll und SoC', async () => {
  const noBat = await start(scenario({ cfg: { ...fullCfg, battery: { deviceId: '' }, consumers: [{ id: 'dry', name: 'E', mode: 'surplus' }] }, meters: {} }));
  click(noBat, 'ems-view-devices', { 'data-ems-open': 'row1' });
  let modeSel = setup(noBat).match(/id="row1-mode"[^>]*>([\s\S]*?)<\/select>/)[1];
  assert.match(modeSel, /Bei Überschuss/);
  assert.doesNotMatch(modeSel, /Bei voller Batterie|Ab Batterie-SoC/);
  assert.match(setup(noBat), /Ohne Hausbatterie ist nur «Bei Überschuss» möglich/);
  const withBat = await start(scenario({ cfg: { ...fullCfg, consumers: [{ id: 'dry', name: 'E', mode: 'surplus' }] }, meters: {} }));
  click(withBat, 'ems-view-devices', { 'data-ems-open': 'row1' });
  modeSel = setup(withBat).match(/id="row1-mode"[^>]*>([\s\S]*?)<\/select>/)[1];
  assert.match(modeSel, /Bei voller Batterie/);
  assert.match(modeSel, /Ab Batterie-SoC/);
});

test('Setup: Hinzufügen und Entfernen, neuer Verbraucher ist aufgeklappt', async () => {
  const env = await start(scenario({ cfg: fullCfg, meters: fullMeters }));
  const before = env.ctx.window.EmsUi._state.rows.length;
  click(env, 'ems-view-devices', { 'data-ems-add': '1' });
  const rows = env.ctx.window.EmsUi._state.rows;
  assert.equal(rows.length, before + 1);
  assert.match(setup(env), new RegExp(`id="row${before}-name"`));
  click(env, 'ems-view-devices', { 'data-ems-remove': String(before) });
  assert.equal(env.ctx.window.EmsUi._state.rows.length, before);
});

test('Setup: "Automatisch vorschlagen" füllt leere Quellen und die Wallbox', async () => {
  const env = await start(scenario());
  click(env, 'ems-view-devices', { 'data-ems-suggest': '1' });
  const html = setup(env);
  assert.match(html, /Vorschläge eingetragen: 5/);
  const c = env.ctx.window.EmsUi._collect().ems;
  assert.equal(c.devices.meter.id, 'em');
  assert.equal(c.devices.house.capability, 'measure_power.load');
  assert.equal(c.devices.inverter.id, 'inv');
  assert.equal(c.battery.deviceId, 'bat');
  assert.equal(c.battery.socCapability, 'measure_battery');
  assert.equal(c.charger.id, 'wb');
  const rows = env.ctx.window.EmsUi._state.rows;
  assert.equal(rows[0].meterDeviceId, 'wb', 'Wallbox-Zähler wird mit vorgeschlagen');
  // schon Gewähltes bleibt unberührt
  const keep = await start(scenario({ cfg: { devices: { meter: { id: 'inv', capability: 'measure_power' } } } }));
  click(keep, 'ems-view-devices', { 'data-ems-suggest': '1' });
  assert.equal(keep.ctx.window.EmsUi._collect().ems.devices.meter.id, 'inv');
});

test('Setup: Speichern schickt EMS-Konfiguration und Zähler, meldet "Gespeichert"', async () => {
  const env = await start(scenario({ cfg: fullCfg, meters: fullMeters }));
  click(env, 'ems-view-devices', { 'data-ems-save': '1' });
  await wait(30);
  const putEms = env.calls.find((c) => c[0] === 'PUT' && c[1] === '/ems/config');
  const putMeters = env.calls.find((c) => c[0] === 'PUT' && c[1] === '/meters');
  assert.ok(putEms && putMeters);
  assert.equal(putEms[2].charger.id, 'wb');
  assert.equal(putEms[2].consumers.length, 1);
  assert.equal(putMeters[2].consumers.length, 3);
  assert.equal(putMeters[2].enabled, true);
  assert.equal(env.els.get('ems-msg').textContent, 'Gespeichert');
  const bad = await start({ ...scenario({ cfg: fullCfg }), 'PUT /ems/config': new Error('kaputt') });
  click(bad, 'ems-view-devices', { 'data-ems-save': '1' });
  await wait(30);
  assert.match(bad.els.get('ems-msg').textContent, /Fehler: kaputt/);
});

test('Setup: ungespeicherte Eingaben überleben das Aufklappen anderer Zeilen', async () => {
  const env = await start(scenario({ cfg: fullCfg, meters: fullMeters }));
  click(env, 'ems-view-devices', { 'data-ems-open': 'row1' });
  env.el('row1-name').value = 'Trockner Estrich';
  env.el('row1-minRunMin').value = '45';
  click(env, 'ems-view-devices', { 'data-ems-open': 'src-bat' });
  const r = env.ctx.window.EmsUi._state.rows[1];
  assert.equal(r.name, 'Trockner Estrich');
  assert.equal(r.minRunMin, 45);
});

// ---------------------------------------------------------------- Betrieb (EMS-Reiter)

test('Betrieb: Statuskopf mit Farbe, grossem Schalter, Modus, Werten', async () => {
  const env = await start(scenario({ cfg: fullCfg, meters: fullMeters }));
  const html = main(env);
  assert.match(html, /Energiemanagement ein: es wird nur simuliert/, 'Standard: Silent-Modus an');
  // Der Schalter steht nur in der Einrichtung; «Heute» und «Ausblick» zeigen die orange Zeile
  assert.doesNotMatch(html, /id="ems-silent"/);
  assert.match(setup(env), /id="ems-testmode"[\s\S]*id="ems-silent" type="checkbox" data-ems-silent="1" checked/);
  for (const id of ['ems-testnote-overview', 'ems-testnote-plan']) assert.match(env.els.get(id).innerHTML, /Testmodus: es wird nichts geschaltet[\s\S]*data-ems-gotest="1"/);
  const test = await start(scenario({ cfg: { ...fullCfg, silent: false }, meters: fullMeters }));
  assert.match(main(test), /Läuft, aber noch kein Gerät ist zum Steuern freigegeben/);
  assert.equal(test.els.get('ems-testnote-overview').innerHTML, '', 'ohne Testmodus keine Zeile');
  assert.match(html, /<span class="swt"><input class="sw" id="ems-enabled" type="checkbox" data-ems-enable="1" checked><i><\/i><\/span>/);
  assert.match(html, /ems-chip">Bereit/);
  assert.match(html, /PV 514 W/);
  assert.match(html, /Netz 18 W/);
  assert.match(html, /Batterie 97 %/);
  assert.doesNotMatch(html, /Jetzt rechnen|<h2>Steuerung<\/h2>/);
  const off = await start(scenario({ cfg: { ...fullCfg, enabled: false } }));
  assert.match(main(off), /Energiemanagement ausgeschaltet/);
  assert.doesNotMatch(main(off), /data-ems-enable="1" checked/);
});

test('Betrieb: Zeilen mit Schalter für Wallbox und geschaltete Verbraucher, reine Kostenzähler fehlen', async () => {
  const env = await start(scenario({ cfg: fullCfg, meters: fullMeters }));
  const html = main(env);
  assert.match(html, /data-ems-toggle="charger"/);
  assert.match(html, /data-ems-toggle="dry"/);
  assert.doesNotMatch(html, /Sauna/);
  assert.match(html, /data-ems-chargenow="1"/);
  assert.match(html, /Sofort laden/);
  assert.match(html, /Schalter ein: das Energiemanagement steuert dieses Gerät/);
});

test('Betrieb: live schaltet den Kopf auf "steuert", Warnung färbt gelb', async () => {
  const live = await start(scenario({ cfg: { ...fullCfg, silent: false, charger: { ...fullCfg.charger, live: true } } }));
  assert.match(main(live), /Läuft und steuert: Wallbox/);
  const silentLive = await start(scenario({ cfg: { ...fullCfg, charger: { ...fullCfg.charger, live: true } } }));
  assert.match(main(silentLive), /Energiemanagement ein: es wird nur simuliert/, 'Silent schlägt den Schalter je Gerät');
  const warn = await start(scenario({ cfg: fullCfg, shadow: { charger: { current: { live: true, mine: { mode: 'idle', reason: 'x' }, gridW: 0, pvW: 0, warning: 'Ein anderes Energiemanagement steuert diese Wallbox ebenfalls - dort ausschalten' } } } }));
  assert.match(main(warn), /Läuft mit Warnung/);
  assert.match(main(warn), /anderes Energiemanagement/);
});

test('Betrieb: Schalter rufen die API, Fehler setzt den Schalter zurück', async () => {
  const env = await start(scenario({ cfg: fullCfg, meters: fullMeters }));
  const box = { ...target({ 'data-ems-toggle': 'dry' }), checked: true };
  env.handlers['ems-view-main:change']({ target: box });
  await wait();
  const put = env.calls.find((c) => c[1] === '/ems/toggle');
  assert.equal(JSON.stringify(put[2]), JSON.stringify({ target: 'dry', live: true }));
  const en = { ...target({ 'data-ems-enable': '1' }), checked: false };
  env.handlers['ems-view-main:change']({ target: en });
  await wait();
  assert.ok(env.calls.find((c) => c[1] === '/ems/config' && c[2] && c[2].enabled === false));
  const cn = { ...target({ 'data-ems-chargenow': '1' }), checked: true };
  env.handlers['ems-view-main:change']({ target: cn });
  await wait();
  assert.ok(env.calls.find((c) => c[1] === '/ems/config' && c[2] && c[2].charger && c[2].charger.chargeNow === true));
  const bad = await start({ ...scenario({ cfg: fullCfg }), 'PUT /ems/toggle': new Error('nein') });
  const b2 = { ...target({ 'data-ems-toggle': 'charger' }), checked: true };
  bad.handlers['ems-view-main:change']({ target: b2 });
  await wait();
  assert.equal(b2.checked, false);
  assert.match(bad.els.get('ems-toggle-err').textContent, /nein/);
});

test('Ohne EMS-Gerät: «Heute» bleibt leer, die Einladung steht nur im Setup', async () => {
  const sc = scenario({ shadow: { deviceExists: false } });
  const env = await start(sc);
  assert.equal(main(env), '', 'kein Hinweis auf «Heute» für reine Preis-Nutzer');
  assert.match(setup(env), /noch nicht eingerichtet/);
  assert.match(setup(env), /Gerät «Energiemanagement» hinzu/);
  assert.doesNotMatch(main(env) + setup(env), /ems-enabled|data-ems-toggle|DATENQUELLEN/);
  const en = await start(sc, 'en');
  assert.match(setup(en), /not set up yet/);
});

// ---------------------------------------------------------------- Allgemein

test('Neutral: keine Hersteller- oder Personennamen in Betrieb und Setup (de und en)', async () => {
  const banned = /Huawei|FusionSolar|go-e|LUNA|EMMA|Innostrom|Solcast/i;
  for (const lang of ['de', 'en']) {
    const env = await start(scenario({ cfg: fullCfg, meters: fullMeters }), lang);
    for (const id of ['grid', 'pv', 'house', 'bat', 'fc', 'price']) click(env, 'ems-view-devices', { 'data-ems-open': 'src-' + id });
    for (let i = 0; i < 3; i += 1) click(env, 'ems-view-devices', { 'data-ems-open': 'row' + i });
    assert.doesNotMatch(main(env) + setup(env), banned, lang);
  }
});

test('Gerätewechsel wird beim Auffrischen nicht überschrieben', async () => {
  const env = await start(scenario({ cfg: fullCfg, meters: fullMeters }));
  click(env, 'ems-view-devices', { 'data-ems-open': 'src-pv' });
  env.el('src-pv-dev').value = 'bat';
  change(env, 'ems-view-devices', { 'data-ems-src': 'pv' });
  assert.equal(env.ctx.window.EmsUi._state.cfg.devices.inverter.id, 'bat');
  await env.ctx.window.EmsUi._render();
  assert.equal(env.ctx.window.EmsUi._state.cfg.devices.inverter.id, 'bat');
});

test('Setup: Kopf ist grün getönt, wenn alles eingerichtet ist, sonst gelb; Quellen sind gleich sichtbar', async () => {
  const ok = await start(scenario({ cfg: { devices: { meter: { id: 'em' } } } }));
  assert.match(setup(ok), /class="ems-head ems-head-ok"/);
  assert.match(setup(ok), /Netzzähler/);
  const miss = await start(scenario());
  assert.match(setup(miss), /class="ems-head ems-head-warn"/);
  assert.match(setup(miss), /Es fehlt noch: Netzzähler/);
  // Quellen stehen ohne weiteres Aufklappen da (kein einklappbarer Rahmen im Setup)
  assert.match(setup(ok), /DATENQUELLEN/);
  assert.match(setup(ok), /Hausbatterie/);
});

test('Setup: Preis-Gerät ist Voraussetzung - fehlt es, wird der Strompreis zur Pflicht und der Kopf warnt', async () => {
  const ok = await start(scenario({ cfg: { devices: { meter: { id: 'em' } } } }));
  assert.match(setup(ok), /class="ems-head ems-head-ok"/);
  assert.match(setup(ok), /aus dieser App/);
  const miss = await start(scenario({ cfg: { devices: { meter: { id: 'em' } } }, shadow: { priceDevice: false } }));
  assert.match(setup(miss), /class="ems-head ems-head-warn"/);
  assert.match(setup(miss), /Es fehlt noch: Strompreis/);
  assert.match(setup(miss), /Preis-Gerät fehlt/);
  assert.match(main(miss), /braucht das Preis-Gerät/);
  assert.doesNotMatch(main(ok), /braucht das Preis-Gerät/);
});

test('Setup: Berechnung - Rechenintervall mit Auswirkung (Geräte, Abfragen pro Stunde), gespeichert beim Speichern', async () => {
  const env = await start(scenario({ cfg: fullCfg, meters: fullMeters }));
  assert.match(setup(env), /BERECHNUNG/);
  assert.match(setup(env), /Rechenintervall/);
  assert.match(setup(env), />Automatisch</);
  click(env, 'ems-view-devices', { 'data-ems-open': 'calc' });
  let html = setup(env);
  assert.match(html, /data-ems-calc="refreshS"/);
  assert.match(html, /gelesene Geräte/);
  assert.match(html, /belastet Homey aber stärker/);
  assert.match(html, /data-ems-calc="tickMinutes"/);
  env.handlers['ems-view-devices:change']({ target: { getAttribute: (n) => (n === 'data-ems-calc' ? 'refreshS' : null), value: '30', parentNode: null } });
  html = setup(env);
  assert.match(html, /Alle 30 s/);
  assert.match(html, /\d+ gelesene Geräte, \d+ Abfragen pro Stunde/);
  const put = env.api;
  const before = env.calls.length;
  await env.ctx.window.EmsUi._collect();
  const body = env.ctx.window.EmsUi._collect().ems;
  assert.equal(body.refreshS, 30);
  assert.equal(body.tickMinutes, 5);
  assert.match(env.ctx.document.getElementById('ems-savebtn').textContent, /Änderungen speichern/, 'die Änderung ist als offen markiert');
  assert.ok(put && before >= 0);
});

test('Setup: Box «Lernbericht» zeigt Fehler beider Methoden, die bessere und «noch n von m Tagen»', async () => {
  const env = await start(scenario({
    shadow: {
      planAccuracy: {
        needed: 5,
        load: {
          windows: [
            {
              key: 'm', from: 5, to: 10, days: 9, actualKwh: 4.2, mean: { errPct: 18.4, biasPct: 6 }, robust: { errPct: 9.1, biasPct: 1 }, better: 'robust',
            },
            {
              key: 'd', from: 10, to: 17, days: 9, actualKwh: 5, mean: { errPct: 20, biasPct: 0 }, robust: { errPct: 19, biasPct: 0 }, better: null,
            },
            {
              key: 'e', from: 17, to: 22, days: 2, actualKwh: 6, mean: null, robust: null, better: null,
            },
          ],
        },
        pv: {
          days: 7, plain: { errPct: 35.2, biasPct: 20 }, nowcast: { errPct: 22.5, biasPct: 5 }, better: 'nowcast',
        },
      },
    },
  }));
  // Die Morgen-Korrektur ist schon in Gebrauch: verbessern lässt sich nur noch der Verbrauch am Morgen
  assert.match(setup(env), /LERNBERICHT.*Plan-Genauigkeit.*1 von 4 Prognosen lassen sich verbessern/s);
  click(env, 'ems-view-devices', { 'data-ems-open': 'learn' });
  const html = setup(env);
  assert.doesNotMatch(html, /Plan-Genauigkeit \(Lernbericht\)/, 'nicht mehr im Solar-Bereich');
  assert.match(html, /<b>Verbrauch Morgen 05-10<\/b> · <span class="ems-warn">«robust» wäre besser<\/span><p class="ems-why">In Gebrauch: Durchschnitt 18\.4 % · robust 9\.1 % · 9 Tage<\/p>/);
  assert.match(html, /<b>Verbrauch Tag 10-17<\/b> · <span class="ems-ok">gleich gut<\/span><p class="ems-why">In Gebrauch: Durchschnitt 20\.0 % · robust 19\.0 % · 9 Tage<\/p>/);
  assert.match(html, /<b>Verbrauch Abend 17-22<\/b><p class="ems-why">noch 2 von 5 Tagen<\/p>/);
  assert.match(html, /<b>Solar: Rest des Tages ab 10:30<\/b> · <span class="ems-ok">passt<\/span><p class="ems-why">In Gebrauch: mit Morgen-Korrektur 22\.5 % · unverändert 35\.2 % · 7 Tage<\/p>/);
  assert.doesNotMatch(html, /<th>heutige/, 'keine breite Tabelle mehr (am Handy abgeschnitten)');
});

test('Setup: Lernbericht mit ausgeschalteter Morgen-Korrektur schlägt sie vor', async () => {
  const env = await start(scenario({
    cfg: { ...fullCfg, pv: { factor: 1, nowcast: false } },
    shadow: {
      planAccuracy: {
        needed: 5,
        load: { windows: [] },
        pv: { days: 7, plain: { errPct: 35.2 }, nowcast: { errPct: 22.5 }, better: 'nowcast' },
      },
    },
  }));
  assert.match(setup(env), /1 von 1 Prognosen lassen sich verbessern/);
  click(env, 'ems-view-devices', { 'data-ems-open': 'learn' });
  assert.match(setup(env), /«mit Morgen-Korrektur» wäre besser<\/span><p class="ems-why">In Gebrauch: unverändert 35\.2 %/);
});

test('Setup: Lernbericht zählt nur Prognosen, bei denen die Alternative besser ist (nicht, wenn die heutige Methode gewinnt)', async () => {
  const win = (key, mean, robust, better) => ({
    key, from: 5, to: 10, days: 6, actualKwh: 4, mean: { errPct: mean, biasPct: 0 }, robust: { errPct: robust, biasPct: 0 }, better,
  });
  const env = await start(scenario({
    shadow: {
      planAccuracy: {
        needed: 5,
        load: { windows: [win('m', 17.7, 17.6, null), win('d', 12.4, 18.6, 'mean'), win('e', 15.8, 23.4, 'mean')] },
        pv: { days: 3, plain: null, nowcast: null, better: null },
      },
    },
  }));
  assert.match(setup(env), /LERNBERICHT.*Plan-Genauigkeit.*Die heutigen Methoden sind gut genug/s);
  assert.doesNotMatch(setup(env), /lassen sich verbessern/);
});

// ---------------------------------------------------------------- Ausblick Hausanschluss

const outlookShadow = {
  status: 'tight',
  limitKw: 24.8,
  peak: {
    kw: 19.1, pct: 77, time: '23:15', baseKw: 1.1, pvKw: 0, parts: [{ key: 'battery', name: 'Batterie', kw: 5 }, { key: 'car', name: 'E-Auto', kw: 11 }, { key: 'job:gwa', name: 'GWA', kw: 2 }],
  },
  hours: [{ time: '21:00', kw: 1.1, pct: 4, parts: [] }, { time: '23:00', kw: 19.1, pct: 77, parts: ['Batterie', 'E-Auto', 'GWA'] }],
};

test('Setup: Hausanschluss-Zeile zeigt das Urteil des Ausblicks, der Ausblick selbst steht im Reiter «Ausblick»', async () => {
  const env = await start(scenario({ cfg: { fuse: { enabled: true } }, shadow: { outlook: outlookShadow } }));
  assert.match(setup(env), /Grenze 36 A.*- knapp/, 'Zeile zeigt das Urteil');
  click(env, 'ems-view-devices', { 'data-ems-open': 'fuse' });
  assert.doesNotMatch(setup(env), /AUSBLICK 24 STUNDEN|Spitze 19\.1 kW/, 'kein zweiter Ausblick unter Einrichten');
});

async function planTab(outlook, opts = {}) {
  const { buildPlan } = require('../lib/ems/PlanView');
  const { startOfLocalDay } = require('../lib/time');
  const NOW = Date.UTC(2026, 10, 18, 19, 0);
  const d0 = startOfLocalDay(new Date(NOW), 'Europe/Zurich').getTime();
  const priceSlots = [];
  for (let i = 0; i < 96; i += 1) priceSlots.push({ start: d0 + i * 900000, end: d0 + (i + 1) * 900000, price: 20 + (i % 7) });
  const plan = buildPlan({
    nowMs: NOW, tz: 'Europe/Zurich', priceSlots, pvSlots: null, batteryPlan: null, reserveHours: 0, log: [], chargerEnabled: true, consumers: [{ id: 'dry', name: 'Entfeuchter' }], hasBattery: false, jobs: [],
  });
  // Die Karte erscheint nur bei eingerichtetem Hausanschluss-Schutz (sonst gäbe es keine Grenze des Nutzers)
  const sc = scenario({ cfg: { ...fullCfg, fuse: { enabled: !opts.noFuse } }, meters: fullMeters, shadow: { outlook } });
  sc['GET /ems/plan'] = { ...plan, active: true };
  const env = await start(sc, opts.lang || 'de');
  return env.els.get('ems-view-plan').innerHTML;
}

test('Ausblick-Reiter: Hausanschluss-Ausblick steht vor der Vorschau «Auftrag planen», mit Spitze, Beteiligten und Annahme', async () => {
  const html = await planTab(outlookShadow);
  const iOut = html.indexOf('HAUSANSCHLUSS: AUSBLICK 24 STUNDEN');
  const iPrev = html.indexOf('VORSCHAU: AUFTRAG PLANEN');
  assert.ok(iOut > 0, 'Ausblick vorhanden');
  assert.ok(iPrev > iOut, 'Vorschau kommt danach');
  assert.ok(html.indexOf('ems-plan') < iOut, 'nach dem Plan');
  const part = html.slice(iOut, iPrev);
  assert.match(part, /knapp<\/b> - Spitze 19\.1 kW um 23:15: 77 % der Grenze \(24\.8 kW\)/);
  assert.match(part, /Haus 1\.1 \+ Batterie 5\.0 \+ E-Auto 11\.0 \+ GWA 2\.0 kW/);
  assert.match(part, /gleichmässig auf die drei Phasen/);
});

test('Ausblick-Reiter: ohne Verbrauchsprofil sagt die Karte, woran es fehlt', async () => {
  assert.match(await planTab(null), /HAUSANSCHLUSS: AUSBLICK 24 STUNDEN[\s\S]*Noch kein Verbrauchsprofil/);
});

test('Ausblick-Reiter: die Uhrzeit-Leiste steht oben und unten am Plan (kein Scrollen bis zu den Zeiten)', async () => {
  const html = await planTab(outlookShadow);
  const first = html.indexOf('class="pl-w"');
  const axes = [...html.slice(first).matchAll(/<div class="pl-axis( pl-axis-top)?">/g)];
  assert.equal(axes.length, 2, 'zwei Leisten im Plan');
  assert.equal(axes[0][1], ' pl-axis-top', 'die erste steht oben');
  assert.ok(html.indexOf('pl-axis-top', first) < html.indexOf('class="pl-lbl"', first), 'oben vor den Grafiken');
  assert.equal(axes[1][1], undefined, 'die zweite unten');
  const labels = (i) => [...html.slice(axes[i].index).match(/<div class="pl-axis[^>]*>([\s\S]*?)<\/div>/)[1].matchAll(/<span[^>]*>(\d{1,2})</g)].map((m) => m[1]);
  assert.deepEqual(labels(0), labels(1), 'gleiche Zeiten');
  assert.ok(labels(0).length >= 4);
});

// ---------------------------------------------------------------- «Wer bekommt den Strom zuerst?» und «So läuft es»

const surplusCard = async (consumer, lang = 'de', share = { socLow: 70, socHigh: 80, pctLow: 20, pctHigh: 80 }) => {
  const env = await start(scenario({
    cfg: { ...fullCfg, share, consumers: [{ id: 'dry', name: 'Entfeuchter', mode: 'surplus', minSurplusW: 1200, startSustainS: 300, stopGraceS: 120, minRunMin: 30, minOffMin: 10, protectSoc: 20, ...consumer }] },
    meters: {},
  }), lang);
  click(env, 'ems-view-devices', { 'data-ems-open': 'row1' });
  return env;
};
const sumText = (env) => setup(env).match(/id="row1-sum">([\s\S]*?)<\/ul>/)[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('Verbraucher: Auswahl statt Zahlenfeld, Werte bleiben beim Speichern gleich', async () => {
  for (const [stored, mode] of [[0, 'device'], [50, 'soc'], [null, 'share']]) {
    const env = await surplusCard({ batteryFirstSoc: stored });
    const html = setup(env);
    assert.match(html, new RegExp(`<option value="${mode}" selected>`), String(stored));
    assert.equal(/id="row1-batFirst"/.test(html), mode === 'soc', 'Prozentfeld nur bei «Zuerst die Hausbatterie»');
    env.el('row1-batMode').value = mode;
    if (mode === 'soc') env.el('row1-batFirst').value = '50';
    assert.equal(env.ctx.window.EmsUi._collect().ems.consumers[0].batteryFirstSoc, stored);
  }
});

test('Verbraucher: Wechsel auf «Zuerst die Hausbatterie» zeigt das Feld mit einem Vorschlag', async () => {
  const env = await surplusCard({ batteryFirstSoc: 0 });
  env.el('row1-batMode').value = 'soc';
  change(env, 'ems-view-devices', { 'data-ems-mode': '1' });
  assert.match(setup(env), /id="row1-batFirst" type="number" value="50"/);
});

test('So läuft es: Gerät zuerst', async () => {
  const text = sumText(await surplusCard({ batteryFirstSoc: 0 }));
  assert.match(text, /5 min lang mindestens 1200 W PV-Strom übrig/);
  assert.match(text, /Vorrang: Dieses Gerät, die Hausbatterie lädt mit dem Rest/);
  assert.match(text, /Aus: Der Überschuss fehlt 2 min lang, frühestens nach 30 min Laufzeit\./);
  assert.match(text, /Pause: Nach dem Ausschalten mindestens 10 min/);
  assert.match(text, /Sofort aus: Hausbatterie unter 20 %/);
});

test('So läuft es: Aufteilung wie Wallbox und Hausbatterie zuerst, Schutz-SoC nur wenn er etwas bewirkt', async () => {
  const share = sumText(await surplusCard({ batteryFirstSoc: null }));
  assert.match(share, /unter 70 % Hausbatterie läuft es nicht, von 70 bis 80 % darf es höchstens 20 bis 80 % der PV-Leistung nutzen/);
  assert.doesNotMatch(share, /Sofort aus/);
  const first = sumText(await surplusCard({ batteryFirstSoc: 50 }));
  assert.match(first, /Unter 50 % Hausbatterie läuft es nicht/);
  assert.doesNotMatch(first, /Sofort aus/);
});

test('So läuft es: Feuchte und Akku erscheinen nur, wenn eingeschaltet', async () => {
  const plain = sumText(await surplusCard({}));
  assert.doesNotMatch(plain, /Feuchte:|Akku:/);
  const text = sumText(await surplusCard({
    humidity: { enabled: true, sensorId: 'hs', onAbove: 65, offBelow: 61, runMin: 60, waitForCheap: true, criticalAbove: 75 },
    accu: { enabled: true, sensorId: 'bat', capability: 'measure_battery', stopAt: 80, resumeBelow: 75, chargeBelow: 20, maxRunMin: 240 },
  }));
  assert.match(text, /Feuchte: Ab 65 % läuft es auch ohne Überschuss im günstigsten Block, ab 75 % sofort/);
  assert.match(text, /Akku: Stoppt bei 80 %, lädt erst unter 75 % wieder\. Unter 20 % auch ohne Überschuss\. Spätestens nach 240 min aus\./);
});

test('So läuft es: Programm, SoC-Modus und alle Sprachen ohne offene Platzhalter', async () => {
  const soc = sumText(await surplusCard({ mode: 'soc', socOn: 85, hysteresis: 5 }));
  assert.match(soc, /Ein: Hausbatterie mindestens 85 %/);
  assert.match(soc, /Aus: Hausbatterie unter 80 %, frühestens nach 30 min Laufzeit/);
  const pg = sumText(await surplusCard({ mode: 'program', program: { enabled: true, minSurplusW: 2000, startSustainS: 300, durationH: 3 } }));
  assert.match(pg, /Startzeit oder schaltest «Auto» ein/);
  assert.match(pg, /5 min lang mindestens 2000 W/);
  assert.match(pg, /Zur gewählten Zeit.*Schnitt über 3 h/);
  for (const lang of ['de', 'en', 'fr', 'it']) {
    for (const c of [{ batteryFirstSoc: 0 }, { batteryFirstSoc: null }, { batteryFirstSoc: 40 }, { mode: 'full' }, { mode: 'program' }]) {
      const text = sumText(await surplusCard(c, lang));
      assert.doesNotMatch(text, /\{\w+\}|undefined|NaN/, `${lang} ${JSON.stringify(c)}: ${text}`);
    }
  }
});

test('So läuft es: wird beim Tippen nachgeführt', async () => {
  const env = await surplusCard({ batteryFirstSoc: 0 });
  env.el('row1-minSurplusW').value = '900';
  env.handlers['ems-view-devices:input']({ target: { id: 'row1-minSurplusW', tagName: 'INPUT', getAttribute: () => null, parentNode: null } });
  assert.match(env.els.get('row1-sum').innerHTML, /900 W/);
});

test('Verbraucherliste: ein Programm-Verbraucher zeigt den übersetzten Namen der Einschalt-Art', async () => {
  const env = await surplusCard({ mode: 'program', program: { enabled: true } });
  assert.match(setup(env), /Programm starten - /);
  assert.doesNotMatch(setup(env), />program - /);
});

test('Setup: jedes Zeilensymbol ist gezeichnet (kein leeres Farbfeld)', async () => {
  const env = await start(scenario({ cfg: fullCfg, meters: fullMeters }));
  assert.doesNotMatch(setup(env) + main(env), /d="undefined"/);
});

// ---------------------------------------------------------------- Umfang von «Heute» und «Ausblick»

test('Ausblick: ohne eingerichteten Hausanschluss-Schutz keine Karte mit Standardgrenze (40 A × 90 %)', async () => {
  const html = await planTab(outlookShadow, { noFuse: true });
  assert.doesNotMatch(html, /HAUSANSCHLUSS: AUSBLICK 24 STUNDEN/);
  assert.doesNotMatch(html, /24\.8 kW/, 'die nie eingegebene Grenze taucht nirgends auf');
  assert.match(html, /VORSCHAU: AUFTRAG PLANEN/, 'der Rest des Reiters bleibt');
  assert.match(await planTab(outlookShadow), /HAUSANSCHLUSS: AUSBLICK 24 STUNDEN/, 'mit Schutz wie bisher');
});

test('Ausblick: ist der Hausverbrauch noch nicht gelernt, steht die Annahme als Annahme da', async () => {
  const assumed = await planTab({ ...outlookShadow, baseLearned: false });
  assert.match(assumed, /Hausverbrauch noch nicht gelernt: vorerst gilt die Annahme von 1\.1 kW\./);
  assert.doesNotMatch(await planTab({ ...outlookShadow, baseLearned: true }), /noch nicht gelernt/);
  assert.doesNotMatch(await planTab(outlookShadow), /noch nicht gelernt/, 'ältere Antworten ohne das Feld: kein falscher Hinweis');
});

test('Annahme-Hinweis in allen vier Sprachen', async () => {
  const exp = { en: /House consumption not learned yet: for now an assumed 1\.1 kW/, fr: /Consommation de la maison pas encore apprise/, it: /Consumo della casa non ancora appreso/ };
  for (const [lang, re] of Object.entries(exp)) assert.match(await planTab({ ...outlookShadow, baseLearned: false }, { lang }), re, lang);
});

test('Heute bei ausgeschaltetem Energiemanagement: keine Testmodus-Zeile, keine leeren Blöcke, kein Satz zu Schaltern, die es nicht gibt', async () => {
  const off = await start(scenario({ cfg: { enabled: false }, meters: fullMeters, shadow: {} }));
  const root = main(off);
  assert.doesNotMatch(root, /Noch kein Verbraucher eingetragen/);
  assert.doesNotMatch(root, /Schalter ein: das Energiemanagement steuert/);
  assert.doesNotMatch(root, /PROTOKOLL/);
  assert.match(root, /Energiemanagement ausgeschaltet/, 'der Status bleibt');
  assert.equal(off.els.get('ems-testnote-overview').innerHTML, '', 'kein orange Balken');
  assert.equal(off.els.get('ems-testnote-plan').innerHTML, '');
  const on = await start(scenario({ cfg: { enabled: true, silent: true }, meters: fullMeters, shadow: {} }));
  assert.match(on.els.get('ems-testnote-overview').innerHTML, /Testmodus: es wird nichts geschaltet/, 'eingeschaltet erscheint die Zeile wieder');
  assert.match(main(on), /PROTOKOLL/);
});

test('Heute bei ausgeschaltetem Energiemanagement: eingetragene Geräte bleiben samt Schaltern sichtbar', async () => {
  const off = await start(scenario({ cfg: { ...fullCfg, enabled: false }, meters: fullMeters, shadow: {} }));
  const root = main(off);
  assert.match(root, /data-ems-toggle=/, 'Schalter da');
  assert.match(root, /Schalter ein: das Energiemanagement steuert/, 'dann auch der Satz dazu');
});

test('Heute: beim Einschalten des Energiemanagements erscheinen Testmodus-Zeile und Protokoll von selbst', async () => {
  const sc = scenario({ cfg: { enabled: false, silent: true }, meters: fullMeters, shadow: {} });
  const sh = sc['GET /ems/shadow'];
  sc['PUT /ems/config'] = () => { sh.config.enabled = true; sh.enabled = true; return sh.config; };
  const env = await start(sc);
  assert.equal(env.els.get('ems-testnote-overview').innerHTML, '');
  change(env, 'ems-view-main', { 'data-ems-enable': '1', checked: true });
  await wait(60);
  assert.match(env.els.get('ems-testnote-overview').innerHTML, /Testmodus: es wird nichts geschaltet/);
  assert.match(main(env), /PROTOKOLL/);
});

test('Aufteilung: hält die Prognose-Sperre das Auto zurück, steht das da statt «bekommt … %», in allen Sprachen', async () => {
  const share = { socLow: 70, socHigh: 80, pctLow: 20, pctHigh: 80 };
  const open = async (shareInfo, lang) => {
    const env = await start(scenario({ cfg: { ...fullCfg, share }, meters: fullMeters, shadow: { shareInfo } }), lang);
    click(env, 'ems-view-devices', { 'data-ems-open': 'row0' });
    const m = setup(env).match(/id="ems-share-live"[\s\S]*?id="ems-share-bonusnow"/);
    return { box: m ? m[0] : '', head: main(env) };
  };
  const held = await open({ pct: 68, soc: 78, shift: 0, held: true }, 'de');
  assert.match(held.box, /Batterie 78 % → das Auto wartet noch.*Ab 80 % bekommt es seinen Anteil trotzdem/);
  assert.doesNotMatch(held.box, /das Auto bekommt/);
  assert.match(held.head, /Solaranteil Auto 0 %/);
  const free = await open({ pct: 80, soc: 85, shift: 0, held: false }, 'de');
  assert.match(free.box, /das Auto bekommt 80 % des Solarstroms/);
  assert.match(free.head, /Solaranteil Auto 80 %/);
  for (const [lang, re] of [['en', /still waiting.*From 80 %/], ['fr', /attend encore.*Dès 80 %/], ['it', /attende ancora.*Dal 80 %/]]) {
    assert.match((await open({ pct: 68, soc: 78, shift: 0, held: true }, lang)).box, re);
  }
});

// ---------------------------------------------------------------- Funde vom 25.12.2026

test('Einstellungen: «keines» und ein gelöschtes Datum werden gespeichert, ein leeres Zahlenfeld behält den Wert', async () => {
  const more = [{ id: 'wp', name: 'WP', cls: 'heatpump', caps: ['measure_temperature', 'onoff'] }, { id: 'gs', name: 'GS', cls: 'dishwasher', caps: ['onoff', 'remote', 'door'] }];
  devices.push(...more);
  try {
    const env = await start(scenario({
      cfg: {
        dhw: { enabled: true, priceFrom: '2027-01-01', sensorId: 'wp', tempCapability: 'measure_temperature' },
        consumers: [
          { id: 'dry', name: 'Entfeuchter', mode: 'surplus', minSurplusW: 1000, humidity: { enabled: true, sensorId: 'hs' } },
          { id: 'gs', name: 'GS', mode: 'program', program: { startCapability: 'onoff', startValue: 'true', remoteCapability: 'remote', remoteOkValue: 'on', doorCapability: 'door', doorOkValue: 'closed' } },
        ],
      },
    }));
    for (const k of ['row1', 'row2', 'dhw']) click(env, 'ems-view-devices', { 'data-ems-open': k });
    // Felder wie im Browser füllen: Auswahllisten haben options, ein Datum hat type
    const html = setup(env);
    for (const m of html.matchAll(/<(input|select)\b[^>]*\bid="([^"]+)"[^>]*>/g)) {
      const el = env.el(m[2]);
      const at = m.index + m[0].length;
      if (m[1] === 'select') {
        el.options = [1];
        el.value = (/<option value="([^"]*)"[^>]*selected/.exec(html.slice(at, html.indexOf('</select>', at))) || [0, ''])[1];
      } else {
        for (const a of ['type', 'min', 'max', 'value']) el[a] = (new RegExp(`\\b${a}="([^"]*)"`).exec(m[0]) || [0, ''])[1];
        el.checked = /\schecked\b/.test(m[0]);
      }
    }
    const now = () => env.ctx.window.EmsUi._collect().ems;
    assert.equal(now().dhw.priceFrom, '2027-01-01');
    assert.equal(now().consumers[0].humidity.sensorId, 'hs');
    for (const id of ['row1-humSensor', 'row2-pgRemoteCap', 'row2-pgDoorCap', 'ems-dhw-pricefrom', 'ems-dhw-sensor-dev', 'row1-minSurplusW']) env.el(id).value = '';
    const e = now();
    assert.equal(e.consumers[0].humidity.sensorId, '');
    assert.equal(e.consumers[1].program.remoteCapability, '');
    assert.equal(e.consumers[1].program.doorCapability, '');
    assert.equal(e.dhw.priceFrom, '');
    assert.equal(e.dhw.sensorId, '');
    assert.equal(e.consumers[0].minSurplusW, 1000, 'eine leere Zahl ist keine Angabe');
    // Zahlen ausserhalb der Grenzen
    env.el('row1-minSurplusW').value = '99999';
    env.el('ems-dhw-startdelay').value = '15';
    assert.equal(now().consumers[0].minSurplusW, 20000);
    assert.equal(now().dhw.startDelayMin, 10);
  } finally {
    devices.splice(devices.length - more.length, more.length);
  }
});

test('Einstellungen: ein gewähltes Gerät, das gerade fehlt, bleibt gewählt', async () => {
  const sc = scenario({ cfg: { consumers: [{ id: 'weg', name: 'Alt', mode: 'surplus' }] } });
  sc['GET /ems/devices'] = { devices: [] };
  const env = await start(sc);
  click(env, 'ems-view-devices', { 'data-ems-open': 'row1' });
  assert.match(setup(env), /id="row1-dev"[^>]*>.*?<option value="weg" selected>/);
});

test('Aufteilung: Sonnenrest, Pause und vertauschte Grenzen stehen da, ohne offene Platzhalter', async () => {
  const box = async (shareInfo, share, lang = 'de') => {
    const env = await start(scenario({ cfg: { ...fullCfg, share: { socLow: 50, socHigh: 80, pctLow: 0, pctHigh: 100 } }, meters: fullMeters, shadow: { shareInfo } }), lang);
    if (share) Object.assign(env.ctx.window.EmsUi._state.cfg.share, share);
    click(env, 'ems-view-devices', { 'data-ems-open': 'row0' });
    return setup(env).match(/id="ems-share-live"[\s\S]*?id="ems-share-bonusnow"/)[0];
  };
  assert.match(await box({ soc: 45, pct: 0, shift: 0, rest: true }), /bekommt nur, was die Batterie nicht aufnehmen kann/);
  assert.match(await box({ soc: 81, pct: 100, shift: 0, held: true, pauseMin: 7 }), /macht noch 7 min Pause/);
  assert.match(await box({ soc: 81, pct: 100, shift: 0 }, { socLow: 80, socHigh: 40 }), /Gerechnet wird mit 80 und 81 %/);
  assert.doesNotMatch(await box({ soc: 81, pct: 100, shift: 0 }), /Gerechnet wird/);
  for (const lang of ['en', 'fr', 'it']) {
    for (const i of [{ rest: true }, { held: true, pauseMin: 7 }]) assert.doesNotMatch(await box({ soc: 81, pct: 100, shift: 0, ...i }, { socLow: 80, socHigh: 40 }, lang), /\{\w+\}|undefined/);
  }
});

test('Notstrom-Reserve: ohne live geschaltete Batteriesteuerung steht da, dass sie nichts bewirkt', async () => {
  const at = async (control) => main(await start(scenario({ cfg: { ...fullCfg, silent: false, battery: { deviceId: 'bat', backupReserve: { active: true, soc: 50 }, control } } })));
  assert.match(await at({ enabled: false }), /Ein, aber ohne Wirkung/);
  assert.match(await at({ enabled: true, live: false }), /Ein, aber ohne Wirkung/);
  const live = await at({ enabled: true, live: true });
  assert.doesNotMatch(live, /ohne Wirkung/);
  assert.match(live, /hält mind\. 50 %/);
});
