#!/usr/bin/env bash
# Phase 3 R7 history step (docs/ops/deploy.md "Phase 3 R7 release"), run on an env AFTER it is on the R7 release and right
# after a nightly: until 91 consecutive days of flow_usd.vote_incentives are stored, CRV's holder flow is blank.
#   0. refuse inside the backfill gate or an RPC quiet window (r4_check.py's rule; checked again before each job);
#   1. prices: when one of the ten R7 refs lacks an hour from today - 190 days (never before 2026-06-17) to the last whole
#      hour, `job run-now backfill-prices --from <that day> --to <today> --refs <the ten>`, waited for; then sql-ro must show
#      every one of those hours (a claims day with an unpriced hour fails, and Orion posts no alert for a ref that never
#      prices);
#   2. claims, in growing windows (30, 60, 91, 120, 150, 190 days): `job run-now backfill crv --metrics
#      flow_usd.vote_incentives --backfill-days <n>`, each waited for. A job stores its days only when it ends and holds the
#      daemon's one worker. A window already stored queues nothing, so a rerun resumes. After each job the days are
#      counted over sql-ro and `data anomalies crv` is read, because a job says "done" even when some of its days failed;
#   3. the go/no-go of --check, and the open warnings.
#   tools/phase3-proof/r7-backfill.sh <stage|prod> [--check] [--fake <dir>]
# --check: only the go/no-go before the nightly (two reads, nothing queued; it also runs while the gate is closed):
#   `GO: ...` (exit 0) when the next nightly will publish CRV whole, else `NO-GO: ...` (exit 1) with the way back.
# It never purges, never deploys and never edits an env file. The first failed check prints `STOP: <reason>` and exits 1;
# rerun it once the cause is fixed. Checks: tools/phase3-proof/r7_check.py. Work dir ~/r7-<env>/.
#
# Remote calls, the `sql-ro` quoting and `--fake <dir>` are r3-lib.sh's (sourced): no ssh in fake mode; each call
# `R <verb> <args...>` reads <dir>/<slug>[.<n>].json by its slug rule (a sql-ro call's slug is `sql-ro_<query name>`),
# calls are logged to ~/r7-fake-<env>/.fake/r7-backfill/commands.log, no sleep. A fake run starts with a FAKE RUN line,
# marks its verdicts FAKE and works in ~/r7-fake-<env>/, never in the real ~/r7-<env>/. R7_NOW (an ISO instant) fixes "now"
# in fake mode only: a real run refuses it. R7_POLLS caps the polls of each job (default 240, one a minute).
set -u

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=r3-lib.sh
. "$HERE/r3-lib.sh"
CHECK="python3 $HERE/r7_check.py"
METRIC=flow_usd.vote_incentives
USAGE="usage: r7-backfill.sh <stage|prod> [--check] [--fake <dir>]"

ONLY_CHECK=0
while [ $# -gt 0 ]; do
  case "$1" in
    --fake) [ $# -ge 2 ] || stop "--fake needs a dir"; FAKE=$(cd "$2" && pwd) || stop "--fake $2: no such dir"; shift 2 ;;
    --check) ONLY_CHECK=1; shift ;;
    -*) stop "unknown option $1 ($USAGE)" ;;
    *) POS+=("$1"); shift ;;
  esac
done
[ ${#POS[@]} -eq 1 ] || stop "$USAGE"
ENV=${POS[0]}
case "$ENV" in stage|prod) ;; *) stop "$USAGE" ;; esac
if [ -n "$FAKE" ]; then
  echo "FAKE RUN: no env was read, every reply comes from $FAKE; nothing below is a result"
  MARK="FAKE "; W=~/r7-fake-$ENV
else
  [ -z "${R7_NOW+set}" ] || stop "R7_NOW is set: it is for --fake only (unset it)"
  MARK=""; W=~/r7-$ENV
fi
mkdir -p "$W" || stop "cannot make $W"
if [ -n "$FAKE" ]; then FS=$W/.fake/$SCRIPT; rm -rf "$FS"; mkdir -p "$FS" || stop "cannot make $FS"; fi
NAP=60; POLLS=${R7_POLLS:-240}; [ -n "$FAKE" ] && NAP=0

now_iso() { if [ -n "${R7_NOW:-}" ]; then echo "$R7_NOW"; else date -u +%Y-%m-%dT%H:%M:%SZ; fi; }

# r3-lib.sh's call, but ssh gets `-n`: it never reads this script's stdin. Fake mode: a list of refs is `refs` in the slug
# (the ten would pass the 255-byte file name limit); commands.log keeps every call as sent.
R() {
  if [ -n "$FAKE" ]; then echo "$*" >> "$FS/commands.log"; fake_call "${@/#eip155:*,*/refs}" < /dev/null; return; fi
  ssh -n -i ~/.ssh/orion-"$ENV"_ed25519 -o IdentitiesOnly=yes -o BatchMode=yes orion-"$ENV"@192.168.0.12 "$@"
}

# Q <file> <name> [<now>]: one named sql-ro query into $W/<file>.
Q() {
  local file=$1 q; shift
  if [ -n "$FAKE" ]; then R sql-ro "$1" > "$W/$file" || stop "sql-ro $1 exit $?"; return; fi
  q=$($CHECK sql "$@") || stop "no query $1: $q"
  R sql-ro "'$q'" > "$W/$file" || stop "sql-ro $1 exit $?"
}

anomalies() { R data anomalies crv > "$W/anomalies.json" || stop "data anomalies crv exit $?"; }

# go: the go/no-go and the open warnings, from $W/days.json; its exit code is the go/no-go's.
go() {
  local rc verdict
  anomalies
  verdict=$($CHECK go "$W/days.json" "$ENV" "$(now_iso)"); rc=$?
  echo "$MARK$verdict"
  $CHECK notes "$W/days.json" "$W/anomalies.json" || exit 1
  return $rc
}

# run_job <crv|prices> <label> <args...>: queue one job unless a backfill is queued or running, wait for it; a STOP exits.
run_job() {
  local what=$1 label=$2 q id slot rc i
  shift 2
  $CHECK window "$ENV" "$(now_iso)" || exit 1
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
  [ $rc -eq 3 ] && stop "job $id ($label) not finished after $POLLS polls (see \`jobs\` and \`logs\`; rerun this script once it ends)"
  [ $rc -eq 0 ] || exit 1
}

if [ $ONLY_CHECK -eq 1 ]; then
  say "go/no-go ($ENV)"
  Q days.json days
  go
  exit $?
fi

say "0 timing ($ENV)"
$CHECK window "$ENV" "$(now_iso)" || exit 1

say "1 prices"
AT=$(now_iso)  # the hours asked for and the hours checked are the same, however long the job takes
Q hours.json price_hours "$AT"
$CHECK price-missing "$W/hours.json" "$AT"; rc=$?
[ $rc -eq 0 ] || [ $rc -eq 3 ] || exit 1
if [ $rc -eq 0 ]; then
  ARGS=$($CHECK price-args "$AT") || { echo "$ARGS"; exit 1; }
  read -r FROM TO REFS <<< "$ARGS"
  run_job prices "prices from $FROM" job run-now backfill-prices --from "$FROM" --to "$TO" --refs "$REFS"
  Q hours.json price_hours "$AT"
  $CHECK prices "$W/hours.json" "$AT" || exit 1
fi

say "2 claims"
Q days.json days
STEPS=$($CHECK steps "$(now_iso)") || { echo "$STEPS"; exit 1; }
for n in $STEPS; do
  $CHECK plan "$W/days.json" "$(now_iso)" "$n"; rc=$?
  [ $rc -eq 0 ] || [ $rc -eq 3 ] || exit 1
  [ $rc -eq 3 ] && continue
  run_job crv "claims, $n days" job run-now backfill crv --metrics $METRIC --backfill-days "$n"
  Q days.json days
  anomalies
  $CHECK step "$W/days.json" "$W/anomalies.json" "$(now_iso)" "$n" || exit 1
done

say "3 go/no-go"
go || exit 1
echo "${MARK}r7-backfill done on $ENV"
[ -n "$FAKE" ] || echo "paste the lines above into the thread"
