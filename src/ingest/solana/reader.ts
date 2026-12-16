import type { SolanaSignature, SolanaTransaction } from '../../prices/types.js';
import { HttpError, type HttpTransport } from '../transport/http.js';
import { MAX_SKIP_RUN, SKIPPED_SLOT_CODES, solanaCall, solanaPriceTransport, SolanaRpcError } from '../transport/solana.js';

/**
 * The Solana reader the PUMP fee-drain adapters share (Phase 3 R6): accounts, the signatures of an address between two
 * day boundaries, and full transactions, all over our own RPC (`solanaRpcUrl`), at finalized commitment. The slot search
 * is the price layer's (`solanaPriceTransport.slotAt` / `blockSignature`), composed unchanged; every request of the
 * reader, the search's included, goes through one limiter (≤ maxRps a second, ≤ maxInFlight at once) and backs off
 * 1, 2, 4, 8 s on HTTP 429 or JSON-RPC -32429 before failing the read.
 */

/** A day boundary: the first produced block with a transaction whose block time is ≥ the instant, and its first signature. */
export interface Boundary {
  slot: number;
  signature: string;
  blockTime: number;
}

export interface SolanaInnerInstruction {
  programIdIndex: number;
  accounts: number[];
  data: string;
  stackHeight?: number | null;
}

/** getTransaction (encoding json, finalized, maxSupportedTransactionVersion 1), with what the fee readers need. */
export interface SolanaFullTx extends SolanaTransaction {
  meta:
    | (NonNullable<SolanaTransaction['meta']> & {
        preBalances: number[];
        postBalances: number[];
        logMessages?: string[] | null;
        innerInstructions?: { index: number; instructions: SolanaInnerInstruction[] }[] | null;
      })
    | null;
  transaction: SolanaTransaction['transaction'] & { signatures: string[] };
}

export interface SolanaAccountData {
  lamports: number;
  owner: string;
  data: Buffer;
}

export interface SolanaReader {
  /** getMultipleAccounts (base64): one entry per key (null: no account), and the slot the node answered at. */
  accounts(keys: string[]): Promise<{ slot: number; values: (SolanaAccountData | null)[] }>;
  /** The address's signatures (successful and failed) with from.slot ≤ slot < until.slot, newest first. */
  signaturesBetween(address: string, from: Boundary, until: Boundary): Promise<SolanaSignature[]>;
  /**
   * The address's signatures (successful and failed) with afterSlot < slot ≤ throughSlot, newest first, paged from the
   * newest finalized one: for a window that ends at a read's context slot rather than at a boundary block.
   */
  signaturesInSlots(address: string, afterSlot: number, throughSlot: number): Promise<SolanaSignature[]>;
  /**
   * The address's newest finalized signature (successful or failed) as the node's signature index has it now; null when it
   * has none. The index can trail the finalized bank by a few slots (R37): this is how far it has got for the address.
   */
  newestSignature(address: string): Promise<SolanaSignature | null>;
  /** The address's newest successful signature in a block before `until`'s; null when its history has none. */
  lastSuccessBefore(address: string, until: Boundary): Promise<SolanaSignature | null>;
  transaction(sig: string): Promise<SolanaFullTx | null>;
  /** The first produced block whose block time is ≥ `tsMs` (stepping on over empty blocks to the first with a transaction). */
  boundaryAt(tsMs: number): Promise<Boundary>;
  /** B(d) = boundaryAt(d 00:00:00Z). */
  dayBoundary(dayMs: number): Promise<Boundary>;
  /** HTTP requests made so far, retries included. */
  readonly stats: { requests: number };
}

export interface SolanaReaderOptions {
  maxRps?: number;
  maxInFlight?: number;
  sleep?: (ms: number) => Promise<void>;
  /** The limiter's clock (ms). */
  now?: () => number;
}

/** The index space of meta.preBalances / postBalances: static keys, then the loaded writable, then readonly addresses. */
export function accountKeysOf(tx: SolanaTransaction): string[] {
  const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === 'string' ? k : k.pubkey));
  const loaded = tx.meta?.loadedAddresses;
  return [...keys, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
}

const BACKOFF_MS = [1000, 2000, 4000, 8000];
const RATE_LIMITED_RPC_CODE = -32429;
const SIGNATURE_PAGE = 1000;
/** lastSuccessBefore's page: the newest row before a boundary is nearly always the one (a failed row is rare). */
const LAST_SUCCESS_PAGE = 100;
/** lastSuccessBefore gives up after this many pages of failed rows (an address that only fails is not a balance). */
const LAST_SUCCESS_MAX_PAGES = 20;
/** getMultipleAccounts takes at most 100 keys. */
const MAX_ACCOUNTS = 100;
/** Bound on stepping back from the search's slot (it is exact on a monotonic chain; this only stops a runaway). */
const MAX_STEP_BACK = 4096;

/** At most `maxRps` starts in any 1000 ms and `maxInFlight` running; acquirers are served in order. */
function rateLimiter(maxRps: number, maxInFlight: number, sleep: (ms: number) => Promise<void>, now: () => number) {
  let inFlight = 0;
  const starts: number[] = [];
  let released: (() => void) | null = null;
  let gate: Promise<void> = Promise.resolve();
  const acquire = (): Promise<void> => {
    const turn = gate.then(async () => {
      for (;;) {
        if (inFlight >= maxInFlight) {
          await new Promise<void>((resolve) => (released = resolve));
          continue;
        }
        while (starts.length > 0 && now() - starts[0] >= 1000) starts.shift();
        if (starts.length >= maxRps) {
          await sleep(starts[0] + 1000 - now());
          continue;
        }
        starts.push(now());
        inFlight += 1;
        return;
      }
    });
    gate = turn.catch(() => undefined);
    return turn;
  };
  const release = () => {
    inFlight -= 1;
    const wake = released;
    released = null;
    wake?.();
  };
  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
  };
}

function isRateLimitedReply(reply: unknown): boolean {
  const e = (reply as { error?: { code?: unknown } } | null)?.error;
  return typeof e === 'object' && e !== null && e.code === RATE_LIMITED_RPC_CODE;
}

/** "Slot N was skipped, or missing in long-term storage": re-asked once before it counts as skipped (R9). */
const MISSING_IN_STORAGE_CODE = -32009;

const isSkippedSlot = (err: unknown) => err instanceof SolanaRpcError && err.code !== null && SKIPPED_SLOT_CODES.has(err.code);

export function solanaReader(http: HttpTransport, url: string, opts: SolanaReaderOptions = {}): SolanaReader {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const limiter = rateLimiter(opts.maxRps ?? 8, opts.maxInFlight ?? 4, sleep, opts.now ?? Date.now);
  const stats = { requests: 0 };
  // Every request, the composed slot search's included, is one limited POST; a 429 / -32429 waits outside the limiter.
  // The HTTP transport retries an HTTP 429 itself (createHttpTransport: a few attempts, Retry-After honoured) before it
  // throws, and those retries run inside each of this backoff's attempts: a 429 storm costs more requests and time than
  // 1+2+4+8 s, but stays bounded and only on the failure path (accepted, R7). stats.requests counts this layer's POSTs.
  const limited: HttpTransport = {
    async getJson() {
      throw new Error('the Solana reader only posts JSON-RPC');
    },
    async postJson(u, body, headers) {
      for (let attempt = 0; ; attempt++) {
        let reply: unknown;
        try {
          reply = await limiter.run(() => {
            stats.requests += 1;
            return http.postJson(u, body, headers);
          });
          if (!isRateLimitedReply(reply)) return reply;
          // The last -32429 reply goes back as it is: solanaCall turns it into a SolanaRpcError with its code.
          if (attempt >= BACKOFF_MS.length) return reply;
        } catch (err) {
          if (!(err instanceof HttpError && err.status === 429)) throw err;
          if (attempt >= BACKOFF_MS.length) throw new HttpError(`${err.message} (after backing off 1, 2, 4, 8 s)`, 429);
        }
        await sleep(BACKOFF_MS[attempt]);
      }
    },
  };
  // Refuses a pump.fun host (R8) before any request.
  const price = solanaPriceTransport(limited, url);
  const call = (method: string, params: unknown[]) => solanaCall(limited, url, method, params);

  /**
   * A block's time; null when the slot produced no block. A -32009 ("missing in long-term storage") can be a node's
   * transient answer for a produced block, so it is asked once more before the slot counts as skipped (R9): a boundary
   * taken one block late moves real balances.
   */
  const blockTime = async (slot: number): Promise<number | null> => {
    for (let attempt = 0; ; attempt++) {
      try {
        const t = await call('getBlockTime', [slot]);
        return typeof t === 'number' ? t : null;
      } catch (err) {
        if (attempt === 0 && err instanceof SolanaRpcError && err.code === MISSING_IN_STORAGE_CODE) continue;
        if (isSkippedSlot(err)) return null;
        throw err;
      }
    }
  };

  const boundaryAt = async (tsMs: number): Promise<Boundary> => {
    const ts = Math.ceil(tsMs / 1000);
    const iso = new Date(tsMs).toISOString();
    const found = await price.slotAt(ts);
    if (found === null) throw new Error(`solana: no finalized block at or after ${iso} yet`);
    // Exactly the first: step back while the previous produced block is also at or after ts (a block a few slots late
    // moves real balances).
    let slot: number = found;
    let knownTime: number | null = null;
    for (let steps = 0; ; steps++) {
      if (steps > MAX_STEP_BACK) throw new Error(`solana: stepped back ${MAX_STEP_BACK} blocks from the search for ${iso}`);
      let prev: number = slot - 1;
      let t: number | null = null;
      for (; prev >= 0 && slot - prev <= MAX_SKIP_RUN; prev--) {
        t = await blockTime(prev);
        if (t !== null) break;
      }
      if (t === null) throw new Error(`solana: ${MAX_SKIP_RUN} slots before ${slot} produced no block`);
      if (t < ts) break;
      slot = prev;
      knownTime = t;
    }
    // The boundary block's first transaction is the signature cursor: an empty block moves on to the next produced one.
    // The price writer seeks by the same rule (transport/solana.ts `firstTransactionFrom`, RET-329); this loop also needs
    // each block's time, so it reads getBlockTime first.
    for (let s = slot; s < slot + MAX_SKIP_RUN; s++) {
      const t = s === slot && knownTime !== null ? knownTime : await blockTime(s);
      if (t === null) {
        if (s === slot) throw new Error(`solana: slot ${s}, found as the block at ${iso}, now answers as skipped`);
        continue;
      }
      const sig = await price.blockSignature(s);
      if (sig !== null) return { slot: s, signature: sig, blockTime: t };
    }
    throw new Error(`solana: no transaction in the ${MAX_SKIP_RUN} slots from ${slot} (the block at ${iso})`);
  };

  return {
    stats,
    async accounts(keys) {
      if (keys.length > MAX_ACCOUNTS) throw new Error(`solana getMultipleAccounts: ${keys.length} keys, above ${MAX_ACCOUNTS}`);
      const r = (await call('getMultipleAccounts', [keys, { encoding: 'base64', commitment: 'finalized' }])) as { context?: { slot?: unknown }; value?: unknown } | null;
      if (!r || !Array.isArray(r.value) || r.value.length !== keys.length) throw new Error('solana getMultipleAccounts: the reply has no one account per key');
      if (typeof r.context?.slot !== 'number') throw new Error('solana getMultipleAccounts: the reply has no context slot');
      const values = (r.value as unknown[]).map((v, i): SolanaAccountData | null => {
        if (v === null) return null;
        const a = v as { lamports?: unknown; owner?: unknown; data?: unknown };
        const d = a.data;
        if (typeof a.lamports !== 'number' || typeof a.owner !== 'string' || !Array.isArray(d) || typeof d[0] !== 'string' || d[1] !== 'base64') {
          throw new Error(`solana getMultipleAccounts: account ${keys[i]} has no lamports, owner and base64 data`);
        }
        return { lamports: a.lamports, owner: a.owner, data: Buffer.from(d[0], 'base64') };
      });
      return { slot: r.context.slot, values };
    },
    async signaturesBetween(address, from, until) {
      if (until.slot < from.slot) throw new Error(`solana: boundary slot ${until.slot} is before ${from.slot}`);
      const out: SolanaSignature[] = [];
      // The first page starts before the until block's first transaction, so that block is excluded whole.
      let before = until.signature;
      for (;;) {
        const page = await price.signaturesBefore(address, before, SIGNATURE_PAGE);
        for (const row of page) if (row.slot >= from.slot && row.slot < until.slot) out.push(row);
        const last = page.at(-1);
        if (!last || page.length < SIGNATURE_PAGE || last.slot < from.slot) return out;
        before = last.signature;
      }
    },
    async signaturesInSlots(address, afterSlot, throughSlot) {
      if (throughSlot < afterSlot) throw new Error(`solana: slot ${throughSlot} is before ${afterSlot}`);
      const out: SolanaSignature[] = [];
      let before: string | null = null;
      for (;;) {
        const page = await price.signaturesBefore(address, before, SIGNATURE_PAGE);
        for (const row of page) if (row.slot > afterSlot && row.slot <= throughSlot) out.push(row);
        const last = page.at(-1);
        if (!last || page.length < SIGNATURE_PAGE || last.slot <= afterSlot) return out;
        before = last.signature;
      }
    },
    async newestSignature(address) {
      return (await price.signaturesBefore(address, null, 1))[0] ?? null;
    },
    async lastSuccessBefore(address, until) {
      // Before the until block's first transaction: that block is excluded whole (and its rows dropped if a node sends them).
      let before = until.signature;
      for (let n = 0; n < LAST_SUCCESS_MAX_PAGES; n++) {
        const page = await price.signaturesBefore(address, before, LAST_SUCCESS_PAGE);
        const found = page.find((row) => row.slot < until.slot && row.err === null);
        if (found) return found;
        const last = page.at(-1);
        if (!last || page.length < LAST_SUCCESS_PAGE) return null;
        before = last.signature;
      }
      throw new Error(`solana: ${address} has no successful transaction in the ${LAST_SUCCESS_MAX_PAGES * LAST_SUCCESS_PAGE} before slot ${until.slot}`);
    },
    async transaction(sig) {
      // json, finalized, maxSupportedTransactionVersion 1 (the price layer's read): pre/postBalances, logs and inner
      // instructions are part of every such reply.
      return (await price.getTransaction(sig)) as SolanaFullTx | null;
    },
    boundaryAt,
    dayBoundary: (dayMs) => boundaryAt(dayMs),
  };
}
