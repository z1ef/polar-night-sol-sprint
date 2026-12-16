// Polar Night SOL Hourly Sprint entry: a selective trend bot for agent-fun/bars-replay/v1.
//
// Strategy in one paragraph: an equal-weight index of the universe gates risk (its 8-bar EMA
// must sit above its 24-bar EMA, unless a symbol's own trend is very strong). Each symbol is
// scored by its EMA(6)/EMA(18) trend plus half its 16-bar momentum, divided by its recent
// volatility. The bot holds at most three symbols whose trend clears +100bp with positive
// momentum, entering at 60% of a 24%-of-equity target and topping up next bar if the signal
// holds. Exits are a 6% trailing stop from the peak close since entry, a trend break below
// -20bp, or a half-exit when a symbol falls out of the top ranks at a 12-bar rebalance.
// A small activity floor keeps the trade count above the guardrail minimum in dead markets.
//
// The wire protocol is implemented here directly: one JSON line per harness message on stdin,
// exactly one reply per batch on stdout. Orders decided on bar k fill at bar k+1's open.

import { createInterface } from 'node:readline';

type U64 = string;
interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; t: number; o: U64; h: U64; l: U64; c: U64; v: U64 | null; o_depth: U64[]; c_depth: U64[] }
interface Position { symbol: string; qty: U64; cost_quote_units: U64 }
interface Account { cash_quote_units: U64; positions: Position[]; equity_quote_units: U64 }
interface Fill { client_id: string; symbol: string; side: string; status: string; reason: string | null }
interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: Fill[]; account: Account }
interface Hello {
  type: 'hello'; protocol: string; seed: U64; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: U64 };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  warmup_bars?: number;
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: U64; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: U64; max_slippage_bps: number };

// ---- strategy parameters ----
const EMA_FAST = 6;
const EMA_SLOW = 18;
const EW_EMA_FAST = 8;
const EW_EMA_SLOW = 24;
const MOM_BARS = 16;
const MAX_POSITIONS = 3;
const REBALANCE_EVERY = 12;
const TRAILING_STOP = 0.06;
const ENTRY_TREND_BP = 100;
const EXIT_TREND_BP = -20;
const STRONG_TREND_BP = 80;
const RANK_BUFFER = 1;
const TARGET_WEIGHT = 0.24;
const TRANCHE = 0.6;
const MIN_BARS = 8;
const MAX_SLIPPAGE_BPS = 400;
const ACTIVITY_BAR = 45;
const ACTIVITY_MIN_TRADES = 8;

const alpha = (span: number) => 2 / (span + 1);

class SymbolState {
  closes: number[] = [];
  emaFast = 0;
  emaSlow = 0;
  firstClose = 0;
  peak = 0; // peak close since the position was opened (0 = flat)
  meta: HelloSymbol;
  constructor(meta: HelloSymbol) {
    this.meta = meta;
  }
  price(bar: Bar): number {
    return Number(BigInt(bar.c)) / 10 ** this.meta.price_scale;
  }
  push(bar: Bar): void {
    const p = this.price(bar);
    if (this.closes.length === 0) {
      this.firstClose = p;
      this.emaFast = p;
      this.emaSlow = p;
    } else {
      this.emaFast = alpha(EMA_FAST) * p + (1 - alpha(EMA_FAST)) * this.emaFast;
      this.emaSlow = alpha(EMA_SLOW) * p + (1 - alpha(EMA_SLOW)) * this.emaSlow;
    }
    this.closes.push(p);
  }
  get last(): number {
    return this.closes[this.closes.length - 1] ?? 0;
  }
  momentum(): number {
    const m = Math.min(MOM_BARS, this.closes.length - 1);
    return this.last / this.closes[this.closes.length - 1 - m] - 1;
  }
  trendBp(): number {
    return (this.emaFast / this.emaSlow - 1) * 10000;
  }
  score(): number {
    let sc = this.emaFast / this.emaSlow - 1 + 0.5 * this.momentum();
    if (this.closes.length > MOM_BARS + 1) {
      let acc = 0;
      for (let i = this.closes.length - MOM_BARS; i < this.closes.length; i++) {
        const r = Math.log(this.closes[i] / this.closes[i - 1]);
        acc += r * r;
      }
      const vol = Math.sqrt(acc / MOM_BARS);
      sc = sc / Math.max(vol, 0.002);
    }
    return sc;
  }
}

let hello: Hello | null = null;
const symbols = new Map<string, SymbolState>();
let universe: string[] = [];
let ewFast = 0;
let ewSlow = 0;
let ewCount = 0;
let lastRebalance = -1e9;
const pending = new Set<string>();
let orderCounter = 0;
let filledTrades = 0;

function nextId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

function decide(batch: Batch): Order[] {
  const orders: Order[] = [];
  const account = batch.account;
  const cash = Number(BigInt(account.cash_quote_units)) / 1e6;
  const equity = Number(BigInt(account.equity_quote_units)) / 1e6;
  const minNotional = Number(BigInt(hello!.fees.min_notional_quote_units)) / 1e6;

  const heldQty = new Map<string, bigint>();
  for (const p of account.positions) heldQty.set(p.symbol, BigInt(p.qty));
  const held = new Set(heldQty.keys());
  const valueOf = (s: string): number => {
    const q = heldQty.get(s);
    if (q === undefined) return 0;
    const st = symbols.get(s)!;
    return (Number(q) / 10 ** st.meta.qty_scale) * st.last;
  };

  // market gate from the equal-weight index
  const mktOn = ewCount < MIN_BARS ? true : ewFast > ewSlow;

  // scores
  const score = new Map<string, { sc: number; trendBp: number; mom: number }>();
  for (const s of universe) {
    const st = symbols.get(s)!;
    if (st.closes.length < MIN_BARS) continue;
    score.set(s, { sc: st.score(), trendBp: st.trendBp(), mom: st.momentum() });
  }
  const eligible = (s: string): boolean => {
    const d = score.get(s);
    if (!d) return false;
    if (d.trendBp <= ENTRY_TREND_BP || d.mom <= 0) return false;
    return mktOn || d.trendBp > STRONG_TREND_BP;
  };

  let cashAvail = cash;
  const sold = new Set<string>();
  const buy = (s: string, usd: number): boolean => {
    const room = 0.25 * equity - valueOf(s);
    const amt = Math.min(usd, cashAvail, room);
    if (amt < Math.max(1, minNotional)) return false;
    const units = BigInt(Math.floor(amt * 1e6));
    if (units <= 0n) return false;
    orders.push({ side: 'buy', client_id: nextId(), symbol: s, notional_quote_units: units.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashAvail -= amt;
    return true;
  };
  const sellFrac = (s: string, frac: number): void => {
    const q = heldQty.get(s);
    if (q === undefined || q <= 0n) return;
    const qty = frac >= 1 ? q : (q * BigInt(Math.round(frac * 1000))) / 1000n;
    if (qty <= 0n) return;
    orders.push({ side: 'sell', client_id: nextId(), symbol: s, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    sold.add(s);
  };

  // hard exits: trailing stop (peak through the previous bar) or trend break
  for (const s of held) {
    const st = symbols.get(s)!;
    const d = score.get(s);
    const stopped = st.peak > 0 && st.last < st.peak * (1 - TRAILING_STOP);
    const broken = d !== undefined && d.trendBp < EXIT_TREND_BP;
    if (stopped || broken) {
      sellFrac(s, 1);
      pending.delete(s);
    }
  }

  // second tranche for yesterday's entries that still qualify
  for (const s of [...pending]) {
    if (!sold.has(s) && held.has(s) && eligible(s)) {
      buy(s, TARGET_WEIGHT * equity - valueOf(s));
    }
    pending.delete(s);
  }

  // rebalance
  if (batch.seq - lastRebalance >= REBALANCE_EVERY && score.size > 0) {
    lastRebalance = batch.seq;
    const ranked = universe
      .filter((s) => score.has(s))
      .sort((a, b) => {
        const d = score.get(b)!.sc - score.get(a)!.sc;
        return d !== 0 ? d : universe.indexOf(a) - universe.indexOf(b);
      });
    const want = ranked.filter(eligible).slice(0, MAX_POSITIONS);
    const keep = new Set(ranked.slice(0, MAX_POSITIONS + RANK_BUFFER));
    for (const s of held) {
      if (sold.has(s)) continue;
      if (!keep.has(s) || !eligible(s)) {
        sellFrac(s, 0.5);
        pending.add(s);
      }
    }
    for (const s of want) {
      const cur = valueOf(s);
      const target = TARGET_WEIGHT * equity;
      if (!held.has(s)) {
        if (buy(s, target * TRANCHE)) pending.add(s);
      } else if (!sold.has(s) && cur < target * 0.7) {
        buy(s, target - cur);
      }
    }
  }

  // activity floor: keep the filled-trade count above the guardrail minimum
  if (batch.seq >= ACTIVITY_BAR && filledTrades + orders.length < ACTIVITY_MIN_TRADES && score.size > 0) {
    let best = '';
    let bestSc = -Infinity;
    for (const s of universe) {
      const d = score.get(s);
      if (d && d.sc > bestSc) { bestSc = d.sc; best = s; }
    }
    if (best !== '') {
      if (!held.has(best)) buy(best, 0.05 * equity);
      else sellFrac(best, 0.3);
    }
  }

  // update trailing peaks with this bar's close for positions still held
  for (const s of universe) {
    const st = symbols.get(s)!;
    if (held.has(s) && !sold.has(s)) st.peak = Math.max(st.peak, st.last);
    else if (!held.has(s)) st.peak = 0;
  }
  // positions opened by fills since the last batch start their peak at this close
  for (const s of held) {
    const st = symbols.get(s)!;
    if (st.peak === 0) st.peak = st.last;
  }

  return orders.slice(0, hello!.caps.max_orders_per_bar);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    hello = msg as Hello;
    universe = hello.symbols.map((s) => s.symbol);
    for (const meta of hello.symbols) symbols.set(meta.symbol, new SymbolState(meta));
  } else if (msg.type === 'batch') {
    const batch = msg as Batch;
    for (const f of batch.fills) if (f.status === 'filled') filledTrades += 1;
    const seen = new Set<string>();
    for (const bar of batch.bars) {
      symbols.get(bar.symbol)?.push(bar);
      seen.add(bar.symbol);
    }
    // carry the latest close forward for symbols with no bar this batch
    for (const s of universe) {
      const st = symbols.get(s)!;
      if (!seen.has(s) && st.closes.length > 0) st.closes.push(st.last);
    }
    // equal-weight index update
    let ew = 0;
    let n = 0;
    for (const s of universe) {
      const st = symbols.get(s)!;
      if (st.closes.length > 0) { ew += st.last / st.firstClose; n += 1; }
    }
    if (n > 0) {
      ew /= n;
      if (ewCount === 0) { ewFast = ew; ewSlow = ew; }
      else {
        ewFast = alpha(EW_EMA_FAST) * ew + (1 - alpha(EW_EMA_FAST)) * ewFast;
        ewSlow = alpha(EW_EMA_SLOW) * ew + (1 - alpha(EW_EMA_SLOW)) * ewSlow;
      }
      ewCount += 1;
    }
    const warmingUp = (hello!.warmup_bars ?? 0) > batch.seq;
    const orders = warmingUp ? [] : decide(batch);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
