'use strict';

// Widget «Protokoll»: Datenfunktion (lib/WidgetData.protocolWidget), Darstellung mit Filtern (Seite wirklich ausgeführt) und Texte in allen Sprachen.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { protocolWidget } = require('../lib/WidgetData');

const root = path.join(__dirname, '..');
const TZ = 'Europe/Zurich';
const NOW = Date.UTC(2026, 11, 7, 16, 50); // 07.12.2026 17:50 Zürich
const at = (d, h, m) => Date.UTC(2026, 11, d, h - 1, m); // lokale Zeit im Dezember = UTC+1

const CFG = {
  silent: false,
  consumers: [
    { id: 'a', name: 'Geschirrspüler', mode: 'program' },
    { id: 'b', name: 'eBike', mode: 'surplus', icon: 'bike' },
  ],
  battery: { deviceId: 'bat', control: { enabled: true } },
  charger: { id: 'wb', live: true },
  car: { deviceId: '' },
  fuse: { enabled: true },
  sgready: { enabled: true },
  dhw: { enabled: false },
};

function data(over = {}) {
  return protocolWidget({
    cfg: CFG,
    tz: TZ,
    nowMs: NOW,
    consumerEvents: [
      {
        ts: at(5, 1, 50), id: 'a', name: 'Geschirrspüler', cmd: 'program', live: true, reason: 'Start: günstigster Block',
      },
      {
        ts: at(7, 9, 5), id: 'b', name: 'eBike', cmd: 'on', live: true, reason: 'Überschuss 486 W',
      },
      {
        ts: at(6, 9, 30), id: 'zz', name: 'Unbekannt', cmd: 'off', live: false, reason: 'x',
      },
    ],
    batteryEvents: [
      { ts: at(7, 9, 0), mode: 'normal', live: true, reason: 'teure Zeit' },
      { ts: at(7, 9, 10), mode: 'hold', live: true, reason: 'aufsparen' },
      { ts: at(7, 9, 20), mode: 'hold', live: true, reason: 'aufsparen (Wiederholung)' },
      {
        ts: at(7, 9, 30), mode: 'hold', live: true, reason: 'Fehler beim Senden', error: 'x',
      },
      { ts: at(7, 13, 30), mode: 'charge', live: true, reason: 'günstig laden' },
    ],
    hwEvents: [
      {
        ts: at(7, 6, 4), src: 'delay', state: 'start', live: true, reason: 'Wenig Sonne', temp: 41.2, target: 48,
      },
      {
        ts: at(7, 8, 0), src: 'sg', state: 'off', live: true, reason: 'fertig', minutes: 25, temp: 50,
      },
    ],
    fuseEvents: [
      {
        ts: at(7, 12, 0), action: 'shed', name: 'Boiler', live: true, phase: 2, maxA: 38.5,
      },
      {
        ts: at(7, 12, 5), action: 'throttle', capAmps: 10, live: true, phase: 2, maxA: 37,
      },
    ],
    chargerEvents: [
      { ts: at(6, 23, 0), mine: 'idle', reason: 'älterer Eintrag ohne Angabe' },
      { ts: at(7, 2, 0), mine: 'holding', connected: false, reason: 'ohne Auto' },
      { ts: at(7, 3, 35), mine: 'idle', connected: true, reason: 'kein Überschuss' },
      { ts: at(7, 3, 40), mine: 'holding', connected: true, reason: 'wartet' },
      { ts: at(7, 15, 48), mine: 'battery_priority', connected: true, reason: '69% < 70%' },
      { ts: at(7, 11, 0), mine: 'solar_ev', connected: true, reason: 'Überschuss' },
    ],
    ...over,
  });
}

test('Protokoll-Widget: ohne Einstellungen keine Daten', () => {
  assert.deepEqual(protocolWidget({ cfg: null }), { ems: false });
});

test('Protokoll-Widget: alle Bereiche in einer Liste, neueste zuerst, mit Tag (heute, gestern, Datum)', () => {
  const d = data();
  assert.equal(d.ems, true);
  const ts = d.rows.map((r) => r.ts);
  assert.deepEqual(ts, [...ts].sort((a, b) => b - a));
  assert.deepEqual(d.kinds, ['car', 'bat', 'cons', 'hw', 'fuse']);
  const eb = d.rows.find((r) => r.dev === 'eBike');
  assert.equal(eb.day, 0);
  assert.equal(eb.time, '09:05');
  assert.equal(eb.icon, 'bike');
  assert.equal(eb.code, 'cons.on');
  assert.equal(d.rows.find((r) => r.dev === 'Unbekannt').day, 1);
  const dw = d.rows.find((r) => r.dev === 'Geschirrspüler');
  assert.equal(dw.day, '05.12.');
  assert.equal(dw.icon, 'dishwasher');
  assert.equal(dw.code, 'cons.program');
  assert.deepEqual(d.devices.sort(), ['Geschirrspüler', 'Unbekannt', 'eBike']);
  assert.equal(d.rows.find((r) => r.dev === 'Unbekannt').icon, 'plug', 'unbekanntes Gerät: Standardsymbol');
});

test('Protokoll-Widget: Batterie zeigt nur Wechsel (Wiederholung weg), Fehler bleibt immer', () => {
  const bat = data().rows.filter((r) => r.kind === 'bat').sort((a, b) => a.ts - b.ts);
  assert.deepEqual(bat.map((r) => r.code), ['bat.normal', 'bat.hold', 'bat.hold', 'bat.charge']);
  assert.equal(bat[2].error, true);
  assert.equal(bat[1].error, false);
});

test('Protokoll-Widget: Warmwasser und Hausanschluss mit Werten, Wallbox nur bei Wechsel des Modus', () => {
  const d = data();
  const delay = d.rows.find((r) => r.code === 'hw.delay_start');
  assert.equal(delay.temp, 41.2);
  assert.equal(delay.target, 48);
  assert.equal(delay.minutes, null);
  const sg = d.rows.find((r) => r.code === 'hw.sg_off');
  assert.equal(sg.minutes, 25);
  assert.equal(sg.temp, null, 'bei «aus» keine Temperaturen');
  const shed = d.rows.find((r) => r.code === 'fuse.shed');
  assert.equal(shed.dev, 'Boiler');
  assert.equal(shed.maxA, 38.5);
  assert.equal(shed.phase, 2);
  const thr = d.rows.find((r) => r.code === 'fuse.throttle');
  assert.equal(thr.amps, 10);
  const car = d.rows.filter((r) => r.kind === 'car').sort((a, b) => a.ts - b.ts);
  assert.deepEqual(car.map((r) => r.code), ['car.idle', 'car.holding', 'car.solar_ev', 'car.battery_priority']);
  assert.deepEqual(car.map((r) => r.cmd), [false, false, true, true], 'Schaltung = Laden beginnt oder endet');
  assert.equal(car[0].icon, 'charger', 'ohne E-Auto in Homey: Wallbox-Symbol');
});

test('Protokoll-Widget: Wartezustände der Wallbox ohne angestecktes Auto fehlen, Fehler und Laden bleiben', () => {
  const d = data({
    chargerEvents: [
      { ts: at(7, 8, 0), mine: 'idle', connected: false, reason: 'a' },
      { ts: at(7, 8, 10), mine: 'battery_priority', connected: false, reason: '69% < 70%' },
      { ts: at(7, 8, 20), mine: 'error', connected: false, reason: 'antwortet nicht' },
      { ts: at(7, 8, 30), mine: 'solar_ev', connected: true, reason: 'Sonne' },
      { ts: at(7, 8, 40), mine: 'holding', connected: false, reason: 'Auto abgesteckt' },
      { ts: at(7, 8, 50), mine: 'holding', connected: null, reason: 'unbekannt' },
    ],
  });
  const car = d.rows.filter((r) => r.kind === 'car').sort((a, b) => a.ts - b.ts);
  assert.deepEqual(car.map((r) => r.code), ['car.error', 'car.solar_ev']);
  assert.deepEqual(car.map((r) => r.cmd), [false, true]);
});

test('Protokoll-Widget: simuliert, wenn nicht live und nicht im Silent-Modus; im Silent-Modus gilt ein Hinweis für alle', () => {
  const d = data();
  assert.equal(d.silent, false);
  assert.equal(d.rows.find((r) => r.dev === 'Unbekannt').sim, true);
  assert.equal(d.rows.find((r) => r.dev === 'eBike').sim, false);
  const s = data({ cfg: { ...CFG, silent: true } });
  assert.equal(s.silent, true);
  assert.ok(s.rows.every((r) => r.sim === false), 'im Silent-Modus kein Einzel-Tag');
});

test('Protokoll-Widget: höchstens 40 Einträge je Bereich, nur eingerichtete Bereiche als Filter', () => {
  const many = Array.from({ length: 70 }, (_, i) => ({
    ts: at(7, 0, 0) + i * 60000, id: 'b', name: 'eBike', cmd: i % 2 ? 'off' : 'on', live: true, reason: 'x',
  }));
  const d = protocolWidget({
    cfg: { silent: false, consumers: [{ id: 'b', name: 'eBike' }] }, tz: TZ, nowMs: NOW, consumerEvents: many,
  });
  assert.equal(d.rows.length, 40);
  assert.equal(d.rows[0].ts, many[69].ts, 'die neuesten bleiben');
  assert.deepEqual(d.kinds, ['cons']);
  const none = protocolWidget({ cfg: { silent: false, consumers: [] }, tz: TZ, nowMs: NOW });
  assert.deepEqual(none.kinds, []);
  assert.deepEqual(none.rows, []);
});

// ---------------------------------------------------------------- Darstellung

function lookup(tree, key) {
  return key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), tree);
}

async function open(payload, lang = 'de', filter = 'all') {
  const tree = JSON.parse(fs.readFileSync(path.join(root, `locales/${lang}.json`), 'utf8'));
  const html = fs.readFileSync(path.join(root, 'widgets/protocol/public/index.html'), 'utf8');
  const code = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.includes('function onHomeyReady')).join(';');
  const rootEl = { id: 'root', innerHTML: '', handlers: {} };
  rootEl.addEventListener = (n, f) => { rootEl.handlers[n] = f; };
  const document = { getElementById: () => rootEl, body: { scrollHeight: 100 } };
  const Homey = {
    __: (k) => { const v = lookup(tree, k); return typeof v === 'string' ? v : `«${k}»`; },
    api: async (m, p) => { assert.equal(p, '/protocol'); return JSON.parse(JSON.stringify(payload)); },
    getSettings: () => ({ filter }),
    ready() {},
    setHeight() {},
  };
  const ctx = vm.createContext({
    document, window: {}, console, setInterval: () => 0, Math, JSON, Date, Number, String, Object, Array, isFinite,
  });
  vm.runInContext(`${code}\nthis.__ready = onHomeyReady;`, ctx);
  ctx.__ready(Homey);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const click = async (attr, val) => {
    let node = { getAttribute: (n) => (n === attr ? val : null), parentNode: null };
    rootEl.handlers.click({ target: node });
    node = null;
    await new Promise((r) => setImmediate(r));
    return rootEl.innerHTML;
  };
  return { html: () => rootEl.innerHTML, click };
}

const countRows = (h) => (h.match(/<td class="t">/g) || []).length;

test('Protokoll-Widget: zeigt alle Bereiche, Tage und Texte in Deutsch', async () => {
  const w = await open(data());
  assert.equal(countRows(w.html()), 12, 'zuerst 12 Einträge');
  const h = await w.click('data-more', '1');
  assert.equal(countRows(h), 15);
  assert.match(h, /Heute/);
  assert.match(h, /Gestern/);
  assert.match(h, /05\.12\./);
  assert.match(h, /eBike ein/);
  assert.match(h, /Geschirrspüler gestartet/);
  assert.match(h, /Warmwasser verzögert/);
  assert.match(h, /Warmwasser 41\.2 °C, Ziel 48 °C/);
  assert.match(h, /Boiler ausgeschaltet/);
  assert.match(h, /Wallbox gedrosselt auf 10 A/);
  assert.match(h, /Phase 2: 38\.5 A/);
  assert.match(h, /Lädt mit Solarstrom/);
  assert.match(h, /Unbekannt aus \(simuliert\)/);
  assert.match(h, /Fehler/);
  assert.ok(!h.includes('«'), `alle Texte übersetzt: ${h.match(/«[^»]*»/g)}`);
  assert.ok(!h.includes('class="chip test"'), 'nicht im Testmodus');
});

test('Protokoll-Widget: Filter, «nur Schaltungen» und Gerätewahl', async () => {
  const w = await open(data());
  const all = countRows(await w.click('data-more', '1'));
  assert.equal(all, 15);
  const bat = await w.click('data-f', 'bat');
  assert.equal(countRows(bat), 4);
  assert.ok(!bat.includes('eBike'));
  const cons = await w.click('data-f', 'cons');
  assert.equal(countRows(cons), 3);
  assert.match(cons, /data-dev="eBike"/);
  const one = await w.click('data-dev', 'eBike');
  assert.equal(countRows(one), 1);
  const back = await w.click('data-dev', '*');
  assert.equal(countRows(back), 3);
  const car = await w.click('data-f', 'car');
  assert.equal(countRows(car), 4);
  const cmd = await w.click('data-cmd', '1');
  assert.equal(countRows(cmd), 2, 'nur Laden beginnt oder endet');
  await w.click('data-f', 'all');
  const alCmd = countRows(await w.click('data-more', '1'));
  assert.ok(alCmd < all, 'nur Schaltungen zeigt weniger');
  await w.click('data-cmd', '1');
  assert.equal(countRows(await w.click('data-more', '1')), all);
});

test('Protokoll-Widget: Startfilter aus der Einstellung, unbekannter Filter fällt auf «Alle» zurück', async () => {
  const bat = await open(data(), 'de', 'bat');
  assert.equal(countRows(bat.html()), 4);
  const none = await open(data({ cfg: { ...CFG, fuse: { enabled: false } }, fuseEvents: [] }), 'de', 'fuse');
  assert.equal(countRows(none.html()), 12, 'Bereich nicht eingerichtet: alle zeigen (erste 12)');
});

test('Protokoll-Widget: mehr als 12 Einträge mit «Mehr anzeigen»', async () => {
  const many = Array.from({ length: 30 }, (_, i) => ({
    ts: at(7, 0, 0) + i * 60000, id: 'b', name: 'eBike', cmd: i % 2 ? 'off' : 'on', live: true, reason: 'x',
  }));
  const d = protocolWidget({
    cfg: { silent: false, consumers: [{ id: 'b', name: 'eBike' }] }, tz: TZ, nowMs: NOW, consumerEvents: many,
  });
  const w = await open(d);
  assert.equal(countRows(w.html()), 12);
  assert.match(w.html(), /Mehr anzeigen \(30\)/);
  const more = await w.click('data-more', '1');
  assert.equal(countRows(more), 30);
  assert.match(more, /Weniger anzeigen/);
});

test('Protokoll-Widget: Testmodus mit Hinweis, leeres Protokoll und fehlendes EMS', async () => {
  const silent = await open(data({ cfg: { ...CFG, silent: true } }));
  assert.match(silent.html(), /class="chip test">Testmodus/);
  assert.match(silent.html(), /Schaltungen sind nur simuliert/);
  const empty = await open(protocolWidget({ cfg: { silent: false, consumers: [] }, tz: TZ, nowMs: NOW }));
  assert.match(empty.html(), /Noch keine Einträge/);
  const noEms = await open({ ems: false });
  assert.match(noEms.html(), /Energiemanagement nicht eingerichtet/);
});

// ---------------------------------------------------------------- Texte

test('Protokoll-Widget: jede Kennung, die die Datenfunktion liefern kann, hat in allen vier Sprachen einen Text', () => {
  const codes = ['cons.on', 'cons.off', 'cons.program', 'bat.charge', 'bat.hold', 'bat.normal',
    'hw.delay_start', 'hw.delay_end', 'hw.delay_back', 'hw.delay_retry', 'hw.delay_error', 'hw.sg_on', 'hw.sg_forced', 'hw.sg_off', 'hw.dhw_on', 'hw.dhw_off',
    'fuse.over', 'fuse.shed', 'fuse.throttle', 'fuse.throttle_end', 'fuse.release',
    'car.disabled', 'car.idle', 'car.holding', 'car.solar_ev', 'car.instant_ev', 'car.battery_priority', 'car.error'];
  for (const l of ['de', 'en', 'fr', 'it']) {
    const tree = JSON.parse(fs.readFileSync(path.join(root, `locales/${l}.json`), 'utf8'));
    for (const c of codes) {
      const v = lookup(tree, `protocolWidget.ev.${c}`);
      assert.ok(typeof v === 'string' && v.trim(), `${l}: protocolWidget.ev.${c}`);
    }
    for (const k of ['loading', 'loadFailed', 'noEms', 'none', 'test', 'allSim', 'sim', 'all', 'car', 'wallbox', 'bat', 'cons', 'hw', 'fuse', 'cmdOnly', 'more', 'less', 'today', 'yesterday', 'min', 'ww', 'target', 'phase', 'error']) {
      assert.ok(typeof tree.protocolWidget[k] === 'string' && tree.protocolWidget[k].trim(), `${l}: protocolWidget.${k}`);
    }
  }
});

test('Protokoll-Widget: Einstellung «Beginnen mit» hat alle vier Sprachen und deckt jeden Bereich ab', () => {
  const c = JSON.parse(fs.readFileSync(path.join(root, 'widgets/protocol/widget.compose.json'), 'utf8'));
  assert.deepEqual(c.settings[0].values.map((v) => v.id), ['all', 'car', 'bat', 'cons', 'hw', 'fuse', 'pv', 'ems']);
  for (const l of ['de', 'en', 'fr', 'it']) {
    assert.ok(c.name[l] && c.settings[0].title[l], l);
    for (const v of c.settings[0].values) assert.ok(v.label[l], `${l} ${v.id}`);
  }
});
