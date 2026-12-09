import type { AssetConfig } from '../config/schema.js';
import type { SourceConfig, SourceOf } from '../config/sources.js';
import type { AnomalyKind, AnomalySeverity } from '../db/anomalies.js';
import { OrionError } from '../types.js';
import type { HttpTransport } from './transport/http.js';
import type { BlockRef, RpcTransport } from './transport/rpc.js';
import type { Observation } from '../db/observations.js';
import type { Json } from '../provenance/types.js';
import type { TokenInfo } from '../db/prices.js';
import type { PriceEntry } from '../prices/config.js';
import type { PriceDeps } from '../prices/types.js';

/**
 * `slice`: the raw response sub-tree a value was read from (the day's chart entry, the market row's fields), as the API
 * wrote it. The writer stores its digest as `response_digest` (spec §3); a source that cannot expose it leaves it unset,
 * and the row's digest is null.
 */

/** `day` is the UTC day ('YYYY-MM-DD') the value covers. */
export interface DailyPoint {
  day: string;
  value: number;
  slice?: Json;
  /** The day's amount in the series' `token` when it differs from `value` (Solana's supply drop priced in USD). */
  amount?: number;
  /**
   * How the day was measured, stored as the row's `coverage` (ruling R11; e.g. HYPE's `{ basis: 'spread', from, to }`).
   * Absent: the row's coverage is null.
   */
  coverage?: Json;
}

/** `month` is 'YYYY-MM'. */
export interface MonthlyPoint {
  month: string;
  value: number;
}

/** One step of a schedule: `value` in force from `observedAt`. */
export interface ScheduleStepReading {
  value: number;
  observedAt: string;
  slice?: Json;
}

/**
 * What a source returned, with the source's own timestamp. Series are for cross-checks only; they never become
 * observations. `schedule_steps` is a schedule metric's primary reading when the source knows future steps too (a
 * coded halving): the step in force first, then each later step, every one written as its own observation.
 * A level's `citation` (a cited schedule: `schedule.unlocks_next_year`, rung `disclosure`) becomes the row's
 * `citation_url` / `quoted_text`; every other level leaves it unset and its row's citation columns null.
 */
export type SourceValue =
  | { kind: 'level'; value: number; observedAt: string; source: 'onchain' | 'api'; detail: string; slice?: Json; citation?: { url: string; quote: string } }
  | { kind: 'schedule_steps'; steps: ScheduleStepReading[]; source: 'onchain' | 'api'; detail: string }
  | { kind: 'daily_series'; points: DailyPoint[]; detail: string; token?: TokenInfo; warnings?: AdapterWarning[] }
  | { kind: 'monthly_series'; points: MonthlyPoint[]; detail: string }
  | { kind: 'periodic_payments'; payments: PeriodicPayment[]; due: PeriodDue[]; payers: string[]; expectedPayers: string[]; detail: string; token?: TokenInfo };

/**
 * Something an adapter saw that does not fail its read but should reach a person (the pool scan's drift, a chain-day
 * priced 95-99%): the run raises each as an advisory `cross_check_mismatch` anomaly on the metric, once per run per
 * `dedupeKey` (e.g. `pool_scan:<what>:<chain>[:<id>]`), with `detail` as the anomaly's detail.
 */
export interface AdapterWarning {
  dedupeKey: string;
  detail: Record<string, unknown>;
}

/**
 * One lump payment for a known coverage period (HYPE's USDC reserve yield: 30 days, paid 8 days after the period ends).
 * Stored as one flow row covering [from, to]; the report spreads it evenly over those days.
 */
export interface PeriodicPayment {
  /** First and last UTC day the payment covers (inclusive). */
  from: string;
  to: string;
  value: number;
  /** When it was paid (ISO), and the day it was due. */
  paidAt: string;
  dueDay: string;
  /** The ledger entries summed into the payment. */
  slice?: Json;
}

/** A completed coverage period with no payment yet, and the day it falls due. */
export interface PeriodDue {
  from: string;
  to: string;
  dueDay: string;
}

/**
 * `noReading`: the source had nothing to read this run and that is not a failure (LIT's v4 check pool with zero in-range
 * liquidity, Ruling R22). A cross-check with no reading is skipped (a note; no anomaly, no source failure, no streak); a
 * primary with none still fails.
 */
export type ReadingResult = { ok: true; value: SourceValue } | { ok: false; error: string; noReading?: true };

/** Thrown by an adapter that has no reading this run for a reason that is not a failure (see ReadingResult.noReading). */
export class NoReading extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoReading';
  }
}

export function failed(error: string): ReadingResult {
  return { ok: false, error };
}

export function level(value: number, observedAt: string, source: 'onchain' | 'api', detail: string, slice?: Json): ReadingResult {
  return { ok: true, value: { kind: 'level', value, observedAt, source, detail, ...(slice !== undefined ? { slice } : {}) } };
}

export interface SourceRequest {
  metricKey: string;
  role: 'primary' | 'cross_check';
  source: SourceConfig;
  /** For a cross-check: its own tolerance, or the metric's. Unused for a primary. */
  tolerancePct: number;
}

export interface SourceContext {
  asset: AssetConfig;
  /** Fetch time. API levels are stamped with it. */
  nowIso: string;
  http: HttpTransport;
  /**
   * The run's HTTP transport without the run's request cache (`http` is `withRunCache` over it): for a reader whose
   * retries must reach the server and whose replies must not be kept for the whole fetch, the pump adapters' Solana
   * reader (its 429 / -32429 backoff, R7; its -32009 re-query, R9; final review I1). Absent in a context a test builds
   * by hand: the reader then uses `http`.
   */
  rawHttp?: HttpTransport;
  rpc: RpcTransport | null;
  /** The latest block at plan start. Every chain level in one run is read at this block and stamped with its time. */
  block: BlockRef | null;
  env: Record<string, string | undefined>;
  /** Address of a named contract from the asset's `contracts` map. */
  contract(name: string): string;
  /**
   * How far back an adapter that pages an API's history (LIT's trades) reads: the run's `--backfill-days`, or the asset's
   * backfill on the first fetch of an adapter flow (no cursor yet). Absent on a routine run, when it reads its own window.
   */
  backfillDays?: number;
  /**
   * True when `backfillDays` is the run's explicit `--backfill-days` (a backfill job or `data fetch --backfill-days`), false
   * on every other run (a routine run, or a first run's default window). A gap-filling adapter's per-run day cap
   * (`max_scan_days`, pump's planner) is lifted to the window on an explicit backfill only (Phase 3 R6 Ruling R22).
   */
  explicitBackfill?: boolean;
  /** The asset's active stored observations of one metric (oldest first): for adapters that work from earlier readings (Solana's supply drop). */
  observations?: (metricKey: string) => Promise<Observation[]>;
  /**
   * The chain/first-party price of a ref at each hour in [fromMs, toMs) that has one (exactly at the hour; CoinGecko rows
   * are never read): for adapters that price from the chain writer's rows (Solana's supply drop, Phase 3 R2). The run
   * first ensures those hours through its price writer, as a flow scan does (a dry run computes them in memory and writes
   * no row, Ruling R19), so a day the hourly job missed is priced all the same.
   */
  chainHourPrices?: (tokenRef: string, fromMs: number, toMs: number) => Promise<Map<number, number>>;
  /** prices.yaml as the asset was loaded with it (LoadedAsset.prices): the `price.*` adapters look their ref up here. */
  prices?: ReadonlyMap<string, PriceEntry>;
  /**
   * The price chains' transports (makePriceDeps over this run's env, RPC factory and HTTP): a `price.*` adapter reads a ref
   * on another chain than the asset's, and the off-chain venues (and their Ethereum USD feed), through them.
   */
  priceDeps?: PriceDeps;
  /**
   * A transport on any chain of chains.ts, for an adapter that reads chains other than the asset's: the RPC URL from
   * that chain's CHAIN_RPC_ENV var, made on first use through the run's unwrapped RPC factory (FetchDeps.priceRpcFactory,
   * else rpcFactory, so its heads never become the fetch's recorded block) and cached per chain for the run. Throws
   * no_rpc_url, naming the env var, when it is unset (and the chain has no keyless default).
   */
  rpcFor?: (chainId: number) => RpcTransport;
  /**
   * The UTC days ('YYYY-MM-DD') a flow metric already has: every day an active row of the metric covers, whatever its
   * source (apiFlow `coveredDays`, the series writer's own no-gap rule; a manual or foreign row's days included, so they
   * are never re-scanned on every run). For an adapter that reads only the days still missing (the pool scan).
   */
  storedFlowDays?: (metricKey: string) => Promise<Set<string>>;
}

/**
 * Serves one batch of requests for one source. Returns one result per request, in order.
 * Throws when the whole batch failed; returns { ok: false } in a slot when only that reading failed.
 */
export interface SourceHandler {
  id: string;
  fetch(requests: SourceRequest[], ctx: SourceContext): Promise<ReadingResult[]>;
}

export function narrow<T extends SourceConfig['type']>(s: SourceConfig, type: T): SourceOf<T> {
  if (s.type !== type) throw new Error(`expected a ${type} source, got ${s.type}`);
  return s as SourceOf<T>;
}

export function contractResolver(asset: AssetConfig): (name: string) => string {
  return (name) => {
    const address = asset.contracts[name];
    if (address === undefined) throw new OrionError('unknown_contract', `contract "${name}" is not defined in assets/${asset.id}.yaml`);
    return address;
  };
}

/** An observation a fetch wrote, or (on a dry run, observationId null) would have written. */
export interface WrittenObservation {
  metricKey: string;
  value: number;
  observedAt: string;
  periodDays: number | null;
  source: 'onchain' | 'api';
  observationId: number | null;
}

/** An anomaly a fetch raised, or (on a dry run, id null) would have raised. */
export interface RaisedAnomaly {
  id: number | null;
  /** 'acknowledged' when the condition was seen again under a standing acknowledgement: nothing reopened. */
  status: 'open' | 'acknowledged';
  kind: AnomalyKind;
  metricKey: string;
  dedupeKey: string;
  severity: AnomalySeverity;
  detail: Record<string, unknown>;
}
