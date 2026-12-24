import { holderFlowMetrics } from '../../src/config/incomeStatement.js';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadAsset } from '../../src/config/load.js';
import { loadPersona } from '../../src/config/personas.js';
import { listActiveObservations, listActiveProvenance } from '../../src/db/observations.js';
import { listFlowUsd } from '../../src/db/prices.js';
import type { EventSumSlice } from '../../src/ingest/adapters/eventSum.js';
import type { EventSumParams } from '../../src/ingest/eventsum/params.js';
import { buildPlan } from '../../src/ingest/plan.js';
import { fetchAsset, type FetchDeps } from '../../src/ingest/run.js';
import { sourceTypeOf } from '../../src/report/sourceTypes.js';
import { fakePriceWriter } from '../helpers/chainPrices.js';
import { fakeHttp } from '../helpers/fakeHttp.js';
import { liveEvmCalls, priceRef } from '../helpers/livePrices.js';
import { callKey, fakeRpc } from '../helpers/fakeRpc.js';
import { useTestDb } from '../helpers/db.js';
import { statementShape } from '../helpers/assets.js';
import { fxDay, readmeDay, votemarketWorld, type FxDay, type VoteWorld } from '../helpers/votemarketWorld.js';

const testDb = useTestDb();

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const NOW = new Date('2026-10-08T10:30:00.000Z'); // a Thursday
const BLOCK_SEC = 12;
const GENESIS_TS = NOW.getTime() / 1000 - 110 * 86_400 + 1;
const E18 = 10n ** 18n;
const LATEST_TS = GENESIS_TS + Math.floor((NOW.getTime() / 1000 - GENESIS_TS) / BLOCK_SEC) * BLOCK_SEC;

const { config, prices } = loadAsset(ROOT, 'crv');
/** The fetch's loaded asset: the config and prices.yaml (price_usd reads price.token, Phase 3 R2 Task 6b). */
const LOADED = { config, hash: 'test', prices };
const C = config.contracts;
const VOTE = 'flow_usd.vote_incentives';
const VOTE_SOURCE = config.metrics[VOTE]?.source as { type: string; name: string; params: EventSumParams } | undefined;
/** Votemarket's chains with the given captured claim days, under CRV's own params: `rpcs` by chain id, and the README's prices. */
const votes = (nowIso: string, days: FxDay[] = []): VoteWorld => votemarketWorld({ days, nowIso, params: VOTE_SOURCE!.params });
const ENV = { ORION_ETH_RPC_URL: 'http://eth.test', ORION_ARB_RPC_URL: 'http://arb.test', ORION_BASE_RPC_URL: 'http://base.test' };

/** The Wednesdays from 2026-07-01 to 2026-10-07, at 18:00Z: 98,566 crvUSD each, about the 13-week mean of the live series. */
function wednesdays(): string[] {
  const out: string[] = [];
  for (let d = Date.parse('2026-07-01T18:00:00Z'); d <= Date.parse('2026-10-07T18:00:00Z'); d += 7 * 86_400_000) out.push(new Date(d).toISOString());
  return out;
}
const PAYOUT = 98_566n;
/** circulating_supply on this fixture's total: less veCRV, the Community Fund, the pre-CRV LP vest, the token, the Minter and the Treasury. */
const CIRC = 2_424_321_556n - 841_816_658n - 845_144n - 4_731_149n - 78_040n - 2_188n - 5_731_819n;
const CURVE_CIRC = CIRC + 5_731_819n;

function world() {
  const http = fakeHttp({
    'https://api.coingecko.com/api/v3/coins/markets': [{ id: 'curve-dao-token', symbol: 'crv', current_price: 0.3933, market_cap: 619e6, circulating_supply: 1_574_000_000, total_supply: 2_424_321_556 }],
  });
  // No claim on either chain: every scanned contract answers campaignCount(), so a day is a real 0.
  const quiet = votes(NOW.toISOString());
  const blockAt = (iso: string) => BigInt(Math.ceil((Date.parse(iso) / 1000 - GENESIS_TS) / BLOCK_SEC));
  const rpc = fakeRpc({
    genesisTs: GENESIS_TS,
    blockTimeSec: BLOCK_SEC,
    maxLogRange: 10_000n,
    latest: BigInt(Math.floor((NOW.getTime() / 1000 - GENESIS_TS) / BLOCK_SEC)),
    calls: {
      // price_usd (Phase 3 R2 Task 6b): the TriCRV EMA 0.3933 crvUSD x crvUSD 1.0, checked by the CRV/USD feed (0.3933):
      // the price CoinGecko gave this test before.
      ...liveEvmCalls({ [priceRef('crvUSD')]: { usd: 1 }, [priceRef('CRV')]: { usd: 0.3933 } }, { endTs: LATEST_TS, startTs: LATEST_TS - 3600 }).end,
      // Read live on 2026-10-08 at block 26,146,581.
      [callKey(C.token, 'totalSupply')]: 2_424_321_556n * E18,
      [callKey(C.token, 'decimals')]: 18n,
      [callKey(C.crvusd, 'decimals')]: 18n,
      [callKey(C.ve, 'supply')]: 840_614_647n * E18,
      // circulating_supply's terms (Phase 3 R3, N1b): the balances measured 2026-11-19 (crv-wrappers.md), over this total.
      [callKey(C.token, 'balanceOf', [C.ve])]: 841_816_658n * E18,
      [callKey(C.token, 'balanceOf', [C.community_fund])]: 845_144n * E18,
      [callKey(C.token, 'balanceOf', [C.vest_prelp])]: 4_731_149n * E18,
      [callKey(C.token, 'balanceOf', [C.token])]: 78_040n * E18,
      [callKey(C.token, 'balanceOf', [C.minter])]: 2_188n * E18,
      [callKey(C.token, 'balanceOf', [C.curve_treasury])]: 5_731_819n * E18,
      // Curve's own circulating_supply(): the same total less its list (the first five), the Treasury inside.
      [callKey(C.circ_contract, 'circulating_supply')]: CURVE_CIRC * E18,
      // The liquid lockers (monitor-only), read live 2026-10-09 at block 26153692.
      [callKey(C.ve, 'totalSupply')]: 773_693_863n * E18,
      [callKey(C.ve, 'balanceOf', [C.locker_convex])]: 418_311_184n * E18,
      [callKey(C.ve, 'balanceOf', [C.locker_stakedao])]: 117_574_827n * E18,
      [callKey(C.ve, 'balanceOf', [C.locker_yearn])]: 83_094_985n * E18,
      [`${callKey(C.ve, 'locked', [C.locker_convex])}[0]`]: 423_932_072n * E18,
      [`${callKey(C.ve, 'locked', [C.locker_stakedao])}[0]`]: 119_154_691n * E18,
      [`${callKey(C.ve, 'locked', [C.locker_yearn])}[0]`]: 83_401_058n * E18,
      [callKey(C.token, 'rate')]: 3080982847903985532n,
      [callKey(C.token, 'start_epoch_time')]: 1786573048n,
    },
    logs: wednesdays().map((iso, i) => ({ blockNumber: blockAt(iso), logIndex: 0, txHash: `0x${i.toString(16)}`, from: C.fee_allocator, value: PAYOUT * E18 })),
  });
  const deps: FetchDeps = {
    http, rpcFactory: (_url, chainId) => (chainId === 1 ? rpc : quiet.rpcs.get(chainId)!), env: ENV, sleep: async () => undefined, now: () => NOW,
    // crvUSD's chain price, flat at 0.9993 (the CoinGecko chart this test served before Phase 3 R2).
    priceWriter: fakePriceWriter(() => 0.9993),
  };
  return { db: testDb(), deps, http, rpc };
}

describe('assets/crv.yaml', () => {
  it('loads, validates, and keeps its config hash', () => {
    expect(config).toMatchObject({ id: 'crv', symbol: 'CRV', chain: 'ethereum', ingest: { chain_id: 1, rpc_url_env: 'ORION_ETH_RPC_URL', backfill_days: 100 } });
    expect(holderFlowMetrics(config.income_statement)).toEqual(['flow_usd.fees', VOTE]); // the vote incentives joined in Phase 3 R7
    expect('holder_flows' in config || 'reporting' in config).toBe(false); // retired (Task 11)
    // Every metric has a source, and none is manual: a bootstrap run has nothing to research and the grade can be A.
    expect(Object.entries(config.metrics).filter(([, def]) => def.source === undefined).map(([key]) => key)).toEqual([]);
    // Phase 3 R3 Task 4: circulating on chain, Curve's own list less the Treasury (7 terms), and the N5 check.
    const circ = config.metrics.circulating_supply.source as { type: string; name?: string; params?: { terms?: unknown[] } };
    expect([circ.type, circ.name, circ.params?.terms?.length]).toEqual(['adapter', 'chain.view_sum', 7]);
    expect(config.metrics.circulating_gap_curve).toMatchObject({ monitor_only: true, watch: { outside: [-1.5, 0.5] }, source: { type: 'derived', name: 'level_gap_pct', params: { a: 'circulating_supply', b: 'curve_circulating' } } });
    for (const key of ['dominance_share', 'dominance_share_1y', 'revenue_run_rate_usd']) expect(config.metrics[key], key).toBeUndefined(); // valuation-only: left with the valuation layer (Phase 1)
    // Re-pinned on 2026-10-12: effective_supply renamed total_supply, CoinGecko total_supply cross-check (wrappers: + circulating_supply). A deliberate edit of assets/crv.yaml moves it; update the pin on purpose.
    // Re-pinned 2026-10-17: dominance_share / dominance_share_1y (monitor-only category share).
    // Re-pinned 2026-11-01: the valuation keys (supply_basis, modules, scenario_probabilities, assumptions, agent budgets, review_triggers, peer_set) and the valuation-only metrics (dominance_share*, revenue_run_rate_usd) left (Phase 1).
    // Re-pinned 2026-11-04: income_statement v2 block added beside reporting (Phase 2 Task 2).
    // Re-pinned (Task 11, G4): holder_flows and reporting retired from the parsed config.
    // Re-pinned (Phase 3 R2 Task 1): the production hash (loadAsset) now includes the asset's prices.yaml entries.
    // Re-pinned (Phase 3 R2 Task 6a): price_coingecko_id retired from the transfer_flow members.
    // Re-pinned (Phase 3 R2 Task 6b): price_usd reads price.token with its check; entriesFor reads refs (R11).
    // Re-pinned (Phase 3 R2 Task 6 fix wave, F/R22): no fetch-time price cross-check (its check runs hourly in the writer).
    // Re-pinned (Phase 3 R3 Task 4): circulating_supply on chain (contracts, the new source, the N5 checks); no CoinGecko field loads.
    // Re-pinned (Phase 3 R7 Task 6, RET-372): the vote incentives read Votemarket claims (chain.event_sum) and join the statement as a flow; llama.box out; the hash gains the prices.yaml entries of its price_refs.
    expect(loadAsset(ROOT, 'crv').hash).toBe('51998816b1e024efab086d7c13d0b8e8d4e84b7da3bfcaebc0ae2b6874787179');
  });

  it('v2 block shape: an income_statement with the plan line ids', () => {
    // Income statement v2 (Phase 2 Task 2), beside reporting for one release: the plan's line ids, which the v2 report and
    // the parity map key on. A revenue line a use line passes on with the same name is `<name>_rev` (ruling R8).
    expect(statementShape(config.income_statement)).toEqual({
      category: 'dex',
      scope: 'protocol_share_only',
      window_days: 91,
      revenue: ['fees', 'treasury_rev'],
      cost_of_revenue: ['lp_fees'],
      holders: ['vecrv_fees'],
      protocol: ['treasury'],
      below_line: ['vote_incentives'],
      checks: ['splitter'],
      of: { vecrv_fees: 'fees', treasury: 'treasury_rev' },
    });
  });

  it('flow_usd.vote_incentives is chain.event_sum log_scan with the spec\'s markets', () => {
    // Phase 3 R7 (RET-372): every address, date and list written out, from the plan's measured values.
    const def = config.metrics[VOTE]!;
    expect(def).toMatchObject({ type: 'flow', unit: 'usd', cadence: 'daily', staleness_days: 10, critical: false });
    expect(def.monitor_only ?? false).toBe(false);
    expect(def.cross_checks ?? []).toEqual([]);
    expect(sourceTypeOf(def, config.metrics)).toBe('log_scan');
    const eth = (a: string) => `eip155:1/${a}`;
    expect(def.source).toEqual({
      type: 'adapter',
      name: 'chain.event_sum',
      params: {
        event: 'votemarket_v2_claim',
        markets: [
          { id: 'votemarket_v2_curve_arb', chain_id: 42161, contracts: ['0x8c2c5A295450DDFf4CB360cA73FCCC12243D14D9'], log_range: 1_000_000, since: '2025-02-21' },
          { id: 'votemarket_v2_curve_arb_old', chain_id: 42161, contracts: ['0x5e5C922a5Eeab508486eB906ebE7bDFFB05D81e5'], log_range: 1_000_000, since: '2024-10-30' },
          { id: 'votemarket_v2_curve_base', chain_id: 8453, contracts: ['0x8c2c5A295450DDFf4CB360cA73FCCC12243D14D9'], log_range: 1_000_000, since: '2025-03-17' },
        ],
        exclude_accounts: [{ account: '0x989AEb4d175e16225E39E87d0D97A3360524AD80', reason: expect.stringContaining('vlCVX') }],
        token_map: {
          laposte_factory: '0x96006425Da428E45c282008b00004a00002B345e',
          static: {
            'eip155:42161/0xaf88d065e77c8cc2239327c5edb3a432268e5831': eth('0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'), // USDC
            'eip155:42161/0x11cdb42b0eb46d95f990bedd4695a6e3fa034978': eth('0xd533a949740bb3306d119cc777fa900ba034cd52'), // CRV
            'eip155:8453/0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': eth('0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'), // USDC
            'eip155:8453/0xe5020a6d073a794b6e7f05678707de47986fb0b6': eth('0xcacd6fd266af91b8aed52accc382b4e165586e29'), // frxUSD
          },
        },
        price_refs: [
          eth('0xd533a949740bb3306d119cc777fa900ba034cd52'), // CRV
          eth('0x4e3fbd56cd56c3e72c1403e103b45db9da5b9d2b'), // CVX
          eth('0xf939e0a03fb07f59a73314e73794be0e57ac1b4e'), // crvUSD
          eth('0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'), // USDC
          eth('0xdac17f958d2ee523a2206206994597c13d831ec7'), // USDT
          eth('0x865377367054516e17014ccded1e7d814edc9ce4'), // DOLA
          eth('0x04acaf8d2865c0714f79da09645c13fd2888977f'), // WFRAX
          eth('0x01791f726b4103694969820be083196cc7c045ff'), // YB
          eth('0xdbdb4d16eda451d0503b854cf79d55697f90c8df'), // ALCX
          eth('0xb1c2db5d6ca03fce73dbd304d320bf76c55ae1b1'), // USG
          eth('0xcacd6fd266af91b8aed52accc382b4e165586e29'), // frxUSD
          eth('0x73968b9a57c6e53d41345fd57a6e6ae27d6cdb2f'), // SDT
          eth('0x2a8e1e676ec238d8a992307b495b45b3feaa5e86'), // OUSD
        ],
        known_unpriced: [
          eth('0x501ebf66d76a96d4fb26ccead42957653e16b8b8'), // evaUSDT
          eth('0x741bd193b6b40f8703d2e116fd1965421f290f58'), // evaUSDC
          eth('0xf4c13d631450de6b12a19829e37c8e2826891dc4'), // avUSD
          eth('0x419905009e4656fdc02418c7df35b1e61ed5f726'), // RSUP
          eth('0x1cfa5641c01406ab8ac350ded7d735ec41298372'), // CJPY
          eth('0x8207c1ffc5b6804f6024322ccf34f29c3541ae26'), // OGN
          eth('0x856c4efb76c1d1ae02e20ceb03a2a6a08b0b8dc3'), // OETH
          eth('0x056b269eb1f75477a8666ae8c7fe01b64dd55ecc'), // USD3
          eth('0x365accfca291e7d3914637abf1f7635db165bb09'), // FXN
          eth('0x090185f2135308bad17527004364ebcc2d37e5f6'), // SPELL
        ],
        holder_check: { chain_id: 1, voting_escrow: '0x5f3b5DfEb7B28CDbD7FAba78963EE202a494e2A2' },
      },
    });
    // The two that `contracts` names too: the same addresses.
    expect(VOTE_SOURCE!.params.holder_check!.voting_escrow).toBe(C.ve);
    expect(VOTE_SOURCE!.params.exclude_accounts[0]!.account).toBe(C.locker_convex);
  });

  it('plans the source map of the spec: one transfer scan, a constant, two adapters, the vote-incentive claims', () => {
    const plan = buildPlan(config);
    expect(plan.batches.map((b) => [b.sourceId, b.requests.map((r) => `${r.role}:${r.metricKey}`)])).toEqual([
      ['adapter:price.token', ['primary:price_usd']],
      // No price.token_check cross-check (Ruling R22): the check runs hourly in the price writer (ORION WATCH).
      [
        'chain_levels',
        [
          'primary:total_supply', 'primary:curve_circulating', 'primary:staked_supply', 'primary:locked_supply', 'primary:ve_power_total',
          'primary:ve_power.convex', 'primary:ve_power.stakedao', 'primary:ve_power.yearn',
          'primary:ve_locked.convex', 'primary:ve_locked.stakedao', 'primary:ve_locked.yearn',
        ],
      ],
      ['adapter:chain.view_sum', ['primary:circulating_supply']], // on chain since Phase 3 R3 (no coingecko batch)
      ['constant', ['primary:staker_emission_share']],
      ['adapter:crv.emission_rate_annual', ['primary:emission_rate_annual']],
      ['adapter:chain.event_sum', [`primary:${VOTE}`]], // Phase 3 R7: was llama.box, with its cross-check
    ]);
    // The holder flow, then the report-only income lines: Curve's 10 percent (Treasury) and every fee into the FeeAllocator.
    expect(plan.flowGroups.map((g) => g.members.map((m) => [m.metricKey, m.unit]))).toEqual([[['flow_usd.fees', 'usd']], [['flow_usd.curve_treasury', 'usd']], [['flow_usd.protocol_revenue', 'usd']]]);
    expect(plan.derived.map((d) => d.metricKey)).toEqual(['circulating_gap_curve']); // the N5 check (Phase 3 R3)
    expect(plan.needsRpc).toBe(true);
  });

  it('fetches every metric from canned sources, with no cross-check and no HTTP call', async () => {
    const w = world();
    const r = await fetchAsset(w.db, LOADED, NOW, w.deps);
    expect(r.sources.filter((s) => s.status !== 'ok').map((s) => [s.sourceId, s.error, s.notes])).toEqual([]);
    expect(r.anomalies).toEqual([]);
    expect(r.outcome).toBe('ok');
    const rows = async (metric: string) => await listActiveObservations(w.db, 'crv', metric);
    const value = async (metric: string) => (await rows(metric)).filter((o) => o.observedAt <= NOW.toISOString()).at(-1)!.value;
    expect(await value('price_usd')).toBe(0.3933);
    expect(await value('total_supply')).toBe(2_424_321_556);
    expect(await value('staked_supply')).toBe(840_614_647);
    expect(await value('locked_supply')).toBe(840_614_647);
    // On chain (Phase 3 R3): Curve's list less the Treasury; the N5 check: the gap to Curve's own figure, the Treasury's -0.36%.
    expect(await value('circulating_supply')).toBe(Number(CIRC));
    expect(await value('curve_circulating')).toBe(Number(CURVE_CIRC));
    expect(await value('circulating_gap_curve')).toBeCloseTo((Number(CIRC) / Number(CURVE_CIRC) - 1) * 100, 9);
    expect(await value('circulating_gap_curve')).toBeCloseTo(-0.363, 3);
    expect(r.watch).toEqual([]); // inside [-1.5, 0.5]
    expect(await value('staker_emission_share')).toBe(0);
    expect((await rows('emission_rate_annual')).map((o) => [o.observedAt > NOW.toISOString(), Math.round(o.value)])).toEqual([[false, 97_161_875], [true, 81_703_072]]);
    expect((await rows('emission_rate_annual'))[1].observedAt).toBe('2027-08-12T22:17:28.000Z');
    // The first routine run reads the OLDEST 7 days of the 100-day window (max_scan_days): the newest days come only with an
    // explicit backfill, or a week a night (Phase 3 R7; what the report shows meanwhile: tests/report/crvVoteIncentives.test.ts).
    expect((await rows(VOTE)).map((o) => [o.observedAt.slice(0, 10), o.value])).toEqual(
      ['2026-07-01', '2026-07-02', '2026-07-03', '2026-07-04', '2026-07-05', '2026-07-06', '2026-07-07'].map((d) => [d, 0]),
    );
    // The lockers' veCRV, monitor-only: Yearn 10.74 percent of voting power, 9.92 percent of the CRV locked.
    expect(await value('ve_power.yearn') / await value('ve_power_total')).toBeCloseTo(0.1074, 4);
    expect(await value('ve_locked.yearn') / await value('locked_supply')).toBeCloseTo(0.0992, 4);
    const locked: number[] = [];
    for (const k of ['convex', 'stakedao', 'yearn']) locked.push(Math.round(await value(`ve_locked.${k}`)));
    expect(locked).toEqual([423_932_072, 119_154_691, 83_401_058]);

    // The 100-day backfill: every day stored, weekly payouts and zero days between.
    const fees = await rows('flow_usd.fees');
    expect(fees).toHaveLength(100);
    expect(fees.filter((o) => o.value > 0).length).toBe(15); // the Wednesdays 2026-07-01 to 2026-10-07, all inside the 100 days
    expect(fees.filter((o) => o.value > 0).every((o) => new Date(o.observedAt).getUTCDay() === 4)).toBe(true); // a day's row is stamped at its end
    expect(await rows('revenue_run_rate_usd')).toEqual([]); // no derived run rate any more (it fed only the valuation)

    const checked = r.sources.flatMap((s) => s.crossChecks);
    expect(checked).toEqual([]); // no price cross-check (R22), no llama.box one (Phase 3 R7)
    expect(w.http.calls.map((c) => c.url)).toEqual([]); // CRV reads chains only since Phase 3 R7
    expect(w.rpc.stats.logRanges).toHaveLength(300); // three scans (fees, protocol revenue, treasury), 100 days each: the scanner commits a day at a time; a mainnet day (7,200 blocks) fits one call
    expect(w.rpc.stats.logRanges.every(([a, b]) => b - a + 1n <= 10_000n)).toBe(true);
  });

  it('a failed monitor-only locker read fails chain_levels but still writes its other readings', async () => {
    const w = world();
    const failing = { ...w.deps, rpcFactory: () => ({ ...w.rpc, multicall: async (calls: Parameters<typeof w.rpc.multicall>[0], b: bigint) => {
      const out = await w.rpc.multicall(calls, b);
      return out.map((r, i) => (calls[i].functionName === 'locked' || calls[i].functionName === 'balanceOf' ? { ok: false as const, error: 'execution reverted' } : r));
    } }) };
    const r = await fetchAsset(w.db, LOADED, NOW, failing);
    const chain = r.sources.find((s) => s.sourceId === 'chain_levels')!;
    // A failed reading marks its source failed (the existing rule), but the source's other readings are still written.
    expect(chain.status).toBe('failed');
    expect(chain.error!.split('; ').map((e) => e.split(':')[0])).toEqual([
      've_power.convex', 've_power.stakedao', 've_power.yearn', 've_locked.convex', 've_locked.stakedao', 've_locked.yearn',
    ]);
    expect(await listActiveObservations(w.db, 'crv', 've_power.yearn')).toEqual([]);
    expect(await listActiveObservations(w.db, 'crv', 'staked_supply')).toHaveLength(1);
  });

  it('a failed vote-incentive read fails only its own source and raises nothing (not critical, as llama.box was not)', async () => {
    const w = world();
    const r = await fetchAsset(w.db, LOADED, NOW, { ...w.deps, env: { ...ENV, ORION_ARB_RPC_URL: undefined } });
    expect(r.sources.filter((s) => s.status !== 'ok').map((s) => s.sourceId)).toEqual(['adapter:chain.event_sum']);
    expect(r.sources.find((s) => s.sourceId === 'adapter:chain.event_sum')!.error).toContain('ORION_ARB_RPC_URL is not set');
    expect([r.outcome, r.anomalies]).toEqual(['partial', []]);
    expect(await listActiveObservations(w.db, 'crv', VOTE)).toEqual([]);
    expect(await listActiveObservations(w.db, 'crv', 'flow_usd.fees')).toHaveLength(100);
  });

  it('refuses to run without the Ethereum RPC URL', async () => {
    const w = world();
    await expect(fetchAsset(w.db, { config, hash: 'test' }, NOW, { ...w.deps, env: {} })).rejects.toMatchObject({ code: 'missing_rpc_url' });
  });
});

/** CRV's own vote-incentive config through fetchAsset and the series writer into Postgres, on the captured claim days. */
describe('flow_usd.vote_incentives: the real config, stored and read back (Phase 3 R7)', () => {
  const fetchVotes = async (nowIso: string, backfillDays: number, days: FxDay[]) => {
    const w = votes(nowIso, days);
    const now = new Date(nowIso);
    const deps: FetchDeps = {
      http: fakeHttp({}), rpcFactory: (_url, chainId) => w.rpcs.get(chainId)!, env: ENV, sleep: async () => undefined, now: () => now, priceWriter: fakePriceWriter(w.price),
    };
    const r = await fetchAsset(testDb(), LOADED, now, deps, { metrics: [VOTE], backfillDays });
    const rows = await listActiveProvenance(testDb(), 'crv', [VOTE]);
    const values = new Map((await listActiveObservations(testDb(), 'crv', VOTE)).map((o) => [o.observedAt.slice(0, 10), o.value]));
    return { r, rows, values, stored: (stamp: string) => rows.find((x) => x.observedAt.startsWith(stamp))!.coverage as unknown as EventSumSlice };
  };

  it('2026-12-17 on Arbitrum: the README\'s dollars, Convex left out, the tail listed', async () => {
    const { r, rows, values, stored } = await fetchVotes('2026-12-19T03:00:00.000Z', 2, [fxDay('arb-2026-12-17.json'), fxDay('arb-2026-12-18.json')]);
    expect(r.sources.map((s) => [s.sourceId, s.status, s.error])).toEqual([['adapter:chain.event_sum', 'ok', null]]);
    expect(r.anomalies).toEqual([]); // every reward token of the day is in price_refs or known_unpriced
    // A day's row is stamped at its end. The writer's window starts on 12-17, so the revision day 12-16 is read, not stored.
    expect([...values.keys()]).toEqual(['2026-12-18', '2026-12-19']);
    expect(Math.abs(values.get('2026-12-18')! - readmeDay('arb-2026-12-17.json').usd.net)).toBeLessThan(0.1);
    expect(Math.abs(values.get('2026-12-19')! - readmeDay('arb-2026-12-18.json').usd.net)).toBeLessThan(0.1);
    expect(rows.map((x) => [x.method, x.sourceType])).toEqual([1, 2].map(() => ['measured', 'log_scan']));
    // The row the fetch really stores is the one the report labels onchain_usd, at its stored dollars.
    const usd = [...(await listFlowUsd(testDb(), 'crv')).values()];
    expect(usd.map((u) => u.basis)).toEqual(['onchain_usd', 'onchain_usd']);
    expect(usd.map((u) => u.usd).sort()).toEqual([...values.values()].sort());

    const c = stored('2026-12-18');
    expect(Object.fromEntries(Object.entries(c.markets).map(([id, m]) => [id, m.logs]))).toEqual({ votemarket_v2_curve_arb: 169, votemarket_v2_curve_arb_old: 0, votemarket_v2_curve_base: 0 });
    expect(Object.values(c.byRef).reduce((a, x) => a + x.usd, 0)).toBeCloseTo(values.get('2026-12-18')!, 6);
    expect(c.byRef['eip155:1/0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48']).toMatchObject({ raw: '19655543467', claims: 47 }); // USDC
    expect(Object.keys(c.excluded)).toEqual([C.locker_convex.toLowerCase()]);
    expect(Math.abs(c.excluded[C.locker_convex.toLowerCase()]!.usd - readmeDay('arb-2026-12-17.json').usd.convex)).toBeLessThan(0.1);
    expect(Object.values(c.unpriced).every((u) => u.known)).toBe(true);
    expect(Object.keys(c.unpriced)).toContain('eip155:1/0x056b269eb1f75477a8666ae8c7fe01b64dd55ecc'); // USD3
    expect([c.nonHolder, c.overBudget]).toEqual([[], []]);
  });

  it('2026-07-16 on both Arbitrum contracts and Base: one row, each market\'s claims in its own entry', async () => {
    const { r, values, stored } = await fetchVotes('2026-07-17T03:00:00.000Z', 1, [fxDay('old-5e5c-sample.json'), fxDay('base-2026-07-16.json')]);
    expect(r.anomalies).toEqual([]); // SPELL is known_unpriced
    const want = readmeDay('old-5e5c-sample.json').usd.net + readmeDay('base-2026-07-16.json').usd.net;
    expect(Math.abs(values.get('2026-07-17')! - want)).toBeLessThan(0.2);
    const c = stored('2026-07-17');
    expect(Object.fromEntries(Object.entries(c.markets).map(([id, m]) => [id, m.logs]))).toEqual({ votemarket_v2_curve_arb: 164, votemarket_v2_curve_arb_old: 3, votemarket_v2_curve_base: 6 });
    expect(c.unpriced['eip155:1/0x090185f2135308bad17527004364ebcc2d37e5f6']).toMatchObject({ claims: 4, known: true }); // SPELL
  });
});

describe('the CRV persona', () => {
  it('is the DEX analyst, which knows that vote incentives are not revenue', () => {
    const persona = loadPersona(ROOT, 'onchain-dex-analyst');
    expect(persona.body).toContain('Vote incentives are not revenue');
    expect(/^[\x00-\x7F]*$/.test(persona.body)).toBe(true);
  });
});
