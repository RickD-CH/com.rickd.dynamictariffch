'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  translate, localize, localized, TEXTS,
} = require('../lib/ems/reasons');

test('Begründungen: feste und zusammengesetzte Texte in den drei Sprachen, Deutsch bleibt', () => {
  assert.equal(translate('teure Zeit: entladen', 'de'), 'teure Zeit: entladen');
  assert.equal(translate('teure Zeit: entladen', 'en'), 'expensive time: discharging');
  assert.equal(translate('Prognose-Sperre · Batterie wird geschont · Bat 63% ↑1900W', 'en'), 'forecast gate · battery is being spared · Bat 63% ↑1900W');
  assert.equal(translate('Feuchte-Notlauf gestartet (Feuchte 80% >= kritisch 75%: sofort)', 'en'), 'humidity run started (humidity 80% >= critical 75%: immediately)');
  assert.equal(translate('eBike: Sicherheit: 240 min am Stück geladen, Ladestand unbekannt', 'en'), 'eBike: safety: charged 240 min in a row, level unknown');
  assert.equal(translate('Auto-Ziel 80 % bis 13.12. 07:00 (12 kWh), Rest wenn neue Preise da sind', 'en'), 'car target 80 % by 13.12. 07:00 (12 kWh), the rest once new prices are in');
  assert.equal(translate('Überschuss 900 W < 1400 W', 'fr'), 'excédent 900 W < 1400 W');
  assert.equal(translate('Netzzähler nicht lesbar (Karenz 120 s)', 'it'), 'contatore di rete non leggibile (periodo di tolleranza 120 s)');
  assert.equal(translate('irgendetwas Neues', 'en'), 'irgendetwas Neues');
});

test('Begründungen: jede Zeile hat vier Texte mit gleich vielen Platzhaltern', () => {
  for (const row of TEXTS) {
    assert.equal(row.length, 4, row[0]);
    const n = (row[0].match(/#/g) || []).length;
    for (const t of row.slice(1)) assert.equal((t.match(/#|\{\d+\}/g) || []).length, n, `${row[0]} → ${t}`);
  }
});

test('Begründungen: die festen Texte der Planung sind übersetzt', () => {
  const dir = path.join(__dirname, '../lib/ems/planner');
  const missing = [];
  for (const file of fs.readdirSync(dir)) {
    const src = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const m of src.matchAll(/\b(?:reason|why|note|warning|error)\s*[:=]\s*'((?:\\.|[^'\\])+)'/g)) {
      const de = m[1];
      // nur Sätze, keine Schlüssel wie 'deadline_passed'
      if (!/\s/.test(de)) continue;
      if (translate(de, 'en') === de) missing.push(`${file}: ${de}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('Ausliefern: nur Begründungen werden übersetzt, Konfiguration und Namen bleiben', async () => {
  const data = { name: 'teure Zeit: entladen', reason: 'teure Zeit: entladen', config: { reason: 'keine Preise' }, list: [{ why: 'keine Preise', errors: ['Netzzähler nicht lesbar'] }] };
  const out = localize(data, 'en');
  assert.deepEqual(out, {
    name: 'teure Zeit: entladen', reason: 'expensive time: discharging', config: { reason: 'keine Preise' }, list: [{ why: 'no prices', errors: ['grid meter not readable'] }],
  });
  assert.equal(data.reason, 'teure Zeit: entladen', 'Original unverändert');

  const homey = { i18n: { getLanguage: () => 'en' } };
  assert.deepEqual(await localized(homey, async () => ({ reason: 'keine Preise' })), { reason: 'no prices' });
  await assert.rejects(localized(homey, async () => { throw new Error('Menge fehlt'); }), /amount is missing/);
  await assert.rejects(localized(homey, async () => { throw new TypeError('x is undefined'); }), TypeError);
});
