'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const driverDir = path.join(__dirname, '..', 'drivers', 'innostrom');
const compose = JSON.parse(fs.readFileSync(path.join(driverDir, 'driver.compose.json'), 'utf8'));

// Eigene Seiten (ohne Vorlage) brauchen eine HTML-Datei im Ordner pair/ bzw. repair/.
for (const [kind, views] of [['pair', compose.pair], ['repair', compose.repair]]) {
  test(`Treiber: jede eigene ${kind}-Seite hat ihre HTML-Datei`, () => {
    for (const v of views.filter((x) => !x.template)) {
      assert.ok(fs.existsSync(path.join(driverDir, kind, `${v.id}.html`)), `${kind}/${v.id}.html fehlt`);
    }
  });
}

test('Treiber: Anmelde-Weg im Pairing und in der Reparatur vorhanden (choose → login_oauth2 → link)', () => {
  const ids = (views) => views.map((v) => v.id);
  assert.deepEqual(ids(compose.pair).slice(0, 3), ['choose', 'login_oauth2', 'link']);
  assert.deepEqual(ids(compose.repair), ['start', 'login_oauth2', 'link', 'login_credentials']);
});

test('Treiber: die Verbindungsseite in repair/ ist eine Kopie der Seite in pair/ (Homey verlangt je Ordner eine Datei)', () => {
  const a = fs.readFileSync(path.join(driverDir, 'pair', 'link.html'), 'utf8');
  const b = fs.readFileSync(path.join(driverDir, 'repair', 'link.html'), 'utf8');
  assert.equal(b, a);
});

test('Pair-Seiten: nur Homey-API-Aufrufe, die es in Pair-Seiten gibt (kein openURL)', () => {
  for (const f of ['pair/choose.html', 'pair/link.html', 'repair/start.html']) {
    const html = fs.readFileSync(path.join(driverDir, f), 'utf8');
    assert.ok(!html.includes('Homey.openURL'), `${f}: Homey.openURL gibt es in Pair-Seiten nicht`);
  }
});

test('Pair-Seiten: kein eigenes «$» und kein Homey.__ (beides bricht Homey.showView und lässt die Seite leer)', () => {
  for (const f of ['pair/choose.html', 'pair/link.html', 'repair/link.html', 'repair/start.html']) {
    const html = fs.readFileSync(path.join(driverDir, f), 'utf8');
    // Zeilenkommentare weglassen und Leerraum entfernen: «function $(» bzw. «var $ =» sind dann leicht zu finden.
    const code = html.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n').split(/\s+/).join('');
    for (const bad of ['function$(', 'var$=', 'let$=', 'const$=', 'window.$=']) {
      assert.ok(!code.includes(bad), `${f}: Homey nutzt dort jQuery, ein eigenes $ darf nicht definiert werden (${bad})`);
    }
    assert.ok(!code.includes('Homey.__('), `${f}: Texte kommen vom Treiber (Homey.emit('texts')), nicht per Homey.__`);
  }
});
