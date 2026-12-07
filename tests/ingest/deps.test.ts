import { describe, expect, it } from 'vitest';
import { realHttpOptions, SOL_RPC_SPACING_MS } from '../../src/ingest/deps.js';
import { createHttpTransport, DEFAULT_HTTP_OPTIONS, type HttpDeps } from '../../src/ingest/transport/http.js';

const SOL_URL = 'https://solana-mainnet.g.alchemy.com/v2/SECRETKEY';

/** HttpDeps over a fake clock: every request answers {}, `starts` records when each began, per host. */
function clockedDeps() {
  let t = 0;
  const starts: { host: string; at: number }[] = [];
  const deps: HttpDeps = {
    async fetch(url) {
      starts.push({ host: new URL(url).host, at: t });
      return { status: 200, headers: { get: () => null }, text: async () => '{}' };
    },
    sleep: async (ms) => {
      t += ms;
    },
    now: () => t,
  };
  return { deps, starts };
}

describe('realHttpOptions (R8): our Solana RPC host is spaced for the reader', () => {
  it('spaces the ORION_SOL_RPC_URL host at 125 ms and keeps every other host as it was', () => {
    const o = realHttpOptions({ ORION_SOL_RPC_URL: ` ${SOL_URL} ` });
    expect(SOL_RPC_SPACING_MS).toBe(125);
    expect(o.hostSpacingMs).toEqual({ ...DEFAULT_HTTP_OPTIONS.hostSpacingMs, 'solana-mainnet.g.alchemy.com': 125 });
    // Never the URL or its key: only the host is kept.
    expect(JSON.stringify(o)).not.toMatch(/SECRETKEY|\/v2\//);
    expect(o.defaultSpacingMs).toBeUndefined();
  });

  it('adds nothing when the variable is unset, blank or not a URL', () => {
    expect(realHttpOptions({})).toEqual({});
    expect(realHttpOptions({ ORION_SOL_RPC_URL: '  ' })).toEqual({});
    expect(realHttpOptions({ ORION_SOL_RPC_URL: 'not a url SECRETKEY' })).toEqual({});
  });

  it('the transport built with them spaces the RPC host at 125 ms and another host at the default 250 ms', async () => {
    const { deps, starts } = clockedDeps();
    const http = createHttpTransport(deps, realHttpOptions({ ORION_SOL_RPC_URL: SOL_URL }));
    for (let i = 0; i < 3; i++) await http.postJson(SOL_URL, { i });
    for (let i = 0; i < 2; i++) await http.getJson('https://api.llama.fi/x');
    for (let i = 0; i < 2; i++) await http.getJson('https://api.coingecko.com/api/v3/x');
    const at = (host: string) => starts.filter((s) => s.host === host).map((s) => s.at);
    const gaps = (xs: number[]) => xs.slice(1).map((x, i) => x - xs[i]);
    expect(gaps(at('solana-mainnet.g.alchemy.com'))).toEqual([125, 125]);
    expect(gaps(at('api.llama.fi'))).toEqual([DEFAULT_HTTP_OPTIONS.defaultSpacingMs]);
    expect(gaps(at('api.coingecko.com'))).toEqual([2500]);
  });
});
