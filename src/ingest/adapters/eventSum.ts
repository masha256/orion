import { metricOf, planFlowDays } from '../dayPlan.js';
import { EventSumParamsSchema, validateEventSumParams, type EventSumParams } from '../eventsum/params.js';
import { tokenMapper, type TokenMapper } from '../eventsum/tokenMap.js';
import { decodeVotemarketClaim, VE_ABI, VOTEMARKET_CLAIM_TOPIC0, VOTEMARKET_COUNT_ABI, VOTEMARKET_V2_ABI, type VotemarketClaim } from '../eventsum/votemarket.js';
import { rpcChainReader, type ChainReader, type TypedCall } from '../poolscan/reader.js';
import { addDays, dayStartMs } from '../time.js';
import { chainInfo } from '../transport/chains.js';
import type { BlockLog } from '../transport/rpc.js';
import type { DailyPoint, SourceContext, SourceValue } from '../types.js';
import { unitsToNumber } from '../units.js';
import { Warnings } from '../warnings.js';
import type { AdapterDef } from './registry.js';

/**
 * `chain.event_sum` (Phase 3 R7, spec §4): USD per completed UTC day of the reward claims on a curated list of markets,
 * net of the platform fee, less the excluded accounts, each claim at its own hour's stored chain price. One event so far:
 * Votemarket v2 `Claim` (`event: votemarket_v2_claim`).
 *
 * A day's blocks on a market's chain are [first block ≥ D 00:00Z, first block ≥ D+1 00:00Z); state is read at the last of
 * them. The log names no token: it is the campaign's, on the claim's own contract (ids repeat between contracts), mapped
 * to an Ethereum ref (tokenMap.ts).
 *
 * Every claim ends in one place: `excluded` (an account of `exclude_accounts`), `nonHolder` (G1: no veCRV at the claimed
 * epoch, so it cannot have voted; warned), `unpriced` (its token is not in `price_refs`: skipped, never imputed; warned
 * unless `known_unpriced`), or `byRef`, whose dollars are the day's value. G2 warns when one day's gross claims (net + fee,
 * every account) of a campaign's period pass 101% of the period's reward; they still count.
 *
 * A day is written whole or not at all: any failed or reverted read, an undecodable log, a scanned contract that does not
 * answer `campaignCount()` (else no logs would read as a real 0) or a priced claim without its hour's price fails it.
 * The other days are still written; the `event_sum:day_failed` warning gives every failed day's reason (the detail the
 * first few), and a later run reads them again as missing days. A run with no whole day throws.
 *
 * Days per run: dayPlan.ts, never before the earliest market `since`; at most `max_scan_days` (default 7) except on an
 * explicit backfill, which reads its whole window (Phase 3 R6 Ruling R22). Campaign tokens, token refs and block times are
 * read once per run.
 */

const NAME = 'chain.event_sum';
const DEFAULT_MAX_SCAN_DAYS = 7;
const MS_PER_HOUR = 3_600_000;
/** Failed days whose reasons the detail spells out; the rest are named only. */
const MAX_REASONS = 5;

/** One day's breakdown, stored as its row's `coverage` (the slice itself is kept only as a digest); on-chain integers as decimal strings. */
export type EventSumSlice = {
  /** By market id: its blocks [first, end), the claims read there and how many of them count in the day's value. */
  markets: Record<string, { blocks: [string, string]; logs: number; counted: number }>;
  byRef: Record<string, { raw: string; usd: number; claims: number }>;
  /** By account; `usd` covers its priced tokens, `rawByToken` (Ethereum ref, else the market chain's) all of them. */
  excluded: Record<string, { reason: string; claims: number; usd: number; rawByToken: Record<string, string> }>;
  nonHolder: { account: string; claims: number; usd: number; rawByToken: Record<string, string> }[];
  /** The claims skipped for want of a price, by Ethereum ref, or the market chain's token ref when unmapped. */
  unpriced: Record<string, { raw: string; claims: number; known: boolean }>;
  /** The platform fee on the counted claims. */
  feeUsd: number;
  overBudget: OverBudget[];
};
type OverBudget = { contract: string; campaignId: string; epoch: string; grossRaw: string; rewardPerPeriod: string };

type Market = EventSumParams['markets'][number];
interface Claim extends VotemarketClaim {
  market: string;
  chain: number;
  /** The reward token on the market's chain, and its Ethereum ref (null: unmapped). */
  token: string;
  ref: string | null;
  hourMs: number;
}
/** A day's warning, kept until the day is known to be whole. */
interface DayWarning {
  key: string;
  detail: Record<string, unknown>;
  perDay: Record<string, unknown>;
}

const lc = (a: string): string => a.toLowerCase();

function groupBy<T>(list: readonly T[], keyOf: (x: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const x of list) {
    const key = keyOf(x);
    const group = out.get(key);
    if (group) group.push(x);
    else out.set(key, [x]);
  }
  return out;
}
const sumOf = (claims: readonly Claim[], field: 'amount' | 'fee'): bigint => claims.reduce((a, c) => a + c[field], 0n);

/** `work`, its error prefixed with where it happened. */
async function within<T>(where: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    throw new Error(`${where}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/** Every call's result at `block`; a call that reverted (or a contract with no code) throws, naming it. */
async function readAll(reader: ChainReader, calls: TypedCall[], block: bigint): Promise<unknown[]> {
  const results = await reader.call(calls, block);
  results.forEach((r, i) => {
    const c = calls[i]!;
    if (r === null) throw new Error(`chain ${reader.chainId}: ${c.address} ${c.functionName}(${(c.args ?? []).join(', ')}) reverted or returned nothing at block ${block}`);
  });
  return results;
}

/** One run's reads: a reader per chain, and what never changes within a run. A failed read is not kept. */
class EventSumRun {
  private readonly readers = new Map<number, ChainReader>();
  private readonly tokens: TokenMapper;
  /** `<chain>|<contract>|<campaign id>` → reward token. */
  private readonly campaignTokens = new Map<string, string>();
  /** `<chain>|<block>` → its hour, unix ms. */
  private readonly blockHours = new Map<string, number>();
  private ethHead: bigint | null = null;

  constructor(
    private readonly rpcFor: NonNullable<SourceContext['rpcFor']>,
    private readonly hourPrices: NonNullable<SourceContext['chainHourPrices']>,
    private readonly decimals: ReadonlyMap<string, number>,
    private readonly p: EventSumParams,
  ) {
    this.tokens = tokenMapper((chainId) => this.reader(chainId), p.token_map);
  }

  private reader(chainId: number): ChainReader {
    let r = this.readers.get(chainId);
    if (!r) {
      r = rpcChainReader(this.rpcFor(chainId), chainId);
      this.readers.set(chainId, r);
    }
    return r;
  }

  private async hourOf(chainId: number, block: bigint): Promise<number> {
    const key = `${chainId}|${block}`;
    let hour = this.blockHours.get(key);
    if (hour === undefined) {
      hour = Math.floor((await this.rpcFor(chainId).getBlock(block)).timestamp / 3600) * MS_PER_HOUR;
      this.blockHours.set(key, hour);
    }
    return hour;
  }

  /** One market's claims of the day, each with its token and hour, and the campaign periods they overdraw (G2). */
  private async marketDay(m: Market, day: string): Promise<{ blocks: [string, string]; claims: Claim[]; overBudget: OverBudget[] }> {
    const reader = this.reader(m.chain_id);
    const s = (await reader.blockAt(dayStartMs(day) / 1000)).number;
    const e = (await reader.blockAt(dayStartMs(addDays(day, 1)) / 1000)).number;
    if (e <= s) throw new Error(`no block in the day: s=${s} e=${e}`);
    const last = e - 1n;

    const logs: BlockLog[] = [];
    const range = BigInt(m.log_range ?? chainInfo(m.chain_id)!.maxLogRange);
    for (let from = s; from <= last; from += range) {
      const to = from + range - 1n < last ? from + range - 1n : last;
      logs.push(...(await reader.logs(m.contracts, VOTEMARKET_CLAIM_TOPIC0, from, to)));
    }
    const decoded = logs.map(decodeVotemarketClaim);

    const campaignKey = (c: VotemarketClaim) => `${m.chain_id}|${c.contract}|${c.campaignId}`;
    const newCampaigns = [...groupBy(decoded, campaignKey)].filter(([key]) => !this.campaignTokens.has(key));
    const periods = [...groupBy(decoded, (c) => `${c.contract}|${c.campaignId}|${c.epoch}`).values()];
    const state = await readAll(
      reader,
      [
        ...m.contracts.map((address): TypedCall => ({ address, abi: VOTEMARKET_COUNT_ABI, functionName: 'campaignCount' })),
        ...newCampaigns.map(([, [c]]): TypedCall => ({ address: c!.contract, abi: VOTEMARKET_V2_ABI, functionName: 'getCampaign', args: [c!.campaignId] })),
        ...periods.map(([c]): TypedCall => ({ address: c!.contract, abi: VOTEMARKET_V2_ABI, functionName: 'getPeriodPerCampaign', args: [c!.campaignId, c!.epoch] })),
      ],
      last,
    );
    const campaigns = state.slice(m.contracts.length, m.contracts.length + newCampaigns.length) as { rewardToken: string }[];
    newCampaigns.forEach(([key], i) => this.campaignTokens.set(key, lc(campaigns[i]!.rewardToken)));

    const claims: Claim[] = [];
    for (const c of decoded) {
      const token = this.campaignTokens.get(campaignKey(c))!;
      claims.push({ ...c, market: m.id, chain: m.chain_id, token, ref: await this.tokens.ethRef(m.chain_id, token, last), hourMs: await this.hourOf(m.chain_id, c.blockNumber) });
    }

    const rewards = state.slice(m.contracts.length + newCampaigns.length) as { rewardPerPeriod: bigint }[];
    const overBudget = periods.flatMap((list, i): OverBudget[] => {
      const { contract, campaignId, epoch } = list[0]!;
      const gross = list.reduce((a, c) => a + c.amount + c.fee, 0n);
      const reward = rewards[i]!.rewardPerPeriod;
      return gross * 100n > 101n * reward ? [{ contract, campaignId: String(campaignId), epoch: String(epoch), grossRaw: String(gross), rewardPerPeriod: String(reward) }] : [];
    });
    return { blocks: [String(s), String(e)], claims, overBudget };
  }

  /** G1: the `<account>|<epoch>` of the claims whose account had no veCRV at the epoch's first Ethereum block. */
  private async nonHolders(claims: Claim[]): Promise<Set<string>> {
    const out = new Set<string>();
    const check = this.p.holder_check;
    if (!check || claims.length === 0) return out;
    const eth = this.reader(check.chain_id);
    this.ethHead ??= (await this.rpcFor(check.chain_id).latestBlock()).number;
    for (const [epoch, list] of groupBy(claims, (c) => String(c.epoch))) {
      const at = (await eth.blockAt(Number(epoch))).number;
      const accounts = [...new Set(list.map((c) => c.account))];
      const calls = accounts.map((a): TypedCall => ({ address: check.voting_escrow, abi: VE_ABI, functionName: 'balanceOfAt', args: [a, at] }));
      const balances = (await readAll(eth, calls, this.ethHead)) as bigint[];
      accounts.forEach((a, i) => {
        if (balances[i] === 0n) out.add(`${a}|${epoch}`);
      });
    }
    return out;
  }

  /** What `claims` were worth in the priced refs: raw amounts summed per ref and hour, each sum at that hour's price. */
  private async valuer(day: string, claims: Claim[]): Promise<(list: readonly Claim[], field: 'amount' | 'fee') => number> {
    const prices = new Map<string, Map<number, number>>();
    for (const [ref, list] of groupBy(claims.filter((c) => this.isPriced(c)), (c) => c.ref!)) {
      const byHour = await this.hourPrices(ref, dayStartMs(day), dayStartMs(addDays(day, 1)));
      for (const c of list) if (!byHour.has(c.hourMs)) throw new Error(`${ref} has no chain price for the claim hour ${new Date(c.hourMs).toISOString()}`);
      prices.set(ref, byHour);
    }
    return (list, field) => {
      let usd = 0;
      for (const group of groupBy(list.filter((c) => this.isPriced(c)), (c) => `${c.ref}|${c.hourMs}`).values()) {
        const { ref, hourMs } = group[0]!;
        usd += unitsToNumber(sumOf(group, field), this.decimals.get(ref!)!) * prices.get(ref!)!.get(hourMs)!;
      }
      return usd;
    };
  }

  private isPriced(c: Claim): boolean {
    return c.ref !== null && this.decimals.has(c.ref);
  }

  /** One whole day over every market live on it; throws when any part of it cannot be read or priced. */
  async day(day: string): Promise<{ value: number; slice: EventSumSlice; warnings: DayWarning[] }> {
    const { p } = this;
    const claims: Claim[] = [];
    const markets: EventSumSlice['markets'] = {};
    const overBudget: (OverBudget & { chain: number })[] = [];
    for (const m of p.markets) {
      if (m.since !== undefined && day < m.since) continue;
      const r = await within(`market ${m.id} (chain ${m.chain_id})`, () => this.marketDay(m, day));
      claims.push(...r.claims);
      markets[m.id] = { blocks: r.blocks, logs: r.claims.length, counted: 0 };
      overBudget.push(...r.overBudget.map((o) => ({ chain: m.chain_id, ...o })));
    }

    const reasons = new Map(p.exclude_accounts.map((x) => [x.account, x.reason]));
    const excluded = claims.filter((c) => reasons.has(c.account));
    const voters = claims.filter((c) => !reasons.has(c.account));
    const zero = await within('holder check (chain 1)', () => this.nonHolders(voters));
    const isZero = (c: Claim) => zero.has(`${c.account}|${c.epoch}`);
    const eligible = voters.filter((c) => !isZero(c));
    const counted = eligible.filter((c) => this.isPriced(c));
    const skipped = eligible.filter((c) => !this.isPriced(c));
    for (const c of counted) markets[c.market]!.counted += 1;
    const usd = await this.valuer(day, claims);
    const tokenKey = (c: Claim) => c.ref ?? `eip155:${c.chain}/${c.token}`;
    const isKnown = (c: Claim) => c.ref !== null && p.known_unpriced.includes(c.ref);
    const rawByToken = (list: Claim[]) => Object.fromEntries([...groupBy(list, tokenKey)].map(([t, l]) => [t, String(sumOf(l, 'amount'))]));

    const slice: EventSumSlice = {
      markets,
      byRef: Object.fromEntries([...groupBy(counted, (c) => c.ref!)].map(([ref, list]) => [ref, { raw: String(sumOf(list, 'amount')), usd: usd(list, 'amount'), claims: list.length }])),
      excluded: Object.fromEntries(
        [...groupBy(excluded, (c) => c.account)].map(([account, list]) => [account, { reason: reasons.get(account)!, claims: list.length, usd: usd(list, 'amount'), rawByToken: rawByToken(list) }]),
      ),
      nonHolder: [...groupBy(voters.filter(isZero), (c) => c.account)].map(([account, list]) => ({ account, claims: list.length, usd: usd(list, 'amount'), rawByToken: rawByToken(list) })),
      unpriced: Object.fromEntries([...groupBy(skipped, tokenKey)].map(([t, list]) => [t, { raw: String(sumOf(list, 'amount')), claims: list.length, known: isKnown(list[0]!) }])),
      feeUsd: usd(counted, 'fee'),
      overBudget: overBudget.map(({ chain: _chain, ...o }) => o),
    };

    const warnings: DayWarning[] = [
      // Every claim of the token, whoever made it: the prompt to curate a ref does not depend on the claimer.
      ...[...groupBy(claims.filter((c) => !this.isPriced(c) && !isKnown(c)), (c) => `${c.chain}:${c.token}`)].map(([key, list]) => ({
        key: `event_sum:token_unlisted:${key}`, detail: { chain: list[0]!.chain, token: list[0]!.token, ref: list[0]!.ref }, perDay: { raw: String(sumOf(list, 'amount')), claims: list.length },
      })),
      ...slice.nonHolder.map((n) => ({ key: `event_sum:non_holder_claim:${n.account}`, detail: { account: n.account, voting_escrow: p.holder_check!.voting_escrow }, perDay: { claims: n.claims, usd: n.usd } })),
      // One key may cover the same id on two contracts, so the day lists each of them.
      ...[...groupBy(overBudget, (o) => `${o.campaignId}:${o.epoch}`)].map(([key, over]) => ({
        key: `event_sum:over_budget:${key}`, detail: { campaign_id: over[0]!.campaignId, epoch: over[0]!.epoch }, perDay: { over },
      })),
    ];
    return { value: Object.values(slice.byRef).reduce((a, r) => a + r.usd, 0), slice, warnings };
  }
}

/** The params with every address lowercased, as the decoded claims carry them. */
function parseParams(raw: Record<string, unknown>): EventSumParams {
  const p = EventSumParamsSchema.parse(raw);
  return {
    ...p,
    markets: p.markets.map((m) => ({ ...m, contracts: m.contracts.map(lc) })),
    exclude_accounts: p.exclude_accounts.map((x) => ({ ...x, account: lc(x.account) })),
    ...(p.holder_check ? { holder_check: { ...p.holder_check, voting_escrow: lc(p.holder_check.voting_escrow) } } : {}),
  };
}

function failureText(failures: { day: string; why: string }[]): string {
  const rest = failures.slice(MAX_REASONS);
  return failures.slice(0, MAX_REASONS).map((f) => `${f.day}: ${f.why}`).join('; ') + (rest.length > 0 ? `; and ${rest.length} more days: ${rest.map((f) => f.day).join(', ')}` : '');
}

const span = (days: string[]) => (days.length === 1 ? days[0] : `${days[0]}..${days[days.length - 1]}`);

async function eventSum(ctx: SourceContext, params: Record<string, unknown>): Promise<SourceValue> {
  const issues = validateEventSumParams(params);
  if (issues.length > 0) throw new Error(`params: ${issues.join('; ')}`);
  const p = parseParams(params);
  if (!ctx.rpcFor) throw new Error(`${NAME} reads every market's chain through ctx.rpcFor, which this run has not set`);
  if (!ctx.chainHourPrices) throw new Error('this adapter prices from the stored chain prices; the run gave it none');
  const decimals = new Map<string, number>();
  for (const ref of p.price_refs) {
    const entry = ctx.prices?.get(ref);
    if (!entry) throw new Error(`price_refs: ${ref} has no entry in prices.yaml`);
    decimals.set(ref, entry.decimals);
  }
  const sinces = p.markets.map((m) => m.since);
  const plan = await planFlowDays(ctx, metricOf(ctx, NAME, params), {
    since: sinces.every((d) => d !== undefined) ? sinces.sort()[0]! : null,
    maxScanDays: ctx.explicitBackfill ? Infinity : (p.max_scan_days ?? DEFAULT_MAX_SCAN_DAYS),
  });

  const run = new EventSumRun(ctx.rpcFor, ctx.chainHourPrices, decimals, p);
  const warnings = new Warnings();
  const points: DailyPoint[] = [];
  const failures: { day: string; why: string }[] = [];
  for (const day of plan.days) {
    try {
      const d = await run.day(day);
      points.push({ day, value: d.value, slice: d.slice, coverage: d.slice });
      for (const w of d.warnings) warnings.add(w.key, day, w.detail, w.perDay);
    } catch (err) {
      failures.push({ day, why: err instanceof Error ? err.message : String(err) });
    }
  }
  if (points.length === 0) throw new Error(`no day could be read in full: ${failureText(failures)}`);
  for (const f of failures) warnings.add('event_sum:day_failed', f.day, {}, { reason: f.why });

  const ws = warnings.list();
  const chains = [...new Set(p.markets.map((m) => m.chain_id))].join('+');
  const detail =
    `Votemarket v2 claims USD, net of fee (on-chain hour prices), chains ${chains}, days ${span(points.map((x) => x.day))} (${points.length}); remaining_missing: ${plan.remainingMissing}` +
    (failures.length > 0 ? `; failed, not written: ${failureText(failures)}` : '');
  return { kind: 'daily_series', points, detail, ...(ws.length > 0 ? { warnings: ws } : {}) };
}

/** `needsRpc: false`, as the pool scan: it reads its own chains through ctx.rpcFor, never the asset's chain at the run's block. */
export const eventSumAdapters: AdapterDef[] = [
  {
    name: NAME,
    needsRpc: false,
    paramsDoc:
      'USD per completed UTC day of the reward claims on a curated list of markets, net of the platform fee, each at its claim hour\'s chain price. ' +
      '`event`: votemarket_v2_claim. `markets`: [{ id, chain_id, contracts: [address], log_range?, since? }] (log_range: blocks per log request; since: the market\'s first day). ' +
      '`exclude_accounts`: [{ account, reason }], reported but not summed. ' +
      '`token_map`: { laposte_factory?, static: { "eip155:<chain>/<token>": "eip155:1/<token>" } }, the reward token\'s Ethereum ref: static first, then the LaPoste factory. ' +
      '`price_refs`: the Ethereum refs that are priced (each in prices.yaml). `known_unpriced`: refs listed without a warning; any other unpriced token warns, and none is ever imputed. ' +
      '`holder_check`: { chain_id: 1, voting_escrow }: a claimer with no voting balance at the claimed epoch is left out and warned. ' +
      '`max_scan_days` (1..14, default 7): days read per run, oldest missing first, plus the 3 revision days; an explicit backfill reads its whole window.',
    validateParams: validateEventSumParams,
    run: eventSum,
  },
];
