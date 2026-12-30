'use strict';

const Homey = require('homey');
const { InnostromClient, InnostromError } = require('../../lib/InnostromClient');
const { OAuthSession } = require('../../lib/OAuthSession');
const { loadOAuthConfig } = require('../../lib/OAuthConfig');
const { PriceStore } = require('../../lib/PriceStore');
const { PriceHistory } = require('../../lib/PriceHistory');
const { shouldRetryTomorrow, DAILY_FETCH_TIME } = require('../../lib/FetchSchedule');
const {
  CostTracker, normalizeRefs, refForDay, refImportPrice,
} = require('../../lib/CostTracker');
const { analyzeDay, efficiency } = require('../../lib/ShadowBattery');
const { buildDayTable } = require('../../lib/PriceTable');
const { normalizeHourlyOutput, formatHourlyPrice } = require('../../lib/HourlyOutput');
const CostBackup = require('../../lib/CostBackup');
const StatusRules = require('../../lib/StatusRules');
const DailyDigest = require('../../lib/DailyDigest');
const {
  SLOT_MS, localParts, localDateKey, startOfLocalDay, addLocalDays, floorToSlot, windowAround, nextLocalTime, parseHHMM,
} = require('../../lib/time');

// Backoff steps for a failed daily fetch (network/server errors) - see SPEC "Fehler".
const BACKOFF_MINUTES = [1, 2, 5, 10, 15];
// Stop escalating after this many consecutive failures and wait for the next regularly
// scheduled attempt instead - a permanently broken API must not turn into an unbounded
// 15-minutely request stream.
const BACKOFF_MAX_TRIES = 6;
// If tomorrow's prices still aren't complete, keep polling every 15 min until this local
// cut-off, then give up for the day (alarm_no_tomorrow / fallback price takes over).
const NO_TOMORROW_ALARM_TIME = { hour: 18, minute: 30 };
// A day counts as "published" once this share of it has prices, not only at exactly
// 100%: a supplier that permanently drops a single slot must not be hunted forever and
// must not raise a false alarm_no_tomorrow.
const TOMORROW_COVERAGE_RATIO = 0.95;

function formatHHMM(date, tz) {
  const p = localParts(date, tz);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

function formatDateTime(date, tz) {
  const p = localParts(date, tz);
  return `${String(p.day).padStart(2, '0')}.${String(p.month).padStart(2, '0')}. ${formatHHMM(date, tz)}`;
}

// Next occurrence of toHHMM strictly after `now` - today if that time is still ahead,
// otherwise tomorrow. Unlike windowAround this has no "from" side to wrap around.
function resolveUntil(now, toHHMM, tz) {
  const t = parseHHMM(toHHMM);
  return nextLocalTime(now, t.hour, t.minute, tz);
}

function isAtOrAfterLocal(now, tz, { hour, minute }) {
  const p = localParts(now, tz);
  return p.hour > hour || (p.hour === hour && p.minute >= minute);
}

class InnostromDevice extends Homey.Device {

  async onInit() {
    await this._migrateCapabilities();

    this.tz = this.homey.clock.getTimezone() || 'Europe/Zurich';
    this._applySettings(this.getSettings());

    this.priceStore = PriceStore.fromJSON(this.getStoreValue('slots') || [], { field: this._storeField, tz: this.tz });

    this.priceHistory = PriceHistory.fromJSON(this.getStoreValue('dayStats')); // Tagesliste (min/Mittel/max, Verteilung der Preisstufen) als Datenbasis
    try {
      if (this.priceHistory.recordAround(this.priceStore, new Date(), this._levelThresholds)) await this.setStoreValue('dayStats', this.priceHistory.toJSON());
    } catch (err) {
      this.error('Tagesliste:', err.message);
    }
    this.costTracker = CostTracker.fromJSON(this.getStoreValue('cost'), { tz: this.tz });
    this._applyCostSettings();
    this._costTimer = null;
    this._backupTimer = null;
    this._restoring = false;
    this._reportSeen = this.getStoreValue('reportSeen') || {}; // { [Zähler]: { flow: ms, auto: ms } }
    this._status = this.getStoreValue('status') || {};

    this._onAppSetting = (key) => {
      if (this._restoring) return;
      if (['monitor_hours', 'monitor_notify', 'monitor_kinds', 'monitor_consumers'].includes(key)) {
        this._checkReports(new Date()).catch((err) => this.error('Überwachung fehlgeschlagen:', err));
        return;
      }
      if (key === 'feed_in_mode' || key === 'ref_periods') {
        // Stored per-day prices include the feed-in price: recompute them with the new setting.
        this._applyCostSettings();
        if (key === 'ref_periods') this.costTracker.resplitTariff(this._refPeriods());
        this._refreshDayPrices();
        return;
      }
      if (key !== 'vat_percent') return;
      const before = this._vatPercent;
      this._vatPercent = this._readVat(this.getSettings());
      // Wechsel zwischen «mit» und «ohne MWST» gilt auch für die erfassten Tage (ein neuer Satz nur ab jetzt)
      if ((before === 0) !== (this._vatPercent === 0)) {
        const factor = (1 + this._vatPercent / 100) / (1 + before / 100);
        this.costTracker.rescaleDynamic(factor);
        this._refreshDayPrices(factor);
      }
      this._updateCapabilities(new Date()).catch((err) => this.error('MWST-Update fehlgeschlagen:', err));
    };
    this.homey.settings.on('set', this._onAppSetting);

    this._tickTimer = null;
    this._dailyTimer = null;
    this._retryTimer = null;
    this._backoffIndex = 0;
    this._previousDisplayPrice = null;
    // Day key of the "tomorrow" that has already been announced; a boolean would stay true
    // after the first day and the trigger would never fire again until the app restarts.
    const tomorrowNow = addLocalDays(new Date(), 1, this.tz);
    this._tomorrowAnnouncedFor = this.priceStore.hasFullDay(tomorrowNow, { ratio: TOMORROW_COVERAGE_RATIO })
      ? localDateKey(tomorrowNow, this.tz)
      : null;
    this._noTomorrowAlarmDate = null;

    this._triggerPriceChanged = this.homey.flow.getDeviceTriggerCard('price_changed');
    this._triggerTomorrowAvailable = this.homey.flow.getDeviceTriggerCard('tomorrow_available');
    this._triggerPriceBelow = this.homey.flow.getDeviceTriggerCard('price_below');
    this._triggerPriceAbove = this.homey.flow.getDeviceTriggerCard('price_above');
    this._triggerCheapestBlockStarts = this.homey.flow.getDeviceTriggerCard('cheapest_block_starts');
    this._triggerNoPricesForTomorrow = this.homey.flow.getDeviceTriggerCard('no_prices_for_tomorrow');
    this._triggerReportsMissing = this.homey.flow.getDeviceTriggerCard('reports_missing');
    this._triggerReportsBack = this.homey.flow.getDeviceTriggerCard('reports_back');
    this._triggerDaySummarised = this.homey.flow.getDeviceTriggerCard('day_summarised');

    await this._updateCapabilities(new Date());
    this._scheduleTick();
    this._scheduleDailyFetch();

    await this._syncOptionalCapabilities();
    this._scheduleBackup();
    this._initialFetch().catch((err) => this.error('Initialabruf fehlgeschlagen:', err));
  }

  /**
   * A driver's `capabilities` list in driver.compose.json only applies to newly paired
   * devices - it does not retroactively reach devices paired before a capability was
   * added (e.g. button/last_update, added after this device already existed). Adds
   * whatever the manifest declares that this specific device instance is still missing.
   */
  async _migrateCapabilities() {
    // The tile's refresh button was dropped: the Flow card "Reload prices now" remains, and the
    // settings page reloads missing prices by itself.
    if (this.hasCapability('button')) {
      await this.removeCapability('button').catch((err) => this.error('Capability button konnte nicht entfernt werden:', err));
    }
    const declared = (this.driver.manifest && this.driver.manifest.capabilities) || [];
    for (const capabilityId of declared) {
      if (!this.hasCapability(capabilityId)) {
        await this.addCapability(capabilityId).catch((err) => this.error(`Capability ${capabilityId} konnte nicht nachgerüstet werden:`, err));
      }
    }
  }

  async onUninit() {
    this.homey.settings.removeListener('set', this._onAppSetting);
    this._clearTimers();
    await this._flushCost();
  }

  async onDeleted() {
    this.homey.settings.removeListener('set', this._onAppSetting);
    this._clearTimers();
    // Anmeldung beim Netzbetreiber: Verbindung trennen und Token widerrufen, damit beim Netzbetreiber
    // nichts Totes zurückbleibt. Fehler (kein Netz o. Ä.) sind nicht schlimm, nur ins Log.
    if (this.isOAuth && this.client) {
      await this.client.unlink().catch((err) => this.error('Trennen beim Löschen fehlgeschlagen:', err && err.message));
      await this._oauthSession.revoke().catch(() => {});
    }
    // Last chance to keep the cost data: the app-level backup survives removing the device.
    await this.writeBackup().catch((err) => this.error('Sicherung beim Löschen fehlgeschlagen:', err));
  }

  _clearTimers() {
    if (this._tickTimer) this.homey.clearTimeout(this._tickTimer);
    if (this._dailyTimer) this.homey.clearTimeout(this._dailyTimer);
    if (this._retryTimer) this.homey.clearTimeout(this._retryTimer);
    if (this._backupTimer) this.homey.clearTimeout(this._backupTimer);
    this._backupTimer = null;
    this._tickTimer = null;
    this._dailyTimer = null;
    this._retryTimer = null;
  }

  _applySettings(settings) {
    this._environment = settings.environment === 'test' ? 'test' : 'production';
    this._priceField = ['integrated', 'electricity', 'grid'].includes(settings.price_field) ? settings.price_field : 'integrated';
    // «Nur Netz (inkl. Abgaben)» ist der angezeigte Netzpreis (dso), nicht das Feld `grid` der API (dort fehlen die Abgaben)
    this._storeField = this._priceField === 'grid' ? 'dso' : this._priceField;
    this._vatPercent = this._readVat(settings);
    this._fallbackPrice = Number(settings.fallback_price) > 0 ? Number(settings.fallback_price) : null;
    this._levelThresholds = {
      veryCheap: (Number(settings.level_very_cheap_percent) || 75) / 100,
      cheap: (Number(settings.level_cheap_percent) || 90) / 100,
      expensive: (Number(settings.level_expensive_percent) || 110) / 100,
      veryExpensive: (Number(settings.level_very_expensive_percent) || 125) / 100,
    };

    this.client = this._buildClient(settings);
  }

  /** Gerät mit Anmeldung beim Netzbetreiber (Tokens im Store) statt Messpunktnummer und API-Token. */
  get isOAuth() {
    return !!this.getStoreValue('oauth');
  }

  _buildClient(settings) {
    if (!this.isOAuth) {
      return new InnostromClient({
        meteringCode: this.getData().id,
        token: settings.token,
        environment: this._environment,
        tz: this.tz,
      });
    }
    const stored = this.getStoreValue('oauth');
    const config = loadOAuthConfig(Homey.env);
    if (!config) {
      this.error('[oauth] env.json fehlt (Homey.env), Anmeldung beim Netzbetreiber nicht möglich');
      return null;
    }
    // Eine einzige Sitzung pro Gerät: der Refresh-Token ist rotierend, zwei parallele Erneuerungen
    // würden sich gegenseitig ungültig machen.
    if (!this._oauthSession) {
      this._oauthSession = new OAuthSession({
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        utility: stored.utility,
        environment: stored.environment,
        tokens: stored.tokens,
        // Jede Erneuerung sofort speichern: der alte Refresh-Token ist danach ungültig.
        onTokens: async (tokens) => {
          await this.setStoreValue('oauth', { ...this.getStoreValue('oauth'), tokens });
        },
      });
    }
    return new InnostromClient({ emsInstanceId: stored.emsInstanceId, session: this._oauthSession, tz: this.tz });
  }

  /** Neue Tokens nach erneuter Anmeldung (Reparatur): Sitzung ersetzen und Hinweis zurücksetzen. */
  async adoptOAuth(oauth) {
    // Alte Verbindung beim Netzbetreiber nach Möglichkeit aufräumen (meist ist sie schon ungültig).
    if (this.client) await this.client.unlink().catch(() => {});
    this._oauthSession = null;
    await this.setStoreValue('oauth', oauth);
    await this.unsetStoreValue('reauthNotified').catch(() => {});
    await this.onCredentialsUpdated();
  }

  async onAdded() {
    if (this.isOAuth) this.driver.oauthDeviceAdded();
    await this._notifySetupOnce().catch((err) => this.error('Hinweis zur Einrichtung:', err && err.message));
  }

  // VAT is an app-wide setting (settings page). Devices paired before that still have the
  // old per-device value, which is used until the app-wide one is set.
  _readVat(deviceSettings) {
    const appValue = this.homey.settings.get('vat_percent');
    const v = Number(appValue !== null && appValue !== undefined ? appValue : deviceSettings.vat_percent);
    return Number.isFinite(v) && v >= 0 ? v : 8.1;
  }

  /** Reference tariff periods from the app settings (settings page), normalized. */
  _refPeriods() {
    return normalizeRefs(this.homey.settings.get('ref_periods') || []);
  }

  /** Reference import price (Rp./kWh) for one slot, null if none is configured for that day. */
  _refPriceAt(start, refs) {
    const ref = refForDay(refs, localDateKey(start, this.tz));
    return ref && ref.price > 0 ? refImportPrice(start, ref, this.tz) : null;
  }

  /** Vergütung «wie Referenztarif» wird beim Auswerten gerechnet und gilt damit auch rückwirkend. */
  _applyCostSettings() {
    this.costTracker.feedInFromRef = this.homey.settings.get('feed_in_mode') !== 'api';
  }

  /**
   * Gespeicherte Tagespreise nach geänderten Einstellungen neu rechnen. Vergangene Tage bleiben: was der Preisspeicher
   * nicht mehr kennt, wird mit `dynFactor` umgerechnet (MWST-Wechsel); bei «Vergütung wie Referenztarif» kommt die
   * Vergütung aus dem Referenztarif des jeweiligen Tages.
   */
  _refreshDayPrices(dynFactor = 1) {
    const known = (st) => {
      const slot = this.priceStore.slots.get(st.getTime());
      return slot && typeof slot.integrated === 'number' && Number.isFinite(slot.integrated) ? this._costPricesAt(st) : null;
    };
    const refMode = this.homey.settings.get('feed_in_mode') !== 'api';
    this.costTracker.refreshDayPrices(known, { dynFactor, feedInAt: refMode ? (st) => this._feedInRp(st, {}) : null });
    const now = new Date();
    this.costTracker.ensureDayPrices(localDateKey(now, this.tz), now, (st) => this._costPricesAt(st));
    this._markCostDirty();
  }

  /** Wirft eine übersetzte Meldung, wenn die neuen Einstellungen nicht zusammenpassen. */
  _checkSettings(settings, changedKeys) {
    if (!this.isOAuth && changedKeys.includes('token') && !String(settings.token || '').trim()) {
      throw new Error(this.homey.__('device.errorTokenMissing'));
    }
    if (changedKeys.some((k) => k.startsWith('level_'))) {
      const v = (k, d) => Number(settings[k]) || d;
      if (v('level_very_cheap_percent', 75) > v('level_cheap_percent', 90)) throw new Error(this.homey.__('device.errorLevelCheap'));
      if (v('level_very_expensive_percent', 125) < v('level_expensive_percent', 110)) throw new Error(this.homey.__('device.errorLevelExpensive'));
    }
  }

  async onSettings({ newSettings, changedKeys }) {
    const credentialsChanged = ['token', 'environment'].some((k) => changedKeys.includes(k));
    this._checkSettings(newSettings, changedKeys); // zuerst prüfen: bei einem Fehler darf nichts halb übernommen sein
    this._applySettings(newSettings);
    if (this.priceStore) this.priceStore.field = this._storeField;
    // Andere Preisart: der letzte Preis ist nicht vergleichbar, sonst löst «fällt unter» allein durch das Umstellen aus
    if (changedKeys.includes('price_field')) this._previousDisplayPrice = null;

    if (changedKeys.some((k) => k === 'show_costs' || k === 'show_feedin' || k === 'show_battery')) {
      await this._syncOptionalCapabilities(newSettings, { changed: true });
    }

    if (credentialsChanged) {
      this._backoffIndex = 0;
      this._initialFetch().catch((err) => this.error('Neuabruf nach Settings-Änderung fehlgeschlagen:', err));
    } else {
      await this._updateCapabilities(new Date());
    }
  }

  /**
   * Called by driver.js's onRepair after it calls setSettings() with the new token -
   * setSettings() does not itself trigger onSettings() (Homey SDK docs), so this is the
   * explicit equivalent of the credentialsChanged branch above for that path.
   */
  async onCredentialsUpdated() {
    this._applySettings(this.getSettings());
    if (this.priceStore) this.priceStore.field = this._storeField;
    this._backoffIndex = 0;
    await this._initialFetch();
  }

  // ---------------------------------------------------------------------
  // Fetching
  // ---------------------------------------------------------------------

  async _initialFetch() {
    const from = startOfLocalDay(new Date(), this.tz);
    const to = addLocalDays(from, 2, this.tz);
    try {
      await this._fetchRange(from, to);
      await this.setAvailable();
      this._backoffIndex = 0;
    } catch (err) {
      await this._handleFetchError(err, () => this._initialFetch());
      return;
    }
    // Nach abgelehnten Zugangsdaten (Tagesabruf gestoppt) und neuen Zugangsdaten bzw. Reparatur: Tagesabruf wieder planen
    if (!this._dailyTimer) this._scheduleDailyFetch();
    await this._announceTomorrow(); // auch nach einem Neustart am Abend oder «Preise jetzt neu laden»
    await this._updateCapabilities(new Date());
  }

  /** Auslöser «Preise für morgen sind da», einmal je Tag. @returns {Promise<boolean>} true, wenn der Folgetag vollständig ist */
  async _announceTomorrow(tomorrow = addLocalDays(new Date(), 1, this.tz)) {
    if (!this.priceStore.hasFullDay(tomorrow, { ratio: TOMORROW_COVERAGE_RATIO })) return false;
    const key = localDateKey(tomorrow, this.tz);
    if (this._tomorrowAnnouncedFor !== key) {
      this._tomorrowAnnouncedFor = key;
      await this._fireTomorrowAvailable(tomorrow);
    }
    return true;
  }

  async _runDailyFetch() {
    this._scheduleDailyFetch(); // der nächste Tagesauftrag steht immer; Wiederholungen kommen dazu
    const tomorrow = addLocalDays(new Date(), 1, this.tz);
    const tomorrowStart = startOfLocalDay(tomorrow, this.tz);
    // Fehlt auch heute etwas (Ausfall, App-Start ohne Netz), gleich mitholen
    const from = this.priceStore.hasFullDay(new Date()) ? tomorrowStart : startOfLocalDay(new Date(), this.tz);
    const to = addLocalDays(tomorrowStart, 1, this.tz);

    try {
      await this._fetchRange(from, to);
      await this.setAvailable();
      this._backoffIndex = 0;
    } catch (err) {
      const outcome = await this._handleFetchError(err, () => this._runDailyFetch());
      // AUTH already means "no retry of any kind until Settings change" (see SPEC), so the
      // daily job armed above must stay dead too. Any other give-up keeps tomorrow's attempt,
      // otherwise a permanently failing fetch would silently kill the recurring job for good.
      if (outcome === 'auth') this._stopDailyFetch();
      return;
    }

    if (await this._announceTomorrow(tomorrow)) {
      this.log('Tagesabruf: Folgetag vollständig');
      this._scheduleDailyFetch();
    } else if (shouldRetryTomorrow(new Date(), this.tz)) {
      this.log('Tagesabruf: Folgetag fehlt noch, neuer Versuch in 15 Min.');
      this._scheduleRetry(() => this._runDailyFetch(), 15 * 60 * 1000);
    } else {
      this.log('Tagesabruf: Folgetag fehlt, nächster Versuch zum Tagesabruf (17:05)');
      this._scheduleDailyFetch();
    }

    await this._updateCapabilities(new Date());
  }

  /** Fetches [from, to), stores the slots and persists. Throws InnostromError on failure. */
  async _fetchRange(from, to) {
    if (!this.client) throw new InnostromError('Anmeldung beim Netzbetreiber nicht verfügbar (env.json fehlt, Homey.env)', 'AUTH');
    this._fetching = (this._fetching || 0) + 1;
    let slots;
    try {
      ({ slots } = await this.client.getPrices({ from, to, tariffType: 'all' }));
    } finally {
      this._fetching -= 1;
    }
    this.priceStore.upsert(slots);
    this.priceStore.prune(startOfLocalDay(addLocalDays(new Date(), -1, this.tz), this.tz));
    await this.setStoreValue('slots', this.priceStore.toJSON());
    try {
      if (this.priceHistory.recordAround(this.priceStore, new Date(), this._levelThresholds)) await this.setStoreValue('dayStats', this.priceHistory.toJSON());
    } catch (err) {
      this.error('Tagesliste:', err.message); // reine Statistik, darf den Abruf nie stören
    }
    await this._setCapabilitySafe('last_update', formatDateTime(new Date(), this.tz));
    await this._recordFetch(null);
  }

  /** Zugangsdaten abgelehnt: kein Tagesabruf mehr, bis die Einstellungen geändert oder das Gerät repariert wird. */
  _stopDailyFetch() {
    if (this._dailyTimer) this.homey.clearTimeout(this._dailyTimer);
    this._dailyTimer = null;
    this._status.nextPlanned = null;
  }

  /** Genau eine Wiederholung gleichzeitig. */
  _scheduleRetry(fn, ms) {
    if (this._retryTimer) this.homey.clearTimeout(this._retryTimer);
    this._retryTimer = this.homey.setTimeout(() => {
      this._retryTimer = null;
      fn();
    }, ms);
    this._status.nextPlanned = Date.now() + ms;
  }

  /** @returns {Promise<'auth'|'retrying'|'gave-up'>} */
  async _handleFetchError(err, retryFn) {
    await this._recordFetch(err);
    if (this.isOAuth && err instanceof InnostromError && (err.code === 'AUTH' || err.code === 'NOT_LINKED')) {
      // Neue Anmeldung nötig (Refresh-Token abgelaufen/widerrufen) bzw. Verbindung beim Netzbetreiber
      // gelöscht. Keine Wiederholung, bis der Kunde unter «Reparieren» neu anmeldet; einmal benachrichtigen.
      await this.setUnavailable(this.homey.__(err.code === 'NOT_LINKED' ? 'device.unavailableNotLinked' : 'device.unavailableReauth'));
      if (!this.getStoreValue('reauthNotified')) {
        await this.setStoreValue('reauthNotified', true);
        Promise.resolve(this.homey.notifications.createNotification({ excerpt: this.homey.__('device.reauthNotification') }))
          .catch((e) => this.error('Benachrichtigung fehlgeschlagen:', e && e.message));
      }
      return 'auth';
    }
    if (err instanceof InnostromError && err.code === 'AUTH') {
      await this.setUnavailable(this.homey.__('device.unavailableAuth'));
      return 'auth';
    }
    if (err instanceof InnostromError && err.retryable && this._backoffIndex < BACKOFF_MAX_TRIES) {
      const minutes = BACKOFF_MINUTES[Math.min(this._backoffIndex, BACKOFF_MINUTES.length - 1)];
      this._backoffIndex += 1;
      this._scheduleRetry(retryFn, minutes * 60 * 1000);
      this.error(`Abruf fehlgeschlagen (${err.code}), neuer Versuch in ${minutes} Min.:`, err.message);
      return 'retrying';
    }
    this.error('Abruf fehlgeschlagen, gebe auf bis zum nächsten geplanten Versuch:', err);
    return 'gave-up';
  }

  // ---------------------------------------------------------------------
  // Optional capabilities (device settings "Displayed values") and the daily summary
  // ---------------------------------------------------------------------

  _wantCosts(settings) {
    const mode = settings.show_costs || 'auto';
    if (mode === 'always') return true;
    if (mode === 'never') return false;
    return Object.keys(this.costTracker.days).length > 0 || Object.keys(this.costTracker.counters).length > 0;
  }

  _wantBattery(settings) {
    const mode = settings.show_battery || 'auto';
    if (mode === 'always') return true;
    if (mode === 'never') return false;
    const t = this.costTracker;
    if (t.counters.battery_charge || t.counters.battery_discharge) return true;
    // «Zählerbasis zurücksetzen» leert die Zählerstände: mit erfassten Batterietagen bleiben die Werte am Gerät
    // (Entfernen und Hinzufügen würde Flows und Verlauf stören)
    return Object.values(t.days).some((d) => d && (d.bcAll > 0 || d.bdAll > 0));
  }

  async _updateBatteryCapabilities() {
    if (!this.hasCapability('battery_efficiency')) return;
    const s = this.getShadow();
    await this._setCapabilitySafe('battery_efficiency', s.total.efficiency === null ? null : s.total.efficiency);
    if (this.hasCapability('grid_charge_value')) {
      await this._setCapabilitySafe('grid_charge_value', s.days.length ? Math.round(s.total.gridChargeValue) / 100 : null);
    }
  }

  /**
   * Adds or removes the optional capability groups according to the device settings.
   * On «auto» a running device only ever gains values: removing one because data was deleted would break Flows and the
   * history, although it comes back with the next meter report. `changed`: the owner just changed the setting, apply it fully.
   */
  async _syncOptionalCapabilities(settings = this.getSettings(), { changed = false } = {}) {
    const keep = (mode) => !changed && (mode || 'auto') === 'auto';
    const groups = [
      { wanted: this._wantCosts(settings), keep: keep(settings.show_costs), caps: ['cost_today', 'cost_ref_today', 'savings_today', 'savings_month', 'avg_import_price_today'] },
      { wanted: settings.show_feedin !== false, caps: ['price_feedin'] },
      { wanted: this._wantBattery(settings), keep: keep(settings.show_battery), caps: ['battery_efficiency', 'grid_charge_value'] },
    ];
    for (const g of groups) {
      for (const id of g.caps) {
        if (g.wanted && !this.hasCapability(id)) {
          await this.addCapability(id).catch((err) => this.error(`Capability ${id} konnte nicht hinzugefügt werden:`, err));
        } else if (!g.wanted && !g.keep && this.hasCapability(id)) {
          await this.removeCapability(id).catch((err) => this.error(`Capability ${id} konnte nicht entfernt werden:`, err));
        }
      }
    }
  }

  async _updateCostCapabilities(now) {
    if (!this.hasCapability('cost_today')) return;
    const todayKey = localDateKey(now, this.tz);
    const refs = this._refPeriods();
    const today = this.costTracker.summary(todayKey, todayKey, refs);
    const month = this.costTracker.summary(`${todayKey.slice(0, 7)}-01`, todayKey, refs);
    // Noch nie ein Zähler gemeldet (oder alles gelöscht): leer statt «0.00», das wäre eine Aussage über den Verbrauch
    const measured = Object.keys(this.costTracker.days).length > 0 || Object.keys(this.costTracker.counters).length > 0;
    for (const [id, value] of Object.entries(DailyDigest.costValues(today, month))) {
      if (this.hasCapability(id)) await this._setCapabilitySafe(id, measured ? value : null);
    }
  }

  _buildDigest(dayKey) {
    let shadow = null;
    const todayKey = localDateKey(new Date(), this.tz);
    if (this.costTracker.shadowDayKeys(todayKey).includes(dayKey)) {
      try {
        shadow = analyzeDay(this.costTracker.shadowInputs(dayKey), this._batteryParams());
      } catch (err) {
        this.error('Batterie-Analyse für die Tageszusammenfassung fehlgeschlagen:', err);
      }
    }
    return DailyDigest.buildDigest(this.costTracker.summary(dayKey, dayKey, this._refPeriods()), dayKey, shadow);
  }

  /** Fires "the day has been summarised" once a day after 00:35 for the previous day. */
  async _checkDigest(now) {
    if (!isAtOrAfterLocal(now, this.tz, { hour: 0, minute: 35 })) return;
    const yesterdayKey = localDateKey(addLocalDays(now, -1, this.tz), this.tz);
    const last = this._status.lastDigest;
    if (last === yesterdayKey) return;
    this._status.lastDigest = yesterdayKey;
    await this.setStoreValue('status', this._status).catch(() => {});
    if (last === undefined) return; // first run after the update: do not fire for an old day
    const digest = this._buildDigest(yesterdayKey);
    if (!digest) return;
    this._triggerDaySummarised.trigger(this, digest, {})
      .catch((err) => this.error('Trigger day_summarised fehlgeschlagen:', err));
  }

  /** Test helpers for the settings page: fire the triggers on demand so Flows can be built. */
  async testDigest() {
    const yesterdayKey = localDateKey(addLocalDays(new Date(), -1, this.tz), this.tz);
    const digest = this._buildDigest(yesterdayKey);
    if (!digest) return { fired: false };
    await this._triggerDaySummarised.trigger(this, digest, {});
    return { fired: true, tokens: digest };
  }

  async testReportsMissing() {
    await this._triggerReportsMissing.trigger(this, { age: 95, kinds: this.homey.__('device.kindImport') }, {});
    return { fired: true };
  }

  /** Remembers the outcome of a fetch for the status card (error text never contains the token). */
  async _recordFetch(err) {
    const now = Date.now();
    this._status.lastFetchAttempt = now;
    if (!err) {
      this._status.lastFetchOk = now;
      this._status.failures = 0;
      this._status.lastError = null;
    } else {
      this._status.failures = (this._status.failures || 0) + 1;
      this._status.lastError = { code: (err && err.code) || 'ERROR', message: String((err && err.message) || err).slice(0, 140), at: now };
    }
    await this.setStoreValue('status', this._status).catch((e) => this.error('Status speichern fehlgeschlagen:', e));
  }

  _monitorSettings() {
    const kinds = this.homey.settings.get('monitor_kinds');
    const consumers = this.homey.settings.get('monitor_consumers');
    return {
      hours: StatusRules.normalizeHours(this.homey.settings.get('monitor_hours')),
      notify: this.homey.settings.get('monitor_notify') !== false,
      kinds: kinds && typeof kinds === 'object' ? kinds : {},
      consumers: Array.isArray(consumers) ? consumers : [],
    };
  }

  _consumerReportTimes() {
    return Object.fromEntries(Object.entries(this.costTracker.consumers)
      .map(([name, c]) => [name, c.counter && c.counter.v ? c.counter.v.time : null]));
  }

  _assessReports(nowMs) {
    return StatusRules.assessReports({
      now: nowMs,
      last: this.costTracker.lastReports(),
      consumers: this._consumerReportTimes(),
      thresholdHours: this._monitorSettings().hours,
      enabledKinds: this._monitorSettings().kinds,
      monitoredConsumers: this._monitorSettings().consumers,
    });
  }

  /** Alarm capability + one timeline message per incident when reported meters stop arriving. */
  async _checkReports(now) {
    const a = this._assessReports(now.getTime());
    const alarm = a.level === 'warn' || a.level === 'alarm';
    await this._setCapabilitySafe('alarm_reports_missing', alarm);
    if (alarm && !this._status.reportsAlarm) {
      this._status.reportsAlarm = true;
      await this.setStoreValue('status', this._status).catch(() => {});
      const kindKeys = {
        import: 'kindImport', export: 'kindExport', battery_charge: 'kindBatteryCharge', battery_discharge: 'kindBatteryDischarge',
      };
      const late = (x) => x.level === 'warn' || x.level === 'alarm';
      const lateItems = [...a.kinds.filter(late), ...a.consumers.filter(late)];
      const worstAge = Math.max(...lateItems.map((x) => x.ageMin));
      const names = [
        ...a.stale.map((k) => this.homey.__(`device.${kindKeys[k]}`)),
        ...a.staleConsumers,
      ].join(', ');
      if (this._monitorSettings().notify) {
        const age = worstAge >= 120 ? `${Math.round(worstAge / 60)} h` : `${worstAge} min`;
        await this.homey.notifications.createNotification({ excerpt: this.homey.__('device.reportsMissing', { age, kinds: names }) })
          .catch((err) => this.error('Timeline-Meldung fehlgeschlagen:', err));
      }
      this._triggerReportsMissing.trigger(this, { age: worstAge, kinds: names }, {})
        .catch((err) => this.error('Trigger reports_missing fehlgeschlagen:', err));
    } else if (!alarm && this._status.reportsAlarm) {
      this._status.reportsAlarm = false;
      await this.setStoreValue('status', this._status).catch(() => {});
      this._triggerReportsBack.trigger(this, {}, {})
        .catch((err) => this.error('Trigger reports_back fehlgeschlagen:', err));
    }
  }

  conditionReportsMissing() {
    const a = this._assessReports(Date.now());
    return a.level === 'warn' || a.level === 'alarm';
  }

  /** Everything the status card shows. Ages in minutes, times in ms. */
  getStatus() {
    const now = new Date();
    const nowMs = now.getTime();
    const s = this._status || {};
    const today = startOfLocalDay(now, this.tz);
    const tomorrow = addLocalDays(today, 1, this.tz);
    const dayAfter = addLocalDays(tomorrow, 1, this.tz);
    const slotsOf = (from, to) => this.priceStore.range(from, to).filter((x) => Number.isFinite(x.integrated)).length;
    const expected = (from, to) => Math.round((to.getTime() - from.getTime()) / SLOT_MS);
    const tomorrowFull = this.priceStore.hasFullDay(tomorrow, { ratio: TOMORROW_COVERAGE_RATIO });
    const lastOkAgeMin = s.lastFetchOk ? Math.round((nowMs - s.lastFetchOk) / 60000) : null;
    const prices = StatusRules.assessPrices({
      unavailable: !this.getAvailable(),
      haveCurrentPrice: Boolean(this.priceStore.at(now)),
      failures: s.failures || 0,
      lastOkAgeMin,
      tomorrowMissingAfterCutoff: !tomorrowFull && isAtOrAfterLocal(now, this.tz, { hour: 17, minute: 30 }),
    });
    const reports = this._assessReports(nowMs);
    const backups = this._readBackups();
    return {
      level: StatusRules.overallLevel([prices.level, reports.level]),
      environment: this.isOAuth ? ((this.getStoreValue('oauth') || {}).environment || 'production') : this._environment,
      priceField: this._priceField,
      metering: this._meteringHint(),
      appVersion: this.homey.manifest.version,
      available: this.getAvailable(),
      prices: {
        level: prices.level,
        issues: prices.issues,
        lastOk: s.lastFetchOk || null,
        lastOkAgeMin,
        lastAttempt: s.lastFetchAttempt || null,
        failures: s.failures || 0,
        lastError: s.lastError || null,
        // Fehlt der Folgetag am Abend ohne geplante Wiederholung, holt ihn der nächste Viertelstunden-Takt (_ensureTomorrow)
        nextPlanned: !tomorrowFull && !this._retryTimer && this.getAvailable() && shouldRetryTomorrow(new Date(Math.ceil((nowMs + 1) / SLOT_MS) * SLOT_MS), this.tz)
          ? Math.ceil((nowMs + 1) / SLOT_MS) * SLOT_MS
          : (s.nextPlanned && s.nextPlanned > nowMs ? s.nextPlanned : null),
        todaySlots: slotsOf(today, tomorrow),
        todayExpected: expected(today, tomorrow),
        tomorrowSlots: slotsOf(tomorrow, dayAfter),
        tomorrowExpected: expected(tomorrow, dayAfter),
      },
      reports: { ...reports, thresholdHours: this._monitorSettings().hours, notify: this._monitorSettings().notify },
      backup: backups[0] ? { createdAt: backups[0].createdAt, days: backups[0].days } : null,
    };
  }

  async actionRefresh() {
    await this._initialFetch();
    return true;
  }

  /**
   * Called when the settings page asks for the summary: if there is no price for right now
   * (fresh install, failed fetch), reload in the background. Throttled to every 5 minutes.
   * @returns {boolean} true, wenn ein Abruf gestartet wurde
   */
  ensureFresh() {
    const now = Date.now();
    if (this.priceStore.at(new Date(now))) return false;
    if (this._lastAutoFetch && now - this._lastAutoFetch < 5 * 60 * 1000) return false;
    this._lastAutoFetch = now;
    this._initialFetch().catch((err) => this.error('Automatischer Abruf fehlgeschlagen:', err));
    return true;
  }

  /**
   * Fehlen am Abend die Preise für morgen und ist keine Wiederholung geplant (Störung länger als die Wiederholungen, App-Start nach 17:05),
   * im Viertelstunden-Takt weiter abrufen. Höchstens ein Abruf je Viertelstunde, nur im Zeitfenster von shouldRetryTomorrow.
   */
  _ensureTomorrow(now) {
    if (this._retryTimer || this._fetching > 0 || !shouldRetryTomorrow(now, this.tz)) return false;
    if (this.priceStore.hasFullDay(addLocalDays(now, 1, this.tz), { ratio: TOMORROW_COVERAGE_RATIO })) return false;
    this._runDailyFetch().catch((err) => this.error('Abruf für morgen fehlgeschlagen:', err));
    return true;
  }

  // ---------------------------------------------------------------------
  // Scheduling
  // ---------------------------------------------------------------------

  _scheduleTick() {
    if (this._tickTimer) this.homey.clearTimeout(this._tickTimer);
    const now = Date.now();
    const nextSlot = Math.ceil((now + 1) / SLOT_MS) * SLOT_MS;
    const ms = nextSlot - now + 2000;
    this._tickTimer = this.homey.setTimeout(() => {
      this._onTick().catch((err) => this.error('Tick fehlgeschlagen:', err));
      this._scheduleTick();
    }, ms);
  }

  _scheduleDailyFetch() {
    if (this._dailyTimer) this.homey.clearTimeout(this._dailyTimer);
    if (this._retryTimer) {
      this.homey.clearTimeout(this._retryTimer); this._retryTimer = null;
    }

    const now = new Date();
    const target = nextLocalTime(now, DAILY_FETCH_TIME.hour, DAILY_FETCH_TIME.minute, this.tz);

    this._status.nextPlanned = target.getTime();
    this._dailyTimer = this.homey.setTimeout(() => {
      this._runDailyFetch().catch((err) => this.error('Täglicher Abruf fehlgeschlagen:', err));
    }, target.getTime() - now.getTime());
  }

  async _onTick() {
    const now = new Date();
    // Für jetzt fehlt der Preis (Ausfall, verpasster Abruf): nachladen, ausser es läuft schon eine Wiederholung
    // Sonst fehlen am Abend vielleicht die Preise für morgen: ebenfalls weiter nachladen
    if (this.getAvailable() && !this._retryTimer && !this.ensureFresh()) this._ensureTomorrow(now);
    await this._syncOptionalCapabilities();
    await this._updateCapabilities(now);
    await this._checkCheapestBlockStarts(now);
    await this._checkReports(now);
    await this._checkDigest(now);
  }

  // ---------------------------------------------------------------------
  // Capabilities / triggers
  // ---------------------------------------------------------------------

  _toDisplay(chfPerKwh) {
    let v = chfPerKwh;
    if (v === null || v === undefined) {
      if (this._fallbackPrice === null || Number.isNaN(this._fallbackPrice)) return null;
      v = this._fallbackPrice;
    }
    const rappen = v * (1 + this._vatPercent / 100) * 100;
    return Math.round(rappen * 100) / 100;
  }

  async _updateCapabilities(now) {
    const cur = this.priceStore.at(now);
    const next = this.priceStore.next(now);
    const tomorrow = addLocalDays(now, 1, this.tz);

    const total = this._toDisplay(cur ? cur.integrated : null);
    await this._setCapabilitySafe('measure_price_total', total);
    // Der Einheitstarif ist ein Gesamtpreis: ohne Preisdaten bleiben Energie- und Netzpreis leer
    await this._setCapabilitySafe('measure_price_energy', cur ? this._toDisplay(cur.electricity) : null);
    await this._setCapabilitySafe('measure_price_grid', cur ? this._toDisplay(cur.dso) : null);
    await this._setCapabilitySafe('measure_price_next', this._toDisplay(next ? next.integrated : null));

    // Wie der aktuelle Preis immer der Gesamtpreis; «Preis für Flows» gilt für Flows, Rang und Preisniveau
    const stats = this.priceStore.dayStats(now, 'integrated');
    await this._setCapabilitySafe('measure_price_min_today', stats ? this._toDisplay(stats.min) : null);
    await this._setCapabilitySafe('measure_price_max_today', stats ? this._toDisplay(stats.max) : null);
    await this._setCapabilitySafe('measure_price_avg_today', stats ? this._toDisplay(stats.avg) : null);

    await this._setCapabilitySafe('price_rank_today', this.priceStore.rankToday(now));

    const level = this.priceStore.level(now, this._levelThresholds);
    await this._setCapabilitySafe('price_level', level);
    if (this.hasCapability('price_feedin')) {
      await this._setCapabilitySafe('price_feedin', cur && Number.isFinite(cur.feedIn) ? Math.round(cur.feedIn * 10000) / 100 : null);
    }
    await this._updateCostCapabilities(now);
    await this._updateBatteryCapabilities();

    const tomorrowFull = this.priceStore.hasFullDay(tomorrow, { ratio: TOMORROW_COVERAGE_RATIO });
    const shouldAlarm = !tomorrowFull && isAtOrAfterLocal(now, this.tz, NO_TOMORROW_ALARM_TIME);
    await this._setCapabilitySafe('alarm_no_tomorrow', shouldAlarm);

    const today = localParts(now, this.tz);
    const todayKey = `${today.year}-${today.month}-${today.day}`;
    if (shouldAlarm && this._noTomorrowAlarmDate !== todayKey) {
      this._noTomorrowAlarmDate = todayKey;
      this._triggerNoPricesForTomorrow.trigger(this, {}, {}).catch((err) => this.error('Trigger no_prices_for_tomorrow fehlgeschlagen:', err));
    }
    if (!shouldAlarm) this._noTomorrowAlarmDate = null;

    // Auslöser mit derselben Preisart wie die Bedingungen («Preis für Flows»: Gesamt, nur Energie oder nur Netz)
    const flowPrice = this._toDisplay(this.priceStore.value(cur));
    const rank = this.getCapabilityValue('price_rank_today');
    if (flowPrice !== null && flowPrice !== this._previousDisplayPrice) {
      this._triggerPriceChanged.trigger(this, { price: flowPrice, level: level || 'normal', rank: rank ?? 0 }, {})
        .catch((err) => this.error('Trigger price_changed fehlgeschlagen:', err));

      const state = { price: flowPrice, previousPrice: this._previousDisplayPrice };
      this._triggerPriceBelow.trigger(this, { price: flowPrice }, state).catch((err) => this.error('Trigger price_below fehlgeschlagen:', err));
      this._triggerPriceAbove.trigger(this, { price: flowPrice }, state).catch((err) => this.error('Trigger price_above fehlgeschlagen:', err));
      this._previousDisplayPrice = flowPrice;
    }
  }

  async _setCapabilitySafe(id, value) {
    if (!this.hasCapability(id)) return;
    try {
      await this.setCapabilityValue(id, value === undefined ? null : value);
    } catch (err) {
      this.error(`Capability ${id} konnte nicht gesetzt werden:`, err);
    }
  }

  async _fireTomorrowAvailable(tomorrow) {
    const from = startOfLocalDay(tomorrow, this.tz);
    const to = addLocalDays(from, 1, this.tz);
    const stats = this.priceStore.stats(from, to);
    if (!stats) return;
    const cheapest = this.priceStore.cheapestSlots(from, to, 1)[0];
    await this._triggerTomorrowAvailable.trigger(this, {
      min: this._toDisplay(stats.min),
      max: this._toDisplay(stats.max),
      avg: this._toDisplay(stats.avg),
      cheapest_start: cheapest ? formatHHMM(cheapest.start, this.tz) : '',
    }, {}).catch((err) => this.error('Trigger tomorrow_available fehlgeschlagen:', err));
  }

  async _checkCheapestBlockStarts(now) {
    let argSets;
    try {
      argSets = await this._triggerCheapestBlockStarts.getArgumentValues(this);
    } catch (err) {
      return; // no Flows use this card for this device yet
    }
    const seen = new Set();
    const slotStart = floorToSlot(now).getTime();
    for (const args of argSets) {
      const key = `${args.hours}|${args.from}|${args.to}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const durationSlots = Math.round(Number(args.hours) * 4);
      if (!(durationSlots > 0)) continue;
      let window;
      try {
        window = windowAround(now, args.from, args.to, this.tz);
      } catch (err) {
        continue;
      }
      if (!this._windowPriced(window)) continue; // wie die Bedingung: erst wenn alle Preise des Fensters bekannt sind
      const block = this.priceStore.cheapestBlock(window.from, window.to, durationSlots);
      if (!block || block.start.getTime() !== slotStart) continue;

      await this._triggerCheapestBlockStarts.trigger(this, {
        avg: this._toDisplay(block.avg),
        end: formatHHMM(block.end, this.tz),
      }, { hours: Number(args.hours), from: args.from, to: args.to })
        .catch((err) => this.error('Trigger cheapest_block_starts fehlgeschlagen:', err));
    }
  }

  // ---------------------------------------------------------------------
  // Conditions / actions (called from app.js run listeners)
  // ---------------------------------------------------------------------

  conditionIsAmongCheapest(args) {
    return this._amongCondition(args, this.homey.__('device.logAmongCheapestIncomplete'), (store, from, to, count) => store.isAmongCheapest(new Date(), from, to, count));
  }

  conditionIsAmongMostExpensive(args) {
    return this._amongCondition(args, this.homey.__('device.logAmongMostExpensiveIncomplete'), (store, from, to, count) => store.isAmongMostExpensive(new Date(), from, to, count));
  }

  _amongCondition(args, incompleteLogMessage, fn) {
    const count = Math.round(Number(args.hours) * 4);
    const result = fn(this.priceStore, args.from, args.to, count);
    if (result === null) {
      this.log(incompleteLogMessage);
      return false;
    }
    return result;
  }

  /** Sind für jede Viertelstunde des Zeitfensters Preise bekannt? */
  _windowPriced({ from, to }) {
    return this.priceStore.range(from, to).filter((s) => this.priceStore.value(s) !== null).length >= Math.round((to - from) / SLOT_MS);
  }

  conditionIsInCheapestBlock(args) {
    const now = new Date();
    const durationSlots = Math.round(Number(args.hours) * 4);
    const window = windowAround(now, args.from, args.to, this.tz);
    if (!this._windowPriced(window)) {
      this.log(this.homey.__('device.logInCheapestBlockIncomplete'));
      return false;
    }
    const block = this.priceStore.cheapestBlock(window.from, window.to, durationSlots);
    if (!block) return false;
    return floorToSlot(now).getTime() >= block.start.getTime() && floorToSlot(now).getTime() < block.end.getTime();
  }

  conditionPriceBelow(args) {
    const cur = this.priceStore.at(new Date());
    const price = this._toDisplay(this.priceStore.value(cur));
    return price !== null && price < Number(args.price);
  }

  conditionLevelIs(args) {
    const level = this.priceStore.level(new Date(), this._levelThresholds);
    return level === args.level;
  }

  async actionFindCheapestBlock(args) {
    const now = new Date();
    const durationSlots = Math.round(Number(args.hours) * 4);
    const window = windowAround(now, args.from, args.to, this.tz);
    const block = this.priceStore.cheapestBlock(window.from, window.to, durationSlots);
    if (!block) throw new Error(this.homey.__('device.errorNoCheapestBlock'));
    return {
      start: formatHHMM(block.start, this.tz),
      end: formatHHMM(block.end, this.tz),
      avg: this._toDisplay(block.avg),
    };
  }

  // Same idea as actionFindCheapestBlock, but for Flows that run at an arbitrary moment
  // (e.g. "EV plugged in") rather than a fixed daily window: the "from" side is always
  // now, only "to" is given, so a 6h block search at 22:00 doesn't wrap into a "window"
  // that's mostly already in the past.
  async actionFindCheapestBlockFromNow(args) {
    const now = new Date();
    const durationSlots = Math.round(Number(args.hours) * 4);
    const until = resolveUntil(now, args.to, this.tz);
    const block = this.priceStore.cheapestBlock(floorToSlot(now), until, durationSlots);
    if (!block) throw new Error(this.homey.__('device.errorNoCheapestBlock'));
    return {
      start: formatHHMM(block.start, this.tz),
      end: formatHHMM(block.end, this.tz),
      avg: this._toDisplay(block.avg),
      minutesUntilStart: Math.round((block.start.getTime() - now.getTime()) / 60000),
    };
  }

  // Same idea again, but for Flows where a clock time doesn't make sense - "sometime in
  // the next N hours" (e.g. EV plugged in, charge for 2h within the next 6h) rather than
  // "until 06:00".
  async actionFindCheapestBlockWithin(args) {
    const now = new Date();
    const durationSlots = Math.round(Number(args.hours) * 4);
    const until = new Date(now.getTime() + Number(args.horizon) * 60 * 60 * 1000);
    const block = this.priceStore.cheapestBlock(floorToSlot(now), until, durationSlots);
    if (!block) throw new Error(this.homey.__('device.errorNoCheapestBlock'));
    return {
      start: formatHHMM(block.start, this.tz),
      end: formatHHMM(block.end, this.tz),
      avg: this._toDisplay(block.avg),
      minutesUntilStart: Math.round((block.start.getTime() - now.getTime()) / 60000),
    };
  }

  // 24 hourly values (index 0 = 00:00-01:00 local ... 23 = 23:00-24:00), averaged from
  // our 15-min slots, in the unit / VAT mode / precision chosen in the app settings (default:
  // Rp./kWh incl. VAT like measure_price_total). For feeding
  // other apps that expect one value per hour rather than per quarter-hour -
  // JSON-encoded since Homey Flow tokens have no array type.
  _hourlyPricesArray(day) {
    const dayStart = startOfLocalDay(day, this.tz);
    const dayEnd = addLocalDays(dayStart, 1, this.tz);
    const buckets = Array.from({ length: 24 }, () => []);
    for (const slot of this.priceStore.range(dayStart, dayEnd)) {
      if (typeof slot.integrated !== 'number' || !Number.isFinite(slot.integrated)) continue;
      buckets[localParts(slot.start, this.tz).hour].push(slot.integrated);
    }
    const out = normalizeHourlyOutput(this.homey.settings.get('hourly_output'));
    return buckets.map((values) => {
      let chf = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
      if (chf === null && Number.isFinite(this._fallbackPrice)) chf = this._fallbackPrice;
      return formatHourlyPrice(chf, this._vatPercent, out);
    });
  }

  async actionGetPricesToday() {
    const prices = this._hourlyPricesArray(new Date());
    if (prices.some((v) => v === null)) throw new Error(this.homey.__('device.errorPricesIncomplete'));
    return { prices: JSON.stringify(prices) };
  }

  async actionGetPricesTomorrow() {
    const prices = this._hourlyPricesArray(addLocalDays(new Date(), 1, this.tz));
    if (prices.some((v) => v === null)) throw new Error(this.homey.__('device.errorPricesIncomplete'));
    return { prices: JSON.stringify(prices) };
  }

  // ---------------------------------------------------------------------
  // Cost tracking (counter readings pushed in by the user's Flows)
  // ---------------------------------------------------------------------

  /** Dynamic import price + feed-in price (Rp./kWh) of one slot, for cost attribution. */
  _costPricesAt(start) {
    const slot = this.priceStore.slots.get(start.getTime());
    const hasTotal = slot && typeof slot.integrated === 'number' && Number.isFinite(slot.integrated);
    const dyn = hasTotal ? this._toDisplay(slot.integrated) : this._toDisplay(null);
    const feedIn = slot ? this._feedInRp(start, slot) : null;
    const stats = slot ? this.priceStore.dayStats(start, 'integrated') : null;
    const dayAvg = stats ? this._toDisplay(stats.avg) : null;
    return { dyn, feedIn, dayAvg };
  }

  /**
   * Feed-in price (Rp./kWh) used for export on the dynamic side of the comparison. AEW describes
   * the dynamic tariff for consumption only, so by default export is valued like the reference
   * tariff (no difference); "api" uses the feed_in component the API delivers.
   */
  _feedInRp(start, slot) {
    if (this.homey.settings.get('feed_in_mode') === 'api') {
      const has = typeof slot.feedIn === 'number' && Number.isFinite(slot.feedIn);
      return has ? Math.round(slot.feedIn * 10000) / 100 : 0;
    }
    const ref = refForDay(this._refPeriods(), localDateKey(start, this.tz));
    return ref && ref.price > 0 ? ref.feedIn : 0;
  }

  /** Merkt sich, über welchen Weg ein Zähler zuletzt gemeldet wurde: 'flow' (Flow-Karte) oder 'auto' (Auswahl in den Einstellungen). */
  _noteReport(key, via) {
    const e = this._reportSeen[key] || (this._reportSeen[key] = {});
    e[via === 'auto' ? 'auto' : 'flow'] = Date.now();
  }

  getReportSeen() {
    return JSON.parse(JSON.stringify(this._reportSeen));
  }

  actionReportCounter(kind, kwh, via = 'flow') {
    const result = this.costTracker.report(kind, kwh, new Date(), (s) => this._costPricesAt(s), this._refPeriods());
    if (result.status === 'invalid') throw new Error(this.homey.__('device.errorInvalidCounter'));
    this._noteReport(kind, via);
    this._markCostDirty();
    return true;
  }

  actionReportConsumer(name, kwh, via = 'flow') {
    const result = this.costTracker.reportConsumer(name, kwh, new Date(), (s) => this._costPricesAt(s), this._refPeriods());
    if (result.status === 'invalid') throw new Error(this.homey.__('device.errorInvalidCounter'));
    if (result.status === 'limit') throw new Error(this.homey.__('device.errorConsumerLimit'));
    this._noteReport(`consumer:${name}`, via);
    this._markCostDirty();
    return true;
  }

  _markCostDirty() {
    this._updateCostCapabilities(new Date()).catch((err) => this.error('Kosten-Werte fehlgeschlagen:', err));
    if (this._costTimer) return;
    // Kurz bündeln (ein Lesedurchgang meldet mehrere Werte). Länger warten hiesse: ein Neustart oder
    // App-Update verwirft die letzten Werte, weil er nicht sicher auf onUninit wartet.
    this._costTimer = this.homey.setTimeout(() => {
      this._costTimer = null;
      this._flushCost().catch((err) => this.error('Kosten speichern fehlgeschlagen:', err));
    }, 30 * 1000);
  }

  async _flushCost() {
    if (this._costTimer) {
      this.homey.clearTimeout(this._costTimer);
      this._costTimer = null;
    }
    await this.setStoreValue('cost', this.costTracker.toJSON());
    await this.setStoreValue('reportSeen', this._reportSeen);
  }

  /** Selective clean-up from the settings page. */
  async deleteCostData({
    from, to, consumer, baselines,
  } = {}) {
    const dayKey = /^\d{4}-\d{2}-\d{2}$/;
    const result = {};
    if (from || to) {
      const lo = from || '0000-01-01';
      const hi = to || '9999-12-31';
      if (!dayKey.test(lo) || !dayKey.test(hi) || lo > hi) throw new Error('Invalid range');
      result.days = this.costTracker.deleteDays(lo, hi);
    }
    if (consumer) result.consumer = this.costTracker.deleteConsumer(String(consumer));
    if (baselines) {
      this.costTracker.resetBaselines();
      result.baselines = true;
    }
    await this._updateCostCapabilities(new Date()); // Kachel sofort nachführen, nicht erst zur nächsten Viertelstunde
    await this._flushCost();
    return result;
  }

  /** Hourly price table for today and tomorrow (price list widget and overview table). */
  /** Tagesliste der Preise (siehe lib/PriceHistory.js). */
  getPriceHistory() {
    return this.priceHistory.toJSON();
  }

  getPriceTable() {
    const now = new Date();
    const todayStart = startOfLocalDay(now, this.tz);
    const days = [0, 1].map((offset) => {
      const from = addLocalDays(todayStart, offset, this.tz);
      const to = addLocalDays(from, 1, this.tz);
      const table = buildDayTable({
        slots: this.priceStore.range(from, to),
        nowMs: now.getTime(),
        tz: this.tz,
        thresholds: this._levelThresholds,
        toDisplay: (raw) => this._toDisplay(raw),
      });
      const p = localParts(from, this.tz);
      return {
        key: offset === 0 ? 'today' : 'tomorrow',
        date: `${String(p.day).padStart(2, '0')}.${String(p.month).padStart(2, '0')}.`,
        ...table,
      };
    });
    return { days, lastUpdate: this.getCapabilityValue('last_update') };
  }

  /** Cheapest contiguous block of `hours` ahead in the known data, for the price widget. */
  getCheapBlockInfo(hours = 2) {
    const now = new Date();
    const end = this.priceStore.coveredUntil(now);
    if (!end) return null;
    const block = this.priceStore.cheapestBlock(floorToSlot(now), end, Math.round(hours * 4));
    if (!block) return null;
    return {
      hours,
      start: formatHHMM(block.start, this.tz),
      end: formatHHMM(block.end, this.tz),
      avg: this._toDisplay(block.avg),
      tomorrow: localDateKey(block.start, this.tz) !== localDateKey(now, this.tz),
      minutesUntilStart: Math.max(0, Math.round((block.start.getTime() - now.getTime()) / 60000)),
    };
  }

  /** Battery parameters for the shadow analysis (app settings, with defaults for a typical home battery). */
  /** Gibt es eine Hausbatterie? (Zählerwerte oder im Energiemanagement gewählt) */
  hasBattery() {
    const c = this.costTracker.counters;
    const ems = (this.homey.settings.get('ems.config') || {}).battery || {};
    return Boolean(c.battery_charge || c.battery_discharge || ems.deviceId);
  }

  _batteryParams() {
    const p = this.homey.settings.get('battery_params') || {};
    const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
    const pct = (v, d, lo, hi) => {
      const n = v === null || v === undefined || v === '' ? NaN : Number(v);
      return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
    };
    const minSocPct = pct(p.minSocPct, 5, 0, 50);
    const maxSocPct = pct(p.maxSocPct, 90, 50, 100);
    return {
      capacityKwh: num(p.capacityKwh, num(((this.homey.settings.get('ems.config') || {}).battery || {}).capacityKwh, 10)),
      powerKw: num(p.powerKw, 5),
      roundTrip: Math.min(1, num(p.roundTrip, 0.9)),
      minSocPct,
      maxSocPct,
      minFrac: minSocPct / 100,
      maxFrac: maxSocPct / 100,
    };
  }

  /**
   * Shadow battery analysis: for every full day since tracking started, what the battery
   * actually did against what an optimal plan would have done (PV surplus only, and with
   * grid charging). Costs in Rp. Nothing is controlled.
   */
  getShadow() {
    const params = this._batteryParams();
    const todayKey = localDateKey(new Date(), this.tz);
    const keys = this.costTracker.shadowDayKeys(todayKey).slice(-14);
    // The analysis is a dynamic program per day: only redo it when a day or a parameter changed.
    // Preissumme: nach einer Änderung an MWST oder Einspeisung gelten andere Preise für dieselben Tage
    const priceSum = keys.reduce((a, k) => a + this.costTracker.dayPrices[k].vals.reduce((x, v) => x + (v || 0), 0), 0);
    const cacheKey = `${keys.join(',')}|${JSON.stringify(params)}|${keys.length ? Object.keys(this.costTracker.slots[keys[keys.length - 1]] || {}).length : 0}|${priceSum.toFixed(2)}`;
    if (this._shadowCache && this._shadowCache.key === cacheKey) return this._shadowCache.value;
    // Fertige Tage ändern sich nicht mehr: nur neue Tage rechnen, nicht jede Nacht alle 14
    const old = this._shadowDays || new Map();
    this._shadowDays = new Map();
    const days = keys.map((k) => {
      const input = this.costTracker.shadowInputs(k);
      const dayKey = JSON.stringify([params, input]);
      const hit = old.get(k);
      const value = hit && hit.dayKey === dayKey ? hit.value : analyzeDay(input, params);
      this._shadowDays.set(k, { dayKey, value });
      return value;
    });
    const total = days.reduce((a, d) => ({
      noBattery: a.noBattery + d.noBattery,
      actual: a.actual + d.actual,
      pvOnly: a.pvOnly + d.pvOnly,
      withGrid: a.withGrid + d.withGrid,
      gridChargeValue: a.gridChargeValue + d.gridChargeValue,
      unused: a.unused + d.unused,
      batteryGain: a.batteryGain + d.batteryGain,
    }), {
      noBattery: 0, actual: 0, pvOnly: 0, withGrid: 0, gridChargeValue: 0, unused: 0, batteryGain: 0,
    });
    const eff = efficiency(total.noBattery, total.actual, total.withGrid);
    total.potential = eff.potential;
    total.realized = eff.realized;
    total.efficiency = eff.percent;
    const value = { params, days, total };
    this._shadowCache = { key: cacheKey, value };
    return value;
  }

  // ---------------------------------------------------------------------
  // Backup of the cost data (app-level copy + manual text export/import)
  // ---------------------------------------------------------------------

  _backupKey() {
    return `cost_backup_${this.getData().id}`;
  }

  _readBackups() {
    const v = this.homey.settings.get(this._backupKey());
    return v && Array.isArray(v.items) ? v.items : [];
  }

  _hasCostData() {
    return Object.keys(this.costTracker.days).length > 0 || Object.keys(this.costTracker.consumers).length > 0;
  }

  _meteringHint() {
    const id = String((this.isOAuth ? this.getSetting('metering_code') : this.getData().id) || '');
    return id ? `…${id.slice(-4)}` : null;
  }

  _settingsSnapshot() {
    const out = {};
    for (const k of ['ref_periods', 'vat_percent', 'battery_params', 'feed_in_mode', 'hourly_output', 'ems.config', 'meters.config']) {
      const v = this.homey.settings.get(k);
      if (v !== null && v !== undefined) out[k] = v;
    }
    return out;
  }

  _costText({ withSettings = true } = {}) {
    return CostBackup.pack({
      cost: this.costTracker.toJSON(),
      settings: withSettings ? this._settingsSnapshot() : {},
      appVersion: this.homey.manifest.version,
      metering: this._meteringHint(),
    });
  }

  /** Keeps the two most recent daily backups in the app settings (survive removing the device). */
  async writeBackup() {
    if (!this._hasCostData()) return null;
    const dayKey = localDateKey(new Date(), this.tz);
    const meta = {
      createdAt: Date.now(),
      day: dayKey,
      days: Object.keys(this.costTracker.days).length,
      consumers: Object.keys(this.costTracker.consumers).length,
      text: this._costText(),
    };
    let items = this._readBackups();
    if (items[0] && items[0].day === dayKey) items[0] = meta;
    else items.unshift(meta);
    items = items.slice(0, 2);
    this.homey.settings.set(this._backupKey(), { items });
    return { createdAt: meta.createdAt, days: meta.days, consumers: meta.consumers };
  }

  /** First backup shortly after start when none is fresh, then every night at 03:30 local. */
  _scheduleBackup(initial = true) {
    if (this._backupTimer) this.homey.clearTimeout(this._backupTimer);
    const items = this._readBackups();
    const stale = !items.length || Date.now() - items[0].createdAt > 20 * 3600 * 1000;
    let delay;
    if (initial && stale) {
      delay = 90 * 1000;
    } else {
      const now = new Date();
      delay = nextLocalTime(now, 3, 30, this.tz).getTime() - now.getTime();
    }
    this._backupTimer = this.homey.setTimeout(() => {
      this.writeBackup()
        .catch((err) => this.error('Sicherung fehlgeschlagen:', err))
        .then(() => this._scheduleBackup(false))
        .catch((err) => this.error('Sicherung neu planen fehlgeschlagen:', err));
    }, delay);
  }

  getBackupStatus() {
    const items = this._readBackups().map((i) => ({
      createdAt: i.createdAt, day: i.day, days: i.days, consumers: i.consumers,
    }));
    const deviceHasData = this._hasCostData();
    return {
      items,
      deviceHasData,
      restorable: items.length > 0 && !deviceHasData,
      metering: this._meteringHint(),
      appVersion: this.homey.manifest.version,
    };
  }

  /** Backup text for the manual export (cost data and app settings, never the token). */
  exportBackup() {
    const text = this._costText();
    return { text, summary: CostBackup.summarize(CostBackup.unpack(text)) };
  }

  inspectBackup(text) {
    try {
      const backup = CostBackup.unpack(text);
      const mine = new Set(Object.keys(this.costTracker.days));
      const theirs = new Set(Object.keys(backup.cost.days));
      const compare = {
        newDays: [...theirs].filter((k) => !mine.has(k)).length,
        sharedDays: [...theirs].filter((k) => mine.has(k)).length,
        onlyOnDevice: [...mine].filter((k) => !theirs.has(k)).length,
      };
      return { ...CostBackup.summarize(backup), compare };
    } catch (err) {
      if (err instanceof CostBackup.BackupError) throw new Error('Invalid backup');
      throw err;
    }
  }

  async restoreBackup({
    source, index, text, mode, includeSettings,
  } = {}) {
    if (mode !== 'replace' && mode !== 'merge') throw new Error('Invalid mode');
    let raw = text;
    if (source === 'app') {
      const item = this._readBackups()[Number(index) || 0];
      if (!item) throw new Error('No backup');
      raw = item.text;
    }
    let backup;
    try {
      backup = CostBackup.unpack(raw);
    } catch (err) {
      if (err instanceof CostBackup.BackupError) throw new Error('Invalid backup');
      throw err;
    }
    const incoming = CostBackup.withoutBaselines(backup.cost);
    const next = mode === 'merge' ? CostBackup.mergeCost(this.costTracker.toJSON(), incoming) : incoming;
    // Keep a copy of what is about to be replaced.
    if (this._hasCostData()) await this.writeBackup();

    this.costTracker = CostTracker.fromJSON(next, { tz: this.tz });
    this._applyCostSettings();
    await this._flushCost();

    const applied = [];
    if (includeSettings) {
      const ems = this.homey.app && this.homey.app.ems;
      let emsBefore = null;
      try { emsBefore = ems ? ems.getConfig() : null; } catch (err) { /* EMS noch nicht bereit */ }
      this._restoring = true;
      try {
        for (const [k, v] of Object.entries(backup.settings)) {
          this.homey.settings.set(k, v);
          applied.push(k);
        }
      } finally {
        this._restoring = false;
      }
      // Die EMS-Konfiguration wurde ersetzt, nicht über putConfig geändert: Freigabe der bisherigen Eingriffe, Planung und Gerät nachführen
      if (ems && applied.includes('ems.config') && typeof ems.configReplaced === 'function') {
        try { ems.configReplaced(emsBefore); } catch (err) { this.error('EMS nach Wiederherstellung:', err && err.message); }
      }
      this._vatPercent = this._readVat(this.getSettings());
      this._applyCostSettings(); // Vergütungsart kann mit dem Backup gewechselt haben
      await this._updateCapabilities(new Date());
    }
    return { summary: CostBackup.summarize({ ...backup, cost: next }), settings: applied };
  }

  async resetCost() {
    this.costTracker.reset();
    await this._updateCostCapabilities(new Date());
    await this._flushCost();
    return true;
  }

  /** Summaries for the cost widget / settings tab. Money values in Rp. */
  getCostOverview() {
    const now = new Date();
    const ref = this._refPeriods();
    const today = localDateKey(now, this.tz);
    const monthStart = `${today.slice(0, 7)}-01`;
    const weekStart = localDateKey(addLocalDays(now, -6, this.tz), this.tz);
    const dayFrom = localDateKey(addLocalDays(now, -29, this.tz), this.tz);
    const t = this.costTracker;
    return {
      refPeriods: this.homey.settings.get('ref_periods') || [],
      firstDay: t.firstDay(),
      today: t.summary(today, today, ref),
      week: t.summary(weekStart, today, ref),
      month: t.summary(monthStart, today, ref),
      total: t.summary('0000-01-01', '9999-12-31', ref),
      consumers: t.consumerSummary(monthStart, today, ref),
      consumersTotal: t.consumerSummary('0000-01-01', '9999-12-31', ref),
      days: t.daily(dayFrom, today, ref),
      reports: t.lastReports(),
      // ref: eingetragen heisst nicht verglichen; verglichen wird erst ab der zweiten Ablesung
      setup: { ...this._setupState(now), ref: ref.some((p) => p.price > 0) },
      chart: this.getCostChart(0),
      chartYesterday: this.getCostChart(1),
    };
  }

  // Für die Einrichtung: sind Netzzähler gewählt (und das Lesen ein), und wann wird wieder gelesen?
  _setupState(now) {
    const meters = this.homey.app && this.homey.app.meters;
    const cfg = meters ? meters.getConfig() : null;
    const chosen = Boolean(cfg && cfg.enabled && (cfg.sources.import.deviceId || cfg.sources.export.deviceId));
    if (!chosen) return { meters: false, nextReadAt: null };
    const step = cfg.intervalMin * 60 * 1000;
    return { meters: true, nextReadAt: Math.floor(now.getTime() / step) * step + step };
  }

  // Einmalig nach dem ersten Koppeln sagen, wo es weitergeht. Nicht bei einem zweiten Gerät
  // und nicht, wenn Zähler oder Referenztarif schon eingerichtet sind.
  async _notifySetupOnce() {
    if (this.homey.settings.get('setup_notified')) return;
    this.homey.settings.set('setup_notified', true);
    if (this.driver.getDevices().length > 1) return;
    if (this._refPeriods().length || this._setupState(new Date()).meters) return;
    await this.homey.notifications.createNotification({ excerpt: this.homey.__('device.setupNotification') });
  }

  /**
   * Quarter-hours of one day (0 = today, 1 = yesterday): dynamic and reference prices and the
   * kWh imported / exported, for the cost curves.
   */
  getCostChart(dayOffset = 0) {
    const now = new Date();
    const from = startOfLocalDay(addLocalDays(now, -dayOffset, this.tz), this.tz);
    const to = addLocalDays(from, 1, this.tz);
    const dayKey = localDateKey(from, this.tz);
    const refs = this._refPeriods();
    const ref = refForDay(refs, dayKey);
    const kwh = new Map(this.costTracker.slotsOf(dayKey).map((x) => [x[0], { imp: x[1], exp: x[2] }]));
    const nowSlot = floorToSlot(now).getTime();
    let rows = this.priceStore.range(from, to).map((s) => ({
      start: s.start, price: this._toDisplay(s.integrated), feedIn: this._feedInRp(s.start, s),
    }));
    // The price store only keeps yesterday and later; older days come from the stored day prices.
    if (rows.length < 4) rows = this.costTracker.dayPriceRows(dayKey);
    return rows.map((s) => {
      const k = kwh.get(s.start.getTime()) || { imp: 0, exp: 0 };
      return {
        time: formatHHMM(s.start, this.tz),
        price: s.price,
        feedIn: s.feedIn,
        ref: this._refPriceAt(s.start, refs),
        refFeedIn: ref && ref.price > 0 ? ref.feedIn : null,
        kwh: k.imp,
        exp: k.exp,
        isNow: s.start.getTime() === nowSlot,
        isPast: s.start.getTime() < nowSlot,
      };
    });
  }

  // ---------------------------------------------------------------------
  // Widget
  // ---------------------------------------------------------------------

  /** Today's + tomorrow's (if known) slots as display prices, for the price-curve widget. */
  getChartSlots() {
    const now = new Date();
    const from = startOfLocalDay(now, this.tz);
    const to = addLocalDays(from, 2, this.tz);
    const nowSlotStart = floorToSlot(now).getTime();

    const refs = this._refPeriods();
    const kwh = new Map(this.costTracker.slotsOf(localDateKey(now, this.tz)).map((x) => [x[0], x[1]]));
    return this.priceStore.range(from, to).map((s) => ({
      time: formatHHMM(s.start, this.tz),
      value: this._toDisplay(s.integrated),
      kwh: kwh.get(s.start.getTime()) || 0,
      ref: this._refPriceAt(s.start, refs),
      isNow: s.start.getTime() === nowSlotStart,
      isPast: s.start.getTime() < nowSlotStart,
    }));
  }

}

module.exports = InnostromDevice;
