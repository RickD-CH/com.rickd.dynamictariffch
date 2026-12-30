'use strict';

/**
 * Zustand des EMS für das Gerät "Energiemanagement" (rein, ohne Homey).
 * Der Modus kommt aus dem Wallbox-Lauf; er ist die Zusammenfassung für Kachel und Flows.
 * Werte, die gerade nicht vorliegen, sind null: das Gerät behält den letzten Wert kurz und leert ihn dann (drivers/ems/device.js).
 * Ausgeschaltet gibt es keine aktuellen Werte, auch Preis und Prognose werden dann nicht nachgeführt.
 */

const MODES = ['disabled', 'idle', 'holding', 'solar_ev', 'instant_ev', 'battery_priority', 'error'];

const finite = (v) => (Number.isFinite(v) ? v : null);
const round = (v, d = 0) => (finite(v) === null ? null : Math.round(v * 10 ** d) / 10 ** d);

/**
 * @param {{enabled:boolean, charger:object|null, chargeNow:boolean, chargeMode?:string, backupReserve?:boolean, priceRp?:number|null,
 *          forecast?:{todayKwh:number|null, tomorrowKwh:number|null, nowKw:number|null}}} p
 *   charger = Ergebnis von runner.chargerCurrent (null vor dem ersten Lauf oder ohne Steuerung der Wallbox)
 *   readings = Messwerte des letzten Laufs { gridW, pvW, houseW, batteryW, releasedW } (null vor dem ersten Lauf)
 *   reserveIdle = Notstrom-Reserve ist ein, aber die Batterie-Steuerung sendet nichts
 *   `pending` im Ergebnis: es ist noch nichts gerechnet, Modus und Überschuss sind noch nicht bekannt
 */
const CHARGING = ['solar_ev', 'instant_ev'];

/** Überschuss (W): was ins Netz geht, ohne den Strom, der gerade aus der Batterie kommt. */
function surplusOf(gridW, batteryW) {
  if (finite(gridW) === null) return 0;
  const fromBattery = finite(batteryW) === null ? 0 : Math.max(0, -batteryW);
  return Math.max(0, Math.round(-gridW - fromBattery));
}

function buildDeviceState({
  enabled, charger, chargeNow, chargeMode: mode0 = null, backupReserve = false, priceRp = null, forecast = null,
  readings = null, reserveIdle = false,
}) {
  const f = forecast || {};
  const common = {
    chargeNow: chargeNow === true,
    chargeMode: mode0 || (chargeNow === true ? 'now' : 'auto'),
    backupReserve: backupReserve === true,
    priceRp: round(priceRp, 1),
    pvTodayKwh: round(f.todayKwh, 1),
    pvTomorrowKwh: round(f.tomorrowKwh, 1),
    pvNowKw: round(f.nowKw, 2),
  };
  const none = {
    pvW: null, houseW: null, gridW: null, batteryW: null, releasedW: null,
  };
  if (!enabled) {
    return {
      enabled: false, mode: 'disabled', text: 'Ausgeschaltet', surplusW: 0, ...common, ...none, priceRp: null, pvTodayKwh: null, pvTomorrowKwh: null, pvNowKw: null,
    };
  }
  if (!charger && !readings) {
    return {
      enabled: true, pending: true, mode: 'idle', text: 'Wartet auf den ersten Lauf', surplusW: 0, ...none, ...common,
    };
  }
  const v = charger || readings;
  const mine = charger ? charger.mine : { mode: 'idle', reason: 'Wallbox: vom EMS nicht gesteuert' };
  const mode = mine && MODES.includes(mine.mode) ? mine.mode : 'idle';
  let text = (mine && mine.reason) || '';
  // «Lädt mit Solarstrom» ist hier nur gerechnet: im Testmodus (oder ohne freigegebene Wallbox) geht kein Befehl hinaus
  if (charger && charger.live === false && CHARGING.includes(mode)) text = text ? `Testmodus · ${text}` : 'Testmodus';
  if (reserveIdle) text = `${text ? `${text} · ` : ''}Notstrom-Reserve ohne Wirkung (Batterie-Steuerung aus)`;
  return {
    enabled: true,
    mode,
    text,
    surplusW: surplusOf(v.gridW, v.batteryW),
    pvW: round(v.pvW),
    houseW: round(v.houseW),
    gridW: round(v.gridW),
    batteryW: round(v.batteryW),
    releasedW: round(v.releasedW),
    ...common,
  };
}

const CHARGE_MODES = ['auto', 'surplus', 'now'];

/** Lademodus des E-Autos aus der Konfiguration: 'now' = Sofort laden, 'surplus' = «Netz nachladen» aus, sonst 'auto'. */
function chargeModeOf(cfg) {
  if (cfg && cfg.charger && cfg.charger.chargeNow === true) return 'now';
  const schedule = cfg && cfg.car && cfg.car.schedule;
  return schedule && schedule.gridCharge === false ? 'surplus' : 'auto';
}

module.exports = {
  buildDeviceState, chargeModeOf, MODES, CHARGE_MODES,
};
