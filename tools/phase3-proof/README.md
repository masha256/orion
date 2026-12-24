# Phase 3 R1 proof: flattening diff + allowlist

The R1 release proof (plan Task 7) compares each asset's `report yield <a> --day D --json` before (prod's current
release) and after (this branch) on a read-only prod copy. Most fields must be identical; a known set may differ
within bounds, listed in `r1-allowlist.json`. Python is `/usr/bin/python3`, stdlib only. Steps 3-8 (the copy, the
fetches, the runs, the purge and backfill rehearsals) are the controller's; this directory holds only the tools.

| File | Does |
|---|---|
| `flatdiff.py <old.json> <new.json> --allow <allowlist.json> --asset <a> [--json]` | Flattens both reports to `path -> scalar` and lists every differing path (`added`, `removed`, `changed`, old -> new) as ALLOWED or NOT ALLOWED, then warnings for allowlist entries that matched nothing and for `todo` placeholders. Exit 0 iff every differing path is allowed, 1 otherwise, 2 on bad input. |
| `test_flatdiff.py` | Unit tests: `python3 -m unittest tools/phase3-proof/test_flatdiff.py` |
| `r1-allowlist.json` | The R1 allowlist (brief Step 2). |
| `r2-allowlist.json` | The R2 (price swap) allowlist, from the Task 10 proof Mike signed 2026-11-15 (below). |
| `r2-allowlist-r43.json` | `r2-allowlist.json` plus Mike's R43 acceptances (2026-11-17, stage step 10): the allowlist prod's step 10 ran with (below). |
| `r2-prod-6to10.sh` | Reference only: the one script prod's R2 steps 6 (`--yes`) to 10 ran as, under Mike's conditional pre-approval (2026-11-18), stopping at the first deviation (below). |
| `r3-s0.sh` .. `r3-s4.sh`, `r3-lib.sh`, `r3_check.py` | The R3 release block's five scripts (docs/ops/deploy.md "Phase 3 R3 release": s0 steps 0-1, s1 2-4, s2 5-6, s3 7-8, s4 9-10), their shared shell part (arguments, the ssh calls, the `--fake <dir>` mode and its slug rule) and their checks (one subcommand each; expected counts only from step 1's `~/r3-<env>/expected.json`); s2 and s3 take `--resume` after a STOP inside their `--yes` loop. |
| `test_r3_scripts.py`, `fixtures/r3/` | The scripts in `--fake` mode: a happy path per script, one STOP per artifact (incl. the wrappers' old-locator count, leftovers after `--yes`, the step-4 pre-check), the step-4 levels race, and `--resume`. `python3 -m unittest tools/phase3-proof/test_r3_scripts.py`; `fixtures/r3/generate.py` rewrites the fixtures. |
| `r4-backfill.sh <stage\|prod> [--expect-fees <n>] [--fake <dir>]`, `r4_check.py` | Phase 3 R4's history step on an env already on the R4 release (docs/ops/deploy.md "Phase 3 R4 release" step 3): the `flow_usd.fees` purge (sql-ro counts, dry run, `--yes` only on a typed `yes`, the export printed), then `job run-now backfill aero` for the five pool metrics in 7-day chunks (at most ceil(missing / 7) + 1 jobs, each waited for), then the sql-ro check of one active row per metric per day 2026-10-22 -> yesterday; refuses the backfill gate and the RPC quiet windows. Its checks are `r4_check.py` subcommands; `--fake` follows r3-lib.sh's slug rule. |
| `r4_acceptance.py <orion rows> <defillama json> --dl-stamp start\|end [--to D]` | DEV-ONLY, offline (saved files only): per day 2026-10-23 -> D, `voter_fees + vote_incentives + protocol_subsidy` vs DefiLlama holders revenue, FAIL past ±3% (2026-10-22 exempt). `--print-sql` prints the sql-ro query whose saved result it reads. |
| `r4-allowlist.json` | The R4 gate (Task 10, signed by Mike 2026-11-28): AERO only, the 268 exact paths the prod-copy proof showed differing (old orion-2026.11.21.1 vs new 112b441, D 2026-11-26 and D-91); revenue x[1.00, 1.16], holders x[0.94, 1.04] and cash yield x[0.94, 1.06] ratio-pinned to the signed table, scope/window/`onchain_usd` value-pinned, the rest unbounded. The ratio pins hold at the gate's D only (at D-91 AERO's pre-merger revenue is 0). The 12 other assets have no entry. |
| `r4-gen-scan.py --scoping <dir> [--indent 10]` | Generates `assets/aero.yaml`'s pool-scan block from the R4 scoping files (`--indent 10` reproduces it byte for byte). |
| `test_r4.py`, `fixtures/r4/` | All of the above: the acceptance rules, the window and chunk rules, the backfill script in `--fake` mode (happy path, every STOP), the filled allowlist (exact paths, bounds, other assets fail closed), and the generator (`R4_SCOPING_DIR=<scoping dir>` enables the byte-for-byte check). `python3 -m unittest tools/phase3-proof/test_r4.py` |
| `r5-backfill.sh <stage\|prod> [--expect-purge <n>] [--fake <dir>]`, `r5_check.py` | Phase 3 R5's history step on an env already on the R5 release, history read BEFORE it is purged: refuses the backfill gate and the RPC quiet windows (r4_check.py's rule); one `job run-now backfill hype --metrics flow_usd.af_fee_buys,flow_usd.af_fee_inflow,flow_usd.hype_burned --backfill-days <days 2026-09-29 -> yesterday>`, waited for; the sql-ro check of exactly one active one-day row per day 2026-09-29 -> yesterday (af_fee_buys, af_fee_inflow) and 2026-10-03 -> yesterday (hype_burned), with each metric's per-day basis counts; then the purge of `flow_usd.af_buyback`, `flow_usd.revenue_proxy`, `flow_usd.af_buys_direct` (sql-ro counts and open anomalies, dry run, `--yes` only on a typed `yes`, the dry-run and `--yes` counts printed side by side with the export file, none left after). Sources r3-lib.sh (the ssh call with `-n`, `sql-ro` quoting, `--fake`). |
| `r5_acceptance.py <report json> <dl-devref json> <rows json> [--window FROM..TO] [--json]` | DEV-ONLY, offline (saved files only): per day 2026-09-29 -> D and per window (the report window, 7-day blocks back from D, each `--window`), `trading` (af_fee_inflow / 0.99) + `burned_fees` (hype_burned) + reserve accrual (the report's reserve_yield windowSum / daysMeasured per day) vs DefiLlama holders revenue, and fee buys vs inflow (the direct share). Reports the DefiLlama gap, never fails on it; exit 1 only when af_fee_inflow misses a day of 2026-09-29..D. `--print-sql` prints the sql-ro export the rows file is. |
| `r5-allowlist.json` | The R5 gate, SKELETON: HYPE only, every entry a `todo` placeholder (inert); Task 7 (controller) fills exact paths and values from the prod-copy proof. The 12 other assets have no entry. |
| `test_r5.py`, `fixtures/r5/` | All of the above: the acceptance tables and its one failure (a missing inflow day), the backfill script in `--fake` mode (happy path in order backfill -> verify -> purge, every STOP, nothing purged after one), and the skeleton allowlist. `python3 -m unittest tools/phase3-proof/test_r5.py`; `fixtures/r5/generate.py` rewrites the acceptance fixtures. |
| `r6-backfill.sh <stage\|prod> [--expect-purge <n>] [--keep-burn-history] [--fake <dir>]`, `r6_check.py` | Phase 3 R6's history step on an env already on the R6 release: refuses the backfill gate and the RPC quiet windows (r4_check.py's rule); SOL prices `job run-now backfill-prices --from 2026-10-16 --to <today> --refs <SOL>` (when a day lacks its 24 chain hours) and PUMP `--from 2026-11-30 --to 2026-12-01` (while the 11-30T06:00Z hour is unpriced), each waited for and checked over sql-ro; per revenue line that misses a day, cheapest first (mayhem, terminal, pumpswap sol, pumpswap usdc, curve, app), `job run-now backfill pump --metrics <m> --backfill-days <n>` for n = 7, 14, 21, ... up to the line's span (ruling R24: one job per ~7-day step, each waited for, each checked to `fit` before the next closed window; resumable per step), refusing while a pump backfill job is already queued or running (`jobs`); the burn pair's refill from 2026-11-29; the sql-ro check of one active one-day row per day from each line's `started` to yesterday; then the purges: `flow_usd.llama_revenue` (all) and, unless `--keep-burn-history`, the burn pair's `contract_state` rows `--until 2026-10-17` (exactly `--expect-purge` live rows each, default 363), dry runs, one typed `yes`, `--yes` == dry run, exports printed, none left, first burn row 2026-10-18T00:00Z. Sources r3-lib.sh. |
| `r6_acceptance.py <rows json> <dl-devref json> <FROM..TO> [--usdc-scan <json>] [--json]` | DEV-ONLY, offline (saved files only): per day and over the window, PUMP's six lines vs the scoping figures (curve, Mayhem reserved drop, Terminal's SOL part; app USDC and sweeps; PumpSwap as reference only) and DefiLlama's children, coverage of DefiLlama's parent total, the burn vs the buyback halves; the PumpSwap USDC line vs a fresh AT8Sy scan when given. Reports every gap, never fails on one; exit 1 only when a line (or `flow_usd.buyback`) misses a day on or after its `started`. `--print-sql` prints the sql-ro export the rows file is. |
| `r6-allowlist.json` | The R6 gate (Task 10, RET-273): PUMP only, the 219 exact paths the prod-copy proof's PUMP flatdiffs showed (old orion-2026.12.07.1 vs the branch before and after the backfill + purge, D 2026-12-06 and D-91), one entry each with its reason (no wildcard, so no two overlap); config strings value-pinned where the proof's value is today's config, removals pinned absent, numbers unbounded (the copy held only 2026-12-01..07, so revenue at D was null there: the stage table Mike signs is the check). The 12 other assets have no entry (0 diffs in the proof). |
| `test_r6.py` | All of the above, on synthetic inputs built in the test: the acceptance tables and their one failure (a missing line-day), the checks (queries, `--backfill-days`, `started` days against assets/pump.yaml), the backfill script in `--fake` mode (happy path in order prices -> lines -> burn -> verify -> purge, `--keep-burn-history`, reruns, every STOP, nothing purged after one), and the allowlist against the proof's PUMP reports in `fixtures/r6/` (every recorded PUMP diff allowed, every entry used, pins fail closed, nothing allowed for the 12 others). `python3 -m unittest tools/phase3-proof/test_r6.py` |
| `r7-backfill.sh <stage\|prod> [--check] [--fake <dir>]`, `r7_check.py` | Phase 3 R7's history step on an env already on the R7 release, right after a nightly (docs/ops/deploy.md "Phase 3 R7 release" steps 3-4): the ten refs' price hours, then CRV's claims backfill in windows of 30, 60, 91, 120, 150, 190 days, each waited for and its days counted, then the go/no-go (91 consecutive days). `--check` runs only the go/no-go. It never purges. Sources r3-lib.sh. |
| `r7_weekly.py sql\|claims\|check` | DEV-ONLY, offline (saved files only): CRV's stored vote-incentive days against the scoping's per-claim file (raw amounts, zero tolerance), the weekly dollar table, the 91- and 182-day sums, the 90% priced-share gate and the decimals check (section "R7" below). |
| `test_r7.py`, `test_r7_weekly.py` | The script in `--fake` mode (order, reruns, every STOP, GO and NO-GO), the deploy block's paths and verbs, and the proof table on hand-made inputs (each kind of missing data, one-unit mismatches, the 0x5e5c rule). `python3 -m unittest tools/phase3-proof/test_r7.py`, and the same for `test_r7_weekly.py` |

## Paths

Dict keys are joined with `.` (`incomeStatement.volume.annualized`). A list whose elements are all objects with a
unique scalar `id` is keyed by it (`incomeStatement.dilution.releases[id=unlocks].tokensPerYear`,
`incomeStatement.revenue.lines[id=business].crossCheck.metric`), any other list by index
(`incomeStatement.provenance.thirdParty[0]`). An empty object or list is a leaf (`{}` / `[]`), so a list emptied by
R1 shows as `[0]` removed plus the `[]` leaf added. Two numbers of equal value are equal (`2` vs `2.0`); `true` is not
`1`. The top-level `asset` of both files must be `--asset`.

No two values share a path. A backslash, `.` or `[` inside a key is escaped with a backslash (`{"a.b": 1}` is
`a\.b`, `{"a": {"b": 1}}` is `a.b`). A number id is tagged `#` (`[id=#1]`); a string id escapes a backslash, `]`
and a leading `#` (`[id=1]` is the string `"1"`). Should two values still flatten to one path, or a file repeat a key,
flatdiff exits 2. Real reports use identifier keys and string ids, so their paths carry no escapes.

## Allowlist format

```json
{
  "_comment": "keys starting with _ are ignored",
  "*":   [ { "glob": "<path glob>", "reason": "<why>" } ],
  "lit": [ { "glob": "incomeStatement.dilution.releases[id=unlocks].tokensPerYear", "rel": 0.0007, "reason": "<why>" } ]
}
```

- Keys: an asset id, or `*` (applies to every asset). Entry keys: `glob` (required), `reason` (required, non-empty),
  `rel` / `abs` (optional, finite, >= 0), `ratio` (optional, `[lo, hi]`: two finite numbers, 0 < lo <= hi), `old` /
  `new` (optional, any JSON value), `absent` (optional, `"old"` or `"new"`), `todo` (optional bool). Any other key, a
  malformed value (a `ratio` that is not such a pair included), a duplicate key (an asset listed twice, say: JSON
  would keep only the last) or a glob that is blank or starts with `*` (a bare `*` would allow everything; name the
  first path segment literally) exits 2.
- Glob: only `*` is special and matches any run of characters including `.` and `[...]`; brackets are literal; the
  glob must match the whole path. `incomeStatement.volume.*` does not match `incomeStatement.volume` itself (list both
  when the object itself may become null).
- A differing path is allowed when at least one applicable entry (`<asset>`'s or `*`'s) matches it and every matching
  entry holds. An entry without `rel`/`abs`/`ratio` holds for any change (added, removed, any type). A bounded entry
  holds only for a numeric change with `|new - old| <= abs`, `|new - old| / |old| <= rel` or `lo <= new / old <= hi`
  (`ratio`): any one of its bounds, when several are given. The ratio is signed (old -10, new -9 is 0.9; a sign change
  never holds); with old = 0, rel and ratio hold only when nothing changed. So a broad unbounded glob never loosens a
  bounded entry on the same path, and a bounded path that turns null fails.
- Value pins (any entry, checked before a bound): `old` / `new` require that side to be present and equal to the
  value (numbers by value, `2` == `2.0`; anything else by type and value, so `[]` is not `{}`; `"old": null` pins the
  value null). `"absent": "old"` requires the path to be `added`, `"absent": "new"` `removed`; `absent` naming a side
  that also carries a value exits 2. So `{"glob": "incomeStatement.flags[0]", "old": "third_party: x", "absent":
  "new"}` allows only the removal of exactly that flag: a replacement value at `[0]` fails.
- Positional paths: an index (`flags[3]`, `provenance.sources[2]`) is where the entry sits in the prod-copy run's
  report. Another env may hold it at another index (the golden fixture has VVV's flag at `[2]`, prod at `[3]`): there
  flatdiff fails closed (the pinned value doesn't match, or the path has no entry). Re-derive the index from that env's
  pre-deploy report (`before/<a>.json`), keep the pinned value, and re-run; never drop the pin.
- `"todo": true` marks a placeholder: inert (allows nothing), listed as `WARN todo`. The controller replaces each one
  with the exact paths the first diff run shows (each with its reason) and removes the flag.
- An applicable entry that matched no differing path is listed as `WARN unmatched` (no effect on the exit code).

`r1-allowlist.json` (brief Step 2): CAKE, UNI `incomeStatement.volume` and `incomeStatement.volume.*` (volume becomes
not_measured); LIT the unlocks line's `tokensPerYear` at rel 0.0007 (the +0.066%: Lighter's 500M vs DefiLlama's
499.67M). LIT has no unbounded dilution glob (fix round 1): `dilution.releases[id=unlocks].id`,
`dilution.emissionsPerYear` and `dilution.supply.burnedPerYear` (buyback burns: holder flow) are exact (abs 0),
`dilution.supply.addedPerYear` is rel 0.0007 and `dilution.supply.netPct` abs 0.00013 (final review I-2), so a release line added or
removed has no entry and fails. Ruling R21: the change flows into every dilution-derived field, so
LIT also bounds at rel 0.0007 `yields.dilution`, `perToken.dilution`, `perToken.perTokenFdv.dilution`,
`dilution.pct`, `dilution.tokensPerYear`, the unlocks line's `yield` (`dilution.releases[id=unlocks]`) and both fields
of `yields.dilutionLines[id=unlocks]` (all under `incomeStatement.`), and `dilution.supply.netPerYear` at abs 120000
tokens (added minus burned, so its relative change can exceed 0.07%). The two abs bounds are date-bound: the delta is
~9,210 tokens per monthly tranche in the (now, now + 365 d] window, 10 tranches on 2026-11-12, 11 from 2026-11-29, 12
from 2026-12-29 (netPerYear 92,100 / 101,310 / 110,520; netPct 9.38e-5 / 1.03e-4 / 1.13e-4). abs 120000 / 0.00013
cover the 10-12 tranche range and are valid for a release run through 2027-01-28; re-derive them after that. The four net-of-dilution fields
(`holderFlow.netOfDilution`, `perToken.holderFlow.netOfDilution`, `perToken.perTokenFdv.holderFlow.netOfDilution`,
`yields.netShareholder`) each get their own rel 0.0008: net = holder flow - dilution, so the +0.066% moves the net by
~0.073% (the prod-copy run: rel 0.000729). PUMP has the R21 paths at rel 1e-12. VVV the business line's `crossCheck`
fields. Provenance / flags (controller addendum, from the prod-copy run; exact paths, no globs): LIT
`incomeStatement.flags`, `flags[0]`, `provenance.thirdParty`, `provenance.thirdParty[0]`; VVV `flags[3]`,
`provenance.sources[2]`, `provenance.thirdParty`, `provenance.thirdParty[0]`, `provenance.thirdParty[1]`. Each is
value-pinned to the run's value (final review Minor 1): LIT `flags[0]` old `"third_party: holders.buyback.cross_checks"`
and `provenance.thirdParty[0]` old `"holders.buyback.cross_checks"`, each absent in new; LIT `flags` and
`provenance.thirdParty` absent in old, new `[]`; VVV `flags[3]` old `"third_party: revenue.business.cross_check,
holders.burn.cross_checks"`, `provenance.sources[2]` old `"third_party:api.llama.fi"`, `provenance.thirdParty[0]` old
`"revenue.business.cross_check"`, `[1]` old `"holders.burn.cross_checks"`, each absent in new; VVV
`provenance.thirdParty` absent in old, new `[]`. Every other
asset showed no provenance / flags / checks diff and has no entry there. No `todo` placeholder remains. AERO has no entry (its report
must be `cmp`-identical); revenue, cost of revenue, holder flow and grades get none beyond the R21 dilution-derived
fields.

`r2-allowlist.json` (Phase 3 R2, used by docs/ops/deploy.md "Phase 3 R2 release" step 10 for D and D-91): built from
the Task 10 proof on the prod copy, old release `orion-2026.11.12.1` before any chain price vs this branch after the
prices backfill, `data reprice`, `data rebuild-price-levels` and both purges, report days 2026-11-13 and 2026-08-14
(13 assets x 2 = 26 reports; signed table: the proof's `C2/headline.txt`). flatdiff exits 0 on all 26 pairs.
- Bounds (ruling R41): every bound = max(the fitted bound, the class floor). The fitted bound is 2x the measured max
  |rel| over both days (rounded up to 3 significant figures; `growth.change`, `growth.annualized`, `yields.pegTrailing`
  and `unreconciled.*` use `abs` = 2x the measured max |abs|, since their base can be near or cross zero; five
  float-noise paths, measured rel <= 3.4e-16, floored at rel 1e-12). The class floors come from the measured 90-day
  hourly |chain/CoinGecko - 1| p99 on the copy (the proof's `gap-90d.txt`):
  - (a) single-instant price-derived (`price`, `marketCap`, `fdv`, `priceBasis.price`, `perToken` dilution and
    `netOfDilution`, `holderFlow.netOfDilution`, `yields.*`, line / bucket `yield`): rel = 2x the asset's price-token
    p99 rounded up to 0.5%: CAKE 0.06, CRV 0.06, LINK 0.055, SKY 0.035, UNI 0.075, VVV 0.07, SDCRV 0.07, YCRV 0.10;
    0.10 where no CoinGecko pair was measured (HYPE, LIT, PUMP, AERO, CVXCRV).
  - (b) USD flow aggregates (`revenue`, `costOfRevenue`, `grossProfit`, `holders`, `protocol`, `operatingCosts`,
    `holderFlow`, `belowLine`, `volume`, their lines and buckets: `annualized`, `gross`, `net`, `fromRevenue`,
    `fromBelowLine`, `windowSum`, `apportion.bySum` / `totalSum`, ...; the `perToken` flows; `unreconciled.annualized`):
    rel 0.02.
  - (c) growth: `.change` abs 0.05, `.annualized` abs 0.2, `.current` / `.prior` rel 0.02.
  - (d) `yields.pegTrailing`, `yields.multiple`, `multiples.*`: rel 0.25. Where the fitted bound is the other kind
    (`pegTrailing` abs, YCRV `unreconciled.annualized` abs) the entry keeps both (either holds).
  Each class entry is an exact path, one for every path of its class present in the asset's proof reports (old or
  new, either day), whether or not it moved there; each reason names the class, the floor and its source. Fitted
  entries outside the classes keep their 2x proof bound (`ratios.payoutRatio`, `provenance.methods.*`,
  `apportion.mix`, `unreconciled.pct`). Largest bounds: (a) rel 0.153 (PUMP `yields.netShareholder`, fitted); (b) rel
  0.022 (SDCRV bribes line, fitted); (c) rel 0.157 (CAKE `protocol.growth.prior` and treasury lines, fitted), abs 1.3
  (VVV burn `growth.annualized`, fitted); (d) rel 0.25 (floor).
- Text: `*` pins `incomeStatement.priceBasis.flows` (same old/new on all 13); per asset `priceBasis.source` /
  `sourceType` (market_data:coingecko -> contract_state / first_party_api `price.token`) and each line's `priceBasis`
  (`mixed` -> `hourly`; PUMP `legacy` -> `mixed`) are value-pinned to the proof's values.
- No entry for token amounts, supply, grades, counts or any non-USD field (`dilution.*`, `yields.dilution`,
  `yields.dilutionLines`, line `share` / `haircut`; none differed). AERO gets class (a) entries only (25 paths: its
  flows are not repriced in R2, so revenue, holder flow and growth stay exact; its `multiples.*` and `yields.*` are
  mcap over exact flows and take the (a) floor 0.10). No `todo` placeholder.
- The release compares the env's own default day `d` and `d` - 91. A move beyond a floor, a path absent from the
  proof's reports (a new line id), or a ratio outside the classes moving beyond its 2x proof bound fails closed (exit
  1: stop and bring it to Mike (deploy.md step 10), never widen a bound on the spot.

`r2-allowlist-r43.json` (ruling R43, Mike 2026-11-17 "Accepted"; prod's step 10 ran with it: 26/26 exit 0): every
entry of `r2-allowlist.json` at `orion-2026.11.15.1` unchanged, plus the 9 paths stage's step 10 stopped on (22/26
passed with `r2-allowlist.json`). Each changed entry's reason starts its R43 part with `R43 (Mike 2026-11-17`;
`test_flatdiff.py` pins that exactly these 9 differ from `r2-allowlist.json`:
- CAKE, LINK `incomeStatement.provenance.methods.measured`: abs 1e-12. Float rounding of a share that sums to 1
  (`1` <-> `1.0000000000000002`); the R2 proof never showed it, so it had no entry.
- PUMP `incomeStatement.ratios.payoutRatio`: rel 0.001. It follows PUMP's -0.04% flow reprice; stage moved -0.01%
  (0.45993 -> 0.45988). The proof showed no move there, so (R42: no class for ratios) it had no entry.
- SKY `growth.change` / `growth.annualized` of `holderFlow.lines[id=stakers]`, `holders.lines[id=stakers]` and
  `revenue.lines[id=surplus_usds]` (6 paths): the R41 abs floor kept, rel 0.001 added (either holds). The prior window
  is tiny (prior $24.3k vs current $7.05M, a ~289x change), so a 0.018% reprice moved `.change` 289.284 -> 289.336
  (abs 0.052 > the 0.05 floor) and `.annualized` (~7.56e9) far past its abs 0.2.

**Lesson (for every later allowlist): an abs floor on a growth figure needs a rel alternative when the prior period
is tiny.** `change` = current / prior - 1 and `annualized` compound it, so a tiny prior makes both huge, and the same
small relative reprice that the class floors were built for becomes a large absolute move. Give each `growth.change` /
`growth.annualized` class entry both bounds: the abs floor (it holds where the base is near or crosses zero, as R41
intended) and a rel alternative (R43: rel 0.1%, ~5x the measured 0.018-0.02%), since an entry holds when either
does. Before signing an allowlist, check the proof reports for any line whose prior window is under ~1% of its
current.

`r2-prod-6to10.sh` is kept as the worked example of the runbook rule "put pre-approved `--yes` steps and their
condition checks into ONE script that exits at the first deviation" (each separate call can raise its own approval
prompt). It is a record, not runnable as is: it sources the session file `$TMPDIR/r2prod.sh` (defines `A`, `day`,
`d91` and `PR`, as in deploy.md R2 step 0), writes under `~/r2-prod/`, reads the addendum from Raymond's workspace and
runs flatdiff from the release worktree `.worktrees/rel-r2-prod` (removed after the release). Its yCRV `compare-usd`
re-check after step 6 is the one deploy.md step 5 now documents.

## R3 (circulating supply): the `ratio` bound

Class S of the R3 allowlist (plan N4: the circulating-derived paths `marketCap`, `multiples.mcapTo*`,
`perToken.{revenue,grossProfit,holderFlow.*,dilution,circulatingSupply}` on the 12 changed assets) uses `ratio`: the
signed proof's new/old ratio +- 0.01, e.g. `{"glob": "marketCap", "ratio": [1.24, 1.26], "reason": "..."}`. It is
relative by construction, so a multiple over a near-zero base holds where an abs floor would not; class S has no
abs-only entry. Class L (source labels) uses exact `old`/`new` pins. The R43 lesson above still binds class G: a
growth `.change` / `.annualized` entry, should the proof ever force one, carries the abs floor AND a rel alternative.

## R4 (AERO revenue on chain): history and acceptance

`r4-backfill.sh` runs after the deploy (on the old release `data purge` refuses the still-configured `flow_usd.fees`,
`purge_configured_metric`): purge, backfill, verify in one call. It resumes: a purge already done is skipped, and each
job scans the oldest missing days, so a STOP mid-loop is fixed and rerun. The purge prompt reads stdin and the ssh
calls use `-n`, so `echo yes | r4-backfill.sh <env>` works once the dry-run lines were read. `r4_acceptance.py` is the
spec's ±3% DefiLlama comparison (dev reference only, never in `src/`): save Orion's rows (`data show aero --json`, or
`sql-ro` with its `--print-sql` query) and a DefiLlama holders-revenue download first; it reads nothing else. Its
`--dl-stamp` is required: `start` for a raw `api.llama.fi` chart (the row stamped D covers D, as the R4 scoping
measured), `end` for Orion's stored DefiLlama rows or the prod purge export (stamped D+1 covers D). The
live golden `tests/live/aeroPoolScan.live.test.ts` (`ORION_LIVE_RPC=1`, RPC URLs from the environment) re-reads
2026-11-26 against `tests/fixtures/poolscan/live-2026-11-26.json` (0.5% or $1 per chain and figure).

## R5 (HYPE revenue first-party): history and acceptance

`r5-backfill.sh` runs after the deploy, in an order that matters: the fee-buys and inflow adapters take the days the
fills API no longer serves (it keeps the newest 10,000 fills, ~26 days) from the stored `flow_usd.af_buys_direct` rows
(ruling R12), so the backfill job and its sql-ro check come first and that metric is purged last. On the old release
the job is refused (`invalid_backfill_params`: the new metrics are not configured) and so is the purge
(`purge_configured_metric`). `--backfill-days` is the count of days 2026-09-29 -> yesterday (UTC) at run time (64 on
2026-12-02); orion-remote takes the metrics comma-separated (`--metrics a,b,c`, it refuses a repeated flag) and hands
Orion one `--metric` each. hype_burned's first day is 2026-10-03; a row before it, a missing day, a second active row
or a row that is not one day long STOPs before any purge. A rerun after the purge queues nothing and only verifies
(the history is gone, so a new backfill could not rebuild those days); a rerun with every day stored skips the job.
The prompt reads stdin and ssh uses `-n`, so `echo yes | r5-backfill.sh <env>` works once the dry-run lines were
read. `--expect-purge <n>` pins the total the controller re-read from prod (scoping 2026-12-01: 310 + 421 + 64+).

`r5_acceptance.py` is the spec's section 7.3 DEV-REF table (dev reference only, never in `src/`): save the report
(`ssh ... report yield hype`, which prints JSON), a DefiLlama `summary/fees/hyperliquid?dataType=dailyHoldersRevenue`
download (each row stamped 00:00 UTC of the day it covers) and the rows export (`sql-ro` with its `--print-sql` query:
`{"rows": [{metric_key, day, value, coverage}]}`, or the bare list; `day` is the covered UTC day, `coverage` the row's
coverage JSON, whose `basis` the table shows). The reserve accrual is the report's mean daily rate (payments are
monthly), so a per-day gap swings around payment days; read the windows. It reads nothing else and judges only
af_fee_inflow's completeness: the ~14% DefiLlama gap (M7) and the +5.2% direct inflow are for the proof to explain,
not to tune to.

After the release (final review M3, M4):

- **An outage longer than 7 days leaves holes.** Each nightly writes and re-reads only the last 7 closed days of
  `af_fee_buys`, `af_fee_inflow` and `hype_burned`, so days missed by an outage of more than 7 days stay missing (the
  report shows them as gaps) until someone runs `job run-now backfill hype --metrics
  flow_usd.af_fee_buys,flow_usd.af_fee_inflow,flow_usd.hype_burned --backfill-days <N>` (N = days from the first
  missing day to yesterday). The fee paths can only be rebuilt inside the fills API's memory (the newest 10,000 fills,
  ~20 days at today's pace) once `flow_usd.af_buys_direct` is purged: a hole older than that stays a hole. Run it as
  soon as the outage ends.
- **The burns backfill raises one `hype:supply_gap:<day>` advisory per historical missed nightly.** Every pair of
  `total_supply` / `hype_supply_gross` readings more than 36 h apart is spread evenly over its days and flagged (ruling
  R10), so the backfill over 2026-10-03 -> yesterday opens one advisory `cross_check_mismatch` per old missed night.
  They are expected: list them (`anomalies hype`), check each one's dates against the nights the nightly did not run,
  and acknowledge them after the release. A gap on a night that did run is not expected: bring it to the thread.

## R6 (PUMP revenue first-party): history and acceptance

`r6-backfill.sh` runs after the deploy and after Mike's `orion-host.sh` re-run from the R6 snapshot (the burn purge
needs orion-remote's `data purge --until`, added in R6; an older orion-remote refuses the flag and the script stops at
that dry run, nothing purged). The order matters:

1. **Prices first.** A pump adapter values a SOL line at the day's mean of its 24 hourly SOL/USD chain prices and skips a
   day without them (`solDayPrices`). The ingest path does fill missing hours itself: `ctx.chainHourPrices`
   (src/ingest/run.ts) runs the run's price writer for the requested hours before it reads the stored rows ("the fetch
   ensures them through the price writer first"). But one backfill job asking for ~50 days of hours would price them
   inside the revenue job. So the script runs the `backfill-prices` job for the SOL ref from 2026-10-16 (its
   `valid_from`, plan decision 6) first, then checks over sql-ro that every day 2026-10-17 -> yesterday has 24 hours. The
   PUMP refill 2026-11-30..12-01 fills the hour the old 8-transaction read budget dropped (spec M12). The script checks
   over sql-ro that `2026-11-30T06:00Z` now has a chain price instead of `read_budget_spent`.
2. **Each revenue line in ~7-day steps** (ruling R24). An explicit `--backfill-days` run lifts the planner's
   `max_scan_days` cap to the window (ruling R22, `SourceContext.explicitBackfill`); routine runs and a first run's
   default window stay capped. The script queues each line in growing windows, `--backfill-days` 7, 14, 21, ... up to
   the line's span (its `started` to yesterday, the last step exact: curve 7 ... 49, 52 on 12-08), and waits for each
   job before the next. Stored days are skipped (plan decision 3), so each step reads its ~7 new days plus yesterday
   (always re-read).
   - **A job stores nothing until it ends**: an adapter returns its whole series at the end, and one bad day fails it.
     So resumability is **per step (~7 days), not per day**. A killed step (daemon restart, deploy drain) loses only its
     own days. A failed day (e.g. a missing Mayhem sweep, a recipient rotation) fails its whole step, and the runner
     STOPs naming the job, the line and the step (`--backfill-days <n> of 7..<span>`) with the job's error; the steps
     after it are not queued. Fix the cause, then rerun: the rerun queues the line again from 7 days, and the steps
     already done cost only their signature paging (their days are stored and skipped).
   - **Each step holds the daemon's single worker for <~1.5 h** (the app fee's 8 days x ~4.5k calls at 8/s ~ 1.25 h),
     so the hourly `levels` job runs between steps; the job's poll budget is `R6_POLLS` (default 240 one-minute polls).
   - Before each step `fit` checks that its estimate (the step's missing days not in the previous step's window, plus
     yesterday, x calls per day / `R6_RATE`, default 8/s) ends before the next closed window opens: the daemon never
     pre-empts a job, so a step started late would hold up the nightly. A STOP there is a timing stop: rerun after the
     named time. The per-day call estimates are curve ~3k, app fee ~4.5k, Mayhem ~1.1k, PumpSwap ~1-1.2k each,
     Terminal ~0.2k (its USDC leg adds ~15-50: HDyBe6's ~5 signature pages, one page per destination, the forwards and
     their swaps, and the first 120 s after the day's end: one boundary search and one signature page each).
   - Before each job, the script reads `jobs` and STOPs if a pump backfill job is already queued or running (e.g. one
     left running after an ssh drop mid-wait): wait for it to end, then rerun.
   - The duplicate guard sees only the newest 100 job slots of `jobs` (about 4 days); an older queued or running job
     is not seen.
3. **Burn refill.** `flow_usd.buyback,flow_tokens.buyback` from 2026-11-29 refill the 11-30 USD row.
4. **Verify**, then **purge**: `flow_usd.llama_revenue` (all rows, 552 on prod at 12-06; the count is read live) and the
   burn pair's DefiLlama-filled days, `--source-type contract_state --until 2026-10-17` (ruling R13). A daily row sits at
   the end of its day, so `--until 2026-10-17` takes the days up to 10-16 (observed_at <= 10-17T00:00Z). Prod had 363
   live rows each on 12-07, 2025-10-20..2026-10-17T00Z. The first row left is 2026-10-18T00:00Z (day 10-17, the first
   on-chain burn day). `--expect-purge <n>` pins the live count per burn metric (superseded rows are purged too and
   counted apart). `--keep-burn-history` skips the burn purge, for the open question of keeping those rows until
   2027-01-15. Run it again without the flag later: it then only purges.

The prompt reads stdin and ssh uses `-n`, so `echo yes | r6-backfill.sh <env>` works once the dry-run lines were read.
To recompute a stored day (an RPC answer later found wrong), purge that day's rows first, then backfill: a backfill
never re-reads a stored day (ruling R4).

`r6_acceptance.py` is spec 8.3's DEV-REF table (dev reference only, never in `src/`). Save the rows export (`sql-ro`
with its `--print-sql` query), a DefiLlama `summary/fees/pump?dataType=dailyRevenue` download (with
`totalDataChartBreakdown`) and, for the PumpSwap USDC line, a fresh scan of the claimer's USDC ATA AT8Sy
(`{"YYYY-MM-DD": usd}`, the same gross the adapter writes). It reads nothing else. The plan's `<report>` argument is
this rows export: the yield report holds window sums, not days.

**Stated limits** (the Terminal and curve ones are also stated in those rows' source detail):

- **Terminal top-ups from other wallets are invisible.** Ruling R19 subtracts lamports that the scanned treasury/buyback
  transactions move into J5XGH or DoAsx. A top-up from any other wallet would need scans of DoAsx/J5XGH (~25k tx/day),
  so it is counted as fees.
- **Terminal's USDC leg (ruling R31).** J5XGH swaps SOL to USDC (PumpSwap pool Gf7sXM…) into its USDC account HDyBe6…
  and forwards it within seconds to 899bwz… (E6HyA4's) or Y112Hn… (EkEoyR's); USDC-quoted trades pay 1% into HDyBe6
  directly. The day adds ΔHDyBe6 + those forwards, at par, to P_SOL × the SOL part; the row's `amount` is the value in SOL
  (value / price), the SOL part is in its detail (`<d>: sol_part <n> SOL`). Only HDyBe6 ∩ destination signatures are
  read (the forwards), plus each forward's swap (the 120 s walk back, as the fixture capture). **An HDyBe6 outflow to a
  destination not listed is not read**: it lowers ΔHDyBe6 and shows only through the guard on the direct-USDC residual
  (ΔHDyBe6 − swap USDC + forwards, the 1% USDC fees, $0.9-3.1k/day measured): below 0 or above
  `max_direct_usdc_per_day` (10,000) fails the run (the throw aborts it: no day of the run is written, yesterday
  included); an unlisted outflow smaller than the residual lowers the day unseen (ruling R33). A swap whose forward lands
  in the first 120 s after B(d+1) is still day d's guard swap (R32: HDyBe6 and the destinations are also listed over that
  window), and day d+1 labels that forward `forward_of_prior_day_swap`; a forward with no swap found at all is warned
  (`pump:terminal_forward_without_swap:<d>`), its USDC in the residual. A J5 tx that swaps and forwards in one
  transaction fails the run at the forward's debit = credit check (fail-safe; pump.fun has not done so). No successful
  HDyBe6 tx before a boundary fails the run (its balance is never taken as 0).
  With the USDC leg, Terminal is above DefiLlama's SOL-only Terminal child by about the direct USDC fees (+7.8% over
  12-01..07 in the investigation); the former −27% was the uncounted swaps.
- **Curve backfill days rely on the sole-sweeper scan** (`basis: sweeper_scan`, ruling R6). A past day's figure is the
  sweeps by the configured sweeper plus the vaults' balance change. The live check (sweeps == Δtotal_claimed) only
  covers the run's own span, so a second sweeper before 11-04 would undercount a backfilled day.
- **PumpSwap USDC counts USDC claims only.** Other-mint claims are counted in the slice and not valued (spec M10).
  Scoping's AKJRX-based USDC figures are undercounts (R16), so the acceptance tool prints them as reference only.
- **Mayhem is the reserved recipients' drop, not the agent's inflow** (ruling R18). The agent nets the drop less the
  sweep tx's fee. A closed WSOL ATA's rent is not fees, so acceptance allows whole rents (0.00203928 SOL each) of
  difference. Its scoping drops are exact to the lamport (the sweep fixtures: 12-03 723.692717337, 12-04 895.67332225,
  12-05 758.679885741); a day held only as a rounded figure would be marked rounded, with no rent reading.
- **Burn vs buyback halves:** at scoping the 12-05 burn was ~$366k against ~$292k of curve + PumpSwap + Terminal
  buyback halves (+25%). Reported per day and window, an open item.
- Revenue is about 89% of DefiLlama's pump total over 2026-12-01..07 (Task 10 proof, rerun 2: 6,532,512 vs 7,316,278
  USD). Not read: USDC/other-quote curve fees, graduation, Perps. Ruling R25: no revenue line for them (the total stays
  a figure); the curve line's label states the coverage.
- **The app fee line starts 2026-10-22** (Q-E, option 1): `started` and the adapter's `valid_from` 2026-10-22T00:00:00Z.
  The fee wallet KfHbT5 and its USDC account 3F72P7… took the app fees from 2026-10-19 20:17Z but swept nothing into
  4iWr1P until 2026-10-21T20:34:40Z, a ~$332k catch-up of 10-19 20:17Z..10-21 (10-20 has no sweep at all; 10-21 would
  hold the 2.5-day backlog). 10-22 is the first full day of regular sweeps. Not counted: ~$307k (10-20 ~$151k, 10-21
  ~$156k, as collected) plus ~$25k of 10-19's partial day. Findings:
  `workspace/orion/phase3-proof/r6/investigate/app-early/findings.md`.
- **Mayhem includes its daily USDC sweep** (ruling R34, Mike's Q-D). A second `SweepFees` a few seconds after the SOL
  sweep drains the 8 reserved recipients' USDC accounts into the agent's USDC ATA 65J3zU… (295-1,027 USDC a day over
  12-01..07, ~1.2% of the SOL figure). Mayhem = P_SOL × the SOL reserved drop + Σ that USDC drop at par, each USDC tx's
  drop checked against the agent's USDC gain to the raw unit. The row's `amount` is value / P_SOL (a SOL-equivalent, as
  Terminal's, R32); the SOL drop is in the slice (`reserved_decrease_lamports`) and the source detail (`<d> tx <sig>
  <n> lamports`), which `r6_acceptance.py` compares with the scoping figure. The USDC is in the slice's `usdc_sweeps`
  {count, usdc, usdc_raw, signatures, window_slots, probe_txs}. A SweepFees that moves neither SOL nor USDC of the
  reserved set stays a no-op (`noop_sweeps`, warned).
- **Mayhem's USDC over the whole day** (ruling R39). Day d's USDC part is every agent-signed USDC `SweepFees` in
  [d 00:30:00Z, (d+1) 00:30:00Z), found on the history of one reserved recipient's USDC ATA (`usdc_probe`, D3ANwv…, 463MEn's;
  ~500 txs a day, each read; every USDC sweep must hold all 8 reserved USDC ATAs). Consecutive days' windows share their
  bound, so a USDC sweep is counted on exactly one day: a late one (R34 dropped any after +60 s) shifts at most a day,
  never drops. The window closes before the nightly (00:45Z prod), so yesterday is final when written (a stored day is
  never re-read, R4); a run before (d+1) 00:32Z fails the Mayhem line. The probe is listed only once the signature
  index shows the window's end (≤ 30 s, else the line fails; R40). Rows stored before R39 counted only the 70 s
  window's USDC sweeps (not re-measured: every historical USDC sweep landed seconds after 00:00Z, findings mayhem-early).
- **Held days** (rulings R38, R40; Mike: revenue may shift between days, never be missed). Only the app fee has one: a
  day with no sweep stores 0 when the fee wallet's USDC account 3F72P7… (`fee_wallet_usdc`) is higher at B(d+1) than at
  B(d) by at least 50% of the median of the non-held days among the line's last 7 (stored rows and days computed earlier
  in the run; held days never count, at least 3 are needed;
  `held: true`, `held_usdc_raw`, `held_threshold_raw`, advisory `pump:app_fee_held:<day>`); the next sweep carries the
  held fees. A smaller rise (e.g. leftovers after the sweep destination moved), or fewer than 3 non-held reference days, fails the line.
  Mayhem has none since R40: a day with no SOL `SweepFees` in its window fails the line, because a held day cannot be
  told apart from a late or mid-day sweep without reading ~49k txs a day.
- **Mayhem's sweep time** (rulings R35, R36). The agent signs the SOL sweep at about (d+1) 00:00:00Z, not exactly:
  stage's backfill met 10-28's 4 s late (00:00:04Z) and 10-18's 1 s early (10-18T23:59:59Z, one slot before B(10-19)).
  The scan is the agent's txs in [(d+1) 00:00:00Z − 10 s, +60 s); the one SOL sweep anywhere in it is day d's, an early
  or late one with `early_seconds`/`late_seconds` in the slice and the advisory `pump:mayhem_early_sweep:<day>` /
  `pump:mayhem_late_sweep:<day>` (totals conserved: each sweep drains everything since the previous one). The source
  detail keeps `<d> tx <sig> <n> lamports (agent nets …)` with the time note after it; `r6_acceptance.py` also parses
  a row of the R35 release (note before "(agent nets").

**Rollback.** No migration, so the release R6 replaces runs on the database. But its `pump.yaml` still has the burn
adapter's DefiLlama `history` param and `flow_usd.llama_revenue`. Its first fetch re-imports DefiLlama's revenue window
(the cursor was purged with the rows). A `--backfill-days` run of the burn pair on it would refill the purged burn days
from DefiLlama; routine runs don't, since they read only the last 7 days, all on chain. The six revenue metrics' rows stay
(the old config does not read them). Rolling forward again: run `r6-backfill.sh` again; it purges what came back.

## R7 (CRV vote incentives on chain): history and proof table

`r7-backfill.sh` runs after the deploy, on the day of a finished nightly; the order, the timing and what CRV shows
meanwhile are in docs/ops/deploy.md "Phase 3 R7 release". A window whose days are all stored queues nothing, so a rerun
resumes at the first incomplete one. In `--fake` mode the ten refs become the word `refs` in the file name (the slug would
be too long); `commands.log` has the full calls. A fake run starts with a `FAKE RUN` line, marks its verdicts `FAKE` and works
in `~/r7-fake-<env>/`; a real run works in `~/r7-<env>/` and refuses to start while `R7_NOW` is set.

`r7_weekly.py` is the last gate before the published figure changes. Its inputs, all saved files:

- **rows**: `r7_weekly.py sql <FROM..TO>` prints the `sql-ro` query (`data show` prints no `coverage`). Export about 65 days
  a file (an estimate, not measured): a reply cut at 1 MB is not valid JSON and is refused.
- **claims, sweep, tokens**: `claims_decoded_W0m30_to_head.json`, `old_vm_and_v1_sweep.json` and `tokens.json` in
  `~/.hermes/profiles/raymond/workspace/orion/phase3-r7-scoping/raw/a-votemarket/` (read there, never copied here).
- **prices**: one DEV-ONLY price per token, `{"prices": {"<ref>": <usd>}}`. From the scoping's weekly points (their mean):

```bash
S=~/.hermes/profiles/raymond/workspace/orion/phase3-r7-scoping/raw/a-votemarket
jq '{_label: "DEV-ONLY: mean of the weekly points", prices: (.prices | with_entries(
      .key |= (sub("^ethereum:"; "eip155:1/") | sub("^arbitrum:"; "eip155:42161/") | sub("^base:"; "eip155:8453/"))
      | .value |= (.prices | map(.[1]) | add / length)))}' $S/devonly_prices_llama.json > prices.json
python3 tools/phase3-proof/r7_weekly.py check 2026-06-18..<yesterday> --rows rows-1.json rows-2.json rows-3.json \
  --claims $S/claims_decoded_W0m30_to_head.json --sweep $S/old_vm_and_v1_sweep.json --tokens $S/tokens.json \
  --prices prices.json
```

AZND has no price in that file: the check fails naming it, if the rows hold it, until one is added by hand.

- **What the claims file covers**: `0x8c2c` on Arbitrum and Base, whole days 2026-05-20..2026-12-22 (`r7_weekly.py claims`
  prints it). Later days are listed as not compared. Its first and last days are partial, so they are not used.
- **`0x5e5c` comes from the sweep file**: its 84 raw `Claim` logs, used for days 2026-06-18..2026-12-22. The log names no
  token, so each claim's token is that of the transfer out of `0x5e5c` of exactly its amount in its own transaction (CJPY
  for all 84). The end date is an inference: the file does not state where its scan ended, but its outflows are labelled "to
  head", every one is a claim's payout or fee, and the last is of 2026-09-21. These days are compared like the others, with
  no exception. A row with `0x5e5c` claims on any other day fails, by name. Days before 2026-06-18 are listed as not verified
  for `0x5e5c` and not counted as compared; `0x8c2c`'s amounts are still checked there.
- **Non-holder claims** are listed with their transaction hashes, taken from the claim files; "tx not available" on a day
  they do not cover.
- **The dollar columns do not decide.** The scoping's side is its own per-claim dollars, without Convex and without the
  tokens Orion does not price (`weekly_26w.json`'s claimed column holds both, so it is not comparable). A week outside
  +/-5% is flagged to be explained.
- **It fails** on any missing day, breakdown, market, price or decimals, any mismatch, a priced share below 90%, a window
  shorter than 182 days, or when no day could be compared. Exit 2: an input is not what it should be.

## Run (controller)

```bash
python3 tools/phase3-proof/flatdiff.py before/<a>.json after/<a>.json --allow tools/phase3-proof/r1-allowlist.json \
  --asset <a> --json > flatdiff/<a>.json    # exit code = result; 2 means an input was missing/empty/not a report
```

Run it per asset over both windows (D and D-91), and `cmp` AERO's two files as well. On the release itself
(docs/ops/deploy.md, Phase 3 R1 release) it runs right after the switch, before any refresh: a refresh writes level
observations inside report day D's asOf (the end of D + 1) and moves price, market cap and every yield.
