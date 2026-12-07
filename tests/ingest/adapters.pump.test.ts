import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adapterNames, getAdapter } from '../../src/ingest/adapters/registry.js';
import {
  decodeAmmGlobalConfig,
  decodeBuybackVault,
  decodeGlobal,
  lamportBalances,
  parseClaimEvents,
  SOL_MINT,
  sweepBuybackAmounts,
  USDC_MINT,
} from '../../src/ingest/solana/pumpDecode.js';
import type { SourceValue } from '../../src/ingest/types.js';
import { loadPrices } from '../../src/prices/config.js';
import { chainOfSource } from '../../src/provenance/locator.js';
import { ADAPTER_ORIGINS } from '../../src/provenance/origin.js';
import { ADAPTER_SOURCE_TYPES } from '../../src/report/sourceTypes.js';
import type { FakeHttp } from '../helpers/fakeHttp.js';
import {
  accountsRead, B, b58decode, BUYBACK_WALLET, Chain, CLAIMS, clone, curveChain, curveRun, HEAD, METRIC, PARAMS, pumpBase, ROOT, snapData, snapTotal, SOL, SOL_REF,
  SWEEP_TX, SWEEPER, sweepEventLog, tx, txOf, vaultData, VAULT_NAMES, VAULTS, type CurveWorld, type RunOpts,
} from '../helpers/pumpChain.js';

// Real chain data (tests/fixtures/pump/README.md, read through tests/helpers/pumpChain.ts): Global, GlobalConfig and the
// 8 BuybackVaults at slot 478704853, a SweepBuyback by 4zmJQ6, and ClaimProtocolFees transactions with their events.

// ---- decoders ----------------------------------------------------------------------------------------------------------

describe('pump decoders (real accounts, slot 478704853)', () => {
  it('decodes Global: 8 vaults, buyback 5000', () => {
    const g = decodeGlobal(snapData('pump_global'));
    expect(g.buybackBps).toBe(5000);
    expect(g.buybackFeeRecipients).toEqual(VAULTS);
    expect(g.feeRecipients).toHaveLength(8);
    expect(g.feeRecipients[0]).toBe('2aSWZ3QXsNLVVBr1UB1HxSw7sqMRR2pv2qa5ohsTi5Gp');
    expect(g.reservedFeeRecipients).toHaveLength(8);
    expect(new Set([...g.feeRecipients, ...g.reservedFeeRecipients, ...g.buybackFeeRecipients]).size).toBe(24);
  });

  it('decodes PumpSwap GlobalConfig: the 8 protocol fee recipients the claims name, buyback 5000', () => {
    const c = decodeAmmGlobalConfig(snapData('amm_global_config'));
    expect(c.buybackBps).toBe(5000);
    expect(c.protocolFeeRecipients).toHaveLength(8);
    expect(new Set(c.protocolFeeRecipients).size).toBe(8);
    // Every claim event's recipient is one of them (the event's index is not their position in GlobalConfig).
    for (const events of Object.values(CLAIMS)) for (const e of events) expect(c.protocolFeeRecipients).toContain(e.recipient);
  });

  it('decodes a vault: total_claimed 241605966487634', () => {
    // The brief's 240592492177975 was an earlier snapshot; this is buyback_vault_1 in accounts/snapshot.json.
    const v = decodeBuybackVault(snapData('buyback_vault_1'));
    expect(v.totalClaimed).toBe(241_605_966_487_634n);
    expect(v.totalClaimedToken1).toBe(108_691_489_876_416n);
    expect(v.totalClaimedToken2).toBe(787_362_260_203_529n);
    expect(v.authority).toBe(SWEEPER);
    for (const n of VAULT_NAMES) expect(decodeBuybackVault(snapData(n)).authority).toBe(SWEEPER);
  });

  it('an unknown discriminator or a wrong length fails by name, never zero', () => {
    const bad = snapData('buyback_vault_3');
    bad[0] ^= 0xff;
    expect(() => decodeBuybackVault(bad, 'buyback_vault_3')).toThrow(/buyback_vault_3: discriminator 66a64790b3bd89fb is not 99a64790b3bd89fb/);
    expect(() => decodeBuybackVault(snapData('buyback_vault_1').subarray(0, 207), 'buyback_vault_1')).toThrow(/buyback_vault_1: 207 bytes, not 208/);
    expect(() => decodeBuybackVault(Buffer.alloc(0))).toThrow(/discriminator \(none\)/);
    expect(() => decodeGlobal(snapData('amm_global_config'))).toThrow(/pump Global: discriminator 95089ccaa0fcb0d9 is not a7e8e8b1c86c727f/);
    expect(() => decodeGlobal(snapData('pump_global').subarray(0, 1000))).toThrow(/pump Global: 1000 bytes, too short/);
    expect(() => decodeAmmGlobalConfig(snapData('pump_global'))).toThrow(/PumpSwap GlobalConfig: discriminator/);
    const zeroBps = snapData('pump_global');
    zeroBps.writeBigUInt64LE(0n, 997);
    expect(() => decodeGlobal(zeroBps)).toThrow(/buyback_basis_points 0 is not in 1\.\.10000/);
  });
});

describe('ClaimProtocolFees events (parseClaimEvents)', () => {
  it('parses every claim fixture to its expected events', () => {
    for (const [name, want] of Object.entries(CLAIMS)) {
      const got = parseClaimEvents(tx(name));
      expect(got.map((e) => ({ idx: e.recipientIndex, recipient: e.recipient, mint: e.mint, amount: e.amount })), name).toEqual(
        want.map((e) => ({ idx: e.idx, recipient: e.recipient, mint: e.mint, amount: BigInt(e.amount) })),
      );
      want.forEach((e, i) => e.dest !== undefined && expect(got[i]!.destination, name).toBe(e.dest));
    }
  });

  it('parses tx 5E87J2: 8 claims to C1oVom, matching its token balance changes by mint', () => {
    const t = tx('claim_5E87J2');
    const events = parseClaimEvents(t);
    expect(events).toHaveLength(8);
    for (const e of events) expect(e.recipientIndex).toBeGreaterThanOrEqual(1), expect(e.recipientIndex).toBeLessThanOrEqual(8);
    const C1 = 'C1oVomP6h1TbAyP9KETVFFhgVYXw2KrUsnLvwDQSC5r9';
    expect(new Set(events.map((e) => e.destination))).toEqual(new Set([C1]));
    const delta = new Map<string, bigint>();
    const meta = t.meta!;
    for (const b of meta.postTokenBalances ?? []) if (b.owner === C1) delta.set(b.mint, (delta.get(b.mint) ?? 0n) + BigInt(b.uiTokenAmount.amount));
    for (const b of meta.preTokenBalances ?? []) if (b.owner === C1) delta.set(b.mint, (delta.get(b.mint) ?? 0n) - BigInt(b.uiTokenAmount.amount));
    for (const mint of [SOL_MINT, USDC_MINT]) {
      const claimed = events.filter((e) => e.mint === mint).reduce((s, e) => s + e.amount, 0n);
      expect(claimed, mint).toBeGreaterThan(0n);
      expect(claimed, mint).toBe(delta.get(mint));
    }
  });

  it('a 120-byte event with the claim discriminator throws; a failed tx claims nothing; a truncated log fails', () => {
    const t = clone(tx('claim_wsol_usdc_1'));
    const logs = t.meta!.logMessages!;
    const i = logs.findIndex((l) => l.startsWith('Program data: g6PRcHuFae'));
    expect(i).toBeGreaterThanOrEqual(0);
    logs[i] = `Program data: ${Buffer.from(logs[i]!.slice(14), 'base64').subarray(0, 120).toString('base64')}`;
    expect(() => parseClaimEvents(t)).toThrow(/a ClaimProtocolFees event of 120 bytes, not 121/);
    const failed = clone(tx('claim_wsol_usdc_1'));
    failed.meta!.err = { InstructionError: [0, { Custom: 1 }] };
    expect(parseClaimEvents(failed)).toEqual([]);
    const cut = clone(tx('claim_wsol_usdc_1'));
    cut.meta!.logMessages!.push('Log truncated');
    expect(() => parseClaimEvents(cut)).toThrow(/its logs are truncated/);
    const notB64 = clone(tx('claim_wsol_usdc_1'));
    notB64.meta!.logMessages![i] = 'Program data: g6PR!!';
    expect(() => parseClaimEvents(notB64)).toThrow(/not base64/);
  });
});

describe('SweepBuyback (sweepBuybackAmounts)', () => {
  it('a sweep tx moves lamports out of a vault and its events account for each', () => {
    const m = sweepBuybackAmounts(SWEEP_TX);
    expect([...m]).toEqual([
      [VAULTS[0], 14_978_852n],
      [VAULTS[1], 5_031_615n],
      [VAULTS[2], 0n],
      [VAULTS[7], 1_309_956n],
    ]);
    // Everything swept reached the buyback wallet.
    const b = lamportBalances(SWEEP_TX).get(BUYBACK_WALLET)!;
    expect(b.post - b.pre).toBe([...m.values()].reduce((s, x) => s + x, 0n));
  });

  it('fails when a vault lost other than its events say, or the balance lists do not match the keys', () => {
    const t = clone(SWEEP_TX);
    const keys = [...t.transaction.message.accountKeys.map((k) => (typeof k === 'string' ? k : k.pubkey)), ...t.meta!.loadedAddresses!.writable];
    t.meta!.postBalances[keys.indexOf(VAULTS[0]!)] -= 1;
    expect(() => sweepBuybackAmounts(t)).toThrow(new RegExp(`vault ${VAULTS[0]} lost 14978853 lamports, its SweepBuyback events say 14978852`));
    const short = clone(SWEEP_TX);
    short.meta!.preBalances.pop();
    expect(() => sweepBuybackAmounts(short)).toThrow(/pre\/postBalances do not hold one lamport balance per account key \(18\)/);
    const failed = clone(SWEEP_TX);
    failed.meta!.err = { InstructionError: [3, { Custom: 6000 }] };
    expect(sweepBuybackAmounts(failed).size).toBe(0);
    const noMeta = clone(SWEEP_TX);
    noMeta.meta = null;
    expect(() => sweepBuybackAmounts(noMeta)).toThrow(/5ktJ6CeM\w+: no meta/);
  });
});

// ---- the adapter ----------------------------------------------------------------------------------------------------

const run = (chain: Chain, o: RunOpts = {}) => {
  const r = curveRun(chain, o);
  return { ...r, result: settle(r.result) };
};

/**
 * The adapter's reader keeps to 8 requests a second on the real clock (setTimeout, Date.now): under fake timers this
 * advances the clock until the run settles, so no test waits in real time.
 */
async function settle<T>(p: Promise<T>): Promise<T> {
  let done = false;
  p.then(() => (done = true), () => (done = true));
  for (let i = 0; i < 100_000 && !done; i++) await vi.advanceTimersByTimeAsync(250);
  return p;
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});
type Series = Extract<SourceValue, { kind: 'daily_series' }>;
const methodsOf = (h: FakeHttp) => h.calls.map((c) => (c.body as { method: string }).method);

/** Day 12-06: 10 SOL in the vaults at B(12-06), 435.6 at B(12-07), 3,000 swept in between: 3,425.6 SOL of inflow. */
const DAY6_WORLD: CurveWorld = {
  lamports: { '2026-12-06': 1.25 * SOL, '2026-12-07': 54.45 * SOL },
  sweeps: [
    { slot: B('2026-12-06') - 5, vaults: [[0, 77 * SOL]] }, // day 12-05: not counted
    { slot: B('2026-12-06'), pos: 2, vaults: [[4, 11 * SOL]] }, // the 12-06 boundary block: day 12-06
    { slot: B('2026-12-06') + 100, vaults: [[0, 1000 * SOL], [1, 500 * SOL]] },
    { slot: B('2026-12-06') + 5000, vaults: [[2, 1489 * SOL]] },
    { slot: B('2026-12-07'), pos: 2, vaults: [[3, 99 * SOL]] }, // the 12-07 boundary block: day 12-07, not counted
  ],
};

describe('pump.curve_fees_daily', () => {
  it('is registered on the contract_state rung, its rows onchain, and reads no EVM chain', () => {
    expect(adapterNames()).toContain('pump.curve_fees_daily');
    expect(ADAPTER_SOURCE_TYPES['pump.curve_fees_daily']).toBe('contract_state');
    expect(ADAPTER_ORIGINS['pump.curve_fees_daily']).toBe('onchain');
    expect(getAdapter('pump.curve_fees_daily').needsRpc).toBe(false);
    expect(chainOfSource(pumpBase, { type: 'adapter', name: 'pump.curve_fees_daily', params: PARAMS })).toBe('solana:mainnet');
  });

  it('curve fee = vault inflow × 10000/bps', async () => {
    // S(B0) = 10 SOL, S(B1) = 3,435.6 SOL (435.6 in the vaults + 3,000 swept), bps 5000 → 6,851.2 SOL; × 56.2869 USD.
    const { result, storedAsked, priceAsked, http } = run(curveChain(DAY6_WORLD), { stored: ['2026-12-04', '2026-12-05'] });
    const v = (await result) as Series;
    expect(v.kind).toBe('daily_series');
    expect(v.points).toHaveLength(1);
    const p = v.points[0]!;
    expect(p.day).toBe('2026-12-06');
    expect(p.amount).toBeCloseTo(6851.2, 9);
    expect(p.value).toBeCloseTo(6851.2 * 56.2869, 6);
    expect(p.value).toBeCloseTo(385_632.8, 0); // the brief's "$385,630.0", unrounded
    expect(p.slice).toEqual({
      basis: 'sweeper_scan', vault_inflow_lamports: 3425.6 * SOL, sweep_lamports: 3000 * SOL, balance_change_lamports: 425.6 * SOL, sweeps: 3,
      buyback_bps: 5000, boundary_slots: [B('2026-12-06'), B('2026-12-07')],
    });
    expect(v.token).toEqual({ tokenRef: SOL_REF, symbol: 'SOL', decimals: 9, coingeckoId: null });
    expect(storedAsked).toEqual([METRIC]);
    expect(priceAsked).toEqual([{ ref: SOL_REF, fromMs: Date.parse('2026-12-06T00:00:00Z'), toMs: Date.parse('2026-12-07T00:00:00Z') }]);
    expect(v.detail).toMatch(/2026-12-06/);
    expect(v.detail).toMatch(/buyback_basis_points 5000/);
    expect(v.detail).not.toContain('SECRETKEY');
    // Never a failed tx or one in the boundary block read as a balance; never more than one reader's pace.
    const asked = http.calls.filter((c) => (c.body as { method: string }).method === 'getTransaction').map((c) => (c.body as { params: [string] }).params[0]);
    expect(asked.filter((s) => s.startsWith('fail_') || s.startsWith('in_'))).toEqual([]);
    expect(asked).not.toContain('failed_sweep');
  });

  it('bps read on chain: 4000 → × 2.5', async () => {
    const { result } = run(curveChain(DAY6_WORLD, { bps: 4000 }), { stored: ['2026-12-04', '2026-12-05'] });
    const p = ((await result) as Series).points[0]!;
    expect(p.amount).toBeCloseTo(3425.6 * 2.5, 9);
    expect(p.slice).toMatchObject({ buyback_bps: 4000, vault_inflow_lamports: 3425.6 * SOL });
  });

  it('a vault list that differs from config fails by name', async () => {
    const other = 'Fso3Ggq2Um1pQT6Uzq8wDicgRh62vANYZUT8uqJd2fXh';
    const { result, http } = run(curveChain(DAY6_WORLD), { stored: ['2026-12-04', '2026-12-05'], contracts: { buyback_vault_8: other } });
    await expect(result).rejects.toThrow(/pump: Global buyback_fee_recipients differ from config \(rotation\?\)/);
    await expect(result).rejects.toThrow(new RegExp(`buyback_vault_8: config ${other}, Global ${VAULTS[7]}`));
    expect(methodsOf(http)).toEqual(['getMultipleAccounts']);
  });

  it('an unknown vault discriminator fails, never zero', async () => {
    const c = curveChain(DAY6_WORLD);
    const bad = (i: number) => {
      const d = vaultData(i);
      if (i === 2) d.writeUInt8(0, 0);
      return d;
    };
    c.reads = [accountsRead(HEAD - 300, { vault: bad })];
    await expect(run(c, { stored: ['2026-12-04', '2026-12-05'] }).result).rejects.toThrow(new RegExp(`buyback_vault_3 ${VAULTS[2]}: discriminator 00a64790b3bd89fb is not 99a64790b3bd89fb`));
    c.reads = [accountsRead(HEAD - 300, { vault: (i) => (i === 5 ? null : vaultData(i)) })];
    await expect(run(c, { stored: ['2026-12-04', '2026-12-05'] }).result).rejects.toThrow(new RegExp(`buyback_vault_6 ${VAULTS[5]}: no account`));
  });

  it('routine run: computes the window days the metric does not hold, and yesterday always (R4, R10)', async () => {
    const c = curveChain({ lamports: { '2026-12-05': 2 * SOL, '2026-12-06': 3 * SOL, '2026-12-07': 3 * SOL } });
    const { result } = run(c, { stored: ['2026-12-04', '2026-12-06'] });
    const v = (await result) as Series;
    expect(v.points.map((p) => p.day)).toEqual(['2026-12-05', '2026-12-06']);
    expect(v.points[0]!.amount).toBeCloseTo(8 * 1 * 2, 9); // 8 vaults × 1 SOL more, no sweep: 8 SOL × 10000/5000
    expect(v.points[1]!.amount).toBe(0); // yesterday re-read although stored: no change, no sweep
    expect(v.detail).toMatch(/already stored: 2026-12-04;/);
  });

  it('every window day stored: yesterday alone is recomputed, so the series is never empty (R10)', async () => {
    const all = run(curveChain(DAY6_WORLD), { stored: ['2026-12-04', '2026-12-05', '2026-12-06'] });
    const v = (await all.result) as Series;
    expect(v.points.map((p) => p.day)).toEqual(['2026-12-06']);
    expect(v.points[0]!.amount).toBeCloseTo(6851.2, 9);
    expect(v.detail).toMatch(/already stored: 2026-12-04, 2026-12-05;/);
    expect(all.priceAsked).toEqual([{ ref: SOL_REF, fromMs: Date.parse('2026-12-06T00:00:00Z'), toMs: Date.parse('2026-12-07T00:00:00Z') }]);
  });

  it('a backfill skips stored days and computes the rest of its window, plus yesterday (R4, R10, decision 3)', async () => {
    // --backfill-days 5: 12-02 .. 12-06; four stored, so 12-03 and yesterday are read.
    const c = curveChain({ lamports: { '2026-12-03': 1 * SOL, '2026-12-04': 1.5 * SOL, '2026-12-06': 2 * SOL, '2026-12-07': 2 * SOL } });
    const { result, priceAsked } = run(c, { stored: ['2026-12-02', '2026-12-04', '2026-12-05', '2026-12-06'], backfillDays: 5 });
    const v = (await result) as Series;
    expect(v.points.map((p) => p.day)).toEqual(['2026-12-03', '2026-12-06']);
    expect(v.points[0]!.amount).toBeCloseTo(8 * 0.5 * 2, 9);
    expect(priceAsked).toEqual([{ ref: SOL_REF, fromMs: Date.parse('2026-12-03T00:00:00Z'), toMs: Date.parse('2026-12-07T00:00:00Z') }]);
  });

  /** Vault balances at every boundary from `from` to 12-07 (one SOL more each day), for the capped backfills. */
  const everyDay = (from: string): CurveWorld => {
    const lamports: Record<string, number> = {};
    for (let d = from, k = 1; d <= '2026-12-07'; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10), k++) lamports[d] = k * SOL;
    return { lamports };
  };

  it('a first run of 90 days computes at most max_scan_days (default 3): the oldest missing and yesterday (R10)', async () => {
    const { result } = run(curveChain(everyDay('2026-09-08')), { backfillDays: 90 });
    const v = (await result) as Series;
    expect(v.points.map((p) => p.day)).toEqual(['2026-09-08', '2026-09-09', '2026-12-06']);
    expect(v.detail).toMatch(/87 missing days left for later runs/);
  });

  it('max_scan_days raises the cap (10: nine oldest missing and yesterday)', async () => {
    const { result } = run(curveChain(everyDay('2026-09-08')), { backfillDays: 90, params: { ...PARAMS, max_scan_days: 10 } });
    const v = (await result) as Series;
    expect(v.points).toHaveLength(10);
    expect(v.points.map((p) => p.day).slice(0, 9)).toEqual(['2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11', '2026-09-12', '2026-09-13', '2026-09-14', '2026-09-15', '2026-09-16']);
    expect(v.points.at(-1)!.day).toBe('2026-12-06');
    // max_scan_days 1: yesterday only, never dropped by the cap.
    const one = (await run(curveChain(everyDay('2026-09-08')), { backfillDays: 90, params: { ...PARAMS, max_scan_days: 1 } }).result) as Series;
    expect(one.points.map((p) => p.day)).toEqual(['2026-12-06']);
  });

  it('an unpriced day (fewer than 24 SOL hours) is skipped and named, before any chain read for it; none priced fails', async () => {
    const c = curveChain({ lamports: { '2026-12-04': 1 * SOL, '2026-12-05': 2 * SOL, '2026-12-06': 3 * SOL, '2026-12-07': 4 * SOL } });
    const hole = Date.parse('2026-12-05T13:00:00Z');
    const v = (await run(c, { price: (h) => (h === hole ? undefined : 50) }).result) as Series;
    expect(v.points.map((p) => p.day)).toEqual(['2026-12-04', '2026-12-06']);
    expect(v.detail).toMatch(/no price \(fewer than 24 chain hours of solana:mainnet\/So1+2\) for 2026-12-05/);
    for (const p of v.points) expect(p.value).toBeCloseTo(p.amount! * 50, 6);
    await expect(run(curveChain(DAY6_WORLD), { stored: ['2026-12-04', '2026-12-05'], price: () => undefined }).result).rejects.toThrow(/no day has its 24 chain prices/);
  });

  it('a vault with no successful tx before a boundary fails naming it', async () => {
    const c = curveChain({ lamports: {} }); // no vault has a transaction at all
    await expect(run(c, { stored: ['2026-12-04', '2026-12-05'] }).result).rejects.toThrow(new RegExp(`buyback_vault_1 ${VAULTS[0]} has no successful transaction before slot ${B('2026-12-06')}`));
  });

  it('a sweep of a vault not in the config fails naming the tx', async () => {
    const c = curveChain(DAY6_WORLD);
    const stranger = 'Fso3Ggq2Um1pQT6Uzq8wDicgRh62vANYZUT8uqJd2fXh';
    const body = txOf('odd', B('2026-12-06') + 9, [SWEEPER, BUYBACK_WALLET, stranger], [SOL, SOL, 3 * SOL], [SOL, 2 * SOL, 2 * SOL], ['Program log: Instruction: SweepBuyback', sweepEventLog(0, SOL, stranger)]);
    c.add(SWEEPER, { signature: 'odd', slot: B('2026-12-06') + 9, pos: 2, err: null }, body);
    await expect(run(c, { stored: ['2026-12-04', '2026-12-05'] }).result).rejects.toThrow(new RegExp(`pump: tx odd swept ${stranger}, not a configured vault`));
  });

  it('a vault whose authority is not the configured sweeper fails by name (rotation?)', async () => {
    const c = curveChain(DAY6_WORLD);
    const other = 'Fso3Ggq2Um1pQT6Uzq8wDicgRh62vANYZUT8uqJd2fXh';
    const swapped = (i: number) => {
      const d = vaultData(i);
      if (i === 4) b58decode(other).copy(d, 8);
      return d;
    };
    c.reads = [accountsRead(HEAD - 300, { vault: swapped })];
    const { result, http } = run(c, { stored: ['2026-12-04', '2026-12-05'] });
    await expect(result).rejects.toThrow(new RegExp(`pump: buyback_vault_5 ${VAULTS[4]}: authority ${other} is not the sweeper vault_sweeper ${SWEEPER} \\(rotation\\?\\)`));
    expect(methodsOf(http)).toEqual(['getMultipleAccounts']);
  });

  it('a sweeper tx in which a configured vault loses lamports without a SweepBuyback event fails naming tx and vault', async () => {
    const c = curveChain(DAY6_WORLD);
    const slot = B('2026-12-06') + 11;
    const body = txOf('silent', slot, [SWEEPER, BUYBACK_WALLET, VAULTS[2]!], [SOL, SOL, 5 * SOL], [SOL - 5000, 3 * SOL, 3 * SOL], ['Program log: Instruction: SweepBuyback']);
    c.add(SWEEPER, { signature: 'silent', slot, pos: 2, err: null }, body);
    await expect(run(c, { stored: ['2026-12-04', '2026-12-05'] }).result).rejects.toThrow(new RegExp(`pump: sweeper tx silent: buyback_vault_3 ${VAULTS[2]} lost 2000000000 lamports with no SweepBuyback event for it`));
  });

  it('a boundary balance tx that failed or is not before the boundary block fails, though its signature row said otherwise', async () => {
    const failed = curveChain(DAY6_WORLD);
    const v0 = VAULTS[0]!;
    const sig = 'bal_2026-12-06_0';
    const t = failed.txs.get(sig) as { meta: { err: unknown }; slot: number };
    failed.txs.set(sig, { ...t, meta: { ...t.meta, err: { InstructionError: [0, { Custom: 1 }] } } });
    await expect(run(failed, { stored: ['2026-12-04', '2026-12-05'] }).result).rejects.toThrow(new RegExp(`pump: transaction ${sig} of buyback_vault_1 ${v0} failed on chain`));
    const late = curveChain(DAY6_WORLD);
    const t2 = late.txs.get(sig) as { slot: number };
    late.txs.set(sig, { ...t2, slot: B('2026-12-06') });
    await expect(run(late, { stored: ['2026-12-04', '2026-12-05'] }).result).rejects.toThrow(new RegExp(`pump: transaction ${sig} of buyback_vault_1 ${v0} is at slot ${B('2026-12-06')}, not before the boundary slot ${B('2026-12-06')}`));
  });

  it('a decreasing day (inflow < 0) fails rather than write a negative fee', async () => {
    const c = curveChain({ lamports: { '2026-12-06': 5 * SOL, '2026-12-07': 1 * SOL } });
    await expect(run(c, { stored: ['2026-12-04', '2026-12-05'] }).result).rejects.toThrow(/pump: vault inflow on 2026-12-06 is negative/);
  });
});

describe('pump.curve_fees_daily: the live sweeper check (R6)', () => {
  /** The start read before the real SweepBuyback, the end read after it. */
  function sweepWindow(endTotals: (i: number) => bigint, withSweep = true): Chain {
    // Yesterday (12-06) is always read (R10): its boundaries hold balances; the real sweep falls inside it.
    const c = curveChain({ lamports: { '2026-12-06': SOL, '2026-12-07': SOL } });
    const sweepSlot = SWEEP_TX.slot;
    if (withSweep) c.add(SWEEPER, { signature: SWEEP_TX.transaction.signatures[0]!, slot: sweepSlot, pos: 1, err: null }, SWEEP_TX);
    c.add(SWEEPER, { signature: 'before_start', slot: sweepSlot - 20, pos: 1, err: null }, txOf('before_start', sweepSlot - 20, [SWEEPER], [SOL], [SOL]));
    const swept = sweepBuybackAmounts(SWEEP_TX);
    const startTotals = (i: number) => snapTotal(i) - (swept.get(VAULTS[i]!) ?? 0n);
    c.reads = [accountsRead(sweepSlot - 5, { totals: startTotals }), accountsRead(sweepSlot + 5, { totals: endTotals })];
    return c;
  }
  const allStored = { stored: ['2026-12-04', '2026-12-05', '2026-12-06'] };

  it('a real sweep between the start and end reads: Δtotal_claimed = the sweeper\'s sweeps, exactly', async () => {
    const v = (await run(sweepWindow(snapTotal), allStored).result) as Series;
    expect(v.detail).toMatch(/sweeper check: 1 sweep by 4zmJQ6\w+ moved 21320423 lamports = Δtotal_claimed over slots 478240279\.\.478240289/);
  });

  it('another signer moved BuybackVault lamports: the read fails', async () => {
    const plusOne = (i: number) => snapTotal(i) + (i === 0 ? 1n : 0n);
    await expect(run(sweepWindow(plusOne), allStored).result).rejects.toThrow(/pump: another signer moved BuybackVault lamports \(sweeps by 4zmJQ6\w+ 21320423, Δtotal_claimed 21320424, slots 478240279\.\.478240289\)/);
    await expect(run(sweepWindow(snapTotal, false), allStored).result).rejects.toThrow(/sweeps by 4zmJQ6\w+ 0, Δtotal_claimed 21320423/);
  });
});

describe('pump.curve_fees_daily: own RPC only, valid params', () => {
  it('refuses a pump.fun host before any request', async () => {
    const c = curveChain(DAY6_WORLD);
    const { result, http } = run(c, { env: { ORION_SOL_RPC_URL: 'https://rpc.pump.fun/x' } });
    await expect(result).rejects.toThrow(/pump\.fun/);
    expect(http.calls).toHaveLength(0);
  });

  it('validates its params', () => {
    const v = getAdapter('pump.curve_fees_daily').validateParams!;
    const prices = loadPrices(ROOT);
    expect(v(PARAMS, { prices })).toEqual([]);
    expect(v({ ...PARAMS, days: undefined }, { prices })).toEqual([]);
    const { price_ref: _omit, ...noRef } = PARAMS;
    expect(v(noRef, { prices })).toContain(`price_ref must be ${SOL_REF} (the SOL ref: the series is in SOL)`);
    expect(v({ ...PARAMS, price_ref: 'solana:mainnet/pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn' })).toContain(`price_ref must be ${SOL_REF} (the SOL ref: the series is in SOL)`);
    expect(v(PARAMS, { prices: new Map([...prices].filter(([k]) => k !== SOL_REF)) })).toContain(`price_ref ${SOL_REF} has no entry in prices.yaml`);
    expect(v({ ...PARAMS, vaults: VAULT_NAMES.slice(0, 7) })).toContain('vaults must be a list of 8 contract names');
    expect(v({ ...PARAMS, vaults: [...VAULT_NAMES.slice(0, 7), 'buyback_vault_1'] })).toContain('vaults must not name a contract twice');
    expect(v({ ...PARAMS, global: 'Bad Name' })).toContain('global must be a contract name');
    expect(v({ ...PARAMS, sweeper: undefined })).toContain('sweeper must be a contract name');
    expect(v({ ...PARAMS, days: 0 })).toContain('days must be a whole number of days, at least 1');
    expect(v({ ...PARAMS, extra: 1 })).toContain('unknown param "extra"');
    expect(v({ ...PARAMS, max_scan_days: 400 }, { prices })).toEqual([]);
    for (const bad of [0, 401, 2.5, '3']) expect(v({ ...PARAMS, max_scan_days: bad })).toContain(`max_scan_days: an integer 1..400, not ${JSON.stringify(bad)}`);
  });
});
