import importlib.util
from pathlib import Path
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location('deploy_controller', Path(__file__).parents[2] / 'deploy/blue-green/controller.py')
module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(module)


class Host:
    def __init__(self, fail=None):
        self.states = {'blue': 'active', 'green': 'stopped'}
        self.traffic = 'blue'
        self.fail = fail
        self.writes = ['accepted-before-deploy']
        self.calls = []

    def snapshot(self):
        return {'activeSlot': self.traffic, 'activeVersion': '1.6.0-beta.6'}

    def step(self, name, *args):
        self.calls.append(name)
        if self.fail == name:
            raise RuntimeError('injected failure')
        if name == 'start':
            self.states[args[0]] = 'standby'
        if name == 'drain':
            self.states[args[0]] = 'drained'
        if name == 'promote':
            if 'active' in self.states.values():
                raise RuntimeError('two owners')
            self.states[args[0]] = 'active'
        if name == 'switch':
            self.traffic = args[0]
            self.writes.append('accepted-after-switch')

    def recover(self, old, new, snapshot=None):
        self.calls.append('recover')
        self.states[new] = 'standby'
        self.states[old] = 'active'
        self.traffic = old


class ControllerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.journal = Path(self.temp.name) / 'journal.json'
        self.request = dict(releaseTag='cli-v1.6.0-beta.7', sourceCommit='a' * 40, archiveSha256='b' * 64, runId='123')

    def tearDown(self):
        self.temp.cleanup()

    def test_success_never_has_two_effects_owners(self):
        host = Host()
        receipt = module.deploy(self.request, host, self.journal)
        self.assertTrue(receipt['ok'])
        self.assertEqual(host.states, {'blue': 'drained', 'green': 'active'})
        self.assertLess(host.calls.index('compatibility'), host.calls.index('start'))
        self.assertLess(host.calls.index('drain'), host.calls.index('promote'))
        self.assertLess(host.calls.index('promote'), host.calls.index('switch'))

    def test_schema_change_cannot_touch_live_runtime(self):
        host = Host('compatibility')
        receipt = module.deploy(self.request, host, self.journal)
        self.assertFalse(receipt['ok'])
        self.assertNotIn('drain', host.calls)
        self.assertNotIn('start', host.calls)
        self.assertEqual(host.states['blue'], 'active')

    def test_live_probe_failure_rolls_back_without_restoring_database(self):
        host = Host('verify')
        receipt = module.deploy(self.request, host, self.journal)
        self.assertEqual(receipt['state'], 'rolled_back')
        self.assertEqual(host.traffic, 'blue')
        self.assertIn('accepted-after-switch', host.writes)

    def test_each_mutation_failure_recovers_old_owner(self):
        for point in ['start', 'ready', 'drain', 'promote', 'switch', 'verify', 'commit']:
            with self.subTest(point=point):
                journal = self.journal.with_name(point + '.json')
                host = Host(point)
                receipt = module.deploy(self.request, host, journal)
                self.assertFalse(receipt['ok'])
                self.assertEqual(host.states['blue'], 'active')
                self.assertEqual(host.traffic, 'blue')

    def test_completed_retry_does_not_redeploy(self):
        host = Host()
        first = module.deploy(self.request, host, self.journal)
        calls = host.calls.copy()
        self.assertEqual(module.deploy(self.request, host, self.journal), first)
        self.assertEqual(host.calls, calls)

    def test_new_actions_attempt_can_retry_a_completed_safe_rollback(self):
        host = Host('drain')
        first = dict(self.request, runId='1230001')
        self.assertEqual(module.deploy(first, host, self.journal)['state'], 'rolled_back')
        host.fail = None
        second = dict(self.request, runId='1230002')
        self.assertTrue(module.deploy(second, host, self.journal)['ok'])
        calls = host.calls.copy()
        self.assertTrue(module.deploy(second, host, self.journal)['ok'])
        self.assertEqual(host.calls, calls)

    def test_foreign_request_cannot_overwrite_unfinished_journal(self):
        import json
        self.journal.write_text(json.dumps({'request': self.request, 'old': 'blue', 'new': 'green', 'phase': 'switch'}))
        host = Host()
        other = dict(self.request, runId='124')
        with self.assertRaisesRegex(RuntimeError, 'unfinished'):
            module.deploy(other, host, self.journal)
        self.assertEqual(host.calls, [])

    def test_interrupted_same_run_recovers_before_retry(self):
        import json
        self.journal.write_text(json.dumps({'request': self.request, 'old': 'blue', 'new': 'green', 'phase': 'switch'}))
        host = Host()
        receipt = module.deploy(self.request, host, self.journal)
        self.assertFalse(receipt['ok'])
        self.assertEqual(receipt['state'], 'rolled_back')
        self.assertEqual(host.calls, ['recover'])

    def test_invalid_identity_is_rejected_before_host_access(self):
        for field, value in [('releaseTag', 'cli-v1;touch /tmp/bad'), ('sourceCommit', 'HEAD'), ('runId', '-1'), ('archiveSha256', 'b' * 63)]:
            with self.subTest(field=field), self.assertRaises(ValueError):
                module.deploy(dict(self.request, **{field: value}), Host(), self.journal)

    def test_recovery_required_retry_recovers_without_redeploy(self):
        import json
        self.journal.write_text(json.dumps({'request': self.request, 'old': 'blue', 'new': 'green',
            'phase': 'verify', 'receipt': dict(self.request, ok=False, state='recovery_required', checks={})}))
        host = Host()
        result = module.deploy(self.request, host, self.journal)
        self.assertEqual(result['state'], 'rolled_back')
        self.assertEqual(host.calls, ['recover'])


if __name__ == '__main__':
    unittest.main()
