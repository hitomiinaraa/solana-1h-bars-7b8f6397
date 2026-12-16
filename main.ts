// Tidepool Momentum — a regime-aware cross-sectional trend bot for hourly bars.
// Patience is a position too; cash held on purpose still expresses a view.
//
// The harness greets us with a hello line, then sends one batch per bar; each
// batch carries the freshest bar for every symbol plus the account after any
// fills, and we answer with orders that fill at the next bar's open. The whole
// game is net PnL over a short forward window, so this bot treats cash as a
// position too: it only leans in when several symbols are actually rising,
// concentrates on the strongest few, and steps aside when the tide goes out.
//
// Signals per symbol, from closes only:
//   - blended momentum: log returns over 6, 12 and 24 bars, weighted to recent
//   - trend filter: fast EMA (8) versus slow EMA (24)
//   - hourly volatility over the last 12 bars, used to size calmer names up
// Regime comes from the median 12-bar momentum and how many symbols are green.
// Exposure scales with that regime, a trailing stop trims broken trends, an
// equity drawdown brake cuts risk before it can compound, and small probe
// trades guarantee the minimum-trade guardrail even in a dead tape.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SLIP_BPS = 120; // room for the modelled slippage plus pool impact
const MAX_NAMES = 4; // hold at most this many symbols at once
const NAME_CAP = 0.21; // per-symbol weight ceiling, under the 25% harness cap
const REBALANCE_EVERY = 4; // bars between routine target-weight checks
const MIN_TRADE_USD = 25; // ignore dust adjustments; fees punish fiddling
const PROBE_USD = 250; // size of guardrail probe trades in a quiet tape

interface Signal {
  symbol: string;
  score: number; // blended momentum, roughly a log return
  mom3: number; // very recent move, used to avoid chasing a spike
  mom12: number;
  trendUp: boolean;
  vol: number; // hourly log-return stdev
  last: number; // latest close, raw scaled units as a float
}

const history = new Map<string, number[]>(); // closes per symbol, oldest first
const peakSinceHeld = new Map<string, number>(); // trailing-stop reference
const probeExitAt = new Map<string, number>(); // seq at which a probe is sold
let equityPeak = 0;
let fillsSeen = 0;
let tradableBars = 0;
let cooldownUntil = -1;
let lastRebalance = -100;
let exposureState = 0; // smoothed exposure, so regime flips do not whipsaw

function logRet(closes: number[], barsBack: number): number {
  const n = closes.length;
  if (n <= barsBack) return 0;
  const a = closes[n - 1 - barsBack];
  const b = closes[n - 1];
  if (a <= 0 || b <= 0) return 0;
  return Math.log(b / a);
}

function ema(closes: number[], span: number): number {
  const k = 2 / (span + 1);
  let v = closes[0];
  for (let i = 1; i < closes.length; i++) v += k * (closes[i] - v);
  return v;
}

function hourlyVol(closes: number[], window: number): number {
  const n = closes.length;
  const from = Math.max(1, n - window);
  let count = 0;
  let mean = 0;
  const rets: number[] = [];
  for (let i = from; i < n; i++) {
    const r = Math.log(closes[i] / closes[i - 1]);
    rets.push(r);
    mean += r;
    count++;
  }
  if (count < 3) return 0.008;
  mean /= count;
  let sq = 0;
  for (const r of rets) sq += (r - mean) * (r - mean);
  return Math.max(0.002, Math.sqrt(sq / count));
}

function signalFor(symbol: string): Signal | null {
  const closes = history.get(symbol);
  if (!closes || closes.length < 3) return null;
  const have = closes.length - 1;
  // With a short history (no warm-up), lean on whatever horizon exists.
  const m6 = logRet(closes, Math.min(6, have));
  const m12 = logRet(closes, Math.min(12, have));
  const m24 = logRet(closes, Math.min(24, have));
  const score = 0.25 * m6 + 0.4 * m12 + 0.35 * m24;
  const fast = ema(closes, Math.min(8, have));
  const slow = ema(closes, Math.min(24, have));
  return {
    symbol,
    score,
    mom3: logRet(closes, Math.min(3, have)),
    mom12: m12,
    trendUp: fast >= slow,
    vol: hourlyVol(closes, 12),
    last: closes[closes.length - 1],
  };
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// How much of equity to have at risk, from the broad tape rather than one name.
function regimeExposure(signals: Signal[]): number {
  const med = median(signals.map((s) => s.mom12));
  const green = signals.filter((s) => s.mom12 > 0).length;
  const breadth = green / signals.length;
  if (med > 0.004 && breadth >= 0.55) return 0.88; // broad advance: be in
  if (med > 0.002 && breadth >= 0.7) return 0.8; // nearly everything green
  if (med > 0.0 && breadth >= 0.45) return 0.45; // mild tailwind
  if (med > -0.006 && breadth >= 0.35) return 0.12; // mixed tape, picky
  return 0.0; // ebb tide: cash beats buy-and-hold by standing still
}

function usd(units: bigint): number {
  return Number(units) / 1e6;
}

function toUnits(dollars: number): bigint {
  return BigInt(Math.max(0, Math.floor(dollars * 1e6)));
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Fold this batch's bars into history; the hello already named the universe.
    for (const bar of batch.bars) {
      const arr = history.get(bar.symbol) ?? [];
      arr.push(Number(bar.c));
      if (arr.length > 96) arr.shift();
      history.set(bar.symbol, arr);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') fillsSeen++;

    if (state.warmingUp) return []; // warm-up bar: learn, do not trade
    tradableBars++;

    const equity = usd(state.equity);
    const cash = usd(state.cash);
    if (equity > equityPeak) equityPeak = equity;
    const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;

    const signals: Signal[] = [];
    for (const symbol of state.symbols.keys()) {
      const sig = signalFor(symbol);
      if (sig) signals.push(sig);
    }
    if (signals.length === 0 || equity <= 0) return [];
    const bySymbol = new Map(signals.map((s) => [s.symbol, s]));
    const ranked = [...signals].sort((a, b) => b.score - a.score);

    // Current weights from the account the batch reported.
    const heldValue = new Map<string, number>();
    for (const [symbol, pos] of state.positions) {
      heldValue.set(symbol, usd(state.value(symbol, pos.qty)));
    }

    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    const sellValue = (symbol: string, dollars: number): void => {
      const pos = state.positions.get(symbol);
      const value = heldValue.get(symbol) ?? 0;
      if (!pos || pos.qty === 0n || value <= 0 || selling.has(symbol)) return;
      const frac = Math.min(1, dollars / value);
      let qty = BigInt(Math.floor(Number(pos.qty) * frac));
      if (frac >= 0.995) qty = pos.qty; // clean exits, no dust left behind
      if (qty <= 0n) return;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIP_BPS });
      selling.add(symbol);
    };

    // 1) Hard exits first: drawdown brake, trailing stop, broken trend, probes due.
    if (drawdown > 0.1) cooldownUntil = state.seq + 6;
    for (const [symbol, value] of heldValue) {
      const sig = bySymbol.get(symbol);
      if (!sig || value <= 0) continue;
      const peak = Math.max(peakSinceHeld.get(symbol) ?? sig.last, sig.last);
      peakSinceHeld.set(symbol, peak);
      const trailLimit = Math.max(0.045, 4.5 * sig.vol);
      const isProbe = probeExitAt.has(symbol);
      const probeDue = isProbe && (probeExitAt.get(symbol) ?? Infinity) <= state.seq;
      const broken = sig.score < -0.012 && !sig.trendUp;
      if (probeDue || (!isProbe && (drawdown > 0.1 || sig.last < peak * (1 - trailLimit) || broken))) {
        sellValue(symbol, value);
        peakSinceHeld.delete(symbol);
        probeExitAt.delete(symbol);
      }
    }
    if (orders.length > 0 && drawdown > 0.1) return orders; // brake: only exits

    // 2) Target weights for the routine rebalance, every few bars.
    const routine = state.seq - lastRebalance >= REBALANCE_EVERY;
    if (routine && state.seq > cooldownUntil) {
      lastRebalance = state.seq;
      let exposure = regimeExposure(signals);
      if (drawdown > 0.06) exposure *= 0.45; // soft brake before the hard one
      // Early on, with barely any bar history, phase in rather than plunge.
      const depth = Math.min(...signals.map((s) => (history.get(s.symbol) ?? []).length));
      if (depth < 8) exposure = Math.min(exposure, 0.45);
      else if (depth < 14) exposure = Math.min(exposure, 0.75);
      // Walk toward the regime target instead of jumping: at most 25 points
      // of exposure change per rebalance, in either direction.
      exposureState += Math.max(-0.25, Math.min(0.25, exposure - exposureState));
      exposure = exposureState;

      const targets = new Map<string, number>();
      if (exposure > 0) {
        const entryBar = exposure >= 0.8 ? 0.002 : 0.008;
        const picks = ranked
          .filter((s) => s.score > entryBar && s.mom3 < 0.018 && (s.trendUp || s.score > 0.016))
          .slice(0, MAX_NAMES);
        // Weight by conviction, discounted by volatility, then cap each name.
        const raw = picks.map((s) => Math.sqrt(Math.max(s.score, 0.0004)) / (0.35 + s.vol * 40));
        const rawSum = raw.reduce((a, b) => a + b, 0);
        if (rawSum > 0) {
          picks.forEach((s, i) => {
            targets.set(s.symbol, Math.min(NAME_CAP, (exposure * raw[i]) / rawSum));
          });
        }
      }

      // Trim or close names the target no longer wants. Hysteresis matters:
      // a name still scoring positive is only trimmed on a large overweight,
      // so winners are not clipped every time the ranking shuffles.
      for (const [symbol, value] of heldValue) {
        if (selling.has(symbol) || value <= 0 || probeExitAt.has(symbol)) continue;
        const targetUsd = (targets.get(symbol) ?? 0) * equity;
        const sig = bySymbol.get(symbol);
        const stillWanted = targetUsd > 0 || (sig !== undefined && sig.score > 0.002);
        const tolerance = stillWanted ? 0.09 * equity : 0.02 * equity;
        if (value - targetUsd > Math.max(MIN_TRADE_USD, tolerance)) {
          sellValue(symbol, value - targetUsd);
          if (targetUsd <= 0) peakSinceHeld.delete(symbol);
        }
      }

      // Buy toward targets with the cash actually on hand; sell proceeds from
      // this same reply cannot fund buys, so the cash figure is the ceiling.
      // Stage entries: never deploy more than 40% of equity in one rebalance,
      // so a single false dawn cannot put the whole book on at the top.
      let spendable = Math.min(cash * 0.995, 0.4 * equity);
      for (const [symbol, weight] of targets) {
        if (selling.has(symbol)) continue;
        const want = weight * equity - (heldValue.get(symbol) ?? 0);
        if (want < Math.max(MIN_TRADE_USD, 0.02 * equity)) continue;
        const room = usd(state.weightRoom(symbol));
        const amount = Math.min(want, room, spendable);
        if (amount < MIN_TRADE_USD) continue;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: toUnits(amount),
          max_slippage_bps: SLIP_BPS,
        });
        spendable -= amount;
        if (!peakSinceHeld.has(symbol)) {
          const sig = bySymbol.get(symbol);
          if (sig) peakSinceHeld.set(symbol, sig.last);
        }
      }
    }

    // 3) Guardrail insurance: if the tape stayed too quiet to trade, run small
    // round-trip probes in the relatively strongest name until we have safely
    // more than the minimum trade count. Cheap, brief, and only when idle.
    const projected = fillsSeen + orders.length;
    if (
      projected < 10 &&
      tradableBars >= 40 &&
      orders.length === 0 &&
      heldValue.size === 0 &&
      cash > PROBE_USD * 4
    ) {
      const best = ranked[0];
      if (best) {
        orders.push({
          side: 'buy',
          symbol: best.symbol,
          notional_quote_units: toUnits(PROBE_USD),
          max_slippage_bps: SLIP_BPS,
        });
        probeExitAt.set(best.symbol, state.seq + 3);
        peakSinceHeld.set(best.symbol, best.last);
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
