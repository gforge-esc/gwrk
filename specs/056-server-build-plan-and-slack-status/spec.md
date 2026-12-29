# Feature Specification: 056 Server Build Plan Auto-Sync, Ontology-Aligned Status, and Slack Plan Command

Make the hosted `gwrk` server the single source of truth for the Build Plan and project status with zero laptop polling. Sync `PlanStore` automatically from repository Commitments on trunk pushes, project enrollment, durable harvest, and lazy reads, then expose ontology-aligned status and mobile-bounded `/gwrk plan` views in Slack and HTTP. Blocked: none.

> Feature: `056-server-build-plan-and-slack-status`
> Created: 2026-12-29
> Status: Draft
> Authoritative ontology: [domain.md](../../.gwrk/ontology/domain.md)
> Product operating model: [WHAT_IS_GWRK.md](../../docs/product/WHAT_IS_GWRK.md)
> Architecture decisions: [index.md](../../.gwrk/decisions/index.md)

## 1. Overview

The hosted `gwrk` server at `gwrk.gforge.ai` receives Slack commands and GitHub webhooks, yet `/gwrk status` currently shows only `System Resources` and `Project`. Three gaps cause this failure.

1. `PlanStore` tables (`plan_features`, `plan_phases`, `plan_edges`) stay empty on the server because `POST /webhook/github` ignores trunk `push` events and neither `gwrk project enroll`, durable harvest, nor read paths hydrate from `specs/`.
2. `GET /api/status` (`src/server/routes/status.ts`) and Slack `/gwrk status` (`src/server/slack-commands.ts`) ignore `PlanSolver` primitives (`getReadyQueue()`, `getStatusInversions()`), pending `plan_proposals`, unresolved harvest gate failures, durable harvest cursors, and outbox delivery health. When `PlanStore` is populated, Slack dumps every `SHIPPED` feature into one unbounded block and risks Slack `msg_too_large` rejection.
3. Slack lacks `/gwrk plan`, so an operator on a phone cannot inspect ready work, parallel execution waves, critical path, or plan-to-disk drift without opening a laptop.

```mermaid
flowchart LR
  Push["GitHub trunk push webhook"] -->|HMAC verified| Sync["syncTrunkForHarvest + PlanStore.initFromSpecs"]
  Enroll["gwrk project enroll"] -->|specs/ exists| Sync
  Harvest["Durable harvest completion"] -->|post trunk sync| Sync
  Read["Status or Plan read when empty"] -->|lazy hydrate| Sync
  Sync --> Store["Project-scoped PlanStore + PlanSolver"]
  Store --> HttpStatus["GET /api/status"]
  Store --> SlackStatus["Slack /gwrk status"]
  Store --> SlackPlan["Slack /gwrk plan"]
```

### Domain Ontology Alignment

Every section, status label, and boundary in this feature follows `.gwrk/ontology/domain.md` and the six Operating Model Concepts in `docs/product/WHAT_IS_GWRK.md`.

| Ontology Class | Role in Feature 056 | Boundary Rule |
|---|---|---|
| Initiative | Feature slug (`NNN-kebab-slug`) tracked in `plan_features` with lifecycle `PLANNED`, `SPECIFIED`, `DEFINED`, `IN_PROGRESS`, `SHIPPED`, `CLOSED` | Decomposes into Phases (`1:N`) and is not a Task |
| Commitment | Tracked repository artifact under `specs/` (`spec.md`, `plan.md`, `.gwrk/tasks.json`, `gates/T###-gate.sh`) synced by `PlanStore.initFromSpecs` | Must exist as a tracked file in the repository (`AX-003`) |
| Phase | Ordered execution unit (`phase-NN`) inside an Initiative tracked in `plan_phases` | Forms the scheduling node in `PlanSolver` |
| Task | Atomic work item (`T###`) tracked in `.gwrk/tasks.json` and gated 1:1 by an executable Gate | Non-zero Gate exit blocks `completed` (`AX-001`, `AX-002`) |
| Gate | Executable verification script (`specs/<feature>/gates/<id>-gate.sh`) | `# AUTHORED` gates must never be overwritten (`AX-006`) |
| Judgment | Non-automatable human decision shown in the Judgment section (open phase PRs awaiting merge, pending `plan_proposals`, unresolved gate failures) | Agents never ratify ADRs or merge protected branches (`AX-004`) |
| Agent | Ephemeral executor backend (`agy`, `claude`, `codex`) reported via active and queued dispatches | Dispatched through `AgentPort` and `WorkflowRuntime` (`ADR-006`, `ADR-007`) |
| Signal | Deterministic metric derived from artifacts, ledger runs, harvest cursors, outbox counts, and drift scans | Computable truth, never unverified narrative |
| Methodology | Repeatable intellectual workflow (such as ontology construction) | Distinct from CLI and Slack commands |
| Contract | Formal schema or interface binding HTTP payloads, Slack routing permissions, and port boundaries | Distinct from user-level prose requirements |

Excluded Concepts from `.gwrk/ontology/domain.md` stay excluded. External issue-tracker items (`Ticket`) remain Discovery inputs and never create `PlanStore` Commitments (`ADR-001`). `Sprint`, `SandboxWorktree`, `PromptTemplate`, and `PullRequest` remain outside the core domain classes.

### Architecture Decisions and Target Alignment

This specification preserves all Decided Architecture Decision Records (ADRs) in `.gwrk/decisions/index.md` (`ADR-001` through `ADR-012` and `ADR-014`). `ADR-013` (hexagonal-functional target) and `ADR-015` (hosted release automation) remain `Proposed` until human ratification (`AX-004`).

| Decision | Constraint Applied Here |
|---|---|
| `ADR-001`, `ADR-002`, `ADR-003` | `PlanStore` sync derives from tracked Commitments in `specs/` and run ledger state. Git-tracked `tasks.json` and run manifests remain operational truth. |
| `ADR-004`, `ADR-008` | `gwrk project enroll` keeps `[exit:N | Xs]` on stderr, `--format json`, exit codes `0`, `1`, `2`, and non-interactive bounded execution. |
| `ADR-011`, `ADR-013` | Pure formatting, redaction, and routing policy live in `src/domain/`. Application services in `src/application/` invoke plan synchronization through a port callback rather than importing `src/engine/` or SQLite adapters. |
| `ADR-014` | Hosted `GET /api/status` continues verifying principals and enforcing project-scoped role checks before returning any plan or operations data. |

### Cross-Spec Dependencies

| Spec | Shared Surface | Compatibility Requirement |
|---|---|---|
| `018-build-plan-orchestrator` | `PlanStore`, `PlanSolver`, `DriftDetector`, `src/db/plan.ts` | Reuse existing graph methods without altering CLI `gwrk plan` semantics |
| `030-dogfood-spine` | `scanReadiness` (`src/engine/readiness-scanner.ts`) | Reuse existing readiness levels and status reconciliation rules |
| `048-project-identity-slack` | `requiredAccessForSlackCommand`, `evaluateSlackRoute`, `evaluateHttpProjectAccess`, `ProjectRegistryPort` | Extend Slack RBAC and preserve multi-project isolation and `notificationPolicy` |
| `049-durable-dispatch-harvest` | `DurableHarvestService`, `OperationsStorePort`, `DurableOperationsStatus`, `HarvestCursor` | Read durable harvest and outbox signals without breaking recovery or replay invariants |
| `051-hosted-aws-pilot` | Hosted auth guard and `GET /api/status` authorization | Keep existing `SystemStatus` fields and HTTP `401`/`403`/`404` denials intact |

## 2. User Scenarios and Testing

### US-001 Trunk Push Webhook Auto-Syncs Server Build Plan

Priority is P0. Implements FR-001.

An operator merges or pushes commits containing updated `specs/` Commitments to an enrolled project's `trunkBranch`. The hosted server verifies the GitHub Hash-based Message Authentication Code (HMAC) signature on `POST /webhook/github`, fast-forwards the verified checkout with scoped git credentials, and runs `PlanStore.initFromSpecs(specsDir)` against the server database handle scoped to that project.

Independent test: register `githubWebhookPlugin` with a temporary git remote and verified enrolled checkout. Send signed `push` webhooks for the enrolled trunk branch, a non-trunk branch, an unenrolled repository, and a deleted branch ref, plus an invalid signature. Assert `PlanStore` populates only for valid enrolled trunk pushes and that `issues` events never create `PlanStore` features.

#### Acceptance Scenarios (US-001)

1. Given an enrolled project with a verified checkout and a valid `X-Hub-Signature-256` signature on a `push` event targeting `refs/heads/<trunkBranch>`. When `POST /webhook/github` handles the delivery, then:
   - `pnpm vitest run src/server/github.test.ts -t "FR-001: syncs PlanStore on enrolled trunk push"` exits 0
2. Given a signed `push` event targeting a non-trunk branch, a deleted ref, an unenrolled repository, or an unverified checkout. When `POST /webhook/github` handles the delivery, then:
   - `pnpm vitest run src/server/github.test.ts -t "FR-001: ignores non-trunk or unverified push without writes"` exits 0
3. Given a `push` event with a missing secret or invalid `X-Hub-Signature-256` header. When `POST /webhook/github` handles the delivery, then:
   - `pnpm vitest run src/server/github.test.ts -t "FR-001: rejects unsigned or invalid HMAC push"` exits 0

### US-002 Automatic Build Plan Hydration on Enroll, Harvest, and Lazy Read

Priority is P0. Implements FR-002, FR-003, and FR-004.

When a repository is enrolled with `gwrk project enroll`, when durable harvest finishes syncing a merged pull request to trunk, or when an operator queries status or plan while `PlanStore` is empty, the server hydrates `PlanStore` from `specs/` automatically without manual `gwrk plan init`.

Independent test: run `enrollLocalRepository` against checkouts with and without `specs/`. Run `createDurableHarvestService` through a merged pull request harvest with a stubbed plan-sync port callback. Query `getStatusData` and `/gwrk status` against an empty `PlanStore` with a verified checkout containing `specs/`.

#### Acceptance Scenarios (US-002)

1. Given a git checkout containing `specs/`. When `gwrk project enroll` runs, then:
   - `pnpm vitest run src/commands/project-enroll.test.ts -t "FR-002: hydrates PlanStore during enroll when specs exists"` exits 0
2. Given a merged pull request processed by `DurableHarvestService`. When trunk sync and harvest complete, then:
   - `pnpm vitest run src/application/harvest/harvest-service.test.ts -t "FR-003: syncs PlanStore after successful merged harvest"` exits 0
3. Given an enrolled project with an empty `PlanStore` and a verified checkout containing `specs/`. When `GET /api/status` or Slack `/gwrk status` or `/gwrk plan` runs, then:
   - `pnpm vitest run src/server/routes/status.test.ts -t "FR-004: lazily hydrates empty PlanStore on status read"` exits 0

### US-003 Enriched HTTP Status Payload with Plan and Durable Operations State

Priority is P0. Implements FR-005.

Operators and CLI probes call `GET /api/status` and receive existing server, system, network, dispatch, and sandbox fields alongside an optional `plan` summary from `PlanStore`, `PlanSolver`, and `scanReadiness`, plus durable operations and harvest cursor metadata when `operationsStore` is wired.

Independent test: populate two enrolled projects in SQLite with distinct features, phases, status inversions, pending proposals, disk drift, and durable operations state. Call `GET /api/status` scoped to Project A and assert all existing fields remain intact, `plan` and `operations` reflect only Project A, and Project B records never appear.

#### Acceptance Scenarios (US-003)

1. Given an enrolled project with populated `PlanStore`, pending `plan_proposals`, status inversions, disk drift, and an `operationsStore`. When `GET /api/status` responds, then:
   - `pnpm vitest run src/server/routes/status.test.ts -t "FR-005: returns plan summary and operations state while preserving legacy fields"` exits 0
2. Given two enrolled projects with overlapping feature IDs. When `GET /api/status` is requested for Project A, then:
   - `pnpm vitest run src/server/routes/status.test.ts -t "FR-005: scopes plan summary strictly to authorized projectId"` exits 0

### US-004 Ontology-Aligned Slack Status Without Unbounded Blocks

Priority is P0. Implements FR-006 and FR-007.

An operator runs bare `/gwrk status` in Slack from a phone. `handleSlashCommand` resolves `verifiedCheckoutRoot` without making a missing checkout fatal. The response renders four sections in ontology order: System Resources and Project (preserving the existing `blocks[0].text.text` prefix), Judgment, Initiatives and Phases (compact lifecycle rollup, active phases, top 5 ready phases, status inversions, drift count), and Agent and Signals. Every `mrkdwn` block stays strictly under 3,000 characters even with 100 shipped features.

Independent test: invoke `handleSlashCommand("status", context)` with a populated 60-feature `PlanStore`, open PRs, pending proposals, unresolved gate failures, durable operations state, and a missing-checkout case. Assert exact section order, backward-compatible `blocks[0].text.text` opening, cap of 5 ready phases, no full dump of `SHIPPED` features, and `block.text.text.length < 3000` on every block.

#### Acceptance Scenarios (US-004)

1. Given an enrolled project whose checkout is absent or unverified. When bare `/gwrk status` runs, then:
   - `pnpm vitest run src/server/slack-commands.test.ts -t "FR-006: resolves verifiedCheckoutRoot for bare status without failing on missing checkout"` exits 0
2. Given an enrolled project with shipped features, active phases, ready phases, status inversions, open PRs, pending proposals, unresolved gate failures, and outbox counts. When bare `/gwrk status` runs, then:
   - `pnpm vitest run src/server/slack-commands.test.ts -t "FR-007: renders ontology-ordered status blocks under 3000 chars"` exits 0

### US-005 Metadata-Only Privacy Redaction Across Slack Status and Plan

Priority is P0. Implements FR-008.

When an enrolled project sets `notificationPolicy` to `metadata-only`, running `/gwrk status` or any `/gwrk plan` subcommand emits aggregate counts and operational metrics only. Feature slugs, phase titles, pull request titles, branch names, and proposal details never appear in any Slack block.

Independent test: seed an enrolled project with `notificationPolicy: "metadata-only"` and canary strings in feature IDs, phase titles, PR titles, branch names, and proposal details. Execute `/gwrk status` and every `/gwrk plan` subcommand and assert zero canary substrings in serialized Slack blocks.

#### Acceptance Scenarios (US-005)

1. Given a project with `notificationPolicy: "metadata-only"` and canary names in features, phases, PRs, branches, and proposals. When `/gwrk status` and `/gwrk plan` subcommands run, then:
   - `pnpm vitest run src/server/slack-commands.test.ts -t "FR-008: redacts identifying fields under metadata-only policy"` exits 0

### US-006 Slack Plan Inspection Commands for Mobile Operators

Priority is P0. Implements FR-009.

An operator runs `/gwrk plan` (or `/gwrk plan status`, `next`, `waves`, `critical`, `verify`) in Slack. The server queries the project-scoped `PlanStore` and `PlanSolver`, lazily hydrating from `specs/` when empty, and formats concise mobile blocks strictly under 3,000 characters.

Independent test: run `/gwrk plan`, `/gwrk plan status`, `/gwrk plan next`, `/gwrk plan waves`, `/gwrk plan critical`, `/gwrk plan verify`, and an invalid subcommand against a fixture graph containing dependencies, critical-path SP warnings, status inversions, and disk drift. Verify accurate solver output and strict `< 3000` character block caps.

#### Acceptance Scenarios (US-006)

1. Given a project with multi-wave features, dependencies, missing SP estimates on the critical path, and disk drift. When `/gwrk plan` read subcommands run, then:
   - `pnpm vitest run src/server/slack-commands.test.ts -t "FR-009: handles plan status, next, waves, critical, and verify"` exits 0
2. Given a large plan graph with dozens of phases across waves. When `/gwrk plan` formats Slack blocks, then:
   - `pnpm vitest run src/domain/slack-status.test.ts -t "FR-009: bounds every Slack mrkdwn block under 3000 chars"` exits 0

### US-007 Slack Plan Sync Command, Role Permissions, and Help Text

Priority is P0. Implements FR-010, FR-011, and FR-012.

Viewers can read `/gwrk plan` (`status`, `next`, `waves`, `critical`, `verify`) while `/gwrk plan sync` requires `operate` access (`operator` or `maintainer` role). Running `/gwrk plan sync` re-scans `specs/` in the verified checkout via `PlanStore.initFromSpecs(specsDir)` and reports added, pruned, and reconciled counts. `/gwrk help` documents `/gwrk plan`.

Independent test: verify `requiredAccessForSlackCommand("plan", subarg)` returns `read` for read subcommands and bare `plan`, `operate` for `sync`, and `maintain` for unknown subcommands. Verify viewer denial on `/gwrk plan sync`, operator execution of `/gwrk plan sync` reporting counts, and `/gwrk help` text output.

#### Acceptance Scenarios (US-007)

1. Given `requiredAccessForSlackCommand` inputs for `plan` and each subcommand. When role access levels are evaluated, then:
   - `pnpm vitest run src/domain/slack-routing.test.ts -t "FR-010: classifies plan read and sync access levels"` exits 0
2. Given an operator running `/gwrk plan sync` against an enrolled checkout and a viewer attempting `/gwrk plan sync`. When `handleSlashCommand` runs, then:
   - `pnpm vitest run src/server/slack-commands.test.ts -t "FR-011: enforces operate role and reports sync counts"` exits 0
3. Given a user running `/gwrk help`. When help blocks are rendered, then:
   - `pnpm vitest run src/server/slack-commands.test.ts -t "FR-012: documents /gwrk plan in help text"` exits 0

### US-008 Hexagonal Architecture, Cross-Project Isolation, and Quality Gates

Priority is P0. Implements FR-013.

All new formatting and policy modules respect hexagonal import boundaries (`src/architecture.test.ts`). Server wiring shares the active SQLite database handle and `operationsStore` across webhook, HTTP status, and Slack command handlers. Two enrolled projects sharing identical feature IDs never leak plan or status records across project boundaries. TypeScript build, Biome lint, and ADR citation checks pass with zero errors.

Independent test: run cross-project isolation tests across webhook, HTTP status, and Slack commands with two enrolled projects sharing feature `001-shared`. Run `src/architecture.test.ts`, `pnpm build`, `pnpm lint`, and `node dist/cli.js define adr --check`.

#### Acceptance Scenarios (US-008)

1. Given two enrolled projects sharing identical feature IDs in one SQLite database. When trunk push webhook, `/api/status`, `/gwrk status`, and `/gwrk plan` run for Project A, then:
   - `pnpm vitest run src/server/slack-commands.test.ts src/server/routes/status.test.ts src/server/github.test.ts -t "FR-013: isolates PlanStore data across projects"` exits 0
2. Given all source files and architecture decision records. When architecture, build, lint, and ADR checks run, then:
   - `pnpm vitest run src/architecture.test.ts && pnpm build && pnpm lint && node dist/cli.js define adr --check` exits 0

## 3. Functional Requirements

### FR-001 GitHub Trunk Push Webhook Handler and PlanStore Auto-Sync

Fulfills: US-001.

Extend `POST /webhook/github` in `src/server/github.ts` to handle `X-GitHub-Event: push` deliveries after existing raw-body HMAC signature verification (`X-Hub-Signature-256`) succeeds.

1. Resolve `enrolledProject` from `registry` via `payload.repository?.full_name` (or `projectRoot` when `registry` is not configured). If `registry` is active and no project matches, return HTTP 200 `{ status: "ignored", reason: "unenrolled_repository" }`.
2. Inspect `payload.ref` and `payload.deleted`. Require `payload.deleted !== true` and `payload.ref === "refs/heads/" + targetTrunkBranch` (where `targetTrunkBranch` is `enrolledProject.trunkBranch`, or `"main"` or `"develop"` when unconfigured). Ignore non-trunk pushes with HTTP 200 `{ status: "ignored", reason: "not_trunk_target" }` and branch deletions with HTTP 200 `{ status: "ignored", reason: "branch_deleted" }`.
3. Resolve the verified checkout using `resolveEnrolledCheckout(enrolledProject)` (`verifyEnrolledCheckout` on `mirrorPath` then `localRoot`). When no verified checkout exists, return HTTP 200 `{ status: "ignored", reason: "unverified_checkout" }`.
4. Fast-forward the verified checkout by calling `syncTrunkForHarvest(checkoutPath, targetTrunkBranch, gitEnv?.())` so scoped organization git credentials apply.
5. If `<checkoutPath>/specs` exists, run `new PlanStore(targetProjectId, ledger?.db).initFromSpecs(specsDir)` and return HTTP 200 `{ status: "accepted", projectId: targetProjectId, event: "push", branch: targetTrunkBranch, sync }` where `sync` contains `added`, `skipped`, `phasesInserted`, `pruned`, and `reconciled` counts. When `specs/` does not exist, return HTTP 200 `{ status: "ignored", reason: "no_specs_directory" }`.
6. Track any asynchronous webhook work in `inFlight` and `options.trackWork` so blue/green draining and graceful shutdown wait for completion.
7. Preserve existing `issues` and `pull_request` webhook behavior unchanged. `issues` events remain Discovery inputs and never write to `PlanStore` (`ADR-001`).

#### Error States (FR-001)

| Condition | Response or stderr | Code |
|---|---|---|
| Missing `X-GitHub-Event` header | JSON `{ error: "Missing X-GitHub-Event" }` | HTTP 400 |
| Missing or blank webhook secret or invalid `X-Hub-Signature-256` | JSON HMAC denial with zero git or DB writes | HTTP 401 |
| Push to unenrolled repository | JSON `{ status: "ignored", reason: "unenrolled_repository" }` | HTTP 200 |
| Push to non-trunk branch or deleted branch ref | JSON `{ status: "ignored", reason: "not_trunk_target" }` or `"branch_deleted"` | HTTP 200 |
| Enrolled project checkout fails verification | JSON `{ status: "ignored", reason: "unverified_checkout" }` | HTTP 200 |
| `PlanStore.initFromSpecs` throws unexpected error | Log sanitized error and return structured failure without crashing server | HTTP 500 |

### FR-002 Automatic PlanStore Hydration on `gwrk project enroll`

Fulfills: US-002.

Update `enrollLocalRepository` in `src/commands/project-enroll.ts` so successful enrollment automatically hydrates `PlanStore` when the verified checkout contains a `specs/` directory.

1. After `registry.enrollProject(...)` commits and readiness is evaluated, check whether the verified checkout (`verifyEnrolledCheckout(enrolled, "mirrorPath") ?? verifyEnrolledCheckout(enrolled, "localRoot")`) has a `specs/` directory.
2. When `specs/` exists, run `new PlanStore(enrolled.projectId, db).initFromSpecs(specsDir)` using the active database connection (passing an optional injected `planSync` or `db` handle in tests so tests stay isolated without touching global `~/.gwrk/gwrk.db`).
3. When `specs/` does not exist, complete enrollment cleanly without error.
4. Preserve existing `gwrk project enroll` CLI classification (`mutator`), exit codes (`0`, `1`, `2`), `--format json` / `--json` fields, and `ADR-004` stderr signal `[exit:N | Xs]`.

#### Command Classification (FR-002)

| Command | Type | Side Effects | Format Support |
|---|---|---|---|
| `gwrk project enroll` | `mutator` | Updates project registry, role bindings, and hydrates `PlanStore` from `specs/` when present | Text and `--format json` / `--json` |

#### Error States (FR-002)

| Condition | Response or stderr | Code |
|---|---|---|
| Checkout path missing or fails git verification | Existing `CommandError` with `--path` / `--mirror` hint | Exit 1 |
| Checkout has no `specs/` directory | Skip `initFromSpecs` cleanly and succeed | Exit 0 |
| `initFromSpecs` fails due to unreadable spec artifact | Report corrective hint without corrupting registry row | Exit 1 |

### FR-003 Automatic PlanStore Sync After Successful Durable Harvest

Fulfills: US-002.

Trigger `PlanStore.initFromSpecs(specsDir)` automatically after a successful durable merged harvest in `src/application/harvest/index.ts` once trunk synchronization has succeeded.

1. Preserve `ADR-011` hexagonal boundaries: `src/application/harvest/index.ts` MUST NOT import `src/engine/plan-store.ts`, `src/db/`, or `node:fs`. Add an optional port method on `HarvestExecutionPort` (`src/ports/operations-port.ts`), such as `syncPlanFromTrunk?(input: { projectRoot: string; projectId: string; trunkBranch: string }): Promise<void> | void`, implemented in `createHarvestExecutionAdapter` (`src/adapters/harvest/index.ts`).
2. In `createHarvestExecutionAdapter`, `syncPlanFromTrunk` fast-forwards the verified checkout with `syncTrunkForHarvest(projectRoot, trunkBranch, resolveEnv(projectRoot))` and runs `new PlanStore(projectId, db).initFromSpecs(specsDir)` when `<projectRoot>/specs` exists.
3. In `createDurableHarvestService`, invoke `executor.syncPlanFromTrunk` once a merged harvest finishes `git_sync` and learning/gate stages succeed (never on `closed_unmerged` or `gate_failed` operations).
4. Catch and swallow or log non-fatal `syncPlanFromTrunk` errors so a plan-sync error never reverts a committed harvest receipt, fails `learning_record`, or blocks `slack_delivery` / `branch_cleanup`.

#### Error States (FR-003)

| Condition | Response or stderr | Code |
|---|---|---|
| Harvest operation is `closed_unmerged` or `gate_failed` | Do not run `syncPlanFromTrunk` | N/A |
| Checkout has no `specs/` directory | `syncPlanFromTrunk` returns cleanly with zero writes | N/A |
| `syncPlanFromTrunk` throws during post-harvest sync | Keep harvest terminal status and receipts intact without rollback | N/A |

### FR-004 Lazy PlanStore Hydration on Status and Plan Reads

Fulfills: US-002.

Add one shared helper (in `src/server/` or `src/adapters/sqlite/` respecting layer rules) that loads `PlanStore` for `(projectId, db)` and calls `store.initFromSpecs(specsDir)` automatically when `store.isEmpty()` is true and a verified checkout containing `specs/` is provided.

1. Invoke lazy hydration in `getStatusData` (`src/server/routes/status.ts`), bare Slack `/gwrk status` (`src/server/slack-commands.ts`), and all Slack `/gwrk plan` read subcommands (`src/server/slack-commands.ts`).
2. Never overwrite an already-populated `PlanStore` during read paths (`initFromSpecs` runs lazily only when `store.isEmpty()` is true).
3. When no verified checkout exists or `<checkout>/specs` is absent, skip lazy hydration cleanly without throwing.

#### Error States (FR-004)

| Condition | Response or stderr | Code |
|---|---|---|
| `PlanStore` already contains features | Skip `initFromSpecs` and read existing DB rows | N/A |
| Verified checkout unavailable or `specs/` absent | Skip hydration cleanly and continue response | N/A |
| `specs/` read or parse error during lazy hydration | Degrade gracefully without failing `/api/status` or `/gwrk status` | N/A |

### FR-005 Enriched `GET /api/status` Plan Summary and Operations State

Fulfills: US-003.

Extend `SystemStatus` (`src/server/types.ts`) and `getStatusData` / `statusRoutes` (`src/server/routes/status.ts`) with an optional `plan` field and durable harvest cursor data while preserving every existing field in `SystemStatus`.

1. Accept optional `db?: Database.Database` (or plan reader dependency) and `verifiedCheckoutRoot?: string` in `StatusRoutesOptions` and `getStatusData`, and wire `sharedDb` from `src/server/index.ts`.
2. When `projectId` is present, lazily hydrate `PlanStore` via FR-004 if empty and a verified checkout has `specs/`.
3. When `PlanStore` is non-empty, compute `plan` scoped strictly to `projectId` using `PlanStore`, `PlanSolver`, and `scanReadiness`:
   - `lifecycleCounts`: `{ SHIPPED, IN_PROGRESS, DEFINED, SPECIFIED, PLANNED, CLOSED, total }`
   - `activePhases`: phases with `status === "IN_PROGRESS"` (`id`, `featureId`, `name`, `spEstimate`)
   - `readyQueue`: ordered ready phases from `PlanSolver.getReadyQueue()` (`id`, `featureId`, `name`, `spEstimate`)
   - `statusInversions`: array from `PlanSolver.getStatusInversions()` (`phaseId`, `blockedBy`)
   - `pendingProposalCount`: count of `store.listProposals()` rows with `status === "PENDING"`
   - `driftCount`: count of plan-to-disk discrepancies comparing `PlanStore` features and phases against `scanReadiness(specsDir)` when a verified checkout with `specs/` exists, or `null` when unavailable.
4. When `operationsStore` is provided and `projectId` is present, attach `operations` (`operationsStore.getOperationsStatus(projectId)`) and attach harvest cursor timestamp fields (`lastPolledAt`, `lastTerminalAt`, `lastPrNumber`, `lastError`) when `operationsStore.getHarvestCursor` is available.
5. Preserve all existing `SystemStatus` fields (`projectId`, `server`, `system`, `network`, `dispatch`, `sandboxes`, `operations`) and all hosted/local authorization checks (`401`, `403`, `404`).

#### Error States (FR-005)

| Condition | Response or stderr | Code |
|---|---|---|
| Missing or invalid hosted principal | Existing `evaluateHttpProjectAccess` JSON denial | HTTP 401 |
| Unauthorized user or insufficient role | Existing `evaluateHttpProjectAccess` JSON denial | HTTP 403 |
| Unknown project selector | Existing `evaluateHttpProjectAccess` JSON denial | HTTP 404 |
| `PlanStore` empty with no checkout or `specs/` | Omit `plan` field and return existing `SystemStatus` fields | HTTP 200 |
| Dependency cycle in `PlanSolver` during status read | Catch cycle error, return empty `readyQueue`, and preserve status response | HTTP 200 |

### FR-006 Non-Fatal Verified Checkout Resolution for Bare Slack `/gwrk status`

Fulfills: US-004.

Update `handleSlashCommand` in `src/server/slack-commands.ts` so bare `/gwrk status` resolves `verifiedCheckoutRoot` via `resolveSlackCheckout(decision.project)` without placing `status` in `checkoutCommands`.

1. When `subcommand === "status"` (with or without `args[0]`), attempt `resolveSlackCheckout(decision.project)` and pass the result as `projectContext.verifiedCheckoutRoot`.
2. Because `status` is not in `checkoutCommands`, when `resolveSlackCheckout` returns `undefined`, `handleSlashCommand` MUST NOT return the fatal `:warning: The project checkout is unavailable.` error. Bare `/gwrk status` proceeds using SQLite, queue, monitor, and operations data.
3. Preserve existing checkout confinement for `/gwrk status <featureId>` (foreign or symlinked feature directories remain inaccessible).

#### Error States (FR-006)

| Condition | Response or stderr | Code |
|---|---|---|
| Enrolled checkout missing or fails repo verification on bare `/gwrk status` | Set `verifiedCheckoutRoot` to `undefined` and return status without disk drift or trunk SHA | Ephemeral OK |
| Enrolled checkout swapped with foreign repo on `/gwrk status <featureId>` | Refuse foreign disk reads and return no disk runs | Ephemeral OK |

### FR-007 Ontology-Aligned Slack `/gwrk status` Layout and Block Caps

Fulfills: US-004.

Rebuild bare `/gwrk status` (when `args[0]` is absent) in `src/server/slack-commands.ts`, delegating pure formatting and length clamping to `src/domain/` (`ADR-011`). Render four sections in ontology order:

| Order | Section | Required Contents |
|---|---|---|
| 1 | System Resources and Project | `blocks[0].text.text` MUST open with `*System Resources:* CPU <cpu>%, MEM <mem>%` for backward test compatibility, followed by project slug, repo slug, and short trunk SHA (7 chars) when `verifiedCheckoutRoot` is available |
| 2 | Judgment | Open phase PRs awaiting merge (from `findOpenPr` or open review-ready runs for `projectId`), pending `plan_proposals` count and top items, and unresolved harvest gate failure count |
| 3 | Initiatives and Phases | Compact lifecycle rollup (`SHIPPED`, `IN_PROGRESS`, `DEFINED`, `SPECIFIED`, `PLANNED`), active `IN_PROGRESS` phases, top 5 ready phases from `PlanSolver.getReadyQueue()`, blockers from `PlanSolver.getStatusInversions()`, and plan-to-disk drift count via `scanReadiness` |
| 4 | Agent and Signals | Active and queued dispatches, queue pause state, last harvest timestamp, last poll timestamp, and pending plus uncertain outbox counts |

1. Wire `db` (or `ledger?.db`) and `operationsStore` into `CommandContext` from `startSlackApp` (`src/server/slack.ts`) and `startServer` (`src/server/index.ts`) so Slack status reads the same database handle and durable operations store as HTTP routes.
2. Never dump unbounded lists of `SHIPPED` features. Show the compact count in the lifecycle rollup instead.
3. Enforce a strict character cap `< 3000` (target cap `<= 2900` characters) on every `section` block `text.text` string, truncating overflow deterministically with an explicit remainder count.
4. Return `response_type: "ephemeral"` as before.

#### Error States (FR-007)

| Condition | Response or stderr | Code |
|---|---|---|
| Plan DB empty and checkout unavailable | Render empty-plan notice inside Initiatives and Phases section | Ephemeral OK |
| `operationsStore` unavailable in unit test context | Omit or show unavailable markers for harvest cursor and outbox counts without throwing | Ephemeral OK |
| Formatted section exceeds 2,900 characters | Deterministically clamp line list and append truncation summary so block stays under 3,000 chars | Ephemeral OK |

### FR-008 `metadata-only` Notification Policy Redaction

Fulfills: US-005.

When `enrolledProject.notificationPolicy === "metadata-only"`, pure formatting functions in `src/domain/` MUST redact identifying repository content from both bare `/gwrk status` and every `/gwrk plan` subcommand.

1. Allowed under `metadata-only`: CPU and memory percentages, project slug, lifecycle status counts, active phase count, ready phase count, status inversion count, pending proposal count, open PR count, unresolved gate failure count, drift count, wave count and per-wave phase counts, critical path length and total SP, dispatch counts, pause state, timestamps, outbox counts, and `sync` counts (`added`, `pruned`, `reconciled`, `phasesInserted`).
2. Forbidden under `metadata-only`: feature IDs, feature names, phase IDs, phase titles, PR numbers or titles or URLs, branch names, commit SHAs, repo slugs if considered sensitive (emit project slug only), and proposal `detail` or `source` strings.

#### Error States (FR-008)

| Condition | Response or stderr | Code |
|---|---|---|
| `notificationPolicy` is `"metadata-only"` on `/gwrk status` or `/gwrk plan` | Emit aggregate counts only with zero identifying names or titles | Ephemeral OK |
| `notificationPolicy` is `"full"` or `undefined` | Emit full mobile-bounded view | Ephemeral OK |

### FR-009 Slack `/gwrk plan` Read Subcommands

Fulfills: US-006.

Add the `plan` slash command handler in `src/server/slack-commands.ts` supporting `/gwrk plan [status|next|waves|critical|verify|sync]`. Bare `/gwrk plan` defaults to `status`.

| Subcommand | Backing Primitives | Output Summary |
|---|---|---|
| `status` (default) | `PlanStore.getPlanStatus()`, `PlanStore.listProposals()`, `scanReadiness` | Compact lifecycle counts, active `IN_PROGRESS` phases, pending proposals count, and drift count |
| `next` | `PlanSolver.getReadyQueue()` | Ordered ready phases (mobile cap with remainder count), SP estimates, or completion / missing-plan hint |
| `waves` | `PlanSolver.getRemainingWaves()` | Remaining parallel execution waves (`Wave 1`, `Wave 2`, ...), phase IDs and SP, cycle error handling |
| `critical` | `PlanSolver.getCriticalPath()` | Critical path phase sequence, total SP, and missing-SP warnings |
| `verify` | `DriftDetector.verify()` and `PlanSolver.getStatusInversions()` | Drift items (`DRIFTED`, `MISSING_FROM_GRAPH`, `MISSING_FROM_SPECS`), status inversions, or clean verdict |

1. For all read subcommands, resolve `verifiedCheckoutRoot` non-fatally (as in FR-006) and run lazy hydration (FR-004) if `PlanStore.isEmpty()`.
2. Every Slack `mrkdwn` block MUST stay strictly under 3,000 characters (`<= 2900` target cap).
3. Respect `notificationPolicy === "metadata-only"` (FR-008) on every subcommand.
4. Return `response_type: "ephemeral"`.

#### Error States (FR-009)

| Condition | Response or stderr | Code |
|---|---|---|
| Unknown `/gwrk plan` subcommand | Ephemeral warning listing `status`, `next`, `waves`, `critical`, `verify`, `sync` | Ephemeral warn |
| `PlanStore` empty after lazy hydration | Ephemeral guidance to run `/gwrk plan sync` or `gwrk plan init` | Ephemeral warn |
| `verify` called without a verified checkout | Ephemeral warning stating verified checkout is required for disk drift verification, while still reporting DB status inversions if graph is non-empty | Ephemeral warn |
| Dependency cycle detected in `waves` or `critical` | Ephemeral warning naming the dependency cycle without unhandled exception | Ephemeral warn |

### FR-010 Slack RBAC Permissions for `/gwrk plan`

Fulfills: US-007.

Register `plan` in `requiredAccessForSlackCommand(subcommand, subarg)` inside `src/domain/slack-routing.ts`.

| Invocation | Required Access Level | Minimum Project Role |
|---|---|---|
| `/gwrk plan` (no subarg) | `read` | `viewer` |
| `/gwrk plan status` | `read` | `viewer` |
| `/gwrk plan next` | `read` | `viewer` |
| `/gwrk plan waves` | `read` | `viewer` |
| `/gwrk plan critical` | `read` | `viewer` |
| `/gwrk plan verify` | `read` | `viewer` |
| `/gwrk plan sync` | `operate` | `operator` |
| `/gwrk plan <unknown>` | `maintain` | `maintainer` (fail-closed default) |

#### Error States (FR-010)

| Condition | Response or stderr | Code |
|---|---|---|
| Viewer runs `/gwrk plan sync` | `INSUFFICIENT_ROLE` ephemeral denial before handler runs | Ephemeral warn |
| Unbound channel or unauthorized Slack user | Existing `UNBOUND_CHANNEL` or `UNAUTHORIZED_USER` denial | Ephemeral warn |

### FR-011 Slack `/gwrk plan sync` Handler

Fulfills: US-007.

Implement `/gwrk plan sync` inside the `plan` handler in `src/server/slack-commands.ts`.

1. Require `verifiedCheckoutRoot` resolved by `handleSlashCommand` and verify `<verifiedCheckoutRoot>/specs` exists inside the checkout boundary (`scopedSpecsDirectory`).
2. Run `new PlanStore(projectId, context.db).initFromSpecs(specsDir)` scoped strictly to `projectId`.
3. Return an ephemeral summary reporting `added`, `pruned`, `reconciled`, and `phasesInserted` counts (and concise lists of added, pruned, and reconciled items when `notificationPolicy !== "metadata-only"`, strictly clamped under 3,000 characters).

#### Error States (FR-011)

| Condition | Response or stderr | Code |
|---|---|---|
| Verified checkout unavailable | Ephemeral warning `:warning: The project checkout is unavailable.` with zero DB writes | Ephemeral warn |
| Checkout has no `specs/` directory | Ephemeral warning stating no `specs/` directory exists in the enrolled checkout | Ephemeral warn |
| `initFromSpecs` throws | Ephemeral `:warning: Error: <message>` without leaking other projects | Ephemeral warn |

### FR-012 Document `/gwrk plan` in `/gwrk help`

Fulfills: US-007.

Update the `/gwrk help` response in `src/server/slack-commands.ts` to list `/gwrk plan [status|next|waves|critical|verify|sync]` with a concise description under the Observe section.

### FR-013 Hexagonal Boundaries, Server Wiring, and Cross-Project Isolation

Fulfills: US-008.

1. Place pure status and plan summary formatting, block-length clamping, and `metadata-only` redaction in `src/domain/` with zero filesystem, SQLite, Fastify, or ambient clock imports (`ADR-011`, `ADR-013`).
2. Keep `src/application/harvest/index.ts` free of direct `src/engine/` or SQLite imports by dispatching post-harvest plan sync through `HarvestExecutionPort`.
3. Wire the server's shared SQLite handle (`sharedDb`) and `operationsStore` from `src/server/index.ts` into `statusRoutes`, `githubWebhookPlugin`, and `startSlackApp` (`src/server/slack.ts`) so all three surfaces read and write one consistent database instance.
4. Scope every `PlanStore`, `listProposals`, `findOpenPr`, `getOperationsStatus`, and `getHarvestCursor` query strictly to the authorized `projectId`. Two enrolled projects sharing identical feature slugs MUST never observe each other's features, phases, proposals, PRs, or operations metrics.
5. Keep `src/architecture.test.ts`, `pnpm build`, `pnpm lint` (Biome zero errors), and `node dist/cli.js define adr --check` passing.

## 4. Technical Constraints

| ID | Constraint | Requirement |
|---|---|---|
| TC-001 | Air-gapped default | Deterministic tests use local git repositories and isolated SQLite databases with zero runtime CDN fetches or telemetry |
| TC-002 | Fail-fast config | Missing webhook secret, invalid HMAC signature, or unauthorized principal fails closed with zero DB writes |
| TC-003 | TypeScript only | Strict ESM ES2022 TypeScript, zero `any` introductions, clean `pnpm build`, and zero Biome errors under `pnpm lint` |
| TC-004 | Hexagonal boundaries | `src/domain/` and `src/application/` pass `src/architecture.test.ts` with zero adapter or engine boundary violations (`ADR-011`, `ADR-013`) |
| TC-005 | Project-scoped DB isolation | Every SQLite read and write scopes strictly to `projectId` with zero cross-project data leakage |
| TC-006 | Slack mobile and privacy bounds | Every Slack `mrkdwn` section block stays strictly under 3,000 characters and `metadata-only` emits counts only |
| TC-007 | Ontology and Commitment authority | External issue-tracker items (`Ticket`) never create `PlanStore` Commitments (`ADR-001`, `.gwrk/ontology/domain.md`) and Agents never ratify Judgments (`AX-004`) |
| TC-008 | Backward compatibility | Preserve all existing `SystemStatus` fields on `GET /api/status` and keep `blocks[0].text.text` opening with `*System Resources:* CPU ...%, MEM ...%` on Slack `/gwrk status` |

## 5. Testing Requirements

Every new behavior MUST follow observed RED tests before GREEN implementation (`ADR-005`, `ADR-013`). All tests run offline against temporary git fixtures and isolated SQLite databases.

| TR ID | Target File and Module | Behavioral Assertions |
|---|---|---|
| TR-001 | `src/server/github.test.ts` (`githubWebhookPlugin`) | Accepts HMAC-verified `push` targeting enrolled `trunkBranch`, calls `syncTrunkForHarvest` with scoped `gitEnv`, populates `PlanStore` via `initFromSpecs`, ignores non-trunk / deleted / unenrolled / unverified pushes, rejects invalid HMAC with HTTP 401, and keeps `issues` events out of `PlanStore` |
| TR-002 | `src/commands/project-enroll.test.ts` (`enrollLocalRepository`) | Automatically runs `PlanStore.initFromSpecs` during `gwrk project enroll` when `specs/` exists, skips cleanly when `specs/` is absent, and preserves `--format json` and `ADR-004` signal behavior |
| TR-003 | `src/application/harvest/harvest-service.test.ts` and `src/adapters/harvest/harvest-execution.test.ts` (`createDurableHarvestService`, `createHarvestExecutionAdapter`) | Invokes `syncPlanFromTrunk` after successful merged durable harvest, skips on `closed_unmerged` and `gate_failed`, and preserves harvest receipts when `syncPlanFromTrunk` throws |
| TR-004 | `src/server/routes/status.test.ts` and `src/server/slack-commands.test.ts` (lazy hydration helper) | Lazily runs `PlanStore.initFromSpecs` when `PlanStore.isEmpty()` on `/api/status`, `/gwrk status`, and `/gwrk plan`, skips when already populated, and degrades cleanly when checkout or `specs/` is absent |
| TR-005 | `src/server/routes/status.test.ts` (`statusRoutes`, `getStatusData`) | Returns enriched `plan` (`lifecycleCounts`, `activePhases`, `readyQueue`, `statusInversions`, `pendingProposalCount`, `driftCount`) and `operations` plus harvest cursor metadata while preserving all existing `SystemStatus` fields |
| TR-006 | `src/server/slack-commands.test.ts` (`handleSlashCommand`) | Resolves `verifiedCheckoutRoot` on bare `/gwrk status` when checkout is valid and does not fail fatally when checkout is missing or unverified |
| TR-007 | `src/server/slack-commands.test.ts` and `src/domain/slack-status.test.ts` (`status` handler, pure formatter) | Renders four ontology-ordered sections (System Resources and Project with backward-compatible `blocks[0].text.text` prefix, Judgment, Initiatives and Phases with top 5 ready phases and no full `SHIPPED` dump, Agent and Signals) with every block `< 3000` characters |
| TR-008 | `src/server/slack-commands.test.ts` and `src/domain/slack-status.test.ts` (`metadata-only` redaction) | Emits counts only and zero canary feature IDs, phase titles, PR titles, branch names, or proposal details across `/gwrk status` and every `/gwrk plan` subcommand when `notificationPolicy === "metadata-only"` |
| TR-009 | `src/server/slack-commands.test.ts` (`plan` handler, `help`) | Covers `/gwrk plan` default (`status`), `next`, `waves`, `critical`, `verify`, `sync`, unknown subcommand errors, empty graph guidance, cycle error handling, `< 3000` char block cap, and `/gwrk help` documentation |
| TR-010 | `src/domain/slack-routing.test.ts` (`requiredAccessForSlackCommand`) | Asserts `read` for bare `plan` and `status`/`next`/`waves`/`critical`/`verify`, `operate` for `sync`, and fail-closed `maintain` for unknown `plan` subarguments |
| TR-011 | `src/server/github.test.ts`, `src/server/routes/status.test.ts`, `src/server/slack-commands.test.ts` (cross-project isolation) | Uses two enrolled projects sharing feature `001-shared` in one SQLite DB and proves zero cross-project leakage across trunk push sync, `/api/status`, `/gwrk status`, and `/gwrk plan` |
| TR-012 | `src/architecture.test.ts` plus build, lint, and ADR gates | Verifies `ADR-011` hexagonal boundaries, `pnpm build`, `pnpm lint` (Biome zero errors), and `node dist/cli.js define adr --check` |

## 6. Coverage Matrix

| User Story | Functional Requirements | Tested by TR |
|---|---|---|
| US-001 | FR-001 | TR-001, TR-011 |
| US-002 | FR-002, FR-003, FR-004 | TR-002, TR-003, TR-004, TR-011, TR-012 |
| US-003 | FR-005 | TR-004, TR-005, TR-011 |
| US-004 | FR-006, FR-007 | TR-006, TR-007, TR-011 |
| US-005 | FR-008 | TR-008 |
| US-006 | FR-009 | TR-008, TR-009 |
| US-007 | FR-010, FR-011, FR-012 | TR-008, TR-009, TR-010, TR-011 |
| US-008 | FR-013 | TR-011, TR-012 |
