import { describe, expect, it } from 'vitest';
import { closedDays, dayStartMs } from '../../src/ingest/solana/boundary.js';
import { accountKeysOf, solanaReader, type Boundary, type SolanaFullTx } from '../../src/ingest/solana/reader.js';
import { HttpError, type HttpTransport } from '../../src/ingest/transport/http.js';
import type { SolanaSignature } from '../../src/prices/types.js';
import { fakeHttp, type FakeHttp } from '../helpers/fakeHttp.js';

const URL_ = 'https://solana-mainnet.example.com/v2/KEY';
// The real boundaries of tests/fixtures/pump/terminal/expected.json: 2026-12-05 and 2026-12-06 00:00:00Z.
const T0 = 1796428800;
const S0 = 477567109;
const S1 = 477971213;
const SLOTS_PER_DAY = S1 - S0; // 404,104 slots in 86,400 s
const S2 = S0 + 2 * SLOTS_PER_DAY;
const DAY5 = Date.parse('2026-12-05T00:00:00Z');
const DAY6 = Date.parse('2026-12-06T00:00:00Z');
const DAY7 = Date.parse('2026-12-07T00:00:00Z');
const naturalTime = (s: number) => T0 + Math.floor(((s - S0) * 86400) / SLOTS_PER_DAY);
const FAILED = { InstructionError: [0, { Custom: 1 }] };

interface AddrSig {
  signature: string;
  slot: number;
  /** Position in its block (0 is the block's first transaction, never one of the address's here). */
  pos: number;
  err: unknown;
}
interface Chain {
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
function chainHttp(c: Chain): FakeHttp {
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
    [URL_]: (_u: string, body?: unknown) => {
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
const calls = (h: FakeHttp, method: string) => h.calls.filter((c) => (c.body as { method: string }).method === method);
const sigOf = (r: SolanaSignature) => r.signature;
/** A fake clock the limiter's sleep advances: no test waits in real time. */
function fakeClock() {
  let t = 0;
  return { sleep: async (ms: number) => { t += ms; }, now: () => t };
}

describe('solanaReader: exact UTC-day boundaries', () => {
  it('the day boundary is the first produced block at or after 00:00:00Z and its first signature', async () => {
    const h = chainHttp({});
    const r = solanaReader(h, URL_, fakeClock());
    expect(await r.dayBoundary(DAY5)).toEqual({ slot: S0, signature: `first${S0}`, blockTime: T0 });
    expect(await r.dayBoundary(DAY6)).toEqual({ slot: S1, signature: `first${S1}`, blockTime: T0 + 86400 });
    expect(r.stats.requests).toBe(h.calls.length);
  });

  it('a skipped boundary slot moves to the next produced block', async () => {
    // Review Focus 1: slot S0 answers -32007, S0+1 is produced but empty, S0+2 carries the first transaction.
    const h = chainHttp({ skipped: new Set([S0]), empty: new Set([S0 + 1]) });
    const r = solanaReader(h, URL_, fakeClock());
    const b = await r.dayBoundary(DAY5);
    expect(b).toEqual({ slot: S0 + 2, signature: `first${S0 + 2}`, blockTime: naturalTime(S0 + 2) });
    // Never a run-time instant: the boundary is a block of the chain.
    expect(b.blockTime).toBeGreaterThanOrEqual(T0);
  });

  it('an empty boundary block moves to the next block with a transaction', async () => {
    const h = chainHttp({ empty: new Set([S0, S0 + 1]) });
    const r = solanaReader(h, URL_, fakeClock());
    expect(await r.dayBoundary(DAY5)).toEqual({ slot: S0 + 2, signature: `first${S0 + 2}`, blockTime: naturalTime(S0 + 2) });
  });

  it('a late slot search steps back to the first produced block (transient -32009)', async () => {
    // The node answers -32009 once for each slot around the boundary, so the search lands past it; the reader steps
    // back over the earlier produced slots until the block before is under 00:00:00Z.
    const transient = new Set<number>();
    for (let s = S0 - 3; s <= S0 + 8; s++) transient.add(s);
    const h = chainHttp({ transient });
    const r = solanaReader(h, URL_, fakeClock());
    expect(await r.dayBoundary(DAY5)).toEqual({ slot: S0, signature: `first${S0}`, blockTime: T0 });
  });

  it('a boundary block that answers -32009 once is asked again and stays the boundary (R9)', async () => {
    // The reads of S0 the search and the reader make on a healthy node; the reader's own is the last one.
    const healthy = chainHttp({});
    await solanaReader(healthy, URL_, fakeClock()).dayBoundary(DAY5);
    const readsOfS0 = calls(healthy, 'getBlockTime').filter((c) => (c.body as { params: [number] }).params[0] === S0).length;
    expect(readsOfS0).toBeGreaterThan(0);
    // The same node, but the reader's read of S0 answers -32009 once: re-asked, it answers the block's time.
    const h = chainHttp({ flaky: new Map([[S0, new Set([readsOfS0])]]) });
    const r = solanaReader(h, URL_, fakeClock());
    expect(await r.dayBoundary(DAY5)).toEqual({ slot: S0, signature: `first${S0}`, blockTime: T0 });
    expect(calls(h, 'getBlockTime').filter((c) => (c.body as { params: [number] }).params[0] === S0)).toHaveLength(readsOfS0 + 1);
  });

  it('a slot that answers -32009 twice counts as skipped', async () => {
    // S0 is produced but the node keeps answering -32009 from the reader's read on; S0 + 1 is then the first block it
    // sees at or after 00:00:00Z.
    const healthy = chainHttp({});
    await solanaReader(healthy, URL_, fakeClock()).dayBoundary(DAY5);
    const readsOfS0 = calls(healthy, 'getBlockTime').filter((c) => (c.body as { params: [number] }).params[0] === S0).length;
    const h = chainHttp({ flaky: new Map([[S0, new Set([readsOfS0, readsOfS0 + 1])]]) });
    await expect(solanaReader(h, URL_, fakeClock()).dayBoundary(DAY5)).rejects.toThrow(/now answers as skipped/);
  });

  it('fails when the day has no finalized block yet', async () => {
    const r = solanaReader(chainHttp({ head: S0 - 10 }), URL_, fakeClock());
    await expect(r.dayBoundary(DAY5)).rejects.toThrow(/no finalized block at or after 2026-12-05T00:00:00.000Z/);
  });
});

describe('solanaReader: signatures between two boundaries', () => {
  const A = 'J5XGHmzrRmkTsLYmUZAfVjwKs1HCtyrtYz6JRdbX1iy';
  const sig = (slot: number, pos: number, i: number): AddrSig => ({ signature: `s${slot}_${pos}`, slot, pos, err: i % 7 === 0 ? FAILED : null });

  it('pages signatures between two boundaries', async () => {
    const list: AddrSig[] = [];
    for (let i = 1; i <= 1200; i++) list.push(sig(S0 - i, 1, i)); // before 12-05
    const inside: AddrSig[] = [];
    for (let p = 1; p <= 3; p++) inside.push(sig(S0, p, p)); // in the 12-05 boundary block: day 12-05
    for (let i = 0; i < 2295; i++) inside.push(sig(S0 + 1 + i * 150, 1, i));
    for (let p = 1; p <= 2; p++) inside.push(sig(S1 - 1, p, p)); // the last block before 12-06
    for (let p = 1; p <= 20; p++) list.push(sig(S1, p, p)); // in the 12-06 boundary block: day 12-06
    for (let i = 1; i <= 30; i++) list.push(sig(S1 + i, 1, i));
    list.push(...inside);
    expect(inside).toHaveLength(2300);
    const h = chainHttp({ addr: { [A]: list } });
    const r = solanaReader(h, URL_, fakeClock());
    const from = await r.dayBoundary(DAY5);
    const until = await r.dayBoundary(DAY6);
    const got = await r.signaturesBetween(A, from, until);
    const want = [...inside].sort((a, b) => b.slot - a.slot || b.pos - a.pos);
    expect(got.map(sigOf)).toEqual(want.map((x) => x.signature));
    // Failed rows are kept, with their err.
    expect(got.filter((x) => x.err !== null).length).toBe(want.filter((x) => x.err !== null).length);
    expect(got.filter((x) => x.err !== null).length).toBeGreaterThan(0);
    // Three pages of 1000: the first before the 12-06 boundary block's first tx, each next one before the last row.
    const pages = calls(h, 'getSignaturesForAddress').map((c) => ((c.body as { params: [string, { before: string; limit: number }] }).params[1]));
    expect(pages.map((p) => p.limit)).toEqual([1000, 1000, 1000]);
    expect(pages[0].before).toBe(`first${S1}`);
    expect(pages[1].before).toBe(want[999].signature);
    expect(pages[2].before).toBe(want[1999].signature);
  });

  it('stops on a short page', async () => {
    const list = [sig(S0 + 5, 1, 1), sig(S0 + 9, 1, 2), sig(S1, 1, 3)];
    const h = chainHttp({ addr: { [A]: list } });
    const r = solanaReader(h, URL_, fakeClock());
    const got = await r.signaturesBetween(A, await r.dayBoundary(DAY5), await r.dayBoundary(DAY6));
    expect(got.map(sigOf)).toEqual([`s${S0 + 9}_1`, `s${S0 + 5}_1`]);
    expect(calls(h, 'getSignaturesForAddress')).toHaveLength(1);
  });

  it('drops a row of the until boundary block a node returns after the cursor (slot < until.slot)', async () => {
    // A node that answers `before` = the boundary block's first tx with that block's later txs still in: the guard drops them.
    const list = [sig(S0 + 5, 1, 1), sig(S1 - 1, 1, 2), sig(S1, 1, 3), sig(S1, 2, 4), sig(S1 + 1, 1, 5)];
    const h = chainHttp({ addr: { [A]: list }, sloppyBefore: true });
    const r = solanaReader(h, URL_, fakeClock());
    const until = await r.dayBoundary(DAY6);
    const page = await h.postJson(URL_, { jsonrpc: '2.0', id: 1, method: 'getSignaturesForAddress', params: [A, { limit: 1000, commitment: 'finalized', before: until.signature }] });
    expect((page as { result: { slot: number }[] }).result.filter((x) => x.slot === S1)).toHaveLength(2);
    const got = await r.signaturesBetween(A, await r.dayBoundary(DAY5), until);
    expect(got.map(sigOf)).toEqual([`s${S1 - 1}_1`, `s${S0 + 5}_1`]);
  });

  it('signaturesInSlots pages from the newest finalized row and keeps after < slot <= through', async () => {
    const list: AddrSig[] = [];
    for (let i = 0; i < 1500; i++) list.push(sig(S0 + 10 + i, 1, i)); // S0+10 .. S0+1509
    const h = chainHttp({ addr: { [A]: list } });
    const r = solanaReader(h, URL_, fakeClock());
    const got = await r.signaturesInSlots(A, S0 + 300, S0 + 1400);
    const want = list.filter((x) => x.slot > S0 + 300 && x.slot <= S0 + 1400).sort((a, b) => b.slot - a.slot);
    expect(got.map(sigOf)).toEqual(want.map((x) => x.signature));
    // Two pages: the first without a cursor (the newest), the next before its last row; it stops once below `after`.
    const pages = calls(h, 'getSignaturesForAddress').map((c) => ((c.body as { params: [string, { before?: string }] }).params[1]));
    expect(pages[0].before).toBeUndefined();
    expect(pages).toHaveLength(2);
    await expect(r.signaturesInSlots(A, 10, 9)).rejects.toThrow(/before/);
  });

  it('lastSuccessBefore is the newest successful row before the boundary block, past failed rows and pages', async () => {
    // A row in the boundary block itself (a sloppy node returns it), then 150 failed rows, then the successful one.
    const list: AddrSig[] = [{ signature: 'ok_old', slot: S1 - 500, pos: 1, err: null }, { signature: 'ok', slot: S1 - 200, pos: 1, err: null }];
    for (let i = 0; i < 150; i++) list.push({ signature: `bad${i}`, slot: S1 - 199 + i, pos: 1, err: FAILED });
    list.push({ signature: 'in_block', slot: S1, pos: 2, err: null }, { signature: 'after', slot: S1 + 1, pos: 1, err: null });
    const h = chainHttp({ addr: { [A]: list }, sloppyBefore: true });
    const r = solanaReader(h, URL_, fakeClock());
    const until = await r.dayBoundary(DAY6);
    expect((await r.lastSuccessBefore(A, until))?.signature).toBe('ok');
    expect(calls(h, 'getSignaturesForAddress').length).toBeGreaterThanOrEqual(2);
    // An address with no successful row before the boundary: null (its history ends).
    const none = chainHttp({ addr: { [A]: [{ signature: 'bad', slot: S1 - 3, pos: 1, err: FAILED }] } });
    const r2 = solanaReader(none, URL_, fakeClock());
    expect(await r2.lastSuccessBefore(A, await r2.dayBoundary(DAY6))).toBeNull();
  });

  it('adjacent days share no signature', async () => {
    // 12-06's boundary slot is skipped and the next block empty (Review Focus 1); the address has transactions in the
    // blocks right before and after every boundary, failed ones included.
    const list: AddrSig[] = [];
    let i = 0;
    for (const s of [S0 - 2, S0 - 1, S0, S0 + 1, S0 + 400, S1 - 2, S1 - 1, S1 + 2, S1 + 3, S1 + 7000, S2 - 1, S2, S2 + 1]) {
      for (let p = 1; p <= 3; p++) list.push(sig(s, p, i++));
    }
    const h = chainHttp({ addr: { [A]: list }, skipped: new Set([S1]), empty: new Set([S1 + 1]) });
    const r = solanaReader(h, URL_, fakeClock());
    const [b5, b6, b7]: Boundary[] = [await r.dayBoundary(DAY5), await r.dayBoundary(DAY6), await r.dayBoundary(DAY7)];
    expect(b6).toMatchObject({ slot: S1 + 2, signature: `first${S1 + 2}` });
    const d5 = (await r.signaturesBetween(A, b5, b6)).map(sigOf);
    const d6 = (await r.signaturesBetween(A, b6, b7)).map(sigOf);
    expect(d5.filter((s) => d6.includes(s))).toEqual([]);
    const all = list.filter((x) => x.slot >= S0 && x.slot < S2).map((x) => x.signature).sort();
    expect([...d5, ...d6].sort()).toEqual(all);
    expect(d6).toContain(`s${S1 + 2}_1`);
    expect(d5).toContain(`s${S1 - 1}_3`);
    expect(d5).toContain(`s${S0}_1`);
    expect(d6).not.toContain(`s${S2}_1`);
  });
});

describe('solanaReader: rate limit and backoff', () => {
  const accountsReply = { jsonrpc: '2.0', id: 1, result: { context: { slot: 5 }, value: [null] } };

  it('429 backs off 1,2,4,8 s then fails', async () => {
    const sleeps: number[] = [];
    const h = fakeHttp({ [URL_]: () => { throw new HttpError(`${URL_}: HTTP 429`, 429); } });
    const r = solanaReader(h, URL_, { sleep: async (ms: number) => { sleeps.push(ms); } });
    const p = r.accounts(['k']);
    await expect(p).rejects.toThrow(/HTTP 429/);
    await expect(p).rejects.not.toThrow(/KEY/);
    expect(sleeps).toEqual([1000, 2000, 4000, 8000]);
    expect(h.calls).toHaveLength(5);
    expect(r.stats.requests).toBe(5);
  });

  it('a JSON-RPC -32429 backs off the same way, and a later success returns', async () => {
    const sleeps: number[] = [];
    let n = 0;
    const h = fakeHttp({ [URL_]: () => (++n <= 2 ? { jsonrpc: '2.0', id: 1, error: { code: -32429, message: 'rate limited' } } : accountsReply) });
    const r = solanaReader(h, URL_, { sleep: async (ms: number) => { sleeps.push(ms); } });
    expect(await r.accounts(['k'])).toEqual({ slot: 5, values: [null] });
    expect(sleeps).toEqual([1000, 2000]);
    const always = fakeHttp({ [URL_]: { jsonrpc: '2.0', id: 1, error: { code: -32429, message: 'rate limited' } } });
    const sleeps2: number[] = [];
    await expect(solanaReader(always, URL_, { sleep: async (ms: number) => { sleeps2.push(ms); } }).accounts(['k'])).rejects.toThrow(/-32429/);
    expect(sleeps2).toEqual([1000, 2000, 4000, 8000]);
  });

  it('never more than 4 in flight and 8 per second', async () => {
    let clock = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const starts: number[] = [];
    const http: HttpTransport = {
      async getJson() {
        throw new Error('no GET');
      },
      async postJson() {
        starts.push(clock);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((res) => setTimeout(res, 2));
        inFlight -= 1;
        return accountsReply;
      },
    };
    const r = solanaReader(http, URL_, { sleep: async (ms: number) => { clock += ms; }, now: () => clock });
    await Promise.all(Array.from({ length: 40 }, () => r.accounts(['k'])));
    expect(starts).toHaveLength(40);
    expect(maxInFlight).toBe(4);
    for (let i = 0; i + 8 < starts.length; i++) expect(starts[i + 8] - starts[i]).toBeGreaterThanOrEqual(1000);
    expect(clock).toBeGreaterThanOrEqual(4000);
    expect(r.stats.requests).toBe(40);
  });

  it('refuses a pump.fun host before any request', () => {
    const h = fakeHttp({});
    expect(() => solanaReader(h, 'https://frontend-api-v3.pump.fun/coins')).toThrow(expect.objectContaining({ code: 'forbidden_price_host' }));
    expect(h.calls).toHaveLength(0);
  });
});

describe('solanaReader: accounts and transactions', () => {
  it('reads accounts as base64 with the context slot', async () => {
    const data = Buffer.from('99a64790b3bd89fb0102', 'hex');
    const h = fakeHttp({
      [URL_]: (_u: string, body?: unknown) => {
        const { method, params } = body as { method: string; params: [string[], { encoding: string; commitment: string }] };
        expect(method).toBe('getMultipleAccounts');
        expect(params[1]).toEqual({ encoding: 'base64', commitment: 'finalized' });
        return { jsonrpc: '2.0', id: 1, result: { context: { slot: 478704853 }, value: [{ lamports: 2_039_280, owner: 'Own1', data: [data.toString('base64'), 'base64'], executable: false }, null] } };
      },
    });
    const r = solanaReader(h, URL_, fakeClock());
    const got = await r.accounts(['a', 'b']);
    expect(got.slot).toBe(478704853);
    expect(got.values[1]).toBeNull();
    expect(got.values[0]).toMatchObject({ lamports: 2_039_280, owner: 'Own1' });
    expect(Buffer.compare(got.values[0]!.data, data)).toBe(0);
  });

  it('fails an account reply without one entry per key', async () => {
    const h = fakeHttp({ [URL_]: { jsonrpc: '2.0', id: 1, result: { context: { slot: 1 }, value: [null] } } });
    await expect(solanaReader(h, URL_, fakeClock()).accounts(['a', 'b'])).rejects.toThrow(/one account per key/);
  });

  it('reads a full transaction (json, finalized, version 1) and lists its account keys in balance order', async () => {
    const tx = {
      slot: 9, blockTime: T0,
      meta: { err: null, preBalances: [5, 6, 7, 8], postBalances: [4, 6, 9, 8], logMessages: ['Program log: hi'], innerInstructions: [], loadedAddresses: { writable: ['W1'], readonly: ['R1'] } },
      transaction: { signatures: ['sigX'], message: { accountKeys: ['K0', { pubkey: 'K1' }] } },
    };
    const h = fakeHttp({
      [URL_]: (_u: string, body?: unknown) => {
        const { method, params } = body as { method: string; params: [string, unknown] };
        expect(method).toBe('getTransaction');
        expect(params).toEqual(['sigX', { encoding: 'json', commitment: 'finalized', maxSupportedTransactionVersion: 1 }]);
        return { jsonrpc: '2.0', id: 1, result: tx };
      },
    });
    const got = (await solanaReader(h, URL_, fakeClock()).transaction('sigX')) as SolanaFullTx;
    expect(got.meta!.postBalances).toEqual([4, 6, 9, 8]);
    expect(got.transaction.signatures).toEqual(['sigX']);
    expect(accountKeysOf(got)).toEqual(['K0', 'K1', 'W1', 'R1']);
  });
});

describe('boundary days', () => {
  it('dayStartMs and the closed UTC days before now, oldest first', () => {
    expect(dayStartMs('2026-12-05')).toBe(T0 * 1000);
    expect(closedDays('2026-12-07T03:10:00Z', 3)).toEqual(['2026-12-04', '2026-12-05', '2026-12-06']);
    expect(closedDays('2026-12-07T00:00:00Z', 1)).toEqual(['2026-12-06']);
    expect(() => closedDays('not a time', 1)).toThrow();
  });
});
