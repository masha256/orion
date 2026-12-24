#!/usr/bin/python3
r"""DEV-ONLY, offline (saved files only: it never fetches). Phase 3 R7's proof table: CRV's stored `flow_usd.vote_incentives`
days against the scoping's per-claim file (spec sections 5.3 and 8.3 of
docs/superpowers/specs/2026-12-23-orion-phase3-r7-crv-vote-incentives-design.md). Stdlib only.

    r7_weekly.py sql <FROM..TO>        print the sql-ro export of those days (docs/ops/deploy.md "Phase 3 R7 release"). A
                                       reply is cut at 1 MB: export about 65 days (estimate) at a time, one file each
    r7_weekly.py claims --claims <claims_decoded_W0m30_to_head.json> --tokens <tokens.json>
                                       what the claims file covers, and the decimals check
    r7_weekly.py check <FROM..TO> --rows <export.json>... --claims <..> --tokens <..> --prices <prices.json>

`check` prints and judges:
  exact     for every day of the window that has a row and that the claims file covers in full: Orion's raw amounts
            (counted + excluded + non-holder + unpriced) equal the claims file's per token, and Convex's part on its own,
            with zero tolerance; also the claims read per market. The claims file holds 0x8c2c only. 0x5e5c's claims are
            visible in the row's market counts; all of them in the scoping window paid CJPY, so on a day with 0x5e5c claims
            a CJPY excess, and nothing else, is listed as "explained only by 0x5e5c, not verified".
  weeks     per Thursday week (UTC): Orion's dollars beside the claims file's DEV-ONLY dollars for the same money (not
            Convex, priced tokens only), the gap on the days both have; a gap outside +/-5% is flagged for reading, never
            a failure. Non-holder claims stay in the scoping's side; Orion leaves them out and counts them.
  sums      the last 91 and 182 days, x 365 / days, from Orion's rows only
  share     the last 182 days' priced claims / (priced + unpriced), Convex and non-holders excluded, all valued with the
            one set of DEV-ONLY prices in <prices.json>: {"_label": "...", "prices": {"eip155:1/0x..": <usd per token>}}
  decimals  every bridged token has its Ethereum token's decimals (tokens.json), and the priced ones prices.yaml's

Nothing is skipped silently. Exit 0 pass; 1 any `FAIL:` line (a missing day, breakdown, market, price or decimals, a
mismatch, a share below 90%, nothing compared); 2 an input that cannot be read as what it should be.
"""
import argparse
import datetime
import json
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from r4_check import ACTIVE, Stop, day_add, day_range, load, rows, span  # noqa: E402

ASSET, METRIC = "crv", "flow_usd.vote_incentives"
# assets/crv.yaml's config of the metric, repeated here; test_r7_weekly.py holds it to the YAML.
CONVEX = "0x989aeb4d175e16225e39e87d0d97a3360524ad80"
MARKETS = {"arb": "votemarket_v2_curve_arb", "base": "votemarket_v2_curve_base"}  # by the claims file's chain
OLD_MARKET = "votemarket_v2_curve_arb_old"  # 0x5e5c, not in the claims file
STATIC = {
    "eip155:42161/0xaf88d065e77c8cc2239327c5edb3a432268e5831": "eip155:1/0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    "eip155:42161/0x11cdb42b0eb46d95f990bedd4695a6e3fa034978": "eip155:1/0xd533a949740bb3306d119cc777fa900ba034cd52",
    "eip155:8453/0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": "eip155:1/0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    "eip155:8453/0xe5020a6d073a794b6e7f05678707de47986fb0b6": "eip155:1/0xcacd6fd266af91b8aed52accc382b4e165586e29",
}
PRICED = {  # price_refs, with prices.yaml's symbol and decimals
    "eip155:1/0xd533a949740bb3306d119cc777fa900ba034cd52": ("CRV", 18),
    "eip155:1/0x4e3fbd56cd56c3e72c1403e103b45db9da5b9d2b": ("CVX", 18),
    "eip155:1/0xf939e0a03fb07f59a73314e73794be0e57ac1b4e": ("crvUSD", 18),
    "eip155:1/0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": ("USDC", 6),
    "eip155:1/0xdac17f958d2ee523a2206206994597c13d831ec7": ("USDT", 6),
    "eip155:1/0x865377367054516e17014ccded1e7d814edc9ce4": ("DOLA", 18),
    "eip155:1/0x04acaf8d2865c0714f79da09645c13fd2888977f": ("WFRAX", 18),
    "eip155:1/0x01791f726b4103694969820be083196cc7c045ff": ("YB", 18),
    "eip155:1/0xdbdb4d16eda451d0503b854cf79d55697f90c8df": ("ALCX", 18),
    "eip155:1/0xb1c2db5d6ca03fce73dbd304d320bf76c55ae1b1": ("USG", 18),
    "eip155:1/0xcacd6fd266af91b8aed52accc382b4e165586e29": ("frxUSD", 18),
    "eip155:1/0x73968b9a57c6e53d41345fd57a6e6ae27d6cdb2f": ("SDT", 18),
    "eip155:1/0x2a8e1e676ec238d8a992307b495b45b3feaa5e86": ("OUSD", 18),
}
CJPY = "eip155:1/0x1cfa5641c01406ab8ac350ded7d735ec41298372"  # all that 0x5e5c paid in the scoping window (campaigns 95, 96)
CHAIN_IDS = {"arb": 42161, "base": 8453}
PARTS = ("markets", "byRef", "excluded", "nonHolder", "unpriced", "feeUsd", "overBudget")  # EventSumSlice (eventSum.ts)
SHARE_DAYS, SHARE_FLOOR, FLAG = 182, 0.90, 0.05


class Bad(Exception):
    """An input that is not what it should be: exit 2."""


def window_of(text):
    a, sep, b = text.partition("..")
    try:
        ok = sep and datetime.date.fromisoformat(a) <= datetime.date.fromisoformat(b)
    except ValueError:
        ok = False
    if not ok:
        raise Bad(f"window {text!r} is not FROM..TO (YYYY-MM-DD..YYYY-MM-DD)")
    return a, b


def day_of(ts):
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).date().isoformat()


def iso(ts):
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def week_of(day):
    """The Thursday that starts the day's Votemarket epoch."""
    return day_add(day, -((datetime.date.fromisoformat(day).weekday() - 3) % 7))


def spans(days):
    """The days as runs: `a..b (n), c`."""
    runs = []
    for d in sorted(days):
        if runs and day_add(runs[-1][-1], 1) == d:
            runs[-1].append(d)
        else:
            runs.append([d])
    return ", ".join(span(r) for r in runs)


# ---- the scoping's files -------------------------------------------------------------------------------------------

class Tokens:
    """tokens.json: `l2` ("arb:0x.." -> symbol, decimals, wrapped, native) and `eth_natives` (0x.. -> symbol, decimals)."""

    def __init__(self, path):
        doc = load(path)
        if not isinstance(doc, dict) or not isinstance(doc.get("l2"), dict):
            raise Bad(f"{path}: not the scoping's tokens.json (no l2)")
        self.l2 = doc["l2"]
        self.eth = {f"eip155:1/{a.lower()}": t for a, t in (doc.get("eth_natives") or {}).items()}
        self.of_ref = {self.ref(*k.split(":", 1)): t for k, t in self.l2.items()}

    @staticmethod
    def l2_ref(chain, token):
        return f"eip155:{CHAIN_IDS[chain]}/{token}"

    def known(self, chain, token):
        return f"{chain}:{token}" in self.l2

    def ref(self, chain, token):
        """As Orion maps it: the static map, else the LaPoste native, else the token's own ref on its chain."""
        own = self.l2_ref(chain, token)
        t = self.l2.get(f"{chain}:{token}")
        if own in STATIC:
            return STATIC[own]
        return f"eip155:1/{t['native'].lower()}" if t and t.get("wrapped") else own

    def decimals(self, ref):
        t = self.eth.get(ref) if ref.startswith("eip155:1/") else self.of_ref.get(ref)
        return t.get("decimals") if t else None

    def name(self, ref):
        t = self.eth.get(ref) or self.of_ref.get(ref)
        return PRICED[ref][0] if ref in PRICED else (t or {}).get("symbol") or ref

    def check(self):
        """The decimals problems, and how many bridged tokens were compared."""
        bad, n = [], 0
        for key, t in sorted(self.l2.items()):
            ref = self.ref(*key.split(":", 1))
            if not ref.startswith("eip155:1/"):
                continue  # not bridged from Ethereum: no pair to compare
            n += 1
            eth = self.eth.get(ref)
            if eth is None or eth.get("decimals") is None:
                bad.append(f"no Ethereum decimals in the tokens file: {ref} ({t.get('symbol')}): read them on chain")
            elif eth["decimals"] != t.get("decimals"):
                bad.append(f"decimals differ: {key} ({t.get('symbol')}) {t.get('decimals')}, {ref} {eth['decimals']}")
        for ref, (symbol, decimals) in PRICED.items():
            if ref in self.eth and self.eth[ref].get("decimals") != decimals:
                bad.append(f"decimals differ: {ref} ({symbol}) {self.eth[ref].get('decimals')} on chain, prices.yaml {decimals}")
        return bad, n


class Claims:
    """The per-claim file. It names no contract; its raw logs (l2_vm_claim_logs_W0m30_to_head.json) are 0x8c2c's only."""

    def __init__(self, path):
        doc = load(path)
        if not isinstance(doc, dict) or not isinstance(doc.get("claims"), list):
            raise Bad(f"{path}: not the scoping's per-claim file (no claims list)")
        self.all = doc["claims"]
        seen = set()
        for c in self.all:
            where = f"{path}: claim {c.get('chain')} {c.get('tx')} {c.get('li')}"
            if c.get("chain") not in CHAIN_IDS:
                raise Bad(f"{where}: unknown chain")
            if type(c.get("amount")) is not int or c["amount"] < 0:
                raise Bad(f"{where}: amount is not an exact integer")
            if type(c.get("ts")) is not int or not isinstance(c.get("token"), str) or not isinstance(c.get("account"), str):
                raise Bad(f"{where}: no ts, token or account")
            key = (c["chain"], c["tx"], c["li"])
            if key in seen:
                raise Bad(f"{where}: listed twice")
            seen.add(key)
            c["day"], c["token"], c["account"] = day_of(c["ts"]), c["token"].lower(), c["account"].lower()
        self.by_day = defaultdict(list)
        for c in self.all:
            self.by_day[c["day"]].append(c)
        # Both chains were scanned over one span, whose ends the file does not state: the first and the last claim's days
        # may be partial, every day strictly between them is whole.
        self.full = [d for d in day_range(day_add(min(self.by_day), 1), day_add(max(self.by_day), -1))] if self.by_day else []

    def lines(self):
        out = ["claims file: 0x8c2c (Arbitrum and Base) only; the old Arbitrum contract 0x5e5c is not in it"]
        for chain in CHAIN_IDS:
            ts = [c["ts"] for c in self.all if c["chain"] == chain]
            out.append(f"  {chain} {len(ts)} claims" + (f" {iso(min(ts))}..{iso(max(ts))}" if ts else ""))
        out.append("  full days " + (f"{self.full[0]}..{self.full[-1]} ({len(self.full)})" if self.full else "none"))
        return out

    def unmapped(self, tokens):
        n = defaultdict(int)
        for c in self.all:
            if not tokens.known(c["chain"], c["token"]):
                n[f"{c['chain']}:{c['token']}"] += 1
        return [f"token {t} is not in the tokens file ({k} claim(s)): it cannot be mapped to its Ethereum token" for t, k in sorted(n.items())]


# ---- Orion's rows --------------------------------------------------------------------------------------------------

def raw(day, v):
    if not isinstance(v, str) or not v.isdigit():
        raise Bad(f"{day}: raw amount {v!r} is not an integer string")
    return int(v)


class Row:
    """One stored day with a whole breakdown; the raw amounts by Ethereum ref (else by the market chain's)."""

    def __init__(self, r):
        self.day, self.value, self.cov = r["day"], r["value"], r["coverage"]
        c = self.cov
        self.counted = {ref: raw(self.day, x["raw"]) for ref, x in c["byRef"].items()}
        self.unpriced = {ref: raw(self.day, x["raw"]) for ref, x in c["unpriced"].items()}
        self.convex = {}
        self.total = defaultdict(int)
        for part in (self.counted, self.unpriced):
            for ref, n in part.items():
                self.total[ref] += n
        for account, x in c["excluded"].items():
            part = {ref: raw(self.day, n) for ref, n in x["rawByToken"].items()}
            if account.lower() == CONVEX:
                self.convex = part
            for ref, n in part.items():
                self.total[ref] += n
        for x in c["nonHolder"]:
            for ref, n in x["rawByToken"].items():
                self.total[ref] += raw(self.day, n)
        self.old_claims = c["markets"].get(OLD_MARKET, {}).get("logs", 0)
        self.convex_usd = sum(x["usd"] for x in c["excluded"].values())
        self.unpriced_claims = sum(x["claims"] for x in c["unpriced"].values())
        self.non_holder_claims = sum(x["claims"] for x in c["nonHolder"])

    def problems(self, period):
        """What does not add up inside the row itself."""
        c, d, out = self.cov, self.day, []
        if period != 1:
            out.append(f"{d}: period_days {period}, not 1")
        out += [f"{d}: market {m} not in the coverage" for m in (*MARKETS.values(), OLD_MARKET) if m not in c["markets"]]
        out += [f"{d}: excluded account {a} is not Convex" for a in c["excluded"] if a.lower() != CONVEX]
        read, counted = (sum(m[k] for m in c["markets"].values()) for k in ("logs", "counted"))
        priced = sum(x["claims"] for x in c["byRef"].values())
        placed = priced + sum(x["claims"] for x in c["excluded"].values()) + self.non_holder_claims + self.unpriced_claims
        if read != placed:
            out.append(f"{d}: {read} claims read, {placed} accounted for")
        if counted != priced:
            out.append(f"{d}: {counted} claims counted by market, {priced} by token")
        usd = sum(x["usd"] for x in c["byRef"].values())
        if abs(self.value - usd) > 1e-6 * max(1.0, abs(usd)):
            out.append(f"{d}: value {self.value} is not the sum of its priced tokens {usd}")
        return out


def read_rows(paths, a, b):
    """The window's rows by day, the problems, and the days outside the window."""
    by_day, bad, outside = {}, [], []
    seen = set()
    for path in paths:
        for r in rows(path):
            day = r.get("day")
            if day in seen:
                raise Bad(f"{path}: two rows for {day}")
            seen.add(day)
            if not a <= day <= b:
                outside.append(day)
                continue
            cov = r.get("coverage")
            missing = [p for p in PARTS if p not in cov] if isinstance(cov, dict) else None
            if missing is None or missing:
                bad.append(f"row without coverage: {day}" + (f" (no {', '.join(missing)})" if missing else ""))
                continue
            if type(r.get("value")) not in (int, float):
                raise Bad(f"{path}: {day}: value {r.get('value')!r} is not a number")
            row = Row(r)
            bad += row.problems(r.get("period_days"))
            by_day[day] = row
    if not seen:
        bad.append("no rows at all in the export(s)")
    gone = [d for d in day_range(a, b) if d not in seen]
    if gone:
        bad.append(f"no row for {len(gone)} day(s): {spans(gone)}")
    return by_day, bad, outside


# ---- the comparisons -----------------------------------------------------------------------------------------------

def compare(by_day, claims, tokens):
    """The exact comparison: (days compared, token-days compared, mismatches, what only 0x5e5c explains)."""
    bad, old, pairs = [], [], 0
    days = [d for d in claims.full if d in by_day]
    for d in days:
        row = by_day[d]
        want, convex, n = defaultdict(int), defaultdict(int), defaultdict(int)
        for c in claims.by_day.get(d, []):
            ref = tokens.ref(c["chain"], c["token"])
            want[ref] += c["amount"]
            n[c["chain"]] += 1
            if c["account"] == CONVEX:
                convex[ref] += c["amount"]
        for chain, market in MARKETS.items():
            got = row.cov["markets"].get(market, {}).get("logs", 0)
            if got != n[chain]:
                bad.append(f"{d}: {market} read {got} claims, scoping {n[chain]}")
        old_excess = 0
        for what, mine, theirs in (("raw", row.total, want), ("Convex", row.convex, convex)):
            for ref in sorted({*mine, *theirs}, key=tokens.name):
                x, y = mine.get(ref, 0), theirs.get(ref, 0)
                pairs += what == "raw"
                if x == y:
                    continue
                if ref == CJPY and row.old_claims > 0 and x > y:
                    if what == "raw":
                        old_excess = x - y
                    continue
                bad.append(f"{what} mismatch {d} {tokens.name(ref)}: Orion {x}, scoping {y} ({x - y:+d})")
        if old_excess:
            old.append(f"{d} CJPY +{old_excess} ({row.old_claims} claims)")
        elif row.old_claims:
            bad.append(f"{d}: {row.old_claims} claims on 0x5e5c but no CJPY above the scoping's")
    return days, pairs, bad, old


def weekly(by_day, claims, tokens, a, b):
    """Prints the weeks; returns the flagged ones."""
    print("\nweek (Thu)  days      net $  Convex $   fee $  unpriced  non-holder  over  |  scoping net $  Convex $    gap")
    print("            (Orion: stored rows; claims for the counts)                 |  (DEV-ONLY dollars, same days)")
    full, flagged = set(claims.full), []
    weeks = defaultdict(list)
    for d in day_range(a, b):
        weeks[week_of(d)].append(d)
    for w, ds in sorted(weeks.items()):
        have = [by_day[d] for d in ds if d in by_day]
        both = [r for r in have if r.day in full]
        net = convex = 0.0
        bare = 0
        for r in both:
            for c in claims.by_day.get(r.day, []):
                if tokens.ref(c["chain"], c["token"]) not in PRICED:
                    continue
                if c.get("usd") is None:
                    bare += 1
                elif c["account"] == CONVEX:
                    convex += c["usd"]
                else:
                    net += c["usd"]
        line = (f"{w}  {len(have)}/7  {sum(r.value for r in have):9,.0f} {sum(r.convex_usd for r in have):9,.0f} "
                f"{sum(r.cov['feeUsd'] for r in have):7,.0f} {sum(r.unpriced_claims for r in have):9d} "
                f"{sum(r.non_holder_claims for r in have):11d} {sum(len(r.cov['overBudget']) for r in have):5d}  |  ")
        if not both or net <= 0:
            line += "n/a (no day in the claims file)" if not both else "n/a (no scoping dollars)"
        else:
            gap = sum(r.value for r in both) / net - 1
            line += f"{net:13,.0f} {convex:9,.0f} {gap:+6.1%}"
            if abs(gap) > FLAG:
                line += " FLAG"
                flagged.append(w)
            if len(both) != len(have):
                line += f" (gap over {len(both)} of {len(have)} days)"
        if bare:
            line += f" ({bare} claim(s) without scoping dollars)"
        print(line)
    return flagged


def sums(by_day, b):
    print("\nOrion's stored dollars, net of fee, Convex excluded:")
    for n in (91, 182):
        ds = day_range(day_add(b, 1 - n), b)
        gone = [d for d in ds if d not in by_day]
        if gone:
            print(f"  {n} days: n/a ({len(gone)} day(s) missing)")
        else:
            total = sum(by_day[d].value for d in ds)
            print(f"  {n} days {ds[0]}..{b}: {total:,.0f} -> {total * 365 / n:,.0f} a year")


def share(by_day, tokens, prices, a, b):
    """The release gate (spec 5.3): prints it, returns its problems."""
    first = day_add(b, 1 - SHARE_DAYS)
    if first < a:
        return [f"the window has {len(day_range(a, b))} days: the {SHARE_DAYS}-day share needs {SHARE_DAYS}"]
    usd, claims = {True: defaultdict(float), False: defaultdict(float)}, defaultdict(int)
    amounts = {True: defaultdict(int), False: defaultdict(int)}
    for d in day_range(first, b):
        if d in by_day:
            for priced, part, key in ((True, by_day[d].counted, "byRef"), (False, by_day[d].unpriced, "unpriced")):
                for ref, n in part.items():
                    amounts[priced][ref] += n
                    claims[ref] += by_day[d].cov[key][ref]["claims"]
    bad = []
    for ref in sorted({*amounts[True], *amounts[False]}):
        if ref not in prices:
            bad.append(f"no DEV-ONLY price: {ref} ({tokens.name(ref)}), {claims[ref]} claim(s)")
        if tokens.decimals(ref) is None:
            bad.append(f"no decimals: {ref} ({tokens.name(ref)}), {claims[ref]} claim(s)")
    if bad:
        print("\npriced share: n/a (a claimed token has no price or no decimals)")
        return bad
    for priced, part in amounts.items():
        for ref, n in part.items():
            usd[priced][ref] = n / 10 ** tokens.decimals(ref) * prices[ref]
    p, u = (sum(usd[k].values()) for k in (True, False))
    if p + u <= 0:
        return ["priced share: n/a (no claim to value)"]
    s = p / (p + u)
    print(f"\npriced share (DEV-ONLY prices, {SHARE_DAYS} days, Convex and non-holders excluded): {s:.2%} (floor {SHARE_FLOOR:.0%}); "
          f"priced ${p:,.0f}, unpriced ${u:,.0f}")
    for ref, x in sorted(usd[False].items(), key=lambda i: -i[1]):
        print(f"  unpriced {tokens.name(ref)}: ${x:,.0f}, {claims[ref]} claim(s)")
    return [] if s >= SHARE_FLOOR else [f"priced share {s:.2%} is below {SHARE_FLOOR:.0%}: the release stops (spec 5.3)"]


def read_prices(path):
    doc = load(path)
    if not isinstance(doc, dict) or not isinstance(doc.get("prices"), dict):
        raise Bad(f'{path}: not a price set ({{"prices": {{"<ref>": <usd per token>}}}})')
    for ref, p in doc["prices"].items():
        if type(p) not in (int, float) or not 0 < p < float("inf"):
            raise Bad(f"{path}: price of {ref} is {p!r}")
    return doc["prices"]


# ---- commands ------------------------------------------------------------------------------------------------------

def report_decimals(tokens):
    bad, n = tokens.check()
    if not bad:
        print(f"decimals ok ({n} bridged tokens equal their Ethereum token's; the priced ones equal prices.yaml's)")
    return bad


def verdict(bad, note=""):
    print()
    for x in bad:
        print(f"FAIL: {x}")
    print(f"RESULT: FAIL ({len(bad)} problem(s))" if bad else f"RESULT: PASS{note}")
    return 1 if bad else 0


def c_sql(o):
    a, b = window_of(o.window)
    # $$-quoted literals: the query travels inside single quotes over ssh (sql-ro takes one argument).
    print(f"select id, to_char((observed_at - interval $$1 day$$) at time zone $$UTC$$, $$YYYY-MM-DD$$) as day, period_days, value, coverage "
          f"from observations where asset_id = $${ASSET}$$ and metric_key = $${METRIC}$$ and {ACTIVE} "
          f"and observed_at >= $${day_add(a, 1)}T00:00:00Z$$ and observed_at <= $${day_add(b, 1)}T00:00:00Z$$ order by observed_at, id")
    return 0


def c_claims(o):
    claims, tokens = Claims(o.claims), Tokens(o.tokens)
    print("\n".join(claims.lines()))
    n = defaultdict(int)
    for c in claims.all:
        n[tokens.ref(c["chain"], c["token"])] += 1
    print("  tokens (P = priced by Orion): " + ", ".join(f"{tokens.name(r)}{' P' if r in PRICED else ''} {k}" for r, k in sorted(n.items(), key=lambda i: -i[1])))
    bad = claims.unmapped(tokens) + ([] if claims.all else ["the claims file has no claims"])
    return verdict(bad + report_decimals(tokens))


def c_check(o):
    a, b = window_of(o.window)
    claims, tokens, prices = Claims(o.claims), Tokens(o.tokens), read_prices(o.prices)
    by_day, bad, outside = read_rows(o.rows, a, b)
    print(f"r7 weekly: {ASSET} {METRIC}, window {a}..{b} ({len(day_range(a, b))} days), {len(by_day)} row(s)")
    print("\n".join(claims.lines()))
    if not claims.all:
        bad.append("the claims file has no claims")
    bad += claims.unmapped(tokens)

    days, pairs, mismatches, old = compare(by_day, claims, tokens)
    print(f"\nexact: {len(days)} day(s) compared" + (f", {spans(days)}".replace(f" ({len(days)})", "") if days else "")
          + f", {pairs} token-days; {len(mismatches)} mismatch{'' if len(mismatches) == 1 else 'es'}")
    bad += mismatches
    if not days:
        bad.append("no day was compared: no day has both a row and a full day in the claims file")
    for x in old:
        print(f"  explained only by 0x5e5c, not verified: {x}")
    past = [d for d in day_range(a, b) if d not in set(claims.full)]
    if past:
        print(f"  not compared, outside the claims file's full days: {spans(past)}")
    if outside:
        print(f"  rows outside the window, not used: {spans(outside)}")

    flagged = weekly(by_day, claims, tokens, a, b)
    if flagged:
        print(f"{len(flagged)} week(s) outside +/-{FLAG:.0%}: explain each: {', '.join(flagged)}")
    unlisted = defaultdict(list)
    for d, r in sorted(by_day.items()):
        for ref, x in r.cov["unpriced"].items():
            if not x["known"]:
                unlisted[ref].append(d)
        for x in r.cov["nonHolder"]:
            print(f"  non-holder {d} {x['account']}: {x['claims']} claim(s), ${x['usd']:,.2f}")
        for x in r.cov["overBudget"]:
            print(f"  over budget {d} campaign {x['campaignId']} epoch {x['epoch']} on {x['contract']}: gross {x['grossRaw']}, reward {x['rewardPerPeriod']}")
    for ref, ds in unlisted.items():
        print(f"  unlisted token (neither priced nor known): {ref} ({tokens.name(ref)}) on {spans(ds)}")

    sums(by_day, b)
    bad += share(by_day, tokens, prices, a, b)
    bad += report_decimals(tokens)
    note = f", except {len(old)} day(s) explained only by 0x5e5c" if old else ""
    return verdict(bad, note + (f"; {len(past)} day(s) not compared" if past else ""))


def main(argv):
    p = argparse.ArgumentParser(prog="r7_weekly.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    for name, fn in (("sql", c_sql), ("claims", c_claims), ("check", c_check)):
        s = sub.add_parser(name)
        s.set_defaults(fn=fn)
        if name != "claims":
            s.add_argument("window")
        if name != "sql":
            s.add_argument("--claims", required=True)
            s.add_argument("--tokens", required=True)
        if name == "check":
            s.add_argument("--rows", nargs="+", required=True)
            s.add_argument("--prices", required=True)
    o = p.parse_args(argv)
    try:
        return o.fn(o)
    except (Bad, Stop) as e:
        print(f"r7_weekly.py: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
