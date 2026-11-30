from contextlib import closing
import importlib.util
import json
from pathlib import Path
import tempfile
import sqlite3
from unittest.mock import patch
import unittest

spec = importlib.util.spec_from_file_location('bootstrap', Path(__file__).with_name('bootstrap-host.py'))
bootstrap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bootstrap)
REQUEST = {'releaseTag': 'cli-v1.6.0-beta.7', 'sourceCommit': 'a'*40, 'archiveSha256': 'b'*64, 'runId': '123'}

class FakeHost:
    def __init__(self, failure=None, pending=False):
        self.events = []
        self.failure = failure
        self.pending = pending
    def snapshot(self):
        self.events.append('snapshot')
        return {'legacyVersion': '1.6.0-beta.6', 'pointers': {'current': 'releases/1.6.0-beta.6', 'previous': None}}
    def step(self, name, request, snapshot):
        self.events.append(name)
        if name == 'stop_legacy' and self.pending:
            raise bootstrap.Pending()
        if name == self.failure:
            raise RuntimeError('synthetic private error')
    def recover(self, snapshot):
        self.events.extend(['drain_blue', 'drain_green'])
        if self.failure == 'recovery':
            raise RuntimeError('not drained')
        self.events.extend(['stop_slots', 'restore_gateway', 'start_legacy'])

class BootstrapTests(unittest.TestCase):
    def test_orders_quiescence_before_backup_and_activation(self):
        with tempfile.TemporaryDirectory() as root:
            journal = Path(root) / 'journal.json'
            host = FakeHost()
            result = bootstrap.bootstrap(REQUEST, host, journal)
            self.assertTrue(result['ok'])
            self.assertLess(host.events.index('stop_legacy'), host.events.index('backup_database'))
            self.assertLess(host.events.index('backup_database'), host.events.index('start_slots'))
            self.assertLess(host.events.index('ready_slots'), host.events.index('promote_blue'))
            self.assertLess(host.events.index('verify'), host.events.index('commit'))
            before = list(host.events)
            self.assertEqual(bootstrap.bootstrap(REQUEST, host, journal), result)
            self.assertEqual(host.events, before)
    def test_pending_stop_is_retryable_without_killing_or_rolling_back(self):
        with tempfile.TemporaryDirectory() as root:
            journal = Path(root) / 'journal.json'
            host = FakeHost(pending=True)
            with self.assertRaises(bootstrap.Pending):
                bootstrap.bootstrap(REQUEST, host, journal)
            self.assertNotIn('backup_database', host.events)
            self.assertNotIn('start_legacy', host.events)
            host.pending = False
            self.assertTrue(bootstrap.bootstrap(REQUEST, host, journal)['ok'])
            self.assertEqual(host.events.count('snapshot'), 1)
    def test_failed_candidate_drains_both_before_legacy_restore_and_never_restores_db(self):
        with tempfile.TemporaryDirectory() as root:
            host = FakeHost(failure='verify')
            result = bootstrap.bootstrap(REQUEST, host, Path(root) / 'journal.json')
            self.assertEqual(result['state'], 'rolled_back')
            self.assertLess(host.events.index('drain_green'), host.events.index('start_legacy'))
            self.assertNotIn('restore_database', host.events)
            self.assertNotIn('synthetic', json.dumps(result))
    def test_interrupted_start_recovers_and_foreign_request_cannot_replace_journal(self):
        with tempfile.TemporaryDirectory() as root:
            journal = Path(root) / 'journal.json'
            bootstrap.persist(journal, {'request': REQUEST, 'snapshot': {'legacyVersion': '1.6.0-beta.6'}, 'done': [], 'phase': 'start_slots'})
            host = FakeHost()
            self.assertEqual(bootstrap.bootstrap(REQUEST, host, journal)['state'], 'rolled_back')
            self.assertNotIn('start_slots', host.events)
            with self.assertRaises(RuntimeError):
                bootstrap.bootstrap({**REQUEST, 'runId': '124'}, host, journal)
    def test_failed_recovery_blocks_legacy_restart(self):
        with tempfile.TemporaryDirectory() as root:
            journal = Path(root) / 'journal.json'
            bootstrap.persist(journal, {'request': REQUEST, 'snapshot': {}, 'done': [], 'phase': 'promote_blue'})
            host = FakeHost(failure='recovery')
            self.assertEqual(bootstrap.bootstrap(REQUEST, host, journal)['state'], 'recovery_required')
            self.assertNotIn('start_legacy', host.events)
    def test_requires_exact_migration_digest_inventory(self):
        migrations = [{'name': '001-schema.sql', 'sha256': 'c'*64}]
        bootstrap.same_schema(migrations, migrations, migrations)
        for changed in [[], [{**migrations[0], 'sha256': 'd'*64}], migrations * 2]:
            with self.assertRaises(RuntimeError):
                bootstrap.same_schema(migrations, changed, migrations)
    def test_common_environment_preserves_bytes_and_root_group_metadata(self):
        with tempfile.TemporaryDirectory() as root:
            target = Path(root) / 'hosted.env'
            original = b'PRIVATE_VALUE="keep $literal"\r\nEMPTY=\r\n'
            with patch.object(bootstrap.os, 'chown') as ownership:
                bootstrap.write_common_environment(original, target, 1234)
            self.assertEqual(target.read_bytes(), original)
            self.assertEqual(target.stat().st_mode & 0o777, 0o640)
            self.assertEqual(ownership.call_args.args[1:], (0, 1234))

    def test_quiescent_backup_preserves_wal_data_and_never_overwrites_after_new_writes(self):
        with tempfile.TemporaryDirectory() as root:
            source = Path(root) / 'live.sqlite'
            target = Path(root) / 'quiescent.sqlite'
            with closing(sqlite3.connect(source)) as db:
                db.execute('PRAGMA journal_mode=WAL')
                db.execute('CREATE TABLE evidence (id INTEGER)')
                db.execute('INSERT INTO evidence VALUES (1)')
                db.commit()
                with self.assertRaisesRegex(RuntimeError, 'LEGACY_NOT_QUIESCENT'):
                    bootstrap.backup_database(source, target, False)
                self.assertFalse(target.exists())
                bootstrap.backup_database(source, target, True)
                db.execute('INSERT INTO evidence VALUES (2)')
                db.commit()
                bootstrap.backup_database(source, target, True)
                self.assertEqual(db.execute('SELECT count(*) FROM evidence').fetchone()[0], 2)
            with closing(sqlite3.connect(target)) as saved:
                self.assertEqual(saved.execute('SELECT count(*) FROM evidence').fetchone()[0], 1)
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)

    def test_snapshot_intent_survives_interruption_without_replacing_identity(self):
        with tempfile.TemporaryDirectory() as root:
            journal = Path(root) / 'journal.json'
            host = FakeHost()
            with patch.object(host, 'snapshot', side_effect=InterruptedError()):
                with self.assertRaises(InterruptedError):
                    bootstrap.bootstrap(REQUEST, host, journal)
            self.assertIsNone(json.loads(journal.read_text())['snapshot'])
            self.assertTrue(bootstrap.bootstrap(REQUEST, host, journal)['ok'])

    def test_gateway_effect_preserves_parsed_auth_without_real_container_operations(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            saved = root / 'saved'
            saved.mkdir()
            original = {'http': {'routers': {'api': {'middlewares': ['auth']}}, 'middlewares': {'browser': {'forwardAuth': {'address': 'http://127.0.0.1:4180/auth'}}}}, 'tls': {'certificates': [{'certFile': '/private/tls/cert', 'keyFile': '/private/tls/key'}]}}
            compose = {'services': {'traefik': {'command': ['--providers.file.watch=false']}, 'oauth2-proxy': {'environment': {'PRIVATE': 'keep'}}}}
            yaml = root / 'dynamic.yaml'
            yaml.write_text('original-byte-snapshot')
            target = root / 'dynamic.json'
            compose_file = root / 'compose.yaml'
            compose_file.write_text('compose-byte-snapshot')
            host = bootstrap.SystemHost.__new__(bootstrap.SystemHost)
            host.saved = saved
            host.parse_yaml = lambda path: original if path.name == 'dynamic.yaml' else compose
            host.run = lambda args: b'["--providers.file.watch=false"]'
            recreates = []
            host.recreate_gateway = lambda: recreates.append(True)
            with patch.object(bootstrap, 'YAML', yaml), patch.object(bootstrap, 'COMPOSE', compose_file), patch.dict(bootstrap.CONFIG, gatewayFile=str(target)):
                host.gateway(REQUEST, {})
            self.assertEqual(json.loads(target.read_text()), original)
            self.assertEqual(json.loads(compose_file.read_text())['services']['oauth2-proxy'], compose['services']['oauth2-proxy'])
            self.assertEqual(yaml.with_suffix('.yaml.bootstrap-original').read_text(), 'original-byte-snapshot')
            self.assertEqual(recreates, [True])

    def test_real_recovery_adapter_proves_both_drains_before_restarting_legacy(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            saved = root / 'saved'
            saved.mkdir()
            (saved / 'legacy.service').write_text('original-unit')
            (saved / 'compose.yaml').write_text('original-compose')
            (saved / 'dynamic.yaml').write_text('original-auth')
            releases = root / 'release'
            releases.mkdir()
            yaml = root / 'dynamic.yaml'
            compose = root / 'compose.yaml'
            compose.write_text('new-compose')
            gateway = root / 'dynamic.json'
            gateway.write_text('{}')
            host = bootstrap.SystemHost.__new__(bootstrap.SystemHost)
            host.saved, host.release, host.root = saved, releases, root
            events = []
            states = {'gwrk-blue.service': 'active', 'gwrk-green.service': 'active', bootstrap.LEGACY: 'inactive'}
            host.unit_state = lambda unit: states[unit]
            class Owner:
                def slot_status(self, slot):
                    return {'state': 'active'}
                def drain(self, slot):
                    events.append('drain_' + slot)
                def control(self, slot, action):
                    return {'state': 'drained'}
            host.owner = lambda: Owner()
            def run(args, **kwargs):
                events.append(' '.join(args))
                return b'fixture-unit enabled'
            host.run = run
            host.recreate_gateway = lambda: events.append('restore_gateway')
            real_copy = bootstrap.shutil.copyfile
            def safe_copy(source, target):
                if str(target).startswith('/etc/'):
                    events.append('restore_legacy_unit')
                else:
                    real_copy(source, target)
            with patch.object(bootstrap, 'YAML', yaml), patch.object(bootstrap, 'COMPOSE', compose), patch.dict(bootstrap.CONFIG, gatewayFile=str(gateway)), patch.object(bootstrap.shutil, 'copyfile', side_effect=safe_copy):
                host.recover({'pointers': {'current': 'releases/1.6.0-beta.6', 'previous': None}, 'legacyEnabled': 'enabled'})
            self.assertLess(events.index('drain_blue'), events.index('restore_legacy_unit'))
            self.assertLess(events.index('drain_green'), events.index('restore_legacy_unit'))
            self.assertLess(events.index('drain_green'), events.index('systemctl start ' + bootstrap.LEGACY))
            self.assertFalse(any('kill' in event.lower() for event in events))
            self.assertEqual(yaml.read_text(), 'original-auth')

    def test_gateway_conversion_preserves_auth_and_changes_only_watch(self):
        gateway = {'tls': {'certificates': [{'certFile': '/tls/cert'}]}, 'http': {'routers': {'api': {'middlewares': ['auth']}}, 'services': {'origin': {'loadBalancer': {'servers': [{'url': 'http://127.0.0.1:18790'}]}}}}}
        compose = {'services': {'traefik': {'command': ['--providers.file.watch=false', '--other=unchanged']}, 'oauth2-proxy': {'environment': {'PRIVATE': 'unchanged'}}}}
        result = bootstrap.watch_compose(compose)
        self.assertEqual(result['services']['oauth2-proxy'], compose['services']['oauth2-proxy'])
        self.assertEqual(result['services']['traefik']['command'], ['--providers.file.watch=true', '--other=unchanged'])
        self.assertEqual(compose['services']['traefik']['command'][0], '--providers.file.watch=false')
        with self.assertRaises(RuntimeError):
            bootstrap.watch_compose({'services': {'traefik': {'command': []}}})

if __name__ == '__main__':
    unittest.main()
