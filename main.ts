// Pump.fun paper-trading bot (agent-fun/replay/v2).
//
// Idea: follow confirmed buy flow on young bonding curves, size by liquidity,
// and leave fast when the flow or the price turns. Every decision is a pure
// function of the hello/batch stream: no clock, no randomness, no network,
// so the two grading executions produce identical orders.
//
// Risk controls, in one place:
//   * at most the harness position cap, and never more than 5 concurrent
//   * each buy is capped by the per-order reserve cap, free cash, and a
//     fixed SOL ceiling; coins below a liquidity floor are skipped
//   * hard stop-loss, take-profit, trailing stop, time stop, creator-sell
//     exit, reserve-collapse exit and sell-flow exit
//   * a mint that was exited goes on cooldown; fresh mints are preferred
//     until enough distinct coins have been round-tripped

type U64 = string;

interface TradeEvent {
  event: 'TradeEvent';
  mint: string;
  slot: number;
  sol_amount: U64;
  quote_amount?: U64;
  is_buy: boolean;
  user: string;
  creator?: string;
  virtual_quote_reserves: U64;
  virtual_token_reserves: U64;
  real_quote_reserves: U64;
  real_token_reserves: U64;
}

interface CreateEvent {
  event: 'CreateEvent';
  mint: string;
  slot: number;
  user: string;
  creator: string;
  virtual_quote_reserves: U64;
  virtual_token_reserves: U64;
  real_token_reserves: U64;
}

interface CompleteEvent {
  event: 'CompleteEvent';
  mint: string;
  slot: number;
}

type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

interface Fill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
}

interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: {
    cash_lamports: U64;
    positions: { mint: string; token_amount: U64; cost_lamports: U64 }[];
  };
}

interface Hello {
  type: 'hello';
  protocol: string;
  seed: U64;
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
  };
  latency_slots: number;
  fees: { base_fee_lamports: U64; priority_fee_lamports: U64 };
}

type Order =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

const SOL = 1_000_000_000;

// ---- strategy parameters (tuned on the dev window, kept round on purpose) ----
const P = {
  minRealSol: 0.5, // early curves: traction shown, price not yet run away
  maxRealSol: 6,
  maxAgeSlots: 700, // only fresh launches, seen from their CreateEvent
  minTrades: 3,
  flowWindowSlots: 400,
  minBuyVolSol: 0.2,
  minBuyShare: 0.6,
  minDistinctBuyers: 3,
  minMomentum: 0.0,
  maxMomentum: 0.7,
  maxBuySol: 0.06,
  minBuySol: 0.011,
  buySlippageBps: 800,
  sellSlippageBps: 2000,
  stopLoss: -0.12,
  takeProfit: 0.25, // scalp the first pop, do not marry a memecoin
  trailArm: 0.12,
  trailGiveBack: 0.07,
  softTimeStopSlots: 400,
  hardTimeStopSlots: 1500,
  cooldownSlots: 2400,
  freshMintTarget: 26, // distinct round trips wanted, guardrail is 20
};

// Fail loudly at startup rather than trade on a broken parameter set:
// the exits must bracket zero and the entry band must be non-empty.
if (!(P.stopLoss < 0 && P.takeProfit > 0 && P.trailArm > 0)) {
  throw new Error('exit parameters must bracket zero');
}
if (!(P.minRealSol < P.maxRealSol && P.minMomentum < P.maxMomentum)) {
  throw new Error('entry band is empty');
}
if (!(P.minBuySol >= 0.011 && P.maxBuySol > P.minBuySol)) {
  throw new Error('order size band must clear the 0.01 SOL round-trip floor');
}

interface FlowTrade {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface Curve {
  mint: string;
  createdSlot: number | null;
  creator: string | null;
  virtualQuote: number; // lamports, as float (reserves fit safely)
  virtualToken: number;
  realQuote: number;
  trades: number;
  lastTradeSlot: number;
  complete: boolean;
  creatorSold: boolean;
  flow: FlowTrade[];
  priceHist: { slot: number; price: number }[];
  peakRealQuote: number;
}

interface HeldInfo {
  entrySlot: number;
  peakPnl: number;
  peakRealQuote: number;
}

const curves = new Map<string, Curve>();
const heldInfo = new Map<string, HeldInfo>();
const pendingBuys = new Map<string, number>(); // mint -> decided slot
const pendingSells = new Set<string>();
const cooldownUntil = new Map<string, number>();
const tradedMints = new Set<string>();
let hello: Hello | null = null;
let orderSeq = 0;
let cashLamports = 0n;

function priceOf(c: Curve): number {
  return c.virtualToken > 0 ? c.virtualQuote / c.virtualToken : 0;
}

function getCurve(mint: string): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: null,
      creator: null,
      virtualQuote: 0,
      virtualToken: 0,
      realQuote: 0,
      trades: 0,
      lastTradeSlot: -1,
      complete: false,
      creatorSold: false,
      flow: [],
      priceHist: [],
      peakRealQuote: 0,
    };
    curves.set(mint, c);
  }
  return c;
}

function notePrice(c: Curve, slot: number): void {
  const price = priceOf(c);
  if (price <= 0) return;
  const last = c.priceHist[c.priceHist.length - 1];
  if (!last || slot - last.slot >= 25) {
    c.priceHist.push({ slot, price });
    if (c.priceHist.length > 240) c.priceHist.splice(0, c.priceHist.length - 240);
  } else {
    last.price = price;
  }
}

function applyEvent(e: ChainEvent): void {
  const c = getCurve(e.mint);
  if (e.event === 'CreateEvent') {
    c.createdSlot = e.slot;
    c.creator = e.creator || e.user;
    c.virtualQuote = Number(e.virtual_quote_reserves);
    c.virtualToken = Number(e.virtual_token_reserves);
    c.realQuote = 0;
    notePrice(c, e.slot);
  } else if (e.event === 'TradeEvent') {
    c.virtualQuote = Number(e.virtual_quote_reserves);
    c.virtualToken = Number(e.virtual_token_reserves);
    c.realQuote = Number(e.real_quote_reserves);
    c.trades += 1;
    c.lastTradeSlot = e.slot;
    if (c.realQuote > c.peakRealQuote) c.peakRealQuote = c.realQuote;
    const sol = Number(e.quote_amount ?? e.sol_amount) / SOL;
    c.flow.push({ slot: e.slot, sol, isBuy: e.is_buy, user: e.user });
    if (c.flow.length > 160) c.flow.splice(0, c.flow.length - 160);
    if (!e.is_buy && c.creator && e.user === c.creator) c.creatorSold = true;
    notePrice(c, e.slot);
  } else {
    c.complete = true;
  }
}

interface FlowStats {
  buyVol: number;
  sellVol: number;
  buyers: number;
  biggestSell: number;
  biggestBuy: number;
}

function flowStats(c: Curve, slot: number, window: number): FlowStats {
  let buyVol = 0;
  let sellVol = 0;
  let biggestSell = 0;
  let biggestBuy = 0;
  const buyers = new Set<string>();
  for (let i = c.flow.length - 1; i >= 0; i--) {
    const t = c.flow[i];
    if (slot - t.slot > window) break;
    if (t.isBuy) {
      buyVol += t.sol;
      buyers.add(t.user);
      if (t.sol > biggestBuy) biggestBuy = t.sol;
    } else {
      sellVol += t.sol;
      if (t.sol > biggestSell) biggestSell = t.sol;
    }
  }
  return { buyVol, sellVol, buyers: buyers.size, biggestSell, biggestBuy };
}

function momentum(c: Curve, slot: number): number | null {
  const now = priceOf(c);
  if (now <= 0 || c.priceHist.length < 2) return null;
  // oldest price at least ~300 slots back, else the oldest we have
  let ref = c.priceHist[0];
  for (const h of c.priceHist) {
    if (slot - h.slot >= 300) ref = h;
    else break;
  }
  if (ref.price <= 0 || ref.slot === slot) return null;
  return now / ref.price - 1;
}

function entryScore(c: Curve, slot: number): number | null {
  if (c.complete || c.creatorSold) return null;
  const realSol = c.realQuote / SOL;
  if (realSol < P.minRealSol || realSol > P.maxRealSol) return null;
  if (c.createdSlot === null || slot - c.createdSlot > P.maxAgeSlots) return null;
  if (c.trades < P.minTrades) return null;
  if (slot - c.lastTradeSlot > 120) return null; // flow must be current
  const f = flowStats(c, slot, P.flowWindowSlots);
  if (f.buyVol < P.minBuyVolSol) return null;
  const share = f.buyVol / Math.max(1e-9, f.buyVol + f.sellVol);
  if (share < P.minBuyShare) return null;
  if (f.buyers < P.minDistinctBuyers) return null;
  if (f.biggestSell > 0.45 * f.buyVol) return null; // one whale leaving
  if (f.biggestBuy > 0.3 * f.buyVol) return null; // one wallet painting the tape
  const mom = momentum(c, slot);
  if (mom === null || mom < P.minMomentum || mom > P.maxMomentum) return null;
  // Score: flow strength and breadth, momentum in a sane band, and a
  // preference for mid-liquidity curves where size is possible but the
  // move is not already over.
  const liquidityFit = 1 - Math.min(1, Math.abs(Math.log(realSol / 12)) / 2.2);
  return (
    Math.log1p(f.buyVol) * 1.4 +
    share * 2.0 +
    Math.min(f.buyers, 20) * 0.06 +
    Math.min(mom, 0.6) * 1.5 +
    liquidityFit * 0.8
  );
}

function decide(batch: Batch): Order[] {
  const slot = batch.slot;
  const orders: Order[] = [];
  const positions = new Map(
    batch.account.positions
      .filter((p) => BigInt(p.token_amount) > 0n)
      .map((p) => [p.mint, p] as const),
  );

  // forget pending orders the harness has resolved
  for (const f of batch.fills) {
    if (f.side === 'buy') pendingBuys.delete(f.mint);
    else pendingSells.delete(f.mint);
    if (f.status === 'filled' && f.side === 'buy') tradedMints.add(f.mint);
  }
  // stale pendings (should not happen) must not block a mint forever
  for (const [mint, decided] of pendingBuys) {
    if (slot - decided > 200) pendingBuys.delete(mint);
  }

  // ---- exits first: freeing a slot and cutting a loser both matter ----
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    if (!c || pendingSells.has(mint)) continue;
    let info = heldInfo.get(mint);
    if (!info) {
      info = { entrySlot: slot, peakPnl: 0, peakRealQuote: c.realQuote };
      heldInfo.set(mint, info);
    }
    const cost = Number(pos.cost_lamports);
    const value = Number(pos.token_amount) * priceOf(c);
    const pnl = cost > 0 ? value / cost - 1 : 0;
    if (pnl > info.peakPnl) info.peakPnl = pnl;
    if (c.realQuote > info.peakRealQuote) info.peakRealQuote = c.realQuote;
    const held = slot - info.entrySlot;
    const f = flowStats(c, slot, 200);
    const reserveCollapse =
      info.peakRealQuote > 0 && c.realQuote < 0.72 * info.peakRealQuote;
    const sellFlow = f.sellVol > 0.5 && f.sellVol > 1.8 * Math.max(f.buyVol, 0.01);
    const shouldExit =
      c.complete ||
      c.creatorSold ||
      pnl <= P.stopLoss ||
      pnl >= P.takeProfit ||
      (info.peakPnl >= P.trailArm && pnl <= info.peakPnl - P.trailGiveBack) ||
      (held > P.softTimeStopSlots && pnl < 0.1) ||
      held > P.hardTimeStopSlots ||
      reserveCollapse ||
      (sellFlow && pnl < 0.2);
    if (shouldExit) {
      orders.push({
        side: 'sell',
        client_id: `s${++orderSeq}`,
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: P.sellSlippageBps,
      });
      pendingSells.add(mint);
      cooldownUntil.set(mint, slot + P.cooldownSlots);
      heldInfo.delete(mint);
    }
  }

  // ---- entries ----
  const maxPositions = Math.min(5, hello?.caps.max_open_positions ?? 5);
  const committed = new Set<string>([...positions.keys(), ...pendingBuys.keys()]);
  // positions we just decided to sell still occupy a slot until they fill
  let freeSlots = maxPositions - committed.size;
  if (freeSlots <= 0) return orders;

  const txFee = hello
    ? Number(BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports))
    : 105_000;
  let freeCash = Number(cashLamports);
  for (const mint of pendingBuys.keys()) void mint;
  freeCash -= pendingBuys.size * (P.maxBuySol * SOL + txFee);

  const candidates: { c: Curve; score: number }[] = [];
  for (const c of curves.values()) {
    if (committed.has(c.mint)) continue;
    if ((cooldownUntil.get(c.mint) ?? 0) > slot) continue;
    const score = entryScore(c, slot);
    if (score !== null) candidates.push({ c, score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));

  const wantFresh = tradedMints.size < P.freshMintTarget;
  const ordered = wantFresh
    ? [
        ...candidates.filter((x) => !tradedMints.has(x.c.mint)),
        ...candidates.filter((x) => tradedMints.has(x.c.mint)),
      ]
    : candidates;

  const capBps = hello?.caps.max_order_bps_of_real_reserve ?? 100;
  let buysThisBatch = 0;
  for (const { c } of ordered) {
    if (freeSlots <= 0 || buysThisBatch >= 2) break;
    const sizeCap = (c.realQuote * capBps) / 10_000;
    const size = Math.min(P.maxBuySol * SOL, sizeCap * 0.92, freeCash * 0.3);
    if (size < P.minBuySol * SOL) continue;
    const lamports = Math.floor(size);
    orders.push({
      side: 'buy',
      client_id: `b${++orderSeq}`,
      mint: c.mint,
      quote_lamports: String(lamports),
      max_slippage_bps: P.buySlippageBps,
    });
    pendingBuys.set(c.mint, slot);
    freeCash -= lamports + txFee;
    freeSlots -= 1;
    buysThisBatch += 1;
  }
  return orders;
}

async function main(): Promise<void> {
  let buf = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    buf += chunk as string;
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\n');
      if (!line) continue;
      const msg = JSON.parse(line) as { type: string };
      if (msg.type === 'hello') {
        hello = msg as unknown as Hello;
        cashLamports = BigInt(hello.capital.lamports);
      } else if (msg.type === 'batch') {
        const batch = msg as unknown as Batch;
        cashLamports = BigInt(batch.account.cash_lamports);
        for (const m of batch.marks) {
          const c = getCurve(m.mint);
          c.virtualQuote = Number(m.virtual_quote_reserves);
          c.virtualToken = Number(m.virtual_token_reserves);
          c.realQuote = Number(m.real_quote_reserves);
          notePrice(c, m.slot);
        }
        for (const e of batch.events) applyEvent(e);
        const orders = decide(batch);
        const maxOrders = hello?.caps.max_orders_per_batch ?? 16;
        process.stdout.write(
          JSON.stringify({ type: 'reply', seq: batch.seq, orders: orders.slice(0, maxOrders) }) + '\n',
        );
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
