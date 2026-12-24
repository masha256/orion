import { MS_PER_DAY } from '../types.js';
import { DEFAULT_API_FLOW_BACKFILL_DAYS } from './apiFlow.js';
import { addDays, utcDay } from './time.js';
import type { SourceContext } from './types.js';

/**
 * The days a gap-filling flow adapter reads in one run (`planFlowDays`: the pool scan and chain.event_sum), and the
 * metric whose stored series sets them (`metricOf`: those two and the pump adapters, which plan their own days).
 */

/** JSON with sorted object keys: equal content gives an equal string. */
export const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
};

/** The metric whose source carries these params (identity first, then equal content). */
export function metricOf(ctx: SourceContext, name: string, params: Record<string, unknown>): string {
  const metrics = Object.entries(ctx.asset.metrics) as [string, { source?: { type: string; name?: string; params?: unknown } }][];
  const same = metrics.filter(([, d]) => d.source?.type === 'adapter' && d.source.name === name && d.source.params === params);
  if (same.length === 1) return same[0][0];
  const want = canonical(params);
  const equal = metrics.filter(([, d]) => d.source?.type === 'adapter' && d.source.name === name && canonical(d.source.params) === want);
  if (equal.length === 1) return equal[0][0];
  throw new Error(`no single metric of ${ctx.asset.id} reads ${name} with these params (${equal.length} do)`);
}

export interface DayPlan {
  days: string[];
  remainingMissing: number;
}

/**
 * The completed UTC days to read this run: every day of [today − window, yesterday] that `metricKey`'s series lacks
 * (`ctx.storedFlowDays`) plus the 3 revision days (yesterday, −1, −2), never before `since`; oldest first, at most
 * `maxScanDays`. window = the run's `--backfill-days`, else the asset's `ingest.backfill_days` capped at
 * DEFAULT_API_FLOW_BACKFILL_DAYS. `remainingMissing` counts the missing days the cap left out.
 */
export async function planFlowDays(ctx: SourceContext, metricKey: string, opts: { since: string | null; maxScanDays: number }): Promise<DayPlan> {
  const { since, maxScanDays } = opts;
  const today = utcDay(Date.parse(ctx.nowIso));
  const yesterday = addDays(today, -1);
  const window = ctx.backfillDays ?? Math.min(ctx.asset.ingest?.backfill_days ?? DEFAULT_API_FLOW_BACKFILL_DAYS, DEFAULT_API_FLOW_BACKFILL_DAYS);
  const from = utcDay(Date.parse(ctx.nowIso) - window * MS_PER_DAY);
  const stored = ctx.storedFlowDays ? await ctx.storedFlowDays(metricKey) : new Set<string>();
  const ok = (d: string) => since === null || d >= since;
  const missing: string[] = [];
  for (let d = from; d <= yesterday; d = addDays(d, 1)) if (ok(d) && !stored.has(d)) missing.push(d);
  const revision = [-2, -1, 0].map((k) => addDays(yesterday, k)).filter(ok);
  const all = [...new Set([...missing, ...revision])].sort();
  if (all.length === 0) throw new Error(`no completed day to scan: since ${since} is after yesterday (${yesterday})`);
  const days = all.slice(0, maxScanDays);
  const chosen = new Set(days);
  return { days, remainingMissing: missing.filter((d) => !chosen.has(d)).length };
}
