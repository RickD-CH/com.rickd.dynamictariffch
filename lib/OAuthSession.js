'use strict';

const crypto = require('node:crypto');
const { InnostromError } = require('./InnostromClient');
const { idpHost, OAUTH_ENVIRONMENTS } = require('./Utilities');

/**
 * OAuth2-Anmeldung (Authorization Code + PKCE S256) beim Netzbetreiber, Token-Tausch und Erneuern.
 * Kein Homey-Aufruf: `fetch` und das Speichern der Tokens (`onTokens`) kommen von aussen, damit alles
 * ohne Homey testbar ist. Beobachtetes Verhalten: docs/OAUTH.md.
 *
 * - Client mit Secret (`client_secret_basic`), Scopes `openid profile offline_access`.
 * - Access-Token 24 h. Refresh-Token 90 Tage und ROTIEREND: Der alte Refresh-Token ist nach dem
 *   Erneuern ungültig. Deshalb wird der neue sofort über `onTokens` gespeichert, und gleichzeitige
 *   Erneuerungen laufen zu einer einzigen zusammen (sonst entwertet die zweite die erste).
 */

const SCOPE = 'openid profile offline_access';
const DEFAULT_SKEW_MS = 5 * 60 * 1000;

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Zufälliger URL-sicherer Text (für state, nonce, ems_instance_id wird separat per UUID erzeugt). */
function randomToken(bytes = 16, randomBytes = crypto.randomBytes) {
  return b64url(randomBytes(bytes));
}

/** PKCE-Challenge (S256) zu einem Verifier. */
function challengeFor(verifier) {
  return b64url(crypto.createHash('sha256').update(verifier).digest());
}

/** PKCE: Verifier (86 Zeichen) und Challenge (S256). */
function createPkce(randomBytes = crypto.randomBytes) {
  const verifier = b64url(randomBytes(64));
  return { verifier, challenge: challengeFor(verifier) };
}

/** Nutzdaten (Claims) eines JWT, ohne Prüfung der Signatur. Nur zum Anzeigen. Null, wenn kein JWT. */
function jwtClaims(jwt) {
  try {
    const part = String(jwt).split('.')[1];
    if (!part) return null;
    return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * Messpunktnummer aus dem Claim `subject_key` (Form `<kennung>-<Messpunkt>`), sonst null. Das ist der
 * Messpunkt, mit dem sich der Kunde angemeldet hat.
 */
function meteringCodeFromClaims(claims) {
  const key = claims && claims.subject_key;
  if (typeof key !== 'string') return null;
  const i = key.indexOf('-');
  const code = i >= 0 ? key.slice(i + 1) : key;
  return /^CH[0-9A-Za-z]+$/.test(code) ? code : null;
}

class OAuthSession {
  /**
   * @param {object} opts
   * @param {string} opts.clientId
   * @param {string} opts.clientSecret
   * @param {string} opts.utility          Kennung des Netzbetreibers (Login-Server)
   * @param {'production'|'preview'} [opts.environment='production']
   * @param {{accessToken:string, refreshToken:string, expiresAt:number}|null} [opts.tokens]  gespeicherter Stand
   * @param {(tokens:object) => Promise<void>|void} [opts.onTokens]  speichert die Tokens nach jeder Änderung
   * @param {typeof fetch} [opts.fetch]
   * @param {() => number} [opts.now]
   * @param {number} [opts.timeoutMs=20000]
   * @param {number} [opts.skewMs]   so lange vor Ablauf wird der Access-Token schon erneuert
   */
  constructor({
    clientId, clientSecret, utility, environment = 'production', tokens = null, onTokens = null,
    fetch: fetchImpl, now = Date.now, timeoutMs = 20000, skewMs = DEFAULT_SKEW_MS,
  }) {
    if (!clientId) throw new Error('clientId fehlt');
    if (!clientSecret) throw new Error('clientSecret fehlt');
    const env = OAUTH_ENVIRONMENTS[environment];
    if (!env) throw new Error(`Unbekannte Umgebung: ${environment}`);
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.utility = utility;
    this.environment = environment;
    this.host = idpHost(utility);
    this.oauthBase = `https://${this.host}/application/o`;
    this.apiBase = env.apiBase;
    this.slug = env.slug;
    this.tokens = tokens ? { ...tokens } : null;
    this.onTokens = onTokens;
    this.fetch = fetchImpl || globalThis.fetch;
    this.now = now;
    this.timeoutMs = timeoutMs;
    this.skewMs = skewMs;
    this._inflight = null;
  }

  get authorizeEndpoint() { return `${this.oauthBase}/authorize/`; }

  get tokenEndpoint() { return `${this.oauthBase}/token/`; }

  get revokeEndpoint() { return `${this.oauthBase}/revoke/`; }

  get hasTokens() { return !!(this.tokens && this.tokens.refreshToken); }

  /** Claims des aktuellen Access-Tokens (null ohne Tokens). */
  get claims() { return this.tokens ? jwtClaims(this.tokens.accessToken) : null; }

  /** Adresse, die der Kunde zum Anmelden öffnet. */
  buildAuthorizeUrl({ redirectUri, challenge, state, nonce }) {
    const qs = new URLSearchParams({
      response_type: 'code',
      client_id: this.clientId,
      redirect_uri: redirectUri,
      scope: SCOPE,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    if (state) qs.set('state', state);
    if (nonce) qs.set('nonce', nonce);
    return `${this.authorizeEndpoint}?${qs.toString()}`;
  }

  /** Autorisierungs-Code gegen Tokens tauschen. */
  async exchangeCode({ code, verifier, redirectUri }) {
    if (!code) throw new InnostromError('Kein Autorisierungs-Code erhalten', 'AUTH');
    const body = await this._tokenRequest({
      grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier,
    });
    return this._accept(body, null);
  }

  /** Gültiger Access-Token; erneuert ihn, wenn er bald abläuft. */
  async getAccessToken() {
    if (!this.hasTokens) throw this._reauth('Nicht angemeldet');
    if (this.tokens.expiresAt - this.now() > this.skewMs) return this.tokens.accessToken;
    await this.refresh();
    return this.tokens.accessToken;
  }

  /**
   * Token erneuern (auch wenn er noch gültig aussieht, z. B. nach einem 401). Gleichzeitige Aufrufe
   * teilen sich eine einzige Anfrage.
   */
  refresh() {
    if (!this.hasTokens) return Promise.reject(this._reauth('Nicht angemeldet'));
    if (!this._inflight) {
      this._inflight = this._doRefresh().finally(() => { this._inflight = null; });
    }
    return this._inflight;
  }

  async _doRefresh() {
    const old = this.tokens.refreshToken;
    const body = await this._tokenRequest({ grant_type: 'refresh_token', refresh_token: old });
    return this._accept(body, old);
  }

  /** Tokens widerrufen (beim Entfernen des Geräts). Best effort: Fehler werden nicht geworfen. */
  async revoke() {
    if (!this.hasTokens) return false;
    try {
      const res = await this._post(this.revokeEndpoint, { token: this.tokens.refreshToken, token_type_hint: 'refresh_token' });
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Zu speichernder Stand (kein Secret). */
  toJSON() {
    return this.tokens ? { ...this.tokens } : null;
  }

  async _accept(body, oldRefresh) {
    if (!body || typeof body.access_token !== 'string') {
      throw new InnostromError('Unerwartete Antwort des Anmeldeservers', 'INVALID_RESPONSE');
    }
    const claims = jwtClaims(body.access_token);
    const seconds = Number(body.expires_in) > 0 ? Number(body.expires_in) : (claims && claims.exp ? claims.exp - Math.floor(this.now() / 1000) : 0);
    this.tokens = {
      accessToken: body.access_token,
      refreshToken: body.refresh_token || oldRefresh,
      expiresAt: this.now() + seconds * 1000,
    };
    if (!this.tokens.refreshToken) throw new InnostromError('Der Anmeldeserver lieferte keinen Refresh-Token', 'INVALID_RESPONSE');
    // Sofort speichern: Der alte Refresh-Token ist ab jetzt ungültig.
    if (this.onTokens) await this.onTokens({ ...this.tokens });
    return this.tokens;
  }

  _reauth(message) {
    const err = new InnostromError(message, 'AUTH');
    err.reauth = true;
    return err;
  }

  async _tokenRequest(form) {
    const res = await this._post(this.tokenEndpoint, form);
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { /* kein JSON */ }
    if (res.ok) return body;

    const code = body && body.error;
    const msg = `${code || `HTTP ${res.status}`}${body && body.error_description ? `: ${String(body.error_description).slice(0, 120)}` : ''}`;
    if (res.status === 400 || res.status === 401) {
      // invalid_grant: Refresh-Token abgelaufen, widerrufen oder schon verbraucht. Neue Anmeldung nötig.
      throw this._reauth(`Anmeldung abgelaufen (${msg})`);
    }
    if (res.status >= 400 && res.status < 500) throw new InnostromError(msg, 'BAD_REQUEST', res.status);
    throw new InnostromError(msg, 'SERVER', res.status);
  }

  async _post(url, form) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams(form).toString(),
        signal: controller.signal,
      });
    } catch (err) {
      if (err && err.name === 'AbortError') throw new InnostromError(`Zeitüberschreitung nach ${this.timeoutMs} ms`, 'TIMEOUT');
      throw new InnostromError(`Netzwerkfehler: ${err && err.message}`, 'NETWORK');
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = {
  OAuthSession,
  SCOPE,
  createPkce,
  challengeFor,
  randomToken,
  jwtClaims,
  meteringCodeFromClaims,
};
