#!/usr/bin/python3
r"""DEV-ONLY acceptance report of Phase 3 R6 (spec section 8.3): PUMP's six first-party revenue lines per UTC day against
the scoping figures and DefiLlama's children, the coverage of DefiLlama's parent total, and the burn against the
buyback halves, from SAVED files. It never fetches anything and nothing in Orion runs it: DefiLlama is a dev-time
reference only (Phase 3: no live DefiLlama / CoinGecko in src/). Stdlib only.

    r6_acceptance.py <rows json> <dl-devref json> <FROM..TO> [--usdc-scan <json>] [--json]
    r6_acceptance.py --print-sql      the sql-ro query whose saved result is an accepted <rows json>

(The plan's `<report>` argument is this rows export: the yield report holds window sums only, not days.)

Per day d of FROM..TO:
- each line's stored USD value and, for the SOL lines, its SOL amount: curve, pumpswap_sol, pumpswap_usdc, mayhem,
  terminal, app (flow_usd.curve_fees, flow_usd.pumpswap_fees_sol, flow_usd.pumpswap_fees_usdc, flow_usd.mayhem_fees,
  flow_usd.terminal_fees, flow_usd.app_fees); orion(d) = their sum;
- against the scoping figures (spec M4-M8, SCOPING below): curve SOL (both halves, the exact scan); Mayhem SOL against
  the reserved recipients' DROP (ruling R18), exact to the lamport from the sweep fixtures
  (tests/fixtures/pump/tx/mayhem_sweep_at_<d+1>T00Z.json: 12-03 723.692717337, 12-04 895.67332225, 12-05 758.679885741;
  the agent's inflow is that less the sweep tx's fee), the difference also in closed WSOL ATAs' rents (0.00203928 SOL
  each, not fees: a difference of whole rents is expected); a day whose figure is only rounded (MAYHEM_ROUNDED) is
  printed as such with no rent reading, rounding being up to +-2.45 rents;
  Terminal SOL (12-05 443.687447851) against the row's SOL part (ruling R31: the row's amount is value / price, SOL
  part + USDC leg; the SOL part is parsed from the source detail's `<d>: sol_part <n> SOL`, the amount on a row
  without it); Mayhem's SOL likewise (ruling R34: its amount is value / price, the SOL drop + its USDC sweep; the drop
  is parsed from the source detail's `<d> tx <sig> <n> lamports`, the amount on a row without it); app fee USDC and sweep count (12-05 169,612.781983 / 400, the count parsed from
  the row's source detail when it lists it). PumpSwap: scoping scanned the WSOL ATA AKJRX, which misses USDC-only
  claims (ruling R16), so its USD figures are printed as REFERENCE ONLY; the USDC line is compared against a fresh scan
  of the USDC ATA AT8Sy when `--usdc-scan` gives one;
- against DefiLlama's children (DEV-REF): PumpSwap (sol + usdc) vs `PumpSwap`; Terminal vs `Terminal` (every chain;
  Orion's Terminal holds its USDC leg, R31: DefiLlama counts SOL only, so the direct USDC fees, ~$0.9-3.1k a day, are
  Orion's excess; the split SOL part / USDC leg is printed when the rows carry it);
  curve + Mayhem + app vs `pump.fun` + `pump.fun Mobile App` (DefiLlama's pump.fun child holds the curve fee, Mayhem,
  graduation and the web app fee); coverage = orion / DefiLlama's parent total (scoping 12-05: 87.0%);
- burn vs buyback halves: flow_usd.buyback (the supply drop, USD) against half of curve + PumpSwap + Terminal's SOL
  part (the buyback share at 5000 bps, spec M2; Terminal's USDC leg is forwarded, not swept to the buyback; Mayhem and
  the app fee have no buyback half); scoping 12-05: +25%, an open item.
The whole window: the same sums. It REPORTS every gap and never fails on one (spec 8.3: the ~13% residual is reported, not
tuned to; Terminal's former -27% was its uncounted USDC leg, fixed by R31). Exit 1 only when a line misses a day of the window on or after its `started`
(no row, or a null value), or flow_usd.buyback misses one; 0 otherwise; 2 on bad input.

<rows json>: the eight metrics' active one-day rows exported over sql-ro with --print-sql. Shape: a list
`[{metric_key, day, value, amount, source_detail}]`, or sql-ro's `{"rows": [...]}` wrapper around it; `day` the UTC
day the row covers (YYYY-MM-DD: observed_at - 1 day), `value` the stored USD value (number or null), `amount` the
token amount (SOL for the SOL lines; null otherwise). Other keys are ignored. One row per (metric_key, day).
<dl-devref json>: a saved dev-only DefiLlama `summary/fees/pump?dataType=dailyRevenue` reply: `totalDataChart` [[unix
seconds, usd], ...] and `totalDataChartBreakdown` [[unix seconds, {chain: {child: usd}}], ...]; each stamp is 00:00 UTC
of the day it covers.
<usdc-scan json>: `{"YYYY-MM-DD": usd, ...}`: the PumpSwap USDC protocol fee (both halves, the same gross the adapter
writes) from a fresh scan of AT8Sy.
"""
import argparse
import datetime
import json
import re
import sys

LINES = {
    "curve": "flow_usd.curve_fees", "pumpswap_sol": "flow_usd.pumpswap_fees_sol", "pumpswap_usdc": "flow_usd.pumpswap_fees_usdc",
    "mayhem": "flow_usd.mayhem_fees", "terminal": "flow_usd.terminal_fees", "app": "flow_usd.app_fees",
}
STARTED = {"curve": "2026-10-17", "pumpswap_sol": "2026-11-26", "pumpswap_usdc": "2026-11-26", "mayhem": "2026-10-17",
           "terminal": "2026-10-17", "app": "2026-10-22"}
BURN = "flow_usd.buyback"
BURN_STARTED = "2026-10-17"
METRICS = tuple(LINES.values()) + (BURN,)
BUYBACK_SHARE = 0.5  # buyback_basis_points 5000 (spec M2; the adapters read it on chain every run)
ATA_RENT_SOL = 0.00203928
# The scoping figures (spec section 2, M4-M8; ruling R18 for Mayhem): SOL for curve / mayhem / terminal, USDC for app.
SCOPING = {
    "curve": {"2026-12-03": 7410.47, "2026-12-04": 7210.08, "2026-12-05": 6839.18},
    # The reserved recipients' drop to the lamport (the sweep fixtures; ruling R18).
    "mayhem": {"2026-12-03": 723.692717337, "2026-12-04": 895.67332225, "2026-12-05": 758.679885741},
    "terminal": {"2026-12-04": 352.98, "2026-12-05": 443.687447851},
    "app": {"2026-12-05": 169612.781983},
}
MAYHEM_ROUNDED = frozenset()  # Mayhem scoping days held only to 0.01 SOL: compared, but no rent reading
SCOPING_APP_SWEEPS = {"2026-12-05": 400}
# PumpSwap protocol fee x2, USD, from the AKJRX (WSOL ATA) scan: undercounts USDC-only claims (R16). Reference only.
SCOPING_PUMPSWAP_REF = {"2026-12-03": 230000.0, "2026-12-04": 194300.0, "2026-12-05": 174300.0}
SCOPING_BURN_REF = {"2026-12-05": (366000.0, 292000.0)}  # spec 8.3: burned vs the buyback halves (+25%)
PUMP_FUN_CHILDREN = ("pump.fun", "pump.fun Mobile App")
SQL = ("select metric_key, to_char((observed_at - interval $$1 day$$) at time zone $$UTC$$, $$YYYY-MM-DD$$) as day, "
       "value, amount, source_detail from observations where asset_id = $$pump$$ and metric_key in ("
       + ", ".join(f"$${m}$$" for m in METRICS)
       + ") and period_days = 1 and superseded_by is null and status <> $$rejected$$ order by 1, 2")
SWEEPS_RE = re.compile(r"(\d{4}-\d{2}-\d{2}): (\d+) sweeps")
# Terminal's row detail per day (R31): "<d>: sol_part <SOL> SOL ($<usd>), usdc <USDC> (...".
TERMINAL_RE = re.compile(r"(\d{4}-\d{2}-\d{2}): sol_part (-?[0-9][0-9.e+-]*) SOL \(\$-?[0-9.]+\), usdc (-?[0-9][0-9.e+-]*) ")
# Mayhem's row detail per day (R34): "<d> tx <sig8> <reserved drop> lamports (agent nets ...", an early/late day's
# time note after that group (R36); a row of the R35 release has it before ("lamports at <time>, <s> s late (R35) (agent").
MAYHEM_RE = re.compile(r"(\d{4}-\d{2}-\d{2}) tx \S+ (\d+) lamports\b")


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


def stamp_day(ts, where):
    if not number(ts):
        raise Bad(f"{where}: stamp {ts!r} is not unix seconds")
    t = datetime.datetime.fromtimestamp(ts, datetime.timezone.utc)
    if (t.hour, t.minute, t.second) != (0, 0, 0):
        raise Bad(f"{where}: chart row {ts} is not at 00:00 UTC")
    return t.date().isoformat()


def dl_days(doc, where):
    """{day: {"total": usd | None, "children": {child: usd}}} (children summed over chains)."""
    if not isinstance(doc, dict) or not isinstance(doc.get("totalDataChart"), list):
        raise Bad(f"{where}: not a DefiLlama summary reply ({{totalDataChart: [[ts, usd], ...], totalDataChartBreakdown: ...}})")
    out = {}
    for p in doc["totalDataChart"]:
        if not (isinstance(p, list) and len(p) == 2 and number(p[1])):
            raise Bad(f"{where}: a totalDataChart row is not [unix seconds, usd] ({json.dumps(p)[:80]})")
        d = stamp_day(p[0], where)
        if d in out:
            raise Bad(f"{where}: two totalDataChart rows for {d}")
        out[d] = {"total": float(p[1]), "children": {}}
    for p in doc.get("totalDataChartBreakdown") or []:
        if not (isinstance(p, list) and len(p) == 2 and isinstance(p[1], dict)):
            raise Bad(f"{where}: a totalDataChartBreakdown row is not [unix seconds, {{chain: {{child: usd}}}}] ({json.dumps(p)[:80]})")
        d = stamp_day(p[0], where)
        ch = out.setdefault(d, {"total": None, "children": {}})["children"]
        for chain, kids in p[1].items():
            if not isinstance(kids, dict):
                raise Bad(f"{where}: {d} {chain}: not {{child: usd}}")
            for k, v in kids.items():
                if not number(v):
                    raise Bad(f"{where}: {d} {chain} {k}: {v!r} is not a number")
                ch[k] = ch.get(k, 0.0) + float(v)
    return out


def rows_days(doc, where):
    """{metric: {day: {"value", "amount", "sweeps"}}} for METRICS."""
    items = doc.get("rows") if isinstance(doc, dict) and isinstance(doc.get("rows"), list) else doc
    if not isinstance(items, list):
        raise Bad(f"{where}: not a rows export ([{{metric_key, day, value, amount, source_detail}}] or sql-ro's {{\"rows\": [...]}})")
    out = {m: {} for m in METRICS}
    for r in items:
        if not isinstance(r, dict) or "metric_key" not in r or "day" not in r or "value" not in r:
            raise Bad(f"{where}: a row is not {{metric_key, day, value, amount, source_detail}} ({json.dumps(r)[:120]})")
        m = r["metric_key"]
        if m not in out:
            continue
        d, v, a = r["day"], r["value"], r.get("amount")
        if not is_day(d):
            raise Bad(f"{where}: {m}: bad day {d!r}")
        if v is not None and not number(v):
            raise Bad(f"{where}: {m} {d}: value {v!r} is not a number")
        if a is not None and not number(a):
            raise Bad(f"{where}: {m} {d}: amount {a!r} is not a number")
        if d in out[m]:
            raise Bad(f"{where}: two rows of {m} for {d} (export active rows only: --print-sql)")
        sweeps = None
        split = None
        detail = r.get("source_detail")
        if m == LINES["app"] and isinstance(detail, str):
            hit = {k: int(n) for k, n in SWEEPS_RE.findall(detail)}
            sweeps = hit.get(d)
        if m == LINES["terminal"] and isinstance(detail, str):
            hit = {k: (float(s), float(u)) for k, s, u in TERMINAL_RE.findall(detail)}
            split = hit.get(d)
        if m == LINES["mayhem"] and isinstance(detail, str):
            hit = {k: int(n) / 1e9 for k, n in MAYHEM_RE.findall(detail)}
            split = (hit[d], None) if d in hit else None
        out[m][d] = {"value": None if v is None else float(v), "amount": None if a is None else float(a), "sweeps": sweeps,
                     "solPart": split[0] if split else None, "usdc": split[1] if split else None}
    return out


def usdc_scan(doc, where):
    if not isinstance(doc, dict) or not all(is_day(k) and number(v) for k, v in doc.items()):
        raise Bad(f"{where}: not {{\"YYYY-MM-DD\": usd, ...}}")
    return {k: float(v) for k, v in doc.items()}


def rel(a, b):
    return a / b - 1 if a is not None and b else None


def share(a, b):
    return a / b if a is not None and b else None


def compare(rows, dl, lo, hi, scan=None):
    scan = scan or {}
    days, missing = [], []
    for d in day_range(lo, hi):
        line = {}
        notes = []
        for k, m in LINES.items():
            x = rows[m].get(d)
            due = d >= STARTED[k]
            if x is None or x["value"] is None:
                if due:
                    missing.append(f"{k} {d}")
                    notes.append(f"no {k} row" if x is None else f"{k} null")
                line[k] = None
            else:
                line[k] = x
        b = rows[BURN].get(d)
        burn = None if b is None else b["value"]
        if burn is None and d >= BURN_STARTED:
            missing.append(f"burn {d}")
            notes.append("no flow_usd.buyback row")
        val = {k: (x["value"] if x else None) for k, x in line.items()}
        amt = {k: (x["amount"] if x else None) for k, x in line.items()}
        have = [v for v in val.values() if v is not None]
        orion = sum(have) if have else None
        ps = None if val["pumpswap_sol"] is None and val["pumpswap_usdc"] is None else (val["pumpswap_sol"] or 0.0) + (val["pumpswap_usdc"] or 0.0)
        term = line["terminal"]
        term_usdc = term["usdc"] if term else None
        term_sol_usd = None if val["terminal"] is None else val["terminal"] - (term_usdc or 0.0)
        halves_in = [val["curve"], ps, term_sol_usd]
        halves = BUYBACK_SHARE * sum(v for v in halves_in if v is not None) if any(v is not None for v in halves_in) else None
        ref = dl.get(d)
        kids = ref["children"] if ref else {}
        pump_fun = sum(kids.get(c, 0.0) for c in PUMP_FUN_CHILDREN) if any(c in kids for c in PUMP_FUN_CHILDREN) else None
        cma = [val["curve"], val["mayhem"], val["app"]]
        cma_sum = sum(v for v in cma if v is not None) if any(v is not None for v in cma) else None
        if ref is None:
            notes.append("no DefiLlama row")
        scoping = {}
        for k in ("curve", "mayhem", "terminal"):
            s = SCOPING[k].get(d)
            if s is not None:
                x = line[k]
                o = x["solPart"] if k in ("terminal", "mayhem") and x and x["solPart"] is not None else amt[k]
                scoping[k] = {"scoping": s, "orion": o, "diff": None if o is None else o - s, "rel": rel(o, s)}
        if d in SCOPING["app"]:
            s = SCOPING["app"][d]
            scoping["app"] = {"scoping": s, "orion": val["app"], "diff": None if val["app"] is None else val["app"] - s,
                              "rel": rel(val["app"], s), "sweeps": line["app"]["sweeps"] if line["app"] else None,
                              "scopingSweeps": SCOPING_APP_SWEEPS.get(d)}
        if "mayhem" in scoping:
            scoping["mayhem"]["rounded"] = d in MAYHEM_ROUNDED
            if not scoping["mayhem"]["rounded"] and scoping["mayhem"]["diff"] is not None:
                scoping["mayhem"]["rents"] = scoping["mayhem"]["diff"] / ATA_RENT_SOL
        usdc = scan.get(d)
        days.append({
            "day": d, "values": val, "amounts": amt, "orion": orion, "dl": ref["total"] if ref else None,
            "coverage": share(orion, ref["total"] if ref else None), "pumpswap": ps, "dlPumpswap": kids.get("PumpSwap"),
            "terminalVsDl": rel(val["terminal"], kids.get("Terminal")), "dlTerminal": kids.get("Terminal"),
            "terminalSolUsd": term_sol_usd if term_usdc is not None else None, "terminalUsdc": term_usdc,
            "pumpFunLines": cma_sum, "dlPumpFun": pump_fun, "pumpFunVsDl": rel(cma_sum, pump_fun),
            "pumpswapVsDl": rel(ps, kids.get("PumpSwap")), "pumpswapScopingRef": SCOPING_PUMPSWAP_REF.get(d),
            "usdcScan": usdc, "usdcVsScan": rel(val["pumpswap_usdc"], usdc),
            "burn": burn, "halves": halves, "burnVsHalves": rel(burn, halves), "scoping": scoping, "note": "; ".join(notes),
        })
    total = lambda key: sum(x[key] for x in days if x[key] is not None)
    on_dl = [x for x in days if x["orion"] is not None and x["dl"] is not None]
    both = [x for x in days if x["burn"] is not None and x["halves"] is not None]
    win = {
        "from": lo, "to": hi, "days": len(days), "lines": {k: sum(x["values"][k] or 0.0 for x in days) for k in LINES},
        "orion": total("orion"), "dlDays": len(on_dl), "orionOnDlDays": sum(x["orion"] for x in on_dl),
        "dl": sum(x["dl"] for x in on_dl), "burn": sum(x["burn"] for x in both), "halves": sum(x["halves"] for x in both),
    }
    win["coverage"] = share(win["orionOnDlDays"], win["dl"])
    win["burnVsHalves"] = rel(win["burn"], win["halves"])
    return {"from": lo, "to": hi, "days": days, "window": win, "missing": missing}


def money(v):
    return "-" if v is None else f"{v:,.0f}"


def sol(v):
    return "-" if v is None else f"{v:,.3f}"


def pct(v):
    return "-" if v is None else f"{v:+.2%}"


def cov(v):
    return "-" if v is None else f"{v:.1%}"


def main(argv):
    ap = argparse.ArgumentParser(description="DEV-ONLY: PUMP first-party revenue vs the scoping figures and DefiLlama (saved files)")
    ap.add_argument("rows", nargs="?")
    ap.add_argument("defillama", nargs="?")
    ap.add_argument("window", nargs="?", help="FROM..TO (UTC days)")
    ap.add_argument("--usdc-scan")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--print-sql", action="store_true")
    a = ap.parse_args(argv)
    if a.print_sql:
        print(SQL)
        return 0
    if not a.rows or not a.defillama or not a.window:
        ap.print_usage(sys.stderr)
        return 2
    try:
        lo, _, hi = a.window.partition("..")
        if not (is_day(lo) and is_day(hi) and lo <= hi):
            raise Bad(f"window {a.window!r} is not FROM..TO (two YYYY-MM-DD, FROM <= TO)")
        docs = []
        for p in [a.rows, a.defillama] + ([a.usdc_scan] if a.usdc_scan else []):
            try:
                with open(p) as f:
                    docs.append(json.load(f))
            except (OSError, ValueError) as e:
                raise Bad(f"{p}: not readable JSON ({e})")
        r = compare(rows_days(docs[0], a.rows), dl_days(docs[1], a.defillama), lo, hi,
                    usdc_scan(docs[2], a.usdc_scan) if a.usdc_scan else None)
    except Bad as e:
        print(f"BAD INPUT: {e}", file=sys.stderr)
        return 2
    if a.json:
        print(json.dumps(r, indent=1))
        return 1 if r["missing"] else 0
    return print_text(r)


def print_text(r):
    """The text report of compare()'s result; returns the exit code (1: a missing line-day)."""
    print(f"DEV-ONLY R6 acceptance {r['from']}..{r['to']}: PUMP's six lines vs the scoping figures and DefiLlama's "
          "children (DEV-REF); every gap is reported, never failed")
    print(f"{'day':10}  {'curve':>10}  {'ps_sol':>9}  {'ps_usdc':>9}  {'mayhem':>9}  {'terminal':>9}  {'app':>9}  {'orion':>10}  "
          f"{'defillama':>10}  {'coverage':>8}  {'burn':>10}  {'halves':>10}  {'burn/h':>8}  note")
    for x in r["days"]:
        v = x["values"]
        print(f"{x['day']:10}  {money(v['curve']):>10}  {money(v['pumpswap_sol']):>9}  {money(v['pumpswap_usdc']):>9}  "
              f"{money(v['mayhem']):>9}  {money(v['terminal']):>9}  {money(v['app']):>9}  {money(x['orion']):>10}  "
              f"{money(x['dl']):>10}  {cov(x['coverage']):>8}  {money(x['burn']):>10}  {money(x['halves']):>10}  "
              f"{pct(x['burnVsHalves']):>8}  {x['note']}".rstrip())
    print()
    print("vs DefiLlama's children (DEV-REF, USD):")
    for x in r["days"]:
        print(f"  {x['day']}: PumpSwap {money(x['pumpswap'])} vs {money(x['dlPumpswap'])} ({pct(x['pumpswapVsDl'])}); "
              f"Terminal {money(x['values']['terminal'])} vs {money(x['dlTerminal'])} ({pct(x['terminalVsDl'])}); "
              f"curve+mayhem+app {money(x['pumpFunLines'])} vs pump.fun+Mobile App {money(x['dlPumpFun'])} ({pct(x['pumpFunVsDl'])})")
    split = [x for x in r["days"] if x["terminalUsdc"] is not None]
    if split:
        print()
        print("Terminal split (R31: SOL part at the day's price + USDC leg at par; DefiLlama's Terminal counts SOL balances only):")
        for x in split:
            print(f"  {x['day']}: SOL part {money(x['terminalSolUsd'])} + USDC leg {money(x['terminalUsdc'])} = {money(x['values']['terminal'])}")
    rows_s = [x for x in r["days"] if x["scoping"] or x["pumpswapScopingRef"] is not None or x["usdcScan"] is not None]
    if rows_s:
        print()
        print("vs the scoping figures (SOL for curve / mayhem / terminal, USDC for app):")
        for x in rows_s:
            s = x["scoping"]
            parts = []
            for k in ("curve", "mayhem", "terminal"):
                if k in s:
                    e = s[k]
                    extra = ""
                    if k == "mayhem" and e.get("rounded"):
                        extra = ", rounded scoping figure: no rent reading"
                    elif k == "mayhem" and e.get("rents") is not None:
                        extra = f", {e['rents']:+.2f} ATA rents"
                    parts.append(f"{k} {sol(e['orion'])} vs {sol(e['scoping'])} ({pct(e['rel'])}{extra})")
            if "app" in s:
                e = s["app"]
                parts.append(f"app {money(e['orion'])} vs {money(e['scoping'])} ({pct(e['rel'])}), sweeps "
                             f"{e['sweeps'] if e['sweeps'] is not None else '-'} vs {e['scopingSweeps']}")
            if x["pumpswapScopingRef"] is not None:
                parts.append(f"pumpswap {money(x['pumpswap'])} vs scoping {money(x['pumpswapScopingRef'])} (REFERENCE ONLY: "
                             "AKJRX scan, misses USDC-only claims, R16)")
            if x["usdcScan"] is not None:
                parts.append(f"pumpswap_usdc {money(x['values']['pumpswap_usdc'])} vs AT8Sy scan {money(x['usdcScan'])} "
                             f"({pct(x['usdcVsScan'])})")
            print(f"  {x['day']}: " + "; ".join(parts))
            if x["day"] in SCOPING_BURN_REF:
                b, h = SCOPING_BURN_REF[x["day"]]
                print(f"  {x['day']}: burn vs halves {pct(x['burnVsHalves'])} (scoping {money(b)} vs {money(h)}, "
                      f"{pct(b / h - 1)}: an open item, spec 8.3)")
    w = r["window"]
    print()
    print(f"window {w['from']}..{w['to']} ({w['days']} days): " + ", ".join(f"{k} {money(v)}" for k, v in w["lines"].items())
          + f"; orion {money(w['orion'])}; on the {w['dlDays']} DefiLlama days {money(w['orionOnDlDays'])} vs "
          f"{money(w['dl'])} = coverage {cov(w['coverage'])}; burn {money(w['burn'])} vs halves {money(w['halves'])} "
          f"({pct(w['burnVsHalves'])})")
    if r["missing"]:
        print(f"FAIL: {len(r['missing'])} missing line-day(s) in {r['from']}..{r['to']}: " + ", ".join(r["missing"]))
        return 1
    print(f"PASS: every line has every day of {r['from']}..{r['to']} from its started; the gaps above are reported, not judged")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
