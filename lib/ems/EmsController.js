'use strict';

const { translate, userLang } = require('./reasons');
const { normalizeConfig, applyToggle } = require('./Config');
const { getPriceDevice } = require('../PriceDevice');
const { priceDays } = require('./planner/dhw');
const { nextLocalTime } = require('./planner/program');
const { PriceFeed } = require('./PriceFeed');
const { PvFeed } = require('./PvFeed');
const { Inputs } = require('./Inputs');
const { ShadowLog } = require('./ShadowLog');
const { EmsRunner } = require('./EmsRunner');
const { Actuators } = require('./Actuators');
const { listCommands, groupTitle } = require('./commands');
const { commandFlowStatus, triggerFlowStatus } = require('./commandFlows');
const { refIssues, clearRef } = require('./refCheck');
const { buildDeviceState, chargeModeOf, CHARGE_MODES } = require('./DeviceState');
const { PlanLog } = require('./PlanLog');
const { PvAccuracy } = require('./PvAccuracy');
const { buildPlan } = require('./PlanView');
const {
  planJob, stepJob, nextDeadline, REPEATS,
} = require('./planner/jobs');
const { JobStore } = require('./JobStore');
const { limitA } = require('./planner/fuse');
const { buildOutlook } = require('./planner/gridOutlook');
const { outlookView } = require('../WidgetData');
const { localParts, addLocalDays, localDateKey } = require('../time');
const { DEFAULTS: BATTERY_DEFAULTS } = require('./planner/battery');

const SETTINGS_PREFIX = 'ems.';
const READ_ERROR_GRACE_MS = 2 * 60 * 1000; // «nicht lesbar» erst melden, wenn es anhält
const RELEASE_RETRY_MS = [1, 4, 10].map((m) => m * 60 * 1000); // Freigabe gescheitert: neue Versuche nach 1, 5 und 15 Minuten
const REF_CHECK_MS = 60 * 60 * 1000; // so oft werden die Verweise auf Geräte und Flows geprüft (lädt alle Geräte und Flows; zusätzlich frisch beim Öffnen und Speichern der Einstellungen)

/**
 * Hängt das EMS an die App: Konfiguration, Protokolle, Zeitplanung. Die Entscheidungslogik liegt
 * in lib/ems/planner/* (rein), die Ein- und Ausgänge in Inputs/Actuators.
 *
 * Das EMS läuft nur, wenn
 *   1. das Gerät "Energiemanagement" (drivers/ems) hinzugefügt wurde UND
 *   2. in der Konfiguration `enabled` gesetzt ist (das ist auch der Ein/Aus-Schalter des Geräts).
 * Sonst gibt es weder Timer noch Zugriffe, und die App verhält sich wie ohne EMS.
 */
class EmsController {
  /** @param {import('homey').App} app */
  constructor(app) {
    this.app = app;
    this.homey = app.homey;
    this._stopped = false;
    this._timer = null;
    this._chargerTimer = null;
    this.runner = null;
    this.emsDevice = null;
  }

  _store() {
    return {
      get: (k) => this.homey.settings.get(SETTINGS_PREFIX + k),
      set: (k, v) => this.homey.settings.set(SETTINGS_PREFIX + k, v),
    };
  }

  _device() {
    try {
      return getPriceDevice(this.homey);
    } catch (err) {
      return null;
    }
  }

  getConfig() {
    return normalizeConfig(this.homey.settings.get(`${SETTINGS_PREFIX}config`));
  }

  hasDevice() {
    return !!this.emsDevice;
  }

  /** Läuft das EMS gerade? Gerät vorhanden und eingeschaltet. */
  isActive() {
    return this.hasDevice() && this.getConfig().enabled;
  }

  /**
   * Die Konfiguration wurde von aussen ersetzt (Wiederherstellen einer Sicherung): was die App vorher gesteuert hat, freigeben,
   * Planung neu setzen und das Gerät nachführen. `before` ist die Konfiguration vor dem Ersetzen.
   */
  configReplaced(before) {
    this._noteSwitches(before || normalizeConfig(null), this.getConfig());
    this._releaseTransitions(before || normalizeConfig(null), this.getConfig());
    this._reschedule();
    this._publish();
  }

  /** Umgelegte Schalter ins Protokoll (EMS, Testmodus, «Befehle senden», Lademodus, Ziel, Wochenplan, Notstrom-Reserve). */
  _noteSwitches(before, after, why = '') {
    if (!this.runner || !this.runner.switchLog) return;
    try {
      this.runner.switchLog.configChanged(before, after, { why });
    } catch (err) {
      this.app.error('EMS-Protokoll:', err && err.message); // das Protokoll darf das Umschalten nie verhindern
    }
  }

  /** Handbefehle (Widget, Flow, «Jetzt rechnen») gehen nur bei laufendem EMS: sonst würden sie trotz «aus» live schalten. */
  _requireActive() {
    if (!this.runner) throw new Error('EMS nicht gestartet');
    if (!this.isActive()) throw new Error('Energiemanagement ist ausgeschaltet');
  }

  // ------------------------------------------------------------ Gerät "Energiemanagement"

  attachDevice(device) {
    this.emsDevice = device;
    this.app.log('EMS-Gerät angemeldet');
    this._reschedule();
    this._publish();
  }

  /** Das Gerät «Energiemanagement» wird gelöscht: zuerst alles freigeben, was die App selbst gesetzt hat. */
  deleteDevice(device) {
    if (this.emsDevice !== device) return;
    const cfg = this.getConfig();
    this._releaseTransitions(cfg, { ...cfg, enabled: false });
    this.detachDevice(device);
  }

  detachDevice(device) {
    if (this.emsDevice !== device) return;
    this.emsDevice = null;
    this.app.log('EMS-Gerät abgemeldet, EMS angehalten');
    this._reschedule();
  }

  /** Aktuellen Zustand auf das Gerät schreiben (Kachel) und Flow-Auslöser feuern. */
  _publish() {
    if (!this.emsDevice) return;
    const cfg = this.getConfig();
    const r = this.runner;
    if (r && !cfg.enabled) { // ausgeschaltet: beim Einschalten darf nicht zuerst der alte Zustand erscheinen
      r.chargerCurrent = null; r.readings = null;
    }
    const bc = cfg.battery.control || {};
    const state = buildDeviceState({
      enabled: cfg.enabled,
      charger: r ? r.chargerCurrent : null,
      readings: r ? r.readings : null,
      reserveIdle: cfg.battery.backupReserve.active === true && !(cfg.battery.deviceId && bc.enabled === true && bc.live === true && cfg.silent !== true),
      chargeNow: cfg.charger.chargeNow,
      chargeMode: chargeModeOf(cfg),
      backupReserve: cfg.battery.backupReserve.active,
      priceRp: this._priceNow(),
      forecast: this._forecast(),
    });
    Promise.resolve(this.emsDevice.publish(state))
      .catch((err) => this.app.error('EMS-Gerät:', err && err.message));
    this._fireEvents();
  }

  /** Wichtige Meldung in die Timeline (Einstellung «notify», Standard an). */
  _timeline(key, vars = {}) {
    if (this.getConfig().notify === false) return;
    try {
      const excerpt = this.homey.__(`ems.notify.${key}`, vars);
      Promise.resolve(this.homey.notifications.createNotification({ excerpt }))
        .catch((err) => this.app.error('Timeline-Meldung:', err && err.message));
    } catch (err) {
      this.app.error('Timeline-Meldung:', err && err.message);
    }
  }

  /**
   * Hausanschluss-Schutz hat abgeschaltet, Wärmepumpe meldet einen anderen SG-Ready-Zustand, Warmwasser-Soll nicht zurück:
   * je Vorfall einmal in die Timeline. Beim ersten Lauf nach dem Start wird nur der Stand übernommen.
   */
  _timelineEvents(r) {
    const fuse = (r.fuseEvents || []).filter((e) => e.action === 'shed' && e.live && !e.error); // ein Fehlschlag kommt als Fehler (_fireEvents)
    const lastTs = fuse.reduce((m, e) => Math.max(m, e.ts || 0), 0);
    if (this._tlFuseTs !== undefined) {
      for (const e of fuse) {
        if ((e.ts || 0) > this._tlFuseTs) this._timeline('fuseShed', { name: e.name || '?', phase: e.phase || '?', amps: e.maxA === null || e.maxA === undefined ? '?' : e.maxA });
      }
    }
    this._tlFuseTs = Math.max(this._tlFuseTs || 0, lastTs);
    const sg = r.sgReadyCurrent;
    const mismatch = !!(sg && sg.live && sg.mismatch);
    if (mismatch && this._tlSgMismatch === false) this._timeline('sgMismatch', { reported: sg.reported || '?' });
    this._tlSgMismatch = mismatch;
    const chk = r.dhwCurrent && r.dhwCurrent.setpointCheck;
    const failed = !!(chk && chk.state === 'failed');
    if (failed && this._tlDhwFailed === false) this._timeline('dhwSetpoint', { actual: chk.actual === null ? '?' : chk.actual, expected: chk.expected });
    this._tlDhwFailed = failed;
    // Batterie folgt dem Befehl nicht: je Vorfall einmal (nach einem Neustart nicht nochmals)
    const fo = r.batteryControl && r.batteryControl.follow;
    const deviates = !!(fo && fo.state === 'deviates');
    if (deviates && this._tlBatFollow === false) this._timeline(fo.kind === 'lock' ? 'batteryFollowLock' : 'batteryFollowCharge');
    this._tlBatFollow = deviates;
  }

  /** Neue Probleme und «Ziel erreicht» als Flow-Auslöser (je Ereignis einmal). */
  _fireEvents(nowMs = Date.now()) {
    if (!this.emsDevice || !this.runner) return;
    const r = this.runner;
    const now = [];
    const ch = r.chargerCurrent && r.chargerCurrent.mine;
    // «Geräte noch nicht gewählt» ist Einrichtung, kein Fehler; Zusätze (« - nach 60 s ...») ergeben kein neues Problem
    if (ch && ch.mode === 'error' && !/nicht gewählt/.test(ch.reason || '')) now.push(['charger', String(ch.reason || '').split(' - ')[0]]);
    if (r.chargerCurrent && r.chargerCurrent.warning) now.push(['charger', r.chargerCurrent.warning]); // Wallbox befolgt das Laden nicht
    if (r.batteryControl && r.batteryControl.error) now.push(['battery', r.batteryControl.error]);
    for (const e of (r.current && r.current.errors) || []) now.push(['data', e]);
    // Hausanschluss-Schutz ohne Phasenströme: erst nach 5 Minuten, kurze Aussetzer zählen nicht
    if (r.fuseCurrent && r.fuseCurrent.error && r.fuseCurrent.blindMin >= 5) now.push(['fuse', r.fuseCurrent.error]);
    if (r.fuseCurrent && r.fuseCurrent.live && r.fuseCurrent.warning) now.push(['fuse', r.fuseCurrent.warning]); // läuft trotz Abschalt-Befehl weiter
    // Sicherheits-Stopp eines Akku-Verbrauchers (z. B. eBike nach der Höchstdauer): einmal je Sperre melden
    for (const m of (r.safetyStops ? r.safetyStops.values() : [])) now.push(['consumer', m]);
    // Ein Gerätewert fehlt kurz, wenn sich die App des Zählers, der Wallbox oder der Batterie aktualisiert:
    // «nicht lesbar» erst nach 2 Minuten melden (der Hausanschluss hat oben eine eigene Frist). Am Laden ändert das nichts.
    const before = this._unread || new Map();
    const unread = new Map();
    const due = now.filter(([a, m]) => {
      if (a === 'fuse' || !/nicht lesbar/.test(m)) return true;
      const k = `${a}|${m}`;
      // boot: fehlte schon beim ersten Lauf nach dem Start - dann nicht nochmals in die Timeline
      const seen = before.get(k) || { since: nowMs, boot: !this._errorKeys };
      unread.set(k, seen);
      return nowMs - seen.since >= READ_ERROR_GRACE_MS;
    });
    this._unread = unread;
    const keys = new Set(due.map(([a, m]) => `${a}|${m}`));
    for (const [a, m] of due) {
      if (!this._errorKeys || !this._errorKeys.has(`${a}|${m}`)) {
        try {
          this.emsDevice.fireError(a, translate(m, userLang(this.homey)));
        } catch (err) {
          this.app.error('EMS-Fehler-Auslöser:', err && err.message);
        }
        // Timeline erst ab dem zweiten Lauf: nach einem Neustart nicht alles nochmals melden
        const seen = unread.get(`${a}|${m}`);
        if (this._errorKeys && !(seen && seen.boot)) this._timeline('error', { message: translate(m, userLang(this.homey)) });
      }
    }
    this._errorKeys = keys;
    this._timelineEvents(r);
    const car = r.carCurrent;
    const reached = !!(car && car.state === 'reached');
    // Einmal je Abfahrt und Ziel: das Pendeln knapp unter dem Ziel ist kein neues Erreichen, erst nach dem Abstecken zählt es wieder
    if (car && car.connected === false) this._carReachedKey = null;
    const key = car && car.departure ? `${car.departure.at}|${car.departure.soc}` : null;
    if (reached && this._carReached === false && key && this._carReachedKey !== key) {
      this._carReachedKey = key;
      try {
        this.emsDevice.fireCarTargetReached(car.socEst ?? car.soc, car.departure.soc);
      } catch (err) {
        this.app.error('EMS-Auto-Auslöser:', err && err.message);
      }
    }
    // Ein kurz nicht lesbarer Ladestand ist kein neues Erreichen
    this._carReached = car && car.state !== 'no_soc' ? reached : this._carReached;
    // SG-Ready und Warmwasser-Programm: nur echte Wechsel (nicht der erste beobachtete Zustand und nicht beim Ein-/Ausschalten des Moduls)
    const sgState = r.sgReadyCurrent ? ({ off: 'normal', boost: 'boost', forced: 'forced' })[r.sgReadyCurrent.state] || null : null;
    if (sgState && this._sgLast && sgState !== this._sgLast && typeof this.emsDevice.fireSgReady === 'function') {
      try {
        this.emsDevice.fireSgReady(sgState, r.sgReadyCurrent.changeReason || r.sgReadyCurrent.reason);
      } catch (err) {
        this.app.error('EMS-SG-Ready-Auslöser:', err && err.message);
      }
    }
    this._sgLast = sgState;
    const dhwOn = r.dhwCurrent ? r.dhwCurrent.on === true : null;
    if (dhwOn !== null && this._dhwLast !== null && this._dhwLast !== undefined && dhwOn !== this._dhwLast && typeof this.emsDevice.fireDhw === 'function') {
      try {
        this.emsDevice.fireDhw(dhwOn, r.dhwCurrent.changeReason || r.dhwCurrent.reason);
      } catch (err) {
        this.app.error('EMS-Warmwasser-Auslöser:', err && err.message);
      }
    }
    this._dhwLast = dhwOn;
    const fe = r.fuseEvents || [];
    const lastTs = this._fuseSeenTs === undefined ? (fe.length ? fe[fe.length - 1].ts : 0) : this._fuseSeenTs;
    for (const e of fe) {
      // Vorbeugendes Drosseln unter der Grenze ist keine Überlast: das steht nur im Protokoll
      if (e.ts <= lastTs || !(['over', 'shed'].includes(e.action) || (e.action === 'throttle' && e.over === true))) continue;
      const text = e.action === 'over' ? 'Grenze überschritten' : (e.action === 'shed' ? (e.error ? `${e.name} lässt sich nicht ausschalten` : `${e.name} ausgeschaltet`) : `Wallbox auf ${e.capAmps} A gedrosselt`);
      try {
        if (typeof this.emsDevice.fireFuse === 'function') this.emsDevice.fireFuse(e.maxA, e.phase, text, e.live);
      } catch (err) {
        this.app.error('EMS-Hausanschluss-Auslöser:', err && err.message);
      }
    }
    this._fuseSeenTs = fe.length ? fe[fe.length - 1].ts : lastTs;
  }

  /**
   * EMS-Protokolle und Auswertungen löschen (Go-live): Wallbox-Protokoll, Franken-Auswertung, Protokoll
   * (Verbraucher, Batterie, Hausanschluss) und Plan-Verlauf. Gelernter Hausverbrauch, Einstellungen und Aufträge bleiben.
   */
  resetData() {
    if (this.chargerLog) this.chargerLog.reset();
    if (this.planLog) this.planLog.reset();
    const r = this.runner;
    if (r) {
      if (r.ledger) r.ledger.reset();
      r.consumerEvents = []; r.batteryEvents = []; r.fuseEvents = []; r.hwEvents = []; r.sunEvents = [];
      r._save('consumerEvents', []); r._save('batteryEvents', []); r._save('fuseEvents', []); r._save('hwEvents', []); r._save('sunEvents', []);
      if (r.switchLog) r.switchLog.reset();
    }
    this.app.log('EMS: Protokolle und Auswertungen gelöscht');
    return { ok: true };
  }

  /** Nur die Franken-Auswertung (Kosten der Entscheide, Eichung) löschen, alle Protokolle bleiben. Für saubere Vergleiche nach einer Änderung des Modells. */
  /** PV-Verlauf je Viertelstunde samt Tageswerten löschen (Knopf in den Einstellungen). */
  clearPvHistory() {
    if (!this.runner || !this.runner.pvHistory) throw new Error('EMS nicht gestartet');
    this.runner.pvHistory.clear();
    return { ok: true };
  }

  resetLedger() {
    const r = this.runner;
    if (r && r.ledger) r.ledger.reset();
    this.app.log('EMS: Franken-Auswertung gelöscht');
    return { ok: true };
  }

  /** Silent-Modus per Flow. */
  setSilent(on) {
    return this.putConfig({ silent: on === true });
  }

  /** Ziel des E-Autos für heute oder morgen (übersteuert die Wochenvorlage) oder wieder die Vorlage. */
  setCarTarget({
    day = 'tomorrow', soc = 80, time = '06:00', charge = true,
  } = {}) {
    const cfg = this.getConfig();
    if (!cfg.car.deviceId && !(cfg.car.fallbackKwh > 0)) throw new Error('Kein E-Auto eingerichtet'); // Auto in Homey oder Energie je Abfahrt
    const tz = this.homey.clock.getTimezone();
    if (day === 'today' && charge !== false) {
      const [h, m] = String(time || '06:00').split(':').map(Number);
      const clock = localParts(new Date(), tz);
      // Sonst würde nichts geladen und der Eintrag für morgen wäre weg
      if (h * 60 + (m || 0) <= clock.hour * 60 + clock.minute) throw new Error('Diese Zeit ist heute schon vorbei');
    }
    const lp = localParts(addLocalDays(new Date(), day === 'today' ? 0 : 1, tz), tz);
    const date = `${lp.year}-${String(lp.month).padStart(2, '0')}-${String(lp.day).padStart(2, '0')}`;
    const schedule = {
      ...cfg.car.schedule,
      override: {
        date, on: charge !== false, time: String(time || '06:00'), soc: Number(soc) || 80,
      },
    };
    return this.putConfig({ car: { ...cfg.car, schedule } });
  }

  /**
   * Lademodus des E-Autos (Gerät, Widget, Flow): 'auto' = PV-Überschuss und günstige Stunden bis zum Ziel, 'surplus' = nur
   * Solarstrom («Netz nachladen» aus), 'now' = sofort mit voller Leistung. «now» endet beim Abstecken und kehrt zum
   * vorherigen Modus zurück, weil «Netz nachladen» dabei unverändert bleibt.
   */
  async setChargeMode(mode) {
    if (!CHARGE_MODES.includes(mode)) throw new Error('Unbekannter Lademodus');
    const cfg = this.getConfig();
    const patch = { charger: { ...cfg.charger, chargeNow: mode === 'now' } };
    if (mode !== 'now') patch.car = { ...cfg.car, schedule: { ...cfg.car.schedule, gridCharge: mode === 'auto' } };
    this.putConfig(patch); // in einem Schritt, sonst meldet das Gerät zwischendurch noch den alten Modus
    this._tickChargerSoon();
    return true;
  }

  /** «Morgen nicht laden»: Eintrag für morgen mit Laden aus bzw. wieder entfernen (nur, wenn er von dieser Art ist). */
  setCarTomorrowOff(off) {
    const cfg = this.getConfig();
    if (!cfg.car.deviceId && !(cfg.car.fallbackKwh > 0)) throw new Error('Kein E-Auto eingerichtet'); // Auto in Homey oder Energie je Abfahrt
    const tz = this.homey.clock.getTimezone();
    const key = localDateKey(addLocalDays(new Date(), 1, tz), tz);
    const o = cfg.car.schedule.override;
    if (off === true) return this.setCarTarget({ day: 'tomorrow', charge: false });
    if (o && o.date === key && o.on === false) return this.clearCarTarget();
    return cfg;
  }

  /** Ziel-Ladestand in der Wochenvorlage für die angekreuzten Tage setzen. Zeiten, Ein/Aus und «Heute/Morgen» bleiben. */
  setCarWeeklySoc({ days: picked, soc } = {}) {
    const cfg = this.getConfig();
    if (!cfg.car.deviceId && !(cfg.car.fallbackKwh > 0)) throw new Error('Kein E-Auto eingerichtet');
    const value = Number(soc);
    if (!(value >= 10 && value <= 100)) throw new Error('Ziel-Ladestand muss zwischen 10 und 100 % liegen');
    const known = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
    const wanted = (Array.isArray(picked) ? picked : []).map((d) => (d && d.id ? d.id : d));
    if (!wanted.length || !wanted.every((d) => known.includes(d))) throw new Error('Keine Tage gewählt');
    const days = { ...((cfg.car.schedule && cfg.car.schedule.days) || {}) };
    wanted.forEach((d) => { days[d] = { ...days[d], soc: value }; });
    return this.putConfig({ car: { ...cfg.car, schedule: { ...cfg.car.schedule, days } } });
  }

  clearCarTarget() {
    const cfg = this.getConfig();
    return this.putConfig({ car: { ...cfg.car, schedule: { ...cfg.car.schedule, override: null } } });
  }

  /** PV-Prognose für die Kachel (null-Werte, wenn keine frische Prognose da ist). */
  /** Preis der laufenden Viertelstunde (Rp./kWh), auch ohne Batterie; null, wenn er fehlt. */
  _priceNow(nowMs = Date.now()) {
    const feed = this.runner && this.runner.prices;
    if (!feed || typeof feed.getSlots !== 'function') return null;
    const s = feed.getSlots(nowMs).find((x) => nowMs >= x.start && nowMs < x.end);
    return s && Number.isFinite(s.price) ? s.price : null;
  }

  _forecast() {
    if (!this.runner || !this.runner.pv) return null;
    const now = Date.now();
    const tz = this.homey.clock.getTimezone();
    const { pv } = this.runner;
    return { todayKwh: pv.remainingTodayKwh(now, tz), tomorrowKwh: pv.tomorrowKwh(now, tz), nowKw: pv.nowKw(now) };
  }

  /** PV-Prognose von aussen einliefern (Flow-Aktion). */
  setPvForecast(input) {
    if (!this.runner) throw new Error('EMS nicht gestartet');
    this.runner.pv.configure({ factor: this.getConfig().pv.factor });
    const r = this.runner.pv.setExternal(input);
    this.app.log(`EMS: PV-Prognose eingeliefert (${r.count} Einträge${r.skipped ? `, ${r.skipped} übersprungen` : ''})`);
    this._publish();
    return r;
  }

  /** Korrekturfaktor auf die PV-Prognose (Flow-Aktion oder Einstellungen). */
  setPvFactor(factor) {
    const f = Number(factor);
    if (!Number.isFinite(f) || f <= 0) throw new Error('Faktor muss grösser als 0 sein');
    this.putConfig({ pv: { factor: f } });
    if (this.runner) this.runner.pv.configure({ factor: this.getConfig().pv.factor });
    return this.getConfig().pv.factor;
  }

  _onProgramExpired(e) {
    if (!this.emsDevice || typeof this.emsDevice.fireProgramExpired !== 'function') return;
    try {
      this.emsDevice.fireProgramExpired(e);
    } catch (err) {
      this.app.error('EMS-Auslöser:', err && err.message);
    }
  }

  _onConsumerEvent(e) {
    if (!this.emsDevice) return;
    try {
      this.emsDevice.fireConsumerSwitched(e);
    } catch (err) {
      this.app.error('EMS-Auslöser:', err && err.message);
    }
  }

  // ------------------------------------------------------------ Konfiguration

  /** `why`: Grund fürs Protokoll, wenn die App selbst umschaltet (z. B. Sofortladen nach dem Abstecken). */
  putConfig(body, { why = '' } = {}) {
    const stored = this.homey.settings.get(`${SETTINGS_PREFIX}config`) || {};
    const before = normalizeConfig(stored);
    const merged = { ...stored, ...(body || {}) };
    for (const k of ['battery', 'charger', 'devices', 'share', 'forecastGate', 'pv', 'car', 'fuse', 'sgready', 'dhw']) {
      merged[k] = { ...(stored[k] || {}), ...((body || {})[k] || {}) };
    }
    if (body && body.battery && body.battery.control) merged.battery.control = { ...((stored.battery || {}).control || {}), ...body.battery.control };
    if (body && body.battery && body.battery.backupReserve) merged.battery.backupReserve = { ...((stored.battery || {}).backupReserve || {}), ...body.battery.backupReserve };
    if (body && Array.isArray(body.consumers)) merged.consumers = body.consumers;
    const cfg = normalizeConfig(merged);
    this.homey.settings.set(`${SETTINGS_PREFIX}config`, cfg);
    this._noteSwitches(before, cfg, why);
    this._releaseTransitions(before, cfg);
    this._reschedule();
    this._publish();
    return cfg;
  }

  // ------------------------------------------------------------ Verweise prüfen (gelöschte Geräte und Flows)

  /** Steht SG-Ready wirklich noch auf Zwang, zählt das Zwangs-Relais auch bei ausgeschaltetem Modul. */
  _refOpts() {
    return { sgForced: this.homey.settings.get(`${SETTINGS_PREFIX}sgOut`) === 'forced' };
  }

  /** Prüft, ob alle Geräte, Capabilities und Flows der Konfiguration noch existieren. Das Ergebnis liegt für die Widgets bereit. */
  async checkRefs() {
    try {
      const inputs = new Inputs(this.homey, (m) => this.app.log(m));
      const { devices, flowIds } = await inputs.refWorld();
      const issues = refIssues(this.getConfig(), devices, flowIds, this._refOpts());
      const before = this._refCheck ? this._refCheck.issues.map((i) => i.key).sort().join('|') : '';
      this._refCheck = { at: Date.now(), ok: true, issues };
      const now = issues.map((i) => i.key).sort().join('|');
      // Timeline: nur wenn sich die Liste gegenüber der zuletzt gemeldeten geändert hat (gespeichert, übersteht einen Neustart), höchstens einmal am Tag
      const told = this.homey.settings.get(`${SETTINGS_PREFIX}notifyRefs`) || { keys: '', at: 0 };
      if (issues.length && now !== told.keys && Date.now() - (told.at || 0) >= 24 * 3600 * 1000) {
        this._timeline('refs', { n: issues.length });
        this.homey.settings.set(`${SETTINGS_PREFIX}notifyRefs`, { keys: now, at: Date.now() });
      } else if (!issues.length && told.keys) this.homey.settings.set(`${SETTINGS_PREFIX}notifyRefs`, { keys: '', at: told.at || 0 });
      if (now !== before) this.app.log(issues.length ? `EMS: ${issues.length} Verweis(e) auf gelöschte Geräte/Flows: ${issues.map((i) => `${i.area}.${i.field}:${i.problem}`).join(', ')}` : 'EMS: alle Verweise in Ordnung');
    } catch (err) {
      // Bei einem Lesefehler nicht behaupten, es sei alles gut: das letzte Ergebnis bleibt, ok=false
      this._refCheck = { at: Date.now(), ok: false, issues: this._refCheck ? this._refCheck.issues : [] };
      this.app.log(`EMS: Verweise nicht prüfbar: ${err && err.message}`);
    }
    return this._refCheck;
  }

  /** Letztes Ergebnis (ohne neue Abfrage). Nur Probleme der Bereiche, die gerade eingeschaltet sind, sind drin. */
  refCheckResult() {
    return this._refCheck || { at: 0, ok: false, issues: [] };
  }

  _clearRefTimer() {
    if (this._refTimer) this.homey.clearTimeout(this._refTimer);
    this._refTimer = null;
  }

  _scheduleRefCheck(delayMs) {
    if (this._stopped) return;
    if (this._refTimer) this.homey.clearTimeout(this._refTimer);
    this._refTimer = this.homey.setTimeout(async () => {
      this._refTimer = null;
      if (this._stopped) return;
      if (!this.isActive()) return;
      await this.checkRefs();
      this._scheduleRefCheck(REF_CHECK_MS);
    }, delayMs);
  }

  /** «Verweis entfernen»: den gelöschten Verweis aus der Konfiguration nehmen. */
  async clearRef(key) {
    const fixed = clearRef(this.getConfig(), String(key || ''), this._refOpts());
    if (!fixed) throw new Error('Verweis nicht entfernbar');
    this.putConfig(fixed);
    return this.checkRefs();
  }

  /** Welche Bereiche die App gerade wirklich steuert (EMS an, Bereich an, «Befehle senden», kein Silent). */
  _liveAreas(cfg) {
    const on = cfg.enabled === true && cfg.silent !== true;
    const bc = cfg.battery && cfg.battery.control ? cfg.battery.control : {};
    return {
      battery: on && bc.enabled === true && bc.live === true && !!cfg.battery.deviceId, // Batterie abgewählt = Freigabe
      dhw: on && !!cfg.dhw && cfg.dhw.enabled === true && cfg.dhw.live === true,
      sgready: on && !!cfg.sgready && cfg.sgready.enabled === true && cfg.sgready.live === true,
      charger: on && !!cfg.charger && !!cfg.charger.id && cfg.charger.enabled !== false && cfg.charger.live === true,
      ...Object.fromEntries((cfg.consumers || []).map((c) => [`consumer:${c.id}`, on && c.enabled === true && c.live === true])),
    };
  }

  /** Wird ein Bereich nicht mehr gesteuert (Silent an, «Befehle senden» aus, EMS aus), gibt die App ihre letzten Eingriffe wieder frei. */
  _releaseTransitions(before, after) {
    if (!this.runner || typeof this.runner.releaseAreas !== 'function') return;
    const b = this._liveAreas(before);
    const a = this._liveAreas(after);
    const areas = Object.keys(b).filter((k) => b[k] && !a[k]);
    if (!areas.length) return;
    const failed = [];
    // Vor dem Senden speichern: hält die App mitten in der Freigabe an, holt der nächste Start sie nach
    if (!this._releasing) this._releasing = {}; // Bereich -> Konfiguration vor dem Wechsel, solange der erste Versuch läuft
    for (const k of areas) this._releasing[k] = before;
    this._saveRelease();
    this.runner.releaseAreas(before, areas, Date.now(), { failed })
      .then((done) => {
        for (const k of areas) if (this._releasing[k] === before) delete this._releasing[k];
        if (done.length) this.app.log(`EMS: freigegeben (${done.join(', ')})`);
        if (this._release) for (const k of areas) delete this._release.items[k]; // eine neue Freigabe ersetzt eine offene
        if (failed.length) this._queueRelease(before, failed);
        else this._saveRelease();
      })
      .catch((err) => this.app.error('EMS: Freigabe:', err && err.message));
  }

  // ------------------------------------------------------------ Gescheiterte Freigabe wiederholen

  /**
   * Der Befehl zum Freigeben ist gescheitert: sonst bliebe z. B. die Batterie auf «Halten» stehen, denn mit ausgeschaltetem EMS läuft nichts mehr.
   * Neue Versuche nach 1, 5 und 15 Minuten, danach eine Meldung. Offene Freigaben sind gespeichert (mit der Konfiguration vor dem Wechsel)
   * und werden nach einem Neustart fortgesetzt. Wird der Bereich wieder gesteuert, entfällt die Freigabe.
   */
  _queueRelease(cfg, areas) {
    const { items = {}, first = [], untried = [] } = this._release || {};
    for (const a of areas) items[a] = cfg;
    const rest = (list) => list.filter((a) => !areas.includes(a)); // für die übrigen offenen Freigaben gilt weiter, dass noch kein Versuch beendet ist
    this._release = {
      items, step: 0, first: rest(first), untried: rest(untried),
    };
    this._saveRelease();
    this._scheduleRelease();
  }

  _saveRelease() {
    const running = this._releasing || {};
    const items = { ...running, ...(this._release ? this._release.items : {}) };
    // «first»: noch kein Versuch beendet. Nach einem Neustart wird dann nur freigegeben, was die App laut ihren Merkern selbst gesetzt hat.
    const { first: atStart = [], untried = [] } = this._release || {};
    const first = Object.keys(items).filter((k) => running[k] || atStart.includes(k) || untried.includes(k));
    this.homey.settings.set(`${SETTINGS_PREFIX}releasePending`, Object.keys(items).length ? { items, ...(first.length ? { first } : {}) } : null);
  }

  _clearReleaseTimer() {
    if (this._releaseTimer) this.homey.clearTimeout(this._releaseTimer);
    this._releaseTimer = null;
  }

  _scheduleRelease() {
    this._clearReleaseTimer();
    if (this._stopped || !this._release) return;
    this._releaseTimer = this.homey.setTimeout(() => {
      this._releaseTimer = null;
      this._retryRelease().catch((err) => this.app.error('EMS: Freigabe:', err && err.message));
    }, RELEASE_RETRY_MS[this._release.step]);
  }

  /** Nach dem Start: eine vor dem Neustart gescheiterte Freigabe wieder aufnehmen. */
  _resumeRelease() {
    const p = this.homey.settings.get(`${SETTINGS_PREFIX}releasePending`);
    const items = {};
    for (const [a, cfg] of Object.entries((p && p.items) || {})) if (cfg && typeof cfg === 'object') items[a] = normalizeConfig(cfg);
    if (!Object.keys(items).length) return;
    this._release = { items, step: 0, first: [] };
    this._scheduleRelease();
    // Der erste Versuch wurde vom Anhalten der App unterbrochen: sofort nachholen, vor dem ersten Lauf (im Testmodus löscht der die Merker).
    // Wird der Bereich inzwischen wieder gesteuert, gehört er dem normalen Betrieb.
    const live = this._liveAreas(this.getConfig());
    const open = (Array.isArray(p.first) ? p.first : []).filter((k) => items[k]);
    const first = open.filter((k) => !live[k]);
    this._release.first = first;
    this._release.untried = open.filter((k) => live[k]); // z. B. EMS-Gerät gelöscht: auch später zählt beim ersten Versuch nur, was die App selbst geschaltet hat
    for (const k of first) {
      const cfg = items[k];
      const failed = [];
      this.runner.releaseAreas(cfg, [k], Date.now(), { failed })
        .then(() => {
          if (this._release && this._release.first) this._release.first = this._release.first.filter((x) => x !== k);
          if (failed.length || !this._release || this._release.items[k] !== cfg) return; // gescheitert: die geplanten Versuche laufen weiter
          delete this._release.items[k];
          this.app.log(`EMS: Freigabe ${k} nachgeholt`);
          if (!Object.keys(this._release.items).length) {
            this._release = null;
            this._clearReleaseTimer();
          }
          this._saveRelease();
        })
        .catch((err) => this.app.error('EMS: Freigabe:', err && err.message));
    }
  }

  async _retryRelease() {
    const p = this._release;
    if (this._stopped || !p || !this.runner) return;
    for (const [area, cfg] of Object.entries(p.items)) {
      if (p.first && p.first.includes(area)) continue; // der Versuch vom Start läuft noch
      const failed = [];
      const live = this.isActive() && this._liveAreas(this.getConfig())[area] === true;
      const untried = !!p.untried && p.untried.includes(area);
      if (!live) await this.runner.releaseAreas(cfg, [area], Date.now(), { failed, retry: !untried });
      if (untried) p.untried = p.untried.filter((k) => k !== area);
      if (!failed.length && p.items[area] === cfg) {
        delete p.items[area];
        this.app.log(`EMS: Freigabe ${area} ${live ? 'entfällt (wird wieder gesteuert)' : 'nachgeholt'}`);
      }
    }
    if (this._releaseTimer || this._stopped) return; // inzwischen neu gescheitert und schon wieder geplant, oder App hält an
    p.step += 1;
    const open = Object.keys(p.items);
    if (open.length && p.step >= RELEASE_RETRY_MS.length) this._reportRelease(open, p.items);
    if (!open.length || p.step >= RELEASE_RETRY_MS.length) this._release = null;
    this._saveRelease();
    this._scheduleRelease();
  }

  /** Alle Versuche gescheitert: einmal melden (Timeline und Auslöser «Ein Fehler ist aufgetreten»). */
  _reportRelease(areas, items) {
    const nameOf = (a) => {
      if (!a.startsWith('consumer:')) return this.homey.__(`ems.notify.area.${a}`);
      const c = (items[a].consumers || []).find((x) => x.id === a.slice(9));
      return (c && c.name) || a.slice(9);
    };
    const vars = { names: areas.map(nameOf).join(', ') };
    this._timeline('releaseFailed', vars);
    if (!this.emsDevice || typeof this.emsDevice.fireError !== 'function') return;
    this.emsDevice.fireError(areas[0].split(':')[0], this.homey.__('ems.notify.releaseFailed', vars));
  }

  /** EMS ein/aus (Schalter am Gerät oder in den Einstellungen). */
  setEnabled(on) {
    // Beim Ausschalten gibt putConfig die Batterie frei, falls die App sie zuletzt auf Laden oder Halten gestellt hat.
    return this.putConfig({ enabled: on === true });
  }

  /** Karten des Batterie-Geräts und erkannte Vorlage (für die Einrichtung). */
  /** Frühere PV-Tagesbilanzen übernehmen (siehe PvAccuracy.importDays). */
  importPvHistory(list) {
    if (!this.pvAccuracy) throw new Error('EMS nicht gestartet');
    return this.pvAccuracy.importDays(list);
  }

  /** Sprache für Befehlstexte: Deutsch, sonst Englisch. */
  _lang() {
    try {
      return this.homey.i18n.getLanguage() === 'de' ? 'de' : 'en';
    } catch (err) {
      return 'de';
    }
  }

  /** Befehle für die Auswahl im Auslöser «Das Energiemanagement gibt einen Befehl» (Suche über den Titel). */
  commandItems(query) {
    const q = String(query || '').trim().toLowerCase();
    return listCommands(this.getConfig(), this._lang())
      .filter((c) => !q || c.title.toLowerCase().includes(q))
      .map((c) => ({ id: c.id, name: c.title }));
  }

  /**
   * Einen Befehl zum Prüfen der Flows von Hand ausgeben (auch im Testmodus, nur auf Klick in den Einstellungen).
   * Vorsichtige Werte: die Batterie bekommt beim Laden den aktuellen Ladestand als Ziel (lädt nichts), die Wallbox 6 A einphasig.
   */
  async testCommand(id) {
    const known = listCommands(this.getConfig(), this._lang()).find((c) => c.id === id);
    if (!known) throw new Error('Unbekannter Befehl');
    if (!this.runner || !this.runner.actuators) throw new Error('Energiemanagement ist nicht gestartet');
    const cfg = this.getConfig();
    const soc = this.runner.current && Number.isFinite(this.runner.current.soc) ? Math.round(this.runner.current.soc) : 50;
    const values = {
      'battery.charge': { power: 1000, target_soc: soc },
      'battery.normal': { discharge: cfg.battery.control.normalDischargeW },
      'reserve.on': { target_soc: cfg.battery.backupReserve.soc },
      'charger.set': { power: 1380, amps: 6, phases: 1 },
    }[id] || {};
    const r = await this.runner.actuators.command(id, values, { live: true, name: known.title.split(':')[0] });
    // Der Test ändert den Wert am Gerät dauerhaft: der nächste Lauf sendet wieder, was eingestellt ist
    if (/^reserve\./.test(id) && typeof this.runner.noteReserveSent === 'function') this.runner.noteReserveSent(id === 'reserve.on' ? cfg.battery.backupReserve.soc : null);
    this.app.log(`EMS: Befehl von Hand ausgegeben: ${id}`);
    return { ok: true, id, title: known.title, values: r.values };
  }

  /** Befehle samt Gruppe für die Anzeige der Flow-Rezepte in den Einstellungen. */
  commandRecipes() {
    const l = this._lang();
    return listCommands(this.getConfig(), l).map((c) => ({ ...c, groupTitle: groupTitle(c.group, l) }));
  }

  /** Steuerung eines Bereichs ein/aus (Schalter in den Einstellungen). */
  setLive(target, on) {
    const stored = this.homey.settings.get(`${SETTINGS_PREFIX}config`) || {};
    const cfg = applyToggle(stored, target, on);
    if (!cfg) throw new Error(`Unbekanntes Ziel: ${target}`);
    this.homey.settings.set(`${SETTINGS_PREFIX}config`, cfg);
    this._noteSwitches(normalizeConfig(stored), normalizeConfig(cfg));
    this._releaseTransitions(normalizeConfig(stored), normalizeConfig(cfg));
    this.app.log(`EMS: ${target} -> ${on ? 'Befehle senden' : 'nur Trockenlauf'}`);
    if (this.runner && this.isActive()) {
      this.runner.tickCharger().then(() => this._publish())
        .catch((err) => this.app.error('EMS-Lauf:', err && err.message));
    }
    return cfg;
  }

  /** Sofortladen der Wallbox ein/aus (Schalter am Gerät oder Flow); wirkt im nächsten schnellen Lauf. */
  async setChargeNow(on) {
    this.putConfig({ charger: { chargeNow: on === true } });
    this._tickChargerSoon();
    return true;
  }

  /** Die Wallbox gleich neu rechnen, damit eine Wahl ohne Warten wirkt. */
  _tickChargerSoon() {
    if (this.runner && this.isActive()) {
      this.runner.tickCharger().then(() => this._publish())
        .catch((err) => this.app.error('EMS-Sofortladen:', err && err.message));
    }
  }

  /**
   * «Programm starten»-Verbraucher (z. B. Geschirrspüler) sofort auslösen (Widget/Flow). Überspringt PV-/Preis-
   * Logik und die Einmal-pro-Tag-Grenze, respektiert aber weiterhin Fernbedienung/Tür/Status am Gerät.
   */
  async startProgramNow(consumerId) {
    this._requireActive();
    const cfg = this.getConfig();
    const c = cfg.consumers.find((x) => x.id === consumerId && x.mode === 'program' && x.enabled);
    if (!c) throw new Error('Verbraucher nicht gefunden oder kein Programm-Typ');
    await this.runner.forceProgramStart(consumerId);
    await this.runner.tickCharger();
    this._publish();
    const row = (this.runner.consumerCurrent || []).find((x) => x.id === consumerId);
    const failed = row && (row.executed || []).find((e) => e.ok === false);
    if (failed) throw new Error(`Programmstart fehlgeschlagen: ${failed.error}`);
    if (row && !row.isOn && /^Hausanschluss/.test(row.reason || '')) throw new Error(row.reason); // der Start verfällt
    return true;
  }

  /**
   * Automatik für einen «Programm starten»-Verbraucher bewusst ein- oder ausschalten (Widget/Flow). Siehe
   * decideProgram/planner/program.js: Fernbedienung an heisst nur «bereit», nicht «darf automatisch starten» -
   * das muss hier zusätzlich und bewusst eingeschaltet werden, jeden Tag neu.
   */
  async setProgramArmed(consumerId, on, waitH = null, startAt = null) {
    this._requireActive();
    const cfg = this.getConfig();
    const c = cfg.consumers.find((x) => x.id === consumerId && x.mode === 'program' && x.enabled);
    if (!c) throw new Error('Verbraucher nicht gefunden oder kein Programm-Typ');
    // Gewählte Startzeit: nie in der Vergangenheit (z. B. veraltete Liste im Widget) und höchstens einen Tag voraus
    const at = startAt === null || startAt === undefined ? null : Number(startAt);
    if (on === true && at !== null && !(at > Date.now() - 60000 && at <= Date.now() + 25 * 3600000)) throw new Error('Die gewählte Zeit ist vorbei');
    this.runner.setProgramArmed(consumerId, on === true, waitH, at);
    await this.runner.tickCharger();
    this._publish();
    return true;
  }

  /** Automatik mit Start um `hhmm` (Europe/Zurich, das nächste Mal), für die Flow-Karte. */
  async startProgramAt(consumerId, hhmm) {
    const at = nextLocalTime(Date.now(), hhmm, this.homey.clock.getTimezone());
    if (at === null) throw new Error('Ungültige Uhrzeit');
    return this.setProgramArmed(consumerId, true, null, at);
  }

  /**
   * SG-Ready (Aufheizen) bzw. Warmwasser-Programm sofort von Hand starten (Widget-Knopf, Flow). Gilt nur, wenn das Modul
   * eingeschaltet und nicht pausiert ist; es endet wie jeder Lauf bei der Zieltemperatur oder der Höchstdauer.
   */
  async startModuleNow(which) {
    this._requireActive();
    const cfg = this.getConfig();
    if (!cfg[which] || !cfg[which].enabled) throw new Error('Modul ist ausgeschaltet');
    this.runner.requestManualStart(which);
    await this.runner.tickCharger();
    this._publish();
    const cur = which === 'dhw' ? this.runner.dhwCurrent : this.runner.sgReadyCurrent;
    const started = !!cur && (which === 'dhw' ? cur.on === true : cur.state !== 'off');
    return { started, reason: cur ? cur.reason : '' };
  }

  /** SG-Ready bzw. Warmwasser-Programm pausieren (Widget): ein laufender Lauf endet sofort, neue Starts sind gesperrt. */
  async setModulePaused(which, paused, enable = true) {
    this._requireActive();
    // Einschalten im Widget: ein noch ausgeschaltetes (aber eingerichtetes) Modul wird dabei aktiviert; ein Flow hebt nur die Pause auf (enable = false)
    if (paused !== true && enable) this.putConfig({ [which]: { enabled: true } });
    this.runner.setPaused(which, paused === true);
    await this.runner.tickCharger();
    this._publish();
    return true;
  }

  /**
   * Notstrom-Reserve ein/aus (Schalter am Gerät oder Flow, nie automatisch): hält mindestens die eingestellte
   * Reserve, lädt dafür notfalls sofort aus dem Netz nach, egal zu welchem Preis. Darüber plant die App normal,
   * mit der Reserve als unterer Grenze. Der eingestellte Prozentsatz bleibt unabhängig davon erhalten.
   */
  async setBackupReserve(on) {
    this.putConfig({ battery: { backupReserve: { active: on === true } } });
    if (this.runner && this.isActive()) {
      this.runner.tick().then(() => this._publish())
        .catch((err) => this.app.error('EMS-Notstrom-Reserve:', err && err.message));
    }
    return true;
  }

  // ------------------------------------------------------------ Start, Stopp, Zeitplan

  start() {
    const tz = this.homey.clock.getTimezone();
    const store = this._store();
    // Reste des früheren Vergleichs (Batterie-Schattenprotokoll, Tageszähler) aus den Einstellungen entfernen
    if (typeof this.homey.settings.unset === 'function') {
      for (const k of ['shadowEvents', 'shadowDays', 'shadowDays_charger']) {
        try { this.homey.settings.unset(`${SETTINGS_PREFIX}${k}`); } catch (err) { /* nicht kritisch */ }
      }
    }
    this.chargerLog = new ShadowLog(store, tz, 'charger');
    this.planLog = new PlanLog(store);
    this.jobStore = new JobStore(store);
    this.pvAccuracy = new PvAccuracy(store, tz);
    this.runner = new EmsRunner({
      pvAccuracy: this.pvAccuracy,
      onAutoFactor: (factor, rec) => {
        this.app.log(`EMS: Korrekturfaktor der Solarprognose automatisch auf ${factor} gesetzt (Median aus ${rec.days} Tagen)`);
        this.putConfig({ pv: { factor } });
      },
      planLog: this.planLog,
      jobs: this.jobStore,
      getConfig: () => this.getConfig(),
      isActive: () => this.isActive(),
      prices: new PriceFeed(() => this._device(), (m) => this.app.log(m)),
      pv: new PvFeed(this.homey, (m) => this.app.log(m), store),
      inputs: new Inputs(this.homey, (m) => this.app.log(m)),
      actuators: new Actuators(this.homey, (m) => this.app.log(m)),
      store,
      chargerLog: this.chargerLog,
      onConsumerEvent: (e) => this._onConsumerEvent(e),
      onChargeFinished: (session) => {
        if (this.emsDevice && typeof this.emsDevice.fireChargeFinished === 'function') this.emsDevice.fireChargeFinished(session);
      },
      onProgramExpired: (e) => this._onProgramExpired(e),
      // Einspeisepreis (Rp./kWh) der Viertelstunde, wie im Kostenvergleich
      feedInAt: (ms) => {
        try {
          const dev = this._device();
          if (!dev || typeof dev._costPricesAt !== 'function') return 0;
          const q = Math.floor(ms / 900000) * 900000;
          const r = dev._costPricesAt(new Date(q));
          return r && Number.isFinite(r.feedIn) ? r.feedIn : 0;
        } catch (err) {
          return 0;
        }
      },
      onChargeNowOff: (reason = 'Auto abgesteckt') => {
        this.app.log(`EMS: ${reason} - Sofortladen aus`);
        this.putConfig({ charger: { chargeNow: false } }, { why: reason });
      },
      tz,
      log: (m) => this.app.log(m),
    });
    // Ein Gerät kann schon initialisiert sein, bevor das EMS bereit war.
    if (!this.emsDevice) {
      try {
        this.emsDevice = this.homey.drivers.getDriver('ems').getDevices()[0] || null;
      } catch (err) { /* noch kein Treiber */ }
    }
    this.app.log(`EMS-Modul bereit (${this.hasDevice() ? (this.getConfig().enabled ? 'aktiv, Schattenmodus' : 'Gerät da, ausgeschaltet') : 'kein Gerät, inaktiv'})`);
    this._reschedule();
    this._resumeRelease();
    this._publish();
  }

  stop() {
    this._stopped = true;
    this._clearTimers();
    this._clearReleaseTimer();
    this._clearRefTimer();
    this._stopFuseWatch();
    if (this.planLog) this.planLog.flush();
    if (this.runner && this.runner.pvHistory) this.runner.pvHistory.flush();
    if (this.chargerLog) this.chargerLog.flush();
    if (this.runner && this.runner.loadProfile) this.runner.loadProfile.flush();
    if (this.runner && this.runner.ledger) this.runner.ledger.flush();
  }

  /** Plan-Sicht: Preise, PV-Prognose, Batterie-Plan und Verlauf von Wallbox und Verbrauchern (heute, morgen wenn Preise da sind). */
  getPlan(previewJobs = []) {
    const cfg = this.getConfig();
    const nowMs = Date.now();
    const tz = this.homey.clock.getTimezone();
    if (!this.runner) return { nowMs, days: [], active: false };
    const from = nowMs - 26 * 3600 * 1000;
    const to = nowMs + 50 * 3600 * 1000;
    const hasBattery = !!cfg.battery.deviceId;
    const mine = this.runner.current && this.runner.current.mine ? this.runner.current.mine : null;
    const { pv } = this.runner;
    const plan = buildPlan({
      nowMs,
      tz,
      priceSlots: this.runner.prices.range(from, to),
      pvSlots: pv && !pv.isStale(nowMs) ? pv.slots : null,
      batteryPlan: hasBattery ? mine : null,
      reserveHours: cfg.battery.reserveHours !== undefined ? cfg.battery.reserveHours : BATTERY_DEFAULTS.reserveHours,
      log: this.planLog ? this.planLog.since(from) : [],
      chargerEnabled: !!(cfg.charger.enabled && cfg.charger.id),
      consumers: cfg.consumers.filter((c) => c.enabled && c.id).map((c) => ({ id: c.id, name: c.name })),
      hasBattery,
      jobs: [...this._carRow(), ...this._activeJobRows(nowMs), ...previewJobs.map((j) => ({ ...j, preview: true }))],
    });
    return {
      ...plan,
      active: this.isActive(),
      dryRun: {
        silent: cfg.silent === true, charger: cfg.silent === true || cfg.charger.live !== true, battery: cfg.silent === true || cfg.battery.control.live !== true, consumers: cfg.consumers.filter((c) => cfg.silent === true || c.live !== true).map((c) => c.id),
      },
    };
  }

  _clearTimers() {
    if (this._timer) this.homey.clearTimeout(this._timer);
    if (this._chargerTimer) this.homey.clearTimeout(this._chargerTimer);
    this._timer = null;
    this._chargerTimer = null;
  }

  _reschedule() {
    if (this._stopped || !this.runner) return;
    this._clearTimers();
    this._startFuseWatch();
    if (!this.isActive()) {
      this._clearRefTimer();
      return;
    }
    this._scheduleRefCheck(5000); // nach jeder Änderung der Konfiguration die Verweise neu prüfen
    this._schedule(5000);
    this._scheduleCharger(8000);
  }

  /** Nächsten Batterie-Lauf auf die nächste `tickMinutes`-Grenze legen (kein setInterval). */
  _schedule(firstDelayMs = null) {
    if (this._stopped) return;
    const stepMs = this.getConfig().tickMinutes * 60 * 1000;
    const now = Date.now();
    const delay = firstDelayMs !== null ? firstDelayMs : (Math.floor(now / stepMs) + 1) * stepMs - now + 2000;
    this._timer = this.homey.setTimeout(async () => {
      this._timer = null;
      try {
        await this.runner.tick();
        this._publish(); // der neue Preis der Viertelstunde soll nicht bis zum nächsten Wallbox-Lauf (bis 5 Minuten) warten
      } catch (err) {
        this.app.error('EMS-Lauf fehlgeschlagen:', err && err.message);
      }
      // Wurde während des Laufs neu geplant (Einstellung gespeichert), gibt es den nächsten Timer schon: keine zweite Kette
      if (this.isActive() && !this._timer) this._schedule();
    }, delay);
  }

  /** Wallbox-Lauf: Wartezeit kommt aus dem Lauf selbst (automatisch 15 s mit Auto, 30 s mit Verbrauchern, sonst 5 min; oder fest laut Einstellung). */
  _scheduleCharger(delayMs) {
    if (this._stopped) return;
    this._chargerTimer = this.homey.setTimeout(async () => {
      this._chargerTimer = null;
      let next = 5 * 60 * 1000;
      this._chargerRunning = true;
      try {
        next = await this.runner.tickCharger();
        this._publish();
      } catch (err) {
        this.app.error('EMS-Wallbox-Lauf fehlgeschlagen:', err && err.message);
      }
      this._chargerRunning = false;
      if (this._kickPending) {
        this._kickPending = false; next = 0; this.runner._snapshot = null;
      }
      if (this.isActive() && !this._chargerTimer) this._scheduleCharger(next);
    }, delayMs);
  }

  /** Hausanschluss: sofort neu rechnen (Echtzeit-Meldung einer hohen Phase), höchstens alle 3 s. */
  _fuseKick() {
    if (this._stopped || !this.runner || !this.isActive()) return;
    const now = Date.now();
    if (this._lastKick && now - this._lastKick < 3000) return;
    this._lastKick = now;
    if (this._chargerRunning) {
      this._kickPending = true; return;
    }
    if (this._chargerTimer) this.homey.clearTimeout(this._chargerTimer);
    this._chargerTimer = null;
    this.runner._snapshot = null;
    this._scheduleCharger(0);
  }

  /** Phasenströme des Zählers in Echtzeit beobachten: nähert sich eine Phase der Grenze, wird sofort gerechnet. */
  _startFuseWatch() {
    this._stopFuseWatch();
    const cfg = this.getConfig();
    const f = cfg.fuse;
    if (!this.runner || !this.isActive() || !f.enabled || typeof this.runner.inputs.watch !== 'function') return;
    const meterId = f.meterId || cfg.devices.meter.id;
    if (!meterId) return;
    const limit = limitA(f);
    const gen = (this._fuseGen || 0) + 1;
    this._fuseGen = gen;
    this._fuseWatch = {
      active: false, since: Date.now(), count: 0, lastAt: null, error: null,
    };
    this.runner.inputs.watch(meterId, f.caps, (cap, v) => {
      this._fuseWatch.count += 1;
      this._fuseWatch.lastAt = Date.now();
      if (Number(v) > limit - 1) this._fuseKick();
    }).then((off) => {
      if (this._fuseGen !== gen) off();
      else {
        this._fuseUnwatch = off; this._fuseWatch.active = true;
      }
    }).catch((err) => {
      this._fuseWatch.error = err && err.message ? err.message : String(err);
      this.app.error('EMS: Hausanschluss-Beobachtung:', this._fuseWatch.error);
    });
  }

  _stopFuseWatch() {
    this._fuseGen = (this._fuseGen || 0) + 1;
    if (this._fuseUnwatch) {
      try {
        this._fuseUnwatch();
      } catch (err) { /* schon weg */ }
    }
    this._fuseUnwatch = null;
  }

  async runNow() {
    if (!this.runner) throw new Error('EMS nicht gestartet');
    if (!this.hasDevice()) throw new Error('Energiemanagement-Gerät nicht hinzugefügt');
    this._requireActive();
    await this.runner.tickCharger();
    this._publish();
    return this.runner.tick();
  }

  /** Alle gespeicherten Ladevorgänge, neueste zuerst (für «CSV kopieren»). */
  getChargeSessions() {
    const log = this.runner && this.runner.chargeLog;
    return log ? log.sessions.slice().reverse() : [];
  }

  /** Messprotokoll zum Ladestand des Autos, älteste zuerst. */
  getCarSocLog() {
    return this.runner && this.runner.carSocLog ? this.runner.carSocLog.entries : [];
  }

  getShadow() {
    const cfg = this.getConfig();
    const base = {
      enabled: cfg.enabled, deviceExists: this.hasDevice(), priceDevice: !!this._device(), shadow: true, config: cfg,
    };
    if (!this.runner) return base;
    return {
      ...base,
      current: this.runner.current,
      pv: this.runner.pv.info(),
      lastTickAt: this.runner.lastTickAt,
      charger: { current: this.runner.chargerCurrent, ...this.chargerLog.summary() },
      batteryControl: this.runner.batteryControl,
      car: this.runner.carCurrent || null,
      fuse: this.runner.fuseCurrent ? { ...this.runner.fuseCurrent, watch: this._fuseWatch || null } : null,
      shareInfo: this.runner.shareInfo || null,
      pvAccuracy: this.pvAccuracy ? this.pvAccuracy.view(Date.now()) : null,
      pvHistory: this.runner.pvHistory ? { enabled: !!cfg.pv.history, ...this.runner.pvHistory.view(14, typeof this.runner.pv.geo === 'function' ? this.runner.pv.geo() : null) } : null,
      pvNowcast: this.runner.nowcastInfo || null,
      shareShift: this.runner.shareShift || 0,
      shareSurplusKwh: this.runner.shareSurplusKwh === undefined ? null : this.runner.shareSurplusKwh,
      sgready: this.runner.sgReadyCurrent || null,
      dhw: this.runner.dhwCurrent || null,
      dhwPrices: priceDays(this.runner.dayPrices(Date.now()), Date.now(), this.runner.tz),
      load: this.runner.loadProfile ? this.runner.loadProfile.info() : null,
      ledger: this.runner.ledger ? this.runner.ledger.summary() : null,
      ledgerPlans: this.runner.planSnaps || [],
      buffer: this.runner.bufferInfo || null,
      outlook: outlookView(this.getOutlook(), this.homey.clock.getTimezone()),
      commands: this.commandRecipes(),
      planAccuracy: this.runner.planAccuracy ? this.runner.planAccuracy.view(Date.now()) : null,
      chargeLog: this.runner.chargeLog ? this.runner.chargeLog.state(Date.now(), 20, this.homey.clock.getTimezone()) : null,
    };
  }

  /**
   * Auftrag aus der Eingabe berechnen: Frist (nächstes Mal HH:MM), Dauer, Auswahl der Viertelstunden.
   * Eingabe: { id, kind: 'charger'|'consumer', time: 'HH:MM', amount (kWh Wallbox, Stunden Verbraucher), powerKw?, maxPrice?, contiguous? }
   * @returns {{ error?: 'amount'|'time'|'device', result?: object, job?: object, name: string|null, id: string, kind: string }}
   */
  _resolveJob(j, cfg, nowMs, tz, slots) {
    const chargerKw = Math.max(1.4, Math.round(cfg.charger.maxAmps * cfg.charger.phases * 0.23 * 10) / 10);
    const amount = Number(j.amount);
    const kind = j.kind === 'charger' ? 'charger' : 'consumer';
    const base = { id: String(j.id || kind), kind, name: null };
    if (kind === 'consumer') {
      const c = cfg.consumers.find((x) => x.id === j.id && x.enabled && x.mode !== 'program'); // Programme haben ihre eigene Automatik
      if (!c) return { ...base, error: 'device' };
      base.name = c.name;
    } else if (!cfg.charger.id) {
      return { ...base, id: 'charger', error: 'device' };
    } else {
      base.id = 'charger';
    }
    // Wallbox: Ziel-Ladestand statt kWh (braucht den Ladestand und die Batteriegrösse des Autos)
    let amountKwh = amount;
    let soc = null;
    const target = Number(j.targetSoc);
    if (kind === 'charger' && Number.isFinite(target) && target > 0) {
      const cur = this.runner && this.runner.chargerCurrent ? this.runner.chargerCurrent.carSoc : null;
      if (!cfg.car.deviceId || cur === null || cur === undefined) return { ...base, error: 'carsoc' };
      if (!(cfg.car.capacityKwh > 0)) return { ...base, error: 'carcap' };
      soc = cur;
      amountKwh = Math.max(0, ((Math.min(100, target) - cur) / 100) * cfg.car.capacityKwh);
      if (amountKwh === 0) {
        return {
          ...base, error: 'reached', carSoc: cur, targetSoc: target,
        };
      }
    }
    if (!Number.isFinite(amountKwh) || amountKwh <= 0) return { ...base, error: 'amount' };
    const repeat = Object.prototype.hasOwnProperty.call(REPEATS, j.repeat) ? j.repeat : 'once';
    // Ein Ziel-Ladestand gilt für einen Ladevorgang; jede Woche gleich = Wochenvorlage des E-Autos
    if (repeat !== 'once' && soc !== null) return { ...base, error: 'repeatsoc' };
    const deadline = nextDeadline({
      time: j.time, repeat, afterMs: nowMs, tz,
    });
    if (!deadline) return { ...base, error: 'time' };
    // Wiederkehrend: höchstens in den 24 Stunden vor der Frist
    const notBefore = repeat === 'once' ? null : Math.max(nowMs, deadline - 24 * 3600 * 1000);
    const powerKw = Number(j.powerKw) > 0 ? Number(j.powerKw) : (kind === 'charger' ? chargerKw : null);
    const hours = kind === 'charger' ? amountKwh / powerKw : amount;
    const maxPrice = j.maxPrice === '' || j.maxPrice === null || j.maxPrice === undefined || !Number.isFinite(Number(j.maxPrice)) ? null : Number(j.maxPrice);
    const contiguous = kind === 'consumer' ? j.contiguous !== false : false;
    const result = planJob({
      slots, nowMs: notBefore || nowMs, deadlineMs: deadline, hours, maxPrice, contiguous,
    });
    const energyKwh = kind === 'charger' ? amountKwh : (powerKw ? powerKw * amount : null);
    const costChf = result.avg !== null && energyKwh !== null ? Math.round((result.starts.length / Math.max(1, result.need)) * energyKwh * result.avg) / 100 : null;
    const job = {
      id: base.id,
      kind,
      time: String(j.time),
      amount: Math.round(amountKwh * 10) / 10,
      targetSoc: soc !== null ? target : null,
      startSoc: soc,
      powerKw: Number(j.powerKw) > 0 ? Number(j.powerKw) : null,
      maxPrice,
      contiguous,
      deadline,
      repeat,
      from: notBefore,
      need: result.need,
      ran: [],
      runningQ: null,
      createdAt: nowMs,
    };
    return {
      ...base, carSoc: soc, targetSoc: soc !== null ? target : null, amountKwh: Math.round(amountKwh * 10) / 10, deadline, powerKw, hours: Math.round(hours * 100) / 100, maxPrice, energyKwh, costChf, ...result, job,
    };
  }

  _priceSlots(nowMs) {
    return this.runner.prices.range(nowMs - 3600 * 1000, nowMs + 50 * 3600 * 1000);
  }

  /** Vorschau: was würde der Planer für diese Aufträge wählen? Nichts wird gespeichert oder geschaltet. */
  previewPlan(body) {
    const cfg = this.getConfig();
    const nowMs = Date.now();
    const tz = this.homey.clock.getTimezone();
    if (!this.runner) throw new Error('EMS nicht gestartet');
    const list = Array.isArray(body && body.jobs) ? body.jobs.slice(0, 4) : [];
    const slots = this._priceSlots(nowMs);
    const results = list.map((j) => {
      const r = this._resolveJob(j, cfg, nowMs, tz, slots);
      const { job, ...rest } = r;
      return rest;
    });
    const rows = results.filter((x) => !x.error).map((x) => ({ id: x.id, name: x.name, starts: x.starts }));
    return { ...this.getPlan(rows), jobResults: results };
  }

  /** Auftrag speichern (ersetzt den Auftrag desselben Ziels). Gespeichert wird auch, wenn jetzt noch nicht alles planbar ist (Preise fehlen). */
  saveJob(body) {
    const cfg = this.getConfig();
    const nowMs = Date.now();
    const tz = this.homey.clock.getTimezone();
    if (!this.runner || !this.jobStore) throw new Error('EMS nicht gestartet');
    const r = this._resolveJob(body || {}, cfg, nowMs, tz, this._priceSlots(nowMs));
    if (r.error) {
      throw new Error({
        amount: 'Menge fehlt', time: 'Uhrzeit ungültig', repeatsoc: 'Ziel-Ladestand nur einmalig (jede Woche: Wochenvorlage des E-Autos)', device: 'Gerät nicht gewählt', carsoc: 'Ladestand des E-Autos unbekannt', carcap: 'Batteriegrösse des E-Autos fehlt', reached: 'Ziel-Ladestand ist schon erreicht',
      }[r.error]);
    }
    if (r.reason === 'deadline_passed') throw new Error('Frist ist schon vorbei');
    this.jobStore.put(r.job);
    this.app.log(`EMS: Auftrag ${r.id} gespeichert (${r.need} Viertelstunden bis ${r.time || body.time})`);
    return this.listJobs();
  }

  deleteJob(id) {
    if (!this.jobStore) throw new Error('EMS nicht gestartet');
    this.jobStore.remove(String(id));
    return this.listJobs();
  }

  /** Aktive Aufträge mit Stand für die Einstellungen. */
  listJobs() {
    if (!this.runner || !this.jobStore) return { jobs: [] };
    const cfg = this.getConfig();
    const nowMs = Date.now();
    const slots = this._priceSlots(nowMs);
    const jobs = this.jobStore.list().map((job) => {
      const r = stepJob({ job, slots, nowMs });
      const c = job.kind === 'consumer' ? cfg.consumers.find((x) => x.id === job.id) : null;
      return {
        id: job.id,
        kind: job.kind,
        name: c ? c.name : null,
        time: job.time,
        amount: job.amount,
        targetSoc: job.targetSoc === undefined ? null : job.targetSoc,
        powerKw: job.powerKw,
        maxPrice: job.maxPrice,
        contiguous: job.contiguous,
        repeat: job.repeat || 'once',
        deadline: job.deadline,
        need: job.need,
        done: r.ran.length,
        status: r.status,
        runningNow: r.wantOn && r.runningQ === Math.floor(nowMs / 900000) * 900000,
        wantOn: r.wantOn,
        from: r.starts.length ? r.starts[0] : null,
        to: r.starts.length ? r.starts[r.starts.length - 1] + 900000 : null,
        feasible: r.plan ? r.plan.feasible : true,
        reason: r.plan ? r.plan.reason : 'ok',
        planned: r.starts.length,
      };
    });
    return { jobs };
  }

  /** Geplante Ladezeiten des Autos als Zeile im Plan. */
  /**
   * Ausblick Hausanschluss (nächste 24 Stunden): erwarteter Netzbezug, wenn alles Geplante gleichzeitig läuft, gegen die Grenze
   * der Sicherung. Geplant ist nur, was einen Plan hat: Batterie-Fahrplan dieses EMS, E-Auto, Aufträge (z. B. Geschirrspüler).
   */
  getOutlook(nowMs = Date.now()) {
    if (!this.runner) return null;
    const cfg = this.getConfig();
    const r = this.runner;
    const Qms = 15 * 60 * 1000;
    const startsLoad = (key, name, starts, kw) => {
      const set = new Set((starts || []).map((t) => Math.floor(t / Qms) * Qms));
      return { key, name, kwAt: (t) => (set.has(Math.floor(t / Qms) * Qms) ? kw : 0) };
    };
    const loads = [];
    const mine = r.current && r.current.mine ? r.current.mine : null;
    if (cfg.battery.deviceId && mine && Array.isArray(mine.chargeSlots) && mine.chargeSlots.length) {
      loads.push(startsLoad('battery', 'Batterie', mine.chargeSlots.map((s) => s.start), Number(cfg.battery.chargePowerKw) || 0));
    }
    const carStarts = r.carCurrent && Array.isArray(r.carCurrent.starts) ? r.carCurrent.starts : [];
    // nur wenn das Auto angesteckt ist: ohne Auto gibt es keine Last, auch wenn ein Ziel geplant ist
    if (carStarts.length && r.chargerCurrent && r.chargerCurrent.connected) {
      loads.push(startsLoad('car', 'E-Auto', carStarts, Math.max(1.4, (cfg.charger.maxAmps * cfg.charger.phases * 230) / 1000)));
    }
    if (this.jobStore) {
      const slots = this._priceSlots(nowMs);
      for (const job of this.jobStore.list()) {
        const c = job.kind === 'consumer' ? cfg.consumers.find((x) => x.id === job.id) : null;
        const kw = c && c.assumedW > 0 ? c.assumedW / 1000 : 2; // ohne Angabe 2 kW angenommen
        const st = stepJob({ job, slots, nowMs });
        if (st && st.starts && st.starts.length) loads.push(startsLoad(`job:${job.id}`, c ? c.name : String(job.id), st.starts, kw));
      }
    }
    const b = cfg.battery;
    const base = r.loadProfile && r.loadProfile.dayCount() > 0 ? (t) => r.loadProfile.kwAt(t) : () => Number(b.bridgeLoadKw) || 1;
    const outlook = buildOutlook({
      nowMs, limitA: limitA(cfg.fuse), baseKwAt: base, pvKwAt: r._pvKwAt(nowMs), loads,
    });
    // Ohne gelerntes Lastprofil gilt die Annahme `bridgeLoadKw`: die Seite sagt das, statt sie als Messwert zu zeigen
    return outlook ? { ...outlook, baseLearned: !!(r.loadProfile && r.loadProfile.dayCount() > 0) } : outlook;
  }

  _carRow() {
    const c = this.runner && this.runner.carCurrent;
    if (!c || !c.starts || !c.starts.length) return [];
    return [{
      id: 'car', name: 'E-Auto', starts: c.starts, ran: [], preview: false,
    }];
  }

  _activeJobRows(nowMs) {
    if (!this.jobStore || !this.runner) return [];
    const cfg = this.getConfig();
    const slots = this._priceSlots(nowMs);
    return this.jobStore.list().map((job) => {
      const r = stepJob({ job, slots, nowMs });
      const c = job.kind === 'consumer' ? cfg.consumers.find((x) => x.id === job.id) : null;
      return {
        id: job.id, name: c ? c.name : null, starts: r.starts, ran: r.ran, preview: false,
      };
    });
  }

  /**
   * Gibt es für jeden Befehl der App einen Flow? (Badge in den Einstellungen)
   * @returns {Promise<{ok:boolean, status?:object, error?:string}>} status: Befehl -> { state: ok|empty|broken|off|missing, flows }
   */
  async commandFlowStatus() {
    try {
      const inputs = new Inputs(this.homey, (m) => this.app.log(m));
      const { standard, advanced } = await inputs.rawFlows();
      const cfg = this.getConfig();
      const ids = listCommands(cfg, this._lang()).map((c) => c.id);
      const status = commandFlowStatus(ids, standard, advanced);
      // Warmwasser über den Auslöser «Soll setzen»: auch dort muss ein Flow warten
      if (cfg.dhw && cfg.dhw.enabled && cfg.dhw.output === 'trigger') status['dhw.setpoint'] = triggerFlowStatus('ems_dhw_setpoint', standard, advanced);
      return { ok: true, status };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  }

  /** Flows, die als Schaltziel für Verbraucher gewählt werden können. */
  async listFlows() {
    const inputs = new Inputs(this.homey, (m) => this.app.log(m));
    return inputs.listFlows();
  }

  /** Alle Geräte mit ihren Capabilities für die Auswahl in den Einstellungen. */
  async listDevices() {
    const inputs = new Inputs(this.homey, (m) => this.app.log(m));
    return inputs.listDevices();
  }
}

module.exports = { EmsController };
