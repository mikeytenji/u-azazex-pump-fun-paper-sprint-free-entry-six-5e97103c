// Pump.fun Paper Sprint bot: confirmed-momentum entries on bonding curves that
// are already attracting broad buy flow, with hard stop, trailing take-profit
// and a time stop. Paper money only; deterministic (no clock, no randomness).
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- parameters (slots are ~0.4s; the final window is 6 hours) ----
const P = {
  // entry universe: curve must already hold real SOL (someone else paid in)
  minRealSol: 30, // below this the coin is unproven / illiquid
  maxRealSol: 68, // near completion (~85) the curve life is almost over
  minAgeSlots: 300, // established coin, not a launch
  maxAgeSlots: 12000, // ~80m
  flowWindowSlots: 150, // ~60s of flow
  minBuySolWindow: 2, // gross buys in window
  minNetFlowRatio: -0.1, // buyers returning, not a freefall
  minBuyersWindow: 4, // distinct buyers in window
  minMomentum: 0.72, // price now vs price flowWindowSlots ago: a real dip
  maxMomentum: 0.9, // but not already recovered
  // sizing
  targetBuySol: 0.12,
  minBuySol: 0.012, // guardrail round trip is 0.01; stay above it
  maxCashFrac: 0.08,
  // exits
  stopLoss: 0.88, // -12% from entry price
  trailArm: 1.1, // arm trailing stop after +10%
  trailGiveBack: 0.93, // exit 7% below peak once armed
  takeProfit: 1.7, // hard take at +70%
  maxHoldSlots: 1500, // ~10 min time stop
  staleHoldSlots: 600, // exit sooner if it never moved
  staleBand: 1.02,
  cooldownSlots: 600, // no re-entry into a coin we just left
  slippageBps: 900,
};

interface Flow {
  slot: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  price: number;
}

interface Coin {
  createdSlot: number | null;
  flows: Flow[]; // recent trade flow, pruned to the window
  lastPrice: number;
  lastTradeSlot: number;
  cooldownUntil: number;
}

interface Held {
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  costSol: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingExit = new Set<string>();
let roundTrips = 0;
const tradedMints = new Set<string>();

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function coinOf(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { createdSlot: null, flows: [], lastPrice: 0, lastTradeSlot: -1, cooldownUntil: -1 };
    coins.set(mint, c);
  }
  return c;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const c = coinOf(e.mint);
      c.createdSlot = e.slot;
      c.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    } else if (e.event === 'TradeEvent') {
      const c = coinOf(e.mint);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.lastPrice = price;
      c.lastTradeSlot = e.slot;
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      const last = c.flows[c.flows.length - 1];
      if (last && last.slot === e.slot) {
        if (e.is_buy) { last.buySol += sol; last.buyers.add(e.user); } else last.sellSol += sol;
        last.price = price;
      } else {
        c.flows.push({
          slot: e.slot,
          buySol: e.is_buy ? sol : 0,
          sellSol: e.is_buy ? 0 : sol,
          buyers: new Set(e.is_buy ? [e.user] : []),
          price,
        });
      }
    }
  }
  // prune flow history outside a generous window
  const cutoff = batch.slot - P.flowWindowSlots * 3;
  for (const c of coins.values()) {
    while (c.flows.length > 0 && c.flows[0].slot < cutoff) c.flows.shift();
  }
}

function windowStats(c: Coin, slot: number): { buy: number; sell: number; buyers: number; oldPrice: number } {
  const from = slot - P.flowWindowSlots;
  let buy = 0;
  let sell = 0;
  const buyers = new Set<string>();
  let oldPrice = 0;
  for (const f of c.flows) {
    if (f.slot <= from) { oldPrice = f.price; continue; }
    buy += f.buySol;
    sell += f.sellSol;
    for (const b of f.buyers) buyers.add(b);
    if (oldPrice === 0) oldPrice = f.price;
  }
  return { buy, sell, buyers: buyers.size, oldPrice };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  ingest(batch);
  const orders: OrderInput[] = [];
  const slot = batch.slot;

  // reconcile held bookkeeping with fills / account
  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'buy') {
      const c = coins.get(f.mint);
      held.set(f.mint, {
        entryPrice: c ? c.lastPrice : 0,
        entrySlot: slot,
        peakPrice: c ? c.lastPrice : 0,
        costSol: Number(BigInt(f.quote_lamports)) / SOL,
      });
      tradedMints.add(f.mint);
    }
    if (f.side === 'sell') {
      pendingExit.delete(f.mint);
      if (f.status === 'filled' && !state.positions.has(f.mint)) {
        held.delete(f.mint);
        roundTrips += 1;
        const c = coins.get(f.mint);
        if (c) c.cooldownUntil = slot + P.cooldownSlots;
      }
    }
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pendingExit.has(mint)) held.delete(mint);
  }

  // ---- exits first ----
  for (const [mint, pos] of state.positions) {
    if (pendingExit.has(mint)) continue;
    const curve = state.curves.get(mint);
    const c = coins.get(mint);
    if (!curve || !c || c.lastPrice <= 0) continue;
    let h = held.get(mint);
    if (!h) {
      h = { entryPrice: c.lastPrice, entrySlot: slot, peakPrice: c.lastPrice, costSol: Number(pos.cost_lamports) / SOL };
      held.set(mint, h);
    }
    if (c.lastPrice > h.peakPrice) h.peakPrice = c.lastPrice;
    const rel = h.entryPrice > 0 ? c.lastPrice / h.entryPrice : 1;
    const heldSlots = slot - h.entrySlot;
    const dead = slot - c.lastTradeSlot > 450; // no trades for ~3 min: get out while we can
    const exit =
      curve.complete ||
      rel <= P.stopLoss ||
      rel >= P.takeProfit ||
      (h.peakPrice >= h.entryPrice * P.trailArm && c.lastPrice <= h.peakPrice * P.trailGiveBack) ||
      heldSlots >= P.maxHoldSlots ||
      (heldSlots >= P.staleHoldSlots && rel < P.staleBand) ||
      dead;
    if (exit && pos.token_amount > 0n) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.slippageBps });
      pendingExit.add(mint);
    }
  }

  // ---- entries ----
  const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  if (slotsFree > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
    const freeCash = Number(state.freeCashLamports()) / SOL;
    const candidates: { mint: string; score: number; sizeSol: number; filler: boolean }[] = [];
    for (const [mint, curve] of state.curves) {
      if (curve.complete || state.positions.has(mint) || pendingExit.has(mint)) continue;
      const c = coins.get(mint);
      if (!c || c.lastPrice <= 0 || slot < c.cooldownUntil) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const age = c.createdSlot === null ? P.maxAgeSlots : slot - c.createdSlot;
      if (slot - c.lastTradeSlot > 60) continue; // must be trading right now
      const w = windowStats(c, slot);
      const gross = w.buy + w.sell;
      if (gross <= 0 || w.oldPrice <= 0) continue;
      const momentum = c.lastPrice / w.oldPrice;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      // tier A: selective dip entry, full size
      const tierA =
        realSol >= P.minRealSol && realSol <= P.maxRealSol &&
        age >= P.minAgeSlots && age <= P.maxAgeSlots &&
        w.buy >= P.minBuySolWindow && w.buyers >= P.minBuyersWindow &&
        (w.buy - w.sell) / gross >= P.minNetFlowRatio &&
        momentum >= P.minMomentum && momentum <= P.maxMomentum;
      // tier B: small filler on a fresh coin so the 20-coin guardrail is met
      // even in a 6-hour final; loose dip, tiny size, bounded cost
      const tierB =
        !tierA && !tradedMints.has(mint) && tradedMints.size < 90 &&
        realSol >= 12 && realSol <= P.maxRealSol &&
        age >= 150 && age <= 16000 &&
        w.buy >= 1 && w.buyers >= 2 &&
        (w.buy - w.sell) / gross >= -0.3 &&
        momentum >= 0.75 && momentum <= 0.95;
      if (!tierA && !tierB) continue;
      const target = tierA ? P.targetBuySol : 0.015;
      const sizeSol = Math.min(target, capSol, freeCash * P.maxCashFrac + P.minBuySol);
      if (sizeSol < P.minBuySol) continue;
      // score: deeper dip with returning buy flow first; tier A always ahead
      const score = (tierA ? 100 : 0) + (1 - momentum) * (w.buy + 1) * Math.sqrt(w.buyers);
      candidates.push({ mint, score, sizeSol, filler: !tierA });
    }
    candidates.sort((a, b) => b.score - a.score);
    let budget = freeCash;
    let opened = 0;
    let fillersOpen = 0;
    for (const mint of state.positions.keys()) if (!held.has(mint) || (held.get(mint)?.costSol ?? 1) < 0.05) fillersOpen += 1;
    for (const cand of candidates) {
      if (opened >= slotsFree || orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (cand.filler && fillersOpen >= 3) continue;
      if (cand.sizeSol > budget) continue;
      budget -= cand.sizeSol;
      opened += 1;
      if (cand.filler) fillersOpen += 1;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(cand.sizeSol * SOL)),
        max_slippage_bps: P.slippageBps,
      });
    }
  }

  return orders;
}

await runBot({ onBatch });
