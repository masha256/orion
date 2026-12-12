import { holderFlowMetrics } from '../../src/config/incomeStatement.js';
import { readFileSync } from 'node:fs';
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
import { decodeAmmGlobalConfig, decodeGlobal } from '../../src/ingest/solana/pumpDecode.js';
import { addDays } from '../../src/ingest/time.js';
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
/** 1B PUMP burned a day on chain. */
const BURN_PER_DAY = 1e9;
/** The first-party revenue lines (Phase 3 R6, RET-22): metric -> adapter. */
const REVENUE: Record<string, string> = {
  'flow_usd.curve_fees': 'pump.curve_fees_daily',
  'flow_usd.pumpswap_fees_sol': 'pump.pumpswap_fees_daily',
  'flow_usd.pumpswap_fees_usdc': 'pump.pumpswap_fees_daily',
  'flow_usd.mayhem_fees': 'pump.mayhem_fees_daily',
  'flow_usd.terminal_fees': 'pump.terminal_fees_daily',
  'flow_usd.app_fees': 'pump.app_fees_daily',
};
const SOL_REF = 'solana:mainnet/So11111111111111111111111111111111111111112';
const paramsOf = (m: string) => (config.metrics[m]!.source as { params: Record<string, unknown> }).params;
/** The controller's account snapshot (tests/fixtures/pump/accounts/snapshot.json): Global and GlobalConfig as read on chain. */
const SNAPSHOT = JSON.parse(readFileSync(fileURLToPath(new URL('../fixtures/pump/accounts/snapshot.json', import.meta.url)), 'utf8')) as {
  accounts: Record<string, { address: string; data_b64: string }>;
};
const named = (names: unknown) => (names as string[]).map((n) => config.contracts[n]);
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
  const http = fakeHttp({
    'https://api.coingecko.com/api/v3/coins/markets': [{ id: 'pump-fun', symbol: 'pump', current_price: PRICE, market_cap: 2.3e9, circulating_supply: 462.8e9, total_supply: supplyNow }],
    // No DefiLlama route at all: the burn's history and the revenue line are gone (R6, RET-22), so a read would throw.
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
    // No DefiLlama read (R6, RET-22: the revenue line and the burn's pre-reading history are gone); the unlocks are a cited
    // schedule (Phase 3 R1: the Blockworks filing, compiled by Blockworks, not the issuer).
    expect(Object.entries(config.metrics).filter(([, d]) => d.source?.type === 'defillama').map(([k]) => k)).toEqual([]);
    expect(config.metrics['flow_usd.llama_revenue']).toBeUndefined();
    expect(config.metrics.unlocks_next_year.source).toMatchObject({
      type: 'adapter', name: 'schedule.unlocks_next_year',
      params: { citation: { url: 'https://blockworks.com/token-transparency/filing/pump' }, schedules: [{ label: 'team', tokens: 150e9 }, { label: 'investors', tokens: 97.5e9 }] },
    });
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
    // Re-pinned (Phase 3 R6 Task 8, RET-271): the five first-party revenue lines and their contracts, DefiLlama's revenue
    // removed, the burn-wallet monitors replaced, the income statement's new lines; the hash input gains the SOL entry.
    // Re-pinned (Phase 3 R6 Task 10, RET-273): the curve label's coverage from the proof, about 89% over 2026-12-01..07.
    // Re-pinned (Phase 3 R6 final review M1, RET-22): curve, Mayhem and Terminal gain valid_from 2026-10-17T00:00:00Z.
    // Re-pinned (Phase 3 R6 Q-E, RET-22): the app fee line starts 2026-10-22 (valid_from 2026-10-22T00:00:00Z).
    // Re-pinned (Phase 3 R6 R38/R39, RET-22): contracts app_fee_wallet_usdc and mayhem_reserved_usdc_probe, the app fee's
    // fee_wallet_usdc and Mayhem's usdc_probe params.
    // Re-pinned (Phase 3 R6 R38 fix round 1, RET-22): contract mayhem_reserved_wsol_probe and Mayhem's wsol_probe param.
    // Re-pinned (Phase 3 R6 R40, RET-22): contract mayhem_reserved_wsol_probe and the wsol_probe param removed again, so
    // the hash is R38/R39's (6ebc1e9) once more.
    expect(loadAsset(ROOT, 'pump').hash).toBe('d630091c6e2940d6f4eb2ab571d845412e7e99d9c1a85f24ebfb51ceaabbd435');
  });

  it('reads revenue first party: five products (PumpSwap one source per claimed mint), each from its own named accounts (Phase 3 R6)', () => {
    for (const [m, adapter] of Object.entries(REVENUE)) {
      expect(config.metrics[m], m).toMatchObject({ type: 'flow', unit: 'usd', cadence: 'daily', staleness_days: 4, source: { type: 'adapter', name: adapter } });
      expect(config.metrics[m]!.monitor_only, m).toBeUndefined();
      expect(paramsOf(m).days, m).toBe(3); // the 3-day window (R10); max_scan_days left at its default 3
      expect(paramsOf(m).max_scan_days, m).toBeUndefined();
    }
    expect(Object.keys(REVENUE).filter((m) => config.metrics[m]!.critical === true)).toEqual(['flow_usd.curve_fees']);
    // SOL-valued lines carry the SOL ref (R3); the USDC lines are dollars at par.
    expect(Object.keys(REVENUE).filter((m) => paramsOf(m).price_ref === SOL_REF)).toEqual(['flow_usd.curve_fees', 'flow_usd.pumpswap_fees_sol', 'flow_usd.mayhem_fees', 'flow_usd.terminal_fees']);
    expect(Object.keys(REVENUE).filter((m) => paramsOf(m).price_ref === undefined)).toEqual(['flow_usd.pumpswap_fees_usdc', 'flow_usd.app_fees']);

    // R14 (T4 deferred): each PumpSwap source scans the claimer's account of its own mint.
    const swap = (mint: string) => paramsOf(`flow_usd.pumpswap_fees_${mint}`);
    expect(swap('sol')).toMatchObject({ mint: 'sol', claimer: 'fee_claimer', valid_from: '2026-11-25T21:10:00Z' });
    expect(swap('usdc')).toMatchObject({ mint: 'usdc', claimer: 'fee_claimer', valid_from: '2026-11-25T21:10:00Z' });
    expect(config.contracts[swap('sol').scan_account as string]).toBe('AKJRXDtaWtuc55tYUELTh7855GLUuWPG234AfkojYKBk');
    expect(config.contracts[swap('usdc').scan_account as string]).toBe('AT8SyZ9PRis8D6t91XEzN7ivvEcrdDfTCQTLVNhRRMwU');
    expect(config.contracts.fee_claimer).toBe('C1oVomP6h1TbAyP9KETVFFhgVYXw2KrUsnLvwDQSC5r9');
    expect(config.contracts[paramsOf('flow_usd.app_fees').scan_account as string]).toBe('4iWr1Pc2cjnPxTUwbfSUZRGX9ffMAZwqpWyorfca2faN');
    expect(paramsOf('flow_usd.app_fees')).toMatchObject({ fee_wallet: 'app_fee_wallet', valid_from: '2026-10-22T00:00:00Z' });

    // The lists in chain order, as the snapshot's Global and GlobalConfig hold them (the runs fail on any difference).
    const acct = (k: string) => Buffer.from(SNAPSHOT.accounts[k]!.data_b64, 'base64');
    const global = decodeGlobal(acct('pump_global'));
    const amm = decodeAmmGlobalConfig(acct('amm_global_config'));
    expect(config.contracts.pump_global).toBe(SNAPSHOT.accounts.pump_global!.address);
    expect(config.contracts.amm_global_config).toBe(SNAPSHOT.accounts.amm_global_config!.address);
    expect(named(paramsOf('flow_usd.curve_fees').vaults)).toEqual(global.buybackFeeRecipients);
    expect(named(paramsOf('flow_usd.curve_fees').vaults)).toEqual(Array.from({ length: 8 }, (_, i) => SNAPSHOT.accounts[`buyback_vault_${i + 1}`]!.address));
    expect(named(swap('sol').recipients)).toEqual(amm.protocolFeeRecipients);
    expect(swap('usdc').recipients).toEqual(swap('sol').recipients);
    expect(named(paramsOf('flow_usd.mayhem_fees').reserved)).toEqual(global.reservedFeeRecipients);
    expect(config.contracts[paramsOf('flow_usd.curve_fees').sweeper as string]).toBe('4zmJQ6KQXftutXjLAHJFmgANchhPD98Tm9vpNe3zogGP');
    expect(config.contracts[paramsOf('flow_usd.mayhem_fees').agent as string]).toBe('Gygj9QQby4j2jryqyqBHvLP7ctv2SaANgh4sCb69BUpA');
    expect(named(['fee_wallet', 'cashback', 'treasury', 'buyback'].map((k) => paramsOf('flow_usd.terminal_fees')[k]))).toEqual([
      'J5XGHmzrRmnYWbmw45DbYkdZAU2bwERFZ11qCDXPvFB5', 'DoAsxPQgiyAxyaJNvpAAUb2ups6rbJRdYrCPyWxwRxBb', 'GKFwoagcyRMbgTurc11uSkzrh79AgrL72bF6M7JJaMvu', '78hoB7emUo7zF5kdNf9TFxzpLRKCy8Jgft5cu69Byuax',
    ]);
    // Terminal's USDC leg (R31): J5XGH's USDC account, the two forward destinations, the swap pool, the residual cap.
    const term = paramsOf('flow_usd.terminal_fees');
    expect(named([term.usdc_account, ...(term.usdc_destinations as string[]), term.swap_pool])).toEqual([
      'HDyBe6nbKzQ4cndSYTxZJkVFycP26QdKfyPryfqLYvis', '899bwzifM2yhweQcM7hvPAFRv3ju2wGdhPuycBnS4aVW', 'Y112HnGYngcMG6NX6wLSUUzKKJeqzKaGRz8V6fSu198', 'Gf7sXMoP8iRw4iiXmJ1nq4vxcRycbGXy5RL8a8LnTd3v',
    ]);
    expect(term.max_direct_usdc_per_day).toBe(10000);

    // The burn-wallet monitors moved to the wallets that burn now (rows of the old two kept, not configured).
    for (const k of ['burn_wallet_a_pump', 'burn_wallet_b_pump']) expect(config.metrics[k], k).toBeUndefined();
    expect(config.metrics.buyback_wallet_pump!.source).toEqual({ type: 'adapter', name: 'solana.owner_balance', params: { mint: 'token', owner: 'buyback_wallet' } });
    expect(config.metrics.terminal_buyback_wallet_pump!.source).toEqual({ type: 'adapter', name: 'solana.owner_balance', params: { mint: 'token', owner: 'terminal_buyback' } });
    expect(config.contracts.buyback_wallet).toBe('2ifjKjqtETDeHXKsrRxeKWUuwUtXxNS4HepT6eftj6Qz');
  });

  it('v2 block shape: an income_statement with the plan line ids', () => {
    // Income statement v2 (Phase 2 Task 2), beside reporting for one release: the plan's line ids, which the v2 report and
    // the parity map key on. A revenue line a use line passes on with the same name is `<name>_rev` (ruling R8).
    expect(statementShape(config.income_statement)).toEqual({
      category: 'launchpad',
      scope: 'protocol_share_only',
      window_days: 91,
      revenue: ['curve', 'pumpswap_sol', 'pumpswap_usdc', 'app', 'mayhem', 'terminal'],
      cost_of_revenue: ['creators', 'lps'],
      holders: ['buyback'],
      remainder: 'protocol',
      of: {},
    });
    // Phase 3 R6 (spec §6, plan decision 1): each measured line from its own reach, the statement from 2026-10-17.
    const is = config.income_statement!;
    expect(is.history_start).toBe('2026-10-17');
    expect(Object.fromEntries(is.revenue.map((l) => [l.id, [l.metric ?? null, l.started ?? null]]))).toEqual({
      curve: ['flow_usd.curve_fees', '2026-10-17'], pumpswap_sol: ['flow_usd.pumpswap_fees_sol', '2026-11-26'], pumpswap_usdc: ['flow_usd.pumpswap_fees_usdc', '2026-11-26'],
      app: ['flow_usd.app_fees', '2026-10-22'], mayhem: ['flow_usd.mayhem_fees', '2026-10-17'], terminal: ['flow_usd.terminal_fees', '2026-10-17'],
    });
    // Ruling R25 (Mike): no not_measured revenue line, so the total is a figure; what RPC can't read is stated in the
    // curve line's label (revenue lines carry no note), which the report shows with the revenue section.
    expect(is.revenue.some((l) => l.not_measured !== undefined)).toBe(false);
    expect(is.revenue[0]!.label).toBe("bonding-curve protocol fee (0.95%). Revenue coverage: Measured: curve, PumpSwap (WSOL+USDC), app, Mayhem, Terminal — about 89% of DefiLlama's pump total over 2026-12-01..07. Not read (no per-product RPC source): USDC/other-quote curve fees, graduation fees (~$0.4k/day), Perps.");
  });

  it('plans the Solana readers, the price and its check, the circulating owners, the unlocks and the revenue lines, and no EVM scan', () => {
    const plan = buildPlan(config);
    expect(plan.needsRpc).toBe(false);
    expect(plan.flowGroups).toEqual([]);
    expect(plan.batches.map((b) => b.sourceId)).toEqual(expect.arrayContaining([
      'adapter:price.token', 'adapter:price.token_check', 'adapter:solana.supply_less_owners', 'adapter:solana.owners_balance', 'adapter:solana.token_supply',
      'adapter:solana.supply_burn_daily', 'adapter:solana.owner_balance', 'adapter:schedule.unlocks_next_year',
      'adapter:pump.curve_fees_daily', 'adapter:pump.pumpswap_fees_daily', 'adapter:pump.mayhem_fees_daily', 'adapter:pump.terminal_fees_daily', 'adapter:pump.app_fees_daily',
    ]));
    expect(plan.batches.map((b) => b.sourceId).filter((id) => id.startsWith('defillama'))).toEqual([]); // R6 (RET-22)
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

  it('fetches on-chain days with no anomaly, and reports the burn and the unlocks (the revenue lines are tested in tests/ingest/adapters.pump.test.ts)', async () => {
    const supplyNow = 827.6e9;
    const w = world(supplyNow);
    await seedPumpPrices(w.db);
    // The onboarding backfill eleven days ago (only the flows: its supply reading would be out of line with the seeded ones),
    // then a daily supply reading each morning since.
    await fetchAsset(w.db, { config, hash: 'backfill' }, new Date(NOW.getTime() - 11 * DAY), w.deps, { backfillDays: 362, metrics: ['flow_usd.buyback', 'flow_tokens.buyback'] });
    await seedReadings(w.db, 10, supplyNow);
    // The revenue lines read Solana fee accounts this fake RPC does not serve (their adapters have their own fixture tests).
    const r = await fetchAsset(w.db, loadAsset(ROOT, 'pump'), NOW, w.deps, { metrics: Object.keys(config.metrics).filter((m) => !(m in REVENUE)) });
    expect(r.sources.filter((s) => s.status !== 'ok').map((s) => [s.sourceId, s.error])).toEqual([]);
    expect(r.anomalies).toEqual([]);
    expect(r.sources.flatMap((s) => s.crossChecks).map((c) => [c.metricKey, c.ok])).toEqual([['price_usd', true]]); // CoinGecko's total check is gone (Phase 3 R1)
    expect(w.http.calls.filter((c) => /llama\.fi/.test(new URL(c.url).host)).map((c) => c.url)).toEqual([]); // Phase 3 R1, R6
    const rows = async (m: string) => await listActiveObservations(w.db, 'pump', m);
    expect((await rows('price_usd')).at(-1)!.value).toBe(PRICE); // the vault reserves x USDC/USD (Task 6b), no CoinGecko
    // The last 7 completed days are on-chain: 1B PUMP a day at 0.005 = 5M USD.
    const last7 = (await rows('flow_usd.buyback')).filter((o) => o.periodDays === 1).slice(-7);
    expect(last7.map((o) => Math.round(o.value))).toEqual(Array(7).fill(5_000_000));
    expect(last7.every((o) => o.source === 'api')).toBe(true);
    expect(w.http.calls.filter((c) => c.url.includes('market_chart'))).toEqual([]); // priced from the chain rows (Phase 3 R2)
    expect((await rows('buyback_wallet_pump')).at(-1)!.value).toBe(0);
    expect(await rows('burn_wallet_a_pump')).toEqual([]); // retired in R6
    // On chain (Phase 3 R3): the mint less the six owners; the N5 check (R4) reads what is subtracted, no watch on a first read.
    expect((await rows('circulating_supply')).at(-1)!.value).toBeCloseTo(supplyNow - RESERVED_SUM, 1);
    expect((await rows('reserved_balance')).at(-1)!.value).toBeCloseTo(RESERVED_SUM, 1);
    expect(r.watch).toEqual([]);
    expect(w.http.calls.filter((c) => /coingecko|pump\.fun/.test(c.url))).toEqual([]);
    // Task 4 review M1: circulating_supply and reserved_balance subtract and sum the same six owners; one run asks each
    // once (the run's request cache, withRunCache), as it asks the two burning wallets once.
    const ownerReads = w.http.calls.filter((c) => (c.body as { method?: string } | undefined)?.method === 'getTokenAccountsByOwner').map((c) => String((c.body as { params: unknown[] }).params[0]));
    expect(ownerReads.sort()).toEqual([...Object.keys(RESERVED), config.contracts.buyback_wallet, config.contracts.terminal_buyback].sort());

    // The burn's last day (the revenue lines start on 2026-10-17 and were not fetched here).
    const report = await loadHolderYieldReport(w.db, config, '2026-10-15');
    const rep = report.incomeStatement!; // Task 11b: the v2 statement (v1 retired)
    expect(rep.holderFlow.lines).toEqual([expect.objectContaining({ id: 'buyback', bucket: 'burn', haircut: 0 })]);
    expect(rep.yields.dilutionLines).toEqual([{ id: 'unlocks', tokensPerYear: expect.closeTo(82.5e9, -6), yield: expect.closeTo(82.5e9 / supplyNow, 6) }]);
  });

  it('renders the income statement for the fixture day 2026-12-05: one line per product, a numeric revenue total (Phase 3 R6, ruling R25)', async () => {
    const db = testDb();
    // The scoping's full-day figures (tests/fixtures/pump/day-totals.json), as the adapters write them: SOL lines at an
    // illustrative 56.3 USD/SOL (spec M6/M7's SOL-to-USD ratio), PumpSwap's recipient half x 10000 / (10000 - 5000), USDC at par.
    const totals = JSON.parse(readFileSync(fileURLToPath(new URL('../fixtures/pump/day-totals.json', import.meta.url)), 'utf8'));
    const D = '2026-12-05';
    const SOL_USD = 56.3;
    const usd: Record<string, number> = {
      'flow_usd.curve_fees': totals.curve[D].total_sol * SOL_USD,
      'flow_usd.pumpswap_fees_sol': totals.pumpswap_claims[D].wsol_recipient_half * 2 * SOL_USD,
      'flow_usd.pumpswap_fees_usdc': totals.pumpswap_claims[D].usdc_recipient_half * 2,
      'flow_usd.app_fees': totals.app_fee_usdc[D],
      'flow_usd.mayhem_fees': totals.mayhem_sol[D] * SOL_USD,
      'flow_usd.terminal_fees': totals.terminal_sol[D] * SOL_USD,
      'flow_usd.buyback': 166.8e6 * PRICE, // the day's supply drop (spec M11) at the test's PUMP price
      'flow_tokens.buyback': 166.8e6,
    };
    // Every day from each line's start (pump.yaml `started`; the burn from 2026-10-17, its DefiLlama days purged at rollout)
    // to D carries D's figure, as the backfill would leave the store (R6-H).
    const started: Record<string, string> = Object.fromEntries(config.income_statement!.revenue.filter((l) => l.metric).map((l) => [l.metric!, l.started!]));
    const end = `${addDays(D, 1)}T00:00:00.000Z`; // a daily row sits at the end of its day
    for (const [m, v] of Object.entries(usd)) {
      for (let d = started[m] ?? '2026-10-17'; d <= D; d = addDays(d, 1)) {
        const at = `${addDays(d, 1)}T00:00:00.000Z`;
        await insertObservation(db, { provenance: testProvenance('onchain'), assetId: 'pump', metricKey: m, observedAt: at, periodDays: 1, value: v, fetchedAt: at });
      }
    }
    for (const [m, v] of [['price_usd', PRICE], ['total_supply', 827.6e9], ['circulating_supply', 403.51e9], ['unlocks_next_year', 82.5e9]] as const) {
      await insertObservation(db, { provenance: testProvenance('onchain'), assetId: 'pump', metricKey: m, observedAt: end, value: v, fetchedAt: end });
    }
    const st = (await loadHolderYieldReport(db, config, D)).incomeStatement!;
    if (process.env.PUMP_PRINT_STATEMENT === '1') console.log(JSON.stringify(st, null, 1));
    // Each young line is a run rate over its own days: the day's figure x 365.
    const lines = Object.fromEntries(st.revenue.lines.map((l) => [l.id, [l.annualized, l.daysMeasured]]));
    const yr = (m: string) => expect.closeTo(usd[m]! * 365, 4);
    expect(lines).toEqual({
      curve: [yr('flow_usd.curve_fees'), 50], pumpswap_sol: [yr('flow_usd.pumpswap_fees_sol'), 10], pumpswap_usdc: [yr('flow_usd.pumpswap_fees_usdc'), 10],
      app: [yr('flow_usd.app_fees'), 45], mayhem: [yr('flow_usd.mayhem_fees'), 50], terminal: [yr('flow_usd.terminal_fees'), 50],
    });
    // Ruling R25: every revenue line is measured, so the total is their sum (and the coverage label renders with it).
    expect(st.revenue.notMeasured).toEqual([]);
    expect(st.revenue.annualized).toBeCloseTo(Object.values(lines).reduce((a, [v]) => a + (v as number), 0), 0);
    expect(st.revenue.lines[0]!.label).toMatch(/^bonding-curve protocol fee \(0\.95%\)\. Revenue coverage: Measured: .* about 89% of DefiLlama's pump total over 2026-12-01\.\.07\. Not read/);
    expect(st.window).toMatchObject({ windowDays: 91, since: '2026-10-17' });
    expect(st.holders.lines.map((l) => l.id)).toEqual(['buyback']);
    expect(st.holderFlow.lines[0]).toMatchObject({ id: 'buyback', bucket: 'burn' });
    // The burn's rows start 2026-10-17 once its DefiLlama days are purged, and a holders line takes no `started`: the
    // holder flow is not a figure until a full 91-day window exists (2027-01-15), as stated in the T8 report.
    expect([st.holders.lines[0]!.annualized, st.holderFlow.gross]).toEqual([null, null]);
    expect(st.provenance.thirdParty).toEqual([]);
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
