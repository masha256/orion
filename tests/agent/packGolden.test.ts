import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildContextPack } from '../../src/agent/context.js';
import { Ledger } from '../../src/agent/ledger.js';
import { DEFAULT_BUDGETS } from '../../src/config/agentPolicy.js';
import { holderFlowMetrics } from '../../src/config/incomeStatement.js';
import { loadAsset } from '../../src/config/load.js';
import { insertObservation } from '../../src/db/observations.js';
import { addDays } from '../../src/ingest/time.js';
import { useTestDb } from '../helpers/db.js';
import { testProvenance } from '../helpers/provenance.js';
import { ALL_ASSETS } from '../helpers/syntheticReport.js';

/**
 * Task 11 (G4): the analyst's context pack for each repo asset, on seeded rows (100 daily rows of every flow metric,
 * one row of every level), against the packs written at cc59fa7, before `holder_flows`/`reporting` were retired. Every
 * asset's whole pack is identical (fix round 1, I1: `revenue_streams` too, present on exactly the six assets cc59fa7
 * listed it for). `asset_config_yaml` is left out: it is the YAML text, which lost the retired blocks.
 * UPDATE_GOLDEN=1 rewrites the file (only ever at the base commit); a missing file fails.
 *
 * Phase 3 R1 rewrote the packs of cake, lit, pump, uni and vvv. What moved: LIT's and PUMP's adapter_params entry for
 * unlocks_next_year (lit.unlocks_next_year -> schedule.unlocks_next_year), and the seeded level rows' ids on cake, lit,
 * uni and vvv (fewer flow metrics are seeded before them: the removed DefiLlama series). No value or metric moved.
 *
 * Phase 3 R2 Task 6b rewrote the packs of the 12 assets whose price_usd moved to `price.token` (all but aero): each gains
 * the adapter_params entries of price_usd's price.token and price.token_check (and VVV's diem_price_usd's), with their
 * paramsDoc; with those entries removed every pack is identical to the one before. No value or metric moved.
 *
 * Phase 3 R3 Task 1 rewrote aero's pack: the two chain.view_sum adapter_params entries carry the paramsDoc that names
 * `times` and `locked_schedule`. Only that text moved; no value or metric.
 *
 * Phase 3 R3 Task 4 rewrote the packs of the 12 assets whose circulating_supply moved on chain (all but aero): each gains
 * circulating_supply's adapter_params entry (chain.view_sum x10, hype.circulating_supply, solana.supply_less_owners),
 * PUMP also reserved_balance's (solana.owners_balance); CRV, LINK and PUMP gain the seeded rows of their new monitor-only
 * N5 metrics (curve_circulating, circulating_gap_curve, chainlink_circulating, circulating_gap_chainlink,
 * reserved_balance), which shifts the later rows' ids there. Keyed by metric and time, no other row moved; no value.
 *
 * Phase 3 R4 Task 8 (RET-203) rewrote aero's pack only: its revenue moved on chain (flow_usd.fees retired for the five
 * pool.* metrics, the statement's new lines, the pool adapters' adapter_params). The 12 other packs are byte-identical.
 *
 * Phase 3 R5 Task 5 (RET-253) rewrote hype's pack only: its revenue moved first party (flow_usd.af_buyback,
 * revenue_proxy and af_buys_direct retired for af_hype_balance, hype_supply_gross, af_fee_buys, af_fee_inflow and
 * hype_burned; the statement's new lines; the new adapters' adapter_params). The 12 other packs are byte-identical
 * (flatdiff, empty allowlist).
 *
 * Phase 3 R6 Task 8 (RET-271) rewrote pump's pack only: its revenue moved first party on Solana (flow_usd.llama_revenue
 * and the burn_wallet_a/b_pump monitors retired for the six pump.* revenue metrics and buyback_wallet_pump /
 * terminal_buyback_wallet_pump; the statement's new lines; the pump adapters' adapter_params, which shift the later
 * entries' indices; the seeded rows of the new metrics). The 12 other packs are byte-identical (flatdiff, empty allowlist).
 *
 * Phase 3 R6 ruling R29 (RET-268) re-pinned pump's pack only: pump.mayhem_fees_daily's paramsDoc names the no-op
 * re-sweeps (ignored, counted, warned). Only that text moved; no value or metric. The 12 other packs are byte-identical.
 *
 * Phase 3 R6 ruling R34 (RET-268) re-pinned pump's pack only: pump.mayhem_fees_daily's paramsDoc adds the daily USDC
 * sweep (at par, checked against the agent's USDC gain) and the SOL-equivalent amount. Only that text moved; no value
 * or metric. The 12 other packs are byte-identical.
 *
 * Phase 3 R6 ruling R35 (RET-22) re-pinned pump's pack only: pump.mayhem_fees_daily's paramsDoc accepts the day's sweep
 * up to 60 s after 00:00:00Z, with an advisory. Only that text moved; no value or metric. The 12 other packs are
 * byte-identical.
 *
 * Phase 3 R6 ruling R36 (RET-22) re-pinned pump's pack only: pump.mayhem_fees_daily's paramsDoc opens the window 10 s
 * before 00:00:00Z (an early sweep counted with an advisory). Only that text moved; no value or metric. The 12 other
 * packs are byte-identical.
 *
 * Phase 3 R6 rulings R38/R39 (RET-22) re-pinned pump's pack only: the paramsDoc of pump.mayhem_fees_daily (held day,
 * usdc_probe, the day's USDC window) and pump.app_fees_daily (fee_wallet_usdc, held day). Only that text moved; no value
 * or metric. The 12 other packs are byte-identical.
 *
 * Phase 3 R6 ruling R38 fix round 1 (RET-22) re-pinned pump's pack only: pump.mayhem_fees_daily's paramsDoc (wsol_probe;
 * a held day needs no SOL SweepFees on it between the SOL windows). Only that text moved; no value or metric. The 12 other
 * packs are byte-identical.
 *
 * Phase 3 R6 ruling R40 (RET-22) re-pinned pump's pack only: the paramsDoc of pump.mayhem_fees_daily (no wsol_probe, no
 * held day: none fails; the USDC probe listed once the signature index shows the window end) and pump.app_fees_daily
 * (held needs a rise of 50% of the median of the line's last 7 days). Only that text moved; no value or metric. The 12
 * other packs are byte-identical. R40 fix round 3 re-pinned the app paramsDoc again (the median counts only non-held days,
 * at least 3); nothing else moved.
 *
 * Phase 3 R7 Task 6 (RET-372) rewrote crv's pack only: the llama.box level vote_incentive_run_rate_usd retired for the
 * daily flow_usd.vote_incentives (its seeded rows, which shift the later rows' ids, and chain.event_sum's adapter_params
 * entry). The 12 other packs are byte-identical.
 */
const GOLDEN = fileURLToPath(new URL('./golden/packs-13.json', import.meta.url));
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const NOW = '2026-11-03T12:00:00.000Z';
const testDb = useTestDb();

async function packOf(id: string): Promise<Record<string, unknown>> {
  await testDb.reset();
  const db = testDb();
  const loaded = loadAsset(ROOT, id);
  for (const [key, def] of Object.entries(loaded.config.metrics).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (def.type === 'flow') {
      for (let i = 0; i < 100; i++) {
        const at = `${addDays('2026-11-03', -i)}T00:00:00.000Z`;
        await insertObservation(db, { provenance: testProvenance('onchain'), assetId: id, metricKey: key, observedAt: at, periodDays: 1, value: 100 + i, fetchedAt: NOW });
      }
    } else if (def.type === 'level' || def.type === 'schedule') {
      await insertObservation(db, { provenance: testProvenance('api'), assetId: id, metricKey: key, observedAt: '2026-11-02T00:00:00.000Z', value: 7, fetchedAt: NOW });
    }
  }
  const pack = await buildContextPack(db, loaded, new Ledger(id, 'analyst', 'test'), {
    runType: 'disclosure', budgets: DEFAULT_BUDGETS.disclosure, now: new Date(NOW), trigger: {}, assetYaml: 'yaml',
  });
  const { asset_config_yaml: _yaml, ...rest } = JSON.parse(JSON.stringify(pack)) as Record<string, unknown>;
  return rest;
}

describe('context packs, golden at cc59fa7 (Task 11)', () => {
  it('every asset: the whole pack (flow rows in force, revenue_streams, everything else)', { timeout: 120_000 }, async () => {
    const now: Record<string, Record<string, unknown>> = {};
    for (const id of ALL_ASSETS) now[id] = await packOf(id);
    if (process.env.UPDATE_GOLDEN === '1') writeFileSync(GOLDEN, `${JSON.stringify(now, null, 1)}\n`);
    const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as Record<string, Record<string, unknown>>;
    expect(Object.keys(golden)).toEqual([...ALL_ASSETS]);
    // Every asset that differs, named at once.
    expect(ALL_ASSETS.filter((id) => JSON.stringify(now[id]) !== JSON.stringify(golden[id]))).toEqual([]);
    for (const id of ALL_ASSETS) {
      const flows = (now[id]!.observations_in_force as { metric: string }[]).filter((o) => o.metric.startsWith('flow_'));
      expect(flows.length, id).toBeGreaterThan(0);
      expect(now[id], id).toEqual(golden[id]);
      // toEqual ignores key order; the rendered pack is JSON text, so pin the bytes too.
      expect(JSON.stringify(now[id]), id).toBe(JSON.stringify(golden[id]));
    }
    // The golden itself: revenue_streams on exactly the assets cc59fa7 listed it for.
    expect(ALL_ASSETS.filter((id) => 'revenue_streams' in golden[id]!)).toEqual(['hype', 'link', 'lit', 'pump', 'sky', 'uni']);
  });
});

/**
 * Ruling R11.1: the pack's flow set (eligibility's flow windows) is income_statement's holders and
 * below_line-to-holders
 * metrics, and must equal the retired `holder_flows` metrics. Hard-coded from cc59fa7's assets/*.yaml (every
 * `holder_flows` entry had window_days 91, the statement's window).
 */
const V1_HOLDER_FLOWS: Record<string, string[]> = {
    // Phase 3 R4 (RET-203): AERO's holder flow moved on purpose, flow_usd.fees retired for the allocator fees and the
    // vote incentives below the line (protocol_subsidy is in_holder_flow: false).
    aero: ['flow_usd.voter_fees', 'flow_usd.vote_incentives'],
    cake: ['flow_usd.burn'],
    // Phase 3 R7 (RET-372): CRV's vote incentives, a run-rate level until then, are a daily holder flow below the line.
    crv: ['flow_usd.fees', 'flow_usd.vote_incentives'],
    cvxcrv: ['flow_usd.fees', 'flow_usd.crv', 'flow_usd.cvx'],
    // Phase 3 R5 (RET-253): HYPE's holder flow moved on purpose, the DefiLlama series retired for the fund's fee inflow
    // (af_buyback, of trading) and the burned fees (burned_fees_paid).
    hype: ['flow_usd.af_fee_inflow', 'flow_usd.hype_burned'],
    link: ['flow_usd.reserve'],
    lit: ['flow_usd.buyback'],
    pump: ['flow_usd.buyback'],
    sdcrv: ['flow_usd.fees', 'flow_usd.crv', 'flow_usd.bribes'],
    sky: ['flow_usd.stakers', 'flow_usd.buyback'],
    uni: ['flow_usd.burn'],
    vvv: ['flow_usd.burn'],
    ycrv: ['flow_usd.fees'],
};

describe('holder-flow metrics = the retired holder_flows (Task 11, R11.1)', () => {
  it.each(ALL_ASSETS)('%s', (id) => {
    const is = loadAsset(ROOT, id).config.income_statement;
    expect(holderFlowMetrics(is)).toEqual(V1_HOLDER_FLOWS[id]);
    expect(is!.window_days).toBe(91);
  });

  it('covers the 13 assets', () => {
    expect(Object.keys(V1_HOLDER_FLOWS).sort()).toEqual([...ALL_ASSETS].sort());
  });
});
