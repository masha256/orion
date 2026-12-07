"""Tests of the Phase 3 R6 tools (tools/phase3-proof): r6_acceptance.py (DEV-ONLY, saved files), r6_check.py and
r6-backfill.sh in --fake mode (no ssh: every remote call reads a file this test writes), and r6-allowlist.json (the
skeleton Task 10 fills from the prod-copy proof: PUMP only). Synthetic inputs, built here.

    python3 -m unittest tools/phase3-proof/test_r6.py
"""
import datetime
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import flatdiff  # noqa: E402
import r6_acceptance  # noqa: E402
import r6_check  # noqa: E402

NOW = "2026-12-08T15:00:00Z"  # 07:00 PST: clear of both RPC quiet windows and prod's / stage's backfill gate
TODAY, YESTERDAY = "2026-12-08", "2026-12-07"
SOL = "solana:mainnet/So11111111111111111111111111111111111111112"
PUMP = "solana:mainnet/pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn"
REVENUE = list(r6_check.REVENUE)  # the runner's order
BURN = ("flow_usd.buyback", "flow_tokens.buyback")
LLAMA = "flow_usd.llama_revenue"
BURN_ARGS = ("--metrics", ",".join(BURN), "--source-type", "contract_state", "--until", "2026-10-17")


def day_range(a, b):
    out, d = [], datetime.date.fromisoformat(a)
    while d <= datetime.date.fromisoformat(b):
        out.append(d.isoformat())
        d += datetime.timedelta(days=1)
    return out


WANT = {m: day_range(r6_check.FIRST_DAY[m], YESTERDAY) for m in r6_check.METRICS}


def slug(*words):
    s = "_".join(words)
    return "".join(c if (c.isalnum() and c.isascii()) or c in "._=-" else "-" for c in s)


def ts(day):
    return int(datetime.datetime.fromisoformat(day + "T00:00:00+00:00").timestamp())


# ---- r6_acceptance.py ------------------------------------------------------------------------------------------------

SOL_USD = 100.0


def acc_rows(days=("2026-12-03", "2026-12-04", "2026-12-05"), drop=()):
    """Rows matching the scoping figures where there is one (SOL lines at $100/SOL), round numbers elsewhere."""
    out = []
    for d in days:
        curve = r6_acceptance.SCOPING["curve"].get(d, 7000.0)
        mayhem = r6_acceptance.SCOPING["mayhem"].get(d, 800.0)
        if d == "2026-12-04":
            mayhem += 2 * r6_acceptance.ATA_RENT_SOL  # two closed ATAs' rent more than scoping
        terminal = r6_acceptance.SCOPING["terminal"].get(d, 400.0)
        app = r6_acceptance.SCOPING["app"].get(d, 150000.0)
        vals = {
            "flow_usd.curve_fees": (curve * SOL_USD, curve), "flow_usd.pumpswap_fees_sol": (1500.0 * SOL_USD, 1500.0),
            "flow_usd.pumpswap_fees_usdc": (20000.0, None), "flow_usd.mayhem_fees": (mayhem * SOL_USD, mayhem),
            "flow_usd.terminal_fees": (terminal * SOL_USD, terminal), "flow_usd.app_fees": (app, None),
            "flow_usd.buyback": (500000.0, None),
        }
        for m, (v, a) in vals.items():
            if (m, d) in drop:
                continue
            detail = f"pump app fees (USDC): days {d}; {d}: 400 sweeps, 3 payouts" if m == "flow_usd.app_fees" else "x"
            out.append({"metric_key": m, "day": d, "value": v, "amount": a, "source_detail": detail})
    return {"rows": out}


def acc_dl(days=("2026-12-03", "2026-12-04", "2026-12-05"), scale=1.0):
    chart, bd = [], []
    for d in days:
        kids = {"pump.fun": 900000.0 * scale, "PumpSwap": 180000.0 * scale, "Terminal": 30000.0 * scale, "pump.fun Mobile App": 50000.0 * scale}
        chart.append([ts(d), sum(kids.values()) + 10 * scale])
        bd.append([ts(d), {"Solana": kids, "Ethereum": {"Terminal": 10.0 * scale}}])
    return {"totalDataChart": chart, "totalDataChartBreakdown": bd}


class Acceptance(unittest.TestCase):
    def tmp(self):
        d = Path(tempfile.mkdtemp(prefix="r6-acc-"))
        self.addCleanup(shutil.rmtree, d)
        return d

    def run_cli(self, rows, dl, window="2026-12-03..2026-12-05", *extra):
        d = self.tmp()
        (d / "rows.json").write_text(json.dumps(rows))
        (d / "dl.json").write_text(json.dumps(dl))
        args = [str(d / "rows.json"), str(d / "dl.json"), window, *extra]
        p = subprocess.run([sys.executable, str(HERE / "r6_acceptance.py"), *args], capture_output=True, text=True, cwd=d)
        return p.returncode, p.stdout, p.stderr

    def test_docstring_marks_it_dev_only_and_offline(self):
        doc = r6_acceptance.__doc__ or ""
        self.assertTrue(doc.startswith("DEV-ONLY"))
        self.assertIn("never fetches", doc)
        self.assertIn("[{metric_key, day, value, amount, source_detail}]", doc)
        src = (HERE / "r6_acceptance.py").read_text()
        for word in ("urllib", "http.client", "requests", "socket"):
            self.assertNotIn(f"import {word}", src)

    def test_pass_prints_lines_coverage_children_and_scoping(self):
        rc, out, err = self.run_cli(acc_rows(), acc_dl())
        self.assertEqual(rc, 0, out + err)
        # 12-05: curve 683,918 + 150,000 + 20,000 + 75,868 + 44,369 + 169,613 = 1,143,768 vs DefiLlama 1,160,010.
        self.assertRegex(out, r"2026-12-05\s+683,918\s+150,000\s+20,000\s+75,868\s+44,369\s+169,613\s+1,143,768\s+1,160,010\s+98\.6%")
        self.assertIn("2026-12-05: PumpSwap 170,000 vs 180,000 (-5.56%); Terminal 44,369 vs 30,010 (+47.85%)", out)
        self.assertIn("curve+mayhem+app 929,399 vs pump.fun+Mobile App 950,000 (-2.17%)", out)
        self.assertIn("curve 6,839.180 vs 6,839.180 (+0.00%)", out)
        self.assertIn("mayhem 758.680 vs 758.680 (+0.00%, +0.00 ATA rents)", out)
        self.assertIn("mayhem 895.674 vs 895.670 (+0.00%, +2.00 ATA rents)", out)
        self.assertIn("terminal 443.687 vs 443.687 (+0.00%)", out)
        self.assertIn("app 169,613 vs 169,613 (+0.00%), sweeps 400 vs 400", out)
        self.assertIn("vs scoping 174,300 (REFERENCE ONLY: AKJRX scan, misses USDC-only claims, R16)", out)
        # Burn vs halves: 500,000 vs (683,918 + 170,000 + 44,369) / 2 = 449,143.
        self.assertRegex(out, r"2026-12-05: burn vs halves \+11\.32% \(scoping 366,000 vs 292,000, \+25\.34%")
        self.assertIn("PASS: every line has every day of 2026-12-03..2026-12-05", out)

    def test_window_sums_and_coverage(self):
        r = r6_acceptance.compare(r6_acceptance.rows_days(acc_rows(), "r"), r6_acceptance.dl_days(acc_dl(), "dl"),
                                  "2026-12-03", "2026-12-05")
        w = r["window"]
        self.assertEqual((w["days"], w["dlDays"]), (3, 3))
        self.assertAlmostEqual(w["coverage"], w["orionOnDlDays"] / w["dl"])
        self.assertAlmostEqual(w["lines"]["app"], 150000.0 * 2 + 169612.781983)
        self.assertAlmostEqual(w["burnVsHalves"], w["burn"] / w["halves"] - 1)
        self.assertEqual(r["missing"], [])

    def test_usdc_against_a_fresh_at8sy_scan(self):
        d = self.tmp()
        (d / "scan.json").write_text(json.dumps({"2026-12-05": 25000.0}))
        rc, out, _ = self.run_cli(acc_rows(), acc_dl(), "2026-12-03..2026-12-05", "--usdc-scan", str(d / "scan.json"))
        self.assertEqual(rc, 0, out)
        self.assertIn("pumpswap_usdc 20,000 vs AT8Sy scan 25,000 (-20.00%)", out)

    def test_gaps_never_fail(self):
        rc, out, _ = self.run_cli(acc_rows(), acc_dl(scale=10.0))
        self.assertEqual(rc, 0, out)
        self.assertIn("9.9%", out)  # coverage collapses, still a PASS
        rc, out, _ = self.run_cli(acc_rows(), {"totalDataChart": []})
        self.assertEqual(rc, 0, out)
        self.assertIn("no DefiLlama row", out)

    def test_a_missing_day_fails(self):
        rows = acc_rows(drop={("flow_usd.terminal_fees", "2026-12-04"), ("flow_usd.buyback", "2026-12-05")})
        rc, out, _ = self.run_cli(rows, acc_dl())
        self.assertEqual(rc, 1, out)
        self.assertIn("FAIL: 2 missing line-day(s) in 2026-12-03..2026-12-05: terminal 2026-12-04, burn 2026-12-05", out)
        rows = acc_rows()
        for r in rows["rows"]:
            if r["metric_key"] == "flow_usd.app_fees" and r["day"] == "2026-12-03":
                r["value"] = None
        rc, out, _ = self.run_cli(rows, acc_dl())
        self.assertEqual(rc, 1, out)
        self.assertIn("app 2026-12-03", out)

    def test_a_line_is_not_due_before_its_started(self):
        # PumpSwap starts 2026-11-26, the app fee 2026-10-20: rows absent before then are not missing.
        days = day_range("2026-11-24", "2026-11-27")
        rows = acc_rows(days, drop={(m, d) for d in ("2026-11-24", "2026-11-25") for m in ("flow_usd.pumpswap_fees_sol", "flow_usd.pumpswap_fees_usdc")})
        rc, out, _ = self.run_cli(rows, acc_dl(days), "2026-11-24..2026-11-27")
        self.assertEqual(rc, 0, out)
        rows = acc_rows(days, drop={("flow_usd.pumpswap_fees_usdc", "2026-11-26")})
        rc, out, _ = self.run_cli(rows, acc_dl(days), "2026-11-24..2026-11-27")
        self.assertEqual(rc, 1, out)
        self.assertIn("pumpswap_usdc 2026-11-26", out)

    def test_bad_inputs_exit_2(self):
        rc, _, err = self.run_cli(acc_rows(), acc_dl(), "2026-12-05..2026-12-03")
        self.assertEqual(rc, 2)
        self.assertIn("not FROM..TO", err)
        rc, _, err = self.run_cli(acc_rows(), {"totalDataChart": [[ts("2026-12-03") + 1, 5.0]]})
        self.assertEqual(rc, 2)
        self.assertIn("not at 00:00 UTC", err)
        rows = acc_rows()
        rows["rows"].append(dict(rows["rows"][0]))
        rc, _, err = self.run_cli(rows, acc_dl())
        self.assertEqual(rc, 2)
        self.assertIn("two rows of flow_usd.curve_fees for 2026-12-03", err)
        rc, _, _ = self.run_cli(acc_dl(), acc_rows())  # swapped
        self.assertEqual(rc, 2)

    def test_json_output(self):
        rc, out, _ = self.run_cli(acc_rows(), acc_dl(), "2026-12-03..2026-12-05", "--json")
        self.assertEqual(rc, 0)
        r = json.loads(out)
        self.assertEqual((r["from"], r["to"], r["missing"]), ("2026-12-03", "2026-12-05", []))
        self.assertEqual(r["days"][2]["scoping"]["app"]["sweeps"], 400)

    def test_print_sql_is_one_dollar_quoted_statement(self):
        p = subprocess.run([sys.executable, str(HERE / "r6_acceptance.py"), "--print-sql"], capture_output=True, text=True)
        self.assertEqual(p.returncode, 0)
        for bad in ("'", ";", "\\", "?"):
            self.assertNotIn(bad, p.stdout)
        for m in r6_acceptance.METRICS:
            self.assertIn(f"$${m}$$", p.stdout)
        self.assertIn("amount", p.stdout)


# ---- r6_check.py -----------------------------------------------------------------------------------------------------

class Checks(unittest.TestCase):
    def test_queries_travel_inside_single_quotes(self):
        for name, q in r6_check.QUERIES.items():
            for bad in ("'", "\\", ";", "?", '"'):
                self.assertNotIn(bad, q, name)

    def test_backfill_days(self):
        now = r6_check.instant(NOW)
        self.assertEqual(r6_check.backfill_days(now), 52)  # 2026-10-17 .. 2026-12-07
        self.assertEqual(len(WANT["flow_usd.curve_fees"]), 52)
        self.assertEqual(r6_check.backfill_days(now, "2026-11-29"), 9)

    def test_started_days_match_pump_yaml(self):
        y = (HERE.parent.parent / "assets" / "pump.yaml").read_text()
        for m, started in r6_check.REVENUE.items():
            self.assertRegex(y, rf"metric: {m.replace('.', r'\.')}, settlement: daily, started: \"{started}\"")
        self.assertIn('history_start: "2026-10-17"', y)
        for k, m in r6_acceptance.LINES.items():
            self.assertEqual(r6_acceptance.STARTED[k], r6_check.REVENUE[m])

    def test_window_is_r4s(self):
        p = subprocess.run([sys.executable, str(HERE / "r6_check.py"), "window", "prod", "2026-12-08T22:00:00Z"],
                           capture_output=True, text=True)
        self.assertEqual(p.returncode, 1, p.stdout)
        self.assertIn("inside the backfill gate", p.stdout)


# ---- r6-backfill.sh --------------------------------------------------------------------------------------------------

class Backfill(unittest.TestCase):
    """r6-backfill.sh in --fake mode."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="r6-test-"))
        self.home = self.tmp / "home"
        self.home.mkdir()
        self.fake = self.tmp / "fake"
        self.fake.mkdir()
        self.work = self.home / "r6-prod"
        self.slots = 0

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def put(self, name, obj, exit_code=None):
        (self.fake / f"{name}.json").write_text(json.dumps(obj))
        if exit_code is not None:
            (self.fake / f"{name}.exit").write_text(str(exit_code))

    @staticmethod
    def days_rows(stored, dup=()):
        return {"rows": [{"metric_key": m, "day": d, "n": 2 if (m, d) in dup else 1, "pmin": 1.0, "pmax": 1.0, "basis": "-"}
                         for m in r6_check.METRICS for d in sorted(stored.get(m, []))]}

    @staticmethod
    def sol_rows(short=()):
        return {"rows": [{"day": d, "n": 20 if d in short else 24} for d in day_range("2026-10-16", YESTERDAY)]}

    def job(self, call, job_id, status="done", polls=1, result=None, error=None, kind_asset: "str | None" = "pump"):
        """One queued job: its run-now reply and its `jobs --since` replies (`polls` running, then `status`)."""
        self.slots += 1
        slot = f"2026-12-08T15:{self.slots:02d}:00.000Z"
        self.put(slug(*call), {"id": job_id, "kind": "backfill", "assetId": kind_asset, "slot": slot, "status": "queued"})
        j = {"id": job_id, "kind": "backfill", "assetId": kind_asset, "slot": slot, "status": status, "lastError": error,
             "result": result if result is not None else {"fetchLines": [], "written": {}}}
        js = slug("jobs", "--since", slot)
        for i in range(1, polls + 1):
            self.put(f"{js}.{i}", [dict(j, status="running", result=None)])
        self.put(f"{js}.{polls + 1}", [j])

    def pm(self, metrics, n, superseded=0, configured=False, first="2025-10-13", last="2026-12-06"):
        return [{"metric": m, "configured": configured, "observations": n, "superseded": superseded, "firstDay": first,
                 "lastDay": last, "valueSum": 1.0e6, "latestLevels": 0, "watchState": 0, "fetchCursors": 0 if configured else 1}
                for m in metrics]

    def world(self, before=None, after=None, llama=552, burn=363, burn_superseded=0, anomalies=(), purged=False,
              sol_short=("2026-10-16",), sol_short_after=(), hole=True, hole_after=False):
        """A fake prod on the R6 release: prices to fill, revenue lines with their last three nights only, the burn pair
        without the 11-30 USD row, the DefiLlama rows to purge."""
        if before is None:
            before = {m: [d for d in WANT[m] if d >= "2026-12-05"] for m in REVENUE}
            before["flow_usd.buyback"] = [d for d in WANT["flow_usd.buyback"] if d != "2026-11-30"]
            before["flow_tokens.buyback"] = WANT["flow_tokens.buyback"]
        after = after if after is not None else WANT
        self.put("sql-ro_sol_hours.1", self.sol_rows(sol_short))
        self.put("sql-ro_sol_hours.2", self.sol_rows(sol_short_after))
        self.put("sql-ro_pump_hole.1", {"rows": [{"n": 0 if hole else 1}]})
        self.put("sql-ro_pump_hole.2", {"rows": [{"n": 0 if hole_after else 1}]})
        self.job(("job", "run-now", "backfill-prices", "--from", "2026-10-16", "--to", TODAY, "--refs", SOL), 401, kind_asset=None,
                 result={"op": "prices", "written": {SOL: 1260}})
        self.job(("job", "run-now", "backfill-prices", "--from", "2026-11-30", "--to", "2026-12-01", "--refs", PUMP), 402,
                 kind_asset=None, result={"op": "prices", "written": {PUMP: 1}})
        for i, m in enumerate(REVENUE):
            self.job(("job", "run-now", "backfill", "pump", "--metrics", m, "--backfill-days", "52"), 501 + i, polls=2,
                     result={"fetchLines": [f"{m}: ok"], "written": {m: len(WANT[m]) - 3}})
        self.job(("job", "run-now", "backfill", "pump", "--metrics", ",".join(BURN), "--backfill-days", "9"), 601,
                 result={"fetchLines": [], "written": {"flow_usd.buyback": 1}})
        self.put("sql-ro_days.1", self.days_rows(before))
        self.put("sql-ro_days.2", self.days_rows(after))
        rows = [] if purged else [{"metric_key": LLAMA, "n": llama, "superseded": 132, "first_at": "2025-10-13 00:00", "last_at": "2026-12-06 00:00"}] + [
            {"metric_key": m, "n": burn + burn_superseded, "superseded": burn_superseded, "first_at": "2025-10-20 00:00",
             "last_at": "2026-10-17 00:00"} for m in BURN]
        self.put("sql-ro_purge_rows.1", {"rows": rows})
        self.put("sql-ro_purge_rows.2", {"rows": []})
        self.put("sql-ro_purge_anomalies", {"rows": [{"id": i, "metric_key": "flow_usd.buyback", "kind": "source_failure_streak",
                                                      "status": "open"} for i in anomalies]})
        self.put(slug("data", "purge", "pump", "--metrics", LLAMA), {"asset": "pump", "perMetric": self.pm([LLAMA], llama, 132),
                                                                     "exportFile": None, "exportSha256": None, "applied": False})
        self.put(slug("data", "purge", "pump", "--metrics", LLAMA, "--yes"), {
            "asset": "pump", "perMetric": self.pm([LLAMA], llama, 132), "applied": True,
            "exportFile": "/home/orion-prod/home/purged/pump-flow_usd.llama_revenue-20261208T153000Z.json", "exportSha256": "ab" * 32})
        bpm = self.pm(BURN, burn + burn_superseded, burn_superseded, configured=True, first="2025-10-20", last="2026-10-17")
        self.put(slug("data", "purge", "pump", *BURN_ARGS), {"asset": "pump", "perMetric": bpm, "exportFile": None,
                                                             "exportSha256": None, "applied": False})
        self.put(slug("data", "purge", "pump", *BURN_ARGS, "--yes"), {
            "asset": "pump", "perMetric": bpm, "applied": True,
            "exportFile": "/home/orion-prod/home/purged/pump-flow_usd.buyback+1-20261208T153100Z.json", "exportSha256": "cd" * 32})
        self.put("sql-ro_burn_left", {"rows": [{"metric_key": m, "first_at": "2026-10-18 00:00", "before": 0} for m in BURN]})

    def run_script(self, *args, answer="yes\n", now=NOW, polls="5", rate="1000"):
        env = dict(os.environ, HOME=str(self.home), R6_NOW=now, R6_POLLS=polls, R6_RATE=rate)
        p = subprocess.run(["bash", str(HERE / "r6-backfill.sh"), "prod", *args, "--fake", str(self.fake)], input=answer,
                           capture_output=True, text=True, env=env, timeout=120)
        return p.returncode, p.stdout + p.stderr

    def calls(self):
        f = self.work / ".fake" / "r6-backfill" / "calls.log"
        return f.read_text().splitlines() if f.exists() else []

    def stops(self, reason, *args, **kw):
        rc, out = self.run_script(*args, **kw)
        self.assertEqual(rc, 1, out)
        lines = [x for x in out.splitlines() if x.startswith("STOP: ")]
        self.assertEqual(len(lines), 1, out)
        self.assertIn(reason, lines[0])
        return out

    def no_purge(self):
        self.assertFalse(any(c.startswith("data purge") for c in self.calls()), self.calls())

    def test_happy_path_prices_then_lines_then_burn_verify_purge(self):
        self.world()
        rc, out = self.run_script()
        self.assertEqual(rc, 0, out)
        self.assertNotIn("STOP", out)
        calls = self.calls()
        jobs = [c for c in calls if c.startswith("job run-now")]
        self.assertEqual(jobs, [
            f"job run-now backfill-prices --from 2026-10-16 --to {TODAY} --refs {SOL}",
            f"job run-now backfill-prices --from 2026-11-30 --to 2026-12-01 --refs {PUMP}",
            *[f"job run-now backfill pump --metrics {m} --backfill-days 52" for m in REVENUE],
            f"job run-now backfill pump --metrics {','.join(BURN)} --backfill-days 9",
        ])
        self.assertEqual(REVENUE[:2], ["flow_usd.mayhem_fees", "flow_usd.terminal_fees"])  # cheapest first
        self.assertEqual(REVENUE[-2:], ["flow_usd.curve_fees", "flow_usd.app_fees"])
        purges = [c for c in calls if c.startswith("data purge")]
        burn = "data purge pump " + " ".join(BURN_ARGS)
        self.assertEqual(purges, [f"data purge pump --metrics {LLAMA}", burn, f"data purge pump --metrics {LLAMA} --yes", burn + " --yes"])
        # Prices before any revenue job; every job waited for before the verify; the verify before any purge.
        first_rev = calls.index(jobs[2])
        self.assertLess(max(i for i, c in enumerate(calls) if c == "sql-ro pump_hole"), first_rev)
        self.assertLess(max(i for i, c in enumerate(calls) if c.startswith("jobs --since")), calls.index(purges[0]))
        self.assertLess(max(i for i, c in enumerate(calls) if c == "sql-ro days"), calls.index(purges[0]))
        self.assertEqual(calls[-1], "sql-ro burn_left")
        self.assertIn("plan ok (flow_usd.mayhem_fees: missing 2026-10-17..2026-12-04 (49); --backfill-days 52", out)
        self.assertIn("plan ok (flow_usd.pumpswap_fees_sol: missing 2026-11-26..2026-12-04 (9)", out)
        self.assertIn("burn plan ok (flow_usd.buyback missing 2026-11-30; --backfill-days 9 = 2026-11-29..2026-12-07)", out)
        self.assertIn("prices ok (SOL 24 chain hours on every day 2026-10-17..2026-12-07, 2026-10-16 24; PUMP 2026-11-30T06:00:00Z priced)", out)
        self.assertIn("verify ok (8 metrics", out)
        self.assertIn("purge rows ok (1278 pump rows to purge: flow_usd.llama_revenue 552, flow_usd.buyback 363, flow_tokens.buyback 363; 0 open anomalies)", out)
        self.assertIn("Purge all 1278 pump rows (flow_usd.llama_revenue 552, flow_usd.buyback 363, flow_tokens.buyback 363) on prod", out)
        self.assertIn("purge ok (burn: 726 rows deleted, == the dry run) export /home/orion-prod/home/purged/pump-flow_usd.buyback+1-20261208T153100Z.json", out)
        self.assertIn("zero purge ok", out)
        self.assertIn("burn left ok (flow_usd.buyback, flow_tokens.buyback: first row 2026-10-18 00:00Z, none before)", out)
        exports = (self.work / "exports.txt").read_text().splitlines()
        self.assertEqual(len(exports), 2)
        self.assertIn("llama", exports[0])
        self.assertIn("pump-flow_usd.buyback+1-", exports[1])

    def test_a_declined_prompt_deletes_nothing(self):
        self.world()
        self.stops("purge not confirmed", answer="no\n")
        self.assertFalse(any(c.endswith("--yes") for c in self.calls()))
        self.assertEqual(len([c for c in self.calls() if c.startswith("job run-now")]), 9)  # the backfills still ran

    def test_keep_burn_history_purges_llama_only(self):
        self.world()
        rc, out = self.run_script("--keep-burn-history")
        self.assertEqual(rc, 0, out)
        purges = [c for c in self.calls() if c.startswith("data purge")]
        self.assertEqual(purges, [f"data purge pump --metrics {LLAMA}", f"data purge pump --metrics {LLAMA} --yes"])
        self.assertIn("Purge all 552 pump rows (flow_usd.llama_revenue 552) on prod", out)
        self.assertNotIn("sql-ro burn_left", self.calls())
        self.assertIn("kept (--keep-burn-history)", out)

    def test_a_rerun_with_everything_done_queues_and_purges_nothing(self):
        self.world(before=WANT, purged=True, hole=False, sol_short=())
        rc, out = self.run_script(answer="")
        self.assertEqual(rc, 0, out)
        self.assertFalse(any(c.startswith(("job ", "data purge")) for c in self.calls()))
        self.assertIn("sol prices ok (24 chain hours on every day 2026-10-16..2026-12-07: no prices job needed)", out)
        self.assertIn("nothing left to purge", out)
        self.assertIn("burn left ok", out)

    def test_a_rerun_skips_lines_already_complete(self):
        before = {m: WANT[m] for m in r6_check.METRICS}
        before["flow_usd.app_fees"] = WANT["flow_usd.app_fees"][:-5]
        self.world(before=before, hole=False, sol_short=())
        rc, out = self.run_script()
        self.assertEqual(rc, 0, out)
        self.assertEqual([c for c in self.calls() if c.startswith("job run-now")],
                         ["job run-now backfill pump --metrics flow_usd.app_fees --backfill-days 52"])

    def test_the_expected_burn_count_differs(self):
        self.world(burn=362)
        self.stops("flow_usd.buyback has 362 live contract_state rows observed on or before 2026-10-17")
        self.no_purge()
        self.world(burn=363, burn_superseded=4)  # superseded rows are purged too, the expectation counts live ones
        rc, out = self.run_script()
        self.assertEqual(rc, 0, out)
        self.world(burn=400)
        rc, out = self.run_script("--expect-purge", "400")
        self.assertEqual(rc, 0, out)

    def test_a_dry_run_that_differs_from_sql_ro_stops(self):
        self.world()
        self.put(slug("data", "purge", "pump", *BURN_ARGS), {"asset": "pump", "perMetric": self.pm(BURN, 364, 0, configured=True, last="2026-10-17"),
                                                             "exportFile": None, "exportSha256": None, "applied": False})
        self.stops("purge dry run would delete 364 flow_usd.buyback rows, sql-ro counted 363")
        self.assertFalse(any(c.endswith("--yes") for c in self.calls()))

    def test_the_old_release_refuses(self):
        self.world(before=WANT, hole=False)
        self.put(slug("data", "purge", "pump", "--metrics", LLAMA),
                 {"error": {"code": "purge_configured_metric", "message": "still configured"}}, exit_code=1)
        self.stops("not on the R6 release yet")
        self.world()
        self.put(slug("job", "run-now", "backfill-prices", "--from", "2026-10-16", "--to", TODAY, "--refs", SOL),
                 {"error": {"code": "invalid_backfill_params", "message": "refs: not in prices.yaml"}}, exit_code=1)
        self.stops("not on the R6 release yet")
        self.no_purge()

    def test_an_open_anomaly_stops_before_the_dry_run(self):
        self.world(anomalies=(77,))
        self.stops("1 open anomaly on the purged metrics (#77 flow_usd.buyback source_failure_streak)")
        self.no_purge()

    def test_prices_still_short_stop_before_any_revenue_job(self):
        self.world(sol_short=("2026-11-02",), sol_short_after=("2026-11-02",))
        self.stops("SOL days short of 24 chain hours after the prices job: 2026-11-02 20")
        self.assertFalse(any(c.startswith("job run-now backfill pump") for c in self.calls()))
        self.world(hole_after=True)
        self.stops("PUMP 2026-11-30T06:00:00Z still unpriced")
        self.assertFalse(any(c.startswith("job run-now backfill pump") for c in self.calls()))

    def test_a_failed_job_stops_before_any_purge(self):
        self.world()
        self.job(("job", "run-now", "backfill", "pump", "--metrics", "flow_usd.curve_fees", "--backfill-days", "52"), 505,
                 status="failed", error="pump: Global buyback_fee_recipients differ from config (rotation?)")
        self.stops("backfill job 505 failed: pump: Global buyback_fee_recipients differ from config")
        self.assertNotIn("job run-now backfill pump --metrics flow_usd.app_fees --backfill-days 52", self.calls())
        self.no_purge()

    def test_a_job_that_never_ends_stops_after_the_polls(self):
        self.world()
        self.stops("not finished after 2 polls", polls="2")
        self.no_purge()

    def test_a_missing_or_doubled_day_at_verify_stops(self):
        after = {m: list(WANT[m]) for m in r6_check.METRICS}
        after["flow_usd.buyback"].remove("2026-11-30")
        self.world(after=after)
        self.stops("flow_usd.buyback missing 2026-11-30")
        self.no_purge()
        self.world()
        self.put("sql-ro_days.2", self.days_rows(WANT, dup={("flow_usd.curve_fees", "2026-11-01")}))
        self.stops("flow_usd.curve_fees more than one active row on 2026-11-01")
        after = {m: list(WANT[m]) for m in r6_check.METRICS}
        after["flow_usd.pumpswap_fees_usdc"] = ["2026-11-25"] + after["flow_usd.pumpswap_fees_usdc"]
        self.world(after=after)
        self.stops("flow_usd.pumpswap_fees_usdc rows outside 2026-11-26..2026-12-07: 2026-11-25")

    def test_a_job_that_would_run_into_a_closed_window_is_not_queued(self):
        # At 8 calls/s the app fee's 46 missing days (~7.2 h) would run past prod's backfill gate (20:45 UTC).
        self.world()
        self.stops("flow_usd.app_fees: 46 day(s) x ~4500 calls at 8/s = ~7.2 h, past the backfill gate", rate="8")
        self.assertIn("job run-now backfill pump --metrics flow_usd.curve_fees --backfill-days 52", self.calls())
        self.assertNotIn("job run-now backfill pump --metrics flow_usd.app_fees --backfill-days 52", self.calls())
        self.no_purge()
        # The same job at 03:00 UTC (after the gate) fits before the 13:00 UTC quiet window.
        (self.tmp / "days.json").write_text(json.dumps(self.days_rows({"flow_usd.app_fees": WANT["flow_usd.app_fees"][-3:]})))
        p = subprocess.run([sys.executable, str(HERE / "r6_check.py"), "fit", "prod", "2026-12-08T03:00:00Z", str(self.tmp / "days.json"),
                            "flow_usd.app_fees"], capture_output=True, text=True, env=dict(os.environ, R6_RATE="8"))
        self.assertEqual(p.returncode, 0, p.stdout)
        self.assertIn("fit ok (flow_usd.app_fees: 46 day(s) x ~4500 calls at 8/s = ~7.2 h, ends ~2026-12-08 10:11 UTC)", p.stdout)

    def test_inside_the_gate_or_a_quiet_window_nothing_is_called(self):
        self.world()
        self.stops("inside the backfill gate (prod nightly 00:45 UTC", now="2026-12-08T22:00:00Z")
        self.stops("inside the RPC quiet window 05:00-06:30 PT", now="2026-12-08T13:30:00Z")
        self.assertEqual(self.calls(), [])

    def test_ssh_never_reads_stdin(self):
        src = (HERE / "r6-backfill.sh").read_text()
        ssh = [x for x in src.splitlines() if x.strip().startswith("ssh ")]
        self.assertEqual(len(ssh), 1)
        self.assertIn("ssh -n ", ssh[0])
        self.assertIn("r3-lib.sh", src)

    def test_usage(self):
        env = dict(os.environ, HOME=str(self.home))
        p = subprocess.run(["bash", str(HERE / "r6-backfill.sh"), "dev"], capture_output=True, text=True, env=env)
        self.assertEqual(p.returncode, 1)
        self.assertIn("usage: r6-backfill.sh <stage|prod>", p.stdout)
        p = subprocess.run(["bash", str(HERE / "r6-backfill.sh"), "prod", "--expect-purge", "x"], capture_output=True, text=True, env=env)
        self.assertEqual(p.returncode, 1)
        self.assertIn("--expect-purge takes a whole number", p.stdout)


class Allowlist(unittest.TestCase):
    """The R6 gate skeleton: PUMP only, every entry a todo placeholder (inert) until Task 10 fills it."""

    def test_pump_only_all_todo(self):
        entries = flatdiff.load_allowlist(HERE / "r6-allowlist.json")
        self.assertEqual(list(entries), ["pump"])
        for e in entries["pump"]:
            self.assertIs(e.get("todo"), True, e["glob"])
            self.assertTrue(e["reason"].startswith("R6 class "), e["glob"])

    def test_todo_entries_allow_nothing(self):
        d = Path(tempfile.mkdtemp(prefix="r6-al-"))
        try:
            old = {"asset": "pump", "incomeStatement": {"revenue": {"annualized": 100.0}}}
            new = {"asset": "pump", "incomeStatement": {"revenue": {"annualized": 87.0}}}
            (d / "o.json").write_text(json.dumps(old))
            (d / "n.json").write_text(json.dumps(new))
            p = subprocess.run([sys.executable, str(HERE / "flatdiff.py"), str(d / "o.json"), str(d / "n.json"), "--allow",
                                str(HERE / "r6-allowlist.json"), "--asset", "pump"], capture_output=True, text=True)
            self.assertEqual(p.returncode, 1, p.stdout)
        finally:
            shutil.rmtree(d)


if __name__ == "__main__":
    unittest.main()
