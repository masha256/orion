import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadAsset } from '../../src/config/load.js';
import type { Observation } from '../../src/db/observations.js';
import { adapterNames, getAdapter } from '../../src/ingest/adapters/registry.js';
import type { SourceContext, SourceValue } from '../../src/ingest/types.js';
import { methodOfSource } from '../../src/provenance/locator.js';
import { ADAPTER_ORIGINS, originOf, SERIES_ORIGIN, seriesOrigin } from '../../src/provenance/origin.js';
import { ADAPTER_SOURCE_TYPES, sourceTypeOf } from '../../src/report/sourceTypes.js';
import { ETH_USDC_FEED, feedCalls, hyperliquidMids, liveEvmCalls, PRICES, priceRef } from '../helpers/livePrices.js';
import { fakeHttp } from '../helpers/fakeHttp.js';
import { callKey, fakeRpc } from '../helpers/fakeRpc.js';
import { ingestAsset, STAKING } from '../helpers/ingestAsset.js';
import { fixture, sourceCtx } from '../helpers/sourceCtx.js';
import { paramsOf, poolWorld, POOL_METRICS } from '../helpers/poolWorld.js';
import { eventSumParams, fxDay, votemarketWorld } from '../helpers/votemarketWorld.js';
import { appFeeChain, appFeeRun, appFeeSampleRows, curveChain, curveRun, mayhemChain, mayhemRun, swapChain, swapRun, sweepRow, terminalChain, terminalRun, tx as pumpTx } from '../helpers/pumpChain.js';

/**
 * Task 10 fix round 1 (review I-1): since 0006 a row's origin is read back from its provenance (`originOf`), so the origin
 * an adapter's writer stamps must be the one `originOf` gives for that adapter's provenance, or its own rows read back as
 * another origin (a contract-state series declared `onchain` would see its own rows as foreign conflicts and stall). Every
 * registered adapter is run once here on fakes; its writer's stamp (a level's or schedule's `source`; for a daily series
 * the origin of its own provenance, which `writeApiFlow` stamps since R4; SERIES_ORIGIN for periodic payments) must equal
 * `originOf(its method, its rung, { adapter })` (method `measured`, or `disclosed` on the disclosure rung:
 * `schedule.unlocks_next_year`), and a contract-state adapter must be declared in ADAPTER_ORIGINS.
 */
type Stamp = 'onchain' | 'api';
/** What a writer stamps: a level's own `source`, or `series` for a daily series (resolved from its provenance). */
type Written = Stamp | 'series' | null;
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const DAY = 86_400_000;
const E18 = 10n ** 18n;

/** The provenance fields `originOf` reads for an adapter's rows. */
const fieldsOf = (name: string) => ({ method: methodOfSource({ type: 'adapter', name, params: {} }), sourceType: ADAPTER_SOURCE_TYPES[name], locator: { adapter: name, params: {} }, formula: null });

/**
 * The origin the writer of this reading stamps; null for a monthly series (a cross-check, never stored). A daily series'
 * writer (`writeApiFlow`) stamps the origin of the series' own provenance (Phase 3 R4 Task 2: `seriesOrigin`), so it is
 * resolved per name when compared; periodic payments are stamped SERIES_ORIGIN by `writePeriodicPayments`.
 */
function stampOf(v: SourceValue): Written {
  switch (v.kind) {
    case 'level':
    case 'schedule_steps':
      return v.source;
    case 'daily_series':
      return 'series';
    case 'periodic_payments':
      return SERIES_ORIGIN;
    case 'monthly_series':
      return null;
  }
}
const resolve = (name: string, w: Written): Stamp | null => (w === 'series' ? seriesOrigin(fieldsOf(name)) : w);

/** Every adapter whose writer's stamp is not what `originOf` reads back for its provenance, as `name: stamp vs origin`. */
function mismatches(stamps: ReadonlyMap<string, Written>): string[] {
  const out: string[] = [];
  for (const [name, written] of stamps) {
    const sourceType = ADAPTER_SOURCE_TYPES[name];
    if (sourceType === 'contract_state' && ADAPTER_ORIGINS[name] === undefined) out.push(`${name}: a contract-state adapter missing from ADAPTER_ORIGINS`);
    const stamp = resolve(name, written);
    if (stamp === null) continue;
    const origin = originOf(fieldsOf(name));
    if (origin !== stamp) out.push(`${name}: stamps ${stamp}, reads back ${origin}`);
  }
  return out.sort();
}

/** The stamp every daily-series adapter's rows carry, by name. */
function seriesStamps(stamps: ReadonlyMap<string, Written>): Record<string, Stamp | null> {
  return Object.fromEntries([...stamps].filter(([, w]) => w === 'series').map(([name, w]) => [name, resolve(name, w)]));
}

/** Every daily-series adapter registered before R4, and the stamp its rows carry: unchanged by the origin fix. */
const SERIES_API: Record<string, Stamp> = {
  'hype.fund_fee_buys_daily': 'api',
  'hype.fund_fee_inflow_daily': 'api',
  'hype.supply_burn_daily': 'api',
  'lit.exchange_fees_daily': 'api',
  'lit.treasury_buys_daily': 'api',
  'solana.supply_burn_daily': 'api',
};

/** The pool scan's daily series (Phase 3 R4 Task 7), rung pool_scan: their rows are `onchain`. */
const SERIES_ONCHAIN: Record<string, Stamp> = {
  'pool.tape_fees_daily': 'onchain',
  'pool.vrm_incentives_daily': 'onchain',
};

/** PUMP's Solana fee-drain series (Phase 3 R6): the curve's contract-state rows and the log-scan lines' are `onchain`. */
const SERIES_PUMP: Record<string, Stamp> = {
  'pump.curve_fees_daily': 'onchain',
  'pump.pumpswap_fees_daily': 'onchain',
  'pump.mayhem_fees_daily': 'onchain',
  'pump.terminal_fees_daily': 'onchain',
  'pump.app_fees_daily': 'onchain',
};

/** The Votemarket claim sum (Phase 3 R7), rung log_scan: its rows are `onchain`. */
const SERIES_EVENT_SUM: Record<string, Stamp> = { 'chain.event_sum': 'onchain' };

/** One synthetic Base chain (tests/helpers/poolWorld.ts) through ctx.rpcFor. */
const poolSample = async (name: string, metric: string): Promise<SourceValue> => {
  const world = poolWorld([{ chainId: 8453, vote: 864 }], { nowIso: '2026-11-27T12:00:00.000Z' });
  const ctx = world.ctx();
  return getAdapter(name).run(ctx, paramsOf(world, ctx, metric));
};

// --- fakes, one successful read per adapter (shapes from the adapters' own tests) ---

const evm = async (calls: Record<string, bigint>, earlier: Record<string, bigint> = {}, names: Record<string, string> = {}) => {
  const rpc = fakeRpc({ genesisTs: 1_792_000_000, latest: 1_000_000n, calls, callsAt: (n) => (n < 1_000_000n ? earlier : undefined) });
  return sourceCtx({ rpc, block: await rpc.latestBlock(), contract: (n) => names[n] ?? (() => { throw new Error(`no contract ${n}`); })() });
};
const A = { token: '0x3f5bf3edac59d650d8fdf9657a71f2f904a3a4ee', ve: '0xbf7977e1521e9a3032bf7243ee4712f311f13915', minter: '0x59268a34ba897e82368fee39839ffc661d4f9c97', pool: '0xf634058dc94e6bf8e828e27621320c423bc8b18e', clpool: '0xd0acf293547457fb4fe9ee32ca93e89497626816', usdc: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', feed: '0x7e860098f58bbfc8648a4311b374b1d669a2bc6b' };
const AERO_NAMES = { token: A.token, ve: A.ve, minter: A.minter, price_pool: A.pool, price_check_pool: A.clpool, usdc: A.usdc, usdc_usd_feed: A.feed };
const cum = (ts: number, k: bigint) => ({
  [`${callKey(A.pool, 'currentCumulativePrices')}[0]`]: 5n * E18 + 27_230_000n * E18 * k,
  [`${callKey(A.pool, 'currentCumulativePrices')}[1]`]: 7n + 15_570_000n * 10n ** 6n * k,
  [`${callKey(A.pool, 'currentCumulativePrices')}[2]`]: BigInt(ts),
});
const NOW_TS = 1_792_000_000 + 2 * 1_000_000;

const SOL_KEYED = 'https://solana-mainnet.g.alchemy.com/v2/sol_SECRETKEY';
const SOL_MINT = 'pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn';
const SOL_NOW = '2026-10-16T06:00:00.000Z';
const supplyReply = (raw: string) => ({ jsonrpc: '2.0', id: 1, result: { context: { slot: 77 }, value: { amount: raw, decimals: 6, uiAmount: Number(raw) / 1e6 } } });
const solCtx = (over: Partial<SourceContext> = {}): SourceContext => {
  const pump = loadAsset(ROOT, 'pump').config;
  const http = fakeHttp({
    [SOL_KEYED]: (_u: string, body?: unknown) => ((body as { method: string }).method === 'getTokenSupply' ? supplyReply('896000000000000000') : { jsonrpc: '2.0', id: 1, result: { context: { slot: 78 }, value: [] } }),
    'https://api.llama.fi/summary/fees/pump?dataType=dailyHoldersRevenue': (() => {
      const totalDataChart: [number, number][] = [];
      for (let t = Math.floor(Date.parse(SOL_NOW) / DAY) * DAY - 400 * DAY; t < Date.parse(SOL_NOW); t += DAY) totalDataChart.push([t / 1000, 1_000_000]);
      return { totalDataChart };
    })(),
  });
  // PUMP's stored chain prices: 0.005 every hour (the CoinGecko chart this test served before Phase 3 R2).
  const chainHourPrices = async (_ref: string, fromMs: number, toMs: number) => {
    const out = new Map<number, number>();
    for (let h = fromMs; h < toMs; h += 3_600_000) out.set(h, 0.005);
    return out;
  };
  return sourceCtx({ asset: pump, nowIso: SOL_NOW, http, env: { ORION_SOL_RPC_URL: SOL_KEYED }, chainHourPrices, ...over });
};
const supplyRow = (observedAt: string, value: number): Observation => ({
  id: 1, assetId: 'pump', metricKey: 'total_supply', observedAt, periodDays: null, value, source: 'onchain',
  sourceDetail: `solana getTokenSupply ${SOL_MINT} slot 1`, status: 'confirmed', citationUrl: null, quotedText: null, fetchedAt: observedAt, supersededBy: null,
});

const HL = 'https://api.hyperliquid.xyz/info';
const HL_FUND = '0xfefefefefefefefefefefefefefefefefefefefe';
const HL_INTEREST = '0x5000000000000000000000000000000000000000';
const hlRecorded = (name: string): unknown => JSON.parse(readFileSync(`${ROOT}/tests/fixtures/hype/${name}.json`, 'utf8')) as unknown;
const hypeCtx = (nowIso: string, route: (url: string, body?: unknown) => unknown): SourceContext => {
  const contracts: Record<string, string> = { assistance_fund: HL_FUND, system_interest: HL_INTEREST, aqa_treasury: '0x1111111111111111111111111111111111111111' };
  const asset = { ...ingestAsset().config, contracts, external_ids: { hyperliquid_info: HL, hyperliquid_token: '0x0d01dc56dcaaca66ad901c959b4011ec' } };
  return sourceCtx({ asset, nowIso, http: fakeHttp({ [HL]: route }), contract: (n) => contracts[n]! });
};
const hypeInfo = (_u: string, body?: unknown): unknown => {
  const { type } = body as { type: string };
  if (type === 'spotMetaAndAssetCtxs') return hlRecorded('spotMetaAndAssetCtxs');
  if (type === 'validatorSummaries') return hlRecorded('validatorSummaries');
  throw new Error(`no fixture for ${type}`);
};

const LIGHTER = 'https://mainnet.zklighter.elliot.ai/api/v1';
const VENICE = 'https://outerface.venice.ai/api/app/vvv';

const SAMPLES: Record<string, () => Promise<SourceValue>> = {
  'cake.emission_rate_annual': async () => {
    const chef = '0xa5f8c5dbd5f286960b9d90548680ae5ebff07652';
    const rpc = fakeRpc({ genesisTs: 1_790_000_000, blockTimeSec: 0.45, latest: 2_000_000n, calls: { [callKey(chef, 'cakePerBlock', [true])]: 40000000n, [callKey(chef, 'cakePerBlock', [false])]: 113292343840000000n } });
    return getAdapter('cake.emission_rate_annual').run(sourceCtx({ rpc, block: await rpc.latestBlock(), contract: () => chef }), {});
  },
  'chain.counter_rate': async () =>
    getAdapter('chain.counter_rate').run(await evm({ [callKey(A.minter, 'emissionsMinted')]: 10_000_000n * E18 }, { [callKey(A.minter, 'emissionsMinted')]: 3_000_000n * E18 }, AERO_NAMES), {
      contract: 'minter', function: 'emissionsMinted', direction: 'rise', days: 7,
    }),
  'chain.view_sum': async () =>
    getAdapter('chain.view_sum').run(await evm({ [callKey(A.token, 'totalSupply')]: 2_000n * E18, [callKey(A.ve, 'supply')]: 1_000n * E18 }, {}, AERO_NAMES), {
      terms: [{ contract: 'token', function: 'totalSupply' }, { contract: 've', function: 'supply', sign: -1 }],
    }),
  'chain.v2_pool_twap_price': async () => {
    const now = { ...cum(NOW_TS, 3600n), [callKey(A.pool, 'token0')]: BigInt(A.token), [callKey(A.pool, 'token1')]: BigInt(A.usdc), [callKey(A.feed, 'latestAnswer')]: 99_975_857n };
    return getAdapter('chain.v2_pool_twap_price').run(await evm(now, cum(NOW_TS - 3600, 0n), AERO_NAMES), { pool: 'price_pool', token: 'token', quote_decimals: 6, seconds: 3600, usd_feed: 'usdc_usd_feed' });
  },
  'chain.cl_pool_spot_price': async () => {
    const sqrt = BigInt(Math.round(Math.sqrt(0.5699e-12) * 2 ** 96));
    const live = { [`${callKey(A.clpool, 'slot0')}[0]`]: sqrt, [callKey(A.clpool, 'token0')]: BigInt(A.token), [callKey(A.clpool, 'token1')]: BigInt(A.usdc), [callKey(A.feed, 'latestAnswer')]: 99_975_857n };
    return getAdapter('chain.cl_pool_spot_price').run(await evm(live, {}, AERO_NAMES), { pool: 'price_check_pool', token: 'token', quote_decimals: 6, usd_feed: 'usdc_usd_feed' });
  },
  'crv.emission_rate_annual': async () => {
    const crv = '0xd533a949740bb3306d119cc777fa900ba034cd52';
    const rpc = fakeRpc({ genesisTs: 1791444000 - 12 * 500, blockTimeSec: 12, latest: 500n, calls: { [callKey(crv, 'rate')]: 3080982847903985532n, [callKey(crv, 'start_epoch_time')]: 1786573048n } });
    return getAdapter('crv.emission_rate_annual').run(sourceCtx({ rpc, block: await rpc.latestBlock(), contract: () => crv }), {});
  },
  'hype.total_supply': async () => getAdapter('hype.total_supply').run(hypeCtx('2026-09-24T12:00:00.000Z', hypeInfo), {}),
  'hype.circulating_supply': async () =>
    getAdapter('hype.circulating_supply').run(
      hypeCtx('2026-11-19T12:00:00.000Z', (u, body) => {
        const { type } = body as { type: string };
        if (type === 'spotClearinghouseState') return { balances: [{ coin: 'HYPE', total: '1000' }] };
        if (type === 'delegatorSummary') return { delegated: '60642286.11', undelegated: '0.0', totalPendingWithdrawal: '0.0', nPendingWithdrawals: 0 };
        return hypeInfo(u, body);
      }),
      { subtract: ['assistance_fund'] },
    ),
  'hype.spot_balance': async () =>
    getAdapter('hype.spot_balance').run(hypeCtx('2026-11-30T12:00:00.000Z', () => ({ balances: [{ coin: 'HYPE', total: '49462408.1547392309' }] })), {}),
  'hype.gross_supply': async () => getAdapter('hype.gross_supply').run(hypeCtx('2026-09-24T12:00:00.000Z', hypeInfo), {}),
  'hype.staked_supply': async () => getAdapter('hype.staked_supply').run(hypeCtx('2026-09-24T12:00:00.000Z', hypeInfo), {}),
  'hype.emission_rate_annual': async () => getAdapter('hype.emission_rate_annual').run(hypeCtx('2026-09-24T12:00:00.000Z', hypeInfo), {}),
  'hype.fund_fee_buys_daily': async () => {
    const today = Date.parse('2026-09-19T00:00:00Z');
    // A fill on the read's first day (window start less 3 days): no day is cap-cut.
    const fills = [{ time: today - 6 * DAY + 1000, coin: '@107', side: 'B', px: '40', sz: '1', hash: '0x0' }, { time: today - DAY + 1000, coin: '@107', side: 'B', px: '40', sz: '2', hash: '0x1' }];
    const ctx = hypeCtx('2026-09-19T12:00:00.000Z', (_u, body) => {
      const b = body as { type: string; startTime: number; endTime: number };
      return b.type === 'userFillsByTime' ? fills.filter((x) => x.time >= b.startTime && x.time <= b.endTime) : [];
    });
    return getAdapter('hype.fund_fee_buys_daily').run(ctx, { pair: '@107', days: 3 });
  },
  'hype.fund_fee_inflow_daily': async () => {
    const today = Date.parse('2026-09-19T00:00:00Z');
    const fills = [{ time: today - 4 * DAY + 1000, coin: '@107', side: 'B', px: '40', sz: '2', hash: '0x1' }, { time: today - DAY + 1000, coin: '@107', side: 'B', px: '40', sz: '2', hash: '0x2' }];
    const ctx = hypeCtx('2026-09-19T00:45:00.000Z', (_u, body) => {
      const b = body as { type: string; startTime: number; endTime: number };
      if (b.type === 'spotClearinghouseState') return { balances: [{ coin: 'HYPE', total: '103' }] };
      return b.type === 'userFillsByTime' ? fills.filter((x) => x.time >= b.startTime && x.time <= b.endTime) : [];
    });
    const stored: Observation = {
      id: 1, assetId: 'hype', metricKey: 'af_hype_balance', observedAt: '2026-09-18T00:00:00.000Z', periodDays: null, value: 100, source: 'api',
      sourceDetail: `hyperliquid spotClearinghouseState ${HL_FUND} HYPE`, status: 'confirmed', citationUrl: null, quotedText: null, fetchedAt: '2026-09-18T00:00:00.000Z', supersededBy: null,
    };
    const chainHourPrices = async (_ref: string, fromMs: number, toMs: number) => {
      const out = new Map<number, number>();
      for (let h = fromMs; h < toMs; h += 3_600_000) out.set(h, 40);
      return out;
    };
    return getAdapter('hype.fund_fee_inflow_daily').run({ ...ctx, observations: async () => [stored], chainHourPrices }, { pair: '@107', days: 1, balance_metric: 'af_hype_balance' });
  },
  'hype.supply_burn_daily': async () => {
    const ctx = hypeCtx('2026-09-24T00:45:00.000Z', hypeInfo);
    const gross = (iso: string, total: number): Observation => ({
      id: 1, assetId: 'hype', metricKey: 'hype_supply_gross', observedAt: iso, periodDays: null, value: total, source: 'api',
      sourceDetail: `spotMetaAndAssetCtxs @107: total ${total}`, status: 'confirmed', citationUrl: null, quotedText: null, fetchedAt: iso, supersededBy: null,
    });
    const chainHourPrices = async (_ref: string, fromMs: number, toMs: number) => {
      const out = new Map<number, number>();
      for (let h = fromMs; h < toMs; h += 3_600_000) out.set(h, 40);
      return out;
    };
    const stored = [gross('2026-09-22T00:00:00.000Z', 999_000_000), gross('2026-09-23T00:00:00.000Z', 998_999_000)];
    return getAdapter('hype.supply_burn_daily').run({ ...ctx, observations: async () => stored, chainHourPrices }, { supply_metric: 'hype_supply_gross', days: 2 });
  },
  'hype.reserve_yield_payments': async () => {
    const send = (iso: string, amount: string) => ({ time: Date.parse(iso), hash: `0x${Date.parse(iso)}`, delta: { type: 'send', token: 'USDC', user: HL_INTEREST, destination: HL_FUND, amount } });
    const ledger = [send('2026-09-09T10:00:00Z', '100'), send('2026-10-08T10:00:00Z', '50')];
    return getAdapter('hype.reserve_yield_payments').run(hypeCtx('2026-10-20T12:00:00.000Z', () => ledger), {
      interest: 'system_interest', fund: 'assistance_fund', treasury: ['aqa_treasury'], token: 'USDC', started: '2026-08-01', interval_days: 30, lag_days: 8,
    });
  },
  'lit.treasury_buys_daily': async () => {
    const today = Date.parse('2026-10-16T00:00:00Z');
    const trades = [{ timestamp: today - 1000, price: '3.0', size: '10', bid_account_id: 0, ask_account_id: 77, market_id: 2049 }];
    const http = fakeHttp({ [`${LIGHTER}/trades`]: () => ({ code: 200, trades }) });
    return getAdapter('lit.treasury_buys_daily').run(sourceCtx({ nowIso: '2026-10-16T12:00:00.000Z', http, backfillDays: 3 }), { account: 0, market: 2049 });
  },
  'lit.exchange_fees_daily': async () => {
    const today = Date.parse('2026-10-23T00:00:00Z');
    const rows = { code: 200, metrics: [2, 1, 0].map((ago) => ({ timestamp: (today - ago * DAY) / 1000, data: ago })) };
    const http = fakeHttp({ [`${LIGHTER}/exchangeMetrics`]: () => structuredClone(rows) });
    return getAdapter('lit.exchange_fees_daily').run(sourceCtx({ nowIso: '2026-10-23T12:00:00.000Z', http }), { kinds: ['maker_fee'], days: 2 });
  },
  'lit.app_fee_share': async () => {
    const app = 'https://app.lighter.xyz';
    const http = fakeHttp({
      [`${app}/stats`]: '<!doctype html><html><head><script type="module" crossorigin src="/assets/index-AAA.js"></script></head></html>',
      [`${app}/assets/index-AAA.js`]: 'const a=()=>import("./exchange-stats-BBB.js");export{a};',
      [`${app}/assets/exchange-stats-BBB.js`]: 'var x=1;q=new Set([`maker_fee`,`taker_fee`,`transfer_fee`,`withdraw_fee`]);function zz(e){return q.has(e)?.5:1};var y=2;',
    });
    return getAdapter('lit.app_fee_share').run(sourceCtx({ nowIso: '2026-10-23T12:00:00.000Z', http }), {});
  },
  'lit.staking_pool': async () => {
    const pool = 281474976624800;
    const http = fakeHttp({
      [`${LIGHTER}/systemConfig`]: { staking_pool_index: pool },
      [`${LIGHTER}/account?by=index&value=${pool}`]: { code: 200, accounts: [{ index: pool, assets: [{ symbol: 'LIT', balance: '110921638.78926387' }] }] },
    });
    return getAdapter('lit.staking_pool').run(sourceCtx({ nowIso: '2026-10-23T12:00:00.000Z', http }), { field: 'staked' });
  },
  'lit.unlocks_next_year': async () => {
    const t0 = Date.parse('2026-12-29T00:00:00Z') / 1000;
    const linear = Array.from({ length: 1461 }, (_, i) => ({ timestamp: t0 + (i - 80) * 86_400, unlocked: Math.max(0, ((i - 80) * 1_661_000) / 7) }));
    const http = fakeHttp({ 'https://defillama-datasets.llama.fi/emissions/lighter': { documentedData: { data: [{ label: 'Team', data: linear }] } } });
    return getAdapter('lit.unlocks_next_year').run(sourceCtx({ nowIso: '2026-10-16T12:00:00.000Z', http }), { allocations: ['Team'] });
  },
  'schedule.unlocks_next_year': async () =>
    getAdapter('schedule.unlocks_next_year').run(sourceCtx({ nowIso: '2026-11-12T00:46:41.000Z' }), {
      citation: { url: 'https://blockworks.com/token-transparency/filing/pump', quote: 'then vest linearly over three years to July 2029' },
      schedules: [{ label: 'team', tokens: 150e9, linear: { start: '2026-07-12', years: 3 } }],
    }),
  // All three days stored: yesterday (12-06) alone is read again (R10), 8 vaults × 1 SOL of inflow.
  'pump.curve_fees_daily': async () => curveRun(curveChain({ lamports: { '2026-12-06': 1e9, '2026-12-07': 2e9 } }), { stored: ['2026-12-04', '2026-12-05', '2026-12-06'] }).result,
  // Yesterday (12-06) alone, over the real WSOL+USDC claim tx at its own slot.
  'pump.pumpswap_fees_daily': async () => swapRun(swapChain([{ body: pumpTx('claim_wsol_usdc_1') }]), 'usdc', { stored: ['2026-12-04', '2026-12-05'] }).result,
  // Yesterday (12-05, the clock on 12-06) alone, over the real SweepFees at 12-06 00:00:00Z.
  'pump.mayhem_fees_daily': async () => mayhemRun(mayhemChain([sweepRow('2026-12-06')]), { now: '2026-12-06T03:00:00.000Z', stored: ['2026-12-03', '2026-12-04'] }).result,
  // Yesterday (12-05) alone, over the real boundary balances of the fee wallet and the cashback float (no sweep).
  'pump.terminal_fees_daily': async () => terminalRun(terminalChain(), { now: '2026-12-06T03:00:00.000Z', stored: ['2026-12-03', '2026-12-04'] }).result,
  // Yesterday (12-05) alone, over the real 12-05 sample of 4iWr1P's txs (25 fee-wallet sweeps, 2 other inflows, 5 payouts).
  'pump.app_fees_daily': async () => appFeeRun(appFeeChain(appFeeSampleRows()), { now: '2026-12-06T03:00:00.000Z', stored: ['2026-12-03', '2026-12-04'] }).result,
  'solana.token_supply': async () => getAdapter('solana.token_supply').run(solCtx(), { mint: 'token' }),
  'solana.owner_balance': async () => getAdapter('solana.owner_balance').run(solCtx(), { mint: 'token', owner: 'burn_wallet_a' }),
  'solana.supply_less_owners': async () => getAdapter('solana.supply_less_owners').run(solCtx(), { mint: 'token', subtract: ['burn_wallet_a'] }),
  'solana.owners_balance': async () => getAdapter('solana.owners_balance').run(solCtx(), { mint: 'token', owners: ['burn_wallet_a'] }),
  'solana.supply_burn_daily': async () =>
    getAdapter('solana.supply_burn_daily').run(solCtx({ observations: async (m) => (m === 'total_supply' ? [supplyRow('2026-10-14T06:00:00.000Z', 898e9), supplyRow('2026-10-15T06:00:00.000Z', 897e9)] : []) }), {
      mint: 'token', unit: 'usd', supply_metric: 'total_supply', days: 7, history: { slug: 'pump', data_type: 'dailyHoldersRevenue' },
    }),
  'vvv.staker_emission_share': async () => {
    const rpc = fakeRpc({
      genesisTs: 1_700_000_001, latest: 500n,
      calls: {
        [callKey(STAKING, 'veniceEmissionsPercentage')]: 0n, [callKey(STAKING, 'veniceEmissionsPercentageWhenLocked')]: 200000000000000000n,
        [callKey(STAKING, 'totalSupply')]: 100n * E18, [callKey(STAKING, 'totalLockedStakedVVV')]: 25n * E18,
      },
    });
    return getAdapter('vvv.staker_emission_share').run(sourceCtx({ rpc, block: await rpc.latestBlock() }), {});
  },
  'vvv.diem_target_supply': async () => {
    const calls: Record<string, bigint> = {};
    for (let i = 0; i < 256; i++) {
      const supply = 500 * (i + 1);
      calls[callKey(STAKING, 'diemSupply', [BigInt(i)])] = BigInt(supply) * E18;
      calls[callKey(STAKING, 'diemMintRates', [BigInt(i)])] = BigInt(Math.round(Math.min(90 * Math.exp(2 * (supply / 40_000) ** 3), 1e30) * 1e6)) * 10n ** 12n;
    }
    const rpc = fakeRpc({ genesisTs: 1_700_000_001, latest: 500n, calls });
    return getAdapter('vvv.diem_target_supply').run(sourceCtx({ rpc, block: await rpc.latestBlock() }), {});
  },
  'vvv.staker_share_from_api': async () => {
    const url = `${VENICE}/vvv_staking_yield`;
    return getAdapter('vvv.staker_share_from_api').run(sourceCtx({ http: fakeHttp({ [url]: fixture('venice_vvv_staking_yield.json') }) }), { url });
  },
  'vvv.burn_history_tokens': async () => {
    const url = `${VENICE}/vvv_burn_history`;
    return getAdapter('vvv.burn_history_tokens').run(sourceCtx({ http: fakeHttp({ [url]: fixture('venice_vvv_burn_history.json') }) }), { url });
  },  // An Ethereum ref (LINK: its feed, checked by the v3 LINK/WETH TWAP): contract state, `onchain`.
  'price.token': async () => getAdapter('price.token').run(await linkPriceCtx(), { ref: priceRef('LINK') }),
  'price.token_check': async () => getAdapter('price.token_check').run(await linkPriceCtx(), { ref: priceRef('LINK') }),
  'pool.tape_fees_daily': () => poolSample('pool.tape_fees_daily', POOL_METRICS.gross),
  'pool.vrm_incentives_daily': () => poolSample('pool.vrm_incentives_daily', POOL_METRICS.vote_incentives),
  // The captured 2026-12-18 Arbitrum claim day.
  'chain.event_sum': async () => {
    const world = votemarketWorld({ days: [fxDay('arb-2026-12-18.json')], nowIso: '2026-12-19T03:00:00.000Z', params: eventSumParams('2026-12-18') });
    return getAdapter('chain.event_sum').run(world.ctx(), world.params);
  },
};

async function linkPriceCtx(): Promise<SourceContext> {
  const built = liveEvmCalls({ [priceRef('LINK')]: { usd: 12.5 } }, { endTs: NOW_TS, startTs: NOW_TS - 3600 });
  const rpc = fakeRpc({ genesisTs: 1_792_000_000, latest: 1_000_000n, calls: built.end });
  return sourceCtx({ asset: loadAsset(ROOT, 'link').config, rpc, block: await rpc.latestBlock(), prices: PRICES });
}

describe('the adapter origin registry (review I-1)', () => {
  const stamps = new Map<string, Written>();
  beforeAll(async () => {
    for (const [name, sample] of Object.entries(SAMPLES)) stamps.set(name, stampOf(await sample()));
  });

  it('has one sample read for every registered adapter', () => {
    expect(Object.keys(SAMPLES).sort()).toEqual(adapterNames());
  });

  it("every adapter's writer stamps the origin its provenance reads back as", () => {
    expect(stamps.size).toBe(adapterNames().length);
    expect(mismatches(stamps)).toEqual([]);
    // The one contract-state adapter whose rows are `api`: its daily series goes through writeApiFlow.
    expect(resolve('solana.supply_burn_daily', stamps.get('solana.supply_burn_daily')!)).toBe('api');
  });

  it('every daily-series adapter registered before R4 still stamps api (the series origin comes from its provenance)', () => {
    expect(seriesStamps(stamps)).toEqual({ ...SERIES_API, ...SERIES_ONCHAIN, ...SERIES_PUMP, ...SERIES_EVENT_SUM });
  });

  it('both pool-scan adapters stamp onchain (rung pool_scan), the origin their rows read back as', () => {
    for (const name of Object.keys(SERIES_ONCHAIN)) {
      expect(ADAPTER_SOURCE_TYPES[name]).toBe('pool_scan');
      expect(resolve(name, stamps.get(name)!)).toBe('onchain');
      expect(originOf(fieldsOf(name))).toBe('onchain');
    }
  });

  it('a daily series on the pool_scan rung stamps onchain, the origin its rows read back as', () => {
    const fields = { method: 'measured' as const, sourceType: 'pool_scan' as const, locator: { adapter: 'test.pool_scan', params: {} }, formula: null };
    expect(seriesOrigin(fields)).toBe('onchain');
    expect(seriesOrigin(fields)).toBe(originOf(fields));
    // And a manual origin is never a series' stamp: the writer refuses it.
    expect(() => seriesOrigin({ method: 'derived', sourceType: 'derived', locator: null, formula: 'manual_mean_of_neighbours@1' })).toThrow(/manual/);
  });

  it('a price adapter on a first-party venue (HYPE, Hyperliquid allMids) stamps api, as its rung reads back', async () => {
    const usdc = fakeRpc({ genesisTs: 1_792_000_000, latest: 1_000_000n, calls: feedCalls(ETH_USDC_FEED, 1, NOW_TS) });
    const priceDeps = { rpcFor: () => usdc, solana: {} as never, http: fakeHttp(hyperliquidMids({ '@107': '40', HYPE: '40.1' })), now: new Date(NOW_TS * 1000), prices: PRICES };
    const hype = loadAsset(ROOT, 'hype').config;
    const ctx = sourceCtx({ asset: hype, prices: PRICES, priceDeps });
    for (const name of ['price.token', 'price.token_check']) {
      const v = await getAdapter(name).run(ctx, { ref: priceRef('HYPE') });
      // HYPE's price has no fetch-time cross-check since R22: its check adapter is read as price.token_check of the same ref.
      const source = { ...hype.metrics.price_usd!.source!, name } as typeof hype.metrics.price_usd.source & object;
      const sourceType = sourceTypeOf({ ...hype.metrics.price_usd!, source })!;
      expect(sourceType).toBe('first_party_api');
      expect(stampOf(v)).toBe(originOf({ method: 'measured', sourceType, locator: { adapter: name, params: {} }, formula: null }));
      expect(stampOf(v)).toBe('api');
    }
  });

  it('fails when an entry is flipped', () => {
    const table = ADAPTER_ORIGINS as Record<string, Stamp>;
    const name = 'chain.view_sum';
    const was = table[name];
    table[name] = 'api';
    try {
      expect(mismatches(stamps)).toEqual([`${name}: stamps ${was}, reads back api`]);
    } finally {
      table[name] = was;
    }
    // A daily series' stamp follows its provenance, so a flipped entry moves its stamp with it: the pin above catches it.
    const series = 'solana.supply_burn_daily';
    table[series] = 'onchain';
    try {
      expect(mismatches(stamps)).toEqual([]);
      expect(seriesStamps(stamps)).toEqual({ ...SERIES_API, ...SERIES_ONCHAIN, ...SERIES_PUMP, ...SERIES_EVENT_SUM, [series]: 'onchain' });
    } finally {
      table[series] = 'api';
    }
    expect(mismatches(stamps)).toEqual([]);
  });

  it('fails when a contract-state adapter is missing from ADAPTER_ORIGINS', () => {
    const table = ADAPTER_ORIGINS as Record<string, Stamp>;
    const was = table['solana.supply_burn_daily'];
    delete table['solana.supply_burn_daily'];
    try {
      expect(mismatches(stamps)).toEqual([
        'solana.supply_burn_daily: a contract-state adapter missing from ADAPTER_ORIGINS',
      ]);
      expect(seriesStamps(stamps)['solana.supply_burn_daily']).toBe('onchain'); // and the pin catches the moved stamp
    } finally {
      table['solana.supply_burn_daily'] = was;
    }
  });
});
