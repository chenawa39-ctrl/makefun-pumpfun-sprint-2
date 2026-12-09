// pumpfun-sprint-2: multi-coin momentum bot for the pump.fun 6h paper sprint
// (agent-fun/replay/v2). Own design, written from the kit RULES and SDK only.
//
// Idea: only buy a curve after its recent tape confirms real buying pressure —
// net SOL flowing in, several distinct buyers, price up a little but not already
// vertical — then hold a fixed 0.05 SOL ticket with hard exits. One buy per coin,
// no pyramid, no short, no leverage.
//
// Exits (all whole-position sells): +10% take profit, −5% stop loss, a 4%
// trailing stop from the position's peak (armed once up 3%), or a 450-slot hold
// timeout unless the position is up at least 10%. (Tuned once after the first
// grade-local run: the looser first cut, +14% / −8% / 6% trail / 900 slots,
// lost money at a ~30% win rate, so entry was tightened and exits quickened.)
// same coin down for 300 slots. Three losing round trips in a row pause all new
// entries for 600 slots.
//
// Guardrail pacer: the competition needs at least 20 coins each with a round trip
// of >= 0.01 SOL. If round-tripped coins lag the pace (one per ~2700 slots of the
// run), the bot opens small 0.02 SOL probe round trips on the most liquid rising
// curves it has not traded, and sells each probe on +2%, -4% or after 120 slots.
// Probes are capped so they can never crowd out momentum positions.
//
// Deterministic: no clock, no randomness, no environment reads. Iteration is over
// insertion-ordered maps fed by the batch stream only.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const STAKE = SOL / 20n; // 0.05 SOL per momentum ticket
const PROBE = SOL / 50n; // 0.02 SOL per guardrail probe
const MIN_BUY = SOL / 100n; // 0.01 SOL: smallest buy worth sending
const BUY_SLIP_BPS = 500;
const SELL_SLIP_BPS = 10_000;

// Entry tape (count-based rolling window over the mint's own trades).
const TAPE_LEN = 20;
const MIN_NET_SOL = 2.0; // net buy SOL over the tape (v2: stricter, was 0.5)
const MIN_BUYS = 10; // buy trades in the tape (was 8)
const MIN_BUYERS = 8; // distinct buying wallets in the tape (was 5)
const MIN_PRICE_UP = 0.05; // price now vs tape start (was 0.03)
const MAX_PRICE_UP = 0.3; // skip curves that already ran far in one tape (was 0.8)
const MIN_BUY_SHARE = 0.6; // buy SOL share of tape SOL volume
const MIN_AGE_SLOTS = 10; // ignore the first slots after CreateEvent
const MIN_RQ_SOL = 2; // real SOL reserve at entry, lower bound (was 0.5)
const MAX_RQ_SOL = 60; // real SOL reserve at entry, upper bound

// Exits.
const TAKE_PROFIT = 0.1; // was 0.14
const STOP_LOSS = -0.05; // was -0.08
const TRAIL = 0.04; // trailing stop from peak mark value (was 0.06)
const TRAIL_ARM = 0.03; // arms once the position is up 3% (was 0.05)
const MAX_HOLD_SLOTS = 450; // hold timeout (was 900)
const HOLD_IF_UP = 0.1; // timeout does not apply while up >= 10%
const COOLDOWN_SLOTS = 300; // after a stop-loss exit, same coin rests
const MAX_ENTRIES_PER_COIN = 1; // at most one momentum entry per coin (was 2)

// Global pause after consecutive losses.
const MAX_CONSEC_LOSSES = 3;
const PAUSE_SLOTS = 600;

// Guardrail pacer.
const TARGET_COINS = 20;
const PACE_SLOTS_PER_COIN = 2700; // one round-tripped coin per this many slots
const PROBE_TP = 0.02;
const PROBE_SL = -0.04;
const PROBE_MAX_HOLD = 120;
const MAX_PROBES = 25;
const MAX_MAIN_POSITIONS = 4; // one of the 5 slots is kept free for probes

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number; // SOL
  user: string;
  price: number; // SOL per token (virtual reserves ratio)
}

interface PosInfo {
  entrySlot: number;
  costLamports: bigint;
  peakValueLamports: bigint;
  isProbe: boolean;
  entries: number;
}

const tapes = new Map<string, TapeTrade[]>();
const createdSlot = new Map<string, number>();
const posInfo = new Map<string, PosInfo>();
const cooldownUntil = new Map<string, number>();
const entriesPerCoin = new Map<string, number>();
const roundTripped = new Set<string>(); // coins with a >= 0.01 SOL round trip done
const probeBuys = new Set<string>(); // coins a probe buy is pending/in flight for

let startSlot = -1;
let consecLosses = 0;
let pauseUntil = -1;
let probesDone = 0;

function priceOf(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number {
  const q = Number(curve.virtual_quote_reserves);
  const t = Number(curve.virtual_token_reserves);
  if (t <= 0) return 0;
  return q / t;
}

/** Mark value of a holding in lamports, from current virtual reserves. */
function markValue(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (!curve) return 0n;
  const q = curve.virtual_quote_reserves;
  const t = curve.virtual_token_reserves;
  if (t === 0n) return 0n;
  return (tokens * q) / t;
}

function tapeStats(tape: TapeTrade[]): {
  netSol: number;
  buys: number;
  buyers: number;
  buySol: number;
  totalSol: number;
  priceUp: number;
} | null {
  if (tape.length < TAPE_LEN) return null;
  let netSol = 0;
  let buys = 0;
  let buySol = 0;
  let totalSol = 0;
  const buyers = new Set<string>();
  for (const tr of tape) {
    totalSol += tr.sol;
    if (tr.isBuy) {
      buys += 1;
      buySol += tr.sol;
      netSol += tr.sol;
      buyers.add(tr.user);
    } else {
      netSol -= tr.sol;
    }
  }
  const first = tape[0].price;
  const last = tape[tape.length - 1].price;
  if (first <= 0 || last <= 0) return null;
  return { netSol, buys, buyers: buyers.size, buySol, totalSol, priceUp: last / first - 1 };
}

function entrySignal(state: BotState, mint: string): boolean {
  const tape = tapes.get(mint);
  if (!tape) return false;
  const stats = tapeStats(tape);
  if (!stats) return false;
  if (stats.netSol < MIN_NET_SOL) return false;
  if (stats.buys < MIN_BUYS) return false;
  if (stats.buyers < MIN_BUYERS) return false;
  if (stats.priceUp < MIN_PRICE_UP || stats.priceUp > MAX_PRICE_UP) return false;
  if (stats.totalSol <= 0 || stats.buySol / stats.totalSol < MIN_BUY_SHARE) return false;
  const curve = state.curves.get(mint);
  if (!curve || curve.complete) return false;
  const rqSol = Number(curve.real_quote_reserves) / 1e9;
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return false;
  const born = createdSlot.get(mint);
  if (born !== undefined && state.slot - born < MIN_AGE_SLOTS) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (startSlot < 0) startSlot = batch.slot;
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();

    // --- fold this batch's trades into the per-mint tapes -------------------
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        createdSlot.set(e.mint, e.slot);
        if (!tapes.has(e.mint)) tapes.set(e.mint, []);
      } else if (e.event === 'TradeEvent') {
        const tape = tapes.get(e.mint) ?? [];
        tape.push({
          slot: e.slot,
          isBuy: e.is_buy,
          sol: Number(BigInt(e.sol_amount)) / 1e9,
          user: e.user,
          price: priceOf({
            virtual_quote_reserves: BigInt(e.virtual_quote_reserves),
            virtual_token_reserves: BigInt(e.virtual_token_reserves),
          }),
        });
        if (tape.length > TAPE_LEN) tape.splice(0, tape.length - TAPE_LEN);
        tapes.set(e.mint, tape);
      }
    }

    // --- fold fills: track entries, exits, losses, round trips -------------
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'buy') probeBuys.delete(f.mint);
        continue;
      }
      if (f.side === 'buy') {
        const info = posInfo.get(f.mint);
        if (info) {
          // An add-on buy (probes never add); refresh cost only.
          info.costLamports += BigInt(f.quote_lamports);
        } else {
          const isProbe = probeBuys.has(f.mint);
          probeBuys.delete(f.mint);
          posInfo.set(f.mint, {
            entrySlot: f.slot,
            costLamports: BigInt(f.quote_lamports),
            peakValueLamports: BigInt(f.quote_lamports),
            isProbe,
            entries: entriesPerCoin.get(f.mint) ?? 0,
          });
          if (isProbe) probesDone += 1;
        }
      } else {
        // Sell fill: close the position record, score the round trip.
        const info = posInfo.get(f.mint);
        posInfo.delete(f.mint);
        if (info && BigInt(f.quote_lamports) >= MIN_BUY) roundTripped.add(f.mint);
        if (info && !info.isProbe) {
          if (BigInt(f.quote_lamports) < info.costLamports) {
            consecLosses += 1;
            if (consecLosses >= MAX_CONSEC_LOSSES) pauseUntil = state.slot + PAUSE_SLOTS;
          } else {
            consecLosses = 0;
          }
        }
      }
    }

    // --- exits for every held position --------------------------------------
    const held = new Set<string>(state.positions.keys());
    // Drop records for positions the harness closed (complete/flatten/writeoff).
    for (const mint of [...posInfo.keys()]) {
      if (!held.has(mint)) posInfo.delete(mint);
    }
    let free = state.freeCashLamports();
    for (const [mint, holding] of state.positions) {
      const info = posInfo.get(mint);
      if (!info) continue; // position we did not open (should not happen); leave it
      const value = markValue(state, mint, holding.token_amount);
      if (value <= 0n) continue;
      if (value > info.peakValueLamports) info.peakValueLamports = value;
      const cost = Number(info.costLamports);
      const ret = Number(value) / cost - 1;
      const peakRet = Number(info.peakValueLamports) / cost - 1;
      let sell = false;
      let why = '';
      if (info.isProbe) {
        if (ret >= PROBE_TP || ret <= PROBE_SL || state.slot - info.entrySlot >= PROBE_MAX_HOLD) {
          sell = true;
          why = 'probe-exit';
        }
      } else {
        if (ret >= TAKE_PROFIT) {
          sell = true;
          why = 'take-profit';
        } else if (ret <= STOP_LOSS) {
          sell = true;
          why = 'stop-loss';
        } else if (peakRet >= TRAIL_ARM && ret <= peakRet - TRAIL) {
          sell = true;
          why = 'trailing-stop';
        } else if (state.slot - info.entrySlot >= MAX_HOLD_SLOTS && ret < HOLD_IF_UP) {
          sell = true;
          why = 'hold-timeout';
        }
      }
      if (sell) {
        if (why === 'stop-loss') cooldownUntil.set(mint, state.slot + COOLDOWN_SLOTS);
        if (orders.length < caps.max_orders_per_batch) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIP_BPS });
        }
      }
    }

    // --- new entries ----------------------------------------------------------
    const paused = state.slot < pauseUntil;
    const momentumHeld = [...state.positions.keys()].filter((m) => !(posInfo.get(m)?.isProbe)).length;
    const pendingBuys = new Set<string>();
    for (const p of state.pending.values()) if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
    const committed = state.committedPositionCount();
    const selling = new Set(orders.filter((o) => o.side === 'sell').map((o) => o.mint));

    if (!paused) {
      // Momentum entries, in batch event order (freshest signals first is not
      // possible deterministically, so event order it is).
      const seen = new Set<string>();
      for (const e of batch.events) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
        const mint = e.mint;
        if (seen.has(mint)) continue;
        seen.add(mint);
        if (state.positions.has(mint) || pendingBuys.has(mint) || selling.has(mint)) continue;
        if (momentumHeld + orders.filter((o) => o.side === 'buy').length >= MAX_MAIN_POSITIONS) break;
        if (committed + orders.filter((o) => o.side === 'buy').length >= caps.max_open_positions) break;
        if ((entriesPerCoin.get(mint) ?? 0) >= MAX_ENTRIES_PER_COIN) continue;
        const cool = cooldownUntil.get(mint);
        if (cool !== undefined && state.slot < cool) continue;
        if (!entrySignal(state, mint)) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < MIN_BUY) continue;
        const amount = cap < STAKE ? cap : STAKE;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
        entriesPerCoin.set(mint, (entriesPerCoin.get(mint) ?? 0) + 1);
        free -= amount + tx;
      }
    }

    // --- guardrail pacer: probe round trips when the coin pace lags ---------
    const elapsed = Math.max(1, state.slot - startSlot);
    const paceTarget = Math.min(TARGET_COINS, Math.floor(elapsed / PACE_SLOTS_PER_COIN));
    const probeOpen = [...state.positions.keys()].filter((m) => posInfo.get(m)?.isProbe).length;
    if (
      roundTripped.size < TARGET_COINS &&
      roundTripped.size + probeOpen + probeBuys.size < paceTarget &&
      probesDone + probeBuys.size < MAX_PROBES &&
      committed + orders.filter((o) => o.side === 'buy').length < caps.max_open_positions &&
      orders.length < caps.max_orders_per_batch
    ) {
      // Pick the most liquid rising curve seen in this batch that we have not
      // traded and hold no position in. Deterministic: batch event order.
      const seen = new Set<string>();
      for (const e of batch.events) {
        if (orders.length >= caps.max_orders_per_batch) break;
        const mint = e.mint;
        if (seen.has(mint)) continue;
        seen.add(mint);
        if (state.positions.has(mint) || pendingBuys.has(mint) || selling.has(mint)) continue;
        if (roundTripped.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const rqSol = Number(curve.real_quote_reserves) / 1e9;
        if (rqSol < 2 || rqSol > 60) continue;
        const stats = tapeStats(tapes.get(mint) ?? []);
        if (!stats || stats.priceUp < 0 || stats.netSol < 0) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < PROBE) continue;
        if (free < PROBE + tx) break;
        orders.push({ side: 'buy', mint, quote_lamports: PROBE, max_slippage_bps: BUY_SLIP_BPS });
        probeBuys.add(mint);
        free -= PROBE + tx;
        break; // one probe per batch at most
      }
    }

    return orders;
  },
});
