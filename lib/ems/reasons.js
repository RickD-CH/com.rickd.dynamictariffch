'use strict';

/**
 * Begründungen der Planung für die Anzeige übersetzen. Die Planer schreiben Deutsch (auch ins Protokoll); übersetzt wird erst
 * beim Ausliefern, darum erscheinen auch ältere Einträge in der Sprache des Nutzers.
 *
 * Je Zeile: [de, en, fr, it]. «#» steht für einen veränderlichen Teil und wird der Reihe nach eingesetzt («{2}» = der zweite Teil,
 * wenn die Reihenfolge abweicht). Eingesetzte Teile werden selbst wieder übersetzt. Zusammengesetzte Texte («a · b», «a - b»)
 * werden an den Trennzeichen zerlegt. Unbekanntes bleibt, wie es ist.
 */
const TEXTS = [
  // ---- Batterie
  ['unterer Ladestand # % erreicht: wird nicht entladen', 'lower level of # % reached: not discharging', 'niveau inférieur de # % atteint : pas de décharge', 'livello inferiore del # % raggiunto: nessuna scarica'],
  ['keine Preise für jetzt', 'no price for right now', 'pas de prix pour maintenant', 'nessun prezzo per adesso'],
  ['keine Preise', 'no prices', 'pas de prix', 'nessun prezzo'],
  ['günstig laden bis # % für teure Zeit ab #', 'cheap charging up to # % for the expensive time from #', 'charge avantageuse jusqu’à # % pour la période chère dès #', 'carica conveniente fino al # % per il periodo caro dalle #'],
  ['günstig laden bis # %', 'cheap charging up to # %', 'charge avantageuse jusqu’à # %', 'carica conveniente fino al # %'],
  ['günstige Zeit: laden', 'cheap time: charging', 'période avantageuse : charge', 'periodo conveniente: carica'],
  ['Ladeviertelstunde zu Ende (bis # %)', 'finishing the charging quarter hour (up to # %)', 'fin du quart d’heure de charge (jusqu’à # %)', 'fine del quarto d’ora di carica (fino al # %)'],
  ['Ladeviertelstunde zu Ende (#)', 'finishing the charging quarter hour (#)', 'fin du quart d’heure de charge (#)', 'fine del quarto d’ora di carica (#)'],
  ['Ladeviertelstunde zu Ende', 'finishing the charging quarter hour', 'fin du quart d’heure de charge', 'fine del quarto d’ora di carica'],
  ['teure Zeit: entladen (Rest der Viertelstunde)', 'expensive time: discharging (rest of the quarter hour)', 'période chère : décharge (reste du quart d’heure)', 'periodo caro: scarica (resto del quarto d’ora)'],
  ['teure Zeit: entladen (Rest bis # %)', 'expensive time: discharging (the rest down to # %)', 'période chère : décharge (le reste jusqu’à # %)', 'periodo caro: scarica (il resto fino al # %)'],
  ['teure Zeit: entladen (Rest bis zur Reserve)', 'expensive time: discharging (the rest down to the reserve)', 'période chère : décharge (le reste jusqu’à la réserve)', 'periodo caro: scarica (il resto fino alla riserva)'],
  ['teure Zeit: Puffer entladen', 'expensive time: discharging the buffer', 'période chère : décharge de la marge', 'periodo caro: scarica del margine'],
  ['teure Zeit: entladen', 'expensive time: discharging', 'période chère : décharge', 'periodo caro: scarica'],
  ['Sonne deckt das Haus', 'the sun covers the house', 'le soleil couvre la maison', 'il sole copre la casa'],
  ['Puffer erreicht (# %), nächstes Laden um #', 'buffer reached (# %), next charging at #', 'marge atteinte (# %), prochaine charge à #', 'margine raggiunto (# %), prossima carica alle #'],
  ['Puffer erreicht (# %)', 'buffer reached (# %)', 'marge atteinte (# %)', 'margine raggiunto (# %)'],
  ['Notstrom-Reserve erreicht (# %), nächstes Laden um #', 'backup reserve reached (# %), next charging at #', 'réserve de secours atteinte (# %), prochaine charge à #', 'riserva di emergenza raggiunta (# %), prossima carica alle #'],
  ['Notstrom-Reserve erreicht (# %)', 'backup reserve reached (# %)', 'réserve de secours atteinte (# %)', 'riserva di emergenza raggiunta (# %)'],
  ['unterer Ladestand erreicht (# %), nächstes Laden um #', 'lower level reached (# %), next charging at #', 'niveau inférieur atteint (# %), prochaine charge à #', 'livello inferiore raggiunto (# %), prossima carica alle #'],
  ['unterer Ladestand erreicht (# %)', 'lower level reached (# %)', 'niveau inférieur atteint (# %)', 'livello inferiore raggiunto (# %)'],
  // bis 0.9.7, steht noch in älteren Protokollen
  ['Reserve erreicht (# %), nächstes Laden um #', 'reserve reached (# %), next charging at #', 'réserve atteinte (# %), prochaine charge à #', 'riserva raggiunta (# %), prossima carica alle #'],
  ['Reserve erreicht (# %)', 'reserve reached (# %)', 'réserve atteinte (# %)', 'riserva raggiunta (# %)'],
  ['Ladung aufsparen für # (# Rp.)', 'saving the charge for # (# Rp.)', 'garder la charge pour # (# ct)', 'conservare la carica per le # (# ct)'],
  ['Ladung aufsparen', 'saving the charge', 'garder la charge', 'conservare la carica'],
  ['Reserve für teure Stunden', 'reserve for expensive hours', 'réserve pour les heures chères', 'riserva per le ore care'],
  ['Batteriesteuerung ausgeschaltet', 'battery control switched off', 'commande de batterie désactivée', 'controllo batteria disattivato'],
  ['SoC unbekannt - Zustand bleibt', 'SoC unknown - state unchanged', 'SoC inconnu - état inchangé', 'SoC sconosciuto - stato invariato'],
  ['SoC unbekannt - letzter Modus bleibt', 'SoC unknown - last mode stays', 'SoC inconnu - dernier mode conservé', 'SoC sconosciuto - ultima modalità mantenuta'],
  ['SoC unbekannt', 'SoC unknown', 'SoC inconnu', 'SoC sconosciuto'],
  ['Notstrom-Reserve: laden bis # %', 'backup reserve: charging up to # %', 'réserve de secours : charge jusqu’à # %', 'riserva di emergenza: carica fino al # %'],
  ['Notstrom-Reserve ohne Wirkung (Batterie-Steuerung aus)', 'backup reserve without effect (battery control off)', 'réserve de secours sans effet (commande de batterie désactivée)', 'riserva di emergenza senza effetto (controllo batteria disattivato)'],
  ['Notstrom-Reserve: hält, bis der SoC wieder bekannt ist', 'backup reserve: holds until the SoC is known again', 'réserve de secours : maintient jusqu’à ce que le SoC soit de nouveau connu', 'riserva di emergenza: mantiene finché il SoC non è di nuovo noto'],
  ['Notstrom-Reserve: hält mind. # %', 'backup reserve: holds at least # %', 'réserve de secours : garde au moins # %', 'riserva di emergenza: mantiene almeno il # %'],
  ['Sonne # kWh, kein Netzladen', 'sun # kWh, no grid charging', 'soleil # kWh, pas de charge réseau', 'sole # kWh, nessuna carica dalla rete'],
  ['nichts zu tun', 'nothing to do', 'rien à faire', 'niente da fare'],
  ['Morgen überbrücken: # % bis Sonne (#)', 'bridging the morning: # % until sun (#)', 'passer la matinée : # % jusqu’au soleil (#)', 'coprire il mattino: # % fino al sole (#)'],
  ['erster Lauf: nur beobachten', 'first pass: only observing', 'premier passage : observation seulement', 'primo passaggio: solo osservazione'],
  ['Wechsel # -> #', 'change # -> #', 'changement # -> #', 'cambio # -> #'],
  ['Wiederholung', 'repeat', 'répétition', 'ripetizione'],
  ['Entladung sperren (Auto lädt)', 'lock discharge (car is charging)', 'bloquer la décharge (la voiture charge)', 'bloccare la scarica (l’auto sta caricando)'],
  ['Auto lädt nicht mehr', 'car no longer charging', 'la voiture ne charge plus', 'l’auto non carica più'],
  ['Auto lädt', 'car is charging', 'la voiture charge', 'l’auto sta caricando'],
  ['Entladung freigeben (Auto lädt nicht mehr)', 'release discharge (car no longer charging)', 'libérer la décharge (la voiture ne charge plus)', 'sbloccare la scarica (l’auto non carica più)'],
  ['Befehl fehlgeschlagen, wird wiederholt', 'command failed, will be repeated', 'échec de la commande, nouvel essai à suivre', 'comando non riuscito, verrà ripetuto'],
  ['eingeschaltet, Bestätigung kam verspätet', 'switched on, confirmation came late', 'activé, confirmation reçue en retard', 'acceso, conferma arrivata in ritardo'],
  ['Gerät hat keinen Ein/Aus-Schalter', 'the device has no on/off switch', 'l’appareil n’a pas d’interrupteur marche/arrêt', 'il dispositivo non ha un interruttore on/off'],
  ['Befehl #: Zeitüberschreitung', 'command #: timeout', 'commande # : délai dépassé', 'comando #: tempo scaduto'],
  ['Wirkungsprüfung', 'effect check', 'contrôle de l’effet', 'controllo dell’effetto'],
  ['Ziel erreicht', 'target reached', 'objectif atteint', 'obiettivo raggiunto'],
  ['fast voll', 'almost full', 'presque pleine', 'quasi piena'],
  ['Anlaufzeit', 'start-up time', 'temps de démarrage', 'tempo di avvio'],
  ['lädt', 'charging', 'en charge', 'in carica'],
  ['Ladestand steigt', 'charge level rising', 'le niveau de charge monte', 'il livello di carica sale'],
  ['Ladestand und Leistung zeigen kein Laden', 'charge level and power show no charging', 'niveau et puissance n’indiquent aucune charge', 'livello e potenza non mostrano alcuna carica'],
  ['keine brauchbaren Messwerte', 'no usable readings', 'pas de mesures exploitables', 'nessuna lettura utilizzabile'],
  ['keine Batterieleistung', 'no battery power reading', 'pas de puissance batterie', 'nessuna potenza batteria'],
  ['Vorzeichen widersprüchlich', 'contradictory signs', 'signes contradictoires', 'segni contraddittori'],
  ['entlädt trotz Sperre', 'discharging despite the lock', 'se décharge malgré le blocage', 'si scarica nonostante il blocco'],
  ['entlädt nicht', 'not discharging', 'ne se décharge pas', 'non si scarica'],

  // ---- Wallbox und E-Auto
  ['Auto lädt mit Sonne ab # % (jetzt # %)', 'car charges from the sun from # % (now # %)', 'la voiture charge au soleil dès # % (actuellement # %)', 'l’auto carica con il sole dal # % (ora # %)'],
  ['vom EMS nicht gesteuert', 'not controlled by the energy management', 'non piloté par la gestion de l’énergie', 'non controllato dalla gestione dell’energia'],
  ['kein EV verbunden', 'no car connected', 'aucune voiture branchée', 'nessuna auto collegata'],
  ['Wallbox gesperrt', 'wallbox locked', 'wallbox verrouillée', 'wallbox bloccata'],
  ['Wallbox lässt sich ohne Auto nicht sperren: beim Einstecken lädt sie von selbst', 'the wallbox cannot be locked without a car: it starts charging by itself when a car is plugged in', 'la wallbox ne peut pas être verrouillée sans voiture : elle charge d’elle-même au branchement', 'la wallbox non si può bloccare senza auto: al collegamento carica da sola'],
  ['Netzbezugsgrenze erreicht', 'grid import limit reached', 'limite de soutirage atteinte', 'limite di prelievo raggiunto'],
  ['# W Überschuss', '# W surplus', '# W d’excédent', '# W di eccedenza'],
  ['kein Überschuss', 'no surplus', 'pas d’excédent', 'nessuna eccedenza'],
  ['Überschuss vorhanden', 'surplus available', 'excédent disponible', 'eccedenza disponibile'],
  ['wartend', 'waiting', 'en attente', 'in attesa'],
  ['Prognose-Sperre - Start zurückgehalten', 'forecast gate - start held back', 'blocage par prévision - démarrage retenu', 'blocco da previsione - avvio trattenuto'],
  ['Prognose-Sperre', 'forecast gate', 'blocage par prévision', 'blocco da previsione'],
  ['Batterie wird geschont', 'battery is being spared', 'la batterie est ménagée', 'la batteria viene risparmiata'],
  ['Überschuss', 'surplus', 'excédent', 'eccedenza'],
  ['Akku voll', 'battery full', 'batterie pleine', 'batteria piena'],
  ['Hausanschluss: auf # A gedrosselt', 'house connection: throttled to # A', 'raccordement : réduit à # A', 'allacciamento: ridotto a # A'],
  ['Hausanschluss: auf # A begrenzt', 'house connection: limited to # A', 'raccordement : limité à # A', 'allacciamento: limitato a # A'],
  ['Hausanschluss: wartet, bis genug Strom frei ist', 'house connection: waiting until enough current is free', 'raccordement : attend qu’il y ait assez de courant libre', 'allacciamento: attende che ci sia abbastanza corrente libera'],
  ['Hausanschluss überlastet: kein Start', 'house connection overloaded: no start', 'raccordement surchargé : pas de démarrage', 'allacciamento sovraccarico: nessun avvio'],
  ['Hausanschluss: gestoppt', 'house connection: stopped', 'raccordement : arrêté', 'allacciamento: fermato'],
  ['Unbekanntes Ziel: #', 'unknown target: #', 'cible inconnue : #', 'destinazione sconosciuta: #'],
  ['Unbekannter Befehl', 'unknown command', 'commande inconnue', 'comando sconosciuto'],
  ['Ladestand unbekannt', 'level unknown', 'niveau inconnu', 'livello sconosciuto'],
  ['Laden gestoppt (5 min ohne Messwert)', 'charging stopped (5 min without a reading)', 'charge arrêtée (5 min sans mesure)', 'carica fermata (5 min senza misura)'],
  ['Mindeststrom (ohne Messwert)', 'minimum current (no reading)', 'courant minimal (sans mesure)', 'corrente minima (senza misura)'],
  ['kein Ziel', 'no target', 'pas d’objectif', 'nessun obiettivo'],
  ['# kWh geladen', '# kWh charged', '# kWh chargés', '# kWh caricati'],
  ['Ladestand des Autos unbekannt', 'car charge level unknown', 'niveau de charge de la voiture inconnu', 'livello di carica dell’auto sconosciuto'],
  ['Batteriegrösse des Autos fehlt', 'car battery size is missing', 'taille de la batterie de la voiture manquante', 'manca la capacità della batteria dell’auto'],
  ['Ziel # % erreicht', 'target # % reached', 'objectif # % atteint', 'obiettivo # % raggiunto'],
  ['nur Solarstrom (noch #)', 'solar only (# to go)', 'solaire uniquement (encore #)', 'solo solare (ancora #)'],
  ['# kWh bis # %', '# kWh up to # %', '# kWh jusqu’à # %', '# kWh fino al # %'],
  ['#, Rest wenn neue Preise da sind', '#, the rest once new prices are in', '#, le reste dès que les nouveaux prix sont là', '#, il resto quando arrivano i nuovi prezzi'],
  ['#, heute aus: Netzladen ab #.#.', '#, today is off: grid charging from #.#.', '#, aujourd’hui désactivé : charge réseau dès le #.#.', '#, oggi disattivato: carica dalla rete dal #.#.'],
  ['#, Netzladen ab #.#.', '#, grid charging from #.#.', '#, charge réseau dès le #.#.', '#, carica dalla rete dal #.#.'],
  ['#, lädt zum Teil schon heute, weil die Zeit ab #.#. nicht reicht', '#, partly charges today because the time from #.#. is not enough', '#, charge déjà en partie aujourd’hui, car le temps dès le #.#. ne suffit pas', '#, carica in parte già oggi, perché il tempo dal #.#. non basta'],
  ['#, lädt schon am ausgeschalteten Tag davor, weil die Zeit sonst nicht reicht', '#, already charges on the switched-off day before because the time would not be enough', '#, charge déjà le jour désactivé précédent, car le temps ne suffirait pas', '#, carica già nel giorno disattivato precedente perché il tempo non basterebbe'],
  ['Auto: # kWh bis #.#. #:# (# kWh)', 'car: # kWh by #.#. #:# (# kWh)', 'voiture : # kWh jusqu’au #.#. #:# (# kWh)', 'auto: # kWh entro il #.#. #:# (# kWh)'],
  ['Auto: # kWh bis #.#. #:#', 'car: # kWh by #.#. #:#', 'voiture : # kWh jusqu’au #.#. #:#', 'auto: # kWh entro il #.#. #:#'],
  ['Auto-Ziel # % bis #.#. #:# (# kWh)', 'car target # % by #.#. #:# (# kWh)', 'objectif voiture # % jusqu’au #.#. #:# (# kWh)', 'obiettivo auto # % entro il #.#. #:# (# kWh)'],
  ['Ladestand # % erreicht', 'charge level # % reached', 'niveau de charge # % atteint', 'livello di carica # % raggiunto'],
  ['Auto abgesteckt', 'car unplugged', 'voiture débranchée', 'auto scollegata'],
  ['nach 60 s ohne Messwert', 'after 60 s without a reading', 'après 60 s sans mesure', 'dopo 60 s senza misura'],

  // ---- Verbraucher
  ['von Hand eingeschaltet - wird nicht gesteuert', 'switched on by hand - not controlled', 'allumé à la main - non piloté', 'acceso a mano - non controllato'],
  ['Notlauf beendet (Zeit abgelaufen)', 'humidity run ended (time is up)', 'marche forcée terminée (temps écoulé)', 'funzionamento forzato terminato (tempo scaduto)'],
  ['Notlauf beendet (Feuchte #% < #%)', 'humidity run ended (humidity #% < #%)', 'marche forcée terminée (humidité #% < #%)', 'funzionamento forzato terminato (umidità #% < #%)'],
  ['Feuchte-Notlauf (noch # min, Feuchte #%)', 'humidity run (# min left, humidity #%)', 'marche forcée humidité (encore # min, humidité #%)', 'funzionamento per umidità (ancora # min, umidità #%)'],
  ['Feuchte-Notlauf (noch # min)', 'humidity run (# min left)', 'marche forcée humidité (encore # min)', 'funzionamento per umidità (ancora # min)'],
  ['Feuchte-Notlauf gestartet (#)', 'humidity run started (#)', 'marche forcée humidité lancée (#)', 'funzionamento per umidità avviato (#)'],
  ['Feuchte #% (ab #%): Notlauf wartet auf den günstigsten Block #', 'humidity #% (from #%): run waits for the cheapest block #', 'humidité #% (dès #%) : attend le bloc le plus avantageux #', 'umidità #% (da #%): attende il blocco più conveniente #'],
  ['Feuchte #% (ab #%): Notlauf wartet auf den günstigsten Block', 'humidity #% (from #%): run waits for the cheapest block', 'humidité #% (dès #%) : attend le bloc le plus avantageux', 'umidità #% (da #%): attende il blocco più conveniente'],
  ['Feuchte #% >= kritisch #%: sofort', 'humidity #% >= critical #%: immediately', 'humidité #% >= critique #% : immédiatement', 'umidità #% >= critica #%: subito'],
  ['Feuchte #% >= #%', 'humidity #% >= #%', 'humidité #% >= #%', 'umidità #% >= #%'],
  ['Akku # % >= # % (frei unter # %)', 'battery # % >= # % (free below # %)', 'batterie # % >= # % (libre sous # %)', 'batteria # % >= # % (libera sotto # %)'],
  ['Akku geladen (frei unter # %)', 'battery charged (free below # %)', 'batterie chargée (libre sous # %)', 'batteria carica (libera sotto # %)'],
  ['Akku # % unter # %: wird geladen', 'battery # % below # %: charging', 'batterie # % sous # % : en charge', 'batteria # % sotto # %: in carica'],
  ['Sicherheit: # min am Stück geladen, Ladestand unverändert # % (Sensor/Bridge prüfen)', 'safety: charged # min in a row, level unchanged at # % (check sensor/bridge)', 'sécurité : # min de charge d’affilée, niveau inchangé à # % (vérifier capteur/bridge)', 'sicurezza: # min di carica di fila, livello invariato al # % (controllare sensore/bridge)'],
  ['Sicherheit: # min am Stück geladen, Ladestand unbekannt', 'safety: charged # min in a row, level unknown', 'sécurité : # min de charge d’affilée, niveau inconnu', 'sicurezza: # min di carica di fila, livello sconosciuto'],
  ['Sicherheit: # min am Stück geladen', 'safety: charged # min in a row', 'sécurité : # min de charge d’affilée', 'sicurezza: # min di carica di fila'],
  ['Sicherheits-Stopp um #', 'safety stop at #', 'arrêt de sécurité à #', 'arresto di sicurezza alle #'],
  ['Auftrag: günstige Viertelstunde', 'job: cheap quarter hour', 'tâche : quart d’heure avantageux', 'ordine: quarto d’ora conveniente'],
  ['Auftrag', 'job', 'tâche', 'ordine'],
  ['Schutz: SoC #% < #%', 'protection: SoC #% < #%', 'protection : SoC #% < #%', 'protezione: SoC #% < #%'],
  ['Keine Hausbatterie gewählt - Modus nach Batterie nicht möglich', 'no home battery selected - battery mode not possible', 'aucune batterie domestique choisie - mode batterie impossible', 'nessuna batteria di casa scelta - modalità batteria impossibile'],
  ['SoC #% >= #%', 'SoC #% >= #%', 'SoC #% >= #%', 'SoC #% >= #%'],
  ['Hartstopp: SoC unter #%', 'hard stop: SoC below #%', 'arrêt strict : SoC sous #%', 'arresto netto: SoC sotto #%'],
  ['Überschuss # W, wartet: ein anderer Verbraucher ist gerade gestartet', 'surplus # W, waiting: another consumer has just started', 'excédent # W, attente : un autre consommateur vient de démarrer', 'eccedenza # W, in attesa: un altro utilizzatore è appena partito'],
  ['Überschuss # W, wartet auf # s', 'surplus # W, waiting for # s', 'excédent # W, attente de # s', 'eccedenza # W, in attesa di # s'],
  ['Überschuss # W < # W', 'surplus # W < # W', 'excédent # W < # W', 'eccedenza # W < # W'],
  ['Überschuss # W', 'surplus # W', 'excédent # W', 'eccedenza # W'],
  ['Netzzähler nicht lesbar: kein Start', 'grid meter not readable: no start', 'compteur réseau illisible : pas de démarrage', 'contatore di rete non leggibile: nessun avvio'],
  ['# (Karenz # s)', '# (grace period # s)', '# (délai de grâce # s)', '# (periodo di tolleranza # s)'],
  ['Überschuss fehlt, ein niedriger priorisierter Verbraucher geht zuerst aus', 'surplus missing, a lower-priority consumer goes off first', 'excédent manquant, un consommateur moins prioritaire s’éteint d’abord', 'manca l’eccedenza, prima si spegne un utilizzatore meno prioritario'],
  ['Überschuss fehlt', 'surplus missing', 'excédent manquant', 'manca l’eccedenza'],
  ['Pause (# min)', 'pause (# min)', 'pause (# min)', 'pausa (# min)'],
  ['Mindestlaufzeit (# min)', 'minimum run time (# min)', 'durée de marche minimale (# min)', 'durata minima (# min)'],
  ['Wird nicht mehr gesteuert: ausgeschaltet', 'no longer controlled: switched off', 'n’est plus piloté : éteint', 'non più controllato: spento'],
  ['Gerät nicht erreichbar', 'device not reachable', 'appareil injoignable', 'dispositivo non raggiungibile'],

  // ---- Programm-Geräte
  ['Automatik abgelaufen: die Startzeit ist vorbei, es wurde nicht gestartet', 'automatic expired: the start time has passed, nothing was started', 'automatisme expiré : l’heure de départ est passée, rien n’a démarré', 'automatico scaduto: l’ora di avvio è passata, non è partito nulla'],
  ['Gerät läuft schon (Status: #): Automatik ausgeschaltet', 'device is already running (status: #): automatic switched off', 'l’appareil tourne déjà (état : #) : automatisme désactivé', 'il dispositivo è già in funzione (stato: #): automatico disattivato'],
  ['Gerät nicht verfügbar (aus oder im Ruhezustand, letzter Status: #)', 'device not available (off or asleep, last status: #)', 'appareil indisponible (éteint ou en veille, dernier état : #)', 'dispositivo non disponibile (spento o in standby, ultimo stato: #)'],
  ['Gerät nicht bereit (Status: #)', 'device not ready (status: #)', 'appareil pas prêt (état : #)', 'dispositivo non pronto (stato: #)'],
  ['Fernbedienung nicht aktiv (#)', 'remote control not active (#)', 'commande à distance inactive (#)', 'controllo remoto non attivo (#)'],
  ['Tür offen (#)', 'door open (#)', 'porte ouverte (#)', 'porta aperta (#)'],
  ['Manuell gestartet', 'started manually', 'démarré manuellement', 'avviato manualmente'],
  ['kürzlich gestartet - wieder ab # möglich', 'started recently - possible again from #', 'démarré récemment - à nouveau possible dès #', 'avviato di recente - di nuovo possibile dalle #'],
  ['bereit - Automatik ausgeschaltet (manuell starten oder Automatik einschalten)', 'ready - automatic off (start manually or switch automatic on)', 'prêt - automatisme désactivé (démarrer à la main ou activer l’automatisme)', 'pronto - automatico disattivato (avvia a mano o attiva l’automatico)'],
  ['Start bei PV-Überschuss (# W)', 'start on PV surplus (# W)', 'démarrage sur excédent PV (# W)', 'avvio con eccedenza FV (# W)'],
  ['wartet auf PV-Überschuss oder die gewählte Zeit (#)', 'waiting for PV surplus or the chosen time (#)', 'attend un excédent PV ou l’heure choisie (#)', 'attende eccedenza FV o l’ora scelta (#)'],
  ['Start: gewählte Zeit erreicht (#)', 'start: chosen time reached (#)', 'démarrage : heure choisie atteinte (#)', 'avvio: ora scelta raggiunta (#)'],
  // ältere Einträge im Protokoll (bis 0.9.0)
  ['Start: maximale Wartezeit erreicht (Preis-Sicherheitsnetz)', 'start: maximum waiting time reached (price safety net)', 'démarrage : délai maximal atteint (filet de sécurité prix)', 'avvio: attesa massima raggiunta (rete di sicurezza prezzo)'],
  ['wartet auf PV-Überschuss oder Preise für die Startzeit', 'waiting for PV surplus or prices for the start time', 'attend un excédent PV ou les prix pour l’heure de départ', 'attende eccedenza FV o i prezzi per l’ora di avvio'],
  ['Start: günstigster #-h-Block im Zeitfenster (#)', 'start: cheapest #-h block in the time window (#)', 'démarrage : bloc de # h le plus avantageux de la plage (#)', 'avvio: blocco di # h più conveniente della fascia (#)'],
  ['Start fehlgeschlagen: neuer Versuch um #', 'start failed: next try at #', 'démarrage échoué : nouvel essai à #', 'avvio fallito: nuovo tentativo alle #'],
  ['Start #-mal fehlgeschlagen', 'start failed # times', 'démarrage échoué # fois', 'avvio fallito # volte'],
  ['Start #-mal fehlgeschlagen: Automatik ausgeschaltet', 'start failed # times: automatic switched off', 'démarrage échoué # fois : automatisme désactivé', 'avvio fallito # volte: automatico disattivato'],
  ['#: Programmstart fehlgeschlagen', '#: program start failed', '# : démarrage du programme échoué', '#: avvio del programma fallito'],
  ['Programmstart fehlgeschlagen: #', 'program start failed: #', 'démarrage du programme échoué : #', 'avvio del programma fallito: #'],

  // ---- Warmwasser und SG-Ready
  ['Pausiert: Soll wieder freigegeben', 'paused: setpoint released', 'en pause : consigne libérée', 'in pausa: setpoint liberato'],
  ['Pausiert (Schalter im Widget)', 'paused (switch in the widget)', 'en pause (interrupteur du widget)', 'in pausa (interruttore nel widget)'],
  ['Warmwasser-Programm läuft', 'hot water program running', 'programme eau chaude en cours', 'programma acqua calda in corso'],
  ['Verzögern braucht einen tieferen Soll als den normalen', 'delaying needs a setpoint below the normal one', 'le report nécessite une consigne plus basse que la normale', 'il ritardo richiede un setpoint più basso di quello normale'],
  ['Keine günstige Stunde mehr bis zur Freigabe: Soll wieder freigegeben', 'no cheap hour left before the release: setpoint released', 'plus d’heure avantageuse avant la libération : consigne libérée', 'nessuna ora conveniente prima del rilascio: setpoint liberato'],
  ['SG-Ready läuft: Soll wieder freigegeben', 'SG-Ready running: setpoint released', 'SG-Ready en marche : consigne libérée', 'SG-Ready attivo: setpoint liberato'],
  ['SG-Ready läuft', 'SG-Ready running', 'SG-Ready en marche', 'SG-Ready attivo'],
  ['Komfort: Warmwasser # °C unter # °C', 'comfort: hot water # °C below # °C', 'confort : eau chaude # °C sous # °C', 'comfort: acqua calda # °C sotto # °C'],
  ['Komfort: Warmwasser unter # °C, nicht verzögern', 'comfort: hot water below # °C, no delay', 'confort : eau chaude sous # °C, pas de report', 'comfort: acqua calda sotto # °C, nessun rinvio'],
  ['Freigabe: Zeit erreicht', 'release: time reached', 'libération : heure atteinte', 'sblocco: ora raggiunta'],
  ['Neuer Tag: Soll wieder freigegeben', 'new day: setpoint released', 'nouveau jour : consigne libérée', 'nuovo giorno: setpoint liberato'],
  ['Sicherheit: länger als 14 Stunden', 'safety: longer than 14 hours', 'sécurité : plus de 14 heures', 'sicurezza: oltre 14 ore'],
  ['Verzögert bis #', 'delayed until #', 'reporté jusqu’à #', 'rinviato fino alle #'],
  ['Verzögern ist aus', 'delay is off', 'le report est désactivé', 'il rinvio è disattivato'],
  ['Wärmepumpe bereitet schon Warmwasser', 'the heat pump is already heating water', 'la pompe à chaleur chauffe déjà l’eau', 'la pompa di calore sta già scaldando l’acqua'],
  ['Heute schon verzögert', 'already delayed today', 'déjà reporté aujourd’hui', 'già rinviato oggi'],
  ['Ausserhalb des Zeitfensters #-#', 'outside the time window #-#', 'hors de la plage horaire #-#', 'fuori dalla fascia oraria #-#'],
  ['Warmwasser-Temperatur oder -Soll unbekannt', 'hot water temperature or setpoint unknown', 'température ou consigne d’eau chaude inconnue', 'temperatura o setpoint dell’acqua calda sconosciuti'],
  ['Warmwasser # °C noch über der Startschwelle # °C', 'hot water # °C still above the start threshold # °C', 'eau chaude # °C encore au-dessus du seuil # °C', 'acqua calda # °C ancora sopra la soglia # °C'],
  ['Freigabezeit schon vorbei', 'release time already passed', 'heure de libération déjà passée', 'ora di sblocco già passata'],
  ['PV-Prognose # kWh: Sonne zuerst, Freigabe #', 'PV forecast # kWh: sun first, release #', 'prévision PV # kWh : soleil d’abord, libération #', 'previsione FV # kWh: prima il sole, sblocco #'],
  ['Wenig Sonne: das Warmwasser-Programm heizt in den günstigen Stunden, Freigabe #', 'little sun: the hot water program heats in the cheap hours, release #', 'peu de soleil : le programme chauffe aux heures avantageuses, libération #', 'poco sole: il programma scalda nelle ore convenienti, sblocco #'],
  ['Wenig Sonne: Freigabe #', 'little sun: release #', 'peu de soleil : libération #', 'poco sole: sblocco #'],
  ['Betriebsart nicht freigegeben', 'operating mode not allowed', 'mode de fonctionnement non autorisé', 'modalità di funzionamento non consentita'],
  ['Zieltemperatur erreicht (# °C)', 'target temperature reached (# °C)', 'température visée atteinte (# °C)', 'temperatura obiettivo raggiunta (# °C)'],
  ['Höchstdauer erreicht (# min)', 'maximum duration reached (# min)', 'durée maximale atteinte (# min)', 'durata massima raggiunta (# min)'],
  ['Start: von Hand', 'start: by hand', 'démarrage : à la main', 'avvio: a mano'],
  ['genug Sonne, aber das Warmwasser ist mit # °C noch warm genug (Start unter # °C)', 'enough sun, but the water is still warm enough at # °C (starts below # °C)', 'assez de soleil, mais l’eau est encore assez chaude avec # °C (démarrage sous # °C)', 'abbastanza sole, ma l’acqua è ancora abbastanza calda con # °C (avvio sotto # °C)'],
  ['genug Sonne, aber nach # Uhr startet nichts mehr', 'enough sun, but nothing starts after #', 'assez de soleil, mais rien ne démarre après #', 'abbastanza sole, ma dopo le # non si avvia più nulla'],
  ['genug Sonne, aber der Ladestand der Batterie ist nicht lesbar', 'enough sun, but the battery level cannot be read', 'assez de soleil, mais le niveau de la batterie n’est pas lisible', 'abbastanza sole, ma il livello della batteria non è leggibile'],
  ['genug Sonne, aber die Batterie hat erst # % (Start ab # %)', 'enough sun, but the battery is only at # % (starts at # %)', 'assez de soleil, mais la batterie n’est qu’à # % (démarrage dès # %)', 'abbastanza sole, ma la batteria è solo al # % (avvio dal # %)'],
  ['Abkühlpause bis #', 'cool-down pause until #', 'pause de refroidissement jusqu’à #', 'pausa di raffreddamento fino alle #'],
  ['wartet auf PV-Überschuss, vollen Akku oder einen günstigen Preis', 'waiting for PV surplus, a full battery or a cheap price', 'attend un excédent PV, une batterie pleine ou un prix avantageux', 'attende eccedenza FV, batteria piena o un prezzo conveniente'],
  ['wartet auf PV-Überschuss oder vollen Akku', 'waiting for PV surplus or a full battery', 'attend un excédent PV ou une batterie pleine', 'attende eccedenza FV o batteria piena'],
  ['wartet auf die günstigsten Stunden', 'waiting for the cheapest hours', 'attend les heures les plus avantageuses', 'attende le ore più convenienti'],
  ['Preis günstig, aber das Warmwasser ist noch warm genug', 'price is cheap, but the water is still warm enough', 'prix avantageux, mais l’eau est encore assez chaude', 'prezzo conveniente, ma l’acqua è ancora abbastanza calda'],
  ['günstige Stunde, aber das Warmwasser ist noch warm genug', 'cheap hour, but the water is still warm enough', 'heure avantageuse, mais l’eau est encore assez chaude', 'ora conveniente, ma l’acqua è ancora abbastanza calda'],
  ['#, aber die Sonne reicht heute voraussichtlich (Prognose # kWh)', '#, but the sun will probably be enough today (forecast # kWh)', '#, mais le soleil devrait suffire aujourd’hui (prévision # kWh)', '#, ma oggi il sole dovrebbe bastare (previsione # kWh)'],
  ['Start: günstiger Strompreis (Warmwasser-Programm)', 'start: cheap electricity price (hot water program)', 'démarrage : prix avantageux (programme eau chaude)', 'avvio: prezzo conveniente (programma acqua calda)'],
  ['Start: günstiger Strompreis', 'start: cheap electricity price', 'démarrage : prix avantageux', 'avvio: prezzo conveniente'],
  ['Start: PV-Überschuss/Akku voll', 'start: PV surplus/battery full', 'démarrage : excédent PV/batterie pleine', 'avvio: eccedenza FV/batteria piena'],
  ['Startbedingung erfüllt - wartet auf die Einschaltverzögerung', 'start condition met - waiting for the on delay', 'condition remplie - attend le délai d’enclenchement', 'condizione soddisfatta - attende il ritardo di inserzione'],
  ['Mindestlaufzeit läuft noch', 'minimum run time still running', 'durée de marche minimale en cours', 'durata minima ancora in corso'],
  ['hält (Bedingungen weiterhin erfüllt)', 'holding (conditions still met)', 'maintenu (conditions toujours remplies)', 'mantiene (condizioni ancora soddisfatte)'],
  ['Bedingungen weggefallen - Ausschaltverzögerung abgelaufen', 'conditions gone - off delay elapsed', 'conditions disparues - délai de coupure écoulé', 'condizioni venute meno - ritardo di disinserzione scaduto'],
  ['Bedingungen kurz weg - Ausschaltverzögerung läuft', 'conditions briefly gone - off delay running', 'conditions brièvement absentes - délai de coupure en cours', 'condizioni assenti per poco - ritardo di disinserzione in corso'],
  ['Preisoptimierung erst ab #', 'price optimisation only from #', 'optimisation des prix seulement dès #', 'ottimizzazione del prezzo solo da #'],
  ['Verzögern braucht die Ausgabe «Warmwasser-Soll» oder die Befehle «verzögern» und «zurück auf Normal»', 'delaying needs the output "hot water setpoint" or the commands "delay" and "back to normal"', 'le report nécessite la sortie « consigne eau chaude » ou les commandes « reporter » et « retour à la normale »', 'il rinvio richiede l’uscita «setpoint acqua calda» o i comandi «rinvia» e «torna normale»'],
  ['Fehler beim Absenken: #', 'error while lowering: #', 'erreur lors de l’abaissement : #', 'errore nell’abbassamento: #'],
  ['Soll ist wieder # °C', 'setpoint is back to # °C', 'consigne revenue à # °C', 'setpoint tornato a # °C'],
  ['Soll zurücksetzen: #', 'resetting setpoint: #', 'réinitialisation de la consigne : #', 'ripristino del setpoint: #'],
  ['Soll steht bei # °C statt # °C, Normalwert nochmals ausgegeben (#. Versuch)', 'setpoint is # °C instead of # °C, normal value sent again (attempt #)', 'consigne à # °C au lieu de # °C, valeur normale renvoyée (essai #)', 'setpoint a # °C invece di # °C, valore normale inviato di nuovo (tentativo #)'],
  ['Soll steht nach 3 Versuchen bei # °C statt # °C', 'after 3 attempts the setpoint is # °C instead of # °C', 'après 3 essais la consigne est à # °C au lieu de # °C', 'dopo 3 tentativi il setpoint è # °C invece di # °C'],
  ['Freigabe: #', 'release: #', 'libération : #', 'sblocco: #'],
  ['Verzögerung beendet', 'delay ended', 'report terminé', 'rinvio terminato'],
  ['WW-Soll # °C ausserhalb 10 bis 60 °C', 'hot water setpoint # °C outside 10 to 60 °C', 'consigne eau chaude # °C hors de 10 à 60 °C', 'setpoint acqua calda # °C fuori da 10 a 60 °C'],
  ['Warmwasser-Programm freigegeben (Modul aus oder geändert)', 'hot water program released (module off or changed)', 'programme eau chaude libéré (module désactivé ou modifié)', 'programma acqua calda liberato (modulo spento o modificato)'],
  ['SG-Ready freigegeben (Modul aus oder geändert)', 'SG-Ready released (module off or changed)', 'SG-Ready libéré (module désactivé ou modifié)', 'SG-Ready liberato (modulo spento o modificato)'],

  // ---- Allgemein, Fehler
  ['Energiemanagement ausgeschaltet - Batterie freigegeben', 'energy management switched off - battery released', 'gestion de l’énergie désactivée - batterie libérée', 'gestione dell’energia disattivata - batteria liberata'],
  ['Freigabe', 'release', 'libération', 'sblocco'],
  ['Phasenströme nicht lesbar', 'phase currents not readable', 'courants de phase illisibles', 'correnti di fase non leggibili'],
  ['Geräte noch nicht gewählt (Einstellungen)', 'devices not selected yet (settings)', 'appareils pas encore choisis (réglages)', 'dispositivi non ancora scelti (impostazioni)'],
  ['Wallbox noch nicht gewählt', 'charger not selected yet', 'borne pas encore choisie', 'wallbox non ancora scelta'],
  ['Netzzähler nicht lesbar', 'grid meter not readable', 'compteur réseau illisible', 'contatore di rete non leggibile'],
  ['Wallbox nicht lesbar', 'charger not readable', 'borne illisible', 'wallbox non leggibile'],
  ['Kein Preis-Gerät gekoppelt', 'no price device paired', 'aucun appareil de prix associé', 'nessun dispositivo prezzi associato'],
  ['Noch keine Preise im Speicher', 'no prices stored yet', 'pas encore de prix enregistrés', 'nessun prezzo ancora memorizzato'],
  ['Eingelieferte PV-Prognose ist veraltet', 'the delivered PV forecast is out of date', 'la prévision PV transmise est périmée', 'la previsione FV fornita è superata'],
  ['Batterie noch nicht gewählt', 'battery not selected yet', 'batterie pas encore choisie', 'batteria non ancora scelta'],
  ['Batterie nicht lesbar', 'battery not readable', 'batterie illisible', 'batteria non leggibile'],
  ['#: Zeitüberschreitung', '#: timeout', '# : délai dépassé', '#: tempo scaduto'],
  ['Grenze überschritten', 'limit exceeded', 'limite dépassée', 'limite superato'],
  ['Wallbox auf # A gedrosselt', 'charger throttled to # A', 'borne réduite à # A', 'wallbox ridotta a # A'],
  ['läuft trotz Befehl weiter', 'keeps running despite the command', 'continue malgré la commande', 'continua nonostante il comando'],
  ['# lässt sich nicht ausschalten', '# cannot be switched off', '# ne peut pas être coupé', '# non si può spegnere'],
  ['# ausgeschaltet', '# switched off', '# éteint', '# spento'],
  ['Ziel-Ladestand ist schon erreicht', 'target charge level already reached', 'niveau visé déjà atteint', 'livello obiettivo già raggiunto'],
  ['Die gewählte Zeit ist vorbei', 'the chosen time has passed', 'l’heure choisie est passée', 'l’ora scelta è passata'],
  ['Ungültige Uhrzeit', 'invalid time', 'heure non valide', 'orario non valido'],
  ['Frist ist schon vorbei', 'the deadline has already passed', 'l’échéance est déjà passée', 'la scadenza è già passata'],
  ['Unbekanntes Modul', 'unknown module', 'module inconnu', 'modulo sconosciuto'],
  ['Wallbox lädt nicht: Lademodus der Wallbox und das Auto prüfen', 'the wallbox is not charging: check its charging mode and the car', 'la wallbox ne charge pas : vérifiez son mode de charge et la voiture', 'la wallbox non carica: controlla la modalità di carica e l’auto'],
  ['Modul ist ausgeschaltet', 'the module is switched off', 'le module est désactivé', 'il modulo è disattivato'],
  ['Kein E-Auto eingerichtet', 'no electric car set up', 'aucune voiture électrique configurée', 'nessuna auto elettrica configurata'],
  ['EMS nicht gestartet', 'energy management not started', 'gestion de l’énergie non démarrée', 'gestione dell’energia non avviata'],
  ['Energiemanagement ist nicht gestartet', 'energy management is not started', 'la gestion de l’énergie n’est pas démarrée', 'la gestione dell’energia non è avviata'],
  ['Energiemanagement nicht bereit', 'energy management not ready', 'gestion de l’énergie pas prête', 'gestione dell’energia non pronta'],
  ['Energiemanagement-Gerät nicht hinzugefügt', 'energy management device not added', 'appareil de gestion de l’énergie non ajouté', 'dispositivo di gestione dell’energia non aggiunto'],
  ['Verbraucher nicht gefunden oder kein Programm-Typ', 'consumer not found or not a program type', 'consommateur introuvable ou pas de type programme', 'utilizzatore non trovato o non di tipo programma'],
  ['Menge fehlt', 'amount is missing', 'quantité manquante', 'manca la quantità'],
  ['Uhrzeit ungültig', 'invalid time', 'heure non valide', 'ora non valida'],
  ['Ziel-Ladestand nur einmalig (jede Woche: Wochenvorlage des E-Autos)', 'target charge level only once (every week: use the weekly template of the car)', 'niveau visé une seule fois (chaque semaine : modèle hebdomadaire de la voiture)', 'livello obiettivo solo una volta (ogni settimana: modello settimanale dell’auto)'],
  ['Gerät nicht gewählt', 'device not selected', 'appareil non choisi', 'dispositivo non scelto'],
  ['Ladestand des E-Autos unbekannt', 'car charge level unknown', 'niveau de charge de la voiture inconnu', 'livello di carica dell’auto sconosciuto'],
  ['Batteriegrösse des E-Autos fehlt', 'car battery size is missing', 'taille de la batterie de la voiture manquante', 'manca la capacità della batteria dell’auto'],
];

const LANG_COL = { en: 1, fr: 2, it: 3 };

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Genaueres zuerst: je mehr fester Text, desto früher
const PATTERNS = TEXTS.map((row) => ({
  row,
  literal: row[0].replace(/#/g, '').length,
  re: new RegExp(`^${row[0].split('#').map(escapeRe).join('(.+?)')}$`),
})).sort((a, b) => b.literal - a.literal);

const SEPARATORS = [' · ', '; ', ' | ', ' - '];

function fill(template, parts) {
  let i = 0;
  return template.replace(/#|\{(\d+)\}/g, (m, n) => (n ? parts[Number(n) - 1] : parts[i++]));
}

function translate(text, lang) {
  const col = LANG_COL[lang];
  if (!col || typeof text !== 'string' || !text) return text;

  const exact = PATTERNS.find((p) => p.re.test(text) && p.literal >= 4);
  if (exact) {
    const parts = text.match(exact.re).slice(1).map((x) => translate(x, lang));
    return fill(exact.row[col], parts);
  }
  for (const sep of SEPARATORS) {
    if (text.includes(sep)) return text.split(sep).map((x) => translate(x, lang)).join(sep);
  }
  const short = PATTERNS.find((p) => p.re.test(text));
  if (short) return fill(short.row[col], text.match(short.re).slice(1).map((x) => translate(x, lang)));
  // «Name: Begründung»
  const at = text.indexOf(': ');
  if (at > 0) {
    const rest = text.slice(at + 2);
    const done = translate(rest, lang);
    if (done !== rest) return `${text.slice(0, at)}: ${done}`;
  }
  return text;
}

/** Schlüssel, deren Texte aus der Planung stammen. */
const TEXT_KEYS = new Set(['reason', 'why', 'note', 'warning', 'error', 'errors', 'step', 'deniedReason', 'pending', 'ended']);

/** Kopie der Daten mit übersetzten Begründungen; die Konfiguration bleibt unberührt. */
function localize(data, lang, key = null) {
  if (!LANG_COL[lang]) return data;
  if (typeof data === 'string') return TEXT_KEYS.has(key) ? translate(data, lang) : data;
  if (Array.isArray(data)) return data.map((x) => localize(x, lang, key));
  if (!data || typeof data !== 'object' || data instanceof Date) return data;
  const out = {};
  for (const [k, v] of Object.entries(data)) out[k] = k === 'config' || k === 'cfg' ? v : localize(v, lang, k);
  return out;
}

/** Sprache des Nutzers (Homey), «de», wenn sie nicht zu lesen ist. */
function userLang(homey) {
  try {
    return homey.i18n.getLanguage() || 'de';
  } catch (e) {
    return 'de';
  }
}

/** API-Antwort bzw. Fehlermeldung in der Sprache des Nutzers. */
async function localized(homey, fn) {
  const lang = userLang(homey);
  try {
    return localize(await fn(), lang);
  } catch (err) {
    const msg = translate(err && err.message, lang);
    if (!err || msg === err.message) throw err;
    throw new Error(msg);
  }
}

module.exports = {
  translate, localize, localized, userLang, TEXTS,
};
