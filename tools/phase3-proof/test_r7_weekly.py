"""Tests of r7_weekly.py (Phase 3 R7: CRV's stored vote-incentive days against the scoping's per-claim file). Hand-made
inputs, built here: no scoping data, no network.

    python3 -m unittest tools/phase3-proof/test_r7_weekly.py
"""
import copy
import datetime
import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import r7_weekly  # noqa: E402

FROM, TO = "2026-06-18", "2026-12-16"  # 26 Thursday weeks, 182 days
WINDOW = f"{FROM}..{TO}"
CONVEX = "0x989aeb4d175e16225e39e87d0d97a3360524ad80"
VOTER = "0x00000000000000000000000000000000000000a1"
USDC, CRV = "eip155:1/0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "eip155:1/0xd533a949740bb3306d119cc777fa900ba034cd52"
EVA, CJPY = "eip155:1/0x501ebf66d76a96d4fb26ccead42957653e16b8b8", "eip155:1/0x1cfa5641c01406ab8ac350ded7d735ec41298372"
PUSDC, ACRV = "0xc8a096b7d583fc1cc4692563d61d41642ced8441", "0x11cdb42b0eb46d95f990bedd4695a6e3fa034978"
PEVA, PCJPY = "0xa63a7a53e0952306dddf189821e74e4153fa8dd8", "0x3d3fdfb13750c78af5706a32b6ceff7896cf0d60"
BUSDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
ZERO = "0x" + "0" * 40
OLD_VM, FEES = "0x5e5c922a5eeab508486eb906ebe7bdffb05d81e5", "0x175e94ad5029e62ef876d94eb15f822c8027e4c0"
NOBODY, OLD_DAY = "0x00000000000000000000000000000000000000b2", "2026-07-16"
ARB, OLD, BASE = "votemarket_v2_curve_arb", "votemarket_v2_curve_arb_old", "votemarket_v2_curve_base"


def days(a=FROM, b=TO):
    d, out = datetime.date.fromisoformat(a), []
    while d <= datetime.date.fromisoformat(b):
        out.append(d.isoformat())
        d += datetime.timedelta(days=1)
    return out


def ts(day, hour=12):
    return int(datetime.datetime.fromisoformat(f"{day}T{hour:02d}:00:00+00:00").timestamp())


class World:
    """182 equal days. Per day: a voter's 100 USDC and 5 evaUSDT (no price in Orion), Convex's 50 CRV, all on Arbitrum.
    Orion prices USDC at 1.01 and CRV at 0.2; the scoping's dollars are 100, 5 and 10."""

    def __init__(self):
        self.n = 0
        self.claims = []
        for d in days("2026-06-17", "2026-12-17"):  # one day more at each end: the file's own first and last days are partial
            self.claim(d, VOTER, PUSDC, 100_000000, 4_000000, 100.0)
            self.claim(d, VOTER, PEVA, 5_000000, 200000, 5.0)
            self.claim(d, CONVEX, ACRV, 50 * 10**18, 2 * 10**18, 10.0)
        self.rows = [self.row(d) for d in days()]
        self.tokens = {
            "l2": {
                f"arb:{PUSDC}": {"symbol": "pUSDC", "decimals": 6, "wrapped": True, "native": USDC[9:]},
                f"arb:{PEVA}": {"symbol": "pevaUSDT", "decimals": 6, "wrapped": True, "native": EVA[9:]},
                f"arb:{PCJPY}": {"symbol": "pCJPY", "decimals": 18, "wrapped": True, "native": CJPY[9:]},
                f"arb:{ACRV}": {"symbol": "CRV", "decimals": 18, "wrapped": False, "native": ZERO},
                f"base:{BUSDC}": {"symbol": "USDC", "decimals": 6, "wrapped": False, "native": ZERO},
            },
            "eth_natives": {USDC[9:]: {"symbol": "USDC", "decimals": 6}, CRV[9:]: {"symbol": "CRV", "decimals": 18},
                            EVA[9:]: {"symbol": "evaUSDT", "decimals": 6}, CJPY[9:]: {"symbol": "CJPY", "decimals": 18}},
        }
        for ref, (symbol, decimals) in r7_weekly.PRICED.items():
            self.tokens["eth_natives"][ref[9:]] = {"symbol": symbol, "decimals": decimals}
        self.prices = {"_label": "DEV-ONLY test prices", "prices": {USDC: 1.0, CRV: 0.2, EVA: 1.0, CJPY: 0.005}}
        # One day with two claims on 0x5e5c: a voter's 600 CJPY units and Convex's 300.
        self.sweep = {"old_vm_window_events": {"arb": [], "base": [], "op": []}, "old_vm_transfers_out_W0_to_head": {"arb": []}}
        self.old_claim(OLD_DAY, VOTER, 600, 25)
        self.old_claim(OLD_DAY, CONVEX, 300, 12)
        c = self.cov(OLD_DAY)
        c["markets"][OLD]["logs"] = 2
        c["unpriced"][CJPY] = {"raw": "600", "claims": 1, "known": True}
        c["excluded"][CONVEX]["claims"] = 2
        c["excluded"][CONVEX]["rawByToken"][CJPY] = "300"

    def old_claim(self, day, account, amount, fee, token=PCJPY):
        """A raw `Claim` log of 0x5e5c, and the two ERC20 transfers its transaction made: the payout and the fee."""
        self.n += 1
        tx = f"0x{self.n:064x}"
        self.sweep["old_vm_window_events"]["arb"].append({
            "address": OLD_VM, "blockNumber": hex(self.n), "blockTimestamp": hex(ts(day)), "logIndex": "0x7", "removed": False, "transactionHash": tx,
            "topics": [r7_weekly.CLAIM_TOPIC0, f"0x{95:064x}", "0x" + account[2:].rjust(64, "0")], "data": f"0x{amount:064x}{fee:064x}{ts(day, 0):064x}"})
        for li, to, value in ((5, account, amount), (6, FEES, fee)):
            self.sweep["old_vm_transfers_out_W0_to_head"]["arb"].append(
                {"chain": "arb", "token": token, "from": OLD_VM, "to": to, "value": value, "ts": ts(day), "tx": tx, "li": li})

    def claim(self, day, account, token, amount, fee=0, usd=0.0, chain="arb"):
        self.n += 1
        self.claims.append({"chain": chain, "id": 7, "account": account, "amount": amount, "fee": fee, "epoch": ts(day, 0), "ts": ts(day),
                            "block": self.n, "tx": f"0x{self.n:064x}", "li": 1, "token": token, "usd": usd})

    @staticmethod
    def row(day):
        return {"id": 1, "day": day, "period_days": 1, "value": 101.0, "coverage": {
            "markets": {ARB: {"blocks": ["1", "2"], "logs": 3, "counted": 1}, OLD: {"blocks": ["1", "2"], "logs": 0, "counted": 0},
                        BASE: {"blocks": ["1", "2"], "logs": 0, "counted": 0}},
            "byRef": {USDC: {"raw": "100000000", "usd": 101.0, "claims": 1}},
            "excluded": {CONVEX: {"reason": "Convex", "claims": 1, "usd": 10.0, "rawByToken": {CRV: str(50 * 10**18)}}},
            "nonHolder": [], "unpriced": {EVA: {"raw": "5000000", "claims": 1, "known": True}}, "feeUsd": 4.04, "overBudget": []}}

    def at(self, day):
        return next(r for r in self.rows if r["day"] == day)

    def cov(self, day):
        return self.at(day)["coverage"]

    def drop(self, day):
        self.rows = [r for r in self.rows if r["day"] != day]


class Base(unittest.TestCase):
    def setUp(self):
        self.d = Path(tempfile.mkdtemp(prefix="r7-weekly-"))
        self.addCleanup(shutil.rmtree, self.d)
        self.w = World()

    def cli(self, *args):
        p = subprocess.run([sys.executable, str(HERE / "r7_weekly.py"), *args], capture_output=True, text=True, cwd=self.d)
        return p.returncode, p.stdout + p.stderr

    def save(self):
        (self.d / "claims.json").write_text(json.dumps({"claims": self.w.claims}))
        (self.d / "tokens.json").write_text(json.dumps(self.w.tokens))
        (self.d / "prices.json").write_text(json.dumps(self.w.prices))
        (self.d / "sweep.json").write_text(json.dumps(self.w.sweep))
        (self.d / "rows.json").write_text(json.dumps({"rows": self.w.rows, "rowCount": len(self.w.rows)}))

    def check(self, window=WINDOW, rows=("rows.json",), sweep=("--sweep", "sweep.json")):
        self.save()
        return self.cli("check", window, "--rows", *rows, "--claims", "claims.json", "--tokens", "tokens.json", "--prices", "prices.json", *sweep)

    def fails(self, *texts, window=WINDOW):
        rc, out = self.check(window)
        self.assertEqual(rc, 1, out)
        self.assertRegex(out, r"RESULT: FAIL \(\d+ problem")
        self.assertNotIn("RESULT: PASS", out)
        for t in texts:
            self.assertIn(t, out)
        return out


class Pass(Base):
    def test_the_table_the_sums_and_the_share(self):
        rc, out = self.check()
        self.assertEqual(rc, 0, out)
        self.assertIn("claims file: 0x8c2c", out)
        self.assertIn("full days 2026-06-18..2026-12-16", out)
        self.assertIn("exact: 182 day(s) compared, 2026-06-18..2026-12-16, 547 token-days; 0 mismatches", out)
        # week, days, Orion net 7 x 101, Convex 70, fee 28.28, unpriced claims 7, non-holder 0, over budget 0, the
        # scoping's non-Convex dollars on priced tokens 7 x 100 (evaUSDT left out), Convex 70, gap.
        self.assertRegex(out, r"2026-06-18\s+7/7\s+707\s+70\s+28\s+7\s+0\s+0\s+\|\s+700\s+70\s+\+1\.0%\n")
        self.assertEqual(len(re.findall(r"^2026-\d\d-\d\d\s+7/7", out, re.M)), 26)
        self.assertIn("91 days 2026-09-17..2026-12-16: 9,191 -> 36,865 a year", out)
        self.assertIn("182 days 2026-06-18..2026-12-16: 18,382 -> 36,865 a year", out)
        self.assertIn("priced share (DEV-ONLY prices, 182 days, Convex and non-holders excluded): 95.24%", out)
        self.assertIn("decimals ok", out)
        self.assertTrue(out.rstrip().endswith("RESULT: PASS"), out)

    def test_rows_may_come_in_several_files(self):
        self.save()
        (self.d / "a.json").write_text(json.dumps({"rows": self.w.rows[:90]}))
        (self.d / "b.json").write_text(json.dumps({"rows": self.w.rows[90:]}))
        rc, out = self.check(rows=("a.json", "b.json"))
        self.assertEqual(rc, 0, out)

    def test_every_non_holder_and_over_budget_entry_is_listed(self):
        self.w.claim("2026-10-01", NOBODY, PUSDC, 7, 0, 0.0)
        tx = self.w.claims[-1]["tx"]
        self.non_holder("2026-10-01")
        self.w.cov("2026-10-01")["overBudget"] = [{"contract": "0x8c2c", "campaignId": "9", "epoch": "1", "grossRaw": "2", "rewardPerPeriod": "1"}]
        rc, out = self.check()
        self.assertEqual(rc, 0, out)
        self.assertIn(f"non-holder 2026-10-01 {NOBODY}: 1 claim(s), $0.50, tx {tx}\n", out)
        self.assertIn("over budget 2026-10-01 campaign 9", out)

    def non_holder(self, day):
        c = self.w.cov(day)
        c["nonHolder"] = [{"account": NOBODY, "claims": 1, "usd": 0.5, "rawByToken": {USDC: "7"}}]
        c["markets"][ARB]["logs"] = 4

    def test_a_non_holder_past_the_claims_file_has_no_tx(self):
        self.w.claim("2026-12-17", NOBODY, PUSDC, 7, 0, 0.0)  # in the file, but on its partial last day
        self.w.rows.append(self.w.row("2026-12-17"))
        self.non_holder("2026-12-17")
        rc, out = self.check(f"{FROM}..2026-12-17")
        self.assertEqual(rc, 0, out)
        self.assertIn(f"non-holder 2026-12-17 {NOBODY}: 1 claim(s), $0.50, tx not available", out)

    def test_an_account_that_was_a_holder_for_some_of_its_claims(self):
        for n in (7, 8):
            self.w.claim("2026-10-01", NOBODY, PUSDC, n, 0, 0.0)
        self.non_holder("2026-10-01")
        c = self.w.cov("2026-10-01")
        c["byRef"][USDC] = {"raw": "100000008", "usd": 101.0, "claims": 2}
        c["markets"][ARB].update(logs=5, counted=2)
        rc, out = self.check()
        self.assertEqual(rc, 0, out)
        self.assertRegex(out, r"tx one of 0x\w{64}, 0x\w{64}\n")


class MissingData(Base):
    def test_a_day_without_a_row(self):
        self.w.drop("2026-10-05")
        out = self.fails("no row for 1 day(s): 2026-10-05", "91 days: n/a", "182 days: n/a")
        self.assertRegex(out, r"2026-10-01\s+6/7")

    def test_a_row_without_coverage(self):
        self.w.at("2026-10-05")["coverage"] = None
        self.fails("row without coverage: 2026-10-05")

    def test_a_coverage_without_one_of_its_parts(self):
        del self.w.cov("2026-10-05")["unpriced"]
        self.fails("row without coverage: 2026-10-05 (no unpriced)")

    def test_a_market_missing_from_the_coverage(self):
        del self.w.cov("2026-10-05")["markets"][BASE]
        self.fails(f"2026-10-05: market {BASE} not in the coverage")

    def test_no_rows_at_all(self):
        self.w.rows = []
        self.fails("no rows at all", "no day was compared")

    def test_an_empty_claims_file(self):
        self.w.claims = []
        self.fails("the claims file has no claims", "no day was compared")

    def test_a_day_outside_both_ranges(self):
        # 12-18 has neither a row nor a full day in the claims file; 12-17 has a row only.
        self.w.rows.append(self.w.row("2026-12-17"))
        out = self.fails("no row for 1 day(s): 2026-12-18", window=f"{FROM}..2026-12-18")
        self.assertIn("not compared, outside the claims file's full days: 2026-12-17..2026-12-18 (2)", out)

    def test_a_day_past_the_claims_file_is_named_and_does_not_fail(self):
        self.w.rows.append(self.w.row("2026-12-17"))
        rc, out = self.check(f"{FROM}..2026-12-17")
        self.assertEqual(rc, 0, out)
        self.assertIn("not compared, outside the claims file's full days: 2026-12-17", out)

    def test_a_row_outside_the_window_is_named(self):
        self.w.rows.append(self.w.row("2026-12-17"))
        rc, out = self.check()
        self.assertEqual(rc, 0, out)
        self.assertIn("rows outside the window, not used: 2026-12-17", out)

    def test_a_window_shorter_than_182_days_cannot_pass(self):
        self.fails("the window has 90 days: the 182-day share needs 182", window="2026-09-18..2026-12-16")

    def test_a_claimed_token_missing_from_the_tokens_file(self):
        del self.w.tokens["l2"][f"arb:{PEVA}"]
        self.fails(f"token arb:{PEVA} is not in the tokens file")

    def test_a_token_without_a_dev_only_price(self):
        del self.w.prices["prices"][EVA]
        self.fails(f"no DEV-ONLY price: {EVA} (evaUSDT), 182 claim(s)", "priced share: n/a")

    def test_a_token_without_decimals(self):
        new = "eip155:42161/0x00000000000000000000000000000000000000ff"
        self.w.prices["prices"][new] = 1.0
        self.w.cov("2026-12-10")["unpriced"][new] = {"raw": "1", "claims": 0, "known": False}
        self.fails(f"no decimals: {new}", "priced share: n/a")

    def test_an_unlisted_token_is_named(self):
        self.w.cov("2026-10-05")["unpriced"][EVA]["known"] = False
        rc, out = self.check()
        self.assertEqual(rc, 0, out)
        self.assertIn(f"unlisted token (neither priced nor known): {EVA} (evaUSDT) on 2026-10-05", out)


class Mismatches(Base):
    def test_one_raw_unit(self):
        self.w.cov("2026-10-05")["byRef"][USDC]["raw"] = "100000001"
        self.fails("raw mismatch 2026-10-05 USDC: Orion 100000001, scoping 100000000 (+1)", "; 1 mismatch")

    def test_one_raw_unit_of_an_18_decimals_token_in_the_convex_part(self):
        self.w.cov("2026-10-05")["excluded"][CONVEX]["rawByToken"][CRV] = str(50 * 10**18 - 1)
        self.fails("raw mismatch 2026-10-05 CRV: Orion 49999999999999999999, scoping 50000000000000000000 (-1)",
                   "Convex mismatch 2026-10-05 CRV: Orion 49999999999999999999, scoping 50000000000000000000 (-1)")

    def test_convex_money_counted_as_a_voters(self):
        c = self.w.cov("2026-10-05")
        c["byRef"][CRV] = {"raw": str(50 * 10**18), "usd": 0.0, "claims": 1}
        c["excluded"] = {}
        c["markets"][ARB]["counted"] = 2
        out = self.fails("Convex mismatch 2026-10-05 CRV: Orion 0, scoping 50000000000000000000")
        self.assertNotIn("raw mismatch 2026-10-05", out)  # the total is right

    def test_a_token_only_the_scoping_has(self):
        self.w.claim("2026-10-05", VOTER, BUSDC, 3, 0, 0.0, chain="base")
        self.fails("raw mismatch 2026-10-05 USDC: Orion 100000000, scoping 100000003 (-3)",
                   f"2026-10-05: {BASE} read 0 claims, scoping 1")

    def test_another_excluded_account(self):
        c = self.w.cov("2026-10-05")
        c["excluded"][VOTER] = {"reason": "?", "claims": 0, "usd": 0, "rawByToken": {}}
        self.fails(f"2026-10-05: excluded account {VOTER} is not Convex")

    def test_the_parts_of_a_row_must_add_up(self):
        self.w.at("2026-10-05")["value"] = 102.0
        self.w.cov("2026-10-06")["markets"][ARB]["logs"] = 4
        self.fails("2026-10-05: value 102.0 is not the sum of its priced tokens 101.0", "2026-10-06: 4 claims read, 3 accounted for")

    def test_a_row_that_is_not_one_day(self):
        self.w.at("2026-10-05")["period_days"] = 7
        self.fails("2026-10-05: period_days 7")

    def test_decimals_that_differ_across_the_bridge(self):
        self.w.tokens["l2"][f"arb:{PEVA}"]["decimals"] = 18
        self.fails(f"decimals differ: arb:{PEVA} (pevaUSDT) 18, {EVA} 6")

    def test_ethereum_decimals_absent_from_the_file(self):
        del self.w.tokens["eth_natives"][CJPY[9:]]
        self.fails(f"no Ethereum decimals in the tokens file: {CJPY} (pCJPY): read them on chain")

    def test_a_priced_ref_absent_from_the_file(self):
        dola = next(r for r, (s, _) in r7_weekly.PRICED.items() if s == "DOLA")
        del self.w.tokens["eth_natives"][dola[9:]]
        self.fails(f"no Ethereum decimals in the tokens file: {dola} (DOLA): read them on chain")

    def test_a_week_off_by_more_than_five_percent_is_flagged_for_reading(self):
        for d in days("2026-10-01", "2026-10-07"):
            self.w.at(d)["value"] = self.w.cov(d)["byRef"][USDC]["usd"] = 110.0
        rc, out = self.check()
        self.assertEqual(rc, 0, out)
        self.assertRegex(out, r"2026-10-01\s+7/7\s+770.*\+10\.0% FLAG")
        self.assertIn("1 week(s) outside +/-5%: explain each: 2026-10-01", out)

    def test_a_priced_claim_the_scoping_has_no_dollars_for_is_counted(self):
        next(c for c in self.w.claims if c["ts"] == ts("2026-10-05") and c["token"] == PUSDC)["usd"] = None
        rc, out = self.check()
        self.assertEqual(rc, 0, out)
        self.assertRegex(out, r"2026-10-01\s+7/7.* 600 .*\(1 claim\(s\) without scoping dollars\)")


class PricedShare(Base):
    def test_below_90_percent_fails(self):
        self.w.prices["prices"][EVA] = 3.0  # 100 / 115
        self.fails("priced share 86.96% is below 90%")

    def test_only_the_last_182_days_count(self):
        # A day before the 182 with a huge unpriced claim: named in the window, not in the share.
        r = self.w.row("2026-06-17")
        r["coverage"]["unpriced"][EVA]["raw"] = "900000000000"
        self.w.rows.append(r)
        rc, out = self.check(f"2026-06-17..{TO}")
        self.assertEqual(rc, 0, out)
        self.assertIn("95.24%", out)

    def test_nothing_to_value_fails(self):
        for r in self.w.rows:
            r["coverage"]["byRef"], r["coverage"]["unpriced"], r["value"] = {}, {}, 0
        self.fails("priced share: n/a (no claim to value)")


class OldContract(Base):
    """0x5e5c's claims come from the sweep file's raw logs, each token from the payout in the claim's own transaction."""

    def logs(self):
        return self.w.sweep["old_vm_window_events"]["arb"]

    def payouts(self):
        return self.w.sweep["old_vm_transfers_out_W0_to_head"]["arb"]

    def test_a_matching_day_passes(self):
        rc, out = self.check()
        self.assertEqual(rc, 0, out)
        self.assertIn("0x5e5c (Arbitrum): 2 claims on 1 day(s), 2026-07-16..2026-07-16, scanned from 2026-06-18; tokens by payout: CJPY 2", out)
        self.assertNotIn("not verified", out)
        self.assertTrue(out.rstrip().endswith("RESULT: PASS"), out)

    def test_one_unit_in_the_total(self):
        for raw, diff in (("601", "Orion 901, scoping 900 (+1)"), ("599", "Orion 899, scoping 900 (-1)")):
            self.w.cov(OLD_DAY)["unpriced"][CJPY]["raw"] = raw
            self.fails(f"raw mismatch {OLD_DAY} CJPY: {diff}", "; 1 mismatch,"[:-1])

    def test_one_unit_in_the_convex_part(self):
        c = self.w.cov(OLD_DAY)
        c["unpriced"][CJPY]["raw"], c["excluded"][CONVEX]["rawByToken"][CJPY] = "599", "301"
        out = self.fails(f"Convex mismatch {OLD_DAY} CJPY: Orion 301, scoping 300 (+1)")
        self.assertNotIn("raw mismatch", out)  # the total is right

    def test_the_claims_read_are_compared(self):
        c = self.w.cov(OLD_DAY)
        c["markets"][OLD]["logs"] = 3
        c["unpriced"][CJPY]["claims"] = 2
        self.fails(f"{OLD_DAY}: {OLD} read 3 claims, scoping 2")

    def test_a_day_orion_has_no_old_claims_for(self):
        self.w.old_claim("2026-08-01", VOTER, 40, 2)
        self.fails("raw mismatch 2026-08-01 CJPY: Orion 0, scoping 40 (-40)", f"2026-08-01: {OLD} read 0 claims, scoping 1")

    def test_a_day_the_sweep_cannot_cover_fails(self):
        for day, window in (("2026-12-17", f"{FROM}..2026-12-17"), ("2026-06-17", f"2026-06-17..{TO}")):
            with self.subTest(day):
                self.w = World()
                r = self.w.row(day)
                r["coverage"]["markets"][OLD]["logs"] = 1
                r["coverage"]["unpriced"][CJPY] = {"raw": "5", "claims": 1, "known": True}
                self.w.rows.append(r)
                self.fails(f"{day}: 1 claim(s) on 0x5e5c, a day the sweep file does not cover", window=window)

    def test_days_before_the_sweep_are_listed_not_counted(self):
        for d in ("2026-06-16", "2026-06-15"):
            self.w.claim(d, VOTER, PUSDC, 100_000000, 4_000000, 100.0)
            self.w.claim(d, VOTER, PEVA, 5_000000, 200000, 5.0)
            self.w.claim(d, CONVEX, ACRV, 50 * 10**18, 2 * 10**18, 10.0)
        self.w.rows += [self.w.row("2026-06-16"), self.w.row("2026-06-17")]
        window = f"2026-06-16..{TO}"
        rc, out = self.check(window)
        self.assertEqual(rc, 0, out)
        self.assertIn("exact: 182 day(s) compared, 2026-06-18..2026-12-16, 547 token-days; 0 mismatches", out)
        self.assertIn("not verified for 0x5e5c, before the sweep's first day 2026-06-18 (0x8c2c's amounts are still checked): "
                      "2026-06-16..2026-06-17 (2)", out)
        self.assertTrue(out.rstrip().endswith("RESULT: PASS; 2 day(s) not verified for 0x5e5c"), out)
        # Not counted, but a 0x8c2c difference there still fails.
        self.w.cov("2026-06-17")["unpriced"][EVA]["raw"] = "5000001"
        self.fails("raw mismatch 2026-06-17 evaUSDT: Orion 5000001, scoping 5000000 (+1)", window=window)

    def test_only_days_before_the_sweep_is_nothing_compared(self):
        self.w.rows = [self.w.row("2026-06-17")]
        for d in ("2026-06-16",):
            self.w.claim(d, VOTER, PUSDC, 1, 0, 0.0)
        self.fails("no day was compared", window="2026-06-17..2026-06-17")

    def test_a_missing_sweep_input_fails(self):
        rc, out = self.check(sweep=())
        self.assertEqual(rc, 2, out)
        self.assertIn("--sweep", out)
        rc, out = self.check(sweep=("--sweep", "gone.json"))
        self.assertEqual(rc, 2, out)
        self.assertIn("gone.json: not readable JSON", out)

    def test_a_sweep_without_claims_fails(self):
        self.logs().clear()
        self.payouts().clear()
        self.fails("the sweep file has no 0x5e5c claims")

    def test_the_token_is_the_payouts_never_assumed(self):
        for t in self.payouts():
            t["token"] = PUSDC
        self.fails(f"raw mismatch {OLD_DAY} CJPY: Orion 900, scoping 0 (+900)", f"raw mismatch {OLD_DAY} USDC: Orion 100000000, scoping 100000900 (-900)")

    def test_a_claim_without_its_payout_fails(self):
        del self.payouts()[0]
        self.fails(f"0x5e5c claim {self.logs()[0]['transactionHash']} log 7: its token is unknown (no transfer of 600 in its transaction)")

    def test_an_outflow_without_a_claim_fails(self):
        del self.logs()[0]
        self.fails("0x5e5c paid out 600", "but no claim log explains it: the claim logs may be incomplete")

    def test_malformed_logs(self):
        def cut(x): x["data"] = x["data"][:-64]
        def other(x): x["address"] = PUSDC
        def removed(x): x["removed"] = True
        def topics(x): x["topics"].pop()
        def early(x): x["blockTimestamp"] = hex(ts("2026-06-17"))
        def bare(x): del x["transactionHash"]
        for f in (cut, other, removed, topics, early, bare):
            with self.subTest(f.__name__):
                self.w = World()
                f(self.logs()[0])
                rc, out = self.check()
                self.assertEqual(rc, 2, out)
                self.assertIn("sweep.json: 0x5e5c log 0: ", out)

    def test_a_log_listed_twice(self):
        self.logs().append(dict(self.logs()[0]))
        rc, out = self.check()
        self.assertEqual(rc, 2, out)
        self.assertIn("listed twice", out)

    def test_the_event_is_the_one_in_the_repos_fixture(self):
        text = (HERE.parent.parent / "tests" / "fixtures" / "votemarket" / "old-5e5c-sample.json").read_text().lower()
        self.assertIn(r7_weekly.CLAIM_TOPIC0, text)
        self.assertIn(r7_weekly.OLD_CONTRACT, text)


class BadInput(Base):
    def bad(self, text, **kw):
        rc, out = self.check(**kw)
        self.assertEqual(rc, 2, out)
        self.assertIn(text, out)
        self.assertNotIn("Traceback", out)

    def test_a_malformed_part_is_named(self):
        def f(change, text):
            with self.subTest(text):
                self.w = World()
                change(self.w.at("2026-10-05"), self.w.cov("2026-10-05"))
                self.bad(f"2026-10-05: {text}")
        f(lambda r, c: c["byRef"][USDC].pop("raw"), f"malformed byRef {USDC}: no raw")
        f(lambda r, c: c["byRef"][USDC].pop("claims"), f"malformed byRef {USDC}: no claims")
        f(lambda r, c: c["byRef"][USDC].update(usd="1"), f"malformed byRef {USDC}: usd '1'")
        f(lambda r, c: c.update(byRef=[]), "malformed coverage: byRef []")
        f(lambda r, c: c["unpriced"].update({EVA: None}), f"malformed unpriced {EVA}: None")
        f(lambda r, c: c["unpriced"][EVA].pop("known"), f"malformed unpriced {EVA}: no known")
        f(lambda r, c: c["excluded"][CONVEX].pop("rawByToken"), f"malformed excluded {CONVEX}: no rawByToken")
        f(lambda r, c: c["markets"][ARB].pop("logs"), f"malformed markets {ARB}: no logs")
        f(lambda r, c: c["nonHolder"].append({"claims": 1}), "malformed nonHolder 0: no account")
        f(lambda r, c: c["overBudget"].append({}), "malformed overBudget 0: no contract")
        f(lambda r, c: c.update(feeUsd=None), "malformed coverage: feeUsd None")
        f(lambda r, c: r.update(value=float("nan")), "value nan is not a number")

    def test_a_row_without_a_day(self):
        self.w.rows[4]["day"] = None
        self.bad("a row without a day")

    def test_a_claim_without_a_tx(self):
        del self.w.claims[4]["tx"]
        self.bad("no tx")

    def test_two_rows_of_one_day(self):
        self.w.rows.append(copy.deepcopy(self.w.rows[3]))
        self.bad("two rows for 2026-06-21")

    def test_a_truncated_export(self):
        self.save()
        (self.d / "cut.json").write_text((self.d / "rows.json").read_text()[:-40])
        rc, out = self.check(rows=("cut.json",))
        self.assertEqual(rc, 2, out)
        self.assertIn("cut.json: not readable JSON", out)

    def test_a_claim_listed_twice(self):
        self.w.claims.append(dict(self.w.claims[0]))
        self.bad("listed twice")

    def test_an_amount_that_is_not_an_exact_integer(self):
        self.w.claims[5]["amount"] = 1.5e21
        self.bad("amount is not an exact integer")

    def test_a_raw_amount_that_is_not_an_integer_string(self):
        self.w.cov("2026-10-05")["byRef"][USDC]["raw"] = 100000000.0
        self.bad("2026-10-05: raw amount 100000000.0 is not an integer string")

    def test_a_window_the_wrong_way_round(self):
        self.bad("not FROM..TO", window=f"{TO}..{FROM}")

    def test_a_price_that_is_not_positive(self):
        self.w.prices["prices"][EVA] = 0
        self.bad("price of")

    def test_an_error_reply_saved_as_rows(self):
        self.save()
        (self.d / "err.json").write_text('{"error": {"code": "query_failed"}}')
        rc, out = self.check(rows=("err.json",))
        self.assertEqual(rc, 2, out)
        self.assertIn("err.json: not a sql-ro result", out)


class Claims(Base):
    def test_the_reader_alone(self):
        self.save()
        rc, out = self.cli("claims", "--sweep", "sweep.json", "--claims", "claims.json", "--tokens", "tokens.json")
        self.assertEqual(rc, 0, out)
        self.assertIn("arb 552 claims 2026-06-17T12:00:00Z..2026-12-17T12:00:00Z", out)
        self.assertIn("full days 2026-06-18..2026-12-16 (182)", out)
        self.assertIn("0x5e5c", out)
        self.assertIn("decimals ok", out)

    def test_it_reports_what_it_cannot_map(self):
        del self.w.tokens["l2"][f"arb:{PEVA}"]
        self.save()
        rc, out = self.cli("claims", "--sweep", "sweep.json", "--claims", "claims.json", "--tokens", "tokens.json")
        self.assertEqual(rc, 1, out)
        self.assertIn(f"token arb:{PEVA} is not in the tokens file", out)


class Config(unittest.TestCase):
    """What the tool repeats from the config is today's config."""

    def test_the_sql_is_one_dollar_quoted_statement(self):
        p = subprocess.run([sys.executable, str(HERE / "r7_weekly.py"), "sql", "2026-06-18..2026-08-31"], capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stderr)
        for bad in ("'", ";", "\\", "?", '"'):
            self.assertNotIn(bad, p.stdout)
        # A daily row sits at the end of its day.
        self.assertIn("observed_at >= $$2026-06-19T00:00:00Z$$ and observed_at <= $$2026-09-01T00:00:00Z$$", p.stdout)
        self.assertIn("coverage", p.stdout)

    def test_refs_markets_and_the_static_map_match_crv_yaml_and_prices_yaml(self):
        root = HERE.parent.parent
        y = (root / "assets" / "crv.yaml").read_text()
        block = y[y.index("  flow_usd.vote_incentives:"):y.index("holder_check:")]
        self.assertEqual(re.findall(r"- \{ id: (\w+), chain_id", block), [ARB, OLD, BASE])
        self.assertEqual(set(r7_weekly.MARKETS.values()), {ARB, BASE})
        self.assertEqual(r7_weekly.OLD_MARKET, OLD)
        static = dict(re.findall(r'"(eip155:\d+/0x[0-9a-f]{40})": "(eip155:1/0x[0-9a-f]{40})"', block))
        self.assertEqual(r7_weekly.STATIC, static)
        priced = re.findall(r'- "(eip155:1/0x[0-9a-f]{40})"', block[block.index("price_refs:"):block.index("known_unpriced:")])
        self.assertEqual(sorted(r7_weekly.PRICED), sorted(priced))
        self.assertIn(r7_weekly.CONVEX, block.lower())
        prices = (root / "prices.yaml").read_text()
        for ref, (symbol, decimals) in r7_weekly.PRICED.items():
            self.assertIn(f'"{ref}":\n  symbol: {symbol}\n  decimals: {decimals}\n', prices)


if __name__ == "__main__":
    unittest.main()
