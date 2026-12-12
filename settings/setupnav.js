/* Umschalter im Reiter "Einrichten": "Preise" | "EMS (optional)" | "App".
 * Die Preise sind die Basis und stehen zuerst; das Energiemanagement ist ein Zusatz.
 * Wird von index.html gestartet: window.SetupNav.init(lang). Die Ansichten stehen in index.html
 * (#setup-view-price, #setup-view-ems, #setup-view-general), die Knöpfe in #setup-sub. */
(function () {
  'use strict';

  var TEXT = {
    de: { price: 'Preise', ems: 'EMS (optional)', general: 'App', hint: 'Hier richtest du das Energiemanagement ein: Datenquellen, Verbraucher, Berechnung. Betrieb und Schalter findest du unter «Heute», den Plan unter «Ausblick».' },
    en: { price: 'Prices', ems: 'EMS (optional)', general: 'App', hint: 'Set up energy management here: data sources, consumers, calculation. Operation and switches are under "Today", the plan under "Outlook".' },
    fr: { price: 'Prix', ems: 'EMS (option)', general: 'App', hint: "Configurez ici la gestion de l'énergie : sources de données, consommateurs, calcul. Le fonctionnement et les commutateurs se trouvent sous « Aujourd'hui », le plan sous « Aperçu »." },
    it: { price: 'Prezzi', ems: 'EMS (opzionale)', general: 'App', hint: "Configura qui la gestione dell'energia: fonti di dati, consumatori, calcolo. Funzionamento e interruttori si trovano sotto «Oggi», il piano sotto «Previsione»." },
  };
  var VIEWS = ['price', 'ems', 'general'];
  var userChose = false;
  var hasEms = false;
  var pricesReady = false;

  function $(id) { return document.getElementById(id); }

  function show(which) {
    VIEWS.forEach(function (v) {
      var view = $('setup-view-' + v);
      if (view) view.hidden = v !== which;
      var b = $('setup-sub-' + v);
      if (b && b.classList && b.classList.toggle) b.classList.toggle('active', v === which);
    });
  }

  function init(lang) {
    var t = TEXT[lang] || TEXT.en;
    VIEWS.forEach(function (v) {
      var b = $('setup-sub-' + v);
      if (b) b.textContent = t[v];
    });
    var hint = $('p-setup-ems');
    if (hint) hint.textContent = t.hint;
    var bar = $('setup-sub');
    if (bar) {
      bar.addEventListener('click', function (ev) {
        var which = ev.target && ev.target.getAttribute ? ev.target.getAttribute('data-setup-sub') : null;
        if (VIEWS.indexOf(which) >= 0) { userChose = true; show(which); }
      });
    }
  }

  // «Einrichten» öffnet auf den Preisen. Erst wenn diese eingerichtet sind und es ein
  // Energiemanagement-Gerät gibt, öffnet es auf EMS - nie gegen eine eigene Wahl.
  function choose() { if (!userChose) show(hasEms && pricesReady ? 'ems' : 'price'); }

  function preferEms() { hasEms = true; choose(); }

  function setPricesReady(ready) { pricesReady = Boolean(ready); choose(); }

  /** Gezielt dorthin springen (Knöpfe der Einrichtung). */
  function go(which) {
    if (VIEWS.indexOf(which) < 0) return;
    userChose = true;
    show(which);
  }

  window.SetupNav = {
    init: init, preferEms: preferEms, setPricesReady: setPricesReady, go: go, _show: show,
  };
})();
