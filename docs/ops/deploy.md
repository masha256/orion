# Building, deploying and rolling back a release (Phase 1.5c)

Everything here runs on uranus (the dev host) as `hermes`, from the Orion checkout (before cutover: the `feat/daemon`
worktree). venus is reached only through the two forced-command deploy keys; their only program is
`/usr/local/bin/orion-remote` (no shell, no scp). Spec §3 with its "Amendments made during execution"; the daemon itself:
`docs/ops/daemon.md`.

## SSH to the two environments

| env | key (uranus) | login | forced command |
|---|---|---|---|
| staging | `~/.ssh/orion-stage_ed25519` | `orion-stage@192.168.0.12` | `/usr/local/bin/orion-remote` (stage verbs) |
| prod | `~/.ssh/orion-prod_ed25519` | `orion-prod@192.168.0.12` | `/usr/local/bin/orion-remote` (prod verbs) |

`deploy.sh` passes the key explicitly (`ssh -i ~/.ssh/orion-<env>_ed25519 -o IdentitiesOnly=yes -o BatchMode=yes
orion-<env>@192.168.0.12 <verb>`), so it needs no `~/.ssh/config`. For hand calls, optional aliases:

```
Host orion-stage
  HostName 192.168.0.12
  User orion-stage
  IdentityFile ~/.ssh/orion-stage_ed25519
  IdentitiesOnly yes
  BatchMode yes
Host orion-prod
  HostName 192.168.0.12
  User orion-prod
  IdentityFile ~/.ssh/orion-prod_ed25519
  IdentitiesOnly yes
  BatchMode yes
```

then `ssh orion-stage status`. venus's host key must be in `~/.ssh/known_hosts` (BatchMode never asks). Each call is
one verb with its arguments (`docs/ops/daemon.md` lists the read verbs); quotes group an argument, nothing is expanded.
uranus has no SSH key for GitHub: branches and tags go to GitHub over HTTPS with `GH_PAT`, and `deploy.sh` fetches the
same way (a one-shot credential helper reads only the `GH_PAT=` line of `~/.hermes/profiles/raymond/.env`; the token is
never on argv or printed).

## Prerequisites (once)

- Mike has run `orion-host.sh` with sudo on venus from a commit that has the final-review fix wave (`refresh-staging
  --stdin` and `git`) or later. The export at `/home/hermes/orion-provision-2e45881/provision` predates it: its
  orion-remote has no `--stdin` and it installs no git, so make a fresh export of `scripts/provision/` at that commit.
  Never the 32d2ec5 copy: its `orion-remote sql-ro` gives a shell (review C-1). That run installs the full
  `orion-remote`, the user unit, `known_hosts` with GitHub's host keys, the `orion-refresh` group and directory, `git`
  (the publisher pushes with it; the self-check prints `git --version`), and (with `--with-watcher`) the watcher venv.
- Each `~/shared/.env` is filled (Mike): `ORION_DATABASE_URL=postgresql://orion_<env>@/orion_<env>?host=/var/run/postgresql`
  (the role must be named), the RPC URLs (from Phase 3 R2 all four: `ORION_ETH_RPC_URL`, `ORION_BNB_RPC_URL`,
  `ORION_BASE_RPC_URL`, `ORION_SOL_RPC_URL`; "Phase 3 R2 release"; from Phase 3 R4 also the six Aero chains'
  `ORION_OP_RPC_URL`, `ORION_ARB_RPC_URL`, `ORION_INK_RPC_URL`, `ORION_ROBINHOOD_RPC_URL`, `ORION_ARC_RPC_URL`,
  `ORION_ELYSIUM_RPC_URL`, archive-capable, no keyless default; "Phase 3 R4 release"), `COINGECKO_API_KEY` (and `COINGECKO_PLAN=pro` on
  prod once it has the Basic key; from R2 it serves `circulating_supply` and supply cross-checks only, until R3), `SLACK_WEBHOOK_URL` (different per env), `ORION_PUBLISH` (`git:git@github.com:masha256/orion-data[-staging].git#main`
  or `off`; the daemon refuses to start without it), `ORION_DEADMAN_NIGHTLY_URL`, prod also `ORION_DEADMAN_URL` and
  `ANTHROPIC_API_KEY`. Staging never gets an Anthropic key (and Orion refuses every agent run on stage regardless:
  `agent_refused_stage`). No `ORION_HOME` line.

## 1. Tag and build

A release is an annotated tag `orion-YYYY.MM.DD.N` (date of the cut, N from 1), never moved; a fix is a new tag. Prod
releases are tagged on `main`; before cutover staging releases are tagged on `feat/daemon` (R-c1).

```
git tag -a orion-2026.11.05.1 -m "orion-2026.11.05.1" <commit>
git push <github https remote> orion-2026.11.05.1        # HTTPS + GH_PAT, like the branch push
ORION_TEST_DATABASE_URL='postgresql://orion_dev@/orion_test?host=/var/run/postgresql' \
  scripts/release/build.sh orion-2026.11.05.1
```

`build.sh` refuses a dirty checkout (tracked files), a malformed, missing or lightweight tag, and an unset
`ORION_TEST_DATABASE_URL`. In a detached worktree of the tag under `$TMPDIR` it runs `npm ci`, `npm run build`, the full
suite and typecheck (a red suite stops it; no skip flag), then packs `~/orion-releases/orion-2026.11.05.1.tgz` plus its
`.sha256` and prints the `RELEASE` record (tag, commit, schema, built_at = the commit time, so a re-pack is
byte-identical). The worktree is removed on every exit.

## 2. Deploy to staging

```
scripts/release/deploy.sh stage orion-2026.11.05.1 --branch feat/daemon     # before cutover (tag on feat/daemon)
scripts/release/deploy.sh stage orion-2026.11.05.1                          # after cutover (tag on main)
```

deploy.sh:

1. fetches GitHub, refuses unless the tag is on origin, the tarball's `RELEASE` names the tag and the tag's commit, the
   `.sha256` exists and matches, and the commit is on `origin/main` (stage: `origin/<branch>` with `--branch`);
2. (prod only) the soak gate, below;
3. `install <tag> <sha256>` with the tarball on stdin: unpack to `~/releases/<tag>`, `npm ci --omit=dev`, validate every
   asset, `db status` (pending migrations listed, none applied), `asset registry diff`, then the `.installed` marker
   last. A tag directory without the marker (a died install) is replaced;
4. only after a clean install, `switch <tag>`: drain (skipped, and the unit stopped, when the unit is not active or its
   heartbeat is stale), stop the old daemon, `db migrate`, repoint `~/current`, append to `~/deploys.log`
   (`switch <from> -> <to> migrations=<ids> breaking=0|1`), restart, wait 60 s for the heartbeat with the new tag;
5. prints the report: before/after tag, migrations applied, registry changes, the next slot and the next nightly.
   Paste it verbatim into the thread.

A failed switch undrains the old daemon (and starts it again if it was stopped); `~/current` is unchanged. Exit 0 only
when every step worked.

Then check: `ssh orion-stage status`, `ssh orion-stage logs 50`, and #orion-staging at the next slot. The first nightly
on the new tag (02:45 UTC on staging) is the soak.

## First staging deploy (empty `orion_stage`)

The order is **deploy -> data restore -> `asset activate` per asset -> watch the 02:45 UTC nightly** (final review I-1,
I-2). `asset registry seed` does not appear: it is only for an empty registry, and `switch` starts the daemon, whose
start-up already writes 13 `inactive` rows. There is no `systemctl` step either: `switch` starts the unit. Times UTC.
`ST` = `ssh -i ~/.ssh/orion-stage_ed25519 -o IdentitiesOnly=yes -o BatchMode=yes orion-stage@192.168.0.12`, `WT` = the
worktree at the release's commit with `dist/` built, `CLI` = `node $WT/dist/cli/index.js`.

0. **Prerequisites (Mike, above).** `orion-host.sh` re-run from this fix wave or later (paste the SELF-CHECK: orion-remote
   755 root, the unit verifies and is enabled, linger, `known_hosts`, the `orion-refresh` group, `git --version`); the
   stage `.env` has `ORION_DATABASE_URL` (role named), `SLACK_WEBHOOK_URL` (#orion-staging), `ORION_DEADMAN_NIGHTLY_URL`,
   `ORION_PUBLISH`, and no `ANTHROPIC_*` or `ORION_HOME` line. Without `--with-watcher` expect a daily `disclosure_watch
   exit 1` ALERT. The branch and the tag are pushed (HTTPS + `GH_PAT`, in a shell of their own); `$ST status` prints the
   full form (`env: stage`, `current: none`, `postgres: accepting connections`, `daemon: no release installed`), else stop.
1. **Deploy.** `scripts/release/deploy.sh stage <tag> --branch feat/daemon`. Expect `install`: `db.state: behind`
   (pending 1, 2), registry `added` = the 13 ids; `switch`: `from: null`, `migrations: [1,2]`. The daemon now runs with 13
   `inactive` rows, and its first scheduler tick runs each entry's newest past slot at once: in #orion-staging an
   immediate nightly (13 INACTIVE lines), levels, retention, and (with the venv) a dry disclosure scan. If `switch`
   fails at the restart or the heartbeat wait: `$ST logs 50` for `ORION ALERT stage: daemon not started: <reason>`
   (usually the `.env`: Mike fixes it; the unit retries every 30 s); do not re-run deploy.sh (install and switch refuse
   a second time).
2. **Data: import and prove on uranus, dump, send (`refresh-staging --stdin`).** In a private dir (mode 700, it holds
   production data; removed at the end):
   ```
   P=/home/hermes/git/orion/.worktrees/stage-import-$(date -u +%Y%m%dT%H%M%SZ); mkdir -m 700 "$P"
   pgrep -af 'dist/cli/index.js|run-daily' | grep -v pgrep          # must be empty: no live tick mid-run
   sqlite3 /home/hermes/git/orion/orion.db ".backup '$P/snap.db'" && sqlite3 "$P/snap.db" 'PRAGMA integrity_check'
   psql -X -U orion_dev -d orion_dev -Atc "select count(*) from pg_namespace where nspname='orion'"   # must be 0
   mkdir -m 700 "$P/new" "$P/ref" && cp -r $WT/assets $WT/personas $WT/skills "$P/new/"
   printf 'ORION_DATABASE_URL=postgresql://orion_dev@/orion_dev?host=/var/run/postgresql\n' > "$P/new/.env"
   ORION_HOME="$P/new" $CLI db migrate --json                        # applied [1,2]: the release's own files
   U='postgresql://orion_dev@/orion_dev?host=/var/run/postgresql'
   cd $WT && ORION_HOME="$P/new" npx tsx tools/import-sqlite/cli.ts import --from "$P/snap.db" --to "$U" \
     --schema orion --assets $WT/assets --manifest-dir "$P"
   npx tsx tools/import-sqlite/cli.ts proof --from "$P/snap.db" --to "$U" --schema orion --assets $WT/assets \
     --manifest "$P"/import-*.json                                   # ok: true
   for a in aero cake crv cvxcrv hype link lit pump sdcrv sky uni vvv ycrv; do
     ORION_HOME="$P/new" $CLI report yield $a --day <D> --json > "$P/ref/$a.json"; done   # D = yesterday UTC; no --legacy (below)
   /usr/lib/postgresql/18/bin/pg_dump -Fc -n orion -f "$P/latest.dump" "$U"
   $ST refresh-staging --stdin "$(sha256sum "$P/latest.dump" | cut -d' ' -f1)" < "$P/latest.dump"
   ```
   The manifest exclusions must be only `observations undeclared_metric`, `agent_transcripts non_disclosure_transcript`
   and `proposals retired_kind`; anything else: stop. `refresh-staging --stdin` checks the sha256 and the `PGDMP` header,
   then the daemon's `staging_refresh` job restores the file (the same filtered list, schema-equality check and single
   transaction as the weekly refresh; it overwrites anything the first dry scan added) and both remove it; the call
   waits and prints the job, exit 0 only when it is `done`. #orion-staging: `ORION STAGING REFRESH done: restored the
   uploaded dump (<mtime>), 10 tables`. `schema mismatch` means the prep schema was not migrated by this release's
   files: redo the migrate. Then verify (the dump leg is outside the import proof, M-2):
   ```
   for a in <the 13 ids>; do $ST report yield $a --day <D> | cmp - "$P/ref/$a.json"; done     # all identical
   ```
   and compare `$ST data anomalies --all` / `$ST proposals list --all` with `$CLI ... --json` on `$P/new`.
   Both sides are the same release, so the bytes match either way, but they must print the same shape: from Phase 2 on
   (D9) `report yield --json` is the income statement v2 object. Releases before Task 11 printed the v1 keys only with
   `--legacy`, which `orion-remote` does not pass; since Task 11 there is no v1 and no `--legacy`. So the reference runs
   without it. The Phase 2 proof (`tools/phase2-proof/reports.sh`) runs both sides with identical flags and compares v2
   against v2 (README there).
3. **Activate.** `for a in aero cake crv cvxcrv hype link lit pump sdcrv sky uni vvv ycrv; do $ST asset activate $a --for
   mike; done`, then `$ST asset registry` (13 active). Optionally `$ST job run-now refresh <a>` per asset for data now;
   otherwise the first refreshes come with the nightly (an asset activated after a slot began gets none for that slot).
4. **Clean up on uranus.** `psql -X -U orion_dev -d orion_dev -c 'drop schema orion cascade'`, remove `$P`.
5. **Watch.** The 02:45 UTC nightly in #orion-staging (the first soak candidate; `$ST status --json` shows `soak` once a
   scheduler-made nightly with at least one refresh ran on the tag) and the healthchecks stage-nightly check green; the
   first commit in `orion-data-staging`; levels at 06:15/12:15/18:15; the 16:40 dry disclosure line, which must say `dry
   run on stage` (a run id means an agent ran: pause and stop); `$ST jobs` for any `failed` job other than real source
   failures.

## 3. The soak rule and prod

```
scripts/release/deploy.sh prod orion-2026.11.05.1
```

Prod deploys only from `origin/main` (`--branch` is refused) and only after the same tag has soaked on staging:
staging's `status --json` must show the tag as current and a soak on it, which is the newest scheduler-made `done`
nightly report on the tag whose slot had at least one refresh, every refresh finished (done, failed or skipped) on that
tag, and the report itself run on it. Every source that soak lists as failed (`<asset>:<source>`, or `<asset>:*` for a
refresh with no ingest) must also be failed in prod's last nightly; otherwise prod is refused, naming the sources. When
it passes the report says `SOAK OK: staging ran <tag> through the scheduled nightly of <slot>; failed sources: ...`.

`--no-soak` skips the gate for a hotfix and prints `SOAK SKIPPED (--no-soak)` in the report. Prod is not deployed before
cutover, and never without Mike's go.

### Prod's one-time initial load (cutover, I-2)

Prod's data arrives the way staging's first data did: imported and proven on uranus (step 2 of the first staging
deploy, the same commands with `P=.../prod-import-<stamp>`), dumped with `pg_dump -Fc -n orion`, then sent with
`load-prod` instead of `refresh-staging`:

```
PR='ssh -i ~/.ssh/orion-prod_ed25519 -o IdentitiesOnly=yes orion-prod@192.168.0.12'
$PR load-prod --stdin "$(sha256sum "$P/latest.dump" | cut -d' ' -f1)" < "$P/latest.dump"
```

`load-prod` is prod-only and checks the sha256 and the `PGDMP` header like `refresh-staging --stdin`. It writes
`~/home/incoming/prod-initial-load.dump` and runs the daemon's `staging_refresh` job, which on prod does only this:
restore that file (the same filtered list, schema-equality check and single transaction, as `orion_prod`), and only
while prod has no `observations` and no `fetch_runs` row. A prod that holds data refuses it before any restore
(`ORION ALERT prod initial_load: prod already holds data ...`), so the verb can never overwrite a live prod. The file is
removed afterwards. #orion-ops: `ORION PROD INITIAL LOAD done: restored the uploaded dump (<mtime>), 10 tables`. Then
the same verification as staging (`report yield` per asset `cmp` against `$P/ref`, anomalies, proposals), then
`asset activate` x13. The cutover order stays deploy -> load -> activate (final review I-1).

## 4. Breaking migrations

A migration whose first line is `-- breaking` (it drops or rewrites data) gets its own release with nothing else in it.
`switch` refuses it unless asked:

```
scripts/release/deploy.sh stage orion-2026.11.06.1 --breaking
```

With `--breaking`, `switch` first takes `pg_dump -Fc` into `~/shared/predeploy/<tag>-<UTC stamp>.dump`, and the
deploys.log line carries `breaking=1 dump=<file>`. Rollback across that switch is refused (the old code cannot run on the
migrated schema) and names the dump: going back means restoring it, by Mike. Migrations are otherwise expand-only and
append-only (R-c8: `0002_daemon.sql` was edited in place only before the first staging release).

## 5. Rollback

```
scripts/release/deploy.sh stage --rollback
scripts/release/deploy.sh prod --rollback
```

`rollback` goes back to the `from` of the last switch in `~/deploys.log`: drain, repoint, `rollback <cur> -> <target>`
in deploys.log, restart, wait for the heartbeat. No data changes; the schema stays where it is (an older release runs on
a newer expand-only schema). Refused when there is no switch to undo, the target is gone or has no `.installed`, or the
last switch was breaking. A crash-looping release can always be rolled back: a dead daemon is not waited for.

## 6. A refused retirement: `reconcile --allow-retire`

If a release would retire every asset or more than 2 at once (a release missing YAML files, usually a packing mistake),
the daemon refuses to start with `ORION ALERT <env>: daemon not started: release <tag> would retire ...`. Fix the release
and deploy again, or roll back. If the retirement is wanted:

```
ssh orion-stage reconcile --allow-retire          # prints the diff, changes nothing (exit 1)
ssh orion-stage reconcile --allow-retire --yes    # applies it; the daemon then starts on its next restart (30 s)
```

## 7. Writing a per-env release block

A release with one-time data steps (backfills, reprices, rebuilds, purges) gets its own section below with a numbered
per-env block. Rules learned from the blocks so far:

- **List the expected pre-remap artifacts.** When a step remaps references (token refs, source ids, metric keys), every
  read-only check that runs BEFORE that step sees the old references and can report rows as unpriced, missing or
  unmatched though nothing is wrong. For each such check the block names, before it runs: the asset and metric, which
  references cause it, the counts measured on the proof copy (and on stage, for prod's block), the step that clears it,
  and a re-check after that step that must show 0. The check's own command exempts exactly those metrics (printing
  their counts) and still stops on anything else; the re-check has no exemption. Example: R2 step 5, where yCRV's
  `flow_usd.fees` / `yearn_revenue` / `yearn_styc_fee` are unpriced until step 6 remaps `coingecko:crvusd` /
  `coingecko:yearn-crv` (stage stopped on it because the block did not list it).

## Phase 2 release (migrations 0003-0005)

The first release after the cutover that carries Phase 2 (`feat/data-strategy`, rebased onto `main`): migrations
`0003_checks.sql`, `0004_provenance.sql`, `0005_tokens_prices.sql` (all expand-only: new nullable columns, new tables, a
view; `value` is still written), the income statement v2 beside the v1 report, and three one-time backfills. Deploy it
only with Mike's go, never during the cutover soak. The steps below run in this order; each `orion ...` command is the
release's CLI run on venus as the env's Unix user (Mike: `sudo -iu orion-<env>`), because `orion-remote` has no verb
for them (Mike, pre-G2 decision 4: those verbs are Phase 3 work). Define this shell function first, in that login shell
(`<env>` = `stage` or `prod`). A function, not a quoted variable: `$HOME` must expand when the command runs, and a
variable's value is never re-expanded (`O='... $HOME/home ...'` passed the literal text `$HOME/home`):

```
o() { ORION_ENV=<env> ORION_HOME="$HOME/home" ORION_ENV_FILE="$HOME/shared/.env" /opt/node-v26/bin/node "$HOME/current/dist/cli/index.js" "$@"; }
type o                                         # prints the function; `o db status` must name current = 5
```

1. **Before the deploy: the soak script.** `~/.hermes/profiles/raymond/scripts/orion-stage-soak.py` (Raymond's, outside
   the repo) reads the v1 keys of `report yield`. From this release `report yield --json` prints the v2 object and the v1
   keys need `--legacy`, which `orion-remote report yield` does not pass. Change the script before the staging deploy
   (pass `--legacy` where it runs the CLI itself; read the v2 fields where it goes through `orion-remote`), or its parity
   check fails on the first run.
2. **Stage and prod migrate in the same release step.** `staging_refresh` refuses a dump whose migrations differ from
   staging's (`schema mismatch: prod ..., staging ...; refresh after both run the same schema`), so between the staging
   switch (stage at 0005) and the prod switch (prod at 0005) the weekly refresh (Sunday 10:30 UTC) refuses and alerts;
   nothing is restored. Deploy stage, let it soak one scheduled nightly, then deploy prod as soon as the soak passes
   (section 3), and plan the pair so no Sunday refresh falls between them where possible:
   ```
   scripts/release/deploy.sh stage <tag>        # switch runs db migrate: applied [3,4,5]
   ssh orion-stage status                       # current <tag>; then, on venus: o db status (current 5, pending none)
   ```
   Steps 3-5 run on staging right after its switch, before its first nightly (02:45 UTC), and again on prod right after
   prod's switch, before prod's first nightly (00:45 UTC).
3. **Provenance history** (Task 6; release 2 only: the command is gone since 0006): dry run first, then the real run.
   ```
   o db backfill-provenance --dry-run --json > ~/home/backfill-provenance-dry.json
   o db backfill-provenance --json
   ```
   The dry run's unmapped list must be empty. The 18 pre-v2 manual rows without a citation (ruling R17; on the
   2026-11-05 proof copy: AERO `flow_usd.fees` 2026-09-10, ids 11831 confirmed and 515 rejected, Mike's DefiLlama-artifact
   correction; VVV ids 1-16 from the 2026-09-18 research pass) are mapped by Mike's pre-G2 decision 2, on their content:
   the correction as `derived` (`manual_mean_of_neighbours@1`, inputs = the rows in force on the day before and after),
   the seeds as legacy disclosures (`disclosed`, locator `{note, legacy_seed: true}`, quoted_text = the note, no
   citation). Any unmapped row (e.g. `correction_without_neighbours`): stop and bring it to Mike. The real run writes at
   most 1,000 rows per transaction under each asset's lock and resumes on a re-run (`method IS NULL`); it never changes
   `value`.
4. **yCRV by-sender flows** (Task 7b, R20), right after the deploy and before the first nightly:
   ```
   o data fetch ycrv --metric flow_usd.yearn_gross_fees --metric flow_usd.yearn_gross_incentives --backfill-days 183
   ```
   It scans `flow_usd.yearn_gross`'s shared transfer scan but writes only the two listed series (R20): `yearn_gross`'s
   rows and the scan cursor are left as they are. 183 days so v2 revenue growth (91 days vs the prior 91) is measured
   from the first report (review M2). Without it the legacy report and the default day are unaffected (the default day
   is v1's, review M4), but yCRV's v2 revenue and apportioned lines stay null with `apportion mix n/a` until the window
   fills. Days more than 90 back are priced from CoinGecko daily points (correction 13; from Phase 3 R2 every scanned
   hour is priced from `prices.yaml` chain/first-party prices and these values are re-priced: "Phase 3 R2 release").
5. **Token amounts** (Task 7, R18): one asset at a time, outside 05:00-06:30 PT and clear of the env's nightly slot.
   `exit 1` means a day was refused (its re-scanned tokens differ from a stored `flow_tokens.*` twin): stop there and
   report it, do not run the next asset.
   ```
   for a in cake crv cvxcrv hype link lit sdcrv sky uni vvv ycrv; do
     o data backfill-tokens $a --json > ~/home/backfill-tokens-$a.json || { echo "STOP: $a exit $?"; break; }
   done
   ```
   AERO and PUMP have no transfer scan or first-party dollar series to fill (`not_a_transfer_flow`). It never changes
   `value` or adds a row; a re-run resumes (rows that already have tokens are counted, not rewritten). Timing on the
   rehearsal: Base ~11 s a day for VVV's 3 members; one market_chart range per CoinGecko id per run (that release's
   price path; since Phase 3 R2 `backfill-tokens` reads no price and the CoinGecko hourly series is gone).
6. **G2 comparison** (read-only), per asset, after step 5:
   ```
   for a in aero cake crv cvxcrv hype link lit pump sdcrv sky uni vvv ycrv; do o data compare-usd $a --days 91 --json > ~/home/compare-usd-$a.json; done
   ```
   The stored USD (`value`) vs the hourly token buckets x hourly prices (`flow_usd_v` at that release; since Phase 3 R2
   `compare-usd` reads the chain-only `flow_usd_chain_v`, and its output has `dailyMean` and no `beyond`/`beyondHourly`),
   per metric; it feeds Mike's G2 per-metric comparison.

**Rollback** (section 5) to the previous release is allowed: the schema stays at 0005 and that release runs on it
(expand-only; its writers insert named columns, so the new columns stay null). What it leaves behind, and what to run
after rolling forward again:
- Its `latest_levels` upsert does not write `source_type`/`locator`, so a level it updates keeps the newer release's
  provenance, now stale (the `levels` snapshot body shows it) until the newer release's next levels run rewrites it
  (Task 6 M6).
- Rows it writes have no provenance and no token columns: after rolling forward, run step 3 (dry run, then real) and
  step 5 again, the second pass for those rows.
- It does not know yCRV's two by-sender series, so its scans advance the shared cursor without them: after rolling
  forward, run step 4 again with `--backfill-days` covering the rollback days (183 is enough for any rollback shorter
  than that).
- It stores no check results, so the days it covered have none; the newer release evaluates only the report day.

## Phase 2 tail: release with 0006 (breaking)

`0006_provenance_not_null` (Task 10, gate G3) makes `observations.method`, `source_type`, `locator`, `code_version` and
`config_hash` NOT NULL (and `latest_levels.source_type` / `locator`), adds `observations_disclosure_citation` (a
`disclosure` row needs a `citation_url`, except pre-v2 history), and drops `observations.source`: the origin
(`onchain` / `api` / `manual`) every reader, the CLI and the analyst pack show is derived from the provenance
(`src/provenance/origin.ts`, `originOf`). Its first line is `-- breaking`, so it ships as its own release (section 4)
with nothing else in it. `db backfill-provenance` is gone with it (nothing can be null any more); `data set` lost
`--source` (a hand-entered row is a disclosure, origin `manual`; `--citation` stays required).

1. **Pre-deploy check, on each env right before its switch** (all three must be 0; any other count: stop, the
   migration would fail on the first null and nothing would change; remedies below):
   ```
   ssh orion-prod "sql-ro \"select (select count(*) from observations where method is null or source_type is null or locator is null or code_version is null or config_hash is null) as obs_null, (select count(*) from observations where source_type = 'disclosure' and citation_url is null and code_version <> 'pre-v2') as disclosure_uncited, (select count(*) from latest_levels where source_type is null or locator is null) as levels_null\""
   ```
   The whole remote command is one double-quoted word with the query in escaped quotes inside it: ssh joins its
   arguments with spaces and orion-remote re-splits that string (shlex), so `ssh orion-prod sql-ro "select ..."` arrives
   as many words and is refused (exit 64, `sql-ro takes exactly one argument`). Pinned in
   `scripts/provision/test/test_orion_remote.py` (`DocumentedSqlRoTests`).
   Staging: `ssh orion-stage sql-ro ...`, the same command, once Mike has re-run `orion-host.sh` from a provisioning
   snapshot that has `orion_stage_ro` (RET-41; the stage verb signs in as `orion_stage_ro`); before that, as the env user
   (`sudo -iu orion-stage`), `o db query-ro "<the same select>"`.
   Remedies, then run the check again:
   - `obs_null` or `disclosure_uncited` > 0: every writer since release 2 sets these, so a writer still omits one. Find
     it (the rows' `fetched_at` and `metric_key` name the run) and fix it in a release before this one.
   - `levels_null` > 0: no writer leaves these null (the hourly levels read writes both); it is a row that has not been
     rewritten since 0004. List them (prod: `sql-ro`; staging: `o db query-ro` as above): `select asset_id, metric_key,
     observed_at from latest_levels where source_type is null or locator is null`. Then, per row:
     - the asset is active and its YAML still declares the metric: `ssh orion-<env> job run-now levels` and wait for it
       to finish (`jobs`): it rewrites every level metric of every active asset;
     - the asset is paused (the hourly read skips it): `asset resume <a>`, `job run-now levels`, then
       `asset pause <a> --reason <text>` again if it should stay paused;
     - the asset is missing, or its YAML no longer declares the metric: `job run-now retention` deletes the row.
2. **Order: stage, one scheduled nightly soak, then prod**, both with `--breaking`:
   ```
   scripts/release/deploy.sh stage <tag> --breaking     # switch: pg_dump first, then db migrate --breaking: applied [6]
   ssh orion-stage status                               # current <tag>; heartbeat; deploys.log breaking=1 dump=<file>
   # after the soak passes (section 3):
   scripts/release/deploy.sh prod <tag> --breaking
   ```
   Without `--breaking` the switch refuses before changing anything (`<tag> has a breaking migration pending (6)`). As
   for the Phase 2 release, `staging_refresh` refuses a prod dump while the two envs differ (stage at 0006, prod at
   0005): keep the gap between the two switches short and clear of the Sunday refresh.
3. **No rollback past it.** A pre-0006 release inserts `source` and cannot run on the migrated schema, so `rollback`
   is refused after this switch (`breaking=1`) and names the dump; going back means Mike restoring that dump (and losing
   what was written since). Fix forward instead.
4. **After the switch** (read-only): `report yield <a> --json` for every asset matches the previous release's output on
   the same data (the controller's prod-copy proof, ruling R10.5), and `data show <a>` still lists each row's origin.

## Phase 2 tail: Task 11 release (v1 retired, gate G4)

Release note: **Task 11 retires v1: `report yield` prints v2 only (no `--legacy`, no v1 key, in JSON or text);
snapshot schema `orion.snapshot/2`; the outbox still accepts `/1` envelopes.** It ships one release after the 0006
breaking release, with no migration and no `--breaking`.
- Config: `holder_flows` and `reporting` are gone from the asset schema (Task 11a). A YAML or a config proposal still
  carrying either is refused by name (`invalid_asset_config`) at load, at filing and at approve; every asset's config
  hash moved (the parsed config changed), so the first signal per asset after the switch lists `config`.
- The tick report's `holder_yield` reads the statement only: `flows`, `yields`, `multiple` and
  `holder_flow_growth_annualized` are the statement's, `revenue_annualized` / `revenue_growth_annualized` /
  `payout_ratio` are gone (optional when reading a job row an older release wrote). The nightly Slack block reads the
  statement's figures.
- Snapshot `full` bodies: each asset's `report` is the v2 object without the v1 keys, under `schema:
  "orion.snapshot/2"`. A row the previous release queued (`orion.snapshot/1`) still verifies and publishes as written.
  The site / any reader of the snapshot repo must read the v2 fields before this release reaches prod.
- v1 snapshot fields with **no direct v2 equivalent** (everything else maps: `flows` -> `holderFlow.lines`,
  `holderFlowGrowth` -> `holderFlow.growth`, `supply` -> `dilution.supply`, `volume` -> `incomeStatement.volume`,
  `yields` incl. `pegTrailing` and `dilutionLines` -> `incomeStatement.yields`, `crossCheck` / `disclosedGrowth` -> the
  revenue line's, `outsideRevenue` -> `belowLine`, `income.checks` -> `checks`):
  - `buckets.{burn,hold,cash}.growth` (per-bucket holder-flow growth): `holderFlow.byBucket` has no growth. Nearest:
    re-sum the bucket's `holderFlow.lines[].growth.current` / `.prior` (each line carries its `bucket`).
  - `revenueDisclosed.latestAt` / `previousAt` (the disclosure dates): v2 carries only their distances, the revenue
    line's `disclosedGrowth.latestAgeDays` (latest disclosure to the report day) and `gapDays` (between the two).
  - `revenue.streams[].metric` (each stream's series name): `revenue.lines[]` carries no metric. Nearest: the line's
    `id`, `label`, `sourceTypes` and `provenance.sources`; holder lines do carry `metric`.
  - `income.protocolMargin`: not printed. Nearest: `protocol.annualized / revenue.annualized`, on v2's revenue (gross
    user-paid fees; v1 divided by its own protocol revenue, so the two differ where cost of revenue is measured).
  - `revenue.basis`: no single field. Nearest: each revenue line's `method` (measured / derived / disclosed) and
    `settlement`, and `provenance.methods`.
- The default report day per asset is unchanged (gated on the same flows as before; yCRV on the statement's flows,
  ruling R11.6, which the controller checks on a prod copy).
- Before the staging deploy: Raymond's soak script (`~/.hermes/profiles/raymond/scripts/orion-stage-soak.py`, outside
  the repo) must not pass `--legacy` anywhere (the CLI refuses an unknown option) and must read v2 fields only.

## Phase 3 R1 release

The release that carries Phase 3 R0b + R1 (`feat/phase3-third-party`): migration 0007 (expand-only: `jobs.params_json`, no
`--breaking`), the `backfill` job kind, `orion data purge`, and three new `orion-remote` verbs, so the one-time
backfills and purges of this and later Phase 3 releases run over the deploy keys, with no `sudo -iu orion-<env>`.
`ST`/`PR` = the stage/prod ssh commands above. In deploy order:

1. **Once, before the staging deploy: Mike re-runs `orion-host.sh`** (installs the new `/usr/local/bin/orion-remote`,
   which is a copy from the checkout it runs from, independent of any release). Raymond makes a fixed snapshot of
   `scripts/provision/` at the release sha, outside any worktree (never the moving worktree; non-destructive, so a
   re-run changes nothing):
   ```
   SHA=<release sha>; D=/home/hermes/orion-provision-$SHA
   test -e "$D" || (mkdir -p "$D" && git -C /home/hermes/git/orion archive "$SHA" scripts/provision | tar -x -C "$D")
   ```
   Mike copies `$D/scripts/provision` to venus and runs it with the same flags as before (scripts/provision/README.md
   §4; add `--enable-backups` / `--with-watcher` if they are already on, both idempotent):
   ```
   sudo ./orion-host.sh --hostname venus --pg-datadir /home/postgres/18/main \
        --ssh-from 192.168.0.201 --ssh-from 100.109.70.114 --ssh-from 192.168.0.112 \
        --deploy-key-stage /tmp/deploy-stage.pub --deploy-key-prod /tmp/deploy-prod.pub
   ```
   Paste back the SELF-CHECK. Check: `$ST job run-now backfill x --metrics A --backfill-days 1` exits 64 with
   `orion-remote: bad metric in --metrics` (the new orion-remote; the old one says `unknown or misplaced option`), and
   nothing is queued. The new orion-remote works with the older release still current (its other verbs are
   unchanged), but the three new verbs reach Orion only on this release or later: on an older release they fail with
   Orion's own "unknown command" / unknown option or job kind error (nothing written).
2. **Then the per-env steps** (deploy, backfills, purges), below.

Verb reference (output is JSON; every list is comma-separated with no spaces, at most 20 metrics, each
`[a-z0-9_.]{1,64}`; days 1..400; a refusal exits 64 before Orion runs and is logged without its arguments):

```
ssh orion-<env> job run-now backfill <asset> --metrics <k1,k2,...> --backfill-days <1..400>
    # queues a backfill job (Orion: --metric once per item); the daemon runs it at priority 70, one attempt, no retry
    $ST job run-now backfill vvv --metrics flow_tokens.burn,flow_usd.burn --backfill-days 3
ssh orion-<env> job run-now backfill-prices --from <YYYY-MM-DD> [--to <YYYY-MM-DD>] [--refs <r1,r2,...>]
    # (R2 release on) queues a prices backfill (asset null, `job:prices` run lock): chain prices of the refs (default
    # every prices.yaml ref) for from..to; no --to: today (UTC), frozen and stored at enqueue; from <= to <= today, at
    # most 550 days (checked at enqueue only); an unknown ref is refused at enqueue. Each run works 10 min, then defers
    # to now at priority 70 (levels runs between); a lost lease re-queues it (3 attempts) and it resumes from `prices`.
    # A drain (deploy, rollback: 30 min wait) waits for the current run's budget (<= 10 min + one chain-day).
    # Refs: at most 40, each [A-Za-z0-9:/._@-]{1,120}
    $ST job run-now backfill-prices --from 2025-10-13
ssh orion-<env> data compare-usd <asset> [--days <1..400>]      # read-only (default 91 days)
    # (R2 release on) stored value vs the chain-only flow_usd_chain_v per USD flow metric: days priced, gap, dailyMean
    # (days on the daily mean), usdNative, and the rows that keep value: unpriced (legacy_unpriced), noTokens, noHourly
    $ST data compare-usd vvv --days 91
ssh orion-<env> data purge <asset> --metrics <k1,k2,...> [--source-type <rung>] [--until <YYYY-MM-DD>] [--yes]
    # a dry run without --yes; --yes first writes every metric's rows to ONE file per call,
    # ~/home/purged/<asset>-<first metric>[+N]-<UTCstamp>.json (src/db/purge.ts), then deletes. <rung>: contract_state, log_scan, first_party_api, pool_scan, disclosure, derived, constant,
    # market_data, third_party. --until (R6 release on): only rows observed on or before that UTC day, and then a configured
    # metric's live rung may go; a daily row sits at the end of its day (observed at the next day's 00:00Z), so --until D
    # purges days up to D-1 and keeps day D. The export records the bound. Prod purges only on Mike's go.
    $PR data purge lit --metrics unlocks_next_year --source-type third_party      # dry run: prints the counts
ssh orion-<env> data reprice <asset> [--from <YYYY-MM-DD>] [--yes]
    # (R2 release on) a dry run without --yes: per USD flow metric the rows repriced, unchanged, refused (listed: an hour
    # with an amount and no chain price, < 24 hours on the daily mean, no twin amount) and skipped by reason (usd_native,
    # third_party, disclosed, periodic, defillama_history). --yes (asset run lock) first writes every row it touches to
    # ~/home/repriced/<asset>-<UTCstamp>.json, then rewrites value in place, one transaction per day; remaps
    # coingecko:crvusd / coingecko:yearn-crv to the address refs and recomputes the derived rates over the repriced flows.
    # A second --yes writes nothing; a rerun after an interrupted --yes finishes the derived rates too. Exits 3 when any
    # row is refused (dry run and --yes; the JSON still lists `refused`).
    $ST data reprice crv --from 2025-10-13
ssh orion-<env> data rebuild-price-levels <asset> [--yes]
    # (R2 release on) per CoinGecko (market_data) price_usd / diem_price_usd row: a new row at the same observed_at from
    # the newest chain/first-party price at or before observed_at - 1 h (refused beyond 6 h). Deletes nothing: run
    # `data purge <asset> --metrics price_usd[,diem_price_usd] --source-type market_data` afterwards. A refused row
    # keeps its CoinGecko row. Exits 3 when any row is refused (dry run and --yes, as `data reprice`; the JSON still
    # lists `refused`; --yes still writes the rows it could rebuild).
    $ST data rebuild-price-levels vvv
ssh orion-<env> data rebuild-supply-levels <asset> [--yes]
    # (R3 release on) per active circulating_supply row of another source than the configured one (CoinGecko
    # market_data; a wrapper's old erc20_supply totalSupply() row): a new row at the same observed_at, read by the
    # configured source at the first block at or after it (block_from/to = that block; locator.rebuilt = at, release,
    # from_id). notRebuildable (listed, untouched; the market_data purge deletes them as withoutReplacement): HYPE and
    # PUMP (no EVM archive read) and rows before the metric's rebuild_from (AERO 2026-11-10). A read that fails or
    # reverts at that block (a term's contract not deployed yet) is refused: listed, its row kept, exit 3 (dry run and
    # --yes). Deletes nothing; `data purge <asset> --metrics circulating_supply --source-type market_data` refuses
    # (purge_unreplaced_supply_level) while a rebuildable row has no replacement.
    $ST data rebuild-supply-levels cake
ssh orion-<env> data purge-prices --source coingecko [--yes]
    # (R2 release on) `job:prices` run lock; refused while an active observation has a coingecko:* token ref (run
    # `data reprice --yes` first). --yes writes ~/home/purged/prices-coingecko-<UTCstamp>.json, then deletes every
    # coingecko prices row and the coingecko:* tokens rows nothing references.
    $ST data purge-prices --source coingecko
```

- **Size a backfill:** a backfill must be sized to finish inside the 4 h clearance before the env's nightly; split it by
  --backfill-days otherwise. (It defers while the env's nightly is under 4 h away, while a nightly began under 2 h ago
  (it waits until that slot + 2 h), and while that nightly's refresh / nightly_report jobs are unfinished; stage nightly
  02:45 UTC, prod 00:45 UTC. Queued at 00:50 UTC on prod, it starts at 02:45 UTC at the earliest.) Watch it with
  `jobs --since <iso>`. The daemon has one worker: while a backfill runs, every other job waits for it, the hourly
  `levels` job included (its watch fire/clear posts and the `levels` snapshot), and on prod so does the
  `ORION_DEADMAN_URL` ping (docs/ops/daemon.md), so a backfill of more than an hour or two can trip the prod dead-man.
- **Rollback across this release:** the deploy keys have no drain verb, and `rollback` drains with a 30 min wait: while
  a backfill runs past that, the drain times out and `rollback` aborts (exit 1, nothing switched). So before `rollback`
  to a release older than this one, run `ssh orion-<env> jobs` and wait until no `backfill` job is `running` (a running
  one holds the worker). A `backfill` still `queued` when the older release takes over fails "no handler" there, with
  no retry: re-queue it with `job run-now backfill ...` after rolling forward again.

**Per-env release block** (after step 1 above; no `--breaking`; R1 itself queues no `backfill` beyond stage's one smoke
backfill, step 4). The order is: **stage, one scheduled nightly soak (section 3), then prod on Mike's go.** As in the
Phase 2 release, `staging_refresh` (Sunday 10:30 UTC, stage only) refuses a prod dump while the two envs differ (stage
at 0007, prod at 0006: `schema mismatch ...`) and alerts; nothing is restored. Before deploying stage, check that no
Sunday 10:30 UTC falls between the planned stage switch and the planned prod switch (stage switch, then stage's next
02:45 UTC nightly, then the soak check and Mike's go). If one does, deploy stage after that Sunday's refresh. Run the
block on stage, and after the soak, the same block on prod (`<env>` = `stage`, then `prod`; `ssh orion-<env>` = `$ST` /
`$PR`). The 12 assets whose config changes in R1 (every asset but AERO, whose report must stay byte-identical): `cake
crv cvxcrv hype link lit pump sdcrv sky uni vvv ycrv`.

**Do not let a scheduled nightly slot (stage 02:45 UTC, prod 00:45 UTC) fall between step 0 and step 3**: the nightly
refreshes write new level and flow observations inside the step-0 reports' asOf (a report for day `d` reads levels as of the end of `d + 1`),
and step 3 then STOPs on every asset. Start step 0 with enough time to reach step 3 before the next slot. For the same
reason the report check (step 3) comes before any refresh: `job run-now refresh` writes price, supply and staking
levels "now", inside that asOf, and moves price, market cap and every yield.

0. **Before the switch: save the pre-deploy reports** (read-only, on the release still current), the 12 and AERO,
   on the machine running the deploy:
   ```
   mkdir -p ~/r1-<env>/before ~/r1-<env>/after ~/r1-<env>/mid ~/r1-<env>/purged
   for a in aero cake crv cvxcrv hype link lit pump sdcrv sky uni vvv ycrv; do
     ssh orion-<env> report yield $a > ~/r1-<env>/before/$a.json || { echo "STOP: $a exit $?"; break; }
   done
   ```
   Each file's top-level `day` is that asset's report day (read it with
   `python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["day"])' ~/r1-<env>/before/<a>.json`); steps 3, 5
   and 9 report the same day, since CAKE's, UNI's and VVV's default day may move with this release (they no longer
   wait on the removed DefiLlama series).
1. **Deploy:**
   ```
   scripts/release/deploy.sh <env> <tag>        # switch runs db migrate: applied [7]; no --breaking (0007 is expand-only)
   ```
   Paste the report verbatim into the thread; its migrations line must list 7 (and only 7).
2. **Check the switch:**
   ```
   ssh orion-<env> status                       # current <tag>; heartbeat fresh, on <tag>
   ssh orion-<env> logs 30                      # daemon started on <tag>; heartbeat lines on <tag>; no error
   ```
   `~/deploys.log` (in the deploy report and in `status`) shows `switch <from> -> <tag> migrations=7 breaking=0`. The
   deploy keys have no `db status` verb; the switch report's migrations applied `[7]` is the schema check (as the env
   user, `o db status` must name current = 7, pending none).
3. **Report check against the pre-deploy reports, right after the switch, before any refresh** (read-only), on each
   asset's step-0 day:
   ```
   for a in cake crv cvxcrv hype link lit pump sdcrv sky uni vvv ycrv; do
     d=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["day"])' ~/r1-<env>/before/$a.json)
     ssh orion-<env> report yield $a --day $d > ~/r1-<env>/after/$a.json
     python3 tools/phase3-proof/flatdiff.py ~/r1-<env>/before/$a.json ~/r1-<env>/after/$a.json \
       --allow tools/phase3-proof/r1-allowlist.json --asset $a || echo "STOP: $a flatdiff exit $?"
   done
   d=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["day"])' ~/r1-<env>/before/aero.json)
   ssh orion-<env> report yield aero --day $d > ~/r1-<env>/after/aero.json
   cmp ~/r1-<env>/before/aero.json ~/r1-<env>/after/aero.json || echo "STOP: aero differs"
   ```
   Every asset must exit 0 (every differing path allowed) and AERO must be byte-identical (it is not in the 12 and has
   no allowlist entry). Exit 1 (an unallowed path) or 2 (bad input), or an AERO difference: stop, paste the output and
   bring it to Mike (on stage: no prod deploy). At this point LIT and PUMP still read the old third-party unlock row
   (the schedule row arrives with step 5's refresh), so their unlock entries print `WARN unmatched` (no effect on the
   exit code); LIT's and VVV's flags / provenance entries match, each pinned to the exact removed value. Those entries
   are positional (`flags[3]` is where prod's report holds VVV's flag): if an env holds the entry at another index,
   flatdiff fails closed; re-derive the index from that env's `before/<a>.json` (tools/phase3-proof/README.md) and
   bring it to the thread, never drop the pin. Read every printed diff path anyway: any `perTokenFdv` revenue /
   grossProfit / holderFlow.total move is a stop (ruling R22: FDV does not move in R1).
4. **Stage only: the smoke backfill** (ruling R25: the backfill handler's first real run; keyless Hyperliquid). It
   comes after step 3, so its re-read rows cannot move HYPE's comparison. (Historical, R1: `flow_usd.af_buys_direct`
   was retired and purged in Phase 3 R5; the line below is not runnable on a release from R5 on.)
   ```
   ssh orion-stage job run-now backfill hype --metrics flow_usd.af_buys_direct --backfill-days 3
   ssh orion-stage jobs --since <iso of the switch>       # repeat until the backfill job is `done`
   ```
   Check the Slack lines: `ORION BACKFILL stage HYPE started: ...` and the done line (duration, rows per metric). It
   defers while stage's 02:45 UTC nightly is under 4 h away (and until 2 h after a nightly that began under 2 h ago):
   `jobs` shows it queued; let it wait, or run this step after the window. A `failed` job or an ALERT line: stop, bring
   the job row and `logs 50` to the thread (no prod deploy). Not on prod. Its re-read can move HYPE's report: if it
   finishes after `mid/` is saved (step 5), save `mid/` again (step 5's loop) before step 9, or step 9 STOPs on HYPE
   for a correct change.
5. **Refresh LIT and PUMP before any purge, check the new unlock rows, save `mid/`** (ruling R14: the refresh rewrites
   `latest_levels` for `unlocks_next_year` from the new `schedule` source, so a later purge of the third-party rows
   leaves no stale third-party level):
   ```
   ssh orion-<env> job run-now refresh lit
   ssh orion-<env> job run-now refresh pump
   ssh orion-<env> jobs --since <iso of the switch>        # repeat until both refresh jobs are `done`
   ssh orion-<env> data show lit unlocks_next_year
   ssh orion-<env> data show pump unlocks_next_year
   ```
   A refresh that ends `failed`: stop, do not purge; bring the job row and `logs 50` to the thread. The newest
   `unlocks_next_year` row must be, for LIT, 138,888,888.89 tokens (10 monthly tranches of 500M / 36 in the next 365
   days; 152,777,777.78 = 11 tranches from 2026-11-29, 166,666,666.67 = 12 from 2026-12-29) with `citationUrl` =
   Lighter's x.com post; for PUMP 82,500,000,000 tokens with `citationUrl` = the Blockworks filing (`data show` prints
   `source` and `citationUrl`, not the rung or method; the rung is `disclosure` by the adapter's registry entry). Any
   other value or citation: stop. Then save the post-refresh reports on the step-0 days, the comparison base for the
   purges:
   ```
   for a in aero cake crv cvxcrv hype link lit pump sdcrv sky uni vvv ycrv; do
     d=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["day"])' ~/r1-<env>/before/$a.json)
     ssh orion-<env> report yield $a --day $d > ~/r1-<env>/mid/$a.json || echo "STOP: $a exit $?"
   done
   ```
6. **Purge dry runs of the four orphan pairs** (nothing is deleted without `--yes`; ruling R27). Each metric is no
   longer configured (no `--source-type`) and no report reads it. Paste each output's counts into the thread:
   ```
   ssh orion-<env> data purge cake --metrics flow_usd.fees,flow_usd.llama_revenue
   ssh orion-<env> data purge lit  --metrics flow_usd.fees,flow_usd.llama_revenue
   ssh orion-<env> data purge uni  --metrics flow_usd.swap_fees
   ssh orion-<env> data purge vvv  --metrics flow_usd.revenue_proxy
   ```
   A refusal (a configured metric without `--source-type`, the metric's current source type, an open anomaly, a kept
   row referencing a purged one) writes nothing: stop and bring it to Mike. On prod, compare the counts with stage's and
   with the Task 7 prod-copy rehearsal (cake 398, lit 191, uni 191, vvv 345).
7. **On Mike's go (per env, given in the thread after he has seen the dry-run counts): the same four with `--yes`:**
   ```
   ssh orion-<env> data purge cake --metrics flow_usd.fees,flow_usd.llama_revenue --yes
   ssh orion-<env> data purge lit  --metrics flow_usd.fees,flow_usd.llama_revenue --yes
   ssh orion-<env> data purge uni  --metrics flow_usd.swap_fees --yes
   ssh orion-<env> data purge vvv  --metrics flow_usd.revenue_proxy --yes
   ```
   Each deleted count must equal its dry run's. Before deleting, each call writes its rows to one file,
   `~/home/purged/<asset>-<first metric>[+N]-<UTCstamp>.json` on that env (`$ORION_HOME/purged/`; one file per call,
   e.g. `cake-flow_usd.fees+1-<stamp>.json`); with the nightly `pg_dump` they are the only copy of the purged rows, so
   keep them (the Phase 3 followups note lists them). If a nightly slot has passed since `mid/` was saved, save `mid/`
   again (step 5's loop) right before this step.
8. **Gated, only on Mike's pick: the LIT / PUMP third-party unlock purges** (ruling R27; a separate decision from step
   7). These rows are still read: a report for day `d` reads `unlocks_next_year` as of the end of `d + 1`, so for any day
   whose asOf ends before step 5's refresh (in practice two or more days before the deploy day) it finds no `schedule`
   row and reads the third-party one. Deleting them (LIT 31 rows, PUMP 29 on the prod copy: 2026-10-16 .. the deploy
   day) nulls `dilution`, `yields.dilution`, `yields.netShareholder`, `holderFlow.netOfDilution` and the per-token
   dilution in each such `report yield lit|pump --day <earlier day>` (about four weeks of history: ad-hoc historical
   reports, a re-run of an old nightly slot, any later history consumer). The nightly and the snapshot (yesterday's
   day) are unaffected after the deploy day. Levels cannot be
   backfilled, so the loss is permanent. Mike picks one:
   - **(a) purge now** (spec D6): if a nightly slot or the smoke backfill has run since `mid/` was saved, save `mid/`
     again first (step 5's loop); run the dry runs, paste the counts, then on his go the `--yes` pair:
     ```
     ssh orion-<env> data purge lit  --metrics unlocks_next_year --source-type third_party
     ssh orion-<env> data purge pump --metrics unlocks_next_year --source-type third_party
     ssh orion-<env> data purge lit  --metrics unlocks_next_year --source-type third_party --yes
     ssh orion-<env> data purge pump --metrics unlocks_next_year --source-type third_party --yes
     ```
     Each deleted count must equal its dry run's; two more export files per env.
   - **(b) keep the third-party rows until R8** (Mike's pick, 2026-11-12): skip this step. A report for the day before
     the deploy day or later reads the schedule row step 5's refresh wrote (reports read observations, newest at or
     before the end of `d + 1`); only older days still read the kept third-party rows.
9. **After the purge(s): compare against `mid/`** (read-only; the prod-copy rehearsal showed the purges byte-neutral for
   the step-0 day when that day is the day before the deploy, so its asOf includes step 5's schedule row; for an
   older step-0 day the orphan purges are still neutral, nothing reads them):
   ```
   for a in aero cake crv cvxcrv hype link lit pump sdcrv sky uni vvv ycrv; do
     d=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["day"])' ~/r1-<env>/before/$a.json)
     ssh orion-<env> report yield $a --day $d > ~/r1-<env>/purged/$a.json
     cmp ~/r1-<env>/mid/$a.json ~/r1-<env>/purged/$a.json || echo "STOP: $a differs from mid/"
   done
   ```
   Every report must be byte-identical to its `mid/` copy. A difference: stop and bring both files to the thread. Run
   it after step 7, and again after step 8 when Mike picks (a).

Stage: steps 0-9 (step 4 is stage-only), then the soak (one scheduled 02:45 UTC nightly on the new tag, section 3).
Prod: on Mike's go after the soak passes, steps 0-9 with `<env>` = `prod` and without step 4; steps 7 and 8 again only
on Mike's go for prod.

## Phase 3 R2 release

The release that carries Phase 3 R2, the price swap (`feat/phase3-third-party`; plan
`docs/superpowers/plans/2026-11-13-orion-phase3-r2-price-swap.md`, its "Amendments made during execution" section, and
the followups note `docs/superpowers/notes/2026-11-13-orion-phase3-r2-followups.md`): `prices.yaml` (one method and one
check per token ref), the chain price writer (the nightly flow scans, the hourly `levels` job and the new prices backfill
call it), the `price.token` / `price.token_check` adapters every `price_usd` source now uses, and migration 0008
(expand-only, no `--breaking`: the `hour_blocks` table, `prices.check_gap_pct` / `check` / `detail`, and the chain-only
view `flow_usd_chain_v`; `flow_usd_v` is not altered). No code path reads a CoinGecko price after the switch
(`/coins/markets` stays for `circulating_supply` and supply cross-checks until R3). The one-time steps below then
rebuild the hourly price history from chain, re-price the stored flows, rebuild the CoinGecko price levels and delete
every CoinGecko price row (the verbs are in the R1 verb reference above, marked "R2 release on"). `ST`/`PR` = the
stage/prod ssh commands above.

**Prerequisites (once, before the staging deploy):**

1. **Task 10 is signed.** The proof on a prod copy (plan Task 10) is done and Mike has signed its per-asset table; the
   release tag carries `tools/phase3-proof/r2-allowlist.json` (bounds = max(2x the signed proof, R41 floors)) and the
   measured backfill call count and wall time. No tag before the sign-off. Signed: Mike 2026-11-15. Measured on the prod
   copy (one pass, 18 runs of 10 min back to back, 0 errors, 202 check breaches): 148,736 RPC calls (Ethereum 44,169,
   BNB 58,038, Base 37,477, Solana 9,034, Hyperliquid 12, Lighter 6) in 10,940 s (3 h 02 m) wall. These supersede the
   plan's P6 estimate (~50k calls). That pass still read AERO from 2026-09-23 (9,552 failed or bad hours before its
   pools existed, ruling R36), so a backfill from AERO's 2026-10-22 makes somewhat fewer Base calls. On an env it takes
   longer than 3 h: each 10-min run defers to the hourly `levels` job and around the nightly (step 3).
2. **Mike re-runs `orion-host.sh`** from a fixed snapshot of `scripts/provision/` at the release sha, exactly as in the
   R1 release step 1 above (the snapshot commands, the same flags, paste back the SELF-CHECK): R2's orion-remote adds
   `job run-now backfill-prices`, `data reprice`, `data rebuild-price-levels` and `data purge-prices`. Check:
   `$ST job run-now backfill-prices` exits 64 with `orion-remote: job run-now backfill-prices needs --from` (the R1
   orion-remote says `bad job kind`), and nothing is queued. On the older release the four verbs fail with Orion's own
   unknown command / option error (nothing written).
3. **Each env's `~/shared/.env` has all four RPC URLs** (Mike): `ORION_ETH_RPC_URL` (the Ethereum refs AND the
   Ethereum USDC/USD feed that every off-chain ref, HYPE, LIT and PUMP, is multiplied by: without it those refs get no
   price either, ruling R5), `ORION_BNB_RPC_URL` (CAKE), `ORION_BASE_RPC_URL` (VVV, DIEM, AERO) and `ORION_SOL_RPC_URL`
   (PUMP and its Meteora check; our own Solana RPC, never a pump.fun host, ruling R8). A missing URL fails that chain's
   writer, so the prices backfill fails with `price_chain_stopped` and one ALERT line.
4. **Merge and tag on `main`.** `feat/phase3-third-party` is not merged when the block is written: merge it to `main`
   (fast-forward), tag `orion-YYYY.MM.DD.N` on `main`, push the branch and the tag, then `scripts/release/build.sh
   <tag>` (section 1). `deploy.sh` refuses a commit not reachable from `origin/main` (prod refuses `--branch`), so this
   comes before step 1 on either env.
5. **A normal deploy, staging first.** 0008 is expand-only: no `--breaking`, no pre-deploy dump, rollback allowed (below).
   Stage, one scheduled nightly soak (section 3 and the soak note below), then prod on Mike's go. As in R1,
   `staging_refresh` (Sunday 10:30 UTC) refuses a prod dump while the envs differ (stage at 0008, prod at 0007: `schema
   mismatch ...`), which also keeps prod's CoinGecko-priced rows off the re-priced stage; check that no Sunday 10:30 UTC
   falls between the planned stage switch and the planned prod switch, or deploy stage after that Sunday's refresh.
   Two gaps the schema check does not cover: (i) once prod is on schema 8, a Sunday `staging_refresh` that runs before
   prod's steps 6-8 are done copies prod's un-repriced state (CoinGecko `prices` rows, CoinGecko-priced flow `value`s and
   `price_usd` rows) onto stage, and stage's soak baseline is gone: finish prod's steps 6-8 before Sunday 10:30 UTC, or
   let the refresh run and redo steps 3-8 on stage afterwards. There is no way to pause `staging_refresh` (orion-remote
   has `job run-now` only; an asset pause is per asset, ruling R35); (ii) a prod rollback to `orion-2026.11.12.1` keeps
   schema 8, so the next `staging_refresh` no longer refuses and copies the CoinGecko rows the old release writes again
   onto stage: after a prod rollback, expect that Sunday's refresh to do so, and redo steps 3-8 on stage once prod has
   rolled forward and finished its block.

**Timing.** Deploy outside the env's nightly window, the slot -4 h to +2 h (stage nightly 02:45 UTC: deploy 04:45-22:45
UTC; prod 00:45 UTC: deploy 02:45-20:45 UTC), and queue the prices backfill right after the switch (step 3). The job
defers itself while the nightly is under 4 h away or began under 2 h ago (as a `backfill` job does), so it needs no
babysitting; a nightly that runs before it finishes prices only its own scan day inline, which the backfill then skips.
The gate (step 10) compares `after/` with `before/`, so a scheduled nightly between step 0 and step 10 adds that
nightly's writes to the diff (new level and flow observations inside the reports' asOf, as in R1): start the block
right after a nightly's +2 h, so the backfill (Task 10's measured wall time) and steps 4-10 fit before the next window.
If a nightly does fall between them, run step 10 anyway, paste every unallowed path and bring it to Mike; never call
the step passed on a guess. For the same reason no `job run-now refresh` before step 10 (it writes price, supply and
staking levels "now", inside that asOf).

**Per-env release block** (`<env>` = `stage`, then `prod`; `ssh orion-<env>` = `$ST` / `$PR`). Every `--yes` on stage
runs under the release go; **every `--yes` on prod runs only on Mike's go**, given in the thread after he has seen that
step's dry runs. The 13 assets: `aero cake crv cvxcrv hype link lit pump sdcrv sky uni vvv ycrv`. Two report days per
asset: its default day `d` (step 0) and `d` minus 91 days (the prior growth window).

0. **Before the switch: save the pre-deploy reports** (read-only, on the release still current), on the machine running
   the deploy:
   ```
   A="aero cake crv cvxcrv hype link lit pump sdcrv sky uni vvv ycrv"
   mkdir -p ~/r2-<env>/before ~/r2-<env>/mid ~/r2-<env>/after ~/r2-<env>/dry ~/r2-<env>/yes
   day() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["day"])' ~/r2-<env>/before/$1.json; }
   d91() { python3 -c 'import datetime,sys; print(datetime.date.fromisoformat(sys.argv[1]) - datetime.timedelta(days=91))' "$(day $1)"; }
   for a in $A; do
     ssh orion-<env> report yield $a > ~/r2-<env>/before/$a.json || { echo "STOP: $a exit $?"; break; }
     ssh orion-<env> report yield $a --day $(d91 $a) > ~/r2-<env>/before/$a-91.json || { echo "STOP: $a-91 exit $?"; break; }
   done
   ```
   Every later report save uses the same two days (`--day $(day $a)` and `--day $(d91 $a)`): a default day may move with
   the release. `A`, `day` and `d91` are shell definitions: run every later step in the same shell (or define them
   again; `day` reads the saved `before/` file, so it gives the same day).
1. **Deploy:**
   ```
   scripts/release/deploy.sh <env> <tag>        # switch runs db migrate: applied [8]; no --breaking (0008 is expand-only)
   ```
   Paste the report verbatim into the thread; its migrations line must list 8 (and only 8).
2. **Check the switch:**
   ```
   ssh orion-<env> status                       # current <tag>; heartbeat fresh, on <tag>
   ssh orion-<env> logs 30                      # daemon started on <tag>; heartbeat lines on <tag>; no error
   ```
   `~/deploys.log` shows `switch <from> -> <tag> migrations=8 breaking=0` (as the env user, `o db status` names current
   = 8, pending none). The first hourly `levels` run on the tag writes the last 48 h of chain prices for every
   `prices.yaml` ref and the `price_usd` levels from `price.token`; an `ORION ALERT <env> levels prices: ...` line: stop,
   bring `logs 50` to the thread.
3. **Queue the prices backfill, right after the switch:**
   ```
   ssh orion-<env> job run-now backfill-prices --from 2025-10-13
   ssh orion-<env> jobs --since <iso of the switch>       # repeat until the backfill job is `done`
   ```
   No `--to`: today (UTC), frozen and stored at enqueue (at most 550 days, checked at enqueue only, ruling R27); every
   `prices.yaml` ref, each from its own `valid_from` (ruling R2: the EVM refs 2025-10-13, AERO 2026-10-22 (ruling R36:
   its pools exist from 2026-10-21), HYPE and LIT 2026-10-01, PUMP 2026-10-12). It runs under the `job:prices` lock in
   10-min runs, each deferring to now at priority 70
   so the hourly `levels` job runs between them (ruling R28); a lost lease re-queues it (op prices has 3 attempts) and it
   resumes from `prices`, never rewriting a committed chain-day. The done line, `ORION BACKFILL <env> prices done in
   <time> (2025-10-13..<to>, <n> runs): <SYM> <rows> rows, ...; oldest hour <iso>; missing <reason n, ...>; calls
   <chain n, ...>; breaches <n>`, and the job row's `result` (`jobs`) carry the rows per ref, the calls per chain and the
   missing hours by reason: paste them into the thread and compare with Task 10's prod-copy run (rows per ref, calls
   within its measured count; a missing reason or a count it did not have: stop). `ORION WATCH <env> price ...` lines
   (at most a capped number per run, then one count line) are check breaches stored on the rows (`check_gap_pct`),
   never anomalies: list them for Mike with Task 10's. A `failed` job or an `ORION ALERT <env> backfill prices ...`
   line: stop, bring the job row and `logs 50` to the thread (a chain the writer stopped names itself:
   `price_chain_stopped: <chain> stopped at <iso>: <error>`; usually a missing or failing RPC URL).
4. **Save `mid/`** (after the backfill is `done`, before any reprice), the comparison base a stop is bisected against:
   ```
   for a in $A; do
     ssh orion-<env> report yield $a --day $(day $a) > ~/r2-<env>/mid/$a.json || echo "STOP: $a exit $?"
     ssh orion-<env> report yield $a --day $(d91 $a) > ~/r2-<env>/mid/$a-91.json || echo "STOP: $a-91 exit $?"
   done
   ```
5. **Chain coverage of the stored flows** (read-only; `compare-usd` reads `flow_usd_chain_v`):
   ```
   for a in $A; do ssh orion-<env> data compare-usd $a --days 400 > ~/r2-<env>/dry/compare-usd-$a.json; done
   for a in $A; do python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); a=sys.argv[2]; pre={"flow_usd.fees","flow_usd.yearn_revenue","flow_usd.yearn_styc_fee"} if a=="ycrv" else set(); bad=[m["metric"] for m in r if m["unpriced"]>0 and m["metric"] not in pre]; exp=["%s=%d" % (m["metric"], m["unpriced"]) for m in r if m["metric"] in pre]; print(a, "STOP: unpriced in "+",".join(bad) if bad else "ok", "(expected pre-remap: "+" ".join(exp)+")" if exp else "")' ~/r2-<env>/dry/compare-usd-$a.json $a; done
   ```
   **Expected before step 6 (pre-remap artifact): yCRV `flow_usd.fees`, `flow_usd.yearn_revenue` and
   `flow_usd.yearn_styc_fee` report `unpriced` > 0.** Those rows still carry the `coingecko:crvusd` /
   `coingecko:yearn-crv` token refs, which `prices.yaml` has no chain method for, until step 6's reprice remaps them to
   the crvUSD and yCRV address refs (its `remapped` entries); the view finds no chain price for a `coingecko:*` ref.
   Measured: Task 10's prod copy 52 / 88 / 308, stage 54 / 90 / 310 (2026-11-17), prod 54 / 90 / 311 (2026-11-19);
   the counts move with each env's data, so they are not pinned. The check above prints them as `expected pre-remap`
   and does not stop on them; it stops on any other metric or asset. Their gate is the re-check after step 6.
   **After step 6's `--yes` loop, re-run the coverage check with no exemption; every asset, yCRV included, must show 0
   unpriced** (a remap that missed a row: stop):
   ```
   for a in $A; do ssh orion-<env> data compare-usd $a --days 400 > ~/r2-<env>/yes/compare-usd-$a.json || { echo "STOP: $a exit $?"; break; }; done
   for a in $A; do python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); bad=["%s=%d" % (m["metric"], m["unpriced"]) for m in r if m["unpriced"]>0]; print(sys.argv[2], "STOP: unpriced after reprice: "+" ".join(bad) if bad else "ok"); sys.exit(bool(bad))' ~/r2-<env>/yes/compare-usd-$a.json $a || break; done
   ```
   (Stage and prod: 0 unpriced on all 13 after step 6.)
   `--days 400` is orion-remote's cap (`--days <1..400>`); it reaches the first flow day (2025-10-14) only while the
   block runs on or before about 2026-11-18. Later, the days older than 400 are not checked here: for them the gate is
   step 6's reprice dry run, whose `refused` list (exit 3) names every row with an hour without a chain price.
   Every other metric must have `unpriced` (`legacy_unpriced`: a row with hourly token amounts and an hour without a
   chain price) 0; otherwise stop (the backfill left a gap: re-queue it for that ref with `--refs`, or bring it to
   Mike). The gap columns (`gapPct`, `p50DayGapPct`, `p90DayGapPct`) are the chain-vs-CoinGecko move per metric; paste them beside
   Task 10's table.
6. **Re-price the stored flows: dry runs, then `--yes` per asset.** Dry runs first, all 13 (exit 3 = a row was
   refused):
   ```
   for a in $A; do
     ssh orion-<env> data reprice $a > ~/r2-<env>/dry/reprice-$a.json; rc=$?
     [ $rc -eq 0 ] || echo "STOP: $a reprice dry run exit $rc"
   done
   ```
   Check, and paste the per-metric counts (`repriced`, `unchanged`, `refused`, `skipped` by reason, `oldSum` ->
   `newSum`, `remapped`, `derived`) into the thread:
   - **No row refused.** Exit 3 (any `refused` entry: an hour with an amount and no chain price, fewer than 24 hours on a
     daily mean, no twin amount) is a stop for Mike, on stage too: the refused rows keep their CoinGecko value.
   - **Remaps:** the only `coingecko:*` refs anywhere are `coingecko:crvusd` and `coingecko:yearn-crv` (the
     `remapped` entries, to the crvUSD and yCRV address refs); any other `coingecko:*` ref: stop.
   - **PUMP:** Task 10's prod copy: 28 rows repriced and 363 skipped as `defillama_history` (the plan's estimate was
     about 21 / 369; ruling R29; the DefiLlama-era days
     wait for R6). Skipped reasons elsewhere are by design (`usd_native`, `third_party`, `disclosed`, `periodic`),
     never a silent keep: compare the counts with Task 10's.

   **Stop here. Prod: only on Mike's go** (after he has seen the dry-run counts). Then per asset, stopping at the first
   non-zero exit:
   ```
   for a in $A; do
     ssh orion-<env> data reprice $a --yes > ~/r2-<env>/yes/reprice-$a.json || { echo "STOP: $a exit $?"; break; }
   done
   ```
   Each `--yes` writes every row it touches to `~/home/repriced/<asset>-<UTCstamp>.json` on that env first (with the
   nightly `pg_dump`, the only copy of the old values: keep them), then rewrites `value` in place, one transaction per
   day under the asset lock, and recomputes the derived rates over the repriced days (ruling R30). Its counts must equal
   the dry run's. Then run step 5's re-check (no exemption): 0 `unpriced` on all 13, yCRV included. A dry run afterwards shows 0 `repriced` (all `unchanged`): a second `--yes` writes nothing, and a
   rerun after an interrupted `--yes` finishes the derived rates too.
7. **Rebuild the CoinGecko price levels: dry runs, then `--yes`.** First the rejected-row pre-check (ruling R39,
   read-only): the purge in step 8b refuses a rejected CoinGecko price row on or after its ref's `valid_from`, and
   neither the rebuild (it reads active rows only) nor any `--yes` can clear it:
   ```
   ssh orion-prod "sql-ro \"select asset_id, metric_key, count(*) filter (where status = 'rejected') as rejected, count(*) as total from observations where source_type = 'market_data' and metric_key in ('price_usd', 'diem_price_usd') group by asset_id, metric_key order by asset_id, metric_key\""
   ```
   Stage, once `orion-host.sh` has been re-run with `orion_stage_ro` (RET-41; on an older orion-remote it exits 64
   `sql-ro is prod-only`), the same over the stage key:
   ```
   ssh orion-stage "sql-ro \"select asset_id, metric_key, count(*) filter (where status = 'rejected') as rejected, count(*) as total from observations where source_type = 'market_data' and metric_key in ('price_usd', 'diem_price_usd') group by asset_id, metric_key order by asset_id, metric_key\""
   ```
   (before that re-run: `sudo -iu orion-stage`, then `o db query-ro "<the same select>"`, as in "Phase 2 tail: release
   with 0006"; Raymond has no sudo on venus, so that form needs Mike). **Expected:**
   `rejected` 0 on every row (Task 10's prod copy: 0 on every asset). Any `rejected` > 0: stop and ask Mike; do not run
   the rebuild. If the pre-check itself errors (a non-zero exit or an `error` JSON): stop, do not run the rebuild, and
   paste the command and its full output into the thread. Then the dry runs, all 13 (exit 3 = a row was refused):
   ```
   for a in $A; do
     ssh orion-<env> data rebuild-price-levels $a > ~/r2-<env>/dry/rebuild-$a.json; rc=$?
     [ $rc -eq 0 ] || echo "STOP: $a rebuild dry run exit $rc"
   done
   for a in $A; do python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); a=sys.argv[2]; pm=r["perMetric"]; bad=[m["metric"] for m in pm if m["refused"]]; bvf=sum(len(m["beforeValidFrom"]) for m in pm); want=25 if a=="aero" else 0; s="STOP: refused in "+",".join(bad) if bad else ("STOP: beforeValidFrom %d, expected %d" % (bvf, want) if bvf != want else "ok"); print(a, " ".join("%s rows=%d rebuild=%d refused=%d beforeValidFrom=%d" % (m["metric"], m["rows"], m["rebuilt"], len(m["refused"]), len(m["beforeValidFrom"])) for m in pm), s); sys.exit(s != "ok")' ~/r2-<env>/dry/rebuild-$a.json $a || break; done
   ```
   Per `market_data` `price_usd` / `diem_price_usd` row, a new row at the same `observed_at` from the newest chain or
   first-party price at or before `observed_at - 1 h`. A row with no such price within 6 h is refused (ruling R31) and
   listed: any refused row (a non-zero exit, or a `STOP` line; every step 7/8b check exits 1 on `STOP` and its loop
   stops at that asset) is a stop for Mike, on stage too, before any `--yes`
   here and before step 8 (the purge would refuse it anyway, ruling R38). A row observed before its ref's prices.yaml
   `valid_from` is listed as `beforeValidFrom`, never rebuilt and not refused (exit 0). **Expected (Task 10):** AERO
   `price_usd` 20 rebuilt + 25 `beforeValidFrom` (2026-09-24..2026-10-21; AERO's pools exist from 2026-10-21, ruling
   R36); every other asset 0 `beforeValidFrom`. Any other `beforeValidFrom` or refused row: stop. Paste the per-metric
   lines into the thread.

   **Stop here. Prod: only on Mike's go.** Then per asset, stopping at the first non-zero exit, and compare the counts:
   ```
   for a in $A; do
     ssh orion-<env> data rebuild-price-levels $a --yes > ~/r2-<env>/yes/rebuild-$a.json || { echo "STOP: $a exit $?"; break; }
   done
   for a in $A; do python3 -c 'import json,sys; d,y=(json.load(open(f)) for f in sys.argv[1:3]); c=lambda r: [(m["metric"], m["rebuilt"]) for m in r["perMetric"]]; s="ok" if c(d)==c(y) else "STOP: dry %s != yes %s" % (c(d), c(y)); print(sys.argv[3], s); sys.exit(s != "ok")' ~/r2-<env>/dry/rebuild-$a.json ~/r2-<env>/yes/rebuild-$a.json $a || break; done
   ```
   The `--yes` counts (`rebuilt`) must equal the dry run's; it deletes nothing.
8. **Purge the CoinGecko prices, then the CoinGecko price levels: each a dry run, then `--yes`.**

   8a. `purge-prices` dry run:
   ```
   ssh orion-<env> data purge-prices --source coingecko > ~/r2-<env>/dry/purge-prices.json || echo "STOP: purge-prices dry run exit $?"
   python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); print("rows", sum(p["rows"] for p in r["prices"]), "refs", len(r["prices"]), "deletedTokens", r["deletedTokens"]); print("STOP: keptTokens "+json.dumps(r["keptTokens"]) if r["keptTokens"] else "ok")' ~/r2-<env>/dry/purge-prices.json
   ```
   `purge-prices` is refused (non-zero exit, `error` in the JSON) while any active observation still has a
   `coingecko:*` token ref (step 6 remaps them). Its dry run must have `keptTokens` empty (`[]`); a kept `coingecko:*`
   row: stop. It shares the `job:prices` run lock with the prices backfill, so it is refused while a backfill run
   holds it (step 3 must be `done`). Paste the rows per ref and `deletedTokens`.

   **Stop here. Prod: only on Mike's go.** Then the `--yes` (irreversible but for its export) and the count check:
   ```
   ssh orion-<env> data purge-prices --source coingecko --yes > ~/r2-<env>/yes/purge-prices.json || echo "STOP: purge-prices exit $?"
   python3 -c 'import json,sys; d,y=(json.load(open(f)) for f in sys.argv[1:3]); c=lambda r: (sorted((p["tokenRef"], p["rows"]) for p in r["prices"]), sorted(r["deletedTokens"])); print("ok" if c(d)==c(y) else "STOP: dry %s != yes %s" % (c(d), c(y)))' ~/r2-<env>/dry/purge-prices.json ~/r2-<env>/yes/purge-prices.json
   ```
   Its `--yes` writes `~/home/purged/prices-coingecko-<UTCstamp>.json` (`exportFile`, `exportSha256` in the JSON): keep
   it.

   8b. `market_data` price-level purge, dry runs:
   ```
   for a in $A; do
     m=price_usd; [ $a = vvv ] && m=price_usd,diem_price_usd
     ssh orion-<env> data purge $a --metrics $m --source-type market_data > ~/r2-<env>/dry/purge-$a.json || echo "STOP: $a purge dry run exit $?"
   done
   for a in $A; do python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); a=sys.argv[2]; pm=r.get("perMetric", []); wr=sum(len(m.get("withoutReplacement", [])) for m in pm); want=25 if a=="aero" else 0; s="STOP: error "+json.dumps(r["error"]) if "error" in r else ("STOP: withoutReplacement %d, expected %d" % (wr, want) if wr != want else "ok"); print(a, " ".join("%s observations=%d withoutReplacement=%d" % (m["metric"], m["observations"], len(m.get("withoutReplacement", []))) for m in pm), s); sys.exit(s != "ok")' ~/r2-<env>/dry/purge-$a.json $a || break; done
   ```
   Paste the per-metric lines. The purge refuses (non-zero exit, `error` in the JSON, nothing deleted)
   a targeted row with no rebuilt row at its `observed_at` (`purge_unreplaced_price_level`, ruling R38), except a row
   observed before its ref's `valid_from`: that one is deleted and listed per metric as `withoutReplacement` (ids,
   days). **Expected (Task 10):** 25 `withoutReplacement` for AERO only (2026-09-24..2026-10-21; Mike 2026-11-14:
   "Purge"), none elsewhere. Any other `withoutReplacement` or any refusal (unreplaced row, open anomaly, a kept row
   referencing a purged one): stop and bring it to Mike. An asset with no CoinGecko price row reports nothing to purge.

   **Stop here. Prod: only on Mike's go.** Then per asset, stopping at the first non-zero exit, and compare the counts:
   ```
   for a in $A; do
     m=price_usd; [ $a = vvv ] && m=price_usd,diem_price_usd
     ssh orion-<env> data purge $a --metrics $m --source-type market_data --yes > ~/r2-<env>/yes/purge-$a.json || { echo "STOP: $a exit $?"; break; }
   done
   for a in $A; do python3 -c 'import json,sys; d,y=(json.load(open(f)) for f in sys.argv[1:3]); c=lambda r: [(m["metric"], m["observations"]) for m in r["perMetric"]]; s="ok" if c(d)==c(y) else "STOP: dry %s != yes %s" % (c(d), c(y)); print(sys.argv[3], s); sys.exit(s != "ok")' ~/r2-<env>/dry/purge-$a.json ~/r2-<env>/yes/purge-$a.json $a || break; done
   ```
   Each `--yes` writes `~/home/purged/<asset>-price_usd[+1]-<UTCstamp>.json`: keep them all. Each deleted count must
   equal its dry run's.
9. **Save `after/`:**
   ```
   for a in $A; do
     ssh orion-<env> report yield $a --day $(day $a) > ~/r2-<env>/after/$a.json || echo "STOP: $a exit $?"
     ssh orion-<env> report yield $a --day $(d91 $a) > ~/r2-<env>/after/$a-91.json || echo "STOP: $a-91 exit $?"
   done
   ```
10. **The gate: `after/` against `before/`, within Task 10's signed table:**
    ```
    for a in $A; do for f in $a $a-91; do
      python3 tools/phase3-proof/flatdiff.py ~/r2-<env>/before/$f.json ~/r2-<env>/after/$f.json \
        --allow tools/phase3-proof/r2-allowlist.json --asset $a || echo "STOP: $f flatdiff exit $?"
    done; done
    ```
    Every report must exit 0: USD figures move only within the bounds (each = max(2x the signed proof's measured
    move, ruling R41's class floor from the measured 90-day hourly chain-vs-CoinGecko gaps); README `r2-allowlist.json`),
    the price-basis / provenance text moves as listed, and token amounts, supply, grades and every
    non-USD field are unchanged. Exit 1 (an unallowed path) or 2 (bad input): stop, paste the output, bring both files
    (and `mid/`, to tell the switch and backfill from steps 6-8) to Mike; on stage: no prod deploy.

Stage: steps 0-10 under the release go, then the soak (one scheduled 02:45 UTC nightly on the tag, section 3).
Prod: on Mike's go after the soak passes, steps 0-10 with `<env>` = `prod`, each `--yes` (steps 6, 7, 8a, 8b) only
on Mike's go for prod, given at that step's "Stop here" line: never paste a prod `--yes` block before the go.

**Soak note.** Through the stage soak stage's USD figures differ from prod's by the re-pricing (prod is still on
CoinGecko until its own block): stage-vs-prod report parity is not the check. The soak verdict is the section 3 gate
(no source failed on stage that is not failed in prod's last nightly) plus stage's figures compared against the Task 10
signed table (not against prod), no failed source, and no `ORION WATCH stage price ...` breach without a stated
cause. The controller updates Raymond's soak cron prompt (outside
the repo) for this before the stage deploy; nothing in the repo changes for it.

**Rollback across this release** (section 5): allowed, and short-lived by design. 0008 is expand-only, so
`orion-2026.11.12.1` runs on schema 8. It reads `flow_usd_v`, which prefers a CoinGecko `prices` row but falls back to
a stored price of any source (the newest within 6 h at or before the hour, `0005_tokens_prices.sql`). Its report takes
that view USD for a row with every hour priced (`usd_basis` `hourly`) whose day starts within 90 days of its
`fetched_at` (`pricedHourlyAtIngest`), and the stored `value` for every other row. After step 8a (no CoinGecko rows
left) the view prices those hourly rows from the chain rows the backfill wrote, and `value` elsewhere is the one step 6
repriced: the figures stay chain-priced until that release's own nightly scans and hourly `levels` write CoinGecko
prices and `price_usd` rows again (which the view then prefers). A rollback between steps 3 and 8 (CoinGecko rows still
present): the old view prefers them, so the old reports show CoinGecko-priced figures again on those hourly rows, over a
`value` that step 6 may have partly repriced; no data is lost (the chain rows stay, and every `--yes` wrote its export).
On the roll-forward, save `before/` again (step 0) on the rolled-back release, since its reports are the new base.
So a rollback is fixed forward within days (a new R2 tag, then steps 3-10 again for the days it wrote). Before
`rollback`: `ssh orion-<env> jobs` and wait until the prices backfill is `done` (a running one holds the worker; the
drain waits for the current run's budget, at most 10 min plus one chain-day). A prices backfill still `queued` or
deferred when the older release takes over fails silently there (it has no handler for op `prices`): after rolling
forward, queue it again with `job run-now backfill-prices --from 2025-10-13` (it skips every stored hour). The older
release's orion-remote verbs are unchanged; the four R2 verbs fail with Orion's own unknown command error on it.

## Phase 3 R3 release

The release that carries Phase 3 R3, circulating supply on chain (`feat/phase3-r3-supply`; plan
`docs/superpowers/plans/2026-11-19-orion-phase3-r3-circulating-supply.md`, its Task 6, and the followups note
`docs/superpowers/notes/2026-11-19-orion-phase3-r3-followups.md`): every asset's `circulating_supply` from an owned
method (`chain.view_sum` with `times` / `locked_schedule`, `hype.circulating_supply`, `solana.supply_less_owners`), a
`coingecko` source of any field refused at load, filing and approve (no code path calls `/coins/markets` after the
switch), the N5 `level_gap_pct` / `reserved_balance` WATCH lines, and two one-time steps: `data rebuild-supply-levels`
re-reads each stored circulating row of another source at the block of its `observed_at`, then `data purge
--source-type market_data` deletes every CoinGecko circulating row, refusing one a rebuild could have replaced
(`purge_unreplaced_supply_level`). **No migration**: the release runs on schema 8 and `orion-2026.11.15.1` still runs
after it (rollback, below). Verbs used, all in the verb reference above: `report yield`, `status`, `logs`, `jobs`,
`sql-ro` (both envs), `data rebuild-supply-levels <a> [--yes]` (R3 release on), `data purge <a> --metrics
circulating_supply --source-type market_data [--yes]`. `ST`/`PR` = the stage/prod ssh commands above.

**Prerequisites (once, before the staging deploy):**

1. **Task 7 is signed.** The proof on a prod copy (plan Task 7) is done and Mike has signed its per-asset table
   (circulating, marketCap, mcap/revenue, mcap/holder flow, HF/mcap, old -> new; the refused and notRebuildable lists;
   the archive call count). The tag carries `tools/phase3-proof/r3-allowlist.json` (N4 classes: S `ratio` = the signed
   ratio ± 0.01, L exact label pins, G and AERO no entry; **HYPE and PUMP class S = `"new": null` pins at D**, ruling
   R21: s3 purges every HYPE/PUMP circulating row, and with no circulating row at or before D's as-of their
   `marketCap`, `multiples.mcapTo*` and `perToken.*` (per circulating) are null in the D report (their history starts
   on the release day, N2), which a `ratio` bound cannot hold; the signed table shows `-> null` for them; D-91 is
   unchanged for all 13) and `tools/phase3-proof/r3-signed-circulating.json` (the
   signed circulating value per asset, `{"<asset>": <tokens>, ...}`: s1's ±2% check). No tag before the sign-off. s1
   stops (before deploying) without `r3-signed-circulating.json`; s4 stops (before any call) without
   `r3-allowlist.json`. Neither script checks the other file.
2. **N6: Mike re-runs `orion-host.sh` once more** from a fixed snapshot of `scripts/provision/` at the R3 release sha,
   exactly as in the R1 release step 1 above (the snapshot commands, the same flags, paste back the SELF-CHECK). Stage
   `sql-ro` already exists since 2026-11-20 (`orion_stage_ro`, from the `/home/hermes/orion-provision-06955e0`
   snapshot); this re-run adds only R3's `data rebuild-supply-levels` verb. Check (s0 runs both and stops otherwise):
   `$ST data rebuild-supply-levels` exits 64 with its usage line (`orion-remote: asset required (usage: data
   rebuild-supply-levels <asset> [--yes] (a dry run without --yes))`), and `$ST "sql-ro \"select current_user\""`
   prints `orion_stage_ro`. On an older orion-remote the verb is refused before Orion runs (nothing written).
3. **Merge and tag on `main`.** `feat/phase3-r3-supply` fast-forwarded to `main`, tag `orion-YYYY.MM.DD.N` on `main`,
   branch and tag pushed (HTTPS + `GH_PAT`), then `scripts/release/build.sh <tag>` (section 1). The block's scripts run
   from a checkout of that tag (`T` below: a detached worktree of the tag), never from a moving branch.
4. **A normal deploy, staging first.** No migration: no `--breaking`, no pre-deploy dump, rollback allowed. Stage, one
   scheduled nightly soak (section 3 and the soak note below), then prod on Mike's go.

**Timing.** Outside 05:00-06:30 PT and the env's nightly -4 h / +2 h (stage nightly 02:45 UTC: run 04:45-22:45 UTC;
prod 00:45 UTC: 02:45-20:45 UTC). **No nightly between s0 and s1's switch**: a nightly on the old release adds one
`market_data` row per CoinGecko asset, and s2 then stops on step 1's counts (rerun from s0 with a fresh work dir).
After the switch a nightly adds rows on the new source only, which no check counts as stale. The report day is `D` =
today-2 UTC, saved once by s0 in `~/r3-<env>/days.json` and read by s4: D+1 is then a complete past day, so no hourly
price or level written during the block falls inside D's as-of. Both envs are on schema 8, so `staging_refresh`
(Sunday 10:30 UTC) does not refuse a prod dump: **no Sunday 10:30 UTC between the stage switch and the end of prod's
s3** (steps 7-8; until then prod holds CoinGecko rows, and a refresh copies them, and prod's whole state, onto stage).
If one does fall there, redo stage after it with a fresh work dir (move `~/r3-stage` away): s0, s2, s3, s4 (s1's
deploy is already done: run its step 3-4 checks by hand). On stage, `levels` runs every 6 h (00:15, 06:15, 12:15,
18:15 UTC; prod hourly at :15): deploy stage shortly before one of those slots, or s1 waits up to 6 h 30 min for it.

**Per-env release block** (`<env>` = `stage`, then `prod`). One script per pre-approved stage, each one terminal call
(so one approval prompt): `set -u`, every check prints `ok` or `STOP: <reason>` and the script exits 1 at the first
STOP; every expected count is read from step 1's file `~/r3-<env>/expected.json`, none is typed into a script. Work
dir `~/r3-<env>/{before,after,dry,yes}` on the machine running the block. The 13 assets: `aero cake crv cvxcrv hype
link lit pump sdcrv sky uni vvv ycrv`. The checks live in `tools/phase3-proof/r3_check.py` (each subcommand's rule is
in its docstring; `r3_check.py sql <name>` prints the `sql-ro` query a step runs); every script has a `--fake <dir>`
mode with no ssh (`tools/phase3-proof/r3-lib.sh`; tested by `tools/phase3-proof/test_r3_scripts.py`).

```
T=<checkout of the release tag>
$T/tools/phase3-proof/r3-s0.sh <env>                         # steps 0-1, read-only, no --yes
$T/tools/phase3-proof/r3-s1.sh <env> <tag> --tools $T        # steps 2-4: deploy, the switch, levels coverage
$T/tools/phase3-proof/r3-s2.sh <env>                         # steps 5-6: stale coverage, rebuild (dry, --yes)
$T/tools/phase3-proof/r3-s3.sh <env>                         # steps 7-8: purge (dry, --yes), re-checks at 0
$T/tools/phase3-proof/r3-s4.sh <env> --tools $T              # steps 9-10: after/, the flatdiff gate
$T/tools/phase3-proof/r3-s2.sh <env> --resume                # only after a STOP inside s2's --yes loop, on Mike's go
$T/tools/phase3-proof/r3-s3.sh <env> --resume                # only after a STOP inside s3's --yes loop, on Mike's go
```

Stage: s0-s4 under the release go. **Prod: s1, s2 and s3 each only on Mike's go** (or under his conditional
pre-approval of that whole stage), given in the thread after he has seen stage's output of the same script and prod's
s0 counts. s2 and s3 run their dry runs and every dry-run check before their first `--yes`, so a deviation stops them
before anything is written; the go covers "dry runs, and `--yes` if every check is ok". Paste each script's full
output into the thread.

**After a STOP.** A STOP before a script's first `--yes` wrote nothing: fix the cause (Mike decides) and rerun the same
script. **A STOP part way through s2's or s3's `--yes` loop** (some assets, or some days of one asset, already
written): bring it to Mike; a plain rerun stops at its first check, because step 1's counts no longer hold, and s0 again
is not valid mid-release. On his go, rerun the same script with `--resume`. It skips the "stale / market_data = step 1's
count" check and instead requires, per asset, *already done since step 1 + remaining = step 1's count*, from the rows'
provenance: s2 counts the already rebuilt rows as the active circulating rows whose locator carries `rebuilt` (less
step 1's count of them), the remaining as the stale rows still active, against step 1's stale count, and each dry run
must show step 1's counts less the already rebuilt; s3 counts the already purged rows as step 1's `market_data` total
less the `market_data` rows now, and each dry run (only the assets with rows left) must find exactly the rows now. Then
`--yes` on the rest only, and the same yes == dry, second dry runs and re-checks as a first run (`dry/resume-*`,
`yes/resume-*`; the first run's files stay). Any count that does not add up: stop, Mike decides. **A STOP in s1's step
4** comes after the deploy: do not rerun s1 (it would deploy again); run the step 4 checks by hand (`r3_check.py
levels-job` / `levels-post` on fresh `jobs` and `sql-ro levels` reads) once Mike has seen the cause.

**Expected artifacts (section 7).** Measured, not pinned: the scripts read step 1's file. Prod 2026-11-19 14:30Z
(they grow by one row per CoinGecko asset per nightly until the block runs); stage: its own step 1 (437 `market_data`
rows on 2026-11-20).

| artifact | seen by (exempt, counts printed) | measured | cleared by | re-check with no exemption |
|---|---|---|---|---|
| `latest_levels` `circulating_supply` rows with `source_type = market_data` (the old release wrote them; latest-only) | step 4 before the first hourly `levels` run on the tag: `expected pre-switch: 9 (assets ...)` | 9: cake crv hype link lit pump sky uni vvv | that run (it overwrites each from the new source) | step 4 after that run: 0; step 8 again: 0 |
| active `market_data` `circulating_supply` rows | step 5 (s2, before the rebuild): `expected pre-rebuild` | aero 45 (44 before its `rebuild_from` 2026-11-10 + 1 at 2026-11-10T00:45Z), cake 40, crv 43, hype 55, link 37, lit 38, pump 37, sky 36, uni 40, vvv 57 = 428 | step 6 (rebuilt: cake crv link lit sky uni vvv, and aero's 1 row on/after its `rebuild_from`: 2026-11-10T00:45Z, ruling R20), step 7 (deleted, all 10; hype, pump and aero's 44 before 2026-11-10 as `withoutReplacement`) | step 5 after step 6's `--yes`: only hype's, pump's and aero's notRebuildable rows left (step 1's counts); step 8: 0 `market_data` rows of any metric, 0 stale rows on all 13 |
| the wrappers' active rows on the old `erc20_supply` locator (`contract_state`, `call = totalSupply()`) | step 5: `expected pre-rebuild` | cvxcrv 39, sdcrv 39, ycrv 39 | step 6 (rebuilt) | step 5 after step 6's `--yes`: 0; step 8: 0 |
| kept: active circulating rows of another `source_type` than `market_data` / `contract_state` and not the new source (ruling R15: never a rebuild target, untouched by steps 6 and 7) | step 1 records them per asset (`kept (never a rebuild target ...)`); step 6's dry runs list them as `kept` | vvv 1 (prod id 3, the 2026-09-18 `disclosure` row, 48.35M, N3 "keep") | nothing: they stay | every later check: per asset exactly step 1's count (`[kept, as step 1: vvv disclosure=1]`; the rebuild's `kept` list the same length); a kept row step 1 did not record: stop |

Any other stale circulating row (an active `market_data` or `contract_state` row whose locator kind is neither the
asset's new source nor a wrapper's old locator) is no listed artifact: s0 stops on it.

0. **Save `before/` (s0)**: the N6 checks above, then D = today-2 UTC and D-91 into `days.json` (written once; a rerun
   keeps it), then `report yield <a> --day D` and `--day D-91` for the 13 into `before/<a>.json`, `before/<a>-91.json`.
1. **Write the expected-counts file (s0)** from `sql-ro` (both envs): per asset the `circulating_supply` rows grouped by
   `source_type` and locator kind (`adapter`, else `call`, else `provider`), active (`superseded_by is null and status
   <> 'rejected'`) and total, and AERO's active rows before its `rebuild_from` (2026-11-10); the `latest_levels`
   circulating rows by `source_type`. From these, per asset: the kept rows (any other `source_type`, ruling R15:
   counted, never rebuilt or purged; prod: vvv's `disclosure` row, 1), the stale rows (`market_data` + old locator), the
   notRebuildable ones (HYPE and PUMP: every stale row; AERO: those before 2026-11-10; any other: 0), the expected
   `rebuilt` (stale - notRebuildable) and `withoutReplacement` (the notRebuildable `market_data` rows of every status:
   the purge deletes and lists superseded rows too; prod has none superseded), and the active
   rows already carrying `locator.rebuilt` (0 before the first rebuild; `--resume`'s base). s0 prints one
   line per asset: paste them.
2. **Deploy (s1)**: `scripts/release/deploy.sh <env> <tag>` from `$T`; the report is printed (paste it) and must name the
   tag with `migrations applied: none`.
3. **Check the switch (s1)**: `status` names the tag as current; `logs 30` has `daemon started: ... release <tag>` and
   no `ORION ALERT` / error line; `sql-ro` `max(id)` of `schema_migrations` = 8.
4. **Levels coverage (s1, read-only), before and after the first hourly `levels` run on the tag.** Before it: the
   `latest_levels` `market_data` circulating rows must be exactly step 1's (printed `expected pre-switch: 9 (assets
   ...)`; any other count or asset: stop). `latest_levels` is read first and `jobs --since <switch>` after it: when that
   jobs read shows a `levels` job on the tag that started after the switch (running or ended), the run may have
   overwritten rows already, so the pre-check is skipped with a note (`levels pre skipped (...)`), never a false stop.
   Then `jobs --since <switch>` every 300 s (sleeps of 300 s, prod at most 75 min, stage 6 h 30 min) until a `levels`
   job on the tag that **started after the switch** is `done`: running and queued jobs, and any job that started before
   the switch, are ignored; `failed`, or a result with any `failed` source: stop. Only then is `latest_levels` read. **Re-check with no exemption: 0 `market_data` rows in
   `latest_levels`, and each asset's new circulating value within ±2% of its signed value** (more: stop).
5. **Stale-definition coverage (s2, read-only)**: per asset the active circulating rows not on the asset's new source
   must be exactly step 1's `market_data` and old-locator counts (printed `expected pre-rebuild`), and its kept rows
   exactly step 1's kept count; any other source type, asset or count: stop (a mismatch usually means an old-release
   nightly ran after s0).
6. **Rebuild (s2): 13 dry runs, then `--yes`.** `data rebuild-supply-levels <a>` dry run; expected exactly, per asset
   from step 1's file: `rows` = its stale rows, `rebuilt` = cake, crv, link, lit, sky, uni, vvv (`market_data`) and
   cvxcrv, sdcrv, ycrv (old locator) all of them, aero its rows on/after 2026-11-10 (prod 2026-11-19: 1, the
   2026-11-10T00:45Z CoinGecko row, rebuilt with the on-chain definition prod itself used from 03:31Z that day; ruling
   R20), `notRebuildable` = every row of hype and pump and aero's before 2026-11-10 (prod: 44), `kept` =
   step 1's kept count (vvv 1: its disclosure row, untouched), `refused` 0 everywhere (a refused row or exit 3: stop,
   Mike decides; the row keeps its old value). Then `--yes` x13 (applied,
   counts == the dry run's), a second dry run x13 (`rebuilt` 0), and step 5 again: the only stale rows left are hype's,
   pump's and aero's `market_data` rows (step 1's counts), cleared by step 7.
7. **Purge (s3): dry runs, then `--yes`**, on the assets step 1 found `market_data` rows for (the 10): `data purge <a>
   --metrics circulating_supply --source-type market_data`; expected: `observations` = step 1's `market_data` total,
   `withoutReplacement` = step 1's every-status count of the notRebuildable `market_data` rows (all of hype's and pump's,
   aero's before 2026-11-10: prod 44), every other asset 0; any refusal (`error` in the JSON,
   e.g. `purge_unreplaced_supply_level`: a row step 6 should have replaced): stop. `--yes` per asset: applied, counts ==
   the dry run's; each `exportFile` (`~/home/purged/<asset>-circulating_supply-<UTCstamp>.json` on the env) and its
   `exportSha256` go to `~/r3-<env>/yes/exports.txt`: keep them (rollback evidence, never served; N3).
8. **Re-check with no exemption (s3, `sql-ro`)**: `select count(*) from observations where source_type =
   $$market_data$$` = 0; `latest_levels` `market_data` circulating rows = 0; step 5's check shows 0 stale rows on all
   13.
9. **Save `after/` (s4)**: the same 26 reports (`--day D`, `--day D-91` from `days.json`).
10. **Gate (s4)**: `$T/tools/phase3-proof/flatdiff.py before/<f>.json after/<f>.json --allow
    $T/tools/phase3-proof/r3-allowlist.json --asset <a>` for the 26: all exit 0. Otherwise s4 prints every report's
    unallowed paths (before -> after) and stops: no widening on the spot; an addendum allowlist file on Mike's ruling,
    as R43. On stage: no prod deploy until then.

**Soak (stage):** one scheduled 02:45 UTC nightly on the tag (section 3), no failed source, and none of the three N5
WATCH lines without a stated cause: `ORION WATCH CRV: circulating_gap_curve outside ...` and `ORION WATCH LINK:
circulating_gap_chainlink outside ...` (the `level_gap_pct` checks, in the nightly report body) and `ORION WATCH PUMP:
reserved_balance change_pct ...` (posted by the hourly `levels` job); the lines carry no env (src/notify/format.ts
`formatWatchPost`: `ORION WATCH <SYM>: <metric> <rule> <value>`), so read them in stage's channel; the
snapshot `full` body shows the new `marketCap`; Raymond's soak cron resumes with its "known queue" line naming R3's
moves (circulating and what it feeds, per the signed table; the controller updates the prompt outside the repo).
Stage-vs-prod parity is not the check while prod is still on CoinGecko circulating.

**Rollback across this release** (section 5): allowed. No migration, so `scripts/release/deploy.sh <env>
orion-2026.11.15.1` (or `--rollback`) runs, but the old code writes CoinGecko circulating again at its first hourly
`levels` run (`latest_levels`) and nightly (new `market_data` observations), which steps 7-8 would have to purge again
after rolling forward. Rebuilt rows stay (the old release reads them as stored circulating rows); purged rows are only
in the exports. After a rollback and roll-forward: s0 again with a fresh work dir (its counts are the new base), then
s2-s4. The older orion-remote verbs are unchanged; `data rebuild-supply-levels` fails with Orion's own unknown command
error on the old release (nothing written).

## Phase 3 R4 release

The release that carries Phase 3 R4, AERO revenue on chain (`ret-20-aero-pool-scan`; spec
`docs/superpowers/specs/2026-11-27-orion-phase3-r4-aero-pool-scan-design.md` sections 6 and 9, plan
`docs/superpowers/plans/2026-11-27-orion-phase3-r4-aero-pool-scan.md`): AERO's income statement from the `pool_scan`
adapters `pool.tape_fees_daily` / `pool.vrm_incentives_daily` on the 8 Aero chains, priced on chain, five new metrics
(`flow_usd.voter_fees`, `flow_usd.lp_fees`, `flow_usd.pool_fees_gross`, `flow_usd.vote_incentives`,
`flow_usd.protocol_subsidy`, `since: 2026-10-22`), and DefiLlama's `flow_usd.fees` retired. **No migration**, no new
orion-remote verb (so no `orion-host.sh` re-run): the block uses `status`, `logs`, `jobs`, `report yield`, `sql-ro` (both
envs), `data purge <a> --metrics ... [--yes]` and `job run-now backfill <a> --metrics ... --backfill-days <n>`. The 12
other assets are byte-identical (the Task 10 prod-copy proof; gate `tools/phase3-proof/r4-allowlist.json`, AERO entries
only, filled by Task 10).

**Prerequisites (once per env, Mike, before that env's deploy):**

1. **The six new RPC URLs in `~/shared/.env`** (`ORION_OP_RPC_URL` OP Mainnet 10, `ORION_ARB_RPC_URL` Arbitrum 42161,
   `ORION_INK_RPC_URL` Ink 57073, `ORION_ROBINHOOD_RPC_URL` Robinhood 4663, `ORION_ARC_RPC_URL` Arc 5042,
   `ORION_ELYSIUM_RPC_URL` Elysium 99901; `src/ingest/transport/chainRpcEnv.ts` `CHAIN_RPC_ENV`), next to the existing
   `ORION_BASE_RPC_URL` and `ORION_ETH_RPC_URL`, which the scan also reads (Base also anchors Elysium's prices). Each must
   serve archive `eth_call` at past blocks (the scoping used one Alchemy app: `https://<chain>-mainnet.g.alchemy.com/v2/<key>`,
   Elysium `elysium-mainnet`). None of the six has a keyless default: an unset var fails every AERO pool metric with
   `no_rpc_url` naming it (the scan never stores a partial-chain sum), so the first nightly after the deploy fails AERO's
   revenue on that env. The daemon re-reads `.env` per job, so no restart is needed after adding them.
2. **Merge and tag on `main`**, then `scripts/release/build.sh <tag>` (section 1); the block's scripts run from a
   checkout of the tag (`T`).
3. **A normal deploy, staging first**: no `--breaking`, rollback allowed (below). Stage, one scheduled nightly soak, then
   prod on Mike's go.

**Timing.** The backfill runs outside the env's backfill gate, the nightly -4 h / +2 h (prod nightly 00:45 UTC: allowed
02:45-20:45 UTC; stage nightly 02:45 UTC: allowed 04:45-22:45 UTC), and outside the RPC quiet windows 16:30-17:15 and
05:00-06:30 PT;
`r4-backfill.sh` refuses to start, and to queue each further job, inside either or within 15 min before one opens. ~40
min for 2026-10-22 -> yesterday (~6 jobs; each ~5-10 min, more while an hourly `levels` job holds the worker).

**Per-env block** (`<env>` = `stage`, then `prod`; paste every output into the thread):

1. **Save `before/`**: `report yield <a> --day D` for the 13 (D = yesterday UTC) with the release still current
   (Task 10's gate compares against them).
2. **Deploy**: `scripts/release/deploy.sh <env> <tag>` from `$T`; the report names the tag with `migrations applied:
   none`. Then `status` (current = the tag) and `logs 30` (`daemon started: ... release <tag>`, no `ORION ALERT`).
3. **Purge, backfill, verify (one script, one approval):**

   ```
   $T/tools/phase3-proof/r4-backfill.sh <env> [--expect-fees <n>]     # prod at scoping: --expect-fees 308
   ```

   It reads `sql-ro` for AERO's `flow_usd.fees` rows by source type (only `third_party` and `derived`: prod at scoping
   306 + 2 = 308) and any open anomaly on that metric (one stops it: `data purge` refuses them, `purge_open_anomaly`;
   resolve each on Mike's go with the note "source removed in R4", then rerun). Then the purge dry run `data purge aero
   --metrics flow_usd.fees` (must find exactly the `sql-ro` rows, `configured: false`: on the old release the metric is
   still configured and the purge refuses, `purge_configured_metric`), then asks `Type yes:` on stdin; only `yes` runs
   `--yes`, whose counts must equal the dry run's. The export file (`~/home/purged/aero-flow_usd.fees-<UTCstamp>.json`
   on the env) and its sha256 are printed and appended to `~/r4-<env>/exports.txt`: keep them (the only copy of the
   DefiLlama history besides the nightly dumps). The metric is retired, so its cursor
   (`defillama:aerodrome:dailyHoldersRevenue>flow_usd.fees`) goes with the last row. Run from a terminal, or after
   reading a first run's dry-run lines pipe the answer (`echo yes | $T/tools/phase3-proof/r4-backfill.sh <env> ...`;
   its ssh calls never read stdin). A purge already done is skipped on a rerun.
   Then `job run-now backfill aero --metrics <the five> --backfill-days <days since 2026-10-22>` at most
   ceil(missing / 7) + 1 times, one job at a time: each scans the 7 oldest days still missing (plus the 3 revision
   days), the script prints each chunk's days before queueing it and the job's `remaining_missing` lines after, polls
   `jobs --since <slot>` every 60 s (at most 3 h a job) and requires the job `done` and at least one missing day
   stored. A failed job (any chain-day's read failing or coverage under 95%) stops it: read `logs`, fix, rerun (it
   resumes from the days still missing). Last, `sql-ro`: each of the five metrics has exactly one active one-day row per
   day 2026-10-22 -> yesterday (`verify ok (5 metrics x N days ...)`).
4. **Gate**: `report yield <a> --day D` for the 13 into `after/`, then `$T/tools/phase3-proof/flatdiff.py
   before/<a>.json after/<a>.json --allow $T/tools/phase3-proof/r4-allowlist.json --asset <a>`: the 12 others exit 0
   with no entry; AERO within the signed entries. A path outside them stops the block (Mike decides; no widening on the
   spot).

**Soak (stage):** one scheduled nightly on the tag with no failed source, AERO's pool metrics written for yesterday,
coverage >= 99% on all 8 chains (each row's `slice.chains.<id>.pricedPct`; under 99% posts an advisory
`pool_scan:coverage:<chain>` anomaly), and no drift warning without a stated cause. The soak cron's "known queue" line
names AERO's moves (revenue, holder flow, below-line, window label, priceBasis `onchain_usd`); the 12 others must match
prod. **Acceptance (dev-only, offline, controller):** `tools/phase3-proof/r4_acceptance.py <saved AERO rows>
<saved DefiLlama holders revenue> --dl-stamp start|end`: every day 2026-10-23 -> D within ±3% (2026-10-22 exempt); it
reads files only. `--dl-stamp` is required and names the file's convention: `start` for a raw api.llama.fi summary
chart download (the row stamped D covers day D), `end` for Orion's stored DefiLlama rows or the prod purge export of
`flow_usd.fees` (the row stamped D+1 covers day D). The wrong one shifts every day by one and fails falsely.

**Rollback** (section 5): allowed (no migration), but `orion-2026.11.21.1` reads DefiLlama again for `flow_usd.fees`:
with the rows and the cursor purged, its first fetch re-imports the DefiLlama window (up to `ingest.backfill_days`,
100 days, as revised by DefiLlama since; the purged hand-corrected rows only come back from the export), and
the five pool metrics' rows stay (the old config does not read them). Rolling forward again: run step 3 again (it
purges the re-fetched rows; the backfill finds nothing missing).

## Phase 3 R5 release

The release that carries Phase 3 R5, HYPE revenue first-party (`ret-21-hype-revenue`; spec
`docs/superpowers/specs/2026-11-30-orion-phase3-r5-hype-revenue-design.md`, plan
`docs/superpowers/plans/2026-11-30-orion-phase3-r5-hype-revenue.md`): HYPE's trading revenue from the Assistance Fund's
inflow (`flow_usd.af_fee_buys`, `flow_usd.af_fee_inflow`, Hyperliquid `info` API) / 0.99, burned fees
(`flow_usd.hype_burned`), HLP 1% as a cited cost, two monitor_only levels (`af_hype_balance`, `hype_supply_gross`), and
DefiLlama's `flow_usd.af_buyback` / `flow_usd.revenue_proxy` plus the interim `flow_usd.af_buys_direct` retired and
purged. **No migration**, no new orion-remote verb (no `orion-host.sh` re-run): the block uses `status`, `logs`, `jobs`,
`report yield`, `sql-ro`, `data purge hype --metrics ... [--yes]` and `job run-now backfill hype --metrics ...
--backfill-days <n>`. The 12 other assets are byte-identical (Task 7 prod-copy proof run 2, 0 diffs at D and D-91; gate
`tools/phase3-proof/r5-allowlist.json`, HYPE entries only). No new env var: HYPE's price already reads
`ORION_ETH_RPC_URL` (Chainlink USDC/USD).

**Prerequisites:** merge and tag on `main`, `scripts/release/build.sh <tag>`; the block's scripts run from a checkout of
the tag (`T`). A normal deploy, staging first, one scheduled nightly soak, then prod on Mike's go.

**Timing.** As R4: outside the env's backfill gate (prod 02:45-20:45 UTC allowed, stage 04:45-22:45 UTC) and the RPC
quiet windows 16:30-17:15 and 05:00-06:30 PT; `r5-backfill.sh` refuses inside them. One backfill job (~5-15 min).

**Per-env block** (`<env>` = `stage`, then `prod`; paste every output into the thread):

1. **Save `before/`**: `report yield <a> --day D` for the 13 (D = yesterday UTC) with the old release still current.
2. **Deploy**: `scripts/release/deploy.sh <env> <tag>` from `$T`; `migrations applied: none`. Then `status` (current =
   the tag) and `logs 30` (`daemon started: ... release <tag>`, no `ORION ALERT`).
3. **Backfill, verify, purge (one script, one approval):** `$T/tools/phase3-proof/r5-backfill.sh <env>
   [--expect-purge <n>]`. The backfill runs FIRST (the fee adapters take the days the fills API no longer serves from the
   stored `flow_usd.af_buys_direct` rows), then the sql-ro check (one active one-day row per day 2026-09-29 -> yesterday
   for af_fee_buys / af_fee_inflow, 2026-10-03 -> yesterday for hype_burned), then the purge of the three old series:
   dry run, `Type yes:`, `--yes`, counts equal, export file + sha256 printed (keep them: the only copy of the DefiLlama
   history besides the nightly dumps). `echo yes | ...` works once the dry-run lines were read.
4. **Gate**: `report yield <a> --day D` for the 13 into `after/`, then `$T/tools/phase3-proof/flatdiff.py
   before/<a>.json after/<a>.json --allow $T/tools/phase3-proof/r5-allowlist.json --asset <a>`: the 12 others exit 0 with
   no entry; HYPE within the signed entries (headline revenue / holders / holder flow / shareholder yield x[0.85, 0.99],
   trading x[0.70, 0.85]). A path outside them stops the block (Mike decides; no widening on the spot).
5. **Advisories**: `data anomalies hype`: one `hype:supply_gap:<day>` per historical missed nightly (the proof showed
   `2026-10-11`, 36 h) is expected; ack after the release with the note "R5 burns backfill: historical missed
   nightly". Any `hype:balance_gap`, `hype:direct_negative`, `hype:burn_spike` or a two_path mismatch goes to the thread.

**Soak (stage):** one scheduled nightly on the tag with no failed source, HYPE's `af_fee_buys`, `af_fee_inflow`,
`hype_burned`, `af_hype_balance` and `hype_supply_gross` written for yesterday, the two_path (buys vs inflow, 7 days)
within 10% (~0% expected: spec §7.5). The soak cron's "known queue" line names HYPE's moves (revenue, holder flow,
labels, provenance); the 12 others must match prod.

**Rollback** (section 5): allowed (no migration), but `orion-2026.11.30.2` reads DefiLlama again for `af_buyback` and
`revenue_proxy`: with the rows and cursors purged, its first fetch re-imports DefiLlama's window (100 days), and
`af_buys_direct`'s purged history comes back only from the export. The new metrics' rows stay (the old config does not
read them). Rolling forward again: run step 3 again and check that its purge finds exactly the re-fetched rows.

## Phase 3 R6 release

The release that carries Phase 3 R6, PUMP revenue first-party (`ret-22-pump-revenue`; spec
`docs/superpowers/specs/2026-12-06-orion-phase3-r6-pump-revenue-design.md`, plan
`docs/superpowers/plans/2026-12-06-orion-phase3-r6-pump-revenue.md`): PUMP's revenue from six Solana lines
(`flow_usd.curve_fees`, `flow_usd.pumpswap_fees_sol`, `flow_usd.pumpswap_fees_usdc`, `flow_usd.mayhem_fees`,
`flow_usd.terminal_fees`, `flow_usd.app_fees`) priced by the new SOL/USD ref, the Solana price read budget 8 -> 32
(refills the PUMP hole 2026-11-30T06:00Z), the burn adapter's DefiLlama `history` removed, and DefiLlama's
`flow_usd.llama_revenue` retired and purged with the burn pair's DefiLlama-filled days. **No migration.** orion-remote
gains `data purge ... --until <YYYY-MM-DD>`: **Mike re-runs `orion-host.sh` from the release snapshot on each env before
step 3** (an older orion-remote refuses `--until`; `r6-backfill.sh` then stops at the burn dry run, nothing purged). No
new env var: `ORION_SOL_RPC_URL` is already set (Phase 3 R2). The 12 other assets are byte-identical (Task 10 prod-copy
proof, `docs/superpowers/notes/2026-12-08-orion-phase3-r6-proof.md`; gate `tools/phase3-proof/r6-allowlist.json`: the
219 PUMP paths the proof showed, no entry for the others).

**Release notes (R6):**
- **PUMP's holder flow is blank until 2027-01-15** (Mike, ruling R25). The purge removes the burn pair's
  DefiLlama-filled rows (observed on or before 2026-10-17), so the burn's first day is 2026-10-17 (`history_start`).
  A holders line has no `started` day, so the 91-day window is incomplete and holder flow, its yields and its growth
  are null (not short-labelled) until the window starts on or after 2026-10-17, on 2027-01-15. Revenue is a figure
  once its lines are backfilled (each revenue line has its `started`).
- **The app fee line starts 2026-10-22** (Q-E, option 1): `started` and the adapter's `valid_from` 2026-10-22T00:00:00Z.
  The fee wallet KfHbT5 and its USDC account 3F72P7… took the app fees from 2026-10-19 20:17Z but swept nothing into
  4iWr1P until 2026-10-21T20:34:40Z, a ~$332k catch-up of 10-19 20:17Z..10-21 (10-20 has no sweep at all; 10-21 would
  hold the 2.5-day backlog). 10-22 is the first full day of regular sweeps. Not counted: ~$307k (10-20 ~$151k, 10-21
  ~$156k, as collected) plus ~$25k of 10-19's partial day. Findings:
  `workspace/orion/phase3-proof/r6/investigate/app-early/findings.md`. No purge for it: stage's app rows for 10-20 and
  10-21 were never stored (that backfill step failed: no sweep on 10-20), so nothing sits before the new start; an env
  that already ran step 3 on the 10-20 start resumes and finds the line complete from 10-22.
- **Revenue coverage:** about 89% of DefiLlama's pump total over 2026-12-01..07 (the curve line's label). Not read:
  USDC / other-quote curve fees, graduation fees, Perps.
- **Purging a configured metric** needs `--source-type <its source type> --until <YYYY-MM-DD>`; without `--until` the
  refusal stands. `--until D` is an upper bound only: it deletes **every** row of that metric and source type observed
  on or before D (a daily row sits at the next day's 00:00Z, so the days up to D-1), back to the line's first day
  (there is no `--from`; src/db/purge.ts has no lower bound). On stage/prod it is used only for the planned
  R13 burn-pair purge (step 3, `r6-backfill.sh`). The Task 10 proof copy used it to re-measure Terminal/Mayhem because
  that copy held only the R28 window (7 rows); on an env holding a line from its `started`, the same command deletes
  the line's whole history. Env form: `orion-remote <env> data purge pump --metrics <m> --source-type <type> --until
  <day>` (dry run first, check its count, then `--yes`), after `orion-remote <env> resolve <id> "<why>"` for each open
  anomaly on that metric. The local `orion data purge ... --metric` / `orion data resolve <id>` forms are **proof copies
  only**.
- **Redoing one stored day on an env is not done by purge.** A pump line computes only the days its metric lacks
  (`planScanDays`, pump.ts: stored days are skipped, yesterday is always read), so a nightly or a backfill never
  rewrites a stored day. The existing path for one wrong day: `orion-remote <env> reject <obs_id>` (`data reject`:
  retires that one active row, kept, never deleted; src/db/observations.ts `rejectObservation`), which takes the day
  out of the line's covered days (`coveredDays`, src/ingest/apiFlow.ts: active rows only); then `orion-remote <env> job
  run-now backfill pump --metrics <m> --backfill-days <n>` with n reaching the day re-reads that missing day (plus
  yesterday, as every run; ruling R22). The obs id is the `#<id>` of `orion-remote <env> data show pump <m>`. This
  path is not exercised by the Task 10 proof; try it on stage before prod.
- **Terminal needs B(d+1) + 120 s finalized:** a run before about 00:03 UTC fails closed for yesterday (`solana: no
  finalized block at or after <time> yet`; no day written). The nightly slots (prod 00:45Z, stage 02:45Z) are well
  after; do not `job run-now refresh pump` between 00:00 and 00:05 UTC (Mayhem's 60 s window has the same rule).
- **Follow-up (ruling R33): a monthly J5XGH / HDyBe6 audit.** An HDyBe6 USDC outflow to a destination not in
  `usdc_destinations` is seen only through the direct-USDC residual guard (below 0 fails the run), so an outflow
  smaller than the day's direct USDC fees (~$1-3k) lowers the day unseen. A full HDyBe6 scan costs ~5k getTransaction a
  day, so it is a monthly audit (list HDyBe6's outflows by destination), not a nightly read.

**Prerequisites:** merge and tag on `main`, `scripts/release/build.sh <tag>`; the block's scripts run from a checkout of
the tag (`T`). A normal deploy, staging first, one scheduled nightly soak, then prod on Mike's go.

**Sunday `staging_refresh`.** There is no migration, so both envs stay on the same schema and `staging_refresh` (Sunday
10:30 UTC, stage only) does **not** refuse a prod dump: **no Sunday 10:30 UTC between the stage switch and the end of
prod's step 3** (the next ones are 2026-12-13 and 2026-12-20). A refresh in that span copies prod's whole state onto
stage: stage loses its R6 backfill (the six lines' rows and cursors), its purge results and its soak baseline, and gets
back prod's `flow_usd.llama_revenue` rows and DefiLlama-filled burn days. As in R2, there is no way to pause
`staging_refresh` (orion-remote has `job run-now` only; an asset pause is per asset, ruling R35): plan the span around
it (stage's ~2-day backfill, one soak nightly and prod's ~2-day backfill fit between two Sundays only when stage starts
right after a Sunday's refresh), or, if one does fall there, let it run and redo stage afterwards:
`r6-backfill.sh stage` again (it is rerunnable; the purges run again on the restored rows), then steps 4-5 with fresh
`before/` (from prod's restored state on stage, before the rerun) and `after/`, and the soak nightly again.

**Deploy timing.** Deploy **right after a scheduled nightly** of the env (inside its deploy window below) and start
step 3 at once. A nightly reads every revenue line that has no cursor yet as a first fetch (90 days, capped at
`max_scan_days`): its oldest missing days (from the line's first day, 10-17) plus yesterday, and the SOL lines ask the
price writer for every SOL hour of that span, so the nightly fills **~1.3k SOL price hours itself** (10-17 -> now)
before it reads a line. Step 3 writes those hours first; the runner's cheapest-first order leaves curve and app as the
lines most likely still first-fetched by a nightly, so the earlier step 3 starts, the less the nightly does.

**Nightly schedule and budget.** The nightly slot is 00:45 UTC on prod and 02:45 UTC on stage (`schedule.yaml`); the
hourly `levels` job reads levels only, no pump flow. Mayhem's day d is the agent's one SOL `SweepFees` tx at about (d+1) 00:00:00Z (up to 60 s late, ruling R35; up to 10 s early, ruling R36)
(read in the agent's txs from 10 s before to 60 s after) plus its USDC `SweepFees` (ruling R34), counted over the day's
USDC window [d 00:30:00Z, (d+1) 00:30:00Z) from the history of the reserved USDC account D3ANwv… (ruling R39, ~500 txs a
day; consecutive days' windows tile, so a late USDC sweep shifts a day, never drops). A stored day is never re-read, so
the Mayhem read refuses a day whose USDC window has not closed: a run before (d+1) 00:32 UTC fails the Mayhem line
(nothing written; rerun later). Every scheduled run starts after that (00:45 / 02:45 UTC). Do not `job run-now refresh
pump` between 00:00 and 00:32 UTC. The probe is listed only once the signature index shows the window's end (≤ 30 s
wait, else the Mayhem line fails; ruling R40). Stage's Mayhem rows stored before this release counted the USDC sweeps
of the 70 s SOL window only; they are not re-measured: every historical USDC sweep landed seconds after 00:00Z
(investigation mayhem-early, findings §C), inside both windows, so the values are the same (R39 review M4). The only
case a switch could miss, a USDC sweep for day d0−1 between d0 00:01Z and 00:30Z, has not been seen. PUMP's nightly is about **14.2k RPC calls**
(curve ~2.4k sweeps, app fee ~4.2k, Mayhem ~1.5k, PumpSwap USDC ~1k, plus PumpSwap WSOL, Terminal, boundaries and
prices), **~30 min at the reader's 8 requests/s**. Record the soak nightly's PUMP duration and Alchemy compute units
before prod.

**Timing of the history step.** As R4/R5: outside the env's backfill gate (prod 02:45-20:45 UTC allowed, stage
04:45-22:45 UTC) and the RPC quiet windows 16:30-17:15 and 05:00-06:30 PT (00:30-01:15 and 13:00-14:30 UTC in winter).
The revenue backfill is ~380k calls over all six lines (spec section 7; the script's per-day estimates add up to ~440k),
about 13-15 h at 8/s, so it spans more than one allowed window. Each line goes in growing windows (ruling R24):
`--backfill-days` 7, 14, 21, ... up to the line's span, one job per step, each waited for. Each step reads ~7 new days
plus yesterday and **holds the daemon's single worker for <~1.5 h** (app fee ~1.25 h at 8/s), so `levels` runs between
steps. Before queueing each step `r6-backfill.sh` checks that its estimate ends before the next closed window (`fit`); a
STOP there is a timing stop: rerun the script after the named time. **Resumability is per step (~7 days), not per day:**
a job stores its days only when it ends, so a killed step loses its own days, and a failed day (e.g. a missing Mayhem
sweep) fails its whole step: the runner STOPs naming the job, line and step and queues nothing after it. A rerun queues
the line again from 7 days; the completed steps cost only signature paging (stored days are skipped), lines already
complete queue nothing. The script also STOPs before queueing while a pump backfill job is already queued or running
(`jobs`).

**Per-env block** (`<env>` = `stage`, then `prod`; paste every output into the thread):

1. **Save `before/`**: `report yield <a> --day D` for the 13 (D = yesterday UTC) with the old release still current.
2. **Deploy**: `scripts/release/deploy.sh <env> <tag>` from `$T`; `migrations applied: none`. Then `status` (current =
   the tag) and `logs 30` (`daemon started: ... release <tag>`, no `ORION ALERT`). Mike: `orion-host.sh` re-run (the
   `--until` verb).
3. **Prices, backfill, verify, purge (one script, one approval):** `$T/tools/phase3-proof/r6-backfill.sh <env>
   [--expect-purge <n>] [--keep-burn-history]`. In order:
   - SOL prices 2026-10-16 -> today, then the **rollout repair of the 11-30 06:00Z hour**: `job run-now backfill-prices
     --from 2026-11-30 --to 2026-12-01 --refs solana:mainnet/pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn`. Over sql-ro
     the script checks that 2026-11-30T06:00Z now has a chain price instead of the old `read_budget_spent`, and that
     every SOL day 2026-10-17 -> yesterday has its 24 hours.
   - Per revenue line that misses a day, cheapest first: `job run-now backfill pump --metrics <m> --backfill-days <n>`
     for n = 7, 14, 21, ... up to the line's span (ruling R24; an explicit backfill reads every missing day of its
     window, ruling R22, and skips stored ones), each job waited for. A failed step STOPs the script naming it.
   - The burn pair from 2026-11-29 (the 11-30 USD row).
   - The sql-ro check: one active one-day row per day from each line's `started` (curve, Mayhem, Terminal 10-17;
     app 10-22; PumpSwap 11-26; burn pair 10-17) to yesterday.
   - The purges. `flow_usd.llama_revenue` goes whole (552 rows on prod at 12-06; the count is read live). Unless
     `--keep-burn-history`, the burn pair's `contract_state` rows `--until 2026-10-17` go too: 363 live rows each on prod
     (ruling R13; `--expect-purge` re-pins). The flow is dry runs, `Type yes:`, then `--yes` == dry run, and the export
     files + sha256 go to `~/r6-<env>/exports.txt` (keep them). The burn pair's first row is then 2026-10-18T00:00Z.

   `echo yes | ...` works once the dry-run lines were read. A STOP leaves nothing purged; fix and rerun (it resumes
   per step: the line restarts at its 7-day step, completed steps page their signatures only).
4. **Gate**: `report yield <a> --day D` for the 13 into `after/`, then `$T/tools/phase3-proof/flatdiff.py
   before/<a>.json after/<a>.json --allow $T/tools/phase3-proof/r6-allowlist.json --asset <a>`: the 12 others exit 0 with
   no entry; PUMP within the signed entries. A path outside them stops the block (Mike decides; no widening on the spot).
5. **Advisories**: `data anomalies pump`. Expected on some backfilled days (each names its day and amounts; the full
   set the pump adapters raise): `pump:terminal_topup:<day>` (treasury/buyback lamports into the fee wallet or the
   cashback, subtracted), `pump:terminal_negative:<day>` (cashback above the day's fees, written as measured),
   `pump:terminal_forward_without_swap:<day>` (a USDC forward with no swap before it, R31: its USDC stays in the
   direct-USDC residual), `pumpswap:unmatched_claims:<day>` (claims to another destination excluded),
   `pump:app_fee_excluded_inflow:<day>` (treasury top-up and reward payouts excluded),
   `pump:mayhem_noop_sweep:<day>` (a Mayhem `SweepFees` moving neither SOL nor USDC of the reserved set; since R34 the
   daily USDC sweep is counted in `usdc_sweeps` and raises nothing, so this one is now rare),
   `pump:mayhem_late_sweep:<day>` (the day's SOL `SweepFees` landed after 00:00:00Z but within 60 s, ruling R35: counted
   as the day's, `late_seconds` in the row; seen on 10-28, 4 s late; a sweep 60 s or more late still fails the day),
   `pump:mayhem_early_sweep:<day>` (the day's SOL `SweepFees` landed before 00:00:00Z but within 10 s, ruling R36:
   counted as the day's, `early_seconds` in the row; seen on 10-18, 1 s early; one more than 10 s early fails the day) and
   `pump:app_fee_held:<day>` (no sweep into the app fee's scan account but the fee wallet's own USDC account 3F72P7…
   rose over the day by at least 50% of the median of the non-held days among the line's last 7 (held days never count), rulings R38/R40: the day is 0, `held:
   true`, the next sweep carries it; 10-20, before the line's start, was such a day). An app no-sweep day with a smaller
   rise, or with fewer than 3 non-held days among the line's last 7 to size it
   ("no reference to judge a held day"), still fails the line. A Mayhem day with no SOL `SweepFees` in its
   window fails the line ("… never 0 (R40: a held or late sweep cannot be told apart cheaply; check the chain)"): look
   up the agent's SweepFees around (d+1) 00:00Z on the chain and ask Mike before any manual row.
   Read them and ack with the note "R6 backfill: <what it is>". A failed line goes to the thread.

**Soak (stage):** one scheduled nightly on the tag with no failed source, each of the six lines and the burn pair written
for yesterday, the nightly's PUMP duration and RPC calls recorded (budget above), and the **daemon RSS** recorded during
step 3's largest step (curve or app fee; `ps -o rss= -p <daemon pid>` on the host, or the host's memory graph) and during
the soak nightly. The jobs run inside the daemon's own process (no child process, no heap limit set); the reader keeps
no tx reply past its use (it reads uncached), so RSS should stay flat across a step, and a steady climb goes to the
thread. The soak cron's "known queue" line names PUMP's moves (revenue by line, coverage, holder flow, window label, provenance); the 12 others must match prod.
**Acceptance (dev-only, offline, controller):** `tools/phase3-proof/r6_acceptance.py <saved rows> <saved DefiLlama pump
dailyRevenue> <FROM..TO> [--usdc-scan <AT8Sy scan>]` (README "R6").

**Rollback** (section 5): allowed (no migration), but the previous release reads DefiLlama again for
`flow_usd.llama_revenue`. With its rows and cursor purged, its first fetch re-imports DefiLlama's window. Its burn
adapter still has the DefiLlama `history` param: a `--backfill-days` run of `flow_usd.buyback` / `flow_tokens.buyback`
on it would refill the purged burn days from DefiLlama. Routine runs don't, since their 7 days are all on chain. The six
revenue lines' rows stay (the old config does not read them). Rolling forward again: run step 3 again; it purges what
came back.

## Phase 3 R7 release

The release that carries Phase 3 R7, CRV vote incentives on chain (`ret-23-crv-vote-incentives`; spec
`docs/superpowers/specs/2026-12-23-orion-phase3-r7-crv-vote-incentives-design.md`, plan
`docs/superpowers/plans/2026-12-23-orion-phase3-r7-crv-vote-incentives.md`): CRV's below-the-line `vote_incentives` read
from Votemarket claims (`flow_usd.vote_incentives`, `chain.event_sum`), ten new Ethereum price refs (USDC, USDT, DOLA,
WFRAX, YB, ALCX, USG, frxUSD, SDT, OUSD), and llama.box's `vote_incentive_run_rate_usd` retired and purged. **No
migration**, no new orion-remote verb (no `orion-host.sh` re-run).

**Read first: CRV is blank until 91 days are stored.** CRV's holder flow and the yields built on it are blank (`n/a`, never
fees only) until 91 consecutive days of `flow_usd.vote_incentives` are stored. The full report is published with the
**nightly report** only: `fullBody` (`src/push/body.ts`) has one caller, `src/daemon/jobs/nightlyReport.ts`; the hourly
`levels` job publishes `latest_levels` alone. So a blank report goes out only if a nightly report (scheduled, or a `job
run-now nightly_report`) runs before those days are stored. **Deploy right after the env's nightly report has finished and
finish both backfills before the next one** (prod 00:45 UTC, stage 02:45 UTC). Never `job run-now nightly_report` before
step 5 is accepted. Pausing CRV does not protect it: a paused asset's report is recomputed too, with the new config
(`fullBody`), and the nightly stops fetching it.

| `flow_usd.vote_incentives` days stored | what CRV shows (`report yield crv`) |
|---|---|
| old release | the llama.box run rate, as before |
| none (just deployed) | the command fails: `crv: no stored day for every report flow yet`; with `--day`, or in a nightly, a report whose holder flow is blank |
| 30, 60 (or any gap in the last 91) | yesterday's report, holder flow blank; revenue and the veCRV fee line are figures |
| 91, 120, 150 | the line and holder flow are figures; their growth is blank |
| 190 | growth too (it needs 182) |

**Release notes (R7):**
- **The line falls by definition, not because of a measurement error.** It counted incentives *added* on Votemarket, a run
  rate from llama.box; it now counts what veCRV voters *claimed*, net of the platform fee, without Convex's share (paid on
  to vlCVX). Measured by the prod-copy proof for report day 2026-12-22: the line $6.17M -> $4.08M a year, CRV's gross
  holder flow $13.09M -> $10.99M, net $12.90M -> $10.87M, market cap / net holder flow 16.6x -> 19.6x.
- **CRV now needs `ORION_ARB_RPC_URL`** (no keyless default) as well as `ORION_BASE_RPC_URL`. Without it the metric fails
  every night and CRV's report day stops.
- **The ten refs start with the first `levels` run after the deploy** (its last 48 hours) and may post `ORION WATCH` lines,
  most likely DOLA, YB and WFRAX (thin or proxy checks). A ref that never prices posts nothing: step 3 checks all ten.
- **Nothing watches the dead markets** (decision D4): Votemarket v1, Quest, yBribe, BribeV2, Votium's veCRV market. The
  line's note names them.
- **The levels snapshot can still carry the old llama.box figure for up to a day.** Nothing refreshes
  `vote_incentive_run_rate_usd` after the switch, but its last `latest_levels` row stays, and the `levels` snapshot (hourly on
  prod, every 6 h on stage) publishes every row. The `retention` job (03:30 UTC) deletes the rows of metrics the config no
  longer has: the row is frozen until the first 03:30 after the switch, and the published snapshot until the `levels` run
  after that (up to 6 h later on stage). The report does not read it.
- **`data reprice crv` now always exits 3** once vote-incentive days exist: one refusal per day (`no token amounts`; a
  `REFUSED` line in the local CLI, a `refused` entry in the env's JSON), the rows untouched. A scripted reprice loop must
  expect it. `data compare-usd crv` counts the same days as `noTokens`.

**Prerequisites (once per env):**
1. Both RPC URLs in `~/shared/.env`. AERO's nightly already reads both. To check without printing a secret, Mike runs the
   `orion` skill's script (on uranus `~/.hermes/profiles/raymond/skills/janus/orion/scripts/rpc-check.sh`, not in this
   repo) on venus as the env's user: `sudo -u orion-<env> bash rpc-check.sh /home/orion-<env>/shared/.env`.
   `ORION_ARB_RPC_URL` and `ORION_BASE_RPC_URL` must each answer chainId, batch and getLogs.
2. Merge and tag on `main`, then `scripts/release/build.sh <tag>`; the block's scripts run from a checkout of the tag
   (`T`). Staging first, one scheduled nightly soak, then prod on Mike's go.
3. **No Sunday 10:30 UTC between the stage switch and the end of prod's step 3** (the next ones are 2026-12-27 and
   2027-01-03): `staging_refresh` does not refuse (no migration) and copies prod's state onto stage, which loses its R7
   rows and its soak baseline. It cannot be paused. If one falls there, run steps 3-5 on stage again, and the soak
   nightly.

**Timing.** Outside the env's backfill gate (allowed: prod 02:45-20:45 UTC, stage 04:45-22:45 UTC) and the RPC quiet
windows 16:30-17:15 and 05:00-06:30 PT; `r7-backfill.sh` refuses inside them. **How long the backfills take is not known: it
is measured on stage** (the script prints each job's minutes) before prod's day is planned. Basis, all estimates:
- **Arbitrum**: about 60 `getBlock` calls a day of history. Then the ten refs' hourly prices.
- **Base `getLogs`**: about 216 calls for each day since 2026-11-06 (0.2 s blocks, at most 2,000 blocks a call), about 22 for
  each day before 2026-11-05 (2 s blocks). For a step 3 run on 2026-12-28: about 14,300 calls for the 190 days, about 17,600
  with the last 3 days that each later window reads again; each day the run is later adds about 200. A nightly reads 3
  days when none is missing: about 650.
- **The first windows are the slowest**: they hold the recent days (30 days: about 6,500 calls; 60: about 5,600 more; each
  later one 1,300-1,500). So the first window's minutes do not scale to the rest.
- `log_range: 1000000` on the Base market changes nothing: the transport splits every request at the chain's 2,000-block cap
  (`src/ingest/transport/chains.ts`).

**Per-env block** (`<env>` = `stage`, then `prod`; paste every output into the thread). In the commands:

```
R='ssh -n -i ~/.ssh/orion-<env>_ed25519 -o IdentitiesOnly=yes -o BatchMode=yes orion-<env>@192.168.0.12'
```

1. **Save `before/`**, once `$R status` shows the last nightly done: `$R report yield <a> --day <today - 2>` for the 13, and
   `$R report yield crv`, with the old release still current.
2. **Deploy**: `$T/scripts/release/deploy.sh <env> <tag>`; `migrations applied: none`. Then `$R status` (current = the tag)
   and `$R logs 30` (`daemon started: ... release <tag>`, no `ORION ALERT`). The 12 other assets: `$R report yield <a>
   --day <the same day>` into `after/`, each `cmp` equal to `before/`. CRV is blank from here on.
3. **Prices, then claims (one script, one approval)**: `$T/tools/phase3-proof/r7-backfill.sh <env>`. It purges nothing. In
   order:
   - `job run-now backfill-prices --from <today - 190> --to <today> --refs <the ten>`, then every hour of all ten refs
     checked over sql-ro. Never a day before 2026-06-17, the refs' `valid_from`: a claims day before it fails.
   - `job run-now backfill crv --metrics flow_usd.vote_incentives --backfill-days <n>` for n = 30, 60, 91, 120, 150, 190,
     each waited for: a job stores its days only when it ends, and holds the daemon's one worker. After each it counts the
     stored days and reads `data anomalies crv`, because **the Slack line says "done" even when days failed**.

   A `STOP` names what failed; fix it and rerun (stored windows queue nothing). For a failed day see "Failed days" below.
4. **Go / no-go before the next nightly**: `$T/tools/phase3-proof/r7-backfill.sh <env> --check` (reads only; step 3 ends with
   it). `GO` = 91 consecutive days to yesterday are stored; it does not say the figure is right (step 5 does). Decide while
   a backfill can still start: before 20:45 UTC on prod, 22:45 UTC on stage. **On `NO-GO`, roll back before the nightly
   slot**: `$T/scripts/release/deploy.sh <env> --rollback` once `$R jobs` shows no running backfill. The old release
   publishes CRV as before and the days already stored stay. After that nightly, go on as in "Forward again after a
   rollback" below, with less to backfill. The alternative is Mike's explicit OK to one night of a blank CRV: no verb holds
   back a single nightly's publish. On stage a blank night reaches only staging's snapshot repo and channel, but another
   nightly must then be the soak. **Not when only a few days are missing**: the nightly itself fills up to 7 days a run, so
   it could complete the 91 and publish a figure nobody accepted. Then roll back.
5. **Accept the report, before the same nightly slot**: `$R report yield crv`: `vote_incentives` and holder flow are
   figures, no `third_party` source is left, and the move from `before/` is what the release notes say. Then the proof table
   (below) on this env's rows. Mike accepts the figures.
   - **Not accepted, or any `FAIL`, by the nightly slot: roll back as on `NO-GO`**, even after a `GO`. A figure nobody
     accepted must never reach the nightly.
   - **A backfilled day can be stored too low**: if a provider answers a log request with an empty list instead of an error,
     the day is stored without those claims, and once it is older than the last 3 days nothing reads it again. The proof
     table's exact comparison is what catches it, and only for days through 2026-12-22. A later day has no such check; to
     correct any of them, see "Redoing a stored day".
6. **Purge, last, on Mike's separate go** (after step 5 is accepted):

   ```
   $R data anomalies crv                                          # open ones with metricKey vote_incentive_run_rate_usd
   $R resolve <id> "'source removed in R7'"                       # each of them: the purge refuses an open one
   $R data purge crv --metrics vote_incentive_run_rate_usd        # dry run: applied false, configured false, the count
   $R data purge crv --metrics vote_incentive_run_rate_usd --yes  # only on Mike's go: applied true, the same count
   ```

   No `--source-type`: the metric is no longer in the config (`src/db/purge.ts` asks for one only while it is; on the old
   release it refuses with `purge_configured_metric`). The count is read live: 77 on prod at 2026-12-23, growing with each
   nightly until the deploy. Keep the `exportFile` and its `exportSha256` in the thread: with the nightly dumps, the only
   copy. `$R report yield crv` must be the same before and after.

**Failed days.** A day is stored whole or not at all. Its failure opens the anomaly `event_sum:day_failed`: the inbox shows
it as `cross_check_mismatch` with the days but no reason; the reason is in `$R data anomalies crv`
(`detail.days[].reason`). Fix the cause, rerun step 3, then `$R resolve <id> "'<why>'"`: a clean run does not close it.
**Never `ack` it**: an acknowledged anomaly never reopens, so later failures would be hidden. Other warnings on the metric:
- `event_sum:token_unlisted:<chain>:<token>`: skipped, not counted. Expect some: the scoping's claims since 2026-06-18
  hold MUSD, pmUSD, ebUSD, ASF, AZND and sdUSD, which the config does not list.
- `event_sum:non_holder_claim:<account>`: left out. `event_sum:over_budget:<campaign>:<epoch>`: counted. Read each one.

**Redoing a stored day.** A backfill skips stored days, except the last 3, and rewrites a row, its breakdown included, only
when the day's value changes. So: `$R data show crv flow_usd.vote_incentives` for the row's `id` (its `observedAt` is the
next day's 00:00Z), `$R reject <id>`, then `$R job run-now backfill crv --metrics flow_usd.vote_incentives --backfill-days
<n reaching the day>`.

**Proof table (controller, DEV-ONLY, offline):** `tools/phase3-proof/r7_weekly.py` compares the stored days with the
scoping's per-claim file: raw amounts with zero tolerance, weekly dollars for reading, and **the release gate: a priced
share of at least 90%** over the last 182 days (spec section 5.3). Any `FAIL` stops the release. Export the rows about 65
days at a time (an estimate; `sql-ro` cuts a reply at 1 MB, and a cut file is refused), then run it as in `tools/phase3-proof/README.md` "R7":

```
$R sql-ro "'$(python3 $T/tools/phase3-proof/r7_weekly.py sql <FROM..TO>)'" > rows-1.json
```

**Soak (stage):** one scheduled nightly on the tag with no failed source and a `flow_usd.vote_incentives` row for yesterday;
the minutes of each step 3 job and any RPC error in `$R logs` recorded for prod. The soak cron's "known queue" line
names CRV's moves (`vote_incentives`, holder flow and its yields, labels, provenance); the 12 others must match prod.

**Rollback** (section 5): allowed (no migration). The previous release does not read the new rows; its next refresh reads
llama.box again. Before the purge its line reads the rows it already had. After the purge the line is blank until that
refresh stores one row, and the older rows are only in the export: no verb restores it, Mike does it by hand.

**Forward again after a rollback: `switch`, not `deploy.sh`.** `deploy.sh <env> <tag>` stops at its install step with
`<tag> is already installed (~/releases/<tag>); a release is immutable` and switches nothing. The release is still on the
env, so, again right after a finished nightly and outside the closed windows, in this order:

1. **Both envs, before the switch**: a nightly has run since step 1, so save `before/` again as in step 1, with the old
   release still current. After the switch it is too late.
2. **Prod only, before the switch**: stage's `status --json` shows `release.tag` = the tag and a `soak` on it, with no
   `failed_sources` that prod's `last_nightly` lacks. If not, wait for that soak nightly.
3. **Switch**:

   ```
   $R switch <tag>
   ```

4. **Step 2's checks**: `$R status` (it also gives the next slots), `$R logs 30`, the 12 other assets against `before/`.
5. **Steps 3, 4 and 5**: step 3 queues only what is missing, and the figures must be accepted before the next nightly.

- **The switch does what a deploy's own switch does**, because `deploy.sh` calls this same verb: drains the daemon, applies
  pending migrations (R7 has none), makes the tag current, logs it in `~/deploys.log`, restarts the daemon and waits for its
  first heartbeat on the tag. It prints `from`, `to`, `migrations` (`[]` here) and the registry. A non-zero exit means it
  failed: read the message and `$R status`. If the tag is current all the same (the restart failed),
  `$T/scripts/release/deploy.sh <env> --rollback` goes back; if not, the old release is still current.
- **It skips the rest of `deploy.sh`**: the tag, tarball and commit checks and the install checks (`asset validate`, `db
  status`, `asset registry diff`), which passed when this release was installed; **prod's soak gate** (2 above); and the
  report (4 above).
- If the switch says `<tag> is not installed` (later installs prune old releases), use `deploy.sh <env> <tag>` as in step 2.

## The ssh verbs (any release)

```
ssh orion-<env> status [--json]       # release, heartbeat, registry, last jobs, next slots, soak, last nightly
ssh orion-<env> logs [n]              # daemon.log
ssh orion-<env> jobs [--since <iso>]
ssh orion-stage refresh-staging       # restore prod's latest dump into staging now (docs/ops/daemon.md)
ssh orion-stage refresh-staging --stdin <sha256> < x.dump   # restore an uploaded pg_dump -Fc dump; waits for the job
ssh orion-prod load-prod --stdin <sha256> < x.dump          # prod's one-time initial load (empty prod only); waits for the job
ssh orion-<env> data set <a> <metric> --value <n> --observed-at <d> --citation <https url> --quote '<text>' [--note '<text>'] [--for <who>] [--dry-run]   # a cited disclosure (RET-241); orion-host.sh re-run + this release
```

`data set`: single-quote the quote and the note in the ssh command (orion-remote re-splits it with shlex; nothing is
expanded). A re-run with the same `--observed-at` supersedes the earlier row.

If an orion-remote call died between drain and restart (ssh dropped), the next call of any verb recovers: it undrains,
restarts the daemon and prints `recovered ...`.
