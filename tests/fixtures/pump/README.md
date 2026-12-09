# PUMP R6 fixtures (Phase 3 R6, RET-22)

Captured read-only from Orion's own Solana RPC (Alchemy, finalized) by the controller on 2026-12-06, or copied from
the scoping probes in `~/.hermes/profiles/raymond/workspace/orion/phase3-r6-scoping/raw/`. No RPC URL or key is in any
file. Transactions are full `getTransaction` results (`encoding: json`, `maxSupportedTransactionVersion: 1`).

| file | what | measured figure |
|---|---|---|
| `accounts/snapshot.json` | pump Global, PumpSwap GlobalConfig and the 8 BuybackVaults (base64 data, lamports, owner) at slot 478704853 | Global buyback_basis_points 5000; vault discriminator 99a64790b3bd89fb |
| `tx/curve_sweep_buyback.json` | one `SweepBuyback` by `4zmJQ6…` moving vault lamports to `2ifjK…` | see scoping a-bonding-curve.md |
| `tx/claim_5E87J2.json`, `tx/claim_wsol_usdc_1..3.json` | `ClaimProtocolFees` txs by C1oVom with WSOL and USDC claims | per-event values in `claims-expected.json` |
| `tx/claim_native_sol.json` | a claim of native SOL only (the curve's recipient half): not valued by PumpSwap | `claims-expected.json` |
| `tx/claim_other_mints.json` | a claim of non-WSOL/USDC mints only: counted, never valued | `claims-expected.json` |
| `tx/mayhem_sweep_at_<D>T00Z.json` | the Mayhem `SweepFees` at D 00:00:00Z = fees of day D-1 | at 12-04: 723.692702762 SOL (day 12-03); 12-05: 895.673306269 (12-04); 12-06: 758.679873403 (12-05) |
| `tx/mayhem_sweep_at_2026-10-29T00Z_late.json` | the Mayhem `SweepFees` 4k9aVRSx… (slot 462670885) at 2026-10-29T00:00:04Z, 4 s late, no skipped slot (ruling R35; captured 2026-12-09 for the stage backfill stop) | agent +317.954856909 SOL + 14730-lamport fee = reserved drop 317.954871639 SOL (day 10-28) |
| `tx/mayhem_sweep_at_2026-10-19T00Z_early.json`, `tx/mayhem_usdc_sweep_at_2026-10-19T00Z_early_pair.json` | the Mayhem SOL `SweepFees` 5J6Nstq… (slot 458626069, one before B(10-19) = 458626070) at 2026-10-18T23:59:59Z, 1 s early (ruling R36; captured 2026-12-09 for the stage backfill stop), and its USDC `SweepFees` 44HPfnD… (slot 458626075) at 2026-10-19T00:00:01Z | reserved drop 372.872563660 SOL = agent +372.872551228 + 12432-lamport fee; USDC 1019.270372 (day 10-18) |
| `terminal/boundary_<acct>_<D>.json` | each wallet's last successful tx before boundary B(D) (first block at/after D 00:00:00Z) | J5XGH 608435980446 → 627735752956, DoAsx 997075397979 → 1039721010603 lamports |
| `terminal/sweeps_2026-12-05.json` | the 10 J5XGH sweeps to GKFwoa + 78hoB on 12-05 | 381.742062717 SOL |
| `terminal/expected.json` | boundaries (slot, signature) and the 12-05 total | **443.687447851 SOL** (ΔJ5XGH 19.2998 + ΔDoAsx 42.6456 + sweeps 381.7421) |
| `app_fee/sample_2026-12-05.json` | 25 of the 400 KfHbT5-signed USDC sweeps into `4iWr1P…`, the 2 non-fee inflows (incl. the 5,000,000 USDC top-up), 5 payouts | `app_fee/expected.json`: sample 12,593.923405 USDC; full day 169,612.781983 USDC |
| `day-totals.json` | full-day scoping figures per line (curve, PumpSwap claims, Mayhem, Terminal, app fee) | for README/acceptance, not for unit sums |

## terminal/usdc (R31: Terminal's USDC leg)

What: J5XGH's USDC ATA `HDyBe6nbKzQ4cndSYTxZJkVFycP26QdKfyPryfqLYvis` on fee days 2026-12-02 and 2026-12-05, window
[B(d), B(d+1)). J5 swaps SOL→USDC (`term9YPb…` Route + PumpSwap pool `Gf7sXMoP8iRw4iiXmJ1nq4vxcRycbGXy5RL8a8LnTd3v`) into
HDyBe6 and forwards the USDC to `899bwzifM2yhweQcM7hvPAFRv3ju2wGdhPuycBnS4aVW` (owner E6HyA4…) or
`Y112HnGYngcMG6NX6wLSUUzKKJeqzKaGRz8V6fSu198` (owner EkEoyR…). Captured 2026-12-09 (UTC) read-only, finalized, ≤ 8 req/s,
from Orion's own RPC (no URL/key in any file; no pump.fun host). Script:
`~/.hermes/profiles/raymond/workspace/orion/phase3-proof/r6/usdc-fixtures/capture.py`.

| file | what | RPC |
|---|---|---|
| `sigs_<HDyBe6\|899bwz\|Y112Hn>_<D>.json` | every signature (ok and failed) with B(D).slot ≤ slot < B(D+1).slot, newest first, fields signature/slot/blockTime/err (`signaturesBetween` rows) | getSignaturesForAddress, limit 1000, `before` = B(D+1)'s first signature, paged |
| `forwards_<D>.json` | getTransaction of every signature in HDyBe6 ∩ (899bwz ∪ Y112Hn): the J5-signed USDC forwards, slot order | getTransaction |
| `swaps_<D>.json` | the J5-signed swap feeding each forward: the newest successful HDyBe6 tx before the forward (≤ 120 s) that J5 signed, credits HDyBe6 and includes the pool; slot order | getTransaction (plus 3 discarded reads of user trades on 12-02) |
| `boundary_HDyBe6_<D>.json` | HDyBe6's newest successful tx before B(D) (`lastSuccessBefore`); its `postTokenBalances` give the USDC balance at B(D). D = 12-02, 12-03, 12-05, 12-06 | getSignaturesForAddress limit 100 before B(D)'s first sig; getTransaction |
| `expected_usdc.json` | boundaries, raw balances, per-day ΔHDyBe6, swap USDC in, forwards per destination, direct residual, swap SOL, per-tx rows | — |

Transactions are full `getTransaction` results (`encoding: json`, finalized). Every captured tx is a version-1
transaction: `maxSupportedTransactionVersion: 0` is refused for them, so each was re-read with `1` (the reader's setting).
Boundaries are the `bounds.json` slots (first block at/after 00:00:00Z), first signature from getBlock.

| day | ΔHDyBe6 | swap USDC in (n, J5 SOL) | → 899bwz | → Y112Hn | direct residual |
|---|---|---|---|---|---|
| 12-02 | −1,318.889591 | 50,389.782471 (17, −701.099337528) | 43,201.906040 | 10,018.830739 | 1,512.064717 |
| 12-05 | +919.421029 | 8,446.089466 (3, −150.000318) | 8,446.089466 | 0 | 919.421029 |

Direct residual = ΔHDyBe6 − swap USDC in + forwards out (Terminal's 1 % fee on USDC-quoted trades). The 20 swaps equal the
J5 balance-drill's swap list, and the HDyBe6 lists equal the investigation's (r6/investigate). RPC calls: getBlock 4,
getSignaturesForAddress 18, getTransaction 94 (47 distinct txs, each asked with version 0 first and refused; see
`expected_usdc.json` `rpc_calls`).

Boundary note (measured): a boundary taken ~20 s late (slot search stopped 11 slots past the first block at 00:00:00Z)
moved the Terminal balances by ~0.02-0.05 SOL; the exact first block reproduces the scoping total to the lamport.
