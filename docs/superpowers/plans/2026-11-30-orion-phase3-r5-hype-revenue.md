# Orion Phase 3 R5: HYPE revenue first-party (Assistance Fund balance + burns) Implementation Plan

Linear: RET-21

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One release after which HYPE's income statement comes only from Hyperliquid's own info API: trading revenue
from the Assistance Fund's HYPE balance change (net of reserve-funded buys) / 0.99, burned fees from the fall in HYPE's
gross supply, reserve yield unchanged. The DefiLlama series (`flow_usd.af_buyback`, `flow_usd.revenue_proxy`) and the
interim `flow_usd.af_buys_direct` are purged after a backfill from 2026-09-29.

**Architecture:** Two new monitor_only levels record the raw state each nightly (`af_hype_balance`,
`hype_supply_gross`). Three new flow adapters work from those stored readings plus a live read, the way PUMP's
`solana.supply_burn_daily` does: `hype.fund_fee_buys_daily` (fills less FIFO-netted reserve payments),
`hype.fund_fee_inflow_daily` (fee buys + HYPE that reached the fund without a fill, from balance readings rolled back to
00:00Z), `hype.supply_burn_daily` (time-spread supply fall, signed). Stored history stands in for days the API no longer
serves (fills before the 10k-fill cap: `af_buys_direct`; supply before the gross level: `total_supply`'s recorded
total). The income statement uses existing constructs only (`derived`, `of` + `share`, `history_start`). No migration.

**Tech Stack:** TypeScript (Node 26, vitest, zod), Postgres 18, Python 3 (proof tools).

**Spec:** `docs/superpowers/specs/2026-11-30-orion-phase3-r5-hype-revenue-design.md` (approved by Mike 2026-11-30).
Scoping (read-only, DEV-REF marked) in `~/.hermes/profiles/raymond/workspace/orion/phase3-r5-scoping/` (`findings.md`,
`measurements-2026-12-01.json`).

**Base:** `main` 38f159c (= `orion-2026.11.30.2`) + spec 0dc2e4e. Branch `ret-21-hype-revenue`, worktree
`.worktrees/ret-21-hype-revenue`.

## Global Constraints

- No live read of DefiLlama or CoinGecko is added; after this release no HYPE metric reads DefiLlama
  (`grep -n 'defillama\|llama' assets/hype.yaml` shows only `external_ids`).
- No migration. The previous release must still run on the database after this one (rollback).
- Byte-identical for the 12 other assets: every report field, hash and golden of AERO, CAKE, CRV, cvxCRV, LINK, LIT, PUMP,
  SKY, sdCRV, UNI, VVV, yCRV is unchanged. Shared-code changes (`burnsByDay`'s option) default to today's behaviour.
- Constants (spec §4-§5): pair `@107`, side `B`; fund `assistance_fund` (`0xfefe…fefe` from `assets/hype.yaml`); share
  **0.99** (trading = inflow / 0.99), HLP **0.01**; revision **7** days; two_path **7-day window, 10% tolerance**;
  `history_start` **2026-09-29**.
- Days are UTC. A balance reading is rolled back to 00:00Z of its UTC day by subtracting the size of the fund's `@107`
  buy fills in [00:00Z, read time). Prices: the mean of the day's 24 hourly rows of `hyperliquid:spot/@107` via
  `ctx.chainHourPrices`; a day without 24 hours is not priced and not written (listed in the series detail), as PUMP.
- Nothing is clamped: a negative direct inflow or a supply rise is written as measured and raises an advisory
  `AdapterWarning` (existing `cross_check_mismatch`, no new anomaly kind).
- Tests: `export ORION_TEST_DATABASE_URL='postgresql://orion_dev@/orion_test?host=/var/run/postgresql'`;
  `npx vitest run --maxWorkers=2` (rerun load-sensitive files alone at `--maxWorkers=1`); `npm run typecheck`. No network
  in any test.
- Commit with explicit `git add <paths>`, never `-a`; commit messages carry the task's sub-ticket ID. Implementers never
  use the network, ssh, a `.env`, or a live DB.

## Plan decisions for Mike's review (refinements of the spec, no scope change)

1. ~~Reserve netting starts the UTC day after the payment~~ **Withdrawn after the proof (ruling R18):** netting starts
   on the payment's own UTC day, as spec §4.1 says. The "day after" reading came from rows' day-end `observed_at`; the
   covered days show each payment spent on the day it lands (spec §7.5).
2. **Burns are time-spread between readings** (the existing `burnsByDay`, PUMP's rule) instead of a labelled
   00:45Z→00:45Z window (spec §4.3). Each UTC day gets its exact share of the fall between readings; a missed night
   spreads evenly, as the spec asks.
3. **Raw state as two monitor_only levels** (`af_hype_balance`, `hype_supply_gross`) instead of stashing the start
   balance in a row's `inputs` (spec §4.2). Same data, but stored the way Orion stores every other reading, and it gives
   the next night its start value without a special path.
4. **Per-day basis in the row's slice**: each `af_fee_inflow` day's response slice carries `basis: measured | spread |
   fills_only`; gaps also raise an advisory warning. No report change (the window label and growth guard from R4 apply
   through `history_start`).
5. **"Fires if inflow < buys"** (spec §5.4) is an adapter warning on any day with negative direct inflow; the
   two_path itself stays the existing symmetric check.

## Review Focus

1. **The release night and the days before the first balance pair:** days before the first complete balance pair must be
   written `fills_only` (= fee buys), never zero and never skipped, so the series has no hole at the switch. Test in
   Task 3.
2. **A reserve payment larger than the next day's buys:** the remainder carries forward day by day until spent, and a
   payment inside the window whose spending started before the window start is still netted (ledger read from window
   start − 3 days). Test in Task 2.
3. **Fills older than the API serves:** a backfill reaching past the earliest fill must take those days from
   `af_buys_direct` history and never write zero for them; the leading-empty-days rule must not eat a history day. Test
   in Task 2.
4. **A balance reading taken late (stage runs at 02:45Z) or two readings on one day** (a manual rerun): rollback uses
   the fills up to each reading's own time; of two readings on a day the earliest is used. Test in Task 3.
5. **The other 12 assets after `burnsByDay` gains an option:** PUMP still throws on a supply rise. Test in Task 4.

---

### Task 1: Raw-state levels `hype.spot_balance` and `hype.gross_supply` — RET-249

**Files:**
- Modify: `src/ingest/adapters/hype.ts`, `src/report/sourceTypes.ts` (`ADAPTER_SOURCE_TYPES`: both `first_party_api`)
- Test: `tests/ingest/adapters.hype.test.ts`

**Interfaces:**
- Produces: adapter `hype.spot_balance` (params `user`: contract name, default `assistance_fund`; `coin`, default `HYPE`)
  → `level` of `spotClearinghouseState` balance `total` for `coin` (0 when the coin is absent), `source: 'api'`,
  detail `hyperliquid spotClearinghouseState <address> <coin>`. Reuses `balanceAt`.
- Produces: adapter `hype.gross_supply` (params `token`, default `@107`'s token as `totalSupply` takes it today) →
  `level` of spotMeta `totalSupply`, detail `spotMetaAndAssetCtxs @107: total <n>`. Reuses `totalSupply`.

- [ ] **Step 1: Tests:** `'spot_balance reads the coin's total'` (fake reply with HYPE `"49462408.1547392309"` →
  49462408.1547392309); `'spot_balance is 0 for an absent coin'`; `'gross_supply is spotMeta's totalSupply'`
  (998653417.9858973); a non-numeric field fails by name. Run: fail.
- [ ] **Step 2: Implement both; register rungs.** Run: pass.
- [ ] **Step 3: Commit** `feat(hype): spot_balance and gross_supply levels (<T1 ID>)`.

### Task 2: `hype.fund_fee_buys_daily` (fills less FIFO reserve netting) — RET-250

**Files:**
- Modify: `src/ingest/adapters/hype.ts` (replaces `hype.fund_buys_daily`; its paging moves into a shared
  `fundFills(ctx, params, fromMs, toMs): Promise<Fill[]>`), `src/report/sourceTypes.ts`
- Test: `tests/ingest/adapters.hype.test.ts`, `tests/ingest/responseSlice.test.ts:97-110`, `tests/ingest/derived.test.ts:201-205`,
  `tests/report/incomeStatement.test.ts:276` (rename to the new adapter)

**Interfaces:**
- Produces (exported for Task 3): `interface Fill { ms: number; px: number; sz: number; raw: Json }`;
  `fundFills(ctx, params, fromMs, toMs)` — the fund's `@107` side-`B` fills in [fromMs, toMs), pages of ≤ 2,000 as today;
  `reservePayments(ctx, params, fromMs, toMs): Promise<{ ms: number; usd: number; raw: Json }[]>` — USDC `send`s from
  `system_interest` to the fund in the fund's `userNonFundingLedgerUpdates`;
  `netReserve(feeUsdByDay: Map<string, number>, payments): { net: Map<string, number>; netted: Map<string, number> }`.
- Produces: adapter `hype.fund_fee_buys_daily`, params `fund` (default `assistance_fund`), `interest` (default
  `system_interest`), `pair` (required), `days` (default 7), `history_metric` (optional, default none). `usdNative` true.
  Returns `daily_series`, `token: USD_TOKEN`, each point `{ day, value: net, slice: { basis: 'fills' | 'history', fills,
  reserve_netted } }`.
- Window: `ctx.backfillDays ?? days` closed UTC days. Ledger read from window start − 3 days.
- History: days in the window before the earliest fill the API returned are taken from `ctx.observations(history_metric)`
  (the stored row's value, gross of reserve) and netted the same way; with no history row such a day is not written.
  Leading days with neither fills nor history are dropped as today.

- [ ] **Step 1: Tests** (fake `postJson` dispatching on `type`):
  - `'nets a payment FIFO from its own day'` (R18; was 'from the day after it'): payment 10 paid at d0 00:00:00.002Z; fills USD d0 2, d1 8, d2 5 →
    values `[0, 0, 5]`, `reserve_netted` d0 2, d1 8 (R18; was `[2, 0, 3]`).
  - `'a payment larger than the window's buys leaves the rest unspent and says so in the detail'`.
  - `'a payment two days before the window start is still netted inside it'` (Review Focus 2).
  - `'days before the earliest fill come from history_metric, netted'` (Review Focus 3): history rows d0 = 100, earliest
    fill on d1 → d0 = 100, basis `history`; with no history row d0 is absent, never 0.
  - `'pages past 2,000 fills in one day'` (carry today's test over).
  - Renamed adapter in the three existing tests. Run: fail.
- [ ] **Step 2: Implement.** Run the file and the three renamed tests: pass.
- [ ] **Step 3: Commit** `feat(hype): fund_fee_buys_daily, reserve netted FIFO from the next day (<T2 ID>)`.

### Task 3: `hype.fund_fee_inflow_daily` (balance path) — RET-251

**Files:**
- Modify: `src/ingest/adapters/hype.ts`, `src/report/sourceTypes.ts`
- Test: `tests/ingest/adapters.hype.test.ts`

**Interfaces:**
- Consumes: Task 2's `fundFills`, `reservePayments`, `netReserve`, and the fee-buys computation (factor it as
  `feeBuysByDay(ctx, params, windowStartMs, todayStartMs)` in Task 2 so both adapters share it); Task 1's balance read.
- Produces: adapter `hype.fund_fee_inflow_daily`, params as Task 2 plus `balance_metric` (required, `af_hype_balance`).
  `usdNative` true. No `computedFrom` (the two_path compares it with fee buys on purpose; the independent side is the
  balance).
- Algorithm (the decisions the tests pin):
  1. Readings = stored `balance_metric` observations + a live `spot_balance` read now; per UTC day keep the earliest;
     roll each back: `B00 = B(t) − Σ sz of fills in [dayStart, t)`.
  2. For consecutive rolled-back readings at days `a < b`: `direct = (B00(b) − B00(a)) − Σ sz of fills on days a..b−1`.
     If `b − a = 1`: day `a`, basis `measured`. Else spread `direct` over days a..b−1 by each day's fill USD (evenly if
     all are 0), basis `spread`, one `AdapterWarning` `hype:balance_gap:<a>`.
  3. `value(d) = feeBuys(d) + direct(d) × meanPrice(d)`; a day with no 24 hourly prices is skipped (detail lists it).
  4. Days in the window before the first rolled-back reading: `value = feeBuys(d)`, basis `fills_only`.
  5. `direct(d) < 0` → written as is plus `AdapterWarning` `hype:direct_negative:<d>`.
  Slice per day: `{ basis, b00_start, b00_end, fill_sz, direct_hype, price, fee_buys }`.

- [ ] **Step 1: Tests:**
  - `'rolls a 00:45Z reading back by the fills since midnight'`: B(00:45) 1000, fills 00:00-00:45 sz 10 → B00 990.
  - `'one day: fee buys plus direct HYPE at the day's mean price'`: B00 900 → 990, fill sz 80, fill USD 4000, mean price
    50, no reserve → value 4500, direct 10, basis `measured`.
  - `'a missed night spreads direct HYPE by fill USD'`: B00 900 at d, 1200 at d+3; sz 80/100/60; USD 4000/5000/3000; price
    50 → direct 20/25/15, values 5000/6250/3750, basis `spread`, one warning.
  - `'days before the first reading are fills_only'` (Review Focus 1): window d0-d4, first reading on d3 → d0-d2
    `fills_only` = fee buys; d3 is complete only with a d4 reading.
  - `'a 02:45Z reading and a second reading the same day'` (Review Focus 4): the earliest is used, rolled back with its
    own fills.
  - `'negative direct inflow is written and warns'`.
  - `'an unpriced day is skipped and named in the detail'`. Run: fail.
- [ ] **Step 2: Implement.** Run: pass.
- [ ] **Step 3: Commit** `feat(hype): fund_fee_inflow_daily, balance path rolled back to 00:00Z (<T3 ID>)`.

### Task 4: `hype.supply_burn_daily` and `burnsByDay`'s signed option — RET-252

**Files:**
- Modify: `src/ingest/adapters/solana.ts` (`burnsByDay(readings, opts?: { onRise?: 'throw' | 'signed' })`, default
  `'throw'`), `src/ingest/adapters/hype.ts`, `src/report/sourceTypes.ts`
- Test: `tests/ingest/adapters.hype.test.ts`, `tests/ingest/adapters.solana.test.ts`

**Interfaces:**
- Produces: adapter `hype.supply_burn_daily`, params `supply_metric` (required, `hype_supply_gross`), `history_metric`
  (optional, `total_supply`), `days` (default 7). `computedFrom: ['hype.gross_supply']`. Returns `daily_series` with
  `token` = HYPE (`tokenRef: 'hyperliquid:spot/@107'`, symbol `HYPE`), points `{ day, value: tokens × meanPrice, amount:
  tokens }`.
- Readings: stored `supply_metric` rows + a live `gross_supply` read; plus, for times before the first stored
  `supply_metric` row, `history_metric` rows whose `source_detail` matches `/^spotMetaAndAssetCtxs @107: total ([0-9.]+)
  less /` (the total each records). `burnsByDay(readings, { onRise: 'signed' })`; a negative day raises
  `AdapterWarning` `hype:supply_rise:<day>`.

- [ ] **Step 1: Tests:** `'PUMP still refuses a supply rise'` (Review Focus 5, solana file); `'signed: a rise is a
  negative day'`; `'burns from gross readings, priced at the day mean, amount in HYPE'`; `'history readings fill days
  before the first gross reading'` (detail strings copied from prod: `spotMetaAndAssetCtxs @107: total
  998658081.7764028 less 49425130.24821591 at assistance_fund, zero, dead`); `'a 28-day gap spreads evenly'`. Run: fail.
- [ ] **Step 2: Implement.** Run both files: pass.
- [ ] **Step 3: Commit** `feat(hype): supply_burn_daily from gross supply, signed (<T4 ID>)`.

### Task 5: HYPE config, income statement and the re-pins — RET-253

**Files:**
- Modify: `assets/hype.yaml`, `src/report/parity.ts` (HYPE pairs), `tests/assets/hype.ingest.test.ts` (plan batches,
  drop the DefiLlama fake, hash pin), `tests/config/load.test.ts:363`, `tests/agent/packGolden.test.ts:102` +
  `tests/agent/golden/packs-13.json`, `tests/report/golden/v2-report-13.json` (+ v1 if its test reads HYPE),
  `tests/report/incomeStatement.test.ts:239,308,326,337,357,686-691`, `tests/report/load.test.ts`,
  `tests/cli/cli.test.ts:86-89`, `tests/helpers/syntheticReport.ts:25`, `tests/assets/r1-third-party.test.ts`,
  `tests/ingest/tokenBackfill.test.ts` (its `af_buys_direct` rows become a generic metric name)

**Interfaces (YAML, exact):**
- Metrics added: `af_hype_balance` (level, tokens, staleness 2, monitor_only, `hype.spot_balance`), `hype_supply_gross`
  (level, tokens, staleness 2, monitor_only, `hype.gross_supply`); `flow_usd.af_fee_buys` (flow, usd, daily, staleness 4,
  monitor_only, `hype.fund_fee_buys_daily` `{ fund: assistance_fund, interest: system_interest, pair: "@107", days: 7,
  history_metric: flow_usd.af_buys_direct }`); `flow_usd.af_fee_inflow` (flow, usd, daily, staleness 4, **critical**,
  `hype.fund_fee_inflow_daily` same params + `balance_metric: af_hype_balance`); `flow_usd.hype_burned` (flow, usd, daily,
  staleness 4, `hype.supply_burn_daily` `{ supply_metric: hype_supply_gross, history_metric: total_supply, days: 7 }`).
- Removed: `flow_usd.af_buyback`, `flow_usd.revenue_proxy`, `flow_usd.af_buys_direct` and their comments; comments
  rewritten to the R5 sources with the spec reference.
- `income_statement`: `history_start: "2026-09-29"`; revenue `trading { label: "trading fees (Assistance Fund HYPE
  inflow / 0.99)", derived: { from: flow_usd.af_fee_inflow, share: 0.99 }, settlement: daily, started: "2026-09-29" }`,
  `burned_fees { label: "burned fees (priority fees, HIP-1 auctions)", metric: flow_usd.hype_burned, settlement: daily,
  started: "2026-10-03" }`, `reserve_yield` unchanged; cost `hlp { to: lps, of: trading, share: 0.01, note: <Hyperliquid
  docs fee split citation> }`, builders/deployers/referrers unchanged; holders `af_buyback { of: trading, share: 0.99,
  bucket: burn, haircut: 0, recipient_base: all, capture_rule: programmatic, note: unchanged }`, `burned_fees_paid { of:
  burned_fees, bucket: burn, haircut: 0, recipient_base: all, capture_rule: programmatic, note: "burned at payment" }`,
  `reserve_yield_paid` unchanged; checks `{ id: af_fee_two_path, type: two_path, a: flow_usd.af_fee_buys, b:
  flow_usd.af_fee_inflow, window_days: 7, tolerance_pct: 10 }`.
- Listing bar: HYPE passes (`orion asset validate hype` → `hype: ok` with no failing lines); `failing` list becomes
  `['pump']`.

- [ ] **Step 1: Write the config; run HYPE + report tests; they fail on the pins.** If the loader refuses a shape above
  (e.g. `of` + `share` on a cost line), stop and report: do not change the schema.
- [ ] **Step 2: Re-pin on purpose** (each pin's old → new in the commit message): config hash, packGolden HYPE holder
  metrics `['flow_usd.af_fee_inflow','flow_usd.hype_burned']`, v2 golden HYPE entries, listing-bar expectations, parity
  pairs (`trading`, `burned_fees`, `reserve_yield`; holders `af_buyback`, `burned_fees_paid`, `reserve_yield_paid`).
  `git diff --stat tests/report/golden tests/agent/golden`: only HYPE keys move (check with `python3
  tools/phase3-proof/flatdiff.py` on the goldens' other 12 assets: zero differences).
- [ ] **Step 3: Full suite + typecheck green;** `grep -n 'defillama\|llama' assets/hype.yaml` shows only `external_ids`.
- [ ] **Step 4: Commit** `feat(hype): revenue first-party, balance + burns; DefiLlama series retired (<T5 ID>)`.

### Task 6: Backfill runner, acceptance tool, release docs — RET-254

**Files:**
- Create: `tools/phase3-proof/r5-backfill.sh`, `tools/phase3-proof/r5_acceptance.py`, `tools/phase3-proof/test_r5.py`,
  `tools/phase3-proof/r5-allowlist.json`
- Modify: `tools/phase3-proof/README.md` (R5), `docs/superpowers/notes/2026-11-12-orion-phase3-followups.md` (R5 closed /
  carried: the M7 gap, the direct-inflow attribution), spec Status line

**Interfaces:**
- `r5-backfill.sh <env>` (order matters: history is read before it is purged):
  1. refuse inside the backfill gate (as `r4-backfill.sh`);
  2. `job run-now backfill hype --metric flow_usd.af_fee_buys --metric flow_usd.af_fee_inflow --metric
     flow_usd.hype_burned --backfill-days <days since 2026-09-29>`, wait for it;
  3. verify over `sql-ro`: one active row per day 2026-09-29 → yesterday for `af_fee_buys` and `af_fee_inflow`,
     2026-10-03 → yesterday for `hype_burned`;
  4. purge export + `data purge hype --metric flow_usd.af_buyback --metric flow_usd.revenue_proxy --metric
     flow_usd.af_buys_direct` dry run, print counts, then `--yes` only on a typed `yes` prompt.
- `r5_acceptance.py <report json> <dl-devref json> <window json>`: per day and per window, `trading`, `burned_fees`,
  reserve accrual, their sum vs DefiLlama holders revenue (DEV-REF), and fee buys vs inflow (the +5% direct share).
  **Reports, never fails on the DefiLlama gap** (spec §7.3); fails only if `af_fee_inflow` misses a day.
- `r5-allowlist.json`: HYPE paths only; the controller fills signed values in Task 7.

- [ ] **Step 1: Scripts with `--fake` fixtures and `python3 -m unittest tools/phase3-proof/test_r5.py`.**
- [ ] **Step 2: Docs.**
- [ ] **Step 3: Full suite + typecheck green.**
- [ ] **Step 4: Commit** `tools/docs(r5): backfill runner, acceptance, release notes (<T6 ID>)`.

### Task 7: Proof on a prod copy and the sign-off table (controller) — RET-255

Controller steps only (prod, network, DefiLlama DEV-REF pulls): implementers skip.

**Files:**
- Create: `~/.hermes/profiles/raymond/workspace/orion/phase3-r5-sdd/proof/` (outputs); fill
  `tools/phase3-proof/r5-allowlist.json`

- [ ] **Step 1:** `tools/phase2-proof/prod_copy.py` → copy schema; run the old release (`orion-2026.11.30.2`) vs the
  branch for day D on the copy, the new side after the backfill + purge on the copy (Hyperliquid live, outside the
  forbidden windows). Re-pin the delete counts from prod `sql-ro` (scoping: 310 / 421 / 64+).
- [ ] **Step 2:** `flatdiff.py` for the 12 untouched assets: zero differences. HYPE before/after table: revenue by line,
  holder flow gross/net, window label, growth note, listing bar.
- [ ] **Step 3:** `r5_acceptance.py` vs a saved DefiLlama dev-only pull; plus attribute the direct inflow: the fund's
  `userNonFundingLedgerUpdates` HYPE entries over 11-08 → D, summed by type and counterparty. Write both into the
  sign-off.
- [ ] **Step 4:** Post the sign-off table to RET-21 and stop for Mike: stage rollout (deploy, `r5-backfill.sh stage`) →
  one soak nightly (no failed sources, two_path within tolerance) → Mike's go → prod (`r5-backfill.sh prod`, purges on
  his approval) → tag, push (HTTPS).

## Self-review notes

- Spec coverage: §4.1 → T2; §4.2 → T1 (balance level) + T3; §4.3 → T1 (gross level) + T4; §4.4 → T3 (balance gap) + T4
  (burn gap); §5 → T5; §5.2 → T5 (`parity.ts`; `revenue_run_rate` does not exist in `hype.yaml`, nothing to repoint);
  §5.3 → T5 (`history_start`); §5.4 → T5 (check) + T3 (negative warning); §6 → T2/T4 history params + T6 runner; §7.1-7.2 →
  T1-T5; §7.3-7.4 → T6-T7; §8 risks → T6 followups note.
- The backfill reads `af_buys_direct` as history before it is purged (T6 order). After the purge the `history_metric`
  param reads no rows; routine runs never reach those days (7-day window), and a rescan past the fills cap writes
  nothing for days it cannot read (T2 test), so stored history is never overwritten with zeros.
- The two_path is intentionally not a `computedFrom` pair: inflow includes fee buys, and the check measures the direct
  share (measured +5.2%).
