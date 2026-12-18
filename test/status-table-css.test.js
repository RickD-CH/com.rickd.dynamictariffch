'use strict';

// Die Status-Tabelle auf «Heute» darf nicht breiter als der Bildschirm werden. Eine globale Regel `th, td { white-space: nowrap }`
// (für die Preistabellen) liess den langen Satz «Noch keine Zählermeldungen …» nicht umbrechen: Tabelle 635 px in einem 340-px-Kasten.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '../settings/index.html'), 'utf8');

test('Status-Tabelle: Zellen dürfen umbrechen (nur die Beschriftungsspalte bleibt in einer Zeile)', () => {
  const cell = (html.match(/table\.stat td \{([^}]*)\}/) || [])[1] || '';
  assert.match(cell, /white-space:\s*normal/, 'überschreibt das nowrap der globalen Zellenregel');
  assert.match(cell, /text-align:\s*left/, 'überschreibt das rechtsbündige der globalen Zellenregel');
  assert.match(cell, /overflow-wrap:\s*anywhere/, 'lange Namen oder Nummern sprengen die Breite nicht');
  const first = (html.match(/table\.stat td:first-child \{([^}]*)\}/) || [])[1] || '';
  assert.match(first, /white-space:\s*nowrap/, 'die Beschriftung bleibt kurz und in einer Zeile');
});
