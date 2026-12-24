'use strict';

/**
 * Wallbox ohne Auto sperren, damit sie beim Einstecken nicht von selbst lädt (Einstellung `charger.plugLock`, Standard ein).
 *
 * Manche Wallboxen heben einen Stopp auf, sobald das Auto abgesteckt ist, und laden das nächste eingesteckte Auto sofort mit vollem
 * Strom (gemessen am 24.12.2026: 30 s nach dem Abstecken wieder frei). Ein Stopp ohne Auto übersteht dagegen das Einstecken.
 * Reine Entscheidung ohne Homey-Aufrufe. `st.locked` = ID der Wallbox, die die App ohne Auto gesperrt hat, sonst null.
 */

const RETRY_MS = 60 * 1000; // so lange wirken lassen, bevor nochmals gesperrt wird
const MAX_TRIES = 3; // je Abstecken
const IDLE_W = 100;
const WARN_LOCK = 'Wallbox lässt sich ohne Auto nicht sperren: beim Einstecken lädt sie von selbst';

function makePlugLock(locked = null) {
  return {
    locked: typeof locked === 'string' && locked ? locked : null, tries: 0, sentAt: null,
  };
}

/** @returns {{ cmd:'stop'|'start'|null, warn:boolean }} */
function stepPlugLock({
  st, on, chargerId, connected, stateKnown, allowed, powerW, chargeNow, nowMs,
}) {
  const none = { cmd: null, warn: false };
  if (st.locked && st.locked !== chargerId) st.locked = null; // andere Wallbox gewählt
  if (connected) { // ab hier steuert wieder die normale Regelung
    st.locked = null; st.tries = 0; st.sentAt = null;
    return none;
  }
  if (!stateKnown) return none;
  const waiting = st.sentAt !== null && nowMs - st.sentAt < RETRY_MS;
  if (!on) {
    if (!st.locked || waiting) return none;
    st.sentAt = nowMs;
    return { cmd: 'start', warn: false };
  }
  if (allowed !== true || chargeNow || !(Number(powerW) < IDLE_W) || waiting) return none;
  if (st.tries >= MAX_TRIES) return { cmd: null, warn: true };
  st.tries += 1;
  st.sentAt = nowMs;
  return { cmd: 'stop', warn: false };
}

module.exports = {
  makePlugLock, stepPlugLock, WARN_LOCK, MAX_TRIES, RETRY_MS,
};
