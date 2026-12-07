# Orion Phase 3 R6: PUMP revenue first-party (Solana fee drains) Implementation Plan

Linear: RET-22

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One release after which PUMP's income statement comes only from Orion's own Solana RPC: six revenue metrics
read where pump.fun's fees drain to (BuybackVault counters, ClaimProtocolFees events, the Mayhem 00:00Z sweep, Terminal
balances + sweeps, app-fee USDC sweeps), priced by a new SOL/USD ref; the burn adapter loses its DefiLlama `history`
path; the DefiLlama rows are purged after a backfill to 2026-10-17; the PUMP 2026-11-30T06:00 price hole is refilled.

**Architecture:** A shared Solana ingest layer (`src/ingest/solana/`: a rate-limited reader, a UTC-day boundary helper,
account/event decoders) under one new adapter file `src/ingest/adapters/pump.ts` with five adapters writing six
`daily_series` metrics. Each adapter computes closed UTC days from boundary state (first signature of the first block at
or after 00:00Z), never from run-time deltas. SOL lines carry `token` SOL with `amount` in SOL and value = amount × the
day's mean hourly SOL/USD (`ctx.chainHourPrices`); USDC lines are `usdNative` (USDC at par, as Lighter's). Existing
income-statement constructs only (`metric`, `not_measured`, `history_start`). No migration.

**Tech Stack:** TypeScript (Node 26, vitest, zod), Postgres 18, Python 3 (proof tools).

**Spec:** `docs/superpowers/specs/2026-12-06-orion-phase3-r6-pump-revenue-design.md` (approved by Mike 2026-12-06,
all four sections + R6-H). Scoping (read-only, DEV-REF marked) in
`~/.hermes/profiles/raymond/workspace/orion/phase3-r6-scoping/` (`a-`..`d-*.md`, `synthesis.md`, `raw/`).

**Base:** `main` 70d60cb + spec a6d1034. Branch `ret-22-pump-revenue`, worktree `.worktrees/ret-22-pump-revenue`.
Baseline suite: 161 files passed / 1 skipped, 2285 tests passed.

## Global Constraints

- No live read of DefiLlama, CoinGecko or any pump.fun host is added; after this release
  `grep -n 'llama' assets/pump.yaml` shows only `external_ids`, and `solana.supply_burn_daily` has no HTTP path.
  Every new Solana read goes through `solanaRpcUrl(ctx.env, …)` and refuses a `pump.fun` host before any request (R8).
- No migration. The previous release must still run on the database after this one (rollback).
- Byte-identical for the 12 other assets (AERO, CAKE, CRV, cvxCRV, HYPE, LINK, LIT, SKY, sdCRV, UNI, VVV, yCRV): every
  report field, hash and golden. The price-budget change must leave every stored PUMP hour's price identical.
- Days are UTC. Boundary B(d) = the first signature of the first produced block with block time ≥ d 00:00:00Z
  (`slotAt` + `blockSignature`, existing). "Day d" = transactions strictly before B(d+1) and at/after B(d).
- Constants (spec §2, §4): `buyback_basis_points` is **read on chain every run** (Global for the curve, GlobalConfig for
  PumpSwap), never hard-coded; gross-up = amount × 10000 / bps (curve, vault half) and amount × 10000 / (10000 − bps)
  (PumpSwap, recipient half). BuybackVault discriminator `99a64790b3bd89fb`, 208 bytes; ClaimProtocolFees event
  discriminator `83a3d1707b8569eb`, 121 bytes. Revision **3** days. `history_start` **2026-10-17**.
- RPC: `getTransaction` with `maxSupportedTransactionVersion: 1`; ≤ **8 requests/s** per reader, at most **4** in flight;
  429 / -32429 back off 1 s, 2 s, 4 s, 8 s then fail the read.
- A decode failure, an unknown discriminator, a recipient/vault list that differs from config, or a missing Mayhem sweep
  **fails that metric's read** (error naming the account/tx); it never writes zero.
- Tests: `export ORION_TEST_DATABASE_URL='postgresql://orion_dev@/orion_test?host=/var/run/postgresql'`;
  `npx vitest run --maxWorkers=2` (rerun load-sensitive files alone at `--maxWorkers=1`); `npm run typecheck`. No network
  in any test; fixtures under `tests/fixtures/pump/` only.
- Commit with explicit `git add <paths>`, never `-a`; commit messages carry the task's sub-ticket ID. Implementers never
  use the network, ssh, a `.env`, or a live DB.

## Plan decisions (refinements of the spec, no scope change)

1. **PumpSwap is two metrics**, `flow_usd.pumpswap_fees_sol` (WSOL claims, token SOL) and `flow_usd.pumpswap_fees_usdc`
   (USDC claims, usdNative), so each row has one token and `data reprice` stays correct; the income statement shows them
   as one revenue line `pumpswap` via two lines `pumpswap_sol` / `pumpswap_usdc` (spec §6's single line split by token).
   Other-mint claims are counted in the detail, not valued (spec M10).
2. **USDC at par** (usdNative), as Lighter's USDC series; no USDC/USD multiplication on Solana lines.
3. **Resumable backfill:** in a backfill run (`ctx.backfillDays` set) an adapter skips any day older than the revision
   window that already has a live row of its own metric, so a killed ~12 h job resumes where it stopped. Routine runs
   are unchanged (revision 3 days).
4. **Curve backfill walks the vault sweeps once**: `total_claimed(B) = total_claimed(now) − Σ SweepBuyback amounts in
   [B, now)` over the 8 vaults, one backward pass for the whole window (not per day), lamports at B from each vault's last
   tx before B.
5. **Burn purge needs a day bound:** `data purge` gains `--until <YYYY-MM-DD>`; with it, a configured metric's current
   source type may be purged for rows observed on or before that day (the burn rows are labelled `contract_state`, the
   same as live ones). Without `--until` the existing refusal stands.
6. **SOL ref `valid_from` 2026-10-16** (one day before `history_start`, so day 10-17's 24 hours are inside).

## Review Focus

1. **A day whose boundary block is skipped or empty** (`blockSignature` null): the boundary moves to the next produced
   slot, never to a run-time instant; two adjacent days never share or drop a transaction. Test in Task 1.
2. **The pump.fun recipient rotation (as on 2026-11-25):** a Global/GlobalConfig list that differs from pump.yaml's
   fails the read by name; a backfill day before a configured `valid_from` of a destination (e.g. C1oVom's WSOL ATA,
   2026-11-25 21:10Z) is not written and never zero. Test in Tasks 3-4.
3. **App-fee non-fee inflows:** the 5M USDC treasury top-up and the ~$1.0M/day reward payouts into `4iWr1P…` are
   excluded; only KfHbT5-signed USDC inflows count. Test in Task 6 with the real 12-05 transactions.
4. **A Terminal day with no sweep** (12-04): revenue = ΔJ5XGH + ΔDoAsx only, and a negative day (cashback top-up larger
   than fees) is written as measured with an `AdapterWarning`. Test in Task 5.
5. **PUMP's stored price hours after the budget change:** 32 reads must not change any hour that priced with 8 (the
   newest swap is still the one used); the 11-30T06:00 crowd case prices. Test in Task 2.

---

### Task 1: Solana ingest reader, day boundaries, fixtures — RET-264

**Files:**
- Create: `src/ingest/solana/reader.ts`, `src/ingest/solana/boundary.ts`, `tests/ingest/solana.reader.test.ts`,
  `tests/fixtures/pump/README.md` (+ fixture JSON, controller step 0)
- Modify: `src/ingest/transport/solana.ts` (export the price transport's `slotAt`/`blockSignature` for reuse; add
  `getMultipleAccounts` raw-data return if absent)

**Interfaces:**
- Produces: `interface SolanaReader { accounts(keys: string[]): Promise<({ lamports: number; owner: string; data: Buffer } | null)[]>; signaturesBetween(address: string, fromSig: string, untilSig: string): Promise<SolanaSignature[]>; transaction(sig: string): Promise<SolanaFullTx | null>; dayBoundary(dayMs: number): Promise<{ slot: number; signature: string }>; readonly stats: { requests: number } }`
  where `SolanaFullTx` adds `meta.preBalances`, `meta.postBalances`, `meta.logMessages`, `meta.innerInstructions` and
  `transaction.signatures` to the price layer's `SolanaTransaction`.
- Produces: `solanaReader(http: HttpTransport, url: string, opts?: { maxRps?: number; maxInFlight?: number; sleep?: (ms: number) => Promise<void> }): SolanaReader`
  (defaults 8 / 4; refuses a pump.fun host like `solanaPriceTransport`).
- `signaturesBetween` returns successful and failed signatures newest-first strictly before `untilSig` and down to and
  including `fromSig`, paging 1000 with `before`/`until`.
- Produces: `boundary.ts` `dayStartMs(iso: string): number`, `closedDays(nowIso: string, n: number): string[]`.

- [ ] **Step 0 (controller, before dispatch):** copy fixtures from the scoping raw files into `tests/fixtures/pump/`
  (no RPC URL in any file): Global + GlobalConfig + 8 BuybackVault account data (`raw/a/global_decoded.json` raw b64,
  `raw/a/vaults_snapshot_2.json`, `raw/b/globalconfig.json`), sweep tx `raw/a/sweep_buyback_tx.json`, claim tx
  `raw/b/claim_protocol_fees_tx_5E87J2.json` + 6 more claim txs from `raw/b/backfill_dw_claims.json`, Mayhem sweep
  `5mWpRNm1…` (`raw/d/p7_mayhem_sweeps.json`; fetch the full tx once), Terminal 12-04/05 (`raw/d/tx_GKFwoa_*.jsonl`,
  `p15`, `p17`), app fee 12-05 (`raw/d/tx_4iWr1P_2026-12-05.jsonl`, trimmed to ~40 txs incl. the top-up and 5 payouts,
  plus a `day-totals.json` with the full-day figures). README lists each file's source and the measured totals.
- [ ] **Step 1: Tests:** `'pages signatures between two boundaries'` (fake RPC, 2,300 sigs over 3 pages, both ends
  exact); `'a skipped boundary slot moves to the next produced block'` (Review Focus 1: slot 100 → -32007, 101 empty
  block, 102 → its first sig); `'adjacent days share no signature'`; `'429 backs off 1,2,4,8 s then fails'` (fake sleep);
  `'never more than 4 in flight and 8 per second'` (fake clock); `'refuses a pump.fun host before any request'`.
  Run: fail.
- [ ] **Step 2: Implement.** Run: pass; typecheck.
- [ ] **Step 3: Commit** `feat(solana): ingest reader with day boundaries and rate limit (<T1 ID>)`.

### Task 2: SOL/USD ref and the price read budget — RET-265

**Files:**
- Modify: `prices.yaml`, `src/prices/offchainMethods.ts` (`MAX_PRIMARY_TX` 8 → 32; `vaultReserves` error text says
  "pool vaults", not "PumpSwap"), `tests/prices/offchainMethods.test.ts`, `tests/prices/config.test.ts`

**Interfaces:**
- Produces ref (exact YAML):
  ```yaml
  "solana:mainnet/So11111111111111111111111111111111111111112":
    symbol: SOL
    decimals: 9
    chain: solana
    valid_from: "2026-10-16"
    primary: { kind: solana_vaults, base_vault: "DQyrAcCrDXQ7NeoqGgDCZwBvWDcYmFCjSb9JtteuvPpz", quote_vault: "HLmqeL62xR1QoZ1HKKbXRrdN1p3phKpxRMb2VVopvBBz", usd_feed: "0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6" }
    check: { kind: meteora_dlmm, pair: "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6", usd_feed: "0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6", tolerance_pct: 2 }
  ```
  with a comment citing spec §5 / M13 (Raydium AMM v4 `58oQCh…`, $9.8M; Meteora $2.4M).

- [ ] **Step 1: Tests:** `'prices an hour past 8 non-swap txs on the quote vault'` (Review Focus 5: 9 successful
  txs without both vaults in postTokenBalances, then a swap → priced from the swap); `'the newest swap still wins when
  it is within the first 8'` (same price and detail as before); `'32 non-swaps → read_budget_spent'`; `'a WSOL/USDC
  Raydium pool prices SOL'` (base mint So111…, quote USDC, raw 78854e9 / 4888883e6 → 61.999…); config test loads the
  new ref. Run: fail.
- [ ] **Step 2: Implement.** Run: pass. `git diff --stat tests/report/golden tests/agent/golden` empty.
- [ ] **Step 3: Commit** `feat(prices): SOL/USD ref (Raydium v4, Meteora check); Solana read budget 32 (<T2 ID>)`.

### Task 3: pump decoders and `pump.curve_fees_daily` — RET-266

**Files:**
- Create: `src/ingest/solana/pumpDecode.ts`, `src/ingest/adapters/pump.ts`, `tests/ingest/adapters.pump.test.ts`
- Modify: `src/ingest/adapters/registry.ts` (register `pumpAdapters`), `src/report/sourceTypes.ts`
  (`'pump.curve_fees_daily': 'contract_state'`)

**Interfaces:**
- Consumes: Task 1 `SolanaReader`, `closedDays`.
- Produces (pumpDecode.ts): `decodeGlobal(data: Buffer): { feeRecipients: string[]; buybackFeeRecipients: string[]; buybackBps: number; reservedFeeRecipients: string[] }` (pump IDL order; fails on discriminator);
  `decodeAmmGlobalConfig(data): { protocolFeeRecipients: string[]; buybackBps: number }`;
  `decodeBuybackVault(data): { totalClaimed: bigint; totalClaimedToken1: bigint; totalClaimedToken2: bigint }`;
  `parseClaimEvents(tx: SolanaFullTx): { recipient: string; destination: string; mint: string; amount: bigint }[]`
  (every `Program data:` log whose base64 starts with `83a3d1707b8569eb`; length ≠ 121 → throw);
  `sweepBuybackAmounts(tx): Map<string /*vault*/, bigint>` (lamport outflow of each vault in the tx);
  `SOL_MINT = 'So11111111111111111111111111111111111111112'`, `USDC_MINT` re-exported.
- Produces adapter `pump.curve_fees_daily`, params `global` (contract name), `vaults` (list of 8 contract names),
  `sweeper` (contract name, `4zmJQ6…`), `days` (default 3). Returns `daily_series`, token SOL
  (`solanaTokenRef(SOL_MINT)`, symbol SOL, decimals 9), points `{ day, value: sol × meanPrice(day), amount: sol, slice: { vault_inflow_lamports, buyback_bps, boundary_slots } }`.
- Algorithm: read Global + vaults now (one `accounts` call); vault list ≠ config → throw `pump: Global
  buyback_fee_recipients differ from config (rotation?)`. `S(B) = Σ_v total_claimed(B) + lamports(B)`;
  `total_claimed(B)` per decision 4; `lamports(B)` = the vault's postBalance in its last tx before B
  (`signaturesBetween(vault, …, B)` newest one). `sol(d) = (S(B(d+1)) − S(B(d))) × 10000 / buybackBps / 1e9`. Unpriced
  day (fewer than 24 SOL hours) skipped and named in detail, as PUMP's burn adapter. Decision 3 applies.

- [ ] **Step 1: Tests** (fixtures): `'decodes Global: 8 vaults, buyback 5000'`; `'decodes a vault: total_claimed
  240592492177975'`; `'a sweep tx moves lamports out of a vault and the counter accounts for it'`; `'curve fee = vault
  inflow × 10000/bps'` (synthetic: S(B0)=10 SOL, S(B1)=3,435.6 SOL, bps 5000 → 6,851.2 SOL; price 56.2869 → $385,630.0);
  `'bps read on chain: 4000 → × 2.5'`; `'a vault list that differs from config fails by name'` (Review Focus 2);
  `'an unknown vault discriminator fails, never zero'`; `'a backfill skips stored days outside the revision window'`
  (decision 3). Run: fail.
- [ ] **Step 2: Implement.** Run: pass; typecheck.
- [ ] **Step 3: Commit** `feat(pump): curve_fees_daily from BuybackVault counters (<T3 ID>)`.

### Task 4: `pump.pumpswap_fees_daily` (two metrics) — RET-267

**Files:**
- Modify: `src/ingest/adapters/pump.ts`, `src/report/sourceTypes.ts` (`'pump.pumpswap_fees_daily': 'log_scan'`),
  `tests/ingest/adapters.pump.test.ts`

**Interfaces:**
- Consumes: Task 1 reader; Task 3 `parseClaimEvents`, `decodeAmmGlobalConfig`.
- Produces adapter `pump.pumpswap_fees_daily`, params `global_config`, `claimer` (C1oVom), `scan_account` (its WSOL ATA
  `AKJRX…`), `recipients` (8 names), `mint` (`sol` | `usdc`), `valid_from` (ISO instant, `2026-11-25T21:10:00Z`),
  `days` (3). `usdNative(params) === (params.mint === 'usdc')`.
  - `sol`: token SOL, amount = Σ WSOL claim amounts / 1e9 × 10000 / (10000 − bps), value × mean SOL price.
  - `usdc`: token USD, value = Σ USDC claim amounts / 1e6 × 10000 / (10000 − bps).
  - Only events whose `recipient` is a configured PumpSwap recipient and whose `destination` is the claimer count; the
    native-SOL claims (mint `111…1`, the curve's recipient half) and other mints are counted in `slice.other_mints`,
    not valued. A day starting before `valid_from` is not written.
- Recipient list from GlobalConfig ≠ config → throw (Review Focus 2).

- [ ] **Step 1: Tests:** `'parses tx 5E87J2: recipient index, mint, amount'` (values from the fixture README);
  `'a 120-byte event with the claim discriminator throws'`; `'WSOL and USDC split into the two metrics, grossed up by
  10000/(10000−5000)'`; `'native SOL and other mints are not valued and are counted'`; `'a day before valid_from is not
  written, never 0'`; `'12-05 fixture day totals 1,326.2 WSOL and 11,609 USDC before gross-up'` (from `day-totals.json`,
  ±0.1). Run: fail.
- [ ] **Step 2: Implement.** Run: pass.
- [ ] **Step 3: Commit** `feat(pump): pumpswap_fees_daily from ClaimProtocolFees events (<T4 ID>)`.

### Task 5: `pump.mayhem_fees_daily` and `pump.terminal_fees_daily` — RET-268

**Files:**
- Modify: `src/ingest/adapters/pump.ts`, `src/report/sourceTypes.ts` (`mayhem`: `log_scan`, `terminal`:
  `contract_state`), `tests/ingest/adapters.pump.test.ts`

**Interfaces:**
- Produces `pump.mayhem_fees_daily`, params `global`, `reserved` (8 names), `agent` (Gygj9…), `days` (3). Day d = the
  `SweepFees` tx (log `Instruction: SweepFees`) signed by `agent` with block time exactly (d+1) 00:00:00Z; amount = Σ
  lamport + WSOL decrease of the reserved recipients and their WSOL ATAs in that tx. Found by
  `signaturesBetween(agent, B(d+1), B(d+1)+60 s)`. None, more than one, or not at 00:00:00Z → throw naming the day.
  Token SOL.
- Produces `pump.terminal_fees_daily`, params `fee_wallet` (J5XGH…), `cashback` (DoAsx…), `treasury` (GKFwoa…),
  `buyback` (78hoB…), `days` (3). `sol(d) = ΔJ5XGH(d) + ΔDoAsx(d) + Σ sweeps(d)` where balances at B are each wallet's
  last-tx postBalance before B and sweeps = J5XGH's lamport transfers to treasury and buyback in [B(d), B(d+1)) (from
  the treasury's and buyback's signatures, which are low-traffic). Negative `sol` → written + `AdapterWarning`
  `pump:terminal_negative:<d>`. Token SOL.

- [ ] **Step 1: Tests:** `'mayhem 12-03 = 723.692702762 SOL from tx 5mWpRNm1'`; `'no sweep at 00:00Z fails, never 0'`;
  `'a sweep at 00:00:07Z fails'`; `'terminal 12-05 = 443.69 SOL, 12-04 = 352.98 SOL'` (fixtures, ±0.01); `'a day with no
  sweep is balances only'` (Review Focus 4); `'a negative day is written and warns'`. Run: fail.
- [ ] **Step 2: Implement.** Run: pass.
- [ ] **Step 3: Commit** `feat(pump): mayhem and terminal fee lines (<T5 ID>)`.

### Task 6: `pump.app_fees_daily` — RET-269

**Files:**
- Modify: `src/ingest/adapters/pump.ts`, `src/report/sourceTypes.ts` (`log_scan`), `tests/ingest/adapters.pump.test.ts`

**Interfaces:**
- Produces `pump.app_fees_daily`, params `fee_wallet` (KfHbT5…), `scan_account` (`4iWr1P…`, a USDC token account),
  `valid_from` (`2026-10-19T20:17:00Z`), `days` (3). `usdNative` true. Value = Σ over txs in [B(d), B(d+1)) signed by
  `fee_wallet` of the USDC increase of `scan_account` (post − pre token balance, USDC mint only). Slice: `sweeps`,
  `excluded_inflows` (count and USDC of non-fee-wallet inflows). `scan_account`'s mint ≠ USDC → throw.

- [ ] **Step 1: Tests:** `'counts only fee-wallet-signed USDC inflows'` (Review Focus 3: fixture top-up 5,000,000 USDC
  and 5 payouts excluded, listed in `excluded_inflows`); `'trimmed 12-05 fixture sums to its README figure'`;
  `'a day before valid_from is not written'`; `'a non-USDC scan account fails'`. Run: fail.
- [ ] **Step 2: Implement.** Run: pass.
- [ ] **Step 3: Commit** `feat(pump): app_fees_daily from fee-wallet USDC sweeps (<T6 ID>)`.

### Task 7: Burn adapter without history; `data purge --until` — RET-270

**Files:**
- Modify: `src/ingest/adapters/solana.ts` (remove the `history` block and its detail text; `validateParams` for
  `solana.supply_burn_daily` refuses `history` with `history was removed in R6 (RET-22): DefiLlama is not read`),
  `src/db/purge.ts`, `src/cli/commands/data.ts`, `tests/ingest/adapters.solana.test.ts`, `tests/db/purge.test.ts`

**Interfaces:**
- `PurgeOptions.until?: string` (YYYY-MM-DD). With `until`, rows with `observed_at < until + 1 day` only; the configured
  metric's current source type is then allowed. `--until` without `--metric` is refused. Export and counts unchanged in
  shape (`lastDay` ≤ until).

- [ ] **Step 1: Tests:** `'a history param is refused at validation'`; `'days before the first reading are absent'`
  (no HTTP call: fake http throws on any URL); the existing DefiLlama-history tests are deleted; purge: `'--until purges
  only rows on or before the day'`, `'--until allows the current source type'`, `'without --until the current source
  type is still refused'`. Run: fail.
- [ ] **Step 2: Implement.** Run both files: pass.
- [ ] **Step 3: Commit** `feat(r6): burn adapter drops DefiLlama history; purge --until (<T7 ID>)`.

### Task 8: PUMP config, income statement and the re-pins — RET-271

**Files:**
- Modify: `assets/pump.yaml`, `src/report/parity.ts` (pump pairs), `tests/assets/pump.ingest.test.ts`,
  `tests/assets/r1-third-party.test.ts` (drop `pump:flow_usd.llama_revenue` from `DEFILLAMA_ALLOWED`; the set becomes
  empty), `tests/report/golden/v2-report-13.json` (+ v1 if it reads PUMP), `tests/agent/golden/packs-13.json`,
  `tests/agent/packGolden.test.ts`, `tests/report/incomeStatement.test.ts`, `tests/report/parity.test.ts`,
  `tests/config/load.test.ts` (listing bar), `tests/report/priceBasis.test.ts`

**Interfaces (YAML, exact):**
- `contracts` added (names → addresses from spec §2): `pump_global`, `buyback_vault_1..8`, `vault_sweeper`,
  `amm_global_config`, `fee_claimer`, `fee_claimer_wsol`, `pfr_1..8`, `mayhem_reserved_1..8`, `mayhem_agent`,
  `terminal_fee`, `terminal_cashback`, `terminal_treasury`, `terminal_buyback`, `app_fee_wallet`, `app_fee_usdc_in`,
  `buyback_wallet` (2ifjK…).
- Metrics added (flow, daily, staleness 4, `revision_days` 3 if the schema has it per metric, else adapter `days: 3`):
  `flow_usd.curve_fees` (**critical**), `flow_usd.pumpswap_fees_sol`, `flow_usd.pumpswap_fees_usdc`,
  `flow_usd.mayhem_fees`, `flow_usd.terminal_fees`, `flow_usd.app_fees` — params per Tasks 3-6.
- Levels: `burn_wallet_a_pump`/`burn_wallet_b_pump` removed from config (rows stay); added
  `buyback_wallet_pump` (owner_balance of `buyback_wallet`) and `terminal_buyback_wallet_pump` (`terminal_buyback`),
  same shape as the removed ones.
- Removed: `flow_usd.llama_revenue`; `history` params on `flow_usd.buyback` / `flow_tokens.buyback`.
- `income_statement` per spec §6 with decision 1 (`pumpswap_sol`, `pumpswap_usdc` lines), `history_start:
  "2026-10-17"`, lines' `started`: pumpswap `"2026-11-26"`, app `"2026-10-20"`, others `"2026-10-17"`.
- If the loader refuses a shape (e.g. a `not_measured` revenue line next to measured ones): stop with NEEDS_CONTEXT, do
  not change the schema.

- [ ] **Step 1: Write the config; run PUMP + report tests; they fail on the pins.**
- [ ] **Step 2: Re-pin on purpose** (old → new in the commit message): config hash, PUMP golden entries, pack holder
  metrics, parity pairs (revenue lines and `buyback`), listing bar. `python3 tools/phase3-proof/flatdiff.py` on the
  goldens' other 12 assets: zero differences. Any non-PUMP change → stop (NEEDS_CONTEXT).
- [ ] **Step 3: Full suite + typecheck green;** `grep -n 'llama' assets/pump.yaml` shows only `external_ids`;
  `orion asset validate pump` → ok.
- [ ] **Step 4: Commit** `feat(pump): revenue first-party from Solana fee drains; DefiLlama retired (<T8 ID>)`.

### Task 9: Backfill runner, acceptance tool, release docs — RET-272

**Files:**
- Create: `tools/phase3-proof/r6-backfill.sh`, `tools/phase3-proof/r6_check.py`, `tools/phase3-proof/r6_acceptance.py`,
  `tools/phase3-proof/test_r6.py`, `tools/phase3-proof/r6-allowlist.json`
- Modify: `tools/phase3-proof/README.md` (R6), `docs/superpowers/notes/2026-11-12-orion-phase3-followups.md` (R6 closed /
  carried: Terminal −27%, burn +25% vs buyback halves, ~13% not measured), spec Status line, `docs/deploy.md` R6 block

**Interfaces:**
- `r6-backfill.sh <env> [--expect-purge <n>] [--fake <dir>]`, r5's shape (r3-lib.sh, gates, `STOP:` lines):
  1. refuse inside the backfill gate / RPC quiet windows (00:30-02:00Z, 13:00-14:30Z);
  2. `job run-now backfill-prices --from 2026-10-16 --to <today> --refs solana:mainnet/So111…112`, then PUMP
     `--from 2026-11-30 --to 2026-12-01`; wait;
  3. one `job run-now backfill pump --metric <m> --backfill-days <days since 2026-10-17>` per revenue metric, cheapest
     first (mayhem, terminal, pumpswap ×2, curve, app); each waited for; rerunnable (decision 3);
  4. `job run-now backfill pump --metric flow_usd.buyback --metric flow_tokens.buyback --backfill-days <days since 11-29>`;
  5. verify over `sql-ro`: one live row per day per metric from its `started` to yesterday; `flow_usd.buyback` has 11-30;
  6. purge `flow_usd.llama_revenue` (all) and `flow_usd.buyback`, `flow_tokens.buyback` `--source-type contract_state
     --until 2026-10-17`: counts, dry run, typed `yes`, export, verify none left.
- `r6_acceptance.py <report> <dl-devref> <window>`: per day, each line vs the scoping figures and DefiLlama children
  (DEV-REF), coverage %, burn vs buyback halves; reports, fails only on a missing day.

- [ ] **Step 1: Scripts with `--fake` fixtures; `python3 -m unittest tools/phase3-proof/test_r6.py`.**
- [ ] **Step 2: Docs.**
- [ ] **Step 3: Full suite + typecheck green.**
- [ ] **Step 4: Commit** `tools/docs(r6): backfill runner, acceptance, release notes (<T9 ID>)`.

### Task 10: Proof on a prod copy and the sign-off table (controller) — RET-273

Controller steps only (prod, network, DEV-REF pulls): implementers skip.

- [ ] **Step 1:** `tools/phase2-proof/prod_copy.py` → copy; old release `orion-2026.12.01.1` vs branch for day D;
  new side after the backfill + purge on the copy (Solana live, outside the quiet windows; record RPC calls and the
  nightly's duration). Re-pin purge counts from prod `sql-ro` (scoping: 552 llama rows; burn rows ≤ 10-17).
- [ ] **Step 2:** `flatdiff.py` for the 12 other assets: zero differences; every stored PUMP price hour identical except
  the refilled 11-30T06:00. PUMP before/after: revenue by line, coverage, holder flow, window label, listing bar.
- [ ] **Step 3:** `r6_acceptance.py` vs a saved DefiLlama dev-only pull, 12-03 → D; flag the open items (Terminal gap,
  burn vs halves), not tuned to.
- [ ] **Step 4:** Post the sign-off table to RET-22 and stop for Mike: stage (deploy, `r6-backfill.sh stage`) → one
  soak nightly (no failed sources; nightly duration and calls) → Mike's go → prod (`r6-backfill.sh prod`, purge on his
  approval) → tag, push (HTTPS).

## Self-review notes

- Spec coverage: §4 lines → T3 (curve), T4 (PumpSwap), T5 (Mayhem, Terminal), T6 (app); rotation detector → T3/T4;
  decode-fails-loud → T3-T6; revision 3 → every adapter's `days`; RPC ≤ 8/s → T1; §5 → T2; §6 → T8; §7.1 purge → T7
  (`--until`) + T9; §7.2 → T7; §7.3 backfill → T9 (decision 3 for resumability); §7.4 → T9 step 2; §7.5 → T2 + T9;
  §7.6 monitors → T8; §8.3-8.4 → T10.
- The burn rows' DefiLlama days are purged after `flow_usd.buyback`'s 11-30 refill (T9 order) so the refill job never
  sees a missing-history window it would try to fill (the history path is gone anyway; T7 test).
- Types: `SolanaReader`/`SolanaFullTx` (T1) are the only reader types T3-T6 use; `parseClaimEvents` is defined in T3's
  file and consumed by T4.
