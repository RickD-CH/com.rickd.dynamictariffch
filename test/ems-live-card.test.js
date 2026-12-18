'use strict';

// Karte «So gehst du live» auf «Heute»: vier messbare Punkte, weg sobald alle erfüllt sind oder das Energiemanagement aus ist.
// Mit der echten Seite (settings/ems.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { normalizeConfig } = require('../lib/ems/Config');

const emsJs = fs.readFileSync(path.join(__dirname, '../settings/ems.js'), 'utf8');
const COMMANDS = [
  { id: 'charger.start', title: 'Wallbox: Laden starten', group: 'charger', groupTitle: 'Wallbox' },
  { id: 'charger.stop', title: 'Wallbox: Laden stoppen', group: 'charger', groupTitle: 'Wallbox' },
];
const FLOW = [{ id: 'f', name: 'Mein Flow', advanced: true }];

async function open({ lang = 'de', enabled = true, silent = true, chargerLive = false, meter = 'em', flows = 'ok', checkOk = true, priceDevice = true, handlersOut } = {}) {
  const els = new Map();
  const handlers = {};
  const el = (id) => {
    if (!els.has(id)) els.set(id, { id, innerHTML: '', textContent: '', value: '', checked: false, hidden: false, classList: { contains: () => true, toggle() {} }, addEventListener: (t, f) => { handlers[id + ':' + t] = f; } });
    return els.get(id);
  };
  const clicks = [];
  el('t-settings').click = () => clicks.push('tab-settings');
  const ctx = { document: { getElementById: el }, window: { SetupNav: { go: (k) => clicks.push('nav-' + k) } }, setInterval: () => 0, console, Object, Promise, Date, Number, isFinite, String, JSON, Math };
  vm.createContext(ctx);
  vm.runInContext(emsJs, ctx);
  const config = normalizeConfig({
    enabled, silent,
    devices: { meter: { id: meter } },
    charger: { enabled: true, id: 'wb', live: chargerLive },
  });
  const status = Object.fromEntries(COMMANDS.map((c) => [c.id, { state: flows, flows: flows === 'missing' ? [] : FLOW }]));
  const res = {
    'GET /ems/shadow': { enabled, deviceExists: true, priceDevice, shadow: true, config, pv: {}, current: null, charger: { current: null }, commands: COMMANDS },
    'GET /ems/consumers': { current: [], events: [] },
    'GET /ems/devices': { devices: [] }, 'GET /ems/flows': { flows: [] }, 'GET /meters': null,
    'GET /ems/command-flows': checkOk ? { ok: true, status } : { ok: false },
  };
  await ctx.window.EmsUi.init((m, p) => Promise.resolve(res[`${m} ${p}`]), lang);
  return { main: () => els.get('ems-view-main').innerHTML, handlers, clicks };
}

const card = (html) => (html.match(/<div class="card" id="ems-livecard">.*?<\/p><\/div>/s) || [''])[0];

test('Karte: am Anfang (Testmodus an, nichts freigegeben) vier Punkte, Wegweiser stimmen', async () => {
  const c = card((await open()).main());
  assert.match(c, /So gehst du live/);
  assert.match(c, /Pflichtquellen eingerichtet/);
  assert.match(c, /Noch kein Ziel freigegeben/);
  assert.match(c, /Wird geprüft, sobald ein Ziel freigegeben ist/);
  assert.match(c, /Testmodus ist an: es wird noch nichts geschaltet/);
  assert.match(c, /data-ems-gotest/);
  assert.doesNotMatch(c, /data-ems-gosetup/, 'Quellen sind da: kein Sprung zum Einrichten');
  assert.match(c, /Ob der Plan passt, siehst du unter «Ausblick»/);
});

test('Karte: fehlende Pflichtquelle wird beim Namen genannt, mit Sprung zum Einrichten', async () => {
  const c = card((await open({ meter: '' })).main());
  assert.match(c, /Noch offen: .*Netzzähler/);
  assert.match(c, /data-ems-gosetup/);
});

test('Karte: freigegebenes Ziel ohne Flow zählt; mit Flow und Testmodus aus verschwindet die Karte', async () => {
  const gap = card((await open({ chargerLive: true, flows: 'missing', silent: false })).main());
  assert.match(gap, /Freigegeben: Wallbox/);
  assert.match(gap, /Freigegebene Ziele ohne Flow: 1 \(Warnung oben\)/);
  assert.match(gap, /Testmodus ist aus: Befehle werden gesendet/);
  assert.equal(card((await open({ chargerLive: true, flows: 'ok', silent: false })).main()), '', 'alles erfüllt: keine Karte');
  const part = card((await open({ chargerLive: true, flows: 'ok', silent: true })).main());
  assert.match(part, /Jedes freigegebene Ziel hat einen Flow/);
  assert.match(part, /Testmodus ist an/);
});

test('Karte: nicht da bei ausgeschaltetem Energiemanagement; Flows nicht prüfbar ist kein «in Ordnung»', async () => {
  assert.equal(card((await open({ enabled: false })).main()), '');
  assert.match(card((await open({ chargerLive: true, checkOk: false, silent: false })).main()), /Flows konnten nicht geprüft werden/);
});

test('Karte: die zwei Knöpfe springen (Einrichten, Testmodus)', async () => {
  const r = await open({ meter: '' });
  const t = (attr) => ({ getAttribute: (n) => (n === attr ? '1' : null), parentNode: null });
  r.handlers['ems-view-main:click']({ target: t('data-ems-gosetup'), preventDefault() {} });
  assert.deepEqual(r.clicks, ['tab-settings', 'nav-ems']);
});

test('Karte in allen vier Sprachen', async () => {
  const exp = { de: /So gehst du live/, en: /How to go live/, fr: /Passer en réel/, it: /Come passare al reale/ };
  for (const [lang, re] of Object.entries(exp)) assert.match(card((await open({ lang })).main()), re, lang);
  assert.match(card((await open({ lang: 'it' })).main()), /«Previsione»/);
  assert.match(card((await open({ lang: 'fr' })).main()), /« Aperçu »/);
  assert.match(card((await open({ lang: 'en' })).main()), /“Outlook”/);
});
