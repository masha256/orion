"""Tests of the Phase 3 R6 tools (tools/phase3-proof): r6_acceptance.py (DEV-ONLY, saved files), r6_check.py and
r6-backfill.sh in --fake mode (no ssh: every remote call reads a file this test writes), and r6-allowlist.json (the
skeleton Task 10 fills from the prod-copy proof: PUMP only). Synthetic inputs, built here.

    python3 -m unittest tools/phase3-proof/test_r6.py
"""
import contextlib
import datetime
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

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


def want(yesterday):
    return {m: day_range(r6_check.FIRST_DAY[m], yesterday) for m in r6_check.METRICS}


def day_of(now, n=0):
    return (datetime.date.fromisoformat(now[:10]) + datetime.timedelta(days=n)).isoformat()


WANT = want(YESTERDAY)


def steps(span):
    """R24: --backfill-days 7, 14, 21, ... up to the line's span, the last step exact."""
    return list(range(7, span, 7)) + [span]


def span_of(m, now=NOW):
    return (datetime.date.fromisoformat(now[:10]) - datetime.date.fromisoformat(r6_check.REVENUE[m])).days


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

    def test_terminal_split_from_the_row_detail_r31(self):
        """R31: the Terminal row's amount is value / price (SOL part + USDC leg); scoping compares the SOL part parsed from
        the detail, the halves take the SOL part only, and the split is printed."""
        rows = acc_rows()
        for x in rows["rows"]:
            if x["metric_key"] == "flow_usd.terminal_fees" and x["day"] == "2026-12-05":
                x["value"] = 443.687447851 * SOL_USD + 9365.510495
                x["amount"] = x["value"] / SOL_USD
                x["source_detail"] = ("pump terminal fees (...): days 2026-12-05; 2026-12-05: sol_part 443.687447851 SOL ($44368.74), "
                                      "usdc 9365.510495 (ΔUSDC account 919.421029; forwarded 899bwzif… 8446.089466, Y112HnGY… 0; direct 919.421029; "
                                      "3 swaps 150.000318 SOL → 8446.089466 USDC; forwards 61UYt1b8…); 56 RPC requests; limit: ...")
        rc, out, err = self.run_cli(rows, acc_dl())
        self.assertEqual(rc, 0, out + err)
        self.assertIn("terminal 443.687 vs 443.687 (+0.00%)", out)  # the SOL part, not the amount (537.343)
        self.assertIn("2026-12-05: PumpSwap 170,000 vs 180,000 (-5.56%); Terminal 53,734 vs 30,010 (+79.05%)", out)
        self.assertIn("Terminal split (R31", out)
        self.assertIn("  2026-12-05: SOL part 44,369 + USDC leg 9,366 = 53,734", out)
        # Halves unchanged by the USDC leg: 500,000 vs (683,918 + 170,000 + 44,369) / 2 = 449,143.
        self.assertRegex(out, r"2026-12-05: burn vs halves \+11\.32%")
        rc, out, err = self.run_cli(acc_rows(), acc_dl())
        self.assertNotIn("Terminal split", out)  # rows without the split: as before

    def test_mayhem_sol_drop_from_the_row_detail_r34(self):
        """R34: the Mayhem row's amount is value / price (SOL drop + its USDC sweep); scoping compares the SOL drop parsed
        from the detail (`<d> tx <sig> <lamports> lamports (`), the amount on a row without it."""
        rows = acc_rows()
        for x in rows["rows"]:
            if x["metric_key"] == "flow_usd.mayhem_fees" and x["day"] == "2026-12-05":
                x["value"] = 758.679885741 * SOL_USD + 294.73
                x["amount"] = x["value"] / SOL_USD
                x["source_detail"] = ("pump mayhem fees (...): days 2026-12-05; already stored: none; 2026-12-05 tx 4XLd6af2 758679885741 lamports "
                                      "(agent nets 758679873403, fee 12338) + 294.73 USDC in 1 USDC sweep (4BxBev6A); reserved list = Global at slot 1; 9 RPC requests")
        rc, out, err = self.run_cli(rows, acc_dl())
        self.assertEqual(rc, 0, out + err)
        self.assertIn("mayhem 758.680 vs 758.680 (+0.00%, +0.00 ATA rents)", out)  # the SOL drop, not the amount (761.627)
        # A row whose detail has no drop: its amount, as before.
        self.assertIn("mayhem 895.677 vs 895.673 (+0.00%, +2.00 ATA rents)", out)
        r = r6_acceptance.compare(r6_acceptance.rows_days(rows, "r"), r6_acceptance.dl_days(acc_dl(), "dl"), "2026-12-03", "2026-12-05")
        by = {x["day"]: x for x in r["days"]}
        self.assertEqual(by["2026-12-05"]["scoping"]["mayhem"]["orion"], 758.679885741)
        self.assertAlmostEqual(by["2026-12-05"]["values"]["mayhem"], 758.679885741 * SOL_USD + 294.73)

    def test_mayhem_sol_drop_parsed_on_early_and_late_days_r35_r36(self):
        """R35 review M1 / R36: an early or late day's detail still yields its SOL drop: the time note now sits after
        "(agent nets ...)", and a row stored by the R35 release (note before it) parses too."""
        base = "pump mayhem fees (...): days 2026-12-05; already stored: none; "
        tail = " + 294.73 USDC in 1 USDC sweep (4BxBev6A); reserved list = Global at slot 1; 9 RPC requests"
        details = {
            "early (R36)": base + "2026-12-05 tx 4XLd6af2 758679885741 lamports (agent nets 758679873403, fee 12338), at 2026-12-05T23:59:59Z, 1 s early (R36)" + tail,
            "late (R35, now)": base + "2026-12-05 tx 4XLd6af2 758679885741 lamports (agent nets 758679873403, fee 12338), at 2026-12-06T00:00:04Z, 4 s late (R35)" + tail,
            "late (R35 release)": base + "2026-12-05 tx 4XLd6af2 758679885741 lamports at 2026-12-06T00:00:04Z, 4 s late (R35) (agent nets 758679873403, fee 12338)" + tail,
        }
        for name, detail in details.items():
            with self.subTest(name):
                rows = acc_rows()
                for x in rows["rows"]:
                    if x["metric_key"] == "flow_usd.mayhem_fees" and x["day"] == "2026-12-05":
                        x["value"] = 758.679885741 * SOL_USD + 294.73
                        x["amount"] = x["value"] / SOL_USD
                        x["source_detail"] = detail
                got = r6_acceptance.rows_days(rows, "r")["flow_usd.mayhem_fees"]["2026-12-05"]
                self.assertEqual(got["solPart"], 758.679885741)
                rc, out, err = self.run_cli(rows, acc_dl())
                self.assertEqual(rc, 0, out + err)
                self.assertIn("mayhem 758.680 vs 758.680 (+0.00%, +0.00 ATA rents)", out)

    def test_pass_prints_lines_coverage_children_and_scoping(self):
        rc, out, err = self.run_cli(acc_rows(), acc_dl())
        self.assertEqual(rc, 0, out + err)
        # 12-05: curve 683,918 + 150,000 + 20,000 + 75,868 + 44,369 + 169,613 = 1,143,768 vs DefiLlama 1,160,010.
        self.assertRegex(out, r"2026-12-05\s+683,918\s+150,000\s+20,000\s+75,868\s+44,369\s+169,613\s+1,143,768\s+1,160,010\s+98\.6%")
        self.assertIn("2026-12-05: PumpSwap 170,000 vs 180,000 (-5.56%); Terminal 44,369 vs 30,010 (+47.85%)", out)
        self.assertIn("curve+mayhem+app 929,399 vs pump.fun+Mobile App 950,000 (-2.17%)", out)
        self.assertIn("curve 6,839.180 vs 6,839.180 (+0.00%)", out)
        self.assertIn("mayhem 758.680 vs 758.680 (+0.00%, +0.00 ATA rents)", out)
        self.assertIn("mayhem 895.677 vs 895.673 (+0.00%, +2.00 ATA rents)", out)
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

    def test_mayhem_scoping_is_the_fixtures_reserved_drop_to_the_lamport(self):
        # Ruling R18: the reserved recipients' drop (= the agent's inflow + the sweep tx's fee), read from the sweep
        # fixtures (tests/fixtures/pump/tx/mayhem_sweep_at_<d+1>T00Z.json: fees of day d).
        fx = HERE.parent.parent / "tests" / "fixtures" / "pump" / "tx"
        for d in ("2026-12-03", "2026-12-04", "2026-12-05"):
            doc = json.loads((fx / f"mayhem_sweep_at_{day_of(d, 1)}T00Z.json").read_text())
            meta = doc.get("result", doc)["meta"]
            drop = -sum(b - a for a, b in zip(meta["preBalances"], meta["postBalances"]) if b < a)
            self.assertEqual(round(r6_acceptance.SCOPING["mayhem"][d] * 1e9), drop, d)
            self.assertNotIn(d, r6_acceptance.MAYHEM_ROUNDED)
        self.assertEqual(r6_acceptance.SCOPING["mayhem"]["2026-12-03"], 723.692717337)

    def test_a_rounded_mayhem_figure_has_no_rent_reading(self):
        with mock.patch.dict(r6_acceptance.SCOPING["mayhem"], {"2026-12-04": 895.67}), \
                mock.patch.object(r6_acceptance, "MAYHEM_ROUNDED", frozenset({"2026-12-04"})):
            r = r6_acceptance.compare(r6_acceptance.rows_days(acc_rows(), "r"), r6_acceptance.dl_days(acc_dl(), "dl"),
                                      "2026-12-03", "2026-12-05")
            by = {x["day"]: x["scoping"]["mayhem"] for x in r["days"]}
            self.assertTrue(by["2026-12-04"]["rounded"])
            self.assertNotIn("rents", by["2026-12-04"])
            self.assertFalse(by["2026-12-03"]["rounded"])
            self.assertIn("rents", by["2026-12-03"])
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                r6_acceptance.print_text(r)
        self.assertIn("mayhem 895.674 vs 895.670 (+0.00%, rounded scoping figure: no rent reading)", buf.getvalue())
        self.assertIn("mayhem 723.693 vs 723.693 (+0.00%, +0.00 ATA rents)", buf.getvalue())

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
        # PumpSwap starts 2026-11-26, the app fee 2026-10-22: rows absent before then are not missing.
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

    def test_steps_grow_by_seven_days_to_the_lines_span(self):
        now = r6_check.instant(NOW)
        self.assertEqual(r6_check.steps(now, "flow_usd.curve_fees"), [7, 14, 21, 28, 35, 42, 49, 52])
        self.assertEqual(r6_check.steps(now, "flow_usd.app_fees"), [7, 14, 21, 28, 35, 42, 47])
        self.assertEqual(r6_check.steps(now, "flow_usd.pumpswap_fees_usdc"), [7, 12])
        # A 44-day line: the app fee (started 2026-10-22) on 2026-12-05.
        self.assertEqual(r6_check.steps(r6_check.instant("2026-12-05T15:00:00Z"), "flow_usd.app_fees"), [7, 14, 21, 28, 35, 42, 44])
        self.assertEqual(r6_check.steps(r6_check.instant("2026-11-30T15:00:00Z"), "flow_usd.pumpswap_fees_sol"), [4])
        for m in REVENUE:
            self.assertEqual(r6_check.steps(now, m), steps(span_of(m)))

    def test_fit_estimates_one_step_and_yesterday(self):
        d = Path(tempfile.mkdtemp(prefix="r6-fit-"))
        self.addCleanup(shutil.rmtree, d)
        # Stored: the last 3 nights. Step 7 reads 12-01..12-04 + yesterday (5 days), step 14 the 7 days before + yesterday.
        (d / "days.json").write_text(json.dumps(Backfill.days_rows({"flow_usd.app_fees": WANT["flow_usd.app_fees"][-3:]})))
        run = lambda n, now=NOW: subprocess.run([sys.executable, str(HERE / "r6_check.py"), "fit", "prod", now, str(d / "days.json"),
                                                 "flow_usd.app_fees", str(n)], capture_output=True, text=True,
                                                env=dict(os.environ, R6_RATE="8"))
        p = run(7)
        self.assertEqual(p.returncode, 0, p.stdout)
        self.assertIn("fit ok (flow_usd.app_fees --backfill-days 7: 5 day(s) x ~4500 calls at 8/s = ~0.8 h", p.stdout)
        p = run(14)
        self.assertIn("fit ok (flow_usd.app_fees --backfill-days 14: 8 day(s) x ~4500 calls at 8/s = ~1.2 h", p.stdout)
        p = run(47)  # 42 -> 47: 10-22 .. 10-26
        self.assertIn("--backfill-days 47: 6 day(s)", p.stdout)
        # 8 days x 4500 calls at 8/s = 1.25 h: from 19:45 UTC it would run past prod's backfill gate (20:45 UTC).
        p = run(14, "2026-12-08T19:45:00Z")
        self.assertEqual(p.returncode, 1, p.stdout)
        self.assertIn("STOP: flow_usd.app_fees --backfill-days 14: 8 day(s) x ~4500 calls at 8/s = ~1.2 h, past the backfill gate", p.stdout)
        p = run(10)
        self.assertEqual(p.returncode, 1, p.stdout)
        self.assertIn("is not a step of flow_usd.app_fees (7, 14, 21, 28, 35, 42, 47)", p.stdout)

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
    def sol_rows(short=(), y=YESTERDAY):
        return {"rows": [{"day": d, "n": 20 if d in short else 24} for d in day_range("2026-10-16", y)]}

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

    @staticmethod
    def step_call(m, n):
        return ("job", "run-now", "backfill", "pump", "--metrics", m, "--backfill-days", str(n))

    def step_id(self, m, n):
        return 1000 + 100 * REVENUE.index(m) + n

    def world(self, before=None, after=None, llama=552, burn=363, burn_superseded=0, anomalies=(), purged=False,
              sol_short=("2026-10-16",), sol_short_after=(), hole=True, hole_after=False, now=NOW, active=()):
        """A fake prod on the R6 release: prices to fill, revenue lines with their last three nights only, the burn pair
        without the 11-30 USD row, the DefiLlama rows to purge; `active`: the `jobs` list the duplicate guard reads."""
        y, today = day_of(now, -1), day_of(now)
        w = want(y)
        if before is None:
            before = {m: [d for d in w[m] if d >= day_of(now, -3)] for m in REVENUE}
            before["flow_usd.buyback"] = [d for d in w["flow_usd.buyback"] if d != "2026-11-30"]
            before["flow_tokens.buyback"] = w["flow_tokens.buyback"]
        after = after if after is not None else w
        self.put("sql-ro_sol_hours.1", self.sol_rows(sol_short, y))
        self.put("sql-ro_sol_hours.2", self.sol_rows(sol_short_after, y))
        self.put("sql-ro_pump_hole.1", {"rows": [{"n": 0 if hole else 1}]})
        self.put("sql-ro_pump_hole.2", {"rows": [{"n": 0 if hole_after else 1}]})
        self.put("jobs", list(active))
        self.job(("job", "run-now", "backfill-prices", "--from", "2026-10-16", "--to", today, "--refs", SOL), 401, kind_asset=None,
                 result={"op": "prices", "written": {SOL: 1260}})
        self.job(("job", "run-now", "backfill-prices", "--from", "2026-11-30", "--to", "2026-12-01", "--refs", PUMP), 402,
                 kind_asset=None, result={"op": "prices", "written": {PUMP: 1}})
        for m in REVENUE:
            for n in steps(span_of(m, now)):
                self.job(self.step_call(m, n), self.step_id(m, n), polls=1,
                         result={"fetchLines": [f"{m}: ok"], "written": {m: min(7, n)}})
        self.job(("job", "run-now", "backfill", "pump", "--metrics", ",".join(BURN), "--backfill-days",
                  str(r6_check.backfill_days(r6_check.instant(now), "2026-11-29"))), 601,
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
            *[f"job run-now backfill pump --metrics {m} --backfill-days {n}" for m in REVENUE for n in steps(span_of(m))],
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
        self.assertIn("plan ok (flow_usd.mayhem_fees: missing 2026-10-17..2026-12-04 (49); --backfill-days 7 14 21 28 35 42 49 52 "
                      "(2026-10-17..2026-12-07, one job per ~7-day step, ruling R24; stored days are skipped)", out)
        self.assertIn("plan ok (flow_usd.pumpswap_fees_sol: missing 2026-11-26..2026-12-04 (9); --backfill-days 7 12 (2026-11-26", out)
        self.assertIn("queued job 1007 (flow_usd.mayhem_fees --backfill-days 7 of 7..52", out)
        self.assertIn("fit ok (flow_usd.curve_fees --backfill-days 52: 4 day(s)", out)  # 10-17..10-19 + yesterday
        # The duplicate guard reads `jobs` before every queued job.
        for j in jobs:
            i = calls.index(j)
            self.assertEqual(calls[i - 1], "jobs", j)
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
        self.assertEqual(len([c for c in self.calls() if c.startswith("job run-now")]),
                         3 + sum(len(steps(span_of(m))) for m in REVENUE))  # the backfills still ran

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
                         [f"job run-now backfill pump --metrics flow_usd.app_fees --backfill-days {n}" for n in (7, 14, 21, 28, 35, 42, 47)])

    def test_a_44_day_line_is_queued_in_7_day_steps(self):
        now = "2026-12-05T15:00:00Z"  # the app fee (started 2026-10-22): 44 days 10-22..12-04
        w = want("2026-12-04")
        before = {m: w[m] for m in r6_check.METRICS}
        before["flow_usd.app_fees"] = []
        self.world(before=before, hole=False, sol_short=(), now=now)
        rc, out = self.run_script(now=now)
        self.assertEqual(rc, 0, out)
        calls = self.calls()
        jobs = [c for c in calls if c.startswith("job run-now")]
        self.assertEqual(jobs, [f"job run-now backfill pump --metrics flow_usd.app_fees --backfill-days {n}"
                                for n in (7, 14, 21, 28, 35, 42, 44)])
        # Each step waited for (its `jobs --since` reads end with done) before the next is queued.
        for a, b in zip(jobs, jobs[1:]):
            between = calls[calls.index(a) + 1:calls.index(b)]
            self.assertTrue(any(c.startswith("jobs --since") for c in between), between)
        self.assertIn("fit ok (flow_usd.app_fees --backfill-days 7: 7 day(s)", out)
        self.assertIn("fit ok (flow_usd.app_fees --backfill-days 44: 3 day(s)", out)  # 10-22..10-23 + yesterday
        self.assertIn("verify ok", out)

    def test_a_rerun_after_a_kill_requeues_from_the_smallest_window(self):
        m = "flow_usd.mayhem_fees"
        self.world()
        self.job(self.step_call(m, 21), self.step_id(m, 21), status="failed",
                 error="pump: no Mayhem SweepFees in [B(2026-11-18), +60 s) (agent Gygj9QQb...)")
        out = self.stops(f"backfill job {self.step_id(m, 21)} ({m} --backfill-days 21 of 7..52) failed: pump: no Mayhem SweepFees")
        self.assertIn("completed steps are stored", out)
        jobs = [c for c in self.calls() if c.startswith("job run-now")]
        self.assertEqual(jobs[2:], [f"job run-now backfill pump --metrics {m} --backfill-days {n}" for n in (7, 14, 21)])
        self.no_purge()
        # The rerun: steps 7 and 14 stored their days (12-01..12-04, 11-24..11-30); it queues from 7 again.
        mid = {k: list(v) for k, v in {**{x: [d for d in WANT[x] if d >= "2026-12-05"] for x in REVENUE}}.items()}
        mid[m] = [d for d in WANT[m] if d >= "2026-11-24"]
        mid["flow_usd.buyback"] = [d for d in WANT["flow_usd.buyback"] if d != "2026-11-30"]
        mid["flow_tokens.buyback"] = WANT["flow_tokens.buyback"]
        self.world(before=mid, hole=False, sol_short=())
        rc, out = self.run_script()
        self.assertEqual(rc, 0, out)
        jobs = [c for c in self.calls() if c.startswith("job run-now backfill pump --metrics flow_usd.mayhem")]
        self.assertEqual(jobs, [f"job run-now backfill pump --metrics {m} --backfill-days {n}" for n in steps(52)])
        self.assertIn(f"fit ok ({m} --backfill-days 7: 1 day(s)", out)  # stored steps: yesterday only (+ paging)
        self.assertIn(f"fit ok ({m} --backfill-days 14: 1 day(s)", out)
        self.assertIn(f"fit ok ({m} --backfill-days 21: 8 day(s)", out)

    def test_a_pump_backfill_job_already_queued_or_running_stops(self):
        for st in ("queued", "running"):
            self.world(hole=False, sol_short=(), active=[
                {"id": 77, "kind": "backfill", "assetId": "pump", "slot": "2026-12-08T14:00:00.000Z", "status": st},
            ])
            self.stops(f"pump backfill job 77 is already {st} (slot 2026-12-08T14:00:00.000Z)")
            self.assertFalse(any(c.startswith("job run-now") for c in self.calls()), self.calls())
            self.no_purge()
        # Finished pump jobs, a queued prices backfill and a running levels job do not block.
        self.world(hole=False, sol_short=(), active=[
            {"id": 70, "kind": "backfill", "assetId": "pump", "slot": "2026-12-08T10:00:00.000Z", "status": "done"},
            {"id": 71, "kind": "backfill", "assetId": "pump", "slot": "2026-12-08T11:00:00.000Z", "status": "failed"},
            {"id": 72, "kind": "backfill", "assetId": None, "slot": "2026-12-08T12:00:00.000Z", "status": "queued"},
            {"id": 73, "kind": "levels", "assetId": None, "slot": "2026-12-08T14:00:00.000Z", "status": "running"},
        ])
        rc, out = self.run_script()
        self.assertEqual(rc, 0, out)
        self.assertIn("no pump backfill job queued or running", out)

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

    def test_a_llama_dry_run_that_differs_from_sql_ro_stops(self):
        self.world()
        self.put(slug("data", "purge", "pump", "--metrics", LLAMA), {"asset": "pump", "perMetric": self.pm([LLAMA], 551, 132),
                                                                     "exportFile": None, "exportSha256": None, "applied": False})
        self.stops("purge dry run would delete 551 flow_usd.llama_revenue rows, sql-ro counted 552")
        self.assertFalse(any(c.endswith("--yes") for c in self.calls()))
        self.assertNotIn("Purge all", self.run_script()[1])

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
        c = "flow_usd.curve_fees"
        self.job(self.step_call(c, 28), self.step_id(c, 28), status="failed",
                 error="pump: Global buyback_fee_recipients differ from config (rotation?)")
        self.stops(f"backfill job {self.step_id(c, 28)} (flow_usd.curve_fees --backfill-days 28 of 7..52) failed: pump: Global "
                   "buyback_fee_recipients differ from config")
        self.assertNotIn(f"job run-now backfill pump --metrics {c} --backfill-days 35", self.calls())
        self.assertFalse(any("flow_usd.app_fees" in x for x in self.calls() if x.startswith("job run-now")))
        self.no_purge()

    def test_a_job_that_never_ends_stops_after_the_polls(self):
        self.world()
        m = "flow_usd.mayhem_fees"
        self.job(self.step_call(m, 7), self.step_id(m, 7), polls=2)  # still running at the 2nd poll
        self.stops(f"job {self.step_id(m, 7)} ({m} --backfill-days 7 of 7..52) not finished after 2 polls", polls="2")
        self.assertNotIn("job run-now " + " ".join(self.step_call(m, 14)[2:]), self.calls())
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

    def test_a_step_that_would_run_into_a_closed_window_is_not_queued(self):
        # At 8 calls/s from 19:45 UTC an app-fee step (7 days + yesterday x 4500 calls = 1.25 h) would run past prod's
        # backfill gate (20:45 UTC); every curve step (<= 8 days x 3000 = 50 min) fits.
        now = "2026-12-08T19:45:00Z"
        self.world(now=now)
        out = self.stops("flow_usd.app_fees --backfill-days 14: 8 day(s) x ~4500 calls at 8/s = ~1.2 h, past the backfill gate",
                         rate="8", now=now)
        self.assertIn("fit ok (flow_usd.app_fees --backfill-days 7: 5 day(s)", out)
        jobs = [c for c in self.calls() if c.startswith("job run-now backfill pump")]
        self.assertIn("job run-now backfill pump --metrics flow_usd.curve_fees --backfill-days 52", jobs)
        self.assertEqual([c for c in jobs if "app_fees" in c], ["job run-now backfill pump --metrics flow_usd.app_fees --backfill-days 7"])
        self.no_purge()
        # Every step at 15:00 UTC at 8/s fits (the largest, app fee, 1.25 h).
        self.world()
        rc, out = self.run_script(rate="8")
        self.assertEqual(rc, 0, out)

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
    """The R6 gate (Task 10, RET-273): PUMP's exact paths from the prod-copy proof, nothing for the 12 other assets.

    fixtures/r6/ holds the proof's PUMP reports at D 2026-12-06 and D-91 2026-09-06: old (orion-2026.12.07.1), newpre
    (the branch before the backfill and purge), new (after them) and rerun2-new (Terminal/Mayhem re-measured at dc0a230).
    Their flatdiffs with an empty allowlist are the recorded diff/pump*.json and diff/pre-pump*.json."""

    FIX = HERE / "fixtures" / "r6"
    PAIRS = [("old/pump.json", "new/pump.json"), ("old/pump-91.json", "new/pump-91.json"),
             ("old/pump.json", "newpre/pump.json"), ("old/pump-91.json", "newpre/pump-91.json"),
             ("old/pump.json", "rerun2-new/pump.json"), ("old/pump-91.json", "rerun2-new/pump-91.json")]
    OTHERS = ["aero", "cake", "crv", "cvxcrv", "hype", "link", "lit", "sdcrv", "sky", "uni", "vvv", "ycrv"]

    def setUp(self):
        self.allow = flatdiff.load_allowlist(HERE / "r6-allowlist.json")

    def flatdiff(self, old, new, asset="pump"):
        new = self.at_qe_start(new) if asset == "pump" else new
        return subprocess.run([sys.executable, str(HERE / "flatdiff.py"), str(old), str(new), "--allow",
                               str(HERE / "r6-allowlist.json"), "--asset", asset, "--json"], capture_output=True, text=True)

    def at_qe_start(self, path):
        # The proof recorded the app line at its first start, 2026-10-20; Q-E moved it to 2026-10-22. Its `started` is the
        # only app path pinned to a value that the move changes (the figures it weights are unbounded entries), so the
        # recorded report is read with today's start.
        rep = json.loads(Path(path).read_text())
        app = [l for l in rep["incomeStatement"]["revenue"]["lines"] if l["id"] == "app"]
        if not app or app[0]["started"] != "2026-10-20":
            return path
        app[0]["started"] = "2026-10-22"
        d = Path(tempfile.mkdtemp(prefix="r6-qe-"))
        self.addCleanup(shutil.rmtree, d)
        (d / Path(path).name).write_text(json.dumps(rep))
        return d / Path(path).name

    def test_pump_only_exact_paths_each_with_a_why(self):
        self.assertEqual(list(self.allow), ["pump"])
        globs = [e["glob"] for e in self.allow["pump"]]
        self.assertEqual(len(globs), len(set(globs)))
        for e in self.allow["pump"]:
            self.assertNotIn("*", e["glob"], "exact paths only: no two entries overlap (T9 review minor 6)")
            self.assertNotIn("todo", e, e["glob"])
            self.assertTrue(e["reason"].startswith("R6 class "), e["glob"])

    def test_no_entry_matches_another_entrys_path(self):
        globs = [e["glob"] for e in self.allow["pump"]]
        for g in globs:
            self.assertEqual([h for h in globs if flatdiff.glob_match(h, g)], [g])

    def test_covers_every_recorded_pump_diff_and_nothing_more(self):
        seen = set()
        for o, n in self.PAIRS:
            p = self.flatdiff(self.FIX / o, self.FIX / n)
            self.assertEqual(p.returncode, 0, f"{o} -> {n}: {p.stdout[-2000:]}")
            res = json.loads(p.stdout)
            self.assertTrue(res["diffs"])
            if not n.startswith("rerun2"):
                seen |= {d["path"] for d in res["diffs"]}
        # Every entry is a path one of the four recorded proof diffs showed (219), and every such path has its entry.
        self.assertEqual(seen, {e["glob"] for e in self.allow["pump"]})
        self.assertEqual(len(seen), 219)

    def test_pins_fail_closed(self):
        d = Path(tempfile.mkdtemp(prefix="r6-al-"))
        try:
            new = json.loads((self.FIX / "new" / "pump.json").read_text())
            new["incomeStatement"]["revenue"]["lines"][0]["started"] = "2026-10-18"
            (d / "n.json").write_text(json.dumps(new))
            p = self.flatdiff(self.FIX / "old" / "pump.json", d / "n.json")
            self.assertEqual(p.returncode, 1, p.stdout)
            self.assertEqual(json.loads(p.stdout)["unallowed"], ["incomeStatement.revenue.lines[id=curve].started"])
        finally:
            shutil.rmtree(d)

    def test_started_pins_are_todays_config(self):
        # Each pinned `started` is the line's `started` in today's pump.yaml (Q-E moved the app line's to 2026-10-22).
        yaml_text = (HERE.parent.parent / "assets" / "pump.yaml").read_text()
        today = dict(re.findall(r'- \{ id: (\w+),.*started: "([0-9-]+)" \}', yaml_text))
        pinned = {e["glob"].split("[id=")[1].split("]")[0]: e["new"] for e in self.allow["pump"]
                  if e["glob"].startswith("incomeStatement.revenue.lines[") and e["glob"].endswith("].started") and "new" in e}
        self.assertEqual(pinned["app"], "2026-10-22")
        self.assertEqual(pinned, {k: today[k] for k in pinned})

    def test_label_pins_are_todays_config(self):
        yaml_text = (HERE.parent.parent / "assets" / "pump.yaml").read_text()
        pinned = [e for e in self.allow["pump"] if e["glob"].endswith(".label") and "new" in e]
        self.assertEqual(len(pinned), 4)
        for e in pinned:
            self.assertIn(f'label: "{e["new"]}"', yaml_text, e["glob"])

    def test_nothing_allowed_for_the_other_assets(self):
        d = Path(tempfile.mkdtemp(prefix="r6-al-"))
        try:
            old = json.loads((self.FIX / "old" / "pump.json").read_text())
            new = json.loads((self.FIX / "new" / "pump.json").read_text())
            for a in self.OTHERS:
                old["asset"] = new["asset"] = a
                (d / "o.json").write_text(json.dumps(old))
                (d / "n.json").write_text(json.dumps(new))
                p = self.flatdiff(d / "o.json", d / "n.json", a)
                self.assertEqual(p.returncode, 1, a)
                res = json.loads(p.stdout)
                self.assertEqual(len(res["unallowed"]), len(res["diffs"]), a)
                self.assertEqual(len(res["diffs"]), 182, a)
        finally:
            shutil.rmtree(d)


if __name__ == "__main__":
    unittest.main()
