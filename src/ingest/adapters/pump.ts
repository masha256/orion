import { solanaTokenRef, USD_TOKEN, type TokenInfo } from '../../db/prices.js';
import type { SolanaSignature } from '../../prices/types.js';
import { base58ByteLength } from '../../prices/config.js';
import { base58Encode } from '../../prices/offchainMethods.js';
import { closedDays, dayStartMs } from '../solana/boundary.js';
import { decodeAmmGlobalConfig, decodeBuybackVault, decodeGlobal, lamportBalances, parseClaimEvents, SOL_MINT, sweepBuybackAmounts, USDC_MINT } from '../solana/pumpDecode.js';
import { accountKeysOf, solanaReader, type Boundary, type SolanaAccountData, type SolanaFullTx, type SolanaReader } from '../solana/reader.js';
import { metricOf } from '../dayPlan.js';
import { addDays, observationDays } from '../time.js';
import { DEFAULT_SOL_RPC_ENV, solanaRpcUrl } from '../transport/solana.js';
import type { AdapterWarning, DailyPoint, SourceContext, SourceValue } from '../types.js';
import { intIn } from './dates.js';
import type { AdapterDef, AdapterValidateContext } from './registry.js';
import { dailyMeanChainPrice } from './solana.js';

/**
 * PUMP's revenue read where pump.fun's fees drain to on Solana (Phase 3 R6, RET-22), over our own RPC only
 * (`ORION_SOL_RPC_URL`; the reader refuses a pump.fun host before any request, R8). Each adapter computes closed UTC days
 * between day boundaries (`SolanaReader.dayBoundary`: the first block at/after 00:00:00Z), never from run-time deltas,
 * and only the days of its window its metric does not already hold plus yesterday, at most `max_scan_days` a run
 * (`planScanDays`, Rulings R4, R10).
 * One reader per adapter run, used sequentially. SOL lines carry token SOL: `amount` in SOL, `value` = amount × the
 * day's mean of its 24 hourly SOL/USD chain prices (`params.price_ref`, in the asset's config hash: Ruling R3). Terminal and
 * Mayhem also hold USDC at par: their `amount` = value ÷ that mean, a SOL-equivalent (Rulings R32, R34).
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

/**
 * The run's one reader, over `rpc_url_env` (default ORION_SOL_RPC_URL); a pump.fun host is refused before any request.
 * It reads through the run's uncached transport (`ctx.rawHttp`): through the run cache a retry would get the cached
 * 429 / -32429 / -32009 back without asking the node, and every tx reply would stay in memory for the fetch (final review I1).
 */
export function pumpReader(ctx: SourceContext, params: Record<string, unknown>): SolanaReader {
  const env = typeof params.rpc_url_env === 'string' ? params.rpc_url_env : DEFAULT_SOL_RPC_ENV;
  return solanaReader(ctx.rawHttp ?? ctx.http, solanaRpcUrl(ctx.env, env));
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
 * yesterday and the oldest missing days up to the cap, so the cap never drops yesterday. An explicit `--backfill-days`
 * run (`ctx.explicitBackfill`) has no cap but its window (Ruling R22), so one backfill job fills every missing day. The metric is the one whose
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
  // An explicit --backfill-days run reads every missing day of its window in one job (R22); a routine or first run is capped.
  const cap = ctx.explicitBackfill ? window.length : typeof params.max_scan_days === 'number' ? params.max_scan_days : DEFAULT_MAX_SCAN_DAYS;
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

/**
 * The first-day floor of a line with no measurable day before its `valid_from` (curve, Mayhem, Terminal: the income
 * statement's `started`, final review M1): the plan from the first day starting at or after it; a window wholly before it
 * fails before any request. `note` is the detail's "N days before valid_from … not written".
 */
async function planFrom(ctx: SourceContext, name: string, params: Record<string, unknown>): Promise<DayPlan & { note: string }> {
  const validFrom = params.valid_from as string;
  const plan = await planScanDays(ctx, name, params, { firstDay: firstDayFrom(validFrom) });
  if (plan.todo.length === 0) throw new Error(`pump: no day of the window starts on or after valid_from ${validFrom}; nothing to compute`);
  return { ...plan, note: plan.beforeFirst > 0 ? `; ${plan.beforeFirst} day${plan.beforeFirst === 1 ? '' : 's'} before valid_from ${validFrom} not written` : '' };
}

/** valid_from's check for the lines whose first day is the income statement's `started` (curve, Mayhem, Terminal). */
function validFromIssues(p: Record<string, unknown>): string[] {
  return isIsoInstant(p.valid_from) ? [] : ['valid_from must be an ISO instant like 2026-10-17T00:00:00Z'];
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
  const out = [...commonParamIssues(p, ['global', 'vaults', 'sweeper', 'valid_from'], ctx), ...validFromIssues(p)];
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

// The live sweeper check's waits for the signature index (R37), on the run's clock (setTimeout: fake timers in tests).
const INDEX_WAIT_MS = 30_000;
const INDEX_POLL_MS = 2_000;
const RELISTS = 3;
const RELIST_MS = 15_000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Waits until the node's signature index shows a row at or after `slot` for one of `addresses` (the sweeper first, then
 * the vaults, which take a tx on every curve trade), polling every 2 s for at most 30 s; false when it never did (a quiet
 * chain or a stuck index: the listing goes ahead, and a short one is re-listed). The index is filled slot by slot, so a
 * row at `slot` for any address means the index has reached it for all (R37).
 */
async function waitForIndex(reader: SolanaReader, addresses: string[], slot: number): Promise<boolean> {
  const deadline = Date.now() + INDEX_WAIT_MS;
  for (;;) {
    for (const a of addresses) {
      const newest = await reader.newestSignature(a);
      if (newest !== null && newest.slot >= slot) return true;
    }
    const left = deadline - Date.now();
    if (left <= 0) return false;
    await sleep(Math.min(INDEX_POLL_MS, left));
  }
}

/**
 * The bonding curve's protocol fee per closed UTC day, in SOL (spec §4, Rulings R5, R6). The curve pays its buyback half
 * into 8 BuybackVaults (Global `buyback_fee_recipients`, checked against the config every run); the sweeper moves it out
 * with SweepBuyback. Day d's vault inflow = Σ SweepBuyback lamports in the sweeper's successful txs with slot in
 * [B(d), B(d+1)) + Σ over the vaults of (lamports(B(d+1)) − lamports(B(d))), each lamports(B) the vault's postBalance in
 * its newest successful tx before the boundary block; grossed up × 10000 / Global `buyback_basis_points` (read now).
 * The sweeper assumption is checked live (R6): the vaults are read at the start and the end of the run, and the
 * sweeper's sweeps between the two reads' slots must equal the vaults' Δtotal_claimed to the lamport; otherwise another
 * signer moved vault lamports and the read fails. The sweeper is listed once the signature index shows the end read's
 * slot (≤ 30 s), and a listing short of the counters is re-listed up to 3 times 15 s apart before it fails (index lag,
 * R37); one above them fails at once. Each day's slice says `basis: 'sweeper_scan'`.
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

  // 2. The days to compute (R4, R10; none before valid_from, M1), priced first: an unpriced day is not read from the chain.
  const plan = await planFrom(ctx, CURVE, params);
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
  // The signature index can trail the finalized bank the end read comes from (R37): wait until it shows the end slot,
  // and re-list a short listing before calling it another signer's.
  const end = await readVaults(reader, vaults);
  const endTotals = decodeVaults(vaults, end.vaults);
  if (end.slot < start.slot) throw new Error(`pump: the end read's slot ${end.slot} is before the start read's ${start.slot}`);
  const counted = endTotals.reduce((s, t, i) => s + (t - startTotals[i]!), 0n);
  const indexed = await waitForIndex(reader, [sweeper, ...vaults.map((v) => v.address)], end.slot);
  let listed = await reader.signaturesInSlots(sweeper, start.slot, end.slot);
  let between = await sweptBy(reader, listed, vaults);
  let relists = 0;
  while (between.lamports < counted && relists < RELISTS) {
    await sleep(RELIST_MS);
    relists += 1;
    listed = await reader.signaturesInSlots(sweeper, start.slot, end.slot);
    between = await sweptBy(reader, listed, vaults);
  }
  if (between.lamports !== counted) {
    const msg = `pump: another signer moved BuybackVault lamports (sweeps by ${sweeper} ${between.lamports}, Δtotal_claimed ${counted}, slots ${start.slot}..${end.slot})`;
    // A listing above the counters is never index lag: it fails at once. One still short after the re-lists does too.
    if (between.lamports > counted) throw new Error(msg);
    throw new Error(`${msg}; still short after ${relists} re-lists ${RELIST_MS / 1000} s apart (newest listed sweeper slot ${listed[0]?.slot ?? 'none'})`);
  }
  const relisted = relists > 0 ? ` (after ${relists} re-list${relists === 1 ? '' : 's'})` : '';
  const unindexed = indexed ? '' : `; the signature index showed no row at or after slot ${end.slot} within ${INDEX_WAIT_MS / 1000} s`;

  const computed = points.map((p) => p.day);
  const left = plan.remaining > 0 ? `; ${plan.remaining} missing day${plan.remaining === 1 ? '' : 's'} left for later runs (max_scan_days)` : '';
  const miss = unpriced.length > 0 ? `; no price (fewer than 24 chain hours of ${SOL_REF}) for ${unpriced.join(', ')}` : '';
  return {
    kind: 'daily_series',
    points,
    token: SOL_TOKEN,
    detail:
      `pump curve fees (SOL, basis sweeper_scan): days ${list(computed)}; already stored: ${list(plan.stored)}${left}${plan.note}${miss}; ` +
      `buyback_basis_points ${bps} (Global at slot ${start.slot}); ` +
      `sweeper check: ${between.sweeps} sweep${between.sweeps === 1 ? '' : 's'} by ${sweeper} moved ${between.lamports} lamports = Δtotal_claimed over slots ${start.slot}..${end.slot}${relisted}${unindexed}; ` +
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
  if (!isIsoInstant(p.valid_from)) out.push('valid_from must be an ISO instant like 2026-11-25T21:10:00Z');
  return out;
}

/** `YYYY-MM-DDTHH:MM:SSZ`, a real instant. */
function isIsoInstant(v: unknown): v is string {
  return typeof v === 'string' && ISO_INSTANT.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === `${v.slice(0, 19)}.000Z`;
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
  /** Txs holding at least one counted claim of the mint (M2). */
  claimTxs: number;
  otherMints: number;
  unmatched: number;
}

/**
 * Σ the day's claims of `mint` to the claimer from a configured recipient, over the scan account's successful txs in
 * [B(d), B(d+1)). Each tx read is checked by windowTx: found, the signature asked for, inside the day's slots, and
 * successful as its signature row said (getTransaction's answer is otherwise unchecked).
 */
async function claimDay(reader: SolanaReader, scan: string, b0: Boundary, b1: Boundary, want: { mint: string; sister: string; claimer: string; recipients: Set<string> }): Promise<ClaimDay> {
  const out: ClaimDay = { claimedRaw: 0n, claimEvents: 0, claimTxs: 0, otherMints: 0, unmatched: 0 };
  for (const s of await reader.signaturesBetween(scan, b0, b1)) {
    if (s.err !== null) continue;
    const tx = await windowTx(reader, s.signature, b0, b1, 'claim');
    let counted = false;
    for (const e of parseClaimEvents(tx)) {
      if (e.mint === want.mint) {
        if (e.destination === want.claimer && want.recipients.has(e.recipient)) {
          out.claimedRaw += e.amount;
          out.claimEvents++;
          counted = true;
        } else out.unmatched++;
      } else if (e.mint !== want.sister) out.otherMints++;
    }
    if (counted) out.claimTxs++;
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
 * config every run) about every 10 minutes. Each source scans the claimer's ATA of its own mint (`scan_account`, R14):
 * `sol` its WSOL ATA AKJRX…, `usdc` its USDC ATA AT8Sy…, where that mint's claims land. Many claim txs hold both mints
 * and touch both ATAs, but USDC-only claim txs exist (AT8Sy carries more txs a day than AKJRX, ≥930 vs ≥507 measured),
 * so a USDC scan of AKJRX would miss them. AT8Sy also carries the USDC's outflows; those txs hold no claim event and
 * cost one getTransaction each (usdc ≈ 1k getTransaction a night). Two sources of this adapter, `mint: sol` and
 * `mint: usdc`, write two metrics (each learns its own via metricOf): Σ the day's events of that mint whose destination
 * is the claimer and whose recipient is configured, grossed up × 10000 / (10000 − GlobalConfig `buyback_basis_points`,
 * read now) for the buyback half paid at trade time (5000 → × 2). `sol`: token SOL, valued at the day's mean SOL price
 * (`price_ref`); `usdc`: dollars at par (usdNative). Native-SOL claims (the curve's recipient half) and other mints are
 * counted in the slice (`other_mints`), never valued; a claim of the metric's mint to another destination or from an
 * unconfigured recipient is excluded from the sum, counted in the slice (`unmatched_events`) and warned (R17).
 * `claim_txs` counts the txs holding a counted claim of the mint. Days that start before `valid_from` (both ATAs' first
 * tx, 2026-11-25 21:10Z, R16) are not written, never 0; a day with no counted claim of the source's mint fails for
 * either source (claims run about every 10 minutes: such a day means the claim path moved), never 0.
 *
 * Acceptance target (T9's acceptance tool checks it live): day 2026-12-05, recipient half before gross-up, WSOL
 * 1326.242727803 (scoping, all 649 AKJRX txs of the day, day-totals.json); USDC against a fresh AT8Sy scan (scoping's
 * 11608.703766 came from the AKJRX scan and likely undercounts, R16).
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
  if (base58ByteLength(scan) !== 32) throw new Error(`pump: scan_account ${String(params.scan_account)} ${scan} is not a base58 32-byte Solana address`);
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
    const c = await claimDay(reader, scan, b0, b1, want);
    if (c.claimEvents === 0) {
      throw new Error(
        `pump: no ClaimProtocolFees event of ${mint} to ${claimer} from a configured recipient on ${day} in ${scan}'s transactions ` +
          `(slots ${b0.slot}..${b1.slot}; ${c.unmatched} unmatched, ${c.otherMints} events of other mints; the claim path moved?)`,
      );
    }
    const gross = grossUp(c.claimedRaw, bps, decimals);
    const slice = {
      basis: 'claim_events', mint, claimed_raw: rawJson(c.claimedRaw, `${day} claims`), claim_events: c.claimEvents, claim_txs: c.claimTxs,
      other_mints: c.otherMints, unmatched_events: c.unmatched, buyback_bps: bps, boundary_slots: [b0.slot, b1.slot],
    };
    points.push(mintKey === 'sol' ? { day, value: gross * price, amount: gross, slice } : { day, value: gross, slice });
    if (c.unmatched > 0) {
      warnings.push({ dedupeKey: `pumpswap:unmatched_claims:${day}`, detail: { day, mint, unmatched_events: c.unmatched, claimer, note: 'claims of this mint to another destination or from a recipient not in the config were excluded from the value (counted in unmatched_events)' } });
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

// ---- shared by the pumpswap, mayhem and terminal lines --------------------------------------------------------------

/**
 * A tx of a day's scan, read and checked: found, the signature asked for, inside the window's slots [from, until), and
 * successful as its signature row said (getTransaction's answer is otherwise unchecked).
 */
async function windowTx(reader: SolanaReader, sig: string, from: Boundary, until: Boundary, what: string): Promise<SolanaFullTx> {
  const tx = await reader.transaction(sig);
  if (tx === null) throw new Error(`pump: ${what} transaction ${sig} was not found`);
  const got = Array.isArray(tx.transaction?.signatures) ? tx.transaction.signatures[0] : undefined;
  if (got !== sig) throw new Error(`pump: getTransaction ${sig} answered transaction ${String(got)}`);
  if (!(typeof tx.slot === 'number' && tx.slot >= from.slot && tx.slot < until.slot)) throw new Error(`pump: ${what} transaction ${sig} is at slot ${tx.slot}, not in slots ${from.slot}..${until.slot}`);
  if (tx.meta?.err !== null) throw new Error(`pump: ${what} transaction ${sig} failed on chain (${JSON.stringify(tx.meta?.err ?? 'no meta')}), its signature row said it succeeded`);
  return tx;
}

/** The tx's signers: the first `header.numRequiredSignatures` static account keys. */
function signersOf(tx: SolanaFullTx): string[] {
  const n = (tx.transaction.message as { header?: { numRequiredSignatures?: unknown } }).header?.numRequiredSignatures;
  if (!(typeof n === 'number' && Number.isInteger(n) && n >= 1)) throw new Error(`pump: transaction ${tx.transaction.signatures[0]} has no message header (its signers are unknown)`);
  return accountKeysOf(tx).slice(0, n);
}

/** The reader's in-flight limit (`solanaReader`'s default `maxInFlight`): more concurrent fetches would only queue. */
const FETCH_CONCURRENCY = 4;

/**
 * `fn` over `items` with at most `limit` running at once; results in `items`' order. The first failure rejects the whole
 * and no item starts after it.
 */
async function mapConcurrent<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** An instant as `YYYY-MM-DDTHH:MM:SSZ`. */
const isoSec = (sec: number) => new Date(sec * 1000).toISOString().replace('.000Z', 'Z');

const contractRef = (ctx: SourceContext, name: string): VaultRef => ({ name, address: ctx.contract(name) });

// ---- pump.mayhem_fees_daily ------------------------------------------------------------------------------------------

const MAYHEM = 'pump.mayhem_fees_daily';
const SWEEP_FEES_LOG = 'Program log: Instruction: SweepFees';
/** The scan after (d+1) 00:00:00Z: the day's sweep anywhere in it is accepted (R35), one after 00:00:00Z with an advisory. */
const MAYHEM_WINDOW_MS = 60_000;
/**
 * The scan opens this long before (d+1) 00:00:00Z (R36: the agent once signed 1 s early, 2026-10-18T23:59:59Z); a sweep
 * before 00:00:00Z is the day's, with an advisory. Day d+1's window opens 86400 − 10 s later, so adjacent windows never meet.
 */
const MAYHEM_EARLY_MS = 10_000;
/**
 * R39: day d's USDC part is every USDC SweepFees in [d 00:00:00Z + 30 min, (d+1) 00:00:00Z + 30 min). The day's own
 * USDC sweep lands seconds after (d+1) 00:00:00Z (inside); one up to 30 min late is still day d's, a later one day d+1's.
 * Consecutive days' windows share their bound (the same boundary), so each USDC sweep is counted once, on one day; none
 * is dropped. The window closes at (d+1) 00:30Z, before the nightly run (00:45Z prod, 02:45Z stage), so yesterday is
 * complete when written: a stored day is never revised (R4), so no window may still be open.
 */
const MAYHEM_USDC_CUT_MS = 30 * 60_000;
/** R40: the no-SOL-sweep error's note (the R38 held day is gone: it cannot be told from a late or mid-day sweep). */
const MAYHEM_NO_SWEEP = 'R40: a held or late sweep cannot be told apart cheaply; check the chain';
/** A run reads day d's USDC window only this long after it closes (the signature index trails the bank, R37). */
const MAYHEM_USDC_SETTLE_MS = 2 * 60_000;

/** Day d's USDC window [from, until) in ms (R39). */
const mayhemUsdcWindow = (day: string) => ({ fromMs: dayStartMs(day) + MAYHEM_USDC_CUT_MS, untilMs: dayStartMs(addDays(day, 1)) + MAYHEM_USDC_CUT_MS });

function validateMayhem(p: Record<string, unknown>, ctx?: AdapterValidateContext): string[] {
  const out = [...commonParamIssues(p, ['global', 'reserved', 'agent', 'usdc_probe', 'valid_from'], ctx), ...validFromIssues(p)];
  for (const k of ['global', 'agent', 'usdc_probe']) if (!isName(p[k])) out.push(`${k} must be a contract name`);
  if (!Array.isArray(p.reserved) || p.reserved.length !== 8 || !p.reserved.every(isName)) out.push('reserved must be a list of 8 contract names');
  else if (new Set(p.reserved).size !== p.reserved.length) out.push('reserved must not name a contract twice');
  return out;
}

interface MayhemSweep {
  signature: string;
  slot: number;
  reserved: bigint;
  wsol: bigint;
  wsolAccounts: number;
  agentInflow: bigint;
  fee: number | null;
  /** The tx's block time (unix seconds) and how many seconds after (R35) or before (R36) (d+1) 00:00:00Z it is. */
  blockTime: number;
  lateSeconds: number;
  earlySeconds: number;
}

/**
 * The lamports one SweepFees took out of the reserved recipients and their WSOL accounts (each WSOL account's lamport
 * fall must equal its WSOL fall: the wrapped SOL is its lamports). The tx must be signed by the agent with a block time
 * in [`atSec` (00:00:00Z) − 10 s, `atSec` + 60 s) (R35/R36: the agent signs at about 00:00:00Z, once 4 s late, once 1 s
 * early; outside that, or with no block time, the read fails); a reserved account missing from it, or one that gains,
 * fails the read. R18: the agent must receive
 * exactly the reserved set's lamport drop (its WSOL accounts' rent included), less the tx fee when the agent pays it
 * (key 0); any other inflow fails the read naming the tx. The count of reserved WSOL accounts it holds is in the slice
 * (`wsol_accounts`, 8 in every real sweep) but not required (R40, review M2): since R40 removed R38's WSOL probe no read
 * relies on every sweep holding all 8, and a sweep that skips one leaves that account's WSOL for the next sweep, which
 * counts it (a shift, never a miss).
 */
function measureSweep(tx: SolanaFullTx, day: string, atSec: number, agent: string, reserved: VaultRef[]): MayhemSweep {
  const sig = tx.transaction.signatures[0]!;
  const what = `the Mayhem SweepFees for ${day} (${sig})`;
  if (!signersOf(tx).includes(agent)) throw new Error(`pump: ${what} is not signed by the agent ${agent}`);
  const blockTime = tx.blockTime;
  const first = atSec - MAYHEM_EARLY_MS / 1000;
  const end = atSec + MAYHEM_WINDOW_MS / 1000;
  if (!(typeof blockTime === 'number' && blockTime >= first && blockTime < end)) {
    throw new Error(
      `pump: ${what} is at ${typeof blockTime === 'number' ? isoSec(blockTime) : 'no block time'}, not in [${isoSec(first)}, ${isoSec(end)}) ` +
        `(R35, R36: the day's sweep may be up to ${MAYHEM_EARLY_MS / 1000} s early or ${MAYHEM_WINDOW_MS / 1000} s late; one outside that cannot be assigned to the day)`,
    );
  }
  const balances = lamportBalances(tx);
  const keys = accountKeysOf(tx);
  const fall = (address: string, name: string): bigint => {
    const b = balances.get(address);
    if (!b) throw new Error(`pump: ${what} does not hold ${name} ${address} (a rotation of the reserved list since that day?)`);
    if (b.post > b.pre) throw new Error(`pump: ${what}: ${name} ${address} gained ${b.post - b.pre} lamports`);
    return b.pre - b.post;
  };
  let total = 0n;
  for (const r of reserved) total += fall(r.address, r.name);
  // R18: every lamport the reserved set loses (its WSOL accounts' rent included) reaches the agent, less its tx fee.
  let lamportDrop = total;
  // The reserved recipients' WSOL accounts: the token balances of mint WSOL owned by one of them. Each counts its WSOL
  // fall, a side without a token balance being 0 (an account created or closed in the sweep); its other lamports (the
  // rent reserve) must not move, and the side without a token balance must hold no lamports.
  const ownerName = new Map(reserved.map((r) => [r.address, r.name]));
  const wsolPre = new Map<number, bigint>();
  const wsolPost = new Map<number, bigint>();
  const owners = new Map<number, string>();
  for (const [side, tokenBalances, into] of [['pre', tx.meta?.preTokenBalances, wsolPre], ['post', tx.meta?.postTokenBalances, wsolPost]] as const) {
    if (tokenBalances != null && !Array.isArray(tokenBalances)) throw new Error(`pump: ${what}: its ${side} token balances are not a list`);
    for (const b of tokenBalances ?? []) {
      const i = (b as { accountIndex?: unknown }).accountIndex;
      if (!(typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < keys.length)) throw new Error(`pump: ${what}: a ${side} token balance names account index ${String(i)}, not one of its ${keys.length} keys`);
      if (typeof b.mint !== 'string') throw new Error(`pump: ${what}: a ${side} token balance (account index ${i}) has no mint`);
      if (b.mint !== SOL_MINT || typeof b.owner !== 'string' || !ownerName.has(b.owner)) continue;
      const amount = (b.uiTokenAmount as { amount?: unknown } | undefined)?.amount;
      if (!(typeof amount === 'string' && /^\d+$/.test(amount))) throw new Error(`pump: ${what}: a ${side} token balance (account index ${i}) has no integer amount (${JSON.stringify(amount)})`);
      into.set(i, BigInt(amount));
      owners.set(i, ownerName.get(b.owner)!);
    }
  }
  let wsol = 0n;
  for (const [i, owner] of owners) {
    const account = keys[i]!;
    const b = balances.get(account);
    if (!b) throw new Error(`pump: ${what} does not hold the WSOL account ${account} of ${owner}`);
    const pre = wsolPre.get(i);
    const post = wsolPost.get(i);
    for (const [side, has, lamports] of [['pre', pre !== undefined, b.pre], ['post', post !== undefined, b.post]] as const) {
      if (!has && lamports !== 0n) throw new Error(`pump: ${what}: WSOL account ${account} of ${owner} has no ${side} token balance but holds ${lamports} lamports`);
    }
    const wrapped = (pre ?? 0n) - (post ?? 0n);
    if (wrapped < 0n) throw new Error(`pump: ${what}: WSOL account ${account} of ${owner} gained ${-wrapped} WSOL`);
    // The rent reserve (lamports − WSOL) of an account that exists on both sides must not move.
    if (pre !== undefined && post !== undefined && b.pre - b.post !== wrapped) throw new Error(`pump: ${what}: WSOL account ${account} of ${owner} lost ${b.pre - b.post} lamports but ${wrapped} WSOL`);
    wsol += wrapped;
    lamportDrop += b.pre - b.post;
  }
  total += wsol;
  if (total <= 0n) throw new Error(`pump: ${what} moved nothing out of the reserved recipients`);
  const a = balances.get(agent)!;
  const agentInflow = a.post - a.pre;
  const fee = (tx.meta as { fee?: unknown } | null)?.fee;
  const payer = keys[0]!;
  if (payer === agent) {
    if (!(typeof fee === 'number' && Number.isSafeInteger(fee) && fee >= 0)) throw new Error(`pump: ${what} has no tx fee (${JSON.stringify(fee)}); the agent's inflow cannot be checked (R18)`);
    if (agentInflow !== lamportDrop - BigInt(fee)) {
      throw new Error(`pump: ${what}: the agent ${agent} received ${agentInflow} lamports, not the reserved set's lamport drop ${lamportDrop} less the ${fee}-lamport tx fee it pays (R18)`);
    }
  } else if (agentInflow !== lamportDrop) {
    throw new Error(`pump: ${what}: the agent ${agent} received ${agentInflow} lamports, not the reserved set's lamport drop ${lamportDrop} (the fee payer is ${payer}) (R18)`);
  }
  return { signature: sig, slot: tx.slot, reserved: total, wsol, wsolAccounts: owners.size, agentInflow, fee: typeof fee === 'number' ? fee : null, blockTime,
    lateSeconds: Math.max(0, blockTime - atSec), earlySeconds: Math.max(0, atSec - blockTime) };
}

/**
 * Whether a token account of `mint` owned by one of `reserved` changes in the tx: its amount differs between the two
 * sides, it has a balance on one side only, or (`lamportsCount`) its lamports change. A token balance this cannot read
 * counts as a change, so the tx is measured (and its fault reported) rather than ignored.
 */
function changesReservedTokens(tx: SolanaFullTx, reserved: VaultRef[], mint: string, lamportsCount: boolean): boolean {
  const balances = lamportBalances(tx);
  const owners = new Set(reserved.map((r) => r.address));
  const keys = accountKeysOf(tx);
  const amounts = new Map<number, unknown[]>();
  for (const tokenBalances of [tx.meta?.preTokenBalances, tx.meta?.postTokenBalances]) {
    if (tokenBalances != null && !Array.isArray(tokenBalances)) return true;
    for (const b of tokenBalances ?? []) {
      if (b.mint !== mint || typeof b.owner !== 'string' || !owners.has(b.owner)) continue;
      const i = (b as { accountIndex?: unknown }).accountIndex;
      if (!(typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < keys.length)) return true;
      const l = balances.get(keys[i]!);
      if (lamportsCount && l !== undefined && l.pre !== l.post) return true;
      amounts.set(i, [...(amounts.get(i) ?? []), (b.uiTokenAmount as { amount?: unknown } | undefined)?.amount]);
    }
  }
  // An account on one side only, or with a different amount on the two sides, moved tokens.
  return [...amounts.values()].some((a) => a.length !== 2 || a[0] !== a[1]);
}

/**
 * Whether a SweepFees tx changes the SOL of the reserved set (R29: any change, in either direction, counts as
 * value-moving): a reserved recipient's lamports, or a WSOL account of one (a mint-WSOL token balance it owns) changing
 * lamports or WSOL.
 */
function movesReserved(tx: SolanaFullTx, reserved: VaultRef[]): boolean {
  const balances = lamportBalances(tx);
  if (reserved.some((r) => { const b = balances.get(r.address); return b !== undefined && b.pre !== b.post; })) return true;
  return changesReservedTokens(tx, reserved, SOL_MINT, true);
}

/** Whether a SweepFees tx changes the USDC of the reserved set (R34): a USDC token account one of them owns. */
const movesReservedUsdc = (tx: SolanaFullTx, reserved: VaultRef[]): boolean => changesReservedTokens(tx, reserved, USDC_MINT, false);

/**
 * The USDC one SweepFees took out of the reserved recipients' USDC token accounts (R34): each such account (a mint-USDC
 * token balance one of them owns, found by owner and mint, not position) counts its fall, a side without a balance being
 * 0; one that gains fails. The tx must hold a USDC account of every reserved recipient (R39). The agent's USDC accounts
 * (mint-USDC balances it owns) must gain exactly that sum, else the read fails naming the tx. The tx must be signed by the
 * agent; its time is any in the day's USDC window.
 */
function measureUsdcSweep(tx: SolanaFullTx, day: string, agent: string, reserved: VaultRef[]): { signature: string; raw: bigint } {
  const sig = tx.transaction.signatures[0]!;
  const what = `the Mayhem USDC SweepFees for ${day} (${sig})`;
  if (!signersOf(tx).includes(agent)) throw new Error(`pump: ${what} is not signed by the agent ${agent}`);
  const keys = accountKeysOf(tx);
  const ownerName = new Map(reserved.map((r) => [r.address, r.name]));
  const owned = new Map<number, { owner: string; pre?: bigint; post?: bigint }>();
  for (const [side, tokenBalances] of [['pre', tx.meta?.preTokenBalances], ['post', tx.meta?.postTokenBalances]] as const) {
    if (tokenBalances != null && !Array.isArray(tokenBalances)) throw new Error(`pump: ${what}: its ${side} token balances are not a list`);
    for (const b of tokenBalances ?? []) {
      const i = (b as { accountIndex?: unknown }).accountIndex;
      if (!(typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < keys.length)) throw new Error(`pump: ${what}: a ${side} token balance names account index ${String(i)}, not one of its ${keys.length} keys`);
      if (typeof b.mint !== 'string') throw new Error(`pump: ${what}: a ${side} token balance (account index ${i}) has no mint`);
      if (b.mint !== USDC_MINT || typeof b.owner !== 'string' || !(ownerName.has(b.owner) || b.owner === agent)) continue;
      const amount = (b.uiTokenAmount as { amount?: unknown } | undefined)?.amount;
      if (!(typeof amount === 'string' && /^\d+$/.test(amount))) throw new Error(`pump: ${what}: a ${side} token balance (account index ${i}) has no integer amount (${JSON.stringify(amount)})`);
      owned.set(i, { ...owned.get(i), owner: b.owner, [side]: BigInt(amount) });
    }
  }
  // R39: the day's USDC sweeps are found through one reserved recipient's USDC account; a sweep that skips one would be
  // missed when it skips that one, so each must hold all of them.
  const holders = new Set([...owned.values()].map((o) => o.owner).filter((o) => o !== agent));
  if (holders.size !== reserved.length) throw new Error(`pump: ${what} holds the USDC accounts of ${holders.size} of the ${reserved.length} reserved recipients, not all (R39: a USDC sweep is found on one of them)`);
  let drop = 0n;
  let gain = 0n;
  for (const [i, { owner, pre, post }] of owned) {
    const fall = (pre ?? 0n) - (post ?? 0n);
    if (owner === agent) {
      gain -= fall;
      continue;
    }
    if (fall < 0n) throw new Error(`pump: ${what}: USDC account ${keys[i]} of ${ownerName.get(owner)} gained ${-fall}`);
    drop += fall;
  }
  if (drop <= 0n) throw new Error(`pump: ${what} moved no USDC out of the reserved recipients`);
  if (gain !== drop) throw new Error(`pump: ${what}: the agent ${agent}'s USDC accounts gained ${gain}, not the reserved recipients' USDC drop ${drop} (R34)`);
  return { signature: sig, raw: drop };
}

/**
 * Whether account `index` of `tx` is read-only (from the message header for static keys; loaded addresses are writable
 * first, then read-only). A tx without a usable header counts as writable, so nothing is skipped on it.
 */
function readOnlyAt(tx: SolanaFullTx, index: number): boolean {
  const msg = tx.transaction.message as { accountKeys: unknown[]; header?: { numRequiredSignatures?: unknown; numReadonlySignedAccounts?: unknown; numReadonlyUnsignedAccounts?: unknown } };
  const h = msg.header;
  const [sigs, roSigned, roUnsigned] = [h?.numRequiredSignatures, h?.numReadonlySignedAccounts, h?.numReadonlyUnsignedAccounts];
  if (![sigs, roSigned, roUnsigned].every((x) => typeof x === 'number' && Number.isInteger(x) && x >= 0)) return false;
  const n = msg.accountKeys.length;
  if (index < (sigs as number)) return index >= (sigs as number) - (roSigned as number);
  if (index < n) return index >= n - (roUnsigned as number);
  return index - n >= (tx.meta?.loadedAddresses?.writable ?? []).length;
}

/**
 * The USDC probe (one reserved recipient's USDC account, R39) as a tx holds it: every token balance of it must be USDC
 * owned by a reserved recipient, and the tx must hold one; else the read fails naming the tx (a wrong probe would hide the
 * sweeps). R41: a tx that lists the probe read-only, holds no token balance of it and is not signed by the agent is
 * skipped (false): it cannot move the probe's USDC (e.g. a third party's ExtendLookupTable naming it, 3nPk1N2e…,
 * 2026-12-11T19:15:18Z). A writable listing or an agent-signed tx without a balance still fails.
 */
function checkProbe(tx: SolanaFullTx, probe: VaultRef, reserved: VaultRef[], agent: string): boolean {
  const sig = tx.transaction.signatures[0]!;
  const index = accountKeysOf(tx).indexOf(probe.address);
  const owners = new Set(reserved.map((r) => r.address));
  let seen = 0;
  for (const list of [tx.meta?.preTokenBalances, tx.meta?.postTokenBalances]) {
    if (!Array.isArray(list)) throw new Error(`pump: ${probe.name} ${probe.address} in tx ${sig}: its token balances are not a list`);
    for (const b of list) {
      if ((b as { accountIndex?: unknown }).accountIndex !== index) continue;
      if (b.mint !== USDC_MINT || typeof b.owner !== 'string' || !owners.has(b.owner)) {
        throw new Error(`pump: ${probe.name} ${probe.address} in tx ${sig} is a token account of mint ${String(b.mint)} owned by ${String(b.owner)}, not a reserved recipient's USDC account (R39)`);
      }
      seen++;
    }
  }
  if (index >= 0 && seen === 0 && readOnlyAt(tx, index) && !signersOf(tx).includes(agent)) return false;
  if (index < 0 || seen === 0) throw new Error(`pump: ${probe.name} ${probe.address} in tx ${sig} holds no token balance of it (R39: the probe must be a reserved recipient's USDC account)`);
  return true;
}

/** Day d's USDC sweeps (R39): the agent's USDC SweepFees on the probe's history in the day's USDC window. */
interface MayhemUsdcDay {
  from: Boundary;
  until: Boundary;
  /** The probe's successful txs in the window (each read). */
  rows: number;
  sweeps: { signature: string; raw: bigint }[];
  window: string;
}

async function mayhemUsdcDay(reader: SolanaReader, day: string, agent: string, reserved: VaultRef[], probe: VaultRef): Promise<MayhemUsdcDay> {
  const { fromMs, untilMs } = mayhemUsdcWindow(day);
  const from = await reader.boundaryAt(fromMs);
  const until = await reader.boundaryAt(untilMs);
  const window = `[${isoSec(fromMs / 1000)}, ${isoSec(untilMs / 1000)})`;
  // R40 (review M1): list only once the signature index shows the window's end (it trails the bank, R37): a lagging
  // index would drop a late USDC sweep. The reserved recipients take a tx on every Mayhem trade, so one shows it at once.
  if (!(await waitForIndex(reader, [probe.address, ...reserved.map((r) => r.address)], until.slot))) {
    throw new Error(
      `pump: the signature index shows no row at or after slot ${until.slot} (the end of ${day}'s USDC window ${window}) for ${probe.name} or the reserved recipients ` +
        `after ${INDEX_WAIT_MS / 1000} s; a USDC sweep could be missing from the listing (R40)`,
    );
  }
  const rows = (await reader.signaturesBetween(probe.address, from, until)).filter((r) => r.err === null).reverse();
  const found = await mapConcurrent(rows, FETCH_CONCURRENCY, async (r) => {
    const tx = await windowTx(reader, r.signature, from, until, `${probe.name}`);
    if (!checkProbe(tx, probe, reserved, agent)) return null;
    const logs = tx.meta?.logMessages;
    if (!Array.isArray(logs)) throw new Error(`pump: ${probe.name} transaction ${r.signature} has no log messages`);
    // A SweepFees changing the reserved USDC is a USDC sweep (checked and measured); trades and others are not.
    return logs.includes(SWEEP_FEES_LOG) && movesReservedUsdc(tx, reserved) ? measureUsdcSweep(tx, day, agent, reserved) : null;
  });
  return {
    from, until, rows: rows.length, sweeps: found.filter((x): x is { signature: string; raw: bigint } => x !== null),
    window,
  };
}

/**
 * Mayhem mode's protocol fees per closed UTC day (scoping d-uncovered-fees.md §1.1). Mayhem trades pay their protocol fee
 * to the 8 reserved fee recipients (pump Global `reserved_fee_recipients`, checked against the config every run), their
 * WSOL accounts and their USDC accounts; the agent drains the SOL with one `SweepFees` tx it signs at about 00:00:00Z
 * (R35: up to 60 s late accepted; R36: up to 10 s early), and the USDC with a SweepFees seconds later (R34), so the
 * sweeps at (d+1) 00:00Z hold day d's fees. The SOL window is the agent's successful txs in [boundary at day d
 * 23:59:50Z, boundary at (d+1) 00:01:00Z) (R36: it opens 10 s before B(d+1); day d+1's opens a day later, so two days'
 * windows never share a tx), every one read. Each SweepFees there is classified:
 * - SOL part: at most one may change the lamports or WSOL of the reserved set (any change counts, R29); its value =
 *   Σ the lamport fall of the reserved recipients and their WSOL accounts (the agent receives it less the tx fee it
 *   pays, R18), at day d's mean SOL price. None (even with USDC sweeps), more than one, one outside
 *   [23:59:50Z, 00:01:00Z), or an agent inflow other than that fails the read naming the day (a missed sweep would merge
 *   two days), never 0: R40 removed R38's held day, since a held day cannot be told apart from a sweep outside the window
 *   (late, or mid-day) without reading ~49k txs a day, and a late one the next window never sees would lose the day's
 *   fees (review C1). One after 00:00:00Z (R35) is the day's, with `late_seconds` in the
 *   slice (omitted when on time, as `noop_sweeps`) and the advisory `pump:mayhem_late_sweep:<day>`; one before it (R36)
 *   likewise, with `early_seconds` and `pump:mayhem_early_sweep:<day>`: each sweep collects everything since the previous
 *   one, so an early or late sweep only moves its few seconds of fees between adjacent days.
 * - USDC part (R34, R39): Σ, over every agent-signed SweepFees changing the reserved recipients' USDC accounts (by owner
 *   and mint) in day d's USDC window [d 00:30:00Z, (d+1) 00:30:00Z) (boundaries; consecutive days' windows share their
 *   bound, so every USDC sweep is one day's, none dropped), their USDC fall at par; per tx it must equal the agent's USDC
 *   gain exactly and hold all 8 reserved USDC accounts, else the read fails naming the tx. The sweeps are found on the
 *   history of one of those accounts, `usdc_probe` (~500 txs a day, each read; its owner and mint checked in every tx);
 *   a USDC sweep in the SOL window missing from it fails the read. A run needs the window closed: (d+1) 00:32Z; the
 *   probe is listed once the signature index shows the window's end (≤ 30 s, else the read fails; R40, review M1).
 *   In the slice as `usdc_sweeps` {count, usdc, usdc_raw, signatures, window_slots, probe_txs}.
 * - Others (no SOL, WSOL or USDC of the reserved set) are no-op re-sweeps: ignored (their tx fee is not a fee), counted
 *   in the slice as `noop_sweeps` and warned.
 * The row is SOL-tokened like Terminal's (R32): `amount` = value ÷ P_SOL(d) (the SOL part plus the USDC part in SOL at
 * the day's mean price), so the chain view's daily_mean gives the value back; the SOL drop stays in the slice and detail.
 */
async function mayhemFeesDaily(ctx: SourceContext, params: Record<string, unknown>): Promise<SourceValue> {
  const issues = validateMayhem(params);
  if (issues.length > 0) throw new Error(`params: ${issues.join('; ')}`);
  const globalName = params.global as string;
  const global = ctx.contract(globalName);
  const agent = ctx.contract(params.agent as string);
  const reserved = (params.reserved as string[]).map((name) => contractRef(ctx, name));
  const probe = contractRef(ctx, params.usdc_probe as string);

  // 1. The days (R4, R10), none before valid_from (M1): nothing to compute fails before any request.
  const plan = await planFrom(ctx, MAYHEM, params);
  // R39: a day is read only once its USDC window has closed (and settled): a stored day is never read again.
  const nowMs = Date.parse(ctx.nowIso);
  for (const day of plan.todo) {
    const closesMs = mayhemUsdcWindow(day).untilMs;
    if (nowMs < closesMs + MAYHEM_USDC_SETTLE_MS) {
      throw new Error(`pump: the Mayhem USDC window of ${day} closes at ${isoSec(closesMs / 1000)}; run at or after ${isoSec((closesMs + MAYHEM_USDC_SETTLE_MS) / 1000)} (R39)`);
    }
  }
  const reader = pumpReader(ctx, params);

  // 2. Global now: the reserved list must be the config's.
  const { slot, values } = await reader.accounts([global]);
  const g = values[0];
  if (!g) throw new Error(`pump: ${globalName} ${global}: no account`);
  const decoded = decodeGlobal(g.data, `pump Global ${globalName} ${global}`);
  const differ = reserved.flatMap((r, i) => (decoded.reservedFeeRecipients[i] === r.address ? [] : [`${r.name}: config ${r.address}, Global ${decoded.reservedFeeRecipients[i]}`]));
  if (differ.length > 0) {
    throw new Error(
      `pump: Global reserved_fee_recipients differ from config: this may be a rotation of the reserved list (update the config; backfill days before ` +
        `the rotation need the old list): ${differ.join('; ')}`,
    );
  }

  // 3. Priced first: an unpriced day is not read from the chain.
  const { priced, unpriced } = await solDayPrices(ctx, params.price_ref as string, plan.todo);
  if (priced.size === 0) throw new Error(`no day has its 24 chain prices of ${SOL_REF} (${unpriced.join(', ')}); no day was priced`);

  const points: DailyPoint[] = [];
  const warnings: AdapterWarning[] = [];
  const read: string[] = [];
  for (const day of plan.todo) {
    const price = priced.get(day);
    if (price === undefined) continue;
    const atMs = dayStartMs(addDays(day, 1));
    // R36: from 10 s before B(d+1); B(d+1) itself is not needed (every tx in the window is read and time-checked).
    const from = await reader.boundaryAt(atMs - MAYHEM_EARLY_MS);
    const until = await reader.boundaryAt(atMs + MAYHEM_WINDOW_MS);
    // Oldest first; a failed row is not read.
    const rows = (await reader.signaturesBetween(agent, from, until)).filter((r) => r.err === null).reverse();
    // Fetched up to the reader's in-flight limit at a time (R20); each is checked as it comes, in row order.
    const txs = await mapConcurrent(rows, FETCH_CONCURRENCY, async (r) => {
      const tx = await windowTx(reader, r.signature, from, until, 'agent');
      const logs = tx.meta?.logMessages;
      if (!Array.isArray(logs)) throw new Error(`pump: agent transaction ${r.signature} has no log messages`);
      return logs.includes(SWEEP_FEES_LOG) ? tx : null;
    });
    const sweeps = txs.filter((t): t is SolanaFullTx => t !== null);
    const window = `[${isoSec((atMs - MAYHEM_EARLY_MS) / 1000)}, ${isoSec((atMs + MAYHEM_WINDOW_MS) / 1000)}), slots ${from.slot}..${until.slot}`;
    // R29/R34: a SweepFees changing the reserved set's SOL is the day's SOL sweep, one changing its USDC a USDC sweep
    // (a tx can be both); one changing neither is a no-op re-sweep: ignored (its tx fee is not a fee).
    const sigOf = (t: SolanaFullTx) => t.transaction.signatures[0]!;
    const moving = sweeps.filter((t) => movesReserved(t, reserved));
    const usdcMoving = sweeps.filter((t) => movesReservedUsdc(t, reserved));
    const noops = sweeps.filter((t) => !moving.includes(t) && !usdcMoving.includes(t)).map(sigOf);
    // R40 (supersedes R38's held day): no SOL sweep fails, never 0. A held day cannot be told apart from a sweep outside
    // the window (late, or mid-day) without reading ~49k txs a day, and a late one the next window never sees would lose
    // the day.
    const r40 = `(${MAYHEM_NO_SWEEP})`;
    if (sweeps.length === 0) throw new Error(`pump: no Mayhem SweepFees by ${agent} for ${day} (none of its ${rows.length} successful txs in ${window}); a missing sweep would merge two days, never 0 ${r40}`);
    if (moving.length === 0) {
      const seen = [
        ...(usdcMoving.length > 0 ? [`${usdcMoving.length} USDC-only: ${usdcMoving.map(sigOf).join(', ')}`] : []),
        ...(noops.length > 0 ? [`${noops.length} no-op: ${noops.join(', ')}`] : []),
      ];
      throw new Error(
        `pump: no Mayhem SweepFees by ${agent} for ${day} changed the lamports or WSOL of the reserved set: no SOL sweep (a USDC-only sweep does not count as one) (${[...seen, `${rows.length} successful txs in ${window}`].join('; ')}); ` +
          `a missing sweep would merge two days, never 0 ${r40}`,
      );
    }
    if (moving.length > 1) {
      throw new Error(`pump: ${moving.length} Mayhem SweepFees txs for ${day} (${moving.map(sigOf).join(', ')}) change the lamports or WSOL of the reserved set, in ${window}; one a day is expected`);
    }
    const s = measureSweep(moving[0]!, day, atMs / 1000, agent, reserved);
    // R39: the USDC part from the probe's history over the day's USDC window; the SOL window's USDC sweeps must be there.
    const u = await mayhemUsdcDay(reader, day, agent, reserved, probe);
    const found = new Set(u.sweeps.map((x) => x.signature));
    for (const t of usdcMoving) {
      if (!found.has(sigOf(t))) throw new Error(`pump: the Mayhem USDC SweepFees ${sigOf(t)} in ${day}'s SOL window is not on ${probe.name} ${probe.address}'s history in ${u.window} (R39: the probe must be on every USDC sweep)`);
    }
    const usdcRaw = u.sweeps.reduce((a, x) => a + x.raw, 0n);
    const sol = Number(s.reserved) / LAMPORTS_PER_SOL;
    const usdcUsd = Number(usdcRaw) / 10 ** USDC_DECIMALS;
    const usdcSlice = {
      count: u.sweeps.length, usdc: usdcUsd, usdc_raw: rawJson(usdcRaw, 'USDC swept'), signatures: u.sweeps.map((x) => x.signature),
      window_slots: [u.from.slot, u.until.slot], probe_txs: u.rows,
    };
    points.push({
      day, value: sol * price + usdcUsd, amount: usdcRaw === 0n ? sol : sol + usdcUsd / price,
      slice: {
        basis: 'sweep_fees', signature: s.signature, slot: s.slot, block_time: isoSec(s.blockTime),
        ...(s.lateSeconds > 0 ? { late_seconds: s.lateSeconds } : {}),
        ...(s.earlySeconds > 0 ? { early_seconds: s.earlySeconds } : {}),
        reserved_decrease_lamports: lamportsJson(s.reserved, 'reserved decrease'), wsol_lamports: lamportsJson(s.wsol, 'WSOL decrease'), wsol_accounts: s.wsolAccounts,
        agent_inflow_lamports: lamportsJson(s.agentInflow, 'agent inflow'), tx_fee_lamports: s.fee, scanned_txs: rows.length, window_slots: [from.slot, until.slot],
        usdc_sweeps: usdcSlice, ...(noops.length > 0 ? { noop_sweeps: noops.length, noop_signatures: noops } : {}),
      },
    });
    if (s.lateSeconds > 0) {
      warnings.push({
        dedupeKey: `pump:mayhem_late_sweep:${day}`,
        detail: {
          day, signature: s.signature, block_time: isoSec(s.blockTime), late_seconds: s.lateSeconds,
          note: 'the SOL SweepFees landed after 00:00:00Z but inside the 60 s window: counted as the day\'s (R35); its seconds of fees belong to the next day, totals conserved',
        },
      });
    }
    if (s.earlySeconds > 0) {
      warnings.push({
        dedupeKey: `pump:mayhem_early_sweep:${day}`,
        detail: {
          day, signature: s.signature, block_time: isoSec(s.blockTime), early_seconds: s.earlySeconds,
          note: 'the SOL SweepFees landed before 00:00:00Z but inside the window\'s 10 s before it: counted as the day\'s (R36); its last seconds of the day\'s fees fall to the next day, totals conserved',
        },
      });
    }
    if (noops.length > 0) {
      warnings.push({
        dedupeKey: `pump:mayhem_noop_sweep:${day}`,
        detail: { day, noop_sweeps: noops.length, signatures: noops, note: 'SweepFees txs that changed no lamports, WSOL or USDC of the reserved set: ignored (their tx fee is not a fee)' },
      });
    }
    const usdcNote = u.sweeps.length > 0 ? ` + ${usdcUsd} USDC in ${u.sweeps.length} USDC sweep${u.sweeps.length === 1 ? '' : 's'} (${u.sweeps.map((x) => x.signature.slice(0, 8)).join(', ')})` : ' + no USDC sweep';
    const noopNote = noops.length > 0 ? `; ${noops.length} no-op SweepFees ignored (${noops.map((n) => n.slice(0, 8)).join(', ')})` : '';
    // After the "(agent nets …)" group, so r6_acceptance.py's `<day> tx <sig> <n> lamports (` parse holds (R35 review M1).
    const timeNote = s.lateSeconds > 0 ? `, at ${isoSec(s.blockTime)}, ${s.lateSeconds} s late (R35)` : s.earlySeconds > 0 ? `, at ${isoSec(s.blockTime)}, ${s.earlySeconds} s early (R36)` : '';
    read.push(`${day} tx ${s.signature.slice(0, 8)} ${s.reserved} lamports (agent nets ${s.agentInflow}, fee ${s.fee ?? '?'})${timeNote}${usdcNote}${noopNote}`);
  }

  const left = plan.remaining > 0 ? `; ${plan.remaining} missing day${plan.remaining === 1 ? '' : 's'} left for later runs (max_scan_days)` : '';
  const miss = unpriced.length > 0 ? `; no price (fewer than 24 chain hours of ${SOL_REF}) for ${unpriced.join(', ')}` : '';
  return {
    kind: 'daily_series',
    points,
    token: SOL_TOKEN,
    detail:
      `pump mayhem fees (the reserved recipients' SOL fall in ${agent}'s SweepFees at about 00:00:00Z the next day (10 s early to 60 s late, R35/R36; none fails, R40) at the day's mean SOL price + their USDC fall in its SweepFees of [d 00:30Z, d+1 00:30Z) on ${probe.address}'s history at par (R39); ` +
      `amount in SOL = value / price): days ${list(points.map((p) => p.day))}; ` +
      `already stored: ${list(plan.stored)}${left}${plan.note}${miss}; ${list(read)}; reserved list = Global at slot ${slot}; ${reader.stats.requests} RPC requests`,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

// ---- pump.terminal_fees_daily ----------------------------------------------------------------------------------------

const TERMINAL = 'pump.terminal_fees_daily';
const TERMINAL_ROLES = ['fee_wallet', 'cashback', 'treasury', 'buyback'] as const;
/** The direct-USDC residual a day may hold before the read fails (R31): ~$0.9-3.1k measured 12-01..07. */
const DEFAULT_MAX_DIRECT_USDC = 10_000;
/** The swap feeding a USDC forward lies at most this far before it (measured ~5-6 s; the fixture capture's rule). */
const SWAP_LOOKBACK_SEC = 120;
/** A Terminal throw aborts the adapter's whole run (review I1): no day of it is written, yesterday included. */
const NO_DAY_WRITTEN = 'this run fails and writes no day (none of its days)';

/** `windowTx` for Terminal: its data-integrity throws also say the run fails and writes no day. */
const terminalTx = (reader: SolanaReader, sig: string, from: Boundary, until: Boundary, what: string): Promise<SolanaFullTx> =>
  windowTx(reader, sig, from, until, what).catch((e: unknown) => {
    throw new Error(`${e instanceof Error ? e.message : String(e)}; ${NO_DAY_WRITTEN}`, { cause: e });
  });

function validateTerminal(p: Record<string, unknown>, ctx?: AdapterValidateContext): string[] {
  const out = [...commonParamIssues(p, [...TERMINAL_ROLES, 'usdc_account', 'usdc_destinations', 'swap_pool', 'max_direct_usdc_per_day', 'valid_from'], ctx), ...validFromIssues(p)];
  for (const k of [...TERMINAL_ROLES, 'usdc_account', 'swap_pool']) if (!isName(p[k])) out.push(`${k} must be a contract name`);
  const dests = p.usdc_destinations;
  const destsOk = Array.isArray(dests) && dests.length > 0 && dests.every(isName) && new Set(dests).size === dests.length;
  if (!destsOk) out.push('usdc_destinations must be a list of distinct contract names (at least one)');
  const names = [...TERMINAL_ROLES, 'usdc_account', 'swap_pool'].map((k) => p[k]);
  if (names.every(isName) && destsOk && new Set([...names, ...(dests as string[])]).size !== names.length + (dests as string[]).length) {
    out.push('fee_wallet, cashback, treasury, buyback, usdc_account, swap_pool and each usdc_destinations entry must be different contracts');
  }
  const cap = p.max_direct_usdc_per_day;
  if (cap !== undefined && !(typeof cap === 'number' && Number.isFinite(cap) && cap > 0)) out.push('max_direct_usdc_per_day must be a positive number of USDC (default 10000)');
  return out;
}

/** A non-fee flow into the fee wallet or the cashback float out of the treasury or the buyback wallet (R19). */
interface TerminalTopup {
  signature: string;
  from: string;
  to: string;
  lamports: number;
}

/**
 * The successful txs in [B(d), B(d+1)) on the treasury's and the buyback wallet's histories (low traffic; a tx touching
 * both is read once), split into:
 * - sweeps: Σ the lamports a tx the fee wallet signed moved to the treasury and the buyback wallet (it must have lost at
 *   least that much, top-ups into it aside);
 * - top-ups (R19): in any tx, whoever signed it, lamports the treasury or the buyback wallet lost while the fee wallet or
 *   the cashback gained (a top-up of the cashback float or a refund to the fee wallet). They are in Δfee wallet or
 *   Δcashback but are not fees: listed, and subtracted by the caller. Each side's tx fee is set aside (a source that pays
 *   it loses that much more; a receiver that pays it gains that much less), and losses are matched to gains in order
 *   (treasury, buyback → fee wallet, cashback), so a pair moves at most what one side lost and the other gained.
 * A tx that is neither is `other`.
 */
async function terminalScan(reader: SolanaReader, b0: Boundary, b1: Boundary, w: Record<(typeof TERMINAL_ROLES)[number], VaultRef>) {
  const rows = new Map<string, number>();
  for (const a of [w.treasury, w.buyback]) for (const r of await reader.signaturesBetween(a.address, b0, b1)) if (r.err === null) rows.set(r.signature, r.slot);
  let lamports = 0n;
  let sweeps = 0;
  let other = 0;
  let topupLamports = 0n;
  const topups: TerminalTopup[] = [];
  for (const [sig] of [...rows].sort((x, y) => x[1] - y[1] || (x[0] < y[0] ? -1 : 1))) {
    const tx = await terminalTx(reader, sig, b0, b1, 'terminal');
    const balances = lamportBalances(tx);
    const payer = accountKeysOf(tx)[0];
    const rawFee = (tx.meta as { fee?: unknown } | null)?.fee;
    if (!(typeof rawFee === 'number' && Number.isSafeInteger(rawFee) && rawFee >= 0)) throw new Error(`pump: terminal transaction ${sig} has no tx fee in its meta; ${NO_DAY_WRITTEN}`);
    const fee = BigInt(rawFee);
    // Change of `a` in this tx, its tx fee (if it paid it) given back.
    const change = (a: VaultRef) => {
      const b = balances.get(a.address);
      return b ? b.post - b.pre + (a.address === payer ? fee : 0n) : 0n;
    };
    const left = [w.treasury, w.buyback].map((a) => ({ a, n: -change(a) })).filter((x) => x.n > 0n);
    const room = [w.fee_wallet, w.cashback].map((a) => ({ a, n: change(a) })).filter((x) => x.n > 0n);
    let into = 0n;
    let intoFeeWallet = 0n;
    for (const src of left) {
      for (const dst of room) {
        const n = src.n < dst.n ? src.n : dst.n;
        if (n <= 0n) continue;
        src.n -= n;
        dst.n -= n;
        into += n;
        if (dst.a === w.fee_wallet) intoFeeWallet += n;
        topups.push({ signature: sig, from: src.a.address, to: dst.a.address, lamports: lamportsJson(n, `top-up in ${sig}`) });
      }
    }
    topupLamports += into;
    const gain = (a: VaultRef) => {
      const b = balances.get(a.address);
      return b && b.post > b.pre ? b.post - b.pre : 0n;
    };
    const moved = signersOf(tx).includes(w.fee_wallet.address) ? gain(w.treasury) + gain(w.buyback) : 0n;
    if (moved === 0n) {
      if (into === 0n) other++;
      continue;
    }
    const f = balances.get(w.fee_wallet.address)!;
    const lost = f.pre - f.post + intoFeeWallet;
    if (lost < moved) throw new Error(`pump: terminal tx ${sig} moved ${moved} lamports to the treasury and buyback, but the fee wallet ${w.fee_wallet.address} lost ${lost}; ${NO_DAY_WRITTEN}`);
    lamports += moved;
    sweeps++;
  }
  return { lamports, sweeps, other, topupLamports, topups };
}

/** Terminal's USDC leg (R31): the fee wallet's USDC account, where its forwards may go, and the pool its swaps use. */
interface TerminalUsdc {
  account: VaultRef;
  destinations: VaultRef[];
  pool: string;
}

/**
 * `address`'s USDC (raw) on one side of a tx, from its token balances; null when the tx holds no token balance of it on
 * that side (or not the address at all). The entry must be USDC with an integer amount, and of `owner` when given.
 */
function usdcSide(tx: SolanaFullTx, address: string, side: 'pre' | 'post', owner?: string): bigint | null {
  const sig = tx.transaction.signatures[0]!;
  const index = accountKeysOf(tx).indexOf(address);
  if (index < 0) return null;
  const list = side === 'pre' ? tx.meta?.preTokenBalances : tx.meta?.postTokenBalances;
  if (!Array.isArray(list)) throw new Error(`pump: terminal transaction ${sig}: its ${side} token balances are not a list; ${NO_DAY_WRITTEN}`);
  let found: bigint | null = null;
  for (const b of list) {
    if ((b as { accountIndex?: unknown }).accountIndex !== index) continue;
    if (b.mint !== USDC_MINT) throw new Error(`pump: terminal transaction ${sig}: the ${side} token balance of ${address} is of mint ${String(b.mint)}, not USDC ${USDC_MINT}; ${NO_DAY_WRITTEN}`);
    if (owner !== undefined && b.owner !== owner) throw new Error(`pump: terminal transaction ${sig}: ${address} is owned by ${String(b.owner)}, not the fee wallet ${owner}; ${NO_DAY_WRITTEN}`);
    const amount = (b.uiTokenAmount as { amount?: unknown } | undefined)?.amount;
    if (!(typeof amount === 'string' && /^\d+$/.test(amount))) throw new Error(`pump: terminal transaction ${sig}: a ${side} token balance of ${address} has no integer amount (${JSON.stringify(amount)}); ${NO_DAY_WRITTEN}`);
    if (found !== null) throw new Error(`pump: terminal transaction ${sig}: two ${side} token balances of ${address}; ${NO_DAY_WRITTEN}`);
    found = BigInt(amount);
  }
  return found;
}

/** `address`'s USDC change in a tx (a side with no balance is 0: created or closed in it); null when the tx does not hold it. */
function usdcChange(tx: SolanaFullTx, address: string): bigint | null {
  if (!accountKeysOf(tx).includes(address)) return null;
  return (usdcSide(tx, address, 'post') ?? 0n) - (usdcSide(tx, address, 'pre') ?? 0n);
}

/**
 * The USDC account's balance at a boundary: its post USDC balance (of `owner`) in its newest successful tx before the
 * boundary block. No successful tx before the boundary fails the run (review M1): the accounts read (Terminal's HDyBe6,
 * the app fee wallet's 3F72P7, R38) were active before their lines' first days, so an empty history is a reader fault,
 * never a balance of 0.
 */
async function usdcAt(reader: SolanaReader, account: VaultRef, owner: string, at: Boundary): Promise<bigint> {
  const last = await reader.lastSuccessBefore(account.address, at);
  if (last === null) {
    throw new Error(`pump: ${account.name} ${account.address} has no successful tx before the boundary slot ${at.slot}: its USDC balance there is unknown (it is not taken as 0); ${NO_DAY_WRITTEN}`);
  }
  const sig = last.signature;
  const tx = await reader.transaction(sig);
  if (tx === null) throw new Error(`pump: transaction ${sig} of ${account.name} ${account.address} was not found; ${NO_DAY_WRITTEN}`);
  if (tx.meta?.err !== null) throw new Error(`pump: transaction ${sig} of ${account.name} ${account.address} failed on chain (${JSON.stringify(tx.meta?.err ?? 'no meta')}), its signature row said it succeeded; ${NO_DAY_WRITTEN}`);
  if (!(typeof tx.slot === 'number' && tx.slot < at.slot)) throw new Error(`pump: transaction ${sig} of ${account.name} ${account.address} is at slot ${tx.slot}, not before the boundary slot ${at.slot}; ${NO_DAY_WRITTEN}`);
  const b = usdcSide(tx, account.address, 'post', owner);
  if (b === null) throw new Error(`pump: transaction ${sig} holds no post USDC balance of ${account.name} ${account.address}; ${NO_DAY_WRITTEN}`);
  return b;
}

/** The day's USDC forwards out of the fee wallet's USDC account and the swaps that fed them (R31, R32). */
interface TerminalUsdcFlows {
  forwarded: Map<string, bigint>;
  forwards: string[];
  /** The day's swaps (in [B(d), B(d+1))) for the guard; `forwardedNextDay` are those whose forward lies after B(d+1). */
  swaps: { count: number; solLamports: bigint; usdcRaw: bigint; signatures: string[]; forwardedNextDay: string[] };
  /** The day's forwards with no swap found (their USDC stays in the residual). */
  withoutSwap: string[];
  /** The day's forwards whose swap lies in the 120 s before B(d) (the prior day's guard holds it). */
  ofPriorDaySwap: { forward: string; swap: string }[];
}

/** A swap of the fee wallet into its USDC account: its signature, slot, the USDC credited and the fee wallet's SOL drop. */
interface SwapHit { signature: string; slot: number; usdcRaw: bigint; solLamports: bigint }

/**
 * The swap feeding forward `f`, as the fixture capture found it (tests/fixtures/pump README, terminal/usdc): walking
 * `rows` (successful rows of the USDC account, newest first) back from the forward (strictly earlier slots, `skip`ped
 * forwards passed) for at most 120 s; the newest one the fee wallet signed that holds the swap pool and credits the
 * account. A swap already `matched` ends the walk (`stop`), as does a row more than 120 s back; `exhausted` = every row was
 * walked inside the 120 s (the window reaches further back than `rows`).
 */
async function walkToSwap(
  f: SolanaSignature, rows: readonly SolanaSignature[], skip: ReadonlySet<string>, matched: ReadonlySet<string>,
  read: (sig: string) => Promise<SolanaFullTx>, feeWallet: string, u: TerminalUsdc,
): Promise<SwapHit | 'stop' | 'exhausted'> {
  const hd = u.account.address;
  if (f.blockTime === null) throw new Error(`pump: terminal USDC forward ${f.signature} has no block time in ${hd}'s signature rows; ${NO_DAY_WRITTEN}`);
  for (const x of rows) {
    if (x.slot >= f.slot || skip.has(x.signature)) continue;
    if (x.blockTime === null) throw new Error(`pump: ${hd}'s signature row ${x.signature} has no block time; ${NO_DAY_WRITTEN}`);
    if (x.blockTime < f.blockTime - SWAP_LOOKBACK_SEC || matched.has(x.signature)) return 'stop';
    const tx = await read(x.signature);
    if (!signersOf(tx).includes(feeWallet) || !accountKeysOf(tx).includes(u.pool)) continue;
    const credit = usdcChange(tx, hd);
    if (credit === null || credit <= 0n) continue;
    const lam = lamportBalances(tx).get(feeWallet);
    return { signature: x.signature, slot: x.slot, usdcRaw: credit, solLamports: lam ? lam.pre - lam.post : 0n };
  }
  return 'exhausted';
}

/** The listed destinations' net USDC credit in a tx, per destination and in total. */
function destinationCredits(tx: SolanaFullTx, u: TerminalUsdc) {
  const credits = u.destinations.map((d) => [d.address, usdcChange(tx, d.address) ?? 0n] as const);
  return { credits, credit: credits.reduce((a, [, c]) => a + c, 0n) };
}

/**
 * The fee wallet's USDC forwards in [B(d), B(d+1)) and the swaps feeding them (R31), cheaply: the signatures of the USDC
 * account (HDyBe6…, ~5k a day, ~5 pages) and of each listed destination (one page each) are listed; only the successful
 * txs on both lists (the forwards, 2-17 a day) are read. Each forward must be signed by the fee wallet and debit the USDC
 * account exactly what the listed destinations are credited (net), else the run fails naming it; one moving nothing is
 * not a forward. A tx moving USDC from the account to a destination NOT listed is on no destination list: never read, it
 * lowers ΔHDyBe6 and shows only through the caller's residual guard. A J5 tx that swaps and forwards at once fails that
 * debit = credit check (fail-safe; not seen on chain).
 * For the guard, each forward's swap is found by `walkToSwap` over the day's rows. Midnight (review I1, R32):
 * - The forwards in the first 120 s after B(d+1) (the account and each destination listed over [B(d+1), E), E = the
 *   boundary at B(d+1) + 120 s; one page each) are walked too, over those rows and then the day's: a swap found before
 *   B(d+1) is day d's and joins its guard set (`forwardedNextDay`), never the value (ΔHDyBe6 already holds it). Such a
 *   late tx is taken as a forward when the fee wallet signed it and the listed destinations gained USDC in it; day d+1
 *   checks it in full.
 * - A day-d forward whose walk runs past B(d) inside its 120 s continues over the account's rows in the 120 s before B(d):
 *   a swap found there is labelled `forward_of_prior_day_swap` (day d−1's guard holds it); else it is counted
 *   `withoutSwap` and its USDC stays in the residual.
 */
async function terminalUsdcFlows(reader: SolanaReader, b0: Boundary, b1: Boundary, feeWallet: string, u: TerminalUsdc): Promise<TerminalUsdcFlows> {
  const hd = u.account.address;
  const okRows = async (a: string, from: Boundary, until: Boundary) => (await reader.signaturesBetween(a, from, until)).filter((r) => r.err === null); // newest first
  const destRows = async (from: Boundary, until: Boundary) => {
    const out = new Set<string>();
    for (const d of u.destinations) for (const r of await reader.signaturesBetween(d.address, from, until)) out.add(r.signature);
    return out;
  };
  const txMemo = new Map<string, Promise<SolanaFullTx>>();
  const reading = (from: Boundary, until: Boundary, what: string) => (sig: string) => {
    let p = txMemo.get(sig);
    if (!p) {
      p = terminalTx(reader, sig, from, until, what);
      txMemo.set(sig, p);
    }
    return p;
  };

  const ok = await okRows(hd, b0, b1);
  const toDest = await destRows(b0, b1);
  const fwdRows = ok.filter((r) => toDest.has(r.signature)).reverse(); // oldest first
  const fwdTxs = await mapConcurrent(fwdRows, FETCH_CONCURRENCY, (r) => reading(b0, b1, 'terminal USDC forward')(r.signature));
  const forwarded = new Map(u.destinations.map((d) => [d.address, 0n]));
  const moved: string[] = [];
  fwdTxs.forEach((tx, i) => {
    const sig = fwdRows[i]!.signature;
    const pre = usdcSide(tx, hd, 'pre', feeWallet);
    const post = usdcSide(tx, hd, 'post', feeWallet);
    if (pre === null || post === null) throw new Error(`pump: terminal USDC forward ${sig} holds no ${pre === null ? 'pre' : 'post'} USDC balance of ${hd}; ${NO_DAY_WRITTEN}`);
    const { credits, credit } = destinationCredits(tx, u);
    // Net flows: a J5-signed return from a destination would count negative, exactly as it moved.
    if (pre - post !== credit) {
      throw new Error(`pump: terminal USDC forward ${sig}: ${hd} was debited ${pre - post} but the listed destinations were credited ${credit} (raw USDC: ${credits.map(([a, c]) => `${a} ${c}`).join(', ')}); ${NO_DAY_WRITTEN}`);
    }
    if (credit === 0n) return;
    if (!signersOf(tx).includes(feeWallet)) throw new Error(`pump: terminal USDC forward ${sig} is not signed by the fee wallet ${feeWallet}; ${NO_DAY_WRITTEN}`);
    moved.push(sig);
    for (const [a, c] of credits) forwarded.set(a, forwarded.get(a)! + c);
  });

  const isForward = new Set(fwdRows.map((r) => r.signature));
  const matched = new Set<string>();
  const swaps = { count: 0, solLamports: 0n, usdcRaw: 0n, signatures: [] as string[], forwardedNextDay: [] as string[] };
  const take = (s: SwapHit) => {
    swaps.count++;
    swaps.usdcRaw += s.usdcRaw;
    swaps.solLamports += s.solLamports;
    swaps.signatures.push(s.signature);
  };
  const withoutSwap: string[] = [];
  const ofPriorDaySwap: { forward: string; swap: string }[] = [];
  let prior: Promise<{ from: Boundary; rows: SolanaSignature[] }> | undefined;
  for (const f of fwdRows.filter((r) => moved.includes(r.signature))) {
    const hit = await walkToSwap(f, ok, isForward, matched, reading(b0, b1, 'terminal USDC swap'), feeWallet, u);
    if (typeof hit === 'object') {
      matched.add(hit.signature);
      take(hit);
      continue;
    }
    if (hit === 'exhausted' && f.blockTime! - SWAP_LOOKBACK_SEC <= b0.blockTime) {
      prior ??= (async () => {
        const from = await reader.boundaryAt((b0.blockTime - SWAP_LOOKBACK_SEC) * 1000);
        return { from, rows: await okRows(hd, from, b0) };
      })();
      const p = await prior;
      const before = await walkToSwap(f, p.rows, isForward, new Set(), reading(p.from, b0, 'terminal USDC swap before the day'), feeWallet, u);
      if (typeof before === 'object') {
        ofPriorDaySwap.push({ forward: f.signature, swap: before.signature });
        continue;
      }
    }
    withoutSwap.push(f.signature);
  }

  // The forwards of the first 120 s after B(d+1): their swaps before B(d+1) are day d's (R32).
  const until = await reader.boundaryAt((b1.blockTime + SWAP_LOOKBACK_SEC) * 1000);
  const late = await okRows(hd, b1, until);
  const lateDest = await destRows(b1, until);
  const lateFwdRows = late.filter((r) => lateDest.has(r.signature)).reverse(); // oldest first
  const readLate = reading(b1, until, 'terminal USDC forward after the day');
  const lateFwds: SolanaSignature[] = [];
  for (const r of lateFwdRows) {
    const tx = await readLate(r.signature);
    if (signersOf(tx).includes(feeWallet) && destinationCredits(tx, u).credit > 0n) lateFwds.push(r);
  }
  if (lateFwds.length > 0) {
    const skip = new Set([...isForward, ...lateFwdRows.map((r) => r.signature)]);
    const rows = [...late, ...ok];
    const read = reading(b0, until, 'terminal USDC swap');
    for (const f of lateFwds) {
      const hit = await walkToSwap(f, rows, skip, matched, read, feeWallet, u);
      if (typeof hit !== 'object') continue;
      matched.add(hit.signature);
      if (hit.slot >= b1.slot) continue; // day d+1's own swap
      take(hit);
      swaps.forwardedNextDay.push(hit.signature);
    }
  }
  return { forwarded, forwards: moved, swaps, withoutSwap, ofPriorDaySwap };
}

/**
 * pump.fun Terminal's fees per closed UTC day (scoping d-uncovered-fees.md §1.3; R31). Trade fees accrue in the fee wallet
 * (J5XGH…) as SOL, and as USDC in its USDC account (HDyBe6…) for USDC-quoted trades. The fee wallet sweeps SOL at irregular
 * times 50/50 to the treasury and the buyback wallet, tops up the cashback float (DoAsx…) that pays users, and swaps SOL
 * to USDC on the PumpSwap SOL/USDC pool (`swap_pool`) into its USDC account, forwarding that USDC within seconds to the
 * `usdc_destinations` (899bwz…, Y112Hn…). Day d = P_SOL(d) × SOL part + USDC part (USDC at par):
 * - SOL part = ΔJ5XGH + ΔDoAsx + Σ sweeps in [B(d), B(d+1)), each balance the wallet's postBalance in its newest successful
 *   tx before the boundary block (`lamportsAt`); the fee wallet's top-ups of the cashback cancel out. Lamports the
 *   treasury or the buyback wallet send into the fee wallet or the cashback (a top-up or refund, any signer, R19) are not
 *   fees: subtracted, listed in the slice, and warned `pump:terminal_topup:<d>`. Such flows from any other wallet are not
 *   visible (the fee wallet's and the cashback's own ~25k txs a day are not scanned) and count as fees.
 * - USDC part = ΔHDyBe6 (post USDC balance of its newest successful tx before each boundary; none fails the run, review
 *   M1) + Σ the day's forwards to the listed destinations (`terminalUsdcFlows`). The swapped SOL left
 *   ΔJ5XGH, so it counts once, at its realised USDC.
 * Guard: the direct-USDC residual ΔHDyBe6 − swap USDC in + forwards out (the 1 % fee on USDC-quoted trades, $0.9-3.1k a
 * day measured) must be within [0, max_direct_usdc_per_day] (default 10000), else the run fails naming the figures (the
 * throw aborts the whole run: no day of it is written). The day's swaps include those forwarded in the first 120 s after
 * B(d+1) (R32), so a swap/forward pair straddling midnight does not inflate it. A forward with no swap found warns
 * `pump:terminal_forward_without_swap:<d>` (its USDC sits in the residual). An HDyBe6 outflow to an unlisted destination
 * is seen only through this residual (row detail says so; R33).
 * The row is SOL-tokened: `amount` = value ÷ P_SOL(d) (the SOL part plus the USDC part in SOL at the day's mean price), so
 * the chain view's daily_mean (amount × the day's 24-hour mean) gives the value back; the parts are in the slice and the
 * detail. A negative day (cashback paid above the day's fees) is written as measured (the adapter is `signed`) with an
 * AdapterWarning `pump:terminal_negative:<d>`.
 */
async function terminalFeesDaily(ctx: SourceContext, params: Record<string, unknown>): Promise<SourceValue> {
  const issues = validateTerminal(params);
  if (issues.length > 0) throw new Error(`params: ${issues.join('; ')}`);
  const w = Object.fromEntries(TERMINAL_ROLES.map((k) => [k, contractRef(ctx, params[k] as string)])) as Record<(typeof TERMINAL_ROLES)[number], VaultRef>;
  const u: TerminalUsdc = {
    account: contractRef(ctx, params.usdc_account as string),
    destinations: (params.usdc_destinations as string[]).map((n) => contractRef(ctx, n)),
    pool: ctx.contract(params.swap_pool as string),
  };
  const cap = typeof params.max_direct_usdc_per_day === 'number' ? params.max_direct_usdc_per_day : DEFAULT_MAX_DIRECT_USDC;
  const capRaw = BigInt(Math.round(cap * 10 ** USDC_DECIMALS));

  const plan = await planFrom(ctx, TERMINAL, params); // none before valid_from (M1)
  const reader = pumpReader(ctx, params);
  const { priced, unpriced } = await solDayPrices(ctx, params.price_ref as string, plan.todo);
  if (priced.size === 0) throw new Error(`no day has its 24 chain prices of ${SOL_REF} (${unpriced.join(', ')}); no day was priced`);

  const boundary = boundaries(reader);
  const memo = new Map<string, Promise<bigint>>();
  const balanceAt = (a: VaultRef, b: Boundary) => {
    const key = `${a.address}@${b.slot}`;
    let p = memo.get(key);
    if (!p) {
      p = lamportsAt(reader, a.address, a.name, b);
      memo.set(key, p);
    }
    return p;
  };
  const usdcMemo = new Map<number, Promise<bigint>>();
  const usdcBalanceAt = (b: Boundary) => {
    let p = usdcMemo.get(b.slot);
    if (!p) {
      p = usdcAt(reader, u.account, w.fee_wallet.address, b);
      usdcMemo.set(b.slot, p);
    }
    return p;
  };
  const short = (a: string) => `${a.slice(0, 8)}…`;
  const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
  const points: DailyPoint[] = [];
  const warnings: AdapterWarning[] = [];
  const read: string[] = [];
  for (const day of plan.todo) {
    const price = priced.get(day);
    if (price === undefined) continue;
    const b0 = await boundary(day);
    const b1 = await boundary(addDays(day, 1));
    // SOL part.
    const feeWallet = (await balanceAt(w.fee_wallet, b1)) - (await balanceAt(w.fee_wallet, b0));
    const cashback = (await balanceAt(w.cashback, b1)) - (await balanceAt(w.cashback, b0));
    const swept = await terminalScan(reader, b0, b1, w);
    const solLamports = feeWallet + cashback + swept.lamports - swept.topupLamports;
    const sol = Number(solLamports) / LAMPORTS_PER_SOL;
    const solUsd = sol * price;
    // USDC part (R31).
    const start = await usdcBalanceAt(b0);
    const end = await usdcBalanceAt(b1);
    const change = end - start;
    const flows = await terminalUsdcFlows(reader, b0, b1, w.fee_wallet.address, u);
    const forwardedRaw = [...flows.forwarded.values()].reduce((a, b) => a + b, 0n);
    const usdcRaw = change + forwardedRaw;
    const direct = change - flows.swaps.usdcRaw + forwardedRaw;
    const figures = `direct USDC residual ${direct} raw (ΔHDyBe6 ${change} − swap USDC in ${flows.swaps.usdcRaw} + forwards out ${forwardedRaw})`;
    if (direct < 0n) {
      throw new Error(`pump: terminal ${day}: ${figures} is below 0 (an outflow of ${u.account.address} to an unlisted destination, or an unlisted inflow taken for a swap?); ${NO_DAY_WRITTEN}`);
    }
    if (direct > capRaw) {
      throw new Error(`pump: terminal ${day}: ${figures} is above max_direct_usdc_per_day ${cap} (an unlisted inflow, or a swap whose forward was missed?); ${NO_DAY_WRITTEN}`);
    }
    const usdcUsd = Number(usdcRaw) / 10 ** USDC_DECIMALS;
    const value = solUsd + usdcUsd;
    const parts = {
      sol_part_lamports: lamportsJson(solLamports, 'SOL part'), fee_wallet_change_lamports: lamportsJson(feeWallet, 'fee wallet change'),
      cashback_change_lamports: lamportsJson(cashback, 'cashback change'), sweep_lamports: lamportsJson(swept.lamports, 'sweeps'),
    };
    const topups = { topup_lamports: lamportsJson(swept.topupLamports, 'top-ups'), topups: swept.topups.map((t) => ({ ...t })) };
    const swaps = {
      count: flows.swaps.count, sol_lamports: lamportsJson(flows.swaps.solLamports, 'swapped SOL'), usdc_raw: rawJson(flows.swaps.usdcRaw, 'swap USDC'),
      signatures: flows.swaps.signatures, forwarded_next_day: flows.swaps.forwardedNextDay,
    };
    points.push({
      day, value, amount: usdcRaw === 0n ? sol : sol + usdcUsd / price,
      slice: {
        basis: 'balances_sweeps_usdc', ...parts, sol_part_usd: solUsd, sweeps: swept.sweeps, other_txs: swept.other, ...topups,
        usdc_part_raw: rawJson(usdcRaw, 'USDC part'), usdc_part_usd: usdcUsd,
        usdc_start_raw: rawJson(start, 'USDC at start'), usdc_end_raw: rawJson(end, 'USDC at end'), usdc_change_raw: rawJson(change, 'USDC change'),
        usdc_forwarded_raw: Object.fromEntries([...flows.forwarded].map(([a, n]) => [a, rawJson(n, `USDC forwarded to ${a}`)])), usdc_forwards: flows.forwards,
        usdc_direct_raw: rawJson(direct, 'direct USDC'), swaps, forwards_without_swap: flows.withoutSwap.length, forward_of_prior_day_swap: flows.ofPriorDaySwap.map((x) => ({ ...x })),
        boundary_slots: [b0.slot, b1.slot],
      },
    });
    const fwd = [...flows.forwarded].map(([a, n]) => `${short(a)} ${Number(n) / 10 ** USDC_DECIMALS}`).join(', ');
    read.push(
      `${day}: sol_part ${sol} SOL ($${solUsd.toFixed(2)}), usdc ${usdcUsd} (ΔUSDC account ${Number(change) / 10 ** USDC_DECIMALS}; forwarded ${fwd}; direct ${Number(direct) / 10 ** USDC_DECIMALS}; ` +
        `${flows.swaps.count} swaps ${Number(flows.swaps.solLamports) / LAMPORTS_PER_SOL} SOL → ${Number(flows.swaps.usdcRaw) / 10 ** USDC_DECIMALS} USDC` +
        `${flows.swaps.forwardedNextDay.length > 0 ? ` (${count(flows.swaps.forwardedNextDay.length, 'swap')} forwarded after B(d+1))` : ''}` +
        `${flows.ofPriorDaySwap.length > 0 ? `, ${count(flows.ofPriorDaySwap.length, 'forward')} of a prior-day swap` : ''}` +
        `${flows.withoutSwap.length > 0 ? `, ${count(flows.withoutSwap.length, 'forward')} without a swap` : ''}; forwards ${list(flows.forwards.map(short))})`,
    );
    if (flows.withoutSwap.length > 0) {
      warnings.push({
        dedupeKey: `pump:terminal_forward_without_swap:${day}`,
        detail: { day, forwards: flows.withoutSwap, note: 'no swap of the fee wallet in the 120 s before it (nor before B(d)): its USDC stays in the direct-USDC residual, which nears max_direct_usdc_per_day' },
      });
    }
    if (swept.topups.length > 0) {
      warnings.push({ dedupeKey: `pump:terminal_topup:${day}`, detail: { day, ...topups, note: 'treasury/buyback lamports into the fee wallet or the cashback: not fees, subtracted' } });
    }
    if (value < 0) {
      warnings.push({
        dedupeKey: `pump:terminal_negative:${day}`,
        detail: { day, ...parts, usdc_part_raw: rawJson(usdcRaw, 'USDC part'), value_usd: value, note: 'cashback paid out above the day\'s fees (SOL part × price + USDC part < 0): written as measured' },
      });
    }
  }

  const left = plan.remaining > 0 ? `; ${plan.remaining} missing day${plan.remaining === 1 ? '' : 's'} left for later runs (max_scan_days)` : '';
  const miss = unpriced.length > 0 ? `; no price (fewer than 24 chain hours of ${SOL_REF}) for ${unpriced.join(', ')}` : '';
  return {
    kind: 'daily_series',
    points,
    token: SOL_TOKEN,
    detail:
      `pump terminal fees (SOL part: Δ${w.fee_wallet.address} + Δ${w.cashback.address} + its sweeps to ${w.treasury.address} and ${w.buyback.address} ` +
      `− their top-ups of the two, at the day's mean SOL price; USDC part at par: Δ${u.account.address} + its forwards to ${u.destinations.map((d) => d.address).join(', ')}; ` +
      `amount in SOL = value / price): days ${list(points.map((p) => p.day))}; already stored: ${list(plan.stored)}${left}${plan.note}${miss}; ${list(read)}; ${reader.stats.requests} RPC requests; ` +
      'limit: top-ups into the fee wallet or the cashback from wallets other than the treasury and the buyback are not visible (not scanned) and count as fees; ' +
      `USDC outflows of ${u.account.address} to destinations not listed are not read: they show only through the direct-USDC residual guard ` +
      `(ΔUSDC account − swap USDC in + forwards out within 0..${cap} USDC a day, else the run fails), so an unlisted outflow smaller than the residual lowers the day unseen`,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

// ---- pump.app_fees_daily ---------------------------------------------------------------------------------------------

const APP_FEE = 'pump.app_fees_daily';
const USDC_DECIMALS = 6;
/** An SPL token account (classic Token program): mint at bytes 0..32. */
const SPL_TOKEN_ACCOUNT_SIZE = 165;
/** The excluded inflows a day's slice lists one by one (all are counted and summed). */
const LISTED_INFLOWS = 20;

function validateAppFee(p: Record<string, unknown>, ctx?: AdapterValidateContext): string[] {
  const out = commonParamIssues(p, ['fee_wallet', 'fee_wallet_usdc', 'scan_account', 'valid_from'], ctx, { priceRef: false });
  for (const k of ['fee_wallet', 'fee_wallet_usdc', 'scan_account']) if (!isName(p[k])) out.push(`${k} must be a contract name`);
  if (isName(p.fee_wallet) && p.fee_wallet === p.scan_account) out.push('fee_wallet and scan_account must be two different contracts');
  if (!isIsoInstant(p.valid_from)) out.push('valid_from must be an ISO instant like 2026-10-19T20:17:00Z');
  return out;
}

/** A USDC inflow into the scan account in a tx the fee wallet did not sign: not a fee (a type, so it is slice JSON). */
type ExcludedInflow = { signature: string; signers: string[]; usdc_raw: number };

/** One tx of the scan account's day: its USDC change there, and whether the fee wallet signed it. */
type AppFeeTx = { kind: 'sweep'; raw: bigint } | { kind: 'inflow'; inflow: ExcludedInflow; raw: bigint } | { kind: 'payout' } | { kind: 'other' };

/**
 * The scan account's USDC balance on one side of a tx, from its token balances: every entry for its account index must
 * be of USDC with an integer amount; none on that side fails (the account is neither created nor closed in a day).
 */
function scanUsdc(tx: SolanaFullTx, side: 'pre' | 'post', index: number, scan: string): bigint {
  const sig = tx.transaction.signatures[0]!;
  const list = side === 'pre' ? tx.meta?.preTokenBalances : tx.meta?.postTokenBalances;
  if (!Array.isArray(list)) throw new Error(`pump: app-fee transaction ${sig}: its ${side} token balances are not a list`);
  let found: bigint | undefined;
  for (const b of list) {
    if ((b as { accountIndex?: unknown }).accountIndex !== index) continue;
    if (b.mint !== USDC_MINT) throw new Error(`pump: app-fee transaction ${sig}: the ${side} token balance of ${scan} is of mint ${String(b.mint)}, not USDC ${USDC_MINT}`);
    const amount = (b.uiTokenAmount as { amount?: unknown } | undefined)?.amount;
    if (!(typeof amount === 'string' && /^\d+$/.test(amount))) throw new Error(`pump: app-fee transaction ${sig}: a ${side} token balance (account index ${index}) has no integer amount (${JSON.stringify(amount)})`);
    if (found !== undefined) throw new Error(`pump: app-fee transaction ${sig}: two ${side} token balances of ${scan}`);
    found = BigInt(amount);
  }
  if (found === undefined) throw new Error(`pump: app-fee transaction ${sig} has no ${side} USDC balance of ${scan}`);
  return found;
}

/** Classifies a checked tx of the scan account by the USDC it moved there and its signers. */
function appFeeTx(tx: SolanaFullTx, scan: string, feeWallet: string): AppFeeTx {
  const sig = tx.transaction.signatures[0]!;
  const index = accountKeysOf(tx).indexOf(scan);
  if (index < 0) throw new Error(`pump: app-fee transaction ${sig} does not hold the scan account ${scan}`);
  const change = scanUsdc(tx, 'post', index, scan) - scanUsdc(tx, 'pre', index, scan);
  if (change < 0n) return { kind: 'payout' };
  if (change === 0n) return { kind: 'other' };
  const signers = signersOf(tx);
  if (signers.includes(feeWallet)) return { kind: 'sweep', raw: change };
  return { kind: 'inflow', raw: change, inflow: { signature: sig, signers, usdc_raw: rawJson(change, `inflow in ${sig}`) } };
}

/** R40: a held app-fee day must rise by at least this share of a normal day (the median of the line's last days). */
const APP_HELD_SHARE = { num: 1n, den: 2n };
const APP_HELD_REFERENCE_DAYS = 7;
/** R40 (fix round 3): the fewest non-held days among the last 7 that can size a full day. */
const APP_HELD_MIN_REFERENCE = 3;

/**
 * R40: the size of a full day of app fees before `day`, for the held check: the median of the non-held days among the
 * line's last 7 days before it, from its stored one-day rows (ctx.observations) and the days computed earlier in this run
 * (a first backfill has no stored row yet; a computed day replaces a stored one). A held day never counts (a stored 0, or
 * a computed point with `held: true` or 0), so a run of held days cannot lower the bar. Fewer than 3 non-held days among
 * the last 7: `reference` is null and `nonHeld` says how many there were.
 */
async function appHeldReference(
  ctx: SourceContext,
  metric: string,
  day: string,
  computed: DailyPoint[],
): Promise<{ nonHeld: number; reference: { days: string[]; medianRaw: bigint; thresholdRaw: bigint } | null }> {
  // null: a held day (kept so it still takes one of the last 7 places).
  const byDay = new Map<string, number | null>();
  for (const o of ctx.observations ? await ctx.observations(metric) : []) {
    if (o.periodDays !== 1) continue;
    const d = observationDays(o.observedAt, o.periodDays)[0]!;
    if (d < day) byDay.set(d, o.value === 0 ? null : o.value);
  }
  for (const p of computed) {
    if (p.day >= day) continue;
    const held = p.value === 0 || (p.slice !== null && typeof p.slice === 'object' && !Array.isArray(p.slice) && p.slice.held === true);
    byDay.set(p.day, held ? null : p.value);
  }
  const days = [...byDay.keys()].sort().slice(-APP_HELD_REFERENCE_DAYS).filter((d) => byDay.get(d) !== null);
  if (days.length < APP_HELD_MIN_REFERENCE) return { nonHeld: days.length, reference: null };
  const raws = days.map((d) => BigInt(Math.round(byDay.get(d)! * 10 ** USDC_DECIMALS))).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = raws.length >> 1;
  const medianRaw = raws.length % 2 === 1 ? raws[mid]! : (raws[mid - 1]! + raws[mid]!) / 2n;
  // Rounded up: a rise must reach the share, never fall a raw unit short of it.
  const thresholdRaw = (medianRaw * APP_HELD_SHARE.num + APP_HELD_SHARE.den - 1n) / APP_HELD_SHARE.den;
  return { nonHeld: days.length, reference: { days, medianRaw, thresholdRaw } };
}

/**
 * pump.fun's app fee per closed UTC day, in USDC at par (usdNative; scoping d-uncovered-fees.md). The fee wallet
 * (`fee_wallet`, KfHbT5…: in ~1M txs a day, never scanned) sweeps the app's USDC fees into the USDC token account
 * `scan_account` (4iWr1P…) about 400 times a day. Day d = Σ over 4iWr1P's successful txs in [B(d), B(d+1)) signed by the
 * fee wallet of 4iWr1P's USDC increase (post − pre token balance). 4iWr1P's other txs are read too (~4.2k a day: each must
 * be fetched to classify it) but are not fees: an inflow the fee wallet did not sign (e.g. the 5,000,000 USDC treasury
 * top-up of 12-05) is excluded, counted, summed and listed (`excluded_inflows`, the first 20) in the slice and warned once a
 * day (`pump:app_fee_excluded_inflow:<d>`: a second or rotated sweeper would show there); a decrease (the
 * ~3.8k payouts a day) is counted (`payouts`), never valued. 4iWr1P's mint is checked (one account read: an SPL token
 * account of USDC) before any scan, and so is every token balance of it a tx holds; a mismatch fails the read. Days that
 * start before `valid_from` (2026-10-22, the first full day of regular sweeps, Q-E) are not written. A day with no sweep by
 * the fee wallet is held (R38, R40) only if its own USDC account `fee_wallet_usdc` (3F72P7…) rose between B(d) and
 * B(d+1) (read only then, from its last tx before each boundary, owner checked) by at least 50% of the median of the
 * non-held days among the line's last 7 before d (`appHeldReference`: stored rows and days computed earlier in the run; a
 * held day, stored 0 or `held: true`, never counts; at least 3 are needed): a full day of fees
 * waiting in the fee wallet. The day is then 0, the slice has `held: true`, `held_usdc_raw` and `held_threshold_raw`, the
 * advisory `pump:app_fee_held:<d>`, and the next sweep carries the fees (shifted, never missed). Otherwise (a smaller
 * rise: e.g. the leftovers of a fee wallet whose sweeps moved to another destination, review I1; fewer than 3 reference days; or the
 * balance unreadable) it fails (sweeps run ~400 a day: none means the sweep path moved or the read broke), never 0. The fee wallet
 * and its USDC account 3F72P7… took fees from 2026-10-19 20:17Z, but its first sweep into 4iWr1P was 2026-10-21T20:34:40Z,
 * a ~$332k catch-up of 10-19 20:17Z..10-21 that no day can carry (10-20 has no sweep at all).
 *
 * Acceptance target (T9's acceptance tool checks it live): day 2026-12-05 = 169,612.781983 USDC from 400 sweeps
 * (scoping, every 4iWr1P tx of the day; app_fee/expected.json); excluded inflows 5,000,000.001 USDC, 3,803 payout txs.
 */
async function appFeesDaily(ctx: SourceContext, params: Record<string, unknown>): Promise<SourceValue> {
  const issues = validateAppFee(params);
  if (issues.length > 0) throw new Error(`params: ${issues.join('; ')}`);
  const validFrom = params.valid_from as string;
  const feeWallet = ctx.contract(params.fee_wallet as string);
  const walletUsdc = contractRef(ctx, params.fee_wallet_usdc as string);
  const metric = metricOf(ctx, APP_FEE, params);
  const scanName = params.scan_account as string;
  const scan = ctx.contract(scanName);
  if (base58ByteLength(scan) !== 32) throw new Error(`pump: scan_account ${scanName} ${scan} is not a base58 32-byte Solana address`);

  // 1. The days (R4, R10), none before valid_from: nothing to compute fails before any request.
  const plan = await planScanDays(ctx, APP_FEE, params, { firstDay: firstDayFrom(validFrom) });
  if (plan.todo.length === 0) throw new Error(`pump: no day of the window starts on or after valid_from ${validFrom}; nothing to compute`);
  const reader = pumpReader(ctx, params);

  // 2. The scan account is a USDC token account, before any scan.
  const { slot, values } = await reader.accounts([scan]);
  const acct = values[0];
  if (!acct) throw new Error(`pump: scan_account ${scanName} ${scan}: no account`);
  if (acct.data.length !== SPL_TOKEN_ACCOUNT_SIZE) throw new Error(`pump: scan_account ${scanName} ${scan} is not an SPL token account (${acct.data.length} bytes, not ${SPL_TOKEN_ACCOUNT_SIZE})`);
  const mint = base58Encode(acct.data.subarray(0, 32));
  if (mint !== USDC_MINT) throw new Error(`pump: scan_account ${scanName} ${scan} is a token account of mint ${mint}, not USDC ${USDC_MINT}`);

  const boundary = boundaries(reader);
  const points: DailyPoint[] = [];
  const warnings: AdapterWarning[] = [];
  const read: string[] = [];
  for (const day of plan.todo) {
    const b0 = await boundary(day);
    const b1 = await boundary(addDays(day, 1));
    // Oldest first; a failed row is not read. Fetched up to the reader's in-flight limit (R20), checked as each comes.
    const rows = (await reader.signaturesBetween(scan, b0, b1)).filter((r) => r.err === null).reverse();
    const txs = await mapConcurrent(rows, FETCH_CONCURRENCY, async (r) => appFeeTx(await windowTx(reader, r.signature, b0, b1, 'app-fee'), scan, feeWallet));
    let feeRaw = 0n;
    let sweeps = 0;
    let payouts = 0;
    let other = 0;
    let inflowRaw = 0n;
    const inflows: ExcludedInflow[] = [];
    for (const t of txs) {
      if (t.kind === 'sweep') {
        feeRaw += t.raw;
        sweeps++;
      } else if (t.kind === 'inflow') {
        inflowRaw += t.raw;
        inflows.push(t.inflow);
      } else if (t.kind === 'payout') payouts++;
      else other++;
    }
    // R38/R40: no sweep is a held day (0; the next sweep carries the fees) only if the fee wallet's USDC account rose by a
    // full day of fees (≥ 50% of the median of the non-held days among the line's last 7, at least 3 of them); its
    // leftovers alone never pass.
    let held: { raw: bigint; thresholdRaw: bigint; days: string[] } | null = null;
    if (sweeps === 0) {
      const none =
        `pump: no USDC sweep signed by ${feeWallet} into ${scan} on ${day} (slots ${b0.slot}..${b1.slot}; ${rows.length} txs read: ${payouts} payouts, ` +
        `${inflows.length} excluded inflows, ${other} other); sweeps run ~400 a day: the sweep path moved or the read broke, never 0`;
      const { nonHeld, reference: ref } = await appHeldReference(ctx, metric, day, points);
      if (ref === null) {
        throw new Error(
          `${none}; not held (R40): no reference to judge a held day: ${nonHeld} non-held day${nonHeld === 1 ? '' : 's'} of the line among its last ${APP_HELD_REFERENCE_DAYS} before ${day}, need ${APP_HELD_MIN_REFERENCE}`,
        );
      }
      let before: bigint;
      let after: bigint;
      try {
        before = await usdcAt(reader, walletUsdc, feeWallet, b0);
        after = await usdcAt(reader, walletUsdc, feeWallet, b1);
      } catch (e) {
        throw new Error(`${none}; not held (R40): ${(e as Error).message}`, { cause: e });
      }
      const rise = after - before;
      if (rise < ref.thresholdRaw) {
        const span = ref.days.length === 1 ? ref.days[0]! : `${ref.days[0]}..${ref.days.at(-1)}`;
        throw new Error(
          `${none}; not held (R40): ${walletUsdc.name} ${walletUsdc.address} rose ${rise} raw USDC over the day (${before} to ${after}), below the threshold ${ref.thresholdRaw} raw ` +
            `(50% of the median $${Number(ref.medianRaw) / 10 ** USDC_DECIMALS} of the line's last ${ref.days.length} day${ref.days.length === 1 ? '' : 's'}, ${span}): not a full day of held fees`,
        );
      }
      held = { raw: rise, thresholdRaw: ref.thresholdRaw, days: ref.days };
      warnings.push({
        dedupeKey: `pump:app_fee_held:${day}`,
        detail: {
          day, held_usdc_raw: rawJson(rise, `${day} held USDC`), held_threshold_raw: rawJson(ref.thresholdRaw, `${day} held threshold`), reference_days: ref.days, fee_wallet_usdc: walletUsdc.address,
          note: `no sweep by ${feeWallet} into ${scan}; fees held in the fee wallet (its USDC rose a full day's worth, ≥ 50% of the median of the line's last days): the day is 0 and the next sweep carries them (R38/R40: shifted, not missed)`,
        },
      });
    }
    // A sweeper pump added or rotated to would land here: warned, so a partial rotation does not lower the value unseen.
    if (inflows.length > 0) {
      const signers = [...new Set(inflows.slice(0, LISTED_INFLOWS).flatMap((i) => i.signers))].sort();
      warnings.push({
        dedupeKey: `pump:app_fee_excluded_inflow:${day}`,
        detail: { day, excluded_inflow_txs: inflows.length, excluded_inflow_raw: rawJson(inflowRaw, `${day} excluded inflows`), signers, note: `USDC inflows into ${scan} not signed by the fee wallet ${feeWallet}: not fees, excluded (signers of the listed ones)` },
      });
    }
    points.push({
      day, value: Number(feeRaw) / 10 ** USDC_DECIMALS,
      slice: {
        basis: 'fee_wallet_sweeps', ...(held !== null ? { held: true, held_usdc_raw: rawJson(held.raw, `${day} held USDC`), held_threshold_raw: rawJson(held.thresholdRaw, `${day} held threshold`) } : {}),
        mint: USDC_MINT, fee_raw: rawJson(feeRaw, `${day} sweeps`), sweeps, payouts, other_txs: other,
        excluded_inflow_raw: rawJson(inflowRaw, `${day} excluded inflows`), excluded_inflow_txs: inflows.length, excluded_inflows: inflows.slice(0, LISTED_INFLOWS),
        boundary_slots: [b0.slot, b1.slot],
      },
    });
    const heldNote = held !== null ? ` fees held in the fee wallet (USDC rose ${held.raw}, ≥ threshold ${held.thresholdRaw} raw: 50% of the median of ${held.days.length} day${held.days.length === 1 ? '' : 's'}, R38/R40),` : '';
    read.push(`${day}:${heldNote} ${sweeps} sweeps, ${payouts} payouts, ${inflows.length} excluded inflows (${inflowRaw} raw)`);
  }

  const left = plan.remaining > 0 ? `; ${plan.remaining} missing day${plan.remaining === 1 ? '' : 's'} left for later runs (max_scan_days)` : '';
  const early = plan.beforeFirst > 0 ? `; ${plan.beforeFirst} day${plan.beforeFirst === 1 ? '' : 's'} before valid_from ${validFrom} not written` : '';
  return {
    kind: 'daily_series',
    points,
    token: USD_TOKEN,
    detail:
      `pump app fees (USDC, ${points.length} day${points.length === 1 ? '' : 's'}: ${points.map((p) => (p.slice as { sweeps: number }).sweeps).reduce((a, b) => a + b, 0)} sweeps by ${feeWallet} into ${scan}): ` +
      `days ${list(points.map((p) => p.day))}; already stored: ${list(plan.stored)}${left}${early}; ${list(read)}; ` +
      `${scan} is a USDC token account (read at slot ${slot}); inflows not signed by ${feeWallet} and all outflows are not fees; ${reader.stats.requests} RPC requests`,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export const pumpAdapters: AdapterDef[] = [
  {
    name: CURVE,
    needsRpc: false,
    paramsDoc:
      'global: contract name (pump Global), vaults: the 8 BuybackVault contract names in Global order, sweeper: contract name (the vaults\' SweepBuyback signer), ' +
      'valid_from: ISO instant of the line\'s first day (days starting before it are not written), ' +
      `price_ref: ${SOL_REF}, days? (3; a backfill's --backfill-days instead), max_scan_days? (1..400, default 3), rpc_url_env? (ORION_SOL_RPC_URL). ` +
      'Per run: yesterday and the oldest closed UTC days of the window not yet stored, at most max_scan_days; each day: the vaults\' inflow (sweeps + balance change between ' +
      'day boundaries) × 10000 / Global buyback_basis_points, in SOL, at the day\'s mean SOL price; the sweeper is checked against the vault counters every run ' +
      '(after the signature index shows the end slot, ≤ 30 s; a short listing re-listed up to 3 times 15 s apart, R37).',
    validateParams: validateCurve,
    run: curveFeesDaily,
  },
  {
    name: PUMPSWAP,
    needsRpc: false,
    // The usdc source's claims are dollars at par (plan decision 2); the sol source's are SOL.
    usdNative: (p) => p.mint === 'usdc',
    paramsDoc:
      'global_config: contract name (PumpSwap GlobalConfig), claimer: contract name (the wallet the claims pay), scan_account: contract name (the claimer\'s ATA of the mint, where its ' +
      'claims land: the WSOL ATA for sol, the USDC ATA for usdc; a base58 32-byte address), recipients: the 8 protocol fee recipient contract names in GlobalConfig order, mint: sol | usdc, valid_from: ISO instant of ' +
      `the scan account's first tx (days starting before it are not written; a day with no claim of the mint fails), price_ref: ${SOL_REF} (sol only), days? (3; a backfill's --backfill-days instead), ` +
      'max_scan_days? (1..400, default 3), rpc_url_env? (ORION_SOL_RPC_URL). Per day: Σ ClaimProtocolFees events of the mint to the claimer from a configured ' +
      'recipient between day boundaries × 10000 / (10000 − GlobalConfig buyback_basis_points); sol in SOL at the day\'s mean SOL price, usdc in dollars. ' +
      'Claims of the mint to another destination or from an unconfigured recipient are excluded from the sum, counted (unmatched_events) and warned.',
    validateParams: validateSwap,
    run: pumpswapFeesDaily,
  },
  {
    name: MAYHEM,
    needsRpc: false,
    paramsDoc:
      'global: contract name (pump Global), reserved: the 8 reserved fee recipient contract names in Global order (reserved_fee_recipient, then reserved_fee_recipients), ' +
      `agent: contract name (the SweepFees signer), valid_from: ISO instant of the line's first day (days starting before it are not written), price_ref: ${SOL_REF}, days? (3; a backfill's --backfill-days instead), max_scan_days? (1..400, default 3), ` +
      'usdc_probe: contract name (one reserved recipient\'s USDC account; its history holds every USDC SweepFees, R39), ' +
      'rpc_url_env? (ORION_SOL_RPC_URL). Per day d, from the agent\'s SweepFees txs of [(d+1) 00:00:00Z − 10 s, +60 s): the one that changes the lamports or WSOL of ' +
      'the reserved set (none, two, one outside that window, or an agent inflow other than its drop less its tx fee fails, R40: a held or late sweep cannot be told apart cheaply; ' +
      'one after 00:00:00Z (R35) or before it (R36) is counted with an advisory): Σ the lamport fall of the reserved recipients ' +
      'and their WSOL accounts, at day d\'s mean SOL price; plus, at par, Σ the USDC fall of the reserved recipients\' USDC accounts in every agent SweepFees that changes ' +
      'them on usdc_probe\'s history in [d 00:30:00Z, (d+1) 00:30:00Z) (each must hold all 8 and equal the agent\'s USDC gain, else the run fails; a run needs (d+1) 00:32Z, R39; listed once the signature index shows the window end, R40); ' +
      'SweepFees that change neither are no-op re-sweeps: ignored, counted and warned. ' +
      'amount = value ÷ the day\'s mean SOL price (a SOL-equivalent, not SOL moved).',
    validateParams: validateMayhem,
    run: mayhemFeesDaily,
  },
  {
    name: TERMINAL,
    needsRpc: false,
    // Cashback paid above the day's fees makes a negative day, written as measured (with a warning).
    signed: () => true,
    paramsDoc:
      'fee_wallet: contract name (Terminal\'s fee wallet), cashback: contract name (the cashback float it tops up), treasury and buyback: contract names (where it ' +
      'sweeps), usdc_account: contract name (the fee wallet\'s USDC account), usdc_destinations: contract names (where it forwards USDC), swap_pool: contract name (the pool ' +
      `its SOL→USDC swaps use), max_direct_usdc_per_day? (default 10000), valid_from: ISO instant of the line's first day (days starting before it are not written), price_ref: ${SOL_REF}, days? (3; a backfill's --backfill-days instead), max_scan_days? (1..400, default 3), ` +
      'rpc_url_env? (ORION_SOL_RPC_URL). Per day: SOL part = Δfee_wallet + Δcashback between day boundaries (each wallet\'s last successful tx before the boundary) + Σ lamports ' +
      'the fee wallet\'s txs moved to treasury and buyback in the day − Σ lamports the treasury or buyback moved into the fee wallet or cashback (top-ups/refunds, any signer: ' +
      'listed and warned), at the day\'s mean SOL price; plus USDC part at par = Δusdc_account (no successful tx before a boundary fails the run) + Σ its forwards to ' +
      'usdc_destinations (each signed by the fee wallet, debit = credit, else the run fails); amount = value ÷ the day\'s mean SOL price (a SOL-equivalent, not SOL moved). The ' +
      'direct-USDC residual (Δusdc_account − the day\'s swaps\' USDC, including swaps forwarded in the first 120 s after the day, + forwards) must be 0..max_direct_usdc_per_day, ' +
      'else the run fails and writes no day; USDC sent to an unlisted destination shows only there; a forward with no swap is warned. A negative day is written and warned. ' +
      'Top-ups from other wallets are not visible and count as fees.',
    validateParams: validateTerminal,
    run: terminalFeesDaily,
  },
  {
    name: APP_FEE,
    needsRpc: false,
    // USDC at par (plan decision 2).
    usdNative: () => true,
    paramsDoc:
      'fee_wallet: contract name (the app fee wallet that signs the sweeps; never scanned), fee_wallet_usdc: contract name (the fee wallet\'s own USDC account, read ' +
      'only on a day with no sweep, R38/R40), scan_account: contract name (the USDC token account the sweeps pay, a base58 ' +
      '32-byte address; its mint is checked), valid_from: ISO instant of the scan account\'s first tx (days starting before it are not written), days? (3; a backfill\'s ' +
      '--backfill-days instead), max_scan_days? (1..400, default 3), rpc_url_env? (ORION_SOL_RPC_URL). Per day: Σ the scan account\'s USDC increase in its txs ' +
      'between day boundaries that the fee wallet signed, in dollars; other inflows (excluded, listed) and outflows (payouts, counted) are not fees; a day with no sweep is 0 ' +
      'with an advisory if fee_wallet_usdc rose between the boundaries by at least 50% of the median of the non-held days among the line\'s last 7 (stored or computed earlier in the run; ' +
      'held days never count) (held: the next sweep carries the fees, R38/R40), else (or with fewer than 3 such days) it fails.',
    validateParams: validateAppFee,
    run: appFeesDaily,
  },
];
