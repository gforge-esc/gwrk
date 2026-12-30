# Ship, Telemetry, and Detached Worktree Contracts

Define push boundaries and telemetry sinks and detached worktree rules for `ShipOrchestrator` and `ship.ts` and `SandboxManager` and `resolveCheckoutShipPolicy`. Preserve `ADR-003` and `ADR-004` and `ADR-011` and Issue `#180` sandbox collision checks. Blocked: none.

## Single Pre-CI Manifest Commit and Push Contract

Sources: `src/domain/ship-types.ts` and `src/engine/ship-orchestrator.ts` and `src/commands/ship.ts` (Phase 3).

```typescript
// src/engine/ship-orchestrator.ts
public getResult(): {
  prNumber?: number;
  prUrl?: string;
  stage: ShipStage;
  gateResult?: "PASS" | "FAIL";
  reviewVerdict?: "GO" | "NO-GO";
  ciStatus?: ShipCiStatus;
  usage?: ShipState["usage"];
};
```

`stagePrCi` invariants:

1. Writes the phase execution manifest to `specs/<feature>/.gwrk/runs/<ts>_ship_<phase>_<agent>.json` via `writeManifest` before committing or pushing.
2. Populates manifest fields matching `ExecutionManifestSchema`. Required fields cover `runId` and `feature` and `phase` and `command` and `agent` and `model` and timing fields. They also cover `exitCode: 0` and `attempt` and `gateResult` and `reviewVerdict` and diff stats and git metadata and `digest`. Optional fields include `deviceId` and `hostname` and `usage`.
3. Fails `stagePrCi` with exit code 1 if manifest write fails. Never swallows manifest errors before pushing.
4. Commits the manifest with any pending phase housekeeping changes before running one `git push` to `origin`.
5. Sets `this.state.ciStatus` inside `waitForChecks`:
   - `"passed"` when required or all CI checks finish green.
   - `"skipped"` when GitHub reports no configured CI checks.
   - `"failed"` when CI checks fail before throwing.

## Post-CI Telemetry Without Git Mutations

Source: `src/commands/ship.ts` (Phase 3).

1. Removes the post-CI `writeManifest` and `chore(<feature>): record ship evidence` commit and push block from `shipPhase`.
2. Emits zero post-CI git commits or pushes on passing or failing native ship runs.
3. Records final telemetry after `PR_CI` completes:
   - Updates local SQLite `runs` via `finishRun` with final status and verdicts and PR metadata and diff stats and usage. Degrades with a warning if SQLite is read-only or unavailable.
   - Appends a local SQLite `history` row via `recordHistory` storing `ciStatus` and `prNumber` and `command: "ship"` in `metadata`.
   - Posts final run status and verdicts and PR metadata to `POST /api/runs` via `reportShipRunBestEffort` when `RemoteServerClient` is configured. Payload strictly matches `PostRunRequestSchema` and degrades with a redacted warning on failure.

## Detached Worktree Creation Contract

Source: `src/server/sandbox.ts` (Phase 4).

```typescript
export class SandboxManager {
  async createSandbox(opts: SandboxOptions): Promise<string>;
  async destroySandbox(
    workDir: string,
    featureId: string,
    options?: DestroyOptions,
  ): Promise<void>;
}
```

Branch-checkout collision policy in `createSandbox`:

1. When `branchExists` is `true`, parses `git worktree list --porcelain` for blocks owning `branch refs/heads/<branchName>`:
   - Resolves `wtPath` and `projectRoot` through `path.resolve` and `fs.realpathSync` when present. This prevents macOS `/var` and `/private/var` mismatches.
   - When the owning worktree equals `projectRoot`, runs `git worktree add --detach <workDir> <branchName>`.
   - When another sandbox worktree owns `refs/heads/<branchName>`, throws the Issue `#180` collision error naming `wtPath`.
   - When no worktree owns `refs/heads/<branchName>`, runs `git worktree add <workDir> <branchName>`.
2. Records the sandbox in `.runs/sandbox-registry.json` and runs setup unless `deferSetup` is `true`.
3. Throws `Failed to create git worktree: <stderr>` without `-b` fallback if `git worktree add --detach` fails.
4. Removes detached worktrees via `destroySandbox` using `git worktree remove --force <workDir>`.

## Target-Branch Spec Lookup and Checkout Policy Contract

Sources: `src/adapters/git/ship-policy.ts` and `src/commands/ship.ts` (Phase 4).

```typescript
// src/adapters/git/ship-policy.ts
export function resolveCheckoutShipPolicy(input: {
  cwd: string;
  feature: string;
  trunkBranch?: string;
  branchPrefix?: string;
  baseRef?: string;
  preserveActiveBranch?: boolean;
  worktree?: boolean;
}): ShipBranchPolicy;
```

Lookup and validation behavior:

1. When `--worktree` is active in `src/commands/ship.ts` and `specs/<feature>/spec.md` or `tasks.json` is absent from `cwd`:
   - Resolves candidate target git refs in order: explicit `opts.baseRef`, then computed ship branch `refs/heads/<branchPrefix><feature>`. Resolves numeric prefixes via `git ls-tree --name-only <ref> specs/`.
   - Reads `specs/<feature>/spec.md` and `specs/<feature>/.gwrk/tasks.json` via `git show <ref>:<path>`. Validates parsed task state with `TaskStateSchema`.
   - Throws `CommandError` exit 1 with `Feature not found: specs/<feature>. Run 'gwrk project specs' to list available features.` when absent from both `cwd` and target ref.
2. In `resolveCheckoutShipPolicy`:
   - Checks `specs/<feature>/spec.md` at `baseRef` first.
   - When `input.worktree === true` and `baseRef` lacks `spec.md`, checks `refs/heads/<policy.branchName>:specs/<feature>/spec.md` via `git cat-file -e` if that branch descends from `baseRef`.
   - Preserves all non-worktree `preserveActiveBranch` and ancestor and ref-format checks.

## Detached Worktree `BRANCH_SETUP` and `PR_CI` Push Contract

Source: `src/engine/ship-orchestrator.ts` (Phase 4).

1. Detects detached HEAD when `getCurrentBranch(this.config.cwd, this.config.gitEnv)` returns `"HEAD"`.
2. In `stageBranchSetup` under detached HEAD:
   - Skips `git checkout -b` and `git checkout <branchName>`.
   - Runs `ensurePushable` against `HEAD` and `origin/<branchName>`. Fast-forwards via `git merge --ff-only origin/<branchName>` when behind and fails fast when diverged.
   - Sets `this.state.branchName = branchName` and captures baseline on iteration 1.
3. Allows detached `HEAD` during crash-recovery resumption in `ShipOrchestrator.run()` when `this.state.branchName === this.branchName()`.
4. In `stagePrCi`:
   - Pushes `git push -u origin HEAD:refs/heads/<branchName>` when detached and `git push -u origin <branchName>` when attached.
   - After a detached push succeeds, inspects `git worktree list --porcelain` for `branch refs/heads/<branchName>`.
   - Runs `git update-ref refs/heads/<branchName> HEAD` only when zero worktrees own `refs/heads/<branchName>`. Skips the local ref update and succeeds when another worktree owns that branch.

## Offline Pipeline Handoff Contract Test

Source: `src/engine/pipeline-handoff.test.ts` (Phase 5).

End-to-end offline contract test in a temporary git repository with a bare local `origin` remote and fake `gh` shim:

1. Verifies `extractJsonFromOutput` on a direct JSON payload with embedded markdown fences and unbalanced braces.
2. Feeds synthetic `define tests` intents through `validateTestGenerationIntents` and `stageDefineTests` formatter and lint exit gates. Intents include a `@phase 1` test and a skipped `@phase 2` test with dynamic `await import(...)` and `gap-matrix.md`.
3. Runs `stagePlanToTasks` and asserts phase plus requirement-ID gate resolution and `testTargets` sync and zero `unmapped` rows and green baseline tests.
4. Runs `ACTIVATE_TESTS` for `phase-02` and asserts RED liveness where the un-skipped test executes and fails.
5. Commits passing Phase 2 code and runs `stagePrCi` against bare local `origin`. Asserts that one push updates `origin` with the pre-CI manifest committed and zero `chore(<feature>): record ship evidence` commits exist.
