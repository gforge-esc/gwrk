# Implementation Plan

Expose ten authenticated hosted HTTP endpoints for Portfolio and Project and Initiative and Run views under `ADR-014` and `ADR-011`. Enforce `metadata-only` redaction on `POST /api/notify`. Ship one outbound HTTPS `RemoteServerClient` with local SQLite fallback across `ShipBridge` and `gwrk plan` and `gwrk ship`. Blocked: none.

> Feature: `057-remote-phone-home-and-plan-api`
> Spec: [spec.md](./spec.md)
> Data Model: [data-model.md](./data-model.md)
> Contracts: [http-plan-api.md](./contracts/http-plan-api.md), [remote-client-and-privacy.md](./contracts/remote-client-and-privacy.md)

## Architecture Overview

```mermaid
flowchart LR
  CLI["Laptop CLI: gwrk plan and gwrk ship"] --> Factory["src/adapters/http/index.ts"]
  Factory --> Client["src/adapters/http/remote-client.ts"]
  CLI --> Bridge["src/server/ship-bridge.ts"]
  Bridge --> Client
  Portal["Portfolio Portal UI 058"] --> Guard["Hosted Auth Guard and CSRF Policy"]
  Client -->|HTTPS, origin-bound, redirect error| Guard
  Guard --> Policy["src/domain/auth-policy.ts"]
  Guard --> Routes["projects, plan, decisions, runs, notify"]
  Routes --> Schemas["src/domain/plan-api.ts"]
  Routes --> Privacy["src/domain/slack-delivery.ts"]
  Routes --> Data["Project-Scoped SQLite and Verified Checkout"]
  CLI -->|No remote URL configured| Local["Local SQLite Fallback"]
```

## Type Dependency Graph

```mermaid
graph TD
  SlackStatus["src/domain/slack-status.ts"] --> PlanApi["src/domain/plan-api.ts"]
  PlanApi --> DomainBarrel["src/domain/index.ts"]
  AuthPolicy["src/domain/auth-policy.ts"] --> DomainBarrel
  SlackDelivery["src/domain/slack-delivery.ts"] --> DomainBarrel
  AuthPort["src/ports/auth-port.ts"] --> RemoteClient["src/adapters/http/remote-client.ts"]
  AuthPolicy --> RemoteClient
  PlanApi --> RemoteClient
  CredAdapter["src/adapters/auth/http-client-credential.ts"] --> HttpFactory["src/adapters/http/index.ts"]
  RemoteClient --> HttpFactory
  PlanApi --> ProjectsRoute["src/server/routes/projects.ts"]
  PlanApi --> PlanRoute["src/server/routes/plan.ts"]
  PlanApi --> DecisionsRoute["src/server/routes/decisions.ts"]
  PlanApi --> RunsRoute["src/server/routes/runs.ts"]
  DbRuns["src/db/runs.ts"] --> RunsRoute
  DbRuns --> ProjectsRoute
  DbRuns --> PlanRoute
  DbGates["src/db/gates.ts"] --> PlanRoute
  PlanSync["src/server/plan-sync.ts"] --> ProjectsRoute
  PlanSync --> PlanRoute
  SlackDelivery --> NotifyRoute["src/server/routes/notify.ts"]
  ProjectsRoute --> ServerIndex["src/server/index.ts"]
  PlanRoute --> ServerIndex
  DecisionsRoute --> ServerIndex
  RunsRoute --> ServerIndex
  NotifyRoute --> ServerIndex
  RemoteClient --> ShipBridge["src/server/ship-bridge.ts"]
  HttpFactory --> PlanCmd["src/commands/plan.ts"]
  HttpFactory --> ShipCmd["src/commands/ship.ts"]
  ShipBridge --> ShipCmd
```

## Observed Baseline

| Surface | Current Module | Observed Gap | Planned Change |
|---|---|---|---|
| Hosted route policy | `src/domain/auth-policy.ts` | Missing ten new routes and method-aware lookup | Register routes and collect all path matches first |
| API contracts | None | No pure Zod schemas for four-level APIs | Add `src/domain/plan-api.ts` and barrel export |
| Notification privacy | `src/server/routes/notify.ts` | Ignores `authorizedProject.notificationPolicy` | Apply `sanitizeNotifyPayloadForPolicy` before Slack build |
| Hosted API routes | `src/server/index.ts` | Lacks projects, plan, decisions, and runs routes | Add four route modules and wire them in server |
| Outbound HTTPS client | `src/commands/status.ts` | No shared origin-bound HTTPS client | Add `src/adapters/http/remote-client.ts` and factory |
| `ShipBridge` | `src/server/ship-bridge.ts` | Posts directly to local Slack only | Route runs and alerts via `RemoteServerClient` |
| CLI commands | `src/commands/plan.ts`, `src/commands/ship.ts` | Local SQLite only and no `plan sync` | Wire remote client with local SQLite fallback |

## Decision Authority and Sister Spec Alignment

All Decided Architecture Decision Records (`ADR-001` through `ADR-012` and `ADR-014`) remain binding. `ADR-013` and `ADR-015` stay `Proposed` until human ratification (`AX-004`). No `Proposed` record conflicts with any `Decided` constraint here.

| Sister Spec | Shared Surface | Compatibility |
|---|---|---|
| `018-build-plan-orchestrator` | `PlanStore`, `PlanSolver`, `DriftDetector`, `src/commands/plan.ts` | Preserves local `gwrk plan` output when unconfigured |
| `029-decision-records` | `parseCorpus`, `buildIndex`, `checkIndex`, `checkCitations` | Reused read-only in `GET /api/decisions` (`AX-004`) |
| `048-project-identity-slack` | `EnrolledProject`, `notificationPolicy`, `evaluateHttpProjectAccess` | Keeps `applyNotificationPolicy` unchanged |
| `051-hosted-aws-pilot` | `HOSTED_ROUTE_TABLE`, `classifyHostedRoute`, `registerHostedAuthGuard` | Additive routes with zero regressions to `051` auth tests |
| `056-server-build-plan-and-slack-status` | `hydratePlanStoreIfEmpty`, `syncPlanStoreFromCheckout`, `listOpenPrs` | Reused directly across new routes |

## Agent-Native CLI Compliance

Every updated command wraps execution in `withSignal` to emit `[exit:N | Xs]` on stderr (`ADR-004`).

| Command | Type | Formats | Error Navigation |
|---|---|---|---|
| `gwrk plan status` | `query` | Text, `--json`, `--format json` | Redacted remote auth hints or local `gwrk plan init` hint |
| `gwrk plan next` | `query` | Text, `--json`, `--format json` | Redacted remote hints or local empty-plan hint |
| `gwrk plan waves` | `query` | Text, `--json`, `--format json` | Redacted remote hints and cycle reporting |
| `gwrk plan critical` | `query` | Text, `--json`, `--format json` | Redacted remote hints and cycle reporting |
| `gwrk plan verify` | `query` | Text, `--json`, `--format json` | Keeps `"No drift"` text when clean plus remote hints |
| `gwrk plan sync` | `mutator` | Text, `--json`, `--format json` | Role hint on `403` and checkout hint on `409` |
| `gwrk ship` | `mutator` | Text, `--format json` | Best-effort redacted stderr warning on remote failure |

## Contract Mapping

| Contract File | Symbols and Methods | Phase |
|---|---|---|
| `contracts/http-plan-api.md` | `HOSTED_ROUTE_TABLE`, method-aware `classifyHostedRoute` | Phase 1 |
| `contracts/http-plan-api.md` | `src/domain/plan-api.ts` schemas via `src/domain/index.ts` | Phase 1 |
| `contracts/remote-client-and-privacy.md` | `sanitizeNotifyPayloadForPolicy` (`src/domain/slack-delivery.ts`) | Phase 1 |
| `contracts/http-plan-api.md` | `projectsRoutes`, `countProposedAdrsFromCheckout` | Phase 2 |
| `contracts/http-plan-api.md` | `planRoutes` (six `/api/plan/*` endpoints) | Phase 2 |
| `contracts/http-plan-api.md` | `decisionsRoutes` (`GET /api/decisions`) | Phase 2 |
| `contracts/http-plan-api.md` | `listProjectRuns`, `getProjectRunById`, `runsRoutes` | Phase 3 |
| `contracts/remote-client-and-privacy.md` | `notifyRoutes` redaction and `src/server/index.ts` wiring | Phase 3 |
| `contracts/remote-client-and-privacy.md` | `RemoteServerClient`, `RemoteClientError`, `resolveRemoteServerConfig`, `ShipBridge` | Phase 4 |
| `contracts/remote-client-and-privacy.md` | `createConfiguredRemoteClient`, `gwrk plan`, `gwrk ship` | Phase 5 |

## Phases

### Phase 1: Hosted Route Policy and Pure Domain Contracts

#### Files

- `src/domain/auth-policy.ts` (MODIFY: Add ten hosted routes and method-aware `classifyHostedRoute` with traversal rejection for FR-001)
- `src/domain/plan-api.ts` (NEW: Pure Zod schemas and types for four-level HTTP APIs for FR-002)
- `src/domain/slack-delivery.ts` (MODIFY: Add pure `sanitizeNotifyPayloadForPolicy` for `metadata-only` redaction for FR-003)
- `src/domain/index.ts` (MODIFY: Re-export `src/domain/plan-api.ts` from the domain barrel for FR-002)
- `src/domain/auth-policy.test.ts` (MODIFY: Add TR-001 route classification and CSRF and traversal tests)
- `src/domain/plan-api.test.ts` (NEW: Add TR-002 schema validation and bounds tests)
- `src/domain/slack-delivery.test.ts` (MODIFY: Add TR-003 `metadata-only` canary redaction tests)
- `src/architecture.test.ts` (MODIFY: Add TR-012 purity assertions for new domain modules)

#### Governance & Skills Contract

| Field | Value |
|---|---|
| Architecture rules | `.gwrk/architecture.md`, `ADR-011`, `ADR-014`, Proposed `ADR-013` |
| Decisions | `ADR-005`, `ADR-011`, `ADR-014` |
| Skills | `compile-gate` |
| Delivers | `US-001`, `US-002` (helper), `FR-001`, `FR-002`, `FR-003`, `FR-012` (purity) |

#### Test Strategy

| ID | Type | Target | Assertion |
|---|---|---|---|
| TR-001 | unit | `src/domain/auth-policy.test.ts` | Classifies ten routes, splits `/api/runs`, enforces CSRF, denies traversal |
| TR-002 | unit | `src/domain/plan-api.test.ts` | Validates four-level schemas, caps `logSnippet` and `limit`, checks barrel export |
| TR-003 | unit | `src/domain/slack-delivery.test.ts` | Strips canary errors, paths, branches, and repo slugs under `metadata-only` |
| TR-012 | unit | `src/architecture.test.ts` | Verifies zero forbidden package or ambient imports in domain files |

#### Done When

```bash
pnpm build
pnpm exec vitest run src/domain/auth-policy.test.ts src/domain/plan-api.test.ts src/domain/slack-delivery.test.ts src/architecture.test.ts
```

### Phase 2: Portfolio, Plan, and Decisions Routes

#### Files

- `src/server/routes/projects.ts` (NEW: Implement `GET /api/projects` with per-project RBAC and portfolio counts for FR-004)
- `src/server/routes/plan.ts` (NEW: Implement six `/api/plan/*` read and sync endpoints with RBAC for FR-005)
- `src/server/routes/decisions.ts` (NEW: Implement read-only `GET /api/decisions` confined to verified checkout for FR-006)
- `src/server/routes/projects.test.ts` (NEW: Add TR-004 portfolio RBAC and degradation tests)
- `src/server/routes/plan.test.ts` (NEW: Add TR-005 feature detail and solver and sync RBAC tests)
- `src/server/routes/decisions.test.ts` (NEW: Add TR-006 ADR filter and citation and read-only tests)

#### Governance & Skills Contract

| Field | Value |
|---|---|
| Architecture rules | `.gwrk/architecture.md`, `.gwrk/ontology/domain.md`, `ADR-009`, `ADR-010`, `ADR-014` |
| Decisions | `ADR-001`, `ADR-002`, `ADR-005`, `ADR-009`, `ADR-010`, `ADR-011`, `ADR-014` |
| Skills | `compile-gate` |
| Delivers | `US-003`, `US-004`, `US-005`, `FR-004`, `FR-005`, `FR-006` |

#### Test Strategy

| ID | Type | Target | Assertion |
|---|---|---|---|
| TR-004 | integration | `src/server/routes/projects.test.ts` | Returns authorized portfolio counts, omits unauthorized projects, rejects unauth with `401` |
| TR-005 | integration | `src/server/routes/plan.test.ts` | Serves filtered features, `# AUTHORED` gates, waves, critical, verify, and sync |
| TR-006 | integration | `src/server/routes/decisions.test.ts` | Filters `all`, `Proposed`, `Decided`, stays read-only, degrades without decisions |

#### Done When

```bash
pnpm build
pnpm exec vitest run src/server/routes/projects.test.ts src/server/routes/plan.test.ts src/server/routes/decisions.test.ts
```

### Phase 3: Runs Routes, Notify Privacy, and Server Wiring

#### Files

- `src/db/runs.ts` (MODIFY: Add project-scoped `listProjectRuns` and `getProjectRunById` helpers for FR-007)
- `src/server/routes/runs.ts` (NEW: Implement `GET /api/runs` and `POST /api/runs` with bounded redacted logs for FR-007)
- `src/server/routes/notify.ts` (MODIFY: Enforce `sanitizeNotifyPayloadForPolicy` before `MessageBuilder` and `notifySlack` for FR-008)
- `src/server/index.ts` (MODIFY: Register projects and plan and decisions and runs routes with auth and slot tracking for FR-008)
- `src/server/routes/runs.test.ts` (NEW: Add TR-007 run ingest and `findOpenPr` and log redaction tests)
- `src/server/routes/notify.test.ts` (MODIFY: Add TR-008 `metadata-only` canary blocking tests on `POST /api/notify`)
- `src/server/auth-route-policy.test.ts` (MODIFY: Add TR-011 end-to-end hosted route and CSRF and isolation tests)

#### Governance & Skills Contract

| Field | Value |
|---|---|
| Architecture rules | `.gwrk/architecture.md`, `ADR-003`, `ADR-014`, Proposed `ADR-015` |
| Decisions | `ADR-003`, `ADR-005`, `ADR-011`, `ADR-014` |
| Skills | `compile-gate` |
| Delivers | `US-002` (route), `US-003` through `US-006` (wiring), `FR-007`, `FR-008`, `FR-012` (hosted policy) |

#### Test Strategy

| ID | Type | Target | Assertion |
|---|---|---|---|
| TR-007 | integration | `src/server/routes/runs.test.ts` | Persists remote runs for `findOpenPr`, caps redacted logs, enforces `403` and `404` |
| TR-008 | integration | `src/server/routes/notify.test.ts` | Blocks canary errors, paths, branches, and repo slugs under `metadata-only` |
| TR-011 | integration | `src/server/auth-route-policy.test.ts` | Verifies hosted wiring, CSRF on `POST`, and zero cross-project leakage |

#### Done When

```bash
pnpm build
pnpm exec vitest run src/server/routes/runs.test.ts src/server/routes/notify.test.ts src/server/auth-route-policy.test.ts
```

### Phase 4: Shared Outbound Client and `ShipBridge` Phone-Home

#### Files

- `src/utils/config.ts` (MODIFY: Add optional `remoteUrl` and `credentialFile` and `credentialOrigin` to `GwrkConfigSchema.server` for FR-009)
- `src/adapters/http/remote-client.ts` (NEW: Implement `RemoteServerClient` and `RemoteClientError` and `resolveRemoteServerConfig` for FR-009 and FR-012)
- `src/server/ship-bridge.ts` (MODIFY: Route runs to `POST /api/runs` and alerts to `POST /api/notify` via `RemoteServerClient` for FR-010)
- `src/adapters/http/remote-client.test.ts` (NEW: Add TR-009 HTTPS and origin binding and redirect and timeout tests)
- `src/server/ship-bridge.test.ts` (NEW: Add TR-010 remote phone-home and error resilience and local fallback tests)

#### Governance & Skills Contract

| Field | Value |
|---|---|
| Architecture rules | `.gwrk/architecture.md`, `ADR-008`, `ADR-011`, `ADR-014` |
| Decisions | `ADR-003`, `ADR-005`, `ADR-008`, `ADR-011`, `ADR-014` |
| Skills | `compile-gate` |
| Delivers | `US-007`, `FR-009`, `FR-010`, `FR-012` (adapter boundary) |

#### Test Strategy

| ID | Type | Target | Assertion |
|---|---|---|---|
| TR-009 | unit | `src/adapters/http/remote-client.test.ts` | Rejects `http://`, origin mismatch, redirects, and timeouts with redacted errors |
| TR-010 | unit | `src/server/ship-bridge.test.ts` | Routes remote runs and alerts without `notifySlack` and warns safely on errors |

#### Done When

```bash
pnpm build
pnpm exec vitest run src/adapters/http/remote-client.test.ts src/server/ship-bridge.test.ts src/architecture.test.ts
```

### Phase 5: CLI Phone-Home Wiring and Full Gates

#### Files

- `src/adapters/http/index.ts` (NEW: Export `createConfiguredRemoteClient` composing config and credential provider and `RemoteServerClient` for FR-009 and FR-011)
- `src/commands/plan.ts` (MODIFY: Add remote options and `sync` subcommand plus remote execution and local SQLite fallback for FR-011)
- `src/commands/ship.ts` (MODIFY: Wire `RemoteServerClient` into `ShipBridge` and best-effort `reportRun` with local fallback for FR-011)
- `src/commands/plan.remote.test.ts` (NEW: Add TR-010 remote `gwrk plan` and fail-fast error and local fallback tests)
- `src/commands/ship.remote.test.ts` (NEW: Add TR-010 remote `gwrk ship` phone-home and local fallback tests)
- `src/architecture.test.ts` (MODIFY: Enforce TR-012 inward-only imports for `src/adapters/http/remote-client.ts`)

#### Governance & Skills Contract

| Field | Value |
|---|---|
| Architecture rules | `.gwrk/architecture.md`, `ADR-004`, `ADR-008`, `ADR-011`, `ADR-014` |
| Decisions | `ADR-003`, `ADR-004`, `ADR-005`, `ADR-008`, `ADR-010`, `ADR-011`, `ADR-014` |
| Skills | `compile-gate` |
| Delivers | `US-008`, `FR-011`, `FR-012` |

#### Test Strategy

| ID | Type | Target | Assertion |
|---|---|---|---|
| TR-010 | integration | `src/commands/plan.remote.test.ts` | Runs `gwrk plan` subcommands remotely with fail-fast hints or locally via SQLite |
| TR-010 | integration | `src/commands/ship.remote.test.ts` | Wires remote `ShipBridge` and best-effort `reportRun` with local fallback |
| TR-012 | unit | `src/architecture.test.ts` | Passes hexagonal purity, build, lint, and ADR citation gates |

#### Done When

```bash
pnpm build
pnpm lint
pnpm exec vitest run src/domain/auth-policy.test.ts src/domain/plan-api.test.ts src/domain/slack-delivery.test.ts src/server/routes/projects.test.ts src/server/routes/plan.test.ts src/server/routes/decisions.test.ts src/server/routes/runs.test.ts src/server/routes/notify.test.ts src/server/auth-route-policy.test.ts src/adapters/http/remote-client.test.ts src/server/ship-bridge.test.ts src/commands/plan.remote.test.ts src/commands/ship.remote.test.ts src/architecture.test.ts
node dist/cli.js define adr --check
```

## Coverage Matrix

Every User Story (`US-001` through `US-008`) and Functional Requirement (`FR-001` through `FR-012`) maps below. Every Technical Constraint (`TC-001` through `TC-008`) and Testing Requirement (`TR-001` through `TR-012`) maps below too. `spec.md` defines no `DM-###` or `SC-###` or `VR-###` IDs. Zero items remain unaccounted.

| Item | Summary | Phase | Verification |
|---|---|---|---|
| US-001 | Hosted route policy and pure domain contracts | Phase 1 | TR-001, TR-002, TR-012 |
| US-002 | Privacy enforcement for `metadata-only` notifications | Phase 1, Phase 3 | TR-003, TR-008, TR-012 |
| US-003 | Level 0 Portfolio overview endpoint | Phase 2, Phase 3 | TR-004, TR-011 |
| US-004 | Level 1 and Level 2 Build Plan endpoints | Phase 2, Phase 3 | TR-005, TR-011 |
| US-005 | Grounded Architecture Decisions endpoint | Phase 2, Phase 3 | TR-006, TR-011 |
| US-006 | Level 3 Runs list, detail, and ingest | Phase 3 | TR-007, TR-011 |
| US-007 | Shared HTTPS `RemoteServerClient` and `ShipBridge` | Phase 4 | TR-009, TR-010, TR-012 |
| US-008 | CLI phone-home wiring and architecture gates | Phase 5 | TR-010, TR-011, TR-012 |
| FR-001 | Extend `HOSTED_ROUTE_TABLE` and `classifyHostedRoute` | Phase 1 | TR-001, TR-011 |
| FR-002 | Pure Zod contracts in `src/domain/plan-api.ts` | Phase 1 | TR-002, TR-012 |
| FR-003 | Pure `metadata-only` notification helper | Phase 1 | TR-003, TR-012 |
| FR-004 | `GET /api/projects` portfolio route | Phase 2 | TR-004, TR-011 |
| FR-005 | `/api/plan/*` read and sync routes | Phase 2 | TR-005, TR-011 |
| FR-006 | `GET /api/decisions` route | Phase 2 | TR-006, TR-011 |
| FR-007 | `GET /api/runs` and `POST /api/runs` routes | Phase 3 | TR-007, TR-011 |
| FR-008 | Server wiring and `POST /api/notify` privacy | Phase 3 | TR-008, TR-011 |
| FR-009 | Shared outbound HTTPS `RemoteServerClient` | Phase 4, Phase 5 | TR-009, TR-012 |
| FR-010 | `ShipBridge` remote server phone-home | Phase 4 | TR-010 |
| FR-011 | CLI phone-home wiring for `plan` and `ship` | Phase 5 | TR-010 |
| FR-012 | Hexagonal boundaries, auth policy, and non-goals | Phase 1, Phase 3, Phase 4, Phase 5 | TR-011, TR-012 |
| TC-001 | Offline air-gapped tests with local fixtures | Phase 1 through Phase 5 | TR-001 through TR-012 |
| TC-002 | Fail-fast config and fail-closed auth denials | Phase 1 through Phase 5 | TR-001, TR-004 through TR-011 |
| TC-003 | Strict TypeScript, clean build and lint | Phase 1 through Phase 5 | TR-012 |
| TC-004 | Hexagonal purity under `src/architecture.test.ts` | Phase 1, Phase 4, Phase 5 | TR-012 |
| TC-005 | Hosted route and CSRF enforcement (`ADR-014`) | Phase 1, Phase 3 | TR-001, TR-011 |
| TC-006 | Outbound HTTPS, origin binding, timeout, redaction | Phase 4 | TR-009 |
| TC-007 | Project isolation and `metadata-only` privacy | Phase 1, Phase 2, Phase 3 | TR-003 through TR-008, TR-011 |
| TC-008 | Zero edits to portal `058`, Slack `058`, issues `059` | Phase 1 through Phase 5 | TR-012 |
| TR-001 | `HOSTED_ROUTE_TABLE` and `classifyHostedRoute` tests | Phase 1 | `src/domain/auth-policy.test.ts` |
| TR-002 | `src/domain/plan-api.ts` schema tests | Phase 1 | `src/domain/plan-api.test.ts` |
| TR-003 | Pure `metadata-only` sanitization tests | Phase 1 | `src/domain/slack-delivery.test.ts` |
| TR-004 | `GET /api/projects` portfolio tests | Phase 2 | `src/server/routes/projects.test.ts` |
| TR-005 | `/api/plan/*` read and sync tests | Phase 2 | `src/server/routes/plan.test.ts` |
| TR-006 | `GET /api/decisions` filter and citation tests | Phase 2 | `src/server/routes/decisions.test.ts` |
| TR-007 | `/api/runs` ingest, log cap, isolation tests | Phase 3 | `src/server/routes/runs.test.ts` |
| TR-008 | `POST /api/notify` privacy tests | Phase 3 | `src/server/routes/notify.test.ts` |
| TR-009 | `RemoteServerClient` transport safety tests | Phase 4 | `src/adapters/http/remote-client.test.ts` |
| TR-010 | `ShipBridge`, `plan`, and `ship` phone-home tests | Phase 4, Phase 5 | `src/server/ship-bridge.test.ts`, `src/commands/plan.remote.test.ts`, `src/commands/ship.remote.test.ts` |
| TR-011 | Hosted server composition and CSRF tests | Phase 3 | `src/server/auth-route-policy.test.ts` |
| TR-012 | Hexagonal, build, lint, and ADR gates | Phase 1, Phase 4, Phase 5 | `src/architecture.test.ts` |

## Deferred Items

None. Full coverage of `specs/057-remote-phone-home-and-plan-api/spec.md`. Explicit non-goals remain deferred to Feature `058` and Feature `059`.
