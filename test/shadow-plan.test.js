'use strict';

// Kosten-Reiter, untere Karte: Fahrplan-Zuordnung (addPlan) und die Anzeige als Batterie-Teaser bzw. Batterie-Gewinn.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { addPlan } = require('../lib/ShadowPlan');

const shadow = {
  params: {},
  days: [
    {
      key: '2026-11-12', noBattery: 900, actual: 677, pvOnly: 840, withGrid: 662, gridChargeValue: 178, efficiency: 92,
    },
    {
      key: '2026-11-13', noBattery: 1000, actual: 800, pvOnly: 850, withGrid: 600, gridChargeValue: 250, efficiency: 50,
    },
  ],
  total: {
    noBattery: 1900, actual: 1477, withGrid: 1262, efficiency: 66,
  },
};

test('addPlan: Fahrplan-Kosten je Tag (CHF -> Rp.), eigene Effizienz, Summe nur über Tage mit Fahrplan', () => {
  const r = addPlan(shadow, { '2026-11-13': { mine: 6.5, other: 8 } });
  assert.equal(r.days[0].plan, null, '12.11. ohne Fahrplan-Wert');
  assert.equal(r.days[0].planEfficiency, null);
  assert.equal(r.days[1].plan, 650);
  assert.equal(r.days[1].planEfficiency, 88, '(1000 - 650) / (1000 - 600)');
  assert.equal(r.total.planDays, 1);
  assert.equal(r.total.plan, 650);
  assert.equal(r.total.planEfficiency, 88);
  assert.equal(r.total.efficiency, 66, 'bestehende Werte bleiben');
  const none = addPlan(shadow, null);
  assert.equal(none.total.planDays, 0);
  assert.equal(none.total.plan, null);
});

// ---------------------------------------------------------------- Anzeige mit der echten Seite und den echten Texten

const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../settings/index.html'), 'utf8');

/** «var NAME = { … };» aus der Seite lesen (Zeichenketten und Klammern beachten), ohne die Seite auszuführen. */
function pageTable(name) {
  const m = new RegExp(`var ${name} = \\{`).exec(html);
  assert.ok(m, name);
  const start = html.indexOf('{', m.index);
  let depth = 0;
  let inStr = null;
  let j = start;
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
  const start = html.indexOf(`    function ${name}(`);
  assert.ok(start >= 0, name);
  return html.slice(start, html.indexOf('\n    }\n', start) + 6);
}

const days = [
  {
    key: '2026-12-16', noBattery: 900, actual: 677, pvOnly: 840, withGrid: 662, unused: 15, batteryGain: 223,
  },
  {
    key: '2026-12-17', noBattery: 1000, actual: 800, pvOnly: 850, withGrid: 600, unused: 200, batteryGain: 200,
  },
];
const total = {
  noBattery: 1900, actual: 1477, pvOnly: 1690, withGrid: 1262, unused: 215, batteryGain: 423,
};

function draw(lang, data, batFilled = true) {
  const els = {};
  const $ = (id) => { if (!els[id]) els[id] = { innerHTML: '', textContent: '', value: '', hidden: false }; return els[id]; };
  const T = { de: pageTable('T_DE'), en: pageTable('T_EN'), fr: pageTable('T_FR'), it: pageTable('T_IT') }[lang];
  const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const src = `${fnSource('chf')}\n${fnSource('renderShadow')}\nreturn renderShadow;`;
  // eslint-disable-next-line no-new-func
  const render = new Function('$', 'T', 'escapeHtml', 'batFilled', 'shadowRoundTrip', src)($, T, escapeHtml, batFilled, 0.9);
  render(data);
  return { els, T, out: els['shadow-root'].innerHTML };
}

test('Kosten ohne Batterie (Teaser): Rechenbeispiel mit Eingabe, Spalten Real / Nur PV / Mit Netz / Potenzial und Summenzeile', () => {
  const r = draw('de', {
    paired: true, hasBattery: false, params: { capacityKwh: 10, powerKw: 5, roundTrip: 0.9 }, days, total,
  }, false);
  assert.equal(r.els['teaser-form'].hidden, false, 'Eingabe sichtbar');
  assert.equal(r.els['bat-cap'].value, 10);
  assert.equal(r.els['bat-pow'].value, 5);
  assert.equal(r.els['h2-shadow'].textContent, 'Was eine Batterie dir gebracht hätte (Rechenbeispiel)');
  assert.doesNotMatch(r.els['p-shadow-intro'].textContent, /nichts gesteuert/i);
  assert.match(r.out, /<th>Tag<\/th><th>Real \(ohne Batterie\)<\/th><th>Mit Batterie, nur PV<\/th><th>Mit Batterie, auch Netz<\/th><th>Potenzial<\/th>/);
  assert.match(r.out, /<td>17\.12\.<\/td><td>8\.00<\/td><td>8\.50<\/td><td>6\.00<\/td><td class="good">2\.00<\/td>/);
  assert.match(r.out, /<td>Summe<\/td><td>14\.77<\/td><td>16\.90<\/td><td>12\.62<\/td><td class="good">2\.15<\/td>/);
  assert.match(r.out, /Potenzial in 2 Tagen: CHF 2\.15, pro Tag CHF 1\.07\./);
  assert.match(r.out, /Schätzung|Rechenbeispiel/);
  assert.doesNotMatch(r.out, /Fahrplan|Effizienz|Wert Netzl/);
});

test('Kosten mit Batterie: nur Ohne Batterie / Real / Gewinn, Summe und Erklärung, keine Eingabe', () => {
  const r = draw('de', {
    paired: true, hasBattery: true, params: { capacityKwh: 13.8, powerKw: 7, roundTrip: 0.9 }, days, total,
  });
  assert.equal(r.els['teaser-form'].hidden, true, 'Eingabe versteckt');
  assert.equal(r.els['h2-shadow'].textContent, 'Was die Batterie gebracht hat');
  assert.match(r.out, /<th>Tag<\/th><th>Ohne Batterie<\/th><th>Real<\/th><th>Gewinn<\/th>/);
  assert.match(r.out, /<td>16\.12\.<\/td><td>9\.00<\/td><td>6\.77<\/td><td class="good">2\.23<\/td>/);
  assert.match(r.out, /<td>Summe<\/td><td>19\.00<\/td><td>14\.77<\/td><td class="good">4\.23<\/td>/);
  assert.match(r.out, /Gewinn in 2 Tagen: CHF 4\.23, pro Tag CHF 2\.12\./);
  assert.match(r.out, /Ohne Batterie = der gemessene Haushaltsrest/);
  assert.doesNotMatch(r.out, /Nur PV|Mit Netz|Fahrplan|Effizienz|Wert Netzl|Potenzial/);
});

test('Kosten: ohne volle Tage der Hinweis, ohne Gerät ist die Karte versteckt, fremde Batteriegrösse bleibt unangetastet', () => {
  const none = draw('de', { paired: true, hasBattery: true, params: {}, days: [], total });
  assert.match(none.out, /Noch kein voller Tag/);
  const unpaired = draw('de', { paired: false });
  assert.equal(unpaired.els['card-shadow'].hidden, true, 'ohne Gerät ist die ganze Karte versteckt (der Hinweis steht oben)');
  assert.equal(unpaired.out, '');
  const kept = draw('de', { paired: true, hasBattery: false, params: { capacityKwh: 3, powerKw: 2, roundTrip: 0.9 }, days, total }, true);
  assert.equal(kept.els['bat-cap'], undefined, 'bereits gefüllte Felder werden nicht überschrieben');
});

test('Kosten: alle vier Sprachen haben die Texte, Platzhalter {n} {x} {y} und keine Reste der alten Schattenrechnung', () => {
  for (const lang of ['de', 'en', 'fr', 'it']) {
    for (const hasBattery of [false, true]) {
      const r = draw(lang, {
        paired: true, hasBattery, params: { capacityKwh: 10, powerKw: 5, roundTrip: 0.9 }, days, total,
      });
      assert.doesNotMatch(r.out, /undefined|\{n\}|\{x\}|\{y\}/, `${lang} ${hasBattery}`);
      assert.match(r.out, /CHF 2\.15|CHF 4\.23/, `${lang} ${hasBattery}: Summenzeile`);
      assert.ok(r.els['h2-shadow'].textContent.length > 10, `${lang} Titel`);
    }
    const T = r2(lang);
    for (const k of ['teaserHeading', 'teaserIntro', 'teaserWith', 'teaserAnd', 'teaserRecalc', 'teaserSumTxt', 'teaserNote', 'benHeading', 'benIntro', 'benSumTxt', 'benNote']) {
      assert.ok(typeof T[k] === 'string' && T[k].trim().length > 0, `${lang}.${k}`);
    }
    for (const k of ['batHeading', 'batHint', 'shadowHeading', 'shadowCols', 'shadowEffNote', 'shadowPlanNote']) assert.equal(k in T, false, `${lang}.${k} entfernt`);
    assert.ok(T.teaserSumTxt.includes('{n}') && T.teaserSumTxt.includes('{x}') && T.teaserSumTxt.includes('{y}'), `${lang} teaserSumTxt`);
    assert.ok(T.benSumTxt.includes('{n}') && T.benSumTxt.includes('{x}') && T.benSumTxt.includes('{y}'), `${lang} benSumTxt`);
  }
  function r2(lang) { return pageTable({ de: 'T_DE', en: 'T_EN', fr: 'T_FR', it: 'T_IT' }[lang]); }
});

test('Einrichten: die alte Karte «Batterie (für die Schattenrechnung)» ist weg, die Eingabe gehört zur Kosten-Karte', () => {
  assert.doesNotMatch(html, /id="card-battery"|id="bat-eff"|id="bat-min"|id="bat-max"|id="h2-battery"/);
  const form = html.indexOf('id="teaser-form"');
  const card = html.indexOf('id="card-shadow"');
  const root = html.indexOf('id="shadow-root"');
  assert.ok(card > 0 && card < form && form < root, 'Eingabe liegt in der Kosten-Karte');
  const handler = html.slice(html.indexOf("$('btn-bat-save').addEventListener"));
  const body = handler.slice(0, handler.indexOf('apiCall'));
  assert.match(body, /capacityKwh: Number\(\$\('bat-cap'\)\.value\), powerKw: Number\(\$\('bat-pow'\)\.value\), roundTrip: shadowRoundTrip/);
});

test('API: Grösse aus dem Teaser speichern behält Ladebereich und Wirkungsgrad', async () => {
  const api = require('../api');
  const store = { battery_params: { capacityKwh: 10, powerKw: 5, roundTrip: 0.92, minSocPct: 8, maxSocPct: 85 } };
  const homey = { settings: { get: (k) => (k in store ? store[k] : null), set: (k, v) => { store[k] = v; } } };
  const out = await api.putAppConfig({ homey, body: { battery: { capacityKwh: 12.5, powerKw: 6, roundTrip: 0.92 } } });
  assert.deepEqual(out.battery, { capacityKwh: 12.5, powerKw: 6, roundTrip: 0.92, minSocPct: 8, maxSocPct: 85 });
});
