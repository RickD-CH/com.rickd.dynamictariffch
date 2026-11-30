'use strict';

const test = require('node:test');
const assert = require('node:assert');
const api = require('../api');
const compose = require('../.homeycompose/app.json');
const built = require('../app.json');

// Jeder Endpunkt in api.js braucht einen Eintrag im Manifest, sonst meldet Homey beim Start einen Fehler
// (der dann in jedem Diagnose-Bericht steht). Umgekehrt führt ein Eintrag ohne Funktion ins Leere.
for (const [label, manifest] of [['.homeycompose/app.json', compose], ['app.json', built]]) {
  test(`api.js und ${label} haben dieselben Endpunkte`, () => {
    const handlers = Object.keys(api).filter((k) => typeof api[k] === 'function').sort();
    const declared = Object.keys(manifest.api || {}).sort();
    assert.deepStrictEqual(handlers.filter((k) => !declared.includes(k)), [], 'Funktion ohne Manifest-Eintrag');
    assert.deepStrictEqual(declared.filter((k) => !handlers.includes(k)), [], 'Manifest-Eintrag ohne Funktion');
  });
}
