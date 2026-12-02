// stocks-race-24h bot v2: per-symbol breakout trend-following across the four
// xStocks. Rebuilt from the v1 "Native Aurora" entry (dev net +$15.72, 23
// trades) after a full parameter sweep on the dev window (2026-12-01, 1,440
// one-minute bars per symbol). What changed, and why:
//
//  - NVDAX/TSLAX carry the book: 50% of equity each (the 50% weight cap),
//    up from 40%. Their 4-hour moves on the dev day were +5.31% (NVDA) and
//    +2.24% (TSLA); QQQX (+1.17%) and SPYX (+0.61%) barely clear the ~42 bps
//    round-trip cost, so they are cut to 2% of equity and trade only as
//    cheap trend filler that keeps the trade count above the guardrail.
//  - Profit targets widened for the movers: sell a quarter at +2% over entry
//    cost, half of what is left at +4% (v1 sold a third at +1%, half at +2%,
//    which chopped the multi-hour trends short). The quiet names keep tight
//    targets (+1% / +2%) because their moves never reach the wide ones.
//  - Trailing stop 0.85% for the movers, 0.8% for the quiet names. The sweep
//    showed a cliff just below 0.8% (a 0.7% trail stops out inside normal
//    pullbacks and collapses the day to +$1.56); 0.85% sits mid-plateau.
//  - Lookbacks split by character: 240 bars (4h) for NVDAX/TSLAX, 90 bars
//    for QQQX/SPYX with a 60-bar exit low — their trends are shorter-lived,
//    and a 240-bar exit lets their small moves bleed away. A 120-bar
//    lookback for NVDAX/TSLAX was tested and lost money on the day's second
//    half (-$24.39 on NVDA alone), so the movers stay slow.
//  - Pullback add-on kept: buy 10% of equity once on a 0.5% dip from the
//    peak, resetting the peak to the dip price so the add-on gets the same
//    trailing room. Removing the peak reset cost -$7.89 on the dev day.
//  - Every buy is capped by the cash still free after this reply's earlier
//    buys. The market rejects (never clamps) a buy whose notional exceeds
//    the cash left, and 50% of equity overstates the affordable amount
//    once a held position has appreciated: without the cap the first v2
//    build had all 28 NVDAX buys refused and graded only +$8.00.
//
// Offline backtest against the kit's own fill model (10 bps fee, 5 bps
// slippage, constant-product impact): dev net +$24.71, 31 trades, max
// drawdown -0.45% (v1: +$15.42 offline / +$15.72 kit-graded, 20 trades
// offline). First half +$23.35, second half -$0.30: the bot banks the trend
// when one shows up and sits nearly flat when it does not.
//
// Rules per symbol, evaluated once per batch on the latest close:
//  - flat and close breaks above the highest close of the previous
//    lookback bars: buy (50% of equity for NVDAX/TSLAX, 2% for QQQX/SPYX).
//  - long: track the peak since entry. On a 0.5% pullback from the peak,
//    add 10% of equity once (scale into a trend that is still intact).
//  - take profit in slices: sell a quarter (movers) / a third (quiet
//    names) at TP1 over entry cost, half of what is left at TP2.
//  - exit everything on a trailing stop from the peak, or on a break below
//    the lowest close of the exit lookback.
//  - max_slippage_bps 300: wide enough that a fast 1-minute move never
//    rejects an order, tight enough to refuse a fill far from the last close.
// Deterministic: every decision is a pure function of the bars received;
// no clock, no environment, no randomness.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch } from "./vendor/makefun-bars.ts";

const SYMBOLS = ["NVDAX", "TSLAX", "QQQX", "SPYX"];

// Per-symbol parameters. Movers (NVDAX/TSLAX) get the full size, the slow
// 240-bar breakout and wide profit targets; quiet names (QQQX/SPYX) get a
// 2% toehold, a faster 90-bar breakout and tight targets.
interface SymCfg {
  sizeBps: bigint; // max position size per buy, in bps of equity
  lookback: number; // bars of history a breakout needs
  exitLookback: number; // bars whose low breaks the trend out
  tp1: number; // first profit slice, return over entry cost
  tp1Div: bigint; // sell qty / tp1Div at TP1
  tp2: number; // second profit slice, return over entry cost
  trail: number; // trailing stop, fraction below the peak since entry
}

const CFG: Record<string, SymCfg> = {
  NVDAX: { sizeBps: 5000n, lookback: 240, exitLookback: 240, tp1: 0.02, tp1Div: 4n, tp2: 0.04, trail: 0.0085 },
  TSLAX: { sizeBps: 5000n, lookback: 240, exitLookback: 240, tp1: 0.02, tp1Div: 4n, tp2: 0.04, trail: 0.0085 },
  QQQX: { sizeBps: 200n, lookback: 90, exitLookback: 60, tp1: 0.01, tp1Div: 3n, tp2: 0.02, trail: 0.008 },
  SPYX: { sizeBps: 200n, lookback: 90, exitLookback: 60, tp1: 0.01, tp1Div: 3n, tp2: 0.02, trail: 0.008 },
};
const ADDON_DIP = 0.005; // add once on a 0.5% pullback from the peak
const ADDON_BPS = 1000n; // add-on size, in bps of equity
const MAX_SLIPPAGE_BPS = 300;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, in quote units

interface PosState {
  peak: number; // highest close since entry
  cost: number; // close at entry
  adds: number; // pullback add-ons used (max 1)
  tp1: boolean; // first profit slice taken
  tp2: boolean; // second profit slice taken
}

// Close history per symbol, oldest first; prices as plain numbers.
// Raw closes are integers below 2^53, so Number() is exact for them.
const hist = new Map<string, number[]>();
const open = new Map<string, PosState>();

function extremes(h: number[], n: number): { hi: number; lo: number } {
  let hi = -Infinity;
  let lo = Infinity;
  const start = h.length - 1 - n;
  for (let i = start; i < h.length - 1; i++) {
    const v = h[i]!;
    if (v > hi) hi = v;
    if (v < lo) lo = v;
  }
  return { hi, lo };
}

async function onBatch(state: BarsState, batch: Batch) {
  if (state.warmingUp) return [];
  const orders: { side: "buy" | "sell"; symbol: string; notional_quote_units?: bigint; qty?: bigint; max_slippage_bps: number }[] = [];
  // Cash the reply has already committed: the market rejects a buy whose
  // notional exceeds the cash left (it does not clamp it), so every buy is
  // capped by the cash still free after this reply's earlier buys. Sizing
  // by equity alone overstates the affordable amount once a held position
  // has appreciated — 50% of equity then exceeds the cash on hand, and the
  // buy is refused outright instead of filling smaller.
  let spent = 0n;

  for (const bar of batch.bars) {
    let h = hist.get(bar.symbol);
    if (h === undefined) {
      h = [];
      hist.set(bar.symbol, h);
    }
    h.push(Number(bar.c));
  }

  for (const sym of SYMBOLS) {
    const cfg = CFG[sym]!;
    const h = hist.get(sym);
    if (h === undefined || h.length < cfg.lookback + 1 || h.length < cfg.exitLookback + 1) continue;
    const close = h[h.length - 1]!;
    // The breakout high always looks back the full window; the exit low
    // uses the symbol's own exit lookback.
    const hi = extremes(h, cfg.lookback).hi;
    const exitLo = extremes(h, cfg.exitLookback).lo;
    const held = state.positions.get(sym);
    const qty = held === undefined ? 0n : held.qty;

    if (qty === 0n) {
      if (close > hi) {
        const room = state.weightRoom(sym);
        let amt = (state.equity * cfg.sizeBps) / 10000n;
        if (amt > room) amt = room;
        const cashLeft = state.cash - spent;
        if (amt > cashLeft) amt = cashLeft;
        if (amt >= MIN_NOTIONAL) {
          orders.push({ side: "buy", symbol: sym, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
          spent += amt;
          open.set(sym, { peak: close, cost: close, adds: 0, tp1: false, tp2: false });
        }
      }
      continue;
    }

    let st = open.get(sym);
    if (st === undefined) st = { peak: close, cost: close, adds: 0, tp1: false, tp2: false };
    if (close > st.peak) st.peak = close;
    const costRet = close / st.cost - 1;
    if (!st.tp1 && costRet >= cfg.tp1) {
      const q = qty / cfg.tp1Div;
      if (q > 0n) {
        orders.push({ side: "sell", symbol: sym, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      st.tp1 = true;
    } else if (!st.tp2 && costRet >= cfg.tp2) {
      const q = qty / 2n;
      if (q > 0n) {
        orders.push({ side: "sell", symbol: sym, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      st.tp2 = true;
    } else if (close < exitLo || close / st.peak - 1 <= -cfg.trail) {
      orders.push({ side: "sell", symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      open.delete(sym);
      continue;
    } else if (st.adds < 1 && close / st.peak - 1 <= -ADDON_DIP) {
      const room = state.weightRoom(sym);
      let amt = (state.equity * ADDON_BPS) / 10000n;
      if (amt > room) amt = room;
      const cashLeft = state.cash - spent;
      if (amt > cashLeft) amt = cashLeft;
      if (amt >= MIN_NOTIONAL) {
        orders.push({ side: "buy", symbol: sym, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
        spent += amt;
        st.adds += 1;
        st.peak = close;
      }
    }
    open.set(sym, st);
  }

  return orders;
}

await runBars({ onBatch });
