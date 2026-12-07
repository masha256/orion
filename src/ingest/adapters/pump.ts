import { solanaTokenRef, USD_TOKEN, type TokenInfo } from '../../db/prices.js';
import { closedDays, dayStartMs } from '../solana/boundary.js';
import { decodeAmmGlobalConfig, decodeBuybackVault, decodeGlobal, lamportBalances, parseClaimEvents, SOL_MINT, sweepBuybackAmounts, USDC_MINT } from '../solana/pumpDecode.js';
import { solanaReader, type Boundary, type SolanaAccountData, type SolanaReader } from '../solana/reader.js';
import { addDays } from '../time.js';
import { DEFAULT_SOL_RPC_ENV, solanaRpcUrl } from '../transport/solana.js';
import type { AdapterWarning, DailyPoint, SourceContext, SourceValue } from '../types.js';
import { intIn } from './dates.js';
import { metricOf } from './pool.js';
import type { AdapterDef, AdapterValidateContext } from './registry.js';
import { dailyMeanChainPrice } from './solana.js';

/**
 * PUMP's revenue read where pump.fun's fees drain to on Solana (Phase 3 R6, RET-22), over our own RPC only
 * (`ORION_SOL_RPC_URL`; the reader refuses a pump.fun host before any request, R8). Each adapter computes closed UTC days
 * between day boundaries (`SolanaReader.dayBoundary`: the first block at/after 00:00:00Z), never from run-time deltas,
 * and only the days of its window its metric does not already hold plus yesterday, at most `max_scan_days` a run
 * (`planScanDays`, Rulings R4, R10).
 * One reader per adapter run, used sequentially. SOL lines carry token SOL: `amount` in SOL, `value` = amount × the
 * day's mean of its 24 hourly SOL/USD chain prices (`params.price_ref`, in the asset's config hash: Ruling R3).
 */

const MS_PER_DAY = 86_400_000;
const LAMPORTS_PER_SOL = 1e9;
const DEFAULT_DAYS = 3;
export const DEFAULT_MAX_SCAN_DAYS = 3;
export const MAX_SCAN_DAYS = 400;
export const SOL_REF = solanaTokenRef(SOL_MINT);
export const SOL_TOKEN: TokenInfo = { tokenRef: SOL_REF, symbol: 'SOL', decimals: 9, coingeckoId: null };

// ---- shared by the pump adapters -------------------------------------------------------------------------------------

const isName = (x: unknown): x is string => typeof x === 'string' && /^[a-z0-9_]+$/.test(x);

/** Common param checks: unknown keys, `days`, `max_scan_days`, `rpc_url_env`, and `price_ref` = the SOL ref with a prices.yaml entry. */
export function commonParamIssues(p: Record<string, unknown>, known: string[], ctx?: AdapterValidateContext, opts: { priceRef?: boolean } = {}): string[] {
  const out = Object.keys(p).filter((k) => ![...known, 'days', 'max_scan_days', 'rpc_url_env', ...(opts.priceRef === false ? [] : ['price_ref'])].includes(k)).map((k) => `unknown param "${k}"`);
  if (p.days !== undefined && !(Number.isInteger(p.days) && (p.days as number) >= 1)) out.push('days must be a whole number of days, at least 1');
  if (p.max_scan_days !== undefined && !intIn(p.max_scan_days, 1, MAX_SCAN_DAYS)) out.push(`max_scan_days: an integer 1..${MAX_SCAN_DAYS}, not ${JSON.stringify(p.max_scan_days)}`);
  if (p.rpc_url_env !== undefined && !(typeof p.rpc_url_env === 'string' && /^[A-Z][A-Z0-9_]*$/.test(p.rpc_url_env))) out.push('rpc_url_env must be an environment variable name');
  if (opts.priceRef !== false) {
    if (p.price_ref !== SOL_REF) out.push(`price_ref must be ${SOL_REF} (the SOL ref: the series is in SOL)`);
    else if (ctx?.prices && ctx.prices.size > 0 && !ctx.prices.has(SOL_REF)) out.push(`price_ref ${SOL_REF} has no entry in prices.yaml`);
  }
  return out;
}

/** The run's one reader, over `rpc_url_env` (default ORION_SOL_RPC_URL); a pump.fun host is refused before any request. */
export function pumpReader(ctx: SourceContext, params: Record<string, unknown>): SolanaReader {
  const env = typeof params.rpc_url_env === 'string' ? params.rpc_url_env : DEFAULT_SOL_RPC_ENV;
  return solanaReader(ctx.http, solanaRpcUrl(ctx.env, env));
}

export interface DayPlan {
  /** The closed days of the window on or after `firstDay`, oldest first. */
  window: string[];
  /** The window days the metric already holds and this run does not read again (R4; yesterday is never one). */
  stored: string[];
  /** The days to compute, oldest first: the oldest missing ones and yesterday, at most `max_scan_days`. */
  todo: string[];
  /** Missing window days past the cap, left for later runs. */
  remaining: number;
  /** Window days before `firstDay`: never computed, never written. */
  beforeFirst: number;
}

/**
 * The days a pump adapter computes this run (Rulings R4, R10; the pool scan's planner): the closed UTC days of the
 * window (`ctx.backfillDays` on a backfill, else `params.days`, default 3) that the adapter's own metric does not hold,
 * plus yesterday always (so a rerun's series is never empty), oldest first, capped at `params.max_scan_days` (default 3):
 * yesterday and the oldest missing days up to the cap, so the cap never drops yesterday. The metric is the one whose
 * source carries these params (`metricOf`, as the pool scan). Days before `opts.firstDay` (a source's first measurable
 * day, as the pool scan's `since`) leave the window before the cap, so they never take a later day's place.
 */
export async function planScanDays(ctx: SourceContext, name: string, params: Record<string, unknown>, opts: { firstDay?: string } = {}): Promise<DayPlan> {
  const n = ctx.backfillDays ?? (typeof params.days === 'number' ? params.days : DEFAULT_DAYS);
  const all = closedDays(ctx.nowIso, n);
  const ok = (d: string) => opts.firstDay === undefined || d >= opts.firstDay;
  const window = all.filter(ok);
  const yesterday = closedDays(ctx.nowIso, 1)[0]!;
  const last = ok(yesterday) ? [yesterday] : [];
  const have = ctx.storedFlowDays ? await ctx.storedFlowDays(metricOf(ctx, name, params)) : new Set<string>();
  const missing = window.filter((d) => d !== yesterday && !have.has(d));
  const cap = typeof params.max_scan_days === 'number' ? params.max_scan_days : DEFAULT_MAX_SCAN_DAYS;
  const todo = [...missing.slice(0, cap - last.length), ...last].sort();
  return {
    window, stored: window.filter((d) => d !== yesterday && have.has(d)), todo,
    remaining: missing.length - (todo.length - last.length), beforeFirst: all.length - window.length,
  };
}

/**
 * Each day's mean SOL/USD (all 24 chain hours of `ref`, else none), read once for the span of `days`; the days without one
 * are `unpriced` and are not read from the chain at all.
 */
export async function solDayPrices(ctx: SourceContext, ref: string, days: string[]): Promise<{ priced: Map<string, number>; unpriced: string[] }> {
  if (days.length === 0) return { priced: new Map(), unpriced: [] };
  if (!ctx.chainHourPrices) throw new Error('this adapter prices from the stored chain prices; the run gave it none');
  const fromMs = dayStartMs(days[0]!);
  const toMs = dayStartMs(days[days.length - 1]!) + MS_PER_DAY;
  const mean = dailyMeanChainPrice(await ctx.chainHourPrices(ref, fromMs, toMs), fromMs, toMs);
  const priced = new Map<string, number>();
  const unpriced: string[] = [];
  for (const d of days) {
    const p = mean.get(d);
    if (p === undefined) unpriced.push(d);
    else priced.set(d, p);
  }
  return { priced, unpriced };
}

/** B(d) for each day, read once per run. */
export function boundaries(reader: SolanaReader): (day: string) => Promise<Boundary> {
  const memo = new Map<string, Promise<Boundary>>();
  return (day) => {
    let b = memo.get(day);
    if (!b) {
      b = reader.dayBoundary(dayStartMs(day));
      memo.set(day, b);
    }
    return b;
  };
}

/**
 * An account's lamports at a boundary: its postBalance in its newest successful tx before the boundary block (R5). The
 * fetched tx itself must have succeeded and sit before the boundary slot, whatever its signature row said.
 */
export async function lamportsAt(reader: SolanaReader, address: string, label: string, at: Boundary): Promise<bigint> {
  const last = await reader.lastSuccessBefore(address, at);
  if (last === null) throw new Error(`pump: ${label} ${address} has no successful transaction before slot ${at.slot}`);
  const tx = await reader.transaction(last.signature);
  if (tx === null) throw new Error(`pump: transaction ${last.signature} of ${label} ${address} was not found`);
  if (tx.meta?.err !== null) throw new Error(`pump: transaction ${last.signature} of ${label} ${address} failed on chain (${JSON.stringify(tx.meta?.err ?? 'no meta')}), its signature row said it succeeded`);
  if (!(typeof tx.slot === 'number' && tx.slot < at.slot)) throw new Error(`pump: transaction ${last.signature} of ${label} ${address} is at slot ${tx.slot}, not before the boundary slot ${at.slot}`);
  const b = lamportBalances(tx).get(address);
  if (b === undefined) throw new Error(`pump: transaction ${last.signature} does not hold ${label} ${address}`);
  return b.post;
}

/** A lamport figure as a JSON number: exact below 2^53 (9M SOL), refused above. */
function lamportsJson(v: bigint, what: string): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`pump: ${what} ${v} lamports is past a safe JSON number`);
  return n;
}

const list = (xs: string[]) => (xs.length === 0 ? 'none' : xs.join(', '));

// ---- pump.curve_fees_daily -------------------------------------------------------------------------------------------

const CURVE = 'pump.curve_fees_daily';

function validateCurve(p: Record<string, unknown>, ctx?: AdapterValidateContext): string[] {
  const out = commonParamIssues(p, ['global', 'vaults', 'sweeper'], ctx);
  if (!isName(p.global)) out.push('global must be a contract name');
  if (!isName(p.sweeper)) out.push('sweeper must be a contract name');
  if (!Array.isArray(p.vaults) || p.vaults.length !== 8 || !p.vaults.every(isName)) out.push('vaults must be a list of 8 contract names');
  else if (new Set(p.vaults).size !== p.vaults.length) out.push('vaults must not name a contract twice');
  return out;
}

interface VaultRef {
  name: string;
  address: string;
}

/** The 8 vaults' state in one read: decoded (each by name) with the read's context slot. */
async function readVaults(reader: SolanaReader, vaults: VaultRef[], extra: string[] = []) {
  const { slot, values } = await reader.accounts([...extra, ...vaults.map((v) => v.address)]);
  return { slot, extra: values.slice(0, extra.length), vaults: values.slice(extra.length) };
}

/**
 * Each vault's total_claimed, decoded by name: a missing account or a bad layout fails the read, and so does (when
 * `sweeper` is given) an authority other than the configured sweeper: the days are scanned for its sweeps only.
 */
function decodeVaults(vaults: VaultRef[], values: (SolanaAccountData | null)[], sweeper?: VaultRef): bigint[] {
  return vaults.map((v, i) => {
    const a = values[i];
    if (!a) throw new Error(`pump: ${v.name} ${v.address}: no account`);
    const vault = decodeBuybackVault(a.data, `${v.name} ${v.address}`);
    if (sweeper && vault.authority !== sweeper.address) {
      throw new Error(`pump: ${v.name} ${v.address}: authority ${vault.authority} is not the sweeper ${sweeper.name} ${sweeper.address} (rotation?)`);
    }
    return vault.totalClaimed;
  });
}

/**
 * Σ lamports the sweeper's successful txs in `sigs` swept out of the configured vaults. A sweep of any other vault fails,
 * and so does a tx in which a configured vault loses lamports with no SweepBuyback event for it (the outflow would
 * otherwise go uncounted).
 */
async function sweptBy(reader: SolanaReader, sigs: { signature: string; err: unknown }[], vaults: VaultRef[]): Promise<{ lamports: bigint; sweeps: number }> {
  const known = new Set(vaults.map((v) => v.address));
  let lamports = 0n;
  let sweeps = 0;
  for (const s of sigs) {
    if (s.err !== null) continue;
    const tx = await reader.transaction(s.signature);
    if (tx === null) throw new Error(`pump: sweeper transaction ${s.signature} was not found`);
    const moved = sweepBuybackAmounts(tx);
    const balances = lamportBalances(tx);
    for (const v of vaults) {
      const b = balances.get(v.address);
      if (b && b.pre > b.post && !moved.has(v.address)) {
        throw new Error(`pump: sweeper tx ${s.signature}: ${v.name} ${v.address} lost ${b.pre - b.post} lamports with no SweepBuyback event for it`);
      }
    }
    for (const [vault, amount] of moved) {
      if (!known.has(vault)) throw new Error(`pump: tx ${s.signature} swept ${vault}, not a configured vault (rotation?)`);
      lamports += amount;
    }
    if (moved.size > 0) sweeps++;
  }
  return { lamports, sweeps };
}

/**
 * The bonding curve's protocol fee per closed UTC day, in SOL (spec §4, Rulings R5, R6). The curve pays its buyback half
 * into 8 BuybackVaults (Global `buyback_fee_recipients`, checked against the config every run); the sweeper moves it out
 * with SweepBuyback. Day d's vault inflow = Σ SweepBuyback lamports in the sweeper's successful txs with slot in
 * [B(d), B(d+1)) + Σ over the vaults of (lamports(B(d+1)) − lamports(B(d))), each lamports(B) the vault's postBalance in
 * its newest successful tx before the boundary block; grossed up × 10000 / Global `buyback_basis_points` (read now).
 * The sweeper assumption is checked live (R6): the vaults are read at the start and the end of the run, and the
 * sweeper's sweeps between the two reads' slots must equal the vaults' Δtotal_claimed to the lamport; otherwise another
 * signer moved vault lamports and the read fails. Each day's slice says `basis: 'sweeper_scan'`.
 */
async function curveFeesDaily(ctx: SourceContext, params: Record<string, unknown>): Promise<SourceValue> {
  const issues = validateCurve(params);
  if (issues.length > 0) throw new Error(`params: ${issues.join('; ')}`);
  const globalName = params.global as string;
  const global = ctx.contract(globalName);
  const vaults: VaultRef[] = (params.vaults as string[]).map((name) => ({ name, address: ctx.contract(name) }));
  const sweeperRef: VaultRef = { name: params.sweeper as string, address: ctx.contract(params.sweeper as string) };
  const sweeper = sweeperRef.address;
  const reader = pumpReader(ctx, params);

  // 1. Global and the vaults, now: the vault list must be the config's, and bps is read on chain every run.
  const start = await readVaults(reader, vaults, [global]);
  const g = start.extra[0];
  if (!g) throw new Error(`pump: ${globalName} ${global}: no account`);
  const decoded = decodeGlobal(g.data, `pump Global ${globalName} ${global}`);
  const differ = vaults.flatMap((v, i) => (decoded.buybackFeeRecipients[i] === v.address ? [] : [`${v.name}: config ${v.address}, Global ${decoded.buybackFeeRecipients[i]}`]));
  if (differ.length > 0) throw new Error(`pump: Global buyback_fee_recipients differ from config (rotation?): ${differ.join('; ')}`);
  const startTotals = decodeVaults(vaults, start.vaults, sweeperRef);
  const bps = decoded.buybackBps;

  // 2. The days to compute (R4, R10), priced first: an unpriced day is not read from the chain.
  const plan = await planScanDays(ctx, CURVE, params);
  const { priced, unpriced } = await solDayPrices(ctx, params.price_ref as string, plan.todo);
  if (priced.size === 0) throw new Error(`no day has its 24 chain prices of ${SOL_REF} (${unpriced.join(', ')}); no day was priced`);

  const boundary = boundaries(reader);
  const lamports = new Map<string, Promise<bigint>>();
  const vaultLamports = (v: VaultRef, b: Boundary) => {
    const key = `${v.address}@${b.slot}`;
    let p = lamports.get(key);
    if (!p) {
      p = lamportsAt(reader, v.address, v.name, b);
      lamports.set(key, p);
    }
    return p;
  };
  const points: DailyPoint[] = [];
  for (const day of plan.todo) {
    const price = priced.get(day);
    if (price === undefined) continue;
    const b0 = await boundary(day);
    const b1 = await boundary(addDays(day, 1));
    let balanceChange = 0n;
    for (const v of vaults) {
      const before = await vaultLamports(v, b0);
      balanceChange += (await vaultLamports(v, b1)) - before;
    }
    const swept = await sweptBy(reader, await reader.signaturesBetween(sweeper, b0, b1), vaults);
    const inflow = swept.lamports + balanceChange;
    if (inflow < 0n) throw new Error(`pump: vault inflow on ${day} is negative (${inflow} lamports: sweeps ${swept.lamports}, balances ${balanceChange})`);
    const sol = (Number(inflow) * 10_000) / bps / LAMPORTS_PER_SOL;
    points.push({
      day, value: sol * price, amount: sol,
      slice: {
        basis: 'sweeper_scan', vault_inflow_lamports: lamportsJson(inflow, 'inflow'), sweep_lamports: lamportsJson(swept.lamports, 'sweeps'),
        balance_change_lamports: lamportsJson(balanceChange, 'balance change'), sweeps: swept.sweeps, buyback_bps: bps, boundary_slots: [b0.slot, b1.slot],
      },
    });
  }

  // 3. The live sweeper check (R6): every lamport the counters say was swept since the start read is the sweeper's.
  const end = await readVaults(reader, vaults);
  const endTotals = decodeVaults(vaults, end.vaults);
  if (end.slot < start.slot) throw new Error(`pump: the end read's slot ${end.slot} is before the start read's ${start.slot}`);
  const counted = endTotals.reduce((s, t, i) => s + (t - startTotals[i]!), 0n);
  const between = await sweptBy(reader, await reader.signaturesInSlots(sweeper, start.slot, end.slot), vaults);
  if (between.lamports !== counted) {
    throw new Error(`pump: another signer moved BuybackVault lamports (sweeps by ${sweeper} ${between.lamports}, Δtotal_claimed ${counted}, slots ${start.slot}..${end.slot})`);
  }

  const computed = points.map((p) => p.day);
  const left = plan.remaining > 0 ? `; ${plan.remaining} missing day${plan.remaining === 1 ? '' : 's'} left for later runs (max_scan_days)` : '';
  const miss = unpriced.length > 0 ? `; no price (fewer than 24 chain hours of ${SOL_REF}) for ${unpriced.join(', ')}` : '';
  return {
    kind: 'daily_series',
    points,
    token: SOL_TOKEN,
    detail:
      `pump curve fees (SOL, basis sweeper_scan): days ${list(computed)}; already stored: ${list(plan.stored)}${left}${miss}; ` +
      `buyback_basis_points ${bps} (Global at slot ${start.slot}); ` +
      `sweeper check: ${between.sweeps} sweep${between.sweeps === 1 ? '' : 's'} by ${sweeper} moved ${between.lamports} lamports = Δtotal_claimed over slots ${start.slot}..${end.slot}; ` +
      `${reader.stats.requests} RPC requests`,
  };
}

// ---- pump.pumpswap_fees_daily ----------------------------------------------------------------------------------------

const PUMPSWAP = 'pump.pumpswap_fees_daily';
const SWAP_MINTS = { sol: { mint: SOL_MINT, decimals: 9 }, usdc: { mint: USDC_MINT, decimals: 6 } } as const;
type SwapMint = keyof typeof SWAP_MINTS;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function validateSwap(p: Record<string, unknown>, ctx?: AdapterValidateContext): string[] {
  const out = commonParamIssues(p, ['global_config', 'claimer', 'scan_account', 'recipients', 'mint', 'valid_from'], ctx, { priceRef: p.mint !== 'usdc' });
  for (const k of ['global_config', 'claimer', 'scan_account']) if (!isName(p[k])) out.push(`${k} must be a contract name`);
  if (!Array.isArray(p.recipients) || p.recipients.length !== 8 || !p.recipients.every(isName)) out.push('recipients must be a list of 8 contract names');
  else if (new Set(p.recipients).size !== p.recipients.length) out.push('recipients must not name a contract twice');
  if (p.mint !== 'sol' && p.mint !== 'usdc') out.push('mint must be sol or usdc');
  const v = p.valid_from;
  if (!(typeof v === 'string' && ISO_INSTANT.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === `${v.slice(0, 19)}.000Z`)) out.push('valid_from must be an ISO instant like 2026-11-25T21:10:00Z');
  return out;
}

/** The first UTC day that starts at or after `validFrom`. */
function firstDayFrom(validFrom: string): string {
  const day = validFrom.slice(0, 10);
  return Date.parse(validFrom) === dayStartMs(day) ? day : addDays(day, 1);
}

/** raw × 10000 / (10000 − bps) / 10^decimals, in integers up to the last division. */
function grossUp(raw: bigint, bps: number, decimals: number): number {
  const den = BigInt(10_000 - bps);
  const scaled = raw * 10_000n;
  return (Number(scaled / den) + Number(scaled % den) / Number(den)) / 10 ** decimals;
}

interface ClaimDay {
  claimedRaw: bigint;
  claimEvents: number;
  claimTxs: number;
  otherMints: number;
  unmatched: number;
  /** Every ClaimProtocolFees event of the day, whatever its mint. */
  events: number;
}

/**
 * Σ the day's claims of `mint` to the claimer from a configured recipient, over the scan account's successful txs in
 * [B(d), B(d+1)). Each tx read is checked: found, the signature asked for, inside the day's slots, and successful as
 * its signature row said (getTransaction's answer is otherwise unchecked).
 */
async function claimDay(reader: SolanaReader, scan: string, b0: Boundary, b1: Boundary, day: string, want: { mint: string; sister: string; claimer: string; recipients: Set<string> }): Promise<ClaimDay> {
  const out: ClaimDay = { claimedRaw: 0n, claimEvents: 0, claimTxs: 0, otherMints: 0, unmatched: 0, events: 0 };
  for (const s of await reader.signaturesBetween(scan, b0, b1)) {
    if (s.err !== null) continue;
    const tx = await reader.transaction(s.signature);
    if (tx === null) throw new Error(`pump: claim transaction ${s.signature} was not found`);
    const got = Array.isArray(tx.transaction?.signatures) ? tx.transaction.signatures[0] : undefined;
    if (got !== s.signature) throw new Error(`pump: getTransaction ${s.signature} answered transaction ${String(got)}`);
    if (!(typeof tx.slot === 'number' && tx.slot >= b0.slot && tx.slot < b1.slot)) throw new Error(`pump: claim transaction ${s.signature} is at slot ${tx.slot}, not in day ${day}'s slots ${b0.slot}..${b1.slot}`);
    if (tx.meta?.err !== null) throw new Error(`pump: claim transaction ${s.signature} failed on chain (${JSON.stringify(tx.meta?.err ?? 'no meta')}), its signature row said it succeeded`);
    const events = parseClaimEvents(tx);
    if (events.length > 0) out.claimTxs++;
    out.events += events.length;
    for (const e of events) {
      if (e.mint === want.mint) {
        if (e.destination === want.claimer && want.recipients.has(e.recipient)) {
          out.claimedRaw += e.amount;
          out.claimEvents++;
        } else out.unmatched++;
      } else if (e.mint !== want.sister) out.otherMints++;
    }
  }
  return out;
}

/** A raw token sum as a JSON number: exact below 2^53, refused above. */
function rawJson(v: bigint, what: string): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`pump: ${what} ${v} is past a safe JSON number`);
  return n;
}

/**
 * PumpSwap's protocol fee per closed UTC day from the ClaimProtocolFees events (spec §4, plan decision 1): the claimer
 * (C1oVom…) drains the 8 PumpSwap protocol fee recipients (GlobalConfig `protocol_fee_recipients`, checked against the
 * config every run) about every 10 minutes; its WSOL and USDC claims land in the same txs, all of which touch its WSOL
 * ATA (the `scan_account`; 89/89 sampled in scoping, every claim fixture), so one scan of that account per day finds
 * both. Two sources of this adapter, `mint: sol` and `mint: usdc`, write two metrics (each learns its own via metricOf):
 * Σ the day's events of that mint whose destination is the claimer and whose recipient is configured, grossed up × 10000
 * / (10000 − GlobalConfig `buyback_basis_points`, read now) for the buyback half paid at trade time (5000 → × 2).
 * `sol`: token SOL, valued at the day's mean SOL price (`price_ref`); `usdc`: dollars at par (usdNative). Native-SOL
 * claims (the curve's recipient half) and other mints are counted in the slice (`other_mints`), never valued; a claim of
 * the metric's mint to another destination or from an unconfigured recipient is counted (`unmatched_events`) and warned.
 * Days that start before `valid_from` (the scan account's first tx, 2026-11-25 21:10Z) are not written, never 0; a day
 * with no ClaimProtocolFees event at all fails (the claim path moved), never 0.
 *
 * Acceptance target (scoping, measured over all 649 AKJRX txs of the day; T9's acceptance tool checks it live): day
 * 2026-12-05, recipient half before gross-up, WSOL 1326.242727803 and USDC 11608.703766 (day-totals.json).
 */
async function pumpswapFeesDaily(ctx: SourceContext, params: Record<string, unknown>): Promise<SourceValue> {
  const issues = validateSwap(params);
  if (issues.length > 0) throw new Error(`params: ${issues.join('; ')}`);
  const mintKey = params.mint as SwapMint;
  const { mint, decimals } = SWAP_MINTS[mintKey];
  const sister = SWAP_MINTS[mintKey === 'sol' ? 'usdc' : 'sol'].mint;
  const validFrom = params.valid_from as string;
  const configName = params.global_config as string;
  const config = ctx.contract(configName);
  const claimer = ctx.contract(params.claimer as string);
  const scan = ctx.contract(params.scan_account as string);
  const recipients = (params.recipients as string[]).map((name) => ({ name, address: ctx.contract(name) }));

  // 1. The days (R4, R10), none before valid_from: a source with nothing to compute fails before any request.
  const plan = await planScanDays(ctx, PUMPSWAP, params, { firstDay: firstDayFrom(validFrom) });
  if (plan.todo.length === 0) throw new Error(`pump: no day of the window starts on or after valid_from ${validFrom}; nothing to compute`);
  const reader = pumpReader(ctx, params);

  // 2. GlobalConfig now: the recipient list must be the config's, and bps is read on chain every run.
  const { slot, values } = await reader.accounts([config]);
  const g = values[0];
  if (!g) throw new Error(`pump: ${configName} ${config}: no account`);
  const decoded = decodeAmmGlobalConfig(g.data, `PumpSwap GlobalConfig ${configName} ${config}`);
  const differ = recipients.flatMap((r, i) => (decoded.protocolFeeRecipients[i] === r.address ? [] : [`${r.name}: config ${r.address}, GlobalConfig ${decoded.protocolFeeRecipients[i]}`]));
  if (differ.length > 0) throw new Error(`pump: GlobalConfig protocol_fee_recipients differ from config (rotation?): ${differ.join('; ')}`);
  const bps = decoded.buybackBps;
  if (bps >= 10_000) throw new Error(`pump: GlobalConfig buyback_basis_points ${bps} leaves no recipient half to gross up`);

  // 3. SOL days are priced first: an unpriced day is not read from the chain. USDC is dollars.
  const prices = mintKey === 'sol' ? await solDayPrices(ctx, params.price_ref as string, plan.todo) : { priced: new Map(plan.todo.map((d) => [d, 1])), unpriced: [] as string[] };
  if (prices.priced.size === 0) throw new Error(`no day has its 24 chain prices of ${SOL_REF} (${prices.unpriced.join(', ')}); no day was priced`);

  const boundary = boundaries(reader);
  const want = { mint, sister, claimer, recipients: new Set(recipients.map((r) => r.address)) };
  const points: DailyPoint[] = [];
  const warnings: AdapterWarning[] = [];
  for (const day of plan.todo) {
    const price = prices.priced.get(day);
    if (price === undefined) continue;
    const b0 = await boundary(day);
    const b1 = await boundary(addDays(day, 1));
    const c = await claimDay(reader, scan, b0, b1, day, want);
    if (c.events === 0) throw new Error(`pump: no ClaimProtocolFees event on ${day} in ${scan}'s transactions (slots ${b0.slot}..${b1.slot}; the claim path moved?)`);
    const gross = grossUp(c.claimedRaw, bps, decimals);
    const slice = {
      basis: 'claim_events', mint, claimed_raw: rawJson(c.claimedRaw, `${day} claims`), claim_events: c.claimEvents, claim_txs: c.claimTxs,
      other_mints: c.otherMints, unmatched_events: c.unmatched, buyback_bps: bps, boundary_slots: [b0.slot, b1.slot],
    };
    points.push(mintKey === 'sol' ? { day, value: gross * price, amount: gross, slice } : { day, value: gross, slice });
    if (c.unmatched > 0) {
      warnings.push({ dedupeKey: `pumpswap:unmatched_claims:${day}`, detail: { day, mint, unmatched_events: c.unmatched, claimer, note: 'claims of this mint to another destination or from a recipient not in the config were not valued' } });
    }
  }

  const left = plan.remaining > 0 ? `; ${plan.remaining} missing day${plan.remaining === 1 ? '' : 's'} left for later runs (max_scan_days)` : '';
  const early = plan.beforeFirst > 0 ? `; ${plan.beforeFirst} day${plan.beforeFirst === 1 ? '' : 's'} before valid_from ${validFrom} not written` : '';
  const miss = prices.unpriced.length > 0 ? `; no price (fewer than 24 chain hours of ${SOL_REF}) for ${prices.unpriced.join(', ')}` : '';
  return {
    kind: 'daily_series',
    points,
    token: mintKey === 'sol' ? SOL_TOKEN : USD_TOKEN,
    detail:
      `pumpswap protocol fees (${mintKey}, ClaimProtocolFees to ${claimer} in ${scan}'s txs): days ${list(points.map((p) => p.day))}; already stored: ${list(plan.stored)}${left}${early}${miss}; ` +
      `buyback_basis_points ${bps} (GlobalConfig at slot ${slot}), × 10000/${10_000 - bps}; ${reader.stats.requests} RPC requests`,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export const pumpAdapters: AdapterDef[] = [
  {
    name: CURVE,
    needsRpc: false,
    paramsDoc:
      'global: contract name (pump Global), vaults: the 8 BuybackVault contract names in Global order, sweeper: contract name (the vaults\' SweepBuyback signer), ' +
      `price_ref: ${SOL_REF}, days? (3; a backfill's --backfill-days instead), max_scan_days? (1..400, default 3), rpc_url_env? (ORION_SOL_RPC_URL). ` +
      'Per run: yesterday and the oldest closed UTC days of the window not yet stored, at most max_scan_days; each day: the vaults\' inflow (sweeps + balance change between ' +
      'day boundaries) × 10000 / Global buyback_basis_points, in SOL, at the day\'s mean SOL price; the sweeper is checked against the vault counters every run.',
    validateParams: validateCurve,
    run: curveFeesDaily,
  },
  {
    name: PUMPSWAP,
    needsRpc: false,
    // The usdc source's claims are dollars at par (plan decision 2); the sol source's are SOL.
    usdNative: (p) => p.mint === 'usdc',
    paramsDoc:
      'global_config: contract name (PumpSwap GlobalConfig), claimer: contract name (the wallet the claims pay), scan_account: contract name (its WSOL ATA, whose txs ' +
      'hold every WSOL and USDC claim), recipients: the 8 protocol fee recipient contract names in GlobalConfig order, mint: sol | usdc, valid_from: ISO instant of ' +
      `the scan account's first tx (days starting before it are not written), price_ref: ${SOL_REF} (sol only), days? (3; a backfill's --backfill-days instead), ` +
      'max_scan_days? (1..400, default 3), rpc_url_env? (ORION_SOL_RPC_URL). Per day: Σ ClaimProtocolFees events of the mint to the claimer from a configured ' +
      'recipient between day boundaries × 10000 / (10000 − GlobalConfig buyback_basis_points); sol in SOL at the day\'s mean SOL price, usdc in dollars.',
    validateParams: validateSwap,
    run: pumpswapFeesDaily,
  },
];
