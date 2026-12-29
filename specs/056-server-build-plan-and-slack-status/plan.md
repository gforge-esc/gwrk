# Implementation Plan: 056 Server Build Plan Auto-Sync, Ontology-Aligned Status, and Slack Plan Command

Synchronize the hosted server Build Plan automatically from tracked repository Commitments across trunk pushes, project enrollment, durable harvest, and lazy reads. Expose ontology-aligned status and mobile-bounded `/gwrk plan` views over HTTP and Slack under strict hexagonal boundaries and project isolation. Blocked: none.

> Feature: `056-server-build-plan-and-slack-status`
> Spec: [spec.md](./spec.md)
> Data Model: [data-model.md](./data-model.md)
> Contracts: [plan-sync-and-status.md](./contracts/plan-sync-and-status.md), [slack-status-and-plan.md](./contracts/slack-status-and-plan.md)

## Architecture Overview

```mermaid
flowchart LR
  Push["POST /webhook/github (push)"] -->|HMAC + trunk check| Sync["PlanStore.initFromSpecs"]
  Enroll["gwrk project enroll"] -->|verified checkout| Sync
  Harvest["DurableHarvestService"] -->|HarvestExecutionPort| Sync
  Read["GET /api/status, /gwrk status, /gwrk plan"] -->|lazy hydrate if empty| Helper["src/server/plan-sync.ts"]
  Helper --> Store["Project-scoped PlanStore + PlanSolver + DriftDetector"]
  Sync --> Store
  Store --> HttpStatus["src/server/routes/status.ts"]
  Store --> SlackCmd["src/server/slack-commands.ts"]
  SlackCmd -->|pure format + clamp + redact| DomainFmt["src/domain/slack-status.ts"]
  SlackCmd -->|RBAC| DomainRbac["src/domain/slack-routing.ts"]
```

## Type Dependency Graph

```mermaid
graph TD
  DomainStatus["src/domain/slack-status.ts"] --> DomainBarrel["src/domain/index.ts"]
  DomainRouting["src/domain/slack-routing.ts"] --> DomainBarrel
  PortsOps["src/ports/operations-port.ts"] --> AppHarvest["src/application/harvest/index.ts"]
  PortsOps --> AdapterHarvest["src/adapters/harvest/index.ts"]
  DomainStatus --> ServerTypes["src/server/types.ts"]
  DomainStatus --> PlanSync["src/server/plan-sync.ts"]
  PlanSync --> StatusRoute["src/server/routes/status.ts"]
  PlanSync --> SlackCommands["src/server/slack-commands.ts"]
  DomainStatus --> SlackCommands
  DomainRouting --> SlackCommands
  DbRuns["src/db/runs.ts"] --> SlackCommands
  ServerTypes --> StatusRoute
  StatusRoute --> ServerIndex["src/server/index.ts"]
  SlackCommands --> SlackApp["src/server/slack.ts"]
  SlackApp --> ServerIndex
  GithubWebhook["src/server/github.ts"] --> ServerIndex
```

## Observed Baseline

| Surface | Current Module | Observed Defect | Planned Change |
|---|---|---|---|
| GitHub webhook | `src/server/github.ts` | Rejects `push` events as `unsupported_event` | Verify HMAC, sync trunk with scoped `gitEnv`, and run `PlanStore.initFromSpecs` |
| Project enroll | `src/commands/project-enroll.ts` | Enrolls repository without hydrating `PlanStore` | Run `PlanStore.initFromSpecs` when verified checkout contains `specs/` |
| Durable harvest | `src/application/harvest/index.ts`, `src/adapters/harvest/index.ts` | Finishes merged harvest without refreshing `PlanStore` | Invoke optional `HarvestExecutionPort.syncPlanFromTrunk` after merged harvest |
| Read hydration | `src/server/routes/status.ts`, `src/server/slack-commands.ts` | Reads empty `PlanStore` without hydrating from `specs/` | Add shared `hydratePlanStoreIfEmpty` helper in `src/server/plan-sync.ts` |
| HTTP status | `src/server/routes/status.ts`, `src/server/types.ts` | Omits plan summary and harvest cursor metadata | Attach project-scoped `plan` summary and `harvestCursor` while preserving legacy fields |
| Slack checkout | `src/server/slack-commands.ts` | Skips checkout resolution for bare `/gwrk status` | Resolve `verifiedCheckoutRoot` non-fatally for bare `status` and `plan` |
| Slack status | `src/server/slack-commands.ts` | Dumps unbounded `SHIPPED` list and lacks Judgment or Signals | Delegate 4-section ontology layout, `< 3000` char cap, and `metadata-only` redaction to `src/domain/slack-status.ts` |
| Slack plan | `src/domain/slack-routing.ts`, `src/server/slack-commands.ts` | Lacks `/gwrk plan` RBAC, handlers, and help entry | Add `plan` RBAC, read and `sync` subcommands, and `/gwrk help` documentation |
| Server wiring | `src/server/index.ts`, `src/server/slack.ts` | Does not pass `sharedDb` to status routes or `sharedDb` and `operationsStore` to Slack | Pass shared database handle and `operationsStore` across HTTP, webhook, and Slack |

## Decision Authority and Sister Spec Alignment

All Decided Architecture Decision Records (`ADR-001` through `ADR-012` and `ADR-014`) remain binding. `ADR-013` (hexagonal-functional target) and `ADR-015` (hosted release automation) remain `Proposed` until human ratification (`AX-004`). No `Proposed` record conflicts with any `Decided` constraint in this feature.

| Sister Spec | Shared Surface | Compatibility Verification |
|---|---|---|
| `018-build-plan-orchestrator` | `PlanStore`, `PlanSolver`, `DriftDetector`, `src/db/plan.ts` | Reused read and `initFromSpecs` primitives only. CLI `gwrk plan` unchanged. |
| `030-dogfood-spine` | `scanReadiness` in `src/engine/readiness-scanner.ts` | Reused as-is for drift comparison and readiness reconciliation. |
| `048-project-identity-slack` | `requiredAccessForSlackCommand`, `evaluateSlackRoute`, `evaluateHttpProjectAccess`, `EnrolledProject` | Additive `plan` RBAC rule. Existing commands, roles, and `metadata-only` policy preserved. |
| `049-durable-dispatch-harvest` | `HarvestExecutionPort`, `OperationsStorePort`, `DurableHarvestService`, `DurableOperationsStatus` | Optional `syncPlanFromTrunk?` port method preserves all existing contracts and recovery invariants. |
| `051-hosted-aws-pilot` | Hosted auth guard and `GET /api/status` | Existing `SystemStatus` fields and HTTP `401`, `403`, `404` denials remain unchanged. |

## Agent-Native CLI Compliance

| Command | Type | Signal Wrapper | Format Support | Error Navigation |
|---|---|---|---|---|
| `gwrk project enroll` | `mutator` | `withSignal("project enroll", ...)` emits `[exit:N \| Xs]` on stderr | Text and `--format json` / `--json` | Preserves `--path` / `--mirror` hints on exit `1` and option usage hints on exit `2` |

## Contract Mapping

| Contract File | Symbols and Methods | Implementing Phase |
|---|---|---|
| `contracts/slack-status-and-plan.md` | `requiredAccessForSlackCommand("plan", subarg)` | Phase 1 |
| `contracts/slack-status-and-plan.md` | `clampMrkdwnLines`, `formatSlackStatusBlocks`, `formatSlackPlanStatusBlocks`, `formatSlackPlanNextBlocks`, `formatSlackPlanWavesBlocks`, `formatSlackPlanCriticalBlocks`, `formatSlackPlanVerifyBlocks`, `formatSlackPlanSyncBlocks` | Phase 1 |
| `contracts/plan-sync-and-status.md` | `HarvestExecutionPort.syncPlanFromTrunk` | Phase 1 (port) and Phase 2 (application + adapter) |
| `contracts/plan-sync-and-status.md` | `hydratePlanStoreIfEmpty`, `syncPlanStoreFromCheckout`, `collectProjectPlanSummary`, `readShortTrunkSha` | Phase 2 |
| `contracts/plan-sync-and-status.md` | `POST /webhook/github` (`push` event), `enrollLocalRepository` auto-hydration | Phase 2 |
| `contracts/plan-sync-and-status.md` | `listOpenPrs`, `GET /api/status` (`SystemStatus.plan`, `SystemStatus.harvestCursor`), `StatusRoutesOptions` | Phase 3 |
| `contracts/slack-status-and-plan.md` | `handleSlashCommand` (`status`, `plan`, `help`), `startSlackApp` (`db`, `operationsStore`) | Phase 4 |

## Phases

### Phase 1: Pure Domain Formatting, Slack Plan RBAC, and Harvest Sync Port

#### Files

- `src/domain/slack-status.ts` (NEW: Pure schemas, `clampMrkdwnLines`, ontology-ordered `/gwrk status` formatter, `/gwrk plan` subcommand formatters, and `metadata-only` redaction with zero `@slack/types`, filesystem, DB, or ambient clock imports)
- `src/domain/slack-routing.ts` (MODIFY: Register `plan` access classification in `requiredAccessForSlackCommand` with `read` for bare and read subcommands, `operate` for `sync`, and fail-closed `maintain` for unknown subargs)
- `src/domain/index.ts` (MODIFY: Export pure Slack status and plan formatting symbols from the domain barrel)
- `src/ports/operations-port.ts` (MODIFY: Add optional `syncPlanFromTrunk` method signature to `HarvestExecutionPort`)
- `src/domain/slack-status.test.ts` (NEW: Verify 4-section ontology ordering, `blocks[0].text.text` prefix, 5-item ready cap, `< 3000` char enforcement on 100+ features, and zero-canary `metadata-only` redaction)
- `src/domain/slack-routing.test.ts` (MODIFY: Verify `requiredAccessForSlackCommand` for bare `plan`, read subcommands, `sync`, and unknown subargs)
- `src/architecture.test.ts` (MODIFY: Verify `src/domain/slack-status.ts` AST purity, domain barrel exports, and `HarvestExecutionPort.syncPlanFromTrunk` port cleanliness)

#### Governance & Skills Contract

- Architecture rules: `.gwrk/architecture.md`, `docs/decisions/ADR-011-hexagonal-and-agent-port.md`, `docs/decisions/ADR-013-desired-architecture.md` (Proposed)
- Decisions: `ADR-005` (TDD gates), `ADR-011` (pure domain and type-only ports)
- Skills: `compile-gate`
- Delivers: `US-004` (formatter), `US-005`, `US-006` (formatters), `US-007` (RBAC), `US-008` (domain/port boundaries); `FR-003` (port), `FR-007` (formatter), `FR-008`, `FR-009` (formatters), `FR-010`, `FR-013` (domain/port purity)

#### Test Strategy

| ID | Type | Target | Assertion |
|---|---|---|---|
| TR-007 | unit | `src/domain/slack-status.test.ts` | Formats 4 ontology-ordered sections with `*System Resources:* CPU ..., MEM ...` prefix, top-5 ready cap, compact lifecycle rollup without `SHIPPED` dump, and every block `< 3000` chars |
| TR-008 | unit | `src/domain/slack-status.test.ts` | Redacts feature IDs, phase titles, PR titles, branches, SHAs, and proposal details under `metadata-only` across status and all plan subcommands |
| TR-009 | unit | `src/domain/slack-status.test.ts` | Formats `status`, `next`, `waves`, `critical`, `verify`, and `sync` Slack blocks strictly under `3000` chars |
| TR-010 | unit | `src/domain/slack-routing.test.ts` | Returns `read` for bare `plan` and read subcommands, `operate` for `sync`, and `maintain` for unknown subargs |
| TR-012 | unit | `src/architecture.test.ts` | Enforces zero forbidden package imports and zero ambient clock or process reads in `src/domain/slack-status.ts` and `src/ports/operations-port.ts` |

#### Done When

```bash
pnpm build
pnpm exec vitest run src/domain/slack-status.test.ts src/domain/slack-routing.test.ts src/architecture.test.ts
```

### Phase 2: Plan Sync Helper, Trunk Push Webhook, Enroll, and Harvest Auto-Sync

#### Files

- `src/server/plan-sync.ts` (NEW: Implement `hydratePlanStoreIfEmpty`, `syncPlanStoreFromCheckout`, `collectProjectPlanSummary`, and `readShortTrunkSha` using `PlanStore`, `PlanSolver`, `scanReadiness`, and `scopedSpecsDirectory`)
- `src/server/github.ts` (MODIFY: Handle HMAC-verified `push` events for enrolled `trunkBranch`, run `syncTrunkForHarvest` with scoped `gitEnv`, hydrate `PlanStore.initFromSpecs`, track async work in `inFlight` and `trackWork`, ignore non-trunk/deleted/unenrolled/unverified/no-specs pushes, and keep `issues` out of `PlanStore`)
- `src/commands/project-enroll.ts` (MODIFY: Hydrate `PlanStore` after `registry.enrollProject` when verified checkout has `specs/`, with injectable `db` for test isolation and unchanged `ADR-004` output)
- `src/application/harvest/index.ts` (MODIFY: Invoke optional `executor.syncPlanFromTrunk` after successful merged harvest stages while swallowing non-fatal sync errors and skipping `closed_unmerged` or `gate_failed`)
- `src/adapters/harvest/index.ts` (MODIFY: Implement `syncPlanFromTrunk` on `createHarvestExecutionAdapter` using `syncTrunkForHarvest` and `PlanStore.initFromSpecs` when `specs/` exists)
- `src/server/github.test.ts` (MODIFY: Verify `FR-001` trunk push sync, ignore paths, HTTP 401 HMAC rejection, `issues` non-write, and two-project `FR-013` isolation)
- `src/commands/project-enroll.test.ts` (NEW: Verify `FR-002` automatic `PlanStore` hydration when `specs/` exists, clean skip without `specs/`, and `--format json` plus `ADR-004` compliance)
- `src/application/harvest/harvest-service.test.ts` (MODIFY: Verify `FR-003` calls `syncPlanFromTrunk` on merged harvest, skips `closed_unmerged` and `gate_failed`, and keeps receipts intact on error)
- `src/adapters/harvest/harvest-execution.test.ts` (NEW: Verify `FR-003` adapter fast-forwards trunk with scoped git env, populates `PlanStore`, and skips cleanly when `specs/` is absent)

#### Governance & Skills Contract

- Architecture rules: `.gwrk/architecture.md`, `docs/decisions/ADR-001-task-tracking.md`, `docs/decisions/ADR-004-agent-native-output.md`, `docs/decisions/ADR-008-command-safety-posture.md`, `docs/decisions/ADR-011-hexagonal-and-agent-port.md`
- Decisions: `ADR-001`, `ADR-002`, `ADR-003`, `ADR-004`, `ADR-008`, `ADR-011`
- Skills: `compile-gate`
- Delivers: `US-001`, `US-002`, `US-008` (webhook isolation and harvest boundary); `FR-001`, `FR-002`, `FR-003`, `FR-004` (shared helper), `FR-013` (application boundary and webhook project isolation)

#### Test Strategy

| ID | Type | Target | Assertion |
|---|---|---|---|
| TR-001 | integration | `src/server/github.test.ts` | HMAC-verified trunk push syncs `PlanStore` with scoped `gitEnv`; non-trunk, deleted, unenrolled, and unverified pushes are ignored; invalid HMAC returns 401; `issues` never writes `PlanStore` |
| TR-002 | integration | `src/commands/project-enroll.test.ts` | `enrollLocalRepository` hydrates `PlanStore` when `specs/` exists, skips cleanly without `specs/`, and preserves `--format json` and `ADR-004` exit codes |
| TR-003 | unit | `src/application/harvest/harvest-service.test.ts` | Calls `syncPlanFromTrunk` on successful merged harvest, skips `closed_unmerged` and `gate_failed`, and preserves receipts if sync throws |
| TR-003 | integration | `src/adapters/harvest/harvest-execution.test.ts` | Fast-forwards verified trunk with scoped git env and hydrates `PlanStore` from `specs/` |
| TR-011 | integration | `src/server/github.test.ts` | Two enrolled projects sharing `001-shared` stay isolated during trunk push sync |

#### Done When

```bash
pnpm build
pnpm exec vitest run src/server/github.test.ts src/commands/project-enroll.test.ts src/application/harvest/harvest-service.test.ts src/adapters/harvest/harvest-execution.test.ts src/architecture.test.ts
```

### Phase 3: Enriched HTTP `/api/status`, Open-PR Query, and Server Wiring

#### Files

- `src/server/types.ts` (MODIFY: Add `PlanLifecycleCounts`, `PlanPhaseSummary`, `PlanStatusInversion`, `PlanStatusSummary`, `HarvestCursorSummary`, and optional `plan` and `harvestCursor` fields on `SystemStatus`)
- `src/db/runs.ts` (MODIFY: Add project-scoped `listOpenPrs(projectId, db?)` returning active unmerged phase PRs for the authorized project scope)
- `src/server/routes/status.ts` (MODIFY: Accept optional `db`, `verifiedCheckoutRoot`, and `getHarvestCursor`; lazily hydrate empty `PlanStore`; populate project-scoped `plan` summary and `harvestCursor` with cycle-safe fallback while preserving legacy fields and `401`/`403`/`404` checks)
- `src/server/index.ts` (MODIFY: Pass `sharedDb` to `statusRoutes` and pass `db: sharedDb` and `operationsStore` to `startSlackApp`)
- `src/server/routes/status.test.ts` (MODIFY: Verify `FR-004` lazy hydration, `FR-005` `plan` and `operations` and `harvestCursor` fields plus legacy compatibility and cycle handling, and `FR-013` two-project isolation)
- `src/server/index.test.ts` (MODIFY: Verify server composition wires shared SQLite database handle and `operationsStore` into status routes and Slack app startup)

#### Governance & Skills Contract

- Architecture rules: `.gwrk/architecture.md`, `docs/decisions/ADR-011-hexagonal-and-agent-port.md`, `docs/decisions/ADR-014-hosted-production-auth.md`
- Decisions: `ADR-002`, `ADR-011`, `ADR-014`
- Skills: `compile-gate`
- Delivers: `US-002` (HTTP lazy read), `US-003`, `US-008` (server wiring and HTTP isolation); `FR-004` (HTTP read), `FR-005`, `FR-013` (server wiring and HTTP project isolation)

#### Test Strategy

| ID | Type | Target | Assertion |
|---|---|---|---|
| TR-004 | integration | `src/server/routes/status.test.ts` | Lazily hydrates empty `PlanStore` on `GET /api/status` when verified checkout has `specs/`, skips when already populated, and degrades cleanly when absent |
| TR-005 | integration | `src/server/routes/status.test.ts` | Returns `plan` (`lifecycleCounts`, `activePhases`, `readyQueue`, `statusInversions`, `pendingProposalCount`, `driftCount`), `operations`, and `harvestCursor` while preserving legacy `SystemStatus` fields and hosted `401`/`403`/`404` denials |
| TR-011 | integration | `src/server/routes/status.test.ts` | Scopes `GET /api/status` `plan`, `operations`, and `harvestCursor` strictly to authorized `projectId` across two projects sharing `001-shared` |
| TR-012 | integration | `src/server/index.test.ts` | Confirms `sharedDb` and `operationsStore` reach `statusRoutes` and `startSlackApp` |

#### Done When

```bash
pnpm build
pnpm exec vitest run src/server/routes/status.test.ts src/server/index.test.ts src/architecture.test.ts
```

### Phase 4: Ontology-Aligned Slack `/gwrk status`, `/gwrk plan`, `/gwrk help`, and Full Gates

#### Files

- `src/server/slack.ts` (MODIFY: Accept optional `db` and `operationsStore` in `startSlackApp` dependencies and inject them into slash command `baseContext`)
- `src/server/slack-commands.ts` (MODIFY: Add optional `db` and `operationsStore` to `CommandContext`; resolve `verifiedCheckoutRoot` non-fatally for bare `status` and `plan`; rebuild bare `/gwrk status` using `collectProjectPlanSummary`, `listOpenPrs`, `operationsStore`, and `formatSlackStatusBlocks`; add `/gwrk plan [status|next|waves|critical|verify|sync]` handler; update `/gwrk help`)
- `src/server/slack-commands.test.ts` (MODIFY: Verify `FR-004` Slack lazy hydration, `FR-006` non-fatal checkout resolution, `FR-007` 4-section ontology status under `3000` chars, `FR-008` zero-canary `metadata-only` redaction across status and all plan subcommands, `FR-009` plan read subcommands plus cycle and empty handling, `FR-011` `plan sync` RBAC and counts, `FR-012` help text, and `FR-013` two-project isolation)
- `src/server/slack.test.ts` (MODIFY: Verify `startSlackApp` forwards `db` and `operationsStore` into slash command execution)

#### Governance & Skills Contract

- Architecture rules: `.gwrk/architecture.md`, `.gwrk/ontology/domain.md`, `docs/decisions/ADR-011-hexagonal-and-agent-port.md`
- Decisions: `ADR-001`, `ADR-005`, `ADR-010`, `ADR-011`, `ADR-014`
- Skills: `compile-gate`
- Delivers: `US-002` (Slack lazy read), `US-004`, `US-005`, `US-006`, `US-007`, `US-008`; `FR-004` (Slack reads), `FR-006`, `FR-007`, `FR-008`, `FR-009`, `FR-011`, `FR-012`, `FR-013`

#### Test Strategy

| ID | Type | Target | Assertion |
|---|---|---|---|
| TR-004 | integration | `src/server/slack-commands.test.ts` | Lazily hydrates empty `PlanStore` on `/gwrk status` and `/gwrk plan` without clobbering populated rows |
| TR-006 | unit | `src/server/slack-commands.test.ts` | Resolves `verifiedCheckoutRoot` on bare `/gwrk status` when valid and does not fail when checkout is missing or unverified |
| TR-007 | integration | `src/server/slack-commands.test.ts` | Renders 4 ontology-ordered sections with legacy `blocks[0].text.text` prefix, top-5 ready cap, no `SHIPPED` dump, and every block `< 3000` chars |
| TR-008 | integration | `src/server/slack-commands.test.ts` | Emits zero canary slugs, phase titles, PR titles, branches, SHAs, or proposal details under `metadata-only` across `/gwrk status` and every `/gwrk plan` subcommand |
| TR-009 | integration | `src/server/slack-commands.test.ts` | Covers `/gwrk plan` default (`status`), `next`, `waves`, `critical`, `verify`, `sync`, invalid subcommand, empty graph, cycles, `< 3000` char cap, viewer denial on `sync`, and `/gwrk help` |
| TR-011 | integration | `src/server/slack-commands.test.ts` | Proves zero cross-project leakage across `/gwrk status` and `/gwrk plan` for two projects sharing `001-shared` |
| TR-012 | integration | `src/architecture.test.ts`, `src/server/slack.test.ts` | Passes `src/architecture.test.ts`, `pnpm build`, `pnpm lint`, and `node dist/cli.js define adr --check` |

#### Done When

```bash
pnpm build
pnpm lint
pnpm exec vitest run src/domain/slack-status.test.ts src/domain/slack-routing.test.ts src/server/github.test.ts src/commands/project-enroll.test.ts src/application/harvest/harvest-service.test.ts src/adapters/harvest/harvest-execution.test.ts src/server/routes/status.test.ts src/server/index.test.ts src/server/slack-commands.test.ts src/server/slack.test.ts src/architecture.test.ts
node dist/cli.js define adr --check
```

## Coverage Matrix

Every User Story (`US-001` through `US-008`), Functional Requirement (`FR-001` through `FR-013`), Technical Constraint (`TC-001` through `TC-008`), and Testing Requirement (`TR-001` through `TR-012`) from `specs/056-server-build-plan-and-slack-status/spec.md` is mapped below. `DM-###`, `SC-###`, and `VR-###` IDs are not defined in `spec.md`, so zero items are unaccounted.

| Item | Summary | Phase | Verification |
|---|---|---|---|
| US-001 | Trunk push webhook auto-syncs server Build Plan | Phase 2 | TR-001, TR-011 |
| US-002 | Automatic Build Plan hydration on enroll, harvest, and lazy read | Phase 2, Phase 3, Phase 4 | TR-002, TR-003, TR-004, TR-011, TR-012 |
| US-003 | Enriched HTTP status payload with plan and durable operations state | Phase 3 | TR-004, TR-005, TR-011 |
| US-004 | Ontology-aligned Slack status without unbounded blocks | Phase 1, Phase 4 | TR-006, TR-007, TR-011 |
| US-005 | Metadata-only privacy redaction across Slack status and plan | Phase 1, Phase 4 | TR-008 |
| US-006 | Slack plan inspection commands for mobile operators | Phase 1, Phase 4 | TR-008, TR-009 |
| US-007 | Slack plan sync command, role permissions, and help text | Phase 1, Phase 4 | TR-008, TR-009, TR-010, TR-011 |
| US-008 | Hexagonal architecture, cross-project isolation, and quality gates | Phase 1, Phase 2, Phase 3, Phase 4 | TR-011, TR-012 |
| FR-001 | GitHub trunk push webhook handler and `PlanStore` auto-sync | Phase 2 | TR-001, TR-011 |
| FR-002 | Automatic `PlanStore` hydration on `gwrk project enroll` | Phase 2 | TR-002 |
| FR-003 | Automatic `PlanStore` sync after successful durable harvest | Phase 1, Phase 2 | TR-003, TR-012 |
| FR-004 | Lazy `PlanStore` hydration on status and plan reads | Phase 2, Phase 3, Phase 4 | TR-004 |
| FR-005 | Enriched `GET /api/status` plan summary and operations state | Phase 3 | TR-005, TR-011 |
| FR-006 | Non-fatal verified checkout resolution for bare Slack `/gwrk status` | Phase 4 | TR-006 |
| FR-007 | Ontology-aligned Slack `/gwrk status` layout and block caps | Phase 1, Phase 4 | TR-007 |
| FR-008 | `metadata-only` notification policy redaction | Phase 1, Phase 4 | TR-008 |
| FR-009 | Slack `/gwrk plan` read subcommands (`status`, `next`, `waves`, `critical`, `verify`) | Phase 1, Phase 4 | TR-008, TR-009 |
| FR-010 | Slack RBAC permissions for `/gwrk plan` | Phase 1 | TR-010 |
| FR-011 | Slack `/gwrk plan sync` handler | Phase 4 | TR-008, TR-009, TR-011 |
| FR-012 | Document `/gwrk plan` in `/gwrk help` | Phase 4 | TR-009 |
| FR-013 | Hexagonal boundaries, server wiring, and cross-project isolation | Phase 1, Phase 2, Phase 3, Phase 4 | TR-011, TR-012 |
| TC-001 | Air-gapped default with local git fixtures and isolated SQLite DBs | Phase 1 through Phase 4 | TR-001 through TR-012 |
| TC-002 | Fail-fast config and fail-closed auth and HMAC denials | Phase 1, Phase 2, Phase 3, Phase 4 | TR-001, TR-005, TR-010 |
| TC-003 | Strict TypeScript, zero `any`, clean `pnpm build` and `pnpm lint` | Phase 1 through Phase 4 | TR-012 |
| TC-004 | Hexagonal boundaries pass `src/architecture.test.ts` | Phase 1 through Phase 4 | TR-012 |
| TC-005 | Project-scoped DB isolation with zero cross-project leakage | Phase 2, Phase 3, Phase 4 | TR-011 |
| TC-006 | Slack blocks `< 3000` chars and `metadata-only` counts-only output | Phase 1, Phase 4 | TR-007, TR-008, TR-009 |
| TC-007 | `issues` never create `PlanStore` Commitments and Agents never ratify Judgments | Phase 2, Phase 4 | TR-001, TR-007 |
| TC-008 | Preserve legacy `SystemStatus` fields and `blocks[0].text.text` prefix | Phase 1, Phase 3, Phase 4 | TR-005, TR-007 |
| TR-001 | `githubWebhookPlugin` trunk push sync and security tests | Phase 2 | `src/server/github.test.ts` |
| TR-002 | `enrollLocalRepository` auto-hydration tests | Phase 2 | `src/commands/project-enroll.test.ts` |
| TR-003 | Durable harvest post-merge plan sync unit and adapter tests | Phase 2 | `src/application/harvest/harvest-service.test.ts`, `src/adapters/harvest/harvest-execution.test.ts` |
| TR-004 | Lazy `PlanStore` hydration on HTTP and Slack reads | Phase 3, Phase 4 | `src/server/routes/status.test.ts`, `src/server/slack-commands.test.ts` |
| TR-005 | Enriched `GET /api/status` plan and operations tests | Phase 3 | `src/server/routes/status.test.ts` |
| TR-006 | Non-fatal checkout resolution on bare `/gwrk status` | Phase 4 | `src/server/slack-commands.test.ts` |
| TR-007 | Ontology-ordered Slack `/gwrk status` and block cap tests | Phase 1, Phase 4 | `src/domain/slack-status.test.ts`, `src/server/slack-commands.test.ts` |
| TR-008 | `metadata-only` redaction canary tests across status and plan | Phase 1, Phase 4 | `src/domain/slack-status.test.ts`, `src/server/slack-commands.test.ts` |
| TR-009 | `/gwrk plan` subcommands, errors, sync, and `/gwrk help` tests | Phase 1, Phase 4 | `src/domain/slack-status.test.ts`, `src/server/slack-commands.test.ts` |
| TR-010 | `requiredAccessForSlackCommand` plan RBAC unit tests | Phase 1 | `src/domain/slack-routing.test.ts` |
| TR-011 | Cross-project isolation across push webhook, HTTP status, and Slack | Phase 2, Phase 3, Phase 4 | `src/server/github.test.ts`, `src/server/routes/status.test.ts`, `src/server/slack-commands.test.ts` |
| TR-012 | Architecture, build, Biome lint, and ADR citation gates | Phase 1, Phase 3, Phase 4 | `src/architecture.test.ts`, `src/server/index.test.ts`, `src/server/slack.test.ts` |

## Deferred Items

None. Full coverage of `specs/056-server-build-plan-and-slack-status/spec.md`.
