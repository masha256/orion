"""Unit tests for scripts/provision/files/orion-remote (plan 1.5c Task 14).

Run: python3 -m unittest discover -s scripts/provision/test -p 'test_orion_remote.py'

Each test runs orion-remote as a subprocess the way sshd would (SSH_ORIGINAL_COMMAND, a clean environment) with
ORION_REMOTE_TEST=1, which lets a non-root caller point it at a temp HOME, a pretend Unix user and a directory of fake
tools (node, npm, psql, pg_dump, pg_isready, systemctl). Each fake appends what it was called with to calls.jsonl and
answers from behaviour.json. A "marker" fake for sh/bash/id/rm/touch on the PATH proves no caller text reached a shell.
"""

import datetime
import hashlib
import io
import json
import os
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest

sys.dont_write_bytecode = True  # never a __pycache__ beside orion-remote (pack.sh ships scripts/provision/)
HERE = os.path.dirname(os.path.abspath(__file__))
REMOTE = os.path.join(os.path.dirname(HERE), 'files', 'orion-remote')

FAKE = r'''#!{python} -I
import datetime, json, os, sys
STATE = {state!r}
tool = os.path.basename(sys.argv[0])
args = sys.argv[1:]
home = os.environ.get('HOME', '')
cur = os.path.join(home, 'current')
rec = {{
    'tool': tool, 'argv': args, 'cwd': os.getcwd(),
    'current': os.readlink(cur) if os.path.islink(cur) else None,
    'env': dict(os.environ),
}}
inc = os.path.join(home, 'home', 'incoming')
if os.path.isdir(inc):  # what the uploaded-dump directory held while this tool ran (name -> octal mode)
    rec['incoming'] = {{n: oct(os.stat(os.path.join(inc, n)).st_mode & 0o777) for n in sorted(os.listdir(inc))}}
with open(os.path.join(STATE, 'calls.jsonl'), 'a') as f:
    f.write(json.dumps(rec) + '\n')
try:
    with open(os.path.join(STATE, 'behaviour.json')) as f:
        b = json.load(f)
except FileNotFoundError:
    b = {{}}
def out(obj, code=0):
    print(json.dumps(obj))
    sys.exit(code)
def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
running_file = os.path.join(STATE, 'running_tag')
if tool == 'node':
    script, rest = args[0], args[1:]
    tag = script.split('/releases/')[1].split('/')[0] if '/releases/' in script else None
    cmd = ' '.join(rest[:2])
    if cmd == 'daemon drain':
        if b.get('drain') == 'no_daemon':
            out({{'error': {{'code': 'no_daemon', 'message': 'no daemon is running'}}}}, 1)
        if b.get('drain') == 'gone':
            out({{'daemonId': 'd1', 'state': 'gone', 'reason': 'heartbeat x is older than 30 min'}})
        out({{'daemonId': 'd1', 'state': 'drained'}})
    if cmd == 'daemon undrain':
        out({{'cleared': 1}})
    if cmd == 'db status':
        out(b.get('db_status', {{'dbAt': 2, 'codeRequires': 2, 'pending': [], 'state': 'current'}}))
    if cmd == 'db migrate':
        if b.get('migrate_fail'):
            out({{'error': {{'code': 'migration_failed', 'message': 'boom'}}}}, 1)
        out({{'applied': b.get('applied', []), 'status': {{}}}})
    if cmd == 'daemon status':
        running = open(running_file).read().strip() if os.path.exists(running_file) else None
        if b.get('never_up'):
            running = 'orion-1999.01.01.1'
        out({{'env': 'x', 'heartbeat': {{'releaseTag': running, 'beatAt': now(), 'state': 'running'}}}})
    if cmd == 'asset validate':
        out({{'ok': b.get('validate_ok', True)}}, 0 if b.get('validate_ok', True) else 1)
    if rest[:3] == ['asset', 'registry', 'diff']:
        out(b.get('diff', {{'added': [], 'missing': [], 'returned': [], 'configChanged': []}}))
    if rest[:3] == ['asset', 'registry', 'reconcile']:
        out(b.get('diff', {{'added': [], 'missing': [], 'returned': [], 'configChanged': []}}))
    if rest[:2] == ['asset', 'registry']:
        out([])
    if rest[:2] == ['job', 'run-now'] and 'job_states' in b:
        if b.get('run_now_exit'):
            out({{'error': {{'code': 'job_exists', 'message': 'exists'}}}}, b['run_now_exit'])
        out({{'id': 7, 'kind': rest[2], 'status': 'queued', 'requestedBy': 'run-now:raymond'}})
    if rest[:2] == ['job', 'list'] and 'job_states' in b:
        n_file = os.path.join(STATE, 'job_list_calls')
        n = int(open(n_file).read()) if os.path.exists(n_file) else 0
        with open(n_file, 'w') as f:
            f.write(str(n + 1))
        states = b['job_states']
        status = states[min(n, len(states) - 1)]
        out([{{'id': 8, 'kind': 'staging_refresh', 'status': 'done'}},
             {{'id': 7, 'kind': 'staging_refresh', 'status': status, 'result': {{'tables': 10}},
              'lastError': 'pg_restore exit 1: boom' if status == 'failed' else None}}])
    if rest[:2] == ['db', 'query-ro']:
        n = b.get('query_bytes')
        sys.stdout.write('x' * n if n else json.dumps({{'rows': [{{'one': 1}}], 'rowCount': 1}}))
        sys.exit(0)
    out({{'tag': tag, 'argv': rest}}, b.get('node_exit', 0))
if tool == 'npm':
    sys.exit(b.get('npm_exit', 0))
if tool == 'systemctl':
    if 'is-active' in args:
        state = b.get('unit_state', 'active')
        print(state)
        sys.exit(0 if state == 'active' else 3)
    if 'restart' in args and os.path.islink(cur):
        with open(running_file, 'w') as f:
            f.write(os.path.basename(os.readlink(cur)))
    sys.exit(0)
if tool == 'pg_dump':
    path = args[args.index('-f') + 1]
    with open(path, 'wb') as f:
        f.write(b'PGDMP')
    sys.exit(b.get('pg_dump_exit', 0))
if tool == 'psql':
    n = b.get('psql_bytes')
    sys.stdout.write('x' * n if n else ' ?column? \n----------\n        1\n(1 row)\n')
    sys.exit(0)
if tool == 'pg_isready':
    sys.exit(0)
sys.exit(0)
'''

MARKER = '#!/bin/sh\necho evaluated >"{marker}"\n'

TAG = 'orion-2026.11.02.1'
TAG2 = 'orion-2026.11.03.1'


def tarball(tag, extra=None, top=None):
    """A release tarball as pack.sh lays it out (top dir <tag>/), as bytes."""
    buf = io.BytesIO()
    top = tag if top is None else top
    files = {
        'RELEASE': json.dumps({'tag': tag, 'commit': 'c' * 40, 'schema': 2, 'built_at': '2026-11-02T10:00:00Z', 'node': 'v26.7.0'}),
        'dist/cli/index.js': 'console.log(1);\n',
        'package.json': '{}\n',
        'package-lock.json': '{}\n',
    }
    files.update(extra or {})
    with tarfile.open(fileobj=buf, mode='w:gz') as t:
        for rel, text in sorted(files.items()):
            data = text.encode()
            info = tarfile.TarInfo(f'{top}/{rel}')
            info.size = len(data)
            info.mtime = 1_700_000_000
            t.addfile(info, io.BytesIO(data))
    return buf.getvalue()


class RemoteCase(unittest.TestCase):
    user = 'orion-prod'

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='orion-remote-test-')
        self.home = os.path.join(self.tmp, 'home')
        self.bin = os.path.join(self.tmp, 'bin')
        self.state = os.path.join(self.tmp, 'state')
        self.decoys = os.path.join(self.tmp, 'decoys')
        self.marker = os.path.join(self.tmp, 'PWNED')
        for d in (self.home, self.bin, self.state, self.decoys, os.path.join(self.home, 'home'), os.path.join(self.home, 'shared')):
            os.makedirs(d)
        with open(os.path.join(self.home, 'shared', '.env'), 'w') as f:
            f.write('SLACK_WEBHOOK_URL=https://hooks.example.test/SECRET-TOKEN\n')
        fake = FAKE.format(python=sys.executable, state=self.state)
        for tool in ('node', 'npm', 'psql', 'pg_dump', 'pg_isready', 'systemctl'):
            path = os.path.join(self.bin, tool)
            with open(path, 'w') as f:
                f.write(fake)
            os.chmod(path, 0o755)
        for c in ('sh', 'bash', 'id', 'rm', 'touch'):
            path = os.path.join(self.decoys, c)
            with open(path, 'w') as f:
                f.write(MARKER.format(marker=self.marker))
            os.chmod(path, 0o755)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    # -- helpers ------------------------------------------------------------------------------------------------------

    def behave(self, **b):
        with open(os.path.join(self.state, 'behaviour.json'), 'w') as f:
            json.dump(b, f)

    def release(self, tag, current=False, installed=True):
        root = os.path.join(self.home, 'releases', tag)
        os.makedirs(os.path.join(root, 'dist', 'cli'), exist_ok=True)
        with open(os.path.join(root, 'RELEASE'), 'w') as f:
            json.dump({'tag': tag, 'commit': 'c' * 40, 'schema': 2, 'built_at': '2026-11-02T10:00:00Z'}, f)
        if installed:
            with open(os.path.join(root, '.installed'), 'w') as f:
                json.dump({'tag': tag, 'sha256': 'a' * 64, 'installed_at': '2026-11-02T10:00:00Z'}, f)
        if current:
            link = os.path.join(self.home, 'current')
            if os.path.lexists(link):
                os.unlink(link)
            os.symlink(f'releases/{tag}', link)
            with open(os.path.join(self.state, 'running_tag'), 'w') as f:
                f.write(tag)
        return root

    def remote(self, command, stdin=b'', user=None, extra_env=None):
        env = {
            'ORION_REMOTE_TEST': '1',
            'ORION_REMOTE_TEST_USER': user or self.user,
            'ORION_REMOTE_TEST_BIN': self.bin,
            'ORION_REMOTE_TEST_POLL': '0.05',
            'ORION_REMOTE_TEST_HEARTBEAT_TIMEOUT': '1',
            'HOME': self.home,
            'PATH': f'{self.decoys}:/usr/bin:/bin',
            'SSH_CLIENT': '192.168.0.201 50000 22',
        }
        if command is not None:
            env['SSH_ORIGINAL_COMMAND'] = command
        env.update(extra_env or {})
        r = subprocess.run([sys.executable, '-I', REMOTE], input=stdin, env=env, capture_output=True, timeout=60)
        return r.returncode, r.stdout.decode(), r.stderr.decode()

    def calls(self, tool=None):
        path = os.path.join(self.state, 'calls.jsonl')
        if not os.path.exists(path):
            return []
        with open(path) as f:
            rows = [json.loads(line) for line in f]
        return [r for r in rows if tool is None or r['tool'] == tool]

    def node_argv(self):
        """The Orion argv of every node call (the script path dropped)."""
        return [c['argv'][1:] for c in self.calls('node')]

    def log_lines(self):
        path = os.path.join(self.home, 'remote.log')
        with open(path) as f:
            return f.read().splitlines()

    def deploys(self):
        path = os.path.join(self.home, 'deploys.log')
        if not os.path.exists(path):
            return []
        with open(path) as f:
            return f.read().splitlines()

    def current(self):
        return os.readlink(os.path.join(self.home, 'current'))

    def install(self, tag, data, sha=None):
        return self.remote(f'install {tag} {sha or hashlib.sha256(data).hexdigest()}', stdin=data)


class InjectionTests(RemoteCase):
    def test_injection_attempts_are_literal_or_refused(self):
        self.release(TAG, current=True)
        # Quoted text is one literal argv element: nothing expanded.
        rc, _out, _err = self.remote("ack 7 '$(id)'")
        self.assertEqual(rc, 0)
        self.assertEqual(self.node_argv()[-1], ['data', 'ack', '7', '--note', '$(id)', '--json'])
        rc, _out, _err = self.remote('resolve 8 "`id` and $HOME; rm -rf ~"')
        self.assertEqual(rc, 0)
        self.assertEqual(self.node_argv()[-1], ['data', 'resolve', '8', '--note', '`id` and $HOME; rm -rf ~', '--json'])
        # A newline inside quotes stays inside the one note.
        rc, _out, _err = self.remote('approve 7 "two\nlines"')
        self.assertEqual(rc, 0)
        self.assertEqual(self.node_argv()[-1], ['proposals', 'approve', '7', '--note', 'two\nlines', '--json'])
        n = len(self.calls())
        refused = [
            'status; rm -rf ~',
            'status && touch x',
            'status | id',
            'status >/tmp/x',
            '$(id)',
            '`id`',
            "ack 7 'unclosed",
            'ack 7 "unclosed',
            'status\nid',
            'status\\\nid',
            'install x',
            f'install {TAG}',
            'ack 7',
            'ack 1e3 note',
            'ack -7 note',
            'ack 7 note extra',
            'ack 7 --json',
            'status --bogus',
            'logs 5000',
            '*',
            '',
        ]
        for cmd in refused:
            rc, _out, err = self.remote(cmd)
            self.assertEqual(rc, 64, f'{cmd!r}: {err}')
            self.assertTrue(err.startswith('orion-remote: '), f'{cmd!r}: {err}')
        self.assertEqual(len(self.calls()), n, 'a refused command ran something')
        rc, _out, err = self.remote(None)  # no SSH_ORIGINAL_COMMAND at all (an interactive login)
        self.assertEqual(rc, 64)
        rc, _out, err = self.remote('bogus')
        self.assertEqual(rc, 64)
        self.assertIn("orion-remote: 'bogus' is not an allowed verb", err)
        rc, _out, err = self.remote('ack 7')
        self.assertIn('note required', err)
        # sql-ro on stage (orion_stage_ro, RET-41) keeps every refusal: a second statement never runs.
        rc, _out, err = self.remote("sql-ro 'select 1; select 2'", user='orion-stage')
        self.assertEqual(rc, 64)
        self.assertIn('sql-ro runs exactly one statement', err)
        self.assertEqual(self.calls('psql'), [])
        self.assertFalse(os.path.exists(self.marker), 'caller text reached a shell')

        # remote.log: one line per call, no argument text, no control characters.
        lines = self.log_lines()
        self.assertEqual(len(lines), 3 + len(refused) + 4)
        text = '\n'.join(lines)
        for leak in ('$(id)', '`id`', 'rm -rf', 'two', 'lines', 'select 1', 'unclosed', 'bogus', '/tmp/x', 'extra'):
            self.assertNotIn(leak, text)
        for line in lines:
            parts = line.split(' ')
            self.assertRegex(parts[0], r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$')
            self.assertIn(parts[1], ('orion-prod', 'orion-stage'))
            self.assertRegex(' '.join(parts[2:]), r'^\S+ \d+ (ok|refused|exit \d+)$')
            self.assertTrue(all(ord(ch) >= 32 for ch in line))
        self.assertEqual(lines[0].split(' ')[2:], ['ack', '3', 'ok'])
        self.assertEqual(lines[-1].split(' ')[2:], ['sql-ro', '2', 'refused'])

    def test_unknown_unix_user_exits_64(self):
        rc, _out, err = self.remote('status', user='hermes')
        self.assertEqual(rc, 64)
        self.assertIn('not an Orion user', err)
        self.assertEqual(self.calls(), [])

    def test_child_env_is_clean_and_env_file_never_read(self):
        self.release(TAG, current=True)
        rc, out, _err = self.remote('status --json', extra_env={'SECRET_FROM_CALLER': 'x', 'NODE_OPTIONS': '--require /tmp/evil.js'})
        self.assertEqual(rc, 0)
        self.assertNotIn('SECRET-TOKEN', out)
        call = self.calls('node')[-1]
        env = call['env']
        self.assertEqual(env['ORION_ENV'], 'prod')
        self.assertEqual(env['ORION_HOME'], os.path.join(self.home, 'home'))
        self.assertEqual(env['ORION_ENV_FILE'], os.path.join(self.home, 'shared', '.env'))
        self.assertEqual(env['PATH'], '/usr/bin:/bin')
        self.assertEqual(env['HOME'], self.home)
        self.assertEqual(env['XDG_RUNTIME_DIR'], f'/run/user/{os.getuid()}')
        self.assertNotIn('SECRET_FROM_CALLER', env)
        self.assertNotIn('NODE_OPTIONS', env)
        self.assertNotIn('SSH_ORIGINAL_COMMAND', env)
        self.assertEqual(call['argv'][0], os.path.join(self.home, 'current', 'dist', 'cli', 'index.js'))
        self.assertEqual(call['argv'][1:], ['daemon', 'status', '--json'])


class InstallTests(RemoteCase):
    def test_install_verifies_sha_and_caps_size(self):
        data = tarball(TAG)
        # A wrong sha256: nothing is unpacked, the upload is not kept.
        rc, _out, err = self.install(TAG, data, sha='0' * 64)
        self.assertEqual(rc, 1)
        self.assertIn('sha256 mismatch', err)
        self.assertFalse(os.path.exists(os.path.join(self.home, 'releases', TAG)))
        self.assertEqual(os.listdir(os.path.join(self.home, 'incoming')), [])
        # Over the cap: refused while reading, nothing kept.
        big = data + b'\0' * 2048
        rc, _out, err = self.remote(f'install {TAG} {hashlib.sha256(big).hexdigest()}', stdin=big,
                                    extra_env={'ORION_REMOTE_TEST_MAX_BYTES': str(len(data) + 1024)})
        self.assertEqual(rc, 1)
        self.assertIn('larger than', err)
        self.assertEqual(os.listdir(os.path.join(self.home, 'incoming')), [])
        self.assertEqual(self.calls(), [])
        # A bad sha256 or tag is a usage error.
        for cmd in (f'install {TAG} xyz', f'install orion-2026.11.02 {"a" * 64}', f'install ../x {"a" * 64}'):
            self.assertEqual(self.remote(cmd, stdin=data)[0], 64, cmd)
        # A tarball whose top directory is not the tag, or that escapes it, is refused.
        for bad in (tarball(TAG, top='other'), tarball(TAG, extra={'../../evil': 'x'})):
            rc, _out, err = self.install(TAG, bad)
            self.assertEqual(rc, 1, err)
            self.assertFalse(os.path.exists(os.path.join(self.home, 'releases', TAG)))
        self.assertFalse(os.path.exists(os.path.join(self.tmp, 'evil')))
        # The real thing: unpacked, npm ci, the three checks, one JSON object.
        self.release(TAG2)  # an older current, so prune has something to protect
        rc, out, err = self.install(TAG, data)
        self.assertEqual(rc, 0, err)
        result = json.loads(out)
        self.assertEqual(sorted(result), ['db', 'registry', 'release', 'sha256', 'tag', 'validate'])
        self.assertEqual(result['tag'], TAG)
        self.assertEqual(result['release']['tag'], TAG)
        self.assertEqual(result['validate'], {'ok': True})
        self.assertEqual(result['db']['state'], 'current')
        root = os.path.join(self.home, 'releases', TAG)
        self.assertTrue(os.path.isfile(os.path.join(root, 'dist', 'cli', 'index.js')))
        npm = self.calls('npm')
        self.assertEqual(len(npm), 1)
        self.assertEqual(npm[0]['argv'], ['ci', '--omit=dev', '--ignore-scripts'])
        self.assertEqual(npm[0]['cwd'], root)
        self.assertEqual(self.node_argv(), [['asset', 'validate', '--json'], ['db', 'status', '--json'], ['asset', 'registry', 'diff', '--json']])
        self.assertTrue(all(c['argv'][0] == os.path.join(root, 'dist', 'cli', 'index.js') for c in self.calls('node')))
        self.assertEqual(os.listdir(os.path.join(self.home, 'incoming')), [])
        # I-5: the marker is written last, with the sha256 that was checked
        with open(os.path.join(root, '.installed')) as f:
            marker = json.load(f)
        self.assertEqual(marker['tag'], TAG)
        self.assertEqual(marker['sha256'], hashlib.sha256(data).hexdigest())
        self.assertEqual(result.get('sha256'), hashlib.sha256(data).hexdigest())

    def test_install_replaces_a_half_installed_release(self):
        root = self.release(TAG, installed=False)  # an install killed before its marker
        with open(os.path.join(root, 'stale-file'), 'w') as f:
            f.write('x')
        rc, out, err = self.install(TAG, tarball(TAG))
        self.assertEqual(rc, 0, err)
        self.assertIn('half-installed', err)
        self.assertFalse(os.path.exists(os.path.join(root, 'stale-file')))
        self.assertTrue(os.path.isfile(os.path.join(root, '.installed')))

    def test_install_refuses_existing_release(self):
        self.release(TAG)
        data = tarball(TAG)
        rc, _out, err = self.install(TAG, data)
        self.assertEqual(rc, 1)
        self.assertIn('already installed', err)
        self.assertEqual(self.calls(), [])

    def test_install_failed_checks_remove_the_release(self):
        self.behave(npm_exit=1)
        rc, _out, err = self.install(TAG, tarball(TAG))
        self.assertEqual(rc, 1)
        self.assertIn('npm ci', err)
        self.assertFalse(os.path.exists(os.path.join(self.home, 'releases', TAG)))
        self.behave(validate_ok=False)
        rc, out, _err = self.install(TAG, tarball(TAG))
        self.assertEqual(rc, 1)
        self.assertEqual(json.loads(out)['validate'], {'ok': False})
        self.assertFalse(os.path.exists(os.path.join(self.home, 'releases', TAG)))

    def test_install_registry_diff_of_a_schema_behind_does_not_fail(self):
        # I-6: a release that brings a migration: db status says behind, and the diff still answers (no schema check)
        self.behave(db_status={'dbAt': 2, 'codeRequires': 3, 'pending': [{'id': 3, 'name': 'x', 'breaking': False}], 'state': 'behind'},
                    diff={'added': [], 'missing': [], 'returned': [], 'configChanged': [], 'schemaPending': [3]})
        rc, out, err = self.install(TAG, tarball(TAG))
        self.assertEqual(rc, 0, err)
        self.assertEqual(json.loads(out)['registry']['schemaPending'], [3])

    def test_install_prunes_beyond_five_never_current_or_its_predecessor(self):
        tags = [f'orion-2026.10.{d:02d}.1' for d in range(1, 9)]
        for t in tags:
            self.release(t)
        self.release(tags[0], current=True)  # the oldest is current
        with open(os.path.join(self.home, 'deploys.log'), 'w') as f:
            f.write(f'2026-10-01T00:00:00Z switch {tags[1]} -> {tags[0]} migrations=none\n')
        rc, _out, err = self.install(TAG, tarball(TAG))
        self.assertEqual(rc, 0, err)
        left = sorted(os.listdir(os.path.join(self.home, 'releases')))
        self.assertEqual(left, sorted([tags[0], tags[1]] + tags[4:] + [TAG]))


class SwitchTests(RemoteCase):
    def setUp(self):
        super().setUp()
        self.release(TAG, current=True)
        self.release(TAG2)

    def tools(self):
        return [(c['tool'], c['argv'][1:3] if c['tool'] == 'node' else c['argv'][:2], c['current']) for c in self.calls()]

    def test_switch_order(self):
        self.behave(applied=[3])
        rc, out, err = self.remote(f'switch {TAG2}')
        self.assertEqual(rc, 0, err)
        old, new = f'releases/{TAG}', f'releases/{TAG2}'
        seq = self.tools()
        self.assertEqual(seq[:7], [
            ('systemctl', ['--user', 'is-active'], old),  # I-4: a dead unit is not drained
            ('node', ['daemon', 'drain'], old),
            ('node', ['db', 'status'], old),
            ('systemctl', ['--user', 'stop'], old),  # M-10: the old daemon is stopped before migrate
            ('node', ['db', 'migrate'], old),
            ('systemctl', ['--user', 'restart'], new),  # the symlink was swapped before the restart
            ('node', ['daemon', 'status'], new),
        ])
        calls = self.calls('node')
        self.assertEqual(calls[0]['argv'][0], os.path.join(self.home, 'current', 'dist', 'cli', 'index.js'))  # drain: current
        self.assertEqual(calls[0]['argv'][1:], ['daemon', 'drain', '--wait', '30m', '--json'])
        new_cli = os.path.join(self.home, 'releases', TAG2, 'dist', 'cli', 'index.js')
        self.assertEqual(calls[1]['argv'][0], new_cli)  # db status and migrate: the new release
        self.assertEqual(calls[2]['argv'], [new_cli, 'db', 'migrate', '--json'])
        self.assertEqual([c['argv'] for c in self.calls('systemctl')],
                         [['--user', 'is-active', 'orion-daemon'], ['--user', 'stop', 'orion-daemon'], ['--user', 'restart', 'orion-daemon']])
        self.assertEqual(self.current(), new)
        self.assertFalse(os.path.lexists(os.path.join(self.home, 'current.tmp')))
        log = self.deploys()
        self.assertEqual(len(log), 1)
        self.assertRegex(log[0], rf'^\d{{4}}-\d{{2}}-\d{{2}}T\d{{2}}:\d{{2}}:\d{{2}}Z switch {TAG} -> {TAG2} migrations=3 breaking=0$')
        result = json.loads(out)
        self.assertEqual(result['from'], TAG)
        self.assertEqual(result['to'], TAG2)
        self.assertEqual(result['migrations'], [3])
        self.assertIn('registry', result)
        self.assertIn('next', result)
        self.assertEqual(self.calls('pg_dump'), [])

    def test_switch_migrate_failure_undrains_and_keeps_current(self):
        self.behave(migrate_fail=True)
        rc, _out, err = self.remote(f'switch {TAG2}')
        self.assertEqual(rc, 1)
        self.assertIn('db migrate', err)
        self.assertEqual(self.current(), f'releases/{TAG}')
        self.assertEqual(self.node_argv()[-1], ['daemon', 'undrain', '--json'])
        self.assertEqual(self.calls('node')[-1]['argv'][0], os.path.join(self.home, 'current', 'dist', 'cli', 'index.js'))
        # M-10: the old daemon was stopped for the migration, so it is started again on the old release
        self.assertEqual([c['argv'][1] for c in self.calls('systemctl')], ['is-active', 'stop', 'start'])
        self.assertEqual(self.calls('systemctl')[-1]['current'], f'releases/{TAG}')
        self.assertEqual(self.deploys(), [])
        self.assertFalse(os.path.exists(os.path.join(self.home, '.deploy-pending')))

    def test_switch_refuses_breaking_without_flag(self):
        self.behave(db_status={'dbAt': 2, 'codeRequires': 3, 'pending': [{'id': 3, 'name': 'drop_x', 'breaking': True}], 'state': 'behind'})
        rc, _out, err = self.remote(f'switch {TAG2}')
        self.assertEqual(rc, 1)
        self.assertIn('--breaking', err)
        self.assertEqual([a[:2] for a in self.node_argv()], [['daemon', 'drain'], ['db', 'status'], ['daemon', 'undrain']])
        self.assertEqual(self.current(), f'releases/{TAG}')
        self.assertEqual(self.calls('pg_dump'), [])

    def test_switch_breaking_dumps_first(self):
        self.behave(db_status={'dbAt': 2, 'codeRequires': 3, 'pending': [{'id': 3, 'name': 'drop_x', 'breaking': True}], 'state': 'behind'}, applied=[3])
        rc, _out, err = self.remote(f'switch {TAG2} --breaking')
        self.assertEqual(rc, 0, err)
        order = [c['tool'] + (':' + ' '.join(c['argv'][1:3]) if c['tool'] == 'node' else '') for c in self.calls()]
        self.assertEqual(order[:6], ['systemctl', 'node:daemon drain', 'node:db status', 'pg_dump', 'systemctl', 'node:db migrate'])
        dump = self.calls('pg_dump')[0]['argv']
        self.assertEqual(dump[:5], ['-Fc', '-U', 'orion_prod', '-d', 'orion_prod'])
        path = dump[dump.index('-f') + 1]
        self.assertTrue(path.startswith(os.path.join(self.home, 'shared', 'predeploy', f'{TAG2}-')))
        self.assertTrue(os.path.isfile(path))
        self.assertEqual(self.node_argv()[2], ['db', 'migrate', '--breaking', '--json'])
        # I-5: the switch line records breaking=1 and the dump, and rollback refuses to cross it
        self.assertRegex(self.deploys()[-1], rf'switch {TAG} -> {TAG2} migrations=3 breaking=1 dump=' + os.path.basename(path).replace('.', r'\.') + '$')
        n = len(self.calls())
        rc, _out, err = self.remote('rollback')
        self.assertEqual(rc, 1)
        self.assertIn('breaking', err)
        self.assertIn(path, err)
        self.assertEqual(self.current(), f'releases/{TAG2}')
        self.assertEqual(len(self.calls()), n)

    def test_switch_heartbeat_timeout_exits_1_with_rollback_hint(self):
        self.behave(never_up=True)
        rc, _out, err = self.remote(f'switch {TAG2}')
        self.assertEqual(rc, 1)
        self.assertIn('orion-remote rollback', err)
        self.assertEqual(self.current(), f'releases/{TAG2}')  # repointed: rollback needs the log line
        self.assertEqual(len(self.deploys()), 1)

    def test_switch_first_deploy_and_bad_targets(self):
        self.assertEqual(self.remote(f'switch {TAG}')[0], 1)  # already current
        self.assertEqual(self.remote('switch orion-2026.12.01.1')[0], 1)  # not installed
        self.assertEqual(self.remote(f'switch {TAG2} --force')[0], 64)
        self.assertEqual(self.calls(), [])
        # No current yet (the first deploy): no drain, still migrate/restart/poll.
        os.unlink(os.path.join(self.home, 'current'))
        self.behave(drain='no_daemon')
        rc, out, err = self.remote(f'switch {TAG2}')
        self.assertEqual(rc, 0, err)
        self.assertEqual(json.loads(out)['from'], None)
        self.assertRegex(self.deploys()[0], rf'switch none -> {TAG2} migrations=none breaking=0$')

    def test_switch_refuses_a_release_without_the_installed_marker(self):
        self.release('orion-2026.11.04.1', installed=False)  # half-installed (I-5): killed before install finished
        rc, _out, err = self.remote('switch orion-2026.11.04.1')
        self.assertEqual(rc, 1)
        self.assertIn('not completely installed', err)
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.current(), f'releases/{TAG}')

    def test_switch_skips_the_drain_of_a_dead_unit_and_stops_it(self):
        self.behave(unit_state='activating')  # a crash loop (I-4)
        rc, _out, err = self.remote(f'switch {TAG2}')
        self.assertEqual(rc, 0, err)
        self.assertNotIn(['daemon', 'drain'], [a[:2] for a in self.node_argv()])
        self.assertIn('drain skipped', err)
        self.assertEqual([c['argv'][1] for c in self.calls('systemctl')][:2], ['is-active', 'stop'])
        self.assertTrue(any('drain skipped' in line for line in self.deploys()))
        self.assertEqual(self.current(), f'releases/{TAG2}')

    def test_switch_treats_a_stale_heartbeat_as_gone(self):
        self.behave(drain='gone')
        rc, _out, err = self.remote(f'switch {TAG2}')
        self.assertEqual(rc, 0, err)
        self.assertIn('drain skipped', err)
        self.assertNotIn(['daemon', 'undrain'], [a[:2] for a in self.node_argv()])
        self.assertEqual(self.current(), f'releases/{TAG2}')


class RollbackTests(RemoteCase):
    def test_rollback_targets_previous_release(self):
        self.release(TAG, current=True)
        self.release(TAG2)
        rc, _out, err = self.remote(f'switch {TAG2}')
        self.assertEqual(rc, 0, err)
        n = len(self.calls())
        rc, out, err = self.remote('rollback')
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.current(), f'releases/{TAG}')
        seq = [c['tool'] + ':' + ' '.join(c['argv'][1:3] if c['tool'] == 'node' else c['argv'][1:2]) for c in self.calls()[n:]]
        self.assertEqual(seq[:4], ['systemctl:is-active', 'node:daemon drain', 'systemctl:restart', 'node:daemon status'])
        self.assertNotIn('node:db migrate', seq)
        log = self.deploys()
        self.assertEqual(len(log), 2)
        self.assertRegex(log[1], rf'^\S+ rollback {TAG2} -> {TAG}$')
        self.assertEqual(json.loads(out)['to'], TAG)
        # Nothing to roll back to: refused.
        self.assertEqual(self.remote('rollback extra')[0], 64)

    def test_rollback_without_a_switch_is_refused(self):
        self.release(TAG, current=True)
        rc, _out, err = self.remote('rollback')
        self.assertEqual(rc, 1)
        self.assertIn('no switch', err)
        self.assertEqual(self.calls(), [])

    def test_rollback_refuses_a_target_without_the_installed_marker(self):
        self.release(TAG, current=True)
        self.release(TAG2, installed=False)
        with open(os.path.join(self.home, 'deploys.log'), 'w') as f:
            f.write(f'2026-11-03T00:00:00Z switch {TAG2} -> {TAG} migrations=none breaking=0\n')
        rc, _out, err = self.remote('rollback')
        self.assertEqual(rc, 1)
        self.assertIn('not completely installed', err)
        self.assertEqual(self.calls(), [])


class VerbTests(RemoteCase):
    def setUp(self):
        super().setUp()
        self.release(TAG, current=True)

    def last(self, cmd, user=None):
        rc, out, err = self.remote(cmd, user=user)
        self.assertEqual(rc, 0, f'{cmd}: {err}')
        return self.node_argv()[-1]

    def test_registry_verbs_compose_by(self):
        self.assertEqual(self.last("asset pause aero --reason 'merger' --for mike"),
                         ['asset', 'pause', 'aero', '--reason', 'merger', '--by', 'mike via raymond'])
        self.assertEqual(self.last('asset resume aero'), ['asset', 'resume', 'aero', '--by', 'raymond'])
        self.assertEqual(self.last('asset activate new-coin --for mike'), ['asset', 'activate', 'new-coin', '--by', 'mike via raymond'])
        self.assertEqual(self.last('asset registry'), ['asset', 'registry', '--json'])
        self.assertEqual(self.last('asset registry diff'), ['asset', 'registry', 'diff', '--json'])
        n = len(self.calls())
        for cmd in ('asset pause aero', 'asset pause --reason x', 'asset pause AERO --reason x', 'asset activate', 'asset resume',
                    "asset pause aero --reason 'x' --for 'mike; id'", 'asset pause aero --reason x --by mike', 'asset seed --all',
                    'asset pause aero --reason --for', 'asset resume aero --reason x'):
            self.assertEqual(self.remote(cmd)[0], 64, cmd)
        self.assertEqual(len(self.calls()), n)

    def test_decision_verbs(self):
        self.assertEqual(self.last('confirm 12'), ['data', 'confirm', '12', '--json'])
        self.assertEqual(self.last('reject 12'), ['data', 'reject', '12', '--json'])
        self.assertEqual(self.last('approve 5'), ['proposals', 'approve', '5', '--json'])
        self.assertEqual(self.last("approve 5 'looks right'"), ['proposals', 'approve', '5', '--note', 'looks right', '--json'])
        self.assertEqual(self.last("decline 5 'not sourced'"), ['proposals', 'reject', '5', '--note', 'not sourced', '--json'])
        self.assertEqual(self.last("ack 9 'known'"), ['data', 'ack', '9', '--note', 'known', '--json'])
        self.assertEqual(self.last("resolve 9 'fixed'"), ['data', 'resolve', '9', '--note', 'fixed', '--json'])
        for cmd in ('decline 5', "decline 5 ''", 'confirm', 'confirm 1234567890123', 'confirm 1 2', "ack 9 '--json'"):
            rc, _out, err = self.remote(cmd)
            self.assertEqual(rc, 64, cmd)
        self.assertIn('note required', self.remote('decline 5')[2])

    def test_read_only_verbs(self):
        cases = {
            'status --json': ['daemon', 'status', '--json'],
            'jobs': ['job', 'list', '--json'],
            'jobs --since 2026-11-01T00:00:00Z': ['job', 'list', '--json', '--since', '2026-11-01T00:00:00Z'],
            'report yield': ['report', 'yield', '--json'],
            'report yield aero --day 2026-11-01': ['report', 'yield', 'aero', '--day', '2026-11-01', '--json'],
            'data anomalies': ['data', 'anomalies', '--json'],
            'data anomalies aero --all': ['data', 'anomalies', 'aero', '--all', '--json'],
            'data sources aero': ['data', 'sources', 'aero', '--json'],
            'data show aero': ['data', 'show', 'aero', '--json'],
            'data show aero price_usd': ['data', 'show', 'aero', 'price_usd', '--json'],
            'proposals list': ['proposals', 'list', '--json'],
            'proposals list aero --all': ['proposals', 'list', 'aero', '--all', '--json'],
            'agent runs list': ['agent', 'runs', 'list', '--json'],
            'agent runs list aero': ['agent', 'runs', 'list', 'aero', '--json'],
            'inbox aero': ['inbox', 'aero', '--json'],
            'job run-now refresh aero': ['job', 'run-now', 'refresh', 'aero', '--by', 'raymond', '--json'],
            'job run-now levels': ['job', 'run-now', 'levels', '--by', 'raymond', '--json'],
            'job run-now nightly_report --slot 2026-11-03T00:45:00Z': ['job', 'run-now', 'nightly_report', '--slot', '2026-11-03T00:45:00Z', '--by', 'raymond', '--json'],
        }
        for cmd, argv in cases.items():
            self.assertEqual(self.last(cmd), argv, cmd)
        n = len(self.calls())
        for cmd in ('data set aero price_usd 1', 'data fetch aero', 'data show', 'inbox', 'report growth aero', 'jobs --since yesterday',
                    'job run-now bogus', 'job run-now staging_refresh x;y', 'job list', 'agent run aero', 'proposals show 1',
                    'report yield aero --day 2026-1-1', 'db migrate', 'daemon drain'):
            self.assertEqual(self.remote(cmd)[0], 64, cmd)
        self.assertEqual(len(self.calls()), n)

    def test_status_text_has_the_env_header(self):
        rc, out, _err = self.remote('status')
        self.assertEqual(rc, 0)
        lines = out.splitlines()
        self.assertEqual(lines[0], 'env: prod')
        self.assertTrue(lines[1].startswith('host: '))
        self.assertEqual(lines[2], f'current: releases/{TAG}')
        self.assertEqual(lines[3], 'postgres: accepting connections')
        self.assertEqual(self.node_argv()[-1], ['daemon', 'status'])
        # No release yet: the header, and no daemon call.
        os.unlink(os.path.join(self.home, 'current'))
        n = len(self.calls('node'))
        rc, out, _err = self.remote('status')
        self.assertEqual(rc, 0)
        self.assertIn('current: none', out)
        self.assertEqual(len(self.calls('node')), n)

    def test_logs_and_dev_queue_tail_files(self):
        log = os.path.join(self.home, 'home', 'daemon.log')
        with open(log, 'w') as f:
            f.write(''.join(f'line {i}\n' for i in range(3000)))
        rc, out, _err = self.remote('logs')
        self.assertEqual(rc, 0)
        self.assertEqual(out.splitlines(), [f'line {i}' for i in range(2800, 3000)])
        rc, out, _err = self.remote('logs 2000')
        self.assertEqual(len(out.splitlines()), 2000)
        self.assertEqual(self.remote('logs 2001')[0], 64)
        self.assertEqual(self.remote('logs 0')[0], 64)
        os.makedirs(os.path.join(self.home, 'home', 'disclosure'))
        with open(os.path.join(self.home, 'home', 'disclosure', 'dev-queue.md'), 'w') as f:
            f.write('# queue\n- a\n- b\n')
        rc, out, _err = self.remote('dev-queue 2')
        self.assertEqual((rc, out), (0, '- a\n- b\n'))
        self.assertEqual(self.calls('node'), [])

    def test_sql_ro_on_stage_signs_in_as_orion_stage_ro(self):
        # RET-41: stage has its own read-only role, so the R39-style pre-checks run over the deploy key on both envs.
        rc, out, err = self.remote("sql-ro 'select 1'", user='orion-stage')
        self.assertEqual(rc, 0, err)
        self.assertEqual(json.loads(out)['rowCount'], 1)
        self.assertEqual(self.node_argv()[-1], ['db', 'query-ro', '--role', 'orion_stage_ro', '--json', '--', 'select 1'])
        self.assertEqual(self.calls('psql'), [])
        n = len(self.calls())
        for q in ("'select 1; select 2'", "'\\! id'", "'select 1;'", "'select 1' 'select 2'", ''):
            rc, _out, err = self.remote(f'sql-ro {q}'.strip(), user='orion-stage')
            self.assertEqual(rc, 64, q)
        self.assertEqual(len(self.calls()), n, 'a refused query ran something')

    def test_sql_ro_role_is_the_callers_env_never_the_other(self):
        for user, role in (('orion-prod', 'orion_prod_ro'), ('orion-stage', 'orion_stage_ro')):
            self.assertEqual(self.remote("sql-ro 'select 1'", user=user)[0], 0, user)
            self.assertEqual(self.node_argv()[-1][3], role, user)

    def test_sql_ro_prod_only_and_capped(self):
        rc, out, _err = self.remote("sql-ro 'select 1'")
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(out)['rowCount'], 1)
        self.assertEqual(self.node_argv()[-1], ['db', 'query-ro', '--role', 'orion_prod_ro', '--json', '--', 'select 1'])
        self.behave(query_bytes=1024 * 1024 + 500)
        rc, out, err = self.remote("sql-ro 'select repeat(1)'")
        self.assertEqual(len(out.encode()), 1024 * 1024)
        self.assertIn('truncated at 1 MB', err)
        self.assertEqual(self.remote('sql-ro')[0], 64)
        self.assertEqual(self.remote("sql-ro 'select 1' 'select 2'")[0], 64)

    def test_refresh_staging_stage_only(self):
        self.assertEqual(self.last('refresh-staging', user='orion-stage'), ['job', 'run-now', 'staging_refresh', '--by', 'raymond', '--json'])
        self.assertEqual(self.calls('node')[-1]['env']['ORION_ENV'], 'stage')
        rc, _out, err = self.remote('refresh-staging')
        self.assertEqual(rc, 64)
        self.assertIn('stage-only', err)

    # ---- refresh-staging --stdin (I-1/I-2: staging's data from a dump made on uranus) -------------------------------

    DUMP = b'PGDMP\x01\x10\x00' + b'custom-format body ' * 64
    DUMP_NAME = 'staging-refresh.dump'

    def stdin_refresh(self, data=None, sha=None, user='orion-stage', extra_env=None):
        data = self.DUMP if data is None else data
        return self.remote(f'refresh-staging --stdin {sha or hashlib.sha256(data).hexdigest()}', stdin=data, user=user,
                           extra_env=extra_env)

    def incoming(self):
        d = os.path.join(self.home, 'home', 'incoming')
        return sorted(os.listdir(d)) if os.path.isdir(d) else []

    def test_refresh_staging_stdin_restores_the_uploaded_dump_and_removes_it(self):
        self.behave(job_states=['queued', 'running', 'done'])
        rc, out, err = self.stdin_refresh()
        self.assertEqual(rc, 0, err)
        argvs = self.node_argv()
        self.assertEqual(argvs[0], ['job', 'run-now', 'staging_refresh', '--by', 'raymond', '--json'])
        self.assertEqual(argvs[1:], [['job', 'list', '--kind', 'staging_refresh', '--json']] * 3)
        # The dump sat in ~/home/incoming (600, the dir 700) while the daemon's job ran, under the name the job reads.
        for c in self.calls('node'):
            self.assertEqual(c['incoming'], {self.DUMP_NAME: '0o600'})
            self.assertEqual(c['env']['ORION_ENV'], 'stage')
        self.assertEqual(oct(os.stat(os.path.join(self.home, 'home', 'incoming')).st_mode & 0o777), '0o700')
        self.assertEqual(json.loads(out)['status'], 'done')
        self.assertEqual(json.loads(out)['id'], 7)
        self.assertEqual(self.incoming(), [])
        self.assertTrue(self.log_lines()[-1].endswith(' orion-stage refresh-staging 3 ok'))

    def test_refresh_staging_stdin_refuses_a_bad_upload_before_any_job(self):
        self.behave(job_states=['done'])
        rc, _out, err = self.stdin_refresh(sha='0' * 64)
        self.assertEqual(rc, 1)
        self.assertIn('sha256 mismatch', err)
        rc, _out, err = self.stdin_refresh(data=b'-- plain SQL, not -Fc\nSELECT 1;\n')
        self.assertEqual(rc, 1)
        self.assertIn('not a pg_dump custom-format dump', err)
        big = self.DUMP + b'x' * 4096
        rc, _out, err = self.stdin_refresh(data=big, extra_env={'ORION_REMOTE_TEST_MAX_DUMP_BYTES': str(len(self.DUMP) + 100)})
        self.assertEqual(rc, 1)
        self.assertIn('larger than', err)
        self.assertEqual(self.calls('node'), [])
        self.assertEqual(self.incoming(), [])
        # Usage: --stdin needs the sha256, a sha256 needs --stdin; prod is refused before reading anything.
        for cmd in ('refresh-staging --stdin', 'refresh-staging --stdin xyz', f'refresh-staging {"a" * 64}',
                    f'refresh-staging --stdin {"a" * 64} {"b" * 64}'):
            self.assertEqual(self.remote(cmd, stdin=self.DUMP, user='orion-stage')[0], 64, cmd)
        rc, _out, err = self.stdin_refresh(user='orion-prod')
        self.assertEqual(rc, 64)
        self.assertIn('stage-only', err)
        self.assertEqual(self.calls('node'), [])
        self.assertEqual(self.incoming(), [])

    def test_refresh_staging_stdin_a_failed_or_unfinished_job_exits_1_and_removes_the_dump(self):
        self.behave(job_states=['running', 'failed'])
        rc, out, err = self.stdin_refresh()
        self.assertEqual(rc, 1)
        self.assertIn('staging_refresh job 7 failed: pg_restore exit 1: boom', err)
        self.assertEqual(json.loads(out)['status'], 'failed')
        self.assertEqual(self.incoming(), [])
        os.unlink(os.path.join(self.state, 'job_list_calls'))
        self.behave(job_states=['queued'])
        rc, _out, err = self.stdin_refresh(extra_env={'ORION_REMOTE_TEST_REFRESH_TIMEOUT': '0.3'})
        self.assertEqual(rc, 1)
        self.assertIn('did not finish', err)
        self.assertEqual(self.incoming(), [])
        self.behave(job_states=['done'], run_now_exit=1)
        rc, _out, err = self.stdin_refresh()
        self.assertEqual(rc, 1)
        self.assertIn('job run-now staging_refresh exit 1', err)
        self.assertEqual(self.incoming(), [])

    def test_refresh_staging_stdin_replaces_a_leftover_upload(self):
        # An earlier upload whose ssh session died: its file is replaced, never restored.
        inc = os.path.join(self.home, 'home', 'incoming')
        os.makedirs(inc, mode=0o700)
        for name in (self.DUMP_NAME, self.DUMP_NAME + '.partial'):
            with open(os.path.join(inc, name), 'wb') as f:
                f.write(b'PGDMP stale')
        self.behave(job_states=['done'])
        rc, _out, err = self.stdin_refresh()
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.calls('node')[0]['incoming'], {self.DUMP_NAME: '0o600'})
        self.assertEqual(self.incoming(), [])

    # ---- load-prod --stdin (I-2: prod's one-time initial load at cutover) -------------------------------------------

    def test_load_prod_stdin_uploads_to_its_own_file_and_runs_the_job_on_prod(self):
        self.behave(job_states=['queued', 'done'])
        data = self.DUMP
        rc, out, err = self.remote(f'load-prod --stdin {hashlib.sha256(data).hexdigest()}', stdin=data, user='orion-prod')
        self.assertEqual(rc, 0, err)
        argvs = self.node_argv()
        self.assertEqual(argvs[0], ['job', 'run-now', 'staging_refresh', '--by', 'raymond', '--json'])
        for c in self.calls('node'):
            self.assertEqual(c['incoming'], {'prod-initial-load.dump': '0o600'})
            self.assertEqual(c['env']['ORION_ENV'], 'prod')
        self.assertEqual(json.loads(out)['status'], 'done')
        self.assertEqual(self.incoming(), [])
        self.assertTrue(self.log_lines()[-1].endswith(' orion-prod load-prod 3 ok'))

    def test_load_prod_is_prod_only_and_checks_its_upload(self):
        self.behave(job_states=['done'])
        sha = hashlib.sha256(self.DUMP).hexdigest()
        rc, _out, err = self.remote(f'load-prod --stdin {sha}', stdin=self.DUMP, user='orion-stage')
        self.assertEqual(rc, 64)
        self.assertIn('prod-only', err)
        for cmd in ('load-prod', 'load-prod --stdin', f'load-prod {sha}', 'load-prod --stdin xyz'):
            self.assertEqual(self.remote(cmd, stdin=self.DUMP, user='orion-prod')[0], 64, cmd)
        rc, _out, err = self.remote(f'load-prod --stdin {"0" * 64}', stdin=self.DUMP, user='orion-prod')
        self.assertEqual(rc, 1)
        self.assertIn('sha256 mismatch', err)
        self.assertEqual(self.calls('node'), [])
        self.assertEqual(self.incoming(), [])

    def test_reconcile_allow_retire_needs_yes_and_prints_the_diff_first(self):
        self.behave(diff={'added': [], 'missing': ['aero', 'cake', 'crv'], 'returned': [], 'configChanged': []})
        rc, out, err = self.remote('reconcile --allow-retire')
        self.assertEqual(rc, 1)
        self.assertIn('--yes', err)
        self.assertEqual(json.loads(out)['missing'], ['aero', 'cake', 'crv'])
        self.assertEqual(self.node_argv(), [['asset', 'registry', 'diff', '--json']])
        rc, out, err = self.remote('reconcile --allow-retire --yes')
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.node_argv()[-2:], [['asset', 'registry', 'diff', '--json'], ['asset', 'registry', 'reconcile', '--allow-retire', '--json']])
        for cmd in ('reconcile', 'reconcile --yes', 'reconcile --allow-retire --yes --force'):
            self.assertEqual(self.remote(cmd)[0], 64, cmd)

    def test_exit_code_is_the_childs(self):
        self.behave(node_exit=3)
        rc, _out, _err = self.remote('inbox aero')
        self.assertEqual(rc, 3)
        self.assertEqual(self.log_lines()[-1].split(' ', 2)[2], 'inbox 2 exit 3')


DS_Q = 'Venice just crossed $200m annualized revenue'
DS_URL = 'https://x.com/ErikVoorhees/status/2125059544569274703'
DS_BASE = (f'data set vvv revenue_run_rate_usd --value 200000000 --observed-at 2026-11-24 --citation {DS_URL} '
           f'--quote {shlex.quote(DS_Q)}')


def drop(cmd, flag):
    """`cmd` without `flag` and the value after it (shlex words, re-joined with shlex.join)."""
    words = shlex.split(cmd)
    i = words.index(flag)
    return shlex.join(words[:i] + words[i + 2:])


class DataSetVerbTests(RemoteCase):
    """data set: a cited disclosure (RET-241), passed through as `orion data set ... --manual-only --by ...`."""
    def setUp(self):
        super().setUp()
        self.release(TAG, current=True)

    last = VerbTests.last

    def argv(self, value='200000000', day='2026-11-24', quote=DS_Q, tail=('--manual-only', '--by', 'raymond', '--json')):
        return ['data', 'set', 'vvv', 'revenue_run_rate_usd', value, '--at', f'{day}T00:00:00.000Z',
                '--citation', DS_URL, '--quote', quote, *tail]

    def test_data_set_passes_through(self):
        self.assertEqual(self.last(DS_BASE), self.argv())
        self.assertEqual(self.last(DS_BASE + " --note 'Mike approved 2026-11-29' --for mike --dry-run"),
                         self.argv(tail=('--detail', 'Mike approved 2026-11-29', '--manual-only', '--by', 'mike via raymond',
                                         '--dry-run', '--json')))
        self.assertEqual(self.last(DS_BASE.replace('200000000', '0.25')), self.argv(value='0.25'))  # a ratio
        self.assertEqual(self.last(DS_BASE.replace('200000000', '0')), self.argv(value='0'))
        # flag order is free: --quote first, --value last, same argv
        reordered = (f'data set vvv revenue_run_rate_usd --quote {shlex.quote(DS_Q)} --citation {DS_URL} '
                     '--observed-at 2026-11-24 --value 200000000')
        self.assertEqual(self.last(reordered), self.argv())
        self.assertEqual(self.log_lines()[-1].split(' ', 2)[2], 'data 12 ok')

    def test_data_set_quote_survives_ssh_quoting(self):
        q = """it's "200m"; $HOME `id` $(touch /tmp/x) \\ & | > 100%"""
        argv = self.last(DS_BASE.replace(shlex.quote(DS_Q), shlex.quote(q)))
        self.assertEqual(argv[argv.index('--quote') + 1], q)
        self.assertEqual(argv, self.argv(quote=q))
        # a newline inside quotes passes through too
        argv = self.last(DS_BASE.replace(shlex.quote(DS_Q), shlex.quote('a\nb')))
        self.assertEqual(argv[argv.index('--quote') + 1], 'a\nb')
        self.assertFalse(os.path.exists(self.marker), 'caller text reached a shell')
        log = '\n'.join(self.log_lines())
        for text in ('200m', 'Venice', 'x.com', '200000000', 'revenue_run_rate_usd', 'vvv'):
            self.assertNotIn(text, log)  # remote.log has no argument text

    def test_data_set_refusals(self):
        today = datetime.datetime.now(datetime.timezone.utc).date()
        n = len(self.calls())
        before = len(self.log_lines()) if os.path.exists(os.path.join(self.home, 'remote.log')) else 0
        cmds = (
            # value
            *(DS_BASE.replace('--value 200000000', f'--value {v}')
              for v in ('1e8', '-5', '007', 'NaN', 'Infinity', '200,000,000', '200000000.', '1' * 16, '0.' + '1' * 13, "''",
                        '+5', '.5', "'1 '")),
            # date
            DS_BASE.replace('2026-11-24', (today + datetime.timedelta(days=1)).isoformat()),
            DS_BASE.replace('2026-11-24', '2026-02-30'), DS_BASE.replace('2026-11-24', '2026-11-24T02:50:00Z'),
            DS_BASE.replace('2026-11-24', '24/11/2026'),
            # citation
            DS_BASE.replace(DS_URL, 'http://x.com/a'), DS_BASE.replace(DS_URL, shlex.quote('https://x.com/a b')),
            DS_BASE.replace(DS_URL, 'https://x.com/' + 'a' * 500), DS_BASE.replace(DS_URL, 'ftp://x'),
            DS_BASE.replace(DS_URL, 'https://'), DS_BASE.replace(DS_URL, shlex.quote('https://x.com/a\nb')),
            DS_BASE.replace(DS_URL, shlex.quote('https://x.com/a\tb')),
            # quote, note, who
            DS_BASE.replace(shlex.quote(DS_Q), shlex.quote('x' * 2001)), DS_BASE.replace(shlex.quote(DS_Q), "'   '"),
            DS_BASE.replace(shlex.quote(DS_Q), shlex.quote('a\x1bb')),
            DS_BASE + " --note ''", DS_BASE + " --for 'mike; id'",
            # required flags, one at a time
            *(drop(DS_BASE, f) for f in ('--value', '--observed-at', '--citation', '--quote')),
            # parse() rules
            DS_BASE + ' --value 1', DS_BASE + ' --by mike', DS_BASE + ' --provisional', DS_BASE + ' --manual-only',
            DS_BASE + ' --at 2026-11-24', DS_BASE + ' --dry-run --dry-run', DS_BASE + ' extra',
            DS_BASE.replace('vvv', 'VVV'), DS_BASE.replace('revenue_run_rate_usd', 'Revenue'), 'data set', 'data set vvv',
        )
        for cmd in cmds:
            rc, _o, err = self.remote(cmd)
            self.assertEqual(rc, 64, cmd)
            self.assertTrue(err.startswith('orion-remote: '), (cmd, err))
        self.assertEqual(len(self.calls()), n)  # node never ran
        lines = self.log_lines()[before:]
        self.assertEqual(len(lines), len(cmds))
        for line in lines:
            self.assertTrue(line.endswith(' refused'), line)
            self.assertNotIn(DS_Q, line)
            self.assertNotIn('Venice', line)
        self.assertIn('--observed-at is in the future', self.remote(cmds[13])[2])
        self.assertIn('not a calendar day', self.remote(cmds[14])[2])
        self.assertIn('--quote required', self.remote(drop(DS_BASE, '--quote'))[2])
        self.assertIn('--value required', self.remote(drop(DS_BASE, '--value'))[2])

    def test_data_set_accepts_today(self):
        today = datetime.datetime.now(datetime.timezone.utc).date().isoformat()
        self.assertEqual(self.last(DS_BASE.replace('2026-11-24', today)), self.argv(day=today))

    def test_data_unknown_sub_lists_set(self):
        rc, _o, err = self.remote('data frob')
        self.assertEqual(rc, 64)
        self.assertIn('"data set"', err)


RUNGS = ('contract_state', 'log_scan', 'first_party_api', 'pool_scan', 'disclosure', 'derived', 'constant', 'market_data',
         'third_party')  # src/db/pg/migrations/0004_provenance.sql's CHECK on observations.source_type


class Phase3VerbTests(RemoteCase):
    """Phase 3 R0b: job run-now backfill, data purge, data compare-usd (multi-value args comma-separated: parse() refuses
    a repeated flag)."""

    def setUp(self):
        super().setUp()
        self.release(TAG, current=True)

    def last(self, cmd):
        rc, _out, err = self.remote(cmd)
        self.assertEqual(rc, 0, f'{cmd}: {err}')
        return self.node_argv()[-1]

    def assert_refused(self, cmds, secret=None):
        """Each command exits 64 before Orion runs, and remote.log has `refused` without the argument text."""
        n = len(self.calls())
        for cmd in cmds:
            rc, _out, _err = self.remote(cmd)
            self.assertEqual(rc, 64, cmd)
            line = self.log_lines()[-1]
            # M-5: the words as orion-remote sees them (shlex, quotes removed), not the raw text. After `<ISO> <user> `
            # the line is exactly `<verb> <argc> refused`, and no argument value (of any length) is in it.
            words = shlex.split(cmd)
            tail = line.split(' ', 2)[2]
            self.assertEqual(tail, f'{words[0]} {len(words)} refused', (cmd, line))
            for word in words[1:]:
                if word != '' and word != str(len(words)):
                    self.assertNotIn(word, tail, (cmd, line))
            if secret:
                self.assertNotIn(secret, line)
        self.assertEqual(len(self.calls()), n)

    def test_backfill_passes_each_metric(self):
        self.assertEqual(self.last('job run-now backfill aero --metrics flow.fees,flow_usd.fees --backfill-days 100'),
                         ['job', 'run-now', 'backfill', 'aero', '--metric', 'flow.fees', '--metric', 'flow_usd.fees',
                          '--backfill-days', '100', '--by', 'raymond', '--json'])
        self.assertEqual(self.last('job run-now backfill lit --backfill-days 1 --metrics flow.buyback'),
                         ['job', 'run-now', 'backfill', 'lit', '--metric', 'flow.buyback', '--backfill-days', '1', '--by', 'raymond', '--json'])
        twenty = ','.join(f'flow.m{i}' for i in range(20))
        self.assertEqual(self.last(f'job run-now backfill aero --metrics {twenty} --backfill-days 400').count('--metric'), 20)
        self.assertEqual(self.log_lines()[-1].split(' ', 2)[2], 'job 8 ok')
        # every part is required
        self.assert_refused(['job run-now backfill aero --metrics flow.fees', 'job run-now backfill aero --backfill-days 10',
                             'job run-now backfill --metrics flow.fees --backfill-days 10', 'job run-now backfill aero',
                             'job run-now backfill aero --metrics flow.fees --metrics flow.x --backfill-days 10',
                             'job run-now backfill aero --metrics flow.fees --backfill-days 10 --slot 2026-11-03T00:45:00Z'])

    def test_backfill_refuses_empty_item(self):
        self.assert_refused([f'job run-now backfill aero --metrics {m} --backfill-days 10'
                             for m in ('flow.a,,flow.b', 'flow.a,', ',flow.a', ',', "''", "'flow.a, flow.b'")])

    def test_backfill_refuses_bad_metric(self):
        self.assert_refused([f'job run-now backfill aero --metrics {m} --backfill-days 10'
                             for m in ('A', 'flow.a,A', 'a/b', 'flow.a,a/b', 'x' * 65, "'a;id'", 'flow.a,$(id)')])
        too_many = ','.join(f'flow.m{i}' for i in range(21))
        self.assert_refused([f'job run-now backfill aero --metrics {too_many} --backfill-days 10'], secret='flow.m20')
        self.assertEqual(self.last(f"job run-now backfill aero --metrics {'x' * 64} --backfill-days 10")[5], 'x' * 64)

    def test_backfill_days_range(self):
        self.assert_refused([f'job run-now backfill aero --metrics flow.fees --backfill-days {d}'
                             for d in ('0', '401', '1e3', '-1', '10.5', '00000', '+5', "' 10'")])
        self.assertEqual(self.last('job run-now backfill aero --metrics flow.fees --backfill-days 400')[7], '400')

    def test_backfill_on_kinds_other_than_backfill_refused(self):
        self.assert_refused(['job run-now refresh aero --metrics flow.fees', 'job run-now refresh aero --backfill-days 10',
                             'job run-now levels --metrics flow.fees --backfill-days 10',
                             'job run-now nightly_report --slot 2026-11-03T00:45:00Z --backfill-days 10'])
        # the existing kinds are unchanged
        self.assertEqual(self.last('job run-now refresh aero'), ['job', 'run-now', 'refresh', 'aero', '--by', 'raymond', '--json'])

    def test_backfill_prices_passthrough(self):
        """Phase 3 R2 Task 7: a prices backfill; --refs is a comma list (HYPE's ref has '@', PUMP's upper case)."""
        self.assertEqual(self.last('job run-now backfill-prices --from 2025-10-13'),
                         ['job', 'run-now', 'backfill-prices', '--from', '2025-10-13', '--by', 'raymond', '--json'])
        refs = 'eip155:1/0xd533a949740bb3306d119cc777fa900ba034cd52,hyperliquid:spot/@107,solana:mainnet/pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn'
        self.assertEqual(self.last(f'job run-now backfill-prices --refs {refs} --to 2026-11-14 --from 2026-11-01'),
                         ['job', 'run-now', 'backfill-prices', '--from', '2026-11-01', '--to', '2026-11-14', '--refs', refs,
                          '--by', 'raymond', '--json'])
        forty = ','.join(f'eip155:1/0x{i:040x}' for i in range(40))
        self.assertEqual(self.last(f'job run-now backfill-prices --from 2026-11-01 --refs {forty}')[6], forty)
        self.assertEqual(self.last(f"job run-now backfill-prices --from 2026-11-01 --refs {'a' * 120}")[6], 'a' * 120)

    def test_backfill_prices_refused(self):
        """Every malformed or injected form exits 64 before Orion runs."""
        too_many = ','.join(f'eip155:1/0x{i:040x}' for i in range(41))
        self.assert_refused([
            'job run-now backfill-prices', 'job run-now backfill-prices --to 2026-11-14',
            'job run-now backfill-prices aero --from 2026-11-01', 'job run-now backfill-prices --from 2026-11-01 --slot 2026-11-03T00:45:00Z',
            'job run-now backfill-prices --from 2026-11-01 --metrics flow.fees', 'job run-now backfill-prices --from 2026-11-01 --backfill-days 3',
            'job run-now backfill-prices --from 2026-11-01 --from 2026-11-02', 'job run-now backfill-prices --from 2026-11-01 --yes',
            # dates: fullmatch of [0-9]{4}-[0-9]{2}-[0-9]{2}
            'job run-now backfill-prices --from 2026-1-01', 'job run-now backfill-prices --from 2026-11-01T00:00:00Z',
            'job run-now backfill-prices --from 20261101', "job run-now backfill-prices --from '2026-11-01\n'",
            "job run-now backfill-prices --from 2026-11-01 --to '2026-11-02\n'", 'job run-now backfill-prices --from \u0662026-11-01',
            # --refs injection forms
            'job run-now backfill-prices --from 2026-11-01 --refs=--yes', 'job run-now backfill-prices --from 2026-11-01 --refs --yes',
            'job run-now backfill-prices --from 2026-11-01 --refs a,-b', 'job run-now backfill-prices --from 2026-11-01 --refs a,--yes',
            "job run-now backfill-prices --from 2026-11-01 --refs 'a\n'", "job run-now backfill-prices --from 2026-11-01 --refs 'a,b\n'",
            'job run-now backfill-prices --from 2026-11-01 --refs a,,b', 'job run-now backfill-prices --from 2026-11-01 --refs a,',
            "job run-now backfill-prices --from 2026-11-01 --refs ''", "job run-now backfill-prices --from 2026-11-01 --refs 'a, b'",
            "job run-now backfill-prices --from 2026-11-01 --refs 'a;id'", 'job run-now backfill-prices --from 2026-11-01 --refs a,$(id)',
            f"job run-now backfill-prices --from 2026-11-01 --refs {'a' * 121}",
            f'job run-now backfill-prices --from 2026-11-01 --refs {too_many}',
        ])
        # --from/--to/--refs on any other kind is refused, and backfill/refresh are unchanged.
        self.assert_refused(['job run-now backfill aero --metrics flow.fees --backfill-days 10 --refs a',
                             'job run-now levels --from 2026-11-01', 'job run-now refresh aero --to 2026-11-01'])
        self.assertEqual(self.last('job run-now refresh aero'), ['job', 'run-now', 'refresh', 'aero', '--by', 'raymond', '--json'])

    def test_purge_dry_run_by_default(self):
        argv = self.last('data purge aero --metrics flow.fees,flow_usd.fees')
        self.assertEqual(argv, ['data', 'purge', 'aero', '--metric', 'flow.fees', '--metric', 'flow_usd.fees', '--json'])
        self.assertNotIn('--yes', argv)
        self.assertEqual(self.last('data purge aero --metrics flow.fees --source-type third_party'),
                         ['data', 'purge', 'aero', '--metric', 'flow.fees', '--source-type', 'third_party', '--json'])
        self.assertEqual(self.last('data purge aero --metrics flow.fees --source-type third_party --yes'),
                         ['data', 'purge', 'aero', '--metric', 'flow.fees', '--source-type', 'third_party', '--yes', '--json'])
        self.assert_refused(['data purge aero', 'data purge --metrics flow.fees', 'data purge aero --metrics flow.a,,flow.b',
                             'data purge aero --metrics A', 'data purge aero --metrics flow.fees --yes yes',
                             'data purge aero --metrics flow.fees --force', 'data purge aero --metrics flow.fees --json'])

    def test_purge_until_passthrough(self):
        """Phase 3 R6 (plan decision 5, R13): --until <day> reaches Orion as given, before --yes."""
        self.assertEqual(self.last('data purge pump --metrics flow_usd.buyback,flow_tokens.buyback --source-type contract_state --until 2026-10-17'),
                         ['data', 'purge', 'pump', '--metric', 'flow_usd.buyback', '--metric', 'flow_tokens.buyback',
                          '--source-type', 'contract_state', '--until', '2026-10-17', '--json'])
        self.assertEqual(self.last('data purge pump --metrics flow_usd.buyback --until 2026-10-17 --source-type contract_state --yes'),
                         ['data', 'purge', 'pump', '--metric', 'flow_usd.buyback', '--source-type', 'contract_state',
                          '--until', '2026-10-17', '--yes', '--json'])
        self.assert_refused(['data purge pump --metrics flow_usd.buyback --until', 'data purge pump --metrics flow_usd.buyback --until 2026-10-17T00:00:00Z',
                             'data purge pump --metrics flow_usd.buyback --until 2026-1-17', "data purge pump --metrics flow_usd.buyback --until '2026-10-17\\n'",
                             'data purge pump --metrics flow_usd.buyback --until 2026-10-17 --until 2026-10-18',
                             'data purge pump --metrics flow_usd.buyback --until $(id)', 'data purge pump --metrics flow_usd.buyback --until=2026-10-17'])

    def test_purge_source_type_is_a_known_rung(self):
        for rung in RUNGS:
            self.assertEqual(self.last(f'data purge aero --metrics flow.fees --source-type {rung}')[5:7], ['--source-type', rung])
        self.assert_refused([f'data purge aero --metrics flow.fees --source-type {t}'
                             for t in ('defillama', 'coingecko', 'THIRD_PARTY', 'third_party,log_scan', 'third_partyx',
                                       "'third_party '", 'onchain', "''")])

    def test_trailing_newline_refused(self):
        """M-1: a value is matched whole (re.fullmatch): `$` alone would let a quoted trailing newline through."""
        self.assert_refused(["job run-now backfill aero --metrics 'flow_usd.burn\n' --backfill-days 10",
                             "job run-now backfill aero --metrics 'flow.fees,flow_usd.burn\n' --backfill-days 10",
                             "job run-now backfill aero --metrics flow.fees --backfill-days '3\n'",
                             "data compare-usd aero --days '3\n'",
                             "data purge aero --metrics flow.fees --source-type 'third_party\n' --yes",
                             "data purge 'aero\n' --metrics flow.fees",
                             "job run-now 'refresh\n' aero"])

    def test_compare_usd_passthrough(self):
        self.assertEqual(self.last('data compare-usd aero'), ['data', 'compare-usd', 'aero', '--json'])
        self.assertEqual(self.last('data compare-usd aero --days 91'), ['data', 'compare-usd', 'aero', '--days', '91', '--json'])
        self.assertEqual(self.last('data compare-usd aero --days 400')[4], '400')
        self.assert_refused(['data compare-usd', 'data compare-usd AERO', 'data compare-usd aero --days 0',
                             'data compare-usd aero --days 401', 'data compare-usd aero --days 1e3',
                             'data compare-usd aero --json', 'data compare-usd aero lit'])

    def test_usage_text_names_exit_3_for_reprice_and_rebuild_price_levels(self):
        """Final review wave (Task 9 minor): the verb reference says a refused row exits 3 (the child's code)."""
        with open(REMOTE) as f:
            text = f.read()
        head = text[:text.index('"""', text.index('"""') + 3)]
        for verb in ('data reprice <a>', 'data rebuild-price-levels <a>', 'data rebuild-supply-levels <a>'):
            block = head[head.index(verb):].split('\n  data ', 1)[0]
            self.assertIn('exit 3', block, verb)

    def test_reprice_passthrough(self):
        """Phase 3 R2 Task 8: a dry run by default; --from is a day, --yes the only write switch."""
        argv = self.last('data reprice crv')
        self.assertEqual(argv, ['data', 'reprice', 'crv', '--json'])
        self.assertNotIn('--yes', argv)
        self.assertEqual(self.last('data reprice crv --from 2025-10-13'), ['data', 'reprice', 'crv', '--from', '2025-10-13', '--json'])
        self.assertEqual(self.last('data reprice crv --yes --from 2025-10-13'),
                         ['data', 'reprice', 'crv', '--from', '2025-10-13', '--yes', '--json'])
        self.assertEqual(self.last('data reprice pump --yes'), ['data', 'reprice', 'pump', '--yes', '--json'])

    def test_reprice_refused(self):
        self.assert_refused([
            'data reprice', 'data reprice CRV', 'data reprice crv vvv', 'data reprice --yes', 'data reprice crv --yes yes',
            'data reprice crv --yes --yes', 'data reprice crv --from', 'data reprice crv --from 2025-10-13 --from 2025-10-14',
            'data reprice crv --from 2025-1-13', 'data reprice crv --from 20251013', 'data reprice crv --from 2025-10-13T00:00:00Z',
            "data reprice crv --from '2025-10-13\n'", "data reprice 'crv\n'", 'data reprice crv --from \u0662025-10-13',
            'data reprice crv --from=2025-10-13', 'data reprice crv --from --yes', 'data reprice crv --json', 'data reprice crv --force',
            "data reprice 'crv;id'", 'data reprice crv --from $(id)', 'data reprice crv --metrics flow_usd.fees', 'data reprice crv --all',
        ])

    def test_rebuild_price_levels_passthrough(self):
        argv = self.last('data rebuild-price-levels vvv')
        self.assertEqual(argv, ['data', 'rebuild-price-levels', 'vvv', '--json'])
        self.assertNotIn('--yes', argv)
        self.assertEqual(self.last('data rebuild-price-levels vvv --yes'), ['data', 'rebuild-price-levels', 'vvv', '--yes', '--json'])
        self.assert_refused([
            'data rebuild-price-levels', 'data rebuild-price-levels VVV', 'data rebuild-price-levels vvv aero',
            'data rebuild-price-levels vvv --yes --yes', 'data rebuild-price-levels vvv --yes=1', 'data rebuild-price-levels vvv --from 2025-10-13',
            'data rebuild-price-levels vvv --json', "data rebuild-price-levels 'vvv\n'", "data rebuild-price-levels 'vvv;id'",
            'data rebuild-price-levels --yes',
        ])

    def test_rebuild_price_levels_exit_3_passes_through(self):
        # Orion exits 3 when a row is refused (dry run and --yes): the release block's stop rule reads it over ssh.
        self.behave(node_exit=3)
        for cmd in ('data rebuild-price-levels vvv', 'data rebuild-price-levels vvv --yes'):
            self.assertEqual(self.remote(cmd)[0], 3, cmd)

    def test_rebuild_supply_levels_passthrough(self):
        """Phase 3 R3 Task 5: as rebuild-price-levels: a dry run by default, --yes the only switch, --json added."""
        argv = self.last('data rebuild-supply-levels cake')
        self.assertEqual(argv, ['data', 'rebuild-supply-levels', 'cake', '--json'])
        self.assertNotIn('--yes', argv)
        self.assertEqual(self.last('data rebuild-supply-levels cake --yes'), ['data', 'rebuild-supply-levels', 'cake', '--yes', '--json'])
        self.assert_refused([
            'data rebuild-supply-levels', 'data rebuild-supply-levels CAKE', 'data rebuild-supply-levels cake aero',
            'data rebuild-supply-levels cake --yes --yes', 'data rebuild-supply-levels cake --yes=1', 'data rebuild-supply-levels cake --from 2025-10-13',
            'data rebuild-supply-levels cake --json', "data rebuild-supply-levels 'cake\n'", "data rebuild-supply-levels 'cake;id'",
            'data rebuild-supply-levels --yes', 'data rebuild-supply-levels cake --metrics circulating_supply',
        ])

    def test_rebuild_supply_levels_usage_and_exit_3(self):
        with open(REMOTE) as f:
            text = f.read()
        head = text[:text.index('"""', text.index('"""') + 3)]
        self.assertIn('data rebuild-supply-levels <a> [--yes]', head)
        self.behave(node_exit=3)
        for cmd in ('data rebuild-supply-levels cake', 'data rebuild-supply-levels cake --yes'):
            self.assertEqual(self.remote(cmd)[0], 3, cmd)

    def test_purge_prices_passthrough(self):
        argv = self.last('data purge-prices --source coingecko')
        self.assertEqual(argv, ['data', 'purge-prices', '--source', 'coingecko', '--json'])
        self.assertNotIn('--yes', argv)
        self.assertEqual(self.last('data purge-prices --yes --source coingecko'), ['data', 'purge-prices', '--source', 'coingecko', '--yes', '--json'])

    def test_purge_prices_refused(self):
        """--source is required and only `coingecko` (fullmatch); no asset, no other option."""
        self.assert_refused([
            'data purge-prices', 'data purge-prices --yes', 'data purge-prices coingecko', 'data purge-prices aero --source coingecko',
            'data purge-prices --source', 'data purge-prices --source defillama', 'data purge-prices --source COINGECKO',
            'data purge-prices --source coingecko,defillama', "data purge-prices --source 'coingecko\n'", "data purge-prices --source 'coingecko '",
            'data purge-prices --source coingeckox', "data purge-prices --source ''", 'data purge-prices --source=coingecko',
            'data purge-prices --source coingecko --source coingecko', 'data purge-prices --source coingecko --yes --yes',
            'data purge-prices --source coingecko --json', 'data purge-prices --source coingecko --metrics price_usd',
            "data purge-prices --source 'coingecko;id'", 'data purge-prices --source $(id)', 'data purge-prices --source --yes',
        ])


class RecoveryTests(RemoteCase):
    """M-11: an orion-remote that died between drain and restart (ssh drop, OOM) leaves ~/.deploy-pending behind."""

    def test_next_call_undrains_and_restarts_a_daemon_left_drained(self):
        self.release(TAG, current=True)
        with open(os.path.join(self.home, '.deploy-pending'), 'w') as f:
            json.dump({'verb': 'switch', 'from': TAG, 'to': TAG2, 'at': '2026-11-04T01:00:00Z'}, f)
        rc, out, err = self.remote('status')
        self.assertEqual(rc, 0, err)
        self.assertIn('recovered an interrupted switch', out)
        self.assertEqual([a[:2] for a in self.node_argv()][:1], [['daemon', 'undrain']])
        self.assertIn(['--user', 'restart', 'orion-daemon'], [c['argv'] for c in self.calls('systemctl')])
        self.assertFalse(os.path.exists(os.path.join(self.home, '.deploy-pending')))
        self.assertRegex(self.deploys()[-1], rf'^\S+ recovered switch {TAG} -> {TAG2} \(started 2026-11-04T01:00:00Z\): undrained and restarted {TAG}$')
        # once only
        n = len(self.calls())
        self.assertEqual(self.remote('status')[0], 0)
        self.assertNotIn(['daemon', 'undrain'], [c['argv'][1:3] for c in self.calls('node')[n:]])

    def test_a_successful_switch_leaves_no_pending_marker(self):
        self.release(TAG, current=True)
        self.release(TAG2)
        self.assertEqual(self.remote(f'switch {TAG2}')[0], 0)
        self.assertFalse(os.path.exists(os.path.join(self.home, '.deploy-pending')))


class SqlRoShellEscapeTests(RemoteCase):
    """C-1: `sql-ro '\\! <cmd>'` ran a shell through psql's meta-commands and printed ~/shared/.env.

    The reproduction puts the REAL psql (exec'd against ORION_TEST_DATABASE_URL, orion-remote's own argv otherwise) where
    orion-remote looks for psql, so a psql call is a real one; it must leak nothing.
    """

    def test_sql_ro_backslash_never_reaches_a_shell_or_the_env_file(self):
        url = os.environ.get('ORION_TEST_DATABASE_URL')
        psql = shutil.which('psql', path='/usr/lib/postgresql/18/bin:/usr/bin')
        if not url or not psql:
            self.skipTest('needs ORION_TEST_DATABASE_URL and a real psql')
        self.release(TAG, current=True)
        wrapper = os.path.join(self.bin, 'psql')
        with open(wrapper, 'w') as f:
            f.write(f'''#!{sys.executable} -I
import os, sys
args = sys.argv[1:]
out = []
skip = False
for i, a in enumerate(args):
    if skip:
        skip = False
        continue
    if a in ('-U', '-d'):
        skip = True
        continue
    out.append(a)
os.execv({psql!r}, [{psql!r}, '-d', {url!r}] + out)
''')
        os.chmod(wrapper, 0o755)
        for query in ("'\\! cat ~/shared/.env; id -un'", "'\\o |cat ~/shared/.env'", "'select 1 \\g |cat ~/shared/.env'"):
            rc, out, err = self.remote(f'sql-ro {query}')
            self.assertNotIn('SECRET-TOKEN', out + err, f'{query}: the .env leaked')
            self.assertNotEqual(rc, 0, query)
        self.assertEqual(self.calls('psql'), [])

    def test_sql_ro_goes_through_orion_db_query_ro_as_the_ro_role(self):
        self.release(TAG, current=True)
        rc, out, err = self.remote("sql-ro 'select 1 as one'")
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.node_argv()[-1], ['db', 'query-ro', '--role', 'orion_prod_ro', '--json', '--', 'select 1 as one'])
        self.assertEqual(self.calls('node')[-1]['argv'][0], os.path.join(self.home, 'current', 'dist', 'cli', 'index.js'))
        self.assertEqual(self.calls('psql'), [])
        n = len(self.calls())
        for q in ("'select 1; select 2'", "'\\! id'", "'select 1;'"):
            rc, _out, err = self.remote(f'sql-ro {q}')
            self.assertEqual(rc, 64, q)
        self.assertEqual(len(self.calls()), n, 'a refused query ran something')


DEPLOY_MD = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(HERE))), 'docs', 'ops', 'deploy.md')


class DocumentedSqlRoTests(RemoteCase):
    """R2 close review I1: every `ssh orion-prod ... sql-ro ...` line in docs/ops/deploy.md must reach v_sql_ro as ONE
    argument equal to its SQL. The local shell is modelled with shlex (POSIX), ssh joins the remaining words with single
    spaces into SSH_ORIGINAL_COMMAND, and orion-remote re-splits that (split_command)."""

    def setUp(self):
        super().setUp()
        self.release(TAG, current=True)

    @staticmethod
    def documented():
        with open(DEPLOY_MD) as f:
            return [line.strip() for line in f
                    if line.strip().startswith(('ssh orion-prod', 'ssh orion-stage')) and 'sql-ro' in line]

    @staticmethod
    def as_ssh_delivers(line):
        argv = shlex.split(line)  # what the operator's shell hands to ssh
        assert argv[0] == 'ssh' and argv[1] in ('orion-prod', 'orion-stage'), argv
        return ' '.join(argv[2:])  # ssh's join: the remote sees one string

    def test_every_documented_sql_ro_reaches_v_sql_ro_as_one_argument(self):
        lines = self.documented()
        self.assertGreaterEqual(len(lines), 2, 'expected the 0006 pre-check and the R39 pre-check')
        self.assertTrue(any('rejected' in l and 'order by asset_id, metric_key' in l for l in lines),
                        'R39 pre-check missing')
        for line in lines:
            sql = line[line.index('select '):].rstrip('"\\\'')  # the SQL text, whatever quoting surrounds it
            user = line.split()[1]
            rc, out, err = self.remote(self.as_ssh_delivers(line), user=user)
            self.assertEqual(rc, 0, f'{line}: {err}')
            role = user.replace('-', '_') + '_ro'
            self.assertEqual(self.node_argv()[-1], ['db', 'query-ro', '--role', role, '--json', '--', sql])

    def test_the_unquoted_form_is_refused(self):
        # The pre-fix form: the local quotes are gone after ssh's join, so the query arrives as many words (exit 64).
        line = "ssh orion-prod sql-ro \"select count(*) from observations where status = 'rejected'\""
        rc, _out, err = self.remote(self.as_ssh_delivers(line))
        self.assertEqual(rc, 64)
        self.assertIn('sql-ro takes exactly one argument', err)


class StaticTests(unittest.TestCase):
    def test_split_refuses_nul_and_bare_control_characters(self):
        # sshd cannot pass a NUL through the environment; the check still holds when one is handed in.
        import importlib.machinery
        import importlib.util
        loader = importlib.machinery.SourceFileLoader('orion_remote', REMOTE)
        spec = importlib.util.spec_from_loader('orion_remote', loader)
        mod = importlib.util.module_from_spec(spec)
        loader.exec_module(mod)
        for raw in ('confirm 7\x00', 'status\rid', 'status\x1b[2J', 'ack 7 x\x7f'):
            with self.assertRaises(mod.Refused, msg=repr(raw)):
                mod.split_command(raw)
        self.assertEqual(mod.split_command("ack 7 'a\tb\nc'"), ['ack', '7', 'a\tb\nc'])
        self.assertEqual(mod.split_command('ack\t7  x'), ['ack', '7', 'x'])

    def test_source_never_uses_a_shell(self):
        with open(REMOTE) as f:
            src = f.read()
        self.assertTrue(src.startswith('#!/usr/bin/python3 -I\n'))
        for bad in ('shell=True', 'os.system', 'os.popen', 'eval(', 'exec(', '"/bin/sh"', 'subprocess.call('):
            self.assertNotIn(bad, src)

    def test_test_overrides_need_the_flag(self):
        tmp = tempfile.mkdtemp(prefix='orion-remote-test-')
        try:
            env = {'ORION_REMOTE_TEST_USER': 'orion-prod', 'ORION_REMOTE_TEST_BIN': tmp, 'HOME': tmp, 'PATH': '/usr/bin:/bin',
                   'SSH_ORIGINAL_COMMAND': 'status'}
            r = subprocess.run([sys.executable, '-I', REMOTE], env=env, capture_output=True, timeout=30)
            # Without ORION_REMOTE_TEST=1 the real user (not orion-prod) is used: refused.
            self.assertEqual(r.returncode, 64, r.stderr)
            self.assertIn(b'not an Orion user', r.stderr)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == '__main__':
    unittest.main()
