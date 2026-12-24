import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeFunctionData, encodeFunctionResult, parseAbi, toHex, type Hex } from 'viem';
import type { EventSumParams } from '../../src/ingest/eventsum/params.js';
import { LAPOSTE_FACTORY_ABI, VE_ABI, VOTEMARKET_V2_ABI } from '../../src/ingest/eventsum/votemarket.js';
import type { BlockLog, RawLogQuery } from '../../src/ingest/transport/rpc.js';
import type { SourceContext } from '../../src/ingest/types.js';
import type { PriceEntry } from '../../src/prices/config.js';
import { fakeRpc, type FakeRpc } from './fakeRpc.js';
import { sourceCtx } from './sourceCtx.js';

/**
 * The captured Votemarket claim days (tests/fixtures/votemarket) served raw through `fakeRpc`, so `chain.event_sum` runs
 * its real reader, decoder and token map with no network; prices are the README's per-ref figures, constant over the day.
 * State is answered only at the last block of a UTC day, and veCRV only at the Ethereum head: any other block throws.
 */

const DIR = join(import.meta.dirname, '..', 'fixtures', 'votemarket');
export const FX_FILES = ['arb-2026-12-17.json', 'arb-2026-12-18.json', 'base-2026-07-16.json', 'old-5e5c-sample.json'] as const;
export type FxFile = (typeof FX_FILES)[number];

export type FxLog = Omit<BlockLog, 'blockNumber'> & { blockNumber: string };
export interface FxDay {
  chain_id: number;
  day: string;
  blocks: { s: number; e: number; s_ts: number; e_ts: number };
  contracts: string[];
  logs: FxLog[];
  block_timestamps: Record<string, number>;
  /** By `<contract>|<id>`. */
  campaigns: Record<string, Record<string, string>>;
  native_tokens: Record<string, string>;
  /** By `<contract>|<id>|<epoch>`. */
  periods: Record<string, { rewardPerPeriod: string; rewardPerVote: string; leftover: string; updated: boolean }>;
  eth_epoch_blocks: Record<string, number>;
  /** By `<account>|<epoch>`. */
  ve_balances: Record<string, string>;
  expected: Record<string, unknown> & {
    by_eth_ref: Record<string, { net_raw: string; fee_raw: string; claims: number }>;
    excluded_convex: Record<string, { net_raw: string; claims: number }>;
  };
  aux?: { campaigns: Record<string, Record<string, string>> };
}
/** A fresh copy of one fixture, to vary. */
export const fxDay = (file: FxFile): FxDay => JSON.parse(readFileSync(join(DIR, file), 'utf8')) as FxDay;

// ---- the README's figures ------------------------------------------------------------------------------------------------

export interface ReadmeRef {
  symbol: string;
  decimals: number;
  price: number;
  claims: number;
  netRaw: string;
  feeRaw: string;
  convexClaims: number;
  convexRaw: string;
  priced: boolean;
}
export interface ReadmeDay {
  /** By Ethereum ref. */
  refs: Map<string, ReadmeRef>;
  usd: { net: number; fee: number; convex: number; tail: number; netAll: number; feeAll: number; convexAll: number };
}
/** One fixture's rows of the README's two "Expected USD per day" tables. */
export function readmeDay(file: FxFile): ReadmeDay {
  const text = readFileSync(join(DIR, 'README.md'), 'utf8').split('## Expected USD per day')[1]!;
  const cells = (line: string) => line.split('|').slice(1, -1).map((c) => c.trim().replaceAll('`', ''));
  const total = text.split('\n').find((l) => l.startsWith(`| \`${file}\``));
  const section = text.split(`### \`${file}\``)[1]?.split('\n###')[0]?.split('\n## ')[0];
  if (!total || !section) throw new Error(`README: no figures for ${file}`);
  const [net, fee, convex, tail, netAll, feeAll, convexAll] = cells(total).slice(1).map((c) => Number(c.replaceAll(',', '')));
  const refs = new Map<string, ReadmeRef>();
  for (const line of section.split('\n').filter((l) => l.includes('| `0x'))) {
    const c = cells(line);
    refs.set(`eip155:1/${c[1]}`, { symbol: c[0]!, decimals: Number(c[2]), price: Number(c[3]), claims: Number(c[4]), netRaw: c[5]!, feeRaw: c[7]!, convexClaims: Number(c[9]), convexRaw: c[10]!, priced: c[12] === 'yes' });
  }
  return { refs, usd: { net: net!, fee: fee!, convex: convex!, tail: tail!, netAll: netAll!, feeAll: feeAll!, convexAll: convexAll! } };
}

// ---- the metric's params -------------------------------------------------------------------------------------------------

const ref = (address: string) => `eip155:1/${address}`;
export const REFS = {
  CRV: ref('0xd533a949740bb3306d119cc777fa900ba034cd52'),
  CVX: ref('0x4e3fbd56cd56c3e72c1403e103b45db9da5b9d2b'),
  crvUSD: ref('0xf939e0a03fb07f59a73314e73794be0e57ac1b4e'),
  USDC: ref('0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'),
  USDT: ref('0xdac17f958d2ee523a2206206994597c13d831ec7'),
  DOLA: ref('0x865377367054516e17014ccded1e7d814edc9ce4'),
  WFRAX: ref('0x04acaf8d2865c0714f79da09645c13fd2888977f'),
  YB: ref('0x01791f726b4103694969820be083196cc7c045ff'),
  ALCX: ref('0xdbdb4d16eda451d0503b854cf79d55697f90c8df'),
  USG: ref('0xb1c2db5d6ca03fce73dbd304d320bf76c55ae1b1'),
  frxUSD: ref('0xcacd6fd266af91b8aed52accc382b4e165586e29'),
  SDT: ref('0x73968b9a57c6e53d41345fd57a6e6ae27d6cdb2f'),
  OUSD: ref('0x2a8e1e676ec238d8a992307b495b45b3feaa5e86'),
} as const;
export const TAIL = {
  USD3: ref('0x056b269eb1f75477a8666ae8c7fe01b64dd55ecc'),
  FXN: ref('0x365accfca291e7d3914637abf1f7635db165bb09'),
  avUSD: ref('0xf4c13d631450de6b12a19829e37c8e2826891dc4'),
  OETH: ref('0x856c4efb76c1d1ae02e20ceb03a2a6a08b0b8dc3'),
  evaUSDT: ref('0x501ebf66d76a96d4fb26ccead42957653e16b8b8'),
  CJPY: ref('0x1cfa5641c01406ab8ac350ded7d735ec41298372'),
  SPELL: ref('0x090185f2135308bad17527004364ebcc2d37e5f6'),
} as const;

export const NEW_MARKET = '0x8c2c5a295450ddff4cb360ca73fccc12243d14d9';
export const OLD_MARKET = '0x5e5c922a5eeab508486eb906ebe7bdffb05d81e5';
export const CONVEX = '0x989aeb4d175e16225e39e87d0d97a3360524ad80';
export const ARB = 42161;
export const BASE = 8453;
/** Natives the LaPoste factory does not know, by `eip155:<chain>/<token>`. */
export const STATIC: Record<string, string> = {
  'eip155:42161/0xaf88d065e77c8cc2239327c5edb3a432268e5831': REFS.USDC,
  'eip155:42161/0x11cdb42b0eb46d95f990bedd4695a6e3fa034978': REFS.CRV,
  'eip155:8453/0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': REFS.USDC,
  'eip155:8453/0xe5020a6d073a794b6e7f05678707de47986fb0b6': REFS.frxUSD,
};
const ARB_MARKET = { id: 'arb', chain_id: ARB, contracts: ['0x8c2c5A295450DDFf4CB360cA73FCCC12243D14D9', '0x5e5C922a5Eeab508486eB906ebE7bDFFB05D81e5'], log_range: 1_000_000 };
const BASE_MARKET = { id: 'base', chain_id: BASE, contracts: ['0x8c2c5A295450DDFf4CB360cA73FCCC12243D14D9'], log_range: 1_000_000 };

/** The crv.yaml shape (checksummed addresses, as an asset file writes them), its markets live from `since` on. */
export const eventSumParams = (since?: string, chains: number[] = [ARB]): EventSumParams => ({
  event: 'votemarket_v2_claim',
  markets: [ARB_MARKET, BASE_MARKET].filter((m) => chains.includes(m.chain_id)).map((m) => ({ ...m, contracts: [...m.contracts], ...(since ? { since } : {}) })),
  exclude_accounts: [{ account: '0x989AEb4d175e16225E39E87d0D97A3360524AD80', reason: 'Convex VoterProxy' }],
  token_map: { laposte_factory: '0x96006425Da428E45c282008b00004a00002B345e', static: STATIC },
  price_refs: Object.values(REFS),
  known_unpriced: Object.values(TAIL),
  holder_check: { chain_id: 1, voting_escrow: '0x5f3b5DfEb7B28CDbD7FAba78963EE202a494e2A2' },
});

// ---- the world -----------------------------------------------------------------------------------------------------------

const STATE_ABI = [...VOTEMARKET_V2_ABI, ...LAPOSTE_FACTORY_ABI, ...VE_ABI, ...parseAbi(['function campaignCount() view returns (uint256)'])] as const;
export const METRIC = 'flow_usd.vote_incentives';
const DAY_SEC = 86_400;
const HOUR_MS = 3_600_000;
const sec = (iso: string) => Date.parse(iso) / 1000;

export interface StateCall {
  chain: number;
  address: string;
  fn: string;
  args: string[];
  block: bigint;
}
export interface WorldOptions {
  days: FxDay[];
  nowIso: string;
  params: EventSumParams;
  /** A state read that reverts. */
  revert?: (c: StateCall) => boolean;
  /** Hours (unix ms) with no price row. */
  noPrice?: (ref: string, hourMs: number) => boolean;
  /** A price for one hour; default the README's constant for the ref on that fixture's day. */
  price?: (ref: string, hourMs: number) => number;
}
export interface VoteWorld {
  params: EventSumParams;
  rpcs: Map<number, FakeRpc>;
  state: StateCall[];
  logQueries: (RawLogQuery & { chain: number })[];
  priceReads: { ref: string; from: string; to: string }[];
  /** The prices.yaml entries of `price_refs`, and a ref's price at an hour. */
  prices: Map<string, PriceEntry>;
  price: (ref: string, hourMs: number) => number;
  ctx(over?: Partial<SourceContext> & { stored?: string[] }): SourceContext;
}

/** Decimals of the priced refs no fixture claim pays (USDT: read on chain, README "Verifications"; crvUSD: prices.yaml). */
const NOT_IN_README: Record<string, number> = { [REFS.USDT]: 6, [REFS.crvUSD]: 18 };

/** A block's captured timestamp: a claim block's, or the day's first or end block's; any other block throws. */
export function capturedTs(d: FxDay, block: string): number {
  const ts = d.block_timestamps[block] ?? { [d.blocks.s]: d.blocks.s_ts, [d.blocks.e]: d.blocks.e_ts }[block];
  if (ts === undefined) throw new Error(`${d.day} chain ${d.chain_id}: no timestamp for block ${block}: set it in block_timestamps`);
  return ts;
}

/** Timestamps through the known (block, second) points, for the block search's probes: linear between them, `blockSec` outside. */
function clock(points: Map<number, number>, blockSec: number): (n: number) => number {
  const known = [...points].sort((a, b) => a[0] - b[0]);
  return (n) => {
    const first = known[0]!;
    const last = known[known.length - 1]!;
    if (n <= first[0]) return first[1] - Math.ceil((first[0] - n) * blockSec);
    if (n >= last[0]) return last[1] + Math.floor((n - last[0]) * blockSec);
    const i = known.findIndex(([b]) => b > n);
    const [a, z] = [known[i - 1]!, known[i]!];
    return Math.floor(a[1] + ((n - a[0]) * (z[1] - a[1])) / (z[0] - a[0]));
  };
}

const BLOCK_SEC: Record<number, number> = { 1: 12, [ARB]: 0.3, [BASE]: 2 };
const MAX_RANGE: Record<number, bigint> = { 1: 10_000n, [ARB]: 1_000_000n, [BASE]: 2000n };

export function votemarketWorld(o: WorldOptions): VoteWorld {
  const nowTs = sec(o.nowIso);
  const state: StateCall[] = [];
  const logQueries: VoteWorld['logQueries'] = [];
  const priceReads: VoteWorld['priceReads'] = [];
  const rpcs = new Map<number, FakeRpc>();

  for (const chain of [1, ARB, BASE]) {
    const days = o.days.filter((d) => d.chain_id === chain);
    const points = new Map<number, number>();
    for (const d of days) {
      points.set(d.blocks.s - 1, sec(d.day) - 1);
      points.set(d.blocks.e - 1, sec(d.day) + DAY_SEC - 1);
      for (const b of [d.blocks.s, d.blocks.e, ...Object.keys(d.block_timestamps)]) points.set(Number(b), capturedTs(d, String(b)));
      for (const l of d.logs) capturedTs(d, l.blockNumber); // a claim is never served from an interpolated block
    }
    if (chain === 1) {
      for (const [epoch, b] of o.days.flatMap((d) => Object.entries(d.eth_epoch_blocks))) {
        points.set(b - 1, Number(epoch) - 1);
        points.set(b, Number(epoch));
      }
    }
    if (points.size === 0) points.set(60_000_000, nowTs);
    const at = clock(points, BLOCK_SEC[chain]!);
    const lastKnown = Math.max(...points.keys());
    const latest = BigInt(lastKnown + Math.floor((nowTs - points.get(lastKnown)!) / BLOCK_SEC[chain]!));
    const find = <T>(pick: (d: FxDay) => Record<string, T>, key: string): T | undefined => days.map((d) => pick(d)[key]).find((v) => v !== undefined);

    const answer = (c: StateCall): unknown => {
      if (c.fn === 'balanceOfAt') {
        if (chain !== 1 || c.block !== latest) throw new Error(`balanceOfAt read on chain ${chain} at ${c.block}, not at the Ethereum head`);
        for (const d of o.days) for (const [epoch, b] of Object.entries(d.eth_epoch_blocks)) {
          const v = String(b) === c.args[1] ? d.ve_balances[`${c.args[0]}|${epoch}`] : undefined;
          if (v !== undefined) return BigInt(v);
        }
        return undefined;
      }
      const ts = at(Number(c.block));
      if (Math.floor(ts / DAY_SEC) === Math.floor(at(Number(c.block) + 1) / DAY_SEC)) throw new Error(`chain ${chain}: ${c.fn} read at block ${c.block}, not the last of a UTC day`);
      switch (c.fn) {
        case 'campaignCount':
          return 2600n;
        case 'nativeTokens':
          return find((d) => d.native_tokens, c.args[0]!);
        case 'getCampaign': {
          const v = find((d) => d.campaigns, `${c.address}|${c.args[0]}`);
          return v && Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x.startsWith('0x') ? x : BigInt(x)]));
        }
        case 'getPeriodPerCampaign': {
          const v = find((d) => d.periods, `${c.address}|${c.args[0]}|${c.args[1]}`);
          return v && { rewardPerPeriod: BigInt(v.rewardPerPeriod), rewardPerVote: BigInt(v.rewardPerVote), leftover: BigInt(v.leftover), updated: v.updated };
        }
        default:
          return undefined;
      }
    };

    const logs = days.flatMap((d) => d.logs).map((l): BlockLog => ({ ...l, blockNumber: BigInt(l.blockNumber) }));
    rpcs.set(
      chain,
      fakeRpc({
        genesisTs: 0, latest, blockTimeSec: BLOCK_SEC[chain]!, timestampOf: (n) => at(Number(n)), maxLogRange: MAX_RANGE[chain]!,
        logs: (q) => {
          logQueries.push({ ...q, chain });
          return logs.filter((l) => q.address.includes(l.address) && l.topics[0] === q.topic0 && l.blockNumber >= q.fromBlock && l.blockNumber <= q.toBlock);
        },
        dataCalls: (address, data, block) => {
          const { functionName, args } = decodeFunctionData({ abi: STATE_ABI, data: data as Hex });
          const c: StateCall = { chain, address, fn: functionName, args: ((args ?? []) as readonly unknown[]).map((x) => String(x).toLowerCase()), block };
          state.push(c);
          if (o.revert?.(c)) return null;
          const result = answer(c);
          if (result === undefined) throw new Error(`the fixtures have no answer for chain ${chain} ${address}.${c.fn}(${c.args.join(',')})`);
          return encodeFunctionResult({ abi: STATE_ABI, functionName, result } as Parameters<typeof encodeFunctionResult>[0]);
        },
      }),
    );
  }

  const readme = new Map<string, ReadmeRef>();
  for (const file of FX_FILES) for (const [r, row] of readmeDay(file).refs) readme.set(`${fxDay(file).day}|${r}`, row);
  const price = o.price ?? ((r: string, ms: number): number => {
    const day = new Date(ms).toISOString().slice(0, 10);
    const row = readme.get(`${day}|${r}`);
    if (!row) throw new Error(`the README has no price of ${r} on ${day}: give the world one (WorldOptions.price)`);
    return row.price;
  });
  const decimals = (r: string): number => {
    const d = NOT_IN_README[r] ?? [...readme].find(([k]) => k.endsWith(`|${r}`))?.[1].decimals;
    if (d === undefined) throw new Error(`neither the README nor NOT_IN_README has the decimals of ${r}`);
    return d;
  };
  const feed = { kind: 'chainlink', feed: '0x0000000000000000000000000000000000000001' } as const; // never read: prices come from `price`
  const entry = (r: string): PriceEntry => ({ ref: r, symbol: 'T', decimals: decimals(r), chain: 'eip155:1', validFrom: '2026-01-01', primary: feed, check: { ...feed, tolerancePct: 1, consecutive: 1 } });
  const prices = new Map(o.params.price_refs.map((r) => [r, entry(r)]));

  return {
    params: o.params, rpcs, state, logQueries, priceReads, prices, price,
    ctx({ stored, ...over } = {}) {
      const asset = { id: 'crv', contracts: {}, ingest: { chain_id: 1, backfill_days: 100 }, metrics: { [METRIC]: { type: 'flow', source: { type: 'adapter', name: 'chain.event_sum', params: o.params } } } };
      return sourceCtx({
        asset: asset as unknown as SourceContext['asset'],
        nowIso: o.nowIso,
        rpcFor: (chain) => rpcs.get(chain) ?? (() => { throw new Error(`the world has no chain ${chain}`); })(),
        prices,
        chainHourPrices: async (r, fromMs, toMs) => {
          priceReads.push({ ref: r, from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() });
          const out = new Map<number, number>();
          for (let ms = fromMs; ms < toMs; ms += HOUR_MS) if (!o.noPrice?.(r, ms)) out.set(ms, price(r, ms));
          return out;
        },
        storedFlowDays: async (m) => new Set(m === METRIC ? (stored ?? []) : []),
        ...over,
      });
    },
  };
}

// ---- claims read straight from the log words (no decoder) ----------------------------------------------------------------

export interface RawClaim {
  contract: string;
  id: bigint;
  account: string;
  amount: bigint;
  fee: bigint;
  epoch: bigint;
  token: string;
  /** The Ethereum ref by the fixture's own answers: the static map, else nativeTokens; null when unmapped. */
  ref: string | null;
  hourMs: number;
}
const dataWord = (data: string, i: number) => BigInt(`0x${data.slice(2 + 64 * i, 66 + 64 * i)}`);
export function rawClaims(d: FxDay): RawClaim[] {
  return d.logs.map((l) => {
    const id = BigInt(l.topics[1]!);
    const token = d.campaigns[`${l.address}|${id}`]!.rewardToken!;
    const native = d.native_tokens[token];
    return {
      contract: l.address, id, account: `0x${l.topics[2]!.slice(26)}`, amount: dataWord(l.data, 0), fee: dataWord(l.data, 1), epoch: dataWord(l.data, 2), token,
      ref: STATIC[`eip155:${d.chain_id}/${token}`] ?? (native !== undefined && BigInt(native) !== 0n ? `eip155:1/${native}` : null),
      hourMs: Math.floor(capturedTs(d, l.blockNumber) / 3600) * HOUR_MS,
    };
  });
}

/** A synthetic Claim log. */
export function claimLog(c: { contract: string; id: bigint; account: string; amount: bigint; fee?: bigint; epoch: bigint; block: number; logIndex: number }): FxLog {
  const w = (v: bigint) => toHex(v, { size: 32 });
  return {
    address: c.contract, topics: ['0x318e0a24a7fc05b12e358902d9d58475434a01768f87a4319fb35dc5b533e986', w(c.id), w(BigInt(c.account))],
    data: `${w(c.amount)}${w(c.fee ?? 0n).slice(2)}${w(c.epoch).slice(2)}`, logIndex: c.logIndex, blockNumber: String(c.block),
  };
}
