'use strict';

/**
 * Zugangsdaten der App für die Anmeldung beim Netzbetreiber (OAuth2). Client-ID und Secret stehen
 * NIE im Code und nicht im Repo, sondern in `env.json` im App-Ordner (gitignoriert). Die Homey-CLI packt
 * die Datei nicht ins Paket, sondern schickt sie beim Installieren und Veröffentlichen separat mit; die
 * App liest sie zur Laufzeit als `Homey.env`. Schlüssel GROSS, Werte Text. Fehlt die Datei oder sind
 * Werte leer, ist der neue Weg einfach nicht verfügbar, und der Weg mit Messpunktnummer und Token bleibt.
 *
 * env.json: { "CLIENT_ID": "...", "CLIENT_SECRET": "...", "ENVIRONMENT": "production" }
 * `ENVIRONMENT` ist optional (`production` oder `preview`, Testumgebung nur für die Entwicklung).
 */

/** Rücksprung des Logins: das Relay von Homey (vorgegeben, siehe homey.cloud.createOAuth2Callback). */
const LOGIN_REDIRECT_URI = 'https://callback.athom.com/oauth2/callback/';

/** Rücksprung der Verbindungsseite: eigene statische Seite (Zweig gh-pages dieses Repositories). */
const LINK_REDIRECT_URI = 'https://rickd-ch.github.io/com.rickd.dynamictariffch/verbunden.html';

/** Liste der Netzbetreiber, die ohne App-Update ergänzt werden kann (Zweig gh-pages dieses Repositories). */
const UTILITIES_URL = 'https://rickd-ch.github.io/com.rickd.dynamictariffch/netzbetreiber.json';

/**
 * @param {object} [env]  `Homey.env` (oder in Tests ein Objekt)
 * @returns {{clientId:string, clientSecret:string, environment:'production'|'preview', redirectUri:string, linkRedirectUri:string}|null}
 */
function loadOAuthConfig(env) {
  const text = (v) => (typeof v === 'string' ? v.trim() : '');
  const clientId = text(env && env.CLIENT_ID);
  const clientSecret = text(env && env.CLIENT_SECRET);
  if (!clientId || !clientSecret) return null;
  const environment = text(env.ENVIRONMENT) === 'preview' ? 'preview' : 'production';
  return {
    clientId, clientSecret, environment, redirectUri: LOGIN_REDIRECT_URI, linkRedirectUri: LINK_REDIRECT_URI,
  };
}

module.exports = {
  loadOAuthConfig, LOGIN_REDIRECT_URI, LINK_REDIRECT_URI, UTILITIES_URL,
};
