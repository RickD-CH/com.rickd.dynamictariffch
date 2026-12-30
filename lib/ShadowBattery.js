'use strict';

const SLOT_H = 0.25;

/**
 * "What would a battery have earned?" for one day, by dynamic programming over the battery
 * charge level. Nothing here controls anything: it replays the day's known household
 * residual (load minus PV, derived from the measured grid and battery flows) against the
 * day's prices.
 *
 * The residual stays fixed, so the comparison ignores that a different battery strategy would
 * change nothing else in the house. Losses use the round-trip efficiency split evenly between
 * charging and discharging. The battery may not export to the grid in either scenario.
 *
 * The charge level runs on a 0.1 kWh grid, but in every slot the battery may also cover exactly what the house
 * needs, or take exactly the surplus (value between two grid points interpolated). Without that, a small load could
 * never be covered (0.1 kWh in a quarter hour is about 380 W), the "best possible" result came out too low and the
 * efficiency stuck at 100 %.
 *
 * @param {object} o
 * @param {number[]} o.r   residual per slot in kWh (+ = house needs power, - = PV surplus)
 * @param {number[]} o.p   import price per slot (Rp./kWh)
 * @param {number[]} o.f   feed-in price per slot (Rp./kWh)
 * @param {number} o.capacityKwh   usable battery capacity
 * @param {number} o.powerKw       max charge/discharge power (AC side)
 * @param {number} o.roundTrip     round-trip efficiency, 0..1
 * @param {boolean} o.allowGridCharge  true = may charge from the grid, false = PV surplus only
 * @param {number} [o.minFrac=0]       lowest allowed charge level (share of the usable capacity)
 * @param {number} [o.maxFrac=1]       highest allowed charge level
 * @param {number} [o.startFrac=0.5]   charge level at the start; the day must end at least there
 * @returns {number} net cost of the day in Rp. (negative = net revenue)
 */
function optimalCost({
  r, p, f, capacityKwh, powerKw, roundTrip, allowGridCharge, startFrac = 0.5, minFrac = 0, maxFrac = 1,
}) {
  const T = r.length;
  const step = 0.1;
  const N = Math.max(1, Math.floor(capacityKwh / step));
  const eta = Math.sqrt(Math.min(1, Math.max(0.5, roundTrip)));
  const kmax = Math.max(1, Math.floor((powerKw * SLOT_H * eta) / step));
  const lo = Math.min(N, Math.max(0, Math.ceil((capacityKwh * minFrac) / step - 1e-9)));
  const hi = Math.min(N, Math.max(lo, Math.floor((capacityKwh * maxFrac) / step + 1e-9)));
  const start = Math.min(hi, Math.max(lo, Math.round((capacityKwh * startFrac) / step)));

  const gridCost = (g, t) => (g > 0 ? g * p[t] : g * f[t]);
  const maxCell = powerKw * SLOT_H * eta; // largest change of the charge level per slot (kWh)
  // Value at a level between two grid points; Infinity as soon as one of them is not allowed
  const between = (value, x) => {
    const i = Math.floor(x + 1e-9);
    const frac = x - i;
    if (frac < 1e-9) return value[i];
    return value[i] + (value[i + 1] - value[i]) * frac;
  };

  // value[s]: minimal cost from the next slot to the end if the level now is s steps
  let next = new Array(N + 1).fill(Infinity);
  for (let s = start; s <= hi; s += 1) next[s] = 0;

  for (let t = T - 1; t >= 0; t -= 1) {
    const cur = new Array(N + 1).fill(Infinity);
    const surplus = Math.max(0, -r[t]);
    const need = Math.max(0, r[t]);
    for (let s = lo; s <= hi; s += 1) {
      let best = Infinity;
      for (let k = -kmax; k <= kmax; k += 1) {
        const s2 = s + k;
        if (s2 < lo || s2 > hi || next[s2] === Infinity) continue;
        let ac;
        if (k > 0) ac = (k * step) / eta; // energy taken from the house/grid
        else ac = k * step * eta; // energy delivered (negative)
        if (k > 0 && !allowGridCharge && ac > surplus + 1e-9) continue;
        if (k < 0 && -ac > need + 1e-9) continue; // no battery export
        const total = gridCost(r[t] + ac, t) + next[s2];
        if (total < best) best = total;
      }
      if (need > 0) { // cover exactly the need of the house (or as much as the battery can give)
        const cell = Math.min(need / eta, maxCell, (s - lo) * step);
        const v = cell > 1e-9 ? between(next, s - cell / step) : Infinity;
        if (Number.isFinite(v)) best = Math.min(best, gridCost(r[t] - cell * eta, t) + v);
      }
      if (surplus > 0) { // take exactly the surplus
        const cell = Math.min(surplus * eta, maxCell, (hi - s) * step);
        const v = cell > 1e-9 ? between(next, s + cell / step) : Infinity;
        if (Number.isFinite(v)) best = Math.min(best, gridCost(r[t] + cell / eta, t) + v);
      }
      cur[s] = best;
    }
    next = cur;
  }
  return next[start];
}

/**
 * Optimal cost with the best charge level at midnight. The level is unknown, and assuming 50 % made the result too low: a real
 * battery is often nearly empty at midnight and then filled in the cheap hours. The day still has to end at least at the level it
 * started with, so no energy is given away for free. The cost is convex in the start level: go up until it gets worse.
 */
function bestDayCost(o) {
  if (Number.isFinite(o.startFrac)) return optimalCost(o);
  const { minFrac = 0, maxFrac = 1 } = o;
  let best = Infinity;
  for (let i = 0; i <= 6; i += 1) {
    const cost = optimalCost({ ...o, startFrac: minFrac + ((maxFrac - minFrac) * i) / 6 });
    if (cost > best + 1e-6) break;
    best = Math.min(best, cost);
  }
  return best;
}

/** Net cost of the same day without any battery (Rp.). */
function noBatteryCost({ r, p, f }) {
  let c = 0;
  r.forEach((g, t) => {
    c += g > 0 ? g * p[t] : g * f[t];
  });
  return c;
}

// Below this potential (Rp.) a day says nothing about efficiency.
const MIN_POTENTIAL = 10;

/**
 * How much of the best possible battery benefit the real day achieved.
 * potential = no battery minus the optimal plan, realized = no battery minus the real cost.
 * percent is 0..100 (a day can beat the model, that is capped), null when there was little to gain.
 */
function efficiency(noBattery, actual, withGrid) {
  const potential = noBattery - withGrid;
  const realized = noBattery - actual;
  if (!(potential >= MIN_POTENTIAL)) return { potential, realized, percent: null };
  return { potential, realized, percent: Math.max(0, Math.min(100, Math.round((realized / potential) * 100))) };
}

/** All shadow figures of one day. Rp.; `actual` is the measured grid cost at dynamic prices. */
function analyzeDay(day, params) {
  const { r, p, f } = day;
  const noBattery = noBatteryCost({ r, p, f });
  const pvOnly = bestDayCost({
    r, p, f, ...params, allowGridCharge: false,
  });
  const withGrid = bestDayCost({
    r, p, f, ...params, allowGridCharge: true,
  });
  return {
    key: day.key,
    noBattery,
    actual: day.actual,
    pvOnly,
    withGrid,
    gridChargeValue: pvOnly - withGrid,
    unused: day.actual - withGrid,
    batteryGain: noBattery - day.actual,
    potential: efficiency(noBattery, day.actual, withGrid).potential,
    realized: efficiency(noBattery, day.actual, withGrid).realized,
    efficiency: efficiency(noBattery, day.actual, withGrid).percent,
  };
}

module.exports = {
  optimalCost, bestDayCost, noBatteryCost, analyzeDay, efficiency, MIN_POTENTIAL,
};
