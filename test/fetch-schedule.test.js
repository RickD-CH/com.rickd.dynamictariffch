'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { shouldRetryTomorrow } = require('../lib/FetchSchedule');

// Winter (UTC+1): 05:15Z = 06:15 Zurich
const at = (iso) => new Date(iso);

test('no polling before 16:05 local (tomorrow cannot be published yet)', () => {
  assert.equal(shouldRetryTomorrow(at('2026-12-04T05:15:00Z')), false); // 06:15
  assert.equal(shouldRetryTomorrow(at('2026-12-03T23:30:00Z')), false); // 00:30
  assert.equal(shouldRetryTomorrow(at('2026-12-04T15:04:00Z')), false); // 16:04
});

test('polling from 16:05 until 23:45 local', () => {
  assert.equal(shouldRetryTomorrow(at('2026-12-04T15:05:00Z')), true); // 16:05
  assert.equal(shouldRetryTomorrow(at('2026-12-04T15:20:00Z')), true); // 16:20
  assert.equal(shouldRetryTomorrow(at('2026-12-04T22:44:00Z')), true); // 23:44
});

test('no polling from 23:45 local (give up for the day)', () => {
  assert.equal(shouldRetryTomorrow(at('2026-12-04T22:45:00Z')), false); // 23:45
  assert.equal(shouldRetryTomorrow(at('2026-12-04T22:59:00Z')), false); // 23:59
});

test('uses local time in summer (UTC+2)', () => {
  assert.equal(shouldRetryTomorrow(at('2027-07-01T14:10:00Z')), true); // 16:10
  assert.equal(shouldRetryTomorrow(at('2027-07-01T13:50:00Z')), false); // 15:50
});
