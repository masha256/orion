#!/usr/bin/env bash
# Phase 3 R5 history step (spec section 6 of docs/superpowers/specs/2026-11-30-orion-phase3-r5-hype-revenue-design.md),
# run on an env AFTER it is on the R5 release. ORDER MATTERS: the fee-buys and inflow adapters read the stored
# `flow_usd.af_buys_direct` rows as history for the days the fills API no longer serves (ruling R12), so the backfill
# runs and is verified BEFORE that metric is purged:
#   1. refuse inside the backfill gate or an RPC quiet window (r4_check.py's rule);
#   2. one daemon `backfill` job for flow_usd.af_fee_buys, flow_usd.af_fee_inflow and flow_usd.hype_burned with
#      --backfill-days = the days 2026-09-29 -> yesterday (UTC), waited for;
#   3. verify over sql-ro: exactly one active one-day row per day 2026-09-29 -> yesterday for af_fee_buys and
#      af_fee_inflow, 2026-10-03 -> yesterday for hype_burned (each metric's per-day basis counts printed);
#   4. purge flow_usd.af_buyback, flow_usd.revenue_proxy and flow_usd.af_buys_direct: sql-ro counts and open anomalies,
#      the dry run (its counts printed), then --yes only on a typed `yes`; the dry-run and --yes counts are printed
#      side by side with the export file, then sql-ro checks none is left.
#   tools/phase3-proof/r5-backfill.sh <stage|prod> [--expect-purge <n>] [--fake <dir>]
# --expect-purge <n>: the purge must find exactly n rows over the three metrics (the controller re-pins it from prod
#   sql-ro before the run; scoping 2026-12-01: 310 + 421 + 64); without it the sql-ro count is the expectation, shown
#   before the prompt.
# Rerunnable: a run that finds the three retired metrics already purged queues nothing and only verifies (their
# history is gone, so a new backfill could not rebuild those days); a run that finds every day stored queues no job.
# Every check prints `ok` or `STOP: <reason>`; the first STOP exits 1, and nothing is purged after a STOP. Checks:
# tools/phase3-proof/r5_check.py. Work dir ~/r5-<env>/ (sql-ro results, the job's queue and jobs reads, the purge
# JSON, exports.txt).
#
# Remote calls, the `sql-ro` quoting and `--fake <dir>` are r3-lib.sh's (sourced): no ssh in fake mode; each call
# `R <verb> <args...>` reads <dir>/<slug>[.<n>].json by its slug rule (a sql-ro call's slug is `sql-ro_<query name>`,
# r5_check.py QUERIES), calls are logged to ~/r5-<env>/.fake/r5-backfill/calls.log, no sleep. R5_NOW (an ISO
# instant) fixes "now"; R5_POLLS caps the polls of the job (default 120, one a minute).
set -u

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=r3-lib.sh
. "$HERE/r3-lib.sh"
CHECK="python3 $HERE/r5_check.py"
METRICS=flow_usd.af_fee_buys,flow_usd.af_fee_inflow,flow_usd.hype_burned
PURGE=flow_usd.af_buyback,flow_usd.revenue_proxy,flow_usd.af_buys_direct
USAGE="usage: r5-backfill.sh <stage|prod> [--expect-purge <n>] [--fake <dir>]"

EXPECT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --fake) [ $# -ge 2 ] || stop "--fake needs a dir"; FAKE=$(cd "$2" && pwd) || stop "--fake $2: no such dir"; shift 2 ;;
    --expect-purge) [ $# -ge 2 ] || stop "--expect-purge needs a count"; EXPECT=$2; shift 2
      case "$EXPECT" in ''|*[!0-9]*) stop "--expect-purge takes a whole number, not $EXPECT" ;; esac ;;
    -*) stop "unknown option $1" ;;
    *) POS+=("$1"); shift ;;
  esac
done
ENV=${POS[0]:-}
[ ${#POS[@]} -eq 1 ] || stop "$USAGE"
case "$ENV" in stage|prod) ;; *) stop "$USAGE" ;; esac
W=~/r5-$ENV
mkdir -p "$W" || stop "cannot make $W"
if [ -n "$FAKE" ]; then FS=$W/.fake/$SCRIPT; rm -rf "$FS"; mkdir -p "$FS" || stop "cannot make $FS"; fi
# The HYPE backfill pages ~10,000 fills (with a back-off on 429) plus a few ledger / balance reads: minutes, but the job
# waits behind the hourly levels job and defers through a gate the loop did not foresee. Poll `jobs` every 60 s.
NAP=60; POLLS=${R5_POLLS:-120}; [ -n "$FAKE" ] && NAP=0

now_iso() { if [ -n "${R5_NOW:-}" ]; then echo "$R5_NOW"; else date -u +%Y-%m-%dT%H:%M:%SZ; fi; }

# R <verb> <args...>: r3-lib.sh's call, but ssh gets `-n`: it never reads this script's stdin, which holds the purge
# confirmation (`echo yes | r5-backfill.sh ...` must reach `read`).
R() {
  if [ -n "$FAKE" ]; then fake_call "$@" < /dev/null; return; fi
  ssh -n -i ~/.ssh/orion-"$ENV"_ed25519 -o IdentitiesOnly=yes -o BatchMode=yes orion-"$ENV"@192.168.0.12 "$@"
}

say "0 timing ($ENV)"
$CHECK window "$ENV" "$(now_iso)" || exit 1

say "1 retired metrics still stored? (sql-ro)"
Q purge_rows > "$W/purge-rows.json" || stop "sql-ro purge_rows exit $?"
$CHECK purged "$W/purge-rows.json"; rc=$?
[ $rc -eq 0 ] || [ $rc -eq 3 ] || exit 1
if [ $rc -eq 3 ]; then
  say "3 verify (sql-ro days)"
  Q days > "$W/verify.json" || stop "sql-ro days exit $?"
  $CHECK verify "$W/verify.json" "$(now_iso)" || exit 1
  echo "r5-backfill done on $ENV (already purged: verified only)"
  exit 0
fi

say "2 backfill (sql-ro days, then one job)"
Q days > "$W/days-0.json" || stop "sql-ro days exit $?"
$CHECK plan "$W/days-0.json" "$(now_iso)"; rc=$?
[ $rc -eq 0 ] || [ $rc -eq 3 ] || exit 1
if [ $rc -eq 0 ]; then
  BD=$($CHECK backfill-days "$(now_iso)") || exit 1
  $CHECK window "$ENV" "$(now_iso)" || exit 1
  R job run-now backfill hype --metrics $METRICS --backfill-days "$BD" > "$W/queued.json"; rc=$?
  q=$($CHECK queued "$W/queued.json" $rc) || { echo "$q"; exit 1; }
  id=${q%% *}; slot=${q#* }
  echo "queued job $id (slot $slot); waiting (jobs every ${NAP}s, at most $POLLS polls)"
  rc=3
  for i in $(seq 1 "$POLLS"); do
    R jobs --since "$slot" > "$W/jobs.json" || stop "jobs exit $?"
    $CHECK job "$W/jobs.json" "$id"; rc=$?
    [ $rc -eq 3 ] || break
    [ "$i" -lt "$POLLS" ] && sleep $NAP
  done
  [ $rc -eq 3 ] && stop "backfill job $id not finished after $POLLS polls (still queued or running: see \`jobs\` and \`logs\`; rerun this script once it ends; nothing was purged)"
  [ $rc -eq 0 ] || exit 1
fi

say "3 verify (sql-ro days)"
Q days > "$W/verify.json" || stop "sql-ro days exit $?"
$CHECK verify "$W/verify.json" "$(now_iso)" || exit 1

say "4 purge $PURGE: counts and open anomalies (sql-ro)"
Q purge_rows > "$W/purge-rows.json" || stop "sql-ro purge_rows exit $?"
Q purge_anomalies > "$W/purge-anomalies.json" || stop "sql-ro purge_anomalies exit $?"
$CHECK purge-ready "$W/purge-rows.json" "$W/purge-anomalies.json" $EXPECT || exit 1
say "4 purge: dry run"
R data purge hype --metrics $PURGE > "$W/purge-dry.json"; rc=$?
$CHECK purge-dry "$W/purge-dry.json" $rc "$W/purge-rows.json" || exit 1
n=$($CHECK purge-count "$W/purge-rows.json") || { echo "$n"; exit 1; }
printf 'Purge all %s hype rows %s on %s (exported to ~/home/purged/ first, then deleted)? Type yes: ' "${n%% *}" "${n#* }" "$ENV"
read -r answer || answer=""
echo
[ "$answer" = yes ] || stop "purge not confirmed (answer \"${answer}\"): nothing deleted"
say "4 purge: --yes"
R data purge hype --metrics $PURGE --yes > "$W/purge-yes.json"; rc=$?
out=$($CHECK same-purge "$W/purge-dry.json" "$W/purge-yes.json" $rc); rc=$?
echo "$out"
[ $rc -eq 0 ] || exit 1
echo "$ENV $(now_iso) $(echo "$out" | tail -1)" >> "$W/exports.txt"
Q purge_rows > "$W/purge-after.json" || stop "sql-ro purge_rows exit $?"
$CHECK zero-purge "$W/purge-after.json" || exit 1
echo "r5-backfill done on $ENV: paste the lines above into the thread; the export file is in $W/exports.txt (keep it)"
