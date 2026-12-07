import type { FetchDeps } from './run.js';
import { createHttpTransport, DEFAULT_HTTP_OPTIONS, realHttpDeps, type HttpOptions } from './transport/http.js';
import { DEFAULT_SOL_RPC_ENV } from './transport/solana.js';
import { createViemRpc } from './transport/viemRpc.js';

/** Request spacing on our own Solana RPC's host, so the Solana reader's own limiter (≤ 8 a second) sets the pace (R8). */
export const SOL_RPC_SPACING_MS = 125;

/**
 * The real HTTP transport's options: the defaults, plus the ORION_SOL_RPC_URL host spaced at SOL_RPC_SPACING_MS when that
 * variable holds a URL (the default 250 ms would cap the reader at 4 requests a second). Every other host keeps its
 * spacing. Only the host is kept: the URL carries the key and is never logged or returned.
 */
export function realHttpOptions(env: Record<string, string | undefined>): Partial<HttpOptions> {
  const raw = env[DEFAULT_SOL_RPC_ENV]?.trim();
  if (raw === undefined || raw === '') return {};
  let host: string;
  try {
    host = new URL(raw).host;
  } catch {
    return {};
  }
  if (host === '') return {};
  return { hostSpacingMs: { ...DEFAULT_HTTP_OPTIONS.hostSpacingMs, [host]: SOL_RPC_SPACING_MS } };
}

/** The real transports. Everything that touches the network is built here and nowhere else. */
export function realFetchDeps(env: Record<string, string | undefined>, now: () => Date): FetchDeps {
  return {
    http: createHttpTransport(realHttpDeps(), realHttpOptions(env)),
    rpcFactory: createViemRpc,
    env,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now,
  };
}
