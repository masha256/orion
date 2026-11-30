# transfer_flow `from_ignore_beacons_of` Implementation Plan

Linear: RET-240

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** VVV's burn scan stops raising `unlisted_sender` for the third-party smart-wallet product's beacon-proxy wallets, with no stored value changed.

**Architecture:** A pure `beaconOf(code)` in `src/ingest/flow.ts` recognises the OpenZeppelin BeaconProxy shape. A new optional `transfer_flow` key, `from_ignore_beacons_of`, flows through the plan's `FlowGroup` like `from_ignore_clones_of`. The day scanner checks it right after the clone check, through one shared per-scan code cache. VVV names both of the product's beacons.

**Tech Stack:** TypeScript (ESM), zod, vitest with the local test Postgres (`ORION_TEST_DATABASE_URL=postgresql://orion_dev@/orion_test?host=/var/run/postgresql`).

**Spec:** `docs/superpowers/specs/2026-11-29-orion-transfer-flow-beacon-ignore-design.md`

## Global Constraints

- `from_ignore_beacons_of: z.array(name).min(1).optional()`: no default. The mini fixture's hash pin in `tests/config/load.test.ts` (`5b2f690b…8021`) must NOT move, and no asset other than VVV may change hash.
- It is NOT part of `flowScanKey`, `sourceId` or the provenance locator (`src/provenance/locator.ts`).
- `BEACON_PROXY_MAX_BYTES = 1024`. Pattern (lowercase hex, `0x` stripped, byte-aligned): `7f` + `000000000000000000000000` + 40-hex beacon + `6001600160a01b0316635c60da1b`, then `5af4` at a byte-aligned offset after the match. First match wins.
- One `getCode` per distinct sender per scan, shared by the clone and beacon checks. Fetched only when `ignoreClonesOf` or `ignoreBeaconsOf` is non-empty.
- Missing `rpc.getCode` with beacons configured: throw `Error('from_ignore_beacons_of needs an RPC transport that reads contract code')`.
- Order in the scanner's unlisted branch: zero, `from_ignore`, dust, clone, beacon. Counter `ignored.beacons`. Note fragment `${n} from ignored beacon proxies`, placed after the clones fragment.
- A `getCode` error propagates (the day fails). No fallback either way.
- Commit messages end with the task's sub-ticket ID; there are no new dependencies.
- After `npm ci`, restore `package-lock.json` if it changed.

## Review Focus

1. A sender whose code embeds the pattern at an odd hex offset (inside push data) must not match. Task 1 test `misaligned`.
2. A large contract (e.g. #14, 2,950 bytes) that calls some beacon's `implementation()` must not match. Task 1 test `over the size cap`.
3. A sender that sends several times in one scan, with both clone and beacon lists configured, costs exactly one `getCode`. Task 2 test `one code read`.
4. An allowlisted sender whose code is a listed-beacon proxy is still counted: the beacon check runs only for senders not on the allowlist. Task 2 test `allowlisted beacon proxy still counts`.
5. A `from_any` scan with beacons configured ignores the beacon proxies (an ignore list beats `from_any`, as for clones). Task 2 test `from_any`.

---

### Task 1: `beaconOf` (pure matcher) and real-bytecode fixtures — RET-242

**Files:**
- Create: `tests/fixtures/ingest/beacon-proxies.json`: copy verbatim from `/home/hermes/.hermes/profiles/raymond/workspace/orion/ret-240/beacon-proxies.json`. It holds the real Base runtime code for keys `beacon_proxy_a19acc` (#66), `beacon_proxy_872de3` (#12), `erc1967_proxy_6` (#6) and `eip7702_10` (#10), each with `code`, plus `beacon` where there is one.
- Modify: `src/ingest/flow.ts`. Add next to `cloneImplementation` (lines ~96-106).
- Test: `tests/ingest/flow.beacon.test.ts` (new; pure, no DB).

**Interfaces:**
- Produces: `export const BEACON_PROXY_MAX_BYTES = 1024;` and `export function beaconOf(code: string): string | null` (the beacon address, lowercased with `0x`, or null).

- [ ] **Step 1: Write the failing tests** in `describe('beaconOf (OpenZeppelin BeaconProxy)')`:
  - `real proxies`: `beaconOf(fx.beacon_proxy_a19acc.code)` is `'0xa19accabcb60375ab61426411cfc3e84e3b289a9'`, and `beaconOf(fx.beacon_proxy_872de3.code)` is `'0x872de387c014cae20a06fa6566a462570314022e'`. With the code upper-cased after `0x` (`'0x' + code.slice(2).toUpperCase()`), the result is the same lowercase beacon.
  - `null for other code`: `'0x'`; `fx.erc1967_proxy_6.code`; `fx.eip7702_10.code`; an EIP-1167 clone `0x363d3d373d3d3d363d73${'ab'.repeat(20)}5af43d82803e903d91602b57fd5bf3`; and `'0x6080604052'`.
  - `no delegatecall`: the a19acc code with every `5af4` replaced by `5af5` → null.
  - `misaligned`: `'0x0' + a19acc.slice(2)` (one nibble prepended; the pattern now sits at odd offsets) → null.
  - `over the size cap`: the a19acc code + `'00'.repeat(BEACON_PROXY_MAX_BYTES)` → null. The a19acc code padded to exactly 1,024 bytes (`'00'` repeated `1024 - 283` times) → the beacon.
- [ ] **Step 2: Run** `npx vitest run tests/ingest/flow.beacon.test.ts`. Expected: FAIL (`beaconOf` is not exported).
- [ ] **Step 3: Implement `beaconOf`** per the Global Constraints. Strip `0x`, lowercase, refuse when length/2 > the cap, and scan with a global regex keeping only matches whose `index` is even. Then look for `5af4` at an even index ≥ the match end. Add a doc comment that cites the shape (PUSH32 immutable beacon, mask, PUSH4 `implementation()`, GAS DELEGATECALL).
- [ ] **Step 4: Run** the test file. Expected: PASS. Then `npm run -s typecheck`. Expected: no output.
- [ ] **Step 5: Commit** `feat(ingest): beaconOf recognises OpenZeppelin BeaconProxy runtime code (<T1 ID>)`.

### Task 2: `from_ignore_beacons_of` through config, plan and scanner — RET-243

**Files:**
- Modify: `src/config/sources.ts`. Add the key after `from_ignore_clones_of` (~line 101) with the spec §3.1 doc comment, then add it to the `superRefine` ignore loop (~line 112) and to `contractNames` (~line 152).
- Modify: `src/ingest/plan.ts`. Add `ignoreBeaconsOf: string[]` to `FlowGroup` (doc: "Beacons whose BeaconProxy senders are ignored (from_ignore_beacons_of, all members). Not part of the scan key."), initialise it to `[]` in the group literal (~line 129), and union it like `ignoreClonesOf`.
- Modify: `src/ingest/flow.ts`, in `openDayScanner` (~lines 233-246, 296-316, 519-524). Replace the `cloneOf` cache with a `codeOf` cache, add `isIgnoredBeacon`, `ignored.beacons` and the note fragment.
- Modify: any test helper or fixture that builds a `FlowGroup` literal, so it typechecks (`rg "ignoreClonesOf" tests tools src` lists them).
- Test: `tests/ingest/flow.ignore.test.ts`. Extend `withIgnore` with `beacons?: string[]` → `from_ignore_beacons_of: [...]`, and declare `wallet_beacon: "0xa19accabcb60375ab61426411cfc3e84e3b289a9"` and `other_beacon: "0x872de387c014cae20a06fa6566a462570314022e"` in the contracts it injects. Then add a `describe('from_ignore_beacons_of')`.

**Interfaces:**
- Consumes: `beaconOf(code: string): string | null` from `src/ingest/flow.ts` (Task 1), and the fixture `tests/fixtures/ingest/beacon-proxies.json` (Task 1).
- Produces: `FlowGroup.ignoreBeaconsOf: string[]`; the scanner's `ignored` object gains `beacons: number`; the note fragment `N from ignored beacon proxies`.

- [ ] **Step 1: Write the failing tests.** Senders: `WALLET = '0x' + 'a1'.repeat(20)` with code `fx.beacon_proxy_a19acc.code`, `OTHER_WALLET = '0x' + 'b2'.repeat(20)` with code `fx.beacon_proxy_872de3.code`, `PLAIN = '0x' + 'c3'.repeat(20)` with code `'0x6080604052348015600e575f80fd5b50'`, and `STRANGER` (an EOA, no code).
  - `a listed beacon's proxy is neither counted nor reported`: `beacons: ['wallet_beacon']`, logs WALLET 1 token, POOL 2 tokens. Unlisted is `[]`, the notes contain `'not counted, as configured: 1 from ignored beacon proxies'`, and `fees(r)` is `[0, 20, 0]`.
  - `an unlisted beacon's proxy still raises`: `beacons: ['wallet_beacon']`, logs WALLET and OTHER_WALLET. The unlisted senders are `[OTHER_WALLET]`, and there is exactly one `unlisted_sender` anomaly, whose `detail.sender` is OTHER_WALLET.
  - `control: a new plain contract and a new EOA still raise`: `beacons: ['wallet_beacon', 'other_beacon']`, logs PLAIN and STRANGER. Both are in unlisted.
  - `one code read`: `clones: ['sidecar_impl'], beacons: ['wallet_beacon']`, logs WALLET ×3, SIDECAR ×2 (code `clone(IMPL)`) and STRANGER ×1. `h.rpc.stats.getCode` is `3`, and the note contains `2 from ignored clones, 3 from ignored beacon proxies`.
  - `no code read without the lists`: `INGEST_ASSET_YAML`, logs STRANGER. `h.rpc.stats.getCode` is `0`.
  - `allowlisted beacon proxy still counts`: put WALLET's code on POOL's address (`code: { [POOL]: fx.beacon_proxy_a19acc.code }`) with `beacons: ['wallet_beacon']`. `fees(r)` equals the run without beacons.
  - `from_any`: rewrite the scan to `from_any: true, from_ignore_beacons_of: [wallet_beacon]` (the same `.replaceAll` style as the existing from_any test at ~line 203). WALLET's transfer is not counted, and STRANGER's is.
  - `no getCode transport`: wrap the harness so `deps.rpcFactory` returns `{ ...h.rpc, getCode: undefined }`. `fetchAsset` rejects, or reports the scan failed, with `/from_ignore_beacons_of needs an RPC transport that reads contract code/`. Match how the existing no-receipts `mint_sender` case surfaces in this file, or assert on the thrown error if the scanner throws before the scan.
  - Extend `no rule changes a stored value` with `beacons: ['wallet_beacon']`, adding WALLET to the logs and its code.
  - Extend `the ignore lists leave the scan key…` with `beacons: ['wallet_beacon']`, and expect `after.ignoreBeaconsOf` to be `['0xa19accabcb60375ab61426411cfc3e84e3b289a9']`.
  - `refuses a beacon on the allowlist`: `beacons: ['pool']` throws `/pool is on from_allowlist and on an ignore list/`. `beacons: ['nope']` throws the existing undeclared-contract error (match the message `contractNames` validation gives today, e.g. by checking it with `from_ignore_clones_of: [nope]` first).
- [ ] **Step 2: Run** `npx vitest run tests/ingest/flow.ignore.test.ts`. Expected: the new tests FAIL (key refused by the strict schema).
- [ ] **Step 3: Implement** the config, plan and scanner changes per the Global Constraints. The scanner's code fetch: `const codeOf = new Map<string, string>()`, plus `const codeFor = async (s) => { if (!codeOf.has(s)) codeOf.set(s, await rpc.getCode!(s)); return codeOf.get(s)!; }`, used by both checks. Each check returns false at once when its list is empty. Update the "Not this flow" comment to name beacon proxies.
- [ ] **Step 4: Run** `npx vitest run tests/ingest tests/config`. Expected: PASS, with `tests/config/load.test.ts` hash pins unchanged. Then `npm run -s typecheck`. Expected: no output.
- [ ] **Step 5: Commit** `feat(ingest): transfer_flow from_ignore_beacons_of ignores listed beacons' proxies (<T2 ID>)`.

### Task 3: VVV names the wallet product's beacons — RET-244

**Files:**
- Modify: `assets/vvv.yaml`. Add the two contracts with the spec §3.4 why-comments, after `sablier_linear` in `contracts:`. Add `from_ignore_beacons_of: [ wallet_beacon, wallet_beacon_old ]` to the sources of `flow_usd.burn`, `flow_tokens.burn` and `flow_usd.burn_programmatic`, with one comment above `flow_usd.burn` naming RET-240.
- Modify: `tests/assets/vvv.ingest.test.ts`. Re-pin the hash at ~line 118 with a comment line `// Re-pinned 2026-11-29 (RET-240): from_ignore_beacons_of on the three burn members (two wallet beacons).`
- Test: `tests/assets/vvv.ingest.test.ts`. In `describe('assets/vvv.yaml')`, add `the burn scan ignores the wallet beacons' proxies`: for each of the three metric keys, `config.metrics[k].source` matches `{ from_ignore_beacons_of: ['wallet_beacon', 'wallet_beacon_old'] }`. `buildPlan(config).flowGroups` has exactly one group for `burn_sink`; its `ignoreBeaconsOf` is both lowercased addresses, sorted; and its `scanKey`/`sourceId` equal `transfer_flow:token>burn_sink[aerodrome_pool,buyback_safe]`. Check how scanKey is formatted in an existing assertion and use the existing string. Then add an ingest test in `describe('assets/vvv.yaml ingestion')`: on that suite's harness, a transfer to the burn sink from an address whose fake code is `fx.beacon_proxy_a19acc.code` raises no `unlisted_sender`, and the sources' notes contain `1 from ignored beacon proxies`. Read how that suite builds its fake RPC (~line 60) and add the `code` map there.

**Interfaces:**
- Consumes: the `from_ignore_beacons_of` key and `FlowGroup.ignoreBeaconsOf` (Task 2), and the fixture (Task 1).

- [ ] **Step 1: Write the failing tests** (above). Update the hash assertion only after Step 3.
- [ ] **Step 2: Run** `npx vitest run tests/assets/vvv.ingest.test.ts`. Expected: FAIL.
- [ ] **Step 3: Edit `assets/vvv.yaml`.** Run the test once to read the new hash from the failure, and pin it.
- [ ] **Step 4: Run** the full suite, `npm test`. Expected: every file passes, and no other asset's hash pin moved. Then `npm run -s typecheck && npm run -s build`. Expected: exit 0.
- [ ] **Step 5: Commit** `feat(vvv): ignore the third-party smart-wallet beacons' proxies on the burn scan (<T3 ID>)`.

### Task 4: Value-neutral proof on a prod copy (controller) — RET-245

The controller runs this task, never an implementer. It writes nothing to prod.

**Files:**
- Create (git-ignored workspace): `~/.hermes/profiles/raymond/workspace/orion/ret-240/proof/`, holding the logs, both JSON outputs and `verdict.json`.

- [ ] **Step 1: Builds.** OLD = `.worktrees/rel-2026.11.28.1` (main `dab0844`, the prod release). Check that its `dist/` exists, or build it there. NEW = this branch, `npm run -s build`.
- [ ] **Step 2: Prod copy.** `P2_PROD_SSH='-i ~/.ssh/orion-prod_ed25519 -o IdentitiesOnly=yes orion-prod@192.168.0.12' python3 tools/phase2-proof/prod_copy.py $TMPDIR/ret240 <OLD dir> <NEW worktree>` in the background (`notify`), outside prod's write slots (not 00:45 UTC through the nightly's end, not :15). It passes on `copy.json` ok. Add `ORION_BASE_RPC_URL` from the repo `.env` to both homes' `.env` (mode 600).
- [ ] **Step 3: Dry runs.** On each side, with `ORION_HOME=<home>` and `ORION_ENV_FILE=<home>/.env`: `node <dist>/cli/index.js data fetch vvv --backfill-days 3 --dry-run --json > <side>.json`. The window covers 2026-11-27..29 (#64-#66 days). (`package.json` `bin` → `dist/cli/index.js`; confirm before running.) Never pipe through `head`.
- [ ] **Step 4: Compare** with one Python script, writing `verdict.json`. It passes when:
  - `written[]` is equal between the sides, as (metricKey, observedAt, value) exactly;
  - in the burn scan's source, OLD's `unlistedTransfers` contains ≥ 1 sender whose `eth_getCode` beaconOf-matches a listed beacon, and NEW's contains none;
  - NEW's notes carry `N from ignored beacon proxies`, where N = OLD's count of family transfers;
  - the non-family unlisted transfers are identical on both sides.
- [ ] **Step 5: Cleanup.** `python3 tools/phase2-proof/cleanup.py $TMPDIR/ret240`, then confirm the schema is gone and `git status` is clean. Ledger the verdict, and quote it on the Task 4 sub-ticket.
