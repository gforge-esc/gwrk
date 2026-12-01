# Automated blue-green deployment

The release pipeline will deploy approved releases without Codex or a laptop. One slot owns background work. Both slots share the live ledger. Blocked: production activation awaits reviewed code and AWS deployment permissions. The GWRK coordinator owns delivery.

## Acceptance

A passing release stages and checks the inactive slot. It drains the incumbent before transferring ownership. The pipeline switches traffic after promotion. Failed checks return traffic and ownership to the incumbent. Rollback preserves database writes.

The first version accepts identical migration inventories only. A schema change stops before candidate startup. A later migration feature must define backward compatibility before changing that rule.

## Delivery

| Phase | Input | Output | Owner |
|---|---|---|---|
| Runtime | Existing server | Standby and bounded ownership transfer | Runtime worker |
| Host controller | Runtime control socket | Journaled deployment and rollback | Coordinator |
| Pipeline | Published assets | OIDC and scoped SSM dispatch | Pipeline worker |
| Verification | Combined branch | Independent review and Linux CI | Independent reviewer |
| Bootstrap | Reviewed release | Production slots and deployment role | Coordinator |
| Acceptance | Pipeline run | Verified deployment receipt | Coordinator |

Runtime and pipeline work proceed independently. The host controller depends on the runtime socket contract. Verification depends on all three implementations. Bootstrap depends on verification and code approval. Acceptance depends on bootstrap.

## Runtime contract

Two immutable release slots listen on loopback ports 18790 and 18791. Each owns a private runtime directory and control socket. A shared ledger lifetime lock prevents an offline migration or restore while either slot runs. Standby startup verifies applied migration names and digests without applying schema changes.

An exclusive effects lock covers startup recovery and dispatch. It also covers harvest and notification delivery. Slack uses that same lock. A standby rejects operational handlers with HTTP 503 and a retry hint. It can serve the portal and authentication. The candidate becomes active before the gateway switches traffic. The old slot remains available for rollback.

Drain closes admission and pauses new claims. Existing work retains its heartbeat and ownership. A timeout cancels promotion without killing workers. Resume restores the incumbent. Successful drain releases the effects lock after work finishes.

The private Unix socket accepts four actions. They are `status` and `promote` plus `drain` and `resume`. Every reply includes state, slot and release version. Deployment control never appears on the public HTTP API.

## Host contract

The root-owned controller accepts the release tag and source commit. It also requires the archive digest and Actions run identity. It checks provenance and source CI before staging. Mandatory retention protects both running slots and the rollback release. Disk preflight runs before extraction.

The controller records intent before each effect. A retry reconciles an interrupted run before doing new work. An unresolved recovery blocks another deployment. An operating-system lock serializes host commands.

Traefik watches a directory containing one `deployment.yaml` routing document. The controller serializes its content as JSON, which the YAML reader accepts. The controller changes the origin service and login-admission target together through one atomic replacement. Google configuration, TLS files and auth middleware remain stable.

Rollback drains the candidate before resuming the incumbent. It switches code against the same ledger. It never restores a database snapshot after traffic has accepted new writes.

## Pipeline contract

The Release workflow invokes deployment after publishing assets. It does not rely on a second workflow receiving a release event from GitHub's workflow token. Required source CI must pass first.

GitHub OpenID Connect gets short-lived AWS credentials. The deployment role can invoke one fixed Systems Manager document on one host. It cannot run arbitrary shell commands. Parameters cannot contain shell code. The host command continues within its own bound if the Actions client disconnects.

## Production prerequisites

The existing host runs the Systems Manager agent. The local AWS operator identity cannot query Systems Manager inventory. The deployment role and host instance profile need provisioning through reviewed infrastructure code. Production setup must verify the agent version and managed-node registration.

Beta.6 lacks slot controls. Bootstrap therefore requires one bounded conversion from the legacy unit. The bootstrap must wait for existing work and preserve the ledger. Routine deployments after conversion use the pipeline.

Before conversion, save the loaded service configuration and gateway routing. Save both release pointers in the same receipt. Verify identical schema inventories before starting a slot. Keep the legacy release protected throughout conversion.

Close legacy admission before waiting for work to finish. A drain timeout cancels conversion before ownership transfer. Do not kill the worker. Restore admission only after pending intake shutdown settles.

If a slot has acquired ownership, drain it before restoring the legacy service. Verify ledger compatibility before restarting legacy code. Restore the saved gateway and pointer configuration. Never restore the preconversion database after accepting later writes.

The coordinator owns first conversion and production acceptance. The host controller owns code rollback during acceptance. Production activation stops if either path lacks verified recovery evidence.

## Completion evidence

- Standby starts without recovery or schema writes. It starts no workers or pollers. It does not connect Slack.
- Duplicate promotion leaves one effects owner.
- Drain timeout preserves active work and resumes the incumbent.
- Controller failures recover at every ownership boundary.
- Rollback preserves writes accepted after traffic switches.
- Retention preserves both slots and rollback artifacts.
- Login, logout and project authorization survive a traffic switch.
- Required CI and native Linux integration pass on the final head.
- A production Actions run produces a successful deployment receipt.
