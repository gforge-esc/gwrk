# Release 1.6.0-beta.4

Beta.4 adds hosted dispatch recovery to the beta.3 daily-driver release. Blocked: none in source review. Publication requires passing source checks and separate live acceptance.

## Worker recovery

A durable ship operation now runs in a child process. The server can renew its lease while worktree setup and baseline tests run. The worker boundary filters inbound credentials. Failure and timeout cleanup terminate the process group before settling the operation.

[Recovery PR 252](https://github.com/gforge-esc/gwrk/pull/252) passed required Node 20 and Node 22 CI. Its focused process tests cover heartbeat progress and descendant cleanup. Live acceptance records remain separate from passing source tests.

Verification commands use isolated temporary state without hosted authentication settings or repository credentials. The coding worker retains its authorized provider login and repository access. Successful process termination is idempotent so duplicate cleanup cannot replace the original timeout result.

## Verification budgets

Hosted whole-repository checks have a 25-minute limit. Scoped checks retain their six-minute limit. Other callers retain the ten-minute whole-suite default. The hosted worker has a 90-minute outer deadline. Interrupted reports still fail verification even when they contain passing assertion counts.

## Acceptance record

The first hosted attempt lacked Vitest in its fresh worktree. The next attempt exposed a blocked heartbeat and an orphaned test process. Both failed attempts remain preserved. The recovery candidate resumed the existing operation with a fresh lease. Its baseline later reached the ten-minute limit after 3,714 passing assertions. That operation settled as failed and cleared its lease without leaving worker descendants.

The forced timeout proof recorded a failed terminal operation with its lease cleared. No worker descendants remained. The later worker completed baseline checks and passed independent code and acceptance reviews. Operator-assisted PR creation resumed its saved delivery stage after repairing repository credential lookup. [Worker PR 256](https://github.com/gforge-esc/gwrk/pull/256) passed required CI and merged into develop. Its durable harvest delivered one scoped Slack receipt. The original receipt incorrectly named main despite merging into develop. The corrected message confirms the merge without assuming a trunk name. This assisted result does not establish unattended completion.

The repository ignores generated Python verification caches. Live review rejected two such files from the first implementation checkpoint despite its passing gate. The second bounded iteration removed those files and strengthened its gate against tracked bytecode and unrelated changes.

The Linux runner guide now documents persistent repository-local credential lookup and commit signing. Scoped Git commands remove inherited counted configuration. The credential helper reads the protected service token without storing that token in Git configuration.

A separate post-release phase requires the installed CLI version to match the project version. That fresh phase must create its receipt through an unattended worker pull request. Final readiness also requires passing CI and one durable project-scoped Slack harvest receipt.

## Publication

Release-please owns the published version manifest and changelog. This preparation targets beta.4. Existing beta.3 tags and assets remain intact. The installer enforces retention and disk preflight before activation. Operators preserve the active release and verified recovery candidate during cutover.

The beta.3 signed native evidence remains bound to its original reviewed source. It does not attest to the new worker boundary. Beta.4 requires its own final source checks and Linux worker evidence.

## Consumer entry points

Start at [gwrk.gforge.ai](https://gwrk.gforge.ai) for the hosted portal and guides. Agents should read the [Consumer-Agent Guide](../site/agent-guide.md) inside their project checkout. External backends and framework guidance live in [gwrk-plugins](https://github.com/gforge-esc/gwrk-plugins).

Keep production household evidence outside hosted GWRK. Project enrollment and role grants remain explicit operator actions.
