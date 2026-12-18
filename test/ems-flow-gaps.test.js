'use strict';

// «Heute» und der Schalter warnen, wenn ein freigegebenes Ziel (Batterie, Wallbox, Verbraucher) keinen funktionierenden
// Flow auf seine Befehle hat: ohne Flow passiert am Gerät nichts. Mit der echten Seite (settings/ems.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { normalizeConfig } = require('../lib/ems/Config');

const emsJs = fs.readFileSync(path.join(__dirname, '../settings/ems.js'), 'utf8');

const COMMANDS = [
  { id: 'battery.charge', title: 'Batterie: aus dem Netz laden', group: 'battery', groupTitle: 'Batterie' },
  { id: 'battery.hold', title: 'Batterie: halten', group: 'battery', groupTitle: 'Batterie' },
  { id: 'battery.normal', title: 'Batterie: Normalbetrieb', group: 'battery', groupTitle: 'Batterie' },
  { id: 'charger.start', title: 'Wallbox: Laden starten', group: 'charger', groupTitle: 'Wallbox' },
  { id: 'charger.set', title: 'Wallbox: Ladeleistung setzen', group: 'charger', groupTitle: 'Wallbox' },
  { id: 'charger.stop', title: 'Wallbox: Laden stoppen', group: 'charger', groupTitle: 'Wallbox' },
  { id: 'consumer.flow:a.on', title: 'Entfeuchter: einschalten', group: 'consumer', groupTitle: 'Verbraucher' },
  { id: 'consumer.flow:a.off', title: 'Entfeuchter: ausschalten', group: 'consumer', groupTitle: 'Verbraucher' },
];
const FLOW = [{ id: 'f', name: 'Mein Flow', advanced: true }];
const all = (state) => Object.fromEntries(COMMANDS.map((c) => [c.id, { state, flows: state === 'missing' ? [] : FLOW }]));

async function open({
  lang = 'de', enabled = true, batLive = true, chargerLive = true, consumerLive = true, status, checkOk = true, calls = [],
}) {
  const els = new Map();
  const handlers = {};
  const el = (id) => {
    if (!els.has(id)) els.set(id, { id, innerHTML: '', textContent: '', value: '', checked: false, hidden: false, classList: { contains: () => true, toggle() {} }, addEventListener: (t, f) => { handlers[`${id}:${t}`] = f; } });
    return els.get(id);
  };
  const ctx = { document: { getElementById: el }, window: {}, setInterval: () => 0, console, Object, Promise, Date, Number, isFinite, String, JSON, Math };
  vm.createContext(ctx);
  vm.runInContext(emsJs, ctx);
  let config = normalizeConfig({
    enabled,
    devices: { meter: { id: 'em' } },
    battery: { deviceId: 'bat', control: { enabled: true, live: batLive } },
    charger: { enabled: true, id: 'wb', live: chargerLive },
    car: { deviceId: 'car' },
    consumers: [{ id: 'flow:a', name: 'Entfeuchter', enabled: true, controlKind: 'flow', live: consumerLive }],
  });
  let flowStatus = status;
  const res = () => ({
    'GET /ems/shadow': { enabled: config.enabled, deviceExists: true, priceDevice: true, shadow: true, config, pv: {}, current: null, charger: { current: null }, commands: COMMANDS },
    'GET /ems/consumers': { current: [], events: [] },
    'GET /ems/devices': { devices: [] }, 'GET /ems/flows': { flows: [] }, 'GET /meters': null,
    'GET /ems/command-flows': checkOk ? { ok: true, status: flowStatus } : { ok: false },
  });
  const api = (m, p, b) => {
    calls.push(`${m} ${p}`);
    if (m === 'PUT' && p === '/ems/toggle') {
      config = normalizeConfig({
        ...config,
        battery: { ...config.battery, control: { ...config.battery.control, live: b.target === 'battery' ? b.live : config.battery.control.live } },
        charger: { ...config.charger, live: b.target === 'charger' ? b.live : config.charger.live },
      });
      return Promise.resolve({});
    }
    return Promise.resolve(res()[`${m} ${p}`]);
  };
  await ctx.window.EmsUi.init(api, lang);
  return { els, handlers, setStatus: (s) => { flowStatus = s; }, main: () => els.get('ems-view-main').innerHTML };
}

test('Heute: freigegebene Ziele ohne Flow bekommen je eine Warnung mit Zahlen und dem Weg', async () => {
  const r = await open({ status: all('missing') });
  const html = r.main();
  assert.match(html, /Batterie ist freigegeben, aber für 3 von 3 Befehlen wartet kein funktionierender Flow\. Am Gerät passiert nichts\. So geht es: Einrichten › EMS › Flow-Rezepte\./);
  assert.match(html, /Wallbox ist freigegeben, aber für 3 von 3 Befehlen/);
  assert.match(html, /Entfeuchter ist freigegeben, aber für 2 von 2 Befehlen/);
});

test('Heute: ausgeschalteter, defekter oder leerer Flow zählt auch als «funktioniert nicht»', async () => {
  const status = all('ok');
  status['battery.hold'] = { state: 'off', flows: FLOW };
  status['charger.set'] = { state: 'broken', flows: FLOW };
  status['consumer.flow:a.on'] = { state: 'empty', flows: FLOW };
  const html = (await open({ status })).main();
  assert.match(html, /Batterie ist freigegeben, aber für 1 von 3 Befehlen/);
  assert.match(html, /Wallbox ist freigegeben, aber für 1 von 3 Befehlen/);
  assert.match(html, /Entfeuchter ist freigegeben, aber für 1 von 2 Befehlen/);
});

test('Heute: keine Warnung, wenn alles einen Flow hat, das Ziel nicht freigegeben ist, das EMS aus ist oder die Prüfung nicht möglich war', async () => {
  assert.doesNotMatch((await open({ status: all('ok') })).main(), /ist freigegeben, aber/, 'alle Flows da');
  assert.doesNotMatch((await open({ status: all('missing'), batLive: false, chargerLive: false, consumerLive: false })).main(), /ist freigegeben, aber/, 'nichts freigegeben');
  assert.doesNotMatch((await open({ status: all('missing'), enabled: false })).main(), /ist freigegeben, aber/, 'EMS aus');
  assert.doesNotMatch((await open({ status: all('missing'), checkOk: false })).main(), /ist freigegeben, aber/, 'Prüfung nicht möglich: kein falscher Alarm');
  const part = await open({ status: all('ok'), batLive: false });
  assert.doesNotMatch(part.main(), /Batterie ist freigegeben/);
});

test('Zeile und Zusammenfassung im Klartext, in allen vier Sprachen', async () => {
  const expect = {
    de: [/Kein Flow für 3 von 3 Befehlen/, /0 von 8 Befehlen mit Flow/],
    en: [/No flow for 3 of 3 commands/, /0 of 8 commands with a flow/],
    fr: [/Aucun Flow pour 3 commandes sur 3/, /0 commandes sur 8 avec un Flow/],
    it: [/Nessun Flow per 3 comandi su 3/, /0 comandi su 8 con un Flow/],
  };
  const warn = {
    de: /Batterie ist freigegeben, aber für 3 von 3 Befehlen/,
    en: /is released, but for 3 of 3 commands no working flow/,
    fr: /est autorisé, mais pour 3 commandes sur 3 aucun Flow fonctionnel/,
    it: /è abilitato, ma per 3 comandi su 3 non c’è nessun Flow funzionante/,
  };
  for (const lang of ['de', 'en', 'fr', 'it']) {
    const r = await open({ lang, status: all('missing') });
    const main = r.main();
    assert.match(main, warn[lang], `${lang}: Warnung in Heute`);
    assert.doesNotMatch(main, /\{(bad|n|name|ok)\}|undefined/, `${lang}: Platzhalter ersetzt`);
    const devices = (() => { r.handlers['ems-view-devices:click']({ target: { getAttribute: (n) => (n === 'data-ems-open' ? 'cmd' : null), parentNode: null } }); return r.els.get('ems-view-devices').innerHTML; })();
    assert.match(devices, expect[lang][0], `${lang}: Zeilen-Abzeichen`);
    assert.match(devices, expect[lang][1], `${lang}: Zusammenfassung`);
    assert.doesNotMatch(devices, /\{(bad|n|ok)\}|undefined/, `${lang}: Platzhalter in der Einrichtung`);
  }
});

test('Schalter: beim Freigeben werden die Flows frisch geprüft und die Warnung steht neben dem Schalter', async () => {
  const calls = [];
  const r = await open({ status: all('ok'), batLive: false, chargerLive: false, consumerLive: false, calls });
  assert.doesNotMatch(r.main(), /Batterie ist freigegeben/);
  r.setStatus(all('missing')); // inzwischen gibt es keinen Flow (zum Beispiel gelöscht)
  const before = calls.filter((c) => c === 'GET /ems/command-flows').length;
  r.handlers['ems-view-main:change']({ target: { id: '', checked: true, getAttribute: (n) => (n === 'data-ems-toggle' ? 'battery' : null) } });
  await new Promise((res) => setTimeout(res, 30));
  assert.equal(calls.filter((c) => c === 'GET /ems/command-flows').length, before + 1, 'genau eine frische Prüfung');
  const err = r.els.get('ems-toggle-err');
  assert.equal(err.hidden, false);
  assert.match(err.textContent, /Batterie ist freigegeben, aber für 3 von 3 Befehlen/);
  assert.match(r.main(), /Batterie ist freigegeben, aber für 3 von 3 Befehlen/, 'und die Warnung oben in Heute');
});

test('Schalter: ausschalten prüft nichts, und mit vorhandenem Flow bleibt es still', async () => {
  const calls = [];
  const r = await open({ status: all('ok'), batLive: true, chargerLive: false, consumerLive: false, calls });
  const before = calls.filter((c) => c === 'GET /ems/command-flows').length;
  r.handlers['ems-view-main:change']({ target: { id: '', checked: false, getAttribute: (n) => (n === 'data-ems-toggle' ? 'battery' : null) } });
  await new Promise((res) => setTimeout(res, 30));
  assert.equal(calls.filter((c) => c === 'GET /ems/command-flows').length, before, 'beim Ausschalten keine Prüfung');
  r.handlers['ems-view-main:change']({ target: { id: '', checked: true, getAttribute: (n) => (n === 'data-ems-toggle' ? 'battery' : null) } });
  await new Promise((res) => setTimeout(res, 30));
  const err = r.els.get('ems-toggle-err');
  assert.ok(!err || err.hidden === true || !/freigegeben/.test(err.textContent), 'alle Flows da: keine Warnung');
});
