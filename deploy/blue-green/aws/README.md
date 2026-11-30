# Production pipeline bootstrap

The Release workflow deploys published assets through GitHub OpenID Connect (OIDC) and one AWS Systems Manager (SSM) document. Blocked: an AWS administrator must complete the provisioning steps below. This change performs no AWS mutation.

| Boundary | Scope |
|---|---|
| AWS account | `469351852979` |
| Region | `us-east-2` |
| Instance | `i-0e1e1453967c7c1c8` |
| GitHub repository | `gforge-esc/gwrk` |
| GitHub environment | `gwrk-production` |
| Deployment document | `GwrkDeployRelease`, version `1` |

## Operator prerequisites

The current operator cannot call `ssm:DescribeInstanceInformation`. An active SSM agent process alone does not prove managed-node registration. The instance has no listed IAM instance profile. An AWS administrator must verify these facts before activation.

1. Review [bootstrap.json](bootstrap.json) with the AWS administrator.
2. Create the CloudFormation stack in the account and region above with `CAPABILITY_NAMED_IAM`.
3. Associate the resulting `gwrk-production-ssm-instance` profile with the exact instance.
4. Confirm SSM agent version 3.3.2746.0 or later and a healthy managed-node connection.
5. Install the reviewed controller as root-owned `/usr/local/libexec/gwrk-deploy` with root-owned configuration at `/etc/gwrk/deploy.json`.
6. Run the host controller acceptance tests.
7. Configure GitHub environment `gwrk-production` to allow deployments from protected `main` only.
8. Preserve human approval through protected merge and release policy. Add an environment reviewer if the owner requires separate deployment approval.
9. Verify the exact document content and version before enabling the release handoff.

The template creates resources but does not attach the instance profile or install host code. The administrator needs the following provisioning permissions.

- CloudFormation stack management.
- Scoped IAM role and instance-profile provisioning.
- Creation of the fixed SSM document.
- Instance-profile association on the named instance.
 The deployment role receives none of those permissions.

The instance role grants SSM transport and registration. It grants no application data access or command dispatch. Network access must permit SSM transport and the controller's approved release downloads. The host retains its existing runtime credentials.

## Permissions

The GitHub role trusts only the existing GitHub OIDC provider and the exact repository environment subject. It grants `ssm:SendCommand` on the named document and instance. It grants `ssm:GetCommandInvocation` with a region condition. That API does not support resource-level restriction. The role cannot use the public `AWS-RunShellScript` document. It has no document administration or IAM permissions. It cannot cancel commands.

The custom document uses the `aws:runShellScript` plugin to invoke one installed executable. Its four string parameters use anchored patterns and `ENV_VAR` interpolation. Every parameter accepts only a release identity field. Unsupported agents fail because the required environment variables are absent. There is no legacy interpolation fallback.

See AWS's [parameter interpolation documentation](https://docs.aws.amazon.com/systems-manager/latest/userguide/documents-syntax-data-elements-parameters.html) and [Run Command IAM examples](https://docs.aws.amazon.com/systems-manager/latest/userguide/security_iam_id-based-policy-examples.html).

## Release handoff

The deployment job depends on the asset publication job in the same Release workflow. GitHub releases created with `GITHUB_TOKEN` do not require another workflow event. The job waits for successful source CI before assuming its AWS role. Both `ci (20)` and `ci (22)` must pass.

The client verifies the release identity against its manifest and checksum. The tag must match both the publishing workflow commit and current `main`. It rechecks `main` after waiting for CI and before dispatch. The controller must also reject downgrades and stale release identities. An exact active tuple is an idempotent success on the host.

Rerun the failed deployment job within the original workflow run. Each explicit attempt gets its own deployment identity. A full workflow rerun may produce no release-please output and skip deployment. A newer `main` blocks an older queued deployment. Do not bypass that check by dispatching an older release manually.

## Receipts and recovery

The client sends one SSM command and polls for up to 22 minutes. The document bounds host execution to 20 minutes. The host must supervise descendants and release its deployment capacity on every exit.

The host prints one JSON receipt. Its fields follow this contract.

```text
ok: boolean
state: complete | rolled_back | blocked | recovery_required
releaseTag: approved cli-v tag
sourceCommit: 40 lowercase hexadecimal characters
archiveSha256: 64 lowercase hexadecimal characters
runId: numeric deployment attempt ID
activeSlot: blue | green | null, optional
activeVersion: package version, optional
checks: fixed check names mapped to booleans
error: uppercase fixed code, optional
```

 `activeVersion` is the package version without `cli-v`. The check names are fixed.

The client derives `runId` from the GitHub run and attempt. It multiplies the run ID by 10,000 before adding the attempt number. Attempts range from 1 through 9,999. A deliberate workflow rerun can retry after a safe rollback. Repeated delivery of the same attempt returns the recorded result. An unfinished recovery still blocks a new attempt.

```text
provenance
compatibility
stage
start
ready
drain
promote
switch
verify
commit
```

 Every check must be true for completion. Failed and rolled-back operations exit nonzero.

The client retains the validated host receipt with the command ID and SSM status. It never uploads raw provider stderr or arbitrary command output. GitHub uploads the request and receipt after success or failure. A polling timeout records `recovery_required` and the command ID. It does not resend or assume the host stopped. An operator must inspect the durable host receipt before deciding whether recovery is required.
