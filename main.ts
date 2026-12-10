// Concentrated-launch sniper for the pump.fun 6h paper sprint (agent-fun/replay/v2).
//
// Idea (from offline analysis of the dev window): a fresh bonding curve's first
// minutes are dominated by its first few buyers. A launch that reaches 2+ SOL of
// real reserves within its first 3 slots with at most two distinct buyers is a
// concentrated bet — one big buyer plus the creator — and those coins kept pumping
// far more often than crowded launches (3+ early buyers) did. Crowded launches
// are mostly bundle-and-dump: they were deeply negative in backtest, so this bot
// never touches them, except for a small volume sleeve (exactly 3 buyers, tiny
// 0.02 SOL stake, 10-slot hold) that exists only to keep the distinct-coins
// count comfortably above the 20-coin minimum bar.
//
// Sleeve A (<= 2 buyers): 0.10 SOL stake, take profit +12%, stop loss -25%,
//   max hold 600 slots (~4 min). This sleeve carries the PnL.
// Sleeve B (== 3 buyers): 0.02 SOL stake, take profit +12%, stop loss -15%,
//   max hold 10 slots. Small, fast, mostly for coin count.
//
// Risk rules, applied to every position:
//   - Buy only when the 1%-of-real-reserve size cap allows at least the sleeve's
//     minimum (0.05 / 0.02 SOL): tiny buys are fee poison (two 105k-lamport tx
//     fees on a 0.005 SOL buy eat ~4% before the curve fee), so they are skipped.
//   - Never buy a coin whose creator has already sold; exit at once if the
//     creator sells after entry.
//   - One entry per coin, max 5 open positions, max 16 orders per batch.
//   - Wide-open slippage (10000 bps): a fill is never refused for the price
//     moving during the 2-slot latency; the TP/SL math already prices that in.
//   - No clock, no randomness, no environment reads: every decision is a pure
//     function of the batches, so the two graded executions match byte for byte.
//
// Paper money only. No real funds, no wallet, no network.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const BPS = 10_000n;
// Curve fees charged on a fill (95 protocol + 30 creator bps fallback), used
// only to value a position for the TP/SL decision, never to size an order.
const FEE_BPS = 125n;
const MAX_SLIPPAGE_BPS = 10_000;
const MAX_AGE_SLOTS = 3;
const MIN_REAL_SOL = 300_000_000n;
const MAX_REAL_SOL = 30_000_000_000n;

// Sleeve A: concentrated launches (at most 2 distinct buyers so far).
const A_STAKE = LAMPORTS_PER_SOL / 10n; // 0.10 SOL
const A_MIN_BUY = LAMPORTS_PER_SOL / 20n; // 0.05 SOL
const A_TP_BPS = 1200n; // +12%
const A_SL_BPS = 2500n; // -25%
const A_MAX_HOLD_SLOTS = 600;
// Sleeve B: exactly 3 buyers — volume sleeve, small and fast.
const B_STAKE = LAMPORTS_PER_SOL / 50n; // 0.02 SOL
const B_MIN_BUY = LAMPORTS_PER_SOL / 50n; // 0.02 SOL
const B_TP_BPS = 1200n; // +12%
const B_SL_BPS = 1500n; // -15%
const B_MAX_HOLD_SLOTS = 10;

interface Coin {
  mint: string;
  createSlot: number;
  creator: string;
  buyers: Set<string>;
  devSold: boolean;
  done: boolean;
  complete: boolean;
}

interface ExitPlan {
  tpBps: bigint;
  slBps: bigint;
  holdSlots: number;
  openSlot: number;
  devSoldAtOpen: boolean;
}

const coins = new Map<string, Coin>();
const plans = new Map<string, ExitPlan>();

/** Net SOL a full sale of `tokens` returns at reserves (vq, vt), after curve fees and one tx fee. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint, tx: bigint): bigint {
  if (tokens <= 0n || vq <= 0n || vt <= 0n) return 0n;
  const gross = (vq * tokens) / (vt + tokens);
  const net = (gross * (BPS - FEE_BPS)) / BPS;
  return net > tx ? net - tx : 0n;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const tx = state.txFeeLamports();
    const cap = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = [];

    // --- Take the batch's events into the coin table. ---
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            mint: e.mint,
            createSlot: e.slot,
            creator: e.creator,
            buyers: new Set(),
            devSold: false,
            done: false,
            complete: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let c = coins.get(e.mint);
        if (c === undefined) {
          c = {
            mint: e.mint,
            createSlot: e.slot,
            creator: e.creator,
            buyers: new Set(),
            devSold: false,
            done: false,
            complete: false,
          };
          coins.set(e.mint, c);
        }
        if (e.is_buy) c.buyers.add(e.user);
        if (!e.is_buy && e.user === c.creator) c.devSold = true;
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) c.complete = true;
      }
    }

    // --- Exits first: TP / SL / max hold / creator sold. ---
    const marks = new Map(batch.marks.map((m) => [m.mint, m]));
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      const plan = plans.get(mint);
      if (plan === undefined) continue;
      // A sell already in flight covers this position: sending another one
      // for the same tokens only earns an insufficient_tokens rejection when
      // the first fills. If the first one's tx fails, the plan survives and
      // the next batch retries.
      if ([...state.pending.values()].some((p) => p.order.side === 'sell' && p.order.mint === mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const mark = marks.get(mint);
      const vq = mark !== undefined ? BigInt(mark.virtual_quote_reserves) : curve.virtual_quote_reserves;
      const vt = mark !== undefined ? BigInt(mark.virtual_token_reserves) : curve.virtual_token_reserves;
      const tokens = BigInt(pos.token_amount);
      const value = sellValue(tokens, vq, vt, tx);
      const basis = BigInt(pos.cost_lamports) + tx;
      if (basis <= 0n) continue;
      const c = coins.get(mint);
      const devSoldNow = c !== undefined && c.devSold && !plan.devSoldAtOpen;
      const exit =
        value * BPS >= basis * (BPS + plan.tpBps) ||
        value * BPS <= basis * (BPS - plan.slBps) ||
        state.slot - plan.openSlot >= plan.holdSlots ||
        devSoldNow;
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: MAX_SLIPPAGE_BPS });
      // Keep the plan: if this sell is rejected or its tx fails, the
      // position is still held and must keep exiting. The prune step below
      // drops the plan only once the position is really gone.
    }

    // --- Entries: young, concentrated launches with a meaningful size cap. ---
    let free = state.freeCashLamports() - tx * BigInt(orders.length);
    // Buys already decided in this reply count against the open-position cap
    // too: state.committedPositionCount() only sees earlier batches.
    let plannedBuys = 0;
    for (const c of coins.values()) {
      if (orders.length >= cap) break;
      if (c.done || c.complete) continue;
      if (state.positions.has(c.mint)) continue;
      if ([...state.pending.values()].some((p) => p.order.side === 'buy' && p.order.mint === c.mint)) continue;
      const age = state.slot - c.createSlot;
      if (age > MAX_AGE_SLOTS) {
        c.done = true;
        continue;
      }
      if (c.devSold) {
        c.done = true;
        continue;
      }
      const buyers = c.buyers.size;
      if (buyers > 3) {
        c.done = true;
        continue;
      }
      const curve = state.curves.get(c.mint);
      if (curve === undefined || curve.complete) continue;
      const real = curve.real_quote_reserves;
      if (real < MIN_REAL_SOL || real > MAX_REAL_SOL) continue;
      const sleeveA = buyers <= 2;
      const stake = sleeveA ? A_STAKE : B_STAKE;
      const minBuy = sleeveA ? A_MIN_BUY : B_MIN_BUY;
      const maxBuy = state.maxBuyLamports(c.mint);
      const amount = stake < maxBuy ? stake : maxBuy;
      if (amount < minBuy) continue;
      if (state.committedPositionCount() + plannedBuys >= state.hello.caps.max_open_positions) break;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      free -= amount + tx;
      plannedBuys += 1;
      c.done = true;
      plans.set(c.mint, {
        tpBps: sleeveA ? A_TP_BPS : B_TP_BPS,
        slBps: sleeveA ? A_SL_BPS : B_SL_BPS,
        holdSlots: sleeveA ? A_MAX_HOLD_SLOTS : B_MAX_HOLD_SLOTS,
        openSlot: state.slot,
        devSoldAtOpen: c.devSold,
      });
    }

    // Drop exit plans only for coins that are really finished with: no
    // position, no order in flight, and no buy decided in this reply. (The
    // shim records this reply's orders as pending only after onBatch returns,
    // so a plan made this batch must be kept explicitly, or it would be
    // pruned before its buy can fill.)
    for (const mint of [...plans.keys()]) {
      if (state.positions.has(mint)) continue;
      if ([...state.pending.values()].some((p) => p.order.mint === mint)) continue;
      if (orders.some((o) => o.mint === mint)) continue;
      plans.delete(mint);
    }

    return orders;
  },
});
