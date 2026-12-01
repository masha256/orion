import { afterEach, describe, expect, it } from 'vitest';
import { parseAssetYaml } from '../../src/config/load.js';
import { decideAnomaly, listAnomalies } from '../../src/db/anomalies.js';
import type { Db } from '../../src/db/connection.js';
import { listFetchRuns } from '../../src/db/fetchRuns.js';
import { insertObservation, listActiveObservations } from '../../src/db/observations.js';
import { registerAdapter } from '../../src/ingest/adapters/registry.js';
import { fetchAsset, validateReading, type FetchResult } from '../../src/ingest/run.js';
import type { BlockRef, RpcTransport } from '../../src/ingest/transport/rpc.js';
import type { SourceContext } from '../../src/ingest/types.js';
import type { OrionError } from '../../src/types.js';
import { MINI_ASSET_YAML } from '../helpers/assets.js';
import { fakeRpc } from '../helpers/fakeRpc.js';
import { CG_MARKETS, GENESIS_TS, harness, LATEST, NOW, STATS } from '../helpers/fetchHarness.js';
import { ingestAsset as ingestAssetLoaded, INGEST_ASSET_YAML } from '../helpers/ingestAsset.js';
import { useTestDb } from '../helpers/db.js';
import { TEST_PROVENANCE, testProvenance } from '../helpers/provenance.js';

const testDb = useTestDb();

const source = (r: FetchResult, id: string) => {
  const s = r.sources.find((x) => x.sourceId === id);
  if (!s) throw new Error(`no source outcome for ${id}; have ${r.sources.map((x) => x.sourceId).join(', ')}`);
  return s;
};
const count = async (db: Db, table: string) => (await db.one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))!.n;
const STATS_ID = `http_json:${STATS}`;

describe('validateReading', () => {
  const def = (type: 'level' | 'flow' | 'schedule', unit: string) => parseAssetYaml(INGEST_ASSET_YAML).config.metrics[type === 'level' ? (unit === 'ratio' ? 'staker_emission_share' : 'price_usd') : type === 'flow' ? 'flow_usd.fees' : 'emission_rate_annual'];
  it('refuses non-finite values, non-positive levels, ratios outside 0..1, and negative flows or schedules', () => {
    expect(validateReading(def('level', 'usd'), 10)).toBeNull();
    expect(validateReading(def('level', 'usd'), 0)).toMatch(/not positive/);
    expect(validateReading(def('level', 'usd'), NaN)).toMatch(/finite/);
    expect(validateReading(def('level', 'ratio'), 0)).toBeNull();
    expect(validateReading(def('level', 'ratio'), 1.2)).toMatch(/outside/);
    expect(validateReading(def('schedule', 'x'), 0)).toBeNull();
    expect(validateReading(def('flow', 'x'), -1)).toMatch(/negative/);
    // Ruling R16: a signed series (the adapter declares it) may be negative; a level is never relaxed by it.
    expect(validateReading(def('flow', 'x'), -1, { signed: true })).toBeNull();
    expect(validateReading(def('flow', 'x'), NaN, { signed: true })).toMatch(/finite/);
    expect(validateReading(def('level', 'usd'), -1, { signed: true })).toMatch(/not positive/);
  });

  it('lets a constant source state a structural zero in tokens, and nothing else', () => {
    const lvl = (unit: string, source: unknown) => ({ ...def('level', 'usd'), unit, source }) as Parameters<typeof validateReading>[0];
    const constant = { type: 'constant', value: 0, note: 'no staking' };
    expect(validateReading(lvl('tokens', constant), 0)).toBeNull();
    expect(validateReading(lvl('tokens_per_year', constant), 0)).toBeNull();
    expect(validateReading(lvl('tokens', constant), -1)).toMatch(/not positive/);
    expect(validateReading(lvl('usd', constant), 0)).toMatch(/not positive/);
    expect(validateReading(lvl('tokens', { type: 'erc20_supply', token: 't', subtract_balances: [] }), 0)).toMatch(/not positive/);
  });

  it('lets a monitor-only balance in tokens read zero (an empty burn wallet), but never a driver or a negative', () => {
    const adapter = { type: 'adapter', name: 'solana.owner_balance', params: {} };
    const lvl = (unit: string, monitor: boolean) => ({ ...def('level', 'usd'), unit, source: adapter, ...(monitor ? { monitor_only: true } : {}) }) as Parameters<typeof validateReading>[0];
    expect(validateReading(lvl('tokens', true), 0)).toBeNull();
    expect(validateReading(lvl('tokens', true), -1)).toMatch(/not positive/);
    expect(validateReading(lvl('tokens', false), 0)).toMatch(/not positive/);
    expect(validateReading(lvl('usd', true), 0)).toMatch(/not positive/);
  });
});

describe('fetchAsset: levels', () => {
  it('writes every primary with the source own timestamp, and logs the run', async () => {
    const h = harness(testDb());
    const r = await fetchAsset(h.db, h.loaded, NOW, h.deps);

    const obs = Object.fromEntries((await listActiveObservations(h.db, 'mini')).map((o) => [o.metricKey, o]));
    expect(obs.price_usd).toMatchObject({ value: 10, source: 'api', observedAt: NOW.toISOString(), fetchedAt: NOW.toISOString(), status: 'confirmed' });
    expect(obs.circulating_supply.value).toBe(60);
    const blockTime = new Date((GENESIS_TS + Number(LATEST) * 2) * 1000).toISOString();
    expect(obs.total_supply).toMatchObject({ value: 100, source: 'onchain', observedAt: blockTime, sourceDetail: `block ${LATEST}` });
    expect(obs.staked_supply.value).toBe(50);
    expect(obs.emission_rate_annual.value).toBe(0);
    expect(h.rpc.stats.multicall).toBeGreaterThanOrEqual(1);

    expect(source(r, 'coingecko')).toMatchObject({ status: 'ok', metricsWritten: ['price_usd', 'circulating_supply'] });
    expect(source(r, 'chain_levels').metricsWritten).toEqual(['total_supply', 'staked_supply', 'emission_rate_annual']);
    expect(source(r, STATS_ID).crossChecks).toEqual([
      { metricKey: 'price_usd', sourceId: STATS_ID, label: 'level', primary: 10, check: 10.1, diffPct: expect.closeTo(1, 9), tolerancePct: 2, ok: true },
      { metricKey: 'total_supply', sourceId: STATS_ID, label: 'level', primary: 100, check: 100, diffPct: 0, tolerancePct: 0.1, ok: true },
    ]);
    expect(r.anomalies).toEqual([]);
    expect(r.outcome).toBe('ok');
    expect(r.startedAt).toBe(NOW.toISOString());
    expect(r.endedAt).toBe(new Date(NOW.getTime() + 5000).toISOString());

    const [logged] = await listFetchRuns(h.db, 'mini', 5);
    expect(logged.id).toBe(r.fetchRunId);
    expect(logged.outcome).toBe('ok');
    expect(logged.detail.sources).toEqual(r.sources);
  });

  it('never stores a cross-check reading as an observation', async () => {
    const h = harness(testDb());
    await fetchAsset(h.db, h.loaded, NOW, h.deps);
    expect((await listActiveObservations(h.db, 'mini', 'price_usd')).map((o) => o.value)).toEqual([10]);
  });

  it('raises a degrading anomaly for a mismatch on a critical metric, and counts repeats', async () => {
    const h = harness(testDb(), { routes: { [STATS]: { price: 11, supply: { totalBaseUnit: (100n * 10n ** 18n).toString() } } } });
    const r = await fetchAsset(h.db, h.loaded, NOW, h.deps);
    expect(r.anomalies).toHaveLength(1);
    expect(r.anomalies[0]).toMatchObject({ kind: 'cross_check_mismatch', metricKey: 'price_usd', dedupeKey: STATS_ID, severity: 'degrading' });
    expect(r.anomalies[0].detail).toMatchObject({ primary: 10, check: 11, tolerance_pct: 2, primary_source: 'coingecko', check_source: STATS_ID });
    expect((await listActiveObservations(h.db, 'mini', 'price_usd'))[0].value).toBe(10); // the primary value is still stored

    await fetchAsset(h.db, h.loaded, new Date(NOW.getTime() + 86_400_000), h.deps);
    const [open] = await listAnomalies(h.db, { assetId: 'mini' });
    expect(open.occurrences).toBe(2);
    expect(open.id).toBe(r.anomalies[0].id);
  });

  it('reports an acknowledged condition as still acknowledged, on a real run and on a dry run', async () => {
    const h = harness(testDb(), { routes: { [STATS]: { price: 11, supply: { totalBaseUnit: (100n * 10n ** 18n).toString() } } } });
    const first = await fetchAsset(h.db, h.loaded, NOW, h.deps);
    expect(first.anomalies[0]).toMatchObject({ status: 'open' });
    await decideAnomaly(h.db, first.anomalies[0].id!, 'acknowledged', 'venice lags', NOW.toISOString());

    const dry = await fetchAsset(h.db, h.loaded, new Date(NOW.getTime() + 86_400_000), h.deps, { dryRun: true });
    expect(dry.anomalies[0]).toMatchObject({ id: null, kind: 'cross_check_mismatch', status: 'acknowledged' });
    const real = await fetchAsset(h.db, h.loaded, new Date(NOW.getTime() + 86_400_000), h.deps);
    expect(real.anomalies[0]).toMatchObject({ id: first.anomalies[0].id, status: 'acknowledged' });
    expect(await listAnomalies(h.db, { assetId: 'mini' })).toEqual([]); // nothing reopened
  });

  it('raises an advisory anomaly when the metric is not critical', async () => {
    const loaded = parseAssetYaml(INGEST_ASSET_YAML.replace('    staleness_days: 3\n    critical: true\n', '    staleness_days: 3\n'));
    const h = harness(testDb(), { loaded, routes: { [STATS]: { price: 11, supply: { totalBaseUnit: (100n * 10n ** 18n).toString() } } } });
    expect((await fetchAsset(h.db, h.loaded, NOW, h.deps)).anomalies[0].severity).toBe('advisory');
  });

  it('lets one source fail without touching the others', async () => {
    const h = harness(testDb(), { routes: { [CG_MARKETS]: new Error('HTTP 429') } });
    const r = await fetchAsset(h.db, h.loaded, NOW, h.deps);
    expect(source(r, 'coingecko')).toMatchObject({ status: 'failed', metricsWritten: [] });
    expect(source(r, 'coingecko').error).toMatch(/price_usd: HTTP 429/);
    expect(source(r, 'chain_levels').status).toBe('ok');
    expect(await listActiveObservations(h.db, 'mini', 'price_usd')).toEqual([]);
    expect(await listActiveObservations(h.db, 'mini', 'total_supply')).toHaveLength(1);
    expect(source(r, STATS_ID).notes).toContain('price_usd: cross-check skipped, the primary source gave no reading this run');
    expect(r.outcome).toBe('partial');
    expect(r.anomalies).toEqual([]);
  });

  it('treats an implausible reading as a source failure, never as an observation', async () => {
    const h = harness(testDb(), { routes: { [CG_MARKETS]: [{ id: 'mini-token', current_price: 0, circulating_supply: 60 }] } });
    const r = await fetchAsset(h.db, h.loaded, NOW, h.deps);
    expect(source(r, 'coingecko')).toMatchObject({ status: 'failed', metricsWritten: ['circulating_supply'] });
    expect(source(r, 'coingecko').error).toMatch(/price_usd: 0 is not positive/);
    expect(await listActiveObservations(h.db, 'mini', 'price_usd')).toEqual([]);
  });

  it('treats an implausible cross-check reading as a source failure, not as a mismatch', async () => {
    const h = harness(testDb(), { routes: { [STATS]: { price: '0', supply: { totalBaseUnit: (100n * 10n ** 18n).toString() } } } });
    const r = await fetchAsset(h.db, h.loaded, NOW, h.deps);
    expect(source(r, STATS_ID).status).toBe('failed');
    expect(source(r, STATS_ID).error).toMatch(/price_usd: 0 is not positive/);
    expect(r.anomalies).toEqual([]);
  });

  it('fails every chain source, and only those, when the latest block cannot be read', async () => {
    const h = harness(testDb());
    h.rpc.latestBlock = async () => {
      throw new Error('connection refused');
    };
    const r = await fetchAsset(h.db, h.loaded, NOW, h.deps);
    expect(source(r, 'chain_levels').error).toMatch(/could not read the latest block: connection refused/);
    expect(source(r, 'coingecko').status).toBe('ok');
  });

  it('raises an advisory streak anomaly on the third consecutive failure of one source', async () => {
    const h = harness(testDb(), { routes: { [CG_MARKETS]: new Error('HTTP 429') } });
    for (const day of [0, 1]) expect((await fetchAsset(h.db, h.loaded, new Date(NOW.getTime() + day * 86_400_000), h.deps)).anomalies).toEqual([]);
    const third = await fetchAsset(h.db, h.loaded, new Date(NOW.getTime() + 2 * 86_400_000), h.deps);
    expect(third.anomalies).toHaveLength(1);
    expect(third.anomalies[0]).toMatchObject({ kind: 'source_failure_streak', metricKey: '', dedupeKey: 'coingecko', severity: 'advisory' });
  });

  it('a failed defillama_share read marks its source failed and changes no other source', async () => {
    const OVERVIEW = 'https://api.llama.fi/overview/dexs';
    const SHARE_ID = 'defillama_share:dexs:Dexs:parent#mini:30d';
    const withShare = (yaml: string) =>
      parseAssetYaml(yaml.replace('  revenue_run_rate_usd:', '  dominance_share: { type: level, unit: ratio, staleness_days: 7, monitor_only: true, source: { type: defillama_share, parent: "parent#mini", category: Dexs, overview: dexs, window: 30d } }\n  revenue_run_rate_usd:'));
    // The same world twice, once without the share metric: the share must change nothing but its own source's status.
    const runOnce = async (loaded: ReturnType<typeof parseAssetYaml>) => {
      const h = harness(testDb(), { loaded, routes: { [OVERVIEW]: new Error('HTTP 503') } });
      // The last good share read is 20 days old (past its 7-day staleness): the source has been failing since.
      if (loaded.config.metrics.dominance_share) {
        const old = new Date(NOW.getTime() - 20 * 86_400_000).toISOString();
        await insertObservation(h.db, { provenance: testProvenance('api'), assetId: 'mini', metricKey: 'dominance_share', observedAt: old, value: 0.3, fetchedAt: old });
      }
      const r = await fetchAsset(h.db, h.loaded, NOW, h.deps);
      return { h, r };
    };

    const plain = await runOnce(ingestAssetLoaded());
    const shared = await runOnce(withShare(INGEST_ASSET_YAML));
    expect(plain.h.http.calls.some((c) => c.url.startsWith(OVERVIEW))).toBe(false);
    expect(shared.h.http.calls.map((c) => c.url)).toContain(`${OVERVIEW}?excludeTotalDataChart=true&excludeTotalDataChartBreakdown=true`);

    // The fetch report: the share source failed (so it counts toward the failure streak), every other source as before.
    expect(source(shared.r, SHARE_ID)).toMatchObject({ status: 'failed', metricsWritten: [] });
    expect(source(shared.r, SHARE_ID).error).toMatch(/HTTP 503/);
    expect(shared.r.outcome).toBe('partial');
    expect(shared.r.sources.filter((s) => s.sourceId !== SHARE_ID).map((s) => [s.sourceId, s.status])).toEqual(plain.r.sources.map((s) => [s.sourceId, s.status]));
    expect((await listActiveObservations(shared.h.db, 'mini', 'dominance_share')).map((o) => o.value)).toEqual([0.3]); // nothing new written
  });

  it('narrows to the requested metrics', async () => {
    const h = harness(testDb());
    const r = await fetchAsset(h.db, h.loaded, NOW, h.deps, { metrics: ['price_usd'] });
    expect(r.sources.map((s) => s.sourceId)).toEqual(['coingecko', STATS_ID]);
    expect(r.written.map((w) => w.metricKey)).toEqual(['price_usd']);
  });

  it('writes nothing at all on a dry run, and still reports what it would do', async () => {
    const h = harness(testDb(), { routes: { [STATS]: { price: 11, supply: { totalBaseUnit: (100n * 10n ** 18n).toString() } } } });
    const r = await fetchAsset(h.db, h.loaded, NOW, h.deps, { dryRun: true });
    for (const table of ['observations', 'fetch_runs', 'anomalies', 'fetch_cursors']) expect(await count(h.db, table)).toBe(0);
    expect(r.dryRun).toBe(true);
    expect(r.fetchRunId).toBeNull();
    expect(r.written.find((w) => w.metricKey === 'price_usd')).toMatchObject({ value: 10, observationId: null });
    expect(r.anomalies[0]).toMatchObject({ id: null, kind: 'cross_check_mismatch' });
  });

  it('throws only for configuration errors', async () => {
    const codeOf = async (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => (e as OrionError).code);
    const plain = harness(testDb(), { loaded: parseAssetYaml(MINI_ASSET_YAML) });
    expect(await codeOf(fetchAsset(plain.db, plain.loaded, NOW, plain.deps))).toBe('no_sources');
    const otherChain = harness(testDb(), { loaded: parseAssetYaml(INGEST_ASSET_YAML.replace('chain_id: 8453', 'chain_id: 1')), env: {} });
    expect(await codeOf(fetchAsset(otherChain.db, otherChain.loaded, NOW, otherChain.deps))).toBe('missing_rpc_url');
    const fallback = harness(testDb(), { env: {} }); // Base has a default public RPC URL
    expect((await fetchAsset(fallback.db, fallback.loaded, NOW, fallback.deps)).outcome).toBe('ok');
  });
});

describe('fetchAsset: ctx.rpcFor', () => {
  // A test adapter that keeps the context it ran with, on an asset whose one sourced metric reads it (then fails, so
  // the run writes nothing for it).
  let seen: SourceContext | undefined;
  registerAdapter({ name: 'test.keep_ctx', needsRpc: false, run: async (ctx) => { seen = ctx; throw new Error('kept the context'); } });
  afterEach(() => { seen = undefined; });
  const yaml = MINI_ASSET_YAML.replace(
    'price_usd: { type: level, unit: usd, staleness_days: 3, critical: true }',
    'price_usd: { type: level, unit: usd, staleness_days: 3, critical: true, source: { type: adapter, name: test.keep_ctx, params: {} } }',
  );
  const run = async (env: Record<string, string | undefined>) => {
    const h = harness(testDb(), { loaded: parseAssetYaml(yaml), env });
    const made: [string, number][] = [];
    const rpcs = new Map<number, RpcTransport>();
    h.deps.rpcFactory = (url, chainId) => {
      made.push([url, chainId]);
      const rpc = fakeRpc({ genesisTs: GENESIS_TS, latest: LATEST });
      rpcs.set(chainId, rpc);
      return rpc;
    };
    await fetchAsset(h.db, h.loaded, NOW, h.deps);
    expect(seen).toBeDefined();
    return { ctx: seen!, made, rpcs };
  };

  it('rpcFor resolves ORION_OP_RPC_URL and caches one transport per chain', async () => {
    expect(yaml).not.toBe(MINI_ASSET_YAML);
    const { ctx, made, rpcs } = await run({ ORION_OP_RPC_URL: 'https://op.test/k', ORION_ARB_RPC_URL: 'https://arb.test/k' });
    const op = ctx.rpcFor!(10);
    expect(ctx.rpcFor!(10)).toBe(op);
    expect(op).toBe(rpcs.get(10));
    expect(ctx.rpcFor!(42161)).not.toBe(op);
    // Base has a keyless default, as the price chains' rpcFor gives it.
    ctx.rpcFor!(8453);
    expect(made).toEqual([['https://op.test/k', 10], ['https://arb.test/k', 42161], ['https://mainnet.base.org', 8453]]);
  });

  it('rpcFor reads through the unwrapped priceRpcFactory, so another chain\'s head never becomes the run\'s recorded block', async () => {
    // Another chain's head, read by an adapter mid-run.
    registerAdapter({ name: 'test.other_head', needsRpc: false, run: async (ctx) => { seen = ctx; await ctx.rpcFor!(10).latestBlock(); throw new Error('read OP head'); } });
    const yaml2 = INGEST_ASSET_YAML.replace('source: { type: coingecko, id: mini-token, field: price }', 'source: { type: adapter, name: test.other_head, params: {} }');
    expect(yaml2).not.toBe(INGEST_ASSET_YAML);
    const h = harness(testDb(), { loaded: parseAssetYaml(yaml2), env: { TEST_RPC_URL: 'http://rpc.test', ORION_OP_RPC_URL: 'https://op.test/k' } });
    // As levels.ts and the refresh job wrap it: any latestBlock() through rpcFactory is the block they store.
    let recorded: BlockRef | null = null;
    const wrappedMade: number[] = [];
    const inner = h.deps.rpcFactory;
    h.deps.rpcFactory = (url, chainId) => {
      wrappedMade.push(chainId);
      const rpc = chainId === 10 ? fakeRpc({ genesisTs: GENESIS_TS, latest: LATEST + 999n }) : inner(url, chainId);
      return { ...rpc, latestBlock: async () => (recorded = await rpc.latestBlock()) };
    };
    const priceMade: [string, number][] = [];
    const op = fakeRpc({ genesisTs: GENESIS_TS, latest: LATEST + 123_456n });
    h.deps.priceRpcFactory = (url, chainId) => {
      priceMade.push([url, chainId]);
      return op;
    };
    await fetchAsset(h.db, h.loaded, NOW, h.deps);
    expect(seen).toBeDefined();
    expect(recorded!.number).toBe(LATEST);
    expect(recorded).toEqual(await h.rpc.latestBlock());
    expect(wrappedMade).toEqual([8453]);
    expect(priceMade).toEqual([['https://op.test/k', 10]]);
  });

  it('rpcFor names the missing env var', async () => {
    const { ctx, made } = await run({});
    expect(() => ctx.rpcFor!(57073)).toThrow(expect.objectContaining({ code: 'no_rpc_url', message: expect.stringContaining('ORION_INK_RPC_URL') }));
    expect(() => ctx.rpcFor!(137)).toThrow(expect.objectContaining({ code: 'no_rpc_url' }));
    expect(made).toEqual([]);
  });
});
