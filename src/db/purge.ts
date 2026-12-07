import { createHash } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { lockHolder, withRunLock } from '../app/lock.js';
import type { LoadedAsset } from '../config/load.js';
import { sourceTypeOf, type SourceType } from '../report/sourceTypes.js';
import { OrionError } from '../types.js';
import type { Db, OrionDb } from './connection.js';
import { PRICE_LEVEL_METRICS, priceLevelRef, priceLevelValidFromMs } from './priceLevels.js';
import { SUPPLY_LEVEL_METRIC, supplyNotRebuildable } from './supplyLevels.js';

/**
 * `orion data purge` (Phase 3 plan decision P2): deletes the stored history of a retired metric (one no longer in the
 * asset YAML), or the rows of one source type (`third_party`: DefiLlama history) of a metric still configured. A dry run
 * by default; applying writes every row it deletes to one JSON file first, then deletes, in one transaction that holds
 * the asset's run lock. Refused, with nothing written (spec Review Focus):
 * - a configured metric without a source type (`purge_configured_metric`), or with its current source's type
 *   (`purge_live_source`): the live series is never purged, unless `until` bounds the rows to the days on or before
 *   it (Phase 3 R6 plan decision 5: PUMP's DefiLlama-filled burn rows carry the live rung, contract_state, so only a
 *   day bound tells them apart);
 * - a metric with an open anomaly (`purge_open_anomaly`): its triage still needs the rows;
 * - a kept row whose `superseded_by` points at a row to delete (`purge_dangling_reference`);
 * - (Ruling R38) a `market_data` purge of `price_usd` / `diem_price_usd` while a targeted row has no replacement: no
 *   active row of another source type at its `observed_at` (`data rebuild-price-levels` writes one)
 *   (`purge_unreplaced_price_level`). A row observed before its ref's prices.yaml `valid_from` can never be rebuilt: it
 *   is deleted and listed per metric as `withoutReplacement` (id, day);
 * - (Phase 3 R3, Review Focus 5) the same for a `market_data` purge of `circulating_supply`
 *   (`purge_unreplaced_supply_level`; `data rebuild-supply-levels` writes the replacement), except the rows that rebuild
 *   classes notRebuildable (`supplyNotRebuildable`: an asset whose source is not an EVM chain read, a row before the
 *   metric's `rebuild_from`): those are deleted and listed as `withoutReplacement`.
 *
 * Side state goes only with a metric that is gone entirely (not configured, and no row of it left after the purge):
 * its `latest_levels` and `watch_state` rows, and the `fetch_cursors` whose scan key names it alone. An API flow's
 * cursor is keyed `<sourceId>><metric>` (one per metric, src/ingest/run.ts); a transfer scan's is a hash over
 * token|sink|allowlist (src/ingest/plan.ts `flowScanKey`), shared by every metric that scan feeds, so it is never
 * deleted. A configured metric's side state belongs to its live source and is left alone.
 */

/** Every rung an observation's `source_type` may hold (the 0004 CHECK). */
export const SOURCE_TYPES: readonly SourceType[] = [
  'contract_state', 'log_scan', 'first_party_api', 'pool_scan', 'disclosure', 'derived', 'constant', 'market_data', 'third_party',
];

export interface PurgeMetricCount {
  metric: string;
  /** In the asset YAML: only rows of `sourceType` may go, and side state stays. */
  configured: boolean;
  /** Rows to delete (or deleted), superseded ones included. */
  observations: number;
  /** Of those, how many were superseded. */
  superseded: number;
  /** UTC date of the oldest and newest `observed_at` among them; null when there is none. */
  firstDay: string | null;
  lastDay: string | null;
  /** Sum of their `value` (every row, superseded too): a figure to check the export against. */
  valueSum: number;
  latestLevels: number;
  watchState: number;
  fetchCursors: number;
  /**
   * A market_data price-level purge only (R38): the rows deleted with no rebuilt row at their observed_at, all observed
   * before the ref's valid_from. A market_data circulating_supply purge (R3): those rows, all notRebuildable. Absent for
   * every other purge.
   */
  withoutReplacement?: { id: number; observedAt: string; day: string }[];
}

export interface PurgeResult {
  asset: string;
  perMetric: PurgeMetricCount[];
  /** The export written before deleting; null on a dry run or when there was nothing to delete. */
  exportFile: string | null;
  /** sha256 (hex) of the export file's bytes. */
  exportSha256: string | null;
  applied: boolean;
}

export interface PurgeOptions {
  metrics: string[];
  sourceType?: SourceType;
  /**
   * A UTC day (YYYY-MM-DD): only rows observed on or before it (`observed_at` < the next day's 00:00Z) are purged, and a
   * configured metric's current source type is then allowed (R6). Needs at least one metric, as every purge does. A daily
   * flow row sits at the end of its day (observed_at = the next day's 00:00Z), so `until` D purges days up to D-1 and
   * keeps day D's row. The export records the bound (`until`, null without one).
   */
  until?: string;
  apply: boolean;
  /** `$ORION_HOME/purged` from the CLI. Created mode 700; the export file is mode 600. */
  exportDir: string;
  now: Date;
  /** Test seam: fsyncs one directory (its entries). Defaults to open + fsync + close. */
  syncDir?: (dir: string) => void;
}

interface MetricPlan {
  count: PurgeMetricCount;
  ids: number[];
  /** No row of the metric is left and it is not configured: its side state goes too. */
  gone: boolean;
}

export async function purgeMetrics(db: OrionDb, loaded: LoadedAsset, opts: PurgeOptions): Promise<PurgeResult> {
  const asset = loaded.config.id;
  const metrics = [...new Set(opts.metrics)];
  if (metrics.length === 0) throw new OrionError('purge_no_metric', 'name at least one --metric to purge');
  if (opts.sourceType !== undefined && !SOURCE_TYPES.includes(opts.sourceType)) {
    throw new OrionError('invalid_source_type', `--source-type must be one of ${SOURCE_TYPES.join(', ')}; got ${String(opts.sourceType)}`);
  }
  // The config-only refusals first, before any lock: a refused --yes gives the dry run's code even while a refresh holds
  // the lock, and writes nothing (taking the lock would abandon orphaned agent runs). Re-checked inside the transaction.
  const untilEnd = untilEndIso(opts.until);
  checkConfigured(loaded, metrics, opts.sourceType, untilEnd !== null);
  if (!opts.apply) {
    const plans = await planPurge(db, loaded, metrics, opts.sourceType, untilEnd);
    return { asset, perMetric: plans.map((p) => p.count), exportFile: null, exportSha256: null, applied: false };
  }
  return await withRunLock(db, asset, lockHolder('orion data purge'), opts.now, async () =>
    await db.tx(async (t) => {
      const plans = await planPurge(t, loaded, metrics, opts.sourceType, untilEnd);
      const ids = plans.flatMap((p) => p.ids);
      const gone = plans.filter((p) => p.gone).map((p) => p.count.metric);
      const rows = await exportRows(t, asset, ids, gone);
      const total = rows.observations.length + rows.latestLevels.length + rows.watchState.length + rows.fetchCursors.length;
      let exportFile: string | null = null;
      let exportSha256: string | null = null;
      if (total > 0) {
        // The export is on disk (fsynced) before the first delete; a failure to write it throws, rolling back nothing
        // because nothing was written yet.
        ({ file: exportFile, sha256: exportSha256 } = writeDurableExport(opts.exportDir, exportFileName(asset, metrics, opts.now), {
          asset, metrics, sourceType: opts.sourceType ?? null, until: opts.until ?? null, createdAt: opts.now.toISOString(), perMetric: plans.map((p) => p.count), ...rows,
        }, opts.syncDir ?? fsyncDir, 'purge_export_failed', 'nothing was deleted'));
      }
      // The self-referencing FK: a deleted row may be superseded by another deleted row (or by a kept one). Clear the
      // pointers inside the set first, so the delete never trips it; a kept row pointing into the set was refused above.
      if (ids.length > 0) {
        await t.run('UPDATE observations SET superseded_by = NULL WHERE id = ANY($1::bigint[]) AND superseded_by IS NOT NULL', [ids]);
        const deleted = (await t.run('DELETE FROM observations WHERE id = ANY($1::bigint[])', [ids])).rowCount;
        if (deleted !== ids.length) throw new OrionError('purge_conflict', `expected to delete ${ids.length} observation(s), deleted ${deleted}`);
      }
      for (const m of gone) {
        await t.run('DELETE FROM latest_levels WHERE asset_id = $1 AND metric_key = $2', [asset, m]);
        await t.run('DELETE FROM watch_state WHERE asset_id = $1 AND metric_key = $2', [asset, m]);
        await t.run(`DELETE FROM fetch_cursors WHERE asset_id = $1 AND ${NAMES_METRIC}`, [asset, m]);
      }
      return { asset, perMetric: plans.map((p) => p.count), exportFile, exportSha256, applied: true };
    }, { lockAsset: asset }),
  );
}

/**
 * The run lock `data purge-prices` holds: the one the daemon's prices backfill takes (src/daemon/jobs/backfill.ts
 * PRICES_LOCK; a test pins the two equal), so a purge never runs beside a writer of the same table. Namespaced, never an
 * asset id ([a-z0-9-]), so an asset named `prices` does not share it.
 */
export const PRICES_RUN_LOCK = 'job:prices';

export interface PurgePricesOptions {
  /** Only `coingecko` (Phase 3 R2: the CoinGecko price history goes once the chain prices replaced it). */
  source: 'coingecko';
  yes: boolean;
  /** `$ORION_HOME/purged` from the CLI. */
  exportDir: string;
  now: Date;
  syncDir?: (dir: string) => void;
}

export interface PurgePricesResult {
  source: string;
  applied: boolean;
  /** Per token ref: the `prices` rows of the source to delete (or deleted). */
  prices: { tokenRef: string; rows: number; firstTs: string; lastTs: string }[];
  /** `coingecko:*` tokens rows nothing references once those rows go. */
  deletedTokens: string[];
  /** `coingecko:*` tokens rows still referenced (by a superseded or rejected observation, or another source's prices). */
  keptTokens: { tokenRef: string; reason: string }[];
  exportFile: string | null;
  exportSha256: string | null;
}

/**
 * `orion data purge-prices --source coingecko` (Phase 3 R2 plan P4/D3): deletes every `prices` row of the source, then
 * the `coingecko:*` `tokens` rows nothing references any more. Refused (`purge_prices_coingecko_refs`, nothing written)
 * while an active observation still carries a `coingecko:*` token ref: run `data reprice --yes` (its P4 remap) first.
 * A dry run by default; `yes` holds the `prices` run lock and, in one transaction, writes every row it deletes to
 * `<exportDir>/prices-coingecko-<UTCstamp>.json` (fsynced, as `data purge`) before deleting.
 */
export async function purgePrices(db: OrionDb, opts: PurgePricesOptions): Promise<PurgePricesResult> {
  if (opts.source !== 'coingecko') throw new OrionError('invalid_price_source', `--source must be coingecko; got ${String(opts.source)}`);
  const source = opts.source;
  if (!opts.yes) return (await planPricesPurge(db, source)).result;
  return await withRunLock(db, PRICES_RUN_LOCK, lockHolder('orion data purge-prices'), opts.now, async () =>
    await db.tx(async (t) => {
      const { result, tokens } = await planPricesPurge(t, source);
      if (result.prices.length === 0 && tokens.length === 0) return { ...result, applied: true };
      const rows = async (sql: string, params: unknown[]): Promise<unknown[]> => (await t.all<{ row: unknown }>(sql, params as never)).map((r) => r.row);
      const doc = {
        source, createdAt: opts.now.toISOString(), summary: result.prices, deletedTokens: tokens, keptTokens: result.keptTokens,
        prices: await rows('SELECT to_jsonb(p) AS row FROM prices p WHERE source = $1 ORDER BY token_ref, ts', [source]),
        tokens: await rows('SELECT to_jsonb(k) AS row FROM tokens k WHERE token_ref = ANY($1::text[]) ORDER BY token_ref', [tokens]),
      };
      const { file, sha256 } = writeDurableExport(opts.exportDir, `prices-${source}-${exportStamp(opts.now)}.json`, doc, opts.syncDir ?? fsyncDir, 'purge_export_failed', 'nothing was deleted');
      await t.run('DELETE FROM prices WHERE source = $1', [source]);
      if (tokens.length > 0) {
        const deleted = (await t.run('DELETE FROM tokens WHERE token_ref = ANY($1::text[])', [tokens])).rowCount;
        if (deleted !== tokens.length) throw new OrionError('purge_conflict', `expected to delete ${tokens.length} tokens row(s), deleted ${deleted}`);
      }
      return { ...result, applied: true, exportFile: file, exportSha256: sha256 };
    }),
  );
}

async function planPricesPurge(db: Db, source: string): Promise<{ result: PurgePricesResult; tokens: string[] }> {
  const refs = await db.all<{ asset_id: string; n: number }>(
    `SELECT asset_id, count(*)::bigint AS n FROM observations
      WHERE starts_with(token_ref, 'coingecko:') AND superseded_by IS NULL AND status <> 'rejected' GROUP BY asset_id ORDER BY asset_id`,
  );
  if (refs.length > 0) {
    throw new OrionError(
      'purge_prices_coingecko_refs',
      `active observations still carry a coingecko:* token ref (${refs.map((r) => `${r.asset_id} ${n(r.n)}`).join(', ')}): run \`data reprice <asset> --yes\` first, which remaps them`,
    );
  }
  const prices = (await db.all<{ token_ref: string; rows: number; first_ts: string; last_ts: string }>(
    'SELECT token_ref, count(*)::bigint AS rows, min(ts) AS first_ts, max(ts) AS last_ts FROM prices WHERE source = $1 GROUP BY token_ref ORDER BY token_ref',
    [source],
  )).map((r) => ({ tokenRef: r.token_ref, rows: n(r.rows), firstTs: new Date(r.first_ts).toISOString(), lastTs: new Date(r.last_ts).toISOString() }));
  const candidates = await db.all<{ token_ref: string; obs: number; other_prices: number }>(
    `SELECT k.token_ref,
            (SELECT count(*) FROM observations o WHERE o.token_ref = k.token_ref)::bigint AS obs,
            (SELECT count(*) FROM prices p WHERE p.token_ref = k.token_ref AND p.source <> $1)::bigint AS other_prices
       FROM tokens k WHERE starts_with(k.token_ref, 'coingecko:') ORDER BY k.token_ref`,
    [source],
  );
  const tokens: string[] = [];
  const keptTokens: { tokenRef: string; reason: string }[] = [];
  for (const c of candidates) {
    if (n(c.obs) > 0) keptTokens.push({ tokenRef: c.token_ref, reason: `${n(c.obs)} observation(s) still reference it` });
    else if (n(c.other_prices) > 0) keptTokens.push({ tokenRef: c.token_ref, reason: `${n(c.other_prices)} prices row(s) of another source` });
    else tokens.push(c.token_ref);
  }
  return { result: { source, applied: false, prices, deletedTokens: tokens, keptTokens, exportFile: null, exportSha256: null }, tokens };
}

/** A cursor whose scan key is `<sourceId>><metric>`: an API flow's own cursor (no LIKE, so `_` in a key is literal). */
const NAMES_METRIC = "right(scan_key, length($2) + 1) = '>' || $2";

const n = (v: unknown): number => Number(v ?? 0);

/** `until` (YYYY-MM-DD) as the exclusive end instant (the next day's 00:00Z, ISO); null when absent. */
function untilEndIso(until: string | undefined): string | null {
  if (until === undefined) return null;
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(until) ? Date.parse(`${until}T00:00:00.000Z`) : Number.NaN;
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== until) {
    throw new OrionError('invalid_until', `--until must be a UTC day YYYY-MM-DD, got ${JSON.stringify(until)}`);
  }
  return new Date(ms + 86_400_000).toISOString();
}

/**
 * The refusals that read only the asset config (no DB): a configured metric without a source type, or on its live one
 * (allowed when `bounded`: an `until` day limits the rows).
 */
function checkConfigured(loaded: LoadedAsset, metrics: string[], sourceType: SourceType | undefined, bounded: boolean): void {
  const { config } = loaded;
  const asset = config.id;
  for (const metric of metrics) {
    const def = config.metrics[metric];
    if (def === undefined) continue;
    if (sourceType === undefined) {
      throw new OrionError(
        'purge_configured_metric',
        `metric "${metric}" is still configured in assets/${asset}.yaml: pass --source-type <t> to purge only the rows of a retired source`,
      );
    }
    const live = sourceTypeOf(def, config.metrics);
    if (live === null || (live === sourceType && !bounded)) {
      throw new OrionError(
        'purge_live_source',
        live === null
          ? `metric "${metric}"'s current source has no known source type, so its rows cannot be told apart from a retired source's`
          : `metric "${metric}"'s current source is ${live}: its ${live} rows are the live series and are never purged without --until <day>`,
      );
    }
  }
}

/** Every refusal and every count, reading only. Throws on the first refused metric, so one refusal refuses the request. */
async function planPurge(db: Db, loaded: LoadedAsset, metrics: string[], sourceType: SourceType | undefined, untilEnd: string | null): Promise<MetricPlan[]> {
  const { config } = loaded;
  const asset = config.id;
  checkConfigured(loaded, metrics, sourceType, untilEnd !== null);
  for (const metric of metrics) {
    const open = await db.all<{ id: number }>("SELECT id FROM anomalies WHERE asset_id = $1 AND metric_key = $2 AND status = 'open' ORDER BY id", [asset, metric]);
    if (open.length > 0) {
      throw new OrionError('purge_open_anomaly', `metric "${metric}" has open anomal${open.length === 1 ? 'y' : 'ies'} ${open.map((a) => `#${a.id}`).join(', ')}: resolve or ack first`);
    }
  }
  const plans: MetricPlan[] = [];
  for (const metric of metrics) {
    const configured = config.metrics[metric] !== undefined;
    const ids = (await db.all<{ id: number }>(
      `SELECT id FROM observations WHERE asset_id = $1 AND metric_key = $2 AND ($3::text IS NULL OR source_type = $3)
          AND ($4::timestamptz IS NULL OR observed_at < $4::timestamptz) ORDER BY id`,
      [asset, metric, sourceType ?? null, untilEnd],
    )).map((r) => n(r.id));
    const s = await db.one<{ superseded: number; first_day: string | null; last_day: string | null; value_sum: number }>(
      `SELECT count(superseded_by)::bigint AS superseded,
              to_char(min(observed_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS first_day,
              to_char(max(observed_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS last_day,
              COALESCE(sum(value)::float8, 0) AS value_sum
         FROM observations WHERE id = ANY($1::bigint[])`,
      [ids],
    );
    const kept = n((await db.one<{ k: number }>(
      'SELECT count(*)::bigint AS k FROM observations WHERE asset_id = $1 AND metric_key = $2 AND NOT (id = ANY($3::bigint[]))', [asset, metric, ids],
    ))?.k);
    const gone = !configured && kept === 0;
    const withoutReplacement = sourceType !== 'market_data'
      ? undefined
      : (PRICE_LEVEL_METRICS as readonly string[]).includes(metric)
        ? await unreplacedPriceLevels(db, loaded, metric, ids)
        : metric === SUPPLY_LEVEL_METRIC
          ? await unreplacedSupplyLevels(db, loaded, ids)
          : undefined;
    const side = async (sql: string): Promise<number> => (gone ? n((await db.one<{ c: number }>(sql, [asset, metric]))?.c) : 0);
    plans.push({
      ids,
      gone,
      count: {
        metric, configured, observations: ids.length, superseded: n(s?.superseded), firstDay: s?.first_day ?? null, lastDay: s?.last_day ?? null,
        valueSum: n(s?.value_sum),
        latestLevels: await side('SELECT count(*)::bigint AS c FROM latest_levels WHERE asset_id = $1 AND metric_key = $2'),
        watchState: await side('SELECT count(*)::bigint AS c FROM watch_state WHERE asset_id = $1 AND metric_key = $2'),
        fetchCursors: await side(`SELECT count(*)::bigint AS c FROM fetch_cursors WHERE asset_id = $1 AND ${NAMES_METRIC}`),
        ...(withoutReplacement !== undefined ? { withoutReplacement } : {}),
      },
    });
  }
  const ids = plans.flatMap((p) => p.ids);
  const dangling = await db.all<{ id: number; superseded_by: number }>(
    'SELECT id, superseded_by FROM observations WHERE superseded_by = ANY($1::bigint[]) AND NOT (id = ANY($1::bigint[])) ORDER BY id LIMIT 5',
    [ids],
  );
  if (dangling.length > 0) {
    throw new OrionError(
      'purge_dangling_reference',
      `kept observation(s) ${dangling.map((d) => `#${d.id} (superseded by #${d.superseded_by})`).join(', ')} point at rows this purge would delete`,
    );
  }
  return plans;
}

/**
 * Ruling R38: the targeted market_data rows of a price level with no active row of another source type at their
 * observed_at. Those observed before the ref's valid_from are returned (deleted without replacement, listed); any other
 * refuses the purge (`purge_unreplaced_price_level`), so a level is never dropped while it could still be rebuilt.
 */
async function unreplacedPriceLevels(db: Db, loaded: LoadedAsset, metric: string, ids: number[]): Promise<{ id: number; observedAt: string; day: string }[]> {
  const listed = await unreplacedRows(db, loaded.config.id, metric, ids);
  const tokenRef = priceLevelRef(loaded, metric);
  const validFromMs = priceLevelValidFromMs(loaded, tokenRef);
  const refused = listed.filter((r) => validFromMs === null || Date.parse(r.observedAt) >= validFromMs);
  if (refused.length > 0) {
    const shown = refused.slice(0, 10).map((r) => `#${r.id} ${r.observedAt}`).join(', ');
    throw new OrionError(
      'purge_unreplaced_price_level',
      `metric "${metric}": ${refused.length} market_data row(s) have no rebuilt row at their observed_at (${shown}${refused.length > 10 ? ', ...' : ''}) and are ` +
        (validFromMs === null ? `not before a prices.yaml valid_from (${tokenRef ?? 'no price ref'} has no entry)` : `on or after ${tokenRef}'s valid_from`) +
        ': run `data rebuild-price-levels` first; nothing was deleted',
    );
  }
  return listed;
}

/** The targeted rows with no active row of another source type than market_data at their observed_at (R38, R3). */
async function unreplacedRows(db: Db, asset: string, metric: string, ids: number[]): Promise<{ id: number; observedAt: string; day: string }[]> {
  const rows = await db.all<{ id: number; observed_at: string }>(
    `SELECT o.id, o.observed_at FROM observations o
      WHERE o.id = ANY($1::bigint[])
        AND NOT EXISTS (SELECT 1 FROM observations r
                         WHERE r.asset_id = $2 AND r.metric_key = $3 AND r.observed_at = o.observed_at
                           AND r.source_type <> 'market_data' AND r.superseded_by IS NULL AND r.status <> 'rejected')
      ORDER BY o.observed_at, o.id`,
    [ids, asset, metric],
  );
  return rows.map((r) => {
    const observedAt = new Date(r.observed_at).toISOString();
    return { id: n(r.id), observedAt, day: observedAt.slice(0, 10) };
  });
}

/**
 * Phase 3 R3 (Review Focus 5): the targeted market_data circulating_supply rows with no replacement. Those the rebuild
 * classes notRebuildable (supplyNotRebuildable, shared with src/db/supplyLevels.ts) are returned (deleted without
 * replacement, listed); any other refuses the purge (`purge_unreplaced_supply_level`): a row an archive read could
 * still replace is never dropped before `data rebuild-supply-levels` has written its replacement.
 */
async function unreplacedSupplyLevels(db: Db, loaded: LoadedAsset, ids: number[]): Promise<{ id: number; observedAt: string; day: string }[]> {
  const listed = await unreplacedRows(db, loaded.config.id, SUPPLY_LEVEL_METRIC, ids);
  const refused = listed.filter((r) => !supplyNotRebuildable(loaded, r.observedAt));
  if (refused.length > 0) {
    const shown = refused.slice(0, 10).map((r) => `#${r.id} ${r.observedAt}`).join(', ');
    throw new OrionError(
      'purge_unreplaced_supply_level',
      `metric "${SUPPLY_LEVEL_METRIC}": ${refused.length} market_data row(s) have no rebuilt row at their observed_at (${shown}${refused.length > 10 ? ', ...' : ''}) ` +
        'and could be rebuilt at an archive block: run `data rebuild-supply-levels` first (a refused row stays until its read succeeds); nothing was deleted',
    );
  }
  return listed;
}

/** Every deleted row, all columns, as Postgres renders them (`to_jsonb`): what a restore would need. */
async function exportRows(db: Db, asset: string, ids: number[], gone: string[]) {
  const rows = async (sql: string, params: unknown[]): Promise<unknown[]> => (await db.all<{ row: unknown }>(sql, params as never)).map((r) => r.row);
  return {
    observations: await rows('SELECT to_jsonb(o) AS row FROM observations o WHERE id = ANY($1::bigint[]) ORDER BY id', [ids]),
    latestLevels: await rows('SELECT to_jsonb(l) AS row FROM latest_levels l WHERE asset_id = $1 AND metric_key = ANY($2::text[]) ORDER BY metric_key', [asset, gone]),
    watchState: await rows('SELECT to_jsonb(w) AS row FROM watch_state w WHERE asset_id = $1 AND metric_key = ANY($2::text[]) ORDER BY metric_key', [asset, gone]),
    fetchCursors: await rows(
      `SELECT to_jsonb(c) AS row FROM fetch_cursors c, unnest($2::text[]) AS m(k)
        WHERE c.asset_id = $1 AND right(c.scan_key, length(m.k) + 1) = '>' || m.k ORDER BY c.scan_key`,
      [asset, gone],
    ),
  };
}

/**
 * `<asset>-<first metric>[+N]-<UTCstamp>.json`, e.g. `pump-flow_usd.fees-20261112T031500Z.json` or, for three metrics,
 * `pump-flow_usd.fees+2-...`: a long --metric list never exceeds the 255-byte name limit; the JSON lists every metric.
 */
export function exportFileName(asset: string, metrics: string[], now: Date): string {
  const stamp = exportStamp(now);
  const rest = metrics.length > 1 ? `+${metrics.length - 1}` : '';
  return `${asset}-${metrics[0]}${rest}-${stamp}.json`.replace(/[^A-Za-z0-9._+-]/g, '_');
}

/** The UTC stamp export names carry: `20261112T031500Z`. */
export function exportStamp(now: Date): string {
  return now.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');
}

/** Opens, fsyncs and closes one directory (its entries): the default `syncDir` of every export writer. */
export function fsyncDir(dir: string): void {
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes an export and makes it durable before any write to the rows it holds: the file is fsynced, then its directory
 * (so the new name survives a crash after the DB commit), and, when this call created the directory, each parent up to
 * the existing one (`$ORION_HOME` on the first export). Any failure is `failCode` (the purge's `purge_export_failed`),
 * thrown before the first write; `failNote` says what was left alone. Shared by `data purge`, `data purge-prices` and
 * `data reprice` (src/db/reprice.ts).
 */
export function writeDurableExport(
  dir: string, fileName: string, doc: unknown, syncDir: (dir: string) => void, failCode: string, failNote: string,
): { file: string; sha256: string } {
  const file = join(dir, fileName);
  const bytes = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  try {
    // The first directory it created, or undefined when `dir` already existed.
    const created = mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    // 'wx': never overwrite an earlier export.
    const fd = openSync(file, 'wx', 0o600);
    try {
      writeSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(file, 0o600);
    const toSync = [dir];
    if (created !== undefined) {
      for (let p = dir; p !== created && p !== dirname(p); p = dirname(p)) toSync.push(dirname(p));
      toSync.push(dirname(created));
    }
    for (const d of toSync) syncDir(d);
  } catch (err) {
    throw new OrionError(failCode, `could not write the export ${file}: ${(err as Error).message}; ${failNote}`);
  }
  return { file, sha256: createHash('sha256').update(bytes).digest('hex') };
}
