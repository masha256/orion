# Orion Phase 3 R8: retire the third-party sources — design

Linear: RET-24

Status: approved by Mike 2026-12-26 (design "Approve all: rebuild unlocks, both releases"; spec incl. J1-J4 approved).
Branch `ret-24-retire-third-party`, from `main` `839f15b`.

Parent: Phase 3 spec `2026-11-09-orion-phase3-third-party-removal-design.md` §3.5, §5 (R8). R8 is the last Phase 3 step.
Scoping measurements: `~/.hermes/profiles/raymond/workspace/orion/phase3-r8-scoping/findings.md`.

## 1. Goal

No DefiLlama, Llama Airforce, CoinGecko or Jupiter API read can exist in Orion's live code or config, and no stored
figure derives from one.

Success:
- a config naming a retired source type or host is refused at load, at proposal filing and at approval;
- a test fails if `src/` or `assets/` names a retired host outside the one file that holds the list;
- 0 observations on either env have source type `third_party` or name a retired host;
- current reports for all 13 assets are the same before and after each release (a report carries no config hash);
- `docs/ops/sources-register.md` is generated from the final code and lists no retired source.

## 2. Measured facts (2026-12-24 and 2026-12-26, read-only, prod and stage)

| # | Fact |
|---|---|
| F1 | No asset uses the `coingecko`, `defillama` or `defillama_share` source type, or `lit.unlocks_next_year`. |
| F2 | The rows that name a retired host in their detail, locator or citation are CRV `vote_incentive_run_rate_usd` (prod 80, stage 79; R7 purges them), LIT `unlocks_next_year` 32 and PUMP `unlocks_next_year` 30. |
| F3 | `market_data` rows: 0. CoinGecko `prices` rows: 0. `coingecko:*` token refs: 0. |
| F4 | `schedule.unlocks_next_year` depends only on its params and the time. The rule, recomputed separately, matched all 42 cited LIT rows stored on 2026-12-24. |
| F5 | Against the DefiLlama rows, the cited schedule gives PUMP the same value; LIT is 5.9-8.1% lower for 2026-10-16..23 and 0.07% higher from 2026-10-24. The 62 rows cover 29 days per asset (some days hold more than one row). |
| F6 | 1,650 superseded `flow_usd.*` `log_scan` rows were fetched before R2's re-price (2026-11-19) and keep CoinGecko-priced dollars: cake 200, crv 104, cvxcrv 309, link 100, sdcrv 309, sky 200, uni 101, vvv 224, ycrv 103. No other row's `superseded_by` points at them. The only foreign key to `observations` is that column. |
| F7 | VVV `price_usd` 27.46 and `diem_price_usd` 2057.69 at 2026-09-18 are active `disclosure` rows whose detail cites CoinGecko. |
| F8 | `tokens.coingecko_id` is set on 11 rows. No view reads it. |
| F9 | `data rebuild-supply-levels <asset> [--yes]` is already an allowed remote verb. `data set --manual-only` and the backfill job both refuse `unlocks_next_year`. |

PUMP's 6 USD and 6 token buyback rows for 2026-10-18..23 mention DefiLlama in their run-level detail text. They stay: that
text describes the whole run's 7-day window, and each row's own day is one of the on-chain days (R6 purged the filled days).

## 3. Release A: code, config and unlock rows (no migration)

### 3.1 Source types and adapter removed
- Delete the three types from `SourceSchema`, their handlers (`src/ingest/sources/{coingecko,defillama,defillamaShare}.ts`),
  and their cases in `sourceId.ts`, `locator.ts`, `sourceTypes.ts`, `run.ts`, `apiFlow.ts`, `registry/actions.ts` and the
  register generator. The daily-series writer stays: first-party adapters use it.
- Delete `lit.unlocks_next_year`. `dates.ts` stays; `schedule.ts` uses it.
- Delete the CoinGecko batch prefetch in `src/levels/levels.ts`, the CoinGecko rate limit in `http.ts`, and
  `COINGECKO_API_KEY` / `COINGECKO_PLAN` from the code, README and env template.
- Delete `coingeckoIssues`: the schema now refuses the type in every root, not only one with `prices.yaml` entries.
- The rung names `third_party` and `market_data` stay in the vocabulary: the 0004 CHECK allows them and `data purge` must
  accept them. No source can produce either, so the `third_party` report flag and its inheritance through derived metrics go.
  The report field `incomeStatement.provenance.thirdParty` stays, always `[]`, so the published payload keeps its shape.
- Release A also stops reading and writing `tokens.coingecko_id`, so Release B can drop it.

### 3.2 Retired hosts refused
- New `src/config/retiredHosts.ts` holds the list: `llama.fi`, `llama.box`, `coingecko.com`, `jup.ag`, and any subdomain.
- `sourceIssues` walks every string inside each metric's primary and cross-check source (URLs, adapter params, citations)
  and `external_ids`, and refuses one naming a retired host. The message names the metric and the host. It uses the
  matching rules already tested in `tests/assets/r1-third-party.test.ts` (case, missing scheme, trailing dot, percent-encoding).
- **Hosts grep test:** the same matcher over every file in `src/` and `assets/`. The only exempt file is
  `retiredHosts.ts`. It covers hosts, not vendor names: comments may still say why DefiLlama was dropped.
- `prices.yaml` holds no URL, so it needs no check.

### 3.3 Asset files
Remove `external_ids.coingecko`, `coingecko_diem` and `defillama` from all 13. Hyperliquid's ids stay. All 13 config
hashes move; no report golden may change.

### 3.4 One-time commands removed
Delete `data reprice`, `data rebuild-price-levels` and `data purge-prices`, with `src/db/reprice.ts`, `src/db/priceLevels.ts`,
their tests, their `orion-remote` verbs, and the price-level guard in `data purge` that depended on them. `data purge`,
`data compare-usd` and `data rebuild-supply-levels` stay. Until Mike re-runs `orion-host.sh`, the host script still accepts
the three verbs and the CLI refuses them as unknown commands.

### 3.5 Unlock rows rebuilt, then purged
- `data rebuild-supply-levels` gains one more target: an active `third_party` row of `unlocks_next_year` when the
  configured source is `schedule.unlocks_next_year`. It writes a `disclosure` row at the same `observed_at`, computed by
  that adapter at that time, with the citation, and with `rebuilt: { at, release, from_id }` in the locator. The old row is
  superseded. No RPC or HTTP call.
- It stays a dry run without `--yes`, takes the asset's run lock, exits 3 on any refusal, and rebuilds nothing on a second
  run. Its JSON reports counts per metric.
- Then `data purge <asset> --metrics unlocks_next_year --source-type third_party --yes` exports and deletes the old rows.
- Gate between the two: the rebuild reports LIT 32 and PUMP 30 rebuilt, 0 refused, and the purge dry run counts the same
  rows, all superseded.

### 3.6 Register and docs
Regenerate `docs/ops/sources-register.md`; drop its "(Phase 3 removes DefiLlama)" wording and the CoinGecko and DefiLlama
terms sentences. Commercial-use terms stay `unknown` until someone reads them. Update the README, `docs/ops/deploy.md`
(an R8 block for each release) and `docs/ops/postgres.md`.

## 4. Release B: cleanup migration `0009` (`-- breaking`, shipped alone)

Built on its own branch, `ret-24-r8b-cleanup`, and merged only after Release A is on prod: a tag cut from a `main` that
holds `0009` is a breaking release.

In one transaction:
1. Delete the F6 rows: `superseded_by` set, `metric_key` starting `flow_usd`, `source_type = 'log_scan'`,
   `fetched_at < 2026-11-19T00:00:00Z`.
2. Delete the two F7 rows, matched by asset, metric, `observed_at`, source type and the CoinGecko text in `source_detail`.
3. Drop `tokens.coingecko_id`.

The foreign key refuses the migration if a kept row points at a deleted one, and everything rolls back. It must also
succeed on an empty database, where it deletes nothing. The runbook checks the counts (1,650 and 2) with `sql-ro` before the
switch and expects 0 after it.

Undo: only by restoring the `pg_dump` that `--breaking` takes before the switch, which loses anything written since.
Reports never read superseded rows. A VVV report for 2026-09-18 or 2026-09-19 can lose its price, because the first
on-chain level is 2026-09-20; the proof records which past days change.

## 5. Tests
- Each retired type is refused at load, proposal filing and approval, with and without `prices.yaml` entries. The same for
  each retired host in an `http_json` URL, an adapter param, a citation and a cross-check.
- The hosts grep test, plus a planted host that must fail it.
- Unlock rebuild: LIT and PUMP values against figures computed by hand, a same-day pair, the second run a no-op, `kept`
  rows untouched, and the existing circulating-supply behaviour unchanged.
- Migration 0009 on a seeded database: only the target rows go; a kept row pointing at a target makes it roll back; an empty
  database passes.
- The 26 test files that configure a retired type move to a first-party source, or go when they only tested that type.

## 6. Proof and rollout
1. **Prerequisite: R7 finished on both envs.** On 2026-12-26 both run `orion-2026.12.24.1`. Stage holds 191 days of CRV
   vote incentives. Prod holds none yet and a job was running there.
2. **Release A proof** on a prod copy taken after R7 is finished: old release against new for all 13 assets. Current
   reports identical. After the rebuild and purge, LIT's past days differ only by F5's amounts
   and PUMP's not at all.
3. Stage: deploy, rebuild, purge, one scheduled nightly soak. Prod on Mike's go, same steps.
4. **Release B proof** on a fresh prod copy after Release A is on prod: the same comparison. Then stage, one nightly, and
   prod on Mike's go.
5. `staging_refresh` (Sundays 10:30 UTC) copies prod over stage. While stage is ahead on Release A it would undo the stage
   steps and the soak, so none may fall between stage and prod. Under Release B it refuses until both schemas match.
6. After Release A is on prod, `COINGECKO_API_KEY` and `COINGECKO_PLAN` can come out of both envs' `.env`. Orion no longer
   needs the paid CoinGecko plan.

Rollback of Release A: the previous release runs on the same data, and it already reads the cited unlock schedule.

## 7. Judgement calls beyond the approved design
- **J1.** The unlock rebuild extends `data rebuild-supply-levels` instead of adding a command. A new remote verb would need
  an `orion-host.sh` re-run before the release.
- **J2.** The host refusal covers every string in a source, citations included, and `external_ids`, not only URL fields.
- **J3.** The `third_party` and `market_data` rung names stay, for stored rows and the purge.
- **J4.** Vendor names in comments and docs stay as history. Only hosts are banned.

## 8. Out of scope
Reading commercial-use terms (Phase 5), any change to PUMP's Blockworks citation, a replacement for gross swap volume
(Phase 3b), and `orion-compare`, which is a separate internal tool with its own DefiLlama slugs.
