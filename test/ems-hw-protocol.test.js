'use strict';

// Protokoll: SG-Ready und Warmwasser-Programm schreiben ihre Wechsel (Befund 3.12.2026: der SG-Ready-Lauf stand nirgends).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { normalizeConfig } = require('../lib/ems/Config');

function fake() {
  return {
    hwEvents: [],
    _hwLogged: { sg: undefined, dhw: undefined },
    sgReadyState: { boostStartedAt: null },
    dhwState: { boostStartedAt: null },
    saved: [],
    logs: [],
    _save(k, v) {
      this.saved.push([k, v.length]);
    },
    log(m) {
      this.logs.push(m);
    },
  };
}
const track = (f, ...a) => EmsRunner.prototype._trackHw.apply(f, a);
const T0 = Date.UTC(2026, 11, 2, 11, 51);

test('Protokoll Warmwasser: der erste Zustand ist die Ausgangslage, Start und Ende sind Einträge, das Ende mit Laufzeit', () => {
  const f = fake();
  track(f, 'sg', 'off', 'wartet', true, 40, 58, T0 - 60000);
  track(f, 'sg', 'off', 'wartet', true, 40, 58, T0 - 30000);
  assert.equal(f.hwEvents.length, 0, 'kein Wechsel');
  f.sgReadyState.boostStartedAt = T0;
  track(f, 'sg', 'boost', 'Start: PV-Überschuss/Akku voll', true, 41.26, 58, T0);
  track(f, 'sg', 'boost', 'hält (Bedingungen weiterhin erfüllt)', true, 45, 58, T0 + 600000);
  assert.equal(f.hwEvents.length, 1, 'gleicher Zustand: kein neuer Eintrag');
  assert.deepEqual({ ...f.hwEvents[0] }, {
    ts: T0, src: 'sg', state: 'boost', reason: 'Start: PV-Überschuss/Akku voll', live: true, temp: 41.3, target: 58, minutes: null,
  });
  track(f, 'sg', 'off', 'Zieltemperatur erreicht (58.3 °C)', true, 58.3, 58, T0 + 100 * 60000);
  assert.equal(f.hwEvents.length, 2);
  assert.equal(f.hwEvents[1].state, 'off');
  assert.equal(f.hwEvents[1].minutes, 100);
  assert.match(f.logs[1], /SG-Ready: off - Zieltemperatur erreicht \(58\.3 °C\) \(100 min\)/);
});

test('Protokoll Warmwasser: SG-Ready und Warmwasser-Programm laufen getrennt, simulierte Einträge sind markiert, höchstens 60 bleiben', () => {
  const f = fake();
  track(f, 'dhw', 'off', 'wartet', false, 50, 51, T0);
  track(f, 'dhw', 'dhw', 'Start: günstiger Strompreis (Warmwasser-Programm)', false, 44, 51, T0 + 60000);
  assert.equal(f.hwEvents[0].src, 'dhw');
  assert.equal(f.hwEvents[0].live, false);
  assert.equal(f._hwLogged.sg, undefined, 'SG-Ready bleibt unberührt');
  assert.match(f.logs[0], /Warmwasser-Programm: dhw \(simuliert\)/);
  for (let k = 0; k < 80; k++) track(f, 'sg', k % 2 ? 'off' : 'boost', 'x', true, 40, 58, T0 + (k + 2) * 60000);
  assert.equal(f.hwEvents.length, 60);
});

test('Protokoll Warmwasser: Filter «Warmwasser» zeigt SG-Ready und Warmwasser-Programm mit Temperatur und Laufzeit', async () => {
  const emsJs = fs.readFileSync(path.join(__dirname, '../settings/ems.js'), 'utf8');
  const els = new Map();
  const handlers = {};
  const el = (id) => {
    if (!els.has(id)) {
      els.set(id, {
        id,
        innerHTML: '',
        textContent: '',
        value: '',
        checked: false,
        hidden: false,
        classList: { contains: () => true, toggle() {} },
        addEventListener: (t, fn) => {
          handlers[`${id}:${t}`] = fn;
        },
      });
    } return els.get(id);
  };
  const ctx = {
    document: { getElementById: el }, window: {}, setInterval: () => 0, console, Object, Promise, Date, Number, isFinite, String, JSON, Math,
  };
  vm.createContext(ctx);
  vm.runInContext(emsJs, ctx);
  const config = normalizeConfig({
    enabled: true, silent: false, devices: { meter: { id: 'em' } }, sgready: { enabled: true },
  });
  const now = Date.now();
  const res = {
    'GET /ems/shadow': {
      enabled: true, deviceExists: true, shadow: true, config, pv: {}, current: null, charger: { current: null },
    },
    'GET /ems/consumers': {
      current: [],
      events: [],
      batteryEvents: [{
        ts: now - 3600000, mode: 'hold', live: true, reason: 'Ladung aufsparen', cards: ['x'],
      }],
      hwEvents: [
        {
          ts: now - 1800000, src: 'sg', state: 'off', reason: 'Zieltemperatur erreicht (58.3 °C)', live: true, temp: 58.3, target: 58, minutes: 100,
        },
        {
          ts: now - 2 * 3600000, src: 'sg', state: 'boost', reason: 'Start: PV-Überschuss/Akku voll', live: true, temp: 41.3, target: 58, minutes: null,
        },
      ],
    },
    'GET /ems/devices': { devices: [] },
    'GET /ems/flows': { flows: [] },
    'GET /meters': null,
  };
  await ctx.window.EmsUi.init((m, p) => Promise.resolve(res[`${m} ${p}`]), 'de');
  const main = () => els.get('ems-view-main').innerHTML;
  assert.match(main(), /data-ems-logf="hw">Warmwasser</, 'Filter Warmwasser vorhanden');
  assert.match(main(), /SG-Ready ein <span class="ems-muted">Start: PV-Überschuss\/Akku voll · Warmwasser 41\.3 °C, Ziel 58 °C/);
  assert.match(main(), /SG-Ready aus <span class="ems-muted">Zieltemperatur erreicht \(58\.3 °C\) · 100 Min\./);
  handlers['ems-view-main:click']({ target: { getAttribute: (n) => (n === 'data-ems-logf' ? 'hw' : null), parentNode: null } });
  await new Promise((r) => setTimeout(r, 15));
  const log = main().slice(main().indexOf('id="ems-log"'));
  assert.match(log, /SG-Ready ein/);
  assert.doesNotMatch(log, /Ladung aufsparen/, 'Batterie-Einträge sind im Filter Warmwasser ausgeblendet');
});
