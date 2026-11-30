# orion-remote `data set`: record a cited disclosure on prod and staging — design

Linear: RET-241

Status: design approved by Mike (2026-11-29, option A).

## Problem

A cited manual observation (a disclosure) can only be recorded with the dev CLI (`orion data set ... --citation
--quote`). `scripts/provision/files/orion-remote`, the forced command behind the prod and staging deploy keys, has no
`data set` verb. Every disclosure on prod was entered before the cutover (2026-11-07) and came over in the initial load.
The last one was VVV $150M, obs 28638.

Blocking now: VVV anomaly #36 (`revenue_disclosure_stale`, keyed on the 2026-10-14 disclosure; usage_index +34.7%).
Venice has since disclosed $200M annualized (Erik Voorhees on X, 2026-11-24 02:50 UTC,
https://x.com/ErikVoorhees/status/2125059544569274703, "Venice just crossed $200m annualized revenue"). Mike approved
recording it and resolving #36.

## Decision (Mike, 2026-11-29): the "manual metric only" rule lives in the CLI

orion-remote runs under `python3 -I` with no YAML parser, so it can't tell a manual metric from a fetched one. The
rule therefore goes into `orion data set` as an opt-in `--manual-only` mode, next to the asset config. orion-remote
does the syntax checks only, and always passes `--manual-only`. A future manual metric needs no orion-remote change
(and so no `orion-host.sh` re-run).

Rejected: orion-remote classifying the metric via `data sources --json` (two calls per write, coupled to that JSON
shape); a hard-coded allowlist in orion-remote (every new manual metric would need a root re-install).

## 1. `orion data set` (src/cli/commands/data.ts), shipped in the release

Three new options. Without them, behaviour is byte-for-byte what it is today.

- `--by <who>`: the locator's `approved_by`. Default unchanged: `user (data set)`. An empty or blank value is refused
  (`by_required`).
- `--dry-run`: runs every check (config, `--manual-only`, the registry, `disclosedProvenance`) and opens the DB for the
  registry check, but writes nothing. It prints the row it would insert: `{ dryRun: true, observation: {assetId,
  metricKey, observedAt, periodDays, value, sourceDetail, status, citationUrl, quotedText, fetchedAt, provenance} }`
  with `--json`. The text form is `would record: <asset> <metric> = <value> at <observedAt> (<status>) <citation>`.
- `--manual-only`: the remote write's guard. On top of today's checks it refuses (an `OrionError`, exit 1, the usual
  JSON error with `--json`):

| code | when |
|---|---|
| `not_manual_metric` | the metric has a `source` (fetched, an adapter, or `type: derived`) |
| `flow_not_allowed` | the metric is a `flow`; or `--period-days` is given |
| `provisional_not_allowed` | `--provisional` is given (a remote write records an approved figure: always `confirmed`) |
| `at_required` | `--at` is missing |
| `invalid_at` | `--at` doesn't parse as an ISO instant |
| `at_in_future` | `--at` is later than `ctx.now()` |
| `citation_not_https` | `--citation` is missing or doesn't start with `https://` |
| `quote_required` | `--quote` is missing or blank |
| `asset_not_registered` | the asset has no registry row, or its state is `missing` (its YAML left the release) |

A `paused` or `inactive` asset is accepted: a disclosure is a fact about the asset and does not run anything.

Today the only metrics `--manual-only` accepts are VVV `revenue_run_rate_usd` and HYPE `staker_emission_share` (both
`level`, no `source`).

Effect of a write, already true today: the row is `method = disclosed`, `source_type = disclosure`,
`citation_url` set, `status = confirmed`. insertObservation supersedes every active row at the same (asset, metric,
observed_at), so recording the same date again replaces the earlier figure rather than duplicating it. `data show
<a> <metric>` lists the new row straight away.

## 2. The orion-remote verb (scripts/provision/files/orion-remote), installed by orion-host.sh

```
data set <a> <metric> --value <n> --observed-at <YYYY-MM-DD> --citation <https url> --quote <text>
         [--note <text>] [--for <who>] [--dry-run]
```

Passed through as one argv list (never a shell):

```
orion data set <a> <metric> <n> --at <YYYY-MM-DD>T00:00:00.000Z --citation <url> --quote <text>
      [--detail <note>] --manual-only --by <raymond | "<who> via raymond"> [--dry-run] --json
```

`--for` builds `--by` the way the asset verbs do (`by_of`). The observed-at is the day the figure was disclosed, at
00:00 UTC, matching every earlier VVV disclosure row (obs 28638: `2026-10-14T00:00:00.000Z`).

Refusals in orion-remote (exit 64, `orion-remote: <message>`, `remote.log` logs `refused` and never the argument text):

- asset: `ASSET_RE`; metric: `METRIC_RE` (both fullmatch).
- `--value`: `^(0|[1-9][0-9]{0,14})(\.[0-9]{1,12})?$`: a plain non-negative decimal. No sign, exponent, `NaN`,
  `Infinity`, or leading zeros.
- `--observed-at`: `DAY_RE`, a real calendar day (`datetime.date.fromisoformat`), not after today UTC.
- `--citation`: starts with `https://`, has no whitespace or control characters, and is at most 500 characters.
- `--quote`: `text_value` (non-blank, at most `TEXT_MAX` = 2000 characters, no control characters except newline and
  tab, no leading `-`). `--note`: the same.
- `--for`: `WHO_RE`.
- `--value`, `--observed-at`, `--citation` and `--quote` are required. No flag twice, no unknown flag, no third
  positional (all `parse()` rules).
- Any other `data` subcommand still gets the existing refusal message, with `"data set"` added to its list.

The CLI re-checks the future date and the https scheme. The remote check runs first, so a bad request never starts
node, and the CLI check covers a write that doesn't come through ssh.

Quoting: the caller sends `data set vvv revenue_run_rate_usd --value 200000000 ... --quote "$(shlex.quote(text))"`;
`split_command` (shlex, POSIX) turns it back into exactly one argv element. No characters are expanded, and the
argument never reaches a shell.

## 3. Nightly effect (no code change)

`src/ingest/run.ts` step 7 takes the latest confirmed `revenue_run_rate_usd` row at the run (`latestLevel`). After the
11-24 row exists, the next VVV run keys the check on `2026-11-24T00:00:00.000Z`. Anomaly #36 (dedupe key 10-14) is no
longer raised again, but it stays open until `resolve 36 <note>`. A move of ≥30% from the 11-24 index value would
raise a new anomaly under the new key.

## 4. Tests and docs

- vitest (`tests/cli/cli.test.ts`, next to the existing `data set` tests):
  - each `--manual-only` refusal code;
  - `--by` lands in `locator.approved_by`;
  - `--dry-run` writes no row and prints the row;
  - the default path (no new flags) is unchanged;
  - a re-run at the same `--at` supersedes the earlier row.
- `scripts/provision/test/test_orion_remote.py`:
  - the argv passed through, both with and without `--note`/`--for`/`--dry-run`;
  - every refusal path above (bad value forms, a future date, an impossible date, http and whitespace citations, an
    over-long quote, a missing required flag, a repeated flag, an unknown flag);
  - a quote with spaces, `'`, `"`, `$`, `;`, `` ` `` and `$(...)` sent through `shlex.quote` arrives as one identical
    argv element;
  - `remote.log` never contains the quote.
- Docs: the orion-remote docstring verb list; the `docs/ops/deploy.md` verb table.

## 5. Rollout

1. PR merged, release tag cut, `deploy.sh stage <tag>`.
2. Mike re-runs `orion-host.sh` on venus (sudo) from the release snapshot, which installs the new orion-remote.
3. Staging:
   - `ssh orion-stage data set vvv revenue_run_rate_usd --value 200000000 --observed-at 2026-11-24 --citation <url>
     --quote <text> --note <text> --for mike --dry-run`, then the same without `--dry-run`;
   - `data show vvv revenue_run_rate_usd` lists it;
   - after the next stage nightly, `data anomalies vvv` shows no re-raise of the 10-14 key and the check has moved to
     the 11-24 key.
4. `deploy.sh prod <tag>`. Record the same row on prod, check `data show`, then `resolve 36 "<note citing the new
   obs id>"`.

The verb needs both the release and the new orion-remote. If orion-remote is new but the release is older, the CLI
refuses `--manual-only` as an unknown option and writes nothing (it fails safe).

## Out of scope

- Recording flows, chain levels or provisional rows remotely.
- A remote `data reject` (an existing verb, `reject <id>`, already retires a row).
- Auto-resolving a `revenue_disclosure_stale` anomaly when a new disclosure lands.
