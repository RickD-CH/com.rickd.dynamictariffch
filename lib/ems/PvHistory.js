'use strict';

const { localDateKey, startOfLocalDay, addLocalDays } = require('../time');
const { sunPosition } = require('./SolarCurve');

const STORE_KEY = 'pvHistory';
const DAILY_KEY = 'pvDaily';
const QUARTER_MS = 15 * 60 * 1000;
const RAW_DAYS_KEPT = 60; // Viertelstunden-Verlauf: so viele Tage
const DAILY_DAYS_KEPT = 7300; // Tageswerte danach (ein Tag sind rund 30 Byte): 20 Jahre
const CATCH_UP_MS = 3 * 60 * 60 * 1000; // nach einem Neustart so weit zurück nachtragen (der Planverlauf hält die Messung 49 Stunden)
const SAVE_EVERY_MS = 30 * 60 * 1000;
// Einbruch-Erkennung (nur Anzeige): ab dieser Prognose (kW, roh) zählt eine Viertelstunde, und so viele Viertelstunden müssen unter der Schwelle liegen
const DROP_MIN_FC_KW = 0.5;
const DROP_RUN = 4;
const DROP_BEFORE = 3;
const DROP_LOW = 0.4;
const DROP_HIGH = 0.7;
const DROP_MIN_TYPICAL = 0.15;
const DROP_MIN_QUARTERS = 16;

const round2 = (v) => Math.round(v * 100) / 100;

/**
 * PV-Verlauf je Viertelstunde und Tag: was die Prognose erwartete (kW, so wie geliefert, ohne Korrekturfaktor und ohne
 * Tages-Nachführung) und was gemessen wurde (kW, Mittel der Viertelstunde). Reine Aufzeichnung für die Anzeige und als
 * Grundlage, um später Abschattung (Wald, Berg, Nachbarhaus) zu erkennen. Die Daten bleiben auf dem Homey.
 *
 * Je Tag im Speicher: { s: Tagesbeginn (ms), f: [Prognose kW | null], a: [gemessen kW | null] }, Index = Viertelstunde seit
 * Tagesbeginn (92, 96 oder 100 Einträge, Zeitumstellung inklusive). `null` = nicht aufgezeichnet (keine Prognose, keine Messung).
 * Gespeichert wird je Tag nur der Teil zwischen der ersten und der letzten Viertelstunde mit Sonne (`o` = erster Index), die
 * Nacht kostet so keinen Platz. Ältere Tage als RAW_DAYS_KEPT werden zu einer Zeile { Prognose kWh, gemessen kWh, Viertelstunden }
 * verdichtet und bleiben als Tageswert.
 * `store` = { get(key), set(key, value) }. Reine Logik, keine Homey-Aufrufe.
 */
class PvHistory {
  constructor(store, tz = 'Europe/Zurich') {
    this.store = store;
    this.tz = tz;
    this.days = {};
    this.daily = {};
    this.lastSave = 0;
    this._dirty = false;
    this._dirtyDaily = false;
    this._bytes = 0;
    try {
      const v = store ? store.get(STORE_KEY) : null;
      if (v && typeof v === 'object' && v.days && typeof v.days === 'object') {
        for (const [key, d] of Object.entries(v.days)) {
          if (d && Number.isFinite(d.s) && Array.isArray(d.f) && Array.isArray(d.a)) this.days[key] = this._expand(d);
        }
      }
      const dv = store ? store.get(DAILY_KEY) : null;
      if (dv && typeof dv === 'object' && dv.days && typeof dv.days === 'object') this.daily = dv.days;
    } catch (err) { /* leer starten */ }
    this._measure();
  }

  _quarters(startMs) {
    const start = new Date(startMs);
    return Math.round((addLocalDays(start, 1, this.tz).getTime() - startMs) / QUARTER_MS);
  }

  _expand(d) {
    const n = this._quarters(d.s);
    const o = Number.isFinite(d.o) ? d.o : 0;
    const f = new Array(n).fill(null);
    const a = new Array(n).fill(null);
    for (let i = 0; i < d.a.length && o + i < n; i++) {
      f[o + i] = d.f[i] === undefined ? null : d.f[i];
      a[o + i] = d.a[i] === undefined ? null : d.a[i];
    }
    return { s: d.s, f, a };
  }

  /** Nur den Teil mit Sonne speichern (Anfang und Ende ohne Werte oder mit zweimal 0 weglassen). */
  static _trim(d) {
    const live = (i) => !((d.f[i] === null && d.a[i] === null) || (d.f[i] === 0 && d.a[i] === 0));
    let from = 0;
    while (from < d.a.length && !live(from)) from++;
    let to = d.a.length - 1;
    while (to >= from && !live(to)) to--;
    if (to < from) return { s: d.s, o: 0, f: [], a: [] };
    return { s: d.s, o: from, f: d.f.slice(from, to + 1), a: d.a.slice(from, to + 1) };
  }

  _serialize() {
    const days = {};
    for (const [key, d] of Object.entries(this.days)) days[key] = PvHistory._trim(d);
    return { days };
  }

  _measure() {
    try {
      this._bytes = JSON.stringify(this._serialize()).length + JSON.stringify({ days: this.daily }).length;
    } catch (err) { this._bytes = 0; }
  }

  _day(key, t) {
    if (!this.days[key]) {
      const s = startOfLocalDay(new Date(t), this.tz).getTime();
      const n = this._quarters(s);
      this.days[key] = { s, f: new Array(n).fill(null), a: new Array(n).fill(null) };
    }
    return this.days[key];
  }

  static _sums(d) {
    let fc = 0; let act = 0; let n = 0;
    for (let i = 0; i < d.a.length; i++) {
      if (d.a[i] === null || d.f[i] === null) continue;
      fc += d.f[i] * 0.25; act += d.a[i] * 0.25; n += 1;
    }
    return { fc: round2(fc), act: round2(act), n };
  }

  /**
   * Abgeschlossene Viertelstunden nachtragen.
   * @param {{nowMs:number, entries:{t:number,p?:number,pn?:number}[], forecastAt:function(number):(number|null)}} r
   *   entries = Planverlauf (p = mittlere PV-Leistung in W), forecastAt(t) = Prognose (kW, roh) für die Viertelstunde ab t oder null
   * @returns {number} wie viele Viertelstunden neu dazukamen
   */
  update({ nowMs, entries, forecastAt }) {
    const nowQ = Math.floor(nowMs / QUARTER_MS) * QUARTER_MS;
    let added = 0;
    for (const e of entries || []) {
      if (!e || e.t >= nowQ || e.t < nowQ - CATCH_UP_MS) continue;
      if (!Number.isFinite(e.p) || !(e.pn >= 1)) continue;
      const key = localDateKey(new Date(e.t), this.tz);
      const day = this._day(key, e.t);
      const i = Math.round((e.t - day.s) / QUARTER_MS);
      if (i < 0 || i >= day.a.length || day.a[i] !== null) continue;
      const fc = forecastAt(e.t);
      if (!Number.isFinite(fc)) continue;
      day.f[i] = round2(Math.max(0, fc));
      day.a[i] = round2(Math.max(0, e.p / 1000));
      added += 1;
    }
    if (added) {
      this._prune();
      this._dirty = true;
      if (nowMs - this.lastSave >= SAVE_EVERY_MS) this.flush(nowMs);
    }
    return added;
  }

  /** Alte Tage zu einem Tageswert verdichten, sehr alte Tageswerte ganz weglassen. */
  _prune() {
    const keys = Object.keys(this.days).sort();
    while (keys.length > RAW_DAYS_KEPT) {
      const key = keys.shift();
      const sums = PvHistory._sums(this.days[key]);
      if (sums.n > 0) this.daily[key] = [sums.fc, sums.act, sums.n];
      delete this.days[key];
      this._dirtyDaily = true;
    }
    const dk = Object.keys(this.daily).sort();
    while (dk.length > DAILY_DAYS_KEPT) delete this.daily[dk.shift()];
  }

  flush(nowMs = Date.now()) {
    if (!this._dirty && !this._dirtyDaily) return;
    try {
      if (this.store) {
        if (this._dirty) this.store.set(STORE_KEY, this._serialize());
        if (this._dirtyDaily) this.store.set(DAILY_KEY, { days: this.daily });
      }
    } catch (err) { /* nicht kritisch */ }
    this.lastSave = nowMs;
    this._dirty = false;
    this._dirtyDaily = false;
    this._measure();
  }

  /** Alles löschen (Knopf in den Einstellungen). */
  clear() {
    this.days = {};
    this.daily = {};
    this._dirty = false;
    this._dirtyDaily = false;
    try {
      if (this.store) {
        this.store.set(STORE_KEY, { days: {} });
        this.store.set(DAILY_KEY, { days: {} });
      }
    } catch (err) { /* nicht kritisch */ }
    this._measure();
  }

  /**
   * Möglicher Einbruch durch Abschattung: der erste Zeitpunkt, ab dem die Messung vier Viertelstunden lang unter 40 % des üblichen
   * Verhältnisses gemessen / Prognose dieses Tages liegt, nachdem sie davor bei mindestens 70 % lag. Nur Viertelstunden mit
   * mindestens 0.5 kW Prognose zählen. null, wenn es keinen gibt oder der Tag zu wenig Daten hat (z. B. weil er mittendrin begann).
   * @returns {{t:number, i:number, pct:number}|null}  pct = Verhältnis danach in % des üblichen
   */
  static findDrop(d) {
    const r = d.a.map((a, i) => (a !== null && d.f[i] !== null && d.f[i] >= DROP_MIN_FC_KW ? a / d.f[i] : null));
    const known = r.filter((v) => v !== null).sort((x, y) => x - y);
    if (known.length < DROP_MIN_QUARTERS) return null;
    const typical = known[Math.floor(known.length / 2)];
    if (!(typical >= DROP_MIN_TYPICAL)) return null;
    for (let i = DROP_BEFORE; i + DROP_RUN <= r.length; i++) {
      let ok = true;
      for (let k = 1; k <= DROP_BEFORE && ok; k++) ok = r[i - k] !== null && r[i - k] >= DROP_HIGH * typical;
      for (let k = 0; k < DROP_RUN && ok; k++) ok = r[i + k] !== null && r[i + k] < DROP_LOW * typical;
      if (ok) {
        const run = r.slice(i, i + DROP_RUN);
        return { t: d.s + i * QUARTER_MS, i, pct: Math.round((run.reduce((a, b) => a + b, 0) / run.length / typical) * 100) };
      }
    }
    return null;
  }

  /** Grösse und Umfang der Aufzeichnung (für die Anzeige). */
  stats() {
    return { rawDays: Object.keys(this.days).length, dailyDays: Object.keys(this.daily).length, bytes: this._bytes };
  }

  /**
   * Letzte Tage für die Anzeige (neuester zuerst): Verlauf, Summen der Viertelstunden, die beide Werte haben, und ein möglicher
   * Einbruch mit dem Sonnenstand dazu (wenn der Ort bekannt ist).
   * @param {number} [limit]
   * @param {{lat:number, lon:number}|null} [geo]
   */
  view(limit = 14, geo = null) {
    const keys = Object.keys(this.days).sort().reverse().slice(0, limit);
    return {
      keep: RAW_DAYS_KEPT,
      ...this.stats(),
      days: keys.map((day) => {
        const d = this.days[day];
        const sums = PvHistory._sums(d);
        const drop = PvHistory.findDrop(d);
        let sun = null;
        if (drop && geo && Number.isFinite(geo.lat) && Number.isFinite(geo.lon)) {
          const p = sunPosition(drop.t + QUARTER_MS / 2, geo.lat, geo.lon);
          sun = { azimuth: Math.round(p.azimuth), elevation: Math.round(p.elevation) };
        }
        return {
          day, s: d.s, f: d.f, a: d.a, n: sums.n, fcKwh: sums.fc, actKwh: sums.act, drop: drop ? { t: drop.t, pct: drop.pct, sun } : null,
        };
      }),
    };
  }
}

module.exports = { PvHistory, RAW_DAYS_KEPT, DAILY_DAYS_KEPT };
