import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tokenMapper } from '../../../src/ingest/eventsum/tokenMap.js';
import type { ChainReader } from '../../../src/ingest/poolscan/reader.js';
import { fakeChainReader, type FakeChainReader } from '../../helpers/fakeChainReader.js';

const nativeTokensOf = (file: string) =>
  (JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'fixtures', 'votemarket', file), 'utf8')) as { native_tokens: Record<string, string> }).native_tokens;
const ARB = nativeTokensOf('arb-2026-12-17.json');
const BASE = nativeTokensOf('base-2026-07-16.json');

const FACTORY = '0x96006425Da428E45c282008b00004a00002B345e';
const USDC_REF = 'eip155:1/0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const PUSDC = '0xc8a096b7d583fc1cc4692563d61d41642ced8441';
const PCRV = '0x210861082d018bf182463765b671ba72568f1b86';
const ARB_USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const AT = 534305758n;
const STATIC = { [`eip155:42161/${ARB_USDC}`]: USDC_REF };

/** A chain whose factory answers nativeTokens(token) with `answer` (null = reverts). */
const reader = (chainId: number, answer: (token: string) => unknown): FakeChainReader =>
  fakeChainReader({
    chainId,
    blockAt: () => {
      throw new Error('the token map searches no block');
    },
    answer: (c) => answer(String(c.args?.[0]).toLowerCase()),
  });
const only = (...rs: FakeChainReader[]) => (chainId: number): ChainReader => {
  const r = rs.find((x) => x.chainId === chainId);
  if (!r) throw new Error(`no reader for chain ${chainId}`);
  return r;
};

describe('tokenMapper', () => {
  it('static wins', async () => {
    const arb = reader(42161, () => '0x000000000000000000000000000000000000dead');
    const map = tokenMapper(only(arb), { laposte_factory: FACTORY, static: STATIC });
    expect(await map.ethRef(42161, '0xAF88D065E77C8CC2239327C5EDB3A432268E5831', AT)).toBe(USDC_REF);
    expect(arb.stats.batches).toBe(0);
  });

  it('pUSDC maps to Ethereum USDC via nativeTokens', async () => {
    const arb = reader(42161, (t) => ARB[t]);
    const map = tokenMapper(only(arb), { laposte_factory: FACTORY, static: STATIC });
    expect(await map.ethRef(42161, PUSDC, AT)).toBe(USDC_REF);
    expect(arb.stats.calls).toEqual([{ address: FACTORY.toLowerCase(), functionName: 'nativeTokens', args: [PUSDC], block: AT }]);
  });

  it('lowercases the checksummed address the reader returns', async () => {
    const arb = reader(42161, () => '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48');
    expect(await tokenMapper(only(arb), { laposte_factory: FACTORY, static: {} }).ethRef(42161, PUSDC, AT)).toBe(USDC_REF);
  });

  it('zero nativeTokens is unmapped', async () => {
    const base = reader(8453, (t) => BASE[t]);
    expect(await tokenMapper(only(base), { laposte_factory: FACTORY, static: STATIC }).ethRef(8453, BASE_USDC, AT)).toBeNull();
  });

  it('memoizes one call per token', async () => {
    const arb = reader(42161, (t) => ARB[t]);
    const map = tokenMapper(only(arb), { laposte_factory: FACTORY, static: STATIC });
    await Promise.all([map.ethRef(42161, PUSDC, AT), map.ethRef(42161, PUSDC, AT)]);
    await map.ethRef(42161, '0xC8A096B7D583FC1CC4692563D61D41642CED8441', AT + 1n);
    expect(arb.stats.calls).toHaveLength(1);
    expect(await map.ethRef(42161, PCRV, AT)).toBe('eip155:1/0xd533a949740bb3306d119cc777fa900ba034cd52');
    expect(arb.stats.calls).toHaveLength(2);
  });

  it('keeps one token on two chains apart', async () => {
    const arb = reader(42161, (t) => ARB[t]);
    const base = reader(8453, () => '0x0000000000000000000000000000000000000000');
    const map = tokenMapper(only(arb, base), { laposte_factory: FACTORY, static: {} });
    expect(await map.ethRef(42161, PUSDC, AT)).toBe(USDC_REF);
    expect(await map.ethRef(8453, PUSDC, AT)).toBeNull();
  });

  it('a reverted nativeTokens throws, naming the chain and token, and is not cached', async () => {
    let reverts = true;
    const arb = reader(42161, (t) => (reverts ? null : ARB[t]));
    const map = tokenMapper(only(arb), { laposte_factory: FACTORY, static: {} });
    await expect(map.ethRef(42161, PUSDC, AT)).rejects.toThrow(new RegExp(`chain 42161.*${PUSDC}`));
    reverts = false;
    expect(await map.ethRef(42161, PUSDC, AT)).toBe(USDC_REF);
  });

  it('a failed read rejects and is not cached', async () => {
    let down = true;
    const arb = reader(42161, (t) => {
      if (down) throw new Error('rpc down');
      return ARB[t];
    });
    const map = tokenMapper(only(arb), { laposte_factory: FACTORY, static: {} });
    await expect(map.ethRef(42161, PUSDC, AT)).rejects.toThrow('rpc down');
    down = false;
    expect(await map.ethRef(42161, PUSDC, AT)).toBe(USDC_REF);
  });

  it('without a factory a token outside the static map is unmapped', async () => {
    const map = tokenMapper(only(), { static: STATIC });
    expect(await map.ethRef(42161, PUSDC, AT)).toBeNull();
    expect(await map.ethRef(42161, ARB_USDC, AT)).toBe(USDC_REF);
  });
});
