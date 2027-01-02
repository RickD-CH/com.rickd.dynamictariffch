'use strict';

const { decideBattery } = require('./planner/battery');
const { currentSlot } = require('./planner/slots');
const {
  evaluateCharger, makeChargerState, shareBudgetW, surplusShare, gateState, failSafe, CONSTANTS: CC, applyFuseCap,
} = require('./planner/charger');
const { evaluateConsumer, makeConsumerState } = require('./planner/consumer');
const { decideProgram, disarm } = require('./planner/program');
const {
  decideSgReady, makeSgReadyState, relaysFor, parseSgReadyState,
} = require('./planner/sgready');
const { dhwToSgCfg, cheapestPreview } = require('./planner/dhw');
const {
  startOfLocalDay, addLocalDays, localParts, localDateKey,
} = require('../time');
const { forecastGate } = require('./planner/forecastGate');
const { applyShareBonus } = require('./planner/shareBonus');
const {
  decideDelay, makeDelayState, releaseTimeOf,
} = require('./planner/dhwDelay');
const { stepJob, rollJob } = require('./planner/jobs');
const { cheapestBlock } = require('./planner/program');
const { LoadProfile } = require('./LoadProfile');
const { DecisionLedger } = require('./DecisionLedger');
const { PlanAccuracy } = require('./PlanAccuracy');
const { PvHistory } = require('./PvHistory');
const { CarSocLog } = require('./CarSocLog');
const { makePlugLock, stepPlugLock, WARN_LOCK } = require('./planner/plugLock');
const { ChargeLog } = require('./ChargeLog');
const { SwitchLog } = require('./SwitchLog');
const { stepFusePeak } = require('../WidgetData');
const {
  limitA, chargerCapAmps, settleCap, stepChargerHold, makeFuseState, stepFuse, RETRY_MS: FUSE_RETRY_MS, FAIL_AFTER,
} = require('./planner/fuse');
const {
  buildCommands, makeBatteryControlState, stepBatteryControl, markSent,
} = require('./planner/batteryControl');
const { makeFollowState, stepBatteryFollow } = require('./planner/batteryFollow');

const MAX_BATTERY_EVENTS = 50;
const START_SETTLE_MS = 90 * 1000; // nach einem Start darf kein weiterer Überschuss-Verbraucher starten, bis die Messung ihn zeigt
const HOLD_STOP_MAX_MS = 180 * 1000; // so lange darf ein höher priorisierter Verbraucher wegen eines noch laufenden niedrigeren weiterlaufen
const { carPlan, nextDeparture } = require('./planner/carSchedule');

const PRICE_REFRESH_MS = 10 * 60 * 1000;
const PV_REFRESH_MS = 15 * 60 * 1000;
const SNAPSHOT_MAX_AGE_MS = 5000;
const MAX_CONSUMER_EVENTS = 100;
const IDLE_MS = 5 * 60 * 1000;
const SG_FEEDBACK_SETTLE_MS = 5 * 60 * 1000; // so lange darf die Wärmepumpe brauchen, bis sie den neuen SG-Ready-Zustand meldet
const SETPOINT_CHECK_MS = 10 * 60 * 1000; // so lange darf das Gerät brauchen, bis es den zurückgesetzten Soll meldet (gemessen: Modbus-Wärmepumpe etwa 4 Minuten)
const LATE_OFF_SEEN_MS = 60000; // meldet sich das Gerät so lange nach dem gescheiterten «ein» noch als aus, kam der Befehl nicht an
const SET_RETRY_MS = [60000, 2 * 60000, 5 * 60000]; // Pausen bis zum nächsten «Strom einstellen»: ein hängender Flow hält den schnellen Lauf 30 s auf
const SET_UP_RETRY_MS = 30 * 60000; // zieht das Auto nur weniger als geplant: nach fünf Wiederholungen so lange warten (vielleicht begrenzt es selbst)
const SET_ARRIVED_MS = 2 * 60000; // steht die Ladeleistung so lange nach dem Fehler auf dem geplanten Wert, kam der Befehl doch an
const CHARGER_OVER_TIMEOUT_MS = 10000; // bei Überlast nur so lange auf die Wallbox warten (sonst 30 s): der nächste Schritt des Schutzes soll nicht warten
const SG_OFF_RETRY_MS = [5 * 60000, 30 * 60000]; // SG-Ready-Modul aus, Relais hängt: in der ersten Stunde alle 5, danach alle 30 Minuten
const SG_OFF_MAX_MS = 24 * 3600000; // danach aufgeben (Relais defekt oder gelöscht)
const SG_STUCK_MS = 30 * 60000; // so lange sperrt ein nicht schaltbares SG-Ready-Relais das Warmwasser-Programm höchstens
const DHW_OUT_MAX_MS = 24 * 3600000; // älter: «zurück auf Normal» nicht mehr nachholen
const LATE_ON_MS = 5 * 60000; // so lange nach einem gescheiterten «ein» gilt ein laufendes Gerät als von der App eingeschaltet (Bestätigung kam zu spät)
const DHW_BASE_HOLD_MS = 30 * 60000; // so lange nach dem Programm-Ende den gemeldeten WW-Soll nicht als Basis übernehmen

/**
 * Ein Durchlauf des EMS: Eingänge lesen, entscheiden, protokollieren und (nur wo `live` gesetzt
 * ist) die Befehle über die Ausgänge senden. Alle Abhängigkeiten werden übergeben (Tests mit Attrappen).
 *
 *   Batterie    Plan; gesteuert nur mit Batteriesteuerung und live
 *   Wallbox     Schattenmodus oder live (`charger.live`)
 *   Verbraucher Schattenmodus oder live (je Verbraucher `live`)
 */
const PROGRAM_RETRY_MS = 5 * 60 * 1000; // Pause nach einem fehlgeschlagenen Programmstart
const PROGRAM_MAX_TRIES = 3;
const MAX_GAP_MS = 6 * 60 * 1000; // längste Lücke zwischen zwei Läufen, die beim Mitrechnen der Ladeenergie voll zählt
const SOC_BLIND_MS = 30 * 60 * 1000; // so lange behält die Batterie den letzten Modus, wenn ihr Ladestand nicht lesbar ist
const CHARGER_AWAY_MS = 30 * 60 * 1000; // so lange bleibt ein laufendes Laden unberührt, wenn Homey die Wallbox als «nicht verfügbar» meldet
const PV_ASLEEP_KW = 0.1; // unter dieser Prognose (kW) ist ein nicht verfügbarer Wechselrichter kein Ausfall, sondern Nacht
const PV_ASLEEP_W = 50; // dasselbe ohne Prognose: letzter gemeldeter Wert (W)
const CAR_BLIND_MS = 30 * 60 * 1000; // so lange bleibt die Entladesperre, wenn die Wallbox nicht lesbar ist
const CAR_RELEASE_MS = 2 * 60 * 1000; // so lange ohne Ladeleistung, bis die Batterie wieder entladen darf (Pausen, Phasenwechsel)
const CHARGE_NOW_KEEP_MS = 24 * 3600 * 1000; // so lange gilt der gespeicherte Zähler von «Sofortladen» nach einem Neustart
const CHARGER_SENT_IDLE_MS = 10 * 60 * 1000; // so lange ohne Ladeleistung nach dem letzten eigenen Befehl: das eigene Laden ist vorbei

/** Ladeverlust zwischen Wallbox und Autobatterie: von 1 kWh an der Wallbox kommen rund 0,9 kWh an. */
const CAR_CHARGE_EFFICIENCY = 0.9;

/** Was der Planer beim nächsten Lauf über diesen Entscheid wissen muss (`prev` in `decideBattery`). */
function prevOf(r, cur) {
  return {
    mode: r.mode,
    slotStart: cur ? cur.start : null,
    target: Number.isFinite(r.targetEff) ? r.targetEff : null,
    atReserve: !!r.atReserve,
    buffer: !!r.buffer,
    reserve: !!r.backupReserve,
    reserveSoc: r.reserveSoc,
    refill: !!r.refill,
  };
}

/** Meldet Homey, dass es das Gerät nicht (mehr) gibt? */
const notFound = (err) => !!err && (err.statusCode === 404 || /not.?found/i.test(String(err.message || '')));

class EmsRunner {
  constructor({
    getConfig, prices, pv, inputs, actuators = null, shadowLog, chargerLog = null, planLog = null, jobs = null, store = null, pvAccuracy = null, onAutoFactor = null,
    onConsumerEvent = null, onProgramExpired = null, onChargeNowOff = null, onChargeFinished = null, feedInAt = null, isActive = () => true, tz = 'Europe/Zurich', log = () => {},
  }) {
    this.isActive = isActive; // false = EMS aus: ein noch laufender Durchgang sendet der Batterie nichts mehr
    this.planLog = planLog;
    this.pvAccuracy = pvAccuracy;
    this.onAutoFactor = onAutoFactor;
    this._autoFactorDay = null;
    this.onChargeNowOff = onChargeNowOff;
    this.feedInAt = feedInAt;
    this.fuseSt = makeFuseState();
    this.fuseCurrent = null;
    this.fuseBlocked = new Set();
    this.fuseCapAmps = null;
    this._fuseThrottling = false;
    this._wasConnected = null;
    this.jobs = jobs;
    this.getConfig = getConfig;
    this.prices = prices;
    this.pv = pv;
    this.inputs = inputs;
    this.actuators = actuators;
    this.chargerLog = chargerLog;
    this.store = store;
    this.onConsumerEvent = onConsumerEvent;
    this.onProgramExpired = onProgramExpired;
    this.tz = tz;
    this.log = log;

    this.prev = null;
    this._lastBattery = null; // letzter Batterie-Entscheid mit bekanntem Ladestand { mine, at, slotStart }
    this._socMissingSince = null;
    this.current = null;
    this.lastTickAt = null;
    this.errors = [];
    this.safetyStops = new Map(); // Verbraucher-ID -> Meldung, solange ein Sicherheits-Stopp (Akku-Höchstdauer) gesperrt ist

    this.chargerSt = makeChargerState();
    this._queues = new Map();
    this.chargerWarm = false; // erster Lauf nach dem Start: nur beobachten, nichts senden
    this._setFail = null; // das letzte «Strom einstellen» der Wallbox ging nicht durch: { id, amps, phases, n, at }
    this._setOk = null; // zuletzt bestätigter Strom { amps, phases }
    this._chargerSent = undefined; // selbst gestartetes Laden { amps, phases }, gespeichert (Notfallschutz nach einem Neustart)
    this.plugLockSt = makePlugLock(this._load('plugLock', null)); // Wallbox ohne Auto gesperrt, damit sie beim Einstecken nicht von selbst lädt
    this._chargerIdleSince = null;
    this._chargerAwaySince = null; // seit wann Homey die Wallbox als «nicht verfügbar» meldet
    this._batterySeen = null; // letzter gelesener Ladestand { soc, at }, falls die Batterie ausfällt
    this.gateBlocked = false;
    this.chargerCurrent = null;
    this.readings = null; // Messwerte des letzten schnellen Laufs für das Gerät, auch wenn die Wallbox nicht gesteuert wird
    this.chargerCommands = [];
    this.prevV = null; // Zustand des Batterie-Planers für das eigene Szenario (virtuelle Batterie, nur Auswertung)
    this.planSnaps = this._load('ledgerPlans', []); // Eingaben und Ergebnis des Planers, wenn das eigene Szenario mit dem Laden beginnt (Fehlersuche)

    this.consumerStates = new Map();
    this.consumerCurrent = [];
    this.consumerEvents = this._load('consumerEvents', []);
    // Frühere Versionen speicherten jede Wiederholung: nur echte Wechsel und Fehler behalten
    this.batteryEvents = this._load('batteryEvents', []).filter((e) => e && (e.why !== 'Wiederholung' || e.error));
    this.fuseEvents = this._load('fuseEvents', []);
    // Protokoll Sonne: einmal pro Tag, wenn die Prognose tagsüber nachgeführt wird (Nowcast)
    this.sunEvents = this._load('sunEvents', []);
    this.nowcastInfo = null;
    // Protokoll: Umschalten von Hand oder per Flow, Befehl zur Notstrom-Reserve, fehlgeschlagene Befehle
    this.switchLog = new SwitchLog(store, log, tz);
    // Protokoll Warmwasser: Wechsel von SG-Ready und Warmwasser-Programm (Zustand beim ersten Lauf ist nur die Ausgangslage)
    this.hwEvents = this._load('hwEvents', []);
    this._hwLogged = { sg: undefined, dhw: undefined };
    this._sgOff = null; // SG-Ready-Modul aus, aber das Relais liess sich nicht lösen: { since, at, live }
    this._sgMemLive = null; // stammen _sgReadyRelay/_sgReadyFlowState aus echten Befehlen (true) oder aus dem Testmodus (false)?
    this._sgGone = null; // Relais, das es laut Homey nicht (mehr) gibt (Geräte-ID)
    this._sgForceMaybe = false; // das Zwangs-Relais ist oder könnte an sein (auch wenn der Befehl dafür scheinbar scheiterte)
    this._hwPending = { sg: null, dhw: null }; // gewünschter Wechsel, dessen Befehl noch nicht durchging
    this.fusePeak = this._load('fusePeak', null);
    // Auto ohne Ladestand: seit dem Einstecken geladene Energie (auf 0,5 kWh gerundet gespeichert, übersteht einen Neustart)
    const cs = this._load('carSession', null);
    this._carSession = cs && Number.isFinite(cs.kwh) ? { kwh: cs.kwh, dep: cs.dep || null, last: null } : null;
    // Seit der letzten Ladestand-Meldung des Autos geladene Energie (auf 0,25 kWh gerundet gespeichert, übersteht einen Neustart)
    const cc = this._load('carCharged', null);
    this._carCharged = cc && Number.isFinite(cc.soc) && Number.isFinite(cc.kwh) ? { soc: cc.soc, kwh: cc.kwh, last: null } : null;
    this.carSocEst = null;
    this._carRun = null; // { q, at, soc }: Viertelstunde, in der für dieses Ziel (Abfahrt, Ladestand) geladen wird; sie läuft zu Ende
    // Hausanschluss-Schutz: was abgeschaltet wurde und wie weit gedrosselt wird, übersteht einen Neustart (sonst würden abgeschaltete Geräte nie freigegeben)
    const fz = this._load('fuseState', null);
    if (fz && Array.isArray(fz.shed)) {
      this.fuseSt.shed = fz.shed.filter((k) => typeof k === 'string');
      this.fuseSt.level = Number.isFinite(Number(fz.level)) ? Number(fz.level) : 0;
      this.fuseSt.lastShedAt = Number.isFinite(fz.lastShedAt) ? fz.lastShedAt : null;
      if (typeof fz.liveSeen === 'boolean') this.fuseSt.liveSeen = fz.liveSeen;
      for (const k of ['tries', 'sentAt', 'failed', 'offSeen']) if (fz[k] && typeof fz[k] === 'object') this.fuseSt[k] = { ...fz[k] };
    }
    // Soll-Prüfung nach «zurück auf Normal»: nur eine gültige gespeicherte Prüfung übernehmen
    const nc = this._load('dhwNormalCheck', null);
    if (nc && Number.isFinite(nc.expectC) && Number.isFinite(nc.since)) this._dhwNormalCheck = { expectC: nc.expectC, since: nc.since, tries: Number(nc.tries) || 0, ...(Number(nc.errors) > 0 ? { errors: Number(nc.errors) } : {}) };
    this.loadProfile = new LoadProfile(this.store, this.tz);
    this.ledger = new DecisionLedger(this.store, this.tz);
    this.planAccuracy = new PlanAccuracy(this.store, this.tz);
    this.pvHistory = new PvHistory(this.store, this.tz);
    this.carSocLog = new CarSocLog({ store: this.store, log });
    this.chargeLog = new ChargeLog({ store: this.store, onFinished: onChargeFinished, log });
    this.batteryCtl = makeBatteryControlState();
    this._batterySent = this._load('batterySent', null); // zuletzt wirklich gesendeter Modus, für die Freigabe nach einem Neustart
    this._reserveSent = this._load('reserveSent', null); // zuletzt gemeldete Notstrom-Reserve in Prozent, null = aus oder nie gemeldet
    this.batteryFollowSt = makeFollowState();
    this._followState = null; // letzter Stand der Wirkungsprüfung (für Ereignisse bei Wechsel)
    this.batteryControl = null;
    this._loadConsumerStates();
    this._snapshot = null;

    this.sgReadyState = this._load('sgReadyState', null) || makeSgReadyState();
    this.sgReadyCurrent = null;
    this._sgReadyRelay = { recommend: null, force: null }; // zuletzt gesendeter Wert je Relais, nicht gespeichert
    this._sgReadyFlowState = null; // zuletzt gestarteter Zustands-Flow
    this._sgReadyExpected = null;
    this._sgReadyExpectedSince = 0;
    this._sgReadyMismatchLogged = false;
    // Warmwasser-Programm (eigenes Modul): nach einem Neustart mitten im Programm weiss das «aus» beim Ende, dass es gesetzt wurde
    this.dhwState = this._load('dhwState', null) || makeSgReadyState();
    this.dhwCurrent = null;
    this._cnSaved = this._load('chargeNowCount', null); // Zähler von «Sofortladen», übersteht einen Neustart
    this.dhwDelay = this._load('dhwDelay', null) || makeDelayState(); // Warmwasser verzögern (der WW-Soll ist abgesenkt), übersteht einen Neustart
    this._dhwOn = this.dhwState.state === 'dhw' ? true : null;
    // Das Programm ist zu Ende, aber «zurück auf Normal» ging vor dem Neustart nicht durch: nachholen
    const dhwOut = this._load('dhwOut', null);
    this._dhwCatchUp = this._dhwOn === null && !!dhwOut && dhwOut.on === true && Date.now() - dhwOut.at < DHW_OUT_MAX_MS;
    // Ebenso SG-Ready: der Lauf ist zu Ende, das Relais aber noch an
    this._sgOut = this._load('sgOut', null);
    const sgOff = this._load('sgOff', null);
    this._sgOff = sgOff && sgOff.live === false ? sgOff : null; // mit echten Versuchen beginnt die Frist neu: war die App lange aus, zählt das nicht mit
    this._sgForceMaybe = this._sgOut === 'forced';
    if (this.sgReadyState.state === 'off' && this._sgStillOn()) {
      this._hwLogged.sg = this._sgOut;
      this._hwPending.sg = { state: 'off', reason: null, since: Date.now() }; // gilt schon vor dem ersten Lauf (Freigabe gleich nach dem Start)
    }
    // Pausiert (Schalter im Widget): beendet einen laufenden Lauf und sperrt neue Starts; bleibt über Neustarts erhalten
    const pz = this._load('paused', null) || {};
    this.paused = { sgready: pz.sgready === true, dhw: pz.dhw === true };
    this._savedJson = new Map(); // zuletzt gespeicherter Inhalt je Schlüssel
    this._lastConsumerStartAt = 0; // letzter Start eines Verbrauchers (für die Priorität bei Überschuss)
    this._dhwSollBase = null; // WW-Soll vor dem Programm
    if (this._dhwNormalCheck === undefined) this._dhwNormalCheck = null; // Prüfung, ob der Soll nach «zurück auf Normal» wirklich zurück ist: { expectC, since, tries }
    this._dhwBaseHoldUntil = 0;
    this._manual = { sgready: false, dhw: false }; // Start von Hand angefordert, wird im nächsten Lauf einmal verbraucht
  }

  /** Start von Hand (Widget-Knopf oder Flow) für SG-Ready oder das Warmwasser-Programm anfordern. */
  requestManualStart(which) {
    if (which !== 'sgready' && which !== 'dhw') throw new Error('Unbekanntes Modul');
    this._manual[which] = true;
  }

  _takeManual(which) {
    const v = this._manual[which] === true;
    this._manual[which] = false;
    return v;
  }

  /** SG-Ready oder Warmwasser-Programm pausieren bzw. wieder freigeben. */
  setPaused(which, on) {
    if (which !== 'sgready' && which !== 'dhw') throw new Error('Unbekanntes Modul');
    const was = this.paused[which];
    this.paused[which] = on === true;
    this._save('paused', { ...this.paused });
    if (was !== this.paused[which] && this.switchLog) this.switchLog.paused(which, this.paused[which]);
  }

  _load(key, fallback) {
    try {
      const v = this.store ? this.store.get(key) : null;
      return v === undefined || v === null ? fallback : v;
    } catch (err) {
      return fallback;
    }
  }

  _save(key, value) {
    try {
      if (!this.store) return;
      // Nur schreiben, wenn sich etwas geändert hat (Zustände werden jeden Takt «gespeichert», ändern sich aber selten): schont den Flash-Speicher
      const j = JSON.stringify(value);
      if (this._savedJson.get(key) === j) return;
      this.store.set(key, value);
      this._savedJson.set(key, j);
    } catch (err) { /* nicht kritisch */ }
  }

  _loadConsumerStates() {
    const saved = this._load('consumerStates', {});
    for (const [id, s] of Object.entries(saved || {})) {
      this.consumerStates.set(id, {
        ...makeConsumerState(),
        isOn: s.isOn === true,
        startedAt: s.startedAt ?? null,
        stoppedAt: s.stoppedAt ?? null,
        forceUntil: s.forceUntil ?? null,
        forceArmed: s.forceArmed !== false,
        byApp: s.byApp === true,
        programDay: s.programDay ?? null,
        programStartedAt: s.programStartedAt ?? null,
        // Akku-Verbraucher (z. B. eBike): Sperre und Höchstdauer überstehen einen Neustart der App
        accuFull: s.accuFull === true,
        accuLockedAt: s.accuLockedAt ?? null,
        accuLow: s.accuLow === true,
        accuOnSince: s.accuOnSince ?? null,
        accuStartV: Number.isFinite(s.accuStartV) ? s.accuStartV : null,
        onTriedAt: Number.isFinite(s.onTriedAt) ? s.onTriedAt : null,
        accuStale: s.accuStale && Number.isFinite(s.accuStale.v) && Number.isFinite(s.accuStale.at) ? { v: s.accuStale.v, at: s.accuStale.at } : null,
      });
    }
  }

  _saveConsumerStates() {
    const out = {};
    for (const [id, s] of this.consumerStates) {
      out[id] = {
        isOn: s.isOn, byApp: s.byApp === true, onTriedAt: s.onTriedAt ?? null, startedAt: s.startedAt, stoppedAt: s.stoppedAt, forceUntil: s.forceUntil, forceArmed: s.forceArmed, programDay: s.programDay, programStartedAt: s.programStartedAt,
        accuFull: s.accuFull === true, accuLockedAt: s.accuLockedAt ?? null, accuLow: s.accuLow === true, accuOnSince: s.accuOnSince ?? null, accuStartV: s.accuStartV ?? null, accuStale: s.accuStale || null,
      };
    }
    this._save('consumerStates', out);
  }

  // ------------------------------------------------------------ Batterie (Schattenmodus)

  /** Läufe derselben Art nacheinander (Zeitplan, Widget, Flow und Freigabe können gleichzeitig kommen). */
  _serial(key, fn) {
    const prev = this._queues.get(key);
    const run = prev ? prev.then(fn, fn) : fn();
    const tail = Promise.resolve(run).then(() => {}, () => {}).then(() => {
      if (this._queues.get(key) === tail) this._queues.delete(key);
    });
    this._queues.set(key, tail);
    return run;
  }

  /** Preise aus dem Speicher des Preisgeräts nachladen, wenn sie alt sind. */
  async _ensurePrices(nowMs) {
    if (typeof this.prices.refresh !== 'function') return;
    if (!this.prices.fetchedAt || nowMs - this.prices.fetchedAt > PRICE_REFRESH_MS) await this.prices.refresh(nowMs);
  }

  tick(nowMs) {
    return this._serial('battery', () => this._tickBattery(nowMs === undefined ? Date.now() : nowMs));
  }

  async _tickBattery(nowMs) {
    const cfg = this.getConfig();
    const b = cfg.battery;
    await this._ensurePrices(nowMs); // auch ohne Batterie: Programme, SG-Ready und Ladeprotokoll brauchen sie
    if (!b.deviceId) {
      this.current = null; this.lastTickAt = nowMs; return null;
    } // ohne Batterie gibt es nichts zu planen

    await this._refreshPv(cfg, nowMs);

    const bat = await this.inputs.battery(b);

    const slots = this.prices.getSlots(nowMs);
    const solarKwh = this.pv.forecastKwh(nowMs, b.lookaheadHours || 24);
    const capacityKwh = bat.capacityKwh && bat.capacityKwh > 0 ? bat.capacityKwh : b.capacityKwh;

    this.bufferInfo = this._buffer(b, capacityKwh, nowMs);
    const bcfg = { ...b, capacityKwh, bufferPct: this.bufferInfo.pct };
    let mine = decideBattery({
      cfg: bcfg,
      soc: bat.soc,
      slots,
      solarKwh,
      prev: this.prev,
      nowMs,
      pvKwAt: this._pvKwAt(nowMs),
      tz: this.tz,
      loadKwAt: b.bridgeLoadMode !== 'fixed' && this.loadProfile.dayCount() > 0 ? (t) => this.loadProfile.kwAt(t) : null,
      feedInRp: typeof this.feedInAt === 'function' ? (this.feedInAt(nowMs) || 0) : 0,
    });

    const cur = currentSlot(slots, nowMs);
    if (!mine.unknown) {
      this._socMissingSince = null;
      this._lastBattery = { mine, at: nowMs, slotStart: cur ? cur.start : null };
      this.prev = prevOf(mine, cur);
    } else {
      const noSoc = mine.unknown === 'soc';
      const kept = noSoc ? this._keepBatteryMode(cur, nowMs) : null;
      const reserveOn = mine.backupReserve === true;
      // «Normal» ohne Grundlage ist kein Entscheid des Planers: als Vorgeschichte hielte es ihn danach vom Aufsparen ab. Dass die Notstrom-Reserve
      // schon ein war, bleibt gemerkt: sonst löste das erste Prozent darunter ein Nachladen aus wie beim Einschalten.
      const was = this.prev;
      if (kept) mine = kept;
      else if (reserveOn && mine.unknown === 'prices') this.prev = { mode: null, reserve: true, reserveSoc: mine.reserveSoc };
      else if (reserveOn && was && was.reserve) this.prev = { mode: null, reserve: true, reserveSoc: was.reserveSoc, refill: was.refill };
      else this.prev = null;
      // Ohne Ladestand lässt sich die Notstrom-Reserve nicht überwachen: nicht entladen, bis er wieder da ist
      if (reserveOn && noSoc && mine.mode === 'normal') mine = { ...mine, mode: 'hold', reason: 'Notstrom-Reserve: hält, bis der SoC wieder bekannt ist' };
    }
    // Franken-Auswertung (Modell): beide Entscheide mit echtem Verbrauch, Solarstrom und Preisen
    const chNow = this.chargerCurrent;
    // Fehlt der Solarwert am Tag, wird die Zeit übersprungen: sonst gälte die Sonne als 0 und der ganze Verbrauch als Netzbezug
    if (cur && chNow && chNow.pvMissing !== true && Number.isFinite(chNow.at) && nowMs - chNow.at < 10 * 60000) {
      // Eigenes Szenario: derselbe Planer entscheidet auf dem Ladestand der virtuellen Batterie, die er selbst erzeugt hat (nicht auf dem der echten,
      // die das andere EMS steuert). Nur für die Auswertung, gesendet wird weiterhin nur der Entscheid `mine`.
      let mineV = null;
      let targetVSoc = null;
      try {
        const vSoc = this.ledger.virtualSoc(nowMs, capacityKwh, bat.soc);
        if (Number.isFinite(vSoc)) {
          const dv = decideBattery({
            cfg: bcfg,
            soc: vSoc,
            slots,
            solarKwh,
            prev: this.prevV,
            nowMs,
            pvKwAt: this._pvKwAt(nowMs),
            tz: this.tz,
            loadKwAt: b.bridgeLoadMode !== 'fixed' && this.loadProfile.dayCount() > 0 ? (t) => this.loadProfile.kwAt(t) : null,
            feedInRp: typeof this.feedInAt === 'function' ? (this.feedInAt(nowMs) || 0) : 0,
          });
          if (dv.mode === 'charge' && (!this.prevV || this.prevV.mode !== 'charge')) {
            this._snapPlan({
              nowMs, soc: vSoc, dv, cfg: bcfg, slots, price: cur.price,
              pvKwAt: this._pvKwAt(nowMs),
              loadKwAt: b.bridgeLoadMode !== 'fixed' && this.loadProfile.dayCount() > 0 ? (t) => this.loadProfile.kwAt(t) : null,
            });
          }
          this.prevV = prevOf(dv, cur);
          mineV = dv.mode;
          targetVSoc = Number.isFinite(dv.targetEff) ? dv.targetEff : null;
        }
      } catch (err) {
        this.log(`[EMS] Szenario-Rechnung: ${err && err.message}`);
      }
      this.ledger.step({
        nowMs,
        mineV,
        gridW: chNow.gridW,
        mine: mine.mode,
        other: null,
        price: cur.price,
        feedIn: typeof this.feedInAt === 'function' ? this.feedInAt(nowMs) : 0,
        houseW: chNow.houseW,
        pvW: chNow.pvW,
        socPct: bat.soc,
        p: {
          capacityKwh, efficiency: 0.9, powerKw: b.chargePowerKw, floorSoc: b.floorSoc, targetSoc: Number.isFinite(mine.targetEff) ? mine.targetEff : b.targetSoc, targetVSoc: Number.isFinite(targetVSoc) ? targetVSoc : null, targetOtherSoc: b.targetSoc,
        },
      });
    }
    if (this.planLog) this.planLog.record({ nowMs, battery: mine.mode });
    await this._controlBattery(cfg, mine, nowMs, bat);
    await this._syncReserve(cfg);

    this.lastTickAt = nowMs;
    this.errors = [bat.error, this.prices.error, this.pv.error].filter(Boolean);
    this.current = {
      at: nowMs,
      soc: bat.soc,
      batteryReading: { powerW: Number.isFinite(bat.powerW) ? bat.powerW : null, direction: bat.direction || null, source: bat.powerSource || 'none' }, // wie die Batterieleistung gelesen wurde (Einstellungen zeigen es an)
      capacityKwh,
      price: cur ? cur.price : null,
      mine,
      priceSlots: slots.length,
      priceFetchedAt: this.prices.fetchedAt,
      pvFactor: this.pv.factor,
      errors: this.errors,
    };
    return this.current;
  }

  /**
   * Der Ladestand der Batterie ist gerade nicht lesbar: den letzten Modus behalten, höchstens 30 Minuten (null = nicht möglich).
   * «Laden» nur in Viertelstunden, die schon zum Laden geplant waren. Kurz nach einem Neustart gilt ein zuletzt gesendetes «Halten».
   */
  _keepBatteryMode(cur, nowMs) {
    if (this._socMissingSince === null) this._socMissingSince = nowMs;
    const reason = 'SoC unbekannt - letzter Modus bleibt';
    const last = this._lastBattery;
    if (last) {
      if (nowMs - last.at >= SOC_BLIND_MS) return null;
      const planned = !!cur && (last.slotStart === cur.start || (last.mine.chargeSlots || []).some((s) => s.start === cur.start));
      return last.mine.mode === 'charge' && !planned ? null : { ...last.mine, reason };
    }
    if (this._batterySent !== 'hold' || nowMs - this._socMissingSince >= SOC_BLIND_MS) return null;
    return {
      mode: 'hold', reason, chargeSlots: [], reserveSlots: [],
    };
  }

  /**
   * PV-Prognose auffrischen. Quelle laut Einstellung:
   *   external  nur eingelieferte Prognose (Flow-Aktion)
   *   homey     Tageswerte von Homey, device = Tageswerte eines Geräts
   *   auto      eingelieferte Prognose, solange sie frisch ist, sonst Homey, sonst das gewählte Gerät
   * Tageswerte werden höchstens alle 15 Minuten gelesen und als Tageskurve verteilt.
   */
  async _refreshPv(cfg, nowMs) {
    this._configurePv(cfg);
    const pvCfg = cfg.pv || {};
    const mode = pvCfg.source || 'auto';
    const key = JSON.stringify([mode, pvCfg.device, pvCfg.factor]);
    const extFresh = typeof this.pv.externalFresh === 'function' && this.pv.externalFresh(nowMs);
    const wantsDaily = mode !== 'external' && !(mode === 'auto' && extFresh) && typeof this.inputs.solarForecast === 'function';
    if (wantsDaily) {
      const dailyActive = this.pv.source === 'homey' || this.pv.source === 'device';
      if (this._pvKey === key && dailyActive && this._pvReadAt && nowMs - this._pvReadAt <= PV_REFRESH_MS) return;
      this._pvKey = key;
      this._pvReadAt = nowMs;
      const d = await this.inputs.solarForecast(pvCfg, mode, { nowMs, tz: this.tz });
      if (d && typeof this.pv.setDaily === 'function' && this.pv.setDaily(d, nowMs, this.tz)) return;
    }
    if (!this.pv.fetchedAt || nowMs - this.pv.fetchedAt > PV_REFRESH_MS) await this.pv.refresh(nowMs);
  }

  /**
   * Batteriesteuerung: sendet bei einem Moduswechsel (und als Wiederholung) die Karten der gewählten Vorlage.
   * Live nur, wenn der Silent-Modus aus und der Schalter der Batterie auf live steht; sonst wird nur protokolliert.
   */
  async _controlBattery(cfg, mine, nowMs, bat = {}) {
    const b = cfg.battery;
    const ctl = b.control || {};
    if (!this.isActive()) return; // EMS inzwischen aus: die Freigabe hat das letzte Wort
    if (!ctl.enabled || !this.actuators) {
      this.batteryControl = null; this._followState = null; return;
    }
    const live = ctl.live === true && cfg.silent !== true;
    const carCharging = this._carActive(nowMs);
    const step = stepBatteryControl({
      st: this.batteryCtl, mode: mine.mode, nowMs, repeatMs: ctl.repeatMin * 60000, carCharging, live,
    });
    let executed = [];
    let error = null;
    if (step.send) {
      const target = Number.isFinite(mine.targetEff) ? mine.targetEff : b.targetSoc;
      this._lastTarget = target;
      const cmds = buildCommands(mine.mode, { power: b.chargePowerKw * 1000, target_soc: target, normal_discharge: ctl.normalDischargeW }, { carCharging });
      try {
        executed = await this.actuators.battery(b.deviceId, cmds, { live });
        markSent(this.batteryCtl, mine.mode, nowMs, cmds);
        if (live) this._noteBatterySent(mine.mode, cmds.some((x) => x.locked));
        this._cmdOk('battery:');
      } catch (err) {
        error = err && err.message ? err.message : String(err);
        this.log(`[EMS] Batterie-Befehl fehlgeschlagen: ${error}`);
        // Als Serie mit Anzahl: die Entladesperre versucht es alle 15 bis 30 s und würde sonst das Batterie-Protokoll füllen
        const what = cmds.some((x) => x.locked) ? 'locked' : mine.mode;
        this._cmdFail(`battery:${what}`, { kind: 'bat', code: `fail.battery_${what}` }, err);
      }
      if (step.reason !== 'Wiederholung' && !error) {
        this._noteBatteryEvent({
          ts: nowMs, mode: mine.mode, live, reason: mine.reason, why: step.reason, cards: cmds.map((c) => c.id), error: null,
          ...(cmds.some((x) => x.locked) ? { locked: true } : {}),
        });
      }
    }
    // Ohne Messwerte (Sperre aus dem Wallbox-Lauf) bleibt die letzte Wirkungsprüfung stehen
    const follow = bat ? this._checkBatteryFollow(b, bat, live, nowMs) : ((this.batteryControl && this.batteryControl.follow) || null);
    this.batteryControl = {
      live, mode: mine.mode, lastMode: this.batteryCtl.lastMode, lastSentAt: this.batteryCtl.lastSentAt, step: step.reason, executed, error, follow,
    };
  }

  /**
   * Lädt das Auto (über 500 W) oder tat es das in den letzten 2 Minuten? Ist die Wallbox nicht lesbar, ist nicht bekannt, ob das Laden
   * zu Ende ist: dann gilt «lädt» weiter (höchstens 30 Minuten), und die 2 Minuten beginnen erst mit der nächsten Messung.
   */
  _carActive(nowMs) {
    const cc = this.chargerCurrent;
    const p = cc ? cc.chargerPowerW : null;
    if (Number.isFinite(p) && p > 500) {
      this._carSeenAt = nowMs; this._carBlind = false;
      return true;
    }
    if (!Number.isFinite(this._carSeenAt)) return false;
    if (cc && !Number.isFinite(p)) {
      this._carBlind = true;
      return nowMs - this._carSeenAt < CAR_BLIND_MS;
    }
    if (this._carBlind) {
      this._carBlind = false;
      if (nowMs - this._carSeenAt < CAR_BLIND_MS) this._carSeenAt = nowMs;
    }
    return nowMs - this._carSeenAt < CAR_RELEASE_MS;
  }

  /**
   * Entladesperre sofort setzen oder aufheben, ohne auf den Batterie-Lauf (alle 5 min) zu warten.
   * Nur wenn die Batterie zuletzt «Normal» bekommen hat; Laden und Halten entladen ohnehin nicht.
   */
  async _carLock(nowMs) {
    const cfg = this.getConfig();
    const ctl = cfg.battery.control || {};
    const st = this.batteryCtl;
    if (!cfg.battery.deviceId || !ctl.enabled || !this.actuators || st.lastMode !== 'normal') return;
    // Ein Wechsel Testmodus/live gehört dem nächsten Batterie-Lauf (er beobachtet zuerst)
    if (st.liveSeen !== (ctl.live === true && cfg.silent !== true)) return;
    const active = this._carActive(nowMs);
    if (active === (st.pendingRestore === true)) return;
    await this._controlBattery(cfg, { mode: 'normal', reason: active ? 'Auto lädt' : 'Auto lädt nicht mehr' }, nowMs, null);
  }

  /**
   * Wirkungsprüfung: folgt die Batterie dem zuletzt gesendeten Befehl? Bei einem Wechsel auf «folgt nicht» (und zurück)
   * kommt je ein Eintrag ins Batterie-Protokoll. Nur Messwerte, keine Hersteller-Register (planner/batteryFollow.js).
   */
  _checkBatteryFollow(b, bat, live, nowMs) {
    const last = this.batteryCtl.lastMode;
    const target = Number.isFinite(this._lastTarget) ? this._lastTarget : b.targetSoc;
    const res = stepBatteryFollow({
      st: this.batteryFollowSt,
      mode: last,
      locked: this.batteryCtl.pendingRestore === true,
      live,
      nowMs,
      soc: Number.isFinite(bat.soc) ? bat.soc : null,
      powerW: Number.isFinite(bat.powerW) ? bat.powerW : null,
      direction: bat.direction || null,
      target,
    });
    const prev = this._followState;
    if (res.state === 'deviates' && prev !== 'deviates') {
      this._noteBatteryEvent({
        ts: nowMs, mode: last, live, reason: res.reason, why: 'Wirkungsprüfung', cards: [], error: null, follow: 'deviates',
      });
    } else if (res.state === 'ok' && prev === 'deviates') {
      this._noteBatteryEvent({
        ts: nowMs, mode: last, live, reason: res.reason, why: 'Wirkungsprüfung', cards: [], error: null, follow: 'ok',
      });
    }
    if (res.state === 'deviates' || res.state === 'ok') this._followState = res.state;
    else if (res.state === 'off') this._followState = null;
    // waiting/unknown: letzter Stand bleibt, bis die Prüfung wieder ein klares Ergebnis hat
    return { state: res.state, kind: res.kind, reason: res.reason };
  }

  /**
   * Notstrom-Reserve an das Batteriesystem melden (freiwillig, Befehle reserve.on / reserve.off): nur bei einer Änderung, nie als Wiederholung,
   * denn der Wert wird im Gerät meist dauerhaft gespeichert. Die App hält die Reserve unabhängig davon selbst ein. War die Reserve nie ein,
   * geht nichts raus: ein fest eingestellter Wert am Gerät bleibt unberührt. Scheitert der Befehl, folgt der nächste Versuch im nächsten Lauf.
   */
  async _syncReserve(cfg, { release = false } = {}) {
    const ctl = cfg.battery.control || {};
    if (!this.actuators || typeof this.actuators.command !== 'function' || !ctl.enabled || ctl.live !== true || cfg.silent === true) return false;
    if (!release && !this.isActive()) return false;
    const br = cfg.battery.backupReserve || {};
    const want = br.active === true && !release ? br.soc : null;
    if (want === (this._reserveSent === undefined ? null : this._reserveSent)) return false;
    const id = want === null ? 'reserve.off' : 'reserve.on';
    try {
      await this.actuators.command(id, want === null ? {} : { target_soc: want }, { live: true });
    } catch (err) {
      this.log(`[EMS] Notstrom-Reserve melden fehlgeschlagen (${id}): ${err && err.message}`);
      this._cmdFail('reserve', { kind: 'bat', code: want === null ? 'fail.reserve_off' : 'fail.reserve_on' }, err);
      if (release) throw err;
      return false;
    }
    this.noteReserveSent(want);
    this._cmdOk('reserve');
    if (this.switchLog) this.switchLog.add(want === null ? { kind: 'bat', code: 'sent.reserve_off' } : { kind: 'bat', code: 'sent.reserve_on', soc: want });
    this.log(`[EMS] Notstrom-Reserve gemeldet: ${want === null ? 'aus' : `${want} %`}`);
    return true;
  }

  /** Zuletzt gemeldete Reserve in Prozent (null = aus). Auch der Testknopf meldet hier, damit der nächste Lauf den richtigen Wert nachsendet. */
  noteReserveSent(soc) {
    this._reserveSent = soc;
    this._save('reserveSent', soc);
  }

  /** Batterie freigeben: «Normal» und, falls gemeldet, «Notstrom-Reserve aus». */
  async releaseBattery(cfg, nowMs = Date.now()) {
    const executed = await this._releaseBatteryMode(cfg, nowMs);
    const reserve = await this._syncReserve(cfg, { release: true });
    return executed || (reserve ? [] : null);
  }

  /** Batterie freigeben (EMS wird ausgeschaltet): Normal senden, wenn zuletzt Laden oder Halten gesendet wurde. */
  async _releaseBatteryMode(cfg, nowMs) {
    const b = cfg.battery;
    const ctl = b.control || {};
    if (!ctl.enabled || !this.actuators) return null;
    const held = this._batterySent || this.batteryCtl.lastMode; // ein Testmodus-Lauf dazwischen überschreibt nichts
    // «Normal» mit gesperrter Entladung (das Auto lud): die 0 W bleiben sonst stehen, auch das muss freigegeben werden
    const lockedNormal = held === 'normal_locked' || (held === 'normal' && this.batteryCtl.pendingRestore === true);
    if (held !== 'charge' && held !== 'hold' && !lockedNormal) return null;
    const live = ctl.live === true && cfg.silent !== true;
    const cmds = buildCommands('normal', { normal_discharge: ctl.normalDischargeW }, { carCharging: false });
    const executed = await this.actuators.battery(b.deviceId, cmds, { live });
    markSent(this.batteryCtl, 'normal', nowMs, cmds);
    if (live) this._noteBatterySent('normal');
    this._noteBatteryEvent({
      ts: nowMs, mode: 'normal', live, reason: 'Energiemanagement ausgeschaltet - Batterie freigegeben', why: 'Freigabe', cards: cmds.map((c) => c.id), error: null,
    });
    return executed;
  }

  /**
   * Beim Wechsel auf Silent, «Befehle senden» aus oder EMS aus: was die App zuletzt selbst gesetzt hat, wieder freigeben (sonst bliebe z. B. die
   * Entladegrenze der Batterie auf 0 W oder der Warmwasser-Soll auf 52 °C stehen). Befehle gehen mit dem Zustand VOR dem Wechsel raus (live).
   * @param {object} oldCfg Konfiguration vor dem Wechsel (normalisiert)
   * @param {string[]} areas 'battery' | 'dhw' | 'sgready' | 'charger' | 'consumer:<id>'
   * @param {{failed?:string[], retry?:boolean}} o failed: hier kommen die Bereiche dazu, deren Befehl gescheitert ist;
   *   retry: neuer Versuch nach einem Fehlschlag (ein Testmodus-Lauf dazwischen kann die Merker überschrieben haben: trotzdem senden)
   * @returns {Promise<string[]>} die Bereiche, bei denen etwas freigegeben wurde
   */
  releaseAreas(oldCfg, areas, nowMs = Date.now(), { failed = [], retry = false } = {}) {
    // Erst nach einem laufenden Durchgang, sonst schaltet dieser gleich wieder ein
    return this._serial('charger', () => this._releaseAreas(oldCfg, areas, nowMs, failed, retry));
  }

  async _releaseAreas(oldCfg, areas, nowMs, failed = [], retry = false) {
    const done = [];
    if (!this.actuators) return done;
    for (const a of areas) {
      const fails = this.switchLog ? this.switchLog.fails : 0;
      try {
        // Die Batterie erst nach einem laufenden Batterie-Lauf freigeben, sonst sendet dieser danach noch «Halten»
        if (a === 'battery' && (await this._serial('battery', () => this.releaseBattery(oldCfg, nowMs)))) done.push('battery');
        else if (a === 'dhw' && (await this._releaseDhw(oldCfg, nowMs, retry))) done.push('dhw');
        else if (a === 'sgready' && (await this._releaseSgReady(oldCfg, retry))) done.push('sgready');
        else if (a === 'charger' && (await this._releaseCharger(oldCfg, nowMs))) done.push('charger');
        else if (a.startsWith('consumer:') && (await this._releaseConsumer(oldCfg, a.slice(9), nowMs, retry))) done.push(a);
        this._cmdOk(`release:${a}`);
      } catch (err) {
        failed.push(a);
        this.log(`[EMS] Freigabe ${a} fehlgeschlagen: ${err && err.message}`);
        const con = a.startsWith('consumer:') ? (oldCfg.consumers || []).find((x) => x.id === a.slice(9)) : null;
        const kind = { battery: 'bat', dhw: 'hw', sgready: 'hw', charger: 'car' }[a] || 'cons';
        // Der Befehl selbst steht meist schon als Fehler drin (Wallbox, Warmwasser, SG-Ready, Reserve): nicht doppelt
        if (this.switchLog && this.switchLog.fails === fails) this._cmdFail(`release:${a}`, { kind, code: 'fail.release', ...(kind === 'cons' ? { id: a.slice(9), name: (con && con.name) || a.slice(9) } : { area: a }) }, err);
      }
    }
    return done;
  }

  /**
   * Wallbox: lädt die App gerade selbst (sie hat Laden gestartet oder den Strom gesetzt), wird nicht mehr gesteuert und das Laden gestoppt,
   * wie bei den Verbrauchern. Sonst lädt die Wallbox mit dem zuletzt gesendeten Strom weiter, ohne dass jemand regelt.
   * Ein von Hand gestartetes Laden (die App hat nichts gesendet) bleibt unberührt.
   */
  async _releaseCharger(cfg, nowMs) {
    const c = cfg.charger;
    const sent = this._chargerSent === undefined ? this._load('chargerSent', null) : this._chargerSent;
    if (c && c.id && this.plugLockSt.locked === c.id && !sent) {
      // Ohne Auto gesperrt und nicht mehr gesteuert: wieder freigeben, sonst lädt das nächste Auto gar nicht
      const done = await this._execCharger(c.id, [{ type: 'start' }], nowMs);
      if (!done.every((x) => x.ok)) throw new Error('Start-Befehl nicht ausgeführt'); // der Merker bleibt für einen weiteren Versuch
      this.plugLockSt.locked = null;
      this._save('plugLock', null);
      return true;
    }
    if (!c || !c.id || !sent || (sent.id && sent.id !== c.id)) return false;
    await this._execCharger(c.id, [{ type: 'stop' }], nowMs);
    this.chargerSt.currentAmps = null; this.chargerSt.currentPhases = null;
    if (this._chargerSent !== null) throw new Error('Stopp-Befehl nicht ausgeführt'); // der Merker bleibt für einen weiteren Versuch
    return true;
  }

  /** Verbraucher, den die App selbst eingeschaltet hat, wieder ausschalten (nicht bei Programm-Geräten: ein Lauf wird nie abgebrochen). */
  async _releaseConsumer(cfg, id, nowMs, retry = false) {
    const c = (cfg.consumers || []).find((x) => x.id === id);
    const st = this.consumerStates.get(id);
    // Ein eben gescheitertes «ein» kann trotzdem angekommen sein: dann auch ausschalten
    const maybeOn = !!st && Number.isFinite(st.onTriedAt) && nowMs - st.onTriedAt < LATE_ON_MS;
    if (!c || c.mode === 'program' || !st || (st.byApp !== true && !maybeOn && !retry)) return false;
    await this.actuators.consumer(c.id, false, { live: true, command: c.controlKind === 'flow' ? `consumer.${c.id}.off` : null, name: c.name });
    st.byApp = false; st.onTriedAt = null; st.isOn = false; st.startedAt = null; st.stoppedAt = nowMs; st.okSince = null; st.badSince = null; st.accuOnSince = null;
    this._saveConsumerStates();
    this._noteConsumerEvent({
      ts: nowMs, id: c.id, name: c.name, cmd: 'off', live: true, reason: 'Wird nicht mehr gesteuert: ausgeschaltet',
    });
    return true;
  }

  /** Warmwasser: läuft das Programm oder ist die Verzögerung aktiv, den normalen Soll bzw. «zurück auf Normal» ausgeben. */
  async _releaseDhw(cfg, nowMs, retry = false) {
    const d = cfg.dhw;
    if (!d || (this._dhwOn !== true && this._dhwCatchUp !== true && !this.dhwDelay.active && !retry)) return false;
    // Ausgabe fehlgeschlagen: Zustand bleibt für einen weiteren Versuch
    if (!(await this._dhwApply(d, false, true, [], null))) throw new Error('Ausgabe nicht ausgeführt');
    this.dhwState.state = 'off'; this.dhwState.manual = false; this.dhwState.cooldownUntil = null;
    this._save('dhwState', this.dhwState);
    this.dhwDelay = { ...this.dhwDelay, active: false, releaseAt: null };
    this._save('dhwDelay', this.dhwDelay);
    this._dhwBaseHoldUntil = nowMs + DHW_BASE_HOLD_MS;
    this._trackHw('dhw', 'off', 'Warmwasser-Programm freigegeben (Modul aus oder geändert)', true, null, null, nowMs);
    return true;
  }

  /** SG-Ready: stand die Wärmepumpe auf Empfehlung oder Zwang, zurück auf Normalbetrieb (Relais oder Befehl). */
  async _releaseSgReady(cfg, retry = false) {
    const sg = cfg.sgready;
    if (!sg || (this.sgReadyState.state === 'off' && !this._sgStillOn() && !retry)) return false;
    if (retry) {
      this._sgReadyFlowState = null; this._sgReadyRelay = { recommend: null, force: null };
    }
    if (!(await this._sgOutput(sg, 'off', true, []))) throw new Error('Ausgabe nicht ausgeführt');
    this._hwPending.sg = null;
    this._setSgOut('off');
    this.sgReadyState.state = 'off'; this.sgReadyState.manual = false; this.sgReadyState.okSince = null; this.sgReadyState.badSince = null;
    this._save('sgReadyState', this.sgReadyState);
    this._trackHw('sg', 'off', 'SG-Ready freigegeben (Modul aus oder geändert)', true, null, null, Date.now());
    return true;
  }

  /**
   * Zuletzt wirklich (nicht im Testmodus) ausgegebener Zustand von SG-Ready: einziger Merker dafür, ob die Wärmepumpe noch auf Empfehlung oder
   * Zwang steht. «boost»/«forced» steht schon vor dem Senden drin, «off» erst nach dem gelungenen Befehl. Übersteht einen Neustart.
   */
  _setSgOut(state) {
    this._sgOut = state;
    this._save('sgOut', state);
  }

  _sgStillOn() {
    return this._sgOut === 'boost' || this._sgOut === 'forced';
  }

  _noteBatterySent(mode, locked = false) {
    this._batterySent = mode === 'normal' && locked === true ? 'normal_locked' : mode; // gesperrtes «Normal» merkt sich auch ein Neustart
    this._save('batterySent', this._batterySent);
  }

  /** Fehlgeschlagener Befehl ins Protokoll; derselbe Fehler nochmals zählt nur hoch (SwitchLog). */
  _cmdFail(key, e, err) {
    if (this.switchLog) this.switchLog.fail(key, e, err);
  }

  _cmdOk(prefix) {
    if (this.switchLog) this.switchLog.ok(prefix);
  }

  _noteBatteryEvent(e) {
    this.batteryEvents.push(e);
    if (this.batteryEvents.length > MAX_BATTERY_EVENTS) this.batteryEvents.splice(0, this.batteryEvents.length - MAX_BATTERY_EVENTS);
    this._save('batteryEvents', this.batteryEvents);
    this.log(`[EMS] Batterie: ${e.mode}${e.live ? '' : ' (simuliert)'} - ${e.reason} [${e.cards.join(', ')}]${e.error ? ` FEHLER ${e.error}` : ''}`);
  }

  /** PV-Quelle einstellen: Faktor aus der Konfiguration. */
  _configurePv(cfg) {
    if (typeof this.pv.configure === 'function') this.pv.configure({ factor: cfg.pv ? cfg.pv.factor : 1 });
  }

  // ------------------------------------------------------------ Messwerte (gemeinsam für Wallbox und Verbraucher)

  async _readSnapshot(cfg, nowMs) {
    if (this._snapshot && nowMs - this._snapshot.at < SNAPSHOT_MAX_AGE_MS) return this._snapshot.data;
    const data = this._settleAway(await this.inputs.chargerInputs(cfg), nowMs);
    this._snapshot = { at: nowMs, data };
    return data;
  }

  /**
   * Geräte, die Homey als «nicht verfügbar» meldet (Inputs liefert ihre Werte als null):
   *   PV        nachts schaltet mancher Wechselrichter ab: dann 0 W. Am Tag bleibt der Wert unbekannt (pvMissing = Lücke in den Auswertungen).
   *   Batterie  der letzte Ladestand gilt höchstens 30 Minuten weiter (batteryHeld), die Leistung ist unbekannt.
   */
  _settleAway(i, nowMs) {
    if (!i) return i;
    if (i.pvAway === true) {
      const kw = typeof this.pv.nowKw === 'function' ? this.pv.nowKw(nowMs) : null;
      const asleep = Number.isFinite(kw) ? kw < PV_ASLEEP_KW : (Number.isFinite(i.pvLastW) && Math.abs(i.pvLastW) < PV_ASLEEP_W);
      i.pvW = asleep ? 0 : null;
      i.pvMissing = !asleep;
    }
    if (i.batteryAway === true) {
      const s = this._batterySeen;
      if (s && nowMs - s.at < SOC_BLIND_MS) {
        i.batterySoc = s.soc; i.batteryHeld = true;
      }
    } else if (Number.isFinite(i.batterySoc)) this._batterySeen = { soc: i.batterySoc, at: nowMs };
    return i;
  }

  /** Rest-Prognose des Tages ohne Nowcast: die Messung (Faktor, Plan-Genauigkeit) darf ihr eigenes Ergebnis nicht lesen. */
  _pvRemainingBase(nowMs) {
    return typeof this.pv.remainingTodayBaseKwh === 'function' ? this.pv.remainingTodayBaseKwh(nowMs, this.tz) : this.pv.remainingTodayKwh(nowMs, this.tz);
  }

  /**
   * Prognose tagsüber nachführen (Nowcast): ist der Stand von 10:30 festgehalten (PlanAccuracy), rechnet der Rest des Tages mit dem Verhältnis
   * gemessen / prognostiziert vom Vormittag (0.3 bis 2). Schalter `pv.nowcast` (Standard an). Einmal pro Tag steht ein Eintrag im Protokoll.
   */
  _updateNowcast(cfg, nowMs) {
    if (typeof this.pv.setNowcast !== 'function') return;
    const on = !cfg.pv || cfg.pv.nowcast !== false;
    const n = on && this.planAccuracy ? this.planAccuracy.nowcastToday(nowMs) : null;
    if (!n) {
      this.pv.setNowcast(null);
      this.nowcastInfo = null;
      return;
    }
    const key = localDateKey(new Date(nowMs), this.tz);
    if (!this._nowcastSince || this._nowcastSince.day !== key) this._nowcastSince = { day: key, since: nowMs };
    const toMs = addLocalDays(startOfLocalDay(new Date(nowMs), this.tz), 1, this.tz).getTime();
    this.pv.setNowcast({ ratio: n.ratio, fromMs: this._nowcastSince.since, toMs });
    const restBase = this.pv.remainingTodayBaseKwh(nowMs, this.tz);
    const restNow = this.pv.remainingTodayKwh(nowMs, this.tz);
    this.nowcastInfo = {
      day: key,
      ratio: n.ratio,
      morningFc: n.morningFc,
      morningAct: n.morningAct,
      restBase: Number.isFinite(restBase) ? Math.round(restBase * 10) / 10 : null,
      restNow: Number.isFinite(restNow) ? Math.round(restNow * 10) / 10 : null,
    };
    // Nur ein Eintrag, wenn es etwas ändert: spürbar anderes Verhältnis (mindestens 10 %) und noch etwas Sonne übrig (ab 0.2 kWh)
    const matters = Math.abs(n.ratio - 1) >= 0.1 && this.nowcastInfo.restBase !== null && this.nowcastInfo.restBase >= 0.2;
    const last = this.sunEvents[this.sunEvents.length - 1];
    if (matters && (!last || last.day !== key)) {
      this.sunEvents.push({
        ts: nowMs, day: key, src: 'nowcast', ...this.nowcastInfo,
      });
      if (this.sunEvents.length > 60) this.sunEvents.splice(0, this.sunEvents.length - 60);
      this._save('sunEvents', this.sunEvents);
      this.log(`[EMS] Prognose tagsüber nachgeführt: Sonne heute ${Math.round(n.ratio * 100)} % der Prognose, Rest des Tages ${this.nowcastInfo.restBase} -> ${this.nowcastInfo.restNow} kWh`);
    }
  }

  /**
   * Prognose-Genauigkeit mitschreiben (Tagesbilanz, siehe PvAccuracy). Ist «Korrekturfaktor automatisch» an, trägt die App den
   * empfohlenen Faktor einmal pro Tag (und beim Einschalten) selbst ein, sobald genug vollständige Tage da sind.
   */
  _recordPv(cfg, i, nowMs) {
    if (!this.pvAccuracy) return;
    try {
      this.pvAccuracy.record({
        nowMs, pvW: i.pvW, remainingKwh: this._pvRemainingBase(nowMs), factor: this.pv.factor, missing: i.pvMissing === true,
      });
      if (!(cfg.pv && cfg.pv.factorAuto) || typeof this.onAutoFactor !== 'function') return;
      const key = localDateKey(new Date(nowMs), this.tz);
      if (this._autoFactorDay === key) return;
      const rec = this.pvAccuracy.view(nowMs).recommend;
      // Erst als erledigt markieren, wenn es eine Empfehlung gibt: solange zu wenig Tage da sind (oder gerade Daten übernommen werden), wird jeden Lauf neu geprüft
      if (rec.factor === null) return;
      this._autoFactorDay = key;
      if (Math.abs(rec.factor - cfg.pv.factor) >= 0.03) this.onAutoFactor(rec.factor, rec);
    } catch (err) {
      this.log(`[EMS] PV-Genauigkeit: ${err && err.message}`);
    }
  }

  /**
   * Wirksame Hausbatterie-Rampe: die eingestellte, um den Prognose-Bonus nach unten verschoben, wenn die Sonne heute die Batterie
   * und das Haus sicher versorgt. Hausverbrauch bis zum Ende der Sonne aus dem gelernten Profil (ohne Profil kein Bonus).
   */
  _computeShare(cfg, i, nowMs) {
    const eff = this._effShare(cfg, i, nowMs);
    const f = surplusShare(eff, i.batterySoc);
    // Für die Anzeige: Anteil jetzt, Batteriestand, wirksame Rampe und Verschiebung durch den Prognose-Bonus
    this.shareInfo = {
      pct: f === null ? null : Math.round(f * 100),
      soc: Number.isFinite(i.batterySoc) ? Math.round(i.batterySoc) : null,
      lo: eff.socLow, hi: eff.socHigh, pctLow: eff.pctLow, pctHigh: eff.pctHigh,
      shift: this.shareShift || 0, surplusKwh: this.shareSurplusKwh === undefined ? null : this.shareSurplusKwh,
    };
    return eff;
  }

  _effShare(cfg, i, nowMs) {
    this.shareShift = 0;
    this.shareSurplusKwh = null;
    const bonus = cfg.share && cfg.share.forecastBonus;
    if (!(bonus > 0) || !cfg.battery.deviceId) return cfg.share;
    const capacityKwh = i.batteryCapacityKwh && i.batteryCapacityKwh > 0 ? i.batteryCapacityKwh : cfg.battery.capacityKwh;
    const remainingKwh = this.pv.remainingTodayKwh(nowMs, this.tz);
    let houseKwh = null;
    if (remainingKwh !== null && remainingKwh > 0 && this.loadProfile && typeof this.loadProfile.averageKw === 'function') {
      // Stunden bis die Sonne weg ist: kleinste Stundenzahl, in der fast die ganze Rest-Prognose liegt
      let endH = 1;
      while (endH < 12 && (this.pv.forecastKwh(nowMs, endH) || 0) < remainingKwh * 0.98) endH += 1;
      const lp = localParts(new Date(nowMs), this.tz);
      const from = lp.hour;
      const to = Math.min(24, from + endH + 1);
      const avg = this.loadProfile.averageKw(from, to);
      if (avg !== null && avg !== undefined) houseKwh = avg * endH;
    }
    const r = applyShareBonus({
      share: cfg.share, bonus, soc: i.batterySoc, capacityKwh, remainingKwh, houseKwh,
    });
    this.shareShift = r.shift;
    this.shareSurplusKwh = r.surplusKwh;
    return r.share;
  }

  _gate(cfg, i, nowMs) {
    const capacityKwh = i.batteryCapacityKwh && i.batteryCapacityKwh > 0 ? i.batteryCapacityKwh : cfg.battery.capacityKwh;
    const remaining = this.pv.remainingTodayKwh(nowMs, this.tz);
    const gate = forecastGate({
      mode: cfg.forecastGate.mode,
      kwh: cfg.forecastGate.kwh,
      soc: i.batterySoc,
      capacityKwh,
      remainingKwh: remaining,
      stale: remaining === null,
      hasBattery: !!cfg.battery.deviceId,
      wasBlocked: this.gateBlocked,
    });
    this.gateBlocked = gate.blocked;
    return gate;
  }

  // ------------------------------------------------------------ Wallbox + Verbraucher

  /**
   * Schneller Lauf: Wallbox und Verbraucher. Gibt die Wartezeit bis zum nächsten Lauf zurück:
   * 15 s mit Auto an der Wallbox, 30 s mit aktiven Verbrauchern, sonst 5 Minuten.
   */
  tickCharger(nowMs) {
    return this._serial('charger', async () => {
      const at = nowMs === undefined ? Date.now() : nowMs;
      const next = await this._tickCharger(at);
      this._carActive(at);
      // nicht abwarten: der Batterie-Befehl darf den schnellen Lauf (Hausanschluss) nicht aufhalten
      this.carLockRun = this._serial('battery', () => this._carLock(at)).catch((err) => this.log(`[EMS] Entladesperre: ${err && err.message}`));
      return next;
    });
  }

  async _tickCharger(nowMs) {
    const cfg = this.getConfig();
    await this._ensurePrices(nowMs);
    await this._refreshPv(cfg, nowMs);
    this._updateNowcast(cfg, nowMs);
    const i = await this._readSnapshot(cfg, nowMs);
    this._shareNow = this._computeShare(cfg, i, nowMs);
    this._recordPv(cfg, i, nowMs);
    if (i && i.houseW !== null && i.houseW !== undefined) this.loadProfile.record(nowMs, i.houseW);
    try {
      this.planAccuracy.record({
        nowMs, houseW: i ? i.houseW : null, pvW: i ? i.pvW : null, remainingKwh: this._pvRemainingBase(nowMs), loadProfile: this.loadProfile, pvMissing: !!i && i.pvMissing === true,
      });
    } catch (err) {
      this.log(`[EMS] Plan-Genauigkeit: ${err && err.message}`);
    }
    const gate = this._gate(cfg, i, nowMs);
    const jobStates = this._stepJobs(nowMs);
    this.carSocEst = this._carSocNow(cfg, i, nowMs);
    this.carCurrent = this._carTarget(cfg, i, nowMs);

    // Zuerst der Hausanschluss: bei Überlast startet in diesem Lauf nichts Neues
    await this._runFuse(cfg, i, nowMs);
    await this._runSgReady(cfg, i, nowMs);
    await this._runDhw(cfg, i, nowMs);
    let chargerBusy = false;
    const startedAt = Date.now();
    try {
      if (cfg.charger.enabled) chargerBusy = await this._runCharger(cfg, i, gate, nowMs, jobStates.get('charger') || null, this.carCurrent);
    } finally {
      if (this._fuseChargerNote) {
        const ran = this.chargerCurrent && this.chargerCurrent.at === nowMs ? this.chargerCurrent.executed || [] : [{ cmd: 'stop', ok: false }];
        const stop = ran.find((x) => x.cmd === 'stop' && x.ok === false);
        // Zeitpunkt des Ergebnisses: während des Sendens kann die Anzeige schon ein Ereignis dieses Laufs gesehen haben
        this._fuseChargerNote(stop ? stop.error || 'Stopp-Befehl nicht ausgeführt' : null, nowMs + Math.max(1, Date.now() - startedAt));
        this._fuseChargerNote = null;
      }
    }
    if (!cfg.charger.enabled) this.chargerCurrent = null; // sonst gälte die letzte Ladeleistung für immer (Entladesperre)
    this.readings = {
      gridW: i.gridW, pvW: i.pvW, houseW: i.houseW, batteryW: i.batteryW, releasedW: this._releasedW(cfg, i),
    };
    this._noteShareHold(cfg, gate, i, nowMs);
    this._recordCharge(cfg, i, nowMs);
    this._recordCarSoc(cfg, i, nowMs);
    const consumersActive = await this._runConsumers(cfg, i, gate, nowMs, jobStates);
    if (this.planLog) {
      this.planLog.record({
        nowMs,
        pvW: i.pvW === null || i.pvW === undefined ? null : Number(i.pvW),
        charger: cfg.charger.enabled && this.chargerCurrent ? { mode: this.chargerCurrent.mine.mode, powerW: this.chargerCurrent.chargerPowerW } : null,
        consumers: this.consumerCurrent.filter((c) => c.reason !== 'Gerät nicht erreichbar').map((c) => ({ id: c.id, isOn: c.isOn })),
      });
      try {
        if (cfg.pv && cfg.pv.history) this.pvHistory.update({ nowMs, entries: this.planLog.since(nowMs - 4 * 3600 * 1000), forecastAt: (t) => this.pv.rawKwAt(t, nowMs) });
      } catch (err) {
        this.log(`[EMS] PV-Verlauf: ${err && err.message}`);
      }
    }

    const fixedS = Number(cfg.refreshS) || 0;
    if (fixedS > 0) return fixedS * 1000; // fester Rhythmus aus den Einstellungen
    if (this.fuseCurrent && this.fuseCurrent.over) return 5 * 1000; // Überlast: eng nachschauen
    if (chargerBusy) return 15 * 1000;
    if (this.chargeLog.active) return 30 * 1000; // angestecktes Auto auch ohne EMS-Steuerung mitschreiben
    // Hausanschluss-Schutz: höchstens alle 30 s (sofort, wenn die Echtzeit-Beobachtung eine Überlast meldet)
    const bc = (cfg.battery && cfg.battery.control) || {};
    const watchCar = !!cfg.charger.id && cfg.silent !== true && ((cfg.charger.enabled !== false && cfg.charger.live === true)
      || (!!cfg.battery.deviceId && bc.enabled === true && bc.live === true));
    return consumersActive || watchCar || (cfg.fuse && cfg.fuse.enabled) ? 30 * 1000 : IDLE_MS;
  }

  /**
   * Für die Anzeige des Anteils: `held` = der Anteil steht dem Auto zu, die Prognose-Sperre hält es aber zurück (`pauseMin`: noch so lange, weil
   * das Laden eben erst endete), `rest` = es lädt nur mit dem, was sonst ins Netz ginge.
   */
  _noteShareHold(cfg, gate, i, nowMs) {
    const st = this.chargerSt;
    const cur = this.chargerCurrent;
    const info = this.shareInfo;
    info.rest = !!cur && cur.rest === true;
    info.held = false;
    info.pauseMin = null;
    if (cfg.charger.enabled === false || !cur || st.fromForced === true || info.rest || !(info.pct > 0)) return;
    const state = gateState(st, gate.blocked, this._shareNow, i.batterySoc, nowMs);
    info.held = state !== null;
    if (state === 'pause') info.pauseMin = Math.max(1, Math.ceil((CC.GATE_PAUSE_MS - (nowMs - st.gateStopAt)) / 60000));
  }

  /** Meldungen des Hausanschluss-Schutzes für einen Verbraucher: Ein nur simulierter Schutz greift bei echt gesteuerten Geräten nicht ein. */
  _fuseActs(live) {
    return this.fuseLive === true || !live;
  }

  /** Überlast am Hausanschluss: jetzt nichts Neues starten. */
  _fuseOver(live) {
    return !!this.fuseCurrent && this.fuseCurrent.over === true && this._fuseActs(live);
  }

  /** Dieses Gerät hat der Hausanschluss-Schutz ausgeschaltet (bis zur Freigabe). */
  _fuseShed(id, live) {
    return !!id && !!this.fuseBlocked && this.fuseBlocked.has(id) && this._fuseActs(live);
  }

  /** Messprotokoll: gemeldeter und gerechneter Ladestand des Autos, Energie der Wallbox. Kein Entscheid hängt daran. */
  _recordCarSoc(cfg, i, nowMs) {
    if (!cfg.charger || !cfg.charger.id || !cfg.car || !cfg.car.deviceId || !i) return;
    try {
      this.carSocLog.record({
        nowMs,
        read: i.chargerRead === true,
        connected: i.chargerConnected,
        powerW: i.chargerPowerW,
        soc: i.carSoc,
        carAt: i.carSocAt ?? null,
        est: this.carSocEst,
        meterKwh: i.chargerMeterKwh,
        mode: this.chargerCurrent ? this.chargerCurrent.mine.mode : null,
        state: this.carCurrent ? this.carCurrent.state : null,
      });
    } catch (err) {
      this.log(`[EMS] Messprotokoll Auto: ${err && err.message}`);
    }
  }

  /** Abfahrt, für die der Plan noch aus dem Netz laden will, sonst null. Nur wenn die App die Wallbox wirklich steuert: sonst ist der Plan bloss gerechnet. */
  _chargeGoalAt(cfg) {
    const car = this.carCurrent;
    if (cfg.charger.enabled === false || cfg.charger.live !== true || cfg.silent === true || !car || !car.departure) return null;
    return car.state === 'planned' || car.state === 'short' ? car.departure.at : null;
  }

  /** Ladeprotokoll fortschreiben (auch wenn das EMS die Wallbox nicht steuert). */
  _recordCharge(cfg, i, nowMs) {
    if (!cfg.charger || !cfg.charger.id || !i) return;
    try {
      const nowQ = Math.floor(nowMs / 900000) * 900000;
      const slot = (this.prices.getSlots(nowMs) || []).find((s) => s.start === nowQ);
      this.chargeLog.record({
        nowMs,
        read: i.chargerRead === true,
        connected: i.chargerConnected,
        powerW: i.chargerPowerW,
        gridW: i.gridW,
        batteryW: i.batteryW,
        pvW: i.pvW,
        priceRp: slot && Number.isFinite(slot.price) ? slot.price : null,
        feedInRp: typeof this.feedInAt === 'function' ? this.feedInAt(nowMs) : null,
        boost: cfg.charger.chargeNow === true,
        targetReached: !!(this.carCurrent && this.carCurrent.state === 'reached'),
        socPct: this.carSocEst ?? i.carSoc,
        goalAt: this._chargeGoalAt(cfg),
        planned: this._chargeGoalAt(cfg) !== null && this.carCurrent.wantOn === true,
      });
    } catch (err) {
      this.log(`[EMS] Ladeprotokoll: ${err && err.message}`);
    }
  }

  /**
   * Wechsel von SG-Ready (src 'sg': off, boost, forced) bzw. Warmwasser-Programm (src 'dhw': off, dhw) ins Protokoll schreiben.
   * Der erste beobachtete Zustand nach dem Start ist nur die Ausgangslage und kein Wechsel. Beim Ende steht die Laufzeit dabei.
   */
  _trackHw(src, state, reason, live, temp, target, nowMs) {
    const prev = this._hwLogged[src];
    this._hwLogged[src] = state;
    if (prev === undefined || prev === state) return;
    const st = src === 'sg' ? this.sgReadyState : this.dhwState;
    let minutes = null;
    if (state === 'off' && st && Number.isFinite(st.boostStartedAt) && nowMs >= st.boostStartedAt && nowMs - st.boostStartedAt < 24 * 3600000) {
      minutes = Math.round((nowMs - st.boostStartedAt) / 60000);
    }
    const e = {
      ts: nowMs, src, state, reason: reason || '', live: !!live, temp: Number.isFinite(temp) ? Math.round(temp * 10) / 10 : null, target: Number.isFinite(target) ? Math.round(target * 10) / 10 : null, minutes,
    };
    this.hwEvents.push(e);
    if (this.hwEvents.length > 60) this.hwEvents.splice(0, this.hwEvents.length - 60);
    this._save('hwEvents', this.hwEvents);
    this.log(`[EMS] ${src === 'sg' ? 'SG-Ready' : 'Warmwasser-Programm'}: ${state}${live ? '' : ' (simuliert)'} - ${e.reason}${minutes !== null ? ` (${minutes} min)` : ''}`);
  }

  /**
   * Ergebnis einer Ausgabe von SG-Ready bzw. Warmwasser-Programm: Protokoll, Auslöser und Anzeige folgen dem, was wirklich draussen ist,
   * nicht dem, was geplant war. Gelingt der Befehl erst später, steht der Grund des Wechsels dabei (nicht «hält»).
   * @returns {{state:string, reason:string, changeReason:string}}
   */
  _hwResult(src, planned, sent, reason, live, temp, target, nowMs) {
    const p = this._hwPending[src];
    if (sent) {
      const why = (p && p.state === planned && p.reason) || reason;
      this._hwPending[src] = null;
      this._trackHw(src, planned, why, live, temp, target, nowMs);
      return { state: planned, reason, changeReason: why };
    }
    if (!p || p.state !== planned) this._hwPending[src] = { state: planned, reason, since: nowMs };
    if (this._hwLogged[src] === undefined) this._hwLogged[src] = planned; // erster Lauf nach dem Start: nur die Ausgangslage
    return { state: this._hwLogged[src], reason: `${reason} - Befehl fehlgeschlagen, wird wiederholt`, changeReason: reason };
  }

  /**
   * «Warmwasser verzögern» ins Protokoll (src 'delay'): Start (Soll abgesenkt), Ende/Freigabe, Soll wieder normal, erneut ausgegeben, Fehler.
   * Gleiche Meldung nacheinander (z. B. ein Fehler, der bei jedem Lauf wiederkommt) steht nur einmal drin.
   * state = 'start' | 'end' | 'back' | 'retry' | 'error'
   */
  _noteDelay(state, reason, live, temp, nowMs) {
    const text = reason || '';
    for (let i = this.hwEvents.length - 1; i >= 0; i--) {
      const p = this.hwEvents[i];
      if (p.src !== 'delay') continue;
      if (p.state === state && p.reason === text) return;
      break;
    }
    this.hwEvents.push({
      ts: nowMs, src: 'delay', state, reason: text, live: !!live, temp: Number.isFinite(temp) ? Math.round(temp * 10) / 10 : null, target: null, minutes: null,
    });
    if (this.hwEvents.length > 60) this.hwEvents.splice(0, this.hwEvents.length - 60);
    this._save('hwEvents', this.hwEvents);
  }

  _noteFuseEvent(e) {
    this.fuseEvents.push(e);
    if (this.fuseEvents.length > 50) this.fuseEvents.splice(0, this.fuseEvents.length - 50);
    this._save('fuseEvents', this.fuseEvents);
  }

  /**
   * Hausanschluss-Schutz: Wallbox-Obergrenze für diesen Lauf festlegen und bei anhaltender Überlast den nächsten
   * Eintrag der Abschalt-Liste ausschalten. Die Obergrenze gilt nur für die Wallbox-Steuerung des EMS; Geräte und
   * die Wallbox ohne EMS-Steuerung schaltet der Schutz nur, wenn er live ist (und der Silent-Modus aus).
   */
  /**
   * SG-Ready-Steuerung (z. B. Boiler/Wärmepumpe): zwei Relais statt eines einzelnen Ein/Aus, siehe
   * lib/ems/planner/sgready.js. Läuft unabhängig von Verbrauchern/Wallbox (eigenes Gerät, eigene Zustände).
   */
  async _runSgReady(cfg, i, nowMs) {
    const sg = cfg.sgready;
    if (!sg || !sg.enabled) {
      // Ausgeschaltet während eines Laufs (Boost/Zwang): sauber zurück auf Normalbetrieb, sonst bliebe das Relais bzw. der Zustand hängen
      if (sg && (this.sgReadyState.state !== 'off' || this._sgStillOn())) {
        this.sgReadyState.state = 'off'; this.sgReadyState.manual = false; this.sgReadyState.cooldownUntil = null;
        this._save('sgReadyState', this.sgReadyState);
        await this._sgOffRetry(sg, sg.live === true && cfg.silent !== true && !!this.actuators, nowMs);
      } else this._setSgOff(null);
      this.sgReadyCurrent = null; return;
    }
    this._setSgOff(null);
    const live = sg.live === true && cfg.silent !== true && !!this.actuators;
    const [tempWW, modeRaw, feedbackRaw, sollRaw] = await Promise.all([
      sg.sensorId ? this.inputs.readNumber(sg.sensorId, sg.tempCapability) : Promise.resolve(null),
      sg.modeId && sg.modeCapability ? this.inputs.readValue(sg.modeId, sg.modeCapability) : Promise.resolve(null),
      sg.feedbackId && sg.feedbackCapability ? this.inputs.readValue(sg.feedbackId, sg.feedbackCapability) : Promise.resolve(null),
      sg.targetSource === 'device' && sg.targetId && sg.targetCapability ? this.inputs.readNumber(sg.targetId, sg.targetCapability) : Promise.resolve(null),
    ]);
    // Ziel aus der Wärmepumpe (WW-Soll minus Toleranz); nicht lesbar -> das fest eingestellte Ziel. Der gelesene Soll zählt erst
    // während des Laufs: vorher zeigt die Wärmepumpe ihren normalen Soll (z. B. 48 °C statt 60 °C bei SG-Ready), das Warmwasser
    // gälte fast immer als «warm genug» und SG-Ready startete nie. Vor dem Start gilt deshalb das fest eingestellte Ziel.
    const sgRunning = this.sgReadyState.state !== 'off';
    const targetOverride = sgRunning && Number.isFinite(sollRaw) ? sollRaw + sg.targetHyst - sg.targetTol : null;
    // Betriebsart gewählt, aber nicht (lesbar) auf dem freigegebenen Wert -> nicht steuern (sicher statt raten)
    const modeBlocked = !!(sg.modeId && sg.modeCapability) && String(modeRaw).trim().toLowerCase() !== sg.modeOkValue.trim().toLowerCase();
    const exportW = Number.isFinite(i.gridW) ? Math.max(0, -i.gridW) : null;
    const nowQ = Math.floor(nowMs / 900000) * 900000;
    const curSlot = (this.prices.getSlots(nowMs) || []).find((s) => s.start === nowQ);
    const priceNow = curSlot && Number.isFinite(curSlot.price) ? curSlot.price : null;

    const pvForecastKwh = this.pv.remainingTodayKwh(nowMs, this.tz);
    // Hat der Hausanschluss-Schutz ein Relais ausgeschaltet, ist der Lauf vorbei; bei Überlast beginnt keiner
    const relayShed = [['recommend', sg.recommendRelay], ['force', sg.forceRelay]].filter(([, r]) => r && this._fuseShed(r.deviceId, live));
    // Scheiterte das Abschalten, ist das Relais vielleicht noch an: unbekannt, dann sendet die Ausgabe unten nochmals «aus» (Zwang zuerst)
    for (const [key, rl] of relayShed) this._sgReadyRelay[key] = this.fuseSt.failed[`d:${rl.deviceId}`] ? null : false;
    const fuseBlock = relayShed.length ? 'Hausanschluss: ausgeschaltet' : (!sgRunning && this._fuseOver(live) ? 'Hausanschluss überlastet: kein Start' : null);
    // SG-Ready steuert nur Sonne/Akku; der Preis-Start läuft über das eigene Modul «Warmwasser-Programm» (_runDhw)
    const r = decideSgReady({
      cfg: { ...sg, usePrice: false, priceAction: 'sgready' },
      st: this.sgReadyState,
      pvW: i.pvW,
      exportW,
      soc: i.batterySoc,
      hasBattery: !!cfg.battery.deviceId,
      priceNow,
      tempWW,
      modeBlocked,
      pvForecastKwh,
      targetOverride,
      // Gegenseitig ausschliessend: läuft das Warmwasser-Programm, darf SG-Ready nicht starten (und umgekehrt, siehe _runDhw)
      externalBlock: this.paused.sgready ? 'Pausiert (Schalter im Widget)'
        : (fuseBlock || (this._dhwOn === true && (this._dhwLiveSeen === true || !live) ? 'Warmwasser-Programm läuft' : null)),
      manualStart: this._takeManual('sgready'),
      manualKind: 'boost',
      nowMs,
      tz: this.tz,
    });
    this._save('sgReadyState', this.sgReadyState);
    const sgState = r.state;
    const executed = [];
    const sent = await this._sgOutput(sg, sgState, live, executed);
    if (sent && live) this._setSgOut(sgState);
    const out = this._hwResult('sg', sgState, sent, r.reason, live, tempWW, sgState !== 'off' && Number.isFinite(sollRaw) ? sollRaw + sg.targetHyst - sg.targetTol : sg.targetTemp, nowMs);
    // Rückmeldung der Wärmepumpe: übernimmt den gemeldeten Zustand und warnt bei Abweichung (nur live, nach Einschwingzeit der ISG)
    if (this._sgReadyExpected !== sgState) {
      this._sgReadyExpected = sgState;
      this._sgReadyExpectedSince = nowMs;
    }
    const rep = parseSgReadyState(feedbackRaw);
    const settled = nowMs - this._sgReadyExpectedSince >= SG_FEEDBACK_SETTLE_MS;
    const mismatch = live && rep.state !== null && rep.state !== sgState && (settled || rep.state === 'lock');
    if (mismatch && !this._sgReadyMismatchLogged) this.log(`[EMS] SG-Ready: Wärmepumpe meldet «${rep.raw}», erwartet war ${sgState}`);
    this._sgReadyMismatchLogged = mismatch;
    this.sgReadyCurrent = {
      state: out.state, planned: sgState, reason: out.reason, changeReason: out.changeReason, deadlineMs: r.deadlineMs, live, tempWW, target: r.state !== 'off' && Number.isFinite(sollRaw) ? sollRaw + sg.targetHyst - sg.targetTol : sg.targetTemp, soll: sollRaw, modeBlocked, executed, reported: rep.raw, reportedState: rep.state, mismatch, paused: this.paused.sgready,
    };
  }

  /**
   * Modul ausgeschaltet, die Ausgabe steht aber noch auf Empfehlung oder Zwang: lösen. Scheitert das, mit Pausen nochmals und nach einem Tag
   * aufgeben: ein totes Relais soll nicht für immer jeden Lauf aufhalten (die schnellen ersten Versuche macht die Freigabe).
   */
  async _sgOffRetry(sg, live, nowMs) {
    if (!live) { // Testmodus oder «Befehle senden» aus: nichts vortäuschen, was wirklich noch an ist, bleibt gemerkt
      if (!this._sgOff || this._sgOff.live) this._setSgOff({ since: nowMs, at: nowMs, live: false });
      return;
    }
    const t = this._sgOff && this._sgOff.live ? this._sgOff : null;
    const age = t ? nowMs - t.since : 0;
    if (t && nowMs - t.at < SG_OFF_RETRY_MS[age < 3600000 ? 0 : 1]) return;
    const done = await this._sgOutput(sg, 'off', true, []);
    if (!done && age < SG_OFF_MAX_MS) {
      this._setSgOff({ since: t ? t.since : nowMs, at: nowMs, live: true });
      return;
    }
    if (!done) this.log('[EMS] SG-Ready: Relais lässt sich seit einem Tag nicht lösen, keine weiteren Versuche');
    this._setSgOff(null);
    this._hwPending.sg = null;
    this._sgReadyRelay = { recommend: null, force: null };
    this._sgReadyFlowState = null;
    this._setSgOut('off');
  }

  /** Seit wann das Relais bei ausgeschaltetem Modul nicht gelöst ist; gespeichert, damit die Frist einen Neustart übersteht. */
  _setSgOff(v) {
    this._sgOff = v;
    this._save('sgOff', v);
  }

  /** SG-Ready-Zustand an die Wärmepumpe ausgeben (Relais oder Flows), nur bei Änderung. */
  async _sgOutput(sg, sgState, live, executed) {
    // Aus dem Testmodus stammt nur, was «geschaltet» wäre: live zählt das nicht, alles wird nochmals wirklich ausgegeben
    if (live && this._sgMemLive === false) {
      this._sgReadyRelay = { recommend: null, force: null };
      this._sgReadyFlowState = null;
    }
    this._sgMemLive = live;
    const rel = relaysFor(sgState);
    const wantForce = sg.allowForced && rel.force;
    if (sg.output === 'flows') {
      // Je Zustand ein Flow (z. B. Modbus-Schreiben): nur beim Wechsel starten, ohne gewählten Flow passiert nichts
      if (this._sgReadyFlowState !== sgState) {
        const command = { forced: 'sgready.forced', boost: 'sgready.boost', off: 'sgready.normal' }[sgState];
        try {
          if (live && command && sgState !== 'off') this._noteSgOn();
          if (command) executed.push(await this.actuators.consumer(null, true, { live, command }));
          this._sgReadyFlowState = sgState;
          this._cmdOk('sgready');
        } catch (err) {
          if (live) this._sgReadyFlowState = null; // kam vielleicht trotzdem an: der nächste Zustand wird in jedem Fall gesendet
          this._cmdFail('sgready', { kind: 'hw', code: 'fail.output', area: 'sgready' }, err);
          this.log(`[EMS] SG-Ready Flow ${sgState}: ${err && err.message}`);
        }
      }
      return this._sgReadyFlowState === sgState;
    }
    // Zwei Relais: Empfehlung schliesst Kontakt 2 (0:1), Zwang zusätzlich Kontakt 1 (1:1). Kontakt 1 allein (1:0) wäre die
    // EVU-Sperre. Deshalb beim Einschalten zuerst die Empfehlung, beim Ausschalten zuerst den Zwang - und scheitert der
    // erste Schritt, bleibt der zweite aus (lieber 1:1 oder 0:1 halten als die Wärmepumpe sperren).
    const recStep = () => this._sgRelayStep(sg.recommendRelay, 'recommend', rel.recommend, live, executed, 'Empfehlungs-Relais');
    const hasForce = sg.allowForced && sg.forceRelay.deviceId;
    // Zwang ist nicht mehr erlaubt, das Relais ist oder könnte aber noch an sein (auch nach einem Neustart): trotzdem lösen, und zwar zuerst
    const forceStep = () => this._sgRelayStep(sg.forceRelay, 'force', wantForce, live, executed, 'Zwangs-Relais');
    const forceKnown = sg.forceRelay && sg.forceRelay.deviceId && (hasForce || this._sgReadyRelay.force === true || this._sgForceMaybe);
    if (rel.recommend) {
      return (await recStep()) && (!forceKnown || (await forceStep()));
    }
    return (!forceKnown || (await forceStep())) && (await recStep());
  }

  /** Vor dem Senden von «ein» merken: kommt nur der erste Schritt oder keine Bestätigung an, weiss es auch ein Neustart. */
  _noteSgOn() {
    this._setSgOut(this._sgForceMaybe ? 'forced' : 'boost');
  }

  /** Ein SG-Ready-Relais nur bei Änderung schalten. @returns {Promise<boolean>} true, wenn der Zustand jetzt stimmt */
  async _sgRelayStep(relay, key, want, live, executed, label) {
    if (!relay || !relay.deviceId) return true;
    if (this._sgReadyRelay[key] === want) return true;
    const force = key === 'force' && live;
    const before = [this._sgForceMaybe, this._sgOut];
    const noteOn = () => {
      if (!live || !want) return;
      if (force) this._sgForceMaybe = true;
      this._noteSgOn();
    };
    // Meldete Homey zuletzt, dass es das Gerät nicht gibt, erst nach dem Senden merken: sonst würde jeder Lauf zweimal in den Speicher schreiben
    const gone = this._sgGone === relay.deviceId;
    if (!gone) noteOn();
    try {
      executed.push(await this.actuators.program(relay.deviceId, relay.capability, want, { live }));
      if (live && gone) {
        this._sgGone = null;
        noteOn();
      }
      this._sgReadyRelay[key] = want;
      if (force && !want) this._sgForceMaybe = false;
      this._cmdOk(`sgready:${key}`);
      return true;
    } catch (err) {
      if (live && want && notFound(err)) { // das Gerät gibt es nicht (mehr): da kann nichts angegangen sein
        this._sgGone = relay.deviceId;
        [this._sgForceMaybe] = before;
        this._setSgOut(before[1]);
      } else if (gone && live && !notFound(err)) { // wieder da, aber ohne Bestätigung
        this._sgGone = null;
        noteOn();
      }
      if (live) this._sgReadyRelay[key] = null; // kam vielleicht trotzdem an: unbekannt, der nächste Wert wird in jedem Fall gesendet
      this._cmdFail(`sgready:${key}`, { kind: 'hw', code: 'fail.output', area: 'sgready' }, err);
      this.log(`[EMS] SG-Ready ${label}: ${err && err.message}`);
      return false;
    }
  }

  /**
   * Warmwasser-Programm bei günstigem Preis (cfg.dhw), unabhängig von SG-Ready. Die beiden schliessen sich gegenseitig aus: wer läuft,
   * behält den Lauf, der andere startet nicht (SG-Ready sperrt in _runSgReady, hier sperrt laufendes SG-Ready das Programm). Ein/aus per Flow oder Capability, nur beim Wechsel; «aus» nur, wenn wir es selbst gestartet haben.
   */
  async _runDhw(cfg, i, nowMs) {
    const d = cfg.dhw;
    if (!d || !d.enabled) {
      // Ausgeschaltet während einer Verzögerung: Soll wieder freigeben
      if (d && this.dhwDelay.active) await this._endDelay(d, cfg, nowMs, true, []);
      // Ausgeschaltet während des Programms: zurück auf Normal (sonst bliebe z. B. der erhöhte WW-Soll bzw. die Betriebsart hängen)
      if (d && this._dhwOn === true) {
        await this._dhwApply(d, false, d.live === true && cfg.silent !== true && !!this.actuators, []);
        if (this._dhwOn !== true) {
          this.dhwState.state = 'off'; this.dhwState.manual = false; this.dhwState.cooldownUntil = null;
          this._save('dhwState', this.dhwState);
          this._dhwBaseHoldUntil = nowMs + DHW_BASE_HOLD_MS;
        }
      }
      this.dhwCurrent = null; return;
    }
    const live = d.live === true && cfg.silent !== true && !!this.actuators;
    if (this._dhwLiveSeen === false && live) {
      if (this._dhwOn === true) this._dhwOn = null; // nur im Testmodus «eingeschaltet»: jetzt wirklich ausgeben
      if (this.dhwDelay.active) {
        this.dhwDelay = makeDelayState();
        this._save('dhwDelay', this.dhwDelay);
      }
    }
    this._dhwLiveSeen = live;
    if (live && this._dhwCatchUp === true) {
      if (this._dhwOn !== true) {
        this._dhwOn = true; this._hwLogged.dhw = 'dhw';
      }
      this._dhwCatchUp = false;
    }
    const [tempWW, modeRaw, sollRaw, heatingRaw] = await Promise.all([
      d.sensorId ? this.inputs.readNumber(d.sensorId, d.tempCapability) : Promise.resolve(null),
      d.modeId && d.modeCapability ? this.inputs.readValue(d.modeId, d.modeCapability) : Promise.resolve(null),
      d.targetSource === 'device' && d.targetId && d.targetCapability ? this.inputs.readNumber(d.targetId, d.targetCapability) : Promise.resolve(null),
      d.heatingId && d.heatingCapability && this.inputs.readValue ? this.inputs.readValue(d.heatingId, d.heatingCapability) : Promise.resolve(null),
    ]);
    // Statusfeld «Wärmepumpe bereitet Warmwasser»: true/false, null = nicht eingerichtet oder nicht lesbar
    const hpHeating = heatingRaw === null || heatingRaw === undefined ? null : String(heatingRaw).trim().toLowerCase() === String(d.heatingOkValue).trim().toLowerCase();
    // Ziel aus dem WW-Soll der Wärmepumpe: der Flow des Programms kann den Soll erhöhen (damit die Wärmepumpe früher heizt). Darum zählt der
    // Soll VOR dem Programm (Basis); nach dem Ende wird er kurz nicht übernommen, weil das Gerät den zurückgesetzten Wert erst später meldet.
    // Steht noch der von uns geschriebene Wert (Programm oder abgesenkt), weil das Zurücksetzen nicht durchkam, ist er nicht der normale Soll.
    const own = !!this._dhwNormalCheck && !!d.setpoint && Number.isFinite(sollRaw)
      && [d.setpoint.programC, d.setpoint.delayC].some((v) => Math.abs(sollRaw - v) <= 0.6) && Math.abs(sollRaw - this._dhwNormalCheck.expectC) > 0.6;
    // Solange SG-Ready wirklich ansteht (auch mit hängendem Relais), zeigt die Wärmepumpe dessen erhöhten Soll: auch das ist nicht der normale.
    const sgOn = this.sgReadyCurrent ? ['boost', 'forced'].includes(this.sgReadyCurrent.state) && (this.sgReadyCurrent.live === true || !live)
      : this._sgStillOn() && !(this._sgOff && nowMs - this._sgOff.since >= SG_OFF_MAX_MS); // Modul aus, das Relais aber noch nicht gelöst (höchstens einen Tag)
    if (this._dhwOn !== true && !this.dhwDelay.active && Number.isFinite(sollRaw) && !(nowMs < this._dhwBaseHoldUntil) && !own && !sgOn) this._dhwSollBase = sollRaw;
    // Auch während der Verzögerung (Soll vom Gerät ist abgesenkt) zählt der normale Soll: sonst gälte das Wasser wegen des
    // abgesenkten Soll als «warm genug» und das Programm könnte in den günstigen Stunden nicht starten.
    const useBase = (this._dhwOn === true || this.dhwDelay.active) && Number.isFinite(this._dhwSollBase);
    const sollForTarget = useBase ? this._dhwSollBase : sollRaw;
    const targetOverride = Number.isFinite(sollForTarget) ? sollForTarget + d.targetHyst - d.targetTol : null;
    // Betriebsart: freigegeben ist der Normalwert; WÄHREND des Programms zusätzlich der Programm-Wert (das Umschalten machen wir ja selbst)
    const norm = (x) => String(x).trim().toLowerCase();
    const modeOk = norm(modeRaw) === norm(d.modeOkValue) || (this._dhwOn === true && !!d.modeProgramValue && norm(modeRaw) === norm(d.modeProgramValue));
    const modeBlocked = !!(d.modeId && d.modeCapability) && !modeOk;
    // Auslöser: gehört die aktuelle Viertelstunde zu den günstigsten N Stunden des Tages? Ohne Preise des Tages: unbekannt (kein Start)
    const cheap = cheapestPreview(this.dayPrices(nowMs), nowMs, this.tz, d.cheapHours);
    // SG-Ready läuft: eigener Lauf ODER die Wärmepumpe meldet Empfehlung/Zwang (z. B. durch den bisherigen Flow, der das Relais noch schaltet)
    const isBoost = (x) => x === 'boost' || x === 'forced';
    // Ein nur simuliertes SG-Ready hält das echte Warmwasser-Programm nicht auf.
    // Lässt sich das Relais nicht lösen, gilt SG-Ready noch eine Weile als aktiv, aber nicht für immer (z. B. Relais gelöscht)
    const pend = this._hwPending.sg;
    const sgOut = !!this.sgReadyCurrent && isBoost(this.sgReadyCurrent.state) && !(pend && pend.state === 'off' && nowMs - pend.since >= SG_STUCK_MS);
    const sunActive = !!this.sgReadyCurrent && (((sgOut || isBoost(this.sgReadyCurrent.planned)) && (this.sgReadyCurrent.live === true || !live)) || isBoost(this.sgReadyCurrent.reportedState));
    // Preisoptimierung erst ab dem eingestellten Datum (vorher zahlt man keinen dynamischen Tarif)
    const priceOn = !d.priceFrom || localDateKey(new Date(nowMs), this.tz) >= d.priceFrom;
    // Warmwasser verzögern (PV zuerst): entscheidet vor dem Programm, damit ein Start des Programms die Verzögerung beenden kann
    const delayInfo = await this._runDelay({
      cfg, d, nowMs, live, tempWW, priceOn, sgActive: sunActive, hpHeating: hpHeating === true, cheap,
    });
    const dhwRunning = this._dhwOn === true || this.dhwState.state === 'dhw';
    const r = decideSgReady({
      cfg: dhwToSgCfg(d),
      st: this.dhwState,
      pvW: null,
      exportW: null,
      soc: null,
      hasBattery: false,
      priceNow: null,
      priceCheap: priceOn ? cheap.nowCheap : false,
      tempWW,
      modeBlocked,
      // Die Wärmepumpe bereitet schon selbst Warmwasser: kein Start (auch nicht von Hand). Läuft unser Programm schon, zählt das nicht (der angehobene Soll löst das Heizen ja selbst aus).
      externalBlock: this.paused.dhw ? 'Pausiert (Schalter im Widget)' : (sunActive ? 'SG-Ready läuft' : (!dhwRunning && this._fuseOver(live) ? 'Hausanschluss überlastet: kein Start'
        : (hpHeating === true && !dhwRunning ? 'Wärmepumpe bereitet schon Warmwasser' : null))),
      manualStart: this._takeManual('dhw'),
      manualKind: 'dhw',
      targetOverride,
      // Wird wegen zu wenig Sonne auf dieses Programm gewartet, zählt die Prognose hier nicht: sonst warten beide aufeinander und niemand heizt
      pvForecastKwh: this.dhwDelay.active && this.dhwDelay.kind === 'price' ? null : this.pv.remainingTodayKwh(nowMs, this.tz),
      nowMs,
      tz: this.tz,
    });
    this._save('dhwState', this.dhwState);
    const on = r.state === 'dhw';
    const executed = [];
    if (!on && this._dhwOn === true) this._dhwBaseHoldUntil = nowMs + DHW_BASE_HOLD_MS;
    // «Zurück auf Normal» nur, wenn das Programm wirklich von uns gestartet wurde (nie beim ersten Lauf nach dem Start)
    if (this._dhwOn !== on && (on || this._dhwOn === true)) await this._dhwApply(d, on, live, executed, nowMs);
    else if (!on && this._dhwOn === null) this._dhwOn = false;
    const out = this._hwResult('dhw', on ? 'dhw' : 'off', on === (this._dhwOn === true), r.reason, live, tempWW, targetOverride === null ? d.targetTemp : targetOverride, nowMs);
    const setpointCheck = await this._checkSetpointBack(d, live, sollRaw, nowMs, on, sunActive || sgOn);
    this._save('dhwNormalCheck', this._dhwNormalCheck);
    let { reason } = out;
    if (!priceOn && !on && r.state === 'off' && /wartet/.test(reason)) reason = `Preisoptimierung erst ab ${d.priceFrom.split('-').reverse().join('.')}`;
    this.dhwCurrent = {
      on: out.state === 'dhw', planned: on, reason, changeReason: out.changeReason, priceOn, delay: delayInfo, deadlineMs: r.deadlineMs, live, tempWW, target: targetOverride === null ? d.targetTemp : targetOverride, soll: sollRaw, modeBlocked, executed, window: cheap, paused: this.paused.dhw, setpointCheck, heating: hpHeating,
    };
  }

  /**
   * Warmwasser verzögern (Option): entscheidet, ob der WW-Soll per Flow abgesenkt bzw. wieder freigegeben wird (siehe dhwDelay.js).
   * Die Absenkung braucht den Flow «verzögern» (aussen) und den Flow «zurück auf Normal» (flowOff des Programms), beides ohne eigene Logik.
   * @returns {{ enabled:boolean, active:boolean, releaseAt:number|null, reason:string }}
   */
  async _runDelay({
    cfg, d, nowMs, live, tempWW, priceOn, sgActive, hpHeating = false, cheap = null,
  }) {
    const dc = d.delay;
    const info = (reason) => ({
      enabled: dc.enabled, active: this.dhwDelay.active, releaseAt: this.dhwDelay.active ? this.dhwDelay.releaseAt : null, reason,
    });
    if (!dc.enabled && !this.dhwDelay.active) return info('Verzögern ist aus');
    // Kommt bis zur Freigabe überhaupt noch eine günstige Stunde? Sonst wartet die Verzögerung auf nichts.
    const until = this.dhwDelay.active && Number.isFinite(this.dhwDelay.releaseAt) ? this.dhwDelay.releaseAt : releaseTimeOf(dc, nowMs, this.tz);
    const cheapAhead = !!cheap && !!cheap.today && cheap.today.ranges.some((x) => x.endMs > nowMs && x.startMs < until);
    const del = decideDelay({
      cfg: dc,
      st: this.dhwDelay,
      nowMs,
      tz: this.tz,
      tempWW,
      sollBase: this._dhwSollBase,
      hyst: d.targetHyst,
      forecastKwh: this.pv.remainingTodayKwh(nowMs, this.tz),
      priceOn,
      cheapAhead,
      paused: this.paused.dhw,
      sgActive,
      dhwRunning: this._dhwOn === true,
      hpHeating,
    });
    if (del.action === 'start') {
      // Ohne Karte bzw. die beiden Flows lässt sich weder absenken noch freigeben: dann gar nicht erst verzögern
      const viaCard = this._hasSetpointOut(d);
      if (viaCard && Number.isFinite(this._dhwSollBase) && d.setpoint.delayC >= this._dhwSollBase) return info('Verzögern braucht einen tieferen Soll als den normalen');
      if (!viaCard && d.output !== 'flows') return info('Verzögern braucht die Ausgabe «Warmwasser-Soll» oder die Befehle «verzögern» und «zurück auf Normal»');
      try {
        if (viaCard) await this._writeSetpoint(d, 'delay', d.setpoint.delayC, live);
        else await this.actuators.consumer(null, true, { live, command: 'dhw.delay' });
      } catch (err) {
        this.log(`[EMS] Warmwasser verzögern: ${err && err.message}`);
        this._noteDelay('error', `Absenken: ${err && err.message}`, live, tempWW, nowMs);
        return info(`Fehler beim Absenken: ${err && err.message}`);
      }
      const day = localDateKey(new Date(nowMs), this.tz);
      this.dhwDelay = {
        active: true, since: nowMs, releaseAt: del.releaseAt, day, lastDay: day, why: del.reason, kind: del.kind,
      };
      this._dhwBaseHoldUntil = nowMs + DHW_BASE_HOLD_MS;
      this._save('dhwDelay', this.dhwDelay);
      this.log(`[EMS] Warmwasser verzögert${live ? '' : ' (simuliert)'}: ${del.reason}`);
      this._noteDelay('start', del.reason, live, tempWW, nowMs);
      return info(del.reason);
    }
    if (del.action === 'release' || del.action === 'end') {
      await this._endDelay(d, cfg, nowMs, del.action === 'release', [], del.reason);
      return info(del.reason);
    }
    return info(del.reason);
  }

  /**
   * Ist der Warmwasser-Soll nach «zurück auf Normal» wirklich wieder da? Nur mit gelesenem Soll (Gerät) und live. Das Gerät meldet den Wert
   * erst etwas später: nach SETPOINT_CHECK_MS ohne Treffer wird der Normalwert nochmals ausgegeben (höchstens dreimal), danach «failed».
   * Solange SG-Ready läuft, zeigt die Wärmepumpe ihren eigenen (höheren) Soll: dann nicht vergleichen und nicht nachschreiben,
   * die Wartezeit beginnt nach dem Ende von SG-Ready neu (Befund 29.11.: 60 °C statt 48 °C, Normalwert mitten im Lauf nachgeschrieben).
   * @returns {{state:'pending'|'ok'|'retry'|'failed', expected:number, actual:number|null, tries:number}|null}
   */
  async _checkSetpointBack(d, live, sollRaw, nowMs, on, sgActive = false) {
    const c = this._dhwNormalCheck;
    if (!c) return null;
    // läuft wieder ein Programm oder eine Verzögerung, ist der Soll absichtlich anders; ohne Ausgabe oder nicht live gibt es nichts zu prüfen
    if (on === true || this.dhwDelay.active || !live || !this._hasSetpointOut(d)) { this._dhwNormalCheck = null; return null; }
    const actual = Number.isFinite(sollRaw) ? sollRaw : null;
    const res = (state) => ({
      state, expected: c.expectC, actual, tries: c.tries,
    });
    if (sgActive) {
      c.since = nowMs;
      return res('pending');
    }
    if (actual === null) return res('pending'); // Soll nicht lesbar: nichts zu vergleichen
    if (Math.abs(actual - c.expectC) <= 0.6) {
      this.log(`[EMS] Warmwasser-Soll ist zurück auf ${c.expectC} °C`);
      this._noteDelay('back', `Soll ist wieder ${c.expectC} °C`, live, null, nowMs);
      this._dhwNormalCheck = null;
      return res('ok');
    }
    const stuck = () => (c.errors >= 3 ? 'failed' : 'pending');
    if (nowMs - c.since < SETPOINT_CHECK_MS) return res(stuck());
    // Das Zurücksetzen scheiterte, und der Soll steht weder auf dem Programm- noch auf dem abgesenkten Wert: jemand hat ihn von Hand gestellt
    if (c.errors > 0 && ![d.setpoint.programC, d.setpoint.delayC].some((v) => Math.abs(actual - v) <= 0.6)) {
      this.log(`[EMS] Warmwasser-Soll steht auf ${actual} °C (von Hand gestellt): bleibt so`);
      this._dhwNormalCheck = null;
      return null;
    }
    if (c.tries < 3) {
      try {
        await this._writeSetpoint(d, 'normal', c.expectC, live);
      } catch (err) {
        // Nicht hinausgegangen: zählt nicht als Versuch. Nach drei Fehlern wird gemeldet, versucht wird es alle 10 Minuten weiter.
        c.errors = (c.errors || 0) + 1;
        c.since = nowMs;
        this.log(`[EMS] Warmwasser-Soll zurücksetzen: ${err && err.message}`);
        this._noteDelay('error', `Soll zurücksetzen: ${err && err.message}`, live, null, nowMs);
        return res(stuck());
      }
      delete c.errors;
      c.tries += 1;
      c.since = nowMs;
      this.log(`[EMS] Warmwasser-Soll steht bei ${actual} °C statt ${c.expectC} °C: Normalwert nochmals ausgegeben (${c.tries}. Versuch)`);
      this._noteDelay('retry', `Soll steht bei ${actual} °C statt ${c.expectC} °C, Normalwert nochmals ausgegeben (${c.tries}. Versuch)`, live, null, nowMs);
      return res('retry');
    }
    this._noteDelay('error', `Soll steht nach 3 Versuchen bei ${actual} °C statt ${c.expectC} °C`, live, null, nowMs);
    return res('failed');
  }

  /** Verzögerung beenden: mit Flow «zurück auf Normal» (Soll wieder freigeben) oder ohne (das Programm hat den Soll schon angehoben). */
  async _endDelay(d, cfg, nowMs, callFlow, executed, why = '') {
    const viaCard = this._hasSetpointOut(d);
    const live = d.live === true && cfg.silent !== true && !!this.actuators;
    if (callFlow && (viaCard || d.output === 'flows')) {
      try {
        if (viaCard) {
          const tempC = this._normalSetpoint(d.setpoint);
          await this._writeSetpoint(d, 'normal', tempC, live);
          this._dhwNormalCheck = { expectC: tempC, since: nowMs, tries: 0 };
          this._save('dhwNormalCheck', this._dhwNormalCheck);
        } else await this.actuators.consumer(null, true, { live, command: 'dhw.normal' });
      } catch (err) {
        // Freigabe fehlgeschlagen: Zustand bleibt aktiv, nächster Lauf versucht es erneut
        this.log(`[EMS] Warmwasser verzögern, Freigabe: ${err && err.message}`);
        this._noteDelay('error', `Freigabe: ${err && err.message}`, live, null, nowMs);
        return;
      }
    }
    this.dhwDelay = { ...this.dhwDelay, active: false, releaseAt: null };
    this._dhwBaseHoldUntil = nowMs + DHW_BASE_HOLD_MS;
    this._save('dhwDelay', this.dhwDelay);
    this.log(`[EMS] Warmwasser: Verzögerung beendet${why ? ` (${why})` : ''}`);
    this._noteDelay('end', why || 'Verzögerung beendet', live, null, nowMs);
  }

  /**
   * Preise des ganzen lokalen Tages (auch die schon vergangenen) und von morgen - nötig für «die günstigsten N Stunden des Tages»:
   * mit nur den kommenden Preisen würde am Abend jede Viertelstunde dazugehören. Ohne Speicher-Zugriff (Tests): die aktuellen Preise.
   */
  dayPrices(nowMs) {
    const day0 = startOfLocalDay(new Date(nowMs), this.tz).getTime();
    const all = typeof this.prices.range === 'function' ? this.prices.range(day0, addLocalDays(new Date(day0), 2, this.tz).getTime()) : [];
    return all.length ? all : (this.prices.getSlots(nowMs) || []);
  }

  /** Schreibt die App den WW-Soll selbst (Aktionskarte vollständig eingestellt oder Auslöser mit Wert)? */
  _hasSetpointOut(d) {
    // Die frühere Ausgabe «Aktionskarte» läuft jetzt auch über den Auslöser (Apps dürfen keine fremden Karten ausführen)
    return d.output === 'trigger' || d.output === 'card';
  }

  /**
   * Normaler WW-Soll (°C) für das Zurücksetzen: der vor Programm/Verzögerung gemerkte Soll, ersatzweise der eingestellte Normalwert. Ist der
   * gemerkte Soll gleich dem Programm-Wert, stammt er vielleicht vom Programm selbst (Neustart mittendrin): dann gilt der Normalwert.
   */
  _normalSetpoint(sp, delays = true) {
    const b = this._dhwSollBase;
    return Number.isFinite(b) && b >= 10 && b <= 60 && Math.abs(b - sp.programC) > 0.6 && !(delays && Math.abs(b - sp.delayC) <= 0.6) ? b : sp.normalC;
  }

  /** WW-Soll während des Programms: nie tiefer als der normale Soll der Wärmepumpe. */
  _programSetpoint(sp) {
    const b = this._dhwSollBase;
    return Number.isFinite(b) && b <= 60 ? Math.max(sp.programC, b) : sp.programC;
  }

  /**
   * WW-Soll ausgeben (nur 10 bis 60 °C, sonst Fehler): direkt über die Aktionskarte oder als Auslöser «Warmwasser-Soll setzen» mit dem Wert,
   * den ein Flow dann an die Wärmepumpe schreibt. kind = 'program' | 'delay' | 'normal'.
   */
  async _writeSetpoint(d, kind, tempC, live) {
    if (!(tempC >= 10 && tempC <= 60)) throw new Error(`WW-Soll ${tempC} °C ausserhalb 10 bis 60 °C`);
    // Auch die frühere Ausgabe «Aktionskarte» läuft jetzt über den Auslöser (Apps dürfen keine fremden Karten ausführen)
    return this.actuators.trigger('ems_dhw_setpoint', { setpoint: tempC, tenths: Math.round(tempC * 10), kind }, { live });
  }

  /** Warmwasser-Programm der Wärmepumpe ein oder zurück auf Normal: per Flow, per Aktionskarte oder per Capability einer App. */
  async _dhwApply(sg, on, live, executed, nowMs = null) {
    const coerce = (v) => (v === 'true' ? true : (v === 'false' ? false : v));
    try {
      if (sg.output === 'capability') {
        const d = sg.device;
        if (d.deviceId && d.capability) executed.push(await this.actuators.program(d.deviceId, d.capability, coerce(on ? d.onValue : d.offValue), { live }));
      } else if (sg.output === 'card' || sg.output === 'trigger') {
        if (this._hasSetpointOut(sg)) {
          const tempC = on ? this._programSetpoint(sg.setpoint) : this._normalSetpoint(sg.setpoint, (sg.delay && sg.delay.enabled === true) || this.dhwDelay.active === true);
          executed.push(await this._writeSetpoint(sg, on ? 'program' : 'normal', tempC, live));
          this._dhwNormalCheck = on || nowMs === null ? null : { expectC: tempC, since: nowMs, tries: 0 };
          this._save('dhwNormalCheck', this._dhwNormalCheck);
        }
      } else {
        executed.push(await this.actuators.consumer(null, true, { live, command: on ? 'dhw.program' : 'dhw.normal' }));
      }
      this._dhwOn = on;
      if (live) {
        this._save('dhwOut', { on, at: Date.now() });
        this._dhwCatchUp = false;
      }
      this._cmdOk('dhw');
      return true;
    } catch (err) {
      this._cmdFail('dhw', { kind: 'hw', code: 'fail.output', area: 'dhw' }, err);
      this.log(`[EMS] Warmwasser-Programm ${on ? 'ein' : 'aus'}: ${err && err.message}`);
      return false;
    }
  }

  async _runFuse(cfg, i, nowMs) {
    const f = cfg.fuse;
    if (!f || !f.enabled) {
      this.fuseCurrent = null; this.fuseBlocked = new Set(); this.fuseCapAmps = null; this.fuseCaps = null; this._fuseCapLast = null; this.fuseLive = false; return;
    }
    const limit = limitA(f);
    const live = f.live === true && cfg.silent !== true && !!this.actuators;
    if (this.fuseSt.liveSeen !== undefined && this.fuseSt.liveSeen !== live) this.fuseSt = makeFuseState();
    this.fuseSt.liveSeen = live;
    this.fuseLive = live; // nur simuliert: der Schutz greift weder bei der Wallbox noch bei echt gesteuerten Geräten ein
    const phasesA = Array.isArray(i.phaseA) ? i.phaseA : null;
    const devIds = f.shed.filter((e) => e.kind === 'device').map((e) => e.id);
    const states = devIds.length && this.inputs.shedStates ? await this.inputs.shedStates(devIds) : new Map();
    // Fällt die Wallbox aus, rechnet der Schutz mit ihrer letzten Leistung weiter: bei Überlast geht er vor
    const chargerW = Number(i.chargerAway === true ? i.chargerLastW : i.chargerPowerW) || 0;
    const keyOf = (e) => (e.kind === 'device' ? `d:${e.id}` : (e.kind === 'flow' ? `f:${e.flow.id}` : 'charger'));
    // Nach dem Befehl zählt der Schalter des Geräts, vorher auch die Leistung. Schaltet ein eigener Flow, folgt der Schalter vielleicht nicht:
    // dann genügt auch, dass keine Leistung mehr fliesst.
    const runs = (e) => {
      const s = states.get(e.id);
      if (!s) return false;
      if (this.fuseSt.shed.includes(keyOf(e)) && e.offFlow && Number.isFinite(s.powerW) && s.powerW <= 50) return false;
      return this.fuseSt.shed.includes(keyOf(e)) && typeof s.off === 'boolean' && s.available ? !s.off : !!s.on;
    };
    const entries = f.shed.map((e) => ({
      ...e,
      key: keyOf(e),
      name: e.kind === 'charger' ? 'Wallbox' : (e.name || e.id || ''),
      active: e.kind === 'charger' ? !!cfg.charger.id && chargerW > 500 : (e.kind === 'device' ? runs(e) : true),
      blind: e.kind === 'flow',
      read: e.kind === 'charger' ? i.chargerRead !== false && Number.isFinite(i.chargerPowerW) : (e.kind === 'device' && !!(states.get(e.id) && states.get(e.id).available)),
    }));
    // Was einen Befehl bekam und nun steht: erledigt. Hat es erst nach Wiederholungen geklappt, kommt das ins Protokoll.
    const offNow = [];
    for (const e of entries) {
      if (e.active || !e.read || !this.fuseSt.shed.includes(e.key)) continue;
      if (this.fuseSt.failed[e.key]) offNow.push(e.name);
      delete this.fuseSt.failed[e.key];
      delete this.fuseSt.tries[e.key];
      this.fuseSt.offSeen[e.key] = true;
    }
    const wasOver = this.fuseSt.overSince !== null;
    const step = stepFuse({
      st: this.fuseSt, phasesA, limit, nowMs, holdMs: f.holdS * 1000, restoreMs: f.restoreMin * 60000, entries, retryMs: live ? FUSE_RETRY_MS : null,
    });
    const ev = (action, extra = {}) => this._noteFuseEvent({
      ts: nowMs, action, maxA: step.max === null ? null : Math.round(step.max * 10) / 10, phase: step.phase, live, ...extra,
    });
    for (const name of offNow) ev('shed', { name, error: null });
    if (step.over && !wasOver) ev('over');
    const chargerByEms = cfg.charger.enabled !== false && cfg.charger.live === true && cfg.silent !== true;
    if (step.action === 'shed') {
      const e = step.entry;
      let result = null;
      try {
        if (e.kind === 'charger') {
          // Steuert das EMS die Wallbox, stoppt sie über die Obergrenze 0 A (unten); sonst direkt - per eigenem
          // Aus-Flow, falls einer hinterlegt ist (Sonderfall), sonst mit dem Stopp-Befehl der Wallbox.
          // Die Obergrenze stoppt nur Laden, das das EMS selbst führt: von Hand gestartetes Laden und Wiederholungen ausdrücklich stoppen.
          const led = this.chargerSt.currentAmps !== null && this.chargerSt.currentAmps !== undefined;
          if (chargerByEms) {
            this._fuseStopNow = live && (step.retried || !led); // der Wallbox-Lauf gleich danach sendet den Stopp
          } else {
            result = e.offFlow
              ? await this.actuators.shed(null, { live, offFlow: e.offFlow, name: 'Wallbox' })
              : (live ? await this.actuators.charger(cfg.charger.id, { type: 'stop' }, { live }) : null);
          }
        } else if (e.kind === 'device') {
          result = await this.actuators.shed(e.id, { live, offFlow: e.offFlow, name: e.name });
          if (result && result.skipped === true) result = { error: 'Gerät hat keinen Ein/Aus-Schalter' };
        } else {
          result = await this.actuators.consumer(null, false, { live, command: `shed.${e.flow.id}`, name: e.name });
        }
      } catch (err) {
        result = { error: err && err.message };
        this.log(`[EMS] Hausanschluss: ${e.name} ausschalten fehlgeschlagen: ${err && err.message}`);
      }
      this.log(`[EMS] Hausanschluss: Phase ${step.phase} ${step.max} A über ${limit} A - ${e.name} aus${step.retried ? ' (wiederholt)' : ''}${live ? '' : ' (simuliert)'}`);
      const st = this.fuseSt;
      const wasFailed = st.failed[e.key] === true;
      const onAgain = step.retried && st.offSeen[e.key] === true; // war aus und läuft wieder (z. B. von Hand eingeschaltet)
      // Läuft das Gerät nach drei Befehlen (90 s) noch, wirken sie nicht
      const before = Number(st.tries[e.key]) || 0;
      st.tries[e.key] = before + 1;
      st.offSeen[e.key] = false;
      const note = (sendError, ts = nowMs) => {
        const error = sendError || (step.retried && before >= FAIL_AFTER ? 'läuft trotz Befehl weiter' : null);
        if (error) st.failed[e.key] = true;
        if (!step.retried || onAgain || (error && !wasFailed)) ev('shed', { name: e.name, error, ts });
      };
      // Den Stopp der Wallbox sendet erst der Wallbox-Lauf gleich danach: Eintrag und Auslöser warten auf sein Ergebnis
      if (e.kind === 'charger' && chargerByEms && live) this._fuseChargerNote = note;
      else note(result && result.error ? result.error : null);
    } else if (step.action === 'release') {
      ev('release');
    }
    this.fuseBlocked = new Set(this.fuseSt.shed.map((k) => (k.startsWith('d:') ? k.slice(2) : k)));
    this._save('fuseState', {
      shed: this.fuseSt.shed, level: this.fuseSt.level, lastShedAt: this.fuseSt.lastShedAt, liveSeen: this.fuseSt.liveSeen === true, tries: this.fuseSt.tries, sentAt: this.fuseSt.sentAt, failed: this.fuseSt.failed, offSeen: this.fuseSt.offSeen,
    });
    // Obergrenze der Wallbox: 0 nach dem Abschalten, sonst (Drosseln) der freie Strom der knappsten Phase
    let cap = null;
    let settled = null;
    if (this.fuseBlocked.has('charger')) cap = 0;
    else if (f.throttle && step.max === null) cap = this._fuseCapLast ?? null; // Zähler ausgefallen: die letzte Grenze gilt weiter
    else if (f.throttle && phasesA) {
      const commanded = this.chargerSt.currentAmps ?? null;
      const ledPhases = commanded !== null ? this.chargerSt.currentPhases : null;
      const rawFor = (targetPhases) => chargerCapAmps({
        phasesA, limit, chargerW, chargerPhases: i.chargerPhases || ledPhases || cfg.charger.phases, maxAmps: cfg.charger.maxAmps, onePhase: cfg.charger.onePhase, targetPhases,
      });
      const target = (ledPhases || i.chargerPhases || cfg.charger.phases) === 1 ? 1 : 3;
      const raw = rawFor(target);
      this.fuseCaps = { target, other: rawFor(target === 1 ? 3 : 1) };
      settled = settleCap({
        st: this.fuseSt, raw, maxAmps: cfg.charger.maxAmps, commanded, running: chargerW > 500 || commanded !== null, over: step.over, nowMs,
      });
      cap = settled.cap;
    }
    this._fuseCapLast = cap;
    this.fuseCapAmps = live ? cap : null;
    if (cap === 0 || !live || !f.throttle) this.fuseCaps = null;
    const throttling = (settled ? settled.throttled : cap !== null && cap < cfg.charger.maxAmps) && chargerW > 500;
    if (throttling !== this._fuseThrottling) {
      ev(throttling ? 'throttle' : 'throttle_end', { capAmps: cap, over: step.over });
      this._fuseThrottling = throttling;
    }
    const stuck = step.over ? entries.filter((e) => this.fuseSt.shed.includes(e.key) && this.fuseSt.failed[e.key]).map((e) => e.name) : [];
    this.fuseCurrent = {
      at: nowMs,
      live,
      limitA: limit,
      phasesA,
      gridW: Number.isFinite(i.gridW) ? i.gridW : null, // Netzzähler: + Bezug, - Einspeisung
      maxA: step.max,
      phase: step.phase,
      over: step.over,
      capAmps: cap,
      shed: entries.filter((e) => this.fuseSt.shed.includes(e.key) && !this.fuseSt.failed[e.key]).map((e) => e.name),
      failed: stuck,
      warning: stuck.length ? `${stuck.join(', ')} lässt sich nicht ausschalten` : null,
      error: phasesA && phasesA.some((v) => v !== null) ? null : 'Phasenströme nicht lesbar',
    };
    if (!this.fuseCurrent.error) this._fuseBlindSince = null;
    else if (!this._fuseBlindSince) this._fuseBlindSince = nowMs;
    this.fuseCurrent.blindMin = this._fuseBlindSince ? Math.floor((nowMs - this._fuseBlindSince) / 60000) : 0;
    // Tagesspitze für das Widget «Hausanschluss»: gespeichert nur, wenn sie steigt oder ein neuer Tag beginnt
    const peak = stepFusePeak(this.fusePeak, this.fuseCurrent, this.tz);
    if (peak !== this.fusePeak) {
      this.fusePeak = peak;
      this._save('fusePeak', peak);
    }
  }

  /** Obergrenze der Wallbox (A) für eine Phasenzahl: Beim Start oder Wechsel gilt sie für die Phasen, auf denen geladen werden soll. */
  _fuseCapFor(phases) {
    const n = phases === 1 ? 1 : 3;
    return this.fuseCaps && this.fuseCaps.target !== n ? this.fuseCaps.other : (this.fuseCapAmps ?? null);
  }

  /** Gespeicherte Aufträge fortschreiben (abgeschlossene Viertelstunden zählen, fertige und abgelaufene entfernen). */
  _stepJobs(nowMs) {
    const out = new Map();
    if (!this.jobs) return out;
    const slots = this.prices.range(nowMs - 3600 * 1000, nowMs + 50 * 3600 * 1000);
    for (const job of this.jobs.list().slice()) {
      const r = stepJob({ job, slots, nowMs });
      if (r.status !== 'active') {
        const next = rollJob(job, nowMs, this.tz);
        if (next) {
          this.jobs.update(next);
          this.log(`[EMS] Auftrag ${job.id}: ${r.status === 'done' ? 'erledigt' : 'abgelaufen'}, nächste Frist ${new Date(next.deadline).toISOString()}`);
          continue;
        }
        this.jobs.remove(job.id);
        this.log(`[EMS] Auftrag ${job.id}: ${r.status === 'done' ? 'erledigt' : `abgelaufen (${r.ran.length} von ${job.need} Viertelstunden gelaufen)`}`);
        continue;
      }
      if (r.ran.length !== (job.ran || []).length || r.runningQ !== (job.runningQ === undefined ? null : job.runningQ)) {
        this.jobs.update({ ...job, ran: r.ran, runningQ: r.runningQ });
      }
      out.set(job.id, r);
    }
    return out;
  }

  /** Das Gerät läuft in dieser Viertelstunde (z. B. wegen Überschuss): sie zählt sofort zur Laufzeit des Auftrags, der Rest wird nur noch für die fehlende Zeit eingeplant. */
  _countJobQuarter(id, nowMs) {
    const job = this.jobs && this.jobs.get(id);
    if (!job) return;
    const nowQ = Math.floor(nowMs / 900000) * 900000;
    const ran = job.ran || [];
    const notBefore = Number.isFinite(job.from) ? Math.floor(job.from / 900000) * 900000 : 0;
    if (ran.includes(nowQ) || nowQ < notBefore || nowQ >= job.deadline) return;
    this.jobs.update({ ...job, ran: [...ran, nowQ].sort((a, b) => a - b) });
  }

  /** Der Auftrag lief in dieser Viertelstunde wirklich (zählt, sobald sie zu Ende ist). */
  _markJobRunning(id, nowMs) {
    const job = this.jobs && this.jobs.get(id);
    const nowQ = Math.floor(nowMs / 900000) * 900000;
    if (job && job.runningQ !== nowQ) this.jobs.update({ ...job, runningQ: nowQ });
  }

  /**
   * Geladene Energie seit dem Einstecken bzw. seit der letzten Abfahrt (Leistung x Zeit), für das Laden ohne Ladestand des Autos.
   * Abstecken setzt auf 0, ebenso das Erreichen der Abfahrt, für die geladen wurde.
   */
  _carSessionKwh(i, nowMs, departureAt) {
    if (!i.chargerRead) return this._carSession ? this._carSession.kwh : 0;
    if (!i.chargerConnected) {
      if (this._carSession) {
        this._carSession = null; this._save('carSession', null);
      }
      return 0;
    }
    let s = this._carSession;
    if (!s || (s.dep && nowMs >= s.dep)) s = { kwh: 0, dep: departureAt || null, last: nowMs };
    const dt = s.last === null ? 0 : Math.min(MAX_GAP_MS, Math.max(0, nowMs - s.last));
    s.kwh += ((Number(i.chargerPowerW) || 0) * dt) / 3600000 / 1000;
    s.last = nowMs;
    if (departureAt) s.dep = departureAt;
    this._carSession = s;
    this._save('carSession', { kwh: Math.floor(s.kwh * 2) / 2, dep: s.dep });
    return s.kwh;
  }

  /**
   * Ladestand des Autos, fortgeschrieben. Viele Autos melden ihn nur alle paar Minuten oder seltener: seit der letzten neuen Meldung wird
   * die an der Wallbox gemessene Energie dazugerechnet, damit ein Ziel nicht überladen wird. Ein neuer gemeldeter Wert gilt wieder,
   * Abstecken setzt zurück. null ohne gemeldeten Ladestand.
   */
  _carSocNow(cfg, i, nowMs) {
    const rep = i.carSoc === undefined || i.carSoc === null ? NaN : Number(i.carSoc);
    const cap = cfg.car ? Number(cfg.car.capacityKwh) : 0;
    const estimate = (kwh) => {
      const est = Math.round((rep + ((kwh * CAR_CHARGE_EFFICIENCY) / cap) * 100) * 10) / 10;
      return Math.min(est, Math.max(rep, 99)); // «voll» meldet nur das Auto: ein Ziel von 100 % wird nicht aus der Rechnung erreicht
    };
    let s = this._carCharged;
    if (i.chargerRead && !i.chargerConnected) {
      if (s) { this._carCharged = null; this._save('carCharged', null); }
      if (!Number.isFinite(rep)) return null;
      // Beim Abstecken noch einmal der gerechnete Stand (für den Ladebericht), falls das Auto seither nichts Neues gemeldet hat
      return s && s.soc === rep && cap > 0 ? estimate(s.kwh) : rep;
    }
    if (!Number.isFinite(rep)) return null; // Auto gerade nicht lesbar: die Mitrechnung bleibt für die nächste Meldung stehen
    if (!(cap > 0)) return rep;
    if (!i.chargerRead) return s && s.soc === rep ? estimate(s.kwh) : rep;
    if (!s || s.soc !== rep) s = { soc: rep, kwh: 0, last: nowMs };
    const dt = s.last === null ? 0 : Math.min(MAX_GAP_MS, Math.max(0, nowMs - s.last));
    s.kwh += (Math.max(0, Number(i.chargerPowerW) || 0) * dt) / 3600000 / 1000;
    s.last = nowMs;
    this._carCharged = s;
    this._save('carCharged', { soc: s.soc, kwh: Math.floor(s.kwh * 4) / 4 });
    return estimate(s.kwh);
  }

  /** Ziel des Autos zur nächsten Abfahrt (Kalender oder «Nächste Abfahrt»): Ladestand oder, ohne Ladestand, feste Energie; null ohne beides. */
  _carTarget(cfg, i, nowMs) {
    const fallbackKwh = cfg.car ? Number(cfg.car.fallbackKwh) || 0 : 0;
    if (!cfg.car || (!cfg.car.deviceId && !(fallbackKwh > 0))) return null;
    const reported = cfg.car.deviceId && i.carSoc !== undefined ? i.carSoc : null;
    const soc = cfg.car.deviceId ? this.carSocEst : null;
    const dep = nextDeparture({ schedule: cfg.car.schedule, nowMs, tz: this.tz });
    const chargedKwh = this._carSessionKwh(i, nowMs, dep ? dep.at : null);
    const powerKw = Math.max(1.4, (cfg.charger.maxAmps * cfg.charger.phases * 230) / 1000);
    const slots = this.prices.range(nowMs - 25 * 3600 * 1000, nowMs + 50 * 3600 * 1000); // samt letzter Nacht: Schätzung, solange die Preise von morgen fehlen
    const plugged = i.chargerRead ? !!i.chargerConnected : !!this._carRun; // Wallbox kurz nicht lesbar: der Merker bleibt
    const run = this._carRun && plugged && dep && this._carRun.at === dep.at && this._carRun.soc === dep.soc ? this._carRun : null;
    const r = carPlan({
      schedule: cfg.car.schedule,
      nowMs,
      tz: this.tz,
      soc,
      capacityKwh: cfg.car.capacityKwh,
      powerKw,
      slots,
      pvKwAt: this._pvKwAt(nowMs),
      fallbackKwh,
      chargedKwh,
      efficiency: CAR_CHARGE_EFFICIENCY,
      runningQ: run ? run.q : null,
      runningOff: !!(run && run.off),
    });
    this._carRun = r.wantOn && plugged ? { q: Math.floor(nowMs / 900000) * 900000, at: r.departure.at, soc: r.departure.soc, off: !!(r.off && r.off.today) } : null; // off = Ausnahme an einem ausgeschalteten Tag
    return {
      ...r, soc: reported, socEst: soc !== null && reported !== null && Math.round(soc) > Math.round(reported) ? Math.round(soc) : null, chargedKwh: Math.round(chargedKwh * 10) / 10, connected: !!i.chargerConnected, plan: undefined,
    };
  }

  /**
   * Eingaben und Ergebnis des Planers festhalten, wenn das eigene Szenario mit dem Laden beginnt: Preise, erwartete PV und Hausverbrauch je
   * Viertelstunde der nächsten 36 Stunden. Damit lässt sich offline nachrechnen, warum gerade jetzt geladen wird (die letzten vier bleiben).
   */
  _snapPlan({
    nowMs, soc, dv, cfg, slots, price, pvKwAt, loadKwAt,
  }) {
    try {
      const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
      const end = nowMs + 36 * 3600000;
      const rows = (slots || []).filter((s) => s.end > nowMs && s.start < end)
        .map((s) => [s.start, r2(s.price), typeof pvKwAt === 'function' ? r2(pvKwAt(s.start)) : null, typeof loadKwAt === 'function' ? r2(loadKwAt(s.start)) : null]);
      const snap = {
        at: nowMs,
        soc: r2(soc),
        price: r2(price),
        mode: dv.mode,
        reason: dv.reason,
        target: dv.targetEff === undefined ? null : dv.targetEff,
        cfg: {
          capacityKwh: cfg.capacityKwh, targetSoc: cfg.targetSoc, floorSoc: cfg.floorSoc, chargePowerKw: cfg.chargePowerKw, efficiency: cfg.efficiency, minSpreadRp: cfg.minSpreadRp, bridgeLoadKw: cfg.bridgeLoadKw, reserveMode: cfg.reserveMode,
        },
        rows,
        charge: (dv.chargeSlots || []).map((s) => [s.start, r2(s.price)]),
        schedule: dv.schedule || null,
      };
      this.planSnaps = [snap, ...(Array.isArray(this.planSnaps) ? this.planSnaps : [])].slice(0, 4);
      this._save('ledgerPlans', this.planSnaps);
    } catch (err) {
      this.log(`[EMS] Plan-Schnappschuss: ${err && err.message}`);
    }
  }

  /** Erwartete PV-Leistung (kW) für eine Viertelstunde, oder null ohne frische Prognose. */
  /**
   * Puffer der Batterie-Planung in Prozent: fest (Einstellung) oder automatisch aus dem gemessenen Prognosefehler (Plan-Genauigkeit),
   * bis genug Tage da sind der Standardwert aus den Einstellungen.
   * @returns {{ mode:'auto'|'fixed', pct:number, kwh:number, days:number|null, basis:string|null, measured:boolean }}
   */
  _buffer(b, capacityKwh, nowMs) {
    const cap = capacityKwh > 0 ? capacityKwh : 0;
    const fallback = Number.isFinite(b.bufferPct) ? b.bufferPct : 3;
    const mk = (mode, pct, days, basis, measured) => ({
      mode, pct, kwh: Math.round(((pct / 100) * cap) * 100) / 100, days, basis, measured,
    });
    if (b.bufferMode === 'fixed') return mk('fixed', fallback, null, null, false);
    let est = null;
    try {
      est = this.planAccuracy ? this.planAccuracy.bufferEstimate(nowMs, cap) : null;
    } catch (err) { est = null; }
    if (est) return mk('auto', est.pct, est.days, est.basis, true);
    return mk('auto', fallback, null, null, false);
  }

  _pvKwAt(nowMs) {
    const { pv } = this;
    if (!pv || typeof pv.isStale !== 'function' || pv.isStale(nowMs) || !Array.isArray(pv.slots) || !pv.slots.length) return null;
    const { slots } = pv;
    return (t) => {
      const s = slots.find((x) => t >= x.end - x.h * 3600000 && t < x.end);
      return s ? s.kw : 0;
    };
  }

  /** Zähler von «Sofortladen» speichern: beim Start, danach je 0.2 kWh, und beim Ende löschen. */
  _saveChargeNow() {
    const now = this._cn;
    const last = this._cnSaved;
    if (now ? last && last.at === now.at && now.kwh - last.kwh < 0.2 : last === null) return;
    this._cnSaved = now ? { ...now } : null;
    this._save('chargeNowCount', this._cnSaved);
  }

  /**
   * Sofortladen mit Grenze: geladene Energie seit dem Einschalten mitzählen (Leistung x Zeit) und bei erreichtem Ladestand
   * oder erreichter Energie ausschalten. @returns {boolean} true = Grenze erreicht (in diesem Lauf nicht mehr sofort laden)
   */
  _chargeNowLimit(c, i, nowMs) {
    if (c.chargeNow !== true) {
      this._cn = null; this.chargeNowProgress = null; this._saveChargeNow(); return false;
    }
    // Nach einem Neustart weiterzählen (sonst lädt «bis 10 kWh» nochmals 10 kWh)
    if (!this._cn) {
      const saved = this._cnSaved;
      this._cn = saved && Number.isFinite(saved.kwh) && nowMs - saved.last < CHARGE_NOW_KEEP_MS ? { ...saved } : { at: nowMs, last: nowMs, kwh: 0 };
    }
    const dt = Math.min(MAX_GAP_MS, Math.max(0, nowMs - this._cn.last));
    this._cn.kwh += ((Number(i.chargerPowerW) || 0) * dt) / 3600000 / 1000;
    this._cn.last = nowMs;
    this._saveChargeNow();
    const lim = c.chargeNowLimit || { kind: 'none' };
    const soc = this.carSocEst; // fortgeschrieben: «bis X %» stoppt auch, wenn das Auto selten meldet
    this.chargeNowProgress = {
      since: this._cn.at, kwh: Math.round(this._cn.kwh * 10) / 10, soc, limit: lim,
    };
    let reason = null;
    if (lim.kind === 'soc' && soc !== null && soc >= lim.value) reason = `Ladestand ${lim.value} % erreicht`;
    if (lim.kind === 'kwh' && this._cn.kwh >= lim.value) reason = `${lim.value} kWh geladen`;
    if (!reason) return false;
    this._cn = null;
    this._saveChargeNow();
    if (this.onChargeNowOff) {
      try {
        this.onChargeNowOff(reason);
      } catch (err) {
        this.log(`[EMS] Sofortladen aus: ${err && err.message}`);
      }
    }
    return true;
  }

  async _runCharger(cfg, i, gate, nowMs, job = null, car = null) {
    let c = cfg.charger;
    // Sofortladen ist für einen Ladevorgang gedacht: beim Abstecken wieder aus (abschaltbar)
    if (c.chargeNow === true && c.chargeNowAutoOff !== false && this._wasConnected === true && i.chargerRead && i.chargerConnected === false && this.onChargeNowOff) {
      try {
        this.onChargeNowOff('Auto abgesteckt');
      } catch (err) {
        this.log(`[EMS] Sofortladen aus: ${err && err.message}`);
      }
      c = { ...c, chargeNow: false };
    }
    if (this._chargeNowLimit(c, i, nowMs)) c = { ...c, chargeNow: false };
    if (i.chargerRead) this._wasConnected = !!i.chargerConnected;
    const live = c.live === true && cfg.silent !== true && !!this.actuators;
    const stepUp = cfg.evStepUpSoc;
    const carWants = !!(car && car.wantOn && i.chargerConnected);
    const jobWants = !!(job && job.wantOn) || carWants;
    const chargeNow = c.chargeNow === true || jobWants;
    // Hausanschluss: Grenze für die Phasen, auf denen geladen wird bzw. werden soll. Nach einem Stopp mangels Strom erst wieder, wenn genug frei ist.
    const led = (this.chargerSt.currentAmps ?? 0) > 0;
    const cap3 = this._fuseCapFor(3);
    const allow3ph = cap3 === null || cap3 >= c.minAmps;
    let nextPhases = c.phases;
    if (c.phaseSwitch) {
      if (chargeNow) nextPhases = led && this.chargerSt.currentPhases === 1 && !allow3ph ? 1 : 3;
      else nextPhases = led ? (this.chargerSt.currentPhases || c.phases) : 1;
    }
    const nextCap = this._fuseCapFor(nextPhases);
    const fuseHold = this.fuseLive === true && stepChargerHold({
      st: this.fuseSt, stopped: false, cap: nextCap, minAmps: c.minAmps, maxAmps: c.maxAmps, nowMs, holdMs: cfg.fuse.restoreMin * 60000,
    });
    const capFor = (phases) => (fuseHold && !led ? 0 : this._fuseCapFor(phases));
    const charger = {
      id: c.id,
      connected: i.chargerConnected,
      powerW: i.chargerPowerW ?? 0,
      rawPowerW: i.chargerPowerW,
      maxAmps: nextCap !== null ? Math.min(c.maxAmps, Math.max(c.minAmps, nextCap)) : c.maxAmps,
      allow3ph,
      minAmps: c.minAmps,
      phases: c.phases,
      measuredPhases: i.chargerPhases || null,
      phaseSwitch: c.phaseSwitch,
      stepHoldMs: c.stepHoldS * 1000,
      stepDownHoldMs: c.stepDownHoldS * 1000,
      batFullTopUp: stepUp > 0,
      batFullOnPct: stepUp || CC.BAT_FULL_ON_PCT,
      batFullOffPct: Math.max(0, (stepUp || CC.BAT_FULL_ON_PCT) - CC.BAT_FULL_GAP_PCT),
    };
    const env = {
      gridW: i.gridW,
      pvW: i.pvW,
      houseW: i.houseW,
      battery: { soc: i.batterySoc, powerW: this._batteryBudgetW(i) },
      hasBattery: !!cfg.battery.deviceId,
      share: this._shareNow || cfg.share,
      chargeNow,
      forecastGateBlocks: gate.blocked,
      // Mit Hausanschluss-Schutz gilt dessen Grenze (3 Phasen), sonst der feste Wert
      gridImportLimitKw: cfg.fuse && cfg.fuse.enabled ? (3 * 230 * limitA(cfg.fuse)) / 1000 : cfg.gridImportLimitKw,
      gridCommittedW: Math.max(0, i.gridW || 0),
      chargerPhases: i.chargerPhases,
      carSoc: this.carSocEst ?? i.carSoc, // ein fast volles Auto, das nichts mehr zieht, ist kein Fehler
    };

    let res;
    let executed = [];
    const notChosen = !cfg.devices.meter.id || !c.id;
    if (notChosen || i.gridW === null || !i.chargerRead) {
      // Zähler gewählt, nur keine Wallbox: das ist kein Fehler (Haushalt ohne E-Auto)
      const noCharger = notChosen && !!cfg.devices.meter.id;
      const text = noCharger ? 'Wallbox noch nicht gewählt' : notChosen ? 'Geräte noch nicht gewählt (Einstellungen)' : (i.gridW === null ? 'Netzzähler nicht lesbar' : 'Wallbox nicht lesbar');
      res = {
        mode: noCharger ? 'idle' : 'error', text, allocatedW: 0, commands: [],
      };
      // Fehlerfall live: nicht blind weiterladen. Nach 60 s auf Mindeststrom, nach 5 min Stopp (nur selbst gestartetes Laden).
      const stored = this._chargerSent === undefined ? this._load('chargerSent', null) : this._chargerSent;
      // Nur für dieselbe Wallbox (ältere Einträge ohne ID gelten weiter)
      const sent = stored && (!stored.id || stored.id === c.id) ? stored : null;
      // Nur die Wallbox ist ausgefallen: Befehle kämen kaum an. Ein laufendes Laden bleibt 30 Minuten unberührt, erst dann greift der Notfallschutz.
      if (i.chargerAway === true) {
        if (this._chargerAwaySince === null) this._chargerAwaySince = nowMs;
      } else this._chargerAwaySince = null;
      const waiting = !notChosen && i.gridW !== null && this._chargerAwaySince !== null && nowMs - this._chargerAwaySince < CHARGER_AWAY_MS;
      if (waiting) this._blindSince = null;
      else if (!notChosen && live && (this.chargerWarm || sent)) {
        if (!this._blindSince) this._blindSince = nowMs;
        // Nach einem Neustart weiss nur der Speicher, dass die App selbst geladen hat
        if (sent && (this.chargerSt.currentAmps === null || this.chargerSt.currentAmps === undefined)) {
          this.chargerSt.currentAmps = sent.amps; this.chargerSt.currentPhases = sent.phases;
        }
        const fs = failSafe({
          st: this.chargerSt, blindMs: nowMs - this._blindSince, minAmps: c.minAmps, phases: c.phases, forced: chargeNow, now: nowMs,
        });
        if (fs.note) res.text = `${text} - ${fs.note}`;
        res.commands = fs.commands;
      }
      // Der Hausanschluss-Schutz geht vor: auch ohne Netzzähler (er misst die Phasen vielleicht mit einem anderen Gerät) drosseln oder stoppen
      if (live && c.id) {
        const capped = applyFuseCap({
          st: this.chargerSt, commands: res.commands, capAmps: this._fuseCapFor(this.chargerSt.currentPhases || c.phases), minAmps: c.minAmps, phases: c.phases, now: nowMs,
        });
        let { note } = capped;
        res.commands = capped.commands;
        if (this._fuseStopNow && !res.commands.some((x) => x.type === 'stop')) {
          res.commands = [{ type: 'stop' }]; note = 'Hausanschluss: gestoppt';
          this.chargerSt.fuseStopAt = nowMs;
        }
        if (note) res.text = `${res.text} - ${note}`;
        res.commands = this._withSetRetry(res.commands, c, i, nowMs);
        if (res.commands.length) executed = await this._execCharger(c.id, res.commands, nowMs, i.chargerPowerW);
      }
      this._fuseStopNow = false;
    } else {
      this._blindSince = null;
      this._chargerAwaySince = null;
      // Das selbst gestartete Laden ist vorbei: kein Auto mehr, andere Wallbox, oder seit dem letzten eigenen Befehl
      // 10 Minuten ohne Ladeleistung (Auto voll, Wallbox hat selbst beendet). Sonst würde der Notfallschutz nach einem
      // Neustart ein später von Hand gestartetes Laden drosseln und stoppen.
      if (this._chargerSent === undefined) this._chargerSent = this._load('chargerSent', null);
      const sentNow = this._chargerSent;
      const idle = !!sentNow && Number.isFinite(i.chargerPowerW) && i.chargerPowerW < 100;
      this._chargerIdleSince = idle ? (this._chargerIdleSince || nowMs) : null;
      if (sentNow && (i.chargerConnected === false || (sentNow.id && sentNow.id !== c.id)
        || (idle && nowMs - this._chargerIdleSince >= CHARGER_SENT_IDLE_MS))) {
        this._noteChargerSent({ type: 'stop' });
      }
      // Erster Lauf nach dem Start (oder nach dem Umschalten auf live): nur den Ist-Zustand übernehmen.
      const observeOnly = !live || !this.chargerWarm;
      const before = { ...this.chargerSt };
      res = evaluateCharger({
        charger, st: this.chargerSt, env, now: nowMs, shadow: observeOnly,
      });
      const capNow = capFor(this.chargerSt.currentPhases || nextPhases);
      const capped = applyFuseCap({
        st: this.chargerSt, commands: res.commands, capAmps: capNow, minAmps: c.minAmps, phases: c.phases, now: nowMs, before: observeOnly ? null : before,
        drawing: !observeOnly && (i.chargerPowerW || 0) >= CC.CHARGER_LIVE_W,
        own: !!this._chargerSent, // der letzte eigene Befehl war «laden»: ein Stopp danach ist nicht angekommen
      });
      let fuseNote = capped.note;
      if (capped.note) {
        res.commands = capped.commands;
        // Lief es und wurde es mangels freiem Strom gestoppt: nicht gleich wieder starten
        if (this.fuseLive === true && !observeOnly && led && capped.commands.some((x) => x.type === 'stop')) {
          stepChargerHold({ st: this.fuseSt, stopped: true });
        } else if (fuseHold && !led && nextCap !== null && nextCap >= c.minAmps) fuseNote = 'Hausanschluss: wartet, bis genug Strom frei ist';
      } else if (capNow !== null && capNow < c.maxAmps
        && this.chargerSt.currentAmps !== null && this.chargerSt.currentAmps !== undefined && this.chargerSt.currentAmps >= Math.max(c.minAmps, capNow)) {
        fuseNote = `Hausanschluss: auf ${this.chargerSt.currentAmps} A begrenzt`;
      }
      if (this._fuseStopNow && !observeOnly && !res.commands.some((x) => x.type === 'stop')) {
        res.commands = [{ type: 'stop' }];
        this.chargerSt.fuseStopAt = nowMs;
        fuseNote = 'Hausanschluss: gestoppt';
      }
      this._fuseStopNow = false;
      if (fuseNote) res.text = res.text ? `${res.text} - ${fuseNote}` : fuseNote;
      if (live) {
        // Beobachtungslauf: Befehle verwerfen UND den Zustand zurücksetzen, sonst glaubt der Planer,
        // er hätte sie gesendet (und würde sie im nächsten Lauf nicht mehr senden).
        if (observeOnly) {
          this.chargerSt = makeChargerState(); res.commands = [];
          this._setFail = null; this._setOk = null;
        }
        this.chargerWarm = true;
        if (!observeOnly) {
          res.commands = this._withSetRetry(res.commands, c, i, nowMs, res.budgetW);
          executed = await this._execCharger(c.id, res.commands, nowMs, i.chargerPowerW);
          if (this._openSet(c, i, nowMs)) res.text = res.text ? `${res.text} - Befehl fehlgeschlagen, wird wiederholt` : 'Befehl fehlgeschlagen, wird wiederholt';
          if (!res.commands.length) executed = executed.concat(await this._runPlugLock(c, i, nowMs, chargeNow, res));
        }
      } else {
        this.chargerWarm = false;
      }
    }

    if (jobWants && res.mode === 'instant_ev') {
      res.text = `${carWants ? car.reason : 'Auftrag: günstige Viertelstunde'}${res.text ? ` (${res.text})` : ''}`;
      if (job && job.wantOn && i.chargerConnected && (!live || (i.chargerPowerW || 0) > 100)) this._markJobRunning('charger', nowMs);
    }
    this.chargerCommands = res.commands;
    this.chargerCurrent = {
      at: nowMs,
      live,
      mine: { mode: res.mode, reason: res.text },
      commands: res.commands,
      executed,
      warning: res.warning || null,
      connected: i.chargerConnected,
      state: i.chargerState,
      chargerPowerW: i.chargerPowerW,
      chargerPhases: i.chargerPhases || null,
      gridW: i.gridW,
      pvW: i.pvW,
      pvMissing: i.pvMissing === true,
      houseW: i.houseW,
      batterySoc: i.batterySoc,
      batteryW: i.batteryW,
      carSoc: i.carSoc === undefined ? null : i.carSoc,
      budgetW: res.budgetW ?? null,
      gate,
      targetAmps: this.chargerSt.currentAmps,
      rest: res.rest === true,
      releasedW: this._releasedW(cfg, i),
      fuseCapAmps: this.fuseCapAmps,
      chargeNow: this.chargeNowProgress || null,
    };
    if (this.chargerLog) {
      this.chargerLog.record({
        nowMs, soc: i.batterySoc, price: null, mine: { mode: res.mode, reason: res.text }, connected: typeof i.chargerConnected === 'boolean' ? i.chargerConnected : null, live,
      });
    }
    return !!(i.chargerConnected || chargeNow);
  }

  /**
   * Einstellung «Beim Einstecken nicht von selbst laden»: Ist kein Auto angesteckt und die Wallbox trotzdem freigegeben, einmal «Laden stoppen».
   * Ausgeschaltet: eine eigene Sperre wieder aufheben.
   */
  async _runPlugLock(c, i, nowMs, chargeNow, res) {
    const st = this.plugLockSt;
    const before = st.locked;
    const step = stepPlugLock({
      st, on: c.plugLock === true, chargerId: c.id, connected: i.chargerConnected, stateKnown: !!i.chargerState, allowed: i.chargerAllowed, powerW: i.chargerPowerW, chargeNow, nowMs,
    });
    let done = [];
    if (step.cmd) {
      done = await this._execCharger(c.id, [{ type: step.cmd }], nowMs);
      if (done.every((x) => x.ok)) st.locked = step.cmd === 'stop' ? c.id : null;
    }
    if (step.warn) res.warning = WARN_LOCK;
    if (st.locked && i.chargerAllowed === false) res.text = res.text ? `${res.text} · Wallbox gesperrt` : 'Wallbox gesperrt';
    if (st.locked !== before) this._save('plugLock', st.locked);
    return done;
  }

  /** Batterieleistung für den Überschuss: bei ausgefallener Batterie 0 (nichts aus der Batterie beanspruchen), sonst der Messwert. */
  _batteryBudgetW(i) {
    return i.batteryHeld === true ? 0 : i.batteryW;
  }

  /** Freigegebener Überschuss: gemessener Export plus der Anteil, den die Batterie-Rampe den Geräten überlässt. */
  _releasedW(cfg, i) {
    if (i.gridW === null || i.gridW === undefined) return null;
    const share = shareBudgetW(this._shareNow || cfg.share, i.batterySoc, i.pvW, i.gridW, this._batteryBudgetW(i));
    const eff = i.gridW - (share !== null && share > 0 ? share : 0);
    return Math.max(0, Math.round(-eff));
  }

  _noteChargerSent(cmd, chargerId = null, nowMs = Date.now()) {
    this._chargerIdleSince = null; // nach jedem eigenen Befehl neu zählen
    if (cmd.type === 'stop') this._chargerSent = null;
    else if (cmd.type === 'set') this._chargerSent = { id: chargerId, amps: cmd.amps, phases: cmd.phases, at: nowMs };
    else return;
    this._save('chargerSent', this._chargerSent);
  }

  /**
   * Steht noch ein gescheitertes «Strom einstellen» aus? Nur, solange das Auto mit einer erreichbaren Wallbox lädt.
   * - Hausanschluss überlastet und die Wallbox gedrosselt (`urgent`): immer, egal was die Ladeleistung vermuten lässt (ein einphasiges Auto
   *   zieht auch mit zu hohem Strom weniger Leistung, als die Planung für drei Phasen rechnet).
   * - Zieht die Wallbox mehr oder weniger als geplant: ja (`up`: der Befehl könnte den Strom erhöhen).
   * Steht die Leistung zwei Minuten nach dem Befehl auf dem geplanten Wert, kam er doch an. Vorher nicht: er kann verspätet wirken. Lag sie
   * schon beim Senden dort (`blind`: das Auto zog von sich aus so wenig), beweist das nichts: dann bleibt der Fehler still vorgemerkt (`seen`) und
   * zählt nur noch, wenn die Wallbox später mehr zieht als geplant.
   */
  _openSet(c, i, nowMs) {
    const { currentAmps, currentPhases } = this.chargerSt;
    if (!this._setFail) return null;
    if (!(currentAmps > 0) || this._setFail.id !== c.id) {
      this._setFail = null; return null;
    }
    const w = i.chargerPowerW;
    const known = Number.isFinite(w);
    if (i.chargerRead !== true || i.chargerConnected === false || (known && w < CC.CHARGER_LIVE_W)) return null;
    const phases = currentPhases || c.phases;
    const cmd = { type: 'set', amps: currentAmps, phases };
    const cap = this._fuseCapFor(phases);
    if (this.fuseLive === true && this.fuseCurrent && this.fuseCurrent.over === true && cap !== null && currentAmps <= cap) return { cmd, up: false, urgent: true };
    const want = currentAmps * phases * 230;
    const had = this._setOk ? this._setOk.amps * this._setOk.phases * 230 : null;
    const tol = phases * 115; // ein halbes Ampere je Phase
    if (!known) return { cmd, up: had !== null && want > had, urgent: false };
    if (w > want + tol) return { cmd, up: false, urgent: false };
    if (w >= want - tol) {
      if (nowMs - this._setFail.at >= SET_ARRIVED_MS) {
        if (this._setFail.blind) this._setFail.seen = true;
        else {
          this._setFail = null; this._setOk = { amps: currentAmps, phases };
        }
      }
      return null;
    }
    return this._setFail.seen ? null : { cmd, up: true, urgent: false };
  }

  /**
   * Ging das letzte «Strom einstellen» nicht durch, lädt die Wallbox mit dem alten Strom weiter, während die Planung schon mit dem neuen rechnet.
   * Darum nochmals senden (ausser es kommt ohnehin ein neuer Wert oder ein Stopp): bei Überlast am Hausanschluss in jedem Lauf, bis die Grenze
   * eingehalten ist, sonst nach 1, 2 und dann alle 5 Minuten. Mehr Strom nur mit lesbarem Zähler und wenn die Planung nicht gerade senken will.
   */
  _withSetRetry(commands, c, i, nowMs, budgetW = null) {
    if (!this._setFail || commands.some((x) => x.type === 'set' || x.type === 'stop')) return commands;
    const open = this._openSet(c, i, nowMs);
    if (!open) return commands;
    const { cmd, up, urgent } = open;
    const ok = this._setOk;
    if (up && (!Number.isFinite(i.gridW) || this.chargerSt.pendingDownSince)) return commands;
    if (up && ok && cmd.amps * cmd.phases > ok.amps * ok.phases && Number.isFinite(budgetW) && cmd.amps * cmd.phases * 230 > budgetW + cmd.phases * 230) {
      // Der Überschuss reicht nicht mehr für den höheren Strom: die Planung rechnet wieder mit dem, was die Wallbox wirklich tut.
      // Der Fehler bleibt vorgemerkt: wirkt der höhere Strom verspätet doch noch, wird der tiefere gesendet.
      this.chargerSt.currentAmps = ok.amps; this.chargerSt.currentPhases = ok.phases;
      this._setFail = {
        ...this._setFail, ...ok, n: 1, blind: false,
      };
      return commands;
    }
    const { n, at } = this._setFail;
    const pause = up && n > 5 ? SET_UP_RETRY_MS : SET_RETRY_MS[Math.min(n, SET_RETRY_MS.length) - 1];
    if (!urgent && nowMs - at < pause) return commands;
    return [...commands, cmd];
  }

  /** Gescheitertes «Strom einstellen» merken; ein anderer Wert beginnt wieder bei der kürzesten Pause. */
  _noteSetFail(id, { amps, phases = null }, at, powerW = null) {
    const np = phases || 3;
    // Nur wenn das Auto beim Senden sichtbar etwas anderes zog, lässt sich an der Leistung ablesen, ob der Befehl doch noch ankam
    const blind = !Number.isFinite(powerW) || powerW < CC.CHARGER_LIVE_W || Math.abs(powerW - amps * np * 230) <= np * 115;
    const f = this._setFail;
    const same = !!f && f.id === id && f.amps === amps && f.phases === phases;
    this._setFail = {
      id, amps, phases, n: same ? f.n + 1 : 1, at, blind,
    };
  }

  async _execCharger(chargerId, commands, nowMs = Date.now(), powerW = null) {
    const done = [];
    const set = commands.find((x) => x.type === 'set');
    const timeoutMs = this.fuseLive === true && this.fuseCurrent && this.fuseCurrent.over === true ? CHARGER_OVER_TIMEOUT_MS : undefined;
    for (const cmd of commands) {
      try {
        const r = await this.actuators.charger(chargerId, cmd, { live: true, timeoutMs });
        done.push({ ...r, ok: true });
        // Gestartet zählt schon als selbst geführtes Laden, auch wenn das Einstellen danach scheitert: sonst stoppt es bei der Freigabe niemand
        this._noteChargerSent(cmd.type === 'start' && set ? set : cmd, chargerId, nowMs);
        if (cmd.type !== 'start') {
          this._setFail = null;
          this._setOk = cmd.type === 'set' ? { amps: cmd.amps, phases: cmd.phases || 3 } : null;
        }
        this._cmdOk(cmd.type === 'stop' ? 'charger:' : `charger:${cmd.type}`);
        this.log(`[EMS] Wallbox: ${JSON.stringify(r)}`);
      } catch (err) {
        done.push({ cmd: cmd.type, ok: false, error: err && err.message });
        if (cmd.type === 'set') this._noteSetFail(chargerId, cmd, nowMs, powerW);
        this.log(`[EMS] Wallbox-Befehl ${cmd.type} fehlgeschlagen: ${err && err.message}`);
        this._cmdFail(`charger:${cmd.type}`, { kind: 'car', code: `fail.charger_${['start', 'stop'].includes(cmd.type) ? cmd.type : 'set'}` }, err);
      }
    }
    return done;
  }

  async _runConsumers(cfg, i, gate, nowMs, jobStates = new Map()) {
    const list = cfg.consumers.filter((c) => c.enabled);
    const result = [];
    if (!list.length) {
      this.consumerCurrent = []; return false;
    }
    const sensorIds = [
      ...list.filter((c) => c.humidity && c.humidity.enabled).map((c) => c.humidity.sensorId),
      ...list.filter((c) => c.accu && c.accu.enabled).map((c) => c.accu.sensorId),
    ];
    const deviceIds = list.filter((c) => c.controlKind !== 'flow').map((c) => c.id);
    const actual = await this.inputs.consumerStates([...new Set([...deviceIds, ...sensorIds])]);
    let changed = false;
    // Zustand VOR diesem Lauf: ein niedrig priorisierter, noch laufender Verbraucher haelt einen hoeheren am Laufen, bis er selbst aus ist
    const onBefore = new Map(list.map((x) => [x.id, !!(this.consumerStates.get(x.id) && this.consumerStates.get(x.id).isOn)]));
    for (const c of list) {
      let st = this.consumerStates.get(c.id);
      if (!st) {
        st = makeConsumerState(); this.consumerStates.set(c.id, st);
      }
      // Flow-gesteuerte Verbraucher haben kein Gerät: Ist-Zustand unbekannt, gerechnet wird mit der angegebenen Leistung
      const viaFlow = c.controlKind === 'flow';
      const a = viaFlow
        ? {
          actualOn: null, powerW: st.isOn && c.assumedW > 0 ? c.assumedW : null, available: true, values: {},
        }
        : (actual.get(c.id) || { actualOn: null, powerW: null, available: false });
      const live = c.live === true && cfg.silent !== true && !!this.actuators;
      // Schalter gewechselt (Trockenlauf <-> live): der simulierte Zustand passt nicht mehr zum Gerät.
      if (st.liveSeen !== undefined && st.liveSeen !== live) {
        st = makeConsumerState();
        this.consumerStates.set(c.id, st);
      }
      st.liveSeen = live;
      if (!live) st.byApp = false;
      if (this._fuseShed(c.id, live)) {
        // Die Mindest-Pause beginnt erst mit der Freigabe; ein verlangter Programmstart verfällt, statt später unbemerkt zu beginnen
        if (st.isOn) changed = true;
        Object.assign(st, {
          isOn: false, startedAt: null, stoppedAt: nowMs, okSince: null, badSince: null, accuOnSince: null, byApp: false,
        });
        if (this._forceProgram) this._forceProgram.delete(c.id);
        result.push({
          id: c.id, name: c.name, mode: c.mode, wantOn: false, isOn: false, live, reason: 'Hausanschluss: ausgeschaltet', actualOn: a.actualOn,
        });
        continue;
      }
      if (c.mode === 'program') {
        // Nicht wie unten per allgemeinem "nicht erreichbar" abbrechen: Cloud-Geräte (z. B. ein Geschirrspüler via
        // Hersteller-App) melden sich oft als "nicht verfügbar", solange sie nicht gerade aktiv senden - das ist
        // normal, kein Fehler. decideProgram behandelt fehlende Werte schon selbst (liest sie als "unbekannt").
        // Sonst würde auch die Automatik (st.programArmed) nie sichtbar/schaltbar sein, wenn das Gerät gerade
        // offline ist.
        const pr = await this._runProgram(c, st, a, live, viaFlow, i, nowMs);
        result.push(pr.row);
        if (pr.changed) changed = true;
        if (pr.changed && pr.row && pr.row.isOn) this._lastConsumerStartAt = nowMs;
        continue;
      }
      if (!a.available) {
        result.push({
          id: c.id, name: c.name, mode: c.mode, wantOn: st.isOn, isOn: st.isOn, live, reason: 'Gerät nicht erreichbar', actualOn: null,
        });
        continue;
      }
      // Überlast am Hausanschluss: nichts Neues einschalten, auch keinen Auftrag oder Notlauf
      if (!st.isOn && a.actualOn !== true && this._fuseOver(live)) {
        st.okSince = null;
        result.push({
          id: c.id, name: c.name, mode: c.mode, wantOn: false, isOn: false, live, reason: 'Hausanschluss überlastet: kein Start', actualOn: a.actualOn,
        });
        continue;
      }
      // Eine Minute nach dem gescheiterten «ein» noch aus: der Befehl kam nicht an. Läuft es später, hat es jemand von Hand eingeschaltet.
      if (Number.isFinite(st.onTriedAt) && a.actualOn === false && nowMs - st.onTriedAt >= LATE_OFF_SEEN_MS) {
        st.onTriedAt = null; changed = true;
      }
      // «Ein» ist gescheitert (z. B. Zeitüberschreitung), das Gerät läuft aber: der Befehl kam an. Es gehört der App, sonst gälte es als von
      // Hand eingeschaltet und liefe ohne Akku-Grenze und ohne Höchstdauer weiter.
      if (live && !st.isOn && st.externalOn !== true && a.actualOn === true && Number.isFinite(st.onTriedAt) && nowMs - st.onTriedAt < LATE_ON_MS) {
        Object.assign(st, {
          isOn: true, byApp: true, startedAt: st.onTriedAt, okSince: null, badSince: null, accuOnSince: st.onTriedAt, onTriedAt: null,
        });
        changed = true;
        this._cmdOk(`consumer:${c.id}`);
        this._noteConsumerEvent({
          ts: nowMs, id: c.id, name: c.name, cmd: 'on', live, reason: 'eingeschaltet, Bestätigung kam verspätet', soc: i.batterySoc,
        });
      }
      const before = st.isOn;
      const snap = {
        isOn: st.isOn, startedAt: st.startedAt, stoppedAt: st.stoppedAt, okSince: st.okSince, badSince: st.badSince,
      };
      // Von Hand ausgeschaltet: gehört nicht mehr der App
      if (live && a.actualOn === false) st.byApp = false;
      // Priorität bei Überschuss = Reihenfolge der Liste: oben startet zuerst und geht zuletzt aus
      const surplusMode = c.mode === 'surplus';
      const holdStart = surplusMode && nowMs - this._lastConsumerStartAt < START_SETTLE_MS;
      let holdStop = false;
      if (surplusMode && st.isOn) {
        const lowerOn = list.slice(list.indexOf(c) + 1).some((x) => x.mode === 'surplus' && x.enabled && onBefore.get(x.id));
        if (lowerOn) {
          if (!st.holdStopSince) st.holdStopSince = nowMs;
          holdStop = nowMs - st.holdStopSince < HOLD_STOP_MAX_MS;
        } else st.holdStopSince = null;
      } else st.holdStopSince = null;
      const r = evaluateConsumer({
        cfg: c,
        st,
        env: {
          soc: i.batterySoc,
          gridW: i.gridW,
          batteryW: i.batteryW,
          pvW: i.pvW,
          share: this._shareNow || cfg.share,
          hasBattery: !!cfg.battery.deviceId,
          forecastGateBlocks: gate.blocked,
          // Trockenlauf: das Gerät wird nicht geschaltet, also zählt sein Ist-Zustand nicht (sonst Scheinwechsel).
          holdStart,
          holdStop,
          actualOn: live ? a.actualOn : null,
          powerW: live ? a.powerW : null,
          powerUnknown: live && !Number.isFinite(a.powerW),
          humidity: this._humidity(c, actual),
          humidityBlock: this._humidityBlock(c, st, this._humidity(c, actual), nowMs),
          accu: this._accu(c, actual),
          job: jobStates.get(c.id) && jobStates.get(c.id).wantOn ? { wantOn: true, reason: 'Auftrag: günstige Viertelstunde' } : null,
        },
        now: nowMs,
      });
      // Sicherheits-Stopp (Akku-Höchstdauer) merken, solange die Sperre gilt: das ist ein Hinweis, den der Nutzer bekommen soll
      if (r.safetyStop) this.safetyStops.set(c.id, `${c.name}: ${r.reason}`);
      else if (!st.accuFull || !(c.accu && c.accu.enabled)) this.safetyStops.delete(c.id);
      const executed = [];
      for (const cmd of r.commands) {
        changed = true;
        try {
          const out = await this.actuators.consumer(c.id, cmd.type === 'on', { live, command: viaFlow ? `consumer.${c.id}.${cmd.type === 'on' ? 'on' : 'off'}` : null, name: c.name });
          executed.push({ ...out, ok: true });
          if (live) { st.byApp = cmd.type === 'on'; st.onTriedAt = null; changed = true; }
          this._cmdOk(`consumer:${c.id}`);
          this._noteConsumerEvent({
            ts: nowMs, id: c.id, name: c.name, cmd: cmd.type, live, reason: r.reason, soc: i.batterySoc,
          });
        } catch (err) {
          executed.push({ cmd: cmd.type, ok: false, error: err && err.message });
          this.log(`[EMS] ${c.name}: Befehl ${cmd.type} fehlgeschlagen: ${err && err.message}`);
          // Nicht so tun, als wäre geschaltet: sonst gilt ein Gerät nach einem fehlgeschlagenen «aus» als von Hand eingeschaltet und läuft
          // unbegrenzt weiter. Zustand zurück, im nächsten Lauf wird der Befehl wiederholt.
          if (live) Object.assign(st, snap, { isOn: before });
          if (live && cmd.type === 'on') st.onTriedAt = nowMs;
          // Nicht geschaltet: kein «ein»/«aus» im Protokoll und kein Auslöser «Verbraucher geschaltet», sondern ein Fehler
          this._cmdFail(`consumer:${c.id}:${cmd.type}`, {
            kind: 'cons', code: cmd.type === 'on' ? 'fail.on' : 'fail.off', id: c.id, name: c.name,
          }, err);
        }
      }
      if (jobStates.get(c.id) && jobStates.get(c.id).wantOn && st.isOn) this._markJobRunning(c.id, nowMs);
      else if (jobStates.get(c.id) && st.isOn) this._countJobQuarter(c.id, nowMs); // läuft aus anderem Grund (z. B. Überschuss): zählt zur Mindestlaufzeit
      if (before !== st.isOn) changed = true;
      if (!before && st.isOn) this._lastConsumerStartAt = nowMs;
      if ((st.forceUntil || null) !== (st.savedForce || null)) {
        st.savedForce = st.forceUntil || null; changed = true;
      }
      // Akku-Zustand geändert (Sperre, Ladebeginn, eingefrorener Ladestand): speichern, damit er einen Neustart übersteht
      const accuSig = `${st.accuFull ? 1 : 0}|${st.accuLow ? 1 : 0}|${st.accuLockedAt}|${st.accuOnSince}|${st.accuStartV}|${st.accuStale ? `${st.accuStale.v}@${st.accuStale.at}` : ''}`;
      if (accuSig !== st.savedAccu) {
        st.savedAccu = accuSig; changed = true;
      }
      // Läuft ein Akku-Gerät (z. B. eBike), steht dazu, wann spätestens der Sicherheits-Stopp greift
      let reason = r.reason;
      if (st.isOn && c.accu && c.accu.enabled && c.accu.maxRunMin > 0 && Number.isFinite(st.accuOnSince)) {
        reason += ` · Sicherheits-Stopp um ${this._hm(st.accuOnSince + c.accu.maxRunMin * 60000)}`;
      }
      result.push({
        id: c.id, name: c.name, mode: c.mode, wantOn: r.wantOn, isOn: st.isOn, live, reason, actualOn: a.actualOn, executed,
      });
    }
    for (const id of [...this.safetyStops.keys()]) if (!list.some((x) => x.id === id)) this.safetyStops.delete(id);
    this.consumerCurrent = result;
    if (changed) this._saveConsumerStates();
    return true;
  }

  /**
   * Verbraucher-Typ «Programm starten» (mode === 'program'): ein Start-Befehl statt Dauerschalten, siehe
   * lib/ems/planner/program.js. Läuft ausserhalb von evaluateConsumer, weil es kein Ein/Aus kennt.
   */
  async _runProgram(c, st, a, live, viaFlow, i, nowMs) {
    const p = c.program;
    const remoteValue = p.remoteCapability && !viaFlow ? (a.raw ? a.raw[p.remoteCapability] : undefined) : undefined;
    const doorValue = p.doorCapability && !viaFlow ? (a.raw ? a.raw[p.doorCapability] : undefined) : undefined;
    const stateValue = p.stateCapability && !viaFlow ? (a.raw ? a.raw[p.stateCapability] : undefined) : undefined;
    const dischargeW = Number.isFinite(i.batteryW) ? Math.max(0, -i.batteryW) : 0;
    const chargingW = Number.isFinite(i.batteryW) ? Math.max(0, i.batteryW) : 0;
    // Ohne Netzmessung unbekannt (sonst gälte die Batterieladung aus dem Netz als PV-Überschuss)
    const exportW = Number.isFinite(i.gridW) ? -i.gridW - dischargeW + chargingW : null;
    const before = st.programStartedAt;
    const armedBefore = {
      programArmed: st.programArmed, armedAt: st.armedAt, armWaitH: st.armWaitH, startAt: st.startAt,
    };
    const forceNow = !!(this._forceProgram && this._forceProgram.has(c.id));
    if (forceNow) this._forceProgram.delete(c.id);
    let r = decideProgram({
      cfg: p,
      st,
      remoteValue: remoteValue === undefined ? null : remoteValue,
      doorValue: doorValue === undefined ? null : doorValue,
      stateValue: stateValue === undefined ? null : stateValue,
      exportW,
      slots: this.prices.getSlots(nowMs),
      nowMs,
      tz: this.tz,
      forceNow,
      deviceAvailable: viaFlow ? true : a.available !== false,
    });
    // Fernbedienung und Tür als eigene Anzeige (unabhängig davon, welche Voraussetzung die Entscheidung zuerst abweist)
    const check = (cap, v, okValue) => (cap && !viaFlow ? { value: v === undefined || v === null ? null : String(v), ok: v === undefined || v === null ? null : String(v).trim().toLowerCase() === String(okValue).trim().toLowerCase() } : null);
    const remote = check(p.remoteCapability, remoteValue, p.remoteOkValue);
    const door = check(p.doorCapability, doorValue, p.doorOkValue);
    const executed = [];
    if (r.disarmed && !r.start) {
      this.log(`[EMS] ${c.name}: ${r.reason}`);
      if (this.onProgramExpired) {
        try {
          this.onProgramExpired({ name: c.name, reason: r.reason });
        } catch (err) {
          this.log(`[EMS] Ereignis-Rückruf: ${err && err.message}`);
        }
      }
    }
    // Nach einem Fehlschlag kurz warten, bevor die Automatik es nochmals versucht (von Hand geht sofort)
    const undo = () => { st.programStartedAt = before; Object.assign(st, armedBefore); };
    if (r.start && this._fuseOver(live)) {
      undo();
      r = { ...r, start: false, reason: 'Hausanschluss überlastet: kein Start' };
    }
    if (r.start && !forceNow && st.startRetryAt && nowMs < st.startRetryAt) {
      undo();
      r = { ...r, start: false, reason: `Start fehlgeschlagen: neuer Versuch um ${this._hm(st.startRetryAt)}` };
    }
    if (r.start) {
      try {
        const out = viaFlow
          ? await this.actuators.consumer(c.id, true, { live, command: `consumer.${c.id}.on`, name: c.name })
          : await this.actuators.program(c.id, p.startCapability, p.startValue, { live });
        executed.push({ ...out, ok: true });
        st.startFails = 0; st.startRetryAt = null; this.safetyStops.delete(c.id);
        this._cmdOk(`program:${c.id}`);
        this._noteConsumerEvent({
          ts: nowMs, id: c.id, name: c.name, cmd: 'program', live, reason: r.reason, soc: i.batterySoc,
        });
      } catch (err) {
        const msg = err && err.message;
        executed.push({ cmd: 'program', ok: false, error: msg });
        this.log(`[EMS] ${c.name}: Programmstart fehlgeschlagen: ${msg}`);
        this._cmdFail(`program:${c.id}`, {
          kind: 'cons', code: 'fail.program', id: c.id, name: c.name,
        }, err);
        // Nichts als gestartet merken: Automatik bleibt, höchstens drei Versuche
        undo();
        st.startFails = (st.startFails || 0) + 1;
        st.startRetryAt = nowMs + PROGRAM_RETRY_MS;
        this.safetyStops.set(c.id, `${c.name}: Programmstart fehlgeschlagen`); // Auslöser «Ein Fehler ist aufgetreten»
        if (st.startFails >= PROGRAM_MAX_TRIES) {
          const wasArmed = st.programArmed === true;
          disarm(st); st.startFails = 0; st.startRetryAt = null;
          r = { ...r, start: false, reason: `Start ${PROGRAM_MAX_TRIES}-mal fehlgeschlagen${wasArmed ? ': Automatik ausgeschaltet' : ''}` };
          this._cmdOk(`program:${c.id}`); // diese Serie ist zu Ende
          if (this.switchLog && wasArmed) {
            this.switchLog.add({
              kind: 'cons', code: 'fail.program_end', id: c.id, name: c.name, tries: PROGRAM_MAX_TRIES, error: msg || '?',
            });
          }
        } else r = { ...r, start: false, reason: `Start fehlgeschlagen: neuer Versuch um ${this._hm(st.startRetryAt)}` };
      }
    }
    return {
      changed: before !== st.programStartedAt,
      row: {
        id: c.id,
        name: c.name,
        mode: c.mode,
        wantOn: r.start,
        // «läuft» = innerhalb der üblichen Programmdauer seit dem Start, sonst bliebe das Gerät für immer "an" (Planansicht)
        isOn: !!st.programStartedAt && nowMs - st.programStartedAt < p.durationH * 3600000,
        live,
        reason: r.reason,
        actualOn: a.actualOn,
        executed,
        blocked: r.blocked,
        remote,
        door,
        deadlineMs: r.deadlineMs,
        startedAt: st.programStartedAt,
        armed: !!st.programArmed,
        startAt: st.programArmed && Number.isFinite(st.startAt) ? st.startAt : null,
      },
    };
  }

  /**
   * Manueller Start eines «Programm starten»-Verbrauchers (Widget/Flow): überspringt PV-/Preis-Logik und die
   * Einmal-pro-Tag-Grenze, respektiert aber weiterhin Fernbedienung/Tür/Status. Löst sofort einen Lauf aus.
   */
  async forceProgramStart(consumerId) {
    if (!this._forceProgram) this._forceProgram = new Set();
    this._forceProgram.add(consumerId);
  }

  /**
   * Automatik für einen «Programm starten»-Verbraucher bewusst ein- oder ausschalten (Widget/Flow). Sie gilt für einen Lauf:
   * nach dem Start oder wenn die Startzeit samt Nachfrist vorbei ist, geht sie von selbst aus (siehe decideProgram) - und nicht über einen
   * App-Neustart hinweg (absichtlich nicht persistiert, Ausfallsicherheit).
   */
  setProgramArmed(consumerId, on, waitH = null, startAt = null) {
    let st = this.consumerStates.get(consumerId);
    if (!st) {
      st = makeConsumerState();
      this.consumerStates.set(consumerId, st);
    }
    st.programArmed = !!on;
    st.startFails = 0; st.startRetryAt = null;
    this.safetyStops.delete(consumerId);
    // Gewählte Startzeit; ohne Angabe nimmt decideProgram die günstigste Stunde der nächsten `waitH` (Standard 12) Stunden
    st.armedAt = on ? Date.now() : null;
    const w = Number(waitH);
    st.armWaitH = on && Number.isFinite(w) && w > 0 ? Math.min(12, Math.max(1, w)) : null;
    st.startAt = on && Number.isFinite(startAt) ? startAt : null;
  }

  /** Aktuelle Luftfeuchte für den Notlauf eines Verbrauchers, oder null (kein Sensor / nicht lesbar). */
  /** Ladestand des Akkus eines Verbrauchers (0 bis 1 wird zu Prozent), oder null. */
  _accu(c, actual) {
    if (!c.accu || !c.accu.enabled) return null;
    const s = actual.get(c.accu.sensorId);
    if (!s || !s.available) return null;
    const v = s.values ? s.values[c.accu.capability] : undefined;
    if (!Number.isFinite(v)) return null;
    return v > 0 && v <= 1 ? Math.round(v * 1000) / 10 : v;
  }

  /**
   * Günstigster Block der Notlaufdauer im Rest des heutigen Tages (nur mit der Option «im günstigsten Block starten» und nur, solange ein
   * Notlauf überhaupt anstünde). null = keine Option, kein Bedarf oder keine vollständigen Preise: dann startet der Notlauf sofort.
   * @returns {{ start:number, end:number, avg:number, label:string }|null}
   */
  _humidityBlock(c, st, h, nowMs) {
    const hum = c.humidity;
    if (!hum || !hum.enabled || !hum.waitForCheap || st.forceUntil || !Number.isFinite(h) || h < hum.onAbove) return null;
    if (typeof this.prices.range !== 'function') return null;
    const nowQ = Math.floor(nowMs / 900000) * 900000;
    const day0 = startOfLocalDay(new Date(nowMs), this.tz).getTime();
    const dayEnd = addLocalDays(new Date(day0), 1, this.tz).getTime();
    const slots = this.prices.range(nowQ, dayEnd + 3600000);
    const hours = hum.runMin / 60;
    const lastStart = dayEnd - 900000;
    const b = cheapestBlock(slots, nowQ, lastStart, hours);
    if (!b) return null;
    const hm = (ms) => {
      const p = localParts(new Date(ms), this.tz);
      return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
    };
    return { ...b, label: `${hm(b.start)}-${hm(b.end)} (Ø ${b.avg.toFixed(1)} Rp.)` };
  }

  /** Lokale Uhrzeit HH:MM. */
  _hm(ms) {
    const p = localParts(new Date(ms), this.tz);
    return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
  }

  _humidity(c, actual) {
    if (!c.humidity || !c.humidity.enabled) return null;
    const s = actual.get(c.humidity.sensorId);
    if (!s || !s.available) return null;
    const v = s.values ? s.values[c.humidity.capability] : undefined;
    return Number.isFinite(v) ? v : null;
  }

  _noteConsumerEvent(e) {
    this.consumerEvents.push(e);
    if (this.consumerEvents.length > MAX_CONSUMER_EVENTS) this.consumerEvents.splice(0, this.consumerEvents.length - MAX_CONSUMER_EVENTS);
    this._save('consumerEvents', this.consumerEvents);
    this.log(`[EMS] ${e.name}: ${e.cmd === 'on' ? 'ein' : (e.cmd === 'program' ? 'Programm gestartet' : 'aus')}${e.live ? '' : ' (Trockenlauf)'} - ${e.reason}`);
    if (this.onConsumerEvent) {
      try {
        this.onConsumerEvent(e);
      } catch (err) {
        this.log(`[EMS] Ereignis-Rückruf: ${err && err.message}`);
      }
    }
  }
}

module.exports = { EmsRunner };
