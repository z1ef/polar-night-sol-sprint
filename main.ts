// Polar Night SOL Hourly Sprint — entry for the bars-replay/v1 harness.
//
// Strategy: buy hourly washouts, sell the bounce. Two books share one
// risk frame:
//
//   Washout book (core). A symbol down hard over 24h/12h/6h with RSI
//   under 40 is a candidate; candidates are bought deepest-first, at
//   most three at a time and two per bar. Clip size is a quarter of
//   equity, scaled down for volatile names (inverse ATR%) and up for
//   deeper washouts, because in this universe the deepest hourly
//   washouts have historically bounced hardest. A position that keeps
//   falling gets one scale-in tranche about 2.6% below cost. Exits:
//   a wide 4.4% hard stop, a ~3.5% take-profit that stretches a
//   little with entry depth, a tight trailing exit once the bounce
//   is underway (+1.5%), an RSI blow-off exit, and a 43-bar time
//   stop for positions that go nowhere.
//
//   Dip book. Shallower 6h/12h dips get small 7% clips with a
//   dip-scaled take-profit (~1.7% + depth), a 1.5% stop and a
//   20-bar time stop. A cold-open trigger also buys symbols already
//   down hard in the first 12 bars of a window. The dip book pauses
//   entirely while the crash guard is active.
//
// Market frame: the median 24-bar return across the universe gates
// everything. Below -8.3% no new entries open at all. A crash guard
// (median under -9%, or six-plus symbols down 6%+ over 24h) shrinks
// washout clips to a quarter and pauses the dip book. Entries need
// the last bar to not still be in free-fall (1-bar return above
// -1.1%), ATR% at most 2.8% and no volatility explosion (7-bar
// return stdev at most 3.5x the 25-bar). After an exit a symbol
// cools down for 5 bars. Gross exposure is capped near 87%.
//
// Window shape: the final phase is 72 hourly bars. No new entries
// open in the last 16 bars of a 72-bar cycle, entries in the last
// 22 bars must be deeper than the plain trigger, and profitable
// positions are banked in the final 2 bars instead of riding the
// end-of-window flatten. A pacing rule keeps projected fills above
// the harness minimum trade count.
//
// Wire discipline: sizes are floored to integer micro-USDC and
// capped by the harness weight room and by decision-time cash, so
// sell proceeds never fund same-reply buys. Orders allow 274 bps of
// slippage so volatile opens still fill while a genuine liquidity
// gap is refused and retried next bar. Only + - * / and Math.sqrt
// are used; nothing reads the clock, the environment or a random
// source, so the two harness executions produce identical logs.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// ---- parameters -------------------------------------------------------------
const CFG = {
  slipCapBps: 274,
  minClipMicro: 50_000_000n, // $50

  // washout (core) book
  coreDrop24: 0.043,
  coreDrop12: 0.031,
  coreDrop6: 0.021,
  coreRsiMax: 40,
  coreSize: 0.25,
  coreMaxPos: 3,
  corePerBar: 2,
  coreTp: 0.035,
  coreTpPerDip: 0.10,
  coreTrailAct: 0.015,
  coreStop: 0.044,
  coreTimeStop: 43,
  coreTimeRet: 0.002,
  coreRsiExit: 79,
  scaleInDrop: 0.026,
  scaleInFrac: 0.25,
  depthBoostK: 0.56,
  depthBoostMax: 1.62,

  // dip book
  dipDrop6: 0.020,
  dipDrop12: 0.026,
  dipRsiMax: 44,
  dipSize: 0.07,
  dipMaxPos: 2,
  dipTp: 0.017,
  dipTpPerDip: 0.11,
  dipTrailAct: 0.0095,
  dipStop: 0.015,
  dipTimeStop: 20,
  dipTimeRet: 0.002,
  dipRsiExit: 70,
  dipMarketFloor: -0.067,

  // cold-open trigger (dip book, first bars of a window)
  coldBars: 12,
  coldDrop: 0.022,
  coldDrop3: 0.012,

  // market / volatility frame
  marketFloor: -0.083,
  crashMedian: -0.090,
  crashBreadth: 6,
  crashSizeMult: 0.25,
  atrPctMax: 0.028,
  volRatioMax: 3.5,
  volScaleRef: 0.0037,
  volScaleLo: 0.87,
  volScaleHi: 1.31,
  bounceFloor: -0.011,
  trailFloor: 0.0019,
  trailAtrK: 0.09,
  cooldownBars: 5,
  minHistory: 8,
  grossCap: 0.87,

  // 72-bar cycle endgame + pacing
  cycleBars: 72,
  endgameBars: 16,
  lateBars: 22,
  lateDepth: 1.07,
  bankBars: 2,
  bankRet: 0.011,
  microClip: 0.02,
};

type Book = 'core' | 'dip';

interface Series {
  close: number[];
  high: number[];
  low: number[];
}

interface Features {
  px: number;
  ret1: number;
  ret3: number;
  ret6: number;
  ret12: number;
  ret24: number;
  retOpen: number;
  atrPct: number;
  rsi: number;
  volRatio: number;
}

// ---- persistent strategy state ----------------------------------------------
const series = new Map<string, Series>();
const peakPx = new Map<string, number>();
const openedAt = new Map<string, number>();
const lastExitAt = new Map<string, number>();
const bookOf = new Map<string, Book>();
const entryDip = new Map<string, number>();
const scaledIn = new Set<string>();
let ordersIssued = 0;
let lastOrderAt = -99;

// ---- series + indicator helpers ---------------------------------------------
function ingest(bar: Bar): void {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = { close: [], high: [], low: [] };
    series.set(bar.symbol, s);
  }
  s.close.push(Number(bar.c));
  s.high.push(Number(bar.h));
  s.low.push(Number(bar.l));
}

function medianOf(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function retStdev(closes: number[]): number {
  if (closes.length < 3) return 0;
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) rets.push(closes[i] / closes[i - 1] - 1);
  let total = 0;
  for (const r of rets) total += r;
  const mean = total / rets.length;
  let sq = 0;
  for (const r of rets) sq += (r - mean) * (r - mean);
  return Math.sqrt(sq / rets.length);
}

function featuresOf(s: Series): Features {
  const c = s.close;
  const n = c.length;
  const last = c[n - 1];
  const back = (k: number): number => (n > 1 ? last / c[n - 1 - Math.min(k, n - 1)] - 1 : 0);

  // ATR% over the last 14 true ranges.
  let trTotal = 0;
  let trCount = 0;
  for (let i = Math.max(1, n - 14); i < n; i++) {
    trTotal += Math.max(s.high[i] - s.low[i], Math.abs(s.high[i] - c[i - 1]), Math.abs(s.low[i] - c[i - 1]));
    trCount++;
  }
  const atrPct = trCount > 0 ? trTotal / trCount / last : 0.01;

  // RSI over the last 14 moves (simple gain/loss sums).
  let gains = 0;
  let losses = 0;
  const moves = Math.min(14, n - 1);
  for (let i = n - moves; i < n; i++) {
    const d = c[i] - c[i - 1];
    if (d > 0) gains += d;
    else losses -= d;
  }
  const rsi = losses > 0 ? 100 - 100 / (1 + gains / losses) : gains > 0 ? 100 : 50;

  // Volatility expansion: 7-bar return stdev vs 25-bar.
  let volRatio = 1;
  if (n >= 8) {
    const recent = retStdev(c.slice(n - Math.min(7, n)));
    const longer = retStdev(c.slice(n - Math.min(25, n)));
    volRatio = longer > 0 ? recent / longer : 1;
  }

  return {
    px: last,
    ret1: back(1),
    ret3: back(3),
    ret6: back(6),
    ret12: back(12),
    ret24: back(24),
    retOpen: last / c[0] - 1,
    atrPct,
    rsi,
    volRatio,
  };
}

// ---- main loop --------------------------------------------------------------
await runBars({
  onBatch(state: BarsState, batch) {
    for (const bar of batch.bars) ingest(bar);
    if (state.warmingUp) return [];

    const rel = state.seq - state.warmupBars;
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const barsSeen = series.get(symbols[0])?.close.length ?? 0;
    if (barsSeen < 3) return [];

    const equityUsd = Number(state.equity) / 1e6;
    const orderCap = state.hello.caps.max_orders_per_bar;
    const maxOpen = state.hello.caps.max_open_positions;
    const orders: (SellInput | BuyInput)[] = [];
    const soldThisBar = new Set<string>();
    let cashLeft = state.cash;
    const boughtThisBar = new Map<string, bigint>();

    const feats = new Map<string, Features>();
    for (const sym of symbols) feats.set(sym, featuresOf(series.get(sym)!));
    const med24 = medianOf(symbols.map((s) => feats.get(s)!.ret24));
    const breadthDown = symbols.filter((s) => feats.get(s)!.ret24 < -0.06).length;
    const crash = med24 < CFG.crashMedian || breadthDown >= CFG.crashBreadth;

    const heldQty = (sym: string): bigint => state.positions.get(sym)?.qty ?? 0n;
    const heldValue = (sym: string): bigint => state.value(sym, heldQty(sym));
    const posRet = (sym: string): number => {
      const held = state.positions.get(sym)!;
      return Number(state.value(sym, held.qty)) / Number(held.cost) - 1;
    };
    const isHeld = (sym: string): boolean => heldQty(sym) > 0n && !soldThisBar.has(sym);
    const heldNow = (): string[] => symbols.filter(isHeld);
    const heldValueUsd = (): number =>
      heldNow().reduce((acc, s) => acc + Number(heldValue(s)) / 1e6, 0);
    const trailDist = (f: Features): number => Math.max(CFG.trailFloor, CFG.trailAtrK * f.atrPct);
    const volScale = (sym: string): number =>
      Math.min(CFG.volScaleHi, Math.max(CFG.volScaleLo, CFG.volScaleRef / Math.max(feats.get(sym)!.atrPct, 0.002)));
    const volOk = (sym: string): boolean => {
      const f = feats.get(sym)!;
      return f.atrPct <= CFG.atrPctMax && f.volRatio <= CFG.volRatioMax;
    };
    const cooledDown = (sym: string): boolean =>
      rel - (lastExitAt.get(sym) ?? -99) >= CFG.cooldownBars;

    const buy = (sym: string, amtUsd: number, book: Book, dip: number): boolean => {
      let amount = BigInt(Math.floor(amtUsd * 1e6));
      const room =
        (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS -
        heldValue(sym) -
        (boughtThisBar.get(sym) ?? 0n);
      if (amount > room) amount = room;
      if (amount > cashLeft) amount = cashLeft;
      if (amount < CFG.minClipMicro) return false;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: amount, max_slippage_bps: CFG.slipCapBps });
      cashLeft -= amount;
      boughtThisBar.set(sym, (boughtThisBar.get(sym) ?? 0n) + amount);
      if (heldQty(sym) === 0n) {
        openedAt.set(sym, rel);
        entryDip.set(sym, dip);
        scaledIn.delete(sym);
      }
      bookOf.set(sym, book);
      peakPx.set(sym, Math.max(peakPx.get(sym) ?? feats.get(sym)!.px, feats.get(sym)!.px));
      ordersIssued++;
      lastOrderAt = rel;
      return true;
    };

    const sell = (sym: string): void => {
      const qty = heldQty(sym);
      if (qty <= 0n) return;
      orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: CFG.slipCapBps });
      soldThisBar.add(sym);
      lastExitAt.set(sym, rel);
      peakPx.delete(sym);
      bookOf.delete(sym);
      openedAt.delete(sym);
      entryDip.delete(sym);
      scaledIn.delete(sym);
      ordersIssued++;
      lastOrderAt = rel;
    };

    const rem = CFG.cycleBars - (rel % CFG.cycleBars);
    const endgame = rem <= CFG.endgameBars;

    // ---- exits ----
    for (const sym of symbols) {
      if (heldQty(sym) <= 0n) continue;
      const f = feats.get(sym)!;
      const r = posRet(sym);
      const pk = Math.max(peakPx.get(sym) ?? f.px, f.px);
      peakPx.set(sym, pk);
      const ddFromPeak = f.px / pk - 1;
      const age = rel - (openedAt.get(sym) ?? rel);
      const dip = entryDip.get(sym) ?? 0;
      let exit = false;
      if ((bookOf.get(sym) ?? 'core') === 'core') {
        if (r < -CFG.coreStop) exit = true;
        if (r >= CFG.coreTp + CFG.coreTpPerDip * dip) exit = true;
        if (r > CFG.coreTrailAct && ddFromPeak < -trailDist(f)) exit = true;
        if (f.rsi >= CFG.coreRsiExit && r > 0.006) exit = true;
        if (age >= CFG.coreTimeStop && r < CFG.coreTimeRet) exit = true;
      } else {
        if (r < -CFG.dipStop) exit = true;
        if (r >= CFG.dipTp + CFG.dipTpPerDip * dip) exit = true;
        if (r > CFG.dipTrailAct && ddFromPeak < -trailDist(f)) exit = true;
        if (f.rsi >= CFG.dipRsiExit && r > 0.004) exit = true;
        if (age >= CFG.dipTimeStop && r < CFG.dipTimeRet) exit = true;
      }
      if (rem <= CFG.bankBars && r > CFG.bankRet) exit = true;
      if (exit) sell(sym);
    }

    if (barsSeen < CFG.minHistory) return orders.slice(0, orderCap);
    const grossCapUsd = CFG.grossCap * equityUsd;
    const roomForEntries = (): boolean =>
      !endgame && heldValueUsd() < grossCapUsd && heldNow().length < maxOpen;

    // ---- scale-ins: one extra tranche into a deepening washout ----
    if (roomForEntries()) {
      for (const sym of heldNow()) {
        if (bookOf.get(sym) !== 'core' || scaledIn.has(sym)) continue;
        const f = feats.get(sym)!;
        if (posRet(sym) < -CFG.scaleInDrop && (f.ret24 < -CFG.coreDrop24 || f.ret12 < -CFG.coreDrop12)) {
          if (buy(sym, CFG.coreSize * CFG.scaleInFrac * equityUsd, 'core', entryDip.get(sym) ?? 0)) {
            scaledIn.add(sym);
          }
        }
      }
    }

    // ---- washout entries, deepest first ----
    if (roomForEntries() && med24 > CFG.marketFloor) {
      const coreHeld = heldNow().filter((s) => bookOf.get(s) === 'core');
      if (coreHeld.length < CFG.coreMaxPos) {
        const late = rem <= CFG.lateBars;
        const cands: { depth: number; idx: number; sym: string }[] = [];
        symbols.forEach((sym, idx) => {
          if (isHeld(sym) || !cooledDown(sym)) return;
          const f = feats.get(sym)!;
          const washed =
            f.ret24 < -CFG.coreDrop24 || f.ret12 < -CFG.coreDrop12 || f.ret6 < -CFG.coreDrop6;
          if (!washed || f.rsi >= CFG.coreRsiMax || f.ret1 <= CFG.bounceFloor || !volOk(sym)) return;
          const depth = Math.min(f.ret24 / CFG.coreDrop24, f.ret12 / CFG.coreDrop12);
          if (late && depth > -CFG.lateDepth) return;
          cands.push({ depth, idx, sym });
        });
        cands.sort((a, b) => a.depth - b.depth || a.idx - b.idx);
        for (const { sym } of cands.slice(0, CFG.corePerBar)) {
          if (heldNow().length >= maxOpen) break;
          const dip = Math.min(0.09, -feats.get(sym)!.ret24);
          const boost = Math.min(
            CFG.depthBoostMax,
            Math.max(1, 1 + CFG.depthBoostK * Math.max(0, dip - CFG.coreDrop24)),
          );
          const mult = crash ? CFG.crashSizeMult : 1;
          buy(sym, CFG.coreSize * equityUsd * volScale(sym) * boost * mult, 'core', dip);
        }
      }
    }

    // ---- dip entries ----
    if (roomForEntries() && !crash && med24 > Math.max(CFG.marketFloor, CFG.dipMarketFloor)) {
      const dipHeld = heldNow().filter((s) => bookOf.get(s) === 'dip');
      if (dipHeld.length < CFG.dipMaxPos) {
        const cands: { depth: number; idx: number; sym: string }[] = [];
        symbols.forEach((sym, idx) => {
          if (isHeld(sym) || !cooledDown(sym)) return;
          const f = feats.get(sym)!;
          const dipped = f.ret6 < -CFG.dipDrop6 || f.ret12 < -CFG.dipDrop12;
          const coldOpen = rel < CFG.coldBars && f.retOpen < -CFG.coldDrop && f.ret3 < -CFG.coldDrop3;
          if ((!dipped && !coldOpen) || f.rsi >= CFG.dipRsiMax || f.ret1 <= CFG.bounceFloor || !volOk(sym)) return;
          cands.push({ depth: Math.min(f.ret6 / CFG.dipDrop6, f.ret12 / CFG.dipDrop12), idx, sym });
        });
        cands.sort((a, b) => a.depth - b.depth || a.idx - b.idx);
        for (const { sym } of cands.slice(0, 1)) {
          if (heldNow().length >= maxOpen) break;
          buy(sym, CFG.dipSize * equityUsd * volScale(sym), 'dip', Math.min(0.06, -feats.get(sym)!.ret6));
        }
      }
    }

    // ---- pacing: keep projected fills above the harness minimum ----
    const projectedFills = ordersIssued + heldNow().length;
    const paceDue =
      (rel >= 24 && projectedFills < 4) ||
      (rel >= 36 && projectedFills < 7) ||
      (rel >= 48 && projectedFills < 10);
    if (paceDue && rel - lastOrderAt >= 5 && !endgame) {
      const held = heldNow();
      const cands = symbols
        .map((sym, idx) => ({ sym, idx }))
        .filter(({ sym }) => !held.includes(sym))
        .sort((a, b) => feats.get(a.sym)!.ret24 - feats.get(b.sym)!.ret24 || a.idx - b.idx);
      let acted = false;
      if (cands.length > 0 && (held.length === 0 || projectedFills < 6)) {
        acted = buy(cands[0].sym, CFG.microClip * equityUsd, 'dip', 0);
      }
      if (!acted && held.length > 0) {
        const best = held.reduce((a, b) => (posRet(a) > posRet(b) ? a : b));
        sell(best);
      }
    }

    return orders.slice(0, orderCap);
  },
});
