# Orion Phase 3 R5: HYPE revenue first-party (Assistance Fund balance + burns) — design

Linear: RET-21

Status: Built on ret-21-hype-revenue (T1-T6); proof and rollout pending (T7).
Plan: `docs/superpowers/plans/2026-11-30-orion-phase3-r5-hype-revenue.md`.

Parent: Phase 3 spec `2026-11-09-orion-phase3-third-party-removal-design.md` §4 (HYPE), §5 (R5), D7/D8. This document
supersedes §4's HYPE line where they differ: the revenue base is the fund's HYPE **balance change**, not fills, and burned
fees become their own line.

Scoping (2026-12-01 UTC, read-only; prod `sql-ro` + `api.hyperliquid.xyz/info`; DefiLlama used only as a DEV-REF, never by
live code) in `~/.hermes/profiles/raymond/workspace/orion/phase3-r5-scoping/` (`findings.md`,
`measurements-2026-12-01.json`).

## 1. Goal

Replace HYPE's DefiLlama revenue series (`flow_usd.af_buyback` = `dailyHoldersRevenue`, `flow_usd.revenue_proxy` =
`dailyRevenue`) with Orion's own first-party reads from Hyperliquid's info API. After R5 no live Orion code reads DefiLlama
for HYPE.

Success:
- HYPE's income statement is built only from Hyperliquid first-party reads (balances, fills, ledger, spotMeta) priced from
  Orion's own HYPE price series.
- The fills path and the balance path agree within the stated tolerance (two_path, §4), and the check fires when they don't.
- The 12 other assets are byte-identical on a read-only prod copy (flatdiff).
- Every day's coverage is stated: measured, spread across a missed nightly (flagged), or historical fills-only backfill
  (labelled ~5% low).

## 2. Measured facts the design rests on (scoping, 2026-12-01)

| # | fact | figure |
|---|---|---|
| M1 | Rows to delete (prod, hype) | `af_buyback` 310 (249 live), 2026-03-27..11-30; `revenue_proxy` 421 (416 live), 2025-10-11..11-30. The ticket's 289 + 400 is stale. |
| M2 | Fills look-back | **count-capped**, not time-capped: the 10,000 most recent fills. On 2026-12-01 ~03:45Z the earliest served fill was 2026-11-04T15:25Z (~26 days at ~575-580 fills/day). The API 429s after ~12 rapid calls. |
| M3 | Stored first-party fills | `flow_usd.af_buys_direct` (monitor_only, `hype.fund_buys_daily`): 64 live rows, gapless, 2026-09-29..12-01. |
| M4 | What the fund trades | only `@107` (HYPE/USDC), side B. Non-HYPE spot balances at the fund are dust. |
| M5 | Reserve-yield buys are inside the fills | ~$15M of extra buying on covered days 10-04/05 and 11-03, the payment days of 10-04 ($14.58M, 00:00:00.002Z) and 11-03 ($15.92M, 00:00:00.011Z): the fund spends a payment on the day it lands. Fills + reserve yield double-counts. (Corrected after the proof: scoping first read these days from the rows' day-end `observed_at`, one day late.) |
| M6 | 23 days 11-08..11-30 (DEV-REF DefiLlama $60.61M) | fills/0.99 $45.99M (−24.1%); fund HYPE balance change × px / 0.99 $48.38M (−20.2%; **+5.2% vs fills**: HYPE reaches the fund without a fill); total-supply drop (burns) $8.38M (13.8%); balance + burns $56.75M (−6.4%). |
| M7 | Unreconciled | DefiLlama's HYPE methodology also folds in AQAv2 reserve yield (90% share) and priority-fee burns. Balance + burns + Orion's reserve accrual (~$0.53M/day) ≈ $69.0M, ~14% **above** DefiLlama. Not blocking; reconciled in the proof (§7). |

## 3. Decisions (Mike, RET-21 thread, 2026-11-30)

| # | question | decision |
|---|---|---|
| Q1 | what HYPE trading revenue is | **Balance + burns** (option 1): trading revenue = the fund's HYPE balance change / 0.99, net of the reserve-funded buys; burned fees a separate revenue line; fills become the two-path check. |
| D1 | design sections 1-5 | approved as written (§4-§8 below). |

## 4. Metrics (new keys, as R4)

All three are HYPE flow metrics, daily cadence, UTC days, written by the nightly job (00:45Z).

### 4.1 `flow_usd.af_fee_buys` — source type `api_series`

The fund's USDC spent on `@107` buys each UTC day, from `userFillsByTime` for the Assistance Fund
(`0xfefe…fefe`, contract `assistance_fund`), **minus the reserve-yield payments**.

- Paging as today's `hype.fund_buys_daily` (pages of ≤2,000 fills, oldest first, continue from the last fill time), one
  run over the whole revision window, with a small back-off on 429.
- Reserve netting: each USDC payment from the ledger (`userNonFundingLedgerUpdates`, system interest address → fund, as
  `hype.reserve_yield_payments` reads it) is netted **first-in-first-out** against the fund's buys from the payment's
  UTC day onward until spent. Window totals are exact; on a payment day the daily split can move by up to 2 days.
  The netting is recorded in `inputs` (payment, day, amount netted per day).
- Revision: the last **7** closed days are re-read every night (the API holds ~26 days, M2); a changed day supersedes the
  stored row. A day older than the API's earliest fill is never rewritten.
- `token_ref` `usd`; `response_digest` per day over the fills used, as today.

### 4.2 `flow_usd.af_fee_inflow` — source type `balance_delta`

`af_fee_buys` plus the value of HYPE that reached the fund **without** a fill:

```
direct_hype(d)   = (B(d+1 00:00Z) − B(d 00:00Z)) − Σ fill sz on d
af_fee_inflow(d) = af_fee_buys(d) + direct_hype(d) × avg hourly Orion HYPE price on d
```

- `B` = the fund's HYPE balance (`spotClearinghouseState`, coin HYPE). The nightly job reads it at ~00:45Z and **rolls it
  back to 00:00Z** by subtracting the size of the fund's `@107` buy fills between 00:00Z and the read (from the same
  fills pull). The rolled-back balance is stored as a level-like input row (`inputs.balance_00z`, read time, fills rolled
  back) so the next night has its start balance.
- Price: the mean of the day's 24 hourly rows of Orion's own HYPE price (`prices`, Hyperliquid first-party since R2).
- `token_ref` `usd`; `inputs` carries `B` start/end, fill size, `direct_hype`, price used.
- If `direct_hype` < 0 (balance fell more than fills explain), the day is written as measured and the two_path check
  (§5.4) fires; never clamped.

### 4.3 `flow_usd.hype_burned` — source type `balance_delta` (on supply)

The drop in HYPE `totalSupply` (`spotMeta` token @107… as `hype.total_supply` reads it today) between consecutive nightly
reads.

- Window **00:45Z → 00:45Z** (labelled in `source_detail`); burns have no fills to roll back with, so this line is off the
  UTC day by ~45 min. Assigned to the UTC day the window starts in.
- `amount` stored in **HYPE**, `token_ref` HYPE, so the row reprices; the USD value is priced hourly (the day's mean
  hourly price, as §4.2). The supply reading is stored in `inputs` for the next night.
- A supply **increase** (mint, genesis adjustment) is written as measured with a negative value and an advisory
  anomaly; never clamped.

### 4.4 Missed nightly (a gap of k > 1 days between balance / supply reads)

- Balance: the change across the gap is spread over its days **in proportion to each day's fill USD** (fills are still
  read per day for the whole gap while inside the API look-back).
- Burns: spread **evenly** over the gap days.
- Every spread day is marked `coverage: spread` with the gap bounds; the report shows the gap. A day is never filled
  with an estimate when there is no reading at both ends (an open gap stays a gap).

## 5. Income statement (`assets/hype.yaml`)

```yaml
income_statement:
  category: perp_dex
  scope: protocol_share_only
  window_days: 91
  revenue:
    - { id: trading, label: "trading fees (Assistance Fund HYPE inflow / 0.99)", derived: { from: flow_usd.af_fee_inflow, share: 0.99 }, settlement: daily }
    - { id: burned_fees, label: "burned fees (priority fees, HIP-1 auctions)", metric: flow_usd.hype_burned, settlement: daily }
    - { id: reserve_yield, label: "reserve yield on user deposits", metric: flow_usd.reserve_yield, settlement: periodic, started: "2026-08-26" }   # unchanged
  cost_of_revenue:
    - { id: hlp, to: lps, of: trading, share: 0.01, note: "1% of trading fees to the HLP vault by protocol rule (cited)" }
    - { id: builders, to: builders, not_measured: ... }     # unchanged
    - { id: deployers, to: deployers, not_measured: ... }   # unchanged
    - { id: referrers, to: referrers, not_measured: ... }   # unchanged
  holders:
    - { id: af_buyback, of: trading, share: 0.99, bucket: burn, haircut: 0, recipient_base: all, capture_rule: programmatic, note: ... }
    - { id: burned_fees_paid, of: burned_fees, bucket: burn, haircut: 0, recipient_base: all, capture_rule: programmatic }
    - { id: reserve_yield_paid, of: reserve_yield, bucket: burn, ... }   # unchanged
  remainder: protocol
```

(Exact YAML is settled in the plan against `src/config/incomeStatement.ts`; the shape above uses existing constructs:
`derived`, `of` + `share`.)

### 5.1 Metric definitions
- `flow_usd.af_fee_inflow` becomes **critical** (it replaces `af_buyback`'s role); `af_fee_buys` and `hype_burned` are not.
- The HLP 1% is a protocol rule, cited in the YAML (Hyperliquid docs, fee split since 2025-08-30).

### 5.2 `revenue_run_rate`
If any derived/standard metric still reads `flow_usd.af_buyback` or `revenue_proxy` (e.g. `revenue_run_rate`,
`src/report/parity.ts` pairs), it is repointed to the new lines. HYPE gets a new config-hash pin.

### 5.3 Growth and run rate
The 91-day window is full from ~2026-12-28 (first-party days from 2026-09-29, §6). Growth (91d/91d) reads **"not
meaningful"** until ~2027-03-29, as R4 did for AERO.

### 5.4 Check
`two_path`: `af_fee_buys` vs `af_fee_inflow` over **7 days**, tolerance **10%** (measured +5.2%, M6), advisory. It also
fires when inflow < buys over the window (direct inflow negative).

## 6. History

1. **Delete DefiLlama history** on both envs via `data purge` with an export: `flow_usd.af_buyback` (310 rows) and
   `flow_usd.revenue_proxy` (421 rows); counts re-pinned from prod in the plan.
2. **Backfill from stored fills:** the 64 `af_buys_direct` rows (2026-09-29 on) are converted once into `af_fee_buys`
   (reserve-netted as §4.1) and `af_fee_inflow` (= fee buys, no direct inflow), labelled `coverage: fills_only`
   "fills only, no direct inflow (~5% low)". Then `af_buys_direct` and `hype.fund_buys_daily`'s metric are retired and
   purged.
3. **Backfill burns:** `hype_burned` is backfilled once from the 67 stored `total_supply` readings (2026-10-02 on), using
   the `total` each reading's `source_detail` records; gaps spread evenly (§4.4).
4. From the release night on, everything is measured.

## 7. Code, tests, proof, rollout

### 7.1 Code
- New HYPE adapters (`src/ingest/adapters/hype.ts`): fee buys (fills + reserve netting), fund balance delta (with the
  00:00Z rollback), supply delta. Source types `api_series` and `balance_delta` (Phase 2 §5 vocabulary): register
  rungs and a sources-register line.
- `hype.fund_buys_daily` is replaced by the fee-buys adapter; DefiLlama source entries removed from `hype.yaml`.

### 7.2 Tests (fake info replies, no network)
Paging across >2,000 fills; the 00:00Z rollback; FIFO reserve netting across a payment day and across two days; gap
spreading (balance by fills, burns evenly); the 0.99 derivation and HLP 1%; the two_path (inside, outside, negative
direct inflow); supply increase → negative value + anomaly; revision window supersede; existing HYPE/report tests updated.

### 7.3 Proof (controller steps, in the plan)
- Read-only prod copy: the 12 other assets byte-identical (flatdiff); HYPE before/after over both 91-day windows.
- DEV-REF table vs DefiLlama per day and per window, including the M7 ~14% gap: identify what the +5.2% direct HYPE is
  and why balance + burns + reserve exceeds DefiLlama. Findings are reported, not tuned to.

### 7.4 Rollout
Stage, soak one nightly, then prod on Mike's go. The purges (§6.1-2) are release-block steps that need Mike's approval.

## 7.5 Amendments after the prod-copy proof (2026-12-01)

- **M5 day shift (ruling R18):** reserve payments are spent on their own UTC day (see M5), so §4.1's "from the payment's
  UTC day onward" stands; the plan's decision 1 ("the day after") was a scoping misread and is withdrawn.
- **M6's +5.2% was a measurement artifact, not direct inflow:** every fund fill carries `startPosition` (the fund's HYPE
  balance before it); over all 20,137 fills the API serves (2026-11-04 → 12-01) the non-fill change is −23 HYPE on
  803,454 bought (−0.003%). Scoping used the combined fund + zero + dead holding at ~00:45Z and a daily price row. So
  `af_fee_inflow` ≈ `af_fee_buys` (the two_path reads ~0%), and trading ≈ fee buys / 0.99. The balance path stays as the
  independent check. Zero + dead hold a constant 1,676.5 HYPE: no burn goes there, so the gross-supply fall is complete.
- Evidence: `~/.hermes/profiles/raymond/workspace/orion/phase3-proof/r5/direct-inflow-attribution.md`.

## 8. Risks and open items

- **Fills cap (M2):** a nightly outage longer than ~20 days loses fills for good; balance + supply still bound the window
  total (§4.4), but the fills split and the two_path for those days are gone.
- **Direct HYPE inflow** (+5.2% in scoping) is resolved by §7.5: it was an artifact; if a real one ever appears (e.g. a transfer in), the design
  counts it as revenue until the proof says otherwise. Flagged in the proof.
- **DefiLlama gap (M7)** is reported in the proof, not blocking.
- **Burn window** is 45 min off the UTC day (§4.3); immaterial at daily scale, labelled.
- **API rate limits:** the nightly makes ~10-20 info calls for HYPE; back-off on 429.
