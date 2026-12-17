// Panda compression-breakout rotation for make.fun's Free Solana Hourly
// Bars Sprint (agent-fun/bars-replay/v1, hourly bars, long only, $10,000
// paper USDC, 25% max weight, 10 bps fee + 5 bps slippage, orders decided
// on bar k fill at bar k+1's open, 64 warm-up bars then a 72-bar window).
//
// The house buy-and-hold baseline is fully invested from the first scored
// bar, so it owns every drawdown whole. This bot is the opposite shape:
// cash by default, and it only pays for strength that has already printed.
//
//   Breakout sleeve: a symbol must close above the highest close of the
//     prior 8 hourly bars (a fresh 8-bar high, not a dip), with the 12-bar
//     EMA above the 36-bar EMA (the slower trend agrees) and a 6-bar return
//     that is positive but under +4.5% (momentum, not a vertical chase).
//     Candidates are ranked by breakout strength divided by trailing
//     24-bar realised volatility, and sized inversely to that volatility:
//     calm breakouts get up to 24% of equity, wild ones as little as 12%,
//     and anything with hourly vol above 2% is skipped outright. At most
//     4 positions, 10-bar cooldown per symbol after an exit.
//   Exits bank gains instead of riding beta: +5.5% take-profit, -2.5%
//     stop-loss, 24 bars maximum hold, and a trailing bank -- once a
//     position has been up at least +1.5%, a 2.5% fall from its peak close
//     sells it, so a breakout that stalls hands back only part of the move.
//   Probe fallback: the guardrails demand at least 8 trades. If by scored
//     bar 44 fewer than 5 buys have been sent and nothing is held, the four
//     calmest symbols (lowest 24-bar vol, preferring those above their
//     36-bar EMA) are bought at 8% each with +3% / -3% / 14-bar exits, so
//     a dead-quiet window still clears the trade minimum from cash.
//
// Everything is a pure function of the bars and account state seen so far:
// no clock, no environment, no files, no network, no randomness, and ties
// keep universe order, so the grader's two executions produce identical
// action logs. The wire protocol is spoken through the vendored
// makefun-bars shim; there are no dependencies to install.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- strategy constants ----
const BREAKOUT_BARS = 8; // close must beat the highest close of these prior bars
const FAST_EMA = 12;
const SLOW_EMA = 36;
const MOMENTUM_BARS = 6;
const MAX_MOMENTUM_BPS = 450; // 6-bar return must be in (0, +4.5%]
const VOL_BARS = 24; // trailing bars for realised volatility
const MAX_VOL = 0.02; // skip symbols wilder than 2% hourly vol
const MIN_WEIGHT_BPS = 1200; // inverse-vol sizing floor: 12% of equity
const MAX_WEIGHT_BPS = 2400; // inverse-vol sizing cap: 24% (harness cap 25%)
const MAX_POSITIONS = 4;
const TAKE_PROFIT_BPS = 550;
const STOP_LOSS_BPS = -250;
const TRAIL_ARM_BPS = 150; // trailing bank arms after +1.5% peak gain
const TRAIL_DROP_BPS = -250; // ...and sells on a 2.5% fall from the peak
const MAX_HOLD_BARS = 24;
const COOLDOWN_BARS = 10;
const PROBE_FROM_BAR = 44; // scored bar; leaves room for probe exits
const PROBE_TARGET_BUYS = 5;
const PROBE_WEIGHT_BPS = 800;
const PROBE_TAKE_PROFIT_BPS = 300;
const PROBE_STOP_LOSS_BPS = -300;
const PROBE_MAX_HOLD_BARS = 14;
const MAX_SLIPPAGE_BPS = 10_000;

type Kind = 'breakout' | 'probe';

// ---- state, all derived from the bars seen so far ----
const closes = new Map<string, (bigint | null)[]>();
const fastEma = new Map<string, number>();
const slowEma = new Map<string, number>();
const entryBar = new Map<string, number>();
const entryKind = new Map<string, Kind>();
const peakValue = new Map<string, bigint>(); // best position value seen
const cooldownUntil = new Map<string, number>();
let buysSent = 0;
let probed = false;

/** Close at an absolute seq as a float, or null if absent. Ratios only. */
function closeAt(symbol: string, seq: number): number | null {
  const h = closes.get(symbol);
  if (!h || seq < 0 || seq >= h.length) return null;
  const v = h[seq];
  return v === null || v === undefined ? null : Number(v);
}

/** Return in bps of close[seq] vs close[seq-back], or null without both. */
function retBps(symbol: string, seq: number, back: number): number | null {
  const now = closeAt(symbol, seq);
  const then = closeAt(symbol, seq - back);
  if (now === null || then === null || then === 0) return null;
  return Math.round((now / then - 1) * 10_000);
}

/** Stdev of the last VOL_BARS hourly log returns, or null without history. */
function realisedVol(symbol: string, seq: number): number | null {
  const rets: number[] = [];
  for (let j = seq - VOL_BARS + 1; j <= seq; j++) {
    const a = closeAt(symbol, j);
    const b = closeAt(symbol, j - 1);
    if (a === null || b === null || a <= 0 || b <= 0) return null;
    rets.push(Math.log(a / b));
  }
  const mean = rets.reduce((x, r) => x + r, 0) / rets.length;
  const variance = rets.reduce((x, r) => x + (r - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

/** A buy order for weightBps of equity, clipped to cash, cap and minimum. */
function buyOrder(state: BarsState, symbol: string, weightBps: number): OrderInput | null {
  const cap = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
  let slice = (BigInt(weightBps) * state.equity) / BPS;
  if (slice > cap) slice = cap;
  if (slice > state.cash) slice = state.cash;
  if (slice < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  return { side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    // Record every close (warm-up included) and advance both EMAs.
    for (const { symbol } of state.hello.symbols) {
      const h = closes.get(symbol) ?? [];
      while (h.length < seq) h.push(null);
      h[seq] = state.close(symbol);
      closes.set(symbol, h);
      const c = closeAt(symbol, seq);
      if (c !== null) {
        const f = fastEma.get(symbol);
        fastEma.set(symbol, f === undefined ? c : f + (2 / (FAST_EMA + 1)) * (c - f));
        const s = slowEma.get(symbol);
        slowEma.set(symbol, s === undefined ? c : s + (2 / (SLOW_EMA + 1)) * (c - s));
      }
    }
    if (state.warmingUp) return [];
    const scoredBar = seq - state.warmupBars;
    const orders: OrderInput[] = [];

    // 1. Exits first. A sell's proceeds never fund a same-reply buy, so
    //    when anything sells, buys wait for the next bar.
    for (const [symbol, pos] of state.positions) {
      const value = state.value(symbol, pos.qty);
      const peak = peakValue.get(symbol);
      if (peak === undefined || value > peak) peakValue.set(symbol, value);
      const best = peakValue.get(symbol) ?? value;
      const pnlBps = pos.cost > 0n ? Number(((value - pos.cost) * BPS) / pos.cost) : 0;
      const peakBps = pos.cost > 0n ? Number(((best - pos.cost) * BPS) / pos.cost) : 0;
      const fromPeakBps = best > 0n ? Number(((value - best) * BPS) / best) : 0;
      const held = seq - (entryBar.get(symbol) ?? seq);
      const kind = entryKind.get(symbol) ?? 'breakout';
      let exit: boolean;
      if (kind === 'probe') {
        exit = pnlBps >= PROBE_TAKE_PROFIT_BPS || pnlBps <= PROBE_STOP_LOSS_BPS || held >= PROBE_MAX_HOLD_BARS;
      } else {
        exit =
          pnlBps >= TAKE_PROFIT_BPS ||
          pnlBps <= STOP_LOSS_BPS ||
          held >= MAX_HOLD_BARS ||
          (peakBps >= TRAIL_ARM_BPS && fromPeakBps <= TRAIL_DROP_BPS);
      }
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
        entryBar.delete(symbol);
        entryKind.delete(symbol);
        peakValue.delete(symbol);
      }
    }
    if (orders.length > 0) return orders;

    // 2. Breakout entries, strongest calm breakout first.
    if (state.positions.size < MAX_POSITIONS) {
      const candidates: { symbol: string; score: number; weightBps: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (state.positions.has(symbol)) continue;
        if (seq < (cooldownUntil.get(symbol) ?? 0)) continue;
        const now = closeAt(symbol, seq);
        if (now === null) continue;
        // Fresh 8-bar high: strictly above every prior close in the window.
        let priorMax: number | null = null;
        let complete = true;
        for (let j = seq - BREAKOUT_BARS; j < seq; j++) {
          const v = closeAt(symbol, j);
          if (v === null) { complete = false; break; }
          if (priorMax === null || v > priorMax) priorMax = v;
        }
        // Require at least +2 bps over the prior high, so an exact retest
        // of the range top (no new ground) does not count as a breakout.
        if (!complete || priorMax === null || now <= priorMax * 1.0002) continue;
        const fast = fastEma.get(symbol);
        const slow = slowEma.get(symbol);
        if (fast === undefined || slow === undefined || fast <= slow) continue;
        const momentum = retBps(symbol, seq, MOMENTUM_BARS);
        if (momentum === null || momentum <= 0 || momentum > MAX_MOMENTUM_BPS) continue;
        const vol = realisedVol(symbol, seq);
        if (vol === null || vol > MAX_VOL) continue;
        const strength = now / priorMax - 1;
        const score = strength / (vol + 0.002);
        // Inverse-vol sizing: 0.18% hourly vol earns the full 24% cap,
        // 1% vol earns about 13%, floored at 12%.
        const rawWeight = Math.round((0.0018 / (vol + 0.004)) * 10_000);
        const weightBps = Math.max(MIN_WEIGHT_BPS, Math.min(MAX_WEIGHT_BPS, rawWeight));
        candidates.push({ symbol, score, weightBps });
      }
      candidates.sort((a, b) => b.score - a.score);
      for (const cand of candidates) {
        if (state.positions.size + orders.length >= MAX_POSITIONS) break;
        const order = buyOrder(state, cand.symbol, cand.weightBps);
        if (order) {
          orders.push(order);
          entryBar.set(cand.symbol, seq + 1);
          entryKind.set(cand.symbol, 'breakout');
          buysSent += 1;
        }
      }
      if (orders.length > 0) return orders;
    }

    // 3. Probe fallback for the 8-trade guardrail in a quiet window.
    if (!probed && scoredBar >= PROBE_FROM_BAR && buysSent < PROBE_TARGET_BUYS && state.positions.size === 0) {
      probed = true;
      const ranked: { symbol: string; score: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        const vol = realisedVol(symbol, seq);
        if (vol === null) continue;
        const now = closeAt(symbol, seq);
        const slow = slowEma.get(symbol);
        const trendBonus = now !== null && slow !== undefined && now > slow ? 0.004 : 0;
        ranked.push({ symbol, score: vol - trendBonus });
      }
      ranked.sort((a, b) => a.score - b.score);
      for (const { symbol } of ranked.slice(0, 4)) {
        if (orders.length >= MAX_POSITIONS) break;
        const order = buyOrder(state, symbol, PROBE_WEIGHT_BPS);
        if (order) {
          orders.push(order);
          entryBar.set(symbol, seq + 1);
          entryKind.set(symbol, 'probe');
          buysSent += 1;
        }
      }
    }
    return orders;
  },
});
