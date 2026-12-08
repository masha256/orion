import { USD_TOKEN } from '../../db/prices.js';
import type { Json } from '../../provenance/types.js';
import type { AdapterWarning, DailyPoint, PeriodicPayment, SourceContext, SourceValue } from '../types.js';
import { toFiniteNumber } from '../units.js';
import { number, text } from './chain.js';
import type { AdapterDef } from './registry.js';
import { burnsByDay, dailyMeanChainPrice, type SupplyReading } from './solana.js';

/**
 * Hyperliquid's info API (POST, one JSON request type per read), for HYPE. The Assistance Fund lives on HyperCore, which
 * no EVM RPC exposes, so the supply and the stake are read from the API: total supply (from the spot meta) less the fund and the dead
 * addresses (their clearinghouse balances), the sum of validator stake, and the staking reward rate the docs give as inversely proportional to the
 * square root of total stake ("at 400M total HYPE staked, the reward rate is approximately 2.37% per year"; staking
 * page, read 2026-09-24). None of these adapters needs an RPC.
 */

const DEFAULT_INFO_URL = 'https://api.hyperliquid.xyz/info';
/** `stake` in validatorSummaries is an integer in the token's wei decimals (8 for HYPE). */
const STAKE_DECIMALS = 8;
const ANCHOR_RATE = 0.0237;
const ANCHOR_STAKE = 400_000_000;
const EXPONENT = 0.5;

const infoUrl = (ctx: SourceContext, params: Record<string, unknown>): string =>
  text(params, 'url', ctx.asset.external_ids.hyperliquid_info ?? DEFAULT_INFO_URL);

/**
 * A level stamped at fetch time: the API reports the present, not a block. These levels carry no response slice (each
 * combines several replies: the spot meta and clearinghouse balances, every validator's stake), so their rows'
 * response_digest is null.
 */
const api = (ctx: SourceContext, value: number, detail: string): SourceValue => ({ kind: 'level', value, observedAt: ctx.nowIso, source: 'api', detail });

/** The API writes amounts as decimal strings; a missing or non-numeric field fails the read by name. */
function amount(v: unknown, what: string): number {
  const n = toFiniteNumber(v);
  if (n === null) throw new Error(`${what} is missing or not a number in the info API's reply`);
  return n;
}

async function post(ctx: SourceContext, params: Record<string, unknown>, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const reply = await ctx.http.postJson(infoUrl(ctx, params), body);
  if (reply === null || typeof reply !== 'object' || Array.isArray(reply)) throw new Error(`${body.type}: the info API's reply is not an object`);
  return reply as Record<string, unknown>;
}

/** Total stake across every validator, in HYPE. */
async function totalStake(ctx: SourceContext, params: Record<string, unknown>): Promise<{ stake: number; validators: number }> {
  const reply = await ctx.http.postJson(infoUrl(ctx, params), { type: 'validatorSummaries' });
  if (!Array.isArray(reply) || reply.length === 0) throw new Error("validatorSummaries: the info API's reply is not a non-empty list");
  const decimals = number(params, 'decimals', STAKE_DECIMALS);
  let raw = 0;
  for (const [i, v] of reply.entries()) {
    const rawStake = amount((v as Record<string, unknown> | null)?.stake, `validator ${i}'s stake`);
    if (rawStake < 0) throw new Error(`validator ${i}'s stake is negative`);
    raw += rawStake;
  }
  const stake = raw / 10 ** decimals;
  if (!(stake > 0)) throw new Error('validatorSummaries: the total stake is not positive');
  return { stake, validators: reply.length };
}

type Row = Record<string, unknown>;
const row = (v: unknown): Row | null => (v !== null && typeof v === 'object' ? (v as Row) : null);

/** The spot meta and the pairs' contexts, from one `spotMetaAndAssetCtxs` request. */
async function spotMeta(ctx: SourceContext, params: Record<string, unknown>): Promise<{ tokens: (Row | null)[]; universe: (Row | null)[]; contexts: (Row | null)[] }> {
  const reply = await ctx.http.postJson(infoUrl(ctx, params), { type: 'spotMetaAndAssetCtxs' });
  if (!Array.isArray(reply) || reply.length < 2 || reply[0] === null || typeof reply[0] !== 'object' || !Array.isArray(reply[1])) {
    throw new Error("spotMetaAndAssetCtxs: the info API's reply is not a [meta, contexts] pair");
  }
  const meta = reply[0] as Row;
  return {
    tokens: Array.isArray(meta.tokens) ? meta.tokens.map(row) : [],
    universe: Array.isArray(meta.universe) ? meta.universe.map(row) : [],
    contexts: (reply[1] as unknown[]).map(row),
  };
}

/** The context of the token's pair against the quote token (USDC, index 0, by default). */
function pairContext(spot: Awaited<ReturnType<typeof spotMeta>>, token: Row & { index: number; name: string }, quote: number): { context: Row; pair: string } {
  const pair = spot.universe.find((p) => Array.isArray(p?.tokens) && p.tokens[0] === token.index && p.tokens[1] === quote);
  if (!pair || typeof pair.name !== 'string') throw new Error(`spotMetaAndAssetCtxs: no pair of ${token.name} (token ${token.index}) against quote token ${quote}`);
  const context = spot.contexts.find((c) => c?.coin === pair.name);
  if (!context) throw new Error(`spotMetaAndAssetCtxs: no context for pair ${pair.name}`);
  return { context, pair: pair.name };
}

const isToken = (t: Row | null | undefined): t is Row & { index: number; name: string } => !!t && typeof t.index === 'number' && typeof t.name === 'string';

/**
 * The token's total supply, from the spot meta: the token's pair against the quote (USDC, index 0) carries `totalSupply`.
 * The `tokenDetails` reply carries it too, but with 94,023 genesis balances (5 MB), which a slow link cannot finish
 * inside any sane timeout; the spot meta is 300 KB.
 */
export async function totalSupply(ctx: SourceContext, params: Record<string, unknown>, tokenId: string): Promise<{ total: number; symbol: string; pair: string }> {
  const spot = await spotMeta(ctx, params);
  const token = spot.tokens.find((t) => typeof t?.tokenId === 'string' && t.tokenId.toLowerCase() === tokenId.toLowerCase());
  if (!isToken(token)) throw new Error(`spotMetaAndAssetCtxs: no token with id ${tokenId}`);
  const { context, pair } = pairContext(spot, token, number(params, 'quote_index', 0));
  return { total: amount(context.totalSupply, `${pair} totalSupply`), symbol: token.name, pair };
}

/** One address's balance of the token from its clearinghouse state; an address holding none has no entry and counts as zero. */
export async function balanceAt(ctx: SourceContext, params: Record<string, unknown>, name: string, address: string, symbol: string): Promise<number> {
  const reply = await post(ctx, params, { type: 'spotClearinghouseState', user: address });
  if (!Array.isArray(reply.balances)) throw new Error(`spotClearinghouseState ${name}: balances is missing or not an array`);
  const entry = reply.balances.find((b) => b !== null && typeof b === 'object' && (b as Record<string, unknown>).coin === symbol) as Record<string, unknown> | undefined;
  // A fund emptied by a vote shows as a supply jump the deviation trigger sees, not as a failed read.
  return entry ? amount(entry.total, `the ${symbol} balance at ${name}`) : 0;
}

/**
 * One address's stake from its `delegatorSummary`: delegated, undelegated (in the staking account, not delegated) and
 * pending withdrawals (the 7-day unstaking queue), all still the address's HYPE. An address Hyperliquid has never seen
 * answers zeros (or nothing): zero, not an error.
 */
async function stakedAt(ctx: SourceContext, params: Record<string, unknown>, name: string, address: string): Promise<{ delegated: number; undelegated: number; pending: number }> {
  const reply = await ctx.http.postJson(infoUrl(ctx, params), { type: 'delegatorSummary', user: address });
  if (reply === null || (typeof reply === 'object' && !Array.isArray(reply) && Object.keys(reply).length === 0)) return { delegated: 0, undelegated: 0, pending: 0 };
  if (typeof reply !== 'object' || Array.isArray(reply)) throw new Error(`delegatorSummary ${name}: the info API's reply is not an object`);
  const r = reply as Row;
  const part = (key: string): number => {
    const n = amount(r[key], `delegatorSummary ${name}'s ${key}`);
    if (n < 0) throw new Error(`delegatorSummary ${name}'s ${key} is negative (${n})`);
    return n;
  };
  return { delegated: part('delegated'), undelegated: part('undelegated'), pending: part('totalPendingWithdrawal') };
}

/** Contract names to subtract, from params.subtract (validated at load; checked again here for a direct run). */
function subtractNames(params: Record<string, unknown>): string[] {
  if (!Array.isArray(params.subtract)) throw new Error('params.subtract must be an array of contract names');
  const names = params.subtract.filter((n): n is string => typeof n === 'string');
  if (names.length !== params.subtract.length) throw new Error('params.subtract must contain only strings (contract names)');
  return names;
}

const isName = (x: unknown): x is string => typeof x === 'string' && /^[a-z0-9_]+$/.test(x);
const CIRCULATING_TOKEN = 'HYPE';

/**
 * Hyperliquid's own circulating figure (the HYPE/USDC pair context's `circulatingSupply` in `spotMetaAndAssetCtxs`, the
 * same reply `hype.total_supply` reads: totalSupply less Hyperliquid's non-circulating balances and future emissions)
 * less every named address's spot balance and stake (Phase 3 R3, decision N1g: the Hyper Foundation budget and the
 * community-grants wallets, which hold nearly all of it staked). HYPE's token and pair come from the meta by name, never
 * a hard-coded index. 1 + 2 x N requests; refused when the result is not positive.
 */
const circulatingSupply: AdapterDef = {
  name: 'hype.circulating_supply',
  needsRpc: false,
  paramsDoc:
    "subtract: contract names (the wallets to take out), url?: the info API (default the asset's external_ids.hyperliquid_info, else https://api.hyperliquid.xyz/info). Hyperliquid's circulatingSupply of the HYPE/USDC pair less each wallet's spot total (spotClearinghouseState) and stake (delegatorSummary: delegated + undelegated + totalPendingWithdrawal); refused when not positive.",
  validateParams(p) {
    const out = Object.keys(p).filter((k) => k !== 'subtract' && k !== 'url').map((k) => `unknown param "${k}"`);
    if (!Array.isArray(p.subtract) || p.subtract.length === 0 || !p.subtract.every(isName)) out.push('subtract must be a non-empty list of contract names');
    else if (new Set(p.subtract).size !== p.subtract.length) out.push('subtract must not name a contract twice');
    if (p.url !== undefined && !(typeof p.url === 'string' && /^https:\/\/\S+$/.test(p.url))) out.push('url must be an https URL');
    return out;
  },
  async run(ctx, params) {
    const names = subtractNames(params);
    const addresses = names.map((n) => ctx.contract(n)); // an unknown name is a configuration error and propagates
    const spot = await spotMeta(ctx, params);
    const hype = spot.tokens.filter((t) => t?.name === CIRCULATING_TOKEN);
    if (hype.length !== 1) throw new Error(`spotMetaAndAssetCtxs: ${hype.length === 0 ? 'no token' : `${hype.length} tokens`} named ${CIRCULATING_TOKEN}`);
    const token = hype[0];
    if (!isToken(token)) throw new Error(`spotMetaAndAssetCtxs: the ${CIRCULATING_TOKEN} token has no index`);
    const { context, pair } = pairContext(spot, token, 0);
    const circ = amount(context.circulatingSupply, `${pair} circulatingSupply`);
    let subtracted = 0;
    const parts: string[] = [];
    for (const [i, name] of names.entries()) {
      const held = await balanceAt(ctx, params, name, addresses[i], token.name);
      const s = await stakedAt(ctx, params, name, addresses[i]);
      const stake = s.delegated + s.undelegated + s.pending;
      subtracted += held + stake;
      parts.push(`${name} spot ${held} staked ${stake} (delegated ${s.delegated}, undelegated ${s.undelegated}, pending withdrawal ${s.pending})`);
    }
    const value = circ - subtracted;
    if (!(value > 0)) throw new Error(`circulating supply ${value} is not positive (Hyperliquid's ${circ}, subtracted ${subtracted})`);
    return api(ctx, value, `spotMetaAndAssetCtxs ${pair} (${token.name}): circulating ${circ} less ${subtracted} = ${parts.join('; ')}`);
  },
};

/** Total supply less the token held at the named addresses: the fund and the dead addresses. Four small requests, cached per run. */
const totalSupplyLessHeld: AdapterDef = {
  name: 'hype.total_supply',
  needsRpc: false,
  async run(ctx, params) {
    const tokenId = text(params, 'token_id', ctx.asset.external_ids.hyperliquid_token ?? '');
    if (tokenId === '') throw new Error('no token id: set params.token_id or external_ids.hyperliquid_token');
    if ('subtract' in params && !Array.isArray(params.subtract)) throw new Error('params.subtract must be an array of contract names');
    const subtract = Array.isArray(params.subtract) ? params.subtract : [];
    const names = subtract.filter((n): n is string => typeof n === 'string');
    if ('subtract' in params && names.length !== subtract.length) throw new Error('params.subtract must contain only strings (contract names)');
    const addresses = names.map((n) => ctx.contract(n)); // an unknown name is a configuration error and propagates
    const { total, symbol, pair } = await totalSupply(ctx, params, tokenId);
    let subtracted = 0;
    const found: string[] = [];
    for (const [i, name] of names.entries()) {
      const balance = await balanceAt(ctx, params, name, addresses[i], symbol);
      subtracted += balance;
      if (balance > 0) found.push(name);
    }
    const value = total - subtracted;
    if (!(value > 0)) throw new Error(`total supply ${value} is not positive (total ${total}, subtracted ${subtracted})`);
    return api(ctx, value, `spotMetaAndAssetCtxs ${pair}: total ${total} less ${subtracted} at ${found.length > 0 ? found.join(', ') : 'none of ' + names.join(', ')}`);
  },
};

const stakedSupply: AdapterDef = {
  name: 'hype.staked_supply',
  needsRpc: false,
  async run(ctx, params) {
    const { stake, validators } = await totalStake(ctx, params);
    return api(ctx, stake, `validatorSummaries: ${validators} validators`);
  },
};

/** Staking rewards a year: rate(stake) times stake, with rate = anchor_rate * (anchor_stake / stake) ** exponent. All of it goes to stakers. */
const emissionRateAnnual: AdapterDef = {
  name: 'hype.emission_rate_annual',
  needsRpc: false,
  async run(ctx, params) {
    const anchorRate = number(params, 'anchor_rate', ANCHOR_RATE);
    const anchorStake = number(params, 'anchor_stake', ANCHOR_STAKE);
    const exponent = number(params, 'exponent', EXPONENT);
    if (!(anchorRate > 0 && anchorRate < 1) || !(anchorStake > 0)) throw new Error(`anchor_rate ${anchorRate} and anchor_stake ${anchorStake} must be a rate in (0, 1) and a positive stake`);
    if (!(exponent > 0 && exponent <= 1)) throw new Error(`exponent ${exponent} must be in (0, 1]`);
    const { stake, validators } = await totalStake(ctx, params);
    const rate = anchorRate * ((anchorStake / stake) ** exponent);
    return api(ctx, rate * stake, `validatorSummaries: ${validators} validators, stake ${stake.toFixed(0)}, rate ${(rate * 100).toFixed(3)} percent a year`);
  },
};

const FILLS_PAGE = 2000;
const DAY_MS = 86_400_000;
const utcDayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** One of the fund's buy fills on the pair: its time, price (USDC per HYPE) and size (HYPE), and the fill as the API listed it. */
export interface Fill {
  ms: number;
  px: number;
  sz: number;
  raw: Json;
}

/**
 * The fund's side-`B` fills on `pair` in [fromMs, toMs), oldest first, from `userFillsByTime`: pages of at most 2,000
 * fills, each continuing 1 ms after the last fill's time until a short page. Fills on another pair, sells, and fills
 * outside the range are skipped (their times still move the page on).
 */
export async function fundFills(ctx: SourceContext, params: Record<string, unknown>, fromMs: number, toMs: number): Promise<Fill[]> {
  const user = ctx.contract(text(params, 'fund', 'assistance_fund'));
  const pair = text(params, 'pair', '');
  if (pair === '') throw new Error('params.pair (the spot pair the fund buys on, e.g. "@107") is required');
  const out: Fill[] = [];
  let from = fromMs;
  for (let page = 0; page < 50; page++) {
    const reply = await ctx.http.postJson(infoUrl(ctx, params), { type: 'userFillsByTime', user, startTime: from, endTime: toMs - 1, aggregateByTime: false });
    if (!Array.isArray(reply)) throw new Error("userFillsByTime: the info API's reply is not a list");
    let lastTime = from;
    for (const f of reply as Record<string, unknown>[]) {
      const t = amount(f.time, 'a fill time');
      lastTime = Math.max(lastTime, t);
      if (f.coin !== pair || f.side !== 'B' || t < fromMs || t >= toMs) continue;
      out.push({ ms: t, px: amount(f.px, 'a fill price'), sz: amount(f.sz, 'a fill size'), raw: f as Json });
    }
    if (reply.length < FILLS_PAGE) break;
    from = lastTime + 1;
  }
  return out;
}

/**
 * The USDC reserve yield (AQAv2), read from Hyperliquid's own ledger (Mike, 2026-10-12, option A). The protocol accrues
 * it daily (USDC balance at 0 UTC x the validators' AQA rate) in 30-day periods from activation and pays each period from
 * the system interest address (0x50..00 + token index) to the Assistance Fund 8 days after it ends. The info API no
 * longer exposes the rate or the daily amount owed (`alignedQuoteTokenInfo` was removed about 2026-06), so the payments
 * are the series: each one covers its period, and the report spreads it over those days.
 *
 * - A period's payment is every USDC send from the interest address to the fund on or after its due day and before the
 *   next period's (the first: $2 at the due time, short of balance, then $14.58M the next day). It counts once a full
 *   UTC day has passed since the last of those sends, so a run never stores a payment still arriving.
 * - Payers: every address that sent USDC into the interest address (the treasury deployer funds it), so a change of
 *   treasury shows up.
 */
const LEDGER_PAGE = 2000;
const reserveYieldToken = (params: Record<string, unknown>): string => text(params, 'token', 'USDC');
/** USDC payments are dollars as the ledger reports them. */
const reserveYieldUsdNative = (params: Record<string, unknown>): boolean => reserveYieldToken(params) === 'USDC';
const reserveYieldPayments: AdapterDef = {
  name: 'hype.reserve_yield_payments',
  needsRpc: false,
  usdNative: reserveYieldUsdNative,
  async run(ctx, params) {
    const interest = ctx.contract(text(params, 'interest', 'system_interest')).toLowerCase();
    const fund = ctx.contract(text(params, 'fund', 'assistance_fund')).toLowerCase();
    const treasuries = (Array.isArray(params.treasury) ? params.treasury : [text(params, 'treasury', '')])
      .filter((n): n is string => typeof n === 'string' && n !== '')
      .map((n) => ctx.contract(n).toLowerCase());
    const token = reserveYieldToken(params);
    const started = text(params, 'started', '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(started)) throw new Error('params.started (the activation day, YYYY-MM-DD) is required');
    const interval = number(params, 'interval_days', 30);
    const lag = number(params, 'lag_days', 8);
    const DAY = 86_400_000;
    const startMs = Date.parse(`${started}T00:00:00Z`);
    const nowMs = Date.parse(ctx.nowIso);
    const today = new Date(Math.floor(nowMs / DAY) * DAY).toISOString().slice(0, 10);
    const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

    const entries: Record<string, unknown>[] = [];
    let from = startMs;
    for (let page = 0; page < 50; page++) {
      const reply = await ctx.http.postJson(infoUrl(ctx, params), { type: 'userNonFundingLedgerUpdates', user: interest, startTime: from, endTime: nowMs });
      if (!Array.isArray(reply)) throw new Error("userNonFundingLedgerUpdates: the info API's reply is not a list");
      let last = from;
      for (const e of reply as Record<string, unknown>[]) {
        const t = amount(e.time, 'a ledger time');
        last = Math.max(last, t);
        entries.push(e);
      }
      if (reply.length < LEDGER_PAGE) break;
      from = last + 1;
    }

    const periodOf = (k: number) => {
      const fromMs = startMs + k * interval * DAY;
      const toMs = fromMs + (interval - 1) * DAY;
      return { from: dayOf(fromMs), to: dayOf(toMs), dueMs: toMs + (1 + lag) * DAY };
    };
    /** Each period's sends, for the payment's response digest (the ledger entries summed into it). */
    const sums = new Map<number, { value: number; lastMs: number; entries: Json[] }>();
    const payers = new Set<string>();
    for (const e of entries) {
      const d = e.delta as Record<string, unknown> | undefined;
      if (!d || d.type !== 'send' || d.token !== token) continue;
      const src = String(d.user ?? '').toLowerCase();
      const dst = String(d.destination ?? '').toLowerCase();
      const t = amount(e.time, 'a ledger time');
      const value = amount(d.amount, 'a send amount');
      if (dst === interest && src !== fund && value > 0) payers.add(src);
      if (src !== interest || dst !== fund) continue;
      const k = Math.floor((t - periodOf(0).dueMs) / (interval * DAY));
      if (k < 0) continue; // before the first due day: not a period payment
      let s = sums.get(k);
      if (s === undefined) sums.set(k, (s = { value: 0, lastMs: 0, entries: [] }));
      s.value += value;
      s.lastMs = Math.max(s.lastMs, t);
      s.entries.push(e as Json);
    }

    const payments: PeriodicPayment[] = [];
    const due: { from: string; to: string; dueDay: string }[] = [];
    for (let k = 0; ; k++) {
      const p = periodOf(k);
      if (p.to >= today) break; // the period is not over yet
      const s = sums.get(k);
      const settled = s !== undefined && dayOf(s.lastMs) < today;
      if (settled) payments.push({ from: p.from, to: p.to, value: s.value, paidAt: new Date(s.lastMs).toISOString(), dueDay: dayOf(p.dueMs), slice: s.entries });
      else due.push({ from: p.from, to: p.to, dueDay: dayOf(p.dueMs) });
    }
    return {
      kind: 'periodic_payments', payments, due, payers: [...payers].sort(), expectedPayers: treasuries.sort(),
      detail: `hyperliquid userNonFundingLedgerUpdates ${interest} -> ${fund} ${token}, ${interval}-day periods from ${started}, paid ${lag} days after`,
      // USDC payments: dollars as the ledger reports them (token 'usd', spec §4).
      ...(reserveYieldUsdNative(params) ? { token: USD_TOKEN } : {}),
    };
  },
};

/** One USDC reserve-yield payment into the fund: when it landed, its dollars, and the ledger entry as the API listed it. */
export interface ReservePayment {
  ms: number;
  usd: number;
  raw: Json;
}

/**
 * The USDC reserve-yield payments in [fromMs, toMs): every USDC `send` from the system interest address (`interest`,
 * default `system_interest`) to the fund (`fund`, default `assistance_fund`) in the FUND's `userNonFundingLedgerUpdates`,
 * paged as `hype.reserve_yield_payments` pages the interest address's ledger. Oldest first.
 */
export async function reservePayments(ctx: SourceContext, params: Record<string, unknown>, fromMs: number, toMs: number): Promise<ReservePayment[]> {
  const fundAddress = ctx.contract(text(params, 'fund', 'assistance_fund'));
  const fund = fundAddress.toLowerCase();
  const interest = ctx.contract(text(params, 'interest', 'system_interest')).toLowerCase();
  const out: ReservePayment[] = [];
  let from = fromMs;
  for (let page = 0; page < 50; page++) {
    const reply = await ctx.http.postJson(infoUrl(ctx, params), { type: 'userNonFundingLedgerUpdates', user: fundAddress, startTime: from, endTime: toMs });
    if (!Array.isArray(reply)) throw new Error("userNonFundingLedgerUpdates: the info API's reply is not a list");
    let last = from;
    for (const e of reply as Record<string, unknown>[]) {
      const t = amount(e.time, 'a ledger time');
      last = Math.max(last, t);
      const d = e.delta as Record<string, unknown> | undefined;
      if (t < fromMs || t >= toMs || !d || d.type !== 'send' || d.token !== 'USDC') continue;
      if (String(d.user ?? '').toLowerCase() !== interest || String(d.destination ?? '').toLowerCase() !== fund) continue;
      out.push({ ms: t, usd: amount(d.amount, 'a send amount'), raw: e as Json });
    }
    if (reply.length < LEDGER_PAGE) break;
    from = last + 1;
  }
  return out.sort((a, b) => a.ms - b.ms);
}

/**
 * Nets the reserve payments against the fund's buys first in, first out: each payment is spent from its OWN UTC day
 * (ruling R18: the payments land at 00:00Z and the fund buys with them that same day; on the real data the 2026-10-04
 * payment was spent on covered days 10-04 and 10-05, and the 2026-11-03 one on 11-03), day by day in `feeUsdByDay`'s day order, until spent; an earlier payment is spent before a later one. A day absent from
 * `feeUsdByDay` (unknown buys) spends nothing. `unspent`: what is left of each payment after the last day.
 * A payment whose OWN day is absent from `feeUsdByDay` is not netted at all (`unknownDay`): how much of it was spent
 * before the first known day is unknown, and carrying it whole onto the known days zeroed them (RET-274).
 */
export function netReserve(
  feeUsdByDay: Map<string, number>,
  payments: { ms: number; usd: number; raw?: Json }[],
): { net: Map<string, number>; netted: Map<string, number>; unspent: { ms: number; usd: number; left: number }[]; unknownDay: { ms: number; usd: number }[] } {
  const sorted = [...payments].sort((a, b) => a.ms - b.ms);
  const unknownDay = sorted.filter((p) => !feeUsdByDay.has(utcDayOf(p.ms))).map(({ ms, usd }) => ({ ms, usd }));
  const queue = sorted.filter((p) => feeUsdByDay.has(utcDayOf(p.ms))).map((p) => ({ ms: p.ms, usd: p.usd, left: p.usd, startDay: utcDayOf(p.ms) }));
  const net = new Map<string, number>();
  const netted = new Map<string, number>();
  for (const day of [...feeUsdByDay.keys()].sort()) {
    const gross = feeUsdByDay.get(day)!;
    let spent = 0;
    for (const p of queue) {
      if (p.left <= 0 || p.startDay > day) continue;
      const take = Math.min(p.left, gross - spent);
      if (take <= 0) break;
      p.left -= take;
      spent += take;
    }
    net.set(day, gross - spent);
    netted.set(day, spent);
  }
  return { net, netted, unspent: queue.filter((p) => p.left > 0).map(({ ms, usd, left }) => ({ ms, usd, left })), unknownDay };
}

/** One UTC day of fee buys: the fills' USD (or the stored history row's), the reserve netted from it, and how it was read. */
export interface FeeBuysDay {
  day: string;
  grossUsd: number;
  /** HYPE bought that day (the fills' size); null on a history day, whose size is unknown. */
  sz: number | null;
  netUsd: number;
  reserveNetted: number;
  basis: 'fills' | 'history';
  /** The day's @pair buy fills (empty on a history day). */
  fills: Fill[];
  /** The stored row a history day came from. */
  historyObservationId?: number;
}

/** How many days before the window the fills and the ledger are read, so a payment netted from before the window start is netted right. */
const RESERVE_LOOKBACK_DAYS = 3;

/**
 * The fee buys per closed UTC day in [windowStartMs, todayStartMs) (Phase 3 R5, spec §4.1): the fund's buy fills on
 * `pair` per day (px x sz), less the USDC reserve-yield payments netted FIFO from each one's own UTC day
 * (`netReserve`). Fills and ledger are read from the window start less 3 days, so a payment whose spending began before
 * the window is netted on the right days; the fills run up to now (`fills`, oldest first, today's included: Task 3 rolls a
 * balance reading back to 00:00Z with them).
 *
 * Days before the earliest fill the API returned (it keeps the latest 10,000 fills) come from the stored rows of
 * `history_metric` (a daily flow row is stamped at its day's end: it covers the UTC day before its observedAt), gross of
 * reserve, and are netted the same way; such a day with no history row is absent. When the read starts before the
 * earliest fill's day, that day is partial (the cap cut into it) and is treated like the days before it (ruling R3). A day from the earliest fill on with no
 * fill is a real 0 (the fund buys every day). `fillsFromMs`: the first day start from which the fills cover whole days (the
 * read's start, or the day after the cap-cut day); a day before it has no known HYPE size.
 */
export async function feeBuysByDay(
  ctx: SourceContext,
  params: Record<string, unknown>,
  windowStartMs: number,
  todayStartMs: number,
): Promise<{ days: Map<string, FeeBuysDay>; fills: Fill[]; payments: ReservePayment[]; unspent: { ms: number; usd: number; left: number }[]; earliestFillMs: number; fillsFromMs: number; notes: string[] }> {
  const pair = text(params, 'pair', '');
  if (pair === '') throw new Error('params.pair (the spot pair the fund buys on, e.g. "@107") is required');
  const nowMs = Date.parse(ctx.nowIso);
  const readFromMs = windowStartMs - RESERVE_LOOKBACK_DAYS * DAY_MS;
  const fills = await fundFills(ctx, params, readFromMs, nowMs);
  const payments = await reservePayments(ctx, params, readFromMs, nowMs);
  if (fills.length === 0) throw new Error(`userFillsByTime: no ${pair} buy fill by the fund since ${utcDayOf(readFromMs)}`);
  const earliestFillMs = fills[0].ms;
  const earliestDayStart = Math.floor(earliestFillMs / DAY_MS) * DAY_MS;
  // Ruling R3: when the read starts before the earliest fill's day, the API's 10,000-fill cap cut into that day, so it is
  // partial: it is taken from history like the days before it (or not written), never from its fills. When the read
  // starts on or after it (routine runs), the fills cover every day read.
  const cut = readFromMs < earliestDayStart;
  const fillsFromMs = cut ? earliestDayStart + DAY_MS : earliestDayStart;
  const notes: string[] = [];

  const byDay = new Map<string, Fill[]>();
  for (const f of fills) {
    if (f.ms >= todayStartMs) continue; // today is not closed: its fills are returned, not summed
    const day = utcDayOf(f.ms);
    let list = byDay.get(day);
    if (list === undefined) byDay.set(day, (list = []));
    list.push(f);
  }

  // The history: only read while a day of the computation range lies before the earliest fill (or is the cap-cut day).
  const history = new Map<string, { value: number; id: number }>();
  const historyMetric = typeof params.history_metric === 'string' && params.history_metric !== '' ? params.history_metric : null;
  if (historyMetric !== null && readFromMs < earliestDayStart) {
    if (!ctx.observations) throw new Error('history_metric reads stored observations; the run gave it none');
    for (const o of await ctx.observations(historyMetric)) {
      if (o.periodDays !== 1) continue; // a daily flow row only
      const day = utcDayOf(Date.parse(o.observedAt) - DAY_MS);
      if (Date.parse(`${day}T00:00:00Z`) < fillsFromMs) history.set(day, { value: o.value, id: o.id });
    }
  }

  const gross = new Map<string, number>();
  const records = new Map<string, Omit<FeeBuysDay, 'netUsd' | 'reserveNetted'>>();
  const historyDays: string[] = [];
  for (let ms = readFromMs; ms < todayStartMs; ms += DAY_MS) {
    const day = utcDayOf(ms);
    if (ms >= fillsFromMs) {
      const list = byDay.get(day) ?? [];
      const usd = list.reduce((s, f) => s + f.px * f.sz, 0);
      gross.set(day, usd);
      records.set(day, { day, grossUsd: usd, sz: list.reduce((s, f) => s + f.sz, 0), basis: 'fills', fills: list });
    } else {
      const h = history.get(day);
      if (h === undefined) continue; // before the API's memory (or the cap-cut day) with no stored row: absent, never 0 or partial
      gross.set(day, h.value);
      records.set(day, { day, grossUsd: h.value, sz: null, basis: 'history', fills: [], historyObservationId: h.id });
      if (ms >= windowStartMs) historyDays.push(day);
    }
  }

  const netting = netReserve(gross, payments);
  const days = new Map<string, FeeBuysDay>();
  for (const [day, r] of records) {
    if (Date.parse(`${day}T00:00:00Z`) < windowStartMs) continue;
    days.set(day, { ...r, netUsd: netting.net.get(day)!, reserveNetted: netting.netted.get(day)! });
  }
  if (cut && earliestDayStart >= windowStartMs && !days.has(utcDayOf(earliestDayStart))) {
    notes.push(`${utcDayOf(earliestDayStart)} not written: the API's earliest fill (${new Date(earliestFillMs).toISOString()}) cuts into it and ${historyMetric ?? 'no history_metric'} has no row for it`);
  }
  if (historyDays.length > 0) notes.push(`${historyDays.length} day(s) before the earliest fill (${new Date(earliestFillMs).toISOString()}) from ${historyMetric}: ${historyDays[0]} to ${historyDays[historyDays.length - 1]}`);
  for (const u of netting.unknownDay) notes.push(`reserve payment of ${new Date(u.ms).toISOString()} (${u.usd} USD) not netted: its UTC day has no known buys`);
  for (const u of netting.unspent) notes.push(`${u.left} USD of the reserve payment of ${new Date(u.ms).toISOString()} (${u.usd} USD) is not spent yet`);
  return { days, fills, payments, unspent: netting.unspent, earliestFillMs, fillsFromMs, notes };
}

const isHttpsUrl = (x: unknown): boolean => typeof x === 'string' && /^https:\/\/\S+$/.test(x);
const unknownParams = (p: Record<string, unknown>, allowed: string[]): string[] =>
  Object.keys(p).filter((k) => !allowed.includes(k)).map((k) => `unknown param "${k}"`);

/**
 * Phase 3 R5 (RET-249): one address's spot balance of a coin, as a raw-state level stored nightly (the Assistance Fund's
 * HYPE by default). An address holding none of the coin reads 0 (`balanceAt`).
 */
const spotBalance: AdapterDef = {
  name: 'hype.spot_balance',
  needsRpc: false,
  paramsDoc:
    "user?: contract name (default assistance_fund), coin?: the spot coin (default HYPE), url?: the info API (default the asset's external_ids.hyperliquid_info, else https://api.hyperliquid.xyz/info). The address's spotClearinghouseState balance total for the coin; 0 when the coin is absent.",
  validateParams(p) {
    const out = unknownParams(p, ['user', 'coin', 'url']);
    if (p.user !== undefined && !isName(p.user)) out.push('user must be a contract name');
    if (p.coin !== undefined && !(typeof p.coin === 'string' && p.coin !== '')) out.push('coin must be a non-empty string');
    if (p.url !== undefined && !isHttpsUrl(p.url)) out.push('url must be an https URL');
    return out;
  },
  async run(ctx, params) {
    const name = text(params, 'user', 'assistance_fund');
    const coin = text(params, 'coin', 'HYPE');
    const address = ctx.contract(name); // an unknown name is a configuration error and propagates
    const value = await balanceAt(ctx, params, name, address, coin);
    return api(ctx, value, `hyperliquid spotClearinghouseState ${address} ${coin}`);
  },
};

/** Phase 3 R5 (RET-249): the token's gross spot totalSupply (nothing subtracted), as a raw-state level stored nightly. */
const grossSupply: AdapterDef = {
  name: 'hype.gross_supply',
  needsRpc: false,
  paramsDoc:
    "token?: the Hyperliquid token id (default the asset's external_ids.hyperliquid_token), url?: the info API (default the asset's external_ids.hyperliquid_info, else https://api.hyperliquid.xyz/info). The totalSupply of the token's USDC pair context in spotMetaAndAssetCtxs.",
  validateParams(p) {
    const out = unknownParams(p, ['token', 'url']);
    if (p.token !== undefined && !(typeof p.token === 'string' && p.token !== '')) out.push('token must be a token id string');
    if (p.url !== undefined && !isHttpsUrl(p.url)) out.push('url must be an https URL');
    return out;
  },
  async run(ctx, params) {
    const tokenId = text(params, 'token', ctx.asset.external_ids.hyperliquid_token ?? '');
    if (tokenId === '') throw new Error('no token id: set params.token or external_ids.hyperliquid_token');
    const { total, pair } = await totalSupply(ctx, params, tokenId);
    return api(ctx, total, `spotMetaAndAssetCtxs ${pair}: total ${total}`);
  },
};

/**
 * Phase 3 R5 (RET-250): the fund's fee buys per closed UTC day (`feeBuysByDay`): its @pair buy fills less the USDC
 * reserve-yield payments netted FIFO from each one's own UTC day. Window: the run's backfill days, else `days` (7).
 * Each day's slice: `{ basis, fills, reserve_netted }` (a history day also names its stored row).
 */
const fundFeeBuysDaily: AdapterDef = {
  name: 'hype.fund_fee_buys_daily',
  needsRpc: false,
  // USDC spent, priced by the fills themselves (history rows are dollars too): always dollars.
  usdNative: () => true,
  // Ruling R9 + final review M2: every night re-reads the last 7 closed days, exactly the window. writeApiFlow's range
  // is the cursor's day + 1 less revisionDays (the night's new day plus revisionDays written days), so days - 1.
  revisionDays: (p) => number(p, 'days', 7) - 1,
  paramsDoc:
    'pair: the spot pair the fund buys on (e.g. "@107"), fund?: contract name (default assistance_fund), interest?: contract name of the reserve-yield payer (default system_interest), days?: closed UTC days read (default 7; a backfill run reads its own), history_metric?: the stored daily USD series for days before the earliest fill the API serves, url?: the info API. The fund\'s side-B fills per day (px x sz) less the USDC sends interest -> fund in the fund\'s userNonFundingLedgerUpdates, netted first in, first out from the UTC day of each send.',
  validateParams(p) {
    const out = unknownParams(p, ['pair', 'fund', 'interest', 'days', 'history_metric', 'url']);
    if (p.pair === undefined) out.push('pair is required (the spot pair the fund buys on, e.g. "@107")');
    else if (!(typeof p.pair === 'string' && p.pair !== '')) out.push('pair must be a non-empty string');
    for (const k of ['fund', 'interest'] as const) if (p[k] !== undefined && !isName(p[k])) out.push(`${k} must be a contract name`);
    if (p.days !== undefined && !(typeof p.days === 'number' && Number.isInteger(p.days) && p.days >= 1)) out.push('days must be a positive integer');
    if (p.history_metric !== undefined && !(typeof p.history_metric === 'string' && p.history_metric !== '')) out.push('history_metric must be a metric key');
    if (p.url !== undefined && !isHttpsUrl(p.url)) out.push('url must be an https URL');
    return out;
  },
  async run(ctx, params) {
    const pair = text(params, 'pair', '');
    if (pair === '') throw new Error('params.pair (the spot pair the fund buys on, e.g. "@107") is required');
    const days = ctx.backfillDays ?? number(params, 'days', 7);
    const todayStart = Math.floor(Date.parse(ctx.nowIso) / DAY_MS) * DAY_MS;
    const r = await feeBuysByDay(ctx, params, todayStart - days * DAY_MS, todayStart);
    const points: DailyPoint[] = [...r.days.values()].map((d) => ({
      day: d.day,
      value: d.netUsd,
      // Ruling R11: the day's basis is the row's coverage.
      coverage: { basis: d.basis },
      slice: {
        basis: d.basis,
        fills: d.fills.map((f) => f.raw),
        reserve_netted: d.reserveNetted,
        ...(d.historyObservationId !== undefined ? { history_observation_id: d.historyObservationId, history_value: d.grossUsd } : {}),
      },
    }));
    const fund = ctx.contract(text(params, 'fund', 'assistance_fund'));
    const interest = ctx.contract(text(params, 'interest', 'system_interest'));
    const detail = [
      `hyperliquid userFillsByTime ${fund} ${pair} buys less ${r.payments.length} reserve payment(s) ${interest} -> fund (userNonFundingLedgerUpdates), netted first in, first out from the UTC day of each`,
      ...r.notes,
    ].join('; ');
    return { kind: 'daily_series', points, detail, token: USD_TOKEN };
  },
};


/** One balance reading of the fund: its read time, the balance then, and (once rolled back) the balance at its day's 00:00Z. */
interface BalanceReading {
  ms: number;
  balance: number;
  day: string;
  dayStartMs: number;
  /** The balance at 00:00Z of its day; null when that day's fills are not known (a history day, before the API's memory). */
  b00: number | null;
}

/** HYPE bought (size) and its USD (px x sz, gross of reserve) on each UTC day, from fills. */
function fillsPerDay(fills: Fill[]): Map<string, { sz: number; usd: number }> {
  const out = new Map<string, { sz: number; usd: number }>();
  for (const f of fills) {
    const day = utcDayOf(f.ms);
    const d = out.get(day) ?? { sz: 0, usd: 0 };
    d.sz += f.sz;
    d.usd += f.px * f.sz;
    out.set(day, d);
  }
  return out;
}

const BALANCE_COIN = 'HYPE';

/**
 * Phase 3 R5 (RET-251, spec §4.2, §4.4): the fund's fee inflow per closed UTC day = its fee buys (`feeBuysByDay`) plus
 * the HYPE that reached it without a fill, at the day's mean hourly price of `hyperliquid:spot/<pair>`.
 *
 * - Readings: the stored `balance_metric` levels (`hype.spot_balance` of the fund, stamped at read time) plus one live
 *   read now; per UTC day the earliest. Used: those on window days, plus the last one before the window (the left
 *   bracket of a pair crossing the window start) when no reading falls on the window's first day (ruling R6).
 * - Each is rolled back to 00:00Z of its day: `B00 = B(t) - sz of the fund's @pair buy fills in [00:00Z, t)`. A left
 *   bracket older than the fee buys' read gets its own `fundFills` read, from its day's 00:00Z to where that read starts.
 * - Consecutive readings on days a < b: `direct = (B00(b) - B00(a)) - sz of the fills on days a..b-1`; one day is
 *   `measured`; a longer pair is `spread` over its days by each day's fill USD (evenly when all are 0) and warns
 *   `hype:balance_gap:<a>`. A pair over any day whose fill size is unknown (a history day) is `fills_only` (ruling R7).
 * - `value = fee buys + direct x mean price`; a day without its 24 hourly prices is not written (named in the detail).
 *   Days before the first reading are `fills_only` (value = fee buys); a day on or after the last reading's day is not
 *   complete and not written. A negative direct inflow is written as measured and warns `hype:direct_negative:<d>`.
 */
const fundFeeInflowDaily: AdapterDef = {
  name: 'hype.fund_fee_inflow_daily',
  needsRpc: false,
  // Fee buys in dollars plus HYPE priced at the day's mean: dollars.
  usdNative: () => true,
  // Ruling R9 + final review M2: every night re-reads the last 7 closed days, exactly the window. writeApiFlow's range
  // is the cursor's day + 1 less revisionDays (the night's new day plus revisionDays written days), so days - 1.
  revisionDays: (p) => number(p, 'days', 7) - 1,
  // Ruling R16: written as measured, never clamped; a negative day is stored (and warns).
  signed: () => true,
  paramsDoc:
    'balance_metric: the stored level of the fund\'s HYPE balance (hype.spot_balance, e.g. af_hype_balance), pair: the spot pair the fund buys on (e.g. "@107"), fund?: contract name (default assistance_fund), interest?: contract name of the reserve-yield payer (default system_interest), days?: closed UTC days written (default 7; a backfill run writes its own), history_metric?: the stored daily USD series for days before the earliest fill the API serves, url?: the info API. hype.fund_fee_buys_daily\'s fee buys plus the HYPE that reached the fund without a fill: the balance readings rolled back to 00:00Z by the fills since, less the fills between them, at the day\'s mean hourly price of hyperliquid:spot/<pair>.',
  validateParams(p) {
    const out = unknownParams(p, ['pair', 'fund', 'interest', 'days', 'history_metric', 'balance_metric', 'url']);
    if (p.balance_metric === undefined) out.push('balance_metric is required (the stored af_hype_balance level)');
    else if (!(typeof p.balance_metric === 'string' && p.balance_metric !== '')) out.push('balance_metric must be a metric key');
    if (p.pair === undefined) out.push('pair is required (the spot pair the fund buys on, e.g. "@107")');
    else if (!(typeof p.pair === 'string' && p.pair !== '')) out.push('pair must be a non-empty string');
    for (const k of ['fund', 'interest'] as const) if (p[k] !== undefined && !isName(p[k])) out.push(`${k} must be a contract name`);
    if (p.days !== undefined && !(typeof p.days === 'number' && Number.isInteger(p.days) && p.days >= 1)) out.push('days must be a positive integer');
    if (p.history_metric !== undefined && !(typeof p.history_metric === 'string' && p.history_metric !== '')) out.push('history_metric must be a metric key');
    if (p.url !== undefined && !isHttpsUrl(p.url)) out.push('url must be an https URL');
    return out;
  },
  async run(ctx, params) {
    const balanceMetric = text(params, 'balance_metric', '');
    if (balanceMetric === '') throw new Error('params.balance_metric (the stored level hype.spot_balance writes, e.g. af_hype_balance) is required');
    const pair = text(params, 'pair', '');
    if (pair === '') throw new Error('params.pair (the spot pair the fund buys on, e.g. "@107") is required');
    if (!ctx.observations) throw new Error('this adapter reads the stored balance readings (stored observations); the run gave it none');
    if (!ctx.chainHourPrices) throw new Error('this adapter prices from the stored chain prices; the run gave it none');
    const fundName = text(params, 'fund', 'assistance_fund');
    const fund = ctx.contract(fundName);
    const days = ctx.backfillDays ?? number(params, 'days', 7);
    const nowMs = Date.parse(ctx.nowIso);
    const todayStart = Math.floor(nowMs / DAY_MS) * DAY_MS;
    const windowStart = todayStart - days * DAY_MS;
    const readFromMs = windowStart - RESERVE_LOOKBACK_DAYS * DAY_MS;
    const ref = `hyperliquid:spot/${pair}`;
    const notes: string[] = [];

    const buys = await feeBuysByDay(ctx, params, windowStart, todayStart);
    const live = await balanceAt(ctx, params, fundName, fund, BALANCE_COIN);

    // Readings: the stored levels of this fund's HYPE balance plus the live one; per UTC day the earliest. A stored row is
    // hype.spot_balance's read of this address and this coin (detail `hyperliquid spotClearinghouseState <address> <coin>`):
    // a row for another address or another coin is not a reading of the balance the live read takes.
    const isFundHype = (detail: string | null): boolean => {
      const [src, kind, address, coin, ...rest] = (detail ?? '').split(' ');
      return src === 'hyperliquid' && kind === 'spotClearinghouseState' && address?.toLowerCase() === fund.toLowerCase() && coin === BALANCE_COIN && rest.length === 0;
    };
    const stored = (await ctx.observations(balanceMetric)).filter((o) => o.periodDays === null && isFundHype(o.sourceDetail) && Date.parse(o.observedAt) <= nowMs);
    const earliest = new Map<string, { ms: number; balance: number }>();
    for (const r of [...stored.map((o) => ({ ms: Date.parse(o.observedAt), balance: o.value })), { ms: nowMs, balance: live }]) {
      const day = utcDayOf(r.ms);
      const had = earliest.get(day);
      if (had === undefined || r.ms < had.ms) earliest.set(day, r);
    }
    const all = [...earliest.values()].sort((a, b) => a.ms - b.ms);
    // Ruling R6: the readings on window days, plus the last one before the window when none falls on its first day.
    const inWindow = all.filter((r) => r.ms >= windowStart);
    const before = all.filter((r) => r.ms < windowStart);
    const left = inWindow[0].ms >= windowStart + DAY_MS && before.length > 0 ? before[before.length - 1] : null;
    const used = [...(left ? [left] : []), ...inWindow];

    // The fills that cover whole days: the fee buys' read (from its first whole day), and for a left bracket older than
    // that read, the fills from the bracket's day up to where that read starts.
    let fills = buys.fills;
    let coverFromMs = buys.fillsFromMs;
    if (left !== null && left.ms < readFromMs) {
      const leftDayStart = Math.floor(left.ms / DAY_MS) * DAY_MS;
      if (buys.fillsFromMs > readFromMs) {
        notes.push(`the reading of ${new Date(left.ms).toISOString()} is not rolled back: the API's fills do not reach back to ${utcDayOf(readFromMs)}`);
      } else {
        const older = await fundFills(ctx, params, leftDayStart, readFromMs);
        // The fund buys every day: fills that do not start on the bracket's day mean the API no longer serves it.
        if (older.length > 0 && utcDayOf(older[0].ms) === utcDayOf(leftDayStart)) {
          fills = [...older, ...buys.fills];
          coverFromMs = leftDayStart;
        } else {
          notes.push(`the reading of ${new Date(left.ms).toISOString()} is not rolled back: no fills served from ${utcDayOf(leftDayStart)}`);
        }
      }
    }
    const perDay = fillsPerDay(fills);
    const known = (dayStartMs: number): boolean => dayStartMs >= coverFromMs && buys.days.get(utcDayOf(dayStartMs))?.sz !== null;
    const sizeOn = (dayStartMs: number) => perDay.get(utcDayOf(dayStartMs)) ?? { sz: 0, usd: 0 };

    const readings: BalanceReading[] = used.map((r) => {
      const dayStartMs = Math.floor(r.ms / DAY_MS) * DAY_MS;
      const since = fills.filter((f) => f.ms >= dayStartMs && f.ms < r.ms).reduce((s, f) => s + f.sz, 0);
      return { ms: r.ms, balance: r.balance, day: utcDayOf(r.ms), dayStartMs, b00: known(dayStartMs) ? r.balance - since : null };
    });

    // Each day's direct HYPE, from the pair of readings around it.
    type Direct = { basis: 'measured' | 'spread'; b00Start: number; b00End: number; direct: number; from: string; to: string };
    const direct = new Map<string, Direct>();
    const brokenPairs: string[] = [];
    const warnings: AdapterWarning[] = [];
    for (let i = 0; i + 1 < readings.length; i++) {
      const a = readings[i];
      const b = readings[i + 1];
      const span: number[] = [];
      for (let ms = a.dayStartMs; ms < b.dayStartMs; ms += DAY_MS) span.push(ms);
      if (a.b00 === null || b.b00 === null || !span.every(known)) {
        brokenPairs.push(`${a.day} -> ${b.day}`);
        continue;
      }
      const total = b.b00 - a.b00 - span.reduce((s, ms) => s + sizeOn(ms).sz, 0);
      if (span.length === 1) {
        direct.set(a.day, { basis: 'measured', b00Start: a.b00, b00End: b.b00, direct: total, from: a.day, to: b.day });
        continue;
      }
      const usd = span.map((ms) => sizeOn(ms).usd);
      const usdSum = usd.reduce((s, x) => s + x, 0);
      span.forEach((ms, k) => {
        const share = usdSum > 0 ? (total * usd[k]) / usdSum : total / span.length;
        direct.set(utcDayOf(ms), { basis: 'spread', b00Start: a.b00!, b00End: b.b00!, direct: share, from: a.day, to: b.day });
      });
      warnings.push({ dedupeKey: `hype:balance_gap:${a.day}`, detail: { from: a.day, to: b.day, days: span.length, b00_start: a.b00, b00_end: b.b00, direct_hype: total } });
    }
    if (brokenPairs.length > 0) notes.push(`fills_only for the days of the balance pair(s) ${brokenPairs.join(', ')}: a day's fill size is unknown (history rows, or before the API's fills), never guessed`);

    const price = dailyMeanChainPrice(await ctx.chainHourPrices(ref, windowStart, todayStart), windowStart, todayStart);
    const firstReadingDay = readings[0].dayStartMs;
    const lastReadingDay = readings[readings.length - 1].dayStartMs;
    const points: DailyPoint[] = [];
    const unpriced: string[] = [];
    const noBuys: string[] = [];
    const count = { measured: 0, spread: 0, fills_only: 0 };
    for (let ms = windowStart; ms < todayStart && ms < lastReadingDay; ms += DAY_MS) {
      const day = utcDayOf(ms);
      const fee = buys.days.get(day);
      if (fee === undefined) {
        noBuys.push(day);
        continue;
      }
      const d = ms >= firstReadingDay ? direct.get(day) : undefined;
      if (d === undefined) {
        count.fills_only++;
        points.push({ day, value: fee.netUsd, coverage: { basis: 'fills_only' }, slice: { basis: 'fills_only', b00_start: null, b00_end: null, fill_sz: fee.sz, direct_hype: null, price: null, fee_buys: fee.netUsd } });
        continue;
      }
      if (d.direct < 0) warnings.push({ dedupeKey: `hype:direct_negative:${day}`, detail: { day, direct_hype: d.direct, b00_start: d.b00Start, b00_end: d.b00End, fill_sz: fee.sz, basis: d.basis } });
      const p = price.get(day);
      if (p === undefined) {
        unpriced.push(day);
        continue;
      }
      count[d.basis]++;
      points.push({
        day,
        value: fee.netUsd + d.direct * p,
        // Ruling R11: the row's coverage; a spread day carries the gap's bounds (the readings' days).
        coverage: d.basis === 'spread' ? { basis: 'spread', from: d.from, to: d.to } : { basis: 'measured' },
        slice: { basis: d.basis, b00_start: d.b00Start, b00_end: d.b00End, fill_sz: fee.sz, direct_hype: d.direct, price: p, fee_buys: fee.netUsd },
      });
    }
    if (noBuys.length > 0) notes.push(`no fee buys (no fills, no history row) for ${noBuys.join(', ')}: not written`);
    if (unpriced.length > 0) notes.push(`no price (fewer than 24 hours of ${ref}) for ${unpriced.join(', ')}`);
    const detail = [
      `hyperliquid spotClearinghouseState ${fund} ${BALANCE_COIN}: ${readings.length} reading(s) of ${balanceMetric} and the live ${live}, rolled back to 00:00Z by userFillsByTime ${pair} buys, priced at the day mean of ${ref}; ${count.measured} measured, ${count.spread} spread, ${count.fills_only} fills_only`,
      ...buys.notes,
      ...notes,
    ].join('; ');
    return { kind: 'daily_series', points, detail, token: USD_TOKEN, ...(warnings.length > 0 ? { warnings } : {}) };
  },
};

/** Ruling R17: a burn day over 10x the median of at least 3 other written days, or over 1,000,000 HYPE, warns. */
const BURN_SPIKE_MEDIAN_X = 10;
const BURN_SPIKE_MIN_OTHERS = 3;
const BURN_SPIKE_ABS_HYPE = 1_000_000;
/** Two supply readings further apart than this are a gap (ruling R10): a nightly pair is ~24 h, a late or early run a few more. */
const GAP_MS = 36 * 3_600_000;
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Phase 3 R5 (RET-252, spec §4.3, §4.4): HYPE burned per closed UTC day, from the fall in the token's gross spot
 * totalSupply between readings (`burnsByDay`, spread over the time between them, so a missed night spreads evenly),
 * priced at the day's mean hourly price of `hyperliquid:spot/<pair>`; `amount` is the HYPE.
 *
 * - Readings: the stored `supply_metric` levels (`hype.gross_supply`, detail `spotMetaAndAssetCtxs <pair>: total <n>`)
 *   plus one live read now. Before the first stored one (or the live read, when none is stored), the `history_metric`
 *   levels (`hype.total_supply`) whose detail records the total (`spotMetaAndAssetCtxs <pair>: total <n> less ...`):
 *   the total, never the row's value (which is net of the fund and the dead addresses). Read only when the window
 *   starts before the first gross reading.
 * - Signed: a supply rise is a negative day, written as measured, and warns `hype:supply_rise:<day>`.
 * - A day is written only with a reading at or before its start and one at or after its end, and its 24 hourly prices
 *   (an unpriced day is named in the detail). Window: the run's backfill days, else `days` (7).
 */
const supplyBurnDaily: AdapterDef = {
  name: 'hype.supply_burn_daily',
  needsRpc: false,
  computedFrom: ['hype.gross_supply'],
  // Ruling R9 + final review M2: every night re-reads the last 7 closed days, exactly the window. writeApiFlow's range
  // is the cursor's day + 1 less revisionDays (the night's new day plus revisionDays written days), so days - 1.
  revisionDays: (p) => number(p, 'days', 7) - 1,
  // Ruling R16: written as measured, never clamped; a negative day is stored (and warns).
  signed: () => true,
  paramsDoc:
    "supply_metric: the stored level of HYPE's gross totalSupply (hype.gross_supply, e.g. hype_supply_gross), history_metric?: the stored total_supply level (hype.total_supply) whose detail records the total, for times before the first supply_metric reading, days?: closed UTC days written (default 7; a backfill run writes its own), token?: the Hyperliquid token id (default the asset's external_ids.hyperliquid_token), url?: the info API. The fall in the gross totalSupply between readings, spread over the time between them (a rise is a negative day and warns), in HYPE, at the day's mean hourly price of hyperliquid:spot/<pair>.",
  validateParams(p) {
    const out = unknownParams(p, ['supply_metric', 'history_metric', 'days', 'token', 'url']);
    if (p.supply_metric === undefined) out.push('supply_metric is required (the stored hype_supply_gross level)');
    else if (!(typeof p.supply_metric === 'string' && p.supply_metric !== '')) out.push('supply_metric must be a metric key');
    if (p.history_metric !== undefined && !(typeof p.history_metric === 'string' && p.history_metric !== '')) out.push('history_metric must be a metric key');
    if (p.days !== undefined && !(typeof p.days === 'number' && Number.isInteger(p.days) && p.days >= 1)) out.push('days must be a positive integer');
    if (p.token !== undefined && !(typeof p.token === 'string' && p.token !== '')) out.push('token must be a token id string');
    if (p.url !== undefined && !isHttpsUrl(p.url)) out.push('url must be an https URL');
    return out;
  },
  async run(ctx, params) {
    const supplyMetric = text(params, 'supply_metric', '');
    if (supplyMetric === '') throw new Error('params.supply_metric (the stored level hype.gross_supply writes, e.g. hype_supply_gross) is required');
    if (!ctx.observations) throw new Error('this adapter reads the stored supply readings (stored observations); the run gave it none');
    if (!ctx.chainHourPrices) throw new Error('this adapter prices from the stored chain prices; the run gave it none');
    const tokenId = text(params, 'token', ctx.asset.external_ids.hyperliquid_token ?? '');
    if (tokenId === '') throw new Error('no token id: set params.token or external_ids.hyperliquid_token');
    const historyMetric = typeof params.history_metric === 'string' && params.history_metric !== '' ? params.history_metric : null;
    const days = ctx.backfillDays ?? number(params, 'days', 7);
    const nowMs = Date.parse(ctx.nowIso);
    const todayStart = Math.floor(nowMs / DAY_MS) * DAY_MS;
    const windowStart = todayStart - days * DAY_MS;

    const live = await totalSupply(ctx, params, tokenId);
    const ref = `hyperliquid:spot/${live.pair}`;
    const pairRe = escapeRegExp(live.pair);
    // The gross readings: hype.gross_supply's rows of this pair (its detail is exactly the total), plus the live read.
    const grossShape = new RegExp(`^spotMetaAndAssetCtxs ${pairRe}: total [0-9.]+$`);
    const stored: SupplyReading[] = (await ctx.observations(supplyMetric))
      .filter((o) => o.periodDays === null && grossShape.test(o.sourceDetail ?? '') && Date.parse(o.observedAt) <= nowMs)
      .map((o) => ({ ms: Date.parse(o.observedAt), supply: o.value }));
    const firstGrossMs = Math.min(nowMs, ...stored.map((r) => r.ms));

    // The history: total_supply's recorded totals before the first gross reading, read only when the window needs them.
    const history: SupplyReading[] = [];
    if (historyMetric !== null && windowStart < firstGrossMs) {
      const totalShape = new RegExp(`^spotMetaAndAssetCtxs ${pairRe}: total ([0-9.]+) less `);
      for (const o of await ctx.observations(historyMetric)) {
        if (o.periodDays !== null) continue;
        const m = totalShape.exec(o.sourceDetail ?? '');
        const ms = Date.parse(o.observedAt);
        if (m === null || ms >= firstGrossMs) continue;
        history.push({ ms, supply: Number(m[1]) });
      }
    }

    const readings = [...history, ...stored, { ms: nowMs, supply: live.total }].sort((a, b) => a.ms - b.ms);
    const burned = burnsByDay(readings, { onRise: 'signed' });
    const price = dailyMeanChainPrice(await ctx.chainHourPrices(ref, windowStart, todayStart), windowStart, todayStart);

    const points: DailyPoint[] = [];
    const warnings: AdapterWarning[] = [];
    const unpriced: string[] = [];
    for (let ms = windowStart; ms < todayStart; ms += DAY_MS) {
      const day = utcDayOf(ms);
      const tokens = burned.get(day);
      if (tokens === undefined) continue;
      if (tokens < 0) warnings.push({ dedupeKey: `hype:supply_rise:${day}`, detail: { day, burned_hype: tokens } });
      const p = price.get(day);
      if (p === undefined) {
        unpriced.push(day);
        continue;
      }
      points.push({ day, value: tokens * p, amount: tokens });
    }

    // Ruling R17: a fall far beyond the run's other days (the fund's own HYPE burned or moved off the books would show
    // here and double count with af_buyback) warns; the value is written as measured. Triggers: over 10x the median of the
    // other written days (at least 3 of them, median above 0), or over 1,000,000 HYPE.
    for (const point of points) {
      const others = points.filter((q) => q !== point).map((q) => q.amount!).sort((a, b) => a - b);
      const median = others.length === 0 ? null : others.length % 2 === 1 ? others[(others.length - 1) / 2] : (others[others.length / 2 - 1] + others[others.length / 2]) / 2;
      const ratio = others.length >= BURN_SPIKE_MIN_OTHERS && median !== null && median > 0 && point.amount! > BURN_SPIKE_MEDIAN_X * median;
      const absolute = point.amount! > BURN_SPIKE_ABS_HYPE;
      if (ratio || absolute) {
        warnings.push({ dedupeKey: `hype:burn_spike:${point.day}`, detail: { day: point.day, burned_hype: point.amount!, median_other_days_hype: median, other_days: others.length, trigger: ratio && absolute ? 'median_and_absolute' : ratio ? 'median' : 'absolute' } });
      }
    }

    // Ruling R10 (spec §4.4): each written day names the readings around it. A pair more than 36 h apart is a gap: its
    // fall is spread evenly over it, its days are 'spread' (a day straddling two pairs is 'spread' if either is), and it
    // warns once, `hype:supply_gap:<day of the earlier reading>`.
    const pairs: { a: SupplyReading; b: SupplyReading; gap: boolean }[] = [];
    for (let i = 1; i < readings.length; i++) {
      if (readings[i].ms > readings[i - 1].ms) pairs.push({ a: readings[i - 1], b: readings[i], gap: readings[i].ms - readings[i - 1].ms > GAP_MS });
    }
    const flagged = new Set<(typeof pairs)[number]>();
    for (const point of points) {
      const start = Date.parse(`${point.day}T00:00:00Z`);
      const around = pairs.filter((q) => Math.max(q.a.ms, start) < Math.min(q.b.ms, start + DAY_MS));
      const spread = around.some((q) => q.gap);
      for (const q of around) if (q.gap) flagged.add(q);
      point.slice = { basis: spread ? 'spread' : 'measured', from: new Date(around[0].a.ms).toISOString(), to: new Date(around[around.length - 1].b.ms).toISOString() };
      // Ruling R11: the same marks are the row's coverage.
      point.coverage = point.slice;
    }
    const gaps: string[] = [];
    for (const q of pairs) {
      if (!flagged.has(q)) continue;
      const from = new Date(q.a.ms).toISOString();
      const to = new Date(q.b.ms).toISOString();
      warnings.push({ dedupeKey: `hype:supply_gap:${utcDayOf(q.a.ms)}`, detail: { from, to, hours: (q.b.ms - q.a.ms) / 3_600_000, spread_hype: q.a.supply - q.b.supply } });
      gaps.push(`${utcDayOf(q.a.ms)} -> ${utcDayOf(q.b.ms)} spread evenly over ${Math.floor(q.b.ms / DAY_MS) - Math.floor(q.a.ms / DAY_MS)} days`);
    }
    const detail = [
      `hyperliquid spotMetaAndAssetCtxs ${live.pair} totalSupply: ${points.length} days from ${stored.length} readings of ${supplyMetric} and the live ${live.total}, the fall spread over the time between readings (a rise is a negative day), priced at the day mean of ${ref}`,
      ...(history.length > 0 ? [`${history.length} reading(s) of ${historyMetric}'s recorded total before the first ${supplyMetric} reading`] : []),
      ...(gaps.length > 0 ? [`gap(s): ${gaps.join(', ')}`] : []),
      ...(unpriced.length > 0 ? [`no price (fewer than 24 hours of ${ref}) for ${unpriced.join(', ')}`] : []),
    ].join('; ');
    return {
      kind: 'daily_series',
      points,
      detail,
      token: { tokenRef: ref, symbol: live.symbol, decimals: null, coingeckoId: null },
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  },
};

export const hypeAdapters: AdapterDef[] = [totalSupplyLessHeld, circulatingSupply, stakedSupply, emissionRateAnnual, reserveYieldPayments, spotBalance, grossSupply, fundFeeBuysDaily, fundFeeInflowDaily, supplyBurnDaily];
