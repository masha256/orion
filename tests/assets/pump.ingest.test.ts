import { holderFlowMetrics } from '../../src/config/incomeStatement.js';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadAsset } from '../../src/config/load.js';
import { loadPersona } from '../../src/config/personas.js';
import type { Db } from '../../src/db/connection.js';
import { insertObservation, listActiveObservations } from '../../src/db/observations.js';
import { buildPlan } from '../../src/ingest/plan.js';
import { fetchAsset, type FetchDeps } from '../../src/ingest/run.js';
import { loadHolderYieldReport } from '../../src/report/load.js';
import { solanaTokenRef } from '../../src/db/prices.js';
import { fakePriceWriter, seedChainPrices } from '../helpers/chainPrices.js';
import { fakeHttp } from '../helpers/fakeHttp.js';
import { fakeRpc } from '../helpers/fakeRpc.js';
import { ETH_USDC_FEED, feedCalls, pumpLiveAccounts } from '../helpers/livePrices.js';
import { useTestDb } from '../helpers/db.js';
import { statementShape } from '../helpers/assets.js';
import { TEST_PROVENANCE, testProvenance } from '../helpers/provenance.js';

const testDb = useTestDb();

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const NOW = new Date('2026-10-16T06:00:00.000Z');
const DAY = 86_400_000;
const PRICE = 0.005;
const SOL = 'https://solana.test/v2/sol_SECRET';
const { config, prices } = loadAsset(ROOT, 'pump');
/** The fetch's loaded asset: the config and prices.yaml (price_usd reads price.token, Phase 3 R2 Task 6b). */
const LOADED = { config, hash: 'test', prices };
/** price_usd (Task 6b): the PumpSwap vaults at PRICE (5M USDC / 1B PUMP), checked by the Meteora active bin (~0.1% over). */
const PUMP_ACCOUNTS = pumpLiveAccounts({ pump: 1_000_000_000, usdc: 5_000_000, binUsdc: PRICE * 1.001 }).accounts;
const MINT = config.contracts.token;
/** 1B PUMP burned a day on chain; DefiLlama's revenue line (flow_usd.llama_revenue) at 8M USD a day. */
const BURN_PER_DAY = 1e9;
const LLAMA_REVENUE_USD = 8_000_000;
/** The Token Custodian and the five dormant vaults it funded: PUMP held by owner (task-4-values.md, 2026-11-20). */
const RESERVED: Record<string, number> = {
  [config.contracts.token_custodian]: 229_261_858_182.1,
  [config.contracts.dormant_a]: 80e9,
  [config.contracts.dormant_b]: 35e9,
  [config.contracts.dormant_c]: 25e9,
  [config.contracts.dormant_d]: 25e9,
  [config.contracts.dormant_e]: 24e9,
};
const RESERVED_SUM = 418_261_858_182.1;

function world(supplyNow: number) {
  const llama = (usd: number) => {
    const totalDataChart: [number, number][] = [];
    for (let t = NOW.getTime() - 400 * DAY; t < NOW.getTime() - (NOW.getTime() % DAY); t += DAY) totalDataChart.push([Math.floor(t / DAY) * 86_400, usd]);
    return { totalDataChart };
  };
  const http = fakeHttp({
    'https://api.coingecko.com/api/v3/coins/markets': [{ id: 'pump-fun', symbol: 'pump', current_price: PRICE, market_cap: 2.3e9, circulating_supply: 462.8e9, total_supply: supplyNow }],
    // No dailyHoldersRevenue route: the burn's DefiLlama history is gone (R6, RET-22), so a read of it would throw.
    'https://api.llama.fi/summary/fees/pump?dataType=dailyRevenue': llama(LLAMA_REVENUE_USD),
    [SOL]: (_u: string, body?: unknown) => {
      const b = body as { method: string; params: unknown[] };
      if (b.method === 'getTokenSupply') return { jsonrpc: '2.0', id: 1, result: { context: { slot: 1 }, value: { amount: BigInt(Math.round(supplyNow * 1e6)).toString(), decimals: 6 } } };
      if (b.method === 'getTokenAccountsByOwner') {
        // The six owners circulating_supply subtracts (Phase 3 R3, N1d option B), as measured 2026-11-20; others hold none.
        const held = RESERVED[b.params[0] as string];
        const accounts = held === undefined ? [] : [{ pubkey: 'x', account: { data: { parsed: { info: { mint: MINT, tokenAmount: { amount: BigInt(Math.round(held * 1e6)).toString(), decimals: 6 } } } } } }];
        return { jsonrpc: '2.0', id: 1, result: { context: { slot: 1 }, value: accounts } };
      }
      if (b.method === 'getMultipleAccounts') return { jsonrpc: '2.0', id: 1, result: { context: { slot: 1 }, value: (b.params[0] as string[]).map((k) => PUMP_ACCOUNTS[k] ?? null) } };
      throw new Error(`unexpected ${b.method}`);
    },
  });
  // PUMP's only EVM read: its price's Ethereum USDC/USD feed (at 1.0) at the Ethereum head (Ruling R5).
  const eth = fakeRpc({ genesisTs: NOW.getTime() / 1000 - 12_000_000, latest: 1_000_000n, blockTimeSec: 12, calls: feedCalls(ETH_USDC_FEED, 1, Math.floor(NOW.getTime() / 1000) - 60) });
  const deps: FetchDeps = {
    http, rpcFactory: (_url, chainId) => { if (chainId !== 1) throw new Error('PUMP must not open an EVM RPC but Ethereum\'s'); return eth; },
    env: { ORION_SOL_RPC_URL: SOL, ORION_ETH_RPC_URL: 'http://eth.test' }, sleep: async () => undefined, now: () => NOW,
  };
  return { db: testDb(), deps, http };
}

/**
 * PUMP's chain prices (the price writer's rows, Phase 3 R2): PRICE every hour of the 400 days before NOW, as the
 * CoinGecko chart this test served before. The burn is priced at the mean of each day's 24.
 */
async function seedPumpPrices(db: Db): Promise<void> {
  const top = Math.floor(NOW.getTime() / 3_600_000) * 3_600_000;
  await seedChainPrices(db, solanaTokenRef(MINT), new Date(top - 400 * DAY).toISOString(), new Date(top).toISOString(), () => PRICE);
}

/** Daily on-chain supply readings at 06:00 for the `n` days before NOW, as solana.token_supply writes them. */
async function seedReadings(db: Db, n: number, supplyNow: number) {
  for (let d = n; d >= 1; d--) {
    const at = new Date(NOW.getTime() - d * DAY).toISOString();
    await insertObservation(db, { provenance: testProvenance('onchain'), assetId: 'pump', metricKey: 'total_supply', observedAt: at, value: supplyNow + d * BURN_PER_DAY, sourceDetail: `solana getTokenSupply ${MINT} slot ${d}`, fetchedAt: at });
  }
}

describe('assets/pump.yaml', () => {
  it('a burn day with no stored PUMP prices: the fetch ensures its 24 hours through the price writer (as a flow scan does), then prices it; a dry run writes no prices row', async () => {
    const supplyNow = 827.6e9;
    const w = world(supplyNow);
    await seedReadings(w.db, 10, supplyNow);
    const ref = solanaTokenRef(MINT);
    const todayStart = Math.floor(NOW.getTime() / DAY) * DAY;
    const dry = fakePriceWriter((r) => (r === ref ? PRICE : null));
    const d = await fetchAsset(w.db, LOADED, NOW, { ...w.deps, priceWriter: dry }, { metrics: ['flow_usd.buyback'], dryRun: true });
    expect(dry.calls.length).toBeGreaterThan(0);
    expect(dry.calls.every((c) => c.dryRun && c.refs.join() === ref && c.toHourMs === todayStart)).toBe(true);
    expect(await w.db.all('SELECT * FROM prices')).toEqual([]);
    const dryDays = d.written.filter((x) => x.metricKey === 'flow_usd.buyback' && x.periodDays === 1).slice(-7);
    expect(dryDays.map((x) => Math.round(x.value))).toEqual(Array(7).fill(5_000_000));

    const writer = fakePriceWriter((r) => (r === ref ? PRICE : null));
    await fetchAsset(w.db, LOADED, NOW, { ...w.deps, priceWriter: writer }, { metrics: ['flow_usd.buyback'] });
    expect(writer.calls.length).toBeGreaterThan(0);
    for (const c of writer.calls) {
      expect(c).toMatchObject({ refs: [ref], toHourMs: todayStart, dryRun: false });
      expect(c.fromHourMs).toBeLessThanOrEqual(todayStart - 7 * DAY);
    }
    const last7 = (await listActiveObservations(w.db, 'pump', 'flow_usd.buyback')).filter((o) => o.periodDays === 1).slice(-7);
    expect(last7.map((o) => Math.round(o.value))).toEqual(Array(7).fill(5_000_000));
  });

  it('loads, validates, and keeps its config hash', () => {
    expect(config).toMatchObject({ id: 'pump', symbol: 'PUMP', chain: 'solana' });
    expect(config.ingest).toBeUndefined(); // no EVM RPC: Solana is read by the solana.* adapters
    expect(holderFlowMetrics(config.income_statement)).toEqual(['flow_usd.buyback']);
    expect('holder_flows' in config || 'reporting' in config).toBe(false); // retired (Task 11)
    expect(Object.entries(config.metrics).filter(([, def]) => def.source === undefined).map(([key]) => key)).toEqual([]);
    // Phase 3 R3 Task 4: circulating = the mint less six owners (N1d option B); the N5 check (R4) sums the same six.
    const OWNERS = ['token_custodian', 'dormant_a', 'dormant_b', 'dormant_c', 'dormant_d', 'dormant_e'];
    expect(config.metrics.circulating_supply.source).toEqual({ type: 'adapter', name: 'solana.supply_less_owners', params: { mint: 'token', subtract: OWNERS } });
    expect(config.metrics.reserved_balance).toMatchObject({ monitor_only: true, watch: { change_pct: 1 }, source: { type: 'adapter', name: 'solana.owners_balance', params: { mint: 'token', owners: OWNERS } } });
    // DefiLlama only for the revenue line (the burn's pre-reading history went in R6, RET-22); the unlocks are a cited schedule
    // (Phase 3 R1: the Blockworks filing, compiled by Blockworks, not the issuer).
    expect(Object.entries(config.metrics).filter(([, d]) => d.source?.type === 'defillama').map(([k]) => k)).toEqual(['flow_usd.llama_revenue']);
    expect(config.metrics.unlocks_next_year.source).toMatchObject({
      type: 'adapter', name: 'schedule.unlocks_next_year',
      params: { citation: { url: 'https://blockworks.com/token-transparency/filing/pump' }, schedules: [{ label: 'team', tokens: 150e9 }, { label: 'investors', tokens: 97.5e9 }] },
    });
    expect(config.metrics['flow_usd.llama_revenue'].monitor_only).toBe(true);
    for (const m of ['flow_usd.buyback', 'flow_tokens.buyback']) expect((config.metrics[m].source as { params: Record<string, unknown> }).params.history, m).toBeUndefined();
    expect(config.income_statement!.dilution).toEqual([expect.objectContaining({ id: 'unlocks', metric: 'unlocks_next_year' })]);
    for (const key of ['dominance_share', 'dominance_share_1y', 'revenue_run_rate_usd']) expect(config.metrics[key], key).toBeUndefined(); // valuation-only: left with the valuation layer (Phase 1)
    // A deliberate edit of assets/pump.yaml moves it; update the pin on purpose.
    // Re-pinned 2026-10-17: dominance_share / dominance_share_1y (monitor-only category share).
    // Re-pinned 2026-11-01: the valuation keys (supply_basis, modules, scenario_probabilities, assumptions, agent budgets, review_triggers, peer_set) and the valuation-only metrics (dominance_share*, revenue_run_rate_usd) left (Phase 1).
    // Re-pinned 2026-11-04: income_statement v2 block added beside reporting (Phase 2 Task 2).
    // Re-pinned (Task 11, G4): holder_flows and reporting retired from the parsed config.
    // Re-pinned (Phase 3 R2 Task 1): the production hash (loadAsset) now includes the asset's prices.yaml entries.
    // Re-pinned (Phase 3 R2 Task 6b): price_usd reads price.token with its prices.yaml check; entriesFor reads refs (R11).
    // Re-pinned (Phase 3 R3 Task 4): circulating_supply on chain (contracts, the new source, the N5 checks); no CoinGecko field loads.
    // Re-pinned (Phase 3 R6 Task 7, RET-270): the burn adapters' DefiLlama `history` param removed.
    expect(loadAsset(ROOT, 'pump').hash).toBe('528e63e1e43542f2dd204b41f5400682466b209c8ca48a82cec49b097d0e5bfc');
  });

  it('v2 block shape: an income_statement with the plan line ids', () => {
    // Income statement v2 (Phase 2 Task 2), beside reporting for one release: the plan's line ids, which the v2 report and
    // the parity map key on. A revenue line a use line passes on with the same name is `<name>_rev` (ruling R8).
    expect(statementShape(config.income_statement)).toEqual({
      category: 'launchpad',
      scope: 'protocol_share_only',
      window_days: 91,
      revenue: ['protocol'],
      cost_of_revenue: ['creators', 'lps'],
      holders: ['buyback'],
      remainder: 'protocol',
      of: {},
    });
  });

  it('plans the Solana readers, the price and its check, the circulating owners, the unlocks and the revenue line, and no EVM scan', () => {
    const plan = buildPlan(config);
    expect(plan.needsRpc).toBe(false);
    expect(plan.flowGroups).toEqual([]);
    expect(plan.batches.map((b) => b.sourceId)).toEqual(expect.arrayContaining([
      'adapter:price.token', 'adapter:price.token_check', 'adapter:solana.supply_less_owners', 'adapter:solana.owners_balance', 'adapter:solana.token_supply',
      'adapter:solana.supply_burn_daily', 'adapter:solana.owner_balance', 'adapter:schedule.unlocks_next_year', 'defillama:pump:dailyRevenue',
    ]));
    expect(plan.batches.map((b) => b.sourceId)).not.toContain('coingecko'); // circulating on chain since Phase 3 R3
    expect(plan.batches.map((b) => b.sourceId).filter((id) => id.startsWith('http_json:'))).toEqual([]); // Jupiter's check is gone (Task 6b)
    expect(plan.derived).toEqual([]);
  });

  it('first fetch: no burn day before the first supply reading (the read fails, never a zero), and no DefiLlama burn read (R6, RET-22)', async () => {
    const supplyNow = 827.6e9;
    const w = world(supplyNow);
    await seedPumpPrices(w.db);
    const r = await fetchAsset(w.db, { config, hash: 'backfill' }, NOW, w.deps, { backfillDays: 362 });
    const burn = r.sources.filter((s) => s.sourceId === 'adapter:solana.supply_burn_daily');
    expect(burn.length).toBeGreaterThan(0);
    // One reading (this run's) covers no whole day: the burn read fails loudly rather than writing a zero or a third-party day.
    expect(burn.map((s) => [s.status, s.error])).toEqual([['failed', 'flow_usd.buyback: the series has no days; flow_tokens.buyback: the series has no days']]);
    const rows = async (m: string) => await listActiveObservations(w.db, 'pump', m);
    expect((await rows('flow_usd.buyback')).filter((o) => o.periodDays === 1)).toEqual([]);
    expect((await rows('flow_tokens.buyback')).filter((o) => o.periodDays === 1)).toEqual([]);
    expect(w.http.calls.filter((c) => c.url.includes('dailyHoldersRevenue'))).toEqual([]);
    expect(await rows('revenue_run_rate_usd')).toEqual([]); // no derived run rate any more (it fed only the valuation)
    expect((await rows('total_supply')).at(-1)!.value).toBeCloseTo(supplyNow, 3);
    // The keyed Solana URL never lands in a stored detail.
    expect((await rows('flow_usd.buyback')).some((o) => (o.sourceDetail ?? '').includes('SECRET'))).toBe(false);
  });

  it('fetches on-chain days with no anomaly, and reports the burn and the unlocks', async () => {
    const supplyNow = 827.6e9;
    const w = world(supplyNow);
    await seedPumpPrices(w.db);
    // The onboarding backfill eleven days ago (only the flows: its supply reading would be out of line with the seeded ones),
    // then a daily supply reading each morning since.
    await fetchAsset(w.db, { config, hash: 'backfill' }, new Date(NOW.getTime() - 11 * DAY), w.deps, { backfillDays: 362, metrics: ['flow_usd.buyback', 'flow_tokens.buyback'] });
    await seedReadings(w.db, 10, supplyNow);
    const r = await fetchAsset(w.db, loadAsset(ROOT, 'pump'), NOW, w.deps);
    expect(r.sources.filter((s) => s.status !== 'ok').map((s) => [s.sourceId, s.error])).toEqual([]);
    expect(r.anomalies).toEqual([]);
    expect(r.sources.flatMap((s) => s.crossChecks).map((c) => [c.metricKey, c.ok])).toEqual([['price_usd', true]]); // CoinGecko's total check is gone (Phase 3 R1)
    expect(w.http.calls.filter((c) => new URL(c.url).host === 'defillama-datasets.llama.fi').map((c) => c.url)).toEqual([]); // Phase 3 R1
    const rows = async (m: string) => await listActiveObservations(w.db, 'pump', m);
    expect((await rows('price_usd')).at(-1)!.value).toBe(PRICE); // the vault reserves x USDC/USD (Task 6b), no CoinGecko
    // The last 7 completed days are on-chain: 1B PUMP a day at 0.005 = 5M USD.
    const last7 = (await rows('flow_usd.buyback')).filter((o) => o.periodDays === 1).slice(-7);
    expect(last7.map((o) => Math.round(o.value))).toEqual(Array(7).fill(5_000_000));
    expect(last7.every((o) => o.source === 'api')).toBe(true);
    expect(w.http.calls.filter((c) => c.url.includes('market_chart'))).toEqual([]); // priced from the chain rows (Phase 3 R2)
    expect((await rows('burn_wallet_a_pump')).at(-1)!.value).toBe(0);
    // On chain (Phase 3 R3): the mint less the six owners; the N5 check (R4) reads what is subtracted, no watch on a first read.
    expect((await rows('circulating_supply')).at(-1)!.value).toBeCloseTo(supplyNow - RESERVED_SUM, 1);
    expect((await rows('reserved_balance')).at(-1)!.value).toBeCloseTo(RESERVED_SUM, 1);
    expect(r.watch).toEqual([]);
    expect(w.http.calls.filter((c) => /coingecko|pump\.fun/.test(c.url))).toEqual([]);
    // Task 4 review M1: circulating_supply and reserved_balance subtract and sum the same six owners; one run asks each
    // once (the run's request cache, withRunCache), as it asks the two burn wallets once.
    const ownerReads = w.http.calls.filter((c) => (c.body as { method?: string } | undefined)?.method === 'getTokenAccountsByOwner').map((c) => String((c.body as { params: unknown[] }).params[0]));
    expect(ownerReads.sort()).toEqual([...Object.keys(RESERVED), config.contracts.burn_wallet_a, config.contracts.burn_wallet_b].sort());

    const report = await loadHolderYieldReport(w.db, config);
    const rep = report.incomeStatement!; // Task 11b: the v2 statement (v1 retired)
    expect(rep.holderFlow.lines).toEqual([expect.objectContaining({ id: 'buyback', bucket: 'burn', haircut: 0 })]);
    expect(rep.yields.dilutionLines).toEqual([{ id: 'unlocks', tokensPerYear: expect.closeTo(82.5e9, -6), yield: expect.closeTo(82.5e9 / supplyNow, 6) }]);
  });

  it('reads no EVM chain for its supply, and works keyless on the public Solana endpoint', async () => {
    const w = world(827.6e9);
    const pub = fakeHttp({});
    const deps: FetchDeps = { ...w.deps, env: {}, http: { ...w.http, async postJson(url, body, headers) {
      expect(url).toBe('https://api.mainnet-beta.solana.com');
      return w.http.postJson(SOL, body, headers);
    } } };
    void pub;
    const r = await fetchAsset(w.db, LOADED, NOW, deps, { metrics: ['total_supply'] });
    expect(r.sources.find((s) => s.sourceId === 'adapter:solana.token_supply')!.status).toBe('ok');
  });
});

describe('the PUMP persona', () => {
  it('is the consumer-launchpad analyst, which knows the company sets the share and the unlocks outweigh the burn', () => {
    const persona = loadPersona(ROOT, 'consumer-launchpad-analyst');
    expect(persona.body).toContain('The company sets the share (PUMP)');
    expect(persona.body).toContain('Insider unlocks outweigh the burn');
    expect(/^[\x00-\x7F]*$/.test(persona.body)).toBe(true);
  });
});
