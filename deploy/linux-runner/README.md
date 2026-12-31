# Linux runner

Run one private gwrk server under systemd. Blocked for the live pilot until the host, gateway and credentials are ready.

## Install

Use a root shell for service setup. The commands use the paths in `.env.example`.

1. Create the Linux `gwrk` user and group. Give them ownership of `/var/lib/gwrk` and `/run/gwrk` with mode `0750`. Keep `/opt/gwrk` writable by the operator.
2. Install Node.js 22 or newer with the ABI and architecture in the release manifest. Install pnpm 9.15.9 and `flock`. Install Git and the GitHub CLI.
3. Download the release archive with its checksum and manifest. Download `install-release.sh` from the same GitHub release. Run `bash install-release.sh ARCHIVE release-manifest.json /opt/gwrk` as the operator.
4. Create the pilot checkout as `gwrk` under `/var/lib/gwrk/repos`. Match its credential-free GitHub origin to `GWRK_PILOT_REPO_URL`. Initialize from the checkout.

   ```bash
   : "${RUNNER_GIT_NAME:?Set the runner Git author name}"
   : "${RUNNER_GIT_EMAIL:?Set the runner Git author email}"
   : "${RUNNER_GIT_SIGNING_KEY:?Set the service-owned SSH signing key path}"
   runuser -u gwrk -- git -C /var/lib/gwrk/repos/pilot config user.name "$RUNNER_GIT_NAME"
   runuser -u gwrk -- git -C /var/lib/gwrk/repos/pilot config user.email "$RUNNER_GIT_EMAIL"
   runuser -u gwrk -- git -C /var/lib/gwrk/repos/pilot config gpg.format ssh
   runuser -u gwrk -- git -C /var/lib/gwrk/repos/pilot config user.signingkey "$RUNNER_GIT_SIGNING_KEY"
   runuser -u gwrk -- git -C /var/lib/gwrk/repos/pilot config commit.gpgsign true
   cd /var/lib/gwrk/repos/pilot
   runuser -u gwrk -- env GWRK_HOME=/var/lib/gwrk GWRK_RUNTIME_DIR=/run/gwrk \
     node /opt/gwrk/current/dist/cli.js init --non-interactive --server
   ```

   Register only the signing public key with the GitHub account before dispatch. Keep its private key service-owned with mode `0600`. Configure the [repository-local Git helper](#hosted-checkout-git-configuration) before the first dispatch.

5. Copy `.env.example` to `/etc/gwrk/runner.env`. Fill in the pilot repository and approved agent ID. Match the project bind to the private listener in `runner.env`. Configure one worker and one approved local agent backend for define and implement. Give that backend one registry slot and one fallback entry.
6. Set `AGENT_PROBE_SOURCE`, `PILOT_GIT_CREDENTIAL_SOURCE` and `AGENT_CREDENTIAL_SOURCE` to the source file paths. Install the probe at `GWRK_AGENT_PROBE` and supply the [credentials](#credentials). If you enable Slack, supply both Slack credential files before starting the service.

   ```bash
   mkdir -p /usr/local/libexec
   install -o root -g root -m 0755 "$AGENT_PROBE_SOURCE" /usr/local/libexec/gwrk-agent-probe
   install -d -o root -g gwrk -m 0750 /etc/gwrk/secrets
   install -o root -g gwrk -m 0640 "$PILOT_GIT_CREDENTIAL_SOURCE" /etc/gwrk/secrets/pilot-git-credential
   install -o root -g gwrk -m 0640 "$AGENT_CREDENTIAL_SOURCE" /etc/gwrk/secrets/agent-credential
   ```

7. Install `gwrk-runner.service` in `/etc/systemd/system`. Reload systemd and start the service.

   ```bash
   systemctl daemon-reload
   systemctl enable --now gwrk-runner.service
   ```

Use the Google sign-in gateway for browser traffic. Keep the runner behind a private bind. Connect the gateway to the enrolled project authorization boundary before exposing runner routes.

## Credentials

Keep `/etc/gwrk/secrets` owned by `root:gwrk` with mode `0750`. Write one value per file with mode `0640`.

Use per-org GitHub tokens under `/etc/gwrk/secrets/github-orgs/<org>`. That keeps each organization's credential isolated. When `github-orgs/` exists, `credentials.sh` unsets ambient `GH_TOKEN` and `GITHUB_TOKEN`. It validates every file in that directory. It fails closed if a project's owner file is missing.

| File | Consumer |
|---|---|
| `github-orgs/gforge-esc` | Git and `gh` operations for `gforge-esc/*` repos |
| `github-orgs/dgonzo` | Git and `gh` operations for `dgonzo/*` personal repos |
| `github-orgs/wisecodeai` | Git and `gh` operations for `wisecodeai/*` repos |
| `pilot-git-credential` | Legacy single-repo fallback when `github-orgs/` does not exist |
| `agent-credential` | Approved agent wrapper through `GWRK_AGENT_CREDENTIAL_FILE` |
| `slack-bot-token` | Slack Socket Mode when `GWRK_SLACK_ENABLED=1` |
| `slack-app-token` | Slack Socket Mode when `GWRK_SLACK_ENABLED=1` |

Install the per-org directory and tokens as root:

```bash
install -d -o root -g gwrk -m 0750 /etc/gwrk/secrets/github-orgs
install -o root -g gwrk -m 0640 "$GFORGE_PAT_SOURCE" /etc/gwrk/secrets/github-orgs/gforge-esc
install -o root -g gwrk -m 0640 "$DGONZO_PAT_SOURCE" /etc/gwrk/secrets/github-orgs/dgonzo
# Add wisecodeai for WiseCode repos enrolled on this host:
install -o root -g gwrk -m 0640 "$WISECODE_PAT_SOURCE" /etc/gwrk/secrets/github-orgs/wisecodeai
```

Use a fine-grained PAT scoped to the selected repositories inside that org.

| Permission | Access | Use |
|---|---|---|
| Contents | read and write | Push worker branches and delete merged branches |
| Pull requests | read and write | Open and update and merge PRs and run harvest |
| Issues | read and write | Post `gh pr comment` reviews and issue tracking |
| Checks | read-only | Poll `gh pr checks` CI status |
| Commit statuses | read-only | Poll legacy statuses in `gh pr checks` |
| Metadata | read-only | Required by GitHub for `gh api` |
| Actions | read-only | Optional workflow run inspection |

Leave Account permissions set to None.

### Generating fine-grained GitHub tokens

Open GitHub Settings. Select Developer settings. Open Personal access tokens and then Fine-grained tokens. Click Generate new token. Generate one token per owner.

| Token file | Resource owner | Repository access | Expiration |
|---|---|---|---|
| `github-orgs/dgonzo` | `dgonzo` personal account | Only select repositories | 90 days |
| `github-orgs/wisecodeai` | Exact WiseCode org slug | Only select repositories | 90 days |

Select only the repositories this host runs. For `dgonzo`, select your personal repositories. For `wisecodeai`, select `daybook` and match the filename in `github-orgs/` to the exact lowercase owner in `git config --get remote.origin.url`. If the org requires approval for fine-grained PATs, request admin approval before running preflight. A single-operator host can serve `gforge-esc` and `dgonzo` and `wisecodeai` together with per-org tokens.

### Reusing the existing `gforge-esc` token

If the host already stores a working `gforge-esc` token at `/etc/gwrk/secrets/pilot-git-credential`, copy it instead of generating a new token. Creating `github-orgs/` disables the single-repo fallback, so copy `gforge-esc` before restarting the runner.

```sh
install -d -o root -g gwrk -m 0750 /etc/gwrk/secrets/github-orgs
install -o root -g gwrk -m 0640 /etc/gwrk/secrets/pilot-git-credential /etc/gwrk/secrets/github-orgs/gforge-esc
```

`gwrk` strips `GH_TOKEN` and `GITHUB_TOKEN` from `worktree.setup` and tests. It strips them from agent CLI subprocesses too. Only `gwrk`'s own `git` and `gh` calls receive the matching org token.

Install the approved provider CLI and its operator-owned wrapper on the host. The wrapper reads the credential file without printing it. Set `GWRK_AGENT_PROBE` to a root-owned executable that takes the approved plugin ID and runs a headless request with tools disabled. Use the same credential path and provider configuration for the probe and the installed agent wrapper. Preflight validates every org token file. It probes the pilot repository with its matching org token in a subshell. It also bounds the headless probe and rejects Telegram configuration.

Rotate or revoke one org token at GitHub without affecting other orgs. Replace that single file in `/etc/gwrk/secrets/github-orgs/<org>` and restart the service to run preflight again. Revoke Slack credentials in the Slack app settings.

## Hosted checkout Git configuration

Give each enrolled GitHub HTTPS checkout a repository-local credential helper. Verify its origin against the enrolled repository before changing Git configuration. Run these commands as the service account from that checkout.

```bash
git config --local credential.https://github.com.helper '!gh auth git-credential'
git config --local --replace-all remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
```

The GitHub CLI helper uses the existing service token. The runner filters inherited Git selectors before execution. The repository-local helper remains available in worker worktrees. A normal fetch refspec lets GitHub CLI find a pushed feature branch.

As the service account, verify a push dry run with `GIT_CONFIG_COUNT` and `GIT_CONFIG_PARAMETERS` unset. Use the same credential environment as the worker. After an authorized branch push, verify that `git rev-parse --symbolic-full-name @{upstream}` returns its remote-tracking branch.

## Bun runtime and swap

Hosted repositories that declare `"buildSystem": "bun"` need Bun on the runner `PATH` for post-merge harvest gates. Small hosts such as `t3a.small` also need swap headroom during `bun install` and Vitest gate runs. Run these commands from a root shell.

1. Add a persistent 2 GB swap file if the host has no swap.

   ```sh
   fallocate -l 2G /swapfile
   chmod 600 /swapfile
   mkswap /swapfile
   swapon /swapfile
   echo '/swapfile none swap sw 0 0' >> /etc/fstab
   free -m
   ```

2. Install the Bun version matching the enrolled repository's `packageManager` field. Verify the SHA256 digest before installing into `/usr/local/bin`.

   ```sh
   BUN_VERSION=1.4.5
   BASE="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}"
   TMPDIR=$(mktemp -d)
   curl -fsSL "$BASE/bun-linux-x64.zip" -o "$TMPDIR/bun-linux-x64.zip"
   curl -fsSL "$BASE/SHASUMS256.txt" -o "$TMPDIR/SHASUMS256.txt"
   (cd "$TMPDIR" && grep ' bun-linux-x64.zip$' SHASUMS256.txt | sha256sum -c -)
   unzip -q "$TMPDIR/bun-linux-x64.zip" -d "$TMPDIR"
   install -o root -g root -m 0755 "$TMPDIR/bun-linux-x64/bun" /usr/local/bin/bun
   ln -sf /usr/local/bin/bun /usr/local/bin/bunx
   rm -rf "$TMPDIR"
   runuser -u gwrk -- env HOME=/var/lib/gwrk bun --version
   ```

3. Warm dependencies once as the `gwrk` service account so harvest gates reuse the cached packages.

   ```sh
   runuser -u gwrk -- env HOME=/var/lib/gwrk sh -c 'cd /var/lib/gwrk/repos/<slug> && bun install --frozen-lockfile'
   ```

4. Install `make` and `ripgrep` if enrolled repository gate scripts call them.

   ```sh
   apt-get update && apt-get install -y make ripgrep
   runuser -u gwrk -- make --version
   runuser -u gwrk -- rg --version
   ```

## Automatic retention

The installer runs retention and a disk preflight before extraction, dependency installation or activation. It holds the same lock as rollback throughout installation.

Retention protects the running release plus `current` and `previous`. The incoming version also stays protected. It also keeps two recent unprotected releases. A release containing configured state or credentials cannot expire. Unknown files remain untouched. Interrupted cleanup restores owned parked releases before applying the current protection policy.

The installer records cleanup and disk results under `/opt/gwrk/.retention/receipts`. If cleanup fails or space remains short, installation stops before activation. The active release stays available.

[Native verification and release builds](../verification/README.md) use mandatory guards too. They retain two completed disposable payloads and preserve proof receipts. Kernel leases protect work in progress. Routine retention runs with the operation and needs no manual cleanup step.

## Backup and rollback

Use a root shell for backup and restore so `runuser` can switch to `gwrk`.

- Set `BACKUP_DIR` to a new backup directory outside the release tree. Give `gwrk` write access to its parent directory.

  ```bash
  runuser -u gwrk -- env GWRK_HOME=/var/lib/gwrk GWRK_RUNTIME_DIR=/run/gwrk \
    node /opt/gwrk/current/dist/cli.js db backup --out "$BACKUP_DIR" --format json
  ```

- Set `STATE_DIR` to the restore destination. Give `gwrk` write access to the destination. Stop the runner before restoring.

  ```bash
  systemctl stop gwrk-runner.service
  runuser -u gwrk -- env GWRK_HOME=/var/lib/gwrk GWRK_RUNTIME_DIR=/run/gwrk \
    node /opt/gwrk/current/dist/cli.js db restore --from "$BACKUP_DIR" --state-dir "$STATE_DIR"
  ```

  Retry an interrupted restore with the same backup. Startup and restore hold the same lock next to the ledger. Keep the lock file with the state directory.

- Run `GWRK_RUNTIME_DIR=/run/gwrk /opt/gwrk/current/deploy/linux-runner/rollback-release.sh /opt/gwrk /var/lib/gwrk` as the operator. It checks applied migrations, saves a backup and switches the release under the runtime lock. Check the service and ledger after restart.

Record the real systemd start, unattended worker run and credential revocation in a copy of [live-pilot-record.example.md](live-pilot-record.example.md).
