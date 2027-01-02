# EMS (Energiemanagement) in dieser App

Ab 0.3.0 (noch nicht veröffentlicht) enthält die App ein **Energiemanagement-Modul** (`lib/ems/`). Es ist
standardmässig **aus**: ohne Häkchen unter Einstellungen → "Energiemanagement" gibt es keine Zugriffe und keine Timer.

## Was es tut

| Bereich | Verhalten | Steuerung |
|---|---|---|
| **Wallbox** | Solar-Überschuss laden in Ampere-Stufen (6-16 A), Phasenumschaltung, Haltezeiten, Schutz vor Netzbezug, Batterie-Schutz (Rampe 50-80 %), "Akku voll"-Regel, Prognose-Sperre, Sofortladen, Hauptsicherungsgrenze | live (`charger.live`) oder Trockenlauf |
| **Verbraucher** (z. B. Luftentfeuchter, bis 8) | Einschalten bei voller Batterie, ab gewähltem SoC oder bei Überschuss; Mindestlaufzeit, Mindest-Pause, Schutz-SoC, Prognose-Sperre | live (je Verbraucher `live`) oder Trockenlauf |
| **Batterie** | Planer für Laden/Halten/Normal auf 15-Minuten-Slots; Steuerung über die Karten des Batterie-Geräts (siehe unten) | Testmodus oder live |

Trockenlauf = es wird gerechnet und protokolliert, **kein Gerät wird geschaltet**.

## Aufbau

```
lib/ems/
  planner/        reine Entscheidungslogik, ohne Homey, ohne feste IDs (getestet)
    slots.js battery.js charger.js consumer.js forecastGate.js
  Config.js       Standardwerte (Richards Haus) + Prüfung der Konfiguration
  PriceFeed.js    15-min-Preise aus dem eigenen PriceStore, Rp./kWh inkl. MWST (auch Preisgrenzen und Mindest-Gewinn)
  PvFeed.js       PV-Prognose (Homey, Gerät oder eingeliefert)
  Inputs.js       Messwerte lesen (homey-api)
  Actuators.js    EINZIGE Stelle, die Geräte schaltet (Befehle an Flows, onoff)
  EmsRunner.js    ein Durchlauf: lesen -> entscheiden -> protokollieren -> (live) senden
  EmsController.js  Zeitplanung, Konfiguration, Anbindung an App und API
  ShadowLog.js    Protokoll der Moduswechsel (Wallbox)
settings/ems.js  Reiter "Energiemanagement"
```

Wallbox-Befehle gehen über den Auslöser `ems_command` (`charger.start`, `charger.set` mit Watt = A × Phasen × 230,
`charger.stop`). Der Flow des Nutzers verbindet sie mit den Karten der Wallbox; zum Stoppen die **Stopp-Karte**, nicht
«Leistung 0».

## Regeln

- **Nie zwei Steuerungen auf demselben Gerät.** Vor `charger.live`: in einem anderen EMS die Wallbox ausschalten.
  Der Reiter warnt, wenn ein anderes EMS die Wallbox trotzdem steuert.
- Erster Lauf nach dem Start oder Umschalten auf live: nur beobachten, nichts senden.
- Fehlt der Netzzähler oder die Wallbox ist nicht lesbar: nichts senden.
- Fremdgesteuerte Verbraucher (von Hand eingeschaltet) werden nicht angefasst.
- Die Berechtigung `homey:manager:api` ist nötig (Messwerte und Schalten fremder Geräte). Im Store bedeutet
  das eine strengere Prüfung. Offen: ob eine Store-Version ohne sie auskommt.

## Add-ons (nach dem Basistest)

Weicher Solar-Tor (`battery.solarMinKwh`, aus), Ladeslot zu Ende laden (an), Reserve nach Energie,
Restliche PV vom Netzladen abziehen, Zielwert-Toleranz, Verbrauchsprognose aus `energyforecast`.
Jedes Add-on: Schalter, Test mit echten Tagen, Kennzahl im Schattenprotokoll, erst dann live.

## Plan-Sicht (Reiter EMS, unten im Betrieb)

`GET /ems/plan` (`EmsController.getPlan`, reine Logik in `lib/ems/PlanView.js`): heute und (sobald Preise da sind)
morgen im Viertelstunden-Raster. Zeilen: Preis (Niveau relativ zum Tagesmittel, günstigster 2-h-Block ab jetzt),
Solar-Prognose, Batterie, Wallbox, Verbraucher.

- **Nur die Batterie hat einen echten Plan** (`planned: true`, gestrichelt): Ladeslots und Reserve-Slots des Planers
  (Vergleichsmodus). Bis jetzt zeigt sie den Verlauf.
- **Wallbox und Verbraucher regeln nach dem aktuellen Überschuss.** Sie zeigen nur den Verlauf aus `PlanLog`
  (je Viertelstunde ein Eintrag, 49 Stunden, höchstens alle 2 Minuten gespeichert). Im Testbetrieb ist das die Simulation.
- Eigene Zeilen für Preislogik der Wallbox/Verbraucher kommen mit den nächsten Etappen (günstig bis Abfahrt,
  günstigster Block bis Frist).

## Aufträge (Plan-Sicht: «Übernehmen»)

Unter dem Plan: Gerät (Wallbox oder Verbraucher), «Fertig bis» (nächstes Mal diese Uhrzeit), Menge (kWh Wallbox, Stunden
Verbraucher), optional Leistung, Höchstpreis und «am Stück». «Vorschau» rechnet nur, «Übernehmen» speichert den Auftrag
(`JobStore`, ein Auftrag je Ziel) und das EMS führt ihn aus.

- **Planung** (`planner/jobs.js`): günstigste Viertelstunden vor der Frist (oder günstigster Block), unter der Preisgrenze.
  `stepJob` plant bei jedem Lauf neu mit den aktuellen Preisen (neue Preise ab ca. 17 Uhr, Auto nicht angesteckt).
  Gezählt werden nur **abgeschlossene Viertelstunden, in denen der Auftrag wirklich lief**; eine begonnene Viertelstunde
  wird zu Ende geführt, ein begonnener Block läuft am Stück weiter.
- **Wallbox:** in der gewählten Viertelstunde wie «Sofort laden» (volle Leistung, Netzbezugsgrenze gilt), nur mit
  angestecktem Auto; ausserhalb der Slots gilt die normale Überschuss-Regel. Die eingegebene Leistung dient der Planung
  (Dauer = kWh / kW), nicht der Begrenzung.
- **Verbraucher:** im Slot EIN (geht vor Batterie- und Überschuss-Regel, der Feuchte-Notlauf geht noch vor);
  ausserhalb gilt die normale Regel.
- **Testbetrieb:** wie überall, `live` je Gerät. Ohne live wird nur simuliert (Plan-Verlauf zeigt es als Lauf).
- Fertige und abgelaufene Aufträge verschwinden selbst. API: `GET/POST /ems/jobs`, `DELETE /ems/jobs/:id`.

## Rechenintervall (Setup → EMS → Berechnung)

`refreshS` (Config): 0 = automatisch (15 s mit Auto an der Wallbox, 30 s mit Verbrauchern, sonst 5 min), oder fest 15/30/60/300 s
für den Lauf von Wallbox und Verbrauchern (`EmsRunner.tickCharger`). `tickMinutes` (1-15) ist der Takt des Batterie-Plans (nur Vergleich).
Jeder Lauf liest jedes gewählte Gerät einmal (Netzzähler, Haus, Wechselrichter, Batterie, Wallbox, Verbraucher, Feuchte-Sensoren): Die Einstellungen
zeigen «N Geräte, ca. M Abfragen pro Stunde». Kürzer = schneller, aber mehr Last auf Homey (Rate-Limit); Halte- und Karenzzeiten wirken nur im Takt des Laufs.

## Plan-Sicht: Legenden, Tabelle, erreichte Solarleistung

- Jede Grafik hat ihre Legende direkt darunter (Preis, Solar, Batterie, Wallbox, Verbraucher, Auftrag).
- Tabelle «Ab jetzt» über beide Tage, solange Preisdaten da sind (unabhängig vom gewählten Tag): neue Zeile bei jedem Wechsel von
  Preisniveau oder Zustand, mit Durchschnittspreis und Preisniveau-Punkt. Vergangenes steht nicht drin (das zeigen die Grafiken).
- Solar: Prognose als blasse graue Balken, die tatsächlich gelieferte Leistung als Linie darüber (`PlanLog.p`, Mittel der gemessenen
  PV-Leistung je Viertelstunde, ab dem Start der Aufzeichnung) und «bisher erreicht x kWh» in der Kennzahl.
- Offen: Quelle der Solarprognose (Favorit: Homey selbst, sonst eingeliefert per Flow-Aktion).

## Solarprognose: Quellen (Setup → EMS → Solarprognose)

`pv.source`: `auto` (Standard), `homey`, `device`, `external`.

- **external:** eingelieferte Prognose per Flow-Aktion «PV-Prognose setzen» (Stundenwerte, am genauesten).
- **homey:** Tageswerte aus den Homey-Energie-Tags `homey:manager:energy:solarForecastTodayKwh` / `...TomorrowKwh` (`Inputs.solarForecast`).
- **device:** zwei Capabilities eines Geräts (z. B. einer Prognose-App: heute, morgen).
- **auto:** eingelieferte Prognose, solange sie frisch ist (12 h), sonst Homey, sonst das gewählte Gerät.

Tageswerte werden höchstens alle 15 Minuten gelesen und mit `SolarCurve.dailyCurve` zu einer Glockenkurve zwischen Sonnenaufgang und
-untergang (sin^1.6, Ort aus den Homey-Einstellungen) verteilt, mit dem Korrekturfaktor multipliziert. Das ist eine Näherung ohne Wolkenverlauf.
Ist die Quelle nicht lesbar, gibt es keine Prognose (die Prognose-Sperre bleibt dann offen, der Plan zeigt keine Solar-Zeile).

## Verbraucher per Homey-Flow schalten

Ein Verbraucher kann statt über ein Gerät (`onoff`) über zwei Flows geschaltet werden (`controlKind: 'flow'`, `flowOn`, `flowOff`, `assumedW`).
Die Flows werden aus allen **startbaren** Flows (Start-Trigger «Dieser Flow wird gestartet», `triggerable`) gewählt, Standard- und erweiterte Flows
(`Inputs.listFlows`, `Actuators._triggerFlow` über `flow.triggerFlow` / `flow.triggerAdvancedFlow`). Der Verbraucher bekommt eine künstliche ID `flow:<id>`.

- Der Ist-Zustand ist unbekannt: die App führt den Zustand selbst (wie im Testbetrieb) und erkennt keine Eingriffe von Hand.
- `assumedW`: Leistung, mit der die Überschussrechnung rechnet, solange der Verbraucher läuft (sonst fiele er nach dem Einschalten wegen des
  gesunkenen Exports wieder aus).
- Aufträge, Modi, Mindestlaufzeit, Plan-Sicht und Testbetrieb (`live` je Verbraucher) gelten gleich. Im Testbetrieb startet kein Flow.

## E-Auto (optional) und Aufträge mit Ziel-Ladestand

Setup → Datenquellen → «E-Auto» (empfohlen, nicht Pflicht): Gerät des Autos mit Ladestand (`car.deviceId`, `car.socCapability`, Standard `measure_battery`)
und Batteriegrösse (`car.capacityKwh`). Der Ladestand steht in der Betriebsansicht («E-Auto 54 %») und im Plan-Formular. Mit Auto kann ein Auftrag
als «Ziel-Ladestand bis Uhrzeit» eingegeben werden: Energie = (Ziel - Ladestand) / 100 x Batteriegrösse, gespeichert als kWh (mit `targetSoc`, `startSoc`).
Ohne Auto bleibt die Eingabe in kWh. Der Ladestand wird beim Speichern einmal gelesen; ein laufender Auftrag zählt Viertelstunden, er rechnet nicht
laufend mit dem Ladestand nach (Ausbau möglich).

## Zählerstände: Weg der Speisung

Die Zählerstände (Netzbezug, Einspeisung, Batterie laden/entladen, Verbraucher) kommen auf zwei Wegen ins Innostrom-Gerät: **Auswahl** (`MeterReader`
liest das gewählte Gerät alle 15 Minuten selbst, meldet mit `via: 'auto'`) oder **Flow-Karten** «Zählerstand melden» (`via: 'flow'`, wie bisher). Beides
gleichzeitig ist erlaubt, der jüngste Wert zählt. Das Gerät merkt sich je Zähler, wann zuletzt über welchen Weg gemeldet wurde (`reportSeen`, im Store,
mit dem Kostenspeicher geschrieben). Die Einstellungen (Preis-App → Zählerstände) zeigen die Übersicht «Wie wird jeder Zähler gespeist?»: Auswahl, Flow,
beides oder nicht gespeist, mit Gerät, Wert und letzter Meldung je Weg. Automatisches Lesen ist standardmässig aus.

Lese-Takt der Zählerstände (`meters.intervalMin`): 5, 10, 15 (Standard), 30 oder 60 Minuten, kurz nach der Grenze. Die App liest einmal ~20 s nach dem Start,
einmal beim Speichern und über den Knopf «Jetzt lesen und aktualisieren» (`POST /meters/run`). Kürzer = aktuellere Kostenwerte, mehr Abfragen an Homey.

## Aufbau der Einstellungsseite (Reiter)

| Reiter | Inhalt | Zweck |
|---|---|---|
| **Heute** | Aktuelle Werte (Preis jetzt), «Heute in Zahlen» (Ist = dynamischer Tarif, Soll = Referenztarif, Ersparnis), Betrieb des EMS (Status, Schalter je Gerät), Status | Alltag: Ist und Soll |
| **Ausblick** | Plan (Preis, Solar, Batterie, Wallbox, Verbraucher, Aufträge), Tabelle «Ab jetzt», aktive Aufträge, Auftrag planen | Look ahead |
| **Kosten** | Verlauf der Kosten und Ersparnis, Verbraucher, Batterie-Rechnung (mit Batterie: Gewinn, ohne: Rechenbeispiel) | Rückblick |
| **Einrichten** | Allgemein (Darstellung, Daten, Hilfe), Preis-App (Referenztarif, Zählerstände, ...), EMS (Datenquellen, Verbraucher, Berechnung), | einmalig |

**Frische Installation (kein Preis-Gerät gekoppelt):** Heute, Ausblick, Kosten, Einrichten → Preise und Einrichten → EMS
zeigen dieselbe Hinweiskarte «Schritt 1: Preis-Gerät koppeln» (`SetupGuide.noDeviceHtml` in `settings/setup.js`, de/en/fr/it):
Weg «Geräte → + → App → InnoStrom dynamischer Tarif» und Stromrechnung (Messpunktnummer) bereithalten. Sie ersetzt
«Noch kein Gerät gekoppelt.», die leere Schrittliste «Einrichtung in 3 Schritten» und die Plan-Karte «keine Preise».
Die Batterie-Karte unter Kosten ist ohne Gerät versteckt. Die drei Widgets nennen den Gerätenamen. Das
EMS-Gerät lässt sich ohne Preis-Gerät nicht koppeln (Meldung im Pairing). Test: `test/no-device-hint.test.js`.
Nicht geprüft: was Homey selbst nach der Store-Installation anzeigt, und die Widgets gerendert auf einem Homey.

## Robustheit (10.11.2026)

- **Protokolle:** `ShadowLog` speichert sofort bei einem Wechsel, sonst höchstens alle 5 Minuten (vorher bei jedem Lauf, bis 240-mal pro Stunde).
- **Fehlerfall der Wallbox im Live-Betrieb** (`planner/charger.failSafe`): Netzzähler oder Wallbox nicht lesbar → nach 60 s auf Mindeststrom, nach 5 min
  Stopp. Nur für Laden, das das EMS selbst gestartet hat. Bei ausdrücklich verlangtem Laden (Sofort laden, Auftrag) bleibt es beim Mindeststrom.
- **Verbraucher:** höchstens 8 gesteuerte Verbraucher (`MAX_CONSUMERS`); die Oberfläche lehnt mehr beim Speichern mit einer Meldung ab.
- **Nur Preise:** `homey-api` wird erst beim ersten Lesen oder Schalten geladen; ohne EMS-Gerät und ohne Zähler-Auswahl gibt es keine Timer und keinen Zugriff
  auf andere Geräte (`test/price-only.test.js`).

## Vergleich hinter einem Schalter, Protokoll (11.11.2026)

- `compare` (Config, Standard aus): nur wenn ein, liest das EMS die fremde App (`andiBatteryPlan`, Vergleichs-Gerät, Prognose-Rückfall). Wer schon
  eine Vergleichsquelle gewählt hatte, bleibt eingeschaltet. Schalter in Einrichten → Vergleich. Vor der Veröffentlichung fallen Ansicht, Code und die
  Berechtigung die Berechtigung für die fremde App ganz weg.
- **Protokoll** unter «Heute» (nach dem Betrieb): die letzten 12 Schaltungen der Verbraucher und Moduswechsel der Wallbox mit Grund, ohne Fremdnamen.
  Es bleibt, wenn der Vergleich wegfällt.

## Testmodus und Batteriesteuerung (11.11.2026)

**Testmodus** (`silent`, Standard **an**): globaler Schalter zuoberst unter «Einrichten» → EMS; solange er an ist, zeigen «Heute» und «Ausblick» eine orange Zeile mit Sprung dorthin. Solange er an ist, wird nichts geschaltet, egal wie die Schalter je
Gerät stehen (Wallbox, Verbraucher, Batterie). Alle Entscheide werden berechnet und protokolliert («Protokoll», `batteryEvents`, `consumerEvents`,
Wallbox-Wechsel). Scharf schalten = Testmodus aus und das Gerät auf live.

**Batteriesteuerung** (`battery.control`, Standard aus; `lib/ems/planner/batteryControl.js`):
- Der Batterie-Planer liefert alle `tickMinutes` einen Modus: `charge` (Netzladen), `hold` (Entladung sperren), `normal`.
- **Mindest-Gewinn je kWh** (`battery.minSpreadRp`, Standard 5 Rp., Bereich 0-20, Einstellungen → EMS → Batterie, nur im Modus «Fahrplan»): Netzladen lohnt sich nur, wenn
  `Ladepreis ÷ Wirkungsgrad + Mindest-Gewinn` unter dem Preis der teuren Viertelstunde liegt. Der Wert steht für den **Verschleiss** der Batterie:
  Preis der Batterie ÷ (Kapazität × Zyklen), z. B. 7000 CHF ÷ (13.8 kWh × 6000) = 8.5 Rp. Wenn die Zeit (10-15 Jahre) die Lebensdauer begrenzt und nicht die
  Zyklen, ist der Verschleiss kleiner. 0 = Verschleiss wird nicht gerechnet (frühere Voreinstellung war 3). Tests: `test/ems-battery-spread.test.js`.
  Ein Rechner in den Einstellungen (Preis, Kapazität, Zyklen → Rp.) ist noch offen.
- Eine **Vorlage** übersetzt den Modus in Aktionskarten des Batterie-Geräts (über `flow.runFlowCardAction`, `Actuators.battery`). Erkannt wird sie an den
  Karten, die das Gerät anbietet (`GET /ems/battery-cards`). Früher gab es eine Vorlage:
  - Laden: «Laden mit {Ladeleistung} W bis {Ziel-SoC} % starten»
  - Halten: Zwangsladen stoppen, maximale Entladeleistung 0 W
  - Normal: Zwangsladen stoppen, Betriebsmodus «Eigenverbrauch maximieren», maximale Entladeleistung {normal, Standard 7000 W}.
    Lädt das Auto (> 500 W), geht «Normal» mit 0 W Entladeleistung raus (**Entladesperre**).
  - **Sofort beim Ladebeginn (16.12.2026):** Steht die Batterie schon auf «Normal», sendet der Wallbox-Lauf die Sperre
    selbst, ohne auf den Batterie-Lauf (alle 5 min) zu warten. Freigegeben wird erst, wenn das Auto 2 Minuten nicht mehr
    lädt (kurze Pausen, Phasenwechsel). Bis die Sperre wirkt, fliesst beim Start kurz Strom aus der Batterie.
    Vorher wurde die Sperre nur angehängt, wenn ohnehin «Normal» gesendet wurde: am echten Auto entlud die Batterie
    ins Auto. Tests: `test/ems-battery-car-lock.test.js`.
- Gesendet wird bei jedem Moduswechsel, Laden und Halten zusätzlich alle `repeatMin` (Standard 10) Minuten. Erster Lauf nach dem Start oder Umschalten:
  nur beobachten. Ein fehlgeschlagener Befehl gilt als nicht gesendet und wird beim nächsten Lauf wiederholt.
- **Freigabe:** Wird das EMS ausgeschaltet und hat die App zuletzt Laden oder Halten gesendet, sendet sie Normal.
- **Live** nur mit Testmodus aus **und** Schalter «Batterie» auf live (`/ems/toggle` mit `target: 'battery'`).
- **Nur ein System pro Batterie:** vor live die Batterie-Steuerung im anderen Energiemanagement und eigene Batterie-Flows ausschalten.
- Offen: Vorlagen für andere Batterien (oder freie Karten-Auswahl je Modus).
- **Vorzeichen umkehren bei Netz, Solar und Haus (ab 18.12.2026, `devices.meter|inverter|house.invert`, Standard aus):** Die App erwartet Netz mit + = Bezug
  und - = Einspeisung, Solar und Hausverbrauch als positive Werte. Homey legt für Netzzähler keine Vorzeichenregel fest (nur für Solarpanels: Erzeugung positiv),
  Community-Berichte kennen beide Richtungen; auf der Test-Homey des Entwicklers passt die Annahme beim eigenen Netzzähler, geprüft ist nur dieses eine Gerät. Der Haken sitzt in
  Einrichten → EMS beim jeweiligen Gerät. Angewendet wird er an genau einer Stelle (`Inputs.chargerInputs`), alles andere rechnet mit dem umgekehrten Wert. 0 bleibt 0,
  ein fehlender Wert bleibt fehlend, ein ausgefallener Zähler bleibt «nicht lesbar». Unter dem aktuellen Wert steht in Klartext, was die App daraus liest («Bezug 800 W»,
  «Einspeisung 800 W», «Erzeugung 3 200 W»); das lässt sich in 10 Sekunden gegen die Wirklichkeit prüfen (bei Sonne und wenig Verbrauch muss «Einspeisung» stehen).
  Auf «Heute» warnt die App, wenn der Wechselrichter weniger als −100 W meldet (Erzeugung kann nicht negativ sein). Für den Netzzähler gibt es bewusst keine
  automatische Erkennung (zu viele falsche Alarme möglich).
- **Karte «So gehst du live» (ab 18.12.2026, «Heute», `liveCardHtml` in `settings/ems.js`):** Solange das Energiemanagement eingeschaltet ist und nicht alles erfüllt ist,
  zeigt «Heute» unter dem Status vier messbare Punkte mit ✓ oder ○: (1) Pflichtquellen eingerichtet (sonst mit Namen und Knopf «Einrichten»), (2) mindestens ein Ziel
  freigegeben, (3) jedes freigegebene Ziel hat einen Flow (nutzt die Flow-Prüfung; nicht prüfbar zählt als nicht erfüllt, ohne freigegebenes Ziel «wird geprüft, sobald …»),
  (4) Testmodus aus (sonst mit Knopf «Zum Testmodus», der zum bestehenden Schalter springt; es gibt bewusst keinen zweiten Schalter dafür). Sind alle vier erfüllt oder ist das
  Energiemanagement aus, ist die Karte weg. Ob der Plan sinnvoll ist, prüft die App nicht (Verweis auf «Ausblick»).
- **Lademodus am Gerät (ab 18.12.2026, `ems_charge_mode`):** Die Auswahl-Seite in der Homey-App zeigt den Titel der Capability nicht, nur die Einträge. Darum nennen die
  Einträge den Zusammenhang selbst: «Auto: Automatik», «Auto: Überschuss», «Auto: Sofort» (Homey-Vorgabe: höchstens 3 Wörter, eine Zeile). Die IDs (`auto`, `surplus`, `now`)
  sind unverändert, Flows laufen weiter; die Flow-Karte «Lademodus setzen» behält ihre eigenen, ausführlicheren Texte.
- **Fehlermeldungen mit nächstem Schritt (ab 18.12.2026):** Das Preis-Banner auf «Heute» (`renderStatus` in `settings/index.html`) hängt an jede Meldung einen Satz:
  «Kein Preis für jetzt» (die App fragt jede Viertelstunde und beim Öffnen der Einstellungen nach; `ensureFresh`, höchstens alle 5 Minuten; nicht bei frisch gekoppelt, dort
  erklärt es der bestehende Hinweis), «Abruf schlägt fehl» nach Fehlerart (NETWORK/TIMEOUT: keine Antwort, später wieder; SERVER: Serverfehler, später wieder; sonst Messpunktnummer
  unter «Reparieren» prüfen oder Diagnose kopieren; die Ursache von BAD_REQUEST ist nicht belegt, darum allgemein), «Preise veraltet» (Ursache steht unter «Letzter Fehler»),
  «Preise für morgen fehlen» (Netzbetreiber hat sie noch nicht geliefert). «Anmeldung abgelehnt» hat die Handlung schon. Die sechs festen deutschen Fehlersätze des EMS
  («Batterie nicht lesbar», «Batterie noch nicht gewählt», «Netzzähler nicht lesbar», «Wallbox nicht lesbar», «Phasenströme nicht lesbar», «Geräte noch nicht gewählt
  (Einstellungen)») werden auf «Heute» in der Sprache der Seite mit nächstem Schritt gezeigt (`errText` in `settings/ems.js`, Zuordnung über den genauen Satz); unbekannte
  Meldungen bleiben unverändert. Das Protokoll (Ereignisliste) zeigt die Sätze weiterhin so, wie der Server sie liefert.
- **Umfang von «Heute» und «Ausblick» (ab 18.12.2026):** Die Karte «Hausanschluss: Ausblick 24 Stunden» erscheint nur, wenn der Hausanschluss-Schutz eingeschaltet ist
  (`fuse.enabled`); ohne ihn gäbe es keine Grenze des Nutzers und die Karte würde mit dem Standard 40 A × 90 % rechnen und das als Ergebnis zeigen. Ist der Hausverbrauch noch nicht
  gelernt (`loadProfile.dayCount() = 0`), rechnet der Ausblick mit der Annahme `bridgeLoadKw`; der Server liefert dazu `baseLearned` und die Karte sagt «noch nicht gelernt, vorerst
  gilt die Annahme von … kW». Bei ausgeschaltetem Energiemanagement zeigt «Heute» keine orange Testmodus-Zeile, keine leere Verbraucher-Liste, keinen Satz zu den Schaltern und kein
  leeres Protokoll; eingetragene Geräte samt Schaltern bleiben sichtbar. Beim Einschalten erscheint alles wieder.
- **Batterieleistung lesen (0.9.0, `lib/ems/planner/batteryPower.js`, Einrichten → Hausbatterie → «Batterieleistung lesen»):** Das EMS rechnet überall mit
  einer Messung: `powerW` (+ lädt, - entlädt) und `direction` (lädt / entlädt / ruht). Quelle laut Einstellung `battery.power`:
  - **Automatisch** (Standard): `measure_power` (die Homey-Regel für Batterien: + lädt, - entlädt), sonst `battery_charging_state`
    (charging / discharging / idle, ohne Vorzeichen). Mit «Vorzeichen umkehren» für Apps, die gegen die Regel liegen. Mit «Leistungsfeld»
    (`powerCapability`, leer = `measure_power`; 18.12.2026) lässt sich ein anderes Feld wählen, etwa `measure_battery_power` bei kombinierten Wechselrichter-Geräten, bei denen
    `measure_power` die Solarleistung ist (Gerätebeschreibungen der GoodWe- und Solax-Apps im Store). Fehlt das gewählte Feld, gibt es keinen Wert und keinen Ersatz durch `measure_power`.
  - **Zwei Werte**: je ein Feld für Laden und Entladen (Beträge), Leistung = Laden minus Entladen. Für Apps mit getrennten Feldern (alle Felder `measure_*power*`).
  - Die Einstellungen zeigen die letzte Messung («-2400 W, entlädt»), damit man sofort sieht, ob die Wahl stimmt. Ohne lesbaren Wert bleibt die
    Wirkungsprüfung bei «unbekannt». Tests: `test/ems-battery-power.test.js`.
- **Wirkungsprüfung (0.9.0, `lib/ems/planner/batteryFollow.js`):** Folgt die Batterie dem Befehl? Nur bei live gesendeten Befehlen, herstellerneutral
  (gelesen werden nur Ladestand und die Batterieleistung oder -richtung, siehe oben). «Laden»: Ladestand steigt um mindestens 1 % in 30 Minuten
  oder Leistung ab 150 W, Anlaufzeit 20 Minuten, Ziel erreicht oder fast voll (ab 95 %, eine fast volle Batterie nimmt weniger an) zählt als erfüllt. «Halten» und «Normal mit gesperrter Entladung»: keine Entladung über 200 W
  während 10 Minuten (Anlaufzeit 10 Minuten, braucht die Batterieleistung). Steigt bei «Halten» der Ladestand, obwohl die Leistung «entlädt» sagt, widerspricht das sich (Vorzeichen vertauscht?): «unbekannt», kein Alarm. Freies «Normal» wird nicht geprüft. Ohne brauchbare Messwerte bleibt es bei
  «unbekannt», nie ein Fehlalarm. Bei Abweichung: ein Eintrag im Batterie-Protokoll («Folgt nicht», danach «Folgt wieder») und **eine** Timeline-Meldung je
  Vorfall (`ems.notify.batteryFollowCharge` / `batteryFollowLock`, nach einem Neustart nicht nochmals). Gedacht für Ursachen wie abgeschaltete Fernsteuerung,
  Leistungsgrenze oder unterbrochene Verbindung, ohne dass die App Hersteller-Register kennt. Tests: `test/ems-battery-follow.test.js`, `test/ems-battery-control.test.js`, `test/ems-timeline.test.js`.

## Phasenumschaltung der Wallbox (17.12.2026)

Nur mit `charger.phaseSwitch`. Drei Phasen brauchen mindestens 4,1 kW (3 x 6 A).

- **Start aus dem Stillstand:** dreiphasig erst ab 4,8 kW (bei voller Batterie ab 4,1 kW), sonst einphasig.
- **Laufend** wird erst gewechselt, wenn die Lage 60 s anhält. Beim Warten nach unten lädt die Wallbox dreiphasig weiter, nach der
  Halte-Zeit auf 6 A. Nach oben gilt zusätzlich 10 min Sperre seit dem letzten Wechsel.
- **Sofort** gewechselt wird nach verlangtem Laden (Sofortladen, günstige Viertelstunden) und bei anhaltendem Netzbezug (nur nach unten,
  statt zu stoppen).
- Reicht es auch einphasig nicht und geht nichts ins Netz: direkt stoppen.
- Der erste einphasige Befehl nach Start oder Wechsel ist höchstens 15 A: manche Wallbox-Apps, die aus Watt selbst die Phasenzahl
  wählen, bleiben bei 3,7 kW sonst dreiphasig.

Tests: `test/ems-charger.test.js`.

## E-Auto: Wochenkalender und «Nächste Abfahrt» (11.11.2026)

`car.schedule` (`lib/ems/planner/carSchedule.js`): Wochenkalender Mo bis So (an/aus, Abfahrt, Ziel-SoC), Ferienmodus (pausiert den Kalender),
«Netz nachladen» (Standard an) und «Nächste Abfahrt» (`override`, für heute oder morgen; überschreibt den Kalender an diesem Datum, auch mit «nicht laden»).
Das Formular schlägt Abfahrt und Ziel aus der Wochenvorlage des gewählten Tags vor; eine abgelaufene Ausnahme zeigt es nicht mehr an (17.12.2026).

- Bei jedem Wallbox-Lauf: nächste Abfahrt bestimmen, mit dem **aktuellen** Ladestand die Energie rechnen ((Ziel - SoC) / 100 x Batteriegrösse) und die
  günstigsten Viertelstunden bis zur Abfahrt wählen (Leistung = Maximalstrom x Phasen). In einer gewählten Viertelstunde lädt die Wallbox mit voller Leistung,
  nur mit angestecktem Auto. Ausserhalb gilt die Überschuss-Regel (Solarstrom). Ziel erreicht = kein Netzladen mehr; mit überschüssigem
  Solarstrom lädt das Auto auch darüber hinaus (bewusst so, 25.12.2026; der Hinweis steht bei den Ladezielen).
- «Netz nachladen» aus: kein Plan, nur Solarstrom.
- **Ausgeschaltete Tage (0.9.6, 27.12.2026):** Ist ein Tag aus (Wochenvorlage, Ferien, «Morgen nicht laden»), lädt das Auto von 00:00 bis 24:00 nicht aus dem Netz,
  auch nicht für das Ziel eines späteren Tages. Sonnenüberschuss und «Sofort laden» gehen weiter. **Ausnahme:** Reicht die übrige Zeit bis zur Abfahrt nicht, kommt nur
  der fehlende Rest in die günstigsten Viertelstunden des ausgeschalteten Tages davor. Der Planer rechnet, als gäbe es die gesperrte Zeit nicht; fehlende Preise schätzt
  er mit dem letzten bekannten Tag zur gleichen Uhrzeit. Wird der Tag während des Ladens ausgeschaltet, stoppt es sofort. Vorher hiess «aus» nur «keine Abfahrt an
  diesem Tag» (Anlass: Samstag und Sonntag aus, trotzdem 20 kWh in der Nacht auf Sonntag für Montag). Preis der Regel: Die App kann nicht mehr die günstigere von zwei
  Nächten wählen, im Rückblick über sechs Nächte höchstens 1,5 Rp./kWh. Code: `offDays`, `planAroundOffDays`; Ergebnis `car.off`; Tests `test/ems-car-off-days.test.js`.
  **Ab 0.9.8 (31.12.2026)** gilt das auch, wenn heute an ist und erst ein Tag danach aus: Geladen wird nach dem letzten ausgeschalteten Tag, denn das Ziel von heute war
  schon erreicht und bis dahin sind die Preise bekannt. Reicht die Zeit nicht, kommt der Rest zuerst heute dran (`off.early`), dann am ausgeschalteten Tag (`off.extra`).
  Anlass: Donnerstag an, Freitag aus, Ziel Samstag, geplant waren drei Viertelstunden am Donnerstagabend. Im Rückblick über 14 Fälle (17.12. bis 1.1., Start mit 61, 40 und
  20 %) im Mittel höchstens 1 Rappen Unterschied je Ladung, im schlechtesten Fall 16 Rappen teurer.
- Anzeige: kurze Auto-Zeile unter «Heute»; unter «Ausblick» die Auto-Karte (Ladestand, nächstes Ziel, die geplanten Netzlade-Zeiten in einzelnen Blöcken bzw. warum keines nötig ist, «Heute oder morgen anders», Ferien), Zeile «E-Auto» im Plan. Die Wochenvorlage (Mo bis So mit eigenem Ziel je Tag, «Netz nachladen») steht unter «Einrichten» in der eigenen Zeile «E-Auto Ladeziele» und speichert sofort.
- **Ladestand fortschreiben:** Seit der letzten neuen Meldung des Autos rechnet die App die an der Wallbox gemessene Energie dazu (10 % Ladeverlust, braucht die Batteriegrösse). Ziele und «Sofort laden bis X %» stoppen damit auch bei selten meldenden Autos. Ein neuer gemeldeter Wert gilt wieder, Abstecken setzt zurück.
- Einrichten → EMS → E-Auto: Gerät, Ladestand-Wert, Batteriegrösse.
- Offen: Solar-Vorrang in der Planung (Viertelstunden mit erwartetem Überschuss bevorzugen), Flow-Karte «Ziel setzen».

## Flow-Karten des Energiemanagements, Sofortladen, Solar fürs Auto (11.11.2026)

- Auslöser **«Ein Fehler ist aufgetreten»** (`ems_error`, Tokens Bereich `charger|battery|data` und Meldung): je neues
  Problem einmal. «Geräte noch nicht gewählt» zählt nicht, Zusätze wie « - Mindeststrom» ergeben kein neues Problem.
  «… nicht lesbar» (Zähler, Wallbox, Batterie) wird erst gemeldet, wenn es 2 Minuten anhält, weil beim Update einer
  Geräte-App der Wert kurz fehlt. Anzeige und Verhalten beim Laden reagieren weiterhin sofort.
- Auslöser **«Das E-Auto hat sein Ziel erreicht»** (`ems_car_target_reached`, Ladestand und Ziel): beim Wechsel auf
  «erreicht», nicht beim Start der App.
- Aktionen **«Testmodus setzen»** (`ems_set_silent`), **«Ziel des E-Autos für heute oder morgen setzen»**
  (`ems_car_set_target`, übersteuert die Vorlage an diesem Tag), **«E-Auto: Wochenvorlage gilt wieder»**
  (`ems_car_clear_target`), **«Ziel des E-Autos in der Wochenvorlage setzen»** (`ems_car_set_weekly_soc`, nur der Ziel-Ladestand für die angekreuzten Wochentage; z. B. Winter/Sommer per Flow), **«Sofort laden ein- oder ausschalten»** (`ems_charge_now_set`, wie der Lademodus «Sofort laden» am Gerät; der frühere Schalter `ems_charge_now` am Gerät ist seit 0.9.2 weg);
  Bedingungen **«Testmodus ist an»** (`ems_silent_is_on`), **«Sofort laden ist ein»** (`ems_charge_now_is_on`). Die
  eigene Capability `ems_charge_now` bekommt von Homey keine automatischen Flow-Karten (nur Standard-Capabilities wie
  `onoff` haben das), darum diese zwei eigenen Karten (13.11.2026).
- **Sofort laden** geht aus, wenn das Auto abgesteckt wird (`charger.chargeNowAutoOff`, Standard an, Einrichten →
  Wallbox → Erweitert). Nur nach einem gesehenen Wechsel angesteckt → abgesteckt, nicht nach einem Neustart.
- **E-Auto: Solarstrom bevorzugen.** Viertelstunden, in denen die frische PV-Prognose minus 0.5 kW Grundlast mindestens
  1.4 kW übrig lässt, zählen bei der Auswahl als kostenlos (`solarAdjusted`). Ohne frische Prognose wie bisher nur Preise.
- **Ferien mit Enddatum** (`schedule.holidayUntil`, bis und mit; leer = bis ausgeschaltet).
- Plan-Sicht: die Batterie-Zeile sagt, ob sie nur **Empfehlung** ist (keine Steuerung eingerichtet), **Test** (Testmodus
  oder nicht live) oder **gesteuert**.

## Wiederkehrende Aufträge (11.11.2026)

- Formular unter «Ausblick»: **Wiederholen** einmalig (Standard), täglich, Mo bis Fr, Sa und So (`job.repeat`).
- Erledigt oder abgelaufen → nicht gelöscht, sondern auf die nächste Frist gesetzt (`rollJob`). Geplant wird je Lauf
  nur in den 24 Stunden vor der Frist und nie vor der alten Frist (`job.from`), damit ein um 3 Uhr fertiger Auftrag
  nicht gleich nochmals läuft und am Freitag nicht schon für Montag.
- Ziel-Ladestand nur einmalig; jede Woche gleich = Wochenvorlage des E-Autos.
- **Geräte mit Programmstart** (Geschirrspüler, Waschmaschine mit Startverzögerung): als Verbraucher «per Flow»
  einrichten, nur den Ein-Flow wählen (Aus leer lassen, wird übersprungen), Auftrag mit Laufzeit «am Stück».

## Andere Batterien: eigene Zuordnung (11.11.2026)

- Einrichten → Hausbatterie → «Batterie steuern». Ohne erkannte Vorlage (oder mit «Zuordnung: eigene Zuordnung»)
  wählt man je Modus (Laden, Halten, Normal) bis 4 Aktionskarten des Batterie-Geräts und deren Argumente
  (`battery.control.preset = 'custom'`, `battery.control.custom`).
- Zahlenfelder nehmen auch Platzhalter: `{power}` (Ladeleistung W), `{target_soc}` (Ziel-Ladestand %),
  `{normal_discharge}` (normale Entladeleistung W). Bei Normal pro Karte «nicht, solange das Auto lädt».
- Ein Modus ohne Karte sendet nichts. Testmodus und der Live-Schalter der Batterie gelten wie bei der Vorlage.
- Bietet das Gerät keine Aktionskarten, kann es nicht gesteuert werden (Hinweis in der Einrichtung).

## Hausanschluss-Schutz (11.11.2026)

- Einrichten → EMS → **Hausanschluss**: Sicherung (Standard 40 A), Reserve (90 % = Grenze 36 A pro Phase), Zähler mit
  Phasenströmen (Standard Netzzähler, `measure_current.phase1-3`), Wartezeit (10 s), Freigabe (5 min).
- **Stufe 1, Drosseln** (`fuse.throttle`, Standard an): bei jedem Lauf bekommt die Wallbox höchstens den freien Strom der
  knappsten Phase, die sie nutzt (Grenze minus Phasenstrom plus eigener Wallbox-Strom; einphasig die eingestellte Phase, `charger.onePhase`, Standard 1). Unter dem
  Mindeststrom Stopp. Gilt für die Wallbox-Steuerung des EMS (`applyFuseCap`, `chargerCapAmps`).
- **Stufe 2, Abschalten**: liegt eine Phase länger als die Wartezeit über der Grenze, wird der nächste laufende Eintrag
  der Liste ausgeschaltet (Wallbox, Geräte mit onoff oder Thermostat-Modus «off», oder ein Flow), danach jeweils nach
  einer weiteren Wartezeit der nächste. Standard-Liste: Wallbox.
- **Freigabe**: alle Phasen mindestens 2 A unter der Grenze während der Freigabezeit. Die Wallbox darf wieder laden,
  ausgeschaltete Geräte bleiben aus. EMS-Verbraucher in der Liste dürfen nach der Freigabe und ihrer Mindest-Pause nach ihrer eigenen Regel wieder starten.
- **Seit 0.9.5** (Tests `test/ems-review-0-9-5.test.js`): Der freie Strom zählt auf den Phasen, auf denen das Auto laden **wird** (`targetPhases`), nicht auf den
  bisher genutzten. Nach einem Stopp wegen zu wenig Strom startet die Wallbox erst, wenn während der Freigabezeit 2 A mehr als der Mindeststrom frei waren
  (`stepChargerHold`; vorher bis 30 Starts pro Stunde). Solange eine Phase überlastet ist, startet das EMS nichts Neues, auch nicht von Hand. Schutz und
  Stopp wirken auch, wenn der Netz-Zähler nicht lesbar ist. Ein nur simulierter Schutz greift nicht mehr in echte Befehle ein. Ist der Schutz
  eingeschaltet, kommt die Netzgrenze fürs Sofortladen aus der Sicherung statt fest aus 24 kW.
- **Echtzeit**: das EMS meldet sich auf die drei Phasenströme an (`Inputs.watch`); ab 1 A unter der Grenze wird sofort
  gerechnet (höchstens alle 3 s), bei Überlast alle 5 s, sonst mit Schutz höchstens alle 30 s.
- **Live**: eigener Schalter «Schutz live», der Testmodus hat Vorrang. Ohne live wird nur protokolliert.
  Eine Wallbox, die das EMS nicht steuert, wird live direkt gestoppt (wie im bisherigen Flow).
- Auslöser **«Der Hausanschluss ist überlastet»** (`ems_fuse_overload`: Strom, Phase, Aktion, live) bei Überschreiten,
  Drosseln wegen Überlast und Abschalten (seit 0.9.4 nicht mehr bei vorbeugendem Drosseln unter der Grenze). Heute zeigt eine Zeile (höchste Phase, Grenze, Drosselung, Ausgeschaltetes), das Protokoll
  die Ereignisse.
- Übergang: solange der Schutz nicht live ist, bleibt der eigene Flow «Hausanschluss 40A ...» der Schutz. Beim
  Live-Schalten die entsprechenden Zweige im Flow ausschalten.

## Verbraucher mit Akku (11.11.2026)

- Jeder Verbraucher kann einen **Akku-Block** haben (keine eigene Kategorie): Ladestand von einem Gerät und Wert
  (`consumer.accu`), z. B. eBike an einer Steckdose. Werte 0 bis 1 werden zu Prozent.
- Ab **stopAt** (80 %) aus, auch während Auftrag oder Mindestlaufzeit; wieder frei erst unter **resumeBelow** (75 %).
- Unter **chargeBelow** (20 %) wird auch ohne Überschuss geladen, bis chargeBelow + 10 %.
- **maxRunMin** (240 min) am Stück: aus und gesperrt wie «voll» (Schutz bei ausfallendem Ladestand). Die Sperre endet
  unter resumeBelow, ohne lesbaren Ladestand nach 12 Stunden. 0 = ohne Höchstdauer.
- **Wer bekommt den Strom zuerst?** (`consumer.batteryFirstSoc`, nur Modus Überschuss; Auswahl «Dieses Gerät» = 0,
  «Zuerst die Hausbatterie» = Zahl, «Aufteilung wie bei der Wallbox» = leer): leer = gemeinsame Regel mit der
  Wallbox (Hartstopp und Rampe): von der Ladeleistung der Hausbatterie zählt derselbe Anteil wie bei der Wallbox als
  Überschuss (ohne Rampe alles; korrigiert 12.12.2026, vorher zählte nur der Netz-Export). Eine Zahl = eigene Grenze;
  darüber zählt die ganze Ladeleistung als Überschuss, der Verbraucher kommt also vor der Batterie (sinnvoll für
  kleine Verbraucher wie das eBike, z. B. 0).
- **«So läuft es»** (12.12.2026): zuunterst in jeder Verbraucher-Karte steht die eingestellte Regel in Worten
  (`summaryLines` in `settings/ems.js`), beim Ändern sofort nachgeführt. Ändert sich die Logik in
  `planner/consumer.js` oder `program.js`, muss diese Zusammenfassung mit angepasst werden.

## Solarprognose: echter Verlauf von Homey (12.11.2026)

- Quelle «Homey»: neben den Tagessummen (Flow-Tags) liest das EMS den Energie-Tagesbericht
  (`energy.getReportDay`, Feld `solarForecastMeasurePower`, Watt je Viertelstunde) für heute und morgen.
- Ist ein Verlauf da, wird er verwendet (mit Korrekturfaktor); sonst wie bisher die Tagessumme als Sonnenkurve.
  Den Bericht für morgen legt Homey an, sobald die Prognose vorliegt; vorher gilt für morgen die Kurve.
- `pv.daily.shape` sagt je Tag, ob der Verlauf von Homey (`homey`) oder die Kurve (`curve`) gilt.

## Batterie: Morgen überbrücken, Planung unter Einrichten (13.11.2026)

- **Morgen überbrücken** (`battery.bridge`, Standard an): greift die Solar-Grenze (`solarLimitKwh`), lädt der Planer
  trotzdem so viel, wie die teuren Reserve-Viertelstunden bis zum Moment brauchen, in dem die PV-Prognose den
  Morgenverbrauch deckt (`bridgeLoadKw`, Standard 1 kW). Untergrenze `floorSoc` (10 %), Wirkungsgrad 0.9. Geladen wird
  nur vor der Lücke und nur, wenn Ladepreis / 0.9 unter dem Durchschnitt der Lücke liegt. Grund im Protokoll:
  «Morgen überbrücken: 27 % bis Sonne (09:00)».
- Anlass: Wochentest 13.11. - 23 % Ladung um 06:00 bei 38.8 bis 43 Rp. von 07:00 bis 09:00, Netzladen wegen 24.6 kWh
  Sonne gesperrt (beide EMS gleich).
- **Planung** (Spitzenstunden = `reserveHours`, Ziel, Ladeleistung, Solar-Grenze, Überbrücken) steht unter Einrichten →
  Hausbatterie, nicht mehr in der Vergleichsansicht.
- Batterie-Protokoll: Wiederholungen (alle 10 min bei Laden/Halten) sind keine eigenen Einträge mehr.
- **Gelernter Hausverbrauch** (`lib/ems/LoadProfile.js`): bei jedem Wallbox-Lauf wird der Hausverbrauch (Hausverbrauch-
  Quelle) der lokalen Viertelstunde des Tages zugeordnet; Durchschnitt je Viertelstunde über die letzten 7 Tage
  (mindestens 3 Messungen je Viertelstunde und Tag). `battery.bridgeLoadMode` = `auto` (Standard) nimmt diese Werte,
  `fixed` den festen `bridgeLoadKw`. Ohne Messungen gilt der feste Wert.
- **Vorschau:** der Planer liefert `bridgeInfo` (Status charge/enough/unprofitable/nogap/nosun, Bedarf, vorhanden,
  Nachladen, Zeiten, verwendeter Verbrauch). Angezeigt unter Einrichten → Hausbatterie → Planung und im Ausblick unter
  der Batterie-Zeile.

## Batterie-Fahrplan und Franken-Auswertung (13.11.2026)

- **Fahrplan** (`lib/ems/planner/batterySchedule.js`, `battery.reserveMode = 'auto'`, neuer Standard): Ladung in die
  teuersten Viertelstunden bis zum nächsten Nachladen statt einer festen Anzahl Spitzenstunden. Bedarf je Viertelstunde
  = gelernter Hausverbrauch minus PV-Prognose (bis 36 h). Teure Viertelstunden der Reihe nach decken: zuerst Ladung und
  Solarüberschuss, sonst günstig aus dem Netz laden vor dem Zeitpunkt, an dem die Ladung ausgeht, wenn
  Ladepreis / Wirkungsgrad + verdrängter Solarstrom + Mindestspanne (3 Rp.) unter dem Preis liegt. Untergrenze `floorSoc`,
  Netzladen bis `targetSoc`, Leistung `chargePowerKw` je Viertelstunde; überflüssiges Netzladen wird gestrichen.
- Anlass (Wochentest 12./13.11.): «Halten» am Abend zu 35 Rp. für den Morgen zu 43 Rp., obwohl dazwischen zu 11.9 Rp.
  nachgeladen werden konnte. Der Fahrplan entlädt am Abend, lädt um 04:00 nach und deckt den Morgen.
- `reserveMode = 'fixed'`: bisheriger Planer (feste Spitzenstunden, Solar-Grenze, Morgen überbrücken).
- **Franken-Auswertung** (`lib/ems/DecisionLedger.js`): zwei virtuelle Batterien (dieses EMS, anderes EMS) und ein Haus
  ohne Batterie, mit echtem Hausverbrauch, Solarstrom, Preisen und Einspeisepreis; jeder Tag startet beim echten
  Ladestand, übrige Ladung zählt zum Tagesdurchschnitt. Anzeige in der Vergleichsansicht («Kosten der Entscheide»).
- **Kosten → untere Karte** (`renderShadow` in `settings/index.html`, Daten `GET /cost/shadow`) hat zwei Ansichten, je
  nachdem ob eine Batterie gemeldet ist (`hasBattery`, Zähler oder EMS-Batterie):
  - **Mit Batterie: «Was die Batterie gebracht hat».** Tabelle Tag / Ohne Batterie / Real / Gewinn und Summenzeile
    («Gewinn in N Tagen: CHF X, pro Tag CHF Y»). Ohne Batterie = gemessener Haushaltsrest zu den Preisen des Tages,
    Gewinn = Ohne Batterie minus Real. Das ist der ganze Gewinn gegenüber einem Haus ohne Batterie, nicht der
    Teilbetrag «Batterie-Nutzen durch den Tarif» (der rechnet gegen den Referenztarif). Gegenprobe mit Richards
    Daten (13 Tage, 5.–17.12.2026): Gewinn CHF 36.30, die Zählerrechnung der Batterie (Entladung minus Netz- und
    PV-Ladung zu Tagespreisen) ergibt CHF 36.65, also rund 1 % Abweichung. Optimum, «Fahrplan»,
    Effizienz und «Wert Netzl.» werden nicht mehr angezeigt. Berechnet und gespeichert werden sie weiter (Gerät:
    `battery_efficiency`, `grid_charge_value`, Tagesbericht-Token), sie sind eine Schnittstelle für eigene Flows.
  - **Ohne Batterie: «Was eine Batterie dir gebracht hätte (Rechenbeispiel)».** Eingabe «Gerechnet mit einer Batterie
    von [10] kWh und [5] kW» mit «Neu rechnen» (speichert `battery_params`; Wirkungsgrad und Ladebereich bleiben,
    Standard 90 % und 5–90 %). Tabelle Tag / Real (ohne Batterie) / Mit Batterie nur PV / Mit Batterie auch Netz /
    Potenzial (Real minus «auch Netz»), Summenzeile und Hinweis, dass es eine Schätzung mit perfekter Preisvoraussicht
    ist. Kein Batteriepreis, keine Amortisation. Die Grösse ändert die Zahl stark (Richards 13 Tage: 3 kWh / 3 kW
    CHF 10.93, 10 kWh / 5 kW CHF 25.51, 30 kWh / 10 kW CHF 40.71), darum ist sie einstellbar. Ob die Zahl für einen
    Haushalt ohne Batterie stimmt, ist nur mit Testdaten geprüft, nicht an einem echten Haushalt.
  - Die frühere Karte «Batterie (für die Schattenrechnung)» unter Einrichten ist entfernt.
- **Einrichten → App → Daten verwalten → «EMS-Protokolle und Auswertungen löschen»** (`POST /ems/reset-data`):
  löscht Vergleich (Batterie und Wallbox), Franken-Auswertung, Protokoll (Verbraucher, Batterie, Hausanschluss) und
  Plan-Verlauf, z. B. beim Go-live. Gelernter Hausverbrauch, Einstellungen und Aufträge bleiben. Kostendaten werden
  separat gelöscht (Tage im Zeitraum, Verbraucher, alles).

### Franken-Auswertung: Aufschlüsselung nach Situation (15.11.2026)

- `DecisionLedger` bucht die Kosten jedes Laufs zusätzlich nach **Situation**: Entscheid dieses EMS | Entscheid des anderen EMS | Preisstufe (unter 20, 20 bis 30, ab 30 Rp.). `summary().breakdown` liefert je Situation Stunden, Kosten beider virtueller Batterien (CHF), Netzbezug (kWh) und den Unterschied, geordnet nach dem grössten Nachteil dieses EMS.
- In der Vergleichsansicht unter «Kosten der Entscheide» als aufklappbare Tabelle «Wo der Unterschied entsteht». Positiver Unterschied = dieses EMS ist in der Situation teurer.
- **Gleiche Entscheide mit Unterschied** zeigen, was frühere Entscheide später kosten (zum Beispiel eine schon leere Batterie). Nicht enthalten ist die am Tagesende zum Tagesdurchschnitt verrechnete Restladung.
- Gesammelt **ab dem 15.11.2026**: frühere Tage haben nur Tagessummen, die einzelnen Entscheide wurden nicht gespeichert (keine Rückrechnung möglich). Die Aufschlüsselung wird je Tag gespeichert (höchstens 45 Tage) und mit «EMS-Protokolle und Auswertungen löschen» zurückgesetzt.

### Franken-Auswertung: eigenes Szenario und Eichung (15.11.2026)

Warum: Solange das andere EMS die echte Batterie steuert, sieht unser Planer deren Ladestand, die simulierte Batterie weicht aber davon ab (wir entladen, die echte hält). Unsere Entscheide waren so nicht konsistent zu dem Ladestand, den sie selbst erzeugt hätten, das andere EMS dagegen schon. Das benachteiligte uns im Vergleich. Und das Modell war nie gegen den echten Zähler geprüft.

- **Eigenes Szenario** (`cur.v`, `virtualSoc()`): der Runner lässt `decideBattery` zusätzlich auf dem Ladestand der **virtuellen Batterie** laufen (eigener Planer-Zustand `prevV`, eigenes Ziel `targetVSoc`). Der Entscheid geht als `mineV` in `DecisionLedger.step`. Gesendet wird weiterhin nur der echte Entscheid `mine`. Die Zeitfenster-Rechnung (`cur.w`, `_windowResult`) bewertet beide Batterien und das Haus ohne Batterie über dasselbe Fenster: Tagesanfang, oder der erste Lauf mit dem Szenario. Die Restladung zählt zum Durchschnittspreis des Fensters. Die Hauptzeile der Vergleichsansicht ist jetzt dieses Szenario, mit «Tage vorne: x von y». Die bisherige Rechnung (Entscheide auf dem echten Ladestand) steht aufklappbar darunter. Die Aufschlüsselung nach Situation verwendet das Szenario, sobald es läuft (beim Start des Szenarios wird sie neu begonnen).
- **Eichung** (`cur.cal`): Netzzähler (`gridW`: Bezug x Preis - Einspeisung x Einspeisepreis) gegen die simulierte Batterie des anderen EMS, in denselben Läufen, mit Bezug und Einspeisung in kWh und der mittleren Abweichung zwischen simuliertem und echtem Ladestand in Prozentpunkten. Die Kosten sind um den Unterschied der Restladung zum Durchschnittspreis bereinigt. Als Faustregel gilt das Modell bis etwa ±10 % Kostenabweichung als glaubwürdig (grün in der Ansicht). Das Haus misst auch Dinge, die das Modell nicht kennt (Wirkungsgrad, Wechselrichter-Grenzen), eine kleine Abweichung ist normal.
- **Batterie des anderen EMS am echten Ladestand verankert** (ab 15.11.2026, mittags): das andere EMS steuert die echte Batterie, ihr Ladestand ist also messbar. Die simulierte Batterie des anderen EMS wird bei jedem Lauf auf den echten Ladestand des letzten Laufs gesetzt (`cur.rE`), es wird nur ein Lauf simuliert. Vorher lief sie den ganzen Tag allein und driftete (16 Prozentpunkte nach 11 Stunden), weil wir nur Andis *Plan* lesen, die echte Batterie aber Leistungsgrenzen und Verluste hat. Die Ladestand-Abweichung der Eichung ist seither der Fehler eines einzelnen Laufs (Physik des Modells). Unser Szenario läuft weiter den ganzen Tag auf seinem eigenen Ladestand. Der Vergleich bleibt "gleiche Physik für beide" (beide simuliert); die echten Zählerkosten stehen in der Eichung daneben.
- **Beobachteter Entscheid statt Plan** (ab 16.11.2026): Der Plan-Entscheid des anderen EMS (hold/charge/normal) flackert und trifft sein Verhalten nur grob. In der Nacht vom 16.11. lud die echte Batterie 1.5 Stunden mit 5 kW aus dem Netz (49 auf 90 %), der Plan sagte nur in einzelnen Läufen «Laden». Das Modell bezahlte etwa 2 von 6 kWh, die Eichung wich um 4 kWh Netzbezug ab, und der Vergleich sah uns fälschlich 0.55 CHF hinten. Darum simuliert die Franken-Auswertung jetzt, was die echte Batterie tut (`DecisionLedger.observedMode`: lädt mehr als der Solarüberschuss erklärt = `charge`, entlädt oder lädt nur mit Überschuss = `normal`, steht trotz Netzbezug = `hold`; Schwelle 300 W). Fällt die Batterieleistung aus, gilt der Plan-Entscheid. Die Übereinstimmungs-Statistik (agree) verwendet weiter den Plan-Entscheid.
- **Kosten laut Zähler als Gegenprobe:** In der Vergleichstabelle steht neben dem Modell die Spalte «Anderes EMS (Zähler)» (`cal.realChf`, Restladung gleich bewertet) mit der Differenz dazu. Das sind die echten Kosten des anderen EMS; unser Szenario bleibt simuliert.
- Beides wird je Tag gespeichert (`days[day].v`, `days[day].cal`); ältere Tage haben diese Felder nicht und zählen nicht mit.

## Notstrom-Reserve (13.11.2026)

- **Zweck:** mindestens einen eingestellten Ladestand in der Hausbatterie behalten, zum Beispiel bei einer Sturmwarnung.
- **Keine Notstromversorgung:** Ob und wie lange das Haus bei einem Netzausfall versorgt wird, hängt von Wechselrichter, Batterie und der nötigen Insellösung ab. Die App erkennt einen Ausfall
  nicht. Ob eine Entladeleistung von 0 W («Halten») im Inselbetrieb noch gilt, ist nicht belegt und je Anlage verschieden. Der Hinweis steht in den Einstellungen, am Gerät und in den Flow-Karten.
- **Nur ein Minimum (Entscheid 1.1.2027):** Über der Reserve lädt, entlädt und spart die App wie ohne Reserve. Geprüft und verworfen: über der Reserve nie sperren (12 Rp. je Tag teurer, mittlerer
  Ladestand 48 statt 57 %). «Halten» zum Aufsparen gibt es also auch bei eingeschalteter Reserve.
- **Ab 0.9.8 (1.1.2027) eine untere Grenze:** Liegt der Ladestand beim Einschalten darunter, wird sofort bis zur Reserve geladen, egal zu welchem Preis. Danach gilt die normale Planung, mit der
  Reserve statt `floorSoc` als unterer Grenze (die höhere gilt). Der Puffer kommt nicht obendrauf: Planungs-Boden = der höhere Wert aus `floorSoc + bufferPct` und Reserve, nicht die Summe
  (Nachrechnung 18.12.–1.1. mit echten Preisen und Verbrauch: gleich tiefer Stand, 1 bis 6 Rp. je Tag günstiger). Liegt sie über dem Lade-Ziel, gilt sie auch dafür; 100 % heisst also «voll laden und halten».
  An der Reserve wird gehalten (Entladen 0 W, die Sonne lädt weiter). Die Batterie verliert dabei etwas (gemessen 0.3 bis 0.7 Prozentpunkte je Stunde); nachgeladen wird erst 5 Prozentpunkte
  darunter, höchstens ein Viertel der Reserve (`refill`). Im Rückblick über 16 Preistage lud der normale Plan vorher günstig auf, tiefster Stand 18 %. Wirkt in beiden Modi (`reserveMode` auto/fixed). Code:
  `decideBattery`, `backupSoc` in `lib/ems/planner/battery.js`. Ohne lesbaren Ladestand wird mit Reserve nicht entladen (halten, bis er wieder da ist); ein laufendes
  Nachladen endet an der Reserve und nicht erst am Ende der Viertelstunde; eine erhöhte Reserve zählt wie neu eingeschaltet (`prev.reserveSoc`). Vorher wurde auch weit über der Reserve gar nicht entladen; bei einer Sturmwarnung über Tage war das teuer.
- **Reserve des Batteriesystems mitführen (freiwillig):** Befehle `reserve.on` (Tag `target_soc` = Reserve in %) und `reserve.off` über `ems_command`. Gesendet wird nur bei einer Änderung
  (ein, aus, anderer Wert, Freigabe bei EMS aus oder Testmodus), nie als Wiederholung; gemerkt in `reserveSent`. War die Reserve nie ein, geht nichts raus. Bei «aus» legt der Flow den Wert
  fest, damit eine dauerhaft eingestellte Reserve am Gerät nicht verloren geht. Die App hält die Reserve unabhängig davon ein. Code: `EmsRunner._syncReserve`.
- **Nur per Klick oder Flow, nie automatisch.** Eigene Capability `ems_backup_reserve` (Schalter an der
  Geräte-Kachel), Flow-Aktion `ems_backup_reserve_set`, Flow-Bedingung `ems_backup_reserve_is_on`. Zusätzlich ein
  Schalter bei «Heute» im Abschnitt Hausbatterie. Die eigene Capability bekommt von Homey keine automatische
  Flow-Karte (wie schon bei `ems_charge_now`, siehe oben), darum die zwei eigenen Karten.
- Die Reserve (%) wird unter Einrichten → EMS → Hausbatterie → Planung eingestellt (`backupReserve.soc`, Standard
  20 %, bis 0.9.7 50 %) und bleibt beim Ein-/Ausschalten erhalten; das Speichern der Einrichtung rührt nur die Zahl an, nie den
  Schalter selbst (`EmsController.putConfig` mischt `battery.backupReserve` wie `battery.control` zusammen, statt es
  zu ersetzen).
- Geht über dieselbe Ausführung wie jeder andere Batterie-Modus (`_controlBattery`): live nur, wenn Testmodus aus
  und die Batteriesteuerung auf live steht; sonst nur simuliert und im Protokoll sichtbar.

## Verbraucher-Typ «Programm starten» (13.11.2026)

- **Für Geräte, die ihr Programm nach dem Start selbst zu Ende fahren** (Geschirrspüler, Waschmaschine, Tumbler) -
  ein einziger Start-Befehl statt Dauerschalten. `mode === 'program'`, reine Logik in
  `lib/ems/planner/program.js` (`decideProgram`), läuft in `EmsRunner._runProgram` statt `evaluateConsumer`
  (kein Ein/Aus, kein Akku-/Feuchte-Block).
- **Ablauf:** genug PV-Überschuss (`minSurplusW`, `startSustainS` am Stück) startet sofort, sonst zur **gewählten Startzeit** (siehe unten «Startzeit wählen»). `durationH` (Standard 3 h) bestimmt den Durchschnittspreis je Startzeit und die Abkühlpause; das Gerät managt seine Laufzeit selbst.
- **Fernbedienung-Capability (`remoteCapability`/`remoteOkValue`):** zwingende Voraussetzung bei manchen Geräten
  (z. B. Electrolux Geschirrspüler: ohne «Fernbedienung» auf `Enabled` kommt gar kein Befehl an). Blockiert den
  Start unabhängig von allem anderen, wenn gesetzt und nicht erfüllt. Ohne Auswahl keine Prüfung (Warnung in der
  Oberfläche).
- **Tür-Capability (optional):** gleiche Idee, offene Tür blockiert den Start.
- **Start-Capability/-Wert:** meist eine Enum-Capability (z. B. `dishwasher_execute_command` = `START`), gesetzt
  über `Actuators.program()` (einmaliger `setCapabilityValue`, kein Flow-Card-Aufruf nötig).
- Ersetzt den Advanced Flow «GWA an bei PV-Überschuss» (Geschirrspüler): PV-Überschuss-Trigger, Fernbedienung- und
  Türsicherung sowie der Preis-Fallback mit unseren eigenen «günstigster Block»-Karten waren dort schon vorhanden;
  neu ist, dass alles an einem Ort konfiguriert ist (feste Werte statt Push-Rückfragen für Programmdauer/Wartezeit,
  auf Wunsch).

## Programm starten: günstigster Block statt günstigster Viertelstunde (14.11.2026)

**Abgelöst am 13.12.2026** durch «Startzeit wählen» (unten); die Fensterregeln gelten nicht mehr.

- Der Preisfallback wählt den **günstigsten zusammenhängenden Block** von `durationH` Stunden (Durchschnittspreis). Vorher zählte nur die einzelne
  billigste Viertelstunde, das Programm lief dann womöglich in teuren Stunden weiter.
- Der **Start** des Blocks muss im Zeitfenster liegen (`windowFrom` bis `windowFrom` + `maxWaitH`), der Block darf über das Fensterende hinausreichen.
  Es zählen nur vollständige Blöcke (alle Viertelstunden mit Preis); ohne vollständigen Block heisst es «wartet auf PV-Überschuss oder Preise für das Zeitfenster»,
  die Frist bleibt das Sicherheitsnetz. Bei gleichem Durchschnitt gewinnt der frühere Block.
- Die Anzeige nennt den geplanten Block: «wartet auf PV-Überschuss oder den günstigsten Block (20:30-23:30, Ø 12.4 Rp.)». Gestartet wird, sobald der Blockanfang erreicht ist.
- **«Delayed Start» (zeitverzögerter Start an der Maschine):** Der alte Flow nutzt ihn nur als Schutz (nicht eingreifen, wenn jemand an der Maschine selbst einen
  verzögerten Start eingestellt hat). Das deckt die Status-Capability (nur bei «bereit» starten) ab: «Delayed Start» ist nicht «bereit», es wird nichts gesendet.
  Die App verschiebt den Start der Maschine nicht selbst.

## Programm starten: Automatik gilt für einen Lauf (14.11.2026)

Wartezeit und «frühestens ab» sind seit dem 13.12.2026 durch die gewählte Startzeit ersetzt; «ein Lauf» gilt weiter.

Ersetzt die früheren Regeln «Automatik bis Mitternacht» und «Zeitplan-Starts höchstens einmal pro Tag».

- **Ablauf wie beim alten Flow «GWA an bei PV Überschuss»:** Maschine beladen, Fernbedienung an, im Widget die **Automatik einschalten** (vorher die Wartezeit wählen).
  Die App startet **einmal** (bei PV-Überschuss, im günstigsten Block der Programmdauer oder spätestens am Ende der Wartezeit) und schaltet die Automatik danach **von selbst aus**.
  Für den nächsten Lauf schaltest du sie wieder ein: beliebig viele Läufe pro Tag.
- **Das Fenster beginnt beim Einschalten** (`st.armedAt`), nicht mehr fest um 18:00. «Preis-Start frühestens ab» (`windowFrom`, optional, Standard leer) schiebt den Beginn bei Bedarf nach hinten
  (mittags beladen, aber erst abends laufen lassen). PV-Überschuss startet unabhängig davon immer sofort.
- **Wartezeit im Widget:** Neben dem Automatik-Schalter steht eine Auswahl (1, 2, 4, 6, 8, 10, 12 h, Vorauswahl = «Standard-Wartezeit» des Geräts). Sie gilt ab dem Einschalten
  (`st.armWaitH`). Läuft die Automatik, zeigt das Widget «Start spätestens HH:MM».
- **Über Mitternacht:** Die Automatik wird nicht mehr um Mitternacht zurückgesetzt. Abends mit 8 h eingeschaltet, startet die Maschine zum Beispiel im günstigsten Block um 04:00.
- **Ende der Automatik:** nach jedem Start (auch dem manuellen mit «Starten», damit sie nach der Abkühlpause nicht ein zweites Mal startet) oder wenn die Wartezeit plus 1 Stunde Nachfrist ohne Start vorbei ist
  (zum Beispiel Maschine nie «bereit»). Im Log: «Automatik abgelaufen».
- Die **Abkühlpause** (Programmdauer) bleibt: Wer die Automatik direkt nach einem Start wieder einschaltet, wird bis zum Ende der Programmdauer gesperrt («kürzlich gestartet – wieder ab HH:MM möglich»).
- Nicht persistiert: ein Neustart der App schaltet die Automatik aus (Ausfallsicherheit).

## Programm starten: Status-Capability gegen Doppelstart (13.11.2026)

- Zusätzliches, **frei wählbares** Feld bei Verbraucher-Typ «Programm starten»: Status-Capability + welcher Wert
  «bereit/leer» bedeutet (wie Fernbedienung/Tür schon). Verhindert einen zweiten Start-Befehl, während das Gerät
  noch läuft - egal ob von Hand gestartet oder vom letzten automatischen Lauf. Sobald ein anderer Wert als «bereit»
  gelesen wird, gilt der Tag als «schon gestartet» (`st.programStartedAt`), bis Mitternacht.
- Bewusst **nicht** auf das Electrolux-Beispiel zugeschnitten (z. B. nicht fest auf `measure_applianceState` mit den
  Werten RUNNING/IDLE/... verdrahtet) - andere Nutzer haben andere Geräte und Capabilities; leer lassen, wenn das
  Gerät keinen Status dieser Art hat.
- Sofort-Start braucht keinen eigenen Flow/Knopf: wer die Fernbedienung ohnehin von Hand einschalten muss, kann dort
  auch gleich direkt am Gerät starten. Die Status-Capability sorgt dafür, dass unser EMS das merkt und nicht
  nochmals einen Befehl schickt.

## Hausanschluss-Schutz: eigener Aus-Flow je Gerät (13.11.2026)

- Jeder Geräte-Eintrag in der Abschalt-Liste hat jetzt ein aufklappbares «Wie ausschalten?»: **Automatisch**
  (wie bisher: Ein/Aus-Capability, sonst Thermostat-Modus auf «Aus» - mit Infotext, welche Capability erkannt
  wurde) oder **ein eigener Flow**. Für Geräte, die nicht einfach per Capability geschaltet werden können (z. B.
  ein Tuya-Gerät, das vorher neu verbunden werden muss) wählt man hier den passenden Aus-Flow statt eine
  Vermutung laufen zu lassen, die im Ernstfall nichts bewirkt.
- `lib/ems/planner/fuse.js` (`normalizeShed`): neues Feld `offFlow` je Geräte-Eintrag (`null` = automatisch).
  `Actuators.shed()` löst bei vorhandenem `offFlow` den Flow aus, sonst wie bisher.
- Bewusst **nicht** an die Verbraucher-Liste gekoppelt (kein Zwang, jedes Schalt-Gerät zuerst als Verbraucher
  anzulegen) - ein simples Sauna-Thermostat bleibt ohne Zusatzaufwand automatisch schaltbar, nur Geräte mit
  Sonderfall brauchen den Flow.

## Programm starten: Automatik ist eine eigene, bewusste Wahl (13.11.2026)

- **Sicherheitskorrektur:** «Fernbedienung an» heisst nur «Gerät ist bereit», nie «darf automatisch starten».
  Hintergrund: manche Geräte (z. B. Electrolux Geschirrspüler) verlangen «Fernbedienung» auch dann, wenn man ein
  spezielles Programm nur über die Hersteller-App auswählen will - ohne die Absicht, dass unser EMS daraufhin
  selbst losläuft. Würde unser EMS allein auf Fernbedienung/Tür/Status abstellen, könnte es ein Programm starten,
  das man nur zum Einstellen scharf gemacht hat.
- Deshalb zusätzliches, von Fernbedienung/Tür/Status **unabhängiges** Flag `st.programArmed` («Automatik»):
  Standard **aus**, jeden Tag um Mitternacht automatisch wieder aus (muss bewusst neu eingeschaltet werden), nicht
  persistiert (App-Neustart setzt ebenfalls zurück - Ausfallsicherheit vor Bequemlichkeit). Nur wenn Automatik an
  ist, darf die PV-/Preis-Logik (Schritte 5-7 in `decideProgram`) überhaupt laufen; Fernbedienung/Tür/Status
  werden weiterhin immer zuerst geprüft.
- Der **manuelle Start** (Widget-Knopf, `forceNow`) ist davon komplett unabhängig immer möglich, sobald die
  zwingenden Voraussetzungen am Gerät erfüllt sind - ein bewusster Klick ist ja schon die bewusste Wahl. Er prüft
  die Automatik nicht und setzt sie auch nicht.
- Bedienung: `EmsRunner.setProgramArmed(id, on)` / `EmsController.setProgramArmed(id, on)`, im Widget
  «Verbraucher» als Schalter neben dem Start-Knopf (`POST /arm`, `widgets/consumers/`). `decideProgram` liefert bei
  ausgeschalteter Automatik `blocked: 'armed'` - das Widget sperrt den Start-Knopf dafür **nicht** (nur bei
  `state`/`door`/`remote`), sonst wäre der manuelle Start blockiert, obwohl er es laut `decideProgram` nicht ist.

## Widget «Verbraucher» (13.11.2026)

- Drittes Widget (`widgets/consumers/`, neben «Energieplan» und «Hausanschluss»): listet E-Auto/Wallbox (sofern
  konfiguriert, mit SoC/Status/Ladefenster) und alle aktivierten Verbraucher mit Status; beim Typ «Programm
  starten» zusätzlich «Jetzt starten» und der Automatik-Schalter. Bewusst kein eigenes E-Auto-Widget (Homey
  erlaubt maximal 8 Widgets pro Dashboard).
- Daten über `WidgetData.consumersWidget()`, API-Routen `getConsumers`/`postStart`/`postArm`.

## Widget «Protokoll» (07.12.2026, 0.3.2)

- Siebtes Widget (`widgets/protocol/`): das Protokoll aus den Einstellungen («Heute») als Liste auf dem Dashboard, nach Tagen gruppiert
  (heute, gestern, Datum), neueste zuerst: Uhrzeit, Symbol, Aktion, Grund. Zuerst 12 Einträge, «Mehr anzeigen» bis 60.
- **Filter:** Alle, E-Auto/Wallbox, Batterie, Verbraucher, Warmwasser, Hausanschluss, Sonne (Nachführung der Prognose, nur mit Einträgen; nur eingerichtete Bereiche oder solche mit Einträgen),
  dazu «nur Schaltungen» und bei Verbraucher die Wahl des Geräts. Die Einstellung «Beginnen mit» pro Widget legt den Startfilter fest
  (zwei Widgets mit verschiedenem Startfilter sind möglich); die Chips schalten danach nur in dieser Ansicht um.
- **Daten:** `WidgetData.protocolWidget()` führt die Ereignisse zusammen (`consumerEvents`, `batteryEvents`, `hwEvents`, `fuseEvents`,
  Wallbox-`ShadowLog`), je Bereich die neuesten 40 (rund 17 kB beim Live-Stand). Die Zeilen tragen nur Kennungen (`code`, z. B. `bat.hold`,
  `fuse.shed`) und Werte, das Widget beschriftet sie aus `locales/*.json` (`protocolWidget.ev.*`, vier Sprachen). Der Grund kommt wie in den
  Einstellungen von der Planung. Gleiche Regeln wie dort: Wiederholungen der Batterie und Wechsel zwischen Warte-Zuständen der Wallbox sind keine
  eigenen Einträge. Der Protokoll-Code der Einstellungen (`settings/ems.js`, `protocolHtml`) bleibt unverändert, die Logik steht also zweimal da.
- **Wallbox ohne Auto (07.12.2026):** Wartezustände (`idle`, `holding`, `battery_priority`) stehen nur im Protokoll, wenn ein Auto angesteckt war.
  `ShadowLog` speichert dafür `connected` je Eintrag; Einträge ohne Angabe (älter als diese Änderung) zählen als «ohne Auto». Fehler und Laden
  (`solar_ev`, `instant_ev`) stehen immer. Die Regel gilt im Widget (`WidgetData.protocolWidget`) und in den Einstellungen (`protocolHtml`).
  Der Stand für «Schaltung» (`cmd`) wird über ausgeblendete Wechsel hinweg nachgeführt.
- Im Testmodus steht der Chip «Testmodus» und der Hinweis, dass alle Einträge simuliert sind; sonst trägt nur ein nicht live gesendeter
  Eintrag «(simuliert)». API-Route `getProtocol`, Aktualisierung alle 30 s.
- **Umschalten und Fehler (ab 0.9.9, 02.01.2027):** `lib/ems/SwitchLog.js` (Schlüssel `switchEvents`, höchstens 100) hält fest, was kein Entscheid der
  Planung ist: `sw.*` = Schalter von Hand oder per Flow (EMS, Testmodus, «Befehle senden», Lademodus, Ziel, Wochenplan, Ferien, Notstrom-Reserve, Pause, Steuerung eines Bereichs),
  `sent.*` = Befehl zur Notstrom-Reserve, `fail.*` = fehlgeschlagener Befehl. Die Schalter kommen aus dem Vergleich der Konfiguration vor und nach
  `putConfig`/`setLive` (`diffConfig`), nur echte Änderungen. Ob ein Mensch oder ein Flow umgeschaltet hat, weiss die App nicht.
  - Ein fehlgeschlagener Verbraucher-Befehl ist kein `consumerEvent` mehr und löst «Verbraucher geschaltet» nicht aus.
  - «Fehlgeschlagen» heisst: Der Auslöser oder das Schreiben der Capability scheiterte. Scheitert erst eine Karte im Flow des Nutzers, erfährt die App das nicht.
  - Derselbe Fehler nochmals zählt den offenen Eintrag hoch (`n`, `last`), bis der Befehl klappt. Bei der Anzeige fasst `mergeErrors` zusätzlich gleiche
    Fehlerzeilen hintereinander zusammen (gleicher Bereich bzw. Gerät, gleicher Tag).
  - Texte stehen einmal in `SwitchLog.js` (vier Sprachen) und kommen fertig zum Widget und zu den Einstellungen.
  - Knopf «mit Fehlern / nur Fehler / ohne Fehler» in Widget und Einstellungen, sichtbar sobald es Fehler gibt; Startwert im Widget über die Einstellung «Fehler».
- **Gescheiterte Befehle (ab 0.9.9, nach Prüfung durch einen Subagenten):** Zustand, Protokoll, Auslöser und Anzeige folgen dem, was wirklich draussen ist.
  - Wallbox: Scheitert `set`, sendet `_withSetRetry` nochmals (`_setFail`, `_openSet`), nur mit erreichbarer Wallbox und ladendem Auto:
    - Hausanschluss überlastet und Strom gedrosselt: in jedem Lauf, bis die Grenze eingehalten ist, ohne aus der Ladeleistung zu schätzen, ob der
      Befehl ankam (ein einphasiges Auto zieht auch mit zu hohem Strom weniger, als die Planung für drei Phasen rechnet).
    - Sonst nach 1, 2 und dann alle 5 Minuten, solange die Wallbox mehr oder weniger zieht als geplant.
    - Mehr Strom nur mit lesbarem Zähler und genug Überschuss, sonst rechnet die Planung wieder mit dem bestätigten Strom (`_setOk`). Wirkt der
      höhere Strom verspätet doch noch, wird der tiefere gesendet.
    - Zwei Minuten nach dem Befehl auf dem geplanten Wert: er kam doch an. Lag die Leistung schon beim Senden dort (`blind`, das Auto zog von sich
      aus so wenig), bleibt der Fehler vorgemerkt und wird nachgeholt, sobald die Leistung abweicht;
      stand sie danach zwei Minuten auf dem geplanten Wert (`seen`), nur noch, wenn die Wallbox mehr zieht.
    - Zieht das Auto weniger als geplant, folgen nach fünf Wiederholungen nur noch Versuche alle 30 Minuten.
    - Bei Überlast wartet die App nur 10 statt 30 s auf die Wallbox (`CHARGER_OVER_TIMEOUT_MS`), damit das Abschalten der anderen Geräte
      nicht aufgehalten wird. Braucht der Flow länger, zählt der Befehl als gescheitert und wird wiederholt (gleicher Wert, schadet nicht).
    Ein gelungenes `start` zählt schon als selbst geführtes Laden (`chargerSent`).
  - SG-Ready und Warmwasser-Programm: `_hwResult` schreibt Protokoll und Anzeige erst nach der Ausgabe; `planned` ist der gewünschte Zustand.
    `_sgStillOn` gibt auch frei, wenn nur die Ausgabe hängt. `dhwOut` und `sgOut` merken die letzte echte Ausgabe
    über einen Neustart; das Warmwasser wird nur live und höchstens 24 h später nachgeholt. Ein nicht lösbares Relais sperrt das Programm höchstens 30 Minuten.
    Solange es hängt, gilt der erhöhte Soll der Wärmepumpe nie als normaler Soll, auch bei ausgeschaltetem Modul.
    Ist das Modul aus, folgen weitere Versuche nur noch alle 5, nach einer Stunde alle 30 Minuten und enden nach einem Tag (`_sgOffRetry`, `sgOff`).
    Im Testmodus oder ohne «Befehle senden» geht nichts raus; das Relais wird gelöst, sobald wieder echt geschaltet wird. Nach einem Tag
    lernt das Warmwasser den normalen Soll trotzdem wieder.
    Was `_sgReadyRelay`/`_sgReadyFlowState` im Testmodus merken, zählt live nicht (`_sgMemLive` in `_sgOutput`).
    `sgOut` ist der einzige Merker dafür, ob die Wärmepumpe noch auf Empfehlung oder Zwang steht (`_sgStillOn`): «boost»/«forced» steht schon vor dem
    Senden drin, «off» erst nach dem gelungenen Befehl, der Testmodus ändert ihn nie.
    Ein gescheiterter Befehl kann trotzdem angekommen sein: der Zustand des Relais gilt als unbekannt, der nächste wird in jedem Fall gesendet.
    Zwangs-Relais: `_sgForceMaybe` merkt, dass es an sein könnte. Es geht dann immer vor der Empfehlung aus, auch wenn «Zwang erlaubt» inzwischen
    ausgeschaltet ist: allein geschlossen wäre es die EVU-Sperre (1:0). Gibt es das Gerät nicht mehr, meldet `refCheck` den Verweis
    (bei ausgeschaltetem Modul, solange `sgOut` «forced» ist); nach «Verweis entfernen» geht auch die Empfehlung aus.
    Ein «ein» an ein Gerät, das es laut Homey nicht gibt, zählt nicht als angekommen (`notFound`, `_sgGone`).
  - Warmwasser-Soll: Nicht gesendete Versuche zählen nicht, der selbst geschriebene Wert wird nie zum normalen Soll. Nach Fehlern gilt ein
    anderer Wert als von Hand gestellt und bleibt.
  - Verbraucher: Läuft ein Gerät bis 5 Minuten nach einem gescheiterten «ein» (`onTriedAt`), gehört es der App. Meldet es sich
    nach einer Minute noch als aus, kam der Befehl nicht an: späteres Einschalten gilt als von Hand.
  - Freigabe: `releasePending` wird vor dem Senden gespeichert. `first` = noch kein Versuch beendet, dann wird beim Start sofort
    freigegeben, vor dem ersten Lauf (im Testmodus löscht der die Merker). Sind die Einstellungen
    noch live (EMS-Gerät gelöscht), kommt der Versuch später, ebenfalls nur nach den Merkern (`untried`).
  - Batterie-Fehler stehen als Serie in `switchEvents` (`fail.battery_*`), nicht mehr in `batteryEvents`.
- Tests: `test/widgets-protocol.test.js` (Datenfunktion, Seite mit Klicks, Texte in vier Sprachen), `test/ems-switch-log.test.js`, `test/ems-command-failures.test.js`.

## Programm starten: Abkühlpause statt Tages-Limit (13.11.2026)

- **Korrektur:** Richard will z. B. den Geschirrspüler auch mehrmals am Tag automatisch starten können - "heute
  schon gestartet" als Tages-Sperre war falsch. `decideProgram` kennt jetzt statt des Tages-Limits eine
  **Abkühlpause**: kein neuer automatischer Start, solange weniger als `durationH` seit dem letzten Start vergangen
  sind (neuer `blocked: 'cooldown'`, Grund inkl. Uhrzeit "wieder ab HH:MM möglich"). Nach Ablauf der Pause läuft
  die normale Logik (PV-Überschuss/Preisfenster) wie gewohnt wieder, beliebig oft am selben Tag.
  `st.programStartedAt` ist jetzt "zuletzt gestartet", nicht mehr "heute schon gestartet", und wird beim
  Tageswechsel nicht mehr zurückgesetzt (die Abkühlpause löst sich von selbst auf, braucht keinen Tagesbezug).
- Reihenfolge angepasst: Status-/Fernbedienung-/Tür-Gates (echte, live geprüfte Voraussetzungen am Gerät) kommen
  jetzt **vor** der Abkühlpause - eine konkrete Gerätemeldung ("läuft noch") ist informativer als unser eigener
  Cooldown, wenn beides gleichzeitig zutrifft. `forceNow` (manueller Start) überspringt weiterhin nur die
  Abkühlpause und die Automatik, nie die echten Geräte-Voraussetzungen.
- Die generische "nicht erreichbar"-Sperre (Homey meldet ein Gerät als nicht verfügbar) greift bei `mode:'program'`
  nicht mehr: Cloud-Geräte (z. B. ein per Hersteller-App gesteuerter Geschirrspüler) melden sich oft als "nicht
  verfügbar", solange sie nicht aktiv senden - normal, kein Fehler. `decideProgram` behandelt fehlende
  Capability-Werte ohnehin selbst als "unbekannt"; ohne diese Korrektur blieb die Automatik (und ihr Schalter im
  Widget) unsichtbar/nicht schaltbar, sobald das Gerät gerade offline war.

## Hausanschluss-Schutz: auch die Wallbox kann einen eigenen Aus-Flow bekommen (13.11.2026)

- Die Wallbox hatte in der Abschalt-Liste bisher kein «Wie ausschalten?» - sie wird ja normalerweise direkt über
  den Stopp-Befehl der Wallbox abgeschaltet, keine Capability-Erkennung nötig. Jetzt bekommt sie trotzdem dasselbe
  aufklappbare Feld wie die übrigen Einträge: als Dokumentation («Automatisch: Ladevorgang wird gestoppt.») und als
  Option für einen eigenen Aus-Flow, falls eine Wallbox das nicht sauber unterstützt oder Richard etwas Eigenes
  braucht. `lib/ems/planner/fuse.js` (`normalizeShed`): `offFlow` jetzt auch bei `kind:'charger'` möglich;
  `EmsRunner` löst ihn über `Actuators.shed(null, { offFlow })` aus (dieselbe Methode wie bei den Geräte-Einträgen,
  ohne Geräte-Id, da die Wallbox über ihren Flow läuft, nicht über eine Capability).

## SG-Ready-Steuerung für Boiler/Wärmepumpe (14.11.2026)

- Eigenes EMS-Modul (`cfg.sgready`, wie Batterie/Hausanschluss), nicht in der Verbraucher-Liste: zwei Relais und drei
  Zustände statt Ein/Aus. Reine Logik in `lib/ems/planner/sgready.js` (`decideSgReady`), Ausführung in
  `EmsRunner._runSgReady` (im schnellen Lauf, `tickCharger`). Einstellungen: «Einrichten» → «Boiler / Wärmepumpe (SG-Ready)».
- Zustände: `off` (0:0 Normalbetrieb), `boost` (0:1 Einschaltempfehlung), `forced` (1:1, nur wenn erlaubt, Standard aus).
  Zwei Relais-Referenzen (Gerät + Capability, frei wählbar, nicht auf «Eingang 1/2» festgelegt): `recommendRelay`
  (an bei `boost` und `forced`) und `forceRelay` (nur bei `forced`). Relais werden nur bei einem Wechsel geschrieben.
- Start (aus `off`): Trigger A = Solarleistung (oder Netzeinspeisung, `basis`) ≥ `minSolarW` und, falls Hausakku
  vorhanden, SoC ≥ `minSoc`, nur vor `windowTo`; Trigger B = aktueller Preis ≤ `maxPriceRp`, unabhängig von `windowTo`.
  Erst nach `startDelayMin` am Stück; springt der SoC frisch über die Schwelle bei schon reichender Leistung, sofort.
- Danach `minRunMin` fest verriegelt; nur Zieltemperatur (`targetTemp`) oder eine nicht freigegebene Betriebsart beenden sofort (aus jeder Phase).
  Nach der Mindestlaufzeit hält `boost` mit SoC-Hysterese; fehlen die Bedingungen `stopDelayMin`, zurück auf `off`,
  dann `cooldownMin` Abkühlpause. Eskalation zu `forced` und Rückfall nutzen `startDelayMin`/`stopDelayMin`.
- Standard `live: false` und Testmodus hat Vorrang: ohne beides wird nur simuliert. Der bisherige Flow
  («WW Bereitung dynamisch») läuft parallel weiter, bis Richard ihn abschaltet. Der Zustand wird gespeichert
  (`sgReadyState`), damit Mindestlaufzeit/Abkühlpause einen App-Neustart überstehen.
- **Betriebsart statt Ferienmodus:** `modeId`/`modeCapability`/`modeOkValue` - gesteuert wird nur, wenn die Betriebsart der
  Wärmepumpe den freigegebenen Wert hat (z. B. «Automatik»); anderer oder nicht lesbarer Wert = nicht steuern. Ohne Gerät keine Prüfung.
  Hintergrund: Wärmepumpen-ISG ignoriert SG-Ready-Befehle im Komfortbetrieb (nur Warmwasser-/Automatikbetrieb), siehe evcc-Doku.
- **Ausgabe (`output`):** `relays` = zwei Relais (z. B. zwei Schaltaktoren an EIN1/EIN2: 0:0 beide aus, 0:1 Relais 1 an, 1:1 beide an) oder
  `flows` = je Zustand ein Flow (`flowNormal`/`flowBoost`/`flowForced`, z. B. Modbus-Register der ISG schreiben). Nur beim Wechsel.
  Der SG-Ready-Standard kennt vier Zustände (1:0 EVU-Sperre, 0:0 Normal, 0:1 Empfehlung, 1:1 Anlaufbefehl); die Sperre wird nicht genutzt.
- Einstellungen mit kurzen Erklärtexten unter «Einrichten», direkt unter den Verbrauchern (vor dem Hausanschluss-Schutz).
- **Mindest-Temperatur je Auslöser (14.11.2026):** `priceBelowTemp` (Standard 50 °C) und optional `pvBelowTemp` (Standard 0 = aus): gestartet
  wird nur, wenn «WW IST» darunter liegt. Gilt nur für den Start, nicht fürs Halten (die Temperatur steigt ja beim Heizen). Ohne Messwert
  blockiert das den Preis-Start (kostet Geld), nicht den Sonnen-Start (gratis).
- **PV-Prognose beim Preis-Start:** `priceSkipPv` (Standard an) + `priceSkipPvKwh` (6 kWh): Preis-Start wird übersprungen, solange der Rest der
  heutigen PV-Prognose mindestens so hoch ist und der Sonnen-Start noch offen ist (vor `windowTo`). Prognose unbekannt = kein Überspringen.
- **Widget «Verbraucher»:** zeigt den SG-Ready-Block (Zustand, Warmwasser-Temperatur, Grund, «bis HH:MM» bei Mindestlaufzeit/Abkühlpause,
  Testmodus-Chip) unter dem E-Auto, nur wenn die Steuerung eingeschaltet ist.
- **Preis-Start als Warmwasser-Programm (14.11.2026):** `priceAction: 'dhw'` startet beim reinen Preis-Auslöser statt SG-Ready nur das
  Warmwasser-Programm der Wärmepumpe (Zustand `dhw`: SG-Ready-Relais/-Flows bleiben auf Normal). Gesetzt per Flow (`dhwFlowOn`/`dhwFlowOff`,
  z. B. Modbus-Betriebsart) oder per Capability einer App (`dhwDevice`: Gerät, Capability, Wert ein/aus; `true`/`false` als Text für Schalter).
  Zurück auf Normal beim Ende, aber nur, wenn die Steuerung das Programm selbst gestartet hat (auch nach einem App-Neustart mitten im Programm).
  SG-Ready und das Programm schliessen sich gegenseitig aus (siehe unten). Das Programm hält nur per Preis.
- Standard für beide Mindest-Temperaturen (`priceBelowTemp`, `pvBelowTemp`): 45 °C (0 = keine Prüfung).

## Programm starten: Korrekturen aus den Live-Daten (14.11.2026)

- Die Zeitplan-Auslöser (Frist am Fensterende, günstigste Viertelstunde) starten höchstens **einmal pro Tag**. Mit der Abkühlpause statt
  Tages-Limit hätte sonst nach der Frist jedes Mal nach Ablauf der Pause ein weiterer Start gedroht. Nur PV-Überschuss darf mehrmals auslösen.
- «Läuft» (`isOn`) gilt nur innerhalb der üblichen Programmdauer; vorher blieb ein einmal gestartetes Gerät in der Planansicht für immer «an».

## Erklärtexte hinter einem ⓘ (14.11.2026)

- Kurze Erklärungen (ein Satz) stehen eingeklappt hinter einem ⓘ neben der Beschriftung; ein Klick klappt sie auf. Die Texte stehen in `S.tips`
  (`settings/ems.js`), der Schlüssel ist die Feld-Id ohne `rowN-`/`ems-`; `field()`/`check()` hängen sie automatisch an. Selbsterklärende Felder
  (Name, Gerät) haben keinen Text. Neue Felder: einfach einen Eintrag in `S.tips` (DE und EN) ergänzen.
- Die SG-Ready-Erklärungen sind auf dasselbe Muster umgestellt (vorher dauerhaft sichtbare Absätze).
- **Zustand von der Wärmepumpe übernehmen (14.11.2026):** `feedbackId`/`feedbackCapability` (z. B. «SG-Ready-Zustand» der Wärmepumpe, Wert «2 NORMAL»).
  Gelesen wird die Standardnummer 1 bis 4 (1 EVU-Sperre, 2 Normal, 3 Empfehlung, 4 Anlaufbefehl, `parseSgReadyState`), sonst Stichworte. Der gemeldete Wert
  steht im Widget («Wärmepumpe meldet: …»). Weicht er nach 5 Minuten Einschwingzeit vom gewollten Zustand ab, oder meldet sie EVU-Sperre, warnt das Widget
  («Weicht ab!») und ein Logeintrag entsteht. Nur live. Leer = nur der eigene Zustand.

## Warmwasser-Programm bei günstigem Preis als eigenes Modul (14.11.2026)

- Der Preis-Auslöser ist aus SG-Ready herausgenommen: **SG-Ready** (`cfg.sgready`) steuert nur noch Sonne/Akku (Relais oder Flows, Zustände 0:0/0:1/1:1),
  der Preis hat einen eigenen Bereich **«Warmwasser-Programm bei günstigem Preis»** (`cfg.dhw`, `lib/ems/planner/dhw.js`), unabhängig ein- und ausschaltbar.
- Das Modul nutzt dieselbe Zustandsmaschine (`decideSgReady` mit `dhwToSgCfg`: ohne Sonnen-Auslöser, mit Preis-Auslöser, Zustand `dhw`) und eigenen
  gespeicherten Zustand (`dhwState`): Höchstpreis, «nur starten unter Warmwasser» (Standard 45 °C), «nicht starten, wenn die Sonne reicht» (Rest-Prognose
  ab 6 kWh, nur bis zu einer eigenen Uhrzeit), Zieltemperatur, Betriebsart, Einschaltverzögerung, Mindestlaufzeit, Ausschaltverzögerung, Abkühlpause.
- Ein/aus per Flow (`flowOn`/`flowOff`, z. B. Modbus-Betriebsart) oder Capability einer App (`device`); «zurück auf Normal» nur, wenn das Modul das
  Programm selbst gestartet hat. **Gegenseitig ausschliessend:** läuft SG-Ready (Boost/Zwang), startet das Programm nicht; läuft das Programm, startet SG-Ready nicht (`externalBlock`, auch bei Start von Hand). Wer zuerst läuft, behält den Lauf; kommt die Sonne während des Programms, wartet SG-Ready bis zu dessen Ende.
- SG-Ready kennt keinen Preis-Auslöser mehr (23.11.2026): `normalizeConfig` setzt `usePrice: false` und `priceAction: 'sgready'` (ein alter gespeicherter Wert fällt beim Normalisieren weg), der Runner erzwingt es zusätzlich, und die Einstellungen zeigen keine Preis-Felder. Der Preis-Code in `sgready.js` bleibt, weil das Warmwasser-Programm ihn über `dhwToSgCfg` nutzt. Im Verbraucher-Widget gibt es einen eigenen Block.
- **Günstigste Stunden statt festem Preis (14.11.2026):** das Warmwasser-Programm startet, wenn die aktuelle Viertelstunde zu den `cheapHours` (Standard 2 h,
  Viertelstunden-Raster) günstigsten des **lokalen Tages** gehört (`cheapestOfDay` in `dhw.js`; nicht zwingend zusammenhängend, Zeiträume werden zusammengefasst;
  ohne die Preise des Tages kein Start). Die Einstellungen zeigen eine Vorschau für heute und morgen (`shadow.dhwPrices`, dieselbe Auswahl clientseitig, ändert sich
  sofort beim Anpassen der Stunden). Hält das Programm per Preis, solange die Viertelstunde zu den günstigsten gehört. Im Planner ersetzt `priceCheap`
  (true/false) den Preisvergleich; SG-Ready selbst braucht das nicht.
- **Flow-Karten (14.11.2026):** Auslöser «Der SG-Ready-Zustand hat gewechselt» (Token `state` normal/boost/forced, `status`) und «Das Warmwasser-Programm wurde gestartet
  oder beendet» (Token `running`, `status`), Bedingungen «SG-Ready-Zustand ist ...» und «Das Warmwasser-Programm läuft». Ausgelöst nur bei echtem Wechsel (nicht beim ersten
  beobachteten Zustand, nicht beim Ein-/Ausschalten des Moduls), auch im Testmodus.

## Was die Wärmepumpe beim Warmwasser selbst macht (14.11.2026)

Quellen: Bedienungsanleitung und Montageanleitung LWZ 5-8 CS Premium / LWZ 5 S Plus / LWZ 5-8 (C)S Trend / LWZ 5 S Smart (Hersteller-Handbuch, Kap. 4.2 Betriebsarten, 7.3 Warmwasser, 7.10.1).

- **Sie schaltet selbst ab:** Warmwasserbereitung **ein bei WW-Soll minus Hysterese, aus bei WW-Soll plus Hysterese** (Parameter «Hysterese», `MENÜ/WARMWASSER/PARAMETER, P32`).
  Ein von uns fest eingestelltes Ziel über dem WW-Soll (z. B. 56 bei Soll 48) wird darum nie erreicht. Neu: Zieltemperatur **aus der Wärmepumpe** (`targetSource: 'device'`,
  Gerät + Capability des WW-Soll, Ende bei **Soll plus Hysterese minus Toleranz**, Standard Toleranz 1 K; die Hysterese P32 ist per Modbus nicht lesbar und optional von Hand einzutragen, Standard 0); nicht lesbar -> das feste Ersatz-Ziel. Für SG-Ready und das Warmwasser-Programm einstellbar.
- **Verdichter schafft ca. 50 °C:** darüber (und schon ab Tag-Soll über 45 °C, falls der Verdichter es nicht schafft) schaltet die **elektrische Nacherwärmung (Heizstab)** zu
  (nach «Zeitsperre NE» P33 oder sofort unter «Temp.-Freigabe NE» P34; «WW-Eco» P89 senkt den Soll automatisch). Darum Standard-Ziel des Warmwasser-Programms **50 °C** (SG-Ready bleibt 56).
- **Betriebsart «Warmwasserbetrieb» (DHW MODE):** nur Warmwasser, **Heizung aus (nur Frostschutz)**; es gilt der WW-Tag-Sollwert nur in den Schaltzeiten des WW-Programms, sonst der Nacht-Sollwert
  (Bedienungsanleitung 4.2.5 / «WW-Programm»). Folgen: (1) nach dem Programm **muss es zurück auf Automatik** - neu eine **Höchstdauer** (Standard 180 min) als Sicherheitsgrenze;
  (2) die **Betriebsart-Prüfung** erlaubt während des Programms zusätzlich den Programm-Wert (`modeProgramValue`, z. B. WARMWASSER), sonst bricht unser eigenes Umschalten sofort ab;
  (3) die Schaltzeiten des WW-Programms sollten die günstigen Stunden abdecken.
- Nicht in den Anleitungen gefunden: eine einmalige «Sofort-Warmwasser»-Funktion und die SG-Ready-Anhebung (steht in der ISG-Dokumentation, nicht im LWZ-Handbuch).

### Start von Hand (Widget-Knopf und Flow-Aktion)

Das Warmwasser-Programm («Warmwasser jetzt bereiten») lässt sich von Hand starten: im Widget «Verbraucher» (nur bei eingeschaltetem, nicht
pausiertem und gerade nicht laufendem Modul und nur, wenn das Warmwasser unter «Nur starten unter» liegt, wie beim automatischen Start; 0 oder
kein Messwert: immer) oder per Flow-Aktion «Warmwasser-Programm jetzt starten». SG-Ready hat im Widget bewusst **keinen** Knopf (die Empfehlung ist
für Überschuss gedacht); von Hand geht es mit der Flow-Aktion «Boiler / Wärmepumpe jetzt aufheizen (SG-Ready)». Die Flow-Aktionen kennen die
Grenze «Nur starten unter» nicht.
Der Pfeil «Warmwasser x °C → Ziel» erscheint im Widget nur, während der Lauf läuft.

- Startet sofort: ohne Sonne, Preis oder Einschaltverzögerung und auch mitten in der Abkühlpause.
- Hält, bis die Zieltemperatur erreicht ist oder die Höchstdauer abläuft (ohne eigene Einstellung 180 Min.). Ist das Ziel schon erreicht, passiert nichts.
- Der Pause-Schalter (Widget) beendet den Lauf jederzeit und sperrt neue Starts.
- Im Testmodus wird nur simuliert (Chip «Testmodus»), geschaltet wird erst live.

### Warmwasser-Programm: WW-Soll statt Betriebsart (Wärmepumpe)

Geprüft am Hersteller-Handbuch und am ISG-Modbus-Dokument: Die Betriebsart «Warmwasser» (Register 1001 = 5) heizt **nur innerhalb der WW-Schaltzeiten**
der Wärmepumpe und schaltet die Heizung ab, sie erzwingt keinen Lauf. Der übliche Weg ist der **WW-Soll Tag (Register 1012)**: Die Wärmepumpe
startet bei Soll minus Hysterese und stoppt bei Soll plus Hysterese. Darum steuern die mitgelieferten Flows «WP WW-Soll: Programm ein (extern)»
(1012 = 52 °C) und «WP WW-Soll: zurück auf Normal (extern)» (1012 = Variable `WW_Dyn_WW-CONSTSOLLTAG`, nur wenn grösser als 150) das Programm.

- Das **Ziel** («Aus der Wärmepumpe») rechnet mit dem WW-Soll **vor** dem Programm (Basis), weil der Flow den Soll während des Laufs erhöht.
  Nach dem Ende wird der gemeldete Soll 30 Minuten lang nicht übernommen (das Gerät meldet den zurückgesetzten Wert verzögert).
- Die Betriebsart-Flows («WP Betriebsart: …», je ein Flow pro Betriebsart) bleiben für andere Zwecke erhalten.
- Wird ein Modul **während eines Laufs ausgeschaltet**, beendet die App den Lauf sauber (Relais aus bzw. «zurück auf Normal»-Flow).
- Selten gebrauchte Felder (Verzögerungen, Betriebsart-Prüfung, Rückmeldung, Zwangsladung) stehen in den Einstellungen unter «Erweitert».
- Fernbedienung und Tür der Programm-Verbraucher werden ohne Beachtung der Gross-/Kleinschreibung verglichen.

### Warmwasser verzögern (PV zuerst), Option im Warmwasser-Programm

Idee: Die Wärmepumpe soll das Warmwasser **nur einmal** und mit Solarstrom (oder im günstigen Block) aufheizen, statt am Morgen mit Netzstrom
kurz zu takten und mittags nochmals. Fällt das Warmwasser im Zeitfenster (Standard 05:00 bis 14:00) unter die Startschwelle
(WW-Soll minus Hysterese plus Marge 3 K), senkt die App den WW-Soll per Flow «verzögern» ab. Die Wärmepumpe startet nicht von selbst.
Später übernimmt SG-Ready (Sonne) oder das Warmwasser-Programm (günstiger Block) das Aufheizen in einem Lauf.

- **Bis wann:** Prognose >= 15 kWh: Freigabe Mo bis Fr 16:00, Wochenende 15:00. Wenig Sonne und Preisoptimierung aktiv: ebenfalls bis zur Freigabezeit; in den günstigen Stunden
  startet das Warmwasser-Programm selbst (hebt den Soll an und beendet damit die Verzögerung), einen eigenen Preis-Block gibt es dafür nicht. Wenig Sonne ohne Preise oder ohne
  weitere günstige Stunde: 12:15 (bis 0.9.6 10:00). Grund: An 78 trüben Tagen 2026 (unter 15 kWh) war 12 Uhr im Schnitt am günstigsten, 10 Uhr 1.3 und 16 Uhr 5.4 ct/kWh teurer
  (Börsenpreise AT; Tagesverlauf gegen AEW-Preise im Dezember: Korrelation 0.76). Bei genug Prognose gilt diese Uhrzeit nicht. Entschieden wird einmal, zu Beginn der Verzögerung.
- **Freigabe sofort:** Komfortgrenze (32 °C) unterschritten, SG-Ready läuft, Modul pausiert oder ausgeschaltet, neuer Tag, nach 14 Stunden. Startet das Programm selbst, endet die Verzögerung ohne Flow.
- **Einmal pro Tag.** Die Verzögerung übersteht einen Neustart der App (der Zustand wird gespeichert); die Basis des WW-Soll wird währenddessen nicht überschrieben.
- Braucht entweder die **Aktionskarte** (siehe unten) oder die Flows «verzögern» und «zurück auf Normal». Standardmässig **aus**, im Trockenlauf wird nur simuliert.
- **Preisoptimierung ab (Datum):** Vor diesem Datum gelten die günstigsten Stunden und der Preis-Block nicht (kein dynamischer Tarif). Leer = sofort.
  Das Datum gilt nur für das Warmwasser-Modul.
- Die Schwellen (Prognose 15 kWh, Freigabe 15/16 Uhr) stammen aus dem bisherigen Flow «WW Bereitung dynamisch» und passen zum Frühling. Im Winter eher tiefer ansetzen.

### Warmwasser-Soll direkt per Aktionskarte (ohne Flows)

Unter «Warmwasser-Programm setzen über» gibt es die Ausgabe **Aktionskarte eines Geräts**. Die App ruft dann selbst die Karte «Register schreiben» des Modbus-Geräts auf
und übergibt den Soll als Argument (°C × Faktor, bei Zehntelgrad-Registern 10). Die übrigen Argumente (Register 1012, Adressierung, Typ, Modus) werden unverändert mitgegeben.

- **Programm ein:** Soll während des Programms (Standard 52 °C). **Verzögern:** Soll beim Verzögern (Standard 30 °C).
- **Zurück auf Normal:** der vor dem Programm bzw. der Verzögerung gelesene Soll (die App merkt ihn sich); ist er unbekannt oder grösser/gleich dem Programm-Soll, gilt der eingestellte
  «Normale Soll» (Standard 48 °C). Dadurch braucht es weder die Flows «Programm ein», «verzögern» und «zurück auf Normal» noch die Variable `WW_Dyn_WW-CONSTSOLLTAG` noch den Flow «Normalwert merken».
- Schutz: Es werden nur Werte von 10 bis 60 °C geschrieben. Im Trockenlauf (Testmodus oder «Befehle senden» aus) wird nichts gesendet.
- **Für jede andere Wärmepumpe: «Auslöser mit Wert».** Die App löst den Flow-Auslöser «Der Warmwasser-Soll soll gesetzt werden» aus, mit den Werten **Soll (°C)**, **Soll in Zehntelgrad** (`tenths`, z. B. 480, direkt für Zehntelgrad-Register) und **Art** (`program`, `delay`, `normal`).
  Ein einziger Flow genügt: *Wenn* dieser Auslöser, *dann* schreibe den Soll an die Wärmepumpe (Modbus, Cloud-App, Relais). Der normale Soll wird vor Programm bzw. Verzögerung gemerkt.
  Der Auslöser wird nur live gefeuert (im Trockenlauf nur in der Anzeige).
- Beispiel bei Richard: Flow «WP WW-Soll: setzen (App-Auslöser mit Wert)» (Auslöser + «Holding Register 1012 schreiben» mit dem Token «Soll in Zehntelgrad»). Er ersetzt die drei Flows mit festen Werten
  («Programm ein», «verzögern», «zurück auf Normal») und den Merk-Flow; diese gelten nur für die Flow-Ausgabe und schreiben immer den im Flow festgelegten Wert, nicht die Einstellungen der App.
- Die frühere Flow-Ausgabe (Flows «ein» und «zurück auf Normal») bleibt bestehen.

### Aktuelle Werte als Hilfe in den Einstellungen

Neben jeder Auswahl «Gerät und Wert» (Datenquellen, Warmwasser-Sensor und -Soll, Zähler, Akku-Sensor, Programm-Geräte mit Fernbedienung, Tür und Status, Wallbox-Capabilities, Sonnenprognose, Sicherung) steht der **aktuelle Wert** der gewählten Capability, nur lesen, mit Einheit (zum Beispiel «47,3 °C»). Unbekannt zeigt «–».
Die Werte kommen mit der Geräteliste und werden beim Aufklappen eines Bereichs aufgefrischt, höchstens alle 30 Sekunden (kein ständiges Abfragen).

### Diagnose zum Kopieren (Fehler melden)

Im Reiter «Heute», unter «Status», gibt es die Karte **Diagnose**: Der Knopf «Diagnose erstellen» erzeugt einen Text (Kopieren-Knopf und Link auf ein neues GitHub-Issue).
Die App selbst sendet nichts: Der Nutzer liest den Text und fügt ihn selbst ein (`lib/Diagnostics.js`, Endpunkt `GET /diagnostics`).

- **Inhalt:** App- und Homey-Version, Sprache, Zeitzone, Zusammenfassung der Einrichtung (welche Module ein, live, Ausgabe-Art, Verbraucher mit Typ) und die letzten 120 Log-Zeilen der App und der Geräte (nur im Arbeitsspeicher, höchstens 200 Zeilen à 300 Zeichen).
- **Anonymisiert:** Geräte-, Flow- und Verbrauchernamen sind durch Nummern ersetzt («Verbraucher 1», «Gerät 7», «Flow 2»). Token, Messpunktnummer, UUIDs, IP-Adressen, E-Mail-Adressen, Bearer-Zeichenfolgen, lange Zahlen (9+ Stellen) und lange Schlüssel (24+ Zeichen) sind entfernt.
  Einstellungen der Preis-App erscheinen ohne alles, was nach Token, Passwort, Code oder Secret heisst. Stacktraces tragen nur Dateiname und Zeile.
- Tests: `test/diagnostics.test.js` prüft, dass weder Token noch Messpunktnummer noch Namen im Bericht stehen.

### Feuchte-Notlauf im günstigsten Block (Option)

Beim Verbraucher gibt es unter «Extras» (zugeklappt, zusammen mit dem Akku am Gerät) im Kasten «Feuchte-Notlauf» die Option **«Im günstigsten Block starten (statt sofort)»** (Standard aus, wie im alten Flow bei aktivem dynamischem Tarif).

- Steigt die Feuchte auf «ein» (65 %), wartet der Notlauf auf den **günstigsten Block der Notlaufdauer** (Standard 60 min) im **Rest des heutigen Tages** (`EmsRunner._humidityBlock`, nutzt `cheapestBlock` aus `planner/program.js`).
  Der Grund nennt den Block: «Feuchte 68% (ab 65%): Notlauf wartet auf den günstigsten Block 14:00-15:00 (Ø 11.2 Rp.)». Zu Beginn des Blocks startet er und läuft wie bisher, bis die Feuchte unter «aus» fällt oder die Zeit um ist.
- Dazwischen läuft das Gerät wie sonst bei **PV-Überschuss**.
- **Kritische Feuchte** (optional, Standard 75 %, nie unter «ein»): ab diesem Wert startet der Notlauf immer **sofort**. Ohne vollständige Preise für den Rest des Tages startet er ebenfalls sofort. Ein nicht lesbarer Sensor löst weiterhin nichts aus.
- Fällt die Feuchte beim Warten unter «ein», entsteht kein Notlauf; steigt sie wieder, wird erneut gewartet.

### eBike: Sicherheits-Stopp melden und eingefrorenen Ladestand erkennen

Der Sicherheits-Timer des alten Flows «Cube eBike laden mit PV» steckt in der Akku-Funktion des Verbrauchers (Höchstdauer am Stück, Standard 240 min). Neu:

- **Meldung:** Greift die Höchstdauer, löst die App den Flow-Auslöser **«Ein Fehler ist aufgetreten»** aus (Bereich «consumer», Text zum Beispiel «eBike: Sicherheit: 240 min am Stück geladen, Ladestand unverändert 40 % (Sensor/Bridge prüfen)»),
  einmal je Sperre (`EmsRunner.safetyStops`, `EmsController._fireEvents`). Ein normaler Stopp bei der Ladegrenze ist keine Störung und wird nicht gemeldet. Eine Push-Nachricht hängst du wie bisher an diesen Flow. Eine Vorwarnung vor dem Stopp gibt es bewusst nicht.
- **Anzeige:** Beim Laden steht im Grund «… · Sicherheits-Stopp um HH:MM» (Widget und Anzeige).
- **Eingefrorener Ladestand:** Bleibt der Ladestand während der ganzen Ladung gleich (zum Beispiel weil die Bridge getrennt ist und der letzte Wert stehen bleibt), bleibt die Sperre nach dem Stopp bestehen. Früher galt «Ladestand bekannt und unter 75 %: wieder frei», dann hätte die App im Kreis weitere 240 Minuten geladen.
  Frei wird erst, wenn sich der Wert ändert (der Sensor lebt wieder), er unbekannt wird oder 12 Stunden vergangen sind. Ändert sich der Wert während der Ladung, gilt wie bisher: frei unter «Freigabe unter» (75 %).
- **Neustart der App:** Sperre (`accuFull`, `accuLockedAt`), eingefrorener Ladestand (`accuStale`), Ladebeginn (`accuOnSince`, `accuStartV`) und der Tiefentladeschutz (`accuLow`) werden mit den Verbraucher-Zuständen gespeichert.
  Die Höchstdauer läuft nach einem Neustart also weiter, und eine Sperre bleibt bestehen. Die Meldung «Ein Fehler ist aufgetreten» kommt nach einem Neustart nicht nochmals.

### Flow-Karten für Programm-Geräte und Module (14.11.2026)

Was das Widget kann, geht jetzt auch per Flow (alle mit Auswahl des Energiemanagement-Geräts):

- **Aktionen:** «Programm-Gerät jetzt starten» (Auswahl nur der Geräte vom Typ «Programm starten»), «Automatik eines Programm-Geräts ein- oder ausschalten» (mit optionaler Wartezeit 1 bis 12 h), «SG-Ready oder Warmwasser-Programm pausieren oder fortsetzen».
  Ein Flow hebt beim «Fortsetzen» nur die Pause auf und schaltet kein in den Einstellungen ausgeschaltetes Modul ein (das Widget aktiviert es weiterhin).
- **Bedingungen:** «Die Automatik eines Programm-Geräts ist ein», «SG-Ready / Warmwasser-Programm ist pausiert», «Ein Verbraucher läuft».
- **Auslöser:** «Die Automatik eines Programm-Geräts ist abgelaufen» (Werte: Gerät, Grund) und, korrigiert: «Ein Verbraucher wurde geschaltet» meldet einen Programm-Start jetzt als «on» (vorher fälschlich «off»); auch das Log schreibt «Programm gestartet».
- Bewusst nicht als Karte: das Umschalten von «live» je Modul (nur in den Einstellungen, damit kein Flow versehentlich echte Befehle freischaltet).

### Externer SG-Ready-Lauf (bisheriger Flow schaltet das Relais noch)

Die App liest jeden Takt den gemeldeten Zustand der Wärmepumpe («SG Rdy B.Zustand»). Meldet sie Empfehlung (3) oder Zwang (4), obwohl die App
selbst nichts geschaltet hat, zeigt das Widget «Läuft (extern)», und das Warmwasser-Programm startet nicht bzw. wird beendet (gegenseitiger Ausschluss).
Die Warnung «Weicht ab!» gibt es weiterhin nur live.

### Hausbatterie-Schutz der Wallbox einstellbar (Rampe)

In den Einstellungen unter «Wallbox» gibt es jetzt vier Felder: **Auto lädt ab Batterie (%)**, **Anteil dort (%)**, **Voller Überschuss ab Batterie (%)** und **Anteil dort (%)**.
Unterhalb des ersten Werts wartet das Auto ganz (Batterie zuerst), darüber steigt der Anteil des Solarstroms linear bis zum zweiten Wert. Standard 50 / 0 / 80 / 100.
Beispiel «etwas laden»: 30 / 30 / 70 / 100. Die Werte werden auf 0 bis 100 begrenzt. Die gleiche Regel gilt für Geräte mit «Aufteilung wie bei der Wallbox».

### Prognose-Bonus der Hausbatterie-Rampe

Optional (`share.forecastBonus`, 0 bis 40 Prozentpunkte, Standard 0 = aus): Zeigt die Solarprognose heute deutlich mehr Sonne, als die Batterie bis voll und das Haus bis zum Ende
der Sonne brauchen, wird die Rampe nach unten verschoben, das Auto (und Geräte ohne eigene Grenze) bekommt also früher einen Teil des Solarstroms.

    überschuss   = Rest-Prognose - (Batterie bis voll) - (Hausverbrauch bis zum Ende der Sonne)
    verschiebung = Bonus x (überschuss / Batteriekapazität, begrenzt auf 0 bis 1)

Der Hausverbrauch kommt aus dem gelernten Profil, das Ende der Sonne aus der Prognose. Defensiv: ohne frische Prognose, Kapazität, Ladestand oder gelerntes
Profil passiert nichts. Die Verschiebung wird im Shadow (`shareShift`) und in den Einstellungen angezeigt. Logik: `lib/ems/planner/shareBonus.js`, Anbindung `EmsRunner._computeShare`.

### Wo man die Rampe sieht

- **Einstellungen → Wallbox:** Kasten «Hausbatterie-Schutz» mit zwei Zeilen (untere und obere Grenze), Mini-Diagramm (gestrichelt = eingestellte Rampe, durchgezogen = wirksame Rampe mit Prognose-Bonus,
  Punkt = aktueller Batteriestand), der Zeile «Jetzt: Batterie X % → das Auto bekommt Y % des Solarstroms» und dem Prognose-Bonus.
- **Ausblick → Betrieb:** In der Statuskarte steht «Solaranteil Auto Y %» (mit dem Hinweis auf den Bonus, wenn er wirkt).
- **Widget «Verbraucher»:** Im E-Auto-Block eine kurze Angabe «Solaranteil Auto Y %», nur wenn das Auto eingesteckt ist.

### Anschluss der Wallbox einstellbar

Unter Einstellungen → Wallbox → «Anschluss der Wallbox» (erscheint, sobald ein Wallbox-Gerät gewählt ist) lässt sich festlegen, was von der Wallbox gelesen wird:

| Einstellung | Standard |
|---|---|
| Ladezustand lesen | `evcharger_charging_state` |
| Ladeleistung lesen | `measure_power` |
| Phasen lesen (optional, nur für die Umschaltung) | leer (1 = eine, 2 oder 3 = drei Phasen) |

Geschaltet wird nur über die Befehle (Auslöser `ems_command`), siehe oben.

### Wallbox befolgt das Laden nicht (16.12.2026)

Eigene Lademodi der Wallbox (Überschussladen, Preissteuerung, Zeitplan, Ladegrenzen) können unsere Befehle aushebeln:
Die Wallbox muss im normalen Lademodus stehen (Hinweis in den Einstellungen beim Gerät).

- Bei **verlangtem Laden** («Sofort laden», günstige Viertelstunden) wird der Befehl ohne Ladeleistung nach 90 s, nach
  5 min und dann alle 30 min wiederholt. Ab 5 min: Warnung «Wallbox lädt nicht» (Einstellungen, Widget «Verbraucher»,
  Fehler-Auslöser, Timeline), je Vorfall einmal.
- Still bleibt es, wenn das Auto mindestens 99 % meldet oder wenn die Ladung mindestens 2 min lief und von selbst endete
  (Auto voll, Ladeziel im Auto, am Gerät gestoppt), bis zum Abstecken.
- Beim Solarladen gibt es wie bisher Wiederholung und Pause, aber keine Warnung (ein volles Auto würde sonst bei jedem
  Überschuss warnen).

### Einklappteile öffnen sich bei Bedarf

- Beim ersten Öffnen der Einrichtung wird die **erste nicht eingerichtete Pflichtquelle** (z. B. Netzzähler) aufgeklappt. Danach entscheidet nur noch der Benutzer.
- **«Anschluss der Wallbox»** ist von Anfang an offen, wenn die gewählte Karte «Ladeleistung setzen» am Gerät fehlt; die Titelzeile zeigt «⚠ Karte fehlt». Sonst bleibt er zu.
- Alle übrigen Bereiche bleiben zu.

### Mindestlaufzeit pro Tag (Aufträge) und Überschuss

Für Verbraucher wie eine Pool-Pumpe gibt es die **Aufträge** (Ausblick → Aufträge): Ziel = der Verbraucher, **Stunden**, **Uhrzeit** (Frist), Wiederholung **täglich**
(oder Werktage, Wochenende), optional Preisgrenze und «am Stück». Die App wählt die günstigsten Viertelstunden bis zur Frist.

Läuft das Gerät schon aus anderem Grund (z. B. bei Überschuss), zählt diese Viertelstunde sofort zur Laufzeit des Auftrags und wird nicht nochmals eingeplant.
Ist die Mindestlaufzeit allein durch Überschuss erreicht, ist der Auftrag erledigt und das Gerät läuft in den günstigen Stunden nicht zusätzlich.

### Weitere Symbole

Für Verbraucher stehen zusätzlich **Pool**, **Klimaanlage** und **Heizstab** zur Auswahl (Einstellungen und Widget).

### Priorität der Verbraucher bei Überschuss

Die Reihenfolge der Verbraucher mit «Bei Überschuss» in den Einstellungen ist ihre Priorität (Pfeile «nach oben/nach unten» in der Titelzeile, nur bei diesen, in der Titelzeile steht «Priorität N», sobald mindestens zwei Verbraucher auf «Bei Überschuss» stehen). Wer weiter oben steht, startet zuerst und geht zuletzt aus.

- **Starten:** Nach einem Start (jedes Verbrauchers, auch eines Programms) startet 90 Sekunden lang kein weiterer Überschuss-Verbraucher; seine Wartezeit läuft weiter, er startet danach sofort, wenn der gemessene Überschuss noch reicht. So wird derselbe Überschuss nicht doppelt verplant.
- **Ausschalten:** Fehlt Überschuss, bleibt ein höher priorisierter Verbraucher an (höchstens 3 Minuten), solange ein niedriger priorisierter noch läuft; der niedrige geht zuerst aus.
- **Unberührt:** Schutz-Grenzen (Schutz-SoC, Akku voll, Feuchte-Notlauf, Aufträge, Hausanschluss-Schutz) werden nie zurückgehalten. Die Modi nach Batterie und die Wallbox haben ihre eigene Regel.
- Planer: `evaluateConsumer` (`env.holdStart`, `env.holdStop`), Anbindung in `EmsRunner._runConsumers`.

### Solarprognose: Genauigkeit und Empfehlung für den Korrekturfaktor

Die App führt eine Tagesbilanz (`lib/ems/PvAccuracy.js`, Speicher `pvAccuracy`, die letzten 400 Tage, damit sich Herbst und Frühling vergleichen lassen):
- **Morgens** (ab 06:00, nur wenn der Tag schon seit dem Morgen beobachtet wurde) wird die Prognose des ganzen Tages festgehalten, samt dem damals angewendeten Faktor.
- **Tagsüber** wird die Solarproduktion aus den Leistungsmesswerten aufsummiert (ein Messwert zählt höchstens 15 Minuten; mehr als 1 Stunde Messlücke macht den Tag unbrauchbar).
- **Empfehlung:** Median von (gemessen ÷ Prognose ohne Faktor) über die letzten 30 vollständigen Tage mit mindestens 2 kWh Prognose, erst ab 7 solchen Tagen, begrenzt auf 0.3 bis 2. Der Faktor der Prognose von damals wird herausgerechnet, die Empfehlung ist also immer ein absoluter Faktor.
- **Einstellungen → Solarprognose:** Empfehlung mit Streuung (25-75 %-Bereich), Knopf «Übernehmen» und der Verlauf der letzten 14 Tage.
- **Vergleich der Rechenfenster (7.12.2026, nur Anzeige):** `PvAccuracy.compare()` rechnet rückwirkend für die Fenster 30 (aktiv), 14 und 7 Tage: Für jeden Tag zählt nur, was davor bekannt war; aus der rohen Prognose des Tages und dem Faktor des Fensters entsteht eine Vorhersage, die mit dem Gemessenen verglichen wird (Fehler je Tag in kWh, Abweichung gesamt in %, plus = Sonne überschätzt). Verglichen werden nur Tage, für die alle drei Fenster einen Faktor hatten. Erste Messung (42 Tage, 25.10. bis 06.12., fallende Sonne): Fehler je Tag 3.15 / 3.13 / 3.15 kWh, Abweichung +26 / +17 / +8 %. Der Tagesfehler ändert sich kaum (Wetter), die systematische Überschätzung sinkt mit kürzerem Fenster. Nur eine Jahreszeitenrichtung gesehen: im März (steigende Sonne) neu beurteilen, dann entscheiden, ob die Automatik das kürzere Fenster nehmen soll. Anzeige: Einstellungen, Solarprognose, «Vergleich der Rechenfenster».
- **«Korrekturfaktor automatisch»:** trägt die Empfehlung einmal pro Tag (und beim Einschalten) selbst als Faktor ein, wenn sie mindestens 0.03 abweicht. Das Feld zeigt dann den aktuellen Wert.

## Plan-Genauigkeit (Lernbericht) (17.11.2026)

Ziel: nur die Werte lernen, die einen Plan besser machen, und zuerst messen, welcher Eingang den Plan verschlechtert. `lib/ems/PlanAccuracy.js` misst und ändert nichts. Ansicht: Einrichten, Energiemanagement, eigene Box «LERNBERICHT» mit der Zeile «Plan-Genauigkeit» (unter den Verbrauchern, vor der Berechnung; nur Anzeige, ohne Speichern-Knopf). Seit 12.12.2026 als Liste statt Tabelle (die war am Handy abgeschnitten): je Prognose Urteil und beide Fehler, die genutzte Methode zuerst. «Wäre besser» und die Zahl im Zeilentitel gelten nur für die Methode, die **nicht** in Gebrauch ist (Solar hängt am Schalter `pv.nowcast`). Die Daten kommen in der Shadow-Antwort als `planAccuracy`.

- **Hausverbrauch** je Fenster (Morgen 05-10, Tag 10-17, Abend 17-22): In der ersten Stunde des Fensters wird festgehalten, was zwei Methoden bis zum Fensterende erwarten (`LoadProfile.kwAt` = Durchschnitt der letzten 7 Tage, wie ihn der Planer heute nutzt; `LoadProfile.kwAtRobust` = Median der gleichen Tagesart Werktag/Wochenende, wenn mindestens 3 solche Tage da sind, sonst alle Tage). Gemessen wird ab demselben Zeitpunkt. Ein Fenster mit mehr als 20 Minuten Messlücke zählt nicht.
- **Solar:** Um 06:00 und um 10:30 wird die Rest-Prognose festgehalten. Das Verhältnis gemessen/prognostiziert von 06:00 bis 10:30 (auf 0.3 bis 2 begrenzt) wird auf den Rest des Tages angewendet («Nowcast»). Verglichen wird der Fehler der unveränderten Rest-Prognose mit dem Fehler der korrigierten. Es zählen nur Tage mit mindestens 0.5 kWh Prognose am Morgen und 1 kWh Rest.
- **Fehlermass:** Summe der Abweichungen geteilt durch die Summe des Gemessenen (in %); Verzerrung = Summe (Prognose - gemessen) / Summe gemessen. Ein Urteil gibt es ab 5 Tagen, und eine Methode gilt erst als besser, wenn ihr Fehler um mindestens 10 % kleiner ist.
- **LoadProfile:** speichert jetzt 14 statt 7 Tage (für den Vergleich Werktag/Wochenende). Der Durchschnitt `kwAt` und die Anzeige-Werte rechnen weiter nur über die letzten 7 Tage plus heute, das Verhalten des Planers ist unverändert. `kwAtRobust` wird nur mitgemessen, der Planer nutzt es nicht.
- **Noch nicht gebaut:** Übernehmen der besseren Verbrauchs-Methode (Konfiguration, Umschalter im Planer), Wirkungsgrad und Leistung der Batterie einmalig messen. Erst entscheiden, wenn die Messung genug Tage hat.

### Solar-Prognose tagsüber nachführen («Nowcast» im Planer, 07.12.2026, 0.3.2)

- Die Messung oben läuft weiter, der Solar-Nowcast ist jetzt zusätzlich **im Planer aktiv**. Schalter `pv.nowcast` (Einstellungen: Prognose-Quelle, Box «Empfehlung aus den letzten Tagen», «Prognose tagsüber nachführen»), **standardmässig an**, auch bei Neuinstallation; nur ein ausdrückliches `false` schaltet aus.
- Ab 10:30 (sobald `PlanAccuracy.nowcastToday()` ein Verhältnis liefert: Prognose 06:00 bis 10:30 mindestens 0.5 kWh, Messung vorhanden, keine Messlücke über 60 min) skaliert `PvFeed.setNowcast({ratio, fromMs, toMs})` den **Rest des heutigen Tages** mit dem Verhältnis (0.3 bis 2). Morgen und später bleiben unverändert, der 30-Tage-Korrekturfaktor ist weiter die Grundlage (die Nachführung kommt obendrauf). Alle Planer lesen `PvFeed.slots` und damit die nachgeführten Werte, das gilt auch für Entscheide mit «Rest des Tages» (z. B. Warmwasser «nicht starten, wenn die Sonne reicht»).
- **Die Messung bleibt unverändert:** Plan-Genauigkeit (`planAccuracy.record`) und Tagesfaktor (`pvAccuracy.record`) lesen `remainingTodayBaseKwh` (Slots ohne Nachführung), sonst würde der Vergleich «unverändert gegen nachgeführt» sein eigenes Ergebnis lesen.
- Pro Tag **ein Protokolleintrag** (`runner.sunEvents`, max. 60, Schlüssel `sunEvents`, wird mit «EMS-Daten löschen» geleert): «Prognose nachgeführt: Sonne 40 % der Prognose», Grund «Rest des Tages 3.0 → 1.2 kWh». Bereich «Sonne» im Protokoll der Einstellungen und im Protokoll-Widget. Die Shadow-Antwort trägt `pvNowcast` (heute aktiv: ratio, morningFc, morningAct, restBase, restNow), die Einstellungen zeigen daraus die Statuszeile.
- Ohne Messung der Solarleistung oder ohne Prognose passiert nichts. Risiko: Nebel am Morgen, der sich auflöst, macht den Rest zu pessimistisch (der Planer lädt dann eher zu viel aus dem Netz). Ältere Messung über 16 Tage: Fehler 52 % unverändert gegen 33 % nachgeführt.
- Tests: `test/ems-nowcast.test.js`.

## Fahrplan: Netzladen nie über das Ziel (18.11.2026)

Befund aus den Plan-Schnappschüssen der Nacht 17./18.11. (`ledgerPlans` im Shadow-Zustand, Fixture `test/fixtures/plan-snapshots-2026-11-18.json`):
Die Ladung in den billigsten Viertelstunden (02:15 bis 04:45) füllte die Batterie über das Ziel. `planSchedule` hielt das für fehlende
Energie und plante davor weitere, teurere Viertelstunden ein (bis 17.35 Rp.), der Plan wurde unmöglich (105 bis 142 % Ladestand) und das
Streichen überflüssiger Ladung am Schluss blieb blockiert. Jetzt wird eine Viertelstunde, die über das Ziel füllen würde, nie gewählt.
Nachgerechnet, mit der Batterie als Grenze (sie nimmt höchstens bis zum Ziel auf, der alte Plan sah 19.2 kWh vor, was gar nicht hineinpasst):
Plan von 23:55 bei 10 %: alt 11.6 kWh zu Ø 14.8 Rp. (1.72 CHF, 23:45 bis 03:15), neu 11.3 kWh zu Ø 13.0 Rp. (1.47 CHF, 02:30 bis 04:30), also
etwa 0.25 CHF weniger in dieser Nacht (bei den späteren Plänen derselben Nacht 0.07 bis 0.16 CHF). Gleich viel Energie, aber später und billiger,
weil der alte Plan die Batterie zuerst in den teuren Viertelstunden füllte. Zufallsprobe (400 Szenarien, Ausführung mit Batterie-Grenze): neu in 180
besser, in 5 schlechter, sonst gleich; im Mittel 0.42 CHF je 36-Stunden-Plan (Szenarien mit grosser Preisspanne, nicht mit dem Alltag gleichzusetzen).
Das Ladeziel liegt dadurch oft knapp unter dem eingestellten (z. B. 88 statt 90 %), weil nur so viel nachgeladen wird, wie die teure Zeit braucht.

## Ausblick Hausanschluss (18.11.2026)

`lib/ems/planner/gridOutlook.js` (rein) rechnet für die nächsten 24 Stunden den erwarteten Netzbezug je Viertelstunde:
`max(0, gelernter Hausverbrauch + geplante Lasten - PV-Prognose)`. Geplant ist nur, was einen Plan hat: Batterie-Fahrplan dieses EMS,
E-Auto (Ladeleistung der Wallbox) und Aufträge (Leistung des Verbrauchers, ohne Angabe 2 kW). Verbraucher nach Überschuss laufen von
der Sonne und zählen nicht. Grenze = 3 Phasen x Grenzstrom x 230 V; ab 80 % «knapp», ab 100 % «über der Grenze».
Annahme: gleichmässig auf die drei Phasen verteilt, ein einphasiges Gerät auf der falschen Phase kann die Grenze früher erreichen.
Anzeige: Widget «Hausanschluss» (Urteil, Spitze mit Beteiligten, Stundenbalken) und Reiter «Ausblick» (Karte vor der Auftrags-Vorschau); unter Einrichten > EMS > Hausanschluss-Schutz steht nur das Urteil in der Zeile.

Offen (To-do): Programmstart nur bei genug freier Reserve auf jeder Phase; erst entscheiden, wenn die Messung zeigt, wie oft der Schutz eingriff.

## Puffer der Batterie-Planung (18.11.2026)

Der Fahrplan lädt nur so viel nach, wie die Prognose für die teure Zeit braucht. Damit ein höherer Verbrauch als gelernt nicht zu teurem
Netzstrom führt, hält er zusätzlich einen Puffer in Reserve: für die Planung liegt die Untergrenze um den Puffer höher
(`floorSoc + bufferPct`, nur in `decideBySchedule`; die echte Untergrenze der Batterie bleibt). Unterschätzt man den Verbrauch, kostet es
etwa 30 bis 40 Rp./kWh, überschätzt man ihn, nur etwa 6 Rp./kWh (die Ladung wird am nächsten Tag genutzt).

- **Automatik** (Standard, `battery.bufferMode: 'auto'`): aus der Plan-Genauigkeit. `PlanAccuracy.bufferEstimate`: in den Fenstern Morgen und Abend
  das 75. Perzentil der Unterschätzung des Verbrauchs (gemessen minus prognostiziert, in kWh, nie negativ), das grössere der beiden, in %
  der Kapazität aufgerundet, höchstens 15 %. Erst ab 5 Tagen Messung, vorher gilt `battery.bufferPct` (Standard 3 %).
- **Fester Wert** (`bufferMode: 'fixed'`): `bufferPct` zwischen 0 und 15 %.
- Anzeige: Einrichten > Hausbatterie > Fahrplan, «Puffer». Bei Automatik steht der aktuelle Wert in der Auswahl («Automatik (aktuell 4 %)») und
  darunter, woraus er sich ergibt. Der Zustand kommt als `buffer` im Shadow-Zustand (`EmsRunner.bufferInfo`).
- Mit eingeschalteter Notstrom-Reserve kommt der Puffer nicht obendrauf: es gilt der höhere Wert (siehe «Notstrom-Reserve»).
- Gilt nur im Modus «automatisch (Fahrplan)». Der Puffer fängt nur zu hohen Verbrauch ab, nicht zu wenig Sonne.
- **Nutzung (17.12.2026):** Steht die Batterie am Planungs-Boden und das Haus braucht Strom, wird der Puffer bis zur echten Untergrenze
  entladen, wenn der Preis jetzt um mindestens die Mindestspanne über den Kosten des nächsten Nachladens liegt (Ladepreis / Wirkungsgrad).
  Reicht der Rest nicht für alles, gilt die Reihenfolge des Plans ohne Puffer (teuerste Viertelstunden zuerst). Ohne geplantes Nachladen
  entscheidet der Plan ohne Puffer. Beim nächsten günstigen Laden wird der Puffer wieder aufgefüllt. Vorher blieb er immer liegen.

## Befehle statt Aktionskarten (23.11.2026)

**Befund:** Homey erlaubt einer App nicht, die Aktionskarten anderer Geräte auszuführen oder Flows zu starten (HTTP 403
«Missing Scopes», auch mit `homey:manager:api`). Der Trockenlauf konnte das nicht zeigen; beim ersten Live-Lauf kam
«EMS: battery - Missing Scopes». Erlaubt sind: eigene Auslöser-Karten der App und das direkte Schreiben von Capabilities.

**Lösung : ein Auslöser «Das Energiemanagement gibt einen Befehl» (`ems_command`).** Die App gibt
Befehle aus, ein Flow des Nutzers führt die Karte seines Geräts aus (jede Marke). Kein API-Schlüssel nötig (bewusst: Vertrauen).

| Befehl | Tags |
|---|---|
| `battery.charge` / `battery.hold` / `battery.normal` | `power` (W), `target_soc` (%), `discharge` (W, bei laufender Wallbox 0) |
| `charger.set` / `charger.start` / `charger.stop` | `power` (W), `amps`, `phases` |
| `consumer.<id>.on` / `.off` | nur Verbraucher mit Schaltart «Befehl an einen Flow» |
| `sgready.normal` / `.boost` / `.forced` | nur bei SG-Ready-Ausgabe «Flows» |
| `dhw.program` / `.normal` / `.delay` | nur bei Warmwasser-Ausgabe «Flows»; mit «Auslöser mit Wert» weiter `ems_dhw_setpoint` |
| `shed.<id>` | Hausanschluss-Schutz für Geräte mit eigenem Aus-Befehl |

- Code: `lib/ems/commands.js` (Liste, Titel, Tags), `Actuators.command()` (feuert den Auslöser, nur live), `app.js`
  (Auswahl der Befehle im Auslöser per Autocomplete). Capabilities (eBike-Steckdose, SG-Ready-Relais, Programmstart) werden weiter direkt geschrieben.
- Einstellungen: Abschnitt «Flow-Rezepte» listet alle Befehle mit Hinweisen und einem Knopf «Testen»
  (`POST /ems/command-test`: gibt den Befehl einmal von Hand aus, auch im Testmodus, mit vorsichtigen Werten).
- **Flow fehlt (ab 18.12.2026):** Die App merkt zur Laufzeit nicht, ob ein Flow zuhört: `Actuators.command()` feuert den Auslöser
  und meldet Erfolg, auch ohne Flow. Darum prüft die Oberfläche statisch (`GET /ems/command-flows`, `lib/ems/commandFlows.js`):
  Zeilen im Klartext («Kein Flow für 3 von 3 Befehlen», ebenso «ausgeschaltet», «defekt», «ohne Aktion»), Zusammenfassung
  «0 von 6 Befehlen mit Flow», dazu unter **Heute** je freigegebenem Ziel (Batterie, Wallbox, Verbraucher mit Schalter «live»)
  eine Warnung, wenn mindestens ein Befehl keinen funktionierenden Flow hat (fehlt, aus, defekt oder ohne Aktion). Beim Einschalten
  von «live» wird einmal frisch geprüft und die Warnung steht neben dem Schalter. Ohne Prüfergebnis (Flows nicht lesbar) und bei
  ausgeschaltetem Energiemanagement gibt es keine Warnung. Flow-Vorlagen zum Importieren gibt es nicht (Thema fürs Forum).
- Entfallen: Vorlagen-/Karten-Zuordnung der Batterie, Karten der Wallbox, Flow-Auswahl bei Verbrauchern, SG-Ready, Warmwasser und
  Hausanschluss. Die Warmwasser-Ausgabe «Aktionskarte» läuft als «Auslöser mit Wert».
- Flows für die eigene Anlage (Ordner «Energy > Dynamischer Stromtarif > EMS»): «EMS Befehle: Batterie»,
  «… Wallbox», «… Luftentfeuchter Estrich». Test 23.11.2026: Halten setzt die Entladegrenze auf 0 W (Entladung stoppt nach ca. 20 s),
  Normal stellt 7000 W wieder her.

## Freigabe beim Stopp und Zustand über einen Neustart (23.11.2026)

- **Freigabe:** Wechselt ein Bereich von «gesteuert» auf «nicht gesteuert» (Testmodus an, «Befehle senden» aus, EMS aus), gibt die App ihre letzten Eingriffe wieder frei
  (`EmsController._releaseTransitions` → `EmsRunner.releaseAreas`, die Befehle gehen mit dem Zustand VOR dem Wechsel live raus): Batterie auf «Normal» (Entladegrenze zurück),
  Warmwasser-Soll auf Normal (wenn Programm oder Verzögerung aktiv war), SG-Ready auf Normalbetrieb, und Verbraucher, die die App selbst eingeschaltet hat (`byApp`), aus. Programm-Geräte, von Hand eingeschaltete Geräte und die Wallbox bleiben, wie sie sind. Ohne eigenen Eingriff wird nichts gesendet. Wird das EMS-Gerät gelöscht, gilt dasselbe.
- **Gespeichert** (übersteht einen Neustart): Hausanschluss-Schutz (`fuseState`: abgeschaltete Geräte, Stufe), Soll-Prüfung nach «zurück auf Normal» (`dhwNormalCheck`), dazu wie bisher
  Warmwasser-Zustand, Verzögerung, SG-Ready, Pausen und Verbraucher-Zustände. Gespeichert sind auch der zuletzt gesendete Batterie-Modus und das selbst gestartete Wallbox-Laden. Nur im Speicher: der zuletzt an SG-Ready ausgegebene Zustand (wird im ersten Lauf neu gesendet, idempotent).
- **Altlasten entfernt:** Wallbox-Kartenfelder (`startCard`, `powerCard`, `powerArg`), Batterie-Vorlagen und -Zuordnung (`preset`, `custom`), die Karten-Abfragen der Einstellungen, tote Funktionen und etwa 40 ungenutzte Texte.

## Ausnahmefälle (Gegenprüfung 12.12.2026)

- **Netzzähler nicht lesbar:** Der Überschuss gilt als unbekannt. Kein neuer Start (Verbraucher, Programme), ein laufender Überschuss-Verbraucher geht nach der Karenz aus.
- **Programmstart scheitert:** Automatik bleibt an, neuer Versuch nach 5 Minuten, nach drei Fehlschlägen aus; Auslöser «Ein Fehler ist aufgetreten».
- **Test → live:** SG-Ready und Warmwasser geben den aktuellen Zustand nochmals wirklich aus.
- **Neustart:** Gespeichert sind zusätzlich der zuletzt gesendete Batterie-Modus und das selbst gestartete Wallbox-Laden (mit Wallbox-ID); Freigabe und Notfallschutz wirken damit auch danach. Das eigene Laden gilt als beendet, sobald kein Auto mehr steckt, eine andere Wallbox gewählt ist oder die Wallbox seit dem letzten eigenen Befehl 10 Minuten keine Leistung zieht (sonst würde ein später von Hand gestartetes Laden gestoppt).
- **Zugangsdaten abgelehnt:** Auch der Tagesabruf ruht, bis ein Abruf mit neuen Zugangsdaten (Einstellungen, Reparieren) gelingt; dann wird er wieder geplant.
- **MWST-, Referenztarif- oder Vergütungswechsel:** Die gespeicherten Viertelstundenpreise vergangener Tage bleiben erhalten (Batterie-Potenzial, Tagesansichten) und werden umgerechnet.
- **Hausanschluss-Schutz ohne Phasenströme:** nach 5 Minuten Meldung über den Fehler-Auslöser.
- Läufe derselben Art (Batterie bzw. Wallbox und Verbraucher) laufen nacheinander, auch wenn Zeitplan, Widget und Flow gleichzeitig kommen.

## Vergleich mit dem anderen Energiemanagement entfernt (23.11.2026)

- Weg sind: Ansicht «Vergleich» und Reiter, Schalter und Quelle (`compare`, `devices.compareEms`), das Lesen der fremden App (Batterie-Plan, Vergleichs-Gerät, Prognose-Rückfall, `COMPARE_APP`),
  die Berechtigung die Berechtigung für die fremde App, die Vorschau «ohne Energiemanagement», `docs/comparison/`. Einzige Berechtigung ist `homey:manager:api`.
- `ShadowLog` führt nur noch das Protokoll der Moduswechsel (Wallbox), ohne Vergleichswerte und Tageszähler. Die Batterie-Entscheide stehen im Protokoll unter «Heute» (`batteryEvents`).
- Die Franken-Auswertung (`DecisionLedger`) bleibt für das eigene Szenario («Fahrplan (Modell)» in den Kosten); ihre Eingabe `other` ist immer `null`, die Eichung gegen den Zähler läuft deshalb nicht mehr.
- Die Aktionskarten «SG-Ready jetzt aufheizen» und «Warmwasser-Programm jetzt starten» sind zu **einer** Karte «SG-Ready oder Warmwasser-Programm jetzt starten» (`ems_module_start`, Auswahl des Moduls) geworden.

## Gelöschte Geräte und Flows erkennen (23.11.2026)

Die Einstellungen speichern Geräte-IDs, Capability-Namen und Flow-IDs. Wird ein Gerät oder Flow in Homey gelöscht (oder eine Capability entfernt), bleibt der Verweis stehen und die App läuft still ohne diese Quelle weiter. `lib/ems/refCheck.js` (reine Funktionen) findet solche Verweise:

- `collectRefs(cfg)` sammelt nur Verweise **eingeschalteter** Bereiche: Zähler, Haus, Inverter, Batterie, Wallbox (inkl. Phasen-Capability nur bei Phasenumschaltung), E-Auto, PV-Prognose-Gerät, Verbraucher (Gerät oder Ein/Aus-Flows, Akku- und Feuchte-Fühler, Programm-Capabilities nur bei laufendem Programm), Hausanschluss-Schutz, SG-Ready (Relais oder Flows je nach Ausgabe), Warmwasser (Flows nur bei Ausgabe «flows»).
- `findIssues` vergleicht mit den Geräten und Flow-IDs von Homey: **Gerät gelöscht**, **Flow gelöscht**, **Capability fehlt**. Ein Gerät, das nur offline ist, gilt nicht als Problem. Kritisch sind Zähler, Batterie und Wallbox.
- `clearRef(cfg, key)` nimmt den Verweis aus der Konfiguration («Verweis entfernen»; bei einem Verbraucher, dessen Gerät oder Flow fehlt, «Verbraucher entfernen»).

Ablauf: Der `EmsController` prüft 5 s nach jeder Konfigurationsänderung und danach alle 10 Minuten, solange das EMS aktiv ist (`checkRefs`); das Ergebnis liegt für die Widgets im Speicher. Kann die Prüfung nicht lesen, bleibt das letzte Ergebnis (`ok: false`), die App behauptet dann nicht «alles in Ordnung». Routen: `GET /ems/ref-check` (`?fresh=1` prüft sofort), `POST /ems/ref-clear` (`{key}`).

Anzeige: **Widgets** «Plan» (eine Zeile «Gelöscht: …», rot bei Zähler, Batterie oder Wallbox) und «Verbraucher» (Liste mit Hinweis auf die Einstellungen); **Einstellungen** (Kasten oben in der Einrichtung mit «Verweis entfernen», rotes Abzeichen an der betroffenen Zeile, Zusammenfassung «Gerät gelöscht» statt der Geräte-ID). Tests: `test/ems-ref-check.test.js`, `ems-ref-controller.test.js`, `ems-ref-ui.test.js`, `widgets-refs-render.test.js`.

## Programm starten: Startzeit wählen (13.12.2026)

Ersetzt die Wartezeit (1 bis 12 h), «Preis-Start frühestens ab» und die laufende Suche nach dem günstigsten Block: Der Nutzer wählt die Zeit selbst.

- **Widget «Verbraucher»:** Der Knopf «Zeit» klappt die nächsten 12 vollen Stunden auf, je mit dem Durchschnittspreis über die Programmdauer (inkl. MWST), die günstigste mit ★
  (`startOptions`). Antippen schaltet die Automatik mit dieser Startzeit ein. Unbekannte Preise: «–», die Zeit bleibt wählbar.
- **Start:** zur gewählten Zeit, oder früher bei PV-Überschuss. Fernbedienung, Tür und Status müssen passen; sonst gilt die Planung noch 1 Stunde und verfällt dann.
- **«Auto» ohne Zeit** (Schalter oder ältere Flow-Karte, dort «innert x h»): nimmt **einmal** die günstigste dieser Stunden (`pickStart`) und zeigt sie an. Ohne Preise bleibt sie
  offen und startet nach Ablauf der Stunden.
- **Flow-Karten:** neu «[Gerät] um [Uhrzeit] starten» (`ems_program_start_at`, das nächste Mal, dass es diese Zeit ist). «Automatik ein/aus» bleibt.
- Die Planung wird wie bisher nicht gespeichert: nach einem Neustart der App ist die Automatik aus.

## Fahrplan: keine einzelne Viertelstunde Pause beim Netzladen (14.12.2026)

Laden, eine Viertelstunde halten, wieder laden spart ein paar Zehntel Rappen und kostet zwei Umschaltungen (Nächte 12.12. und
15.12.2026). Der Fahrplan schliesst eine solche Lücke, wenn die Viertelstunde höchstens 1 Rp./kWh mehr kostet (`gapCloseRp`): die Ladung der ersten Viertelstunde davor oder der letzten danach rückt in die Lücke. Läuft die
Lücke schon, zählt die eben geladene Viertelstunde als «davor». Lücken, in denen die Batterie entlädt, bleiben unverändert.

Zwei Viertelstunden Pause lassen sich so nicht füllen (Nacht 15./16.12.: 02:45 laden zu 13.65 Rp., ab 03:30 weiter). Steht vor der
Pause nur eine einzelne Lade-Viertelstunde, rückt sie darum direkt vor den folgenden Block (hier 03:15 zu 13.78 Rp.), mit derselben
Schwelle `gapCloseRp`. Eine schon laufende Ladung wird nicht verschoben.

Die Schwelle ist seit dem 16.12. einstellbar (Hausbatterie, zugeklappt: «Feineinstellung: Pausen beim Netzladen», 0 bis 5 Rp./kWh,
Standard 1, 0 = aus).

## Fahrplan: an der Reserve kein Hin und Her (14.12.2026)

Liegt nur noch ein kleiner Rest über der Reserve, teilte der Planer ihn immer wieder der laufenden Viertelstunde zu, und die
Batterie wechselte alle paar Minuten zwischen Halten und Entladen (13.12.). War die Reserve erreicht (`atReserve`), wird
jetzt erst wieder entladen, wenn mindestens 0.5 kWh darüber liegen. Deckt die Sonne das Haus oder wird geladen, gilt das nicht.

Nachtrag 15.12.: Wird bereits entladen, nutzt die Batterie den Rest über der Reserve am Stück (bis 0.1 kWh darüber) und hält
erst dann; so bleibt nichts Teures liegen.

## Fahrplan: winzige Reste beim Nachladen (15.12.2026)

Fehlte beim Nachladen nur noch ein Rest unter 0.06 kWh, wurde er abgelehnt, und danach fiel die ganze Entladung der
betreffenden Viertelstunde weg (mit dem schon ergänzten Laden war jedes kleinere Entladen «zu voll»). Jetzt werden auch
kleine Reste nachgeladen, und wenn es nicht ganz reicht, werden Entladen und ergänztes Laden gemeinsam anteilig verkleinert.

## Lademodus für das E-Auto (15.12.2026)

Eine Wahl mit drei Stufen, am Gerät Energiemanagement (`ems_charge_mode`, eigener Reiter mit Listenauswahl), im Widget
«Verbraucher» und per Flow (`ems_charge_mode_set`, Auslöser `ems_charge_mode_changed`):

- **Automatik** (`auto`): PV-Überschuss, dazu günstige Viertelstunden bis zum Ziel aus Wochenplan oder «heute/morgen».
- **Nur Überschuss** (`surplus`): entspricht «Netz nachladen» aus; das Ziel kann verfehlt werden.
- **Sofort laden** (`now`): entspricht dem Schalter «Sofort laden» (inkl. Grenze «bis % / kWh»). Endet beim Abstecken, danach gilt
  wieder der Modus davor.

Ohne eingerichtetes Auto plant «Automatik» nichts und lädt wie «Nur Überschuss»; das Widget sagt das. Die Schalter «Nur Solar»
und «Sofort laden» im Widget entfallen, «Morgen nicht laden» bleibt. Der Schalter «Sofort laden» am Gerät und seine Flow-Karten bleiben.

## PV-Verlauf je Viertelstunde (15.12.2026, Schritt 1 für eine Abschattungs-Erkennung)

Anlass: Bei Wald oder Nachbarhaus im Südwesten bricht die Leistung im Winter am Nachmittag abrupt ein (am 15.12. von 3.3 kW um
13:45 auf 0.45 kW um 14:00), die Prognose kennt den Horizont nicht und rechnet weiter mit voller Sonne (4.9 kWh prognostiziert,
0.5 kWh gemessen).

`lib/ems/PvHistory.js` zeichnet je abgeschlossener Viertelstunde auf: Prognose (kW, roh: ohne Korrekturfaktor und ohne
Tages-Nachführung, `PvFeed.rawKwAt`) und gemessene Leistung (Mittel aus dem Planverlauf). **Opt-in** (`pv.history`, Standard aus,
Schalter unter Solarprognose → «PV-Verlauf je Viertelstunde»). Je Tag `{ s, f[], a[] }` (92/96/100 Einträge), gespeichert nur der
Teil mit Sonne (`o` = erster Index). 60 Tage roh (Speicher `pvHistory`), ältere Tage werden zu einem Tageswert
`[Prognose kWh, gemessen kWh, Viertelstunden]` verdichtet (Speicher `pvDaily`, rund 30 Byte je Tag, 20 Jahre). Geschrieben höchstens alle
30 Minuten und beim Beenden; die Einstellungen zeigen Tage und Grösse und haben einen Löschen-Knopf (`POST /ems/pv-history/clear`).
Nur wenn die Solarleistung gemessen wird und eine frische Prognose da ist. Die Daten bleiben auf dem Homey.

**Sonnenstand:** `sunPosition(ms, lat, lon)` in `lib/ems/SolarCurve.js` (NOAA-Näherung, Azimut ab Norden, Süden = 180°), Ort aus
`homey.geolocation` (`PvFeed.geo()`). **Einbruch-Hinweis** (nur Anzeige, `PvHistory.findDrop`): erster Zeitpunkt, ab dem die Messung
vier Viertelstunden lang unter 40 % des üblichen Verhältnisses Messung/Prognose des Tages liegt, nachdem sie davor bei mindestens 70 % lag;
nur Viertelstunden ab 0.5 kW Prognose, mindestens 16 davon. Dazu Richtung und Höhe der Sonne.

**Warum nicht in `/userdata`:** die Doku nennt es nur für Homey Pro, die Dateien sind über eine Adresse des Homey abrufbar, und zu
Grösse, Update, Deinstallation und Backup steht nichts. Darum Einstellungen mit kompakter, abgeschnittener Form.

**Noch nicht gebaut (Baustein 3 bis 5):** ein selbstlernendes Modell der Abschattung (Tabelle nach Sonnenstand, nach Jahreszeit getrennt, dauerhaft, nur beobachten, Korrektur erst nach Selbstprüfung wie bei der Plan-Genauigkeit, Sicherung in der Datensicherung). Es wird über Jahre lernen, Rohdaten braucht es dafür nicht dauerhaft. Anforderungen: Anforderungen aus der
Besprechung: allgemein für alle Nutzer, **Opt-in (Standard aus)**, Standort aus der Homey-Einstellung (`homey.geolocation`,
wie bei Sonnenaufgang/-untergang), Handeingabe als Alternative. Entweder gelernt (Verhältnis Messung/Prognose je Sonnenstand
aus Richtung und Höhe, Median über mehrere Tage, nur Abschlag, kein Aufschlag) oder als einfache Einstellung («Sonne weg unter
X° in Richtung Y»). Über die Sonnenhöhe löst sich die Wirkung im Frühling von selbst auf.

## Prüfung vom 15.12.2026 (sechsfache Durchsicht, nur lesend, danach Paket P1 bis P5)

Gelesen wurden Geräte und Einstellungen, Widgets, Tests, Datensicherung, schreibende Wege und Speicher. Behoben (mit Tests):

- **Einstellungsseite (P1):** «Mindest-Gewinn je kWh» wird gespeichert; Wochenplan und Tageseintrag des Autos (der Lademodus steckt darin) werden beim
  Speichern nicht mehr mitgeschickt und beim Auffrischen vom Server übernommen, ebenso Ein/Aus von SG-Ready und Warmwasser und ein von Hand gesetzter
  Prognose-Faktor; ein Verbraucher aus den Zählerständen mit gewähltem Gerät wird gesteuert; die Symbol-Wahl speichert keine offenen Eingaben mit; ein
  Fehler beim Speichern der Kosten-Zähler steht da.
- **EMS aus (P2):** «Jetzt rechnen», «Programm starten», Automatik und SG-Ready/Warmwasser starten/pausieren gehen nur bei laufendem EMS
  (`_requireActive`); die Batterie wird auch nach «Normal» mit gesperrter Entladung freigegeben (`batterySent = normal_locked`, übersteht einen
  Neustart); die Wallbox wird beim Ausschalten, bei Silent oder «Befehle senden» aus gestoppt, wenn die App selbst geladen hat
  (`_releaseCharger`); ein fehlgeschlagener «aus»-Befehl lässt das Gerät nicht als von Hand eingeschaltet gelten (Wiederholung im nächsten Lauf);
  der Hausanschluss-Abwurf der Wallbox gilt nur bei eingeschalteter Wallbox-Steuerung.
- **Wiederherstellen (P3):** «Befehle senden» (alle Bereiche), «Sofort laden» und Notstrom-Reserve sind nach einer Wiederherstellung aus
  (`withoutLiveSwitches`); die ersetzte EMS-Konfiguration gibt frei, plant neu und führt das Gerät nach (`EmsController.configReplaced`).
- **Widgets (P4):** Hausanschluss zeigt bei ausgeschaltetem EMS einen Hinweis und markiert veraltete Werte (älter als 5 Minuten); das Verbraucher-Widget
  zeichnet während einer offenen Bestätigung nicht neu; das Protokoll beschriftet Wallbox-Einträge nach dem Stand zum Zeitpunkt (`live` im Eintrag).
- **Tests (P5):** Silent schlägt live (Verbraucher, SG-Ready, Warmwasser), erster Lauf nur beobachten, Netzbezugsgrenze, einphasig höchstens 16 A,
  Anlauf-Wache, Hausanschluss-Grenzen, Prognose-Sperre. Jeder neue Test wurde gegen eine absichtlich eingebaute Abweichung geprüft.

Offen (bewusst nicht umgesetzt): Widget «Verbraucher» ohne «EMS aus»-Hinweis, Hinweis bei «Sofort laden» (Ende-Bedingungen), Sicherung kennt neuere
Formatversionen nicht, unbekannte Felder in der Sicherung, Schreibhäufigkeit (`planLog` alle 2 Minuten, Kosten bei jeder Zählermeldung: zuerst messen),
Freigabe beim Beenden der App, doppelte Batterie-Timer bei `putConfig` während eines Laufs (nicht nachgestellt).

## Ladeprotokoll (16.12.2026)

`lib/ems/ChargeLog.js`: ein Vorgang läuft vom ersten Laden (ab 500 W; bis 0.9.6 vom Anstecken) bis zum Abstecken oder bis das Laden zu Ende ist (Ladeziel erreicht und 5 Minuten unter 500 W, sonst 30 Minuten unter 500 W; der Bericht kommt dann sofort mit dem Ende der Ladung als Endzeit, ein späteres Laden ist ein neuer Vorgang; 18.12.2026), auch wenn das EMS die Wallbox nicht steuert (nötig: EMS aktiv,
Wallbox gewählt). Je Lauf (angesteckt höchstens alle 30 s, ausser bei festem Rhythmus) wird die Energie aufgeteilt: Netzbezug zuerst dem
Auto, dann Batterie-Entladung, der Rest ist Sonne; ohne Netzmessung «unbekannt». Netzkosten zum Preis der Viertelstunde (inkl. MWST),
entgangene Einspeisevergütung des Solaranteils separat. Gespeichert werden die letzten 200 Vorgänge (`chargeSessions`); ein Neustart
unterbricht nicht, eine Lücke wird höchstens 6 Minuten hochgerechnet. Nur angesteckt (unter 0.1 kWh) gibt keinen Eintrag. Am Ende feuert
der Geräte-Auslöser «Ein Ladevorgang ist beendet» (kWh, Solaranteil, Netzkosten, Dauer, Ladedauer `charge_minutes` ab 500 W, Durchschnittspreis `avg_price` in Rp./kWh, Ladestand `soc_from`/`soc_to`; 0 = unbekannt). Der Solaranteil ist nie grösser als die gemessene Solarleistung der Anlage (Eintrag «Solarleistung» im Wechselrichter-Gerät, nicht die Wirkleistung am Ausgang, die bei Hybrid-Wechselrichtern die Batterie enthält): was Netz-, Batterie- und Zählerwerte nicht erklären (Messunschärfe beim Anstecken), zählt zum Netz (18.12.2026). `/ems/shadow` liefert `chargeLog`.

Anzeige: Zeile je beendetem Vorgang im Protokoll (Widget und Einstellungen). Im Widget «Verbraucher» stehen beim Auto Leistung, Ampere und Phasen,
der laufende Vorgang und die Monatssumme. In den Einstellungen beim Auto «Ladevorgänge» (Monatssumme, die letzten 20, «CSV kopieren» über
`GET /ems/charge-log` mit allen gespeicherten). Ein eigenes Auto-Widget gibt es bewusst nicht (zu viel Überschneidung).

**Geplante Pausen (0.9.7, 29.12.2026):** Enthält der Vorgang geplantes Netzladen (`planned`) und will der Plan bis zur Abfahrt noch weiterladen (`goalAt` aus `_chargeGoalAt`, Zustand `planned` oder `short`, nur wenn die App
die Wallbox live steuert), beendet eine Pause den Vorgang nicht. Der Bericht kommt beim Ziel, nach der Abfahrtszeit (dann gelten wieder die 30 Minuten) oder beim
Abstecken. Reines Laden mit Sonne bleibt ein eigener Vorgang (Ende nach 30 Minuten wie bisher), auch wenn für die Nacht noch Netzladen geplant ist oder es in einer
geplanten Pause ab 30 Minuten beginnt. Liegen weniger als 30 Minuten dazwischen, ist es ein Vorgang. Anlass: In der Nacht auf den 29.12. pausierte der Plan
03:00–03:30 (teurer), und es gab zwei Berichte für eine Ladung. Endet ein Vorgang nach einer Pause ab 5 Minuten, gilt das letzte Laden als Ende, nicht das Abstecken.
Protokoll, Tabelle und CSV zeigen den Durchschnittspreis der Netzenergie (`avgRp`); bei Vorgängen ohne diesen Wert steht «–».

Noch offen: Aufnahme in die Datensicherung.

## Korrekturen aus dem Review vor 0.9.2 (17.12.2026)

- Die Preise werden auch ohne Hausbatterie geladen (Ladeprotokoll, Programm-Geräte, SG-Ready).
- Steuert die App Wallbox oder Batterie live, läuft die Wallbox-Rechnung mindestens alle 30 s (fester Rhythmus aus den Einstellungen geht vor).
- Ist die Wallbox nicht lesbar, bleibt die Entladesperre bestehen (höchstens 30 Minuten). Batterie abwählen hebt sie auf.
- Beim Mitrechnen der Ladeenergie zählen Lücken bis 6 Minuten voll.
- Ein Ziel für «Heute» mit vergangener Zeit wird abgelehnt.
- «Ziel erreicht» löst nach einem kurz nicht lesbaren Ladestand nicht erneut aus. Die Warnung «Wallbox lädt nicht» kommt je Einstecken nur einmal.

- **Netzzähler nicht verfügbar (18.12.2026):** Homey behält bei einem ausgefallenen Gerät den letzten Wert (auf der echten Anlage geprüft). Ist der Netzzähler (auch als Hausverbrauch oder Phasenströme) nicht verfügbar, zählt er als «nicht lesbar»: Status «Netzzähler nicht lesbar», nach 60 Sekunden Mindeststrom, nach 5 Minuten Stopp. PV, Batterie und Wallbox: siehe «Ausgefallene Geräte» weiter unten (seit 0.9.3).

## Korrekturen aus der Prüfung nach 0.9.2 (23.12.2026)

Tests: `test/ems-review-0-9-3.test.js`.

**Hausanschluss-Schutz**
- Läuft ein Gerät der Liste nach dem Befehl weiter, wird das Ausschalten alle 30 s wiederholt, solange die Überlast dauert (nur live). Zuerst kommen die Einträge an die Reihe, die noch keinen Befehl bekommen haben. Ein Flow ohne Rückmeldung wird nur nach einem Fehler wiederholt.
- Scheitert der Befehl oder läuft das Gerät nach drei Befehlen (rund 90 s) noch, gilt es nicht als «aus»: Fehler «… lässt sich nicht ausschalten» (Status, Timeline, Auslöser «Problem»), im Protokoll ein Eintrag statt einer Zeile je Versuch. Steht das Gerät danach, kommt «ausgeschaltet» dazu.
- Ein eigener Phasenzähler, der nicht verfügbar ist, zählt wie der Netzzähler als «nicht lesbar» und wird nach 5 Minuten gemeldet. Die zuletzt gerechnete Grenze der Wallbox gilt so lange weiter.
- Ist zu wenig Strom für das Laden frei, geht ein Stopp raus, nicht einer je Lauf. Lädt die Wallbox trotzdem weiter, wird er alle 30 s wiederholt.

**Hausbatterie**
- Ist der Ladestand nicht lesbar, bleibt der letzte Modus höchstens 30 Minuten bestehen («SoC unbekannt - letzter Modus bleibt»), «Laden» nur in geplanten Viertelstunden. Nach einem Neustart gilt ein zuletzt gesendetes «Halten». Danach wie bisher «Normal», aber ohne dass dieses «Normal» die nächste Planung beeinflusst.
- Speichern während eines Batterie-Laufs erzeugt keinen zweiten Timer mehr. Nach dem Ausschalten des EMS sendet auch ein noch laufender Durchgang keinen Batteriebefehl.

**E-Auto**
- Die Regel «höchstens 2 Prozentpunkte: kein Netzladen» galt nur in 0.9.3. Sie war nicht mit Messungen belegt und ist seit 0.9.4 entfernt.
- Ladebericht: Beim Abstecken zählt der mitgerechnete Ladestand, ausser das Auto hat inzwischen einen neuen gemeldet.
- Ist der Ladestand der Hausbatterie nicht lesbar, steht bei der Wallbox «Batterie nicht lesbar» statt «0% < 70%».

**Andere Geräte**
- Läuft das Gerät noch? Nach dem Befehl zählt sein Schalter (onoff, sonst Thermostat-Modus), nicht die Leistung: Standby über 50 W ist kein Fehlschlag. Ohne Schalter zählt die Leistung. Mit eigenem Aus-Flow genügt auch, dass keine Leistung mehr fliesst.
- Ladestand der Hausbatterie: Werte mit dem Bereich 0 bis 1 werden wie beim Auto zu Prozent. Gibt das Gerät keinen Bereich an, wird nichts umgerechnet.
- «Kein Auto angesteckt»: mehr Wörter, Gross- und Kleinschreibung, Leerzeichen und Bindestriche egal (`chargerConnected` in `Inputs.js`). Unbekannte Wörter gelten als angesteckt.
- Einstellungen → Wallbox → Erweitert: «Einphasig angeschlossen an» (Phase 1 bis 3), nur sichtbar, wenn die Wallbox einphasig laden kann.
- Offen: Zähler, die pro Phase nur Watt statt Ampere liefern, sind im Schutz nicht wählbar.

## Ausgefallene Geräte und gescheiterte Freigabe (0.9.3, 23.12.2026)

Tests: `test/ems-away-release.test.js`.

**Ausgefallene Geräte.** Es zählt nur, was Homey als «nicht verfügbar» meldet (`available === false`). Das Alter eines Werts zählt nicht: viele Geräte melden nur Änderungen und schweigen stundenlang, obwohl sie in Ordnung sind. Die Werte sind dann unbekannt (`Inputs.chargerInputs`, `Inputs.battery`), die Ausnahmen stehen in `EmsRunner._settleAway`:
- **PV:** Liegt die Prognose für jetzt unter 0.1 kW (ohne Prognose: letzter Wert unter 50 W), schläft der Wechselrichter: 0 W. Sonst ist der Wert unbekannt (`pvMissing`), die Zeit zählt in PV- und Plan-Genauigkeit als Lücke (über 60 Minuten zählt der Tag nicht) und die Franken-Auswertung überspringt sie.
- **Batterie:** Modus wie bei fehlendem Ladestand (höchstens 30 Minuten der letzte, dann «Normal»). Für Wallbox und Verbraucher gilt der letzte Ladestand 30 Minuten weiter, danach ist er unbekannt. Die Leistung ist sofort unbekannt, aus der Batterie wird nichts beansprucht. Meldung «Batterie nicht lesbar» nach 2 Minuten.
- **Wallbox:** keine Befehle, auch kein geplantes Laden oder «Sofort laden». Ein laufendes Laden bleibt 30 Minuten unberührt, danach greift der Notfallschutz (`failSafe`: nach 60 s Mindeststrom, nach 5 min Stopp). Der Hausanschluss-Schutz rechnet mit der letzten Leistung weiter und drosselt oder stoppt bei Überlast trotzdem. Fällt auch der Netzzähler aus, gilt der Notfallschutz sofort. Energie, die während des Ausfalls geladen wird, zählt nur bis 6 Minuten mit.

**Gescheiterte Freigabe.** Scheitert ein Befehl beim Freigeben (EMS aus, Testmodus, «Befehle senden» aus), folgen neue Versuche 1, 5 und 15 Minuten nach dem Fehlschlag (`EmsController._retryRelease`), auch bei ausgeschaltetem EMS. Danach kommen einmal eine Timeline-Meldung und der Auslöser «Ein Fehler ist aufgetreten» mit dem Bereich. Offene Freigaben stehen in `ems.releasePending` (mit der Konfiguration vor dem Wechsel); ein Neustart beginnt die Reihe neu. Wird der Bereich wieder gesteuert, entfällt die Freigabe. Als gescheitert gilt nur, was Homey der App meldet (Fehler, Zeitüberschreitung). Ob der Flow das Gerät wirklich umgestellt hat, sieht die App hier nicht.

## Referenztarif: Schutz beim Eintragen (0.9.4, 24.12.2026)

Anlass: Beim Eintragen des Tarifs 2027 wurde das Datum des Zeitraums 2026 überschrieben statt «Zeitraum hinzufügen»
benutzt. Die App speicherte das ohne Hinweis, der Vergleich war für alle Tage leer (die Zählerwerte bleiben erhalten,
verglichen wird erst beim Auswerten). Prüfung und Titel stehen in `settings/refs.js` (reine Funktionen):

- Titel je Zeitraum («1.1.2026 bis 31.12.2026 · gilt heute»), neue Zeiträume ohne Datum sind farbig umrandet.
- Fehler: neuer Zeitraum ohne Datum neben anderen, zwei Zeiträume ohne Datum, doppeltes Datum.
- Warnung mit zweitem Klick («Trotzdem speichern»): Tage zwischen dem ersten erfassten Tag und heute ohne Tarif, oder
  ein laufender Zeitraum, dessen Datum nach hinten geschoben wurde (der Tarif davor gälte still weiter).
- Gespeicherte Zeiträume werden erst beim zweiten Klick entfernt.
- Neueste zuoberst. Abgelaufene Zeiträume sind eingeklappt, die App löscht sie nie selbst: Die alten Tage (366) werden
  jedes Mal mit dem Tarif von damals verglichen. Ohne erfasste Tage steht dort «wird nicht mehr gebraucht».

## Messprotokoll zum Ladestand des Autos (0.9.4, 24.12.2026)

`lib/ems/CarSocLog.js`, Tests `test/ems-car-soc-log.test.js`. Reine Aufzeichnung, kein Entscheid hängt daran.

**Warum:** Zwischen zwei Meldungen des Autos rechnet die App den Ladestand mit einem festen Anteil von 0.9 der Wallbox-Energie
fort (`CAR_CHARGE_EFFICIENCY`). Dieser Wert ist nie gemessen worden. Drei Nächte zeigen (Auto mit 54 kWh, Ladestand gegen
Zähler der Wallbox): 17.12. 71.0 → 90.1 % mit 11.9 kWh (87 %), 18.12. 79.8 → 90.0 % mit 7.1 kWh (77 %), 24.12. 86.6 → 89.7 %
mit 2.5 kWh (68 %). Auch die Regel «höchstens 2 Prozentpunkte: kein Netzladen» (0.9.3)
entstand ohne Messung und ist entfernt: Solange das Ziel nicht erreicht ist, wird Netzladen geplant. Belegt sind zwei kurze
Neustarts am 18.12. (0.2 und 0.1 kWh); der Auslöser «Das E-Auto hat sein Ziel erreicht» kommt trotzdem nur einmal je Abfahrt
und Ziel, nach dem Abstecken wieder.

**Was:** je Meldung des Autos sowie bei Beginn und Ende der Ladeleistung der gemeldete Stand, der gerechnete Stand (bei einer
Meldung der letzte davor), die gerechnete Energie und der Zählerstand der Wallbox. Abruf: `GET /ems/charge-log`, Feld `carLog`
(die letzten 300 Einträge). Erst mit diesen Daten wird der Anteil von 0.9 neu entschieden.

## Netzladen des Autos ohne Unterbrüche (0.9.4, 25.12.2026)

`carPlan` (`lib/ems/planner/carSchedule.js`), `EmsRunner._carTarget`, Tests `test/ems-car-quarter.test.js` (echte Preise der Nacht).

**Befund:** In der Nacht auf den 25.12. startete das Laden viermal (03:30, 03:33, 03:45, 04:15) statt einmal. Zwei Gründe:
- Sobald der Rest in eine Viertelstunde passte, fiel die laufende, etwas teurere aus dem Plan.
- Die Ladezeit wurde mit der Energie im Auto gerechnet statt mit der an der Wallbox. Um 04:00 fehlte darum noch etwas.

**Regel:**
- Eine begonnene Viertelstunde läuft zu Ende (`runningQ`), höchstens bis zum Ziel. Der Rest wird ab der nächsten Viertelstunde geplant, abzüglich
  dessen, was die laufende noch liefert. Ausgesteckt, andere Abfahrt oder anderes Ziel: neu geplant. Der Merker wird nicht gespeichert.
- Ladezeit = benötigte Energie / 0.9 / Ladeleistung (`CAR_CHARGE_EFFICIENCY`). Die angezeigten kWh bleiben die des Autos. Die feste Energiemenge
  ohne Ladestand ist an der Wallbox gemessen, dort kommt kein Verlust dazu.

**Nachgespielt** (dieselbe Nacht, Meldung alle 3 bis 10 Minuten): vorher 3 bis 5 Starts, jetzt 1, wenn mindestens 87 % der Energie ankommen, sonst 2.
Der zweite Start bleibt, wenn mehr verloren geht als angenommen: Die App hält das Ziel für erreicht, die nächste Meldung liegt darunter.
Meldet das Auto nur alle 27 Minuten, sind es bis zu 3 Starts, bei 68 % Ankunft bis zu 4. Gemessen am 25.12.: 84.3 → 90.0 % mit 3.94 kWh (78 %).

## Fehlalarm beim Anlaufen der Wallbox (0.9.4, 24.12.2026)

Gemessen am 24.12.: 11:38:35 Phasen 29.7 / 24.5 / 32.5 A (davor 15.1 / 9.9 / 18.0 A), 11:38:41 meldete die Wallbox erst 4506 W. Daraus
rechnete der Schutz 10 A frei, drosselte und meldete «überlastet», 18 s später galten wieder 16 A. Dasselbe um 11:30:24 (26.2 A, 2591 W,
13 A). Keine Phase lag über der Grenze von 36 A (Höchstwert 34.1 A).

- `settleCap` in `lib/ems/planner/fuse.js`: Liegt keine Phase über der Grenze, drosselt ein tieferer Wert ein laufendes Laden erst, wenn
  er 10 s lang besteht (der Lauf kommt beim Laden alle 15 s). Bis dahin bleibt der befohlene Strom, erhöht wird er nicht.
- Bei gemessener Überlast (eine Phase über der Grenze) und vor dem Start gilt der Wert sofort.
- Tests: `test/ems-fuse-ramp.test.js`.

## Netzladen des Autos ohne Preise von morgen (0.9.4, 24.12.2026)

Fehlen die Preise bis zur Abfahrt, setzt `withEstimates` in `carSchedule.js` für die unbekannte Zeit die Preise von 24 Stunden davor ein.
Mit den echten Preisen wird neu geplant. Fehlt einer davon (neu eingerichtet), gilt die alte Regel (höchstens 10 % über der günstigsten bekannten
Viertelstunde). Reichen die Preise 12 Stunden oder mehr nicht bis zur Abfahrt, wird weiter anteilig geplant.

Nachgerechnet mit echten Preisen (12 Nächte bis 24.12., 20 kWh mit 11 kW, ab 11 Uhr angesteckt): 14.3 → 13.6 Rp./kWh. «Immer warten» ergibt
dasselbe, wäre aber teurer, sobald der Mittag günstiger ist als die Nacht (erfundene Gegenprobe: 24.4 statt 13.4 Rp./kWh). Daten aus Sommer
und Frühling fehlen. Tests: `test/ems-car-estimate.test.js` mit `test/fixtures/prices-2026-12-24.json`.

## Wallbox ohne Auto sperren (0.9.4, 24.12.2026)

Einstellung `charger.plugLock` («Beim Einstecken nicht von selbst laden», Standard ein, greift nur mit «Befehle senden»), `lib/ems/planner/plugLock.js`, Tests
`test/ems-plug-lock.test.js`.

**Gemessen an einer Wallbox im Grundmodus:** Nach einem Stopp ist sie gesperrt. 30 s nach dem Abstecken hebt sie die Sperre selbst auf
und lädt das nächste eingesteckte Auto sofort: 24.12. ca. 12:07:45 mit 9.9 kW, bis die App um 12:08:02 stoppte (0.04 kWh). Ein Stopp ohne
Auto (13:31:33) blieb beim Einstecken (13:33:03) bestehen, es floss kein Strom.

- Kein Auto angesteckt, `evcharger_charging` = true und keine Leistung: Befehl «Laden stoppen». Höchstens drei Versuche je Abstecken im Abstand von
  60 s, danach Warnung. Nicht bei «Sofort laden» und nicht, wenn die Wallbox ihren Zustand nicht meldet.
- Ohne `evcharger_charging` erscheint die Einstellung nicht.
- Einstellung aus, EMS aus, Testmodus oder «Befehle senden» aus: Die eigene Sperre (`plugLock` im Speicher) wird mit «Laden starten» aufgehoben,
  solange kein Auto angesteckt ist.
- **Warum Standard ein:** Einen Selbststart stoppt die App ohnehin (ohne Überschuss sofort), danach ist die Wallbox genauso gesperrt. Die Sperre schafft
  also kein neues Ausfallrisiko, sie verhindert nur die Sekunden Laden mit voller Leistung.
- Laufen Homey oder die App nicht, bleibt die Wallbox gesperrt. Beim Testgerät löst sich die Sperre beim nächsten Abstecken von selbst.
- **An der echten Wallbox geprüft (24.12.2026):** Abgesteckt, um 14:12:16 gesperrt (vorher mindestens 40 s frei), Sperre hielt. Einstellung aus: um
  14:16:04 frei, die Wallbox steht danach auf «Laden erzwingen» statt «neutral». Wieder ein: 14:19:53 gesperrt, nach dem Einstecken 97 s lang 0 W.
- Nur an einem Modell geprüft. Homey beschreibt `evcharger_charging` als «Wird aufgeladen». Im Quellcode von vier anderen Wallbox-Apps (gelesen am
  24.12.2026) bedeutet der Wert «lädt gerade»: Ohne Auto ist er false und die App sendet nichts. Lädt so eine Wallbox beim Einstecken von selbst, stoppt
  die normale Regelung sie kurz danach, sofern kein Laden vorgesehen ist. Der Hinweistext sagt das. Ein Stopp auf Verdacht wird bewusst nicht gesendet:
  Was er ohne Auto bewirkt, ist je nach Modell ungeklärt.

## Prognose-Sperre bei voller Batterie (0.9.5, 25.12.2026)

`lib/ems/planner/forecastGate.js`, Tests `test/ems-gate-full-battery.test.js`.

- Die Sperre soll die Hausbatterie für den Abend füllen. War sie einmal zu, öffnete sie erst mit 1 kWh Reserve über dem Bedarf. Bei voller Batterie
  ist der Bedarf 0: Mit weniger als 1 kWh Rest-Prognose blieb sie also zu, und der Überschuss wäre ins Netz gegangen (im Code gefunden, nicht live gesehen).
- Neu ist sie ab 97 % Batterie offen, in beiden Modi, für Wallbox und Geräte. Sinkt der Ladestand darunter, gilt wieder die
  normale Regel. Eine Hysterese (97/93 %) sparte in der Simulation höchstens einen halben Start in drei Stunden und wurde weggelassen.
- **Auto ab der oberen Grenze der Aufteilung** (`share.socHigh`, samt Prognose-Bonus): die Sperre gilt nicht mehr (`gateHoldsCar` in `planner/charger.js`).
  Anlass: Am 25.12. standen 85 % Batterie und 80 % Anteil an, das Auto bekam trotzdem nichts, und die Anzeige behauptete das Gegenteil. Eine sichtbare
  Einstellung geht jetzt der eingebauten Sperre vor. Folge: An trüben Tagen wird die Batterie öfter nicht ganz voll, wer das nicht will, stellt die obere
  Grenze höher. Zwischen unterer und oberer Grenze schützt die Sperre weiter. Geräte behalten ihren eigenen Schalter «Prognose-Sperre beachten».
- **Fällt die Batterie unter die obere Grenze**, gilt der Anteil an einem schwachen Tag nicht mehr: Ein laufendes Laden mit Sonne stoppt.
  Danach gilt eine Pause von 15 Minuten (`GATE_PAUSE_MS`), sonst startete es an der Grenze immer wieder neu. Gemessen in der Simulation, Starts ohne und
  mit Pause bei wechselnden Wolken: 1/4 kW im 10-Minuten-Wechsel 12 → 5, 1/6 kW 12 → 7, 1/6 kW im 5-Minuten-Wechsel 24 → 9. Flösse der Strom sonst ins
  Netz, gilt der Sonnenrest (siehe unten). Sofortladen und das Laden bis zum Ziel sind nicht betroffen. Bis 0.9.4 lief ein begonnenes Laden immer weiter.
- `shareInfo.held` meldet, dass die Sperre das Auto gerade zurückhält: Die Einstellungen erklären es bei der Aufteilung, Statuszeile und Widget zeigen 0 %.

## Vorrang und Grenzen der Einstellungen (0.9.5, 25.12.2026)

Prüfung aller Sonderregeln mit nachgestellten Fällen. Tests: `test/ems-review-0-9-5.test.js` (28, davon scheitern 27 am Stand 0.9.4), dazu `test/ems-ui.test.js`.

**Entschieden**
- **Sonnenrest geht ins Auto:** Was die Batterie nicht aufnehmen kann und sonst ins Netz ginge, bekommt das Auto, auch unter der unteren Grenze der Aufteilung
  und während der Prognose-Sperre. Die Batterie lädt so schnell wie zuvor. Start ab 2070 W Rest, mit Phasenumschaltung nur einphasig (`shareInfo.rest`).
- **Ziel und Sonne:** Das Ladeziel gilt nur für Strom aus dem Netz.
- **Geräte mit eigener Batterie-Grenze:** Der Schalter «Prognose-Sperre beachten» entscheidet allein. Nur «Aufteilung wie bei der Wallbox» folgt der Regel des Autos.
- **Feuchte-Notlauf:** Bleibt es über der kritischen Schwelle, beginnt nach der Mindest-Pause ein neuer, auch mit Netzstrom.

**Behoben**
- **Aufteilung:** Obere Grenze nicht über der unteren hat den Vorrang der Batterie ganz ausgeschaltet. Jetzt gilt untere Grenze + 1, die Seite sagt es.
- **Wallbox:** Mit Mindeststrom über 6 A und Phasenumschaltung blieb zwischen ein- und dreiphasig eine Lücke ohne Laden. Ein laufendes einphasiges Laden galt beim
  Übernehmen als dreiphasig. «Sofort laden bis x kWh» zählte nach einem Neustart der App von vorne.
- **Auto-Plan:** Sonnige Viertelstunden zählten als ganz gratis, auch wenn die Sonne nur einen Teil der Ladeleistung deckt. Jetzt zählt der Mischpreis (`solarAdjusted`).
- **Batterie:** Am unteren Ladestand (`floorSoc`) nie «Normal», auch ohne Preise. Die Notstrom-Reserve hält die Batterie weiterhin bewusst; ohne live geschaltete
  Batteriesteuerung steht jetzt «ohne Wirkung».
- **SG-Ready:** Grundlage «Einspeisung» schaltete sich durch den eigenen Verbrauch aus. Ohne lesbaren Batteriestand kein neuer Start. Der Grund nennt die
  wirkliche Ursache (warm genug, zu spät, Batterie zu leer). «Zwangsladung erlauben» aus beendet eine laufende.
- **Warmwasser:** Das Verzögern hielt das Programm in der günstigen Stunde auf und gab ohne weitere günstige Stunde erst um 16:00 frei. Der Soll der Wärmepumpe wird nicht
  mehr gesenkt, wenn er höher ist als eingestellt, und danach gilt wieder der Wert von vorher. Einschaltverzögerung höchstens 10 Minuten, sonst startet in
  einer einzelnen günstigen Viertelstunde nie etwas.
- **SG-Ready und Warmwasser:** Eine Simulation hält das andere, echte Programm nicht mehr zurück.
- **Geräte:** Ohne Leistungsmessung läuft ein Gerät, solange überhaupt noch Überschuss da ist. Der Einschalt-Ladestand liegt immer mindestens um die Hysterese über dem Schutz-SoC.
  Geräte mit Programm-Automatik stehen nicht mehr unter «Auftrag planen» (der Auftrag lief dort ins Leere).
- **Einstellungen:** «keines» und ein gelöschtes Datum wurden nicht gespeichert. Zahlen werden sichtbar auf die Grenzen gebracht, mit denen die App rechnet.
  Hinweise bei Werten, die sich widersprechen. Ein gewähltes Gerät, das gerade fehlt, bleibt gewählt.

## Anzeigen der Geräte und Einstellungen (0.9.7, 30.12.2026)

Prüfung beider Geräte und der Einstellungsseite. Tests: `test/device-review-0-9-7.test.js`, dazu `test/ems-ui.test.js`.

- **Gerät «Energiemanagement»:** Fehlt ein Messwert, bleibt der letzte höchstens 5 Minuten stehen und wird dann leer. Ausgeschaltet werden alle Messwerte, der Preis und die
  Prognose sofort leer. Bis zum ersten Lauf (Neustart, Einschalten) bleiben Modus und Überschuss unverändert, sonst löst der Zwischenstand den Auslöser für den Moduswechsel aus.
- **Solar-Überschuss:** Einspeisung ohne den Strom, der gerade aus der Batterie kommt.
- **Preis:** kommt aus den Preisen der laufenden Viertelstunde, auch ohne Batterie, und wird nach jedem Batterie-Lauf nachgeführt.
- **Prognose morgen:** unbekannt ist leer, nicht 0 kWh. Die Einstellungen zeigen heute und morgen mit dem Korrekturfaktor, wie das Gerät.
- **Modus und Text:** «Testmodus · …», wenn das Laden nur gerechnet ist. «Netzbezugsgrenze erreicht» ist `holding`. Ein Haushalt ohne Wallbox ist `idle`, kein Fehler.
  Eine Notstrom-Reserve ohne aktive Batterie-Steuerung sagt «ohne Wirkung».
- **Batterie-Effizienz (`lib/ShadowBattery.js`):** Das Maximum war zu tief, weil die Batterie nur in Schritten von 0.2 kWh entladen durfte (kleiner Hausverbrauch wurde nie
  gedeckt). An 12 von 13 Tagen war die echte Batterie besser als «möglich». Jetzt darf sie je Viertelstunde genau den Bedarf decken oder genau den Überschuss aufnehmen.
  Zweite Ursache: Jeder Tag musste mit 50 % beginnen und enden, eine echte Batterie ist um Mitternacht oft fast leer. Jetzt gilt der beste Ladestand für Mitternacht (`bestDayCost`),
  der Tag muss weiter mindestens mit dem Anfangsstand enden. Gegenprobe mit 13 echten Tagen (17. bis 29.12.): Summe der Tage 39.8 CHF, am Stück gerechnet 39.3 bis 39.9 CHF, erreicht 37.7 CHF.
- **Optionale Werte am Strompreis-Gerät:** Auf «auto» werden sie nur ergänzt, nie von selbst entfernt (Flows und Verlauf).
