# Anmeldung über den Netzbetreiber (OAuth2 + emsLink)

Stand: 2026-12-08, umgesetzt in 0.4.0 (lokal auf dem Homey des Entwicklers getestet, noch nicht
veröffentlicht). Alles hier ist **gemessen** (Probe-App gegen STAGE und PROD, API v3, danach die echte App),
nicht aus Dokumenten abgeschrieben. Die Zugangsdaten (Client-ID und Secret) stehen **nicht** im Repo; sie
kommen von Swisspower und liegen nur lokal (gitignorierte `env.json`).

## Warum

Swisspower (Innostrom) stellt EMS-Anbieter auf OAuth2/OIDC mit PKCE um. Der Kunde meldet sich bei seinem
Netzbetreiber an und verbindet die App mit seinem Messpunkt. Token und Messpunktnummer müssen dann nicht mehr
von Hand kopiert werden. Der bisherige Weg (Messpunktnummer + Token) bleibt als zweiter Knopf, bis er
abgeschaltet wird.

## Ablauf (Protokoll)

0. Kunde wählt seinen Netzbetreiber (Dropdown auf der ersten Pair-Seite, Liste in `lib/Utilities.js`). Die
   Kennung bestimmt den Login-Server (`lib/Utilities.js`) und wird mit der Verbindung
   gespeichert; bei der Reparatur gilt der gespeicherte Netzbetreiber des Geräts. Die letzte Wahl wird
   vorgewählt (App-Einstellung `oauth_utility`).
1. App baut die Autorisierungs-URL (PKCE S256) und lässt sie über das Homey-Relay
   (`homey.cloud.createOAuth2Callback`, liefert ein **Promise**: `await`) öffnen. Das Relay ersetzt `state`,
   die App kann `state` also nicht selbst prüfen; PKCE schützt den Code.
2. Login beim Netzbetreiber: Eingabe der Messpunktnummer (die der Netzbetreiber dem Kunden mitgeteilt hat,
   steht z. B. auf der Abrechnung), beim ersten Mal ein Einwilligungsbildschirm.
3. Relay liefert den `code` (bei einem Fehler des Logins ein `Error`-Objekt); die App tauscht ihn gegen Tokens
   (Basic-Auth, `client_secret_basic`).
4. App erzeugt eine zufällige `ems_instance_id` (UUID) und ruft `GET /api/v3/emsLink` auf.
   `link_required` liefert `linking_process_redirect_uri`; die App öffnet sie im Popup. Der Kunde wählt den
   Messpunkt und klickt «Verbinden». Danach landet er auf unserer Seite `verbunden.html` (GitHub Pages,
   Zweig `gh-pages`) und schliesst das Fenster mit dem ×.
5. App fragt `emsLink` alle paar Sekunden ab, bis `link_established`.
6. Preise: `GET /api/v3/customerTariffs?ems_instance_id=…&tariff_type=…&start_timestamp=…&end_timestamp=…`
   mit `Authorization: Bearer <access_token>`. Statt `metering_code` gilt `ems_instance_id`.
7. Entfernen: `DELETE /api/v3/emsLink?ems_instance_id=…` (`link_removed`), danach Token widerrufen.

## Fakten

| Thema | Messung |
|---|---|
| Access-Token | JWT, 24 h; Claims u. a. `iss`, `aud`, `exp`, `iat`, `subject_key` (`<kennung>-<Messpunkt>`), `company` |
| Refresh-Token | 90 Tage; **rotiert** bei jedem Refresh, der alte gibt `invalid_grant` (400). Neuen sofort speichern, nie zwei Erneuerungen gleichzeitig |
| Scopes | `openid profile offline_access` |
| Vor dem Verbinden | `customerTariffs` → 403 `{"error":"EMS instance is not linked to a metering point."}` |
| Fehlerformat v3 | `{"error": "..."}` (v2: `{"status","message"}`) |
| Preise nach Verbinden | 200, 96 Slots pro Tag, alle Tarif-Typen (`integrated_complete`, `integrated`, `electricity`, ohne Typ) |
| Refresh | Verbindung bleibt `link_established` |
| Entfernen | `DELETE emsLink` → `link_removed`, `revoke` → 200 |
| Hosts, Slugs, API-Basis | je Umgebung (`production`, `preview`) in `lib/Utilities.js`; derselbe Client wird auf allen Login-Servern der Umgebung akzeptiert |
| Mehrere Verbindungen | Pro Messpunkt sind mehrere `ems_instance_id` gleichzeitig möglich (Test-Verbindungen bleiben stehen, solange sie niemand löscht) |

Alle Anfragen einer Verbindung (auch Refresh) müssen an den Host gehen, mit dem sich der Kunde angemeldet hat.
Der Host gehört deshalb zur gespeicherten Verbindung.

Auf PROD identifizieren sich die Netzbetreiber mit der Messpunktnummer; auf STAGE fragen zwei von ihnen nach Rechnungs- +
Kundennummer. Die Netzbetreiber-Namen stehen nur in `lib/Utilities.js` (die übrigen App-Texte bleiben neutral).

Der Test-Messpunkt aus der Testliste taugt nur für den direkten Tarifabruf mit Token, nicht für den Login. Für den
ganzen Ablauf braucht es einen freigeschalteten Messpunkt; die Freischaltung gilt pro Messpunkt und ist unabhängig
vom Vertragsbeginn des dynamischen Tarifs.

## Umsetzung in der App

| Datei | Aufgabe |
|---|---|
| `lib/OAuthSession.js` | PKCE, Code-Tausch, Refresh (single-flight, speichert über `onTokens` **bevor** er zurückkehrt), Widerruf. `invalid_grant`/400/401 → `AUTH` mit `reauth`; Netz/Zeit/Server sind wiederholbar |
| `lib/OAuthPairing.js` | Zwischenstand beim Koppeln (`pending`): `begin`, `complete`, `prepareLink`, `checkLink`, `info`, `resume`, `peek`, `confirm`, `discard`. Frist 5 Minuten, dann trennen + widerrufen |
| `lib/OAuthConfig.js` | liest Client-ID/Secret aus `Homey.env`; ohne Werte ist der Weg nicht verfügbar |
| `lib/Utilities.js` | Umgebungen (`production`, `preview`): Slug, API-Basis; eingebaute Liste der Netzbetreiber (Kennung → Login-Server); Prüfen und Laden der nachladbaren Liste |
| `lib/InnostromClient.js` | zweiter Modus `{emsInstanceId, session}`: `getLink`, `unlink`, Refresh bei 401, 403 «nicht verbunden» → `NOT_LINKED` |
| `lib/PriceDevice.js` | gemeinsamer Helfer «welches Preis-Gerät gilt» (siehe unten) |
| `drivers/innostrom/driver.js` | Handler für Auswahl, Login, Verbindung, Geräteliste, Reparatur; `onUninit` räumt auf |
| `drivers/innostrom/pair/choose.html`, `link.html` | Auswahlseite (mit Hinweis «Fortsetzen / Neu beginnen») und Verbindungsseite |
| `drivers/innostrom/repair/start.html`, `link.html` | Reparatur: Weg wählen, neu anmelden, neu verbinden (`link.html` ist eine Kopie, ein Test prüft das) |

### Gerät

- `data.id` ist die Verbindungs-ID (`ems_instance_id`), **nicht** die Messpunktnummer. So kann dieselbe
  Messpunktnummer parallel zu einem Gerät mit API-Token betrieben werden. Die Messpunktnummer steht in der
  Einstellung `metering_code`.
- Die Tokens liegen im Store des Geräts (`oauth`: `tokens`, `utility`, `environment`, `emsInstanceId`), nicht in
  den Einstellungen und nicht im Log. Jede Erneuerung wird sofort gespeichert.
- Pro Gerät genau eine `OAuthSession`.
- Abgelaufene Anmeldung (`AUTH`) oder gelöschte Verbindung (`NOT_LINKED`): Gerät «nicht verfügbar» mit Hinweis,
  keine Wiederholung, einmal eine Benachrichtigung; «Reparieren» meldet neu an. Die Messpunktnummer muss
  dieselbe bleiben.
- Gerät löschen: Verbindung trennen (`DELETE emsLink`) und Token widerrufen, Fehler nur ins Log.
- Die Felder «API-Token» und «Umgebung» in den Geräte-Einstellungen sind bei diesen Geräten ohne Bedeutung;
  ein Hinweis beim Token-Feld sagt das.

### Preis-Gerät bei mehreren Geräten

EMS, Zählerleser, Widgets und Einstellungsseite nahmen früher `getDevices()[0]`. Jetzt gilt das Gerät aus der
App-Einstellung `price_device_id` (`data.id`), ohne Wahl das erste. Die Karte «Preis-Gerät» oben im Setup-Tab
erscheint nur bei mindestens zwei Geräten. Ein Test verhindert, dass wieder `getDevices()[0]` fest eingebaut
wird.

### Netzbetreiber-Liste ohne App-Update

Neue Netzbetreiber kommen laut Swisspower laufend dazu. Die App lädt deshalb beim Öffnen der Auswahlseite
`netzbetreiber.json` von der eigenen Seite (`UTILITIES_URL` in `lib/OAuthConfig.js`, Datei im Zweig `gh-pages`,
höchstens alle 10 Minuten, 4 s Zeitbegrenzung). Bei jedem Fehler (kein Netz, kaputte Datei) gilt die eingebaute
Liste. Eintrag: `{ "id": "<kennung>", "name": "<Anzeigename>" }`. Die Kennung darf nur aus Kleinbuchstaben und
Ziffern bestehen (2–40 Zeichen); der Server wird immer nur aus der Kennung gebaut (`lib/Utilities.js`), auch eine
manipulierte Datei kann den Kunden deshalb nicht auf eine fremde Seite schicken. Neuer Netzbetreiber: Eintrag in
die Datei, `git push` auf `gh-pages`, fertig (kein Store-Update). Die eingebaute Liste in `lib/Utilities.js`
bei Gelegenheit nachziehen.

## Stolperfallen in Pair-Seiten (alle selbst erlebt)

- **Nie eine eigene Funktion `$` definieren.** Homey nutzt auf der Seite selbst jQuery; ein eigenes `$`
  überschreibt es, und `Homey.showView` wirft `Cannot read properties of null (reading 'html')`. Die Seite
  bleibt leer, auch der Token-Knopf geht dann nicht. Hilfsfunktion z. B. `byId` nennen.
- **Kein `Homey.__` in Pair-Seiten.** Texte kommen vom Treiber (`Homey.emit('texts')`, `homey.__` dort).
- `Homey.openURL` gibt es in Pair-Seiten nicht, nur `Homey.popup(url)`.
- Platzhalter wie `{{code}}` in Gerätenamen wurden nicht ersetzt; Namen im Code zusammensetzen.
- Die Pair-Sitzung endet (`disconnect`), wenn die Homey-App länger als etwa 10–15 s im Hintergrund war (Popup).
  Der Zwischenstand lebt deshalb im Treiber, nicht in der Sitzung.
- Vor dem Login zeigt Homey selbst «Du verlässt die Homey-App»; der Kunde muss «Fortfahren» tippen.
- Wer den Login abbricht, sieht den Spinner der Vorlage `login_oauth2` mit ×.
- `homey app install` startet die App neu und beendet laufende Pair-Sitzungen. Zum Testen die Sitzung danach
  neu beginnen.
- Fehlersuche ohne Live-Log: eine temporäre Spur in eine App-Einstellung schreiben und mit
  `homey api apps get-app-setting` lesen (danach wieder entfernen).
- Prüfen ohne Homey: `lib/*` und die Handler lassen sich mit einem nachgebauten `homey`-Modul in Node
  durchspielen; die Seiten selbst nur auf dem Handy.

## Zugangsdaten der App (`env.json`)

Client-ID und Client-Secret kommen von Swisspower (je eine für Test- und Produktivumgebung) und stehen **nie im Repo** (das Repository ist öffentlich). Sie liegen in
`env.json` im App-Ordner, im Format der Homey-Umgebungsvariablen (**Schlüssel GROSS, Werte Text**):

```json
{ "CLIENT_ID": "…", "CLIENT_SECRET": "…", "ENVIRONMENT": "production" }
```

- `ENVIRONMENT`: `production` (Standard) oder `preview` (Testumgebung, nur für die Entwicklung).
- Die Homey-CLI packt `env.json` **nicht** ins App-Paket, sondern schickt sie bei `homey app install`,
  `homey app run` und `homey app publish` separat mit. Die App liest sie zur Laufzeit als `Homey.env`
  (`lib/OAuthConfig.js`). Ein `require('../env.json')` würde auf dem Homey scheitern.
- Die Datei ist in `.gitignore` und fehlt deshalb nach einem frischen `git clone`.
- Fehlt sie oder sind Werte leer, ist der neue Weg in der App nicht verfügbar und nur der Weg mit Token bleibt.
  Das gilt auch für eine Installation ohne diese Datei.
- Wiederherstellen: fertige Dateien im Format der App liegen im privaten Ordner des Entwicklers (nicht im Repo); sonst bei
  Swisspower neu anfragen. Eine Kopie gehört nie ins Repo.
- Der Client-Secret steckt damit im Betrieb auf jedem Homey, der die App hat. Er ist über die Homey-Oberfläche
  nicht abrufbar, aber nie absolut geheim.

## Noch offen in der App

- Migration eines bestehenden Token-Geräts auf die Anmeldung (über «Reparieren»): nicht entschieden. Bis dahin
  laufen beide Geräte parallel (siehe «Preis-Gerät»).
- Texte fr/it für die neuen Seiten und Meldungen.
- Beobachten, ob die Token-Erneuerung nach 24 h im Betrieb klappt (erste Gelegenheit: 2026-12-10).
