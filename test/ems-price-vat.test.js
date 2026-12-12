'use strict';

// Das Energiemanagement rechnet und zeigt Preise inkl. MWST, gleich wie Preisgerät und Widgets.

const test = require('node:test');
const assert = require('node:assert/strict');
const { PriceFeed } = require('../lib/ems/PriceFeed');

const T = Date.UTC(2026, 11, 12, 20, 0);
const slot = { start: new Date(T), end: new Date(T + 900000), integrated: 0.3068 };
const device = (vat) => ({ _vatPercent: vat, priceStore: { range: () => [slot], value: (s) => s.integrated } });

test('EMS-Preise: MWST-Satz des Geräts ist aufgeschlagen (Plan-Sicht und Planer)', async () => {
  const feed = new PriceFeed(() => device(8.1));
  assert.equal(feed.range(T, T + 900000)[0].price, 33.17);
  assert.equal((await feed.refresh(T))[0].price, 33.17);
});

test('EMS-Preise: ohne MWST (0 oder keine Angabe) unverändert, ein neuer Satz gilt sofort', async () => {
  assert.equal(new PriceFeed(() => device(0)).range(T, T + 900000)[0].price, 30.68);
  assert.equal(new PriceFeed(() => device(undefined)).range(T, T + 900000)[0].price, 30.68);
  const dev = device(0);
  const feed = new PriceFeed(() => dev);
  dev._vatPercent = 8.1;
  assert.equal((await feed.refresh(T))[0].price, 33.17);
});
