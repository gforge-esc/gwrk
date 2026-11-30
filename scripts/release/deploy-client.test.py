import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('deploy_client', Path(__file__).with_name('deploy-client.py'))
client = importlib.util.module_from_spec(spec)
spec.loader.exec_module(client)

SHA = 'a' * 40
HASH = 'b' * 64
REQUEST = {'releaseTag': 'cli-v1.6.0-beta.6', 'sourceCommit': SHA, 'archiveSha256': HASH, 'runId': '12345'}

class DeploymentPolicyTests(unittest.TestCase):
    def test_actions_attempts_get_distinct_replayable_deployment_ids(self):
        self.assertEqual(client.deployment_id('12345', '1'), '123450001')
        self.assertEqual(client.deployment_id('12345', '2'), '123450002')
        self.assertNotEqual(client.deployment_id('12345', '12'), client.deployment_id('123451', '2'))

    def test_deployment_id_rejects_ambiguous_or_overflowing_attempts(self):
        for run, attempt in [('01', '1'), ('1', '0'), ('1', '10000'), ('9'*17, '1'), ('1', ';id')]:
            with self.subTest(run=run, attempt=attempt), self.assertRaises(client.DeploymentError):
                client.deployment_id(run, attempt)

    def test_rejects_shell_input_and_invalid_identity(self):
        for field, bad in [('releaseTag', 'cli-v1.2.3;id'), ('releaseTag', 'cli-v1.2.3\n'), ('sourceCommit', 'a'*39), ('archiveSha256', '../private'), ('runId', '123;id')]:
            with self.subTest(field=field, bad=bad), self.assertRaises(client.DeploymentError):
                client.validate_request({**REQUEST, field: bad})
        self.assertEqual(client.validate_request(REQUEST), REQUEST)

    def test_rejects_wrong_manifest_sha_and_stale_source(self):
        facts = {'workflowCommit': SHA, 'mainCommit': SHA, 'tagCommit': SHA, 'manifest': {'commitSha': SHA, 'version': '1.6.0-beta.6', 'tarballSha256': HASH}, 'checksum': HASH + '  gwrk-cli-v1.6.0-beta.6.tgz\n', 'draft': False}
        client.verify_release(REQUEST, facts)
        for field in ['workflowCommit', 'mainCommit', 'tagCommit']:
            with self.subTest(field=field), self.assertRaises(client.DeploymentError):
                client.verify_release(REQUEST, {**facts, field: 'c'*40})
        with self.assertRaises(client.DeploymentError):
            client.verify_release(REQUEST, {**facts, 'manifest': {**facts['manifest'], 'commitSha': 'c'*40}})
        with self.assertRaises(client.DeploymentError):
            client.verify_release(REQUEST, {**facts, 'checksum': 'c'*64 + '  gwrk-cli-v1.6.0-beta.6.tgz\n'})

    def test_requires_both_required_source_ci_jobs(self):
        jobs = [{'name': 'ci (20)', 'conclusion': 'success'}, {'name': 'ci (22)', 'conclusion': 'success'}]
        self.assertTrue(client.required_ci_passed(jobs))
        self.assertFalse(client.required_ci_passed(jobs[:1]))
        self.assertFalse(client.required_ci_passed([jobs[0], {**jobs[1], 'conclusion': 'failure'}]))

    def test_ci_wait_rejects_failed_run_and_never_accepts_foreign_scope(self):
        run = {'id': 10, 'head_sha': SHA, 'head_branch': 'main', 'event': 'push', 'head_repository': {'full_name': client.REPO}, 'status': 'completed', 'conclusion': 'failure'}
        with patch.object(client, 'gh', return_value={'workflow_runs': [run]}):
            with self.assertRaisesRegex(client.DeploymentError, 'SOURCE_CI_FAILED'):
                client.wait_for_ci(SHA)
        clock = [0]
        def sleep(seconds):
            clock[0] += seconds
        with patch.object(client, 'gh', return_value={'workflow_runs': [{**run, 'conclusion': 'success', 'head_sha': 'c'*40}]}):
            with self.assertRaisesRegex(client.DeploymentError, 'SOURCE_CI_TIMEOUT'):
                client.wait_for_ci(SHA, timeout=20, now=lambda: clock[0], sleep=sleep)

    def test_receipt_cannot_change_identity_or_include_private_fields(self):
        receipt = {**REQUEST, 'ok': True, 'state': 'complete', 'activeSlot': 'green', 'activeVersion': '1.6.0-beta.6', 'checks': dict.fromkeys(client.CHECKS, True)}
        self.assertEqual(client.validate_receipt(receipt, REQUEST), receipt)
        failed = {**receipt, 'ok': False, 'state': 'blocked', 'error': 'PRIVATE_HOUSEHOLD_SENTINEL'}
        self.assertEqual(client.validate_receipt(failed, REQUEST)['error'], 'HOST_REPORTED_FAILURE')
        self.assertEqual(client.validate_receipt({**failed, 'error': 'INTERRUPTED_DEPLOYMENT'}, REQUEST)['error'], 'INTERRUPTED_DEPLOYMENT')
        for changed in [{**receipt, 'runId': '6789'}, {**receipt, 'privatePath': '/private/household'}]:
            with self.assertRaises(client.DeploymentError):
                client.validate_receipt(changed, REQUEST)

    def test_validates_complete_host_checks_and_retains_durable_receipt(self):
        receipt = {**REQUEST, 'ok': True, 'state': 'complete', 'activeSlot': 'green', 'activeVersion': '1.6.0-beta.6', 'checks': dict.fromkeys(client.CHECKS, True)}
        for checks in [{}, {**receipt['checks'], 'verify': False}, {**receipt['checks'], 'private_household': True}]:
            with self.assertRaises(client.DeploymentError):
                client.validate_receipt({**receipt, 'checks': checks}, REQUEST)
        with self.assertRaises(client.DeploymentError):
            client.validate_receipt({**receipt, 'activeVersion': '1.5.0'}, REQUEST)
        with self.assertRaises(client.DeploymentError):
            client.validate_receipt({**receipt, 'activeSlot': None}, REQUEST)
        sent = []
        def aws(args):
            sent.append(args)
            if args[0] == 'send-command':
                return {'Command': {'CommandId': '11111111-1111-1111-1111-111111111111'}}
            return {'Status': 'Success', 'StandardOutputContent': json.dumps(receipt), 'StandardErrorContent': 'PRIVATE_ERROR_SENTINEL'}
        with tempfile.TemporaryDirectory() as directory:
            self.assertEqual(client.deploy(REQUEST, Path(directory), aws), receipt)
            saved = (Path(directory) / 'deployment-receipt.json').read_text()
            self.assertNotIn('PRIVATE_ERROR_SENTINEL', saved)
            self.assertEqual(json.loads(saved)['state'], 'complete')
        self.assertEqual(len(sent), 2)

    def test_stale_deploy_records_failure_without_any_aws_call(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            client.save(directory, 'deployment-request.json', REQUEST)
            client.save(directory, 'deployment-receipt.json', {**REQUEST, 'ok': False, 'state': 'preflight_complete'})
            with patch.object(client.sys, 'argv', ['deploy-client.py', 'deploy', '--receipt-dir', str(directory)]), patch.object(client, 'gh', return_value={'object': {'sha': 'c'*40}}), patch.object(client, 'deploy') as deploy:
                self.assertEqual(client.main(), 1)
                deploy.assert_not_called()
            receipt = json.loads((directory / 'deployment-receipt.json').read_text())
            self.assertEqual(receipt['state'], 'blocked')
            self.assertEqual(receipt['error'], 'STALE_RELEASE_SOURCE')

    def test_timeout_preserves_command_and_never_resends(self):
        sent = []
        clock = [0]
        def aws(args):
            sent.append(args)
            if args[0] == 'send-command':
                return {'Command': {'CommandId': '11111111-1111-1111-1111-111111111111'}}
            return {'Status': 'InProgress'}
        def sleep(seconds):
            clock[0] += seconds
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(client.DeploymentError, 'POLL_TIMEOUT'):
                client.deploy(REQUEST, Path(directory), aws, lambda: clock[0], sleep, timeout=30)
            receipt = json.loads((Path(directory) / 'deployment-receipt.json').read_text())
            self.assertEqual(receipt['commandId'], '11111111-1111-1111-1111-111111111111')
            self.assertEqual(receipt['state'], 'recovery_required')
        self.assertEqual(sum(args[0] == 'send-command' for args in sent), 1)
        serialized = json.dumps(sent[0])
        self.assertIn('GwrkDeployRelease', serialized)
        self.assertIn('i-0e1e1453967c7c1c8', serialized)
        self.assertNotIn('AWS-RunShellScript', serialized)

if __name__ == '__main__':
    unittest.main()
