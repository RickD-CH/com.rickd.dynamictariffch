'use strict';

// Der Tab «Einrichten» heisst in fr «Configurer» und in it «Configura» (nicht mehr das englische «Setup»), und alle Wegweiser
// in den Texten («… › EMS › Wallbox», Hinweise, Benachrichtigungen) nennen genau diesen Namen.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const html = read('settings/index.html');
const emsJs = read('settings/ems.js');

const table = (L) => JSON.parse(html.match(new RegExp(`var T_${L} = (\\{.*\\});`))[1]);
const NAME = { fr: 'Configurer', it: 'Configura' };

function langBlocks() {
  const iFr = emsJs.indexOf('\n    fr: {');
  const iIt = emsJs.indexOf('\n    it: {');
  assert.ok(iFr > 0 && iIt > iFr, 'fr- und it-Block gefunden');
  return { fr: emsJs.slice(iFr, iIt), it: emsJs.slice(iIt, emsJs.indexOf('\n  };\n', iIt)) };
}

test('Tab-Name in fr und it, de und en unverändert', () => {
  assert.equal(table('FR').tabs.settings, NAME.fr);
  assert.equal(table('IT').tabs.settings, NAME.it);
  assert.match(html, /tabs: \{ overview: 'Heute', costs: 'Kosten', settings: 'Einrichten'/);
  assert.match(html, /tabs: \{ overview: 'Today', costs: 'Costs', settings: 'Set up'/);
});

test('kein englisches «Setup» mehr in den fr/it-Texten (Seite, EMS, Locale-Dateien)', () => {
  for (const L of ['FR', 'IT']) {
    const bad = [];
    (function walk(x, p) {
      if (typeof x === 'string') { if (/\bSetup\b/.test(x)) bad.push(p); } else if (x && typeof x === 'object') for (const k of Object.keys(x)) walk(x[k], `${p}.${k}`);
    }(table(L), L));
    assert.deepEqual(bad, [], `${L} Seite`);
  }
  const blocks = langBlocks();
  assert.doesNotMatch(blocks.fr, /\bSetup\b/, 'ems.js fr');
  assert.doesNotMatch(blocks.it, /\bSetup\b/, 'ems.js it');
  assert.doesNotMatch(read('locales/fr.json'), /\bSetup\b/, 'locales/fr.json');
  assert.doesNotMatch(read('locales/it.json'), /\bSetup\b/, 'locales/it.json');
});

test('Wegweiser «<Tab> › …» und «<Tab> → …» nennen in fr/it genau den Tab-Namen', () => {
  const blocks = langBlocks();
  for (const L of ['fr', 'it']) {
    const texts = [blocks[L], read(`locales/${L}.json`)].join('\n');
    const refs = [...texts.matchAll(/([A-Za-zé]+) [›→] (EMS|Voiture|Auto|Protection)/g)].map((m) => m[1]);
    assert.ok(refs.length >= 10, `${L}: Wegweiser gefunden (${refs.length})`);
    for (const r of refs) assert.equal(r, NAME[L], `${L}: «${r}»`);
  }
});
