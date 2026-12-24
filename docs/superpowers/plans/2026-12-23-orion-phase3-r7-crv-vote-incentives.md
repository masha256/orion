# Orion Phase 3 R7: CRV vote incentives on chain (`chain.event_sum`) Implementation Plan

Linear: RET-23

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One release after which CRV's below-the-line `vote_incentives` line is a daily on-chain flow
(`flow_usd.vote_incentives`: Votemarket v2 `Claim` net amounts on Arbitrum + Base, Convex excluded, priced at the claim
hour's chain price), the llama.box run rate and its 77 rows are gone, and no asset YAML names a third-party host.

**Architecture:** A new generic adapter `chain.event_sum` (`src/ingest/adapters/eventSum.ts`) over the existing pool-scan
`ChainReader` (`blockAt`, typed multicall `call`, `logs`), one named decoder (`votemarket_v2_claim`) in
`src/ingest/eventsum/votemarket.ts`, a token map (static + LaPoste `nativeTokens`) in `src/ingest/eventsum/tokenMap.ts`,
and the pool scan's day planner extracted into `src/ingest/dayPlan.ts`. Values are USD from `ctx.chainHourPrices` of ten
new Ethereum refs in `prices.yaml`. The income statement uses the existing `below_line.metric` construct (AERO's shape).
No migration.

**Tech Stack:** TypeScript (Node 26, vitest, zod, viem), Postgres 18, Python 3 (proof tool).

**Spec:** `docs/superpowers/specs/2026-12-23-orion-phase3-r7-crv-vote-incentives-design.md` (approved by Mike 2026-12-23,
D1-D5 + J1-J6). Scoping (read-only, DEV-ONLY marked) in `~/.hermes/profiles/raymond/workspace/orion/phase3-r7-scoping/`.

**Base:** `main` 47f65ed + spec 3e66632. Branch `ret-23-crv-vote-incentives`, worktree
`.worktrees/ret-23-crv-vote-incentives`. Baseline suite: pinned by the controller before Task 2 (in `.superpowers/sdd/`).

## Global Constraints

- No live read of DefiLlama, CoinGecko, llama.box or any Votemarket/Stake DAO HTTP API is added. After this release no
  `assets/*.yaml` source names a host matching `THIRD_PARTY_HOST` (`/(^|\.)llama\.(fi|box)$/`); a test pins it.
- No migration. The previous release must still run on the database after this one (rollback).
- Byte-identical for the 12 other assets (AERO, CAKE, cvxCRV, HYPE, LINK, LIT, PUMP, SKY, sdCRV, UNI, VVV, yCRV): every
  report field, config hash and golden. The `dayPlan.ts` extraction leaves every pool-scan test unchanged.
- Days are UTC. Day D = blocks `[blockAt(D 00:00Z), blockAt(D+1 00:00Z))` on the market's chain (`ChainReader.blockAt`).
  A claim's hour = `floor(block.timestamp / 3600)`; its price is the stored chain price row `ts = that hour` (bucket
  `[H, H+1h)`, prices.yaml hour semantics).
- Constants (spec §2): `Claim(uint256 indexed campaignId, address indexed account, uint256 amount, uint256 fee, uint256 epoch)`
  topic0 **`0x318e0a24a7fc05b12e358902d9d58475434a01768f87a4319fb35dc5b533e986`**; `getCampaign(uint256)` `0x5598f8cc`
  → `(chainId, gauge, manager, rewardToken, numberOfPeriods, maxRewardPerVote, totalRewardAmount, totalDistributed,
  startTimestamp, endTimestamp, hook)`; `getPeriodPerCampaign(uint256,uint256)` `0x52aed578` → `(rewardPerPeriod,
  rewardPerVote, leftover, updated)`; LaPoste TokenFactory `0x96006425Da428E45c282008b00004a00002B345e`
  `nativeTokens(address)` `0xc86726f6`; veCRV `0x5f3b5DfEb7B28CDbD7FAba78963EE202a494e2A2` `balanceOfAt(address,uint256)`;
  Convex VoterProxy `0x989AEb4d175e16225E39E87d0D97A3360524AD80`. Revision **3** days; `max_scan_days` default **7**,
  lifted to the window on an explicit backfill (`ctx.explicitBackfill`, Ruling R22). Backfill **190** days.
- Value = Σ `amount` (net; `fee` never counted) of non-excluded claims × hour price. A token with no Ethereum ref, or a
  ref not in `price_refs`, is **skipped and listed, never imputed**; a priced ref with no price row for a claim hour
  **fails the day** (as `transfer_flow`).
- A decode failure (wrong topic count, data length ≠ 96 bytes), a `getCampaign` revert, or a market contract with no code
  **fails that day's read** (error naming chain, contract, block); it never writes zero.
- Tests: `export ORION_TEST_DATABASE_URL='postgresql://orion_dev@/orion_test?host=/var/run/postgresql'`;
  `npx vitest run --maxWorkers=2` (rerun load-sensitive files alone at `--maxWorkers=1`); `npm run typecheck`. No network
  in any test; fixtures under `tests/fixtures/votemarket/` only (captured by Task 1).
- Commit with explicit `git add <paths>`, never `-a`; commit messages carry the task's sub-ticket ID. Implementers never
  use the network, ssh, a `.env`, or a live DB.

## Plan decisions (refinements of the spec, no scope change)

1. **`price_refs` param.** The adapter's params list the Ethereum refs it prices (`price_refs: [...]`), and
   `entriesFor` (src/prices/config.ts) adds an adapter's `price_refs` array as it adds `price_ref` today, so CRV's config
   hash names the refs and `ctx.chainHourPrices` ensures their hours through the run's price writer. A mapped token not in
   `price_refs` is unpriced (listed as `known` if in `known_unpriced`, else `unlisted` + warning).
2. **Claim hour from the block.** `BlockLog` carries no timestamp, so the adapter reads `getBlock` once per distinct claim
   block (memoized per run): ~50 calls/Arbitrum day. Spec §4.7's 10-15/day becomes ~60/day (~180/nightly, ~11k for the
   backfill); measured on stage.
3. **G2 is stateless.** Spec §4.5 G2 compares a campaign-epoch's gross claims against `rewardPerPeriod` summed over stored
   detail; the plan compares **that day's** gross (amount + fee) per (contract, campaignId, epoch) with `rewardPerPeriod`
   read at the day's end block, warning above 101%. An exploit drains in one burst, so one day catches it; no stored-detail
   join is needed.
4. **G1 at the epoch block on Ethereum.** `balanceOfAt(account, blockAt_eth(epoch))` through `ctx.rpcFor(1)` at the
   latest block (VotingEscrow's own history; no archive state needed). One multicall per (day, epoch) for the distinct
   non-excluded accounts. A zero balance excludes the claim (`non_holder`) and warns.
5. **No `token` on the series** (J4): `daily_series` without `token`, as `pool.*`; the per-token breakdown is the slice.
6. **Market `since`.** Each market takes an optional `since` (Base `0x8c2c`: `2025-03-17`; Arbitrum `0x8c2c`:
   `2025-02-21`; Arbitrum `0x5e5c`: `2024-10-30`); a day before it reads nothing for that market.

## Review Focus

1. **A claim in a block that straddles 00:00Z** (block timestamp exactly D+1 00:00:00Z): counted on D+1, never twice.
   Task 4 test `boundary block belongs to the next day`.
2. **A reward token that is a LaPoste wrapper of a token Orion prices but the factory answers zero** (unmapped, e.g. a
   freshly bridged token): listed as `unlisted`, warned, day still written. Task 3 test `zero nativeTokens is unmapped`.
3. **Two markets on one chain sharing a campaignId** (`0x8c2c` and `0x5e5c` both number from 0): the campaign memo is
   keyed by (chain, contract, campaignId). Task 4 test `same campaignId on two contracts joins its own token`.
4. **A price row missing for one claim hour of a priced ref** (price writer stopped mid-day): the day fails with the ref
   and hour named, nothing written for that day, other days written. Task 4 test `missing price hour fails only its day`.
5. **Base RPC unset or failing while Arbitrum works**: the day fails (no partial sum across markets); the error names
   chain 8453 and the env var. Task 4 test `one market failing fails the day`.

---

### Task 1: Fixtures and price-ref measurements (controller) — RET-367

Controller only (network). No repo code beyond fixture files and a measurement note.

**Files:**
- Create: `tests/fixtures/votemarket/arb-2026-12-17.json`, `arb-2026-12-18.json` (Claim logs of `0x8c2c` + `0x5e5c` for the
  day, the day blocks, `getBlock` timestamps of every claim block, `getCampaign` results for every campaignId,
  `nativeTokens` answers for every reward token, `getPeriodPerCampaign` for every (campaign, epoch), veCRV `balanceOfAt`
  for every account at its epoch block), `base-2026-07-16.json` (a Base day with claims), `old-5e5c-sample.json` (one
  `0x5e5c` claim + its campaign, proving the same ABI).
- Create: `tests/fixtures/votemarket/README.md` (block ranges, RPC call count, capture time, DEV-ONLY USD per day from the
  scoping prices for the proof).
- Create: `.superpowers/sdd/r7-price-refs.md` (gitignored): for each of the ten refs (spec §5.1) the verified primary and
  check (address code present, `description()` for feeds, pool tokens/coins for pools), the measured `valid_from`
  (first day both methods read at `release − 190 d`), the gap between primary and check over 48 sampled hours, and the
  chosen `tolerance_pct` / `consecutive`. Any ref whose methods need a kind prices.yaml lacks: stop and report to Mike.

- [ ] **Step 1:** Capture the four fixtures with a throwaway script in `$TMPDIR`-free worktree temp dir (deleted after);
  ≤ 10 req/s; outside 00:30-03:30Z and :15.
- [ ] **Step 2:** Recompute both Arbitrum days' net, fee and Convex amounts from the fixtures alone and record them in the
  README (these are Task 4's expected values).
- [ ] **Step 3:** Measure the ten refs; write `r7-price-refs.md`.
- [ ] **Step 4:** Pin the baseline suite count in `.superpowers/sdd/`. Commit the fixtures:
  `git add tests/fixtures/votemarket && git commit -m "test(fixtures): Votemarket v2 claim days for R7 (RET-367)"`.

### Task 2: Shared flow-day planner — RET-368

**Files:**
- Create: `src/ingest/dayPlan.ts`
- Modify: `src/ingest/adapters/pool.ts:233-254` (planDays → planFlowDays)
- Test: `tests/ingest/dayPlan.test.ts`

**Interfaces:**
- Produces: `export interface DayPlan { days: string[]; remainingMissing: number }` and
  `export async function planFlowDays(ctx: SourceContext, metricKey: string, opts: { since: string | null; maxScanDays: number }): Promise<DayPlan>`
  — identical semantics to today's `planDays` (window = `ctx.backfillDays ?? min(asset backfill_days, DEFAULT_API_FLOW_BACKFILL_DAYS)`;
  missing unstored days from the window start plus the 3 revision days, oldest first, capped; throws
  `no completed day to scan` when empty).
- Pool keeps `metricOf` and calls `planFlowDays(ctx, metricOf(ctx, name, params), { since, maxScanDays: params.max_scan_days ?? DEFAULT_MAX_SCAN_DAYS })`.

- [ ] **Step 1: Failing tests** in `dayPlan.test.ts`: `plans missing days oldest first plus three revision days`
  (stored {D-5}, now D 12:00Z, window 7 → days D-7..D-6, D-4..D-1; remainingMissing 0); `caps at maxScanDays and counts the
  rest` (cap 2 → 2 days, remainingMissing = rest); `since drops earlier days`; `throws when since is after yesterday`.
- [ ] **Step 2:** Run `npx vitest run tests/ingest/dayPlan.test.ts` → FAIL (module missing).
- [ ] **Step 3:** Move the body; pool calls it.
- [ ] **Step 4:** `npx vitest run tests/ingest/dayPlan.test.ts tests/ingest/adapters.pool.test.ts tests/ingest/poolscan` → PASS,
  pool tests unchanged; `npm run typecheck`.
- [ ] **Step 5: Commit** `refactor(ingest): flow-day planner shared by pool scan and event_sum (RET-368)`.

### Task 3: event_sum params, Votemarket decoder, token map — RET-369

**Files:**
- Create: `src/ingest/eventsum/params.ts`, `src/ingest/eventsum/votemarket.ts`, `src/ingest/eventsum/tokenMap.ts`
- Test: `tests/ingest/eventsum/params.test.ts`, `votemarket.test.ts`, `tokenMap.test.ts`

**Interfaces:**
- Produces (`params.ts`): zod `EventSumParamsSchema` (strict) →
  `type EventSumParams = { event: 'votemarket_v2_claim'; markets: { id: string; chain_id: number; contracts: string[]; log_range?: number; since?: string }[]; exclude_accounts: { account: string; reason: string }[]; token_map: { laposte_factory?: string; static: Record<string, string> }; price_refs: string[]; known_unpriced: string[]; holder_check?: { chain_id: 1; voting_escrow: string }; max_scan_days?: number }`;
  `export function validateEventSumParams(p: Record<string, unknown>, ctx?: AdapterValidateContext): string[]`
  (unknown keys; addresses `^0x[0-9a-fA-F]{40}$`; refs `eip155:<id>/0x…` lowercase; `markets` non-empty, ids unique;
  each `chain_id` in `CHAIN_RPC_ENV`; `max_scan_days` 1..14; every `price_refs` entry present in `ctx.prices` when given;
  `price_refs` ∩ `known_unpriced` empty).
- Produces (`votemarket.ts`): `VOTEMARKET_CLAIM_TOPIC0`; `VOTEMARKET_V2_ABI` (getCampaign, getPeriodPerCampaign);
  `LAPOSTE_FACTORY_ABI` (nativeTokens); `VE_ABI` (balanceOfAt);
  `export interface VotemarketClaim { contract: string; campaignId: bigint; account: string; amount: bigint; fee: bigint; epoch: bigint; blockNumber: bigint; logIndex: number }`;
  `export function decodeVotemarketClaim(log: BlockLog): VotemarketClaim` (throws `OrionError('decode_failed', …)` naming
  contract/block/logIndex on topic0 mismatch, ≠3 topics, or data ≠ 3 words).
- Produces (`tokenMap.ts`): `export interface TokenMapper { ethRef(chainId: number, token: string, at: bigint): Promise<string | null> }`;
  `export function tokenMapper(readers: (chainId: number) => ChainReader, map: EventSumParams['token_map']): TokenMapper`
  — static lookup first (key `eip155:<chain>/<token lowercased>`); else `nativeTokens(token)` on the factory at that chain
  (memoized per chain+token); zero address → null; result `eip155:1/<lowercased>`.

- [ ] **Step 1: Failing tests.** params: `accepts the crv.yaml shape` (spec §4.1 with `price_refs` and Base `log_range`);
  `refuses an unknown key`, `refuses a bad address`, `refuses empty markets`, `refuses duplicate market ids`,
  `refuses chain 137 (no rpc env)`, `refuses a price_ref missing from prices`, `refuses a ref in both lists`.
  votemarket: `decodes the fixture claims` (every log of `arb-2026-12-17.json`; first decoded equals the README's first
  row), `refuses a log with two topics`, `refuses short data`. tokenMap: `static wins`, `pUSDC maps to Ethereum USDC via
  nativeTokens` (fixture answer), `zero nativeTokens is unmapped` (→ null), `memoizes one call per token` (fake reader
  counts calls).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement the three modules.
- [ ] **Step 4:** Run → PASS; `npm run typecheck`.
- [ ] **Step 5: Commit** `feat(eventsum): params, Votemarket v2 Claim decoder, LaPoste token map (RET-369)`.

### Task 4: `chain.event_sum` adapter — RET-370

**Files:**
- Create: `src/ingest/adapters/eventSum.ts`
- Modify: `src/ingest/adapters/registry.ts` (register `eventSumAdapters`), `src/report/sourceTypes.ts`
  (`'chain.event_sum': 'log_scan'`, endpoints per market chain + 1), `src/prices/config.ts` (`entriesFor`: `price_refs`
  array, plan decision 1)
- Test: `tests/ingest/adapters.eventSum.test.ts`, `tests/prices/config.test.ts` (one case)

**Interfaces:**
- Consumes: `planFlowDays` (T2); `decodeVotemarketClaim`, ABIs, `tokenMapper`, `validateEventSumParams` (T3);
  `rpcChainReader` (`src/ingest/poolscan/reader.ts`); `ctx.rpcFor`, `ctx.chainHourPrices`, `ctx.storedFlowDays`.
- Produces: `export const eventSumAdapters: AdapterDef[]` with one def `{ name: 'chain.event_sum', needsRpc: false,
  paramsDoc, validateParams: validateEventSumParams, run }`; `run` returns
  `{ kind: 'daily_series', points, detail, warnings? }` where each point is
  `{ day, value, slice: EventSumSlice }` and
  `type EventSumSlice = { markets: Record<string, { blocks: [string, string]; logs: number; counted: number }>; byRef: Record<string, { raw: string; usd: number; claims: number }>; excluded: Record<string, { reason: string; claims: number; usd: number; rawByToken: Record<string, string> }>; nonHolder: { account: string; claims: number; usd: number }[]; unpriced: Record<string, { raw: string; claims: number; known: boolean }>; feeUsd: number; overBudget: { contract: string; campaignId: string; epoch: string; grossRaw: string; rewardPerPeriod: string }[] }`
  (bigints as decimal strings). Warnings: `event_sum:token_unlisted:<chain>:<token>`,
  `event_sum:non_holder_claim:<account>`, `event_sum:over_budget:<campaignId>:<epoch>` (deduped per key with `days`, the
  pool `Warnings` pattern — move that class into `src/ingest/dayPlan.ts`'s sibling `src/ingest/warnings.ts` if shared).

Algorithm per day D (all markets must succeed or the day fails; failures collected per day, other days still written;
all days failing → throw):
1. Per market: skip if `D < since`; reader = `rpcChainReader(ctx.rpcFor(chain_id), chain_id)` (memo per run);
   `s = blockAt(D)`, `e = blockAt(D+1)`; `logs(contracts, TOPIC0, s, e − 1)` in `log_range` chunks (default
   `chainInfo(chain).maxLogRange`); decode each.
2. Exclusions: `account ∈ exclude_accounts` → `excluded` (USD where priced), not in value.
3. Join: `getCampaign` multicall at `e − 1` for campaign keys `(chain, contract, id)` not in the run memo; `rewardToken`
   → `tokenMapper.ethRef`.
4. G1 (when `holder_check`): distinct remaining accounts grouped by `epoch`; `blockAt_eth(epoch)`; one `balanceOfAt`
   multicall per epoch at the Ethereum reader's latest block; zero → `nonHolder` + warning, not in value.
5. Block hours: `getBlock` per distinct claim block (memo), hour = `floor(ts/3600)*3600*1000`.
6. Price: per priced ref, `ctx.chainHourPrices(ref, D 00:00Z, D+1 00:00Z)`; Σ `amount / 10^decimals × price[hour]`
   (decimals from the ref's `prices.yaml` entry); a missing hour → the day fails naming ref and hour.
7. G2: per (contract, campaignId, epoch) of the day, gross raw (amount + fee, all accounts) vs `getPeriodPerCampaign`
   `rewardPerPeriod` at `e − 1`; > 1.01× → `overBudget` + warning; value unchanged.

- [ ] **Step 1: Failing tests** (fake `rpcFor` serving the T1 fixtures; fake `chainHourPrices` returning constant per-ref
  prices from the README): `sums net claims of both Arbitrum days to the README values`;
  `excludes Convex and reports it` (excluded USD = README Convex figure; value excludes it); `fee is reported, not counted`;
  `same campaignId on two contracts joins its own token`; `boundary block belongs to the next day` (synthetic log at
  `blockAt(D+1)`); `zero-veCRV account is excluded and warned`; `over-budget claim warns and still counts`;
  `unknown token lists unlisted and warns; known_unpriced lists without a warning`; `missing price hour fails only its day`;
  `one market failing fails the day` (Base reader throws `no_rpc_url`); `decode failure fails the day`;
  `market since skips earlier days`; `explicit backfill lifts max_scan_days` (backfillDays 190, explicitBackfill → 190
  days planned); `routine run reads 3 revision days plus missing up to 7`. config: `entriesFor adds price_refs`.
- [ ] **Step 2:** Run `npx vitest run tests/ingest/adapters.eventSum.test.ts` → FAIL.
- [ ] **Step 3:** Implement; register; source type; `entriesFor`.
- [ ] **Step 4:** Run the new tests + `tests/prices tests/report/sourceTypes*` → PASS; full suite: only CRV-free files
  touched, other goldens unchanged; `npm run typecheck`.
- [ ] **Step 5: Commit** `feat(ingest): chain.event_sum over Votemarket v2 claims, hour-priced, guards G1/G2 (RET-370)`.

### Task 5: Ten Ethereum price refs — RET-371

**Files:**
- Modify: `prices.yaml` (ten entries from `.superpowers/sdd/r7-price-refs.md`, in the Ethereum block, with the file's
  comment style: what the primary/check are and the measured `valid_from`)
- Test: `tests/prices/config.test.ts` (or the existing prices.yaml load test)

**Interfaces:**
- Produces: refs `eip155:1/0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48` (USDC), `…/0xdac17f958d2ee523a2206206994597c13d831ec7`
  (USDT), `…/0x865377367054516e17014ccded1e7d814edc9ce4` (DOLA), `…/0x04acaf8d2865c0714f79da09645c13fd2888977f` (WFRAX),
  `…/0x01791f726b4103694969820be083196cc7c045ff` (YB), `…/0xdbdb4d16eda451d0503b854cf79d55697f90c8df` (ALCX),
  `…/0xb1c2db5d6ca03fce73dbd304d320bf76c55ae1b1` (USG), `…/0xcacd6fd266af91b8aed52accc382b4e165586e29` (frxUSD),
  `…/0x73968b9a57c6e53d41345fd57a6e6ae27d6cdb2f` (SDT), `…/0x2a8e1e676ec238d8a992307b495b45b3feaa5e86` (OUSD).

- [ ] **Step 1: Failing test** `prices.yaml has the ten R7 refs, each with a check and a valid_from` and
  `no other asset's entriesFor changes` (hash of entriesFor for each of the 12 other assets equals a pinned list taken at
  the base commit).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Add the entries exactly as measured in T1 (method kinds already in `METHOD_SHAPES`; if T1 said a new
  kind is needed, this task stops with NEEDS_CONTEXT).
- [ ] **Step 4:** Run → PASS; full prices tests; `npm run typecheck`.
- [ ] **Step 5: Commit** `feat(prices): ten Ethereum refs for CRV vote-incentive reward tokens (RET-371)`.

### Task 6: CRV config, income statement, no third-party host, re-pins — RET-372

**Files:**
- Modify: `assets/crv.yaml:145-154` (remove `vote_incentive_run_rate_usd` and its comment; add `flow_usd.vote_incentives`
  per spec §4.1 with `price_refs` = the ten refs + CRV/CVX/crvUSD refs, `known_unpriced` = the nine tail refs from
  `raw/c-pricing-and-code/summary.json`, Base `log_range` from T1, market `since` per plan decision 6), `:200`
  (below_line per spec §6), `:132-135` (comment: bribes now `flow_usd.vote_incentives`), coverage note text per spec §6/D4
  (dead markets with dates: v1 2025-03-28, Quest 2026-01-19, yBribe 2024-07-16, Votium-veCRV 2022-10-04, BribeV2 dust)
- Modify: `src/report/holderYield.ts:26` comment; `tools/sources-register/generate.ts` (drop the `llama.box` entry, add
  the Votemarket rpc rows); regenerate `docs/ops/sources-register.md`
- Delete: `tests/fixtures/crv/llama_box_bribes_stats.json` and its uses
- Modify tests: `tests/assets/crv.ingest.test.ts`, `tests/report/incomeStatement.test.ts`, `tests/assets/r1-third-party.test.ts`
  (header: R7 done; new case below), `tests/report/golden/v1-report-13.json`, `v2-report-13.json`,
  `tests/agent/golden/packs-13.json` (CRV entries only, `UPDATE_GOLDEN=1`)
- Leave: `tests/provenance/origin.test.ts` (generic llama.box locator classification stays)

**Interfaces:**
- Consumes: `chain.event_sum` (T4), refs (T5).

- [ ] **Step 1: Failing tests:** r1-third-party `no asset YAML source names a llama host` (walk every source and
  cross-check of all 13 YAMLs; `http_json` url host vs `THIRD_PARTY_HOST`; zero hits) and `no asset names
  vote_incentive_run_rate_usd`; crv.ingest `flow_usd.vote_incentives is chain.event_sum log_scan with the spec's markets`;
  incomeStatement `CRV below_line vote_incentives reads a flow metric with growth and no third_party flag` (fixture flow
  rows); `report yield crv provenance lists no third_party source`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Edit config and code; regenerate the register (`npx tsx tools/sources-register/generate.ts`).
- [ ] **Step 4:** Re-pin goldens with `UPDATE_GOLDEN=1` and check the diff touches CRV entries only
  (`git diff --stat tests/**/golden` and a jq diff of non-CRV keys = empty). Any non-CRV change → stop NEEDS_CONTEXT.
- [ ] **Step 5:** Full suite + typecheck → PASS (count = baseline + new tests − deleted llama tests).
- [ ] **Step 6: Commit** `feat(crv): vote incentives from Votemarket claims; llama.box removed (RET-372)`.

### Task 7: Release block, purge and backfill steps, proof tool — RET-373

**Files:**
- Modify: `docs/ops/deploy.md` (R7 release block: env checks `ORION_ARB_RPC_URL` / `ORION_BASE_RPC_URL` via
  `rpc-check.sh`; order: deploy → `job run-now backfill-prices --from <release−190d> --to <now> --refs <ten refs>` →
  `job run-now backfill crv --metric flow_usd.vote_incentives --backfill-days 190` →
  `data purge crv --metric vote_incentive_run_rate_usd --source-type third_party` (dry run with its export, then `--yes` on
  Mike's go; T7 confirms whether a metric no longer in the config needs `--source-type`) → `report
  yield crv`; rollback: previous release runs unchanged, the purge export restores the rows)
- Create: `tools/phase3-proof/r7_weekly.py` (reads `data show crv flow_usd.vote_incentives --json` slices; prints the
  weekly table 2026-06-18.. with net, excluded Convex, unpriced, fee, G1/G2 counts; compares to the scoping's
  `raw/a-votemarket/weekly_26w.json` columns (DEV-ONLY) and the priced share for the §5.3 gate)
- Test: `tools/phase3-proof/test_r7_weekly.py` (one fixture slice set → expected table)

- [ ] **Step 1:** Failing python test → FAIL. **Step 2:** implement → PASS. **Step 3:** deploy.md block.
- [ ] **Step 4: Commit** `docs(deploy): R7 release block; tools(r7): weekly proof table (RET-373)`.

### Task 8: Proof on a prod copy, stage, prod (controller) — RET-374

- [ ] **Step 1:** Read-only prod copy (the R4-R6 proof harness): run the branch; flatdiff the 12 other assets
  (byte-identical); CRV before/after `report yield crv`.
- [ ] **Step 2:** Backfill 190 days on the copy; `r7_weekly.py` table; gate: priced share ≥ 90% (spec §5.3), weekly net
  minus Convex within ±5% of the scoping week or explained; every G1 exclusion listed.
- [ ] **Step 3:** Whole-branch review (fresh reviewer, most capable model); fix rounds.
- [ ] **Step 4:** Report to Mike in RET-23 with the table and the CRV before/after; on his go: merge to main, push over
  HTTPS, release, stage (env check, backfills, one nightly soak: duration, RPC errors, call count), then prod on his go
  with the purge as its own approval.

## Self-review notes

- Spec coverage: §4.1 → T3/T6; §4.2 → T4; §4.3-4.5 → T4; §4.6 → T4/T6; §4.7 → plan decision 2 (re-estimated); §5.1 → T1/T5;
  §5.2 → T6; §5.3 → T7/T8; §5.4 → T7 release order; §6 → T6; §7 → T7/T8; §8.1-8.4 → T2-T8; §1 no-host test → T6.
- Types: `EventSumParams`, `VotemarketClaim`, `TokenMapper`, `EventSumSlice`, `DayPlan` are defined once (T2-T4) and only
  consumed after.
- Proportion: plan ≈ spec length; no function bodies beyond the per-day algorithm, which the tests alone would not fix.
