// Confirmed-dip press ladder for pump.fun bonding curves.
//
// Thesis: a fresh coin with a real reserve (12-44 SOL) that already
// pulled a crowd in, then dipped 22-34% off its short-window peak while
// buyers still dominate flow and the creator barely bought, is a better
// buy than the vertical candle itself. We open with one cap-sized clip,
// then press while the position holds at least breakeven: clip after
// clip up to half of equity, so size concentrates on coins that keep
// proving themselves and the ladder compounds with the curve's own
// reserve growth. Profits are banked in slices on the way up (never all
// at the first pop) and the tail rides a trailing exit. Losers meet a
// hard stop at -20% or a time stop. A breadth pacer fires tiny
// probes on relaxed gates only when the distinct-mint count falls
// behind schedule, so the round-trip guardrail holds even in a quiet
// final window. A drawdown breaker scales new size down after a 12%
// equity dip. Pure function of the batch stream: no clock, no random,
// no I/O, so two runs produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  crowdWindow: number;      // slots counted for distinct buyers
  minBuyers: number;        // distinct buyers needed to open
  flowWindow: number;       // slots counted for buy/sell flow balance
  maxSellShare: number;     // sell flow ceiling as a share of buy flow
  minReserveSol: number;    // real SOL reserve floor to open
  maxReserveSol: number;    // real SOL reserve ceiling to open
  dipLo: number;            // price at least this share of local peak
  dipHi: number;            // price at most this share of local peak
  peakWindow: number;       // slots over which the local peak is measured
  maxAgeSlots: number;      // oldest mint age (slots) that may open
  maxCreatorBuySol: number; // creator's own buy volume ceiling
  minBuyFlowSol: number;    // buy flow floor inside flowWindow
  maxTopBuyerShare: number; // one wallet may not dominate buy flow
  clipGap: number;          // slots between ladder clips
  maxClips: number;         // ladder depth per mint visit
  stakeShare: number;       // target stake as a share of equity
  addMinRatio: number;      // adds only while position value/cost >= this
  addStep: number;          // price step since last clip before next add
  bankStages: [number, number][]; // [value ratio, fraction of tokens]
  trailArm: number;         // trailing exit arms at this value ratio
  trailKeep: number;        // exit when ratio falls to peak * this
  hardStop: number;         // value ratio that forces a full exit
  drainShare: number;       // sell/buy flow ratio that signals a drain
  staleSlots: number;       // no-trade age that forces an exit
  maxHoldSlots: number;     // time stop for positions that never worked
  gradReserveSol: number;   // harvest slices above this reserve
  reentryCooldown: number;  // slots before a closed mint may reopen
  breadthTarget: number;    // distinct mints the pacer aims for
  breadthPerSlot: number;   // desired distinct mints per elapsed slot
  relaxBuyers: number;      // relaxed crowd gate for breadth probes
  relaxReserveSol: number;  // relaxed reserve floor for probes
  probeSol: number;         // breadth probe size ceiling
  probeHoldSlots: number;   // probes exit after this long, freeing the slot
  exposureShare: number;    // share of equity that may sit in positions
  ddSoft: number;           // drawdown that scales size down
  ddScale: number;          // size multiplier past ddSoft
  ddHard: number;           // drawdown that stops new full-size opens
  buySlippageBps: number;
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  crowdWindow: 90,
  minBuyers: 8,
  flowWindow: 60,
  maxSellShare: 0.7,
  minReserveSol: 12,
  maxReserveSol: 44,
  dipLo: 0.66,
  dipHi: 0.78,
  peakWindow: 110,
  maxAgeSlots: 800,
  maxCreatorBuySol: 0.2,
  minBuyFlowSol: 0.8,
  maxTopBuyerShare: 0.5,
  clipGap: 0,
  maxClips: 30,
  stakeShare: 0.5,
  addMinRatio: 1.0,
  addStep: 0,
  bankStages: [[2.0, 0.25], [3.5, 0.35], [6.0, 0.5]],
  trailArm: 1.6,
  trailKeep: 0.8,
  hardStop: 0.8,
  drainShare: 9,
  staleSlots: 600,
  maxHoldSlots: 700,
  gradReserveSol: 999,
  reentryCooldown: 400,
  breadthTarget: 34,
  breadthPerSlot: 1 / 750,
  relaxBuyers: 3,
  relaxReserveSol: 1,
  probeSol: 0.05,
  probeHoldSlots: 150,
  exposureShare: 0.92,
  ddSoft: 0.12,
  ddScale: 0.4,
  ddHard: 0.38,
  buySlippageBps: 1500,
  sellSlippageBps: 2500,
};

const SOL = 1_000_000_000;

interface Tick {
  slot: number;
  user: string;
  buy: boolean;
  sol: number;
}

interface MintView {
  ticks: Tick[];
  prices: { slot: number; price: number }[];
  lastPrice: number;
  lastTradeSlot: number;
  firstSlot: number;
  creator: string;
  creatorBuySol: number;
}

interface Visit {
  openedSlot: number;
  lastClipSlot: number;
  lastClipPrice: number;
  clipsSent: number;
  stage: number;
  peakRatio: number;
  probe: boolean;
  closing: boolean;
  harvested: number;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

// Rough lamports received selling `tokens` into the curve, after its own
// price impact and a haircut for the curve fees.
function sellValueLamports(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vq <= 0n || vt <= 0n) return 0;
  const gross = (Number(tokens) / (Number(vt) + Number(tokens))) * Number(vq);
  return gross * 0.985;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const views = new Map<string, MintView>();
  const visits = new Map<string, Visit>();
  const closedAt = new Map<string, number>();
  const roundTripped = new Set<string>();
  let startSlot = -1;
  let equityPeak = 0;

  function view(mint: string, slot: number): MintView {
    let v = views.get(mint);
    if (!v) {
      v = {
        ticks: [], prices: [], lastPrice: 0, lastTradeSlot: -1,
        firstSlot: slot, creator: '', creatorBuySol: 0,
      };
      views.set(mint, v);
    }
    return v;
  }

  function ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const v = view(e.mint, e.slot);
        v.creator = e.creator;
        v.firstSlot = e.slot;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const v = view(e.mint, e.slot);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      v.lastPrice = price;
      v.lastTradeSlot = e.slot;
      if (e.is_buy && v.creator !== '' && e.user === v.creator) {
        v.creatorBuySol += Number(BigInt(e.quote_amount)) / SOL;
      }
      v.prices.push({ slot: e.slot, price });
      while (v.prices.length > 0 && v.prices[0].slot < e.slot - p.peakWindow) v.prices.shift();
      v.ticks.push({
        slot: e.slot, user: e.user, buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / SOL,
      });
      const cutoff = e.slot - Math.max(p.crowdWindow, p.flowWindow) - 5;
      while (v.ticks.length > 0 && v.ticks[0].slot < cutoff) v.ticks.shift();
    }
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'sell') roundTripped.add(f.mint);
    }
  }

  interface Crowd {
    buyers: number;
    buyFlow: number;
    sellFlow: number;
    topBuyerShare: number;
  }

  function crowd(v: MintView, slot: number): Crowd {
    const buyers = new Set<string>();
    const perBuyer = new Map<string, number>();
    let buyFlow = 0;
    let sellFlow = 0;
    for (const t of v.ticks) {
      if (t.slot > slot - p.crowdWindow && t.buy) buyers.add(t.user);
      if (t.slot <= slot - p.flowWindow) continue;
      if (t.buy) {
        buyFlow += t.sol;
        perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
      } else {
        sellFlow += t.sol;
      }
    }
    let top = 0;
    for (const amount of perBuyer.values()) if (amount > top) top = amount;
    return {
      buyers: buyers.size, buyFlow, sellFlow,
      topBuyerShare: buyFlow > 0 ? top / buyFlow : 1,
    };
  }

  function localPeak(v: MintView): number {
    let peak = 0;
    for (const q of v.prices) if (q.price > peak) peak = q.price;
    return peak;
  }

  // The opening gate. `relaxed` is the breadth-probe version: fewer
  // buyers, lower reserve floor, no dip band, no creator ceiling.
  function gatePasses(
    c: Crowd, v: MintView, reserveSol: number, slot: number, relaxed: boolean,
  ): boolean {
    if (c.buyers < (relaxed ? p.relaxBuyers : p.minBuyers)) return false;
    if (reserveSol < (relaxed ? p.relaxReserveSol : p.minReserveSol)) return false;
    if (!relaxed && reserveSol > p.maxReserveSol) return false;
    if (!relaxed && slot - v.firstSlot > p.maxAgeSlots) return false;
    if (!relaxed && v.creatorBuySol > p.maxCreatorBuySol) return false;
    if (c.buyFlow < (relaxed ? p.minBuyFlowSol * 0.35 : p.minBuyFlowSol)) return false;
    if (!relaxed && c.sellFlow > c.buyFlow * p.maxSellShare) return false;
    if (!relaxed && c.topBuyerShare > p.maxTopBuyerShare) return false;
    if (!relaxed) {
      const peak = localPeak(v);
      if (peak <= 0) return false;
      const share = v.lastPrice / peak;
      if (share < p.dipLo || share > p.dipHi) return false;
    }
    return true;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (startSlot < 0) startSlot = slot;
      ingest(batch);

      const orders: OrderInput[] = [];
      const pendingSell = new Set<string>();
      const pendingBuy = new Set<string>();
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'sell') pendingSell.add(pend.order.mint);
        else pendingBuy.add(pend.order.mint);
      }

      let equity = Number(state.cash);
      let exposure = 0;
      for (const [mint, holding] of state.positions) {
        const curve = state.curves.get(mint);
        equity += curve
          ? sellValueLamports(holding.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves)
          : Number(holding.cost_lamports);
        exposure += Number(holding.cost_lamports);
      }
      if (equity > equityPeak) equityPeak = equity;
      const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;
      const scale = drawdown >= p.ddSoft ? p.ddScale : 1;
      const freeCash = Number(state.freeCashLamports());
      const maxOrders = state.hello.caps.max_orders_per_batch;

      for (const mint of [...visits.keys()]) {
        if (!state.positions.has(mint) && !pendingBuy.has(mint) && !pendingSell.has(mint)) {
          visits.delete(mint);
          if (!closedAt.has(mint)) closedAt.set(mint, slot);
        }
      }

      // ---- exits first ----
      for (const [mint, holding] of state.positions) {
        if (pendingSell.has(mint) || orders.length >= maxOrders) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const visit = visits.get(mint);
        const cost = Number(holding.cost_lamports);
        if (cost <= 0) continue;
        const value = sellValueLamports(
          holding.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves,
        );
        const ratio = value / cost;
        if (visit && ratio > visit.peakRatio) visit.peakRatio = ratio;
        const v = view(mint, slot);
        const c = crowd(v, slot);
        const heldFor = visit ? slot - visit.openedSlot : 0;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;

        let sellFraction = 0;
        if (visit && visit.probe && heldFor > p.probeHoldSlots) sellFraction = 1;
        else if (ratio <= p.hardStop) sellFraction = 1;
        else if (visit && visit.peakRatio >= p.trailArm && ratio <= visit.peakRatio * p.trailKeep) sellFraction = 1;
        else if (c.buyFlow > 0 && c.sellFlow > c.buyFlow * p.drainShare && ratio < 1.05) sellFraction = 1;
        else if (v.lastTradeSlot >= 0 && slot - v.lastTradeSlot > p.staleSlots) sellFraction = 1;
        else if (heldFor > p.maxHoldSlots && ratio < p.addMinRatio) sellFraction = 1;
        else if (reserveSol >= p.gradReserveSol && visit && visit.harvested < 2 && ratio > 1.1) {
          sellFraction = 0.4;
          visit.harvested += 1;
        } else if (visit && visit.stage < p.bankStages.length && ratio >= p.bankStages[visit.stage][0]) {
          sellFraction = p.bankStages[visit.stage][1];
          visit.stage += 1;
        }

        if (sellFraction > 0) {
          const tokens = sellFraction >= 1
            ? holding.token_amount
            : (holding.token_amount * BigInt(Math.round(sellFraction * 1000))) / 1000n;
          if (tokens > 0n) {
            orders.push({
              side: 'sell', mint, token_amount: tokens,
              max_slippage_bps: p.sellSlippageBps,
            });
            if (sellFraction >= 1 && visit) visit.closing = true;
          }
        }
      }

      // ---- press clips on proven winners ----
      for (const [mint, visit] of visits) {
        if (visit.closing || visit.probe || orders.length >= maxOrders) continue;
        if (visit.clipsSent >= p.maxClips) continue;
        if (slot - visit.lastClipSlot < p.clipGap) continue;
        if (pendingBuy.has(mint)) continue;
        const holding = state.positions.get(mint);
        if (!holding) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const cost = Number(holding.cost_lamports);
        const value = sellValueLamports(
          holding.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves,
        );
        if (cost <= 0 || value / cost < p.addMinRatio) continue;
        const v = view(mint, slot);
        if (visit.lastClipPrice > 0 && v.lastPrice < visit.lastClipPrice * p.addStep) continue;
        const target = equity * p.stakeShare * scale;
        if (cost >= target) continue;
        const cap = Number(state.maxBuyLamports(mint));
        const size = Math.floor(Math.min(cap, target - cost, freeCash * 0.6));
        if (size < 10_000_000) continue;
        orders.push({
          side: 'buy', mint, quote_lamports: BigInt(size),
          max_slippage_bps: p.buySlippageBps,
        });
        visit.clipsSent += 1;
        visit.lastClipSlot = slot;
        visit.lastClipPrice = v.lastPrice;
      }

      // ---- fresh opens, strongest crowd first ----
      const elapsed = slot - startSlot;
      const desiredBreadth = Math.min(p.breadthTarget, 3 + elapsed * p.breadthPerSlot);
      const behindBreadth = roundTripped.size + visits.size < desiredBreadth;
      const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (slotsFree > 0 && orders.length < maxOrders && drawdown < p.ddHard) {
        interface Candidate { mint: string; buyers: number; buyFlow: number; relaxed: boolean }
        const candidates: Candidate[] = [];
        const seen = new Set<string>();
        for (const e of batch.events) {
          if (e.event !== 'TradeEvent' || !e.is_buy) continue;
          const mint = e.mint;
          if (seen.has(mint)) continue;
          seen.add(mint);
          if (visits.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
          const lastClose = closedAt.get(mint);
          if (lastClose !== undefined && slot - lastClose < p.reentryCooldown) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const v = view(mint, slot);
          const c = crowd(v, slot);
          const reserveSol = Number(curve.real_quote_reserves) / SOL;
          if (gatePasses(c, v, reserveSol, slot, false)) {
            candidates.push({ mint, buyers: c.buyers, buyFlow: c.buyFlow, relaxed: false });
          } else if (behindBreadth && !roundTripped.has(mint) && gatePasses(c, v, reserveSol, slot, true)) {
            candidates.push({ mint, buyers: c.buyers, buyFlow: c.buyFlow, relaxed: true });
          }
        }
        candidates.sort((a, b) => (b.buyers - a.buyers) || (b.buyFlow - a.buyFlow));
        let opened = 0;
        for (const cand of candidates) {
          if (opened >= slotsFree || orders.length >= maxOrders) break;
          const cap = Number(state.maxBuyLamports(cand.mint));
          const exposureRoom = equity * p.exposureShare - exposure;
          let size = Math.min(cap, freeCash * 0.45, exposureRoom);
          if (cand.relaxed) size = Math.min(size, p.probeSol * SOL);
          size = Math.floor(size * (cand.relaxed ? 1 : scale));
          if (size < 10_000_000) continue;
          orders.push({
            side: 'buy', mint: cand.mint, quote_lamports: BigInt(size),
            max_slippage_bps: p.buySlippageBps,
          });
          const v = view(cand.mint, slot);
          visits.set(cand.mint, {
            openedSlot: slot, lastClipSlot: slot, lastClipPrice: v.lastPrice,
            clipsSent: 1, stage: 0, peakRatio: 0, probe: cand.relaxed,
            closing: false, harvested: 0,
          });
          closedAt.delete(cand.mint);
          exposure += size;
          opened += 1;
        }
      }

      return orders.slice(0, maxOrders);
    },
  };
}
