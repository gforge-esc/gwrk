from contextlib import closing
import importlib.util
import json
from pathlib import Path
import tempfile
import sqlite3
import hashlib
import os
import signal
import subprocess
import sys
import threading
import time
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
    def test_invalid_gateway_target_stops_launcher_before_any_mutation(self):
        for target in ['/opt/gwrk/gateway/traefik/dynamic.json', str(bootstrap.YAML)]:
            with patch.dict(bootstrap.CONFIG, gatewayFile=target), patch.object(Path, 'mkdir', side_effect=AssertionError('mutation before gateway validation')):
                with self.assertRaisesRegex(RuntimeError, 'UNSUPPORTED_GATEWAY_FILE_FORMAT'):
                    bootstrap._launch_locked({}, Path('/unused-source'))

    def test_fresh_launch_preserves_unknown_gateway_files_and_dangling_links(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            target = root / 'deployment.yaml'
            real_exists = Path.exists
            def controlled_exists(path):
                return False if str(path) == '/etc/gwrk/deploy.json' else real_exists(path)
            for dangling in (False, True):
                if dangling:
                    target.unlink()
                    target.symlink_to('unrelated-missing-route')
                else:
                    target.write_text('unowned-route')
                with patch.dict(bootstrap.CONFIG, journalRoot=str(root / 'journal'), binRoot=str(root / 'bundle'), gatewayFile=str(target)), patch.object(bootstrap, 'trusted_path', side_effect=lambda path, **kwargs: path), patch.object(Path, 'exists', controlled_exists):
                    with self.assertRaisesRegex(RuntimeError, 'GATEWAY_TARGET_ALREADY_EXISTS'):
                        bootstrap._launch_locked({}, root / 'unused-source')
                self.assertFalse((root / 'journal/bootstrap-request.json').exists())
                self.assertFalse((root / 'bundle').exists())
                if dangling:
                    self.assertTrue(target.is_symlink())
                    self.assertEqual(target.readlink(), Path('unrelated-missing-route'))
                else:
                    self.assertEqual(target.read_text(), 'unowned-route')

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
    def test_atomic_snapshot_copy_cannot_publish_partial_original(self):
        with tempfile.TemporaryDirectory() as root:
            source, target = Path(root) / 'original', Path(root) / 'saved'
            source.write_bytes(b'complete original auth configuration')
            def interrupted(source_stream, target_stream):
                target_stream.write(source_stream.read(3))
                raise InterruptedError('owned fixture interruption')
            with patch.object(bootstrap.shutil, 'copyfileobj', side_effect=interrupted):
                with self.assertRaises(InterruptedError):
                    bootstrap.atomic_snapshot_copy(source, target)
            self.assertFalse(target.exists())
            digest = bootstrap.atomic_snapshot_copy(source, target)
            self.assertEqual(target.read_bytes(), source.read_bytes())
            self.assertEqual(digest, hashlib.sha256(source.read_bytes()).hexdigest())

    def test_metadata_fastpath_rejects_truncated_saved_original_before_any_effect(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            saved = root / 'saved'
            saved.mkdir()
            hashes = {}
            for name in ('legacy.service', 'compose.yaml', 'dynamic.yaml'):
                (saved / name).write_bytes(b'original')
                hashes[name] = hashlib.sha256(b'original').hexdigest()
            bootstrap.persist(saved / 'metadata.json', {'hashes': hashes})
            (saved / 'dynamic.yaml').write_bytes(b'partial')
            host = bootstrap.SystemHost.__new__(bootstrap.SystemHost)
            host.root, host.saved = root, saved
            host.unit_state = lambda unit: self.fail('effects before snapshot validation')
            with self.assertRaisesRegex(RuntimeError, 'SNAPSHOT'):
                host.snapshot()
            with self.assertRaisesRegex(RuntimeError, 'SNAPSHOT'):
                host.recover({'hashes': hashes})

    def test_competing_launchers_cannot_interleave_absent_identity_mutations(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            lock = root / 'deployment.lock'
            request = root / 'request.json'
            entered, release = threading.Event(), threading.Event()
            writes, errors = [], []
            def mutate(job, source):
                if request.exists() and json.loads(request.read_text()) != job:
                    raise RuntimeError('BOOTSTRAP_IDENTITY_CONFLICT')
                writes.append(job)
                bootstrap.persist(request, job)
                entered.set()
                release.wait(3)
            def first():
                try:
                    bootstrap.launch(REQUEST, root, lock_path=lock)
                except BaseException as error:
                    errors.append(error)
            with patch.object(bootstrap, '_launch_locked', side_effect=mutate, create=True):
                thread = threading.Thread(target=first)
                thread.start()
                try:
                    self.assertTrue(entered.wait(1))
                    with self.assertRaises(bootstrap.Pending):
                        bootstrap.launch({**REQUEST, 'runId': '124'}, root, lock_path=lock)
                finally:
                    release.set()
                    thread.join(3)
                self.assertEqual(errors, [])
                self.assertEqual(writes, [REQUEST])
                with self.assertRaisesRegex(RuntimeError, 'IDENTITY_CONFLICT'):
                    bootstrap.launch({**REQUEST, 'runId': '124'}, root, lock_path=lock)
                self.assertEqual(writes, [REQUEST])

    def test_slot_start_rechecks_legacy_quiescence_after_a_reboot_or_retry(self):
        host = bootstrap.SystemHost.__new__(bootstrap.SystemHost)
        events = []
        host.legacy_inactive = lambda: False
        host.stop_legacy = lambda request, snapshot: events.append('quiesce_legacy_again')
        class Owner:
            def start(self, slot, request):
                events.append('start_' + slot)
        host.owner = lambda: Owner()
        host.start_slots(REQUEST, {})
        self.assertEqual(events, ['quiesce_legacy_again', 'start_blue', 'start_green'])
        host.stop_legacy = lambda request, snapshot: (_ for _ in ()).throw(bootstrap.Pending())
        events.clear()
        with self.assertRaises(bootstrap.Pending):
            host.start_slots(REQUEST, {})
        self.assertEqual(events, [])

    def test_pending_systemd_stop_is_reused_without_reissuing_signals(self):
        host = bootstrap.SystemHost.__new__(bootstrap.SystemHost)
        events = []
        host.install_stop_guard = lambda: events.append('safe_guard')
        host.unit_state = lambda unit: 'deactivating'
        host.run = lambda args: self.fail('pending stop must not be reissued')
        with patch.object(bootstrap.time, 'monotonic', side_effect=[0, 31]):
            with self.assertRaises(bootstrap.Pending):
                host.stop_legacy(REQUEST, {})
        self.assertEqual(events, ['safe_guard'])

    def test_legacy_stop_guard_survives_main_term_without_signalling_worker_child(self):
        guard = bootstrap.legacy_stop_guard()
        self.assertIn('KillMode=mixed', guard)
        self.assertIn('SendSIGKILL=no', guard)
        self.assertIn('TimeoutStopSec=infinity', guard)
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            child_code = "import os,signal,sys,time;from pathlib import Path;p=Path(sys.argv[1]);signal.signal(signal.SIGTERM,lambda *_:(p.joinpath('child-term').write_text('bad'),sys.exit(9)));p.joinpath('child-ready').write_text(str(os.getpid()));\nwhile not p.joinpath('release').exists():time.sleep(.01)\np.joinpath('child-done').write_text('complete')"
            parent_code = "import signal,subprocess,sys;signal.signal(signal.SIGTERM,lambda *_:None);child=subprocess.Popen([sys.executable,'-c',sys.argv[2],sys.argv[1]]);sys.exit(child.wait())"
            parent = subprocess.Popen([sys.executable, '-c', parent_code, str(root), child_code], start_new_session=True)
            try:
                deadline = time.monotonic() + 3
                while not (root / 'child-ready').exists() and time.monotonic() < deadline:
                    time.sleep(.01)
                self.assertTrue((root / 'child-ready').exists())
                child_pid = int((root / 'child-ready').read_text())
                # systemd mixed sends initial SIGTERM only to MainPID.
                os.kill(parent.pid, signal.SIGTERM)
                time.sleep(.05)
                os.kill(child_pid, 0)
                self.assertFalse((root / 'child-term').exists())
                (root / 'release').write_text('finish owned work')
                self.assertEqual(parent.wait(timeout=3), 0)
                self.assertTrue((root / 'child-done').exists())
            finally:
                if parent.poll() is None:
                    os.killpg(parent.pid, signal.SIGKILL)
                    parent.wait(timeout=3)

    def test_phase_prerequisites_sync_parent_directory_after_atomic_replacement(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            events = []
            original_replace = bootstrap.os.replace
            def replace(source, target):
                events.append(('replace', Path(target)))
                return original_replace(source, target)
            with patch.object(bootstrap.os, 'replace', side_effect=replace), patch.object(bootstrap, 'sync_directory', side_effect=lambda path: events.append(('sync', Path(path)))), patch.object(bootstrap.os, 'chown'):
                bootstrap.atomic_text(root / 'unit.service', 'safe unit')
                bootstrap.write_common_environment(b'ENV=unchanged\n', root / 'hosted.env', 1234)
            self.assertEqual(events, [('replace', root / 'unit.service'), ('sync', root), ('replace', root / 'hosted.env'), ('sync', root)])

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
                self.assertFalse(Path(str(target) + '-wal').exists())
                self.assertFalse(Path(str(target) + '-shm').exists())
                with closing(sqlite3.connect(target.as_uri() + '?mode=ro', uri=True)) as saved:
                    self.assertEqual(saved.execute('PRAGMA journal_mode').fetchone()[0], 'delete')
                    self.assertEqual(saved.execute('SELECT count(*) FROM evidence').fetchone()[0], 1)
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
            target = root / 'deployment.yaml'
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
            gateway = root / 'deployment.yaml'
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
                if args[:2] == ['systemctl', 'list-unit-files']:
                    return b'gwrk-blue.service enabled enabled\ngwrk-green.service enabled enabled\ngwrk-reconcile.timer enabled enabled\n'
                return b''
            host.run = run
            host.recreate_gateway = lambda: events.append('restore_gateway')
            real_copy = bootstrap.shutil.copyfile
            def safe_copy(source, target):
                if str(target).startswith('/etc/'):
                    events.append('restore_legacy_unit')
                else:
                    real_copy(source, target)
            snapshot = {'pointers': {'current': 'releases/1.6.0-beta.6', 'previous': None}, 'legacyEnabled': 'enabled', 'hashes': {name: bootstrap.file_digest(saved / name) for name in bootstrap.SNAPSHOT_FILES}}
            bootstrap.persist(saved / 'metadata.json', snapshot)
            with patch.object(bootstrap, 'YAML', yaml), patch.object(bootstrap, 'COMPOSE', compose), patch.dict(bootstrap.CONFIG, gatewayFile=str(gateway)), patch.object(bootstrap.shutil, 'copyfile', side_effect=safe_copy):
                host.recover(snapshot)
            self.assertLess(events.index('drain_blue'), events.index('restore_legacy_unit'))
            self.assertLess(events.index('drain_green'), events.index('restore_legacy_unit'))
            self.assertLess(events.index('drain_green'), events.index('systemctl start ' + bootstrap.LEGACY))
            self.assertFalse(any('kill' in event.lower() for event in events))
            self.assertIn('systemctl disable --now gwrk-reconcile.timer', events)
            self.assertIn('systemctl disable gwrk-blue.service gwrk-green.service', events)
            self.assertEqual(yaml.read_text(), 'original-auth')

    def test_stage_failure_recovery_preserves_active_legacy_when_slot_units_are_absent(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            saved = root / 'saved'
            saved.mkdir()
            for name, text in [('legacy.service', 'original-unit'), ('compose.yaml', 'original-compose'), ('dynamic.yaml', 'original-auth')]:
                (saved / name).write_text(text)
            releases = root / 'releases'
            releases.mkdir()
            yaml, compose = root / 'dynamic.yaml', root / 'compose.yaml'
            yaml.write_text('original-auth')
            compose.write_text('original-compose')
            host = bootstrap.SystemHost.__new__(bootstrap.SystemHost)
            host.saved, host.release, host.root = saved, releases, root
            host.unit_state = lambda unit: 'active' if unit == bootstrap.LEGACY else 'inactive'
            events = []
            def run(args, **kwargs):
                events.append(args)
                if args[:2] == ['systemctl', 'list-unit-files']:
                    if args[-1].startswith('gwrk-'):
                        raise RuntimeError('HOST_COMMAND_FAILED')
                    return b'gwrk-runner.service enabled enabled\n'
                return b''
            host.run = run
            host.owner = lambda: self.fail('Absent slots must not receive ownership commands')
            host.recreate_gateway = lambda: self.fail('Unchanged gateway must remain running')
            real_copy = bootstrap.shutil.copyfile
            def safe_copy(source, target):
                if not str(target).startswith('/etc/'):
                    real_copy(source, target)
            snapshot = {'pointers': {'current': None, 'previous': None}, 'legacyEnabled': 'enabled', 'hashes': {name: bootstrap.file_digest(saved / name) for name in bootstrap.SNAPSHOT_FILES}}
            bootstrap.persist(saved / 'metadata.json', snapshot)
            with patch.object(bootstrap, 'YAML', yaml), patch.object(bootstrap, 'COMPOSE', compose), patch.dict(bootstrap.CONFIG, gatewayFile=str(root / 'deployment.yaml')), patch.object(bootstrap.shutil, 'copyfile', side_effect=safe_copy):
                host.recover(snapshot)
            self.assertFalse(any('start' in args or 'stop' in args or 'disable' in args for args in events))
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
