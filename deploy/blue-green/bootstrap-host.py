#!/usr/bin/env python3
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.
"""One-time legacy conversion, owned by systemd rather than its invoking client."""
import argparse
from contextlib import closing, contextmanager
import copy
import fcntl
import hashlib
import grp
import json
import importlib
import stat
import os
from pathlib import Path
import re
import shutil
import signal
import sqlite3
import sys
import tempfile
import time
import urllib.request

CONFIG = dict(journalRoot='/var/lib/gwrk-deploy', releaseRoot='/opt/gwrk',
              binRoot='/usr/local/lib/gwrk-deploy', environmentFile='/etc/gwrk/hosted.env',
              gatewayFile='/opt/gwrk/gateway/traefik/deployment.yaml', probeProject='gwrk',
              probeProjectRoot='/var/lib/gwrk/repos/gwrk-slack-live-fb2c23c9')
LEGACY = 'gwrk-runner.service'
COMPOSE = Path('/opt/gwrk/gateway/compose.yaml')
YAML = Path('/opt/gwrk/gateway/traefik/dynamic.yaml')
DATABASE = Path('/var/lib/gwrk/gwrk.db')
LEGACY_ENVIRONMENT = Path('/etc/gwrk/published-beta6.env')
BUNDLE = ('controller.py', 'host.py', 'slot.service', 'reconcile.service', 'reconcile.timer', 'bootstrap-host.py')
PHASES = ('stage', 'install_bundle', 'gateway', 'prepare_slots', 'stop_legacy',
          'backup_database', 'start_slots', 'ready_slots', 'promote_blue', 'switch', 'verify', 'commit')
OWNERSHIP_PHASES = frozenset(PHASES[6:])

class Pending(Exception):
    """The systemd stop job still owns a graceful shutdown. Retry without signals."""


def persist(path, value):
    path = Path(path)
    fd, temporary = tempfile.mkstemp(prefix='.bootstrap-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            json.dump(value, stream, sort_keys=True)
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        parent = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)



SNAPSHOT_FILES = frozenset(('legacy.service', 'compose.yaml', 'dynamic.yaml'))


def file_digest(path):
    info = Path(path).lstat()
    if not stat.S_ISREG(info.st_mode):
        raise RuntimeError('UNSAFE_BOOTSTRAP_SNAPSHOT')
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_snapshot_copy(source, target):
    digest = file_digest(source)
    if target.exists() or target.is_symlink():
        if file_digest(target) != digest:
            raise RuntimeError('BOOTSTRAP_SNAPSHOT_SOURCE_CHANGED')
        return digest
    fd, temporary = tempfile.mkstemp(prefix='.snapshot-', dir=target.parent)
    try:
        with os.fdopen(fd, 'wb') as saved, Path(source).open('rb') as original:
            shutil.copyfileobj(original, saved)
            saved.flush()
            os.fsync(saved.fileno())
        os.chmod(temporary, 0o600)
        if file_digest(temporary) != digest or file_digest(source) != digest:
            raise RuntimeError('BOOTSTRAP_SNAPSHOT_SOURCE_CHANGED')
        os.replace(temporary, target)
        sync_directory(target.parent)
        return digest
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def verify_snapshot_files(directory, snapshot):
    hashes = snapshot.get('hashes')
    if not isinstance(hashes, dict) or set(hashes) != SNAPSHOT_FILES:
        raise RuntimeError('BOOTSTRAP_SNAPSHOT_METADATA_INVALID')
    for name, digest in hashes.items():
        if not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest) or file_digest(directory / name) != digest:
            raise RuntimeError('BOOTSTRAP_SNAPSHOT_DIGEST_MISMATCH')
    return snapshot


@contextmanager
def deployment_lock(path=Path('/run/lock/gwrk-deploy.lock')):
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise RuntimeError('UNTRUSTED_DEPLOYMENT_LOCK')
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise Pending() from error
        yield
    finally:
        os.close(fd)


def legacy_stop_guard():
    return '[Service]\nTimeoutStopSec=infinity\nSendSIGKILL=no\nKillMode=mixed\nKillSignal=SIGTERM\nSendSIGHUP=no\n'


def same_schema(candidate, incumbent, applied):
    def mapping(rows):
        result = {}
        for row in rows:
            if set(row) != {'name', 'sha256'} or row['name'] in result or not re.fullmatch(r'[0-9a-f]{64}', row.get('sha256') or ''):
                raise RuntimeError('UNVERIFIED_MIGRATION_INVENTORY')
            result[row['name']] = row['sha256']
        if not result:
            raise RuntimeError('EMPTY_MIGRATION_INVENTORY')
        return result
    if mapping(candidate) != mapping(incumbent) or mapping(candidate) != mapping(applied):
        raise RuntimeError('OFFLINE_SCHEMA_PLAN_REQUIRED')


def watch_compose(original):
    result = copy.deepcopy(original)
    command = result['services']['traefik']['command']
    if not isinstance(command, list) or command.count('--providers.file.watch=false') != 1 or any(value.startswith('--providers.file.watch=') and value != '--providers.file.watch=false' for value in command):
        raise RuntimeError('UNEXPECTED_GATEWAY_WATCH_CONFIGURATION')
    command[command.index('--providers.file.watch=false')] = '--providers.file.watch=true'
    return result


def backup_database(source, target, quiescent):
    if not quiescent:
        raise RuntimeError('LEGACY_NOT_QUIESCENT')
    source, target = Path(source), Path(target)
    if target.exists():
        with closing(sqlite3.connect('file:' + str(target) + '?mode=ro', uri=True)) as saved:
            if saved.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
                raise RuntimeError('INVALID_QUIESCENT_BACKUP')
        return
    temporary = target.with_suffix('.sqlite.tmp')
    temporary.unlink(missing_ok=True)
    with closing(sqlite3.connect('file:' + str(source) + '?mode=ro', uri=True)) as live, closing(sqlite3.connect(temporary)) as saved:
        live.backup(saved)
        # The copied database can inherit WAL mode. Publish a standalone file
        # that can be opened read-only without journal sidecars after rename.
        if saved.execute('PRAGMA journal_mode=DELETE').fetchone()[0] != 'delete':
            raise RuntimeError('INVALID_QUIESCENT_BACKUP')
        if saved.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
            raise RuntimeError('INVALID_QUIESCENT_BACKUP')
    temporary.chmod(0o600)
    temporary.replace(target)


def bootstrap(request, host, journal):
    record = json.loads(journal.read_text()) if journal.exists() else None
    if record and record['request'] != request:
        raise RuntimeError('BOOTSTRAP_IDENTITY_CONFLICT')
    if record and record.get('receipt', {}).get('state') in ('complete', 'rolled_back'):
        return record['receipt']
    if not record:
        record = dict(request=request, snapshot=None, done=[], phase='snapshot')
        persist(journal, record)
    if record['snapshot'] is None:
        record['snapshot'] = host.snapshot()
        record['phase'] = 'prepare'
        persist(journal, record)
    if record['phase'] in OWNERSHIP_PHASES or record.get('receipt', {}).get('state') == 'recovery_required':
        return recover(request, host, journal, record, 'INTERRUPTED_BOOTSTRAP')
    try:
        for phase in PHASES:
            if phase in record['done']:
                continue
            record['phase'] = phase
            persist(journal, record)
            host.step(phase, request, record['snapshot'])
            record['done'].append(phase)
            persist(journal, record)
        receipt = dict(request, ok=True, state='complete', activeSlot='blue', activeVersion=request['releaseTag'][5:])
        record['receipt'] = receipt
        persist(journal, record)
        return receipt
    except Pending:
        raise
    except Exception:
        return recover(request, host, journal, record, 'BOOTSTRAP_' + record['phase'].upper() + '_FAILED')


def recover(request, host, journal, record, error):
    try:
        host.recover(record['snapshot'])
        state = 'rolled_back'
    except Pending:
        raise
    except Exception:
        state = 'recovery_required'
    receipt = dict(request, ok=False, state=state, error=error)
    record['receipt'] = receipt
    persist(journal, record)
    return receipt


def load_host_module():
    sys.path.insert(0, CONFIG['binRoot'])
    import host
    return host


def atomic_text(path, text, mode=0o644):
    path = Path(path)
    fd, temporary = tempfile.mkstemp(prefix='.bootstrap-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, path)
        sync_directory(path.parent)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


class SystemHost:
    def __init__(self, job):
        self.job = job
        self.module = load_host_module()
        self.run = self.module.run
        self.root = self.module.trusted(CONFIG['journalRoot'], directory=True)
        self.release = self.module.trusted(CONFIG['releaseRoot'], directory=True)
        self.bin = self.module.trusted(CONFIG['binRoot'], directory=True)
        self.saved = self.root / 'bootstrap-original'
        self.package = self.release / 'releases' / job['request']['releaseTag'][5:]
        self.runtime = None

    def snapshot(self):
        if (self.root / 'active.json').exists():
            raise RuntimeError('ALREADY_CONVERTED_WITHOUT_BOOTSTRAP_JOURNAL')
        self.saved.mkdir(mode=0o700, exist_ok=True)
        if (self.saved / 'metadata.json').exists():
            return verify_snapshot_files(self.saved, json.loads((self.saved / 'metadata.json').read_text()))
        for slot in ('blue', 'green'):
            if self.unit_state('gwrk-' + slot + '.service') != 'inactive':
                raise RuntimeError('UNEXPECTED_EXISTING_SLOT_OWNER')
        hashes = {}
        for source, name in [(COMPOSE, 'compose.yaml'), (YAML, 'dynamic.yaml'), (Path('/etc/systemd/system/' + LEGACY), 'legacy.service')]:
            original = self.module.trusted(source)
            hashes[name] = atomic_snapshot_copy(original, self.saved / name)
        pointers = {}
        for name in ('current', 'previous'):
            path = self.release / name
            if path.is_symlink():
                target = str(path.readlink())
                if not re.fullmatch(r'releases/[a-zA-Z0-9.+-]+', target) or not (self.release / target).is_dir():
                    raise RuntimeError('UNSAFE_LEGACY_POINTER')
                pointers[name] = target
            elif path.exists():
                raise RuntimeError('UNSAFE_LEGACY_POINTER')
            else:
                pointers[name] = None
        if pointers['current'] is None:
            raise RuntimeError('MISSING_LEGACY_RELEASE')
        enabled = self.run(['systemctl', 'list-unit-files', '--no-legend', '--full', LEGACY]).decode().split()
        if len(enabled) < 2 or enabled[0] != LEGACY or enabled[1] not in ('enabled', 'disabled', 'static'):
            raise RuntimeError('UNKNOWN_LEGACY_BOOT_POLICY')
        snapshot = dict(pointers=pointers, legacyVersion=pointers['current'].split('/')[1], legacyEnabled=enabled[1], hashes=hashes)
        persist(self.saved / 'metadata.json', snapshot)
        return snapshot

    def step(self, name, request, snapshot):
        getattr(self, name)(request, snapshot)

    def stage(self, request, snapshot):
        archive = trusted_path(Path(self.job['archive']))
        manifest_file = trusted_path(Path(self.job['manifest']))
        trusted_path(Path(str(archive) + '.sha256'))
        manifest = json.loads(manifest_file.read_text())
        with archive.open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
        if digest != request['archiveSha256'] or manifest.get('tarballSha256') != digest or manifest.get('commitSha') != request['sourceCommit'] or manifest.get('version') != request['releaseTag'][5:]:
            raise RuntimeError('INVALID_BOOTSTRAP_RELEASE')
        release = self.module.api('/releases/tags/' + request['releaseTag'])
        if release.get('draft') or release.get('tag_name') != request['releaseTag']:
            raise RuntimeError('UNPUBLISHED_BOOTSTRAP_RELEASE')
        ref = self.module.api('/commits/' + request['releaseTag'])
        if ref['sha'] != request['sourceCommit']:
            raise RuntimeError('BOOTSTRAP_TAG_SOURCE_MISMATCH')
        checks = self.module.api('/commits/' + request['sourceCommit'] + '/check-runs?per_page=100')['check_runs']
        for name in ('ci (20)', 'ci (22)'):
            matching = [check for check in checks if check['name'] == name and check['app']['slug'] == 'github-actions']
            if not matching or matching[0]['conclusion'] != 'success':
                raise RuntimeError('BOOTSTRAP_SOURCE_CI_FAILED')
        filename = 'gwrk-' + request['releaseTag'] + '.tgz'
        url = 'https://github.com/gforge-esc/gwrk/releases/download/' + request['releaseTag'] + '/' + filename + '.sha256'
        with urllib.request.urlopen(url, timeout=30) as response:
            checksum = response.read(4096).decode()
        if checksum != digest + '  ' + filename + '\n':
            raise RuntimeError('UNOFFICIAL_BOOTSTRAP_ARCHIVE')
        incumbent = json.loads((self.release / snapshot['pointers']['current'] / 'release-manifest.json').read_text())
        with closing(sqlite3.connect('file:' + str(DATABASE) + '?mode=ro', uri=True)) as db:
            applied = [dict(name=name, sha256=sha) for name, sha in db.execute('SELECT name, sha256 FROM _migrations')]
        same_schema(manifest['migrations'], incumbent['migrations'], applied)
        installer = self.module.trusted(self.bin / 'install-release.sh')
        if 'GWRK_STAGE_ONLY' not in installer.read_text():
            raise RuntimeError('STAGE_ONLY_INSTALLER_REQUIRED')
        environment = dict(os.environ, GWRK_STAGE_ONLY='1', GWRK_SYSTEMD_UNIT=LEGACY + ',gwrk-blue.service,gwrk-green.service')
        self.run(['bash', str(installer), str(archive), str(manifest_file), str(self.release)], timeout=600, env=environment)
        if str((self.release / 'current').readlink()) != snapshot['pointers']['current']:
            raise RuntimeError('STAGING_CHANGED_ACTIVE_POINTER')
        for name in BUNDLE:
            self.module.trusted(self.package / 'deploy/blue-green' / name)

    def install_bundle(self, request, snapshot):
        for name in BUNDLE:
            source = self.module.trusted(self.package / 'deploy/blue-green' / name)
            atomic_text(self.bin / name, source.read_text(), 0o755 if name.endswith('.py') else 0o644)
        source = self.module.trusted(self.package / 'deploy/linux-runner/install-release.sh')
        atomic_text(self.bin / 'install-release.sh', source.read_text(), 0o755)
        import controller
        importlib.invalidate_caches()
        importlib.reload(controller)
        self.module = importlib.reload(self.module)
        self.run = self.module.run

    def parse_yaml(self, path):
        script = 'import {createRequire} from "node:module";import fs from "node:fs";const require=createRequire(process.argv[1]+"/package.json");const {parse}=require("yaml");process.stdout.write(JSON.stringify(parse(fs.readFileSync(process.argv[2],"utf8"))));'
        return json.loads(self.run(['node', '--input-type=module', '-e', script, str(self.package), str(path)]))

    def gateway(self, request, snapshot):
        original = self.parse_yaml(self.saved / 'dynamic.yaml')
        compose = watch_compose(self.parse_yaml(self.saved / 'compose.yaml'))
        target = Path(CONFIG['gatewayFile'])
        if target.exists() and json.loads(target.read_text()) != original:
            raise RuntimeError('GATEWAY_CHANGED_DURING_BOOTSTRAP')
        persist(target, original)
        target.chmod(0o644)
        YAML.rename(YAML.with_suffix('.yaml.bootstrap-original')) if YAML.exists() else None
        atomic_text(COMPOSE, json.dumps(compose, indent=2) + '\n')
        command = self.run(['docker', 'inspect', '--format={{json .Config.Cmd}}', 'gwrk-hosted-pilot-traefik-1'])
        if '--providers.file.watch=true' not in json.loads(command):
            self.recreate_gateway()

    def recreate_gateway(self):
        self.run(['docker', 'compose', '--project-name', 'gwrk-hosted-pilot', '--env-file', CONFIG['environmentFile'], '-f', str(COMPOSE), 'up', '-d', '--no-deps', 'traefik'], timeout=120)

    def prepare_slots(self, request, snapshot):
        directory = Path('/etc/gwrk/slots')
        directory.mkdir(mode=0o750, exist_ok=True)
        for slot, port in [('blue', 18790), ('green', 18791)]:
            text = 'GWRK_DEPLOY_SLOT=' + slot + '\nGWRK_LISTEN_PORT=' + str(port) + '\nGWRK_RUNTIME_DIR=/run/gwrk/' + slot + '\nGWRK_RELEASE_PATH=' + str(self.package) + '\n'
            atomic_text(directory / (slot + '.env'), text, 0o640)
            template = (self.bin / 'slot.service').read_text().replace('@SLOT@', slot).replace('@RELEASE@', str(self.package)).replace('@ENVIRONMENT@', CONFIG['environmentFile'])
            atomic_text('/etc/systemd/system/gwrk-' + slot + '.service', template)
            persist(self.root / (slot + '-identity.json'), dict(request, version=request['releaseTag'][5:]))
        self.run(['systemctl', 'daemon-reload'])

    def unit_state(self, unit):
        rows = self.run(['systemctl', 'list-units', '--all', '--full', '--plain', '--no-legend', unit]).decode().splitlines()
        if not rows:
            return 'inactive'
        fields = rows[0].split()
        if len(rows) != 1 or len(fields) < 4 or fields[0] != unit:
            raise RuntimeError('AMBIGUOUS_SERVICE_STATE')
        return fields[2]

    def legacy_inactive(self):
        return self.unit_state(LEGACY) == 'inactive'

    def install_stop_guard(self):
        directory = Path('/etc/systemd/system/' + LEGACY + '.d')
        directory.mkdir(mode=0o755, exist_ok=True)
        guard = directory / '90-gwrk-bootstrap.conf'
        text = legacy_stop_guard()
        if guard.exists() and guard.read_text() != text:
            raise RuntimeError('EXISTING_LEGACY_STOP_GUARD_CONFLICT')
        atomic_text(guard, text)
        self.run(['systemctl', 'daemon-reload'])

    def stop_legacy(self, request, snapshot):
        self.install_stop_guard()
        state = self.unit_state(LEGACY)
        if state in ('active', 'activating'):
            self.run(['systemctl', 'stop', '--no-block', LEGACY])
        elif state not in ('inactive', 'deactivating'):
            raise RuntimeError('UNEXPECTED_LEGACY_STOP_STATE')
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if self.legacy_inactive():
                return
            time.sleep(1)
        raise Pending()

    def backup_database(self, request, snapshot):
        backup_database(DATABASE, self.saved / 'quiescent.sqlite', self.legacy_inactive())

    def owner(self):
        if self.runtime is None:
            self.runtime = self.module.Host(Path('/etc/gwrk/deploy.json'))
        return self.runtime

    def start_slots(self, request, snapshot):
        if not self.legacy_inactive():
            self.stop_legacy(request, snapshot)
        for slot in ('blue', 'green'):
            self.owner().start(slot, request)

    def ready_slots(self, request, snapshot):
        for slot in ('blue', 'green'):
            self.owner().ready(slot, request)

    def promote_blue(self, request, snapshot):
        if not self.legacy_inactive():
            raise RuntimeError('LEGACY_RESTARTED_DURING_BOOTSTRAP')
        self.owner().promote('blue')

    def switch(self, request, snapshot):
        self.owner().switch('blue')

    def verify(self, request, snapshot):
        self.owner().verify('blue', request)

    def commit(self, request, snapshot):
        for name, target in [('previous', snapshot['pointers']['current']), ('current', 'releases/' + request['releaseTag'][5:])]:
            temporary = self.release / ('.bootstrap-' + name)
            temporary.unlink(missing_ok=True)
            temporary.symlink_to(target)
            temporary.replace(self.release / name)
        persist(self.root / 'active.json', dict(request, activeSlot='blue', activeVersion=request['releaseTag'][5:]))
        for name in ('reconcile.service', 'reconcile.timer'):
            atomic_text('/etc/systemd/system/gwrk-' + name, (self.bin / name).read_text())
        self.run(['systemctl', 'daemon-reload'])
        self.run(['systemctl', 'disable', LEGACY])
        self.run(['systemctl', 'enable', 'gwrk-blue.service', 'gwrk-green.service'])
        self.run(['systemctl', 'enable', '--now', 'gwrk-reconcile.timer'])

    def recover(self, snapshot):
        verify_snapshot_files(self.saved, snapshot)
        if json.loads((self.saved / 'metadata.json').read_text()) != snapshot:
            raise RuntimeError('BOOTSTRAP_SNAPSHOT_METADATA_MISMATCH')
        # Ownership proof comes before restoring traffic or restarting the legacy writer.
        for slot in ('blue', 'green'):
            unit = 'gwrk-' + slot + '.service'
            state = self.unit_state(unit)
            if state == 'inactive':
                continue
            status = self.owner().slot_status(slot)['state']
            if status != 'stopped':
                if status != 'drained':
                    self.owner().drain(slot)
                if self.owner().control(slot, 'status')['state'] != 'drained':
                    raise RuntimeError('BOOTSTRAP_SLOT_DRAIN_INCOMPLETE')
            self.run(['systemctl', 'stop', unit], timeout=150)
        legacy_state = self.unit_state(LEGACY)
        if legacy_state not in ('active', 'inactive'):
            raise Pending()
        installed = {line.split()[0] for line in self.run(['systemctl', 'list-unit-files', '--no-legend', '--full']).decode().splitlines() if line.split()}
        if 'gwrk-reconcile.timer' in installed:
            self.run(['systemctl', 'disable', '--now', 'gwrk-reconcile.timer'])
        units = [unit for unit in ('gwrk-blue.service', 'gwrk-green.service') if unit in installed]
        if units:
            self.run(['systemctl', 'disable', *units])
        shutil.copyfile(self.saved / 'legacy.service', '/etc/systemd/system/' + LEGACY)
        gateway_changed = (not YAML.exists() or YAML.read_bytes() != (self.saved / 'dynamic.yaml').read_bytes() or COMPOSE.read_bytes() != (self.saved / 'compose.yaml').read_bytes() or Path(CONFIG['gatewayFile']).exists())
        shutil.copyfile(self.saved / 'compose.yaml', COMPOSE)
        shutil.copyfile(self.saved / 'dynamic.yaml', YAML)
        Path(CONFIG['gatewayFile']).unlink(missing_ok=True)
        if gateway_changed:
            self.recreate_gateway()
        for name, target in snapshot['pointers'].items():
            pointer = self.release / name
            if target is None:
                pointer.unlink(missing_ok=True)
            else:
                temporary = self.release / ('.bootstrap-restore-' + name)
                temporary.unlink(missing_ok=True)
                temporary.symlink_to(target)
                temporary.replace(pointer)
        (self.root / 'active.json').unlink(missing_ok=True)
        self.run(['systemctl', 'daemon-reload'])
        if snapshot.get('legacyEnabled') == 'enabled':
            self.run(['systemctl', 'enable', LEGACY])
        if legacy_state == 'inactive':
            self.run(['systemctl', 'start', LEGACY], timeout=120)
        # The database is shared. The quiescent backup is never restored.


def trusted_path(path, directory=False):
    info = path.lstat()
    if path.resolve() != path or info.st_uid != 0 or info.st_mode & 0o022 or not (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)):
        raise RuntimeError('UNTRUSTED_BOOTSTRAP_PATH')
    for parent in path.parents:
        owner = parent.lstat()
        if not stat.S_ISDIR(owner.st_mode) or owner.st_uid != 0 or owner.st_mode & 0o022:
            raise RuntimeError('UNTRUSTED_BOOTSTRAP_ANCESTOR')
    return path


def write_common_environment(original, target, group_id):
    fd, temporary = tempfile.mkstemp(prefix='.hosted-env-', dir=target.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(original)
            stream.flush()
            os.fsync(stream.fileno())
        os.chown(temporary, 0, group_id)
        os.chmod(temporary, 0o640)
        os.replace(temporary, target)
        sync_directory(target.parent)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def launch(job, source, *, lock_path=Path('/run/lock/gwrk-deploy.lock')):
    with deployment_lock(lock_path):
        return _launch_locked(job, source)


def _launch_locked(job, source):
    gateway = Path(CONFIG['gatewayFile'])
    if gateway.suffix not in ('.yaml', '.yml') or gateway == YAML:
        raise RuntimeError('UNSUPPORTED_GATEWAY_FILE_FORMAT')
    root = Path(CONFIG['journalRoot'])
    root.mkdir(mode=0o700, exist_ok=True)
    trusted_path(root, directory=True)
    configuration = Path('/etc/gwrk/deploy.json')
    if configuration.exists() and json.loads(trusted_path(configuration).read_text()) != CONFIG:
        raise RuntimeError('EXISTING_CONTROLLER_CONFIGURATION_CONFLICT')
    request_file = root / 'bootstrap-request.json'
    if request_file.exists():
        if json.loads(request_file.read_text()) != job:
            raise RuntimeError('BOOTSTRAP_IDENTITY_CONFLICT')
        load_host_module().run(['systemctl', 'start', '--no-block', 'gwrk-bootstrap.service'])
        return
    if (root / 'active.json').exists():
        raise RuntimeError('ALREADY_CONVERTED_WITHOUT_BOOTSTRAP_REQUEST')
    if gateway.exists() or gateway.is_symlink():
        raise RuntimeError('GATEWAY_TARGET_ALREADY_EXISTS')
    directory = Path(CONFIG['binRoot'])
    directory.mkdir(mode=0o755, parents=True, exist_ok=True)
    trusted_path(directory, directory=True)
    trusted_path(source, directory=True)
    for name in BUNDLE:
        path = source / name
        info = path.lstat()
        if not path.is_file() or path.is_symlink() or info.st_uid != 0 or info.st_mode & 0o022:
            raise RuntimeError('UNTRUSTED_BOOTSTRAP_BUNDLE')
    for name in BUNDLE:
        atomic_text(directory / name, (source / name).read_text(), 0o755 if name.endswith('.py') else 0o644)
    installer = source.parent / 'linux-runner/install-release.sh'
    trusted_path(installer)
    if 'GWRK_STAGE_ONLY' not in installer.read_text():
        raise RuntimeError('STAGE_ONLY_INSTALLER_REQUIRED')
    atomic_text(directory / 'install-release.sh', installer.read_text(), 0o755)
    original_environment = trusted_path(LEGACY_ENVIRONMENT).read_bytes()
    common_environment = Path(CONFIG['environmentFile'])
    if common_environment.exists() and trusted_path(common_environment).read_bytes() != original_environment:
        raise RuntimeError('EXISTING_COMMON_ENVIRONMENT_CONFLICT')
    write_common_environment(original_environment, common_environment, grp.getgrnam('gwrk').gr_gid)
    persist(Path('/etc/gwrk/deploy.json'), CONFIG)
    link = Path('/usr/local/libexec/gwrk-deploy')
    link.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
    if link.exists() or link.is_symlink():
        if not link.is_symlink() or link.resolve() != directory / 'controller.py':
            raise RuntimeError('EXISTING_CONTROLLER_CONFLICT')
    else:
        link.symlink_to(directory / 'controller.py')
    unit = '[Unit]\nDescription=Convert legacy gwrk into release slots\nAfter=network-online.target\n[Service]\nType=oneshot\nExecStart=/usr/bin/python3 /usr/local/lib/gwrk-deploy/bootstrap-host.py run\nRestart=on-failure\nRestartSec=10s\nTimeoutStartSec=infinity\nTimeoutStopSec=infinity\nSendSIGKILL=no\nUMask=0077\n[Install]\nWantedBy=multi-user.target\n'
    atomic_text('/etc/systemd/system/gwrk-bootstrap.service', unit)
    module = load_host_module()
    module.run(['systemctl', 'daemon-reload'])
    persist(request_file, job)
    module.run(['systemctl', 'enable', 'gwrk-bootstrap.service'])
    module.run(['systemctl', 'start', '--no-block', 'gwrk-bootstrap.service'])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=('launch', 'run'))
    parser.add_argument('--source-dir', type=Path)
    parser.add_argument('--archive', type=Path)
    parser.add_argument('--manifest', type=Path)
    for name in ('release-tag', 'source-commit', 'archive-sha256', 'run-id'):
        parser.add_argument('--' + name)
    args = parser.parse_args()
    if os.geteuid() != 0:
        raise RuntimeError('ROOT_REQUIRED')
    if args.command == 'launch':
        request = dict(releaseTag=args.release_tag, sourceCommit=args.source_commit, archiveSha256=args.archive_sha256, runId=args.run_id)
        patterns = {'releaseTag': r'cli-v[0-9]+\.[0-9]+\.[0-9]+(?:-(?:alpha|beta|rc)\.[0-9]+)?', 'sourceCommit': '[0-9a-f]{40}', 'archiveSha256': '[0-9a-f]{64}', 'runId': '[1-9][0-9]{0,19}'}
        if any(not isinstance(request[key], str) or not re.fullmatch(pattern, request[key]) for key, pattern in patterns.items()) or any(value is None for value in (args.source_dir, args.archive, args.manifest)):
            raise RuntimeError('INVALID_BOOTSTRAP_REQUEST')
        launch(dict(request=request, archive=str(args.archive.resolve()), manifest=str(args.manifest.resolve())), args.source_dir.resolve())
        return 0
    root = Path(CONFIG['journalRoot'])
    job = json.loads((root / 'bootstrap-request.json').read_text())
    with deployment_lock():
        receipt = bootstrap(job['request'], SystemHost(job), root / 'bootstrap-journal.json')
        persist(root / 'bootstrap-receipt.json', receipt)
        # Terminal failure requires review. Only a pending graceful stop auto-retries.
        return 0



if __name__ == '__main__':
    def interrupted(_signum, _frame):
        raise InterruptedError('BOOTSTRAP_INTERRUPTED')
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    try:
        raise SystemExit(main())
    except Pending:
        raise SystemExit(75)
    except Exception:
        print('BOOTSTRAP_PRECONDITION_FAILED', file=sys.stderr)
        raise SystemExit(1)
