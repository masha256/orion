import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseAbi, toFunctionSelector } from 'viem';
import { describe, expect, it } from 'vitest';
import { parseAssetYaml } from '../../src/config/load.js';
import { listAnomalies } from '../../src/db/anomalies.js';
import type { Db } from '../../src/db/connection.js';
import { listActiveProvenance } from '../../src/db/observations.js';
import type { EventSumSlice } from '../../src/ingest/adapters/eventSum.js';
import { getAdapter } from '../../src/ingest/adapters/registry.js';
import { fetchAsset } from '../../src/ingest/run.js';
import type { SourceContext, SourceValue } from '../../src/ingest/types.js';
import { ADAPTER_SOURCE_TYPES } from '../../src/report/sourceTypes.js';
import { OrionError } from '../../src/types.js';
import { ADAPTER_ENDPOINTS } from '../../tools/sources-register/generate.js';
import { useTestDb } from '../helpers/db.js';
import { harness } from '../helpers/fetchHarness.js';
import {
  ARB, BASE, claimLog, CONVEX, eventSumParams, FX_FILES, fxDay, NEW_MARKET, OLD_MARKET, rawClaims, readmeDay, REFS, TAIL, votemarketWorld,
  type FxDay, type FxFile, type RawClaim, type VoteWorld, type WorldOptions,
} from '../helpers/votemarketWorld.js';

/** chain.event_sum over Votemarket v2 claims (Phase 3 R7, RET-370), on the captured claim days served through fake RPCs. */

const NAME = 'chain.event_sum';
/** The README's dollars come from prices printed to 6 digits: its totals hold to a few cents. */
const CENTS = 0.1;
const near = (got: number, want: number, what = '') => expect(Math.abs(got - want), `${what}: ${got} vs ${want}`).toBeLessThan(CENTS);

type Series = Extract<SourceValue, { kind: 'daily_series' }>;
async function run(world: VoteWorld, ctx: SourceContext = world.ctx()): Promise<Series> {
  const v = await getAdapter(NAME).run(ctx, world.params);
  if (v.kind !== 'daily_series') throw new Error(`not a daily series: ${v.kind}`);
  return v;
}
const days = (s: Series) => s.points.map((p) => p.day);
const point = (s: Series, day: string) => s.points.find((p) => p.day === day)!;
const sliceOf = (s: Series, day: string) => point(s, day).slice as unknown as EventSumSlice;
const range = (from: string, n: number): string[] => Array.from({ length: n }, (_, i) => new Date(Date.parse(from) + i * 86_400_000).toISOString().slice(0, 10));

const D17 = '2026-12-17';
const D18 = '2026-12-18';
const JUL = '2026-07-16';
const EPOCH_17 = 1797465600n;
const VOTER = '0x90231231e84225dc7e408875697845759fd90f08'; // six of the 12-18 claims, one per epoch
const PCRV = '0x210861082d018bf182463765b671ba72568f1b86';
/** The two December days, read on 12-19; the markets start on 12-17 so nothing else is planned. */
const december = (vary: (d17: FxDay, d18: FxDay) => void = () => undefined, over: Partial<WorldOptions> = {}): VoteWorld => {
  const [d17, d18] = [fxDay('arb-2026-12-17.json'), fxDay('arb-2026-12-18.json')];
  vary(d17, d18);
  return votemarketWorld({ days: [d17, d18], nowIso: '2026-12-19T03:00:00.000Z', params: eventSumParams(D17), ...over });
};
/** 2026-12-18 alone. */
const only18 = (vary: (d: FxDay) => void = () => undefined, over: Partial<WorldOptions> = {}): VoteWorld => {
  const d = fxDay('arb-2026-12-18.json');
  vary(d);
  return votemarketWorld({ days: [d], nowIso: '2026-12-19T03:00:00.000Z', params: eventSumParams(D18), ...over });
};
/** 2026-07-16 on Arbitrum (both contracts) and Base. */
const july = (vary: (arb: FxDay, base: FxDay) => void = () => undefined, over: Partial<WorldOptions> = {}): VoteWorld => {
  const [arb, base] = [fxDay('old-5e5c-sample.json'), fxDay('base-2026-07-16.json')];
  vary(arb, base);
  return votemarketWorld({ days: [arb, base], nowIso: '2026-07-17T03:00:00.000Z', params: eventSumParams(JUL, [ARB, BASE]), ...over });
};
const sum = (list: RawClaim[], k: 'amount' | 'fee' = 'amount') => list.reduce((a, c) => a + c[k], 0n);
const PRICED = new Set<string>(Object.values(REFS));

describe('the Votemarket fixtures', () => {
  it.each(FX_FILES)('%s: the expected block and the README totals follow from the raw logs', (file: FxFile) => {
    const d = fxDay(file);
    const claims = rawClaims(d);
    const byRef: FxDay['expected']['by_eth_ref'] = {};
    const convex: FxDay['expected']['excluded_convex'] = {};
    const unmapped = claims.filter((c) => c.ref === null).map((c) => c.token);
    const zeroVe = new Set<string>();
    const gross = new Map<string, bigint>();
    for (const c of claims) {
      const key = `${c.contract}|${c.id}|${c.epoch}`;
      gross.set(key, (gross.get(key) ?? 0n) + c.amount + c.fee);
      const ref = c.ref!;
      if (c.account === CONVEX) {
        const row = (convex[ref] ??= { net_raw: '0', claims: 0 });
        convex[ref] = { net_raw: String(BigInt(row.net_raw) + c.amount), claims: row.claims + 1 };
        continue;
      }
      if (BigInt(d.ve_balances[`${c.account}|${c.epoch}`]!) === 0n) {
        zeroVe.add(c.account);
        continue;
      }
      const row = (byRef[ref] ??= { net_raw: '0', fee_raw: '0', claims: 0 });
      byRef[ref] = { net_raw: String(BigInt(row.net_raw) + c.amount), fee_raw: String(BigInt(row.fee_raw) + c.fee), claims: row.claims + 1 };
    }
    const overBudget = [...gross].filter(([key, raw]) => raw * 100n > 101n * BigInt(d.periods[key]!.rewardPerPeriod)).map(([key]) => key);
    expect({
      claims: claims.length, by_eth_ref: byRef, excluded_convex: convex, unmapped_tokens: unmapped, unmapped_detail: {}, zero_ve_accounts: [...zeroVe], zero_ve_detail: {}, over_budget: overBudget,
    }).toEqual(d.expected);

    // The README: every per-ref row, then its dollar totals from those rows' prices.
    const { refs, usd } = readmeDay(file);
    expect(new Set(refs.keys())).toEqual(new Set([...Object.keys(byRef), ...Object.keys(convex)]));
    const got = { net: 0, fee: 0, convex: 0, tail: 0, netAll: 0, feeAll: 0, convexAll: 0 };
    for (const [ref, row] of refs) {
      const net = byRef[ref] ?? { net_raw: '0', fee_raw: '0', claims: 0 };
      const cvx = convex[ref] ?? { net_raw: '0', claims: 0 };
      expect([row.claims, row.netRaw, row.feeRaw, row.convexClaims, row.convexRaw], ref).toEqual([net.claims, net.net_raw, net.fee_raw, cvx.claims, cvx.net_raw]);
      expect(row.priced, ref).toBe(PRICED.has(ref));
      const [n, f, x] = [net.net_raw, net.fee_raw, cvx.net_raw].map((raw) => (Number(raw) / 10 ** row.decimals) * row.price) as [number, number, number];
      got.netAll += n;
      got.feeAll += f;
      got.convexAll += x;
      if (row.priced) {
        got.net += n;
        got.fee += f;
        got.convex += x;
      } else got.tail += n;
    }
    for (const k of Object.keys(got) as (keyof typeof got)[]) near(got[k], usd[k], `${file} ${k}`);
  });
});

describe('chain.event_sum', () => {
  it('sums net claims of both Arbitrum days to the README values', async () => {
    const world = december();
    const s = await run(world);
    expect(days(s)).toEqual([D17, D18]);
    for (const p of s.points) expect(p.coverage).toEqual(p.slice);
    expect(s.token).toBeUndefined();
    expect(s.warnings).toBeUndefined();
    expect(s.detail).toBe('Votemarket v2 claims USD, net of fee (on-chain hour prices), chains 42161, days 2026-12-17..2026-12-18 (2); remaining_missing: 0');
    for (const [file, day] of [['arb-2026-12-17.json', D17], ['arb-2026-12-18.json', D18]] as const) {
      const { usd } = readmeDay(file);
      const { expected, blocks } = fxDay(file);
      const slice = sliceOf(s, day);
      near(point(s, day).value, usd.net, day);
      expect(point(s, day).value).toBeCloseTo(Object.values(slice.byRef).reduce((a, r) => a + r.usd, 0), 8);
      const priced = Object.entries(expected.by_eth_ref).filter(([r]) => PRICED.has(r));
      expect(Object.fromEntries(Object.entries(slice.byRef).map(([r, v]) => [r, [v.raw, v.claims]]))).toEqual(Object.fromEntries(priced.map(([r, v]) => [r, [v.net_raw, v.claims]])));
      const counted = priced.reduce((a, [, v]) => a + v.claims, 0);
      expect(slice.markets).toEqual({ arb: { blocks: [String(blocks.s), String(blocks.e)], logs: expected.claims, counted } });
      expect([slice.nonHolder, slice.overBudget]).toEqual([[], []]);
    }
  });

  it('sums Arbitrum and Base on one day', async () => {
    const s = await run(july());
    expect(days(s)).toEqual([JUL]);
    near(point(s, JUL).value, 63_741.32 + 2_087.62);
    const slice = sliceOf(s, JUL);
    expect(slice.markets.arb).toMatchObject({ blocks: ['484276814', '484622260'], logs: 167 });
    expect(slice.markets.base).toEqual({ blocks: ['48685327', '48728527'], logs: 6, counted: 4 });
    // USDC on both chains is one ref.
    expect(slice.byRef[REFS.USDC]).toMatchObject({ raw: String(31710036762n + 1082733895n), claims: 53 });
  });

  it('excludes Convex and reports it', async () => {
    const world = december();
    const s = await run(world);
    const { excluded_convex } = fxDay('arb-2026-12-17.json').expected;
    const slice = sliceOf(s, D17);
    expect(slice.excluded).toEqual({
      [CONVEX]: { reason: 'Convex VoterProxy', claims: 47, usd: expect.any(Number), rawByToken: Object.fromEntries(Object.entries(excluded_convex).map(([r, v]) => [r, v.net_raw])) },
    });
    near(slice.excluded[CONVEX]!.usd, 49_477.02);
    near(point(s, D17).value, 36_562.11);
    expect(sliceOf(s, D18).excluded).toEqual({});
    // An excluded account is not asked for its veCRV.
    expect(world.state.filter((c) => c.fn === 'balanceOfAt' && c.args[0] === CONVEX)).toEqual([]);
  });

  it('fee is reported, not counted', async () => {
    const base = await run(december());
    near(sliceOf(base, D17).feeUsd, 1_523.42);
    near(sliceOf(base, D18).feeUsd, 39.47);
    const dear = await run(only18((d) => {
      d.logs[6] = claimLog({ contract: NEW_MARKET, id: 2224n, account: '0x4ffc5f22770ab6046c8d66dabae3a9cd1e7a03e7', amount: 10910934n, fee: 1_000_000_000n, epoch: EPOCH_17, block: 534418205, logIndex: 2 });
    }));
    expect(point(dear, D18).value).toBe(point(base, D18).value);
    expect(sliceOf(dear, D18).feeUsd - sliceOf(base, D18).feeUsd).toBeCloseTo((1000 - 0.454622) * 0.999522, 6);
  });

  it('same campaignId on two contracts joins its own token', async () => {
    // Campaigns 95 pay pCJPY on 0x5e5c and another token on 0x8c2c, here mapped to CVX.
    const other = '0x7a10f506e4c7658e6ad15fdf0443d450b7fa80d7';
    const s = await run(july((arb) => {
      arb.campaigns[`${NEW_MARKET}|95`] = arb.aux!.campaigns[`${NEW_MARKET}|95`]!;
      arb.native_tokens[other] = REFS.CVX.slice('eip155:1/'.length);
      arb.periods[`${NEW_MARKET}|95|1784160000`] = { rewardPerPeriod: String(10n ** 21n), rewardPerVote: '1', leftover: '0', updated: true };
      arb.logs.push(claimLog({ contract: NEW_MARKET, id: 95n, account: '0xf147b8125d2ef93fb6965db97d6746952a133934', amount: 5n * 10n ** 18n, epoch: 1784160000n, block: 484402864, logIndex: 900 }));
    }));
    const slice = sliceOf(s, JUL);
    expect(slice.byRef[REFS.CVX]).toMatchObject({ raw: String(463069923146212563439n + 5n * 10n ** 18n), claims: 3 });
    expect(slice.unpriced[TAIL.CJPY]).toEqual({ raw: '63283365325835123120099', claims: 3, known: true });
  });

  it('boundary block belongs to the next day', async () => {
    const at = (block: number, logIndex: number) => claimLog({ contract: NEW_MARKET, id: 2131n, account: VOTER, amount: 10n ** 18n, epoch: 1794441600n, block, logIndex });
    const claims = (w: Series, day: string) => [sliceOf(w, day).markets.arb!.logs, sliceOf(w, day).byRef[REFS.CRV]!.raw];
    const [crv17, crv18] = [8613295113793570165831n, 7284630091257946238412n];
    // 534305759 is the first block at 2026-12-18T00:00:00Z: day 18's, read once.
    const first = await run(december((_d17, d18) => void d18.logs.push(at(534305759, 0))));
    expect([claims(first, D17), claims(first, D18)]).toEqual([[169, String(crv17)], [8, String(crv18 + 10n ** 18n)]]);
    // One block earlier (23:59:59Z) it is day 17's.
    const last = await run(december((d17) => {
      d17.block_timestamps['534305758'] = Date.parse('2026-12-17T23:59:59Z') / 1000;
      d17.campaigns[`${NEW_MARKET}|2131`] = fxDay('arb-2026-12-18.json').campaigns[`${NEW_MARKET}|2131`]!;
      d17.logs.push(at(534305758, 0));
    }));
    expect([claims(last, D17), claims(last, D18)]).toEqual([[170, String(crv17 + 10n ** 18n)], [7, String(crv18)]]);
  });

  it('prices each claim at its own hour', async () => {
    const hourPrice = (_ref: string, ms: number) => 1 + new Date(ms).getUTCHours();
    const world = december(undefined, { price: hourPrice });
    const s = await run(world);
    const usdc = rawClaims(fxDay('arb-2026-12-17.json')).filter((c) => c.ref === REFS.USDC && c.account !== CONVEX);
    expect(new Set(usdc.map((c) => c.hourMs)).size).toBeGreaterThan(3);
    expect(sliceOf(s, D17).byRef[REFS.USDC]!.usd).toBeCloseTo(usdc.reduce((a, c) => a + (Number(c.amount) / 1e6) * hourPrice('', c.hourMs), 0), 6);
    // Each ref once per day, over that day's 24 hours; an unpriced ref is never asked for.
    expect(world.priceReads.filter((r) => r.ref === REFS.USDC)).toEqual([
      { ref: REFS.USDC, from: '2026-12-17T00:00:00.000Z', to: '2026-12-18T00:00:00.000Z' }, { ref: REFS.USDC, from: '2026-12-18T00:00:00.000Z', to: '2026-12-19T00:00:00.000Z' },
    ]);
    expect(world.priceReads.every((r) => PRICED.has(r.ref))).toBe(true);
  });

  it('zero-veCRV account is excluded and warned', async () => {
    // The voter held nothing at two of its six epochs; its claims of the other four still count.
    const world = only18((d) => {
      d.ve_balances[`${VOTER}|1794441600`] = '0';
      d.ve_balances[`${VOTER}|${EPOCH_17}`] = '0';
    });
    const s = await run(world);
    const claims = rawClaims(fxDay('arb-2026-12-18.json'));
    const crv = claims.filter((c) => c.account === VOTER);
    const out = crv.filter((c) => c.epoch === 1794441600n || c.epoch === EPOCH_17);
    expect(out).toHaveLength(2);
    const usd = (Number(sum(out)) / 1e18) * 0.12855;
    const slice = sliceOf(s, D18);
    expect(slice.nonHolder).toEqual([{ account: VOTER, claims: 2, usd: expect.closeTo(usd, 8), rawByToken: { [REFS.CRV]: String(sum(out)) } }]);
    expect(slice.byRef[REFS.CRV]).toMatchObject({ raw: String(sum(crv) - sum(out)), claims: 4 });
    expect(slice.markets.arb!.counted).toBe(5);
    expect(point(s, D18).value).toBeCloseTo(((Number(sum(crv)) - Number(sum(out))) / 1e18) * 0.12855 + 10.910934 * 0.999522, 6);
    expect(slice.feeUsd).toBeCloseTo((Number(sum(crv, 'fee') - sum(out, 'fee')) / 1e18) * 0.12855 + 0.454622 * 0.999522, 6);
    expect(s.warnings).toEqual([{
      dedupeKey: `event_sum:non_holder_claim:${VOTER}`,
      detail: { account: VOTER, voting_escrow: '0x5f3b5dfeb7b28cdbd7faba78963ee202a494e2a2', days: [{ day: D18, claims: 2, usd: expect.closeTo(usd, 8) }] },
    }]);
    // Each (account, epoch) once, at the epoch's first Ethereum block.
    expect(world.state.filter((c) => c.fn === 'balanceOfAt').map((c) => c.args.join('|')).sort()).toEqual(
      [`${VOTER}|26395134`, `${VOTER}|26445400`, `${VOTER}|26495643`, `${VOTER}|26545882`, `${VOTER}|26596070`, `${VOTER}|26646332`, '0x4ffc5f22770ab6046c8d66dabae3a9cd1e7a03e7|26646332'].sort(),
    );
  });

  it('a zero-veCRV account\'s unpriced claims are kept raw by token, and an unlisted one still warns', async () => {
    const token = '0x00000000000000000000000000000000000000aa';
    const s = await run(only18((d) => {
      d.ve_balances[`${VOTER}|1794441600`] = '0';
      d.ve_balances[`${VOTER}|1795046400`] = '0';
      d.campaigns[`${NEW_MARKET}|2131`]!.rewardToken = token; // both of campaign 2131's claims, by that voter at those epochs
      d.native_tokens[token] = '0x0000000000000000000000000000000000000000';
    }));
    const raw = String(sum(rawClaims(fxDay('arb-2026-12-18.json')).filter((c) => c.id === 2131n)));
    const slice = sliceOf(s, D18);
    expect(slice.nonHolder).toEqual([{ account: VOTER, claims: 2, usd: 0, rawByToken: { [`eip155:42161/${token}`]: raw } }]);
    expect(slice.unpriced).toEqual({}); // only claims that would have counted
    expect(s.warnings!.map((w) => w.dedupeKey)).toEqual([`event_sum:token_unlisted:42161:${token}`, `event_sum:non_holder_claim:${VOTER}`]);
    expect(s.warnings![0]!.detail).toEqual({ chain: ARB, token, ref: null, days: [{ day: D18, raw, claims: 2 }] });
  });

  it('an unlisted token only an excluded account claimed warns and stays out of `unpriced`', async () => {
    // OUSD on 2026-12-17: Convex alone claimed it.
    const params = eventSumParams(D17);
    params.price_refs = params.price_refs.filter((r) => r !== REFS.OUSD);
    const s = await run(december(undefined, { params }));
    const token = Object.entries(fxDay('arb-2026-12-17.json').native_tokens).find(([, native]) => `eip155:1/${native}` === REFS.OUSD)![0];
    expect(s.warnings).toEqual([{ dedupeKey: `event_sum:token_unlisted:42161:${token}`, detail: { chain: ARB, token, ref: REFS.OUSD, days: [{ day: D17, raw: '37732313051358543306', claims: 2 }] } }]);
    expect(sliceOf(s, D17).unpriced[REFS.OUSD]).toBeUndefined();
    expect(sliceOf(s, D17).excluded[CONVEX]!.rawByToken[REFS.OUSD]).toBe('37732313051358543306');
    near(point(s, D17).value, 36_562.11);
  });

  it('without holder_check no account is asked for its veCRV', async () => {
    const { holder_check: _h, ...params } = eventSumParams(D18);
    const world = only18(undefined, { params });
    near(point(await run(world), D18).value, 947.35);
    expect(world.rpcs.get(1)!.stats).toMatchObject({ getBlock: 0, multicallData: 0 });
  });

  it('over-budget claim warns and still counts', async () => {
    const usdc = `${NEW_MARKET}|2224|${EPOCH_17}`;
    const claim = rawClaims(fxDay('arb-2026-12-18.json')).find((c) => c.id === 2224n)!;
    const gross = claim.amount + claim.fee; // 11365556
    const world = (reward: bigint, amount?: bigint) => only18((d) => {
      d.periods[usdc]!.rewardPerPeriod = String(reward);
      if (amount !== undefined) d.logs[6] = claimLog({ contract: NEW_MARKET, id: 2224n, account: claim.account, amount, epoch: EPOCH_17, block: 534418205, logIndex: 2 });
    });
    const s = await run(world(11_000_000n));
    const over = { contract: NEW_MARKET, campaignId: '2224', epoch: String(EPOCH_17), grossRaw: String(gross), rewardPerPeriod: '11000000' };
    expect(sliceOf(s, D18).overBudget).toEqual([over]);
    near(point(s, D18).value, 947.35);
    expect(s.warnings).toEqual([{ dedupeKey: `event_sum:over_budget:2224:${EPOCH_17}`, detail: { campaign_id: '2224', epoch: String(EPOCH_17), days: [{ day: D18, over: [{ chain: ARB, ...over }] }] } }]);
    // Exactly 101% is inside the budget; one raw unit more is not.
    expect((await run(world(10_000_000n, 10_100_000n))).warnings).toBeUndefined();
    expect((await run(world(10_000_000n, 10_100_001n))).warnings).toHaveLength(1);
  });

  it('the budget check sums the net and fee of every account, Convex included', async () => {
    // Base campaign 105 is claimed by Stake DAO and Convex; the budget sits 2% under what the two took.
    const claims = rawClaims(fxDay('base-2026-07-16.json')).filter((c) => c.id === 105n);
    const gross = sum(claims) + sum(claims, 'fee');
    expect(claims.map((c) => c.account)).toContain(CONVEX);
    const key = `${NEW_MARKET}|105|1784160000`;
    const s = await run(july((_arb, base) => void (base.periods[key]!.rewardPerPeriod = String((gross * 100n) / 102n))));
    expect(sliceOf(s, JUL).overBudget).toEqual([{ contract: NEW_MARKET, campaignId: '105', epoch: '1784160000', grossRaw: String(gross), rewardPerPeriod: String((gross * 100n) / 102n) }]);
    near(point(s, JUL).value, 63_741.32 + 2_087.62);
  });

  it('unknown token lists unlisted and warns; known_unpriced lists without a warning', async () => {
    const usd3 = Object.entries(fxDay('arb-2026-12-17.json').native_tokens).find(([, native]) => `eip155:1/${native}` === TAIL.USD3)![0];
    const params = eventSumParams(D17);
    params.known_unpriced = params.known_unpriced.filter((r) => r !== TAIL.USD3);
    // USD3 maps to a ref in neither list; pCRV on day 18 has no Ethereum token at all.
    const s = await run(december((_d17, d18) => {
      d18.campaigns[`${NEW_MARKET}|2131`]!.rewardToken = '0x00000000000000000000000000000000000000aa';
      d18.native_tokens['0x00000000000000000000000000000000000000aa'] = '0x0000000000000000000000000000000000000000';
    }, { params }));
    const unpriced = sliceOf(s, D17).unpriced;
    expect(unpriced).toEqual(Object.fromEntries(
      Object.entries(fxDay('arb-2026-12-17.json').expected.by_eth_ref).filter(([r]) => !PRICED.has(r)).map(([r, v]) => [r, { raw: v.net_raw, claims: v.claims, known: r !== TAIL.USD3 }]),
    ));
    expect(Object.keys(unpriced)).toHaveLength(6);
    near(point(s, D17).value, 36_562.11);
    const lost = sum(rawClaims(fxDay('arb-2026-12-18.json')).filter((c) => c.id === 2131n));
    expect(sliceOf(s, D18).unpriced).toEqual({ 'eip155:42161/0x00000000000000000000000000000000000000aa': { raw: String(lost), claims: 2, known: false } });
    expect(sliceOf(s, D18).byRef[REFS.CRV]).toMatchObject({ raw: String(7284630091257946238412n - lost), claims: 4 });
    expect(s.warnings).toEqual([
      { dedupeKey: `event_sum:token_unlisted:42161:${usd3}`, detail: { chain: ARB, token: usd3, ref: TAIL.USD3, days: [{ day: D17, raw: '2013190640', claims: 1 }] } },
      { dedupeKey: 'event_sum:token_unlisted:42161:0x00000000000000000000000000000000000000aa', detail: { chain: ARB, token: '0x00000000000000000000000000000000000000aa', ref: null, days: [{ day: D18, raw: String(lost), claims: 2 }] } },
    ]);
  });

  describe('a day that cannot be read in full', () => {
    /** Day 17 is written, day 18 is not; the detail and the one warning say why. */
    const fails18 = async (world: VoteWorld, why: RegExp) => {
      const s = await run(world);
      expect(days(s)).toEqual([D17]);
      near(point(s, D17).value, 36_562.11);
      expect(s.detail).toMatch(/days 2026-12-17 \(1\); remaining_missing: 0; failed, not written: 2026-12-18: /);
      expect(s.detail).toMatch(why);
      expect(s.warnings).toEqual([{ dedupeKey: 'event_sum:day_failed', detail: { days: [{ day: D18, reason: expect.stringMatching(why) }] } }]);
    };

    it('the day_failed warning gives the reason of every failed day, past the detail\'s five', async () => {
      const world = only18(undefined, { params: eventSumParams() });
      const bad = range('2026-12-09', 7);
      const rpc = world.rpcs.get(ARB)!;
      const { getLogs } = rpc;
      rpc.getLogs = async (q) => {
        const day = new Date(rpc.timestampOf(q.fromBlock) * 1000).toISOString().slice(0, 10);
        if (bad.includes(day)) throw new Error(`logs of ${day} refused`);
        return getLogs!(q);
      };
      const s = await run(world, world.ctx({ backfillDays: 10, explicitBackfill: true }));
      expect(days(s)).toEqual(['2026-12-16', D17, D18]);
      expect(s.warnings).toEqual([{ dedupeKey: 'event_sum:day_failed', detail: { days: bad.map((day) => ({ day, reason: `market arb (chain 42161): logs of ${day} refused` })) } }]);
      expect(s.detail).toMatch(/logs of 2026-12-13 refused; and 2 more days: 2026-12-14, 2026-12-15$/);
    });

    it.each([[ARB, /market arb \(chain 42161\): head read failed/], [1, /holder check \(chain 1\): head read failed/]])('one failed head read on chain %i fails only its own day', async (chain, why) => {
      const world = december();
      const rpc = world.rpcs.get(chain)!;
      const { latestBlock } = rpc;
      let failures = 1;
      rpc.latestBlock = async () => {
        if (failures-- > 0) throw new Error('head read failed');
        return latestBlock();
      };
      const s = await run(world);
      expect(days(s)).toEqual([D18]);
      near(point(s, D18).value, 947.35);
      expect(s.warnings).toEqual([{ dedupeKey: 'event_sum:day_failed', detail: { days: [{ day: D17, reason: expect.stringMatching(why) }] } }]);
    });

    it('missing price hour fails only its day', async () => {
      await fails18(december(undefined, { noPrice: (ref, ms) => ref === REFS.CRV && ms === Date.parse('2026-12-18T08:00:00Z') }), new RegExp(`${REFS.CRV}.*2026-12-18T08:00:00.000Z`));
      // An hour without a claim may have no price.
      expect(days(await run(december(undefined, { noPrice: (ref, ms) => ref === REFS.CRV && ms === Date.parse('2026-12-18T09:00:00Z') })))).toEqual([D17, D18]);
    });

    it('a missing price hour of an excluded or non-holder claim fails the day too', async () => {
      // OUSD on 2026-12-17: only Convex claimed it.
      const ousd = rawClaims(fxDay('arb-2026-12-17.json')).filter((c) => c.ref === REFS.OUSD);
      expect(ousd.every((c) => c.account === CONVEX)).toBe(true);
      const s = await run(december(undefined, { noPrice: (ref, ms) => ref === REFS.OUSD && ms === ousd[0]!.hourMs }));
      expect(days(s)).toEqual([D18]);
      expect(s.detail).toMatch(new RegExp(`2026-12-17: .*${REFS.OUSD}`));
      const zero = only18((d) => void (d.ve_balances[`0x4ffc5f22770ab6046c8d66dabae3a9cd1e7a03e7|${EPOCH_17}`] = '0'), { noPrice: (ref) => ref === REFS.USDC });
      await expect(run(zero)).rejects.toThrow(new RegExp(`2026-12-18: .*${REFS.USDC}`));
    });

    it('one market failing fails the day', async () => {
      const params = eventSumParams(D17, [ARB, BASE]);
      params.markets[1]!.since = D18;
      const world = december(undefined, { params });
      const rpcFor = (chain: number) => {
        if (chain === BASE) throw new OrionError('no_rpc_url', 'ORION_BASE_RPC_URL is not set: chain 8453 has no keyless default');
        return world.rpcs.get(chain)!;
      };
      const s = await run(world, world.ctx({ rpcFor }));
      expect(days(s)).toEqual([D17]);
      expect(s.detail).toMatch(/2026-12-18: market base \(chain 8453\): ORION_BASE_RPC_URL is not set/);
      // Every day failing fails the read.
      const both = december(undefined, { params: eventSumParams(D17, [ARB, BASE]) });
      await expect(run(both, both.ctx({ rpcFor }))).rejects.toThrow(/no day could be read in full: 2026-12-17: market base .*; 2026-12-18: market base .*ORION_BASE_RPC_URL/);
    });

    it('decode failure fails the day', async () => {
      await fails18(december((_d17, d18) => void (d18.logs[3]!.data = d18.logs[3]!.data.slice(0, -64))), /chain 42161.*0x8c2c5a295450ddff4cb360ca73fccc12243d14d9 block 534416660 log 17: 64 data bytes/);
    });

    it.each([
      ['campaignCount', new RegExp(`chain 42161.*${OLD_MARKET} campaignCount\\(\\) .*block 534615588`)],
      ['getCampaign', /chain 42161.*0x8c2c5a295450ddff4cb360ca73fccc12243d14d9 getCampaign\(2131\) .*block 534615588/],
      ['getPeriodPerCampaign', /chain 42161.*getPeriodPerCampaign\(2131, 1794441600\) .*block 534615588/],
      ['nativeTokens', /chain 42161.*nativeTokens/],
      ['balanceOfAt', new RegExp(`chain 1.*balanceOfAt\\(${VOTER}, 26395134\\)`)],
    ])('a reverted %s fails the day, never read as zero', async (fn, why) => {
      const revert: WorldOptions['revert'] = (c) => c.fn === fn && (fn === 'campaignCount' ? c.address === OLD_MARKET : true);
      await expect(run(only18(undefined, { revert }))).rejects.toThrow(why);
    });

    it('a campaign that reverted is read again for the next day', async () => {
      // 2224 is claimed on both days; its first read reverts.
      let reverts = 1;
      const s = await run(december(undefined, { revert: (c) => c.fn === 'getCampaign' && c.args[0] === '2224' && reverts-- > 0 }));
      expect(days(s)).toEqual([D18]);
      near(point(s, D18).value, 947.35);
    });

    it('a long run of failed days names each day and the first reasons', async () => {
      const world = only18(undefined, { params: eventSumParams() });
      const ctx = world.ctx({ backfillDays: 10, explicitBackfill: true, chainHourPrices: async () => new Map() });
      const rpcFor = () => { throw new Error('rpc down'); };
      await expect(run(world, { ...ctx, rpcFor })).rejects.toThrow(/2026-12-09: .*rpc down.*2026-12-13: .*rpc down; and 5 more days: 2026-12-14, 2026-12-15, 2026-12-16, 2026-12-17, 2026-12-18$/);
    });
  });

  it('a day without claims is 0 only when every contract answers', async () => {
    const empty = (over: Partial<WorldOptions> = {}) => only18((d) => void (d.logs = []), over);
    const world = empty();
    const s = await run(world);
    const slice = { markets: { arb: { blocks: ['534305759', '534615589'], logs: 0, counted: 0 } }, byRef: {}, excluded: {}, nonHolder: [], unpriced: {}, feeUsd: 0, overBudget: [] };
    expect(s.points).toEqual([{ day: D18, value: 0, slice, coverage: slice }]);
    expect(world.state.map((c) => [c.fn, c.address, c.block])).toEqual([['campaignCount', NEW_MARKET, 534615588n], ['campaignCount', OLD_MARKET, 534615588n]]);
    expect(toFunctionSelector(parseAbi(['function campaignCount() view returns (uint256)'])[0])).toBe('0x7274e30d');
    await expect(run(empty({ revert: (c) => c.address === NEW_MARKET }))).rejects.toThrow(new RegExp(`${NEW_MARKET} campaignCount`));
  });

  it('market since skips earlier days', async () => {
    const params = eventSumParams(D17, [ARB, BASE]);
    params.markets[1]!.since = D18;
    const world = december(undefined, { params });
    const s = await run(world);
    // No day before every market's since is planned (the revision days would add 12-16).
    expect(days(s)).toEqual([D17, D18]);
    expect(Object.keys(sliceOf(s, D17).markets)).toEqual(['arb']);
    expect(Object.keys(sliceOf(s, D18).markets)).toEqual(['arb', 'base']);
    expect(sliceOf(s, D18).markets.base).toMatchObject({ logs: 0, counted: 0 });
    expect(world.state.filter((c) => c.chain === BASE)).toHaveLength(1);
    expect(s.detail).toContain('chains 42161+8453,');
  });

  it('a market without since leaves every day to the window', async () => {
    const params = eventSumParams(D18, [ARB, BASE]);
    delete params.markets[1]!.since;
    const s = await run(only18(undefined, { params }));
    expect(days(s)).toEqual(range('2026-09-20', 7));
    expect(Object.keys(sliceOf(s, '2026-09-20').markets)).toEqual(['base']);
  });

  it('explicit backfill lifts max_scan_days', async () => {
    const params = { ...eventSumParams(), max_scan_days: 5 };
    const world = only18(undefined, { params });
    const s = await run(world, world.ctx({ backfillDays: 190, explicitBackfill: true }));
    expect(days(s)).toEqual(range('2026-06-12', 190));
    expect(s.detail).toContain('remaining_missing: 0');
    near(point(s, D18).value, 947.35);
    // A first run's default window is not an explicit backfill.
    const first = await run(world, world.ctx({ backfillDays: 190, explicitBackfill: false }));
    expect(days(first)).toEqual(range('2026-06-12', 5));
    expect(first.detail).toContain('remaining_missing: 185');
  });

  it('routine run reads 3 revision days plus missing up to 7', async () => {
    const world = only18(undefined, { params: eventSumParams() });
    const window = range('2026-09-20', 90); // today - 90 .. yesterday
    const stored = (missing: string[]) => window.filter((d) => !missing.includes(d));
    expect(days(await run(world, world.ctx({ stored: window })))).toEqual(['2026-12-16', D17, D18]);
    expect(days(await run(world, world.ctx({ stored: stored(['2026-11-01', '2026-11-10']) })))).toEqual(['2026-11-01', '2026-11-10', '2026-12-16', D17, D18]);
    const many = await run(world, world.ctx({ stored: stored(range('2026-11-01', 9)) }));
    expect(days(many)).toEqual(range('2026-11-01', 7));
    expect(many.detail).toContain('remaining_missing: 2');
  });

  it('reads logs in log_range chunks, and each campaign, token and claim block once per run', async () => {
    const params = eventSumParams(D17);
    params.markets[0]!.log_range = 100_000;
    const world = december(undefined, { params });
    const rpc = world.rpcs.get(ARB)!;
    const { getBlock } = rpc;
    const blocks: bigint[] = [];
    rpc.getBlock = (n) => {
      blocks.push(n);
      return getBlock(n);
    };
    near(point(await run(world), D17).value, 36_562.11);
    for (const b of ['arb-2026-12-17.json', 'arb-2026-12-18.json'].flatMap((f) => Object.keys(fxDay(f as FxFile).block_timestamps))) expect(blocks.filter((n) => n === BigInt(b)), b).toHaveLength(1);
    expect(world.logQueries.slice(0, 4).map((q) => [q.fromBlock, q.toBlock])).toEqual([[533991688n, 534091687n], [534091688n, 534191687n], [534191688n, 534291687n], [534291688n, 534305758n]]);
    expect(world.logQueries.every((q) => q.address.join() === [NEW_MARKET, OLD_MARKET].join())).toBe(true);
    expect(world.logQueries).toHaveLength(4 + 4); // 314,071 and 309,830 blocks
    const asked = (fn: string) => world.state.filter((c) => c.fn === fn).map((c) => c.args.join());
    const tokens = asked('nativeTokens');
    expect(new Set(tokens).size).toBe(tokens.length);
    expect(tokens).toContain(PCRV);
    const campaigns = asked('getCampaign');
    expect(new Set(campaigns).size).toBe(campaigns.length);
    expect(campaigns).toContain('2224'); // claimed on both days
  });

  it('refuses bad params, an unpriced price_ref, and a run without rpcFor or prices', async () => {
    const world = only18();
    const bad = { ...eventSumParams(D18), price_ref: REFS.CRV };
    await expect(getAdapter(NAME).run(world.ctx(), bad)).rejects.toThrow(/params: .*price_ref/);
    await expect(run(world, world.ctx({ prices: new Map() }))).rejects.toThrow(`${REFS.CRV} has no entry in prices.yaml`);
    await expect(run(world, world.ctx({ rpcFor: undefined }))).rejects.toThrow(/rpcFor/);
    await expect(run(world, world.ctx({ chainHourPrices: undefined }))).rejects.toThrow(/stored chain prices/);
  });

  it('is registered on the log_scan rung with one rpc endpoint per market chain and Ethereum', () => {
    const def = getAdapter(NAME);
    expect(ADAPTER_SOURCE_TYPES[NAME]).toBe('log_scan');
    expect(def.needsRpc).toBe(false); // reads through ctx.rpcFor, never the asset's ctx.rpc
    for (const key of Object.keys(eventSumParams())) expect(def.paramsDoc).toContain(`\`${key}\``);
    expect(def.paramsDoc).toContain('`max_scan_days`');
    expect(def.validateParams!({ ...eventSumParams(), markets: [] })).toEqual([expect.stringMatching(/^markets: /)]);
    expect(ADAPTER_ENDPOINTS[NAME]!(eventSumParams(D17, [ARB, BASE]), undefined as never)).toEqual([
      { kind: 'rpc', chainId: 42161, env: 'ORION_ARB_RPC_URL' }, { kind: 'rpc', chainId: 8453, env: 'ORION_BASE_RPC_URL' }, { kind: 'rpc', chainId: 1, env: 'ORION_ETH_RPC_URL' },
    ]);
    // Two markets on one chain are one endpoint.
    const [arb] = eventSumParams().markets;
    expect(ADAPTER_ENDPOINTS[NAME]!({ ...eventSumParams(), markets: [arb, { ...arb, id: 'b' }] }, undefined as never)).toHaveLength(2);
  });
});

/** Through fetchAsset and the series writer (Postgres test DB): what a stored row carries, and which anomalies are raised. */
describe('chain.event_sum in a fetch', () => {
  const testDb = useTestDb();
  const FIXTURE = readFileSync(join(import.meta.dirname, '..', 'fixtures', 'hype.yaml'), 'utf8');
  const LINE = 'source: { type: defillama, slug: hyperliquid, data_type: dailyHoldersRevenue }';
  const FLOW = 'flow_usd.buyback';
  const fetchWith = async (world: VoteWorld, db: Db) => {
    if (!FIXTURE.includes(LINE)) throw new Error('the fixture no longer has the line this test edits');
    const loaded = parseAssetYaml(FIXTURE.replace(LINE, `source: { type: adapter, name: ${NAME}, params: ${JSON.stringify(world.params)} }`), world.prices);
    const env = { ORION_ETH_RPC_URL: 'http://eth.test', ORION_ARB_RPC_URL: 'http://arb.test' };
    const h = harness(db, { loaded: { ...loaded, prices: world.prices }, now: new Date('2026-12-19T03:00:00.000Z'), env, price: world.price });
    h.deps.rpcFactory = (_url, chainId) => world.rpcs.get(chainId)!;
    const r = await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    return { r, source: r.sources.find((x) => x.sourceId === `adapter:${NAME}`)! };
  };

  it('a stored row carries the day\'s breakdown in its coverage', async () => {
    const db = testDb();
    const { source } = await fetchWith(december(), db);
    expect(source).toMatchObject({ status: 'ok', metricsWritten: [FLOW], conflicts: [] });
    const rows = await listActiveProvenance(db, 'hype', [FLOW]);
    expect(rows.map((r) => r.observedAt)).toEqual(['2026-12-18T00:00:00.000Z', '2026-12-19T00:00:00.000Z']);
    const s = await run(december());
    expect(rows.map((r) => r.coverage)).toEqual(s.points.map((p) => p.slice));
    const stored = rows[0]!.coverage as unknown as EventSumSlice;
    expect(stored.byRef[REFS.USDC]).toEqual({ raw: '19655543467', usd: expect.closeTo(19_655.543467 * 0.999562, 6), claims: 47 });
    expect(stored.excluded[CONVEX]).toMatchObject({ reason: 'Convex VoterProxy', claims: 47, rawByToken: { [REFS.USDC]: '24903379250' } });
    expect(stored.unpriced[TAIL.USD3]).toEqual({ raw: '2013190640', claims: 1, known: true });
    near(stored.feeUsd, 1_523.42);
  });

  it('a failed day raises its anomaly though every good day is unchanged', async () => {
    const db = testDb();
    expect((await fetchWith(december(), db)).r.anomalies).toEqual([]);
    const second = await fetchWith(december(undefined, { revert: (c) => c.fn === 'getPeriodPerCampaign' && c.block === 534615588n }), db);
    expect(second.source).toMatchObject({ status: 'ok', metricsWritten: [] });
    const anomalies = await listAnomalies(db, { assetId: 'hype' });
    expect(anomalies.map((a) => [a.kind, a.severity, a.metricKey, a.dedupeKey, a.detail])).toEqual([
      ['cross_check_mismatch', 'advisory', FLOW, 'event_sum:day_failed', { days: [{ day: D18, reason: expect.stringMatching(/getPeriodPerCampaign\(2131, 1794441600\) reverted/) }] }],
    ]);
  });
});
