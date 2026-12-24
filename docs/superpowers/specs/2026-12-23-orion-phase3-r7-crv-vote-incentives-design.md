# Orion Phase 3 R7: CRV vote incentives on chain (`chain.event_sum` over Votemarket claims) — design

Linear: RET-23

Status: approved by Mike 2026-12-23 (D1-D5 "Go"; spec incl. J1-J6 approved). Branch `ret-23-crv-vote-incentives`.
Plan: `docs/superpowers/plans/2026-12-23-orion-phase3-r7-crv-vote-incentives.md`.

Parent: Phase 3 spec `2026-11-09-orion-phase3-third-party-removal-design.md` §3.3 (`event_sum`), §4 (CRV), §5 (R7), D7 A.
This document **narrows §4's CRV line**: "Votemarket v1/v2 and the others the scoping finds" turns out to be one live
market (Votemarket v2, Arbitrum + Base). Every other veCRV market is dead or pays someone else (§2 M3), so the curated
list is that one market and its coverage note names the dead ones.

Scoping (2026-12-23 UTC, read-only; own RPC; llama.box / coins.llama.fi / Stake DAO docs DEV-ONLY) is in
`~/.hermes/profiles/raymond/workspace/orion/phase3-r7-scoping/`: `BRIEF.md`, `a-votemarket.md`, `b-other-markets.md`,
`c-pricing-and-code.md`, `synthesis.md`, raw probes under `raw/` (`raw/d-convex/` = the controller's Convex routing probe).

## 1. Goal

Replace CRV's below-the-line `vote_incentives` run rate (`vote_incentive_run_rate_usd` = llama.box
`claimsLast180Days.veCRVTotalClaimed` × 365/180, plus its 30-day llama.box cross-check) with a daily on-chain flow,
`flow_usd.vote_incentives`: the incentives veCRV voters actually claimed on Votemarket, net of the platform fee, less
Convex's share (which reaches CVX lockers, not CRV holders), priced on Orion's own hourly chain prices. After R7 no
asset reads a third-party host, and no published figure is third-party.

Success:
- CRV's `below_line.vote_incentives` reads `metric: flow_usd.vote_incentives` (source type `log_scan`), annualized over the
  91-day window with growth, like `vecrv_fees`; `report yield crv` lists no `third_party` source or flag.
- 190 days of history are backfilled on release, so the 91-day window and its prior window are full on day one.
- The 77 llama.box rows are deleted; `assets/` names no llama host (a test pins it).
- The priced share of the 182-day claims is at least 90% (release gate, §5.3).
- The 12 other assets are byte-identical on a read-only prod copy (flatdiff).

## 2. Measured facts (scoping, 2026-12-23)

USD in this section is DEV-ONLY (coins.llama.fi); token amounts and counts are MEASURED on chain unless marked CLAIMED.

| # | fact | figure |
|---|---|---|
| M1 | Prod line today (`report yield crv`, day 2026-12-22) | below_line vote_incentives **$6,174,728/yr** (`third_party:llama.box`); CRV gross holder flow $13,086,434 = vecrv_fees $6,911,706 + vote incentives. The ticket's "7.48 of 12.65" is stale. `vote_incentive_run_rate_usd`: 77 rows, 2026-10-08..2026-12-23, $8.69M → $6.17M. |
| M2 | What llama.box measures | Its own disclaimer: "incentives ADDED (committed on Votemarket / Votium), not claimed". Rebuilt on chain it is the per-epoch scheduled budget of active campaigns at a later spot price (epoch 2026-12-17: ours $130,409 vs llama $130,909; 24 earlier epochs −2.4%). |
| M3 | Markets paying veCRV voters | **Votemarket v2 "Curve" `0x8c2c5A295450DDFf4CB360cA73FCCC12243D14D9`** on Arbitrum (42161, ~99%) and Base (8453, ~1%; no new campaign after 2026-07-20) carries every dollar in 2026-06-18..12-17. Old v2 `0x5e5C922a5Eeab508486eB906ebE7bDFFB05D81e5` (Arbitrum) paid a ~$4.5k claim tail. Dead: Votemarket v1 Ethereum `0x0000000895cB182E6f983eb4D8b4E0Aa0B31Ae4c` / `0x000000073D065Fc33a3050C2d0E19C393a5699ba` (`isKilled`, last campaign 2024-11-25, last claim 2025-03-28); Paladin Quest veCRV boards (last add 2026-01-19, balances swept back 2026-12-19); yBribe `0x03dFdBcD4056E2F92251c7B07423E1a33a7D3F6d` (last add 2024-07-16); bribe.crv.finance BribeV2 (dust); Votium's veCRV market (last add 2022-10-04). Not veCRV: Votium vlCVX, Hidden Hand, Merkl, Warden. Same `0x8c2c` address deployed with 0 campaigns on Optimism and Polygon. |
| M4 | Gauges | All 293 gauges of the 2,538 v2 campaigns are registered on the Curve GaugeController `0x2F50D538606Fa9EDD2B11E2446BEb18C9D5846bB` (L2 and Fraxtal campaigns vote on Ethereum root gauges). |
| M5 | `Claim` event | `Claim(uint256 indexed campaignId, address indexed account, uint256 amount, uint256 fee, uint256 epoch)`, topic0 `0x318e0a24a7fc05b12e358902d9d58475434a01768f87a4319fb35dc5b533e986`. `account` = the Ethereum veCRV voter; `amount` = net to the voter; `fee` = 4% (1.5% for one manager, 55 of 11,858 claims). **No token field**: the reward token comes from `getCampaign(campaignId)` (selector `0x5598f8cc`; 4th field `rewardToken`), fixed for a campaign's life. |
| M6 | 26 weeks 2026-06-18..12-17 | allocated $3.474M; **claimed net $3,250,239** + fee $134,857; added $3.429M; refunds $67k to managers, $74k swept to Stake DAO, $61k to hooks. 94.7% of USD is claimed in the epoch's own week. Weekly net claims $87k-$162k. |
| M7 | Who claims (26 w, net) | Convex VoterProxy `0x989AEb4d175e16225E39E87d0D97A3360524AD80` **$1,042,219 (32.1%)**; Stake DAO locker `0x52f541764E6e90eeBc5c21Ff570De0e2D63766B6` 24.3%; Yearn yCRV voter `0xF147b8125d2ef93FB6965Db97D6746952a133934` 20.8%; 231 others 22.8%. The three are `isProtected` and paid to `recipients(account)`. |
| M8 | Convex's share leaves CRV holders | Convex's L2 recipient `0x0000000095310137125f82f37FBe5D2F99279947`: over the last 6M Arbitrum blocks (to 536,050,334) 94 inflows, all from `0x8c2c`; 20 outflows, all to `0x0000000014814b037cF4a091FE00cbA2DeFc6115` (Stake DAO's distribution recipient, 1,795 B code) (MEASURED, `raw/d-convex/`). Stake DAO pays Convex's share to vlCVX voters/delegators (CLAIMED: Votemarket v2 whitepaper §4.2; `stake-dao/bounties-report` vlCVX README). |
| M9 | Wrapper lockers | Stake DAO's and Yearn's shares reach sdCRV / yCRV holders (CRV-derived holders) and are already on those assets' own statements (sdCRV `flow_usd.bribes`, yCRV `flow_usd.fees`). They stay on CRV's line; no cross-asset sum may add them twice. |
| M10 | Tokens | 22 reward tokens. On Arbitrum ~98% are LaPoste wrappers (`pUSDC`, `pDOLA`, `pCRV`, …), each mapped 1:1 to its Ethereum token by TokenFactory `0x96006425Da428E45c282008b00004a00002B345e` `nativeTokens(address)` (selector `0xc86726f6`). Natives: Arbitrum USDC `0xaf88d065e77c8cc2239327c5edb3a432268e5831`, Arbitrum CRV `0x11cdb42b0eb46d95f990bedd4695a6e3fa034978` (`l1Address()` = CRV), Base USDC `0x833589fcd6edb6e08f4c7c32d4f71b54bda02913`, Base frxUSD `0xe5020a6d073a794b6e7f05678707de47986fb0b6`. |
| M11 | Token mix (180 d committed, $3,315,152) | USDC 32.2%, DOLA 22.8%, CRV 15.6%, WFRAX 7.5%, YB 6.2%, ALCX 3.1%, USG 2.8%, evaUSDT 1.6%, frxUSD 1.4%, SDT 1.3%, OUSD 1.0%, 11 others 4.4%. **CRV, CVX, crvUSD, USDC, USDT, DOLA, WFRAX, YB, ALCX, USG, frxUSD, SDT, OUSD = 95.05%.** |
| M12 | Ethereum side | The Ethereum CampaignRemoteManager events index the whole payload struct (topic = hash, no amounts) and the money is the same money bridged: never read Ethereum for amounts (double count). |
| M13 | Incident | Stake DAO oracle exploit 2026-03-12 (CLAIMED, Stake DAO disclosure): fabricated L1 block data, ~$175k claimed from 54 campaigns on `0x8c2c`. Outside the window, but a claim-based measure would count it as paid. |
| M14 | RPC | Arbitrum `Claim` logs: ≥1M-block spans work on Alchemy (26 weeks in 16 calls). Base: Orion's `chains.ts` caps Base at 2,000 blocks; Alchemy served wide spans in scoping (per-market `log_range`, AERO precedent `assets/aero.yaml:189`). `ORION_ARB_RPC_URL` is set wherever AERO runs (aero scans 42161); the uranus dev `.env` lacks it (the same key works on `arb-mainnet`). |

## 3. Decisions (Mike, RET-23 thread, 2026-12-23: "Go" on all recommendations)

| # | question | decision |
|---|---|---|
| D1 | what counts as paid | **Claims**: Σ `Claim.amount` (net of fee) on the claim's UTC day. The epoch budget is a guard and cross-check only (§4.5). |
| D2 | Convex's share | **Net it out**: claims whose `account` is Convex's VoterProxy are excluded and reported in the row detail. |
| D3 | pricing | **Curated `prices.yaml` refs** for the top tokens (§5); unpriced tokens skipped and listed, never imputed. |
| D4 | dead markets | **No watch**; the coverage note names each dead market and its last-activity date (M3). |
| D5 | history | **Backfill 190 days** of claims on release; **delete the 77 llama.box rows**; remove both llama.box reads from `crv.yaml`. |

## 4. The metric: `flow_usd.vote_incentives` via `chain.event_sum`

### 4.1 Config (`assets/crv.yaml`)

```yaml
  # Votemarket incentives veCRV voters claimed, net of the platform fee, less Convex's share (paid on to vlCVX), on each
  # claim's UTC day at the claim hour's chain price. Coverage: Votemarket v2 Curve on Arbitrum + Base (every live market
  # paying veCRV voters, scoping 2026-12-23); v1 Ethereum, Quest, yBribe, BribeV2 and Votium-veCRV are dead (dates in the
  # coverage note); Votium vlCVX pays CVX lockers and is out of scope.
  flow_usd.vote_incentives:
    type: flow
    unit: usd
    cadence: daily
    staleness_days: 10
    source:
      type: adapter
      name: chain.event_sum
      params:
        event: votemarket_v2_claim
        markets:
          - { id: votemarket_v2_curve_arb, chain_id: 42161, contracts: ["0x8c2c5A295450DDFf4CB360cA73FCCC12243D14D9", "0x5e5C922a5Eeab508486eB906ebE7bDFFB05D81e5"], log_range: 1000000 }
          - { id: votemarket_v2_curve_base, chain_id: 8453, contracts: ["0x8c2c5A295450DDFf4CB360cA73FCCC12243D14D9"], log_range: <measured in the plan> }
        exclude_accounts:
          - { account: "0x989AEb4d175e16225E39E87d0D97A3360524AD80", reason: "Convex VoterProxy: its share is paid on to vlCVX (CVX lockers)" }
        token_map:
          laposte_factory: "0x96006425Da428E45c282008b00004a00002B345e"   # same address on both chains
          static:   # natives the factory does not know -> their Ethereum token
            "eip155:42161/0xaf88d065e77c8cc2239327c5edb3a432268e5831": "eip155:1/0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
            "eip155:42161/0x11cdb42b0eb46d95f990bedd4695a6e3fa034978": "eip155:1/0xd533a949740bb3306d119cc777fa900ba034cd52"
            "eip155:8453/0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": "eip155:1/0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
            "eip155:8453/0xe5020a6d073a794b6e7f05678707de47986fb0b6": "eip155:1/0xcacd6fd266af91b8aed52accc382b4e165586e29"
        known_unpriced: [ <the 9 tail tokens' Ethereum refs, §5.2> ]
        holder_check: { chain_id: 1, voting_escrow: "0x5f3b5DfEb7B28CDbD7FAba78963EE202a494e2A2" }
```

`event` names a decoder built into the adapter (`votemarket_v2_claim`: topic0, the indexed `campaignId`/`account`, the
data words `amount`, `fee`, `epoch`, and the `getCampaign` token join). The adapter is generic over markets, contracts
and chains, not over arbitrary ABIs: a new event kind is a new named decoder with its own tests. Unknown params keys
are refused at config load; `paramsDoc` documents every key.

### 4.2 Per chain-day read

For each market and planned UTC day D (day planning shared with `pool.ts`: the 3 revision days, missing stored days,
`max_scan_days`, explicit `ctx.backfillDays`; extracted into one helper, `pool.ts` behaviour unchanged):
1. Day blocks on the market's chain (Orion's block-at-time), `[first block ≥ D 00:00Z, first block ≥ D+1 00:00Z)`.
2. `getLogs({ address: contracts, topic0: Claim })` in `log_range` chunks (the transport's halving on range errors
   applies).
3. Each log: decode; `account` in `exclude_accounts` → excluded bucket (kept in detail); block timestamp → hour H.
4. Token join: `getCampaign(campaignId)` on the claim's contract for each campaign id not yet in the run memo (one
   multicall per chain-day). Map the token to its Ethereum ref: `static` first, then LaPoste `nativeTokens` (memoized per
   run; a zero answer for a non-static token = unmapped → the claim is unpriced and listed).
5. Holder check (§4.5 G1).
6. Sum raw `amount` per (Ethereum ref, hour) → `hourlyAmounts`, priced exactly like `transfer_flow`: each hour × that
   hour's stored chain price of the ref (the price writer ensures the hours first; a priced ref missing an hour fails the
   day, as today).
7. Row: one `flow_usd.vote_incentives` value for D = Σ over markets of priced USD; no `flow_tokens` row (multi-token).

### 4.3 Row detail (stored, shown by `data show`)

Per market: block range, logs read, claims counted; per Ethereum ref: raw amount, USD, claim count; `excluded` (per
account: raw per token, USD where priced, claim count); `unpriced` (per token: raw amount, claim count, `known` or
`unlisted`); `fee` total (USD where priced, reported, not counted); guards (§4.5) with their counts.

### 4.4 Warnings (the ingest warning path, deduped per key and day)

- `event_sum:token_unlisted:<chain>:<token>`: a reward token that is neither a priced ref nor `known_unpriced`. The day
  is still written (skipped, never imputed). This is the prompt to curate a new ref.
- `event_sum:non_holder_claim:<account>` (G1), `event_sum:over_budget:<campaignId>:<epoch>` (G2).

### 4.5 Guards (against an exploit counted as "paid", M13)

- **G1 holder check (excludes).** For each distinct claiming `account` and claim `epoch`, `balanceOf(account)` on veCRV
  `0x5f3b5DfEb7B28CDbD7FAba78963EE202a494e2A2` at the Ethereum block at the epoch start (archive `eth_call`, one
  multicall per epoch per day). An account with 0 veCRV at its epoch cannot have voted: its claims are excluded (detail
  `non_holder`) and warned. Protected lockers pass (they hold veCRV).
- **G2 budget check (warns).** Per (contract, campaignId, epoch) with a claim that day: `getPeriodPerCampaign(id, epoch)`
  `rewardPerPeriod` vs that campaign-epoch's gross claims summed over the stored detail of its days plus this day; above
  by more than 1% → `over_budget` warning. Counted as claimed (the budget can roll leftovers forward), surfaced for review.

### 4.6 Source type and register

`ADAPTER_SOURCE_TYPES['chain.event_sum'] = 'log_scan'` (a curated contract list with stated coverage);
`ADAPTER_ENDPOINTS` gets one rpc endpoint per market chain plus Ethereum (prices, holder check);
`docs/ops/sources-register.md` regenerated.

### 4.7 Cost

Per chain-day: Arbitrum 1-2 `getLogs` + 1 multicall (`getCampaign`) + ≤1 (`nativeTokens`) + day blocks; Base the same at
its `log_range`; Ethereum 1-2 multicalls (G1) + 1-2 (G2 on the claim chain). About **10-15 requests per day**, ~40 per
nightly (3 revision days), ~2-3k for the 190-day backfill. Prices: §5.

## 5. Pricing

### 5.1 New `prices.yaml` refs (Ethereum, read by the hourly writer)

Ten new refs, one primary and one check each, chosen and measured in the plan under the existing rules (each method's
`valid_from` measured; tolerance and `consecutive` per ref): **USDC** (Chainlink USDC/USD `0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6`),
**USDT** (Chainlink USDT/USD `0x3E7d1eAB13ad0104d2750B8863b489D65364e32D`), **DOLA** (Chainlink DOLA/USD
`0xE33592594f72Cc7ec8a05788be8E8455746C3a32`, check a Curve DOLA pool), **WFRAX** (Fraxswap WFRAX/frxUSD
`0x0fe046a9027d8ce9a909f0c93ea2ddcfd8090f87` × frxUSD, if its v2 cumulatives verify; else a Curve route), **YB** (Curve
YB/crvUSD `0xec977f46467a3021785cff88894886e617abd65b` `price_oracle` × crvUSD), **ALCX** (Sushi ALCX/WETH
`0xc3f279090a47e80990fe3a9c30d24cb117ef91a8` TWAP × ETH/USD, check Curve ALCX/FRAXBP), **USG** (Curve USG/USDC
`0x97ba10115da528c113462ede9c20d7adc806d93f` oracle × USDC), **frxUSD** (Chainlink frxUSD/USD
`0x9B4a96210bc8D9D55b1908B465D8B0de68B7fF83`), **SDT** (Curve SDT/WETH `0xa19bf6fbf05624282cb6ed498f4761f22e084edd`
oracle × ETH), **OUSD** (Chainlink OUSD/USD `0xaf0311CCc42d22D2624fEC8024119cb71bBc7418`, check Curve OUSD/USDC). CRV, CVX
and crvUSD already exist. Addresses are the scoping's (`raw/c-pricing-and-code/summary.json`); each is re-verified on chain
in the plan. A method kind prices.yaml lacks (e.g. Fraxswap) is a new method only if the plan's measurement needs it.

These refs become part of CRV's config hash (`entriesFor`: the tokens the asset's flows price). Other assets' hashes
do not move.

### 5.2 Known unpriced tail

evaUSDT, evaUSDC, avUSD, RSUP, CJPY, OGN, OETH, USD3, FXN (Ethereum refs pinned in the plan): 4.95% of the 180-day committed
USD (M11). Their claims are skipped and listed (§4.3), never imputed. Any other token warns `token_unlisted`.

### 5.3 Coverage gate

A nightly row cannot value what it cannot price, so the 90% floor is a **release gate**, not a nightly failure: the
proof (§8.3) values the 182-day claims of every token with the scoping's DEV-ONLY prices and requires the priced share
≥ 90%; below that the release stops. The coverage note on the line states the measured share.

### 5.4 Price history

The price backfill writes each new ref's hours from `max(valid_from, release − 190 d)`; the claims backfill runs after
it. A ref whose `valid_from` is later than the backfill start leaves its token unpriced (listed) on earlier days.

## 6. Income statement and report (`assets/crv.yaml`, `src/report/*`)

- `below_line`: `{ id: vote_incentives, metric: flow_usd.vote_incentives, to: holders, bucket: cash, haircut: 0.03,
  recipient_base: locked, capture_rule: programmatic, note: "Votemarket incentives claimed by veCRV voters, net of fee,
  Convex's share excluded (on chain)" }` (the AERO shape; no schema change).
- Metric `vote_incentive_run_rate_usd` and its cross-check are removed from `crv.yaml`. The `run_rate` code path stays
  (generic, no user); the `holderYield.ts` header note about a run-rate line no longer fires for CRV.
- The line gains growth and `priceBasis` hourly; provenance `log_scan:eip155:42161` + `log_scan:eip155:8453`.
- `recipient_base: locked` still counts Convex's 420.8M veCRV in the per-locked-token yield although its share is excluded;
  kept as is (conservative; see §10 J3).
- Expected effect at today's scoping figures (DEV-ONLY): the line $6.17M → **~$4.43M/yr** ((3,250,239 − 1,042,219) × 365/182);
  CRV gross holder flow $13.09M → ~$11.34M; market cap / holder flow 16.6× → ~19.1×. The proof re-measures these.

## 7. History

1. **Purge** (release-block step, Mike's approval): `vote_incentive_run_rate_usd` for `crv`, all rows (77 on prod at
   scoping; re-counted in the plan for both envs), via `data purge` with an export.
2. **Price backfill** for the ten new refs (§5.4).
3. **Claims backfill**: `job run-now backfill crv --metric flow_usd.vote_incentives --backfill-days 190`, outside the
   nightly windows.

## 8. Code, tests, proof, rollout

### 8.1 Code

- `RawLogQuery` gains nothing new: the `Claim` filter is address + topic0 (indexed fields decoded from topics).
- New `src/ingest/adapters/eventSum.ts` (`chain.event_sum`, params schema, the `votemarket_v2_claim` decoder, the read in
  §4.2, detail, warnings, guards) and `src/ingest/eventsum/tokenMap.ts` (static + LaPoste map, run memo).
- Day planning extracted from `pool.ts` into a shared helper (no behaviour change; pool tests unchanged).
- `prices.yaml`: ten refs (§5.1), plus any new method kind the plan proves necessary.
- `assets/crv.yaml`: §4.1, §6; `src/report/sourceTypes.ts`, endpoints, sources register.
- A test that no `assets/*.yaml` source names a host matching `THIRD_PARTY_HOST`.

### 8.2 Tests (fixtures captured from real reads in the plan, committed, no network)

Claim decode (topics + data); multi-contract and multi-chain sums; `exclude_accounts` (excluded, in detail, not in value);
token join via `getCampaign` and both maps (static, LaPoste, unmapped → unpriced); unpriced known vs unlisted (warning);
hourly pricing incl. a missing price hour failing the day; G1 (a zero-veCRV account excluded and warned; a locker
passes); G2 (over budget warns, still counted); day boundaries (a claim at 23:59:59Z and 00:00:00Z); log-range halving;
revision supersede; backfill planning; params refused (unknown key, bad address, empty markets); `crv.ingest.test.ts` and
the CRV golden re-pinned; the no-third-party-host test; other assets' goldens untouched (an implementer that would re-pin
another asset stops with NEEDS_CONTEXT).

### 8.3 Proof (controller, in the plan; read-only prod copy)

- flatdiff: the 12 other assets byte-identical.
- CRV before/after `report yield crv`, both windows.
- Weekly table 2026-06-18..release: the line's weekly sums vs the scoping's M6 claimed-net column minus Convex (DEV-ONLY
  prices), gap explained per week or flagged; the excluded Convex amount vs M7.
- Coverage gate (§5.3) and G1/G2 counts over the 190 days (any non-holder exclusion is listed with tx hashes).

### 8.4 Rollout

Confirm `ORION_ARB_RPC_URL` and `ORION_BASE_RPC_URL` on the stage and prod env files with `rpc-check.sh` (no secrets
printed). Stage: price backfill, claims backfill, one nightly soak (duration and RPC errors). Prod on Mike's go; the purge
(§7.1) and both backfills are release-block steps that need his approval.

## 9. Risks

- **Claim latency:** voters claim within the epoch's week for 94.7% of USD; the rest trickles over the 24-week claim
  window, so the newest week reads slightly low and later days carry late claims. No revision beyond the 3 days is needed:
  late claims are new events on their own day.
- **Locker recipients change** (governance `recipients()`): excluded accounts are keyed on `Claim.account` (the Ethereum
  voter), not the L2 recipient, so a recipient rotation does not move the exclusion.
- **New Votemarket deployment** (a v3, or campaigns on OP/Polygon): missed until curated. Mitigation is the coverage note
  and the review cycle; D4 declined a watch.
- **Oracle exploits:** G1 catches non-holders; an exploit that inflates a real holder's votes is caught only by G2's
  warning.
- **Price refs:** ten more refs read every hour (≈10-20 calls/hour more on Ethereum); a broken ref fails CRV's line day
  (as every priced flow does).
- **Value change:** the line falls ~28% (Convex excluded); the change is the definition, not a measurement error, and the
  release note says so.

## 10. Judgement calls made writing this spec (for review)

- **J1** The 90% priced floor (D3) is a release gate, not a nightly failure (§5.3): a nightly row cannot value tokens it
  cannot price. Nightly, an unknown token warns.
- **J2** Exploit guards: G1 (zero-veCRV claimer excluded) and G2 (over-budget warns) added for M13; not in D1-D5.
- **J3** `recipient_base: locked` keeps Convex's veCRV in the yield base although its share is excluded (conservative).
- **J4** No `flow_tokens` row (the line is multi-token); the token breakdown lives in the row detail.
- **J5** The adapter is generic over markets/contracts/chains with built-in named decoders, not a free-form ABI.
- **J6** The fee (4%) is not counted and is reported in the detail.

## 11. Amendments made during the build (controller rulings, 2026-12-24)

These override the sections named.

- **A1 (§5.1) Three price sources.** OUSD's primary is the Curve frxUSD/OUSD EMA × frxUSD, checked by `get_dy` on the
  OUSD/USDC pool: the Chainlink OUSD/USD feed has no data before 2026-10-01. WFRAX's check is the Chainlink FXS/USD feed
  (its predecessor, about 1:1): no WFRAX feed exists. ALCX has only a 0.5-10 USDC `bound` (`no_independent_check`). All ten
  refs are valid from 2026-06-17.
- **A2 (§4.1) Config.** Three markets, not two: the old Arbitrum contract is its own market, since `since` is per market.
  `price_refs` lists the 13 priced refs. `known_unpriced` has ten tokens: §5.2's nine plus SPELL.
- **A3 (§4.2, §5.4) Missing prices and dead reads.** A priced ref without a price row for a claim's hour fails the day,
  also before its `valid_from` and for excluded claims. A scanned contract that does not answer `campaignCount()` fails the
  day, so a broken read is never stored as 0.
- **A4 (§4.3) Row detail.** The breakdown is stored in the row's `coverage`. `data show` does not print it (read it over
  `sql-ro`), and it is refreshed only when the day's value changes.
- **A5 (§4.4) A fourth warning,** `event_sum:day_failed`, lists every failed day with its reason. Resolve it, never ack it.
- **A6 (§4.5) G2 is per day** (the plan's decision 3): it compares one day's gross claims with the period's reward.
- **A7 (§4.7) Cost.** About 60 `getBlock` calls a day on Arbitrum. Base takes about 216 `getLogs` for a day since
  2026-11-05 (0.2 s blocks) and about 22 for an older one: the transport's 2,000-block cap applies whatever `log_range`
  says. Estimates; to be measured on stage.
- **A8 (§6) Labels.** `priceBasis` is `onchain_usd`, not hourly (no token columns, J4). Provenance reads
  `log_scan:chain.event_sum`, not one label per chain; the line's note names the chains.
- **A9 (§6, §7) Release order.** CRV's holder flow is blank, never fees only, until 91 consecutive days are stored. The
  full report is published with the nightly report, so both backfills must finish between a deploy and the next nightly.
