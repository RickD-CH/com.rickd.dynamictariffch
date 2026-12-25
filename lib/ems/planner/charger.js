'use strict';

/**
 * Wallbox-Planer: Solar-Überschuss laden mit Ampere-Stufen, Phasenumschaltung,
 * Batterie-Schutz und "Akku voll"-Regel.
 *
 * Reine, zustandsbehaftete Funktion: gibt BEFEHLE zurück (start / set / stop), führt keine aus.
 *
 * Umfang (eine Wallbox): Sofortladen (charge_now), Batterie-Hartstopp samt Überlauf-Ausnahme,
 * Solar-Überschuss-Schleife, Prognose-Sperre, Akku-voll-Regel, Anlauf-Wache.
 * Das preisoptimierte Netzladen bis zur Abfahrt plant `carSchedule.js` (Ziel-Ladestand oder, ohne Ladestand,
 * Energie je Abfahrt); der Runner reicht dessen Viertelstunden hier als Sofortladen herein.
 *
 * Schattenmodus (`shadow: true`): Der Planer steuert nichts. Damit der Vergleich mit dem echten
 * Verhalten sinnvoll bleibt, übernimmt er den Ist-Zustand des Laders (Strom, Phasen) jeden Takt
 * aus der Messung, statt seinen eigenen Befehlen zu glauben. Die Anlauf-Wache entfällt dann.
 */

const AMPS_LADDER = Array.from({ length: 27 }, (_, i) => 6 + i); // 6..32 A
const C = Object.freeze({
  STEP_HOLD_MS: 30_000,
  IMPORT_HOLD_MS: 60_000,
  FLIP_COOLDOWN_MS: 5 * 60_000,
  PHASE_SWITCH_COOLDOWN_MS: 10 * 60_000,
  PHASE_HOLD_MS: 60_000, // so lange muss die Lage anhalten, bevor laufend die Phasenzahl wechselt
  FIRST_1PH_MAX_AMPS: 15, // erster einphasiger Befehl: manche Wallbox-Apps wechseln erst unter rund 3,6 kW auf eine Phase
  CHARGER_START_GRACE_MS: 90_000,
  CHARGER_START_GIVEUP_MS: 5 * 60_000,
  CHARGER_IGNORED_BACKOFF_MS: 5 * 60_000,
  CHARGER_IGNORED_BACKOFF_MAX_MS: 30 * 60_000,
  CHARGER_LIVE_W: 500,
  FORCED_RETRY_MS: Object.freeze([90_000, 5 * 60_000]), // verlangtes Laden ohne Leistung: Befehl wiederholen
  FORCED_RETRY_EVERY_MS: 30 * 60_000, // danach in diesem Abstand
  FORCED_RAN_MS: 2 * 60_000, // so lange geladen = die Wallbox hat den Befehl befolgt
  IMPORT_ACT_W: 200,
  EXPORT_GUARD_W: 200,
  UP_MARGIN_W: 250,
  MIN_3PH_W: 6 * 3 * 230,
  PHASE_UP_MARGIN_W: 3 * 230,
  MIN_CHARGE_W: 6 * 230,
  OVERFLOW_KEEP_W: (6 * 230) / 2,
  OVERFLOW_START_W: 6 * 230 + (6 * 230) / 2,
  BAT_FULL_ON_PCT: 97,
  BAT_FULL_GAP_PCT: 4,
  BAT_FULL_SETTLE_W: 100,
  BAT_FULL_SETTLE_MS: 15 * 60_000,
  GATE_PAUSE_MS: 15 * 60_000, // nach einem Stopp durch die Prognose-Sperre
  VOLT: 230,
});

function makeChargerState() {
  return {
    currentAmps: null,
    currentPhases: null,
    pendingStepAmps: null,
    pendingStepPhases: null,
    pendingStepSince: null,
    pendingDownSince: null,
    lastDownStepAt: null,
    lastPhaseSwitchAt: null,
    phaseSince: null, // seit wann eine andere Phasenzahl passen würde
    fromForced: false, // zuvor verlangtes Laden: Phasenwechsel ohne Warten
    commandedSince: null,
    startRetried: false,
    startBlockedUntil: null,
    ignoredStreak: 0,
    gateStopAt: null, // Laden mit Sonne wegen der Prognose-Sperre beendet: seit wann
    batFull: false,
    batFullSettleUntil: null,
    importSince: null,
    forceSince: null, // verlangtes Laden: seit wann ohne Leistung
    forceRetries: 0,
    forceDrawSince: null,
    forceRan: false,
    forceWarning: false, // in diesem Ladeblock wird gewarnt
    forceWarned: false, // seit dem Einstecken schon gewarnt
    forceDone: false, // lief und endete von selbst: bis zum Abstecken in Ruhe lassen
  };
}

// ---------------------------------------------------------------- Batterie-Hilfen

/** Anteil des Überschusses für Geräte (0..1), linear über den SoC; null = Rampe nicht konfiguriert. */
function surplusShare(share, soc) {
  const lo = Number(share && share.socLow) || 0;
  const hi = Number(share && share.socHigh) || 0;
  if (!(hi > lo) || soc === null || soc === undefined) return null;
  const pctLo = (Number(share.pctLow) || 0) / 100;
  const pctHi = (share.pctHigh === undefined ? 100 : Number(share.pctHigh)) / 100;
  if (soc < lo) return 0;
  const t = Math.min(1, Math.max(0, (soc - lo) / (hi - lo)));
  return Math.min(1, Math.max(0, pctLo + t * (pctHi - pctLo)));
}

/**
 * Hält die Prognose-Sperre das Auto zurück? Nur unter der oberen Grenze der Rampe, dort aber auch ein laufendes Laden mit Sonne: Fällt die
 * Batterie darunter, gilt der Anteil nicht mehr. Ab der Grenze gilt die eingestellte Aufteilung, auch an einem schwachen Sonnentag.
 * Ohne Rampe gibt es keine Grenze: dort hält die Sperre nur neue Starts zurück. Verlangtes Laden (Sofortladen, Ziel) ist nicht betroffen.
 */
function gateHoldsCar(gateBlocked, share, soc, running = false) {
  if (gateBlocked !== true) return false;
  if (surplusShare(share, soc) === null) return !running;
  return soc < Number(share.socHigh);
}

/**
 * Stand der Prognose-Sperre für das Auto: 'wait' = unter der oberen Grenze, 'pause' = darüber, aber das Laden wurde vor weniger als 15 Minuten
 * beendet, null = nicht gesperrt. Die Pause verhindert dauerndes Schalten, wenn der Hausverbrauch stark schwankt (simuliert mit Verbrauchsspitzen:
 * 12 bis 24 Starts in 4 Stunden ohne, 5 bis 9 mit Pause; 2 Prozentpunkte Aufschlag halfen kaum).
 */
function gateState(st, gateBlocked, share, soc, now) {
  const running = (st.currentAmps ?? 0) > 0;
  if (gateHoldsCar(gateBlocked, share, soc, running)) return 'wait';
  return gateBlocked === true && !running && st.gateStopAt !== null && now - st.gateStopAt < C.GATE_PAUSE_MS ? 'pause' : null;
}

/** Wie viel MEHR als der aktuelle Export die Geräte ziehen dürfen (W), oder null. */
function shareBudgetW(share, soc, pvW, gridW, batteryW = null) {
  const s = surplusShare(share, soc);
  if (s === null || pvW === null || gridW === null) return null;
  const exportW = Math.max(0, -gridW);
  const claimW = Math.max(0, Math.round(Math.max(0, pvW) * s - exportW));
  if (typeof batteryW !== 'number') return claimW;
  return Math.min(claimW, Math.max(0, Math.round(batteryW)));
}

/** Obergrenze für die Gesamtleistung aller Geräte (W) oder null ohne Rampe. */
function rampAllowanceW(share, soc, pvW) {
  const s = surplusShare(share, soc);
  if (s === null || pvW === null) return null;
  return Math.max(0, Math.round(Math.max(0, pvW) * s));
}

/** Hartstopp-Schwelle: ist die Rampe konfiguriert, ist ihr unterer Punkt die Schwelle. */
function batteryLow(share, soc, hasBattery) {
  const lo = Number(share && share.socLow) || 0;
  const rampOn = (Number(share && share.socHigh) || 0) > lo;
  const hardStop = rampOn ? lo : Number(share && share.minSoc) || 0;
  const socKnown = soc !== null && soc !== undefined;
  if (!socKnown) return hasBattery === true && (rampOn || hardStop > 0);
  return hardStop > 0 && soc < hardStop;
}

// ---------------------------------------------------------------- Phasen und Stufen

function bestPhases(budgetW, currentPhases = 1, fullBattery = false, minAmps = 6) {
  const shift = fullBattery ? 3 * C.VOLT : 0;
  const min3W = Math.max(C.MIN_3PH_W, minAmps * 3 * C.VOLT); // mit höherem Mindeststrom braucht es für drei Phasen mehr
  if (currentPhases === 3) return budgetW >= min3W - shift ? 3 : 1;
  return budgetW >= (min3W + C.PHASE_UP_MARGIN_W - shift) ? 3 : 1;
}

/** Hauptsicherung: höchste Stufe, die noch unter die Netzbezugsgrenze passt. */
function gridClaimAmps(env, minAmps, desiredAmps, phases, currentDrawW = 0) {
  const limitKw = Number(env.gridImportLimitKw) || 0;
  if (limitKw <= 0) return desiredAmps;
  const baselineW = (env.gridCommittedW || 0) - Math.max(0, currentDrawW);
  const headroomW = limitKw * 1000 - baselineW;
  let granted = 0;
  for (const a of AMPS_LADDER) {
    if (a >= minAmps && a <= desiredAmps && a * phases * C.VOLT <= headroomW) granted = a;
  }
  env.gridCommittedW = baselineW + granted * phases * C.VOLT;
  return granted;
}

// ---------------------------------------------------------------- Befehle

function cmdStop(st, cmds, now) {
  cmds.push({ type: 'stop' });
  st.currentAmps = null; st.pendingStepAmps = null; st.pendingStepSince = null;
  st.pendingDownSince = null; st.currentPhases = null; st.commandedSince = null;
  st.startRetried = false; st.lastDownStepAt = now;
  st.phaseSince = null; st.fromForced = false;
  resetForced(st);
}

function resetForced(st) {
  if (st.forceWarning) st.forceWarned = true;
  st.forceWarning = false;
  st.forceSince = null; st.forceRetries = 0; st.forceDrawSince = null; st.forceRan = false;
}

/**
 * Überwacht verlangtes Laden (Sofortladen, günstige Viertelstunden): sonst bekäme die Wallbox den Befehl nur einmal.
 * Nimmt sie keine Leistung, wird er nach 90 s, nach 5 min und dann alle 30 min wiederholt; ab 5 min gilt die Warnung.
 * Lief das Laden richtig und endet von selbst (Auto voll, Ladeziel, am Gerät gestoppt), bleibt es bis zum Abstecken ruhig.
 * @returns {boolean} true = warnen
 */
function watchForced(charger, st, cmds, now, amps, phases, carFull) {
  const w = Object.prototype.hasOwnProperty.call(charger, 'rawPowerW') ? charger.rawPowerW : charger.powerW;
  if (!Number.isFinite(w)) return false;
  if (w >= C.CHARGER_LIVE_W) {
    if (st.forceDrawSince === null) st.forceDrawSince = now;
    if (now - st.forceDrawSince >= C.FORCED_RAN_MS) st.forceRan = true;
    st.forceSince = null; st.forceRetries = 0; st.forceDone = false; st.forceWarned = false; st.forceWarning = false;
    return false;
  }
  st.forceDrawSince = null;
  if (st.forceRan) st.forceDone = true;
  if (st.forceDone || carFull) {
    st.forceSince = null; return false;
  }
  if (st.forceSince === null) st.forceSince = now;
  const silentMs = now - st.forceSince;
  const steps = C.FORCED_RETRY_MS;
  const n = st.forceRetries;
  const dueMs = n < steps.length ? steps[n] : steps[steps.length - 1] + (n - steps.length + 1) * C.FORCED_RETRY_EVERY_MS;
  if (silentMs >= dueMs && !cmds.length) {
    st.forceRetries += 1;
    cmds.push({ type: 'start' }, { type: 'set', amps, phases });
  }
  // Je Einstecken nur einmal warnen, nicht bei jedem weiteren Ladeblock
  const warn = silentMs >= C.CHARGER_START_GIVEUP_MS && !st.forceWarned;
  if (warn) st.forceWarning = true;
  return warn;
}

function cmdSet(st, cmds, amps, phases) {
  if (st.currentAmps === null) cmds.push({ type: 'start' });
  cmds.push({ type: 'set', amps, phases });
  st.currentAmps = amps;
  st.currentPhases = phases;
}

// ---------------------------------------------------------------- Akku-voll-Regel

function fullBatteryRule(charger, st, battery, gridW, sustainedImport, budgetW, now) {
  const soc = battery ? battery.soc : null;
  const batW = battery ? battery.powerW : null;
  const known = charger.batFullTopUp !== false
    && typeof soc === 'number' && Number.isFinite(soc)
    && typeof batW === 'number' && Number.isFinite(batW);
  const onPct = Number.isFinite(charger.batFullOnPct) ? charger.batFullOnPct : C.BAT_FULL_ON_PCT;
  const offPct = Number.isFinite(charger.batFullOffPct) ? charger.batFullOffPct : onPct - C.BAT_FULL_GAP_PCT;
  const settleMs = Math.max(C.BAT_FULL_SETTLE_MS, (charger.stepDownHoldMs || 0) + 5 * 60_000);
  const running = (st.currentAmps ?? 0) > 0;
  const was = st.batFull === true;
  const full = known && (was ? soc >= offPct : soc >= onPct);
  if (full !== was) {
    st.batFull = full;
    st.batFullSettleUntil = full ? null : now + settleMs;
  }
  if (!known) {
    st.batFullSettleUntil = null; return null;
  }
  if (sustainedImport || (gridW !== null && gridW >= C.IMPORT_ACT_W)) return null;
  const dischargeW = batW < 0 ? -batW : 0;
  const baseW = Math.max(0, budgetW - dischargeW);
  if (full) return { baseW, roundUp: true };
  if (st.batFullSettleUntil) {
    if (!running || now >= st.batFullSettleUntil || dischargeW < C.BAT_FULL_SETTLE_W) {
      st.batFullSettleUntil = null;
      return null;
    }
    return { baseW, roundUp: false };
  }
  return null;
}

// ---------------------------------------------------------------- Stufenregler

function stepCharger(charger, st, budgetW, now, gridW, forcedDown, rule, cmds, shadow) {
  const configPhases = charger.phases;
  let cur = st.currentAmps ?? 0;
  const measuredW = Object.prototype.hasOwnProperty.call(charger, 'rawPowerW') ? charger.rawPowerW : charger.powerW;
  const hasMeter = Number.isFinite(measuredW);
  const drawnW = hasMeter ? measuredW : 0;
  if (drawnW >= C.CHARGER_LIVE_W) {
    st.commandedSince = null; st.startRetried = false; st.startBlockedUntil = null; st.ignoredStreak = 0;
    if (cur === 0) {
      const ph = st.currentPhases ?? charger.measuredPhases ?? configPhases; // gemessen, sonst gälte einphasiges Laden als dreiphasig
      cur = Math.max(charger.minAmps, Math.round(drawnW / (ph * C.VOLT)));
      st.currentAmps = cur; st.currentPhases = ph;
    }
  }

  // Anlauf-Wache (Lader ignoriert den Start). Im Schattenmodus entfällt sie: dort wird nichts gestartet.
  if (!shadow && cur > 0 && hasMeter && drawnW < C.CHARGER_LIVE_W) {
    if (st.commandedSince === null) st.commandedSince = now;
    const silentMs = now - st.commandedSince;
    const heldPhases = st.currentPhases ?? configPhases;
    const held = { amps: cur, phases: heldPhases, allocatedW: cur * heldPhases * C.VOLT };
    if (silentMs >= C.CHARGER_START_GIVEUP_MS) {
      st.ignoredStreak += 1;
      const backoffMs = Math.min(C.CHARGER_IGNORED_BACKOFF_MAX_MS,
        C.CHARGER_IGNORED_BACKOFF_MS * (2 ** (st.ignoredStreak - 1)));
      cmdStop(st, cmds, now);
      st.startBlockedUntil = now + backoffMs;
      return { amps: 0, phases: heldPhases, allocatedW: 0 };
    }
    if (silentMs >= C.CHARGER_START_GRACE_MS && !st.startRetried) {
      st.startRetried = true;
      st.currentAmps = null;
      cmdSet(st, cmds, held.amps, heldPhases);
      return held;
    }
    return held;
  }
  if (cur === 0 && st.startBlockedUntil && now < st.startBlockedUntil) {
    return { amps: 0, phases: configPhases, allocatedW: 0 };
  }

  // --- Phasen ---
  // Laufend wird erst gewechselt, wenn die Lage PHASE_HOLD_MS anhält. Sofort geht es nach verlangtem Laden
  // (Sofortladen, günstige Viertelstunden) und nach unten bei anhaltendem Netzbezug.
  const fromForced = st.fromForced === true;
  st.fromForced = false;
  let phases = configPhases;
  if (charger.phaseSwitch) {
    const currentPhases = st.currentPhases ?? configPhases;
    const phaseW = rule ? rule.baseW : budgetW;
    const fullUp = !!(rule && rule.roundUp);
    // Aus dem Stillstand gilt für drei Phasen die höhere Einschaltschwelle.
    let targetPhases = bestPhases(phaseW, cur > 0 ? currentPhases : 1, fullUp, charger.minAmps);
    // Auf drei Phasen nur, wenn der Hausanschluss auf allen genug Platz hat
    if (targetPhases === 3 && charger.allow3ph === false && !(cur > 0 && currentPhases === 3)) targetPhases = 1;
    if (cur === 0) {
      phases = targetPhases; st.phaseSince = null;
    } else if (targetPhases === currentPhases) {
      phases = currentPhases; st.phaseSince = null;
    } else {
      phases = currentPhases;
      const down = targetPhases === 1;
      const cooldownOver = !st.lastPhaseSwitchAt || (now - st.lastPhaseSwitchAt) >= C.PHASE_SWITCH_COOLDOWN_MS;
      if (st.phaseSince === null) st.phaseSince = now;
      const held = fromForced || (down && forcedDown) || (now - st.phaseSince) >= C.PHASE_HOLD_MS;
      const maxA = down ? Math.min(charger.maxAmps, C.FIRST_1PH_MAX_AMPS) : charger.maxAmps;
      const newLadder = AMPS_LADDER.filter((a) => a >= charger.minAmps && a <= maxA)
        .map((a) => ({ amps: a, watts: a * targetPhases * C.VOLT }));
      const newFitW = fullUp ? phaseW + targetPhases * C.VOLT : phaseW;
      const newTarget = [...newLadder].reverse()
        .find((r) => (fullUp ? r.watts < newFitW : r.watts <= newFitW))
        // Reicht es auch einphasig nicht: nur bei Export auf die kleinste Stufe, sonst unten direkt stoppen.
        ?? (gridW !== null && gridW <= -C.EXPORT_GUARD_W ? newLadder[0] : undefined);
      // Runter darf auch in der Sperrzeit (sonst bliebe nur Stoppen), rauf erst nach ihr und nie bei Netzbezug.
      if (newTarget && (down || (cooldownOver && !forcedDown))) {
        if (held) {
          st.currentPhases = targetPhases; st.lastPhaseSwitchAt = now; st.phaseSince = null;
          st.pendingStepAmps = null; st.pendingStepSince = null; st.pendingDownSince = null;
          cmdSet(st, cmds, newTarget.amps, targetPhases);
          return { amps: newTarget.amps, phases: targetPhases, allocatedW: newTarget.amps * targetPhases * C.VOLT };
        }
        if (down) {
          // Bis zum Wechsel dreiphasig weiterladen, nach der Halte-Zeit auf der kleinsten Stufe.
          st.pendingStepAmps = null; st.pendingStepSince = null;
          if (!st.pendingDownSince) st.pendingDownSince = now;
          if (cur > charger.minAmps && (now - st.pendingDownSince) >= (charger.stepDownHoldMs || 0)) {
            cmdSet(st, cmds, charger.minAmps, currentPhases);
          }
          return { amps: st.currentAmps, phases: currentPhases, allocatedW: st.currentAmps * currentPhases * C.VOLT };
        }
      }
    }
  }

  // --- Stufenleiter ---
  const max1ph = cur > 0 ? 16 : C.FIRST_1PH_MAX_AMPS;
  const maxA = (charger.phaseSwitch && phases === 1) ? Math.min(charger.maxAmps, max1ph) : charger.maxAmps;
  const ladder = AMPS_LADDER.filter((a) => a >= charger.minAmps && a <= maxA)
    .map((a) => ({ amps: a, watts: a * phases * C.VOLT }));
  const roundUp = !!(rule && rule.roundUp);
  const fitW = rule ? (roundUp ? rule.baseW + phases * C.VOLT : rule.baseW) : budgetW;
  const fits = (r) => (roundUp ? r.watts < fitW : r.watts <= fitW);
  let target = null;
  for (const r of ladder) if (fits(r)) target = r;

  if (!target) {
    if (cur > 0) {
      if (!forcedDown && gridW !== null && gridW <= -C.EXPORT_GUARD_W) {
        const minRung = ladder[0];
        if (minRung) {
          if (minRung.amps !== cur) cmdSet(st, cmds, minRung.amps, phases);
          return { amps: minRung.amps, phases, allocatedW: minRung.amps * phases * C.VOLT };
        }
      }
      cmdStop(st, cmds, now);
    }
    return { amps: 0, phases, allocatedW: 0 };
  }

  if (forcedDown && target.amps < cur) {
    st.pendingStepAmps = null; st.pendingStepSince = null; st.pendingDownSince = null;
    st.lastDownStepAt = now;
    cmdSet(st, cmds, target.amps, phases);
    return { amps: target.amps, phases, allocatedW: target.amps * phases * C.VOLT };
  }

  const hold = { amps: cur, phases, allocatedW: cur * phases * C.VOLT };

  if (target.amps > cur) {
    st.pendingDownSince = null;
    const okCooldown = cur > 0 || !st.lastDownStepAt || (now - st.lastDownStepAt) >= C.FLIP_COOLDOWN_MS;
    if (!okCooldown) return hold;
    let up = target;
    if (cur > 0) {
      up = [...ladder].reverse().find((r) => r.amps > cur
        && (roundUp ? fits(r) : (r.watts + C.UP_MARGIN_W) <= fitW)) ?? null;
      if (!up) {
        st.pendingStepAmps = null; st.pendingStepSince = null; return hold;
      }
    }
    if (st.pendingStepAmps !== up.amps || st.pendingStepPhases !== phases) {
      st.pendingStepAmps = up.amps; st.pendingStepPhases = phases; st.pendingStepSince = now;
      return hold;
    }
    const stepHoldMs = charger.stepHoldMs || C.STEP_HOLD_MS;
    if ((now - st.pendingStepSince) < stepHoldMs) return hold;
    st.pendingStepAmps = null; st.pendingStepSince = null;
    cmdSet(st, cmds, up.amps, phases);
    return { amps: up.amps, phases, allocatedW: up.amps * phases * C.VOLT };
  }

  if (target.amps < cur) {
    if (gridW !== null && gridW <= -C.EXPORT_GUARD_W) {
      st.pendingStepAmps = null; st.pendingStepSince = null; st.pendingDownSince = null;
      return hold;
    }
    const downHoldMs = charger.stepDownHoldMs || 0;
    if (downHoldMs > 0) {
      if (!st.pendingDownSince) st.pendingDownSince = now;
      if ((now - st.pendingDownSince) < downHoldMs) {
        st.pendingStepAmps = null; st.pendingStepSince = null;
        return hold;
      }
    }
    st.pendingStepAmps = null; st.pendingStepSince = null; st.pendingDownSince = null;
    st.lastDownStepAt = now;
    cmdSet(st, cmds, target.amps, phases);
    return { amps: target.amps, phases, allocatedW: target.amps * phases * C.VOLT };
  }

  st.pendingStepAmps = null; st.pendingStepSince = null; st.pendingDownSince = null;
  return { amps: target.amps, phases, allocatedW: target.amps * phases * C.VOLT };
}

// ---------------------------------------------------------------- Entscheid pro Takt

const WARN_IGNORED = 'Wallbox lädt nicht: Lademodus der Wallbox und das Auto prüfen';

/**
 * @param {object} p
 * @param {object} p.charger  { id, connected, powerW, rawPowerW, maxAmps, minAmps, phases, phaseSwitch,
 *                              stepHoldMs, stepDownHoldMs, batFullTopUp, batFullOnPct, batFullOffPct }
 * @param {object} p.st       Zustand aus makeChargerState() (wird verändert)
 * @param {object} p.env      { gridW, pvW, houseW, battery:{soc,powerW}, hasBattery, share:{socLow,socHigh,
 *                              pctLow,pctHigh,minSoc}, chargeNow, forecastGateBlocks, gridImportLimitKw }
 * @param {number} p.now      ms
 * @param {boolean} [p.shadow]
 * @returns {{ mode:string, text:string, allocatedW:number, commands:object[], budgetW:number|null }}
 */
function evaluateCharger({
  charger, st, env, now, shadow = true,
}) {
  const cmds = [];
  const out = (mode, text, allocatedW = 0, budgetW = null) => ({
    mode, text, allocatedW, commands: cmds, budgetW,
  });
  const battery = env.battery || { soc: null, powerW: null };
  const socStr = battery.soc !== null && battery.soc !== undefined ? ` · Bat ${Math.round(battery.soc)}%` : '';
  const { gridW } = env;

  // Schattenmodus: Ist-Zustand aus der Messung übernehmen.
  if (shadow) {
    const drawn = Number.isFinite(charger.rawPowerW) ? charger.rawPowerW : 0;
    if (drawn >= C.CHARGER_LIVE_W) {
      const ph = env.chargerPhases || st.currentPhases || charger.phases;
      st.currentPhases = ph;
      st.currentAmps = Math.max(charger.minAmps, Math.round(drawn / (ph * C.VOLT)));
    } else {
      st.currentAmps = null;
    }
  }

  if (charger.enabled === false) return out('idle', 'vom EMS nicht gesteuert');

  if (!charger.connected) {
    st.forceDone = false; st.gateStopAt = null;
  }
  if (!charger.connected || env.chargeNow !== true) resetForced(st);
  if (!charger.connected) st.forceWarned = false;

  // P0: Sofortladen
  if (env.chargeNow === true) {
    if (!charger.connected) return out('idle', `kein EV verbunden${socStr}`);
    // Lädt es einphasig und auf drei Phasen ist am Hausanschluss zu wenig frei, bleibt es einphasig
    const stay1 = charger.allow3ph === false && st.currentPhases === 1 && (st.currentAmps ?? 0) > 0;
    const phases = charger.phaseSwitch ? (stay1 ? 1 : 3) : charger.phases;
    const granted = gridClaimAmps(env, charger.minAmps, charger.maxAmps, phases, charger.powerW);
    if (granted <= 0) {
      if (st.currentAmps !== null) cmdStop(st, cmds, now);
      return out('instant_ev', 'Netzbezugsgrenze erreicht');
    }
    if (st.currentAmps !== granted || st.currentPhases !== phases) cmdSet(st, cmds, granted, phases);
    st.fromForced = true; st.phaseSince = null;
    const carFull = Number.isFinite(env.carSoc) && env.carSoc >= 99;
    const ignored = !shadow && watchForced(charger, st, cmds, now, granted, phases, carFull);
    const forced = out('instant_ev', `${granted}A/${phases}ph`, granted * phases * C.VOLT);
    return ignored ? { ...forced, warning: WARN_IGNORED } : forced;
  }

  // P1: Batterie-Priorität
  const batLow = batteryLow(env.share, battery.soc, env.hasBattery);
  let overflow = false;
  if (batLow) {
    // Die Batterie nimmt (gemessen) nicht alles auf: sie entlädt nicht, und trotzdem geht Strom ins Netz
    const notDischarging = Number.isFinite(battery.powerW) && battery.powerW > -C.BAT_FULL_SETTLE_W;
    const exportSurplusW = gridW !== null ? -gridW : 0;
    const running = (st.currentAmps ?? 0) > 0;
    const threshold = running ? C.EXPORT_GUARD_W : C.OVERFLOW_START_W;
    const hasOverflow = notDischarging && battery.soc !== null && battery.soc !== undefined && exportSurplusW >= threshold;
    if (!hasOverflow) {
      const measuredW = Object.prototype.hasOwnProperty.call(charger, 'rawPowerW') ? charger.rawPowerW : charger.powerW;
      const drawing = Number.isFinite(measuredW) && measuredW >= C.CHARGER_LIVE_W;
      if (st.currentAmps !== null || drawing) cmdStop(st, cmds, now);
      if (battery.soc === null || battery.soc === undefined) return out('battery_priority', 'Batterie nicht lesbar');
      return out('battery_priority', `Auto lädt mit Sonne ab ${env.share.socLow || env.share.minSoc} % (jetzt ${Math.round(battery.soc)} %)`);
    }
    overflow = true;
  }

  // P2: kein EV
  if (!charger.connected) {
    st.importSince = null; st.startBlockedUntil = null; st.ignoredStreak = 0;
    if (st.currentAmps !== null) cmdStop(st, cmds, now);
    const surplus = gridW !== null ? Math.round(-gridW) : null;
    return out('idle', surplus !== null && surplus > 0
      ? `${surplus} W Überschuss${socStr}` : `kein Überschuss${socStr}`);
  }

  // Netzbezug-Wache (60 s)
  const importing = gridW !== null && gridW >= C.IMPORT_ACT_W;
  st.importSince = importing ? (st.importSince ?? now) : null;
  const sustainedImport = importing && (now - st.importSince) >= C.IMPORT_HOLD_MS;
  if (sustainedImport) st.importSince = null;

  // Budget
  const totalW = charger.powerW;
  const batDischarging = battery.powerW !== null && battery.powerW !== undefined && battery.powerW < 0;
  const batCharging = battery.powerW !== null && battery.powerW !== undefined && battery.powerW > 0;
  const batCorr = batDischarging && gridW !== null && gridW > 0 ? battery.powerW : 0;

  // Rampe: Anteil am Überschuss wird in den "virtuellen" Netzbezug eingerechnet
  const shareW = shareBudgetW(env.share, battery.soc, env.pvW, gridW, battery.powerW);
  let effGridW = gridW;
  if (shareW !== null && shareW > 0 && effGridW !== null) effGridW -= shareW;
  const allowanceW = rampAllowanceW(env.share, battery.soc, env.pvW);
  const socRampOn = surplusShare(env.share, battery.soc) !== null;

  let budgetW = totalW - (effGridW ?? 0) + batCorr;
  if (!socRampOn && !overflow && batCharging) budgetW += battery.powerW;
  if (!socRampOn && !overflow && env.pvW !== null && env.pvW !== undefined
      && env.houseW !== null && env.houseW !== undefined) {
    const pvBudgetW = Math.max(0, env.pvW - env.houseW);
    if (pvBudgetW > budgetW) budgetW = pvBudgetW;
  }
  if (allowanceW !== null) budgetW = Math.min(budgetW, Math.max(0, allowanceW));

  // Rest: was die Batterie nicht aufnimmt und sonst ins Netz ginge, bekommt das Auto auch unter den Grenzen (mit etwas Abstand; mit
  // Phasenumschaltung nur einphasig)
  const isCharging = (st.currentAmps ?? 0) > 0;
  const exportW = gridW !== null ? -gridW - (batDischarging ? -battery.powerW : 0) : 0; // was die Batterie abgibt, ist kein Rest
  let restW = exportW >= (isCharging ? C.EXPORT_GUARD_W : C.OVERFLOW_START_W) ? totalW + exportW - C.OVERFLOW_KEEP_W : 0;
  if (charger.phaseSwitch) restW = Math.min(restW, C.MIN_3PH_W - 1);
  budgetW = overflow ? restW : Math.max(budgetW, restW);

  if (env.forecastGateBlocks !== true) st.gateStopAt = null;
  const gate = gateState(st, env.forecastGateBlocks, env.share, battery.soc, now);
  if (gate === 'wait' && isCharging && st.fromForced !== true) st.gateStopAt = now;
  const gateBlocks = gate !== null;
  const chargerBudgetW = gateBlocks ? restW : budgetW;
  const rule = (overflow || gateBlocks) ? null
    : fullBatteryRule(charger, st, battery, gridW, sustainedImport, chargerBudgetW, now);

  const res = stepCharger(charger, st, chargerBudgetW, now, gridW, sustainedImport, rule, cmds, shadow);

  const batPw = battery.powerW !== null && battery.powerW !== undefined
    ? (battery.powerW >= 0 ? ` ↑${Math.round(battery.powerW)}W` : ` ↓${Math.round(Math.abs(battery.powerW))}W`) : '';
  if (res.allocatedW <= 0) {
    const text = overflow ? `Überschuss vorhanden · wartend${socStr}${batPw}`
      : gateBlocks ? `Prognose-Sperre · ${gate === 'pause' ? `Pause (${Math.ceil((C.GATE_PAUSE_MS - (now - st.gateStopAt)) / 60000)} min)` : 'Batterie wird geschont'}${socStr}${batPw}`
        : `kein Überschuss${socStr}${batPw}`;
    return out(overflow ? 'battery_priority' : 'holding', text, 0, chargerBudgetW);
  }
  const prefix = overflow || gateBlocks ? 'Überschuss · ' : (rule && rule.roundUp ? 'Akku voll · ' : '');
  return {
    ...out('solar_ev', `${prefix}${res.amps}A/${res.phases}ph${socStr}${batPw}`, res.allocatedW, chargerBudgetW),
    rest: overflow || gateBlocks, // nur, was sonst ins Netz ginge
  };
}

// ---------------------------------------------------------------- Fehlerfall (blind)

const FAILSAFE_MIN_MS = 60 * 1000; // so lange ohne Messwert: auf Mindeststrom
const FAILSAFE_STOP_MS = 5 * 60 * 1000; // so lange ohne Messwert: Laden stoppen

const FUSE_STOP_REPEAT_MS = 30 * 1000; // lädt die Wallbox trotz Stopp weiter: Stopp in diesem Abstand wiederholen

/**
 * Fehlerfall im Live-Betrieb: der Netzzähler (oder die Wallbox) ist nicht lesbar, das EMS regelt also blind.
 * Es greift nur ein, wenn es das Laden selbst gestartet hat (`st.currentAmps` gesetzt):
 *   ab 60 s ohne Messwert  auf Mindeststrom zurück
 *   ab 5 min ohne Messwert Laden stoppen (nicht bei ausdrücklich verlangtem Laden: `forced`, dann bleibt der Mindeststrom)
 * Reine Funktion mit Zustand: gibt die Befehle zurück und schreibt `st` fort.
 *
 * @param {{st:object, blindMs:number, minAmps:number, phases:number, forced:boolean, now:number}} p
 * @returns {{commands:object[], note:string}}
 */
/**
 * Hausanschluss-Schutz: höchstens `capAmps` (pro Phase). Darunter als der Mindeststrom: Stopp.
 * Greift nur, wenn das EMS das Laden selbst führt (`st.currentAmps` gesetzt); ersetzt sonst nichts.
 *
 * `before` ist der Zustand vor dem Entscheid dieses Laufs. Hat das EMS schon davor nicht geladen, ist nichts zu stoppen: der Entscheid
 * («sofort laden») wird verworfen und kein weiterer Stopp gesendet. Lädt die Wallbox trotzdem (`drawing`: von Hand gestartet, oder der
 * eigene Stopp hat nicht gewirkt: `own`), wird sie gestoppt, höchstens alle 30 s.
 * @returns {{ commands: object[], note: string }}
 */
function applyFuseCap({
  st, commands, capAmps, minAmps, phases, now, before = null, drawing = false, own = false,
}) {
  if (capAmps === null || capAmps === undefined) return { commands, note: '' };
  const leads = (s) => s.currentAmps !== null && s.currentAmps !== undefined;
  const led = leads(before || st);
  if (!led && capAmps < minAmps && (leads(st) || (drawing && own))) {
    if (commands.some((c) => c.type === 'stop')) return { commands, note: '' };
    const out = [];
    Object.assign(st, before);
    if (drawing && (!Number.isFinite(st.fuseStopAt) || now - st.fuseStopAt >= FUSE_STOP_REPEAT_MS)) {
      cmdStop(st, out, now);
      st.fuseStopAt = now;
    }
    return { commands: out, note: 'Hausanschluss: gestoppt' };
  }
  if (!leads(st)) return { commands, note: '' };
  if (capAmps < minAmps) {
    const out = [];
    cmdStop(st, out, now);
    st.fuseStopAt = now;
    return { commands: out, note: 'Hausanschluss: gestoppt' };
  }
  if (st.currentAmps > capAmps) {
    const out = commands.filter((c) => c.type !== 'set' && c.type !== 'stop');
    out.push({ type: 'set', amps: capAmps, phases: st.currentPhases || phases });
    st.currentAmps = capAmps;
    st.pendingStepAmps = null; st.pendingStepSince = null;
    return { commands: out, note: `Hausanschluss: auf ${capAmps} A gedrosselt` };
  }
  return { commands, note: '' };
}

function failSafe({
  st, blindMs, minAmps, phases, forced = false, now,
}) {
  const cmds = [];
  if (st.currentAmps === null || st.currentAmps === undefined) return { commands: cmds, note: '' };
  if (blindMs >= FAILSAFE_STOP_MS && !forced) {
    cmdStop(st, cmds, now);
    return { commands: cmds, note: 'Laden gestoppt (5 min ohne Messwert)' };
  }
  if (blindMs >= FAILSAFE_MIN_MS) {
    if (st.currentAmps > minAmps) {
      cmds.push({ type: 'set', amps: minAmps, phases: st.currentPhases || phases });
      st.currentAmps = minAmps;
      st.pendingStepAmps = null; st.pendingStepSince = null; st.pendingDownSince = null;
    }
    return { commands: cmds, note: 'Mindeststrom (ohne Messwert)' };
  }
  return { commands: cmds, note: '' };
}

module.exports = {
  applyFuseCap,
  evaluateCharger,
  makeChargerState,
  stepCharger,
  fullBatteryRule,
  bestPhases,
  surplusShare,
  shareBudgetW,
  rampAllowanceW,
  batteryLow,
  gateHoldsCar,
  gateState,
  gridClaimAmps,
  AMPS_LADDER,
  CONSTANTS: C,
  failSafe,
  FAILSAFE_MIN_MS,
  FAILSAFE_STOP_MS,
};
