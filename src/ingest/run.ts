import type { LoadedAsset } from '../config/load.js';
import type { PriceEntry } from '../prices/config.js';
import type { MetricDef } from '../config/schema.js';
import { isChainSource } from '../config/sources.js';
import { findStandingAnomaly, raiseAnomaly } from '../db/anomalies.js';
import { chainHourPrices, MS_PER_HOUR } from '../db/prices.js';
import { makePriceDeps, writeChainPrices } from '../prices/writer.js';
import type { WriteResult } from '../prices/types.js';
import type { Db } from '../db/connection.js';
import type { DayBlockCache } from '../db/dayBlocks.js';
import { getCursor } from '../db/fetchCursors.js';
import { emptySourceOutcome, insertFetchRun, recentSourceStatuses, type FetchOutcome, type SourceOutcome } from '../db/fetchRuns.js';
import { insertObservation, listActiveObservations } from '../db/observations.js';
import { latestLevel } from '../observations/select.js';
import { fetchedProvenance } from '../provenance/locator.js';
import { INPUT_ORIGIN_KEY, originOf } from '../provenance/origin.js';
import { responseDigest, type Json, type Provenance } from '../provenance/types.js';
import type { SourceType } from '../report/sourceTypes.js';
import { MS_PER_DAY, OrionError, STD_METRICS } from '../types.js';
import { adapterNeedsRpc, getAdapter } from './adapters/registry.js';
import { checkRevenueStale, REVENUE_STALE_MOVE_PCT, type IndexPoint } from './alerts.js';
import { coveredDays, DEFAULT_API_FLOW_BACKFILL_DAYS, DEFILLAMA_REVISION_DAYS, seriesOriginOf, writeApiFlow } from './apiFlow.js';
import { writePeriodicPayments } from './periodic.js';
import { compareLevel, compareMonthly } from './crosscheck.js';
import { derivedFunction, levelGapPct, type DerivedName } from './derived.js';
import { CHAIN_DRY_RUN_SOURCE, scanFlowGroup, type ChainPriceWriter } from './flow.js';
import { buildPlan, hasSources, type FlowGroup, type SourceBatch } from './plan.js';
import { sourceId } from './sourceId.js';
import { getSourceHandler } from './sources/registry.js';
import { addDays, monthOf, utcDay } from './time.js';
import { chainRpcFor } from './transport/chainRpcEnv.js';
import { CHAINS } from './transport/chains.js';
import { withRunCache, type HttpTransport } from './transport/http.js';
import type { BlockRef, RpcFactory, RpcTransport } from './transport/rpc.js';
import {
  contractResolver, failed, type DailyPoint, type RaisedAnomaly, type ReadingResult, type SourceContext, type SourceRequest, type WrittenObservation,
} from './types.js';
import { evaluateWatches, previousLevelIn, watchSnapshot, type WatchFiring } from './watch.js';

/** Used when the asset's rpc_url_env variable is not set. A chain with no keyless default (Ethereum) is absent. */
export const DEFAULT_RPC_URLS: Record<number, string> = Object.fromEntries(
  Object.values(CHAINS).flatMap((c) => (c.defaultRpcUrl === null ? [] : [[c.id, c.defaultRpcUrl]])),
);

export interface FetchDeps {
  http: HttpTransport;
  rpcFactory: RpcFactory;
  env: Record<string, string | undefined>;
  sleep(ms: number): Promise<void>;
  now(): Date;
  /** The day-boundary block cache of a chain (N9). Unset: every scan searches its boundaries. */
  dayBlocks?: (chainId: number) => DayBlockCache;
  /**
   * The chain price writer a transfer scan ensures its hours with. Unset: writeChainPrices over this run's transports
   * (makePriceDeps: the price chains' RPC URLs from `env`, `rpcFactory`, `http`) and the prices.yaml the asset was loaded
   * with (LoadedAsset.prices; none: every ref is unknown_price_ref).
   */
  priceWriter?: ChainPriceWriter;
  /**
   * The RPC factory the `price.*` adapters' other-chain and off-chain reads use (their Ethereum USD feed at its head).
   * Unset: `rpcFactory`. A caller that wraps `rpcFactory` to capture the fetch's block passes the unwrapped one here,
   * so a price read's head is never taken for the fetch's block.
   */
  priceRpcFactory?: RpcFactory;
}

/** FetchDeps' price writer: the injected one, else writeChainPrices bound to the run's transports and prices.yaml. */
export function priceWriterOf(deps: FetchDeps, prices: ReadonlyMap<string, PriceEntry> | undefined): ChainPriceWriter {
  if (deps.priceWriter) return deps.priceWriter;
  return async (db, refs, fromHourMs, toHourMs, opts = {}) => {
    const priceDeps = makePriceDeps(deps.env, { rpcFactory: deps.rpcFactory, prices: prices ?? new Map(), http: deps.http, now: deps.now() });
    return await writeChainPrices(db, priceDeps, refs, fromHourMs, toHourMs, { ...(opts.dryRun ? { dryRun: true } : {}), ...(opts.signal ? { signal: opts.signal } : {}) });
  };
}

export interface FetchOptions {
  metrics?: string[];
  /** Scan this many days back, ignoring the cursor. Default: resume from the cursor, or the asset's backfill_days on a first run. */
  backfillDays?: number;
  adopt?: boolean;
  dryRun?: boolean;
  onProgress?: (line: string) => void;
}

export interface FetchResult {
  assetId: string;
  dryRun: boolean;
  fetchRunId: number | null;
  outcome: FetchOutcome;
  startedAt: string;
  endedAt: string;
  sources: SourceOutcome[];
  written: WrittenObservation[];
  anomalies: RaisedAnomaly[];
  /** Watched monitor-only metrics that moved, computed on dry runs too. Never an anomaly. */
  watch: WatchFiring[];
  /**
   * The price check breaches this run's own chain price writes completed (flow scans, PUMP's burn days), each once, in
   * ref then hour order: the caller posts them (plan P5: the job that wrote a row posts its breach; never an anomaly).
   * Absent when there are none (always on a dry run).
   */
  priceBreaches?: WriteResult['breaches'];
}

/**
 * Null when a fetched value may be stored. A reading that is not finite, or a supply or price that
 * is not positive, is a source failure, never an observation. One exception: a `constant` source may state a structural
 * zero in tokens (UNI has no staking: staked supply 0), since it is written in the asset file, not read from a source.
 * Another: a monitor-only balance in tokens may read 0 (PUMP's burn wallets hold nothing between burns); it is display
 * data, so a zero is a true reading, not a source failure.
 */
export function validateReading(def: MetricDef, value: number, opts: { signed?: boolean } = {}): string | null {
  if (!Number.isFinite(value)) return `${value} is not a finite number`;
  if (def.type === 'level') {
    if (def.unit === 'ratio') return value >= 0 && value <= 1 ? null : `ratio ${value} is outside [0, 1]`;
    if (value === 0 && def.source?.type === 'constant' && (def.unit === 'tokens' || def.unit === 'tokens_per_year')) return null;
    if (value === 0 && def.monitor_only === true && def.unit === 'tokens') return null;
    return value > 0 ? null : `${value} is not positive`;
  }
  // A signed flow (ruling R16: HYPE's supply burn and fee inflow, written as measured, never clamped) may be negative.
  if (opts.signed === true) return null;
  return value >= 0 ? null : `${value} is negative`;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function markFailed(outcome: SourceOutcome, text: string): void {
  outcome.status = 'failed';
  outcome.error = outcome.error === null ? text : `${outcome.error}; ${text}`;
}

/**
 * An unlisted sender degrades the group's critical metrics; with none critical, its first metric. A group that feeds only
 * monitor-only metrics (report series such as protocol revenue) raises nothing: monitor-only data never raises an anomaly.
 */
function unlistedAnomalyMetrics(loaded: LoadedAsset, group: FlowGroup): string[] {
  const metrics = group.members.map((m) => m.metricKey).filter((k) => loaded.config.metrics[k].monitor_only !== true);
  if (metrics.length === 0) return [];
  const critical = metrics.filter((k) => loaded.config.metrics[k].critical);
  return critical.length > 0 ? critical : [metrics[0]];
}

/**
 * The metric's stored daily rows (a transfer scan's, an API series', or a manual correction of one day), keyed by the UTC
 * day each one covers. A manual daily row is the user's replacement of a fetched day (a source artifact, say): it
 * supersedes the fetched row, so the derivation reads it in that row's place instead of seeing a gap.
 */
async function storedDailyFlow(db: Db, assetId: string, metricKey: string): Promise<Map<string, number>> {
  const days = new Map<string, number>();
  for (const o of await listActiveObservations(db, assetId, metricKey)) {
    if (o.periodDays === 1) days.set(utcDay(new Date(o.observedAt).getTime() - MS_PER_DAY), o.value);
  }
  return days;
}

/**
 * The flow metrics flow_annualized subtracts (`minus`, optional): a net rate, e.g. what a treasury pays out less what it
 * buys back (SKY). The result can be negative. Each must differ from the summed flows.
 */
function minusMetricsOf(metricKey: string, name: DerivedName, params: Record<string, unknown>, summed: string[]): string[] {
  const minus = params.minus;
  if (minus === undefined) return [];
  if (name !== 'flow_annualized') throw new OrionError('invalid_source_config', `metrics.${metricKey}: only flow_annualized takes "minus"`);
  if (!Array.isArray(minus) || minus.length < 1 || !minus.every((m) => typeof m === 'string') || new Set(minus).size !== minus.length || minus.some((m) => summed.includes(m))) {
    throw new OrionError('invalid_source_config', `metrics.${metricKey}: ${name} "minus" must list one or more different flow metrics, none of them summed`);
  }
  return minus as string[];
}

/** The flow metric(s) a derived level reads: `metric` (one name) or, for flow_annualized, `metrics` (two or more). */
function flowMetricsOf(metricKey: string, name: DerivedName, params: Record<string, unknown>): string[] {
  const one = params.metric;
  const many = params.metrics;
  if (one !== undefined && many !== undefined) {
    throw new OrionError('invalid_source_config', `metrics.${metricKey}: ${name} takes "metric" or "metrics", not both`);
  }
  if (many === undefined) {
    if (typeof one !== 'string') throw new OrionError('invalid_source_config', `metrics.${metricKey}: ${name} needs "metric" to name a flow metric`);
    return [one];
  }
  if (name !== 'flow_annualized') throw new OrionError('invalid_source_config', `metrics.${metricKey}: only flow_annualized sums several flows`);
  if (!Array.isArray(many) || many.length < 2 || !many.every((m) => typeof m === 'string') || new Set(many).size !== many.length) {
    throw new OrionError('invalid_source_config', `metrics.${metricKey}: ${name} "metrics" must list two or more different flow metrics`);
  }
  return many as string[];
}

/**
 * Since 0006 a row's origin is derived from its provenance (`originOf`), never stored: a level or schedule reading whose
 * own stamp would read back differently is refused rather than stored under the wrong origin (a code bug: an adapter
 * missing from, or declared wrong in, ADAPTER_ORIGINS). Null when they agree. A derived row carries its inputs' origin
 * in its locator instead (R10.7), and the series writers' stamp is checked per adapter in tests/provenance/adapterOrigins.test.ts.
 */
function originMismatch(stamp: 'onchain' | 'api', p: Provenance): string | null {
  const origin = originOf(p);
  return origin === stamp ? null : `origin_mismatch: the reading is ${stamp} but its provenance (${p.method}, ${p.sourceType}) reads back as ${origin}; nothing was written`;
}

/** Rows read from an API (first party, third party or market data) carry a digest of the slice they were taken from. */
const API_TYPES: ReadonlySet<SourceType> = new Set(['first_party_api', 'third_party', 'market_data']);

/** A metric whose primary source reads the chain at the run's block (chain levels, an RPC adapter). */
function readsChainAt(def: MetricDef): boolean {
  const s = def.source;
  return s !== undefined && (isChainSource(s) || (s.type === 'adapter' && adapterNeedsRpc(s)));
}

function readsChain(batch: SourceBatch): boolean {
  return batch.requests.some((r) => isChainSource(r.source) || (r.source.type === 'adapter' && adapterNeedsRpc(r.source)));
}

export async function fetchAsset(db: Db, loaded: LoadedAsset, now: Date, deps: FetchDeps, opts: FetchOptions = {}): Promise<FetchResult> {
  const asset = loaded.config;
  /** A fetched row's provenance: config rung, locator and chain, plus what this read measured. */
  const provenanceOf = (metricKey: string, read: { slice?: Json }, extra: Partial<Provenance> = {}): Provenance => {
    const p = fetchedProvenance(loaded, metricKey, extra);
    const atBlock = block !== null && readsChainAt(asset.metrics[metricKey]) ? { blockFrom: Number(block.number), blockTo: Number(block.number) } : {};
    // The raw response slice the value was read from; a source that exposes none (a combined read) leaves it null.
    const digest = API_TYPES.has(p.sourceType) ? { responseDigest: responseDigest(read.slice) } : {};
    return { ...p, ...atBlock, ...digest };
  };
  if (!hasSources(asset)) throw new OrionError('no_sources', `assets/${asset.id}.yaml defines no metric source; there is nothing to fetch`);
  const plan = buildPlan(asset, { metrics: opts.metrics });
  const startedAt = now.toISOString();
  const dryRun = opts.dryRun ?? false;
  // Before anything is written: a watch compares this fetch's rows with what was stored.
  const watchBefore = await watchSnapshot(asset, (metricKey) => listActiveObservations(db, asset.id, metricKey));

  let rpc: RpcTransport | null = null;
  let block: BlockRef | null = null;
  let chainError: string | null = null;
  if (plan.needsRpc) {
    const ingest = asset.ingest!; // buildPlan guarantees it
    const url = deps.env[ingest.rpc_url_env] ?? DEFAULT_RPC_URLS[ingest.chain_id];
    if (!url) throw new OrionError('missing_rpc_url', `set ${ingest.rpc_url_env}: there is no default RPC URL for chain ${ingest.chain_id}`);
    rpc = deps.rpcFactory(url, ingest.chain_id);
    try {
      block = await rpc.latestBlock();
    } catch (err) {
      chainError = `could not read the latest block: ${message(err)}`;
    }
  }

  // How far back an adapter that pages an API's history reads: --backfill-days, or the asset's backfill on the first fetch
  // of an adapter flow (no cursor yet), so a new asset's first routine run fills its window instead of its last few days.
  // Per batch (RET-274): only the batch whose own flow has no cursor gets the long read. A flow that never writes a cursor
  // (periodic payments, HYPE's reserve yield) must not widen every other adapter's read on every run.
  const firstFlowBatches = new Set<string>();
  for (const b of plan.batches) {
    for (const r of b.requests) {
      if (r.role === 'primary' && r.source.type === 'adapter' && asset.metrics[r.metricKey].type === 'flow' && !(await getCursor(db, asset.id, `${b.sourceId}>${r.metricKey}`))) {
        firstFlowBatches.add(b.sourceId);
        break;
      }
    }
  }
  const historyDaysFor = (sourceId: string): number | undefined =>
    opts.backfillDays ?? (firstFlowBatches.has(sourceId) ? (asset.ingest?.backfill_days ?? DEFAULT_API_FLOW_BACKFILL_DAYS) : undefined);
  const runHttp = withRunCache(deps.http);
  // The breaches of this run's own price writes, by ref|hour (one post each), and the batch whose adapter is running (a
  // price write's chain errors are noted on it).
  const priceBreaches = new Map<string, WriteResult['breaches'][number]>();
  const keepBreaches = (list: WriteResult['breaches']) => {
    for (const b of list) priceBreaches.set(`${b.ref}|${b.hourMs}|${b.check}`, b);
  };
  let runningBatch: string | null = null;
  const ctx: SourceContext = {
    asset, nowIso: startedAt, http: runHttp, rawHttp: deps.http, rpc, block, env: deps.env, contract: contractResolver(asset),
    observations: async (metricKey) => await listActiveObservations(db, asset.id, metricKey),
    // Ensured first through the run's price writer, as a flow scan ensures its hours (Task 6 fix C): a dry run computes
    // them in memory (R19) and they rank with the stored rows.
    chainHourPrices: async (tokenRef, fromMs, toMs) => {
      const fromHourMs = Math.ceil(fromMs / MS_PER_HOUR) * MS_PER_HOUR;
      const toHourMs = Math.floor(toMs / MS_PER_HOUR) * MS_PER_HOUR;
      // Nothing to write with (no injected writer, and the ref is not in the asset's prices.yaml): the stored rows only.
      if (fromHourMs >= toHourMs || (!deps.priceWriter && !loaded.prices?.has(tokenRef))) return await chainHourPrices(db, tokenRef, fromMs, toMs);
      const w = await priceWriterOf(deps, loaded.prices)(db, [tokenRef], fromHourMs, toHourMs, { dryRun });
      if (runningBatch !== null) {
        for (const e of w.errors) outcomeOf(runningBatch).notes.push(`chain prices: ${e.chain} stopped at ${new Date(e.hourMs).toISOString()}: ${e.error}`);
      }
      keepBreaches(w.breaches);
      const nowIso = now.toISOString();
      const extra = (w.rows?.[tokenRef] ?? []).map((r) => ({ ts: r.ts, priceUsd: r.priceUsd, source: CHAIN_DRY_RUN_SOURCE, fetchedAt: nowIso }));
      return await chainHourPrices(db, tokenRef, fromMs, toMs, extra);
    },
    // The price.* adapters: prices.yaml and the price chains' transports (a ref off the asset's chain, the off-chain venues).
    ...(loaded.prices ? { prices: loaded.prices, priceDeps: makePriceDeps(deps.env, { rpcFactory: deps.priceRpcFactory ?? deps.rpcFactory, prices: loaded.prices, http: runHttp, now }) } : {}),
    // A run's --backfill-days applies to every batch; a first fetch's long read rides on `firstFetchCtx` (historyDaysFor).
    ...(opts.backfillDays !== undefined ? { backfillDays: opts.backfillDays } : {}),
    // R22: only an explicit --backfill-days run lifts a scan-day cap; `firstFetchCtx` inherits false (its window is the default).
    explicitBackfill: opts.backfillDays !== undefined,
    // Any chain's transport, one per chain, through the unwrapped factory the price reads use: a caller that wraps
    // rpcFactory to capture the fetch's block (levels, refresh) must never take another chain's head for it.
    rpcFor: chainRpcFor(deps.env, deps.priceRpcFactory ?? deps.rpcFactory),
    // The days the series writer reads back as the metric's own (its origin's one-day rows): what a gap-filling adapter
    // (the pool scan) has left to read.
    storedFlowDays: (metricKey) => coveredDays(db, asset.id, metricKey),
  };
  // The context of the batches whose own adapter flow has no cursor yet: the asset's first-fetch backfill.
  const firstFetchCtx: SourceContext = firstFlowBatches.size > 0 ? { ...ctx, backfillDays: asset.ingest?.backfill_days ?? DEFAULT_API_FLOW_BACKFILL_DAYS } : ctx;

  const outcomes = new Map<string, SourceOutcome>();
  const outcomeOf = (id: string): SourceOutcome => {
    let o = outcomes.get(id);
    if (!o) {
      o = emptySourceOutcome(id);
      outcomes.set(id, o);
    }
    return o;
  };
  const written: WrittenObservation[] = [];
  const anomalies: RaisedAnomaly[] = [];
  const raise = async (a: Omit<RaisedAnomaly, 'id' | 'status'>): Promise<void> => {
    if (dryRun) {
      // Nothing is written; report what a real run would do: an acknowledged condition stays acknowledged.
      const standing = await findStandingAnomaly(db, { assetId: asset.id, ...a });
      anomalies.push({ id: null, status: standing?.status === 'acknowledged' ? 'acknowledged' : 'open', ...a });
      return;
    }
    const row = await raiseAnomaly(db, { assetId: asset.id, ...a, seenAt: startedAt });
    anomalies.push({ id: row.id, status: row.status === 'acknowledged' ? 'acknowledged' : 'open', ...a });
  };

  // 1. Fetch phase: one batch at a time. A thrown handler fails its whole batch and nothing else.
  const readings = new Map<SourceRequest, ReadingResult>();
  for (const batch of plan.batches) {
    outcomeOf(batch.sourceId);
    let results: ReadingResult[];
    if (chainError !== null && readsChain(batch)) {
      results = batch.requests.map(() => failed(chainError));
    } else {
      runningBatch = batch.sourceId;
      try {
        // One shared context per read length: adapters cache per context object (pool.ts, price.ts WeakMaps).
        const batchCtx = opts.backfillDays === undefined && firstFlowBatches.has(batch.sourceId) ? firstFetchCtx : ctx;
        results = await getSourceHandler(batch.requests[0].source.type).fetch(batch.requests, batchCtx);
      } catch (err) {
        if (err instanceof OrionError) throw err; // configuration error
        results = batch.requests.map(() => failed(message(err)));
      } finally {
        runningBatch = null;
      }
    }
    batch.requests.forEach((r, i) => readings.set(r, results[i] ?? failed('the source returned no result for this request')));
  }

  // 2. Primaries: validate, then write through insertObservation with the source's own timestamp. A flow whose primary
  //    is an API's daily series (defillama) is written as daily rows under a cursor, like a transfer scan.
  const primaryValue = new Map<string, number>();
  const scannedDaily = new Map<string, DailyPoint[]>();
  for (const batch of plan.batches) {
    for (const r of batch.requests) {
      if (r.role !== 'primary') continue;
      const outcome = outcomeOf(batch.sourceId);
      const result = readings.get(r)!;
      if (!result.ok) {
        markFailed(outcome, `${r.metricKey}: ${result.error}`);
        continue;
      }
      if (result.value.kind === 'daily_series' && (r.source.type === 'defillama' || r.source.type === 'adapter') && asset.metrics[r.metricKey].type === 'flow') {
        const def = asset.metrics[r.metricKey];
        // Ruling R16: only an adapter that declares its series signed may write a negative day.
        const signed = r.source.type === 'adapter' && getAdapter(r.source.name).signed?.(r.source.params) === true;
        // An adapter's warnings (drift, a chain-day priced 95-99%): one advisory anomaly per key per run, whether or not
        // the days are written (the existing kind: adding one needs a migration).
        const warned = new Set<string>();
        for (const w of result.value.warnings ?? []) {
          if (warned.has(w.dedupeKey)) continue;
          warned.add(w.dedupeKey);
          await raise({ kind: 'cross_check_mismatch', metricKey: r.metricKey, dedupeKey: w.dedupeKey, severity: 'advisory', detail: w.detail });
        }
        try {
          const flow = await writeApiFlow({
            db, asset, configHash: loaded.hash, metricKey: r.metricKey, scanKey: `${batch.sourceId}>${r.metricKey}`, points: result.value.points, detail: result.value.detail, now,
            backfillDays: opts.backfillDays ?? (r.source.type === 'defillama' ? r.source.backfill_days : historyDaysFor(batch.sourceId)) ?? DEFAULT_API_FLOW_BACKFILL_DAYS, rescan: opts.backfillDays !== undefined,
            revisionDays: r.source.type === 'defillama' ? (r.source.revision_days ?? DEFILLAMA_REVISION_DAYS) : getAdapter(r.source.name).revisionDays?.(r.source.params),
            adopt: opts.adopt ?? false, dryRun, outcome, validate: (value) => validateReading(def, value, { signed }),
            ...(result.value.token ? { token: result.value.token } : {}),
          });
          written.push(...flow.written);
          scannedDaily.set(r.metricKey, flow.daily);
        } catch (err) {
          if (err instanceof OrionError) throw err;
          markFailed(outcome, `${r.metricKey}: ${message(err)}`);
        }
        continue;
      }
      if (result.value.kind === 'periodic_payments') {
        const def = asset.metrics[r.metricKey];
        if (def.type !== 'flow') {
          markFailed(outcome, `${r.metricKey}: periodic payments can only be stored on a flow metric, not a ${def.type} one`);
          continue;
        }
        try {
          const v = result.value;
          written.push(
            ...(await writePeriodicPayments({
              db, asset, configHash: loaded.hash, metricKey: r.metricKey, payments: v.payments, due: v.due, payers: v.payers, expectedPayers: v.expectedPayers, detail: v.detail,
              now, dryRun, outcome, validate: (value) => validateReading(def, value), raise, ...(v.token ? { token: v.token } : {}),
            })),
          );
        } catch (err) {
          if (err instanceof OrionError) throw err;
          markFailed(outcome, `${r.metricKey}: ${message(err)}`);
        }
        continue;
      }
      if (result.value.kind === 'schedule_steps') {
        const def = asset.metrics[r.metricKey];
        const steps = result.value.steps;
        const refusal =
          def.type !== 'schedule'
            ? `schedule steps can only be stored on a schedule metric, not a ${def.type} one`
            : steps.length === 0
              ? 'the source returned no schedule step'
              : (steps.map((s) => (Number.isNaN(Date.parse(s.observedAt)) ? `step date ${s.observedAt} is not a date` : validateReading(def, s.value))).find((x) => x !== null) ??
                (steps.some((s, i) => i > 0 && !(Date.parse(s.observedAt) > Date.parse(steps[i - 1].observedAt))) ? 'schedule steps must be in strictly increasing date order' : null));
        if (refusal) {
          markFailed(outcome, `${r.metricKey}: ${refusal}`);
          continue;
        }
        const { source, detail } = result.value;
        const mismatch = originMismatch(source, provenanceOf(r.metricKey, steps[0]));
        if (mismatch !== null) {
          markFailed(outcome, `${r.metricKey}: ${mismatch}`);
          continue;
        }
        for (const step of steps) {
          const observedAt = new Date(step.observedAt).toISOString();
          const observationId = dryRun
            ? null
            : (await insertObservation(db, {
                assetId: asset.id, metricKey: r.metricKey, observedAt, value: step.value, sourceDetail: detail, fetchedAt: startedAt,
                provenance: provenanceOf(r.metricKey, step),
              })).id;
          written.push({ metricKey: r.metricKey, value: step.value, observedAt, periodDays: null, source, observationId });
        }
        outcome.metricsWritten.push(r.metricKey);
        primaryValue.set(r.metricKey, steps[0].value);
        continue;
      }
      if (result.value.kind !== 'level') {
        markFailed(outcome, `${r.metricKey}: a ${result.value.kind} cannot be stored as an observation`);
        continue;
      }
      const v = result.value;
      const prov = provenanceOf(r.metricKey, v);
      // A disclosed row needs its citation (0006's CHECK): a disclosure-rung adapter that returned none fails the read.
      const uncited = prov.method === 'disclosed' && prov.sourceType === 'disclosure' && !v.citation?.url ? 'a disclosure-rung reading needs its citation; nothing was written' : null;
      const refusal = validateReading(asset.metrics[r.metricKey], v.value) ?? originMismatch(v.source, prov) ?? uncited;
      if (refusal !== null) {
        markFailed(outcome, `${r.metricKey}: ${refusal}`);
        continue;
      }
      const observationId = dryRun
        ? null
        : (await insertObservation(db, {
            assetId: asset.id, metricKey: r.metricKey, observedAt: v.observedAt, value: v.value,
            sourceDetail: v.detail, fetchedAt: startedAt, provenance: prov,
            ...(v.citation ? { citationUrl: v.citation.url, quotedText: v.citation.quote } : {}),
          })).id;
      outcome.metricsWritten.push(r.metricKey);
      written.push({ metricKey: r.metricKey, value: v.value, observedAt: v.observedAt, periodDays: null, source: v.source, observationId });
      primaryValue.set(r.metricKey, v.value);
    }
  }

  // 3. Level cross-checks, against the primary reading of this run. Never stored as observations.
  for (const batch of plan.batches) {
    for (const r of batch.requests) {
      const def = asset.metrics[r.metricKey];
      if (r.role !== 'cross_check' || def.type === 'flow') continue;
      const outcome = outcomeOf(batch.sourceId);
      const result = readings.get(r)!;
      if (!result.ok && result.noReading) {
        // Nothing to compare this run (Ruling R22: LIT's zero-liquidity check pool): no anomaly, no source failure.
        outcome.notes.push(`${r.metricKey}: cross-check skipped, the check has no reading this run: ${result.error}`);
        continue;
      }
      if (!result.ok) {
        markFailed(outcome, `${r.metricKey}: ${result.error}`);
        continue;
      }
      if (result.value.kind !== 'level') {
        markFailed(outcome, `${r.metricKey}: expected a level reading, got a ${result.value.kind}`);
        continue;
      }
      const check = result.value.value;
      const refusal = validateReading(def, check);
      if (refusal !== null) {
        markFailed(outcome, `${r.metricKey}: ${refusal}`);
        continue;
      }
      const primary = primaryValue.get(r.metricKey);
      if (primary === undefined) {
        outcome.notes.push(`${r.metricKey}: cross-check skipped, the primary source gave no reading this run`);
        continue;
      }
      const cmp = compareLevel(primary, check, r.tolerancePct);
      outcome.crossChecks.push({
        metricKey: r.metricKey, sourceId: batch.sourceId, label: 'level', primary, check, diffPct: cmp.diffPct, tolerancePct: r.tolerancePct, ok: cmp.ok,
      });
      if (!cmp.ok) {
        await raise({
          kind: 'cross_check_mismatch', metricKey: r.metricKey, dedupeKey: batch.sourceId, severity: def.critical ? 'degrading' : 'advisory',
          detail: {
            primary, check, diff_pct: cmp.diffPct, tolerance_pct: r.tolerancePct,
            primary_source: sourceId(def.source!), check_source: batch.sourceId,
          },
        });
      }
    }
  }

  // 4. Transfer scans: one per flow group, at the same latest block as the level reads.
  for (const group of plan.flowGroups) {
    if (rpc === null || block === null) {
      markFailed(outcomeOf(group.sourceId), chainError ?? 'no RPC connection');
      continue;
    }
    const scan = await scanFlowGroup({
      db, asset, configHash: loaded.hash, group, rpc, latest: block, priceWriter: priceWriterOf(deps, loaded.prices), sleep: deps.sleep, now,
      ...(deps.dayBlocks ? { dayBlocks: deps.dayBlocks(asset.ingest!.chain_id) } : {}),
      backfillDays: opts.backfillDays ?? asset.ingest!.backfill_days, rescan: opts.backfillDays !== undefined,
      adopt: opts.adopt ?? false, dryRun, onProgress: opts.onProgress,
      // R20: --metric writes only the listed metrics; buildPlan pulled the rest of the scan in so it runs once.
      ...(opts.metrics && opts.metrics.length > 0 ? { only: new Set(opts.metrics) } : {}),
    });
    outcomes.set(group.sourceId, scan.outcome);
    written.push(...scan.written);
    keepBreaches(scan.breaches);
    for (const [metricKey, points] of scan.daily) scannedDaily.set(metricKey, points);

    const bySender = new Map<string, typeof scan.unlisted>();
    for (const t of scan.unlisted) bySender.set(t.from, [...(bySender.get(t.from) ?? []), t]);
    for (const [sender, transfers] of bySender) {
      const first = transfers[0];
      const last = transfers[transfers.length - 1];
      for (const metricKey of unlistedAnomalyMetrics(loaded, group)) {
        await raise({
          kind: 'unlisted_sender', metricKey, dedupeKey: sender, severity: 'degrading',
          detail: {
            sender, transfers: transfers.length, tokens: transfers.reduce((s, t) => s + t.tokens, 0),
            first: { tx: first.txHash, day: first.day }, last: { tx: last.txHash, day: last.day }, scan: group.sourceId,
          },
        });
      }
    }
  }

  // 5. Monthly cross-checks of flow metrics: stored daily rows, with this run's days laid over them.
  const currentMonth = monthOf(utcDay(now.getTime()));
  for (const batch of plan.batches) {
    for (const r of batch.requests) {
      const def = asset.metrics[r.metricKey];
      if (r.role !== 'cross_check' || def.type !== 'flow') continue;
      const outcome = outcomeOf(batch.sourceId);
      const result = readings.get(r)!;
      if (!result.ok) {
        markFailed(outcome, `${r.metricKey}: ${result.error}`);
        continue;
      }
      if (result.value.kind === 'level' || result.value.kind === 'schedule_steps' || result.value.kind === 'periodic_payments') {
        markFailed(outcome, `${r.metricKey}: expected a daily or monthly series, got ${result.value.kind === 'level' ? 'a level' : result.value.kind === 'schedule_steps' ? 'a schedule' : 'periodic payments'}`);
        continue;
      }
      const days = await storedDailyFlow(db, asset.id, r.metricKey);
      for (const p of scannedDaily.get(r.metricKey) ?? []) days.set(p.day, p.value);
      const primary = [...days.entries()].map(([day, value]) => ({ day, value }));
      const months = compareMonthly(primary, result.value, r.tolerancePct, currentMonth);
      if (months.length === 0) outcome.notes.push(`${r.metricKey}: no calendar month is fully covered by both series yet`);
      for (const m of months) {
        outcome.crossChecks.push({
          metricKey: r.metricKey, sourceId: batch.sourceId, label: m.month, primary: m.primary, check: m.check, diffPct: m.diffPct,
          tolerancePct: r.tolerancePct, ok: m.ok,
        });
      }
      const bad = months.filter((m) => !m.ok);
      if (bad.length > 0) {
        await raise({
          kind: 'cross_check_mismatch', metricKey: r.metricKey, dedupeKey: batch.sourceId, severity: def.critical ? 'degrading' : 'advisory',
          detail: {
            months: bad.map((m) => ({ month: m.month, primary: m.primary, check: m.check, diff_pct: m.diffPct })),
            tolerance_pct: r.tolerancePct, primary_source: sourceId(def.source!), check_source: batch.sourceId,
          },
        });
      }
    }
  }

  // 6. Derived metrics, from stored observations plus this run's days (so a dry run sees them too).
  const derivedIndex: IndexPoint[] = [];
  for (const r of plan.derived) {
    if (r.source.type !== 'derived') continue;
    const outcome = outcomeOf(sourceId(r.source));
    const name = r.source.name as DerivedName; // buildPlan refused any other name
    if (name === 'level_gap_pct') {
      // Phase 3 R3 (Ruling R3): (a / b - 1) x 100 from this run's readings of two levels (params checked at load), at
      // the later of their two times, written every run like a level read (so an outside watch fires while it stays out).
      // A side with no reading this run writes nothing: its own source says why.
      const a = String(r.source.params.a);
      const b = String(r.source.params.b);
      const latest = (m: string) => written.filter((w) => w.metricKey === m).sort((x, y) => Date.parse(x.observedAt) - Date.parse(y.observedAt)).at(-1);
      const wa = latest(a);
      const wb = latest(b);
      const missing = wa === undefined ? a : wb === undefined ? b : null;
      if (missing !== null || wa === undefined || wb === undefined) {
        outcome.notes.push(`${r.metricKey}: skipped, ${missing} gave no reading this run`);
        continue;
      }
      const value = levelGapPct(wa.value, wb.value);
      if (value === null) {
        markFailed(outcome, `${r.metricKey}: level_gap_pct: ${b} is 0; no gap`);
        continue;
      }
      const observedAt = new Date(Math.max(Date.parse(wa.observedAt), Date.parse(wb.observedAt))).toISOString();
      const stamp: 'onchain' | 'api' = wa.source === 'api' || wb.source === 'api' ? 'api' : 'onchain';
      const prov = fetchedProvenance(loaded, r.metricKey, {
        formula: 'level_gap_pct@1',
        inputs: [{ metric: a, at: new Date(wa.observedAt).toISOString(), value: wa.value }, { metric: b, at: new Date(wb.observedAt).toISOString(), value: wb.value }],
      });
      const observationId = dryRun
        ? null
        : (await insertObservation(db, {
            assetId: asset.id, metricKey: r.metricKey, observedAt, value, fetchedAt: startedAt,
            sourceDetail: `derived level_gap_pct(${a} ${wa.value} / ${b} ${wb.value})`,
            provenance: stamp === 'api' ? { ...prov, locator: { ...prov.locator, [INPUT_ORIGIN_KEY]: 'api' } } : prov,
          })).id;
      written.push({ metricKey: r.metricKey, value, observedAt, periodDays: null, source: stamp, observationId });
      outcome.metricsWritten.push(r.metricKey);
      continue;
    }
    // `metric` names one flow; `metrics` (flow_annualized only) names several, summed day by day: an asset paid in
    // several reward streams, each its own holder flow, has their sum as its revenue. A day counts only when every
    // listed flow has it, so a stream that lags never shows up as a drop in the total.
    const flowMetrics = flowMetricsOf(r.metricKey, name, r.source.params);
    const minusMetrics = minusMetricsOf(r.metricKey, name, r.source.params, flowMetrics);
    const flowMetric = flowMetrics.join('+') + minusMetrics.map((m) => `-${m}`).join('');
    const windowDays = r.source.params.days ?? 30;
    for (const m of [...flowMetrics, ...minusMetrics]) {
      if (asset.metrics[m]?.type !== 'flow') {
        throw new OrionError('invalid_source_config', `metrics.${r.metricKey}: ${name} needs "metric" to name a flow metric ("${m}" is not one)`);
      }
    }
    if (typeof windowDays !== 'number' || !Number.isInteger(windowDays) || windowDays < 1) {
      throw new OrionError('invalid_source_config', `metrics.${r.metricKey}: ${name} "days" must be a positive integer`);
    }
    // A derivation carries the provenance of its input: an API series' flow gives an api level, a transfer scan's an onchain one.
    const inputs = [...flowMetrics, ...minusMetrics];
    // An adapter input is an API series only when its rows are `api` (seriesOriginOf): a pool scan's are on chain.
    const apiInputs = inputs.filter((m) => {
      const type = asset.metrics[m].source?.type;
      return type === 'defillama' || (type === 'adapter' && seriesOriginOf(loaded, m) === 'api');
    }).length;
    if (apiInputs > 0 && apiInputs < inputs.length) {
      throw new OrionError('invalid_source_config', `metrics.${r.metricKey}: ${name} cannot sum API-series and on-chain flows`);
    }
    const stamp: 'onchain' | 'api' = apiInputs > 0 ? 'api' : 'onchain';
    // The provenance cannot tell a derivation over an API series from one over transfer scans, so an API-input one says
    // so in its locator (R10.7: merged into the configured locator, and written only then, so an on-chain derivation's
    // provenance is unchanged). originOf reads it back as `api`.
    const withInputOrigin = (p: Provenance): Provenance => (stamp === 'api' ? { ...p, locator: { ...p.locator, [INPUT_ORIGIN_KEY]: 'api' } } : p);
    const dailyOf = async (m: string): Promise<Map<string, number>> => {
      const d = await storedDailyFlow(db, asset.id, m);
      for (const p of scannedDaily.get(m) ?? []) d.set(p.day, p.value);
      return d;
    };
    const perFlow: Map<string, number>[] = [];
    for (const m of flowMetrics) perFlow.push(await dailyOf(m));
    const perMinus: Map<string, number>[] = [];
    for (const m of minusMetrics) perMinus.push(await dailyOf(m));
    const days = new Map<string, number>();
    for (const [day] of perFlow[0]) {
      if ([...perFlow, ...perMinus].every((d) => d.has(day))) {
        days.set(day, perFlow.reduce((s, d) => s + d.get(day)!, 0) - perMinus.reduce((s, d) => s + d.get(day)!, 0));
      }
    }
    // Keyed by observedAt: a re-scan (--backfill-days) can change a stored day's value, which changes
    // every index window that covers it. Skip only when the existing row already has this value; a
    // changed value must be rewritten (insertObservation supersedes the row at the same observedAt).
    const have = new Map((await listActiveObservations(db, asset.id, r.metricKey)).map((o) => [o.observedAt, o.value]));
    let wrote = 0;
    for (const point of derivedFunction(name)(days, windowDays)) {
      const observedAt = new Date(new Date(`${point.day}T00:00:00.000Z`).getTime() + MS_PER_DAY).toISOString(); // the day's period end
      if (have.get(observedAt) === point.value) continue;
      const from = addDays(point.day, -(windowDays - 1));
      const observationId = dryRun
        ? null
        : (await insertObservation(db, {
            assetId: asset.id, metricKey: r.metricKey, observedAt, value: point.value,
            sourceDetail: `derived ${name}(${flowMetric}, ${windowDays}d)`, fetchedAt: startedAt,
            provenance: withInputOrigin(fetchedProvenance(loaded, r.metricKey, {
              formula: `${name}@1`,
              inputs: [...flowMetrics.map((m) => ({ metric: m, from, to: point.day })), ...minusMetrics.map((m) => ({ metric: m, from, to: point.day, sign: -1 }))],
            })),
          })).id;
      written.push({ metricKey: r.metricKey, value: point.value, observedAt, periodDays: null, source: stamp, observationId });
      if (r.metricKey === STD_METRICS.usageIndex) derivedIndex.push({ observedAt, value: point.value });
      wrote++;
    }
    if (wrote > 0) outcome.metricsWritten.push(r.metricKey);
    else outcome.notes.push(`${r.metricKey}: no new day with ${windowDays} complete days behind it`);
  }

  // 7. The stale-revenue alert: advisory, and only for assets that define a usage index.
  const revenueDef = asset.metrics[STD_METRICS.revenue];
  if (asset.metrics[STD_METRICS.usageIndex] !== undefined && revenueDef !== undefined) {
    const usable = (await listActiveObservations(db, asset.id, STD_METRICS.revenue)).filter((o) => o.status === 'confirmed' || revenueDef.allow_provisional);
    const revenue = latestLevel(usable, startedAt);
    if (revenue) {
      const stored = (await listActiveObservations(db, asset.id, STD_METRICS.usageIndex)).map((o) => ({ observedAt: o.observedAt, value: o.value }));
      const index = dryRun ? [...stored, ...derivedIndex] : stored; // a real run has already stored them
      const finding = checkRevenueStale(revenue.observedAt, index, REVENUE_STALE_MOVE_PCT);
      if (finding) {
        await raise({ kind: 'revenue_disclosure_stale', metricKey: STD_METRICS.revenue, dedupeKey: revenue.observedAt, severity: 'advisory', detail: finding.detail });
      }
    }
  }

  // Failure streaks: this run plus the two previous attempts of the same source. A source that feeds only monitor-only
  // metrics raises none: it feeds report data only, so a streak alert over it would only be noise. Task 4 review I1 and
  // Ruling R14: a source is not exempt when a metric it writes is a side (a or b) of a level_gap_pct with a watch, since
  // a side that fails every run only skips the gap with a note (LINK's supply.chain.link) and its streak is then the only
  // signal. A plain watched monitor-only metric (LIT's app_fee_share, PUMP's reserved_balance) stays exempt as before.
  const metricsOfSource = new Map<string, string[]>();
  for (const b of plan.batches) metricsOfSource.set(b.sourceId, [...(metricsOfSource.get(b.sourceId) ?? []), ...b.requests.map((r) => r.metricKey)]);
  for (const g of plan.flowGroups) metricsOfSource.set(g.sourceId, [...(metricsOfSource.get(g.sourceId) ?? []), ...g.members.map((m) => m.metricKey)]);
  for (const r of plan.derived) {
    const id = sourceId(r.source);
    metricsOfSource.set(id, [...(metricsOfSource.get(id) ?? []), r.metricKey]);
  }
  const watchedSides = new Set<string>();
  for (const d of Object.values(asset.metrics)) {
    if (d.watch === undefined || d.source?.type !== 'derived' || d.source.name !== 'level_gap_pct') continue;
    for (const side of [d.source.params?.a, d.source.params?.b]) if (typeof side === 'string') watchedSides.add(side);
  }
  const exempt = (k: string) => asset.metrics[k]?.monitor_only === true && !watchedSides.has(k);
  const monitorOnly = (id: string) => {
    const keys = metricsOfSource.get(id) ?? [];
    return keys.length > 0 && keys.every(exempt);
  };
  for (const outcome of outcomes.values()) {
    if (outcome.status !== 'failed' || monitorOnly(outcome.sourceId)) continue;
    const previous = await recentSourceStatuses(db, asset.id, outcome.sourceId, 2);
    if (previous.length === 2 && previous.every((s) => s === 'failed')) {
      await raise({
        kind: 'source_failure_streak', metricKey: '', dedupeKey: outcome.sourceId, severity: 'advisory',
        detail: { source: outcome.sourceId, error: outcome.error, consecutive_failures_at_least: 3 },
      });
    }
  }

  const sources = [...outcomes.values()];
  const outcome: FetchOutcome = sources.every((s) => s.status === 'ok') ? 'ok' : sources.every((s) => s.status === 'failed') ? 'failed' : 'partial';
  const watch = evaluateWatches(asset, watchBefore, written, previousLevelIn(watchBefore));
  const endedAt = deps.now().toISOString();
  const fetchRunId = dryRun ? null : await insertFetchRun(db, { assetId: asset.id, startedAt, endedAt, outcome, detail: { sources, ...(watch.length > 0 ? { watch } : {}) } });
  const breaches = [...priceBreaches.values()].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : a.hourMs - b.hourMs));
  return { assetId: asset.id, dryRun, fetchRunId, outcome, startedAt, endedAt, sources, written, anomalies, watch, ...(breaches.length > 0 ? { priceBreaches: breaches } : {}) };
}
