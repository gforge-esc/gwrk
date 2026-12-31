# Human Consumer Guide (v1.6.0-beta.19)

Install gwrk from a verified release archive and initialize your own repository. Then ship one bounded phase at a time. The human owner keeps final merge authority. Blocked: none.

> Release note: install `cli-v1.6.0-beta.19` or later for per-org GitHub token isolation, per-project `worktree.setup`, automatic worktree package installation, and baseline failure diagnostics.

## Runtime support

| Environment | Node.js | pnpm | Platform |
|---|---|---|---|
| Local CLI | 20, 22 or 26 | Installer selects 9.15.9 | macOS or Linux |
| CI | 20 and 22 | 9.15.9 | Ubuntu |
| Hosted Linux runner | 22 | 9.15.9 | Linux x64 |

## 1. Install gwrk

### Local workstation install

Download the standalone workstation installer from GitHub Latest. It selects the promoted release and verifies its archive and manifest before installation. It builds and tests the SQLite native binding for the Node runtime on your machine before activating the CLI.

```bash
(
INSTALLER_DIR=$(mktemp -d) &&
curl -fsSL https://github.com/gforge-esc/gwrk/releases/latest/download/install-workstation.mjs -o "$INSTALLER_DIR/install-workstation.mjs" &&
node "$INSTALLER_DIR/install-workstation.mjs"
) && export PATH="${GWRK_HOME:-$HOME/.gwrk}/bin:$PATH" && gwrk --version
```

The installer uses pnpm 9.15.9 for frozen dependencies and runs the pinned SQLite package's native install script. It works with newer pnpm versions installed on the machine. Keep the GWRK bin directory on your PATH by adding the export command to your shell profile. The legacy `scripts/install.sh` helper lacks these checks.

(workstation-updates)=
### Workstation updates

With beta.14 or later installed, run these commands from any directory.

```bash
gwrk update --check
gwrk update
gwrk --version
```

The command uses GitHub Latest for beta and general availability (GA) releases. Updates verify the archive checksum and release manifest. They install frozen dependencies and test the new command and SQLite runtime before switching the launcher. The previous release and project data stay on disk. If an existing release directory conflicts, the updater installs a new directory.

The updater supports workstation releases under `~/.gwrk` or `GWRK_HOME`. It checks the active launcher on your PATH. A matching legacy launcher is redirected to the managed launcher. Source checkouts and package manager installations must use their own installation method. Hosted runners use the production deployment workflow.

The updater pins pnpm 9.15.9 via Corepack or npm when needed. It runs the native SQLite install script with the launcher Node runtime. Run `gwrk update --repair` to reinstall the current promoted release if its SQLite binding is missing or incompatible. If an update fails before activation, the old launcher continues to work. A hard interruption may leave `.workstation-update.lock` in the GWRK home directory. Confirm no update process is running before removing that directory and retrying.

Interactive commands check for a new promoted release once per day and print an update notice. Offline checks fail quietly. Agent and non-interactive commands skip notices. Set `GWRK_NO_UPDATE_CHECK=1` to disable automatic checks. An explicit `gwrk update --check` still queries GitHub.

If you have an earlier release, use the verified workstation install above once to get the update command.

### Linux runner install (operator-only)

The hosted runner installer is `install-release.sh` from the same release. Its arguments are `TARBALL MANIFEST [RELEASE_ROOT]`. The release root defaults to `/opt/gwrk`.

| Requirement | Value |
|---|---|
| Operating system | Linux |
| Node.js | 22, matching `nodeAbi` in `release-manifest.json` |
| CPU architecture | Matching `arch` in `release-manifest.json` (`x64`) |
| pnpm | Exactly `9.15.9` |
| Checksum file | `TARBALL.sha256` beside the tarball |

```bash
TAG=cli-v1.6.0-beta.14
BASE="https://github.com/gforge-esc/gwrk/releases/download/$TAG"
curl -fsSLO "$BASE/gwrk-$TAG.tgz"
curl -fsSLO "$BASE/gwrk-$TAG.tgz.sha256"
curl -fsSLO "$BASE/release-manifest.json"
curl -fsSLO "$BASE/install-release.sh"
bash install-release.sh "gwrk-$TAG.tgz" release-manifest.json /opt/gwrk
node /opt/gwrk/current/dist/cli.js --version
```

The installer checks the archive digest against the manifest and the `.sha256` file before extraction. It rejects links, special files and unexpected paths. It installs frozen production dependencies and verifies the release inventory. Then it switches the `current` symlink. Run it as the account that owns the release root. The [Linux runner README](https://github.com/gforge-esc/gwrk/blob/main/deploy/linux-runner/README.md) covers service setup and rollback.

## 2. Configure agent CLIs and plugins

The package bundles the `agy`, `claude` and `codex` agent adapters. Install and sign in to at least one of those agent CLIs before you run `gwrk define` or `gwrk ship`. The `gemini` backend is retired. `gwrk init` re-probes the supported agents and replaces a stale `gemini` agent block.

External plugins live in [gwrk-plugins](https://github.com/gforge-esc/gwrk-plugins). The registry includes external agent backends, framework packs and review plugins. Read its compatibility notes before you install. Manifest model defaults are compatibility aliases, not qualified model promotions.

```bash
gwrk plugin search fastapi
gwrk plugin install <id-or-path>
gwrk plugin list --project
gwrk plugin doctor
```

## 3. Initialize your target project

Run initialization from the root of your target repository. Use the [configuration layers](#configuration-layering) below. Never run it inside the gwrk source repository. Do not copy gwrk's own `AGENTS.md` into your project.

### Configuration Layering

<span id="configuration-layers"></span>

| Layer | File | Tracked | Contents |
|---|---|---|---|
| Project | `.gwrkrc.json` | Yes | Project identity, stack and design target |
| Local | `.gwrkrc.local.json` | No | Personal agent selection |
| Global | `~/.gwrk/config.json` | No | Machine-wide credentials |

### Fresh project

```bash
cd /path/to/new-project
git init
gwrk init --non-interactive \
  --architecture hexagonal-functional \
  --principles functional-core,clean-code,tdd \
  --language TypeScript
```

To install architecture context only, without machine registration or agent probing:

```bash
gwrk init --context-only --architecture hexagonal-functional --language Python --framework FastAPI
```

### Existing project

Run the same command at the root of an existing repository:

```bash
cd /path/to/existing-project
gwrk init --non-interactive --architecture hexagonal-functional
```

Re-running `gwrk init` preserves project identity and authored decision records. It updates managed blocks in `AGENTS.md`, `CLAUDE.md` and `GEMINI.md`. It writes `.gwrk/architecture.md` and `.gwrk/decisions/index.md`. It adds `.gwrkrc.local.json`, `.runs/` and `.gwrk/server.pid` to `.gitignore`.

## 4. Architecture context, nonconformance and ADRs

`gwrk init` installs the architecture target without model calls. It does not assess or certify existing code. Run `gwrk assess` to compare code with the target and propose feature specs. Assessment calls the configured definition agent.

```bash
gwrk assess
```

Architecture Decision Records (ADRs) live in `docs/decisions/ADR-NNN-*.md`. A generated target ADR starts as `Proposed`. Existing `Decided` ADRs keep authority until a human supersedes them. Agents never ratify ADRs.

```bash
gwrk define adr "Storage Boundary"
gwrk define adr --reindex
gwrk define adr --check
```

## 5. Local and hosted execution

| Mode | Machine role | Control plane | Use |
|---|---|---|---|
| Local workstation | `remote` (`gwrk init --remote`) | None | `define`, `assess` and `ship --worktree` |
| Local server | `server` (`gwrk init --server`) | Loopback `127.0.0.1:18790` | Local daemon and manual `gwrk harvest` |
| Hosted service | Dedicated Linux server | [gwrk.gforge.ai](https://gwrk.gforge.ai) | Google login, scoped API keys, remote dispatch and webhook harvest |

## 6. Hosted onboarding (operator-only)

Operators run project enrollment and credential management as local admin commands on the hosted Linux server. No HTTP endpoint enrolls projects or issues credentials. On the server, run each command as the service account:

```bash
runuser -u gwrk -- env GWRK_HOME=/var/lib/gwrk GWRK_RUNTIME_DIR=/run/gwrk \
  node /opt/gwrk/current/dist/cli.js <command>
```

1. Prepare a credential-free checkout of the target repository on the server, such as `/var/lib/gwrk/repos/my-project`. Runner secrets live under `/etc/gwrk/secrets`.
2. Provision per-org GitHub tokens under `/etc/gwrk/secrets/github-orgs/<org>`. Use mode `0640` and owner `root:gwrk`. Use lowercase owner slugs such as `gforge-esc` or `dgonzo` or `wisecodeai`. Do not share one global PAT across orgs. When `github-orgs/` exists, the runner unsets ambient `GH_TOKEN` and fails closed on missing files. It also strips `GH_TOKEN` from `worktree.setup` and tests and agent CLIs.
3. Enroll the project and bind roles. Google login alone grants no project access.

```bash
: "${GOOGLE_SUB:?Set GOOGLE_SUB to the approved Google account subject}"
gwrk project enroll \
  --path /var/lib/gwrk/repos/my-project \
  --repo owner/my-project \
  --slug my-project \
  --trunk develop \
  --runners hosted \
  --role "google_sub:https://accounts.google.com:${GOOGLE_SUB}=maintainer"
gwrk project show my-project
```

3. Issue a scoped API credential. Each key has the form `gwrk_v1.<id>.<secret>`. It expires within 30 days and binds to one HTTPS origin. The command writes the key to a new `0600` file outside every checkout and prints only public metadata.

```bash
: "${GWRK_KEY_EXPIRES_AT:?Set a future ISO-8601 expiry within 30 days}"
gwrk auth key create \
  --label my-project-operator \
  --grant my-project=operator \
  --expires-at "$GWRK_KEY_EXPIRES_AT" \
  --origin https://gwrk.gforge.ai \
  --secret-out /path/outside/checkouts/my-project-operator.secret
```

Deliver the secret file through an approved secret channel. Never paste a key into a prompt or a commit. Keep it out of command arguments and logs. Rotate with `gwrk auth key rotate <credentialId> --expires-at <iso8601> --secret-out <new-path>`. Revoke with `gwrk auth key revoke <credentialId>`.

### Generate per-org GitHub tokens

Reuse the existing `gforge-esc` token by copying `/etc/gwrk/secrets/pilot-git-credential` to `/etc/gwrk/secrets/github-orgs/gforge-esc` with mode `0640` and owner `root:gwrk`. Creating `github-orgs/` disables the single-repo fallback, so install `gforge-esc` before restarting the runner.

Open GitHub Settings and select Developer settings. Open Personal access tokens and then Fine-grained tokens. Generate separate fine-grained PATs for `dgonzo` and WiseCode.

| File | Resource owner | Repository access | Expiration |
|---|---|---|---|
| `github-orgs/dgonzo` | `dgonzo` personal account | Only select repositories | 90 days |
| `github-orgs/wisecodeai` | Exact WiseCode org slug | Only select repositories | 90 days |

Match the filename to the exact lowercase owner in `git config --get remote.origin.url`. If the WiseCode org requires admin approval for fine-grained PATs, request approval before running preflight. A single-operator host can serve `gforge-esc` and `dgonzo` and `wisecodeai` together using per-org token files.

Set Account permissions to None. Set these repository permissions on each PAT.

| Permission | Access | Use |
|---|---|---|
| Contents | read and write | Push branches and delete merged branches |
| Pull requests | read and write | Open and update and merge PRs |
| Issues | read and write | Post `gh pr comment` reviews and issues |
| Checks | read-only | Poll `gh pr checks` CI status |
| Commit statuses | read-only | Poll legacy statuses in `gh pr checks` |
| Metadata | read-only | Required for `gh api` calls |

See the [Linux runner README](https://github.com/gforge-esc/gwrk/blob/main/deploy/linux-runner/README.md) for full install commands.

### Use a hosted credential

Keep the delivered file at mode `0600` and owned by your user. Check hosted readiness without exposing the key:

```bash
chmod 600 /path/outside/checkouts/my-project-operator.secret
gwrk status \
  --server-url https://gwrk.gforge.ai \
  --credential-file /path/outside/checkouts/my-project-operator.secret \
  --credential-origin https://gwrk.gforge.ai \
  --project my-project
```

The [HTTP API Reference](api-reference.md) shows `curl` requests that read the key from standard input.

### Work-laptop spoke and agent onboarding walkthrough

Use this walkthrough to set up a work laptop and point local agents at it.

1. Update or install the CLI: `gwrk update` (verify `gwrk --version` reports `1.6.0-beta.19` or later).
2. Confirm `.gwrkrc.json` sets `worktree.setup` when using a custom package manager. When unset, `gwrk` detects `bun.lock` or `pnpm-lock.yaml` or `package-lock.json` or `yarn.lock`.
3. Configure your work laptop as a spoke with `gwrk init --remote` inside the target repo. Spokes run `define` and `ship --worktree` without running `gwrk server`.
4. Confirm the hosted runner has `/etc/gwrk/secrets/github-orgs/<org>` for the repo owner. Do this before triggering hosted Slack ships.
5. Verify local readiness with `gwrk define adr --check` and `gwrk plugin doctor`. Run `gwrk ship <feature> --dry-run` too.
6. Point your work laptop agent at [Consumer-Agent Guide](agent-guide.md).

## 7. Define, dry-run, ship, review and harvest

Work through the definition pipeline before shipping. `gwrk define spec` assigns the next numeric feature ID, such as `001-my-feature`. Later commands accept the full ID or its numeric prefix.

```bash
gwrk define spec my-feature "One-sentence outcome for the feature"
gwrk define plan 001
gwrk define tests 001
gwrk define tasks 001
```

Check pre-flight setup before an autonomous ship loop:

```bash
gwrk ship 001 --dry-run
```

Run one phase at a time in an isolated git worktree with an iteration cap. Keep one writer per feature branch.

```bash
gwrk ship 001 1 --worktree --max-iterations 2
```

Check evidence before human merge review:

| Evidence | Command or location |
|---|---|
| Gate results | `gwrk gate 001 -p 1` or `gwrk gate 001 -t <taskId>` |
| Task state | `gwrk tasks list 001` |
| Run manifests and review receipts | `specs/001-my-feature/.gwrk/runs/` |
| Post-merge harvest (server role) | `gwrk harvest 001 1 --pr <number>` or a signed GitHub webhook |
| Server and notification readiness | `gwrk status --project <slug>` |
| Compression signal | `gwrk measure compression 001` |

The human owner keeps final pull request merge authority and release publication. See the [Consumer-Agent Guide](agent-guide.md) for agent rules.
