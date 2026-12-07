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
| `terminal/boundary_<acct>_<D>.json` | each wallet's last successful tx before boundary B(D) (first block at/after D 00:00:00Z) | J5XGH 608435980446 → 627735752956, DoAsx 997075397979 → 1039721010603 lamports |
| `terminal/sweeps_2026-12-05.json` | the 10 J5XGH sweeps to GKFwoa + 78hoB on 12-05 | 381.742062717 SOL |
| `terminal/expected.json` | boundaries (slot, signature) and the 12-05 total | **443.687447851 SOL** (ΔJ5XGH 19.2998 + ΔDoAsx 42.6456 + sweeps 381.7421) |
| `app_fee/sample_2026-12-05.json` | 25 of the 400 KfHbT5-signed USDC sweeps into `4iWr1P…`, the 2 non-fee inflows (incl. the 5,000,000 USDC top-up), 5 payouts | `app_fee/expected.json`: sample 12,593.923405 USDC; full day 169,612.781983 USDC |
| `day-totals.json` | full-day scoping figures per line (curve, PumpSwap claims, Mayhem, Terminal, app fee) | for README/acceptance, not for unit sums |

Boundary note (measured): a boundary taken ~20 s late (slot search stopped 11 slots past the first block at 00:00:00Z)
moved the Terminal balances by ~0.02-0.05 SOL; the exact first block reproduces the scoping total to the lamport.
