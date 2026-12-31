'use strict';

// Fehlermeldungen sagen, was jetzt gilt oder zu tun ist: Preis-Banner («Heute», Status) und EMS-Fehler auf «Heute».
// Mit der echten Seite (settings/index.html, settings/ems.js) und den echten Texten in vier Sprachen.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { normalizeConfig } = require('../lib/ems/Config');

const html = fs.readFileSync(path.join(__dirname, '../settings/index.html'), 'utf8');
const emsJs = fs.readFileSync(path.join(__dirname, '../settings/ems.js'), 'utf8');

function pageTable(name) {
  const m = new RegExp(`var ${name} = \\{`).exec(html);
  assert.ok(m, name);
  const start = html.indexOf('{', m.index);
  let depth = 0; let inStr = null; let j = start;
  for (; j < html.length; j += 1) {
    const c = html[j];
    if (inStr) { if (c === '\\') { j += 1; continue; } if (c === inStr) inStr = null; continue; }
    if (c === '\'' || c === '"') { inStr = c; continue; }
    if (c === '{') depth += 1;
    if (c === '}') { depth -= 1; if (depth === 0) break; }
  }
  return vm.runInNewContext(`(${html.slice(start, j + 1)})`, {}, { timeout: 2000 });
}
function fnSource(name) {
  const start = html.indexOf(`      function ${name}(`);
  assert.ok(start >= 0, name);
  return html.slice(start, html.indexOf('\n      }\n', start) + 9);
}

// ---------------------------------------------------------------- Preis-Banner
function banner(lang, prices) {
  const els = {};
  const $ = (id) => { if (!els[id]) els[id] = { innerHTML: '', textContent: '', className: '', hidden: false, kids: [], appendChild(n) { this.kids.push(n.text); } }; return els[id]; };
  const T = pageTable({ de: 'T_DE', en: 'T_EN', fr: 'T_FR', it: 'T_IT' }[lang]);
  const document = { createTextNode: (text) => ({ text }) };
  const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const st = {
    paired: true, level: 'warn', environment: 'prod', priceField: 'integrated', metering: 'x', appVersion: '1',
    reports: { monitored: false, kinds: [], consumers: [] },
    prices: {
      issues: [], lastOk: null, lastOkAgeMin: null, failures: 0, lastError: null, nextPlanned: null, todaySlots: 96, todayExpected: 96, tomorrowSlots: 96, tomorrowExpected: 96, ...prices,
    },
  };
  const stub = 'var ageText=function(){return "1 h"},clockText=function(){return "08:00"},agoPhrase=function(x){return x},fmtStamp=function(){return ""},daysText=function(){return ""},LOCALE="de-CH";';
  // eslint-disable-next-line no-new-func
  new Function('$', 'T', 'escapeHtml', 'document', `${stub}\n${fnSource('renderStatus')}\nrenderStatus(${JSON.stringify(st)});`)($, T, escapeHtml, document);
  return els['status-banner'].kids.join('');
}

// Status-Tabelle mit den echten Zeit-Funktionen der Seite
function statusTable(lang, priceField, ageMin) {
  const els = {};
  const $ = (id) => { if (!els[id]) els[id] = { innerHTML: '', appendChild() {} }; return els[id]; };
  const T = pageTable({ de: 'T_DE', en: 'T_EN', fr: 'T_FR', it: 'T_IT' }[lang]);
  const st = {
    paired: true, level: 'ok', environment: 'production', priceField,
    reports: { monitored: true, thresholdHours: 0, kinds: [], consumers: [{ name: 'E-Auto', ageMin, level: 'ok' }] },
    prices: { issues: [], lastOk: 1, lastOkAgeMin: 5, failures: 0, lastError: null, nextPlanned: null, todaySlots: 96, todayExpected: 96, tomorrowSlots: 0, tomorrowExpected: 96 },
  };
  const from = html.indexOf('    function agoPhrase(');
  const ago = html.slice(from, html.indexOf('\n    }\n', from) + 7);
  // eslint-disable-next-line no-new-func
  new Function('$', 'T', 'escapeHtml', 'document', `var LOCALE="de-CH";${ago}\n${fnSource('ageText')}\n${fnSource('sinceText')}\n${fnSource('renderStatus')}\nrenderStatus(${JSON.stringify(st)});`)($, T, (x) => String(x), { createTextNode: (text) => ({ text }) });
  return els['status-body'].innerHTML;
}

test('Status-Tabelle: «Preis für Flows» heisst wie in den Geräte-Einstellungen, ohne Meldung steht nicht «vor nie»', () => {
  const setting = JSON.parse(fs.readFileSync(path.join(__dirname, '../drivers/innostrom/driver.compose.json'), 'utf8')).settings
    .flatMap((g) => g.children || [g]).find((x) => x.id === 'price_field');
  for (const lang of ['de', 'en', 'fr', 'it']) {
    for (const v of setting.values) assert.ok(statusTable(lang, v.id, 5).includes(`${setting.label[lang]}: ${v.label[lang]}<`), `${lang} ${v.id}`);
    const T = pageTable({ de: 'T_DE', en: 'T_EN', fr: 'T_FR', it: 'T_IT' }[lang]);
    assert.ok(statusTable(lang, 'integrated', null).includes(`E-Auto: ${T.never}<`), lang);
  }
  assert.match(statusTable('de', 'integrated', null), /E-Auto: noch nie gemeldet</);
  assert.match(statusTable('de', 'integrated', 4), /E-Auto: vor 4 min</);
});

test('Preis-Banner: «Kein Preis für jetzt» sagt, wann die App wieder fragt', () => {
  const t = banner('de', { issues: ['no_current_price'], todaySlots: 0, lastError: { code: 'NETWORK', message: 'x', at: 1 } });
  assert.match(t, /Kein Preis für jetzt vorhanden\. Die App fragt jede Viertelstunde und beim Öffnen der Einstellungen neu nach\./);
});

test('Preis-Banner: frisch gekoppelt (kein Fehler, noch keine Preise) erklärt es der bestehende Hinweis, nicht doppelt', () => {
  const t = banner('de', { issues: ['no_current_price'], todaySlots: 0, lastError: null });
  assert.match(t, /Der Netzbetreiber liefert noch keine Preise/);
  assert.doesNotMatch(t, /jede Viertelstunde/);
});

test('Preis-Banner: «Abruf schlägt fehl» richtet sich nach der Fehlerart', () => {
  const f = (code) => banner('de', { issues: ['fetch_failing'], failures: 5, lastError: { code, message: 'x', at: 1 } });
  assert.match(f('NETWORK'), /Keine Antwort vom Netzbetreiber \(Internet oder Server\)\. Die App versucht es später wieder\./);
  assert.match(f('TIMEOUT'), /Keine Antwort vom Netzbetreiber/);
  assert.match(f('SERVER'), /Der Server des Netzbetreibers meldet einen Fehler\. Die App versucht es später wieder\./);
  for (const code of ['BAD_REQUEST', 'INVALID_RESPONSE']) {
    assert.match(f(code), /Prüfe die Messpunktnummer unter «Reparieren»\. Hilft das nicht, unten «Fehler melden: Diagnose kopieren»\./, code);
  }
});

test('Preis-Banner: veraltete Preise und fehlende Preise für morgen', () => {
  assert.match(banner('de', { issues: ['stale'] }), /älter als 26 Stunden\. Die Ursache steht unten im Status unter «Letzter Fehler»\./);
  assert.match(banner('de', { issues: ['no_tomorrow'] }), /Die Preise für morgen fehlen noch\. Der Netzbetreiber hat sie noch nicht geliefert\. Die heutigen Preise gelten weiter\./);
});

test('Preis-Banner: mehrere Meldungen bleiben getrennt, «Anmeldung abgelehnt» behält seinen Text', () => {
  const t = banner('de', { issues: ['auth', 'no_current_price'], todaySlots: 0, lastError: { code: 'AUTH', message: 'x', at: 1 } });
  assert.match(t, /Anmeldung beim Netzbetreiber abgelehnt: Token und Messpunktnummer prüfen oder unter «Reparieren» neu anmelden · Kein Preis für jetzt vorhanden\./);
  assert.doesNotMatch(t, /abgelehnt[^·]*\. Die App/, 'auth bekommt keinen Zusatz (hat die Handlung schon)');
});

test('Preis-Banner in allen vier Sprachen vollständig', () => {
  const exp = {
    de: /Keine Antwort vom Netzbetreiber/, en: /No answer from the grid operator/, fr: /Pas de réponse du gestionnaire de réseau/, it: /Nessuna risposta dal gestore di rete/,
  };
  for (const [lang, re] of Object.entries(exp)) {
    assert.match(banner(lang, { issues: ['fetch_failing'], failures: 4, lastError: { code: 'TIMEOUT', message: 'x', at: 1 } }), re, lang);
    for (const k of ['stAct_no_current_price', 'stAct_fetch_net', 'stAct_fetch_server', 'stAct_fetch_other', 'stAct_stale', 'stAct_no_tomorrow']) {
      const T = pageTable({ de: 'T_DE', en: 'T_EN', fr: 'T_FR', it: 'T_IT' }[lang]);
      assert.ok(T[k] && T[k].length > 15, `${lang}.${k}`);
    }
  }
});

// ---------------------------------------------------------------- EMS-Fehler auf «Heute»
async function ems(lang, errors, reason) {
  const els = new Map();
  const el = (id) => {
    if (!els.has(id)) els.set(id, { id, innerHTML: '', textContent: '', value: '', checked: false, hidden: false, classList: { contains: () => true, toggle() {} }, addEventListener() {} });
    return els.get(id);
  };
  const ctx = { document: { getElementById: el }, window: {}, setInterval: () => 0, console, Object, Promise, Date, Number, isFinite, String, JSON, Math };
  vm.createContext(ctx);
  vm.runInContext(emsJs, ctx);
  const config = normalizeConfig({ enabled: true, devices: { meter: { id: 'em' } }, charger: { enabled: true, id: 'wb' } });
  const res = {
    'GET /ems/shadow': {
      enabled: true, deviceExists: true, priceDevice: true, shadow: true, config, pv: {}, current: { errors }, commands: [],
      charger: { current: reason ? { mine: { mode: 'error', reason }, connected: false } : null },
    },
    'GET /ems/consumers': { current: [], events: [] }, 'GET /ems/devices': { devices: [] }, 'GET /ems/flows': { flows: [] }, 'GET /meters': null, 'GET /ems/command-flows': { ok: false },
  };
  await ctx.window.EmsUi.init((m, p) => Promise.resolve(res[`${m} ${p}`]), lang);
  return els.get('ems-view-main').innerHTML;
}

test('EMS-Fehler: die sechs festen Sätze mit nächstem Schritt, unbekannte bleiben unverändert', async () => {
  const h = await ems('de', ['Netzzähler nicht lesbar', 'Batterie nicht lesbar', 'Phasenströme nicht lesbar', 'Etwas Neues ging schief']);
  assert.match(h, /Netzzähler nicht lesbar: Gerät in Homey prüfen \(offline\?\) oder unter Einrichten › EMS › Netzzähler ein anderes Gerät wählen\./);
  assert.match(h, /Batterie nicht lesbar: Gerät in Homey prüfen/);
  assert.match(h, /Phasenströme nicht lesbar: unter Einrichten › EMS › Hausanschluss/);
  assert.match(h, /Etwas Neues ging schief/);
  for (const [raw, re] of [
    ['Batterie noch nicht gewählt', /Batterie noch nicht gewählt: unter Einrichten/],
    ['Wallbox nicht lesbar', /Wallbox nicht lesbar: Gerät in Homey prüfen/],
    ['Geräte noch nicht gewählt (Einstellungen)', /Geräte noch nicht gewählt: unter Einrichten › EMS Netzzähler und Wallbox wählen\./],
  ]) assert.match(await ems('de', [raw]), re, raw);
});

test('EMS-Fehler: in en, fr und it nicht mehr auf Deutsch', async () => {
  const exp = { en: /Grid meter not readable: check the device in Homey/, fr: /Compteur réseau illisible : vérifiez l’appareil dans Homey/, it: /Contatore di rete non leggibile: controlla il dispositivo in Homey/ };
  for (const [lang, re] of Object.entries(exp)) {
    const h = await ems(lang, ['Netzzähler nicht lesbar']);
    assert.match(h, re, lang);
    assert.doesNotMatch(h, /Netzzähler nicht lesbar/, `${lang}: kein deutscher Rest`);
  }
});

test('EMS-Fehler: auch der Grund im Modus-Feld wird übersetzt', async () => {
  const h = await ems('en', [], 'Wallbox nicht lesbar');
  assert.match(h, /EV charger not readable: check the device in Homey/);
  assert.doesNotMatch(h, /Wallbox nicht lesbar/);
});
