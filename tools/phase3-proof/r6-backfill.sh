#!/usr/bin/env bash
# Phase 3 R6 history step (spec section 7 of docs/superpowers/specs/2026-12-06-orion-phase3-r6-pump-revenue-design.md),
# run on an env AFTER it is on the R6 release. Prices first (the pump adapters skip a day without its 24 SOL hours),
# the revenue lines next, the burn refill, the check, and the purges last:
#   0. refuse inside the backfill gate or an RPC quiet window (r4_check.py's rule);
#   1. prices: `job run-now backfill-prices --from 2026-10-16 --to <today> --refs <SOL>` when a SOL day 2026-10-16 ->
#      yesterday has fewer than 24 chain hours, then `--from 2026-11-30 --to 2026-12-01 --refs <PUMP>` while PUMP's
#      2026-11-30T06:00Z hour is unpriced (the read-budget hole, spec M12); each waited for; then sql-ro checks that every
#      SOL day 2026-10-17 -> yesterday has 24 hours and the PUMP hour is priced;
#   2. per revenue metric that misses a day, cheapest first (mayhem, terminal, pumpswap sol, pumpswap usdc, curve, app),
#      growing windows (ruling R24): `job run-now backfill pump --metrics <m> --backfill-days <n>` for n = 7, 14, 21, ...
#      up to the line's span (its `started` -> yesterday; the last step exact), each job waited for before the next.
#      An explicit backfill reads every missing day of its window (ruling R22) and skips stored days (plan decision 3),
#      so each step reads ~7 new days + yesterday and stores them when the job ends; a job stores nothing until it ends.
#      Resumability is per step (~7 days): a killed or failed step loses only its own days; a rerun queues the line
#      again from 7 days, and the completed steps cost only their signature paging. A failed day (e.g. a missing Mayhem
#      sweep) fails its whole step and the runner STOPs naming the job and step; the days after it in later steps are
#      not read until the cause is fixed. Each step holds the daemon's single worker for <~1.5 h (app fee: 8 days x
#      ~4.5k calls at 8/s), so the hourly levels job runs between steps. Before each step `window` and `fit` check that
#      its estimated run ends before the next closed window opens, and before each job `idle` refuses when a pump
#      backfill job is already queued or running (`jobs`: e.g. a job still running after an ssh drop);
#      the guard sees only the newest 100 job slots that `jobs` lists (about 4 days), not an older job;
#   3. `job run-now backfill pump --metrics flow_usd.buyback,flow_tokens.buyback --backfill-days <days 2026-11-29 ->
#      yesterday>` when the burn pair misses a day there (the 11-30 USD row);
#   4. verify over sql-ro: exactly one active one-day row per day per metric from its `started` (burn pair: 2026-10-17)
#      to yesterday, none outside;
#   5. purge `flow_usd.llama_revenue` (all rows) and, unless --keep-burn-history, `flow_usd.buyback` and
#      `flow_tokens.buyback` `--source-type contract_state --until 2026-10-17` (the DefiLlama-filled days, ruling R13):
#      sql-ro counts and open anomalies, each part's dry run (the burn pair must show exactly --expect-purge live rows
#      each, default 363), one typed `yes`, each part's --yes == its dry run (export file and sha256 printed and kept in
#      exports.txt), none left; the burn pair's first row is then 2026-10-18T00:00Z.
#   tools/phase3-proof/r6-backfill.sh <stage|prod> [--expect-purge <n>] [--keep-burn-history] [--fake <dir>]
# Rerunnable at every step: complete prices queue no prices job, a line with every day stored queues no job, a line
# with a missing day is queued again from its 7-day step (stored days skipped), a part already purged is skipped
# (nothing to purge at all: only the checks run).
# Every check prints `ok` or `STOP: <reason>`; the first STOP exits 1, and nothing is purged after a STOP. Checks:
# tools/phase3-proof/r6_check.py. Work dir ~/r6-<env>/ (sql-ro results, queue and jobs reads, purge JSON, exports.txt).
#
# Remote calls, the `sql-ro` quoting and `--fake <dir>` are r3-lib.sh's (sourced): no ssh in fake mode; each call
# `R <verb> <args...>` reads <dir>/<slug>[.<n>].json by its slug rule (a sql-ro call's slug is `sql-ro_<query name>`,
# r6_check.py QUERIES), calls are logged to ~/r6-<env>/.fake/r6-backfill/calls.log, no sleep. R6_NOW (an ISO
# instant) fixes "now"; R6_POLLS caps the polls of each job (default 240, one a minute: 4 h, a step plus a wait behind
# levels); R6_RATE (calls/s, default 8) is the `fit` estimate's pace.
set -u

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=r3-lib.sh
. "$HERE/r3-lib.sh"
CHECK="python3 $HERE/r6_check.py"
REVENUE="flow_usd.mayhem_fees flow_usd.terminal_fees flow_usd.pumpswap_fees_sol flow_usd.pumpswap_fees_usdc flow_usd.curve_fees flow_usd.app_fees"
BURN=flow_usd.buyback,flow_tokens.buyback
SOL=solana:mainnet/So11111111111111111111111111111111111111112
PUMP=solana:mainnet/pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn
USAGE="usage: r6-backfill.sh <stage|prod> [--expect-purge <n>] [--keep-burn-history] [--fake <dir>]"

EXPECT=363; KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --fake) [ $# -ge 2 ] || stop "--fake needs a dir"; FAKE=$(cd "$2" && pwd) || stop "--fake $2: no such dir"; shift 2 ;;
    --expect-purge) [ $# -ge 2 ] || stop "--expect-purge needs a count"; EXPECT=$2; shift 2
      case "$EXPECT" in ''|*[!0-9]*) stop "--expect-purge takes a whole number, not $EXPECT" ;; esac ;;
    --keep-burn-history) KEEP=1; shift ;;
    -*) stop "unknown option $1" ;;
    *) POS+=("$1"); shift ;;
  esac
done
ENV=${POS[0]:-}
[ ${#POS[@]} -eq 1 ] || stop "$USAGE"
case "$ENV" in stage|prod) ;; *) stop "$USAGE" ;; esac
W=~/r6-$ENV
mkdir -p "$W" || stop "cannot make $W"
if [ -n "$FAKE" ]; then FS=$W/.fake/$SCRIPT; rm -rf "$FS"; mkdir -p "$FS" || stop "cannot make $FS"; fi
# A revenue step runs from minutes (Terminal) to ~1.3 h (app fee: ~8 days x ~4.5k getTransaction at <= 8/s); it may
# also wait behind the hourly levels job. Poll `jobs` every 60 s.
NAP=60; POLLS=${R6_POLLS:-240}; [ -n "$FAKE" ] && NAP=0

now_iso() { if [ -n "${R6_NOW:-}" ]; then echo "$R6_NOW"; else date -u +%Y-%m-%dT%H:%M:%SZ; fi; }

# R <verb> <args...>: r3-lib.sh's call, but ssh gets `-n`: it never reads this script's stdin, which holds the purge
# confirmation (`echo yes | r6-backfill.sh ...` must reach `read`).
R() {
  if [ -n "$FAKE" ]; then fake_call "$@" < /dev/null; return; fi
  ssh -n -i ~/.ssh/orion-"$ENV"_ed25519 -o IdentitiesOnly=yes -o BatchMode=yes orion-"$ENV"@192.168.0.12 "$@"
}

# run_job <prices|pump> <label> <args...>: refuse while a pump backfill job is queued or running (`jobs`), queue one
# job (`R <args...>`), wait for it; a STOP exits.
run_job() {
  local what=$1 label=$2 q id slot rc i
  shift 2
  R jobs > "$W/active.json" || stop "jobs exit $?"
  $CHECK idle "$W/active.json" || exit 1
  R "$@" > "$W/queued.json"; rc=$?
  q=$($CHECK queued "$W/queued.json" $rc "$what") || { echo "$q"; exit 1; }
  id=${q%% *}; slot=${q#* }
  echo "queued job $id ($label, slot $slot); waiting (jobs every ${NAP}s, at most $POLLS polls)"
  rc=3
  for i in $(seq 1 "$POLLS"); do
    R jobs --since "$slot" > "$W/jobs.json" || stop "jobs exit $?"
    $CHECK job "$W/jobs.json" "$id" "$label"; rc=$?
    [ $rc -eq 3 ] || break
    [ "$i" -lt "$POLLS" ] && sleep $NAP
  done
  [ $rc -eq 3 ] && stop "job $id ($label) not finished after $POLLS polls (still queued or running: see \`jobs\` and \`logs\`; rerun this script once it ends: the stored steps are skipped; nothing was purged)"
  [ $rc -eq 0 ] || exit 1
}

say "0 timing ($ENV)"
$CHECK window "$ENV" "$(now_iso)" || exit 1

say "1 prices (sql-ro sol_hours, pump_hole)"
Q sol_hours > "$W/sol-hours-0.json" || stop "sql-ro sol_hours exit $?"
Q pump_hole > "$W/pump-hole-0.json" || stop "sql-ro pump_hole exit $?"
$CHECK sol-missing "$W/sol-hours-0.json" "$(now_iso)"; rc=$?
[ $rc -eq 0 ] || [ $rc -eq 3 ] || exit 1
if [ $rc -eq 0 ]; then
  $CHECK window "$ENV" "$(now_iso)" || exit 1
  TODAY=$($CHECK today "$(now_iso)") || exit 1
  run_job prices "SOL prices" job run-now backfill-prices --from 2026-10-16 --to "$TODAY" --refs $SOL
fi
$CHECK pump-hole "$W/pump-hole-0.json"; rc=$?
[ $rc -eq 0 ] || [ $rc -eq 3 ] || exit 1
if [ $rc -eq 0 ]; then
  $CHECK window "$ENV" "$(now_iso)" || exit 1
  run_job prices "PUMP 11-30 hole" job run-now backfill-prices --from 2026-11-30 --to 2026-12-01 --refs $PUMP
fi
Q sol_hours > "$W/sol-hours.json" || stop "sql-ro sol_hours exit $?"
Q pump_hole > "$W/pump-hole.json" || stop "sql-ro pump_hole exit $?"
$CHECK prices "$W/sol-hours.json" "$W/pump-hole.json" "$(now_iso)" || exit 1

say "2 revenue backfill (sql-ro days, then per line that misses a day one job per ~7-day step, ruling R24)"
Q days > "$W/days-0.json" || stop "sql-ro days exit $?"
for m in $REVENUE; do
  $CHECK plan "$W/days-0.json" "$(now_iso)" "$m"; rc=$?
  [ $rc -eq 0 ] || [ $rc -eq 3 ] || exit 1
  [ $rc -eq 3 ] && continue
  STEPS=$($CHECK steps "$(now_iso)" "$m") || { echo "$STEPS"; exit 1; }
  for n in $STEPS; do
    $CHECK window "$ENV" "$(now_iso)" || exit 1
    $CHECK fit "$ENV" "$(now_iso)" "$W/days-0.json" "$m" "$n" || exit 1
    run_job pump "$m --backfill-days $n of ${STEPS%% *}..${STEPS##* }" job run-now backfill pump --metrics "$m" --backfill-days "$n"
  done
done

say "3 burn refill (2026-11-29 -> yesterday)"
$CHECK burn-plan "$W/days-0.json" "$(now_iso)"; rc=$?
[ $rc -eq 0 ] || [ $rc -eq 3 ] || exit 1
if [ $rc -eq 0 ]; then
  $CHECK window "$ENV" "$(now_iso)" || exit 1
  BD=$($CHECK backfill-days "$(now_iso)" 2026-11-29) || { echo "$BD"; exit 1; }
  run_job pump "burn pair" job run-now backfill pump --metrics $BURN --backfill-days "$BD"
fi

say "4 verify (sql-ro days)"
Q days > "$W/verify.json" || stop "sql-ro days exit $?"
$CHECK verify "$W/verify.json" "$(now_iso)" || exit 1

say "5 purge: counts and open anomalies (sql-ro)"
Q purge_rows > "$W/purge-rows.json" || stop "sql-ro purge_rows exit $?"
PARTS=$($CHECK parts "$W/purge-rows.json" $KEEP); rc=$?
[ $rc -eq 0 ] || [ $rc -eq 3 ] || { echo "$PARTS"; exit 1; }
if [ $rc -eq 3 ]; then
  echo "purge state ok (nothing left to purge)"
else
  Q purge_anomalies > "$W/purge-anomalies.json" || stop "sql-ro purge_anomalies exit $?"
  # shellcheck disable=SC2086
  $CHECK purge-ready "$W/purge-rows.json" "$W/purge-anomalies.json" "$EXPECT" $PARTS || exit 1
  for part in $PARTS; do
    say "5 purge: dry run ($part)"
    if [ "$part" = llama ]; then R data purge pump --metrics flow_usd.llama_revenue > "$W/purge-dry-$part.json"; rc=$?
    else R data purge pump --metrics $BURN --source-type contract_state --until 2026-10-17 > "$W/purge-dry-$part.json"; rc=$?; fi
    $CHECK purge-dry "$W/purge-dry-$part.json" $rc "$W/purge-rows.json" "$part" "$EXPECT" || exit 1
  done
  # shellcheck disable=SC2086
  n=$($CHECK purge-count "$W/purge-rows.json" $PARTS) || { echo "$n"; exit 1; }
  printf 'Purge all %s pump rows %s on %s (exported to ~/home/purged/ first, then deleted)? Type yes: ' "${n%% *}" "${n#* }" "$ENV"
  read -r answer || answer=""
  echo
  [ "$answer" = yes ] || stop "purge not confirmed (answer \"${answer}\"): nothing deleted"
  for part in $PARTS; do
    say "5 purge: --yes ($part)"
    if [ "$part" = llama ]; then R data purge pump --metrics flow_usd.llama_revenue --yes > "$W/purge-yes-$part.json"; rc=$?
    else R data purge pump --metrics $BURN --source-type contract_state --until 2026-10-17 --yes > "$W/purge-yes-$part.json"; rc=$?; fi
    out=$($CHECK same-purge "$W/purge-dry-$part.json" "$W/purge-yes-$part.json" $rc "$part"); rc=$?
    echo "$out"
    [ $rc -eq 0 ] || exit 1
    echo "$ENV $(now_iso) $part $(echo "$out" | tail -1)" >> "$W/exports.txt"
  done
  Q purge_rows > "$W/purge-after.json" || stop "sql-ro purge_rows exit $?"
  # shellcheck disable=SC2086
  $CHECK zero-purge "$W/purge-after.json" $PARTS || exit 1
fi
if [ "$KEEP" = 0 ]; then
  Q burn_left > "$W/burn-left.json" || stop "sql-ro burn_left exit $?"
  $CHECK burn-left "$W/burn-left.json" || exit 1
fi
echo "r6-backfill done on $ENV: paste the lines above into the thread; the export files are in $W/exports.txt (keep it)"
