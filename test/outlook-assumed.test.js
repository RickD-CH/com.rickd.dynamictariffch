'use strict';

// Der Hausanschluss-Ausblick sagt, ob der Hausverbrauch gelernt oder nur angenommen ist (Standard `bridgeLoadKw`).

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildOutlook } = require('../lib/ems/planner/gridOutlook');
const { outlookView } = require('../lib/WidgetData');

const NOW = Date.UTC(2026, 11, 18, 10, 0);
const base = () => buildOutlook({ nowMs: NOW, limitA: 36, baseKwAt: () => 1, pvKwAt: () => 0, loads: [] });

test('outlookView reicht baseLearned durch; fehlt das Feld (ältere Daten), gilt «gelernt», damit es keinen falschen Hinweis gibt', () => {
  assert.equal(outlookView({ ...base(), baseLearned: false }, 'Europe/Zurich').baseLearned, false);
  assert.equal(outlookView({ ...base(), baseLearned: true }, 'Europe/Zurich').baseLearned, true);
  assert.equal(outlookView(base(), 'Europe/Zurich').baseLearned, true);
});
