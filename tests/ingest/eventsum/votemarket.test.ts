import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { concatHex, decodeFunctionResult, pad, toFunctionSelector, toHex, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { LAPOSTE_FACTORY_ABI, VE_ABI, VOTEMARKET_CLAIM_TOPIC0, VOTEMARKET_V2_ABI, decodeVotemarketClaim } from '../../../src/ingest/eventsum/votemarket.js';
import type { BlockLog } from '../../../src/ingest/transport/rpc.js';

interface FxDay {
  logs: (Omit<BlockLog, 'blockNumber'> & { blockNumber: string })[];
  /** getCampaign's 11 fields by `<contract>|<id>`, in the contract's order. */
  campaigns: Record<string, Record<string, string>>;
  native_tokens: Record<string, string>;
}
const FX = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'fixtures', 'votemarket', 'arb-2026-12-17.json'), 'utf8')) as FxDay;
const LOGS: BlockLog[] = FX.logs.map((l) => ({ ...l, blockNumber: BigInt(l.blockNumber) }));

const MARKET = '0x8c2c5a295450ddff4cb360ca73fccc12243d14d9';
const CONVEX = '0x989aeb4d175e16225e39e87d0d97a3360524ad80';
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const ARB_USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';

const word = (v: string): Hex => (v.startsWith('0x') ? pad(v as Hex) : toHex(BigInt(v), { size: 32 }));

describe('Votemarket v2 ABIs', () => {
  it('produce the selectors and topic0 read on chain', () => {
    const selectors = Object.fromEntries([...VOTEMARKET_V2_ABI, ...LAPOSTE_FACTORY_ABI].map((f) => [f.name, toFunctionSelector(f)]));
    expect(selectors).toEqual({ getCampaign: '0x5598f8cc', getPeriodPerCampaign: '0x52aed578', nativeTokens: '0xc86726f6' });
    expect(VE_ABI.map((f) => toFunctionSelector(f))).toEqual([toFunctionSelector('balanceOfAt(address,uint256)')]);
    expect(VOTEMARKET_CLAIM_TOPIC0).toBe('0x318e0a24a7fc05b12e358902d9d58475434a01768f87a4319fb35dc5b533e986');
  });

  it('decode getCampaign: 11 words in the contract order', () => {
    const c = FX.campaigns[`${MARKET}|2244`];
    const data = concatHex([
      c.chainId, c.gauge, c.manager, c.rewardToken, c.numberOfPeriods, c.maxRewardPerVote,
      c.totalRewardAmount, c.totalDistributed, c.startTimestamp, c.endTimestamp, c.hook,
    ].map(word));
    const got = decodeFunctionResult({ abi: VOTEMARKET_V2_ABI, functionName: 'getCampaign', data });
    expect(Object.fromEntries(Object.entries(got).map(([k, v]) => [k, String(v).toLowerCase()]))).toEqual(c);
  });

  it('decode getPeriodPerCampaign: 4 words in the contract order', () => {
    const data = concatHex(['10000000000', '281', '0', '1'].map(word));
    expect(decodeFunctionResult({ abi: VOTEMARKET_V2_ABI, functionName: 'getPeriodPerCampaign', data })).toEqual({
      rewardPerPeriod: 10000000000n, rewardPerVote: 281n, leftover: 0n, updated: true,
    });
  });
});

describe('decodeVotemarketClaim', () => {
  it('decodes the first fixture claim (fields read from its raw topics and data)', () => {
    expect(decodeVotemarketClaim(LOGS[0])).toEqual({
      contract: MARKET,
      campaignId: 0x8c4n,
      account: '0x4e31194647492761feede4f0f28b7c0cdc59217e',
      amount: 0x0be4e57en,
      fee: 0x7edee5n,
      epoch: 1797465600n,
      blockNumber: 534006387n,
      logIndex: 4,
    });
  });

  it('decodes the fixture claims', () => {
    const claims = LOGS.map(decodeVotemarketClaim);
    expect(claims).toHaveLength(169);
    // The README's USDC row, from every claim joined to its campaign's token.
    const usdc = claims.filter((c) => {
      const token = FX.campaigns[`${c.contract}|${c.campaignId}`].rewardToken;
      return token === ARB_USDC || FX.native_tokens[token] === USDC;
    });
    const sum = (list: typeof claims, k: 'amount' | 'fee') => list.reduce((a, c) => a + c[k], 0n);
    const voters = usdc.filter((c) => c.account !== CONVEX);
    const convex = usdc.filter((c) => c.account === CONVEX);
    expect([voters.length, sum(voters, 'amount'), sum(voters, 'fee')]).toEqual([47, 19655543467n, 818980954n]);
    expect([convex.length, sum(convex, 'amount')]).toEqual([16, 24903379250n]);
  });

  it('lowercases the contract', () => {
    expect(decodeVotemarketClaim({ ...LOGS[0], address: '0x8c2c5A295450DDFf4CB360cA73FCCC12243D14D9' }).contract).toBe(MARKET);
  });

  /** The decoder refuses `log` with decode_failed, naming the log (the first fixture claim's place) and the reason. */
  const refused = (log: BlockLog, why: RegExp) => {
    let err: unknown;
    try {
      decodeVotemarketClaim(log);
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ name: 'OrionError', code: 'decode_failed' });
    const { message } = err as Error;
    for (const part of [MARKET, 'block 534006387', 'log 4']) expect(message).toContain(part);
    expect(message).toMatch(why);
  };

  it('refuses another event', () => {
    refused({ ...LOGS[0], topics: [`0x${'ab'.repeat(32)}`, ...LOGS[0].topics.slice(1)] }, /topic0 0xabab/);
  });

  it('refuses a log with two topics', () => {
    refused({ ...LOGS[0], topics: LOGS[0].topics.slice(0, 2) }, /2 topics/);
  });

  it('refuses a log with four topics', () => {
    refused({ ...LOGS[0], topics: [...LOGS[0].topics, LOGS[0].topics[1]] }, /4 topics/);
  });

  it('refuses short data', () => {
    refused({ ...LOGS[0], data: LOGS[0].data.slice(0, -64) }, /64 data bytes/);
    refused({ ...LOGS[0], data: '0x' }, /0 data bytes/);
  });

  it('refuses long data', () => {
    refused({ ...LOGS[0], data: LOGS[0].data + '0'.repeat(64) }, /128 data bytes/);
  });

  it('refuses a malformed indexed topic', () => {
    refused({ ...LOGS[0], topics: [LOGS[0].topics[0], '0x', LOGS[0].topics[2]] }, /32-byte/);
  });
});
