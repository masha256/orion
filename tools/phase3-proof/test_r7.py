"""Tests of r7-backfill.sh and r7_check.py (Phase 3 R7: CRV vote incentives) in --fake mode: no ssh, every remote call reads
a file this test writes (r3-lib.sh's slug rule).

    python3 -m unittest tools/phase3-proof/test_r7.py
"""
import datetime
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import r7_check  # noqa: E402

NOW = "2026-12-28T15:00:00Z"  # 07:00 PST: clear of the RPC quiet windows and of both envs' backfill gates
TODAY, YESTERDAY = "2026-12-28", "2026-12-27"
FIRST = "2026-06-21"  # TODAY - 190
METRIC = "flow_usd.vote_incentives"
REFS = list(r7_check.REFS)
STEPS = [30, 60, 91, 120, 150, 190]
FAILED = "event_sum:day_failed"


def add(day, n):
    return (datetime.date.fromisoformat(day) + datetime.timedelta(days=n)).isoformat()


def span(a, b):
    out = []
    while a <= b:
        out.append(a)
        a = add(a, 1)
    return out


def last(n, end=YESTERDAY):
    return span(add(end, 1 - n), end)


def slug(*words):
    words = ["refs" if w.startswith("eip155:") else w for w in words]  # as r7-backfill.sh's fake mode
    return "".join(c if (c.isalnum() and c.isascii()) or c in "._=-" else "-" for c in "_".join(words))


PRICES_JOB = ("job", "run-now", "backfill-prices", "--from", FIRST, "--to", TODAY, "--refs", ",".join(REFS))


def step_job(n):
    return ("job", "run-now", "backfill", "crv", "--metrics", METRIC, "--backfill-days", str(n))


class Script(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="r7-test-"))
        self.addCleanup(shutil.rmtree, self.tmp)
        self.home, self.fake = self.tmp / "home", self.tmp / "fake"
        self.home.mkdir()
        self.fake.mkdir()
        self.slots = 0

    def put(self, name, obj, exit_code=None):
        (self.fake / f"{name}.json").write_text(json.dumps(obj))
        if exit_code is not None:
            (self.fake / f"{name}.exit").write_text(str(exit_code))

    @staticmethod
    def hours(short=(), refs=REFS, first="2026-06-17"):
        """24 hours a day from the refs' valid_from to yesterday, 15 today (00..14); `short`: {(ref, day): n}."""
        short = dict(short)
        return {"rows": [{"ref": r, "day": d, "n": short.get((r, d), 15 if d == TODAY else 24)} for r in refs for d in span(first, TODAY)
                         if short.get((r, d), 1) != 0]}

    @staticmethod
    def day_rows(stored, n=1, pmax=1.0, nocov=0):
        return {"rows": [{"day": d, "n": n, "pmin": 1.0, "pmax": pmax, "nocov": nocov} for d in sorted(stored)]}

    @staticmethod
    def anomaly(days=(), id_=88, status="open", key=FAILED):
        return {"id": id_, "assetId": "crv", "kind": "cross_check_mismatch", "metricKey": METRIC, "dedupeKey": key, "severity": "advisory",
                "status": status, "detail": {"days": [{"day": d, "reason": f"logs of {d} refused"} for d in days]}}

    def job(self, call, job_id, status="done", asset="crv", error=None, polls=1, result=None):
        self.slots += 1
        slot = f"2026-12-28T15:{self.slots:02d}:00.000Z"
        j = {"id": job_id, "kind": "backfill", "assetId": asset, "slot": slot, "status": "queued", "lastError": None, "result": None,
             "startedAt": "2026-12-28T15:00:00.000Z", "endedAt": "2026-12-28T15:12:00.000Z"}
        self.put(slug(*call), j)
        js = slug("jobs", "--since", slot)
        for i in range(1, polls + 1):
            self.put(f"{js}.{i}", [dict(j, status="running")])
        self.put(f"{js}.{polls + 1}", [dict(j, status=status, lastError=error, result=result or {"written": {METRIC: 1}, "fetchLines": []})])

    def world(self, before=(), after=None, hours_before=None, hours_after=None, active=(), anomalies=()):
        """An env on the R7 release: `before` the stored days, `after[k]` those after the k-th claims job that runs."""
        self.put("sql-ro_price_hours.1", hours_before if hours_before is not None else self.hours(first=add(TODAY, -2)))
        self.put("sql-ro_price_hours", hours_after if hours_after is not None else self.hours())
        self.put("jobs", list(active))
        self.put("data_anomalies_crv", list(anomalies))
        self.job(PRICES_JOB, 400, asset=None, result={"op": "prices", "rows": {}, "missing": {}})
        self.put("sql-ro_days.1", self.day_rows(before))
        for i, n in enumerate(STEPS):
            self.job(step_job(n), 500 + n)
        after = after if after is not None else [last(n) for n in STEPS]
        for i, d in enumerate(after):
            self.put(f"sql-ro_days.{i + 2}", self.day_rows(d))

    def run_script(self, *args, env="prod", now=NOW, polls="5"):
        e = dict(os.environ, HOME=str(self.home), R7_NOW=now, R7_POLLS=polls)
        p = subprocess.run(["bash", str(HERE / "r7-backfill.sh"), env, *args, "--fake", str(self.fake)], stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, env=e, timeout=120)
        return p.returncode, p.stdout + p.stderr

    def calls(self, env="prod"):
        f = self.home / f"r7-fake-{env}" / ".fake" / "r7-backfill" / "commands.log"
        return f.read_text().splitlines() if f.exists() else []

    def queued(self):
        return [c for c in self.calls() if c.startswith("job run-now")]

    def stops(self, reason, **kw):
        rc, out = self.run_script(**kw)
        self.assertEqual(rc, 1, out)
        lines = [x for x in out.splitlines() if x.startswith("STOP: ")]
        self.assertEqual(len(lines), 1, out)
        self.assertIn(reason, lines[0])
        return out


class Backfill(Script):
    def test_prices_then_the_growing_steps_then_go(self):
        self.world()
        rc, out = self.run_script()
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.queued(), [" ".join(PRICES_JOB)] + [" ".join(step_job(n)) for n in STEPS])
        calls = self.calls()
        first_claims = calls.index(" ".join(step_job(30)))
        self.assertLess(max(i for i, c in enumerate(calls) if c == "sql-ro price_hours"), first_claims)
        for q in self.queued():
            self.assertEqual(calls[calls.index(q) - 1], "jobs")  # the duplicate guard
        for a, b in zip(STEPS, STEPS[1:]):  # each step waited for, counted and its anomalies read before the next
            between = calls[calls.index(" ".join(step_job(a))) + 1:calls.index(" ".join(step_job(b)))]
            self.assertTrue(any(c.startswith("jobs --since") for c in between))
            self.assertIn("sql-ro days", between)
            self.assertIn("data anomalies crv", between)
        self.assertIn(f"prices ok (10 refs, every hour {FIRST}T00:00Z..2026-12-28T14:00Z)", out)
        self.assertIn("step 91 ok (91 days 2026-09-28..2026-12-27 stored)", out)
        self.assertIn("GO: 91 consecutive days 2026-09-28..2026-12-27", out)
        self.assertIn("took 12 min", out)
        self.assertIn("r7-backfill done on prod", out)

    def test_it_never_purges_deploys_or_edits(self):
        self.world()
        self.run_script()
        for c in self.calls():
            self.assertRegex(c, r"^(sql-ro|jobs|job run-now backfill|data anomalies crv)")
        code = [x for x in (HERE / "r7-backfill.sh").read_text().splitlines() if not x.lstrip().startswith("#")]
        for word in ("purge", "deploy.sh", "rollback", ".env", "resolve ", "reject "):
            self.assertFalse([x for x in code if word in x and "echo" not in x and "stop " not in x], word)
        ssh = [x for x in code if x.strip().startswith("ssh ")]
        self.assertEqual(len(ssh), 1)
        self.assertIn("ssh -n ", ssh[0])

    def test_a_rerun_with_everything_stored_queues_nothing(self):
        self.world(before=last(190), hours_before=self.hours())
        rc, out = self.run_script()
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.queued(), [])
        self.assertIn("GO: 91 consecutive days", out)

    def test_a_rerun_resumes_at_the_first_incomplete_step(self):
        self.world(before=last(91), hours_before=self.hours(), after=[last(120), last(150), last(190)])
        rc, out = self.run_script()
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.queued(), [" ".join(step_job(n)) for n in (120, 150, 190)])

    def test_a_hole_in_an_early_window_is_refilled_there(self):
        self.world(before=[d for d in last(190) if d != "2026-12-10"], hours_before=self.hours(), after=[last(190)])
        rc, out = self.run_script()
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.queued(), [" ".join(step_job(30))])

    def test_prices_still_missing_stop_before_any_claims_job(self):
        for what, h in {"a short day": self.hours({(REFS[3], "2026-08-01"): 23}), "an absent day": self.hours({(REFS[3], "2026-08-01"): 0}),
                        "an absent ref": self.hours(refs=REFS[:3] + REFS[4:])}.items():
            with self.subTest(what):
                self.world(hours_after=h)
                out = self.stops("price hours missing after the prices job: ")
                self.assertIn(r7_check.REFS[REFS[3]], out)
                self.assertEqual(self.queued(), [" ".join(PRICES_JOB)])

    def test_todays_hours_count_too(self):
        self.world(hours_after=self.hours({(REFS[0], TODAY): 14}))
        self.stops(f"USDC 1 h short ({TODAY})")

    def test_a_job_that_is_done_but_failed_days_stops_with_the_reasons(self):
        self.world(after=[[d for d in last(30) if d != "2026-12-10"]], anomalies=[self.anomaly(["2026-12-10"])])
        out = self.stops("step 30: 1 day(s) not stored: 2026-12-10")
        self.assertIn("2026-12-10: logs of 2026-12-10 refused", out)
        self.assertIn("anomaly #88", out)
        self.assertEqual(self.queued()[1:], [" ".join(step_job(30))])

    def test_failed_days_without_an_open_anomaly_point_at_an_acknowledged_one(self):
        self.world(after=[last(29)])
        self.assertIn("data anomalies crv --all", self.stops("step 30: 1 day(s) not stored"))

    def test_an_open_day_failed_whose_days_are_stored_is_a_note_to_resolve(self):
        self.world(before=last(190), hours_before=self.hours(), anomalies=[self.anomaly(["2026-12-10"])])
        rc, out = self.run_script()
        self.assertEqual(rc, 0, out)
        self.assertIn('NOTE: anomaly #88 event_sum:day_failed is open though its days are stored: `resolve 88 "<why>"`, never `ack`', out)

    def test_other_open_warnings_are_listed(self):
        self.world(before=last(190), hours_before=self.hours(), anomalies=[self.anomaly(key="event_sum:non_holder_claim:0xabc", id_=90)])
        rc, out = self.run_script()
        self.assertEqual(rc, 0, out)
        self.assertIn("NOTE: anomaly #90 event_sum:non_holder_claim:0xabc is open: read it", out)

    def test_a_doubled_a_longer_or_a_bare_row_stops(self):
        for kw, text in (({"n": 2}, "more than one active row"), ({"pmax": 7.0}, "not one day long"), ({"nocov": 1}, "no stored breakdown")):
            with self.subTest(text):
                self.world(before=(), hours_before=self.hours())
                self.put("sql-ro_days.2", self.day_rows(last(30), **kw))
                self.stops(text)

    def test_a_failed_job_stops_and_nothing_follows(self):
        self.world()
        self.job(step_job(60), 560, status="failed", error="fetch_failed: no_rpc_url ORION_ARB_RPC_URL")
        self.stops("job 560 (claims, 60 days) failed: fetch_failed: no_rpc_url ORION_ARB_RPC_URL")
        self.assertEqual(self.queued()[-1], " ".join(step_job(60)))

    def test_a_job_that_never_ends_stops_after_the_polls(self):
        self.world(hours_before=self.hours())
        self.job(step_job(30), 530, polls=3)
        self.stops("job 530 (claims, 30 days) not finished after 2 polls", polls="2")

    def test_a_backfill_already_queued_or_running_stops(self):
        for asset in ("crv", None):
            for st in ("queued", "running"):
                self.world(active=[{"id": 77, "kind": "backfill", "assetId": asset, "slot": "2026-12-28T14:00:00.000Z", "status": st}])
                self.stops(f"backfill job 77 is already {st}")
                self.assertEqual(self.queued(), [])

    def test_the_old_release_refuses(self):
        self.world()
        self.put(slug(*PRICES_JOB), {"error": {"code": "invalid_backfill_params", "message": "ref is not in prices.yaml"}}, exit_code=1)
        self.stops("not on the R7 release yet")
        self.world(hours_before=self.hours())
        self.put(slug(*step_job(30)), {"error": {"code": "invalid_backfill_params", "message": "metric not defined"}}, exit_code=1)
        self.stops("not on the R7 release yet")

    def test_closed_windows(self):
        self.world()
        self.stops("inside the backfill gate (prod nightly 00:45 UTC", now="2026-12-28T22:00:00Z")
        self.stops("inside the RPC quiet window 05:00-06:30 PT", now="2026-12-28T13:30:00Z")
        self.assertEqual(self.calls(), [])

    def test_a_dead_read_stops(self):
        self.world()
        self.put("sql-ro_price_hours.1", {"error": {"code": "query_failed"}}, exit_code=1)
        self.stops("sql-ro price_hours exit 1")

    def test_usage(self):
        self.world()
        for args, env in (((), "dev"), (("--expect-purge", "77"), "prod"), (("extra",), "prod")):
            rc, out = self.run_script(*args, env=env)
            self.assertEqual(rc, 1, out)
            self.assertEqual(self.calls(), [])


class Check(Script):
    """--check: the go/no-go before the nightly, readable while the backfill gate is closed."""

    def check(self, stored, now=NOW, env="prod", rows=None):
        self.put("sql-ro_days", rows if rows is not None else self.day_rows(stored))
        self.put("data_anomalies_crv", [])
        return self.run_script("--check", now=now, env=env)

    def test_go_queues_nothing(self):
        rc, out = self.check(last(91), now="2026-12-28T22:00:00Z")  # inside prod's gate
        self.assertEqual(rc, 0, out)
        self.assertIn("GO: 91 consecutive days 2026-09-28..2026-12-27", out)
        self.assertIn("growth is blank until 182 days", out)
        self.assertEqual(self.calls(), ["sql-ro days", "data anomalies crv"])

    def test_182_days_give_growth(self):
        rc, out = self.check(last(190))
        self.assertEqual(rc, 0, out)
        self.assertIn("182 days stored: growth too", out)

    def test_no_go(self):
        for stored, text in ((last(90), "2026-09-28"), ([d for d in last(190) if d != "2026-11-11"], "2026-11-11"), (last(91)[:-1], "2026-12-27"),
                             ([], "2026-09-28..2026-12-27 (91)")):
            rc, out = self.check(stored)
            self.assertEqual(rc, 1, out)
            self.assertIn("NO-GO: ", out)
            self.assertIn(text, out)
            self.assertIn("deploy.sh prod --rollback", out)
            self.assertNotIn("\nGO:", out)

    def test_a_row_that_is_not_right_is_no_go(self):
        rc, out = self.check([], rows=self.day_rows(last(190), n=2))
        self.assertEqual(rc, 1, out)
        self.assertIn("more than one active row", out)

    def test_after_midnight_the_nightly_itself_reads_yesterday(self):
        # Stage's nightly 12-29 02:45Z reports 12-28 and reads it itself: before that slot, 12-27 is the last day due.
        rc, out = self.check(last(91), now="2026-12-29T01:30:00Z", env="stage")
        self.assertEqual(rc, 0, out)
        rc, out = self.check(last(91), now="2026-12-29T01:30:00Z", env="prod")  # prod's slot (00:45Z) has passed
        self.assertEqual(rc, 1, out)


class FakeAndReal(Script):
    """A fake run cannot be taken for a real one, nor touch its files."""

    def real(self, *args, **extra):
        """No --fake: `ssh` is a stub that logs the call and fails, so nothing leaves this machine."""
        bin_ = self.tmp / "bin"
        bin_.mkdir(exist_ok=True)
        (bin_ / "ssh").write_text(f'#!/bin/sh\necho "$*" >> "{self.tmp}/ssh.log"\nexit 1\n')
        (bin_ / "ssh").chmod(0o755)
        e = {k: v for k, v in os.environ.items() if k not in ("R7_NOW", "R7_POLLS")}
        e.update(HOME=str(self.home), PATH=f"{bin_}:{os.environ['PATH']}", **extra)
        p = subprocess.run(["bash", str(HERE / "r7-backfill.sh"), "prod", *args], stdin=subprocess.DEVNULL, capture_output=True, text=True, env=e, timeout=60)
        return p.returncode, p.stdout + p.stderr, (self.tmp / "ssh.log").exists()

    def verdicts(self, out):
        return [x for x in out.splitlines() if re.search(r"\bGO: |r7-backfill done", x)]

    def test_a_fake_run_says_so_first_and_in_every_verdict(self):
        self.world()
        rc, out = self.run_script()
        self.assertEqual(rc, 0, out)
        self.assertRegex(out.splitlines()[0], r"^FAKE RUN: no env was read")
        self.assertEqual(len(self.verdicts(out)), 2)
        for x in self.verdicts(out):
            self.assertTrue(x.startswith("FAKE "), x)
        self.assertNotIn("paste", out)

    def test_a_fake_no_go(self):
        self.put("sql-ro_days", self.day_rows([]))
        self.put("data_anomalies_crv", [])
        rc, out = self.run_script("--check")
        self.assertEqual(rc, 1, out)
        self.assertRegex(out.splitlines()[0], r"^FAKE RUN")
        self.assertTrue(self.verdicts(out)[0].startswith("FAKE NO-GO: "), out)

    def test_a_fake_run_leaves_the_real_work_directory_alone(self):
        real = self.home / "r7-prod"
        real.mkdir()
        (real / "days.json").write_text("the real run's")
        self.world()
        self.assertEqual(self.run_script()[0], 0)
        self.assertEqual([p.name for p in real.iterdir()], ["days.json"])
        self.assertEqual((real / "days.json").read_text(), "the real run's")

    def test_a_real_run_refuses_a_fixed_now(self):
        for now in (NOW, ""):
            for args in ((), ("--check",)):
                rc, out, called = self.real(*args, R7_NOW=now)
                self.assertEqual(rc, 1, out)
                self.assertIn("STOP: R7_NOW is set: it is for --fake only", out)
                self.assertFalse(called)

    def test_a_real_run_is_not_marked(self):
        rc, out, called = self.real("--check")
        self.assertEqual(rc, 1, out)
        self.assertTrue(called)
        self.assertIn("STOP: sql-ro days exit 1", out)
        self.assertNotIn("FAKE", out)
        self.assertTrue((self.home / "r7-prod").is_dir())


class Config(unittest.TestCase):
    def test_the_price_query_takes_the_sources_the_adapter_reads(self):
        q = r7_check.query("price_hours", NOW)
        src = (HERE.parent.parent / "src" / "db" / "prices.ts").read_text()
        got = re.findall(r"starts_with\(source, \$\$(\w+:)\$\$\)", q)
        self.assertEqual(got, re.findall(r"starts_with\(source, '(\w+:)'\)", src[src.index("function chainHourPrices"):]))
        self.assertEqual(got, ["chain:", "first_party:"])
        self.assertIn("(starts_with(source, $$chain:$$) or starts_with(source, $$first_party:$$))", q)
        self.assertNotIn("coingecko", q)

    def test_queries_travel_inside_single_quotes(self):
        for q in (r7_check.query("price_hours", "2026-12-28T15:00:00Z"), r7_check.query("days")):
            for bad in ("'", "\\", ";", "?", '"'):
                self.assertNotIn(bad, q)

    def test_the_price_query_stops_at_the_last_whole_hour(self):
        self.assertIn("ts < $$2026-12-28T15:00:00Z$$", r7_check.query("price_hours", "2026-12-28T15:42:10Z"))

    def test_never_before_the_refs_valid_from(self):
        at = r7_check.instant
        self.assertEqual(r7_check.first_day(at("2026-12-28T15:00:00Z")), "2026-06-21")
        self.assertEqual(r7_check.first_day(at("2026-12-24T15:00:00Z")), "2026-06-17")
        self.assertEqual(r7_check.first_day(at("2026-12-20T15:00:00Z")), "2026-06-17")
        self.assertEqual(r7_check.steps(at("2026-12-28T15:00:00Z")), STEPS)
        self.assertEqual(r7_check.steps(at("2026-12-20T15:00:00Z")), [30, 60, 91, 120, 150, 186])

    def test_the_ten_refs_are_the_ones_prices_yaml_starts_on_2026_06_17(self):
        text = (HERE.parent.parent / "prices.yaml").read_text()
        got = {m[0]: m[1] for m in re.findall(r'^"([^"]+)":\n  symbol: (\S+)\n  decimals: \d+\n  chain: \S+\n  valid_from: "2026-06-17"', text, re.M)}
        self.assertEqual(r7_check.REFS, got)
        self.assertEqual(len(got), 10)

    def test_the_report_window(self):
        y = (HERE.parent.parent / "assets" / "crv.yaml").read_text()
        self.assertIn(f"window_days: {r7_check.WINDOW}", y)


class DeployBlock(unittest.TestCase):
    """docs/ops/deploy.md's R7 block names only what exists."""

    def setUp(self):
        t = (HERE.parent.parent / "docs" / "ops" / "deploy.md").read_text()
        self.block = t[t.index("## Phase 3 R7 release"):t.index("## The ssh verbs")]

    def test_every_repo_path_exists(self):
        root = HERE.parent.parent
        paths = set(re.findall(r"(?<![\w/])(?:tools|scripts|docs|src)/[\w./-]+\.(?:sh|py|md|ts|yaml)", self.block.replace("$T/", "")))
        self.assertGreater(len(paths), 3)
        for p in paths:
            self.assertTrue((root / p).exists(), p)

    def test_env_commands_use_the_remote_forms(self):
        self.assertNotRegex(self.block, r"--metric ")
        self.assertNotRegex(self.block, r"data (resolve|ack|reject)")
        remote = (HERE.parent.parent / "scripts" / "provision" / "files" / "orion-remote").read_text()
        verbs = set(re.findall(r"^    '([\w-]+)': ", remote[remote.index("VERBS = {"):], re.M))
        used = re.findall(r"`?\$R ([\w-]+)", self.block)
        self.assertGreater(len(used), 5)
        self.assertEqual(set(used) - verbs, set())

    def test_forward_again_after_a_rollback_is_switch_not_deploy(self):
        remote = (HERE.parent.parent / "scripts" / "provision" / "files" / "orion-remote").read_text()
        self.assertIn("is already installed", remote)  # why deploy.sh cannot do it
        self.assertIn("is already installed", self.block)
        forward = self.block[self.block.index("**Forward again after a rollback"):]
        self.assertIn("$R switch <tag>", forward)
        self.assertNotIn("block restarts at step 2", self.block)
        self.assertNotIn("Rolling\nforward again: from step 1", self.block)

    def test_the_refs_and_the_metric_names(self):
        for symbol in r7_check.REFS.values():
            self.assertIn(symbol, self.block)
        self.assertIn(METRIC, self.block)
        self.assertIn("vote_incentive_run_rate_usd", self.block)


if __name__ == "__main__":
    unittest.main()
