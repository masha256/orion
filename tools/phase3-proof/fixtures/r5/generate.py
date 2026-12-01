#!/usr/bin/python3
"""Writes the synthetic R5 acceptance fixtures (test data, not downloads): report.json (an `orion report yield hype`
JSON, trimmed to the fields r5_acceptance.py reads), rows.json (a sql-ro result of `r5_acceptance.py --print-sql`) and
dl-devref.json (a DefiLlama `summary/fees/hyperliquid?dataType=dailyHoldersRevenue` shaped reply, rows stamped at the
start of the day they cover). Days 2026-09-29 .. 2026-10-12 (D); burns from 2026-10-03; the first five days fills_only
(inflow = fee buys), then measured with a 5% direct share; DefiLlama has no row for 2026-10-08.

    python3 tools/phase3-proof/fixtures/r5/generate.py
"""
import datetime
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
FIRST = datetime.date(2026, 9, 29)
D = datetime.date(2026, 10, 12)
BURN_FIRST = datetime.date(2026, 10, 3)
NO_DL = datetime.date(2026, 10, 8)
RESERVE_PER_DAY = 100000.0


def days():
    d = FIRST
    while d <= D:
        yield d
        d += datetime.timedelta(days=1)


def main():
    rows, chart = [], []
    trading = burned = 0.0
    for i, d in enumerate(days()):
        buys = 1000000.0 + 10000.0 * i
        fills_only = i < 5
        inflow = buys if fills_only else round(buys * 1.05, 2)
        cov = {"basis": "fills_only"} if fills_only else {"basis": "measured"}
        rows.append({"metric_key": "flow_usd.af_fee_buys", "day": d.isoformat(), "value": buys,
                     "coverage": {"basis": "history" if fills_only else "fills"}})
        rows.append({"metric_key": "flow_usd.af_fee_inflow", "day": d.isoformat(), "value": inflow, "coverage": cov})
        trading += inflow / 0.99
        if d >= BURN_FIRST:
            rows.append({"metric_key": "flow_usd.hype_burned", "day": d.isoformat(), "value": 100000.0,
                         "coverage": {"basis": "measured"}})
            burned += 100000.0
        if d != NO_DL:
            ts = int(datetime.datetime(d.year, d.month, d.day, tzinfo=datetime.timezone.utc).timestamp())
            chart.append([ts, 1200000.0])
    rows.sort(key=lambda r: (r["metric_key"], r["day"]))
    n = (D - FIRST).days + 1
    line = lambda i, s, ws, dm, st: {"id": i, "settlement": s, "windowSum": ws, "annualized": ws / 91 * 365,
                                     "daysMeasured": dm, "provisionalDays": 0, "started": st}
    report = {
        "_comment": "synthetic `orion report yield hype` JSON (only the fields r5_acceptance.py reads); test data",
        "asset": "hype", "day": D.isoformat(), "windowDays": 91,
        "incomeStatement": {
            "schema": 2, "day": D.isoformat(), "windowDays": 91,
            "window": {"windowDays": 91, "daysMeasured": n, "since": FIRST.isoformat()},
            "revenue": {"lines": [line("trading", "daily", trading, n, "2026-09-29"),
                                  line("burned_fees", "daily", burned, (D - BURN_FIRST).days + 1, "2026-10-03"),
                                  line("reserve_yield", "periodic", RESERVE_PER_DAY * 20, 20, "2026-08-26")]},
        },
    }
    (HERE / "rows.json").write_text(json.dumps({"rows": rows, "rowCount": len(rows)}, indent=1) + "\n")
    (HERE / "dl-devref.json").write_text(json.dumps(
        {"_comment": "synthetic DefiLlama dailyHoldersRevenue reply (rows stamped at day start); test data, not a download",
         "totalDataChart": chart}, indent=1) + "\n")
    (HERE / "report.json").write_text(json.dumps(report, indent=1) + "\n")


if __name__ == "__main__":
    main()
