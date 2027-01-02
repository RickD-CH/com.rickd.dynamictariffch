'use strict';

const { chargeModeOf } = require('./ems/DeviceState');
const { localParts, localDateKey, addLocalDays } = require('./time');
const { startOptions } = require('./ems/planner/program');
const { hourly } = require('./ems/planner/gridOutlook');

const QUARTER_MS = 15 * 60 * 1000;

/** Ziel schon erreicht: die Planung würde einen Start von Hand sofort abweisen, also gibt es keinen Knopf. */
function warmEnough(cur) {
  return !!cur && Number.isFinite(cur.tempWW) && Number.isFinite(cur.target) && cur.tempWW >= cur.target;
}

/** Knopf im Widget: dieselbe Grenze wie beim automatischen Start («Nur starten unter», 0 = immer). Ohne Messwert bleibt er möglich. */
function coldEnough(cur, below) {
  return !(Number(below) > 0) || !cur || !Number.isFinite(cur.tempWW) || cur.tempWW < Number(below);
}

function hm(ms, tz) {
  const p = localParts(new Date(ms), tz);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

const round1 = (v) => Math.round(v * 10) / 10;
const PV_MIN_SCALE_KW = 1;

/**
 * Gelöschte Geräte, Capabilities und Flows (siehe ems/refCheck.js) in der Form fürs Widget. null = alles in Ordnung (oder noch nicht geprüft).
 */
function refsView(rc) {
  const list = rc && Array.isArray(rc.issues) ? rc.issues : [];
  if (!list.length) return null;
  return {
    critical: list.filter((i) => i.critical).length,
    issues: list.map((i) => ({
      area: i.area, field: i.field, problem: i.problem, name: i.name || '', caps: i.caps || null, critical: !!i.critical,
    })),
  };
}

/**
 * Daten für das Widget «Plan»: die nächsten 24 Stunden ab der laufenden Viertelstunde mit Preis, Solarprognose,
 * geplantem Batteriemodus und Ladezeiten der Wallbox, dazu der Zustand jetzt.
 * @param {object} p { plan (EmsController.getPlan), shadow (EmsController.getShadow), tz, nowMs, hours }
 */
function planWidget({
  plan, shadow, tz, nowMs = Date.now(), hours = 24, refCheck = null,
}) {
  const sh = shadow || {};
  if (!sh.deviceExists) return { ems: false };
  const cfg = sh.config || {};
  const out = {
    ems: true,
    enabled: cfg.enabled === true,
    silent: cfg.silent !== false,
    hasBattery: !!(cfg.battery && cfg.battery.deviceId),
    hasCharger: !!(cfg.charger && cfg.charger.enabled && cfg.charger.id),
    slots: [],
    ticks: [],
    refs: refsView(refCheck),
  };
  const nowQ = Math.floor(nowMs / QUARTER_MS) * QUARTER_MS;
  const end = nowQ + hours * 3600 * 1000;
  for (const day of (plan && plan.days) || []) {
    const bat = (day.rows || []).find((r) => r.kind === 'battery');
    const chg = (day.rows || []).find((r) => r.kind === 'charger');
    day.slots.forEach((s, i) => {
      if (s.t < nowQ || s.t >= end) return;
      const b = bat ? bat.cells[i] : null;
      const c = chg ? chg.cells[i] : null;
      const carOn = !!(c && (c.state === 'solar_ev' || c.state === 'instant_ev'));
      out.slots.push({
        t: s.t,
        time: hm(s.t, tz),
        price: s.price,
        level: s.level,
        pvKw: s.pvKw,
        bat: b ? b.state : null,
        car: carOn,
      });
    });
  }
  out.slots.sort((a, b) => a.t - b.t);
  // die laufende Viertelstunde (vorderster Balken), damit das Widget «jetzt» markieren kann
  out.nowIdx = out.slots.length && out.slots[0].t === nowQ ? 0 : -1;
  const todayKey = localDateKey(new Date(nowMs), tz);
  out.slots.forEach((s, i) => {
    const lp = localParts(new Date(s.t), tz);
    if (lp.minute === 0 && lp.hour % 3 === 0) out.ticks.push({ i, label: String(lp.hour) });
    s.tomorrow = localDateKey(new Date(s.t), tz) !== todayKey;
  });

  const prices = out.slots.map((s) => s.price).filter((v) => typeof v === 'number');
  out.min = prices.length ? Math.min(...prices) : null;
  out.max = prices.length ? Math.max(...prices) : null;
  const pv = out.slots.map((s) => s.pvKw).filter((v) => typeof v === 'number');
  const pvPeak = pv.length ? Math.max(...pv) : 0;
  out.pvMaxKw = pv.length ? round1(pvPeak) : null;
  // Zeichenmassstab ungerundet (sonst läuft die Kurve oben hinaus), mindestens PV_MIN_SCALE_KW, damit ein trüber Tag flach bleibt
  out.pvScaleKw = pvPeak > 0 ? Math.max(pvPeak, PV_MIN_SCALE_KW) : null;
  out.pvKwh = pv.length ? round1(pv.reduce((a, b) => a + b * 0.25, 0)) : null;

  // Zustand jetzt
  const cur = sh.current || {};
  const mine = cur.mine || null;
  out.battery = out.hasBattery && mine ? {
    mode: mine.mode || null,
    reason: mine.reason || '',
    soc: Number.isFinite(cur.soc) ? Math.round(cur.soc) : null,
  } : null;
  const ch = sh.charger && sh.charger.current && sh.charger.current.mine ? sh.charger.current.mine : null;
  const firstCar = out.slots.findIndex((s) => s.car);
  let carWindow = null;
  if (firstCar >= 0) {
    let j = firstCar;
    while (j + 1 < out.slots.length && out.slots[j + 1].car) j += 1;
    carWindow = { from: out.slots[firstCar].time, to: hm(out.slots[j].t + QUARTER_MS, tz), now: firstCar === 0 };
  }
  // angesteckt? (false = der Plan zeigt Ladezeiten, geladen wird aber erst, wenn das Auto da ist; null = unbekannt)
  const cc = sh.charger && sh.charger.current ? sh.charger.current.connected : undefined;
  out.charger = out.hasCharger ? {
    mode: ch ? ch.mode : null, reason: ch ? ch.reason || '' : '', window: carWindow, connected: typeof cc === 'boolean' ? cc : null,
  } : null;
  const first = out.slots[0] ? out.slots[0].price : null;
  out.price = typeof cur.price === 'number' ? cur.price : first;
  return out;
}

/** Tagesspitze der höchsten Phase fortschreiben (neuer Tag beginnt bei null). */
function stepFusePeak(peak, cur, tz) {
  if (!cur || !Number.isFinite(cur.maxA) || !Number.isFinite(cur.at)) return peak || null;
  const day = localDateKey(new Date(cur.at), tz);
  const base = peak && peak.day === day ? peak : null;
  // erst ab 0.5 A mehr eine neue Spitze (wenige Schreibvorgänge, wenn der Strom langsam steigt)
  if (base && base.a + 0.5 > Math.abs(cur.maxA)) return base;
  return {
    day, a: round1(Math.abs(cur.maxA)), phase: Number.isInteger(cur.phase) ? cur.phase : null, at: cur.at,
  };
}

/**
 * Daten für das Widget «Hausanschluss»: höchste Phase, Grenze, die drei Phasen mit kW, Drosselung, Abgeschaltetes
 * und die Tagesspitze.
 */
/** Ausblick Hausanschluss fürs Widget und die Einstellungen: Urteil, Spitze und Beteiligte, plus Stundenwerte für die Grafik. */
function outlookView(o, tz) {
  if (!o || o.status === 'unknown' || !o.peak) return null;
  return {
    status: o.status,
    limitKw: o.limitKw,
    baseLearned: o.baseLearned !== false,
    peak: {
      kw: o.peak.gridKw, pct: o.peak.pct, time: hm(o.peak.t, tz), parts: o.peak.parts, baseKw: o.peak.baseKw, pvKw: o.peak.pvKw,
    },
    hours: hourly(o).map((h) => ({ time: hm(h.t, tz), kw: h.gridKw, pct: h.pct, parts: h.parts.map((p) => p.name) })),
  };
}

function fuseWidget({
  shadow, peak, tz, nowMs = Date.now(), outlook = null, active = true,
}) {
  const sh = shadow || {};
  if (!sh.deviceExists) return { ems: false };
  const cfg = sh.config || {};
  const f = cfg.fuse || {};
  const cur = sh.fuse || null;
  const out = {
    ems: true, enabled: f.enabled === true, silent: cfg.silent !== false,
  };
  if (!out.enabled) return out;
  // EMS aus: die Beobachtung steht, die letzten Werte wären sonst stundenlang als aktuell zu sehen
  if (active === false) { out.active = false; return out; }
  const kw = (a) => round1((Math.abs(a) * 230) / 1000);
  const phases = (cur && Array.isArray(cur.phasesA) ? cur.phasesA : []).map((v) => (Number.isFinite(v) ? {
    a: round1(Math.abs(v)), kw: kw(v),
  } : null));
  out.limitA = cur && Number.isFinite(cur.limitA) ? cur.limitA : null;
  out.maxA = cur && Number.isFinite(cur.maxA) ? round1(Math.abs(cur.maxA)) : null;
  out.phases = phases;
  out.totalKw = phases.some((p) => p) ? round1(phases.reduce((a, p) => a + (p ? p.kw : 0), 0)) : null;
  out.over = !!(cur && cur.over);
  out.live = !!(cur && cur.live);
  const maxAmps = cfg.charger && Number.isFinite(cfg.charger.maxAmps) ? cfg.charger.maxAmps : null;
  out.capAmps = cur && Number.isFinite(cur.capAmps) && cfg.charger && cfg.charger.id && (maxAmps === null || cur.capAmps < maxAmps) ? cur.capAmps : null;
  out.shed = cur && Array.isArray(cur.shed) ? cur.shed : [];
  out.error = cur ? cur.error || null : 'wait';
  out.ageS = cur && Number.isFinite(cur.at) ? Math.max(0, Math.round((nowMs - cur.at) / 1000)) : null;
  const today = localDateKey(new Date(nowMs), tz);
  out.peak = peak && peak.day === today ? { a: peak.a, phase: peak.phase, time: hm(peak.at, tz) } : null;
  out.outlook = outlookView(outlook, tz);
  return out;
}

/** Laufender Ladevorgang für die Widgets: seit wann, Menge, Solaranteil, Netzkosten. */
function runView(cur, tz, nowMs) {
  if (!cur || !(cur.kwh > 0)) return null;
  const day = localDateKey(new Date(cur.start), tz);
  const today = day === localDateKey(new Date(nowMs), tz);
  return {
    since: today ? hm(cur.start, tz) : `${day.slice(8)}.${day.slice(5, 7)}. ${hm(cur.start, tz)}`, // Vorgang über Tage: mit Datum
    today,
    kwh: Math.round(cur.kwh * 10) / 10,
    solarPct: cur.solarPct,
    chf: cur.chf,
    partial: cur.noPrice >= 0.05,
  };
}

/** Das E-Auto für das Widget «Verbraucher»; null ohne gewählte Wallbox. */
function carView(cfg, sh, tz, nowMs) {
  if (!cfg || !cfg.charger || !cfg.charger.id) return null;
  const car = sh.car || {};
  const ch = (sh.charger && sh.charger.current && sh.charger.current.mine) || {};
  const chCur = (sh.charger && sh.charger.current) || {};
  const shareInfo = sh.shareInfo || {};
  const sharePct = Number.isFinite(shareInfo.pct) ? shareInfo.pct : null;
  const starts = Array.isArray(car.starts) ? car.starts : [];
  const view = {
    soc: Number.isFinite(car.soc) ? Math.round(car.soc) : null,
    connected: car.connected === true,
    targetSoc: car.departure && !car.byEnergy ? car.departure.soc : null, // ohne Ladestand gilt die Energie (needKwh), nicht der Ziel-Ladestand
    departureDate: car.departure ? car.departure.date : null,
    departureTime: car.departure ? car.departure.time : null,
    // von der Prognose-Sperre zurückgehalten: das Auto bekommt im Moment nichts
    sharePct: shareInfo.rest === true ? null : (shareInfo.held === true ? 0 : sharePct), // lädt es nur mit dem Rest, stimmt kein Anteil
    state: car.state || null,
    reason: car.reason || ch.reason || '',
    needKwh: Number.isFinite(car.needKwh) ? car.needKwh : null,
    window: starts.length ? { from: hm(starts[0], tz), to: hm(starts[starts.length - 1] + QUARTER_MS, tz) } : null,
    chargeMode: chargeModeOf(cfg),
    carReady: !!(cfg.car && (cfg.car.deviceId || cfg.car.fallbackKwh > 0)),
    live: cfg.charger.live === true && cfg.silent !== true,
    // Schnellschalter im Widget (nur mit eingerichtetem Auto): «Morgen nicht laden» = Eintrag für morgen mit Laden aus
    controls: cfg.car && (cfg.car.deviceId || cfg.car.fallbackKwh > 0) ? (() => {
      const sc = cfg.car.schedule || {};
      const tomorrow = localDateKey(addLocalDays(new Date(nowMs), 1, tz), tz);
      return { tomorrowOff: !!(sc.override && sc.override.date === tomorrow && sc.override.on === false) };
    })() : null,
  };
  const powerW = Number.isFinite(chCur.chargerPowerW) ? chCur.chargerPowerW : null;
  const charging = powerW !== null && powerW > 300;
  view.powerKw = charging ? Math.round(powerW / 100) / 10 : null;
  view.amps = charging && Number.isFinite(chCur.targetAmps) && chCur.targetAmps > 0 ? chCur.targetAmps : null;
  view.phases = charging && chCur.chargerPhases ? chCur.chargerPhases : null;
  view.warning = chCur.warning || null;
  view.run = runView(sh.chargeLog && sh.chargeLog.current, tz, nowMs);
  const month = sh.chargeLog && sh.chargeLog.month;
  view.month = month && month.count ? {
    count: month.count, kwh: month.kwh, solarPct: month.solarPct, chf: month.chf, partial: month.noPrice >= 0.05,
  } : null;
  return view;
}

/**
 * Daten für das Widget «Verbraucher»: E-Auto/Wallbox oben (reicher Status), darunter alle aktivierten
 * Verbraucher mit Status und - nur beim Typ «Programm starten» - den Angaben fürs manuelle Starten.
 * @param {object} p { shadow (EmsController.getShadow), consumerCurrent (runner.consumerCurrent), tz }
 */
function consumersWidget({
  shadow, consumerCurrent, tz = 'Europe/Zurich', nowMs = Date.now(), refCheck = null, slots = [],
}) {
  const sh = shadow || {};
  if (!sh.deviceExists) return { ems: false };
  const cfg = sh.config || {};
  const out = {
    ems: true, silent: cfg.silent !== false, car: null, sgready: null, dhw: null, consumers: [], refs: refsView(refCheck),
  };
  // Block erscheint, sobald das Modul eingerichtet ist (auch ausgeschaltet, damit es im Widget eingeschaltet werden kann)
  const sg = cfg.sgready;
  const sgSetUp = !!sg && (sg.enabled || !!(sg.recommendRelay && sg.recommendRelay.deviceId) || !!(sg.flowNormal && sg.flowNormal.id) || !!(sg.flowBoost && sg.flowBoost.id) || sg.output === 'flows' || !!sg.sensorId);
  if (sgSetUp) {
    const cur = sg.enabled ? (sh.sgready || null) : null;
    out.sgready = {
      enabled: sg.enabled === true,
      state: cur ? cur.state : null,
      reason: cur ? cur.reason : '',
      tempWW: cur && Number.isFinite(cur.tempWW) ? Math.round(cur.tempWW * 10) / 10 : null,
      targetTemp: cur && Number.isFinite(cur.target) ? Math.round(cur.target * 10) / 10 : sg.targetTemp,
      untilHm: cur && Number.isFinite(cur.deadlineMs) ? hm(cur.deadlineMs, tz) : null,
      live: sg.live === true && cfg.silent !== true,
      reported: cur && cur.reported ? String(cur.reported) : null,
      // Die Wärmepumpe meldet Empfehlung/Zwang, obwohl wir nichts geschaltet haben (z. B. der bisherige Flow)
      external: !!(cur && (cur.reportedState === 'boost' || cur.reportedState === 'forced') && cur.state === 'off'),
      mismatch: !!(cur && cur.mismatch),
      paused: !!(cur && cur.paused),
    };
  }
  const dh = cfg.dhw;
  const dhSetUp = !!dh && (dh.enabled || !!(dh.flowOn && dh.flowOn.id) || !!(dh.device && dh.device.deviceId) || dh.output === 'trigger' || !!dh.sensorId);
  if (dhSetUp) {
    const cur = dh.enabled ? (sh.dhw || null) : null;
    out.dhw = {
      enabled: dh.enabled === true,
      known: !!cur,
      delayUntilHm: cur && cur.delay && cur.delay.active && Number.isFinite(cur.delay.releaseAt) ? hm(cur.delay.releaseAt, tz) : null,
      targetTemp: cur && Number.isFinite(cur.target) ? Math.round(cur.target * 10) / 10 : dh.targetTemp,
      on: !!(cur && cur.on),
      reason: cur ? cur.reason : '',
      tempWW: cur && Number.isFinite(cur.tempWW) ? Math.round(cur.tempWW * 10) / 10 : null,
      untilHm: cur && Number.isFinite(cur.deadlineMs) ? hm(cur.deadlineMs, tz) : null,
      live: dh.live === true && cfg.silent !== true,
      paused: !!(cur && cur.paused),
      // Soll nach dem Programm nicht zurück (Gerät meldet noch den Programm-Soll): Warnung im Widget
      setpointWarn: cur && cur.setpointCheck && ['retry', 'failed'].includes(cur.setpointCheck.state) ? { expected: cur.setpointCheck.expected, actual: cur.setpointCheck.actual, state: cur.setpointCheck.state } : null,
      heating: cur && typeof cur.heating === 'boolean' ? cur.heating : null,
      canStart: dh.enabled === true && dh.live === true && cfg.silent !== true && !(cur && cur.paused) && !!cur && cur.on !== true && !warmEnough(cur) && coldEnough(cur, dh.belowTemp) && !(cur && cur.heating === true) && !(sh.sgready && sh.sgready.state && sh.sgready.state !== 'off'),
    };
  }
  out.car = carView(cfg, sh, tz, nowMs);
  for (const c of (cfg.consumers || [])) {
    if (!c.enabled) continue;
    const cur = (consumerCurrent || []).find((x) => x.id === c.id) || {};
    const isProgram = c.mode === 'program';
    let icon = 'plug';
    if (c.type === 'dehumidifier') icon = 'dehumidifier'; else if (isProgram) icon = 'dishwasher';
    out.consumers.push({
      id: c.id,
      name: c.name,
      icon: c.icon || icon,
      isProgram,
      reason: cur.reason || '',
      blocked: cur.blocked || null,
      // Fernbedienung und Tür des Geräts: { value, ok } (ok null = unbekannt), nur bei Programm-Verbrauchern mit gewählter Capability
      remote: isProgram && cur.remote ? cur.remote : null,
      door: isProgram && cur.door ? cur.door : null,
      startedAt: Number.isFinite(cur.startedAt) ? cur.startedAt : null,
      startedAtHm: Number.isFinite(cur.startedAt) ? hm(cur.startedAt, tz) : null,
      // «zuletzt gestartet» bleibt über Mitternacht erhalten (Abkühlpause): «heute» nur, wenn es wirklich heute war
      startedToday: Number.isFinite(cur.startedAt) && localDateKey(new Date(cur.startedAt), tz) === localDateKey(new Date(nowMs), tz),
      durationH: isProgram ? c.program.durationH : null,
      armed: isProgram ? !!cur.armed : null,
      // Geplante Startzeit (Automatik an) und die wählbaren vollen Stunden mit Ø-Preis über die Programmdauer
      startAt: isProgram && Number.isFinite(cur.startAt) ? cur.startAt : null,
      startHm: isProgram && Number.isFinite(cur.startAt) ? hm(cur.startAt, tz) : null,
      times: isProgram ? startOptions(slots, nowMs, c.program.durationH).map((o) => ({
        at: o.start, hm: hm(o.start, tz), rp: o.avg === null ? null : Math.round(o.avg * 10) / 10, best: o.best,
      })) : null,
      live: c.live === true && cfg.silent !== true,
    });
  }
  return out;
}

const PROTOCOL_PER_KIND = 40;
const CHARGING_MODES = ['solar_ev', 'instant_ev', 'price_ev'];
// Wartezustände der Wallbox: ohne angestecktes Auto (oder ohne Angabe, z. B. ältere Einträge) sagen sie nichts aus und stehen nicht im Protokoll
const WAITING_MODES = ['idle', 'holding', 'battery_priority'];

/**
 * Gleiche Fehler hintereinander (im selben Bereich bzw. Gerät und am selben Tag) zu einer Zeile zusammenfassen: `n` = Anzahl, `since` = Uhrzeit des
 * ersten. Ein anderer Eintrag des Bereichs dazwischen beginnt eine neue Zeile. `rows` neueste zuerst; `bad` kennzeichnet jeden Fehler.
 */
function mergeErrors(rows, tz) {
  const out = [];
  const latest = {};
  for (const r of rows) {
    r.bad = r.bad === true || r.error === true;
    const first = Number.isFinite(r.sinceTs) ? r.sinceTs : r.ts;
    delete r.sinceTs;
    r.n = r.n || 1;
    // Begann die Serie an einem anderen Tag, gehört das Datum dazu
    const sinceText = () => {
      if (localDateKey(new Date(first), tz) === localDateKey(new Date(r.ts), tz)) return hm(first, tz);
      const lp = localParts(new Date(first), tz);
      return `${String(lp.day).padStart(2, '0')}.${String(lp.month).padStart(2, '0')}. ${hm(first, tz)}`;
    };
    r.since = r.n > 1 ? sinceText() : null;
    const area = `${r.kind}|${r.dev || ''}`;
    const p = latest[area];
    if (r.bad && p && p.bad && p.code === r.code && p.text === r.text && p.day === r.day && (r.code !== 'switch' || p.reason === r.reason)) {
      p.n += r.n;
      p.since = sinceText();
      continue;
    }
    latest[area] = r;
    out.push(r);
  }
  return out;
}

/**
 * Daten für das Widget «Protokoll»: die Ereignisse der Verbraucher, der Batterie, des Warmwassers/SG-Ready, des Hausanschlusses und der Wallbox
 * als eine Liste (neueste zuerst), je Bereich höchstens 40. Die Zeilen tragen nur Kennungen (code) und Werte, die Beschriftung macht das Widget
 * in der Sprache des Nutzers. Der Grund (reason) kommt wie in den Einstellungen so von der Planung.
 * Gleiche Regeln wie das Protokoll in den Einstellungen: Wiederholungen der Batterie und Wechsel zwischen Warte-Zuständen der Wallbox sind keine
 * eigenen Einträge.
 * @param {object} p { cfg, consumerEvents, batteryEvents, hwEvents, fuseEvents, sunEvents, switchEvents (fertige Zeilen aus SwitchLog.switchRows), chargerEvents, chargeSessions (Ladeprotokoll), tz, nowMs }
 */
function protocolWidget({
  cfg, consumerEvents, batteryEvents, hwEvents, fuseEvents, sunEvents, switchEvents, chargerEvents, chargeSessions, tz = 'Europe/Zurich', nowMs = Date.now(),
}) {
  const c = cfg;
  if (!c) return { ems: false };
  const silent = c.silent !== false;
  const consumers = Array.isArray(c.consumers) ? c.consumers : [];
  const todayKey = localDateKey(new Date(nowMs), tz);
  const yesterdayKey = localDateKey(addLocalDays(new Date(nowMs), -1, tz), tz);
  const rows = [];
  const dayOf = (key, lp) => {
    if (key === todayKey) return 0;
    if (key === yesterdayKey) return 1;
    return `${String(lp.day).padStart(2, '0')}.${String(lp.month).padStart(2, '0')}.`;
  };
  const push = (kind, e, extra) => {
    const key = localDateKey(new Date(e.ts), tz);
    const lp = localParts(new Date(e.ts), tz);
    rows.push({
      ts: e.ts,
      time: hm(e.ts, tz),
      day: dayOf(key, lp),
      kind,
      sim: e.live !== true && !silent,
      reason: typeof e.reason === 'string' ? e.reason : '',
      ...extra,
    });
  };
  const consumerIcon = (e) => {
    const f = consumers.find((x) => x.id === e.id || x.name === e.name);
    if (!f) return 'plug';
    if (f.icon) return f.icon;
    if (f.type === 'dehumidifier') return 'dehumidifier';
    return f.mode === 'program' ? 'dishwasher' : 'plug';
  };

  for (const e of consumerEvents || []) {
    if (!e || !Number.isFinite(e.ts)) continue;
    push('cons', e, {
      icon: consumerIcon(e), dev: e.name || '', code: `cons.${['program', 'on'].includes(e.cmd) ? e.cmd : 'off'}`, cmd: true,
    });
  }
  let prevBat = null;
  for (const e of (batteryEvents || []).filter((x) => x && Number.isFinite(x.ts)).sort((a, b) => a.ts - b.ts)) {
    const follow = e.follow === 'deviates' || e.follow === 'ok' ? e.follow : null; // Wirkungsprüfung, kein Befehl
    const locked = e.locked === true && !follow;
    const key = `${e.mode}|${locked}|${!!e.live}|${follow || ''}`;
    if (key === prevBat && !e.error) continue;
    if (!e.error) prevBat = key; // ein Fehler hat nichts geschaltet: der Erfolg danach ist ein eigener Eintrag
    push('bat', e, {
      icon: 'battery',
      code: follow ? (follow === 'deviates' ? 'bat.follow' : 'bat.follow_ok') : `bat.${e.mode === 'charge' || e.mode === 'hold' ? e.mode : (locked ? 'locked' : 'normal')}`,
      cmd: !follow,
      error: !!e.error || follow === 'deviates',
      ...(e.error ? { reason: [e.reason, e.error].filter(Boolean).join(' · ') } : {}),
    });
  }
  const num = (v) => (Number.isFinite(v) ? v : null);
  for (const e of hwEvents || []) {
    if (!e || !Number.isFinite(e.ts)) continue;
    let code = e.state === 'off' ? 'hw.dhw_off' : 'hw.dhw_on';
    if (e.src === 'delay') code = ['start', 'end', 'back', 'retry'].includes(e.state) ? `hw.delay_${e.state}` : 'hw.delay_error';
    else if (e.src === 'sg') code = { boost: 'hw.sg_on', forced: 'hw.sg_forced' }[e.state] || 'hw.sg_off';
    push('hw', e, {
      icon: 'heatpump', code, cmd: true, bad: code === 'hw.delay_error', temp: e.state !== 'off' ? num(e.temp) : null, target: e.state !== 'off' ? num(e.target) : null, minutes: e.state === 'off' ? num(e.minutes) : null,
    });
  }
  for (const e of fuseEvents || []) {
    if (!e || !Number.isFinite(e.ts)) continue;
    const action = ['over', 'shed', 'throttle', 'throttle_end'].includes(e.action) ? e.action : 'release';
    push('fuse', e, {
      icon: 'bolt', code: action === 'shed' && e.error ? 'fuse.shed_fail' : `fuse.${action}`, cmd: action !== 'over', dev: e.name || '', amps: num(e.capAmps), phase: e.phase || null, maxA: num(e.maxA), error: !!e.error,
    });
  }
  for (const e of sunEvents || []) {
    if (!e || !Number.isFinite(e.ts) || !Number.isFinite(e.ratio)) continue;
    push('pv', { ...e, live: true }, {
      icon: 'sun', code: 'pv.nowcast', cmd: false, pct: Math.round(e.ratio * 100), restBase: num(e.restBase), restNow: num(e.restNow),
    });
  }
  const hasCharger = !!(c.charger && c.charger.id);
  const hasCar = !!(c.car && c.car.deviceId);
  // Umschalten von Hand oder per Flow und fehlgeschlagene Befehle: Text kommt fertig in der Sprache des Nutzers
  for (const e of switchEvents || []) {
    if (!e || !Number.isFinite(e.ts)) continue;
    push(e.kind, { ...e, live: true }, {
      icon: e.kind === 'cons' ? consumerIcon({ id: e.id, name: e.dev }) : (e.kind === 'car' && !hasCar ? 'charger' : e.icon),
      code: 'switch',
      text: e.text,
      dev: e.dev || '',
      cmd: !!e.cmd,
      bad: !!e.bad,
      n: e.n || 1,
      sinceTs: e.since,
    });
  }
  if (hasCharger) {
    let prev = null;
    let prevMode = null;
    for (const e of (chargerEvents || []).filter((x) => x && Number.isFinite(x.ts)).sort((a, b) => a.ts - b.ts)) {
      if (e.mine === prevMode) continue;
      prevMode = e.mine;
      const now = CHARGING_MODES.includes(e.mine);
      if (e.connected !== true && WAITING_MODES.includes(e.mine)) {
        prev = now;
        continue;
      }
      push('car', { ...e, live: typeof e.live === 'boolean' ? e.live : c.charger.live === true && c.silent === false }, {
        icon: hasCar ? 'car' : 'charger', code: `car.${e.mine}`, cmd: prev === null ? now : now !== prev, bad: e.mine === 'error',
      });
      prev = now;
    }
  }

  // Beendete Ladevorgänge (Messwerte, darum nie «simuliert»): eine Zeile zum Zeitpunkt des Endes
  for (const s of chargeSessions || []) {
    if (!s || !Number.isFinite(s.end) || !Number.isFinite(s.kwh)) continue;
    push('car', { ts: s.end, live: true, reason: `${hm(s.start, tz)}–${hm(s.end, tz)}` }, {
      icon: hasCar ? 'car' : 'charger',
      code: `${Number.isFinite(s.solarPct) ? 'car.session' : 'car.session_plain'}${Number.isFinite(s.avgRp) ? '_avg' : ''}`,
      cmd: false,
      kwh: s.kwh.toFixed(1),
      pct: Number.isFinite(s.solarPct) ? s.solarPct : null,
      chf: `${s.noPrice >= 0.05 ? '≥ ' : ''}${(Number(s.chf) || 0).toFixed(2)}`,
      avg: Number.isFinite(s.avgRp) ? s.avgRp.toFixed(1) : null,
    });
  }

  // je Bereich die neuesten 40, dann eine Liste, neueste zuerst
  const kept = [];
  const count = {};
  rows.sort((a, b) => b.ts - a.ts);
  for (const r of mergeErrors(rows, tz)) {
    count[r.kind] = (count[r.kind] || 0) + 1;
    if (count[r.kind] <= PROTOCOL_PER_KIND) kept.push(r);
  }
  const configured = {
    car: hasCharger,
    bat: !!(c.battery && c.battery.deviceId && c.battery.control && c.battery.control.enabled),
    cons: consumers.length > 0,
    fuse: !!(c.fuse && c.fuse.enabled),
    hw: !!((c.sgready && c.sgready.enabled) || (c.dhw && c.dhw.enabled)),
  };
  const kinds = ['car', 'bat', 'cons', 'hw', 'fuse', 'pv', 'ems'].filter((k) => configured[k] || kept.some((r) => r.kind === k));
  const devices = [];
  kept.forEach((r) => {
    if (r.kind === 'cons' && r.dev && !devices.includes(r.dev)) devices.push(r.dev);
  });
  return {
    ems: true, silent, hasCar, kinds, devices, rows: kept,
  };
}

module.exports = {
  planWidget, fuseWidget, stepFusePeak, consumersWidget, protocolWidget, outlookView, refsView,
};
