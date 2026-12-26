# Orion Phase 3 R8: retire the third-party sources — Implementation Plan

Linear: RET-24

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** No DefiLlama, llama.box, CoinGecko or Jupiter read can exist in Orion's live code or config, and no stored figure
derives from one.

**Architecture:** Two releases. Release A (Tasks 1-7) adds a retired-host refusal to the config loader, removes the one-time
CoinGecko commands, extends `rebuild-supply-levels` to the unlock rows, then deletes the source types and slugs. Release B
(Tasks 8-9) is one breaking migration on its own branch, merged only after Release A is on prod.

**Tech Stack:** TypeScript (Node 26, vitest, zod), Postgres 18, Python 3 (`orion-remote`, proof tools).

**Spec:** `docs/superpowers/specs/2026-12-26-orion-phase3-r8-retire-third-party-design.md` (approved by Mike 2026-12-26, J1-J4).

**Base:** `main` `839f15b`. Branch `ret-24-retire-third-party`, worktree `.worktrees/ret-24-retire-third-party` (own `npm ci`).

## Global Constraints

- Retired hosts, and any subdomain of them: `llama.fi`, `llama.box`, `coingecko.com`, `jup.ag`. The list lives only in
  `src/config/retiredHosts.ts`. Vendor names in comments and docs are allowed; hosts are not (in `src/` and `assets/`).
- No report field or value changes for any asset. `incomeStatement.provenance.thirdParty` stays in the payload as `[]`.
- The rung names `third_party` and `market_data` stay in `SourceType` and in `SOURCE_TYPES` (`src/db/purge.ts`).
- Release A has no migration, and the previous release must still run on the database after it.
- Never edit migrations `0001`-`0008`: they are checksummed.
- Tests: `export ORION_TEST_DATABASE_URL='postgresql://orion_dev@/orion_test?host=/var/run/postgresql'`;
  `npx vitest run --maxWorkers=2`; `npm run typecheck`; `npm run lint:promises`; `bash scripts/provision/test/run.sh` with
  `~/.local/bin` on `PATH`.
- Baseline on `839f15b` (2026-12-26): vitest 2,648 passed, 6 failed, 1 skipped. The 6 are 5-second timeouts under load in
  `tests/db/purge.test.ts`, which passes 25/25 alone (`--maxWorkers=1`). Provision: 357 passed, 1 failed (`shellcheck -x
  dev-postgres.sh`). Report anything else.
- Commit with explicit `git add <paths>`; each message carries the task's sub-ticket ID. Implementers never use the network,
  ssh, a `.env` or a live database.

## Plan decisions

1. **P1. Test fixtures move before the types go.** Task 4 takes shared test fixtures off the retired types while the types
   still exist, so Task 5's diff is the removal itself and the suite is green at every commit.
2. **P2. The unlock counts are an extra key.** `SupplyRebuildResult` keeps its shape and gains an optional `unlocks`.
3. **P3. A LIT or PUMP `--yes` touches only unlock rows.** Checked on stage 2026-12-26: 0 circulating-supply rows to rebuild on
   either asset (74 and 33 unchanged). The runbook checks it again before `--yes`.
4. **P4. Release B gets its own branch and PR.** Merging `0009` with Release A would make Release A breaking.

## Review Focus

1. A retired host hidden in a citation, a nested adapter param, a percent-encoded query or `external_ids` is refused at load.
2. An unlock rebuild interrupted or run twice never leaves two active rows at one `observed_at`, and never a gap.
3. Two DefiLlama rows on the same day (LIT 2026-10-16 has 3) each get their own replacement at their own time.
4. An asset whose `unlocks_next_year` is not on `schedule.unlocks_next_year` (a constant, a derived metric) is left alone.
5. Migration `0009` on a database where a kept row points at a target rolls back whole, with the column still there.

---

### Task 1: Retired hosts refused at load — RET-375

**Files:**
- Create: `src/config/retiredHosts.ts`
- Modify: `src/config/schema.ts:160` (beside the `sourceIssues` loop)
- Test: `tests/config/retiredHosts.test.ts`, `tests/app/proposals.test.ts`, `tests/agent/tools.test.ts`

**Interfaces:**
- Produces:
  - `RETIRED_HOST: RegExp` = `/(^|\.)(llama\.(fi|box)|coingecko\.com|jup\.ag)$/`
  - `retiredHostsIn(value: unknown): string[]`: every retired host named in any string or object key inside `value`, lowercased,
    without a trailing dot, unique, in order found
  - `retiredHostIssues(asset: { external_ids: Record<string, string>; metrics: SourceBearingAsset['metrics'] }): string[]`

- [ ] **Step 1: Write the failing tests.** Move `strings`, `decoded` and the host cases of `tests/assets/r1-third-party.test.ts`
  into `retiredHosts.test.ts` and add these:

```ts
it.each(['https://api.coingecko.com/api/v3', 'https://PRO-API.coingecko.com/x', 'https://lite-api.jup.ag/price', 'https://jup.ag'])('flags %j', (s) => {
  expect(retiredHostsIn(s)).toHaveLength(1);
});
it.each(['coingecko', 'https://notcoingecko.com/x', 'https://coingecko.com.example/x', 'JUP', 'https://xjup.ag/'])('does not flag %j', (s) => {
  expect(retiredHostsIn(s)).toEqual([]);
});
```

  Load tests, each through `parseAssetYaml` with and without a `prices` map: an `http_json` url, an `http_json` cross-check url, a
  `schedule.unlocks_next_year` `citation.url`, and an `external_ids` value. Each throws `invalid_asset_config` with a message containing
  `metrics.<key>.source: names the retired host <host> (Phase 3 R8)`, `metrics.<key>.cross_checks.<i>.source: ...` or
  `external_ids.<key>: ...`. One test each for a proposal refused at filing (`tools.test.ts`) and at approval (`proposals.test.ts`).
- [ ] **Step 2: Run them; they fail** (`npx vitest run tests/config/retiredHosts.test.ts`: module not found).
- [ ] **Step 3: Implement**, called unconditionally beside `sourceIssues` in `schema.ts`. An asset that names no such host loads
  exactly as before.
- [ ] **Step 4: Run** the three test files, then the full suite. Only baseline failures remain.
- [ ] **Step 5: Commit** `feat(config): refuse retired hosts at load (<ID>)`.

### Task 2: One-time CoinGecko commands removed — RET-376

**Files:**
- Delete: `src/db/reprice.ts`, `src/db/priceLevels.ts`, `tests/db/reprice.test.ts`, `tests/db/priceLevels.test.ts`, `tests/cli/reprice.cli.test.ts`
- Modify: `src/cli/commands/data.ts`, `src/db/purge.ts`, `scripts/provision/files/orion-remote`,
  `scripts/provision/test/test_orion_remote.py`, `tests/db/purge.test.ts`, `tests/release/orionRemote.test.ts`

**Interfaces:**
- Produces: `REFUSED_ROWS_EXIT = 3` in `data.ts`, replacing `REPRICE_REFUSED_EXIT`. `purgeMetrics` keeps its signature.

- [ ] **Step 1: Write the failing tests.** CLI: `data reprice crv`, `data rebuild-price-levels vvv` and `data purge-prices --source coingecko`
  each fail as an unknown command. `test_orion_remote.py`: each is `Refused`, and the usage text names none of them.
- [ ] **Step 2: Run them; they fail.**
- [ ] **Step 3: Remove** the three commands and their output helpers; `purgePrices`, `planPricesPurge`, `PRICES_RUN_LOCK` and
  `unreplacedPriceLevels` in `purge.ts`; the three verbs, `PRICE_SOURCE_RE` and their help text in `orion-remote`. Keep
  `data purge`, `data compare-usd`, `data rebuild-supply-levels`, `unreplacedSupplyLevels` and the daemon's `PRICES_LOCK`.
- [ ] **Step 4: Run** the full suite and `scripts/provision/test/run.sh`. Only baseline failures remain, and
  `git grep -nE "priceLevels|reprice\.js|purgePrices" src tests` prints nothing.
- [ ] **Step 5: Commit** `refactor(data): drop the finished CoinGecko one-time commands (<ID>)`.

### Task 3: Unlock rows rebuilt from the cited schedule — RET-377

**Files:**
- Modify: `src/db/supplyLevels.ts`, `src/cli/commands/data.ts` (output and help text)
- Test: `tests/db/unlockRebuild.test.ts` (new), `tests/cli/supplyLevels.cli.test.ts`

**Interfaces:**
- Consumes: the source handler for `adapter` sources (`getSourceHandler`), `fetchedProvenance`, `insertObservation`.
- Produces: `SupplyRebuildResult.unlocks?: { metric: 'unlocks_next_year'; rows: number; rebuilt: number; unchanged: number;
  refused: { id: number; observedAt: string; reason: string }[]; kept: { id: number; observedAt: string; reason: string }[] }`,
  present only when the asset's `unlocks_next_year` source is the adapter `schedule.unlocks_next_year`.

- [ ] **Step 1: Write the failing tests**, with LIT's and PUMP's real `unlocks_next_year` blocks and seeded `third_party` rows:
  - LIT at `2026-10-16T13:53:08.539Z` → `125000000` (9 of 36 tranches due); at `2026-11-07T00:45:54.789Z` → `138888888.8888889`
    (10 due). PUMP at `2026-10-16T20:13:25.734Z` → `82500000000`. All with `toBeCloseTo(x, 3)`.
  - Three LIT rows on 2026-10-16 give three new active rows at the same three `observed_at`; the old ones are superseded.
  - The new row has source type `disclosure`, method `disclosed`, the citation url and quote from the config, `fetched_at` = now, and
    `locator.rebuilt = { at, release, from_id }`.
  - A dry run writes nothing. A second `--yes` reports `rows: 0, rebuilt: 0`. A `disclosure` row counts as `unchanged`; a row of any
    other rung is `kept`.
  - A constant `unlocks_next_year` gives no `unlocks` key and its rows are untouched.
  - No RPC or HTTP call is made for the unlock part, using transports that throw. An existing circulating-supply test still passes unchanged.
  - Then `purgeMetrics` with `sourceType: 'third_party'` deletes exactly the superseded rows, and `latestLevel` at each old
    `observed_at` returns the rebuilt value.
  - CLI: a refused unlock row exits 3.
- [ ] **Step 2: Run them; they fail** (`unlocks` is undefined).
- [ ] **Step 3: Implement.** Call the configured source through its handler with `nowIso` = the row's `observed_at`. Write inside the
  same run lock, one transaction per day, with the existing re-check that the old row is still active (`rebuild_conflict`).
- [ ] **Step 4: Run** `tests/db/unlockRebuild.test.ts tests/db/supplyLevels.test.ts tests/cli/supplyLevels.cli.test.ts`, then the full suite.
- [ ] **Step 5: Commit** `feat(data): rebuild unlock rows from the cited schedule (<ID>)`.

### Task 4: Test fixtures off the retired types — RET-378

**Files:**
- Modify: `tests/helpers/ingestAsset.ts`, `tests/helpers/agentWorld.ts`, `tests/fixtures/aero.yaml`, `tests/fixtures/hype.yaml`, and each
  test that configures `coingecko`, `defillama` or `defillama_share` while testing something else

**Interfaces:**
- Produces: `INGEST_ASSET_YAML` without a retired type. Its `price_usd` and `circulating_supply` become `http_json` reads of
  `https://api.example.test/market` (paths `price`, `circulating`). The loader refuses `http_json` as the primary of a required
  metric, so where that bites, use an existing test-registered adapter instead. The `flow_usd.fees` cross-check goes.

- [ ] **Step 1: List the users:** `git grep -lE "type: ?['\"]?(coingecko|defillama|defillama_share)\b" tests`. Sort each file into
  "only tests a retired type" (Task 5 deletes it) or "uses it as a stand-in" (this task moves it). Put the list in the report.
- [ ] **Step 2: Move the stand-ins.** No file in `src/` changes. An assertion may change only where it names the source id, host
  or rung. A test that needs an API daily series uses a first-party adapter that returns `daily_series`.
- [ ] **Step 3: Run** the full suite: the same number of tests as before this task, and only baseline failures.
- [ ] **Step 4: Commit** `test: move shared fixtures off the retired source types (<ID>)`.

### Task 5: Source types, adapter and slugs deleted — RET-379

**Files:**
- Delete: `src/ingest/sources/coingecko.ts`, `defillama.ts`, `defillamaShare.ts`, and the tests that only cover them
- Modify: `src/config/{sources,load}.ts`, `src/ingest/{sourceId,run,apiFlow,tokenBackfill}.ts`, `src/ingest/sources/registry.ts`,
  `src/ingest/transport/http.ts`, `src/ingest/adapters/lit.ts`, `src/provenance/locator.ts`,
  `src/report/{sourceTypes,incomeStatement}.ts`, `src/levels/levels.ts`, `src/registry/actions.ts`,
  `src/cli/commands/asset.ts`, `src/daemon/jobs/nightlyReport.ts`, `src/db/prices.ts` and every
  `coingeckoId:` literal, the 13 `assets/*.yaml`, `tools/sources-register/generate.ts`, `docs/ops/sources-register.md`
- Test: `tests/config/retiredTypes.test.ts` (new), `tests/meta/retiredHosts.grep.test.ts` (new), `tests/assets/r1-third-party.test.ts`

**Interfaces:**
- Consumes: `retiredHostsIn` (Task 1).
- Produces: `TokenInfo` without `coingeckoId`; `upsertToken` neither reads nor writes `coingecko_id`; `runLevels` keeps its
  signature. `apiBackfillDays`, `ResumeResult.backfillDays` and `refillShort` go, with their text in `asset.ts` and
  `nightlyReport.ts`: only a `defillama` source could set them, so for every asset they are already null and false.

- [ ] **Step 1: Write the failing tests.**
  - `retiredTypes.test.ts`: each of the three types, as a primary and as a cross-check, with and without `prices`, throws
    `invalid_asset_config`. `{ type: adapter, name: lit.unlocks_next_year }` is not a registered adapter.
  - `retiredHosts.grep.test.ts`: walk every file under `src/` and `assets/`, run `retiredHostsIn` on its text, and expect `[]` for
    every file but `src/config/retiredHosts.ts`. A planted string `https://api.llama.fi/x` in a temp file is reported.
  - In `r1-third-party.test.ts`: no asset has an `external_ids` key matching `/coingecko|defillama/`.
- [ ] **Step 2: Run them; they fail.**
- [ ] **Step 3: Delete.** Also: `coingeckoIssues` and its constants, `prefetchMarkets`, `withPrefetchedMarkets`, `coingeckoIds`,
  `MARKETS_BATCH`, `DEFILLAMA_REVISION_DAYS`, `defillamaUrlOf` and its skip in `tokenBackfill.ts`, `THIRD_PARTY_HOST`, the
  `third_party` inheritance in `typeOfSource`, and the `third_party:` flag in the income statement (`provenance.thirdParty` becomes a
  constant `[]`). Remove `coingecko`, `coingecko_diem` and `defillama` from every `external_ids`; keep `hyperliquid_*`.
- [ ] **Step 4: Regenerate the register** (`npx tsx tools/sources-register/generate.ts`). Drop the CoinGecko and DefiLlama terms sentence
  and "(Phase 3 removes DefiLlama)". No row may be added or lost.
- [ ] **Step 5: Run** every gate. `git diff --stat` shows no report golden changed.
- [ ] **Step 6: Commit** `feat!: delete the DefiLlama and CoinGecko source types (<ID>)`.

### Task 6: Docs and Release A runbook — RET-380

**Files:**
- Modify: `README.md`, `run-daily.sh` (comment), `scripts/provision/files/env.template`, `docs/ops/deploy.md`, `docs/ops/postgres.md`,
  `docs/superpowers/notes/2026-11-12-orion-phase3-followups.md` (mark the R8 items closed)

- [ ] **Step 1: README and env template:** no CoinGecko key or plan, no DefiLlama or CoinGecko as a source.
- [ ] **Step 2: `deploy.md` "Phase 3 R8 release A" block.** Prerequisite: R7 finished on the env (CRV `flow_usd.vote_incentives` has at
  least 190 days and `vote_incentive_run_rate_usd` 0 rows). Then, per env, in order, each step with its expected output and STOP rule:
  1. deploy; 13 assets load;
  2. `data rebuild-supply-levels lit`, then `pump`: circulating `rows: 0`; `unlocks.rebuilt` 32 and 30; `refused` empty;
  3. the same with `--yes`;
  4. `data purge <a> --metrics unlocks_next_year --source-type third_party`: 32 and 30 observations, all superseded;
  5. the same with `--yes`; note the export file and sha256;
  6. `sql-ro`: 0 `third_party` rows in `observations`.

  Say that no Sunday 10:30 UTC `staging_refresh` may fall between stage and prod, that `orion-host.sh` can be re-run any time later, and
  that `COINGECKO_*` can leave `.env` once prod is done.
- [ ] **Step 3: Correct the older sections:** mark the removed commands as historical, naming the last release that has them.
- [ ] **Step 4: Check** every command and flag against `src/cli/commands/data.ts` and `orion-remote`. Run the full suite.
- [ ] **Step 5: Commit** `docs(ops): Phase 3 R8 release A (<ID>)`.

### Task 7: Release A proof, stage and prod (controller) — RET-381

- [ ] **Step 1: Final whole-branch review** and its one fix wave, then the PR.
- [ ] **Step 2: Wait for R7** to be finished on prod, by Task 6's prerequisite check.
- [ ] **Step 3: Prod-copy proof.** Old release against the branch, all 13 assets, yesterday and 91 days back:
  `tools/phase3-proof/flatdiff.py` with an empty allowlist gives 0 differences. Run the rebuild and purge on the copy, then compare
  LIT and PUMP on 2026-10-20 and 2026-11-07: LIT's unlock figure moves by -7.14% and +0.07%, PUMP's by nothing, and no field outside
  dilution moves.
- [ ] **Step 4: Merge, tag, deploy stage,** run the block, and wait for one scheduled nightly with no failed source.
- [ ] **Step 5: Ask Mike for the prod go** with the proof table. On his go, run the same block on prod.

### Task 8: Migration 0009 — RET-382

**Files** (branch `ret-24-r8b-cleanup`, from Release A's head):
- Create: `src/db/pg/migrations/0009_retire_coingecko.sql`
- Modify: `tests/db/pg/migrate.test.ts`, `tests/cli/db.cli.test.ts` and other tests that pin schema 8, `docs/ops/deploy.md`

- [ ] **Step 1: Write the failing test** on a populated schema 8:
  - deleted: a superseded `flow_usd.fees` `log_scan` row fetched 2026-10-12, a chain of two such rows, and the two VVV seeds;
  - kept: the same row fetched `2026-11-19T00:00:00Z`; an active one; a superseded `flow_tokens.*` one; a superseded `pool_scan` one; a
    VVV `disclosure` price at 2026-09-18 whose detail does not name CoinGecko;
  - `tokens.coingecko_id` is gone and the token rows are intact;
  - a kept row pointing at a target makes the migration fail with nothing deleted and the column still there;
  - `applyMigrations` without `breaking` refuses it (`migration_breaking`); an empty database passes.
- [ ] **Step 2: Run it; it fails** (no migration 9).
- [ ] **Step 3: Write the migration.** The first line is `-- breaking`. The deletes, exactly:

```sql
DELETE FROM observations
 WHERE superseded_by IS NOT NULL AND starts_with(metric_key, 'flow_usd') AND source_type = 'log_scan'
   AND fetched_at < '2026-11-19T00:00:00Z';
DELETE FROM observations
 WHERE asset_id = 'vvv' AND metric_key IN ('price_usd', 'diem_price_usd') AND source_type = 'disclosure'
   AND observed_at = '2026-09-18T00:00:00Z' AND source_detail LIKE 'research pass 2026-09-18: CoinGecko%';
ALTER TABLE tokens DROP COLUMN coingecko_id;
```

- [ ] **Step 4: Run** every gate, with `codeRequires` now 9.
- [ ] **Step 5: `deploy.md` "Phase 3 R8 release B" block:** `sql-ro` counts of 1,650 and 2 before the switch (STOP on any other number),
  `deploy.sh <env> <tag> --breaking`, 0 and 0 after it, the dump's name, and that the only undo is Mike restoring that dump.
- [ ] **Step 6: Commit** `feat(db)!: 0009 drops the CoinGecko leftovers (<ID>)`.

### Task 9: Release B proof, stage and prod (controller) — RET-383

- [ ] **Step 1: Review** the branch and open its PR, marked "do not merge before Release A is on prod".
- [ ] **Step 2: Proof on a fresh prod copy** taken after Release A is on prod: 13 assets, yesterday and 91 days back, 0 differences.
  Run VVV for 2026-09-18 to 2026-09-20 and list what changes.
- [ ] **Step 3: Merge, tag, deploy stage** with `--breaking`; one scheduled nightly with no failed source.
- [ ] **Step 4: Ask Mike for the prod go**, stating that it cannot be rolled back without the dump. On his go, deploy prod.
- [ ] **Step 5: Close out:** `sql-ro` on both envs shows 0 rows naming a retired host. Update the `orion` skill and close RET-24.
