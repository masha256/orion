import type { AssetConfig } from '../config/schema.js';
import type { Db } from '../db/connection.js';
import { advanceCursor, getCursor } from '../db/fetchCursors.js';
import type { FlowConflict, SourceOutcome } from '../db/fetchRuns.js';
import { insertObservation, listActiveObservations, rejectObservation } from '../db/observations.js';
import { upsertToken, USD_TOKEN_REF, type ObservationTokens, type TokenInfo } from '../db/prices.js';
import { fetchedProvenance, type ProvenanceAsset } from '../provenance/locator.js';
import { seriesOrigin } from '../provenance/origin.js';
import { responseDigest } from '../provenance/types.js';
import { MS_PER_DAY } from '../types.js';
import { findFlowConflicts } from './flow.js';
import { addDays, dayStartMs, observationDays, utcDay } from './time.js';
import type { DailyPoint, WrittenObservation } from './types.js';

/**
 * A flow metric whose primary is an API's daily series (DefiLlama): one row per completed UTC day, under a cursor, the
 * shape the transfer scan writes. The API may omit a day it has not aggregated yet, and may revise a recent one, so a
 * missing day is skipped (never written as zero) and the last few written days are read again on every run.
 */

export const DEFAULT_API_FLOW_BACKFILL_DAYS = 90;
/** Days already written that every run reads again: a revised value supersedes the day's row. */
export const REVISION_DAYS = 3;
/**
 * DefiLlama revises its daily series weeks back (AERO's and HYPE's revenue history was raised after the fact; Mike,
 * 2026-10-12), so a DefiLlama series is read again over the last 30 written days on every run.
 */
export const DEFILLAMA_REVISION_DAYS = 30;

export interface ApiFlowArgs {
  db: Db;
  asset: AssetConfig;
  /** The loaded asset's config hash, for the rows' provenance. */
  configHash: string;
  metricKey: string;
  /** The fetch_cursors key: one per source and metric. */
  scanKey: string;
  points: DailyPoint[];
  /** Stored as the row's source detail: the URL the series came from. */
  detail: string;
  now: Date;
  backfillDays: number;
  /** Written days read again on every run; REVISION_DAYS when absent. */
  revisionDays?: number;
  /** Ignore the cursor and read `backfillDays` back again. Unchanged days are left alone; changed ones are superseded. */
  rescan: boolean;
  adopt: boolean;
  dryRun: boolean;
  outcome: SourceOutcome;
  /** Rejects a value the metric cannot store; null when it may be stored. */
  validate: (value: number) => string | null;
  /**
   * What the series' amounts are in (spec §4), when the source says: 'usd' for a first-party API that reports dollars
   * (amount = value), or a token whose per-day `amount` the points carry. Absent (DefiLlama): no token columns.
   */
  token?: TokenInfo;
}

/** A day's token columns: the point's own amount, or the value itself for a dollar series; null when neither is known. */
export function seriesTokens(token: TokenInfo | undefined, point: { value: number; amount?: number }): ObservationTokens | null {
  if (token === undefined) return null;
  if (point.amount !== undefined) return { tokenRef: token.tokenRef, amount: point.amount, hourlyAmounts: null };
  if (token.tokenRef === USD_TOKEN_REF) return { tokenRef: token.tokenRef, amount: point.value, hourlyAmounts: null };
  return null;
}

export interface ApiFlowResult {
  written: WrittenObservation[];
  /** Day values this run saw for the metric, written or already stored, for the cross-checks and derived metrics. */
  daily: DailyPoint[];
}

/**
 * The origin of the series `metricKey`'s configured source writes (`seriesOrigin` of its provenance): `api` for DefiLlama
 * and every adapter series before Phase 3 R4, `onchain` for a pool scan.
 */
export function seriesOriginOf(asset: ProvenanceAsset, metricKey: string): 'onchain' | 'api' {
  const p = fetchedProvenance(asset, metricKey);
  return seriesOrigin({ method: p.method, sourceType: p.sourceType, locator: p.locator, formula: p.formula ?? null });
}

/** The metric's stored daily rows of the series' own origin, keyed by the UTC day each one covers. */
export async function storedSeriesDays(db: Db, assetId: string, metricKey: string, origin: 'onchain' | 'api'): Promise<Map<string, number>> {
  const days = new Map<string, number>();
  for (const o of await listActiveObservations(db, assetId, metricKey)) {
    if (o.source === origin && o.periodDays === 1) days.set(utcDay(new Date(o.observedAt).getTime() - MS_PER_DAY), o.value);
  }
  return days;
}

/**
 * Every UTC day that an active row of the metric covers, whatever its source: a day here is not a gap. The writer's gap
 * rule and the pool scan's day planner (run.ts `storedFlowDays`) both read it, so they agree on what a gap is.
 */
export async function coveredDays(db: Db, assetId: string, metricKey: string): Promise<Set<string>> {
  const days = new Set<string>();
  for (const o of await listActiveObservations(db, assetId, metricKey)) for (const d of observationDays(o.observedAt, o.periodDays)) days.add(d);
  return days;
}

export async function writeApiFlow(args: ApiFlowArgs): Promise<ApiFlowResult> {
  const { db, asset, metricKey, outcome, dryRun } = args;
  const result: ApiFlowResult = { written: [], daily: [] };
  const nowIso = args.now.toISOString();
  // An empty series fails the source, so the failure streak can trip; an empty day list is only a note.
  if (args.points.length === 0) throw new Error('the series has no days');

  // 1. Range: completed UTC days only, from the cursor (less the revision window) or the backfill start.
  const lastCompleteDay = addDays(utcDay(args.now.getTime()), -1);
  const windowStart = utcDay(args.now.getTime() - args.backfillDays * MS_PER_DAY);
  const cursor = await getCursor(db, asset.id, args.scanKey);
  const byDay = new Map(args.points.map((p) => [p.day, p]));
  // The series' own origin, read back from its provenance: its stamp, its stored days, and what is a foreign conflict.
  const own = seriesOriginOf({ config: asset, hash: args.configHash }, metricKey);
  const stored = await storedSeriesDays(db, asset.id, metricKey, own);
  // The days to read: with a cursor, the last revisionDays written days (a revised value supersedes the day's row) plus
  // any GAP day inside the backfill window, one by one: a day the series had not aggregated when the cursor passed it
  // and that no active row covers yet. A gap is retried on every run until it appears; the days between a gap and the
  // revision window are not read again, so an old gap never widens the revision limit. Without a cursor: the window.
  const startDay = cursor && !args.rescan ? addDays(cursor.lastDay, 1 - (args.revisionDays ?? REVISION_DAYS)) : windowStart;
  const gapDays: string[] = [];
  if (cursor && !args.rescan) {
    const covered = await coveredDays(db, asset.id, metricKey);
    const seriesFirst = [...byDay.keys()].sort()[0];
    if (seriesFirst !== undefined) {
      for (let day = seriesFirst > windowStart ? seriesFirst : windowStart; day < startDay; day = addDays(day, 1)) {
        if (!covered.has(day)) gapDays.push(day);
      }
    }
  }
  const revisionDays: string[] = [];
  for (let day = startDay; day <= lastCompleteDay; day = addDays(day, 1)) revisionDays.push(day);
  const days = [...gapDays, ...revisionDays];
  const gapDaySet = new Set(gapDays);
  if (days.length === 0) {
    outcome.notes.push(`${metricKey}: no completed day to write: the last complete day is ${lastCompleteDay} and the series is already there`);
    return result;
  }
  const rangeStartMs = dayStartMs(startDay);
  const rangeEndMs = dayStartMs(lastCompleteDay) + MS_PER_DAY;

  // 2. Conflicts with rows from other sources decide whether anything is written at all. On a routine run (not a rescan)
  //    a manual row inside the revision window is a decision already taken (AERO's 2026-09-09 artifact, replaced by hand):
  //    its days are left alone, so a 30-day revision window does not refuse the whole series over it. A rescan still
  //    refuses it unless --adopt.
  const allConflicts = await findFlowConflicts(db, asset.id, metricKey, rangeStartMs, rangeEndMs, own);
  const honoured = cursor && !args.rescan && !args.adopt ? allConflicts.filter((c) => c.adoptable) : [];
  const conflicts = allConflicts.filter((c) => !honoured.includes(c));
  const manualDays = new Set<string>();
  for (const c of honoured) {
    const endMs = new Date(c.observedAt).getTime();
    for (let ms = dayStartMs(utcDay(endMs - (c.periodDays ?? 1) * MS_PER_DAY)); ms < endMs; ms += MS_PER_DAY) manualDays.add(utcDay(ms));
  }
  if (manualDays.size > 0) outcome.notes.push(`${metricKey}: left as entered by hand: ${[...manualDays].sort().join(', ')} (${honoured.map((c) => `#${c.observationId}`).join(', ')})`);
  outcome.conflicts.push(...conflicts);
  const stuck = conflicts.filter((c) => !c.adoptable);
  if (conflicts.length > 0 && (!args.adopt || stuck.length > 0)) {
    outcome.status = 'skipped';
    const ids = (list: FlowConflict[]) => list.map((c) => `#${c.observationId}`).join(', ');
    outcome.notes.push(
      stuck.length > 0
        ? `${metricKey}: nothing was written: ${ids(stuck)} overlap the days ${startDay} to ${lastCompleteDay} and are not manual rows, so --adopt cannot reject them. ` +
            'Reject them by hand with "orion data reject <id>", then fetch again.'
        : `${metricKey}: nothing was written: ${conflicts.length} active manual row(s) (${ids(conflicts)}) overlap the days ${startDay} to ${lastCompleteDay}. ` +
            'Re-run with --adopt to reject them and write the fetched rows in the same transaction.',
    );
    return result;
  }

  // 3. The days, oldest first. A day the API has not aggregated yet is skipped, not written as zero; a day already stored
  //    at the same value is left alone; a changed value supersedes the day's row. One transaction: the series is in memory.
  const skipped: string[] = [];
  const revised: string[] = [];
  // A gap day whose value the metric cannot store is skipped and stays a gap; inside the revision range it fails the batch.
  const unstorable: string[] = [];
  let newest: string | null = cursor && !args.rescan ? cursor.lastDay : null;
  const retired: number[] = [];

  /** `h` is the transaction's handle on a real run, the database itself on a dry run (which writes nothing). */
  const writeDays = async (h: Db) => {
    // --adopt retires every overlapping manual row up front, whether or not the day it covers is rewritten: a row left
    // beside API rows for the same day would be counted twice, and the next plain fetch would be refused again.
    if (!dryRun) {
      for (const c of conflicts) {
        await rejectObservation(h, c.observationId);
        retired.push(c.observationId);
      }
      if (args.token) await upsertToken(h, args.token);
    }
    for (const day of days) {
      if (manualDays.has(day)) continue;
      const point = byDay.get(day);
      const value = point?.value;
      if (value === undefined) {
        skipped.push(day);
        continue;
      }
      const refusal = args.validate(value);
      if (refusal !== null) {
        if (gapDaySet.has(day)) {
          unstorable.push(`${day}: ${refusal}`);
          continue;
        }
        throw new Error(`${day}: ${refusal}`);
      }
      result.daily.push({ day, value });
      const have = stored.get(day);
      if (have === value) continue;
      if (have !== undefined) revised.push(day);
      const dayEndMs = dayStartMs(day) + MS_PER_DAY;
      const observedAt = new Date(dayEndMs).toISOString();
      let observationId: number | null = null;
      if (!dryRun) {
        const tokens = seriesTokens(args.token, point!);
        observationId = (await insertObservation(h, {
          assetId: asset.id, metricKey, observedAt, periodDays: 1, value, sourceDetail: args.detail, fetchedAt: nowIso,
          // The raw slice of the response the day's value was read from (null when the source exposes none).
          // The day's coverage when the source marks one (ruling R11); absent: null, as before.
          provenance: fetchedProvenance({ config: asset, hash: args.configHash }, metricKey, {
            responseDigest: responseDigest(point!.slice),
            ...(point!.coverage !== undefined ? { coverage: point!.coverage } : {}),
          }),
          ...(tokens ? { tokens } : {}),
        })).id;
      }
      result.written.push({ metricKey, value, observedAt, periodDays: 1, source: own, observationId });
      if (newest === null || day > newest) newest = day;
    }
    // The cursor never moves backwards; lastBlock is meaningless for an API series.
    if (!dryRun && newest !== null) await advanceCursor(h, asset.id, args.scanKey, { lastBlock: 0, lastDay: newest }, nowIso);
  };
  // Under the asset's transaction lock: each insert reads for rows to supersede before it writes, so another
  // connection's write to the asset waits for this commit instead of landing in between.
  if (dryRun) await writeDays(db);
  else await db.tx(async (t) => writeDays(t), { lockAsset: asset.id });
  outcome.retiredObservationIds.push(...retired); // after the commit: a rolled-back transaction retired nothing

  if (result.written.length > 0) outcome.metricsWritten.push(metricKey);
  else outcome.notes.push(`${metricKey}: no new or revised day in ${startDay} to ${lastCompleteDay}${gapDays.length > 0 ? ` (and ${gapDays.length} gap day(s) still missing)` : ''}`);
  if (revised.length > 0) outcome.notes.push(`${metricKey}: revised by the source, superseded: ${revised.join(', ')}`);
  if (skipped.length > 0) {
    const which = skipped.length <= 5 ? skipped.join(', ') : `${skipped.length} days from ${skipped[0]} to ${skipped[skipped.length - 1]}`;
    outcome.notes.push(`${metricKey}: not in the series, skipped: ${which}`);
  }
  if (unstorable.length > 0) outcome.notes.push(`${metricKey}: not storable, skipped (still a gap): ${unstorable.join('; ')}`);
  if (dryRun && conflicts.length > 0) outcome.notes.push(`--adopt would reject ${conflicts.map((c) => `#${c.observationId}`).join(', ')}`);
  return result;
}
