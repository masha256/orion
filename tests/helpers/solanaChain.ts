import { expect } from 'vitest';
import { fakeHttp, type FakeHttp } from './fakeHttp.js';

/** A fake Solana node for the reader's tests (tests/ingest/solana.reader.test.ts) and the run-path tests that read through it. */
export const CHAIN_URL = 'https://solana-mainnet.example.com/v2/KEY';
// The real boundaries of tests/fixtures/pump/terminal/expected.json: 2026-12-05 and 2026-12-06 00:00:00Z.
export const T0 = 1796428800;
export const S0 = 477567109;
export const S1 = 477971213;
export const SLOTS_PER_DAY = S1 - S0; // 404,104 slots in 86,400 s
export const S2 = S0 + 2 * SLOTS_PER_DAY;
export const DAY5 = Date.parse('2026-12-05T00:00:00Z');
export const DAY6 = Date.parse('2026-12-06T00:00:00Z');
export const DAY7 = Date.parse('2026-12-07T00:00:00Z');
export const naturalTime = (s: number) => T0 + Math.floor(((s - S0) * 86400) / SLOTS_PER_DAY);
export const FAILED = { InstructionError: [0, { Custom: 1 }] };

export interface AddrSig {
  signature: string;
  slot: number;
  /** Position in its block (0 is the block's first transaction, never one of the address's here). */
  pos: number;
  err: unknown;
}
export interface Chain {
  head?: number;
  skipped?: Set<number>;
  empty?: Set<number>;
  /** Slots that answer -32009 ("missing in long-term storage") to their first read only. */
  transient?: Set<number>;
  times?: Map<number, number>;
  addr?: Record<string, AddrSig[]>;
  /** slot -> the getBlockTime reads of it (1 = its first) that answer -32009; every other read answers its time. */
  flaky?: Map<number, Set<number>>;
  /** A node that answers `before` with the whole block of the cursor still in (it filters by slot <= the cursor's). */
  sloppyBefore?: boolean;
}

/** A Solana node over the fake HTTP: getSlot, getBlockTime, getBlock and getSignaturesForAddress ordered by (slot, position). */
export function chainHttp(c: Chain, url: string = CHAIN_URL): FakeHttp {
  const head = c.head ?? S2 + 5000;
  const err = (code: number, message: string) => ({ jsonrpc: '2.0', id: 1, error: { code, message } });
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id: 1, result });
  const timeOf = (s: number) => c.times?.get(s) ?? naturalTime(s);
  const hole = (s: number) => {
    if (c.skipped?.has(s)) return err(-32007, `Slot ${s} was skipped, or missing due to ledger jump to recent snapshot`);
    if (c.transient?.delete(s)) return err(-32009, `Slot ${s} was skipped, or missing in long-term storage`);
    return null;
  };
  const reads = new Map<number, number>();
  const sigsIn = (address: string) => [...(c.addr?.[address] ?? [])].sort((a, b) => b.slot - a.slot || b.pos - a.pos);
  return fakeHttp({
    [url]: (_u: string, body?: unknown) => {
      const { method, params } = body as { method: string; params: unknown[] };
      switch (method) {
        case 'getSlot':
          return ok(head);
        case 'getBlockTime': {
          const s = params[0] as number;
          if (s > head) return err(-32004, `Block not available for slot ${s}`);
          const n = (reads.get(s) ?? 0) + 1;
          reads.set(s, n);
          if (c.flaky?.get(s)?.has(n)) return err(-32009, `Slot ${s} was skipped, or missing in long-term storage`);
          return hole(s) ?? ok(timeOf(s));
        }
        case 'getBlock': {
          const s = params[0] as number;
          const h = hole(s);
          if (h) return h;
          if (c.empty?.has(s)) return ok({ blockTime: timeOf(s), signatures: [] });
          const mine = Object.values(c.addr ?? {}).flat().filter((x) => x.slot === s).sort((a, b) => a.pos - b.pos);
          return ok({ blockTime: timeOf(s), signatures: [`first${s}`, ...mine.map((x) => x.signature)] });
        }
        case 'getSignaturesForAddress': {
          const [address, opts] = params as [string, { before?: string; limit: number; commitment: string }];
          expect(opts.commitment).toBe('finalized');
          let rows = sigsIn(address);
          if (opts.before) {
            const b = opts.before.startsWith('first')
              ? { slot: Number(opts.before.slice(5)), pos: 0 }
              : Object.values(c.addr ?? {}).flat().find((x) => x.signature === opts.before);
            if (!b) return err(-32602, 'Invalid param: unknown signature');
            rows = rows.filter((x) => x.slot < b.slot || (x.slot === b.slot && (c.sloppyBefore === true || x.pos < b.pos)));
          }
          return ok(rows.slice(0, opts.limit).map((x) => ({ signature: x.signature, slot: x.slot, err: x.err, memo: null, blockTime: timeOf(x.slot), confirmationStatus: 'finalized' })));
        }
        default:
          throw new Error(`fake chain: no method ${method}`);
      }
    },
  });
}
