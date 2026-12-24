import { describe, expect, it } from 'vitest';
import { EventSumParamsSchema, validateEventSumParams, type EventSumParams } from '../../../src/ingest/eventsum/params.js';
import type { PriceEntry } from '../../../src/prices/config.js';

const CRV = 'eip155:1/0xd533a949740bb3306d119cc777fa900ba034cd52';
const CVX = 'eip155:1/0x4e3fbd56cd56c3e72c1403e103b45db9da5b9d2b';
const CRVUSD = 'eip155:1/0xf939e0a03fb07f59a73314e73794be0e57ac1b4e';
const USDC = 'eip155:1/0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const FXN = 'eip155:1/0x365accfca291e7d3914637abf1f7635db165bb09';

const FEED = '0x0000000000000000000000000000000000000001';
const entry = (ref: string): PriceEntry => ({
  ref,
  symbol: 'T',
  decimals: 18,
  chain: 'eip155:1',
  validFrom: '2026-01-01',
  primary: { kind: 'chainlink', feed: FEED },
  check: { kind: 'chainlink', feed: FEED, tolerancePct: 1, consecutive: 1 },
});
/** The priced refs of these tests, not the live prices.yaml: FXN has no entry here whatever is priced later. */
const PRICES = new Map([CRV, CVX, CRVUSD].map((ref) => [ref, entry(ref)]));

/** Spec §4.1 with Base's measured log_range, `price_refs` and one tail token (a fresh copy per call). */
const params = (): EventSumParams => ({
  event: 'votemarket_v2_claim',
  markets: [
    { id: 'votemarket_v2_curve_arb', chain_id: 42161, contracts: ['0x8c2c5A295450DDFf4CB360cA73FCCC12243D14D9', '0x5e5C922a5Eeab508486eB906ebE7bDFFB05D81e5'], log_range: 1000000 },
    { id: 'votemarket_v2_curve_base', chain_id: 8453, contracts: ['0x8c2c5A295450DDFf4CB360cA73FCCC12243D14D9'], log_range: 1000000 },
  ],
  exclude_accounts: [{ account: '0x989AEb4d175e16225E39E87d0D97A3360524AD80', reason: 'Convex VoterProxy: its share is paid on to vlCVX (CVX lockers)' }],
  token_map: {
    laposte_factory: '0x96006425Da428E45c282008b00004a00002B345e',
    static: {
      'eip155:42161/0xaf88d065e77c8cc2239327c5edb3a432268e5831': USDC,
      'eip155:42161/0x11cdb42b0eb46d95f990bedd4695a6e3fa034978': CRV,
      'eip155:8453/0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': USDC,
      'eip155:8453/0xe5020a6d073a794b6e7f05678707de47986fb0b6': 'eip155:1/0xcacd6fd266af91b8aed52accc382b4e165586e29',
    },
  },
  price_refs: [CRV, CVX, CRVUSD],
  known_unpriced: [FXN],
  holder_check: { chain_id: 1, voting_escrow: '0x5f3b5DfEb7B28CDbD7FAba78963EE202a494e2A2' },
});

const check = (p: Record<string, unknown>) => validateEventSumParams(p, { prices: PRICES });
/** The one problem the params have. */
const problem = (p: Record<string, unknown>): string => {
  const out = check(p);
  expect(out).toHaveLength(1);
  return out[0];
};

describe('event_sum params', () => {
  it('accepts the crv.yaml shape', () => {
    expect(check(params())).toEqual([]);
    expect(EventSumParamsSchema.parse(params())).toEqual(params());
  });

  it('accepts the optional keys, and params without them', () => {
    const [arb, base] = params().markets;
    expect(check({ ...params(), max_scan_days: 14, markets: [{ ...arb, since: '2026-05-01' }, base] })).toEqual([]);
    const { holder_check: _h, ...rest } = params();
    expect(check({ ...rest, markets: [{ id: 'm', chain_id: 42161, contracts: arb.contracts }], token_map: { static: {} } })).toEqual([]);
  });

  it('refuses an unknown key', () => {
    expect(problem({ ...params(), price_ref: CRV })).toMatch(/"price_ref"/);
    const [arb, base] = params().markets;
    expect(problem({ ...params(), markets: [{ ...arb, chain: 42161 }, base] })).toMatch(/^markets\.0: .*"chain"/);
  });

  it('refuses an unknown event', () => {
    expect(problem({ ...params(), event: 'transfer' })).toMatch(/^event: /);
  });

  it('refuses a bad address', () => {
    const p = params();
    const [arb, base] = p.markets;
    expect(problem({ ...p, markets: [{ ...arb, contracts: ['0x8c2c'] }, base] })).toMatch(/^markets\.0\.contracts\.0: .*20-byte/);
    expect(problem({ ...p, exclude_accounts: [{ account: 'convex', reason: 'x' }] })).toMatch(/^exclude_accounts\.0\.account: /);
    expect(problem({ ...p, token_map: { ...p.token_map, laposte_factory: '0x96' } })).toMatch(/^token_map\.laposte_factory: /);
    expect(problem({ ...p, holder_check: { chain_id: 1, voting_escrow: '0x5f' } })).toMatch(/^holder_check\.voting_escrow: /);
  });

  it('refuses a ref that is not a lowercase eip155 ref', () => {
    const p = params();
    const upper = 'eip155:1/0x365AccFCa291e7D3914637ABf1F7635dB165Bb09';
    expect(problem({ ...p, known_unpriced: [upper] })).toMatch(/^known_unpriced\.0: /);
    expect(problem({ ...p, token_map: { static: { [upper]: USDC } } })).toMatch(/^token_map\.static\./);
    expect(problem({ ...p, token_map: { static: { [FXN]: upper } } })).toMatch(/^token_map\.static\./);
  });

  it('refuses empty markets', () => {
    expect(problem({ ...params(), markets: [] })).toMatch(/^markets: /);
  });

  it('refuses a market without contracts', () => {
    const [arb, base] = params().markets;
    expect(problem({ ...params(), markets: [{ ...arb, contracts: [] }, base] })).toMatch(/^markets\.0\.contracts: /);
  });

  it('refuses duplicate market ids', () => {
    const [arb, base] = params().markets;
    expect(problem({ ...params(), markets: [arb, { ...base, id: arb.id }] })).toBe('markets.1.id: "votemarket_v2_curve_arb" is listed twice');
  });

  it('refuses a contract listed in two markets of one chain', () => {
    const [arb, base] = params().markets;
    const again = { id: 'again', chain_id: 42161, contracts: [arb.contracts[1].toLowerCase()] };
    expect(problem({ ...params(), markets: [arb, base, again] })).toBe('markets.2.contracts.0: chain 42161 contract 0x5e5c922a5eeab508486eb906ebe7bdffb05d81e5 is listed twice');
  });

  it('refuses a contract listed twice in one market, whatever its letter case', () => {
    const [arb, base] = params().markets;
    const [c] = base.contracts;
    for (const dup of [c, c.toLowerCase()]) {
      expect(problem({ ...params(), markets: [arb, { ...base, contracts: [c, dup] }] })).toBe('markets.1.contracts.1: chain 8453 contract 0x8c2c5a295450ddff4cb360ca73fccc12243d14d9 is listed twice');
    }
  });

  it('accepts one address on two chains', () => {
    const contracts = ['0x8c2c5A295450DDFf4CB360cA73FCCC12243D14D9'];
    expect(check({ ...params(), markets: [{ id: 'arb', chain_id: 42161, contracts }, { id: 'base', chain_id: 8453, contracts }] })).toEqual([]);
  });

  it('refuses a mapped, priced or unpriced ref that is not on Ethereum', () => {
    const p = params();
    const arbUsdc = 'eip155:42161/0xaf88d065e77c8cc2239327c5edb3a432268e5831';
    expect(problem({ ...p, token_map: { static: { [arbUsdc]: arbUsdc } } })).toMatch(/^token_map\.static\..*Ethereum/);
    expect(problem({ ...p, price_refs: [arbUsdc] })).toMatch(/^price_refs\.0: .*Ethereum/);
    expect(problem({ ...p, known_unpriced: [arbUsdc] })).toMatch(/^known_unpriced\.0: .*Ethereum/);
  });

  it('refuses chain 137 (no rpc env)', () => {
    const [arb, base] = params().markets;
    expect(problem({ ...params(), markets: [arb, { ...base, chain_id: 137 }] })).toMatch(/^markets\.1\.chain_id: chain 137 is not a known chain/);
  });

  it('refuses a since that is not a day', () => {
    const [arb, base] = params().markets;
    expect(problem({ ...params(), markets: [{ ...arb, since: '2026-11-31' }, base] })).toMatch(/^markets\.0\.since: /);
  });

  it('refuses max_scan_days outside 1..14', () => {
    for (const n of [0, 15, 1.5]) expect(problem({ ...params(), max_scan_days: n })).toMatch(/^max_scan_days: /);
  });

  it('refuses a price_ref missing from prices', () => {
    const p = { ...params(), price_refs: [CRV, FXN], known_unpriced: [] };
    expect(problem(p)).toBe(`price_refs: ${FXN} has no entry in prices.yaml`);
    expect(validateEventSumParams(p)).toEqual([]);
  });

  it('refuses a ref in both lists', () => {
    expect(problem({ ...params(), known_unpriced: [FXN, CRV] })).toBe(`known_unpriced: ${CRV} is also in price_refs`);
  });
});
