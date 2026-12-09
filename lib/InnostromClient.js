'use strict';

const { toLocalIso, SLOT_MS } = require('./time');

/**
 * Client für die Innostrom API v3 (Swisspower, SmartGridReady «dynamic tariff» v2), wie sie u. a.
 * die AEW Energie AG nutzt. Die API v2 läuft nach dem 1.1.2027 nur noch einige Monate parallel.
 * Doku: https://portal.dynamische-stromtarife.ch/docs/apiv3
 * Spec: docs/innostrom-swagger-v3.json, beobachtetes Verhalten: docs/innostrom-api.md
 */

const ENVIRONMENTS = {
  production: 'https://portal.dynamische-stromtarife.ch/api',
  test: 'https://portal-test.dynamische-stromtarife.ch/api',
};

/** Öffentliche Test-Messpunktnummer der Innostrom-Testumgebung (konstante Preise). Der Test-Token liegt in test/test-credentials.js. */
const TEST_METERING_CODE = 'CH1018601234500000000000000011642';

/** Tariftypen, wie die App sie nennt. `all` = ohne tariff_type anfragen (alle anwendbaren Typen). */
const TARIFF_TYPES = ['electricity', 'grid', 'dso', 'integrated', 'feed_in', 'all'];
const COMPONENTS = ['electricity', 'grid', 'dso', 'integrated', 'feed_in'];

/**
 * v3 kennt `integrated`/`dso` OHNE Gemeindeabgabe. Die App rechnet wie bisher (v2) mit dem Preis
 * INKLUSIVE Gemeindeabgabe: das sind `integrated_complete` und `dso_complete` (in der Testumgebung
 * für alle 96 Slots eines Tages identisch mit dem früheren v2-`integrated` bzw. `dso`).
 */
const V3_TYPE = {
  electricity: 'electricity',
  grid: 'grid',
  dso: 'dso_complete',
  integrated: 'integrated_complete',
  feed_in: 'feed_in',
};

class InnostromError extends Error {
  /**
   * @param {string} message
   * @param {'AUTH'|'NOT_LINKED'|'BAD_REQUEST'|'SERVER'|'NETWORK'|'TIMEOUT'|'INVALID_RESPONSE'} code
   * @param {number} [httpStatus]
   */
  constructor(message, code, httpStatus) {
    super(message);
    this.name = 'InnostromError';
    this.code = code;
    this.httpStatus = httpStatus;
  }

  /** Lohnt sich ein erneuter Versuch später? */
  get retryable() {
    return ['SERVER', 'NETWORK', 'TIMEOUT', 'INVALID_RESPONSE'].includes(this.code);
  }
}

/**
 * Arbeitspreis (`energy`) eines Tariftyps in CHF/kWh, ohne MWST. Grundpreis (`base`), Leistungspreis
 * (`power`) und Blindenergie (`reactive_energy`) sind kein Arbeitspreis und werden ignoriert.
 * Liefert null, wenn der Tariftyp fehlt (nicht angefragt oder für den Messpunkt nicht anwendbar).
 */
function energyPrice(item) {
  const e = item && item.energy;
  if (!e || e.unit !== 'CHF/kWh') return null;
  const v = Number(e.value);
  return Number.isFinite(v) ? v : null;
}

/** Wie energyPrice, nimmt aber den Typ MIT Gemeindeabgabe, falls geliefert (sonst den ohne). */
function energyPriceComplete(raw, complete, plain) {
  const v = energyPrice(raw[complete]);
  return v != null ? v : energyPrice(raw[plain]);
}

/**
 * Normalisierter Slot:
 * { start: Date, end: Date, electricity, grid, dso, integrated, feedIn }  (Zahlen in CHF/kWh oder null)
 */
function normalizeSlot(raw) {
  const start = new Date(raw.start_timestamp);
  const end = new Date(raw.end_timestamp);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw new InnostromError(`Ungültiger Zeitstempel im Slot: ${JSON.stringify(raw)}`, 'INVALID_RESPONSE');
  }
  return {
    start,
    end,
    electricity: energyPrice(raw.electricity),
    grid: energyPrice(raw.grid),
    dso: energyPriceComplete(raw, 'dso_complete', 'dso'),
    integrated: energyPriceComplete(raw, 'integrated_complete', 'integrated'),
    feedIn: energyPrice(raw.feed_in),
  };
}

class InnostromClient {
  /**
   * @param {object} opts
   * Zugang entweder per Messpunktnummer + Token (`meteringCode`, `token`) oder per Anmeldung beim
   * Netzbetreiber (`emsInstanceId`, `session`, siehe lib/OAuthSession.js und docs/OAUTH.md).
   * @param {string} [opts.meteringCode]  Messpunktnummer (CH…, 33 Zeichen)
   * @param {string} [opts.token]         Bearer-Token vom Netzbetreiber
   * @param {string} [opts.emsInstanceId] Kennung dieser App-Installation bei der Schnittstelle (UUID)
   * @param {{getAccessToken:Function, refresh:Function, apiBase:string}} [opts.session]
   * @param {'production'|'test'} [opts.environment='production']
   * @param {string} [opts.baseUrl]     überschreibt environment
   * @param {typeof fetch} [opts.fetch] für Tests
   * @param {number} [opts.timeoutMs=20000]
   * @param {string} [opts.tz='Europe/Zurich'] Zeitzone für die Anfrage-Zeitstempel
   */
  constructor({
    meteringCode, token, emsInstanceId, session, environment = 'production', baseUrl, fetch: fetchImpl, timeoutMs = 20000, tz = 'Europe/Zurich',
  }) {
    if (session) {
      if (!emsInstanceId) throw new Error('emsInstanceId fehlt');
      this.session = session;
      this.emsInstanceId = String(emsInstanceId).trim();
      this.meteringCode = null;
      this.token = null;
    } else {
      if (!meteringCode) throw new Error('meteringCode fehlt');
      if (!token) throw new Error('token fehlt');
      this.session = null;
      this.emsInstanceId = null;
      this.meteringCode = String(meteringCode).trim();
      this.token = String(token).trim().replace(/^Bearer\s+/i, '');
    }
    this.baseUrl = (baseUrl || (session && session.apiBase) || ENVIRONMENTS[environment] || ENVIRONMENTS.production).replace(/\/$/, '');
    this.fetch = fetchImpl || globalThis.fetch;
    this.timeoutMs = timeoutMs;
    this.tz = tz;
  }

  /** Baut die Anfrage-URL. Exportiert für Tests. */
  buildUrl({ start, endInclusive, tariffType }) {
    const qs = new URLSearchParams(this.session ? { ems_instance_id: this.emsInstanceId } : { metering_code: this.meteringCode });
    if (tariffType && tariffType !== 'all') qs.set('tariff_type', V3_TYPE[tariffType]);
    qs.set('start_timestamp', toLocalIso(start, this.tz));
    qs.set('end_timestamp', toLocalIso(endInclusive, this.tz));
    return `${this.baseUrl}/v3/customerTariffs?${qs.toString()}`;
  }

  /**
   * Preise im Intervall [from, to) holen.
   *
   * API-Verhalten v3: Das erste Intervall enthält start_timestamp, das letzte endet bei oder nach
   * end_timestamp (Ende also exklusiv, anders als in v2). Wir runden `from` auf den Slotbeginn ab,
   * senden als Ende `to - 1s` (so kommt genau bis `to` zurück) und filtern zusätzlich clientseitig,
   * damit ein Verhalten wie in v2 (inklusives Ende) nie einen Slot zu viel liefert.
   *
   * @param {object} opts
   * @param {Date} opts.from
   * @param {Date} opts.to   exklusiv
   * @param {string} [opts.tariffType='all']
   * @returns {Promise<{ publishedAt: Date|null, slots: ReturnType<normalizeSlot>[] }>}
   */
  async getPrices({ from, to, tariffType = 'all' }) {
    if (!TARIFF_TYPES.includes(tariffType)) throw new Error(`Unbekannter tariff_type: ${tariffType}`);
    if (!(from instanceof Date) || !(to instanceof Date) || !(to > from)) throw new Error('from/to ungültig');

    const start = new Date(Math.floor(from.getTime() / SLOT_MS) * SLOT_MS);
    const endInclusive = new Date(to.getTime() - 1000);
    const url = this.buildUrl({ start, endInclusive, tariffType });

    const body = await this._request(url);

    if (!body || !Array.isArray(body.prices)) {
      throw new InnostromError(`Unerwartete Antwort: ${JSON.stringify(body).slice(0, 200)}`, 'INVALID_RESPONSE');
    }

    const seen = new Set();
    const slots = body.prices
      .map(normalizeSlot)
      .filter((s) => s.start >= start && s.start < to)
      .filter((s) => (seen.has(s.start.getTime()) ? false : seen.add(s.start.getTime())))
      .sort((a, b) => a.start - b.start);

    const publishedAt = body.publication_timestamp ? new Date(body.publication_timestamp) : null;
    return { publishedAt, slots };
  }

  /** Prüft Zugangsdaten (kleine Abfrage der aktuellen Stunde). Wirft InnostromError bei Fehler. */
  async testConnection(now = new Date()) {
    const from = new Date(Math.floor(now.getTime() / SLOT_MS) * SLOT_MS);
    const { slots } = await this.getPrices({ from, to: new Date(from.getTime() + 4 * SLOT_MS), tariffType: 'integrated' });
    return { ok: true, slotCount: slots.length };
  }

  /**
   * Link-Status abfragen (nur Anmeldung beim Netzbetreiber).
   * @param {string} redirectUri  Adresse, zu der der Kunde nach dem Verbinden zurückgeschickt wird
   * @returns {Promise<{status:'link_required'|'link_established'|'link_unavailable', url:string|null}>}
   */
  async getLink(redirectUri) {
    this._requireSession();
    const qs = new URLSearchParams({ ems_instance_id: this.emsInstanceId, redirect_uri: redirectUri });
    const body = await this._request(`${this.baseUrl}/v3/emsLink?${qs.toString()}`);
    return { status: body && body.link_status, url: (body && body.linking_process_redirect_uri) || null };
  }

  /** Verbindung zum Messpunkt beim Netzbetreiber aufheben (nur Anmeldung beim Netzbetreiber). */
  async unlink() {
    this._requireSession();
    const qs = new URLSearchParams({ ems_instance_id: this.emsInstanceId });
    const body = await this._request(`${this.baseUrl}/v3/emsLink?${qs.toString()}`, { method: 'DELETE' });
    return !!(body && body.unlink_status === 'link_removed');
  }

  _requireSession() {
    if (!this.session) throw new Error('Nur mit Anmeldung beim Netzbetreiber möglich');
  }

  async _bearer(forceRefresh) {
    if (!this.session) return this.token;
    if (forceRefresh) await this.session.refresh();
    return this.session.getAccessToken();
  }

  async _request(url, { method = 'GET' } = {}) {
    let res = await this._fetchOnce(url, method, await this._bearer(false));
    // Access-Token abgelaufen oder widerrufen: einmal erneuern und wiederholen.
    if (res.status === 401 && this.session) res = await this._fetchOnce(url, method, await this._bearer(true));

    let body = null;
    const text = await res.text();
    try {
      body = text ? JSON.parse(text) : null;
    } catch { /* kein JSON */ }

    if (res.ok) return body;

    // v3 liefert {"error": "..."}, v2 {"status", "message"}.
    const msg = (body && (body.error || body.message)) || `HTTP ${res.status}`;
    if (this.session && res.status === 403 && /not linked/i.test(String(msg))) {
      throw new InnostromError(`Nicht mit einem Messpunkt verbunden: ${msg}`, 'NOT_LINKED', res.status);
    }
    if (res.status === 401 || res.status === 403) {
      // 403 kommt bei falschem Token und bei falscher Messpunktnummer; 401 nach dem Erneuern heisst: neu anmelden.
      const err = new InnostromError(`Zugangsdaten ungültig: ${msg}`, 'AUTH', res.status);
      if (this.session) err.reauth = true;
      throw err;
    }
    if (res.status >= 400 && res.status < 500) throw new InnostromError(msg, 'BAD_REQUEST', res.status);
    throw new InnostromError(msg, 'SERVER', res.status);
  }

  async _fetchOnce(url, method, bearer) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetch(url, {
        method,
        headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json' },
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
  InnostromClient,
  InnostromError,
  ENVIRONMENTS,
  TEST_METERING_CODE,
  TARIFF_TYPES,
  COMPONENTS,
  normalizeSlot,
  energyPrice,
};
