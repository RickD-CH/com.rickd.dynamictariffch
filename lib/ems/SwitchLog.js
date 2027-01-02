'use strict';

const { chargeModeOf } = require('./DeviceState');
const { localDateKey } = require('../time');

const MAX_EVENTS = 100;
const SAVE_EVERY_MS = 5 * 60 * 1000; // eine laufende Fehlerserie höchstens so oft speichern (die Wallbox versucht es alle 15 bis 30 s)
const SERIES_GAP_MS = 60 * 60 * 1000; // nach dieser Pause beginnt eine neue Serie

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

/** Was wurde umgeschaltet? Nur Schalter, die den Betrieb ändern, nicht jede Einstellung. Beide Seiten normalisiert, `today` = JJJJ-MM-TT. */
function diffConfig(b, a, today = '') {
  const out = [];
  if (!b || !a) return out;
  const flip = (was, is, kind, on, off, extra = {}) => {
    if ((was === true) !== (is === true)) out.push({ kind, code: is === true ? on : off, ...extra });
  };
  flip(b.enabled, a.enabled, 'ems', 'sw.ems_on', 'sw.ems_off');
  flip(b.silent, a.silent, 'ems', 'sw.silent_on', 'sw.silent_off');

  // Steuerung eines Bereichs ein oder aus
  const ctl = (was, is, kind, extra) => flip(was, is, kind, 'sw.ctl_on', 'sw.ctl_off', extra);
  if (a.charger.id) ctl(b.charger.enabled, a.charger.enabled, 'car', { area: 'charger' });
  if (a.battery.deviceId) ctl((b.battery.control || {}).enabled, (a.battery.control || {}).enabled, 'bat', { area: 'battery' });
  ctl(b.sgready.enabled, a.sgready.enabled, 'hw', { area: 'sgready' });
  ctl(b.dhw.enabled, a.dhw.enabled, 'hw', { area: 'dhw' });
  ctl(b.fuse.enabled, a.fuse.enabled, 'fuse', { area: 'fuse' });
  for (const c of a.consumers) {
    const was = b.consumers.find((x) => x.id === c.id);
    if (was) ctl(was.enabled, c.enabled, 'cons', { id: c.id, name: c.name });
  }

  // «Befehle senden» je Bereich
  const live = (was, is, kind, extra) => flip(was, is, kind, 'sw.live_on', 'sw.live_off', extra);
  if (a.charger.id) live(b.charger.live, a.charger.live, 'car', { area: 'charger' });
  if (a.battery.deviceId) live((b.battery.control || {}).live, (a.battery.control || {}).live, 'bat', { area: 'battery' });
  if (a.sgready.enabled) live(b.sgready.live, a.sgready.live, 'hw', { area: 'sgready' });
  if (a.dhw.enabled) live(b.dhw.live, a.dhw.live, 'hw', { area: 'dhw' });
  if (a.fuse.enabled) live(b.fuse.live, a.fuse.live, 'fuse', { area: 'fuse' });
  for (const c of a.consumers) {
    const was = b.consumers.find((x) => x.id === c.id);
    if (was) live(was.live, c.live, 'cons', { id: c.id, name: c.name });
  }

  // Notstrom-Reserve: ein/aus, und ein anderer Wert nur, solange sie ein ist
  const br = b.battery.backupReserve || {};
  const ar = a.battery.backupReserve || {};
  if (ar.active === true && (br.active !== true || br.soc !== ar.soc)) out.push({ kind: 'bat', code: br.active === true ? 'sw.reserve_soc' : 'sw.reserve_on', soc: ar.soc });
  else if (ar.active !== true && br.active === true) out.push({ kind: 'bat', code: 'sw.reserve_off' });

  // E-Auto: Lademodus, Ziel für einen Tag, Wochenplan
  if (chargeModeOf(b) !== chargeModeOf(a)) out.push({ kind: 'car', code: `sw.mode_${chargeModeOf(a)}` });
  const bs = b.car.schedule || {};
  const as = a.car.schedule || {};
  flip(bs.holiday, as.holiday, 'car', 'sw.holiday_on', 'sw.holiday_off');
  const bo = bs.override || null;
  const ao = as.override || null;
  const sig = (o) => (o && o.date >= today ? `${o.date}|${o.on}|${o.on ? `${o.time}|${o.soc}` : ''}` : '');
  if (sig(bo) !== sig(ao)) {
    if (!sig(ao)) out.push({ kind: 'car', code: 'sw.target_clear', date: bo.date });
    else if (!ao.on) out.push({ kind: 'car', code: 'sw.target_off', date: ao.date });
    else {
      out.push({
        kind: 'car', code: 'sw.target', date: ao.date, soc: ao.soc, time: ao.time,
      });
    }
  }
  const days = DAYS.map((d) => {
    const was = (bs.days || {})[d];
    const is = (as.days || {})[d];
    if (!is || !was) return null;
    if (was.on === is.on && (!is.on || (was.time === is.time && was.soc === is.soc))) return null;
    return {
      d, on: is.on === true, time: is.time, soc: is.soc,
    };
  }).filter(Boolean);
  if (days.length) out.push({ kind: 'car', code: 'sw.week', days });
  return out;
}

/**
 * Protokoll von dem, was kein Entscheid der Planung ist: Umschalten von Hand oder per Flow (`sw.*`), der Befehl zur Notstrom-Reserve
 * (`sent.*`) und fehlgeschlagene Befehle (`fail.*`). Gespeichert sind nur Kennungen und Werte, den Text macht `describe()` in der Sprache
 * des Nutzers.
 *
 * Gleiche Fehler hintereinander sind ein Eintrag mit Anzahl (`n`) und letztem Zeitpunkt (`last`), bis es wieder klappt (`ok()`).
 */
class SwitchLog {
  constructor(store, log = () => {}, tz = 'Europe/Zurich') {
    this.store = store;
    this.log = log;
    this.tz = tz;
    this.fails = 0; // Zähler seit dem Start: so erkennt die Freigabe, ob der Fehler schon eingetragen ist
    this.events = [];
    this._savedAt = 0;
    try {
      const e = store ? store.get('switchEvents') : null;
      if (Array.isArray(e)) this.events = e.filter((x) => x && typeof x === 'object' && Number.isFinite(x.ts) && typeof x.code === 'string');
    } catch (err) { /* leer starten */ }
  }

  _save(nowMs = Date.now()) {
    this._savedAt = nowMs;
    try {
      if (this.store) this.store.set('switchEvents', this.events);
    } catch (err) {
      this.log(`[EMS] Protokoll speichern: ${err && err.message}`);
    }
  }

  reset() {
    this.events = [];
    this._save();
  }

  /** @param {object} e { kind:'car'|'bat'|'cons'|'hw'|'fuse'|'ems', code, ... } */
  add(e, nowMs = Date.now()) {
    this.events.push({ ts: nowMs, ...e });
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this._save(nowMs);
  }

  /** Fehlgeschlagener Befehl. Derselbe Fehler nochmals (gleicher Schlüssel, gleiche Meldung) zählt nur hoch. */
  fail(key, e, err, nowMs = Date.now()) {
    this.fails += 1;
    const error = String((err && err.message) || err || '?').slice(0, 200);
    const open = this.events.find((x) => x.key === key && x.open === true);
    if (open && open.error === error && nowMs - (open.last || open.ts) < SERIES_GAP_MS) {
      open.n = (open.n || 1) + 1;
      open.last = nowMs;
      if (nowMs - this._savedAt >= SAVE_EVERY_MS) this._save(nowMs);
      return;
    }
    if (open) delete open.open;
    this.add({
      ...e, key, error, open: true,
    }, nowMs);
  }

  /** Der Befehl ging wieder durch: die Serie ist zu Ende. `prefix` schliesst alle Serien, deren Schlüssel so beginnt. */
  ok(prefix, nowMs = Date.now()) {
    let closed = false;
    for (const x of this.events) {
      if (x.open === true && typeof x.key === 'string' && x.key.startsWith(prefix)) {
        delete x.open;
        closed = true;
      }
    }
    if (closed) this._save(nowMs);
  }

  /** Zwei Konfigurationen vergleichen und jeden umgelegten Schalter eintragen. `why` = Grund, falls die App selbst umgeschaltet hat. */
  configChanged(before, after, { why = '', nowMs = Date.now() } = {}) {
    for (const e of diffConfig(before, after, localDateKey(new Date(nowMs), this.tz))) this.add(why ? { ...e, why } : e, nowMs);
  }

  /** SG-Ready oder Warmwasser-Programm pausiert bzw. fortgesetzt. */
  paused(which, on, nowMs = Date.now()) {
    this.add({ kind: 'hw', code: on ? 'sw.pause_on' : 'sw.pause_off', area: which }, nowMs);
  }
}

// ------------------------------------------------------------ Texte (de, en, fr, it)

const LANGS = ['de', 'en', 'fr', 'it'];
const T = {
  'sw.ems_on': ['Energiemanagement eingeschaltet', 'Energy management switched on', 'Gestion de l’énergie activée', 'Gestione dell’energia attivata'],
  'sw.ems_off': ['Energiemanagement ausgeschaltet', 'Energy management switched off', 'Gestion de l’énergie désactivée', 'Gestione dell’energia disattivata'],
  'sw.silent_on': ['Testmodus eingeschaltet', 'Test mode switched on', 'Mode test activé', 'Modalità test attivata'],
  'sw.silent_off': ['Testmodus ausgeschaltet', 'Test mode switched off', 'Mode test désactivé', 'Modalità test disattivata'],
  'sw.live_on': ['{name}: Befehle senden ein', '{name}: send commands on', '{name} : envoi des commandes activé', '{name}: invio comandi attivato'],
  'sw.live_off': ['{name}: Befehle senden aus', '{name}: send commands off', '{name} : envoi des commandes désactivé', '{name}: invio comandi disattivato'],
  'sw.ctl_on': ['{name}: Steuerung eingeschaltet', '{name}: control switched on', '{name} : commande activée', '{name}: controllo attivato'],
  'sw.ctl_off': ['{name}: Steuerung ausgeschaltet', '{name}: control switched off', '{name} : commande désactivée', '{name}: controllo disattivato'],
  'sw.holiday_on': ['Ferien eingeschaltet: keine Ladeziele', 'Holiday switched on: no charging targets', 'Vacances activées : pas d’objectif de charge', 'Vacanze attivate: nessun obiettivo di carica'],
  'sw.holiday_off': ['Ferien ausgeschaltet', 'Holiday switched off', 'Vacances désactivées', 'Vacanze disattivate'],
  'sw.reserve_on': ['Notstrom-Reserve eingeschaltet ({soc} %)', 'Backup reserve switched on ({soc} %)', 'Réserve de secours activée ({soc} %)', 'Riserva di emergenza attivata ({soc} %)'],
  'sw.reserve_soc': ['Notstrom-Reserve auf {soc} % geändert', 'Backup reserve changed to {soc} %', 'Réserve de secours réglée sur {soc} %', 'Riserva di emergenza cambiata al {soc} %'],
  'sw.reserve_off': ['Notstrom-Reserve ausgeschaltet', 'Backup reserve switched off', 'Réserve de secours désactivée', 'Riserva di emergenza disattivata'],
  'sw.mode_auto': ['Lademodus: Automatik', 'Charge mode: automatic', 'Mode de charge : automatique', 'Modalità di carica: automatico'],
  'sw.mode_surplus': ['Lademodus: nur Überschuss', 'Charge mode: surplus only', 'Mode de charge : surplus uniquement', 'Modalità di carica: solo surplus'],
  'sw.mode_now': ['Lademodus: sofort', 'Charge mode: charge now', 'Mode de charge : immédiat', 'Modalità di carica: subito'],
  'sw.target': ['Ziel für {date}: {soc} % bis {time}', 'Target for {date}: {soc} % by {time}', 'Objectif pour le {date} : {soc} % d’ici {time}', 'Obiettivo per il {date}: {soc} % entro le {time}'],
  'sw.target_off': ['{date}: nicht laden', '{date}: do not charge', '{date} : ne pas charger', '{date}: non caricare'],
  'sw.target_clear': ['{date}: wieder nach Wochenplan', '{date}: back to the weekly plan', '{date} : retour au plan hebdomadaire', '{date}: di nuovo secondo il piano settimanale'],
  'sw.week': ['Wochenplan geändert', 'Weekly plan changed', 'Plan hebdomadaire modifié', 'Piano settimanale modificato'],
  'sw.pause_on': ['{name} pausiert', '{name} paused', '{name} en pause', '{name} in pausa'],
  'sw.pause_off': ['{name} fortgesetzt', '{name} resumed', '{name} repris', '{name} ripreso'],
  'sent.reserve_on': ['Befehl an die Batterie: Notstrom-Reserve {soc} %', 'Command to the battery: backup reserve {soc} %', 'Commande à la batterie : réserve de secours {soc} %', 'Comando alla batteria: riserva di emergenza {soc} %'],
  'sent.reserve_off': ['Befehl an die Batterie: Notstrom-Reserve aus', 'Command to the battery: backup reserve off', 'Commande à la batterie : réserve de secours désactivée', 'Comando alla batteria: riserva di emergenza disattivata'],
  'fail.reserve_on': ['Notstrom-Reserve melden fehlgeschlagen', 'Reporting the backup reserve failed', 'Échec de l’envoi de la réserve de secours', 'Invio della riserva di emergenza non riuscito'],
  'fail.reserve_off': ['Notstrom-Reserve zurücksetzen fehlgeschlagen', 'Resetting the backup reserve failed', 'Échec de la réinitialisation de la réserve de secours', 'Ripristino della riserva di emergenza non riuscito'],
  'fail.battery_charge': ['Batterie: Laden fehlgeschlagen', 'Battery: charging command failed', 'Batterie : échec de la commande de charge', 'Batteria: comando di carica non riuscito'],
  'fail.battery_hold': ['Batterie: Halten fehlgeschlagen', 'Battery: hold command failed', 'Batterie : échec de la commande de maintien', 'Batteria: comando di mantenimento non riuscito'],
  'fail.battery_normal': ['Batterie: Normalbetrieb fehlgeschlagen', 'Battery: normal operation command failed', 'Batterie : échec du retour au mode normal', 'Batteria: ritorno al funzionamento normale non riuscito'],
  'fail.battery_locked': ['Batterie: Entladesperre fehlgeschlagen', 'Battery: discharge lock failed', 'Batterie : échec du blocage de la décharge', 'Batteria: blocco della scarica non riuscito'],
  'fail.charger_start': ['Wallbox: Starten fehlgeschlagen', 'EV charger: start failed', 'Wallbox : échec du démarrage', 'Wallbox: avvio non riuscito'],
  'fail.charger_set': ['Wallbox: Einstellen fehlgeschlagen', 'EV charger: setting the power failed', 'Wallbox : échec du réglage', 'Wallbox: regolazione non riuscita'],
  'fail.charger_stop': ['Wallbox: Stoppen fehlgeschlagen', 'EV charger: stop failed', 'Wallbox : échec de l’arrêt', 'Wallbox: arresto non riuscito'],
  'fail.on': ['{name}: Einschalten fehlgeschlagen', '{name}: switching on failed', '{name} : échec de l’activation', '{name}: accensione non riuscita'],
  'fail.off': ['{name}: Ausschalten fehlgeschlagen', '{name}: switching off failed', '{name} : échec de la désactivation', '{name}: spegnimento non riuscito'],
  'fail.program': ['{name}: Programmstart fehlgeschlagen', '{name}: program start failed', '{name} : échec du démarrage du programme', '{name}: avvio del programma non riuscito'],
  'fail.program_end': ['{name}: Automatik ausgeschaltet nach {tries} Fehlversuchen', '{name}: automatic start switched off after {tries} failed attempts', '{name} : démarrage automatique désactivé après {tries} échecs', '{name}: avvio automatico disattivato dopo {tries} tentativi falliti'],
  'fail.output': ['{name}: Befehl fehlgeschlagen', '{name}: command failed', '{name} : échec de la commande', '{name}: comando non riuscito'],
  'fail.release': ['{name}: Freigabe fehlgeschlagen', '{name}: release failed', '{name} : échec de la libération', '{name}: sblocco non riuscito'],
};
const AREA = {
  charger: ['Wallbox', 'EV charger', 'Wallbox', 'Wallbox'],
  battery: ['Batterie', 'Battery', 'Batterie', 'Batteria'],
  sgready: ['SG-Ready', 'SG-Ready', 'SG-Ready', 'SG-Ready'],
  fuse: ['Hausanschluss-Schutz', 'House connection protection', 'Protection du raccordement', 'Protezione dell’allacciamento'],
  dhw: ['Warmwasser-Programm', 'Hot water program', 'Programme eau chaude', 'Programma acqua calda'],
};
const DAY = {
  mon: ['Mo', 'Mon', 'lun.', 'lun.'],
  tue: ['Di', 'Tue', 'mar.', 'mar.'],
  wed: ['Mi', 'Wed', 'mer.', 'mer.'],
  thu: ['Do', 'Thu', 'jeu.', 'gio.'],
  fri: ['Fr', 'Fri', 'ven.', 'ven.'],
  sat: ['Sa', 'Sat', 'sam.', 'sab.'],
  sun: ['So', 'Sun', 'dim.', 'dom.'],
};
const OFF = ['aus', 'off', 'désactivé', 'disattivato'];
const ICON = {
  car: 'car', bat: 'battery', cons: 'plug', hw: 'heatpump', fuse: 'bolt', ems: 'sliders',
};

/** Text eines Eintrags: { text, reason }. Unbekannte Sprache = Englisch. */
function describe(e, lang = 'de') {
  const i = LANGS.includes(lang) ? LANGS.indexOf(lang) : 1;
  const date = typeof e.date === 'string' ? `${e.date.slice(8, 10)}.${e.date.slice(5, 7)}.` : '';
  const vals = { ...e, date, name: e.area && AREA[e.area] ? AREA[e.area][i] : (e.name || '') };
  const text = (T[e.code] ? T[e.code][i] : e.code).replace(/\{(\w+)\}/g, (m, k) => (vals[k] === undefined || vals[k] === null ? '?' : String(vals[k])));
  let reason = e.error || e.why || '';
  if (e.code === 'sw.week') reason = (e.days || []).map((x) => `${(DAY[x.d] || [x.d, x.d, x.d, x.d])[i]} ${x.on ? `${x.time} ${x.soc} %` : OFF[i]}`).join(', ');
  return { text, reason };
}

/** Einträge als fertige Zeilen für Widget, Einstellungen und Diagnose. Bei einer Fehlerserie ist `ts` der letzte und `since` der erste Fehler. */
function switchRows(events, lang = 'de') {
  return (events || []).filter((e) => e && Number.isFinite(e.ts) && typeof e.code === 'string').map((e) => {
    const n = Number.isFinite(e.n) && e.n > 1 ? e.n : 1;
    return {
      ts: n > 1 && Number.isFinite(e.last) ? e.last : e.ts,
      since: n > 1 ? e.ts : null,
      n,
      kind: e.kind,
      icon: ICON[e.kind] || 'plug',
      id: e.id || null,
      dev: e.kind === 'cons' ? e.name || '' : '',
      cmd: !e.code.startsWith('sw.'),
      bad: !!e.error,
      ...describe(e, lang),
    };
  });
}

module.exports = {
  SwitchLog, diffConfig, describe, switchRows, TEXTS: T, MAX_EVENTS,
};
