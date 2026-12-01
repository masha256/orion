#!/usr/bin/python3
r"""The checks of the Phase 3 R5 history step (tools/phase3-proof/r5-backfill.sh; spec section 6 of
docs/superpowers/specs/2026-11-30-orion-phase3-r5-hype-revenue-design.md), one subcommand per check.

Every check prints `<label> ok ...` or `STOP: <reason>` and exits 0 or 1; `purged`, `plan` and `job` also exit 3
("already purged", "nothing missing", "not finished yet"); 2 is a bad call. Configuration written here, not counts:
HYPE's three first-party flow metrics and the first day each must hold (`history_start` 2026-09-29; hype_burned from
2026-10-03, its first whole day after the first stored total_supply reading), the three retired metrics the purge
deletes (DefiLlama's `flow_usd.af_buyback` / `flow_usd.revenue_proxy` and the interim fills series
`flow_usd.af_buys_direct`, which the fee-buys and inflow adapters read as history until it is purged: ruling R12). The
timing rules (backfill gate, RPC quiet windows, LEAD_MIN) are r4_check.py's, imported. Stdlib only.

    r5_check.py sql <name>                        print a named sql-ro query (days, purge_rows, purge_anomalies)
    r5_check.py window <env> <now-iso>            r4_check.py's: no start inside the backfill gate or an RPC quiet window
    r5_check.py purged <rows>                     the retired metrics' rows still stored (exit 3: none, already purged)
    r5_check.py purge-ready <rows> <anom> [<n>]   rows to purge per metric and no open anomaly on them (the purge refuses
                                                  those); <n>: their expected total (re-pinned from prod by the controller)
    r5_check.py purge-count <rows>                print `<total> (<metric n>, ...)` for the prompt
    r5_check.py purge-dry <out> <rc> <rows>       the dry run deletes exactly the sql-ro rows, per metric
    r5_check.py same-purge <dry> <yes> <rc>       --yes == the dry run per metric; prints both counts, the export file and
                                                  its sha256
    r5_check.py zero-purge <rows>                 no row of a purged metric is left
    r5_check.py plan <days> <now-iso>             the missing days per metric; prints --backfill-days (exit 3: none)
    r5_check.py queued <out> <rc>                 prints `<job id> <slot>` of the queued hype backfill job
    r5_check.py job <jobs> <id>                   exit 0 done (prints what it wrote), 3 not yet, 1 STOP
    r5_check.py verify <days> <now-iso>           exactly one active one-day row per metric per day, first day ->
                                                  yesterday, none outside; prints each metric's per-day basis counts
    r5_check.py backfill-days <now-iso>           print --backfill-days (days 2026-09-29 -> yesterday)

`<days>` is a `sql-ro days` result: one row per (metric_key, day) of the three metrics' active rows, `day` = the UTC day
the row covers (observed_at - 1 day: a daily flow row is stamped at the end of its day, src/ingest/apiFlow.ts), `basis`
= its coverage basis (fills_only / measured / spread / history / fills).
"""
import datetime
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import r4_check  # noqa: E402
from r4_check import Stop, day_range, instant, load, rows, span, yesterday  # noqa: E402,F401

ASSET = "hype"
SINCE = "2026-09-29"  # assets/hype.yaml income_statement.history_start
FIRST_DAY = {"flow_usd.af_fee_buys": SINCE, "flow_usd.af_fee_inflow": SINCE, "flow_usd.hype_burned": "2026-10-03"}
METRICS = tuple(FIRST_DAY)
PURGE = ("flow_usd.af_buyback", "flow_usd.revenue_proxy", "flow_usd.af_buys_direct")

ACTIVE = "superseded_by is null and status <> $$rejected$$"
_q = lambda ms: ", ".join(f"$${m}$$" for m in ms)
QUERIES = {
    # $$-quoted literals: the query travels inside single quotes over ssh (sql-ro takes one argument).
    "days": (f"select metric_key, to_char((observed_at - interval $$1 day$$) at time zone $$UTC$$, $$YYYY-MM-DD$$) as day, "
             f"count(*)::int as n, min(period_days)::float8 as pmin, max(period_days)::float8 as pmax, "
             f"coalesce(min(coverage->>$$basis$$), $$-$$) as basis from observations "
             f"where asset_id = $${ASSET}$$ and metric_key in ({_q(METRICS)}) and {ACTIVE} group by 1, 2 order by 1, 2"),
    "purge_rows": (f"select metric_key, count(*)::int as n, count(superseded_by)::int as superseded from observations "
                   f"where asset_id = $${ASSET}$$ and metric_key in ({_q(PURGE)}) group by 1 order by 1"),
    "purge_anomalies": (f"select id, metric_key, kind, status from anomalies where asset_id = $${ASSET}$$ "
                        f"and metric_key in ({_q(PURGE)}) and status = $$open$$ order by id"),
}


def backfill_days(now):
    """Days SINCE .. yesterday (UTC), both counted: what `--backfill-days` asks for."""
    return (now.date() - datetime.date.fromisoformat(SINCE)).days


def counts_text(by):
    return ", ".join(f"{m} {by.get(m, 0)}" for m in PURGE)


# ---- the purge -----------------------------------------------------------------------------------------------------

def purge_rows(path):
    by = {}
    for r in rows(path):
        m = r.get("metric_key")
        if m not in PURGE:
            raise Stop(f"{path}: row of unexpected metric {m!r}")
        by[m] = by.get(m, 0) + int(r.get("n", 0))
    return by


def c_purged(path):
    by = purge_rows(path)
    total = sum(by.values())
    if total == 0:
        print(f"purge state ok (no {ASSET} row of {', '.join(PURGE)} left: already purged, so the backfill's history is "
              f"gone; nothing is queued or purged, only verified)")
        return 3
    print(f"purge state ok ({total} {ASSET} rows of the retired metrics still stored: {counts_text(by)}; the backfill reads "
          f"flow_usd.af_buys_direct before they are purged)")
    return 0


def c_purge_ready(path, anomalies, expect=None):
    by = purge_rows(path)
    total = sum(by.values())
    open_ = rows(anomalies)
    if open_:
        raise Stop(f"{len(open_)} open anomal{'y' if len(open_) == 1 else 'ies'} on the purged metrics ("
                   + ", ".join(f"#{a.get('id')} {a.get('metric_key')} {a.get('kind')}" for a in open_)
                   + "): the purge refuses them (purge_open_anomaly); resolve each on Mike's go (`resolve <id> \"source removed "
                   "in R5\"`), then rerun")
    if total == 0:
        raise Stop(f"no {ASSET} row of {', '.join(PURGE)} to purge (purged since the start of this run?)")
    if expect is not None and total != int(expect):
        raise Stop(f"{ASSET} has {total} rows to purge ({counts_text(by)}), expected {expect}")
    print(f"purge rows ok ({total} {ASSET} rows to purge: {counts_text(by)}; 0 open anomalies)")


def c_purge_count(path):
    by = purge_rows(path)
    print(f"{sum(by.values())} ({counts_text(by)})")


def per_metric(r, what):
    if not isinstance(r, dict):
        raise Stop(f"{what}: not a purge result")
    if "error" in r:
        e = r["error"]
        code = e.get("code") if isinstance(e, dict) else e
        hint = (": the env still configures a purged metric, so it is not on the R5 release yet (deploy first)"
                if code == "purge_configured_metric" else "")
        raise Stop(f"{what} refused: {json.dumps(e)[:300]}{hint}")
    pm = r.get("perMetric")
    if not isinstance(pm, list) or sorted(str(x.get("metric")) for x in pm if isinstance(x, dict)) != sorted(PURGE) or len(pm) != len(PURGE):
        raise Stop(f"{what}: perMetric is not exactly {list(PURGE)}: {json.dumps(pm)[:300]}")
    return {x["metric"]: x for x in pm}


def c_purge_dry(out, rc, rows_path):
    r = load(out)
    pm = per_metric(r, "purge dry run")
    if int(rc) != 0:
        raise Stop(f"purge dry run exit {rc}")
    if r.get("applied") is not False:
        raise Stop("purge dry run reports applied (it must not write)")
    by = purge_rows(rows_path)
    for m in PURGE:
        if pm[m].get("configured") is not False:
            raise Stop(f"{m} is still configured on this env (deploy the R5 release first)")
        if int(pm[m].get("observations", -1)) != by.get(m, 0):
            raise Stop(f"purge dry run would delete {pm[m].get('observations')} {m} rows, sql-ro counted {by.get(m, 0)}")
    for m in PURGE:
        x = pm[m]
        print(f"  {m}: observations {x['observations']} superseded {x.get('superseded')} days {x.get('firstDay')}..{x.get('lastDay')} "
              f"valueSum {x.get('valueSum')} fetchCursors {x.get('fetchCursors')} latestLevels {x.get('latestLevels')} "
              f"watchState {x.get('watchState')}")
    print(f"purge dry ok ({sum(int(pm[m]['observations']) for m in PURGE)} rows: "
          + ", ".join(f"{m} {pm[m]['observations']}" for m in PURGE) + ")")


def c_same_purge(dry, yes, rc):
    d = per_metric(load(dry), "purge dry run")
    y_full = load(yes)
    y = per_metric(y_full, "purge --yes")
    if int(rc) != 0:
        raise Stop(f"purge --yes exit {rc}")
    if y_full.get("applied") is not True:
        raise Stop("purge --yes did not apply")
    keys = ("observations", "superseded", "firstDay", "lastDay", "fetchCursors", "latestLevels", "watchState")
    diff = [f"{m} {k} {d[m].get(k)} -> {y[m].get(k)}" for m in PURGE for k in keys if d[m].get(k) != y[m].get(k)]
    if diff:
        raise Stop("purge --yes != dry run: " + ", ".join(diff))
    if not y_full.get("exportFile") or not y_full.get("exportSha256"):
        raise Stop("purge --yes printed no exportFile / exportSha256")
    tot = lambda pm: sum(int(pm[m]["observations"]) for m in PURGE)
    txt = lambda pm: ", ".join(f"{m} {pm[m]['observations']}" for m in PURGE)
    print(f"purge counts: dry run {txt(d)} ({tot(d)}); --yes {txt(y)} ({tot(y)})")
    print(f"purge ok ({tot(y)} rows deleted, == the dry run) export {y_full['exportFile']} sha256 {y_full['exportSha256']}")


def c_zero_purge(path):
    by = {m: n for m, n in purge_rows(path).items() if n}
    if by:
        raise Stop(f"{ASSET} rows left after the purge: " + ", ".join(f"{m} {n}" for m, n in by.items()))
    print(f"zero purge ok (0 {ASSET} rows of {', '.join(PURGE)})")


# ---- the backfill --------------------------------------------------------------------------------------------------

def stored(path):
    """{metric: {day: (n, pmin, pmax, basis)}} from a sql-ro days result."""
    out = {m: {} for m in METRICS}
    for r in rows(path):
        m = r.get("metric_key")
        if m not in out:
            raise Stop(f"{path}: row of unexpected metric {m!r}")
        out[m][r["day"]] = (int(r["n"]), r.get("pmin"), r.get("pmax"), r.get("basis"))
    return out


def wanted(now):
    y = yesterday(now)
    return {m: day_range(FIRST_DAY[m], y) for m in METRICS}


def c_plan(days, now_text):
    now = instant(now_text)
    st, want = stored(days), wanted(now)
    miss = {m: [d for d in want[m] if d not in st[m]] for m in METRICS}
    bd = backfill_days(now)
    if not 1 <= bd <= 400:
        raise Stop(f"--backfill-days {bd} outside 1..400 (BACKFILL_MAX_DAYS)")
    if not any(miss.values()):
        print("plan ok (nothing missing: no backfill job needed)")
        return 3
    for m in METRICS:
        if miss[m]:
            print(f"  {m}: missing {span(miss[m])}")
    print(f"plan ok (--backfill-days {bd}: {SINCE}..{yesterday(now)}; missing "
          + ", ".join(f"{m} {len(miss[m])}" for m in METRICS) + ")")
    return 0


def c_backfill_days(now_text):
    print(backfill_days(instant(now_text)))


def c_queued(out, rc):
    r = load(out)
    if int(rc) != 0 or not isinstance(r, dict) or "error" in r:
        hint = ""
        if isinstance(r, dict) and isinstance(r.get("error"), dict) and r["error"].get("code") == "invalid_backfill_params":
            hint = ": the env does not configure the R5 metrics, so it is not on the R5 release yet (deploy first)"
        raise Stop(f"job run-now backfill exit {rc}: {json.dumps(r)[:300]}{hint}")
    if r.get("kind") != "backfill" or r.get("assetId") != ASSET or not isinstance(r.get("id"), int) or not r.get("slot"):
        raise Stop(f"job run-now backfill printed no {ASSET} backfill job: {json.dumps(r)[:300]}")
    print(f"{r['id']} {r['slot']}")


def c_job(jobs, job_id):
    js = load(jobs)
    if not isinstance(js, list):
        raise Stop(f"{jobs}: not a job list")
    j = next((x for x in js if x.get("id") == int(job_id)), None)
    if j is None:
        raise Stop(f"job {job_id} not in `jobs --since` (removed?)")
    st = j.get("status")
    if st in ("queued", "running"):
        return 3
    if st != "done":
        raise Stop(f"backfill job {job_id} {st}: {j.get('lastError')}")
    res = j.get("result") if isinstance(j.get("result"), dict) else {}
    written = res.get("written") or {}
    print(f"job {job_id} done (written: " + (", ".join(f"{k} {v}" for k, v in sorted(written.items())) or "none") + ")")
    for x in res.get("fetchLines") or []:
        print(f"  {x}")
    return 0


def c_verify(days, now_text):
    now = instant(now_text)
    st, want = stored(days), wanted(now)
    bad = []
    for m in METRICS:
        have, w = st[m], want[m]
        miss = [d for d in w if d not in have]
        extra = sorted(d for d in have if d not in w)
        dup = sorted(d for d, x in have.items() if x[0] != 1)
        period = sorted(d for d, x in have.items() if x[1] != 1 or x[2] != 1)
        if miss:
            bad.append(f"{m} missing {span(miss)}")
        if extra:
            bad.append(f"{m} rows outside {FIRST_DAY[m]}..{yesterday(now)}: {span(extra)}")
        if dup:
            bad.append(f"{m} more than one active row on {span(dup)}")
        if period:
            bad.append(f"{m} a row that is not one day long on {span(period)}")
    if bad:
        raise Stop("; ".join(bad))
    for m in METRICS:
        basis = {}
        for x in st[m].values():
            basis[x[3] or "-"] = basis.get(x[3] or "-", 0) + 1
        print(f"  {m} basis: " + ", ".join(f"{k} {v}" for k, v in sorted(basis.items())))
    print("verify ok (" + ", ".join(f"{m} {len(want[m])} days {FIRST_DAY[m]}..{yesterday(now)}" for m in METRICS)
          + ": exactly one active one-day row each)")


def c_sql(name):
    if name not in QUERIES:
        raise Stop(f"no query {name}")
    print(QUERIES[name])


CMDS = {
    "sql": (c_sql, 1, 1), "window": (r4_check.c_window, 2, 2), "purged": (c_purged, 1, 1),
    "purge-ready": (c_purge_ready, 2, 3), "purge-count": (c_purge_count, 1, 1), "purge-dry": (c_purge_dry, 3, 3),
    "same-purge": (c_same_purge, 3, 3), "zero-purge": (c_zero_purge, 1, 1), "plan": (c_plan, 2, 2),
    "queued": (c_queued, 2, 2), "job": (c_job, 2, 2), "verify": (c_verify, 2, 2), "backfill-days": (c_backfill_days, 1, 1),
}


def main(argv):
    if len(argv) < 1 or argv[0] not in CMDS:
        print(__doc__, file=sys.stderr)
        return 2
    fn, lo, hi = CMDS[argv[0]]
    if not lo <= len(argv) - 1 <= hi:
        print(f"r5_check.py {argv[0]}: wrong number of arguments", file=sys.stderr)
        return 2
    try:
        rc = fn(*argv[1:])
    except Stop as e:
        print(f"STOP: {e}")
        return 1
    return rc or 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
