'use strict';

/**
 * Verbraucher-Typ «Programm starten»: ein einziger Start-Befehl statt Dauerschalten (Geschirrspüler, Waschmaschine,
 * Tumbler - Geräte, die ihr Programm nach dem Start selbst zu Ende fahren, auch mehrmals am Tag).
 *
 * Reihenfolge pro Lauf:
 *   1. Status-Capability zeigt einen anderen Wert als "bereit"? -> nichts tun. Deckt auch den Fall ab, dass jemand
 *      das Gerät von Hand gestartet hat (oder es noch läuft) - ohne das würden wir sonst mitten in den Lauf einen
 *      zweiten Start-Befehl schicken. Welche Capability/Wert "bereit" bedeutet, ist frei wählbar (jedes Gerät/jede
 *      Marke ist anders, manche haben so eine Capability gar nicht - dann bleibt das Feld leer und das entfällt).
 *   2. Fernbedienung nicht aktiv? -> nichts tun, egal was sonst zutrifft (zwingende Voraussetzung am Gerät selbst,
 *      z. B. Electrolux: ohne das kann gar kein Befehl ankommen). Auch frei wählbar, oder leer lassen.
 *   3. Tür offen (falls ein Türsensor gewählt ist)? -> nichts tun.
 *   4. Manueller Start (`forceNow`)? -> jetzt starten, unabhängig von allem Folgenden (siehe unten).
 *   5. **Kürzlich gestartet** (weniger als `durationH` her)? -> nichts tun (Abkühlpause, kein Takten mitten in
 *      ein laufendes Programm hinein). Kein Tages-Limit sonst - das Gerät darf am selben Tag mehrfach laufen.
 *   6. **Automatik nicht bewusst eingeschaltet?** -> nichts tun (siehe unten, wichtiger Sicherheitspunkt). Die Automatik gilt für EINEN Lauf:
 *      sie geht nach jedem Start (auch dem manuellen) von selbst aus, oder wenn die Startzeit samt Nachfrist ohne Start vorbei ist.
 *   7. Genug PV-Überschuss, mindestens `startSustainS` am Stück? -> jetzt starten.
 *   8. Gewählte Startzeit erreicht? -> jetzt starten. Die Zeit wählt der Nutzer (Widget: nächste volle Stunden mit dem
 *      Durchschnittspreis der Programmdauer, oder Flow «um HH:MM»). Wird die Automatik ohne Zeit eingeschaltet, nimmt die
 *      App einmal die günstigste dieser Stunden (`pickStart`); sie bleibt dann so stehen und wird nicht laufend neu gesucht.
 *   9. Sonst warten. Ist das Gerät zur gewählten Zeit nicht bereit, gilt die Automatik noch `EXPIRE_GRACE_MS` und verfällt dann.
 *
 * **Fernbedienung an heisst nur «bereit», nicht «darf automatisch starten».** Richard braucht Fernstart manchmal
 * auch nur, damit die Electrolux-App ein spezielles, nur dort wählbares Programm starten kann - das darf unser EMS
 * nicht einfach übersteuern, bloss weil Fernbedienung zufällig an ist. Die automatische PV-/Preis-Logik läuft
 * deshalb nur, wenn zusätzlich **Automatik** bewusst eingeschaltet ist (`st.programArmed`, über Widget oder Flow,
 * Standard aus, jeden Tag neu). Der manuelle Start (`forceNow`) ist davon unabhängig immer möglich, sobald die
 * zwingenden Voraussetzungen erfüllt sind - das ist ja schon die bewusste Wahl.
 *
 * `durationH` (übliche Programmdauer) ist die einzige Bremse gegen ein sofortiges erneutes Auslösen - kein
 * fixes Tages-Limit: Richard will z. B. den Geschirrspüler auch mehrmals am Tag automatisch starten können.
 */

const { localParts, localDateKey, fromLocal } = require('../../time');

const formatHM = (ms, tz) => {
  const lp = localParts(new Date(ms), tz);
  return `${String(lp.hour).padStart(2, '0')}:${String(lp.minute).padStart(2, '0')}`;
};

// Nachfrist nach der gewählten Startzeit: ist die Maschine dann noch nicht startbereit, verfällt die Automatik
const EXPIRE_GRACE_MS = 60 * 60 * 1000;
/** Statuswerte, die «das Gerät läuft gerade» bedeuten (kleingeschrieben, ohne Leerzeichen am Rand). */
const RUNNING_STATE = /^(running|run|in use|in operation|active|delayed start)$/;

const DEFAULTS = Object.freeze({
  enabled: false,
  durationH: 3,
  minSurplusW: 2000,
  startSustainS: 300,
  remoteCapability: '',
  remoteOkValue: 'Enabled',
  doorCapability: '',
  doorOkValue: 'Closed',
  stateCapability: '',
  stateIdleValue: '',
  startCapability: 'dishwasher_execute_command',
  startValue: 'START',
});

const SLOT_MS = 15 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** So viele volle Stunden stehen zur Wahl (Widget), und so weit sucht die App, wenn keine Zeit gewählt wurde. */
const START_HOURS = 12;

/**
 * Günstigster zusammenhängender Block von `hours` Stunden, dessen Start zwischen fromMs und lastStartMs (inklusive) liegt.
 * Es zählen nur vollständige Blöcke (alle Viertelstunden mit Preis), der Durchschnittspreis entscheidet, bei Gleichstand der frühere.
 * @returns {{ start:number, end:number, avg:number }|null}
 */
function cheapestBlock(slots, fromMs, lastStartMs, hours) {
  const n = Math.max(1, Math.round(hours * 4));
  const priceAt = new Map();
  for (const s of slots || []) if (Number.isFinite(s.price)) priceAt.set(s.start, s.price);
  let best = null;
  for (let t = fromMs; t <= lastStartMs; t += SLOT_MS) {
    let sum = 0;
    let ok = true;
    for (let k = 0; k < n; k += 1) {
      const pr = priceAt.get(t + k * SLOT_MS);
      if (pr === undefined) { ok = false; break; }
      sum += pr;
    }
    if (ok && (!best || sum / n < best.avg - 1e-9)) best = { start: t, end: t + n * SLOT_MS, avg: sum / n };
  }
  return best;
}

/**
 * Die nächsten `hours` vollen Stunden als mögliche Startzeiten, je mit dem Durchschnittspreis über die Programmdauer
 * (`avg` null: noch nicht alle Preise bekannt). `best` markiert die günstigste, bei Gleichstand die frühere.
 * @returns {Array<{ start:number, avg:number|null, best:boolean }>}
 */
function startOptions(slots, nowMs, durationH, hours = START_HOURS) {
  const n = Math.max(1, Math.round(durationH * 4));
  const priceAt = new Map();
  for (const s of slots || []) if (Number.isFinite(s.price)) priceAt.set(s.start, s.price);
  // Volle Stunden in Europe/Zurich liegen auch in UTC auf der vollen Stunde (ganzstündiger Versatz)
  const first = (Math.floor(nowMs / HOUR_MS) + 1) * HOUR_MS;
  const out = [];
  let best = null;
  for (let h = 0; h < hours; h += 1) {
    const start = first + h * HOUR_MS;
    let sum = 0;
    let k = 0;
    for (; k < n; k += 1) {
      const pr = priceAt.get(start + k * SLOT_MS);
      if (pr === undefined) break;
      sum += pr;
    }
    const o = { start, avg: k === n ? sum / n : null, best: false };
    out.push(o);
    if (o.avg !== null && (!best || o.avg < best.avg - 1e-9)) best = o;
  }
  if (best) best.best = true;
  return out;
}

/** Günstigste volle Stunde der nächsten `hours` Stunden ab `nowMs`, oder null (keine Preise). */
function pickStart(slots, nowMs, durationH, hours = START_HOURS) {
  const best = startOptions(slots, nowMs, durationH, Math.max(1, Math.round(hours))).find((o) => o.best);
  return best ? best.start : null;
}

/** Nächstes Mal, dass es `hhmm` (Europe/Zurich) ist: heute, sonst morgen. Ungültig: null. */
function nextLocalTime(nowMs, hhmm, tz) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm || '').trim());
  if (!m) return null;
  const time = `${m[1].padStart(2, '0')}:${m[2]}`;
  const today = localTimeOn(nowMs, time, tz);
  if (today > nowMs - 60000) return today;
  const lp = localParts(new Date(nowMs), tz);
  return fromLocal(lp.year, lp.month, lp.day + 1, Number(m[1]), Number(m[2]), tz).getTime();
}

function normalizeProgram(p) {
  const d = DEFAULTS;
  const s = p && typeof p === 'object' ? p : {};
  const num = (v, fb) => (Number.isFinite(Number(v)) ? Number(v) : fb);
  return {
    enabled: s.enabled === true,
    durationH: Math.min(8, Math.max(0.5, num(s.durationH, d.durationH))),
    minSurplusW: Math.max(0, num(s.minSurplusW, d.minSurplusW)),
    startSustainS: Math.min(3600, Math.max(0, num(s.startSustainS, d.startSustainS))),
    remoteCapability: String(s.remoteCapability || d.remoteCapability),
    remoteOkValue: String(s.remoteOkValue || d.remoteOkValue),
    doorCapability: String(s.doorCapability || d.doorCapability),
    doorOkValue: String(s.doorOkValue || d.doorOkValue),
    stateCapability: String(s.stateCapability || d.stateCapability),
    stateIdleValue: String(s.stateIdleValue || d.stateIdleValue),
    startCapability: String(s.startCapability || d.startCapability),
    startValue: String(s.startValue || d.startValue),
  };
}

/** Lokale Uhrzeit `hhmm` am Tag von `refMs` (ms), unabhängig von der Prozess-Zeitzone. */
function localTimeOn(refMs, hhmm, tz) {
  const lp = localParts(new Date(refMs), tz);
  const [fh, fm] = hhmm.split(':').map(Number);
  return fromLocal(lp.year, lp.month, lp.day, fh, fm, tz).getTime(); // richtig auch an Tagen der Zeitumstellung
}

/** Automatik beenden (nach einem Start oder wenn sie abgelaufen ist). */
function disarm(st) {
  st.programArmed = false;
  st.armedAt = null;
  st.armWaitH = null;
  st.startAt = null;
}

/**
 * @param {object} x { cfg (program-Teil, bereits normalisiert), st (okSince/badSince/programDay/programStartedAt/
 *   programArmed), remoteValue, doorValue, stateValue, exportW, slots, nowMs, tz, forceNow (manuell: sofort
 *   starten, siehe unten) }
 * @returns {{ start:boolean, reason:string, blocked:'state'|'door'|'remote'|'cooldown'|'armed'|null,
 *   deadlineMs:number|null }}
 *   `blocked` nennt eine zwingende Voraussetzung, die gerade nicht erfüllt ist (fürs Widget: Knopf ausgegraut mit
 *   Grund, statt ihn einfach nichts tun zu lassen). `deadlineMs` ist die geplante Startzeit, auch wenn eine
 *   Voraussetzung gerade fehlt (für «geplant um HH:MM» in der Anzeige).
 *
 * `forceNow` (manueller Start, z. B. Widget-Knopf): überspringt die Abkühlpause und die PV-/Preis-Wahl - startet
 * sofort, sobald die zwingenden Voraussetzungen (Status/Fernbedienung/Tür) erfüllt sind. Ein bewusster Klick zählt
 * mehr als die automatische Abkühlpause (die nur die automatische Logik vor sich selbst schützt, nicht vor einer
 * gewollten zweiten Ladung).
 */
function decideProgram({
  cfg, st, remoteValue, doorValue, stateValue, exportW, slots, nowMs, tz = 'Europe/Zurich', forceNow = false, deviceAvailable = true,
}) {
  const p = cfg;
  const day = localDateKey(new Date(nowMs), tz);
  if (st.programDay !== day) {
    // Tageswechsel: nur die Zeit-Zähler zurücksetzen. Die Automatik bleibt (sie kann über Mitternacht gelten, z. B. am Abend
    // eingeschaltet für einen Start um 04:00), sie endet mit dem Lauf oder nach der Startzeit samt Nachfrist.
    st.programDay = day; st.okSince = null; st.badSince = null;
  }
  // Automatik an, aber keine Zeit gewählt: einmal die günstigste der nächsten Stunden nehmen und dabei bleiben.
  // Ohne Preise bleibt sie offen (Start dann bei Überschuss; nach Ablauf der Stunden auf jeden Fall).
  const rangeH = Number.isFinite(st.armWaitH) && st.armWaitH > 0 ? st.armWaitH : START_HOURS;
  if (st.programArmed && !Number.isFinite(st.startAt)) {
    if (!Number.isFinite(st.armedAt)) st.armedAt = nowMs;
    const picked = pickStart(slots, nowMs, p.durationH, rangeH);
    if (picked !== null) st.startAt = picked;
    else if (nowMs >= st.armedAt + rangeH * HOUR_MS) st.startAt = st.armedAt + rangeH * HOUR_MS;
  }
  const startAt = st.programArmed && Number.isFinite(st.startAt) ? st.startAt : null;
  // Automatik abgelaufen: Startzeit samt Nachfrist vorbei und nicht gestartet (z. B. Maschine nie bereit gemeldet)
  if (startAt !== null && nowMs > startAt + EXPIRE_GRACE_MS) {
    disarm(st);
    st.okSince = null;
    return {
      start: false, reason: 'Automatik abgelaufen: die Startzeit ist vorbei, es wurde nicht gestartet', blocked: 'armed', deadlineMs: null, disarmed: true,
    };
  }
  // Läuft das Gerät schon (von Hand gestartet, oder noch vom letzten Mal)? Dann nicht nochmals einen Befehl senden.
  // Nur wenn eine Status-Capability gewählt ist - sonst kennen wir den Ist-Zustand des Geräts gar nicht.
  // Gross-/Kleinschreibung und Leerzeichen zählen nicht (Geräte melden «Ready To Start», eingegeben wird oft «Ready to Start»), wie bei Fernbedienung und Tür
  const norm = (v) => (v === null || v === undefined ? null : String(v).trim().toLowerCase());
  if (p.stateCapability && norm(stateValue) !== norm(p.stateIdleValue)) {
    st.okSince = null;
    // Bei eingeschalteter Automatik war das Gerät nach dem Einschalten bereit und läuft jetzt (von Hand oder über einen anderen
    // Flow gestartet): die Automatik ausschalten. Sonst würde sie nach dem Lauf, sobald die Maschine wieder «bereit» meldet
    // (ausgeräumt, Tür zu), im Fenster noch einmal starten (z. B. ein leerer Lauf zum Fristende). Lief das Gerät schon beim
    // Einschalten (nie bereit gesehen), bleibt die Automatik an und wartet wie bisher.
    if (st.programArmed && Number.isFinite(st.idleSeenAt) && st.idleSeenAt >= st.armedAt && RUNNING_STATE.test(norm(stateValue) || '')) {
      disarm(st);
      return {
        start: false, reason: `Gerät läuft schon (Status: ${stateValue}): Automatik ausgeschaltet`, blocked: 'state', deadlineMs: null, disarmed: true,
      };
    }
    // Meldet Homey das Gerät als nicht verfügbar (aus, Ruhezustand), ist der letzte Status meist veraltet: manche Geräte
    // senden nach dem Programmende keinen Endstatus mehr und bleiben auf «Running», bis sie wieder eingeschaltet werden.
    const shown = stateValue === null || stateValue === undefined ? 'unbekannt' : stateValue;
    return {
      start: false,
      reason: deviceAvailable === false ? `Gerät nicht verfügbar (aus oder im Ruhezustand, letzter Status: ${shown})` : `Gerät nicht bereit (Status: ${shown})`,
      blocked: 'state',
      deadlineMs: startAt,
    };
  }
  if (p.stateCapability && st.programArmed) st.idleSeenAt = nowMs; // bereit gesehen, seit die Automatik an ist
  if (p.remoteCapability && String(remoteValue).trim().toLowerCase() !== String(p.remoteOkValue).trim().toLowerCase()) {
    st.okSince = null;
    return {
      start: false, reason: `Fernbedienung nicht aktiv (${remoteValue === null || remoteValue === undefined ? 'unbekannt' : remoteValue})`, blocked: 'remote', deadlineMs: startAt,
    };
  }
  if (p.doorCapability && String(doorValue).trim().toLowerCase() !== String(p.doorOkValue).trim().toLowerCase()) {
    st.okSince = null;
    return {
      start: false, reason: `Tür offen (${doorValue === null || doorValue === undefined ? 'unbekannt' : doorValue})`, blocked: 'door', deadlineMs: startAt,
    };
  }
  if (forceNow) {
    st.programStartedAt = nowMs;
    disarm(st); // der Lauf läuft: die Automatik wäre sonst nach der Abkühlpause für einen zweiten Start bereit
    return {
      start: true, reason: 'Manuell gestartet', blocked: null, deadlineMs: null,
    };
  }
  // Abkühlpause statt Tages-Limit: kein neuer Befehl, solange das letzte Programm noch laufen dürfte - danach
  // (auch mehrmals am selben Tag) wieder ganz normal möglich.
  if (st.programStartedAt) {
    const cooldownMs = p.durationH * 3600000;
    const elapsed = nowMs - st.programStartedAt;
    if (elapsed < cooldownMs) {
      return {
        start: false, reason: `kürzlich gestartet - wieder ab ${formatHM(st.programStartedAt + cooldownMs, tz)} möglich`, blocked: 'cooldown', deadlineMs: startAt,
      };
    }
  }
  if (!st.programArmed) {
    st.okSince = null;
    return {
      start: false, reason: 'bereit - Automatik ausgeschaltet (manuell starten oder Automatik einschalten)', blocked: 'armed', deadlineMs: null,
    };
  }
  // PV-Überschuss, mindestens startSustainS am Stück (gleiches Muster wie die anderen Verbraucher)
  const surplusOk = Number.isFinite(exportW) && exportW >= p.minSurplusW;
  if (surplusOk) {
    if (!st.okSince) st.okSince = nowMs;
  } else st.okSince = null;
  if (surplusOk && nowMs - st.okSince >= p.startSustainS * 1000) {
    st.programStartedAt = nowMs;
    disarm(st);
    return {
      start: true, reason: `Start bei PV-Überschuss (${Math.round(exportW)} W)`, blocked: null, deadlineMs: null,
    };
  }
  if (startAt === null) {
    return {
      start: false, reason: 'wartet auf PV-Überschuss oder Preise für die Startzeit', blocked: null, deadlineMs: null,
    };
  }
  const n = Math.max(1, Math.round(p.durationH * 4));
  const prices = (slots || []).filter((x) => x.start >= startAt && x.start < startAt + n * SLOT_MS && Number.isFinite(x.price));
  const avg = prices.length === n ? prices.reduce((sum, x) => sum + x.price, 0) / n : null;
  const label = avg === null ? formatHM(startAt, tz) : `${formatHM(startAt, tz)}, Ø ${avg.toFixed(1)} Rp.`;
  if (nowMs >= startAt) {
    st.programStartedAt = nowMs;
    disarm(st);
    return {
      start: true, reason: `Start: gewählte Zeit erreicht (${label})`, blocked: null, deadlineMs: null,
    };
  }
  return {
    start: false, reason: `wartet auf PV-Überschuss oder die gewählte Zeit (${label})`, blocked: null, deadlineMs: startAt,
  };
}

module.exports = {
  DEFAULTS, START_HOURS, normalizeProgram, decideProgram, cheapestBlock, startOptions, pickStart, nextLocalTime, disarm, localTimeOn, EXPIRE_GRACE_MS,
};
