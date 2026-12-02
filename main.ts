// Drift Rider: a tokenized-stock trading bot for the stocks-race-24h-20261202-0400
// competition (protocol agent-fun/bars-replay/v1, harness kind bars-replay/v1).
//
// How it works, in one paragraph: the hello message gives the universe (NVDAX,
// QQQX, SPYX, TSLAX), $1,000 of paper capital and the caps; every batch then
// carries the bars that closed at that minute, the fills of the previous batch's
// orders and the account, and this bot answers every batch with exactly one
// reply echoing its seq, carrying its buy/sell orders for that bar. Fills land
// at the next bar's open, a full round trip costs about 42 bps in fee, slippage
// and impact, so the bot trades rarely and only where the dev window showed an
// edge. The core is a dollar-cost-averaged long: $150 into each of the four
// assets on the first tradable batch, $75 more into each 120 bars later, held to
// the end (the dev window drifts up a little and buy-and-hold alone nets about
// +$2). On top of that, two small tactical legs, $75 at most, ride the only
// short-horizon edges the dev window showed: TSLAX mean-reverts after a sharp
// 1-minute drop (buy a 1-minute fall of 20 bps or more, exit on a 1.5% gain, a 1%
// loss, or after 30 bars) and NVDAX momentum continues after a sharp 1-minute
// jump (buy a 1-minute rise of 30 bps or more, exit on a 1% gain, a 1.5% loss, or
// after 60 bars). A 4% peak-equity circuit breaker flattens everything and
// stops trading, so a down day cannot bleed the account. No tactical leg opens
// in the last 40 bars, so nothing is left holding a 1-bar trade into the final
// flatten. Everything is deterministic: closes are compared as bigints, there
// is no wall clock, no network and no randomness.
//
// The entrypoint main.ts is written by the agent in this session; the wire is
// the kit SDK shim under vendor/ (a byte-for-byte copy, excluded from
// authorship counts).

import { BPS, runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// --- sizing (quote units: 1 USDC = 1_000_000) ---------------------------------
const CORE_FIRST = 150_000_000n; // $150 into each asset on the first tradable batch
const CORE_SECOND = 75_000_000n; // $75 more into each, DCA_BARS later
const DCA_BARS = 120;
const TAC_SIZE = 75_000_000n; // $75 at most per tactical leg
const MAX_SLIPPAGE_BPS = 200; // 2% past the latest close an order may fill at
const NO_TAC_AFTER = 1400; // no new tactical leg opens in the last 40 bars

// --- tactical legs -------------------------------------------------------------
// TSLAX dip: a sharp 1-minute fall mean-reverts over the next 15-30 bars.
const DIP_SYMBOL = 'TSLAX';
const DIP_TH_BP = -200n; // enter when the 1-minute return is below -20.0 bps (tenths)
const DIP_HOLD_BARS = 30;
const DIP_TP_BP = 150n; // +1.5%: dip legs are given room to run past 1%
const DIP_SL_BP = -100n; // -1%
// NVDAX momentum: a sharp 1-minute jump keeps running over the next hour.
const MOM_SYMBOL = 'NVDAX';
const MOM_TH_BP = 300n; // enter when the 1-minute return is above +30.0 bps (tenths)
const MOM_HOLD_BARS = 60;
const MOM_TP_BP = 100n;
const MOM_SL_BP = -150n; // -1.5%: momentum legs are not stopped out by 1% noise

// --- risk -----------------------------------------------------------------------
const BREAKER_BP = 400n; // flatten everything and stop if equity falls 4% off its peak

interface TacLeg {
  symbol: string;
  qty: bigint;
  cost: bigint; // quote units spent (fee included)
  entrySeq: number;
}

interface PendingBuy {
  symbol: string;
  entrySeq: number;
}

const closes = new Map<string, (bigint | null)[]>();
const tac = new Map<string, TacLeg>();
const pendingBuys = new Map<string, PendingBuy>();
const pendingSells = new Map<string, string>(); // client_id -> symbol
let nextId = 1;
let peakEquity = 0n;
let stopped = false;
let coreBought = false;
let dcaBought = false;
let firstTradableSeq = 0;

function id(prefix: string): string {
  return `${prefix}${nextId++}`;
}

/** The 1-minute return of a symbol ending at batch `seq`, in tenths of a bp
 *  (bigint). Tenths, not whole bps: a whole-bp truncation would turn a +30.8 bp
 *  jump into +30 bp and miss a strict `>` threshold on that very bar. */
function oneMinReturnTenthBp(symbol: string, seq: number): bigint | null {
  const hist = closes.get(symbol);
  if (hist === undefined) return null;
  const now = hist[seq];
  const prev = seq > 0 ? hist[seq - 1] : null;
  if (now === null || now === undefined || prev === null || prev === undefined || prev === 0n) return null;
  return ((now - prev) * 100_000n) / prev;
}

/** The gain of a tactical leg at the latest close, in whole bps. */
function legGainBp(state: BarsState, leg: TacLeg): bigint | null {
  if (leg.cost === 0n) return null;
  const value = state.value(leg.symbol, leg.qty);
  return ((value - leg.cost) * 10_000n) / leg.cost;
}

function legParams(symbol: string): { hold: number; tp: bigint; sl: bigint } {
  return symbol === DIP_SYMBOL
    ? { hold: DIP_HOLD_BARS, tp: DIP_TP_BP, sl: DIP_SL_BP }
    : { hold: MOM_HOLD_BARS, tp: MOM_TP_BP, sl: MOM_SL_BP };
}

await runBars({
  onHello(state) {
    firstTradableSeq = state.warmupBars;
    peakEquity = BigInt(state.hello.capital.quote_units);
  },

  onBatch(state, batch: Batch): OrderInput[] {
    // 1. Fold in the fills of the orders this bot sent on the previous batch.
    //    A filled tactical buy opens a leg at its real filled qty and cost; a
    //    filled tactical sell closes it. A rejected order leaves no leg behind.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        pendingBuys.delete(fill.client_id);
        pendingSells.delete(fill.client_id);
        continue;
      }
      const buy = pendingBuys.get(fill.client_id);
      if (buy !== undefined) {
        pendingBuys.delete(fill.client_id);
        tac.set(buy.symbol, {
          symbol: buy.symbol,
          qty: BigInt(fill.qty),
          cost: BigInt(fill.notional_quote_units),
          entrySeq: buy.entrySeq,
        });
        continue;
      }
      const sold = pendingSells.get(fill.client_id);
      if (sold !== undefined) {
        pendingSells.delete(fill.client_id);
        tac.delete(sold);
      }
    }

    // 2. Record this batch's closes (a symbol with no bar keeps its last close).
    for (const { symbol } of state.hello.symbols) {
      const hist = closes.get(symbol) ?? [];
      hist.push(state.close(symbol));
      closes.set(symbol, hist);
    }

    if (state.warmingUp) return [];
    if (state.equity > peakEquity) peakEquity = state.equity;

    const orders: OrderInput[] = [];
    let replyCash = state.cash;

    // 3. Circuit breaker: equity 4% off its peak flattens everything and the
    //    bot stops for the rest of the window. Sells are re-sent while any
    //    position remains, so a rejected flatten is retried on the next bar.
    if (!stopped && peakEquity > 0n && (peakEquity - state.equity) * 10_000n >= BREAKER_BP * peakEquity) {
      stopped = true;
    }
    if (stopped) {
      for (const [symbol, held] of state.positions) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id('x') });
      }
      return orders;
    }

    // 4. Core: dollar-cost-averaged long. First tranche on the first tradable
    //    batch, second tranche DCA_BARS bars later.
    if (!coreBought) {
      coreBought = true;
      for (const { symbol } of state.hello.symbols) {
        if (replyCash < CORE_FIRST) break;
        orders.push({ side: 'buy', symbol, notional_quote_units: CORE_FIRST, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id('c') });
        replyCash -= CORE_FIRST;
      }
      return orders;
    }
    if (!dcaBought && batch.seq >= firstTradableSeq + DCA_BARS) {
      dcaBought = true;
      for (const { symbol } of state.hello.symbols) {
        if (replyCash < CORE_SECOND) break;
        orders.push({ side: 'buy', symbol, notional_quote_units: CORE_SECOND, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id('c') });
        replyCash -= CORE_SECOND;
      }
      return orders;
    }

    // 5. Tactical exits: take profit, stop loss, or the hold expires. A leg
    //    whose sell was rejected stays open and is retried on the next bar.
    for (const [symbol, leg] of tac) {
      const gain = legGainBp(state, leg);
      if (gain === null) continue;
      const { hold, tp, sl } = legParams(symbol);
      if (batch.seq - leg.entrySeq >= hold || gain >= tp || gain <= sl) {
        const clientId = id('s');
        pendingSells.set(clientId, symbol);
        orders.push({ side: 'sell', symbol, qty: leg.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
      }
    }

    // 6. Tactical entries: one leg per symbol at most, only while cash remains
    //    and the window is not nearly over. The buys of one reply share the
    //    cash on hand, so the second leg never over-spends the first.
    if (batch.seq < NO_TAC_AFTER) {
      const dipRet = oneMinReturnTenthBp(DIP_SYMBOL, batch.seq);
      if (
        dipRet !== null && dipRet < DIP_TH_BP &&
        !tac.has(DIP_SYMBOL) && ![...pendingBuys.values()].some((p) => p.symbol === DIP_SYMBOL)
      ) {
        const stake = replyCash < TAC_SIZE ? replyCash : TAC_SIZE;
        if (stake >= BigInt(state.hello.fees.min_notional_quote_units)) {
          const clientId = id('t');
          pendingBuys.set(clientId, { symbol: DIP_SYMBOL, entrySeq: batch.seq });
          orders.push({ side: 'buy', symbol: DIP_SYMBOL, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
          replyCash -= stake;
        }
      }
      const momRet = oneMinReturnTenthBp(MOM_SYMBOL, batch.seq);
      if (
        momRet !== null && momRet > MOM_TH_BP &&
        !tac.has(MOM_SYMBOL) && ![...pendingBuys.values()].some((p) => p.symbol === MOM_SYMBOL)
      ) {
        const stake = replyCash < TAC_SIZE ? replyCash : TAC_SIZE;
        if (stake >= BigInt(state.hello.fees.min_notional_quote_units)) {
          const clientId = id('t');
          pendingBuys.set(clientId, { symbol: MOM_SYMBOL, entrySeq: batch.seq });
          orders.push({ side: 'buy', symbol: MOM_SYMBOL, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
          replyCash -= stake;
        }
      }
    }

    return orders;
  },
});
