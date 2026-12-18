'use strict';

/**
 * Batterieleistung aus beliebigen Geräte-Feldern lesen und auf eine Form bringen:
 *   powerW     + lädt, - entlädt (oder null, wenn kein Leistungswert da ist)
 *   direction  'charging' | 'discharging' | 'idle' | null
 *   source     woher der Wert kommt ('power' | 'split' | 'state' | 'none')
 *
 * Herstellerneutral. Das SDK sieht für Batterien `measure_power` vor (+ lädt, - entlädt) und als Ersatz
 * `battery_charging_state` (charging / discharging / idle). Manche Apps liefern Laden und Entladen getrennt
 * (zwei positive Felder): dafür gibt es den Modus «split». Reine Funktion, keine Homey-Aufrufe.
 *
 * Einstellung `battery.power`:
 *   mode               'auto' (Standard) | 'split'
 *   invert             Vorzeichen umkehren (Apps, die gegen die Regel liegen); gilt für 'auto'
 *   powerCapability    nur 'auto': Feld mit der Batterieleistung (leer = measure_power). Für kombinierte Wechselrichter-Geräte, bei denen
 *                      measure_power die Solarleistung ist und die Batterie in einem anderen Feld steht
 *   chargeCapability   nur 'split': Feld mit der Ladeleistung (W, positiv)
 *   dischargeCapability nur 'split': Feld mit der Entladeleistung (W, positiv)
 */

const STATE_CAP = 'battery_charging_state';
const POWER_CAP = 'measure_power';
const IDLE_BAND_W = 50; // darunter gilt die Batterie als ruhend

const DEFAULT_POWER = Object.freeze({
  mode: 'auto', invert: false, powerCapability: '', chargeCapability: '', dischargeCapability: '',
});

const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const numOf = (c) => {
  if (!c) return null;
  const n = Number(c.value);
  return c.value !== null && c.value !== undefined && c.value !== '' && Number.isFinite(n) ? n : null;
};

/** Einstellung prüfen und mit Standardwerten füllen. */
function normalizePower(p) {
  const s = p && typeof p === 'object' ? p : {};
  const mode = s.mode === 'split' ? 'split' : 'auto';
  return {
    mode,
    invert: s.invert === true,
    powerCapability: String(s.powerCapability || '').trim(),
    chargeCapability: String(s.chargeCapability || '').trim(),
    dischargeCapability: String(s.dischargeCapability || '').trim(),
  };
}

/** Text von `battery_charging_state` auf eine Richtung abbilden (null, wenn unbekannt). */
function directionOfState(v) {
  const s = String(v === null || v === undefined ? '' : v).toLowerCase();
  if (!s) return null;
  if (s.includes('discharg')) return 'discharging';
  if (s.includes('charg')) return 'charging';
  if (s.includes('idle') || s.includes('standby') || s === 'off') return 'idle';
  return null;
}

const flip = (d) => (d === 'charging' ? 'discharging' : (d === 'discharging' ? 'charging' : d));

function directionOfPower(w) {
  if (!fin(w)) return null;
  if (w > IDLE_BAND_W) return 'charging';
  if (w < -IDLE_BAND_W) return 'discharging';
  return 'idle';
}

/**
 * @param {Object<string,{value:*}>} caps  Capabilities des Batterie-Geräts
 * @param {object} cfg                     battery.power
 * @returns {{ powerW:number|null, direction:string|null, source:string }}
 */
function readBatteryPower(caps, cfg) {
  const c = caps || {};
  const p = normalizePower(cfg);
  const sign = p.invert ? -1 : 1;
  if (p.mode === 'split') {
    const ch = numOf(c[p.chargeCapability]);
    const dis = numOf(c[p.dischargeCapability]);
    if (ch !== null || dis !== null) {
      // Beide Felder als Beträge: manche Apps melden das Entladen negativ
      const w = Math.abs(ch || 0) - Math.abs(dis || 0);
      return { powerW: w, direction: directionOfPower(w), source: 'split' };
    }
    return { powerW: null, direction: null, source: 'none' };
  }
  const w = numOf(c[p.powerCapability || POWER_CAP]);
  if (w !== null) {
    const signed = w * sign;
    return { powerW: signed, direction: directionOfPower(signed), source: 'power' };
  }
  const d = c[STATE_CAP] ? directionOfState(c[STATE_CAP].value) : null;
  if (d) return { powerW: null, direction: p.invert ? flip(d) : d, source: 'state' };
  return { powerW: null, direction: null, source: 'none' };
}

module.exports = {
  DEFAULT_POWER, normalizePower, readBatteryPower, directionOfState, STATE_CAP, POWER_CAP, IDLE_BAND_W,
};
