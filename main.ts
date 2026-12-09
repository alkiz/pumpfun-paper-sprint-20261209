// Pump.fun 6H Paper Sprint bot.
//
// Dip-buying on curves that already proved demand: the size cap is 1% of a
// mint's real SOL reserve per batch, so young curves cannot take a meaningful
// order anyway. Chasing green candles on pump.fun means buying other people's
// exits, so we wait for a proven curve (large real reserve, many trades) to
// pull back hard from its peak, then buy only once sell flow exhausts and
// buyers step back in. Exits: take-profit, stop-loss, time stop, or renewed
// heavy selling. Fully deterministic: slots only, no clock, no randomness.
import { runBot, LAMPORTS_PER_SOL, type OrderInput } from "./vendor/makefun-bot.ts";

const SOL = Number(LAMPORTS_PER_SOL);

// ---- strategy constants (lamports / slots / ratios) ----
const MIN_REAL_SOL = 15; // real quote reserve: the curve proved real demand
const MIN_TRADES = 30; // and traded enough that the peak means something
const MAX_AGE_SLOTS = 9000; // ~60 min after create
const FLOW_WINDOW = 40; // slots of trade flow we judge stabilization on
const MIN_PULLBACK = 0.25; // price at least this far below its peak
const MAX_PULLBACK = 0.75; // deeper than this is usually a rug, not a dip
const MIN_NET_FLOW_SOL = 0.5; // buyers back in: net buy SOL inside the window
const MIN_BUY_SHARE = 0.55;
const ORDER_SOL = 0.15; // target order size, still capped by the 1%-of-reserve rule
const MIN_ORDER_SOL = 0.05;
const TAKE_PROFIT = 0.3;
const STOP_LOSS = -0.1;
const TIME_STOP_SLOTS = 450; // ~4 min max hold
const FLOW_EXIT_SOL = -2; // renewed heavy selling kills the position
const REENTRY_COOLDOWN = 300;
const MAX_ENTRIES_PER_MINT = 2;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 800;

interface FlowTick {
  slot: number;
  signedSol: number; // + buy, - sell
}

interface MintWatch {
  peakPrice: number;
  ticks: FlowTick[];
  entries: number;
  lastExitSlot: number;
  boughtSlot: number;
}

const watches = new Map<string, MintWatch>();

function watch(mint: string): MintWatch {
  let w = watches.get(mint);
  if (!w) {
    w = { peakPrice: 0, ticks: [], entries: 0, lastExitSlot: -1e9, boughtSlot: -1 };
    watches.set(mint, w);
  }
  return w;
}

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    const touched = new Set<string>();

    // Record this batch's flow and peaks before deciding anything.
    for (const e of batch.events) {
      if (e.event === "TradeEvent") {
        const w = watch(e.mint);
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        w.ticks.push({ slot: e.slot, signedSol: e.is_buy ? sol : -sol });
        const curve = state.curves.get(e.mint);
        if (curve) {
          const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (p > w.peakPrice) w.peakPrice = p;
        }
        touched.add(e.mint);
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === "sell") pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    const windowStats = (w: MintWatch) => {
      const from = slot - FLOW_WINDOW;
      while (w.ticks.length && w.ticks[0].slot < from) w.ticks.shift();
      let net = 0;
      let buy = 0;
      let sell = 0;
      for (const t of w.ticks) {
        net += t.signedSol;
        if (t.signedSol > 0) buy += t.signedSol;
        else sell -= t.signedSol;
      }
      return { net, buyShare: buy + sell > 0 ? buy / (buy + sell) : 0 };
    };

    // ---- exits first: freeing a slot matters more than a new entry ----
    for (const [mint, holding] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const w = watch(mint);
      if (w.boughtSlot < 0) w.boughtSlot = slot;
      // What a full sell would roughly return on the constant-product curve.
      const tokens = Number(holding.token_amount);
      const estOut =
        (tokens * Number(curve.virtual_quote_reserves)) / (Number(curve.virtual_token_reserves) + tokens);
      const pnl = estOut / Number(holding.cost_lamports) - 1;
      const held = slot - w.boughtSlot;
      const { net } = windowStats(w);
      const exit =
        pnl >= TAKE_PROFIT ||
        pnl <= STOP_LOSS ||
        held >= TIME_STOP_SLOTS ||
        (net <= FLOW_EXIT_SOL && pnl < 0.05);
      if (exit) {
        orders.push({
          side: "sell",
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        w.lastExitSlot = slot;
        w.boughtSlot = -1;
      }
    }

    // ---- entries ----
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0) {
      const candidates: { mint: string; score: number; size: bigint }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || curve.created_slot === null) continue;
        if (slot - curve.created_slot > MAX_AGE_SLOTS) continue;
        if (curve.trades < MIN_TRADES) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < MIN_REAL_SOL) continue;
        const w = watch(mint);
        if (w.entries >= MAX_ENTRIES_PER_MINT) continue;
        if (slot - w.lastExitSlot < REENTRY_COOLDOWN) continue;
        if (w.peakPrice <= 0) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const pullback = 1 - price / w.peakPrice;
        if (pullback < MIN_PULLBACK || pullback > MAX_PULLBACK) continue;
        const { net, buyShare } = windowStats(w);
        if (net < MIN_NET_FLOW_SOL || buyShare < MIN_BUY_SHARE) continue;
        const cap = state.maxBuyLamports(mint);
        const target = BigInt(Math.floor(ORDER_SOL * SOL));
        const size = cap * 9n / 10n < target ? cap * 9n / 10n : target;
        if (size < BigInt(Math.floor(MIN_ORDER_SOL * SOL))) continue;
        candidates.push({ mint, score: pullback * net, size });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let freeCash = state.freeCashLamports();
      for (const c of candidates) {
        if (slotsFree <= 0) break;
        if (c.size + state.txFeeLamports() > freeCash) continue;
        orders.push({ side: "buy", mint: c.mint, quote_lamports: c.size, max_slippage_bps: BUY_SLIPPAGE_BPS });
        const w = watch(c.mint);
        w.entries += 1;
        w.boughtSlot = slot;
        freeCash -= c.size + state.txFeeLamports();
        slotsFree -= 1;
      }
    }

    // Prune watches we will never trade again to bound memory.
    if (batch.seq % 2000 === 1999) {
      for (const [mint, w] of watches) {
        const curve = state.curves.get(mint);
        const dead =
          !state.positions.has(mint) &&
          (!curve || curve.complete || (curve.created_slot !== null && slot - curve.created_slot > MAX_AGE_SLOTS + REENTRY_COOLDOWN));
        if (dead) watches.delete(mint);
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
