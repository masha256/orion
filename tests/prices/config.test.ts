import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { listAssetIds, loadAsset } from '../../src/config/load.js';
import { entriesFor, loadPrices, methodSource, parsePrices, quoteRefOf, type PriceMethod } from '../../src/prices/config.js';
import { canonicalJson, sha256 } from '../../src/util/canonical.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

// The token refs of the R2 price table (plan Task 1), SOL (RET-265) and R7's ten (RET-371), lowercased; Solana mints keep
// their base58 case.
const REF = {
  CRV: 'eip155:1/0xd533a949740bb3306d119cc777fa900ba034cd52',
  CVX: 'eip155:1/0x4e3fbd56cd56c3e72c1403e103b45db9da5b9d2b',
  SKY: 'eip155:1/0x56072c95faa701256059aa122697b133aded9279',
  LINK: 'eip155:1/0x514910771af9ca656af840dff83e8264ecf986ca',
  UNI: 'eip155:1/0x1f9840a85d5af5bf1d1762f925bdaddc4201f984',
  crvUSD: 'eip155:1/0xf939e0a03fb07f59a73314e73794be0e57ac1b4e',
  USDS: 'eip155:1/0xdc035d45d973e3ec169d2276ddab16f1e407384f',
  cvxCRV: 'eip155:1/0x62b9c7356a2dc64a1969e19c23e4f579f9810aa7',
  sdCRV: 'eip155:1/0xd1b5651e55d4ceed36251c61c50c889b36f6abb5',
  yCRV: 'eip155:1/0xfcc5c47be19d06bf83eb04298b026f81069ff65b',
  CAKE: 'eip155:56/0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82',
  VVV: 'eip155:8453/0xacfe6019ed1a7dc6f7b508c02d1b04ec88cc21bf',
  DIEM: 'eip155:8453/0xf4d97f2da56e8c3098f3a8d538db630a2606a024',
  AERO: 'eip155:8453/0x3f5bf3edac59d650d8fdf9657a71f2f904a3a4ee',
  HYPE: 'hyperliquid:spot/@107',
  LIT: 'eip155:1/0x232ce3bd40fcd6f80f3d55a522d03f25df784ee2',
  PUMP: 'solana:mainnet/pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn',
  SOL: 'solana:mainnet/So11111111111111111111111111111111111111112',
  USDC: 'eip155:1/0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  USDT: 'eip155:1/0xdac17f958d2ee523a2206206994597c13d831ec7',
  DOLA: 'eip155:1/0x865377367054516e17014ccded1e7d814edc9ce4',
  WFRAX: 'eip155:1/0x04acaf8d2865c0714f79da09645c13fd2888977f',
  YB: 'eip155:1/0x01791f726b4103694969820be083196cc7c045ff',
  ALCX: 'eip155:1/0xdbdb4d16eda451d0503b854cf79d55697f90c8df',
  USG: 'eip155:1/0xb1c2db5d6ca03fce73dbd304d320bf76c55ae1b1',
  frxUSD: 'eip155:1/0xcacd6fd266af91b8aed52accc382b4e165586e29',
  SDT: 'eip155:1/0x73968b9a57c6e53d41345fd57a6e6ae27d6cdb2f',
  OUSD: 'eip155:1/0x2a8e1e676ec238d8a992307b495b45b3feaa5e86',
} as const;

/** R7's vote-incentive reward tokens (RET-371). */
const R7 = ['USDC', 'USDT', 'DOLA', 'WFRAX', 'YB', 'ALCX', 'USG', 'frxUSD', 'SDT', 'OUSD'] as const;

type Raw = Record<string, Record<string, unknown> & { primary: Record<string, unknown>; check: Record<string, unknown> }>;
/** A fresh copy of the committed file's object, to vary. */
const raw = (): Raw => parseYaml(readFileSync(`${ROOT}/prices.yaml`, 'utf8')) as Raw;
const refusal = (obj: unknown): string => {
  try {
    parsePrices(obj);
  } catch (err) {
    return `${(err as { code?: string }).code}: ${(err as Error).message}`;
  }
  return '';
};

describe('prices.yaml (the committed file)', () => {
  const prices = loadPrices(ROOT);

  it('has the 28 refs of the price table, each with its symbol', () => {
    expect([...prices.keys()].sort()).toEqual(Object.values(REF).sort());
    for (const [symbol, ref] of Object.entries(REF)) expect(prices.get(ref)!.symbol, ref).toBe(symbol);
  });

  it('every quote_ref resolves to an entry, and DIEM is quoted in VVV', () => {
    for (const e of prices.values()) {
      for (const m of [e.primary, e.check]) {
        const q = quoteRefOf(m);
        if (q !== undefined) expect(prices.has(q), `${e.ref} -> ${q}`).toBe(true);
      }
    }
    expect(quoteRefOf(prices.get(REF.DIEM)!.primary)).toBe(REF.VVV);
  });

  it('valid_from is the first hour Orion writes: 2025-10-13 for the EVM refs; AERO, HYPE, LIT, PUMP, SOL and the R7 ten later (Rulings R2, R36)', () => {
    // R36: AERO's token and pools exist from 2026-10-21 05:25Z (check pool); 2026-10-22 is its first full priced day.
    const later: Record<string, string> = { [REF.AERO]: '2026-10-22', [REF.HYPE]: '2026-10-01', [REF.LIT]: '2026-10-01', [REF.PUMP]: '2026-10-12', [REF.SOL]: '2026-10-16' };
    for (const symbol of R7) later[REF[symbol]] = '2026-06-17';
    for (const e of prices.values()) expect(e.validFrom, e.ref).toBe(later[e.ref] ?? '2025-10-13');
  });

  it('reads each primary where its chain says: LIT is an Ethereum ref priced on Lighter; HYPE on Hyperliquid; PUMP on Solana', () => {
    expect(prices.get(REF.LIT)).toMatchObject({ chain: 'lighter', primary: { kind: 'lighter_candle', market_id: 2049 }, check: { kind: 'v4_spot', tolerancePct: 3 } });
    expect(prices.get(REF.HYPE)).toMatchObject({ chain: 'hyperliquid', primary: { kind: 'hyperliquid_candle', coin: '@107' }, check: { kind: 'hyperliquid_candle', coin: 'HYPE', tolerancePct: 2, label: 'same_venue' } });
    expect(prices.get(REF.PUMP)).toMatchObject({ chain: 'solana', decimals: 6, primary: { kind: 'solana_vaults' }, check: { kind: 'meteora_dlmm', tolerancePct: 2 } });
    // The off-chain primaries name the Ethereum USDC/USD feed (Ruling R5: eip155:1 is priced first each hour).
    for (const ref of [REF.HYPE, REF.LIT, REF.PUMP]) expect(prices.get(ref)!.primary).toMatchObject({ usd_feed: '0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6' });
  });

  it('LIT and PUMP carry the on-chain values verified by the controller (task-1-values.md)', () => {
    expect(prices.get(REF.LIT)!.check).toMatchObject({
      state_view: '0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227',
      pool_id: '0x8366b1dde4de12c8806985fbb599d408d92d01a6faf2e478cc6bb76189cc00f1',
    });
    expect(prices.get(REF.PUMP)!.primary).toMatchObject({
      base_vault: '8TqK4PL3x7zWR2dNinr1LMi8Uf4vTRSFE2Ev1yYW9bhC',
      quote_vault: '68Vdm7mQJ7RBxWioLVEUXbeTTpTtyiR1CL9vLRxmdr8t',
    });
    expect(prices.get(REF.PUMP)!.check).toMatchObject({ pair: '9SMp4yLKGtW9TnLimfVPkDARsyNSfJw43WMke4r7KoZj' });
  });

  it('SOL (RET-265): the Raydium AMM v4 WSOL/USDC vaults, checked against the Meteora SOL/USDC DLMM pair (spec §5 / M13)', () => {
    expect(prices.get(REF.SOL)).toEqual({
      ref: REF.SOL,
      symbol: 'SOL',
      decimals: 9,
      chain: 'solana',
      validFrom: '2026-10-16',
      primary: { kind: 'solana_vaults', base_vault: 'DQyrAcCrDXQ7NeoqGgDCZwBvWDcYmFCjSb9JtteuvPpz', quote_vault: 'HLmqeL62xR1QoZ1HKKbXRrdN1p3phKpxRMb2VVopvBBz', usd_feed: '0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6' },
      check: { kind: 'meteora_dlmm', pair: '5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6', usd_feed: '0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6', tolerancePct: 2, consecutive: 1 },
    });
    expect(methodSource(prices.get(REF.SOL)!.primary)).toBe('chain:solana_vaults');
  });

  it('carries the table\'s checks: tolerances, sdCRV\'s bound, cvxCRV and yCRV over 2 consecutive hours', () => {
    const tol = Object.fromEntries(Object.entries(REF).map(([s, ref]) => [s, prices.get(ref)!.check.tolerancePct]));
    expect(tol).toEqual({
      CRV: 1.5, CVX: 2.5, SKY: 2.5, LINK: 2, UNI: 2, crvUSD: 0.5, USDS: 0.5, cvxCRV: 3, sdCRV: 0, yCRV: 3, CAKE: 2, VVV: 2, DIEM: 2, AERO: 2, HYPE: 2, LIT: 3, PUMP: 2, SOL: 2,
      USDC: 0.5, USDT: 0.5, DOLA: 3, WFRAX: 3.5, YB: 3, ALCX: 0, USG: 0.5, frxUSD: 0.5, SDT: 2, OUSD: 0.5,
    });
    expect(prices.get(REF.sdCRV)!.check).toEqual({ kind: 'bound', min_in_quote: 0.3, max_in_quote: 1, quote_ref: REF.CRV, tolerancePct: 0, consecutive: 1, label: 'no_independent_check' });
    for (const ref of [REF.cvxCRV, REF.yCRV]) expect(prices.get(ref)!.check).toMatchObject({ kind: 'curve_get_dy', i: 1, j: 0, quote_ref: REF.CRV, consecutive: 2 });
    expect(prices.get(REF.CRV)!.primary).toEqual({ kind: 'curve_oracle', pool: '0x4eBdF703948ddCEA3B11f675B4D1Fba9d2414A14', index: 1, quote_ref: REF.crvUSD });
  });

  it('prices.yaml has the ten R7 refs, each with a check and a valid_from', () => {
    // The whole entry is pinned (RET-371): a repointed pool, feed, coin index or quote would silently reprice CRV's vote
    // incentives. Methods, pools and tolerances as measured on chain 2026-12-24 (48 hourly samples from 2026-06-17).
    const ETH_USD = '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419';
    const USDC_USD = '0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6';
    const want: Record<(typeof R7)[number], { decimals: number; primary: object; check: object }> = {
      USDC: {
        decimals: 6,
        primary: { kind: 'chainlink', feed: USDC_USD },
        check: { kind: 'curve_get_dy', pool: '0x4DEcE678ceceb27446b35C672dC7d61F30bAD69E', i: 0, j: 1, dx: 1000, quote_ref: REF.crvUSD, tolerancePct: 0.5, consecutive: 2 },
      },
      USDT: {
        decimals: 6,
        primary: { kind: 'chainlink', feed: '0x3E7d1eAB13ad0104d2750B8863b489D65364e32D' },
        check: { kind: 'curve_get_dy', pool: '0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7', i: 2, j: 1, dx: 1000, quote_ref: REF.USDC, tolerancePct: 0.5, consecutive: 1 },
      },
      DOLA: {
        decimals: 18,
        primary: { kind: 'chainlink', feed: '0xE33592594f72Cc7ec8a05788be8E8455746C3a32' },
        check: { kind: 'v2_twap', pool: '0xecfbe9b182f6477a93065c1c11271232147838e5', flavor: 'uniswap', usd_feed: ETH_USD, tolerancePct: 3, consecutive: 2 },
      },
      // The check is the FXS/USD feed: FXS is WFRAX's predecessor token, held ~1:1 with it.
      WFRAX: {
        decimals: 18,
        primary: { kind: 'v2_twap', pool: '0x0fe046a9027d8ce9a909f0c93ea2ddcfd8090f87', flavor: 'uniswap', quote_ref: REF.frxUSD },
        check: { kind: 'chainlink', feed: '0x6Ebc52C8C1089be9eB3945C4350B68B8E4C2233f', tolerancePct: 3.5, consecutive: 2 },
      },
      YB: {
        decimals: 18,
        primary: { kind: 'curve_oracle', pool: '0xec977f46467a3021785cff88894886e617abd65b', quote_ref: REF.crvUSD },
        check: { kind: 'v3_spot', pool: '0x6f582cf72ea9084a109be3d04eb58477b869a38e', usd_feed: ETH_USD, tolerancePct: 3, consecutive: 2 },
      },
      ALCX: {
        decimals: 18,
        primary: { kind: 'v2_twap', pool: '0xc3f279090a47e80990fe3a9c30d24cb117ef91a8', flavor: 'uniswap', usd_feed: ETH_USD },
        check: { kind: 'bound', min_in_quote: 0.5, max_in_quote: 10, quote_ref: REF.USDC, tolerancePct: 0, consecutive: 1, label: 'no_independent_check' },
      },
      USG: {
        decimals: 18,
        primary: { kind: 'curve_oracle', pool: '0x97ba10115da528c113462ede9c20d7adc806d93f', index: 0, usd_feed: USDC_USD },
        check: { kind: 'curve_oracle', pool: '0xefc056790bb19702b2164ec6ea6ba3ae01d81195', index: 0, quote_ref: REF.frxUSD, tolerancePct: 0.5, consecutive: 1 },
      },
      frxUSD: {
        decimals: 18,
        primary: { kind: 'chainlink', feed: '0x9B4a96210bc8D9D55b1908B465D8B0de68B7fF83' },
        check: { kind: 'curve_get_dy', pool: '0x13e12bb0e6a2f1a3d6901a59a9d585e89a6243e1', i: 0, j: 1, dx: 1000, quote_ref: REF.crvUSD, tolerancePct: 0.5, consecutive: 2 },
      },
      SDT: {
        decimals: 18,
        primary: { kind: 'curve_oracle', pool: '0xa19bf6fbf05624282cb6ed498f4761f22e084edd', usd_feed: ETH_USD },
        check: { kind: 'v2_twap', pool: '0xc465c0a16228ef6fe1bf29c04fdb04bb797fd537', flavor: 'uniswap', usd_feed: ETH_USD, tolerancePct: 2, consecutive: 2 },
      },
      // The primary is the Curve EMA, not the OUSD/USD feed: that feed has no data before 2026-10-01.
      OUSD: {
        decimals: 18,
        primary: { kind: 'curve_oracle', pool: '0x68d03ed49800e92d7aa8ab171424007e55fd1f49', index: 0, quote_ref: REF.frxUSD },
        check: { kind: 'curve_get_dy', pool: '0x6d18e1a7faeb1f0467a77c0d293872ab685426dc', i: 0, j: 1, dx: 1000, quote_ref: REF.USDC, tolerancePct: 0.5, consecutive: 1 },
      },
    };
    for (const symbol of R7) expect(prices.get(REF[symbol]), symbol).toEqual({ ref: REF[symbol], symbol, chain: 'eip155:1', validFrom: '2026-06-17', ...want[symbol] });
  });

  it('no other asset\'s entriesFor changes (R7\'s ten refs move no config hash)', () => {
    // sha256(canonicalJson(entriesFor)) per asset, taken at c38dc96, before R7's refs. A pin moves only when a price
    // method that asset uses is changed on purpose.
    const pinned: Record<string, string> = {
      aero: 'dc338c70e280434d870936ff8b557e4fc7bfffc391996fbba84d2f83306f34ee',
      cake: 'dadc6433569f055fb48e20b7313f39067450dde5ef1a2439270cd8fe17e7befa',
      // Re-pinned in R7 Task 6 (RET-372): crv.yaml's chain.event_sum names 13 price_refs (CVX and the ten new refs are new).
      crv: 'ecbabd0609dd6a2a0328aaf57b934678b75881103e690b7810d7dd2c2f8ca344',
      cvxcrv: 'ace9989875c57e8d5a4ff9a7aa4110056c830b0ca22bbb772bbb25b88de3b360',
      hype: '063adb24bbf5848b3ae17bee30dfa6d8e30b57b2d049e45af6a1493e318bccd9',
      link: '03f0d352b667fcc4f26c717705baed23100bb653a9350bf3aaa8ae3bf770d097',
      lit: '0346d663b197ecb73617ad1daa6ee9c797639af9b374b337b5f9debb04e3fed6',
      pump: '60fe2a769b0986a3889f8db0ba8c28bafcfda53d34578f8a975f3abf42ac44b6',
      sdcrv: '27b69c6e28cfb132dd634c0c050b6d7783be0205e072fdca0631721df247480e',
      sky: '376929af535b8b945b0d9a86ef1e759b6a1976d9807a0bb6f3d31f073eae74fd',
      uni: 'fa1b2f4cb0a658c4444e90b8a918f91b342a9e3e361d8f550102d52e20631412',
      vvv: 'cb237d30cdf18b50b4d82b118317fad1613701f02c1a2ffb9c5aaf521819517a',
      ycrv: 'bc787d2fbc4e0e8e1807cc2a0bb5989d3fc85414553ef33cefd01718c9f5253a',
    };
    const now = Object.fromEntries(listAssetIds(ROOT).map((id) => [id, sha256(canonicalJson(entriesFor(loadAsset(ROOT, id).config, prices)))]));
    expect(now).toEqual(pinned);
  });

  it('AERO takes aero.yaml\'s pools and feed', () => {
    const c = loadAsset(ROOT, 'aero').config.contracts;
    expect(prices.get(REF.AERO)).toMatchObject({
      primary: { kind: 'v2_twap', flavor: 'aerodrome', pool: c.price_pool, usd_feed: c.usdc_usd_feed },
      check: { kind: 'v3_spot', pool: c.price_check_pool, usd_feed: c.usdc_usd_feed, tolerancePct: 2 },
    });
  });

  it('entriesFor(ycrv) is yCRV (price.token), CRV (its quote) and crvUSD (CRV\'s quote, and a share\'s underlying), sorted by ref', () => {
    const refs = entriesFor(loadAsset(ROOT, 'ycrv').config, prices).map((e) => e.ref);
    expect(refs).toEqual([REF.CRV, REF.crvUSD, REF.yCRV].sort());
    // AERO's price_usd reads its own adapters (R21) and it scans no token, but its own `token` has a prices.yaml entry:
    // that entry is in its hash (Task 6 fix E), so a change to AERO's price methods shows as "config" on AERO.
    expect(entriesFor(loadAsset(ROOT, 'aero').config, prices).map((e) => e.ref)).toEqual([REF.AERO]);
    expect(entriesFor(loadAsset(ROOT, 'hype').config, prices).map((e) => e.ref)).toEqual([REF.HYPE]);
    // Phase 3 R6 (RET-22): PUMP's SOL-valued revenue lines put SOL's entry in its hash (price_ref, R3).
    expect(entriesFor(loadAsset(ROOT, 'pump').config, prices).map((e) => e.ref)).toEqual([REF.PUMP, REF.SOL].sort());
    expect(entriesFor(loadAsset(ROOT, 'vvv').config, prices).map((e) => e.ref)).toEqual([REF.VVV, REF.DIEM].sort());
  });

  it('entriesFor reads refs, never symbols or every contract (R11): price.* params, scanned tokens, share underlyings, quotes', () => {
    // The assets without their own `token` contract (it always adds its entry: asserted below), so each case shows what it adds.
    const withoutToken = <T extends { contracts: Record<string, string> }>(c: T): T => ({ ...c, contracts: Object.fromEntries(Object.entries(c.contracts).filter(([k]) => k !== 'token')) });
    const crv = withoutToken(loadAsset(ROOT, 'crv').config);
    const hype = withoutToken(loadAsset(ROOT, 'hype').config);
    const refsOf = (metrics: Record<string, unknown>, base = crv) => entriesFor({ ...base, metrics } as unknown as typeof crv, prices).map((e) => e.ref);
    const adapter = (name: string, ref: string) => ({ type: 'level', source: { type: 'adapter', name, params: { ref } } });
    // HYPE's symbol no longer pulls its ref in: without a price source it uses none (the interim symbol match is gone).
    expect(refsOf({}, hype)).toEqual([]);
    expect(refsOf({ p: adapter('price.token', REF.HYPE) }, hype)).toEqual([REF.HYPE]);
    // A check-only ref counts, with its quote refs transitively (cvxCRV -> CRV -> crvUSD).
    expect(refsOf({ c: { type: 'level', cross_checks: [{ tolerance_pct: 3, source: adapter('price.token_check', REF.cvxCRV).source }] } })).toEqual([REF.CRV, REF.crvUSD, REF.cvxCRV].sort());
    // A contract named only in `contracts` (CRV's crvusd) adds nothing; a transfer_flow's scanned token does.
    expect(refsOf({ x: { type: 'level', source: { type: 'erc20_supply', token: 'crvusd', subtract_balances: [] } } })).toEqual([]);
    // The asset's own `token` adds its entry when it has one (Task 6 fix E), with its quotes; a token with none adds nothing.
    const fullCrv = loadAsset(ROOT, 'crv').config;
    expect(entriesFor({ ...fullCrv, metrics: {} } as typeof fullCrv, prices).map((e) => e.ref)).toEqual([REF.CRV, REF.crvUSD].sort());
    const unpriced = { ...fullCrv, contracts: { ...fullCrv.contracts, token: '0x000000000000000000000000000000000000dEaD' }, metrics: {} };
    expect(entriesFor(unpriced as typeof fullCrv, prices).map((e) => e.ref)).toEqual([]);
    expect(refsOf({ f: { type: 'flow', source: { type: 'transfer_flow', token: 'crvusd', to: 'token', unit: 'tokens', from_any: true } } })).toEqual([REF.crvUSD]);
    // A share's underlying counts (the share itself is not priced).
    const ycrv = withoutToken(loadAsset(ROOT, 'ycrv').config);
    const share = Object.values(ycrv.metrics).find((d) => d.source?.type === 'transfer_flow' && d.source.share_price?.underlying === 'crvusd')!;
    expect(refsOf({ s: share }, ycrv)).toEqual([REF.crvUSD]);
  });

  it('entriesFor counts an adapter source\'s price_ref (R3: a SOL-valued pump adapter puts SOL in PUMP\'s hash)', () => {
    const stock = loadAsset(ROOT, 'pump').config;
    // PUMP without its SOL-valued lines (Phase 3 R6 configured them), so each case below shows what it adds.
    const priceRefOf = (d: { source?: unknown }) => ((d.source as { params?: Record<string, unknown> } | undefined)?.params ?? {}).price_ref;
    const pump = { ...stock, metrics: Object.fromEntries(Object.entries(stock.metrics).filter(([, d]) => priceRefOf(d) === undefined)) } as typeof stock;
    expect(entriesFor(pump, prices).map((e) => e.ref)).toEqual([REF.PUMP]);
    const source = { type: 'adapter', name: 'pump.curve_fees_daily', params: { global: 'pump_global', vaults: [], sweeper: 'vault_sweeper', price_ref: REF.SOL } };
    const curve = { type: 'flow', unit: 'usd', cadence: 'daily', staleness_days: 4, source };
    const withCurve = { ...pump, metrics: { ...pump.metrics, 'flow_usd.curve_fees': curve } } as unknown as typeof pump;
    expect(entriesFor(withCurve, prices).map((e) => e.ref)).toEqual([REF.PUMP, REF.SOL].sort());
    // On a cross-check too; a price_ref that is not a string, or a ref without an entry, adds nothing.
    const asCheck = { ...pump, metrics: { ...pump.metrics, c: { type: 'flow', unit: 'usd', cadence: 'daily', staleness_days: 4, cross_checks: [{ tolerance_pct: 5, source }] } } } as unknown as typeof pump;
    expect(entriesFor(asCheck, prices).map((e) => e.ref)).toEqual([REF.PUMP, REF.SOL].sort());
    const odd = (price_ref: unknown) => ({ ...pump, metrics: { ...pump.metrics, x: { ...curve, source: { ...source, params: { ...source.params, price_ref } } } } }) as unknown as typeof pump;
    expect(entriesFor(odd(42), prices).map((e) => e.ref)).toEqual([REF.PUMP]);
    expect(entriesFor(odd('solana:mainnet/11111111111111111111111111111111'), prices).map((e) => e.ref)).toEqual([REF.PUMP]);
    // PUMP is the only committed asset that names a price_ref (Phase 3 R6), so no other asset's entries (or hash) move.
    expect(entriesFor(stock, prices).map((e) => e.ref)).toEqual([REF.PUMP, REF.SOL].sort());
    for (const id of listAssetIds(ROOT).filter((a) => a !== 'pump')) {
      for (const def of Object.values(loadAsset(ROOT, id).config.metrics)) {
        for (const src of [def.source, ...(def.cross_checks ?? []).map((c) => c.source)]) {
          expect(src?.type === 'adapter' && 'price_ref' in src.params, `${id}`).toBe(false);
        }
      }
    }
  });

  it('entriesFor adds price_refs (Phase 3 R7: every ref chain.event_sum prices), with their quotes', () => {
    const hype = loadAsset(ROOT, 'hype').config;
    const withRefs = (price_refs: unknown) => {
      const metric = { type: 'flow', unit: 'usd', cadence: 'daily', staleness_days: 10, source: { type: 'adapter', name: 'chain.event_sum', params: { price_refs } } };
      return entriesFor({ ...hype, metrics: { ...hype.metrics, 'flow_usd.vote_incentives': metric } } as unknown as typeof hype, prices).map((e) => e.ref);
    };
    // CRV brings its quote, crvUSD; CVX is quoted by a feed. A ref without an entry, a non-string and a non-list add nothing.
    expect(withRefs([REF.CRV, REF.CVX])).toEqual([REF.HYPE, REF.CRV, REF.CVX, REF.crvUSD].sort());
    expect(withRefs([REF.LINK, 'eip155:1/0x0000000000000000000000000000000000000001', 42])).toEqual([REF.HYPE, REF.LINK].sort());
    expect(withRefs(REF.LINK)).toEqual([REF.HYPE]);
  });

  it('methodSource: chain:<kind> for a chain read, first_party:<venue> for a venue API', () => {
    expect(methodSource(prices.get(REF.LINK)!.primary)).toBe('chain:chainlink');
    expect(methodSource(prices.get(REF.PUMP)!.primary)).toBe('chain:solana_vaults');
    expect(methodSource(prices.get(REF.HYPE)!.primary)).toBe('first_party:hyperliquid');
    expect(methodSource(prices.get(REF.LIT)!.primary)).toBe('first_party:lighter');
    expect(methodSource({ kind: 'v3_twap', pool: '0x67a11022b7b6ed66f81233f6c8ed6e48f7826530', seconds: 3600 } as PriceMethod)).toBe('chain:v3_twap');
  });
});

describe('parsePrices refusals (named by ref and field)', () => {
  it('refuses a self-reference and a cycle; DIEM -> VVV is fine', () => {
    const self = raw();
    self[REF.VVV]!.primary = { kind: 'v2_twap', pool: '0x01784ef301D79e4B2DF3a21ad9a536d4cF09A5Ce', flavor: 'aerodrome', quote_ref: REF.VVV };
    expect(refusal(self)).toContain(`${REF.VVV}.primary.quote_ref: a ref cannot be quoted in itself`);
    const cycle = raw();
    cycle[REF.VVV]!.primary = { kind: 'v2_twap', pool: '0x01784ef301D79e4B2DF3a21ad9a536d4cF09A5Ce', flavor: 'aerodrome', quote_ref: REF.DIEM };
    expect(refusal(cycle)).toMatch(/invalid_price_config: .*quote refs form a cycle \(.*eip155:8453\/0x(acfe|f4d9).* -> .*\)/);
    expect(refusal(raw())).toBe('');
  });

  it('refuses a quote_ref with no entry', () => {
    const o = raw();
    delete o[REF.USDS];
    expect(refusal(o)).toContain(`${REF.SKY}.primary.quote_ref: ${REF.USDS} is not in prices.yaml`);
  });

  it('refuses an unknown key on an entry and on a method', () => {
    const entry = raw();
    entry[REF.CRV]!.coingecko_id = 'curve-dao-token';
    expect(refusal(entry)).toMatch(new RegExp(`${REF.CRV.replace(/[/.]/g, '\\$&')}: Unrecognized key: "coingecko_id"`));
    const method = raw();
    method[REF.LINK]!.primary.decimals = 8;
    expect(refusal(method)).toMatch(/0x514910771af9ca656af840dff83e8264ecf986ca\.primary: Unrecognized key: "decimals"/);
  });

  it('refuses a tolerance <= 0, and a missing one except on a bound', () => {
    for (const t of [0, -1]) {
      const o = raw();
      o[REF.UNI]!.check.tolerance_pct = t;
      expect(refusal(o), String(t)).toMatch(/0x1f9840a85d5af5bf1d1762f925bdaddc4201f984\.check\.tolerance_pct: Too small/);
    }
    const missing = raw();
    delete missing[REF.UNI]!.check.tolerance_pct;
    expect(refusal(missing)).toContain(`${REF.UNI}.check.tolerance_pct: required`);
    const onBound = raw();
    onBound[REF.sdCRV]!.check.tolerance_pct = 2;
    expect(refusal(onBound)).toContain(`${REF.sdCRV}.check.tolerance_pct: a bound check has no tolerance`);
  });

  it('refuses an address that is not 20 bytes, by field', () => {
    const o = raw();
    o[REF.LINK]!.primary.feed = '0x2c1d072e956AFFC0D435Cb7AC38EF18d24d9127';
    expect(refusal(o)).toMatch(/0x514910771af9ca656af840dff83e8264ecf986ca\.primary\.feed: must be a 20-byte 0x address/);
  });

  it('refuses a Solana address that does not decode to 32 bytes, and a v4 pool_id that is not 32 bytes', () => {
    // 44 base58 'z's pass the alphabet but decode to 33 bytes; 32 '1's decode to 32 zero bytes (well-formed).
    const long = raw();
    long[REF.PUMP]!.primary.base_vault = 'z'.repeat(44);
    expect(refusal(long)).toContain(`${REF.PUMP}.primary.base_vault: must be a base58 32-byte Solana address`);
    const badChar = raw();
    badChar[REF.PUMP]!.check.pair = '0OIl' + '1'.repeat(40);
    expect(refusal(badChar)).toContain(`${REF.PUMP}.check.pair: must be a base58 32-byte Solana address`);
    const ok = raw();
    ok[REF.PUMP]!.primary.quote_vault = '1'.repeat(32);
    expect(refusal(ok)).toBe('');
    const pool = raw();
    pool[REF.LIT]!.check.pool_id = '0x8366b1dde4de12c8806985fbb599d408d92d01a6faf2e478cc6bb76189cc00';
    expect(refusal(pool)).toContain(`${REF.LIT}.check.pool_id: must be a 32-byte 0x id`);
  });

  it('refuses a ref whose chain prefix contradicts chain, and a primary not read on that chain', () => {
    const o = raw();
    o[REF.CAKE]!.chain = 'eip155:1';
    expect(refusal(o)).toContain(`${REF.CAKE}: the ref's chain contradicts chain eip155:1`);
    const hype = raw();
    hype[REF.HYPE]!.chain = 'solana';
    expect(refusal(hype)).toContain(`${REF.HYPE}: the ref's chain contradicts chain solana`);
    const lit = raw();
    lit[REF.LIT]!.chain = 'eip155:1';
    expect(refusal(lit)).toContain(`${REF.LIT}.primary: lighter_candle is not read on chain eip155:1`);
  });

  it('refuses an uppercase or malformed ref key, a bound primary, and a quoted method with both or neither quote', () => {
    const upper = raw();
    upper[REF.CRV.replace('0xd533a949740bb3306d119cc777fa900ba034cd52', '0xD533a949740bb3306d119CC777fa900bA034cd52')] = upper[REF.CRV]!;
    expect(refusal(upper)).toContain('0xD533a949740bb3306d119CC777fa900bA034cd52: not a token ref');
    const bound = raw();
    bound[REF.sdCRV]!.primary = { kind: 'bound', min_in_quote: 0.3, max_in_quote: 1, quote_ref: REF.CRV };
    expect(refusal(bound)).toContain(`${REF.sdCRV}.primary: bound is a check, never a primary`);
    const both = raw();
    both[REF.SKY]!.primary.usd_feed = '0xee10fE5E7aa92dd7b136597449c3d5813cFC5F18';
    expect(refusal(both)).toContain(`${REF.SKY}.primary: v2_twap needs exactly one of quote_ref and usd_feed`);
  });

  it('a config root without prices.yaml has no entries', () => {
    expect(loadPrices(fileURLToPath(new URL('.', import.meta.url))).size).toBe(0);
  });
});
