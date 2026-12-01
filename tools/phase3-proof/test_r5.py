"""Tests of the Phase 3 R5 tools (tools/phase3-proof): r5_acceptance.py (DEV-ONLY, saved files), r5_check.py and
r5-backfill.sh in --fake mode (no ssh: every remote call reads a file this test writes), and r5-allowlist.json (the
filled by the controller in Task 7 from the prod-copy proof: HYPE only, exact paths).

    python3 -m unittest tools/phase3-proof/test_r5.py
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
FIX = HERE / "fixtures" / "r5"
sys.path.insert(0, str(HERE))
import flatdiff  # noqa: E402
import r5_acceptance  # noqa: E402
import r5_check  # noqa: E402

NOW = "2026-12-02T15:00:00Z"  # 07:00 PST: clear of both RPC quiet windows and prod's / stage's backfill gate
BUYS, INFLOW, BURNED = "flow_usd.af_fee_buys", "flow_usd.af_fee_inflow", "flow_usd.hype_burned"
M3 = (BUYS, INFLOW, BURNED)
PURGED = ("flow_usd.af_buyback", "flow_usd.revenue_proxy", "flow_usd.af_buys_direct")
COUNTS = {"flow_usd.af_buyback": 310, "flow_usd.revenue_proxy": 421, "flow_usd.af_buys_direct": 64}


def day_range(a, b):
    out, d = [], datetime.date.fromisoformat(a)
    while d <= datetime.date.fromisoformat(b):
        out.append(d.isoformat())
        d += datetime.timedelta(days=1)
    return out


WANT = {BUYS: day_range("2026-09-29", "2026-12-01"), INFLOW: day_range("2026-09-29", "2026-12-01"),
        BURNED: day_range("2026-10-03", "2026-12-01")}


def slug(*words):
    s = "_".join(words)
    return "".join(c if (c.isalnum() and c.isascii()) or c in "._=-" else "-" for c in s)


def load(name):
    return json.loads((FIX / name).read_text())


class Acceptance(unittest.TestCase):
    def run_cli(self, *args):
        p = subprocess.run([sys.executable, str(HERE / "r5_acceptance.py"), *map(str, args)], capture_output=True, text=True)
        return p.returncode, p.stdout, p.stderr

    def fixture_run(self, *extra):
        return self.run_cli(FIX / "report.json", FIX / "dl-devref.json", FIX / "rows.json", *extra)

    def tmp(self):
        d = Path(tempfile.mkdtemp(prefix="r5-acc-"))
        self.addCleanup(shutil.rmtree, d)
        return d

    def test_docstring_marks_it_dev_only_and_offline(self):
        doc = r5_acceptance.__doc__ or ""
        self.assertTrue(doc.startswith("DEV-ONLY"))
        self.assertIn("never fetches", doc)
        self.assertIn("[{metric_key, day, value, coverage}]", doc)  # the rows file's shape is documented
        src = (HERE / "r5_acceptance.py").read_text()
        for word in ("urllib", "http.client", "requests", "socket"):
            self.assertNotIn(f"import {word}", src)

    def test_fixture_passes_and_prints_the_per_day_table(self):
        rc, out, err = self.fixture_run()
        self.assertEqual(rc, 0, out + err)
        # 09-29: fills_only (inflow = buys), no burn expected yet, reserve accrual 2,000,000 / 20 days.
        self.assertRegex(out, r"2026-09-29\s+fills_only\s+1,000,000\s+1,000,000\s+\+0\.00%\s+1,010,101\s+-\s+100,000\s+1,110,101\s+1,200,000\s+-7\.49%")
        # 10-05: measured, 5% direct share, a burn day.
        self.assertRegex(out, r"2026-10-05\s+measured\s+1,060,000\s+1,113,000\s+\+5\.00%\s+1,124,242\s+100,000\s+100,000\s+1,324,242\s+1,200,000\s+\+10\.35%")
        self.assertRegex(out, r"2026-10-08\s+measured.*\s-\s+-\s+no DefiLlama row")
        self.assertIn("reserve accrual 100,000/day (the report's reserve_yield windowSum 2,000,000 / daysMeasured 20)", out)
        self.assertIn("PASS: af_fee_inflow has every day 2026-09-29..2026-10-12 (14)", out)

    def test_windows_are_the_report_window_and_7_day_blocks_to_d(self):
        r = r5_acceptance.compare(r5_acceptance.parse_report(load("report.json"), "r"),
                                  r5_acceptance.dl_days(load("dl-devref.json"), "dl"),
                                  r5_acceptance.rows_days(load("rows.json"), "rows"))
        names = [(w["name"], w["from"], w["to"]) for w in r["windows"]]
        self.assertEqual(names, [("report window", "2026-09-29", "2026-10-12"), ("7d to D", "2026-10-06", "2026-10-12"),
                                 ("7d to D-7", "2026-09-29", "2026-10-05")])
        w = r["windows"][0]
        self.assertEqual((w["days"], w["dlDays"]), (14, 13))
        self.assertAlmostEqual(w["trading"], load("report.json")["incomeStatement"]["revenue"]["lines"][0]["windowSum"])
        self.assertAlmostEqual(w["report"]["trading"], w["trading"])
        self.assertAlmostEqual(w["report"]["burned_fees"], 1000000.0)
        # The gap over a window sums only the days DefiLlama has (13 of 14 here).
        both = [x for x in r["days"] if x["dl"] is not None]
        self.assertAlmostEqual(w["gap"], sum(x["orion"] for x in both) / sum(x["dl"] for x in both) - 1)
        # fee buys vs inflow: the direct share over the window.
        self.assertAlmostEqual(w["direct"], w["inflow"] / w["feeBuys"] - 1)
        self.assertAlmostEqual(r["windows"][1]["direct"], 0.05)

    def test_a_custom_window(self):
        rc, out, _ = self.fixture_run("--window", "2026-10-01..2026-10-03")
        self.assertEqual(rc, 0, out)
        self.assertRegex(out, r"window\s+2026-10-01\.\.2026-10-03\s+3\s")

    def test_the_defillama_gap_never_fails(self):
        d = self.tmp()
        dl = load("dl-devref.json")
        dl["totalDataChart"] = [[t, v * 10] for t, v in dl["totalDataChart"]]  # Orion -90% vs DefiLlama
        (d / "dl.json").write_text(json.dumps(dl))
        rc, out, _ = self.run_cli(FIX / "report.json", d / "dl.json", FIX / "rows.json")
        self.assertEqual(rc, 0, out)
        self.assertIn("-90.", out)
        (d / "empty.json").write_text(json.dumps({"totalDataChart": []}))
        rc, out, _ = self.run_cli(FIX / "report.json", d / "empty.json", FIX / "rows.json")
        self.assertEqual(rc, 0, out)

    def test_a_missing_inflow_day_fails(self):
        d = self.tmp()
        rows = load("rows.json")
        rows["rows"] = [r for r in rows["rows"] if not (r["metric_key"] == INFLOW and r["day"] in ("2026-10-07", "2026-09-29"))]
        (d / "rows.json").write_text(json.dumps(rows))
        rc, out, _ = self.run_cli(FIX / "report.json", FIX / "dl-devref.json", d / "rows.json")
        self.assertEqual(rc, 1, out)
        self.assertIn("FAIL: af_fee_inflow misses 2 day(s) of 2026-09-29..2026-10-12: 2026-09-29, 2026-10-07", out)
        self.assertRegex(out, r"2026-10-07\s+-\s+1,080,000\s+-")

    def test_a_null_inflow_value_is_a_missing_day(self):
        rows = load("rows.json")
        for r in rows["rows"]:
            if r["metric_key"] == INFLOW and r["day"] == "2026-10-10":
                r["value"] = None
        res = r5_acceptance.compare(r5_acceptance.parse_report(load("report.json"), "r"),
                                    r5_acceptance.dl_days(load("dl-devref.json"), "dl"), r5_acceptance.rows_days(rows, "rows"))
        self.assertEqual(res["inflowMissing"], ["2026-10-10"])

    def test_missing_buys_or_burn_days_are_reported_not_failed(self):
        rows = load("rows.json")
        rows["rows"] = [r for r in rows["rows"] if not (r["metric_key"] in (BUYS, BURNED) and r["day"] == "2026-10-09")]
        res = r5_acceptance.compare(r5_acceptance.parse_report(load("report.json"), "r"),
                                    r5_acceptance.dl_days(load("dl-devref.json"), "dl"), r5_acceptance.rows_days(rows, "rows"))
        self.assertEqual(res["inflowMissing"], [])
        x = next(x for x in res["days"] if x["day"] == "2026-10-09")
        self.assertIn("no af_fee_buys row", x["note"])
        self.assertIn("no hype_burned row", x["note"])
        y = next(x for x in res["days"] if x["day"] == "2026-10-01")
        self.assertNotIn("hype_burned", y["note"])  # burns start 2026-10-03: no row expected before

    def test_a_bare_list_and_string_coverage_read_the_same(self):
        rows = load("rows.json")["rows"]
        bare = [dict(r, coverage=json.dumps(r["coverage"])) for r in rows]
        self.assertEqual(r5_acceptance.rows_days(bare, "bare"), r5_acceptance.rows_days({"rows": rows}, "sql"))

    def test_report_from_the_golden_shape(self):
        # orion-remote prints the report object; the v2 golden stores the same object as a string.
        g = json.loads((HERE.parent.parent / "tests" / "report" / "golden" / "v2-report-13.json").read_text())
        rep = r5_acceptance.parse_report(json.loads(g["hype/stored"]["report"]), "golden")
        self.assertEqual((rep["day"], rep["since"]), ("2026-11-02", "2026-09-29"))
        self.assertEqual(sorted(rep["lines"]), ["burned_fees", "reserve_yield", "trading"])

    def test_bad_inputs_exit_2(self):
        d = self.tmp()
        rep = load("report.json")
        (d / "aero.json").write_text(json.dumps(dict(rep, asset="aero")))
        rc, _, err = self.run_cli(d / "aero.json", FIX / "dl-devref.json", FIX / "rows.json")
        self.assertEqual(rc, 2)
        self.assertIn("not a hype report", err)
        bad = json.loads(json.dumps(rep))
        bad["incomeStatement"]["revenue"]["lines"] = bad["incomeStatement"]["revenue"]["lines"][:1]
        (d / "nolines.json").write_text(json.dumps(bad))
        rc, _, err = self.run_cli(d / "nolines.json", FIX / "dl-devref.json", FIX / "rows.json")
        self.assertEqual(rc, 2)
        self.assertIn("no revenue line burned_fees", err)
        (d / "dl.json").write_text(json.dumps({"totalDataChart": [[1790000001, 1]]}))
        rc, _, err = self.run_cli(FIX / "report.json", d / "dl.json", FIX / "rows.json")
        self.assertEqual(rc, 2)
        self.assertIn("not at 00:00 UTC", err)
        rows = load("rows.json")
        rows["rows"].append(dict(rows["rows"][0]))
        (d / "dup.json").write_text(json.dumps(rows))
        rc, _, err = self.run_cli(FIX / "report.json", FIX / "dl-devref.json", d / "dup.json")
        self.assertEqual(rc, 2)
        self.assertIn("two rows of flow_usd.af_fee_buys for 2026-09-29", err)
        # Swapped files: rows where the report goes.
        rc, _, err = self.run_cli(FIX / "rows.json", FIX / "dl-devref.json", FIX / "report.json")
        self.assertEqual(rc, 2)
        rc, _, _ = self.run_cli(d / "nope.json", FIX / "dl-devref.json", FIX / "rows.json")
        self.assertEqual(rc, 2)
        rc, _, err = self.fixture_run("--window", "2026-10-05..2026-10-01")
        self.assertEqual(rc, 2)

    def test_json_output(self):
        rc, out, _ = self.fixture_run("--json")
        self.assertEqual(rc, 0)
        r = json.loads(out)
        self.assertEqual((r["from"], r["to"], r["inflowMissing"]), ("2026-09-29", "2026-10-12", []))

    def test_print_sql_is_one_dollar_quoted_statement(self):
        rc, out, _ = self.run_cli("--print-sql")
        self.assertEqual(rc, 0)
        for bad in ("'", ";", "\\"):
            self.assertNotIn(bad, out)
        for m in M3:
            self.assertIn(f"$${m}$$", out)
        self.assertIn("coverage", out)


class Checks(unittest.TestCase):
    def test_queries_travel_inside_single_quotes(self):
        for name, q in r5_check.QUERIES.items():
            for bad in ("'", "\\", ";", "?"):
                self.assertNotIn(bad, q, name)

    def test_backfill_days_count_2026_09_29_to_yesterday(self):
        self.assertEqual(r5_check.backfill_days(r5_check.instant(NOW)), 64)
        self.assertEqual(len(WANT[BUYS]), 64)
        self.assertEqual(r5_check.backfill_days(r5_check.instant("2026-09-30T08:00:00Z")), 1)

    def test_window_is_r4s(self):
        p = subprocess.run([sys.executable, str(HERE / "r5_check.py"), "window", "prod", "2026-11-28T22:00:00Z"],
                           capture_output=True, text=True)
        self.assertEqual(p.returncode, 1, p.stdout)
        self.assertIn("inside the backfill gate", p.stdout)


class Backfill(unittest.TestCase):
    """r5-backfill.sh in --fake mode."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="r5-test-"))
        self.home = self.tmp / "home"
        self.home.mkdir()
        self.fake = self.tmp / "fake"
        self.fake.mkdir()
        self.work = self.home / "r5-prod"

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def put(self, name, obj, exit_code=None):
        (self.fake / f"{name}.json").write_text(json.dumps(obj))
        if exit_code is not None:
            (self.fake / f"{name}.exit").write_text(str(exit_code))

    @staticmethod
    def days_rows(stored, dup=()):
        return {"rows": [{"metric_key": m, "day": d, "n": 2 if (m, d) in dup else 1, "pmin": 1.0, "pmax": 1.0,
                          "basis": "fills_only" if d < "2026-11-25" and m != BURNED else "measured"}
                         for m in M3 for d in sorted(stored[m])]}

    def pm(self, counts):
        return [{"metric": m, "configured": False, "observations": n, "superseded": 5, "firstDay": "2025-10-11",
                 "lastDay": "2026-12-01", "valueSum": 1.0e8, "latestLevels": 0, "watchState": 0, "fetchCursors": 1}
                for m, n in counts.items()]

    def world(self, counts=COUNTS, anomalies=(), before=None, after=None, purged=False, job_status="done", running_polls=1,
              stuck=False):
        """A fake prod: purge rows, one backfill job that stores `after` (default every wanted day)."""
        before = before if before is not None else {m: [] for m in M3}
        after = after if after is not None else WANT
        stored = {"rows": [] if purged else [{"metric_key": m, "n": n, "superseded": 5} for m, n in counts.items()]}
        self.put("sql-ro_purge_rows.1", stored)  # step 1: still stored?
        self.put("sql-ro_purge_rows.2", stored)  # step 4: the counts the purge must match
        self.put("sql-ro_purge_rows.3", {"rows": []})  # after --yes
        self.put("sql-ro_purge_anomalies", {"rows": [{"id": i, "metric_key": "flow_usd.af_buyback", "kind": "source_failure_streak",
                                                      "status": "open"} for i in anomalies]})
        self.put("sql-ro_days.1", self.days_rows(before))
        self.put("sql-ro_days.2", self.days_rows(after))
        base = ("data", "purge", "hype", "--metrics", ",".join(PURGED))
        self.put(slug(*base), {"asset": "hype", "perMetric": self.pm(counts), "exportFile": None, "exportSha256": None,
                               "applied": False})
        self.put(slug(*base, "--yes"), {"asset": "hype", "perMetric": self.pm(counts),
                                        "exportFile": "/home/orion-prod/home/purged/hype-20261202T150500Z.json",
                                        "exportSha256": "cd" * 32, "applied": True})
        slot = "2026-12-02T15:00:30.000Z"
        self.put(slug("job", "run-now", "backfill", "hype", "--metrics", ",".join(M3), "--backfill-days", "64"),
                 {"id": 501, "kind": "backfill", "assetId": "hype", "slot": slot, "status": "queued"})
        job = {"id": 501, "kind": "backfill", "assetId": "hype", "slot": slot, "status": job_status,
               "lastError": "fetch_failed: hyperliquid 429" if job_status == "failed" else None,
               "result": {"fetchLines": ["flow_usd.af_fee_buys: 57 day(s) before the earliest fill from flow_usd.af_buys_direct"],
                          "written": {BUYS: 64, INFLOW: 64, BURNED: 60}}}
        js = slug("jobs", "--since", slot)
        for i in range(1, running_polls + 1):
            self.put(f"{js}.{i}", [dict(job, status="running", result=None)])
        if stuck:
            self.put(js, [dict(job, status="running", result=None)])
        else:
            self.put(f"{js}.{running_polls + 1}", [job])

    def run_script(self, *args, answer="yes\n", now=NOW, polls="5"):
        env = dict(os.environ, HOME=str(self.home), R5_NOW=now, R5_POLLS=polls)
        p = subprocess.run(["bash", str(HERE / "r5-backfill.sh"), "prod", *args, "--fake", str(self.fake)], input=answer,
                           capture_output=True, text=True, env=env, timeout=120)
        return p.returncode, p.stdout + p.stderr

    def calls(self):
        f = self.work / ".fake" / "r5-backfill" / "calls.log"
        return f.read_text().splitlines() if f.exists() else []

    def stops(self, reason, *args, **kw):
        rc, out = self.run_script(*args, **kw)
        self.assertEqual(rc, 1, out)
        lines = [x for x in out.splitlines() if x.startswith("STOP: ")]
        self.assertEqual(len(lines), 1, out)
        self.assertIn(reason, lines[0])
        return out

    def test_happy_path_backfills_verifies_then_purges(self):
        self.world(running_polls=2)
        rc, out = self.run_script("--expect-purge", "795")
        self.assertEqual(rc, 0, out)
        self.assertNotIn("STOP", out)
        self.assertIn("plan ok (--backfill-days 64: 2026-09-29..2026-12-01; missing flow_usd.af_fee_buys 64, "
                      "flow_usd.af_fee_inflow 64, flow_usd.hype_burned 60)", out)
        self.assertIn("job 501 done (written: flow_usd.af_fee_buys 64, flow_usd.af_fee_inflow 64, flow_usd.hype_burned 60)", out)
        self.assertIn("verify ok (flow_usd.af_fee_buys 64 days 2026-09-29..2026-12-01, flow_usd.af_fee_inflow 64 days "
                      "2026-09-29..2026-12-01, flow_usd.hype_burned 60 days 2026-10-03..2026-12-01: exactly one active one-day row each)", out)
        self.assertIn("flow_usd.af_fee_inflow basis: fills_only 57, measured 7", out)
        self.assertIn("purge rows ok (795 hype rows to purge: flow_usd.af_buyback 310, flow_usd.revenue_proxy 421, "
                      "flow_usd.af_buys_direct 64; 0 open anomalies)", out)
        self.assertIn("Purge all 795 hype rows (flow_usd.af_buyback 310, flow_usd.revenue_proxy 421, flow_usd.af_buys_direct 64) on prod", out)
        self.assertIn("purge counts: dry run flow_usd.af_buyback 310, flow_usd.revenue_proxy 421, flow_usd.af_buys_direct 64 "
                      "(795); --yes flow_usd.af_buyback 310, flow_usd.revenue_proxy 421, flow_usd.af_buys_direct 64 (795)", out)
        self.assertIn("export /home/orion-prod/home/purged/hype-20261202T150500Z.json sha256 " + "cd" * 32, out)
        self.assertIn("zero purge ok", out)
        calls = self.calls()
        job = [c for c in calls if c.startswith("job run-now")]
        self.assertEqual(job, [f"job run-now backfill hype --metrics {','.join(M3)} --backfill-days 64"])
        purges = [c for c in calls if c.startswith("data purge")]
        self.assertEqual(purges, [f"data purge hype --metrics {','.join(PURGED)}", f"data purge hype --metrics {','.join(PURGED)} --yes"])
        # History is read before it is purged: the job, its wait and the verify all come before the dry run.
        self.assertLess(calls.index(job[0]), calls.index(purges[0]))
        self.assertLess(max(i for i, c in enumerate(calls) if c.startswith("jobs --since")), calls.index(purges[0]))
        self.assertLess(max(i for i, c in enumerate(calls) if c == "sql-ro days"), calls.index(purges[0]))
        self.assertEqual(len([c for c in calls if c.startswith("jobs --since")]), 3)
        self.assertIn("hype-20261202T150500Z.json", (self.work / "exports.txt").read_text())

    def test_a_declined_prompt_deletes_nothing(self):
        self.world()
        self.stops("purge not confirmed", answer="no\n")
        self.assertFalse(any(c.endswith("--yes") for c in self.calls()))
        self.assertEqual(len([c for c in self.calls() if c.startswith("job run-now")]), 1)  # the backfill still ran
        self.stops("purge not confirmed", answer="")

    def test_a_missing_day_after_the_job_stops_before_any_purge(self):
        after = {m: [d for d in WANT[m] if d != "2026-10-15"] for m in M3}
        after[INFLOW] = WANT[INFLOW]
        self.world(after=after)
        self.stops("flow_usd.af_fee_buys missing 2026-10-15; flow_usd.hype_burned missing 2026-10-15")
        self.assertFalse(any(c.startswith("data purge") or c == "sql-ro purge_anomalies" for c in self.calls()))

    def test_burns_start_2026_10_03(self):
        after = dict(WANT)
        after[BURNED] = day_range("2026-10-02", "2026-12-01")
        self.world(after=after)
        self.stops("flow_usd.hype_burned rows outside 2026-10-03..2026-12-01: 2026-10-02")
        after[BURNED] = day_range("2026-10-04", "2026-12-01")
        self.world(after=after)
        self.stops("flow_usd.hype_burned missing 2026-10-03")

    def test_two_active_rows_for_a_day_stop(self):
        self.world()
        self.put("sql-ro_days.2", self.days_rows(WANT, dup={(INFLOW, "2026-11-01")}))
        self.stops("flow_usd.af_fee_inflow more than one active row on 2026-11-01")

    def test_already_purged_queues_nothing_and_only_verifies(self):
        self.world(purged=True)
        self.put("sql-ro_days.1", self.days_rows(WANT))
        rc, out = self.run_script(answer="")
        self.assertEqual(rc, 0, out)
        self.assertIn("already purged", out)
        self.assertIn("verify ok", out)
        self.assertFalse(any(c.startswith(("job ", "data purge")) for c in self.calls()))

    def test_already_purged_with_a_hole_stops(self):
        self.world(purged=True)
        self.put("sql-ro_days.1", self.days_rows({m: [d for d in WANT[m] if d != "2026-11-20"] for m in M3}))
        self.stops("missing 2026-11-20")
        self.assertFalse(any(c.startswith("job ") for c in self.calls()))

    def test_nothing_missing_skips_the_job_and_still_purges(self):
        self.world(before=WANT)
        rc, out = self.run_script()
        self.assertEqual(rc, 0, out)
        self.assertIn("plan ok (nothing missing: no backfill job needed)", out)
        self.assertFalse(any(c.startswith("job ") for c in self.calls()))
        self.assertIn("purge counts: dry run", out)

    def test_inside_the_gate_or_a_quiet_window_nothing_is_called(self):
        self.world()
        self.stops("inside the backfill gate (prod nightly 00:45 UTC", now="2026-12-02T22:00:00Z")
        self.stops("inside the RPC quiet window 05:00-06:30 PT", now="2026-12-02T13:30:00Z")
        self.assertEqual(self.calls(), [])

    def test_a_failed_job_stops_before_any_purge(self):
        self.world(job_status="failed")
        self.stops("backfill job 501 failed: fetch_failed: hyperliquid 429")
        self.assertFalse(any(c.startswith("data purge") for c in self.calls()))

    def test_a_job_that_never_ends_stops_after_the_polls(self):
        self.world(stuck=True)
        self.stops("backfill job 501 not finished after 3 polls", polls="3")
        self.assertFalse(any(c.startswith("data purge") for c in self.calls()))

    def test_the_old_release_refuses_the_job(self):
        self.world()
        self.put(slug("job", "run-now", "backfill", "hype", "--metrics", ",".join(M3), "--backfill-days", "64"),
                 {"error": {"code": "invalid_backfill_params", "message": "flow_usd.af_fee_buys is not configured"}}, exit_code=1)
        self.stops("not on the R5 release yet")

    def test_an_open_anomaly_stops_before_the_dry_run(self):
        self.world(anomalies=(77,))
        self.stops("1 open anomaly on the purged metrics (#77 flow_usd.af_buyback source_failure_streak)")
        self.assertFalse(any(c.startswith("data purge") for c in self.calls()))

    def test_an_expected_count_that_differs_stops_before_the_dry_run(self):
        self.world()
        self.stops("hype has 795 rows to purge", "--expect-purge", "689")
        self.assertFalse(any(c.startswith("data purge") for c in self.calls()))

    def test_a_dry_run_that_differs_from_sql_ro_stops(self):
        self.world()
        base = slug("data", "purge", "hype", "--metrics", ",".join(PURGED))
        self.put(base, {"asset": "hype", "perMetric": self.pm(dict(COUNTS, **{"flow_usd.revenue_proxy": 420})),
                        "exportFile": None, "exportSha256": None, "applied": False})
        self.stops("purge dry run would delete 420 flow_usd.revenue_proxy rows, sql-ro counted 421")
        self.assertFalse(any(c.endswith("--yes") for c in self.calls()))

    def test_the_old_release_refuses_the_purge(self):
        self.world(before=WANT)
        self.put(slug("data", "purge", "hype", "--metrics", ",".join(PURGED)),
                 {"error": {"code": "purge_configured_metric", "message": "metric \"flow_usd.af_buyback\" is still configured"}},
                 exit_code=1)
        self.stops("not on the R5 release yet")

    def test_a_yes_that_differs_from_the_dry_run_stops(self):
        self.world()
        y = slug("data", "purge", "hype", "--metrics", ",".join(PURGED), "--yes")
        doc = json.loads((self.fake / f"{y}.json").read_text())
        doc["perMetric"][2]["observations"] = 63
        self.put(y, doc)
        self.stops("purge --yes != dry run: flow_usd.af_buys_direct observations 64 -> 63")

    def test_rows_left_after_the_purge_stop(self):
        self.world()
        self.put("sql-ro_purge_rows.3", {"rows": [{"metric_key": "flow_usd.af_buys_direct", "n": 1, "superseded": 0}]})
        self.stops("hype rows left after the purge: flow_usd.af_buys_direct 1")

    def test_ssh_never_reads_stdin(self):
        src = (HERE / "r5-backfill.sh").read_text()
        ssh = [x for x in src.splitlines() if x.strip().startswith("ssh ")]
        self.assertEqual(len(ssh), 1)
        self.assertIn("ssh -n ", ssh[0])
        self.assertIn("r3-lib.sh", src)  # the fake mode and the helpers are r3-lib.sh's

    def test_usage(self):
        env = dict(os.environ, HOME=str(self.home))
        p = subprocess.run(["bash", str(HERE / "r5-backfill.sh"), "dev"], capture_output=True, text=True, env=env)
        self.assertEqual(p.returncode, 1)
        self.assertIn("usage: r5-backfill.sh <stage|prod>", p.stdout)
        p = subprocess.run(["bash", str(HERE / "r5-backfill.sh"), "prod", "--expect-purge", "x"], capture_output=True, text=True, env=env)
        self.assertEqual(p.returncode, 1)
        self.assertIn("--expect-purge takes a whole number", p.stdout)


class Allowlist(unittest.TestCase):
    """The filled R5 gate (Task 7, proof run 2, 2026-12-01): HYPE only, exact paths, no todo, headline flows bounded."""

    def test_hype_only_exact_paths_no_todo(self):
        entries = flatdiff.load_allowlist(HERE / "r5-allowlist.json")
        self.assertEqual(list(entries), ["hype"])
        self.assertTrue(entries["hype"])
        for e in entries["hype"]:
            self.assertNotIn("todo", e, e["glob"])
            self.assertNotIn("*", e["glob"])
            self.assertTrue(e["glob"].startswith(("incomeStatement.", "notes")), e["glob"])
            self.assertTrue(e["reason"].startswith("R5 class "), e["glob"])

    def test_headline_flows_are_bounded(self):
        by = {e["glob"]: e for e in flatdiff.load_allowlist(HERE / "r5-allowlist.json")["hype"]}
        self.assertEqual(by["incomeStatement.revenue.annualized"]["ratio"], [0.85, 0.99])
        self.assertEqual(by["incomeStatement.holders.annualized"]["ratio"], [0.85, 0.99])
        self.assertEqual(by["incomeStatement.revenue.lines[id=trading].annualized"]["ratio"], [0.70, 0.85])
        self.assertEqual(by["incomeStatement.revenue.lines[id=trading].label"]["new"], "trading fees (Assistance Fund HYPE inflow / 0.99)")

    def _gate(self, old, new):
        d = Path(tempfile.mkdtemp(prefix="r5-al-"))
        try:
            (d / "o.json").write_text(json.dumps(old))
            (d / "n.json").write_text(json.dumps(new))
            return subprocess.run([sys.executable, str(HERE / "flatdiff.py"), str(d / "o.json"), str(d / "n.json"), "--allow",
                                   str(HERE / "r5-allowlist.json"), "--asset", old["asset"]], capture_output=True, text=True)
        finally:
            shutil.rmtree(d)

    def test_a_revenue_move_outside_the_band_fails(self):
        old = {"asset": "hype", "incomeStatement": {"revenue": {"annualized": 100.0}}}
        self.assertEqual(self._gate(old, {"asset": "hype", "incomeStatement": {"revenue": {"annualized": 92.0}}}).returncode, 0)
        self.assertEqual(self._gate(old, {"asset": "hype", "incomeStatement": {"revenue": {"annualized": 100.0001}}}).returncode, 1)
        self.assertEqual(self._gate(old, {"asset": "hype", "incomeStatement": {"revenue": {"annualized": 80.0}}}).returncode, 1)

    def test_other_assets_have_no_entry(self):
        old = {"asset": "crv", "incomeStatement": {"revenue": {"annualized": 1.0}}}
        self.assertEqual(self._gate(old, {"asset": "crv", "incomeStatement": {"revenue": {"annualized": 1.0000001}}}).returncode, 1)


if __name__ == "__main__":
    unittest.main()
