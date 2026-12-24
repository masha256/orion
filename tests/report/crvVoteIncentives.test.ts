import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { reportLines } from '../../src/cli/commands/report.js';
import { loadAsset } from '../../src/config/load.js';
import type { Db } from '../../src/db/connection.js';
import { insertObservation } from '../../src/db/observations.js';
import { addDays } from '../../src/ingest/time.js';
import { fetchedProvenance } from '../../src/provenance/locator.js';
import { insertRegistryRow, listRegistry } from '../../src/db/registry.js';
import { assetReportDay, fullBody } from '../../src/push/body.js';
import type { IsV2 } from '../../src/report/incomeStatement.js';
import { lastCompleteReportDay, loadHolderYieldReport } from '../../src/report/load.js';
import { useTestDb } from '../helpers/db.js';

/**
 * `report yield crv` with the vote incentives as a daily flow (Phase 3 R7, RET-372): what it shows between the deploy and
 * the end of the claims backfill. The release order rests on these cases: a missing day blanks total holder flow (it never
 * falls back to fees alone), and the default report day is the newest day the incentives have.
 */

const testDb = useTestDb();
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const loaded = loadAsset(ROOT, 'crv');
const asset = loaded.config;
const VOTE = 'flow_usd.vote_incentives';
const DAY = '2026-12-23';
const year = (perDay: number) => perDay * 365;

/** `n` daily rows of `value` ending on `last`, with the provenance the metric's own source writes. */
async function flow(db: Db, metricKey: string, last: string, n: number, value: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const at = `${addDays(last, 1 - i)}T00:00:00.000Z`;
    await insertObservation(db, { provenance: fetchedProvenance(loaded, metricKey), assetId: 'crv', metricKey, observedAt: at, periodDays: 1, value, fetchedAt: at });
  }
}

/** CRV as a deploy finds it: 200 days of its other flows and today's levels, no vote-incentive row. */
async function deployed(): Promise<Db> {
  const db = testDb();
  await flow(db, 'flow_usd.fees', DAY, 200, 900);
  await flow(db, 'flow_usd.curve_treasury', DAY, 200, 100);
  await flow(db, 'flow_usd.protocol_revenue', DAY, 200, 1000);
  const at = `${addDays(DAY, 1)}T01:00:00.000Z`;
  for (const [metricKey, value] of [['price_usd', 0.5], ['total_supply', 2_000_000], ['circulating_supply', 1_500_000], ['staked_supply', 800_000], ['locked_supply', 800_000], ['emission_rate_annual', 100_000]] as const) {
    await insertObservation(db, { provenance: fetchedProvenance(loaded, metricKey), assetId: 'crv', metricKey, observedAt: at, value, fetchedAt: at });
  }
  return db;
}

/** Every figure built on the vote incentives, as the report JSON carries it. */
async function figures(db: Db, day?: string) {
  const r = await loadHolderYieldReport(db, asset, day);
  const is = r.incomeStatement!;
  const line = is.belowLine.lines.find((l) => l.id === 'vote_incentives')!;
  return {
    day: r.day, line: line.annualized, lineGrowth: line.growth.annualized, belowLine: is.belowLine.toHolders, gross: is.holderFlow.gross, net: is.holderFlow.net,
    netOfDilution: is.holderFlow.netOfDilution, cash: is.holderFlow.byBucket.cash, fromRevenue: is.holderFlow.fromRevenue, fromBelowLine: is.holderFlow.fromBelowLine,
    yield: is.yields.shareholder, multiple: is.multiples.mcapToHolderFlow.total, perToken: is.perToken.holderFlow.total,
    revenue: is.revenue.annualized, holders: is.holders.annualized, payout: is.ratios.payoutRatio, flags: is.flags, notes: r.notes, thirdParty: is.provenance.thirdParty, sources: is.provenance.sources,
    text: reportLines(r),
  };
}
const FEES_ONLY = { revenue: year(1000), holders: year(900), payout: 0.9, fromRevenue: year(900) };
const BLANK = {
  line: null, lineGrowth: null, belowLine: null, gross: null, net: null, netOfDilution: null, fromBelowLine: null, yield: null, multiple: null, perToken: null,
  cash: { gross: null, net: null, yield: null, fromRevenue: year(900), fromBelowLine: null },
};

describe('report yield crv before and during the claims backfill', () => {
  it('no row: the default report fails, naming why; for a named day total holder flow is blank, not fees only', async () => {
    const db = await deployed();
    expect(await lastCompleteReportDay(db, asset)).toBeNull();
    await expect(loadHolderYieldReport(db, asset)).rejects.toThrow('crv: no stored day for every report flow yet');
    // The snapshot asks for yesterday by name, so it publishes the blank report below.
    expect(await assetReportDay(db, ROOT, 'crv', DAY)).toEqual({ day: DAY, lagDays: 0 });
    const f = await figures(db, DAY);
    expect(f).toMatchObject({ day: DAY, ...BLANK, ...FEES_ONLY });
    expect(f.text.find((l) => l.startsWith('  holder flow:'))).toBe('  holder flow: gross n/a  net n/a  cash n/a (yield n/a)  from below the line n/a  growth pending (needs 2 windows of daily history)');
    // Nothing in the flags or the notes says the incentives are the missing series.
    expect([...f.flags, ...f.notes].filter((x) => /incentive/.test(x))).toEqual([]);
  });

  it('no row: the published snapshot body carries null holder flow, and the fees alone only where a field is the fees', async () => {
    const db = await deployed();
    await insertRegistryRow(db, 'crv', 'active', loaded.hash, { at: '2026-12-01T00:00:00.000Z', by: 'test', reason: null, releaseTag: null });
    const body = (await fullBody(db, ROOT, await listRegistry(db), DAY)) as { assets: Record<string, { report: { incomeStatement: IsV2 }; report_day: string; report_error: string | null }> };
    const crv = body.assets.crv!;
    expect([crv.report_day, crv.report_error]).toEqual([DAY, null]);
    const is = crv.report.incomeStatement;
    expect(is.holderFlow).toMatchObject({ gross: null, net: null, netOfDilution: null, fromBelowLine: null, byBucket: { cash: { gross: null, net: null, yield: null } } });
    expect(is.belowLine.toHolders).toBeNull();
    expect(is.yields).toMatchObject({ cash: null, shareholder: null, netShareholder: null, multiple: null });
    expect(is.multiples.mcapToHolderFlow).toEqual({ burn: null, hold: null, cash: null, total: null });
    expect(is.perToken.holderFlow).toEqual({ total: null, netOfDilution: null, byBucket: { burn: null, hold: null, cash: null } });
    expect(is.perToken.perTokenFdv.holderFlow).toEqual({ total: null, netOfDilution: null, byBucket: { burn: null, hold: null, cash: null } });
    // Every place the year's fees appear alone: the fee lines, the holders section (fees by definition) and the two
    // `fromRevenue` parts. No holder-flow total is among them.
    const at = (v: unknown, path: string): string[] =>
      v === year(900) ? [path] : v !== null && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => at(x, path === '' ? k : `${path}.${k}`)) : [];
    expect(at(crv.report, '').sort()).toEqual([
      'incomeStatement.holderFlow.byBucket.cash.fromRevenue', 'incomeStatement.holderFlow.fromRevenue', 'incomeStatement.holderFlow.lines.0.gross', 'incomeStatement.holderFlow.lines.0.net',
      'incomeStatement.holders.annualized', 'incomeStatement.holders.byBucket.cash.annualized', 'incomeStatement.holders.lines.0.annualized', 'incomeStatement.holders.lines.0.gross',
      'incomeStatement.holders.lines.0.net', 'incomeStatement.revenue.lines.0.annualized',
    ]);
  });

  it('90 of the 91 days: still blank, on the newest day', async () => {
    const db = await deployed();
    await flow(db, VOTE, DAY, 90, 500);
    expect(await figures(db)).toMatchObject({ day: DAY, ...BLANK, ...FEES_ONLY });
  });

  it('one day missing inside a full window blanks it too', async () => {
    const db = await deployed();
    await flow(db, VOTE, DAY, 40, 500);
    await flow(db, VOTE, addDays(DAY, -41), 60, 500);
    expect(await figures(db)).toMatchObject({ day: DAY, ...BLANK, ...FEES_ONLY });
  });

  it('91 days: the line and the total are figures; growth waits for 182', async () => {
    const db = await deployed();
    await flow(db, VOTE, DAY, 91, 500);
    const f = await figures(db);
    expect(f).toMatchObject({ day: DAY, ...FEES_ONLY, lineGrowth: null });
    expect(f.line).toBeCloseTo(year(500), 6);
    expect(f.gross).toBeCloseTo(year(1400), 6);
    expect(f.net).toBeCloseTo(year(900) + year(500) * 0.97, 6);
    await flow(db, VOTE, addDays(DAY, -91), 91, 400);
    expect((await figures(db)).lineGrowth).toBeCloseTo((500 / 400) ** (365 / 91) - 1, 9);
  });

  it('a nightly before the backfill writes only the oldest week, and the report day falls back to it', async () => {
    const db = await deployed();
    await flow(db, VOTE, addDays(DAY, -93), 7, 500); // what a first routine run stores (tests/assets/crv.ingest.test.ts)
    expect(await assetReportDay(db, ROOT, 'crv', DAY)).toEqual({ day: addDays(DAY, -93), lagDays: 93 });
    expect(await figures(db)).toMatchObject({ day: addDays(DAY, -93), line: null, gross: null });
  });

  it('the line reads priceBasis onchain_usd (the adapter priced each claim); the fee lines keep theirs', async () => {
    const db = await deployed();
    await flow(db, VOTE, DAY, 182, 500);
    const is = (await loadHolderYieldReport(db, asset)).incomeStatement!;
    const below = is.belowLine.lines.find((l) => l.id === 'vote_incentives')!;
    const holder = is.holderFlow.lines.find((l) => l.id === 'vote_incentives')!;
    expect([below.priceBasis, holder.priceBasis]).toEqual(['onchain_usd', 'onchain_usd']);
    expect(below.annualized).toBeCloseTo(year(500), 6);
    // Transfer scans seeded without token columns: still legacy.
    expect(is.holderFlow.lines.find((l) => l.id === 'vecrv_fees')!.priceBasis).toBe('legacy');
  });

  it('report yield crv provenance lists no third_party source', async () => {
    const db = await deployed();
    await flow(db, VOTE, DAY, 182, 500);
    const f = await figures(db);
    expect(f.thirdParty).toEqual([]);
    expect(f.sources).toEqual(['log_scan:chain.event_sum', 'log_scan:eip155:1']);
    expect([...f.flags, ...f.sources].filter((x) => /third_party|llama/.test(x))).toEqual([]);
  });
});
