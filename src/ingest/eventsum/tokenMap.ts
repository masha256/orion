import { zeroAddress } from 'viem';
import { OrionError } from '../../types.js';
import type { ChainReader } from '../poolscan/reader.js';
import type { EventSumParams } from './params.js';
import { LAPOSTE_FACTORY_ABI } from './votemarket.js';

export interface TokenMapper {
  /** The Ethereum ref of a reward token on `chainId`, read at block `at`; null when the token is unmapped. */
  ethRef(chainId: number, token: string, at: bigint): Promise<string | null>;
}

/**
 * Maps reward tokens to their Ethereum refs: the static map first (natives the factory does not know), else the LaPoste
 * factory's `nativeTokens`, read once per chain and token for the mapper's lifetime (a wrapper's token never changes).
 * A zero answer means unmapped; a reverted or failed read throws and is not kept, so the next ask reads again.
 */
export function tokenMapper(readers: (chainId: number) => ChainReader, map: EventSumParams['token_map']): TokenMapper {
  const memo = new Map<string, Promise<string | null>>();

  const readNative = async (factory: string, chainId: number, token: string, at: bigint): Promise<string | null> => {
    const [native] = await readers(chainId).call<string>([{ address: factory, abi: LAPOSTE_FACTORY_ABI, functionName: 'nativeTokens', args: [token] }], at);
    if (native === null) throw new OrionError('token_map_failed', `chain ${chainId}: nativeTokens(${token}) reverted on the LaPoste factory ${factory} at block ${at}`);
    return native === zeroAddress ? null : `eip155:1/${native.toLowerCase()}`;
  };

  return {
    async ethRef(chainId, rawToken, at) {
      const token = rawToken.toLowerCase();
      const key = `eip155:${chainId}/${token}`;
      const fixed = map.static[key];
      if (fixed !== undefined) return fixed;
      if (map.laposte_factory === undefined) return null;
      let hit = memo.get(key);
      if (!hit) {
        hit = readNative(map.laposte_factory, chainId, token, at);
        memo.set(key, hit);
        hit.catch(() => memo.delete(key));
      }
      return hit;
    },
  };
}
