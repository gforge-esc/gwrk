# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.
"""Linux deployment adapters. Configuration and executables belong to root."""
import hashlib
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import socket
import signal
import shutil
import stat
import subprocess
import time
import urllib.request
import urllib.error
import uuid

from controller import persist

REPO = 'gforge-esc/gwrk'
PORTS = {'blue': 18790, 'green': 18791}
COMMAND_DEADLINE = None
RECOVERY_RESERVE = 180


def bounded_timeout(limit):
    if COMMAND_DEADLINE is None:
        return limit
    available = COMMAND_DEADLINE - time.monotonic() - RECOVERY_RESERVE
    if available <= 0:
        raise RuntimeError('DEPLOYMENT_DEADLINE')
    return min(limit, available)


def trusted(path, directory=False):
    path = Path(path)
    info = path.lstat()
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    if not expected(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise RuntimeError('UNTRUSTED_DEPLOYMENT_PATH')
    if path.resolve() != path:
        raise RuntimeError('NONCANONICAL_DEPLOYMENT_PATH')
    return path


def run(args, timeout=90, env=None):
    process = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
                               cwd='/', stdin=subprocess.DEVNULL, start_new_session=True)
    try:
        stdout, _ = process.communicate(timeout=bounded_timeout(timeout))
    except BaseException:
        # Own subprocess groups contain staging commands, never systemd workers.
        try:
            os.killpg(process.pid, signal.SIGTERM)
            process.communicate(timeout=2)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.communicate(timeout=5)
        except ProcessLookupError:
            process.communicate(timeout=5)
        finally:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        raise
    if process.returncode:
        raise RuntimeError('HOST_COMMAND_FAILED')
    return stdout


def api(path):
    request = urllib.request.Request('https://api.github.com/repos/' + REPO + path,
                                     headers={'Accept': 'application/vnd.github+json', 'User-Agent': 'gwrk-deploy'})
    with urllib.request.urlopen(request, timeout=bounded_timeout(30)) as response:
        return json.load(response)


class Host:
    def __init__(self, config):
        global COMMAND_DEADLINE, RECOVERY_RESERVE
        COMMAND_DEADLINE = time.monotonic() + 1080
        RECOVERY_RESERVE = 180
        self.config = json.loads(trusted(config).read_text())
        self.root = trusted(self.config['journalRoot'], directory=True)
        self.release = trusted(self.config['releaseRoot'], directory=True)
        gateway = Path(self.config['gatewayFile'])
        if gateway.suffix not in ('.yaml', '.yml'):
            raise RuntimeError('UNSUPPORTED_GATEWAY_FILE_FORMAT')
        self.gateway = trusted(gateway)
        self.environment = trusted(self.config['environmentFile'])
        self.bin = trusted(self.config['binRoot'], directory=True)
        self.request = None

    def snapshot(self):
        value = json.loads(trusted(self.root / 'active.json').read_text())
        if value.get('activeSlot') not in PORTS:
            raise RuntimeError('UNKNOWN_ACTIVE_SLOT')
        status = self.control(value['activeSlot'], 'status')
        if status.get('state') != 'active' or status.get('version') != value['activeVersion']:
            raise RuntimeError('OWNER_IDENTITY_MISMATCH')
        value['pointers'] = {}
        for name in ('current', 'previous'):
            pointer = self.release / name
            target = str(pointer.readlink()) if pointer.is_symlink() else None
            if target is not None:
                import re
                if not re.fullmatch(r'releases/[a-zA-Z0-9.+-]+', target) or not (self.release / target).is_dir():
                    raise RuntimeError('UNSAFE_RELEASE_POINTER')
            value['pointers'][name] = target
        if value['pointers']['current'] != 'releases/' + value['activeVersion']:
            raise RuntimeError('CURRENT_POINTER_MISMATCH')
        return value

    def reconcile(self):
        identity = json.loads(trusted(self.root / 'active.json').read_text())
        slot = identity['activeSlot']
        if slot not in PORTS:
            raise RuntimeError('UNKNOWN_ACTIVE_SLOT')
        other = 'green' if slot == 'blue' else 'blue'
        selected = self.slot_status(slot)
        alternate = self.slot_status(other)
        if alternate['state'] not in ('standby', 'drained', 'stopped'):
            raise RuntimeError('CONFLICTING_OWNER')
        if selected['state'] == 'stopped':
            self.start(slot, identity)
            self.ready(slot, dict(releaseTag='cli-v' + identity['activeVersion']))
            selected = self.control(slot, 'status')
        if selected['version'] != identity['activeVersion']:
            raise RuntimeError('OWNER_IDENTITY_MISMATCH')
        if selected['state'] == 'active':
            return
        if selected['state'] not in ('standby', 'drained'):
            raise RuntimeError('OWNER_RECOVERY_PENDING')
        self.promote(slot)
        self.switch(slot)
        self.verify(slot, dict(releaseTag='cli-v' + identity['activeVersion']))

    def slot_status(self, slot):
        try:
            return self.control(slot, 'status')
        except (FileNotFoundError, ConnectionRefusedError):
            fields = dict(line.split('=', 1) for line in run([
                'systemctl', 'show', 'gwrk-' + slot + '.service',
                '--property=LoadState,ActiveState,MainPID'], timeout=10).decode().splitlines() if '=' in line)
            if (fields.get('LoadState') in ('loaded', 'not-found') and
                    fields.get('ActiveState') in ('inactive', 'failed') and fields.get('MainPID') == '0'):
                return {'state': 'stopped'}
            raise RuntimeError('SLOT_CONTROL_UNAVAILABLE') from None

    def control(self, slot, action, deadline=120000):
        if slot not in PORTS or action not in ('status', 'promote', 'drain', 'resume'):
            raise RuntimeError('INVALID_CONTROL_REQUEST')
        path = Path('/run/gwrk') / slot / 'deploy.sock'
        info = path.lstat()
        if not stat.S_ISSOCK(info.st_mode) or info.st_mode & 0o077:
            raise RuntimeError('UNSAFE_CONTROL_SOCKET')
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(bounded_timeout(deadline / 1000 + 10))
            client.connect(str(path))
            client.sendall((json.dumps({'action': action, 'deadlineMs': deadline}) + '\n').encode())
            data = b''
            while b'\n' not in data:
                chunk = client.recv(4096)
                if not chunk or len(data) + len(chunk) > 65536:
                    raise RuntimeError('INVALID_CONTROL_REPLY')
                data += chunk
        reply = json.loads(data.split(b'\n')[0])
        if not reply.get('ok'):
            raise RuntimeError('CONTROL_DENIED')
        return reply

    def step(self, name, *args):
        bounded_timeout(1)
        getattr(self, name)(*args)

    def provenance(self, request):
        self.request = request
        tag = request['releaseTag']
        release = api('/releases/tags/' + tag)
        if release.get('draft') or release['tag_name'] != tag:
            raise RuntimeError('UNPUBLISHED_RELEASE')
        ref = api('/git/ref/tags/' + tag)['object']
        for _ in range(3):
            if ref['type'] == 'commit':
                break
            if ref['type'] != 'tag':
                raise RuntimeError('INVALID_TAG')
            ref = api('/git/tags/' + ref['sha'])['object']
        if ref['type'] != 'commit' or ref['sha'] != request['sourceCommit']:
            raise RuntimeError('SOURCE_MISMATCH')
        checks = api('/commits/' + request['sourceCommit'] + '/check-runs?per_page=100')['check_runs']
        for name in ('ci (20)', 'ci (22)'):
            matches = [item for item in checks if item['name'] == name and item['app']['slug'] == 'github-actions']
            if not matches or matches[0]['conclusion'] != 'success':
                raise RuntimeError('SOURCE_CI_NOT_PASSED')
        active = json.loads((self.root / 'active.json').read_text())
        comparison = api('/compare/' + active['sourceCommit'] + '...' + request['sourceCommit'])
        if comparison['status'] not in ('ahead', 'identical'):
            raise RuntimeError('STALE_RELEASE')
        stage = self.root / ('assets-' + request['runId'])
        stage.mkdir(mode=0o700, exist_ok=True)
        self.stage_dir = trusted(stage, directory=True)
        names = ['gwrk-' + tag + '.tgz', 'gwrk-' + tag + '.tgz.sha256', 'release-manifest.json']
        required = sum(asset['size'] for asset in release['assets'] if asset['name'] in names)
        if shutil.disk_usage(self.root).free < 8 * 1024**3 + required:
            raise RuntimeError('DOWNLOAD_DISK_PREFLIGHT_FAILED')
        for name in names:
            matches = [asset for asset in release['assets'] if asset['name'] == name]
            if len(matches) != 1 or matches[0]['size'] > 512 * 1024 * 1024:
                raise RuntimeError('INVALID_RELEASE_ASSET')
            url = matches[0]['browser_download_url']
            if url != 'https://github.com/' + REPO + '/releases/download/' + tag + '/' + name:
                raise RuntimeError('FOREIGN_ASSET')
            temporary = stage / (name + '.download')
            with urllib.request.urlopen(url, timeout=bounded_timeout(60)) as response, temporary.open('wb') as out:
                count = 0
                while chunk := response.read(1024 * 1024):
                    bounded_timeout(1)
                    count += len(chunk)
                    if count > 512 * 1024 * 1024:
                        raise RuntimeError('ASSET_TOO_LARGE')
                    out.write(chunk)
            if count != matches[0]['size']:
                raise RuntimeError('ASSET_SIZE_MISMATCH')
            temporary.replace(stage / name)
        self.manifest = json.loads((stage / 'release-manifest.json').read_text())
        with (stage / names[0]).open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
        if digest != request['archiveSha256'] or self.manifest['tarballSha256'] != digest:
            raise RuntimeError('ARCHIVE_DIGEST_MISMATCH')
        if self.manifest['commitSha'] != request['sourceCommit'] or self.manifest['version'] != tag[5:]:
            raise RuntimeError('MANIFEST_IDENTITY_MISMATCH')

    def compatibility(self, request, old):
        active = json.loads((self.root / 'active.json').read_text())
        incumbent = json.loads((self.release / 'releases' / active['activeVersion'] / 'release-manifest.json').read_text())
        if self.manifest['migrations'] != incumbent['migrations']:
            raise RuntimeError('MIGRATION_REQUIRES_OFFLINE_PLAN')

    def stage(self, request, old, new):
        # Stop only an inactive slot. Active ownership must never be killed here.
        unit = 'gwrk-' + new + '.service'
        if run(['systemctl', 'show', unit, '--property=ActiveState', '--value']).strip() == b'active':
            if self.control(new, 'status')['state'] not in ('standby', 'drained'):
                raise RuntimeError('INACTIVE_SLOT_OWNS_EFFECTS')
            run(['systemctl', 'stop', unit])
        env = dict(os.environ, GWRK_STAGE_ONLY='1', GWRK_SYSTEMD_UNIT='gwrk-blue.service,gwrk-green.service')
        run(['bash', str(trusted(self.bin / 'install-release.sh')),
             str(self.stage_dir / ('gwrk-' + request['releaseTag'] + '.tgz')),
             str(self.stage_dir / 'release-manifest.json'), str(self.release)], timeout=600, env=env)
        version = request['releaseTag'][5:]
        slot_env = Path('/etc/gwrk/slots') / (new + '.env')
        slot_env.write_text('GWRK_DEPLOY_SLOT=' + new + '\nGWRK_LISTEN_PORT=' + str(PORTS[new]) +
                            '\nGWRK_RUNTIME_DIR=/run/gwrk/' + new + '\nGWRK_RELEASE_PATH=' +
                            str(self.release / 'releases' / version) + '\n')
        slot_env.chmod(0o640)
        package = self.release / 'releases' / version
        unit_text = (self.bin / 'slot.service').read_text()
        unit_text = unit_text.replace('@SLOT@', new).replace('@RELEASE@', str(package)).replace('@ENVIRONMENT@', str(self.environment))
        persist(self.root / (new + '-identity.json'), dict(request, version=version))
        Path('/etc/systemd/system/' + unit).write_text(unit_text)
        run(['systemctl', 'daemon-reload'])

    def start(self, slot, request):
        run(['systemctl', 'start', 'gwrk-' + slot + '.service'], timeout=120)

    def ready(self, slot, request):
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            try:
                status = self.control(slot, 'status')
                if status['state'] == 'standby' and status['version'] == request['releaseTag'][5:]:
                    self.private_readiness(slot, request['releaseTag'][5:])
                    return
            except (OSError, RuntimeError):
                pass
            time.sleep(1)
        raise RuntimeError('STANDBY_NOT_READY')

    def private_readiness(self, slot, version):
        base = 'http://127.0.0.1:' + str(PORTS[slot])
        with urllib.request.urlopen(base + '/', timeout=bounded_timeout(10)) as response:
            if response.status != 200 or response.headers.get('X-Gwrk-Deploy-Slot') != slot or response.headers.get('X-Gwrk-Release') != version:
                raise RuntimeError('STANDBY_HTTP_IDENTITY_MISMATCH')
        try:
            with urllib.request.urlopen(base + '/api/status?project=' + self.config['probeProject'], timeout=bounded_timeout(10)):
                raise RuntimeError('STANDBY_AUTH_BYPASS')
        except urllib.error.HTTPError as error:
            code = error.code
            error.close()
            if code != 401:
                raise RuntimeError('STANDBY_AUTH_DENIAL_MISMATCH')

    def drain(self, slot):
        if self.control(slot, 'drain')['state'] != 'drained':
            raise RuntimeError('DRAIN_INCOMPLETE')

    def promote(self, slot):
        if self.control(slot, 'promote')['state'] != 'active':
            raise RuntimeError('PROMOTION_INCOMPLETE')

    def switch(self, slot):
        gateway = json.loads(self.gateway.read_text())
        base = 'http://127.0.0.1:' + str(PORTS[slot])
        gateway['http']['services']['origin']['loadBalancer']['servers'] = [{'url': base}]
        gateway['http']['middlewares']['login-forward-auth']['forwardAuth']['address'] = base + '/'
        persist(self.gateway, gateway)
        self.gateway.chmod(0o644)

    def verify(self, slot, request):
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            try:
                with urllib.request.urlopen('https://gwrk.gforge.ai/', timeout=10) as response:
                    if (response.status == 200 and response.headers.get('X-Gwrk-Deploy-Slot') == slot and
                            response.headers.get('X-Gwrk-Release') == request['releaseTag'][5:]):
                        self.verify_denials()
                        self.verify_api_credential(slot, request)
                        return
            except OSError:
                pass
            time.sleep(1)
        raise RuntimeError('PUBLIC_TRAFFIC_NOT_VERIFIED')

    def verify_denials(self):
        for path, expected in [('/api/status?project=gwrk', 401), ('/api/auth/session', 401), ('/health', 404)]:
            try:
                with urllib.request.urlopen('https://gwrk.gforge.ai' + path, timeout=10):
                    raise RuntimeError('AUTHORIZATION_BYPASS')
            except urllib.error.HTTPError as error:
                code = error.code
                error.close()
                if code != expected:
                    raise RuntimeError('AUTHORIZATION_REGRESSION') from None

    def service_cli(self, slot, version, arguments):
        package = self.release / 'releases' / version
        return run(['systemd-run', '--system', '--pipe', '--wait', '--collect', '--quiet',
                    '--uid=gwrk', '--gid=gwrk', '--property=RuntimeMaxSec=40s',
                    '--property=EnvironmentFile=' + str(self.environment),
                    '--property=EnvironmentFile=/etc/gwrk/slots/' + slot + '.env',
                    '--property=WorkingDirectory=' + self.config['probeProjectRoot'],
                    '--', '/usr/bin/env', 'node', str(package / 'dist/cli.js'), *arguments], timeout=45)

    def verify_api_credential(self, slot, request, key_directory=Path('/var/lib/gwrk/deploy-keys')):
        import pwd
        user = pwd.getpwnam('gwrk')
        directory = key_directory
        directory.mkdir(mode=0o700, exist_ok=True)
        if directory.is_symlink() or not directory.is_dir():
            raise RuntimeError('UNSAFE_PROBE_DIRECTORY')
        os.chown(directory, user.pw_uid, user.pw_gid)
        directory.chmod(0o700)
        secret = directory / (uuid.uuid4().hex + '.secret')
        project = self.config['probeProject']
        version = request['releaseTag'][5:]
        expiry = (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat().replace('+00:00', 'Z')
        key = None
        try:
            self.service_cli(slot, version, ['auth', 'key', 'create', '--grant', project + '=viewer',
                '--expires-at', expiry, '--label', 'pipeline-acceptance', '--origin', 'https://gwrk.gforge.ai',
                '--secret-out', str(secret), '--json'])
            info = secret.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o777 != 0o600:
                raise RuntimeError('UNSAFE_PROBE_KEY')
            key = secret.read_text().strip()
            def probe(path, payload=None):
                body = json.dumps(payload).encode() if payload is not None else None
                req = urllib.request.Request('https://gwrk.gforge.ai' + path, data=body,
                    headers={'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json'})
                try:
                    with urllib.request.urlopen(req, timeout=bounded_timeout(10)) as response:
                        return response.status, response.read(1024 * 1024)
                except urllib.error.HTTPError as error:
                    try:
                        return error.code, error.read(4096)
                    finally:
                        error.close()
            status, body = probe('/api/status?project=' + project)
            if status != 200 or b'pilot-probe-a' in body or b'pilot-probe-b' in body:
                raise RuntimeError('API_SCOPE_REGRESSION')
            status, body = probe('/api/health?project=' + project)
            health = json.loads(body) if status == 200 else {}
            components = health.get('components', {})
            if status != 200 or any(components.get(name, {}).get('status') != 'ok' for name in ('server', 'git', 'network', 'slack')):
                raise RuntimeError('BACKGROUND_HEALTH_REGRESSION')
            if probe('/api/status?project=pilot-probe-a')[0] != 403:
                raise RuntimeError('API_FOREIGN_SCOPE_REGRESSION')
            if probe('/api/auth/session')[0] != 401:
                raise RuntimeError('API_BROWSER_BOUNDARY_REGRESSION')
            if probe('/api/dispatch', {'projectId': project, 'featureId': 'pipeline-authorization-probe', 'phaseId': 'phase-01', 'backend': 'agy'})[0] != 403:
                raise RuntimeError('API_VIEWER_DISPATCH_REGRESSION')
        finally:
            if secret.exists() and key is None:
                key = secret.read_text().strip()
            if key:
                self.service_cli(slot, version, ['auth', 'key', 'revoke', key.split('.')[1],
                    '--reason', 'pipeline_acceptance_complete', '--json'])
                secret.unlink(missing_ok=True)
        if probe('/api/status?project=' + project)[0] != 401:
            raise RuntimeError('API_REVOCATION_REGRESSION')

    def commit(self, old, new, request):
        version = request['releaseTag'][5:]
        prior = json.loads((self.root / 'active.json').read_text())
        for name, target in [('previous', prior['activeVersion']), ('current', version)]:
            temp = self.release / ('.' + name + '-deploy')
            temp.unlink(missing_ok=True)
            temp.symlink_to('releases/' + target)
            temp.replace(self.release / name)
        persist(self.root / 'active.json', dict(request, activeSlot=new, activeVersion=version))

    def recover(self, old, new, snapshot):
        global RECOVERY_RESERVE
        RECOVERY_RESERVE = 0
        if not snapshot or 'pointers' not in snapshot or snapshot.get('activeSlot') != old:
            raise RuntimeError('MISSING_ROLLBACK_SNAPSHOT')
        try:
            status = self.control(new, 'status')
        except (FileNotFoundError, ConnectionRefusedError):
            status = {'state': 'stopped'}
        if status['state'] in ('active', 'draining'):
            self.drain(new)
        deadline = time.monotonic() + bounded_timeout(120)
        while time.monotonic() < deadline:
            incumbent = self.control(old, 'status')['state']
            if incumbent == 'active':
                break
            if incumbent == 'drained':
                self.control(old, 'resume')
            time.sleep(0.5)
        else:
            raise RuntimeError('ROLLBACK_OWNER_NOT_READY')
        self.switch(old)
        self.verify(old, dict(releaseTag='cli-v' + snapshot['activeVersion']))
        for name in ('current', 'previous'):
            target = snapshot['pointers'][name]
            if target is None:
                (self.release / name).unlink(missing_ok=True)
                continue
            temp = self.release / ('.' + name + '-deploy')
            temp.unlink(missing_ok=True)
            temp.symlink_to(target)
            temp.replace(self.release / name)
        persist(self.root / 'active.json', {key: value for key, value in snapshot.items() if key != 'pointers'})
        # Database restoration is intentionally absent. Both slots use the same ledger.

    def cleanup(self, request):
        directory = self.root / ('assets-' + request['runId'])
        if not directory.exists():
            return
        trusted(directory, directory=True)
        names = ['gwrk-' + request['releaseTag'] + '.tgz',
                 'gwrk-' + request['releaseTag'] + '.tgz.sha256', 'release-manifest.json']
        for name in names:
            for suffix in ('', '.download'):
                path = directory / (name + suffix)
                if path.exists():
                    trusted(path).unlink()
        # Preserve unexpected entries instead of deleting an unknown tree.
        if not any(directory.iterdir()):
            directory.rmdir()
