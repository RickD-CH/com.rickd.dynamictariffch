'use strict';

/**
 * Hausanschluss-Schutz: hält jede Phase unter der Grenze der Hausanschluss-Sicherung.
 * Reine Funktionen, keine Homey-Aufrufe, keine festen Geräte.
 *
 * Zwei Stufen:
 *   1. Drosseln (vorbeugend, bei jedem Lauf): die Wallbox bekommt höchstens so viel Strom, wie auf der knappsten Phase,
 *      die sie nutzt, noch frei ist (Grenze minus Hausverbrauch auf dieser Phase). Unter dem Mindeststrom wird gestoppt.
 *   2. Abschalten: liegt eine Phase trotzdem länger als die Wartezeit über der Grenze, wird der nächste laufende Eintrag
 *      der Abschalt-Liste ausgeschaltet (Wallbox, Sauna, ...), danach nach jeweils einer weiteren Wartezeit der nächste.
 *      Läuft ein Eintrag trotz Befehl weiter (oder wieder), wird sein Befehl alle 30 s wiederholt (`retryMs`), solange die
 *      Überlast dauert. Zuerst kommen aber die Einträge an die Reihe, die noch keinen Befehl bekommen haben.
 * Freigabe: alle Phasen mindestens 2 A unter der Grenze während `restoreMin`. Die Wallbox darf dann wieder laden, Geräte mit eigener Regel im EMS
 * dürfen nach ihrer Mindest-Pause wieder starten; andere ausgeschaltete Geräte schaltet die App nicht wieder ein.
 */

const VOLT = 230;
const HYSTERESIS_A = 2;
const MAX_SHED = 8;
const FAIL_AFTER = 3; // so viele Befehle ohne Wirkung, bis «lässt sich nicht ausschalten» gemeldet wird (manche Geräte melden sich selten)
const RETRY_MS = 30 * 1000; // Abstand der Wiederholung, wenn ein Gerät trotz Befehl weiterläuft
const DEFAULT_CAPS = ['measure_current.phase1', 'measure_current.phase2', 'measure_current.phase3'];

function normalizeFlowRef(f) {
  if (!f || typeof f !== 'object' || typeof f.id !== 'string' || !f.id) return null;
  return { id: f.id, advanced: f.advanced === true, name: typeof f.name === 'string' ? f.name : '' };
}

function normalizeShed(e) {
  if (!e || typeof e !== 'object') return null;
  if (e.kind === 'charger') {
    // Normalfall: Ladevorgang wird direkt gestoppt (siehe EmsRunner). Nur für Sonderfälle (eigener Wunsch, z. B.
    // eine Wallbox, die sich anders verhält) kann hier trotzdem ein Aus-Flow hinterlegt werden.
    const offFlow = e.offFlow && typeof e.offFlow === 'object' ? normalizeFlowRef(e.offFlow) : null;
    return { kind: 'charger', offFlow: offFlow && offFlow.id ? offFlow : null };
  }
  if (e.kind === 'device' && typeof e.id === 'string' && e.id) {
    // Normalfall: Ein/Aus oder Thermostat-Modus automatisch erkannt (siehe Actuators.shed). Nur wenn ein Gerät
    // dafür einen eigenen Flow braucht (z. B. erst neu verbinden, dann schalten), wird hier ein Aus-Flow hinterlegt.
    const offFlow = e.offFlow && typeof e.offFlow === 'object' ? normalizeFlowRef(e.offFlow) : null;
    return {
      kind: 'device', id: e.id, name: typeof e.name === 'string' ? e.name : '', offFlow: offFlow && offFlow.id ? offFlow : null,
    };
  }
  if (e.kind === 'flow') {
    const flow = normalizeFlowRef(e.flow);
    return flow ? { kind: 'flow', flow, name: typeof e.name === 'string' && e.name ? e.name : flow.name } : null;
  }
  return null;
}

/** Einstellungen prüfen. Standard: aus, Sicherung 40 A, Reserve 90 %, Abschalt-Liste = Wallbox. */
function normalizeFuse(f) {
  const s = f && typeof f === 'object' ? f : {};
  const num = (v, fb, lo, hi) => {
    const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fb;
  };
  const caps = Array.isArray(s.caps) && s.caps.length === 3 && s.caps.every((c) => typeof c === 'string') ? s.caps.slice() : DEFAULT_CAPS.slice();
  const seen = new Set();
  const shed = (Array.isArray(s.shed) ? s.shed : [{ kind: 'charger' }])
    .map(normalizeShed)
    .filter((e) => {
      if (!e) return false;
      const k = e.kind === 'device' ? `d:${e.id}` : (e.kind === 'flow' ? `f:${e.flow.id}` : 'charger');
      if (seen.has(k)) return false;
      seen.add(k); return true;
    })
    .slice(0, MAX_SHED);
  return {
    enabled: s.enabled === true,
    live: s.live === true, // sonst nur simulieren (Silent-Modus gilt zusätzlich)
    amps: Math.round(num(s.amps, 40, 6, 250)),
    reservePct: Math.round(num(s.reservePct, 90, 50, 100)),
    meterId: typeof s.meterId === 'string' ? s.meterId : '', // leer = Netzzähler
    caps,
    throttle: s.throttle !== false, // Wallbox vorbeugend drosseln
    holdS: Math.round(num(s.holdS, 10, 0, 120)),
    restoreMin: Math.round(num(s.restoreMin, 5, 1, 60)),
    shed,
  };
}

function limitA(fuse) {
  return Math.round(fuse.amps * fuse.reservePct) / 100;
}

function maxPhase(phasesA) {
  let max = null;
  let phase = null;
  (phasesA || []).forEach((v, k) => {
    if (Number.isFinite(v) && (max === null || v > max)) {
      max = v; phase = k + 1;
    }
  });
  return { max, phase };
}

/**
 * Höchster Wallbox-Strom (A pro Phase), bei dem keine genutzte Phase über die Grenze geht.
 * Der Strom der Wallbox wird aus ihrer Leistung geschätzt; einphasig lädt sie auf `onePhase` (1, 2 oder 3; Einstellung, Standard 1).
 * `chargerPhases` = so lädt sie jetzt, `targetPhases` = so soll sie laden (Standard: gleich). Beim Wechsel von einer auf drei Phasen zählen
 * sonst zwei Phasen nicht mit (Fund vom 25.12.2026: 46 A bei einer Sicherung mit 40 A).
 * @returns {number|null} null = keine Messung
 */
function chargerCapAmps({
  phasesA, limit, chargerW, chargerPhases, maxAmps, onePhase = 1, targetPhases = null,
}) {
  const ph = chargerPhases === 1 ? 1 : 3;
  const phasesOf = (n) => (n === 1 ? [[2, 3].includes(onePhase) ? onePhase - 1 : 0] : [0, 1, 2]);
  const present = phasesOf(ph);
  const used = phasesOf(targetPhases === null ? ph : targetPhases);
  const own = Math.max(0, Number(chargerW) || 0) / (ph * VOLT);
  let free = null;
  for (const k of used) {
    const v = phasesA && phasesA[k];
    if (!Number.isFinite(v)) continue;
    const f = limit - (v - (present.includes(k) ? own : 0));
    free = free === null ? f : Math.min(free, f);
  }
  if (free === null) return null;
  return Math.max(0, Math.min(maxAmps, Math.floor(free)));
}

/** So lange muss ein knapper Wert bestehen, bis er ein laufendes Laden drosselt (solange keine Phase über der Grenze liegt). */
const CONFIRM_MS = 10 * 1000;

/**
 * Obergrenze der Wallbox beruhigen. Phasenstrom und Wallbox-Leistung kommen von zwei Geräten und nie genau gleichzeitig: Läuft das Auto an,
 * zeigt der Zähler schon den vollen Strom, die Wallbox erst einen Teil. Das Haus scheint dann stärker belastet, als es ist.
 * Darum: Liegt keine Phase über der Grenze, wird ein laufendes Laden erst gedrosselt, wenn der tiefere Wert CONFIRM_MS lang besteht.
 * Bis dahin bleibt der befohlene Strom, erhöht wird er nicht. Bei gemessener Überlast und vor dem Start gilt der Wert sofort.
 * @returns {{ cap:number|null, throttled:boolean }} throttled = bestätigt gedrosselt (für das Protokoll)
 */
function settleCap({
  st, raw, maxAmps, commanded, running, over, nowMs,
}) {
  const low = raw !== null && raw < maxAmps;
  if (!low || !running || over) {
    st.cutSince = null;
    st.lowSince = low && running ? st.lowSince ?? nowMs : null;
    return { cap: raw, throttled: low };
  }
  const now = Number.isFinite(commanded) ? Math.min(commanded, maxAmps) : maxAmps;
  st.lowSince = st.lowSince ?? nowMs;
  st.cutSince = raw < now ? st.cutSince ?? nowMs : null;
  const hold = st.cutSince !== null && nowMs - st.cutSince < CONFIRM_MS;
  return { cap: hold ? now : raw, throttled: !hold && nowMs - st.lowSince >= CONFIRM_MS };
}

/**
 * Nach einem Stopp der Wallbox wegen zu wenig freiem Strom: erst wieder laden, wenn `holdMs` lang mindestens 2 A mehr als der Mindeststrom frei
 * sind. Sonst startet und stoppt verlangtes Laden bei jeder kleinen Schwankung an der Grenze (Fund vom 25.12.2026: 30-mal pro Stunde).
 * @returns {boolean} true = noch nicht laden
 */
function stepChargerHold({
  st, stopped, cap, minAmps, maxAmps, nowMs, holdMs,
}) {
  if (stopped) {
    st.chargerHold = true; st.freeSince = null;
    return true;
  }
  if (!st.chargerHold) return false;
  if (cap === null || cap === undefined) st.chargerHold = false;
  else if (cap < Math.min(maxAmps, minAmps + HYSTERESIS_A)) st.freeSince = null;
  else {
    st.freeSince = st.freeSince ?? nowMs;
    if (nowMs - st.freeSince >= holdMs) st.chargerHold = false;
  }
  return st.chargerHold;
}

function makeFuseState() {
  return {
    overSince: null,
    clearSince: null,
    lastShedAt: null,
    level: 0,
    shed: [],
    tries: {}, // Schlüssel -> Anzahl Befehle, seit das Gerät zuletzt aus war
    sentAt: {}, // Schlüssel -> Zeit des letzten Befehls
    failed: {}, // Schlüssel -> true: Befehl fehlgeschlagen oder ohne Wirkung
    offSeen: {}, // Schlüssel -> true: seit dem letzten Befehl als ausgeschaltet gemessen
    cutSince: null, // seit wann der freie Strom unter dem befohlenen liegt
    lowSince: null, // seit wann er unter dem Höchststrom der Wallbox liegt
    chargerHold: false, // Wallbox wegen zu wenig freiem Strom gestoppt: wartet, bis genug frei ist
    freeSince: null, // seit wann wieder genug frei ist
  };
}

/**
 * Einen Schritt weiter: muss jetzt etwas abgeschaltet oder darf freigegeben werden?
 * `entries` = Abschalt-Liste mit `active` (läuft gerade) und einem Schlüssel `key`; `blind` = ohne Rückmeldung (Flow): nur nach
 * einem Fehler wiederholen. `retryMs` null = nie wiederholen (Simulation: das Gerät läuft ja weiter).
 * @returns {{ action:'none'|'shed'|'release', entry:object|null, retried:boolean, over:boolean, max:number|null, phase:number|null }}
 */
function stepFuse({
  st, phasesA, limit, nowMs, holdMs, restoreMs, entries, retryMs = null,
}) {
  const { max, phase } = maxPhase(phasesA);
  const base = {
    action: 'none', entry: null, retried: false, max, phase, over: false,
  };
  if (max === null) return base; // keine Messung: nichts ändern
  if (max > limit) {
    st.clearSince = null;
    if (st.overSince === null) st.overSince = nowMs;
    const waited = nowMs - st.overSince >= holdMs;
    const gap = st.lastShedAt === null || nowMs - st.lastShedAt >= Math.max(holdMs, 5000);
    if (waited && gap) {
      const next = entries.find((e) => e.active && !st.shed.includes(e.key));
      const again = next || retryMs === null ? null : entries.find((e) => e.active && st.shed.includes(e.key)
        && (!e.blind || st.failed[e.key]) && nowMs - (st.sentAt[e.key] || 0) >= retryMs);
      const entry = next || again;
      if (entry) {
        if (next) st.shed.push(next.key);
        st.level = st.shed.length;
        st.lastShedAt = nowMs;
        st.sentAt[entry.key] = nowMs;
        return {
          ...base, over: true, action: 'shed', entry, retried: !next,
        };
      }
    }
    return { ...base, over: true };
  }
  st.overSince = null;
  if (st.shed.length) {
    if (max <= limit - HYSTERESIS_A) {
      if (st.clearSince === null) st.clearSince = nowMs;
      if (nowMs - st.clearSince >= restoreMs) {
        st.shed = []; st.level = 0; st.clearSince = null; st.lastShedAt = null;
        st.tries = {}; st.sentAt = {}; st.failed = {}; st.offSeen = {};
        return { ...base, action: 'release' };
      }
    } else {
      st.clearSince = null;
    }
  }
  return base;
}

module.exports = {
  VOLT, HYSTERESIS_A, MAX_SHED, RETRY_MS, FAIL_AFTER, DEFAULT_CAPS, normalizeFuse, limitA, maxPhase, chargerCapAmps, CONFIRM_MS, settleCap, stepChargerHold, makeFuseState, stepFuse,
};
