import { holderFlowMetrics } from '../../src/config/incomeStatement.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { budgetsFor } from '../../src/config/agentPolicy.js';
import { loadAsset } from '../../src/config/load.js';
import { loadSkills } from '../../src/config/personas.js';
import { listActiveObservations } from '../../src/db/observations.js';
import { buildPlan } from '../../src/ingest/plan.js';
import { fetchAsset, type FetchDeps } from '../../src/ingest/run.js';
import { fakePriceWriter } from '../helpers/chainPrices.js';
import { fakeHttp } from '../helpers/fakeHttp.js';
import { liveEvmCalls, priceRef } from '../helpers/livePrices.js';
import { callKey, fakeRpc } from '../helpers/fakeRpc.js';
import { fixture } from '../helpers/sourceCtx.js';
import { useTestDb } from '../helpers/db.js';
import { statementShape } from '../helpers/assets.js';

const testDb = useTestDb();

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const NOW = new Date('2026-09-19T20:30:00.000Z');
const GENESIS_TS = NOW.getTime() / 1000 - 10 * 86_400 + 1;
const VENICE = 'https://outerface.venice.ai/api/app/vvv';
const E18 = 10n ** 18n;

const { config, prices } = loadAsset(ROOT, 'vvv');
/** The fetch's loaded asset: the config and prices.yaml (price_usd reads price.token, Phase 3 R2 Task 6b). */
const LOADED = { config, hash: 'test', prices };
const LATEST = BigInt(Math.floor((NOW.getTime() / 1000 - GENESIS_TS) / 2));
const LATEST_TS = GENESIS_TS + Number(LATEST) * 2;
/** price_usd and diem_price_usd (Task 6b): the Aerodrome VVV/WETH TWAP x ETH/USD and the DIEM/VVV TWAP x VVV over the hour
 * to the run block, at the prices CoinGecko gave this test (26.03, 1941.6); their checks (the v3 USDC pools) read the same. */
const PRICE_READS = liveEvmCalls({ [priceRef('VVV')]: { usd: 26.03 }, [priceRef('DIEM')]: { usd: 1941.6 } }, { endTs: LATEST_TS, startTs: LATEST_TS - 3600 });
const C = config.contracts;
/** A real 283-byte BeaconProxy runtime (beacon wallet_beacon), read on Base 2026-11-29 (RET-240). */
const BEACON_PROXY_CODE = (JSON.parse(readFileSync(fileURLToPath(new URL('../fixtures/ingest/beacon-proxies.json', import.meta.url)), 'utf8')) as Record<'beacon_proxy_a19acc', { code: string }>).beacon_proxy_a19acc.code;
/** A made-up per-user wallet of the third-party smart-wallet product (RET-240): its burns are ignored, not reported. */
const WALLET = '0x' + 'a1'.repeat(20);
const BURN_SCAN = 'transfer_flow:token>burn_sink[aerodrome_pool,buyback_safe]';
const chain = fixture('chain_reads.json') as { token: Record<string, string>; staking: Record<string, string>; diem: Record<string, string> };

function diemTables(): Record<string, bigint> {
  const calls: Record<string, bigint> = {};
  for (let i = 0; i < 256; i++) {
    const supply = 500 * (i + 1);
    const rate = Math.min(90 * Math.exp(2 * (supply / 40_000) ** 3), 1e30);
    calls[callKey(C.staking, 'diemSupply', [BigInt(i)])] = BigInt(supply) * E18;
    calls[callKey(C.staking, 'diemMintRates', [BigInt(i)])] = BigInt(Math.round(rate * 1e6)) * 10n ** 12n;
  }
  return calls;
}

function world() {
  // The Venice capture was taken an hour before the CoinGecko one and its price differs by 2.6 percent.
  // Align it, so that this test is about wiring. Tolerances have their own tests.
  const stats = { ...(fixture('venice_vvv_stats.json') as Record<string, unknown>), price: '26.03' };
  const http = fakeHttp({
    'https://api.coingecko.com/api/v3/coins/markets': fixture('cg_markets.json'),
    [`${VENICE}/vvv_stats`]: stats,
    [`${VENICE}/vvv_staking_yield`]: fixture('venice_vvv_staking_yield.json'),
    [`${VENICE}/vvv_burn_history`]: fixture('venice_vvv_burn_history.json'),
    [`${VENICE}/diem_stats`]: fixture('venice_diem_stats.json'),
  });
  const blockAt = (iso: string) => BigInt(Math.ceil((Date.parse(iso) / 1000 - GENESIS_TS) / 2));
  const rpc = fakeRpc({
    genesisTs: GENESIS_TS,
    latest: LATEST,
    // The TWAPs' start: the first block at or after the run block's time less an hour (2 s blocks).
    callsAt: (n) => (n === LATEST - 1800n ? (PRICE_READS.start as Record<string, bigint>) : undefined),
    calls: {
      ...(PRICE_READS.end as Record<string, bigint>),
      [callKey(C.token, 'totalSupply')]: BigInt(chain.token.totalSupply),
      [callKey(C.token, 'decimals')]: 18n,
      [callKey(C.token, 'balanceOf', [C.burn_sink])]: BigInt(chain.token.balanceOf_zero_address),
      // circulating_supply's Venice holders (Phase 3 R3, N1j), measured 2026-11-19 (cake-vvv-aero.md): Venice's own set.
      [callKey(C.token, 'balanceOf', [C.treasury])]: 20_710_447n * E18,
      [callKey(C.token, 'balanceOf', [C.venice_safe_b])]: 8_709_008n * E18,
      [callKey(C.token, 'balanceOf', [C.venice_safe_c])]: 1_582_470n * E18,
      [callKey(C.token, 'balanceOf', [C.sablier_linear])]: 969_913n * E18,
      [callKey(C.staking, 'totalSupply')]: BigInt(chain.staking.totalSupply),
      [callKey(C.staking, 'totalLockedStakedVVV')]: BigInt(chain.staking.totalLockedStakedVVV),
      [callKey(C.staking, 'emissionRatePerSecond')]: BigInt(chain.staking.emissionRatePerSecond),
      [callKey(C.staking, 'veniceEmissionsPercentage')]: BigInt(chain.staking.veniceEmissionsPercentage),
      [callKey(C.staking, 'veniceEmissionsPercentageWhenLocked')]: BigInt(chain.staking.veniceEmissionsPercentageWhenLocked),
      [callKey(C.diem, 'totalSupply')]: BigInt(chain.diem.totalSupply),
      ...diemTables(),
    },
    logs: [
      { blockNumber: blockAt('2026-09-17T10:00:00Z'), logIndex: 0, txHash: '0xa', from: C.aerodrome_pool, value: 400n * E18 },
      { blockNumber: blockAt('2026-09-18T10:00:00Z'), logIndex: 0, txHash: '0xb', from: C.buyback_safe, value: 10_000n * E18 },
      { blockNumber: blockAt('2026-09-18T12:00:00Z'), logIndex: 0, txHash: '0xc', from: WALLET, value: 25n * E18 }, // ignored (RET-240)
    ],
    code: { [WALLET]: BEACON_PROXY_CODE },
  });
  // VVV's chain price per hour: the captured CoinGecko hourly series (points at the top of each hour), re-seeded as chain
  // rows with identical prices so the flow values do not move (Phase 3 R2); an hour before the series has no price.
  const series = (fixture('cg_venice_30_last72.json') as { prices: [number, number][] }).prices.filter(([t]) => t % 3_600_000 === 0);
  const priceAt = (_ref: string, hourMs: number): number | null => [...series].reverse().find(([t]) => t <= hourMs)?.[1] ?? null;
  const deps: FetchDeps = { http, rpcFactory: () => rpc, env: {}, sleep: async () => undefined, now: () => NOW, priceWriter: fakePriceWriter(priceAt) };
  return { db: testDb(), deps, http, rpc };
}

describe('assets/vvv.yaml', () => {
  it('loads, validates, and keeps its config hash', () => {
    // VVV keeps its own revenue_run_rate_usd (Venice's disclosures, the disclosed revenue stream) and its four DIEM levels (D2(a)).
    expect(config.income_statement!.revenue).toEqual([expect.objectContaining({ disclosed: 'revenue_run_rate_usd' })]);
    expect(holderFlowMetrics(config.income_statement)).toEqual(['flow_usd.burn']);
    // Phase 3 R3 Task 4: circulating on chain (6 terms), Venice's vvv_stats still its check at 2 percent (N1j).
    const circ = config.metrics.circulating_supply.source as { type: string; name?: string; params?: { terms?: unknown[] } };
    expect([circ.type, circ.name, circ.params?.terms?.length]).toEqual(['adapter', 'chain.view_sum', 6]);
    expect(config.metrics.circulating_supply.cross_checks).toMatchObject([{ tolerance_pct: 2, source: { type: 'http_json', url: `${VENICE}/vvv_stats`, path: 'circulatingSupplyCryptoBaseUnit', decimals: 18 } }]);
    expect(config.metrics.circulating_supply.cross_checks).toHaveLength(1);
    expect('holder_flows' in config || 'reporting' in config).toBe(false); // retired (Task 11)
    for (const key of ['diem_supply', 'diem_target_supply', 'diem_price_usd', 'diem_locked_yield_share']) expect(config.metrics[key], key).toBeDefined();
    // Re-pinned 2026-11-01 (first pin here; it was in tests/assets/vvv.golden.test.ts, deleted with the valuation layer): the
    // valuation keys (supply_basis, modules, scenario_probabilities, total_return_variants, assumptions, agent budgets,
    // review_triggers, peer_set) left (Phase 1).
    // Re-pinned 2026-11-04: income_statement v2 block added beside reporting (Phase 2 Task 2).
    // Re-pinned (Task 11, G4): holder_flows and reporting retired from the parsed config.
    // Re-pinned (Phase 3 R2 Task 1): the production hash (loadAsset) now includes the asset's prices.yaml entries.
    // Re-pinned (Phase 3 R2 Task 6a): price_coingecko_id retired from the transfer_flow members.
    // Re-pinned (Phase 3 R2 Task 6b): price_usd reads price.token with its prices.yaml check; entriesFor reads refs (R11).
    // Re-pinned (Phase 3 R2 Task 6 fix wave, F/R22): diem_price_usd has no fetch-time cross-check (its check runs hourly in the writer).
    // Re-pinned (Phase 3 R3 Task 4): circulating_supply on chain (contracts, the new source, the N5 checks); no CoinGecko field loads.
    // Re-pinned 2026-11-29 (RET-240): from_ignore_beacons_of on the three burn members (two wallet beacons).
    expect(loadAsset(ROOT, 'vvv').hash).toBe('65e5cae9632927abea3c051b5f32d1d587a973acd23f96888bd68a49d80ab381');
  });

  it("the burn scan ignores the wallet beacons' proxies", () => {
    for (const k of ['flow_usd.burn', 'flow_tokens.burn', 'flow_usd.burn_programmatic']) {
      expect(config.metrics[k].source, k).toMatchObject({ from_ignore_beacons_of: ['wallet_beacon', 'wallet_beacon_old'] });
    }
    const groups = buildPlan(config).flowGroups.filter((g) => g.sink === config.contracts.burn_sink.toLowerCase());
    expect(groups).toHaveLength(1);
    expect(groups[0].ignoreBeaconsOf).toEqual(['0x872de387c014cae20a06fa6566a462570314022e', '0xa19accabcb60375ab61426411cfc3e84e3b289a9']);
    // The key changes neither the scan key (the cursor) nor the source id (the history): the same plan without it.
    const without = structuredClone(config);
    for (const def of Object.values(without.metrics)) if (def.source?.type === 'transfer_flow') delete def.source.from_ignore_beacons_of;
    const before = buildPlan(without).flowGroups;
    expect(before).toHaveLength(1);
    expect(before[0].ignoreBeaconsOf).toEqual([]);
    expect([groups[0].scanKey, groups[0].sourceId]).toEqual([before[0].scanKey, BURN_SCAN]);
    expect(before[0].sourceId).toBe(BURN_SCAN);
  });

  it('v2 block shape: an income_statement with the plan line ids', () => {
    // Income statement v2 (Phase 2 Task 2), beside reporting for one release: the plan's line ids, which the v2 report and
    // the parity map key on. A revenue line a use line passes on with the same name is `<name>_rev` (ruling R8).
    expect(statementShape(config.income_statement)).toEqual({
      category: 'ai_platform',
      scope: 'complete',
      window_days: 91,
      revenue: ['business'],
      cost_of_revenue: ['compute'],
      holders: ['burn'],
      remainder: 'protocol',
      of: {},
    });
  });

  it('keeps the revenue run rate for the user alone: critical, no provisional data, no source', () => {
    // The user's rule (2026-09-22): no researched figure goes live unconfirmed, so allow_provisional stays off.
    expect(config.metrics.revenue_run_rate_usd).toMatchObject({ critical: true, allow_provisional: false });
    // Research may write here (as a proposal); it may not write onto a fetched metric.
    expect(config.metrics.revenue_run_rate_usd.source).toBeUndefined();
  });

  it('runs disclosure reviews on the default budget', () => {
    expect(budgetsFor(config, 'disclosure')).toEqual({ requests: 25, inputUnits: 1_200_000, outputTokens: 40_000, webSearches: 3, webFetches: 5, proposals: 5 });
  });
});

describe('the disclosure-research skill', () => {
  it('tells the agent the research rules the tool layer enforces', () => {
    const research = loadSkills(ROOT).find((s) => s.name === 'disclosure-research')!.body;
    expect(research).toContain('one paragraph, table cell, or list item');
    expect(research).toContain('already exists at the same metric and time');
    expect(research).toContain('EFFECTIVE date');
  });
});

describe('assets/vvv.yaml ingestion', () => {
  it('plans the VVV source map of the spec', () => {
    const plan = buildPlan(config);
    expect(plan.batches.map((b) => b.sourceId).sort()).toEqual([
      // The price and DIEM's price: prices.yaml's methods and checks (Phase 3 R2 Task 6b), no CoinGecko or Venice price.
      'adapter:chain.view_sum', // circulating on chain since Phase 3 R3 (no coingecko batch)
      'adapter:price.token', 'adapter:price.token_check',
      'adapter:vvv.burn_history_tokens', 'adapter:vvv.diem_target_supply', 'adapter:vvv.staker_emission_share', 'adapter:vvv.staker_share_from_api',
      'chain_levels', // no DefiLlama (Phase 3 R1): the burn cross-check and revenue_proxy are gone
      `http_json:${VENICE}/diem_stats`, `http_json:${VENICE}/vvv_staking_yield`, `http_json:${VENICE}/vvv_stats`,
    ]);
    expect(plan.flowGroups).toHaveLength(1);
    expect(plan.flowGroups[0].members.map((m) => [m.metricKey, m.unit, m.countFrom?.length])).toEqual([
      ['flow_usd.burn', 'usd', 2], ['flow_tokens.burn', 'tokens', 2], ['flow_usd.burn_programmatic', 'usd', 1],
    ]);
    expect(plan.derived.map((r) => r.metricKey)).toEqual(['usage_index']);
    expect(config.metrics.revenue_run_rate_usd.source).toBeUndefined();
    expect(config.contracts.aerodrome_pool).toBe('0x01784ef301D79e4B2DF3a21ad9a536d4cF09A5Ce');
    expect(config.contracts.buyback_safe).toBe('0x35FB3b67C57849bF57eB24B061EeF0b5e560DC57');
  });

  it('fetches every sourced metric from the real captures with every cross-check in tolerance', async () => {
    const w = world();
    const r = await fetchAsset(w.db, LOADED, NOW, w.deps, { backfillDays: 2 });
    expect(r.sources.filter((s) => s.status !== 'ok').map((s) => [s.sourceId, s.error])).toEqual([]);
    expect(r.anomalies).toEqual([]);
    expect(r.outcome).toBe('ok');

    const value = async (metric: string) => (await listActiveObservations(w.db, 'vvv', metric)).at(-1)!.value;
    expect(await value('price_usd')).toBeCloseTo(26.03, 9); // TWAPs: the cumulative arithmetic, not a stored answer
    expect(await value('diem_price_usd')).toBeCloseTo(1941.6, 6);
    // On chain (Phase 3 R3): the total less the three Venice Safes and the team streams; Venice's own figure (the captured
    // 48.36M, two months older than these balances) stays its check at 2 percent, here 1.4 percent off.
    expect(await value('circulating_supply')).toBeCloseTo(81009270.24659143 - 20_710_447 - 8_709_008 - 1_582_470 - 969_913, 3);
    expect(w.http.calls.filter((c) => /coingecko/.test(c.url))).toEqual([]);
    expect(await value('total_supply')).toBeCloseTo(81009270.24659143, 3);
    expect(await value('staked_supply')).toBeCloseTo(33941208.98799314, 3);
    expect(await value('locked_supply')).toBeCloseTo(8954489.934888212, 3);
    expect(await value('emission_rate_annual')).toBeCloseTo(2_500_000, 2);
    expect(await value('staker_emission_share')).toBeCloseTo(0.9472352918362107, 9);
    expect(await value('diem_supply')).toBeCloseTo(37713.657734473534, 6);
    expect(await value('diem_target_supply')).toBeCloseTo(40_000, 1);
    expect(await value('diem_locked_yield_share')).toBeCloseTo(0.8, 12);
    expect((await listActiveObservations(w.db, 'vvv', 'flow_tokens.burn')).map((o) => o.value)).toEqual([400, 10_000]);
    expect((await listActiveObservations(w.db, 'vvv', 'flow_usd.burn_programmatic')).map((o) => o.value > 0)).toEqual([true, false]);

    const checked = r.sources.flatMap((s) => s.crossChecks).map((c) => c.metricKey).sort();
    expect(checked).toEqual([
      'circulating_supply', 'diem_supply', 'diem_target_supply', 'emission_rate_annual', 'locked_supply', 'price_usd',
      // Venice's own; CoinGecko's total check is gone (Phase 3 R1); VVV's price check (Task 6b). DIEM's price check runs
      // hourly in the writer, never at fetch (Ruling R22: DIEM had none before R2).
      'staked_supply', 'staker_emission_share', 'total_supply',
    ]);
    expect(w.http.calls.filter((c) => /llama\.fi/.test(new URL(c.url).host)).map((c) => c.url)).toEqual([]); // Phase 3 R1
    // Levels, two adapters, token decimals; the prices' run-block and hour-earlier reads (VVV, then DIEM's new calls only).
    // Phase 3 R3: circulating_supply's view_sum is one more multicall (its terms at the run block).
    expect(w.rpc.stats.multicall).toBeLessThanOrEqual(9); // never one call per read
  });

  it("ignores a burn from the wallet product's beacon proxy: no unlisted_sender, noted (RET-240)", async () => {
    const w = world();
    const r = await fetchAsset(w.db, LOADED, NOW, w.deps, { backfillDays: 2 });
    expect(r.anomalies.filter((a) => a.kind === 'unlisted_sender')).toEqual([]);
    const scan = r.sources.find((s) => s.sourceId === BURN_SCAN)!;
    expect(scan.notes.some((n) => n.includes('1 from ignored beacon proxies'))).toBe(true);
    expect((await listActiveObservations(w.db, 'vvv', 'flow_tokens.burn')).map((o) => o.value)).toEqual([400, 10_000]);
  });
});
