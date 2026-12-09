'use strict';

const crypto = require('node:crypto');
const {
  OAuthSession, createPkce, randomToken, meteringCodeFromClaims,
} = require('./OAuthSession');
const { InnostromClient } = require('./InnostromClient');
const { OAUTH_ENVIRONMENTS, utilitiesFor, resolveUtility } = require('./Utilities');

/**
 * Ablauf der Anmeldung beim Pairing, ohne Homey-Aufrufe (der Treiber liefert Zeitgeber und Relay).
 *
 * Schritte: begin() liefert die Login-Adresse → complete(code) tauscht den Code gegen Tokens →
 * prepareLink() holt die Adresse der Verbindungsseite → checkLink() fragt den Status ab → peek()
 * liefert die Daten fürs Gerät → confirm() nach dem Hinzufügen.
 *
 * Der Zwischenstand (`pending`) überlebt das Schliessen der Pair-Sitzung. Beobachtung auf dem Handy:
 * Wer die Verbindungsseite im Popup länger offen hat, dessen Pair-Sitzung wird beendet. Beim nächsten
 * Pairing zeigt die erste Seite deshalb einen Hinweis «angefangene Verbindung fortsetzen oder neu
 * beginnen» (info(), resume(), discard()). Nach `ttlMs` wird ein liegengebliebener Stand getrennt und
 * widerrufen, damit beim Netzbetreiber keine tote Verbindung stehen bleibt.
 */

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const UTILITIES_MAX_AGE_MS = 10 * 60 * 1000;

class OAuthPairing {
  /**
   * @param {object} opts
   * @param {string} opts.clientId
   * @param {string} opts.clientSecret
   * @param {'production'|'preview'} [opts.environment='production']
   * @param {string} opts.redirectUri      Rücksprung des Logins (Relay von Homey)
   * @param {string} opts.linkRedirectUri  Rücksprung der Verbindungsseite (eigene Seite)
   * @param {(fn:Function, ms:number) => any} opts.setTimer
   * @param {(handle:any) => void} opts.clearTimer
   * @param {typeof fetch} [opts.fetch]
   * @param {() => number} [opts.now]
   * @param {number} [opts.ttlMs]
   * @param {() => Promise<Array<{id:string,name:string}>|null>} [opts.loadRemoteUtilities]  lädt die ergänzbare Liste
   * @param {(...args:any[]) => void} [opts.log]
   */
  constructor({
    clientId, clientSecret, environment = 'production', redirectUri, linkRedirectUri,
    setTimer, clearTimer, fetch: fetchImpl, now = Date.now, ttlMs = DEFAULT_TTL_MS, log = () => {}, loadRemoteUtilities = null,
  }) {
    if (!OAUTH_ENVIRONMENTS[environment]) throw new Error(`Unbekannte Umgebung: ${environment}`);
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.environment = environment;
    this.utility = OAUTH_ENVIRONMENTS[environment].utility;
    this.redirectUri = redirectUri;
    this.linkRedirectUri = linkRedirectUri;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.fetch = fetchImpl;
    this.now = now;
    this.ttlMs = ttlMs;
    this.log = log;
    this.loadRemoteUtilities = loadRemoteUtilities;
    this._utilitiesCache = null; // { list, at }
    this._login = null; // läuft gerade: { sess, verifier, utility }
    this.pending = null; // angemeldet: { sess, client, instance, meteringCode, startedAt, timer }
  }

  /**
   * Netzbetreiber zur Wahl des Kunden (nur im Echtbetrieb; die Testumgebung hat einen festen Login-Server).
   * Gibt den letzten geladenen Stand zurück, sonst die eingebaute Liste.
   */
  utilities() {
    const base = utilitiesFor(this.environment);
    if (!base.length) return [];
    const c = this._utilitiesCache;
    return (c ? c.list : base).map((u) => ({ ...u }));
  }

  /**
   * Lädt die ergänzbare Liste (höchstens alle 10 Minuten) und fällt bei jedem Fehler auf die eingebaute
   * Liste zurück. Gibt die Auswahlliste zurück.
   */
  async loadUtilities() {
    if (!utilitiesFor(this.environment).length) return [];
    const c = this._utilitiesCache;
    if (!c || this.now() - c.at > UTILITIES_MAX_AGE_MS) {
      let remote = null;
      try {
        remote = this.loadRemoteUtilities ? await this.loadRemoteUtilities() : null;
      } catch (err) {
        this.log('Netzbetreiber-Liste nicht geladen:', err && err.message);
      }
      this._utilitiesCache = { list: remote && remote.length ? remote : utilitiesFor(this.environment), at: this.now() };
      if (!remote) this.log('Netzbetreiber-Liste: eingebaute Liste');
    }
    return this.utilities();
  }

  _newSession(utility) {
    return new OAuthSession({
      clientId: this.clientId,
      clientSecret: this.clientSecret,
      utility,
      environment: this.environment,
      fetch: this.fetch,
      now: this.now,
    });
  }

  /**
   * Neuer Anlauf: räumt einen alten Stand weg und liefert die Adresse, die der Kunde zum Anmelden öffnet.
   * @param {string} [utility]  Kennung des gewählten Netzbetreibers; unbekannt oder leer = Standard der Umgebung
   */
  async begin(utility) {
    await this.discard('neuer Anlauf');
    const pkce = createPkce();
    const chosen = resolveUtility(this.environment, utility, this.utilities());
    const sess = this._newSession(chosen);
    this._login = { sess, verifier: pkce.verifier, utility: chosen };
    return sess.buildAuthorizeUrl({
      redirectUri: this.redirectUri, challenge: pkce.challenge, state: randomToken(), nonce: randomToken(),
    });
  }

  /** Code vom Login gegen Tokens tauschen. Ab jetzt läuft die Frist. */
  async complete(code) {
    if (!this._login) throw new Error('Kein Anmeldevorgang gestartet');
    const { sess, verifier, utility } = this._login;
    await sess.exchangeCode({ code, verifier, redirectUri: this.redirectUri });
    this._login = null;
    const pending = {
      sess,
      client: null,
      instance: null,
      utility,
      meteringCode: meteringCodeFromClaims(sess.claims),
      startedAt: this.now(),
      timer: null,
    };
    pending.timer = this.setTimer(() => {
      this.discard('Frist abgelaufen').catch((err) => this.log('Aufräumen nach Frist fehlgeschlagen:', err && err.message));
    }, this.ttlMs);
    this.pending = pending;
    return { meteringCode: pending.meteringCode };
  }

  _ensureClient() {
    const p = this.pending;
    if (!p) throw new Error('Keine angefangene Anmeldung');
    if (!p.client) {
      p.instance = crypto.randomUUID();
      p.client = new InnostromClient({ emsInstanceId: p.instance, session: p.sess, fetch: this.fetch });
    }
    return p;
  }

  /** Adresse der Verbindungsseite und aktueller Status. */
  async prepareLink() {
    const p = this._ensureClient();
    return p.client.getLink(this.linkRedirectUri);
  }

  /** Status der Verbindung (link_required | link_established | link_unavailable). */
  async checkLink() {
    const p = this._ensureClient();
    const { status } = await p.client.getLink(this.linkRedirectUri);
    return { status };
  }

  /**
   * Hinweis für die erste Pair-Seite. `pending` ist wahr, wenn eine angefangene Verbindung besteht,
   * und `status` dann der Stand beim Netzbetreiber. Fehler beim Abfragen räumen den Stand weg.
   */
  async info() {
    const p = this.pending;
    if (!p || !p.client) return { pending: !!p, status: p ? 'link_required' : null };
    try {
      const { status } = await p.client.getLink(this.linkRedirectUri);
      return { pending: true, status };
    } catch (err) {
      this.log('Zwischenstand nicht mehr gültig:', err && err.message);
      await this.discard('Abfrage fehlgeschlagen');
      return { pending: false, status: null };
    }
  }

  /** Nach «Fortsetzen»: welche Seite als Nächstes. */
  async resume() {
    const i = await this.info();
    if (!i.pending) return { view: null };
    return { view: i.status === 'link_established' ? 'list_devices' : 'link' };
  }

  /** Daten fürs Gerät (Geräteliste), ohne den Stand zu beenden. */
  peek() {
    const p = this.pending;
    if (!p || !p.client) throw new Error('Keine angefangene Anmeldung');
    return {
      meteringCode: p.meteringCode,
      tokens: p.sess.toJSON(),
      utility: p.utility,
      environment: this.environment,
      emsInstanceId: p.instance,
    };
  }

  /** Das Gerät wurde hinzugefügt: Stand vergessen, die Verbindung bleibt (gehört jetzt dem Gerät). */
  confirm() {
    if (this.pending && this.pending.timer) this.clearTimer(this.pending.timer);
    this.pending = null;
    this._login = null;
  }

  /** Abgebrochen oder abgelaufen: trennen und widerrufen. Fehler nur ins Log. */
  async discard(reason) {
    this._login = null;
    const p = this.pending;
    if (!p) return false;
    if (p.timer) this.clearTimer(p.timer);
    this.pending = null;
    let unlinked = false;
    let revoked = false;
    try {
      if (p.client) unlinked = await p.client.unlink();
    } catch (err) {
      this.log('Trennen fehlgeschlagen:', err && err.message);
    }
    revoked = await p.sess.revoke();
    this.log(`Angefangene Anmeldung aufgeräumt (${reason}): getrennt=${unlinked}, widerrufen=${revoked}`);
    return true;
  }
}

module.exports = { OAuthPairing, DEFAULT_TTL_MS };
