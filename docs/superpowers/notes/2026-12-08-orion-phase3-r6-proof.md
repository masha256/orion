# Orion Phase 3 R6 (PUMP revenue first-party): prod-copy proof record

Task 10 (RET-273) of `docs/superpowers/plans/2026-12-06-orion-phase3-r6-pump-revenue.md`, run by the controller on
2026-12-08/09 UTC. Outputs (dev host, read-only record): `workspace/orion/phase3-proof/r6/` (`r6-proof.sh`,
`r6-proof-resume.sh`, `r6-proof-rerun2.sh` and their logs; `diff/`, `purge/`, `acceptance.txt` from the first full
pass, `rerun2/acceptance.txt` final). Every figure below is copied from those files.

## What ran

- **Copy:** `tools/phase2-proof/prod_copy.py` at 19:38:31Z: `prod_copy ok: schema p2proof_20261208t193831z, 202687 rows
  in 22 tables, observation sums equal`. Prod was only read (sql-ro), outside the nightly window.
- **Old:** `orion-2026.12.07.1` (6066d48), prod's release (ruling R27). **New:** the branch: e98d8cc (the R27 merge) for
  run 1, 858fb45 (R29) from the resume, dc0a230 (R31 + its fix round) for rerun 2.
- **Days:** D 2026-12-06, D-91 2026-09-06, yesterday 2026-12-07. Reports `report yield <a> --day D|D-91 --json` for the
  13 assets: old, new before the backfill and purge (`newpre/`), new after them (`new/`).
- **Window (ruling R28):** on the copy only, each of the six lines backfilled over 2026-12-01..2026-12-07
  (`--backfill-days 7`, Solana RPC live, read-only); the burn pair refilled over 9 days (the 2026-11-30T06:00Z price
  hour); then the purges. The full R6-H backfill (to 2026-10-17) is stage's.
- **Run 1** (new e98d8cc) stopped at Mayhem: `flow_usd.mayhem_fees exit 0 outcome failed 465s` (finding 1). Nothing
  written.
- **Resume** (new 858fb45), 20:08:30Z..22:31:21Z on the same copy, every step ok. Run times over 7 days:

  | line | seconds |
  |---|---|
  | flow_usd.mayhem_fees | 863 |
  | flow_usd.terminal_fees | 65 |
  | flow_usd.pumpswap_fees_sol | 725 |
  | flow_usd.pumpswap_fees_usdc | 1176 |
  | flow_usd.curve_fees | 2345 |
  | flow_usd.app_fees | 3354 |
  | burn pair, 9 days | 5 |

  RPC call counts were not recorded by the proof scripts (run times only).
- **Rerun 2** (new dc0a230), 02:10:54Z..02:28:48Z: Terminal and Mayhem re-measured after R31 and the R29 minors. Per
  line: open anomalies resolved, `data purge --source-type <type> --until 2026-12-08` (dry run 7 rows each, then
  `--yes`), `--backfill-days 7` (terminal 184 s, mayhem 878 s). Run on 12-09, that pass covered 12-02..12-08, so the
  acceptance exited 1 (12-01 missing); a top-up with `--backfill-days 8` wrote 12-01 for both (`rerun2/fetch/*-8.json`).
  The final `rerun2/acceptance.txt` passes.

## Outcomes

- **The 12 other assets: zero differences.** flatdiff with an empty allowlist, old vs new before and after the backfill
  and purge, at D and D-91: 48 diffs, every one `ok` with 0 differing paths (AERO, CAKE, CRV, cvxCRV, HYPE, LINK, LIT,
  SKY, sdCRV, UNI, VVV, yCRV).
- **PUMP:** 182 differing paths at D and 214 at D-91 after (173 / 188 before the backfill and purge); 219 distinct paths
  in all, now the entries of `tools/phase3-proof/r6-allowlist.json` (test_r6 replays the proof's PUMP reports,
  `tools/phase3-proof/fixtures/r6/`). On the copy revenue at D is null: the copy holds only the R28 window, so a 91-day
  revenue window reaching before 12-01 is incomplete (expected; stage's full backfill fills it).
- **Purges on the copy** (`purge/*-yes.json`, each equal to its dry run):

  | metric | observations | superseded | live | days |
  |---|---|---|---|---|
  | flow_usd.llama_revenue | 554 | 132 | 422 | 2025-10-12..2026-12-07 |
  | flow_usd.buyback (`contract_state`, `--until 2026-10-17`) | 363 | 0 | 363 | 2025-10-20..2026-10-17 |
  | flow_tokens.buyback (`contract_state`, `--until 2026-10-17`) | 366 | 3 | 363 | 2025-10-20..2026-10-17 |

  After: 52 rows each for the burn pair, first `2026-10-18 00:00:00+00` (`purge/after.tsv`). Prod's figures at its own
  run are read live by `r6-backfill.sh` (`--expect-purge` re-pins the 363).
- **Acceptance (DEV-ONLY, final: rerun 2 at dc0a230, vs a saved DefiLlama pull):**

```
DEV-ONLY R6 acceptance 2026-12-01..2026-12-07: PUMP's six lines vs the scoping figures and DefiLlama's children (DEV-REF); every gap is reported, never failed
day              curve     ps_sol    ps_usdc     mayhem   terminal        app       orion   defillama  coverage        burn      halves    burn/h  note
2026-12-01     651,610    220,282      4,597     57,296     36,296    144,579   1,114,660   1,223,159     91.1%     506,535     436,750   +15.98%
2026-12-02     543,383    190,639      3,559     50,854     44,028    146,545     979,008   1,061,827     92.2%     439,712     364,854   +20.52%
2026-12-03     501,846    216,387     14,418     49,044     44,158    179,165   1,005,018   1,182,800     85.0%     464,600     371,669   +25.00%
2026-12-04     468,148    170,838     19,423     58,202     37,227    206,327     960,166     953,145    100.7%     405,128     340,674   +18.92%
2026-12-05     384,834    149,128     23,217     42,655     34,311    169,613     803,757     915,079     87.8%     366,280     291,062   +25.84%
2026-12-06     411,846    144,213      9,986     36,896     33,382    140,518     776,842     930,810     83.5%     394,851     296,200   +33.31%
2026-12-07     479,834    162,804     10,821     51,398     42,861    145,343     893,061   1,049,457     85.1%     451,604     342,789   +31.74%

vs DefiLlama's children (DEV-REF, USD):
  2026-12-01: PumpSwap 224,879 vs 219,634 (+2.39%); Terminal 36,296 vs 33,140 (+9.52%); curve+mayhem+app 853,485 vs pump.fun+Mobile App 970,385 (-12.05%)
  2026-12-02: PumpSwap 194,198 vs 194,868 (-0.34%); Terminal 44,028 vs 37,755 (+16.62%); curve+mayhem+app 740,782 vs pump.fun+Mobile App 829,204 (-10.66%)
  2026-12-03: PumpSwap 230,805 vs 234,796 (-1.70%); Terminal 44,158 vs 42,998 (+2.70%); curve+mayhem+app 730,055 vs pump.fun+Mobile App 905,006 (-19.33%)
  2026-12-04: PumpSwap 190,262 vs 163,117 (+16.64%); Terminal 37,227 vs 31,483 (+18.24%); curve+mayhem+app 732,677 vs pump.fun+Mobile App 758,545 (-3.41%)
  2026-12-05: PumpSwap 172,346 vs 167,302 (+3.01%); Terminal 34,311 vs 34,203 (+0.31%); curve+mayhem+app 597,101 vs pump.fun+Mobile App 713,574 (-16.32%)
  2026-12-06: PumpSwap 154,199 vs 159,328 (-3.22%); Terminal 33,382 vs 32,895 (+1.48%); curve+mayhem+app 589,261 vs pump.fun+Mobile App 738,587 (-20.22%)
  2026-12-07: PumpSwap 173,625 vs 173,817 (-0.11%); Terminal 42,861 vs 40,007 (+7.13%); curve+mayhem+app 676,575 vs pump.fun+Mobile App 835,633 (-19.03%)

Terminal split (R31: SOL part at the day's price + USDC leg at par; DefiLlama's Terminal counts SOL balances only):
  2026-12-01: SOL part -2,989 + USDC leg 39,284 = 36,296
  2026-12-02: SOL part -7,873 + USDC leg 51,902 = 44,028
  2026-12-03: SOL part 10,686 + USDC leg 33,472 = 44,158
  2026-12-04: SOL part 22,937 + USDC leg 14,290 = 37,227
  2026-12-05: SOL part 24,945 + USDC leg 9,366 = 34,311
  2026-12-06: SOL part 26,353 + USDC leg 7,028 = 33,382
  2026-12-07: SOL part 32,120 + USDC leg 10,741 = 42,861

vs the scoping figures (SOL for curve / mayhem / terminal, USDC for app):
  2026-12-03: curve 7,405.217 vs 7,410.470 (-0.07%); mayhem 723.693 vs 723.693 (+0.00%, +0.00 ATA rents); pumpswap 230,805 vs scoping 230,000 (REFERENCE ONLY: AKJRX scan, misses USDC-only claims, R16)
  2026-12-04: curve 7,204.399 vs 7,210.080 (-0.08%); mayhem 895.673 vs 895.673 (+0.00%, +0.00 ATA rents); terminal 352.985 vs 352.980 (+0.00%); pumpswap 190,262 vs scoping 194,300 (REFERENCE ONLY: AKJRX scan, misses USDC-only claims, R16)
  2026-12-05: curve 6,844.875 vs 6,839.180 (+0.08%); mayhem 758.680 vs 758.680 (+0.00%, +0.00 ATA rents); terminal 443.687 vs 443.687 (+0.00%); app 169,613 vs 169,613 (+0.00%), sweeps 400 vs 400; pumpswap 172,346 vs scoping 174,300 (REFERENCE ONLY: AKJRX scan, misses USDC-only claims, R16)
  2026-12-05: burn vs halves +25.84% (scoping 366,000 vs 292,000, +25.34%: an open item, spec 8.3)

window 2026-12-01..2026-12-07 (7 days): curve 3,441,501, pumpswap_sol 1,254,291, pumpswap_usdc 86,023, mayhem 346,344, terminal 272,262, app 1,132,090; orion 6,532,512; on the 7 DefiLlama days 6,532,512 vs 7,316,278 = coverage 89.3%; burn 3,028,710 vs halves 2,443,997 (+23.92%)
PASS: every line has every day of 2026-12-01..2026-12-07 from its started; the gaps above are reported, not judged
```

  The first pass (`acceptance.txt`, before R31) had Terminal at −2,989 and −7,873 on 12-01/12-02 and coverage 87.0%
  (6,366,429 vs 7,316,278). Open anomalies after rerun 2: `pump:app_fee_excluded_inflow:<d>` (advisory: the treasury
  top-up and reward payouts excluded) and `pump:mayhem_noop_sweep:<d>` for every day (finding 1; these rows predate
  R34: at 345b154 the daily USDC sweep is counted in `usdc_sweeps` and raises no anomaly).

## Findings and their fixes

1. **Mayhem: a second `SweepFees` tx every day (ruling R29).** Run 1 failed on 12-02T00Z: two SweepFees by Gygj9, 46GsThiG
   (+782.163670571 SOL from the reserved set) and QGfpb13n 9 s later, which moved no lamports. R18's "two sweeps fail"
   was too strict. Fix 858fb45 (+ 25896b3): within [B(d+1), +60 s) exactly one SweepFees must move lamports or WSOL out
   of the reserved set; others are no-op re-sweeps, ignored, counted (`noop_sweeps`) and warned; two value-moving
   sweeps or none still fail. The investigation (`investigate/findings.md` §C) found the second tx is a **daily USDC
   re-sweep** of the 8 reserved recipients' USDC ATAs: 4,311.87 USDC over 12-01..07, 1.24% of the SOL Mayhem figure.
   Mike's Q-D (2026-12-09, approved: "ok with recommendation"; ruling R34, built in 345b154): Mayhem counts it.
   Mayhem = P_SOL × the SOL reserved drop + Σ the reserved
   recipients' USDC drop at par in the window's SweepFees (each equal to the agent's USDC ATA gain, else the day fails);
   the slice's `usdc_sweeps` replaces `noop_sweeps` for these txs (a SweepFees moving neither stays a no-op). The
   proof's Mayhem rows predate R34 (SOL only); stage's backfill measures the USDC.
   Later (stage backfill): the SOL sweep is at about 00:00:00Z, not exactly. 10-28's landed 4 s late (ruling R35,
   879eb50) and 10-18's 1 s early at 10-18T23:59:59Z (ruling R36); the window is now [(d+1) 00:00:00Z − 10 s, +60 s),
   an early or late sweep counted as the day's with an advisory (`pump:mayhem_early_sweep` / `pump:mayhem_late_sweep`).
   The proof days 12-01..07 were all on time.
2. **Terminal: the USDC leg (ruling R31, Mike's Q-C).** The first pass had Terminal negative on 12-01 (−$3.0k) and
   12-02 (−$7.9k) and −20..−27% vs DefiLlama on the other days. Cause (`investigate/findings.md` §A): J5XGH's hourly
   SOL→USDC swaps on the PumpSwap SOL/USDC pool into its USDC account HDyBe6…, forwarded within seconds to 899bwz…
   (E6HyA4) or Y112Hn… (EkEoyR); the SOL formula booked the swapped SOL as lost fees. Fix 79931bb + dc0a230: Terminal =
   P_SOL × SOL part + [ΔHDyBe6 + forwards to the two listed accounts] (USDC at par), with the direct-USDC residual
   guard (0..10,000 USDC a day) and a swap forwarded in the first 120 s after midnight kept in its own day's guard
   (R32). Rerun 2: Terminal 272,262 over 12-01..07, positive every day, +0.3..+18.2% vs DefiLlama's SOL-only Terminal
   child; coverage 89.3%. An HDyBe6 outflow to an unlisted destination shows only through the residual (R33; a
   monthly audit is a follow-up).

Still open, reported not tuned to: the burn vs the buyback halves (+23.92% over the window), PumpSwap 12-04 (+16.64% vs
DefiLlama), curve + Mayhem + app vs DefiLlama's pump.fun + Mobile App children (−3..−20%).

## What stage must still prove

- **The full R6-H backfill** via `tools/phase3-proof/r6-backfill.sh stage`: every line from its `started` (curve,
  Mayhem, Terminal 2026-10-17; app 2026-10-22 (Q-E; was 10-20); PumpSwap 2026-11-26) to yesterday, in R24's growing steps, then the
  sql-ro day check and the purges; a revenue total at D and the gate (`r6-allowlist.json`) on the real before/after.
- **The nightly's RPC cost and duration** on one scheduled soak (budget ~13.7k calls, ~30 min; Alchemy compute units),
  which the proof did not record.
- **The 2026-11-30T06:00Z PUMP price-hour repair** (`backfill-prices` PUMP 11-30..12-01, checked over sql-ro by the
  script): the copy proof refilled the burn pair but did not record the price hour before/after.
- Mike's sign-off of the stage table before prod (Q-D, Mayhem's USDC sweep: Mike approved 2026-12-09, counted,
  ruling R34, built in 345b154; stage's backfill is the first run that measures it).
