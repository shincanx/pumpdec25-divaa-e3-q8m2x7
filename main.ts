// Ignition Ladder Floor 48 Final — Pump.fun 6H Paper Sprint (Dec 25), entry 3.
//
// Idea: a fresh pump.fun curve that has already pulled 46-80 SOL of real quote
// reserve into itself has shown real ignition demand, yet is still far from
// completing. We buy a small initial clip there, then ladder one larger add
// each time the curve price steps another +8% above the previous rung, capped
// by a per-mint total budget. Winners are harvested by selling 70% at 1.70x
// value-over-cost; the remainder rides a peak trail. Losers are cut at 0.80x,
// and nothing is held longer than 3000 slots.
//
// Semantics, exactly as tuned on the dev window:
//  - Candidates are considered in the order their TradeEvents appear in the
//    batch. A mint qualifies only if its CreateEvent has been seen, it trades
//    in this batch, and its curve's real quote reserves after the batch sit
//    inside [46, 80] SOL.
//  - Exits and adds for held positions are decided before new entries, so
//    risk reduction always wins the order slots of a batch.
//  - The peak position value is tracked raw in SOL: it is never rescaled
//    after the partial take-profit or after an add changes the cost basis.
//    The trail arms once that peak reaches 1.10x the filled buy SOL and
//    exits when the value falls to half the raw peak.
//  - One initial entry per mint, ever. At most 5 committed positions and at
//    most 6 SOL of total exposure (position cost plus pending buys).
//  - Slippage is left wide open (10000 bps): on a fast curve, a refused fill
//    costs more than the price movement during the 2-slot latency.
//  - Position value is estimated as tokens*vq/(vt+tokens)/1e9*0.9875 - tx,
//    i.e. the constant-product sell proceeds less a 1.25% fee haircut and the
//    transaction fee. Ratios are value over the total filled buy SOL, so a
//    partial take-profit lowers the ratio instead of rescaling it.
//  - Every buy is clamped by pending orders on the mint, the per-batch order
//    cap, free cash, the harness max-buy cap, the exposure cap and the
//    per-mint total; a clamped buy under 0.01 SOL is skipped entirely.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- tuned constants (entry 3 final) ----
const FLOOR_SOL = 46; // real quote reserve floor for entry (entry-3 final)
const CEIL_SOL = 80; // real quote reserve ceiling for entry
const TOTAL_SOL = 0.2; // per-mint total budget (initial + adds)
const INITIAL_SOL = 0.1; // first clip at ignition
const ADD_SOL = 0.15; // ladder add clip (clamped by remaining total)
const ADD_STEP = 1.08; // add when price steps +8% above the last rung
const TP_RATIO = 1.7; // take profit trigger, value / cost
const TP_FRAC = 0.7; // fraction of tokens sold at take profit
const STOP_RATIO = 0.8; // hard stop, value / cost
const TRAIL_PEAK = 0.5; // trail: exit when half the peak gain is given back
const TRAIL_ARM = 1.1; // trail arms once the raw peak reaches this ratio
const MAX_HOLD_SLOTS = 3000; // time stop in slots since the entry decision
const MAX_POSITIONS = 5; // committed positions cap (mirrors the harness cap)
const MAX_EXPOSURE_SOL = 6; // total exposure cap in SOL
const MIN_BUY_SOL = 0.01; // smallest worthwhile buy after clamping
const SLIPPAGE_BPS = 10_000; // wide open, see header
const FEE_HAIRCUT = 0.9875; // 1.25% haircut on estimated sell proceeds
const LAMPORTS = 1_000_000_000;

interface MintState {
  entrySlot: number;
  lastRungPrice: number; // curve price at the last buy decision (initial or add)
  peak: number; // raw peak position value in SOL, never rescaled
  spentSol: number; // initial + adds sent, less failed/rejected buy fills
  filledSol: number; // buy SOL actually filled, the ratio denominator
  sentBuys: number[]; // FIFO of sent buy sizes awaiting their fill report
}

const seenCreate = new Set<string>();
const entered = new Set<string>();
const mints = new Map<string, MintState>();

function curvePrice(vq: bigint, vt: bigint): number {
  return vt > 0n ? Number(vq) / Number(vt) : 0;
}

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    const orders: OrderInput[] = [];

    // Reconcile sent buys with their fill reports: a failed or rejected buy
    // hands its budget back to the per-mint total.
    for (const f of batch.fills) {
      const ms = mints.get(f.mint);
      if (!ms) continue;
      if (f.side === 'buy') {
        const sent = ms.sentBuys.shift();
        if (sent !== undefined && f.status !== 'filled') ms.spentSol -= sent;
        if (f.status === 'filled') {
          if (ms.filledSol === 0) ms.entrySlot = f.slot;
          ms.filledSol += Number(BigInt(f.quote_lamports)) / LAMPORTS;
        }
      }
    }

    const pendingMints = new Set<string>();
    let pendingBuySol = 0;
    for (const p of state.pending.values()) {
      pendingMints.add(p.order.mint);
      if (p.order.side === 'buy') pendingBuySol += Number(BigInt(p.order.quote_lamports)) / LAMPORTS;
    }

    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    let exposureSol = pendingBuySol;
    for (const held of state.positions.values()) {
      exposureSol += Number(held.cost_lamports) / LAMPORTS;
    }
    let committed = state.committedPositionCount();

    const roomForBuy = (mint: string, wantSol: number): number => {
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      let amount = Math.min(wantSol, capSol, freeSol - txSol, MAX_EXPOSURE_SOL - exposureSol);
      if (amount < MIN_BUY_SOL) return 0;
      return amount;
    };
    const pushBuy = (mint: string, amountSol: number): void => {
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amountSol * LAMPORTS)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      freeSol -= amountSol + txSol;
      exposureSol += amountSol;
      pendingMints.add(mint);
    };
    const pushSell = (mint: string, tokens: bigint): void => {
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SLIPPAGE_BPS });
      freeSol -= txSol;
      pendingMints.add(mint);
    };

    // ---- exits and adds first, in held-position order ----
    const tradedMints = new Set<string>();
    const tradeOrder = new Map<string, number>();
    for (const e of batch.events) {
      if (e.event === 'TradeEvent') {
        if (!tradeOrder.has(e.mint)) tradeOrder.set(e.mint, tradeOrder.size);
        tradedMints.add(e.mint);
      }
    }
    const heldSorted = [...state.positions].sort(
      (a, b) => (tradeOrder.get(a[0]) ?? 1e9) - (tradeOrder.get(b[0]) ?? 1e9),
    );
    for (const [mint, held] of heldSorted) {
      if (!tradedMints.has(mint)) continue;
      if (orders.length >= caps.max_orders_per_batch) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const ms = mints.get(mint);
      if (!curve || curve.complete || !ms) continue;
      const tokens = Number(held.token_amount);
      const vq = Number(curve.virtual_quote_reserves);
      const vt = Number(curve.virtual_token_reserves);
      const valueSol = (tokens * vq) / (vt + tokens) / LAMPORTS * FEE_HAIRCUT - txSol;
      const costSol = ms.filledSol;
      const ratio = costSol > 0 ? valueSol / costSol : 0;

      const heldSlots = batch.slot - ms.entrySlot;
      const trailExit =
        ms.peak >= TRAIL_ARM * costSol && valueSol <= ms.peak * TRAIL_PEAK;
      if (valueSol > ms.peak) ms.peak = valueSol;
      // Ladder add first: price stepped +8% above the last rung, budget remains.
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const remaining = TOTAL_SOL - ms.spentSol;
      if (
        ratio > STOP_RATIO &&
        remaining >= MIN_BUY_SOL &&
        ms.lastRungPrice > 0 &&
        price >= ms.lastRungPrice * ADD_STEP
      ) {
        const amount = roomForBuy(mint, Math.min(ADD_SOL, remaining));
        if (amount > 0) {
          pushBuy(mint, amount);
          ms.spentSol += amount;
          ms.sentBuys.push(amount);
          ms.lastRungPrice = ms.lastRungPrice * ADD_STEP;
          continue;
        }
      }
      if (ratio >= TP_RATIO) {
        const sellTokens = (held.token_amount * BigInt(Math.round(TP_FRAC * 100))) / 100n;
        if (sellTokens > 0n) {
          pushSell(mint, sellTokens);
          continue;
        }
      }
      if (ratio <= STOP_RATIO || trailExit || heldSlots >= MAX_HOLD_SLOTS) {
        pushSell(mint, held.token_amount);
        continue;
      }
    }

    // ---- new entries, in TradeEvent order within the batch ----
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        seenCreate.add(e.mint);
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      if (orders.length >= caps.max_orders_per_batch) break;
      const mint = e.mint;
      if (!seenCreate.has(mint) || entered.has(mint)) continue;
      if (pendingMints.has(mint) || state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (reserveSol < FLOOR_SOL || reserveSol > CEIL_SOL) continue;
      if (committed >= MAX_POSITIONS) continue;
      const amount = roomForBuy(mint, Math.min(INITIAL_SOL, TOTAL_SOL));
      if (amount <= 0) continue;
      pushBuy(mint, amount);
      entered.add(mint);
      committed += 1;
      mints.set(mint, {
        entrySlot: batch.slot,
        lastRungPrice: curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves),
        peak: 0,
        spentSol: amount,
        filledSol: 0,
        sentBuys: [amount],
      });
    }

    return orders;
  },
});
