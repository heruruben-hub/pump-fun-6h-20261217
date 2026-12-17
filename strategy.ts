// Tape-momentum paper trader for the pump.fun bonding-curve replay.
//
// Idea: most fresh curves die immediately, so this bot never buys a launch. It
// watches each curve's recent trade tape and only enters once a curve is a few
// minutes old and strangers are still pushing SOL in: net inflow over the
// window, several distinct buyers, no single wallet dominating, price rising
// but not already vertical, and the price holding near its window high.
//
// Sizing is deliberately flat and small: one buy per position, never added
// to. Local replay showed pyramiding into strength was the single biggest
// loss source (each add buys nearer the local top, two slots late), while a
// flat small stake across many mature curves kept drawdown in low single
// digits. Exits are mechanical:
// a stop against cost, a trailing stop once the position has been meaningfully
// green, a fade exit when the tape flips to heavy net selling, an immediate
// exit if the coin's creator sells while we hold, and time caps
// so capital recycles into fresh curves instead of sitting in a dead one.
//
// Guardrail: the competition wants round trips of at least 0.01 SOL on at
// least 20 coins. Momentum entries normally cover that; if the coin count
// lags a linear pace over the first five hours, the bot round-trips a small
// probe on a liquid curve (buy, then sell as soon as the fill lands) purely
// to keep the count honest. Probes never use the last position slot.
//
// Everything is deterministic: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream. Orders respect the hello
// caps (open positions, per-batch orders, 1% of real reserve per buy) and
// the free-cash balance after pending orders.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  windowSlots: number;
  minAgeSlots: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  maxBuyerShare: number;
  minPriceUp: number;
  maxPriceUp: number;
  nearHigh: number;
  minReserveSol: number;
  maxReserveSol: number;
  firstBuySol: number;
  stopRatio: number;
  trailArmRatio: number;
  trailGiveback: number;
  fadeNetSol: number;
  softHoldSlots: number;
  hardHoldSlots: number;
  cooldownSlots: number;
  maxEntriesPerMint: number;
  buySlippageBps: number;
  probeSol: number;
  targetCoins: number;
}

export const DEFAULT_PARAMS: Params = {
  windowSlots: 45,
  minAgeSlots: 1500,
  minNetSol: 2,
  minBuys: 4,
  minBuyers: 4,
  maxBuyerShare: 0.6,
  minPriceUp: 0.03,
  maxPriceUp: 1.2,
  nearHigh: 0.92,
  minReserveSol: 5,
  maxReserveSol: 120,
  firstBuySol: 0.08,
  stopRatio: 0.82,
  trailArmRatio: 1.08,
  trailGiveback: 0.12,
  fadeNetSol: -0.5,
  softHoldSlots: 2000,
  hardHoldSlots: 5000,
  cooldownSlots: 600,
  maxEntriesPerMint: 1,
  buySlippageBps: 1500,
  probeSol: 0.02,
  targetCoins: 22,
};

const SOL = 1_000_000_000n;
const solToLamports = (sol: number): bigint => BigInt(Math.round(sol * 1e9));

interface TapeTrade {
  slot: number;
  /** Signed SOL flow: buys positive, sells negative. */
  flow: number;
  buyer: string | null;
  price: number;
}

interface CurveMemory {
  createdSlot: number | null;
  creator: string | null;
  creatorSoldSlot: number;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  selling: boolean;
}

interface WindowStats {
  netSol: number;
  buySol: number;
  buys: number;
  buyers: number;
  maxBuyerShare: number;
  priceUp: number;
  nearHigh: number;
  price: number;
}

export function createBot(p: Params = DEFAULT_PARAMS): Bot {
  const memory = new Map<Pubkey, CurveMemory>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, 'buying' | 'selling'>();
  const roundTripCoins = new Set<Pubkey>();
  const boughtCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;

  const memoryOf = (mint: Pubkey): CurveMemory => {
    let m = memory.get(mint);
    if (m === undefined) {
      m = { createdSlot: null, creator: null, creatorSoldSlot: -1, trades: [], entries: 0, lastExitSlot: -1e12 };
      memory.set(mint, m);
    }
    return m;
  };

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  /** Gross sell value of the held tokens at current reserves, over cost. */
  const valueRatio = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const c = state.curves.get(mint);
    if (pos === undefined || c === undefined || pos.cost_lamports === 0n) return 1;
    const tokens = Number(pos.token_amount);
    const vt = Number(c.virtual_token_reserves);
    const vq = Number(c.virtual_quote_reserves);
    if (vt <= 0) return 1;
    const gross = (tokens * vq) / (vt + tokens);
    return gross / Number(pos.cost_lamports);
  };

  const windowStats = (m: CurveMemory, slot: number, price: number): WindowStats | null => {
    const from = slot - p.windowSlots;
    let net = 0;
    let buySol = 0;
    let buys = 0;
    let high = 0;
    let firstPrice = 0;
    const perBuyer = new Map<string, number>();
    for (const t of m.trades) {
      if (t.slot < from) continue;
      if (firstPrice === 0) firstPrice = t.price;
      if (t.price > high) high = t.price;
      net += t.flow;
      if (t.flow > 0) {
        buys += 1;
        buySol += t.flow;
        if (t.buyer !== null) perBuyer.set(t.buyer, (perBuyer.get(t.buyer) ?? 0) + t.flow);
      }
    }
    if (buys === 0 || firstPrice === 0 || high === 0) return null;
    let biggest = 0;
    for (const v of perBuyer.values()) if (v > biggest) biggest = v;
    return {
      netSol: net,
      buySol,
      buys,
      buyers: perBuyer.size,
      maxBuyerShare: buySol > 0 ? biggest / buySol : 1,
      priceUp: price / firstPrice - 1,
      nearHigh: price / high,
      price,
    };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const caps = state.hello.caps;
      const txFee = state.txFeeLamports();
      const orders: OrderInput[] = [];
      let freeCash = state.freeCashLamports();
      let committed = state.committedPositionCount();

      // Fold this batch into the tapes and the guardrail counters.
      for (const e of batch.events) {
        if (e.block_time !== null && firstBlockTime === null) firstBlockTime = e.block_time;
        const m = memoryOf(e.mint);
        if (e.event === 'CreateEvent') {
          m.createdSlot = e.slot;
          m.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          if (!e.is_buy && m.creator !== null && e.user === m.creator) m.creatorSoldSlot = e.slot;
          const vt = Number(BigInt(e.virtual_token_reserves));
          const vq = Number(BigInt(e.virtual_quote_reserves));
          const flow = Number(BigInt(e.sol_amount)) / 1e9;
          m.trades.push({
            slot: e.slot,
            flow: e.is_buy ? flow : -flow,
            buyer: e.is_buy ? e.user : null,
            price: vt > 0 ? vq / vt : 0,
          });
          const cutoff = slot - p.windowSlots * 4;
          while (m.trades.length > 0 && m.trades[0].slot < cutoff) m.trades.shift();
        }
      }
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy' && BigInt(f.quote_lamports) >= SOL / 100n) boughtCoins.add(f.mint);
        if (f.side === 'sell' && boughtCoins.has(f.mint)) roundTripCoins.add(f.mint);
      }
      // A probe whose buy landed is sold straight back; one whose sell landed is done.
      for (const [mint, stage] of [...probes]) {
        if (stage === 'buying' && state.positions.has(mint)) probes.set(mint, 'selling');
        else if (stage === 'selling' && !state.positions.has(mint)) probes.delete(mint);
        else if (stage === 'buying' && !state.positions.has(mint)
          && ![...state.pending.values()].some((o) => o.order.mint === mint)) probes.delete(mint);
      }
      // Drop held records the account no longer shows (completed / flattened / sold).
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)
          && ![...state.pending.values()].some((o) => o.order.mint === mint)) {
          held.delete(mint);
          memoryOf(mint).lastExitSlot = slot;
        }
      }

      const room = (): boolean => orders.length < caps.max_orders_per_batch;
      const tryBuy = (mint: Pubkey, wantLamports: bigint): bigint => {
        if (!room()) return 0n;
        const cap = state.maxBuyLamports(mint);
        const amount = wantLamports < cap ? wantLamports : cap;
        if (amount < SOL / 50n) return 0n; // below 0.02 SOL the fees eat the point
        if (freeCash < amount + txFee) return 0n;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        freeCash -= amount + txFee;
        return amount;
      };
      const trySellAll = (mint: Pubkey): boolean => {
        if (!room()) return false;
        const pos = state.positions.get(mint);
        if (pos === undefined || pos.token_amount === 0n) return false;
        if ([...state.pending.values()].some((o) => o.order.mint === mint && o.order.side === 'sell')) return false;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        freeCash -= txFee;
        return true;
      };

      // 1) Probe exits first: they are pure guardrail, never a view.
      for (const [mint, stage] of probes) {
        if (stage === 'selling') trySellAll(mint);
      }

      // 2) Exits on real positions.
      for (const [mint, h] of held) {
        if (probes.has(mint) || !state.positions.has(mint) || h.selling) continue;
        const ratio = valueRatio(state, mint);
        if (ratio > h.peakRatio) h.peakRatio = ratio;
        const age = slot - h.entrySlot;
        const m = memoryOf(mint);
        const stats = windowStats(m, slot, priceOf(state, mint));
        const faded = stats !== null && stats.netSol <= p.fadeNetSol && ratio < 1;
        const creatorDumped = m.creatorSoldSlot >= h.entrySlot;
        const trailed = h.peakRatio >= p.trailArmRatio && ratio <= h.peakRatio * (1 - p.trailGiveback);
        if (ratio <= p.stopRatio || trailed || faded || creatorDumped
          || (age >= p.softHoldSlots && ratio < 1.05) || age >= p.hardHoldSlots) {
          if (trySellAll(mint)) h.selling = true;
        }
      }

      // 3) Fresh entries: score every curve touched by this batch, take the best.
      if (committed < caps.max_open_positions) {
        const touched = new Set<Pubkey>();
        for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);
        const scored: { mint: Pubkey; score: number; price: number }[] = [];
        for (const mint of touched) {
          if (held.has(mint) || probes.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          const m = memoryOf(mint);
          if (curve === undefined || curve.complete || m.createdSlot === null) continue;
          if (slot - m.createdSlot < p.minAgeSlots) continue;
          if (m.entries >= p.maxEntriesPerMint) continue;
          if (slot - m.lastExitSlot < p.cooldownSlots) continue;
          if (m.creatorSoldSlot >= 0 && slot - m.creatorSoldSlot < p.windowSlots * 4) continue;
          const reserveSol = Number(curve.real_quote_reserves) / 1e9;
          if (reserveSol < p.minReserveSol || reserveSol > p.maxReserveSol) continue;
          const price = priceOf(state, mint);
          const stats = windowStats(m, slot, price);
          if (stats === null) continue;
          if (stats.netSol < p.minNetSol || stats.buys < p.minBuys || stats.buyers < p.minBuyers) continue;
          if (stats.maxBuyerShare > p.maxBuyerShare) continue;
          if (stats.priceUp < p.minPriceUp || stats.priceUp > p.maxPriceUp) continue;
          if (stats.nearHigh < p.nearHigh) continue;
          const score = stats.netSol * Math.min(stats.buyers, 10) * stats.nearHigh;
          scored.push({ mint, score, price });
        }
        scored.sort((a, b) => b.score - a.score);
        for (const c of scored) {
          if (committed >= caps.max_open_positions || !room()) break;
          const sent = tryBuy(c.mint, solToLamports(p.firstBuySol));
          if (sent === 0n) continue;
          held.set(c.mint, { entrySlot: slot, peakRatio: 1, selling: false });
          memoryOf(c.mint).entries += 1;
          committed += 1;
        }
      }

      // 4) Guardrail pace probe, only if the coin count is behind schedule and
      //    a position slot can be spared (never the last one).
      const nowTime = batch.events.find((e) => e.block_time !== null)?.block_time ?? null;
      if (firstBlockTime !== null && nowTime !== null
        && committed < caps.max_open_positions - 1 && probes.size === 0 && room()) {
        const elapsed = nowTime - firstBlockTime;
        const desired = Math.min(p.targetCoins, Math.floor((elapsed / 18_000) * p.targetCoins) + 2);
        if (roundTripCoins.size + held.size < desired) {
          let best: Pubkey | null = null;
          let bestReserve = 0n;
          for (const [mint, curve] of state.curves) {
            if (curve.complete || held.has(mint) || state.positions.has(mint)) continue;
            if (roundTripCoins.has(mint)) continue;
            if (curve.real_quote_reserves > bestReserve && curve.real_quote_reserves < solToLamports(200)) {
              best = mint;
              bestReserve = curve.real_quote_reserves;
            }
          }
          if (best !== null && tryBuy(best, solToLamports(p.probeSol)) > 0n) {
            probes.set(best, 'buying');
          }
        }
      }

      return orders;
    },
  };
}
