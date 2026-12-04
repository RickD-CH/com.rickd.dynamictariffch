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

const note = (f, ...a) => EmsRunner.prototype._noteDelay.apply(f, a);

test('Protokoll Warmwasser verzögern: Start, Freigabe, Soll wieder normal und Fehler sind Einträge (src delay), gleiche Meldung nacheinander nur einmal', () => {
  const f = fake();
  note(f, 'start', 'Sonne reicht heute', true, 46.2, T0);
  note(f, 'end', 'Zeit erreicht', true, null, T0 + 3600000);
  note(f, 'back', 'Soll ist wieder 48 °C', true, null, T0 + 3700000);
  note(f, 'error', 'Freigabe: keine Verbindung', true, null, T0 + 3800000);
  note(f, 'error', 'Freigabe: keine Verbindung', true, null, T0 + 3830000);
  note(f, 'error', 'Freigabe: keine Verbindung', true, null, T0 + 3860000);
  assert.deepEqual(f.hwEvents.map((e) => `${e.src}:${e.state}`), ['delay:start', 'delay:end', 'delay:back', 'delay:error']);
  assert.equal(f.hwEvents[0].temp, 46.2);
  assert.equal(f.hwEvents[0].live, true);
  // dieselbe Meldung nach einer anderen ist wieder ein Eintrag
  note(f, 'start', 'Sonne reicht heute', true, 47, T0 + 5 * 3600000);
  assert.equal(f.hwEvents.length, 5);
  // das Programm-Protokoll bleibt davon unberührt
  assert.equal(f._hwLogged.dhw, undefined);
  for (let k = 0; k < 80; k++) note(f, k % 2 ? 'end' : 'start', `x${k}`, true, null, T0 + (k + 10) * 60000);
  assert.equal(f.hwEvents.length, 60);
});

test('Protokoll Warmwasser verzögern: Verzögern, Freigabe und Soll-Rückkehr stehen in der Oberfläche (de und fr)', async () => {
  const emsJs = fs.readFileSync(path.join(__dirname, '../settings/ems.js'), 'utf8');
  const render = async (lang) => {
    const els = new Map();
    const el = (id) => {
      if (!els.has(id)) {
        els.set(id, {
          id, innerHTML: '', textContent: '', value: '', checked: false, hidden: false, classList: { contains: () => true, toggle() {} }, addEventListener() {},
        });
      } return els.get(id);
    };
    const ctx = {
      document: { getElementById: el }, window: {}, setInterval: () => 0, console, Object, Promise, Date, Number, isFinite, String, JSON, Math,
    };
    vm.createContext(ctx);
    vm.runInContext(emsJs, ctx);
    const now = Date.now();
    const res = {
      'GET /ems/shadow': {
        enabled: true, deviceExists: true, shadow: true, config: normalizeConfig({ enabled: true, silent: false, devices: { meter: { id: 'em' } } }), pv: {}, current: null, charger: { current: null },
      },
      'GET /ems/consumers': {
        current: [],
        events: [],
        batteryEvents: [],
        hwEvents: [
          {
            ts: now - 3600000, src: 'delay', state: 'end', reason: 'Zeit erreicht', live: true, temp: null, target: null, minutes: null,
          },
          {
            ts: now - 2 * 3600000, src: 'delay', state: 'start', reason: 'Sonne reicht heute', live: true, temp: 46.2, target: null, minutes: null,
          },
          {
            ts: now - 1800000, src: 'delay', state: 'back', reason: 'Soll ist wieder 48 °C', live: true, temp: null, target: null, minutes: null,
          },
        ],
      },
      'GET /ems/devices': { devices: [] },
      'GET /ems/flows': { flows: [] },
      'GET /meters': null,
    };
    await ctx.window.EmsUi.init((m, p) => Promise.resolve(res[`${m} ${p}`]), lang);
    return els.get('ems-view-main').innerHTML;
  };
  const de = await render('de');
  assert.match(de, /Warmwasser verzögert <span class="ems-muted">Sonne reicht heute · Warmwasser 46\.2 °C/);
  assert.match(de, /Warmwasser freigegeben <span class="ems-muted">Zeit erreicht/);
  assert.match(de, /Warmwasser-Soll wieder normal <span class="ems-muted">Soll ist wieder 48 °C/);
  const fr = await render('fr');
  assert.match(fr, /Eau chaude retardée/);
  assert.match(fr, /Eau chaude libérée/);
});
