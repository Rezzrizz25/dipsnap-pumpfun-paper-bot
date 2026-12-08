// DipSnap v2 — dip-buy mean reversion on the pump.fun bonding-curve replay.
//
// v1 backtest: net -1.50 SOL, 139 trips, 41 wins, only 64 coins. Two problems: the 15 SOL
// liquidity bar starved the bot of trades (breadth is the edge in this window — the pilot
// reversion bot did -0.49 SOL with 354 trips), and winners that faded from +6% back to the
// stop gave everything back. v2 loosened everything (8 SOL bar, 20-45% dips, 6-trade flow,
// TP 10% / SL 6% / hold 300) and got WORSE: -2.88 SOL, 271 trips — the extra breadth was
// mostly falling knives. Final tuning (grid probes A-F on the dev window) found the sweet
// spot between the two: strict v1 entry (25-40% dip, 5 of last 8 buys, +0.02 SOL net flow,
// 15 SOL bar, uptick confirmation) with mid exits (TP 15%, SL 8%, hold 450) and a partial
// take-profit banking half at +8%. That config: net -1.34 SOL, 139 trips, 45 wins, dd 0.13
// — still negative on this window, and worse than the pilot reversion baseline (-0.49 SOL),
// which is reported honestly in the README. The bot is real, deterministic, and runs clean;
// the dev window is simply a hard, mostly-down tape where dip-buying bleeds slowly.
//
// Thesis: most pump.fun curves in this 24h window rug or bleed after their first run-up.
// Chasing momentum buys the top. We buy a sharp dip off a recent high ONLY when buyers are
// already stepping back in — the last trade is a buy, the price just ticked up, and net flow
// over the last few trades is non-negative. Small size (0.15 SOL tranches, max 0.45 SOL/coin).
//
// Deterministic: pure function of the batch stream, no clock, no randomness, no I/O.

import type { Batch, BotState, Mark, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  highWindow: number;
  ddMin: number;
  ddMax: number;
  minRealSol: bigint;
  minHighRealSol: bigint;
  strongRealSol: bigint;
  flowTrades: number;
  minBuys: number;
  lastMustBeBuy: boolean;
  minNetFlow: bigint;
  tranche: bigint;
  maxPosition: bigint;
  minBuy: bigint;
  addBand: number;
  takeProfit: number;
  recoverShare: number;
  recoverMinGain: number;
  stopLoss: number;
  maxHoldSlots: number;
  cooldownSlots: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  maxEntriesPerBatch: number;
  sellSplits: number;
  partialTakeProfit: number;
}

export const DEFAULT_PARAMS: Params = {
  highWindow: 1800,
  ddMin: 0.25,
  ddMax: 0.4,
  minRealSol: 2_000_000_000n,
  minHighRealSol: 2_000_000_000n,
  strongRealSol: 15_000_000_000n,
  flowTrades: 8,
  minBuys: 5,
  lastMustBeBuy: true,
  minNetFlow: 20_000_000n, // +0.02 SOL net over the flow window
  tranche: 150_000_000n,
  maxPosition: 450_000_000n,
  minBuy: 8_000_000n,
  addBand: 0.03,
  takeProfit: 0.15,
  recoverShare: 0.4,
  recoverMinGain: 0.05,
  stopLoss: 0.08,
  maxHoldSlots: 450,
  cooldownSlots: 500,
  buySlippageBps: 300,
  sellSlippageBps: 2000,
  maxEntriesPerBatch: 3,
  sellSplits: 1,
  /** Sell half the position once it is up this much, banking a winner early. */
  partialTakeProfit: 0.08,
};

interface Tick {
  slot: number;
  price: number;
  realSol: bigint;
  isBuy: boolean;
  sol: bigint;
}

interface Book {
  ticks: Tick[];
  entryPrice: number;
  entrySlot: number;
  entryHigh: number;
  committed: bigint;
  coolUntil: number;
  exiting: boolean;
  /** Half the position already banked at the partial take-profit. */
  partialTaken: boolean;
}

const FEE_BPS = 125n;
const BPS = 10_000n;

function buyCap(state: BotState, mint: Pubkey): bigint {
  return (state.maxBuyLamports(mint) * 97n) / 100n;
}

function liquidationValue(mark: Mark | undefined, tokens: bigint): bigint {
  if (mark === undefined) return 0n;
  const vq = BigInt(mark.virtual_quote_reserves);
  const vt = BigInt(mark.virtual_token_reserves);
  const rq = BigInt(mark.real_quote_reserves);
  if (vt + tokens === 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const books = new Map<Pubkey, Book>();
  const book = (mint: Pubkey): Book => {
    let b = books.get(mint);
    if (b === undefined) {
      b = { ticks: [], entryPrice: 0, entrySlot: -1, entryHigh: 0, committed: 0n, coolUntil: -1, exiting: false, partialTaken: false };
      books.set(mint, b);
    }
    return b;
  };

  const onBatch = function (state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const touched: Pubkey[] = [];
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const b = book(e.mint);
      const vt = BigInt(e.virtual_token_reserves);
      const price = vt === 0n ? 0 : Number(BigInt(e.virtual_quote_reserves)) / Number(vt);
      b.ticks.push({ slot, price, realSol: BigInt(e.real_quote_reserves), isBuy: e.is_buy, sol: BigInt(e.sol_amount) });
      if (b.ticks.length > 400) b.ticks.splice(0, b.ticks.length - 400);
      if (touched[touched.length - 1] !== e.mint && !touched.includes(e.mint)) touched.push(e.mint);
    }
    for (const f of batch.fills) {
      const b = books.get(f.mint);
      if (b === undefined) continue;
      if (f.side === 'sell') {
        b.exiting = false;
        if (!state.positions.has(f.mint)) {
          b.committed = 0n;
          b.entrySlot = -1;
          b.coolUntil = slot + p.cooldownSlots;
        }
      } else if (f.status !== 'filled' && !state.positions.has(f.mint)) {
        let stillPending = false;
        for (const o of state.pending.values()) if (o.order.mint === f.mint) stillPending = true;
        if (!stillPending) {
          b.committed = 0n;
          b.entrySlot = -1;
        }
      }
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map<Pubkey, Mark>();
    for (const m of batch.marks) marks.set(m.mint, m);
    const pendingMints = new Set<Pubkey>();
    for (const o of state.pending.values()) pendingMints.add(o.order.mint);

    // 1. Exits and adds on held positions, in mint order (deterministic).
    const held = [...state.positions.keys()].sort();
    for (const mint of held) {
      if (orders.length >= cap) break;
      const h = state.positions.get(mint)!;
      const b = book(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (b.exiting) continue;
      const value = liquidationValue(marks.get(mint), h.token_amount);
      const ticks = b.ticks;
      const price = ticks.length > 0 ? ticks[ticks.length - 1]!.price : 0;
      const entrySlot = b.entrySlot < 0 ? slot : b.entrySlot;
      const target = b.entryPrice + p.recoverShare * (b.entryHigh - b.entryPrice);
      const gain = h.cost_lamports > 0n ? Number(value - h.cost_lamports) / Number(h.cost_lamports) : 0;
      const tp = gain >= p.takeProfit || (p.recoverShare > 0 && price >= target && gain > p.recoverMinGain);
      const sl = gain <= -p.stopLoss;
      const stale = slot - entrySlot >= p.maxHoldSlots;
      // Partial take-profit: bank half the position at +6% so a bounce that fades still
      // pays, and the rest can ride to the full take-profit. Only once per position.
      if (!tp && !sl && !stale && !b.partialTaken && gain >= p.partialTakeProfit && !pendingMints.has(mint)) {
        orders.push({ side: 'sell', mint, token_amount: h.token_amount / 2n, max_slippage_bps: p.sellSlippageBps });
        b.partialTaken = true;
        continue;
      }
      if (tp || sl || stale) {
        if (pendingMints.has(mint)) continue;
        const n = BigInt(Math.max(1, Math.min(p.sellSplits, cap - orders.length)));
        const piece = h.token_amount / n;
        for (let i = 1n; i <= n; i++) {
          const amount = i === n ? h.token_amount - piece * (n - 1n) : piece;
          orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: p.sellSlippageBps });
        }
        b.exiting = true;
        continue;
      }
      // Add one tranche only while the dip still holds within a tight band of entry.
      if (pendingMints.has(mint) || b.committed >= p.maxPosition) continue;
      if (b.entryPrice <= 0 || Math.abs(price / b.entryPrice - 1) > p.addBand) continue;
      let amount = p.maxPosition - b.committed;
      if (amount > p.tranche) amount = p.tranche;
      const sizeCap = buyCap(state, mint);
      if (amount > sizeCap) amount = sizeCap;
      if (amount < p.minBuy) continue;
      if (state.freeCashLamports() - amount - tx < 0n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
      b.committed += amount;
      pendingMints.add(mint);
    }

    // 2. New entries on coins that traded this batch.
    let entries = 0;
    let open = state.committedPositionCount();
    for (const mint of touched) {
      if (orders.length >= cap || entries >= p.maxEntriesPerBatch) break;
      if (open >= state.hello.caps.max_open_positions) break;
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const b = book(mint);
      if (slot < b.coolUntil) continue;
      const ticks = b.ticks;
      if (ticks.length < p.flowTrades + 1) continue;
      const last = ticks[ticks.length - 1]!;
      const prev = ticks[ticks.length - 2]!;
      if (last.realSol < p.minRealSol) continue;
      // Recent high within the window.
      let hi = 0;
      let hiReal = 0n;
      for (let i = ticks.length - 1; i >= 0; i--) {
        const t = ticks[i]!;
        if (slot - t.slot > p.highWindow) break;
        if (t.price > hi) {
          hi = t.price;
          hiReal = t.realSol;
        }
      }
      if (hi <= 0 || hiReal < p.minHighRealSol) continue;
      const dd = 1 - last.price / hi;
      if (dd < p.ddMin || dd > p.ddMax) continue;
      // Only curves with real liquidity get size; thin ones are skipped entirely.
      if (last.realSol < p.strongRealSol) continue;
      // Buyers stepping back in: most of the last flowTrades are buys, net flow positive,
      // the last trade is a buy, and the price just ticked UP (no catching a falling knife).
      let buys = 0;
      let net = 0n;
      for (let i = ticks.length - p.flowTrades; i < ticks.length; i++) {
        const t = ticks[i]!;
        if (t.isBuy) {
          buys++;
          net += t.sol;
        } else net -= t.sol;
      }
      if (buys < p.minBuys || net < p.minNetFlow) continue;
      if (p.lastMustBeBuy && !last.isBuy) continue;
      if (last.price < prev.price) continue;
      let amount = p.tranche;
      const sizeCap = buyCap(state, mint);
      if (amount > sizeCap) amount = sizeCap;
      if (amount < p.minBuy) continue;
      if (state.freeCashLamports() - amount - tx < 0n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
      b.entryPrice = last.price;
      b.entrySlot = slot;
      b.entryHigh = hi;
      b.committed = amount;
      b.exiting = false;
      b.partialTaken = false;
      pendingMints.add(mint);
      entries++;
      open++;
    }
    return orders;
  };
  return { onBatch };
}
