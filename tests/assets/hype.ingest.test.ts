import { readFileSync } from 'node:fs';
import { holderFlowMetrics } from '../../src/config/incomeStatement.js';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadAsset } from '../../src/config/load.js';
import { listPersonaNames, loadPersona, skillsFor } from '../../src/config/personas.js';
import { insertObservation, listActiveObservations } from '../../src/db/observations.js';
import { testProvenance } from '../helpers/provenance.js';
import { buildPlan } from '../../src/ingest/plan.js';
import { fetchAsset, type FetchDeps } from '../../src/ingest/run.js';
import { fakeHttp } from '../helpers/fakeHttp.js';
import { fakeRpc } from '../helpers/fakeRpc.js';
import { ETH_USDC_FEED, feedCalls } from '../helpers/livePrices.js';
import { useTestDb } from '../helpers/db.js';
import { fakePriceWriter } from '../helpers/chainPrices.js';
import { statementShape } from '../helpers/assets.js';

const testDb = useTestDb();

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const NOW = new Date('2026-09-24T12:00:00.000Z');
const INFO = 'https://api.hyperliquid.xyz/info';
// DefiLlama's coins price: no longer read (Phase 3 R1); the fetch test asserts no call to it.
const LLAMA_PRICE = 'https://coins.llama.fi/prices/current/hyperliquid:0x0d01dc56dcaaca66ad901c959b4011ec';
const recorded = (name: string): unknown => JSON.parse(readFileSync(`${ROOT}/tests/fixtures/hype/${name}.json`, 'utf8')) as unknown;

const { config, prices } = loadAsset(ROOT, 'hype');
/** The fetch's loaded asset: the config and prices.yaml (price_usd reads price.token, Phase 3 R2 Task 6b). */
const LOADED = { config, hash: 'test', prices };

const SYS = '0x5000000000000000000000000000000000000000';
const AF = '0xfefefefefefefefefefefefefefefefefefefefe';
const TREASURY = '0x8536a52900b5e7b23b08d6dcc50fd5689b5e270c';
const send = (iso: string, user: string, destination: string, amount: string, token = 'USDC') => ({ time: Date.parse(iso), hash: '0x', delta: { type: 'send', user, destination, token, amount, usdcValue: amount, fee: '0.0', nativeTokenFee: '0.0', nonce: null, feeToken: '' } });
const INTEREST_LEDGER = [
  send('2026-08-27T18:34:04.307Z', TREASURY, SYS, '1.0'),
  send('2026-10-02T17:05:38.677Z', TREASURY, SYS, '1.0'),
  send('2026-10-03T00:00:00.106Z', SYS, AF, '2.0'),
  send('2026-10-03T02:43:10.017Z', TREASURY, SYS, '14580777.2100000009'),
  send('2026-10-03T11:46:32.531Z', '0x20e6648f8c6c4c62b32be4ac373b79cae190b601', SYS, '1.0', 'LIQD'),
  send('2026-10-04T00:00:00.002Z', SYS, AF, '14580774.6853202805'),
];

/** The fund's buy fills the info API still serves: from 2026-09-14 (its memory), two buys a day on @107 (10 and 20 HYPE at 50). */
const FILLS_FROM = Date.parse('2026-09-14T00:00:00Z');
const DAY = 86_400_000;
/** HYPE's hourly chain price in this world (hyperliquid:spot/@107, Phase 3 R2), which the fund's inflow and the burns are priced at. */
const HYPE_REF = 'hyperliquid:spot/@107';
const HOURLY = 50;

function world(now: Date = NOW) {
  const fixtures: Record<string, unknown> = { spotMetaAndAssetCtxs: recorded('spotMetaAndAssetCtxs'), validatorSummaries: recorded('validatorSummaries') };
  for (const name of ['assistance_fund', 'zero', 'dead']) fixtures[`spotClearinghouseState:${config.contracts[name]}`] = recorded(`spotClearinghouseState-${config.contracts[name]}`);
  // circulating_supply's two genesis wallets (Phase 3 R3, N1g), as measured 2026-11-20 (hype-pump.md): nearly all staked.
  const wallet = (name: string, spot: string, delegated: string) => {
    fixtures[`spotClearinghouseState:${config.contracts[name]}`] = { balances: [{ coin: 'HYPE', token: 150, total: spot, hold: '0.0', entryNtl: '0.0' }] };
    fixtures[`delegatorSummary:${config.contracts[name]}`] = { delegated, undelegated: '0.0', totalPendingWithdrawal: '0.0', nPendingWithdrawals: 0 };
  };
  wallet('hyper_foundation', '0.00000044', '60642286.11');
  wallet('community_grants', '105001.0', '2874877.37');
  const http = fakeHttp({
    'https://api.coingecko.com/api/v3/coins/markets': [{ id: 'hyperliquid', symbol: 'hype', current_price: 92.36, market_cap: 20545976252, circulating_supply: 222445714.07414138, total_supply: 955307079.4341414 }],
    // The info API answers by request type (and, for a clearinghouse state, by address); recorded 2026-09-24 and 2026-10-02.
    [INFO]: (_url: string, body?: unknown) => {
      const { type, user, startTime } = body as { type: string; user?: string; startTime?: number };
      // price_usd (Phase 3 R2 Task 6b): spot @107's mid (the price CoinGecko gave this test), its check the perp's.
      if (type === 'allMids') return { '@107': '92.36', HYPE: '92.41', BTC: '1' };
      // The fund's fills (Phase 3 R5): two buys a day on @107 (10 and 20 HYPE at 50), plus a sell and another pair, which do
      // not count, in [startTime, endTime] and before now. The API keeps about two weeks, so days before 2026-09-14 have none.
      if (type === 'userFillsByTime') {
        const { endTime } = body as { endTime: number };
        const out: Record<string, unknown>[] = [];
        for (let d = FILLS_FROM; d < now.getTime(); d += DAY) {
          for (const [i, f] of ([['@107', 'B', '50', '10'], ['@107', 'B', '50', '20'], ['@107', 'A', '50', '99'], ['@1', 'B', '1', '99']] as const).entries()) {
            const time = d + (i + 1) * 1000;
            if (time >= startTime! && time <= endTime && time < now.getTime()) out.push({ coin: f[0], side: f[1], px: f[2], sz: f[3], time });
          }
        }
        return out;
      }
      // The system interest address's ledger, as read on 2026-10-12: the treasury's 1 USDC tests, the first period's due
      // day (2026-10-03, 2 USDC on hand), the treasury's funding that afternoon, and the payment to the fund on 10-04.
      if (type === 'userNonFundingLedgerUpdates') return structuredClone(INTEREST_LEDGER).filter((e) => e.time >= startTime!);
      const reply = fixtures[user === undefined ? type : `${type}:${user}`];
      if (reply === undefined) throw new Error(`no fixture for ${type} ${user ?? ''}`);
      return structuredClone(reply);
    },
  });
  // HYPE reads no chain of its own: only the price's Ethereum USDC/USD feed (at 1.0), at the Ethereum head (Ruling R5).
  const eth = fakeRpc({ genesisTs: now.getTime() / 1000 - 12_000_000, latest: 1_000_000n, blockTimeSec: 12, calls: feedCalls(ETH_USDC_FEED, 1, Math.floor(now.getTime() / 1000) - 60) });
  const deps: FetchDeps = {
    http, rpcFactory: (_url, chainId) => { if (chainId !== 1) throw new Error('HYPE reads no chain'); return eth; }, env: { ORION_ETH_RPC_URL: 'http://eth.test' },
    // HYPE's hourly prices (the inflow's and the burns' pricing), as the price writer would ensure them.
    priceWriter: fakePriceWriter((ref) => (ref === HYPE_REF ? HOURLY : null)),
    sleep: async () => undefined, now: () => now,
  };
  return { db: testDb(), deps, http };
}

describe('assets/hype.yaml', () => {
  it('loads, validates, and keeps its config hash', () => {
    expect(config).toMatchObject({ id: 'hype', symbol: 'HYPE' });
    expect(config.chain).toBeUndefined();
    expect(config.ingest).toBeUndefined();
    // Phase 3 R5: the fund's fee inflow (trading, af_buyback) and the burned fees (burned_fees_paid), both first party.
    expect(holderFlowMetrics(config.income_statement)).toEqual(['flow_usd.af_fee_inflow', 'flow_usd.hype_burned']);
    // No HYPE metric reads DefiLlama any more (Phase 3 R5); only external_ids.defillama is left.
    expect(Object.values(config.metrics).filter((def) => def.source?.type === 'defillama')).toEqual([]);
    expect('holder_flows' in config || 'reporting' in config).toBe(false); // retired (Task 11)
    // One manual metric: the staker share, 1.0 by construction, which the bootstrap researches and the user confirms.
    expect(Object.entries(config.metrics).filter(([, def]) => def.source === undefined).map(([key]) => key)).toEqual(['staker_emission_share']);
    // Phase 3 R3 Task 4: circulating from Hyperliquid's own figure less the two genesis wallets (2 terms).
    const circ = config.metrics.circulating_supply.source as { type: string; name?: string; params?: { subtract?: unknown[] } };
    expect([circ.type, circ.name, circ.params?.subtract]).toEqual(['adapter', 'hype.circulating_supply', ['hyper_foundation', 'community_grants']]);
    for (const key of ['dominance_share', 'dominance_share_1y', 'revenue_run_rate_usd']) expect(config.metrics[key], key).toBeUndefined(); // valuation-only: left with the valuation layer (Phase 1)
    // Re-pinned on 2026-10-12: effective_supply renamed total_supply, CoinGecko total_supply cross-check (wrappers: + circulating_supply); then revenue streams (trading + the USDC reserve yield). A deliberate edit of assets/hype.yaml moves it; update the pin on purpose.
    // Re-pinned 2026-10-17: dominance_share / dominance_share_1y (monitor-only category share).
    // Re-pinned 2026-10-26: window 90 -> 91 days on every asset (Mike).
    // Re-pinned 2026-11-01: the valuation keys (supply_basis, modules, scenario_probabilities, assumptions, agent budgets, review_triggers, peer_set) and the valuation-only metrics (dominance_share*, revenue_run_rate_usd) left (Phase 1).
    // Re-pinned 2026-11-04: income_statement v2 block added beside reporting (Phase 2 Task 2).
    // Re-pinned (Task 11, G4): holder_flows and reporting retired from the parsed config.
    // Re-pinned (Phase 3 R2 Task 1): the production hash (loadAsset) now includes the asset's prices.yaml entries.
    // Re-pinned (Phase 3 R2 Task 6b): price_usd reads price.token with its prices.yaml check; entriesFor reads refs (R11).
    // Re-pinned (Phase 3 R2 Task 6 fix wave, F/R22): no fetch-time price cross-check (its check runs hourly in the writer).
    // Re-pinned (Phase 3 R3 Task 4): circulating_supply on chain (contracts, the new source, the N5 checks); no CoinGecko field loads.
    // Re-pinned (Phase 3 R5 Task 5): revenue first party (af_hype_balance, hype_supply_gross, af_fee_buys, af_fee_inflow,
    // hype_burned), the DefiLlama series and af_buys_direct retired, the income statement rewritten (history_start, burned
    // fees, HLP 1 percent, the two_path check).
    expect(loadAsset(ROOT, 'hype').hash).toBe('adfd4ee9cfb82e55d204c86eb133a6b09d5a91b54e79f727d0ab2344a7b9cb5c');
  });

  it('v2 block shape: an income_statement with the plan line ids', () => {
    // Income statement v2 (Phase 2 Task 2), beside reporting for one release: the plan's line ids, which the v2 report and
    // the parity map key on. A revenue line a use line passes on with the same name is `<name>_rev` (ruling R8).
    expect(statementShape(config.income_statement)).toEqual({
      category: 'perp_dex',
      scope: 'protocol_share_only',
      window_days: 91,
      revenue: ['trading', 'burned_fees', 'reserve_yield'],
      cost_of_revenue: ['hlp', 'builders', 'deployers', 'referrers'],
      holders: ['af_buyback', 'burned_fees_paid', 'reserve_yield_paid'],
      remainder: 'protocol',
      checks: ['af_fee_two_path'],
      of: { hlp: 'trading', af_buyback: 'trading', burned_fees_paid: 'burned_fees', reserve_yield_paid: 'reserve_yield' },
    });
    // Phase 3 R5 (spec §5): trading is the fund's inflow / 0.99; HLP takes 1 percent of it, the fund 99.
    const is = config.income_statement!;
    expect(is.history_start).toBe('2026-09-29');
    expect(is.revenue.find((r) => r.id === 'trading')).toMatchObject({ derived: { from: 'flow_usd.af_fee_inflow', share: 0.99 }, settlement: 'daily', started: '2026-09-29' });
    expect(is.revenue.find((r) => r.id === 'burned_fees')).toMatchObject({ metric: 'flow_usd.hype_burned', settlement: 'daily', started: '2026-10-03' });
    expect(is.cost_of_revenue!.find((l) => l.id === 'hlp')).toMatchObject({ to: 'lps', of: 'trading', share: 0.01 });
    expect(is.holders!.find((l) => l.id === 'af_buyback')).toMatchObject({ of: 'trading', share: 0.99, bucket: 'burn', haircut: 0 });
    expect(is.checks).toEqual([{ id: 'af_fee_two_path', type: 'two_path', a: 'flow_usd.af_fee_buys', b: 'flow_usd.af_fee_inflow', window_days: 7, tolerance_pct: 10 }]);
  });

  it('plans the source map of the spec: no chain, every source an adapter (no DefiLlama batch since Phase 3 R5), no derived level', () => {
    const plan = buildPlan(config);
    expect(plan.batches.map((b) => [b.sourceId, b.requests.map((r) => `${r.role}:${r.metricKey}`)])).toEqual([
      ['adapter:price.token', ['primary:price_usd']],
      // No price.token_check cross-check (Ruling R22): the check runs hourly in the price writer (ORION WATCH).
      ['adapter:hype.total_supply', ['primary:total_supply']],
      ['adapter:hype.circulating_supply', ['primary:circulating_supply']], // first party since Phase 3 R3 (no coingecko batch)
      ['adapter:hype.staked_supply', ['primary:staked_supply']],
      ['adapter:hype.emission_rate_annual', ['primary:emission_rate_annual']],
      // Phase 3 R5: the first-party revenue reads replace the DefiLlama series and af_buys_direct.
      ['adapter:hype.spot_balance', ['primary:af_hype_balance']],
      ['adapter:hype.gross_supply', ['primary:hype_supply_gross']],
      ['adapter:hype.fund_fee_buys_daily', ['primary:flow_usd.af_fee_buys']],
      ['adapter:hype.fund_fee_inflow_daily', ['primary:flow_usd.af_fee_inflow']],
      ['adapter:hype.supply_burn_daily', ['primary:flow_usd.hype_burned']],
      ['adapter:hype.reserve_yield_payments', ['primary:flow_usd.reserve_yield']],
    ]);
    expect(plan.flowGroups).toEqual([]);
    expect(plan.derived).toEqual([]);
    expect(plan.needsRpc).toBe(false);
  });

  it('fetches every sourced metric from canned responses with the price cross-check in tolerance', async () => {
    const w = world();
    // Two earlier nightly gross-supply readings (hype.gross_supply's rows): 2,000 and 1,000 HYPE above the recorded reply's
    // total, so 1,000 HYPE burn on 09-22 and 1,000 more over the 36 h to the live read (two thirds of it on 09-23).
    const GROSS = 998_891_801.4858174324;
    for (const [at, over] of [['2026-09-22T00:00:00.000Z', 2000], ['2026-09-23T00:00:00.000Z', 1000]] as const) {
      await insertObservation(w.db, { provenance: testProvenance('api'), assetId: 'hype', metricKey: 'hype_supply_gross', observedAt: at, value: GROSS + over, sourceDetail: `spotMetaAndAssetCtxs @107: total ${GROSS + over}`, fetchedAt: at });
    }
    const r = await fetchAsset(w.db, LOADED, NOW, w.deps);
    expect(r.sources.filter((s) => s.status !== 'ok').map((s) => [s.sourceId, s.error, s.notes])).toEqual([]);
    expect(r.anomalies).toEqual([]);
    expect(r.outcome).toBe('ok');
    const value = async (metric: string) => (await listActiveObservations(w.db, 'hype', metric)).at(-1)!.value;
    expect(await value('price_usd')).toBe(92.36);
    // Hyperliquid's own figure in the recorded reply (@107's circulatingSupply) less the two genesis wallets (Phase 3 R3).
    expect(await value('circulating_supply')).toBeCloseTo(298_644_001.7157304883 - 60_642_286.11000044 - 2_979_878.37, 3);
    expect(w.http.calls.filter((c) => /coingecko/.test(c.url))).toEqual([]);
    expect(await value('total_supply')).toBeGreaterThan(950e6);
    expect(await value('total_supply')).toBeLessThan(953e6);
    expect(await value('staked_supply')).toBeGreaterThan(430e6);
    expect(await value('staked_supply')).toBeLessThan(450e6);
    expect(await value('emission_rate_annual')).toBeGreaterThan(9.8e6);
    expect(await value('emission_rate_annual')).toBeLessThan(10.1e6);
    expect(await listActiveObservations(w.db, 'hype', 'staker_emission_share')).toEqual([]);
    // No derived run rate any more (it fed only the valuation).
    expect(await listActiveObservations(w.db, 'hype', 'revenue_run_rate_usd')).toEqual([]);
    const checked = r.sources.flatMap((s) => s.crossChecks);
    // CoinGecko's total and DefiLlama's price checks are gone (Phase 3 R1); the price's prices.yaml check (the perp) runs
    // hourly in the writer, never at fetch (Ruling R22).
    expect(checked.map((c) => [c.metricKey, c.ok])).toEqual([]);
    expect(w.http.calls.filter((c) => c.url === LLAMA_PRICE).map((c) => c.url)).toEqual([]); // Phase 3 R1
    // No HYPE metric reads DefiLlama (Phase 3 R5): no llama.fi call at all.
    expect(w.http.calls.filter((c) => /llama\.fi/.test(c.url))).toEqual([]);
    // The spot meta, one clearinghouse state per subtracted address, the validators once (the stake and emission adapters
    // share the cached reply), allMids once (price.token's read, Task 6b; no fetch-time check since R22), and Phase 3 R3's
    // clearinghouse state + delegator summary per genesis wallet. Phase 3 R5: the fund's balance shares the cached
    // clearinghouse state, the gross supply the meta; the fee buys and the inflow share one fills read (the run's cache) and
    // each read the ledger (the reserve yield's ledger read starts elsewhere).
    const posts = w.http.calls.filter((c) => c.url === INFO).map((c) => (c.body as { type: string }).type);
    expect(posts.sort()).toEqual([
      'allMids', 'delegatorSummary', 'delegatorSummary', 'spotClearinghouseState', 'spotClearinghouseState', 'spotClearinghouseState', 'spotClearinghouseState',
      'spotClearinghouseState', 'spotMetaAndAssetCtxs', 'userFillsByTime', 'userNonFundingLedgerUpdates', 'userNonFundingLedgerUpdates', 'validatorSummaries',
    ]);
    // The reserve yield's first period (2026-08-26 .. 09-24) is not over on 09-24: nothing stored, nothing due.
    expect(await listActiveObservations(w.db, 'hype', 'flow_usd.reserve_yield')).toEqual([]);
    const rows = async (metric: string) => (await listActiveObservations(w.db, 'hype', metric)).map((o) => [o.observedAt, o.periodDays, o.value]);
    // The raw-state levels, stored at read time: the fund's HYPE (the recorded reply) and the gross supply (the meta's total).
    expect(await rows('af_hype_balance')).toEqual([[NOW.toISOString(), null, 47_632_360.54473923]]);
    expect((await rows('hype_supply_gross')).at(-1)).toEqual([NOW.toISOString(), null, GROSS]);
    // Fee buys: 1,500 USD a day (30 HYPE at 50; the sell and the other pair are left out) from 2026-09-15 to the last complete
    // day. 09-14 is the day the API's memory cuts into (ruling R3) and no stored history covers it, so it is not written, nor
    // are the days before it (never zero). No reserve payment before NOW: nothing netted. A daily row is stamped at its day's end.
    const DAYS = ['2026-09-16', '2026-09-17', '2026-09-18', '2026-09-19', '2026-09-20', '2026-09-21', '2026-09-22', '2026-09-23', '2026-09-24'];
    expect(await rows('flow_usd.af_fee_buys')).toEqual(DAYS.map((d) => [`${d}T00:00:00.000Z`, 1, 1500]));
    // Inflow: the one balance reading is today's, so every day is before the first reading: fills only (= the fee buys).
    expect(await rows('flow_usd.af_fee_inflow')).toEqual(DAYS.map((d) => [`${d}T00:00:00.000Z`, 1, 1500]));
    expect((await listActiveObservations(w.db, 'hype', 'flow_usd.af_fee_inflow')).at(-1)!.sourceDetail).toMatch(/0 measured, 0 spread, 9 fills_only/);
    // Burns: 1,000 HYPE on 09-22 and two thirds of the next 1,000 (36 h to the live read) on 09-23, at the hourly 50.
    expect(await rows('flow_usd.hype_burned')).toEqual([['2026-09-23T00:00:00.000Z', 1, 50_000], ['2026-09-24T00:00:00.000Z', 1, (1000 * 24 / 36) * HOURLY]]);
  });

  it('a routine run reads the fund over its own 7 days although flow_usd.reserve_yield never has a cursor (RET-274)', async () => {
    // The first fetch writes the daily flows' cursors; the reserve yield (periodic payments) writes none. The next night
    // must still read each daily flow over its own window (7 days + 3 lookback), not the asset's 90-day first-fetch backfill.
    const w = world();
    await fetchAsset(w.db, LOADED, NOW, w.deps);
    const next = new Date(NOW.getTime() + DAY);
    const w2 = world(next);
    const r = await fetchAsset(w.db, LOADED, next, w2.deps);
    expect(r.sources.filter((s) => /fund_fee/.test(s.sourceId)).map((s) => [s.sourceId, s.status])).toEqual([['adapter:hype.fund_fee_buys_daily', 'ok'], ['adapter:hype.fund_fee_inflow_daily', 'ok']]);
    const todayStart = Math.floor(next.getTime() / DAY) * DAY;
    const starts = w2.http.calls
      .filter((c) => c.url === INFO)
      .map((c) => c.body as { type: string; user?: string; startTime?: number })
      .filter((b) => b.type === 'userFillsByTime' || (b.type === 'userNonFundingLedgerUpdates' && b.user === config.contracts.assistance_fund))
      .map((b) => [b.type, new Date(b.startTime!).toISOString()]);
    const from = new Date(todayStart - 10 * DAY).toISOString();
    expect(starts).toEqual([['userFillsByTime', from], ['userNonFundingLedgerUpdates', from]]);
  });
});

describe('assets/hype.yaml: the USDC reserve yield (AQAv2), read from the ledger (Mike, 2026-10-12)', () => {
  const ry = async (db: ReturnType<typeof world>['db']) => await listActiveObservations(db, 'hype', 'flow_usd.reserve_yield');
  const fetchAt = async (now: Date) => {
    const w = world(now);
    const r = await fetchAsset(w.db, LOADED, now, w.deps, { metrics: ['flow_usd.reserve_yield'] });
    return { w, r };
  };

  it('stores the first payment as one row covering its 30 days, from the treasury, on time, and only once', async () => {
    const { w, r } = await fetchAt(new Date('2026-10-12T12:00:00.000Z'));
    expect(r.sources.map((s) => [s.sourceId, s.status])).toEqual([['adapter:hype.reserve_yield_payments', 'ok']]);
    expect(r.anomalies).toEqual([]); // paid on 10-04, a day after the 10-03 due day; funded by the configured treasury
    // The 2-USDC sweep on the due day and the 14.58M payment the next day are one period's payment.
    expect((await ry(w.db)).map((o) => [o.observedAt, o.periodDays, o.value, o.source])).toEqual([['2026-09-25T00:00:00.000Z', 30, 14580776.6853202805, 'api']]);
    expect((await ry(w.db))[0].sourceDetail).toMatch(/covers 2026-08-26 to 2026-09-24, paid 2026-10-04T00:00:00.002Z/);
    const again = await fetchAsset(w.db, LOADED, new Date('2026-10-12T12:00:00.000Z'), w.deps, { metrics: ['flow_usd.reserve_yield'] });
    expect(again.written).toEqual([]);
    expect(await ry(w.db)).toHaveLength(1);
  });

  it('raises a late alert when a period is unpaid more than 10 days after it is due, and a payer alert for a new treasury', async () => {
    // The second period (09-25 .. 10-24) is due 11-02; on 11-13 it is 11 days late and unpaid.
    const { r } = await fetchAt(new Date('2026-11-13T12:00:00.000Z'));
    expect(r.anomalies.map((a) => [a.kind, a.dedupeKey, a.severity])).toEqual([['revenue_payment', 'late:2026-09-25', 'advisory']]);
    expect(r.anomalies[0].detail).toMatchObject({ due_day: '2026-11-02', days_late: 11, paid: false });
    const before = await fetchAt(new Date('2026-11-12T12:00:00.000Z'));
    expect(before.r.anomalies).toEqual([]); // 10 days late: not yet
  });
});

describe('the HYPE persona', () => {
  it('ships beside the other two, on the default model, and loads the shared skills', () => {
    expect(listPersonaNames(ROOT)).toEqual(['ai-infra-analyst', 'consumer-launchpad-analyst', 'onchain-dex-analyst', 'oracle-network-analyst', 'perp-exchange-analyst', 'stablecoin-protocol-analyst']);
    const persona = loadPersona(ROOT, 'perp-exchange-analyst');
    expect(persona).toMatchObject({ model: 'claude-opus-5-5', effort: 'high', sectors: ['perp-dex', 'exchange-buyback'] });
    expect(persona.body).toContain('The fund is the mechanism and the risk');
    expect(/^[\x00-\x7F]*$/.test(persona.body)).toBe(true);
    expect(skillsFor(ROOT, 'disclosure').map((s) => s.name)).toEqual(['disclosure-research', 'disclosure-review']);
  });
});
