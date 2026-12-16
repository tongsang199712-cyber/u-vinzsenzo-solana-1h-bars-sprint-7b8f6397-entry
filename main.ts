// Solana 1H Bars Sprint entry: breadth-gated multi-horizon momentum rotation.
//
// Universe: 7 Solana assets on hourly bars (agent-fun/bars-replay/v1), long only,
// $10,000 paper capital, 25% max weight per asset, orders decided on bar k fill
// at bar k+1's open. The scored window is 72 bars (3 UTC days) with no warm-up
// history guaranteed, so every signal is computed from bars seen so far and the
// bot can be fully invested within the first few bars when the tape thrusts.
//
// Strategy shape (tuned on the dev window plus mirrored/shuffled robustness
// windows; the prize requires beating buy-and-hold, so the design goal is to
// track a strong tape closely while stepping aside in a falling one):
//   - Score: volatility-adjusted log returns over 4/8/16/32h horizons.
//   - Trend gate per asset: EMA12 > EMA48 (early on: close above EMA12 and
//     above its 6h-ago close). Only trending assets are held.
//   - Breadth-scaled exposure: exposure ramps with the fraction of the
//     universe in an uptrend; a drawdown brake cuts exposure past -8%.
//   - Picks: top 4 trending assets by score (top 5 when breadth >= 0.65),
//     weighted by inverse volatility tilted toward higher scores, capped at
//     the 25% weight cap. Rebalanced every 8 bars with a no-trade band so
//     small drifts do not churn fees (round trip ~30bps).
//   - Fast entries: a broad first-bar thrust (5+ assets closing above their
//     open) or a 3h breadth ignition in the first 12 bars enters immediately
//     instead of waiting for the first scheduled rebalance.
//   - Risk exits: a held asset closing 10% below its entry close is sold on
//     the next bar regardless of the rebalance schedule.
//   - Guardrail insurance: the minimum is 8 trades; if fills lag late in the
//     window the bot rotates its weakest holding into the strongest outsider
//     until the count is safely met.
//
// Fully deterministic: no randomness, no wall clock, ties break by symbol.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBAL_EVERY = 8;
const MIN_HIST = 2;
const HORIZONS = [4, 8, 16, 32] as const;
const HORIZON_W = [0.2, 0.3, 0.3, 0.2] as const;
const EMA_FAST = 12;
const EMA_SLOW = 48;
const TOP_N = 4;
const TOP_N_BROAD = 5;
const BROAD_AT = 0.65;
const TILT = 0.75;
const DD_BRAKE_AT = 0.08;
const DD_BRAKE_SPAN = 0.07;
const STOP_LOSS = 0.1;
const TRIM_BAND = 0.04;
const BUY_BAND = 0.02;
const MAX_SLIPPAGE_BPS = 500;

/** Close history per symbol in float price units, one entry per batch seen (null before its first bar). */
const closes = new Map<string, (number | null)[]>();
/** Entry close (float) per held symbol, set when the position first appears. */
const entryClose = new Map<string, number>();
let symbols: string[] = [];
let fills = 0;
let lastRebalScored = -1_000_000;
let peakEquity = 0;
let ignited = false;
let bar0Done = false;

function priceOf(state: BarsState, symbol: string): number | null {
  const c = state.close(symbol);
  if (c === null || c <= 0n) return null;
  const s = state.hello.symbols.find((x) => x.symbol === symbol)!;
  const v = Number(c) / 10 ** s.price_scale;
  // A zero, negative, or non-finite close must never reach the
  // log-return scoring below: treat it as a missing bar so the
  // asset simply sits this bar out instead of poisoning scores.
  return Number.isFinite(v) && v > 0 ? v : null;
}

function hist(symbol: string): (number | null)[] {
  return closes.get(symbol) ?? [];
}

/** Latest non-null close at or before index idx, with its index. */
function closeAt(symbol: string, idx: number): { v: number; i: number } | null {
  const h = hist(symbol);
  for (let i = Math.min(idx, h.length - 1); i >= 0; i--) {
    const v = h[i];
    if (v !== null && v !== undefined && Number.isFinite(v) && v > 0) return { v, i };
  }
  return null;
}

function ema(symbol: string, span: number): number | null {
  const h = hist(symbol);
  const k = 2 / (span + 1);
  let e: number | null = null;
  for (const v of h) {
    if (v === null || v === undefined) continue;
    e = e === null ? v : v * k + e * (1 - k);
  }
  return e;
}

/** Population stdev of log returns over the last lb bars (needs lb+1 closes). */
function vol(symbol: string, lb: number, nowIdx: number): number {
  const h = hist(symbol);
  const rs: number[] = [];
  for (let i = nowIdx - lb + 1; i <= nowIdx; i++) {
    const a = h[i - 1];
    const b = h[i];
    if (a === null || a === undefined || b === null || b === undefined || a <= 0 || b <= 0) continue;
    rs.push(Math.log(b / a));
  }
  if (rs.length < 2) return 1e-9;
  const mu = rs.reduce((x, y) => x + y, 0) / rs.length;
  const sd = Math.sqrt(rs.reduce((x, y) => x + (y - mu) * (y - mu), 0) / rs.length);
  return sd > 0 ? sd : 1e-9;
}

function scoreOf(symbol: string, nowIdx: number, scoredHist: number): number {
  const now = closeAt(symbol, nowIdx);
  if (now === null) return -9;
  let sc = 0;
  let tw = 0;
  for (let j = 0; j < HORIZONS.length; j++) {
    const lb = Math.min(HORIZONS[j]!, scoredHist);
    if (lb < 2) continue;
    const then = closeAt(symbol, now.i - lb);
    if (then === null || then.v <= 0) continue;
    const r = Math.log(now.v / then.v);
    sc += HORIZON_W[j]! * (r / (vol(symbol, lb, now.i) * Math.sqrt(lb)));
    tw += HORIZON_W[j]!;
  }
  return tw > 0 ? sc / tw : -9;
}

function trending(symbol: string, nowIdx: number, scoredHist: number): boolean {
  const now = closeAt(symbol, nowIdx);
  if (now === null) return false;
  if (scoredHist >= EMA_FAST) {
    const f = ema(symbol, EMA_FAST);
    const s = ema(symbol, EMA_SLOW);
    return f !== null && s !== null && f > s;
  }
  const e12 = ema(symbol, EMA_FAST);
  const lb = Math.min(6, scoredHist);
  const then = closeAt(symbol, now.i - lb);
  return e12 !== null && then !== null && now.v > e12 && now.v > then.v;
}

/** Turn target weights (fractions of equity) into orders under the caps. */
function ordersFor(state: BarsState, target: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = state.equity;
  if (equity <= 0n) return orders;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const eqF = Number(equity);
  let cashLeft = state.cash;
  const boughtBy = new Map<string, bigint>();

  // Exits and trims first (reply order: sells are decided before buys, and the
  // harness checks buys against cash before sell proceeds land).
  for (const symbol of symbols) {
    const pos = state.positions.get(symbol);
    if (pos === undefined || pos.qty <= 0n) continue;
    const curVal = state.value(symbol, pos.qty);
    const curW = Number(curVal) / eqF;
    const tgt = target.get(symbol) ?? 0;
    if (tgt <= 0.001) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (curW > tgt + TRIM_BAND) {
      const excessVal = BigInt(Math.floor((curW - tgt) * eqF));
      const price = state.close(symbol);
      if (price === null || price <= 0n) continue;
      const s = state.hello.symbols.find((x) => x.symbol === symbol)!;
      const qty =
        (excessVal * 10n ** BigInt(s.qty_scale + s.price_scale)) /
        (price * 10n ** BigInt(state.hello.capital.quote_scale));
      if (qty > 0n && qty < pos.qty && state.value(symbol, qty) >= minNotional) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }

  // Buys sized against current cash and the weight cap room.
  for (const symbol of symbols) {
    const tgt = target.get(symbol) ?? 0;
    if (tgt <= 0.001) continue;
    if (state.close(symbol) === null) continue;
    const pos = state.positions.get(symbol);
    const curVal = pos === undefined ? 0n : state.value(symbol, pos.qty);
    const want = BigInt(Math.floor(tgt * eqF)) - curVal;
    if (want <= 0n) continue;
    const isNew = pos === undefined || pos.qty <= 0n;
    if (!isNew && Number(want) / eqF < BUY_BAND) continue;
    const room = state.weightRoom(symbol) - (boughtBy.get(symbol) ?? 0n);
    let amt = want;
    if (amt > room) amt = room;
    if (amt > cashLeft) amt = cashLeft;
    if (amt < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= amt;
    boughtBy.set(symbol, (boughtBy.get(symbol) ?? 0n) + amt);
    if (orders.length >= state.hello.caps.max_orders_per_bar) break;
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

function computeTargets(state: BarsState, nowIdx: number, scoredHist: number): Map<string, number> {
  const target = new Map<string, number>();
  const scores = new Map<string, number>();
  const trend = new Map<string, boolean>();
  for (const s of symbols) {
    scores.set(s, scoreOf(s, nowIdx, scoredHist));
    trend.set(s, trending(s, nowIdx, scoredHist));
  }
  const breadth = symbols.filter((s) => trend.get(s)).length / symbols.length;
  const ranked = symbols
    .filter((s) => trend.get(s))
    .sort((a, b) => {
      const d = scores.get(b)! - scores.get(a)!;
      return d !== 0 ? d : a < b ? -1 : 1;
    });
  const picks = ranked.slice(0, breadth >= BROAD_AT ? TOP_N_BROAD : TOP_N);
  let expo = Math.max(0, Math.min(1, (breadth - 0.1) / 0.45));
  const dd = peakEquity > 0 ? 1 - Number(state.equity) / peakEquity : 0;
  if (dd > DD_BRAKE_AT) expo *= Math.max(0, 1 - (dd - DD_BRAKE_AT) / DD_BRAKE_SPAN);
  if (picks.length === 0 || expo <= 0.02) return target;
  const maxW = state.hello.caps.max_weight_bps / Number(BPS);
  const scs = picks.map((s) => scores.get(s)!);
  const mu = scs.reduce((x, y) => x + y, 0) / scs.length;
  const sd = Math.sqrt(scs.reduce((x, y) => x + (y - mu) * (y - mu), 0) / scs.length) || 1;
  const raw = new Map<string, number>();
  let tot = 0;
  for (const s of picks) {
    const r = (1 / vol(s, Math.min(24, scoredHist), closeAt(s, nowIdx)?.i ?? nowIdx)) * Math.exp((TILT * (scores.get(s)! - mu)) / sd);
    raw.set(s, r);
    tot += r;
  }
  for (const s of picks) target.set(s, Math.min(maxW, (expo * raw.get(s)!) / tot));
  return target;
}

await runBars({
  onHello(state) {
    symbols = state.hello.symbols.map((s) => s.symbol);
    peakEquity = Number(state.equity);
  },
  onBatch(state, batch) {
    // Record history (closes float) and fill count.
    for (const s of symbols) {
      const h = hist(s);
      h.push(priceOf(state, s));
      closes.set(s, h);
    }
    for (const f of batch.fills) if (f.status === 'filled') fills++;
    const nowIdx = batch.seq;
    const scoredHist = batch.seq - state.warmupBars;
    // Entry-price bookkeeping for the stop.
    for (const s of symbols) {
      const held = (state.positions.get(s)?.qty ?? 0n) > 0n;
      if (held && !entryClose.has(s)) {
        const p = priceOf(state, s);
        if (p !== null) entryClose.set(s, p);
      }
      if (!held) entryClose.delete(s);
    }
    if (state.warmingUp) return [];
    peakEquity = Math.max(peakEquity, Number(state.equity));

    // Stop-loss exits run every bar, ahead of the rebalance schedule.
    if (scoredHist >= 3) {
      const bad: string[] = [];
      for (const s of symbols) {
        const e = entryClose.get(s);
        const p = priceOf(state, s);
        if (e !== undefined && p !== null && p < e * (1 - STOP_LOSS)) bad.push(s);
      }
      if (bad.length > 0) {
        const target = new Map<string, number>();
        const eqF = Number(state.equity);
        for (const s of symbols) {
          const pos = state.positions.get(s);
          if (pos !== undefined && pos.qty > 0n && !bad.includes(s)) {
            target.set(s, Number(state.value(s, pos.qty)) / eqF);
          }
        }
        return ordersFor(state, target);
      }
    }

    // First scored bar: broad thrust (5+ closes above opens) enters at once.
    if (!bar0Done && scoredHist === 0) {
      bar0Done = true;
      const bars = new Map(batch.bars.map((b) => [b.symbol, b]));
      const thrust = symbols.filter((s) => {
        const b = bars.get(s);
        return b !== undefined && BigInt(b.c) > BigInt(b.o);
      });
      if (thrust.length >= 5) {
        const ranked = [...symbols]
          .filter((s) => bars.has(s))
          .sort((a, b) => {
            const ra = Number(BigInt(bars.get(a)!.c)) / Number(BigInt(bars.get(a)!.o));
            const rb = Number(BigInt(bars.get(b)!.c)) / Number(BigInt(bars.get(b)!.o));
            return rb !== ra ? rb - ra : a < b ? -1 : 1;
          });
        const picks = ranked.slice(0, TOP_N);
        const target = new Map<string, number>();
        const maxW = state.hello.caps.max_weight_bps / Number(BPS);
        for (const s of picks) target.set(s, Math.min(maxW, 1 / picks.length));
        lastRebalScored = scoredHist;
        ignited = true;
        return ordersFor(state, target);
      }
      return [];
    }

    if (scoredHist < MIN_HIST) return [];

    // Ignition: broad 3h thrust inside the first 12 scored bars.
    if (!ignited && scoredHist <= 12) {
      const lb = Math.min(3, scoredHist);
      let up = 0;
      for (const s of symbols) {
        const now = closeAt(s, nowIdx);
        const then = now === null ? null : closeAt(s, now.i - lb);
        if (now !== null && then !== null && now.v > then.v) up++;
      }
      if (up >= 5) {
        ignited = true;
        lastRebalScored = scoredHist;
        const scores = new Map(symbols.map((s) => [s, scoreOf(s, nowIdx, scoredHist)]));
        const ranked = [...symbols].sort((a, b) => {
          const d = scores.get(b)! - scores.get(a)!;
          return d !== 0 ? d : a < b ? -1 : 1;
        });
        const trendPicks = ranked.filter((s) => trending(s, nowIdx, scoredHist)).slice(0, TOP_N);
        const picks = trendPicks.length > 0 ? trendPicks : ranked.slice(0, TOP_N);
        const target = new Map<string, number>();
        const maxW = state.hello.caps.max_weight_bps / Number(BPS);
        for (const s of picks) target.set(s, Math.min(maxW, 1 / picks.length));
        return ordersFor(state, target);
      }
    }

    // Guardrail insurance: rotate weakest -> strongest until fills are safe.
    if (scoredHist >= 48 && fills < 9 && scoredHist - lastRebalScored >= 3) {
      lastRebalScored = scoredHist;
      const held = symbols.filter((s) => (state.positions.get(s)?.qty ?? 0n) > 0n);
      const r12 = (s: string): number => {
        const now = closeAt(s, nowIdx);
        const then = now === null ? null : closeAt(s, now.i - Math.min(12, scoredHist));
        return now !== null && then !== null && then.v > 0 ? now.v / then.v : 0;
      };
      const target = new Map<string, number>();
      const eqF = Number(state.equity);
      if (held.length > 0) {
        const weakest = [...held].sort((a, b) => r12(a) - r12(b) || (a < b ? -1 : 1))[0]!;
        const outsiders = symbols.filter((s) => !held.includes(s));
        const strongest = outsiders.length > 0 ? [...outsiders].sort((a, b) => r12(b) - r12(a) || (a < b ? -1 : 1))[0]! : null;
        for (const s of held) {
          if (s !== weakest) target.set(s, Number(state.value(s, state.positions.get(s)!.qty)) / eqF);
        }
        if (strongest !== null) target.set(strongest, 0.15);
      } else {
        const best = [...symbols].sort((a, b) => r12(b) - r12(a) || (a < b ? -1 : 1))[0]!;
        target.set(best, 0.15);
      }
      return ordersFor(state, target);
    }

    if (scoredHist - lastRebalScored < REBAL_EVERY) return [];
    lastRebalScored = scoredHist;
    return ordersFor(state, computeTargets(state, nowIdx, scoredHist));
  },
});
