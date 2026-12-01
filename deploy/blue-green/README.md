# Blue-green release deployment

The Release workflow owns routine production deployment. Codex and developer laptops do not run deployment steps. Blocked: first activation requires the reviewed bootstrap and AWS provisioning.

Release Please advances beta versions through its [prerelease strategy](https://github.com/googleapis/release-please/blob/main/src/versioning-strategies/prerelease.ts). The configuration does not pin a release number.

| Component | Responsibility |
|---|---|
| Release workflow | Source CI and published asset identity |
| AWS deployment role | Fixed Systems Manager command |
| Host controller | Staging and traffic promotion |
| Runtime slots | One background-effects owner |
| Reconcile timer | Owner recovery after process restart |
| Retention guard | Protected releases and disk preflight |

## Deployment

The host checks source provenance before downloading assets. It requires identical migration inventories. The installer stages the package without changing release pointers. Retention protects both slots and the rollback release.

The candidate starts in standby. The controller checks its identity before draining the incumbent. It promotes the candidate after work drains. It then replaces the gateway routing document atomically. The document uses a `.yaml` filename and JSON serialization. Traefik ignores `.json` files in its watched directory. The [file-provider contract](https://doc.traefik.io/traefik/providers/file/) requires YAML or TOML.

Public checks verify the selected slot and version. API checks create a viewer credential with a five-minute expiry. They verify project scope and dispatch denial. They revoke the credential before completion. Secrets remain in a private host file and memory.

The controller deletes owned download files after the command finishes. Installed releases remain subject to retention. An unknown file stops deletion of that entry.

## Failure handling

A drain timeout preserves running work and ownership. The incumbent resumes after transport shutdown settles. Promotion stops if the drain fails.

A failed candidate returns traffic to the incumbent. Code rollback uses the same database. It restores the original release pointers. It does not restore an old database snapshot.

The journal records intent before every effect. A retry recovers an interrupted command before accepting new work. An unresolved recovery blocks another deployment. The host command has a deadline below Systems Manager's command timeout.

The reconcile timer uses the same host lock. It recovers an interrupted journal before checking ownership. It promotes the recorded slot after a restart. It refuses a conflicting owner or an unverified process.

## First activation

The legacy server uses an exclusive ledger lock. It cannot overlap with a slot process. [AWS provisioning](aws/README.md) sets up the deployment role and managed host.

The [bootstrap](BOOTSTRAP.md) runs once under host supervision. It must preserve existing work before converting the legacy service. [The deployment plan](../../docs/operations/blue-green/plan.md) defines acceptance and rollback. Production activation remains a separate gate from source review.

## Verification

Run host controller regressions with `python3 -B -m unittest discover -s tests/blue-green -p 'test_*.py'`.

After building the package, run `tests/blue-green/runtime-linux-proof.sh`. The proof starts two real processes in a Linux container without network access. It tests ownership transfer and preserved work. Required Node 22 CI runs this proof.

[Proposed deployment decision](../../docs/decisions/ADR-015-automated-blue-green-deployment.md) records the architecture. [Deployment assessment](../../docs/operations/blue-green/plan-stress-test.md) records the plan review.
