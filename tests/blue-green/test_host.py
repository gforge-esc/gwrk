import importlib.util
import json
from pathlib import Path
import sys
import os
import types
import tempfile
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).parents[2]
sys.path.insert(0, str(ROOT / 'deploy/blue-green'))
from host import Host, run


class HostTests(unittest.TestCase):
    def test_rejects_gateway_formats_traefik_cannot_load_before_effects(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config = root / 'config.json'
            for suffix in ('.json', '.toml', ''):
                config.write_text(json.dumps(dict(journalRoot=str(root), releaseRoot=str(root), gatewayFile=str(root / ('routing' + suffix)), environmentFile=str(root / 'environment'), binRoot=str(root))))
                with patch('host.trusted', side_effect=lambda value, **kwargs: Path(value)):
                    with self.assertRaisesRegex(RuntimeError, 'UNSUPPORTED_GATEWAY_FILE_FORMAT'):
                        Host(config)

    def test_accepts_json_content_in_yaml_routing_files(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for suffix in ('.yaml', '.yml'):
                gateway = root / ('routing' + suffix)
                gateway.write_text('{"http":{"routers":{}}}')
                config = root / 'config.json'
                config.write_text(json.dumps(dict(journalRoot=str(root), releaseRoot=str(root), gatewayFile=str(gateway), environmentFile=str(root / 'environment'), binRoot=str(root))))
                with patch('host.trusted', side_effect=lambda value, **kwargs: Path(value)):
                    self.assertEqual(Host(config).gateway, gateway)

    def test_slot_preserves_existing_provider_keyring_startup_and_paths(self):
        unit = (ROOT / 'deploy/blue-green/slot.service').read_text()
        sections = {}
        section = None
        for line in unit.splitlines():
            if line.startswith('['):
                section = line
                sections[section] = {}
            elif '=' in line:
                name, value = line.split('=', 1)
                sections[section][name] = value.split()
        self.assertIn('gwrk-provider-keyring.service', sections['[Unit]']['After'])
        self.assertIn('gwrk-provider-keyring.service', sections['[Unit]']['Wants'])
        self.assertIn('/run/gwrk-provider', sections['[Service]']['ReadWritePaths'])

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.host = Host.__new__(Host)
        self.host.root = self.root
        self.host.release = self.root / 'releases-root'
        self.host.release.mkdir()
        self.host.gateway = self.root / 'gateway.yaml'
        self.gateway = {'tls': {'options': {'default': {'sniStrict': True}}}, 'http': {
            'routers': {'api': {'middlewares': ['strip-public-identity', 'api-auth-mode']}},
            'services': {'origin': {'loadBalancer': {'servers': [{'url': 'http://127.0.0.1:18790'}]}}},
            'middlewares': {'login-forward-auth': {'forwardAuth': {'address': 'http://127.0.0.1:18790/'}},
                            'api-auth-mode': {'headers': {'customRequestHeaders': {'X-Gwrk-Auth-Mode': 'api_key'}}}}}}
        self.host.gateway.write_text(json.dumps(self.gateway))

    def tearDown(self):
        self.temp.cleanup()

    def test_switch_preserves_all_security_configuration(self):
        self.host.switch('green')
        actual = json.loads(self.host.gateway.read_text())
        self.assertEqual(actual['http']['services']['origin']['loadBalancer']['servers'], [{'url': 'http://127.0.0.1:18791'}])
        self.assertEqual(actual['http']['middlewares']['login-forward-auth']['forwardAuth']['address'], 'http://127.0.0.1:18791/')
        actual['http']['services']['origin'] = self.gateway['http']['services']['origin']
        actual['http']['middlewares']['login-forward-auth'] = self.gateway['http']['middlewares']['login-forward-auth']
        self.assertEqual(actual, self.gateway)

    def test_migration_digest_change_is_blocked(self):
        (self.host.release / 'releases/1.6.0-beta.6').mkdir(parents=True)
        (self.host.release / 'releases/1.6.0-beta.6/release-manifest.json').write_text(json.dumps({'migrations': [{'name': '001.sql', 'sha256': 'old'}]}))
        (self.root / 'active.json').write_text(json.dumps({'activeVersion': '1.6.0-beta.6'}))
        self.host.manifest = {'migrations': [{'name': '001.sql', 'sha256': 'new'}]}
        with self.assertRaisesRegex(RuntimeError, 'MIGRATION'):
            self.host.compatibility({}, 'blue')

    def test_recovery_waits_for_candidate_drain_before_old_resume(self):
        calls = []
        def control(slot, action, **kwargs):
            calls.append((slot, action))
            if slot == 'green' and action == 'drain':
                raise RuntimeError('still running work')
            return {'ok': True, 'state': 'active'}
        self.host.control = control
        with self.assertRaisesRegex(RuntimeError, 'still running'):
            self.host.recover('blue', 'green', {'activeSlot': 'blue', 'activeVersion': '1.6.0-beta.6', 'pointers': {'current': 'releases/1.6.0-beta.6', 'previous': 'releases/1.6.0-beta.5'}})
        self.assertNotIn(('blue', 'resume'), calls)
        self.assertEqual(json.loads(self.host.gateway.read_text()), self.gateway)

    def test_public_checks_cannot_accept_an_auth_bypass(self):
        class Response:
            def __enter__(self): return self
            def __exit__(self, *args): pass
        with patch('urllib.request.urlopen', return_value=Response()), self.assertRaisesRegex(RuntimeError, 'BYPASS'):
            self.host.verify_denials()

    def test_failed_candidate_never_replaces_approved_rollback_pointer(self):
        for slot, version in [('blue', '1.6.0-beta.6'), ('green', '1.6.0-beta.7')]:
            (self.root / (slot + '-identity.json')).write_text(json.dumps({'version': version}))
        (self.host.release / 'current').symlink_to('releases/1.6.0-beta.6')
        (self.host.release / 'previous').symlink_to('releases/1.6.0-beta.5')
        self.host.control = lambda slot, action: {'state': 'active' if slot == 'blue' else 'standby'}
        self.host.verify = lambda *args: None
        with patch('host.trusted', side_effect=lambda path: Path(path)):
            self.host.recover('blue', 'green', {'activeSlot': 'blue', 'activeVersion': '1.6.0-beta.6', 'pointers': {'current': 'releases/1.6.0-beta.6', 'previous': 'releases/1.6.0-beta.5'}})
        self.assertEqual((self.host.release / 'previous').readlink().as_posix(), 'releases/1.6.0-beta.5')

    def test_command_timeout_reaps_descendants_before_returning(self):
        marker = self.root / 'late-mutation'
        child = 'import time,pathlib;time.sleep(0.4);pathlib.Path(' + repr(str(marker)) + ').write_text("late")'
        parent = 'import subprocess,sys,time;subprocess.Popen([sys.executable,"-c",' + repr(child) + ']);time.sleep(10)'
        with self.assertRaises((RuntimeError, __import__('subprocess').TimeoutExpired)):
            run([sys.executable, '-c', parent], timeout=0.1)
        time.sleep(0.5)
        self.assertFalse(marker.exists())

    def test_live_api_probe_revokes_key_after_viewer_dispatch_bypass(self):
        import urllib.error
        self.host.config = {'probeProject': 'gwrk'}
        revoked = []
        def cli(slot, version, args):
            if 'create' in args:
                path = Path(args[args.index('--secret-out') + 1])
                path.write_text('gwrk_v1.credential.secret')
                path.chmod(0o600)
            else:
                revoked.append(args)
        self.host.service_cli = cli
        class Response:
            status = 200
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self, *args): return b'{}'
        def response(request, **kwargs):
            path = request.full_url
            if 'pilot-probe-a' in path:
                raise urllib.error.HTTPError(path, 403, '', {}, None)
            if '/api/auth/session' in path:
                raise urllib.error.HTTPError(path, 401, '', {}, None)
            if '/api/health' in path:
                result = Response()
                result.read = lambda *args: json.dumps({'components': {name: {'status': 'ok'} for name in ('server', 'git', 'network', 'slack')}}).encode()
                return result
            return Response()
        user = types.SimpleNamespace(pw_uid=os.getuid(), pw_gid=os.getgid())
        directory = self.root / 'keys'
        with patch('pwd.getpwnam', return_value=user), patch('urllib.request.urlopen', side_effect=response):
            with self.assertRaisesRegex(RuntimeError, 'VIEWER_DISPATCH'):
                self.host.verify_api_credential('green', {'releaseTag': 'cli-v1.6.0-beta.7'}, directory)
        self.assertEqual(len(revoked), 1)
        self.assertEqual(list(directory.iterdir()), [])

    def test_reconcile_recovers_owner_after_restart_without_starting_two(self):
        metadata = {'activeSlot': 'green', 'activeVersion': '1.6.0-beta.7'}
        (self.root / 'active.json').write_text(json.dumps(metadata))
        states = {'blue': 'standby', 'green': 'standby'}
        def control(slot, action):
            return {'state': states[slot], 'version': '1.6.0-beta.7'}
        def promote(slot):
            self.assertNotIn('active', states.values())
            states[slot] = 'active'
        self.host.control = control
        self.host.promote = promote
        self.host.verify = lambda *args: None
        with patch('host.trusted', side_effect=lambda path: Path(path)):
            self.host.reconcile()
        self.assertEqual(states, {'blue': 'standby', 'green': 'active'})

    def test_reconcile_refuses_conflicting_owner(self):
        (self.root / 'active.json').write_text(json.dumps({'activeSlot': 'green', 'activeVersion': '1.6.0-beta.7'}))
        self.host.control = lambda slot, action: {'state': 'active' if slot == 'blue' else 'standby', 'version': '1.6.0-beta.7'}
        with patch('host.trusted', side_effect=lambda path: Path(path)), self.assertRaisesRegex(RuntimeError, 'CONFLICTING'):
            self.host.reconcile()

    def test_reconcile_allows_verified_stopped_inactive_slot(self):
        (self.root / 'active.json').write_text(json.dumps({'activeSlot': 'green', 'activeVersion': '1.6.0-beta.7'}))
        actions = []
        def control(slot, action):
            if slot == 'blue': raise FileNotFoundError('stopped socket')
            return {'state': 'standby', 'version': '1.6.0-beta.7'}
        self.host.control = control
        self.host.promote = lambda slot: actions.append(slot)
        self.host.verify = lambda *args: None
        with patch('host.trusted', side_effect=lambda path: Path(path)), patch('host.run', return_value=b'LoadState=loaded\nActiveState=inactive\nMainPID=0\n'):
            self.host.reconcile()
        self.assertEqual(actions, ['green'])

    def test_reconcile_does_not_assume_missing_socket_means_stopped(self):
        (self.root / 'active.json').write_text(json.dumps({'activeSlot': 'green', 'activeVersion': '1.6.0-beta.7'}))
        self.host.control = lambda slot, action: (_ for _ in ()).throw(FileNotFoundError())
        with patch('host.trusted', side_effect=lambda path: Path(path)), patch('host.run', return_value=b'LoadState=loaded\nActiveState=active\nMainPID=123\n'), self.assertRaisesRegex(RuntimeError, 'CONTROL_UNAVAILABLE'):
            self.host.reconcile()

    def test_standby_auth_bypass_blocks_before_promotion(self):
        self.host.config = {'probeProject': 'gwrk'}
        class Response:
            status = 200
            headers = {'X-Gwrk-Deploy-Slot': 'green', 'X-Gwrk-Release': '1.6.0-beta.7'}
            def __enter__(self): return self
            def __exit__(self, *args): pass
        with patch('urllib.request.urlopen', return_value=Response()), self.assertRaisesRegex(RuntimeError, 'STANDBY_AUTH_BYPASS'):
            self.host.private_readiness('green', '1.6.0-beta.7')


if __name__ == '__main__':
    unittest.main()
