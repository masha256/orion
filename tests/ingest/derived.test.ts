import { afterEach, describe, expect, it } from 'vitest';
import { parseAssetYaml } from '../../src/config/load.js';
import { getProvenanceByIds, insertObservation, listActiveObservations } from '../../src/db/observations.js';
import { getAdapter, registerAdapter, type AdapterDef } from '../../src/ingest/adapters/registry.js';
import { checkRevenueStale } from '../../src/ingest/alerts.js';
import { burnMomentum, DERIVED_NAMES, flowAnnualized, levelGapPct } from '../../src/ingest/derived.js';
import { callKey } from '../helpers/fakeRpc.js';
import { STAKING, TOKEN } from '../helpers/ingestAsset.js';
import { buildPlan } from '../../src/ingest/plan.js';
import { fetchAsset } from '../../src/ingest/run.js';
import { addDays } from '../../src/ingest/time.js';
import type { OrionError } from '../../src/types.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { harness, NOW } from '../helpers/fetchHarness.js';
import { INGEST_ASSET_YAML } from '../helpers/ingestAsset.js';
import { useTestDb } from '../helpers/db.js';
import { TEST_PROVENANCE, testProvenance } from '../helpers/provenance.js';

const testDb = useTestDb();

const days = (first: string, values: number[]) => new Map(values.map((v, i) => [addDays(first, i), v] as const));
const iso = (day: string) => `${day}T00:00:00.000Z`;

describe('burnMomentum', () => {
  it('is the mean per day over a full window, for every day that has one', () => {
    expect(burnMomentum(days('2026-09-01', [10, 20, 30, 40]), 3)).toEqual([{ day: '2026-09-03', value: 20 }, { day: '2026-09-04', value: 30 }]);
  });
  it('writes nothing until the window is complete, and nothing across a gap', () => {
    expect(burnMomentum(days('2026-09-01', [10, 20]), 3)).toEqual([]);
    const gapped = days('2026-09-01', [10, 20, 30, 40, 50]);
    gapped.delete('2026-09-03');
    expect(burnMomentum(gapped, 2)).toEqual([{ day: '2026-09-02', value: 15 }, { day: '2026-09-05', value: 45 }]);
  });
  it('counts a zero-burn day as a real reading', () => {
    expect(burnMomentum(days('2026-09-01', [0, 0, 30]), 3)).toEqual([{ day: '2026-09-03', value: 10 }]);
  });
});

describe('flowAnnualized', () => {
  it('is the window sum scaled to a year, for every day that has a complete window', () => {
    // 10 + 20 + 30 = 60 over 3 days: 60 * 365 / 3 = 7300 per year.
    expect(flowAnnualized(days('2026-09-01', [10, 20, 30, 40]), 3)).toEqual([{ day: '2026-09-03', value: 7300 }, { day: '2026-09-04', value: 10950 }]);
  });
  it('writes nothing until the window is complete, and nothing across a gap', () => {
    expect(flowAnnualized(days('2026-09-01', [10, 20]), 3)).toEqual([]);
    const gapped = days('2026-09-01', [10, 20, 30, 40, 50]);
    gapped.delete('2026-09-03');
    expect(flowAnnualized(gapped, 2)).toEqual([{ day: '2026-09-02', value: 5475 }, { day: '2026-09-05', value: 16425 }]);
  });
  it('is a registered derived name', () => {
    expect(DERIVED_NAMES).toEqual(['burn_momentum', 'flow_annualized', 'level_gap_pct']);
  });
});

// Phase 3 R3 (Ruling R3): the N5 WATCH checks, a level against a first-party level of the same run, in percent.
describe('level_gap_pct', () => {
  const GAP = (params: string, extra = '') =>
    INGEST_ASSET_YAML.replace(
      '  staker_emission_share: { type: level, unit: ratio, staleness_days: 30 }',
      '  staker_emission_share: { type: level, unit: ratio, staleness_days: 30 }\n' +
        `  supply_gap: { type: level, unit: pct, staleness_days: 3, monitor_only: true, source: { type: derived, name: level_gap_pct, params: ${params} }${extra} }`,
    );
  const OK = GAP('{ a: circulating_supply, b: total_supply }', ', watch: { outside: [ -50, 0 ] }');
  const refusal = (yaml: string): string => {
    try {
      parseAssetYaml(yaml);
    } catch (err) {
      return `${(err as OrionError).code}: ${(err as Error).message}`;
    }
    return '';
  };

  it('is (a / b - 1) x 100, and none when b is 0', () => {
    expect(levelGapPct(60, 100)).toBeCloseTo(-40, 12);
    expect(levelGapPct(1_582_336_065, 1_588_069_374)).toBeCloseTo(-0.361, 3); // CRV: ours less the treasury vs Curve's
    expect(levelGapPct(766_849_970.42, 766_849_970.42)).toBe(0);
    expect(levelGapPct(5, 0)).toBeNull();
  });

  it('loads with { a, b } two level metrics read this run, on a monitor-only level', () => {
    expect(OK).not.toBe(INGEST_ASSET_YAML);
    expect(refusal(OK)).toBe('');
    expect(parseAssetYaml(OK).config.metrics.supply_gap.source).toEqual({ type: 'derived', name: 'level_gap_pct', params: { a: 'circulating_supply', b: 'total_supply' } });
  });

  it('refuses unknown keys, a or b not a level metric of the asset, the same metric twice, and a gap that is not a monitor-only level', () => {
    expect(refusal(GAP('{ a: circulating_supply, b: total_supply, days: 3 }'))).toMatch(/^invalid_asset_config: .*metrics\.supply_gap: level_gap_pct takes only "a" and "b", not "days"/);
    expect(refusal(GAP('{ a: circulating_supply }'))).toMatch(/metrics\.supply_gap: level_gap_pct "b" must name a level metric/);
    expect(refusal(GAP('{ a: circulating_supply, b: nope }'))).toMatch(/level_gap_pct "b": unknown metric "nope"/);
    expect(refusal(GAP('{ a: flow_usd.fees, b: total_supply }'))).toMatch(/level_gap_pct "a": "flow_usd.fees" is a flow metric, not a level/);
    expect(refusal(GAP('{ a: revenue_run_rate_usd, b: total_supply }'))).toMatch(/level_gap_pct "a": "revenue_run_rate_usd" must be read this run/);
    // Task 4 review M4: a constant is not read either; a check against it is no first-party check.
    const PINNED = '  pinned_supply: { type: level, unit: tokens, staleness_days: 3, source: { type: constant, value: 100, note: "a fixed figure" } }\n';
    expect(refusal(GAP('{ a: circulating_supply, b: pinned_supply }').replace('  supply_gap:', `${PINNED}  supply_gap:`))).toMatch(/level_gap_pct "b": "pinned_supply" must be read this run \(a source, not derived or constant\)/);
    expect(refusal(GAP('{ a: supply_gap, b: total_supply }'))).toMatch(/level_gap_pct "a" cannot be the gap metric itself/);
    expect(refusal(GAP('{ a: total_supply, b: total_supply }'))).toMatch(/level_gap_pct "a" and "b" must be different metrics/);
    expect(refusal(GAP('{ a: circulating_supply, b: total_supply }').replace('unit: pct, staleness_days: 3, monitor_only: true,', 'unit: pct, staleness_days: 3,'))).toMatch(/level_gap_pct is a check: the metric must be monitor_only/);
    // The other derived kinds keep their params (no load-time rule added for them).
    expect(refusal(GAP('{ a: circulating_supply, b: total_supply }').replace('name: level_gap_pct', 'name: burn_momentum'))).toBe('');
  });

  it('writes the gap from this run\'s two readings, derived provenance with both inputs, and the outside watch fires off the band', async () => {
    const h = harness(testDb(), { loaded: parseAssetYaml(OK) });
    const r = await fetchAsset(h.db, h.loaded, NOW, h.deps);
    expect(r.sources.find((s) => s.sourceId === 'derived:level_gap_pct')).toMatchObject({ status: 'ok', metricsWritten: ['supply_gap'] });
    const rows = await listActiveObservations(h.db, 'mini', 'supply_gap');
    expect(rows).toHaveLength(1);
    expect(rows[0].value).toBeCloseTo(-40, 12); // coingecko 60 vs the chain's 150 - 50
    expect(rows[0]).toMatchObject({ periodDays: null, sourceDetail: 'derived level_gap_pct(circulating_supply 60 / total_supply 100)' });
    // One input is an API reading: the row says so (R10.7) and reads back as api.
    expect(rows[0].source).toBe('api');
    const [p] = await getProvenanceByIds(h.db, [rows[0].id]);
    expect(p).toMatchObject({ method: 'derived', sourceType: 'derived', formula: 'level_gap_pct@1' });
    expect(p.locator).toEqual({ metrics: ['circulating_supply', 'total_supply'], params: { a: 'circulating_supply', b: 'total_supply' }, input_origin: 'api' });
    expect(r.watch).toEqual([]);
    const tight = parseAssetYaml(OK.replace('outside: [ -50, 0 ]', 'outside: [ -1.5, 0.5 ]'));
    const again = await fetchAsset(h.db, tight, NOW, h.deps);
    expect(again.watch).toEqual([expect.objectContaining({ metric: 'supply_gap', rule: 'outside' })]);
    expect(again.watch[0].value).toBeCloseTo(-40, 12);
  });

  it('writes nothing (a note, no failure) when either side has no reading this run, and fails on a zero b', async () => {
    const h = harness(testDb(), { loaded: parseAssetYaml(OK), calls: { [callKey(TOKEN, 'totalSupply')]: new Error('execution reverted') } });
    const r = await fetchAsset(h.db, h.loaded, NOW, h.deps);
    expect(r.sources.find((s) => s.sourceId === 'derived:level_gap_pct')).toMatchObject({ status: 'ok', metricsWritten: [], notes: ['supply_gap: skipped, total_supply gave no reading this run'] });
    expect(await listActiveObservations(h.db, 'mini', 'supply_gap')).toEqual([]);
    // A monitor-only tokens level may read 0 (validateReading): the gap over it is refused, never Infinity.
    const HELD = '  staking_held: { type: level, unit: tokens, staleness_days: 3, monitor_only: true, source: { type: contract_read, contract: staking, function: totalSupply, decimals: 18 } }\n';
    const withHeld = GAP('{ a: circulating_supply, b: staking_held }').replace('  supply_gap:', `${HELD}  supply_gap:`);
    const zero = harness(testDb(), { loaded: parseAssetYaml(withHeld), calls: { [callKey(STAKING, 'totalSupply')]: 0n } });
    const z = await fetchAsset(zero.db, zero.loaded, NOW, zero.deps);
    expect(z.sources.find((s) => s.sourceId === 'derived:level_gap_pct')).toMatchObject({ status: 'failed', error: 'supply_gap: level_gap_pct: staking_held is 0; no gap' });
    expect(await listActiveObservations(zero.db, 'mini', 'supply_gap')).toEqual([]);
  });

  // Task 4 review I1: a first-party side (LINK's supply.chain.link) is the only metric of its monitor-only source. When
  // it fails every run, the gap only skips with a note; the source's failure streak is the signal, so a source that
  // feeds a side of a watched gap is not exempt from it as a monitor-only source. Ruling R14: only those sides; a plain
  // watched monitor-only metric (LIT's app_fee_share, PUMP's reserved_balance) stays exempt as before.
  describe('the failure streak of a source that feeds a watched check', () => {
    const ISSUER_URL = 'https://issuer.test/supply';
    const ISSUER_ID = `http_json:${ISSUER_URL}`;
    const ISSUER = `  issuer_circulating: { type: level, unit: tokens, staleness_days: 3, monitor_only: true, source: { type: http_json, url: "${ISSUER_URL}", path: circulating }%WATCH% }\n`;
    const withIssuer = (issuerWatch: string, gapExtra: string) =>
      GAP('{ a: circulating_supply, b: issuer_circulating }', gapExtra).replace('  supply_gap:', `${ISSUER.replace('%WATCH%', issuerWatch)}  supply_gap:`);
    const streaks = async (yaml: string): Promise<string[][]> => {
      const h = harness(testDb(), { loaded: parseAssetYaml(yaml), routes: { [ISSUER_URL]: new Error('HTTP 503') } });
      const out: string[][] = [];
      for (const attempt of [0, 1, 2]) {
        const r = await fetchAsset(h.db, h.loaded, new Date(NOW.getTime() + attempt * 86_400_000), h.deps);
        expect(r.sources.find((s) => s.sourceId === ISSUER_ID)?.status).toBe('failed');
        out.push(r.anomalies.filter((a) => a.kind === 'source_failure_streak').map((a) => `${a.dedupeKey} ${a.severity}`));
      }
      return out;
    };

    it('raises the advisory streak on the third failure in a row of a side of a watched gap', async () => {
      expect(await streaks(withIssuer('', ', watch: { outside: [ -0.5, 0.5 ] }'))).toEqual([[], [], [`${ISSUER_ID} advisory`]]);
    });

    it('raises none for a watched monitor-only metric that is no side of a watched gap (Ruling R14)', async () => {
      const noGap = INGEST_ASSET_YAML.replace(
        '  staker_emission_share: { type: level, unit: ratio, staleness_days: 30 }',
        `  staker_emission_share: { type: level, unit: ratio, staleness_days: 30 }\n${ISSUER.replace('%WATCH%', ', watch: { change_pct: 1 }').trimEnd()}`,
      );
      expect(noGap).not.toBe(INGEST_ASSET_YAML);
      expect(await streaks(noGap)).toEqual([[], [], []]);
      // Its own watch on a side of an unwatched gap does not un-exempt it either.
      expect(await streaks(withIssuer(', watch: { change_pct: 1 }', ''))).toEqual([[], [], []]);
    });

    it('raises none when neither the side nor its gap has a watch (plain report data stays exempt)', async () => {
      expect(await streaks(withIssuer('', ''))).toEqual([[], [], []]);
    });
  });
});

describe('fetchAsset: a revenue run rate derived from an API-series flow', () => {
  const LLAMA_HYPE = 'https://api.llama.fi/summary/fees/hyperliquid';
  const unix = (day: string) => Date.parse(`${day}T00:00:00Z`) / 1000;
  const chart = (points: Record<string, number>) => ({ totalDataChart: Object.entries(points).map(([d, v]) => [unix(d), v]) });
  /** The HYPE fixture with its revenue derived from the buyback flow over 3 days, instead of entered by hand. */
  const yaml = readFileSync(fileURLToPath(new URL('../fixtures/hype.yaml', import.meta.url)), 'utf8').replace(
    'revenue_run_rate_usd: { type: level, unit: usd, staleness_days: 7, critical: true }',
    'revenue_run_rate_usd: { type: level, unit: usd, staleness_days: 7, critical: true, source: { type: derived, name: flow_annualized, params: { metric: flow_usd.buyback, days: 3 } } }',
  );

  it('writes the run rate at each day with a full window, with the api provenance of its input', async () => {
    const h = harness(testDb(), { loaded: parseAssetYaml(yaml), routes: { [LLAMA_HYPE]: chart({ '2026-09-14': 100, '2026-09-15': 110, '2026-09-16': 120, '2026-09-17': 130, '2026-09-18': 140 }) } });
    const r = await fetchAsset(h.db, h.loaded, NOW, h.deps);
    const rows = await listActiveObservations(h.db, 'hype', 'revenue_run_rate_usd');
    expect(rows.map((o) => [o.observedAt.slice(0, 10), o.value])).toEqual([['2026-09-17', (330 * 365) / 3], ['2026-09-18', (360 * 365) / 3], ['2026-09-19', (390 * 365) / 3]]);
    expect(rows[0]).toMatchObject({ source: 'api', periodDays: null, sourceDetail: 'derived flow_annualized(flow_usd.buyback, 3d)' });
    expect(r.sources.find((s) => s.sourceId === 'derived:flow_annualized')).toMatchObject({ status: 'ok', metricsWritten: ['revenue_run_rate_usd'] });
    const again = await fetchAsset(h.db, h.loaded, NOW, h.deps);
    expect(again.sources.find((s) => s.sourceId === 'derived:flow_annualized')!.notes).toEqual(['revenue_run_rate_usd: no new day with 3 complete days behind it']);
  });

  /** The same run rate over a first-party adapter's daily series (Phase 3 R5: HYPE revenue from its own API). */
  const fundBuys: AdapterDef = getAdapter('hype.fund_fee_buys_daily');
  afterEach(() => registerAdapter(fundBuys));
  const overAdapter = yaml.replace(
    'flow_usd.buyback: { type: flow, unit: usd, staleness_days: 7, critical: true, source: { type: defillama, slug: hyperliquid, data_type: dailyHoldersRevenue } }',
    'flow_usd.buyback: { type: flow, unit: usd, staleness_days: 7, critical: true, source: { type: adapter, name: hype.fund_fee_buys_daily, params: { pair: "@107", days: 5 } } }',
  );

  it('over a first-party adapter series: writes the run rate, records input_origin api in its locator, and reads it back as api (R10.7)', async () => {
    expect(overAdapter).not.toBe(yaml);
    const points = ['2026-09-14', '2026-09-15', '2026-09-16', '2026-09-17', '2026-09-18'].map((day, i) => ({ day, value: 100 + 10 * i }));
    registerAdapter({ ...fundBuys, run: async () => ({ kind: 'daily_series', points, detail: 'test fills' }) });
    const h = harness(testDb(), { loaded: parseAssetYaml(overAdapter) });
    const r = await fetchAsset(h.db, h.loaded, NOW, h.deps);
    expect(r.sources.find((s) => s.sourceId === 'derived:flow_annualized')).toMatchObject({ status: 'ok', metricsWritten: ['revenue_run_rate_usd'] });
    const rows = await listActiveObservations(h.db, 'hype', 'revenue_run_rate_usd');
    expect(rows.map((o) => [o.observedAt.slice(0, 10), o.value, o.source])).toEqual([
      ['2026-09-17', (330 * 365) / 3, 'api'], ['2026-09-18', (360 * 365) / 3, 'api'], ['2026-09-19', (390 * 365) / 3, 'api'],
    ]);
    expect(r.written.filter((w) => w.metricKey === 'revenue_run_rate_usd').map((w) => w.source)).toEqual(['api', 'api', 'api']);
    const [p] = await getProvenanceByIds(h.db, [rows[0].id]);
    // Merged into the configured locator: every key it had stays.
    expect(p).toMatchObject({ method: 'derived', sourceType: 'derived', formula: 'flow_annualized@1' });
    expect(p.locator).toEqual({ metrics: ['flow_usd.buyback'], params: { metric: 'flow_usd.buyback', days: 3 }, input_origin: 'api' });
  });

  it('reads a manual daily row that replaced a fetched day outside the revision window, so the window stays complete and the run rate moves', async () => {
    const h = harness(testDb(), { loaded: parseAssetYaml(yaml), routes: { [LLAMA_HYPE]: chart({ '2026-09-11': 100, '2026-09-12': 110, '2026-09-13': 9000, '2026-09-14': 130, '2026-09-15': 140, '2026-09-16': 150, '2026-09-17': 160, '2026-09-18': 170 }) } });
    await fetchAsset(h.db, h.loaded, NOW, h.deps);
    const at = (rows: Awaited<ReturnType<typeof listActiveObservations>>, day: string) => rows.find((o) => o.observedAt.startsWith(day))!.value;
    expect(at(await listActiveObservations(h.db, 'hype', 'revenue_run_rate_usd'), '2026-09-14')).toBe((9210 * 365) / 3);
    // The user replaces the 2026-09-13 artifact: a manual row at the day's end supersedes the API row.
    await insertObservation(h.db, { provenance: testProvenance('manual'), assetId: 'hype', metricKey: 'flow_usd.buyback', observedAt: '2026-09-14T00:00:00Z', periodDays: 1, value: 120, fetchedAt: NOW.toISOString() });
    const r = await fetchAsset(h.db, h.loaded, NOW, h.deps);
    // The day is behind the revision window and covered, so the flow source neither refills it nor refuses it as a conflict.
    expect(r.sources.filter((s) => s.sourceId.startsWith('defillama:'))).toMatchObject([{ status: 'ok', metricsWritten: [], conflicts: [] }]);
    expect(r.sources.find((s) => s.sourceId === 'derived:flow_annualized')).toMatchObject({ status: 'ok', metricsWritten: ['revenue_run_rate_usd'] });
    const rows = await listActiveObservations(h.db, 'hype', 'revenue_run_rate_usd');
    expect(at(rows, '2026-09-14')).toBe((330 * 365) / 3); // the windows that cover the replaced day are rewritten
    expect(at(rows, '2026-09-17')).toBe((420 * 365) / 3); // the others are untouched
    expect(rows).toHaveLength(6);
  });
});

describe('checkRevenueStale', () => {
  const index = [
    { observedAt: iso('2026-08-10'), value: 90 },
    { observedAt: iso('2026-08-16'), value: 100 },
    { observedAt: iso('2026-08-20'), value: 105 },
    { observedAt: iso('2026-09-19'), value: 140 },
  ];

  it('compares the latest index with the one nearest the disclosure, within seven days', () => {
    const found = checkRevenueStale(iso('2026-08-17'), index, 30)!;
    expect(found.moveAbsPct).toBeCloseTo(40, 9);
    expect(found.detail).toMatchObject({
      revenue_observed_at: iso('2026-08-17'), basis: 'near_disclosure', threshold_pct: 30,
      index_at_disclosure: { value: 100, observed_at: iso('2026-08-16') }, index_latest: { value: 140, observed_at: iso('2026-09-19') },
    });
    expect((found.detail.move_pct as number)).toBeCloseTo(40, 9);
  });

  it('stays quiet at or below the threshold, and fires on a fall as well as a rise', () => {
    expect(checkRevenueStale(iso('2026-08-17'), index, 40)).toBeNull();
    const fallen = [...index.slice(0, 3), { observedAt: iso('2026-09-19'), value: 60 }];
    expect(checkRevenueStale(iso('2026-08-17'), fallen, 30)!.detail.move_pct).toBeCloseTo(-40, 9);
  });

  it('falls back to the earliest index value when none is within seven days, and says so', () => {
    const found = checkRevenueStale(iso('2026-06-01'), index, 30)!;
    expect(found.detail).toMatchObject({ basis: 'earliest_available', index_at_disclosure: { value: 90, observed_at: iso('2026-08-10') } });
    expect(String(found.detail.note)).toMatch(/earliest available/);
  });

  it('has nothing to say without an index, with a single point, or with a non-positive base', () => {
    expect(checkRevenueStale(iso('2026-08-17'), [], 30)).toBeNull();
    expect(checkRevenueStale(iso('2026-08-17'), [index[1]], 30)).toBeNull();
    expect(checkRevenueStale(iso('2026-08-17'), [{ observedAt: iso('2026-08-17'), value: 0 }, index[3]], 30)).toBeNull();
  });
});

describe('fetchAsset: derived metrics and the stale-revenue alert', () => {
  const WITH_INDEX = INGEST_ASSET_YAML.replace(
    '  staker_emission_share: { type: level, unit: ratio, staleness_days: 30 }',
    '  staker_emission_share: { type: level, unit: ratio, staleness_days: 30 }\n' +
      '  usage_index: { type: level, unit: usd_per_day, staleness_days: 7, source: { type: derived, name: burn_momentum, params: { metric: flow_usd.fees_programmatic, days: 3 } } }',
  ).replace('revenue_run_rate_usd: { type: level, unit: usd, staleness_days: 60, critical: true }', 'revenue_run_rate_usd: { type: level, unit: usd, staleness_days: 60, critical: true, allow_provisional: true }');

  /** Stored daily rows for the programmatic flow: `values[i]` covers the day `first + i`. */
  const seedDaily = async (db: Parameters<typeof insertObservation>[0], first: string, values: number[]) => {
    for (const [i, value] of values.entries()) {
      await insertObservation(db, { provenance: testProvenance('onchain'), assetId: 'mini', metricKey: 'flow_usd.fees_programmatic', observedAt: addDays(first, i + 1), periodDays: 1, value, fetchedAt: NOW.toISOString() });
    }
  };

  it('validates derived names and params as configuration', async () => {
    const codeOf = async (fn: () => unknown) => Promise.resolve().then(fn).then(() => undefined, (e: unknown) => (e as OrionError).code);
    expect(await codeOf(() => buildPlan(parseAssetYaml(WITH_INDEX.replace('name: burn_momentum', 'name: nope')).config))).toBe('unknown_derived');
    const h = harness(testDb(), { loaded: parseAssetYaml(WITH_INDEX.replace('metric: flow_usd.fees_programmatic', 'metric: price_usd')) });
    expect(await codeOf(() => fetchAsset(h.db, h.loaded, NOW, h.deps))).toBe('invalid_source_config');
  });

  it('writes the index for every day with a full window and no index row yet, stamped at the period end', async () => {
    const h = harness(testDb(), { loaded: parseAssetYaml(WITH_INDEX) });
    await seedDaily(h.db, '2026-09-10', [30, 60, 90, 120, 150, 180]); // days 10..15; the scan then adds zeros for 16, 17, 18
    const r = await fetchAsset(h.db, h.loaded, NOW, h.deps);
    const index = await listActiveObservations(h.db, 'mini', 'usage_index');
    expect(index.map((o) => [o.observedAt.slice(0, 10), o.value])).toEqual([
      ['2026-09-13', 60], ['2026-09-14', 90], ['2026-09-15', 120], ['2026-09-16', 150], ['2026-09-17', 110], ['2026-09-18', 60], ['2026-09-19', 0],
    ]);
    expect(index[0]).toMatchObject({ source: 'onchain', periodDays: null, sourceDetail: 'derived burn_momentum(flow_usd.fees_programmatic, 3d)' });
    expect(r.sources.find((s) => s.sourceId === 'derived:burn_momentum')).toMatchObject({ status: 'ok', metricsWritten: ['usage_index'] });
    // Over transfer scans the locator is the configured one, with no input_origin key (R10.7: byte-identical provenance).
    const [p] = await getProvenanceByIds(h.db, [index[0].id]);
    expect(p.locator).toEqual({ metrics: ['flow_usd.fees_programmatic'], params: { metric: 'flow_usd.fees_programmatic', days: 3 } });

    const again = await fetchAsset(h.db, h.loaded, NOW, h.deps);
    expect(again.written.filter((w) => w.metricKey === 'usage_index')).toEqual([]);
    expect(again.sources.find((s) => s.sourceId === 'derived:burn_momentum')!.notes).toEqual(['usage_index: no new day with 3 complete days behind it']);
    expect(await listActiveObservations(h.db, 'mini', 'usage_index')).toHaveLength(7);
  });

  it('rewrites an index day whose window changed after a rescan, leaving days it does not cover untouched', async () => {
    const h = harness(testDb(), { loaded: parseAssetYaml(WITH_INDEX) });
    await seedDaily(h.db, '2026-09-10', [30, 60, 90, 120, 150, 180]); // days 10..15; the scan then adds zeros for 16, 17, 18
    await fetchAsset(h.db, h.loaded, NOW, h.deps);
    const before = await listActiveObservations(h.db, 'mini', 'usage_index');
    expect(before.map((o) => o.value)).toEqual([60, 90, 120, 150, 110, 60, 0]);
    const idBefore = new Map(before.map((o) => [o.observedAt, o.id]));

    // A --backfill-days rescan supersedes the stored row covering 2026-09-12 (period end 2026-09-13) with a different value.
    await insertObservation(h.db, {
      provenance: testProvenance('onchain'),
      assetId: 'mini', metricKey: 'flow_usd.fees_programmatic', observedAt: '2026-09-13', periodDays: 1, value: 999, fetchedAt: NOW.toISOString(),
    });

    const r = await fetchAsset(h.db, h.loaded, NOW, h.deps);
    const after = await listActiveObservations(h.db, 'mini', 'usage_index');
    const idAfter = new Map(after.map((o) => [o.observedAt, o.id]));

    // The three-day trailing windows ending 2026-09-12/13/14 (index days 2026-09-13/14/15) include the
    // changed day and are rewritten; the windows ending 15/16/17/18 do not include it and stay put.
    expect(after.map((o) => [o.observedAt.slice(0, 10), o.value])).toEqual([
      ['2026-09-13', 363], ['2026-09-14', 393], ['2026-09-15', 423], ['2026-09-16', 150], ['2026-09-17', 110], ['2026-09-18', 60], ['2026-09-19', 0],
    ]);
    for (const day of ['2026-09-13', '2026-09-14', '2026-09-15']) {
      expect(idAfter.get(`${day}T00:00:00.000Z`)).not.toBe(idBefore.get(`${day}T00:00:00.000Z`));
    }
    for (const day of ['2026-09-16', '2026-09-17', '2026-09-18', '2026-09-19']) {
      expect(idAfter.get(`${day}T00:00:00.000Z`)).toBe(idBefore.get(`${day}T00:00:00.000Z`));
    }
    expect(r.sources.find((s) => s.sourceId === 'derived:burn_momentum')).toMatchObject({ status: 'ok', metricsWritten: ['usage_index'] });
  });

  it('raises the advisory alert when usage has moved since the revenue disclosure, once per disclosure', async () => {
    const h = harness(testDb(), { loaded: parseAssetYaml(WITH_INDEX) });
    await seedDaily(h.db, '2026-09-10', [100, 100, 100, 100, 100, 100]);
    await insertObservation(h.db, {
      provenance: testProvenance('manual', true),
      assetId: 'mini', metricKey: 'revenue_run_rate_usd', observedAt: '2026-09-14', value: 1000, status: 'provisional',
      citationUrl: 'https://example.com', fetchedAt: NOW.toISOString(),
    });
    const r = await fetchAsset(h.db, h.loaded, NOW, h.deps);
    // index: 100 through 2026-09-16, then 66.7, 33.3, 0 as three zero-burn days roll in. Nearest the disclosure: 100. Latest: 0.
    const alert = r.anomalies.find((a) => a.kind === 'revenue_disclosure_stale')!;
    expect(alert).toMatchObject({ metricKey: 'revenue_run_rate_usd', severity: 'advisory', dedupeKey: '2026-09-14T00:00:00.000Z' });
    expect(alert.detail).toMatchObject({ basis: 'near_disclosure', threshold_pct: 30, index_at_disclosure: { value: 100 }, index_latest: { value: 0 } });
  });

  it('evaluates a dry run over the rows it would write, and writes none', async () => {
    const h = harness(testDb(), { loaded: parseAssetYaml(WITH_INDEX) });
    await seedDaily(h.db, '2026-09-10', [100, 100, 100, 100, 100, 100]);
    await insertObservation(h.db, { provenance: testProvenance('manual'), assetId: 'mini', metricKey: 'revenue_run_rate_usd', observedAt: '2026-09-14', value: 1000, fetchedAt: NOW.toISOString() });
    const r = await fetchAsset(h.db, h.loaded, NOW, h.deps, { dryRun: true });
    expect(await listActiveObservations(h.db, 'mini', 'usage_index')).toEqual([]);
    expect(r.written.filter((w) => w.metricKey === 'usage_index')).toHaveLength(7);
    expect(r.anomalies.find((a) => a.kind === 'revenue_disclosure_stale')).toMatchObject({ id: null });
  });

  describe('flow_annualized over several flows (metrics: [...])', () => {
    const SUMMED = INGEST_ASSET_YAML.replace(
      'revenue_run_rate_usd: { type: level, unit: usd, staleness_days: 60, critical: true }',
      'revenue_run_rate_usd: { type: level, unit: usd, staleness_days: 60, critical: true, source: { type: derived, name: flow_annualized, params: { metrics: [flow_usd.fees, flow_usd.fees_programmatic], days: 3 } } }',
    );
    const seed = async (db: Parameters<typeof insertObservation>[0], metricKey: string, first: string, values: number[]) => {
      for (const [i, value] of values.entries()) {
        await insertObservation(db, { provenance: testProvenance('onchain'), assetId: 'mini', metricKey, observedAt: addDays(first, i + 1), periodDays: 1, value, fetchedAt: NOW.toISOString() });
      }
    };

    it('sums the flows day by day, over days every flow has, and names them all in the detail', async () => {
      expect(SUMMED).not.toBe(INGEST_ASSET_YAML);
      const h = harness(testDb(), { loaded: parseAssetYaml(SUMMED) });
      await seed(h.db, 'flow_usd.fees', '2026-09-10', [10, 20, 30, 40]); // 10..13
      await seed(h.db, 'flow_usd.fees_programmatic', '2026-09-11', [1, 2, 3, 4]); // 11..14: day 10 has only one flow
      await fetchAsset(h.db, h.loaded, NOW, h.deps, { metrics: ['revenue_run_rate_usd'] });
      const rows = await listActiveObservations(h.db, 'mini', 'revenue_run_rate_usd');
      // Days with both flows: 11 (21), 12 (32), 13 (43). One full 3-day window, ending on the 13th: 96.
      expect(rows.map((o) => [o.observedAt.slice(0, 10), o.value])).toEqual([['2026-09-14', (96 * 365) / 3]]);
      expect(rows[0]).toMatchObject({ source: 'onchain', sourceDetail: 'derived flow_annualized(flow_usd.fees+flow_usd.fees_programmatic, 3d)' });
    });

    it('subtracts the minus flows day by day (a net rate, which can be negative), over days every flow has', async () => {
      const NET = SUMMED.replace('metrics: [flow_usd.fees, flow_usd.fees_programmatic]', 'metric: flow_usd.fees, minus: [flow_usd.fees_programmatic]');
      expect(NET).not.toBe(SUMMED);
      const h = harness(testDb(), { loaded: parseAssetYaml(NET) });
      await seed(h.db, 'flow_usd.fees', '2026-09-10', [10, 20, 30, 40]); // 10..13
      await seed(h.db, 'flow_usd.fees_programmatic', '2026-09-11', [1, 2, 300, 4]); // 11..14: day 10 has no minus row
      await fetchAsset(h.db, h.loaded, NOW, h.deps, { metrics: ['revenue_run_rate_usd'] });
      const rows = await listActiveObservations(h.db, 'mini', 'revenue_run_rate_usd');
      // Days with both: 11 (20 - 1), 12 (30 - 2), 13 (40 - 300). One full 3-day window, ending on the 13th: -213.
      expect(rows.map((o) => [o.observedAt.slice(0, 10), o.value])).toEqual([['2026-09-14', (-213 * 365) / 3]]);
      expect(rows[0]).toMatchObject({ source: 'onchain', sourceDetail: 'derived flow_annualized(flow_usd.fees-flow_usd.fees_programmatic, 3d)' });
    });

    it('refuses a bad minus list as configuration', async () => {
      const codeOf = async (yaml: string) => {
        const h = harness(testDb(), { loaded: parseAssetYaml(yaml) });
        return fetchAsset(h.db, h.loaded, NOW, h.deps, { metrics: ['revenue_run_rate_usd'] }).then(() => undefined, (e: unknown) => (e as OrionError).code);
      };
      const NET = (minus: string) => SUMMED.replace('metrics: [flow_usd.fees, flow_usd.fees_programmatic]', `metric: flow_usd.fees, minus: ${minus}`);
      expect(await codeOf(NET('[]'))).toBe('invalid_source_config');
      expect(await codeOf(NET('[flow_usd.fees]'))).toBe('invalid_source_config'); // subtracts what it sums
      expect(await codeOf(NET('[price_usd]'))).toBe('invalid_source_config'); // not a flow
      expect(await codeOf(NET('flow_usd.fees_programmatic'))).toBe('invalid_source_config'); // not a list
    });

    it('refuses a bad list as configuration', async () => {
      const codeOf = async (yaml: string) => {
        const h = harness(testDb(), { loaded: parseAssetYaml(yaml) });
        return fetchAsset(h.db, h.loaded, NOW, h.deps, { metrics: ['revenue_run_rate_usd'] }).then(() => undefined, (e: unknown) => (e as OrionError).code);
      };
      expect(await codeOf(SUMMED.replace('metrics: [flow_usd.fees, flow_usd.fees_programmatic]', 'metrics: [flow_usd.fees]'))).toBe('invalid_source_config');
      expect(await codeOf(SUMMED.replace('metrics: [flow_usd.fees, flow_usd.fees_programmatic]', 'metrics: [flow_usd.fees, flow_usd.fees]'))).toBe('invalid_source_config');
      expect(await codeOf(SUMMED.replace('metrics: [flow_usd.fees, flow_usd.fees_programmatic]', 'metrics: [flow_usd.fees, price_usd]'))).toBe('invalid_source_config');
      expect(await codeOf(SUMMED.replace('metrics: [flow_usd.fees, flow_usd.fees_programmatic]', 'metric: flow_usd.fees, metrics: [flow_usd.fees, flow_usd.fees_programmatic]'))).toBe('invalid_source_config');
    });
  });

  it('does nothing for an asset without a usage_index metric', async () => {
    const h = harness(testDb());
    const r = await fetchAsset(h.db, h.loaded, NOW, h.deps);
    expect(r.sources.some((s) => s.sourceId.startsWith('derived:'))).toBe(false);
    expect(r.anomalies).toEqual([]);
  });
});
