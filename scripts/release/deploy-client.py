#!/usr/bin/env python3
"""Fixed GitHub release to SSM handoff. No shell or credential persistence."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

REPO = 'gforge-esc/gwrk'
INSTANCE = 'i-0e1e1453967c7c1c8'
REGION = 'us-east-2'
DOCUMENT = 'GwrkDeployRelease'
TAG = r'cli-v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-(?:alpha|beta|rc)\.(?:0|[1-9][0-9]*))?'
CHECKS = frozenset(('provenance', 'compatibility', 'stage', 'start', 'ready', 'drain', 'promote', 'switch', 'verify', 'commit'))
ERRORS = frozenset('DEPLOY_' + name.upper() + '_FAILED' for name in CHECKS) | {'INTERRUPTED_DEPLOYMENT', 'DEPLOYMENT_PRECONDITION_FAILED'}
PATTERNS = {'releaseTag': TAG, 'sourceCommit': r'[0-9a-f]{40}', 'archiveSha256': r'[0-9a-f]{64}', 'runId': r'[1-9][0-9]{0,19}'}

class DeploymentError(Exception):
    pass

def validate_request(request):
    if set(request) != set(PATTERNS):
        raise DeploymentError('INVALID_REQUEST_FIELDS')
    for field, pattern in PATTERNS.items():
        if not isinstance(request[field], str) or not re.fullmatch(pattern, request[field]):
            raise DeploymentError('INVALID_' + field.upper())
    return dict(request)

def verify_release(request, facts):
    validate_request(request)
    sha = request['sourceCommit']
    if facts['mainCommit'] != sha:
        raise DeploymentError('STALE_RELEASE_SOURCE')
    if facts['workflowCommit'] != sha or facts['tagCommit'] != sha:
        raise DeploymentError('RELEASE_SOURCE_MISMATCH')
    manifest = facts['manifest']
    if not isinstance(manifest, dict):
        raise DeploymentError('RELEASE_MANIFEST_MISMATCH')
    if facts['draft'] or manifest.get('commitSha') != sha or manifest.get('version') != request['releaseTag'].removeprefix('cli-v') or manifest.get('tarballSha256') != request['archiveSha256']:
        raise DeploymentError('RELEASE_MANIFEST_MISMATCH')
    expected = request['archiveSha256'] + '  gwrk-' + request['releaseTag'] + '.tgz'
    if facts['checksum'].strip() != expected:
        raise DeploymentError('RELEASE_CHECKSUM_MISMATCH')

def required_ci_passed(jobs):
    return all(any(job.get('name') == name and job.get('conclusion') == 'success' for job in jobs) for name in ('ci (20)', 'ci (22)'))

def command(argv, *, json_output=True):
    try:
        result = subprocess.run(argv, check=True, capture_output=True, text=True, timeout=60)
        return json.loads(result.stdout) if json_output else result.stdout
    except (subprocess.SubprocessError, json.JSONDecodeError, OSError) as error:
        # Provider stderr may contain credentials, document output, or private paths.
        raise DeploymentError('PROVIDER_REQUEST_FAILED') from error

def gh(path):
    return command(['gh', 'api', '--method', 'GET', 'repos/' + REPO + '/' + path])

def wait_for_ci(source, *, timeout=1200, now=time.monotonic, sleep=time.sleep):
    deadline = now() + timeout
    while now() < deadline:
        runs = gh('actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=' + source + '&per_page=100')['workflow_runs']
        runs = [run for run in runs if run.get('head_sha') == source and run.get('head_branch') == 'main' and run.get('event') == 'push' and run.get('head_repository', {}).get('full_name') == REPO]
        if runs:
            run = max(runs, key=lambda item: item['id'])
            if run.get('status') == 'completed':
                if run.get('conclusion') != 'success':
                    raise DeploymentError('SOURCE_CI_FAILED')
                jobs = gh('actions/runs/' + str(run['id']) + '/jobs?per_page=100')['jobs']
                if not required_ci_passed(jobs):
                    raise DeploymentError('SOURCE_CI_REQUIRED_JOBS_MISSING')
                return run['id']
        sleep(10)
    raise DeploymentError('SOURCE_CI_TIMEOUT')

def save(directory, filename, value):
    directory.mkdir(parents=True, exist_ok=True)
    temporary = directory / (filename + '.tmp')
    temporary.write_text(json.dumps(value, sort_keys=True, indent=2) + '\n')
    temporary.replace(directory / filename)

def deployment_id(run_id, attempt):
    if not re.fullmatch(r'[1-9][0-9]{0,15}', run_id) or not re.fullmatch(r'[1-9][0-9]{0,3}', attempt):
        raise DeploymentError('INVALID_WORKFLOW_ATTEMPT')
    return str(int(run_id) * 10000 + int(attempt))


def preflight(directory):
    if os.environ.get('GITHUB_REPOSITORY') != REPO or os.environ.get('GITHUB_REF') != 'refs/heads/main':
        raise DeploymentError('UNAPPROVED_WORKFLOW_CONTEXT')
    tag = os.environ.get('RELEASE_TAG', '')
    source = os.environ.get('SOURCE_COMMIT', '')
    identity = deployment_id(os.environ.get('GITHUB_RUN_ID', ''), os.environ.get('GITHUB_RUN_ATTEMPT', '1'))
    request = validate_request({'releaseTag': tag, 'sourceCommit': source, 'archiveSha256': '0'*64, 'runId': identity})
    release = gh('releases/tags/' + tag)
    with tempfile.TemporaryDirectory(prefix='gwrk-deploy-assets-') as temporary:
        command(['gh', 'release', 'download', tag, '--repo', REPO, '--pattern', 'release-manifest.json', '--pattern', 'gwrk-' + tag + '.tgz.sha256', '--dir', temporary], json_output=False)
        manifest = json.loads((Path(temporary) / 'release-manifest.json').read_text())
        if not isinstance(manifest, dict):
            raise DeploymentError('RELEASE_MANIFEST_MISMATCH')
        request['archiveSha256'] = manifest.get('tarballSha256')
        checksum = (Path(temporary) / ('gwrk-' + tag + '.tgz.sha256')).read_text()
    facts = {'workflowCommit': os.environ.get('GITHUB_SHA'), 'mainCommit': gh('git/ref/heads/main')['object']['sha'], 'tagCommit': gh('commits/' + tag)['sha'], 'manifest': manifest, 'checksum': checksum, 'draft': release.get('draft', True)}
    verify_release(request, facts)
    ci_run = wait_for_ci(source)
    # CI may have queued behind a newer main commit.
    if gh('git/ref/heads/main')['object']['sha'] != source:
        raise DeploymentError('STALE_RELEASE_SOURCE')
    save(directory, 'deployment-request.json', request)
    save(directory, 'deployment-receipt.json', {**request, 'ok': False, 'state': 'preflight_complete', 'sourceCiRunId': ci_run})
    return request

def validate_receipt(receipt, request):
    fields = set(PATTERNS) | {'ok', 'state', 'activeSlot', 'activeVersion', 'checks', 'error'}
    if not isinstance(receipt, dict) or not set(receipt).issubset(fields) or any(receipt.get(field) != value for field, value in request.items()):
        raise DeploymentError('INVALID_HOST_RECEIPT')
    if type(receipt.get('ok')) is not bool or receipt.get('state') not in ('complete', 'rolled_back', 'blocked', 'recovery_required'):
        raise DeploymentError('INVALID_HOST_RECEIPT')
    if receipt.get('activeSlot') not in (None, 'blue', 'green'):
        raise DeploymentError('INVALID_HOST_RECEIPT')
    version = receipt.get('activeVersion')
    if version is not None and (not isinstance(version, str) or not re.fullmatch(TAG, 'cli-v' + version)):
        raise DeploymentError('INVALID_HOST_RECEIPT')
    checks = receipt.get('checks')
    if not isinstance(checks, dict) or not set(checks).issubset(CHECKS) or any(type(value) is not bool for value in checks.values()):
        raise DeploymentError('INVALID_HOST_RECEIPT')
    if 'error' in receipt and (not isinstance(receipt['error'], str) or not re.fullmatch(r'[A-Z][A-Z0-9_]{0,95}', receipt['error'])):
        raise DeploymentError('INVALID_HOST_RECEIPT')
    if receipt['state'] == 'complete' and (set(checks) != CHECKS or not all(checks.values()) or receipt.get('activeSlot') not in ('blue', 'green') or receipt.get('activeVersion') != request['releaseTag'].removeprefix('cli-v')):
        raise DeploymentError('INCOMPLETE_HOST_ACCEPTANCE')
    if receipt['ok'] != (receipt['state'] == 'complete'):
        raise DeploymentError('INVALID_HOST_RECEIPT')
    if 'error' in receipt and receipt['error'] not in ERRORS:
        receipt = {**receipt, 'error': 'HOST_REPORTED_FAILURE'}
    return receipt

def aws(args):
    return command(['aws', 'ssm', *args, '--region', REGION, '--output', 'json', '--no-cli-pager'])

def deploy(request, directory, run=aws, now=time.monotonic, sleep=time.sleep, timeout=1320):
    request = validate_request(request)
    command_id = None
    try:
        sent = run(['send-command', '--document-name', DOCUMENT, '--document-version', '1', '--instance-ids', INSTANCE, '--timeout-seconds', '60', '--parameters', json.dumps({key: [value] for key, value in request.items()}), '--comment', 'GWRK approved release ' + request['runId']])
        command_id = sent['Command']['CommandId']
        if not re.fullmatch(r'[0-9a-f-]{36}', command_id):
            raise DeploymentError('INVALID_COMMAND_ID')
        save(directory, 'deployment-receipt.json', {**request, 'ok': False, 'state': 'dispatched', 'commandId': command_id})
        deadline = now() + timeout
        while now() < deadline:
            try:
                invocation = run(['get-command-invocation', '--command-id', command_id, '--instance-id', INSTANCE, '--plugin-name', 'deployRelease'])
            except DeploymentError:
                sleep(10)
                continue
            status = invocation.get('Status')
            if status not in ('Pending', 'InProgress', 'Delayed', 'Success', 'Cancelled', 'TimedOut', 'Failed', 'Cancelling'):
                raise DeploymentError('INVALID_PROVIDER_STATUS')
            if status in ('Pending', 'InProgress', 'Delayed'):
                sleep(10)
                continue
            try:
                receipt = validate_receipt(json.loads(invocation.get('StandardOutputContent', '')), request)
            except (json.JSONDecodeError, DeploymentError) as error:
                raise DeploymentError('INVALID_HOST_RECEIPT') from error
            if status != 'Success' and receipt['ok']:
                raise DeploymentError('SSM_RECEIPT_STATUS_MISMATCH')
            save(directory, 'deployment-receipt.json', {**receipt, 'commandId': command_id, 'ssmStatus': status})
            if status != 'Success' or not receipt['ok']:
                raise DeploymentError('HOST_DEPLOYMENT_FAILED')
            return receipt
        raise DeploymentError('POLL_TIMEOUT')
    except (DeploymentError, KeyError, TypeError) as error:
        code = str(error) if isinstance(error, DeploymentError) else 'INVALID_PROVIDER_RESPONSE'
        existing = directory / 'deployment-receipt.json'
        prior = json.loads(existing.read_text()) if existing.exists() else {}
        if prior.get('state') not in ('complete', 'rolled_back', 'blocked', 'recovery_required'):
            save(directory, 'deployment-receipt.json', {**request, 'ok': False, 'state': 'recovery_required', 'commandId': command_id, 'error': code})
        raise DeploymentError(code) from error

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('preflight', 'deploy'))
    parser.add_argument('--receipt-dir', required=True, type=Path)
    args = parser.parse_args()
    try:
        if args.mode == 'preflight':
            preflight(args.receipt_dir)
        else:
            request = json.loads((args.receipt_dir / 'deployment-request.json').read_text())
            # Reject stale work again after environment approval and OIDC setup.
            validate_request(request)
            if gh('git/ref/heads/main')['object']['sha'] != request['sourceCommit']:
                raise DeploymentError('STALE_RELEASE_SOURCE')
            deploy(request, args.receipt_dir)
    except (DeploymentError, OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        code = str(error) if isinstance(error, DeploymentError) else 'INVALID_DEPLOYMENT_INPUT'
        path = args.receipt_dir / 'deployment-receipt.json'
        prior = {}
        if path.exists():
            try:
                prior = json.loads(path.read_text())
            except (OSError, ValueError):
                pass
        if args.mode == 'preflight' or prior.get('state') not in ('complete', 'rolled_back', 'blocked', 'recovery_required') or 'error' not in prior:
            identity = {key: prior[key] for key in PATTERNS if key in prior}
            command_id = prior.get('commandId')
            save(args.receipt_dir, 'deployment-receipt.json', {**identity, 'ok': False, 'state': 'recovery_required' if command_id else 'blocked', **({'commandId': command_id} if command_id else {}), 'error': code})
        print(code, file=sys.stderr)
        return 1
    return 0

if __name__ == '__main__':
    sys.exit(main())
