'use strict';

/**
 * Messprotokoll zum Ladestand des Autos: Was meldet das Auto, was hat die App gerechnet, und wie viel Energie lieferte die Wallbox?
 * Ein Eintrag je Meldung des Autos sowie bei Beginn und Ende der Ladeleistung, solange das Auto angesteckt ist.
 * Nur Aufzeichnung, kein Entscheid hängt daran. Abrufbar über `/ems/charge-log` (`carLog`).
 *
 * Eintrag: at Zeitpunkt · kind 'watch' (Beobachtung beginnt: angesteckt oder App gestartet), 'report' (Meldung des Autos), 'start', 'stop'
 *   (Ladeleistung), 'end' (abgesteckt) · soc gemeldeter Ladestand · carAt Zeitpunkt der Meldung laut Homey · est gerechneter Stand
 *   (bei 'report' der letzte VOR der Meldung) · kwh aus der Leistung gerechnete Energie seit 'watch' · meter Zählerstand der Wallbox
 *   (null ohne `meter_power`) · w Leistung · mode Lademodus der App · car Zustand des Ladeziels
 */

const STORE_KEY = 'carSocLog';
const KEEP = 300;
const CHARGING_W = 100;
const MAX_STEP_MS = 6 * 60 * 1000; // grössere Lücken werden nicht hochgerechnet (wie im Ladeprotokoll)

const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const round = (v, d) => (v === null ? null : Math.round(v * 10 ** d) / 10 ** d);

class CarSocLog {
  constructor({ store = null, log = () => {} } = {}) {
    this.store = store;
    this.log = log;
    this.entries = [];
    this._s = null; // laufende Beobachtung { soc, carAt, est, charging, kwh, last }
    try {
      const v = store ? store.get(STORE_KEY) : null;
      if (Array.isArray(v)) this.entries = v.filter((e) => e && Number.isFinite(e.at)).slice(-KEEP);
    } catch (err) { /* leer starten */ }
  }

  /** Ein Lauf. Ist die Wallbox nicht lesbar, wird nichts geschrieben und nichts hochgerechnet. */
  record({
    nowMs, read, connected, powerW, soc, carAt = null, est = null, meterKwh = null, mode = null, state = null,
  }) {
    const w = num(powerW);
    if (!read || w === null) {
      if (this._s) this._s.last = null;
      return;
    }
    const added = [];
    const add = (kind, over = {}) => added.push({
      at: nowMs, kind, soc: num(soc), carAt, est: num(est), kwh: round(this._s.kwh, 3), meter: round(num(meterKwh), 3), w: Math.round(w), mode, car: state, ...over,
    });
    const charging = w > CHARGING_W;
    if (!this._s) {
      if (!connected) return;
      this._s = {
        soc: num(soc), carAt, est: num(est), charging, kwh: 0, last: nowMs,
      };
      add('watch');
    } else {
      const s = this._s;
      if (s.last !== null) s.kwh += (Math.max(0, w) * Math.min(MAX_STEP_MS, Math.max(0, nowMs - s.last))) / 3.6e9;
      s.last = nowMs;
      // Neue Meldung: Homey nennt einen neuen Zeitpunkt, auch wenn der Wert gleich bleibt
      if (num(soc) !== null && (num(soc) !== s.soc || (carAt !== null && carAt !== s.carAt))) add('report', { est: s.est });
      if (charging !== s.charging) add(charging ? 'start' : 'stop');
      if (num(soc) !== null) {
        s.soc = num(soc);
        s.carAt = carAt;
      }
      s.est = num(est);
      s.charging = charging;
      if (!connected) add('end');
    }
    if (!connected) this._s = null;
    if (added.length) this._append(added);
  }

  _append(added) {
    this.entries = this.entries.concat(added).slice(-KEEP);
    if (!this.store) return;
    try {
      this.store.set(STORE_KEY, this.entries);
    } catch (err) {
      this.log(`[EMS] Messprotokoll Auto speichern: ${err && err.message}`);
    }
  }
}

module.exports = { CarSocLog, KEEP };
