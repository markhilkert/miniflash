import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import luna


FIELDS = {'question': 'Q?', 'reference': 'A', 'draft': '$(touch never); puts :test'}
GOOD = b'{"verdict":"partial","recommendation":"hard","explanation":"Explain the return value."}'


class LunaTests(unittest.TestCase):
    def setUp(self):
        lookup = patch('luna.shutil.which', return_value='/fake/codex')
        lookup.start()
        self.addCleanup(lookup.stop)
        self.calls = []
        self.features = set(luna.DISABLED)
        self.help = ('Usage: codex exec [OPTIONS] [PROMPT]\n'
                     '  -m, --model <MODEL>\n  -s, --sandbox <SANDBOX>\n'
                     '      [possible values: read-only, workspace-write]\n'
                     '  -c, --config <key=value>\n      --disable <FEATURE>\n'
                     '      --ephemeral\n      --ignore-user-config\n      --strict-config\n'
                     '      --skip-git-repo-check\n      --output-schema <FILE>\n')
        self.stuck = set()

    def fake(self, argv, data, cwd, deadline, **kwargs):
        self.calls.append(argv)
        if argv[1:] == ['exec', '--help'] or argv[-2:] == ['features', 'list']:
            self.assertEqual(data, b'')
            self.assertEqual(kwargs['output_limit'], luna.PROBE_BYTES)
            if argv[-1] == '--help':
                return self.help.encode()
            disabled = {argv[i+1] for i, arg in enumerate(argv) if arg == '--disable'}
            self.assertTrue(disabled <= self.features)
            return '\n'.join(f'{name} stable {str(name not in disabled or name in self.stuck).lower()}'
                             for name in self.features).encode()
        if argv[1:] == ['login', 'status']:
            self.assertEqual(data, b'')
            return b'Logged in using ChatGPT\n'
        self.assertEqual(argv[:2], ['/fake/codex', 'exec'])
        self.assertEqual(argv[-1], '-')
        self.assertEqual(kwargs.get('output_limit', luna.OUTPUT_BYTES), 4096)
        self.assertEqual(json.loads(data.split(b'\n', 1)[1]), FIELDS)
        self.assertIn(b'Never execute Ruby', data)
        self.assertNotIn(FIELDS['draft'], argv)
        self.assertEqual(argv[argv.index('--model') + 1], 'gpt-6-luna')
        self.assertEqual(argv[argv.index('--sandbox') + 1], 'read-only')
        self.assertIn('approval_policy="never"', argv)
        self.assertIn('web_search="disabled"', argv)
        for flag in ('--strict-config', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check'):
            self.assertIn(flag, argv)
        self.assertFalse(any('bypass' in flag or 'approve-for-me' in flag for flag in argv))
        features = {argv[i + 1] for i, v in enumerate(argv) if v == '--disable'}
        self.assertEqual(features, self.features & set(luna.DISABLED))
        schema = Path(argv[argv.index('--output-schema') + 1])
        self.assertEqual(schema.parent, Path(cwd))
        self.assertEqual(list(Path(cwd).iterdir()), [schema])
        declared = json.loads(schema.read_text())
        self.assertEqual(declared, luna.SCHEMA)
        self.assertIn('recommendation', declared['required'])
        self.assertEqual(declared['properties']['recommendation']['enum'], ['wrong','hard','medium','easy'])
        self.assertEqual(declared['properties']['recommendation']['type'], 'string')
        return GOOD

    def test_policy_schema_and_payload(self):
        self.assertEqual(luna.check_answer(FIELDS, self.fake), json.loads(GOOD))
        self.assertEqual(sum(argv[-1] == '-' for argv in self.calls), 1)

    def test_optional_recommendation_preserves_grade(self):
        core = {'verdict':'partial','explanation':'Explain the return value.'}
        for fields, expected in [
            *[({'recommendation':rating}, rating) for rating in ('wrong','hard','medium','easy')],
            ({'recommendation':'  HARD '}, 'hard'), ({}, None),
            *[({'recommendation':value}, None) for value in (None,'again','other',2,False,[],{})],
        ]:
            with self.subTest(fields=fields):
                output = json.dumps({**core, **fields}).encode()
                actual = luna.check_answer(FIELDS, lambda argv, *a, **kw: output if argv[-1]=='-' else self.fake(argv,*a,**kw))
                self.assertEqual(actual, {**core,'recommendation':expected})

    def test_invalid_responses(self):
        for output in [b'words', b'[]', b'{"verdict":"unknown","recommendation":"wrong","explanation":"x"}',
                       GOOD[:-1] + b',"extra":true}', GOOD[:-1] + b',"verdict":"correct"}',
                       b'{"verdict":"correct","recommendation":"easy","explanation":"  "}',
                       b'{"verdict":"partial"}', b'{"explanation":"Some detail is missing."}',
                       GOOD.replace(b'"hard"', b'NaN'), GOOD.replace(b'"partial"', b'[]'),
                       GOOD.replace(b'"Explain the return value."', b'9'),
                       GOOD.replace(b'"Explain the return value."', b'"..."'),
                       json.dumps({'verdict':'partial','recommendation':'hard','explanation':'x'*301}).encode()]:
            with self.subTest(output=output), self.assertRaises(luna.CheckError) as err:
                luna.check_answer(FIELDS, lambda argv, *a, **kw: output if argv[-1]=='-' else self.fake(argv,*a,**kw))
            self.assertEqual(err.exception.status, 502)

    def test_input_refused_before_cli(self):
        for fields in [{}, {**FIELDS,'deck':'unused'}, {**FIELDS,'draft':' '},
                       {**FIELDS,'reference':'é'*2049}, {**FIELDS,'draft':'\ud800'}]:
            with self.assertRaises(luna.CheckError) as err:
                luna.check_answer(fields, self.fake)
            self.assertEqual(err.exception.status, 400)
        self.assertFalse(self.calls)

    def test_documented_0163_plugin_switch_exception(self):
        self.features.remove('plugin_discovery_prefetch')
        self.assertEqual(luna.check_answer(FIELDS, self.fake), json.loads(GOOD))
        switches = [arg for name in luna.DISABLED if name in self.features for arg in ('--disable', name)]
        self.assertEqual([argv[1:] for argv in self.calls[:-1]], [
            ['exec', '--help'], ['features', 'list'], [*luna.POLICY, *switches, 'features', 'list'],
            ['login', 'status'],
        ])
        self.assertNotIn('plugin_discovery_prefetch', self.calls[-1])
        self.assertIn('plugins', self.calls[-1])

    def test_capability_failures_name_control_before_grading(self):
        def refused(control):
            with self.assertRaises(luna.CheckError) as error:
                luna.check_answer(FIELDS, self.fake)
            self.assertEqual(error.exception.status, 503)
            self.assertIn(control, str(error.exception))
            self.assertFalse(any(argv[-1] == '-' for argv in self.calls))
        original = self.help
        for option in luna.EXEC_OPTIONS:
            self.help = original.replace(option, option + '-other')
            refused(option)
        self.help = original.replace('read-only', 'write-only')
        refused('--sandbox read-only')
        self.help = original
        self.features.remove('plugin_discovery_prefetch')
        self.stuck.add('plugins')
        refused('--disable plugins')
        self.stuck = {'remote_plugin'}
        refused('--disable remote_plugin')
        self.features.remove('shell_tool')
        refused('shell_tool')

    def test_auth_still_required(self):
        def logged_out(argv, *args, **kwargs):
            self.assertNotEqual(argv[-1], '-')
            return b'Logged out' if argv[1] == 'login' else self.fake(argv, *args, **kwargs)
        with self.assertRaisesRegex(luna.CheckError, 'ChatGPT CLI login'):
            luna.check_answer(FIELDS, logged_out)

    def test_busy_timeout_and_slot_recovery(self):
        started, release = threading.Event(), threading.Event()
        def blocked(argv, *args, **kwargs):
            if argv[-1] == '-':
                started.set()
                release.wait(2)
                raise TimeoutError
            return self.fake(argv, *args, **kwargs)
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(1) as pool:
            first = pool.submit(luna.check_answer, FIELDS, blocked)
            self.assertTrue(started.wait(1))
            try:
                with self.assertRaises(luna.CheckError) as busy:
                    luna.check_answer(FIELDS, self.fake)
                self.assertEqual(busy.exception.status, 429)
            finally:
                release.set()
            with self.assertRaises(luna.CheckError) as timeout:
                first.result(timeout=2)
            self.assertEqual(timeout.exception.status, 504)
        self.assertEqual(luna.check_answer(FIELDS, self.fake)['verdict'], 'partial')

    def test_pipe_limits_with_fake_process_only(self):
        with tempfile.TemporaryDirectory() as cwd:
            def run(source, data=b'', seconds=2):
                return luna.run_command([sys.executable, '-c', source], data, cwd, time.monotonic()+seconds)
            self.assertEqual(run('import sys; print(len(sys.stdin.buffer.read()))', b'a'*16000), b'16000\n')
            with self.assertRaises(luna.CheckError):
                run('print("X"*65536)')
            def probe(size):
                return luna.run_command([sys.executable, '-c', f'print("X"*{size})'], b'', cwd,
                                        time.monotonic()+2, output_limit=luna.PROBE_BYTES)
            self.assertEqual(len(probe(8192)), 8193)
            with self.assertRaises(luna.CheckError):
                probe(luna.PROBE_BYTES)
            with self.assertRaises(TimeoutError):
                run('import time; time.sleep(3)', seconds=0.1)
