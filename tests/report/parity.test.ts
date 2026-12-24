import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { incomeStatementV2, type IsV2 } from '../../src/report/incomeStatement.js';
import { getPath, PARITY, PARITY_PATHS } from '../../src/report/parity.js';
import { ALL_ASSETS, repoAsset, syntheticInput } from '../helpers/syntheticReport.js';

const PARITY_ASSETS = ['aero', 'cake', 'crv', 'cvxcrv', 'hype', 'link', 'pump', 'sky', 'uni', 'vvv'];
/**
 * Phase 3 R4 (RET-203): AERO's revenue moved on chain (two revenue lines, an LP cost line, incentives below the line), so
 * its v2 figures no longer equal v1's by design. Phase 3 R5 (RET-253): HYPE's revenue moved first party (the fund's
 * inflow / 0.99, a burned-fees line, HLP 1 percent a cost), likewise. Phase 3 R6 (RET-22): PUMP's revenue moved first
 * party on Solana (five products, DefiLlama retired), likewise. Their maps stay (the new line ids, see PARITY_PATHS) and
 * are checked for shape below; the rel-1e-12 equality covers the other six.
 */
const R4_CHANGED = ['aero', 'hype', 'pump'];
/**
 * Phase 3 R7 (RET-372): CRV's vote incentives moved from a third-party run rate (a level) to a daily on-chain flow, so
 * holder flow and what is built on it no longer equal v1's by design. Its lines keep their ids and every pair; the ones
 * R7 leaves alone are still held to v1 at rel 1e-12 (the CRV test below). v1's frozen golden is not edited.
 */
const R7_CHANGED = ['crv'];
/**
 * Lines with no v1 counterpart, so no pair: AERO's LP revenue (R4), HYPE's burned fees and their payout (R5), PUMP's
 * revenue lines (R6: v1's one DefiLlama stream covered every product at once).
 */
const PUMP_REVENUE = ['curve', 'pumpswap_sol', 'pumpswap_usdc', 'app', 'mayhem', 'terminal'];
const NO_V1_LINE: Record<string, string[]> = { aero: ['lp_rev'], hype: ['burned_fees', 'burned_fees_paid'], pump: PUMP_REVENUE };
const PARITY_EQUAL = PARITY_ASSETS.filter((a) => !R4_CHANGED.includes(a) && !R7_CHANGED.includes(a));
const REL = 1e-12;
const rel = (a: number | null, b: number | null) => (a === null && b === null ? 0 : a === null || b === null ? Infinity : a === b ? 0 : Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b)));

/**
 * The v1 report of each repo asset on the synthetic series, as cc59fa7 computed it (before Task 11 retired v1 and its
 * config): the old side of the cross-release proof, which reads it from an old release's JSON the same way.
 */
const V1_GOLDEN = JSON.parse(readFileSync(fileURLToPath(new URL('./golden/v1-report-13.json', import.meta.url)), 'utf8')) as Record<string, V1>;
type V1 = any;

/**
 * Both statements for a repo asset on synthetic series, as the report JSON carries them: v1 frozen, v2 computed now.
 */
function reports(id: string): { v1: V1; v2: IsV2 } {
  const input = syntheticInput(repoAsset(id));
  return { v1: structuredClone(V1_GOLDEN[id]), v2: JSON.parse(JSON.stringify(incomeStatementV2(input))) };
}

/** v2 of a repo asset on the same synthetic series, passed as the loader does with every USD day on basis daily_mean. */
function onDailyMean(id: string): IsV2 {
  const input = syntheticInput(repoAsset(id));
  const priceBasis = new Map([...input.daily].filter(([m]) => m.startsWith('flow_usd.')).map(([m, days]) => [m, new Map([...days.keys()].map((d) => [d, 'daily_mean' as const]))]));
  const v2 = JSON.parse(JSON.stringify(incomeStatementV2({ ...input, statementDaily: input.daily, priceBasis }))) as IsV2;
  expect(JSON.stringify(v2)).toContain('"priceBasis":"daily_mean"');
  return v2;
}

const num = (obj: unknown, path: string): number => {
  const x = getPath(obj, path);
  if (typeof x !== 'number') throw new Error(`${path} is ${JSON.stringify(x)}`);
  return x;
};

describe('parity map (ruling R7)', () => {
  it('covers exactly the 10 unchanged assets', () => {
    expect(Object.keys(PARITY_PATHS).sort()).toEqual(PARITY_ASSETS);
    expect(Object.keys(PARITY).sort()).toEqual(PARITY_ASSETS);
  });

  it.each(PARITY_EQUAL)('%s: every pair is equal at rel 1e-12 on synthetic 200-day series', (id) => {
    const { v1, v2 } = reports(id);
    const pairs = PARITY[id](v2, v1);
    expect(pairs.length).toBe(PARITY_PATHS[id].length);
    const bad = pairs.filter(([, a, b]) => !(rel(a, b) <= REL));
    expect(bad).toEqual([]);
    // The figures the proof leans on are real numbers, not null = null.
    const byLabel = new Map(pairs.map(([l, a]) => [l, a]));
    for (const l of ['revenue', 'holders', ...(id === 'sky' ? [] : ['protocol']), 'payout ratio', 'holder flow total', 'holder flow total net', 'yield shareholder', 'dilution pct']) {
      expect(byLabel.get(l), `${id} ${l}`).toEqual(expect.any(Number));
    }
  });

  it.each(PARITY_EQUAL)('%s: a report whose USD days are on basis daily_mean (Phase 3 R2) reads the same pairs', (id) => {
    const pairs = PARITY[id](onDailyMean(id), structuredClone(V1_GOLDEN[id]));
    expect(pairs.filter(([, a, b]) => !(rel(a, b) <= REL))).toEqual([]);
  });

  it('covers revenue, each holders line, holder flow, protocol, costs, payout ratio, every yield and dilution for each asset', () => {
    for (const id of PARITY_ASSETS) {
      const asset = repoAsset(id);
      const v2Paths = PARITY_PATHS[id].map((p) => p[1]);
      // SKY's v1 protocol is a rounding residue of a remainder (see PARITY_PATHS.sky).
      const totals = ['revenue.annualized', 'holderFlow.gross', 'protocol.annualized', 'operatingCosts.annualized', 'ratios.payoutRatio', 'dilution.pct'].filter((p) => id !== 'sky' || p !== 'protocol.annualized');
      for (const p of totals) {
        expect(v2Paths, `${id} ${p}`).toContain(`incomeStatement.${p}`);
      }
      for (const k of ['cash', 'buyback', 'shareholder', 'dilution', 'netShareholder', 'multiple', 'pegTrailing']) expect(v2Paths).toContain(`incomeStatement.yields.${k}`);
      for (const h of asset.income_statement!.holders ?? []) {
        if (NO_V1_LINE[id]?.includes(h.id)) continue;
        expect(v2Paths, `${id} holders ${h.id}`).toContain(`incomeStatement.holders.lines[id=${h.id}].annualized`);
        // AERO (R4): v1's holder flow was the retired series, and lp_rev has no v1 line (PARITY_PATHS.aero).
        if (!R4_CHANGED.includes(id)) expect(v2Paths, `${id} holder flow ${h.id}`).toContain(`incomeStatement.holderFlow.lines[id=${h.id}].gross`);
      }
      for (const r of asset.income_statement!.revenue) {
        if (NO_V1_LINE[id]?.includes(r.id)) continue;
        expect(v2Paths, `${id} revenue ${r.id}`).toContain(`incomeStatement.revenue.lines[id=${r.id}].annualized`);
      }
    }
  });

  it('covers what v1 publishes and v2 restates (fix round 1, M1): per-flow net/yield/growth, protocol growth, line growth, price, volume', () => {
    for (const id of PARITY_ASSETS) {
      const asset = repoAsset(id);
      const pairs = PARITY_PATHS[id];
      const v2Paths = pairs.map((p) => p[1]);
      const v1Of = new Map(pairs.map((p) => [p[1], p[2]]));
      expect(v1Of.get('incomeStatement.priceBasis.price'), id).toBe('price');
      expect(pairs.some((p) => p[1] === 'incomeStatement.revenue.annualized' && p[2] === 'income.revenue.annualized'), id).toBe(true);
      // The published top-level revenue figures too (VVV's growth is only there).
      expect(pairs.some((p) => p[1] === 'incomeStatement.revenue.annualized' && p[2] === 'revenue.annualized'), id).toBe(true);
      expect(pairs.some((p) => p[1] === 'incomeStatement.revenue.growth.annualized' && p[2] === 'revenue.growth.annualized'), id).toBe(true);
      if (id !== 'sky') expect(v2Paths, id).toContain('incomeStatement.protocol.growth.annualized');
      for (const h of R4_CHANGED.includes(id) ? [] : asset.income_statement!.holders ?? []) {
        for (const k of ['net', 'yield', 'growth.annualized']) expect(v2Paths, `${id} ${h.id} ${k}`).toContain(`incomeStatement.holderFlow.lines[id=${h.id}].${k}`);
      }
      const v1 = V1_GOLDEN[id];
      if (v1.revenue?.basis === 'streams' || v1.revenue?.basis === 'disclosed') {
        for (const r of asset.income_statement!.revenue.filter((x) => !NO_V1_LINE[id]?.includes(x.id))) expect(v2Paths, `${id} ${r.id} growth`).toContain(`incomeStatement.revenue.lines[id=${r.id}].growth.annualized`);
      }
      // Phase 3 R1: CAKE's and UNI's volume is not_measured (DefiLlama's gross fees removed), so v2 has no figure to pair.
      if (v1.volume && Array.isArray(asset.income_statement!.volume)) {
        expect(v1Of.get('incomeStatement.volume.annualized'), id).toBe('volume.annualized');
        expect(v1Of.get('incomeStatement.volume.growth.annualized'), id).toBe('volume.growth.annualized');
      }
    }
    expect(PARITY_PATHS.hype.map((p) => p[1])).toContain('incomeStatement.revenue.growthExNew.annualized');
    const vvv = new Map(PARITY_PATHS.vvv.map((p) => [p[1], p[2]]));
    // Phase 3 R1 removed VVV's revenue cross-check (DefiLlama's dailyRevenue): no pair for it.
    expect(vvv.has('incomeStatement.revenue.lines[id=business].crossCheck.annualized')).toBe(false);
    expect(vvv.get('incomeStatement.revenue.lines[id=business].growth.annualized')).toBe('revenue.streams[id=business].growth.annualized');
    expect(PARITY_PATHS.cvxcrv.map((p) => p[1])).toContain('incomeStatement.volume.annualized');
    for (const a of ['cake', 'uni']) expect(PARITY_PATHS[a].map((p) => p[1]), a).not.toContain('incomeStatement.volume.annualized');
  });

  it('AERO (Phase 3 R4): the map names the new line ids, every pair reads a number, and the figures R4 leaves alone still match', () => {
    const { v1, v2 } = reports('aero');
    const pairs = PARITY.aero(v2, v1);
    expect(PARITY_PATHS.aero.map((p) => p[1])).toEqual(expect.arrayContaining([
      'incomeStatement.revenue.lines[id=voter_rev].annualized', 'incomeStatement.holders.lines[id=voter_fees].annualized',
    ]));
    // The retired flow has no pair, and no path names a retired line id.
    expect(PARITY_PATHS.aero.some((p) => p[2].startsWith('flows[id=fees]') || p[1].includes('[id=fees]') || p[1].includes('[id=bribes]'))).toBe(false);
    const byLabel = new Map(pairs.map(([l, a, b]) => [l, [a, b]] as const));
    for (const l of ['revenue', 'holders', 'protocol', 'holder flow total', 'revenue line voter_rev', 'holders line voter_fees']) {
      expect(byLabel.get(l)![0], `aero ${l}`).toEqual(expect.any(Number));
      expect(byLabel.get(l)![1], `aero ${l}`).toEqual(expect.any(Number));
    }
    // Price, dilution and the empty protocol/operating sections do not read the revenue series.
    for (const l of ['price', 'dilution pct', 'yield dilution', 'protocol', 'operating costs = v1 costs', 'yield buyback']) {
      const [a, b] = byLabel.get(l)!;
      expect(rel(a, b), `aero ${l}`).toBeLessThanOrEqual(REL);
    }
    // Below the line to holders is the vote_incentives line alone (protocol_subsidy is shown, in_holder_flow: false).
    const line = (id: string) => v2.belowLine.lines.find((b) => b.id === id)!;
    expect(line('protocol_subsidy').annualized).toEqual(expect.any(Number));
    expect(line('protocol_subsidy').annualized!).toBeGreaterThan(0);
    expect(v2.belowLine.toHolders).toBe(line('vote_incentives').annualized);
    expect(v2.holderFlow.lines.map((l) => l.id)).toEqual(['voter_fees', 'vote_incentives']);
  });

  it('HYPE (Phase 3 R5): the map names the new line ids, every pair reads its paths, and the figures R5 leaves alone still match', () => {
    const { v1, v2 } = reports('hype');
    const pairs = PARITY.hype(v2, v1);
    expect(pairs.length).toBe(PARITY_PATHS.hype.length);
    expect(PARITY_PATHS.hype.map((p) => p[1])).toEqual(expect.arrayContaining([
      'incomeStatement.revenue.lines[id=trading].annualized', 'incomeStatement.revenue.lines[id=reserve_yield].annualized',
      'incomeStatement.holders.lines[id=af_buyback].annualized', 'incomeStatement.holders.lines[id=reserve_yield_paid].annualized',
    ]));
    // burned_fees and burned_fees_paid have no v1 line: no pair names them.
    expect(PARITY_PATHS.hype.some((p) => p[1].includes('burned_fees'))).toBe(false);
    const byLabel = new Map(pairs.map(([l, a, b]) => [l, [a, b]] as const));
    for (const l of ['revenue', 'holders', 'protocol', 'holder flow total', 'revenue line trading', 'holders line af_buyback', 'revenue line reserve_yield']) {
      expect(byLabel.get(l)![0], `hype ${l}`).toEqual(expect.any(Number));
      expect(byLabel.get(l)![1], `hype ${l}`).toEqual(expect.any(Number));
    }
    // The price and the reserve yield read the same series as before (its synthetic series kept its place).
    for (const l of ['price', 'revenue line reserve_yield', 'holders line reserve_yield_paid']) {
      const [a, b] = byLabel.get(l)!;
      expect(rel(a, b), `hype ${l}`).toBeLessThanOrEqual(REL);
    }
    // Trading is the inflow / 0.99; HLP takes 1 percent of it, the fund (af_buyback) 99.
    const rev = (id: string) => v2.revenue.lines.find((l) => l.id === id)!.annualized!;
    expect(v2.holders.lines.find((l) => l.id === 'af_buyback')!.annualized).toBeCloseTo(rev('trading') * 0.99, 6);
    expect(v2.costOfRevenue.lines.find((l) => l.id === 'hlp')!.annualized).toBeCloseTo(rev('trading') * 0.01, 6);
    expect(v2.holders.lines.find((l) => l.id === 'burned_fees_paid')!.annualized).toBeCloseTo(rev('burned_fees'), 6);
  });

  it('PUMP (Phase 3 R6): no pair names a revenue line, every pair reads its paths, and the burn figures R6 leaves alone still match', () => {
    const { v1, v2 } = reports('pump');
    const pairs = PARITY.pump(v2, v1);
    expect(pairs.length).toBe(PARITY_PATHS.pump.length);
    // v1's DefiLlama stream has no pair; no path names a revenue line.
    expect(PARITY_PATHS.pump.some((p) => p[1].includes('revenue.lines') || p[2].includes('revenue.streams'))).toBe(false);
    expect(v2.revenue.lines.map((l) => l.id)).toEqual(PUMP_REVENUE);
    const byLabel = new Map(pairs.map(([l, a, b]) => [l, [a, b]] as const));
    for (const l of ['holders', 'holder flow total', 'holders line buyback']) {
      expect(byLabel.get(l)![0], `pump ${l}`).toEqual(expect.any(Number));
      expect(byLabel.get(l)![1], `pump ${l}`).toEqual(expect.any(Number));
    }
    // Ruling R25: no not_measured revenue line, so the revenue total, the protocol remainder and the payout ratio are
    // figures on both sides (v2 sums the first-party lines, v1 read DefiLlama's total: not expected to be equal).
    expect(v2.revenue.notMeasured).toEqual([]);
    for (const l of ['revenue', 'protocol', 'payout ratio']) {
      expect(byLabel.get(l)![0], `pump ${l}`).toEqual(expect.any(Number));
      expect(byLabel.get(l)![1], `pump ${l}`).toEqual(expect.any(Number));
    }
    // The burn reads the same series as before (its synthetic series kept its place): holder flow, its yield and the
    // holders line match; so do the price and the dilution.
    for (const l of [
      'price', 'dilution pct', 'yield dilution', 'yield buyback', 'holders line buyback', 'holder flow total', 'holder flow total net', 'holder flow burn',
      'holder flow line buyback', 'holder flow line buyback net', 'holder flow line buyback yield',
    ]) {
      const [a, b] = byLabel.get(l)!;
      expect(rel(a, b), `pump ${l}`).toBeLessThanOrEqual(REL);
    }
  });

  it.each(['stored', 'daily_mean'] as const)('CRV (Phase 3 R7), USD days on basis %s: only the pairs built on the vote incentives moved; every other one still equals v1', (basis) => {
    const v1: V1 = structuredClone(V1_GOLDEN.crv);
    const v2 = basis === 'stored' ? reports('crv').v2 : onDailyMean('crv');
    const pairs = PARITY.crv(v2, v1);
    expect(pairs.length).toBe(PARITY_PATHS.crv.length);
    const byLabel = new Map(pairs.map(([l, a, b]) => [l, [a, b]] as const));
    expect(byLabel.get('holder flow line vote_incentives growth.annualized')).toEqual([expect.any(Number), null]); // a run rate had no growth
    for (const l of ['revenue', 'holders', 'protocol', 'payout ratio', 'holder flow total', 'holder flow line vecrv_fees', 'yield dilution']) {
      expect(byLabel.get(l)![0], `crv ${l}`).toEqual(expect.any(Number));
      expect(byLabel.get(l)![1], `crv ${l}`).toEqual(expect.any(Number));
    }
    const moved = pairs.filter(([, a, b]) => !(rel(a, b) <= REL)).map(([l]) => l);
    expect(moved.sort()).toEqual([
      'below line to holders = v1 vote incentives', 'holder flow cash', 'holder flow cash net', 'holder flow cash yield', 'holder flow growth',
      'holder flow line vote_incentives', 'holder flow line vote_incentives growth.annualized', 'holder flow line vote_incentives net', 'holder flow line vote_incentives yield',
      'holder flow total', 'holder flow total net', 'yield cash', 'yield multiple', 'yield netShareholder', 'yield shareholder',
    ].sort());
  });

  it('VVV revenue growth is a number on both sides (I1: the null = null pair is gone)', () => {
    const { v1, v2 } = reports('vvv');
    const pairs = PARITY.vvv(v2, v1).filter(([l]) => l.includes('growth') && l.includes('revenue'));
    expect(pairs.length).toBeGreaterThanOrEqual(2);
    for (const [label, a, b] of pairs) {
      expect(a, label).toEqual(expect.any(Number));
      expect(b, label).toEqual(expect.any(Number));
    }
  });

  it('a v2 null against a v1 number fails the pair (no null-vs-number pass)', () => {
    const { v1, v2 } = reports('vvv');
    v2.revenue.growth.annualized = null;
    const bad = PARITY.vvv(v2, v1).filter(([, a, b]) => !(rel(a, b) <= REL));
    expect(bad.map(([l]) => l)).toContain('revenue growth (published)');
  });

  it('tools/phase2-proof/parity.json is PARITY_PATHS as written by write-parity.ts', () => {
    const file = readFileSync(fileURLToPath(new URL('../../tools/phase2-proof/parity.json', import.meta.url)), 'utf8');
    expect(file).toBe(`${JSON.stringify(PARITY_PATHS, null, 2)}\n`);
  });
});

/** The Reclassification Table (plan Global Constraints), from the v1 report, keyed by expected.py's paths. */
const YCRV_MIX_PATH = 'incomeStatement.holders.lines[id=ybs_payout].apportion.mix';

function reclassExpected(id: string, v1: V1, v2: IsV2): Record<string, number> {
  const line = (l: string) => num(v1, `income.lines[id=${l}].annualized`);
  if (id === 'sdcrv') {
    const revenue = num(v1, 'income.revenue.annualized') - line('vote_incentives');
    return {
      'incomeStatement.revenue.annualized': revenue,
      'incomeStatement.belowLine.toHolders': line('vote_incentives'),
      'incomeStatement.operatingCosts.annualized': line('boost_delegators'),
      'incomeStatement.ratios.payoutRatio': (line('vecrv_fees') + line('crv_fee_share')) / revenue,
    };
  }
  if (id === 'ycrv') {
    // Task 7b (Mike G1): revenue is the fees share of the gross, the vote incentives' share of the payouts is below the
    // line; the mix is read from the new side (expected.py does the same). Ruling R6: no st-yCRV line in v2.
    const mix = num({ incomeStatement: v2 }, YCRV_MIX_PATH);
    const revenue = num(v1, 'volume.annualized') * mix;
    return {
      'incomeStatement.revenue.annualized': revenue,
      'incomeStatement.unreconciled.annualized': revenue - line('ybs_payout') * mix - line('treasury') * mix,
      'incomeStatement.belowLine.toHolders': line('ybs_payout') * (1 - mix),
      'incomeStatement.holderFlow.gross': num(v1, 'buckets.cash.gross'),
      'incomeStatement.holderFlow.net': num(v1, 'buckets.cash.net'),
    };
  }
  const gross = num(v1, 'revenue.streams[id=robinhood].grossAnnualized');
  const net = num(v1, 'revenue.streams[id=robinhood].annualized');
  return {
    'incomeStatement.revenue.annualized': num(v1, 'revenue.annualized') + (gross - net),
    'incomeStatement.costOfRevenue.annualized': gross * 0.5,
    'incomeStatement.grossProfit.annualized': num(v1, 'revenue.annualized'),
  };
}

describe('the three reclassified assets', () => {
  it.each(['sdcrv', 'ycrv', 'lit'])('%s matches the Reclassification Table at rel 1e-12', (id) => {
    const { v1, v2 } = reports(id);
    const expected = reclassExpected(id, v1, v2);
    for (const [path, want] of Object.entries(expected)) expect(rel(num({ incomeStatement: v2 }, path), want), `${id} ${path}`).toBeLessThanOrEqual(REL);
  });

  it('every target path in tools/phase2-proof/expected.py resolves to a number in IsV2', () => {
    const py = readFileSync(fileURLToPath(new URL('../../tools/phase2-proof/expected.py', import.meta.url)), 'utf8');
    const paths = [...new Set([...py.matchAll(/"(incomeStatement\.[A-Za-z.]+)"/g)].map((m) => m[1]))];
    expect(paths.sort()).toEqual([
      'incomeStatement.belowLine.toHolders', 'incomeStatement.costOfRevenue.annualized', 'incomeStatement.grossProfit.annualized',
      'incomeStatement.holderFlow.gross', 'incomeStatement.holderFlow.net',
      'incomeStatement.operatingCosts.annualized', 'incomeStatement.ratios.payoutRatio', 'incomeStatement.revenue.annualized', 'incomeStatement.unreconciled.annualized',
    ]);
    // yCRV's mix (Task 7b) is read from the new side by that exact path.
    expect(py).toContain(`"${YCRV_MIX_PATH}"`);
    const { v2: y } = reports('ycrv');
    const mix = getPath({ incomeStatement: y }, YCRV_MIX_PATH);
    expect(mix).toEqual(expect.any(Number));
    expect(mix as number).toBeGreaterThan(0);
    expect(mix as number).toBeLessThan(1);
    for (const id of ['sdcrv', 'ycrv', 'lit']) {
      const { v2 } = reports(id);
      for (const p of paths) expect(typeof getPath({ incomeStatement: v2 }, p), `${id} ${p}`).toBe('number');
    }
  });

  it('the other figures of the reclassified assets stay as v1: holder flow, yields, dilution', () => {
    for (const id of ['sdcrv', 'ycrv', 'lit']) {
      const { v1, v2 } = reports(id);
      const bucket = (['burn', 'hold', 'cash'] as const).find((b) => v1.buckets[b] !== null)!;
      expect(rel(v2.holderFlow.gross, v1.buckets[bucket]!.gross), id).toBeLessThanOrEqual(REL);
      expect(rel(v2.holderFlow.net, v1.buckets[bucket]!.net), id).toBeLessThanOrEqual(REL);
      expect(rel(v2.holderFlow.growth.annualized, v1.holderFlowGrowth.annualized), id).toBeLessThanOrEqual(REL);
      expect(v2.yields).toEqual(v1.yields);
      expect(v2.dilution.pct).toBe(v1.yields.dilution);
    }
  });
});

describe('all 13 assets', () => {
  it.each([...ALL_ASSETS])('%s: computes on synthetic series with a numeric revenue and holder flow', (id) => {
    const { v2 } = reports(id);
    expect(v2.schema).toBe(2);
    expect(v2.revenue.annualized).toEqual(expect.any(Number));
    expect(v2.holderFlow.gross).toEqual(expect.any(Number));
  });
});
