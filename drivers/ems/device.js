'use strict';

const Homey = require('homey');
const { translate, userLang } = require('../../lib/ems/reasons');

/**
 * Gerät "Energiemanagement": zeigt den Zustand des EMS-Moduls und schaltet es ein/aus.
 * Die Logik liegt im EmsController (lib/ems); das Gerät meldet sich dort an (attachDevice).
 */
// Alle Capabilities des Geräts in Anzeigereihenfolge. Fehlende werden beim Start ergänzt, damit ein
// schon gekoppeltes Gerät nach einem Update die neuen Werte bekommt.
const CAPABILITIES = [
  'onoff', 'ems_charge_mode', 'ems_backup_reserve', 'ems_mode', 'ems_status_text', 'ems_surplus', 'ems_released',
  'ems_pv_power', 'ems_house_power', 'ems_grid_power', 'ems_battery_power', 'ems_price',
  'ems_pv_today', 'ems_pv_tomorrow', 'ems_pv_now',
];

// Capabilities, die es früher gab: werden bei einem schon gekoppelten Gerät beim Start entfernt.
// ems_charge_now (Schalter «Sofort laden») ist im Lademodus aufgegangen; die Flow-Karten dazu bleiben.
const REMOVED = ['ems_charge_now'];

// So lange bleibt ein Messwert ohne neue Meldung stehen (ein kurzer Aussetzer des Zählers soll keine Lücke geben), danach wird er leer
const STALE_MS = 5 * 60 * 1000;

class EmsDevice extends Homey.Device {
  async onInit() {
    for (const cap of CAPABILITIES) {
      if (!this.hasCapability(cap)) await this.addCapability(cap).catch((err) => this.error(`Capability ${cap} ergänzen:`, err && err.message));
    }
    for (const cap of REMOVED) {
      if (this.hasCapability(cap)) await this.removeCapability(cap).catch((err) => this.error(`Capability ${cap} entfernen:`, err && err.message));
    }
    this._lastMode = this.getCapabilityValue('ems_mode');
    this._lastChargeMode = this.getCapabilityValue('ems_charge_mode');

    this.registerCapabilityListener('onoff', async (value) => {
      this._ems().setEnabled(value === true);
    });
    this.registerCapabilityListener('ems_charge_mode', async (value) => {
      this._lastChargeMode = value; // die eigene Wahl löst den Auslöser nicht doppelt aus
      await this._ems().setChargeMode(value);
      this._fireChargeMode(value);
    });
    this.registerCapabilityListener('ems_backup_reserve', async (value) => {
      await this._ems().setBackupReserve(value === true);
    });

    this._ems().attachDevice(this);
  }

  _ems() {
    const { app } = this.homey;
    if (!app || !app.ems) throw new Error('Energiemanagement nicht bereit');
    return app.ems;
  }

  async onDeleted() {
    try {
      this._ems().deleteDevice(this);
    } catch (err) { /* App wird gerade beendet */ }
  }

  async onUninit() {
    try {
      this._ems().detachDevice(this);
    } catch (err) { /* App wird gerade beendet */ }
  }

  async _set(cap, value) {
    if (!this.hasCapability(cap) || this.getCapabilityValue(cap) === value) return;
    await this.setCapabilityValue(cap, value).catch((err) => this.error(`Capability ${cap}:`, err && err.message));
  }

  /**
   * Zustand aus dem Controller übernehmen.
   * @param {{enabled:boolean, mode:string, text:string, surplusW:number, chargeNow:boolean, backupReserve:boolean}} s
   */
  async publish(s) {
    await this._set('onoff', s.enabled);
    await this._set('ems_status_text', s.text || '');
    // Nach einem Neustart oder dem Einschalten ist noch nichts gerechnet: Modus und Überschuss erst setzen, wenn sie bekannt sind
    // (sonst löst der Zwischenstand «Bereit» den Auslöser für den Moduswechsel aus)
    if (!s.pending) await this._set('ems_surplus', s.surplusW);
    await this._set('ems_backup_reserve', s.backupReserve);
    if (s.chargeMode) {
      const switched = !!this._lastChargeMode && this._lastChargeMode !== s.chargeMode;
      this._lastChargeMode = s.chargeMode;
      await this._set('ems_charge_mode', s.chargeMode);
      if (switched) this._fireChargeMode(s.chargeMode);
    }
    // Messwerte und Prognose: setzen, was vorliegt; was länger fehlt (oder bei ausgeschaltetem EMS sofort), wird leer statt veraltet
    const values = {
      ems_released: s.releasedW,
      ems_pv_power: s.pvW,
      ems_house_power: s.houseW,
      ems_grid_power: s.gridW,
      ems_battery_power: s.batteryW,
      ems_price: s.priceRp,
      ems_pv_today: s.pvTodayKwh,
      ems_pv_tomorrow: s.pvTomorrowKwh,
      ems_pv_now: s.pvNowKw,
    };
    const now = Date.now();
    this._missingSince = this._missingSince || {};
    for (const [cap, v] of Object.entries(values)) {
      if (v !== null && v !== undefined) {
        delete this._missingSince[cap];
        await this._set(cap, v);
      } else {
        if (!this._missingSince[cap]) this._missingSince[cap] = now;
        if (!s.enabled || now - this._missingSince[cap] >= STALE_MS) await this._set(cap, null);
      }
    }
    if (s.pending) return;
    const changed = this._lastMode !== null && this._lastMode !== undefined && this._lastMode !== s.mode;
    await this._set('ems_mode', s.mode);
    this._lastMode = s.mode;
    if (changed) {
      this.homey.flow.getDeviceTriggerCard('ems_mode_changed')
        .trigger(this, { mode: s.mode, status: s.text || '' })
        .catch((err) => this.error('Trigger ems_mode_changed:', err && err.message));
    }
  }

  /** Lademodus gewechselt (Auslöser mit dem Namen des Modus in der Sprache der Nutzerin). */
  _fireChargeMode(mode) {
    const names = {
      auto: { en: 'Automatic', de: 'Automatik', fr: 'Automatique', it: 'Automatico' },
      surplus: { en: 'Surplus only', de: 'Nur Überschuss', fr: 'Surplus seulement', it: 'Solo surplus' },
      now: { en: 'Charge now', de: 'Sofort laden', fr: 'Charger maintenant', it: 'Ricarica subito' },
    };
    const name = (names[mode] && (names[mode][userLang(this.homey)] || names[mode].en)) || String(mode);
    this.homey.flow.getDeviceTriggerCard('ems_charge_mode_changed')
      .trigger(this, { mode: name })
      .catch((err) => this.error('Trigger ems_charge_mode_changed:', err && err.message));
  }

  /** SG-Ready-Zustand gewechselt (normal, boost, forced). */
  fireSgReady(state, status) {
    this.homey.flow.getDeviceTriggerCard('ems_sgready_changed')
      .trigger(this, { state: String(state || ''), status: String(status || '') })
      .catch((err) => this.error('Trigger ems_sgready_changed:', err && err.message));
  }

  /** Warmwasser-Programm gestartet oder beendet. */
  fireDhw(running, status) {
    this.homey.flow.getDeviceTriggerCard('ems_dhw_changed')
      .trigger(this, { running: running === true, status: String(status || '') })
      .catch((err) => this.error('Trigger ems_dhw_changed:', err && err.message));
  }

  /** Ein neues Problem (einmal je Problem). */
  fireError(area, message) {
    this.homey.flow.getDeviceTriggerCard('ems_error')
      .trigger(this, { area: String(area || ''), message: String(message || '') })
      .catch((err) => this.error('Trigger ems_error:', err && err.message));
  }

  /** Hausanschluss: Grenze überschritten, Wallbox gedrosselt oder ein Gerät ausgeschaltet. */
  fireFuse(current, phase, action, live) {
    this.homey.flow.getDeviceTriggerCard('ems_fuse_overload')
      .trigger(this, {
        current: Number(current) || 0, phase: Number(phase) || 0, action: String(action || ''), live: live === true,
      })
      .catch((err) => this.error('Trigger ems_fuse_overload:', err && err.message));
  }

  /** Das E-Auto hat sein Ziel erreicht. */
  fireCarTargetReached(soc, target) {
    this.homey.flow.getDeviceTriggerCard('ems_car_target_reached')
      .trigger(this, { soc: Number(soc) || 0, target: Number(target) || 0 })
      .catch((err) => this.error('Trigger ems_car_target_reached:', err && err.message));
  }

  /** Ladevorgang beendet (Auto abgesteckt). */
  fireChargeFinished(s) {
    this.homey.flow.getDeviceTriggerCard('ems_charge_finished')
      .trigger(this, {
        kwh: s.kwh,
        solar: s.solarPct === null ? 0 : s.solarPct,
        cost: s.chf,
        minutes: Math.round((s.end - s.start) / 60000),
        charge_minutes: Number.isFinite(s.chargeMin) ? s.chargeMin : Math.round((s.end - s.start) / 60000),
        avg_price: Number.isFinite(s.avgRp) ? s.avgRp : 0,
        soc_from: Number.isFinite(s.socFrom) ? s.socFrom : 0,
        soc_to: Number.isFinite(s.socTo) ? s.socTo : 0,
      })
      .catch((err) => this.error('Trigger ems_charge_finished:', err && err.message));
  }

  /** Die Automatik eines Programm-Geräts ist abgelaufen (Wartezeit vorbei, nicht gestartet). */
  fireProgramExpired(e) {
    this.homey.flow.getDeviceTriggerCard('ems_program_expired')
      .trigger(this, { name: String(e.name || ''), reason: translate(String(e.reason || ''), userLang(this.homey)) })
      .catch((err) => this.error('Trigger ems_program_expired:', err && err.message));
  }

  /** Ein Verbraucher wurde (im Testbetrieb oder live) ein- oder ausgeschaltet. */
  fireConsumerSwitched(e) {
    this.homey.flow.getDeviceTriggerCard('ems_consumer_switched')
      .trigger(this, {
        // ein Programm-Start (Geschirrspüler & Co.) ist ein Einschalten: «on» (früher fälschlich «off»)
        name: e.name, state: e.cmd === 'on' || e.cmd === 'program' ? 'on' : 'off', live: e.live === true, reason: e.reason || '',
      })
      .catch((err) => this.error('Trigger ems_consumer_switched:', err && err.message));
  }
}

module.exports = EmsDevice;
module.exports.CAPABILITIES = CAPABILITIES;
