import { readFileSync } from 'node:fs';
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
import { accountKeysOf, type SolanaFullTx } from '../../src/ingest/solana/reader.js';
import type { DailyPoint, SourceValue } from '../../src/ingest/types.js';
import { USD_TOKEN } from '../../src/db/prices.js';
import { loadPrices } from '../../src/prices/config.js';
import { chainOfSource } from '../../src/provenance/locator.js';
import { ADAPTER_ORIGINS } from '../../src/provenance/origin.js';
import { ADAPTER_SOURCE_TYPES } from '../../src/report/sourceTypes.js';
import type { FakeHttp } from '../helpers/fakeHttp.js';
import {
  APP_FEE_EXPECTED, APP_FEE_METRIC, APP_FEE_SAMPLE, APP_FEE_WALLET, APP_SCAN, APP_WALLET_USDC, appFeeChain, appFeeParams, appFeeRun, appFeeSampleRows, heldUsdcTx, tokenAccountData, USDC_PROBE, type AppFeeRow,
} from '../helpers/pumpChain.js';
import {
  AGENT, agentTrade, CASHBACK, FEE_WALLET, MAYHEM_METRIC, mayhemChain, mayhemParams, mayhemRun, mayhemSweep, RESERVED, RESERVED_NAMES, sweepRow, TERMINAL_BUYBACK,
  TERMINAL_EXPECTED, TERMINAL_METRIC, TERMINAL_SWEEPS, terminalChain, terminalParams, terminalRun, TREASURY,
  anchoredTime, FLAT_USDC_RAW, realB, usdcBalanceTx, SWAP_POOL, TERMINAL_USDC, USDC_EXPECTED, USDC_PARTNER, USDC_REWARDS, type UsdcWorld,
} from '../helpers/pumpChain.js';
import {
  accountsRead, B, b58decode, naturalTime, BUYBACK_WALLET, Chain, CLAIMER, CLAIMS, clone, curveChain, curveRun, GLOBAL_CONFIG, globalConfigData, HEAD, METRIC, PARAMS, PAYER, pumpBase,
  RECIPIENTS, ROOT, SCANS, snapData, snapTotal, SOL, SOL_REF, swapChain, swapParams, swapRun, SWAP_METRICS, SWEEP_TX, SWEEPER, sweepEventLog, tx, txOf, vaultData,
  VAULT_NAMES, VAULTS, type AgentRow, type ClaimRow, type CurveWorld, type RunOpts, type SwapMint,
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

  it('an explicit --backfill-days run lifts the cap to its window: every missing day in one job (R22)', async () => {
    const { result } = run(curveChain(everyDay('2026-09-08')), { backfillDays: 90, explicitBackfill: true });
    const v = (await result) as Series;
    expect(v.points).toHaveLength(90);
    expect(v.points[0]!.day).toBe('2026-09-08');
    expect(v.points.at(-1)!.day).toBe('2026-12-06');
    expect(v.detail).not.toMatch(/left for later runs/);
    // Even under a max_scan_days of 1; stored days are still skipped (decision 3), yesterday still re-read.
    const stored = ['2026-11-01', '2026-11-02', '2026-12-06'];
    const one = (await run(curveChain(everyDay('2026-09-08')), { backfillDays: 90, explicitBackfill: true, stored, params: { ...PARAMS, max_scan_days: 1 } }).result) as Series;
    expect(one.points).toHaveLength(88);
    expect(one.points.map((p) => p.day)).not.toContain('2026-11-01');
    expect(one.points.at(-1)!.day).toBe('2026-12-06');
    // The same window without the flag (a first run's default window) stays capped.
    const first = (await run(curveChain(everyDay('2026-09-08')), { backfillDays: 90, explicitBackfill: false }).result) as Series;
    expect(first.points).toHaveLength(3);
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

  it('a backfill reaching before valid_from (the line\'s first day) plans only from it, writes nothing earlier (final review M1)', async () => {
    const v = (await run(curveChain(everyDay('2026-12-01')), { backfillDays: 30, explicitBackfill: true, params: { ...PARAMS, valid_from: '2026-12-03T00:00:00Z' } }).result) as Series;
    expect(v.points.map((p) => p.day)).toEqual(['2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06']);
    expect(v.detail).toMatch(/26 days before valid_from 2026-12-03T00:00:00Z not written/);
    // The whole window before it: fails, nothing written.
    await expect(run(curveChain(everyDay('2026-12-01')), { params: { ...PARAMS, valid_from: '2026-12-08T00:00:00Z' } }).result).rejects.toThrow(/pump: no day of the window starts on or after valid_from 2026-12-08T00:00:00Z/);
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

describe('pump.curve_fees_daily: the live sweeper check waits for the signature index (R37)', () => {
  // As the R6 block: the start read 5 slots before the real SweepBuyback, the end read 5 after (slot 478240289).
  function sweepWindow(endTotals: (i: number) => bigint = snapTotal): Chain {
    const c = curveChain({ lamports: { '2026-12-06': SOL, '2026-12-07': SOL } });
    c.add(SWEEPER, { signature: SWEEP_SIG, slot: SWEEP_TX.slot, pos: 1, err: null }, SWEEP_TX);
    const swept = sweepBuybackAmounts(SWEEP_TX);
    const startTotals = (i: number) => snapTotal(i) - (swept.get(VAULTS[i]!) ?? 0n);
    c.reads = [accountsRead(SWEEP_TX.slot - 5, { totals: startTotals }), accountsRead(SWEEP_TX.slot + 5, { totals: endTotals })];
    return c;
  }
  const SWEEP_SIG = SWEEP_TX.transaction.signatures[0]!;
  const END = SWEEP_TX.slot + 5;
  const allStored = { stored: ['2026-12-04', '2026-12-05', '2026-12-06'] };
  type SigCall = { method: string; params: [string, { limit: number; before?: string }] };
  const sigCalls = (h: FakeHttp) => h.calls.map((c) => c.body as SigCall).filter((b) => b.method === 'getSignaturesForAddress');
  /** The index probes of the sweeper (limit 1). */
  const sweeperProbes = (h: FakeHttp) => sigCalls(h).filter((b) => b.params[0] === SWEEPER && b.params[1].limit === 1).length;
  /** The live check's listings of the sweeper: paged from its newest row (no `before`), not a day scan. */
  const liveListings = (h: FakeHttp) => sigCalls(h).filter((b) => b.params[0] === SWEEPER && b.params[1].limit > 1 && b.params[1].before === undefined).length;
  const ON_TIME = /sweeper check: 1 sweep by 4zmJQ6\w+ moved 21320423 lamports = Δtotal_claimed over slots 478240279\.\.478240289; \d+ RPC requests$/;

  it('on time: the index already covers the end read: one probe round, one listing, no re-list, the detail unchanged', async () => {
    const c = sweepWindow();
    const r = run(c, allStored);
    const v = (await r.result) as Series;
    expect(v.detail).toMatch(ON_TIME);
    expect(sweeperProbes(r.http)).toBe(1);
    expect(liveListings(r.http)).toBe(1);
  });

  it('the index trails the end read, then catches up: the run waits for it and lists once', async () => {
    const c = sweepWindow();
    let probes = 0;
    // In the first probe round the index stops 3 slots before the end read (no row at or after it); the second sees it all.
    c.signatureView = (address, rows, o) => {
      if (address === SWEEPER && o.limit === 1) probes += 1;
      return probes === 1 ? rows.filter((row) => row.slot <= END - 3) : rows;
    };
    const t0 = Date.now();
    const r = run(c, allStored);
    const v = (await r.result) as Series;
    expect(v.detail).toMatch(ON_TIME);
    expect(sweeperProbes(r.http)).toBe(2);
    expect(liveListings(r.http)).toBe(1);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2_000);
  });

  it('a row in the end read\'s slot itself shows the index has reached it: no wait', async () => {
    const c = sweepWindow();
    c.signatureView = (_a, rows, o) => (o.limit === 1 ? rows.filter((row) => row.slot <= END) : rows);
    c.add(VAULTS[3]!, { signature: 'trade_in_end_slot', slot: END, pos: 1, err: null });
    const r = run(c, allStored);
    expect(((await r.result) as Series).detail).toMatch(ON_TIME);
    expect(sweeperProbes(r.http)).toBe(1);
  });

  it('the index never shows a row at or after the end read (a quiet chain): the run stops waiting after ~30 s and lists', async () => {
    const c = sweepWindow();
    // The probes never see a row at or after the end read's slot (the day scans' boundary rows lie past it: kept for them).
    c.signatureView = (_a, rows, o) => (o.limit === 1 ? rows.filter((row) => row.slot < END) : rows);
    const t0 = Date.now();
    const r = run(c, allStored);
    const v = (await r.result) as Series;
    expect(v.detail).toMatch(/sweeper check: 1 sweep by 4zmJQ6\w+ moved 21320423 lamports = Δtotal_claimed/);
    expect(v.detail).toMatch(/the signature index showed no row at or after slot 478240289 within 30 s/);
    expect(sweeperProbes(r.http)).toBeGreaterThanOrEqual(10);
    expect(sweeperProbes(r.http)).toBeLessThanOrEqual(16);
    expect(liveListings(r.http)).toBe(1);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(30_000);
  });

  it('the listing misses a sweep the counters hold (index lag), then shows it: one re-list ~15 s later, then it passes', async () => {
    const c = sweepWindow();
    let listings = 0;
    c.signatureView = (address, rows, o) => {
      if (address !== SWEEPER || o.limit === 1 || o.before !== undefined) return rows;
      listings += 1;
      return listings === 1 ? rows.filter((row) => row.signature !== SWEEP_SIG) : rows;
    };
    const t0 = Date.now();
    const r = run(c, allStored);
    const v = (await r.result) as Series;
    expect(v.detail).toMatch(/sweeper check: 1 sweep by 4zmJQ6\w+ moved 21320423 lamports = Δtotal_claimed over slots 478240279\.\.478240289 \(after 1 re-list\)/);
    expect(liveListings(r.http)).toBe(2);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(15_000);
  });

  it('a persistent shortfall (a real second signer) fails after 3 re-lists, naming the count and the newest listed slot', async () => {
    const plusOne = (i: number) => snapTotal(i) + (i === 0 ? 1n : 0n);
    const c = sweepWindow(plusOne);
    // The sweeper's newest tx in the window is not a sweep (in the end slot itself): the newest listed slot is its.
    c.add(SWEEPER, { signature: 'end_other', slot: END, pos: 1, err: null }, txOf('end_other', END, [SWEEPER, PAYER], [SOL, SOL], [SOL - 5000, SOL]));
    const r = run(c, allStored);
    await expect(r.result).rejects.toThrow(
      /pump: another signer moved BuybackVault lamports \(sweeps by 4zmJQ6\w+ 21320423, Δtotal_claimed 21320424, slots 478240279\.\.478240289\); still short after 3 re-lists 15 s apart \(newest listed sweeper slot 478240289\)/,
    );
    expect(liveListings(r.http)).toBe(4);
  });

  it('a listing above the counters fails at once, with no re-list', async () => {
    const minusOne = (i: number) => snapTotal(i) - (i === 0 ? 1n : 0n);
    const r = run(sweepWindow(minusOne), allStored);
    await expect(r.result).rejects.toThrow(/pump: another signer moved BuybackVault lamports \(sweeps by 4zmJQ6\w+ 21320423, Δtotal_claimed 21320422, slots 478240279\.\.478240289\)$/);
    expect(liveListings(r.http)).toBe(1);
  });

  it('a re-list that overshoots the counters fails at once', async () => {
    // The first listing misses the real sweep; the second also shows a sweep the counters never held.
    const c = sweepWindow();
    const extraSlot = SWEEP_TX.slot + 2;
    const extra = clone(SWEEP_TX);
    extra.transaction.signatures[0] = 'extra_sweep';
    extra.slot = extraSlot;
    c.add(SWEEPER, { signature: 'extra_sweep', slot: extraSlot, pos: 1, err: null }, extra);
    let listings = 0;
    c.signatureView = (address, rows, o) => {
      if (address !== SWEEPER || o.limit === 1 || o.before !== undefined) return rows;
      listings += 1;
      return listings === 1 ? rows.filter((row) => row.signature !== SWEEP_SIG && row.signature !== 'extra_sweep') : rows;
    };
    const r = run(c, allStored);
    await expect(r.result).rejects.toThrow(/sweeps by 4zmJQ6\w+ 42640846, Δtotal_claimed 21320423, slots 478240279\.\.478240289\)$/);
    expect(liveListings(r.http)).toBe(2);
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
    for (const bad of [undefined, '2026-10-17', 5]) expect(v({ ...PARAMS, valid_from: bad }, { prices })).toContain('valid_from must be an ISO instant like 2026-10-17T00:00:00Z');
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

// ---- pump.pumpswap_fees_daily ----------------------------------------------------------------------------------------

const C1 = 'C1oVomP6h1TbAyP9KETVFFhgVYXw2KrUsnLvwDQSC5r9';
/** The four real WSOL+USDC claim txs, all on day 12-06 at their own slots (every one touches both ATAs, AKJRX and AT8Sy). */
const WSOL_USDC = ['claim_wsol_usdc_1', 'claim_wsol_usdc_2', 'claim_wsol_usdc_3', 'claim_5E87J2'];
const fixtureRows = (names = WSOL_USDC): ClaimRow[] => names.map((n) => ({ body: tx(n) }));
/** A fixture claim tx moved to `slot` under a new signature (another day's claim). */
const movedTo = (name: string, slot: number, sig: string): ClaimRow => ({ body: tx(name), slot, sig });
const swapRunSettled = (chain: Chain, mint: SwapMint, o: RunOpts = {}) => {
  const r = swapRun(chain, mint, o);
  return { ...r, result: settle(r.result) };
};
const yesterdayOnly = { stored: ['2026-12-04', '2026-12-05'] };

/**
 * A USDC-only claim tx as AT8Sy carries (R14, measured: AT8Sy has more claim txs a day than AKJRX): claim_wsol_usdc_2 with
 * its WSOL events dropped and AKJRX out of its keys, under signature `sig` at `slot`. Its 3 USDC events: 2682185 +
 * 1304178 + 1459384 = 5,445,747 micro-USDC.
 */
function usdcOnlyClaim(sig: string, slot: number): ClaimRow {
  const t = clone(tx('claim_wsol_usdc_2'));
  const wsol = b58decode(SOL_MINT);
  t.meta!.logMessages = t.meta!.logMessages!.filter((l) => !(l.startsWith('Program data: g6PRcHuFae') && Buffer.from(l.slice(14), 'base64').subarray(81, 113).equals(wsol)));
  t.transaction.message.accountKeys = t.transaction.message.accountKeys.map((k) => {
    const key = typeof k === 'string' ? k : k.pubkey;
    if (key !== SCANS.sol) return k;
    return typeof k === 'string' ? 'Pre8AREmFPtoJFT8mQSXQLh56cwJmM7CFDRuoGBZiUP' : { ...k, pubkey: 'Pre8AREmFPtoJFT8mQSXQLh56cwJmM7CFDRuoGBZiUP' };
  }) as typeof t.transaction.message.accountKeys;
  return { body: t, sig, slot };
}
const USDC_ONLY_RAW = 2682185 + 1304178 + 1459384;

/** Rewrites field `at` (17 recipient, 49 destination) of a tx's `n`-th ClaimProtocolFees event to `address`. */
function withEventKey(name: string, n: number, at: 17 | 49, address: string) {
  const t = clone(tx(name));
  const logs = t.meta!.logMessages!;
  const idx = logs.map((l, i) => [l, i] as const).filter(([l]) => l.startsWith('Program data: g6PRcHuFae')).map(([, i]) => i)[n]!;
  const d = Buffer.from(logs[idx]!.slice(14), 'base64');
  b58decode(address).copy(d, at);
  logs[idx] = `Program data: ${d.toString('base64')}`;
  return t;
}

// Hand sums of the WSOL (So11…112) and USDC events in the four txs (claims-expected.json + tx 5E87J2's 8 events):
//   WSOL 382932577 + 416079999 + 384324266 | 1007462479 + 373110364 + 442518831 + 356119169 + 356733867 |
//        3178676333 + 693076127 + 1430853075 + 3347413974 | 1061583592 + 558755765 + 480632636 + 885154115 + 989490401 +
//        2994793006 + 860854812 = 20,200,565,388 lamports (19 events)
//   USDC 1311761 | 2682185 + 1304178 + 1459384 | 1496552 + 1083659 | 14855371 = 24,193,090 (7 events)
const WSOL_RAW = 20_200_565_388;
const USDC_RAW = 24_193_090;

describe('pump.pumpswap_fees_daily', () => {
  it('is registered on the log_scan rung (rows onchain by the rung), usdNative for usdc only, and reads no EVM chain', () => {
    const a = getAdapter('pump.pumpswap_fees_daily');
    expect(adapterNames()).toContain('pump.pumpswap_fees_daily');
    expect(ADAPTER_SOURCE_TYPES['pump.pumpswap_fees_daily']).toBe('log_scan');
    expect(ADAPTER_ORIGINS['pump.pumpswap_fees_daily']).toBeUndefined();
    expect(a.needsRpc).toBe(false);
    expect(a.usdNative!(swapParams('usdc'))).toBe(true);
    expect(a.usdNative!(swapParams('sol'))).toBe(false);
    expect(chainOfSource(pumpBase, { type: 'adapter', name: 'pump.pumpswap_fees_daily', params: swapParams('sol') })).toBe('solana:mainnet');
  });

  it('parses tx 5E87J2: recipient index, mint, amount', () => {
    const W = SOL_MINT;
    expect(parseClaimEvents(tx('claim_5E87J2')).map((e) => [e.recipientIndex, e.recipient, e.destination, e.mint, e.amount])).toEqual([
      [1, '2aSWZ3QXsNLVVBr1UB1HxSw7sqMRR2pv2qa5ohsTi5Gp', C1, W, 1_061_583_592n],
      [1, '2aSWZ3QXsNLVVBr1UB1HxSw7sqMRR2pv2qa5ohsTi5Gp', C1, USDC_MINT, 14_855_371n],
      [2, 'DrcDxWxLi3i7Yd7cTyCyd44DE7pwS9BvFxSsPx1c7XTv', C1, W, 558_755_765n],
      [3, 'EAN7utdjyxhKVaqA69DRyxW5ffBhnidRZfifmfhwUgPm', C1, W, 480_632_636n],
      [4, 'Fso3Ggq2Um1pQT6Uzq8wDicgRh62vANYZUT8uqJd2fXh', C1, W, 885_154_115n],
      [5, 'BWNNnhN6id5j71h5wfkzmXjnV2fgF9zA61FqGJJjnakw', C1, W, 989_490_401n],
      [6, 'Eh7hTLi6iMbT55jAEYVgtN5QaSb6z9Ytzwxs2LGG5qg4', C1, W, 2_994_793_006n],
      [7, '3Mqk6qHEj7r3TFNFYjCP85a5venbp2mefYQTSKVVchBC', C1, W, 860_854_812n],
    ]);
  });

  it('the claim fixtures: every event matches claims-expected.json, and the adapter\'s day sum is their hand sum (exact raw integers)', async () => {
    // Per event (the destination is the claimer wallet C1oVom itself, not its ATA; the recipients are GlobalConfig's).
    for (const [name, want] of Object.entries(CLAIMS)) {
      const got = parseClaimEvents(tx(name));
      expect(got.map((e) => [e.recipientIndex, e.recipient, e.destination, e.mint, e.amount]), name).toEqual(want.map((e) => [e.idx, e.recipient, e.dest ?? C1, e.mint, BigInt(e.amount)]));
      for (const e of got) expect(RECIPIENTS).toContain(e.recipient);
      for (const e of got) expect(e.destination, name).toBe(C1);
    }
    // Every mixed WSOL+USDC claim tx touches both claimer ATAs (AKJRX for WSOL, AT8Sy for USDC), so both sources read it.
    for (const n of WSOL_USDC) {
      const keys = tx(n).transaction.message.accountKeys.map((k) => (typeof k === 'string' ? k : k.pubkey));
      expect(keys, n).toContain(SCANS.sol);
      expect(keys, n).toContain(SCANS.usdc);
    }
    const sol = (await swapRunSettled(swapChain(fixtureRows()), 'sol', yesterdayOnly).result) as Series;
    expect(sol.points.map((p) => p.day)).toEqual(['2026-12-06']);
    expect(sol.points[0]!.slice).toMatchObject({ claimed_raw: WSOL_RAW, claim_events: 19, claim_txs: 4 });
    const usdc = (await swapRunSettled(swapChain(fixtureRows()), 'usdc', yesterdayOnly).result) as Series;
    expect(usdc.points[0]!.slice).toMatchObject({ claimed_raw: USDC_RAW, claim_events: 7, claim_txs: 4 });
  });

  it('WSOL and USDC split into the two metrics, grossed up by 10000/(10000−5000)', async () => {
    const s = swapRunSettled(swapChain(fixtureRows()), 'sol', yesterdayOnly);
    const sol = (await s.result) as Series;
    const p = sol.points[0]!;
    expect(p.amount).toBe(40.401130776); // 20,200,565,388 × 2 lamports
    expect(p.value).toBeCloseTo(40.401130776 * 56.2869, 9);
    expect(sol.token).toEqual({ tokenRef: SOL_REF, symbol: 'SOL', decimals: 9, coingeckoId: null });
    expect(p.slice).toEqual({
      basis: 'claim_events', mint: SOL_MINT, claimed_raw: WSOL_RAW, claim_events: 19, claim_txs: 4, other_mints: 0, unmatched_events: 0,
      buyback_bps: 5000, boundary_slots: [B('2026-12-06'), B('2026-12-07')],
    });
    expect(s.storedAsked).toEqual([SWAP_METRICS.sol]);
    expect(s.priceAsked).toEqual([{ ref: SOL_REF, fromMs: Date.parse('2026-12-06T00:00:00Z'), toMs: Date.parse('2026-12-07T00:00:00Z') }]);
    expect(sol.detail).toMatch(/buyback_basis_points 5000/);
    expect(sol.detail).not.toContain('SECRETKEY');

    const u = swapRunSettled(swapChain(fixtureRows()), 'usdc', yesterdayOnly);
    const usdc = (await u.result) as Series;
    const q = usdc.points[0]!;
    expect(q.value).toBe(48.38618); // 24,193,090 × 2 micro-USDC, at par
    expect(q.amount).toBeUndefined();
    expect(usdc.token).toEqual(USD_TOKEN);
    expect(q.slice).toMatchObject({ mint: USDC_MINT, claimed_raw: USDC_RAW, other_mints: 0 });
    expect(u.storedAsked).toEqual([SWAP_METRICS.usdc]);
    expect(u.priceAsked).toEqual([]);
  });

  it('bps read on chain: 4000 → × 10000/6000', async () => {
    const p = ((await swapRunSettled(swapChain(fixtureRows(), { bps: 4000 }), 'sol', yesterdayOnly).result) as Series).points[0]!;
    expect(p.amount).toBeCloseTo((WSOL_RAW * 10_000) / 6000 / 1e9, 12);
    expect(p.slice).toMatchObject({ buyback_bps: 4000, claimed_raw: WSOL_RAW });
    await expect(swapRunSettled(swapChain(fixtureRows(), { bps: 10_000 }), 'sol', yesterdayOnly).result).rejects.toThrow(/buyback_basis_points 10000 leaves no recipient half/);
  });

  it('native SOL and other mints are not valued and are counted; claim_txs counts only txs with a claim of the mint', async () => {
    // The real native-SOL and other-mint claims (8 + 6 events) touch neither ATA live: placed synthetically on both ATAs'
    // histories beside a WSOL+USDC one, this exercises the counting path, not a real scan.
    const both = [SCANS.sol, SCANS.usdc];
    const rows = [...fixtureRows(['claim_native_sol', 'claim_other_mints']).map((r) => ({ ...r, on: both })), ...fixtureRows(['claim_wsol_usdc_1'])];
    const sol = ((await swapRunSettled(swapChain(rows), 'sol', yesterdayOnly).result) as Series).points[0]!;
    expect(sol.slice).toMatchObject({ claimed_raw: 1_183_336_842, claim_events: 3, claim_txs: 1, other_mints: 14, unmatched_events: 0 });
    expect(sol.amount).toBe(2.366673684);
    const usdc = ((await swapRunSettled(swapChain(rows), 'usdc', yesterdayOnly).result) as Series).points[0]!;
    expect(usdc.slice).toMatchObject({ claimed_raw: 1_311_761, claim_events: 1, claim_txs: 1, other_mints: 14 });
    expect(usdc.value).toBe(2.623522);
  });

  it('each source scans its own mint\'s ATA (R14): a USDC-only claim tx on AT8Sy alone is counted by usdc, never seen by sol', async () => {
    const only = usdcOnlyClaim('usdc_only', B('2026-12-06') + 77);
    expect(accountKeysOf(only.body)).not.toContain(SCANS.sol);
    expect(accountKeysOf(only.body)).toContain(SCANS.usdc);
    const u = swapRunSettled(swapChain([...fixtureRows(), only]), 'usdc', yesterdayOnly);
    const usdc = (await u.result) as Series;
    expect(usdc.points[0]!.slice).toMatchObject({ claimed_raw: USDC_RAW + USDC_ONLY_RAW, claim_events: 10, claim_txs: 5 });
    expect(usdc.points[0]!.value).toBe(((USDC_RAW + USDC_ONLY_RAW) * 2) / 1e6);
    expect(usdc.detail).toContain(`in ${SCANS.usdc}'s txs`);
    const asked = (h: FakeHttp, m: string) => h.calls.filter((c) => (c.body as { method: string }).method === m).map((c) => (c.body as { params: [string] }).params[0]);
    expect(new Set(asked(u.http, 'getSignaturesForAddress'))).toEqual(new Set([SCANS.usdc]));
    expect(asked(u.http, 'getTransaction')).toContain('usdc_only');
    const s = swapRunSettled(swapChain([...fixtureRows(), only]), 'sol', yesterdayOnly);
    const sol = (await s.result) as Series;
    expect(sol.points[0]!.slice).toMatchObject({ claimed_raw: WSOL_RAW, claim_events: 19, claim_txs: 4 });
    expect(new Set(asked(s.http, 'getSignaturesForAddress'))).toEqual(new Set([SCANS.sol]));
    expect(asked(s.http, 'getTransaction')).not.toContain('usdc_only');
  });

  it('refuses a scan_account that is not a Solana address, before any request', async () => {
    const r = swapRunSettled(swapChain(fixtureRows()), 'usdc', { ...yesterdayOnly, contracts: { pumpswap_usdc_ata: '0xnot-base58' } });
    await expect(r.result).rejects.toThrow(/pump: scan_account pumpswap_usdc_ata 0xnot-base58 is not a base58 32-byte Solana address/);
    expect(r.http.calls).toHaveLength(0);
  });

  it('a claim to another destination or from a recipient not in the config is not valued: counted and warned', async () => {
    const stranger = 'Pre8AREmFPtoJFT8mQSXQLh56cwJmM7CFDRuoGBZiUP';
    const rows: ClaimRow[] = [{ body: withEventKey('claim_wsol_usdc_1', 0, 49, stranger) }, { body: withEventKey('claim_wsol_usdc_2', 0, 17, stranger) }];
    const v = (await swapRunSettled(swapChain(rows), 'sol', yesterdayOnly).result) as Series;
    // claim_wsol_usdc_1 less its first WSOL event (382932577); claim_wsol_usdc_2 less its first (1007462479).
    expect(v.points[0]!.slice).toMatchObject({ claimed_raw: 416079999 + 384324266 + 373110364 + 442518831 + 356119169 + 356733867, claim_events: 6, unmatched_events: 2 });
    expect(v.warnings).toEqual([{ dedupeKey: 'pumpswap:unmatched_claims:2026-12-06', detail: expect.objectContaining({ day: '2026-12-06', mint: SOL_MINT, unmatched_events: 2 }) }]);
  });

  it('a 120-byte event with the claim discriminator throws: the read fails naming the tx, never zero', async () => {
    const t = clone(tx('claim_wsol_usdc_1'));
    const logs = t.meta!.logMessages!;
    const i = logs.findIndex((l) => l.startsWith('Program data: g6PRcHuFae'));
    logs[i] = `Program data: ${Buffer.from(logs[i]!.slice(14), 'base64').subarray(0, 120).toString('base64')}`;
    await expect(swapRunSettled(swapChain([{ body: t }, ...fixtureRows(['claim_wsol_usdc_2'])]), 'sol', yesterdayOnly).result).rejects.toThrow(
      new RegExp(`solana tx ${t.transaction.signatures[0]}: a ClaimProtocolFees event of 120 bytes, not 121`),
    );
  });

  it('a day before valid_from is not written, never 0', async () => {
    const rows = [...fixtureRows(), movedTo('claim_wsol_usdc_1', B('2026-12-05') + 50, 'day5'), movedTo('claim_wsol_usdc_1', B('2026-12-04') + 50, 'day4')];
    // valid_from 12-05 21:10Z: day 12-05 starts before it and is not written; 12-04 neither. Only 12-06 is read.
    const late = swapRunSettled(swapChain(rows), 'sol', { params: { ...swapParams('sol'), valid_from: '2026-12-05T21:10:00Z' } });
    const v = (await late.result) as Series;
    expect(v.points.map((p) => p.day)).toEqual(['2026-12-06']);
    expect(v.detail).toMatch(/2 days before valid_from 2026-12-05T21:10:00Z not written/);
    expect(methodsOf(late.http).filter((m) => m === 'getSignaturesForAddress')).toHaveLength(1);
    expect(late.priceAsked).toEqual([{ ref: SOL_REF, fromMs: Date.parse('2026-12-06T00:00:00Z'), toMs: Date.parse('2026-12-07T00:00:00Z') }]);
    // With valid_from at 12-05 00:00Z exactly, 12-05 is written.
    const exact = (await swapRunSettled(swapChain(rows), 'sol', { params: { ...swapParams('sol'), valid_from: '2026-12-05T00:00:00Z' } }).result) as Series;
    expect(exact.points.map((p) => p.day)).toEqual(['2026-12-05', '2026-12-06']);
    // Every day before valid_from: the read fails before any request, nothing written.
    const none = swapRunSettled(swapChain(rows), 'sol', { params: { ...swapParams('sol'), valid_from: '2026-12-07T00:00:00Z' } });
    await expect(none.result).rejects.toThrow(/pump: no day of the window starts on or after valid_from 2026-12-07T00:00:00Z/);
    expect(none.http.calls).toHaveLength(0);
  });

  it('a backfill: days before valid_from do not take max_scan_days (R10 cap)', async () => {
    const rows = [...fixtureRows(), movedTo('claim_wsol_usdc_1', B('2026-12-03') + 50, 'day3'), movedTo('claim_wsol_usdc_2', B('2026-12-04') + 50, 'day4')];
    const v = (await swapRunSettled(swapChain(rows), 'usdc', { backfillDays: 90, params: { ...swapParams('usdc'), valid_from: '2026-12-03T00:00:00Z' } }).result) as Series;
    expect(v.points.map((p) => p.day)).toEqual(['2026-12-03', '2026-12-04', '2026-12-06']);
    expect(v.points[0]!.value).toBe(2.623522);
    expect(v.points[1]!.value).toBe((2682185 + 1304178 + 1459384) * 2 / 1e6);
    expect(v.detail).toMatch(/1 missing day left for later runs/);
    expect(v.detail).toMatch(/86 days before valid_from 2026-12-03T00:00:00Z not written/);
  });

  it('an explicit backfill: every day from valid_from in one run, days before it still not written (R22)', async () => {
    const rows = [...fixtureRows(), movedTo('claim_wsol_usdc_1', B('2026-12-03') + 50, 'day3'), movedTo('claim_wsol_usdc_2', B('2026-12-04') + 50, 'day4')];
    const v = (await swapRunSettled(swapChain(rows), 'usdc', { backfillDays: 90, explicitBackfill: true, stored: ['2026-12-05'], params: { ...swapParams('usdc'), valid_from: '2026-12-03T00:00:00Z', max_scan_days: 1 } }).result) as Series;
    // max_scan_days 1 would leave yesterday alone; 12-05 is stored, so skipped.
    expect(v.points.map((p) => p.day)).toEqual(['2026-12-03', '2026-12-04', '2026-12-06']);
    expect(v.detail).not.toMatch(/left for later runs/);
    expect(v.detail).toMatch(/86 days before valid_from 2026-12-03T00:00:00Z not written/);
  });

  it('a day with no claim of the source\'s mint fails for both sources (R16: the claim path moved?), never 0', async () => {
    for (const mint of ['sol', 'usdc'] as const) {
      // No tx at all on day 12-04.
      await expect(swapRunSettled(swapChain(fixtureRows()), mint, { stored: ['2026-12-05'] }).result, mint).rejects.toThrow(
        new RegExp(`pump: no ClaimProtocolFees event of ${mint === 'sol' ? SOL_MINT : USDC_MINT} to ${C1} from a configured recipient on 2026-12-04 in ${SCANS[mint]}'s transactions`),
      );
      // Claims of other mints only (synthetically on both ATAs): no claim of the source's mint, so no 0 is written.
      const other = fixtureRows(['claim_other_mints']).map((r) => ({ ...r, on: [SCANS.sol, SCANS.usdc] }));
      await expect(swapRunSettled(swapChain(other), mint, yesterdayOnly).result, mint).rejects.toThrow(/pump: no ClaimProtocolFees event of .* on 2026-12-06 .*6 events of other mints/);
    }
    // A USDC-only day: usdc writes it; sol (AKJRX has no tx that day) fails.
    const only = [usdcOnlyClaim('usdc_only', B('2026-12-06') + 77)];
    expect(((await swapRunSettled(swapChain(only), 'usdc', yesterdayOnly).result) as Series).points[0]!.value).toBe((USDC_ONLY_RAW * 2) / 1e6);
    await expect(swapRunSettled(swapChain(only), 'sol', yesterdayOnly).result).rejects.toThrow(/pump: no ClaimProtocolFees event of .* on 2026-12-06/);
  });

  it('a recipient list that differs from GlobalConfig fails by name; GlobalConfig missing or unknown fails', async () => {
    const other = 'Pre8AREmFPtoJFT8mQSXQLh56cwJmM7CFDRuoGBZiUP';
    const r = swapRunSettled(swapChain(fixtureRows(), { config: globalConfigData(5000, { index: 2, address: other }) }), 'sol', yesterdayOnly);
    await expect(r.result).rejects.toThrow(new RegExp(`pump: GlobalConfig protocol_fee_recipients differ from config \\(rotation\\?\\): pumpswap_recipient_3: config ${RECIPIENTS[2]}, GlobalConfig ${other}`));
    expect(methodsOf(r.http)).toEqual(['getMultipleAccounts']);
    await expect(swapRunSettled(swapChain(fixtureRows(), { config: null }), 'sol', yesterdayOnly).result).rejects.toThrow(new RegExp(`pump: amm_global_config ${GLOBAL_CONFIG}: no account`));
    await expect(swapRunSettled(swapChain(fixtureRows(), { config: snapData('pump_global') }), 'sol', yesterdayOnly).result).rejects.toThrow(/discriminator a7e8e8b1c86c727f is not 95089ccaa0fcb0d9/);
  });

  it('validates the claim txs it reads: missing, another signature, outside the day, failed though its row said not', async () => {
    const sig = tx('claim_wsol_usdc_1').transaction.signatures[0]!;
    const missing = swapChain(fixtureRows());
    missing.txs.delete(sig);
    await expect(swapRunSettled(missing, 'sol', yesterdayOnly).result).rejects.toThrow(new RegExp(`pump: claim transaction ${sig} was not found`));
    const renamed = swapChain(fixtureRows());
    (renamed.txs.get(sig) as SolanaFullTx).transaction.signatures[0] = 'other';
    await expect(swapRunSettled(renamed, 'sol', yesterdayOnly).result).rejects.toThrow(new RegExp(`pump: getTransaction ${sig} answered transaction other`));
    const outside = swapChain(fixtureRows());
    (outside.txs.get(sig) as SolanaFullTx).slot = B('2026-12-07');
    await expect(swapRunSettled(outside, 'sol', yesterdayOnly).result).rejects.toThrow(new RegExp(`pump: claim transaction ${sig} is at slot ${B('2026-12-07')}, not in slots ${B('2026-12-06')}\\.\\.${B('2026-12-07')}`));
    const failed = swapChain(fixtureRows());
    (failed.txs.get(sig) as SolanaFullTx).meta!.err = { InstructionError: [0, { Custom: 1 }] };
    await expect(swapRunSettled(failed, 'sol', yesterdayOnly).result).rejects.toThrow(new RegExp(`pump: claim transaction ${sig} failed on chain .* its signature row said it succeeded`));
    // A failed claim (its row says so) is not read at all.
    const rows = fixtureRows();
    rows[0] = { ...rows[0]!, err: { InstructionError: [0, { Custom: 1 }] } };
    const skip = swapRunSettled(swapChain(rows), 'sol', yesterdayOnly);
    expect(((await skip.result) as Series).points[0]!.slice).toMatchObject({ claimed_raw: WSOL_RAW - 1_183_336_842, claim_txs: 3 });
    expect(skip.http.calls.filter((c) => (c.body as { method: string }).method === 'getTransaction').map((c) => (c.body as { params: [string] }).params[0])).not.toContain(sig);
  });

  it('an unpriced day is skipped and named before any chain read for it (sol); usdc never asks a price', async () => {
    const rows = [...fixtureRows(), movedTo('claim_wsol_usdc_1', B('2026-12-05') + 50, 'day5')];
    const hole = Date.parse('2026-12-05T13:00:00Z');
    const v = (await swapRunSettled(swapChain(rows), 'sol', { stored: ['2026-12-04'], price: (h) => (h === hole ? undefined : 50) }).result) as Series;
    expect(v.points.map((p) => p.day)).toEqual(['2026-12-06']);
    expect(v.detail).toMatch(/no price \(fewer than 24 chain hours of solana:mainnet\/So1+2\) for 2026-12-05/);
    const u = (await swapRunSettled(swapChain(rows), 'usdc', { stored: ['2026-12-04'], price: () => undefined }).result) as Series;
    expect(u.points.map((p) => p.day)).toEqual(['2026-12-05', '2026-12-06']);
  });

  it('refuses a pump.fun host before any request', async () => {
    const r = swapRunSettled(swapChain(fixtureRows()), 'usdc', { env: { ORION_SOL_RPC_URL: 'https://rpc.pump.fun/x' } });
    await expect(r.result).rejects.toThrow(/pump\.fun/);
    expect(r.http.calls).toHaveLength(0);
  });

  it('validates its params', () => {
    const v = getAdapter('pump.pumpswap_fees_daily').validateParams!;
    const prices = loadPrices(ROOT);
    const sol = swapParams('sol');
    const usdc = swapParams('usdc');
    expect(v(sol, { prices })).toEqual([]);
    expect(v(usdc, { prices })).toEqual([]);
    expect(v({ ...usdc, price_ref: SOL_REF })).toContain('unknown param "price_ref"');
    const { price_ref: _omit, ...noRef } = sol;
    expect(v(noRef)).toContain(`price_ref must be ${SOL_REF} (the SOL ref: the series is in SOL)`);
    expect(v({ ...sol, mint: 'wsol' })).toContain('mint must be sol or usdc');
    expect(v({ ...sol, recipients: (sol.recipients as string[]).slice(0, 7) })).toContain('recipients must be a list of 8 contract names');
    expect(v({ ...sol, recipients: [...(sol.recipients as string[]).slice(0, 7), 'pumpswap_recipient_1'] })).toContain('recipients must not name a contract twice');
    for (const k of ['global_config', 'claimer', 'scan_account']) expect(v({ ...sol, [k]: 'Bad Name' })).toContain(`${k} must be a contract name`);
    for (const bad of [undefined, '2026-11-25', '2026-11-25T21:10:00', '2026-13-25T21:10:00Z', 5]) expect(v({ ...sol, valid_from: bad })).toContain('valid_from must be an ISO instant like 2026-11-25T21:10:00Z');
    expect(v({ ...sol, extra: 1 })).toContain('unknown param "extra"');
  });
});

// ---- pump.mayhem_fees_daily ------------------------------------------------------------------------------------------

// The real SweepFees txs (tests/fixtures/pump/tx/mayhem_sweep_at_*): signed by the agent Gygj9, they drain the 8 reserved
// recipients and their 8 WSOL ATAs. The reserved accounts lose exactly the agent's inflow plus the tx fee the agent pays.
const MAYHEM = {
  '2026-12-03': { at: '2026-12-04', reserved: 723_692_717_337, agent: 723_692_702_762, fee: 14_575, wsol: 22_591_319_915, sig: '5mWpRNm1mtXM8MMBh7cA8Hbt2Z8LHshKfVe1SB5edWiNSQs38dRUUhaikDC4E49P7BUN5243n8v7basSopStH5no' },
  '2026-12-04': { at: '2026-12-05', reserved: 895_673_322_250, agent: 895_673_306_269, fee: 15_981, wsol: 15_256_403_794, sig: '2HgVxYRHPqD9rd1UqVbnT1w6Zx5RKSeJUjbpTkDHrgusbYjddoXe4Ek2XCyshpwZZrAnfX2XrSHzUVdaDRFT6AaT' },
  '2026-12-05': { at: '2026-12-06', reserved: 758_679_885_741, agent: 758_679_873_403, fee: 12_338, wsol: 19_366_381_413, sig: '4XLd6af2vkuryGAfPqiL5vCtCP1YE75YTZEQVoWwkV1uRGxicSAkAmaeji8tpvex2W5MkaBJqUrSBsRYq9MU9938' },
} as const;
const mayhemSettled = (chain: ReturnType<typeof mayhemChain>, o: RunOpts = {}) => {
  const r = mayhemRun(chain, o);
  return { ...r, result: settle(r.result) };
};
/** Day 12-05 alone (its sweep at 12-06 00:00Z): the clock on 12-06, 12-03 and 12-04 stored. */
const DAY5 = { now: '2026-12-06T03:00:00.000Z', stored: ['2026-12-03', '2026-12-04'] };
const dayStartSec = (d: string) => Date.parse(`${d}T00:00:00Z`) / 1000;
const isoAt = (sec: number) => new Date(sec * 1000).toISOString().replace('.000Z', 'Z');
/** The fake chain's first slot with block time ≥ `sec` (what `boundaryAt` finds). */
const firstSlotAt = (sec: number) => {
  let s = B(new Date(sec * 1000).toISOString().slice(0, 10));
  while (naturalTime(s) >= sec) s -= 1;
  while (naturalTime(s) < sec) s += 1;
  return s;
};

describe('pump.mayhem_fees_daily', () => {
  it('is registered on the log_scan rung (rows onchain by the rung), and reads no EVM chain', () => {
    expect(adapterNames()).toContain('pump.mayhem_fees_daily');
    expect(ADAPTER_SOURCE_TYPES['pump.mayhem_fees_daily']).toBe('log_scan');
    expect(ADAPTER_ORIGINS['pump.mayhem_fees_daily']).toBeUndefined();
    expect(getAdapter('pump.mayhem_fees_daily').needsRpc).toBe(false);
    expect(chainOfSource(pumpBase, { type: 'adapter', name: 'pump.mayhem_fees_daily', params: mayhemParams() })).toBe('solana:mainnet');
  });

  it('the fixtures: Global\'s reserved list is the 8 drained accounts; each drained WSOL ATA loses its WSOL as lamports', () => {
    expect(RESERVED).toEqual(decodeGlobal(snapData('pump_global')).reservedFeeRecipients);
    for (const { at, reserved, agent, fee, wsol } of Object.values(MAYHEM)) {
      const t = mayhemSweep(at);
      expect(t.blockTime).toBe(dayStartSec(at));
      expect(t.meta!.logMessages).toContain('Program log: Instruction: SweepFees');
      const keys = t.transaction.message.accountKeys.map((k) => (typeof k === 'string' ? k : k.pubkey));
      expect(keys[0]).toBe(AGENT);
      const bal = lamportBalances(t);
      const lost = (a: string) => bal.get(a)!.pre - bal.get(a)!.post;
      const atas = (t.meta!.postTokenBalances ?? []).filter((b) => RESERVED.includes(b.owner!) && b.mint === SOL_MINT).map((b) => keys[b.accountIndex]!);
      expect(atas).toHaveLength(8);
      expect(atas.reduce((s, a) => s + lost(a), 0n)).toBe(BigInt(wsol));
      expect([...RESERVED, ...atas].reduce((s, a) => s + lost(a), 0n)).toBe(BigInt(reserved));
      const gained = bal.get(AGENT)!.post - bal.get(AGENT)!.pre;
      expect(gained).toBe(BigInt(agent));
      expect(BigInt(reserved) - gained).toBe(BigInt(fee));
      expect((t.meta as unknown as { fee: number }).fee).toBe(fee);
    }
  });

  it('mayhem 12-03 = 723.692717337 SOL from tx 5mWpRNm1 (the reserved accounts\' decrease; the agent nets 723.692702762 after its fee)', async () => {
    const chain = mayhemChain([sweepRow('2026-12-04'), agentTrade('trade_after', B('2026-12-04') + 3), agentTrade('trade_before', firstSlotAt(dayStartSec('2026-12-04') - 10) - 1)]);
    const r = mayhemSettled(chain, { now: '2026-12-04T03:00:00.000Z', stored: ['2026-12-01', '2026-12-02'] });
    const v = (await r.result) as Series;
    expect(v.points.map((p) => p.day)).toEqual(['2026-12-03']);
    const p = v.points[0]!;
    expect(p.amount).toBe(723.692717337);
    expect(p.value).toBeCloseTo(723.692717337 * 56.2869, 6);
    expect(p.slice).toEqual({
      basis: 'sweep_fees', signature: MAYHEM['2026-12-03'].sig, slot: B('2026-12-04') + 1, block_time: '2026-12-04T00:00:00Z',
      reserved_decrease_lamports: 723_692_717_337, wsol_lamports: 22_591_319_915, wsol_accounts: 8, agent_inflow_lamports: 723_692_702_762, tx_fee_lamports: 14_575,
      scanned_txs: 2, window_slots: [firstSlotAt(dayStartSec('2026-12-04') - 10), firstSlotAt(dayStartSec('2026-12-04') + 60)],
      usdc_sweeps: { count: 0, usdc: 0, usdc_raw: 0, signatures: [], window_slots: [firstSlotAt(dayStartSec('2026-12-03') + 1800), firstSlotAt(dayStartSec('2026-12-04') + 1800)], probe_txs: 0 },
    });
    expect(v.token).toEqual({ tokenRef: SOL_REF, symbol: 'SOL', decimals: 9, coingeckoId: null });
    expect(r.storedAsked).toEqual([MAYHEM_METRIC]);
    // Day 12-03 is priced on its own hours; its sweep sits at 12-04 00:00Z.
    expect(r.priceAsked).toEqual([{ ref: SOL_REF, fromMs: Date.parse('2026-12-03T00:00:00Z'), toMs: Date.parse('2026-12-04T00:00:00Z') }]);
    expect(v.detail).toMatch(/agent nets 723692702762/);
    expect(v.detail).not.toContain('SECRETKEY');
    const asked = r.http.calls.filter((c) => (c.body as { method: string }).method === 'getTransaction').map((c) => (c.body as { params: [string] }).params[0]);
    expect(asked).not.toContain('trade_before');
  });

  it('three fixture days in one backfill, each to the lamport', async () => {
    const chain = mayhemChain([sweepRow('2026-12-04'), sweepRow('2026-12-05'), sweepRow('2026-12-06')]);
    const v = (await mayhemSettled(chain, { now: '2026-12-06T03:00:00.000Z', backfillDays: 3 }).result) as Series;
    expect(v.points.map((p) => p.day)).toEqual(['2026-12-03', '2026-12-04', '2026-12-05']);
    expect(v.points.map((p) => p.amount)).toEqual([723.692717337, 895.67332225, 758.679885741]);
    expect(v.points.map((p) => (p.slice as { agent_inflow_lamports: number }).agent_inflow_lamports)).toEqual([723_692_702_762, 895_673_306_269, 758_679_873_403]);
  });

  it('a backfill reaching before valid_from (the line\'s first day) plans only from it (final review M1)', async () => {
    const chain = mayhemChain([sweepRow('2026-12-06')]);
    const v = (await mayhemSettled(chain, { now: '2026-12-06T03:00:00.000Z', stored: [], backfillDays: 30, explicitBackfill: true, params: { ...mayhemParams(), valid_from: '2026-12-05T00:00:00Z' } }).result) as Series;
    expect(v.points.map((p) => p.day)).toEqual(['2026-12-05']);
    expect(v.detail).toMatch(/29 days before valid_from 2026-12-05T00:00:00Z not written/);
    const none = mayhemSettled(mayhemChain([sweepRow('2026-12-06')]), { ...DAY5, params: { ...mayhemParams(), valid_from: '2026-12-06T00:00:00Z' } });
    await expect(none.result).rejects.toThrow(/pump: no day of the window starts on or after valid_from 2026-12-06T00:00:00Z/);
    expect(none.http.calls).toHaveLength(0);
  });

  it('no sweep at 00:00Z fails, never 0', async () => {
    const chain = mayhemChain([agentTrade('trade_at', B('2026-12-06') + 1)]);
    await expect(mayhemSettled(chain, DAY5).result).rejects.toThrow(new RegExp(`pump: no Mayhem SweepFees by ${AGENT} for 2026-12-05 \\(none of its 1 successful txs in \\[2026-12-05T23:59:50Z, 2026-12-06T00:01:00Z\\), slots ${firstSlotAt(dayStartSec('2026-12-06') - 10)}\\.\\.`));
  });

  it('on-time sweeps raise no advisory and carry no late_seconds or early_seconds (R35, R36)', async () => {
    const chain = mayhemChain([sweepRow('2026-12-04'), sweepRow('2026-12-05'), sweepRow('2026-12-06')]);
    const v = (await mayhemSettled(chain, { now: '2026-12-06T03:00:00.000Z', backfillDays: 3 }).result) as Series;
    expect(v.points).toHaveLength(3);
    for (const p of v.points) {
      expect(p.slice).not.toHaveProperty('late_seconds');
      expect(p.slice).not.toHaveProperty('early_seconds');
    }
    expect(v.warnings).toBeUndefined();
    expect(v.detail).not.toMatch(/ s (late|early) \(R3[56]\)/);
  });

  // R35: on 2026-10-28 the agent signed the day's sweep 4 s late (4k9aVRSx, slot 462670885, 2026-10-29T00:00:04Z; no
  // skipped slot: blocks every ~0.4 s from 00:00:00Z). A sweep anywhere in [B(d+1) second, +60 s) is the day's, advised
  // (R36 widened the window to start 10 s before: the early side is below).
  describe('a late sweep (R35)', () => {
    const LATE = tx('mayhem_sweep_at_2026-10-29T00Z_late');
    const LATE_SIG = '4k9aVRSxhNz7DgM5pkGCankZfgRmi9yEFHmmCN3tyFD9M2WsbB7d7TThaQ3sARJhMmeVpCRYxBazBP2ub7DQVKp4';
    const AGENT_NET = 317_954_856_909n;
    const FEE = 14_730;
    const DAY28 = { now: '2026-10-29T03:00:00.000Z', stored: ['2026-10-26', '2026-10-27'] };
    const lateRow = (o: Partial<AgentRow> = {}): AgentRow => ({ body: LATE, slot: B('2026-10-29') + 10, ...o });

    it('the fixture: the agent\'s SweepFees 4 s after 10-29 00:00:00Z draining the 8 reserved and their WSOL ATAs', () => {
      expect(LATE.transaction.signatures[0]).toBe(LATE_SIG);
      expect(LATE.slot).toBe(462_670_885);
      expect(LATE.blockTime).toBe(dayStartSec('2026-10-29') + 4);
      expect(LATE.meta!.logMessages).toContain('Program log: Instruction: SweepFees');
      expect(accountKeysOf(LATE)[0]).toBe(AGENT);
      const bal = lamportBalances(LATE);
      expect(bal.get(AGENT)!.post - bal.get(AGENT)!.pre).toBe(AGENT_NET);
      expect((LATE.meta as unknown as { fee: number }).fee).toBe(FEE);
    });

    it('10-28 = the agent\'s +317.954856909 SOL plus its 14730-lamport fee (R18), with the advisory', async () => {
      const v = (await mayhemSettled(mayhemChain([lateRow()]), DAY28).result) as Series;
      expect(v.points.map((p) => p.day)).toEqual(['2026-10-28']);
      const p = v.points[0]!;
      expect(p.amount).toBe(317.954871639);
      expect(p.value).toBeCloseTo(317.954871639 * 56.2869, 6);
      expect(p.slice).toMatchObject({
        signature: LATE_SIG, block_time: '2026-10-29T00:00:04Z', late_seconds: 4,
        reserved_decrease_lamports: 317_954_871_639, agent_inflow_lamports: Number(AGENT_NET), tx_fee_lamports: FEE,
      });
      expect(v.warnings).toEqual([{
        dedupeKey: 'pump:mayhem_late_sweep:2026-10-28',
        detail: { day: '2026-10-28', signature: LATE_SIG, block_time: '2026-10-29T00:00:04Z', late_seconds: 4, note: expect.stringMatching(/R35/) },
      }]);
      expect(v.detail).toContain(`${LATE_SIG.slice(0, 8)} 317954871639 lamports`);
      expect(v.detail).toContain('4 s late');
    });

    // The bounds: [boundary second − 10 s, +60 s) (R35, R36). The fixture moved in time (its slot stays in the scanned window).
    for (const [offset, ok] of [[0, true], [1, true], [59, true], [60, false], [61, false], [-1, true], [-10, true], [-11, false]] as const) {
      it(`a sweep at ${offset} s ${ok ? 'is the day\'s' : 'fails'}`, async () => {
        const r = mayhemSettled(mayhemChain([lateRow({ blockTime: dayStartSec('2026-10-29') + offset })]), DAY28);
        if (ok) {
          const v = (await r.result) as Series;
          expect(v.points[0]!.amount).toBe(317.954871639);
          if (offset === 0) {
            expect(v.points[0]!.slice).not.toHaveProperty('late_seconds');
            expect(v.points[0]!.slice).not.toHaveProperty('early_seconds');
            expect(v.warnings).toBeUndefined();
          } else if (offset > 0) {
            expect(v.points[0]!.slice).toMatchObject({ late_seconds: offset });
            expect(v.points[0]!.slice).not.toHaveProperty('early_seconds');
            expect(v.warnings?.map((w) => w.dedupeKey)).toEqual(['pump:mayhem_late_sweep:2026-10-28']);
          } else {
            expect(v.points[0]!.slice).toMatchObject({ early_seconds: -offset });
            expect(v.points[0]!.slice).not.toHaveProperty('late_seconds');
            expect(v.warnings?.map((w) => w.dedupeKey)).toEqual(['pump:mayhem_early_sweep:2026-10-28']);
          }
        } else {
          const at = new Date((dayStartSec('2026-10-29') + offset) * 1000).toISOString().replace('.000Z', 'Z');
          await expect(r.result).rejects.toThrow(
            new RegExp(`pump: the Mayhem SweepFees for 2026-10-28 \\(${LATE_SIG}\\) is at ${at}, not in \\[2026-10-28T23:59:50Z, 2026-10-29T00:01:00Z\\) \\(R35, R36`),
          );
        }
      });
    }

    it('a sweep with no block time fails', async () => {
      const t = clone(LATE);
      (t as { blockTime: unknown }).blockTime = null;
      await expect(mayhemSettled(mayhemChain([lateRow({ body: t })]), DAY28).result).rejects.toThrow(/pump: the Mayhem SweepFees for 2026-10-28 \(4k9aVRSx\w+\) is at no block time, not in/);
    });
  });

  // R36: on 2026-10-18 the agent signed the day's SOL sweep 1 s EARLY (5J6Nstq, slot 458626069, 10-18T23:59:59Z, one
  // slot before B(10-19) = 458626070) and its USDC sweep 44HPfnD at 10-19T00:00:01Z. The window opens 10 s before
  // 00:00:00Z: [boundary at −10 s, boundary at +60 s); an early sweep is the day's, advised.
  describe('an early sweep (R36)', () => {
    const EARLY = tx('mayhem_sweep_at_2026-10-19T00Z_early');
    const PAIR = tx('mayhem_usdc_sweep_at_2026-10-19T00Z_early_pair');
    const EARLY_SIG = '5J6Nstq1X16Z4e4g26kLCPiB842ZbyeTyhYCokMKcdHrU15EaVwrYW6LnqtQ3dFLLpGzh7vfxB9rMaMFSaDiukJk';
    const PAIR_SIG = '44HPfnDXTCSyXAvjVEbBXHyYooXSdekRaj1uE9mscx6Wx18qPaVLkUbHoqDCDANEygfrcsqxpW84qhJwRsXVehxg';
    const DROP = 372_872_563_660;
    const AGENT_NET = 372_872_551_228n;
    const FEE = 12_432;
    const USDC_RAW = 1_019_270_372;
    const PRICE = 56.2869;
    const AT = dayStartSec('2026-10-19');
    const DAY18 = { now: '2026-10-19T03:00:00.000Z', stored: ['2026-10-16', '2026-10-17'] };
    // On the fake chain B(10-19) − 1 is at 23:59:59Z (as on chain), B + 5 at 00:00:01Z.
    const earlyRow = (o: Partial<AgentRow> = {}): AgentRow => ({ body: EARLY, slot: B('2026-10-19') - 1, ...o });
    const pairRow = (o: Partial<AgentRow> = {}): AgentRow => ({ body: PAIR, slot: B('2026-10-19') + 5, ...o });

    it('the fixtures: the SOL SweepFees 1 s before 10-19 00:00:00Z draining the reserved set; the USDC one 1 s after', () => {
      expect(EARLY.transaction.signatures[0]).toBe(EARLY_SIG);
      expect(EARLY.slot).toBe(458_626_069);
      expect(EARLY.blockTime).toBe(AT - 1);
      expect(EARLY.meta!.logMessages).toContain('Program log: Instruction: SweepFees');
      expect(accountKeysOf(EARLY)[0]).toBe(AGENT);
      const bal = lamportBalances(EARLY);
      expect(bal.get(AGENT)!.post - bal.get(AGENT)!.pre).toBe(AGENT_NET);
      expect((EARLY.meta as unknown as { fee: number }).fee).toBe(FEE);
      expect(PAIR.transaction.signatures[0]).toBe(PAIR_SIG);
      expect(PAIR.slot).toBe(458_626_075);
      expect(PAIR.blockTime).toBe(AT + 1);
      expect(PAIR.meta!.logMessages).toContain('Program log: Instruction: SweepFees');
      expect(naturalTime(B('2026-10-19') - 1)).toBe(AT - 1);
      expect(naturalTime(B('2026-10-19') + 5)).toBe(AT + 1);
    });

    it('10-18 = P_SOL × 372.872563660 + 1019.270372 USDC, with early_seconds 1 and the advisory', async () => {
      const v = (await mayhemSettled(mayhemChain([earlyRow(), pairRow()]), DAY18).result) as Series;
      expect(v.points.map((p) => p.day)).toEqual(['2026-10-18']);
      const p = v.points[0]!;
      expect(p.value).toBeCloseTo(372.87256366 * PRICE + 1019.270372, 6);
      expect(p.amount).toBeCloseTo(372.87256366 + 1019.270372 / PRICE, 9);
      expect(p.slice).toMatchObject({
        signature: EARLY_SIG, slot: B('2026-10-19') - 1, block_time: '2026-10-18T23:59:59Z', early_seconds: 1,
        reserved_decrease_lamports: DROP, agent_inflow_lamports: Number(AGENT_NET), tx_fee_lamports: FEE, scanned_txs: 2,
        window_slots: [firstSlotAt(AT - 10), firstSlotAt(AT + 60)],
        usdc_sweeps: { count: 1, usdc: 1019.270372, usdc_raw: USDC_RAW, signatures: [PAIR_SIG] },
      });
      expect(p.slice).not.toHaveProperty('late_seconds');
      expect(v.warnings).toEqual([{
        dedupeKey: 'pump:mayhem_early_sweep:2026-10-18',
        detail: { day: '2026-10-18', signature: EARLY_SIG, block_time: '2026-10-18T23:59:59Z', early_seconds: 1, note: expect.stringMatching(/R36/) },
      }]);
      expect(v.detail).toContain(`2026-10-18 tx ${EARLY_SIG.slice(0, 8)} ${DROP} lamports (agent nets ${AGENT_NET}, fee ${FEE})`);
      expect(v.detail).toContain('1 s early (R36)');
    });

    it('a sweep at −10 s (the window\'s first slot) is the day\'s', async () => {
      const v = (await mayhemSettled(mayhemChain([earlyRow({ slot: firstSlotAt(AT - 10), blockTime: AT - 10 }), pairRow()]), DAY18).result) as Series;
      expect(naturalTime(firstSlotAt(AT - 10))).toBe(AT - 10);
      expect(v.points[0]!.slice).toMatchObject({ early_seconds: 10, block_time: '2026-10-18T23:59:50Z' });
      expect(v.warnings?.map((w) => w.dedupeKey)).toEqual(['pump:mayhem_early_sweep:2026-10-18']);
    });

    it('a sweep at −11 s (the slot before the window) is not taken: the day fails with no SOL sweep', async () => {
      const slot = firstSlotAt(AT - 10) - 1;
      expect(naturalTime(slot)).toBe(AT - 11);
      const r = mayhemSettled(mayhemChain([earlyRow({ slot, blockTime: AT - 11 }), pairRow()]), DAY18);
      await expect(r.result).rejects.toThrow(
        new RegExp(`pump: no Mayhem SweepFees by ${AGENT} for 2026-10-18 changed the lamports or WSOL of the reserved set: no SOL sweep .*1 USDC-only: ${PAIR_SIG}; 1 successful txs in \\[2026-10-18T23:59:50Z, 2026-10-19T00:01:00Z\\), slots ${firstSlotAt(AT - 10)}\\.\\.`),
      );
      const asked = r.http.calls.filter((c) => (c.body as { method: string }).method === 'getTransaction').map((c) => (c.body as { params: [string] }).params[0]);
      expect(asked).not.toContain(EARLY_SIG);
    });

    it('adjacent days do not share a sweep: 10-17 on time and 10-18 early in one backfill, each its own; one at −11 s is taken by neither', async () => {
      // Day 10-17's sweep: a real on-time one moved to 10-18 00:00:00Z (its first slot after B).
      const on17 = sweepRow('2026-12-04', { slot: B('2026-10-18') + 1, blockTime: AT - 86400 });
      const v = (await mayhemSettled(mayhemChain([on17, earlyRow(), pairRow()]), { now: '2026-10-19T03:00:00.000Z', stored: ['2026-10-16'] }).result) as Series;
      expect(v.points.map((p) => p.day)).toEqual(['2026-10-17', '2026-10-18']);
      expect(v.points.map((p) => (p.slice as { signature: string }).signature)).toEqual([MAYHEM['2026-12-03'].sig, EARLY_SIG]);
      expect(v.points[0]!.slice).toMatchObject({ scanned_txs: 1, usdc_sweeps: { count: 0 } });
      expect(v.points[0]!.slice).not.toHaveProperty('early_seconds');
      const [w17, w18] = v.points.map((p) => (p.slice as { window_slots: [number, number] }).window_slots);
      expect(w17![1]).toBeLessThan(w18![0]);
      // 10-18's SOL sweep 11 s early: before 10-18's window, long after 10-17's — neither day takes it.
      const at11 = firstSlotAt(AT - 10) - 1;
      const r = mayhemSettled(mayhemChain([on17, earlyRow({ slot: at11, blockTime: AT - 11 }), pairRow()]), { now: '2026-10-19T03:00:00.000Z', stored: ['2026-10-16'] });
      await expect(r.result).rejects.toThrow(/pump: no Mayhem SweepFees by \w+ for 2026-10-18 changed the lamports or WSOL of the reserved set: no SOL sweep/);
    });
  });

  it('more than one sweep in the window fails naming the day', async () => {
    const chain = mayhemChain([sweepRow('2026-12-06'), sweepRow('2026-12-06', { slot: B('2026-12-06') + 40, sig: 'second_sweep' })]);
    await expect(mayhemSettled(chain, DAY5).result).rejects.toThrow(/pump: 2 Mayhem SweepFees txs for 2026-12-05 .*second_sweep/);
  });

  // R29/R34: the live 12-02 00:00Z window holds two SweepFees by the agent: the SOL sweep 46GsThiG and, 9 s later, the
  // USDC sweep QGfpb13n (no lamports or WSOL of the reserved set; the 8 reserved recipients' USDC ATAs → the agent's USDC
  // ATA 65J3zU…, 488.832069 USDC; the agent pays its 8058-lamport fee). R34: the day counts both, the USDC at par.
  describe('the daily USDC sweep in the window (R34, live 2026-12-02T00Z)', () => {
    const REAL = tx('mayhem_sweep_at_2026-12-02T00Z_real');
    const NOOP = tx('mayhem_sweep_at_2026-12-02T00Z_noop');
    const realSig = REAL.transaction.signatures[0]!;
    const noopSig = NOOP.transaction.signatures[0]!;
    const realRow = (o: Partial<AgentRow> = {}): AgentRow => ({ body: REAL, slot: B('2026-12-02') + 1, ...o });
    const noopRow = (o: Partial<AgentRow> = {}): AgentRow => ({ body: NOOP, slot: B('2026-12-02') + 43, ...o });
    /** Day 12-01 alone (its sweep at 12-02 00:00Z). */
    const DAY1 = { now: '2026-12-02T03:00:00.000Z', stored: ['2026-11-29', '2026-11-30'] };
    // The real sweep's drop of the 8 reserved recipients and their WSOL ATAs, from the fixture.
    const realDrop = (() => {
      const bal = lamportBalances(REAL);
      const keys = accountKeysOf(REAL);
      const atas = (REAL.meta!.postTokenBalances ?? []).filter((b) => RESERVED.includes(b.owner!) && b.mint === SOL_MINT).map((b) => keys[b.accountIndex]!);
      return [...RESERVED, ...atas].reduce((s, a) => s + (bal.get(a)!.pre - bal.get(a)!.post), 0n);
    })();
    /** Σ pre − post of `mint` token balances owned by `owners` (a side without a balance = 0). */
    const tokenDrop = (t: SolanaFullTx, mint: string, owners: readonly string[]) => {
      const sum = (bs: NonNullable<SolanaFullTx['meta']>['preTokenBalances']) => (bs ?? []).filter((b) => b.mint === mint && owners.includes(b.owner!)).reduce((s, b) => s + BigInt(b.uiTokenAmount.amount), 0n);
      return sum(t.meta!.preTokenBalances) - sum(t.meta!.postTokenBalances);
    };
    const USDC_SWEPT = 488_832_069n;
    const PRICE = 56.2869;
    /** A copy of the USDC sweep that moves no USDC (each post amount = its pre): a true no-op re-sweep. */
    const trueNoop = () => {
      const t = clone(NOOP);
      for (const b of t.meta!.postTokenBalances!) b.uiTokenAmount.amount = t.meta!.preTokenBalances!.find((x) => x.accountIndex === b.accountIndex)!.uiTokenAmount.amount;
      return t;
    };
    const usdcBalance = (owner: string, accountIndex: number, amount: string, mint = USDC_MINT) => ({ ...NOOP.meta!.preTokenBalances![0]!, owner, mint, accountIndex, uiTokenAmount: { ...NOOP.meta!.preTokenBalances![0]!.uiTokenAmount, amount } });

    it('the fixtures: the SOL sweep drains the reserved set into the agent; the USDC sweep moves only USDC (reserved drop = agent gain) and the agent\'s fee', () => {
      expect(REAL.blockTime).toBe(dayStartSec('2026-12-02'));
      expect(realDrop).toBe(782_163_680_193n);
      const agentGain = lamportBalances(REAL).get(AGENT)!;
      expect(agentGain.post - agentGain.pre).toBe(782_163_670_571n);
      expect(realDrop - (agentGain.post - agentGain.pre)).toBe(BigInt((REAL.meta as unknown as { fee: number }).fee));
      expect(tokenDrop(REAL, USDC_MINT, RESERVED)).toBe(0n);
      expect(NOOP.meta!.logMessages).toContain('Program log: Instruction: SweepFees');
      const moved = [...lamportBalances(NOOP)].filter(([, b]) => b.pre !== b.post);
      expect(moved).toEqual([[AGENT, { pre: expect.any(BigInt), post: expect.any(BigInt) }]]);
      expect(moved[0]![1].pre - moved[0]![1].post).toBe(8058n);
      expect(tokenDrop(NOOP, USDC_MINT, RESERVED)).toBe(USDC_SWEPT);
      expect(tokenDrop(NOOP, USDC_MINT, [AGENT])).toBe(-USDC_SWEPT);
      const agentUsdc = NOOP.meta!.postTokenBalances!.find((b) => b.owner === AGENT && b.mint === USDC_MINT)!;
      expect(accountKeysOf(NOOP)[agentUsdc.accountIndex]).toBe('65J3zUhD3hkHDjQio8zxu6BDT8DNPNJbNjHjyXe5fRZQ');
    });

    for (const [order, rows] of [['SOL sweep first', () => [realRow(), noopRow()]], ['USDC sweep first', () => [noopRow({ slot: B('2026-12-02') + 1 }), realRow({ slot: B('2026-12-02') + 2 })]]] as const) {
      it(`the day = P_SOL × the SOL sweep's reserved drop + the USDC sweep's 488.832069 USDC at par; amount = value / P_SOL (${order})`, async () => {
        const v = (await mayhemSettled(mayhemChain(rows()), DAY1).result) as Series;
        expect(v.points.map((p) => p.day)).toEqual(['2026-12-01']);
        const p = v.points[0]!;
        expect(p.value).toBeCloseTo(782.163680193 * PRICE + 488.832069, 6);
        expect(p.amount).toBeCloseTo(782.163680193 + 488.832069 / PRICE, 9);
        expect(p.slice).toMatchObject({
          basis: 'sweep_fees', signature: realSig, reserved_decrease_lamports: Number(realDrop), agent_inflow_lamports: 782_163_670_571,
          tx_fee_lamports: (REAL.meta as unknown as { fee: number }).fee, scanned_txs: 2,
          usdc_sweeps: { count: 1, usdc: 488.832069, usdc_raw: Number(USDC_SWEPT), signatures: [noopSig] },
        });
        expect(p.slice).not.toHaveProperty('noop_sweeps');
        expect(p.slice).not.toHaveProperty('noop_signatures');
        expect(v.warnings).toBeUndefined();
        expect(v.detail).toContain(`2026-12-01 tx ${realSig.slice(0, 8)} 782163680193 lamports`);
        expect(v.detail).toContain(`+ 488.832069 USDC in 1 USDC sweep (${noopSig.slice(0, 8)})`);
      });
    }

    it('a tx moving both SOL and USDC is counted by both parts', async () => {
      const t = clone(REAL);
      const m = t.meta!;
      const keys = accountKeysOf(NOOP);
      // Graft the USDC sweep's token balances onto the SOL sweep at fresh indices (appended keys).
      const base = t.transaction.message.accountKeys.length;
      const usdc = (NOOP.meta!.preTokenBalances ?? []).map((b) => b.accountIndex);
      for (const i of usdc) {
        (t.transaction.message.accountKeys as string[]).push(keys[i]!);
        m.preBalances.push(NOOP.meta!.preBalances[i]!);
        m.postBalances.push(NOOP.meta!.postBalances[i]!);
      }
      const at = (i: number) => base + usdc.indexOf(i);
      m.preTokenBalances!.push(...NOOP.meta!.preTokenBalances!.map((b) => ({ ...b, accountIndex: at(b.accountIndex) })));
      m.postTokenBalances!.push(...NOOP.meta!.postTokenBalances!.map((b) => ({ ...b, accountIndex: at(b.accountIndex) })));
      const v = (await mayhemSettled(mayhemChain([{ body: t, slot: B('2026-12-02') + 1 }]), DAY1).result) as Series;
      expect(v.points[0]!.value).toBeCloseTo(782.163680193 * PRICE + 488.832069, 6);
      expect(v.points[0]!.slice).toMatchObject({ signature: realSig, reserved_decrease_lamports: Number(realDrop), usdc_sweeps: { count: 1, usdc_raw: Number(USDC_SWEPT), signatures: [realSig] } });
    });

    it('a USDC sweep whose reserved USDC drop is not the agent\'s USDC gain exactly fails the day naming the tx', async () => {
      for (const delta of [1n, -1n]) {
        const t = clone(NOOP);
        const b = t.meta!.postTokenBalances!.find((x) => x.owner === AGENT && x.mint === USDC_MINT)!;
        b.uiTokenAmount.amount = String(BigInt(b.uiTokenAmount.amount) + delta);
        await expect(mayhemSettled(mayhemChain([realRow(), { body: t, slot: B('2026-12-02') + 43 }]), DAY1).result).rejects.toThrow(
          new RegExp(`pump: the Mayhem USDC SweepFees for 2026-12-01 \\(${noopSig}\\): the agent ${AGENT}'s USDC accounts gained ${USDC_SWEPT + delta}, not the reserved recipients' USDC drop ${USDC_SWEPT} \\(R34\\)`),
        );
      }
    });

    it('a reserved USDC account that gains fails naming it', async () => {
      const t = clone(NOOP);
      const b = t.meta!.postTokenBalances!.find((x) => x.owner === RESERVED[2] && x.mint === USDC_MINT)!;
      b.uiTokenAmount.amount = '999999999';
      await expect(mayhemSettled(mayhemChain([realRow(), { body: t, slot: B('2026-12-02') + 43 }]), DAY1).result).rejects.toThrow(
        new RegExp(`pump: the Mayhem USDC SweepFees for 2026-12-01 \\(${noopSig}\\): USDC account \\w+ of mayhem_reserved_3 gained \\d+`),
      );
    });

    it('a USDC drop on an account the reserved set does not own is ignored; so is a reserved account of another mint', async () => {
      const stranger = 'Pre8AREmFPtoJFT8mQSXQLh56cwJmM7CFDRuoGBZiUP';
      // Owner filter: a USDC balance of a non-reserved owner that drops (no agent gain for it).
      const owner = clone(NOOP);
      owner.meta!.preTokenBalances!.push(usdcBalance(stranger, 3, '5000000'));
      owner.meta!.postTokenBalances!.push(usdcBalance(stranger, 3, '0'));
      // Mint filter: a reserved recipient's account of another mint that drops.
      const mint = clone(NOOP);
      mint.meta!.preTokenBalances!.push(usdcBalance(RESERVED[0]!, 3, '7000000', 'pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn'));
      mint.meta!.postTokenBalances!.push(usdcBalance(RESERVED[0]!, 3, '0', 'pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn'));
      for (const t of [owner, mint]) {
        const v = (await mayhemSettled(mayhemChain([realRow(), { body: t, slot: B('2026-12-02') + 43 }]), DAY1).result) as Series;
        expect(v.points[0]!.slice).toMatchObject({ usdc_sweeps: { count: 1, usdc_raw: Number(USDC_SWEPT), signatures: [noopSig] } });
      }
      // Neither one alone makes a SweepFees a USDC sweep: with the reserved USDC unchanged it stays a no-op.
      for (const extra of [usdcBalance(stranger, 3, '5000000'), usdcBalance(RESERVED[0]!, 3, '7000000', 'pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn')]) {
        const t = trueNoop();
        t.meta!.preTokenBalances!.push(extra);
        t.meta!.postTokenBalances!.push({ ...extra, uiTokenAmount: { ...extra.uiTokenAmount, amount: '0' } });
        const v = (await mayhemSettled(mayhemChain([realRow(), { body: t, slot: B('2026-12-02') + 43 }]), DAY1).result) as Series;
        expect(v.points[0]!.slice).toMatchObject({ usdc_sweeps: { count: 0, usdc_raw: 0, signatures: [] }, noop_sweeps: 1, noop_signatures: [noopSig] });
      }
    });

    it('a window with the USDC sweep but no SOL sweep fails (R18), never USDC alone', async () => {
      await expect(mayhemSettled(mayhemChain([noopRow()]), DAY1).result).rejects.toThrow(
        new RegExp(`pump: no Mayhem SweepFees by ${AGENT} for 2026-12-01 changed the lamports or WSOL of the reserved set: no SOL sweep \\(a USDC-only sweep does not count as one\\) \\(1 USDC-only: ${noopSig}; 1 successful txs in \\[2026-12-01T23:59:50Z, 2026-12-02T00:01:00Z\\), slots`),
      );
    });

    it('a SweepFees moving neither SOL nor USDC of the reserved set is a no-op: ignored, counted and warned', async () => {
      const v = (await mayhemSettled(mayhemChain([realRow(), { body: trueNoop(), slot: B('2026-12-02') + 43 }]), DAY1).result) as Series;
      const p = v.points[0]!;
      expect(p.value).toBeCloseTo(782.163680193 * PRICE, 6);
      expect(p.amount).toBe(782.163680193);
      expect(p.slice).toMatchObject({ signature: realSig, usdc_sweeps: { count: 0, usdc: 0, usdc_raw: 0, signatures: [] }, noop_sweeps: 1, noop_signatures: [noopSig] });
      expect(v.warnings).toEqual([{ dedupeKey: 'pump:mayhem_noop_sweep:2026-12-01', detail: expect.objectContaining({ day: '2026-12-01', noop_sweeps: 1, signatures: [noopSig] }) }]);
      const note = (v.warnings![0]!.detail as { note: string }).note;
      expect(note).toBe('SweepFees txs that changed no lamports, WSOL or USDC of the reserved set: ignored (their tx fee is not a fee)');
      expect(v.detail).toContain(`1 no-op SweepFees ignored (${noopSig.slice(0, 8)})`);
      // Only a no-op in the window fails.
      await expect(mayhemSettled(mayhemChain([{ body: trueNoop(), slot: B('2026-12-02') + 43 }]), DAY1).result).rejects.toThrow(
        new RegExp(`pump: no Mayhem SweepFees by ${AGENT} for 2026-12-01 changed the lamports or WSOL of the reserved set: no SOL sweep \\(a USDC-only sweep does not count as one\\) \\(1 no-op: ${noopSig}; 1 successful txs in \\[`),
      );
    });

    it('a day with only its SOL sweep has no USDC, no noop_sweeps and no warning', async () => {
      const v = (await mayhemSettled(mayhemChain([realRow()]), DAY1).result) as Series;
      expect(v.points[0]!.amount).toBe(782.163680193);
      expect(v.points[0]!.slice).toMatchObject({ usdc_sweeps: { count: 0, usdc: 0, usdc_raw: 0, signatures: [] } });
      expect(v.points[0]!.slice).not.toHaveProperty('noop_sweeps');
      expect(v.warnings).toBeUndefined();
    });

    it('two value-moving sweeps still fail naming both, a USDC sweep beside them or not', async () => {
      const chain = mayhemChain([realRow(), realRow({ slot: B('2026-12-02') + 30, sig: 'real_again' }), noopRow()]);
      await expect(mayhemSettled(chain, DAY1).result).rejects.toThrow(new RegExp(`pump: 2 Mayhem SweepFees txs for 2026-12-01 \\(${realSig}, real_again\\) change the lamports or WSOL of the reserved set`));
      // 12-04's and 12-05's real sweeps as a synthetic pair in one window.
      const pair = mayhemChain([sweepRow('2026-12-06'), sweepRow('2026-12-05', { slot: B('2026-12-06') + 20, blockTime: dayStartSec('2026-12-06') })]);
      await expect(mayhemSettled(pair, DAY5).result).rejects.toThrow(new RegExp(`pump: 2 Mayhem SweepFees txs for 2026-12-05 \\(${MAYHEM['2026-12-05'].sig}, ${MAYHEM['2026-12-04'].sig}\\)`));
    });

    it('two USDC sweeps in the window are summed, each checked', async () => {
      const v = (await mayhemSettled(mayhemChain([realRow(), noopRow(), noopRow({ slot: B('2026-12-02') + 50, sig: 'usdc_again' })]), DAY1).result) as Series;
      expect(v.points[0]!.slice).toMatchObject({ usdc_sweeps: { count: 2, usdc_raw: 2 * Number(USDC_SWEPT), signatures: [noopSig, 'usdc_again'] } });
      expect(v.points[0]!.value).toBeCloseTo(782.163680193 * PRICE + 2 * 488.832069, 6);
    });

    it('a USDC sweep the agent did not sign fails naming it', async () => {
      const t = clone(NOOP);
      (t.transaction.message.accountKeys as string[])[0] = 'Pre8AREmFPtoJFT8mQSXQLh56cwJmM7CFDRuoGBZiUP';
      await expect(mayhemSettled(mayhemChain([realRow(), { body: t, slot: B('2026-12-02') + 43 }]), DAY1).result).rejects.toThrow(
        new RegExp(`pump: the Mayhem USDC SweepFees for 2026-12-01 \\(${noopSig}\\) is not signed by the agent ${AGENT}`),
      );
    });

    // The classifier branch by branch (R29 review M1): each edited copy of the 12-02 txs trips exactly one branch.
    describe('which SweepFees change the reserved set, branch by branch', () => {
      const at0 = dayStartSec('2026-12-02');
      const ix = (t: SolanaFullTx, a: string) => accountKeysOf(t).indexOf(a);
      const wsolIx = (t: SolanaFullTx) => (t.meta!.postTokenBalances ?? []).filter((b) => b.mint === SOL_MINT && RESERVED.includes(b.owner!)).map((b) => b.accountIndex);
      const row = (body: SolanaFullTx, o: Partial<AgentRow> = {}): AgentRow => ({ body, slot: B('2026-12-02') + 1, ...o });
      /** The real sweep with `accounts`' lamports left unchanged; the agent receives that much less. */
      const keep = (t: SolanaFullTx, accounts: number[]): bigint => {
        const m = t.meta!;
        let kept = 0n;
        for (const i of accounts) {
          kept += BigInt(m.preBalances[i]! - m.postBalances[i]!);
          m.postBalances[i] = m.preBalances[i]!;
        }
        m.postBalances[0] = m.postBalances[0]! - Number(kept);
        return kept;
      };
      const reservedIx = (t: SolanaFullTx) => RESERVED.map((r) => ix(t, r));
      /** The real sweep moving only WSOL: the reserved recipients' own lamports do not change. */
      const wsolOnly = () => {
        const t = clone(REAL);
        return { t, drop: realDrop - keep(t, reservedIx(t)) };
      };
      /** WSOL accounts' token amounts left at their pre amounts. */
      const keepWsolAmounts = (t: SolanaFullTx) => {
        for (const b of t.meta!.postTokenBalances!) {
          if (b.mint === SOL_MINT && RESERVED.includes(b.owner!)) b.uiTokenAmount.amount = t.meta!.preTokenBalances!.find((p) => p.accountIndex === b.accountIndex)!.uiTokenAmount.amount;
        }
      };
      const wsolBalance = (owner: string, accountIndex: number, amount: string) => ({ ...REAL.meta!.preTokenBalances![0]!, owner, accountIndex, uiTokenAmount: { ...REAL.meta!.preTokenBalances![0]!.uiTokenAmount, amount } });
      const noopAt0 = () => {
        const t = clone(NOOP);
        t.blockTime = at0;
        return t;
      };

      it('a WSOL-only sweep (reserved recipients\' lamports unchanged) moves value: measured beside the no-op, never ignored', async () => {
        const { t, drop } = wsolOnly();
        expect(drop).toBe(BigInt(wsolIx(REAL).reduce((s, i) => s + REAL.meta!.preBalances[i]! - REAL.meta!.postBalances[i]!, 0)));
        const v = (await mayhemSettled(mayhemChain([row(t), row(trueNoop(), { slot: B('2026-12-02') + 43 })]), DAY1).result) as Series;
        expect(v.points[0]!.amount).toBe(Number(drop) / 1e9);
        expect(v.points[0]!.slice).toMatchObject({ signature: realSig, reserved_decrease_lamports: Number(drop), wsol_lamports: Number(drop), noop_sweeps: 1, noop_signatures: [noopSig] });
        // Beside a lamport-only sweep, two value-moving sweeps fail.
        const lamportsOnly = clone(REAL);
        keep(lamportsOnly, wsolIx(lamportsOnly));
        keepWsolAmounts(lamportsOnly);
        const both = mayhemChain([row(t), row(lamportsOnly, { slot: B('2026-12-02') + 2, sig: 'lamports_only' }), row(trueNoop(), { slot: B('2026-12-02') + 43 })]);
        await expect(mayhemSettled(both, DAY1).result).rejects.toThrow(new RegExp(`pump: 2 Mayhem SweepFees txs for 2026-12-01 \\(${realSig}, lamports_only\\) change the lamports or WSOL of the reserved set`));
      });

      it('a lamport-only sweep (no WSOL moved) moves value: measured alone', async () => {
        const t = clone(REAL);
        const wsol = keep(t, wsolIx(t));
        keepWsolAmounts(t);
        const v = (await mayhemSettled(mayhemChain([row(t)]), DAY1).result) as Series;
        expect(v.points[0]!.slice).toMatchObject({ reserved_decrease_lamports: Number(realDrop - wsol), wsol_lamports: 0, wsol_accounts: 8 });
      });

      it('a WSOL account\'s lamports changing with its WSOL unchanged counts as a change: measured, so its fault is reported', async () => {
        const { t } = wsolOnly();
        keepWsolAmounts(t);
        await expect(mayhemSettled(mayhemChain([row(t)]), DAY1).result).rejects.toThrow(new RegExp(`pump: the Mayhem SweepFees for 2026-12-01 \\(${realSig}\\): WSOL account \\w+ of mayhem_reserved_\\d lost [1-9]\\d* lamports but 0 WSOL`));
      });

      it('a WSOL amount change with no lamport change counts as a change (both sides, or one side only)', async () => {
        const t = clone(REAL);
        keep(t, [...reservedIx(t), ...wsolIx(t)]);
        await expect(mayhemSettled(mayhemChain([row(t)]), DAY1).result).rejects.toThrow(new RegExp(`pump: the Mayhem SweepFees for 2026-12-01 \\(${realSig}\\): WSOL account \\w+ of mayhem_reserved_\\d lost 0 lamports but [1-9]\\d* WSOL`));
        // One account with a pre token balance only, every amount and lamport otherwise unchanged.
        const oneSided = clone(t);
        keepWsolAmounts(oneSided);
        const gone = oneSided.meta!.postTokenBalances!.findIndex((b) => b.mint === SOL_MINT && b.owner === RESERVED[0]);
        oneSided.meta!.postTokenBalances!.splice(gone, 1);
        await expect(mayhemSettled(mayhemChain([row(oneSided)]), DAY1).result).rejects.toThrow(/WSOL account \w+ of mayhem_reserved_1 has no post token balance but holds [1-9]\d* lamports/);
      });

      it('token balances that are not a list count as a change: beside the real sweep two fail; alone, the read fails naming the tx', async () => {
        const t = noopAt0();
        (t.meta as unknown as { preTokenBalances: unknown }).preTokenBalances = {};
        await expect(mayhemSettled(mayhemChain([realRow(), row(t, { slot: B('2026-12-02') + 43 })]), DAY1).result).rejects.toThrow(new RegExp(`pump: 2 Mayhem SweepFees txs for 2026-12-01 \\(${realSig}, ${noopSig}\\)`));
        await expect(mayhemSettled(mayhemChain([row(t)]), DAY1).result).rejects.toThrow(new RegExp(`pump: the Mayhem SweepFees for 2026-12-01 \\(${noopSig}\\): its pre token balances are not a list`));
      });

      it('a reserved WSOL balance naming a bad account index counts as a change: beside the real sweep two fail; alone, the read fails naming the tx', async () => {
        const t = noopAt0();
        t.meta!.preTokenBalances!.push(wsolBalance(RESERVED[0]!, 99, '0'));
        t.meta!.postTokenBalances!.push(wsolBalance(RESERVED[0]!, 99, '0'));
        await expect(mayhemSettled(mayhemChain([realRow(), row(t, { slot: B('2026-12-02') + 43 })]), DAY1).result).rejects.toThrow(new RegExp(`pump: 2 Mayhem SweepFees txs for 2026-12-01 \\(${realSig}, ${noopSig}\\)`));
        await expect(mayhemSettled(mayhemChain([row(t)]), DAY1).result).rejects.toThrow(new RegExp(`pump: the Mayhem SweepFees for 2026-12-01 \\(${noopSig}\\): a pre token balance names account index 99, not one of its 26 keys`));
      });

      it('a WSOL account owned outside the reserved set changing in the USDC sweep keeps it a USDC sweep, not a SOL one', async () => {
        const t = clone(NOOP);
        t.meta!.preTokenBalances!.push(wsolBalance(AGENT, 2, '5'));
        t.meta!.postTokenBalances!.push(wsolBalance(AGENT, 2, '0'));
        const v = (await mayhemSettled(mayhemChain([realRow(), row(t, { slot: B('2026-12-02') + 43 })]), DAY1).result) as Series;
        expect(v.points[0]!.slice).toMatchObject({ signature: realSig, reserved_decrease_lamports: Number(realDrop), usdc_sweeps: { count: 1, signatures: [noopSig] } });
        expect(v.points[0]!.slice).not.toHaveProperty('noop_sweeps');
      });
    });

    // R18 (R29 review M3): the agent receives the reserved set's lamport drop, less the tx fee when it pays it.
    describe('the agent\'s inflow is the reserved drop less its fee (R18)', () => {
      it('a USDC-only sweep at 00:00:00Z whose fee a reserved recipient pays, on a day without a SOL sweep, fails rather than storing 8058 lamports', async () => {
        const t = clone(NOOP);
        t.blockTime = dayStartSec('2026-12-02');
        const keys = t.transaction.message.accountKeys as string[];
        const m = t.meta!;
        const payer = keys.indexOf(RESERVED[0]!);
        // The reserved recipient becomes the fee payer (key 0), the agent the second signer.
        for (const xs of [keys, m.preBalances, m.postBalances] as unknown[][]) [xs[0], xs[1], xs[payer]] = [xs[payer], xs[0], xs[1]];
        (t.transaction.message as unknown as { header: { numRequiredSignatures: number } }).header.numRequiredSignatures = 2;
        m.postBalances[1] = m.preBalances[1]!; // the agent pays nothing
        m.postBalances[0] = m.preBalances[0]! - 8058; // the reserved payer pays the fee
        await expect(mayhemSettled(mayhemChain([{ body: t, slot: B('2026-12-02') + 1 }]), DAY1).result).rejects.toThrow(
          new RegExp(`pump: the Mayhem SweepFees for 2026-12-01 \\(${noopSig}\\): the agent ${AGENT} received 0 lamports, not the reserved set's lamport drop 8058 \\(the fee payer is ${RESERVED[0]}\\)`),
        );
      });

      it('an agent inflow off by one lamport from drop − fee fails naming the tx', async () => {
        const t = clone(REAL);
        t.meta!.postBalances[0] = t.meta!.postBalances[0]! + 1;
        const fee = (REAL.meta as unknown as { fee: number }).fee;
        await expect(mayhemSettled(mayhemChain([{ body: t, slot: B('2026-12-02') + 1 }]), DAY1).result).rejects.toThrow(
          new RegExp(`pump: the Mayhem SweepFees for 2026-12-01 \\(${realSig}\\): the agent ${AGENT} received 782163670572 lamports, not the reserved set's lamport drop ${realDrop} less the ${fee}-lamport tx fee it pays`),
        );
      });
    });
  });

  it('a sweep the agent did not sign fails', async () => {
    const t = clone(mayhemSweep('2026-12-06'));
    t.transaction.message.accountKeys[0] = 'Pre8AREmFPtoJFT8mQSXQLh56cwJmM7CFDRuoGBZiUP';
    const chain = mayhemChain([{ body: t, slot: B('2026-12-06') + 1 }]);
    await expect(mayhemSettled(chain, DAY5).result).rejects.toThrow(new RegExp(`pump: the Mayhem SweepFees for 2026-12-05 \\(${MAYHEM['2026-12-05'].sig}\\) is not signed by the agent ${AGENT}`));
  });

  it('a WSOL ATA whose lamports and WSOL fall by different amounts fails naming it', async () => {
    const t = clone(mayhemSweep('2026-12-06'));
    const b = t.meta!.postTokenBalances!.find((x) => x.owner === RESERVED[0] && x.mint === SOL_MINT)!;
    b.uiTokenAmount.amount = String(BigInt(b.uiTokenAmount.amount) + 1n);
    const ata = (t.transaction.message.accountKeys[b.accountIndex] as string);
    await expect(mayhemSettled(mayhemChain([{ body: t, slot: B('2026-12-06') + 1 }]), DAY5).result).rejects.toThrow(new RegExp(`WSOL account ${ata} of mayhem_reserved_1 lost \\d+ lamports but \\d+ WSOL`));
  });

  it('a WSOL ATA closed in the sweep (no post token balance) counts its WSOL alone, absent = 0: the day is exact', async () => {
    const t = clone(mayhemSweep('2026-12-06'));
    const m = t.meta!;
    const at = m.postTokenBalances!.findIndex((x) => x.owner === RESERVED[0] && x.mint === SOL_MINT);
    const i = m.postTokenBalances![at]!.accountIndex;
    expect(m.postTokenBalances![at]!.uiTokenAmount.amount).toBe('0');
    const rent = m.postBalances[i]!;
    expect(rent).toBeGreaterThan(0);
    m.postTokenBalances!.splice(at, 1);
    m.postBalances[i] = 0;
    m.postBalances[0] = m.postBalances[0]! + rent; // the rent closes to the agent
    const v = (await mayhemSettled(mayhemChain([{ body: t, slot: B('2026-12-06') + 1 }]), DAY5).result) as Series;
    expect(v.points[0]!.amount).toBe(758.679885741);
    expect(v.points[0]!.slice).toMatchObject({ reserved_decrease_lamports: MAYHEM['2026-12-05'].reserved, wsol_lamports: MAYHEM['2026-12-05'].wsol, wsol_accounts: 8 });
    // A closed account keeps no lamports.
    const left = clone(t);
    left.meta!.postBalances[i] = 1;
    await expect(mayhemSettled(mayhemChain([{ body: left, slot: B('2026-12-06') + 1 }]), DAY5).result).rejects.toThrow(/WSOL account \w+ of mayhem_reserved_1 has no post token balance but holds 1 lamports/);
  });

  it('a WSOL ATA created in the sweep (no pre token balance) counts from 0, exactly', async () => {
    const t = clone(mayhemSweep('2026-12-06'));
    const m = t.meta!;
    const at = m.preTokenBalances!.findIndex((x) => x.owner === RESERVED[1] && x.mint === SOL_MINT);
    const i = m.preTokenBalances![at]!.accountIndex;
    const preWsol = BigInt(m.preTokenBalances![at]!.uiTokenAmount.amount);
    expect(preWsol).toBeGreaterThan(0n);
    m.preTokenBalances!.splice(at, 1);
    m.preBalances[i] = 0;
    m.postBalances[0] = m.postBalances[0]! - Number(preWsol) - m.postBalances[i]!; // the agent funds the new account's rent and gets no pre WSOL (R18)
    const v = (await mayhemSettled(mayhemChain([{ body: t, slot: B('2026-12-06') + 1 }]), DAY5).result) as Series;
    const reserved = BigInt(MAYHEM['2026-12-05'].reserved) - preWsol;
    expect(v.points[0]!.amount).toBe(Number(reserved) / 1e9);
    expect(v.points[0]!.slice).toMatchObject({ reserved_decrease_lamports: Number(reserved), wsol_lamports: MAYHEM['2026-12-05'].wsol - Number(preWsol), wsol_accounts: 8 });
  });

  it('a garbled token balance fails naming the tx (M4)', async () => {
    const sig = MAYHEM['2026-12-05'].sig;
    const bad = clone(mayhemSweep('2026-12-06'));
    bad.meta!.preTokenBalances!.find((x) => x.owner === RESERVED[0] && x.mint === SOL_MINT)!.uiTokenAmount.amount = '12x';
    await expect(mayhemSettled(mayhemChain([{ body: bad, slot: B('2026-12-06') + 1 }]), DAY5).result).rejects.toThrow(
      new RegExp(`pump: the Mayhem SweepFees for 2026-12-05 \\(${sig}\\): a pre token balance \\(account index \\d+\\) has no integer amount \\("12x"\\)`),
    );
    const frac = clone(mayhemSweep('2026-12-06'));
    frac.meta!.postTokenBalances![0]!.accountIndex = 1.5;
    await expect(mayhemSettled(mayhemChain([{ body: frac, slot: B('2026-12-06') + 1 }]), DAY5).result).rejects.toThrow(
      new RegExp(`pump: the Mayhem SweepFees for 2026-12-05 \\(${sig}\\): a post token balance names account index 1.5, not one of its \\d+ keys`),
    );
    const noMint = clone(mayhemSweep('2026-12-06'));
    delete (noMint.meta!.preTokenBalances![0] as { mint?: string }).mint;
    await expect(mayhemSettled(mayhemChain([{ body: noMint, slot: B('2026-12-06') + 1 }]), DAY5).result).rejects.toThrow(
      new RegExp(`pump: the Mayhem SweepFees for 2026-12-05 \\(${sig}\\): a pre token balance \\(account index \\d+\\) has no mint`),
    );
  });

  it('the window\'s txs are fetched concurrently, at most the reader\'s 4 in flight (R20); the day is still exact', async () => {
    const trades = Array.from({ length: 7 }, (_, k) => agentTrade(`trade_${k}`, B('2026-12-06') + 2 + k));
    const chain = mayhemChain([sweepRow('2026-12-06'), ...trades]);
    chain.txLatencyMs = 400;
    const v = (await mayhemSettled(chain, DAY5).result) as Series;
    expect(v.points[0]!.amount).toBe(758.679885741);
    expect(v.points[0]!.slice).toMatchObject({ scanned_txs: 8 });
    expect(chain.txInFlightMax).toBeGreaterThan(1);
    expect(chain.txInFlightMax).toBeLessThanOrEqual(4);
  });

  it('a reserved list that differs from Global fails by name, before any day is read', async () => {
    const other = 'Pre8AREmFPtoJFT8mQSXQLh56cwJmM7CFDRuoGBZiUP';
    const r = mayhemSettled(mayhemChain([sweepRow('2026-12-06')]), { ...DAY5, contracts: { mayhem_reserved_4: other } });
    await expect(r.result).rejects.toThrow(new RegExp(`pump: Global reserved_fee_recipients differ from config: this may be a rotation of the reserved list .*: mayhem_reserved_4: config ${other}, Global ${RESERVED[3]}`));
    expect(methodsOf(r.http)).toEqual(['getMultipleAccounts']);
    await expect(mayhemSettled(mayhemChain([sweepRow('2026-12-06')], { global: null }), DAY5).result).rejects.toThrow(/pump: pump_global \w+: no account/);
  });

  it('refuses a pump.fun host before any request', async () => {
    const r = mayhemSettled(mayhemChain([sweepRow('2026-12-06')]), { ...DAY5, env: { ORION_SOL_RPC_URL: 'https://rpc.pump.fun/x' } });
    await expect(r.result).rejects.toThrow(/pump\.fun/);
    expect(r.http.calls).toHaveLength(0);
  });

  // R40 (supersedes R38 for Mayhem): a day with no SOL SweepFees in its window fails, never 0 and never 'held'. A held day
  // cannot be told apart from a sweep that landed outside the window without reading ~49k txs a day (review C1: a held 0
  // plus a late sweep the next day's window never sees would lose a day of fees).
  describe('no SOL sweep in the window fails again, held or late alike (R40)', () => {
    const R40_TEXT = 'R40: a held or late sweep cannot be told apart cheaply; check the chain';

    it('review C1: day 12-04\'s real sweep moved to 12-05 00:01:30Z or 00:05:00Z fails day 12-04, never [0, x]', async () => {
      for (const late of [90, 300]) {
        const at = dayStartSec('2026-12-05') + late;
        const moved = sweepRow('2026-12-05', { slot: firstSlotAt(at), blockTime: at });
        const r = mayhemSettled(mayhemChain([moved, sweepRow('2026-12-06')]), { now: '2026-12-06T03:00:00.000Z', stored: ['2026-12-03'] });
        await expect(r.result, `+${late} s`).rejects.toThrow(new RegExp(`pump: no Mayhem SweepFees by ${AGENT} for 2026-12-04 \\(none of its 0 successful txs in \\[2026-12-04T23:59:50Z, 2026-12-05T00:01:00Z\\).*never 0 \\(${R40_TEXT}\\)`));
      }
    });

    it('the no-sweep error names R40 (no held path: the reserved balances are never read)', async () => {
      const r = mayhemSettled(mayhemChain([agentTrade('trade_at', B('2026-12-06') + 1)]), DAY5);
      await expect(r.result).rejects.toThrow(`a missing sweep would merge two days, never 0 (${R40_TEXT})`);
      const listed = r.http.calls.map((c) => c.body as { method: string; params: unknown[] }).filter((b) => b.method === 'getSignaturesForAddress').map((b) => b.params[0]);
      for (const a of RESERVED) expect(listed).not.toContain(a);
      expect(listed).not.toContain('BZeq7y8ajn5Pjpy5KjEhF6eBY2H9ippTpqCtQLQPsmJf');
    });

    it('a USDC-only window (no SOL sweep) still fails, naming R40', async () => {
      const usdcOnly = { body: tx('mayhem_sweep_at_2026-12-02T00Z_noop'), slot: B('2026-12-02') + 43 };
      const r = mayhemSettled(mayhemChain([usdcOnly]), { now: '2026-12-02T03:00:00.000Z', stored: ['2026-11-29', '2026-11-30'] });
      await expect(r.result).rejects.toThrow(new RegExp(`no SOL sweep \\(a USDC-only sweep does not count as one\\) \\(1 USDC-only: .*never 0 \\(${R40_TEXT}\\)`));
    });
  });

  // Review M1 (R40): the USDC probe is listed only once the signature index shows the end of the day's USDC window (the
  // index trails the bank, R37): a lagging index would drop a late USDC sweep from the listing.
  describe('the USDC probe listing waits for the signature index (R40, review M1)', () => {
    const DAY1 = { now: '2026-12-02T03:00:00.000Z', stored: ['2026-11-29', '2026-11-30'] };
    const realRow = (): AgentRow => ({ body: tx('mayhem_sweep_at_2026-12-02T00Z_real'), slot: B('2026-12-02') + 1 });
    const until = firstSlotAt(dayStartSec('2026-12-02') + 1800);

    it('an index that never shows the window end in 30 s fails the day, never a short listing', async () => {
      const r = mayhemSettled(mayhemChain([realRow()], { indexTip: false }), DAY1);
      await expect(r.result).rejects.toThrow(new RegExp(`pump: the signature index shows no row at or after slot ${until} \\(the end of 2026-12-01's USDC window \\[2026-12-01T00:30:00Z, 2026-12-02T00:30:00Z\\)\\) for mayhem_reserved_usdc_probe or the reserved recipients after 30 s; a USDC sweep could be missing from the listing \\(R40\\)`));
    });

    it('an index that catches up while waiting lets the listing go ahead', async () => {
      const chain = mayhemChain([realRow()]);
      let probes = 0;
      chain.signatureView = (_a, rows, opts) => (opts.limit === 1 && !opts.before && probes++ < 30 ? rows.filter((x) => x.slot < until) : rows);
      const v = (await mayhemSettled(chain, DAY1).result) as Series;
      expect(v.points.map((p) => p.day)).toEqual(['2026-12-01']);
      expect(probes).toBeGreaterThan(30);
    });
  });

  // R39: the USDC part of day d is every agent-signed USDC SweepFees in [d 00:30:00Z, (d+1) 00:30:00Z), found on the
  // history of one reserved recipient's USDC account (the probe: every USDC sweep drains all 8). Consecutive days' windows
  // tile; a USDC sweep minutes after the SOL window is no longer dropped.
  describe('USDC sweeps over the day (R39)', () => {
    const NOOP = tx('mayhem_sweep_at_2026-12-02T00Z_noop');
    const REAL = tx('mayhem_sweep_at_2026-12-02T00Z_real');
    const noopSig = NOOP.transaction.signatures[0]!;
    const D1 = dayStartSec('2026-12-01');
    const D2 = dayStartSec('2026-12-02');
    const D3 = dayStartSec('2026-12-03');
    const USDC = 488.832069;
    const PRICE = 56.2869;
    const DAY1 = { now: '2026-12-02T03:00:00.000Z', stored: ['2026-11-29', '2026-11-30'] };
    const realRow = (): AgentRow => ({ body: REAL, slot: B('2026-12-02') + 1 });
    const usdcAt = (sec: number, sig?: string): AgentRow => ({ body: NOOP, slot: firstSlotAt(sec), blockTime: sec, ...(sig ? { sig } : {}) });

    it('the probe is 463MEn\'s USDC ATA, held by both real USDC sweeps with the other 7 reserved recipients\' USDC accounts', () => {
      for (const t of [NOOP, tx('mayhem_usdc_sweep_at_2026-10-19T00Z_early_pair')]) {
        const i = accountKeysOf(t).indexOf(USDC_PROBE);
        expect(i).toBeGreaterThanOrEqual(0);
        expect(t.meta!.preTokenBalances!.find((b) => b.accountIndex === i)).toMatchObject({ mint: USDC_MINT, owner: RESERVED[6] });
        expect(new Set(t.meta!.preTokenBalances!.filter((b) => b.mint === USDC_MINT && RESERVED.includes(b.owner!)).map((b) => b.owner))).toEqual(new Set(RESERVED));
      }
    });

    it('a USDC sweep 2 min after the SOL window is counted (R34 dropped it)', async () => {
      const r = mayhemSettled(mayhemChain([realRow(), usdcAt(D2 + 120)]), DAY1);
      const v = (await r.result) as Series;
      const p = v.points[0]!;
      expect(p.value).toBeCloseTo(782.163680193 * PRICE + USDC, 6);
      expect(p.slice).toMatchObject({
        scanned_txs: 1,
        usdc_sweeps: { count: 1, usdc: USDC, usdc_raw: 488_832_069, signatures: [noopSig], window_slots: [firstSlotAt(D1 + 1800), firstSlotAt(D2 + 1800)], probe_txs: 1 },
      });
      expect(v.detail).toContain(`+ ${USDC} USDC in 1 USDC sweep (${noopSig.slice(0, 8)})`);
    });

    it('the windows tile: a sweep one slot before (d+1) 00:30:00Z is day d\'s, one on it day d+1\'s, never both or neither', async () => {
      const cut = firstSlotAt(D2 + 1800);
      // Day 12-02's SOL sweep: the real 12-04 one moved to 12-03 00:00:00Z.
      const sol2 = sweepRow('2026-12-04', { slot: B('2026-12-03') + 1, blockTime: D3 });
      const run = (slot: number) => mayhemSettled(mayhemChain([realRow(), sol2, { body: NOOP, slot, blockTime: naturalTime(slot) }]), { now: '2026-12-03T03:00:00.000Z', stored: ['2026-11-30'] }).result;
      for (const [slot, owner] of [[cut - 1, 0], [cut, 1]] as const) {
        const v = (await run(slot)) as Series;
        expect(v.points.map((p) => p.day)).toEqual(['2026-12-01', '2026-12-02']);
        const u = v.points.map((p) => p.slice as { usdc_sweeps: { count: number; window_slots: [number, number] } });
        expect(u[0]!.usdc_sweeps.window_slots[1]).toBe(u[1]!.usdc_sweeps.window_slots[0]);
        expect(u[0]!.usdc_sweeps.window_slots).toEqual([firstSlotAt(D1 + 1800), cut]);
        expect(u[1]!.usdc_sweeps.window_slots).toEqual([cut, firstSlotAt(D3 + 1800)]);
        expect(u.map((x) => x.usdc_sweeps.count)).toEqual(owner === 0 ? [1, 0] : [0, 1]);
      }
    });

    it('the probe\'s other txs (trades paying it USDC fees: no SweepFees) are read and not counted', async () => {
      const trade = heldUsdcTx('probe_trade', firstSlotAt(D1 + 7200), 47_000_000, USDC_PROBE, RESERVED[6]!);
      (trade.meta.postTokenBalances as unknown as { uiTokenAmount: { amount: string } }[])[0]!.uiTokenAmount.amount = '47100000';
      const v = (await mayhemSettled(mayhemChain([realRow(), usdcAt(D2 + 5)], { probeRows: [{ body: trade }] }), DAY1).result) as Series;
      expect(v.points[0]!.slice).toMatchObject({ usdc_sweeps: { count: 1, signatures: [noopSig], probe_txs: 2 } });
    });

    it('a probe that is not a reserved recipient\'s USDC account fails the read (owner or mint)', async () => {
      for (const [owner, mint] of [['Pre8AREmFPtoJFT8mQSXQLh56cwJmM7CFDRuoGBZiUP', USDC_MINT], [RESERVED[6]!, SOL_MINT]] as const) {
        const t = heldUsdcTx('probe_trade', firstSlotAt(D1 + 7200), 47_000_000, USDC_PROBE, owner, mint);
        await expect(mayhemSettled(mayhemChain([realRow()], { probeRows: [{ body: t }] }), DAY1).result).rejects.toThrow(
          new RegExp(`pump: mayhem_reserved_usdc_probe ${USDC_PROBE} in tx probe_trade is a token account of mint ${mint} owned by ${owner}, not a reserved recipient's USDC account \\(R39\\)`),
        );
      }
      const bare = txOf('probe_bare', firstSlotAt(D1 + 7200), [PAYER, USDC_PROBE], [SOL, 2_039_280], [SOL - 5000, 2_039_280]);
      await expect(mayhemSettled(mayhemChain([realRow()], { probeRows: [{ body: bare }] }), DAY1).result).rejects.toThrow(/in tx probe_bare holds no token balance of it/);
    });

    it('R41: a tx listing the probe read-only with no token balance of it, not signed by the agent, is read and skipped', async () => {
      // Real: a third party's ExtendLookupTable naming the probe (3nPk1N2e…, 2026-12-11T19:15:18Z) stopped prod's backfill.
      const at = txOf('x', firstSlotAt(D1 + 7200), [PAYER], [SOL], [SOL]);
      const alt = { ...clone(tx('mayhem_probe_alt_extend_2026-12-11')), slot: at.slot, blockTime: at.blockTime };
      const v = (await mayhemSettled(mayhemChain([realRow(), usdcAt(D2 + 5)], { probeRows: [{ body: alt }] }), DAY1).result) as Series;
      expect(v.points[0]!.slice).toMatchObject({ usdc_sweeps: { count: 1, signatures: [noopSig], probe_txs: 2 } });
      // Read-only but signed by the agent: still fails.
      const signed = txOf('probe_ro_agent', firstSlotAt(D1 + 7200), [AGENT, USDC_PROBE], [SOL, 2_039_280], [SOL - 5000, 2_039_280]);
      signed.transaction.message.header.numReadonlyUnsignedAccounts = 1;
      await expect(mayhemSettled(mayhemChain([realRow()], { probeRows: [{ body: signed }] }), DAY1).result).rejects.toThrow(/in tx probe_ro_agent holds no token balance of it/);
      // Read-only through an address lookup table (loaded read-only), third-party signer: skipped.
      const loaded = txOf('probe_loaded_ro', firstSlotAt(D1 + 7200), [PAYER], [SOL], [SOL - 5000]);
      loaded.meta.loadedAddresses = { writable: [], readonly: [USDC_PROBE] } as never;
      const w = (await mayhemSettled(mayhemChain([realRow(), usdcAt(D2 + 5)], { probeRows: [{ body: loaded }] }), DAY1).result) as Series;
      expect(w.points[0]!.slice).toMatchObject({ usdc_sweeps: { count: 1, probe_txs: 2 } });
      // Loaded writable with no balance: still fails.
      const loadedW = txOf('probe_loaded_w', firstSlotAt(D1 + 7200), [PAYER], [SOL], [SOL - 5000]);
      loadedW.meta.loadedAddresses = { writable: [USDC_PROBE], readonly: [] } as never;
      await expect(mayhemSettled(mayhemChain([realRow()], { probeRows: [{ body: loadedW }] }), DAY1).result).rejects.toThrow(/in tx probe_loaded_w holds no token balance of it/);
    });

    it('a USDC sweep in the SOL window that is not on the probe\'s history fails (it would bypass the day\'s USDC scan)', async () => {
      const t = clone(NOOP);
      const keys = t.transaction.message.accountKeys as string[];
      keys[keys.indexOf(USDC_PROBE)] = 'Pre8AREmFPtoJFT8mQSXQLh56cwJmM7CFDRuoGBZiUP';
      await expect(mayhemSettled(mayhemChain([realRow(), { body: t, slot: B('2026-12-02') + 43 }]), DAY1).result).rejects.toThrow(
        new RegExp(`pump: the Mayhem USDC SweepFees ${noopSig} in 2026-12-01's SOL window is not on mayhem_reserved_usdc_probe ${USDC_PROBE}'s history in \\[2026-12-01T00:30:00Z, 2026-12-02T00:30:00Z\\) \\(R39: the probe must be on every USDC sweep\\)`),
      );
    });

    it('a USDC sweep that does not drain all 8 reserved USDC accounts fails (the probe would miss one that skips it)', async () => {
      const t = clone(NOOP);
      const m = t.meta!;
      const pre = m.preTokenBalances!.find((b) => b.owner === RESERVED[0] && b.mint === USDC_MINT)!;
      const post = m.postTokenBalances!.find((b) => b.owner === RESERVED[0] && b.mint === USDC_MINT)!;
      const fall = BigInt(pre.uiTokenAmount.amount) - BigInt(post.uiTokenAmount.amount);
      m.preTokenBalances = m.preTokenBalances!.filter((b) => b !== pre);
      m.postTokenBalances = m.postTokenBalances!.filter((b) => b !== post);
      const agent = m.postTokenBalances.find((b) => b.owner === AGENT && b.mint === USDC_MINT)!;
      agent.uiTokenAmount.amount = String(BigInt(agent.uiTokenAmount.amount) - fall);
      await expect(mayhemSettled(mayhemChain([realRow(), { body: t, slot: B('2026-12-02') + 43 }]), DAY1).result).rejects.toThrow(
        new RegExp(`pump: the Mayhem USDC SweepFees for 2026-12-01 \\(${noopSig}\\) holds the USDC accounts of 7 of the 8 reserved recipients, not all \\(R39`),
      );
    });

    it('a run before day d\'s USDC window has settled ((d+1) 00:30Z + 2 min) fails before any request; one after reads', async () => {
      const early = mayhemSettled(mayhemChain([realRow()]), { now: '2026-12-02T00:31:59.000Z', stored: ['2026-11-29', '2026-11-30'] });
      await expect(early.result).rejects.toThrow(/pump: the Mayhem USDC window of 2026-12-01 closes at 2026-12-02T00:30:00Z; run at or after 2026-12-02T00:32:00Z \(R39\)/);
      expect(early.http.calls).toHaveLength(0);
      const v = (await mayhemSettled(mayhemChain([realRow()]), { now: '2026-12-02T00:32:00.000Z', stored: ['2026-11-29', '2026-11-30'] }).result) as Series;
      expect(v.points.map((p) => p.day)).toEqual(['2026-12-01']);
    });
  });

  it('validates its params (max_scan_days before any plan)', async () => {
    const v = getAdapter('pump.mayhem_fees_daily').validateParams!;
    const prices = loadPrices(ROOT);
    expect(v(mayhemParams(), { prices })).toEqual([]);
    expect(v({ ...mayhemParams(), reserved: RESERVED_NAMES.slice(0, 7) })).toContain('reserved must be a list of 8 contract names');
    expect(v({ ...mayhemParams(), reserved: [...RESERVED_NAMES.slice(0, 7), RESERVED_NAMES[0]] })).toContain('reserved must not name a contract twice');
    for (const k of ['global', 'agent', 'usdc_probe']) expect(v({ ...mayhemParams(), [k]: 'Bad Name' })).toContain(`${k} must be a contract name`);
    // R40: the R38 WSOL probe is gone.
    expect(v({ ...mayhemParams(), wsol_probe: 'mayhem_reserved_7' })).toContain('unknown param "wsol_probe"');
    const { price_ref: _omit, ...noRef } = mayhemParams();
    expect(v(noRef)).toContain(`price_ref must be ${SOL_REF} (the SOL ref: the series is in SOL)`);
    expect(v({ ...mayhemParams(), extra: 1 })).toContain('unknown param "extra"');
    for (const bad of [undefined, '2026-10-17', 5]) expect(v({ ...mayhemParams(), valid_from: bad })).toContain('valid_from must be an ISO instant like 2026-10-17T00:00:00Z');
    const r = mayhemSettled(mayhemChain([sweepRow('2026-12-06')]), { ...DAY5, params: { ...mayhemParams(), max_scan_days: 0 } });
    await expect(r.result).rejects.toThrow(/max_scan_days: an integer 1\.\.400, not 0/);
    expect(r.http.calls).toHaveLength(0);
  });
});

// ---- pump.terminal_fees_daily ----------------------------------------------------------------------------------------

/** Day 12-05 alone: the clock on 12-06, 12-03 and 12-04 stored. The fixtures hold B(12-05) and B(12-06) (real slots). */
const terminalSettled = (chain: ReturnType<typeof terminalChain>, o: RunOpts = {}) => {
  const r = terminalRun(chain, { ...DAY5, ...o });
  return { ...r, result: settle(r.result) };
};

describe('pump.terminal_fees_daily', () => {
  it('is registered on the contract_state rung, its rows onchain, signed (a negative day is written), and reads no EVM chain', () => {
    const a = getAdapter('pump.terminal_fees_daily');
    expect(adapterNames()).toContain('pump.terminal_fees_daily');
    expect(ADAPTER_SOURCE_TYPES['pump.terminal_fees_daily']).toBe('contract_state');
    expect(ADAPTER_ORIGINS['pump.terminal_fees_daily']).toBe('onchain');
    expect(a.needsRpc).toBe(false);
    expect(a.signed!(terminalParams())).toBe(true);
    expect(chainOfSource(pumpBase, { type: 'adapter', name: 'pump.terminal_fees_daily', params: terminalParams() })).toBe('solana:mainnet');
  });

  it('terminal 12-05 SOL part = 443.687447851 SOL to the lamport (fixtures: ΔJ5XGH + ΔDoAsx + the 10 sweeps, each counted once); HDyBe6 flat: USDC part 0', async () => {
    const r = terminalSettled(terminalChain({ sweeps: TERMINAL_SWEEPS }));
    const v = (await r.result) as Series;
    expect(v.points.map((p) => p.day)).toEqual(['2026-12-05']);
    const p = v.points[0]!;
    expect(p.amount).toBe(TERMINAL_EXPECTED.terminal_sol_2026_12_05);
    expect(p.amount).toBe(443.687447851);
    expect(p.value).toBeCloseTo(443.687447851 * 56.2869, 6);
    const e = TERMINAL_EXPECTED.balances;
    expect(p.slice).toEqual({
      basis: 'balances_sweeps_usdc', sol_part_lamports: 443_687_447_851, sol_part_usd: expect.closeTo(443.687447851 * 56.2869, 6),
      fee_wallet_change_lamports: e['J5XGH@2026-12-06']! - e['J5XGH@2026-12-05']!, cashback_change_lamports: e['DoAsx@2026-12-06']! - e['DoAsx@2026-12-05']!,
      sweep_lamports: TERMINAL_EXPECTED.sweeps_lamports, sweeps: 10, other_txs: 0, topup_lamports: 0, topups: [],
      usdc_part_raw: 0, usdc_part_usd: 0, usdc_start_raw: FLAT_USDC_RAW, usdc_end_raw: FLAT_USDC_RAW, usdc_change_raw: 0,
      usdc_forwarded_raw: { [USDC_PARTNER]: 0, [USDC_REWARDS]: 0 }, usdc_forwards: [], usdc_direct_raw: 0,
      swaps: { count: 0, sol_lamports: 0, usdc_raw: 0, signatures: [], forwarded_next_day: [] }, forwards_without_swap: 0, forward_of_prior_day_swap: [],
      boundary_slots: [B('2026-12-05'), B('2026-12-06')],
    });
    expect(p.slice).toMatchObject({ fee_wallet_change_lamports: 19_299_772_510, cashback_change_lamports: 42_645_612_624, sweep_lamports: 381_742_062_717 });
    expect(v.token).toEqual({ tokenRef: SOL_REF, symbol: 'SOL', decimals: 9, coingeckoId: null });
    expect(v.warnings).toBeUndefined();
    expect(r.storedAsked).toEqual([TERMINAL_METRIC]);
    // Each sweep is on both the treasury's and the buyback's history: fetched once (10), plus the 4 SOL and 2 HDyBe6
    // boundary balances.
    const asked = r.http.calls.filter((c) => (c.body as { method: string }).method === 'getTransaction').map((c) => (c.body as { params: [string] }).params[0]);
    expect(asked).toHaveLength(16);
    expect(new Set(asked).size).toBe(16);
    expect(v.detail).toContain('top-ups into the fee wallet or the cashback from wallets other than the treasury and the buyback are not visible (not scanned) and count as fees');
  });

  it('a treasury-signed top-up of the cashback float is not a fee: subtracted, listed and warned (R19)', async () => {
    const topup = txOf('topup', B('2026-12-05') + 500, [TREASURY, CASHBACK], [500 * SOL, 1000 * SOL], [400 * SOL - 5000, 1100 * SOL]);
    const v = (await terminalSettled(terminalChain({ sweeps: [...TERMINAL_SWEEPS, topup] })).result) as Series;
    const p = v.points[0]!;
    expect(p.amount).toBe(343.687447851); // 443.687447851 − 100
    const topups = [{ signature: 'topup', from: TREASURY, to: CASHBACK, lamports: 100 * SOL }];
    expect(p.slice).toMatchObject({ sol_part_lamports: 343_687_447_851, sweep_lamports: TERMINAL_EXPECTED.sweeps_lamports, sweeps: 10, other_txs: 0, topup_lamports: 100 * SOL, topups });
    expect(v.warnings).toEqual([{ dedupeKey: 'pump:terminal_topup:2026-12-05', detail: expect.objectContaining({ day: '2026-12-05', topup_lamports: 100 * SOL, topups }) }]);
  });

  it('a fee-wallet-signed refund from the buyback wallet is the same non-fee flow, not a failure (R19)', async () => {
    const refund = txOf('refund', B('2026-12-05') + 600, [FEE_WALLET, TERMINAL_BUYBACK], [600 * SOL, 500 * SOL], [610 * SOL - 5000, 490 * SOL]);
    const v = (await terminalSettled(terminalChain({ sweeps: [...TERMINAL_SWEEPS, refund] })).result) as Series;
    expect(v.points[0]!.amount).toBe(433.687447851);
    expect(v.points[0]!.slice).toMatchObject({ sweeps: 10, other_txs: 0, topup_lamports: 10 * SOL, topups: [{ signature: 'refund', from: TERMINAL_BUYBACK, to: FEE_WALLET, lamports: 10 * SOL }] });
    expect(v.warnings).toEqual([expect.objectContaining({ dedupeKey: 'pump:terminal_topup:2026-12-05' })]);
  });

  it('a backfill reaching before valid_from (the line\'s first day) plans only from it (final review M1)', async () => {
    const v = (await terminalSettled(terminalChain(), { stored: [], backfillDays: 30, explicitBackfill: true, params: { ...terminalParams(), valid_from: '2026-12-05T00:00:00Z' } }).result) as Series;
    expect(v.points.map((p) => p.day)).toEqual(['2026-12-05']);
    expect(v.detail).toMatch(/29 days before valid_from 2026-12-05T00:00:00Z not written/);
    const none = terminalSettled(terminalChain(), { params: { ...terminalParams(), valid_from: '2026-12-06T00:00:00Z' } });
    await expect(none.result).rejects.toThrow(/pump: no day of the window starts on or after valid_from 2026-12-06T00:00:00Z/);
    expect(none.http.calls).toHaveLength(0);
  });

  it('refuses max_scan_days 0 before any request', async () => {
    const r = terminalSettled(terminalChain(), { params: { ...terminalParams(), max_scan_days: 0 } });
    await expect(r.result).rejects.toThrow(/max_scan_days: an integer 1\.\.400, not 0/);
    expect(r.http.calls).toHaveLength(0);
  });

  it('a day with no sweep is balances only (Review Focus 4)', async () => {
    const v = (await terminalSettled(terminalChain()).result) as Series;
    expect(v.points[0]!.amount).toBe(61.945385134); // 19.299772510 + 42.645612624
    expect(v.points[0]!.slice).toMatchObject({ sweep_lamports: 0, sweeps: 0, sol_part_lamports: 61_945_385_134 });
  });

  it('a negative day is written and warns', async () => {
    // Cashback payouts larger than the day's fees: J5XGH +5 SOL, DoAsx −20 SOL, no sweep → −15 SOL.
    const chain = terminalChain({ real: false, balances: { '2026-12-05': [600 * SOL, 1000 * SOL], '2026-12-06': [605 * SOL, 980 * SOL] } });
    const v = (await terminalSettled(chain).result) as Series;
    expect(v.points[0]!.amount).toBe(-15);
    expect(v.points[0]!.value).toBeCloseTo(-15 * 56.2869, 9);
    expect(v.warnings).toEqual([{
      dedupeKey: 'pump:terminal_negative:2026-12-05',
      detail: expect.objectContaining({ day: '2026-12-05', sol_part_lamports: -15 * SOL, usdc_part_raw: 0, note: 'cashback paid out above the day\'s fees (SOL part × price + USDC part < 0): written as measured' }),
    }]);
  });

  it('a treasury or buyback inflow the fee wallet did not sign is not a sweep; a failed sweep is not read', async () => {
    const slot = B('2026-12-05') + 500;
    const foreign = txOf('foreign', slot, ['F7p3dFrjRTbtRp8FRF6qHLomXbKRBzpvBLjtQcfcgmNe', TERMINAL_BUYBACK], [10 * SOL, SOL], [8 * SOL, 3 * SOL]);
    const failed = txOf('failed_sweep', slot + 1, [FEE_WALLET, TREASURY, TERMINAL_BUYBACK], [10 * SOL, SOL, SOL], [10 * SOL, SOL, SOL], [], { InstructionError: [0, { Custom: 1 }] });
    const r = terminalSettled(terminalChain({ sweeps: [...TERMINAL_SWEEPS, foreign, failed] }));
    const v = (await r.result) as Series;
    expect(v.points[0]!.amount).toBe(443.687447851);
    expect(v.points[0]!.slice).toMatchObject({ sweeps: 10, other_txs: 1 });
    const asked = r.http.calls.filter((c) => (c.body as { method: string }).method === 'getTransaction').map((c) => (c.body as { params: [string] }).params[0]);
    expect(asked).not.toContain('failed_sweep');
  });

  it('a fee-wallet tx that pays the treasury more than the fee wallet lost fails naming it', async () => {
    const slot = B('2026-12-05') + 500;
    const odd = txOf('odd', slot, [FEE_WALLET, TREASURY, CASHBACK], [10 * SOL, SOL, 10 * SOL], [10 * SOL - 5000, 2 * SOL, 9 * SOL]);
    await expect(terminalSettled(terminalChain({ sweeps: [odd] })).result).rejects.toThrow(/pump: terminal tx odd moved 1000000000 lamports to the treasury and buyback, but the fee wallet \w+ lost 5000/);
  });

  it('refuses a pump.fun host before any request', async () => {
    const r = terminalSettled(terminalChain(), { env: { ORION_SOL_RPC_URL: 'https://rpc.pump.fun/x' } });
    await expect(r.result).rejects.toThrow(/pump\.fun/);
    expect(r.http.calls).toHaveLength(0);
  });

  it('validates its params', () => {
    const v = getAdapter('pump.terminal_fees_daily').validateParams!;
    const prices = loadPrices(ROOT);
    expect(v(terminalParams(), { prices })).toEqual([]);
    for (const k of ['fee_wallet', 'cashback', 'treasury', 'buyback']) expect(v({ ...terminalParams(), [k]: 'Bad Name' })).toContain(`${k} must be a contract name`);
    expect(v({ ...terminalParams(), buyback: 'terminal_treasury' })).toContain('fee_wallet, cashback, treasury, buyback, usdc_account, swap_pool and each usdc_destinations entry must be different contracts');
    const { price_ref: _omit, ...noRef } = terminalParams();
    expect(v(noRef)).toContain(`price_ref must be ${SOL_REF} (the SOL ref: the series is in SOL)`);
    expect(v({ ...terminalParams(), max_scan_days: 401 })).toContain('max_scan_days: an integer 1..400, not 401');
    for (const k of ['usdc_account', 'swap_pool']) expect(v({ ...terminalParams(), [k]: 'Bad Name' })).toContain(`${k} must be a contract name`);
    for (const bad of [undefined, '2026-10-17', 5]) expect(v({ ...terminalParams(), valid_from: bad })).toContain('valid_from must be an ISO instant like 2026-10-17T00:00:00Z');
    for (const bad of [[], 'terminal_usdc_partner', ['terminal_usdc_partner', 'terminal_usdc_partner'], ['Bad Name']]) {
      expect(v({ ...terminalParams(), usdc_destinations: bad }), JSON.stringify(bad)).toContain('usdc_destinations must be a list of distinct contract names (at least one)');
    }
    expect(v({ ...terminalParams(), usdc_account: 'terminal_fee_wallet' })).toContain('fee_wallet, cashback, treasury, buyback, usdc_account, swap_pool and each usdc_destinations entry must be different contracts');
    expect(v({ ...terminalParams(), usdc_destinations: ['terminal_usdc'] })).toContain('fee_wallet, cashback, treasury, buyback, usdc_account, swap_pool and each usdc_destinations entry must be different contracts');
    for (const bad of [0, -1, '10000', Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(v({ ...terminalParams(), max_direct_usdc_per_day: bad }), String(bad)).toContain('max_direct_usdc_per_day must be a positive number of USDC (default 10000)');
    }
    expect(v({ ...terminalParams(), max_direct_usdc_per_day: 2500.5 })).toEqual([]);
  });
});

// ---- pump.terminal_fees_daily: the USDC leg (R31) --------------------------------------------------------------------

/** Day `day` alone over the USDC fixtures (real slots), as Terminal's. */
const usdcRun = (w: Parameters<typeof terminalChain>[0], day: string, o: RunOpts = {}) => {
  const r = terminalRun(terminalChain(w), { now: `${day.slice(0, 8)}${String(Number(day.slice(8)) + 1).padStart(2, '0')}T03:00:00.000Z`, stored: [], params: { ...terminalParams(), days: 1 }, ...o });
  return { ...r, result: settle(r.result) };
};
const asked = (http: FakeHttp, method = 'getTransaction') => http.calls.filter((c) => (c.body as { method: string }).method === method).map((c) => (c.body as { params: [string] }).params[0]);
/** Moves `address`'s USDC on `side` of a tx body by `delta` raw. */
const moveUsdc = (body: SolanaFullTx, address: string, side: 'pre' | 'post', delta: bigint) => {
  const i = accountKeysOf(body).indexOf(address);
  const list = (side === 'pre' ? body.meta!.preTokenBalances : body.meta!.postTokenBalances) as { accountIndex: number; uiTokenAmount: { amount: string } }[];
  const b = list.find((x) => x.accountIndex === i);
  if (!b) throw new Error(`moveUsdc: no ${side} balance of ${address}`);
  b.uiTokenAmount.amount = String(BigInt(b.uiTokenAmount.amount) + delta);
};
const D5 = USDC_EXPECTED.days['2026-12-05']!;
const USDC_FORWARD_5 = (i: number) => (JSON.parse(readFileSync(`${ROOT}/tests/fixtures/pump/terminal/usdc/forwards_2026-12-05.json`, 'utf8')) as SolanaFullTx[])[i]!;
const D2 = USDC_EXPECTED.days['2026-12-02']!;
const BOUNDARY_TX_1206 = '4fEthwnkPxhYfCfcaY4CnCpmrjjqYAko5xVvj96rkDK5xAsW22iJvPWKGCB9ciBBUDX3ozcKJ29PfrtrfrcqKBp6';
const USDC_5 = (o: Partial<UsdcWorld> = {}): UsdcWorld => ({ days: ['2026-12-05'], ...o });
const usdc5 = (w: Partial<UsdcWorld> = {}, o: RunOpts = {}) => terminalSettled(terminalChain({ sweeps: TERMINAL_SWEEPS, usdc: USDC_5(w) }), o);

describe('pump.terminal_fees_daily: the USDC leg (R31, fixtures terminal/usdc/)', () => {
  it('12-05 = P × 443.687447851 SOL + 9,365.510495 USDC (ΔHDyBe6 919.421029 + forwards 8,446.089466), to the micro-USDC', async () => {
    const r = usdc5();
    const v = (await r.result) as Series;
    const p = v.points[0]!;
    expect(p.day).toBe('2026-12-05');
    const usdcRaw = D5.delta_hdybe6_raw + D5.forwards_out_raw['899bwz'] + D5.forwards_out_raw.Y112Hn;
    expect(usdcRaw).toBe(9_365_510_495);
    expect(p.slice).toMatchObject({
      basis: 'balances_sweeps_usdc', sol_part_lamports: 443_687_447_851, sol_part_usd: expect.closeTo(443.687447851 * 56.2869, 6),
      usdc_part_raw: 9_365_510_495, usdc_part_usd: 9365.510495,
      usdc_start_raw: D5.hdybe6_start_raw, usdc_end_raw: D5.hdybe6_end_raw, usdc_change_raw: D5.delta_hdybe6_raw,
      usdc_forwarded_raw: { [USDC_PARTNER]: D5.forwards_out_raw['899bwz'], [USDC_REWARDS]: 0 }, usdc_forwards: D5.forwards.map((f) => f.signature),
      usdc_direct_raw: D5.direct_residual_raw,
      swaps: { count: 3, sol_lamports: -D5.swap_sol_j5_lamports, usdc_raw: D5.swap_usdc_in_raw, signatures: D5.swaps.map((x) => x.signature) },
      forwards_without_swap: 0,
    });
    expect(p.slice).toMatchObject({ usdc_direct_raw: 919_421_029, usdc_change_raw: 919_421_029, swaps: { usdc_raw: 8_446_089_466, sol_lamports: 150_000_318_000 } });
    expect(p.value).toBeCloseTo(443.687447851 * 56.2869 + 9365.510495, 6);
    // amount: SOL-equivalent, so the chain view's daily_mean (amount × the day's mean price) gives the same dollars.
    expect(p.amount! * 56.2869).toBeCloseTo(p.value, 6);
    expect(p.amount).toBeCloseTo(443.687447851 + 9365.510495 / 56.2869, 9);
    expect(v.warnings).toBeUndefined();
    // 14 (SOL part) + 3 forwards + 3 swaps + the 2 HDyBe6 boundary txs; nothing else of HDyBe6's ~2.6k successful txs.
    const got = asked(r.http);
    expect(got).toHaveLength(22);
    expect(got).toEqual(expect.arrayContaining([...D5.forwards.map((f) => f.signature), ...D5.swaps.map((x) => x.signature)]));
    expect(v.detail).toContain('2026-12-05: sol_part 443.687447851 SOL');
    expect(v.detail).toContain('usdc 9365.510495');
    expect(v.detail).toMatch(/only through the direct-USDC residual guard/);
  });

  it('12-02 USDC part = 51,901.847188 (ΔHDyBe6 −1,318.889591 + 43,201.906040 + 10,018.830739); 17 swaps; residual 1,512.064717 (SOL part flat)', async () => {
    const at = realB;
    const r = usdcRun({ real: false, at, balances: { '2026-12-02': [600 * SOL, 1000 * SOL], '2026-12-03': [600 * SOL, 1000 * SOL] }, usdc: { days: ['2026-12-02'] } }, '2026-12-02');
    const v = (await r.result) as Series;
    const p = v.points[0]!;
    expect(p.day).toBe('2026-12-02');
    expect(D2.delta_hdybe6_raw + D2.forwards_out_raw['899bwz'] + D2.forwards_out_raw.Y112Hn).toBe(51_901_847_188);
    expect(p.slice).toMatchObject({
      sol_part_lamports: 0, usdc_part_raw: 51_901_847_188, usdc_change_raw: -1_318_889_591, usdc_start_raw: 2_724_677_921, usdc_end_raw: 1_405_788_330,
      usdc_forwarded_raw: { [USDC_PARTNER]: 43_201_906_040, [USDC_REWARDS]: 10_018_830_739 }, usdc_direct_raw: 1_512_064_717,
      swaps: { count: 17, sol_lamports: 701_099_337_528, usdc_raw: 50_389_782_471, signatures: D2.swaps.map((x) => x.signature) },
      usdc_forwards: D2.forwards.map((f) => f.signature), forwards_without_swap: 0, boundary_slots: [realB('2026-12-02'), realB('2026-12-03')],
    });
    expect(p.value).toBe(51901.847188);
    // 17 forwards + the capture's 20 swap-search reads (17 swaps, 3 users' trades discarded) + 2 HDyBe6 + 4 SOL boundary txs.
    expect(D2.swap_search_tx_reads).toBe(20);
    expect(asked(r.http)).toHaveLength(17 + 20 + 2 + 4);
  });

  it('the residual guard: below 0 fails the day naming the figures', async () => {
    const edit = (sig: string, b: SolanaFullTx) => {
      if (sig === BOUNDARY_TX_1206) moveUsdc(b, TERMINAL_USDC, 'post', -1_000_000_000n);
    };
    await expect(usdc5({ edit }).result).rejects.toThrow(
      /pump: terminal 2026-12-05: direct USDC residual -80578971 raw \(ΔHDyBe6 -80578971 − swap USDC in 8446089466 \+ forwards out 8446089466\) is below 0 .*unlisted .*; this run fails and writes no day \(none of its days\)$/,
    );
  });

  it('the residual guard: above max_direct_usdc_per_day fails; at or under it passes', async () => {
    await expect(usdc5({}, { params: { ...terminalParams(), max_direct_usdc_per_day: 919.42 } }).result).rejects.toThrow(
      /pump: terminal 2026-12-05: direct USDC residual 919421029 raw \(ΔHDyBe6 919421029 − swap USDC in 8446089466 \+ forwards out 8446089466\) is above max_direct_usdc_per_day 919\.42 .*; this run fails and writes no day \(none of its days\)$/,
    );
    const v = (await usdc5({}, { params: { ...terminalParams(), max_direct_usdc_per_day: 919.421029 } }).result) as Series;
    expect(v.points[0]!.slice).toMatchObject({ usdc_direct_raw: 919_421_029 });
  });

  it('the default cap is 10,000 USDC a day', async () => {
    // +9,081 USDC more at the end boundary: residual 10,000.421029 > 10,000.
    const edit = (sig: string, b: SolanaFullTx) => {
      if (sig === BOUNDARY_TX_1206) moveUsdc(b, TERMINAL_USDC, 'post', 9_081_000_000n);
    };
    await expect(usdc5({ edit }).result).rejects.toThrow(/is above max_direct_usdc_per_day 10000/);
  });

  it('a forward whose HDyBe6 debit differs from the destinations\' credit fails the day naming it', async () => {
    const f = D5.forwards[0]!.signature;
    const edit = (sig: string, b: SolanaFullTx) => {
      if (sig === f) moveUsdc(b, USDC_PARTNER, 'post', 1n);
    };
    await expect(usdc5({ edit }).result).rejects.toThrow(new RegExp(`pump: terminal USDC forward ${f}: HDyBe6nbKzQ4cndSYTxZJkVFycP26QdKfyPryfqLYvis was debited 2845468633 but the listed destinations were credited 2845468634`));
  });

  it('a forward the fee wallet did not sign fails the day naming it', async () => {
    const f = D5.forwards[1]!.signature;
    const edit = (sig: string, b: SolanaFullTx) => {
      if (sig === f) (b.transaction.message.accountKeys as string[])[0] = PAYER;
    };
    await expect(usdc5({ edit }).result).rejects.toThrow(new RegExp(`pump: terminal USDC forward ${f} is not signed by the fee wallet ${FEE_WALLET}`));
  });

  it('a tx on both lists that moves no USDC is not a forward (whoever signed it): read, not counted, no failure', async () => {
    const body = clone(USDC_FORWARD_5(0));
    body.transaction.signatures[0] = 'still';
    body.slot = realB('2026-12-05') + 2000;
    (body.transaction.message.accountKeys as string[])[0] = PAYER;
    const pre = body.meta!.preTokenBalances as { accountIndex: number; uiTokenAmount: { amount: string } }[];
    const post = body.meta!.postTokenBalances as { accountIndex: number; uiTokenAmount: { amount: string } }[];
    for (const b of post) b.uiTokenAmount.amount = pre.find((x) => x.accountIndex === b.accountIndex)!.uiTokenAmount.amount;
    const r = usdc5({ extra: [{ on: [TERMINAL_USDC, USDC_PARTNER], body }] });
    const v = (await r.result) as Series;
    expect(asked(r.http)).toContain('still');
    expect(v.points[0]!.slice).toMatchObject({ usdc_part_raw: 9_365_510_495, usdc_forwards: D5.forwards.map((x) => x.signature) });
  });

  it('an outflow to an unlisted destination does not count: it is never read and lowers ΔHDyBe6 (seen only in the residual)', async () => {
    const X = 'F7p3dFrjRTbtRp8FRF6qHLomXbKRBzpvBLjtQcfcgmNe';
    const out = txOf('unlisted_out', realB('2026-12-05') + 1000, [FEE_WALLET, TERMINAL_USDC, X], [SOL, 2_039_280, 2_039_280], [SOL - 5000, 2_039_280, 2_039_280]) as unknown as SolanaFullTx;
    const edit = (sig: string, b: SolanaFullTx) => {
      if (sig === BOUNDARY_TX_1206) moveUsdc(b, TERMINAL_USDC, 'post', -100_000_000n);
    };
    const r = usdc5({ edit, extra: [{ on: [TERMINAL_USDC, X], body: out }] });
    const v = (await r.result) as Series;
    expect(v.points[0]!.slice).toMatchObject({ usdc_part_raw: 9_265_510_495, usdc_direct_raw: 819_421_029, usdc_forwarded_raw: { [USDC_PARTNER]: 8_446_089_466, [USDC_REWARDS]: 0 } });
    expect(asked(r.http)).not.toContain('unlisted_out');
  });

  it('a forward with no swap in the 120 s before it is counted (forwards_without_swap); its USDC stays in the day, the residual grows', async () => {
    const s0 = D5.swaps[0]!.signature;
    const edit = (sig: string, b: SolanaFullTx) => {
      if (sig === s0) {
        const keys = b.transaction.message.accountKeys as string[];
        const i = keys.indexOf(SWAP_POOL);
        if (i < 0) throw new Error('fixture: the swap has no pool key');
        keys[i] = 'PoolXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';
      }
    };
    const v = (await usdc5({ edit }).result) as Series;
    expect(v.points[0]!.slice).toMatchObject({
      usdc_part_raw: 9_365_510_495, forwards_without_swap: 1, usdc_direct_raw: 919_421_029 + D5.swaps[0]!.usdc_in,
      swaps: { count: 2, usdc_raw: D5.swap_usdc_in_raw - D5.swaps[0]!.usdc_in }, forward_of_prior_day_swap: [],
    });
    // Review M2: the residual holds swap USDC, so it is surfaced before it ever trips the cap.
    expect(v.warnings).toEqual([{
      dedupeKey: 'pump:terminal_forward_without_swap:2026-12-05',
      detail: { day: '2026-12-05', forwards: [D5.swaps[0]!.feeds], note: expect.stringMatching(/no swap of the fee wallet in the 120 s before it.*stays in the direct-USDC residual/) },
    }]);
  });

  it('no successful HDyBe6 tx before B(d) fails the run naming the account and the boundary, never reads a balance of 0 (review M1)', async () => {
    await expect(usdc5({ boundaries: ['2026-12-06'] }).result).rejects.toThrow(
      new RegExp(`pump: terminal_usdc ${TERMINAL_USDC} has no successful tx before the boundary slot ${realB('2026-12-05')}: its USDC balance there is unknown \\(it is not taken as 0\\); this run fails and writes no day \\(none of its days\\)$`),
    );
  });

  it('the data-integrity throws say the run fails and writes no day (a boundary tx without the balance; a forward failed on chain)', async () => {
    const noBalance = (sig: string, b: SolanaFullTx) => {
      if (sig === BOUNDARY_TX_1206) (b.meta as { postTokenBalances: unknown[] }).postTokenBalances = [];
    };
    await expect(usdc5({ edit: noBalance }).result).rejects.toThrow(
      new RegExp(`pump: transaction ${BOUNDARY_TX_1206} holds no post USDC balance of terminal_usdc ${TERMINAL_USDC}; this run fails and writes no day \\(none of its days\\)$`),
    );
    const f = D5.forwards[0]!.signature;
    const failed = (sig: string, b: SolanaFullTx) => {
      if (sig === f) (b.meta as { err: unknown }).err = { InstructionError: [0, 'Custom'] };
    };
    await expect(usdc5({ edit: failed }).result).rejects.toThrow(
      new RegExp(`pump: terminal USDC forward transaction ${f} failed on chain .*its signature row said it succeeded; this run fails and writes no day \\(none of its days\\)$`),
    );
    // The original error rides along as `cause` (its stack kept).
    await expect(usdc5({ edit: failed }).result).rejects.toMatchObject({ cause: { message: expect.stringMatching(/failed on chain/) } });
  });

  it('a negative day counts the USDC part: SOL −15 SOL with 9,365.51 USDC is positive, no warning', async () => {
    const chain = terminalChain({ real: false, balances: { '2026-12-05': [600 * SOL, 1000 * SOL], '2026-12-06': [605 * SOL, 980 * SOL] }, usdc: USDC_5() });
    const v = (await terminalSettled(chain).result) as Series;
    expect(v.points[0]!.value).toBeCloseTo(-15 * 56.2869 + 9365.510495, 6);
    expect(v.warnings).toBeUndefined();
  });
});

// ---- pump.terminal_fees_daily: a swap and its forward on either side of midnight (review I1, R32) -------------------

describe('pump.terminal_fees_daily: a swap before B(d+1) whose forward lands after it (review I1, R32)', () => {
  // 12-02's last pair: the swap 4tD1Z5… (slot 476759528, 23:51:51) and its forward 5K3GdR… (slot 476759556, 5 s later). A
  // synthetic clock puts B(12-03) on the slot right after the swap and B(12-04) right after the real B(12-03) block, so
  // "12-03" is 12-02's last ~8 minutes: the swap is day 12-02's, its forward day 12-03's. Real bodies and real balances
  // throughout; the two days together are exactly the real 12-02.
  const SWAP = D2.swaps.at(-1)!;
  const FWD = D2.forwards.at(-1)!;
  const B4 = realB('2026-12-03') + 1;
  const T = (d: string) => Date.parse(`${d}T00:00:00Z`) / 1000;
  const flat: [number, number] = [600 * SOL, 1000 * SOL];
  /** The world with B(12-03) on slot `b3` (default: right after the swap); a run of `days` days ending 12-03 or 12-02. */
  const clock = (b3: number) => anchoredTime([
    [realB('2026-12-02'), T('2026-12-02')], [b3, T('2026-12-03')],
    [realB('2026-12-03'), T('2026-12-03') + (USDC_EXPECTED.boundaries['2026-12-03']!.blockTime - SWAP.blockTime)], [B4, T('2026-12-04')],
  ]);
  const straddle = (cap: number, o: { b3?: number; days?: 1 | 2; usdc?: Partial<UsdcWorld> } = {}) => {
    const b3 = o.b3 ?? SWAP.slot + 1;
    const time = clock(b3);
    const at = (d: string) => ({ '2026-12-02': realB('2026-12-02'), '2026-12-03': b3, '2026-12-04': B4 })[d]!;
    const chain = terminalChain({ real: false, at, balances: { '2026-12-02': flat, '2026-12-03': flat, '2026-12-04': flat }, usdc: { days: ['2026-12-02'], time, ...o.usdc } });
    const days = o.days ?? 2;
    const r = terminalRun(chain, { now: `2026-12-0${2 + days}T03:00:00.000Z`, stored: [], params: { ...terminalParams(), days, max_direct_usdc_per_day: cap } });
    return { ...r, result: settle(r.result) };
  };
  const B3 = SWAP.slot + 1;

  it('the synthetic clock: the swap is the last HDyBe6 row before B(12-03), its forward 5 s after it', () => {
    const time = clock(B3);
    expect(SWAP.feeds).toBe(FWD.signature);
    expect([time(SWAP.slot), time(B3), time(FWD.slot)]).toEqual([T('2026-12-03') - 1, T('2026-12-03'), T('2026-12-03') + 5]);
  });

  it('day d: the swap joins its guard set (listed as forwarded next day), never the value; day d+1 labels the forward; both residuals sane at a 1,600 cap', async () => {
    const v = (await straddle(1600).result) as Series;
    expect(v.points.map((p) => p.day)).toEqual(['2026-12-02', '2026-12-03']);
    const [d, e] = v.points as [DailyPoint, DailyPoint];
    expect(d.slice).toMatchObject({
      usdc_start_raw: D2.hdybe6_start_raw, usdc_forwards: D2.forwards.slice(0, -1).map((f) => f.signature),
      swaps: { count: 17, usdc_raw: D2.swap_usdc_in_raw, signatures: D2.swaps.map((x) => x.signature), forwarded_next_day: [SWAP.signature] },
      forwards_without_swap: 0, forward_of_prior_day_swap: [], boundary_slots: [realB('2026-12-02'), B3],
    });
    expect(e.slice).toMatchObject({
      usdc_start_raw: (d.slice as { usdc_end_raw: number }).usdc_end_raw, usdc_end_raw: D2.hdybe6_end_raw, usdc_forwards: [FWD.signature],
      usdc_forwarded_raw: { [USDC_PARTNER]: -FWD.hd_delta, [USDC_REWARDS]: 0 },
      swaps: { count: 0, usdc_raw: 0, signatures: [], forwarded_next_day: [] },
      forwards_without_swap: 0, forward_of_prior_day_swap: [{ forward: FWD.signature, swap: SWAP.signature }], boundary_slots: [B3, B4],
    });
    // Together they are the real 12-02 (USDC part 51,901.847188, residual 1,512.064717); each residual is in 0..1,600.
    const num = (p: DailyPoint, k: string) => (p.slice as Record<string, number>)[k]!;
    expect(num(d, 'usdc_part_raw') + num(e, 'usdc_part_raw')).toBe(51_901_847_188);
    expect(num(d, 'usdc_direct_raw') + num(e, 'usdc_direct_raw')).toBe(D2.direct_residual_raw);
    expect([num(d, 'usdc_direct_raw'), num(e, 'usdc_direct_raw')]).toEqual([1_503_749_334, 8_315_383]); // 1,503.749334 + 8.315383
    // The swap's USDC is day d's value (ΔHDyBe6 holds it), the forward's outflow cancels in day d+1.
    expect(num(d, 'usdc_part_raw')).toBe(num(d, 'usdc_change_raw') + D2.forwards.slice(0, -1).reduce((a, f) => a - f.hd_delta, 0));
    expect(num(e, 'usdc_part_raw')).toBe(num(e, 'usdc_direct_raw'));
    // Without the swap in day d's guard set its USDC (1,236.201537) would stay in d's residual: over the 1,600 cap.
    expect(num(d, 'usdc_direct_raw') + SWAP.usdc_in).toBeGreaterThan(1_600_000_000);
    expect(v.warnings).toBeUndefined();
    expect(v.detail).toContain('1 swap forwarded after B(d+1)');
    expect(v.detail).toContain('1 forward of a prior-day swap');
  });

  it('a later tx on both lists the fee wallet did not sign is not a forward: day d keeps the swap\'s USDC in its residual (over 1,600: fails)', async () => {
    const edit = (sig: string, b: SolanaFullTx) => {
      if (sig === FWD.signature) (b.transaction.message.accountKeys as string[])[0] = PAYER;
    };
    await expect(straddle(1600, { days: 1, usdc: { edit } }).result).rejects.toThrow(/pump: terminal 2026-12-02: direct USDC residual 2739950871 raw .* is above max_direct_usdc_per_day 1600 .*this run fails and writes no day/);
  });

  it('a later forward whose swap is itself after B(d+1) leaves day d alone: the pair is all day d+1\'s', async () => {
    // B(12-03) on the swap's own slot: the swap and its forward are both 12-03's. HDyBe6's balance before it is its pre
    // balance in the swap (a stand-in row one slot earlier holds it).
    const body = (JSON.parse(readFileSync(`${ROOT}/tests/fixtures/pump/terminal/usdc/swaps_2026-12-02.json`, 'utf8')) as SolanaFullTx[]).find((t) => t.transaction.signatures[0] === SWAP.signature)!;
    const i = accountKeysOf(body).indexOf(TERMINAL_USDC);
    const pre = Number((body.meta!.preTokenBalances as { accountIndex: number; uiTokenAmount: { amount: string } }[]).find((b) => b.accountIndex === i)!.uiTokenAmount.amount);
    const stand = usdcBalanceTx('hd_before_swap', SWAP.slot - 1, pre) as unknown as SolanaFullTx;
    const v = (await straddle(10_000, { b3: SWAP.slot, usdc: { extra: [{ on: [TERMINAL_USDC], body: stand }] } }).result) as Series;
    const [d, e] = v.points as [DailyPoint, DailyPoint];
    expect(d.slice).toMatchObject({ usdc_end_raw: pre, swaps: { count: 16, forwarded_next_day: [] }, forward_of_prior_day_swap: [], forwards_without_swap: 0 });
    expect(e.slice).toMatchObject({ usdc_start_raw: pre, usdc_forwards: [FWD.signature], swaps: { count: 1, signatures: [SWAP.signature], forwarded_next_day: [] }, forward_of_prior_day_swap: [], forwards_without_swap: 0 });
    const num = (p: DailyPoint, k: string) => (p.slice as Record<string, number>)[k]!;
    expect(num(d, 'usdc_direct_raw') + num(e, 'usdc_direct_raw')).toBe(D2.direct_residual_raw);
  });

  it('two late forwards walking back to one swap take it once: the late walk stops at a swap it already matched (R31 re-review)', async () => {
    // A twin of the late forward one slot after it (same body, so the fee wallet signed it and 899bwz gained USDC): its
    // walk back passes both late forwards (skipped) and reaches the swap the first one took. Taking it again would count
    // the swap twice in day d's guard set (count 18, its USDC subtracted twice from the residual); value is unaffected.
    const forwards = JSON.parse(readFileSync(`${ROOT}/tests/fixtures/pump/terminal/usdc/forwards_2026-12-02.json`, 'utf8')) as SolanaFullTx[];
    const twin = clone(forwards.find((t) => t.transaction.signatures[0] === FWD.signature)!);
    twin.transaction.signatures[0] = 'late_twin';
    twin.slot = FWD.slot + 1;
    const r = straddle(1600, { days: 1, usdc: { extra: [{ on: [TERMINAL_USDC, USDC_PARTNER], body: twin }] } });
    const v = (await r.result) as Series;
    expect(asked(r.http)).toContain('late_twin');
    expect(v.points.map((p) => p.day)).toEqual(['2026-12-02']);
    expect(v.points[0]!.slice).toMatchObject({
      swaps: { count: 17, usdc_raw: D2.swap_usdc_in_raw, signatures: D2.swaps.map((x) => x.signature), forwarded_next_day: [SWAP.signature] },
      usdc_direct_raw: 1_503_749_334, forwards_without_swap: 0,
    });
  });
});

// ---- pump.app_fees_daily ---------------------------------------------------------------------------------------------

/** Day 12-05 alone, as Terminal's. */
const appFeeSettled = (chain: Chain, o: RunOpts = {}) => {
  const r = appFeeRun(chain, { ...DAY5, ...o });
  return { ...r, result: settle(r.result) };
};
const sigOf = (t: SolanaFullTx) => t.transaction.signatures[0]!;
/** The sample's fee-wallet-signed sweeps (the first signer is KfHbT5). */
const APP_SWEEPS = APP_FEE_SAMPLE.filter((t) => accountKeysOf(t)[0] === APP_FEE_WALLET);
/** A real sweep moved to `slot` under `sig`. */
const movedSweep = (sig: string, slot: number, i = 0): AppFeeRow => ({ body: APP_SWEEPS[i]!, slot, sig });

describe('pump.app_fees_daily', () => {
  it('is registered on the log_scan rung (rows onchain by the rung), usdNative, and reads no EVM chain', () => {
    const a = getAdapter('pump.app_fees_daily');
    expect(adapterNames()).toContain('pump.app_fees_daily');
    expect(ADAPTER_SOURCE_TYPES['pump.app_fees_daily']).toBe('log_scan');
    expect(ADAPTER_ORIGINS['pump.app_fees_daily']).toBeUndefined();
    expect(a.needsRpc).toBe(false);
    expect(a.usdNative!(appFeeParams())).toBe(true);
    expect(chainOfSource(pumpBase, { type: 'adapter', name: 'pump.app_fees_daily', params: appFeeParams() })).toBe('solana:mainnet');
  });

  it('trimmed 12-05 fixture sums to its README figure (25 sweeps = 12,593.923405 USDC, exact raw)', async () => {
    expect(APP_SWEEPS).toHaveLength(APP_FEE_EXPECTED.sample_fee_sweeps);
    const r = appFeeSettled(appFeeChain(appFeeSampleRows()));
    const v = (await r.result) as Series;
    expect(v.points.map((p) => p.day)).toEqual(['2026-12-05']);
    const p = v.points[0]!;
    expect(APP_FEE_EXPECTED.sample_fee_usdc_raw).toBe(12_593_923_405);
    expect(p.slice).toMatchObject({ basis: 'fee_wallet_sweeps', mint: USDC_MINT, fee_raw: APP_FEE_EXPECTED.sample_fee_usdc_raw, sweeps: 25 });
    expect(p.value).toBe(12_593.923405);
    expect(p.amount).toBeUndefined();
    expect(v.token).toEqual(USD_TOKEN);
    expect(v.warnings?.map((w) => w.dedupeKey)).toEqual(['pump:app_fee_excluded_inflow:2026-12-05']);
    expect(r.storedAsked).toEqual([APP_FEE_METRIC]);
    expect(r.priceAsked).toEqual([]);
    // Every tx of the day read once; the scan account read once (its mint), before any signature page.
    const methods = methodsOf(r.http);
    expect(methods.filter((m) => m === 'getTransaction')).toHaveLength(32);
    expect(methods.filter((m) => m === 'getMultipleAccounts')).toHaveLength(1);
    expect(methods.indexOf('getMultipleAccounts')).toBeLessThan(methods.indexOf('getSignaturesForAddress'));
    expect(v.detail).toMatch(/1 day: 25 sweeps by KfHbT5Jrr5SV3CDkQVCLiSNWyVv5DmuVaCzbAHrzMFQ/);
    expect(v.detail).not.toContain('SECRETKEY');
  });

  it('counts only fee-wallet-signed USDC inflows (Review Focus 3): the 5,000,000 USDC top-up and the payouts are excluded, listed', async () => {
    const v = (await appFeeSettled(appFeeChain(appFeeSampleRows())).result) as Series;
    const p = v.points[0]!;
    const excluded = [...APP_FEE_EXPECTED.sample_excluded_inflows].sort((a, b) => a.usdc_raw - b.usdc_raw).reverse();
    expect(excluded.map((e) => e.usdc_raw)).toEqual([5_000_000_000_000, 1000]);
    expect(p.slice).toEqual({
      basis: 'fee_wallet_sweeps', mint: USDC_MINT, fee_raw: 12_593_923_405, sweeps: 25, payouts: APP_FEE_EXPECTED.sample_payouts, other_txs: 0,
      excluded_inflow_raw: 5_000_000_001_000, excluded_inflow_txs: 2,
      // Oldest first: the top-up (slot 477854955) before the 1000-raw inflow (477911350).
      excluded_inflows: excluded.map((e) => ({ signature: e.sig, signers: e.signers, usdc_raw: e.usdc_raw })),
      boundary_slots: [B('2026-12-05'), B('2026-12-06')],
    });
    expect(APP_FEE_EXPECTED.sample_payouts).toBe(5);
    expect(p.value).toBe(12_593.923405);
  });

  it('warns once per day on excluded inflows, with their count, raw USDC and signers; the value still excludes them', async () => {
    const v = (await appFeeSettled(appFeeChain(appFeeSampleRows())).result) as Series;
    const signers = [...new Set(APP_FEE_EXPECTED.sample_excluded_inflows.flatMap((e) => e.signers))].sort();
    expect(v.warnings).toEqual([{
      dedupeKey: 'pump:app_fee_excluded_inflow:2026-12-05',
      detail: { day: '2026-12-05', excluded_inflow_txs: 2, excluded_inflow_raw: 5_000_000_001_000, signers, note: expect.stringMatching(/not signed by the fee wallet/) },
    }]);
    expect(v.points[0]!.value).toBe(12_593.923405);
    // A day without one: no warning.
    const quiet = (await appFeeSettled(appFeeChain(APP_SWEEPS.slice(0, 2).map((body) => ({ body })))).result) as Series;
    expect(quiet.warnings).toBeUndefined();
  });

  it('"signed by the fee wallet" means its signer set, not its account keys', async () => {
    const SWEEP0_RAW = 366_070_300;
    // The 1000-raw inflow with KfHbT5 appended as a read-only unsigned key: still an excluded inflow.
    const dust = clone(APP_FEE_SAMPLE.find((t) => sigOf(t) === APP_FEE_EXPECTED.sample_excluded_inflows.find((e) => e.usdc_raw === 1000)!.sig)!);
    const m = dust.transaction.message as { accountKeys: string[]; header: { numReadonlyUnsignedAccounts: number; numRequiredSignatures: number } };
    expect(m.accountKeys).not.toContain(APP_FEE_WALLET);
    m.accountKeys.push(APP_FEE_WALLET);
    m.header.numReadonlyUnsignedAccounts++;
    dust.meta!.preBalances!.push(0);
    dust.meta!.postBalances!.push(0);
    expect(accountKeysOf(dust)).toContain(APP_FEE_WALLET);
    const v = (await appFeeSettled(appFeeChain([{ body: dust }, { body: APP_SWEEPS[0]! }])).result) as Series;
    expect(v.points[0]!.slice).toMatchObject({ fee_raw: SWEEP0_RAW, sweeps: 1, excluded_inflow_txs: 1, excluded_inflow_raw: 1000 });
    // A sweep whose fee payer is another wallet: KfHbT5 is the second signer, and it is still a sweep.
    const paid = clone(APP_SWEEPS[0]!);
    const pm = paid.transaction.message as { accountKeys: string[]; header: { numRequiredSignatures: number }; instructions: { accounts: number[]; programIdIndex: number }[] };
    pm.accountKeys.unshift(PAYER);
    pm.header.numRequiredSignatures = 2;
    for (const ix of pm.instructions) { ix.programIdIndex++; ix.accounts = ix.accounts.map((a) => a + 1); }
    paid.transaction.signatures.push('PayerSig');
    paid.meta!.preBalances!.unshift(SOL);
    paid.meta!.postBalances!.unshift(SOL - 5000);
    for (const b of [...paid.meta!.preTokenBalances!, ...paid.meta!.postTokenBalances!]) b.accountIndex = (b.accountIndex as number) + 1;
    expect(accountKeysOf(paid).indexOf(APP_FEE_WALLET)).toBe(1);
    const w = (await appFeeSettled(appFeeChain([{ body: paid }])).result) as Series;
    expect(w.points[0]!.slice).toMatchObject({ fee_raw: SWEEP0_RAW, sweeps: 1, excluded_inflow_txs: 0 });
  });

  it('a fee-wallet-signed tx that lowers the scan account is a payout, never a negative sweep; no change is other', async () => {
    const amountOf = (t: SolanaFullTx, side: 'preTokenBalances' | 'postTokenBalances') => t.meta![side]!.find((b) => b.accountIndex === accountKeysOf(t).indexOf(APP_SCAN))!.uiTokenAmount as { amount: string };
    const out = clone(APP_SWEEPS[0]!);
    amountOf(out, 'postTokenBalances').amount = (BigInt(amountOf(out, 'preTokenBalances').amount) - 7n).toString();
    const flat = clone(APP_SWEEPS[1]!);
    amountOf(flat, 'postTokenBalances').amount = amountOf(flat, 'preTokenBalances').amount;
    const kept = APP_SWEEPS[2]!;
    const v = (await appFeeSettled(appFeeChain([{ body: out }, { body: flat }, { body: kept }])).result) as Series;
    const raw = Number(BigInt(amountOf(kept, 'postTokenBalances').amount) - BigInt(amountOf(kept, 'preTokenBalances').amount));
    expect(v.points[0]!.slice).toMatchObject({ fee_raw: raw, sweeps: 1, payouts: 1, other_txs: 1, excluded_inflow_txs: 0, excluded_inflows: [] });
    expect(v.points[0]!.value).toBe(raw / 1e6);
  });

  it('a day before valid_from is not written, never 0', async () => {
    // valid_from 2026-10-19T20:17Z: on 10-21 (window 10-18..10-20) only 10-20 is read; 10-18 and 10-19 are not written.
    const rows = [movedSweep('day19', B('2026-10-19') + 50), movedSweep('day20', B('2026-10-20') + 50, 1)];
    const r = appFeeSettled(appFeeChain(rows), { now: '2026-10-21T03:00:00.000Z', stored: [] });
    const v = (await r.result) as Series;
    expect(v.points.map((p) => p.day)).toEqual(['2026-10-20']);
    expect(v.points[0]!.slice).toMatchObject({ sweeps: 1 });
    expect(v.detail).toMatch(/2 days before valid_from 2026-10-19T20:17:00Z not written/);
    expect(r.http.calls.some((c) => JSON.stringify(c.body).includes('day19'))).toBe(false);
    // Every day of the window before valid_from: fails before any request, nothing written.
    const none = appFeeSettled(appFeeChain(rows), { now: '2026-10-20T03:00:00.000Z', stored: [] });
    await expect(none.result).rejects.toThrow(/pump: no day of the window starts on or after valid_from 2026-10-19T20:17:00Z/);
    expect(none.http.calls).toHaveLength(0);
  });

  it('a non-USDC scan account fails before any scan; so does a missing or non-token account', async () => {
    const sol = appFeeSettled(appFeeChain(appFeeSampleRows(), { account: tokenAccountData(SOL_MINT) }));
    await expect(sol.result).rejects.toThrow(new RegExp(`pump: scan_account app_fee_usdc_account ${APP_SCAN} is a token account of mint ${SOL_MINT}, not USDC ${USDC_MINT}`));
    expect(methodsOf(sol.http)).toEqual(['getMultipleAccounts']);
    await expect(appFeeSettled(appFeeChain(appFeeSampleRows(), { account: null })).result).rejects.toThrow(new RegExp(`pump: scan_account app_fee_usdc_account ${APP_SCAN}: no account`));
    await expect(appFeeSettled(appFeeChain(appFeeSampleRows(), { account: Buffer.alloc(208) })).result).rejects.toThrow(/is not an SPL token account \(208 bytes, not 165\)/);
  });

  it('a tx whose scan-account balance is of another mint, or garbled, fails naming the tx', async () => {
    const t = clone(APP_SWEEPS[0]!);
    const i = accountKeysOf(t).indexOf(APP_SCAN);
    t.meta!.postTokenBalances!.find((b) => b.accountIndex === i)!.mint = SOL_MINT;
    await expect(appFeeSettled(appFeeChain([{ body: t }])).result).rejects.toThrow(new RegExp(`pump: app-fee transaction ${sigOf(t)}: the post token balance of ${APP_SCAN} is of mint ${SOL_MINT}, not USDC`));
    const g = clone(APP_SWEEPS[0]!);
    (g.meta!.preTokenBalances!.find((b) => b.accountIndex === i)!.uiTokenAmount as { amount: unknown }).amount = 12.5;
    await expect(appFeeSettled(appFeeChain([{ body: g }])).result).rejects.toThrow(new RegExp(`pump: app-fee transaction ${sigOf(g)}: a pre token balance \\(account index ${i}\\) has no integer amount`));
    const none = clone(APP_SWEEPS[0]!);
    none.meta!.preTokenBalances = none.meta!.preTokenBalances!.filter((b) => b.accountIndex !== i);
    await expect(appFeeSettled(appFeeChain([{ body: none }])).result).rejects.toThrow(new RegExp(`pump: app-fee transaction ${sigOf(none)} has no pre USDC balance of ${APP_SCAN}`));
  });

  it('a day with no fee-wallet sweep fails (the sweep path moved?), never 0', async () => {
    const payoutsOnly = appFeeSampleRows().filter((r) => accountKeysOf(r.body as SolanaFullTx)[0] !== APP_FEE_WALLET);
    await expect(appFeeSettled(appFeeChain(payoutsOnly)).result).rejects.toThrow(
      new RegExp(`pump: no USDC sweep signed by ${APP_FEE_WALLET} into ${APP_SCAN} on 2026-12-05 \\(slots ${B('2026-12-05')}\\.\\.${B('2026-12-06')}; 7 txs read: 5 payouts, 2 excluded inflows, 0 other\\)`),
    );
  });

  it('validates the txs it reads: outside the day, failed though its row said not; a failed row is not read', async () => {
    const sig = sigOf(APP_SWEEPS[0]!);
    const outside = appFeeChain(appFeeSampleRows());
    (outside.txs.get(sig) as SolanaFullTx).slot = B('2026-12-06');
    await expect(appFeeSettled(outside).result).rejects.toThrow(new RegExp(`pump: app-fee transaction ${sig} is at slot ${B('2026-12-06')}`));
    const rows = appFeeSampleRows();
    rows[0] = { ...rows[0]!, err: { InstructionError: [0, { Custom: 1 }] } };
    const r = appFeeSettled(appFeeChain(rows));
    expect(((await r.result) as Series).points[0]!.slice).toMatchObject({ sweeps: 24, fee_raw: 12_593_923_405 - 366_070_300 });
    expect(r.http.calls.filter((c) => (c.body as { method: string }).method === 'getTransaction').map((c) => (c.body as { params: [string] }).params[0])).not.toContain(sig);
  });

  it('refuses max_scan_days 0 and a pump.fun host before any request', async () => {
    const r = appFeeSettled(appFeeChain(appFeeSampleRows()), { params: { ...appFeeParams(), max_scan_days: 0 } });
    await expect(r.result).rejects.toThrow(/max_scan_days: an integer 1\.\.400, not 0/);
    expect(r.http.calls).toHaveLength(0);
    const h = appFeeSettled(appFeeChain(appFeeSampleRows()), { env: { ORION_SOL_RPC_URL: 'https://rpc.pump.fun/x' } });
    await expect(h.result).rejects.toThrow(/pump\.fun/);
    expect(h.http.calls).toHaveLength(0);
  });

  // R38, tightened by R40: a day with no sweep stores 0 only when the fee wallet HOLDS a full day of fees: its own USDC
  // account (3F72P7) rose between the day's boundaries by at least 50% of the median of the line's last 7 days (stored
  // rows before the day, and days computed earlier in the same run). A moved sweep destination drains 3F72P7, so its
  // leftovers (review I1) never reach that. Otherwise, or with no reference day at all, it fails.
  describe('a held day: no sweep, the fee wallet\'s USDC rose a full day (R38, R40)', () => {
    const payoutsOnly = () => appFeeSampleRows().filter((r) => accountKeysOf(r.body as SolanaFullTx)[0] !== APP_FEE_WALLET);
    const at = (lo: number, hi: number) => [{ slot: B('2026-12-05') - 3, raw: lo }, { slot: B('2026-12-06') - 3, raw: hi }];
    // Seven stored days before 12-05 (median $150,000: threshold 75,000 USDC = 75_000_000_000 raw), plus an older huge day
    // and a later one, neither of the last 7 before the day.
    const week = ['2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'];
    const observations = [
      { day: '2026-11-20', value: 9_000_000 }, { day: '2026-11-27', value: 9_000_000 },
      ...week.map((day, i) => ({ day, value: [150_000, 140_000, 160_000, 155_000, 145_000, 150_000, 152_000][i]! })),
      { day: '2026-12-06', value: 1 },
    ];
    const THRESHOLD = 75_000_000_000;
    const prefix = `pump: no USDC sweep signed by ${APP_FEE_WALLET} into ${APP_SCAN} on 2026-12-05 \\(slots ${B('2026-12-05')}\\.\\.${B('2026-12-06')}; 7 txs read`;

    it('stores 0 with held: true and the advisory when the rise is a full day; payouts and excluded inflows still counted', async () => {
      const r = appFeeSettled(appFeeChain(payoutsOnly(), { walletUsdc: at(6_220_670_000, 90_000_000_000) }), { observations });
      const v = (await r.result) as Series;
      const p = v.points[0]!;
      expect(p.day).toBe('2026-12-05');
      expect(p.value).toBe(0);
      const rise = 90_000_000_000 - 6_220_670_000;
      expect(p.slice).toMatchObject({ basis: 'fee_wallet_sweeps', held: true, held_usdc_raw: rise, held_threshold_raw: THRESHOLD, fee_raw: 0, sweeps: 0, payouts: 5, excluded_inflow_txs: 2, boundary_slots: [B('2026-12-05'), B('2026-12-06')] });
      expect(v.warnings).toContainEqual({
        dedupeKey: 'pump:app_fee_held:2026-12-05',
        detail: { day: '2026-12-05', held_usdc_raw: rise, held_threshold_raw: THRESHOLD, reference_days: week, fee_wallet_usdc: APP_WALLET_USDC, note: expect.stringMatching(/R40/) },
      });
      expect(v.detail).toContain(`2026-12-05: fees held in the fee wallet (USDC rose ${rise}, ≥ threshold ${THRESHOLD} raw: 50% of the median of 7 days, R38/R40),`);
      expect(r.observationsAsked).toEqual([APP_FEE_METRIC]);
    });

    it('review I1: a no-sweep day with a small rise of 3F72P7 (leftovers after the destination moved) fails naming rise and threshold', async () => {
      await expect(appFeeSettled(appFeeChain(payoutsOnly(), { walletUsdc: at(1_000_000, 3_500_000) }), { observations }).result).rejects.toThrow(
        new RegExp(`${prefix}.*never 0; not held \\(R40\\): app_fee_wallet_usdc ${APP_WALLET_USDC} rose 2500000 raw USDC over the day \\(1000000 to 3500000\\), below the threshold ${THRESHOLD} raw \\(50% of the median \\$150000 of the line's last 7 days, 2026-11-28\\.\\.2026-12-04\\): not a full day of held fees`),
      );
    });

    it('the threshold is inclusive: a rise of exactly it is held, one raw below fails', async () => {
      const v = (await appFeeSettled(appFeeChain(payoutsOnly(), { walletUsdc: at(5, 5 + THRESHOLD) }), { observations }).result) as Series;
      expect(v.points[0]!.slice).toMatchObject({ held: true, held_usdc_raw: THRESHOLD });
      await expect(appFeeSettled(appFeeChain(payoutsOnly(), { walletUsdc: at(5, 4 + THRESHOLD) }), { observations }).result).rejects.toThrow(/not held \(R40\): .* rose 74999999999 raw USDC/);
    });

    it('days computed earlier in the same run are a reference too (a first backfill)', async () => {
      // 12-04 has one real sweep (366.0703 USDC); no stored day: the threshold is 183.03515 USDC = 183_035_150 raw.
      // Two stored days (300 and 1,000 USDC) and the computed 12-04: three reference days, median 366.0703 (without 12-04
      // there would be only two, too few: R40 fix round 3).
      const rows = [movedSweep('day04', B('2026-12-04') + 50), ...payoutsOnly()];
      const observations = [{ day: '2026-12-02', value: 300 }, { day: '2026-12-03', value: 1000 }];
      const run = (hi: number) => appFeeSettled(appFeeChain(rows, { walletUsdc: at(0, hi) }), { stored: ['2026-12-03'], observations }).result;
      const v = (await run(183_035_150)) as Series;
      expect(v.points.map((p) => [p.day, p.value])).toEqual([['2026-12-04', 366.0703], ['2026-12-05', 0]]);
      expect(v.points[1]!.slice).toMatchObject({ held: true, held_threshold_raw: 183_035_150 });
      await expect(run(183_035_149)).rejects.toThrow(/below the threshold 183035150 raw \(50% of the median \$366\.0703 of the line's last 3 days, 2026-12-02\.\.2026-12-04\)/);
    });

    it('no reference day at all (a first run) fails, never 0', async () => {
      await expect(appFeeSettled(appFeeChain(payoutsOnly(), { walletUsdc: at(0, 90_000_000_000) })).result).rejects.toThrow(
        new RegExp(`${prefix}.*never 0; not held \\(R40\\): no reference to judge a held day: 0 non-held days of the line among its last 7 before 2026-12-05, need 3`),
      );
    });

    // R40 fix round 3: the reference median counts only non-held days (a stored 0, or a computed point with held: true or
    // 0, is left out), so a run of held days cannot lower the bar; it needs at least 3 of them among the last 7 days.
    it('fewer than 3 non-held reference days among the last 7 fails, never 0 (held zeros do not count)', async () => {
      const few = [{ day: '2026-11-28', value: 150_000 }, { day: '2026-11-29', value: 150_000 }, { day: '2026-12-03', value: 0 }, { day: '2026-12-04', value: 0 }];
      await expect(appFeeSettled(appFeeChain(payoutsOnly(), { walletUsdc: at(0, 90_000_000_000) }), { observations: few }).result).rejects.toThrow(
        new RegExp(`${prefix}.*never 0; not held \\(R40\\): no reference to judge a held day: 2 non-held days of the line among its last 7 before 2026-12-05, need 3`),
      );
      // A third non-held day older than the last 7 rows does not count either.
      const old = [{ day: '2026-11-20', value: 150_000 }, ...['2026-11-25', '2026-11-26', '2026-11-27'].map((day) => ({ day, value: 0 })), ...few];
      await expect(appFeeSettled(appFeeChain(payoutsOnly(), { walletUsdc: at(0, 90_000_000_000) }), { observations: old }).result).rejects.toThrow(/no reference to judge a held day: 2 non-held days/);
    });

    it('two consecutive held days: the second is judged against the non-held median, not one lowered by held zeros', async () => {
      // Stored: 4 real days (11-27..11-30, median $150,000), then held zeros 12-01..12-03. The run computes 12-04 (held: a
      // full day's rise) and 12-05, whose rise is only 10,000 USDC. Counting the zeros, 12-05's last 7 days would have a
      // median of 0 (any rise passes); without them its reference is 11-28..11-30 (median $150,000, threshold 75,000 USDC).
      const runOf = [
        ...['2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30'].map((day, i) => ({ day, value: [150_000, 140_000, 160_000, 150_000][i]! })),
        ...['2026-12-01', '2026-12-02', '2026-12-03'].map((day) => ({ day, value: 0 })),
      ];
      const wallet = (third: number) => [{ slot: B('2026-12-04') - 3, raw: 1_000_000 }, { slot: B('2026-12-05') - 3, raw: 101_000_000_000 }, { slot: B('2026-12-06') - 3, raw: third }];
      const run = (third: number) => appFeeSettled(appFeeChain(payoutsOnly(), { walletUsdc: wallet(third) }), { stored: ['2026-12-03'], observations: runOf }).result;
      await expect(run(111_000_000_000)).rejects.toThrow(
        new RegExp(`no USDC sweep signed by ${APP_FEE_WALLET} into ${APP_SCAN} on 2026-12-05 .*rose 10000000000 raw USDC over the day \\(101000000000 to 111000000000\\), below the threshold 75000000000 raw \\(50% of the median \\$150000 of the line's last 3 days, 2026-11-28\\.\\.2026-11-30\\)`),
      );
      // A full day's rise on 12-05 is held; 12-04 was judged on its own last 7 (11-27..11-30: median $150,000).
      const v = (await run(181_000_000_000)) as Series;
      expect(v.points.map((p) => [p.day, p.value])).toEqual([['2026-12-04', 0], ['2026-12-05', 0]]);
      expect(v.points.map((p) => (p.slice as { held_threshold_raw: number }).held_threshold_raw)).toEqual([75_000_000_000, 75_000_000_000]);
      expect((v.warnings ?? []).filter((w) => w.dedupeKey.startsWith('pump:app_fee_held:')).map((w) => (w.detail as { reference_days: string[] }).reference_days)).toEqual([
        ['2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30'],
        ['2026-11-28', '2026-11-29', '2026-11-30'],
      ]);
    });

    it('a day with sweeps never reads the fee wallet\'s USDC account or the stored rows, and carries no held flag', async () => {
      const r = appFeeSettled(appFeeChain(appFeeSampleRows(), { walletUsdc: at(1, 2) }), { observations });
      const v = (await r.result) as Series;
      expect(v.points[0]!.slice).not.toHaveProperty('held');
      expect(JSON.stringify(r.http.calls)).not.toContain(APP_WALLET_USDC);
      expect(r.observationsAsked).toEqual([]);
    });

    it('no rise (flat or down), an unreadable balance, or another owner still fails, never 0', async () => {
      for (const [lo, hi] of [[5, 5], [9, 4]] as const) {
        await expect(appFeeSettled(appFeeChain(payoutsOnly(), { walletUsdc: at(lo, hi) }), { observations }).result).rejects.toThrow(
          new RegExp(`${prefix}.*never 0; not held \\(R40\\): app_fee_wallet_usdc ${APP_WALLET_USDC} rose ${hi - lo} raw USDC over the day \\(${lo} to ${hi}\\), below the threshold`),
        );
      }
      await expect(appFeeSettled(appFeeChain(payoutsOnly()), { observations }).result).rejects.toThrow(new RegExp(`${prefix}.*never 0; not held \\(R40\\): pump: app_fee_wallet_usdc ${APP_WALLET_USDC} has no successful tx before the boundary slot`));
      const stranger = [{ slot: B('2026-12-05') - 3, raw: 1, body: heldUsdcTx('wallet_usdc_0', B('2026-12-05') - 3, 1, APP_WALLET_USDC, PAYER) }, { slot: B('2026-12-06') - 3, raw: 9 }];
      await expect(appFeeSettled(appFeeChain(payoutsOnly(), { walletUsdc: stranger }), { observations }).result).rejects.toThrow(new RegExp(`not held \\(R40\\): pump: .*${APP_WALLET_USDC} is owned by ${PAYER}, not the fee wallet ${APP_FEE_WALLET}`));
    });
  });

  it('validates its params', () => {
    const v = getAdapter('pump.app_fees_daily').validateParams!;
    expect(v(appFeeParams(), { prices: loadPrices(ROOT) })).toEqual([]);
    for (const k of ['fee_wallet', 'fee_wallet_usdc', 'scan_account']) expect(v({ ...appFeeParams(), [k]: 'Bad Name' })).toContain(`${k} must be a contract name`);
    expect(v({ ...appFeeParams(), scan_account: 'app_fee_wallet' })).toContain('fee_wallet and scan_account must be two different contracts');
    expect(v({ ...appFeeParams(), valid_from: '2026-10-19' })).toContain('valid_from must be an ISO instant like 2026-10-19T20:17:00Z');
    expect(v({ ...appFeeParams(), price_ref: SOL_REF })).toContain('unknown param "price_ref"');
    expect(v({ ...appFeeParams(), max_scan_days: 401 })).toContain('max_scan_days: an integer 1..400, not 401');
  });
});
