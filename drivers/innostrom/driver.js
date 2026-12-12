'use strict';

const Homey = require('homey');
const { InnostromClient, InnostromError, TEST_METERING_CODE } = require('../../lib/InnostromClient');
const { OAuthPairing } = require('../../lib/OAuthPairing');
const { loadOAuthConfig, UTILITIES_URL } = require('../../lib/OAuthConfig');
const { fetchUtilityList } = require('../../lib/Utilities');

const PAIR_TEXT_KEYS = [
  'pair.chooseTitle', 'pair.chooseUtility', 'pair.chooseUtilityPlaceholder', 'pair.chooseLogin', 'pair.chooseLoginHint', 'pair.chooseToken', 'pair.chooseTokenHint',
  'pair.pendingTitle', 'pair.pendingText', 'pair.pendingResume', 'pair.pendingRestart',
  'pair.linkTitle', 'pair.linkIntro', 'pair.linkStep1', 'pair.linkStep2', 'pair.linkStep3', 'pair.linkOpen', 'pair.linkPreparing',
  'pair.linkWaiting', 'pair.linkConnected', 'pair.linkTimeout', 'pair.linkFailed', 'pair.linkRetry',
];

// session.emit liefert ein Promise; nach beendeter Sitzung kann es scheitern, das ist hier egal.
const safeEmit = (session, event, data) => Promise.resolve()
  .then(() => session.emit(event, data))
  .catch(() => {});

class InnostromDriver extends Homey.Driver {

  async onInit() {
    // Anmeldung beim Netzbetreiber (OAuth): nur verfügbar, wenn env.json mit den App-Zugangsdaten
    // im Paket liegt. Der Stand lebt im Treiber und nicht in der Pair-Sitzung, weil Homey die Sitzung
    // beendet, sobald das Verbindungs-Popup länger im Vordergrund war (siehe lib/OAuthPairing.js).
    const config = loadOAuthConfig(Homey.env);
    this.pairing = config ? new OAuthPairing({
      ...config,
      setTimer: (fn, ms) => this.homey.setTimeout(fn, ms),
      clearTimer: (handle) => this.homey.clearTimeout(handle),
      log: (...args) => this.log('[oauth]', ...args),
      loadRemoteUtilities: () => fetchUtilityList(UTILITIES_URL),
    }) : null;
  }

  async onUninit() {
    if (this.pairing) await this.pairing.discard('App beendet').catch(() => {});
  }

  /** Handler für den Weg «Anmelden beim Netzbetreiber». */
  _registerOAuthHandlers(session, { onLinkDone = async () => ({ done: false }), utility = null } = {}) {
    const pairing = this.pairing;
    let chosenUtility = utility; // Reparatur: der gespeicherte Netzbetreiber des Geräts; Pairing: die Wahl des Kunden

    // Texte der Pair-Seiten (Homey.__ lässt sich in diesen Seiten nicht gefahrlos benutzen).
    session.setHandler('texts', async () => {
      const out = {};
      for (const key of PAIR_TEXT_KEYS) out[key] = this.homey.__(key);
      return out;
    });
    session.setHandler('config', async () => ({
      oauth: !!pairing,
      utilities: pairing ? await pairing.loadUtilities() : [],
      selected: this.homey.settings.get('oauth_utility') || null,
    }));
    session.setHandler('choose_utility', async (id) => {
      if (pairing && pairing.utilities().some((u) => u.id === id)) {
        chosenUtility = id;
        this.homey.settings.set('oauth_utility', id); // beim nächsten Mal vorgewählt
      }
      return true;
    });
    session.setHandler('pending_info', async () => (pairing ? pairing.info() : { pending: false, status: null }));
    session.setHandler('resume', async () => (pairing ? pairing.resume() : { view: null }));
    session.setHandler('discard', async () => {
      if (pairing) await pairing.discard('Neu beginnen');
      return true;
    });
    session.setHandler('prepare_link', async () => {
      try {
        const { status, url } = await pairing.prepareLink();
        return { status, url: status === 'link_required' ? url : null };
      } catch (err) {
        // Die Seite zeigt nur Art und HTTP-Status, der Meldungstext ist deutsch und steht im Log
        this.error('Verknüpfung fehlgeschlagen:', err.message);
        throw new Error([err.code, err.status].filter(Boolean).join(' ') || 'ERROR');
      }
    });
    session.setHandler('check_link', async () => pairing.checkLink());
    session.setHandler('link_done', async () => onLinkDone());

    return async (view) => {
      if (view !== 'login_oauth2' || !pairing) return;
      const authUrl = await pairing.begin(chosenUtility);
      // createOAuth2Callback liefert ein Promise.
      const callback = await this.homey.cloud.createOAuth2Callback(authUrl);
      callback
        .on('url', (url) => {
          safeEmit(session, 'url', url);
        })
        .on('code', async (code) => {
          try {
            // Das Relay kann bei einem Fehler des Logins ein Error-Objekt statt eines Codes liefern.
            if (code instanceof Error) throw code;
            await pairing.complete(code);
          } catch (err) {
            // Nie Tokens oder Code loggen, nur die Meldung.
            this.error('[oauth] Anmeldung fehlgeschlagen:', err && err.message);
            safeEmit(session, 'error', this.homey.__('pair.loginFailed'));
            return;
          }
          // Die Sitzung kann inzwischen beendet sein (App im Hintergrund): der Stand bleibt trotzdem
          // erhalten, und die erste Seite bietet beim nächsten Pairing «Fortsetzen» an.
          safeEmit(session, 'authorized');
        });
    };
  }

  async onPair(session) {
    let credentials = null;
    let mode = null; // 'token' | 'oauth'

    const onShowView = this._registerOAuthHandlers(session);
    session.setHandler('showView', async (view) => {
      this.log('[pair] Seite', view);
      if (view === 'login_credentials') mode = 'token';
      else if (view === 'list_devices' && this.pairing && this.pairing.pending && !credentials) mode = 'oauth';
      await onShowView(view);
    });
    session.setHandler('disconnect', async () => {
      this.log('[pair] Sitzung beendet, Modus:', mode || 'offen');
    });

    // Built-in login_credentials template (username/password) instead of a custom pair
    // view - see drivers/innostrom/driver.compose.json. Proven pattern, mirrors
    // com.rickd.huum's drivers/uku/driver.js.
    session.setHandler('login', async ({ username, password }) => {
      const meteringCode = String(username || '').trim();
      const token = String(password || '').trim();
      // The public test metering code is a fixed, known constant, so pairing with it
      // auto-detects the test environment - no separate environment picker needed.
      const environment = meteringCode === TEST_METERING_CODE ? 'test' : 'production';

      const client = new InnostromClient({ meteringCode, token, environment });
      try {
        await client.testConnection();
      } catch (err) {
        if (err instanceof InnostromError && err.code === 'AUTH') return false;
        throw err;
      }

      credentials = { meteringCode, token, environment };
      return true;
    });

    session.setHandler('list_devices', async () => {
      if (!credentials && this.pairing && this.pairing.pending) return this._oauthDeviceList();
      if (!credentials) throw new Error('Not logged in');
      const { meteringCode, token, environment } = credentials;
      return [{
        name: `InnoStrom ${meteringCode.slice(-8)}`,
        data: { id: meteringCode },
        settings: {
          metering_code: meteringCode,
          token,
          environment,
        },
      }];
    });
  }

  /**
   * Gerät für die Anmeldung beim Netzbetreiber. Die Tokens liegen im Store des Geräts (nicht in den
   * Einstellungen, damit sie nirgends angezeigt werden). `data.id` ist die Verbindungs-ID (nicht die
   * Messpunktnummer): So lässt sich dieselbe Messpunktnummer parallel zu einem Gerät mit API-Token
   * betreiben, und jede Verbindung hat ihr eigenes Gerät. Die Messpunktnummer steht in den Einstellungen.
   */
  // Name des Netzbetreibers; sonst wie bisher ein Stück der Messpunktnummer oder Kennung.
  _deviceSuffix(o) {
    const list = this.pairing.utilities ? this.pairing.utilities() : [];
    const found = list.find((u) => u.id === o.utility);
    return found ? found.name : String(o.meteringCode || o.emsInstanceId).slice(-8);
  }

  _oauthDeviceList() {
    const o = this.pairing.peek();
    return [{
      name: `InnoStrom ${this._deviceSuffix(o)}`,
      data: { id: o.emsInstanceId },
      settings: { metering_code: o.meteringCode || '', token: '', environment: 'production' },
      store: {
        oauth: {
          tokens: o.tokens, utility: o.utility, environment: o.environment, emsInstanceId: o.emsInstanceId,
        },
      },
    }];
  }

  /** Vom Gerät aufgerufen, sobald es hinzugefügt wurde: der Zwischenstand gehört jetzt dem Gerät. */
  oauthDeviceAdded() {
    if (this.pairing) this.pairing.confirm();
  }

  async onRepair(session, device) {
    const oauthDevice = device.isOAuth;

    // Geräte mit Anmeldung beim Netzbetreiber: neu anmelden und neu verbinden. Die Messpunktnummer
    // muss dieselbe bleiben (Flow-Karten verweisen auf dieses Gerät).
    const stored = device.getStoreValue('oauth');
    const onShowView = this._registerOAuthHandlers(session, {
      utility: stored && stored.utility ? stored.utility : null,
      onLinkDone: async () => {
        const o = this.pairing.peek();
        if (o.meteringCode && o.meteringCode !== device.getSetting('metering_code')) {
          await this.pairing.discard('anderer Messpunkt');
          throw new Error(this.homey.__('repair.meteringCodeMismatch'));
        }
        await device.adoptOAuth({
          tokens: o.tokens, utility: o.utility, environment: o.environment, emsInstanceId: o.emsInstanceId,
        });
        this.pairing.confirm();
        return { done: true };
      },
    });
    session.setHandler('repair_mode', async () => ({ mode: oauthDevice && this.pairing ? 'oauth' : 'token' }));
    session.setHandler('showView', async (view) => onShowView(view));

    session.setHandler('login', async ({ username, password }) => {
      const meteringCode = String(username || '').trim();
      const token = String(password || '').trim();

      // data.id (the metering point) is immutable once paired - a mismatch here means the
      // user is trying to repoint this device at a different metering point, which needs a
      // fresh pairing (a new device) instead, since Flow cards etc. already reference this
      // device's id.
      if (meteringCode !== device.getData().id) {
        throw new Error(this.homey.__('repair.meteringCodeMismatch'));
      }

      const environment = meteringCode === TEST_METERING_CODE ? 'test' : device.getSetting('environment');
      const client = new InnostromClient({ meteringCode, token, environment });
      try {
        await client.testConnection();
      } catch (err) {
        if (err instanceof InnostromError && err.code === 'AUTH') return false;
        throw err;
      }

      // setSettings() does not trigger the device's onSettings() (see Homey SDK docs), so
      // the device has to be told explicitly to pick up the new token - mirrors
      // com.rickd.huum's onCredentialsUpdated() convention.
      await device.setSettings({ token, environment });
      await device.onCredentialsUpdated();

      return true;
    });
  }

}

module.exports = InnostromDriver;
