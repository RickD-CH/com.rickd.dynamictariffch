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
 *
 * Ausgeschaltete Tage (Wochenvorlage aus, Ferien, «Morgen nicht laden»): von 00:00 bis 24:00 kein Netzladen, auch nicht für das Ziel eines
 * späteren Tages. Geladen wird nach dem letzten ausgeschalteten Tag, auch wenn heute an ist: Das Ziel von heute war schon erreicht, und bis
 * dahin sind die Preise bekannt. Ausnahme: Reicht diese Zeit nicht für das Ziel, kommt nur der fehlende Rest früher dran, zuerst heute (falls
 * an), dann am ausgeschalteten Tag davor.
 */

const {
  localParts, fromLocal, addLocalDays, parseHHMM,
} = require('../../time');
const { planJob } = require('./jobs');

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const Q = 15 * 60 * 1000;
/** Liegt die Abfahrt hinter den bekannten Preisen: bis zu den neuen Preisen nur Viertelstunden bis 10 % über der günstigsten bekannten laden. */
const WAIT_MARGIN = 0.1;
const PATIENT_H = 12; // so viele Stunden hinter den bekannten Preisen: anteilig planen (siehe planJob), sonst schätzen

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

/** Eintrag eines Tages (Ausnahme vor Kalender) oder null, wenn der Tag ausgeschaltet ist (auch Ferien und «Morgen nicht laden»). */
function dayEntry(sc, lp) {
  const key = dateKey(lp);
  if (sc.override && sc.override.date === key) return sc.override.on ? { ...sc.override, source: 'override' } : null;
  if (sc.holiday && (!sc.holidayUntil || key <= sc.holidayUntil)) return null;
  const e = sc.days[DAYS[new Date(Date.UTC(lp.year, lp.month - 1, lp.day)).getUTCDay()]];
  return e.on ? { ...e, source: 'calendar' } : null;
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
    const entry = dayEntry(sc, lp);
    if (!entry) continue;
    const t = parseHHMM(entry.time);
    const at = fromLocal(lp.year, lp.month, lp.day, t.hour, t.minute, tz).getTime();
    if (at > nowMs) {
      return {
        at, soc: entry.soc, source: entry.source, date: key,
      };
    }
  }
  return null;
}

/**
 * Ausgeschaltete Tage von heute bis zur Abfahrt, in zeitlicher Reihenfolge ([] = keine).
 * @returns {{ from:number, to:number }[]}
 */
function offDays({
  schedule, nowMs, untilMs, tz,
}) {
  const sc = normalizeSchedule(schedule);
  const midnight = (d) => {
    const lp = localParts(addLocalDays(new Date(nowMs), d, tz), tz);
    return { lp, at: fromLocal(lp.year, lp.month, lp.day, 0, 0, tz).getTime() };
  };
  const out = [];
  for (let d = 0; d <= 7; d++) {
    const day = midnight(d);
    if (day.at >= untilMs) break;
    if (!dayEntry(sc, day.lp)) out.push({ from: day.at, to: midnight(d + 1).at });
  }
  return out;
}

/**
 * Netzladen planen, wenn vor der Abfahrt Tage ausgeschaltet sind: nur in der Zeit nach dem letzten davon. Reicht sie nicht, kommt der fehlende
 * Rest in die günstigsten Viertelstunden von heute, falls heute an ist (die Tage zwischen heute und der Abfahrt sind alle aus, sonst gäbe es
 * eine frühere Abfahrt). Reicht auch das nicht, zählt der letzte ausgeschaltete Tag mit, dann der davor. Unbekannte Preise: geschätzt mit dem letzten bekannten Tag zur gleichen Uhrzeit. `adjust` rechnet die
 * Sonne in die Preise ein (nach dem Schätzen, sonst gälte die Sonne von gestern als günstiger Strom).
 * @returns {{ starts:number[], feasible:boolean, patient:boolean, early:number, extra:number, guessed:boolean }}
 *   early = Viertelstunden heute vor den ausgeschalteten Tagen, extra = Viertelstunden an ausgeschalteten Tagen
 */
function planAroundOffDays({
  slots, off, fromQ, deadlineMs, hours, adjust = (row) => row,
}) {
  const known = new Map((slots || []).filter((s) => Number.isFinite(s.price)).map((s) => [s.start, s]));
  const slotAt = (t) => {
    if (known.has(t)) return known.get(t);
    for (let k = 1; k <= 7; k++) {
      const before = known.get(t - k * 24 * 3600000);
      if (before) return { price: before.price, estimated: true };
    }
    return null;
  };
  const quarters = (from, to) => {
    const out = [];
    for (let t = Math.max(from, fromQ); t + Q <= Math.min(to, deadlineMs); t += Q) out.push(t);
    return out;
  };
  const after = quarters(off[off.length - 1].to, deadlineMs);
  const before = quarters(fromQ, off[0].from);
  const need = Math.max(0, Math.ceil(hours * 4 - 1e-9));
  const early = Math.min(before.length, Math.max(0, need - after.length));
  const extra = Math.max(0, need - after.length - early);
  let released = [];
  for (let k = off.length - 1; k >= 0 && released.length < extra; k--) released = quarters(off[k].from, off[k].to).concat(released);
  // Die erlaubten Viertelstunden lückenlos aneinanderreihen, planen und zurückrechnen
  const pick = (times, count) => {
    if (!count) return { starts: [], ok: true, patient: false };
    const index = new Map(times.map((t, k) => [t, k * Q]));
    const priced = times.map((t) => ({ ...slotAt(t), start: t, end: t + Q })).filter((s) => Number.isFinite(s.price));
    const row = adjust(priced).map((s) => ({ ...s, start: index.get(s.start), end: index.get(s.start) + Q }));
    const p = planJob({
      slots: row, nowMs: 0, deadlineMs: times.length * Q, hours: count / 4, patientBeyondH: PATIENT_H, waitMargin: WAIT_MARGIN,
    });
    const waits = p.reason === 'prices_missing' && times.length >= count; // Zeit genug, nur die Preise fehlen noch
    return { starts: p.starts.map((v) => times[v / Q]), ok: p.feasible || waits, patient: waits || p.patient === true };
  };
  const main = pick(after, Math.min(need, after.length));
  const today = pick(before, early);
  const rest = pick(released, Math.min(extra, released.length));
  const starts = main.starts.concat(today.starts, rest.starts).sort((a, b) => a - b);
  return {
    starts,
    feasible: main.ok && today.ok && rest.ok && released.length >= extra,
    patient: main.patient || today.patient || rest.patient,
    early,
    extra,
    guessed: starts.some((t) => !known.has(t)),
  };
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
 * (Befund Nacht 25.12.2026: vier Starts statt einem). An einem ausgeschalteten Tag gilt das nur, wenn sie als Ausnahme begonnen hat
 * (`runningOff`): Wer den Tag gerade ausschaltet, will nicht noch bis zu 15 Minuten laden.
 *
 * `off` im Ergebnis (nur wenn vor der Abfahrt Tage ausgeschaltet sind): `today` = heute aus, `from` = ab dann wieder Netzladen,
 * `early` = so viele Viertelstunden müssen schon heute vor den ausgeschalteten Tagen laufen, `extra` = so viele an einem ausgeschalteten Tag.
 */
function carPlan({
  schedule, nowMs, tz, soc, capacityKwh, powerKw, slots, pvKwAt = null, fallbackKwh = 0, chargedKwh = 0, efficiency = 1, runningQ = null, runningOff = false,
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
    if (needKwh < 0.1) {
      return {
        ...base, byEnergy, state: 'reached', reason: `${fallbackKwh} kWh geladen`,
      };
    }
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
  const off = offDays({
    schedule: sc, nowMs, untilMs: departure.at, tz,
  });
  const offToday = off.some((o) => nowMs >= o.from && nowMs < o.to);
  const running = runningQ === nowQ && (!offToday || runningOff);
  const loss = byEnergy || !(efficiency > 0 && efficiency <= 1) ? 1 : efficiency;
  const hours = needKwh / loss / Math.max(0.5, powerKw);
  const hoursLeft = running ? Math.max(0, hours - (nowQ + Q - nowMs) / 3600000) : hours;
  const rest = off.length ? planAroundOffDays({
    slots,
    off,
    fromQ: running ? nowQ + Q : nowQ,
    deadlineMs: departure.at,
    hours: hoursLeft,
    adjust: (row) => solarAdjusted(row, pvKwAt, undefined, undefined, powerKw),
  }) : planJob({
    slots: solarAdjusted(all, pvKwAt, undefined, undefined, powerKw),
    nowMs: running ? nowQ + Q : nowMs,
    deadlineMs: departure.at,
    hours: hoursLeft,
    patientBeyondH: PATIENT_H,
    waitMargin: WAIT_MARGIN,
  });
  const plan = running ? { ...rest, starts: [nowQ, ...rest.starts] } : rest;
  const wantOn = plan.starts.includes(nowQ);
  const guessed = new Set((all || []).filter((s) => s.estimated).map((s) => s.start));
  const open = plan.patient || plan.guessed || plan.starts.some((t) => guessed.has(t));
  const lt = localParts(new Date(departure.at), tz);
  const offFrom = off.length ? off[off.length - 1].to : null; // die Tage zwischen heute und der Abfahrt sind alle aus
  const offInfo = off.length ? {
    today: offToday, from: offFrom, early: rest.early + (running && !offToday ? 1 : 0), extra: rest.extra + (running && offToday ? 1 : 0),
  } : null;
  let suffix = open ? ', Rest wenn neue Preise da sind' : '';
  if (offInfo && offInfo.extra > 0) suffix = ', lädt schon am ausgeschalteten Tag davor, weil die Zeit sonst nicht reicht';
  else if (offInfo) {
    const lo = localParts(new Date(offFrom), tz);
    const from = `${lo.day}.${lo.month}.`;
    if (offInfo.early > 0) suffix = `, lädt zum Teil schon heute, weil die Zeit ab ${from} nicht reicht`;
    else suffix = `${offToday ? ', heute aus:' : ','} Netzladen ab ${from}`;
  }
  return {
    ...base,
    byEnergy,
    needKwh,
    plan,
    starts: plan.starts,
    wantOn,
    off: offInfo,
    state: plan.feasible ? 'planned' : 'short',
    reason: `${byEnergy ? `Auto: ${needKwh} kWh` : `Auto-Ziel ${departure.soc} %`} bis ${lt.day}.${lt.month}. ${pad(lt.hour)}:${pad(lt.minute)}${byEnergy ? '' : ` (${needKwh} kWh)`}${suffix}`,
  };
}

module.exports = {
  DAYS, normalizeSchedule, nextDeparture, offDays, carPlan, solarAdjusted,
};
