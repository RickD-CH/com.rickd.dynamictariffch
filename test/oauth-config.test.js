'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadOAuthConfig, LOGIN_REDIRECT_URI, LINK_REDIRECT_URI } = require('../lib/OAuthConfig');

const root = path.join(__dirname, '..');

test('Konfiguration: vollständige Werte werden übernommen, Umgebung ist standardmässig Produktion', () => {
  const c = loadOAuthConfig({ CLIENT_ID: ' abc ', CLIENT_SECRET: ' xyz ' });
  assert.deepEqual(c, {
    clientId: 'abc', clientSecret: 'xyz', environment: 'production', redirectUri: LOGIN_REDIRECT_URI, linkRedirectUri: LINK_REDIRECT_URI,
  });
  assert.equal(loadOAuthConfig({ CLIENT_ID: 'a', CLIENT_SECRET: 'b', ENVIRONMENT: 'preview' }).environment, 'preview');
  assert.equal(loadOAuthConfig({ CLIENT_ID: 'a', CLIENT_SECRET: 'b', ENVIRONMENT: 'irgendwas' }).environment, 'production');
});

test('Konfiguration: fehlende oder leere Werte heissen «nicht verfügbar»', () => {
  assert.equal(loadOAuthConfig({}), null);
  assert.equal(loadOAuthConfig({ CLIENT_ID: 'a' }), null);
  assert.equal(loadOAuthConfig({ CLIENT_ID: '', CLIENT_SECRET: 'b' }), null);
  assert.equal(loadOAuthConfig({ CLIENT_ID: 'a', CLIENT_SECRET: '  ' }), null);
  assert.equal(loadOAuthConfig({ CLIENT_ID: 1, CLIENT_SECRET: 2 }), null);
  assert.equal(loadOAuthConfig(null), null);
  assert.equal(loadOAuthConfig(undefined), null);
});

test('Rücksprung-Adressen sind https', () => {
  assert.ok(LOGIN_REDIRECT_URI.startsWith('https://'));
  assert.ok(LINK_REDIRECT_URI.startsWith('https://'));
});

test('env.json ist gitignoriert und steht nicht im Repository', () => {
  const lines = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split('\n').map((l) => l.trim());
  assert.ok(lines.includes('env.json'), 'env.json muss in .gitignore stehen');
});

test('Die App liest die Zugangsdaten über Homey.env (die CLI packt env.json nie ins Paket)', () => {
  for (const f of ['drivers/innostrom/driver.js', 'drivers/innostrom/device.js']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    assert.ok(src.includes('loadOAuthConfig(Homey.env)'), `${f} muss loadOAuthConfig(Homey.env) aufrufen`);
  }
  const lib = fs.readFileSync(path.join(root, 'lib/OAuthConfig.js'), 'utf8');
  assert.ok(!lib.includes("env.json')"), 'env.json darf nicht per require geladen werden');
});
