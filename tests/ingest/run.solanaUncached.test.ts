import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseAssetYaml } from '../../src/config/load.js';
import { pumpReader } from '../../src/ingest/adapters/pump.js';
import { registerAdapter } from '../../src/ingest/adapters/registry.js';
import { fetchAsset, type FetchResult } from '../../src/ingest/run.js';
import { HttpError } from '../../src/ingest/transport/http.js';
import type { SourceContext } from '../../src/ingest/types.js';
import { ADAPTER_SOURCE_TYPES, type SourceType } from '../../src/report/sourceTypes.js';
import type { Route } from '../helpers/fakeHttp.js';
import { harness, type Harness } from '../helpers/fetchHarness.js';
import { useTestDb } from '../helpers/db.js';
import { chainHttp, DAY5, S0, T0 } from '../helpers/solanaChain.js';

const testDb = useTestDb();

/**
 * Final review I1 (RET-22): the pump adapters' Solana reader reads through the run's transport WITHOUT the run cache, so
 * its 429 / -32429 backoff (R7) and its -32009 re-query (R9) reach the RPC, and no tx reply is kept for the whole fetch.
 * The rest of the run (ctx.http) is still cached. Driven through fetchAsset, the real context factory.
 */
const SOL_URL = 'https://solana.test/v2/KEY';
const NAME = 'test.solana_reader_daily';
const METRIC = 'flow_usd.buyback';
const FIXTURE = readFileSync(fileURLToPath(new URL('../fixtures/hype.yaml', import.meta.url)), 'utf8');
const YAML = FIXTURE.replace('source: { type: defillama, slug: hyperliquid, data_type: dailyHoldersRevenue }', `source: { type: adapter, name: ${NAME}, params: {} }`);
const ACCOUNTS = { jsonrpc: '2.0', id: 1, result: { context: { slot: 7 }, value: [null] } };

/** What the test adapter does with the run's context. */
const state: { act: (ctx: SourceContext) => Promise<number> } = { act: async () => 0 };

beforeAll(() => {
  (ADAPTER_SOURCE_TYPES as Record<string, SourceType>)[NAME] = 'pool_scan';
  registerAdapter({
    name: NAME,
    needsRpc: false,
    run: async (ctx: SourceContext) => ({ kind: 'daily_series', points: [{ day: '2026-09-18', value: await state.act(ctx) }], detail: 'solana reader (test)' }),
  });
});
afterAll(() => {
  delete (ADAPTER_SOURCE_TYPES as Record<string, SourceType>)[NAME];
});

function world(sol: Route): Harness {
  if (!YAML.includes(NAME)) throw new Error('the fixture no longer has the source this test edits');
  return harness(testDb(), { loaded: parseAssetYaml(YAML), routes: { [SOL_URL]: sol }, env: { TEST_RPC_URL: 'http://rpc.test', ORION_SOL_RPC_URL: SOL_URL } });
}
const run = (h: Harness) => fetchAsset(h.db, h.loaded, h.deps.now(), h.deps, {});
const source = (r: FetchResult) => r.sources.find((s) => s.sourceId === `adapter:${NAME}`)!;
const upstream = (h: Harness, method: string) => h.http.calls.filter((c) => c.url === SOL_URL && (c.body as { method?: string } | undefined)?.method === method);

describe('fetchAsset: the pump Solana reader reads uncached (final review I1)', () => {
  it('an HTTP 429 then a success: the reader backs off and its retry reaches the RPC (2 upstream calls)', async () => {
    let n = 0;
    const h = world(() => {
      if (++n === 1) throw new HttpError(`${SOL_URL}: HTTP 429`, 429);
      return ACCOUNTS;
    });
    state.act = async (ctx) => (await pumpReader(ctx, {}).accounts(['k'])).slot;
    const r = await run(h);
    expect(source(r)).toMatchObject({ status: 'ok', error: null });
    expect(r.written.filter((w) => w.metricKey === METRIC).map((w) => w.value)).toEqual([7]);
    expect(upstream(h, 'getMultipleAccounts')).toHaveLength(2);
  }, 20_000); // one real 1 s backoff (a cached rejection would wait 1+2+4+8 s, then fail)

  it('a JSON-RPC -32429 then a success: 2 upstream calls, the read succeeds', async () => {
    let n = 0;
    const h = world(() => (++n === 1 ? { jsonrpc: '2.0', id: 1, error: { code: -32429, message: 'rate limited' } } : ACCOUNTS));
    state.act = async (ctx) => (await pumpReader(ctx, {}).accounts(['k'])).slot;
    const r = await run(h);
    expect(source(r)).toMatchObject({ status: 'ok', error: null });
    expect(upstream(h, 'getMultipleAccounts')).toHaveLength(2);
  }, 20_000); // one real 1 s backoff (a cached rejection would wait 1+2+4+8 s, then fail)

  it('a boundary block that answers -32009 once is asked again upstream and stays the boundary (R9)', async () => {
    // The reads of S0 a healthy node gets (through the run path); the reader's own is the last one.
    const healthy = chainHttp({}, SOL_URL);
    const reads = (calls: typeof healthy.calls) => calls.filter((c) => c.url === SOL_URL && (c.body as { method: string; params: [number] }).method === 'getBlockTime' && (c.body as { params: [number] }).params[0] === S0);
    state.act = async (ctx) => (await pumpReader(ctx, {}).dayBoundary(DAY5)).slot;
    const h0 = world((u: string, b?: unknown) => healthy.postJson(u, b));
    await run(h0);
    const readsOfS0 = reads(h0.http.calls).length;
    expect(readsOfS0).toBeGreaterThan(0);
    // The reader's read of S0 answers -32009 once: the re-query reaches the node, which then answers the block's time.
    const flaky = chainHttp({ flaky: new Map([[S0, new Set([readsOfS0])]]) }, SOL_URL);
    let boundary: { slot: number; blockTime: number } | null = null;
    state.act = async (ctx) => {
      const b = await pumpReader(ctx, {}).dayBoundary(DAY5);
      boundary = { slot: b.slot, blockTime: b.blockTime };
      return b.slot;
    };
    const h = world((u: string, b?: unknown) => flaky.postJson(u, b));
    const r = await run(h);
    expect(source(r)).toMatchObject({ status: 'ok', error: null });
    expect(boundary).toEqual({ slot: S0, blockTime: T0 });
    expect(reads(h.http.calls)).toHaveLength(readsOfS0 + 1);
  });

  it('the rest of the run is still cached: the same POST through ctx.http reaches the RPC once', async () => {
    const h = world(() => ACCOUNTS);
    state.act = async (ctx) => {
      const body = { jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts', params: [['k'], { encoding: 'base64' }] };
      await ctx.http.postJson(SOL_URL, body);
      await ctx.http.postJson(SOL_URL, body);
      return 1;
    };
    const r = await run(h);
    expect(source(r)).toMatchObject({ status: 'ok', error: null });
    expect(upstream(h, 'getMultipleAccounts')).toHaveLength(1);
  });
});
