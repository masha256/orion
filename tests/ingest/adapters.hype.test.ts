import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Observation } from '../../src/db/observations.js';
import { feeBuysByDay, netReserve } from '../../src/ingest/adapters/hype.js';
import { adapterNames, getAdapter } from '../../src/ingest/adapters/registry.js';
import { ADAPTER_SOURCE_TYPES } from '../../src/report/sourceTypes.js';
import { fakeHttp, type Route } from '../helpers/fakeHttp.js';
import { ingestAsset } from '../helpers/ingestAsset.js';
import { NOW_ISO, sourceCtx } from '../helpers/sourceCtx.js';

// Hyperliquid's info API, recorded on 2026-09-24 (validators) and 2026-10-02 (the spot meta, trimmed to the HYPE/USDC pair, a
// HYPE pair against another quote, PURR/USDC and their tokens; the three clearinghouse states, whole). See the HYPE onboarding
// spec, sections 2.1 and 12.
const INFO = 'https://api.hyperliquid.xyz/info';
const TOKEN_ID = '0x0d01dc56dcaaca66ad901c959b4011ec';
const FUND = '0xfefefefefefefefefefefefefefefefefefefefe';
const recorded = (name: string): Record<string, unknown> | unknown[] =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/hype/${name}.json`, import.meta.url)), 'utf8')) as Record<string, unknown> | unknown[];
type Meta = { tokens: { name: string; index: number; tokenId: string }[]; universe: { tokens: number[]; name: string }[] };
type Ctx = { coin: string; totalSupply: string; circulatingSupply?: unknown };
type State = { balances: { coin: string; total: string }[] };
const spotMeta = recorded('spotMetaAndAssetCtxs') as [Meta, Ctx[]];
const validators = recorded('validatorSummaries') as { stake: number }[];
const ZERO = '0x0000000000000000000000000000000000000000';
const DEAD = '0x000000000000000000000000000000000000dead';
const states: Record<string, State> = Object.fromEntries([FUND, ZERO, DEAD].map((a) => [a, recorded(`spotClearinghouseState-${a}`) as State]));

/** One URL answers by request type, as the real API does. */
/** `over` keys: a request type, or `spotClearinghouseState:<address>` / `delegatorSummary:<address>` for one address's reply. */
const info = (over: Record<string, Route> = {}): Route => (_url: string, body?: unknown) => {
  const { type = '', user = '' } = (body as { type?: string; user?: string } | undefined) ?? {};
  const key = type === 'spotClearinghouseState' || type === 'delegatorSummary' ? `${type}:${user.toLowerCase()}` : type;
  const defaults: Record<string, unknown> = { spotMetaAndAssetCtxs: spotMeta, validatorSummaries: validators };
  // `in`, not `??`: a route may answer null (an address Hyperliquid has never seen).
  const route = key in over ? over[key] : type in over ? over[type] : type === 'spotClearinghouseState' ? states[user.toLowerCase()] : defaults[type];
  if (route === undefined) throw new Error(`no fixture for ${type}`);
  if (route instanceof Error) throw route;
  return typeof route === 'function' ? (route as (u: string, b?: unknown) => unknown)(_url, body) : structuredClone(route);
};

const CONTRACTS = { assistance_fund: FUND, zero: ZERO, dead: DEAD };

function ctxWith(routes: Record<string, Route> = {}, external: Record<string, string> = { hyperliquid_info: INFO, hyperliquid_token: TOKEN_ID }) {
  const http = fakeHttp({ [INFO]: info(routes), 'https://other.test/info': info(routes) });
  const asset = { ...ingestAsset().config, contracts: CONTRACTS, external_ids: external };
  return { ctx: sourceCtx({ http, asset, contract: (name) => CONTRACTS[name as keyof typeof CONTRACTS] ?? (() => { throw new Error(`no contract ${name}`); })() }), http };
}

const SUBTRACT = { subtract: ['assistance_fund', 'zero', 'dead'] };
const total = Number(spotMeta[1].find((c) => c.coin === '@107')!.totalSupply);
const held = (address: string) => Number(states[address].balances.find((b) => b.coin === 'HYPE')!.total);
const CALL = (body: Record<string, unknown>) => ({ url: INFO, method: 'POST', headers: {}, body });
const stakeSum = validators.reduce((s, v) => s + v.stake, 0) / 1e8;

describe('HYPE adapters', () => {
  it('are registered and need no chain', () => {
    expect(adapterNames()).toEqual(expect.arrayContaining(['hype.total_supply', 'hype.staked_supply', 'hype.emission_rate_annual']));
    for (const name of ['hype.total_supply', 'hype.staked_supply', 'hype.emission_rate_annual']) expect(getAdapter(name).needsRpc).toBe(false);
  });

  it('total supply is the total less the fund and the dead addresses, about 951.3M today, stamped at fetch time as an api level', async () => {
    const { ctx, http } = ctxWith();
    const v = await getAdapter('hype.total_supply').run(ctx, SUBTRACT);
    const expected = total - held(FUND) - held(ZERO) - held(DEAD);
    expect(v).toMatchObject({ kind: 'level', source: 'api', observedAt: NOW_ISO });
    expect(v.kind === 'level' && v.value).toBeCloseTo(expected, 3);
    // The recorded figures, computed once by hand: 998891801.4858174324 - 47632360.5447392315 - 1673.78676325 - 2.71671343.
    expect(v.kind === 'level' && v.value).toBeCloseTo(951_257_764.4376, 3);
    expect(v.detail).toMatch(/^spotMetaAndAssetCtxs @107: total 998891801\.4858174 less 47634037\.0\d+ at assistance_fund, zero, dead$/);
    expect(http.calls).toEqual([
      CALL({ type: 'spotMetaAndAssetCtxs' }),
      CALL({ type: 'spotClearinghouseState', user: FUND }),
      CALL({ type: 'spotClearinghouseState', user: ZERO }),
      CALL({ type: 'spotClearinghouseState', user: DEAD }),
    ]);
  });

  it('subtracts nothing without a subtract list, and zero for a named address that holds no HYPE', async () => {
    const { ctx, http } = ctxWith();
    const all = await getAdapter('hype.total_supply').run(ctx, {});
    expect(all.kind === 'level' && all.value).toBeCloseTo(total, 3);
    expect(all.detail).toMatch(/less 0 at none of $/);
    expect(http.calls).toHaveLength(1);
    const emptied: State = { balances: states[FUND].balances.filter((b) => b.coin !== 'HYPE') };
    const v = await getAdapter('hype.total_supply').run(ctxWith({ [`spotClearinghouseState:${FUND}`]: emptied }).ctx, SUBTRACT);
    expect(v.kind === 'level' && v.value).toBeCloseTo(total - held(ZERO) - held(DEAD), 3);
    expect(v.detail).toMatch(/at zero, dead$/);
  });

  it('matches the token id case-insensitively, finds the pair against the configured quote, and takes the token id and URL from params or the external ids', async () => {
    const { ctx, http } = ctxWith({}, {});
    const v = await getAdapter('hype.total_supply').run(ctx, { ...SUBTRACT, token_id: TOKEN_ID.toUpperCase().replace('0X', '0x'), url: 'https://other.test/info' });
    expect(v.kind === 'level' && v.value).toBeCloseTo(total - held(FUND) - held(ZERO) - held(DEAD), 3);
    expect(http.calls[0]).toMatchObject({ url: 'https://other.test/info', body: { type: 'spotMetaAndAssetCtxs' } });
    // The HYPE pair against token 268 (the fixture's second HYPE pair) carries the same total.
    const other = await getAdapter('hype.total_supply').run(ctxWith().ctx, { quote_index: 268 });
    expect(other.kind === 'level' && other.value).toBeCloseTo(total, 3);
    expect(other.detail).toMatch(/^spotMetaAndAssetCtxs @207: /);
    await expect(getAdapter('hype.total_supply').run(ctxWith({}, {}).ctx, SUBTRACT)).rejects.toThrow(/no token id/);
  });

  it('staked supply is the validators\' stake summed, in HYPE: about 441M today', async () => {
    const { ctx, http } = ctxWith();
    const v = await getAdapter('hype.staked_supply').run(ctx, {});
    expect(v).toMatchObject({ kind: 'level', source: 'api', observedAt: NOW_ISO, detail: 'validatorSummaries: 35 validators' });
    expect(v.kind === 'level' && v.value).toBeCloseTo(440_716_882.74898976, 3);
    expect(v.kind === 'level' && v.value).toBeGreaterThan(430e6);
    expect(v.kind === 'level' && v.value).toBeLessThan(450e6);
    expect(http.calls).toEqual([{ url: INFO, method: 'POST', headers: {}, body: { type: 'validatorSummaries' } }]);
  });

  it('the emission rate is the docs formula on the stake: 9.48M a year at the 400M anchor, about 9.95M today', async () => {
    const anchor = [{ stake: 400_000_000 * 1e8 }];
    const at = await getAdapter('hype.emission_rate_annual').run(ctxWith({ validatorSummaries: anchor }).ctx, {});
    expect(at.kind === 'level' && at.value).toBeCloseTo(9_480_000, 6);
    expect(at.detail).toBe('validatorSummaries: 1 validators, stake 400000000, rate 2.370 percent a year');
    const v = await getAdapter('hype.emission_rate_annual').run(ctxWith().ctx, {});
    const rate = 0.0237 * Math.sqrt(400_000_000 / stakeSum);
    expect(v.kind === 'level' && v.value).toBeCloseTo(rate * stakeSum, 6);
    expect(v.kind === 'level' && v.value).toBeGreaterThan(9.8e6);
    expect(v.kind === 'level' && v.value).toBeLessThan(10.1e6);
    // Four times the stake halves the rate and doubles the emissions.
    const quad = await getAdapter('hype.emission_rate_annual').run(ctxWith({ validatorSummaries: [{ stake: 1_600_000_000 * 1e8 }] }).ctx, {});
    expect(quad.kind === 'level' && quad.value).toBeCloseTo(2 * 9_480_000, 6);
  });

  it('takes the anchor, the stake decimals, and the URL from params', async () => {
    const { ctx, http } = ctxWith({ validatorSummaries: [{ stake: 100 }, { stake: 300 }] });
    const v = await getAdapter('hype.emission_rate_annual').run(ctx, { anchor_rate: 0.04, anchor_stake: 100, decimals: 0, url: 'https://other.test/info' });
    expect(v.kind === 'level' && v.value).toBeCloseTo(0.04 * Math.sqrt(100 / 400) * 400, 9);
    expect(http.calls[0].url).toBe('https://other.test/info');
    const s = await getAdapter('hype.staked_supply').run(ctx, { decimals: 2 });
    expect(s.kind === 'level' && s.value).toBe(4);
  });

  it('refuses by name a malformed spot meta, a missing token, pair or context, a bad balance, and a supply that is not positive', async () => {
    const run = (over: Record<string, Route>, params: Record<string, unknown> = SUBTRACT) => getAdapter('hype.total_supply').run(ctxWith(over).ctx, params);
    await expect(run({ spotMetaAndAssetCtxs: { tokens: [] } })).rejects.toThrow(/not a \[meta, contexts\] pair/);
    await expect(run({ spotMetaAndAssetCtxs: [{ tokens: [], universe: [] }, []] })).rejects.toThrow(/no token with id 0x0d01/);
    await expect(run({ spotMetaAndAssetCtxs: [{ tokens: spotMeta[0].tokens, universe: [] }, []] })).rejects.toThrow(/no pair of HYPE \(token 150\) against quote token 0/);
    await expect(run({ spotMetaAndAssetCtxs: [spotMeta[0], []] })).rejects.toThrow(/no context for pair @107/);
    await expect(run({ spotMetaAndAssetCtxs: [spotMeta[0], [{ coin: '@107' }]] })).rejects.toThrow(/@107 totalSupply is missing/);
    await expect(run({ [`spotClearinghouseState:${FUND}`]: { balances: 'nope' } })).rejects.toThrow(/spotClearinghouseState assistance_fund: balances is missing/);
    await expect(run({ [`spotClearinghouseState:${FUND}`]: { balances: [{ coin: 'HYPE', total: 'lots' }] } })).rejects.toThrow(/the HYPE balance at assistance_fund is missing/);
    await expect(run({ [`spotClearinghouseState:${FUND}`]: { balances: [{ coin: 'HYPE', total: '998891801.4858174324' }] } })).rejects.toThrow(/total supply .* is not positive/);
    await expect(run({ [`spotClearinghouseState:${FUND}`]: [] })).rejects.toThrow(/not an object/);
    await expect(run({ [`spotClearinghouseState:${FUND}`]: 'nope' })).rejects.toThrow(/not an object/);
    await expect(run({}, { subtract: ['treasury'] })).rejects.toThrow(/no contract treasury/);
    await expect(getAdapter('hype.staked_supply').run(ctxWith({ validatorSummaries: [] }).ctx, {})).rejects.toThrow(/not a non-empty list/);
    await expect(getAdapter('hype.staked_supply').run(ctxWith({ validatorSummaries: { stake: 1 } }).ctx, {})).rejects.toThrow(/not a non-empty list/);
    await expect(getAdapter('hype.staked_supply').run(ctxWith({ validatorSummaries: [{ stake: 0 }, { stake: 0 }] }).ctx, {})).rejects.toThrow(/total stake is not positive/);
    await expect(getAdapter('hype.staked_supply').run(ctxWith({ validatorSummaries: [{ stake: 1 }, {}] }).ctx, {})).rejects.toThrow(/validator 1's stake is missing/);
    await expect(getAdapter('hype.emission_rate_annual').run(ctxWith().ctx, { anchor_rate: 1.5 })).rejects.toThrow(/anchor_rate 1.5/);
    await expect(getAdapter('hype.emission_rate_annual').run(ctxWith({ validatorSummaries: new Error('HTTP 503') }).ctx, {})).rejects.toThrow(/HTTP 503/);
    await expect(getAdapter('hype.total_supply').run(ctxWith({ spotMetaAndAssetCtxs: new Error('The operation was aborted due to timeout') }).ctx, SUBTRACT)).rejects.toThrow(/timeout/);
  });

  it('refuses a malformed subtract param and negative stake', async () => {
    await expect(getAdapter('hype.total_supply').run(ctxWith().ctx, { subtract: 'assistance_fund' })).rejects.toThrow(/params.subtract must be an array/);
    await expect(getAdapter('hype.total_supply').run(ctxWith().ctx, { subtract: ['assistance_fund', 123] })).rejects.toThrow(/params.subtract must contain only strings/);
    await expect(getAdapter('hype.staked_supply').run(ctxWith({ validatorSummaries: [{ stake: -1 }] }).ctx, {})).rejects.toThrow(/validator 0's stake is negative/);
  });

  it('takes the exponent param and refuses an invalid value', async () => {
    const { ctx } = ctxWith({ validatorSummaries: [{ stake: 400_000_000 * 1e8 }] });
    const v = await getAdapter('hype.emission_rate_annual').run(ctx, { exponent: 0.5 });
    expect(v.kind === 'level' && v.value).toBeCloseTo(9_480_000, 6);
    const quad = await getAdapter('hype.emission_rate_annual').run(ctxWith({ validatorSummaries: [{ stake: 1_600_000_000 * 1e8 }] }).ctx, { exponent: 0.5 });
    expect(quad.kind === 'level' && quad.value).toBeCloseTo(2 * 9_480_000, 6);
    await expect(getAdapter('hype.emission_rate_annual').run(ctx, { exponent: 0 })).rejects.toThrow(/exponent 0 must be in \(0, 1\]/);
    await expect(getAdapter('hype.emission_rate_annual').run(ctx, { exponent: 1.5 })).rejects.toThrow(/exponent 1.5 must be in \(0, 1\]/);
  });

  it('uses the recorded fixture with non-default exponents', async () => {
    // exponent 1: rate = 0.0237 * (400M / stakeSum) ^ 1 * stakeSum = 0.0237 * 400M = 9.48M always
    const exp1 = await getAdapter('hype.emission_rate_annual').run(ctxWith().ctx, { exponent: 1 });
    expect(exp1.kind === 'level' && exp1.value).toBeCloseTo(9_480_000, 6);
    // exponent 0.25: rate = 0.0237 * (400M / stakeSum) ^ 0.25 * stakeSum
    const exp025 = await getAdapter('hype.emission_rate_annual').run(ctxWith().ctx, { exponent: 0.25 });
    const rate025 = 0.0237 * ((400_000_000 / stakeSum) ** 0.25);
    expect(exp025.kind === 'level' && exp025.value).toBeCloseTo(rate025 * stakeSum, 6);
    // Both differ from default (0.5)
    const exp05 = await getAdapter('hype.emission_rate_annual').run(ctxWith().ctx, { exponent: 0.5 });
    expect(exp1.kind === 'level' && exp1.value).not.toBeCloseTo(exp05.kind === 'level' && exp05.value ? exp05.value : 0, 3);
    expect(exp025.kind === 'level' && exp025.value).not.toBeCloseTo(exp05.kind === 'level' && exp05.value ? exp05.value : 0, 3);
  });
});

// Phase 3 R3 Task 2: Hyperliquid's own circulating figure less the two genesis wallets (spot + staked). Figures from the
// scoping read of 2026-11-19 (hype-pump.md; the brief's fixture): circ 301,557,370.473276; the Hyper Foundation budget
// wallet holds 0.00000044 spot and 60,642,286.11 staked, the community-grants wallet 2,979,878.37.
describe('hype.circulating_supply', () => {
  const FOUNDATION = '0xd57ecca444a9acb7208d286be439de12dd09de5d';
  const GRANTS = '0xa20fcfa0507fe762011962cc581b95bbbc3bbdba';
  const GENESIS = { hyper_foundation: FOUNDATION, community_grants: GRANTS };
  const CIRC = '301557370.473276';
  const meta = (circ: unknown = CIRC): [Meta, Ctx[]] => {
    const [m, ctxs] = structuredClone(spotMeta);
    return [m, ctxs.map((c) => (c.coin === '@107' ? { ...c, circulatingSupply: circ } : c)) as Ctx[]];
  };
  const spot = (total: string | null): State => ({ balances: total === null ? [] : [{ coin: 'HYPE', total }, { coin: 'USDC', total: '12.5' }] as State['balances'] });
  const staked = (delegated: string, undelegated = '0.0', pending = '0.0') => ({ delegated, undelegated, totalPendingWithdrawal: pending, nPendingWithdrawals: pending === '0.0' ? 0 : 1 });
  const replies = (over: Record<string, Route> = {}): Record<string, Route> => ({
    spotMetaAndAssetCtxs: meta(),
    [`spotClearinghouseState:${FOUNDATION}`]: spot('0.00000044'),
    [`delegatorSummary:${FOUNDATION}`]: staked('60642286.11'),
    [`spotClearinghouseState:${GRANTS}`]: spot(null),
    [`delegatorSummary:${GRANTS}`]: staked('2979878.37'),
    ...over,
  });
  function genesisCtx(over: Record<string, Route> = {}, external: Record<string, string> = { hyperliquid_info: INFO }) {
    const http = fakeHttp({ [INFO]: info(replies(over)), 'https://other.test/info': info(replies(over)) });
    const asset = { ...ingestAsset().config, contracts: GENESIS, external_ids: external };
    return { ctx: sourceCtx({ http, asset, contract: (name) => GENESIS[name as keyof typeof GENESIS] ?? (() => { throw new Error(`no contract ${name}`); })() }), http };
  }
  const SUB = { subtract: ['hyper_foundation', 'community_grants'] };
  const run = (over: Record<string, Route> = {}, params: Record<string, unknown> = SUB) => getAdapter('hype.circulating_supply').run(genesisCtx(over).ctx, params);
  const valueOf = async (over: Record<string, Route> = {}, params: Record<string, unknown> = SUB) => {
    const v = await run(over, params);
    if (v.kind !== 'level') throw new Error(v.kind);
    return v.value;
  };

  it('is registered on the first-party rung and needs no chain', () => {
    expect(adapterNames()).toContain('hype.circulating_supply');
    expect(getAdapter('hype.circulating_supply').needsRpc).toBe(false);
    expect(ADAPTER_SOURCE_TYPES['hype.circulating_supply']).toBe('first_party_api');
  });

  it('is circulatingSupply of the HYPE/USDC pair less each wallet\'s spot and stake: 301,557,370 - (60,642,286 + 2,979,878) = 237,935,206', async () => {
    const { ctx, http } = genesisCtx();
    const v = await getAdapter('hype.circulating_supply').run(ctx, SUB);
    expect(v).toMatchObject({ kind: 'level', source: 'api', observedAt: NOW_ISO });
    // 301557370.473276 - 0.00000044 - 60642286.11 - 2979878.37, by hand.
    expect(v.kind === 'level' && v.value).toBeCloseTo(237_935_205.99327556, 6);
    expect(v.kind === 'level' && v.value).toBeCloseTo(237_935_206, 0);
    expect(v.detail).toBe(
      'spotMetaAndAssetCtxs @107 (HYPE): circulating 301557370.473276 less 63622164.48000044 = ' +
        'hyper_foundation spot 4.4e-7 staked 60642286.11 (delegated 60642286.11, undelegated 0, pending withdrawal 0); ' +
        'community_grants spot 0 staked 2979878.37 (delegated 2979878.37, undelegated 0, pending withdrawal 0)',
    );
    expect(http.calls).toEqual([
      CALL({ type: 'spotMetaAndAssetCtxs' }),
      CALL({ type: 'spotClearinghouseState', user: FOUNDATION }),
      CALL({ type: 'delegatorSummary', user: FOUNDATION }),
      CALL({ type: 'spotClearinghouseState', user: GRANTS }),
      CALL({ type: 'delegatorSummary', user: GRANTS }),
    ]);
  });

  it('counts a wallet holding spot only, staked only (undelegated too), or a pending withdrawal; an unknown wallet is 0 (Review Focus 4)', async () => {
    const circ = Number(CIRC);
    const zero = staked('0.0');
    const only = (spotTotal: string | null, summary: unknown) => ({
      [`spotClearinghouseState:${FOUNDATION}`]: spotTotal === null ? { balances: [] } : spot(spotTotal),
      [`delegatorSummary:${FOUNDATION}`]: summary,
    });
    const one = { subtract: ['hyper_foundation'] };
    expect(await valueOf(only('1000.5', zero), one)).toBeCloseTo(circ - 1000.5, 6);
    expect(await valueOf(only(null, staked('2000', '300')), one)).toBeCloseTo(circ - 2300, 6);
    expect(await valueOf(only(null, staked('0.0', '0.0', '450.25')), one)).toBeCloseTo(circ - 450.25, 6);
    expect(await valueOf(only('1', staked('2', '3', '4')), one)).toBeCloseTo(circ - 10, 6);
    // An address Hyperliquid has never seen: no balances, and a zero (or empty) staking summary. Zero, not an error.
    expect(await valueOf(only(null, zero), one)).toBeCloseTo(circ, 6);
    expect(await valueOf(only(null, {}), one)).toBeCloseTo(circ, 6);
    expect(await valueOf(only(null, null), one)).toBeCloseTo(circ, 6);
  });

  it('finds HYPE by name and its USDC pair in the meta (not a hard-coded @107), and takes the URL from params or the external ids', async () => {
    // HYPE re-indexed as token 151 on pair @300: the adapter follows the meta.
    const [m, ctxs] = meta();
    const moved: [Meta, Ctx[]] = [
      { tokens: m.tokens.map((t) => (t.name === 'HYPE' ? { ...t, index: 151 } : t)), universe: m.universe.map((p) => (p.name === '@107' ? { ...p, tokens: [151, 0], name: '@300' } : p)) },
      ctxs.map((c) => (c.coin === '@107' ? { ...c, coin: '@300' } : c)),
    ];
    const v = await run({ spotMetaAndAssetCtxs: moved });
    expect(v.kind === 'level' && v.value).toBeCloseTo(237_935_205.99327556, 6);
    expect(v.detail).toMatch(/^spotMetaAndAssetCtxs @300 \(HYPE\): /);
    const { ctx, http } = genesisCtx({}, {});
    await getAdapter('hype.circulating_supply').run(ctx, { ...SUB, url: 'https://other.test/info' });
    expect(new Set(http.calls.map((c) => c.url))).toEqual(new Set(['https://other.test/info']));
    const byDefault = genesisCtx({}, {});
    await getAdapter('hype.circulating_supply').run(byDefault.ctx, SUB);
    expect(new Set(byDefault.http.calls.map((c) => c.url))).toEqual(new Set([INFO]));
  });

  it('refuses a meta without HYPE, a missing circulatingSupply, a malformed balance or stake, and a result that is not positive', async () => {
    const [m, ctxs] = meta();
    await expect(run({ spotMetaAndAssetCtxs: [{ ...m, tokens: m.tokens.filter((t) => t.name !== 'HYPE') }, ctxs] })).rejects.toThrow(/no token named HYPE/);
    await expect(run({ spotMetaAndAssetCtxs: [{ ...m, tokens: [...m.tokens, { ...m.tokens.find((t) => t.name === 'HYPE')!, index: 999 }] }, ctxs] })).rejects.toThrow(/2 tokens named HYPE/);
    await expect(run({ spotMetaAndAssetCtxs: [{ ...m, universe: [] }, ctxs] })).rejects.toThrow(/no pair of HYPE \(token 150\) against quote token 0/);
    await expect(run({ spotMetaAndAssetCtxs: [m, ctxs.map(({ circulatingSupply: _c, ...c }) => c)] })).rejects.toThrow(/@107 circulatingSupply is missing or not a number/);
    await expect(run({ spotMetaAndAssetCtxs: meta('lots') })).rejects.toThrow(/@107 circulatingSupply is missing or not a number/);
    await expect(run({ spotMetaAndAssetCtxs: { tokens: [] } })).rejects.toThrow(/not a \[meta, contexts\] pair/);
    await expect(run({ [`spotClearinghouseState:${FOUNDATION}`]: { balances: 'nope' } })).rejects.toThrow(/spotClearinghouseState hyper_foundation: balances is missing/);
    await expect(run({ [`delegatorSummary:${FOUNDATION}`]: { delegated: '1', undelegated: '0' } })).rejects.toThrow(/hyper_foundation's totalPendingWithdrawal is missing or not a number/);
    await expect(run({ [`delegatorSummary:${FOUNDATION}`]: { ...staked('x') } })).rejects.toThrow(/hyper_foundation's delegated is missing or not a number/);
    await expect(run({ [`delegatorSummary:${FOUNDATION}`]: { ...staked('-1') } })).rejects.toThrow(/hyper_foundation's delegated is negative/);
    await expect(run({ [`delegatorSummary:${FOUNDATION}`]: [] })).rejects.toThrow(/delegatorSummary hyper_foundation: the info API's reply is not an object/);
    await expect(run({ [`delegatorSummary:${FOUNDATION}`]: staked('301557370.473276') })).rejects.toThrow(/circulating supply .* is not positive/);
    await expect(run({ [`delegatorSummary:${GRANTS}`]: new Error('HTTP 503') })).rejects.toThrow(/HTTP 503/);
    await expect(run({}, { subtract: ['treasury'] })).rejects.toThrow(/no contract treasury/);
  });

  it('validates its params: subtract a non-empty list of contract names, url a string, nothing else', () => {
    const v = getAdapter('hype.circulating_supply').validateParams!;
    expect(v(SUB)).toEqual([]);
    expect(v({ ...SUB, url: 'https://other.test/info' })).toEqual([]);
    expect(v({ ...SUB, token_id: 'x' })).toEqual(['unknown param "token_id"']);
    expect(v({})).not.toEqual([]);
    expect(v({ subtract: [] })).not.toEqual([]);
    expect(v({ subtract: 'hyper_foundation' })).not.toEqual([]);
    expect(v({ subtract: ['Hyper Foundation'] })).not.toEqual([]);
    expect(v({ subtract: ['hyper_foundation', 'hyper_foundation'] })).not.toEqual([]);
    expect(v({ ...SUB, url: 3 })).not.toEqual([]);
  });
});

// Phase 3 R5 Task 1 (RET-249): the raw-state levels stored nightly for HYPE's first-party revenue, the Assistance Fund's
// HYPE balance and HYPE's gross spot totalSupply. Figures from the R5 scoping read (the brief's values).
describe('hype.spot_balance and hype.gross_supply', () => {
  const FUND_TOTAL = '49462408.1547392309';
  const GROSS = '998653417.9858973';
  const fundState = (total: string | null): State => ({ balances: (total === null ? [] : [{ coin: 'USDC', total: '12.5' }, { coin: 'HYPE', total }]) as State['balances'] });
  const grossMeta = (supply: unknown = GROSS): [Meta, Ctx[]] => {
    const [m, ctxs] = structuredClone(spotMeta);
    return [m, ctxs.map((c) => (c.coin === '@107' ? { ...c, totalSupply: supply } : c)) as Ctx[]];
  };

  it('are registered on the first-party rung and need no chain', () => {
    for (const name of ['hype.spot_balance', 'hype.gross_supply']) {
      expect(adapterNames()).toContain(name);
      expect(getAdapter(name).needsRpc).toBe(false);
      expect(ADAPTER_SOURCE_TYPES[name]).toBe('first_party_api');
    }
  });

  it("spot_balance reads the coin's total", async () => {
    const { ctx, http } = ctxWith({ [`spotClearinghouseState:${FUND}`]: fundState(FUND_TOTAL) });
    const v = await getAdapter('hype.spot_balance').run(ctx, {});
    expect(v).toEqual({ kind: 'level', value: 49462408.1547392309, observedAt: NOW_ISO, source: 'api', detail: `hyperliquid spotClearinghouseState ${FUND} HYPE` });
    expect(http.calls).toEqual([CALL({ type: 'spotClearinghouseState', user: FUND })]);
  });

  it('spot_balance takes the user (a contract name), the coin and the URL from params', async () => {
    const { ctx, http } = ctxWith({ [`spotClearinghouseState:${DEAD}`]: fundState(FUND_TOTAL) });
    const usdc = await getAdapter('hype.spot_balance').run(ctx, { user: 'dead', coin: 'USDC', url: 'https://other.test/info' });
    expect(usdc).toMatchObject({ kind: 'level', value: 12.5, detail: `hyperliquid spotClearinghouseState ${DEAD} USDC` });
    expect(http.calls).toEqual([{ ...CALL({ type: 'spotClearinghouseState', user: DEAD }), url: 'https://other.test/info' }]);
    await expect(getAdapter('hype.spot_balance').run(ctxWith().ctx, { user: 'treasury' })).rejects.toThrow(/no contract treasury/);
  });

  it('spot_balance is 0 for an absent coin', async () => {
    const v = await getAdapter('hype.spot_balance').run(ctxWith({ [`spotClearinghouseState:${FUND}`]: fundState(null) }).ctx, {});
    expect(v).toMatchObject({ kind: 'level', value: 0, source: 'api', detail: `hyperliquid spotClearinghouseState ${FUND} HYPE` });
  });

  it("gross_supply is spotMeta's totalSupply", async () => {
    const { ctx, http } = ctxWith({ spotMetaAndAssetCtxs: grossMeta() });
    const v = await getAdapter('hype.gross_supply').run(ctx, {});
    expect(v).toEqual({ kind: 'level', value: 998653417.9858973, observedAt: NOW_ISO, source: 'api', detail: 'spotMetaAndAssetCtxs @107: total 998653417.9858973' });
    expect(http.calls).toEqual([CALL({ type: 'spotMetaAndAssetCtxs' })]);
  });

  it('gross_supply takes the token id from params, else the external ids, and refuses without one', async () => {
    const v = await getAdapter('hype.gross_supply').run(ctxWith({ spotMetaAndAssetCtxs: grossMeta() }, { hyperliquid_info: INFO }).ctx, { token: TOKEN_ID });
    expect(v).toMatchObject({ kind: 'level', value: 998653417.9858973 });
    await expect(getAdapter('hype.gross_supply').run(ctxWith({}, { hyperliquid_info: INFO }).ctx, {})).rejects.toThrow(/no token id/);
    await expect(getAdapter('hype.gross_supply').run(ctxWith().ctx, { token: '0xdeadbeef' })).rejects.toThrow(/no token with id 0xdeadbeef/);
  });

  it('a non-numeric field fails by name', async () => {
    await expect(getAdapter('hype.spot_balance').run(ctxWith({ [`spotClearinghouseState:${FUND}`]: fundState('lots') }).ctx, {})).rejects.toThrow(/the HYPE balance at assistance_fund is missing or not a number/);
    await expect(getAdapter('hype.spot_balance').run(ctxWith({ [`spotClearinghouseState:${FUND}`]: { balances: 'nope' } }).ctx, {})).rejects.toThrow(/spotClearinghouseState assistance_fund: balances is missing/);
    await expect(getAdapter('hype.gross_supply').run(ctxWith({ spotMetaAndAssetCtxs: grossMeta('many') }).ctx, {})).rejects.toThrow(/@107 totalSupply is missing or not a number/);
  });

  it('validate their params: nothing unknown, names and strings where expected', () => {
    const sb = getAdapter('hype.spot_balance').validateParams!;
    expect(sb({})).toEqual([]);
    expect(sb({ user: 'assistance_fund', coin: 'HYPE', url: 'https://other.test/info' })).toEqual([]);
    expect(sb({ fund: 'assistance_fund' })).toEqual(['unknown param "fund"']);
    expect(sb({ user: '0xfefe Fund' })).not.toEqual([]);
    expect(sb({ coin: '' })).not.toEqual([]);
    expect(sb({ url: 'http://x' })).not.toEqual([]);
    const gs = getAdapter('hype.gross_supply').validateParams!;
    expect(gs({})).toEqual([]);
    expect(gs({ token: TOKEN_ID, url: 'https://other.test/info' })).toEqual([]);
    expect(gs({ token_id: TOKEN_ID })).toEqual(['unknown param "token_id"']);
    expect(gs({ token: 107 })).not.toEqual([]);
  });
});

// Phase 3 R5 Task 2 (RET-250): the fund's @107 buy fills per UTC day, less the USDC reserve-yield payments netted first in,
// first out from each payment's OWN UTC day (ruling R18; plan decision 1's next-day rule was a misreading). Window here: 2026-11-07 (d0) .. 11-09 (d2), run at
// 2026-11-10T00:45Z; the fills and the fund's ledger are read from the window start less 3 days.
describe('hype.fund_fee_buys_daily', () => {
  const INTEREST = '0x5000000000000000000000000000000000000000';
  const OTHER = '0x1111111111111111111111111111111111111111';
  const NAMES: Record<string, string> = { assistance_fund: FUND, system_interest: INTEREST };
  const NOW = '2026-11-10T00:45:00.000Z';
  const DAY = 86_400_000;
  const D0 = Date.parse('2026-11-07T00:00:00Z');
  const at = (day: number, ms = 3_600_000) => D0 + day * DAY + ms;
  type F = { coin: string; side: string; px: string; sz: string; time: number; hash: string };
  const fill = (time: number, px: string, sz: string, coin = '@107', side = 'B'): F => ({ coin, side, px, sz, time, hash: `0x${time}` });
  const send = (time: number, amount: string, over: Record<string, unknown> = {}) => ({ time, hash: `0xs${time}`, delta: { type: 'send', token: 'USDC', user: INTEREST, destination: FUND, amount, usdcValue: amount, fee: '0', ...over } });
  /** A stored daily flow row covering `day`: stamped at the day's end, as writeApiFlow stamps it (apiFlow.ts). */
  const row = (day: number, value: number, periodDays = 1): Observation => ({
    id: 1000 + day, assetId: 'hype', metricKey: 'flow_usd.af_buys_direct', observedAt: new Date(D0 + (day + 1) * DAY).toISOString(), periodDays, value,
    source: 'api', sourceDetail: 'x', status: 'confirmed', citationUrl: null, quotedText: null, fetchedAt: NOW, supersededBy: null,
  });
  function world(fills: F[], ledger: unknown[] = [], history: Observation[] | null = null, nowIso = NOW, backfillDays?: number) {
    const route = (_u: string, body?: unknown) => {
      const b = body as { type: string; user: string; startTime: number; endTime: number };
      if (b.type === 'userFillsByTime') return fills.filter((f) => f.time >= b.startTime && f.time <= b.endTime).sort((x, y) => x.time - y.time).slice(0, 2000);
      if (b.type === 'userNonFundingLedgerUpdates') return b.user === FUND ? (ledger as { time: number }[]).filter((e) => e.time >= b.startTime && e.time <= b.endTime) : [];
      throw new Error(`no fixture for ${b.type}`);
    };
    const http = fakeHttp({ [INFO]: route });
    const asset = { ...ingestAsset().config, contracts: NAMES, external_ids: { hyperliquid_info: INFO } };
    const seen: string[] = [];
    const ctx = sourceCtx({
      nowIso, http, asset, contract: (n) => NAMES[n] ?? (() => { throw new Error(`no contract ${n}`); })(),
      ...(history === null ? {} : { observations: async (m: string) => { seen.push(m); return history; } }),
      ...(backfillDays === undefined ? {} : { backfillDays }),
    });
    return { ctx, http, seen };
  }
  const P = { pair: '@107', days: 3 };
  const series = async (w: ReturnType<typeof world>, params: Record<string, unknown> = P) => {
    const v = await getAdapter('hype.fund_fee_buys_daily').run(w.ctx, params);
    if (v.kind !== 'daily_series') throw new Error(v.kind);
    return v;
  };
  const slice = (p: { slice?: unknown }) => p.slice as { basis: string; fills: unknown[]; reserve_netted: number };
  // Fills worth 2, 8 and 5 USD on d0, d1, d2, plus a sell, another pair, and a fill before the window that is not a buy.
  // EARLY (1 USD on the first lookback day, 11-04) puts the API's memory on the read's first day, as on a routine run: no
  // day is cap-cut (ruling R3).
  const EARLY = fill(D0 - 3 * DAY + 3_600_000, '1', '1');
  const BASE = [fill(at(0), '1', '2'), fill(at(1), '2', '4'), fill(at(2), '5', '1'), fill(at(1, 7_200_000), '9', '9', '@107', 'A'), fill(at(2, 7_200_000), '1', '50', '@1'), EARLY];

  it('is registered on the first-party rung, needs no chain, and its rows are dollars', () => {
    expect(adapterNames()).toContain('hype.fund_fee_buys_daily');
    const a = getAdapter('hype.fund_fee_buys_daily');
    expect(a.needsRpc).toBe(false);
    expect(a.usdNative?.({ pair: '@107' })).toBe(true);
    expect(ADAPTER_SOURCE_TYPES['hype.fund_fee_buys_daily']).toBe('first_party_api');
    // R2: the interim adapter is retired with af_buys_direct (Task 5); its fills reader (fundFills) stays.
    expect(adapterNames()).not.toContain('hype.fund_buys_daily');
  });

  it('nets a payment FIFO from its own day', async () => {
    const w = world(BASE, [send(D0 + 2, '10')]);
    const v = await series(w);
    expect(v.token).toMatchObject({ tokenRef: 'usd' });
    expect(v.points.map((p) => [p.day, p.value, slice(p).basis, slice(p).reserve_netted])).toEqual([
      ['2026-11-07', 0, 'fills', 2],
      ['2026-11-08', 0, 'fills', 8],
      ['2026-11-09', 5, 'fills', 0],
    ]);
    // Each day's slice carries the fills used, as the API listed them (the sell and the other pair are left out).
    expect(slice(v.points[1]).fills).toEqual([BASE[1]]);
    expect(v.detail).toMatch(/hyperliquid userFillsByTime 0xfefe\S+ @107 buys less 1 reserve payment/);
    // Fills and the fund's ledger, each from the window start less 3 days.
    const bodies = w.http.calls.map((c) => c.body as Record<string, unknown>);
    expect(bodies).toEqual([
      { type: 'userFillsByTime', user: FUND, startTime: D0 - 3 * DAY, endTime: Date.parse(NOW) - 1, aggregateByTime: false },
      { type: 'userNonFundingLedgerUpdates', user: FUND, startTime: D0 - 3 * DAY, endTime: Date.parse(NOW) },
    ]);
  });

  it("a payment larger than the window's buys leaves the rest unspent and says so in the detail", async () => {
    // Ledger noise that is not a reserve payment: another sender, the fund paying out, another token, a deposit.
    const noise = [send(D0 + 5, '1000', { user: OTHER }), send(D0 + 6, '1000', { user: FUND, destination: INTEREST }), send(D0 + 7, '1000', { token: 'HYPE' }), { time: D0 + 8, hash: '0xd', delta: { type: 'deposit', usdc: '1000' } }];
    const v = await series(world(BASE, [send(D0 + 2, '100'), ...noise]));
    expect(v.points.map((p) => [p.day, p.value, slice(p).reserve_netted])).toEqual([
      ['2026-11-07', 0, 2],
      ['2026-11-08', 0, 8],
      ['2026-11-09', 0, 5],
    ]);
    expect(v.detail).toMatch(/85 USD of the reserve payment of 2026-11-07T00:00:00\.002Z \(100 USD\) is not spent yet/);
    // A payment on the last closed day is netted that same day; what that day's buys do not cover is unspent, and it says so.
    const late = await series(world(BASE, [send(at(2), '7')]));
    expect(late.points.map((p) => [p.value, slice(p).reserve_netted])).toEqual([[2, 0], [8, 0], [0, 5]]);
    expect(late.detail).toMatch(/2 USD of the reserve payment of 2026-11-09T01:00:00\.000Z \(7 USD\) is not spent yet/);
  });

  it('two payments are spent first in, first out', () => {
    const fee = new Map([['2026-11-07', 5], ['2026-11-08', 5], ['2026-11-09', 5], ['2026-11-10', 5]]);
    const r = netReserve(fee, [{ ms: at(1), usd: 4, raw: {} }, { ms: D0, usd: 7, raw: {} }]);
    // The d0 payment (7) spends 5 on d0 and its last 2 on d1 before the d1 payment (4) spends 3 there and its last 1 on d2.
    expect([...r.net]).toEqual([['2026-11-07', 0], ['2026-11-08', 0], ['2026-11-09', 4], ['2026-11-10', 5]]);
    expect([...r.netted]).toEqual([['2026-11-07', 5], ['2026-11-08', 5], ['2026-11-09', 1], ['2026-11-10', 0]]);
    expect(r.unspent).toEqual([]);
  });

  it('a payment whose own day is not a known day is never spent on later days (RET-274)', () => {
    // The d0 payment lands on a day with no buys known (before the fills, no history): its spending is unknown, so it is
    // reported and left alone rather than carried onto d1..d3 as FIFO would (prod wrote those days as 0).
    const fee = new Map([['2026-11-08', 5], ['2026-11-09', 5], ['2026-11-10', 5]]);
    const r = netReserve(fee, [{ ms: D0, usd: 12, raw: {} }, { ms: at(2), usd: 3, raw: {} }]);
    expect([...r.net]).toEqual([['2026-11-08', 5], ['2026-11-09', 2], ['2026-11-10', 5]]);
    expect(r.unspent).toEqual([]);
    expect(r.unknownDay).toEqual([{ ms: D0, usd: 12 }]);
  });

  it('a long read past the fills with no history leaves old payments out (the RET-274 prod run)', async () => {
    // Run 11-11, 4-day backfill window (d0..d3) read from d-3; the API's earliest fill is mid-d1 (cap-cut) and the
    // history is purged, so d-3..d1 are unknown. A 100 USD payment on d-2 must not zero d2 and d3.
    const nowIso = '2026-11-11T00:45:00.000Z';
    const fills = [fill(at(1, 12 * 3_600_000), '2', '4'), fill(at(2), '5', '1'), fill(at(3), '3', '1')];
    const params = { pair: '@107', days: 7, history_metric: 'flow_usd.af_buys_direct' };
    const v = await series(world(fills, [send(D0 - 2 * DAY + 2, '100')], [], nowIso, 4), params);
    expect(v.points.map((p) => [p.day, p.value, slice(p).reserve_netted])).toEqual([
      ['2026-11-09', 5, 0],
      ['2026-11-10', 3, 0],
    ]);
    expect(v.detail).toMatch(/reserve payment of 2026-11-05T00:00:00\.002Z \(100 USD\) not netted: its UTC day has no known buys/);
    expect(v.detail).not.toMatch(/not spent yet/);
  });

  it('a payment two days before the window start is still netted inside it', async () => {
    // Paid 11-05 12:00Z: netting starts that day (before the window): 11-05's 1 USD and 11-06's 4 USD spend 5 of the 10.
    const before = [fill(D0 - 2 * DAY + 13 * 3_600_000, '1', '1'), fill(D0 - DAY + 3_600_000, '1', '4'), ...BASE];
    const v = await series(world(before, [send(D0 - 2 * DAY + 12 * 3_600_000, '10')]));
    expect(v.points.map((p) => [p.day, p.value, slice(p).reserve_netted])).toEqual([
      ['2026-11-07', 0, 2],
      ['2026-11-08', 5, 3],
      ['2026-11-09', 5, 0],
    ]);
  });

  it('the real 2026-10-04 payment shape: netted on its own day and the next (ruling R18)', async () => {
    // Payment 14,580,776.69 at d0 00:00:00.002Z; gross fills d0 8,175,796, d1 9,119,998, d2 1,326,043.
    const PAY = 14_580_776.69;
    const G = [8_175_796, 9_119_998, 1_326_043];
    const v = await series(world([EARLY, ...G.map((g, i) => fill(at(i), String(g), '1'))], [send(D0 + 2, String(PAY))]));
    const d1 = G[1] - (PAY - G[0]);
    expect(v.points.map((p) => [p.day, p.value, slice(p).reserve_netted])).toEqual([
      ['2026-11-07', 0, G[0]],
      ['2026-11-08', d1, PAY - G[0]],
      ['2026-11-09', G[2], 0],
    ]);
    expect(d1).toBeCloseTo(2_715_017.31, 6);
    expect(v.detail).not.toMatch(/not spent yet/);
  });

  it('days before the earliest fill come from history_metric, netted', async () => {
    // The API's earliest fill is mid-d1 (the cap cut d1): d0 and d1 come from history, gross of reserve, and are netted.
    const later = [BASE[1], BASE[2], BASE[3], BASE[4]];
    const params = { ...P, history_metric: 'flow_usd.af_buys_direct' };
    // A 30-day row is not a day; a history row for a day the fills cover in full (d2) is not used.
    const w = world(later, [send(D0 + 5, '10')], [row(-2, 999, 30), row(0, 100), row(1, 60), row(2, 999)]);
    const v = await series(w, params);
    expect(w.seen).toEqual(['flow_usd.af_buys_direct']);
    expect(v.points.map((p) => [p.day, p.value, slice(p).basis, slice(p).reserve_netted])).toEqual([
      ['2026-11-07', 90, 'history', 10],
      ['2026-11-08', 60, 'history', 0],
      ['2026-11-09', 5, 'fills', 0],
    ]);
    // Ruling R11: each day's basis is also the row's coverage.
    expect(v.points.map((p) => p.coverage)).toEqual([{ basis: 'history' }, { basis: 'history' }, { basis: 'fills' }]);
    expect(slice(v.points[0]).fills).toEqual([]);
    expect(slice(v.points[1]).fills).toEqual([]);
    // Without a history row d0 and d1 are absent, never 0 and never partial.
    const bare = await series(world(later, [], []), params);
    expect(bare.points.map((p) => [p.day, p.value])).toEqual([['2026-11-09', 5]]);
    expect(bare.detail).toMatch(/2026-11-08 not written: the API's earliest fill \(2026-11-08T01:00:00\.000Z\) cuts into it/);
    // And without history_metric the stored rows are never read.
    const none = world(later, [], []);
    expect((await series(none)).points.map((p) => p.day)).toEqual(['2026-11-09']);
    expect(none.seen).toEqual([]);
  });

  it('the cap-cut first fill day comes from history, else is not written (ruling R3)', async () => {
    // Window d0-d3 (run 11-11); the API's earliest fill is mid-d1, fills on d1..d3.
    const nowIso = '2026-11-11T00:45:00.000Z';
    const fills = [fill(at(1, 12 * 3_600_000), '2', '4'), fill(at(2), '5', '1'), fill(at(3), '3', '1')];
    const params = { pair: '@107', days: 4, history_metric: 'flow_usd.af_buys_direct' };
    const v = await series(world(fills, [], [row(0, 100), row(1, 50)], nowIso), params);
    expect(v.points.map((p) => [p.day, p.value, slice(p).basis])).toEqual([
      ['2026-11-07', 100, 'history'],
      ['2026-11-08', 50, 'history'],
      ['2026-11-09', 5, 'fills'],
      ['2026-11-10', 3, 'fills'],
    ]);
    const r = await feeBuysByDay(world(fills, [], [row(0, 100), row(1, 50)], nowIso).ctx, params, D0, D0 + 4 * DAY);
    expect(r.days.get('2026-11-08')).toMatchObject({ grossUsd: 50, sz: null, basis: 'history', fills: [] });
    // With no d1 history row, d1 is absent (not its partial 8 USD of fills).
    const without = await series(world(fills, [], [row(0, 100)], nowIso), params);
    expect(without.points.map((p) => [p.day, p.value, slice(p).basis])).toEqual([
      ['2026-11-07', 100, 'history'],
      ['2026-11-09', 5, 'fills'],
      ['2026-11-10', 3, 'fills'],
    ]);
    // A routine run whose read starts on the earliest fill's day writes that day from its fills, as before.
    const routine = await series(world(fills, [], [row(1, 50)], nowIso), { pair: '@107', days: 1 });
    expect(routine.points.map((p) => [p.day, p.value])).toEqual([['2026-11-10', 3]]);
    const onDay = await series(world([fill(D0 + DAY - 3 * DAY + 5, '1', '1'), ...fills], [], [row(1, 50)], nowIso), { ...params, days: 3 });
    expect(onDay.points.map((p) => [p.day, p.value, slice(p).basis])).toEqual([['2026-11-08', 8, 'fills'], ['2026-11-09', 5, 'fills'], ['2026-11-10', 3, 'fills']]);
  });

  it('feeBuysByDay returns per-day records (HYPE size unknown, null, on a history day) and every fill up to now', async () => {
    const today = fill(Date.parse(NOW) - 60_000, '3', '7');
    // The earliest fill is mid-d0 (cap-cut): d0 comes from history; its fill is still returned in `fills`.
    const w = world([BASE[0], BASE[1], BASE[2], today], [send(D0 + 2, '10')], [row(0, 100)]);
    const r = await feeBuysByDay(w.ctx, { ...P, history_metric: 'flow_usd.af_buys_direct' }, D0, D0 + 3 * DAY);
    expect([...r.days.keys()]).toEqual(['2026-11-07', '2026-11-08', '2026-11-09']);
    // The d0 payment (10) is netted on d0 itself, a history day.
    expect(r.days.get('2026-11-07')).toMatchObject({ grossUsd: 100, sz: null, netUsd: 90, reserveNetted: 10, basis: 'history', fills: [] });
    expect(r.days.get('2026-11-08')).toMatchObject({ grossUsd: 8, sz: 4, netUsd: 8, reserveNetted: 0, basis: 'fills' });
    expect(r.days.get('2026-11-09')).toMatchObject({ grossUsd: 5, sz: 1, netUsd: 5, reserveNetted: 0, basis: 'fills' });
    expect(r.days.get('2026-11-08')!.fills).toEqual([{ ms: at(1), px: 2, sz: 4, raw: BASE[1] }]);
    // Every @107 buy fill read, today's included (Task 3 rolls a reading back to 00:00Z with them), oldest first.
    expect(r.fills.map((f) => f.ms)).toEqual([at(0), at(1), at(2), today.time]);
  });

  it('a day with no fill inside the API memory is 0; a run with no fill fails', async () => {
    const v = await series(world([EARLY, BASE[0], BASE[2]]));
    expect(v.points.map((p) => [p.day, p.value])).toEqual([['2026-11-07', 2], ['2026-11-08', 0], ['2026-11-09', 5]]);
    await expect(series(world([]))).rejects.toThrow(/no @107 buy fill by the fund/);
  });

  it('pages past 2,000 fills in one day', async () => {
    const many = Array.from({ length: 2500 }, (_, i) => fill(at(1, i * 10), '1', '1'));
    const w = world([EARLY, BASE[0], ...many, BASE[2]]);
    const v = await series(w);
    expect(v.points.map((p) => [p.day, p.value])).toEqual([['2026-11-07', 2], ['2026-11-08', 2500], ['2026-11-09', 5]]);
    const pages = w.http.calls.filter((c) => (c.body as { type: string }).type === 'userFillsByTime').map((c) => (c.body as { startTime: number }).startTime);
    // The first page ends at the 1,998th of the day's fills (the 2,000th fill overall); the second continues 1 ms after it.
    expect(pages).toEqual([D0 - 3 * DAY, at(1, 1997 * 10) + 1]);
  });

  it('the window is the run backfill days when set', async () => {
    const w = world(BASE, [], null, NOW, 2);
    const v = await series(w);
    expect(v.points.map((p) => p.day)).toEqual(['2026-11-08', '2026-11-09']);
    expect((w.http.calls[0].body as { startTime: number }).startTime).toBe(D0 + DAY - 3 * DAY);
  });

  it('refuses a missing pair, and history_metric without stored observations', async () => {
    await expect(series(world(BASE), { days: 3 })).rejects.toThrow(/params.pair/);
    await expect(series(world([BASE[1], BASE[2]]), { ...P, history_metric: 'flow_usd.af_buys_direct' })).rejects.toThrow(/stored observations/);
  });

  it('validates its params', () => {
    const v = getAdapter('hype.fund_fee_buys_daily').validateParams!;
    expect(v({ pair: '@107' })).toEqual([]);
    expect(v({ fund: 'assistance_fund', interest: 'system_interest', pair: '@107', days: 7, history_metric: 'flow_usd.af_buys_direct', url: 'https://other.test/info' })).toEqual([]);
    expect(v({})).toEqual(['pair is required (the spot pair the fund buys on, e.g. "@107")']);
    expect(v({ pair: '@107', side: 'B' })).toEqual(['unknown param "side"']);
    expect(v({ pair: '@107', days: 0 })).not.toEqual([]);
    expect(v({ pair: '@107', days: 1.5 })).not.toEqual([]);
    expect(v({ pair: '@107', fund: 'Assistance Fund' })).not.toEqual([]);
    expect(v({ pair: '@107', history_metric: '' })).not.toEqual([]);
    expect(v({ pair: '@107', url: 'http://x' })).not.toEqual([]);
  });
});

describe('hype.fund_fee_inflow_daily', () => {
  const INTEREST = '0x5000000000000000000000000000000000000000';
  const NAMES: Record<string, string> = { assistance_fund: FUND, system_interest: INTEREST };
  const DAY = 86_400_000;
  const HOUR = 3_600_000;
  const D0 = Date.parse('2026-11-07T00:00:00Z');
  /** `day` days after d0 (negative: before), plus `ms` into it. */
  const at = (day: number, ms = 0) => D0 + day * DAY + ms;
  const iso = (ms: number) => new Date(ms).toISOString();
  const dayOf = (day: number) => iso(at(day)).slice(0, 10);
  const M45 = 45 * 60_000;
  type F = { coin: string; side: string; px: string; sz: string; time: number; hash: string };
  const fill = (time: number, px: number, sz: number): F => ({ coin: '@107', side: 'B', px: String(px), sz: String(sz), time, hash: `0x${time}` });
  /** A stored af_hype_balance row, as hype.spot_balance writes it (a level stamped at read time). */
  const reading = (ms: number, value: number, id = ms): Observation => ({
    id, assetId: 'hype', metricKey: 'af_hype_balance', observedAt: iso(ms), periodDays: null, value,
    source: 'api', sourceDetail: `hyperliquid spotClearinghouseState ${FUND} HYPE`, status: 'confirmed', citationUrl: null, quotedText: null, fetchedAt: iso(ms), supersededBy: null,
  });
  /** A stored daily af_buys_direct row covering `day` (stamped at the day's end). */
  const historyRow = (day: number, value: number): Observation => ({
    id: 5000 + day, assetId: 'hype', metricKey: 'flow_usd.af_buys_direct', observedAt: iso(at(day + 1)), periodDays: 1, value,
    source: 'api', sourceDetail: 'x', status: 'confirmed', citationUrl: null, quotedText: null, fetchedAt: iso(at(day + 1)), supersededBy: null,
  });
  /** Hourly prices: `price` every hour, except the hours in `missing`. */
  function world(o: { fills: F[]; readings: Observation[]; live: number; nowIso: string; days: number; history?: Observation[]; missing?: number[]; price?: number }) {
    const route = (_u: string, body?: unknown) => {
      const b = body as { type: string; user: string; startTime: number; endTime: number };
      if (b.type === 'userFillsByTime') return o.fills.filter((f) => f.time >= b.startTime && f.time <= b.endTime).sort((x, y) => x.time - y.time);
      if (b.type === 'userNonFundingLedgerUpdates') return [];
      if (b.type === 'spotClearinghouseState') return { balances: [{ coin: 'USDC', total: '5' }, { coin: 'HYPE', total: String(o.live) }] };
      throw new Error(`no fixture for ${b.type}`);
    };
    const http = fakeHttp({ [INFO]: route });
    const asset = { ...ingestAsset().config, contracts: NAMES, external_ids: { hyperliquid_info: INFO } };
    const seen: string[] = [];
    const priced: [string, number, number][] = [];
    const ctx = sourceCtx({
      nowIso: o.nowIso, http, asset, contract: (n) => NAMES[n] ?? (() => { throw new Error(`no contract ${n}`); })(),
      observations: async (m: string) => {
        seen.push(m);
        return m === 'af_hype_balance' ? o.readings : (o.history ?? []);
      },
      chainHourPrices: async (ref: string, fromMs: number, toMs: number) => {
        priced.push([ref, fromMs, toMs]);
        const out = new Map<number, number>();
        for (let h = fromMs; h < toMs; h += HOUR) if (!(o.missing ?? []).includes(h)) out.set(h, o.price ?? 50);
        return out;
      },
    });
    return { ctx, http, seen, priced, params: { pair: '@107', days: o.days, balance_metric: 'af_hype_balance' } as Record<string, unknown> };
  }
  const run = async (w: ReturnType<typeof world>, params: Record<string, unknown> = w.params) => {
    const v = await getAdapter('hype.fund_fee_inflow_daily').run(w.ctx, params);
    if (v.kind !== 'daily_series') throw new Error(v.kind);
    return v;
  };
  type Slice = { basis: string; b00_start: number | null; b00_end: number | null; fill_sz: number | null; direct_hype: number | null; price: number | null; fee_buys: number };
  const sl = (p: { slice?: unknown }) => p.slice as Slice;
  /** A fill on the read's first day (window start less 3 days), so no day is cap-cut (ruling R3). */
  const early = (days: number, nowDay: number) => fill(at(nowDay - days - 3, HOUR), 1, 1);
  const calls = (w: ReturnType<typeof world>) => w.http.calls.map((c) => c.body as { type: string; startTime?: number; endTime?: number; user?: string });

  it('is registered on the first-party rung, needs no chain, its rows are dollars, and it is not computedFrom anything', () => {
    expect(adapterNames()).toContain('hype.fund_fee_inflow_daily');
    const a = getAdapter('hype.fund_fee_inflow_daily');
    expect(a.needsRpc).toBe(false);
    expect(a.usdNative?.({ pair: '@107', balance_metric: 'af_hype_balance' })).toBe(true);
    expect(a.computedFrom).toBeUndefined();
    expect(ADAPTER_SOURCE_TYPES['hype.fund_fee_inflow_daily']).toBe('first_party_api');
  });

  it("a stored row for another coin or another address is not a reading of the fund's HYPE (M1)", async () => {
    const fills = [early(1, 1), fill(at(0, 10 * 60_000), 50, 4), fill(at(0, 30 * 60_000), 50, 6), fill(at(0, 5 * HOUR), 50, 20), fill(at(1, 20 * 60_000), 50, 5)];
    const other = (ms: number, detail: string): Observation => ({ ...reading(ms, 5, ms + 1), sourceDetail: detail });
    // Earlier on d0 than the HYPE reading: were they read as the balance, d0's start would be theirs.
    const noise = [
      other(at(0, 60_000), `hyperliquid spotClearinghouseState ${FUND} USDC`),
      other(at(0, 2 * 60_000), `hyperliquid spotClearinghouseState ${DEAD} HYPE`),
      other(at(0, 3 * 60_000), `hyperliquid spotClearinghouseState ${FUND} HYPE2`),
    ];
    const w = world({ fills, readings: [...noise, reading(at(0, M45), 1000)], live: 1100, nowIso: iso(at(1, M45)), days: 1 });
    const v = await run(w);
    expect(sl(v.points[0])).toMatchObject({ basis: 'measured', b00_start: 990, b00_end: 1095, fill_sz: 30 });
    // The address matches whatever its case.
    const upper = world({ fills, readings: [{ ...reading(at(0, M45), 1000), sourceDetail: `hyperliquid spotClearinghouseState ${FUND.toUpperCase().replace('0X', '0x')} HYPE` }], live: 1100, nowIso: iso(at(1, M45)), days: 1 });
    expect(sl((await run(upper)).points[0])).toMatchObject({ basis: 'measured', b00_start: 990 });
  });

  it('rolls a 00:45Z reading back by the fills since midnight', async () => {
    // d0 00:45 reads 1000 after 4 + 6 HYPE bought since 00:00Z: 990 at 00:00Z. The live read at d1 00:45 (1100) after 5.
    const fills = [early(1, 1), fill(at(0, 10 * 60_000), 50, 4), fill(at(0, 30 * 60_000), 50, 6), fill(at(0, 5 * HOUR), 50, 20), fill(at(1, 20 * 60_000), 50, 5)];
    const w = world({ fills, readings: [reading(at(0, M45), 1000)], live: 1100, nowIso: iso(at(1, M45)), days: 1 });
    const v = await run(w);
    expect(v.points.map((p) => p.day)).toEqual([dayOf(0)]);
    expect(sl(v.points[0])).toMatchObject({ basis: 'measured', b00_start: 990, b00_end: 1095, fill_sz: 30 });
    // direct = (1095 - 990) - 30 = 75.
    expect(sl(v.points[0]).direct_hype).toBeCloseTo(75, 9);
  });

  it("one day: fee buys plus direct HYPE at the day's mean price", async () => {
    const fills = [early(1, 1), fill(at(0, HOUR), 50, 80)];
    const w = world({ fills, readings: [reading(at(0, M45), 900)], live: 990, nowIso: iso(at(1, M45)), days: 1 });
    const v = await run(w);
    expect(v.token).toMatchObject({ tokenRef: 'usd' });
    expect(v.points).toHaveLength(1);
    expect(v.points[0].day).toBe(dayOf(0));
    expect(v.points[0].value).toBeCloseTo(4500, 9);
    expect(sl(v.points[0])).toEqual({ basis: 'measured', b00_start: 900, b00_end: 990, fill_sz: 80, direct_hype: 10, price: 50, fee_buys: 4000 });
    expect(v.warnings ?? []).toEqual([]);
    // Priced from HYPE's own hourly rows over the window; the balance from the fund's clearinghouse state; the stored readings by metric.
    expect(w.priced).toEqual([['hyperliquid:spot/@107', at(0), at(1)]]);
    expect(calls(w).filter((c) => c.type === 'spotClearinghouseState')).toEqual([{ type: 'spotClearinghouseState', user: FUND }]);
    expect(w.seen).toEqual(['af_hype_balance']);
    expect(v.detail).toMatch(/hyperliquid spotClearinghouseState 0xfefe\S+ HYPE/);
  });

  it('a missed night spreads direct HYPE by fill USD', async () => {
    // B00 900 at d0, 1200 at d3; fills 80/100/60 HYPE for 4000/5000/3000 USD: direct 300 - 240 = 60, spread 20/25/15.
    const fills = [early(3, 3), fill(at(0, HOUR), 50, 80), fill(at(1, HOUR), 50, 100), fill(at(2, HOUR), 50, 60)];
    const w = world({ fills, readings: [reading(at(0, M45), 900)], live: 1200, nowIso: iso(at(3, M45)), days: 3 });
    const v = await run(w);
    expect(v.points.map((p) => [p.day, sl(p).basis, sl(p).direct_hype])).toEqual([
      [dayOf(0), 'spread', 20],
      [dayOf(1), 'spread', 25],
      [dayOf(2), 'spread', 15],
    ]);
    expect(v.points.map((p) => p.value)).toEqual([5000, 6250, 3750]);
    // Every spread day names the pair it came from.
    for (const p of v.points) expect(sl(p)).toMatchObject({ b00_start: 900, b00_end: 1200 });
    // Ruling R11: the row's coverage marks the basis and the gap's bounds (the readings' days).
    for (const p of v.points) expect(p.coverage).toEqual({ basis: 'spread', from: dayOf(0), to: dayOf(3) });
    expect(v.warnings).toHaveLength(1);
    expect(v.warnings![0].dedupeKey).toBe(`hype:balance_gap:${dayOf(0)}`);
    expect(v.warnings![0].detail).toMatchObject({ from: dayOf(0), to: dayOf(3) });
  });

  it('a missed night with no fills spreads evenly', async () => {
    const fills = [early(2, 2)];
    const w = world({ fills, readings: [reading(at(0, M45), 900)], live: 1000, nowIso: iso(at(2, M45)), days: 2 });
    const v = await run(w);
    expect(v.points.map((p) => [sl(p).basis, sl(p).direct_hype, p.value])).toEqual([['spread', 50, 2500], ['spread', 50, 2500]]);
  });

  it('days before the first reading are fills_only (Review Focus 1)', async () => {
    // Window d0-d4 (run d5); stored readings on d3 and d4, the live read on d5.
    const fills = [early(5, 5), ...[0, 1, 2, 3, 4].map((d) => fill(at(d, HOUR), 50, 10 * (d + 1)))];
    const w = world({ fills, readings: [reading(at(3, M45), 1000), reading(at(4, M45), 1045)], live: 1100, nowIso: iso(at(5, M45)), days: 5 });
    const v = await run(w);
    expect(v.points.map((p) => [p.day, sl(p).basis, p.value])).toEqual([
      [dayOf(0), 'fills_only', 500],
      [dayOf(1), 'fills_only', 1000],
      [dayOf(2), 'fills_only', 1500],
      // d3: (1045 - 1000) - 40 = 5 HYPE direct; d4: (1100 - 1045) - 50 = 5.
      [dayOf(3), 'measured', 2000 + 250],
      [dayOf(4), 'measured', 2500 + 250],
    ]);
    expect(sl(v.points[0])).toEqual({ basis: 'fills_only', b00_start: null, b00_end: null, fill_sz: 10, direct_hype: null, price: null, fee_buys: 500 });
    // Ruling R11: the row's coverage carries the basis.
    expect(v.points.map((p) => p.coverage)).toEqual([{ basis: 'fills_only' }, { basis: 'fills_only' }, { basis: 'fills_only' }, { basis: 'measured' }, { basis: 'measured' }]);
    // The release night: no stored reading yet, only the live read today: every closed day is fills_only (never 0, never skipped).
    const first = await run(world({ fills, readings: [], live: 1100, nowIso: iso(at(5, M45)), days: 5 }));
    expect(first.points.map((p) => [sl(p).basis, p.value])).toEqual([['fills_only', 500], ['fills_only', 1000], ['fills_only', 1500], ['fills_only', 2000], ['fills_only', 2500]]);
    // d3 is complete only with a d4 reading: run on d4 with the d3 reading stored, the live read is d3's end.
    const d4 = await run(world({ fills: fills.filter((f) => f.time < at(4, M45)), readings: [reading(at(3, M45), 1000)], live: 1045, nowIso: iso(at(4, M45)), days: 4 }));
    expect(d4.points.map((p) => [p.day, sl(p).basis])).toEqual([[dayOf(0), 'fills_only'], [dayOf(1), 'fills_only'], [dayOf(2), 'fills_only'], [dayOf(3), 'measured']]);
  });

  it('a 02:45Z reading and a second reading the same day (Review Focus 4)', async () => {
    // d0: 30 + 20 HYPE bought before 02:45, 50 after; a manual rerun at 14:00 read 5000 (not used: the earliest is).
    const fills = [early(1, 1), fill(at(0, HOUR), 50, 30), fill(at(0, 2 * HOUR), 50, 20), fill(at(0, 3 * HOUR), 50, 50), fill(at(1, HOUR), 50, 7)];
    const readings = [reading(at(0, 14 * HOUR), 5000), reading(at(0, 2 * HOUR + M45), 1000)];
    const v = await run(world({ fills, readings, live: 1100, nowIso: iso(at(1, 2 * HOUR + M45)), days: 1 }));
    // B00(d0) = 1000 - 50 = 950; B00(d1) = 1100 - 7 = 1093; direct = 143 - 100 = 43.
    expect(sl(v.points[0])).toMatchObject({ basis: 'measured', b00_start: 950, b00_end: 1093, fill_sz: 100, direct_hype: 43 });
    expect(v.points[0].value).toBe(5000 + 43 * 50);
  });

  it('negative direct inflow is written and warns', async () => {
    const fills = [early(1, 1), fill(at(0, HOUR), 50, 80)];
    const v = await run(world({ fills, readings: [reading(at(0, M45), 1000)], live: 1050, nowIso: iso(at(1, M45)), days: 1 }));
    expect(sl(v.points[0])).toMatchObject({ basis: 'measured', direct_hype: -30 });
    expect(v.points[0].value).toBe(4000 - 30 * 50);
    expect(v.warnings).toEqual([{ dedupeKey: `hype:direct_negative:${dayOf(0)}`, detail: expect.objectContaining({ day: dayOf(0), direct_hype: -30 }) }]);
  });

  it('an unpriced day is skipped and named in the detail', async () => {
    // d1 lacks its 05:00Z price: no value for d1 (a fills_only day needs no price and is still written).
    const fills = [early(3, 3), fill(at(0, HOUR), 50, 10), fill(at(1, HOUR), 50, 10), fill(at(2, HOUR), 50, 10)];
    const w = world({ fills, readings: [reading(at(1, M45), 1000), reading(at(2, M45), 1010)], live: 1020, nowIso: iso(at(3, M45)), days: 3, missing: [at(1, 5 * HOUR)] });
    const v = await run(w);
    expect(v.points.map((p) => [p.day, sl(p).basis])).toEqual([[dayOf(0), 'fills_only'], [dayOf(2), 'measured']]);
    expect(v.detail).toContain(`no price (fewer than 24 hours of hyperliquid:spot/@107) for ${dayOf(1)}`);
  });

  it('a balance pair over a history day (fill size unknown) is fills_only, with a note (ruling R7)', async () => {
    // The API's earliest fill is mid-d1 (cap-cut): d0 and d1 come from history (size unknown), d2 from fills.
    const fills = [fill(at(1, 12 * HOUR), 50, 4), fill(at(2, HOUR), 50, 10)];
    const history = [historyRow(0, 100), historyRow(1, 60)];
    const w = world({ fills, readings: [reading(at(0, M45), 1000), reading(at(1, M45), 1010), reading(at(2, M45), 1020)], live: 1040, nowIso: iso(at(3, M45)), days: 3, history });
    const v = await run(w, { ...w.params, history_metric: 'flow_usd.af_buys_direct' });
    expect(v.points.map((p) => [p.day, sl(p).basis, p.value])).toEqual([
      [dayOf(0), 'fills_only', 100],
      [dayOf(1), 'fills_only', 60],
      // d2: (1040 - 1020) - 10 = 10 HYPE direct.
      [dayOf(2), 'measured', 500 + 500],
    ]);
    expect(sl(v.points[0]).fill_sz).toBeNull();
    expect(v.detail).toMatch(/fills_only.*fill size.*unknown/);
  });

  it('a pair crossing the window start reads the left reading\'s fills from its day, and no earlier reading (ruling R6)', async () => {
    // Window d3-d4 (run d5, days 2): the fee buys read from d0. Stored readings on d-3 (unused), d-2 (the left bracket) and none after.
    const fills = [-3, -2, -1, 0, 1, 2, 3, 4].map((d) => fill(at(d, HOUR), 50, 10));
    const readings = [reading(at(-3, M45), 1), reading(at(-2, M45), 1000)];
    const w = world({ fills, readings, live: 1140, nowIso: iso(at(5, M45)), days: 2 });
    const v = await run(w);
    // B00 1000 -> 1140 over d-2..d4 (7 days, 70 HYPE bought): 70 direct, 10 a day (equal fill USD).
    expect(v.points.map((p) => [p.day, sl(p).basis, sl(p).direct_hype, p.value])).toEqual([
      [dayOf(3), 'spread', 10, 1000],
      [dayOf(4), 'spread', 10, 1000],
    ]);
    const fillReads = calls(w).filter((c) => c.type === 'userFillsByTime').map((c) => [c.startTime, c.endTime]);
    expect(fillReads).toEqual([[at(0), at(5, M45) - 1], [at(-2), at(0) - 1]]);
    expect(v.warnings!.map((x) => x.dedupeKey)).toEqual([`hype:balance_gap:${dayOf(-2)}`]);
  });

  it('refuses without balance_metric, stored observations or hourly prices', async () => {
    const w = world({ fills: [early(1, 1)], readings: [], live: 1, nowIso: iso(at(1, M45)), days: 1 });
    await expect(run(w, { pair: '@107', days: 1 })).rejects.toThrow(/balance_metric/);
    const bare = { ...w.ctx, observations: undefined };
    await expect(getAdapter('hype.fund_fee_inflow_daily').run(bare, w.params)).rejects.toThrow(/stored observations/);
    const noPrices = { ...w.ctx, chainHourPrices: undefined };
    await expect(getAdapter('hype.fund_fee_inflow_daily').run(noPrices, w.params)).rejects.toThrow(/chain prices/);
  });

  it('validates its params', () => {
    const v = getAdapter('hype.fund_fee_inflow_daily').validateParams!;
    expect(v({ pair: '@107', balance_metric: 'af_hype_balance' })).toEqual([]);
    expect(v({ fund: 'assistance_fund', interest: 'system_interest', pair: '@107', days: 7, history_metric: 'flow_usd.af_buys_direct', balance_metric: 'af_hype_balance', url: 'https://other.test/info' })).toEqual([]);
    expect(v({ pair: '@107' })).toEqual(['balance_metric is required (the stored af_hype_balance level)']);
    expect(v({ balance_metric: 'af_hype_balance' })).toEqual(['pair is required (the spot pair the fund buys on, e.g. "@107")']);
    expect(v({ pair: '@107', balance_metric: 'af_hype_balance', side: 'B' })).toEqual(['unknown param "side"']);
    expect(v({ pair: '@107', balance_metric: '' })).not.toEqual([]);
    expect(v({ pair: '@107', balance_metric: 'af_hype_balance', days: 0 })).not.toEqual([]);
    expect(v({ pair: '@107', balance_metric: 'af_hype_balance', url: 'http://x' })).not.toEqual([]);
  });
});

// Phase 3 R5 Task 4 (RET-252): burned HYPE per closed UTC day from the fall in the gross spot totalSupply between
// readings (burnsByDay, time-spread, signed), priced at the day's mean hourly price of hyperliquid:spot/@107. Run at
// d3 00:45Z (d0 = 2026-11-07) unless a test says otherwise.
describe('hype.supply_burn_daily', () => {
  const DAY = 86_400_000;
  const HOUR = 3_600_000;
  const M45 = 45 * 60_000;
  const D0 = Date.parse('2026-11-07T00:00:00Z');
  const at = (day: number, ms = 0) => D0 + day * DAY + ms;
  const iso = (ms: number) => new Date(ms).toISOString();
  const dayOf = (day: number) => iso(at(day)).slice(0, 10);
  const REF = 'hyperliquid:spot/@107';
  /** A stored level row (gross: what hype.gross_supply writes; history: what hype.total_supply wrote, prod's detail shape). */
  const row = (metricKey: string, ms: number, value: number, sourceDetail: string, id = ms): Observation => ({
    id, assetId: 'hype', metricKey, observedAt: iso(ms), periodDays: null, value,
    source: 'api', sourceDetail, status: 'confirmed', citationUrl: null, quotedText: null, fetchedAt: iso(ms), supersededBy: null,
  });
  const gross = (ms: number, total: number) => row('hype_supply_gross', ms, total, `spotMetaAndAssetCtxs @107: total ${total}`);
  /** total_supply's row: the value is the total less the fund and the dead addresses; the detail records the total. */
  const hist = (ms: number, total: number, less = 49425130.24821591) =>
    row('total_supply', ms, total - less, `spotMetaAndAssetCtxs @107: total ${total} less ${less} at assistance_fund, zero, dead`);
  const metaWith = (supply: number): [Meta, Ctx[]] => {
    const [m, ctxs] = structuredClone(spotMeta);
    return [m, ctxs.map((c) => (c.coin === '@107' ? { ...c, totalSupply: String(supply) } : c)) as Ctx[]];
  };
  function world(o: { live: number; stored?: Observation[]; history?: Observation[]; nowIso?: string; days?: number; price?: (hourMs: number) => number | null; backfillDays?: number }) {
    const http = fakeHttp({ [INFO]: info({ spotMetaAndAssetCtxs: metaWith(o.live) }) });
    const asset = { ...ingestAsset().config, contracts: CONTRACTS, external_ids: { hyperliquid_info: INFO, hyperliquid_token: TOKEN_ID } };
    const seen: string[] = [];
    const priced: [string, number, number][] = [];
    const ctx = sourceCtx({
      nowIso: o.nowIso ?? iso(at(3, M45)), http, asset, contract: (n) => CONTRACTS[n as keyof typeof CONTRACTS],
      ...(o.backfillDays !== undefined ? { backfillDays: o.backfillDays } : {}),
      observations: async (m: string) => {
        seen.push(m);
        return m === 'hype_supply_gross' ? (o.stored ?? []) : m === 'total_supply' ? (o.history ?? []) : [];
      },
      chainHourPrices: async (ref: string, fromMs: number, toMs: number) => {
        priced.push([ref, fromMs, toMs]);
        const out = new Map<number, number>();
        for (let h = fromMs; h < toMs; h += HOUR) {
          const p = (o.price ?? (() => 50))(h);
          if (p !== null) out.set(h, p);
        }
        return out;
      },
    });
    const params: Record<string, unknown> = { supply_metric: 'hype_supply_gross', history_metric: 'total_supply', days: o.days ?? 3 };
    return { ctx, http, seen, priced, params };
  }
  const run = async (w: ReturnType<typeof world>, params: Record<string, unknown> = w.params) => {
    const v = await getAdapter('hype.supply_burn_daily').run(w.ctx, params);
    if (v.kind !== 'daily_series') throw new Error(v.kind);
    return v;
  };

  it('is registered on the first-party rung, needs no chain, is computed from gross_supply, and is not dollars', () => {
    expect(adapterNames()).toContain('hype.supply_burn_daily');
    const a = getAdapter('hype.supply_burn_daily');
    expect(a.needsRpc).toBe(false);
    expect(a.computedFrom).toEqual(['hype.gross_supply']);
    expect(a.usdNative?.({ supply_metric: 'hype_supply_gross' }) ?? false).toBe(false);
    expect(ADAPTER_SOURCE_TYPES['hype.supply_burn_daily']).toBe('first_party_api');
  });

  it('the three HYPE flows re-read their 7-day window every night (ruling R9, final review M2)', () => {
    for (const name of ['hype.fund_fee_buys_daily', 'hype.fund_fee_inflow_daily', 'hype.supply_burn_daily']) {
      // The range is the new day plus revisionDays written days: 6 + 1 = the 7-day window (final review M2).
      expect(getAdapter(name).revisionDays?.({})).toBe(6);
      expect(getAdapter(name).revisionDays?.({ days: 10 })).toBe(9);
    }
    // Every other adapter keeps the default (no revisionDays): byte-identical for the other assets.
    expect(adapterNames().filter((n) => getAdapter(n).revisionDays !== undefined)).toEqual(['hype.fund_fee_buys_daily', 'hype.fund_fee_inflow_daily', 'hype.supply_burn_daily']);
  });

  it('burns from gross readings, priced at the day mean, amount in HYPE', async () => {
    // 24 HYPE burned a day; d0 starts before the first reading (not whole, not written). d2's mean: 40 then 60 = 50.
    const stored = [gross(at(0, M45), 1000), gross(at(1, M45), 976), gross(at(2, M45), 952), row('hype_supply_gross', at(1, 2 * HOUR), 5, 'spotMetaAndAssetCtxs @999: total 5')];
    const price = (h: number) => (h < at(2) ? 30 : h < at(2, 12 * HOUR) ? 40 : 60);
    const w = world({ live: 928, stored, price });
    const v = await run(w);
    // Ruling R10: each day names the readings around it; a nightly pair is 'measured' (d1 straddles two nightly pairs).
    expect(v.points).toEqual([
      { day: dayOf(1), value: 24 * 30, amount: 24, slice: { basis: 'measured', from: iso(at(0, M45)), to: iso(at(2, M45)) }, coverage: { basis: 'measured', from: iso(at(0, M45)), to: iso(at(2, M45)) } },
      { day: dayOf(2), value: 24 * 50, amount: 24, slice: { basis: 'measured', from: iso(at(1, M45)), to: iso(at(3, M45)) }, coverage: { basis: 'measured', from: iso(at(1, M45)), to: iso(at(3, M45)) } },
    ]);
    expect(v.token).toEqual({ tokenRef: REF, symbol: 'HYPE', decimals: null, coingeckoId: null });
    expect(v.warnings ?? []).toEqual([]);
    // Ruling R11: the row's coverage is the slice.
    for (const p of v.points) expect(p.coverage).toEqual(p.slice);
    expect(w.priced).toEqual([[REF, at(0), at(3)]]);
    expect(w.http.calls).toEqual([CALL({ type: 'spotMetaAndAssetCtxs' })]);
    // d0 starts before the first gross reading, so total_supply is read (it has no row here).
    expect(w.seen).toEqual(['hype_supply_gross', 'total_supply']);
    expect(v.detail).toMatch(/spotMetaAndAssetCtxs @107 totalSupply: 2 days from 3 readings of hype_supply_gross and the live 928/);
  });

  it('signed: a rise is a negative day', async () => {
    // d1: supply +12 (a mint) -> -12 burned, written as measured and warned; d2: 24 burned.
    const stored = [gross(at(0), 1000), gross(at(1), 976), gross(at(2), 988)];
    const v = await run(world({ live: 964, stored, nowIso: iso(at(3)) }));
    expect(v.points).toEqual([
      { day: dayOf(0), value: 24 * 50, amount: 24, slice: { basis: 'measured', from: iso(at(0)), to: iso(at(1)) }, coverage: { basis: 'measured', from: iso(at(0)), to: iso(at(1)) } },
      { day: dayOf(1), value: -12 * 50, amount: -12, slice: { basis: 'measured', from: iso(at(1)), to: iso(at(2)) }, coverage: { basis: 'measured', from: iso(at(1)), to: iso(at(2)) } },
      { day: dayOf(2), value: 24 * 50, amount: 24, slice: { basis: 'measured', from: iso(at(2)), to: iso(at(3)) }, coverage: { basis: 'measured', from: iso(at(2)), to: iso(at(3)) } },
    ]);
    expect(v.warnings).toEqual([{ dedupeKey: `hype:supply_rise:${dayOf(1)}`, detail: { day: dayOf(1), burned_hype: -12 } }]);
  });

  it('history readings fill days before the first gross reading', async () => {
    // Prod's total_supply detail records the gross total; the row's value (less the fund and dead) is never used.
    const T0 = 998658081.7764028;
    const history = [
      hist(at(0, M45), T0),
      hist(at(1, M45), T0 - 24),
      hist(at(2, 12 * HOUR), 1), // after the first gross reading: not used
      row('total_supply', at(1, 12 * HOUR), 5, 'tokenDetails @107: something else'), // another shape: not used
    ];
    const stored = [gross(at(2, M45), T0 - 48)];
    const w = world({ live: T0 - 72, stored, history });
    const v = await run(w);
    expect(v.points.map((p) => p.day)).toEqual([dayOf(1), dayOf(2)]);
    for (const p of v.points) {
      expect(p.amount).toBeCloseTo(24, 6);
      expect(p.value).toBeCloseTo(24 * 50, 4);
    }
    expect(w.seen).toEqual(['hype_supply_gross', 'total_supply']);
    expect(v.detail).toMatch(/2 reading\(s\) of total_supply's recorded total before the first hype_supply_gross reading/);
    // Without a history_metric no day has a reading at its start: nothing is written (never a guess).
    const bare = await run(world({ live: T0 - 72, stored, history }), { supply_metric: 'hype_supply_gross', days: 3 });
    expect(bare.points).toEqual([]);
  });

  it('a 28-day gap spreads evenly', async () => {
    // One reading at d0 00:45Z, the next (live) at d28 00:45Z: 280 HYPE over 28 days, 10 a day on each whole day.
    const w = world({ live: 720, stored: [gross(at(-1, M45), 1010), gross(at(0, M45), 1000)], nowIso: iso(at(28, M45)), days: 28 });
    const v = await run(w);
    expect(v.points).toHaveLength(28);
    expect(v.points[0].day).toBe(dayOf(0));
    for (const p of v.points) expect(p.amount).toBeCloseTo(10, 9);
    expect(v.points.reduce((s, p) => s + p.amount!, 0)).toBeCloseTo(280, 6);
    expect(v.detail).toContain(`${dayOf(0)} -> ${dayOf(28)} spread evenly over 28 days`);
    // Ruling R10: one gap warning, keyed by the earlier reading's day; every day it feeds is 'spread' (d0 straddles a
    // nightly pair and the gap: spread).
    expect(v.warnings).toEqual([
      { dedupeKey: `hype:supply_gap:${dayOf(0)}`, detail: { from: iso(at(0, M45)), to: iso(at(28, M45)), hours: 28 * 24, spread_hype: 280 } },
    ]);
    for (const p of v.points) expect(p.slice).toMatchObject({ basis: 'spread', to: iso(at(28, M45)) });
    expect(v.points[0].slice).toEqual({ basis: 'spread', from: iso(at(-1, M45)), to: iso(at(28, M45)) });
    expect(v.points[1].slice).toEqual({ basis: 'spread', from: iso(at(0, M45)), to: iso(at(28, M45)) });
    expect(v.points[1].coverage).toEqual({ basis: 'spread', from: iso(at(0, M45)), to: iso(at(28, M45)) });
  });

  it('an unpriced day is not written and is named in the detail; the window is the run backfill days when set', async () => {
    const stored = [gross(at(0), 1000), gross(at(1), 976), gross(at(2), 952)];
    const w = world({ live: 928, stored, price: (h) => (h === at(1, 5 * HOUR) ? null : 50) });
    const v = await run(w);
    // A gross reading at the window's start: total_supply is not read.
    expect(w.seen).toEqual(['hype_supply_gross']);
    expect(v.points.map((p) => p.day)).toEqual([dayOf(0), dayOf(2)]);
    expect(v.detail).toContain(`no price (fewer than 24 hours of ${REF}) for ${dayOf(1)}`);
    const back = await run(world({ live: 928, stored, backfillDays: 2 }));
    expect(back.points.map((p) => p.day)).toEqual([dayOf(1), dayOf(2)]);
  });

  it('refuses without supply_metric, stored observations or hourly prices', async () => {
    const w = world({ live: 1 });
    await expect(run(w, { days: 3 })).rejects.toThrow(/supply_metric/);
    await expect(getAdapter('hype.supply_burn_daily').run({ ...w.ctx, observations: undefined }, w.params)).rejects.toThrow(/stored observations/);
    await expect(getAdapter('hype.supply_burn_daily').run({ ...w.ctx, chainHourPrices: undefined }, w.params)).rejects.toThrow(/chain prices/);
  });

  describe('burn spike (ruling R17)', () => {
    /** Nightly readings at 00:00Z of d0..d5 and the live read at d6 00:00Z, with each day's fall given. */
    const nightly = (falls: number[], start = 10_000_000) => {
      const supplies = falls.reduce<number[]>((acc, f) => [...acc, acc[acc.length - 1] - f], [start]);
      return world({ live: supplies[supplies.length - 1], stored: supplies.slice(0, -1).map((s, i) => gross(at(i), s)), nowIso: iso(at(falls.length)), days: falls.length });
    };
    const spikes = (v: { warnings?: { dedupeKey: string }[] }) => (v.warnings ?? []).filter((w) => w.dedupeKey.startsWith('hype:burn_spike:'));

    it('a normal series raises none', async () => {
      const v = await run(nightly([24, 30, 18, 40, 22, 200]));
      expect(v.points).toHaveLength(6);
      expect(spikes(v)).toEqual([]);
    });

    it('a day over 10x the median of the other days warns; its value is unchanged', async () => {
      const v = await run(nightly([24, 30, 18, 241, 22, 26]));
      // The others: 18, 22, 24, 26, 30 -> median 24; 241 > 240.
      expect(spikes(v)).toEqual([{ dedupeKey: `hype:burn_spike:${dayOf(3)}`, detail: { day: dayOf(3), burned_hype: 241, median_other_days_hype: 24, other_days: 5, trigger: 'median' } }]);
      expect(v.points[3]).toMatchObject({ amount: 241, value: 241 * 50 });
      // Exactly 10x is not a spike.
      expect(spikes(await run(nightly([24, 30, 18, 240, 22, 26])))).toEqual([]);
    });

    it('the median trigger needs at least 3 other days', async () => {
      expect(spikes(await run(nightly([24, 30, 500])))).toEqual([]);
      expect(spikes(await run(nightly([24, 30, 20, 500]))).map((w) => w.dedupeKey)).toEqual([`hype:burn_spike:${dayOf(3)}`]);
    });

    it('a day over 1,000,000 HYPE warns on its own', async () => {
      const v = await run(nightly([1_000_001, 900_000]));
      expect(spikes(v)).toEqual([{ dedupeKey: `hype:burn_spike:${dayOf(0)}`, detail: { day: dayOf(0), burned_hype: 1_000_001, median_other_days_hype: 900_000, other_days: 1, trigger: 'absolute' } }]);
      expect(spikes(await run(nightly([1_000_000, 900_000])))).toEqual([]);
    });
  });

  it('validates its params', () => {
    const v = getAdapter('hype.supply_burn_daily').validateParams!;
    expect(v({ supply_metric: 'hype_supply_gross' })).toEqual([]);
    expect(v({ supply_metric: 'hype_supply_gross', history_metric: 'total_supply', days: 7, token: TOKEN_ID, url: 'https://other.test/info' })).toEqual([]);
    expect(v({})).toEqual(['supply_metric is required (the stored hype_supply_gross level)']);
    expect(v({ supply_metric: 'hype_supply_gross', pair: '@107' })).toEqual(['unknown param "pair"']);
    expect(v({ supply_metric: '' })).not.toEqual([]);
    expect(v({ supply_metric: 'hype_supply_gross', history_metric: 3 })).not.toEqual([]);
    expect(v({ supply_metric: 'hype_supply_gross', days: 0 })).not.toEqual([]);
    expect(v({ supply_metric: 'hype_supply_gross', url: 'http://x' })).not.toEqual([]);
  });
});
