# CLI Command Grammar and Reference

Run `gwrk <command> --help` for options in the installed version. The consumer policy and independent review options require `1.6.0-beta.6` or later. Direct `--input-file` options require `1.6.0-beta.11` or later. Workstation updates require `1.6.0-beta.13` or later. Native binding repair and the standalone installer require `1.6.0-beta.14` or later. Blocked: none.

```text
gwrk <verb> [subverb] <feature> [phase] [--options]
```

Feature arguments accept a numeric prefix. For example, `001` resolves to `specs/001-my-feature`. Phase arguments accept `1`, `01` or `phase-01`.

## Workstation updates

| Command | Scope | Description |
|---|---|---|
| `gwrk update --check` | Workstation | Show the installed and latest promoted release |
| `gwrk update` | Workstation | Verify and install the latest promoted release |
| `gwrk update --repair` | Workstation | Reinstall the promoted release and verify its native SQLite binding |
| `gwrk --format json update --check` | Workstation | Return the update check as JSON |

Run from any directory. Updates track GitHub Latest for both beta and general availability (GA) releases. The release workflow promotes Latest after production deployment.

Interactive commands check for updates once per day. They print a notice on standard error when a newer release is available. Set `GWRK_NO_UPDATE_CHECK=1` to disable notices. Explicit update checks still work.

See [Workstation updates](getting-started.md#workstation-updates) for installation and recovery.

## Discovery and definition

| Command | Scope | Description |
|---|---|---|
| `gwrk init [--non-interactive] [--context-only] [--architecture <target>]` | Target project | Initialize project config, agent config and architecture context |
| `gwrk assess [--print] [--output <dir>]` | Target project | Assess code against `.gwrk/architecture.md` and propose feature specs |
| `gwrk define research <initiative> [--run] [--refs <path>]` | Target project | Scaffold or run a technical, JTBD or ontology research initiative |
| `gwrk define ontology [--run] [--refs <path>]` | Target project | Scaffold or construct `.gwrk/ontology/domain.md` |
| `gwrk define spec [feature-name-or-id] [description] [--input-file <path>] [--refs <path>]` | Target project | Create a new spec or refine an existing one |
| `gwrk define plan <feature> [prompt] [--input-file <path>] [--refs <path>]` | Target project | Create or amend `plan.md` |
| `gwrk define tests <feature> [phase]` | Target project | Generate RED test files |
| `gwrk define tasks <feature> [phase]` | Target project | Produce `tasks.json` and gate scripts |
| `gwrk define adr [title] [--reindex] [--check]` | Target project | Scaffold ADRs, rebuild the decision index and verify citations |

(text-input-and-reference-files)=
## Text input and reference files

Use file-backed input for long prompts and source material. This avoids shell pipeline and quoting issues. The CLI reads paths relative to the current working directory.

| Input | Commands | Meaning |
|---|---|---|
| `--input-file <path>` | `define spec`, `define plan`, `skill` | Read UTF-8 instructions or skill input directly from a file |
| `--refs <path>` | `define`, `define spec`, `define plan`, `define research --run`, `define ontology --run` | Read a reference file or recursively read Markdown files in a directory |
| Standard input | `define spec`, `define plan`, `skill` | Read text from a pipe, file redirection or heredoc |
| `brief.md` | `define research --run` | Read the research brief from its initiative directory |

Use `--input-file` in place of the positional description or prompt. It takes precedence over standard input. When passing a spec description through standard input, omit the positional description. Use `--refs` alongside a short instruction when source material must ground the result.

```bash
gwrk define spec my-feature --input-file brief.md
gwrk define spec 001 "Refine requirements" --refs discovery/
gwrk define plan 001 --input-file context.md
gwrk define research R011 --run --refs discovery/
gwrk define ontology --run --refs discovery/
gwrk skill narrative --input-file brief.md
```

In a POSIX shell, use file redirection or a quoted heredoc for commands that read standard input.

```bash
gwrk define spec 001 < amendments.md

gwrk define spec 001 <<'EOF'
Refine acceptance criteria using the approved requirements.
Preserve literal $variables and `code` in the instructions.
EOF
```

If a pipeline fails, use direct file input. Errors can include broken pipes or `EAGAIN`. In beta.10, the skill command can lose piped input when the producer pauses between writes. Redirect a regular file into `gwrk skill <name>` on that release. On releases without `--input-file`, use `--refs` for source material or file redirection for instructions. File input avoids the shell pipeline into gwrk. The selected agent backend may still use its own streaming protocol.

## Shipping, verification and metrics

| Command | Scope | Description |
|---|---|---|
| `gwrk ship <feature> --dry-run` | Target project | Check pre-flight setup without agent execution |
| `gwrk ship <feature> <phase> --worktree --max-iterations 2` | Target project | Run one bounded phase in an isolated git worktree |
| `gwrk ship <feature> <phase> --worktree --base-ref <ref> --agent agy --review-agent codex --max-iterations 2` | Target project | Preserve approved source and select implementation and review backends separately |
| `gwrk test <feature> [phase]` | Target project | Run the test suite scoped to feature test files |
| `gwrk gate <feature> [-p <phase>] [-t <taskId>]` | Target project | Run phase or task gate scripts |
| `gwrk tasks list <feature>` | Target project | List task statuses |
| `gwrk tasks next <feature> <phase>` | Target project | Show the next open task in a phase |
| `gwrk tasks done <feature> <taskId>` | Target project | Mark a task complete only if its gate passes |
| `gwrk harvest <feature> [phase] [--project <slug>] [--pr <number>]` | Server role | Reconcile post-merge harvest state and local gates |
| `gwrk measure pulse` | Target project | Show the productivity dashboard |
| `gwrk measure compression [feature] [--all]` | Target project | Compute compression ratios |

## Plugins, models and diagnostics

| Command | Scope | Description |
|---|---|---|
| `gwrk plugin search <query>` | Global | Search the plugin registry |
| `gwrk plugin install <id-or-url-or-path>` | Global | Install a plugin from [gwrk-plugins](https://github.com/gforge-esc/gwrk-plugins), a URL or a local path |
| `gwrk plugin list [--project]` | Project or global | List built-in and installed plugins |
| `gwrk plugin remove <name>` | Global | Remove an installed plugin |
| `gwrk plugin doctor` | Global | Verify plugin manifests and SHA-256 lockfile digests |
| `gwrk models discover` | Target project | Discover model catalogs across enabled adapters |
| `gwrk status [--project <slug>]` | Local or hosted | Show server, project and agent readiness |
| `gwrk status --server-url <url> --credential-file <path> --credential-origin <origin>` | Hosted | Check hosted readiness with a protected credential file |
| `gwrk device` | Local machine | Show the machine role |

## Operator-only server administration

Operators run these commands on the hosted server host against its local SQLite database. They are not HTTP endpoints. On a Linux runner, run them as the service account with `runuser -u gwrk -- env GWRK_HOME=/var/lib/gwrk GWRK_RUNTIME_DIR=/run/gwrk node /opt/gwrk/current/dist/cli.js <command>`.

| Command | Audience | Description |
|---|---|---|
| `gwrk project enroll --path <dir> --repo <owner/name> --slug <slug> --runners hosted --role <binding>` | Operator-only | Enroll a server checkout with runner policy and role bindings |
| `gwrk project list` | Operator-only | List enrolled projects and readiness |
| `gwrk project show <project>` | Operator-only | Show one enrolled project and its role bindings |
| `gwrk auth key create --label <text> --grant <project>=<role> --expires-at <iso8601> --origin <url> --secret-out <path>` | Operator-only | Issue a `gwrk_v1.<id>.<secret>` credential into a new `0600` file |
| `gwrk auth key list` | Operator-only | List credential public metadata |
| `gwrk auth key rotate <credentialId> --expires-at <iso8601> --secret-out <path>` | Operator-only | Rotate a credential and revoke the old key |
| `gwrk auth key revoke <credentialId> [--reason <text>]` | Operator-only | Revoke a credential by public ID |
| `gwrk server start --foreground` | Operator-only | Start the control-plane origin in the foreground |
| `gwrk db backup --out <dir>` | Operator-only | Create a verified ledger backup |
| `gwrk db restore --from <dir> --state-dir <dir> [--force]` | Operator-only | Verify a backup and restore an offline Linux ledger |
| `gwrk db rollback-check --current <dir> --target <dir>` | Operator-only | Check migration compatibility before a release rollback |

Role bindings use `<principalType>:<principalId>=<role>`. A Google principal looks like `google_sub:https://accounts.google.com:<google-sub>=operator`.

## Consumer policy enrollment

Use the consumer's actual trunk and feature namespace. The registry persists both branch policy and notification policy. Omitted policies preserve an existing enrollment. New enrollments use the project's branch convention when available.

```bash
gwrk project enroll --path <checkout> --repo <owner/repository> \
  --trunk main --runners local --branch-prefix codex/ \
  --notification-policy metadata-only
```

See [Consumer project policies](agent-guide.md#consumer-project-policies) for privacy boundaries and acceptance requirements.
