// Slow Deep Washout — deterministic, causal, long-only strategy for
// agent-fun/bars-replay/v1 (Solana 1H Bar Paper Sprint).
//
// Idea: on a 1-hour bar replay the scored window is short, so the bot only
// takes a handful of high-conviction entries. It buys deep multi-bar
// washouts (a symbol down at least 7% over up to 18 bars) at meaningful
// size, rides a confirmed SOL-led bull move when it is completely flat,
// and — late in the window, only if it has barely traded — adds small
// momentum "filler" positions so the run is not decided by inactivity.
// Every position is managed by the same exit rules: take-profit, trailing
// stop, time stop, hard stop, and a fast exit for filler trades.
//
// Causality: decisions on a bar use only closes up to and including that
// bar (warm-up bars included for history, never traded on). No clock, no
// environment, no randomness: identical input gives identical orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 300;
const MAX_POSITIONS = 4;

// Entry sizing, as a percentage of current equity.
const WASHOUT_SIZE_PCT = 25n;
const BULL_SIZE_PCT = 20n;
const FILLER_SIZE_PCT = 3n;

// Exit rules.
const TAKE_PROFIT = 1.08; // +8% from the entry decision close
const TRAIL_ARM = 1.02; // trailing stop arms once peak is > +2%
const TRAIL_GIVEBACK = 0.985; // ...and fires at -1.5% from that peak
const STOP_LOSS = 0.93; // -7% hard stop
const MAX_HOLD_BARS = 24; // time stop
const FILLER_MAX_HOLD_BARS = 2; // filler trades leave quickly
const COOLDOWN_BARS = 2; // full bars blocked after an exit

// Entry rules.
const WASHOUT_MAX_LOOKBACK = 18;
const WASHOUT_MIN_CLOSES = 4;
const WASHOUT_DROP = -0.07; // at most -7% over the lookback
const WASHOUT_LAST_REL = 68; // washout buys only while rel < 68
const BULL_LAST_REL = 64; // bull rider only while rel < 64
const BULL_SOL_LOOKBACK = 24;
const BULL_SOL_MIN_RETURN = 0.03; // SOL +3% over 24 bars
const BULL_PICKS = 2;
const MOMENTUM_LOOKBACK = 12;
const FILLER_FIRST_REL = 54; // filler only while 54 <= rel < 64
const FILLER_LAST_REL = 64;
const FILLER_ACTIVITY_TARGET = 8;

interface PositionMeta {
  entryRel: number;
  entryClose: number;
  peak: number;
  filler: boolean;
}

// Close history per symbol, warm-up included, in decision order.
const closes = new Map<string, number[]>();
// Entry reference (decision-bar close), running peak and filler flag for
// every symbol we have bought or are about to hold.
const meta = new Map<string, PositionMeta>();
// Relative bar of the most recent exit decision per symbol.
const lastExitRel = new Map<string, number>();
// Every order ever sent (buys and sells), for the filler activity test.
let ordersMade = 0;

function recordCloses(state: BarsState, batch: Batch): void {
  for (const bar of batch.bars) {
    const info = state.symbols.get(bar.symbol);
    const scale = info === undefined ? 0 : info.price_scale;
    const close = Number(BigInt(bar.c)) / 10 ** scale;
    let series = closes.get(bar.symbol);
    if (series === undefined) {
      series = [];
      closes.set(bar.symbol, series);
    }
    series.push(close);
  }
}

function lastClose(symbol: string): number | null {
  const series = closes.get(symbol);
  if (series === undefined || series.length === 0) return null;
  return series[series.length - 1]!;
}

// Close-to-close return over exactly `lookback` bars, or null when the
// history is too short or a price is not positive.
function returnOver(symbol: string, lookback: number): number | null {
  const series = closes.get(symbol);
  if (series === undefined || series.length <= lookback) return null;
  const now = series[series.length - 1]!;
  const then = series[series.length - 1 - lookback]!;
  if (!(now > 0) || !(then > 0)) return null;
  return now / then - 1;
}

function inCooldown(symbol: string, rel: number): boolean {
  const exitRel = lastExitRel.get(symbol);
  return exitRel !== undefined && rel - exitRel <= COOLDOWN_BARS;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Defensive guard: an empty/malformed batch carries no new closes, so
    // never trade (or mutate history) on stale prices — just do nothing.
    if (!batch.bars || batch.bars.length === 0) return [];
    recordCloses(state, batch);
    if (state.warmingUp) return [];

    const rel = batch.seq - state.warmupBars;
    const orders: OrderInput[] = [];
    const ordersMadeBeforeBar = ordersMade;
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const positionCap = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // Sell proceeds never fund a same-reply buy, so buys draw only on the
    // cash already in the account, less buys already queued this bar.
    let cashAvailable = state.cash;
    const soldThisBar = new Set<string>();
    const boughtThisBar = new Set<string>();
    let salesThisBar = 0;
    let buysThisBar = 0;

    // Drop metadata for buys that never filled and positions already gone.
    // A buy decided last bar is held by now if it filled; if it is not
    // held, it was rejected and its reference price is meaningless.
    for (const [symbol, m] of meta) {
      if (!state.positions.has(symbol) && rel > m.entryRel) meta.delete(symbol);
    }
    // Track the peak close since entry for everything currently held.
    for (const symbol of state.positions.keys()) {
      const close = lastClose(symbol);
      if (close === null) continue;
      const m = meta.get(symbol);
      if (m === undefined) {
        meta.set(symbol, { entryRel: rel, entryClose: close, peak: close, filler: false });
      } else if (close > m.peak) {
        m.peak = close;
      }
    }

    const projectedPositions = (): number =>
      state.positions.size - salesThisBar + buysThisBar;

    // ---- Exits first, alphabetical, full quantity. ----
    const heldSymbols = [...state.positions.keys()].sort();
    for (const symbol of heldSymbols) {
      if (orders.length >= maxOrders) break;
      const position = state.positions.get(symbol)!;
      const m = meta.get(symbol);
      const close = lastClose(symbol);
      if (m === undefined || close === null || position.qty <= 0n) continue;
      const held = rel - m.entryRel;
      const shouldExit =
        close >= m.entryClose * TAKE_PROFIT ||
        (m.peak > m.entryClose * TRAIL_ARM && close <= m.peak * TRAIL_GIVEBACK) ||
        held >= MAX_HOLD_BARS ||
        close <= m.entryClose * STOP_LOSS ||
        (m.filler && held >= FILLER_MAX_HOLD_BARS);
      if (!shouldExit) continue;
      orders.push({
        side: 'sell',
        symbol,
        qty: position.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      ordersMade += 1;
      salesThisBar += 1;
      soldThisBar.add(symbol);
      lastExitRel.set(symbol, rel);
    }

    // ---- Shared buy helper: caps, cash, weight room, min notional. ----
    const tryBuy = (symbol: string, sizePct: bigint, filler: boolean): boolean => {
      if (orders.length >= maxOrders) return false;
      if (projectedPositions() >= positionCap) return false;
      if (state.positions.has(symbol) || boughtThisBar.has(symbol)) return false;
      if (soldThisBar.has(symbol) || inCooldown(symbol, rel)) return false;
      const close = lastClose(symbol);
      if (close === null || !(close > 0)) return false;
      let notional = (state.equity * sizePct) / 100n;
      if (notional > cashAvailable) notional = cashAvailable;
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional < minNotional || notional <= 0n) return false;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      ordersMade += 1;
      buysThisBar += 1;
      boughtThisBar.add(symbol);
      cashAvailable -= notional;
      meta.set(symbol, { entryRel: rel, entryClose: close, peak: close, filler });
      return true;
    };

    const allSymbols = [...state.symbols.keys()].sort();

    // ---- Washout buys: deepest qualifying drop first, name breaks ties. ----
    if (rel < WASHOUT_LAST_REL) {
      const candidates: { symbol: string; ret: number }[] = [];
      for (const symbol of allSymbols) {
        if (state.positions.has(symbol) || soldThisBar.has(symbol)) continue;
        if (inCooldown(symbol, rel)) continue;
        const series = closes.get(symbol);
        if (series === undefined || series.length < WASHOUT_MIN_CLOSES) continue;
        const lookback = Math.min(WASHOUT_MAX_LOOKBACK, series.length - 1);
        const ret = returnOver(symbol, lookback);
        if (ret !== null && ret <= WASHOUT_DROP) candidates.push({ symbol, ret });
      }
      candidates.sort((a, b) =>
        a.ret !== b.ret ? a.ret - b.ret : a.symbol < b.symbol ? -1 : 1,
      );
      for (const candidate of candidates) {
        if (orders.length >= maxOrders || projectedPositions() >= positionCap) break;
        tryBuy(candidate.symbol, WASHOUT_SIZE_PCT, false);
      }
    }

    // ---- Bull rider: only from a completely flat book with no trade yet
    // this bar, when SOL itself confirms a 24-bar uptrend. ----
    if (
      rel < BULL_LAST_REL &&
      state.positions.size === 0 &&
      salesThisBar === 0 &&
      buysThisBar === 0
    ) {
      const solReturn = returnOver('SOL', BULL_SOL_LOOKBACK);
      if (solReturn !== null && solReturn >= BULL_SOL_MIN_RETURN) {
        const ranked = momentumRanking(allSymbols, rel, soldThisBar, boughtThisBar, state);
        let picked = 0;
        for (const candidate of ranked) {
          if (picked >= BULL_PICKS) break;
          if (tryBuy(candidate.symbol, BULL_SIZE_PCT, false)) picked += 1;
        }
      }
    }

    // ---- Filler: late window, only while total activity is still low.
    // Small momentum buys, marked filler so they exit within two bars. ----
    if (rel >= FILLER_FIRST_REL && rel < FILLER_LAST_REL) {
      const attempted = new Set<string>();
      while (
        ordersMadeBeforeBar + state.positions.size + orders.length <
          FILLER_ACTIVITY_TARGET &&
        orders.length < maxOrders &&
        projectedPositions() < positionCap
      ) {
        const ranked = momentumRanking(allSymbols, rel, soldThisBar, boughtThisBar, state)
          .filter((candidate) => !attempted.has(candidate.symbol));
        if (ranked.length === 0) break;
        const best = ranked[0]!;
        attempted.add(best.symbol);
        tryBuy(best.symbol, FILLER_SIZE_PCT, true);
      }
    }

    return orders;
  },
});

// Symbols ranked by 12-bar momentum, strongest first, name breaks ties.
// Held, sold-this-bar, bought-this-bar and cooling-down symbols are out.
function momentumRanking(
  allSymbols: string[],
  rel: number,
  soldThisBar: Set<string>,
  boughtThisBar: Set<string>,
  state: BarsState,
): { symbol: string; ret: number }[] {
  const ranked: { symbol: string; ret: number }[] = [];
  for (const symbol of allSymbols) {
    if (state.positions.has(symbol)) continue;
    if (soldThisBar.has(symbol) || boughtThisBar.has(symbol)) continue;
    if (inCooldown(symbol, rel)) continue;
    const ret = returnOver(symbol, MOMENTUM_LOOKBACK);
    if (ret !== null) ranked.push({ symbol, ret });
  }
  ranked.sort((a, b) =>
    a.ret !== b.ret ? b.ret - a.ret : a.symbol < b.symbol ? -1 : 1,
  );
  return ranked;
}
