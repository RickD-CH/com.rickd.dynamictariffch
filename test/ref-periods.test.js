'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { CostTracker } = require('../lib/CostTracker');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const ctx = { window: {} };
vm.createContext(ctx);
vm.runInContext(read('settings/refs.js'), ctx);
const R = ctx.window.RefPeriods;

const saved = (from, price = 26) => ({ from, price, _orig: from });
const fresh = (from, price = 26) => ({ from, price });
const opts = { today: '2026-12-24', firstDay: '2026-11-24', hadPeriods: true };
const check = (list, o = {}) => R.check('de', list, { ...opts, ...o });

test('Referenztarif: Titel zeigen von wann bis wann und welcher heute gilt', () => {
  const list = [saved('2026-01-01'), saved('2027-01-01', 27)];
  assert.equal(R.title('de', list, 0, '2026-12-24'), '1.1.2026 bis 31.12.2026 · gilt heute');
  assert.equal(R.title('de', list, 1, '2026-12-24'), 'Ab 1.1.2027');
  assert.equal(R.title('de', list, 0, '2027-01-01'), '1.1.2026 bis 31.12.2026');
  assert.equal(R.title('de', list, 1, '2027-01-01'), 'Ab 1.1.2027 · gilt heute');
  assert.equal(R.title('en', list, 0, '2026-12-24'), '1 Jan 2026 to 31 Dec 2026 · applies today');
  // Reihenfolge der Liste ist egal, Zeitraum ohne Datum gilt von Anfang an
  assert.equal(R.title('de', [saved('2027-01-01'), saved('')], 1, '2026-12-24'), 'Bis 31.12.2026 · gilt heute');
  assert.equal(R.title('de', [saved('')], 0, '2026-12-24'), 'Von Anfang an · gilt heute');
});

test('Referenztarif: neuer Zeitraum ohne Datum ist als neu erkennbar und braucht ein Datum', () => {
  const list = [saved('2026-01-01'), fresh('')];
  assert.match(R.title('de', list, 1, '2026-12-24'), /^Neuer Zeitraum/);
  assert.equal(R.title('de', list, 0, '2026-12-24'), 'Ab 1.1.2026 · gilt heute');
  assert.match(check(list).error, /Gültig ab/);
  assert.equal(check([fresh('')], { hadPeriods: false }), null, 'der erste Zeitraum darf ohne Datum sein');
  assert.equal(check([saved(''), fresh('2027-01-01')]), null, 'bestehender Zeitraum ohne Datum bleibt erlaubt');
  assert.match(check([saved(''), { ...saved('2026-01-01'), from: '' }]).error, /Nur ein Zeitraum/);
  assert.match(check([saved('2026-01-01'), fresh('2026-01-01')]).error, /1\.1\.2026/);
});

test('Referenztarif: Warnung, wenn das Datum überschrieben statt ein Zeitraum hinzugefügt wurde', () => {
  assert.equal(check([saved('2026-01-01'), fresh('2027-01-01')]), null, 'richtiger Weg ohne Warnung');
  const w = check([{ ...saved('2026-01-01'), from: '2027-01-01' }]).warn;
  assert.match(w, /^Vom 24\.11\.2026 bis 31\.12\.2026 gilt dann kein Referenztarif/);
  assert.match(w, /«Zeitraum hinzufügen»/);
  // Ohne erfasste Tage zählt heute
  assert.match(check([fresh('2027-01-01')], { firstDay: null }).warn, /^Vom 24\.12\.2026 bis 31\.12\.2026/);
  // Ein Jahr später: davor gibt es noch einen Zeitraum, er gälte still weiter
  const later = [saved('2026-01-01'), { ...saved('2027-01-01'), from: '2028-01-01' }];
  assert.match(check(later, { today: '2027-12-20' }).warn, /ab 1\.1\.2027 beginnt dann erst am 1\.1\.2028/);
  assert.equal(check([saved('2026-01-01'), { ...saved('2027-01-01'), from: '2027-02-01' }]), null, 'künftiger Zeitraum darf verschoben werden');
});

test('Referenztarif: neueste zuoberst, abgelaufene markiert und erst ohne erfasste Tage überflüssig', () => {
  const from = (l) => l.map((p) => `${p.from}${p._past ? '*' : ''}`).join(' ');
  const list = () => [saved(''), saved('2026-01-01'), saved('2027-01-01')];
  assert.equal(from(R.arrange(list(), '2026-12-31')), '2027-01-01 2026-01-01 *');
  const jan = R.arrange(list(), '2027-01-01');
  assert.equal(from(jan), '2027-01-01 2026-01-01* *');
  // Tage ab 24.11.2026: 2026 wird gebraucht, der Zeitraum davor nicht
  assert.deepEqual(jan.map((p) => R.isUnused(jan, p, '2026-11-24', '2027-01-01')), [false, false, true]);
  assert.equal(R.isUnused(jan, jan[1], '2027-01-01', '2028-01-05'), true);
  // Überflüssigen entfernen: keine Warnung; gebrauchten entfernen: Warnung
  assert.equal(check(jan.slice(0, 2), { today: '2027-01-01' }), null);
  assert.match(check(jan.slice(0, 1), { today: '2027-01-01' }).warn, /^Vom 24\.11\.2026 bis 31\.12\.2026/);
  assert.ok(['de', 'en', 'fr', 'it'].every((l) => R.unusedText(l)));
});

test('Referenztarif: Lücken durch fehlenden Preis oder leere Liste', () => {
  assert.match(check([]).warn, /^Ab 24\.11\.2026 gilt dann kein Referenztarif/);
  assert.equal(check([], { hadPeriods: false }), null);
  assert.match(check([saved('2026-01-01', 0)]).warn, /^Ab 24\.11\.2026/);
  assert.match(check([saved('2026-01-01'), saved('2026-12-01', 0), saved('2026-12-02')]).warn, /^Für den 1\.12\.2026/);
  assert.equal(check([saved('2026-01-01'), saved('2027-01-01', 0)]), null, 'erst in der Zukunft ohne Preis');
  assert.equal(check([saved('2026-12-01')], { firstDay: '2026-12-01' }), null);
});

test('Referenztarif: Prüfung und Texte in allen Sprachen, ohne offene Platzhalter', () => {
  for (const lang of ['de', 'en', 'fr', 'it']) {
    const all = [
      R.title(lang, [saved('2026-01-01'), saved('2027-01-01')], 0, opts.today),
      R.check(lang, [saved('2026-01-01'), fresh('')], opts).error,
      R.check(lang, [saved('2027-01-01')], opts).warn,
      R.check(lang, [], opts).warn,
      R.check(lang, [saved('2026-01-01'), { ...saved('2026-06-01'), from: '2027-01-01' }], opts).warn,
      R.anywayText(lang),
    ];
    for (const s of all) assert.ok(s && !/[{}]|undefined|NaN|ß/.test(s), `${lang}: ${s}`);
  }
});

test('Referenztarif: Seite prüft vor dem Speichern und entfernt erst beim zweiten Klick', () => {
  const html = read('settings/index.html');
  assert.match(html, /<script[^>]+src="refs\.js"/);
  const save = html.slice(html.indexOf("$('btn-ref-save').addEventListener"), html.indexOf("apiCall('PUT', '/cost/config'"));
  assert.match(save, /RefPeriods\.check/);
  assert.match(save, /delete c\._orig/);
  assert.match(html, /data-armed/);
  const t = new CostTracker({ tz: 'Europe/Zurich' });
  assert.equal(t.firstDay(), null);
  t.days = { '2026-12-02': {}, '2026-11-24': {} };
  assert.equal(t.firstDay(), '2026-11-24');
});

test('Rechner: Hinweis, wenn die Bestandteile nicht zum eingetragenen Preis passen (Befund 31.12.: 27.81 gegen 26.03)', () => {
  const de = R.calcHint('de', 27.81, 26.03);
  assert.match(de, /Eingetragen sind 27\.81 Rp\., die Bestandteile ergeben 26\.03 Rp\./);
  assert.match(de, /«Übernehmen» ersetzt/);
  assert.equal(R.calcHint('de', 27.81, 27.81), '');
  assert.equal(R.calcHint('de', 27.8, 27.81), '', 'Rundung');
  assert.notEqual(R.calcHint('de', 27.8, 27.85), '');
  assert.equal(R.calcHint('de', 27.81, 0), '', 'keine Beträge erfasst');
  assert.equal(R.calcHint('de', 0, 26.03), '', 'noch kein Preis eingetragen');
  const all = ['de', 'en', 'fr', 'it'].map((l) => R.calcHint(l, 27.81, 26.03));
  assert.equal(new Set(all).size, 4);
  for (const x of all) assert.ok(x.includes('27.81') && x.includes('26.03') && !/[{}ß]/.test(x), x);
});
