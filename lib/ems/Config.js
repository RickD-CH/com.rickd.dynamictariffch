'use strict';

const { normalizeFuse } = require('./planner/fuse');
const { DEFAULT_POWER, normalizePower } = require('./planner/batteryPower');
const { DEFAULTS: BATTERY_DEFAULTS } = require('./planner/battery');
const { DEFAULTS: CONSUMER_DEFAULTS } = require('./planner/consumer');
const { normalizeSchedule } = require('./planner/carSchedule');
const { normalizeProgram } = require('./planner/program');
const { normalizeSgReady } = require('./planner/sgready');
const { normalizeDhw } = require('./planner/dhw');

/**
 * Standardkonfiguration. Keine Geräte-IDs im Code: die Geräte werden in den Einstellungen gewählt
 * und liegen nur auf dem jeweiligen Homey.
 * `enabled: false`: das EMS ist standardmässig ganz aus (keine Zugriffe, keine Timer).
 * `live` je Bereich (Wallbox, Verbraucher) ist standardmässig aus: dann wird nur berechnet und protokolliert.
 */
const DEFAULT_CONFIG = Object.freeze({
  enabled: false,
  silent: true, // Silent-Modus: global nur simulieren, egal wie die Schalter je Gerät stehen
  tickMinutes: 5,
  refreshS: 0, // Rechenintervall Wallbox/Verbraucher in Sekunden, 0 = automatisch
  // Geräte (leer = noch nicht gewählt). Die Capability-Namen sind Vorgaben, in den Einstellungen änderbar.
  devices: {
    // invert: Vorzeichen umkehren (für Geräte, die gegen die Regel liegen)
    meter: { id: '', capability: 'measure_power', invert: false }, // Netz, + = Bezug
    house: { id: '', capability: 'measure_power', invert: false }, // Hausverbrauch (kann derselbe Zähler sein)
    inverter: { id: '', capability: 'measure_power', invert: false }, // PV-Leistung, + = Erzeugung
  },
  charger: {
    enabled: true,
    costName: 'E-Auto', // Name im Kostenbericht (Zähler der Wallbox)
    live: false, // true = Befehle wirklich an die Wallbox senden
    chargeNow: false, // Sofortladen (volle Leistung)
    chargeNowAutoOff: true, // Sofortladen aus, wenn das Auto abgesteckt wird
    plugLock: true, // ohne Auto sperren, damit die Wallbox beim Einstecken nicht von selbst lädt
    id: '', // Wallbox
    stateCapability: 'evcharger_charging_state',
    powerCapability: 'measure_power',
    phaseCapability: '', // optional, nur für die Phasenumschaltung: '1' = 1 Phase, '2' oder '3' = 3 Phasen
    maxAmps: 16,
    minAmps: 6,
    phases: 3,
    onePhase: 1, // an dieser Phase des Hausanschlusses (1, 2, 3) hängt die Wallbox, wenn sie einphasig lädt (Hausanschluss-Schutz)
    phaseSwitch: false, // nur einschalten, wenn die Wallbox selbst zwischen 1 und 3 Phasen umschalten kann
    stepHoldS: 30,
    stepDownHoldS: 30,
  },
  car: { deviceId: '', socCapability: 'measure_battery', capacityKwh: 0, fallbackKwh: 0 }, // optional: E-Auto mit Ladestand (für Aufträge mit Ziel-Ladestand)
  share: {
    socLow: 50, socHigh: 80, pctLow: 0, pctHigh: 100, minSoc: 0,
  }, // Überschuss-Rampe
  evStepUpSoc: 97, // Akku-voll-Regel ab dieser Ladung, 0 = aus
  forecastGate: { mode: 'adaptive', kwh: 5 }, // 'off' | 'manual' | 'adaptive'
  gridImportLimitKw: 24,
  pv: { factor: 1, factorAuto: false, nowcast: true, history: false, source: 'auto', device: { id: '', today: '', tomorrow: '' } }, // Korrekturfaktor und Quelle der PV-Prognose
  consumers: [],
  battery: {
    ...BATTERY_DEFAULTS,
    deviceId: '', // Hausbatterie
    socCapability: 'measure_battery',
    capacityCapability: 'battery_rated_capacity',
    power: { ...DEFAULT_POWER }, // Quelle der Batterieleistung (auto: measure_power, sonst battery_charging_state; split: Laden und Entladen getrennt)
    capacityKwh: 10, // Fallback, wenn die Kapazität nicht gelesen werden kann
    targetSoc: 90,
    chargePowerKw: 5,
    reserveHours: 6,
    solarLimitKwh: 16,
    solarMinKwh: 0, // 0 = harter Solar-Tor; >0 = weicher Übergang
    backupReserve: { active: false, soc: 20 },
  },
});

const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

/** Ein Verbraucher (z. B. Luftentfeuchter); null, wenn kein Gerät gewählt ist. */
/** Flow als Schaltziel: { id, advanced, name }. Ohne id = nicht gewählt. */
/** Feuchte-Notlauf: Grenzen prüfen, "aus" liegt immer unter "ein". */
function normalizeHumidity(h) {
  const d = CONSUMER_DEFAULTS.humidity;
  const src = h && typeof h === 'object' ? h : {};
  const onAbove = Math.min(100, Math.max(10, num(src.onAbove, d.onAbove)));
  let offBelow = Math.min(100, Math.max(1, num(src.offBelow, d.offBelow)));
  if (offBelow >= onAbove) offBelow = Math.max(1, onAbove - 4);
  return {
    enabled: src.enabled === true && !!src.sensorId,
    sensorId: String(src.sensorId || ''),
    capability: String(src.capability || d.capability),
    onAbove,
    offBelow,
    runMin: Math.min(1440, Math.max(1, num(src.runMin, d.runMin))),
    waitForCheap: src.waitForCheap === true,
    criticalAbove: Math.min(100, Math.max(onAbove, num(src.criticalAbove, d.criticalAbove))),
  };
}

/** Höchstzahl gesteuerter Verbraucher (jeder wird bei jedem Lauf gelesen). Die Oberfläche zeigt dieselbe Grenze. */
const MAX_CONSUMERS = 8;

function normalizeFlowRef(f) {
  const src = f && typeof f === 'object' ? f : {};
  return { id: String(src.id || ''), advanced: src.advanced === true, name: String(src.name || '').slice(0, 80) };
}

/** Akku eines Verbrauchers (eBike ...): Grenzen in sinnvoller Reihenfolge (chargeBelow < resumeBelow < stopAt). */
function normalizeAccu(a) {
  const d = CONSUMER_DEFAULTS.accu;
  const src = a && typeof a === 'object' ? a : {};
  const stopAt = Math.round(Math.min(100, Math.max(20, num(src.stopAt, d.stopAt))));
  let resumeBelow = Math.round(Math.min(99, Math.max(5, num(src.resumeBelow, d.resumeBelow))));
  if (resumeBelow >= stopAt) resumeBelow = Math.max(5, stopAt - 5);
  let chargeBelow = Math.round(Math.min(90, Math.max(0, num(src.chargeBelow, d.chargeBelow))));
  if (chargeBelow >= resumeBelow) chargeBelow = Math.max(0, resumeBelow - 10);
  return {
    enabled: src.enabled === true && !!src.sensorId,
    sensorId: String(src.sensorId || ''),
    capability: String(src.capability || d.capability),
    stopAt,
    resumeBelow,
    chargeBelow,
    maxRunMin: Math.round(Math.min(1440, Math.max(0, num(src.maxRunMin, d.maxRunMin)))), // 0 = ohne Höchstdauer
  };
}

const CONSUMER_ICONS = ['plug', 'bike', 'dehumidifier', 'dishwasher', 'boiler', 'washer', 'tumbler', 'fan', 'heatpump', 'pool', 'ac', 'heater', 'sauna', 'freezer', 'pump', 'light', 'mower', 'purifier', 'aquarium'];

/** Überschuss-Rampe der Hausbatterie: ab socLow bekommt das Auto pctLow % des Solarstroms, ab socHigh pctHigh %, dazwischen linear. */
function normalizeShare(v) {
  const d = DEFAULT_CONFIG.share;
  const s = v && typeof v === 'object' ? v : {};
  const pct = (x, fb) => Math.min(100, Math.max(0, num(x, fb)));
  let socLow = pct(s.socLow, d.socLow);
  let socHigh = pct(s.socHigh, d.socHigh);
  // Obere Grenze gleich oder unter der unteren: als Stufe behandeln, sonst gäbe es keinen Batterieschutz mehr (0/0 = ausdrücklich keine Aufteilung)
  if (socHigh <= socLow && socLow > 0) {
    socLow = Math.min(99, socLow);
    socHigh = socLow + 1;
  }
  return {
    ...d, ...s,
    socLow, socHigh, pctLow: pct(s.pctLow, d.pctLow), pctHigh: pct(s.pctHigh, d.pctHigh), minSoc: pct(s.minSoc, d.minSoc),
    // Prognose-Bonus: Rampe bis zu so viele Prozentpunkte früher, wenn die Solarprognose die Batterie sicher füllt (0 = aus)
    forecastBonus: Math.min(40, Math.max(0, num(s.forecastBonus, 0))),
  };
}

function normalizeConsumer(c) {
  if (!c || typeof c !== 'object' || !c.id) return null;
  const d = CONSUMER_DEFAULTS;
  const mode = ['full', 'soc', 'surplus', 'program'].includes(c.mode) ? c.mode : d.mode;
  const clamp = (v, lo, hi, fb) => Math.min(hi, Math.max(lo, num(v, fb)));
  return {
    id: String(c.id),
    name: String(c.name || '').trim().slice(0, 60) || 'Verbraucher', // wie die Zählernamen: ein Leerschlag am Ende würde den Zähler abtrennen
    enabled: c.enabled !== false,
    live: c.live === true,
    mode,
    fullSoc: clamp(c.fullSoc, 50, 100, d.fullSoc),
    socOn: clamp(c.socOn, 1, 100, d.socOn),
    hysteresis: clamp(c.hysteresis, 1, mode === 'soc' ? Math.max(1, Math.min(50, clamp(c.socOn, 1, 100, d.socOn) - 1)) : 50, d.hysteresis),
    minSurplusW: clamp(c.minSurplusW, 0, 20000, d.minSurplusW),
    startSustainS: clamp(c.startSustainS, 0, 3600, d.startSustainS),
    stopGraceS: clamp(c.stopGraceS, 0, 3600, d.stopGraceS),
    minRunMin: clamp(c.minRunMin, 0, 1440, d.minRunMin),
    minOffMin: clamp(c.minOffMin, 0, 1440, d.minOffMin),
    protectSoc: clamp(c.protectSoc, 0, 100, d.protectSoc),
    batteryFirstSoc: c.batteryFirstSoc === null || c.batteryFirstSoc === undefined || c.batteryFirstSoc === '' || !Number.isFinite(Number(c.batteryFirstSoc))
      ? null : clamp(c.batteryFirstSoc, 0, 100, null), // Hausbatterie zuerst bis (%); null = gemeinsame Regel
    useForecastGate: c.useForecastGate !== false,
    type: c.type === 'dehumidifier' ? 'dehumidifier' : 'generic',
    // Symbol in der Anzeige (leer = nach Typ: Tropfen beim Entfeuchter, sonst Steckdose)
    // Der frühere «Tropfen» war das Symbol des Luftentfeuchters: er wird zum Luftentfeuchter-Gerät
    icon: c.icon === 'drop' ? 'dehumidifier' : (CONSUMER_ICONS.includes(c.icon) ? c.icon : ''),
    // Schalten über ein Gerät (onoff) oder über zwei Homey-Flows (ein/aus), z. B. für Geräte ohne eigenes Gerät in Homey
    controlKind: c.controlKind === 'flow' ? 'flow' : 'device',
    flowOn: normalizeFlowRef(c.flowOn),
    flowOff: normalizeFlowRef(c.flowOff),
    assumedW: clamp(c.assumedW, 0, 20000, 0), // Leistung, mit der bei Flow-Steuerung gerechnet wird (kein Messwert)
    humidity: normalizeHumidity(c.humidity),
    accu: normalizeAccu(c.accu),
    // Verbraucher-Typ «Programm starten» (mode === 'program'): ein Start-Befehl statt Dauerschalten
    program: normalizeProgram(c.program),
  };
}

/** Gespeicherte Konfiguration mit den Standardwerten zusammenführen und prüfen. */
/** Grenze für Sofortladen: 'none' (bis abgesteckt oder ausgeschaltet), 'soc' (Ladestand %), 'kwh' (geladene Energie). */
function normalizeChargeNowLimit(l) {
  const kind = l && ['none', 'soc', 'kwh'].includes(l.kind) ? l.kind : 'none';
  const n = Number(l && l.value);
  if (kind === 'soc') return { kind, value: Number.isFinite(n) ? Math.min(100, Math.max(10, Math.round(n))) : 80 };
  if (kind === 'kwh') return { kind, value: Number.isFinite(n) ? Math.min(150, Math.max(1, Math.round(n * 10) / 10)) : 10 };
  return { kind: 'none', value: null };
}

function normalizeConfig(stored) {
  const s = stored && typeof stored === 'object' ? stored : {};
  const b = { ...DEFAULT_CONFIG.battery, ...(s.battery || {}) };
  const d = s.devices && typeof s.devices === 'object' ? s.devices : {};
  // startCard/powerCard/powerArg: alte Felder aus der Zeit vor dem Auslöser «Befehl», werden nicht mehr gelesen
  const { startCard, powerCard, powerArg, ...ch } = { ...DEFAULT_CONFIG.charger, ...(s.charger || {}) }; // eslint-disable-line no-unused-vars
  const chMax = Math.min(32, Math.max(6, num(ch.maxAmps, 16)));
  const consumers = (Array.isArray(s.consumers) ? s.consumers : []).map(normalizeConsumer).filter(Boolean).slice(0, MAX_CONSUMERS);
  return {
    enabled: s.enabled === true,
    // Silent-Modus (Standard an): nichts wird geschaltet, auch wenn einzelne Geräte auf live stehen
    silent: s.silent !== false,
    notify: s.notify !== false, // wichtige Meldungen (Fehler, Abschaltung, Wärmepumpe, gelöschte Verweise) in die Timeline
    shadow: true,
    devices: {
      meter: { ...DEFAULT_CONFIG.devices.meter, ...(d.meter || {}), invert: !!(d.meter && d.meter.invert === true) },
      house: { ...DEFAULT_CONFIG.devices.house, ...(d.house || {}), invert: !!(d.house && d.house.invert === true) },
      inverter: { ...DEFAULT_CONFIG.devices.inverter, ...(d.inverter || {}), invert: !!(d.inverter && d.inverter.invert === true) },
    },
    charger: {
      ...ch,
      enabled: ch.enabled !== false,
      live: ch.live === true,
      costName: String(ch.costName || 'E-Auto').trim().slice(0, 60) || 'E-Auto', // gleiche Länge wie die Zählernamen
      chargeNow: ch.chargeNow === true,
      chargeNowAutoOff: ch.chargeNowAutoOff !== false, // Sofortladen geht aus, wenn das Auto abgesteckt wird
      plugLock: ch.plugLock !== false, // Standard ein
      chargeNowLimit: normalizeChargeNowLimit(ch.chargeNowLimit), // Sofortladen bis Ladestand % oder kWh
      maxAmps: chMax,
      minAmps: Math.min(chMax, Math.max(6, num(ch.minAmps, 6))), // nie über dem Maximalstrom
      phases: num(ch.phases, 3) === 1 ? 1 : 3,
      onePhase: [2, 3].includes(num(ch.onePhase, 1)) ? num(ch.onePhase, 1) : 1,
      phaseSwitch: ch.phaseSwitch === true,
      stateCapability: String(ch.stateCapability || '').trim() || 'evcharger_charging_state',
      powerCapability: String(ch.powerCapability || '').trim() || 'measure_power',
      phaseCapability: typeof ch.phaseCapability === 'string' ? ch.phaseCapability.trim() : '',
      stepHoldS: Math.min(600, Math.max(0, num(ch.stepHoldS, 30))),
      stepDownHoldS: Math.max(0, num(ch.stepDownHoldS, 30)),
    },
    fuse: normalizeFuse(s.fuse), // Hausanschluss-Schutz
    sgready: { ...normalizeSgReady(s.sgready), usePrice: false, priceAction: 'sgready' }, // SG-Ready-Steuerung (z. B. Boiler/Wärmepumpe), nur Sonne/Akku: der Preis gehört zum Warmwasser-Programm
    dhw: normalizeDhw(s.dhw), // Warmwasser-Programm bei günstigem Preis, unabhängig von SG-Ready
    car: {
      deviceId: String((s.car && s.car.deviceId) || ''),
      socCapability: String((s.car && s.car.socCapability) || 'measure_battery'),
      capacityKwh: Math.min(300, Math.max(0, num(s.car && s.car.capacityKwh, 0))),
      // Ohne Ladestand des Autos: Energie je Abfahrt (kWh), 0 = aus (dann nur Solar und Sofortladen)
      fallbackKwh: Math.min(200, Math.max(0, num(s.car && s.car.fallbackKwh, 0))),
      // Wochenkalender, «Nächste Abfahrt» (überschreibt den Kalender), Ferienmodus, «Netz nachladen»
      schedule: normalizeSchedule(s.car && s.car.schedule),
    },
    share: normalizeShare(s.share),
    evStepUpSoc: Math.min(100, Math.max(0, num(s.evStepUpSoc, 97))),
    forecastGate: {
      mode: s.forecastGate && ['off', 'manual', 'adaptive'].includes(s.forecastGate.mode) ? s.forecastGate.mode : DEFAULT_CONFIG.forecastGate.mode,
      kwh: Math.min(200, Math.max(0, num(s.forecastGate && s.forecastGate.kwh, DEFAULT_CONFIG.forecastGate.kwh))),
    },
    gridImportLimitKw: Math.max(0, num(s.gridImportLimitKw, 24)),
    pv: {
      factor: Math.min(3, Math.max(0.1, num(s.pv && s.pv.factor, 1))),
      // Korrekturfaktor automatisch: die App trägt den aus den letzten Tagen empfohlenen Wert selbst ein (siehe PvAccuracy)
      factorAuto: !!(s.pv && s.pv.factorAuto === true),
      // Prognose tagsüber nachführen: ab 10:30 wird der Rest des Tages mit dem Verhältnis gemessen / prognostiziert vom Vormittag gerechnet (siehe PlanAccuracy.nowcastToday)
      nowcast: !(s.pv && s.pv.nowcast === false),
      // PV-Verlauf je Viertelstunde aufzeichnen (Opt-in, Standard aus): Grundlage für die Erkennung von Abschattung, siehe PvHistory
      history: !!(s.pv && s.pv.history === true),
      source: ['auto', 'homey', 'device', 'external'].includes(s.pv && s.pv.source) ? s.pv.source : 'auto',
      device: {
        id: String((s.pv && s.pv.device && s.pv.device.id) || ''),
        today: String((s.pv && s.pv.device && s.pv.device.today) || ''),
        tomorrow: String((s.pv && s.pv.device && s.pv.device.tomorrow) || ''),
      },
    },
    consumers,
    refreshS: [15, 30, 60, 300].includes(Math.round(num(s.refreshS, 0))) ? Math.round(num(s.refreshS, 0)) : 0,
    tickMinutes: Math.min(15, Math.max(1, Math.round(num(s.tickMinutes, DEFAULT_CONFIG.tickMinutes)))),
    battery: {
      ...b,
      enabled: b.enabled !== false,
      commitSlot: b.commitSlot !== false,
      power: normalizePower(b.power),
      targetSoc: Math.min(100, Math.max(0, num(b.targetSoc, 90))),
      targetSocMin: Math.min(100, Math.max(0, num(b.targetSocMin, 50))),
      chargePowerKw: Math.min(10, Math.max(0.5, num(b.chargePowerKw, 5))),
      reserveHours: Math.min(24, Math.max(0, num(b.reserveHours, 6))),
      reserveMode: (s.battery && s.battery.reserveMode) === 'fixed' ? 'fixed' : 'auto', // auto = Fahrplan, fixed = feste Spitzenstunden
      minSpreadRp: Math.min(20, Math.max(0, num(b.minSpreadRp, 5))), // Mindest-Gewinn je kWh (enthält den Verschleiss der Batterie)
      gapCloseRp: Math.min(5, Math.max(0, num(b.gapCloseRp, 1))), // kurze Ladepausen zusammenlegen, wenn höchstens so viel teurer (0 = aus)
      solarLimitKwh: Math.min(200, Math.max(0, num(b.solarLimitKwh, 16))),
      solarMinKwh: Math.max(0, num(b.solarMinKwh, 0)),
      bridge: b.bridge !== false, // Morgen überbrücken trotz Solar-Grenze
      bridgeLoadKw: Math.min(10, Math.max(0.1, num(b.bridgeLoadKw, 1))),
      bridgeLoadMode: b.bridgeLoadMode === 'fixed' ? 'fixed' : 'auto', // auto = gelernter Hausverbrauch
      floorSoc: Math.min(50, Math.max(0, num(b.floorSoc, 10))),
      bufferMode: b.bufferMode === 'fixed' ? 'fixed' : 'auto', // auto = aus dem gemessenen Prognosefehler (Plan-Genauigkeit)
      bufferPct: Math.min(15, Math.max(0, num(s.battery && s.battery.bufferPct, 3))), // fester Puffer; bei Automatik der Wert, bis genug Messungen da sind
      capacityKwh: Math.max(0, num(b.capacityKwh, 10)),
      // Notstrom-Reserve: aktiv nur per Klick (Gerät/Oberfläche) oder Flow, nie per Neustart oder Vorlage
      backupReserve: {
        active: !!(b.backupReserve && b.backupReserve.active === true),
        soc: Math.min(100, Math.max(0, num(b.backupReserve && b.backupReserve.soc, 20))),
      },
      // Batteriesteuerung über den Auslöser «Befehl» (Standard aus, und live nur mit eigenem Schalter)
      control: {
        enabled: !!(b.control && b.control.enabled === true),
        live: !!(b.control && b.control.live === true),
        normalDischargeW: Math.min(100000, Math.max(0, num(b.control && b.control.normalDischargeW, 7000))),
        repeatMin: Math.min(60, Math.max(2, num(b.control && b.control.repeatMin, 10))),
      },
    },
  };
}

/**
 * Schaltet die Steuerung eines Bereichs ein/aus ("Befehle senden"), ohne die übrigen Einstellungen
 * anzufassen. target = 'charger' oder die Geräte-ID eines Verbrauchers. Gibt die neue, geprüfte
 * Konfiguration zurück; unbekanntes Ziel -> null.
 */
function applyToggle(stored, target, on) {
  const cfg = normalizeConfig(stored);
  if (target === 'charger') return normalizeConfig({ ...cfg, charger: { ...cfg.charger, live: on === true } });
  if (target === 'battery') return normalizeConfig({ ...cfg, battery: { ...cfg.battery, control: { ...cfg.battery.control, live: on === true } } });
  if (!cfg.consumers.some((x) => x.id === target)) return null;
  return normalizeConfig({
    ...cfg,
    consumers: cfg.consumers.map((x) => (x.id === target ? { ...x, live: on === true } : x)),
  });
}

module.exports = {
  DEFAULT_CONFIG, normalizeConfig, normalizeConsumer, applyToggle, MAX_CONSUMERS,
};
