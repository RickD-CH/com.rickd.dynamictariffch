/* Einrichtung der Preise: Schritte «Zähler wählen → Referenztarif → kurz warten».
 * Wird von index.html verwendet: window.SetupGuide. Reine Funktionen (Zustand und HTML),
 * das Öffnen der Abschnitte übernimmt index.html über die Knöpfe mit data-setup-go. */
(function () {
  'use strict';

  var TEXT = {
    de: {
      ndTitle: 'Schritt 1: Preis-Gerät koppeln',
      ndText: 'Noch kein Gerät gekoppelt. Füge in Homey unter «Geräte» → «+» → «Dynamischer Stromtarif CH & EMS» das Gerät «InnoStrom dynamischer Tarif» hinzu und halte deine Stromrechnung bereit (je nach Netzbetreiber brauchst du die Messpunktnummer). Danach erscheinen hier die Preise.',
      meters: 'Zähler wählen', metersD: 'Netzbezug, Einspeisung und optional Batterie. Die App liest die Werte selbst.', metersGo: 'Wählen ›',
      ref: 'Referenztarif eintragen', refD: 'Dein bisheriger Preis aus der Stromrechnung, für den Vergleich.', refGo: 'Eintragen ›',
      wait: 'Kurz warten', waitD: 'Ab der zweiten Meldung werden kWh bewertet.', waitFirst: 'Nächste Ablesung um {time}. kWh werden ab der zweiten Ablesung bewertet.',
      cardTitle: 'Kostenvergleich noch nicht eingerichtet', missingOne: 'Eine Angabe fehlt.', missingTwo: 'Zwei Angaben fehlen.',
      next: 'Nächster Schritt:', dismiss: 'Nicht mehr anzeigen', unsaved: 'Noch nicht gespeichert',
    },
    en: {
      ndTitle: 'Step 1: Pair the price device',
      ndText: 'No device paired yet. In Homey go to Devices → "+" → "Swiss Dynamic Tariff & EMS", add the device "InnoStrom dynamic tariff" and have your electricity bill ready (depending on your grid operator you need the metering point number). The prices then appear here.',
      meters: 'Choose your meters', metersD: 'Grid import, grid export and optionally the battery. The app reads the values itself.', metersGo: 'Choose ›',
      ref: 'Enter the reference tariff', refD: 'Your previous price from the electricity bill, for the comparison.', refGo: 'Enter ›',
      wait: 'Wait a little', waitD: 'From the second report on, kWh are priced.', waitFirst: 'Next reading at {time}. kWh are priced from the second reading on.',
      cardTitle: 'Cost comparison not set up yet', missingOne: 'One entry is missing.', missingTwo: 'Two entries are missing.',
      next: 'Next step:', dismiss: 'Do not show again', unsaved: 'Not saved yet',
    },
    fr: {
      ndTitle: 'Étape 1 : coupler l’appareil de prix',
      ndText: 'Aucun appareil couplé pour l’instant. Dans Homey, sous Appareils → « + » → « Tarif dynamique CH & EMS », ajoutez l’appareil « Tarif dynamique InnoStrom » et gardez votre facture d’électricité à portée de main (selon le gestionnaire de réseau, il faut le numéro du point de mesure). Les prix apparaissent ensuite ici.',
      meters: 'Choisir les compteurs', metersD: 'Soutirage, injection et en option la batterie. L’app lit les valeurs elle-même.', metersGo: 'Choisir ›',
      ref: 'Saisir le tarif de référence', refD: 'Votre ancien prix selon la facture d’électricité, pour la comparaison.', refGo: 'Saisir ›',
      wait: 'Patienter un peu', waitD: 'Les kWh sont évalués à partir du deuxième relevé.', waitFirst: 'Prochain relevé à {time}. Les kWh sont évalués à partir du deuxième relevé.',
      cardTitle: 'Comparaison des coûts pas encore configurée', missingOne: 'Il manque une information.', missingTwo: 'Il manque deux informations.',
      next: 'Prochaine étape :', dismiss: 'Ne plus afficher', unsaved: 'Pas encore enregistré',
    },
    it: {
      ndTitle: 'Passo 1: collegare il dispositivo dei prezzi',
      ndText: 'Nessun dispositivo collegato finora. In Homey, sotto Dispositivi → «+» → «Tariffa dinamica CH & EMS», aggiungi il dispositivo «Tariffa dinamica InnoStrom» e tieni a portata di mano la bolletta (a seconda del gestore di rete serve il numero del punto di misura). I prezzi appaiono poi qui.',
      meters: 'Scegliere i contatori', metersD: 'Prelievo, immissione e facoltativamente la batteria. L’app legge i valori da sé.', metersGo: 'Scegli ›',
      ref: 'Inserire la tariffa di riferimento', refD: 'Il prezzo precedente dalla bolletta, per il confronto.', refGo: 'Inserisci ›',
      wait: 'Attendere un attimo', waitD: 'I kWh vengono valutati dalla seconda lettura.', waitFirst: 'Prossima lettura alle {time}. I kWh vengono valutati dalla seconda lettura.',
      cardTitle: 'Confronto dei costi non ancora configurato', missingOne: 'Manca un dato.', missingTwo: 'Mancano due dati.',
      next: 'Prossimo passo:', dismiss: 'Non mostrare più', unsaved: 'Non ancora salvato',
    },
  };
  var LOCALES = { de: 'de-CH', en: 'en-GB', fr: 'fr-CH', it: 'it-CH' };

  function t(lang) { return TEXT[lang] || TEXT.en; }

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /** Stand der Einrichtung aus den Kostendaten (GET /cost). */
  function state(data) {
    var d = data || {};
    var total = d.total || {};
    var reports = d.reports || {};
    var reported = Object.keys(reports).some(function (k) { return reports[k]; });
    var setup = d.setup || {};
    return {
      meters: Boolean(setup.meters) || reported,
      ref: Boolean(setup.ref || total.configured),
      data: Boolean(total.importKwh > 0 || total.exportKwh > 0),
      nextReadAt: setup.meters ? setup.nextReadAt || null : null,
    };
  }

  function button(target, label) {
    return '<button class="btn setup-go" data-setup-go="' + target + '">' + esc(label) + '</button>';
  }

  function item(n, done, title, detail, action) {
    return '<li class="' + (done ? 'done' : '') + '"><span class="mark">' + (done ? '✓' : n) + '</span><span><div class="t">' + esc(title) + '</div>'
      + (done ? '' : '<div class="d">' + esc(detail) + '</div>' + (action || '')) + '</span></li>';
  }

  /** Die drei Schritte als <li>-Liste; erledigte Schritte zeigen nur den Titel. */
  function checklistHtml(lang, s) {
    var x = t(lang);
    return item(1, s.meters, x.meters, x.metersD, button('meters', x.metersGo))
      + item(2, s.ref, x.ref, x.refD, button('ref', x.refGo))
      + item(3, s.data, x.wait, waitText(lang, s), '');
  }

  /** Zähler gewählt, aber noch keine Werte: sagen, dass gewartet wird. */
  function waitText(lang, s) {
    var x = t(lang);
    if (!s.nextReadAt) return x.waitD;
    var time = new Date(s.nextReadAt).toLocaleTimeString(LOCALES[lang] || 'en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Zurich' });
    return x.waitFirst.replace('{time}', time);
  }

  /** Karte für den Reiter «Kosten», solange es keine Zähler und keine Werte gibt; sonst ''. */
  function costEmptyHtml(lang, s) {
    if (s.meters || s.data) return '';
    var x = t(lang);
    return '<div class="setup-empty"><div class="t">' + esc(x.cardTitle) + '</div><p class="sub">' + esc(s.ref ? x.missingOne : x.missingTwo) + '</p>'
      + '<ol class="checklist">' + item(1, false, x.meters, x.metersD, button('meters', x.metersGo))
      + item(2, s.ref, x.ref, x.refD, button('ref', x.refGo)) + '</ol></div>';
  }

  /** Knopf unter der Kostentabelle, wenn Zähler laufen, aber der Referenztarif fehlt; sonst ''. */
  function costRefButtonHtml(lang, s) {
    if (s.ref || (!s.meters && !s.data)) return '';
    var x = t(lang);
    return '<p>' + button('ref', x.ref + ' ›') + '</p>';
  }

  /** Zeile unter «Heute» bis Zähler und Referenztarif da sind; sonst ''. */
  function nextStepHtml(lang, s, dismissed) {
    if (dismissed || (s.meters && s.ref)) return '';
    var x = t(lang);
    var target = s.meters ? 'ref' : 'meters';
    return '<div class="next-step">' + button(target, x.next + ' ' + (s.meters ? x.ref : x.meters) + ' ›')
      + '<button class="next-dismiss" data-setup-dismiss="1" title="' + esc(x.dismiss) + '" aria-label="' + esc(x.dismiss) + '">×</button></div>';
  }

  function unsavedText(lang) { return t(lang).unsaved; }

  /** Hinweiskarte, solange kein Preis-Gerät gekoppelt ist (Heute, Ausblick, Kosten, Einrichten, EMS). */
  function noDeviceHtml(lang) {
    var x = t(lang);
    return '<div class="setup-empty nodevice-hint"><div class="t">' + esc(x.ndTitle) + '</div><p class="sub">' + esc(x.ndText) + '</p></div>';
  }

  window.SetupGuide = {
    noDeviceHtml: noDeviceHtml, unsavedText: unsavedText, state: state, waitText: waitText, checklistHtml: checklistHtml, costEmptyHtml: costEmptyHtml, costRefButtonHtml: costRefButtonHtml, nextStepHtml: nextStepHtml,
  };
})();
