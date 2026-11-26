// Pump.fun replay paper bot: early-momentum entries with hard risk exits.
//
// The bot reads the hello caps, then answers every batch with at most a few
// orders. It only buys young curves that already show real buying pressure,
// sizes each ticket under the per-slot reserve cap, and sells the whole
// position on a take-profit, a stop, a momentum fade, or a time limit.
// Everything is deterministic: no clock, no randomness, ties break on mint.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;
const MIN_TICKET = SOL / 100n; // 0.01 SOL: the smallest round trip that counts
const MAX_TICKET = (SOL * 12n) / 100n; // 0.12 SOL per entry
const SMALL_TICKET = (SOL * 4n) / 100n; // 0.04 SOL when equity is bruised
const MIN_REAL_RESERVE = (SOL * 12n) / 10n; // need 1.2 SOL real before buying
const CASH_BUFFER = (SOL * 3n) / 10n; // keep 0.3 SOL unspent
const MAX_AGE_SLOTS = 2500; // only young curves
const MAX_HOLD_SLOTS = 1200; // force an exit after this many slots
const COOLDOWN_SLOTS = 300; // wait this long before re-entering a mint
const MAX_ENTRIES_PER_MINT = 2;
const MAX_BUYS_PER_BATCH = 2;
const TAKE_PROFIT = 1.22; // sell when marked value is 22% over cost
const STOP_LOSS = 0.88; // sell when marked value is 12% under cost
const FADE_LEVEL = 0.97; // momentum fade exit band vs entry price

interface MintStats {
  firstSeenSlot: number;
  firstPrice: number;
  lastPrice: number;
  trades: number;
  buys: number;
  sells: number;
  flow: number[]; // signed quote flow of recent trades, newest last
  entries: number;
  lastExitSlot: number;
}

interface OpenTrade {
  entrySlot: number;
  entryPrice: number;
  partialDone: boolean;
}

const stats = new Map<string, MintStats>();
const open = new Map<string, OpenTrade>();
const tradedMints = new Set<string>();

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

function markedValue(state: BotState, mint: string): bigint {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || curve.virtual_token_reserves <= 0n) return 0n;
  return (pos.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
}

function recentFlow(s: MintStats): number {
  let sum = 0;
  for (const f of s.flow) sum += f;
  return sum;
}

function recentBuysLead(s: MintStats): boolean {
  let b = 0;
  let sell = 0;
  for (const f of s.flow) {
    if (f > 0) b += f;
    else sell -= f;
  }
  return b > sell;
}

function noteEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'TradeEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      let s = stats.get(e.mint);
      if (!s) {
        s = {
          firstSeenSlot: e.slot,
          firstPrice: p,
          lastPrice: p,
          trades: 0,
          buys: 0,
          sells: 0,
          flow: [],
          entries: 0,
          lastExitSlot: -1_000_000,
        };
        stats.set(e.mint, s);
      }
      s.lastPrice = p;
      s.trades += 1;
      const q = Number(BigInt(e.quote_amount)) / 1e9;
      if (e.is_buy) {
        s.buys += 1;
        s.flow.push(q);
      } else {
        s.sells += 1;
        s.flow.push(-q);
      }
      if (s.flow.length > 12) s.flow.shift();
    } else if (e.event === 'CreateEvent') {
      if (!stats.has(e.mint)) {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        stats.set(e.mint, {
          firstSeenSlot: e.slot,
          firstPrice: p,
          lastPrice: p,
          trades: 0,
          buys: 0,
          sells: 0,
          flow: [],
          entries: 0,
          lastExitSlot: -1_000_000,
        });
      }
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      const tokens = Number(BigInt(f.token_amount));
      const quote = Number(BigInt(f.quote_lamports));
      open.set(f.mint, {
        entrySlot: f.slot,
        entryPrice: tokens > 0 ? quote / tokens : 0,
        partialDone: false,
      });
      tradedMints.add(f.mint);
    } else {
      open.delete(f.mint);
      const s = stats.get(f.mint);
      if (s) s.lastExitSlot = f.slot;
    }
  }
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const trade = open.get(mint);
    const value = markedValue(state, mint);
    const cost = pos.cost_lamports;
    const held = trade ? batch.slot - trade.entrySlot : 0;
    const s = stats.get(mint);
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    let sell = false;
    if (cost > 0n && value >= (cost * 122n) / 100n) sell = true;
    if (cost > 0n && value <= (cost * 88n) / 100n) sell = true;
    // After banking half, protect the rest at breakeven instead of the stop.
    if (trade && trade.partialDone && cost > 0n && value <= cost) sell = true;
    if (held >= MAX_HOLD_SLOTS) sell = true;
    if (
      trade &&
      trade.entryPrice > 0 &&
      price > 0 &&
      price <= trade.entryPrice * FADE_LEVEL &&
      s &&
      !recentBuysLead(s)
    ) {
      sell = true;
    }
    if (sell) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 2500,
      });
    } else if (
      trade &&
      !trade.partialDone &&
      cost > 0n &&
      value >= (cost * 112n) / 100n &&
      pos.token_amount > 1n
    ) {
      // Bank half the position at +12%; the rest rides with a breakeven stop.
      trade.partialDone = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount / 2n,
        max_slippage_bps: 2500,
      });
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  fresh: boolean;
  ticket: bigint;
}

function entryCandidates(state: BotState, batch: Batch): Candidate[] {
  const out: Candidate[] = [];
  let equity = state.cash;
  for (const mint of state.positions.keys()) equity += markedValue(state, mint);
  const cap = equity < SOL * 8n ? SMALL_TICKET : MAX_TICKET;
  const free = state.freeCashLamports();
  for (const [mint, curve] of state.curves) {
    if (curve.complete) continue;
    if (state.positions.has(mint)) continue;
    const s = stats.get(mint);
    if (!s) continue;
    if (s.entries >= MAX_ENTRIES_PER_MINT) continue;
    if (batch.slot - s.lastExitSlot < COOLDOWN_SLOTS) continue;
    if (batch.slot - s.firstSeenSlot > MAX_AGE_SLOTS) continue;
    if (s.trades < 4 || s.buys < 3) continue;
    if (s.buys / Math.max(1, s.trades) < 0.6) continue;
    if (s.firstPrice <= 0 || s.lastPrice < s.firstPrice * 1.05) continue;
    if (recentFlow(s) <= 0) continue;
    if (curve.real_quote_reserves < MIN_REAL_RESERVE) continue;
    const maxBuy = state.maxBuyLamports(mint);
    if (maxBuy < MIN_TICKET) continue;
    let ticket = maxBuy < cap ? maxBuy : cap;
    const spendable = free - CASH_BUFFER;
    if (spendable < MIN_TICKET) continue;
    if (ticket > spendable) ticket = spendable;
    if (ticket < MIN_TICKET) continue;
    const momentum = s.lastPrice / s.firstPrice;
    const score = momentum + recentFlow(s) * 0.1 + s.buys * 0.01;
    out.push({ mint, score, fresh: !tradedMints.has(mint), ticket });
  }
  out.sort((a, b) => {
    if (a.fresh !== b.fresh) return a.fresh ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    return a.mint < b.mint ? -1 : 1;
  });
  return out;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    noteEvents(batch);
    const orders: OrderInput[] = [];
    const exits = exitOrders(state, batch);
    for (const o of exits) orders.push(o);
    const selling = new Set(exits.map((o) => o.mint));
    let room = state.hello.caps.max_open_positions - state.committedPositionCount();
    let buys = 0;
    for (const c of entryCandidates(state, batch)) {
      if (buys >= MAX_BUYS_PER_BATCH) break;
      if (room <= 0) break;
      if (selling.has(c.mint)) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const s = stats.get(c.mint);
      if (s) s.entries += 1;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: c.ticket,
        max_slippage_bps: 1000,
      });
      buys += 1;
      room -= 1;
    }
    return orders;
  },
});
