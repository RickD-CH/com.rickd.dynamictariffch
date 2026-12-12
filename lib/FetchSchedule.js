'use strict';

const { localParts } = require('./time');

/** Tomorrow's prices appear from here on (local time). Since 2026-12-10 the network operator publishes at 17:00 (was 16:00; ECB exchange rates). */
const DAILY_FETCH_TIME = { hour: 17, minute: 5 };
/** Give up polling for tomorrow's prices at this local time. */
const DAILY_RETRY_CUTOFF = { hour: 23, minute: 45 };

function atOrAfter(now, tz, { hour, minute }) {
  const p = localParts(now, tz);
  return p.hour > hour || (p.hour === hour && p.minute >= minute);
}

/**
 * Should the app poll again in 15 minutes because tomorrow's prices are still missing?
 * Only inside the publication window [17:05, 23:45) local time. Before 17:05 the prices cannot be
 * there yet (SPEC: normally 1-2 requests per day), so wait for the daily 17:05 fetch instead.
 */
function shouldRetryTomorrow(now, tz = 'Europe/Zurich') {
  return atOrAfter(now, tz, DAILY_FETCH_TIME) && !atOrAfter(now, tz, DAILY_RETRY_CUTOFF);
}

module.exports = { shouldRetryTomorrow, DAILY_FETCH_TIME, DAILY_RETRY_CUTOFF };
