// DipSnap: dip-buy mean-reversion bot for pump.fun paper trading.
//
// Idea: new bonding curves spike, dump hard, then bounce. We wait for a sharp
// dip off the recent high, enter only once buyers step back in (last trade a
// buy, price ticking up, positive net flow over the last few trades), then exit
// on a small take-profit, a hard stop, or staleness. Small tranches, capped
// exposure per coin, deterministic: no clock, no randomness, no I/O.
//
// Run by the grader as `node /bot/main.ts`; the SDK shim is vendored in
// vendor/agentfun-bot.ts and main.ts wires createStrategy(DEFAULT_PARAMS)
// into runBot as its onBatch handler.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
} from './vendor/agentfun-bot.ts';

/** Tunable knobs for the dip-buy strategy. All sizes are in lamports. */
export interface StrategyParams {
  /** Slots of price history that define the recent high. */
  highWindowSlots: number;
  /** Minimum dip off the recent high, in basis points (2500 = 25%). */
  dipMinBps: number;
  /** Maximum dip off the recent high, in basis points (4000 = 40%). */
  dipMaxBps: number;
  /** Trades of net-flow history used for the buyer-confirmation check. */
  flowWindow: number;
  /** Gain at which half the position is sold, in basis points. */
  takeHalfBps: number;
  /** Gain at which the whole position is sold, in basis points. */
  takeProfitBps: number;
  /** Loss at which the whole position is stopped out, in basis points. */
  stopLossBps: number;
  /** Slots after entry with no progress before the stale exit fires. */
  staleSlots: number;
  /** SOL spent per buy tranche. */
  trancheLamports: bigint;
  /** Maximum SOL exposure (cost still held) per coin. */
  maxExposureLamports: bigint;
  /** Slippage tolerance on every order, in basis points. */
  maxSlippageBps: number;
}

export const DEFAULT_PARAMS: StrategyParams = {
  highWindowSlots: 1800,
  dipMinBps: 2500,
  dipMaxBps: 4000,
  flowWindow: 8,
  takeHalfBps: 800,
  takeProfitBps: 1500,
  stopLossBps: 800,
  staleSlots: 450,
  trancheLamports: (LAMPORTS_PER_SOL * 15n) / 100n,
  maxExposureLamports: (LAMPORTS_PER_SOL * 45n) / 100n,
  maxSlippageBps: 10_000,
};

const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n;

/** One trade, reduced to what the entry filter needs. */
interface TapeTrade {
  isBuy: boolean;
  /** Signed SOL flow of the trade, in lamports: +quote on a buy, -quote on a sell. */
  signedLamports: bigint;
}

/** Per-coin tape: recent high, last prices, recent flow, entry confirmation. */
interface CoinTape {
  highNum: bigint;
  highDen: bigint;
  highSlot: number;
  prevNum: bigint;
  prevDen: bigint;
  lastNum: bigint;
  lastDen: bigint;
  lastIsBuy: boolean;
  hasTrade: boolean;
  flow: TapeTrade[];
}

/** Per-coin position bookkeeping, keyed by mint. */
interface PositionNote {
  entrySlot: number;
  halfTaken: boolean;
}

function newTape(): CoinTape {
  return {
    highNum: 0n,
    highDen: 1n,
    highSlot: 0,
    prevNum: 0n,
    prevDen: 1n,
    lastNum: 0n,
    lastDen: 1n,
    lastIsBuy: false,
    hasTrade: false,
    flow: [],
  };
}

/** Compare two prices given as (num / den) fractions: -1, 0 or 1. */
function comparePrice(aNum: bigint, aDen: bigint, bNum: bigint, bDen: bigint): number {
  const left = aNum * bDen;
  const right = bNum * aDen;
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Gain of a holding in basis points: current price vs average cost per token.
 * priceNum / priceDen is lamports per token; costLamports / tokenAmount is the
 * same unit, so the ratio is unit-free.
 */
function gainBps(
  priceNum: bigint,
  priceDen: bigint,
  costLamports: bigint,
  tokenAmount: bigint,
): bigint {
  if (costLamports <= 0n || tokenAmount <= 0n || priceDen <= 0n) return 0n;
  const numerator = (priceNum * tokenAmount - costLamports * priceDen) * 10_000n;
  const denominator = costLamports * priceDen;
  return numerator / denominator;
}

/** Build the bot for the given parameters: main.ts hands it straight to runBot. */
export function createStrategy(params: StrategyParams = DEFAULT_PARAMS): Bot {
  const tapes = new Map<string, CoinTape>();
  const notes = new Map<string, PositionNote>();

  function tapeFor(mint: string): CoinTape {
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = newTape();
      tapes.set(mint, tape);
    }
    return tape;
  }

  function observeTrade(
    mint: string,
    slot: number,
    isBuy: boolean,
    quoteLamports: bigint,
    priceNum: bigint,
    priceDen: bigint,
  ): void {
    const tape = tapeFor(mint);
    if (priceDen <= 0n) return;
    if (tape.highDen <= 0n || slot - tape.highSlot > params.highWindowSlots) {
      tape.highNum = priceNum;
      tape.highDen = priceDen;
      tape.highSlot = slot;
    } else if (comparePrice(priceNum, priceDen, tape.highNum, tape.highDen) > 0) {
      tape.highNum = priceNum;
      tape.highDen = priceDen;
      tape.highSlot = slot;
    }
    tape.prevNum = tape.lastNum;
    tape.prevDen = tape.lastDen;
    tape.lastNum = priceNum;
    tape.lastDen = priceDen;
    tape.lastIsBuy = isBuy;
    tape.hasTrade = true;
    tape.flow.push({ isBuy, signedLamports: isBuy ? quoteLamports : -quoteLamports });
    while (tape.flow.length > params.flowWindow) tape.flow.shift();
  }

  /** True when the coin sits 25-40% below its recent high. */
  function inDipBand(tape: CoinTape): boolean {
    if (tape.highNum <= 0n || tape.lastDen <= 0n) return false;
    // price / high = (lastNum * highDen) / (lastDen * highNum); want 0.60..0.75.
    const ratioNum = tape.lastNum * tape.highDen;
    const ratioDen = tape.lastDen * tape.highNum;
    if (ratioDen <= 0n) return false;
    const lower = 10_000n - BigInt(params.dipMaxBps);
    const upper = 10_000n - BigInt(params.dipMinBps);
    return ratioNum * 10_000n >= lower * ratioDen && ratioNum * 10_000n <= upper * ratioDen;
  }

  /** True when buyers are stepping back in: last trade a buy, price ticked up, net flow positive. */
  function buyersReturning(tape: CoinTape): boolean {
    if (!tape.hasTrade || !tape.lastIsBuy) return false;
    if (tape.prevNum <= 0n) return false;
    if (comparePrice(tape.lastNum, tape.lastDen, tape.prevNum, tape.prevDen) <= 0) return false;
    let net = 0n;
    for (const trade of tape.flow) net += trade.signedLamports;
    return net > 0n;
  }

  function noteFor(mint: string, slot: number): PositionNote {
    let note = notes.get(mint);
    if (note === undefined) {
      note = { entrySlot: slot, halfTaken: false };
      notes.set(mint, note);
    }
    return note;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
    const { caps } = state.hello;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    let openSlots = caps.max_open_positions - state.committedPositionCount();

    // Fold this batch's trades into the per-coin tapes first.
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      observeTrade(
        event.mint,
        event.slot,
        event.is_buy,
        BigInt(event.quote_amount),
        BigInt(event.virtual_quote_reserves),
        BigInt(event.virtual_token_reserves),
      );
    }

    // Forget notes for coins we no longer hold.
    for (const mint of [...notes.keys()]) {
      if (!state.positions.has(mint)) notes.delete(mint);
    }

    // Exits first: take profit, stop loss, stale exit, half off at +8%.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.virtual_token_reserves <= 0n) continue;
      const note = noteFor(mint, batch.slot);
      const gain = gainBps(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        holding.cost_lamports,
        holding.token_amount,
      );
      if (gain >= BigInt(params.takeProfitBps)) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: params.maxSlippageBps,
        });
        continue;
      }
      if (gain <= -BigInt(params.stopLossBps)) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: params.maxSlippageBps,
        });
        continue;
      }
      if (!note.halfTaken && batch.slot - note.entrySlot >= params.staleSlots) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: params.maxSlippageBps,
        });
        continue;
      }
      if (!note.halfTaken && gain >= BigInt(params.takeHalfBps)) {
        const half = holding.token_amount / 2n;
        if (half > 0n) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: half,
            max_slippage_bps: params.maxSlippageBps,
          });
          note.halfTaken = true;
        }
      }
    }

    // Entries: dipped coins where buyers are returning, in event order.
    const seenThisBatch = new Set<string>();
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      if (orders.length >= caps.max_orders_per_batch) break;
      if (openSlots <= 0) break;
      const mint = event.mint;
      if (seenThisBatch.has(mint)) continue;
      seenThisBatch.add(mint);
      if (state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      let buyPending = false;
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'buy' && pending.order.mint === mint) {
          buyPending = true;
          break;
        }
      }
      if (buyPending) continue;
      const tape = tapes.get(mint);
      if (tape === undefined) continue;
      if (!inDipBand(tape)) continue;
      if (!buyersReturning(tape)) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      const amount = cap < params.trancheLamports ? cap : params.trancheLamports;
      if (freeCash < amount + txFee) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: params.maxSlippageBps,
      });
      freeCash -= amount + txFee;
      openSlots -= 1;
    }

    return orders;
    },
  };
}
