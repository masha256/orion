import { z } from 'zod';
import { isoDate } from '../adapters/dates.js';
import type { AdapterValidateContext } from '../adapters/registry.js';
import { CHAIN_RPC_ENV } from '../transport/chainRpcEnv.js';

/** The params of `chain.event_sum` (Phase 3 R7, spec §4.1): which event to sum, where, and how its tokens are priced. */

const MAX_SCAN_DAYS = 14;

const evmAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 20-byte 0x address');
const evmRef = z.string().regex(/^eip155:\d+\/0x[0-9a-f]{40}$/, 'must be a token ref (eip155:<chain>/<lowercase 0x address>)');
const ethRef = z.string().regex(/^eip155:1\/0x[0-9a-f]{40}$/, 'must be an Ethereum token ref (eip155:1/<lowercase 0x address>)');

export const EventSumParamsSchema = z.strictObject({
  /** The built-in decoder (votemarket.ts); a new event kind is a new named decoder. */
  event: z.literal('votemarket_v2_claim'),
  markets: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        chain_id: z.number().int().positive(),
        contracts: z.array(evmAddress).min(1),
        /** Blocks per eth_getLogs request; default: the chain's CHAINS maxLogRange. */
        log_range: z.number().int().positive().optional(),
        /** The market's first day: no day before it is read. */
        since: z.string().refine((d) => isoDate(d) !== null, 'must be a YYYY-MM-DD day').optional(),
      }),
    )
    .min(1),
  /** Claimers whose amounts are reported but not summed. */
  exclude_accounts: z.array(z.strictObject({ account: evmAddress, reason: z.string().min(1) })),
  /** Reward token -> Ethereum ref: `static` first, then the LaPoste TokenFactory's nativeTokens (tokenMap.ts). */
  token_map: z.strictObject({ laposte_factory: evmAddress.optional(), static: z.record(evmRef, ethRef) }),
  /** The refs that are priced; each needs a prices.yaml entry. */
  price_refs: z.array(ethRef),
  /** Refs known to have no price: listed without a warning. */
  known_unpriced: z.array(ethRef),
  /** The voting escrow whose balance a claimer must have had at the claimed epoch. */
  holder_check: z.strictObject({ chain_id: z.literal(1), voting_escrow: evmAddress }).optional(),
  max_scan_days: z.number().int().min(1).max(MAX_SCAN_DAYS).optional(),
});
export type EventSumParams = z.infer<typeof EventSumParamsSchema>;

/** Problems with the params: the zod shape, then market ids, chains and contracts, and the two ref lists. */
export function validateEventSumParams(p: Record<string, unknown>, ctx?: AdapterValidateContext): string[] {
  const parsed = EventSumParamsSchema.safeParse(p);
  if (!parsed.success) return parsed.error.issues.map((i) => `${i.path.map(String).join('.') || '(params)'}: ${i.message}`);
  const { markets, price_refs, known_unpriced } = parsed.data;
  const out: string[] = [];
  const ids = markets.map((m) => m.id);
  /** Contracts by chain: one listed twice would have its events summed twice. */
  const seen = new Set<string>();
  markets.forEach((m, i) => {
    if (ids.indexOf(m.id) !== i) out.push(`markets.${i}.id: ${JSON.stringify(m.id)} is listed twice`);
    if (CHAIN_RPC_ENV[m.chain_id] === undefined) out.push(`markets.${i}.chain_id: chain ${m.chain_id} is not a known chain (${Object.keys(CHAIN_RPC_ENV).join(', ')})`);
    m.contracts.forEach((c, k) => {
      const contract = c.toLowerCase();
      const key = `${m.chain_id}/${contract}`;
      if (seen.has(key)) out.push(`markets.${i}.contracts.${k}: chain ${m.chain_id} contract ${contract} is listed twice`);
      seen.add(key);
    });
  });
  const prices = ctx?.prices;
  if (prices && prices.size > 0) for (const ref of price_refs) if (!prices.has(ref)) out.push(`price_refs: ${ref} has no entry in prices.yaml`);
  for (const ref of known_unpriced) if (price_refs.includes(ref)) out.push(`known_unpriced: ${ref} is also in price_refs`);
  return out;
}
