'use strict';

/**
 * Wirkungsprüfung der Batterie: tut die Batterie, was das EMS befohlen hat? Herstellerneutral: gelesen werden nur
 * Ladestand (SoC) und, wenn vorhanden, die Batterieleistung (+ lädt, - entlädt). Keine Register, keine festen Geräte-IDs,
 * keine Homey-Aufrufe (Zustand im Speicher, `nowMs` von aussen).
 *
 * Geprüft wird nur, wenn der Befehl wirklich live gesendet wurde:
 *   - «Laden»: Der Ladestand muss steigen (mindestens 1 % in 30 Minuten) oder die Batterie muss mit mindestens 150 W laden
 *     (oder als «lädt» gemeldet sein, wenn sie nur eine Richtung meldet), sobald die Anlaufzeit (20 Minuten) vorbei ist.
 *     Ziel erreicht oder fast voll (ab 95 %) zählt als erfüllt: eine fast volle Batterie nimmt weniger Strom an, das ist ihre Grenze.
 *   - «Halten» und «Normal mit gesperrter Entladung» (Auto lädt): Die Batterie darf nicht entladen
 *     (nicht mehr als 200 W über die letzten 10 Minuten, Anlaufzeit 10 Minuten; oder als «entlädt» gemeldet).
 *     Steigt dabei der Ladestand, widerspricht das der Leistungsangabe (Vorzeichen vertauscht?): «unbekannt», kein Alarm.
 *   - «Normal» ohne Sperre: keine Prüfung (Laden mit Solarstrom und Entladen sind beides erlaubt).
 * Ohne brauchbare Messwerte bleibt das Ergebnis `unknown`, nie ein Fehlalarm.
 */

const MIN = 60 * 1000;
const GRACE_CHARGE_MS = 20 * MIN;
const GRACE_LOCK_MS = 10 * MIN;
const WINDOW_MS = 30 * MIN;
const MIN_COVER_MS = 15 * MIN; // so lange muss der SoC-Verlauf mindestens abgedeckt sein
const LOCK_WINDOW_MS = 10 * MIN;
const KEEP_MS = 45 * MIN;
const MIN_RISE_PCT = 1;
const MIN_CHARGE_W = 150;
const MAX_LOCK_DISCHARGE_W = 200;
const FULL_SOC = 95; // ab hier nimmt jede Batterie weniger an: kein Fehler

/** Zustand der Prüfung (im Speicher, nicht persistent). */
function makeFollowState() {
  return { key: null, since: null, samples: [] };
}

/** Was erwartet wird: 'charge', 'lock' oder null (keine Prüfung). */
function expectation(mode, locked) {
  if (mode === 'charge') return 'charge';
  if (mode === 'hold' || (mode === 'normal' && locked)) return 'lock';
  return null;
}

const fin = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * @param {object} p
 * @param {object} p.st       Zustand (makeFollowState)
 * @param {string|null} p.mode  zuletzt gesendeter Modus (charge / hold / normal)
 * @param {boolean} p.locked  «Normal» ging mit gesperrter Entladung raus
 * @param {boolean} p.live    Befehle gehen wirklich raus
 * @param {number} p.nowMs
 * @param {number|null} p.soc    Ladestand %
 * @param {number|null} p.powerW Batterieleistung W (+ lädt), null = nicht verfügbar
 * @param {string|null} p.direction 'charging' | 'discharging' | 'idle' | null (nur wenn keine Leistung da ist)
 * @param {number|null} p.target Ziel-SoC % (nur Laden)
 * @returns {{ state:'off'|'waiting'|'unknown'|'ok'|'deviates', kind:'charge'|'lock'|null, reason:string }}
 */
function stepBatteryFollow({
  st, mode, locked = false, live, nowMs, soc = null, powerW = null, direction = null, target = null,
}) {
  const kind = expectation(mode, locked);
  if (!live || !kind) {
    st.key = null; st.since = null; st.samples = [];
    return { state: 'off', kind: null, reason: '' };
  }
  const key = kind; // der Ziel-SoC darf sich zwischen den Läufen ändern, ohne die Anlaufzeit neu zu starten
  if (key !== st.key) {
    st.key = key; st.since = nowMs; st.samples = [];
  }
  const dir = fin(powerW) ? null : (direction === 'charging' || direction === 'discharging' || direction === 'idle' ? direction : null);
  if (fin(soc) || fin(powerW) || dir) st.samples.push({ t: nowMs, soc: fin(soc) ? soc : null, powerW: fin(powerW) ? powerW : null, dir });
  st.samples = st.samples.filter((s) => nowMs - s.t <= KEEP_MS);

  const elapsed = nowMs - st.since;

  if (kind === 'charge') {
    if (fin(soc) && fin(target) && soc >= target - 1) return { state: 'ok', kind, reason: 'Ziel erreicht' };
    if (fin(soc) && soc >= FULL_SOC) return { state: 'ok', kind, reason: 'fast voll' };
    if (elapsed < GRACE_CHARGE_MS) return { state: 'waiting', kind, reason: 'Anlaufzeit' };
    if ((fin(powerW) && powerW >= MIN_CHARGE_W) || dir === 'charging') return { state: 'ok', kind, reason: 'lädt' };
    const socs = st.samples.filter((s) => s.soc !== null && nowMs - s.t <= WINDOW_MS);
    const oldest = socs[0];
    const covered = oldest ? nowMs - oldest.t : 0;
    if (oldest && covered >= MIN_COVER_MS && soc - oldest.soc >= MIN_RISE_PCT) return { state: 'ok', kind, reason: 'Ladestand steigt' };
    if (fin(powerW) || dir || (oldest && covered >= MIN_COVER_MS)) {
      return { state: 'deviates', kind, reason: 'Ladestand und Leistung zeigen kein Laden' };
    }
    return { state: 'unknown', kind, reason: 'keine brauchbaren Messwerte' };
  }

  // lock: nicht entladen
  if (elapsed < GRACE_LOCK_MS) return { state: 'waiting', kind, reason: 'Anlaufzeit' };
  // Je Messung: entlädt sie? Aus der Leistung (≤ -200 W) oder, ohne Leistung, aus der gemeldeten Richtung.
  const dis = (x) => (x.powerW !== null ? x.powerW <= -MAX_LOCK_DISCHARGE_W : (x.dir ? x.dir === 'discharging' : null));
  const recent = st.samples.filter((x) => dis(x) !== null && nowMs - x.t <= LOCK_WINDOW_MS);
  if (recent.length < 2) return { state: 'unknown', kind, reason: 'keine Batterieleistung' };
  if (recent.every((x) => dis(x) === true)) {
    // Steigt der Ladestand, lädt die Batterie in Wirklichkeit: Vorzeichen oder Richtung der App sind dann vertauscht
    const socs = st.samples.filter((x) => x.soc !== null);
    if (socs.length >= 2 && socs[socs.length - 1].soc - socs[0].soc >= MIN_RISE_PCT) {
      return { state: 'unknown', kind, reason: 'Vorzeichen widersprüchlich' };
    }
    return { state: 'deviates', kind, reason: 'entlädt trotz Sperre' };
  }
  return { state: 'ok', kind, reason: 'entlädt nicht' };
}

module.exports = {
  makeFollowState,
  expectation,
  stepBatteryFollow,
  GRACE_CHARGE_MS,
  GRACE_LOCK_MS,
  WINDOW_MS,
  MIN_RISE_PCT,
  MIN_CHARGE_W,
  MAX_LOCK_DISCHARGE_W,
};
