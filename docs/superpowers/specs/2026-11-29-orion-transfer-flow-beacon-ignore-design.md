# Orion: `transfer_flow` ignore rule for beacon proxies (`from_ignore_beacons_of`) — design

Linear: RET-240

Status: design approved by Mike in the RET-240 thread, 2026-11-29 (option A: parse the beacon from the sender's code; list
both beacons). Branch `ret-240-beacon-proxy-ignore`.

## 1. Goal

Stop VVV's burn scan (`transfer_flow:token>burn_sink[aerodrome_pool,buyback_safe]`) from raising an `unlisted_sender`
anomaly for every user wallet of one third-party smart-wallet product, without hiding a new Venice burner and without
changing any stored value.

## 2. Findings (measured on Base, 2026-11-29)

All 56 VVV `unlisted_sender` rows on prod were re-read (`data anomalies vvv --all`). For each sender: `eth_getCode`, the
EIP-1967 beacon slot and the EIP-1967 implementation slot.

| Rows | Sender code | Beacon / implementation | Disposition |
|---|---|---|---|
| #16, #18-#66 (49) | 283 bytes, identical: OpenZeppelin v5 `BeaconProxy` | beacon `0xa19accabcb60375ab61426411cfc3e84e3b289a9` (owner = router `0xe7ca6617bcd6177243578572dd2f6fa087d24254`, `implementation()` = `0x6d95dbc6f765a82c40c7a20d51cf8b15e3dcd923`) | ignored by this change |
| #12 (1) | 283 bytes, the same shape | beacon `0x872de387c014cae20a06fa6566a462570314022e` (owner = the older router `0x3a7876d608a0da8930fc69ea9c51e81b23c25e9f`, `implementation()` = `0x65d071ea0ae080b471c283a353ee7a5321c9d0ab`) | ignored by this change |
| #6-#9 (4, 2 senders) | 163 bytes, an EIP-1967 implementation-slot proxy (no beacon) | implementation `0x0346cff835ab48ed3ff3689049d7f9c8663b86c5` | out of scope, still raises |
| #10 (1) | 23 bytes, `0xef0100…`: an EIP-7702 delegated EOA | — | out of scope, still raises |
| #14 (1) | 2,950 bytes, a plain contract | — | out of scope, still raises |

This corrects the ticket in two places. The beacon family is 49 rows, not 48, because #16 belongs to it. And of
#6-#16, only #12 and #16 belong to the family. #6-#9 are a different proxy, quiet since 2026-10-26.

The beacon proxy's runtime code embeds the beacon as an immutable. The code pushes it with `PUSH32` (`7f`, 12 zero bytes,
then the 20-byte address), masks it to an address (`6001600160a01b0316`), pushes the `implementation()` selector
(`635c60da1b`), calls the beacon, then `DELEGATECALL`s the result. The beacon is also in the EIP-1967 beacon slot, but
that slot is not read (§3.3).

Only listed senders count, so stored values don't move (the ticket measured this: 45.6 VVV over Nov 12-28, about 0.28%
of the listed burn).

## 3. Design

### 3.1 Config (`src/config/sources.ts`)

A new optional `transfer_flow` key:

```ts
/**
 * Beacons whose beacon proxies are ignored like `from_ignore` (a smart-wallet product's per-user wallets, too many to
 * list). Matched on the sender's runtime code: the OpenZeppelin BeaconProxy shape with the beacon embedded (see beaconOf).
 */
from_ignore_beacons_of: z.array(name).min(1).optional(),
```

- It has no default, so the parsed config, and with it the hash, of every asset that doesn't use it stays the same.
- `contractNames` adds it, so every name must be a declared contract.
- The `superRefine` refusal "a sender is one or the other" adds it: a name on both `from_allowlist` and an ignore list is
  refused.

### 3.2 Plan (`src/ingest/plan.ts`)

- `FlowGroup.ignoreBeaconsOf: string[]` is the union of every member's list, lowercased and sorted, the same as
  `ignoreClonesOf`. Fixtures that build a `FlowGroup` literally gain `ignoreBeaconsOf: []`.
- It is NOT part of `flowScanKey` or `sourceId`, so cursors and history carry over. It is not added to the provenance
  locator either, following the `from_ignore_clones_of` precedent: the locator records the counted senders and
  `from_ignore` only.

### 3.3 Detection (`src/ingest/flow.ts`)

A pure exported function:

```ts
/** The beacon an OpenZeppelin BeaconProxy reads its implementation from, lowercased, or null when the code is not one. */
export function beaconOf(code: string): string | null
```

`beaconOf` returns a beacon when all of the following hold. It accepts `0x`-prefixed code in any case.

1. The code is at most `BEACON_PROXY_MAX_BYTES` = 1,024 bytes. The real proxies are 283 bytes; the cap keeps a large
   contract that happens to contain the pattern from matching.
2. It contains `7f` + 24 zero hex digits + 40 hex digits (the beacon) + `6001600160a01b0316635c60da1b`. That is `PUSH32`
   of an address-sized immediate, the address mask, then `PUSH4 implementation()`.
3. After that match, at a byte-aligned offset (an even hex index of the code with the `0x` stripped), it contains `5af4`
   (`GAS DELEGATECALL`): the forward to the implementation.

The pattern in 2 is searched at byte-aligned offsets only. When it occurs more than once, the first match counts.
Checked against the real codes in §2: both 283-byte proxies match with their beacons, and the 163-, 23- and 2,950-byte
codes don't.

Why parse the code rather than read the EIP-1967 beacon slot: it reuses the `getCode` read the clone check already
makes, so the transport needs no new method and no new RPC call per sender. A beacon proxy built another way doesn't
match and still raises, so a miss is noisy, never silent.

Scanner (`openDayScanner`):

- One code read per sender per scan, shared by the two checks. The `cloneOf` cache becomes a `codeOf: Map<string,
  string>` (sender → runtime code). `isIgnoredClone` and the new `isIgnoredBeacon` both read through it, and the code is
  fetched only when at least one of the two lists is non-empty.
- If `ignoreBeaconsOf` is non-empty and `rpc.getCode` is absent, the scanner throws
  `'from_ignore_beacons_of needs an RPC transport that reads contract code'`, as the clone check does today.
- The order inside the unlisted branch: zero-amount, `from_ignore`, dust, clone, then beacon. A sender that is a listed
  clone counts under clones and is not checked again.
- Counter `ignored.beacons`. The `not counted, as configured:` note gains
  `N from ignored beacon proxies`, placed after the clones part.
- Allowlisted senders and `from_any` are unchanged. The beacon check only runs for a sender that isn't on the allowlist,
  exactly like the clone check.

### 3.4 VVV (`assets/vvv.yaml`)

Two contracts, each with a why-comment:

```yaml
  # Third-party smart-wallet product (RET-240): per-user BeaconProxy wallets swept by keeper 0x6767…7896 through router
  # 0xe7ca…4254 (the beacon's owner); users burn their own VVV in round amounts. Not a Venice burn leg.
  wallet_beacon: "0xa19accabcb60375ab61426411cfc3e84e3b289a9"
  # The same product's earlier beacon (owner = its older router 0x3a7876d6…9e81b); anomaly #12.
  wallet_beacon_old: "0x872de387c014cae20a06fa6566a462570314022e"
```

`from_ignore_beacons_of: [ wallet_beacon, wallet_beacon_old ]` goes on all three burn-scan members (`flow_usd.burn`,
`flow_tokens.burn`, `flow_usd.burn_programmatic`), with one comment above `flow_usd.burn`. The union would make one
member enough, but listing it on all three keeps the members readable. The scan key and source id don't change. VVV's
config hash moves, and its pin in `tests/assets/vvv.ingest.test.ts` is re-pinned with a dated comment.

VVV's ingest test harness must give its fake RPC a `getCode` (or the scan throws). A sender with no code in the fake
returns `'0x'`, which matches nothing.

### 3.5 Error handling

- A `getCode` failure propagates as it does for the clone check: the day fails and is retried at the next fetch. No
  silent fallback to "not ignored", and none to "ignored".
- `'0x'` (an EOA) and the EIP-7702 designator (`0xef0100…`, 23 bytes) never match.

## 4. Testing

Unit tests (`tests/ingest/flow.ignore.test.ts`, plus config tests next to the existing ignore-list ones):

1. `beaconOf` returns the beacon for the real 283-byte runtime code of a #18-#66 sender (`0xcb07f486…7ef7`, fixture
   copied byte for byte), and for the same code carrying beacon `0x872de3…` (#12's real code). It handles upper and
   lower case.
2. `beaconOf` is null for `'0x'`, an EIP-1167 clone, the real 163-byte EIP-1967 proxy of #6 (`0xb4595e…2ac2d`), an EIP-7702
   designator, the pattern without `5af4` after it, the pattern at an odd (misaligned) hex offset, and the pattern inside
   code over 1,024 bytes.
3. Scan: a burn from a beacon proxy whose beacon is listed is not counted, not reported, and noted as
   `1 from ignored beacon proxies`.
4. Scan: a beacon proxy whose beacon is NOT listed still raises `unlisted_sender`.
5. Scan control: a new plain-contract burner and a new EOA burner still raise `unlisted_sender`, with beacons configured.
6. Scan: one code read per sender per scan, even when both clones and beacons are configured and the sender sends twice.
7. Scan: beacons configured on a transport with no `getCode` throws the named error.
8. Config: a name on both `from_allowlist` and `from_ignore_beacons_of` is refused; an undeclared name is refused; the
   mini fixture's hash pin does not move.
9. Plan: the scan key and source id are the same with and without `from_ignore_beacons_of`.
10. VVV: `assets/vvv.yaml` loads, the three burn members carry both beacons, and the hash is re-pinned.

The full suite, `typecheck` and `build` pass.

## 5. Value-neutral proof

On a read-only prod copy (`tools/phase2-proof/prod_copy.py`; never the old SQLite DB):

- OLD = main (the current release), NEW = the branch. Both run `data fetch vvv --backfill-days 1 --dry-run --json` for
  the same completed day. Use 2026-11-28 (#66) if the copy's cursor lets a one-day dry run cover it; the plan settles the
  exact invocation and day.
- Pass when `written[]` is identical between OLD and NEW (metric, day, value), NEW's `unlistedTransfers` holds no sender
  from the beacon family, OLD's holds at least one, and NEW's scan note carries `N from ignored beacon proxies` with N
  equal to OLD's count of family transfers. Any non-family unlisted sender appears identically on both sides.
- The scratch copy is dropped afterwards (`cleanup.py`).

## 6. Rollout

PR from the branch, then a staging soak (`deploy.sh stage <tag>`, after checking that no other session's tag is soaking),
then `deploy.sh prod <tag>` on Mike's go. After the first prod tick, `data anomalies vvv` shows no new `unlisted_sender`
from the family.

## 7. Out of scope

- The #6-#9 family, #10 and #14 keep raising.
- No size floor (`ignore_below_tokens`): Venice's own programmatic legs are about 0.15 VVV each.
- Venice Minds (launched 2026-11-17) burns through an unannounced contract. A new Venice burner must still raise, which
  is why this change targets two named beacons only.
- No EIP-1967 beacon-slot reading and no code-hash matching (options B and C, rejected in the thread).
