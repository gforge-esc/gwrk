# Implementation Plan

Close seven open-loop stage handoff bugs across `gwrk` definition and shipping pipelines. Enforce typed producer exit gates and unified `gap-matrix.md` gate resolution and single-push `PR_CI` evidence and detached `--worktree` execution. Add one offline pipeline handoff contract test and close GitHub issue `#335`. Blocked: none.

> Feature: `059-closed-loop-stage-contracts`
> Spec: [spec.md](./spec.md)
> Data Model: [data-model.md](./data-model.md)
> Contracts: [define-stage-contracts.md](./contracts/define-stage-contracts.md), [ship-and-worktree-contracts.md](./contracts/ship-and-worktree-contracts.md)

## Architecture Overview

```mermaid
flowchart LR
  Runtime["src/plugins/workflow-runtime.ts"] --> Validate["src/domain/test-generation.ts"]
  Validate --> DefineOrch["src/engine/define-orchestrator.ts"]
  Toolchain["src/domain/toolchain.ts"] --> DefineOrch
  GapDomain["src/domain/gap-matrix.ts"] --> GateGen["src/utils/gate-gen.ts"]
  GateGen --> DefineOrch
  DefineOrch --> TasksJson["specs/<feature>/.gwrk/tasks.json"]
  TasksJson --> ShipOrch["src/engine/ship-orchestrator.ts"]
  Sandbox["src/server/sandbox.ts"] --> ShipCmd["src/commands/ship.ts"]
  ShipPolicy["src/adapters/git/ship-policy.ts"] --> ShipCmd
  ShipCmd --> ShipOrch
  ShipOrch -->|"Single Push + Manifest"| Origin["Git Origin and PR_CI"]
  ShipCmd -->|"Post-CI Telemetry"| Ledger["SQLite and POST /api/runs"]
  DefineOrch -.-> HandoffTest["src/engine/pipeline-handoff.test.ts"]
  ShipOrch -.-> HandoffTest
```

## Type Dependency Graph

```mermaid
graph TD
  TestRules["src/domain/test-rules.ts"] --> TestGen["src/domain/test-generation.ts"]
  Toolchain["src/domain/toolchain.ts"] --> TestGen
  Toolchain --> ToolchainMapper["src/utils/toolchain-mapper.ts"]
  TestGen --> WorkflowRuntime["src/plugins/workflow-runtime.ts"]
  TestGen --> DefineOrch["src/engine/define-orchestrator.ts"]
  GapMatrix["src/domain/gap-matrix.ts"] --> DomainBarrel["src/domain/index.ts"]
  GapMatrix --> GateGen["src/utils/gate-gen.ts"]
  ToolchainMapper --> GateGen
  GateGen --> DefineOrch
  ShipTypes["src/domain/ship-types.ts"] --> ShipOrch["src/engine/ship-orchestrator.ts"]
  ShipOrch --> ShipCmd["src/commands/ship.ts"]
  Sandbox["src/server/sandbox.ts"] --> ShipCmd
  ShipPolicy["src/adapters/git/ship-policy.ts"] --> ShipCmd
```

## Observed Baseline

| Stage Boundary | Current Module | Observed Defect | Planned Fix |
|---|---|---|---|
| JSON extraction | `src/plugins/workflow-runtime.ts` | Step 0b falls through when `type !== "result"` | Return parsed plain object immediately in Step 0b (FR-001) |
| Polyglot test intents | `src/domain/test-generation.ts` | Redundant primary suffix check rejects `.py` tests in TS repos | Validate with `isPolyglotTestFile` alone (FR-002) |
| `define tests` contract | `PROMPT.md`, `test-generation.ts`, `define-orchestrator.ts` | Missing phase tags, skip wrappers, dynamic imports, and format gate | Require rules in prompt and enforce at exit gate (FR-003 to FR-005) |
| `define tasks` mapping | `src/utils/gate-gen.ts`, `src/engine/define-orchestrator.ts` | Suffix stripping misses rows, skips `testTargets`, hides unmapped rows | Match by phase and ID, sync `testTargets`, fail on unmapped (FR-006 to FR-008) |
| `PR_CI` evidence | `src/engine/ship-orchestrator.ts`, `src/commands/ship.ts` | Post-CI commit pushes `record ship evidence` and triggers second CI | Commit manifest pre-CI in one push and log telemetry to DB and API (FR-009, FR-010) |
| `--worktree` execution | `sandbox.ts`, `ship-policy.ts`, `ship.ts`, `ship-orchestrator.ts` | Fails on main-dir checkout and target-ref specs and detached push | Attach detached worktree, read specs from ref, push `HEAD:refs/heads/<ship-branch>` (FR-011, FR-012) |
| Closed-loop regression | None | Zero offline contract tests cover `define tests` through `PR_CI` | Add `pipeline-handoff.test.ts` and `architecture.test.ts` checks (FR-013, FR-014) |

## Decision Authority and Sister Spec Alignment

All Decided Architecture Decision Records (`ADR-001` through `ADR-012` and `ADR-014`) remain binding. `ADR-013` and `ADR-015` remain `Proposed` until human ratification (`AX-004`). No `Proposed` record conflicts with any `Decided` constraint in this feature.

| Sister Spec | Shared Surface | Compatibility |
|---|---|---|
| `000-tdd-infrastructure` | `gap-matrix.md` schema and `generateDeterministicGates` | Keeps column-name parsing and `# AUTHORED` preservation while splitting outcome counts |
| `004-ship-loop` | `ShipOrchestrator` and `stageActivateTests` and `stagePrCi` | Keeps crash recovery and PR phase-span tracking and RED liveness |
| `005-parallel-dispatch` | `SandboxManager` and Issue `#180` collision guard | Keeps collision error for active sandboxes while detaching main-dir checkouts |
| `014-plugin-system` | `WorkflowRuntime` and `gwrk-define-tests` | Preserves `stream-json` and `"result"` unwrapping plus harness-isolated prompts |
| `021-polyglot-toolchain` | `src/domain/toolchain.ts` and `src/domain/test-rules.ts` | Preserves multi-language discovery and adds pure `getFormatCommand` |
| `025-gate-only-phases` | `isTestFile` and `phaseHasTests` and `stageActivateTests` | Preserves gate-only phases alongside `gap-matrix.md` `testTargets` sync |
| `026-gate-runner-convergence` | `hasSubstantiveInlineGate` and `runTaskGate` | Preserves inline gate precedence and reports `inline` count separately |
| `034-hexagonal-architecture` | `src/architecture.test.ts` | Passes inward-dependency checks for all new domain helpers |
| `057-remote-phone-home-and-plan-api` | `RemoteServerClient` and `PostRunRequestSchema` | Preserves `.strict()` `POST /api/runs` schema and redacted warning degradation |

## Agent-Native CLI Compliance

Feature `059` adds zero new `gwrk` Command-Line Interface (CLI) commands. Existing commands preserve `withSignal` `[exit:N | Xs]` stderr signals and exit codes `0` and `1` and `2` under `ADR-004`.

| Command | Type | Formats | Signal and Error Navigation |
|---|---|---|---|
| `gwrk define tests <feature>` | `generator` | Text and `[exit:N \| Xs]` stderr | Exits `1` naming missing tags or skip wrappers or static imports or lint failures |
| `gwrk define tasks <feature>` | `generator` | Text and `[exit:N \| Xs]` stderr | Prints separate counts and exits `1` listing unmapped behavioral rows |
| `gwrk ship <feature> [phase] [--worktree]` | `mutator` | Text and `--format json` and `[exit:N \| Xs]` stderr | Exits `1` with `gwrk project specs` guidance when missing from checkout and target ref |

## Contract Mapping

| Contract File | Symbols and Methods | Phase |
|---|---|---|
| `contracts/define-stage-contracts.md` | `extractJsonFromOutput` Step 0b direct return | Phase 1 |
| `contracts/define-stage-contracts.md` | `validateTestGenerationIntents` and `TestGenerationValidationContext` and `PROMPT.md` | Phase 1 |
| `contracts/define-stage-contracts.md` | `getFormatCommand` and `DefineOrchestrator.stageDefineTests` format and lint exit gate | Phase 1 |
| `contracts/define-stage-contracts.md` | `normalizePhaseId` and `parseGapMatrixMarkdown` and `resolveGapMatrixRowTask` and `collectPhaseTestTargets` | Phase 2 |
| `contracts/define-stage-contracts.md` | `parseGapMatrix` and `syncPhaseTestTargetsFromGapMatrix` and `generateDeterministicGates` and `GateGenResult` and `stagePlanToTasks` | Phase 2 |
| `contracts/ship-and-worktree-contracts.md` | `ShipCiStatus` and `ShipState.ciStatus` and `ShipOrchestrator.getResult` and `stagePrCi` manifest commit | Phase 3 |
| `contracts/ship-and-worktree-contracts.md` | `shipPhase` post-CI commit removal and SQLite plus `POST /api/runs` telemetry | Phase 3 |
| `contracts/ship-and-worktree-contracts.md` | `SandboxManager.createSandbox` detached worktree and Issue `#180` guard | Phase 4 |
| `contracts/ship-and-worktree-contracts.md` | `resolveCheckoutShipPolicy` and target-branch spec lookup and detached `HEAD:refs/heads/<ship-branch>` push | Phase 4 |
| `contracts/ship-and-worktree-contracts.md` | Offline `pipeline-handoff.test.ts` and `architecture.test.ts` purity gates | Phase 5 |

## Phases

### Phase 1: JSON Extraction and Define Tests Exit Gate

#### Files

- `src/plugins/workflow-runtime.ts` (MODIFY: Return direct Step 0b plain JSON objects when `type !== "result"` for FR-001 and TR-001)
- `src/domain/test-generation.ts` (MODIFY: Accept polyglot tests via `isPolyglotTestFile` and enforce `@phase N` tags plus skip wrappers plus dynamic imports for FR-002 and FR-004)
- `src/domain/toolchain.ts` (MODIFY: Add pure `getFormatCommand(profile, files)` resolver for FR-005 and TR-005)
- `src/plugins/builtins/workflows/gwrk-define-tests/PROMPT.md` (MODIFY: Require `@phase N` tags plus skip wrappers plus dynamic imports plus canonical phases for FR-003 and TR-003)
- `src/engine/define-orchestrator.ts` (MODIFY: Pass file existence to `validateTestGenerationIntents` and run profile formatter and lint exit gate before commit for FR-004 and FR-005)
- `src/plugins/workflow-runtime.test.ts` (MODIFY: Add TR-001 direct JSON tests with fences and unbalanced braces plus `"result"` envelope preservation)
- `src/domain/test-generation.test.ts` (NEW: Add TR-002 polyglot acceptance tests and TR-004 phase tag plus skip wrapper plus static import rejection tests)
- `src/plugins/test-generation-contract.test.ts` (MODIFY: Add TR-003 prompt contract tests for phase tags plus skip wrappers plus dynamic imports)
- `src/domain/toolchain.test.ts` (MODIFY: Add TR-005 unit tests for `getFormatCommand` across supported profiles and `node-test`)
- `src/engine/define-orchestrator.test.ts` (MODIFY: Add TR-005 tests verifying `stageDefineTests` formats files and rejects unformatted or lint-failing output)

#### Governance & Skills Contract

| Field | Value |
|---|---|
| Architecture rules | `.gwrk/architecture.md`, `ADR-005`, `ADR-006`, `ADR-007`, `ADR-008`, `ADR-011`, Proposed `ADR-013` |
| Decisions | `ADR-004`, `ADR-005`, `ADR-006`, `ADR-007`, `ADR-008`, `ADR-011` |
| Skills | `compile-gate` |
| Delivers | `US-001`, `US-002`, `US-003`, `FR-001`, `FR-002`, `FR-003`, `FR-004`, `FR-005`, `FR-014` |

#### Test Strategy

| ID | Type | Target | Assertion |
|---|---|---|---|
| TR-001 | unit | `src/plugins/workflow-runtime.test.ts` | Asserts Step 0b direct return with embedded fences and unbalanced braces plus `"result"` preservation |
| TR-002 | unit | `src/domain/test-generation.test.ts` | Asserts `tests/portal/test_link_integrity.py` passes under `.test.ts` while non-test sources fail |
| TR-003 | unit | `src/plugins/test-generation-contract.test.ts` | Asserts prompt requires `@phase N` tags plus skip wrappers plus dynamic imports with zero TS harness tokens |
| TR-004 | unit | `src/domain/test-generation.test.ts` | Asserts rejection of missing `@phase N` tags or missing Phase > 1 skip wrappers or static future imports |
| TR-005 | integration | `src/domain/toolchain.test.ts` | Asserts `getFormatCommand` resolves profile formatters and returns `null` for empty files or `node-test` |
| TR-005 | integration | `src/engine/define-orchestrator.test.ts` | Asserts `stageDefineTests` formats generated tests and refuses commit on format or lint failure |

#### Done When

```bash
pnpm build
pnpm exec vitest run src/plugins/workflow-runtime.test.ts src/domain/test-generation.test.ts src/plugins/test-generation-contract.test.ts src/domain/toolchain.test.ts src/engine/define-orchestrator.test.ts src/utils/node-test-gates.test.ts src/architecture.test.ts
```

### Phase 2: Gap-Matrix Gate Resolution and TestTargets Sync

#### Files

- `src/domain/gap-matrix.ts` (NEW: Pure `parseGapMatrixMarkdown` plus `normalizePhaseId` plus `resolveGapMatrixRowTask` plus `collectPhaseTestTargets` for FR-006 and FR-007 and FR-008 and FR-014)
- `src/domain/index.ts` (MODIFY: Re-export `src/domain/gap-matrix.ts` from the domain barrel for FR-014)
- `src/utils/gate-gen.ts` (MODIFY: Resolve empty gates by phase and ID plus sync `testTargets` plus split `GateGenResult` counts for FR-006 and FR-007 and FR-008)
- `src/engine/define-orchestrator.ts` (MODIFY: Sync `tasks.json` phase `testTargets` from `gap-matrix.md` and print separate counts and fail exit 1 on unmapped rows for FR-007 and FR-008)
- `src/domain/gap-matrix.test.ts` (NEW: Unit tests for `normalizePhaseId` plus `parseGapMatrixMarkdown` plus ordered task matching plus `collectPhaseTestTargets` for FR-006 and FR-007)
- `src/utils/gate-gen.test.ts` (MODIFY: Add TR-006 phase and ID resolution tests plus TR-008 separate count tests and update legacy `# AUTHORED` count to `preserved === 1`)
- `src/engine/define-orchestrator.test.ts` (MODIFY: Add TR-007 `testTargets` sync tests and TR-008 loud exit-1 failure tests on unmapped behavioral rows)

#### Governance & Skills Contract

| Field | Value |
|---|---|
| Architecture rules | `.gwrk/architecture.md`, `.gwrk/ontology/domain.md`, `ADR-001`, `ADR-005`, `ADR-011`, Proposed `ADR-013` |
| Decisions | `ADR-001`, `ADR-004`, `ADR-005`, `ADR-011` |
| Skills | `compile-gate` |
| Delivers | `US-004`, `US-005`, `FR-006`, `FR-007`, `FR-008`, `FR-014` |

#### Test Strategy

| ID | Type | Target | Assertion |
|---|---|---|---|
| TR-006 | unit | `src/domain/gap-matrix.test.ts` | Asserts `Phase` normalization and requirement-ID matching and `collectPhaseTestTargets` purity |
| TR-006 | unit | `src/utils/gate-gen.test.ts` | Asserts empty `Gate` cells resolve by `Phase` plus `FR-###` and `TR-###` and `US-###` and `TC-###` IDs |
| TR-007 | integration | `src/engine/define-orchestrator.test.ts` | Asserts `stagePlanToTasks` syncs `tasks.json` phase `testTargets` from `gap-matrix.md` |
| TR-008 | unit | `src/utils/gate-gen.test.ts` | Asserts separate `generated` and `inline` and `preserved` and `unmapped` and `skipped` counts |
| TR-008 | integration | `src/engine/define-orchestrator.test.ts` | Asserts `stagePlanToTasks` logs separate counts and exits 1 listing unmapped behavioral rows |

#### Done When

```bash
pnpm build
pnpm exec vitest run src/domain/gap-matrix.test.ts src/utils/gate-gen.test.ts src/engine/define-orchestrator.test.ts src/utils/node-test-gates.test.ts src/architecture.test.ts
```

### Phase 3: Single Pre-CI Manifest Push and Telemetry

#### Files

- `src/domain/ship-types.ts` (MODIFY: Add `ShipCiStatus` union type and optional `ciStatus` on `ShipState` for FR-010 and TR-009)
- `src/engine/ship-orchestrator.ts` (MODIFY: Fail-closed pre-CI manifest write before single push in `stagePrCi` and expose `ciStatus` in `getResult()` for FR-009 and FR-010)
- `src/commands/ship.ts` (MODIFY: Remove post-CI `record ship evidence` commit and push block and record final status in SQLite plus `POST /api/runs` for FR-009 and FR-010)
- `src/engine/ship-orchestrator.pr-identity.test.ts` (MODIFY: Add TR-009 tests for fail-closed pre-CI manifest commit plus single push plus `ciStatus` exposure)
- `src/commands/ship.remote.test.ts` (MODIFY: Add TR-009 tests proving zero post-CI evidence commits while recording SQLite and `POST /api/runs` telemetry)

#### Governance & Skills Contract

| Field | Value |
|---|---|
| Architecture rules | `.gwrk/architecture.md`, `ADR-002`, `ADR-003`, `ADR-004`, `ADR-011`, Proposed `ADR-013` |
| Decisions | `ADR-002`, `ADR-003`, `ADR-004`, `ADR-005`, `ADR-011` |
| Skills | `compile-gate` |
| Delivers | `US-006`, `FR-009`, `FR-010` |

#### Test Strategy

| ID | Type | Target | Assertion |
|---|---|---|---|
| TR-009 | integration | `src/engine/ship-orchestrator.pr-identity.test.ts` | Asserts pre-CI manifest commits verdicts before single push and returns `ciStatus` |
| TR-009 | integration | `src/commands/ship.remote.test.ts` | Asserts zero post-CI evidence commits or pushes and records SQLite plus `POST /api/runs` |

#### Done When

```bash
pnpm build
pnpm exec vitest run src/engine/ship-orchestrator.pr-identity.test.ts src/commands/ship.remote.test.ts src/commands/ship.test.ts
```

### Phase 4: Detached Worktree Execution and Spec Lookup

#### Files

- `src/server/sandbox.ts` (MODIFY: Attach detached worktree for main-checkout branch via `git worktree add --detach` while keeping Issue `#180` guard for FR-011 and TR-010)
- `src/adapters/git/ship-policy.ts` (MODIFY: Support optional `worktree` flag to verify `specs/<feature>/spec.md` on target branch ref for FR-012 and TR-010)
- `src/commands/ship.ts` (MODIFY: Read `specs/<feature>/spec.md` and `tasks.json` from target branch git ref in `--worktree` mode for FR-012 and TR-010)
- `src/engine/ship-orchestrator.ts` (MODIFY: Support detached `HEAD` in `stageBranchSetup` plus `HEAD:refs/heads/<branch>` push plus conditional local ref update for FR-012 and TR-010)
- `src/server/sandbox.test.ts` (MODIFY: Add TR-010 tests for detached worktree creation and cleanup plus Issue `#180` stale-sandbox collision error)
- `src/commands/ship.test.ts` (MODIFY: Add TR-010 tests for target-branch spec lookup in `--worktree` mode while staying on `develop`)
- `src/engine/ship-orchestrator.test.ts` (MODIFY: Add TR-010 tests for detached `stageBranchSetup` plus `HEAD:refs/heads/<branch>` push plus safe local ref update)

#### Governance & Skills Contract

| Field | Value |
|---|---|
| Architecture rules | `.gwrk/architecture.md`, `ADR-003`, `ADR-004`, `ADR-008`, `ADR-011`, Proposed `ADR-013` |
| Decisions | `ADR-003`, `ADR-004`, `ADR-008`, `ADR-011` |
| Skills | `compile-gate` |
| Delivers | `US-007`, `FR-011`, `FR-012` |

#### Test Strategy

| ID | Type | Target | Assertion |
|---|---|---|---|
| TR-010 | integration | `src/server/sandbox.test.ts` | Asserts `git worktree add --detach` for main-dir branch and Issue `#180` collision error for stale sandbox |
| TR-010 | integration | `src/commands/ship.test.ts` | Asserts `--worktree` resolves `spec.md` and `tasks.json` from target ref and exits 1 with guidance when missing |
| TR-010 | integration | `src/engine/ship-orchestrator.test.ts` | Asserts detached `stageBranchSetup` skips `checkout -b`, pushes `HEAD:refs/heads/<ship-branch>`, and updates unowned local ref |

#### Done When

```bash
pnpm build
pnpm exec vitest run src/server/sandbox.test.ts src/adapters/git/ship-policy.test.ts src/commands/ship.test.ts src/engine/ship-orchestrator.test.ts
```

### Phase 5: Offline Pipeline Handoff Contract Test

#### Files

- `src/engine/pipeline-handoff.test.ts` (NEW: Add TR-011 offline end-to-end contract test covering extraction through `define tests` and `define tasks` and `ACTIVATE_TESTS` and single-push `PR_CI` for FR-013)
- `src/architecture.test.ts` (MODIFY: Add TR-012 `ADR-011` purity and barrel export assertions for `gap-matrix.ts` and `test-generation.ts` and `toolchain.ts` for FR-014)

#### Governance & Skills Contract

| Field | Value |
|---|---|
| Architecture rules | `.gwrk/architecture.md`, `.gwrk/ontology/domain.md`, `ADR-001` through `ADR-012`, `ADR-014`, Proposed `ADR-013` |
| Decisions | `ADR-001`, `ADR-002`, `ADR-003`, `ADR-004`, `ADR-005`, `ADR-006`, `ADR-007`, `ADR-008`, `ADR-009`, `ADR-010`, `ADR-011`, `ADR-012`, `ADR-014` |
| Skills | `compile-gate` |
| Delivers | `US-008`, `FR-013`, `FR-014` |

#### Test Strategy

| ID | Type | Target | Assertion |
|---|---|---|---|
| TR-011 | e2e | `src/engine/pipeline-handoff.test.ts` | Proves offline handoff from `define tests` intents through formatting, `define tasks`, RED liveness, and single-push `PR_CI` |
| TR-012 | unit | `src/architecture.test.ts` | Proves `ADR-011` purity across `gap-matrix.ts`, `test-generation.ts`, and `toolchain.ts` plus build, lint, and ADR checks |

#### Done When

```bash
pnpm exec vitest run src/engine/pipeline-handoff.test.ts src/architecture.test.ts
pnpm build
pnpm lint
node dist/cli.js define adr --check
```

## Coverage Matrix

Every User Story (`US-001` through `US-008`) and Functional Requirement (`FR-001` through `FR-014`) maps below. Every Technical Constraint (`TC-001` through `TC-009`) and Testing Requirement (`TR-001` through `TR-012`) maps below too. `spec.md` defines zero `DM-###` or `SC-###` or `VR-###` IDs. Zero items remain unaccounted.

| Item | Summary | Phase | Verification |
|---|---|---|---|
| US-001 | Direct JSON return in `extractJsonFromOutput` (`#335`) | Phase 1 | TR-001, TR-012 |
| US-002 | Polyglot test file validation | Phase 1 | TR-002, TR-012 |
| US-003 | Producer exit gate for `define tests` | Phase 1 | TR-003, TR-004, TR-005, TR-012 |
| US-004 | Unified `gap-matrix.md` gate resolution and `testTargets` sync | Phase 2 | TR-006, TR-007 |
| US-005 | Explicit gate counts and unmapped behavioral row failure | Phase 2 | TR-008 |
| US-006 | Single pre-CI push boundary in `PR_CI` | Phase 3 | TR-009 |
| US-007 | Detached worktree execution and target-branch spec lookup | Phase 4 | TR-010 |
| US-008 | Offline pipeline handoff contract test and full verification | Phase 5 | TR-011, TR-012 |
| FR-001 | Direct Step 0b return in `extractJsonFromOutput` | Phase 1 | TR-001 |
| FR-002 | Polyglot test acceptance in `validateTestGenerationIntents` | Phase 1 | TR-002 |
| FR-003 | `gwrk-define-tests` prompt contract requirements | Phase 1 | TR-003 |
| FR-004 | Producer exit gate for phase tags and skip wrappers and static imports | Phase 1 | TR-004 |
| FR-005 | Profile-driven formatting and lint exit gate in `stageDefineTests` | Phase 1 | TR-005 |
| FR-006 | Phase and requirement-ID gate resolution in `gate-gen.ts` | Phase 2 | TR-006 |
| FR-007 | Sync `tasks.json` phase `testTargets` from `gap-matrix.md` | Phase 2 | TR-007 |
| FR-008 | Separate gate counts and fail loudly on unmapped behavioral rows | Phase 2 | TR-008 |
| FR-009 | Single pre-CI manifest commit and push in `PR_CI` | Phase 3 | TR-009 |
| FR-010 | Post-CI telemetry in SQLite and `POST /api/runs` | Phase 3 | TR-009 |
| FR-011 | Detached worktree creation for main-checkout branch | Phase 4 | TR-010 |
| FR-012 | Target-branch spec lookup and detached worktree push | Phase 4 | TR-010 |
| FR-013 | Offline pipeline handoff contract test | Phase 5 | TR-011 |
| FR-014 | Architecture purity and CLI protocol and non-goal enforcement | Phase 1, Phase 2, Phase 5 | TR-012 |
| TC-001 | Air-gapped default with zero network calls and offline deterministic tests | Phase 1 through Phase 5 | TR-001 through TR-012 |
| TC-002 | Fail-fast gates exit 1 on missing tags or lint errors or unmapped rows | Phase 1 through Phase 5 | TR-004, TR-005, TR-008, TR-010 |
| TC-003 | Strict TypeScript ESM ES2022 in `src/` with zero Biome lint errors | Phase 1 through Phase 5 | TR-012 |
| TC-004 | Hexagonal boundaries pass `src/architecture.test.ts` (`ADR-011`) | Phase 1, Phase 2, Phase 5 | TR-012 |
| TC-005 | Agent-Native CLI contract (`[exit:N \| Xs]` and exit codes and guidance) | Phase 1 through Phase 4 | TR-005, TR-008, TR-009, TR-010 |
| TC-006 | Single pre-CI push with git manifest and non-git post-CI telemetry (`ADR-003`) | Phase 3, Phase 5 | TR-009, TR-011 |
| TC-007 | Executable `1:1` gates and `@phase N` RED liveness before `IMPLEMENT` | Phase 1, Phase 2, Phase 5 | TR-003, TR-004, TR-006, TR-007, TR-011 |
| TC-008 | Backward compatibility for `stream-json` and Issue `#180` and `# AUTHORED` gates | Phase 1 through Phase 4 | TR-001, TR-008, TR-010 |
| TC-009 | Explicit non-goals exclude Feature `058` portal UI and Feature `060` issues | Phase 1 through Phase 5 | TR-012 |
| TR-001 | `extractJsonFromOutput` Step 0b direct return and `"result"` tests | Phase 1 | `src/plugins/workflow-runtime.test.ts` |
| TR-002 | `validateTestGenerationIntents` polyglot test acceptance tests | Phase 1 | `src/domain/test-generation.test.ts` |
| TR-003 | `gwrk-define-tests/PROMPT.md` contract tests | Phase 1 | `src/plugins/test-generation-contract.test.ts` |
| TR-004 | `validateTestGenerationIntents` phase tag and skip and static import tests | Phase 1 | `src/domain/test-generation.test.ts` |
| TR-005 | `getFormatCommand` and `stageDefineTests` format and lint gate tests | Phase 1 | `src/domain/toolchain.test.ts`, `src/engine/define-orchestrator.test.ts` |
| TR-006 | `parseGapMatrix` `Phase` parsing and phase plus requirement-ID resolution tests | Phase 2 | `src/domain/gap-matrix.test.ts`, `src/utils/gate-gen.test.ts` |
| TR-007 | `stagePlanToTasks` `tasks.json` `testTargets` sync tests | Phase 2 | `src/engine/define-orchestrator.test.ts` |
| TR-008 | `GateGenResult` separate counts and unmapped behavioral row exit-1 tests | Phase 2 | `src/utils/gate-gen.test.ts`, `src/engine/define-orchestrator.test.ts` |
| TR-009 | Pre-CI manifest single push and post-CI SQLite plus `POST /api/runs` tests | Phase 3 | `src/engine/ship-orchestrator.pr-identity.test.ts`, `src/commands/ship.remote.test.ts` |
| TR-010 | Detached worktree and Issue `#180` and target-ref lookup and push tests | Phase 4 | `src/server/sandbox.test.ts`, `src/commands/ship.test.ts`, `src/engine/ship-orchestrator.test.ts` |
| TR-011 | Offline end-to-end pipeline handoff contract test | Phase 5 | `src/engine/pipeline-handoff.test.ts` |
| TR-012 | `ADR-011` boundary and build and lint and ADR citation checks | Phase 1, Phase 2, Phase 5 | `src/architecture.test.ts` |

## Deferred Items

None. Full coverage of `specs/059-closed-loop-stage-contracts/spec.md`. Explicit non-goals stay deferred to Feature `058` and Feature `060`.
