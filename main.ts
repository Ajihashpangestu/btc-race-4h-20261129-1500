// BTC scalp race bot (agent-fun/bars-replay/v1, Node 22, erasable TypeScript).
//
// Strategy: a long core position plus a cheap pacer scalp sleeve.
// - Core: two 275-USDC tranches. The first buys early; the second adds only once the
//   20/60 EMA trend confirms, never into a falling price. The core exits on a +0.8%
//   take-profit over its average entry, a 3% trailing stop from its peak close, or a
//   2% disaster stop under its average entry, then may re-enter after a 20-bar
//   cooldown on a confirmed trend. The smaller core and the take-profit cap the loss
//   in flat and falling windows while keeping the rally upside.
// - Scalp sleeve: 110-USDC lots that keep the filled-trade pace at 24 trades per 240
//   bars (the race guardrail is 20), entered on a 3-bar dip of 12 bps or when the pace
//   falls 3 trades behind. Each scalp exits at +6 bps, -25 bps, or after 20 bars.
// - Every order caps slippage at 80 bps from the deciding close. One order per reply.
// All state comes from the bars and fills the harness sends: no clock, no environment,
// no randomness, so two executions produce byte-identical action logs.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL_FALLBACK = 'CBBTC';
const CORE_TRANCHE_USDC = 275;
const CORE_TRANCHES = 2;
const CORE_TP = 0.008;
const CORE_TRAIL = 0.03;
const CORE_DSTOP = 0.02;
const CORE_COOLDOWN = 20;
const SCALP_USDC = 110;
const SCALP_TP = 0.0006;
const SCALP_SL = 0.0025;
const SCALP_MAXHOLD = 20;
const PACE_TRADES = 24;
const PACE_BARS = 240;
const PACE_CAP = 30;
const MAX_SLIPPAGE_BPS = 80;

interface Lot { kind: 'core' | 'scalp'; qty: bigint; px: number; bar: number }

const closes: number[] = [];
const lots: Lot[] = [];
const pendingKind = new Map<string, 'core' | 'scalp'>();
let trades = 0;
let coreTranches = 0;
let coreEver = false;
let coreCool = 0;
let corePeak = 0;
let orderSeq = 0;

function ema(span: number): number | null {
  const n = closes.length;
  if (n < span) return null;
  let v = 0;
  for (let i = 0; i < span; i++) v += closes[i]!;
  v /= span;
  const k = 2 / (span + 1);
  for (let i = span; i < n; i++) v += k * (closes[i]! - v);
  return v;
}

function retBps(back: number): number {
  const n = closes.length;
  if (n <= back) return 0;
  return (closes[n - 1]! / closes[n - 1 - back]! - 1) * 10_000;
}

function coreLots(): Lot[] { return lots.filter((l) => l.kind === 'core'); }
function scalpLots(): Lot[] { return lots.filter((l) => l.kind === 'scalp'); }

function buy(state: BarsState, symbol: string, usdc: number, kind: 'core' | 'scalp'): BuyInput | null {
  const scale = 10n ** BigInt(state.hello.capital.quote_scale);
  let spend = BigInt(usdc) * scale;
  if (spend > state.cash) spend = state.cash;
  if (spend < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  const id = `${kind === 'core' ? 'c' : 's'}${++orderSeq}`;
  pendingKind.set(id, kind);
  return { side: 'buy', client_id: id, symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sell(state: BarsState, symbol: string, qty: bigint, kind: 'core' | 'scalp'): SellInput | null {
  if (qty <= 0n) return null;
  const total = state.positions.get(symbol)?.qty ?? 0n;
  if (qty < total && state.value(symbol, qty) < BigInt(state.hello.fees.min_notional_quote_units)) {
    qty = total; // a partial sell under the minimum notional would be refused; empty instead
  }
  if (qty <= 0n) return null;
  const id = `${kind === 'core' ? 'c' : 's'}${++orderSeq}`;
  pendingKind.set(id, kind);
  return { side: 'sell', client_id: id, symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    const symbol = state.hello.symbols[0]?.symbol ?? SYMBOL_FALLBACK;
    const scale = 10 ** (state.symbols.get(symbol)?.price_scale ?? 5);
    // fold fills into lots
    for (const f of batch.fills) {
      if (f.status !== 'filled') { pendingKind.delete(f.client_id); continue; }
      trades++;
      const kind = pendingKind.get(f.client_id) ?? 'scalp';
      pendingKind.delete(f.client_id);
      const qty = BigInt(f.qty);
      if (f.side === 'buy') {
        lots.push({ kind, qty, px: Number(f.price) / scale, bar: closes.length });
      } else {
        let rem = qty;
        const ordered = [...lots.filter((l) => l.kind === kind), ...lots.filter((l) => l.kind !== kind)];
        for (const l of ordered) {
          if (rem <= 0n) break;
          const take = l.qty < rem ? l.qty : rem;
          l.qty -= take; rem -= take;
        }
        for (let i = lots.length - 1; i >= 0; i--) if (lots[i]!.qty <= 0n) lots.splice(i, 1);
      }
    }
    const bar = batch.bars.find((b) => b.symbol === symbol) ?? batch.bars[0];
    if (bar === undefined) return [];
    const c = Number(bar.c) / scale;
    closes.push(c);
    const i = closes.length - 1;
    if (coreLots().length > 0) corePeak = Math.max(corePeak, c);
    if (state.warmingUp) return [];

    // scalp exit
    const scalp = scalpLots()[0];
    if (scalp !== undefined) {
      const ret = c / scalp.px - 1;
      if (ret >= SCALP_TP || ret <= -SCALP_SL || i - scalp.bar >= SCALP_MAXHOLD) {
        const o = sell(state, symbol, scalp.qty, 'scalp');
        if (o !== null) return [o];
      }
    }
    // core exit
    const core = coreLots();
    if (core.length > 0) {
      let q = 0n; let wsum = 0;
      for (const l of core) { q += l.qty; wsum += l.px * Number(l.qty); }
      const entryPx = q > 0n ? wsum / Number(q) : c;
      if (c >= entryPx * (1 + CORE_TP) || c < corePeak * (1 - CORE_TRAIL) || c < entryPx * (1 - CORE_DSTOP)) {
        const o = sell(state, symbol, q, 'core');
        if (o !== null) { coreTranches = 0; coreCool = CORE_COOLDOWN; corePeak = 0; return [o]; }
      }
    }
    // core entry
    if (coreCool > 0) coreCool--;
    if (coreTranches < CORE_TRANCHES && i >= 5 && coreCool === 0) {
      const e20 = ema(20); const e60 = ema(60);
      const up = e20 !== null && e60 !== null && e20 > e60 && c > e60;
      const notcrash = e60 === null || c > e60 * (1 - 0.004);
      let want = false;
      if (coreTranches === 0 && !coreEver) want = retBps(3) <= -4 || i >= 25;
      else want = up;
      if (want) {
        const o = buy(state, symbol, CORE_TRANCHE_USDC, 'core');
        if (o !== null) { coreTranches++; coreEver = true; return [o]; }
      }
    }
    // pacer scalp entry
    if (scalp === undefined && i >= 8) {
      const target = Math.min(PACE_CAP, ((i + 1) * PACE_TRADES) / PACE_BARS);
      const behind = target - trades;
      if (behind > 0 && (retBps(3) <= -12 || behind >= 3)) {
        const o = buy(state, symbol, SCALP_USDC, 'scalp');
        if (o !== null) return [o];
      }
    }
    return [];
  },
});
