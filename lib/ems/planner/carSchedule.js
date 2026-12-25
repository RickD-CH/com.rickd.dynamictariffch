'use strict';

/**
 * Elektroauto: Ziel-Ladestand zur Abfahrt. Reine Funktionen, keine Homey-Aufrufe.
 *
 * Quellen der Abfahrt, in dieser Reihenfolge:
 *   1. «Nächste Abfahrt» (override) für ein bestimmtes Datum: überschreibt den Kalender an diesem Tag (auch «kein Laden»)
 *   2. Wochenkalender (Mo bis So: an/aus, Uhrzeit, Ziel-SoC); im Ferienmodus pausiert (optional bis und mit einem Datum)
 *
 * Solarstrom wird bevorzugt: Der erwartete Überschuss einer Viertelstunde zählt bei der Auswahl als kostenlos, der Netzanteil mit seinem Preis.
 *
 * Geplant wird mit dem aktuellen Ladestand: benötigte Energie = (Ziel - Ladestand) / 100 x Batteriegrösse, verteilt auf die
 * günstigsten Viertelstunden bis zur Abfahrt. «Netz nachladen» aus = nur Solarstrom (die normale Überschuss-Regel), kein Plan.
 * Bei jedem Lauf wird neu gerechnet; ist das Ziel erreicht, wird nicht mehr geladen.
 */

const {
  localParts, fromLocal, addLocalDays, parseHHMM,
} = require('../../time');
const { planJob } = require('./jobs');

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const Q = 15 * 60 * 1000;

const pad = (n) => String(n).padStart(2, '0');

/** Kalender prüfen und mit Standardwerten ergänzen (alle Tage aus, 06:00, 80 %). */
function normalizeSchedule(s) {
  const src = s && typeof s === 'object' ? s : {};
  const days = {};
  const validTime = (t, fb) => {
    try {
      parseHHMM(t); return String(t).trim();
    } catch (err) {
      return fb;
    }
  };
  const soc = (v, fb) => {
    const n = Number(v); return Number.isFinite(n) ? Math.min(100, Math.max(10, Math.round(n))) : fb;
  };
  for (const d of DAYS) {
    const e = src.days && typeof src.days[d] === 'object' ? src.days[d] : {};
    days[d] = { on: e.on === true, time: validTime(e.time, '06:00'), soc: soc(e.soc, 80) };
  }
  const o = src.override && typeof src.override === 'object' && /^\d{4}-\d{2}-\d{2}$/.test(String(src.override.date || '')) ? src.override : null;
  return {
    days,
    holiday: src.holiday === true,
    holidayUntil: /^\d{4}-\d{2}-\d{2}$/.test(String(src.holidayUntil || '')) ? String(src.holidayUntil) : '', // leer = bis ausgeschaltet
    gridCharge: src.gridCharge !== false, // «Netz nachladen» (force load), Standard an
    override: o ? {
      date: String(o.date), on: o.on !== false, time: validTime(o.time, '06:00'), soc: soc(o.soc, 80),
    } : null,
  };
}

function dateKey(lp) {
  return `${lp.year}-${pad(lp.month)}-${pad(lp.day)}`;
}

/**
 * Nächste Abfahrt ab jetzt (bis 8 Tage voraus).
 * @returns {{ at:number, soc:number, source:'override'|'calendar', date:string } | null}
 */
function nextDeparture({ schedule, nowMs, tz }) {
  const sc = normalizeSchedule(schedule);
  for (let d = 0; d <= 7; d++) {
    const lp = localParts(addLocalDays(new Date(nowMs), d, tz), tz);
    const key = dateKey(lp);
    const weekday = DAYS[new Date(Date.UTC(lp.year, lp.month - 1, lp.day)).getUTCDay()];
    let entry = null;
    let source = 'calendar';
    if (sc.override && sc.override.date === key) {
      if (!sc.override.on) continue; // an diesem Tag ausdrücklich kein Ziel
      entry = sc.override;
      source = 'override';
    } else if (!(sc.holiday && (!sc.holidayUntil || key <= sc.holidayUntil)) && sc.days[weekday].on) {
      entry = sc.days[weekday];
    }
    if (!entry) continue;
    const t = parseHHMM(entry.time);
    const at = fromLocal(lp.year, lp.month, lp.day, t.hour, t.minute, tz).getTime();
    if (at > nowMs) {
      return {
        at, soc: entry.soc, source, date: key,
      };
    }
  }
  return null;
}

/**
 * Was soll das Auto jetzt tun?
 * @returns {{ state:'none'|'no_soc'|'no_capacity'|'reached'|'solar_only'|'planned'|'short', wantOn:boolean, starts:number[],
 *             needKwh:number|null, departure:object|null, reason:string, plan:object|null }}
 *   state 'short' = es reicht nicht ganz (zu wenig Zeit oder Preise fehlen); es wird trotzdem in den gewählten Viertelstunden geladen.
 */
/**
 * Solarstrom bevorzugen: Viertelstunden, in denen die Prognose genug Überschuss erwarten lässt (PV minus Grundlast
 * mindestens die kleinste Ladeleistung), werden bei der Auswahl günstiger: Der Anteil, den die Sonne an der Ladeleistung deckt, zählt als
 * kostenlos, der Rest kommt aus dem Netz und behält seinen Preis (geladen wird im Plan immer mit voller Leistung).
 */
function solarAdjusted(slots, pvKwAt, baseLoadKw = 0.5, minChargeKw = 1.4, powerKw = 0) {
  if (typeof pvKwAt !== 'function') return slots;
  return slots.map((s) => {
    const pv = pvKwAt(s.start);
    const surplus = pv - baseLoadKw;
    if (!Number.isFinite(pv) || surplus < minChargeKw) return s;
    return { ...s, price: s.price * (1 - Math.min(1, surplus / Math.max(minChargeKw, powerKw))), solar: true };
  });
}

/** Liegt die Abfahrt hinter den bekannten Preisen: bis zu den neuen Preisen nur Viertelstunden bis 10 % über der günstigsten bekannten laden. */
const WAIT_MARGIN = 0.1;
const PATIENT_H = 12; // so viele Stunden hinter den bekannten Preisen: anteilig planen (siehe planJob), sonst schätzen

/**
 * Fehlen die Preise bis zur Abfahrt noch (die von morgen kommen ab ca. 17 Uhr), gelten für die unbekannte Zeit die Preise von 24 Stunden davor
 * als Schätzung. So lädt das Auto nicht über Mittag, wenn die Nacht voraussichtlich günstiger ist, und wartet nicht, wenn der Mittag günstiger
 * ist. Mit den echten Preisen wird neu geplant. Fehlt einer dieser Werte, bleibt es bei den bekannten Preisen.
 */
function withEstimates(slots, nowMs, deadlineMs) {
  const nowQ = Math.floor(nowMs / Q) * Q;
  const known = new Map((slots || []).filter((s) => Number.isFinite(s.price)).map((s) => [s.start, s]));
  let end = nowQ;
  for (const s of known.values()) if (s.start >= nowQ && s.end <= deadlineMs && s.end > end) end = s.end;
  if (deadlineMs - end >= PATIENT_H * 3600000) return slots;
  const out = [];
  for (let t = end; t + Q <= deadlineMs; t += Q) {
    const before = known.get(t - 24 * 3600000);
    if (!before) return slots;
    out.push({
      start: t, end: t + Q, price: before.price, estimated: true,
    });
  }
  return out.length ? slots.concat(out) : slots;
}

/**
 * Ohne Ladestand des Autos (kein Auto in Homey oder Wert unlesbar) plant `fallbackKwh` mit einer festen Energiemenge je Abfahrt:
 * benötigt = fallbackKwh minus `chargedKwh` (seit dem Einstecken bzw. seit der letzten Abfahrt geladen). 0 = aus (nur Solar).
 *
 * `efficiency`: so viel von 1 kWh an der Wallbox kommt in der Autobatterie an. Die Ladezeit rechnet mit der Energie an der Wallbox; die feste
 * Energiemenge ohne Ladestand ist schon an der Wallbox gemessen. `runningQ`: Beginn der Viertelstunde, in der bereits für dieses Ziel geladen
 * wird. Sie läuft zu Ende: sonst fällt sie aus dem Plan, sobald der Rest in eine günstigere Viertelstunde passt, und das Laden startet mehrmals
 * (Befund Nacht 25.12.2026: vier Starts statt einem).
 */
function carPlan({
  schedule, nowMs, tz, soc, capacityKwh, powerKw, slots, pvKwAt = null, fallbackKwh = 0, chargedKwh = 0, efficiency = 1, runningQ = null,
}) {
  const sc = normalizeSchedule(schedule);
  const departure = nextDeparture({ schedule: sc, nowMs, tz });
  const base = {
    wantOn: false, starts: [], needKwh: null, departure, plan: null,
  };
  if (!departure) return { ...base, state: 'none', reason: 'kein Ziel' };
  const socKnown = soc !== null && soc !== undefined && Number.isFinite(Number(soc));
  const byEnergy = !socKnown && fallbackKwh > 0;
  let needKwh;
  if (byEnergy) {
    needKwh = Math.round(Math.max(0, fallbackKwh - (Number(chargedKwh) || 0)) * 10) / 10;
    if (needKwh < 0.1) return { ...base, byEnergy, state: 'reached', reason: `${fallbackKwh} kWh geladen` };
  } else {
    if (!socKnown) return { ...base, state: 'no_soc', reason: 'Ladestand des Autos unbekannt' };
    if (!(capacityKwh > 0)) return { ...base, state: 'no_capacity', reason: 'Batteriegrösse des Autos fehlt' };
    if (Number(soc) >= departure.soc) return { ...base, state: 'reached', reason: `Ziel ${departure.soc} % erreicht` };
    needKwh = Math.round((((departure.soc - Number(soc)) / 100) * capacityKwh) * 10) / 10;
  }
  const goal = byEnergy ? `${needKwh} kWh` : `${needKwh} kWh bis ${departure.soc} %`;
  if (!sc.gridCharge) {
    return {
      ...base, byEnergy, needKwh, state: 'solar_only', reason: `nur Solarstrom (noch ${goal})`,
    };
  }
  const all = withEstimates(slots, nowMs, departure.at);
  const nowQ = Math.floor(nowMs / Q) * Q;
  const running = runningQ === nowQ;
  const loss = byEnergy || !(efficiency > 0 && efficiency <= 1) ? 1 : efficiency;
  const hours = needKwh / loss / Math.max(0.5, powerKw);
  const rest = planJob({
    slots: solarAdjusted(all, pvKwAt, undefined, undefined, powerKw),
    nowMs: running ? nowQ + Q : nowMs,
    deadlineMs: departure.at,
    hours: running ? Math.max(0, hours - (nowQ + Q - nowMs) / 3600000) : hours,
    patientBeyondH: PATIENT_H,
    waitMargin: WAIT_MARGIN,
  });
  const plan = running ? { ...rest, starts: [nowQ, ...rest.starts] } : rest;
  const wantOn = plan.starts.includes(nowQ);
  const guessed = new Set((all || []).filter((s) => s.estimated).map((s) => s.start));
  const open = plan.patient || plan.starts.some((t) => guessed.has(t));
  const lt = localParts(new Date(departure.at), tz);
  return {
    ...base,
    byEnergy,
    needKwh,
    plan,
    starts: plan.starts,
    wantOn,
    state: plan.feasible ? 'planned' : 'short',
    reason: `${byEnergy ? `Auto: ${needKwh} kWh` : `Auto-Ziel ${departure.soc} %`} bis ${lt.day}.${lt.month}. ${pad(lt.hour)}:${pad(lt.minute)}${byEnergy ? '' : ` (${needKwh} kWh)`}${open ? ', Rest wenn neue Preise da sind' : ''}`,
  };
}

module.exports = {
  DAYS, normalizeSchedule, nextDeparture, carPlan, solarAdjusted,
};
