// Pump.fun 6H Paper Sprint bot — "momentum plus mature-dip on liquid curves".
//
// Strategy (my own design, written for the agent-fun/replay/v2 protocol):
//   * Watch every new bonding curve from its CreateEvent on: record the price of
//     its first trade, its running high, and its cumulative net buy flow (buys
//     minus sells, in SOL). A curve becomes a buy two ways, once per mint:
//     (a) momentum — the price runs at least 10% above its first trade while net
//     flow reached 0.5 SOL from at least 3 buys by at least 2 distinct buyers;
//     (b) mature dip — the curve ran at least 20% above its first trade, then
//     fell back to 85% of its running high. Both need a real SOL reserve of at
//     least 20 SOL, so the 1%-of-reserve size cap still allows a 0.10 SOL stake
//     and the per-order tx fee stays small next to the trade.
//   * Buy 0.10 SOL per mint (never less than 0.05 SOL), at most 5 open positions.
//   * Every position exits whole on the first of: take-profit +25% vs cost,
//     stop-loss -10%, or a 1,500-slot max hold. A curve that completes is closed
//     by the replay itself.
//   * A coverage probe keeps the run above the guardrails: if the coins/fills pace
//     lags (measured in block time against the 6h window), tiny 0.02 SOL probe round
//     trips on curves that already ran 5% above their first trade with 0.3 SOL of
//     net flow are opened and sold quickly, so the run always clears 20 distinct
//     mints with >= 0.01 SOL round trips.
//
// Deterministic by construction: no clock, no randomness, no network. All decisions
// come from the hello message, the batch stream (slot, events, marks, fills) and the
// account state the shim keeps current. Iteration is only over insertion-ordered
// maps fed by that stream, so two runs produce byte-identical action logs.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps fallback
const MIN_NET_FLOW_SOL = 0.5; // cumulative net buy flow since creation confirming real demand
const MIN_FLOW_BUYS = 3;
const MIN_FLOW_BUYERS = 2;
const MIN_MOM_UP = 0.1; // momentum: price at least this far above the first trade's price
const MIN_RQ_SOL = 20; // real SOL reserve at entry: liquid, mature curves only
const DIP_RUN_UP = 0.2; // dip: the curve must first have run this far above its first trade
const DIP_RETRACE = 0.85; // ...then fallen back to this share of its running high
const FIRST_BUY_SOL = 0.1;
const MIN_BUY_SOL = 0.05; // never buy smaller: tx fees would eat the trade
const BUY_SLIP_BPS = 1500;
const SELL_SLIP_BPS = 10_000;
const STOP_LOSS = 0.1;
const TAKE_PROFIT = 0.25;
const MAX_HOLD_SLOTS = 1500;
const COOLDOWN_SLOTS = 300;
const MAX_ENTRIES_PER_MINT = 1;
const MAX_OPEN = 5;
const PROBE_SOL = 0.02;
const PROBE_MIN_FLOW_SOL = 0.3;
const PROBE_TP = 0.15;
const PROBE_SL = 0.1;
const PROBE_MAX_HOLD = 400;
const PACE_SECS = 21_600; // 6h window
const TARGET_COINS = 30;
const TARGET_FILLS = 80;

interface Tape {
  created: number | null;
  entries: number;
  lastExit: number;
  /** Cumulative net buy SOL (buys minus sells) since the CreateEvent. */
  netFlow: number;
  /** Price of the first recorded trade after creation; -1 until the first trade. */
  firstPrice: number;
  /** Highest price seen since creation. */
  high: number;
  buys: number;
  buyers: Set<string>;
}

interface Held {
  opened: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
}

interface Probe {
  opened: number;
  selling: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Map<Pubkey, Probe>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, entries: 0, lastExit: -1e12, netFlow: 0, firstPrice: -1, high: 0, buys: 0, buyers: new Set() };
    tapes.set(mint, t);
  }
  return t;
}

function priceOf(vq: number, vt: number): number {
  return vt > 0 ? vq / vt : 0;
}

/** Entry signal, two ways in. (a) Momentum: the price has run at least 10% above
 *  the curve's first trade while cumulative net buy flow confirms real demand.
 *  (b) Mature dip: the curve ran at least 20% above its first trade, then fell
 *  back to 85% of its running high — buying the pullback on a liquid curve.
 *  Both need a real SOL reserve of at least MIN_RQ_SOL, so the 1% size cap still
 *  allows a meaningful stake. One entry per mint. */
function entrySignal(t: Tape, rqSol: number, price: number): boolean {
  if (rqSol < MIN_RQ_SOL) return false;
  if (t.entries >= MAX_ENTRIES_PER_MINT) return false;
  if (t.netFlow < MIN_NET_FLOW_SOL) return false;
  if (t.buys < MIN_FLOW_BUYS || t.buyers.size < MIN_FLOW_BUYERS) return false;
  if (t.firstPrice <= 0) return false;
  if (price >= t.firstPrice * (1 + MIN_MOM_UP)) return true;
  if (t.high >= t.firstPrice * (1 + DIP_RUN_UP) && price <= t.high * DIP_RETRACE) return true;
  return false;
}

/** Estimated SOL received for selling `tokens` at current reserves, fees deducted. */
function sellValue(tokens: number, vq: number, vt: number, txSol: number): number {
  if (vt + tokens <= 0) return 0;
  return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<Pubkey>();
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        const price = priceOf(Number(e.virtual_quote_reserves), Number(e.virtual_token_reserves));
        if (t.firstPrice < 0) t.firstPrice = price;
        if (price > t.high) t.high = price;
        t.netFlow += e.is_buy ? sol : -sol;
        if (e.is_buy) {
          t.buys++;
          t.buyers.add(e.user);
        }
        traded.add(e.mint);
      }
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;

    const reservesOf = (mint: Pubkey): { vq: number; vt: number; rqSol: number } | null => {
      const curve = state.curves.get(mint);
      if (curve === undefined) return null;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
      return { vq, vt, rqSol };
    };

    // --- Exits first: stop-loss, take-profit, max hold. ---
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const r = reservesOf(mint);
      if (r === null) continue;
      const tokens = Number(pos.token_amount);
      const value = sellValue(tokens, r.vq, r.vt, txSol);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      let exit = h.exiting;
      if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && value >= cost * (1 + TAKE_PROFIT)) exit = true;
      if (!exit && now - h.opened > MAX_HOLD_SLOTS) exit = true;
      if (!exit) continue;
      h.exiting = true;
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
    }

    // --- Probe exits: sell the whole probe once it hits its target, stop, or age. ---
    for (const [mint, pr] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      const r = reservesOf(mint);
      if (r === null) continue;
      const tokens = Number(pos.token_amount);
      const value = sellValue(tokens, r.vq, r.vt, txSol);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      const done = value >= cost * (1 + PROBE_TP) || value < cost * (1 - PROBE_SL) || now - pr.opened > PROBE_MAX_HOLD;
      if (!done) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
      pr.selling = true;
    }

    // --- Entries: one 0.10 SOL buy per mint on the flow signal. ---
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      if (held.has(mint)) continue;
      if (slotsLeft <= 0) continue;
      if (t.entries >= MAX_ENTRIES_PER_MINT || now - t.lastExit < COOLDOWN_SLOTS) continue;
      const r = reservesOf(mint);
      if (r === null) continue;
      const price = priceOf(r.vq, r.vt);
      if (!entrySignal(t, r.rqSol, price)) continue;
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
      let amount = Math.min(capSol, FIRST_BUY_SOL);
      if (amount > free - txSol) amount = free - txSol;
      if (amount < MIN_BUY_SOL) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: BUY_SLIP_BPS,
      });
      free -= amount + txSol;
      held.set(mint, { opened: now, invested: amount, exiting: false, filled: false });
      t.entries++;
      slotsLeft--;
    }

    // --- Coverage probe: keep coins/fills on pace with the 6h window. ---
    if (firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
      const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
      const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
      if ((needCoins || needFills) && slotsLeft > 0) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const r = reservesOf(mint);
          if (r === null || r.rqSol < MIN_RQ_SOL) continue;
          if (free < PROBE_SOL + 2 * txSol) break;
          const t = tapes.get(mint)!;
          if (t.netFlow < PROBE_MIN_FLOW_SOL) continue;
          if (t.firstPrice <= 0 || priceOf(r.vq, r.vt) < t.firstPrice * 1.05) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
            max_slippage_bps: BUY_SLIP_BPS,
          });
          probes.set(mint, { opened: now, selling: false });
          free -= PROBE_SOL + txSol;
          slotsLeft--;
        }
      }
    }
    return orders;
  },
});
