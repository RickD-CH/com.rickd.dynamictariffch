/* Referenztarif: Titel der Zeiträume und Prüfung vor dem Speichern.
 * Wird von index.html verwendet: window.RefPeriods. Reine Funktionen ohne DOM.
 * Ein Zeitraum aus den gespeicherten Einstellungen trägt sein Datum als `_orig`, ein neuer hat kein `_orig`. */
(function () {
  'use strict';

  var TEXT = {
    de: {
      range: '{a} bis {b}', from: 'Ab {a}', until: 'Bis {b}', always: 'Von Anfang an', now: 'gilt heute', isNew: 'Neuer Zeitraum: Datum eintragen', unused: 'wird nicht mehr gebraucht',
      needDate: 'Bitte beim neuen Zeitraum «Gültig ab» eintragen.', twoBlank: 'Nur ein Zeitraum darf kein Datum haben.', dup: 'Zwei Zeiträume beginnen am {a}. Bitte ein Datum ändern.',
      gapRange: 'Vom {a} bis {b} gilt dann kein Referenztarif, der Vergleich bleibt dort leer.', gapDay: 'Für den {a} gilt dann kein Referenztarif, der Vergleich bleibt dort leer.',
      gapOpen: 'Ab {a} gilt dann kein Referenztarif, der Vergleich bleibt leer.',
      moved: 'Der Zeitraum ab {a} beginnt dann erst am {b}. Die Tage dazwischen werden mit dem Tarif davor verglichen.',
      hint: 'Bei einer Tarifänderung den alten Zeitraum stehen lassen und «Zeitraum hinzufügen» verwenden.', anyway: 'Trotzdem speichern',
      calcDiff: 'Eingetragen sind {p} Rp., die Bestandteile ergeben {s} Rp. Vielleicht stammen sie noch vom vorherigen Zeitraum. «Übernehmen» ersetzt den eingetragenen Preis.',
    },
    en: {
      range: '{a} to {b}', from: 'From {a}', until: 'Until {b}', always: 'Since the beginning', now: 'applies today', isNew: 'New period: enter a date', unused: 'no longer needed',
      needDate: 'Please enter "Valid from" for the new period.', twoBlank: 'Only one period may have no date.', dup: 'Two periods start on {a}. Please change one date.',
      gapRange: 'No reference tariff will apply from {a} to {b}, so the comparison stays empty there.', gapDay: 'No reference tariff will apply on {a}, so the comparison stays empty there.',
      gapOpen: 'No reference tariff will apply from {a}, so the comparison stays empty.',
      moved: 'The period from {a} will then only start on {b}. The days in between are compared with the tariff before it.',
      hint: 'When your tariff changes, keep the old period and use "Add period".', anyway: 'Save anyway',
      calcDiff: 'The price entered is {p} Rp., but the components add up to {s} Rp. They may still be from the previous period. "Apply" replaces the price entered.',
    },
    fr: {
      range: '{a} au {b}', from: 'Dès le {a}', until: 'Jusqu’au {b}', always: 'Depuis le début', now: 'valable aujourd’hui', isNew: 'Nouvelle période : saisir une date', unused: 'plus nécessaire',
      needDate: 'Veuillez saisir « Valable dès » pour la nouvelle période.', twoBlank: 'Une seule période peut être sans date.', dup: 'Deux périodes commencent le {a}. Veuillez modifier une date.',
      gapRange: 'Du {a} au {b}, aucun tarif de référence ne s’appliquera et la comparaison restera vide.', gapDay: 'Le {a}, aucun tarif de référence ne s’appliquera et la comparaison restera vide.',
      gapOpen: 'Dès le {a}, aucun tarif de référence ne s’appliquera et la comparaison restera vide.',
      moved: 'La période dès le {a} ne commencera alors que le {b}. Les jours entre deux sont comparés avec le tarif précédent.',
      hint: 'Si votre tarif change, gardez l’ancienne période et utilisez « Ajouter une période ».', anyway: 'Enregistrer quand même',
      calcDiff: 'Le prix saisi est de {p} Rp., mais les composantes donnent {s} Rp. Elles datent peut-être encore de la période précédente. « Appliquer » remplace le prix saisi.',
    },
    it: {
      range: '{a} fino al {b}', from: 'Dal {a}', until: 'Fino al {b}', always: 'Dall’inizio', now: 'valida oggi', isNew: 'Nuovo periodo: inserire una data', unused: 'non più necessario',
      needDate: 'Inserisci «Valida dal» per il nuovo periodo.', twoBlank: 'Solo un periodo può essere senza data.', dup: 'Due periodi iniziano il {a}. Cambia una data.',
      gapRange: 'Dal {a} al {b} non varrà alcuna tariffa di riferimento e il confronto resterà vuoto.', gapDay: 'Il {a} non varrà alcuna tariffa di riferimento e il confronto resterà vuoto.',
      gapOpen: 'Dal {a} non varrà alcuna tariffa di riferimento e il confronto resterà vuoto.',
      moved: 'Il periodo dal {a} inizierà allora solo il {b}. I giorni intermedi vengono confrontati con la tariffa precedente.',
      hint: 'Se la tariffa cambia, lascia il vecchio periodo e usa «Aggiungi periodo».', anyway: 'Salva comunque',
      calcDiff: 'Il prezzo inserito è {p} Rp., ma i componenti danno {s} Rp. Forse sono ancora quelli del periodo precedente. «Applica» sostituisce il prezzo inserito.',
    },
  };
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function t(lang) { return TEXT[lang] || TEXT.en; }

  /** «2027-01-01» → «1.1.2027» (Englisch «1 Jan 2027») */
  function dateText(lang, key) {
    var p = String(key).split('-').map(Number);
    return TEXT[lang] && lang !== 'en' ? p[2] + '.' + p[1] + '.' + p[0] : p[2] + ' ' + MONTHS[p[1] - 1] + ' ' + p[0];
  }

  function fill(lang, text, a, b) {
    return text.replace('{a}', a ? dateText(lang, a) : '').replace('{b}', b ? dateText(lang, b) : '');
  }

  function dayBefore(key) {
    var d = new Date(key + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  }

  function isNew(p) { return p._orig === undefined; }

  /** Neuer Zeitraum ohne Datum neben anderen: noch nicht eingeordnet */
  function pending(periods, p) { return !p.from && isNew(p) && periods.length > 1; }

  /** Letzter Tag des Zeitraums, null = offen */
  function endOf(periods, p) {
    var next = null;
    periods.forEach(function (o) {
      if (o.from && o.from > (p.from || '') && (next === null || o.from < next)) next = o.from;
    });
    return next === null ? null : dayBefore(next);
  }

  /** Für die Anzeige: neueste zuoberst, abgelaufene als `_past` markiert (die Seite klappt sie ein) */
  function arrange(periods, today) {
    var list = periods.slice().sort(function (a, b) {
      if ((a.from || '') === (b.from || '')) return 0;
      return (a.from || '') < (b.from || '') ? 1 : -1;
    });
    list.forEach(function (p) {
      var end = endOf(list, p);
      p._past = end !== null && end < today;
    });
    return list;
  }

  /** Abgelaufen und kein erfasster Tag fällt mehr hinein: kann ohne Nachteil weg */
  function isUnused(periods, p, firstDay, today) {
    var end = endOf(periods, p);
    return end !== null && end < (firstDay && firstDay < today ? firstDay : today);
  }

  /** Titel je Zeitraum, z. B. «1.1.2026 bis 31.12.2026 · gilt heute» */
  function title(lang, periods, i, today) {
    var x = t(lang);
    var p = periods[i];
    if (pending(periods, p)) return x.isNew;
    var end = endOf(periods, p);
    var text = p.from
      ? fill(lang, end ? x.range : x.from, p.from, end)
      : (end ? fill(lang, x.until, null, end) : x.always);
    var current = (p.from || '') <= today && (end === null || end >= today);
    return current ? text + ' · ' + x.now : text;
  }

  /** Erste Lücke ohne Preis zwischen dem ersten erfassten Tag und heute: { from, to } (to null = offen) oder null */
  function gap(periods, firstDay, today) {
    var start = firstDay && firstDay < today ? firstDay : today;
    var list = [{ from: '', price: 0 }].concat(periods.slice().sort(function (a, b) {
      if ((a.from || '') === (b.from || '')) return 0;
      return (a.from || '') < (b.from || '') ? -1 : 1;
    }));
    var found = null;
    for (var i = 0; i < list.length; i += 1) {
      var next = list[i + 1];
      var from = (list[i].from || '') > start ? list[i].from : start;
      var to = next ? (next.from ? dayBefore(next.from) : '') : null;
      var empty = to !== null && to < from;
      if (!empty) {
        if (Number(list[i].price) > 0) {
          if (found) return found;
        } else if (found) {
          found.to = to;
        } else if (from <= today) {
          found = { from: from, to: to };
        }
      }
    }
    return found;
  }

  /**
   * Prüfung vor dem Speichern: { error } verhindert das Speichern, { warn } verlangt einen zweiten Klick, null = gut.
   * opts: { today, firstDay (erster erfasster Tag oder null), hadPeriods (bisher war etwas gespeichert) }
   */
  function check(lang, periods, opts) {
    var x = t(lang);
    var blank = periods.filter(function (p) { return !p.from; });
    if (periods.some(function (p) { return pending(periods, p); })) return { error: x.needDate };
    if (blank.length > 1) return { error: x.twoBlank };
    var seen = {};
    for (var i = 0; i < periods.length; i += 1) {
      var f = periods[i].from;
      if (f && seen[f]) return { error: fill(lang, x.dup, f) };
      seen[f] = true;
    }
    if (!periods.length && !opts.hadPeriods) return null;
    var g = gap(periods, opts.firstDay, opts.today);
    if (g) {
      var text = g.to === null ? x.gapOpen : (g.to === g.from ? x.gapDay : x.gapRange);
      return { warn: fill(lang, text, g.from, g.to) + ' ' + x.hint };
    }
    // Datum eines laufenden Zeitraums nach hinten geschoben: der Tarif davor gälte still weiter
    var moved = periods.filter(function (p) {
      return p._orig && p._orig <= opts.today && p.from > p._orig && !seen[p._orig];
    })[0];
    return moved ? { warn: fill(lang, x.moved, moved._orig, moved.from) + ' ' + x.hint } : null;
  }

  /**
   * Hinweis im Rechner, wenn Bestandteile und eingetragener Preis (Rp.) nicht zusammenpassen, sonst ''. Ein neuer Zeitraum übernimmt
   * die Bestandteile des alten: Wer nur den Preis ändert, hätte ihn sonst mit «Übernehmen» unbemerkt überschrieben.
   * Unter 0.05 Rp. ist es Rundung; ohne Preis oder ohne Beträge gibt es nichts zu vergleichen.
   */
  function calcHint(lang, price, sum) {
    var p = Number(price) || 0;
    var s = Number(sum) || 0;
    if (!p || !s || Math.abs(p - s) < 0.0499) return '';
    return t(lang).calcDiff.replace('{p}', p.toFixed(2)).replace('{s}', s.toFixed(2));
  }

  window.RefPeriods = {
    calcHint: calcHint,
    title: title, check: check, gap: gap, isPending: pending, arrange: arrange, isUnused: isUnused, unusedText: function (lang) { return t(lang).unused; }, anywayText: function (lang) { return t(lang).anyway; },
  };
})();
