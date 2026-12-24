import { describe, expect, it } from 'vitest';
import { metricOf, planFlowDays } from '../../src/ingest/dayPlan.js';
import type { SourceContext } from '../../src/ingest/types.js';

/** The flow-day planner shared by the pool scan and chain.event_sum (Phase 3 R7, RET-368). */

const NOW = '2026-11-27T12:00:00.000Z'; // D = 2026-11-27, yesterday = D-1 = 2026-11-26
const METRIC = 'flow_usd.x';

interface World {
  backfillDays?: number;
  /** The asset's `ingest.backfill_days`. */
  assetDays?: number;
  stored?: Record<string, string[]>;
  metrics?: Record<string, unknown>;
}
const ctxOf = (w: World): SourceContext =>
  ({
    asset: { id: 'x', metrics: w.metrics ?? {}, ingest: { backfill_days: w.assetDays } },
    nowIso: NOW,
    ...(w.backfillDays !== undefined ? { backfillDays: w.backfillDays } : {}),
    ...(w.stored ? { storedFlowDays: async (m: string) => new Set(w.stored![m] ?? []) } : {}),
  }) as unknown as SourceContext;

describe('planFlowDays', () => {
  it('plans missing days oldest first plus three revision days', async () => {
    const plan = await planFlowDays(ctxOf({ backfillDays: 7, stored: { [METRIC]: ['2026-11-22'] } }), METRIC, { since: null, maxScanDays: 14 });
    expect(plan).toEqual({ days: ['2026-11-20', '2026-11-21', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26'], remainingMissing: 0 });
  });

  it('plans the three revision days again when they are stored', async () => {
    const stored = { [METRIC]: ['2026-11-21', '2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26'] };
    const plan = await planFlowDays(ctxOf({ backfillDays: 7, stored }), METRIC, { since: null, maxScanDays: 14 });
    expect(plan).toEqual({ days: ['2026-11-20', '2026-11-24', '2026-11-25', '2026-11-26'], remainingMissing: 0 });
  });

  it('without storedFlowDays every day of the window is missing', async () => {
    const plan = await planFlowDays(ctxOf({ backfillDays: 5 }), METRIC, { since: null, maxScanDays: 4 });
    expect(plan).toEqual({ days: ['2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25'], remainingMissing: 1 });
  });

  it('caps at maxScanDays and counts the rest', async () => {
    const plan = await planFlowDays(ctxOf({ backfillDays: 7, stored: { [METRIC]: ['2026-11-22'] } }), METRIC, { since: null, maxScanDays: 2 });
    expect(plan).toEqual({ days: ['2026-11-20', '2026-11-21'], remainingMissing: 4 });
  });

  it('since drops earlier days', async () => {
    const plan = await planFlowDays(ctxOf({ backfillDays: 7, stored: {} }), METRIC, { since: '2026-11-25', maxScanDays: 14 });
    expect(plan).toEqual({ days: ['2026-11-25', '2026-11-26'], remainingMissing: 0 });
  });

  it('throws when since is after yesterday', async () => {
    await expect(planFlowDays(ctxOf({ backfillDays: 7, stored: {} }), METRIC, { since: '2026-11-27', maxScanDays: 14 })).rejects.toThrow(
      'no completed day to scan: since 2026-11-27 is after yesterday (2026-11-26)',
    );
  });

  it('without a backfill the window is the asset backfill_days, at most 90', async () => {
    const count = async (w: World) => (await planFlowDays(ctxOf({ ...w, stored: {} }), METRIC, { since: null, maxScanDays: 1000 })).days.length;
    expect(await count({ assetDays: 10 })).toBe(10);
    expect(await count({ assetDays: 100 })).toBe(90);
    expect(await count({})).toBe(90);
    expect(await count({ assetDays: 10, backfillDays: 100 })).toBe(100);
  });
});

describe('metricOf', () => {
  const adapter = (params: unknown) => ({ source: { type: 'adapter', name: 'a.b', params } });

  it('finds the metric by the same params, then by equal content in any key order', () => {
    const params = { p: 1, q: [2] };
    const ctx = ctxOf({ metrics: { one: adapter(params), two: adapter({ p: 1, q: [2] }), three: adapter({ p: 3, q: { r: 1, s: 2 } }) } });
    expect(metricOf(ctx, 'a.b', params)).toBe('one');
    expect(metricOf(ctx, 'a.b', { q: { s: 2, r: 1 }, p: 3 })).toBe('three');
  });

  it('throws when no metric or several carry the params', () => {
    const ctx = ctxOf({ metrics: { one: adapter({ p: 1 }), two: adapter({ p: 1 }) } });
    expect(() => metricOf(ctx, 'a.b', { p: 1 })).toThrow('no single metric of x reads a.b with these params (2 do)');
    expect(() => metricOf(ctx, 'a.b', { p: 2 })).toThrow('(0 do)');
  });
});
