'use strict';

/**
 * Batterie-Planer: Laden aus dem Netz / Halten (Entladung sperren) / Normal.
 *
 * Reine Funktion für 15-Minuten-Slots, mit drei optionalen Verbesserungen, die einzeln abschaltbar sind:
 *
 *   - `solarMinKwh` (weicher Solar-Tor): zwischen solarMinKwh und solarLimitKwh sinkt das
 *     Ziel linear von targetSoc auf targetSocMin. Gleich/über solarLimitKwh wird nicht geladen.
 *   - `commitSlot` (Zielwert-Flattern): ein begonnener Ladeslot wird zu Ende geladen, solange
 *     das Ziel nicht erreicht ist (sonst wechselt Laden/Halten im Minutentakt, weil
 *     die Restmenge schrumpft und der aktuelle Slot aus der Auswahl fällt).
 *   - Reserve in Stunden (Reserve nach Energie folgt in Phase 2).
 *   - `bridge` (Morgen überbrücken): greift die Solar-Grenze (kein Netzladen, weil die Sonne die Batterie füllt), wird
 *     trotzdem so viel geladen, wie die teuren Viertelstunden bis zum Moment brauchen, in dem die Sonne das Haus deckt
 *     (PV-Prognose >= bridgeLoadKw). Geladen wird nur vor dieser Lücke und nur, wenn es sich trotz Verlust lohnt.
 *
 * Eingabe:
 *   cfg     { enabled, targetSoc, targetSocMin, chargePowerKw, capacityKwh, reserveHours,
 *             solarLimitKwh, solarMinKwh, commitSlot, lookaheadHours }
 *   soc     Prozent oder null
 *   slots   [{ start, end, price }] (ms), aufsteigend, null/[] = Preise unbekannt
 *   solarKwh  erwartete PV in der Vorschau (Faktor schon angewendet) oder null (Prognose veraltet)
 *   prev    { mode, slotStart, target, atReserve } Zustand vom letzten Lauf oder null
 *   nowMs
 * Ausgabe: { mode: 'charge'|'hold'|'normal', reason, chargeSlots, reserveSlots, solarKwh,
 *            solarLimitKwh, targetEff, deniedMode?, deniedReason? }
 */

const {
  slotsBetween, selectCheapest, selectExpensive, currentSlot, selectedNow, pick, HOUR_MS,
} = require('./slots');
const { localParts } = require('../../time');
const { planSchedule } = require('./batterySchedule');

const DEFAULTS = Object.freeze({
  enabled: true,
  targetSoc: 90,
  targetSocMin: 50,
  chargePowerKw: 5,
  capacityKwh: 0,
  reserveHours: 6,
  solarLimitKwh: 16,
  solarMinKwh: 0,
  commitSlot: true,
  lookaheadHours: 24,
  reserveMode: 'fixed', // 'auto' = Fahrplan (Ladung in die teuersten Viertelstunden bis zum nächsten Nachladen)
  minSpreadRp: 5, // Netzladen erst ab dieser Ersparnis je kWh (nach Wirkungsgrad); enthält den Verschleiss
  bridge: true,
  bridgeLoadKw: 1, // Hausverbrauch, bis die Sonne übernimmt
  floorSoc: 10, // tiefer wird die Batterie nicht entladen (für die Rechnung)
  bufferPct: 0, // Puffer (% der Kapazität): der Fahrplan hält zusätzlich so viel Ladung in Reserve, falls das Haus mehr braucht als gelernt
  efficiency: 0.9, // Hin und zurück
  gapCloseRp: 1, // eine einzelne Viertelstunde Pause im Netzladen schliessen, wenn das höchstens so viel mehr kostet
  topUpGapPct: 2, // nach dem Laden erst wieder laden, wenn der Ladestand mehr als so viele Prozentpunkte unter dem Ziel liegt
  holdGainRp: 3, // den Rest einer laufenden Viertelstunde nur aufsparen, wenn eine spätere mindestens so viel teurer ist
  backupReserve: { active: false, soc: 20 }, // Notstrom-Reserve: per Klick oder Flow aktiviert, gilt als untere Grenze
});

// War die Reserve erreicht, wird erst wieder entladen, wenn so viel darüber liegt (kWh, also nach echtem Nachladen)
const RESERVE_RELEASE_KWH = 0.5;
// Notstrom-Reserve: An der Reserve wird gehalten. Die Batterie verliert dabei etwas (gemessen 0.3 bis 0.7 Prozentpunkte je Stunde); nachgeladen
// wird erst so viele Prozentpunkte darunter, höchstens ein Viertel der Reserve. Vorher lädt sie meist der normale Plan, zu günstigen Zeiten.
const BACKUP_REFILL_GAP_PCT = 5;
// So nah über der Reserve beginnt kein Entladen des Puffers: das eben Nachgeladene bleibt drin
const BACKUP_KEEP_PCT = 2;
// Beim Entladen gilt die Reserve als erreicht, wenn höchstens so viel darüber liegt (kWh)
const RESERVE_EMPTY_KWH = 0.1;

const round1 = (v) => Math.round(v * 10) / 10;

/** Eingeschaltete Notstrom-Reserve in Prozent, null = aus. */
function backupSoc(c) {
  const b = c.backupReserve;
  return b && b.active ? Math.min(100, Math.max(0, Number(b.soc) || 0)) : null;
}

/** Ziel-SoC unter Berücksichtigung des (weichen) Solar-Tors. */
function effectiveTarget(c, solarKwh) {
  const full = Number(c.targetSoc);
  if (solarKwh === null || !(c.solarLimitKwh > 0)) return { target: full, blocked: false };
  if (solarKwh >= c.solarLimitKwh) return { target: full, blocked: true };
  if (c.solarMinKwh > 0 && c.solarMinKwh < c.solarLimitKwh && solarKwh > c.solarMinKwh) {
    const frac = (solarKwh - c.solarMinKwh) / (c.solarLimitKwh - c.solarMinKwh);
    const floor = Math.min(full, Number(c.targetSocMin));
    return { target: Math.round(full - frac * (full - floor)), blocked: false };
  }
  return { target: full, blocked: false };
}

/**
 * Morgen überbrücken: wie viel Ladung brauchen die teuren Viertelstunden bis die Sonne das Haus deckt, und wann lädt man
 * sie am günstigsten nach? Nur vor der Lücke, nur wenn (Preis Laden / Wirkungsgrad) < Durchschnitt der Lücke.
 * Der Hausverbrauch kommt aus `loadKwAt(t)` (gelernt) oder, ohne Daten, aus `bridgeLoadKw`.
 * @returns {object|null} Rechnung für Anzeige und Entscheid; status 'charge' | 'enough' | 'unprofitable' | 'nogap' | 'nosun'
 */
function bridgePlan({
  c, soc, window, reserveSlots, pvKwAt, loadKwAt = null, nowMs,
}) {
  if (!c.bridge || typeof pvKwAt !== 'function' || !(c.capacityKwh > 0) || !(c.chargePowerKw > 0)) return null;
  const load = (t) => {
    const v = typeof loadKwAt === 'function' ? loadKwAt(t) : null;
    return Number.isFinite(v) && v > 0 ? v : c.bridgeLoadKw;
  };
  const learned = typeof loadKwAt === 'function';
  const sun = window.find((s) => s.start >= nowMs - 15 * 60000 && pvKwAt(s.start) >= load(s.start));
  if (!sun) return { status: 'nosun', learned };
  const reserve = new Set(reserveSlots.map((s) => s.start));
  const gapSlots = window.filter((s) => s.start < sun.start && reserve.has(s.start));
  if (!gapSlots.length) return { status: 'nogap', untilMs: sun.start, learned };
  const r2 = (v) => Math.round(v * 10) / 10;
  const needKwh = gapSlots.reduce((sum, s) => sum + load(s.start) * 0.25, 0);
  const loadKw = needKwh / (gapSlots.length * 0.25);
  const haveKwh = Math.max(0, ((Number(soc) - c.floorSoc) / 100) * c.capacityKwh) * c.efficiency;
  const base = {
    untilMs: sun.start,
    gapFrom: gapSlots[0].start,
    gapTo: gapSlots[gapSlots.length - 1].end,
    gapCount: gapSlots.length,
    needKwh: r2(needKwh),
    haveKwh: r2(haveKwh),
    loadKw: Math.round(loadKw * 100) / 100,
    learned,
  };
  if (haveKwh >= needKwh) return { ...base, status: 'enough' };
  const target = Math.min(Number(c.targetSoc), Math.ceil(Number(soc) + ((needKwh - haveKwh) / c.efficiency / c.capacityKwh) * 100));
  const avgGap = gapSlots.reduce((s1, s) => s1 + s.price, 0) / gapSlots.length;
  const before = window.filter((s) => s.start < base.gapFrom && s.price / c.efficiency < avgGap);
  if (!before.length || target <= Number(soc)) return { ...base, status: 'unprofitable' };
  const chargeKwh = ((target - Number(soc)) / 100) * c.capacityKwh;
  const chosen = pick(before, selectCheapest(before, chargeKwh / c.chargePowerKw, true));
  return {
    ...base, status: 'charge', target, chargeKwh: r2(chargeKwh), chargeSlots: chosen, chargeAt: chosen.length ? chosen[0].start : null,
  };
}

/** Fahrplan (reserveMode 'auto'): Entscheid für die laufende Viertelstunde und Kennzahlen für die Vorschau. */
function decideBySchedule({
  c, soc, slots, nowMs, pvKwAt, loadKwAt, feedInRp, tz, solarInfo, prev = null,
}) {
  // Puffer: für die Planung liegt die Untergrenze um den Puffer höher, die Ladung dort bleibt als Reserve gegen höheren Verbrauch
  const cPlan = { ...c, floorSoc: Math.min(100, (Number(c.floorSoc) || 0) + Math.max(0, Number(c.bufferPct) || 0)) };
  const r = planSchedule({
    slots, nowMs, soc, c: cPlan, pvKwAt, loadKwAt, feedInRp, chargingSlot: prev && prev.mode === 'charge' ? prev.slotStart : null,
  });
  const hm = (ms) => {
    const p = localParts(new Date(ms), tz);
    return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
  };
  const eps = 1e-3;
  const chargeSlots = r.slots.filter((s, i) => r.charge[i] > eps);
  // «Entladen erlaubt» auch dort, wo die Sonne das Haus deckt (Batterie lädt dann gratis)
  const reserveSlots = r.slots.filter((s, i) => r.discharge[i] > eps || r.need[i] <= eps);
  const sum = (arr, f) => arr.reduce((a, x, i) => a + f(x, i), 0);
  const chgKwh = sum(r.charge, (x) => x);
  const disKwh = sum(r.discharge, (x) => x);
  const valueChf = Math.round((sum(r.discharge, (x, i) => x * r.slots[i].price) - sum(r.charge, (x, i) => x * r.slots[i].price)) / 10) / 10;
  const schedule = {
    chargeKwh: Math.round(chgKwh * 10) / 10,
    dischargeKwh: Math.round(disKwh * 10) / 10,
    chargeFrom: chargeSlots.length ? chargeSlots[0].start : null,
    chargeTo: chargeSlots.length ? chargeSlots[chargeSlots.length - 1].end : null,
    chargeAvg: chgKwh > eps ? Math.round((sum(r.charge, (x, i) => x * r.slots[i].price) / chgKwh) * 10) / 10 : null,
    dischargeAvg: disKwh > eps ? Math.round((sum(r.discharge, (x, i) => x * r.slots[i].price) / disKwh) * 10) / 10 : null,
    valueChf,
    learned: typeof loadKwAt === 'function',
  };
  const base = {
    chargeSlots, reserveSlots, schedule, ...solarInfo,
  };
  const i = r.index;
  if (i < 0) return { ...base, mode: 'normal', reason: 'keine Preise für jetzt' };
  const charging = !!(prev && prev.mode === 'charge');
  if (r.charge[i] > eps) {
    let k = i;
    while (k + 1 < r.slots.length && r.charge[k + 1] > eps) k += 1;
    const target = Math.min(Number(c.targetSoc), Math.max(Number(soc) + 1, Math.ceil((r.energy[k] / r.cap) * 100)));
    const next = r.slots.findIndex((s, x) => x > k && r.discharge[x] > eps);
    // Kein Mini-Nachladen: Fällt der Ladestand beim Halten knapp unter das Ziel, nicht für 1 % neu laden
    // (Befund Nacht 30.11./1.12.: 5-Minuten-Ladestösse «bis 90 %» bei 89 %). Eine laufende Ladung läuft weiter.
    const gap = Math.max(0, Number(c.topUpGapPct) || 0);
    if (charging || target - Number(soc) > gap) {
      return {
        ...base, mode: 'charge', targetEff: target, reason: `günstig laden bis ${target} %${next >= 0 ? ` für teure Zeit ab ${hm(r.slots[next].start)}` : ''}`,
      };
    }
    // Nicht geladen: die Viertelstunde auch nicht als Ladeviertelstunde anzeigen
    base.chargeSlots = chargeSlots.filter((x) => x.start !== r.slots[i].start);
  }
  // Begonnene Lade-Viertelstunde zu Ende laden, solange das Ziel des letzten Laufs nicht erreicht ist: sonst wechseln
  // Laden und Halten innerhalb der Viertelstunde, weil der Rest der Viertelstunde und der Ladestand sich verschieben.
  const curStart = r.slots[i].start;
  const prevTarget = prev && Number.isFinite(prev.target) ? Math.min(prev.target, Number(c.targetSoc)) : null;
  if (c.commitSlot && prev && prev.mode === 'charge' && !prev.refill && prev.slotStart === curStart && prevTarget !== null && Number(soc) < prevTarget) {
    return {
      ...base, mode: 'charge', targetEff: prevTarget, reason: `Ladeviertelstunde zu Ende (bis ${prevTarget} %)`,
    };
  }
  // Reserve einmal erreicht: Der Planer verteilt sonst den kleinen Rest über der Grenze immer wieder neu, und die
  // Batterie wechselt alle paar Minuten zwischen Halten und Entladen (Befund 13.12.: 19:45, 19:55, 20:05)
  const floorPct = Math.max(0, Number(c.floorSoc) || 0);
  // Ist der Puffer angebraucht, nennt der Grund den Stand, auf dem die Batterie wirklich steht
  const reservePct = Math.round(Math.min(Number(cPlan.floorSoc), Math.max(floorPct, Number(soc))));
  const reserveReason = () => {
    const x = r.slots.findIndex((s, k) => k > i && r.charge[k] > eps);
    // Beim Namen nennen, was die Batterie hält: den Puffer der Planung, die Notstrom-Reserve oder den unteren Ladestand
    const atFloor = backupSoc(c) !== null && backupSoc(c) >= floorPct ? 'Notstrom-Reserve' : 'unterer Ladestand';
    const what = reservePct > Math.round(floorPct) ? 'Puffer' : atFloor;
    return `${what} erreicht (${reservePct} %)${x >= 0 ? `, nächstes Laden um ${hm(r.slots[x].start)}` : ''}`;
  };
  const freeKwh = r.e0 - (Number(cPlan.floorSoc) / 100) * r.cap;
  // Puffer nutzen: Am Planungs-Boden (Untergrenze plus Puffer) ist die Batterie nur, wenn das Haus mehr gebraucht hat als geplant,
  // und genau dafür ist der Puffer da. Er wird genutzt, wenn der Strom jetzt um mindestens die Mindestspanne teurer ist als beim
  // nächsten Nachladen; dort füllt der Fahrplan ihn wieder auf. Die echte Untergrenze bleibt.
  // Mit Notstrom-Reserve nicht gleich wieder entladen, was eben bis zur Reserve nachgeladen wurde.
  const atBackup = backupSoc(c) !== null && backupSoc(c) >= floorPct && !(prev && prev.buffer) && Number(soc) <= floorPct + BACKUP_KEEP_PCT;
  if (!atBackup && cPlan.floorSoc > floorPct && freeKwh <= 0.3 && r.e0 - (floorPct / 100) * r.cap > RESERVE_EMPTY_KWH
    && r.need[i] > eps && r.charge[i] <= eps && r.discharge[i] <= eps && r.slots[i].price > 0) {
    // Nächstes Nachladen: aus dem Netz (Ladepreis) oder durch die Sonne (entgangene Vergütung). Ist keines in Sicht, bleibt der Puffer.
    const nc = r.slots.findIndex((s, k) => k > i && (r.charge[k] > eps || r.surplus[k] > eps));
    const eff = Math.min(1, Math.max(0.5, Number(c.efficiency) || 0.9));
    const spread = Number.isFinite(Number(c.minSpreadRp)) ? Number(c.minSpreadRp) : 5;
    const refill = nc < 0 ? null : (r.charge[nc] > eps ? r.slots[nc].price : Number(feedInRp) || 0);
    const worth = refill !== null && r.slots[i].price - refill / eff >= spread;
    // Reicht der Rest nicht bis dahin, bekommen ihn die teuersten Viertelstunden (Plan ohne Puffer). Eine begonnene Entladung läuft weiter.
    if (worth && ((prev && prev.buffer) || planSchedule({
      slots, nowMs, soc, c, pvKwAt, loadKwAt, feedInRp, chargingSlot: charging ? prev.slotStart : null,
    }).discharge[i] > eps)) {
      base.reserveSlots = r.slots.filter((s, k) => k === i || reserveSlots.includes(s));
      return { ...base, mode: 'normal', reason: 'teure Zeit: Puffer entladen', buffer: true };
    }
  }
  if (prev && (prev.atReserve || (prev.refill && backupSoc(c) !== null)) && r.need[i] > eps && freeKwh < RESERVE_RELEASE_KWH) {
    return { ...base, mode: 'hold', reason: reserveReason(), atReserve: true };
  }
  // Kurz vor der Reserve: den Rest am Stück entladen, statt ihn zurückzuhalten
  if (prev && prev.mode === 'normal' && r.need[i] > eps && r.slots[i].price > 0 && freeKwh < RESERVE_RELEASE_KWH) {
    if (freeKwh > RESERVE_EMPTY_KWH) return { ...base, mode: 'normal', reason: `teure Zeit: entladen (Rest bis ${Math.round(Number(cPlan.floorSoc))} %)` };
    return { ...base, mode: 'hold', reason: reserveReason(), atReserve: true };
  }
  if (r.discharge[i] > eps) return { ...base, mode: 'normal', reason: 'teure Zeit: entladen' };
  if (r.need[i] <= eps) return { ...base, mode: 'normal', reason: 'Sonne deckt das Haus' };
  const next = r.slots.findIndex((s, x) => x > i && r.discharge[x] > eps);
  const nextCharge = r.slots.findIndex((s, x) => x > i && r.charge[x] > eps);
  // Reserve erreicht: auf der Planungs-Untergrenze (Untergrenze plus Puffer, bis 0.3 kWh darüber), dort wird nicht weiter entladen
  const atReserve = r.energy[i] <= (Number(cPlan.floorSoc) / 100) * r.cap + 0.3;
  if (atReserve) return { ...base, mode: 'hold', reason: reserveReason(), atReserve: true };
  // Kein kurzes Halten: Wird schon entladen, den Rest der laufenden Viertelstunde nur aufsparen, wenn die Ladung später
  // spürbar mehr wert ist. Massgebend ist die günstigste geplante Entlade-Viertelstunde vor dem nächsten Nachladen, denn
  // dort fehlt die Ladung (Befund 1.12.: 5 Minuten halten für eine 1 bis 2 Rp. teurere Viertelstunde).
  const holdGain = Math.max(0, Number(c.holdGainRp) || 0);
  if (holdGain > 0 && prev && prev.mode === 'normal' && r.slots[i].start < nowMs - 1000) {
    let marginal = Infinity;
    for (let x = i + 1; x < r.slots.length && (nextCharge < 0 || x < nextCharge); x++) {
      if (r.discharge[x] > eps) marginal = Math.min(marginal, r.slots[x].price);
    }
    if (Number.isFinite(marginal) && marginal - r.slots[i].price < holdGain) {
      return { ...base, mode: 'normal', reason: 'teure Zeit: entladen (Rest der Viertelstunde)' };
    }
  }
  return {
    ...base, mode: 'hold', reason: next >= 0 ? `Ladung aufsparen für ${hm(r.slots[next].start)} (${r.slots[next].price.toFixed(1)} Rp.)` : 'Ladung aufsparen',
  };
}

function planBattery({
  cfg, soc, slots, solarKwh = null, prev = null, nowMs, pvKwAt = null, loadKwAt = null, tz = 'Europe/Zurich', feedInRp = 0,
}) {
  const c = { ...DEFAULTS, ...(cfg || {}) };
  const none = { chargeSlots: [], reserveSlots: [] };
  if (!c.enabled) return { mode: 'normal', reason: 'Batteriesteuerung ausgeschaltet', ...none };
  if (soc === null || soc === undefined || !Number.isFinite(Number(soc))) {
    return {
      mode: 'normal', reason: 'SoC unbekannt', unknown: 'soc', ...none,
    };
  }
  // Notstrom-Reserve: Liegt der Ladestand beim Einschalten darunter, wird einmal sofort bis zur Reserve geladen, egal zu welchem Preis. Danach
  // gilt die normale Planung mit der Reserve als unterer Grenze (siehe `decideBattery`); nachgeladen wird erst deutlich darunter.
  const backup = backupSoc(c);
  if (backup !== null && Number(soc) < backup) {
    // begonnenes Nachladen läuft bis zur Reserve; eine erhöhte Reserve zählt wie neu eingeschaltet
    const held = !!(prev && prev.reserve && !prev.refill && !(prev.reserveSoc < backup));
    if (!held || backup - Number(soc) >= Math.min(BACKUP_REFILL_GAP_PCT, backup / 4)) {
      // Für die Anzeige: nach dem Nachladen gilt wieder die normale Planung ab der Reserve
      const after = planBattery({
        cfg, soc: backup, slots, solarKwh, prev: { mode: null, reserve: true }, nowMs, pvKwAt, loadKwAt, tz, feedInRp,
      });
      return {
        chargeSlots: after.chargeSlots, reserveSlots: after.reserveSlots, mode: 'charge', reason: `Notstrom-Reserve: laden bis ${backup} %`, targetEff: backup, refill: true,
      };
    }
  }
  const horizonMs = nowMs + c.lookaheadHours * HOUR_MS;
  const window = slotsBetween(slots, nowMs, horizonMs);
  if (!window.length) {
    return {
      mode: 'normal', reason: 'keine Preise', unknown: 'prices', ...none,
    };
  }

  if (c.reserveMode === 'auto' && c.capacityKwh > 0) {
    return decideBySchedule({
      c, soc, slots, nowMs, pvKwAt, loadKwAt, feedInRp, tz, prev, solarInfo: solarKwh !== null ? { solarKwh: round1(solarKwh) } : {},
    });
  }
  const solarLimit = Number(c.solarLimitKwh) > 0 ? Number(c.solarLimitKwh) : 0;
  const { target, blocked } = effectiveTarget({ ...c, solarLimitKwh: solarLimit }, solarKwh);
  const solarInfo = solarLimit > 0 && solarKwh !== null
    ? { solarKwh: round1(solarKwh), solarLimitKwh: solarLimit } : {};
  const suffix = blocked
    ? ` - Sonne ${solarKwh.toFixed(1)} kWh, kein Netzladen` : '';

  // --- Laden ---
  let chargeSlots = [];
  let isChargeNow = false;
  let committed = false;
  const chargePowerW = Number(c.chargePowerKw) * 1000;
  if (!blocked && Number(soc) < target && c.capacityKwh > 0 && chargePowerW > 0) {
    const neededKwh = ((target - Number(soc)) / 100) * c.capacityKwh;
    const hoursNeeded = (neededKwh * 1000) / chargePowerW;
    const selected = selectCheapest(window, hoursNeeded, true);
    chargeSlots = pick(window, selected);
    isChargeNow = selectedNow(selected, window, nowMs);
    // Begonnenen Ladeslot zu Ende laden (kein Minutentakt-Flattern am Ende der Ladung).
    if (!isChargeNow && c.commitSlot && prev && prev.mode === 'charge' && !prev.refill) { // Nachladen der Notstrom-Reserve endet an der Reserve
      const cur = currentSlot(window, nowMs);
      if (cur && prev.slotStart === cur.start) {
        isChargeNow = true; committed = true;
      }
    }
  }

  // --- Was die Batterie sonst tut (Reserve für die teuersten Stunden) ---
  let otherwise = { mode: 'normal', reason: blocked ? suffix.replace(/^ - /, '') : 'nichts zu tun', reserveSlots: [] };
  if (c.reserveHours > 0) {
    const selected = selectExpensive(window, c.reserveHours);
    const reserveSlots = pick(window, selected);
    otherwise = selectedNow(selected, window, nowMs)
      ? { mode: 'normal', reason: `teure Zeit: entladen${suffix}`, reserveSlots }
      : { mode: 'hold', reason: `Reserve für teure Stunden${suffix}`, reserveSlots };
  }

  // --- Morgen überbrücken (nur wenn die Solar-Grenze das Netzladen sonst verhindert) ---
  if (blocked && !isChargeNow) {
    const br = bridgePlan({
      c, soc, window, reserveSlots: otherwise.reserveSlots, pvKwAt, loadKwAt, nowMs,
    });
    // Rechnung immer mitgeben (Vorschau), Laden nur bei Bedarf
    if (br) otherwise = { ...otherwise, bridgeInfo: { ...br, chargeSlots: undefined } };
    if (br && br.status === 'charge') {
      const cur = currentSlot(window, nowMs);
      let now = !!(cur && br.chargeSlots.some((s) => s.start === cur.start));
      let committedBridge = false;
      if (!now && c.commitSlot && prev && prev.mode === 'charge' && cur && prev.slotStart === cur.start && Number(soc) < br.target) {
        now = true; committedBridge = true;
      }
      const lp = localParts(new Date(br.untilMs), tz);
      const until = `${String(lp.hour).padStart(2, '0')}:${String(lp.minute).padStart(2, '0')}`;
      const why = `Morgen überbrücken: ${br.target} % bis Sonne (${until})`;
      if (now) {
        return {
          mode: 'charge',
          reason: committedBridge ? `Ladeviertelstunde zu Ende (${why})` : why,
          deniedMode: otherwise.mode,
          deniedReason: otherwise.reason,
          chargeSlots: br.chargeSlots,
          reserveSlots: otherwise.reserveSlots,
          targetEff: br.target,
          bridge: { target: br.target, untilMs: br.untilMs },
          bridgeInfo: otherwise.bridgeInfo,
          ...solarInfo,
        };
      }
      chargeSlots = br.chargeSlots;
      otherwise = { ...otherwise, bridge: { target: br.target, untilMs: br.untilMs } };
    }
  }

  if (isChargeNow) {
    return {
      mode: 'charge',
      reason: committed ? 'Ladeviertelstunde zu Ende' : 'günstige Zeit: laden',
      deniedMode: otherwise.mode,
      deniedReason: otherwise.reason,
      chargeSlots,
      reserveSlots: otherwise.reserveSlots,
      targetEff: target,
      ...solarInfo,
    };
  }
  return {
    mode: otherwise.mode,
    reason: otherwise.reason,
    chargeSlots,
    reserveSlots: otherwise.reserveSlots,
    targetEff: otherwise.bridge ? otherwise.bridge.target : target,
    ...(otherwise.bridge ? { bridge: otherwise.bridge } : {}),
    ...(otherwise.bridgeInfo ? { bridgeInfo: otherwise.bridgeInfo } : {}),
    ...solarInfo,
  };
}

/**
 * Entscheid der Batterie. An oder unter dem unteren Ladestand (`floorSoc`) wird nie entladen: auch nicht mit festen Stunden, wenn gerade teure
 * Zeit ist, und nicht, wenn die Preise fehlen (halten lässt die Sonne weiter laden). Eine eingeschaltete Notstrom-Reserve hebt diese Grenze an.
 */
function decideBattery(p) {
  const c = { ...DEFAULTS, ...(p.cfg || {}) };
  const low = Number(c.floorSoc) || 0;
  const backup = backupSoc(c);
  const floor = Math.max(low, backup || 0);
  // Die Notstrom-Reserve hebt die untere Grenze an; liegt sie über dem Lade-Ziel, gilt sie auch dafür
  // Der Puffer der Planung kommt nicht obendrauf: es gilt der höhere Wert (Untergrenze plus Puffer oder Reserve), nicht die Summe
  const cfg = backup === null ? c : {
    ...c, floorSoc: floor, bufferPct: Math.max(0, low + Math.max(0, Number(c.bufferPct) || 0) - floor), targetSoc: Math.max(Number(c.targetSoc) || 0, backup),
  };
  const r = planBattery({ ...p, cfg });
  if (backup !== null) Object.assign(r, { backupReserve: true, reserveSoc: backup });
  if (c.enabled === false || r.mode !== 'normal' || r.unknown === 'soc' || !(floor > 0) || Number(p.soc) > floor) return r;
  const { unknown, ...rest } = r;
  const reason = backup !== null && backup >= low ? `Notstrom-Reserve: hält mind. ${backup} %` : `unterer Ladestand ${floor} % erreicht: wird nicht entladen`;
  return { ...rest, mode: 'hold', reason };
}

module.exports = {
  decideBattery, decideBySchedule, effectiveTarget, bridgePlan, DEFAULTS,
};
