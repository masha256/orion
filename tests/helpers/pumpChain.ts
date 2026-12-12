import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadAsset } from '../../src/config/load.js';
import type { AssetConfig } from '../../src/config/schema.js';
import { getAdapter } from '../../src/ingest/adapters/registry.js';
import { accountKeysOf, type SolanaFullTx } from '../../src/ingest/solana/reader.js';
import { decodeAmmGlobalConfig, decodeBuybackVault, decodeGlobal, SOL_MINT, USDC_MINT } from '../../src/ingest/solana/pumpDecode.js';
import type { SourceContext } from '../../src/ingest/types.js';
import { fakeHttp, type FakeHttp } from './fakeHttp.js';
import { sourceCtx } from './sourceCtx.js';

/**
 * A fake Solana node for the pump adapters (Phase 3 R6) over tests/fixtures/pump: slot times on the real 2026-12-05/06
 * boundaries, blocks, address signatures, transactions and account reads, and builders for the curve's day state.
 */

// Real chain data (tests/fixtures/pump/README.md): Global, GlobalConfig and the 8 BuybackVaults at slot 478704853, a
// SweepBuyback by 4zmJQ6, and ClaimProtocolFees transactions with their expected events.
export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const FIX = `${ROOT}/tests/fixtures/pump`;
export const json = (p: string): unknown => JSON.parse(readFileSync(`${FIX}/${p}`, 'utf8')) as unknown;
export interface SnapAccount { address: string; lamports: number; owner: string; data_b64: string }
export const SNAP = json('accounts/snapshot.json') as { slot: number; accounts: Record<string, SnapAccount> };
export const snapData = (name: string) => Buffer.from(SNAP.accounts[name]!.data_b64, 'base64');
export const VAULT_NAMES = Array.from({ length: 8 }, (_, i) => `buyback_vault_${i + 1}`);
export const VAULTS = VAULT_NAMES.map((n) => SNAP.accounts[n]!.address);
export const GLOBAL = SNAP.accounts.pump_global!.address;
export const SWEEPER = '4zmJQ6KQXftutXjLAHJFmgANchhPD98Tm9vpNe3zogGP';
export const BUYBACK_WALLET = '2ifjKjqtETDeHXKsrRxeKWUuwUtXxNS4HepT6eftj6Qz';
export const SOL_REF = `solana:mainnet/${SOL_MINT}`;
export const KEYED = 'https://solana-mainnet.g.alchemy.com/v2/sol_SECRETKEY';
export const SWEEP_TX = json('tx/curve_sweep_buyback.json') as SolanaFullTx;
export const CLAIMS = json('claims-expected.json') as Record<string, { idx: number; recipient: string; dest?: string; mint: string; amount: number }[]>;
export const tx = (name: string) => json(`tx/${name}.json`) as SolanaFullTx;
export const clone = <T>(x: T): T => structuredClone(x);

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function b58decode(s: string): Buffer {
  let n = 0n;
  for (const ch of s) n = n * 58n + BigInt(B58.indexOf(ch));
  const bytes: number[] = [];
  for (; n > 0n; n >>= 8n) bytes.unshift(Number(n & 0xffn));
  for (let i = 0; i < s.length && s[i] === '1'; i++) bytes.unshift(0);
  return Buffer.from(bytes);
}

// ---- the adapter -------------------------------------------------------------------------------------------------------

// The real 2026-12-05 / 12-06 boundaries (terminal/expected.json); every other day's is S0 + k × SLOTS_PER_DAY.
export const T0 = 1796428800;
export const S0 = 477567109;
export const SLOTS_PER_DAY = 477971213 - S0;
export const naturalTime = (s: number) => T0 + Math.floor(((s - S0) * 86400) / SLOTS_PER_DAY);
/**
 * Block times through real (slot, time) anchors, linear between two and at SLOTS_PER_DAY outside them: each anchor's slot
 * is the first at or after its time, as on chain (its previous slot is a second or more earlier).
 */
export function anchoredTime(anchors: [number, number][]): (slot: number) => number {
  const a = [...anchors].sort((x, y) => x[0] - y[0]);
  return (s) => {
    const i = a.findIndex(([slot]) => slot > s);
    if (i === 0 || a.length === 1) {
      const [s0, t0] = a[0]!;
      return t0 + Math.floor(((s - s0) * 86400) / SLOTS_PER_DAY);
    }
    if (i < 0) {
      const [s1, t1] = a.at(-1)!;
      return t1 + Math.floor(((s - s1) * 86400) / SLOTS_PER_DAY);
    }
    const [s0, t0] = a[i - 1]!;
    const [s1, t1] = a[i]!;
    return t0 + Math.floor(((s - s0) * (t1 - t0)) / (s1 - s0));
  };
}
export const B = (day: string) => S0 + Math.round((Date.parse(`${day}T00:00:00Z`) / 1000 - T0) / 86400) * SLOTS_PER_DAY;
export const NOW = '2026-12-07T03:00:00.000Z';
export const HEAD = B('2026-12-07') + 14_000;
export const SOL = 1_000_000_000;
export const PAYER = 'Payer11111111111111111111111111111111111111';

export interface Row { signature: string; slot: number; pos: number; err: unknown }

/** A Solana node over the fake HTTP: slot times, blocks, address signatures, transactions and account reads. */
export class Chain {
  rows = new Map<string, Row[]>();
  txs = new Map<string, unknown>();
  /** One getMultipleAccounts answer per call (the last repeats): context slot and data by address. */
  reads: { slot: number; data: Map<string, Buffer | null> }[] = [];
  head = HEAD;
  /** getTransaction answers after this many ms (0: at once); the most such requests ever open at a time is kept. */
  txLatencyMs = 0;
  txInFlightMax = 0;
  /** A slot's block time (default `naturalTime`; `anchoredTime` puts other real boundaries on their real slots). */
  timeOf: (slot: number) => number = naturalTime;
  /** The body of a tx with a signature row but no body here (default none: getTransaction answers null). */
  txFallback: ((sig: string) => unknown) | null = null;
  /**
   * What getSignaturesForAddress shows of an address's rows, finalized ones up to `head` (default all): a signature index
   * that trails the bank (R37) hides its newest rows. `opts` is the request's (limit 1: an index probe; no `before`: a
   * listing from the newest row).
   */
  signatureView: ((address: string, rows: Row[], opts: { before?: string; limit: number }) => Row[]) | null = null;

  add(address: string, row: Row, body?: unknown): void {
    this.rows.set(address, [...(this.rows.get(address) ?? []), row]);
    if (body !== undefined) this.txs.set(row.signature, body);
  }

  http(): FakeHttp {
    let accountCalls = 0;
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id: 1, result });
    const h = fakeHttp({
      [KEYED]: (_u: string, body?: unknown) => {
        const { method, params } = body as { method: string; params: unknown[] };
        switch (method) {
          case 'getSlot':
            return ok(this.head);
          case 'getBlockTime': {
            const s = params[0] as number;
            return s > this.head ? { jsonrpc: '2.0', id: 1, error: { code: -32004, message: `Block not available for slot ${s}` } } : ok(this.timeOf(s));
          }
          case 'getBlock': {
            const s = params[0] as number;
            const mine = [...this.rows.values()].flat().filter((r) => r.slot === s).sort((a, b) => a.pos - b.pos);
            return ok({ blockTime: this.timeOf(s), signatures: [`first${s}`, ...new Set(mine.map((r) => r.signature))] });
          }
          case 'getSignaturesForAddress': {
            const [address, opts] = params as [string, { before?: string; limit: number }];
            let rows = [...(this.rows.get(address) ?? [])].filter((r) => r.slot <= this.head).sort((a, b) => b.slot - a.slot || b.pos - a.pos);
            if (this.signatureView) rows = this.signatureView(address, rows, opts);
            if (opts.before) {
              const b = opts.before.startsWith('first') ? { slot: Number(opts.before.slice(5)), pos: 0 } : rows.find((r) => r.signature === opts.before);
              if (!b) throw new Error(`fake chain: unknown before ${opts.before}`);
              rows = rows.filter((r) => r.slot < b.slot || (r.slot === b.slot && r.pos < b.pos));
            }
            return ok(rows.slice(0, opts.limit).map((r) => ({ signature: r.signature, slot: r.slot, err: r.err, blockTime: this.timeOf(r.slot), memo: null, confirmationStatus: 'finalized' })));
          }
          case 'getTransaction': {
            const sig = params[0] as string;
            return ok(this.txs.get(sig) ?? (this.txFallback ? this.txFallback(sig) : null) ?? null);
          }
          case 'getMultipleAccounts': {
            const read = this.reads[Math.min(accountCalls++, this.reads.length - 1)]!;
            const keys = params[0] as string[];
            return ok({ context: { slot: read.slot }, value: keys.map((k) => {
              const d = read.data.get(k);
              return d === undefined || d === null ? null : { lamports: 1_000_000, owner: 'pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ', data: [d.toString('base64'), 'base64'], executable: false, rentEpoch: 0 };
            }) });
          }
          default:
            throw new Error(`fake chain: no method ${method}`);
        }
      },
    });
    if (this.txLatencyMs === 0) return h;
    const post = h.postJson.bind(h);
    let open = 0;
    h.postJson = async (u, body, headers) => {
      if ((body as { method: string }).method !== 'getTransaction') return post(u, body, headers);
      open += 1;
      this.txInFlightMax = Math.max(this.txInFlightMax, open);
      try {
        await new Promise((resolve) => setTimeout(resolve, this.txLatencyMs));
        return await post(u, body, headers);
      } finally {
        open -= 1;
      }
    };
    return h;
  }
}

/** A minimal successful (or failed) tx over `keys` with the given balances and logs. */
export function txOf(sig: string, slot: number, keys: string[], pre: number[], post: number[], logs: string[] = [], err: unknown = null) {
  return {
    slot, blockTime: naturalTime(slot),
    meta: { err, fee: 5000, preBalances: pre, postBalances: post, logMessages: logs, innerInstructions: [], preTokenBalances: [], postTokenBalances: [], loadedAddresses: { writable: [], readonly: [] } },
    transaction: { signatures: [sig], message: { header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 }, accountKeys: keys } },
  };
}

/** A SweepBuybackEvent log line (fee program): index, sol_amount, token_amount, destination, buyback_vault, mint. */
export function sweepEventLog(index: number, lamports: number, vault: string): string {
  const d = Buffer.alloc(121);
  Buffer.from('2b382ad69939a689', 'hex').copy(d, 0);
  d.writeUInt8(index, 8);
  d.writeBigUInt64LE(BigInt(lamports), 9);
  d.writeBigUInt64LE(5n, 17);
  b58decode(BUYBACK_WALLET).copy(d, 25);
  b58decode(vault).copy(d, 57);
  b58decode('Pre8AREmFPtoJFT8mQSXQLh56cwJmM7CFDRuoGBZiUP').copy(d, 89);
  return `Program data: ${d.toString('base64')}`;
}

/** Global with buyback_basis_points set; the 8 vaults with total_claimed set (snapshot values by default). */
export function globalData(bps = 5000): Buffer {
  const g = snapData('pump_global');
  g.writeBigUInt64LE(BigInt(bps), 997);
  return g;
}
export function vaultData(i: number, totalClaimed?: bigint): Buffer {
  const v = snapData(VAULT_NAMES[i]!);
  if (totalClaimed !== undefined) v.writeBigUInt64LE(totalClaimed, 40);
  return v;
}
export const snapTotal = (i: number) => decodeBuybackVault(snapData(VAULT_NAMES[i]!)).totalClaimed;
export function accountsRead(slot: number, opts: { bps?: number; totals?: (i: number) => bigint; vault?: (i: number) => Buffer | null } = {}) {
  const data = new Map<string, Buffer | null>([[GLOBAL, globalData(opts.bps)]]);
  VAULTS.forEach((v, i) => data.set(v, opts.vault ? opts.vault(i) : vaultData(i, opts.totals?.(i))));
  return { slot, data };
}

export interface CurveWorld {
  /** Each vault's lamports at a day's boundary (its last successful tx before it): one figure for all 8, or one each. */
  lamports: Record<string, number | number[]>;
  /** Sweeps by the sweeper: the slot and [vault index, lamports] pairs. */
  sweeps?: { slot: number; pos?: number; vaults: [number, number][] }[];
}

/** A chain holding the curve's day state: vault balances at each boundary, sweeps, and the start/end account reads. */
export function curveChain(w: CurveWorld, opts: { bps?: number } = {}): Chain {
  const c = new Chain();
  for (const [day, l] of Object.entries(w.lamports)) {
    const b = B(day);
    VAULTS.forEach((v, i) => {
      const L = Array.isArray(l) ? l[i]! : l;
      // The last successful tx before the boundary block holds the balance; a newer failed one and one inside the
      // boundary block (day `day` itself) must not be read as it.
      c.add(v, { signature: `bal_${day}_${i}`, slot: b - 2, pos: 1, err: null }, txOf(`bal_${day}_${i}`, b - 2, [PAYER, v], [10 * SOL, L - 1000], [10 * SOL - 5000, L]));
      c.add(v, { signature: `fail_${day}_${i}`, slot: b - 1, pos: 1, err: { InstructionError: [0, { Custom: 1 }] } }, txOf(`fail_${day}_${i}`, b - 1, [PAYER, v], [10 * SOL, 999], [10 * SOL - 5000, 999], [], { InstructionError: [0, { Custom: 1 }] }));
      c.add(v, { signature: `in_${day}_${i}`, slot: b, pos: 1, err: null }, txOf(`in_${day}_${i}`, b, [PAYER, v], [10 * SOL, 777], [10 * SOL - 5000, 777]));
    });
  }
  (w.sweeps ?? []).forEach((s, n) => {
    const sig = `sweep${n}`;
    const keys = [SWEEPER, BUYBACK_WALLET, ...s.vaults.map(([i]) => VAULTS[i]!)];
    const total = s.vaults.reduce((a, [, x]) => a + x, 0);
    const body = txOf(sig, s.slot, keys, [100 * SOL, 5 * SOL, ...s.vaults.map(([, x]) => x + 1_706_880)], [100 * SOL - 5000, 5 * SOL + total, ...s.vaults.map(() => 1_706_880)], s.vaults.flatMap(([i, x]) => ['Program pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ invoke [1]', 'Program log: Instruction: SweepBuyback', sweepEventLog(i, x, VAULTS[i]!)]));
    c.add(SWEEPER, { signature: sig, slot: s.slot, pos: s.pos ?? 3, err: null }, body);
    for (const [i] of s.vaults) c.add(VAULTS[i]!, { signature: sig, slot: s.slot, pos: s.pos ?? 3, err: null });
  });
  // The sweeper also signs other txs (no SweepBuyback) and fails some: both add nothing.
  c.add(SWEEPER, { signature: 'other', slot: B('2026-12-06') + 7, pos: 1, err: null }, txOf('other', B('2026-12-06') + 7, [SWEEPER, PAYER], [SOL, SOL], [SOL - 5000, SOL]));
  c.add(SWEEPER, { signature: 'failed_sweep', slot: B('2026-12-06') + 9, pos: 1, err: { InstructionError: [0, { Custom: 1 }] } });
  // The run's start and end reads: nothing swept between them (the counters do not move).
  c.reads = [accountsRead(HEAD - 300, { bps: opts.bps }), accountsRead(HEAD - 100, { bps: opts.bps })];
  // A curve trade into a vault in the end read's slot: the signature index covers that slot (R37), so the run lists at once.
  c.add(VAULTS[0]!, { signature: 'trade_at_end_read', slot: HEAD - 100, pos: 1, err: null });
  return c;
}

/** valid_from: a synthetic first day before every test day (pump.yaml has 2026-10-17, the line's `started`). */
export const TEST_VALID_FROM = '2026-09-01T00:00:00Z';
export const PARAMS = { global: 'pump_global', vaults: VAULT_NAMES, sweeper: 'vault_sweeper', valid_from: TEST_VALID_FROM, price_ref: SOL_REF, days: 3 };
export const METRIC = 'flow_usd.curve_fees';
export const pumpBase = loadAsset(ROOT, 'pump').config;

export function assetWith(params: Record<string, unknown>, contracts: Record<string, string> = {}): AssetConfig {
  const named = Object.fromEntries(VAULT_NAMES.map((n, i) => [n, VAULTS[i]!]));
  return {
    ...pumpBase,
    contracts: { ...pumpBase.contracts, pump_global: GLOBAL, vault_sweeper: SWEEPER, ...named, ...contracts },
    metrics: { ...pumpBase.metrics, [METRIC]: { type: 'flow', unit: 'usd', cadence: 'daily', staleness_days: 4, source: { type: 'adapter', name: 'pump.curve_fees_daily', params } } },
  } as unknown as AssetConfig;
}

export interface RunOpts {
  stored?: string[];
  backfillDays?: number;
  /** The run is an explicit `--backfill-days` run (ctx.explicitBackfill, R22). */
  explicitBackfill?: boolean;
  price?: (hourMs: number) => number | undefined;
  params?: Record<string, unknown>;
  contracts?: Record<string, string>;
  env?: Record<string, string>;
  /** The run's clock (default NOW, 2026-12-07T03:00Z: yesterday 12-06). */
  now?: string;
}

/** One curve run over the chain: what it asked of the stores, and the run's promise (unsettled: see the reader's pace). */
export function curveRun(chain: Chain, o: RunOpts = {}) {
  const http = chain.http();
  const params = o.params ?? PARAMS;
  const storedAsked: string[] = [];
  const priceAsked: { ref: string; fromMs: number; toMs: number }[] = [];
  const ctx: SourceContext = sourceCtx({
    asset: assetWith(params, o.contracts), nowIso: NOW, http, env: o.env ?? { ORION_SOL_RPC_URL: KEYED },
    storedFlowDays: async (m) => {
      storedAsked.push(m);
      return new Set(o.stored ?? []);
    },
    chainHourPrices: async (ref, fromMs, toMs) => {
      priceAsked.push({ ref, fromMs, toMs });
      const out = new Map<number, number>();
      for (let h = fromMs; h < toMs; h += 3_600_000) {
        const p = o.price ? o.price(h) : 56.2869;
        if (p !== undefined) out.set(h, p);
      }
      return out;
    },
    ...(o.backfillDays !== undefined ? { backfillDays: o.backfillDays } : {}),
    ...(o.explicitBackfill !== undefined ? { explicitBackfill: o.explicitBackfill } : {}),
  });
  return { http, storedAsked, priceAsked, result: getAdapter('pump.curve_fees_daily').run(ctx, params) };
}

// ---- pump.pumpswap_fees_daily ------------------------------------------------------------------------------------------

// PumpSwap's GlobalConfig (snapshot) and the claim path (scoping b-pumpswap.md): C1oVom claims every recipient's WSOL and
// USDC; a WSOL claim lands in its WSOL ATA AKJRX, a USDC claim in its USDC ATA AT8Sy. Each source scans its own mint's ATA
// (R14): the sol source AKJRX, the usdc source AT8Sy (which also carries USDC-only claim txs that never touch AKJRX).
export const GLOBAL_CONFIG = SNAP.accounts.amm_global_config!.address;
export const CLAIMER = 'C1oVomP6h1TbAyP9KETVFFhgVYXw2KrUsnLvwDQSC5r9';
export const SCANS = { sol: 'AKJRXDtaWtuc55tYUELTh7855GLUuWPG234AfkojYKBk', usdc: 'AT8SyZ9PRis8D6t91XEzN7ivvEcrdDfTCQTLVNhRRMwU' } as const;
const SCAN_NAMES = { sol: 'pumpswap_wsol_ata', usdc: 'pumpswap_usdc_ata' } as const;
/** GlobalConfig's 8 protocol_fee_recipients, in its order (bytes 57..313; buyback_basis_points at 899). */
export const RECIPIENTS = decodeAmmGlobalConfig(snapData('amm_global_config')).protocolFeeRecipients;
export const RECIPIENT_NAMES = RECIPIENTS.map((_, i) => `pumpswap_recipient_${i + 1}`);
export const SWAP_METRICS = { sol: 'flow_usd.pumpswap_fees_sol', usdc: 'flow_usd.pumpswap_fees_usdc' } as const;
export type SwapMint = keyof typeof SWAP_METRICS;
export const swapParams = (mint: SwapMint): Record<string, unknown> => ({
  global_config: 'amm_global_config', claimer: 'pumpswap_claimer', scan_account: SCAN_NAMES[mint], recipients: RECIPIENT_NAMES, mint,
  valid_from: '2026-11-25T21:10:00Z', days: 3, ...(mint === 'sol' ? { price_ref: SOL_REF } : {}),
});

/** GlobalConfig with buyback_basis_points (and optionally one recipient) replaced. */
export function globalConfigData(bps = 5000, recipient?: { index: number; address: string }): Buffer {
  const d = snapData('amm_global_config');
  d.writeBigUInt64LE(BigInt(bps), 899);
  if (recipient) b58decode(recipient.address).copy(d, 57 + 32 * recipient.index);
  return d;
}

/**
 * A claim tx: a fixture body, optionally moved to another slot under another signature. It sits in the history of each
 * claimer ATA (AKJRX, AT8Sy) its account keys hold, as on chain; `on` overrides that (a synthetic placement).
 */
export interface ClaimRow { body: SolanaFullTx; slot?: number; sig?: string; pos?: number; err?: unknown; on?: readonly string[] }

/** The claim txs on the claimer ATAs' histories (each at its own slot unless moved), and the GlobalConfig read. */
export function swapChain(claims: ClaimRow[], opts: { bps?: number; config?: Buffer | null } = {}): Chain {
  const c = new Chain();
  claims.forEach((r, n) => {
    const body = clone(r.body);
    if (r.slot !== undefined) body.slot = r.slot;
    if (r.sig !== undefined) body.transaction.signatures[0] = r.sig;
    const keys = accountKeysOf(body);
    const on = r.on ?? Object.values(SCANS).filter((a) => keys.includes(a));
    if (on.length === 0) throw new Error(`swapChain: ${body.transaction.signatures[0]} touches no claimer ATA; give it \`on\``);
    for (const a of on) c.add(a, { signature: body.transaction.signatures[0]!, slot: body.slot!, pos: r.pos ?? n + 1, err: r.err ?? body.meta?.err ?? null }, body);
  });
  c.reads = [{ slot: HEAD - 300, data: new Map([[GLOBAL_CONFIG, opts.config === undefined ? globalConfigData(opts.bps) : opts.config]]) }];
  return c;
}

/** PUMP with both PumpSwap metrics (sol and usdc), the sol or usdc one reading `params`. */
export function swapAsset(mint: SwapMint, params: Record<string, unknown>, contracts: Record<string, string> = {}): AssetConfig {
  const other: SwapMint = mint === 'sol' ? 'usdc' : 'sol';
  const metric = (p: Record<string, unknown>) => ({ type: 'flow', unit: 'usd', cadence: 'daily', staleness_days: 4, source: { type: 'adapter', name: 'pump.pumpswap_fees_daily', params: p } });
  return {
    ...pumpBase,
    contracts: {
      ...pumpBase.contracts, amm_global_config: GLOBAL_CONFIG, pumpswap_claimer: CLAIMER, [SCAN_NAMES.sol]: SCANS.sol, [SCAN_NAMES.usdc]: SCANS.usdc,
      ...Object.fromEntries(RECIPIENT_NAMES.map((n, i) => [n, RECIPIENTS[i]!])), ...contracts,
    },
    metrics: { ...pumpBase.metrics, [SWAP_METRICS[mint]]: metric(params), [SWAP_METRICS[other]]: metric(swapParams(other)) },
  } as unknown as AssetConfig;
}

/** One PumpSwap run (`mint`'s metric) over the chain, as curveRun. */
export function swapRun(chain: Chain, mint: SwapMint, o: RunOpts = {}) {
  const http = chain.http();
  const params = o.params ?? swapParams(mint);
  const storedAsked: string[] = [];
  const priceAsked: { ref: string; fromMs: number; toMs: number }[] = [];
  const ctx: SourceContext = sourceCtx({
    asset: swapAsset(mint, params, o.contracts), nowIso: NOW, http, env: o.env ?? { ORION_SOL_RPC_URL: KEYED },
    storedFlowDays: async (m) => {
      storedAsked.push(m);
      return new Set(o.stored ?? []);
    },
    chainHourPrices: async (ref, fromMs, toMs) => {
      priceAsked.push({ ref, fromMs, toMs });
      const out = new Map<number, number>();
      for (let h = fromMs; h < toMs; h += 3_600_000) {
        const p = o.price ? o.price(h) : 56.2869;
        if (p !== undefined) out.set(h, p);
      }
      return out;
    },
    ...(o.backfillDays !== undefined ? { backfillDays: o.backfillDays } : {}),
    ...(o.explicitBackfill !== undefined ? { explicitBackfill: o.explicitBackfill } : {}),
  });
  return { http, storedAsked, priceAsked, result: getAdapter('pump.pumpswap_fees_daily').run(ctx, params) };
}

// ---- pump.mayhem_fees_daily and pump.terminal_fees_daily ---------------------------------------------------------------

/** One run of adapter `name` on `asset` over the chain, as curveRun (the clock is `o.now`, default NOW). */
function adapterRun(name: string, asset: AssetConfig, chain: Chain, params: Record<string, unknown>, o: RunOpts) {
  const http = chain.http();
  const storedAsked: string[] = [];
  const priceAsked: { ref: string; fromMs: number; toMs: number }[] = [];
  const ctx: SourceContext = sourceCtx({
    asset, nowIso: o.now ?? NOW, http, env: o.env ?? { ORION_SOL_RPC_URL: KEYED },
    storedFlowDays: async (m) => {
      storedAsked.push(m);
      return new Set(o.stored ?? []);
    },
    chainHourPrices: async (ref, fromMs, toMs) => {
      priceAsked.push({ ref, fromMs, toMs });
      const out = new Map<number, number>();
      for (let h = fromMs; h < toMs; h += 3_600_000) {
        const p = o.price ? o.price(h) : 56.2869;
        if (p !== undefined) out.set(h, p);
      }
      return out;
    },
    ...(o.backfillDays !== undefined ? { backfillDays: o.backfillDays } : {}),
    ...(o.explicitBackfill !== undefined ? { explicitBackfill: o.explicitBackfill } : {}),
  });
  return { http, storedAsked, priceAsked, result: getAdapter(name).run(ctx, params) };
}

const flowMetric = (name: string, params: Record<string, unknown>) => ({ type: 'flow', unit: 'usd', cadence: 'daily', staleness_days: 4, source: { type: 'adapter', name, params } });

// Mayhem (scoping d-uncovered-fees.md §1.1): the agent Gygj9 signs one SweepFees a day at 00:00:00Z that drains the 8
// reserved fee recipients (pump Global `reserved_fee_recipients`) and their WSOL ATAs into itself.
export const AGENT = 'Gygj9QQby4j2jryqyqBHvLP7ctv2SaANgh4sCb69BUpA';
export const RESERVED = decodeGlobal(snapData('pump_global')).reservedFeeRecipients;
export const RESERVED_NAMES = RESERVED.map((_, i) => `mayhem_reserved_${i + 1}`);
export const MAYHEM_METRIC = 'flow_usd.mayhem_fees';
export const mayhemParams = (): Record<string, unknown> => ({ global: 'pump_global', reserved: RESERVED_NAMES, agent: 'mayhem_agent', usdc_probe: 'mayhem_reserved_usdc_probe', wsol_probe: 'mayhem_reserved_wsol_probe', valid_from: TEST_VALID_FROM, price_ref: SOL_REF, days: 3 });
/** R39: the reserved recipient 463MEn's USDC ATA; every USDC SweepFees touches it (and the other 7). */
export const USDC_PROBE = 'D3ANwvaijotpP2BZJTxHs7mdhKaNDZ8JgWAZRAGX5wva';
/** R38: the reserved recipient 463MEn's WSOL ATA; every SOL SweepFees drains it (and the other 7 reserved WSOL ATAs). */
export const WSOL_PROBE = 'BZeq7y8ajn5Pjpy5KjEhF6eBY2H9ippTpqCtQLQPsmJf';

/** The real SweepFees at `at` 00:00:00Z (= day at−1's fees). */
export const mayhemSweep = (at: string) => tx(`mayhem_sweep_at_${at}T00Z`);

/** A tx on the agent's history: a fixture or synthetic body, optionally moved (slot, signature, block time). */
export interface AgentRow { body: unknown; slot?: number; sig?: string; blockTime?: number; pos?: number; err?: unknown }

/** The sweep of `at` in the first block after B(at) (its real slot for 12-05 and 12-06; 12-04's is moved there). */
export const sweepRow = (at: string, o: Partial<AgentRow> = {}): AgentRow => ({ body: mayhemSweep(at), slot: B(at) + 1, ...o });

/** An agent trade (no SweepFees): moves no reserved lamports. */
export const agentTrade = (sig: string, slot: number): AgentRow => ({ body: txOf(sig, slot, [AGENT, PAYER], [10 * SOL, SOL], [10 * SOL - 5000, SOL]), pos: 5 });

/** The reserved recipients' lamports at `slot`: one synthetic tx each (all 8 at `lamports`, or one figure each). */
export interface ReservedBalance { slot: number; lamports: number | number[] }

/**
 * The agent's history (`rows`); a row whose body holds the USDC probe is on the probe's history too (R39), as are
 * `probeRows` alone (e.g. users' trades into it); likewise the WSOL probe and `wsolRows` (R38). `reserved` puts
 * synthetic balances on the 8 reserved recipients (R38).
 */
export function mayhemChain(rows: AgentRow[], opts: { global?: Buffer | null; probeRows?: AgentRow[]; wsolRows?: AgentRow[]; reserved?: ReservedBalance[] } = {}): Chain {
  const c = new Chain();
  const load = (r: AgentRow, n: number, on: 'agent' | 'usdc' | 'wsol') => {
    const body = clone(r.body) as SolanaFullTx;
    if (r.slot !== undefined) body.slot = r.slot;
    if (r.sig !== undefined) body.transaction.signatures[0] = r.sig;
    if (r.blockTime !== undefined) body.blockTime = r.blockTime;
    const row = { signature: body.transaction.signatures[0]!, slot: body.slot, pos: r.pos ?? n + 1, err: r.err ?? body.meta?.err ?? null };
    const keys = accountKeysOf(body);
    if (on === 'agent') c.add(AGENT, row, body);
    if (on === 'usdc' || (on === 'agent' && keys.includes(USDC_PROBE))) c.add(USDC_PROBE, row, body);
    if (on === 'wsol' || (on === 'agent' && keys.includes(WSOL_PROBE))) c.add(WSOL_PROBE, row, body);
  };
  rows.forEach((r, n) => load(r, n, 'agent'));
  (opts.probeRows ?? []).forEach((r, n) => load(r, n, 'usdc'));
  (opts.wsolRows ?? []).forEach((r, n) => load(r, n, 'wsol'));
  (opts.reserved ?? []).forEach(({ slot, lamports }, k) => {
    RESERVED.forEach((address, i) => {
      const l = Array.isArray(lamports) ? lamports[i]! : lamports;
      const sig = `reserved_${k}_${i}`;
      c.add(address, { signature: sig, slot, pos: 1, err: null }, txOf(sig, slot, [PAYER, address], [10 * SOL, l - 1000], [10 * SOL - 5000, l]));
    });
  });
  c.reads = [{ slot: HEAD - 300, data: new Map([[GLOBAL, opts.global === undefined ? globalData() : opts.global]]) }];
  return c;
}

export function mayhemAsset(params: Record<string, unknown>, contracts: Record<string, string> = {}): AssetConfig {
  return {
    ...pumpBase,
    contracts: { ...pumpBase.contracts, pump_global: GLOBAL, mayhem_agent: AGENT, mayhem_reserved_usdc_probe: USDC_PROBE, mayhem_reserved_wsol_probe: WSOL_PROBE, ...Object.fromEntries(RESERVED_NAMES.map((n, i) => [n, RESERVED[i]!])), ...contracts },
    metrics: { ...pumpBase.metrics, [MAYHEM_METRIC]: flowMetric('pump.mayhem_fees_daily', params) },
  } as unknown as AssetConfig;
}

export function mayhemRun(chain: Chain, o: RunOpts = {}) {
  const params = o.params ?? mayhemParams();
  return adapterRun('pump.mayhem_fees_daily', mayhemAsset(params, o.contracts), chain, params, o);
}

// Terminal (scoping §1.3; fixtures terminal/): fees accrue in J5XGH, which sweeps 50/50 to the treasury GKFwoa and the
// buyback wallet 78hoB and tops up the cashback float DoAsx.
export const FEE_WALLET = 'J5XGHmzrRmnYWbmw45DbYkdZAU2bwERFZ11qCDXPvFB5';
export const CASHBACK = 'DoAsxPQgiyAxyaJNvpAAUb2ups6rbJRdYrCPyWxwRxBb';
export const TREASURY = 'GKFwoagcyRMbgTurc11uSkzrh79AgrL72bF6M7JJaMvu';
export const TERMINAL_BUYBACK = '78hoB7emUo7zF5kdNf9TFxzpLRKCy8Jgft5cu69Byuax';
export const TERMINAL_METRIC = 'flow_usd.terminal_fees';
export const terminalParams = (): Record<string, unknown> => ({
  fee_wallet: 'terminal_fee_wallet', cashback: 'terminal_cashback', treasury: 'terminal_treasury', buyback: 'terminal_buyback',
  usdc_account: 'terminal_usdc', usdc_destinations: ['terminal_usdc_partner', 'terminal_usdc_rewards'], swap_pool: 'terminal_swap_pool', valid_from: TEST_VALID_FROM, price_ref: SOL_REF, days: 3,
});
export const TERMINAL_SWEEPS = json('terminal/sweeps_2026-12-05.json') as SolanaFullTx[];
export const TERMINAL_EXPECTED = json('terminal/expected.json') as { balances: Record<string, number>; sweeps_lamports: number; sweep_txs: number; terminal_sol_2026_12_05: number };
const boundaryTx = (acct: 'J5XGH' | 'DoAsx', day: string) => json(`terminal/boundary_${acct}_${day}.json`) as SolanaFullTx;

// Terminal's USDC leg (R31; fixtures terminal/usdc/): J5XGH swaps SOL→USDC on the PumpSwap SOL/USDC pool into its USDC
// account HDyBe6 and forwards the USDC to 899bwz (E6HyA4's) or Y112Hn (EkEoyR's); users' USDC-quoted trades pay 1 % into
// HDyBe6 directly.
export const TERMINAL_USDC = 'HDyBe6nbKzQ4cndSYTxZJkVFycP26QdKfyPryfqLYvis';
export const USDC_PARTNER = '899bwzifM2yhweQcM7hvPAFRv3ju2wGdhPuycBnS4aVW';
export const USDC_REWARDS = 'Y112HnGYngcMG6NX6wLSUUzKKJeqzKaGRz8V6fSu198';
export const SWAP_POOL = 'Gf7sXMoP8iRw4iiXmJ1nq4vxcRycbGXy5RL8a8LnTd3v';
export interface UsdcDayExpected {
  hdybe6_start_raw: number; hdybe6_end_raw: number; delta_hdybe6_raw: number; swap_usdc_in_raw: number; swap_count: number;
  swap_sol_j5_lamports: number; forwards_out_raw: { '899bwz': number; Y112Hn: number }; forwards_count: number; direct_residual_raw: number;
  forwards: { signature: string; slot: number; blockTime: number; hd_delta: number }[];
  swaps: { signature: string; slot: number; blockTime: number; usdc_in: number; j5_lamports: number; feeds: string }[];
  swap_search_tx_reads: number;
}
export const USDC_EXPECTED = json('terminal/usdc/expected_usdc.json') as {
  boundaries: Record<string, { slot: number; signature: string; blockTime: number }>;
  days: Record<string, UsdcDayExpected>;
};
const usdcFix = <T>(name: string) => json(`terminal/usdc/${name}.json`) as T;
/** Block times with the four real boundaries of the USDC fixtures (12-02, 12-03, 12-05, 12-06) on their real slots. */
export const usdcTime = anchoredTime(Object.values(USDC_EXPECTED.boundaries).map((b) => [b.slot, b.blockTime]));
/** B(d) of the USDC fixtures' days (the real slot). */
export const realB = (day: string) => USDC_EXPECTED.boundaries[day]!.slot;

export interface UsdcWorld {
  /** Fee days whose HDyBe6 / 899bwz / Y112Hn signature rows, forwards and swaps are loaded. */
  days: string[];
  /** Boundaries whose HDyBe6 boundary tx (its newest successful tx before B) is loaded (default: each day's and the next). */
  boundaries?: string[];
  /** Edits a fixture tx body before it is loaded (forwards, swaps, boundary txs), by signature. */
  edit?: (sig: string, body: SolanaFullTx) => void;
  /** Extra rows and bodies on HDyBe6's and the destinations' histories. */
  extra?: { on: string[]; body: SolanaFullTx; err?: unknown }[];
  /** The chain's block times (default `usdcTime`): a synthetic clock moves a boundary between two real txs. */
  time?: (slot: number) => number;
}

export interface TerminalWorld {
  /** The real boundary txs of J5XGH and DoAsx before B(12-05) and B(12-06) (default true). */
  real?: boolean;
  /** Synthetic balances [fee wallet, cashback] at a day's boundary (their last tx 2 slots before it; `at` the boundary slot). */
  balances?: Record<string, [number, number]>;
  /** Txs on the treasury's and the buyback wallet's histories (each under every one of the two it touches). */
  sweeps?: unknown[];
  /**
   * HDyBe6's USDC leg from the fixtures. None: HDyBe6 holds a flat FLAT_USDC_RAW at every boundary (one synthetic tx 3
   * slots before each of 12-05, 12-06 and the `balances` days), with no forward or swap: USDC part 0.
   */
  usdc?: UsdcWorld;
  /** The boundary slot of a synthetic balance day (default B(day)). */
  at?: (day: string) => number;
}

/** HDyBe6's balance in the SOL-only worlds (no USDC fixtures): the same at every boundary. */
export const FLAT_USDC_RAW = 1_000_000_000;
/** A user's tx leaving HDyBe6 (J5XGH's USDC account) at `raw` before and after. */
export function usdcBalanceTx(sig: string, slot: number, raw: number) {
  const body = txOf(sig, slot, [PAYER, TERMINAL_USDC], [10 * SOL, 2_039_280], [10 * SOL - 5000, 2_039_280]);
  const bal = { accountIndex: 1, mint: USDC_MINT, owner: FEE_WALLET, uiTokenAmount: { amount: String(raw), decimals: 6 } };
  (body.meta as { preTokenBalances: unknown[] }).preTokenBalances = [clone(bal)];
  (body.meta as { postTokenBalances: unknown[] }).postTokenBalances = [clone(bal)];
  return body;
}

/** A user's trade on HDyBe6's history that J5 did not sign (the swap search reads and discards it). */
const userTrade = (sig: string, slot: number) => txOf(sig, slot, [PAYER, TERMINAL_USDC], [10 * SOL, 2_039_280], [10 * SOL - 5000, 2_039_280]);

/** Loads the USDC fixtures of `w` onto the chain (real slots; the chain's clock is `usdcTime`). */
function loadUsdc(c: Chain, w: UsdcWorld): void {
  c.timeOf = w.time ?? usdcTime;
  const bodies = new Map<string, SolanaFullTx>();
  const put = (t: SolanaFullTx) => {
    const b = clone(t);
    w.edit?.(b.transaction.signatures[0]!, b);
    bodies.set(b.transaction.signatures[0]!, b);
  };
  const rowSlots = new Map<string, number>();
  for (const day of w.days) {
    for (const t of usdcFix<SolanaFullTx[]>(`forwards_${day}`)) put(t);
    for (const t of usdcFix<SolanaFullTx[]>(`swaps_${day}`)) put(t);
    for (const [short, address] of [['HDyBe6', TERMINAL_USDC], ['899bwz', USDC_PARTNER], ['Y112Hn', USDC_REWARDS]] as const) {
      const rows = usdcFix<{ signature: string; slot: number; err: unknown }[]>(`sigs_${short}_${day}`); // newest first
      rows.forEach((r, i) => {
        c.add(address, { signature: r.signature, slot: r.slot, pos: rows.length - i, err: r.err });
        rowSlots.set(r.signature, r.slot);
      });
    }
  }
  const bounds = w.boundaries ?? [...new Set(w.days.flatMap((d) => [d, addDaysIso(d, 1)]))];
  for (const day of bounds) {
    const t = usdcFix<SolanaFullTx>(`boundary_HDyBe6_${day}`);
    put(t);
    const sig = t.transaction.signatures[0]!;
    if (!rowSlots.has(sig)) c.add(TERMINAL_USDC, { signature: sig, slot: t.slot, pos: 0, err: null });
  }
  for (const x of w.extra ?? []) {
    const sig = x.body.transaction.signatures[0]!;
    bodies.set(sig, x.body);
    for (const a of x.on) c.add(a, { signature: sig, slot: x.body.slot, pos: 1_000_000, err: x.err ?? null });
    rowSlots.set(sig, x.body.slot);
  }
  for (const [sig, b] of bodies) c.txs.set(sig, b);
  c.txFallback = (sig) => (rowSlots.has(sig) ? userTrade(sig, rowSlots.get(sig)!) : null);
}

const addDaysIso = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export function terminalChain(w: TerminalWorld = {}): Chain {
  const c = new Chain();
  if (w.real !== false) {
    for (const day of ['2026-12-05', '2026-12-06']) {
      for (const [acct, address] of [['J5XGH', FEE_WALLET], ['DoAsx', CASHBACK]] as const) {
        const body = boundaryTx(acct, day);
        c.add(address, { signature: body.transaction.signatures[0]!, slot: body.slot, pos: 1, err: null }, body);
      }
    }
  }
  if (w.usdc) loadUsdc(c, w.usdc);
  else {
    for (const day of new Set(['2026-12-05', '2026-12-06', ...Object.keys(w.balances ?? {})])) {
      const s = (w.at ?? B)(day) - 3;
      c.add(TERMINAL_USDC, { signature: `hd_${day}`, slot: s, pos: 1, err: null }, usdcBalanceTx(`hd_${day}`, s, FLAT_USDC_RAW));
    }
  }
  for (const [day, [j, d]] of Object.entries(w.balances ?? {})) {
    const s = (w.at ?? B)(day) - 2;
    c.add(FEE_WALLET, { signature: `fw_${day}`, slot: s, pos: 1, err: null }, txOf(`fw_${day}`, s, [PAYER, FEE_WALLET], [10 * SOL, j - 1], [10 * SOL - 5000, j]));
    c.add(CASHBACK, { signature: `cb_${day}`, slot: s, pos: 2, err: null }, txOf(`cb_${day}`, s, [PAYER, CASHBACK], [10 * SOL, d - 1], [10 * SOL - 5000, d]));
  }
  for (const raw of w.sweeps ?? []) {
    const body = raw as SolanaFullTx;
    const keys = body.transaction.message.accountKeys.map((k) => (typeof k === 'string' ? k : k.pubkey));
    const row = { signature: body.transaction.signatures[0]!, slot: body.slot, pos: 3, err: body.meta?.err ?? null };
    for (const a of [TREASURY, TERMINAL_BUYBACK]) if (keys.includes(a)) c.add(a, row, body);
  }
  return c;
}

export function terminalAsset(params: Record<string, unknown>, contracts: Record<string, string> = {}): AssetConfig {
  return {
    ...pumpBase,
    contracts: { ...pumpBase.contracts, terminal_fee_wallet: FEE_WALLET, terminal_cashback: CASHBACK, terminal_treasury: TREASURY, terminal_buyback: TERMINAL_BUYBACK,
      terminal_usdc: TERMINAL_USDC, terminal_usdc_partner: USDC_PARTNER, terminal_usdc_rewards: USDC_REWARDS, terminal_swap_pool: SWAP_POOL, ...contracts },
    metrics: { ...pumpBase.metrics, [TERMINAL_METRIC]: flowMetric('pump.terminal_fees_daily', params) },
  } as unknown as AssetConfig;
}

export function terminalRun(chain: Chain, o: RunOpts = {}) {
  const params = o.params ?? terminalParams();
  return adapterRun('pump.terminal_fees_daily', terminalAsset(params, o.contracts), chain, params, o);
}

// ---- pump.app_fees_daily -----------------------------------------------------------------------------------------------

// The app fee (scoping; fixtures app_fee/): the fee wallet KfHbT5 sweeps USDC into the USDC token account 4iWr1P (~400 a
// day), which also takes non-fee inflows (the 5,000,000 USDC top-up) and pays out (~3.8k txs a day).
export const APP_FEE_WALLET = 'KfHbT5Jrr5SV3CDkQVCLiSNWyVv5DmuVaCzbAHrzMFQ';
export const APP_SCAN = '4iWr1Pc2cjnPxTUwbfSUZRGX9ffMAZwqpWyorfca2faN';
export const APP_FEE_METRIC = 'flow_usd.app_fees';
export const APP_FEE_SAMPLE = json('app_fee/sample_2026-12-05.json') as SolanaFullTx[];
export const APP_FEE_EXPECTED = json('app_fee/expected.json') as {
  sample_fee_sweeps: number; sample_fee_usdc_raw: number; sample_payouts: number;
  sample_excluded_inflows: { sig: string; usdc_raw: number; signers: string[] }[];
  full_day_2026_12_05: { fee_sweeps: number; fee_usdc: number };
};
export const appFeeParams = (): Record<string, unknown> => ({ fee_wallet: 'app_fee_wallet', fee_wallet_usdc: 'app_fee_wallet_usdc', scan_account: 'app_fee_usdc_account', valid_from: '2026-10-19T20:17:00Z', days: 3 });
/** R38: the fee wallet KfHbT5's own USDC account, where its fees wait for a sweep. */
export const APP_WALLET_USDC = '3F72P7DKhYUZtTtz7WcgTcqcTe8trr2z8TBRw2mVXtnr';
/** A user's tx leaving `account` (USDC of `owner`) at `raw` before and after. */
export function heldUsdcTx(sig: string, slot: number, raw: number, account = APP_WALLET_USDC, owner = APP_FEE_WALLET, mint = USDC_MINT) {
  const body = txOf(sig, slot, [PAYER, account], [10 * SOL, 2_039_280], [10 * SOL - 5000, 2_039_280]);
  const bal = { accountIndex: 1, mint, owner, uiTokenAmount: { amount: String(raw), decimals: 6 } };
  (body.meta as { preTokenBalances: unknown[] }).preTokenBalances = [clone(bal)];
  (body.meta as { postTokenBalances: unknown[] }).postTokenBalances = [clone(bal)];
  return body;
}

/** An SPL token account's data (165 bytes): mint, owner, amount. */
export function tokenAccountData(mint: string, owner = 'BNrYNyQZhdGRs8Rvi98WGTjhxab2wFTdGtVjW72RGyh4', amount = 0n): Buffer {
  const d = Buffer.alloc(165);
  b58decode(mint).copy(d, 0);
  b58decode(owner).copy(d, 32);
  d.writeBigUInt64LE(amount, 64);
  d.writeUInt8(1, 108); // state: initialized
  return d;
}

/** A tx on the scan account's history: a fixture or synthetic body, optionally moved (slot, signature). */
export interface AppFeeRow { body: unknown; slot?: number; sig?: string; pos?: number; err?: unknown }

/** The txs on 4iWr1P's history, and the scan account's read (USDC token account unless `account` says otherwise). */
export function appFeeChain(rows: AppFeeRow[], opts: { account?: Buffer | null; walletUsdc?: { slot: number; raw: number; body?: unknown }[] } = {}): Chain {
  const c = new Chain();
  // R38: the fee wallet's USDC account at the given slots (its newest tx before a boundary holds its balance there).
  (opts.walletUsdc ?? []).forEach(({ slot, raw, body }, k) => {
    const sig = `wallet_usdc_${k}`;
    c.add(APP_WALLET_USDC, { signature: sig, slot, pos: 1, err: null }, body ?? heldUsdcTx(sig, slot, raw));
  });
  rows.forEach((r, n) => {
    const body = clone(r.body) as SolanaFullTx;
    if (r.slot !== undefined) body.slot = r.slot;
    if (r.sig !== undefined) body.transaction.signatures[0] = r.sig;
    c.add(APP_SCAN, { signature: body.transaction.signatures[0]!, slot: body.slot, pos: r.pos ?? n + 1, err: r.err ?? body.meta?.err ?? null }, body);
  });
  c.reads = [{ slot: HEAD - 300, data: new Map([[APP_SCAN, opts.account === undefined ? tokenAccountData(USDC_MINT) : opts.account]]) }];
  return c;
}

/** The 32 real 12-05 txs, each at its own slot. */
export const appFeeSampleRows = (): AppFeeRow[] => APP_FEE_SAMPLE.map((body) => ({ body }));

export function appFeeAsset(params: Record<string, unknown>, contracts: Record<string, string> = {}): AssetConfig {
  return {
    ...pumpBase,
    contracts: { ...pumpBase.contracts, app_fee_wallet: APP_FEE_WALLET, app_fee_wallet_usdc: APP_WALLET_USDC, app_fee_usdc_account: APP_SCAN, ...contracts },
    metrics: { ...pumpBase.metrics, [APP_FEE_METRIC]: flowMetric('pump.app_fees_daily', params) },
  } as unknown as AssetConfig;
}

export function appFeeRun(chain: Chain, o: RunOpts = {}) {
  const params = o.params ?? appFeeParams();
  return adapterRun('pump.app_fees_daily', appFeeAsset(params, o.contracts), chain, params, o);
}
