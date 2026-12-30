# Feature 059 Closed-Loop Stage Contracts

Close seven open-loop stage handoff bugs across `gwrk` definition and shipping pipelines. Enforce typed producer exit gates, unified `gap-matrix.md` gate resolution, single-push `PR_CI` evidence, and detached `--worktree` execution. Add one offline pipeline handoff contract test and close GitHub issue `#335`. Blocked: none.

> Feature: `059-closed-loop-stage-contracts`
> Created: 2026-12-30
> Status: Draft
> Closes: GitHub issue `#335`
> Authoritative ontology: [domain.md](../../.gwrk/ontology/domain.md)
> Architecture decisions: [index.md](../../.gwrk/decisions/index.md)

## 1. Overview

Seven stage boundaries in `gwrk` currently leak broken artifacts into downstream stages instead of failing closed at the producer exit gate.

1. `extractJsonFromOutput` in `src/plugins/workflow-runtime.ts` parses a complete JavaScript Object Notation (JSON) object in Step 0b and then falls through to markdown fence regexes and string-blind brace counting when `type` is not `"result"`. Valid JSON strings containing markdown fences or unbalanced braces fail extraction, as observed in Feature `058` Phase 2 run `#14601` (GitHub issue `#335`).
2. `validateTestGenerationIntents` in `src/domain/test-generation.ts` rejects polyglot test files such as `tests/portal/test_link_integrity.py` in a TypeScript (TS) repository because of a redundant `!target.endsWith(testExtension)` check.
3. `define tests` does not enforce `@phase N` docblock tags, future-phase skip wrappers, dynamic imports for unbuilt modules, profile formatting, or lint cleanliness before committing.
4. `define tasks` in `src/utils/gate-gen.ts` relies on `.test.ts` suffix stripping instead of matching `gap-matrix.md` rows by phase and requirement ID. It fails to sync `tasks.json` phase `testTargets` from `gap-matrix.md`, folds all non-generated outcomes into `skipped`, and allows unmapped behavioral rows to pass silently.
5. `ACTIVATE_TESTS` depends on `@phase N` tags, skip wrappers, and `testTargets` populated upstream so RED Test-Driven Development (TDD) liveness proves failure before `IMPLEMENT`.
6. `src/commands/ship.ts` writes a second manifest after Continuous Integration (CI) passes and pushes `chore(<feature>): record ship evidence` to the Pull Request (PR) branch, triggering a duplicate CI cycle after `PR_CI` already finished.
7. `gwrk ship --worktree` fails when the target feature branch is already checked out in the main directory and cannot read `specs/<feature>/` from the target branch ref when the operator stays on `develop`.

```mermaid
flowchart LR
  Extract["extractJsonFromOutput Step 0b"] --> Validate["validateTestGenerationIntents"]
  Validate --> DefineTests["stageDefineTests Format and Lint Gate"]
  DefineTests --> DefineTasks["stagePlanToTasks Gap-Matrix Gate and testTargets"]
  DefineTasks --> Activate["ACTIVATE_TESTS RED Liveness"]
  Activate --> PrCi["PR_CI Single Pre-CI Manifest Commit and Push"]
  PrCi --> Telemetry["SQLite and POST /api/runs"]
  Worktree["SandboxManager Detached Worktree"] --> PrCi
  DefineTests -.-> ContractTest["pipeline-handoff.test.ts"]
  PrCi -.-> ContractTest
```

### Domain Ontology Alignment

Every stage contract in Feature `059` follows `.gwrk/ontology/domain.md`.

| Ontology Class | Role in Feature 059 | Boundary Rule |
|---|---|---|
| Initiative | Feature slug `NNN-kebab-slug` shipped across phases | Requires tracked `spec.md` and human owner (`AX-005`) |
| Phase | Ordered `phase-NN` group carrying synced `testTargets` | Owns phase-tagged tests activated before `IMPLEMENT` |
| Task | Atomic `T###` unit mapped from `gap-matrix.md` rows | Requires a `1:1` executable Gate (`AX-001`) |
| Gate | Executable script generated, inline, or `# AUTHORED` | Non-zero exit blocks completion (`AX-002`, `AX-006`) |
| Commitment | Tracked `gap-matrix.md`, `tasks.json`, and run manifests | Persisted as repository files (`AX-003`) |
| Judgment | Human merge and Architecture Decision Record (ADR) choices | Agents never ratify ADRs or merge protected branches (`AX-004`) |
| Signal | Gate counts, RED failures, CI status, and exit codes | Deterministic outputs of gates, git, SQLite, or APIs |
| Agent | Stateless executor backend returning JSON intents | Never bypassed around `WorkflowRuntime` (`ADR-007`) |
| Contract | Pure domain validators, toolchain helpers, and exit schemas | Isolated in `src/domain/` with zero I/O (`ADR-011`) |
| Methodology | `gwrk-define-tests` prompt and generation workflow | Separate from Command-Line Interface (CLI) wrappers |

Excluded Concepts from `.gwrk/ontology/domain.md` stay excluded. `SandboxWorktree` and `PullRequest` remain execution and transport details rather than core domain classes. `Sprint`, `Ticket`, and `PromptTemplate` remain outside core domain classes.

### Architecture Decisions and Target Alignment

This specification preserves every Decided ADR in `.gwrk/decisions/index.md` (`ADR-001` through `ADR-012` plus `ADR-014`). `ADR-013` and `ADR-015` remain `Proposed` until human ratification (`AX-004`).

| Decision | Status | Constraint Applied Here |
|---|---|---|
| `ADR-001` and `ADR-005` | Decided | Every task gets a real executable gate and RED-verified phase tests |
| `ADR-002` and `ADR-003` | Decided | Pre-CI manifest commits to `runs/`; post-CI telemetry uses SQLite and `/api/runs` |
| `ADR-004` | Decided | Commands emit `[exit:N | Xs]` on stderr with actionable failure messages |
| `ADR-006` to `ADR-008` | Decided | Dispatch stays in `WorkflowRuntime` with non-interactive bounded commands |
| `ADR-011` | Decided | Pure validators and formatter lookup live in `src/domain/` without adapter imports |
| `ADR-013` | Proposed | Target hexagonal purity aligns with `ADR-011` without ratifying `ADR-013` |

### Cross-Spec Dependencies

| Spec | Shared Surface | Compatibility Requirement |
|---|---|---|
| `004-ship-loop` | `ShipOrchestrator`, `stageActivateTests`, `stagePrCi` | Keep state recovery and PR phase-span tracking intact |
| `005-parallel-dispatch` | `SandboxManager`, Issue `#180` worktree guard | Keep collision error for active sandbox worktrees while detaching main-dir branch checkouts |
| `014-plugin-system` | `WorkflowRuntime`, `extractJsonFromOutput`, `gwrk-define-tests` | Preserve Claude `stream-json` and `"result"` envelope unwrapping |
| `021-polyglot-toolchain` | `src/domain/toolchain.ts`, `src/domain/test-rules.ts` | Keep multi-language test discovery and add pure formatter command resolution |
| `025-gate-only-phases` | `isTestFile`, `phaseHasTests`, `stageActivateTests` | Preserve gate-only phase behavior alongside gap-matrix `testTargets` sync |
| `026-gate-runner-convergence` | `hasSubstantiveInlineGate`, `runTaskGate` | Preserve inline gate precedence and report `inline` count separately |
| `034-hexagonal-architecture` | `src/architecture.test.ts` | Pass inward-dependency checks for all new domain helpers |
| `057-remote-phone-home-and-plan-api` | `RemoteServerClient`, `POST /api/runs` | Keep remote run payload schema and best-effort error redaction |

### Explicit Non-Goals

1. Do not change hosted portal User Interface (UI) or Slack formatting. Feature `058` owns those surfaces.
2. Do not add GitHub issue discovery or `/gwrk issues`. Feature `060` owns those surfaces.

## 2. User Scenarios and Testing

### US-001 Direct JSON Return in `extractJsonFromOutput`

Priority is P0. Implements FR-001. Closes GitHub issue `#335`.

When an agent emits a complete JSON object whose `type` is not `"result"`, `extractJsonFromOutput` in `src/plugins/workflow-runtime.ts` must return that parsed object immediately during Step 0b. It must not fall through to markdown fence regexes or string-blind brace counting when string fields inside the JSON contain triple-backtick fences or unbalanced braces.

Independent test: invoke `extractJsonFromOutput` with a complete JSON intent payload reproducing Feature `058` Phase 2 run `#14601`, containing embedded markdown code fences and unbalanced braces inside file content strings. Also verify `"result"` envelopes and `stream-json` streams keep unwrapping.

#### Acceptance Scenarios (US-001)

1. Given a complete JSON object whose `type` is not `"result"` and whose string fields contain markdown fences and unbalanced braces. When `extractJsonFromOutput` parses stdout, then:
   - `pnpm vitest run src/plugins/workflow-runtime.test.ts -t "FR-001: returns direct parsed JSON objects containing fences and unbalanced braces without fallthrough"` exits 0
2. Given Claude `"result"` envelopes and `stream-json` event streams. When `extractJsonFromOutput` parses them, then:
   - `pnpm vitest run src/plugins/workflow-runtime.test.ts` exits 0

### US-002 Polyglot Test File Validation

Priority is P0. Implements FR-002.

`validateTestGenerationIntents` in `src/domain/test-generation.ts` must accept any polyglot test file matched by `isPolyglotTestFile(target, testExtension)` without rejecting files whose suffix differs from the repository's primary `testExtension`. A TypeScript repository with Python portal tests such as `tests/portal/test_link_integrity.py` must pass validation while non-test source files and unsafe paths still fail.

Independent test: call `validateTestGenerationIntents` with `testExtension = ".test.ts"` and a batch containing `tests/portal/test_link_integrity.py` plus `specs/<feature>/gap-matrix.md`. Also test non-test Python files and traversal paths.

#### Acceptance Scenarios (US-002)

1. Given a TypeScript repository with `testExtension = ".test.ts"` and a `WRITE_FILE` intent for `tests/portal/test_link_integrity.py`. When `validateTestGenerationIntents` runs, then:
   - `pnpm vitest run src/domain/test-generation.test.ts -t "FR-002: accepts polyglot test files via isPolyglotTestFile without primary suffix rejection"` exits 0
2. Given non-test source files or traversal paths in a test-generation batch. When `validateTestGenerationIntents` runs, then:
   - `pnpm vitest run src/domain/test-generation.test.ts src/plugins/test-generation-contract.test.ts` exits 0

### US-003 Producer Exit Gate for `define tests`

Priority is P0. Implements FR-003, FR-004, and FR-005.

`gwrk-define-tests/PROMPT.md` instructs agents to emit `@phase N` docblock tags matching the phase number, skip wrappers for phases after Phase 1, dynamic `await import(...)` for modules introduced in later phases, and consistent `gap-matrix.md` requirement IDs and `Phase` values. `validateTestGenerationIntents` and `stageDefineTests` enforce those rules at the exit gate. Before committing, `stageDefineTests` runs the formatter command resolved from `ProjectProfile` (`pnpm biome format --write` for TypeScript repositories) and rejects unformatted files, non-formatting lint errors, missing `@phase N` tags, and static future-phase imports.

Independent test: assert prompt contract contents in `PROMPT.md`, test pure domain validation on missing `@phase N` tags and static future-phase imports, and run `stageDefineTests` against formatted, unformatted, and lint-failing synthetic test intents.

#### Acceptance Scenarios (US-003)

1. Given the updated `src/plugins/builtins/workflows/gwrk-define-tests/PROMPT.md`. When `renderWorkflowPrompt` renders `gwrk-define-tests`, then:
   - `pnpm vitest run src/plugins/test-generation-contract.test.ts -t "FR-003: prompt requires phase tags, future-phase skip wrappers, dynamic imports, and consistent gap-matrix phases"` exits 0
2. Given test intents missing `@phase N` tags or using static imports for non-existent future-phase modules. When `validateTestGenerationIntents` validates the batch, then:
   - `pnpm vitest run src/domain/test-generation.test.ts -t "FR-004: rejects missing phase tags and static future-phase imports at the exit gate"` exits 0
3. Given generated test files in `stageDefineTests` under a TypeScript `ProjectProfile`. When `stageDefineTests` runs the profile formatter and lint exit gate, then:
   - `pnpm vitest run src/domain/toolchain.test.ts src/engine/define-orchestrator.test.ts -t "FR-005: formats generated test files via ProjectProfile and rejects unformatted or lint-failing output"` exits 0

### US-004 Unified `gap-matrix.md` Gate Resolution and `testTargets` Sync

Priority is P0. Implements FR-006 and FR-007.

`generateDeterministicGates` in `src/utils/gate-gen.ts` must resolve empty `Gate` cells by matching `gap-matrix.md` rows to tasks using phase and requirement IDs (`FR-###`, `TR-###`, `US-###`, `TC-###`) rather than `.test.ts` suffix stripping alone. `stagePlanToTasks` in `src/engine/define-orchestrator.ts` must sync `tasks.json` phase `testTargets` directly from `gap-matrix.md` so downstream `ACTIVATE_TESTS` and pre-flight checks discover every mapped test file.

Independent test: run `parseGapMatrix`, `generateDeterministicGates`, and `stagePlanToTasks` on a multi-phase fixture whose test files do not share basenames with source files and carry `FR-###`, `TR-###`, `US-###`, and `TC-###` IDs.

#### Acceptance Scenarios (US-004)

1. Given a `gap-matrix.md` with empty `Gate` cells and behavioral rows keyed by `Phase` plus `FR-###`, `TR-###`, `US-###`, and `TC-###`. When `generateDeterministicGates` runs, then:
   - `pnpm vitest run src/utils/gate-gen.test.ts -t "FR-006: resolves gap-matrix rows to tasks by phase and requirement ID"` exits 0
2. Given a feature with `plan.md` and `gap-matrix.md` containing phase test files absent from `plan.md` Test Strategy tables. When `stagePlanToTasks` runs, then:
   - `pnpm vitest run src/engine/define-orchestrator.test.ts -t "FR-007: syncs tasks.json phase testTargets directly from gap-matrix.md"` exits 0

### US-005 Explicit Gate Generation Counts and Unmapped Behavioral Row Failure

Priority is P0. Implements FR-008.

`generateDeterministicGates` and `stagePlanToTasks` must report `generated`, `inline`, `preserved`, and `unmapped` counts separately instead of folding all outcomes into `skipped`. When any behavioral row in `gap-matrix.md` remains unmapped to a valid task ID, `stagePlanToTasks` must fail loudly with exit code 1 and identify the unmapped requirement IDs and test files.

Independent test: run `generateDeterministicGates` on a fixture mixing generated gates, substantive inline gates, `# AUTHORED` preserved gates, structural rows, and one unmapped behavioral row. Assert exact counts and non-zero failure in `stagePlanToTasks`.

#### Acceptance Scenarios (US-005)

1. Given a fixture with generated, inline, preserved, structural, and unmapped rows. When `generateDeterministicGates` and `stagePlanToTasks` run, then:
   - `pnpm vitest run src/utils/gate-gen.test.ts src/engine/define-orchestrator.test.ts -t "FR-008: reports generated, inline, preserved, and unmapped counts separately and fails loudly on unmapped behavioral rows"` exits 0

### US-006 Single Pre-CI Push Boundary in `PR_CI`

Priority is P0. Implements FR-009 and FR-010.

`stagePrCi` in `src/engine/ship-orchestrator.ts` must write and commit the phase execution manifest containing local gate verdicts and review verdicts before the single `git push` to the PR branch. After `PR_CI` completes, `src/commands/ship.ts` must record final CI status in SQLite and `POST /api/runs` through `RemoteServerClient` when configured. It must never create or push a post-CI `chore(<feature>): record ship evidence` commit.

Independent test: run `stagePrCi` and `shipPhase` with mocked `git`, `gh`, SQLite, and `RemoteServerClient`. Assert that the manifest file is committed before the single push, contains local gate and review verdicts, triggers zero post-CI commits or pushes, and records final status in SQLite and `POST /api/runs`.

#### Acceptance Scenarios (US-006)

1. Given a passing `PR_CI` run with local gate and review verdicts and a configured `RemoteServerClient`. When `stagePrCi` and `ship` execute, then:
   - `pnpm vitest run src/engine/ship-orchestrator.pr-identity.test.ts src/commands/ship.remote.test.ts -t "FR-009: commits phase manifest pre-CI in a single push and removes post-CI evidence commit"` exits 0
2. Given existing ship command and remote telemetry tests. When the ship test suite runs, then:
   - `pnpm vitest run src/commands/ship.test.ts src/commands/ship.remote.test.ts src/engine/ship-orchestrator.pr-identity.test.ts` exits 0

### US-007 Detached Worktree Execution and Target-Branch Spec Lookup

Priority is P0. Implements FR-011 and FR-012.

When `gwrk ship --worktree` targets a branch already checked out in the main repository directory, `SandboxManager` in `src/server/sandbox.ts` must attach a detached worktree at that branch tip using `git worktree add --detach`. When `specs/<feature>/` is missing from the operator's current working directory (for example while staying on `develop`), `src/commands/ship.ts` must read `specs/<feature>/` from the target branch git ref. Inside a detached worktree, `PR_CI` must push using `HEAD:refs/heads/<branch>` and update the local branch ref only when no other worktree owns that branch.

Independent test: test `SandboxManager.createSandbox` against a branch checked out in `projectRoot` versus a branch checked out in a stale sandbox worktree. Test `gwrk ship --worktree` when `cwd` is on `develop` without `specs/<feature>/`, and test detached push refspec `HEAD:refs/heads/<branch>` plus conditional local ref update.

#### Acceptance Scenarios (US-007)

1. Given a target branch already checked out in the main directory versus a stale sandbox worktree. When `SandboxManager.createSandbox` runs, then:
   - `pnpm vitest run src/server/sandbox.test.ts -t "FR-011: attaches detached worktree for main-checkout branch while preserving stale-sandbox collision error"` exits 0
2. Given an operator on `develop` where `specs/<feature>/` exists only on the target branch ref and a detached worktree ships commits. When `ship` and `stagePrCi` run, then:
   - `pnpm vitest run src/commands/ship.test.ts src/engine/ship-orchestrator.test.ts -t "FR-012: reads feature specs from target branch ref and pushes detached HEAD to refs/heads/<branch>"` exits 0

### US-008 Offline Pipeline Handoff Contract Test and Full Verification

Priority is P0. Implements FR-013 and FR-014.

An offline contract test at `src/engine/pipeline-handoff.test.ts` proves the closed loop end to end in a temporary git repository. It feeds synthetic `define tests` intents through formatting and `define tasks`, verifies `gap-matrix.md` gate mapping and baseline pass, verifies `ACTIVATE_TESTS` RED liveness, and verifies single-push `PR_CI` without a post-CI evidence commit. All domain helpers pass `src/architecture.test.ts`, and `pnpm build`, `pnpm lint`, and `node dist/cli.js define adr --check` pass with zero errors.

Independent test: run `src/engine/pipeline-handoff.test.ts`, `src/architecture.test.ts`, `pnpm build`, `pnpm lint`, and `node dist/cli.js define adr --check` offline.

#### Acceptance Scenarios (US-008)

1. Given a temporary git repository driven offline with synthetic `define tests` intents. When `src/engine/pipeline-handoff.test.ts` runs, then:
   - `pnpm vitest run src/engine/pipeline-handoff.test.ts` exits 0
2. Given all Phase 1 through Phase 4 changes. When architecture, build, lint, and ADR gates run, then:
   - `pnpm vitest run src/architecture.test.ts && pnpm build && pnpm lint && node dist/cli.js define adr --check` exits 0

## 3. Functional Requirements

### FR-001 Direct Step 0b Return in `extractJsonFromOutput`

Fulfills: US-001. Closes GitHub issue `#335`.

Update `extractJsonFromOutput` in `src/plugins/workflow-runtime.ts`:

1. Keep Step 0a `stream-json` multi-line unwrapping unchanged.
2. In Step 0b, when `trimmed` starts with `{`, ends with `}`, and `JSON.parse(trimmed)` yields a non-null plain object (not an array):
   - If `envelope.type === "result"`, preserve existing unwrapping (`envelope.structured_output` or recursive `extractJsonFromOutput(envelope.result)`).
   - If `envelope.type !== "result"`, return `envelope` immediately.
   - Do not fall through to Step 1 markdown fence regexes or Step 2 string-blind brace counting.
3. Add unit tests in `src/plugins/workflow-runtime.test.ts` for valid direct JSON objects containing triple-backtick markdown fences and unbalanced braces inside string values, reproducing Feature `058` Phase 2 run `#14601`.

#### Error States (FR-001)

| Condition | Behavior | Exit Code |
|---|---|---|
| `trimmed` is malformed JSON | Falls through cleanly to Step 1 and Step 2 | N/A |
| `envelope.type === "result"` with prose-only `result` | Throws `Expected JSON object in agent output` | N/A |
| Non-JSON prose with no valid JSON object | Throws `Expected JSON object in agent output` | N/A |

### FR-002 Polyglot Test Acceptance in `validateTestGenerationIntents`

Fulfills: US-002.

Update `validateTestGenerationIntents` in `src/domain/test-generation.ts`:

1. Check non-matrix `WRITE_FILE` targets using `isPolyglotTestFile(target, testExtension)` alone.
2. Remove the redundant `!target.endsWith(testExtension)` rejection so polyglot test files (for example `tests/portal/test_link_integrity.py` in a TypeScript repository with `testExtension = ".test.ts"`) pass validation.
3. Preserve all existing path-safety checks (relative paths, no traversal segments, no reserved directories `.git`, `.gwrk`, `.runs`, `node_modules`, unique targets, non-empty string content, and mandatory `specs/<featureId>/gap-matrix.md`).
4. Add unit tests in `src/domain/test-generation.test.ts` verifying `tests/portal/test_link_integrity.py` passes in a TypeScript repository while non-test `.py` or `.ts` source files still throw.

#### Error States (FR-002)

| Condition | Behavior | Exit Code |
|---|---|---|
| Target fails `isPolyglotTestFile(target, testExtension)` | Throws descriptive error naming invalid test artifact path | N/A |
| Target is absolute, traverses `..`, or targets reserved directory | Throws `Test generation requires unique relative WRITE_FILE artifacts with content.` | N/A |
| Batch omits test files or `gap-matrix.md` | Throws `Test generation requires test WRITE_FILE intents and the feature gap-matrix.md.` | N/A |

### FR-003 `gwrk-define-tests` Prompt Contract Requirements

Fulfills: US-003.

Update `src/plugins/builtins/workflows/gwrk-define-tests/PROMPT.md` while keeping the prompt toolchain-agnostic (`test_toolchain` carries project-specific runner and suffix details):

1. Require a `@phase N` docblock tag matching the assigned phase number on every phase test file.
2. Require skip wrappers (`describe.skip` or `it.skip` for TS and JavaScript (JS), `@pytest.mark.skip` for Python, `#[ignore]` for Rust, `t.Skip` for Go) for phases after Phase 1 so baseline runs stay green before `ACTIVATE_TESTS`.
3. Require dynamic `await import(...)` (or language-equivalent deferred import) for modules added in later phases so baseline runs do not fail on missing module resolution.
4. Require consistent `gap-matrix.md` requirement IDs (`FR-###`, `TR-###`, `US-###`, `TC-###`) and canonical `Phase` column values (`phase-01`, `phase-02`, and so on) matching the phase numbers used in `@phase N` tags.

#### Error States (FR-003)

| Condition | Behavior | Exit Code |
|---|---|---|
| Prompt references hardcoded `pnpm`, `vitest`, or `.test.ts` | Fails `src/plugins/test-generation-contract.test.ts` harness-isolation test | Exit 1 |

### FR-004 Producer Exit Gate for Phase Tags, Skip Wrappers, and Static Future-Phase Imports

Fulfills: US-003.

Extend `validateTestGenerationIntents` in `src/domain/test-generation.ts` with pure, I/O-free structural validation (preserving `ADR-011`) and wire it in `stageDefineTests` (`src/engine/define-orchestrator.ts`):

1. Accept an optional context parameter on `validateTestGenerationIntents` carrying `existingFiles?: ReadonlySet<string>` (or `fileExists?: (relPath: string) => boolean`) and `requirePhaseContracts?: boolean` so existing minimal unit tests keep passing while `stageDefineTests` enforces the full contract.
2. Parse `gap-matrix.md` rows including the `Phase` column and validate:
   - Requirement IDs in `AC` are non-empty and consistent.
   - When `Phase` values are present, each phase value normalizes to a valid positive phase number.
3. Reject any test file emitted by `define tests` that lacks a `@phase N` tag matching its assigned phase in `gap-matrix.md` (when phase metadata is present or `requirePhaseContracts` is enabled).
4. Reject any test file assigned to a phase after Phase 1 that contains a static top-level import targeting a relative project module path that does not exist yet in the repository, instructing the producer to use dynamic `await import(...)` instead.
5. Reject any test file assigned to a phase after Phase 1 that lacks a skip wrapper (`describe.skip`, `it.skip`, `test.skip`, `@pytest.mark.skip`, `@unittest.skip`, `#[ignore]`, or `t.Skip`).

#### Error States (FR-004)

| Condition | Stderr or Behavior | Exit Code |
|---|---|---|
| Test file missing `@phase N` tag or mismatched phase number | Throws actionable message naming file and expected `@phase N` tag | Exit 1 in `define tests` |
| Phase > 1 test uses static import for uncreated module | Throws actionable message naming file, import specifier, and `await import(...)` fix | Exit 1 in `define tests` |
| Phase > 1 test omits skip wrapper | Throws actionable message naming file and required skip wrapper | Exit 1 in `define tests` |
| `gap-matrix.md` has invalid or inconsistent `Phase` value | Throws actionable message naming malformed row | Exit 1 in `define tests` |

### FR-005 Profile-Driven Formatting and Lint Exit Gate in `stageDefineTests`

Fulfills: US-003.

Add pure formatter resolution in `src/domain/toolchain.ts` (re-exported by `src/utils/toolchain-mapper.ts`) and enforce formatting plus lint verification in `stageDefineTests` (`src/engine/define-orchestrator.ts`):

1. Add `getFormatCommand(profile: ProjectProfile, files: string[]): string | null` in `src/domain/toolchain.ts`:
   - Return `null` when `files.length === 0` or when no formatter applies (such as `node-test` without a configured formatter or primary linter).
   - Support `profile.toolchain?.formatter` and `profile.toolchain?.primary` and language defaults. For TypeScript repositories using Biome (`biome`), return `pnpm biome format --write <files>` (with `--no-errors-on-unmatched` where appropriate). Support `prettier`, `black`, `rustfmt`, `gofmt`, and `ruff format`.
2. In `stageDefineTests`, after intents are applied to disk and before `commitPaths` runs:
   - Collect all generated test file paths (excluding `gap-matrix.md`).
   - When `getFormatCommand(profile, testFiles)` returns a command, execute it non-interactively in `this.config.cwd` (`ADR-008`).
   - When `getLintCommand(profile, testFiles)` returns a command, execute it non-interactively in `this.config.cwd` to verify formatting and catch non-formatting lint errors.
   - If formatting or lint verification fails (non-zero exit), fail `stageDefineTests` with exit code 1 and an actionable stderr message naming the failing command and files. Do not commit unformatted or lint-failing test files.

#### Error States (FR-005)

| Condition | Stderr or Behavior | Exit Code |
|---|---|---|
| Formatter command exits non-zero | Logs formatter stderr and returns `StageResult` failure before commit | Exit 1 |
| Generated test file stays unformatted after format check | Fails `stageDefineTests` with lint output and refuses commit | Exit 1 |
| Generated test file has non-formatting lint error | Fails `stageDefineTests` with lint output and refuses commit | Exit 1 |

### FR-006 Phase and Requirement-ID Gate Resolution in `gate-gen.ts`

Fulfills: US-004.

Update `parseGapMatrix` and `generateDeterministicGates` in `src/utils/gate-gen.ts`:

1. Extend `GapMatrixRow` with `phase: string | null`, parsed by column name (`Phase`, case-insensitive) and normalized to `phase-NN` (accepting `phase-1`, `phase-01`, `Phase 1`, or `1`).
2. Resolve rows whose `Gate` column is empty using deterministic, ordered matching instead of relying on `.test.ts` suffix stripping alone:
   - Candidate scope: when `row.phase` is present and matches a phase in `phases`, search tasks inside that phase first.
   - Priority 1: explicit valid `row.gate` task ID.
   - Priority 2: requirement ID match. Extract requirement IDs matching `(?:FR|TR|US|TC)-\d+` (and sub-IDs like `US-006a`) from `row.ac` and `row.criterion`, and match against requirement IDs present in task `title`, task `description`, or phase `doneWhen` references.
   - Priority 3: direct test file path mention in task `title` or `description`.
   - Priority 4: existing derived source-file path match and normalized basename match (including `.test.ts`, `.spec.ts`, `_test.go`, `test_*.py`, and `.rs` conventions).
   - Priority 5: when `row.phase` matches a phase with a single open or owning task covering that test target (or unambiguous phase fallback), do not silently lose the row if the phase owns the test file in `phase.testTargets`.
3. Preserve `# AUTHORED` non-generated gate files (`AX-006`) and substantive inline `task.gateScript` gates.

#### Error States (FR-006)

| Condition | Behavior | Exit Code |
|---|---|---|
| `gap-matrix.md` lacks required canonical columns | Throws `GapMatrixHeaderError` | Exit 1 |
| Explicit `Gate` value matches no task ID | Records ID in `invalidGateIds` and counts row as `unmapped` | Exit 1 in `stagePlanToTasks` |

### FR-007 Sync `tasks.json` Phase `testTargets` from `gap-matrix.md`

Fulfills: US-004.

Update `src/utils/gate-gen.ts` and `stagePlanToTasks` in `src/engine/define-orchestrator.ts`:

1. Export a pure helper (or helper in `src/utils/gate-gen.ts`) that maps behavioral `gap-matrix.md` rows with `testExists === true` and non-null `testFile` onto their owning phase (`phase-NN`), using `row.phase` when present or the phase of the resolved task ID.
2. In `stagePlanToTasks`, after `planToTasks` generates `TaskState` and when `gap-matrix.md` exists, sync each phase's `testTargets` array in `tasks.json` directly from `gap-matrix.md` (merging with any valid targets parsed from `plan.md` without duplicates, in deterministic order) and persist via `saveTaskState`.
3. Ensure `stageActivateTests` and `gwrk ship` pre-flight `phaseHasTests` immediately see every gap-matrix test file in `phase.testTargets`.

#### Error States (FR-007)

| Condition | Behavior | Exit Code |
|---|---|---|
| `gap-matrix.md` absent | Preserves `plan.md` `testTargets` and falls back to `generateFilesystemGates` | Exit 0 |
| `tasks.json` schema validation fails after sync | Fails fast via `saveTaskState` with validation error | Exit 1 |

### FR-008 Separate Gate Counts and Fail Loudly on Unmapped Behavioral Rows

Fulfills: US-005.

Update `GateGenResult` in `src/utils/gate-gen.ts` and `stagePlanToTasks` in `src/engine/define-orchestrator.ts`:

1. Extend `GateGenResult` to report distinct counts:
   - `generated`: behavioral rows written to deterministic `gates/T###-gate.sh` files.
   - `inline`: behavioral rows satisfied by an existing substantive inline `task.gateScript`.
   - `preserved`: behavioral rows whose hand-authored `# AUTHORED` gate file was preserved (`AX-006`).
   - `unmapped`: behavioral rows (`testType !== "structural"` and `testExists === true`) that resolved to no valid task ID.
   - `unmappedRows`: array of strings identifying each unmapped row (`<ac> (<testFile>, phase=<phase>)`).
   - Retain `skipped` for non-behavioral (`structural`) or deferred (`testExists === false`) rows, plus `invalidGateIds`.
2. Update `stagePlanToTasks` CLI output to print `generated`, `inline`, `preserved`, and `unmapped` counts separately rather than folding all non-generated outcomes into `skipped`.
3. When `gateResult.unmapped > 0`, fail `stagePlanToTasks` loudly with exit code 1 and an error message listing every unmapped behavioral row and telling the operator to align `gap-matrix.md` requirement IDs, `Phase` values, or `plan.md` tasks.

#### Error States (FR-008)

| Condition | Stderr or Behavior | Exit Code |
|---|---|---|
| Any behavioral row in `gap-matrix.md` stays unmapped (`unmapped > 0`) | Logs each unmapped `AC` and `Test File` to stderr and returns failure | Exit 1 |
| All rows are `generated`, `inline`, `preserved`, or `structural` (`unmapped === 0`) | Logs separate counts and proceeds cleanly | Exit 0 |

### FR-009 Single Pre-CI Manifest Commit and Push in `PR_CI`

Fulfills: US-006.

Update `stagePrCi` in `src/engine/ship-orchestrator.ts` and `shipPhase` in `src/commands/ship.ts`:

1. Inside `stagePrCi`, write the phase execution manifest to `specs/<feature>/.gwrk/runs/<runId>.json` before committing and pushing. Include `feature`, `phase`, `command`, `agent`, `model`, `startedAt`, `finishedAt`, `durationS`, `exitCode: 0`, `attempt`, local `gateResult`, `reviewVerdict`, diff stats, `gitCommit`, `gitBranch`, `digest`, and optional `deviceId`, `hostname`, and `usage`.
2. Commit the manifest together with any pending phase housekeeping changes in `PR_CI` before executing the single `git push` to `origin`.
3. Remove the post-CI `chore(<feature>): record ship evidence` commit and push block from `src/commands/ship.ts` so a green PR branch never receives a second push after CI passes (`ADR-003`).
4. When a native ship run fails before `PR_CI` completes, `src/commands/ship.ts` must not push a `chore(<feature>): record ship evidence` commit to the PR branch.

#### Error States (FR-009)

| Condition | Stderr or Behavior | Exit Code |
|---|---|---|
| Pre-CI manifest write or commit fails inside `PR_CI` | Fails `PR_CI` loudly before pushing partial state | Exit 1 |
| `git push` fails inside `PR_CI` | Fails `PR_CI` with git stderr and emits no post-CI follow-up push | Exit 1 |

### FR-010 Post-CI Telemetry in SQLite and `POST /api/runs`

Fulfills: US-006.

Update `src/commands/ship.ts` and `src/engine/ship-orchestrator.ts`:

1. Expose final CI status from `ShipOrchestrator.getResult()` (for example `ciStatus: "passed" | "skipped" | "failed"` alongside `prNumber`, `prUrl`, `gateResult`, `reviewVerdict`, and `usage`).
2. After `PR_CI` finishes, record the final run outcome and CI status in the local SQLite ledger (`finishRun` and `recordHistory`) without mutating git history.
3. When `RemoteServerClient` is configured, send the final run payload including gate verdict, review verdict, PR metadata, and final status to `POST /api/runs` via `reportShipRunBestEffort`, preserving redacted warning-only degradation if the remote server is unreachable (`ADR-003`).

#### Error States (FR-010)

| Condition | Stderr or Behavior | Exit Code |
|---|---|---|
| Local SQLite ledger is read-only or unavailable | Logs warning and keeps successful ship exit code 0 | Exit 0 |
| `POST /api/runs` fails or times out | Logs redacted warning without failing local ship or pushing git commits | Exit 0 |

### FR-011 Detached Worktree Creation for Main-Checkout Branch

Fulfills: US-007.

Update `SandboxManager.createSandbox` in `src/server/sandbox.ts`:

1. When `branchExists` is true and `git worktree list --porcelain` shows `refs/heads/<branchName>` checked out at `wtPath`:
   - If `path.resolve(wtPath) === path.resolve(projectRoot)` (the branch is checked out in the main directory), attach a detached worktree at that branch tip using `git worktree add --detach <workDir> <branchName>` instead of failing.
   - If `path.resolve(wtPath) !== path.resolve(projectRoot)` (the branch is already checked out in another sandbox worktree), preserve the Issue `#180` collision error naming `wtPath`.
2. Record the sandbox in `.runs/sandbox-registry.json` and run `setup` (unless `deferSetup` is true) identically to attached worktrees.
3. Destroy detached worktrees cleanly via `destroySandbox` (`git worktree remove --force <workDir>`).

#### Error States (FR-011)

| Condition | Stderr or Behavior | Exit Code |
|---|---|---|
| Target branch checked out in another sandbox worktree | Throws Issue `#180` collision error naming that worktree path | Exit 1 |
| `git worktree add --detach` fails | Throws `Failed to create git worktree: <git stderr>` without `-b` fallback | Exit 1 |

### FR-012 Target-Branch Spec Lookup and Detached Worktree Push

Fulfills: US-007.

Update `src/commands/ship.ts`, `src/adapters/git/ship-policy.ts`, and `src/engine/ship-orchestrator.ts`:

1. When `gwrk ship <feature> --worktree` runs and `specs/<feature>/spec.md` or `specs/<feature>/.gwrk/tasks.json` is absent from `cwd` (for example, the operator stays on `develop` while the feature spec and tasks live on the target branch ref such as `feat/<feature>` or `--base-ref`):
   - Resolve the target git ref (`opts.baseRef` or the computed feature ship branch `refs/heads/<branchName>`).
   - Read `specs/<feature>/spec.md` and `specs/<feature>/.gwrk/tasks.json` from that git ref via `git show <ref>:specs/<feature>/...` (and list available feature slugs from that ref when resolving a numeric prefix like `059`).
   - Allow `resolveCheckoutShipPolicy` to validate `specs/<feature>/spec.md` against the target branch ref when shipping in `--worktree` mode.
2. Inside `ShipOrchestrator` (`stageBranchSetup` and `stagePrCi`) when running in a detached worktree (`git rev-parse --abbrev-ref HEAD` equals `HEAD`):
   - Skip `git checkout -b` when `HEAD` is already detached at the intended target branch tip for `this.branchName()`, and still run `ensurePushable` and baseline capture.
   - In `stagePrCi`, push using the explicit refspec `git push -u origin HEAD:refs/heads/<branchName>` instead of `git push -u origin <branchName>`.
   - After a successful push from a detached worktree, update local `refs/heads/<branchName>` (via `git update-ref refs/heads/<branchName> HEAD`) ONLY when `git worktree list --porcelain` confirms no other worktree currently owns `refs/heads/<branchName>`.
3. Preserve `ADR-004` CLI contract for `gwrk ship` (`Type: mutator`, exit codes `0`, `1`, `2`, `[exit:N | Xs]` on stderr, `--format json`).

#### Error States (FR-012)

| Condition | Stderr or Behavior | Exit Code |
|---|---|---|
| Feature missing from both `cwd` and target branch ref | Emits error navigation message `Feature not found: specs/<feature>. Run 'gwrk project specs' to list available features.` | Exit 1 |
| Detached push to `HEAD:refs/heads/<branchName>` rejected by remote | Fails `PR_CI` with git push stderr and leaves local ref untouched | Exit 1 |
| Another worktree owns `refs/heads/<branchName>` during detached ship | Pushes `HEAD:refs/heads/<branchName>` cleanly and skips mutating local branch ref | Exit 0 |

### FR-013 Offline Pipeline Handoff Contract Test

Fulfills: US-008.

Create `src/engine/pipeline-handoff.test.ts` as a deterministic, air-gapped contract test operating in a temporary git repository with a bare local `origin` remote and zero network or live LLM calls:

1. Seed a temporary git repo with a multi-phase feature (`spec.md`, `plan.md`, `package.json`, and existing Phase 1 source stub or baseline test).
2. Feed synthetic `define tests` intents (including a valid direct JSON payload containing fences and unbalanced braces, `@phase 1` and `@phase 2` test files, Phase 2 skip wrapper, dynamic `await import(...)`, and `gap-matrix.md`) through `extractJsonFromOutput`, `validateTestGenerationIntents`, and `stageDefineTests` formatting and lint exit gates.
3. Run `stagePlanToTasks` (`define tasks`) and assert:
   - `gap-matrix.md` rows resolve by phase and requirement ID into executable gates.
   - `tasks.json` phase `testTargets` match `gap-matrix.md`.
   - Separate `generated`, `inline`, `preserved`, and `unmapped` counts report zero unmapped behavioral rows.
   - Baseline test execution passes before Phase 2 activation.
4. Run `ACTIVATE_TESTS` for Phase 2 and assert RED liveness (skipped Phase 2 test activates and fails before implementation).
5. Simulate passing implementation, gate, and review verdicts, then run `stagePrCi` with mocked `gh` against the bare local `origin` remote and assert:
   - Phase execution manifest is committed before push with local gate and review verdicts.
   - Exactly one push reaches `origin` with zero post-CI `chore(<feature>): record ship evidence` commits.

#### Error States (FR-013)

| Condition | Behavior | Exit Code |
|---|---|---|
| Any handoff contract breaks (extraction, formatting, gate mapping, RED liveness, or extra push) | `src/engine/pipeline-handoff.test.ts` fails immediately with clear assertion diff | Exit 1 |

### FR-014 Architecture Purity, CLI Protocol, and Non-Goal Enforcement

Fulfills: US-008.

1. Keep all pure helpers (`validateTestGenerationIntents`, `getFormatCommand`, gap-matrix parsing and matching helpers placed in `src/domain/`) free of filesystem, child-process, and adapter imports so `src/architecture.test.ts` passes (`ADR-011`).
2. Preserve `ADR-004` Agent-Native CLI contracts across `gwrk define tests` (`generator`), `gwrk define tasks` (`generator`), and `gwrk ship` (`mutator`): exit codes `0`, `1`, `2`, operational signal `[exit:N | Xs]` on stderr, actionable error navigation messages, and `--format json` on `gwrk ship`.
3. Enforce explicit non-goals: zero edits to Feature `058` portal UI or Slack formatters and zero additions for Feature `060` GitHub issue discovery.
4. Pass `pnpm build`, `pnpm lint`, `pnpm vitest run src/architecture.test.ts`, and `node dist/cli.js define adr --check` with zero errors.

#### Error States (FR-014)

| Condition | Behavior | Exit Code |
|---|---|---|
| Domain module imports adapter or I/O | `src/architecture.test.ts` fails | Exit 1 |
| TypeScript, Biome lint, or ADR citation check fails | Corresponding repository gate exits non-zero | Exit 1 |

## 4. Technical Constraints

| ID | Constraint | Requirement |
|---|---|---|
| TC-001 | Air-gapped default | Zero network calls, zero runtime CDN fetches, and offline deterministic tests |
| TC-002 | Fail-fast config and gates | Missing tags, unformatted tests, unmapped behavioral rows, and bad refs exit 1 |
| TC-003 | TypeScript only | Strict ECMAScript Modules (ESM) ES2022 TypeScript in `src/` with zero Biome lint errors |
| TC-004 | Hexagonal boundaries | Pure logic in `src/domain/`, orchestration in `src/engine/`, adapters in `src/adapters/` (`ADR-011`) |
| TC-005 | Agent-Native CLI contract | Commands emit `[exit:N | Xs]` on stderr, clear exit codes, and error navigation (`ADR-004`) |
| TC-006 | Single pre-CI push | Git-native manifest commits inside `PR_CI` before push; post-CI telemetry skips git (`ADR-003`) |
| TC-007 | Gate and RED liveness | Executable `1:1` gates and `@phase N` RED tests before `IMPLEMENT` (`ADR-001`, `ADR-005`) |
| TC-008 | Backward compatibility | Preserve `stream-json` unwrapping, Issue `#180` sandbox collision guard, and `# AUTHORED` gates |
| TC-009 | Explicit non-goals | Zero edits to Feature `058` portal UI or Slack formatting or Feature `060` GitHub issues |

## 5. Testing Requirements

Every requirement follows observed RED tests before GREEN implementation (`ADR-005`, `ADR-013`). All tests run offline using synthetic fixtures and temporary git repositories.

| TR ID | Target File and Module | Behavioral Assertions |
|---|---|---|
| TR-001 | `src/plugins/workflow-runtime.test.ts` (`extractJsonFromOutput`) | Asserts Step 0b direct return on JSON objects with embedded fences and unbalanced braces (run `#14601`) plus `"result"` envelope preservation |
| TR-002 | `src/domain/test-generation.test.ts` (`validateTestGenerationIntents`) | Asserts acceptance of `tests/portal/test_link_integrity.py` under `testExtension = ".test.ts"` and rejection of non-test sources and bad paths |
| TR-003 | `src/plugins/test-generation-contract.test.ts` (`gwrk-define-tests/PROMPT.md`) | Asserts prompt requires `@phase N` tags, future-phase skip wrappers, dynamic imports, and consistent `gap-matrix.md` phases without hardcoded TS harness names |
| TR-004 | `src/domain/test-generation.test.ts` (`validateTestGenerationIntents`) | Asserts rejection of missing `@phase N` tags, mismatched phases, missing Phase > 1 skip wrappers, and static imports of uncreated modules |
| TR-005 | `src/domain/toolchain.test.ts` and `src/engine/define-orchestrator.test.ts` (`getFormatCommand`, `stageDefineTests`) | Asserts profile formatter execution (`biome format --write`), unformatted rejection, and non-formatting lint failure before commit |
| TR-006 | `src/utils/gate-gen.test.ts` (`parseGapMatrix`, `generateDeterministicGates`) | Asserts `Phase` column parsing and empty-`Gate` resolution by phase plus `FR-###`, `TR-###`, `US-###`, and `TC-###` IDs |
| TR-007 | `src/engine/define-orchestrator.test.ts` (`stagePlanToTasks`) | Asserts `tasks.json` phase `testTargets` synchronize directly from `gap-matrix.md` rows |
| TR-008 | `src/utils/gate-gen.test.ts` and `src/engine/define-orchestrator.test.ts` (`GateGenResult`, `stagePlanToTasks`) | Asserts separate `generated`, `inline`, `preserved`, and `unmapped` counts and exit-1 failure on any unmapped behavioral row |
| TR-009 | `src/engine/ship-orchestrator.pr-identity.test.ts` and `src/commands/ship.remote.test.ts` (`stagePrCi`, `shipPhase`) | Asserts pre-CI manifest commit with gate and review verdicts, single push, zero post-CI evidence commits, and SQLite plus `POST /api/runs` recording |
| TR-010 | `src/server/sandbox.test.ts`, `src/commands/ship.test.ts`, and `src/engine/ship-orchestrator.test.ts` (`SandboxManager`, `ship`, `stagePrCi`) | Asserts `git worktree add --detach` for main-checkout branch, Issue `#180` guard for stale sandboxes, target-ref spec lookup, `HEAD:refs/heads/<branch>` push, and safe local ref update |
| TR-011 | `src/engine/pipeline-handoff.test.ts` (end-to-end offline contract) | Exercises `define tests` intents through formatting, `define tasks`, gate mapping, baseline pass, `ACTIVATE_TESTS` RED liveness, and single-push `PR_CI` in a temp git repo |
| TR-012 | `src/architecture.test.ts` and repository gates | Verifies `ADR-011` boundaries, `pnpm build`, `pnpm lint`, and `node dist/cli.js define adr --check` |

## 6. Coverage Matrix

| User Story | Functional Requirements | Tested by TR |
|---|---|---|
| US-001 | FR-001 | TR-001, TR-012 |
| US-002 | FR-002 | TR-002, TR-012 |
| US-003 | FR-003, FR-004, FR-005 | TR-003, TR-004, TR-005, TR-012 |
| US-004 | FR-006, FR-007 | TR-006, TR-007 |
| US-005 | FR-008 | TR-008 |
| US-006 | FR-009, FR-010 | TR-009 |
| US-007 | FR-011, FR-012 | TR-010 |
| US-008 | FR-013, FR-014 | TR-011, TR-012 |
