# Fixtures

| Datei | Herkunft |
|---|---|
| `test-env-integrated-4slots.json` | **Echte Antwort** der Testumgebung, API v3 (03.12.2026, `integrated_complete`, 12:00–12:59:59, 4 Slots) |
| `test-env-all-day.json` | **Echte Antwort** der Testumgebung, API v3, 03.12.2026, alle Tariftypen, 96 Slots. Die Testumgebung liefert seit Dezember 2026 dynamische Preise (auch negative); `electricity` ist konstant 0.1 |
| `synthetic-aew-day.json` | **Synthetisch** (Format API v3): realistischer Tagesverlauf innerhalb der AEW-Grenzen 2027 (Energie 5.19–15.56 Rp., Netz 1.00–25.60 Rp.) + fixe Abgaben. Für Logik-Tests (günstigste N Slots usw.) |
| `synthetic-dst-spring.json` | **Synthetisch**: 29.03.2026 (Umstellung auf Sommerzeit), 92 Slots |
| `synthetic-dst-autumn.json` | **Synthetisch**: 25.10.2026 (Umstellung auf Winterzeit), 100 Slots |
| `empty-tomorrow.json` | **Echte Antwort**: Folgetag vor der Berechnung (`prices: []`) |
| `error-401-no-auth.json` | **Echte Antwort** ohne Authorization-Header (HTTP 401) |
| `error-403-invalid-token.json` | **Echte Antwort** bei falschem Token ODER falscher Messpunktnummer (HTTP 403) |
| `error-400-bad-timestamp.json` | **Echte Antwort** bei ungültigem Zeitstempel (HTTP 400) |
| `error-400-bad-tariff-type.json` | **Echte Antwort** bei ungültigem tariff_type (HTTP 400) |

Neu erzeugen: `node scripts/make-fixtures.mjs` (nur die synthetischen; die echten Antworten sind Aufnahmen und werden bei Bedarf neu abgefragt).
