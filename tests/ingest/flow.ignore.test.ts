import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseAssetYaml } from '../../src/config/load.js';
import { listActiveObservations } from '../../src/db/observations.js';
import { cloneImplementation, ERC4626_DEPOSIT_TOPIC, mintDepositor } from '../../src/ingest/flow.js';
import { buildPlan } from '../../src/ingest/plan.js';
import { fetchAsset, type FetchResult } from '../../src/ingest/run.js';
import type { ReceiptLog, TransferLog } from '../../src/ingest/transport/rpc.js';
import { GENESIS_TS, harness } from '../helpers/fetchHarness.js';
import { SINK, INGEST_ASSET_YAML, POOL, SAFE, TOKEN } from '../helpers/ingestAsset.js';
import { useTestDb } from '../helpers/db.js';

const testDb = useTestDb();

const E18 = 10n ** 18n;
const FORWARDER = '0x7777777777777777777777777777777777777777';
const SIDECAR = '0x8888888888888888888888888888888888888888';
const OTHER_CLONE = '0x9999999999999999999999999999999999999999';
const IMPL = '0xef7cffdef21538b63cc541bf206bb382d922a216';
const OTHER_IMPL = '0x1111111111111111111111111111111111111111';
const STRANGER = '0x6666666666666666666666666666666666666666';
const blockAt = (iso: string) => BigInt(Math.ceil((Date.parse(iso) / 1000 - GENESIS_TS) / 2));
const clone = (impl: string, tail = '') => `0x363d3d373d3d3d363d73${impl.slice(2)}5af43d82803e903d91602b57fd5bf3${tail}`;
/** Real Base runtime code (RET-240): two OpenZeppelin beacon proxies, one per beacon. */
const fx = JSON.parse(readFileSync(fileURLToPath(new URL('../fixtures/ingest/beacon-proxies.json', import.meta.url)), 'utf8')) as Record<'beacon_proxy_a19acc' | 'beacon_proxy_872de3', { code: string }>;
const WALLET_BEACON = '0xa19accabcb60375ab61426411cfc3e84e3b289a9';
const OTHER_BEACON = '0x872de387c014cae20a06fa6566a462570314022e';
const WALLET = '0x' + 'a1'.repeat(20);
const OTHER_WALLET = '0x' + 'b2'.repeat(20);
const PLAIN = '0x' + 'c3'.repeat(20);

/** The mini asset with ignore lists on its one transfer_flow scan (fees, fees_programmatic and flow_tokens share it). */
function withIgnore(lines: { ignore?: string[]; clones?: string[]; beacons?: string[]; dust?: number }): string {
  const extra = [
    lines.ignore ? `from_ignore: [${lines.ignore.join(', ')}]` : '',
    lines.clones ? `from_ignore_clones_of: [${lines.clones.join(', ')}]` : '',
    lines.beacons ? `from_ignore_beacons_of: [${lines.beacons.join(', ')}]` : '',
    lines.dust !== undefined ? `ignore_below_tokens: ${lines.dust}` : '',
  ].filter((x) => x !== '').join(', ');
  return INGEST_ASSET_YAML
    .replace(`  safe: "${SAFE}"\n`, `  safe: "${SAFE}"\n  forwarder: "${FORWARDER}"\n  sidecar_impl: "${IMPL}"\n  wallet_beacon: "${WALLET_BEACON}"\n  other_beacon: "${OTHER_BEACON}"\n`)
    .replace('source: { type: transfer_flow, token: token, to: burn_sink, from_allowlist: [pool, safe], unit: usd }', `source: { type: transfer_flow, token: token, to: burn_sink, from_allowlist: [pool, safe], ${extra}, unit: usd }`);
}

const DAY = '2026-09-17T12:00:00Z';
const log = (from: string, value: bigint, i: number): Omit<TransferLog, 'timestamp'> => ({ blockNumber: blockAt(DAY), logIndex: i, txHash: `0x${i}`, from, value });
const fees = (r: FetchResult) => r.written.filter((w) => w.metricKey === 'flow_usd.fees').map((w) => w.value);
const scan = (r: FetchResult) => r.sources.find((s) => s.sourceId.startsWith('transfer_flow:'))!;

describe('cloneImplementation (EIP-1167)', () => {
  it('reads the implementation of a plain clone and of a clone with immutable args', () => {
    expect(cloneImplementation(clone(IMPL))).toBe(IMPL);
    expect(cloneImplementation(clone(IMPL, 'deadbeef'))).toBe(IMPL);
    expect(cloneImplementation(clone(IMPL.toUpperCase().replace('0X', '0x')))).toBe(IMPL);
  });
  it('is null for anything else', () => {
    expect(cloneImplementation('0x')).toBeNull();
    expect(cloneImplementation('0x6080604052')).toBeNull();
    expect(cloneImplementation(clone(IMPL).replace('5af43d', '5af43e'))).toBeNull();
  });
});

describe('transfer_flow ignore rules', () => {
  it('rule 1: a zero-amount transfer from an unlisted sender is not reported', async () => {
    const h = harness(testDb(), { loaded: parseAssetYaml(INGEST_ASSET_YAML), logs: [log(STRANGER, 0n, 0), log(POOL, 2n * E18, 1)] });
    const r = await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    expect(scan(r).unlistedTransfers).toEqual([]);
    expect(r.anomalies.filter((a) => a.kind === 'unlisted_sender')).toEqual([]);
    expect(scan(r).notes).toContain('not counted, as configured: 1 zero-amount');
    expect(fees(r)).toEqual([0, 20, 0]);
  });

  it('rule 1 does not hide a non-zero transfer from the same stranger', async () => {
    const h = harness(testDb(), { loaded: parseAssetYaml(INGEST_ASSET_YAML), logs: [log(STRANGER, 0n, 0), log(STRANGER, 1n, 1)] });
    const r = await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    expect(scan(r).unlistedTransfers.map((t) => t.txHash)).toEqual(['0x1']);
  });

  it('rule 2: a from_ignore sender is neither counted nor reported; a stranger still is', async () => {
    const logs = [log(FORWARDER, 5n * E18, 0), log(POOL, 2n * E18, 1), log(STRANGER, 1n * E18, 2)];
    const h = harness(testDb(), { loaded: parseAssetYaml(withIgnore({ ignore: ['forwarder'] })), logs });
    const r = await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    expect(scan(r).unlistedTransfers.map((t) => t.from)).toEqual([STRANGER]);
    expect(scan(r).notes).toContain('not counted, as configured: 1 from from_ignore senders');
    expect(fees(r)).toEqual([0, 20, 0]); // the pool only, as without the rule
  });

  it('rule 3: clones of an ignored implementation are neither counted nor reported; other clones are', async () => {
    const logs = [log(SIDECAR, 5n * E18, 0), log(SIDECAR, 1n * E18, 1), log(OTHER_CLONE, 1n * E18, 2), log(POOL, 2n * E18, 3)];
    const h = harness(testDb(), {
      loaded: parseAssetYaml(withIgnore({ clones: ['sidecar_impl'] })),
      logs,
      code: { [SIDECAR]: clone(IMPL, 'abcd'), [OTHER_CLONE]: clone(OTHER_IMPL) },
    });
    const r = await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    expect(scan(r).unlistedTransfers.map((t) => t.from)).toEqual([OTHER_CLONE]);
    expect(scan(r).notes).toContain('not counted, as configured: 2 from ignored clones');
    expect(fees(r)).toEqual([0, 20, 0]);
    expect(h.rpc.stats.getCode).toBe(2); // once per distinct unlisted sender, not per transfer
  });

  it('rule 4: dust below ignore_below_tokens is neither counted nor reported (address poisoning); larger stranger sends still are', async () => {
    // CAKE, 2026-09-09: a lookalike of dead (0x0000c35b…dead) sent 6e-6 CAKE to the burner.
    const POISON = '0x0000c35b2ca02a14a01af31b070e88d8bc10dead';
    const logs = [log(POISON, 6_010_000_000_000n, 0), log(POOL, 2n * E18, 1), log(STRANGER, 3n * E18, 2), log(SAFE, E18 / 2n, 3)];
    const h = harness(testDb(), { loaded: parseAssetYaml(withIgnore({ dust: 1 })), logs });
    const r = await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    expect(scan(r).unlistedTransfers.map((t) => t.from)).toEqual([STRANGER]);
    expect(scan(r).notes).toContain('not counted, as configured: 1 dust (below 1 tokens)');
    // A listed sender is counted whatever its size: the floor applies to strangers only (the SAFE's half token counts).
    expect(fees(r)).toEqual([0, 25, 0]);
    await testDb.reset(); // the run without the lists starts from an empty database, as the first did
    const without = harness(testDb(), { loaded: parseAssetYaml(INGEST_ASSET_YAML), logs });
    const r0 = await fetchAsset(without.db, without.loaded, without.deps.now(), without.deps);
    expect(scan(r0).unlistedTransfers.map((t) => t.from).sort()).toEqual([POISON, STRANGER].sort());
  });

  it('no rule changes a stored value: the same logs give the same rows with and without the lists', async () => {
    const logs = [log(FORWARDER, 5n * E18, 0), log(SIDECAR, 3n * E18, 1), log(POOL, 2n * E18, 2), log(SAFE, 4n * E18, 3), log(STRANGER, 0n, 4), log(WALLET, 6n * E18, 5)];
    const rows = async (yaml: string) => {
      await testDb.reset(); // each run starts from an empty database
      const h = harness(testDb(), { loaded: parseAssetYaml(yaml), logs, code: { [SIDECAR]: clone(IMPL), [WALLET]: fx.beacon_proxy_a19acc.code } });
      await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
      const out = [];
      for (const k of ['flow_usd.fees', 'flow_tokens.fees', 'flow_usd.fees_programmatic']) out.push((await listActiveObservations(h.db, 'mini', k)).map((o) => [o.observedAt, o.value]));
      return out;
    };
    expect(await rows(withIgnore({ ignore: ['forwarder'], clones: ['sidecar_impl'], beacons: ['wallet_beacon'] }))).toEqual(await rows(INGEST_ASSET_YAML));
  });

  it('the ignore lists leave the scan key (and its cursor) and the source id alone', () => {
    const before = buildPlan(parseAssetYaml(INGEST_ASSET_YAML).config).flowGroups[0];
    const after = buildPlan(parseAssetYaml(withIgnore({ ignore: ['forwarder'], clones: ['sidecar_impl'], beacons: ['wallet_beacon'] })).config).flowGroups[0];
    expect([after.scanKey, after.sourceId]).toEqual([before.scanKey, before.sourceId]);
    expect([after.ignore, after.ignoreClonesOf, after.ignoreBeaconsOf]).toEqual([[FORWARDER], [IMPL], [WALLET_BEACON]]);
    expect(before.ignoreBeaconsOf).toEqual([]);
  });

  it('refuses a sender on both the allowlist and an ignore list', () => {
    expect(() => parseAssetYaml(withIgnore({ ignore: ['pool'] }))).toThrow(/pool is on from_allowlist and on an ignore list/);
  });
});

describe('from_ignore_beacons_of', () => {
  it("a listed beacon's proxy is neither counted nor reported", async () => {
    const h = harness(testDb(), {
      loaded: parseAssetYaml(withIgnore({ beacons: ['wallet_beacon'] })),
      logs: [log(WALLET, 1n * E18, 0), log(POOL, 2n * E18, 1)],
      code: { [WALLET]: fx.beacon_proxy_a19acc.code },
    });
    const r = await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    expect(scan(r).unlistedTransfers).toEqual([]);
    expect(scan(r).notes).toContain('not counted, as configured: 1 from ignored beacon proxies');
    expect(fees(r)).toEqual([0, 20, 0]);
  });

  it("an unlisted beacon's proxy still raises", async () => {
    const h = harness(testDb(), {
      loaded: parseAssetYaml(withIgnore({ beacons: ['wallet_beacon'] })),
      logs: [log(WALLET, 1n * E18, 0), log(OTHER_WALLET, 1n * E18, 1)],
      code: { [WALLET]: fx.beacon_proxy_a19acc.code, [OTHER_WALLET]: fx.beacon_proxy_872de3.code },
    });
    const r = await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    expect(scan(r).unlistedTransfers.map((t) => t.from)).toEqual([OTHER_WALLET]);
    const raised = r.anomalies.filter((a) => a.kind === 'unlisted_sender');
    expect(raised).toHaveLength(1);
    expect((raised[0].detail as { sender: string }).sender).toBe(OTHER_WALLET);
  });

  it('control: a new plain contract and a new EOA still raise', async () => {
    const h = harness(testDb(), {
      loaded: parseAssetYaml(withIgnore({ beacons: ['wallet_beacon', 'other_beacon'] })),
      logs: [log(PLAIN, 1n * E18, 0), log(STRANGER, 1n * E18, 1)],
      code: { [PLAIN]: '0x6080604052348015600e575f80fd5b50' },
    });
    const r = await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    expect(scan(r).unlistedTransfers.map((t) => t.from).sort()).toEqual([PLAIN, STRANGER].sort());
  });

  it('one code read per distinct sender, shared by the clone and beacon checks', async () => {
    const logs = [log(WALLET, E18, 0), log(WALLET, E18, 1), log(WALLET, E18, 2), log(SIDECAR, E18, 3), log(SIDECAR, E18, 4), log(STRANGER, E18, 5)];
    const h = harness(testDb(), {
      loaded: parseAssetYaml(withIgnore({ clones: ['sidecar_impl'], beacons: ['wallet_beacon'] })),
      logs,
      code: { [WALLET]: fx.beacon_proxy_a19acc.code, [SIDECAR]: clone(IMPL) },
    });
    const r = await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    expect(h.rpc.stats.getCode).toBe(3);
    expect(scan(r).notes).toContain('not counted, as configured: 2 from ignored clones, 3 from ignored beacon proxies');
    expect(scan(r).unlistedTransfers.map((t) => t.from)).toEqual([STRANGER]);
  });

  it('no code read without the lists', async () => {
    const h = harness(testDb(), { loaded: parseAssetYaml(INGEST_ASSET_YAML), logs: [log(STRANGER, E18, 0)] });
    await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    expect(h.rpc.stats.getCode).toBe(0);
  });

  it('an allowlisted sender with beacon-proxy code still counts', async () => {
    const logs = [log(POOL, 2n * E18, 0)];
    const code = { [POOL]: fx.beacon_proxy_a19acc.code };
    const h = harness(testDb(), { loaded: parseAssetYaml(withIgnore({ beacons: ['wallet_beacon'] })), logs, code });
    const r = await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    await testDb.reset(); // the run without the list starts from an empty database, as the first did
    const without = harness(testDb(), { loaded: parseAssetYaml(INGEST_ASSET_YAML), logs, code });
    const r0 = await fetchAsset(without.db, without.loaded, without.deps.now(), without.deps);
    expect(fees(r)).toEqual(fees(r0));
    expect(fees(r)).toEqual([0, 20, 0]);
  });

  it('applies to a from_any scan: the proxy is not counted, a stranger is', async () => {
    const yaml = INGEST_ASSET_YAML
      .replace(`  safe: "${SAFE}"\n`, `  safe: "${SAFE}"\n  wallet_beacon: "${WALLET_BEACON}"\n`)
      .replaceAll('from_allowlist: [pool, safe], unit:', 'from_any: true, from_ignore_beacons_of: [wallet_beacon], unit:')
      .replace(/\n  flow_usd\.fees_programmatic:[\s\S]*?count_from: \[pool\][^\n]*\n/, '\n');
    const h = harness(testDb(), { loaded: parseAssetYaml(yaml), logs: [log(WALLET, 5n * E18, 0), log(STRANGER, 1n * E18, 1)], code: { [WALLET]: fx.beacon_proxy_a19acc.code } });
    const r = await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    expect(scan(r).unlistedTransfers).toEqual([]);
    expect(scan(r).notes).toContain('not counted, as configured: 1 from ignored beacon proxies');
    expect(fees(r)).toEqual([0, 10, 0]); // the stranger's 1 token at 10 USD; the proxy's 5 left out
  });

  it('needs an RPC transport that reads contract code', async () => {
    const h = harness(testDb(), { loaded: parseAssetYaml(withIgnore({ beacons: ['wallet_beacon'] })), logs: [log(WALLET, E18, 0)] });
    h.deps.rpcFactory = () => ({ ...h.rpc, getCode: undefined });
    const r = await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    expect(scan(r).status).toBe('failed');
    expect(scan(r).error).toMatch(/from_ignore_beacons_of needs an RPC transport that reads contract code/);
  });

  it('refuses a beacon on the allowlist, and an undeclared one', () => {
    expect(() => parseAssetYaml(withIgnore({ beacons: ['pool'] }))).toThrow(/pool is on from_allowlist and on an ignore list/);
    expect(() => parseAssetYaml(withIgnore({ beacons: ['nope'] }))).toThrow(/unknown contract "nope"/);
  });
});

const ZERO = '0x0000000000000000000000000000000000000000';
const CONVERTER = '0x5555555555555555555555555555555555555555';
const KEEPER = '0x2468246824682468246824682468246824682468';
const word = (x: bigint | string) => (typeof x === 'bigint' ? x.toString(16) : x.replace(/^0x/, '')).padStart(64, '0');
/** The vault's ERC-4626 Deposit(sender, owner, assets, shares), as a receipt log. */
const deposit = (vault: string, sender: string, owner: string, shares: bigint, logIndex: number): ReceiptLog => ({
  address: vault.toLowerCase(), topics: [ERC4626_DEPOSIT_TOPIC, `0x${word(sender)}`, `0x${word(owner)}`], data: `0x${word(shares + 7n)}${word(shares)}`, logIndex,
});
const withMint = (lines: { ignore?: string[]; mint?: boolean }) =>
  withIgnore({ ignore: lines.ignore })
    .replace(`  forwarder: "${FORWARDER}"\n`, `  forwarder: "${FORWARDER}"\n  converter: "${CONVERTER}"\n`)
    .replace(', , unit: usd }', ', unit: usd }')
    .replace('from_allowlist: [pool, safe], ', `from_allowlist: [pool, safe], ${lines.mint ? 'mint_sender: erc4626_deposit, ' : ''}`);

describe('mint_sender: erc4626_deposit', () => {
  const mint = (shares: bigint, tx: string, i: number) => ({ blockNumber: blockAt(DAY), logIndex: i, txHash: tx, from: ZERO, value: shares });

  it('mintDepositor picks the vault Deposit owned by the sink with the minted shares', () => {
    const sink = SINK.toLowerCase();
    const vault = TOKEN.toLowerCase();
    const logs = [
      deposit(vault, KEEPER, '0x1234567890123456789012345678901234567890', 5n, 3), // another owner
      deposit('0x' + 'ab'.repeat(20), KEEPER, sink, 5n, 4), // another vault
      deposit(vault, KEEPER, sink, 6n, 5), // other shares
      deposit(vault, CONVERTER, sink, 5n, 9),
    ];
    expect(mintDepositor(logs, vault, sink, 5n, 8)).toBe(CONVERTER);
    expect(mintDepositor(logs.slice(0, 3), vault, sink, 5n, 8)).toBeNull();
  });

  it('a mint whose depositor is on from_ignore is neither counted nor reported', async () => {
    const tx = '0xm1';
    const h = harness(testDb(), {
      loaded: parseAssetYaml(withMint({ ignore: ['converter'], mint: true })),
      logs: [mint(3n * E18, tx, 1), log(POOL, 2n * E18, 5)],
      receipts: { [tx]: [deposit(TOKEN, CONVERTER, SINK, 3n * E18, 2)] },
    });
    const r = await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    expect(scan(r).unlistedTransfers).toEqual([]);
    expect(scan(r).notes).toEqual(expect.arrayContaining(['1 mint(s) attributed to their ERC-4626 depositor', 'not counted, as configured: 1 from from_ignore senders']));
    expect(fees(r)).toEqual([0, 20, 0]);
  });

  it('a mint with no matching Deposit stays 0x0 and is reported', async () => {
    const h = harness(testDb(), { loaded: parseAssetYaml(withMint({ ignore: ['converter'], mint: true })), logs: [mint(3n * E18, '0xm2', 1)], receipts: {} });
    const r = await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    expect(scan(r).unlistedTransfers.map((t) => t.from)).toEqual([ZERO]);
  });

  it('a mint attributed to an unlisted depositor is reported under the depositor', async () => {
    const tx = '0xm3';
    const h = harness(testDb(), { loaded: parseAssetYaml(withMint({ mint: true })), logs: [mint(3n * E18, tx, 1)], receipts: { [tx]: [deposit(TOKEN, KEEPER, SINK, 3n * E18, 2)] } });
    const r = await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    expect(scan(r).unlistedTransfers.map((t) => t.from)).toEqual([KEEPER]);
  });

  it('without mint_sender, no receipt is read and a mint stays 0x0', async () => {
    const h = harness(testDb(), { loaded: parseAssetYaml(withMint({ ignore: ['converter'] })), logs: [mint(3n * E18, '0xm4', 1)] });
    const r = await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    expect(h.rpc.stats.receipts).toBe(0);
    expect(scan(r).unlistedTransfers.map((t) => t.from)).toEqual([ZERO]);
  });
});


/** The mini asset with its fees and token flows on a from_any scan (the programmatic member, a count_from, is dropped). */
function withAnySender(ignore: string[]): string {
  return INGEST_ASSET_YAML
    .replace(`  safe: "${SAFE}"\n`, `  safe: "${SAFE}"\n  forwarder: "${FORWARDER}"\n`)
    .replaceAll('from_allowlist: [pool, safe], unit:', `from_any: true, from_ignore: [${ignore.join(', ')}], unit:`)
    .replace(/\n  flow_usd\.fees_programmatic:[\s\S]*?count_from: \[pool\][^\n]*\n/, '\n');
}

describe('transfer_flow from_any', () => {
  it('counts every sender but the ignored ones, reports none as unlisted, and keeps per-sender totals by address', async () => {
    const logs = [log(FORWARDER, 5n * E18, 0), log(POOL, 2n * E18, 1), log(STRANGER, 1n * E18, 2)];
    const loaded = parseAssetYaml(withAnySender(['forwarder']));
    const h = harness(testDb(), { loaded, logs });
    const r = await fetchAsset(h.db, h.loaded, h.deps.now(), h.deps);
    expect(scan(r).sourceId).toBe('transfer_flow:token>burn_sink[*]');
    expect(scan(r).unlistedTransfers).toEqual([]);
    expect(r.anomalies.filter((a) => a.kind === 'unlisted_sender')).toEqual([]);
    expect(scan(r).notes).toContain('not counted, as configured: 1 from from_ignore senders');
    expect(fees(r)).toEqual([0, 30, 0]); // pool 2 + stranger 1 tokens at 10 USD; the ignored 5 left out
    const day = (await listActiveObservations(h.db, 'mini')).find((o) => o.metricKey === 'flow_usd.fees' && o.value === 30)!;
    expect(Object.keys(JSON.parse(day.sourceDetail!).senders).sort()).toEqual([POOL, STRANGER].sort());
    expect(buildPlan(h.loaded.config).flowGroups[0].anySender).toBe(true);
  });

  it('needs exactly one of from_allowlist and from_any, and refuses count_from with from_any', () => {
    const both = INGEST_ASSET_YAML.replace('from_allowlist: [pool, safe], unit: tokens', 'from_allowlist: [pool, safe], from_any: true, unit: tokens');
    expect(() => parseAssetYaml(both)).toThrow(/exactly one of from_allowlist and from_any/);
    const neither = INGEST_ASSET_YAML.replace('from_allowlist: [pool, safe], unit: tokens', 'unit: tokens');
    expect(() => parseAssetYaml(neither)).toThrow(/exactly one of from_allowlist and from_any/);
    const counted = INGEST_ASSET_YAML.replace('from_allowlist: [pool, safe], count_from: [pool]', 'from_any: true, count_from: [pool]');
    expect(() => parseAssetYaml(counted)).toThrow(/count_from picks from an allowlist/);
  });
});
