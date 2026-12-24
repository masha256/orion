import type { MetricDef } from '../config/schema.js';
import type { SourceConfig } from '../config/sources.js';
import { isPriceAdapter, priceSourceVenue } from '../prices/venue.js';

/**
 * The source ladder (spec 2026-10-28 §2): the rung every metric's primary source sits on. `third_party` is the label for
 * what Phase 3 removes (DefiLlama, community APIs such as Llama Airforce's llama.box), so the report can flag every
 * figure that still depends on one.
 */
export type SourceType =
  | 'contract_state'
  | 'log_scan'
  | 'first_party_api'
  | 'pool_scan'
  | 'disclosure'
  | 'derived'
  | 'constant'
  | 'market_data'
  | 'third_party';

/** The rungs a listed protocol's revenue, holder and supply lines may sit on (spec §2 deferral, D6). */
export const LISTING_RUNGS: ReadonlySet<SourceType> = new Set(['contract_state', 'log_scan', 'first_party_api', 'pool_scan', 'disclosure', 'derived', 'constant', 'market_data']);

/**
 * Each code adapter's rung, by name, read from what the adapter calls: chain reads are contract state, a protocol's own
 * API is first party. `lit.unlocks_next_year` reads DefiLlama's emissions dataset (its default url), so it is third party
 * although the other `lit.*` adapters read Lighter. `schedule.unlocks_next_year` reads nothing: it computes a schedule the
 * asset YAML cites, so it is a disclosure (its rows are `disclosed` and carry the citation). An adapter missing here has
 * no rung (null) until it is added.
 */
export const ADAPTER_SOURCE_TYPES: Readonly<Record<string, SourceType>> = {
  'cake.emission_rate_annual': 'contract_state',
  'chain.counter_rate': 'contract_state',
  'chain.view_sum': 'contract_state',
  'chain.v2_pool_twap_price': 'contract_state',
  'chain.cl_pool_spot_price': 'contract_state',
  // The Votemarket claim events of a curated contract list (Phase 3 R7), priced on chain.
  'chain.event_sum': 'log_scan',
  'crv.emission_rate_annual': 'contract_state',
  'hype.total_supply': 'first_party_api',
  'hype.circulating_supply': 'first_party_api',
  'hype.staked_supply': 'first_party_api',
  'hype.emission_rate_annual': 'first_party_api',
  'hype.reserve_yield_payments': 'first_party_api',
  'hype.spot_balance': 'first_party_api',
  'hype.gross_supply': 'first_party_api',
  'hype.fund_fee_buys_daily': 'first_party_api',
  'hype.fund_fee_inflow_daily': 'first_party_api',
  'hype.supply_burn_daily': 'first_party_api',
  'lit.treasury_buys_daily': 'first_party_api',
  'lit.exchange_fees_daily': 'first_party_api',
  'lit.app_fee_share': 'first_party_api',
  'lit.staking_pool': 'first_party_api',
  'lit.unlocks_next_year': 'third_party',
  // The pool scan (Phase 3 R4): pool tapes, gauges and VRM streams over a curated factory list, priced on chain.
  'pool.tape_fees_daily': 'pool_scan',
  'pool.vrm_incentives_daily': 'pool_scan',
  // PUMP's revenue from Solana fee drains (Phase 3 R6): the BuybackVaults' balances and SweepBuyback amounts.
  'pump.curve_fees_daily': 'contract_state',
  // PumpSwap's protocol fees from the ClaimProtocolFees events in one address's transactions.
  'pump.pumpswap_fees_daily': 'log_scan',
  // Mayhem's fees from the agent's daily SweepFees tx (its log and balance changes).
  'pump.mayhem_fees_daily': 'log_scan',
  // Terminal's fees from wallet balances at the day boundaries and the fee wallet's sweeps.
  'pump.terminal_fees_daily': 'contract_state',
  // The app fee from the fee wallet's USDC sweeps in one token account's transactions.
  'pump.app_fees_daily': 'log_scan',
  'schedule.unlocks_next_year': 'disclosure',
  'solana.token_supply': 'contract_state',
  'solana.owner_balance': 'contract_state',
  'solana.supply_less_owners': 'contract_state',
  'solana.owners_balance': 'contract_state',
  'solana.supply_burn_daily': 'contract_state',
  'vvv.staker_emission_share': 'contract_state',
  'vvv.diem_target_supply': 'contract_state',
  'vvv.staker_share_from_api': 'first_party_api',
  'vvv.burn_history_tokens': 'first_party_api',
  // The price adapters' rung is their ref's method's (src/prices/venue.ts): an EVM or Solana method is contract state,
  // a venue's candle (Hyperliquid, Lighter) first party. These are the rungs of a source with no ref noted.
  'price.token': 'contract_state',
  'price.token_check': 'contract_state',
};

/** An adapter source's rung: a price adapter's by its ref's method, any other adapter's by its name. */
export function adapterSourceType(s: { type: 'adapter'; name: string; params?: Record<string, unknown> }): SourceType | null {
  if (isPriceAdapter(s.name)) return priceSourceVenue(s).rung;
  return ADAPTER_SOURCE_TYPES[s.name] ?? null;
}

/**
 * Hosts of third-party aggregators reached through `http_json` (DefiLlama's coins/api hosts, Llama Airforce). No asset
 * reads one since Phase 3 R7 (tests/assets/r1-third-party.test.ts); it stays as the guard that would flag one.
 */
export const THIRD_PARTY_HOST = /(^|\.)llama\.(fi|box)$/;

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
};

/** The flow or level metrics a `derived` source reads (`metric`, `metrics`, `minus`; level_gap_pct's `a` and `b`). */
export function derivedInputs(s: Extract<SourceConfig, { type: 'derived' }>): string[] {
  const p = (s.params ?? {}) as Record<string, unknown>;
  const names = (x: unknown): string[] => (typeof x === 'string' ? [x] : Array.isArray(x) ? x.filter((m): m is string => typeof m === 'string') : []);
  return [...names(p.metric), ...names(p.metrics), ...names(p.minus), ...names(p.a), ...names(p.b)];
}

/**
 * A source's rung. A `derived` source is `derived`, or `third_party` when the asset's metrics are given and any metric
 * it reads (through derived chains too) sits on a third-party source: a rate computed from DefiLlama is still DefiLlama.
 */
export function typeOfSource(s: SourceConfig, metrics?: Readonly<Record<string, MetricDef>>, seen: ReadonlySet<string> = new Set()): SourceType | null {
  switch (s.type) {
    case 'coingecko':
      return 'market_data';
    case 'transfer_flow':
      return 'log_scan';
    case 'contract_read':
    case 'erc20_supply':
      return 'contract_state';
    case 'adapter':
      return adapterSourceType(s);
    case 'defillama':
    case 'defillama_share':
      return 'third_party';
    case 'http_json':
      return THIRD_PARTY_HOST.test(hostOf(s.url)) ? 'third_party' : 'first_party_api';
    case 'constant':
      return 'constant';
    case 'derived': {
      if (metrics === undefined) return 'derived';
      for (const m of derivedInputs(s)) {
        const def = metrics[m];
        if (def === undefined || seen.has(m)) continue;
        if (sourceTypeOf(def, metrics, new Set([...seen, m])) === 'third_party') return 'third_party';
      }
      return 'derived';
    }
  }
}

/**
 * A metric's rung, from its primary source; a metric with no source is entered by hand with a citation (disclosure).
 * Pass the asset's metrics to let a derived metric inherit `third_party` from its inputs.
 */
export function sourceTypeOf(def: MetricDef, metrics?: Readonly<Record<string, MetricDef>>, seen?: ReadonlySet<string>): SourceType | null {
  if (def.source === undefined) return def.fetcher === 'manual' ? 'disclosure' : null;
  return typeOfSource(def.source, metrics, seen);
}

/** The rungs of a metric's `cross_checks` sources (a DefiLlama cross-check is a third-party dependency too). */
export function crossCheckTypesOf(def: MetricDef, metrics?: Readonly<Record<string, MetricDef>>): SourceType[] {
  return (def.cross_checks ?? []).map((c) => typeOfSource(c.source, metrics)).filter((t): t is SourceType => t !== null);
}

/** `<rung>:<what>` for the provenance list: the adapter name, the API host, or the source type. Never a full URL (keys). */
export function sourceLabelOf(def: MetricDef): string | null {
  const t = sourceTypeOf(def);
  if (t === null) return null;
  const s = def.source;
  if (s === undefined) return `${t}:manual`;
  if (s.type === 'adapter') return `${t}:${s.name}`;
  if (s.type === 'http_json') return `${t}:${hostOf(s.url)}`;
  return `${t}:${s.type}`;
}
