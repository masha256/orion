#!/usr/bin/python3
r"""The checks of the Phase 3 R6 history step (tools/phase3-proof/r6-backfill.sh; spec section 7 of
docs/superpowers/specs/2026-12-06-orion-phase3-r6-pump-revenue-design.md), one subcommand per check.

Every check prints `<label> ok ...` or `STOP: <reason>` and exits 0 or 1; `sol-missing`, `pump-hole`, `plan`,
`burn-plan`, `parts` and `job` also exit 3 ("nothing missing", "already priced", "nothing to purge", "not finished
yet"); 2 is a bad call. Configuration written here, not counts: PUMP's six revenue metrics in the runner's order
(cheapest first) with each line's `started` day (assets/pump.yaml income_statement), the burn pair and its refill start
(2026-11-29: the 11-30 USD row the PUMP price hole 2026-11-30T06:00Z left out, spec M12), the purge targets
(`flow_usd.llama_revenue` whole; the burn pair's `contract_state` rows observed on or before 2026-10-17, ruling R13:
363 live rows each on prod, daily rows sit at the end of their day, so the first row left is 2026-10-18T00:00Z), the
SOL and PUMP price refs, and an estimate of each line's RPC calls per backfilled day (the `fit` check). Each line is
backfilled in growing windows (ruling R24): `--backfill-days` 7, 14, 21, ... up to the line's span (the days from its
`started` to yesterday; the last step exact), one job per step, each waited for; the adapters skip stored days (plan
decision 3), so a step reads ~7 new days + yesterday and stores them when it ends. The timing
rules (backfill gate, RPC quiet windows, LEAD_MIN) are r4_check.py's, imported. Stdlib only.

    r6_check.py sql <name>                          print a named sql-ro query (days, purge_rows, purge_anomalies,
                                                    burn_left, sol_hours, pump_hole)
    r6_check.py window <env> <now-iso>              r4_check.py's: no start inside the backfill gate or an RPC quiet
                                                    window, nor LEAD_MIN minutes before one opens
    r6_check.py steps <now-iso> <m>                 print metric m's --backfill-days steps: 7 14 ... <its span>
    r6_check.py fit <env> <now-iso> <days> <m> <n>  metric m's step n (its missing days not in the previous step's
                                                    window, plus yesterday, x calls per day at R6_RATE calls/s, default
                                                    8) ends before the next closed window opens
    r6_check.py sol-missing <sol_hours> <now-iso>   SOL days 2026-10-16 -> yesterday with fewer than 24 chain hours
                                                    (exit 3: none)
    r6_check.py pump-hole <pump_hole>               PUMP's 2026-11-30T06:00Z hour still unpriced (exit 3: priced)
    r6_check.py prices <sol_hours> <pump_hole> <now-iso>
                                                    after the price jobs: 24 SOL hours on every day 2026-10-17 ->
                                                    yesterday, and the PUMP hour priced
    r6_check.py today <now-iso>                     print today's UTC day (the SOL job's --to)
    r6_check.py plan <days> <now-iso> <m>           revenue metric m's missing days, started -> yesterday (exit 3: none)
    r6_check.py burn-plan <days> <now-iso>          the burn pair's missing days 2026-11-29 -> yesterday (exit 3: none)
    r6_check.py backfill-days <now-iso> [<since>]   print --backfill-days: the days <since> (default 2026-10-17) ->
                                                    yesterday
    r6_check.py queued <out> <rc> <pump|prices>     print `<job id> <slot>` of the queued backfill job
    r6_check.py idle <jobs>                         no pump backfill job is queued or running (a `jobs` result)
    r6_check.py job <jobs> <id> [<label>]           exit 0 done (prints what it wrote), 3 not yet, 1 STOP
    r6_check.py verify <days> <now-iso>             exactly one active one-day row per metric per day, its started ->
                                                    yesterday (burn pair: 2026-10-17 ->), none outside; basis counts
    r6_check.py parts <rows> <keep-burn 0|1>        print the purge parts still to do (`llama`, `burn`; exit 3: none)
    r6_check.py purge-ready <rows> <anom> <expect> <parts...>
                                                    no open anomaly on a purged metric; each burn metric has exactly
                                                    <expect> live rows to purge
    r6_check.py purge-count <rows> <parts...>       print `<total> (<metric n>, ...)` for the prompt
    r6_check.py purge-dry <out> <rc> <rows> <part> <expect>
                                                    the dry run deletes exactly the sql-ro rows; burn: <expect> live
                                                    (not superseded) rows per metric
    r6_check.py same-purge <dry> <yes> <rc> <part>  --yes == the dry run; prints both counts, the export file, its sha256
    r6_check.py zero-purge <rows> <parts...>        no row of a purged part is left
    r6_check.py burn-left <burn_left>               the burn pair's first active row is 2026-10-18T00:00Z, none before

`<days>` is a `sql-ro days` result: one row per (metric_key, day) of the eight metrics' active rows covering 2026-10-17
or later, `day` = the UTC day the row covers (observed_at - 1 day: a daily flow row is stamped at the end of its day,
src/ingest/apiFlow.ts), `basis` = its coverage basis when the adapter sets one.
"""
import datetime
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import r4_check  # noqa: E402
from r4_check import Stop, day_range, instant, load, rows, span, yesterday  # noqa: E402

ASSET = "pump"
SINCE = "2026-10-17"  # assets/pump.yaml income_statement.history_start; the revenue backfill's --backfill-days start
# The revenue metrics in the order the runner backfills them (cheapest first) and each line's `started`
# (assets/pump.yaml income_statement.revenue): PumpSwap from its first whole claim day after valid_from
# 2026-11-25T21:10Z, the app fee from valid_from 2026-10-22T00:00Z (its first full day of regular sweeps, Q-E).
REVENUE = {
    "flow_usd.mayhem_fees": "2026-10-17",
    "flow_usd.terminal_fees": "2026-10-17",
    "flow_usd.pumpswap_fees_sol": "2026-11-26",
    "flow_usd.pumpswap_fees_usdc": "2026-11-26",
    "flow_usd.curve_fees": "2026-10-17",
    "flow_usd.app_fees": "2026-10-22",
}
BURN = ("flow_usd.buyback", "flow_tokens.buyback")
BURN_FROM = "2026-11-29"  # the burn refill's --backfill-days start (covers the 11-30 hole, spec M12)
FIRST_DAY = {**REVENUE, **{m: SINCE for m in BURN}}
METRICS = tuple(FIRST_DAY)
LLAMA = "flow_usd.llama_revenue"
UNTIL = "2026-10-17"  # data purge --until (ruling R13): observed_at < 2026-10-18T00:00Z
UNTIL_END = "2026-10-18T00:00:00Z"
FIRST_LEFT = "2026-10-18 00:00"  # the burn pair's first row after the purge (day 10-17, stamped at its end)
PART_METRICS = {"llama": (LLAMA,), "burn": BURN}
SOL_REF = "solana:mainnet/So11111111111111111111111111111111111111112"
PUMP_REF = "solana:mainnet/pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn"
SOL_FROM = "2026-10-16"  # prices.yaml SOL valid_from (plan decision 6)
PUMP_HOLE = "2026-11-30T06:00:00Z"
PUMP_FROM, PUMP_TO = "2026-11-30", "2026-12-01"
# RPC calls one backfilled day of each line costs (ledger R5, R16, R18, T6; rounded up): the `fit` estimate only.
CALLS_PER_DAY = {
    "flow_usd.mayhem_fees": 1100, "flow_usd.terminal_fees": 200, "flow_usd.pumpswap_fees_sol": 1000,
    "flow_usd.pumpswap_fees_usdc": 1200, "flow_usd.curve_fees": 3000, "flow_usd.app_fees": 4500,
}
DEFAULT_RATE = 8.0  # calls/s: the Solana reader's cap (global constraints)

ACTIVE = "superseded_by is null and status <> $$rejected$$"
_q = lambda ms: ", ".join(f"$${m}$$" for m in ms)
QUERIES = {
    # $$-quoted literals: the query travels inside single quotes over ssh (sql-ro takes one argument).
    "days": (f"select metric_key, to_char((observed_at - interval $$1 day$$) at time zone $$UTC$$, $$YYYY-MM-DD$$) as day, "
             f"count(*)::int as n, min(period_days)::float8 as pmin, max(period_days)::float8 as pmax, "
             f"coalesce(min(coverage->>$$basis$$), $$-$$) as basis from observations "
             f"where asset_id = $${ASSET}$$ and metric_key in ({_q(METRICS)}) and {ACTIVE} "
             f"and observed_at >= $${UNTIL_END}$$ group by 1, 2 order by 1, 2"),
    "purge_rows": (f"select metric_key, count(*)::int as n, count(superseded_by)::int as superseded, "
                   f"to_char(min(observed_at) at time zone $$UTC$$, $$YYYY-MM-DD HH24:MI$$) as first_at, "
                   f"to_char(max(observed_at) at time zone $$UTC$$, $$YYYY-MM-DD HH24:MI$$) as last_at from observations "
                   f"where asset_id = $${ASSET}$$ and (metric_key = $${LLAMA}$$ or (metric_key in ({_q(BURN)}) "
                   f"and source_type = $$contract_state$$ and observed_at < $${UNTIL_END}$$)) group by 1 order by 1"),
    "purge_anomalies": (f"select id, metric_key, kind, status from anomalies where asset_id = $${ASSET}$$ "
                        f"and metric_key in ({_q((LLAMA,) + BURN)}) and status = $$open$$ order by id"),
    "burn_left": (f"select metric_key, to_char(min(observed_at) at time zone $$UTC$$, $$YYYY-MM-DD HH24:MI$$) as first_at, "
                  f"count(*) filter (where observed_at < $${UNTIL_END}$$)::int as before from observations "
                  f"where asset_id = $${ASSET}$$ and metric_key in ({_q(BURN)}) group by 1 order by 1"),
    "sol_hours": (f"select to_char(ts at time zone $$UTC$$, $$YYYY-MM-DD$$) as day, count(distinct ts)::int as n from prices "
                  f"where token_ref = $${SOL_REF}$$ and source <> $$coingecko$$ and ts >= $${SOL_FROM}T00:00:00Z$$ "
                  f"and date_trunc($$hour$$, ts) = ts group by 1 order by 1"),
    "pump_hole": (f"select count(*)::int as n from prices where token_ref = $${PUMP_REF}$$ and ts = $${PUMP_HOLE}$$ "
                  f"and source <> $$coingecko$$"),
}


def backfill_days(now, since=SINCE):
    """Days `since` .. yesterday (UTC), both counted: what `--backfill-days` asks for (the adapters' closed-day window)."""
    return (now.date() - datetime.date.fromisoformat(since)).days


STEP_DAYS = 7  # ruling R24: one job per ~7 new days (<~1.5 h even for the app fee), so each stores its days and ends


def steps(now, m):
    """Metric m's --backfill-days steps (ruling R24): 7, 14, 21, ... up to its span (started .. yesterday), the last exact."""
    span = backfill_days(now, REVENUE[revenue_metric(m)])
    if not 1 <= span <= 400:
        raise Stop(f"{m}: span {span} day(s) outside 1..400 (BACKFILL_MAX_DAYS)")
    return list(range(STEP_DAYS, span, STEP_DAYS)) + [span]


def step_window(now, m, n):
    """The closed days an explicit `--backfill-days n` covers for m: the last n days to yesterday, none before started."""
    y = yesterday(now)
    first = (datetime.date.fromisoformat(y) - datetime.timedelta(days=n - 1)).isoformat()
    return day_range(max(first, REVENUE[m]), y)


# ---- prices --------------------------------------------------------------------------------------------------------

def sol_days(path):
    out = {}
    for r in rows(path):
        out[r["day"]] = int(r.get("n", 0))
    return out


def sol_short(path, now, first):
    have = sol_days(path)
    return [(d, have.get(d, 0)) for d in day_range(first, yesterday(now)) if have.get(d, 0) < 24]


def c_sol_missing(path, now_text):
    short = sol_short(path, instant(now_text), SOL_FROM)
    if not short:
        print(f"sol prices ok (24 chain hours on every day {SOL_FROM}..{yesterday(instant(now_text))}: no prices job needed)")
        return 3
    print(f"sol prices: {len(short)} day(s) short of 24 chain hours: " + ", ".join(f"{d} {n}" for d, n in short[:10])
          + (" ..." if len(short) > 10 else "") + f"; queue backfill-prices {SOL_FROM}..today")
    return 0


def hole_count(path):
    rs = rows(path)
    if len(rs) != 1:
        raise Stop(f"{path}: expected one count row")
    return int(rs[0].get("n", 0))


def c_pump_hole(path):
    if hole_count(path) > 0:
        print(f"pump hole ok ({PUMP_HOLE} already priced: no prices job needed)")
        return 3
    print(f"pump hole: {PUMP_HOLE} has no chain price; queue backfill-prices {PUMP_FROM}..{PUMP_TO}")
    return 0


def c_prices(sol_path, hole_path, now_text):
    now = instant(now_text)
    short = sol_short(sol_path, now, SINCE)
    if short:
        raise Stop(f"SOL days short of 24 chain hours after the prices job: " + ", ".join(f"{d} {n}" for d, n in short[:10])
                   + " (the pump adapters skip an unpriced day: see `logs` for the price writer's errors, rerun the job)")
    if hole_count(hole_path) == 0:
        raise Stop(f"PUMP {PUMP_HOLE} still unpriced after backfill-prices {PUMP_FROM}..{PUMP_TO} (read_budget_spent again? "
                   "the R6 budget fix is MAX_PRIMARY_TX 32: check `logs` and the env's release)")
    first = sol_days(sol_path).get(SOL_FROM, 0)
    print(f"prices ok (SOL 24 chain hours on every day {SINCE}..{yesterday(now)}, {SOL_FROM} {first}; PUMP {PUMP_HOLE} priced)")


def c_today(now_text):
    print(instant(now_text).date().isoformat())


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


def missing(path, now, m, first=None):
    have = stored(path)[m]
    return [d for d in day_range(first or FIRST_DAY[m], yesterday(now)) if d not in have]


def revenue_metric(m):
    if m not in REVENUE:
        raise Stop(f"{m} is not one of the R6 revenue metrics ({', '.join(REVENUE)})")
    return m


def c_plan(days, now_text, m):
    now = instant(now_text)
    miss = missing(days, now, revenue_metric(m))
    st = steps(now, m)
    if not miss:
        print(f"plan ok ({m}: nothing missing {REVENUE[m]}..{yesterday(now)}, no job)")
        return 3
    print(f"plan ok ({m}: missing {span(miss)}; --backfill-days {' '.join(map(str, st))} ({REVENUE[m]}..{yesterday(now)}, "
          "one job per ~7-day step, ruling R24; stored days are skipped)")
    return 0


def c_steps(now_text, m):
    print(" ".join(map(str, steps(instant(now_text), m))))


def c_burn_plan(days, now_text):
    now = instant(now_text)
    miss = {m: missing(days, now, m, BURN_FROM) for m in BURN}
    if not any(miss.values()):
        print(f"burn plan ok (nothing missing {BURN_FROM}..{yesterday(now)}, no job)")
        return 3
    print(f"burn plan ok (" + "; ".join(f"{m} missing {span(miss[m])}" for m in BURN if miss[m])
          + f"; --backfill-days {backfill_days(now, BURN_FROM)} = {BURN_FROM}..{yesterday(now)})")
    return 0


def c_fit(env, now_text, days, m, n):
    """Step n's estimated run must end before the next closed window opens: a job started late would hold the daemon's
    one worker into the nightly (no job is pre-empted). The step reads the days of its window that are not in the
    previous step's window and are not stored (the previous steps stored theirs), plus yesterday (always re-read)."""
    now = instant(now_text)
    st = steps(now, m)
    if not n.isdigit() or int(n) not in st:
        raise Stop(f"--backfill-days {n} is not a step of {m} ({', '.join(map(str, st))})")
    n = int(n)
    prev = max([k for k in st if k < n], default=0)
    new = set(step_window(now, m, n)) - (set(step_window(now, m, prev)) if prev else set())
    miss = sorted((new & set(missing(days, now, m))) | {yesterday(now)})
    try:
        rate = float(os.environ.get("R6_RATE", DEFAULT_RATE))
    except ValueError:
        raise Stop(f"R6_RATE {os.environ.get('R6_RATE')!r} is not a number (calls/s)")
    if rate <= 0:
        raise Stop("R6_RATE must be > 0")
    secs = len(miss) * CALLS_PER_DAY[m] / rate
    end = now + datetime.timedelta(seconds=secs)
    hours = f"~{secs / 3600:.1f} h"
    fmt = lambda t: f"{t:%Y-%m-%d %H:%M} UTC"
    for name, s, e in sorted(r4_check.closed_windows(env, now), key=lambda w: w[1]):
        if now < s < end:
            raise Stop(f"{m} --backfill-days {n}: {len(miss)} day(s) x ~{CALLS_PER_DAY[m]} calls at {rate:g}/s = {hours}, past "
                       f"the {name} from {fmt(s)}: rerun this script after {fmt(e)} (the steps done are stored: the rerun "
                       "queues them again from 7 days and they page signatures only)")
    print(f"fit ok ({m} --backfill-days {n}: {len(miss)} day(s) x ~{CALLS_PER_DAY[m]} calls at {rate:g}/s = {hours}, "
          f"ends ~{fmt(end)})")


def c_backfill_days(now_text, since=SINCE):
    print(backfill_days(instant(now_text), since))


def c_queued(out, rc, what):
    if what not in ("pump", "prices"):
        raise Stop(f"queued: pump or prices, not {what!r}")
    r = load(out)
    if int(rc) != 0 or not isinstance(r, dict) or "error" in r:
        hint = ""
        if isinstance(r, dict) and isinstance(r.get("error"), dict) and r["error"].get("code") == "invalid_backfill_params":
            hint = (": the env does not configure the R6 metrics or the SOL ref, so it is not on the R6 release yet (deploy first)")
        raise Stop(f"job run-now backfill{'-prices' if what == 'prices' else ''} exit {rc}: {json.dumps(r)[:300]}{hint}")
    want = ASSET if what == "pump" else None
    if r.get("kind") != "backfill" or r.get("assetId") != want or not isinstance(r.get("id"), int) or not r.get("slot"):
        raise Stop(f"job run-now printed no {'pump ' if want else 'prices '}backfill job: {json.dumps(r)[:300]}")
    print(f"{r['id']} {r['slot']}")


def c_idle(jobs):
    """The duplicate guard: no pump backfill job queued or running (a rerun after an ssh drop mid-wait would otherwise
    queue a second job behind the first)."""
    js = load(jobs)
    if not isinstance(js, list):
        raise Stop(f"{jobs}: not a job list")
    for j in js:
        if j.get("kind") == "backfill" and j.get("assetId") == ASSET and j.get("status") in ("queued", "running"):
            raise Stop(f"{ASSET} backfill job {j.get('id')} is already {j['status']} (slot {j.get('slot')}): wait for it to "
                       "end (`jobs`, `logs`), then rerun this script (stored days are skipped)")
    print(f"no {ASSET} backfill job queued or running")


def c_job(jobs, job_id, label=None):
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
        what = f"backfill job {job_id} ({label})" if label else f"backfill job {job_id}"
        raise Stop(f"{what} {st}: {j.get('lastError')} (this step stored none of its days; the completed steps are stored: "
                   "fix the cause, then rerun this script, which queues the line again from 7 days)")
    res = j.get("result") if isinstance(j.get("result"), dict) else {}
    if "written" in res or "fetchLines" in res:
        written = res.get("written") or {}
        print(f"job {job_id} done (written: " + (", ".join(f"{k} {v}" for k, v in sorted(written.items())) or "none") + ")")
        for x in res.get("fetchLines") or []:
            print(f"  {x}")
    else:
        print(f"job {job_id} done ({json.dumps(res)[:300]})")
    return 0


def c_verify(days, now_text):
    now = instant(now_text)
    st = stored(days)
    y = yesterday(now)
    bad = []
    for m in METRICS:
        have, w = st[m], day_range(FIRST_DAY[m], y)
        miss = [d for d in w if d not in have]
        extra = sorted(d for d in have if d not in w)
        dup = sorted(d for d, x in have.items() if x[0] != 1)
        period = sorted(d for d, x in have.items() if x[1] != 1 or x[2] != 1)
        if miss:
            bad.append(f"{m} missing {span(miss)}")
        if extra:
            bad.append(f"{m} rows outside {FIRST_DAY[m]}..{y}: {span(extra)}")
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
        print(f"  {m} {FIRST_DAY[m]}..{y}: {len(st[m])} days; basis " + ", ".join(f"{k} {v}" for k, v in sorted(basis.items())))
    print(f"verify ok (8 metrics, exactly one active one-day row per day from each line's started to {y}; "
          f"flow_usd.buyback has 2026-11-30)")


# ---- the purge -----------------------------------------------------------------------------------------------------

def purge_rows(path):
    """{metric: {"n", "superseded", "first_at", "last_at"}} over the purge targets (absent: none left)."""
    out = {}
    for r in rows(path):
        m = r.get("metric_key")
        if m not in (LLAMA,) + BURN:
            raise Stop(f"{path}: row of unexpected metric {m!r}")
        out[m] = {"n": int(r.get("n", 0)), "superseded": int(r.get("superseded", 0)), "first_at": r.get("first_at"),
                  "last_at": r.get("last_at")}
    return out


def part_list(parts):
    for p in parts:
        if p not in PART_METRICS:
            raise Stop(f"unknown purge part {p!r} (llama, burn)")
    return [m for p in parts for m in PART_METRICS[p]]


def c_parts(path, keep):
    by = purge_rows(path)
    todo = []
    if by.get(LLAMA, {}).get("n", 0) > 0:
        todo.append("llama")
    else:
        print(f"  {LLAMA}: no row left (already purged)", file=sys.stderr)
    if keep == "1":
        print(f"  {', '.join(BURN)}: kept (--keep-burn-history)", file=sys.stderr)
    elif any(by.get(m, {}).get("n", 0) > 0 for m in BURN):
        todo.append("burn")
    else:
        print(f"  {', '.join(BURN)}: no contract_state row observed before {UNTIL_END} (already purged)", file=sys.stderr)
    if not todo:
        return 3
    print(" ".join(todo))
    return 0


def text(by, ms):
    return ", ".join(f"{m} {by.get(m, {}).get('n', 0)}" for m in ms)


def c_purge_ready(path, anomalies, expect, *parts):
    ms = part_list(parts)
    by = purge_rows(path)
    open_ = [a for a in rows(anomalies) if a.get("metric_key") in ms]
    if open_:
        raise Stop(f"{len(open_)} open anomal{'y' if len(open_) == 1 else 'ies'} on the purged metrics ("
                   + ", ".join(f"#{a.get('id')} {a.get('metric_key')} {a.get('kind')}" for a in open_)
                   + "): the purge refuses them (purge_open_anomaly); resolve each on Mike's go (`resolve <id> \"<why>\"`), "
                   "then rerun (the backfills are already done: nothing is queued again)")
    if "burn" in parts:
        for m in BURN:
            x = by.get(m, {"n": 0, "superseded": 0})
            live = x["n"] - x["superseded"]
            if live != int(expect):
                raise Stop(f"{m} has {live} live contract_state rows observed on or before {UNTIL} ({x['n']} with "
                           f"{x['superseded']} superseded, {x.get('first_at')}..{x.get('last_at')}), expected {expect} "
                           "(ruling R13; re-pin with --expect-purge after reading prod)")
    for m in ms:
        x = by.get(m, {})
        print(f"  {m}: {x.get('n', 0)} rows ({x.get('superseded', 0)} superseded) {x.get('first_at')}..{x.get('last_at')}")
    print(f"purge rows ok ({sum(by.get(m, {}).get('n', 0) for m in ms)} {ASSET} rows to purge: {text(by, ms)}; "
          "0 open anomalies)")


def c_purge_count(path, *parts):
    ms = part_list(parts)
    by = purge_rows(path)
    print(f"{sum(by.get(m, {}).get('n', 0) for m in ms)} ({text(by, ms)})")


def per_metric(r, what, ms):
    if not isinstance(r, dict):
        raise Stop(f"{what}: not a purge result")
    if "error" in r:
        e = r["error"]
        code = e.get("code") if isinstance(e, dict) else e
        hint = {
            "purge_configured_metric": ": the env still configures flow_usd.llama_revenue, so it is not on the R6 release yet (deploy first)",
            "purge_live_source": ": the env's purge has no --until (not on the R6 release yet: deploy first)",
            "purge_open_anomaly": ": resolve the anomaly on Mike's go, then rerun",
        }.get(code, "")
        raise Stop(f"{what} refused: {json.dumps(e)[:300]}{hint}")
    pm = r.get("perMetric")
    if not isinstance(pm, list) or len(pm) != len(ms) or sorted(str(x.get("metric")) for x in pm if isinstance(x, dict)) != sorted(ms):
        raise Stop(f"{what}: perMetric is not exactly {list(ms)}: {json.dumps(pm)[:300]}")
    return {x["metric"]: x for x in pm}


def c_purge_dry(out, rc, rows_path, part, expect):
    ms = part_list([part])
    r = load(out)
    pm = per_metric(r, f"purge dry run ({part})", ms)
    if int(rc) != 0:
        raise Stop(f"purge dry run ({part}) exit {rc}")
    if r.get("applied") is not False:
        raise Stop("purge dry run reports applied (it must not write)")
    by = purge_rows(rows_path)
    for m in ms:
        x = pm[m]
        if part == "llama" and x.get("configured") is not False:
            raise Stop(f"{m} is still configured on this env (deploy the R6 release first)")
        if part == "burn" and x.get("configured") is not True:
            raise Stop(f"{m} is not configured on this env (the burn pair must stay configured)")
        if int(x.get("observations", -1)) != by.get(m, {}).get("n", 0):
            raise Stop(f"purge dry run would delete {x.get('observations')} {m} rows, sql-ro counted {by.get(m, {}).get('n', 0)}")
        if part == "burn":
            live = int(x["observations"]) - int(x.get("superseded", 0))
            if live != int(expect):
                raise Stop(f"purge dry run would delete {live} live {m} rows, expected {expect} (ruling R13)")
            if x.get("lastDay") is not None and x["lastDay"] > UNTIL:
                raise Stop(f"purge dry run reaches {x['lastDay']}, past --until {UNTIL}")
        print(f"  {m}: observations {x['observations']} superseded {x.get('superseded')} days {x.get('firstDay')}..{x.get('lastDay')} "
              f"valueSum {x.get('valueSum')} fetchCursors {x.get('fetchCursors')} latestLevels {x.get('latestLevels')} "
              f"watchState {x.get('watchState')}")
    print(f"purge dry ok ({part}: " + ", ".join(f"{m} {pm[m]['observations']}" for m in ms) + ")")


def c_same_purge(dry, yes, rc, part):
    ms = part_list([part])
    d = per_metric(load(dry), f"purge dry run ({part})", ms)
    y_full = load(yes)
    y = per_metric(y_full, f"purge --yes ({part})", ms)
    if int(rc) != 0:
        raise Stop(f"purge --yes ({part}) exit {rc}")
    if y_full.get("applied") is not True:
        raise Stop(f"purge --yes ({part}) did not apply")
    keys = ("observations", "superseded", "firstDay", "lastDay", "fetchCursors", "latestLevels", "watchState")
    diff = [f"{m} {k} {d[m].get(k)} -> {y[m].get(k)}" for m in ms for k in keys if d[m].get(k) != y[m].get(k)]
    if diff:
        raise Stop(f"purge --yes ({part}) != dry run: " + ", ".join(diff))
    if not y_full.get("exportFile") or not y_full.get("exportSha256"):
        raise Stop(f"purge --yes ({part}) printed no exportFile / exportSha256")
    txt = lambda pm: ", ".join(f"{m} {pm[m]['observations']}" for m in ms)
    print(f"purge counts ({part}): dry run {txt(d)}; --yes {txt(y)}")
    print(f"purge ok ({part}: {sum(int(y[m]['observations']) for m in ms)} rows deleted, == the dry run) "
          f"export {y_full['exportFile']} sha256 {y_full['exportSha256']}")


def c_zero_purge(path, *parts):
    ms = part_list(parts)
    by = {m: x["n"] for m, x in purge_rows(path).items() if m in ms and x["n"]}
    if by:
        raise Stop(f"{ASSET} rows left after the purge: " + ", ".join(f"{m} {n}" for m, n in by.items()))
    print(f"zero purge ok (0 {ASSET} rows of {', '.join(ms)} in the purged range)")


def c_burn_left(path):
    by = {str(r.get("metric_key")): r for r in rows(path)}
    bad = []
    for m in BURN:
        r = by.get(m)
        if r is None:
            bad.append(f"{m} has no row at all")
            continue
        if int(r.get("before", 0)) != 0:
            bad.append(f"{m} still has {r['before']} row(s) observed before {UNTIL_END} (another source type?)")
        if r.get("first_at") != FIRST_LEFT:
            bad.append(f"{m} first row {r.get('first_at')}, expected {FIRST_LEFT} (day 2026-10-17)")
    if bad:
        raise Stop("; ".join(bad))
    print(f"burn left ok ({', '.join(BURN)}: first row {FIRST_LEFT}Z, none before)")


def c_sql(name):
    if name not in QUERIES:
        raise Stop(f"no query {name}")
    print(QUERIES[name])


CMDS = {
    "sql": (c_sql, 1, 1), "window": (r4_check.c_window, 2, 2), "fit": (c_fit, 5, 5), "sol-missing": (c_sol_missing, 2, 2),
    "pump-hole": (c_pump_hole, 1, 1), "prices": (c_prices, 3, 3), "today": (c_today, 1, 1), "plan": (c_plan, 3, 3),
    "burn-plan": (c_burn_plan, 2, 2), "backfill-days": (c_backfill_days, 1, 2), "queued": (c_queued, 3, 3),
    "job": (c_job, 2, 3), "idle": (c_idle, 1, 1), "steps": (c_steps, 2, 2), "verify": (c_verify, 2, 2), "parts": (c_parts, 2, 2), "purge-ready": (c_purge_ready, 4, 5),
    "purge-count": (c_purge_count, 2, 3), "purge-dry": (c_purge_dry, 5, 5), "same-purge": (c_same_purge, 4, 4),
    "zero-purge": (c_zero_purge, 2, 3), "burn-left": (c_burn_left, 1, 1),
}


def main(argv):
    if len(argv) < 1 or argv[0] not in CMDS:
        print(__doc__, file=sys.stderr)
        return 2
    fn, lo, hi = CMDS[argv[0]]
    if not lo <= len(argv) - 1 <= hi:
        print(f"r6_check.py {argv[0]}: wrong number of arguments", file=sys.stderr)
        return 2
    try:
        rc = fn(*argv[1:])
    except Stop as e:
        print(f"STOP: {e}")
        return 1
    return rc or 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
