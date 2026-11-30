#!/usr/bin/env python3
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.
"""Deployment policy. Host effects implement step(), snapshot() and recover()."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import tempfile


def validate(request):
    patterns = {
        'releaseTag': r'cli-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?',
        'sourceCommit': r'[0-9a-f]{40}',
        'archiveSha256': r'[0-9a-f]{64}',
        'runId': r'[1-9]\d{0,19}',
    }
    if set(request) != set(patterns):
        raise ValueError('INVALID_REQUEST')
    for name, pattern in patterns.items():
        if not isinstance(request[name], str) or not re.fullmatch(pattern, request[name]):
            raise ValueError('INVALID_' + name.upper())


def persist(path, value):
    path = Path(path)
    fd, temporary = tempfile.mkstemp(prefix='.deploy-', dir=path.parent)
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


def deploy(request, host, journal):
    validate(request)
    previous = json.loads(journal.read_text()) if journal.exists() else None
    unfinished = previous and ('receipt' not in previous or previous['receipt'].get('state') == 'recovery_required')
    if unfinished and previous['request'] != request:
        raise RuntimeError('An unfinished deployment requires recovery first')
    if previous and previous['request'] == request:
        if 'receipt' in previous and previous['receipt'].get('state') != 'recovery_required':
            return previous['receipt']
        old, new = previous['old'], previous['new']
        try:
            host.recover(old, new, previous.get('snapshot'))
            state = 'rolled_back'
        except Exception:
            state = 'recovery_required'
        receipt = dict(request, ok=False, state=state, error='INTERRUPTED_DEPLOYMENT', checks={})
        persist(journal, dict(previous, receipt=receipt))
        return receipt

    snapshot = host.snapshot()
    old = snapshot['activeSlot']
    if old not in ('blue', 'green'):
        raise RuntimeError('UNKNOWN_ACTIVE_SLOT')
    new = 'green' if old == 'blue' else 'blue'
    record = dict(request=request, old=old, new=new, snapshot=snapshot, phase='prepare')
    persist(journal, record)
    checks = {}
    touched = False
    try:
        for name, args in [
            ('provenance', (request,)),
            ('compatibility', (request, old)),
            ('stage', (request, old, new)),
            ('start', (new, request)),
            ('ready', (new, request)),
            ('drain', (old,)),
            ('promote', (new,)),
            ('switch', (new,)),
            ('verify', (new, request)),
            ('commit', (old, new, request)),
        ]:
            # Write intent before each effect so a process crash can be reconciled.
            record['phase'] = name
            persist(journal, record)
            touched = touched or name == 'start'
            host.step(name, *args)
            checks[name] = True
        receipt = dict(request, ok=True, state='complete', activeSlot=new,
                       activeVersion=request['releaseTag'][5:], checks=checks)
    except Exception:
        state = 'blocked'
        if touched:
            try:
                host.recover(old, new, snapshot)
                state = 'rolled_back'
            except Exception:
                state = 'recovery_required'
        receipt = dict(request, ok=False, state=state, checks=checks,
                       error='DEPLOY_' + record['phase'].upper() + '_FAILED')
    persist(journal, dict(record, receipt=receipt))
    return receipt


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=['deploy', 'reconcile'])
    for name in ['release-tag', 'source-commit', 'archive-sha256', 'run-id']:
        parser.add_argument('--' + name)
    args = parser.parse_args()
    request = dict(releaseTag=args.release_tag, sourceCommit=args.source_commit,
                   archiveSha256=args.archive_sha256, runId=args.run_id)
    if args.command == 'deploy':
        validate(request)
    elif any(value is not None for value in request.values()):
        raise ValueError('RECONCILE_TAKES_NO_ARGUMENTS')
    if os.geteuid() != 0:
        raise RuntimeError('ROOT_REQUIRED')
    from host import Host
    host = Host(Path('/etc/gwrk/deploy.json'))
    fd = os.open('/run/lock/gwrk-deploy.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        journal = host.root / 'journal.json'
        if args.command == 'reconcile':
            record = json.loads(journal.read_text()) if journal.exists() else None
            if record and ('receipt' not in record or record['receipt'].get('state') == 'recovery_required'):
                recovery = deploy(record['request'], host, journal)
                host.cleanup(record['request'])
                if recovery['state'] == 'recovery_required':
                    raise RuntimeError('OWNER_RECOVERY_PENDING')
            host.reconcile()
            receipt = {'ok': True, 'state': 'owner_reconciled'}
        else:
            try:
                receipt = deploy(request, host, journal)
            finally:
                host.cleanup(request)
            persist(host.root / (request['runId'] + '.json'), receipt)
        print(json.dumps(receipt, sort_keys=True), flush=True)
        return 0 if receipt['ok'] else 1
    finally:
        os.close(fd)


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except (ValueError, RuntimeError, OSError):
        print(json.dumps({'ok': False, 'state': 'blocked', 'error': 'DEPLOYMENT_PRECONDITION_FAILED'}))
        raise SystemExit(1)
