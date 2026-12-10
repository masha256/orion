# Orion Phase 3 R6: PUMP revenue first-party (Solana fee accounts) — design

Linear: RET-22

Status: approved by Mike 2026-12-06 (all four sections; R6-H = backfill each line to its reach, capped 2026-10-17). Built on ret-22-pump-revenue (T1-T9; T8's income-statement questions open with Mike); proof and rollout pending (T10). Plan: `docs/superpowers/plans/2026-12-06-orion-phase3-r6-pump-revenue.md`.

Parent: Phase 3 spec `2026-11-09-orion-phase3-third-party-removal-design.md` §4 (PUMP), §5 (R6). This document
**supersedes §4's PUMP line**: the fee recipients are swept every few minutes, so "single-address `balance_delta` reads of
the fee accounts" measure nothing. Revenue is read at the points the fees drain to (vault counters, claim events, daily
sweeps), one line per product, and the scope grows from "bonding curve + PumpSwap" to five measured lines.

Scoping (2026-12-06 UTC, read-only; own Solana RPC only, never a pump.fun host; DefiLlama/Dune/GitHub IDLs as DEV-REF
only) in `~/.hermes/profiles/raymond/workspace/orion/phase3-r6-scoping/` (`BRIEF.md`, `a-bonding-curve.md`,
`b-pumpswap.md`, `c-composition-pricing-burns.md`, `d-uncovered-fees.md`, `synthesis.md`, raw probes under `raw/`).

## 1. Goal

Replace PUMP's DefiLlama revenue (`flow_usd.llama_revenue` = `dailyRevenue`, slug `pump`) and the DefiLlama history inside
the burn adapter (`history: dailyHoldersRevenue`) with Orion's own reads of Solana. After R6 no live Orion code reads
DefiLlama for PUMP.

Success:
- PUMP's revenue is five measured on-chain lines (§4), priced by Orion's own SOL/USD ref (§5); what can't be read is
  listed `not_measured` with a coverage note.
- The burn line no longer has a DefiLlama path; its pre-supply-reading rows are deleted.
- The Solana historic price read no longer drops an hour when non-swap transactions crowd the quote vault (the PUMP
  2026-11-30T06:00 hole), and that hole is refilled.
- The 12 other assets are byte-identical on a read-only prod copy (flatdiff).

## 2. Measured facts (scoping, 2026-12-06)

| # | fact | figure |
|---|---|---|
| M1 | Rows to delete (prod, pump) | `flow_usd.llama_revenue` 552 (420 live), 2025-10-12..2026-12-05; `flow_usd.buyback` + `flow_tokens.buyback` DefiLlama-filled days 2025-10-20..2026-10-17 (363 USD rows, labelled `contract_state`). The ticket's "502" is stale; counts re-pinned in the plan. |
| M2 | Curve fee split | pump Global `4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf` (IDL decode, 1,104 bytes): FeeConfig `8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt` one tier, protocol 95 bps / creator 30 bps; `buyback_basis_points` 5000: half to 8 BuybackVaults at trade time, half to 8 protocol fee recipients (PFRs). |
| M3 | BuybackVault counters | each vault (owner fee program `pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ`, 208 bytes) has `total_claimed` (lamports swept out, lifetime). Δ Σ(total_claimed + lamports) = buyback-half inflow; matched Σ SweepBuyback amounts exactly (8/8 vaults, 150 sweeps). Controller re-read 17:06Z: +89.6 SOL in 49 min. |
| M4 | Curve protocol fee (both halves, exact tx scan) | 12-03 7,410.47 SOL; 12-04 7,210.08; 12-05 6,839.18. Counter × 2 vs exact: −0.07% / −0.08% / +0.08%. |
| M5 | PumpSwap protocol fee | GlobalConfig `ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw` + FeeConfig `5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx` (tiered by pool mcap); half to the same 8 PFRs' WSOL/USDC ATAs, claimed every ~5 min by `C1oVomP6h1TbAyP9KETVFFhgVYXw2KrUsnLvwDQSC5r9` (`ClaimProtocolFees`, event per recipient+mint; undocumented layout, decoded from 3 txs). Scan of C1oVom's WSOL ATA `AKJRXDtaWtuc55tYUELTh7855GLUuWPG234AfkojYKBk` catches every WSOL and USDC claim (89/89). × 2 = $230.0k / $194.3k / $174.3k (12-03/04/05). Depth: 2026-11-25 21:10Z. |
| M6 | Mayhem fees | one `SweepFees` tx at exactly 00:00:00Z drains the 8 reserved recipients (Global `reserved_fee_recipients`, `GesfTA3X2arioaHp8bbKdjG9vJtskViWACZoYvxp4twS` + 7) and their WSOL ATAs into `Gygj9QQby4j2jryqyqBHvLP7ctv2SaANgh4sCb69BUpA` (the Mayhem agent's trading wallet) = the previous UTC day's fees. 12-03 723.69 SOL (controller re-read tx `5mWpRNm1…`), 12-04 895.67, 12-05 758.68 (≈ $42.7k). Same sweep seen 10-15, 11-01, 11-20. |
| M7 | Terminal fees | `J5XGHmzrRmnYWbmw45DbYkdZAU2bwERFZ11qCDXPvFB5` sweeps 50/50 to treasury `GKFwoagcyRMbgTurc11uSkzrh79AgrL72bF6M7JJaMvu` and buyback `78hoB7emUo7zF5kdNf9TFxzpLRKCy8Jgft5cu69Byuax`, tops up cashback `DoAsxPQgiyAxyaJNvpAAUb2ups6rbJRdYrCPyWxwRxBb`. Rev = ΔJ5XGH + ΔDoAsx + Σ sweeps: 12-04 352.98 SOL, 12-05 443.69 SOL ≈ $25.0k (DefiLlama −27% both days, open). |
| M8 | App fee (web + mobile, 0.45%) | `KfHbT5Jrr5SV3CDkQVCLiSNWyVv5DmuVaCzbAHrzMFQ` (~1.1M tx/day) swaps to USDC and sends it every ~5.5 min to `4iWr1Pc2cjnPxTUwbfSUZRGX9ffMAZwqpWyorfca2faN` (USDC ATA of the rewards wallet `BNrYN…`); keep only KfHbT5-signed inflows (drops a 5M treasury top-up and ~$1.0M/day reward payouts). 12-05 $169,612.78 (400 sweeps), ~4.2k getTransaction/day. KfHbT5 is the fee wallet since 2026-10-19. |
| M9 | Coverage vs DefiLlama parent (DEV-REF) | curve + PumpSwap 61-70%; + Mayhem + Terminal 68.5% (12-05) / 78.5% (12-04); + app fee **87.0%** (12-05: $796.6k vs $915.1k). Residual ~$118k/day: USDC/other-quote curve fees, DefiLlama double-counting Mayhem's GesfTA share (~$7k), Terminal gap (~$9k). |
| M10 | Not measurable / immaterial | creator fees (per-creator vaults; creator rate 30-100 bps, creator-set), LP fees (thousands of pool reserves; PumpSwap tiers per pool), USDC/other-quote curves (vault `total_claimed_token2` sums every non-WSOL mint in raw units), graduation (~$0.4k/day), Perps (~$0). Sampling (100 random blocks) failed exact checks: Mayhem 4.5× high, app fee 2.5× low. |
| M11 | Burn side | burn wallets `99mRw3…`/`9jHrTC…` (pump.yaml `burn_wallet_a/b`) last signed 2026-11-06/05; burns now from `2ifjKjqtETDeHXKsrRxeKWUuwUtXxNS4HepT6eftj6Qz` (pump.fun + PumpSwap) and `78hoB…` (Terminal). Supply-drop method unaffected (12-05 on-chain burns 163.6M vs supply drop 166.8M, 1.9%). Nothing burned before 2026-04-28 (124.04B lump from `G8CcfRffqZWHSAQJXLDfwbAkGE95SddUqVXnTrL4kqjm`). |
| M12 | Prod hole | `flow_usd.buyback` has no USD row for 2026-11-30 (stamped 12-01): PUMP price hour 2026-11-30T06:00 missing — the 8 newest successful txs on quote vault `68Vdm7mQJ7RBxWioLVEUXbeTTpTtyiR1CL9vLRxmdr8t` are non-swaps from `Hutus9CXrCqhnR6qHnhuU6pfqWXbgo3fXbn56KXNV7A9`, spending `MAX_PRIMARY_TX = 8` (`read_budget_spent`). Fails identically every night; leaves the 7-day window after the 12-07 run. |
| M13 | SOL/USD sources | no SOL ref today. Raydium AMM v4 `58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2` ($9.8M; coin vault `DQyrAcCrDXQ7NeoqGgDCZwBvWDcYmFCjSb9JtteuvPpz` SOL, pc vault `HLmqeL62xR1QoZ1HKKbXRrdN1p3phKpxRMb2VVopvBBz` USDC), Meteora DLMM `5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6` ($2.4M, x WSOL / y USDC), Chainlink SOL/USD (Ethereum) `0x4ffC43a60e009B551865A93d232E33Fce9f01507` (~2% deviation feed). |
| M14 | RPC | `getTransaction` needs `maxSupportedTransactionVersion: 1` (v1 txs now appear; 0 fails −32015). |

## 3. Decisions (Mike, RET-22 thread, 2026-12-06)

| # | question | decision |
|---|---|---|
| Q1 | revenue scope | Curve + PumpSwap measured; the rest `not_measured` with a coverage note. |
| Q1a | amendment after the uncovered-fees probe | **Add all three: Mayhem + Terminal + app fee**, as separate measured lines (~87% coverage). |
| Q2 | burn history | Drop the `history` param and delete all DefiLlama-filled burn rows; holder flow is blank (not short-labelled) until 2027-01-15: holder lines take no `started` (accepted by Mike 2026-12-07). |
| Q3 | cost lines | Creator and LP fees stay `not_measured`, reasons stated (tiered per-pool rates; creator-set 30-100 bps). |
| Q4 | SOL/USD | Raydium AMM v4 primary + Meteora DLMM `5rCf1D…` check at 2%. |
| Q5 | 11-30 hole | Fold the Solana historic price-read fix into R6; the day stays blank until R6 ships, then is refilled. |

## 4. Revenue metrics (new keys)

All PUMP flow metrics, daily cadence, UTC days, written by the nightly job; stamped at day end as every flow row is.
Each row stores the native amounts in `inputs` and the USD value; SOL amounts carry `token_ref`
`solana:mainnet/So11111111111111111111111111111111111111112` so they reprice; USDC is counted at the USDC/USD feed the
price writer already stores. All reads go through `ORION_SOL_RPC_URL`; the pump.fun-host refusal (R8) applies to every
new adapter.

| key | adapter | rung | method | daily cost |
|---|---|---|---|---|
| `flow_usd.curve_fees` | `pump.curve_fees_daily` | contract_state | Σ over the 8 BuybackVaults of Δ(total_claimed + lamports) between the 00:00Z boundaries × 10000 / `buyback_basis_points` (read from Global in the same `getMultipleAccounts`). Boundary state: lamports from each vault's last tx before the boundary; total_claimed(B) = now − Σ SweepBuyback amounts since B. | ~40-60 calls |
| `flow_usd.pumpswap_fees` | `pump.pumpswap_fees_daily` | log_scan | Signatures of C1oVom's WSOL ATA for the day, `getTransaction` each, sum `ClaimProtocolFees` events by mint (WSOL, USDC) × 10000 / (10000 − GlobalConfig `buyback_basis_points`). | ~620-800 tx |
| `flow_usd.mayhem_fees` | `pump.mayhem_fees_daily` | log_scan | The single `SweepFees` tx at D+1 00:00:00Z from the reserved recipients to Gygj9…; amount = Σ recipients' SOL+WSOL outflow. Missing or not at 00:00Z: the day is not written (error, not zero). | ~5-8 calls |
| `flow_usd.terminal_fees` | `pump.terminal_fees_daily` | contract_state | ΔJ5XGH + ΔDoAsx (balances at the boundaries) + Σ J5XGH sweeps out (to GKFwoa and 78hoB) in the day. | ~20-25 calls |
| `flow_usd.app_fees` | `pump.app_fees_daily` | log_scan | Signatures of `4iWr1P…` for the day, `getTransaction` each, Σ USDC inflows in txs signed by KfHbT5. | ~4.2k tx |

- Addresses live in `pump.yaml` `contracts` (named), never in code; the vault/recipient lists are also re-read from
  Global/GlobalConfig every run and the run **fails** if they differ from config (rotation detector: the PFRs rotated on
  2026-11-25).
- Account decodes are pinned by discriminator (BuybackVault `99a64790b3bd89fb`; Global, GlobalConfig, FeeConfig per IDL);
  the undocumented `ClaimProtocolFees` event layout is pinned by fixture and its parse failure is an error, not zero.
- Revision: the last **3** closed days are recomputed each night (each line reads exact boundaries, so a re-read gives the
  same number unless the chain answer changed). A missed nightly is filled by the same per-day method on the next run.
  *Superseded by ruling R4 (as built): a line computes only the days it lacks plus yesterday; a stored day is not
  re-read (deploy.md R6 release notes: redo one day by `reject` + backfill).*
- Total RPC per nightly ≈ 5.5k calls at design time; re-estimated ~13.7k after R5/R18 (~30 min at 8 req/s; to be
  measured on stage); sequential, ≤ 8 req/s; the plan sets the job timeout to fit.
- Rows record `inputs` (boundary slots, per-account amounts, bps used, tx count, digest of the tx signatures).

## 5. Pricing

- New ref `solana:mainnet/So11111111111111111111111111111111111111112` (SOL, 9 decimals): primary `solana_vaults`
  base `DQyrAcCr…` / quote `HLmqeL62…` (Raydium AMM v4, WSOL/USDC) × Ethereum USDC/USD; check `meteora_dlmm`
  `5rCf1DM8…`, tolerance 2%. `valid_from` = the backfill start (§7). The existing method needs no change for a WSOL-base,
  USDC-quote pool; the plan verifies live and historic reads on Raydium v4 (every swap writes the pc vault) and renames
  PumpSwap-specific messages.
- **Read-budget fix (Q5):** `MAX_PRIMARY_TX` 8 → **32** in `src/prices/offchainMethods.ts` (`lastTx` still stops at the
  6-hour staleness bound and the 10 signature pages). Test: 8+ successful non-swap txs ahead of the last swap → priced.
  The check's budget (`MAX_CHECK_TX` 6) is unchanged. PUMP's price output for every stored hour is unchanged (byte
  proof), and the refill of 11-30T06:00 is a rollout step.

## 6. Income statement (`assets/pump.yaml`)

```yaml
income_statement:
  category: launchpad
  scope: protocol_share_only
  window_days: 91
  revenue:
    - { id: curve,    label: "bonding-curve protocol fee (0.95%)",       metric: flow_usd.curve_fees,    settlement: daily }
    - { id: pumpswap, label: "PumpSwap protocol fee",                     metric: flow_usd.pumpswap_fees, settlement: daily }
    - { id: app,      label: "app fee, web + mobile (0.45%)",             metric: flow_usd.app_fees,      settlement: daily }
    - { id: mayhem,   label: "Mayhem-mode fees (to the Mayhem agent's wallet)", metric: flow_usd.mayhem_fees, settlement: daily }
    - { id: terminal, label: "Terminal fees net of cashback",             metric: flow_usd.terminal_fees, settlement: daily }
  cost_of_revenue:
    - { id: creators, to: creators, not_measured: "creator fees: per-creator vaults; the curve rate is creator-set 30-100 bps and PumpSwap's is tiered per pool" }
    - { id: lps, to: lps, not_measured: "PumpSwap LP fees stay in each pool's reserves; rates tiered per pool by market cap" }
  holders:
    - { id: buyback, metric: flow_usd.buyback, bucket: burn, haircut: 0, recipient_base: all, capture_rule: discretionary, note: "half of the curve, PumpSwap and Terminal protocol fees buys PUMP and burns it (supply drop)" }
  remainder: protocol
  burned_tokens: [ flow_tokens.buyback ]
  dilution: unchanged
```

(Exact YAML is settled in the plan against `src/config/incomeStatement.ts`.) **Amended 2026-12-07 (Mike, R25):** no
`not_measured` revenue line. Orion blanks a section total when any of its lines is not measured, so an `other` line would
leave PUMP with no revenue total, growth, payout ratio or mcap/revenue. The unread fees (USDC/other-quote curve fees,
graduation fees ~$0.4k/day, Perps; ~13% of DefiLlama's total on 2026-12-05) are stated in a coverage note shown with the
revenue section, and revenue is the measured total (~87% of DefiLlama's, never estimated). **Amended 2026-12-08 (Task 10
proof, R31):** with Terminal's USDC leg counted, coverage is about 89% of DefiLlama's pump total over 2026-12-01..07.
The creator and LP cost lines
stay `not_measured` (Q3), which blanks gross profit only. PumpSwap is two lines, WSOL and USDC claims (plan decision 1). `flow_usd.curve_fees` becomes **critical**; the others are not. `flow_usd.llama_revenue` is removed;
`revenue_run_rate` or parity pairs that read it are repointed. PUMP gets a new config-hash pin. `external_ids.defillama`
stays as an id only (no live read).

## 7. History

1. **Delete DefiLlama rows** on both envs via `data purge` with an export: `flow_usd.llama_revenue` (all), and
   `flow_usd.buyback` / `flow_tokens.buyback` rows whose day precedes the first on-chain supply reading
   (2026-10-16T20:13Z), i.e. stamped ≤ 2026-10-17. Counts re-pinned from prod in the plan.
2. **Burn adapter:** the `history` param and its DefiLlama code path are removed from `solana.supply_burn_daily`; a
   config that still passes `history` is refused at validation.
3. **Revenue backfill** (decision R6-H, §10): each line by its own method, as far as its method reaches, at most to
   2026-10-17 (the first on-chain burn day, so the 91-day holder flow and revenue windows align): curve and Mayhem
   from 10-17; app fee from 10-22 (Q-E: no sweep before 10-21T20:34Z, whose ~$332k catch-up of 10-19 20:17Z..10-21
   is not attributed to days); Terminal from 10-17 (GKFwoa history reaches 09-01); PumpSwap from 11-26 (first full
   claim day). Days a line can't reach are absent and the report shows that line's `started`/coverage, never an
   estimate. Cost ≈ 51 days × ~7.4k getTransaction ≈ **380k calls**, run as a resumable backfill job over several
   nights outside 00:30-02:00Z and 13:00-14:30Z.
4. **SOL price backfill** from the same start, hourly (~5-11 calls/hour ≈ 10-20k calls).
5. **Refill 11-30:** after the price fix, `backfill-prices` for PUMP 2026-11-30..12-01, then `backfill pump --metrics
   flow_usd.buyback` over the gap.
6. **Burn-wallet monitors:** `burn_wallet_a_pump`/`burn_wallet_b_pump` are retired (rows kept, inactive) and replaced by
   `buyback_wallet_pump` (`2ifjK…`) and `terminal_buyback_wallet_pump` (`78hoB…`).

## 8. Code, tests, proof, rollout

### 8.1 Code
- Solana transport (`src/ingest/transport/solana.ts`): `getMultipleAccounts`, `getSignaturesForAddress` (paged, `before`/
  `until`), `getTransaction` (v1), slot-at-time (shared with the price reader), with back-off on 429.
- New `src/ingest/adapters/pump.ts`: the five adapters (§4), account decoders, the event parser, the boundary helper.
  Rungs registered in `src/report/sourceTypes.ts`; sources register lines.
- `solana.supply_burn_daily`: history path removed (§7.2).
- `prices.yaml`: SOL ref; `offchainMethods.ts`: budget fix.
- `pump.yaml`: contracts, metrics, income statement (§6); DefiLlama entries removed.

### 8.2 Tests (fixtures from the scoping probes, no network)
Vault decode + counter delta + boundary rollback; × 10000/bps from config; vault-list rotation → error; claim-event
parse (WSOL, USDC, unknown mint ignored and counted in detail) and parse failure → error; Mayhem sweep present /
missing / not at 00:00Z; Terminal with no sweep in the day; app-fee filter (KfHbT5-signed only; 5M top-up and payouts
excluded); revision supersede; budget fix (non-swap crowd → priced; staleness still refuses); `history` param refused;
income statement with a measured revenue total and a coverage note (R25); PUMP golden re-pinned; other assets' goldens untouched (an
implementer that would re-pin another asset stops with NEEDS_CONTEXT).

### 8.3 Proof (controller, in the plan)
- Read-only prod copy: the 12 other assets byte-identical (flatdiff); PUMP before/after report over both windows.
- Per-day table 12-03..release: each line vs the scoping figures (M4-M8) and vs DefiLlama's children (DEV-REF), with the
  open gaps (Terminal −27%, residual ~13%) reported, not tuned to.
- Burn vs buyback halves: 12-05 burned ≈ $366k vs curve + PumpSwap + Terminal buyback halves ≈ $292k (+25%): explained
  or flagged as an open item (it would mean more than half the fees buys PUMP, or another source funds the burn).

### 8.4 Rollout
Stage, soak one nightly (watch the nightly's duration and RPC errors: ~13.7k calls/night as re-estimated after R5/R18,
to be measured on stage), then prod on Mike's go. The purges
(§7.1) and the revenue backfill (§7.3) are release-block steps that need Mike's approval.

## 9. Risks

- **Undocumented event / account layouts** (ClaimProtocolFees, BuybackVault): a program upgrade can change them; parse
  failures and discriminator mismatches fail the line loudly, and the rotation detector catches address changes.
- **Policy-derived doubling:** curve and PumpSwap revenue = the measured half × 10000/bps; `buyback_basis_points` is read
  on chain every run, so a policy change is picked up, but the other half is not independently read each night (the
  scoping exact check held within 0.16%).
- **RPC load:** ~13.7k calls/night (re-estimated after R5/R18; to be measured on stage) plus a ~380k-call backfill on
  the key prod shares; Alchemy compute-unit use is
  measured on stage before prod.
- **Mayhem as revenue:** the fees fund the Mayhem agent's trading wallet, not a treasury; shown as its own line so it can
  be dropped by config.
- **Coverage:** ~87% of DefiLlama's figure at scoping (M9), about 89% over 2026-12-01..07 in the Task 10 proof (R31);
  revenue falls ~11% vs today's DefiLlama-fed line and the holder share rises accordingly.

## 10. Decision R6-H (resolved)

- **R6-H** (Mike, 2026-12-06): backfill each line as far as its method reaches, capped at 2026-10-17 (~380k calls).
