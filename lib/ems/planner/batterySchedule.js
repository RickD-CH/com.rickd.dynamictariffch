'use strict';

/**
 * Batterie-Fahrplan: welche Viertelstunden die Batterie entlädt und wann sie aus dem Netz lädt.
 * Reine Funktion, keine Homey-Aufrufe.
 *
 * Idee: Die Ladung soll in die teuersten Viertelstunden gehen, bis zum nächsten Nachladen. Statt einer festen Anzahl
 * Spitzenstunden wird der ganze Zeitraum (bis 36 Stunden) gerechnet:
 *   - Bedarf je Viertelstunde = Hausverbrauch minus PV; was die Sonne mehr liefert, lädt die Batterie gratis.
 *   - Teure Viertelstunden der Reihe nach (teuerste zuerst): zuerst mit vorhandener Ladung oder Solarstrom decken;
 *     reicht das nicht, in der günstigsten Viertelstunde davor aus dem Netz laden, sofern
 *     Ladepreis / Wirkungsgrad (plus verdrängter Solarstrom) unter dem Preis der teuren Viertelstunde liegt.
 *   - Der Ladestand bleibt zwischen Untergrenze und voll, Lade- und Entladeleistung je Viertelstunde sind begrenzt.
 *   - Am Schluss wird überflüssiges Netzladen wieder gestrichen und einzelne Viertelstunden-Lücken geschlossen.
 * So ergibt sich «Abend nutzen, nachts günstig nachladen, Morgen decken, Sonne füllt» von selbst.
 */

const Q = 15 * 60 * 1000;
const EPS = 1e-6;

/**
 * @param {object} p
 * @param {{start:number,end:number,price:number}[]} p.slots  Preise (Rp./kWh), aufsteigend
 * @param {number} p.nowMs
 * @param {number} p.soc                 Ladestand in Prozent
 * @param {object} p.c                   { capacityKwh, targetSoc, floorSoc, chargePowerKw, efficiency, bridgeLoadKw }
 * @param {function|null} p.pvKwAt       erwartete PV-Leistung (kW) je Viertelstunde, oder null (= keine Sonne angenommen)
 * @param {function|null} p.loadKwAt     gelernter Hausverbrauch (kW), oder null (= c.bridgeLoadKw)
 * @param {number} [p.feedInRp]          Wert von eingespeistem Strom (Rp./kWh), für verdrängten Solarstrom
 * @param {number} [p.horizonH]          wie weit voraus (Stunden)
 * @param {number|null} [p.chargingSlot] Beginn der Viertelstunde, in der zuletzt aus dem Netz geladen wurde
 * @returns {{ slots:object[], charge:number[], discharge:number[], energy:number[], index:number }}
 */
function planSchedule({
  slots, nowMs, soc, c, pvKwAt = null, loadKwAt = null, feedInRp = 0, horizonH = 36, chargingSlot = null,
}) {
  const nowQ = Math.floor(nowMs / Q) * Q;
  const S = (slots || []).filter((s) => Number.isFinite(s.price) && s.end > nowMs && s.start < nowQ + horizonH * 3600000)
    .sort((a, b) => a.start - b.start);
  const n = S.length;
  const cap = Math.max(0, Number(c.capacityKwh) || 0);
  const lo = (Math.max(0, Number(c.floorSoc) || 0) / 100) * cap;
  const gridMax = (Math.min(100, Number(c.targetSoc) || 100) / 100) * cap;
  const eff = Math.min(1, Math.max(0.5, Number(c.efficiency) || 0.9));
  const effIn = Math.sqrt(eff);
  const effOut = Math.sqrt(eff);
  const slotMax = Math.max(0, Number(c.chargePowerKw) || 0) * 0.25;
  const spread = Number.isFinite(Number(c.minSpreadRp)) ? Number(c.minSpreadRp) : 5; // Netzladen erst ab dieser Ersparnis je kWh
  // Laden, eine Viertelstunde Pause, wieder Laden: die Lücke wird geschlossen, wenn das höchstens so viel mehr kostet
  const gapRp = Number.isFinite(Number(c.gapCloseRp)) ? Math.max(0, Number(c.gapCloseRp)) : 1;
  const load = (t) => {
    const v = typeof loadKwAt === 'function' ? loadKwAt(t) : null;
    return Number.isFinite(v) && v > 0 ? v : Number(c.bridgeLoadKw) || 1;
  };
  const pv = (t) => {
    const v = typeof pvKwAt === 'function' ? pvKwAt(t) : 0;
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  // Anteil der laufenden Viertelstunde, der noch kommt
  const part = S.map((s) => (s.start < nowMs ? Math.max(0, (s.end - nowMs) / Q) : 1));
  const need = S.map((s, i) => Math.max(0, load(s.start) - pv(s.start)) * 0.25 * part[i]);
  const surplus = S.map((s, i) => Math.max(0, pv(s.start) - load(s.start)) * 0.25 * part[i]);
  const e0 = Math.min(cap, Math.max(0, (Number(soc) / 100) * cap));
  const chg = new Array(n).fill(0);
  const dis = new Array(n).fill(0);

  /** Ladestand nach jeder Viertelstunde; ok = nie unter der Untergrenze (ausser schon zu Beginn), nie über voll durch Netzladen. */
  const run = () => {
    const energy = new Array(n);
    let e = e0;
    let ok = true;
    let bad = -1;
    let clipped = 0;
    let high = false; // Netzladen über das Ziel: mehr Laden davor macht es nur schlimmer
    let over = 0; // grösste Überfüllung (kWh) in einer Ladeviertelstunde
    for (let i = 0; i < n; i++) {
      e += chg[i] * effIn;
      if (chg[i] > EPS && e > Math.max(gridMax, e0) + EPS) {
        ok = false; high = true; if (bad < 0) bad = i;
        over = Math.max(over, e - Math.max(gridMax, e0));
      }
      const room = cap - e;
      const fill = Math.min(room, surplus[i] * effIn);
      e += Math.max(0, fill);
      clipped += Math.max(0, surplus[i] * effIn - Math.max(0, fill));
      e -= dis[i] / effOut;
      if (dis[i] > EPS && e < lo - EPS) {
        ok = false; if (bad < 0) bad = i;
      }
      energy[i] = e;
    }
    return {
      ok, energy, clipped, bad, high, over,
    };
  };

  if (n && cap > 0 && slotMax > 0) {
    const order = S.map((s, i) => i).filter((i) => need[i] > EPS).sort((a, b) => (S[b].price - S[a].price) || (a - b));
    for (const j of order) {
      const want = Math.min(need[j], slotMax * part[j]);
      dis[j] = want;
      if (run().ok) continue;
      // Energie fehlt: günstiges Netzladen vor j, solange es sich lohnt
      const chgBefore = chg.slice();
      let guard = 0;
      let ok = false;
      while (!ok && guard < n) {
        guard += 1;
        const now0 = run();
        const base = now0.clipped;
        // Laden vor dem Zeitpunkt, an dem die Ladung zuerst ausgeht (nicht nur vor j)
        const until = now0.bad >= 0 ? now0.bad : j;
        let best = -1;
        let bestCost = Infinity;
        let bestAdd = 0;
        for (let i = 0; i < until; i++) {
          if (chg[i] >= slotMax * part[i] - EPS) continue;
          let add = slotMax * part[i] - chg[i];
          chg[i] += add;
          let r = run();
          chg[i] -= add;
          // Eine Viertelstunde nie so weit füllen, dass die Batterie über das Ziel kommt: sonst wird der Plan unmöglich,
          // das Streichen am Schluss ist blockiert und es wird in teureren Viertelstunden geladen (Befund 17./18.11.).
          // Passt nur ein Teil, diesen Teil nehmen. Sonst gewinnt eine angebrochene, teurere Viertelstunde, bloss weil
          // ihr Rest gerade passt, und Laden/Halten wechseln alle 5 Minuten (Befund Nacht 28./29.11.).
          if (r.high) {
            add -= r.over / effIn;
            if (add <= 1e-4) continue;
            chg[i] += add;
            r = run();
            chg[i] -= add;
            if (r.high) continue;
          }
          // Kosten je gelieferter kWh: Ladepreis über beide Wirkungsgrade, plus verdrängter Solarstrom
          const lostSolar = Math.max(0, r.clipped - base);
          const cost = S[i].price / eff + (add > EPS ? (lostSolar * feedInRp) / (add * eff) : 0);
          if (cost + spread < S[j].price && cost < bestCost) {
            bestCost = cost; best = i; bestAdd = add;
          }
        }
        if (best < 0) {
          // Für diese Viertelstunde selbst reicht die Ladung nicht: nur so viel entladen, wie da ist, und eine spätere
          // Lücke nachladen. Sonst fiele die ganze Entladung weg (z. B. in der laufenden Viertelstunde).
          if (now0.bad !== j) break;
          const less = dis[j] - (lo - now0.energy[j]) * effOut - EPS;
          if (!(less > EPS)) break;
          dis[j] = less;
          ok = run().ok;
          continue;
        }
        chg[best] += bestAdd;
        ok = run().ok;
      }
      if (!ok) {
        // Nicht ganz deckbar: Entladen und das dafür ergänzte Laden gemeinsam verkleinern. Nur das Entladen zu
        // verkleinern ginge nicht, ohne die Entladung wäre die Batterie mit dem ergänzten Laden zu voll.
        const added = chg.map((x, k) => x - chgBefore[k]);
        const goal = dis[j];
        const largest = (lowest, highest, apply) => {
          let a = lowest;
          let b = highest;
          for (let k = 0; k < 14; k++) {
            apply((a + b) / 2);
            if (run().ok) a = (a + b) / 2; else b = (a + b) / 2;
          }
          apply(a);
          return a;
        };
        const share = largest(0, 1, (x) => {
          dis[j] = goal * x;
          for (let k = 0; k < n; k++) chg[k] = chgBefore[k] + added[k] * x;
        });
        // Was dann noch ohne weiteres Laden geht (vorhandene Ladung)
        largest(goal * share, want, (x) => { dis[j] = x; });
      }
    }
    // Überflüssiges Netzladen streichen (teuerste Ladeviertelstunden zuerst), in kleinen Schritten
    const charging = S.map((s, i) => i).filter((i) => chg[i] > EPS).sort((a, b) => S[b].price - S[a].price);
    for (const i of charging) {
      const step = slotMax / 8;
      while (chg[i] > EPS) {
        const before = chg[i];
        chg[i] = Math.max(0, chg[i] - step);
        if (!run().ok) {
          chg[i] = before; break;
        }
      }
    }
    // Einzelne Lücken schliessen (Befund Nächte 12.12. und 15.12.: ein paar Zehntel Rappen Ersparnis, zwei Umschaltungen
    // mehr). Die Ladung der ersten Viertelstunde davor oder der letzten danach rückt in die Lücke.
    const on = (i) => chg[i] > EPS;
    for (let g = 0; gapRp > 0 && g + 1 < n; g++) {
      if (on(g) || dis[g] > EPS || !on(g + 1)) continue;
      // Läuft die Lücke schon, zählt die eben geladene Viertelstunde als «davor»
      if (!(g > 0 ? on(g - 1) : chargingSlot === S[g].start - Q)) continue;
      const sources = [];
      if (g > 0) {
        let a = g - 1;
        while (a > 0 && on(a - 1)) a -= 1;
        // eine Viertelstunde, in der schon geladen wird, nicht mehr verschieben
        if (S[a].start !== chargingSlot) sources.push(a);
      }
      let b = g + 1;
      while (b + 1 < n && on(b + 1)) b += 1;
      sources.push(b);
      sources.sort((x, y) => S[y].price - S[x].price); // kleinste Mehrkosten zuerst
      for (const from of sources) {
        // In einer schon laufenden Viertelstunde passt nicht mehr alles hinein: der Rest bleibt, wo er war
        const amount = Math.min(chg[from], slotMax * part[g]);
        if (S[g].price - S[from].price > gapRp || amount < slotMax * 0.05) continue;
        chg[from] -= amount;
        chg[g] = amount;
        if (run().ok) break;
        chg[from] += amount;
        chg[g] = 0;
      }
    }
    // Allein stehende Lade-Viertelstunde mit zwei Viertelstunden Pause danach (Befund Nacht 15./16.12.): sie rückt
    // direkt vor den folgenden Block, wenn das höchstens `gapCloseRp` mehr kostet. Eine Pause lässt sich so nicht füllen.
    for (let a = 0; gapRp > 0 && a + 3 < n; a++) {
      const to = a + 2;
      if (!on(a) || (a > 0 && on(a - 1)) || on(a + 1) || !(on(to) || on(a + 3))) continue;
      if (dis[a + 1] > EPS || dis[to] > EPS) continue;
      // eine Viertelstunde, in der schon geladen wird, nicht mehr verschieben
      if (S[a].start === chargingSlot || S[to].price - S[a].price > gapRp) continue;
      const amount = chg[a];
      const before = chg[to];
      if (before + amount > slotMax * part[to] + EPS) continue;
      chg[a] = 0;
      chg[to] = before + amount;
      if (!run().ok) {
        chg[to] = before;
        chg[a] = amount;
      }
    }
  }
  const r = run();
  const index = S.findIndex((s) => s.start <= nowMs && nowMs < s.end);
  return {
    slots: S, charge: chg, discharge: dis, energy: r.energy, need, surplus, index, e0, cap,
  };
}

module.exports = { planSchedule };
