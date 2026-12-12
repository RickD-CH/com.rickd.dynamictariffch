# Innostrom API v3 – Referenz & beobachtetes Verhalten

Stand: 03.12.2026. Quelle: offizielle Swagger-Spec (`docs/innostrom-swagger-v3.json`) und eigene Tests
gegen die Testumgebung. Die App nutzt seit 0.3.1 die **API v3**. Die bisherige v2
(`docs/innostrom-swagger.json`) gilt ab 1.1.2027 und läuft laut Swisspower noch einige Monate parallel.

Innostrom ist das Tool von **Swisspower**, mit dem Schweizer Netzbetreiber dynamische Tarife berechnen
und ausliefern. Die **AEW Energie AG** nutzt es ab 1.1.2027 für *AEW Classic Dynamic* und *AEW Power
Dynamic*. Andere Werke, die mit Innostrom arbeiten, nutzen dieselbe API. Die App ist also nicht nur
für die AEW brauchbar.

## Umgebungen

| | Basis-URL | Doku |
|---|---|---|
| Produktiv | `https://portal.dynamische-stromtarife.ch/api` | https://portal.dynamische-stromtarife.ch/docs/apiv3 |
| Test | `https://portal-test.dynamische-stromtarife.ch/api` | https://portal-test.dynamische-stromtarife.ch/docs/apiv3 |

Die Spec selbst liegt unter `…/api/v3/swagger_doc.json`. Die Doku-Seite lädt sie per JavaScript,
deshalb zeigen einfache Fetch-Tools eine leere Seite. Das Preisformat folgt der
SmartGridReady-Spezifikation für dynamische Tarife, Version 2.

**Öffentliche Test-Zugangsdaten** (stehen so in der Test-Doku):

- Messpunktnummer: `CH1018601234500000000000000011642`
- Bearer-Token: siehe `test/test-credentials.js`

Die Testumgebung liefert seit Dezember 2026 **dynamische** Testpreise (auch negative Werte,
`electricity` bleibt konstant 0.1 CHF/kWh). Für Logik-Tests mit realistischen Preisen gibt es
`test/fixtures/synthetic-aew-day.json`.

**Produktiv-Zugangsdaten:** Token und Messpunktnummer kommen vom Netzbetreiber. Swisspower bestätigt:
Der Weg mit kundenspezifischem API-Token und `metering_code` ist in v3 weiter dokumentiert. Zusätzlich
gibt es für EMS-Hersteller den OAuth2-Weg (`/v3/emsLink`, Client-ID auf Anfrage). Den nutzt die App ab
0.4.0 als zweiten Weg beim Koppeln («Anmelden mit Messpunktnummer»): Login beim Netzbetreiber, Verbindung per
`emsLink`, Preise mit `ems_instance_id` statt `metering_code`. Ablauf, Messungen und Stolperfallen:
[OAUTH.md](OAUTH.md).

## Endpunkt

```
GET /v3/customerTariffs
Authorization: Bearer <token>
```

| Parameter | Pflicht | Beschreibung |
|---|---|---|
| `metering_code` | ja (beim API-Token) | Messpunktnummer (CH…, 33 Zeichen) |
| `tariff_type` | nein | Ohne Angabe alle für den Messpunkt anwendbaren Typen (siehe unten) |
| `start_timestamp` | nein | RFC3339, beliebige Zeitzone, **URL-codiert** (`+` → `%2B`). Fehlen beide Zeitstempel, kommt der letzte Tag mit veröffentlichten Preisen |
| `end_timestamp` | nein | RFC3339. Fehlt einer der beiden Zeitstempel, umfasst das Fenster einen Tag |

### Bedeutung von `tariff_type`

| Feld | Inhalt |
|---|---|
| `electricity` | Energielieferung |
| `grid` | Netznutzung inkl. SDL und Leistungstarif |
| `metering` | Messung |
| `national_fees` | Nationale Abgaben (Netzzuschlag, Stromreserve) |
| `regional_fees` | Regionale Abgaben der Gemeinde |
| `dso` | grid + metering + national_fees |
| `dso_complete` | dso + regional_fees |
| `integrated` | electricity + dso (**ohne** Gemeindeabgabe) |
| `integrated_complete` | electricity + dso_complete = **Gesamtpreis**. Das ist der Wert, der für Entscheidungen zählt |
| `feed_in` | Abnahmevergütung (fehlt, wenn nicht anwendbar) |
| `refund` | Rückvergütung für netzdienliche Speicher |

**Mapping der App** (`lib/InnostromClient.js`): `integrated` → `integrated_complete`,
`dso` → `dso_complete`. Das entspricht dem früheren v2-`integrated` bzw. `dso`. Verglichen in der
Testumgebung: für alle 96 Slots eines Tages identisch. Fehlt der `_complete`-Typ, fällt die App auf
den Typ ohne Gemeindeabgabe zurück.

Jeder Tariftyp hat `tariff_name` und bis zu vier Komponenten: `base` (CHF/m), `energy` (CHF/kWh),
`power` (CHF/kW/m), `reactive_energy` (CHF/kVarh), jeweils `{ unit, value }`. Für die App zählt nur
`energy` mit Einheit `CHF/kWh`. Preise verstehen sich **exklusiv MWST**.

### Antwort (echt, Testumgebung)

```json
{
  "publication_timestamp": "2026-12-02T13:00:59+01:00",
  "prices": [
    {
      "start_timestamp": "2026-12-03T12:00:00+01:00",
      "end_timestamp": "2026-12-03T12:15:00+01:00",
      "integrated_complete": {
        "tariff_name": "TESTENERGIE + TESTNETZ",
        "municipality_name": "Testgemeinde",
        "base": { "unit": "CHF/m", "value": 14 },
        "energy": { "unit": "CHF/kWh", "value": -0.77018 },
        "power": { "unit": "CHF/kW/m", "value": 2 },
        "reactive_energy": { "unit": "CHF/kVarh", "value": 0.04 }
      }
    }
  ]
}
```

Es gibt kein `status`-Feld mehr (v2 hatte `status: "ok"`).

### Fehler (echt, Testumgebung)

| HTTP | `error` | Ursache |
|---|---|---|
| 400 | `start_timestamp ist ungültig` | Zeitstempel fehlerhaft |
| 400 | `tariff_type hat keinen gültigen Wert` | falscher `tariff_type` |
| 401 | `Authorization header must be set.` | Header fehlt |
| 403 | `API token invalid for this request.` | falscher Token **oder** falsche Messpunktnummer (nicht unterscheidbar!) |
| 5xx | – | Serverfehler |

Das Fehlerfeld heisst in v3 `error` (v2: `message`).

## Beobachtetes Verhalten (wichtig, steht so nicht (nur) in der Spec)

1. **Zeitfenster:** Das erste Intervall enthält `start_timestamp`, das letzte endet bei oder nach
   `end_timestamp`. Das Ende ist also **exklusiv** (in v2 war es inklusiv).
   - `10:00`–`12:00` liefert 8 Slots (bis 11:45), `10:00`–`11:59:59` ebenfalls.
   - Die App sendet `to − 1 s` und filtert zusätzlich nach Slot-Start.
2. **Zeitzone der Antwort:** immer Schweizer Zeit (`+01:00`/`+02:00`). Timestamps trotzdem mit
   `new Date()` parsen, nie als String vergleichen.
3. **Folgetag vor der Berechnung:** `200` mit `"prices": []` und `"publication_timestamp": null`. Das
   ist kein Fehler.
4. **Berechnungszeit:** täglich zwischen 13:00 und 16:45 für den Folgetag, Auslieferung ab 17:00 (seit 10.12.2026; vorher 16:00, verschoben wegen der Publikation der EZB-Wechselkurse).
   Bis Mitternacht nichts da → es gilt der Einheitstarif des Standardprodukts.
5. **Historie:** Abfragen über längere Zeiträume funktionierten, ein Limit wurde nicht gefunden.
   Trotzdem nur so viel abfragen wie nötig (heute + morgen).
6. **Zeitumstellung:** Ein Tag hat 92 (März), 96 oder 100 (Oktober) Viertelstunden. Nicht mit 96
   rechnen.

## AEW-spezifisch (Tarif 2027, aus dem technischen Beschrieb)

- Energie: 5.19–15.56 Rp./kWh, Netz: 1.00–25.60 Rp./kWh, kombiniert 6.19–41.16 Rp./kWh (exkl.
  MWST und Abgaben)
- Preise mit 3 Nachkommastellen in Rp. (also 5 in CHF)
- Nicht dynamisch (kommen auf der Rechnung dazu): Grundpreis, Messtarif, Gemeindeabgabe,
  Netzzuschlag, SDL, Stromreserve, Tarifzuschlag
- Einsparpotenzial laut AEW-Pilot: ca. 5 % mit guter Steuerung

Quellen: [AEW Dynamischer Wahltarif](https://www.aew.ch/privatkunden/strom/strom-beziehen/dynamischer-wahltarif),
[Technischer Beschrieb AEW Classic Dynamic](https://www.aew.ch/sites/default/files/2026-09/Technischer%20Beschrieb_dynamischer_Tarif_AEW_Classic_Dynamic_0.pdf)
