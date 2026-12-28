# Legacy service conversion

The bootstrap converts the legacy service into two immutable release slots under a systemd-owned job. Blocked: a reviewed release containing the complete slot runtime must exist before conversion. AWS administrator provisioning remains separate. These tests perform no live conversion.

After conversion, the Release workflow owns deployment. The bootstrap receipt proves conversion only. The first successful normal Actions deployment receipt qualifies pipeline automation. Codex and a laptop are not part of the normal deployment loop.

## Required evidence

| Requirement | Acceptance |
|---|---|
| Official candidate | Published tag with matching source CI and archive checksum |
| Release staging | Reviewed installer with mandatory retention and stage-only behavior |
| Runtime | Complete controller bundle and tested standby controls |
| Schema | Identical migration names and SHA-256 digests across both manifests and the applied ledger |
| Service account | Existing `gwrk` user and group |
| Host tooling | Linux systemd, Docker Compose, Node.js 22, pnpm 9.15.9 |
| Root paths | Root-owned files beneath directories that unprivileged users cannot replace |

Read-only host inspection found 23 applied migration rows with no missing digests. The bootstrap compares actual inventories rather than assuming a row count.

The installed SSM agent reports version 3.3.4793.0. The instance-profile query returned no profile. The `gforge-dev` operator cannot describe SSM managed instances or validate CloudFormation templates. Those facts do not establish pipeline connectivity. An authorized administrator must complete [AWS provisioning](aws/README.md).

## Host layout

| Purpose | Path |
|---|---|
| Controller bundle | `/usr/local/lib/gwrk-deploy` |
| Controller executable | `/usr/local/libexec/gwrk-deploy` |
| Configuration | `/etc/gwrk/deploy.json` |
| Common environment | `/etc/gwrk/hosted.env` |
| Original environment | `/etc/gwrk/published-beta6.env` |
| Org GitHub tokens | `/etc/gwrk/secrets/github-orgs/<org>` (`0640 root:gwrk`) |
| Deployment journal | `/var/lib/gwrk-deploy` |
| Releases | `/opt/gwrk/releases` |
| Shared ledger | `/var/lib/gwrk/gwrk.db` |
| Gateway configuration | `/opt/gwrk/gateway/traefik/deployment.yaml` |

The common environment copies every byte of the original file and uses `root:gwrk` ownership with mode `0640`. The original environment remains available for legacy recovery. The bootstrap never evaluates environment files in a shell.

The fixed acceptance project is `gwrk`. Its checkout is `/var/lib/gwrk/repos/gwrk-slack-live-fb2c23c9`.

## Launch

An administrator performs this step once on the host. The reviewed source directory must contain the full controller bundle. Its sibling `linux-runner` directory must contain the reviewed installer. Keep the official archive and its checksum sidecar in a root-owned private directory. Keep the manifest there too.

Use the published release identity in this command. The placeholders represent verified values.

```sh
sudo python3 /root/reviewed-gwrk/deploy/blue-green/bootstrap-host.py launch \
  --source-dir /root/reviewed-gwrk/deploy/blue-green \
  --archive /var/lib/gwrk-deploy/bootstrap-assets/gwrk-cli-v1.6.0-beta.7.tgz \
  --manifest /var/lib/gwrk-deploy/bootstrap-assets/release-manifest.json \
  --release-tag cli-v1.6.0-beta.7 \
  --source-commit VERIFIED_COMMIT \
  --archive-sha256 VERIFIED_ARCHIVE_SHA256 \
  --run-id VERIFIED_NUMERIC_RELEASE_RUN_ID
```

The launcher installs the root-owned bootstrap service and returns after requesting its start. The systemd service owns subsequent waiting and recovery. Disconnecting the invoking client does not cancel conversion.

The bootstrap rejects a different identity once its request exists. It also rejects existing controller configuration that differs from the fixed host configuration. Preserve the journal when investigating a conflict.

## Conversion sequence

1. Save original unit and gateway files with release-pointer metadata.
2. Verify official release identity and applied migration digests.
3. Stage through the retention-aware installer without advancing pointers.
4. Install the candidate's verified controller bundle.
5. Convert the original gateway configuration using the candidate's Node YAML parser.
6. Recreate only the existing Traefik service with file watching enabled.
7. Prepare the immutable slot units and fixed slot environment files.
8. Request graceful shutdown of `gwrk-runner.service` and wait for systemd quiescence.
9. Save a quiescent SQLite backup that includes committed WAL data.
10. Start both slots and verify standby identity.
11. Promote blue and switch traffic to its port.
12. Verify public traffic and the controller's authorization probes.
13. Commit release pointers and recorded ownership.
14. Disable the legacy unit and enable the slot units with the reconciliation timer.

The generated routing document uses the provider-recognized filename `deployment.yaml`. Its JSON serialization is valid YAML. The original `dynamic.yaml` is saved separately. The gateway conversion preserves parsed authentication and TLS settings. Its Compose change replaces only `--providers.file.watch=false` with `--providers.file.watch=true`. The normal path recreates `gwrk-hosted-pilot`'s Traefik service once. It leaves the OAuth service running. It changes no DNS or certificates.

Blue listens on port 18790. Green listens on port 18791. Both slots open the same ledger and start in standby.

## Shutdown and recovery

The legacy stop guard uses `KillMode=mixed` to send the initial SIGTERM only to the main process. It sets `TimeoutStopSec=infinity` and `SendSIGKILL=no`. It also disables SIGHUP delivery to children. These settings follow the documented [systemd kill behavior](https://www.freedesktop.org/software/systemd/man/262/systemd.kill.html). An unfinished stop returns a pending result. Systemd retries the bootstrap without a forced termination or database backup. Active work may extend the conversion window.

The launcher holds the shared deployment lock across identity checks and root-owned installation. It releases that lock after scheduling the systemd job. The worker retries if that short launch lock remains held.

Original snapshot files publish through atomic replacement after file and parent-directory synchronization. Recorded hashes guard the snapshot fast path and rollback. A truncated snapshot blocks recovery before service or gateway restoration.

The bootstrap records intent before effects. A repeated completed request returns its saved receipt. A crash after slot startup triggers recovery rather than another promotion attempt.

Recovery proves both slots drained or stopped before restoring the legacy unit and gateway. If that proof fails, the receipt records `recovery_required` and the legacy service remains stopped. A slot drain timeout never authorizes killing its workers.

The quiescent database backup is forensic evidence. Recovery never restores it. Candidate writes remain in the shared ledger when the identical-schema legacy service resumes.

Original files live under `/var/lib/gwrk-deploy/bootstrap-original`. The graceful legacy stop guard remains installed after recovery. The bootstrap preserves its request and receipt instead of silently retrying a completed rollback.

## Operator checks

```sh
sudo systemctl status gwrk-bootstrap.service
sudo journalctl -u gwrk-bootstrap.service
sudo cat /var/lib/gwrk-deploy/bootstrap-receipt.json
sudo systemctl status gwrk-reconcile.timer
```

Keep these records on the host. Do not upload these private host records into workflow artifacts.

The [beta.7 recovery procedure](../../docs/operations/blue-green/bootstrap-recovery-2026-11-30.md) preserves failed-attempt evidence before a corrected conversion.

The [gateway recovery procedure](../../docs/operations/blue-green/gateway-provider-recovery-2026-11-30.md) covers the beta.8 rollback and the guarded routing-file configuration update.

A terminal rollback needs owner review before a new conversion attempt. A `recovery_required` receipt needs inspection of actual service ownership. Do not erase the journal or start the legacy service to bypass that state.

## Validation limits

The behavioral suite covers phase order and idempotency. It tests pending shutdown without rollback and verifies interrupted-start recovery. It also tests SQLite WAL backup behavior and synthetic gateway conversion. A main-process shutdown fixture proves that its child completes without receiving SIGTERM. Competing-launch tests verify lock exclusion. Snapshot tests interrupt a copy and reject a truncated saved file. A recovery adapter test proves both drains precede legacy restoration.

The first normal workflow rerun exercises a full slot cycle with the bootstrap artifact. It qualifies green before draining blue. The normal deployment journal then deduplicates the same GitHub run ID. The bootstrap never seeds that journal.

The suite does not execute systemd or Docker against the production host. It does not qualify an unpublished candidate or prove SSM registration. The first live conversion requires the reviewed package and administrator prerequisites above.
