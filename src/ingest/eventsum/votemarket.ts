import { decodeEventLog, parseAbi, parseAbiItem, toEventSelector, type Hex } from 'viem';
import { OrionError } from '../../types.js';
import type { BlockLog } from '../transport/rpc.js';

/** Votemarket v2 (Stake DAO): the `Claim` decoder and the ABIs the event sum reads (Phase 3 R7, spec M5 and M10). */

/**
 * `account` is the Ethereum veCRV voter, `amount` the net paid to it, `fee` the platform's cut on top. The log names no
 * token: it is the campaign's `rewardToken` (getCampaign on the claim's own contract).
 */
const CLAIM_EVENT = parseAbiItem('event Claim(uint256 indexed campaignId, address indexed account, uint256 amount, uint256 fee, uint256 epoch)');
export const VOTEMARKET_CLAIM_TOPIC0 = toEventSelector(CLAIM_EVENT);

/** Both getters return static structs (11 and 4 words), so viem decodes them to objects with these field names. */
export const VOTEMARKET_V2_ABI = parseAbi([
  'struct Campaign { uint256 chainId; address gauge; address manager; address rewardToken; uint256 numberOfPeriods; uint256 maxRewardPerVote; uint256 totalRewardAmount; uint256 totalDistributed; uint256 startTimestamp; uint256 endTimestamp; address hook; }',
  'struct Period { uint256 rewardPerPeriod; uint256 rewardPerVote; uint256 leftover; bool updated; }',
  'function getCampaign(uint256 campaignId) view returns (Campaign)',
  'function getPeriodPerCampaign(uint256 campaignId, uint256 epoch) view returns (Period)',
]);

/** How many campaigns a market holds: any answer proves the contract is live at the block read. */
export const VOTEMARKET_COUNT_ABI = parseAbi(['function campaignCount() view returns (uint256)']);

/** LaPoste TokenFactory: a wrapper's Ethereum token, zero for a token it did not make. */
export const LAPOSTE_FACTORY_ABI = parseAbi(['function nativeTokens(address token) view returns (address)']);

/** Curve's VotingEscrow (veCRV): an account's voting balance at an Ethereum block. */
export const VE_ABI = parseAbi(['function balanceOfAt(address account, uint256 blockNumber) view returns (uint256)']);

/** One claim; addresses lowercased, amounts in the reward token's raw units. */
export interface VotemarketClaim {
  contract: string;
  campaignId: bigint;
  account: string;
  amount: bigint;
  fee: bigint;
  epoch: bigint;
  blockNumber: bigint;
  logIndex: number;
}

const DATA_BYTES = 96;

/** A `Claim` log's fields. Throws decode_failed, naming the log, on anything but topic0 + 2 indexed topics + 3 data words. */
export function decodeVotemarketClaim(log: BlockLog): VotemarketClaim {
  const contract = log.address.toLowerCase();
  const fail = (why: string) => new OrionError('decode_failed', `Votemarket Claim ${contract} block ${log.blockNumber} log ${log.logIndex}: ${why}`);
  if (log.topics[0]?.toLowerCase() !== VOTEMARKET_CLAIM_TOPIC0) throw fail(`topic0 ${log.topics[0]} is not Claim`);
  if (log.topics.length !== 3) throw fail(`${log.topics.length} topics, not 3`);
  if (!log.topics.every((t) => /^0x[0-9a-fA-F]{64}$/.test(t))) throw fail('a topic is not a 32-byte word');
  const bytes = (log.data.length - 2) / 2;
  if (bytes !== DATA_BYTES) throw fail(`${bytes} data bytes, not ${DATA_BYTES}`);
  if (!/^0x[0-9a-fA-F]+$/.test(log.data)) throw fail('the data is not hex');
  const { args } = decodeEventLog({ abi: [CLAIM_EVENT], topics: log.topics as [Hex, ...Hex[]], data: log.data as Hex });
  return {
    contract,
    campaignId: args.campaignId,
    account: args.account.toLowerCase(),
    amount: args.amount,
    fee: args.fee,
    epoch: args.epoch,
    blockNumber: log.blockNumber,
    logIndex: log.logIndex,
  };
}
