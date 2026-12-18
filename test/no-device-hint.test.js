'use strict';

// Frische Installation: ohne gekoppeltes Preis-Gerät steht überall dieselbe Hinweiskarte «Schritt 1: Preis-Gerät koppeln»,
// statt «Noch kein Gerät gekoppelt.» oder leeren Karten. Alles mit den echten Dateien der Einstellungsseite.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { normalizeConfig } = require('../lib/ems/Config');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const html = read('settings/index.html');
const LANGS = ['de', 'en', 'fr', 'it'];

const APP = { de: 'Dynamischer Stromtarif CH & EMS', en: 'Swiss Dynamic Tariff & EMS', fr: 'Tarif dynamique CH & EMS', it: 'Tariffa dinamica CH & EMS' };
const DEVICE = { de: 'InnoStrom dynamischer Tarif', en: 'InnoStrom dynamic tariff', fr: 'Tarif dynamique InnoStrom', it: 'Tariffa dinamica InnoStrom' };

function setupGuide() {
  const ctx = { window: {} };
  vm.createContext(ctx);
  vm.runInContext(read('settings/setup.js'), ctx);
  return ctx.window.SetupGuide;
}

test('Hinweiskarte: nennt in jeder Sprache App, Gerät und den Weg Geräte → +; die Namen stimmen mit der App überein', () => {
  const guide = setupGuide();
  const appNames = JSON.parse(read('.homeycompose/app.json')).name;
  const deviceNames = JSON.parse(read('drivers/innostrom/driver.compose.json')).name;
  for (const lang of LANGS) {
    const out = guide.noDeviceHtml(lang);
    assert.equal(APP[lang], appNames[lang], `${lang}: Test kennt den App-Namen`);
    assert.equal(DEVICE[lang], deviceNames[lang], `${lang}: Test kennt den Gerätenamen`);
    assert.ok(out.includes(APP[lang].replace(/&/g, '&amp;')), `${lang}: App-Name`);
    assert.ok(out.includes(DEVICE[lang]), `${lang}: Gerätename`);
    assert.match(out, /nodevice-hint/);
    assert.doesNotMatch(out, /undefined/);
  }
  assert.match(guide.noDeviceHtml('de'), /Schritt 1: Preis-Gerät koppeln/);
  assert.match(guide.noDeviceHtml('fr'), /Étape 1/);
  assert.match(guide.noDeviceHtml('it'), /Passo 1/);
  assert.match(guide.noDeviceHtml('en'), /Step 1/);
  assert.match(guide.noDeviceHtml('xx'), /Step 1/, 'unbekannte Sprache fällt auf Englisch zurück');
});

test('Seite: Heute, Kosten und Einrichten zeigen ohne Gerät die Hinweiskarte, die Batterie-Karte verschwindet, die Schrittliste weicht', () => {
  const fn = (name) => {
    const start = html.indexOf(`    function ${name}(`);
    assert.ok(start >= 0, name);
    return html.slice(start, html.indexOf('\n    }\n', start) + 6);
  };
  assert.match(fn('render'), /if \(!data\.paired\) \{\s*root\.innerHTML = window\.SetupGuide\.noDeviceHtml\(LANG\);\s*return;/);
  assert.match(fn('renderCost'), /if \(!data\.paired\) \{\s*root\.innerHTML = window\.SetupGuide\.noDeviceHtml\(LANG\);\s*return;/);

  // renderRef und renderShadow wirklich ausführen
  const els = {};
  const $ = (id) => { if (!els[id]) els[id] = { innerHTML: '', textContent: '', value: '', hidden: false }; return els[id]; };
  const guide = setupGuide();
  const T = {};
  const run = (name, args, data) => {
    // eslint-disable-next-line no-new-func
    const f = new Function('$', 'T', 'LANG', 'window', 'escapeHtml', 'batFilled', 'shadowRoundTrip', 'refFormFilled', `${fn(name)}\nreturn ${name};`)(
      $, T, 'de', { SetupGuide: guide }, (s) => String(s), true, 0.9, true,
    );
    return f(data);
  };
  run('renderRef', null, { paired: false });
  assert.equal(els['setup-card'].hidden, true, 'leere Schrittliste weg');
  assert.equal(els['nodevice-setup'].hidden, false);
  assert.match(els['nodevice-setup'].innerHTML, /Schritt 1: Preis-Gerät koppeln/);
  run('renderShadow', null, { paired: false });
  assert.equal(els['card-shadow'].hidden, true, 'Batterie-Karte ohne Gerät versteckt');
  assert.equal(els['shadow-root'].innerHTML, '');
  // sobald ein Gerät da ist, ist es umgekehrt
  els['shadow-root'].innerHTML = 'alt';
  T.teaserHeading = 'x'; T.benHeading = 'y'; T.teaserIntro = 'a'; T.benIntro = 'b'; T.shadowNone = 'keine';
  run('renderShadow', null, { paired: true, hasBattery: true, params: {}, days: [], total: {} });
  assert.equal(els['card-shadow'].hidden, false);
  assert.match(els['shadow-root'].innerHTML, /keine/);
  assert.ok(html.includes('id="nodevice-setup"'), 'Platzhalter in der Seite');
  assert.ok(html.indexOf('id="nodevice-setup"') < html.indexOf('id="setup-card"'), 'Hinweis steht über der Schrittliste');
});

async function openEms(lang, shadow) {
  const els = new Map();
  const el = (id) => {
    if (!els.has(id)) {
      els.set(id, {
        id, innerHTML: '', textContent: '', value: '', checked: false, hidden: false, classList: { contains: () => true, toggle() {} }, addEventListener() {},
      });
    }
    return els.get(id);
  };
  const ctx = {
    document: { getElementById: el }, window: {}, setInterval: () => 0, console, Object, Promise, Date, Number, isFinite, String, JSON, Math,
  };
  vm.createContext(ctx);
  vm.runInContext(read('settings/setup.js'), ctx);
  vm.runInContext(read('settings/ems.js'), ctx);
  const res = {
    'GET /ems/shadow': shadow,
    'GET /ems/consumers': { current: [], events: [] },
    'GET /ems/devices': { devices: [] },
    'GET /ems/flows': { flows: [] },
    'GET /meters': null,
    'GET /ems/plan': { days: [], nowMs: Date.now() },
    'GET /ems/jobs': { jobs: [] },
    'GET /ems/command-flows': { ok: true, status: {} },
    'GET /ems/ref-check?fresh=1': { ok: true, issues: [] },
  };
  await ctx.window.EmsUi.init((m, p) => Promise.resolve(res[`${m} ${p}`]), lang);
  return { setup: els.get('ems-view-devices').innerHTML, plan: els.get('ems-view-plan').innerHTML };
}

test('Ausblick und EMS-Einrichtung: ohne Preis-Gerät die Hinweiskarte zuerst, in jeder Sprache', async () => {
  const shadow = { enabled: false, deviceExists: false, priceDevice: false, shadow: true, config: normalizeConfig({}) };
  for (const lang of LANGS) {
    const r = await openEms(lang, shadow);
    assert.ok(r.plan.includes(DEVICE[lang]), `${lang}: Ausblick nennt das Preis-Gerät`);
    assert.match(r.plan, /nodevice-hint/);
    assert.ok(r.setup.includes(DEVICE[lang]), `${lang}: EMS-Einrichtung nennt das Preis-Gerät`);
    assert.ok(r.setup.indexOf('nodevice-hint') < r.setup.indexOf('sub'), `${lang}: Hinweiskarte steht vor dem EMS-Text`);
  }
});

test('Ausblick und EMS-Einrichtung: mit Preis-Gerät keine Hinweiskarte', async () => {
  const shadow = { enabled: false, deviceExists: false, priceDevice: true, shadow: true, config: normalizeConfig({}) };
  const r = await openEms('de', shadow);
  assert.doesNotMatch(r.plan, /nodevice-hint/);
  assert.doesNotMatch(r.setup, /nodevice-hint/);
  assert.match(r.setup, /Energiemanagement/, 'der EMS-Hinweis bleibt');
});

test('Widgets: «Kein Gerät gekoppelt» sagt in allen Sprachen, welches Gerät hinzuzufügen ist', () => {
  const deviceNames = JSON.parse(read('drivers/innostrom/driver.compose.json')).name;
  for (const lang of LANGS) {
    const loc = JSON.parse(read(`locales/${lang}.json`));
    for (const [section, key] of [['widget', 'noDevice'], ['costWidget', 'noDevice'], ['priceList', 'noDevice']]) {
      assert.ok(loc[section][key].includes(deviceNames[lang]), `${lang}.${section}.${key}`);
    }
  }
});
