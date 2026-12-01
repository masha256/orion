#!/usr/bin/python3
r"""DEV-ONLY acceptance report of Phase 3 R5 (spec section 7.3): HYPE's first-party revenue against DefiLlama's holders
revenue, per UTC day and per window, from three SAVED files. It never fetches anything and nothing in Orion runs it:
DefiLlama is a dev-time reference only (Phase 3: no live DefiLlama / CoinGecko in src/). Stdlib only.

    r5_acceptance.py <report json> <dl-devref json> <rows json> [--window FROM..TO ...] [--json]
    r5_acceptance.py --print-sql      the sql-ro query whose saved result is an accepted <rows json>

Per day d from 2026-09-29 (history_start) to D (the report's `day`):
- trading(d)  = flow_usd.af_fee_inflow(d) / 0.99 (the income statement's `trading` line: inflow is the fund's 99%);
- burned(d)   = flow_usd.hype_burned(d) (the `burned_fees` line; from 2026-10-03, its first day; a day without a row
  counts 0 and is noted);
- reserve(d)  = the reserve accrual: the report's `reserve_yield` windowSum / its daysMeasured (the payments are
  monthly, so the report's mean daily rate stands in for every day);
- orion(d)    = trading + burned + reserve, against DefiLlama's holders revenue dl(d): gap = orion / dl - 1;
- fee buys vs inflow: direct = af_fee_inflow / af_fee_buys - 1 (the HYPE reaching the fund without a fill, measured
  +5.2% at scoping; 0 on `fills_only` days, where inflow = fee buys).
Windows: the report window (its `window.since` .. D), consecutive 7-day blocks back from D (the two_path window), and
every --window FROM..TO: the sums of the above, the gap over the days DefiLlama has, the direct share over the days
both fee buys and inflow have, and (report window only) the report's own windowSum per line beside the rows' sums.

It REPORTS the DefiLlama gap and never fails on it (spec 7.3: the ~14% M7 gap is reconciled in the proof, not tuned
to). Exit 1 only when af_fee_inflow (the critical metric) misses a day of 2026-09-29..D (no row, or a null value);
0 otherwise; 2 on bad input.

<report json>: `orion report yield hype` as orion-remote prints it (the report object: `asset` hype, `day`,
`incomeStatement.window.since`, `incomeStatement.revenue.lines[]` with ids trading, burned_fees, reserve_yield, each
with `windowSum` and `daysMeasured`).
<dl-devref json>: a saved dev-only DefiLlama `summary/fees/hyperliquid?dataType=dailyHoldersRevenue` reply:
`{"totalDataChart": [[unix seconds, usd], ...]}` (or the bare list); each stamp is 00:00 UTC of the day it covers.
<rows json>: the three metrics' active one-day rows, exported over sql-ro with --print-sql. Shape: a list
`[{metric_key, day, value, coverage}]`, or sql-ro's `{"rows": [...]}` wrapper around it, where `metric_key` is
flow_usd.af_fee_buys / flow_usd.af_fee_inflow / flow_usd.hype_burned (other keys are ignored), `day` the UTC day the
row covers (YYYY-MM-DD: observed_at - 1 day), `value` the stored USD value (number, or null), `coverage` the row's
coverage JSON (an object such as {"basis": "measured"}, its JSON text, or null). One row per (metric_key, day).
"""
import argparse
import datetime
import json
import sys

FIRST = "2026-09-29"
BURN_FIRST = "2026-10-03"
SHARE = 0.99
BUYS, INFLOW, BURNED = "flow_usd.af_fee_buys", "flow_usd.af_fee_inflow", "flow_usd.hype_burned"
METRICS = (BUYS, INFLOW, BURNED)
LINES = ("trading", "burned_fees", "reserve_yield")
SQL = ("select metric_key, to_char((observed_at - interval $$1 day$$) at time zone $$UTC$$, $$YYYY-MM-DD$$) as day, "
       "value, coverage from observations where asset_id = $$hype$$ and metric_key in ("
       + ", ".join(f"$${m}$$" for m in METRICS)
       + ") and period_days = 1 and superseded_by is null and status <> $$rejected$$ order by 1, 2")


class Bad(Exception):
    pass


def day_add(d, n):
    return (datetime.date.fromisoformat(d) + datetime.timedelta(days=n)).isoformat()


def is_day(s):
    try:
        datetime.date.fromisoformat(s)
        return isinstance(s, str) and len(s) == 10
    except (TypeError, ValueError):
        return False


def day_range(a, b):
    out, d = [], a
    while d <= b:
        out.append(d)
        d = day_add(d, 1)
    return out


def number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def parse_report(doc, where):
    """{day, since, windowDays, lines: {id: line}} of an `orion report yield hype` JSON."""
    if not isinstance(doc, dict) or doc.get("asset") != "hype":
        raise Bad(f"{where}: not a hype report (`orion report yield hype` JSON with \"asset\": \"hype\")")
    st = doc.get("incomeStatement")
    if not isinstance(st, dict) or not isinstance((st.get("revenue") or {}).get("lines"), list):
        raise Bad(f"{where}: no incomeStatement.revenue.lines (an income statement v2 report)")
    day = doc.get("day", st.get("day"))
    if not is_day(day):
        raise Bad(f"{where}: bad report day {day!r}")
    lines = {x.get("id"): x for x in st["revenue"]["lines"] if isinstance(x, dict)}
    for i in LINES:
        if i not in lines:
            raise Bad(f"{where}: no revenue line {i}")
        if not number(lines[i].get("windowSum")):
            raise Bad(f"{where}: revenue line {i} has no numeric windowSum")
    since = (st.get("window") or {}).get("since")
    if since is not None and not is_day(since):
        raise Bad(f"{where}: bad window.since {since!r}")
    wd = doc.get("windowDays", st.get("windowDays"))
    return {"day": day, "since": since, "windowDays": wd if isinstance(wd, int) else 91,
            "lines": {i: lines[i] for i in LINES}}


def dl_days(doc, where):
    """{covered day: usd}: each chart row is stamped 00:00 UTC of the day it covers."""
    pairs = doc.get("totalDataChart") if isinstance(doc, dict) and "totalDataChart" in doc else doc
    if not isinstance(pairs, list):
        raise Bad(f"{where}: not a DefiLlama chart ({{totalDataChart: [[ts, usd], ...]}} or the bare list)")
    out = {}
    for p in pairs:
        if not (isinstance(p, list) and len(p) == 2 and number(p[0])):
            raise Bad(f"{where}: a chart row is not [unix seconds, usd] ({json.dumps(p)[:80]})")
        t = datetime.datetime.fromtimestamp(p[0], datetime.timezone.utc)
        if (t.hour, t.minute, t.second) != (0, 0, 0):
            raise Bad(f"{where}: chart row {p[0]} is not at 00:00 UTC")
        if not number(p[1]):
            raise Bad(f"{where}: chart row {p[0]}: value {p[1]!r} is not a number")
        d = t.date().isoformat()
        if d in out:
            raise Bad(f"{where}: two chart rows for {d}")
        out[d] = float(p[1])
    return out


def rows_days(doc, where):
    """{metric: {day: {"value": float | None, "basis": str | None}}} for the three METRICS."""
    items = doc.get("rows") if isinstance(doc, dict) and isinstance(doc.get("rows"), list) else doc
    if not isinstance(items, list):
        raise Bad(f"{where}: not a rows export ([{{metric_key, day, value, coverage}}] or sql-ro's {{\"rows\": [...]}})")
    out = {m: {} for m in METRICS}
    for r in items:
        if not isinstance(r, dict) or "metric_key" not in r or "day" not in r or "value" not in r:
            raise Bad(f"{where}: a row is not {{metric_key, day, value, coverage}} ({json.dumps(r)[:120]})")
        m = r["metric_key"]
        if m not in out:
            continue
        d, v = r["day"], r["value"]
        if not is_day(d):
            raise Bad(f"{where}: {m}: bad day {d!r}")
        if v is not None and not number(v):
            raise Bad(f"{where}: {m} {d}: value {v!r} is not a number")
        if d in out[m]:
            raise Bad(f"{where}: two rows of {m} for {d} (export active rows only: --print-sql)")
        cov = r.get("coverage")
        if isinstance(cov, str):
            try:
                cov = json.loads(cov)
            except ValueError:
                raise Bad(f"{where}: {m} {d}: coverage is not JSON ({cov[:80]!r})")
        basis = cov.get("basis") if isinstance(cov, dict) else None
        out[m][d] = {"value": None if v is None else float(v), "basis": basis}
    return out


def windows_for(rep, extra):
    D = rep["day"]
    start = rep["since"] or day_add(D, -(rep["windowDays"] - 1))
    start = max(start, FIRST, day_add(D, -(rep["windowDays"] - 1)))
    ws = [("report window", start, D)]
    k = 0
    while day_add(D, -7 * k) >= FIRST:
        end = day_add(D, -7 * k)
        ws.append(("7d to D" if k == 0 else f"7d to D-{7 * k}", max(day_add(end, -6), FIRST), end))
        k += 1
    ws += [("window", a, b) for a, b in extra]
    out, seen = [], set()
    for name, a, b in ws:
        if (a, b) not in seen:
            seen.add((a, b))
            out.append((name, a, b))
    return out


def compare(rep, dl, rows, extra=()):
    D = rep["day"]
    if D < FIRST:
        raise Bad(f"report day {D} is before {FIRST}")
    res = rep["lines"]["reserve_yield"]
    dm = res.get("daysMeasured")
    rate = res["windowSum"] / dm if isinstance(dm, (int, float)) and dm > 0 else 0.0
    days, missing = [], []
    for d in day_range(FIRST, D):
        b, i, u = (rows[m].get(d) for m in METRICS)
        buys = b["value"] if b else None
        inflow = i["value"] if i else None
        burned = u["value"] if u else None
        notes = []
        if inflow is None:
            missing.append(d)
            notes.append("no af_fee_inflow row" if i is None else "af_fee_inflow null")
        if buys is None:
            notes.append("no af_fee_buys row")
        if burned is None and d >= BURN_FIRST:
            notes.append("no hype_burned row")
        trading = None if inflow is None else inflow / SHARE
        orion = None if trading is None else trading + (burned or 0.0) + rate
        ref = dl.get(d)
        if ref is None:
            notes.append("no DefiLlama row")
        gap = orion / ref - 1 if orion is not None and ref else None
        direct = inflow / buys - 1 if inflow is not None and buys else None
        days.append({"day": d, "basis": i["basis"] if i else None, "feeBuys": buys, "inflow": inflow, "direct": direct,
                     "trading": trading, "burned": burned, "reserve": rate, "orion": orion, "dl": ref, "gap": gap,
                     "note": "; ".join(notes)})
    by = {x["day"]: x for x in days}
    wins = []
    for name, a, b in windows_for(rep, extra):
        xs = [by[d] for d in day_range(max(a, FIRST), min(b, D)) if d in by]
        have = [x for x in xs if x["orion"] is not None]
        on_dl = [x for x in have if x["dl"] is not None]
        pair = [x for x in xs if x["inflow"] is not None and x["feeBuys"] is not None]
        fb, fi = sum(x["feeBuys"] for x in pair), sum(x["inflow"] for x in pair)
        o_dl, s_dl = sum(x["orion"] for x in on_dl), sum(x["dl"] for x in on_dl)
        w = {"name": name, "from": a, "to": b, "days": len(day_range(a, b)), "inflowDays": len(have), "dlDays": len(on_dl),
             "trading": sum(x["trading"] for x in have), "burned": sum(x["burned"] or 0.0 for x in have),
             "reserve": rate * len(have), "orion": sum(x["orion"] for x in have), "orionOnDlDays": o_dl, "dl": s_dl,
             "gap": o_dl / s_dl - 1 if s_dl else None, "feeBuys": fb, "inflow": fi, "direct": fi / fb - 1 if fb else None,
             "report": None}
        if name == "report window":
            w["report"] = {i: rep["lines"][i]["windowSum"] for i in LINES}
        wins.append(w)
    return {"from": FIRST, "to": D, "reserveRate": rate, "reserveWindowSum": res["windowSum"], "reserveDaysMeasured": dm,
            "days": days, "windows": wins, "inflowMissing": missing}


def money(v):
    return "-" if v is None else f"{v:,.0f}"


def pct(v):
    return "-" if v is None else f"{v:+.2%}"


def main(argv):
    ap = argparse.ArgumentParser(description="DEV-ONLY: HYPE first-party revenue vs DefiLlama holders revenue (saved files)")
    ap.add_argument("report", nargs="?")
    ap.add_argument("defillama", nargs="?")
    ap.add_argument("rows", nargs="?")
    ap.add_argument("--window", action="append", default=[], help="FROM..TO (UTC days), repeatable")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--print-sql", action="store_true")
    a = ap.parse_args(argv)
    if a.print_sql:
        print(SQL)
        return 0
    if not a.report or not a.defillama or not a.rows:
        ap.print_usage(sys.stderr)
        return 2
    try:
        extra = []
        for w in a.window:
            lo, _, hi = w.partition("..")
            if not (is_day(lo) and is_day(hi) and lo <= hi):
                raise Bad(f"--window {w!r} is not FROM..TO (two YYYY-MM-DD, FROM <= TO)")
            extra.append((lo, hi))
        docs = []
        for p in (a.report, a.defillama, a.rows):
            try:
                with open(p) as f:
                    docs.append(json.load(f))
            except (OSError, ValueError) as e:
                raise Bad(f"{p}: not readable JSON ({e})")
        r = compare(parse_report(docs[0], a.report), dl_days(docs[1], a.defillama), rows_days(docs[2], a.rows), extra)
    except Bad as e:
        print(f"BAD INPUT: {e}", file=sys.stderr)
        return 2
    if a.json:
        print(json.dumps(r, indent=1))
    else:
        print(f"DEV-ONLY R5 acceptance: trading (af_fee_inflow / {SHARE}) + burned_fees (hype_burned) + reserve accrual vs "
              f"DefiLlama holders revenue (DEV-REF), {r['from']}..{r['to']}; the gap is reported, never failed")
        print(f"reserve accrual {money(r['reserveRate'])}/day (the report's reserve_yield windowSum "
              f"{money(r['reserveWindowSum'])} / daysMeasured {r['reserveDaysMeasured']})")
        print(f"{'day':10}  {'basis':10}  {'fee_buys':>11}  {'inflow':>11}  {'direct':>7}  {'trading':>11}  {'burned':>10}  "
              f"{'reserve':>9}  {'orion':>11}  {'defillama':>11}  {'gap':>8}  note")
        for x in r["days"]:
            print(f"{x['day']:10}  {x['basis'] or '-':10}  {money(x['feeBuys']):>11}  {money(x['inflow']):>11}  {pct(x['direct']):>7}  "
                  f"{money(x['trading']):>11}  {money(x['burned']):>10}  {money(x['reserve']):>9}  {money(x['orion']):>11}  "
                  f"{money(x['dl']):>11}  {pct(x['gap']):>8}  {x['note']}".rstrip())
        print()
        print(f"{'window':14}  {'from..to':22}  {'days':>4}  {'trading':>12}  {'burned':>11}  {'reserve':>11}  {'orion':>12}  "
              f"{'dl days':>7}  {'orion/dl days':>13}  {'defillama':>12}  {'gap':>8}  {'fee_buys':>12}  {'inflow':>12}  direct")
        for w in r["windows"]:
            print(f"{w['name']:14}  {w['from'] + '..' + w['to']:22}  {w['days']:>4}  {money(w['trading']):>12}  {money(w['burned']):>11}  "
                  f"{money(w['reserve']):>11}  {money(w['orion']):>12}  {w['dlDays']:>7}  {money(w['orionOnDlDays']):>13}  "
                  f"{money(w['dl']):>12}  {pct(w['gap']):>8}  {money(w['feeBuys']):>12}  {money(w['inflow']):>12}  {pct(w['direct'])}")
            if w["report"]:
                rp = w["report"]
                print(f"{'':14}  the report's own windowSum: trading {money(rp['trading'])} (rows {pct(w['trading'] / rp['trading'] - 1 if rp['trading'] else None)}), "
                      f"burned_fees {money(rp['burned_fees'])} (rows {pct(w['burned'] / rp['burned_fees'] - 1 if rp['burned_fees'] else None)}), "
                      f"reserve_yield {money(rp['reserve_yield'])}")
        n = len(day_range(r["from"], r["to"]))
        if r["inflowMissing"]:
            print(f"FAIL: af_fee_inflow misses {len(r['inflowMissing'])} day(s) of {r['from']}..{r['to']}: "
                  + ", ".join(r["inflowMissing"]))
        else:
            print(f"PASS: af_fee_inflow has every day {r['from']}..{r['to']} ({n}); the DefiLlama gap above is reported, not judged")
    return 1 if r["inflowMissing"] else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
