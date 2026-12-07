import { solanaTokenRef, type TokenInfo } from '../../db/prices.js';
import { closedDays, dayStartMs } from '../solana/boundary.js';
import { decodeBuybackVault, decodeGlobal, lamportBalances, SOL_MINT, sweepBuybackAmounts } from '../solana/pumpDecode.js';
import { solanaReader, type Boundary, type SolanaAccountData, type SolanaReader } from '../solana/reader.js';
import { addDays } from '../time.js';
import { DEFAULT_SOL_RPC_ENV, solanaRpcUrl } from '../transport/solana.js';
import type { DailyPoint, SourceContext, SourceValue } from '../types.js';
import { metricOf } from './pool.js';
import type { AdapterDef, AdapterValidateContext } from './registry.js';
import { dailyMeanChainPrice } from './solana.js';

/**
 * PUMP's revenue read where pump.fun's fees drain to on Solana (Phase 3 R6, RET-22), over our own RPC only
 * (`ORION_SOL_RPC_URL`; the reader refuses a pump.fun host before any request, R8). Each adapter computes closed UTC days
 * between day boundaries (`SolanaReader.dayBoundary`: the first block at/after 00:00:00Z), never from run-time deltas,
 * and only the days of its window its metric does not already hold (Ruling R4: finalized chain data is not re-read).
 * One reader per adapter run, used sequentially. SOL lines carry token SOL: `amount` in SOL, `value` = amount × the
 * day's mean of its 24 hourly SOL/USD chain prices (`params.price_ref`, in the asset's config hash: Ruling R3).
 */

const MS_PER_DAY = 86_400_000;
const LAMPORTS_PER_SOL = 1e9;
const DEFAULT_DAYS = 3;
export const SOL_REF = solanaTokenRef(SOL_MINT);
export const SOL_TOKEN: TokenInfo = { tokenRef: SOL_REF, symbol: 'SOL', decimals: 9, coingeckoId: null };

// ---- shared by the pump adapters -------------------------------------------------------------------------------------

const isName = (x: unknown): x is string => typeof x === 'string' && /^[a-z0-9_]+$/.test(x);

/** Common param checks: unknown keys, `days`, `rpc_url_env`, and `price_ref` = the SOL ref with a prices.yaml entry. */
export function commonParamIssues(p: Record<string, unknown>, known: string[], ctx?: AdapterValidateContext, opts: { priceRef?: boolean } = {}): string[] {
  const out = Object.keys(p).filter((k) => ![...known, 'days', 'rpc_url_env', ...(opts.priceRef === false ? [] : ['price_ref'])].includes(k)).map((k) => `unknown param "${k}"`);
  if (p.days !== undefined && !(Number.isInteger(p.days) && (p.days as number) >= 1)) out.push('days must be a whole number of days, at least 1');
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
  /** The closed days of the window, oldest first. */
  window: string[];
  /** Those the metric already holds: not read again (R4). */
  stored: string[];
  /** Those left to compute, oldest first. */
  todo: string[];
}

/**
 * The closed UTC days of the window (`ctx.backfillDays` on a backfill, else `params.days`, default 3) that the adapter's
 * own metric does not hold yet (Ruling R4: every run, routine or backfill). The metric is the one whose source carries
 * these params (`metricOf`, as the pool scan).
 */
export async function planDays(ctx: SourceContext, name: string, params: Record<string, unknown>): Promise<DayPlan> {
  const n = ctx.backfillDays ?? (typeof params.days === 'number' ? params.days : DEFAULT_DAYS);
  const window = closedDays(ctx.nowIso, n);
  const have = ctx.storedFlowDays ? await ctx.storedFlowDays(metricOf(ctx, name, params)) : new Set<string>();
  return { window, stored: window.filter((d) => have.has(d)), todo: window.filter((d) => !have.has(d)) };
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

/** An account's lamports at a boundary: its postBalance in its newest successful tx before the boundary block (R5). */
export async function lamportsAt(reader: SolanaReader, address: string, label: string, at: Boundary): Promise<bigint> {
  const last = await reader.lastSuccessBefore(address, at);
  if (last === null) throw new Error(`pump: ${label} ${address} has no successful transaction before slot ${at.slot}`);
  const tx = await reader.transaction(last.signature);
  if (tx === null) throw new Error(`pump: transaction ${last.signature} of ${label} ${address} was not found`);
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

/** Each vault's total_claimed, decoded by name: a missing account or a bad layout fails the read. */
function decodeVaults(vaults: VaultRef[], values: (SolanaAccountData | null)[]): bigint[] {
  return vaults.map((v, i) => {
    const a = values[i];
    if (!a) throw new Error(`pump: ${v.name} ${v.address}: no account`);
    return decodeBuybackVault(a.data, `${v.name} ${v.address}`).totalClaimed;
  });
}

/** Σ lamports the sweeper's successful txs in `sigs` swept out of the configured vaults (a sweep of any other fails). */
async function sweptBy(reader: SolanaReader, sigs: { signature: string; err: unknown }[], vaults: VaultRef[]): Promise<{ lamports: bigint; sweeps: number }> {
  const known = new Set(vaults.map((v) => v.address));
  let lamports = 0n;
  let sweeps = 0;
  for (const s of sigs) {
    if (s.err !== null) continue;
    const tx = await reader.transaction(s.signature);
    if (tx === null) throw new Error(`pump: sweeper transaction ${s.signature} was not found`);
    const moved = sweepBuybackAmounts(tx);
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
  const sweeper = ctx.contract(params.sweeper as string);
  const reader = pumpReader(ctx, params);

  // 1. Global and the vaults, now: the vault list must be the config's, and bps is read on chain every run.
  const start = await readVaults(reader, vaults, [global]);
  const g = start.extra[0];
  if (!g) throw new Error(`pump: ${globalName} ${global}: no account`);
  const decoded = decodeGlobal(g.data, `pump Global ${globalName} ${global}`);
  const differ = vaults.flatMap((v, i) => (decoded.buybackFeeRecipients[i] === v.address ? [] : [`${v.name}: config ${v.address}, Global ${decoded.buybackFeeRecipients[i]}`]));
  if (differ.length > 0) throw new Error(`pump: Global buyback_fee_recipients differ from config (rotation?): ${differ.join('; ')}`);
  const startTotals = decodeVaults(vaults, start.vaults);
  const bps = decoded.buybackBps;

  // 2. The days to compute (R4), priced first: an unpriced day is not read from the chain.
  const plan = await planDays(ctx, CURVE, params);
  const { priced, unpriced } = await solDayPrices(ctx, params.price_ref as string, plan.todo);
  if (plan.todo.length > 0 && priced.size === 0) throw new Error(`no day has its 24 chain prices of ${SOL_REF} (${unpriced.join(', ')}); no day was priced`);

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
  const todoText = plan.todo.length === 0 ? `no day to compute in ${plan.window[0] ?? '-'}..${plan.window.at(-1) ?? '-'}` : `days ${list(computed)}`;
  const miss = unpriced.length > 0 ? `; no price (fewer than 24 chain hours of ${SOL_REF}) for ${unpriced.join(', ')}` : '';
  return {
    kind: 'daily_series',
    points,
    token: SOL_TOKEN,
    detail:
      `pump curve fees (SOL, basis sweeper_scan): ${todoText}; already stored: ${list(plan.stored)}${miss}; ` +
      `buyback_basis_points ${bps} (Global at slot ${start.slot}); ` +
      `sweeper check: ${between.sweeps} sweep${between.sweeps === 1 ? '' : 's'} by ${sweeper} moved ${between.lamports} lamports = Δtotal_claimed over slots ${start.slot}..${end.slot}; ` +
      `${reader.stats.requests} RPC requests`,
  };
}

export const pumpAdapters: AdapterDef[] = [
  {
    name: CURVE,
    needsRpc: false,
    paramsDoc:
      'global: contract name (pump Global), vaults: the 8 BuybackVault contract names in Global order, sweeper: contract name (the vaults\' SweepBuyback signer), ' +
      `price_ref: ${SOL_REF}, days? (3), rpc_url_env? (ORION_SOL_RPC_URL). Per closed UTC day not yet stored: the vaults' inflow (sweeps + balance change between ` +
      'day boundaries) × 10000 / Global buyback_basis_points, in SOL, at the day\'s mean SOL price; the sweeper is checked against the vault counters every run.',
    validateParams: validateCurve,
    run: curveFeesDaily,
  },
];
