import { base58Encode, USDC_MINT } from '../../prices/offchainMethods.js';
import { accountKeysOf, type SolanaFullTx } from './reader.js';

/**
 * Decoders for pump.fun's fee drains (Phase 3 R6): the pump program's Global, PumpSwap's GlobalConfig, the fee program's
 * BuybackVault, and the ClaimProtocolFees / SweepBuyback events a transaction logs. Layouts are the published Anchor IDLs
 * (pump `6EF8rr…`, pump_amm `pAMMBa…`, pump_fees `pfeeUx…`): an 8-byte discriminator, then the fields in IDL order,
 * little-endian. Every field read is checked (discriminator, length, base64, balance arrays); a mismatch throws naming
 * the account or the transaction, so a read fails rather than counting zero.
 */

export const SOL_MINT = 'So11111111111111111111111111111111111111112';
export { USDC_MINT };
/** The mint a ClaimProtocolFees event names for native SOL (the System Program id). */
export const NATIVE_SOL_MINT = '11111111111111111111111111111111';

const GLOBAL_DISCRIMINATOR = 'a7e8e8b1c86c727f';
const AMM_GLOBAL_CONFIG_DISCRIMINATOR = '95089ccaa0fcb0d9';
export const BUYBACK_VAULT_DISCRIMINATOR = '99a64790b3bd89fb';
export const BUYBACK_VAULT_SIZE = 208;
export const CLAIM_EVENT_DISCRIMINATOR = '83a3d1707b8569eb';
export const CLAIM_EVENT_SIZE = 121;
export const SWEEP_BUYBACK_EVENT_DISCRIMINATOR = '2b382ad69939a689';
export const SWEEP_BUYBACK_EVENT_SIZE = 121;

const PUBKEY = 32;

/** A little-endian reader over one account's or event's bytes that refuses to read past the end. */
function cursor(data: Buffer, what: string) {
  let at = 0;
  const need = (n: number) => {
    if (at + n > data.length) throw new Error(`${what}: ${data.length} bytes, too short (a field ends at byte ${at + n})`);
  };
  return {
    skip(n: number) {
      need(n);
      at += n;
    },
    u8(): number {
      need(1);
      return data.readUInt8(at++);
    },
    u64(): bigint {
      need(8);
      const v = data.readBigUInt64LE(at);
      at += 8;
      return v;
    },
    i64(): bigint {
      need(8);
      const v = data.readBigInt64LE(at);
      at += 8;
      return v;
    },
    pubkey(): string {
      need(PUBKEY);
      const v = base58Encode(data.subarray(at, at + PUBKEY));
      at += PUBKEY;
      return v;
    },
    pubkeys(n: number): string[] {
      return Array.from({ length: n }, () => this.pubkey());
    },
  };
}

function expectDiscriminator(data: Buffer, want: string, what: string): void {
  if (!Buffer.isBuffer(data)) throw new Error(`${what}: no account data`);
  const got = data.subarray(0, 8).toString('hex');
  if (data.length < 8 || got !== want) throw new Error(`${what}: discriminator ${got || '(none)'} is not ${want}`);
}

/** A bps field as a number in 1..10000 (a gross-up divides by it). */
function bps(v: bigint, what: string): number {
  if (v < 1n || v > 10_000n) throw new Error(`${what}: buyback_basis_points ${v} is not in 1..10000`);
  return Number(v);
}

export interface PumpGlobal {
  /** `fee_recipient`, then the 7 `fee_recipients`. */
  feeRecipients: string[];
  /** The 8 BuybackVaults the curve's buyback half is paid to. */
  buybackFeeRecipients: string[];
  buybackBps: number;
  /** `reserved_fee_recipient`, then the 7 `reserved_fee_recipients` (Mayhem). */
  reservedFeeRecipients: string[];
}

/** The pump program's Global (IDL order: initialized … buyback_fee_recipients, buyback_basis_points). */
export function decodeGlobal(data: Buffer, what = 'pump Global'): PumpGlobal {
  expectDiscriminator(data, GLOBAL_DISCRIMINATOR, what);
  const c = cursor(data, what);
  c.skip(8);
  c.skip(1); // initialized
  c.skip(PUBKEY); // authority
  const feeRecipient = c.pubkey();
  c.skip(5 * 8); // initial_virtual_token_reserves, initial_virtual_sol_reserves, initial_real_token_reserves, token_total_supply, fee_basis_points
  c.skip(PUBKEY); // withdraw_authority
  c.skip(1); // enable_migrate
  c.skip(2 * 8); // pool_migration_fee, creator_fee_basis_points
  const feeRecipients = c.pubkeys(7);
  c.skip(2 * PUBKEY); // set_creator_authority, admin_set_creator_authority
  c.skip(1); // create_v2_enabled
  c.skip(PUBKEY); // whitelist_pda
  const reservedFeeRecipient = c.pubkey();
  c.skip(1); // mayhem_mode_enabled
  const reservedFeeRecipients = c.pubkeys(7);
  c.skip(1); // is_cashback_enabled
  const buybackFeeRecipients = c.pubkeys(8);
  const buybackBps = bps(c.u64(), what);
  return { feeRecipients: [feeRecipient, ...feeRecipients], buybackFeeRecipients, buybackBps, reservedFeeRecipients: [reservedFeeRecipient, ...reservedFeeRecipients] };
}

/** PumpSwap's GlobalConfig (pump_amm IDL order: admin … buyback_fee_recipients, buyback_basis_points). */
export function decodeAmmGlobalConfig(data: Buffer, what = 'PumpSwap GlobalConfig'): { protocolFeeRecipients: string[]; buybackBps: number } {
  expectDiscriminator(data, AMM_GLOBAL_CONFIG_DISCRIMINATOR, what);
  const c = cursor(data, what);
  c.skip(8);
  c.skip(PUBKEY); // admin
  c.skip(2 * 8); // lp_fee_basis_points, protocol_fee_basis_points
  c.skip(1); // disable_flags
  const protocolFeeRecipients = c.pubkeys(8);
  c.skip(8); // coin_creator_fee_basis_points
  c.skip(3 * PUBKEY); // admin_set_coin_creator_authority, whitelist_pda, reserved_fee_recipient
  c.skip(1); // mayhem_mode_enabled
  c.skip(7 * PUBKEY); // reserved_fee_recipients
  c.skip(1); // is_cashback_enabled
  c.skip(8 * PUBKEY); // buyback_fee_recipients
  const buybackBps = bps(c.u64(), what);
  return { protocolFeeRecipients, buybackBps };
}

export interface BuybackVault {
  /** The only signer that may SweepBuyback this vault. */
  authority: string;
  /** Lamports swept out of the vault, ever. */
  totalClaimed: bigint;
  totalClaimedToken1: bigint;
  totalClaimedToken2: bigint;
}

/** The fee program's BuybackVault: exactly 208 bytes with discriminator 99a64790b3bd89fb. */
export function decodeBuybackVault(data: Buffer, what = 'BuybackVault'): BuybackVault {
  expectDiscriminator(data, BUYBACK_VAULT_DISCRIMINATOR, what);
  if (data.length !== BUYBACK_VAULT_SIZE) throw new Error(`${what}: ${data.length} bytes, not ${BUYBACK_VAULT_SIZE}`);
  const c = cursor(data, what);
  c.skip(8);
  const authority = c.pubkey();
  return { authority, totalClaimed: c.u64(), totalClaimedToken1: c.u64(), totalClaimedToken2: c.u64() };
}

// ---- transactions ----------------------------------------------------------------------------------------------------

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const PROGRAM_DATA = 'Program data: ';

const sigOf = (tx: SolanaFullTx): string => (Array.isArray(tx?.transaction?.signatures) && typeof tx.transaction.signatures[0] === 'string' ? tx.transaction.signatures[0] : '(no signature)');

/** The tx's meta, refused when absent. */
function metaOf(tx: SolanaFullTx): NonNullable<SolanaFullTx['meta']> {
  if (!tx || !tx.meta) throw new Error(`solana tx ${sigOf(tx)}: no meta`);
  return tx.meta;
}

/** The decoded `Program data:` logs that start with `discriminator`, each exactly `size` bytes; refused on a truncated log. */
function eventsOf(tx: SolanaFullTx, discriminator: string, size: number, name: string): Buffer[] {
  const meta = metaOf(tx);
  if (!Array.isArray(meta.logMessages)) throw new Error(`solana tx ${sigOf(tx)}: no log messages`);
  const out: Buffer[] = [];
  for (const line of meta.logMessages) {
    if (typeof line !== 'string') throw new Error(`solana tx ${sigOf(tx)}: a log message is not text`);
    // The node cuts logs past its limit: events after the cut are missing, so the tx cannot be read whole.
    if (line === 'Log truncated') throw new Error(`solana tx ${sigOf(tx)}: its logs are truncated`);
    if (!line.startsWith(PROGRAM_DATA)) continue;
    const b64 = line.slice(PROGRAM_DATA.length).trim();
    if (!BASE64.test(b64)) throw new Error(`solana tx ${sigOf(tx)}: a Program data log is not base64`);
    const data = Buffer.from(b64, 'base64');
    if (data.subarray(0, 8).toString('hex') !== discriminator) continue;
    if (data.length !== size) throw new Error(`solana tx ${sigOf(tx)}: a ${name} event of ${data.length} bytes, not ${size}`);
    out.push(data);
  }
  return out;
}

export interface ClaimEvent {
  /** The PumpSwap protocol fee recipient's index in GlobalConfig (1-8). */
  recipientIndex: number;
  recipient: string;
  destination: string;
  /** NATIVE_SOL_MINT for native SOL. */
  mint: string;
  amount: bigint;
  timestamp: number;
}

/**
 * Every ClaimProtocolFees event (`Program data:` with discriminator 83a3d1707b8569eb, 121 bytes: i64 timestamp, u8
 * recipient index, recipient, destination, mint, u64 amount) of a successful tx; a failed tx claimed nothing ([]).
 */
export function parseClaimEvents(tx: SolanaFullTx): ClaimEvent[] {
  const meta = metaOf(tx);
  if (meta.err !== null && meta.err !== undefined) return [];
  return eventsOf(tx, CLAIM_EVENT_DISCRIMINATOR, CLAIM_EVENT_SIZE, 'ClaimProtocolFees').map((d) => {
    const c = cursor(d, `solana tx ${sigOf(tx)} ClaimProtocolFees`);
    c.skip(8);
    const timestamp = Number(c.i64());
    const recipientIndex = c.u8();
    if (recipientIndex < 1 || recipientIndex > 8) throw new Error(`solana tx ${sigOf(tx)}: a ClaimProtocolFees event names recipient index ${recipientIndex}, not 1-8`);
    return { recipientIndex, recipient: c.pubkey(), destination: c.pubkey(), mint: c.pubkey(), amount: c.u64(), timestamp };
  });
}

/** Each account's lamports before and after the tx, by key (static, then loaded writable, then readonly). */
export function lamportBalances(tx: SolanaFullTx): Map<string, { pre: bigint; post: bigint }> {
  const meta = metaOf(tx);
  const keys = accountKeysOf(tx);
  const { preBalances: pre, postBalances: post } = meta;
  const okList = (xs: unknown): xs is number[] => Array.isArray(xs) && xs.length === keys.length && xs.every((x) => Number.isSafeInteger(x) && x >= 0);
  if (!okList(pre) || !okList(post)) throw new Error(`solana tx ${sigOf(tx)}: pre/postBalances do not hold one lamport balance per account key (${keys.length})`);
  const out = new Map<string, { pre: bigint; post: bigint }>();
  keys.forEach((k, i) => out.set(k, { pre: BigInt(pre[i]), post: BigInt(post[i]) }));
  return out;
}

/**
 * The lamports a successful tx's SweepBuyback instructions moved out of each BuybackVault (failed: an empty map). The
 * vaults are the ones the tx's SweepBuybackEvents name (fee program, 121 bytes: u8 index, u64 sol_amount, u64
 * token_amount, destination, buyback_vault, mint); each vault's lamport outflow (pre − post) must equal the sum of its
 * events' sol_amount, or the read fails naming the tx and the vault.
 */
export function sweepBuybackAmounts(tx: SolanaFullTx): Map<string, bigint> {
  const meta = metaOf(tx);
  const out = new Map<string, bigint>();
  if (meta.err !== null && meta.err !== undefined) return out;
  const events = eventsOf(tx, SWEEP_BUYBACK_EVENT_DISCRIMINATOR, SWEEP_BUYBACK_EVENT_SIZE, 'SweepBuyback');
  if (events.length === 0) return out;
  const balances = lamportBalances(tx);
  const byEvents = new Map<string, bigint>();
  for (const d of events) {
    const c = cursor(d, `solana tx ${sigOf(tx)} SweepBuyback`);
    c.skip(8);
    c.u8(); // index
    const sol = c.u64();
    c.u64(); // token_amount
    c.pubkey(); // destination
    const vault = c.pubkey();
    byEvents.set(vault, (byEvents.get(vault) ?? 0n) + sol);
  }
  for (const [vault, sol] of byEvents) {
    const b = balances.get(vault);
    if (!b) throw new Error(`solana tx ${sigOf(tx)}: SweepBuyback names vault ${vault}, which is not one of its accounts`);
    const outflow = b.pre - b.post;
    if (outflow !== sol) throw new Error(`solana tx ${sigOf(tx)}: vault ${vault} lost ${outflow} lamports, its SweepBuyback events say ${sol}`);
    out.set(vault, outflow);
  }
  return out;
}
