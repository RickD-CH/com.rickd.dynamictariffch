'use strict';

// Protokoll (0.9.9): Umschalten von Hand oder per Flow, Befehl zur Notstrom-Reserve, fehlgeschlagene Befehle, Filter und Zusammenfassen.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {
  SwitchLog, diffConfig, switchRows, TEXTS, MAX_EVENTS,
} = require('../lib/ems/SwitchLog');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { EmsController } = require('../lib/ems/EmsController');
const { ShadowLog } = require('../lib/ems/ShadowLog');
const { PriceFeed } = require('../lib/ems/PriceFeed');
const { PvFeed } = require('../lib/ems/PvFeed');
const { normalizeConfig } = require('../lib/ems/Config');
const { protocolWidget } = require('../lib/WidgetData');
const { fromLocal } = require('../lib/time');

const TZ = 'Europe/Zurich';
const at = (h, m = 0, d = 2) => fromLocal(2027, 1, d, h, m, TZ).getTime();
const clone = (x) => JSON.parse(JSON.stringify(x));
function mem(init = {}) {
  const m = new Map(Object.entries(init));
  return { get: (k) => (m.has(k) ? clone(m.get(k)) : null), set: (k, v) => m.set(k, clone(v)), m };
}
const BASE = {
  enabled: true,
  silent: false,
  devices: { meter: { id: 'm' } },
  charger: { id: 'wb', live: true },
  car: { deviceId: 'auto', schedule: { gridCharge: true, days: { sat: { on: true, time: '09:00', soc: 90 } } } },
  battery: { deviceId: 'bat', control: { enabled: true, live: true }, backupReserve: { active: false, soc: 25 } },
  consumers: [{
    id: 'e', name: 'eBike', mode: 'surplus', live: true,
  }],
};
const cfg = (over = {}) => normalizeConfig({ ...clone(BASE), ...over });
const codes = (b, a) => diffConfig(b, a, '2027-01-02').map((e) => e.code);

// ---------------------------------------------------------------- Umschalten

test('Umschalten: jeder Schalter ergibt genau einen Eintrag, gleiche Konfiguration keinen', () => {
  const b = cfg();
  assert.deepEqual(codes(b, cfg()), []);
  assert.deepEqual(codes(b, cfg({ enabled: false })), ['sw.ems_off']);
  assert.deepEqual(codes(b, cfg({ silent: true })), ['sw.silent_on']);
  assert.deepEqual(codes(b, cfg({ charger: { id: 'wb', live: false } })), ['sw.live_off']);
  assert.deepEqual(codes(b, cfg({ charger: { id: 'wb', live: true, chargeNow: true } })), ['sw.mode_now']);
  assert.deepEqual(codes(b, cfg({ battery: { ...BASE.battery, control: { enabled: true, live: false } } })), ['sw.live_off']);
  assert.deepEqual(diffConfig(b, cfg({ consumers: [{ ...BASE.consumers[0], live: false }] })), [{
    kind: 'cons', code: 'sw.live_off', id: 'e', name: 'eBike',
  }]);
  assert.deepEqual(codes(b, cfg({ car: { deviceId: 'auto', schedule: { ...BASE.car.schedule, gridCharge: false } } })), ['sw.mode_surplus']);
  // Ganze Bereiche und Ferien
  assert.deepEqual(codes(b, cfg({ charger: { id: 'wb', live: true, enabled: false } })), ['sw.ctl_off']);
  assert.deepEqual(codes(b, cfg({ battery: { ...BASE.battery, control: { enabled: false, live: true } } })), ['sw.ctl_off']);
  assert.deepEqual(codes(b, cfg({ consumers: [{ ...BASE.consumers[0], enabled: false }] })), ['sw.ctl_off']);
  const fuse = (enabled, live) => cfg({ fuse: { enabled, live } });
  assert.deepEqual(codes(fuse(false, false), fuse(true, true)), ['sw.ctl_on', 'sw.live_on']);
  assert.deepEqual(codes(fuse(true, true), fuse(true, false)), ['sw.live_off']);
  assert.deepEqual(codes(fuse(true, true), fuse(false, false)), ['sw.ctl_off'], 'nur ein Eintrag');
  assert.deepEqual(codes(b, cfg({ car: { deviceId: 'auto', schedule: { ...BASE.car.schedule, holiday: true } } })), ['sw.holiday_on']);
  // Eine gewöhnliche Einstellung ist kein Schalter
  assert.deepEqual(codes(b, cfg({ battery: { ...BASE.battery, targetSoc: 80 } })), []);
});

test('Umschalten: Notstrom-Reserve ein, anderer Wert, aus; im ausgeschalteten Zustand zählt ein neuer Wert nicht', () => {
  const r = (active, soc) => cfg({ battery: { ...BASE.battery, backupReserve: { active, soc } } });
  assert.deepEqual(diffConfig(r(false, 25), r(true, 25)), [{ kind: 'bat', code: 'sw.reserve_on', soc: 25 }]);
  assert.deepEqual(diffConfig(r(true, 25), r(true, 40)), [{ kind: 'bat', code: 'sw.reserve_soc', soc: 40 }]);
  assert.deepEqual(diffConfig(r(true, 25), r(false, 25)), [{ kind: 'bat', code: 'sw.reserve_off' }]);
  assert.deepEqual(diffConfig(r(false, 25), r(false, 40)), []);
});

test('Umschalten: Ziel für einen Tag, nicht laden, wieder nach Plan; ein abgelaufenes Ziel zählt nicht', () => {
  const o = (override) => cfg({ car: { deviceId: 'auto', schedule: { ...BASE.car.schedule, override } } });
  const t = {
    date: '2027-01-03', on: true, time: '09:00', soc: 80,
  };
  assert.deepEqual(codes(o(null), o(t)), ['sw.target']);
  assert.deepEqual(codes(o(t), o({ ...t, on: false })), ['sw.target_off']);
  assert.deepEqual(codes(o(t), o(null)), ['sw.target_clear']);
  const old = { ...t, date: '2026-12-21' };
  assert.deepEqual(codes(o(old), o(null)), []);
  assert.deepEqual(codes(o(old), o(t)), ['sw.target']);
});

test('Umschalten: Wochenplan nennt die geänderten Tage; Zeiten eines ausgeschalteten Tags zählen nicht', () => {
  const d = (sat) => cfg({ car: { deviceId: 'auto', schedule: { ...BASE.car.schedule, days: { sat } } } });
  const e = diffConfig(d({ on: true, time: '09:00', soc: 90 }), d({ on: true, time: '09:00', soc: 50 }));
  assert.equal(e.length, 1);
  assert.deepEqual(switchRows([{ ts: 1, ...e[0] }])[0].reason, 'Sa 09:00 50 %');
  const off = diffConfig(d({ on: true, time: '09:00', soc: 90 }), d({ on: false, time: '09:00', soc: 90 }));
  assert.equal(switchRows([{ ts: 1, ...off[0] }], 'en')[0].reason, 'Sat off');
  assert.deepEqual(diffConfig(d({ on: false, time: '09:00', soc: 90 }), d({ on: false, time: '07:00', soc: 50 })), []);
});

function makeController(config = BASE) {
  const settings = new Map([['ems.config', clone(config)]]);
  const homey = {
    clock: { getTimezone: () => TZ },
    settings: { get: (k) => settings.get(k), set: (k, v) => settings.set(k, clone(v)) },
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  const ctl = new EmsController({
    homey,
    log() {},
    error(...a) {
      throw new Error(a.join(' '));
    },
  });
  const store = mem();
  ctl.runner = {
    switchLog: new SwitchLog(store), releaseAreas: async () => [], tickCharger: async () => {}, tick: async () => {}, _save() {},
  };
  return { ctl, log: ctl.runner.switchLog, store };
}

test('Steuerung: Flow-Karten und Schalter landen im Protokoll, gespeichert und mit Grund, wenn die App selbst umschaltet', async () => {
  const { ctl, log, store } = makeController();
  await ctl.setBackupReserve(true);
  await ctl.setBackupReserve(true); // nochmals dasselbe: kein zweiter Eintrag
  await ctl.setBackupReserve(false);
  ctl.setSilent(true);
  ctl.setLive('charger', false);
  await ctl.setChargeMode('now');
  ctl.putConfig({ charger: { chargeNow: false } }, { why: 'Auto abgesteckt' });
  ctl.setCarWeeklySoc({ days: ['sat'], soc: 50 });
  assert.deepEqual(log.events.map((e) => e.code), [
    'sw.reserve_on', 'sw.reserve_off', 'sw.silent_on', 'sw.live_off', 'sw.mode_now', 'sw.mode_auto', 'sw.week',
  ]);
  assert.equal(log.events[5].why, 'Auto abgesteckt');
  assert.equal(new SwitchLog(store).events.length, 7, 'übersteht einen Neustart');
  ctl.resetData();
  assert.equal(log.events.length, 0);
});

test('Steuerung: Wiederherstellen einer Sicherung trägt die Änderungen ein', () => {
  const { ctl, log } = makeController({ ...BASE, silent: true });
  ctl.configReplaced(normalizeConfig(BASE));
  assert.deepEqual(log.events.map((e) => e.code), ['sw.silent_on']);
});

// ---------------------------------------------------------------- Fehlserien

test('Fehlserie: derselbe Fehler zählt hoch, nach dem Erfolg oder einer anderen Meldung beginnt ein neuer Eintrag', () => {
  const store = mem();
  const l = new SwitchLog(store);
  const e = { kind: 'car', code: 'fail.charger_set' };
  l.fail('charger:set', e, new Error('Zeitüberschreitung'), at(10));
  l.fail('charger:set', e, new Error('Zeitüberschreitung'), at(10, 1));
  l.fail('charger:set', e, new Error('Zeitüberschreitung'), at(10, 7));
  assert.equal(l.events.length, 1);
  assert.deepEqual([l.events[0].n, l.events[0].ts, l.events[0].last], [3, at(10), at(10, 7)]);
  // Neustart mitten in der Serie: sie läuft weiter
  const l2 = new SwitchLog(store);
  l2.fail('charger:set', e, new Error('Zeitüberschreitung'), at(10, 9));
  assert.equal(l2.events.length, 1);
  l2.fail('charger:set', e, new Error('anderer Fehler'), at(10, 10));
  assert.equal(l2.events.length, 2);
  l2.ok('charger', at(10, 11));
  l2.fail('charger:set', e, new Error('anderer Fehler'), at(10, 12));
  assert.equal(l2.events.length, 3);
  l2.fail('charger:set', e, new Error('anderer Fehler'), at(12, 30));
  assert.equal(l2.events.length, 4, 'nach einer Stunde Pause eine neue Serie');
});

test('Fehlserie: schreibt höchstens alle 5 Minuten, das Protokoll bleibt begrenzt', () => {
  const store = mem();
  let writes = 0;
  const l = new SwitchLog({
    get: store.get,
    set: (k, v) => {
      writes += 1; store.set(k, v);
    },
  });
  for (let s = 0; s < 40; s++) l.fail('x', { kind: 'car', code: 'fail.charger_set' }, 'weg', at(10) + s * 15000); // 10 Minuten lang alle 15 s
  assert.equal(l.events[0].n, 40);
  assert.ok(writes <= 3, `${writes} Schreibvorgänge`);
  for (let k = 0; k < MAX_EVENTS + 20; k++) l.add({ kind: 'ems', code: 'sw.silent_on' }, at(11) + k);
  assert.equal(l.events.length, MAX_EVENTS);
});

// ---------------------------------------------------------------- Befehle im echten Ablauf

function makeRunner({ config, actuators, inputs = {} }) {
  const events = [];
  const c = { value: normalizeConfig(config) };
  const runner = new EmsRunner({
    getConfig: () => c.value,
    prices: new PriceFeed(() => null),
    pv: new PvFeed(null, () => {}),
    inputs,
    actuators,
    shadowLog: new ShadowLog({ get() {}, set() {} }),
    store: mem(),
    onConsumerEvent: (e) => events.push(e),
    tz: TZ,
  });
  return { runner, events, c };
}

test('Notstrom-Reserve: gemeldet und zurückgesetzt steht im Protokoll, ein Fehlschlag auch, und der nächste Lauf holt ihn nach', async () => {
  const sent = [];
  let broken = true;
  const reserve = (active) => ({ ...BASE, battery: { ...BASE.battery, backupReserve: { active, soc: 25 } } });
  const { runner, c } = makeRunner({
    config: reserve(true),
    actuators: {
      command: async (id) => {
        if (broken) throw new Error('weg'); sent.push(id);
      },
    },
  });
  await runner._syncReserve(c.value);
  await runner._syncReserve(c.value);
  broken = false;
  await runner._syncReserve(c.value);
  await runner._syncReserve(c.value); // unverändert: nichts
  c.value = normalizeConfig(reserve(false));
  await runner._syncReserve(c.value);
  assert.deepEqual(sent, ['reserve.on', 'reserve.off']);
  const rows = switchRows(runner.switchLog.events);
  assert.deepEqual(rows.map((r) => [r.text, r.bad, r.n]), [
    ['Notstrom-Reserve melden fehlgeschlagen', true, 2],
    ['Befehl an die Batterie: Notstrom-Reserve 25 %', false, 1],
    ['Befehl an die Batterie: Notstrom-Reserve aus', false, 1],
  ]);
});

test('Wallbox: ein fehlgeschlagener Befehl steht im Protokoll', async () => {
  let broken = true;
  const { runner } = makeRunner({
    config: BASE,
    actuators: {
      charger: async () => {
        if (broken) throw new Error('Zeitüberschreitung'); return {};
      },
    },
  });
  await runner._execCharger('wb', [{ type: 'set', amps: 6, phases: 1 }], at(10));
  await runner._execCharger('wb', [{ type: 'set', amps: 7, phases: 1 }], at(10, 1));
  await runner._execCharger('wb', [{ type: 'stop' }], at(10, 2));
  assert.deepEqual(runner.switchLog.events.map((e) => [e.code, e.n || 1]), [['fail.charger_set', 2], ['fail.charger_stop', 1]]);
  broken = false;
  await runner._execCharger('wb', [{ type: 'stop' }], at(10, 3));
  assert.ok(runner.switchLog.events.every((e) => !e.open));
});

test('Verbraucher: scheitert der Befehl, steht ein Fehler statt «ein» im Protokoll, und der Auslöser «geschaltet» kommt nicht', async () => {
  let broken = true;
  const calls = [];
  const { runner, events } = makeRunner({
    config: {
      ...BASE,
      charger: { enabled: false },
      consumers: [{
        id: 'ebike', name: 'eBike', mode: 'surplus', live: true, batteryFirstSoc: 0, startSustainS: 0, stopGraceS: 120, minRunMin: 0, minSurplusW: 200, useForecastGate: false,
      }],
    },
    inputs: {
      chargerInputs: async () => ({
        gridW: -2000, houseW: 300, pvW: 3000, batterySoc: 50, batteryW: 5000, chargerRead: false,
      }),
      consumerStates: async () => new Map([['ebike', {
        actualOn: calls.length > 0, powerW: 0, available: true, values: {},
      }]]),
    },
    actuators: {
      consumer: async (id, on) => {
        if (broken) throw new Error('Rate-Limit'); calls.push(on); return { live: true };
      },
    },
  });
  for (let m = 0; m < 5; m++) await runner.tickCharger(at(13, m)); // eslint-disable-line no-await-in-loop
  assert.deepEqual(calls, []);
  assert.equal(runner.consumerEvents.length, 0, 'kein «eBike ein»');
  assert.equal(events.length, 0, 'kein Auslöser');
  const fails = runner.switchLog.events;
  assert.equal(fails.length, 1);
  assert.equal(fails[0].code, 'fail.on');
  assert.ok(fails[0].n >= 2, `Versuche gezählt: ${fails[0].n}`);
  broken = false;
  await runner.tickCharger(at(13, 6));
  assert.deepEqual(calls, [true]);
  assert.equal(runner.consumerEvents.length, 1);
  assert.equal(events.length, 1);
  assert.ok(!runner.switchLog.events[0].open);
});

test('Freigabe: ein Fehlschlag steht genau einmal drin, auch wenn der Befehl selbst schon protokolliert ist', async () => {
  const { runner, c } = makeRunner({
    config: BASE,
    actuators: {
      charger: async () => {
        throw new Error('weg');
      },
      consumer: async () => {
        throw new Error('weg');
      },
    },
  });
  runner._chargerSent = {
    id: 'wb', amps: 6, phases: 1, at: 1,
  };
  await runner.releaseAreas(c.value, ['charger']);
  assert.deepEqual(runner.switchLog.events.map((e) => e.code), ['fail.charger_stop']);
  runner.consumerStates.set('e', { byApp: true, isOn: true });
  await runner.releaseAreas(c.value, ['consumer:e']);
  assert.equal(switchRows(runner.switchLog.events)[1].text, 'eBike: Freigabe fehlgeschlagen');
});

test('Pause: SG-Ready und Warmwasser-Programm nur beim Wechsel', () => {
  const { runner } = makeRunner({ config: BASE, actuators: {} });
  runner.setPaused('dhw', false);
  runner.setPaused('dhw', true);
  runner.setPaused('dhw', true);
  runner.setPaused('dhw', false);
  assert.deepEqual(switchRows(runner.switchLog.events).map((r) => r.text), ['Warmwasser-Programm pausiert', 'Warmwasser-Programm fortgesetzt']);
});

// ---------------------------------------------------------------- Texte und Anzeige

test('Texte: jede Kennung in vier Sprachen, alle Platzhalter gefüllt', () => {
  const src = ['EmsRunner', 'SwitchLog'].map((f) => fs.readFileSync(path.join(__dirname, `../lib/ems/${f}.js`), 'utf8')).join('\n');
  for (const m of src.matchAll(/'((?:sw|sent|fail)\.[a-z_]+)'/g)) assert.ok(TEXTS[m[1]], m[1]);
  for (const k of ['start', 'set', 'stop']) assert.ok(TEXTS[`fail.charger_${k}`]);
  for (const k of ['auto', 'surplus', 'now']) assert.ok(TEXTS[`sw.mode_${k}`]);
  for (const [code, row] of Object.entries(TEXTS)) {
    assert.equal(row.length, 4, code);
    for (const lang of ['de', 'en', 'fr', 'it']) {
      const t = switchRows([{
        ts: 1, kind: 'cons', code, name: 'X', soc: 25, date: '2027-01-03', time: '09:00', tries: 3,
      }], lang)[0].text;
      assert.ok(t && !/[{}?]|ß/.test(t), `${code} ${lang}: ${t}`);
    }
  }
});

const switchEvents = () => switchRows([
  { ts: at(3, 52), kind: 'bat', code: 'sw.reserve_off' },
  { ts: at(3, 53), kind: 'bat', code: 'sent.reserve_off' },
  {
    ts: at(7), last: at(7, 40), n: 5, kind: 'cons', code: 'fail.on', id: 'e', name: 'eBike', error: 'Rate-Limit',
  },
  { ts: at(8), kind: 'ems', code: 'sw.silent_on' },
]);
const batteryEvents = () => [0, 5, 10].map((m) => ({
  ts: at(6, m), mode: 'hold', live: true, reason: `Ladung aufsparen für ${m}`, error: 'weg',
}));

test('Widget-Daten: Fehler hintereinander werden eine Zeile mit Anzahl und Beginn, ein anderer Eintrag dazwischen trennt', () => {
  const d = protocolWidget({
    cfg: cfg(), tz: TZ, nowMs: at(9, 30), switchEvents: switchEvents(), batteryEvents: batteryEvents(),
  });
  const bad = d.rows.filter((r) => r.bad);
  assert.deepEqual(bad.map((r) => [r.kind, r.time, r.n, r.since]), [['cons', '07:40', 5, '07:00'], ['bat', '06:10', 3, '06:00']]);
  assert.match(bad[1].reason, /weg$/, 'die Meldung steht dabei');
  assert.ok(d.kinds.includes('ems'));
  const apart = protocolWidget({
    cfg: cfg(),
    tz: TZ,
    nowMs: at(9, 30),
    batteryEvents: [...batteryEvents(), {
      ts: at(6, 7), mode: 'charge', live: true, reason: 'günstig',
    }],
  });
  assert.deepEqual(apart.rows.filter((r) => r.bad).map((r) => r.n), [1, 2]);
});

const COUNT = (h) => (h.match(/<td class="(t|pl-time)">/g) || []).length;

async function openWidget(payload, errors, lang = 'de') {
  const tree = JSON.parse(fs.readFileSync(path.join(__dirname, `../locales/${lang}.json`), 'utf8'));
  const html = fs.readFileSync(path.join(__dirname, '../widgets/protocol/public/index.html'), 'utf8');
  const code = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.includes('function onHomeyReady')).join(';');
  const el = {
    innerHTML: '',
    h: {},
    addEventListener(n, f) {
      this.h[n] = f;
    },
  };
  const ctx = vm.createContext({
    document: { getElementById: () => el, body: { scrollHeight: 1 } }, window: {}, console, setInterval: () => 0,
  });
  vm.runInContext(`${code}\nthis.__ready = onHomeyReady;`, ctx);
  ctx.__ready({
    __: (k) => {
      const v = k.split('.').reduce((o, x) => (o ? o[x] : undefined), tree); return typeof v === 'string' ? v : `«${k}»`;
    },
    api: async () => clone(payload),
    getSettings: () => ({ filter: 'all', errors }),
    ready() {},
    setHeight() {},
  });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  return {
    html: () => el.innerHTML,
    click: (attr) => {
      el.h.click({ target: { getAttribute: (n) => (n === attr ? '1' : null), parentNode: null } }); return el.innerHTML;
    },
  };
}

test('Widget: Knopf «mit Fehlern → nur Fehler → ohne Fehler», Startwert aus der Einstellung, ohne Fehler kein Knopf', async () => {
  const d = protocolWidget({
    cfg: cfg(), tz: TZ, nowMs: at(9, 30), switchEvents: switchEvents(), batteryEvents: batteryEvents(),
  });
  const w = await openWidget(d);
  assert.equal(COUNT(w.html()), 5);
  assert.match(w.html(), /mit Fehlern \(2\)/);
  assert.match(w.html(), /eBike: Einschalten fehlgeschlagen \(5×, seit 07:00\)/);
  assert.match(w.html(), /Notstrom-Reserve ausgeschaltet/);
  const only = w.click('data-err');
  assert.match(only, /nur Fehler \(2\)/);
  assert.equal(COUNT(only), 2);
  const hide = w.click('data-err');
  assert.match(hide, /ohne Fehler \(2\)/);
  assert.equal(COUNT(hide), 3);
  assert.ok(!hide.includes('fehlgeschlagen'));
  assert.equal(COUNT(w.click('data-err')), 5);
  assert.equal(COUNT((await openWidget(d, 'hide')).html()), 3);
  assert.equal(COUNT((await openWidget(d, 'only')).html()), 2);
  const clean = protocolWidget({
    cfg: cfg(), tz: TZ, nowMs: at(9, 30), switchEvents: switchEvents().filter((e) => !e.bad),
  });
  assert.ok(!(await openWidget(clean)).html().includes('data-err'));
  for (const lang of ['en', 'fr', 'it']) assert.ok(!(await openWidget(d, 'show', lang)).html().includes('«'), lang); // eslint-disable-line no-await-in-loop
});

test('Einstellungen: gleiche Zeilen, gleicher Knopf', async () => {
  const els = new Map();
  const handlers = {};
  const el = (id) => {
    if (!els.has(id)) {
      els.set(id, {
        id,
        innerHTML: '',
        textContent: '',
        value: '',
        classList: { contains: () => true, toggle() {} },
        addEventListener: (t, f) => {
          handlers[`${id}:${t}`] = f;
        },
      });
    }
    return els.get(id);
  };
  const ctx = vm.createContext({
    document: { getElementById: el }, window: {}, setInterval: () => 0, console,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../settings/ems.js'), 'utf8'), ctx);
  const res = {
    'GET /ems/shadow': {
      enabled: true, deviceExists: true, shadow: true, config: cfg(), pv: {}, current: null, charger: { current: null },
    },
    'GET /ems/consumers': {
      current: [], events: [], batteryEvents: batteryEvents().reverse(), switchEvents: switchEvents().reverse(),
    },
    'GET /ems/devices': { devices: [] },
    'GET /ems/flows': { flows: [] },
    'GET /meters': null,
  };
  await ctx.window.EmsUi.init((m, p) => Promise.resolve(res[`${m} ${p}`]), 'de');
  const log = () => els.get('ems-view-main').innerHTML.split('id="ems-log"')[1];
  const press = () => {
    handlers['ems-view-main:click']({ target: { getAttribute: (n) => (n === 'data-ems-logerr' ? '1' : null), parentNode: null } }); return log();
  };
  assert.equal(COUNT(log()), 5);
  assert.match(log(), /mit Fehlern \(2\)/);
  assert.match(log(), /eBike: Einschalten fehlgeschlagen \(5×, seit 07:00\)/);
  assert.match(log(), /Halten - Fehler \(3×, seit 06:00\)/);
  assert.equal(COUNT(press()), 2);
  assert.equal(COUNT(press()), 3);
  assert.equal(COUNT(press()), 5);
});
