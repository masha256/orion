# orion-remote `data set` Implementation Plan

Linear: RET-241

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Record a cited disclosure on prod and staging over the deploy key: an orion-remote `data set` verb that passes
through to `orion data set ... --manual-only --by raymond --json`.

**Architecture:** `orion data set` (TypeScript, commander) gains `--by`, `--dry-run` and `--manual-only`. The new
mode holds the semantic rule (only a metric with no source, not a flow, confirmed, cited over https, quoted, dated
no later than now, for a registered asset). orion-remote (Python stdlib, `python3 -I`, root-installed) gains a
`data set` sub-verb that does only syntax checks and builds one argv list.

**Tech Stack:** TypeScript + commander + vitest (Postgres test DB via `tests/helpers/db.js`); Python 3 stdlib +
unittest for orion-remote.

**Spec:** `docs/superpowers/specs/2026-11-29-orion-remote-data-set-design.md`

## Global Constraints

- Without the three new flags, `orion data set` behaves byte for byte as it does today (output, default
  `approved_by` = `user (data set)`, exit codes).
- `--manual-only` error codes, exactly: `not_manual_metric`, `flow_not_allowed`, `provisional_not_allowed`,
  `at_required`, `invalid_at`, `at_in_future`, `citation_not_https`, `quote_required`, `asset_not_registered`. `--by`
  blank: `by_required`.
- A metric is manual when its config has no `source` key (`type: derived` is a `source`, so it is refused too) and its
  `type` is not `flow`.
- orion-remote: no shell, argv lists only; refusals exit 64 via `Refused`; `remote.log` never contains argument text.
- orion-remote builds `--at` as `<YYYY-MM-DD>T00:00:00.000Z`.
- `--by` is `raymond`, or `<who> via raymond` with `--for <who>` (the existing `by_of`).
- The value regex is `^(0|[1-9][0-9]{0,14})(\.[0-9]{1,12})?$`. The citation is `https://`, with no whitespace or
  control characters, and at most 500 characters. The quote and note use `text_value` (TEXT_MAX 2000).

## Review Focus

- A quote with shell metacharacters (`'`, `"`, `$`, `;`, `` ` ``, `$(id)`) or a newline inside quotes must reach node
  as one identical argv element and never run anything. Task 2 pins this with the decoy-binary marker.
- `--observed-at` today (UTC) is accepted; tomorrow is refused. An impossible day (`2026-02-30`) is refused, not
  passed through. Task 2.
- `--value 1e8`, `-5`, `007`, `NaN`, `Infinity`, `200,000,000` and `200000000.` are all refused before node runs.
  Task 2.
- `--dry-run` must leave the DB untouched: no observation row, and no superseding of the existing row at the same
  `--at`. Task 1.
- A paused asset is accepted. An asset with no registry row, or state `missing`, is refused. Task 1.

---

### Task 1: `orion data set` gains `--by`, `--dry-run`, `--manual-only` — RET-246

**Files:**
- Modify: `src/cli/commands/data.ts` (`SetOpts`, the `set <asset> <metric> <value>` command, lines ~29-37 and ~167-210)
- Test: `tests/cli/cli.test.ts` (a new `describe('data set --manual-only / --by / --dry-run', ...)` block beside the
  existing `data set` tests near line 150)

**Interfaces:**
- Consumes: `getRegistryRow(db, id): Promise<RegistryRow | null>` from `src/db/registry.ts` (`state: 'inactive' |
  'active' | 'paused' | 'missing'`); `disclosedProvenance`; `insertObservation`; `OrionError(code, message)`.
- Produces, for Task 2: the CLI accepts
  `data set <a> <m> <v> --at <iso> --citation <url> --quote <text> [--detail <t>] --manual-only --by <who> [--dry-run] --json`.
  - With `--json` and `--dry-run`, it prints `{"dryRun": true, "observation": {...}}`.
  - With `--json` alone, it prints the inserted observation, the same shape as today.

Test fixture: MINI_ASSET_YAML (tests/helpers/assets.ts, not modified) has no `source` on any metric, so
`revenue_run_rate_usd` (level) is a manual metric and `flow_usd.fees` the flow. For `not_manual_metric`, the test
first rewrites `mini.yaml` as `MINI_ASSET_YAML.replace('price_usd: { type: level, unit: usd, staleness_days: 3,
critical: true }', "price_usd: { type: level, unit: usd, staleness_days: 3, critical: true, source: { type: http_json,
url: 'https://example.com/p', path: price } }")`, asserts that the replace changed the text, and then writes
`price_usd`. Seed the registry in the block's `beforeEach` with
`orion('asset', 'registry', 'seed', '--all', '--reason', 't', '--by', 'mike')`.
The valid base args are:
`['data','set','mini','revenue_run_rate_usd','200000000','--at','2026-06-20T00:00:00.000Z','--citation','https://x.com/a/status/1','--quote','crossed $200m','--manual-only','--by','raymond','--json']`.

- [ ] **Step 1: Write the failing tests**

```ts
it('--manual-only writes a confirmed disclosure with --by as approved_by', async () => {
  const o = JSON.parse(await orion(...BASE));
  expect(o).toMatchObject({ status: 'confirmed', citationUrl: 'https://x.com/a/status/1', value: 200000000 });
  expect((await getProvenanceByIds(testDb(), [o.id]))[0]).toMatchObject({ method: 'disclosed', sourceType: 'disclosure',
    locator: { approved_by: 'raymond', citation_url: 'https://x.com/a/status/1' } });
  const shown = JSON.parse(await orion('data', 'show', 'mini', 'revenue_run_rate_usd', '--json'));
  expect(shown[0]).toMatchObject({ id: o.id, value: 200000000 });
});
it('re-running at the same --at supersedes, one active row', ...);   // data show lists exactly one active row, the second id
it('--dry-run writes nothing and prints the row', ...);
  // count(*) of observations unchanged. The JSON is { dryRun: true, observation: { assetId: 'mini',
  // metricKey: 'revenue_run_rate_usd', value: 200000000, status: 'confirmed', citationUrl, quotedText: 'crossed $200m' } }.
  // A dry run after a real write leaves the real row's superseded_by null.
it.each([
  ['a sourced metric', { metric: 'price_usd', sourced: true }, 'not_manual_metric'],  // sourced: rewrite mini.yaml first (fixture note)
  ['a flow', { metric: 'flow_usd.fees', extra: ['--period-days', '30'] }, 'flow_not_allowed'],  // a flow is refused before the period-days rule
  ['--period-days on a level', { extra: ['--period-days', '30'] }, 'flow_not_allowed'],
  ['--provisional', { extra: ['--provisional'] }, 'provisional_not_allowed'],
  ['no --at', { drop: '--at' }, 'at_required'],
  ['a bad --at', { at: 'yesterday' }, 'invalid_at'],
  ['a future --at', { at: '<AS_OF + 1 day ISO>' }, 'at_in_future'],
  ['an http citation', { citation: 'http://x.com/a' }, 'citation_not_https'],
  ['no citation', { drop: '--citation' }, 'citation_not_https'],
  ['a blank quote', { quote: '   ' }, 'quote_required'],
  ['no quote', { drop: '--quote' }, 'quote_required'],
])('--manual-only refuses %s', async (_n, change, code) => {
  await expect(orion(...build(change))).rejects.toThrow(expect.objectContaining({ code }));
  // no row written
});
it('--manual-only refuses an unregistered or missing asset and accepts a paused one', ...);
  // An asset YAML 'two' written after the seed is refused with asset_not_registered. After
  // `asset pause mini --reason t --by mike` the write still succeeds. State 'missing': update the row with
  // testDb() SQL, `UPDATE asset_registry SET state = 'missing' WHERE asset_id = 'mini'`, then expect asset_not_registered.
it('--by blank is refused; without the new flags approved_by stays "user (data set)"', ...);
  // by_required. The existing test at line ~153 already pins the default; this test adds '--by', '  '.
```

`build(change)` is a small local helper over BASE (replace `--at`/`--citation`/`--quote` values, drop a flag with its
value, append `extra`, swap the metric).

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run tests/cli/cli.test.ts -t "manual-only|dry-run|--by"`
Expected: FAIL (`unknown option '--manual-only'`).

- [ ] **Step 3: Implement in `src/cli/commands/data.ts`**

`SetOpts` gains `by?: string; dryRun?: boolean; manualOnly?: boolean`. Add the options `--by <who>`, `--dry-run` and
`--manual-only` (help text from the spec §1).

In the action, after the existing unknown-metric check, run a `manualOnly` guard in table order:

1. `def.source !== undefined` → `not_manual_metric`.
2. `def.type === 'flow' || periodDays !== undefined` → `flow_not_allowed`.
3. `provisional` → `provisional_not_allowed`.
4. No `--at` → `at_required`.
5. `Number.isNaN(Date.parse(at))` → `invalid_at`.
6. `Date.parse(at) > ctx.now().getTime()` → `at_in_future`.
7. `!citation?.startsWith('https://')` → `citation_not_https`.
8. `!quote?.trim()` → `quote_required`.

The guard runs before the existing flow and period-days checks, so a flow under `--manual-only` gets
`flow_not_allowed`. Then:

- `--by`: if given and blank → `by_required`. `approvedBy` is `opts.by ?? 'user (data set)'`.
- Inside `withDb`: with `manualOnly`, `getRegistryRow(db, assetId)`; a null row or `state === 'missing'` →
  `asset_not_registered`.
- Build the `insertObservation` input once. With `dryRun`, return `{ dryRun: true, observation: input }` without
  inserting. Text form: `would record: ${assetId} ${metric} = ${value} at ${observedAt} (${status}) ${citationUrl}`.
- Otherwise insert, with output exactly as today.

Every message names the flag to fix, e.g. `--manual-only: metric "x" has a source (fetched); only a metric with no
source takes a hand-entered disclosure`.

- [ ] **Step 4: Run the tests**

Run: `npx vitest run tests/cli/cli.test.ts`, then `npx tsc --noEmit -p tsconfig.json`.
Expected: all PASS (old `data set` tests included); tsc clean.

- [ ] **Step 5: Commit**

```bash
git add src/cli/commands/data.ts tests/cli/cli.test.ts
git commit -m "feat(cli): data set --manual-only, --by, --dry-run (RET-241)"
```

### Task 2: orion-remote `data set` verb, tests and docs — RET-247

**Files:**
- Modify: `scripts/provision/files/orion-remote`:
  - the docstring verb list (lines 19-63);
  - new constants and checks beside `DAY_RE`/`text_value` (~lines 109-135, ~276-306);
  - `v_data` (~452-492): a `set` branch, and `"data set"` in the final refusal message.
- Test: `scripts/provision/test/test_orion_remote.py`, a new `class DataSetVerbTests(VerbTests)`, or methods in
  `VerbTests` (it sets a current release).
- Modify: `docs/ops/deploy.md` "## The ssh verbs (any release)" block (line ~1265); `docs/ops/daemon.md` verb block
  (line ~136).

**Interfaces:**
- Consumes: Task 1's CLI argv (above); the existing `parse`, `pattern`, `text_value`, `by_of`, `WHO_RE`, `ASSET`,
  `METRIC_RE`, `DAY_RE` and `passthrough`.
- Produces: `VALUE_RE`, `CITATION_MAX = 500`, `past_day(v) -> str` (DAY_RE + `datetime.date.fromisoformat` + not
  after `utc_now().date()`), `https_url(v) -> str`.

- [ ] **Step 1: Write the failing tests**

```python
Q = 'Venice just crossed $200m annualized revenue'
URL = 'https://x.com/ErikVoorhees/status/2125059544569274703'
BASE = f"data set vvv revenue_run_rate_usd --value 200000000 --observed-at 2026-11-24 --citation {URL} --quote {shlex.quote(Q)}"

def test_data_set_passes_through(self):
    self.assertEqual(self.last(BASE), ['data', 'set', 'vvv', 'revenue_run_rate_usd', '200000000', '--at', '2026-11-24T00:00:00.000Z',
                                       '--citation', URL, '--quote', Q, '--manual-only', '--by', 'raymond', '--json'])
    self.assertEqual(self.last(BASE + " --note 'Mike approved 2026-11-29' --for mike --dry-run"),
                     [..., '--quote', Q, '--detail', 'Mike approved 2026-11-29', '--manual-only', '--by', 'mike via raymond', '--dry-run', '--json'])
    self.assertEqual(self.last(BASE.replace('200000000', '0.25')), [...'0.25'...])   # a ratio (HYPE staker_emission_share)
    # flag order is free: --quote first, --value last, same argv

def test_data_set_quote_survives_ssh_quoting(self):
    q = """it's "200m"; $HOME `id` $(touch /tmp/x) \\ & | > 100%"""
    argv = self.last(BASE.replace(shlex.quote(Q), shlex.quote(q)))
    self.assertEqual(argv[argv.index('--quote') + 1], q)
    self.assertFalse(os.path.exists(self.marker))
    self.assertNotIn('200m', '\n'.join(self.log_lines()))   # remote.log has no argument text
    # a newline inside quotes passes through too: shlex.quote('a\nb') arrives as 'a\nb'

def test_data_set_refusals(self):
    today = datetime.datetime.now(datetime.timezone.utc).date()
    n = len(self.calls())
    for cmd in (
        # value
        *(BASE.replace('--value 200000000', f'--value {v}') for v in ('1e8', '-5', '007', 'NaN', 'Infinity', '200,000,000', '200000000.', '1' * 16, '0.' + '1' * 13, "''")),
        # date
        BASE.replace('2026-11-24', (today + datetime.timedelta(days=1)).isoformat()),
        BASE.replace('2026-11-24', '2026-02-30'), BASE.replace('2026-11-24', '2026-11-24T02:50:00Z'), BASE.replace('2026-11-24', '24/11/2026'),
        # citation
        BASE.replace(URL, 'http://x.com/a'), BASE.replace(URL, shlex.quote('https://x.com/a b')),
        BASE.replace(URL, 'https://x.com/' + 'a' * 500), BASE.replace(URL, 'ftp://x'),
        # quote, note, who
        BASE.replace(shlex.quote(Q), shlex.quote('x' * 2001)), BASE.replace(shlex.quote(Q), "'   '"),
        BASE + " --note ''", BASE + " --for 'mike; id'",
        # required flags, one at a time
        *(drop(BASE, f) for f in ('--value', '--observed-at', '--citation', '--quote')),
        # parse() rules
        BASE + ' --value 1', BASE + ' --by mike', BASE + ' --provisional', BASE + ' --manual-only', BASE + ' extra',
        BASE.replace('vvv', 'VVV'), BASE.replace('revenue_run_rate_usd', 'Revenue'), 'data set', 'data set vvv',
    ):
        rc, _o, err = self.remote(cmd)
        self.assertEqual(rc, 64, cmd)
    self.assertEqual(len(self.calls()), n)   # node never ran
    self.assertTrue(all(l.endswith(' data 0 refused') or ' refused' in l for l in self.log_lines()[-3:]))

def test_data_set_accepts_today(self):   # observed-at = today UTC passes
def test_data_unknown_sub_lists_set(self):   # 'data frob' -> 64, message contains '"data set"'
```

`drop(cmd, flag)` removes the flag and the value after it (a local helper on shlex-split words, re-joined with
`shlex.join`). `BASE` and `Q` are module or class constants. The `[...]` lines spell out the full argv in the real test.

- [ ] **Step 2: Run them to see them fail**

Run: `python3 scripts/provision/test/test_orion_remote.py -k data_set -v`
Expected: FAIL (`'data: only ...'` refusal, exit 64 on the pass-through tests).

- [ ] **Step 3: Implement in `scripts/provision/files/orion-remote`**

New constants: `VALUE_RE = re.compile(r'^(0|[1-9][0-9]{0,14})(\.[0-9]{1,12})?$')`, `CITATION_MAX = 500`.

New checks:
- `past_day(v)`: fullmatch DAY_RE, then `datetime.date.fromisoformat` (a ValueError → `Refused('bad --observed-at:
  not a calendar day')`), then later than `utc_now().date()` → `Refused('--observed-at is in the future')`.
- `https_url(v)`: `startswith('https://')`, longer than `len('https://')`, at most CITATION_MAX, and no character with
  `c.isspace()` or `ord(c) < 32 or c == '\x7f'`.

The `v_data` branch, `sub == 'set'`. The usage string is the verb line from the spec. Then:

```python
o = parse(rest, [('asset', ASSET, True), ('metric', pattern(METRIC_RE, 'metric'), True)],
          {'--value': pattern(VALUE_RE, 'value'), '--observed-at': past_day, '--citation': https_url,
           '--quote': text_value('quote'), '--note': NOTE, '--for': pattern(WHO_RE, 'name for --for'), '--dry-run': None}, usage)
```

- Any of `value`, `observed_at`, `citation`, `quote` missing → `Refused(f'--<flag> required (usage: {usage})')`.
- Pass through: `['data', 'set', a, m, value, '--at', f'{day}T00:00:00.000Z', '--citation', c, '--quote', q] +
  opt(o, 'note', '--detail') + ['--manual-only', '--by', by_of(o)] + (['--dry-run'] if o.get('dry_run') else []) +
  ['--json']`.

`parse()` turns `--observed-at` into key `observed_at` and `--dry-run` into `dry_run`.

Docstring verb list, after the `data compare-usd` line:

```
  data set <a> <metric> --value <n> --observed-at <YYYY-MM-DD> --citation <https url> --quote <text>
           [--note <text>] [--for <who>] [--dry-run]
                                  records a cited disclosure (confirmed): orion data set ... --manual-only --by raymond;
                                  Orion refuses a metric with a source, a flow, a future date, an unregistered asset
```

- [ ] **Step 4: Docs**

- `docs/ops/deploy.md` "The ssh verbs" block: add
  `ssh orion-<env> data set <a> <metric> --value <n> --observed-at <d> --citation <https url> --quote '<text>' [--note '<text>'] [--for <who>] [--dry-run]   # a cited disclosure (RET-241); orion-host.sh re-run + this release`.
  Add one sentence below the block: the quote and note are single-quoted in the ssh command (orion-remote re-splits it
  with shlex). A re-run with the same date supersedes the earlier row.
- `docs/ops/daemon.md` verb block: the same line, in that block's style.

- [ ] **Step 5: Run everything**

Run:
- `python3 scripts/provision/test/test_orion_remote.py -v`
- `npx vitest run tests/release/orionRemote.test.ts tests/cli/cli.test.ts`
- `python3 -m py_compile scripts/provision/files/orion-remote`

Expected: all PASS, including the existing `StaticTests` (no `shell=True` and the like).

- [ ] **Step 6: Commit**

```bash
git add scripts/provision/files/orion-remote scripts/provision/test/test_orion_remote.py docs/ops/deploy.md docs/ops/daemon.md
git commit -m "feat(orion-remote): data set verb for cited disclosures on prod/stage (RET-241)"
```

## After the tasks (not SDD tasks; spec §5)

The full suite runs (`npm test`). Then the PR, a release tag, `deploy.sh stage <tag>` and Mike's `orion-host.sh`
re-run. Then the stage write (dry run, then real), `data show`, and the next stage nightly re-keying the stale check to
2026-11-24. Last, `deploy.sh prod <tag>`, the prod write, and `resolve 36`.
