#!/usr/bin/python3
r"""The checks of the Phase 3 R7 history step (tools/phase3-proof/r7-backfill.sh; docs/ops/deploy.md "Phase 3 R7 release"),
one subcommand per check.

Every check prints `<label> ok ...` or `STOP: <reason>` and exits 0 or 1; `price-missing`, `plan` and `job` also exit 3
("nothing missing", "not finished yet"); 2 is a bad call. The timing rules (backfill gate, RPC quiet windows) are
r4_check.py's, imported. Stdlib only.

    r7_check.py sql <name> [<now>]              print a named sql-ro query (price_hours, which needs <now>; days)
    r7_check.py window <env> <now>              r4_check.py's: not inside the backfill gate or an RPC quiet window
    r7_check.py price-args <now>                print `<from> <to> <refs>` of the prices job
    r7_check.py price-missing <hours> <now>     the ten refs' missing hours, first day -> the last whole hour (exit 3: none)
    r7_check.py prices <hours> <now>            the same after the job: STOP on any missing hour
    r7_check.py steps <now>                     print the claims steps' --backfill-days: 30 60 91 120 150 190
    r7_check.py plan <days> <now> <n>           the days of the last n not stored (exit 3: none)
    r7_check.py idle <jobs>                     no crv and no prices backfill job is queued or running
    r7_check.py queued <out> <rc> <crv|prices>  print `<job id> <slot>` of the queued job
    r7_check.py job <jobs> <id> <label>         exit 0 done, 3 not yet, 1 STOP
    r7_check.py step <days> <anomalies> <now> <n>
                                                the last n days are stored, one whole row each; else STOP, each missing
                                                day with its reason from the open `event_sum:day_failed` anomaly
    r7_check.py notes <days> <anomalies>        the open warnings on the metric, and what to do with them
    r7_check.py go <days> <env> <now>           GO: the 91 days before the day the next nightly reads are all stored; or
                                                NO-GO (exit 1)

`<now>` is an ISO instant. `<days>` is a `sql-ro days` result: one row per day covered by an active row (observed_at - 1
day: a daily row sits at the end of its day). `<hours>`: per ref and day, the hours with a chain price.
"""
import datetime
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import r4_check  # noqa: E402
from r4_check import ACTIVE, NIGHTLY_UTC, Stop, day_add, day_range, instant, load, rows, span, yesterday  # noqa: E402

ASSET, METRIC = "crv", "flow_usd.vote_incentives"
WINDOW, GROWTH = 91, 182  # assets/crv.yaml income_statement.window_days; growth needs two of them
HISTORY = 190
STEPS = (30, 60, WINDOW, 120, 150)  # then the whole history
VALID_FROM = "2026-06-17"  # prices.yaml valid_from of the ten refs: a claims day before it fails
REFS = {
    "eip155:1/0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": "USDC",
    "eip155:1/0xdac17f958d2ee523a2206206994597c13d831ec7": "USDT",
    "eip155:1/0x865377367054516e17014ccded1e7d814edc9ce4": "DOLA",
    "eip155:1/0x04acaf8d2865c0714f79da09645c13fd2888977f": "WFRAX",
    "eip155:1/0x01791f726b4103694969820be083196cc7c045ff": "YB",
    "eip155:1/0xdbdb4d16eda451d0503b854cf79d55697f90c8df": "ALCX",
    "eip155:1/0xb1c2db5d6ca03fce73dbd304d320bf76c55ae1b1": "USG",
    "eip155:1/0xcacd6fd266af91b8aed52accc382b4e165586e29": "frxUSD",
    "eip155:1/0x73968b9a57c6e53d41345fd57a6e6ae27d6cdb2f": "SDT",
    "eip155:1/0x2a8e1e676ec238d8a992307b495b45b3feaa5e86": "OUSD",
}
DAY_FAILED = "event_sum:day_failed"


def query(name, now=None):
    # $$-quoted literals: the query travels inside single quotes over ssh (sql-ro takes one argument).
    if name == "price_hours" and now:
        refs = ", ".join(f"$${r}$$" for r in REFS)
        return (f"select token_ref as ref, to_char(ts at time zone $$UTC$$, $$YYYY-MM-DD$$) as day, count(distinct ts)::int as n from prices "
                f"where token_ref in ({refs}) and (starts_with(source, $$chain:$$) or starts_with(source, $$first_party:$$)) and date_trunc($$hour$$, ts) = ts "
                f"and ts >= $${VALID_FROM}T00:00:00Z$$ and ts < $${whole_hour(instant(now)):%Y-%m-%dT%H:%M:%SZ}$$ group by 1, 2 order by 1, 2")
    if name == "days":
        return (f"select to_char((observed_at - interval $$1 day$$) at time zone $$UTC$$, $$YYYY-MM-DD$$) as day, count(*)::int as n, "
                f"min(period_days)::float8 as pmin, max(period_days)::float8 as pmax, count(*) filter (where coverage is null)::int as nocov "
                f"from observations where asset_id = $${ASSET}$$ and metric_key = $${METRIC}$$ and {ACTIVE} group by 1 order by 1")
    raise Stop(f"no query {name!r} (price_hours <now>, days)")


def whole_hour(now):
    return now.replace(minute=0, second=0, microsecond=0)


def first_day(now):
    """The backfill's first day: 190 days before today, never before the refs' first price."""
    return max(day_add(now.date().isoformat(), -HISTORY), VALID_FROM)


def last_days(now, n):
    y = yesterday(now)
    return day_range(day_add(y, 1 - n), y)


def steps(now):
    whole = len(day_range(first_day(now), yesterday(now)))
    return [n for n in STEPS if n < whole] + [whole]


def spans(days):
    runs = []
    for d in sorted(days):
        if runs and day_add(runs[-1][-1], 1) == d:
            runs[-1].append(d)
        else:
            runs.append([d])
    return ", ".join(span(r) for r in runs)


def c_sql(name, now=None):
    print(query(name, now))


def c_steps(now):
    print(*steps(instant(now)))


# ---- prices --------------------------------------------------------------------------------------------------------

def c_price_args(now):
    t = instant(now)
    print(first_day(t), t.date().isoformat(), ",".join(REFS))


def short_hours(path, t):
    """Per ref with a missing hour: `SYMBOL <n> h short (<days>)`."""
    have = {(r.get("ref"), r.get("day")): int(r.get("n", 0)) for r in rows(path)}
    today = t.date().isoformat()
    want = {d: 24 for d in day_range(first_day(t), yesterday(t))}
    if t.hour:
        want[today] = t.hour
    out = []
    for ref, symbol in REFS.items():
        gone = {d: n - have.get((ref, d), 0) for d, n in want.items() if have.get((ref, d), 0) < n}
        if gone:
            out.append(f"{symbol} {sum(gone.values())} h short ({spans(gone)})")
    return out


def hours_text(t):
    return f"every hour {first_day(t)}T00:00Z..{whole_hour(t) - datetime.timedelta(hours=1):%Y-%m-%dT%H:%MZ}"


def c_price_missing(path, now):
    t = instant(now)
    short = short_hours(path, t)
    if not short:
        print(f"prices ok ({len(REFS)} refs, {hours_text(t)}): no prices job needed")
        return 3
    print("prices to backfill: " + "; ".join(short))
    return 0


def c_prices(path, now):
    t = instant(now)
    short = short_hours(path, t)
    if short:
        raise Stop("price hours missing after the prices job: " + "; ".join(short) + ". A claims day with one of them fails. Orion posts no "
                   "alert for a ref that never prices: read the job's `missing` reasons in `jobs` and `logs`, then rerun")
    print(f"prices ok ({len(REFS)} refs, {hours_text(t)})")
    return 0


# ---- jobs ----------------------------------------------------------------------------------------------------------

def job_list(path):
    js = load(path)
    if not isinstance(js, list):
        raise Stop(f"{path}: not a job list")
    return js


def c_idle(path):
    for j in job_list(path):
        if j.get("kind") == "backfill" and j.get("assetId") in (ASSET, None) and j.get("status") in ("queued", "running"):
            raise Stop(f"backfill job {j.get('id')} is already {j['status']} (slot {j.get('slot')}): wait for it to end (`jobs`, `logs`), "
                       "then rerun this script (it resumes)")
    print("no crv or prices backfill job queued or running")


def c_queued(out, rc, what):
    r = load(out)
    if int(rc) != 0 or not isinstance(r, dict) or "error" in r:
        err = r.get("error") if isinstance(r, dict) else r
        old = isinstance(err, dict) and err.get("code") == "invalid_backfill_params"
        raise Stop(f"job run-now ({what}) exit {rc}: {str(err)[:300]}" + (": the env is not on the R7 release yet (deploy first)" if old else ""))
    if r.get("kind") != "backfill" or r.get("assetId") != (ASSET if what == "crv" else None) or type(r.get("id")) is not int or not r.get("slot"):
        raise Stop(f"job run-now printed no {what} backfill job: {str(r)[:300]}")
    print(r["id"], r["slot"])


def c_job(path, job_id, label):
    j = next((x for x in job_list(path) if x.get("id") == int(job_id)), None)
    if j is None:
        raise Stop(f"job {job_id} ({label}) not in `jobs --since`")
    if j.get("status") in ("queued", "running"):
        return 3
    if j.get("status") != "done":
        raise Stop(f"job {job_id} ({label}) {j.get('status')}: {j.get('lastError')} (the steps before it are stored: fix the cause, then rerun)")
    took = ""
    if j.get("startedAt") and j.get("endedAt"):
        took = f", took {(instant(j['endedAt']) - instant(j['startedAt'])).total_seconds() / 60:.0f} min"
    print(f"job {job_id} ({label}) done{took}")
    for x in (j.get("result") or {}).get("fetchLines") or []:
        print(f"  {x}")
    return 0


# ---- the stored days -----------------------------------------------------------------------------------------------

def stored(path, due):
    """The days with a row; STOP when a row of the `due` days is doubled, not one day long or without its breakdown."""
    by = {r["day"]: r for r in rows(path)}
    bad = []
    for d in due:
        r = by.get(d)
        if r is None:
            continue
        if int(r["n"]) != 1:
            bad.append(f"more than one active row on {d}")
        elif r.get("pmin") != 1 or r.get("pmax") != 1:
            bad.append(f"a row that is not one day long on {d}")
        elif int(r["nocov"]) != 0:
            bad.append(f"no stored breakdown on {d}")
    if bad:
        raise Stop(f"{METRIC}: " + "; ".join(bad))
    return set(by)


def warnings(path):
    a = load(path)
    if not isinstance(a, list):
        raise Stop(f"{path}: not an anomaly list")
    return [x for x in a if x.get("metricKey") == METRIC and x.get("status") == "open"]


def failed_days(anomaly):
    return {x["day"]: x.get("reason") for x in (anomaly.get("detail") or {}).get("days") or [] if isinstance(x, dict) and x.get("day")}


def c_plan(days, now, n):
    due = last_days(instant(now), int(n))
    gone = [d for d in due if d not in stored(days, due)]
    if not gone:
        print(f"step {n}: all {n} days stored, no job")
        return 3
    print(f"step {n}: {len(gone)} day(s) to read: {spans(gone)}")
    return 0


def c_step(days, anomalies, now, n):
    due = last_days(instant(now), int(n))
    gone = [d for d in due if d not in stored(days, due)]
    if gone:
        explained = False
        for a in warnings(anomalies):
            for d, why in sorted(failed_days(a).items()) if a.get("dedupeKey") == DAY_FAILED else ():
                if d in gone:
                    explained = True
                    print(f"  anomaly #{a.get('id')} {d}: {why}")
        raise Stop(f"step {n}: {len(gone)} day(s) not stored: {spans(gone)} (the job still says done). " + (
            "Reasons above" if explained else f"No open {DAY_FAILED} anomaly gives a reason: see `data anomalies crv --all` (an acknowledged one never "
            "reopens: `resolve` it) and `logs`") + "; fix the cause, then rerun")
    print(f"step {n} ok ({n} days {due[0]}..{due[-1]} stored)")
    return 0


def c_notes(days, anomalies):
    have = {r["day"] for r in rows(days)}
    for a in warnings(anomalies):
        what = f"NOTE: anomaly #{a.get('id')} {a.get('dedupeKey')}"
        if a.get("dedupeKey") != DAY_FAILED:
            print(f"{what} is open: read it (`data anomalies crv`)")
            continue
        gone = [d for d in failed_days(a) if d not in have]
        print(f"{what} is open, still missing: {spans(gone)}" if gone
              else f"{what} is open though its days are stored: `resolve {a.get('id')} \"<why>\"`, never `ack`")


def c_go(days, env, now):
    t = instant(now)
    if env not in NIGHTLY_UTC:
        raise Stop(f"env must be stage or prod, not {env!r}")
    h, m = NIGHTLY_UTC[env]
    slot = t.replace(hour=h, minute=m, second=0, microsecond=0)
    if slot <= t:
        slot += datetime.timedelta(days=1)
    # The nightly reports the day before its slot and reads that day itself: the last day due now is the one before it.
    end = day_add(slot.date().isoformat(), -2)
    due = day_range(day_add(end, 1 - WINDOW), end)
    back = f"scripts/release/deploy.sh {env} --rollback before {slot:%Y-%m-%d %H:%M} UTC, or CRV is published blank that night"
    try:
        have = stored(days, due)
    except Stop as e:
        print(f"NO-GO: {e}: {back}")
        return 1
    gone = [d for d in due if d not in have]
    if gone:
        print(f"NO-GO: {len(gone)} of the {WINDOW} days {due[0]}..{end} not stored: {spans(gone)}: {back}")
        return 1
    growth = all(d in have for d in day_range(day_add(end, 1 - GROWTH), end))
    print(f"GO: {WINDOW} consecutive days {due[0]}..{end}: the {slot:%Y-%m-%d %H:%M} UTC nightly publishes CRV's holder flow whole; "
          + (f"{GROWTH} days stored: growth too" if growth else f"growth is blank until {GROWTH} days are stored"))
    return 0


CMDS = {
    "sql": (c_sql, 1, 2), "window": (r4_check.c_window, 2, 2), "price-args": (c_price_args, 1, 1), "price-missing": (c_price_missing, 2, 2),
    "prices": (c_prices, 2, 2), "steps": (c_steps, 1, 1), "plan": (c_plan, 3, 3), "idle": (c_idle, 1, 1), "queued": (c_queued, 3, 3),
    "job": (c_job, 3, 3), "step": (c_step, 4, 4), "notes": (c_notes, 2, 2), "go": (c_go, 3, 3),
}


def main(argv):
    if len(argv) < 1 or argv[0] not in CMDS:
        print(__doc__, file=sys.stderr)
        return 2
    fn, lo, hi = CMDS[argv[0]]
    if not lo <= len(argv) - 1 <= hi:
        print(f"r7_check.py {argv[0]}: wrong number of arguments", file=sys.stderr)
        return 2
    try:
        return fn(*argv[1:]) or 0
    except Stop as e:
        print(f"STOP: {e}")
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
