'use strict';

// Anzeige des Ladeprotokolls: Protokoll, Widget «Verbraucher» und Einstellungen

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { protocolWidget, consumersWidget } = require('../lib/WidgetData');
const { ChargeLog } = require('../lib/ems/ChargeLog');
const { normalizeConfig } = require('../lib/ems/Config');

const root = path.join(__dirname, '..');
const TZ = 'Europe/Zurich';
const NOW = Date.UTC(2026, 11, 16, 17, 0); // 18:00 Zürich
const H = 3600000;
const locales = Object.fromEntries(['de', 'en', 'fr', 'it'].map((l) => [l, JSON.parse(fs.readFileSync(path.join(root, `locales/${l}.json`), 'utf8'))]));
const lookup = (tree, key) => key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), tree);
const session = (end, extra = {}) => ({
  start: end - 2 * H, end, kwh: 12.4, grid: 4.6, pv: 7.8, bat: 0, unk: 0, chf: 1.9, feedChf: 0.8, noPrice: 0, solarPct: 63, boost: false, ...extra,
});
const sessions = [session(NOW - H, { avgRp: 13.8 }), session(NOW - 26 * H, { noPrice: 1, solarPct: null }), session(Date.UTC(2026, 10, 30, 12, 0))];

function shadow() {
  const log = new ChargeLog({ store: { get: () => ({ sessions: sessions.slice().reverse() }), set: () => {} } });
  log.current = {
    start: NOW - H, last: NOW, kwh: 5.25, grid: 3, pv: 2.25, bat: 0, unk: 0, rp: 90, feedRp: 20, noPrice: 0, boost: false,
  };
  return {
    deviceExists: true,
    config: normalizeConfig({ enabled: true, charger: { id: 'wb' } }),
    charger: { current: { chargerPowerW: 11040, targetAmps: 16, chargerPhases: 3, mine: { mode: 'instant_ev', reason: '' } } },
    car: { connected: true, soc: 40 },
    chargeLog: log.state(NOW, 20, TZ),
  };
}

test('Monatssumme zählt nur den laufenden Monat', () => {
  const m = shadow().chargeLog.month;
  assert.equal(m.count, 2);
  assert.equal(m.kwh, 24.8);
  assert.equal(m.chf, 3.8);
  assert.equal(m.noPrice, 1);
});

test('Widget-Daten: Leistung, laufende Ladung und Monat beim Auto; Protokoll mit Zeile je beendetem Vorgang', () => {
  const car = consumersWidget({ shadow: shadow(), consumerCurrent: [], tz: TZ, nowMs: NOW }).car;
  assert.equal(car.powerKw, 11);
  assert.deepEqual([car.amps, car.phases], [16, 3]);
  assert.deepEqual([car.run.since, car.run.kwh, car.run.solarPct], ['17:00', 5.3, 43]);
  assert.deepEqual([car.month.count, car.month.kwh, car.month.partial], [2, 24.8, true]);

  const p = protocolWidget({ cfg: shadow().config, chargeSessions: sessions, tz: TZ, nowMs: NOW });
  const rows = p.rows.filter((r) => r.code.startsWith('car.session'));
  assert.equal(rows.length, 3);
  assert.deepEqual([rows[0].code, rows[0].kwh, rows[0].pct, rows[0].chf, rows[0].sim, rows[0].reason], ['car.session_avg', '12.4', 63, '1.90', false, '15:00–17:00']);
  assert.equal(rows[0].avg, '13.8');
  assert.deepEqual([rows[1].code, rows[1].chf, rows[1].avg], ['car.session_plain', '≥ 1.90', null], 'frühere Vorgänge ohne Durchschnittspreis');
});

async function runWidget(file, data, { lang = 'de' } = {}) {
  const html = fs.readFileSync(path.join(root, file), 'utf8');
  const code = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join(';');
  const rootEl = { innerHTML: '', style: {}, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] };
  const Homey = {
    __: (k) => (lookup(locales[lang], k) === undefined ? k : lookup(locales[lang], k)),
    api: async () => data, ready() {}, setHeight() {},
  };
  const ctx = vm.createContext({
    document: { getElementById: () => rootEl, body: { scrollHeight: 100 } }, window: {}, setInterval: () => 1, setTimeout, console, Homey,
  });
  vm.runInContext(code, ctx);
  ctx.onHomeyReady(Homey);
  await new Promise((r) => setTimeout(r, 10));
  return rootEl.innerHTML;
}

test('Widget «Verbraucher»: Leistung, laufende Ladung und Monat in allen vier Sprachen', async () => {
  const d = consumersWidget({ shadow: shadow(), consumerCurrent: [], tz: TZ, nowMs: NOW });
  for (const lang of ['de', 'en', 'fr', 'it']) {
    const out = await runWidget('widgets/consumers/public/index.html', d, { lang });
    assert.ok(!/consumersWidget\.|\{\w+\}|undefined|NaN/.test(out), `${lang}: ${out}`);
  }
  const de = await runWidget('widgets/consumers/public/index.html', d);
  for (const part of ['Lädt mit 11 kW · 16 A, 3-phasig', 'Diese Ladung (seit 17:00): 5.3 kWh · 43 % Sonne · Netz CHF 0.90', 'Dieser Monat: 2 Ladungen · 24.8 kWh', 'Netz CHF ≥ 3.80']) assert.ok(de.includes(part), part);
});

test('Widget «Protokoll»: Durchschnittspreis je Ladung in allen vier Sprachen, mit und ohne Solaranteil', async () => {
  const d = protocolWidget({ cfg: shadow().config, chargeSessions: [session(NOW - H, { avgRp: 13.8 }), session(NOW - 3 * H, { avgRp: 9.5, solarPct: null })], tz: TZ, nowMs: NOW });
  for (const lang of ['de', 'en', 'fr', 'it']) {
    const out = await runWidget('widgets/protocol/public/index.html', d, { lang });
    assert.ok(out.includes('(Ø 13.8 Rp./kWh)') && out.includes('(Ø 9.5 Rp./kWh)'), `${lang}: ${out}`);
    assert.ok(!/protocolWidget\.|\{\w+\}|undefined|NaN/.test(out), `${lang}: ${out}`);
  }
});

test('Einstellungen: Ladevorgänge beim Auto, Zeile im Protokoll und CSV mit allen Vorgängen', async () => {
  const els = new Map();
  const handlers = {};
  const el = (id) => {
    if (!els.has(id)) {
      els.set(id, {
        id, innerHTML: '', textContent: '', value: '', checked: false, hidden: false, classList: { contains: () => true, toggle: () => {} }, addEventListener: (t, f) => { handlers[`${id}:${t}`] = f; },
      });
    }
    return els.get(id);
  };
  const ctx = vm.createContext({
    document: { getElementById: el }, window: {}, setInterval: () => 1, console, Object, Promise, Date, Number, isFinite, String, JSON, Math,
  });
  vm.runInContext(fs.readFileSync(path.join(root, 'settings/ems.js'), 'utf8'), ctx);
  const sh = shadow();
  const responses = {
    'GET /ems/shadow': { ...sh, enabled: true, shadow: true, pv: {}, current: { mine: { mode: 'hold' }, other: { mode: 'hold' }, errors: [] } },
    'GET /ems/consumers': { current: [], events: [] },
    'GET /ems/devices': { devices: [] },
    'GET /meters': { config: { consumers: [] }, status: {} },
    'GET /ems/charge-log': { sessions },
  };
  await ctx.window.EmsUi.init((m, p) => Promise.resolve(responses[`${m} ${p}`]), 'de');
  const main = () => el('ems-view-main').innerHTML;
  assert.ok(main().includes('data-ems-adv="car-log"'));
  assert.ok(main().includes('Dieser Monat: 2 Ladungen, 24.8 kWh'), 'Monatssumme');
  assert.ok(/Läuft seit [^:]*17:00: 5\.3 kWh, 43 % Sonne/.test(main()), 'laufender Vorgang (an einem anderen Tag mit Datum)');
  assert.ok(main().includes('Geladen: 12.4 kWh, 63 % Sonne, Netzkosten CHF 1.90 (Ø 13.8 Rp./kWh)'), 'Protokollzeile');
  assert.ok(main().includes('<th>Ø Rp.</th>') && main().includes('<td>1.90</td><td>13.8</td>') && main().includes('<td>≥ 1.90</td><td>–</td>'), 'Tabelle');
  handlers['ems-view-main:click']({ target: { getAttribute: (n) => (n === 'data-ems-csv' ? '1' : null), parentNode: null } });
  await new Promise((r) => setTimeout(r, 10));
  const csv = main().slice(main().indexOf('<textarea id="ems-csv"'));
  assert.ok(csv.includes('Beginn;Ende;kWh;'), 'Kopfzeile');
  assert.ok(csv.includes('16.12.2026 15:00;16.12.2026 17:00;12.4;4.6;7.8;0;0;63;1.9;0.8;13.8'), csv.slice(0, 400));
  assert.equal(csv.slice(0, csv.indexOf('</textarea>')).split('\n').length, 4);
});

test('Widget «Verbraucher»: Pfeil zur Zieltemperatur nur während eines Laufs, kein SG-Ready-Knopf', async () => {
  const base = (sgState, dhwOn) => consumersWidget({
    shadow: {
      deviceExists: true,
      config: { silent: false, consumers: [], sgready: { enabled: true, live: true, targetTemp: 58 }, dhw: { enabled: true, live: true, belowTemp: 45, flowOn: { id: 'f' } } },
      sgready: { state: sgState, reason: 'x', tempWW: 51.1, target: 58 },
      dhw: { on: dhwOn, reason: 'x', tempWW: 44, target: 51 },
    },
    consumerCurrent: [],
    tz: TZ,
  });
  const idle = await runWidget('widgets/consumers/public/index.html', base('off', false));
  assert.ok(idle.includes('Warmwasser 51.1 °C') && !idle.includes('→'), idle);
  assert.ok(!idle.includes('data-mod="sgready"'));
  assert.ok(idle.includes('data-mod="dhw"'), 'Warmwasser unter 45 °C: Knopf da');
  assert.ok((await runWidget('widgets/consumers/public/index.html', base('boost', false))).includes('51.1 °C → 58'));
  assert.ok((await runWidget('widgets/consumers/public/index.html', base('off', true))).includes('44 °C → 51'));
});
