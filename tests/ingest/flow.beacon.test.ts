import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BEACON_PROXY_MAX_BYTES, beaconOf } from '../../src/ingest/flow.js';

/** Real Base runtime code read with eth_getCode on 2026-11-29 (RET-240): two beacon proxies, an ERC-1967 proxy, an EIP-7702 account. */
const fx = JSON.parse(
  readFileSync(fileURLToPath(new URL('../fixtures/ingest/beacon-proxies.json', import.meta.url)), 'utf8'),
) as Record<'beacon_proxy_a19acc' | 'beacon_proxy_872de3' | 'erc1967_proxy_6' | 'eip7702_10', { code: string }>;
const A19ACC = '0xa19accabcb60375ab61426411cfc3e84e3b289a9';
const upper = (code: string) => `0x${code.slice(2).toUpperCase()}`;

describe('beaconOf (OpenZeppelin BeaconProxy)', () => {
  it('real proxies', () => {
    expect(beaconOf(fx.beacon_proxy_a19acc.code)).toBe(A19ACC);
    expect(beaconOf(fx.beacon_proxy_872de3.code)).toBe('0x872de387c014cae20a06fa6566a462570314022e');
    expect(beaconOf(upper(fx.beacon_proxy_a19acc.code))).toBe(A19ACC);
    expect(beaconOf(upper(fx.beacon_proxy_872de3.code))).toBe('0x872de387c014cae20a06fa6566a462570314022e');
  });

  it('null for other code', () => {
    expect(beaconOf('0x')).toBeNull();
    expect(beaconOf(fx.erc1967_proxy_6.code)).toBeNull();
    expect(beaconOf(fx.eip7702_10.code)).toBeNull();
    expect(beaconOf(`0x363d3d373d3d3d363d73${'ab'.repeat(20)}5af43d82803e903d91602b57fd5bf3`)).toBeNull();
    expect(beaconOf('0x6080604052')).toBeNull();
  });

  it('no delegatecall', () => {
    const code = fx.beacon_proxy_a19acc.code.replaceAll('5af4', '5af5');
    expect(code).not.toBe(fx.beacon_proxy_a19acc.code);
    expect(beaconOf(code)).toBeNull();
  });

  it('misaligned', () => {
    expect(beaconOf(`0x0${fx.beacon_proxy_a19acc.code.slice(2)}`)).toBeNull();
    const shape = (beacon: string) => `7f000000000000000000000000${beacon}6001600160a01b0316635c60da1b`;
    // An odd-offset match first does not hide a later byte-aligned one.
    expect(beaconOf(`0x0${shape('11'.repeat(20))}0${shape('22'.repeat(20))}5af4`)).toBe(`0x${'22'.repeat(20)}`);
    // A delegatecall at an odd offset does not count.
    expect(beaconOf(`0x${shape('22'.repeat(20))}05af4`)).toBeNull();
  });

  it('over the size cap', () => {
    const code = fx.beacon_proxy_a19acc.code;
    expect((code.length - 2) / 2).toBe(283);
    expect(beaconOf(code + '00'.repeat(BEACON_PROXY_MAX_BYTES))).toBeNull();
    expect(beaconOf(code + '00'.repeat(1024 - 283))).toBe(A19ACC);
    expect(beaconOf(code + '00'.repeat(1024 - 283 + 1))).toBeNull();
  });
});
