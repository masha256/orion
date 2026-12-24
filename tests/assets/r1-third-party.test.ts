import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { listAssetIds } from '../../src/config/load.js';
import { THIRD_PARTY_HOST } from '../../src/report/sourceTypes.js';
import { collectUses, loadAssets } from '../../tools/sources-register/generate.js';

/**
 * Phase 3 R1 (spec §5): the 12 assets other than AERO read no DefiLlama/CoinGecko figure that feeds no revenue, holder
 * flow or price. Its out-of-scope list is now empty: prices and circulating supplies went on chain in R2/R3, HYPE's
 * af_buyback / revenue_proxy left in R5 (RET-253), PUMP's llama_revenue and solana.supply_burn_daily's history in R6
 * (RET-22), and CRV's llama.box vote incentives in R7 (RET-372). So no asset, AERO included, names a third-party host
 * (last describe). Identifiers (external_ids) stay until R8.
 */
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ASSETS_DIR = join(ROOT, 'assets');
const R1_ASSETS = ['cake', 'crv', 'cvxcrv', 'hype', 'link', 'lit', 'pump', 'sdcrv', 'sky', 'uni', 'vvv', 'ycrv'];

/** `<asset>:<metric>` whose primary source may still be a `defillama` read (out of scope for R1): none since R6 (RET-22). */
const DEFILLAMA_ALLOWED = new Set<string>([]);

interface Found { asset: string; metric: string; where: string; source: Record<string, unknown> }

/** Every source object of one asset's metrics: the primary and each cross-check. */
function sources(asset: string): Found[] {
  const doc = parseYaml(readFileSync(join(ASSETS_DIR, `${asset}.yaml`), 'utf8')) as { metrics?: Record<string, unknown> };
  const out: Found[] = [];
  for (const [metric, raw] of Object.entries(doc.metrics ?? {})) {
    const m = raw as { source?: Record<string, unknown>; cross_checks?: { source: Record<string, unknown> }[] };
    if (m?.source) out.push({ asset, metric, where: 'source', source: m.source });
    (m?.cross_checks ?? []).forEach((c, i) => out.push({ asset, metric, where: `cross_checks[${i}]`, source: c.source }));
  }
  return out;
}

const all = R1_ASSETS.flatMap(sources);

describe('Phase 3 R1: no third-party read outside the out-of-scope list (12 assets)', () => {
  it('has the 12 assets plus AERO in assets/', () => {
    const present = readdirSync(ASSETS_DIR).filter((f) => f.endsWith('.yaml')).map((f) => f.replace(/\.yaml$/, ''));
    expect([...R1_ASSETS, 'aero'].every((a) => present.includes(a))).toBe(true);
  });

  it('has no defillama source except the out-of-scope primaries', () => {
    const bad = all.filter((s) => s.source.type === 'defillama' && !(s.where === 'source' && DEFILLAMA_ALLOWED.has(`${s.asset}:${s.metric}`)));
    expect(bad.map((s) => `${s.asset}:${s.metric}:${s.where}`)).toEqual([]);
  });

  it('has no coins.llama.fi or defillama-datasets url anywhere in the 12 YAMLs', () => {
    const hits = R1_ASSETS.filter((a) => /coins\.llama\.fi|defillama-datasets/.test(readFileSync(join(ASSETS_DIR, `${a}.yaml`), 'utf8')));
    expect(hits).toEqual([]);
  });

  it('has no coingecko source with field total_supply', () => {
    const bad = all.filter((s) => s.source.type === 'coingecko' && s.source.field === 'total_supply');
    expect(bad.map((s) => `${s.asset}:${s.metric}:${s.where}`)).toEqual([]);
  });

  it('references lit.unlocks_next_year from no asset (the adapter stays until R8)', () => {
    const users = [...R1_ASSETS, 'aero'].flatMap(sources).filter((s) => s.source.type === 'adapter' && s.source.name === 'lit.unlocks_next_year');
    expect(users.map((s) => `${s.asset}:${s.metric}`)).toEqual([]);
  });

  it('reads LIT and PUMP unlocks from the cited schedule', () => {
    for (const asset of ['lit', 'pump']) {
      const u = sources(asset).find((s) => s.metric === 'unlocks_next_year' && s.where === 'source');
      expect(u?.source.name).toBe('schedule.unlocks_next_year');
    }
  });
});

/** Every string anywhere inside a source object: its url, its params, their citations. */
function strings(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (v === null || typeof v !== 'object') return [];
  return Object.values(v).flatMap(strings);
}
const thirdPartyUrl = (s: string): boolean => /^https?:\/\//.test(s) && THIRD_PARTY_HOST.test(new URL(s).hostname);

describe('Phase 3 R7: no asset reads a third-party host (13 assets, RET-372)', () => {
  const ids = listAssetIds(ROOT);
  const every = ids.flatMap(sources);

  it('the walk covers the 13 assets, cross-checks included, and catches a llama host', () => {
    expect(ids).toEqual([...R1_ASSETS, 'aero'].sort());
    expect(every.some((s) => s.where !== 'source')).toBe(true);
    const planted = { type: 'adapter', params: { nested: [{ url: 'https://llama.box/x' }, 'https://coins.llama.fi/y', 'https://notllama.box/z'] } };
    expect(strings(planted).filter(thirdPartyUrl)).toEqual(['https://llama.box/x', 'https://coins.llama.fi/y']);
  });

  it('no asset YAML source names a llama host', () => {
    const bad = every.filter((s) => s.source.type === 'defillama' || s.source.type === 'defillama_share' || strings(s.source).some(thirdPartyUrl));
    expect(bad.map((s) => `${s.asset}:${s.metric}:${s.where}`)).toEqual([]);
  });

  it('nor does an adapter read one by default (the register\'s resolved endpoints)', () => {
    const hosts = [...collectUses(loadAssets(ROOT)).keys()].filter((k) => !k.startsWith('rpc:'));
    expect(hosts.length).toBeGreaterThan(0);
    expect(hosts.filter((h) => THIRD_PARTY_HOST.test(h))).toEqual([]);
  });

  it('no asset names vote_incentive_run_rate_usd', () => {
    expect(ids.filter((a) => readFileSync(join(ASSETS_DIR, `${a}.yaml`), 'utf8').includes('vote_incentive_run_rate_usd'))).toEqual([]);
  });
});
