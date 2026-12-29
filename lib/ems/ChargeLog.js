'use strict';

/**
 * Ladeprotokoll: ein Ladevorgang läuft vom ersten Laden bis zum Abstecken, oder bis das Laden zu Ende ist (Ziel erreicht und 5 Minuten
 * ohne Ladeleistung, sonst 30 Minuten ohne Ladeleistung): dann kommt der Bericht sofort, und ein späteres Laden ist ein neuer Vorgang.
 * Hat der Vorgang geplantes Netzladen (`planned`) und will der Plan bis zur Abfahrt noch weiterladen (`goalAt`), beendet eine Pause nichts: Der
 * Bericht kommt beim Ziel, nach der Abfahrtszeit oder beim Abstecken. Laden mit Sonne nach einer Pause ab 30 Minuten ist ein eigener Vorgang.
 * Je Lauf wird die Ladeenergie aufgeteilt in Netz, Sonne und Hausbatterie und der Netzanteil zum Preis der Viertelstunde bewertet. Reine Buchführung, keine Homey-Aufrufe.
 *
 * Aufteilung (Konvention): Netzbezug wird zuerst dem Auto zugerechnet, dann die Entladung der Hausbatterie, der Rest ist Sonne,
 * aber nie mehr, als die Anlage gerade an Solarleistung liefert (der Rest ist Messunschärfe und zählt zum Netz).
 * Ohne Netzmessung zählt die Energie als «unbekannt» (nicht als Sonne). Die entgangene Einspeisevergütung des Solaranteils steht separat.
 */

const { localDateKey } = require('../time');

const STORE_KEY = 'chargeSessions';
const KEEP = 200;
const SAVE_EVERY_MS = 5 * 60 * 1000;
const MAX_STEP_MS = 6 * 60 * 1000; // längster Lauf-Abstand ist 5 Minuten; grössere Lücken (Neustart, Ausfall) werden nicht hochgerechnet
const STALE_MS = 12 * 3600 * 1000; // so lange ohne Lauf: der alte Vorgang ist vorbei
const MIN_KWH = 0.1; // darunter nur angesteckt, nicht geladen
const LOAD_W = 500; // ab dieser Leistung lädt das Auto
const DONE_REACHED_MS = 5 * 60 * 1000; // Ziel erreicht und so lange keine Ladeleistung: Vorgang beendet
const DONE_IDLE_MS = 30 * 60 * 1000; // sonst nach so langer Pause ohne Ladeleistung (Auto stoppt selbst, kein Ziel)

const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d;
const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/** Leistung des Autos (W) in ihre Herkunft zerlegen. pvW: gemessene Solarleistung (null = unbekannt, dann keine Obergrenze). */
function splitPower(powerW, gridW, batteryW, pvW = null) {
  const p = Math.max(0, num(powerW) || 0);
  if (num(gridW) === null) return {
    p, grid: 0, bat: 0, pv: 0, unk: p,
  };
  const grid = Math.min(p, Math.max(0, num(gridW)));
  const bat = Math.min(p - grid, Math.max(0, -(num(batteryW) || 0))); // Batterie: negativ = entlädt
  let pv = p - grid - bat;
  let g = grid;
  const pvMax = num(pvW) === null ? null : Math.max(0, num(pvW));
  if (pvMax !== null && pv > pvMax) { // mehr Sonne als die Anlage liefert: Messunschärfe, der Rest kam aus dem Netz
    g += pv - pvMax;
    pv = pvMax;
  }
  return {
    p, grid: g, bat, pv, unk: 0,
  };
}

class ChargeLog {
  constructor({ store = null, onFinished = null, log = () => {} } = {}) {
    this.store = store;
    this.onFinished = onFinished;
    this.log = log;
    this.sessions = [];
    this.current = null;
    this._lastSave = 0;
    try {
      const v = store ? store.get(STORE_KEY) : null;
      if (v && typeof v === 'object') {
        if (Array.isArray(v.sessions)) this.sessions = v.sessions.filter((s) => s && Number.isFinite(s.start) && Number.isFinite(s.end));
        if (v.current && Number.isFinite(v.current.start) && Number.isFinite(v.current.last)) this.current = { ...v.current, sample: null };
      }
    } catch (err) { /* leer starten */ }
  }

  get active() {
    return !!this.current;
  }

  _save(nowMs, force = false) {
    if (!this.store || (!force && nowMs - this._lastSave < SAVE_EVERY_MS)) return;
    this._lastSave = nowMs;
    try {
      const current = this.current ? { ...this.current, sample: undefined } : null;
      this.store.set(STORE_KEY, { sessions: this.sessions, current });
    } catch (err) {
      this.log(`[EMS] Ladeprotokoll speichern: ${err && err.message}`);
    }
  }

  /**
   * Ein Lauf. `connected` null/undefined oder `read` false = Wallbox nicht lesbar: nichts ändern.
   * priceRp/feedInRp in Rp./kWh (null = unbekannt). `goalAt`: Abfahrt, für die der Plan noch weiterladen will (null = nichts mehr geplant).
   * `planned`: in dieser Viertelstunde lädt der Plan aus dem Netz.
   */
  record({
    nowMs, read = true, connected, powerW, gridW, batteryW, pvW = null, priceRp = null, feedInRp = null, boost = false, targetReached = false, socPct = null, goalAt = null, planned = false,
  }) {
    if (!read || connected === null || connected === undefined) return;
    if (this.current && nowMs - this.current.last > STALE_MS) this._finish(ChargeLog.endOf(this.current, this.current.last));
    const sample = splitPower(powerW, gridW, batteryW, pvW);
    const soc = num(socPct);
    const loads = sample.p >= LOAD_W;
    // Laden ausserhalb des Plans (Sonne) nach einer langen geplanten Pause: eigener Vorgang. Die Pause muss beobachtet sein (bis `last`),
    // eine Lücke ohne Läufe (Neustart, Ausfall) zählt nicht.
    const cur = this.current;
    if (cur && cur.planned === true && loads && !planned && cur.kwh >= MIN_KWH && cur.last - cur.lastLoad >= DONE_IDLE_MS) this._finish(cur.lastLoad);
    if (!this.current) {
      if (!connected) return;
      this.current = {
        start: nowMs,
        last: nowMs,
        lastLoad: nowMs,
        firstLoad: loads ? nowMs : null,
        goalAt: num(goalAt),
        planned: loads && planned,
        kwh: 0,
        grid: 0,
        pv: 0,
        bat: 0,
        unk: 0,
        rp: 0,
        feedRp: 0,
        noPrice: 0,
        boost: false,
        chargeMs: 0,
        socStart: soc,
        socEnd: soc,
        sample,
      };
      if (boost) this.current.boost = true;
      this._save(nowMs, true);
      return;
    }
    const c = this.current;
    if (!Number.isFinite(c.lastLoad)) c.lastLoad = c.last; // Vorgang aus der Zeit vor dieser Regel
    const dt = Math.min(MAX_STEP_MS, Math.max(0, nowMs - c.last));
    const prev = c.sample || sample;
    // Beginn = erstes Laden, nicht das Anstecken (ein Vorgang aus der Zeit vor dieser Regel behält seinen Beginn)
    if (!Number.isFinite(c.firstLoad) && loads && c.kwh < MIN_KWH) c.firstLoad = nowMs;
    // Abfahrt merken, solange sie bevorsteht: Danach nennt der Plan schon die nächste, die gehört zum nächsten Vorgang
    if (!Number.isFinite(c.goalAt) || nowMs < c.goalAt || c.kwh < MIN_KWH) c.goalAt = num(goalAt);
    if (loads && planned) c.planned = true; // bleibt: beim Stopp am Ende der Viertelstunde fliesst noch kurz Strom
    const waiting = c.planned === true && Number.isFinite(c.goalAt) && nowMs < c.goalAt; // Pause im Netzladen
    const kwhOf = (k) => (((prev[k] + sample[k]) / 2) * dt) / 3600000 / 1000; // Mittel der beiden Messungen
    const grid = kwhOf('grid');
    const pv = kwhOf('pv');
    c.kwh += kwhOf('p');
    if (sample.p >= LOAD_W) c.chargeMs = (c.chargeMs || 0) + dt;
    if (soc !== null) {
      if (num(c.socStart) === null) c.socStart = soc;
      c.socEnd = soc;
    }
    c.grid += grid;
    c.pv += pv;
    c.bat += kwhOf('bat');
    c.unk += kwhOf('unk');
    if (num(priceRp) === null) c.noPrice += grid;
    else c.rp += grid * num(priceRp);
    c.feedRp += pv * (num(feedInRp) || 0);
    if (boost) c.boost = true;
    c.last = nowMs;
    c.sample = sample;
    if (sample.p >= LOAD_W || !Number.isFinite(c.lastLoad)) c.lastLoad = nowMs;
    if (!connected) this._finish(ChargeLog.endOf(c, nowMs));
    else if (c.kwh >= MIN_KWH && !waiting && (nowMs - c.lastLoad >= DONE_IDLE_MS || (targetReached === true && nowMs - c.lastLoad >= DONE_REACHED_MS))) {
      this._finish(c.lastLoad); // das Laden ist zu Ende: Bericht jetzt, nicht erst beim Abstecken
    } else this._save(nowMs);
  }

  /** Ende eines Vorgangs: `atMs`, nach einer Pause aber das letzte Laden (abgesteckt wird oft erst Stunden später). */
  static endOf(c, atMs) {
    return Number.isFinite(c.lastLoad) && atMs - c.lastLoad >= DONE_REACHED_MS ? c.lastLoad : atMs;
  }

  _finish(endMs) {
    const c = this.current;
    this.current = null;
    if (c && c.kwh >= MIN_KWH) {
      const session = ChargeLog.view(c, endMs);
      this.sessions.push(session);
      if (this.sessions.length > KEEP) this.sessions.splice(0, this.sessions.length - KEEP);
      if (this.onFinished) {
        try {
          this.onFinished(session);
        } catch (err) {
          this.log(`[EMS] Ladeprotokoll Auslöser: ${err && err.message}`);
        }
      }
    }
    this._save(endMs, true);
  }

  /** Kennzahlen eines Vorgangs (laufend oder beendet): kWh, CHF, Solaranteil in Prozent (null ohne aufgeteilte Energie). */
  static view(c, endMs) {
    const known = c.grid + c.pv + c.bat;
    const priced = c.grid - c.noPrice;
    return {
      start: Number.isFinite(c.firstLoad) ? c.firstLoad : c.start,
      end: endMs,
      kwh: round(c.kwh, 2),
      grid: round(c.grid, 2),
      pv: round(c.pv, 2),
      bat: round(c.bat, 2),
      unk: round(c.unk, 2),
      chf: round(c.rp / 100, 2),
      feedChf: round(c.feedRp / 100, 2),
      noPrice: round(c.noPrice, 2),
      solarPct: known > 0.01 ? Math.round((c.pv / known) * 100) : null,
      boost: c.boost === true,
      chargeMin: Math.round((c.chargeMs || 0) / 60000), // Zeit, in der wirklich geladen wurde (ab 500 W)
      avgRp: priced > 0.01 ? round(c.rp / priced, 1) : null, // Durchschnittspreis der bewerteten Netzenergie (Rp./kWh)
      socFrom: num(c.socStart),
      socTo: num(c.socEnd),
    };
  }

  /** Summe der beendeten Vorgänge des laufenden Monats (nach dem Ende, Ortszeit). */
  month(nowMs, tz) {
    const key = (ms) => localDateKey(new Date(ms), tz).slice(0, 7);
    const now = key(nowMs);
    const sum = {
      count: 0, kwh: 0, chf: 0, grid: 0, pv: 0, bat: 0, noPrice: 0,
    };
    for (const s of this.sessions) {
      if (key(s.end) !== now) continue;
      sum.count += 1;
      for (const k of ['kwh', 'chf', 'grid', 'pv', 'bat', 'noPrice']) sum[k] += s[k] || 0;
    }
    const known = sum.grid + sum.pv + sum.bat;
    return {
      count: sum.count,
      kwh: round(sum.kwh, 1),
      chf: round(sum.chf, 2),
      noPrice: round(sum.noPrice, 2),
      solarPct: known > 0.01 ? Math.round((sum.pv / known) * 100) : null,
    };
  }

  /** Laufender Vorgang (oder null), die letzten beendeten (neueste zuerst) und die Monatssumme. */
  state(nowMs, limit = 20, tz = 'Europe/Zurich') {
    return {
      current: this.current ? ChargeLog.view(this.current, nowMs) : null,
      sessions: this.sessions.slice(-limit).reverse(),
      month: this.month(nowMs, tz),
    };
  }
}

module.exports = { ChargeLog, splitPower, KEEP };
