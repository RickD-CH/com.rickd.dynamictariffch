'use strict';

// Verbraucher-Typ «Programm starten»: ein Start-Befehl statt Dauerschalten (Geschirrspüler, Waschmaschine).

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeProgram, decideProgram, startOptions, pickStart, nextLocalTime,
} = require('../lib/ems/planner/program');
const { fromLocal } = require('../lib/time');

const TZ = 'Europe/Zurich';
const at = (h, m = 0) => fromLocal(2026, 11, 13, h, m).getTime();
const Q = 15 * 60 * 1000;

function slots(from, to, priceAt) {
  const out = [];
  for (let t = from; t < to; t += Q) out.push({ start: t, end: t + Q, price: priceAt(t) });
  return out;
}

test('normalizeProgram: Grenzen und Standardwerte; Wartezeit und «frühestens ab» gibt es nicht mehr', () => {
  const p = normalizeProgram({
    maxWaitH: 99, durationH: 0, minSurplusW: -5, windowFrom: '18:00',
  });
  assert.equal(p.durationH, 0.5);
  assert.equal(p.minSurplusW, 0);
  assert.equal('maxWaitH' in p, false);
  assert.equal('windowFrom' in p, false);
  assert.equal(normalizeProgram({}).enabled, false);
});

test('Fernbedienung nicht aktiv: nie starten, auch nicht bei PV-Überschuss oder Fristende', () => {
  const p = normalizeProgram({ remoteCapability: 'measure_remoteControl', remoteOkValue: 'Enabled' });
  const st = {};
  const r = decideProgram({
    cfg: p, st, remoteValue: 'Disabled', doorValue: null, exportW: 5000, slots: [], nowMs: at(19), tz: TZ,
  });
  assert.equal(r.start, false);
  assert.match(r.reason, /Fernbedienung/);
  assert.ok(!st.programStartedAt);
});

test('Tür offen (wenn ein Türsensor gewählt ist): nicht starten', () => {
  const p = normalizeProgram({ doorCapability: 'measure_doorState', doorOkValue: 'Closed' });
  const r = decideProgram({
    cfg: p, st: {}, remoteValue: null, doorValue: 'Open', exportW: 5000, slots: [], nowMs: at(19), tz: TZ,
  });
  assert.equal(r.start, false);
  assert.match(r.reason, /Tür offen/);
});

test('PV-Überschuss: erst nach startSustainS am Stück, auch ausserhalb des Zeitfensters', () => {
  const p = normalizeProgram({ minSurplusW: 2000, startSustainS: 300, windowFrom: '18:00' });
  const st = { programArmed: true };
  let r = decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 2200, slots: [], nowMs: at(11), tz: TZ,
  });
  assert.equal(r.start, false, 'gerade erst genug - noch nicht 5 Minuten');
  r = decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 2200, slots: [], nowMs: at(11) + 301000, tz: TZ,
  });
  assert.equal(r.start, true);
  assert.match(r.reason, /PV-Überschuss/);
});

test('Überschuss fällt zwischenzeitlich weg: Uhr beginnt neu', () => {
  const p = normalizeProgram({ minSurplusW: 2000, startSustainS: 300 });
  const st = { programArmed: true };
  decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 2200, slots: [], nowMs: at(11), tz: TZ,
  });
  decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 100, slots: [], nowMs: at(11) + 120000, tz: TZ,
  });
  const r = decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 2200, slots: [], nowMs: at(11) + 301000, tz: TZ,
  });
  assert.equal(r.start, false, 'okSince wurde zurückgesetzt, erst wieder 5 Minuten nötig');
});

test('Vor der gewählten Zeit: warten, der Grund nennt Zeit und Durchschnittspreis', () => {
  const p = normalizeProgram({ durationH: 1 });
  const all = slots(at(12), at(20), (t) => (t >= at(15) && t < at(16) ? 12 : 30));
  const st = { programArmed: true, armedAt: at(12), startAt: at(15) };
  const r = decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 0, slots: all, nowMs: at(12), tz: TZ,
  });
  assert.equal(r.start, false);
  assert.equal(r.reason, 'wartet auf PV-Überschuss oder die gewählte Zeit (15:00, Ø 12.0 Rp.)');
  assert.equal(r.deadlineMs, at(15));
});

test('Startet zur gewählten Zeit, auch wenn eine andere günstiger wäre', () => {
  const p = normalizeProgram({ durationH: 1 });
  const all = slots(at(18), at(23), (t) => (t >= at(20) && t < at(21) ? 40 : 8));
  const st = { programArmed: true, armedAt: at(18), startAt: at(20) };
  const run = (nowMs) => decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 0, slots: all, nowMs, tz: TZ,
  });
  assert.equal(run(at(19, 45)).start, false);
  const r = run(at(20));
  assert.equal(r.start, true);
  assert.equal(r.reason, 'Start: gewählte Zeit erreicht (20:00, Ø 40.0 Rp.)');
  assert.equal(st.programStartedAt, at(20));
  assert.equal(st.programArmed, false);
});

test('startOptions: nächste 12 volle Stunden mit Durchschnitt über die Programmdauer, die günstigste markiert', () => {
  // eine einzelne billige Viertelstunde um 19:00 zählt wenig, der durchgehend günstige Block ab 21:00 gewinnt
  const all = slots(at(18), at(18) + 9 * 3600000, (t) => (t === at(19) ? 1 : (t >= at(21) && t < at(24) ? 10 : 30)));
  const o = startOptions(all, at(18, 20), 3);
  assert.equal(o.length, 12);
  assert.equal(o[0].start, at(19), 'die nächste volle Stunde');
  assert.equal(o[11].start, at(19) + 11 * 3600000);
  assert.equal(o.filter((x) => x.best).length, 1);
  assert.equal(o.find((x) => x.best).start, at(21));
  assert.equal(o.find((x) => x.best).avg, 10);
  assert.equal(o.find((x) => x.start === at(24)).avg, 30);
  assert.equal(o[11].avg, null, 'Preise nicht vollständig bekannt');
  assert.equal(pickStart(all, at(18, 20), 3), at(21));
  assert.equal(pickStart(all, at(18, 20), 3, 2), at(20), 'nur innerhalb von 2 Stunden gesucht (20:00-23:00 ist günstiger als 19:00)');
  assert.equal(pickStart([], at(18, 20), 3), null);
  assert.equal(startOptions(slots(at(18), at(24), () => 20), at(18, 20), 1).find((x) => x.best).start, at(19), 'Gleichstand: die frühere');
});

test('nextLocalTime: heute, sonst morgen; ungültige Eingabe ergibt null', () => {
  assert.equal(nextLocalTime(at(18), '20:30', TZ), at(20, 30));
  assert.equal(nextLocalTime(at(18), '02:00', TZ), at(26));
  assert.equal(nextLocalTime(at(18, 0) + 20000, '18:00', TZ), at(18), 'Flow genau zur Uhrzeit: jetzt, nicht morgen');
  assert.equal(nextLocalTime(at(18), '7:15', TZ), at(31, 15));
  assert.equal(nextLocalTime(at(18), '25:00', TZ), null);
  assert.equal(nextLocalTime(at(18), '', TZ), null);
});

test('Ohne gewählte Zeit nimmt die App einmal die günstigste Stunde und bleibt dabei', () => {
  const p = normalizeProgram({ durationH: 1 });
  const first = slots(at(12), at(24), (t) => (t >= at(16) && t < at(17) ? 10 : 30));
  const st = { programArmed: true, armedAt: at(12, 5) };
  const run = (nowMs, all) => decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 0, slots: all, nowMs, tz: TZ,
  });
  assert.equal(run(at(12, 5), first).deadlineMs, at(16));
  assert.equal(st.startAt, at(16));
  const later = slots(at(12), at(24), (t) => (t >= at(14) && t < at(15) ? 1 : 30));
  assert.equal(run(at(13), later).deadlineMs, at(16), 'nicht neu gesucht');
  assert.equal(run(at(16), later).start, true);
});

test('Ohne Preise bleibt die Zeit offen; nach Ablauf der Stunden startet sie trotzdem', () => {
  const p = normalizeProgram({ durationH: 3 });
  const st = { programArmed: true, armedAt: at(10), armWaitH: 2 };
  const run = (nowMs) => decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 0, slots: [], nowMs, tz: TZ,
  });
  const waiting = run(at(10));
  assert.equal(waiting.start, false);
  assert.equal(waiting.reason, 'wartet auf PV-Überschuss oder Preise für die Startzeit');
  assert.equal(run(at(12)).start, true);
});

test('cheapestBlock: bei gleichem Preis der früheste; der Start liegt im Fenster, auch wenn es danach noch günstiger wird', () => {
  const { cheapestBlock } = require('../lib/ems/planner/program');
  const flat = slots(at(18), at(24), () => 20);
  assert.equal(cheapestBlock(flat, at(18), at(20) - Q, 1).start, at(18), 'Gleichstand: der früheste');
  const cheapLate = slots(at(18), at(24), (t) => (t >= at(21) ? 1 : 20));
  assert.equal(cheapestBlock(cheapLate, at(18), at(20) - Q, 1).start, at(18), 'ab 21:00 günstiger, aber der Start muss vor 20:00 liegen');
});

test('Nach dem Start: Abkühlpause für die übliche Dauer (durationH), kein Takten bei neuem PV-Überschuss', () => {
  const p = normalizeProgram({ minSurplusW: 2000, startSustainS: 0, durationH: 2 });
  const st = { programArmed: true };
  const first = decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 3000, slots: [], nowMs: at(11), tz: TZ,
  });
  assert.equal(first.start, true);
  const second = decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 3000, slots: [], nowMs: at(11) + 60000, tz: TZ,
  });
  assert.equal(second.start, false);
  assert.equal(second.blocked, 'cooldown');
  assert.match(second.reason, /kürzlich gestartet.*13:00/);
});

test('Kein Tages-Limit: nach Ablauf der Abkühlpause (durationH) darf das Gerät am selben Tag erneut automatisch starten', () => {
  const p = normalizeProgram({ minSurplusW: 2000, startSustainS: 0, durationH: 2 });
  const st = { programArmed: true };
  decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 3000, slots: [], nowMs: at(11), tz: TZ,
  });
  const stillCooling = decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 3000, slots: [], nowMs: at(11) + 3600000, tz: TZ,
  });
  assert.equal(stillCooling.blocked, 'cooldown', 'nach 1 von 2 Stunden noch in der Abkühlpause');
  const again = decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 3000, slots: [], nowMs: at(11) + 2 * 3600000 + 1000, tz: TZ,
  });
  assert.equal(again.start, false, 'die Automatik gilt für einen Lauf und ist nach dem Start aus');
  st.programArmed = true; st.armedAt = at(13);
  const rearmed = decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 3000, slots: [], nowMs: at(11) + 2 * 3600000 + 2000, tz: TZ,
  });
  assert.equal(rearmed.start, true, 'nach 2 Stunden (durationH) und erneutem Einschalten ist ein weiterer Lauf am selben Tag möglich');
});

test('Automatik gilt über Mitternacht: abends 04:00 gewählt, startet dann', () => {
  const p = normalizeProgram({ durationH: 1, startSustainS: 0 });
  const st = { programArmed: true, armedAt: at(22), startAt: at(28) };
  const run = (nowMs) => decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 0, slots: [], nowMs, tz: TZ,
  });
  assert.equal(run(at(23)).start, false);
  assert.equal(run(at(25)).start, false);
  assert.equal(st.programArmed, true);
  const r = run(at(28));
  assert.equal(r.start, true);
  assert.equal(r.reason, 'Start: gewählte Zeit erreicht (04:00)');
});

test('Jeder Start beendet die Automatik (Überschuss, gewählte Zeit) und der manuelle ebenfalls; für den nächsten Lauf wieder einschalten', () => {
  const p = normalizeProgram({ durationH: 1, minSurplusW: 2000, startSustainS: 0 });
  const run = (st, o) => decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 0, slots: [], nowMs: at(12), tz: TZ, ...o,
  });
  const a = { programArmed: true, armedAt: at(12), startAt: at(16) };
  assert.equal(run(a, { exportW: 3000 }).start, true, 'PV-Überschuss startet vor der gewählten Zeit');
  assert.equal(a.programArmed, false);
  assert.equal(a.startAt, null);
  const c = { programArmed: true, armedAt: at(12), startAt: at(16) };
  assert.equal(run(c, { nowMs: at(16) }).start, true);
  assert.equal(c.programArmed, false, 'gewählte Zeit');
  const d = { programArmed: true, armedAt: at(12), startAt: at(16) };
  assert.equal(run(d, { forceNow: true }).start, true);
  assert.equal(d.programArmed, false, 'manueller Start');
  d.programArmed = true; d.armedAt = at(14);
  assert.equal(run(d, { exportW: 3000, nowMs: at(14) }).start, true, 'zweiter Lauf am selben Tag');
});

test('Automatik verfällt, wenn die Startzeit samt Nachfrist (1 h) ohne Start vorbei ist; vorher bleibt sie auch bei nicht bereiter Maschine an', () => {
  const p = normalizeProgram({ stateCapability: 'measure_applianceState', stateIdleValue: 'Idle' });
  const st = { programArmed: true, armedAt: at(12), startAt: at(14) };
  const run = (nowMs) => decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, stateValue: 'Running', exportW: 0, slots: [], nowMs, tz: TZ,
  });
  assert.equal(run(at(14, 30)).blocked, 'state');
  assert.equal(st.programArmed, true, 'noch in der Nachfrist');
  const expired = run(at(15, 1));
  assert.equal(expired.disarmed, true);
  assert.equal(expired.reason, 'Automatik abgelaufen: die Startzeit ist vorbei, es wurde nicht gestartet');
  assert.equal(st.programArmed, false);
  assert.equal(st.armedAt, null);
});

test('Automatik aus (Standard): PV-Überschuss und Zeitfenster allein starten nichts, nur Fernbedienung reicht nicht', () => {
  const p = normalizeProgram({
    remoteCapability: 'measure_remoteControl', remoteOkValue: 'Enabled', minSurplusW: 100, startSustainS: 0, windowFrom: '00:00', maxWaitH: 1,
  });
  const st = {};
  const r = decideProgram({
    cfg: p, st, remoteValue: 'Enabled', doorValue: null, exportW: 5000, slots: [], nowMs: at(0, 30), tz: TZ,
  });
  assert.equal(r.start, false);
  assert.equal(r.blocked, 'armed');
  assert.match(r.reason, /Automatik ausgeschaltet/);
  assert.ok(!st.programStartedAt, 'wird nicht als "gestartet" gezählt');
});

// ---------------------------------------------------------------- Runner (Geräte lesen und schalten)

const { normalizeConfig } = require('../lib/ems/Config');
const { EmsRunner } = require('../lib/ems/EmsRunner');
const { ShadowLog } = require('../lib/ems/ShadowLog');
const { PriceFeed } = require('../lib/ems/PriceFeed');
const { PvFeed } = require('../lib/ems/PvFeed');
const { makeConsumerState } = require('../lib/ems/planner/consumer');

function makeRunner({
  remote = 'Enabled', door = 'Closed', gridW = -2500, batteryW = 0, state = undefined, stateIdleValue = undefined, armed = true, available = true,
} = {}) {
  const config = normalizeConfig({
    enabled: true,
    silent: false,
    devices: { meter: { id: 'm' } },
    charger: { enabled: false },
    consumers: [{
      id: 'gwa',
      name: 'Geschirrspüler',
      mode: 'program',
      live: true,
      program: {
        enabled: true,
        minSurplusW: 2000,
        startSustainS: 0,
        remoteCapability: 'measure_remoteControl',
        remoteOkValue: 'Enabled',
        doorCapability: 'measure_doorState',
        doorOkValue: 'Closed',
        stateCapability: stateIdleValue !== undefined ? 'measure_applianceState' : '',
        stateIdleValue: stateIdleValue || '',
      },
    }],
  });
  const started = [];
  const runner = new EmsRunner({
    getConfig: () => config,
    prices: new PriceFeed(() => null),
    pv: new PvFeed(null, () => {}),
    inputs: {
      chargerInputs: async () => ({
        gridW, houseW: 300, pvW: 3000, batterySoc: null, batteryW, chargerRead: false, chargerConnected: false, chargerPowerW: 0, other: null,
      }),
      consumerStates: async (ids) => new Map(ids.map((id) => [id, {
        actualOn: false, powerW: 0, available, values: {}, raw: { measure_remoteControl: remote, measure_doorState: door, measure_applianceState: state },
      }])),
    },
    actuators: {
      charger: async () => ({}),
      program: async (deviceId, capability, value, { live }) => {
        started.push({
          deviceId, capability, value, live,
        }); return {
          cmd: 'program', capability, value, live,
        };
      },
    },
    shadowLog: new ShadowLog({ get() {}, set() {} }),
    store: null,
  });
  if (armed) runner.consumerStates.set('gwa', Object.assign(makeConsumerState(), { programArmed: true }));
  return { runner, started, config };
}

test('Runner: Fernbedienung aus - liest den echten Zustand, startet nicht, auch mit Überschuss', async () => {
  const { runner, started } = makeRunner({ remote: 'Disabled' });
  await runner.tickCharger(at(19));
  assert.equal(started.length, 0);
  assert.match(runner.consumerCurrent[0].reason, /Fernbedienung nicht aktiv \(Disabled\)/);
});

test('Runner: Fernbedienung an, Tür zu, genug Überschuss - startet live über die Enum-Capability', async () => {
  const { runner, started } = makeRunner({ remote: 'Enabled', door: 'Closed', gridW: -2500 });
  await runner.tickCharger(at(19));
  assert.equal(started.length, 1);
  assert.deepEqual(started[0], {
    deviceId: 'gwa', capability: 'dishwasher_execute_command', value: 'START', live: true,
  });
  assert.equal(runner.consumerCurrent[0].isOn, true);
  // Zweiter Lauf am selben Tag: nicht nochmals
  await runner.tickCharger(at(19) + 60000);
  assert.equal(started.length, 1, 'kein zweiter Start am selben Tag');
});

test('Runner: Gerät "nicht erreichbar" (z. B. Cloud-Gerät gerade offline) blockiert die Automatik nicht', async () => {
  // Ein Geschirrspüler via Hersteller-App/Cloud meldet sich oft als "nicht verfügbar", solange er nicht aktiv
  // sendet - das ist normal, kein Fehler. Die Automatik (Ein-/Ausschalten) und der Status müssen trotzdem
  // funktionieren, sonst "hängt" das Widget scheinbar (Automatik-Schalter springt zurück, siehe Bugreport).
  const { runner, started } = makeRunner({ available: false, armed: false });
  await runner.tickCharger(at(19));
  assert.equal(started.length, 0);
  assert.notEqual(runner.consumerCurrent[0].reason, 'Gerät nicht erreichbar');
  assert.equal(runner.consumerCurrent[0].blocked, 'armed');
  assert.equal(runner.consumerCurrent[0].armed, false);
  runner.setProgramArmed('gwa', true);
  await runner.tickCharger(at(19) + 60000);
  assert.equal(runner.consumerCurrent[0].armed, false, 'Automatik war schaltbar (sonst gäbe es keinen Start), der Lauf hat sie beendet');
  assert.equal(started.length, 1, 'Fernbedienung/Tür kommen aus den letzten bekannten Werten, Start funktioniert trotzdem');
});

test('Runner: Tür offen - nicht starten', async () => {
  const { runner, started } = makeRunner({ door: 'Open' });
  await runner.tickCharger(at(19));
  assert.equal(started.length, 0);
  assert.match(runner.consumerCurrent[0].reason, /Tür offen \(Open\)/);
});

// ---------------------------------------------------------------- Status-Capability (frei wählbar je Gerät)

test('Status-Capability: blockiert nur, solange das Gerät wirklich läuft - keine Sperre für den Rest des Tages', () => {
  const p = normalizeProgram({
    stateCapability: 'measure_applianceState', stateIdleValue: 'Idle', minSurplusW: 100, startSustainS: 0, durationH: 1,
  });
  const st = { programArmed: true };
  const first = decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, stateValue: 'Idle', exportW: 5000, slots: [], nowMs: at(10), tz: TZ,
  });
  assert.equal(first.start, true);
  // Direkt danach meldet das Gerät "läuft" - die Status-Capability blockiert das unabhängig von der Abkühlpause.
  const running = decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, stateValue: 'Running', exportW: 5000, slots: [], nowMs: at(10) + 60000, tz: TZ,
  });
  assert.equal(running.start, false);
  assert.equal(running.blocked, 'state');
  assert.match(running.reason, /nicht bereit.*Running/);
  // Nach Ablauf der üblichen Dauer (1h) und wieder "Idle": ein ganz normaler, neuer Start ist möglich - der
  // Geschirrspüler darf am selben Tag mehrfach laufen, es gibt keine Tages-Sperre mehr.
  const again = decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, stateValue: 'Idle', exportW: 5000, slots: [], nowMs: at(10) + 3600000 + 1000, tz: TZ,
  });
  assert.equal(again.start, false, 'ohne erneutes Einschalten der Automatik kein zweiter Start');
  st.programArmed = true; st.armedAt = at(11);
  const rearmed = decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, stateValue: 'Idle', exportW: 5000, slots: [], nowMs: at(10) + 3600000 + 2000, tz: TZ,
  });
  assert.equal(rearmed.start, true, 'mehrfacher Start am selben Tag ist erlaubt: Abkühlpause um und Automatik wieder eingeschaltet');
});

test('Status-Capability: "bereit" erlaubt den normalen Ablauf, ohne Capability wird der Ist-Zustand nicht geprüft', () => {
  const p = normalizeProgram({
    stateCapability: 'measure_applianceState', stateIdleValue: 'Idle', minSurplusW: 100, startSustainS: 0,
  });
  const ready = decideProgram({
    cfg: p, st: { programArmed: true }, remoteValue: null, doorValue: null, stateValue: 'Idle', exportW: 5000, slots: [], nowMs: at(19), tz: TZ,
  });
  assert.equal(ready.start, true);
  const noCap = normalizeProgram({ minSurplusW: 100, startSustainS: 0 });
  const r = decideProgram({
    cfg: noCap, st: { programArmed: true }, remoteValue: null, doorValue: null, stateValue: 'Running', exportW: 5000, slots: [], nowMs: at(19), tz: TZ,
  });
  assert.equal(r.start, true, 'ohne gewählte Capability spielt der Ist-Zustand keine Rolle');
});

test('Nicht verfügbares Gerät: veralteter Status «Running» wird als aus/Ruhezustand erklärt, bleibt aber gesperrt', () => {
  const p = normalizeProgram({
    stateCapability: 'measure_applianceState', stateIdleValue: 'Ready To Start', minSurplusW: 100, startSustainS: 0,
  });
  const args = {
    cfg: p, remoteValue: null, doorValue: null, stateValue: 'Running', exportW: 5000, slots: [], nowMs: at(20), tz: TZ,
  };
  const off = decideProgram({ ...args, st: { programArmed: true, armedAt: at(19) }, deviceAvailable: false });
  assert.equal(off.start, false);
  assert.equal(off.blocked, 'state');
  assert.match(off.reason, /nicht verfügbar.*Ruhezustand.*Running/);
  const on = decideProgram({ ...args, st: { programArmed: true, armedAt: at(19) }, deviceAvailable: true });
  assert.match(on.reason, /nicht bereit \(Status: Running\)/);
  const unknown = decideProgram({ ...args, st: { programArmed: true, armedAt: at(19) } });
  assert.match(unknown.reason, /nicht bereit/, 'ohne Angabe gilt das Gerät als verfügbar');
  // Meldet es sich wieder bereit, startet es ganz normal
  const ready = decideProgram({ ...args, stateValue: 'Ready To Start', st: { programArmed: true, armedAt: at(19) }, deviceAvailable: true });
  assert.equal(ready.start, true);
});

test('Runner: liest die gewählte Status-Capability vom echten Gerät und sperrt, solange es läuft', async () => {
  const { runner, started } = makeRunner({ state: 'Running', stateIdleValue: 'Idle' });
  await runner.tickCharger(at(19));
  assert.equal(started.length, 0);
  assert.match(runner.consumerCurrent[0].reason, /nicht bereit \(Status: Running\)/);
});

test('Runner: Status "bereit" lässt den normalen Start zu', async () => {
  const { runner, started } = makeRunner({ state: 'Idle', stateIdleValue: 'Idle' });
  await runner.tickCharger(at(19));
  assert.equal(started.length, 1);
});

// ---------------------------------------------------------------- Manueller Start (Widget/Flow)

test('forceNow: startet sofort, auch ausserhalb des Zeitfensters und ohne PV, aber nicht ohne Fernbedienung', () => {
  const p = normalizeProgram({ remoteCapability: 'measure_remoteControl', remoteOkValue: 'Enabled' });
  const blocked = decideProgram({
    cfg: p, st: {}, remoteValue: 'Disabled', doorValue: null, exportW: 0, slots: [], nowMs: at(10), tz: TZ, forceNow: true,
  });
  assert.equal(blocked.start, false);
  assert.equal(blocked.blocked, 'remote');
  const st = {};
  const r = decideProgram({
    cfg: p, st, remoteValue: 'Enabled', doorValue: null, exportW: 0, slots: [], nowMs: at(10), tz: TZ, forceNow: true,
  });
  assert.equal(r.start, true);
  assert.match(r.reason, /Manuell gestartet/);
  assert.ok(st.programStartedAt);
});

test('forceNow: ignoriert die Abkühlpause - ein bewusster zweiter Klick zählt', () => {
  const p = normalizeProgram({ minSurplusW: 100, startSustainS: 0 });
  const st = { programArmed: true };
  decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 200, slots: [], nowMs: at(10), tz: TZ,
  });
  assert.ok(st.programStartedAt, 'automatisch schon gestartet');
  const r = decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 0, slots: [], nowMs: at(10) + 60000, tz: TZ, forceNow: true,
  });
  assert.equal(r.start, true, 'manueller Start geht trotzdem durch');
});

test('Runner: setProgramArmed schaltet die Automatik gezielt ein und aus (Widget/Flow)', async () => {
  const { runner, started } = makeRunner({ armed: false });
  await runner.tickCharger(at(19));
  assert.equal(started.length, 0, 'Automatik aus: kein automatischer Start trotz Überschuss');
  assert.equal(runner.consumerCurrent[0].blocked, 'armed');
  assert.equal(runner.consumerCurrent[0].armed, false);
  runner.setProgramArmed('gwa', true);
  await runner.tickCharger(at(19) + 60000);
  assert.equal(started.length, 1, 'nach bewusstem Einschalten startet die Automatik normal');
  assert.equal(runner.consumerCurrent[0].armed, false, 'und ist danach wieder aus (gilt für einen Lauf)');
});

test('Runner: forceProgramStart löst einen manuellen Start aus, unabhängig von der Automatik', async () => {
  const { runner, started } = makeRunner({ armed: false });
  await runner.forceProgramStart('gwa');
  await runner.tickCharger(at(10));
  assert.equal(started.length, 1, 'manueller Start geht auch bei ausgeschalteter Automatik durch');
  assert.equal(runner.consumerCurrent[0].blocked, null);
});

test('deadlineMs/blocked: die geplante Startzeit, auch beim Warten oder bei einer Sperre', () => {
  const p = normalizeProgram({ doorCapability: 'measure_doorState', doorOkValue: 'Closed' });
  const run = (st, doorValue) => decideProgram({
    cfg: p, st, remoteValue: null, doorValue, exportW: 0, slots: [], nowMs: at(10), tz: TZ,
  });
  const waiting = run({ programArmed: true, armedAt: at(10), startAt: at(15) }, 'Closed');
  assert.equal(waiting.deadlineMs, at(15));
  assert.equal(waiting.blocked, null);
  const doorOpen = run({ programArmed: true, armedAt: at(10), startAt: at(15) }, 'Open');
  assert.equal(doorOpen.blocked, 'door');
  assert.equal(doorOpen.deadlineMs, at(15));
  assert.equal(run({}, 'Open').deadlineMs, null, 'ohne Automatik keine Zeit');
});

test('Runner: «läuft» (isOn) nur innerhalb der üblichen Programmdauer, danach nicht mehr für immer an', async () => {
  const { runner } = makeRunner({ remote: 'Enabled', door: 'Closed', gridW: -2500 });
  await runner.tickCharger(at(19));
  assert.equal(runner.consumerCurrent[0].isOn, true);
  runner.inputs.chargerInputs = async () => ({
    gridW: 0, houseW: 300, pvW: 0, batterySoc: null, batteryW: 0, chargerRead: false, chargerConnected: false, chargerPowerW: 0, other: null,
  });
  await runner.tickCharger(at(19) + 4 * 3600000);
  assert.equal(runner.consumerCurrent[0].isOn, false, 'nach 4 h (Standarddauer 3 h) ist das Programm vorbei');
});

test('Fernbedienung und Tür: Gross-/Kleinschreibung des Gerätewerts spielt keine Rolle, ein falscher Wert sperrt weiterhin', () => {
  const p = normalizeProgram({
    remoteCapability: 'measure_remoteControl', remoteOkValue: 'Enabled', doorCapability: 'measure_doorState', doorOkValue: 'Closed',
  });
  const run = (remoteValue, doorValue) => decideProgram({
    cfg: p, st: {}, remoteValue, doorValue, exportW: 5000, slots: [], nowMs: at(19), tz: TZ,
  });
  assert.notEqual(run('ENABLED', 'CLOSED').blocked, 'remote');
  assert.notEqual(run(' enabled ', 'closed').blocked, 'door');
  assert.equal(run('Disabled', 'Closed').blocked, 'remote');
  assert.equal(run('Enabled', 'Open').blocked, 'door');
});

/** Feste «jetzt»-Uhrzeit für Tests, die Date.now() des Runners (Einschaltzeit der Automatik) verwenden: nie von der echten Tageszeit abhängig. */
async function withFixedNow(ms, fn) {
  const real = Date.now;
  Date.now = () => ms;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}

test('Runner: setProgramArmed merkt die gewählte Zeit (oder die Suchstunden 1 bis 12); Ausschalten räumt auf', () => withFixedNow(at(19) + 5000, async () => {
  const { runner } = makeRunner({ armed: false, gridW: 0 });
  await runner.tickCharger(at(19));
  runner.setProgramArmed('gwa', true, null, at(23));
  const st = runner.consumerStates.get('gwa');
  assert.equal(st.programArmed, true);
  assert.equal(st.startAt, at(23));
  await runner.tickCharger(at(19) + 5000);
  const row = runner.consumerCurrent[0];
  assert.equal(row.armed, true);
  assert.equal(row.startAt, at(23));
  assert.equal(row.deadlineMs, at(23));
  runner.setProgramArmed('gwa', true, 99);
  assert.equal(st.armWaitH, 12, 'auf 12 h begrenzt');
  assert.equal(st.startAt, null, 'ohne Zeit: die App wählt beim nächsten Lauf');
  runner.setProgramArmed('gwa', false);
  assert.equal(st.programArmed, false);
  assert.equal(st.armedAt, null);
  assert.equal(st.startAt, null);
}));

test('Runner: läuft die Automatik ohne Start ab, wird der Rückruf «Automatik abgelaufen» einmal aufgerufen und der Startversuch bleibt aus', () => withFixedNow(at(19), async () => {
  const { runner, started } = makeRunner({
    armed: false, gridW: 0, state: 'Running', stateIdleValue: 'Ready to Start',
  });
  const expired = [];
  runner.onProgramExpired = (e) => expired.push(e);
  runner.setProgramArmed('gwa', true, 2);
  const st = runner.consumerStates.get('gwa');
  const t = st.armedAt + 2 * 3600000 + 3600000 + 60000; // Wartezeit plus Nachfrist vorbei
  await runner.tickCharger(t);
  await runner.tickCharger(t + 30000);
  assert.equal(started.length, 0);
  assert.equal(expired.length, 1, 'genau einmal');
  assert.equal(expired[0].name, 'Geschirrspüler');
  assert.match(expired[0].reason, /Automatik abgelaufen/);
  assert.equal(st.programArmed, false);
}));

test('Runner: Fernbedienung und Tür als eigene Angabe (auch wenn der Status zuerst abweist); unbekannt ist null; ohne Capability nichts', async () => {
  // Maschine aus (Status «Off»), Fernbedienung aus, Tür offen: der Grund nennt den Status, die Angaben zeigen alle drei Punkte
  const a = makeRunner({
    remote: 'Disabled', door: 'Open', state: 'Off', stateIdleValue: 'Ready to Start',
  });
  await a.runner.tickCharger(at(19));
  const row = a.runner.consumerCurrent[0];
  assert.equal(row.blocked, 'state');
  assert.deepEqual(row.remote, { value: 'Disabled', ok: false });
  assert.deepEqual(row.door, { value: 'Open', ok: false });
  // alles in Ordnung
  const b = makeRunner({ remote: 'Enabled', door: 'Closed' });
  await b.runner.tickCharger(at(19));
  assert.deepEqual(b.runner.consumerCurrent[0].remote, { value: 'Enabled', ok: true });
  // Wert nicht lesbar
  const c = makeRunner({ remote: null, door: 'Closed' });
  await c.runner.tickCharger(at(19));
  assert.deepEqual(c.runner.consumerCurrent[0].remote, { value: null, ok: null });
});

test('Status «Ready To Start» (Gerät) gilt als bereit, auch wenn «Ready to Start» eingestellt ist; andere Werte weiterhin nicht', () => {
  const p = normalizeProgram({
    enabled: true, remoteCapability: 'measure_remoteControl', stateCapability: 'measure_applianceState', stateIdleValue: 'Ready to Start', windowFrom: '00:00', maxWaitH: 4, minSurplusW: 100, startSustainS: 0,
  });
  const run = (stateValue) => decideProgram({
    cfg: p, st: { programArmed: true }, remoteValue: 'Enabled', doorValue: null, stateValue, exportW: 3000, slots: [], nowMs: at(19),
  });
  assert.notEqual(run('Ready To Start').blocked, 'state');
  assert.notEqual(run('  ready to start ').blocked, 'state');
  assert.equal(run('Off').blocked, 'state');
  assert.equal(run(null).blocked, 'state');
});

test('Läuft das Gerät bei eingeschalteter Automatik plötzlich (von Hand gestartet), geht die Automatik aus und startet später nicht noch einmal', () => {
  const p = normalizeProgram({
    maxWaitH: 6, durationH: 3, stateCapability: 'measure_applianceState', stateIdleValue: 'Ready to Start', windowFrom: '18:00',
  });
  const st = { programArmed: true, armedAt: at(13, 15), armWaitH: 6 };
  const all = slots(at(18), at(18) + 12 * 3600000, () => 20);
  const ready = decideProgram({
    cfg: p, st, stateValue: 'Ready to Start', remoteValue: null, doorValue: null, exportW: 0, slots: all, nowMs: at(16), tz: TZ,
  });
  assert.equal(ready.start, false);
  assert.equal(st.programArmed, true, 'bereit gesehen: Automatik bleibt an und wartet');
  const running = decideProgram({
    cfg: p, st, stateValue: 'Running', remoteValue: null, doorValue: null, exportW: 0, slots: all, nowMs: at(18, 10), tz: TZ,
  });
  assert.equal(running.start, false);
  assert.equal(running.disarmed, true, 'meldet die Abschaltung (Protokoll, Auslöser «Automatik abgelaufen»)');
  assert.match(running.reason, /läuft schon.*Automatik ausgeschaltet/);
  assert.equal(st.programArmed, false);
  assert.equal(st.armedAt, null);
  // Maschine ist fertig, ausgeräumt, Tür zu: bereit. Ohne Automatik kein Start, auch nicht zum alten Fristende.
  const later = decideProgram({
    cfg: p, st, stateValue: 'Ready to Start', remoteValue: null, doorValue: null, exportW: 0, slots: all, nowMs: at(24, 5), tz: TZ,
  });
  assert.equal(later.start, false);
  assert.equal(later.blocked, 'armed');
});

test('Andere Nicht-bereit-Zustände (z. B. Off) schalten die Automatik nicht aus', () => {
  const p = normalizeProgram({ stateCapability: 'measure_applianceState', stateIdleValue: 'Ready to Start' });
  const st = { programArmed: true, armedAt: at(20), armWaitH: 6 };
  const r = decideProgram({
    cfg: p, st, stateValue: 'Off', remoteValue: null, doorValue: null, exportW: 0, slots: [], nowMs: at(21), tz: TZ,
  });
  assert.equal(r.start, false);
  assert.equal(r.blocked, 'state');
  assert.equal(st.programArmed, true, 'Automatik bleibt: das Gerät kann noch eingeschaltet werden');
  assert.ok(!r.disarmed);
});

test('Lief das Gerät schon beim Einschalten der Automatik (nie bereit gesehen), bleibt die Automatik an und wartet', () => {
  const p = normalizeProgram({ stateCapability: 'measure_applianceState', stateIdleValue: 'Ready to Start' });
  const st = { programArmed: true, armedAt: at(20), armWaitH: 6 };
  const r = decideProgram({
    cfg: p, st, stateValue: 'Running', remoteValue: null, doorValue: null, exportW: 0, slots: [], nowMs: at(21), tz: TZ,
  });
  assert.equal(r.blocked, 'state');
  assert.equal(st.programArmed, true);
  assert.ok(!r.disarmed);
});

test('Ohne Angabe sucht die Automatik in den nächsten 12 Stunden (mittags einschalten, günstig am Nachmittag)', () => {
  const p = normalizeProgram({});
  const all = slots(at(13), at(24), (t) => (t >= at(15) && t < at(18) ? 10 : 30));
  const st = { programArmed: true, armedAt: at(13, 15) };
  const r = decideProgram({
    cfg: p, st, remoteValue: null, doorValue: null, exportW: 0, slots: all, nowMs: at(13, 15), tz: TZ,
  });
  assert.equal(r.start, false);
  assert.equal(r.deadlineMs, at(15));
});

