import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildProgram } from '../../src/cli/program.js';
import { MINI_ASSET_YAML, MINI_REPORT_YAML, seedMiniReport } from '../helpers/assets.js';
import { devPaths, testCliContext, useTestDb } from '../helpers/db.js';
import { AS_OF } from '../helpers/obs.js';
import { getProvenanceByIds } from '../../src/db/observations.js';

const testDb = useTestDb();

let home: string;

async function orion(...args: string[]): Promise<string> {
  const lines: string[] = [];
  const program = buildProgram(testCliContext(home, { stdout: (l) => lines.push(l), now: () => new Date(AS_OF) }));
  await program.parseAsync(args, { from: 'user' });
  return lines.join('\n');
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'orion-cli-'));
  await orion('init');
  writeFileSync(join(home, 'assets', 'mini.yaml'), MINI_ASSET_YAML);
});

describe('orion cli', () => {
  it('init creates the home layout and no database file', async () => {
    for (const d of ['assets', 'personas', 'skills']) expect(existsSync(join(home, d))).toBe(true);
    expect(existsSync(join(home, 'orion.db'))).toBe(false); // the database is Postgres, set up by orion db migrate
    const fresh = mkdtempSync(join(tmpdir(), 'orion-cli-'));
    const lines: string[] = [];
    // no database configured at all: init needs none
    await buildProgram({ ...devPaths(fresh), stdout: (l) => lines.push(l), now: () => new Date(AS_OF) }).parseAsync(['init', '--json'], { from: 'user' });
    expect(JSON.parse(lines.join('\n'))).toEqual({ home: fresh });
  });

  it('cli: model, signal and update are unknown commands', async () => {
    // Each with a sub-command and arguments it used to accept, so only a missing top-level command can fail this way.
    for (const args of [['model', 'run', 'mini'], ['model', 'proposals', 'list'], ['signal', 'latest', 'mini'], ['update', 'mini']]) {
      const lines: string[] = [];
      const program = buildProgram(testCliContext(home, { stdout: (l) => lines.push(l), now: () => new Date(AS_OF) }));
      await expect(program.parseAsync(args, { from: 'user' })).rejects.toMatchObject({ code: 'commander.unknownCommand', exitCode: 1 });
      // Commander may add a "(Did you mean ...?)" line for a near miss, such as update -> data.
      expect(lines.join('\n')).toMatch(new RegExp(`^error: unknown command '${args[0]}'`));
    }
  });

  it('cli: proposals is a top-level command', async () => {
    const lines: string[] = [];
    const exit: number[] = [];
    const program = buildProgram(testCliContext(home, { stdout: (l) => lines.push(l), now: () => new Date(AS_OF), setExitCode: (c) => exit.push(c) }));
    await program.parseAsync(['proposals', 'list'], { from: 'user' });
    expect(lines.join('\n')).toBe('no proposals');
    expect(exit).toEqual([]);
    expect(JSON.parse(await orion('proposals', 'list', '--json'))).toEqual([]);
  });

  it('lists, shows, and validates assets', async () => {
    expect(JSON.parse(await orion('asset', 'list', '--json'))).toEqual(['mini']);
    expect(JSON.parse(await orion('asset', 'show', 'mini', '--json')).hash).toMatch(/^[0-9a-f]{64}$/);
    const shown = await orion('asset', 'show', 'mini');
    expect(shown).toMatch(/^MINI {2}Mini Test Asset {2}\(mini\)\nconfig hash [0-9a-f]{64}\nmetrics: .+\nholder flows: .+$/);
    expect(JSON.parse(await orion('asset', 'validate', '--json'))).toEqual([{ id: 'mini', errors: [] }]);
    mkdirSync(join(home, 'assets'), { recursive: true });
    writeFileSync(join(home, 'assets', 'bad.yaml'), MINI_ASSET_YAML.replace('id: mini', 'id: bad').replace('price_usd: { type: level', 'price_usd: { type: nope'));
    await expect(orion('asset', 'validate', 'bad')).rejects.toThrow(/validation failed/);
  });

  it('cli: asset validate fails on a schedule.yaml with a 07:30 slot', async () => {
    writeFileSync(join(home, 'schedule.yaml'), 'nightly: { at: "00:45", tz: UTC }\nlevels: { every: 1h, minute: 15 }\n');
    expect(JSON.parse(await orion('asset', 'validate', '--json'))).toEqual([{ id: 'mini', errors: [] }, { id: 'schedule.yaml', errors: [] }]);
    writeFileSync(join(home, 'schedule.yaml'), 'nightly: { at: "07:30", tz: UTC }\n');
    const lines: string[] = [];
    const program = buildProgram(testCliContext(home, { stdout: (l) => lines.push(l), now: () => new Date(AS_OF) }));
    await expect(program.parseAsync(['asset', 'validate'], { from: 'user' })).rejects.toThrow('validation failed for: schedule.yaml');
    expect(lines).toEqual(['mini: ok', 'schedule.yaml:', '  nightly at 07:30 UTC falls in 07:00-08:00 UTC, whose Pacific date differs between PDT and PST']);
    // `asset validate <id>` checks that asset only.
    expect(await orion('asset', 'validate', 'mini')).toBe('mini: ok');
  });

  it('cli: asset validate prints the listing bar (D6) for an asset with income_statement, without failing on it', async () => {
    for (const a of ['hype', 'crv', 'pump']) copyFileSync(join(import.meta.dirname, '..', '..', 'assets', `${a}.yaml`), join(home, 'assets', `${a}.yaml`));
    copyFileSync(join(import.meta.dirname, '..', '..', 'prices.yaml'), join(home, 'prices.yaml')); // Ruling R32(a)
    // Phase 3 R5 (RET-253): HYPE's revenue is first party, so it passes; PUMP still fails (revenue.protocol, DefiLlama).
    expect(await orion('asset', 'validate', 'hype')).toBe('hype: ok\n  listing bar (D6): ok');
    expect(await orion('asset', 'validate', 'crv')).toBe('crv: ok\n  listing bar (D6): ok');
    // A failing bar is printed and never fails the validate (PUMP: its revenue still reads DefiLlama).
    // Phase 3 R6 (RET-22): PUMP's revenue lines read Solana; its not_measured `other` line has no source.
    expect(await orion('asset', 'validate', 'pump')).toBe('pump: ok\n  listing bar (D6): fails: revenue.other (no source)');
    expect(JSON.parse(await orion('asset', 'validate', 'hype', '--json'))).toEqual([{ id: 'hype', errors: [], listingBar: { ok: true, failing: [] } }]);
  });

  it('cli: report yield --json is the v2 report; --legacy is gone (Task 11b, D9)', async () => {
    writeFileSync(join(home, 'assets', 'mini.yaml'), MINI_REPORT_YAML);
    await seedMiniReport(testDb(), '2026-06-28');
    const r = JSON.parse(await orion('report', 'yield', 'mini', '--day', '2026-06-28', '--json')) as Record<string, unknown>;
    expect(Object.keys(r)).toEqual(['asset', 'day', 'windowDays', 'price', 'marketCap', 'fdv', 'incomeStatement', 'notes']);
    expect(r.incomeStatement).toMatchObject({ schema: 2, day: '2026-06-28' });
    const all = JSON.parse(await orion('report', 'yield', '--day', '2026-06-28', '--json')) as Record<string, unknown>[];
    expect(all.map((x) => x.asset)).toEqual(['mini']);
    await expect(orion('report', 'yield', 'mini', '--json', '--legacy')).rejects.toThrow(/unknown option '--legacy'/);
    // No --legacy in the help either (the proof harness passes identical flags to both sides since Task 11b).
    const help: string[] = [];
    const program = buildProgram(testCliContext(home, { stdout: (l) => help.push(l), now: () => new Date(AS_OF) }));
    program.exitOverride().configureOutput({ writeOut: (t) => help.push(t), writeErr: (t) => help.push(t) });
    await expect(program.parseAsync(['report', 'yield', '--help'], { from: 'user' })).rejects.toMatchObject({ code: 'commander.helpDisplayed' });
    expect(help.join('')).not.toMatch(/--legacy/);
  });

  it('cli: report yield text is the header, the v2 statement block, then the notes (T4 M3: no line-index coupling)', async () => {
    writeFileSync(join(home, 'assets', 'mini.yaml'), MINI_REPORT_YAML);
    await seedMiniReport(testDb(), '2026-06-28');
    const text = (await orion('report', 'yield', 'mini', '--day', '2026-06-28')).split('\n');
    const head = 'mini  day 2026-06-28  window 10d  price 2  mcap n/a  fdv $2.00M';
    const block = '  income statement v2 (annualized, 10d; scope complete, category dex):';
    expect(text.indexOf(head)).toBe(0);
    expect(text.indexOf(block)).toBeGreaterThan(0);
    expect(text).toContain('    gross profit     n/a (cost of revenue not measured)');
    expect(text).toContain('  flags: cost of revenue not measured: lps; payout ratio on revenue: cost of revenue not measured');
    // No v1 line: v1's yields, income statement and stream lines are gone with --legacy.
    expect(text.some((l) => l.startsWith('  yields: ') || l === '  income statement (annualized, 10d):' || l.startsWith('    stream '))).toBe(false);
    // Notes come last, after every statement line.
    const firstNote = text.findIndex((l) => l.startsWith('  note: '));
    if (firstNote !== -1) expect(text.slice(firstNote).every((l) => l.startsWith('  note: '))).toBe(true);
  });

  it('rejects data for a metric the asset does not define', async () => {
    await expect(orion('data', 'set', 'mini', 'nonsense', '1')).rejects.toThrow(/not defined/);
  });

  it('requires --period-days for a flow metric and refuses it for any other type', async () => {
    await expect(orion('data', 'set', 'mini', 'flow_usd.fees', '100', '--at', AS_OF)).rejects.toThrow(/--period-days/);
    await expect(
      orion('data', 'set', 'mini', 'price_usd', '10', '--at', AS_OF, '--period-days', '30'),
    ).rejects.toThrow(/--period-days/);
  });

  it('handles provisional observations through confirm', async () => {
    await orion('data', 'set', 'mini', 'revenue_run_rate_usd', '1200', '--at', '2026-06-20', '--provisional', '--citation', 'https://example.com/post', '--quote', 'crossed 1200');
    const shown = JSON.parse(await orion('data', 'show', 'mini', 'revenue_run_rate_usd', '--json'));
    expect(shown[0].status).toBe('provisional');
    // The inbox is where the row waits, with its id, and without the quote.
    const inbox = JSON.parse(await orion('inbox', 'mini', '--json'));
    expect(inbox).toMatchObject({ asset: 'mini', observations: [{ id: shown[0].id, metric: 'revenue_run_rate_usd', value: 1200, citation_url: 'https://example.com/post', recorded_by: null }], proposals: [], anomalies: [] });
    expect(JSON.stringify(inbox)).not.toContain('crossed 1200');
    expect(await orion('inbox', 'mini')).toMatch(/^obs #\d+  revenue_run_rate_usd  1200 at 2026-06-20  no confirmed value  entered by hand  https:\/\/example.com\/post$/);
    const confirmed = JSON.parse(await orion('data', 'confirm', String(shown[0].id), '--json'));
    expect(confirmed.status).toBe('confirmed');
    expect(await orion('inbox', 'mini')).toBe('nothing to decide');
    await expect(orion('data', 'set', 'mini', 'price_usd', '1', '--provisional')).rejects.toThrow(/citation/);
  });

  it('data set: a hand-entered figure is disclosed and needs --citation; confirm records who approved it', async () => {
    await expect(orion('data', 'set', 'mini', 'price_usd', '10', '--at', AS_OF)).rejects.toThrow(expect.objectContaining({ code: 'citation_required' }));
    const o = JSON.parse(await orion('data', 'set', 'mini', 'price_usd', '10', '--at', AS_OF, '--citation', 'https://example.com/p', '--json'));
    expect(o).toMatchObject({ source: 'manual', citationUrl: 'https://example.com/p' }); // origin derived from the provenance (0006)
    expect(Object.keys(o)).not.toContain('provenance'); // the command's output is unchanged
    expect((await getProvenanceByIds(testDb(), [o.id]))[0]).toMatchObject({
      method: 'disclosed', sourceType: 'disclosure', chain: null, codeVersion: 'dev', configHash: expect.any(String),
      locator: { citation_url: 'https://example.com/p', approved_by: 'user (data set)', approved_at: new Date(AS_OF).toISOString() },
    });
    const p = JSON.parse(await orion('data', 'set', 'mini', 'revenue_run_rate_usd', '1200', '--at', '2026-06-20', '--provisional', '--citation', 'https://example.com/post', '--json'));
    const c = JSON.parse(await orion('data', 'confirm', String(p.id), '--json'));
    expect((await getProvenanceByIds(testDb(), [c.id]))[0]).toMatchObject({
      method: 'disclosed', sourceType: 'disclosure', locator: { citation_url: 'https://example.com/post', approved_by: 'user (data confirm)', approved_at: new Date(AS_OF).toISOString() },
    });
  });

  describe('data set --manual-only / --by / --dry-run', () => {
    const BASE = [
      'data', 'set', 'mini', 'revenue_run_rate_usd', '200000000', '--at', '2026-06-20T00:00:00.000Z',
      '--citation', 'https://x.com/a/status/1', '--quote', 'crossed $200m', '--manual-only', '--by', 'raymond', '--json',
    ];
    type Change = { metric?: string; at?: string; citation?: string; quote?: string; by?: string; drop?: string; extra?: string[] };
    const build = (c: Change = {}): string[] => {
      const args = [...BASE];
      if (c.metric !== undefined) args[3] = c.metric;
      for (const [flag, v] of [['--at', c.at], ['--citation', c.citation], ['--quote', c.quote], ['--by', c.by]] as const) {
        if (v !== undefined) args[args.indexOf(flag) + 1] = v;
      }
      if (c.drop !== undefined) args.splice(args.indexOf(c.drop), 2);
      return [...args, ...(c.extra ?? [])];
    };
    const observationCount = async (): Promise<number> =>
      (await testDb().one<{ n: number }>('SELECT count(*)::int AS n FROM observations'))!.n;

    beforeEach(async () => {
      await orion('asset', 'registry', 'seed', '--all', '--reason', 't', '--by', 'mike');
    });

    it('--manual-only writes a confirmed disclosure with --by as approved_by', async () => {
      const o = JSON.parse(await orion(...BASE));
      expect(o).toMatchObject({ status: 'confirmed', citationUrl: 'https://x.com/a/status/1', value: 200000000, quotedText: 'crossed $200m' });
      expect((await getProvenanceByIds(testDb(), [o.id]))[0]).toMatchObject({
        method: 'disclosed', sourceType: 'disclosure', locator: { approved_by: 'raymond', citation_url: 'https://x.com/a/status/1' },
      });
      const shown = JSON.parse(await orion('data', 'show', 'mini', 'revenue_run_rate_usd', '--json'));
      expect(shown[0]).toMatchObject({ id: o.id, value: 200000000 });
    });

    it('re-running at the same --at supersedes, one active row', async () => {
      const first = JSON.parse(await orion(...BASE));
      const args = build();
      args[4] = '210000000';
      const second = JSON.parse(await orion(...args));
      const shown = JSON.parse(await orion('data', 'show', 'mini', 'revenue_run_rate_usd', '--json'));
      expect(shown).toHaveLength(1);
      expect(shown[0]).toMatchObject({ id: second.id, value: 210000000 });
      const [old] = await getObservationsByIdsSql([first.id]);
      expect(old.superseded_by).toBe(second.id);
    });

    async function getObservationsByIdsSql(ids: number[]): Promise<{ id: number; superseded_by: number | null }[]> {
      return await testDb().all<{ id: number; superseded_by: number | null }>(
        'SELECT id::int AS id, superseded_by::int AS superseded_by FROM observations WHERE id = ANY($1::bigint[]) ORDER BY id', [ids],
      );
    }

    it('--dry-run writes nothing and prints the row', async () => {
      const before = await observationCount();
      const r = JSON.parse(await orion(...BASE, '--dry-run'));
      expect(r).toMatchObject({
        dryRun: true,
        observation: {
          assetId: 'mini', metricKey: 'revenue_run_rate_usd', value: 200000000, status: 'confirmed',
          citationUrl: 'https://x.com/a/status/1', quotedText: 'crossed $200m', observedAt: '2026-06-20T00:00:00.000Z',
          provenance: { method: 'disclosed', locator: { approved_by: 'raymond' } },
        },
      });
      expect(await observationCount()).toBe(before);
      // The text form.
      expect(await orion(...BASE.filter((a) => a !== '--json'), '--dry-run')).toBe(
        'would record: mini revenue_run_rate_usd = 200000000 at 2026-06-20T00:00:00.000Z (confirmed) https://x.com/a/status/1',
      );
      // Without --manual-only too.
      await orion(...BASE.filter((a) => a !== '--manual-only'), '--dry-run');
      expect(await observationCount()).toBe(before);
      // A dry run after a real write leaves the real row active.
      const real = JSON.parse(await orion(...BASE));
      const after = await observationCount();
      await orion(...BASE, '--dry-run');
      expect(await observationCount()).toBe(after);
      expect((await getObservationsByIdsSql([real.id]))[0].superseded_by).toBeNull();
    });

    it.each<[string, Change & { sourced?: boolean }, string]>([
      ['a sourced metric', { metric: 'price_usd', sourced: true }, 'not_manual_metric'],
      ['a flow', { metric: 'flow_usd.fees', extra: ['--period-days', '30'] }, 'flow_not_allowed'],
      ['a flow without --period-days', { metric: 'flow_usd.fees' }, 'flow_not_allowed'],
      ['--period-days on a level', { extra: ['--period-days', '30'] }, 'flow_not_allowed'],
      ['--provisional', { extra: ['--provisional'] }, 'provisional_not_allowed'],
      ['no --at', { drop: '--at' }, 'at_required'],
      ['a bad --at', { at: 'yesterday' }, 'invalid_at'],
      ['a future --at', { at: new Date(Date.parse(AS_OF) + 86_400_000).toISOString() }, 'at_in_future'],
      ['an http citation', { citation: 'http://x.com/a' }, 'citation_not_https'],
      ['no citation', { drop: '--citation' }, 'citation_not_https'],
      ['a blank quote', { quote: '   ' }, 'quote_required'],
      ['no quote', { drop: '--quote' }, 'quote_required'],
    ])('--manual-only refuses %s', async (_n, change, code) => {
      if (change.sourced) {
        // A constant source: the brief's http_json is refused by asset validation for a required metric like price_usd.
        const plain = 'price_usd: { type: level, unit: usd, staleness_days: 3, critical: true }';
        const yaml = MINI_ASSET_YAML.replace(
          plain,
          'price_usd: { type: level, unit: usd, staleness_days: 3, critical: true, source: { type: constant, value: 1, note: test } }',
        );
        expect(yaml).not.toBe(MINI_ASSET_YAML);
        writeFileSync(join(home, 'assets', 'mini.yaml'), yaml);
      }
      const before = await observationCount();
      await expect(orion(...build(change))).rejects.toThrow(expect.objectContaining({ code }));
      expect(await observationCount()).toBe(before);
    });

    it.each(['constructor', '__proto__', 'toString'])('an Object.prototype name (%s) is unknown_metric, with or without --manual-only', async (metric) => {
      const before = await observationCount();
      const args = build({ metric });
      await expect(orion(...args)).rejects.toThrow(expect.objectContaining({ code: 'unknown_metric' }));
      await expect(orion(...args.filter((a) => a !== '--manual-only'))).rejects.toThrow(expect.objectContaining({ code: 'unknown_metric' }));
      expect(await observationCount()).toBe(before);
    });

    it('--manual-only refuses an unregistered or missing asset and accepts a paused one', async () => {
      writeFileSync(join(home, 'assets', 'two.yaml'), MINI_ASSET_YAML.replace('id: mini', 'id: two'));
      const two = build();
      two[2] = 'two';
      await expect(orion(...two)).rejects.toThrow(expect.objectContaining({ code: 'asset_not_registered' }));
      // Also under --dry-run: the registry check runs.
      await expect(orion(...two, '--dry-run')).rejects.toThrow(expect.objectContaining({ code: 'asset_not_registered' }));
      expect(await observationCount()).toBe(0);
      await orion('asset', 'pause', 'mini', '--reason', 't', '--by', 'mike');
      expect(JSON.parse(await orion(...BASE))).toMatchObject({ status: 'confirmed', value: 200000000 });
      await testDb().run("UPDATE asset_registry SET state = 'missing', paused_from = NULL WHERE asset_id = 'mini'");
      const before = await observationCount();
      await expect(orion(...BASE)).rejects.toThrow(expect.objectContaining({ code: 'asset_not_registered' }));
      expect(await observationCount()).toBe(before);
    });

    it('--by blank is refused; without the new flags approved_by stays "user (data set)"', async () => {
      await expect(orion(...build({ by: '  ' }))).rejects.toThrow(expect.objectContaining({ code: 'by_required' }));
      await expect(orion(...build({ by: '' }))).rejects.toThrow(expect.objectContaining({ code: 'by_required' }));
      expect(await observationCount()).toBe(0);
      const o = JSON.parse(await orion('data', 'set', 'mini', 'revenue_run_rate_usd', '5', '--at', '2026-06-20T00:00:00.000Z', '--citation', 'https://x.com/a/status/1', '--json'));
      expect((await getProvenanceByIds(testDb(), [o.id]))[0]).toMatchObject({ locator: { approved_by: 'user (data set)' } });
      // --by without --manual-only sets approved_by as well.
      const b = JSON.parse(await orion('data', 'set', 'mini', 'revenue_run_rate_usd', '6', '--at', '2026-06-21T00:00:00.000Z', '--citation', 'https://x.com/a/status/1', '--by', 'mike', '--json'));
      expect((await getProvenanceByIds(testDb(), [b.id]))[0]).toMatchObject({ locator: { approved_by: 'mike' } });
    });
  });

  it('data confirm works when the asset YAML is gone or invalid: the row keeps its own config hash', async () => {
    const yaml = join(home, 'assets', 'mini.yaml');
    for (const [what, damage] of [['gone', () => rmSync(yaml)], ['invalid', () => writeFileSync(yaml, 'id: mini\nmetrics: [not, a, map]\n')]] as const) {
      writeFileSync(yaml, MINI_ASSET_YAML);
      // A provisional row keeps its own config hash: the confirm copies the row's provenance and never loads the YAML.
      const p = JSON.parse(await orion('data', 'set', 'mini', 'revenue_run_rate_usd', '1200', '--at', what === 'gone' ? '2026-06-20' : '2026-06-22', '--provisional', '--citation', 'https://example.com/post', '--json'));
      const [{ configHash }] = await getProvenanceByIds(testDb(), [p.id]);
      damage();
      const c = JSON.parse(await orion('data', 'confirm', String(p.id), '--json'));
      expect(c, what).toMatchObject({ status: 'confirmed', value: 1200 });
      expect((await getProvenanceByIds(testDb(), [c.id]))[0], what).toMatchObject({ method: 'disclosed', configHash });
    }
  });

  it('guards the inbox when a stored proposal has a shape the schema does not expect', async () => {
    await orion('inbox', 'mini'); // creates the database
    await testDb().run("INSERT INTO proposals (asset_id, persona, agent_run_id, kind, change_json, filed_against_json, rationale, evidence_json, effect_json, status, created_at) VALUES ('mini', 'analyst', NULL, 'config', '{}', '{}', 'r', '[]', '{\"weird\": 1}', 'pending', $1)", [AS_OF]);
    const lines: string[] = [];
    const errors: string[] = [];
    await buildProgram(testCliContext(home, { stdout: (l) => lines.push(l), stderr: (l) => errors.push(l), now: () => new Date(AS_OF) })).parseAsync(['inbox', 'mini'], { from: 'user' });
    expect(lines.join('\n')).toBe('nothing to decide');
    expect(errors.some((l) => /^warning: the inbox could not be built \(.+\); nothing is listed$/s.test(l))).toBe(true);
  });

  async function registryCounts(): Promise<{ rows: number; events: number }> {
    const r = await testDb().one<{ rows: number; events: number }>(
      'SELECT (SELECT count(*)::int FROM asset_registry) AS rows, (SELECT count(*)::int FROM asset_state_events) AS events',
    );
    return r!;
  }

  it('cli: asset registry diff writes nothing', async () => {
    writeFileSync(join(home, 'assets', 'two.yaml'), MINI_ASSET_YAML.replace('id: mini', 'id: two'));
    expect(JSON.parse(await orion('asset', 'registry', 'diff', '--json'))).toEqual({ added: ['mini', 'two'], missing: [], returned: [], configChanged: [] });
    expect(await orion('asset', 'registry', 'diff')).toBe('new (arrive inactive): mini, two');
    expect(await registryCounts()).toEqual({ rows: 0, events: 0 });
    expect(await orion('asset', 'registry')).toBe('the asset registry is empty');
    // Once seeded, the diff is empty and still writes nothing.
    await orion('asset', 'registry', 'seed', '--all', '--reason', 'cutover', '--by', 'mike');
    const counts = await registryCounts();
    expect(await orion('asset', 'registry', 'diff')).toBe('registry matches the YAML');
    expect(await registryCounts()).toEqual(counts);
  });

  it('cli: asset registry reconcile applies the diff; retiring every asset needs --allow-retire (R-c10)', async () => {
    writeFileSync(join(home, 'assets', 'two.yaml'), MINI_ASSET_YAML.replace('id: mini', 'id: two'));
    await orion('asset', 'registry', 'seed', '--all', '--reason', 'cutover', '--by', 'mike');
    // Both YAMLs gone: the reconcile would retire every asset, refused (no writes) without --allow-retire.
    const kept = mkdtempSync(join(tmpdir(), 'orion-cli-kept-'));
    for (const f of ['mini.yaml', 'two.yaml']) {
      copyFileSync(join(home, 'assets', f), join(kept, f));
      rmSync(join(home, 'assets', f));
    }
    const counts = await registryCounts();
    const exit: number[] = [];
    const lines: string[] = [];
    await buildProgram(testCliContext(home, { stdout: (l) => lines.push(l), setExitCode: (c) => exit.push(c) }))
      .parseAsync(['asset', 'registry', 'reconcile', '--json'], { from: 'user' });
    expect(exit).toEqual([1]);
    expect(JSON.parse(lines.join('\n')).error.code).toBe('reconcile_would_retire');
    expect(await registryCounts()).toEqual(counts);
    expect(JSON.parse(await orion('asset', 'registry', 'reconcile', '--allow-retire', '--json'))).toEqual({
      added: [], missing: ['mini', 'two'], returned: [], configChanged: [],
    });
    const rows = JSON.parse(await orion('asset', 'registry', '--json'));
    expect(rows.map((r: { state: string }) => r.state)).toEqual(['missing', 'missing']);
    for (const f of ['mini.yaml', 'two.yaml']) copyFileSync(join(kept, f), join(home, 'assets', f));
    rmSync(kept, { recursive: true, force: true });
    expect(await orion('asset', 'registry', 'reconcile')).toBe('YAML back (return inactive): mini, two');
  });

  it('cli: asset registry seed needs ids or --all, seeds only an empty registry and prints what it activates (I-2)', async () => {
    writeFileSync(join(home, 'assets', 'two.yaml'), MINI_ASSET_YAML.replace('id: mini', 'id: two'));
    const fail = async (...args: string[]): Promise<string> => {
      const exit: number[] = [];
      const lines: string[] = [];
      await buildProgram(testCliContext(home, { stdout: (l) => lines.push(l), setExitCode: (c) => exit.push(c) })).parseAsync(args, { from: 'user' });
      expect(exit).toEqual([1]);
      return JSON.parse(lines.join('\n')).error.code;
    };
    // Neither ids nor --all; both; --reason missing.
    expect(await fail('asset', 'registry', 'seed', '--reason', 'cutover', '--by', 'mike', '--json')).toBe('seed_ids_required');
    expect(await fail('asset', 'registry', 'seed', 'mini', '--all', '--reason', 'cutover', '--by', 'mike', '--json')).toBe('seed_ids_required');
    expect(await fail('asset', 'registry', 'seed', '--all', '--by', 'mike', '--json')).toBe('reason_required');
    expect(await registryCounts()).toEqual({ rows: 0, events: 0 });
    expect(await orion('asset', 'registry', 'seed', 'mini', '--reason', 'cutover from SQLite', '--by', 'mike')).toBe('seeded active: mini');
    // The registry has a row now: a second seed (even of another id) is refused and two stays out.
    expect(await fail('asset', 'registry', 'seed', 'two', '--reason', 'again', '--by', 'mike', '--json')).toBe('registry_not_empty');
    expect(await registryCounts()).toEqual({ rows: 1, events: 1 });
    await testDb().run('TRUNCATE asset_registry, asset_state_events');
    expect(JSON.parse(await orion('asset', 'registry', 'seed', '--all', '--reason', 'cutover from SQLite', '--by', 'mike', '--json'))).toEqual({ seeded: ['mini', 'two'] });
    const rows = JSON.parse(await orion('asset', 'registry', '--json'));
    expect(rows.map((r: { assetId: string; state: string; stateBy: string; stateReason: string }) => [r.assetId, r.state, r.stateBy, r.stateReason])).toEqual([
      ['mini', 'active', 'mike', 'cutover from SQLite'],
      ['two', 'active', 'mike', 'cutover from SQLite'],
    ]);
  });

  it('cli: asset pause, resume and activate change the registry and print it', async () => {
    await orion('asset', 'registry', 'seed', '--all', '--reason', 'cutover', '--by', 'mike');
    await testDb().run("UPDATE asset_registry SET state = 'inactive'"); // as a new asset from a release
    // No schedule.yaml in this home: no slot to name, but the way to refresh now.
    expect(await orion('asset', 'activate', 'mini', '--by', 'mike')).toBe('MINI active (was inactive)\nto refresh now: orion job run-now refresh mini');
    expect(await orion('asset', 'pause', 'mini', '--reason', 'merger rebuild', '--by', 'mike via raymond')).toBe('MINI paused (was active): merger rebuild');
    const listed = await orion('asset', 'registry');
    expect(listed).toMatch(/^mini {2}paused {2}since \d{4}-\d{2}-\d{2} by mike via raymond: merger rebuild {2}last run never$/);
    expect(await orion('asset', 'resume', 'mini', '--by', 'mike')).toBe('MINI active (was paused 0 days): flows backfill from their cursors');
    const err = JSON.parse(await orion('asset', 'resume', 'mini', '--json'));
    expect(err.error).toEqual({ code: 'invalid_state_transition', message: 'mini is active; resume needs paused' });
    // R-c5: an asset paused while inactive resumes to inactive.
    await testDb().run("UPDATE asset_registry SET state = 'inactive'");
    await orion('asset', 'pause', 'mini', '--reason', 'hold', '--by', 'mike');
    expect(await orion('asset', 'resume', 'mini', '--by', 'mike')).toBe('MINI inactive (was paused 0 days): asset activate starts it');
  });

  it('cli: asset activate names the next nightly slot and suggests job run-now (mid-day activation)', async () => {
    copyFileSync(new URL('../../schedule.yaml', import.meta.url), join(home, 'schedule.yaml'));
    await orion('asset', 'registry', 'seed', '--all', '--reason', 'cutover', '--by', 'mike');
    await testDb().run("UPDATE asset_registry SET state = 'inactive'");
    // AS_OF is 2026-06-30T00:00Z: the next nightly slot is 00:45 that day (dev env: the base entry).
    expect(await orion('asset', 'activate', 'mini', '--by', 'mike')).toBe(
      'MINI active (was inactive)\nfirst nightly refresh at 2026-06-30T00:45:00.000Z; to refresh now: orion job run-now refresh mini',
    );
  });
});
