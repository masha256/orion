import type { AssetConfig } from '../config/schema.js';
import { isChainSource, type SourceOf } from '../config/sources.js';
import { OrionError } from '../types.js';
import { sha256 } from '../util/canonical.js';
import { adapterNeedsRpc } from './adapters/registry.js';
import { DERIVED_NAMES } from './derived.js';
import { sourceId } from './sourceId.js';
import { contractResolver, type SourceRequest } from './types.js';

/** Requests that one source serves together. */
export interface SourceBatch {
  sourceId: string;
  requests: SourceRequest[];
}

/** One metric fed by a transfer scan. `countFrom` holds lowercased sender addresses. */
export interface FlowMember {
  metricKey: string;
  unit: 'usd' | 'tokens';
  /** null: every counted sender (a from_any scan). */
  countFrom: string[] | null;
  /**
   * Vault-share conversion read at the day's last block; null when the token is not a share. `underlying`: the token the
   * converted amounts are in (share_price.underlying; a usd member is priced at its chain price), null when not named.
   * Addresses lowercased.
   */
  sharePrice: { address: string; functionName: string; decimals: number; underlying: string | null } | null;
}

/** transfer_flow metrics that share a token, a sink, and an allowlist share one log scan and one cursor. Addresses are lowercased. */
export interface FlowGroup {
  scanKey: string;
  sourceId: string;
  token: string;
  sink: string;
  allowlist: { name: string; address: string }[];
  /** Senders never counted and never reported as unlisted (from_ignore, all members). Not part of the scan key. */
  ignore: string[];
  /** Implementations whose EIP-1167 clones are ignored (from_ignore_clones_of, all members). Not part of the scan key. */
  ignoreClonesOf: string[];
  /** Beacons whose BeaconProxy senders are ignored (from_ignore_beacons_of, all members). Not part of the scan key. */
  ignoreBeaconsOf: string[];
  /** Transfers below this many tokens are ignored as dust (ignore_below_tokens; the largest of the members). Set only when given. */
  ignoreBelowTokens?: number;
  /** Every sender not ignored is the flow (from_any): none is unlisted. Set only when true, so plan fixtures keep their shape. */
  anySender?: true;
  /** How a mint's sender is read (mint_sender on any member). Not part of the scan key. */
  mintSender?: 'erc4626_deposit';
  members: FlowMember[];
}

export interface FetchPlan {
  batches: SourceBatch[];
  flowGroups: FlowGroup[];
  /** Computed from stored observations after the fetch phase. */
  derived: SourceRequest[];
  needsRpc: boolean;
}

export function hasSources(asset: AssetConfig): boolean {
  return Object.values(asset.metrics).some((def) => def.source !== undefined);
}

/** Identifies the scan (and its shared fetch_cursors row) that a transfer_flow source belongs to. */
function flowScanKey(s: SourceOf<'transfer_flow'>, address: (name: string) => string): string {
  const token = address(s.token);
  const sink = address(s.to);
  const allowlist = s.from_any ? ['*'] : [...s.from_allowlist!].map(address).sort();
  return sha256(`${token}|${sink}|${allowlist.join(',')}`).slice(0, 16);
}

export function buildPlan(asset: AssetConfig, opts: { metrics?: string[] } = {}): FetchPlan {
  const wanted = opts.metrics && opts.metrics.length > 0 ? new Set(opts.metrics) : null;
  for (const key of wanted ?? []) {
    const def = asset.metrics[key];
    if (!def) throw new OrionError('unknown_metric', `metric "${key}" is not defined in assets/${asset.id}.yaml`);
    if (!def.source) throw new OrionError('no_source', `metric "${key}" has no source; it is entered by hand`);
  }

  const contract = contractResolver(asset);
  const address = (name: string) => contract(name).toLowerCase();

  if (wanted) {
    // A transfer_flow metric shares its scan cursor (fetch_cursors, keyed by scanKey) with every other
    // metric fed by the same token/sink/allowlist scan: the scan reads the same days for all of them at
    // the same cost. Narrowing to just one member would advance the shared cursor past days the other
    // members never got, leaving permanent gaps in them. So requesting one member pulls in the rest: the scan and its
    // pricing run once for all of them. Only the listed members are written, though (ruling R20): scanFlowGroup gets the
    // listed set and leaves the cursor where it was while any member is withheld.
    const membersByScanKey = new Map<string, string[]>();
    for (const [metricKey, def] of Object.entries(asset.metrics)) {
      const s = def.source;
      if (!s || s.type !== 'transfer_flow') continue;
      const scanKey = flowScanKey(s, address);
      membersByScanKey.set(scanKey, [...(membersByScanKey.get(scanKey) ?? []), metricKey]);
    }
    for (const key of [...wanted]) {
      const def = asset.metrics[key];
      if (!def?.source || def.source.type !== 'transfer_flow') continue;
      const scanKey = flowScanKey(def.source, address);
      for (const member of membersByScanKey.get(scanKey) ?? []) wanted.add(member);
    }
  }
  const batches = new Map<string, SourceBatch>();
  const groups = new Map<string, FlowGroup>();
  const derived: SourceRequest[] = [];
  let needsRpc = false;

  const enqueue = (request: SourceRequest) => {
    const s = request.source;
    if (isChainSource(s) || (s.type === 'adapter' && adapterNeedsRpc(s))) needsRpc = true;
    const id = sourceId(s);
    const batch = batches.get(id) ?? { sourceId: id, requests: [] };
    batch.requests.push(request);
    batches.set(id, batch);
  };

  for (const [metricKey, def] of Object.entries(asset.metrics)) {
    const s = def.source;
    if (!s || (wanted && !wanted.has(metricKey))) continue;

    if (s.type === 'derived') {
      if (!DERIVED_NAMES.includes(s.name)) throw new OrionError('unknown_derived', `metrics.${metricKey}: unknown derived source "${s.name}"`);
      derived.push({ metricKey, role: 'primary', source: s, tolerancePct: def.tolerance_pct });
    } else if (s.type === 'transfer_flow') {
      needsRpc = true;
      const allowlist = [...(s.from_allowlist ?? [])].sort().map((name) => ({ name, address: address(name) }));
      const token = address(s.token);
      const sink = address(s.to);
      const scanKey = flowScanKey(s, address);
      const group = groups.get(scanKey) ?? { scanKey, sourceId: sourceId(s), token, sink, allowlist, ignore: [], ignoreClonesOf: [], ignoreBeaconsOf: [], members: [] };
      const union = (a: string[], b: string[] | undefined) => [...new Set([...a, ...(b ?? []).map(address)])].sort();
      group.ignore = union(group.ignore, s.from_ignore);
      group.ignoreClonesOf = union(group.ignoreClonesOf, s.from_ignore_clones_of);
      group.ignoreBeaconsOf = union(group.ignoreBeaconsOf, s.from_ignore_beacons_of);
      if (s.mint_sender) group.mintSender = s.mint_sender;
      if (s.from_any) group.anySender = true;
      if (s.ignore_below_tokens !== undefined) group.ignoreBelowTokens = Math.max(group.ignoreBelowTokens ?? 0, s.ignore_below_tokens);
      group.members.push({
        metricKey,
        unit: s.unit,
        countFrom: s.from_any ? null : (s.count_from ?? s.from_allowlist!).map(address),
        sharePrice: s.share_price
          ? {
            address: address(s.share_price.contract), functionName: s.share_price.function, decimals: s.share_price.decimals,
            underlying: s.share_price.underlying === undefined ? null : address(s.share_price.underlying),
          }
          : null,
      });
      groups.set(scanKey, group);
    } else {
      enqueue({ metricKey, role: 'primary', source: s, tolerancePct: def.tolerance_pct });
    }

    for (const check of def.cross_checks ?? []) {
      enqueue({ metricKey, role: 'cross_check', source: check.source, tolerancePct: check.tolerance_pct ?? def.tolerance_pct });
    }
  }

  if (needsRpc && !asset.ingest) {
    throw new OrionError('invalid_source_config', `assets/${asset.id}.yaml reads from a chain but has no ingest block`);
  }
  return { batches: [...batches.values()], flowGroups: [...groups.values()], derived, needsRpc };
}
