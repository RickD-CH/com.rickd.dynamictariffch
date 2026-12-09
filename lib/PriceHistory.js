'use strict';

const { startOfLocalDay, addLocalDays, localDateKey } = require('./time');

/**
 * Tagesliste der Preise: je lokalem Tag Minimum, Mittel, Maximum, Anzahl Slots und Verteilung der Preisstufen.
 * Werte in Rp./kWh exkl. MWST (wie die API; die Preistabelle der App zeigt inkl. MWST). Zweck: Datenbasis, um später mit echten Tagen (flache Tage, Tage mit negativen Preisen) über die Berechnung der
 * Preisstufen zu entscheiden. Die App behält die Preise selbst nur wenige Tage; diese Liste ist klein
 * (rund 150 Byte je Tag) und reicht über ein Jahr.
 *
 * Es zählen nur vollständige Tage (92/96/100 Slots). Wird ein Tag nochmals eingetragen (neue Preise, Korrektur),
 * ersetzt der neue Eintrag den alten.
 */

const MAX_DAYS = 400;
const LEVELS = ['very_cheap', 'cheap', 'normal', 'expensive', 'very_expensive'];
/** Preise des PriceStore sind CHF/kWh; die Liste führt Rp./kWh (wie die ganze Anzeige), auf 2 Stellen gerundet. */
const rp = (v) => Math.round(v * 10000) / 100;

class PriceHistory {
  constructor(days = []) {
    this.days = new Map();
    for (const d of Array.isArray(days) ? days : []) {
      if (d && typeof d.date === 'string' && Number.isFinite(d.avg)) this.days.set(d.date, d);
    }
  }

  static fromJSON(arr) {
    return new PriceHistory(arr);
  }

  toJSON() {
    return [...this.days.values()].sort((a, b) => (a.date < b.date ? -1 : 1)).slice(-MAX_DAYS);
  }

  /**
   * Den lokalen Tag, in dem `day` liegt, aus dem PriceStore eintragen.
   * @param {object} store                     PriceStore
   * @param {Date} day
   * @param {object} [thresholds]              Schwellen der Preisstufen (wie `store.level`)
   * @returns {boolean} true, wenn sich die Liste geändert hat
   */
  record(store, day, thresholds = undefined) {
    if (!store.hasFullDay(day)) return false;
    const from = startOfLocalDay(day, store.tz);
    const to = addLocalDays(day, 1, store.tz);
    const slots = store.range(from, to).filter((s) => store.value(s) !== null);
    const st = store.stats(from, to);
    if (!st) return false;
    const levels = Object.fromEntries(LEVELS.map((l) => [l, 0]));
    let none = 0;
    let negative = 0;
    for (const s of slots) {
      const lv = store.level(s.start, thresholds);
      if (lv && levels[lv] !== undefined) levels[lv] += 1; else none += 1;
      if (store.value(s) < 0) negative += 1;
    }
    const entry = {
      date: localDateKey(day, store.tz),
      min: rp(st.min),
      avg: rp(st.avg),
      max: rp(st.max),
      n: st.count,
      negative,
      levels,
      ...(none ? { noLevel: none } : {}), // Slots ohne Stufe (z. B. Tagesmittel <= 0)
    };
    const old = this.days.get(entry.date);
    if (old && JSON.stringify(old) === JSON.stringify(entry)) return false;
    this.days.set(entry.date, entry);
    if (this.days.size > MAX_DAYS) {
      const keep = this.toJSON();
      this.days = new Map(keep.map((d) => [d.date, d]));
    }
    return true;
  }

  /** Gestern, heute und morgen eintragen (soweit vollständig). */
  recordAround(store, now, thresholds = undefined) {
    let changed = false;
    for (const offset of [-1, 0, 1]) {
      if (this.record(store, addLocalDays(now, offset, store.tz), thresholds)) changed = true;
    }
    return changed;
  }
}

module.exports = { PriceHistory, MAX_DAYS, LEVELS };
