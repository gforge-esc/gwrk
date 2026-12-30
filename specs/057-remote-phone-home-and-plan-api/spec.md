# Feature Specification: 057 Remote Phone-Home and Plan API

Expose authenticated HTTP APIs for the four-level Portfolio, Project, Initiative, and Run hierarchy so the upcoming Portfolio Portal UI (`058`) and remote laptop CLIs share one hosted source of truth on `gwrk.gforge.ai`. Enforce `metadata-only` privacy redaction on `POST /api/notify` and `ShipBridge`, and ship a shared HTTPS `RemoteServerClient` with local SQLite fallback for `gwrk plan` and `gwrk ship`. Blocked: none.

> Feature: `057-remote-phone-home-and-plan-api`
> Created: 2026-12-29
> Status: Draft
> Authoritative ontology: [domain.md](../../.gwrk/ontology/domain.md)
> Architecture decisions: [index.md](../../.gwrk/decisions/index.md)

## 1. Overview

Remote laptops and the upcoming Portfolio Portal (`058`) currently lack authenticated HTTP endpoints for portfolio metrics, build plan inspection, decision records, and run reporting. Three gaps block unified hosted operation.

1. The hosted server exposes `/api/status`, `/api/health`, `/api/dispatch`, and `/api/notify`, yet provides no endpoints for portfolio counts (`/api/projects`), initiative and phase inspection (`/api/plan/*`), decision records (`/api/decisions`), or remote run ingestion (`/api/runs`).
2. `POST /api/notify` in `src/server/routes/notify.ts` constructs and posts Slack messages without applying `authorizedProject.notificationPolicy`, and `ShipBridge` in `src/server/ship-bridge.ts` calls `notifySlack` directly instead of routing through the hosted server API. Private projects such as `daybook` can leak raw error text, branch names, repo slugs, and private artifact paths.
3. Laptop commands (`gwrk plan` and `gwrk ship`) read and write only local SQLite and duplicate ad-hoc HTTP logic instead of sharing one outbound HTTPS client that enforces origin binding, zero credential-bearing redirects, bounded timeouts, and credential redaction.

```mermaid
flowchart LR
  CLI["Laptop CLI: gwrk plan and gwrk ship"] --> Bridge["ShipBridge and RemoteServerClient"]
  Portal["Portfolio Portal UI 058"] --> Guard["Hosted Auth Guard and CSRF Policy"]
  Bridge -->|HTTPS, origin-bound, redirect error| Guard
  Guard --> Routes["Fastify Routes: projects, plan, decisions, runs, notify"]
  Routes --> RBAC["evaluateHttpProjectAccess"]
  RBAC --> Privacy["Notification Policy Redaction"]
  RBAC --> Data["Project-Scoped SQLite and Verified Checkout"]
  CLI -->|No remote URL configured| Local["Local SQLite Fallback"]
```

### Domain Ontology Alignment

Every endpoint payload, query boundary, and invariant follows `.gwrk/ontology/domain.md`.

| Ontology Class | Role in Feature 057 | Boundary Rule |
|---|---|---|
| Initiative | Feature slug (`NNN-kebab-slug`) listed by `/api/plan/features` and inspected via `/api/plan/features/:featureId` | Decomposes into Phases (`1:N`) and requires a tracked `spec.md` (`AX-005`) |
| Phase | Ordered execution node (`phase-NN`) inside an Initiative returned by `/api/plan/*` | Belongs to one Initiative and carries Tasks |
| Task | Atomic work item (`T###`) read from `.gwrk/tasks.json` in Initiative detail | Maps `1:1` to an executable Gate (`AX-001`) |
| Gate | Executable script under `specs/<feature>/gates/<id>-gate.sh` exposed as metadata (`path`, `exists`, `authored`, `latestExitCode`) | Non-zero exit blocks `completed` (`AX-002`) and `# AUTHORED` gates stay protected (`AX-006`) |
| Commitment | Tracked repository artifact (`spec.md`, `plan.md`, `.gwrk/tasks.json`, `contracts/`, `gates/`, `docs/decisions/`) | Must exist as a tracked path inside the verified checkout (`AX-003`) |
| Contract | Zod request and response schemas in `src/domain/plan-api.ts` and `HOSTED_ROUTE_TABLE` policy entries | Binds HTTP boundaries without carrying UI formatting |
| Signal | Deterministic counts (`openInitiativeCount`, `driftCount`, `proposedAdrCount`, `activeAgentCount`, `openPrCount`, citation check results, run exit codes) | Derived from repository artifacts, SQLite ledger, or live queue state |
| Judgment | Non-automatable human ratification of Architecture Decision Records (ADRs) and Pull Request (PR) merges | API routes remain read, sync, or run-ingest only and never ratify ADRs or merge branches (`AX-004`) |
| Agent | Ephemeral executor backend (`agy`, `claude`, `codex`) counted in active dispatches and recorded on runs | Replaced worker, never a Judgment owner |
| Methodology | Repeatable intellectual workflow such as ontology construction | Distinct from Command-Line Interface (CLI) commands and HTTP routes |

Excluded Concepts in `.gwrk/ontology/domain.md` remain excluded. External issue-tracker items (`Ticket`) never create Commitments (`ADR-001`). `Sprint`, `SandboxWorktree`, `PromptTemplate`, and `PullRequest` remain outside core domain classes. Open PR records appear strictly as run and judgment signals.

### Architecture Decisions and Target Alignment

This specification preserves every Decided Architecture Decision Record (ADR) in `.gwrk/decisions/index.md` (`ADR-001` through `ADR-012` and `ADR-014`). `ADR-013` (hexagonal-functional target) and `ADR-015` (hosted release automation) remain `Proposed` until human ratification (`AX-004`).

| Decision | Status | Constraint Applied Here |
|---|---|---|
| `ADR-003` | Decided | Agents commit git-native run manifests under `specs/<feature>/.gwrk/runs/`. Remote laptops post run metadata to `POST /api/runs` and never write directly to server SQLite. |
| `ADR-004` | Decided | Updated CLI commands (`gwrk plan` and `gwrk ship`) emit `[exit:N | Xs]` on stderr, preserve exit codes `0`, `1`, `2`, and support `--format json` and `--json`. |
| `ADR-008` | Decided | Remote HTTP calls run non-interactively under bounded `remoteCliTimeoutSeconds` (maximum 10 seconds). |
| `ADR-009`, `ADR-010` | Decided | `GET /api/decisions` reads `.gwrk/decisions/index.md` and `docs/decisions/` directly without introducing a fifth governance carrier. |
| `ADR-011` | Decided | Pure contracts and policy live in `src/domain/`. Outbound HTTP transport lives in `src/adapters/http/remote-client.ts`. Domain and application modules never import adapters, `node:fs`, Fastify, or SQLite. |
| `ADR-013` | Proposed | Recorded target rules align with `ADR-011` and RED-before-GREEN tests without treating `ADR-013` as ratified. |
| `ADR-014` | Decided | Every new hosted route registers in `HOSTED_ROUTE_TABLE` with `google_or_api_key`, browser Cross-Site Request Forgery (CSRF) enforcement on `POST`, fail-closed `404` and `405` denials, per-project Role-Based Access Control (RBAC) via `evaluateHttpProjectAccess`, and outbound `evaluateOutboundCredentialTarget` plus `redactAuthText` checks. |
| `ADR-015` | Proposed | New `POST` routes participate in existing server slot admission and `activity.track` hooks without treating `ADR-015` as ratified. |

### Cross-Spec Dependencies

| Spec | Shared Surface | Compatibility Requirement |
|---|---|---|
| `018-build-plan-orchestrator` | `PlanStore`, `PlanSolver`, `DriftDetector`, `src/commands/plan.ts` | Preserve existing local `gwrk plan` output shapes and solver behavior when no remote server URL is configured |
| `029-decision-records` | `parseCorpus`, `buildIndex`, `checkIndex`, `checkCitations` (`src/engine/adr-*.ts`) | Reuse existing ADR parsing, index check, and citation check primitives read-only |
| `048-project-identity-slack` | `EnrolledProject`, `notificationPolicy`, `evaluateHttpProjectAccess`, `ProjectRegistryPort` | Enforce strict per-project RBAC and `metadata-only` redaction without breaking existing `applyNotificationPolicy` callers in `src/domain/project-registry.ts` |
| `051-hosted-aws-pilot` | `HOSTED_ROUTE_TABLE`, `classifyHostedRoute`, `evaluateOutboundCredentialTarget`, `redactAuthText`, `createHttpClientCredentialProvider`, `registerHostedAuthGuard` | Preserve all existing hosted auth invariants, security policy bounds, and `051` auth test suites |
| `056-server-build-plan-and-slack-status` | `hydratePlanStoreIfEmpty`, `syncPlanStoreFromCheckout`, `collectProjectPlanSummary`, `listOpenPrs` | Reuse shared lazy hydration, plan sync, summary computation, and open PR lookup helpers |

### Explicit Non-Goals

1. Do not edit portal HTML, CSS, or browser JavaScript (`scripts/build-portal.py`, `src/server/routes/portal-html.ts`). Deferred to Feature `058`.
2. Do not edit Slack `/gwrk plan features` or `/gwrk status <feature>` formatting. Deferred to Feature `058`.
3. Do not add GitHub issue Discovery or `/gwrk issues`. Deferred to Feature `059`.

## 2. User Scenarios and Testing

### US-001 Hosted Route Policy and Domain Contracts for Four-Level APIs

Priority is P0. Implements FR-001 and FR-002.

The hosted security policy classifies every new Portfolio, Plan, Decision, and Run endpoint explicitly in `HOSTED_ROUTE_TABLE` with `google_or_api_key`, requires browser CSRF protection on `POST` routes, and fails closed with `404` or `405` on unknown paths, traversal segments, or disallowed methods. Pure Zod schemas in `src/domain/plan-api.ts` define every request and response contract.

Independent test: call `classifyHostedRoute` across all 10 new route method pairs, traversal paths (`..`, `.`), and disallowed HTTP methods (`DELETE`, `PUT`, `POST` on read-only paths). Validate valid and invalid fixtures against every Zod schema exported from `src/domain/plan-api.ts`.

#### Acceptance Scenarios (US-001)

1. Given `HOSTED_ROUTE_TABLE` in `src/domain/auth-policy.ts`. When `classifyHostedRoute` evaluates every new `GET`, `HEAD`, and `POST` route, path traversal segments, and disallowed methods, then:
   - `pnpm vitest run src/domain/auth-policy.test.ts -t "FR-001: classifies portfolio, plan, decisions, and runs routes with fail-closed policy"` exits 0
2. Given valid and invalid request queries, run ingestion payloads, and four-level API responses. When `src/domain/plan-api.ts` Zod schemas parse them, then:
   - `pnpm vitest run src/domain/plan-api.test.ts -t "FR-002: validates four-level API request and response schemas"` exits 0

### US-002 Privacy Enforcement for `metadata-only` Notifications

Priority is P0. Implements FR-003 and FR-008.

When a private enrolled project such as `daybook` sets `notificationPolicy` to `metadata-only`, `POST /api/notify` applies a pure domain redaction helper before building and posting Slack messages. Raw error text, gate output, branch names, repo slugs, and private artifact paths never reach Slack while lifecycle status, aggregate counts, project slug, and safe links remain intact.

Independent test: invoke the pure domain helper in `src/domain/slack-delivery.ts` and `POST /api/notify` with canary error text, branch names, repo slugs, spec paths, and gate results on both `metadata-only` and `full` projects. Assert zero canary strings reach `notifySlack` for `metadata-only` projects.

#### Acceptance Scenarios (US-002)

1. Given canary error text, branch names, repo slugs, gate output, and private spec or plan paths. When the pure notification policy helper runs with `metadata-only` versus `full`, then:
   - `pnpm vitest run src/domain/slack-delivery.test.ts -t "FR-003: strips private error and artifact details under metadata-only policy"` exits 0
2. Given an enrolled project with `notificationPolicy: "metadata-only"` and a `POST /api/notify` request containing raw errors and private paths. When `notifyRoutes` processes the request, then:
   - `pnpm vitest run src/server/routes/notify.test.ts -t "FR-008: enforces metadata-only policy before building Slack message"` exits 0

### US-003 Level 0 Portfolio Overview Endpoint

Priority is P0. Implements FR-004 and FR-008.

An authenticated browser user or remote CLI calls `GET /api/projects` to render the Level 0 Portfolio view. The server returns only projects the verified principal is authorized to read (`viewer` role or higher), with deterministic counts for open Initiatives, total Initiatives, open PRs, proposed ADRs, drift, and active Agents.

Independent test: enroll two projects with distinct role bindings, plans, open PRs, ADR files, and active dispatches. Call `GET /api/projects` as a principal granted access to Project A only, as an unauthenticated caller, and as a principal with zero grants. Assert Project B never appears in Project A's response.

#### Acceptance Scenarios (US-003)

1. Given two enrolled projects where the principal holds `viewer` on Project A only. When `GET /api/projects` runs, then:
   - `pnpm vitest run src/server/routes/projects.test.ts -t "FR-004: returns authorized portfolio summaries with zero cross-project leaks"` exits 0
2. Given an unauthenticated hosted request to `GET /api/projects`. When the hosted auth guard and route execute, then:
   - `pnpm vitest run src/server/routes/projects.test.ts -t "FR-004: rejects unauthenticated hosted portfolio request with 401"` exits 0

### US-004 Level 1 and Level 2 Build Plan Read and Sync Endpoints

Priority is P0. Implements FR-005 and FR-008.

Authorized callers inspect initiatives (`/api/plan/features` with stage and text filtering), drill into a single Initiative (`/api/plan/features/:featureId` with Phases, Tasks, `1:1` Gate metadata, Commitment paths, open PRs, and recent runs), inspect scheduling primitives (`/api/plan/waves`, `/api/plan/critical`, `/api/plan/verify`), and trigger checkout sync (`POST /api/plan/sync` requiring `operate` access and browser CSRF).

Independent test: seed two enrolled projects with specs, tasks, authored gates, dependencies, drift, and runs. Exercise every `/api/plan/*` endpoint for authorized reads, unknown feature `404`, unauthorized project `403`, viewer denial on `POST /api/plan/sync`, and operator sync.

#### Acceptance Scenarios (US-004)

1. Given an enrolled project with multi-stage initiatives, tasks, authored gates, commitments, open PRs, and runs. When `GET /api/plan/features` and `GET /api/plan/features/:featureId` execute, then:
   - `pnpm vitest run src/server/routes/plan.test.ts -t "FR-005: returns filtered features and ontology-aligned initiative detail"` exits 0
2. Given an enrolled project with dependencies, drift, and status inversions. When `GET /api/plan/waves`, `GET /api/plan/critical`, `GET /api/plan/verify`, and `POST /api/plan/sync` execute, then:
   - `pnpm vitest run src/server/routes/plan.test.ts -t "FR-005: serves waves, critical, verify, and operator-gated sync"` exits 0
3. Given an unauthorized project selector or an unknown `:featureId`. When `/api/plan/*` routes execute, then:
   - `pnpm vitest run src/server/routes/plan.test.ts -t "FR-005: enforces 403 cross-project RBAC and 404 unknown feature"` exits 0

### US-005 Grounded Architecture Decisions Endpoint

Priority is P0. Implements FR-006 and FR-008.

Authorized callers query `GET /api/decisions` with optional `?status=all|Proposed|Decided` filtering to inspect `.gwrk/decisions/index.md`, index freshness, and ADR citation check summaries scoped strictly to the authorized project checkout.

Independent test: create a fixture checkout containing `Proposed` and `Decided` ADRs, `.gwrk/decisions/index.md`, and a citing file. Query `GET /api/decisions` with `status=all`, `status=Proposed`, and `status=Decided`, and verify unauthorized project requests return `403`.

#### Acceptance Scenarios (US-005)

1. Given an enrolled project with `Proposed` and `Decided` ADRs and a synchronized index. When `GET /api/decisions` runs with status filters, then:
   - `pnpm vitest run src/server/routes/decisions.test.ts -t "FR-006: returns filtered ADR rows and citation summary"` exits 0
2. Given an unauthorized principal or project without `docs/decisions/`. When `GET /api/decisions` runs, then:
   - `pnpm vitest run src/server/routes/decisions.test.ts -t "FR-006: enforces RBAC and degrades cleanly when decisions are absent"` exits 0

### US-006 Level 3 Run Listing, Bounded Log Detail, and Remote Run Ingestion

Priority is P0. Implements FR-007 and FR-008.

Authorized viewers list runs (`GET /api/runs`) filtered by project and feature and inspect a run (`?runId=`) with a bounded, credential-redacted log snippet. Authorized operators and remote laptops report run lifecycle and PR metadata via `POST /api/runs` into project-scoped SQLite `runs` so Slack merge lookup (`findOpenPr` and `listOpenPrs`) resolves laptop-shipped PRs without direct SQLite access (`ADR-003`).

Independent test: post a remote run containing `prNumber` and `prUrl` via `POST /api/runs`, verify `findOpenPr` and `GET /api/runs` return it for Project A only, verify a viewer gets `403` on `POST /api/runs`, verify `?runId=` belonging to Project B returns `404` for Project A, and verify log snippets are bounded and redacted.

#### Acceptance Scenarios (US-006)

1. Given an authorized operator posting run and PR metadata to `POST /api/runs`. When the run is stored and queried via `GET /api/runs` and `findOpenPr`, then:
   - `pnpm vitest run src/server/routes/runs.test.ts -t "FR-007: ingests remote runs and serves bounded redacted run detail"` exits 0
2. Given a viewer calling `POST /api/runs` or a caller requesting a `runId` owned by another project. When `runsRoutes` evaluates access, then:
   - `pnpm vitest run src/server/routes/runs.test.ts -t "FR-007: enforces operate RBAC on POST and prevents cross-project run access"` exits 0

### US-007 Shared HTTPS RemoteServerClient and ShipBridge Phone-Home

Priority is P0. Implements FR-009 and FR-010.

Laptop commands use one shared `RemoteServerClient` in `src/adapters/http/remote-client.ts` that enforces `evaluateOutboundCredentialTarget` (HTTPS required, exact bound origin match), sets `redirect: "error"`, enforces bounded `remoteCliTimeoutSeconds`, and redacts authorization tokens in thrown errors using `redactAuthText`. When a remote server is configured, `ShipBridge` reports run lifecycle to `POST /api/runs` and sends notifications to `POST /api/notify` instead of calling local Slack webhooks directly.

Independent test: test `RemoteServerClient` against a mocked `fetch` covering HTTPS rejection on `http://`, origin mismatch rejection, redirect rejection (`redirect: "error"`), timeout abort, and bearer token redaction in error strings. Test `ShipBridge` with and without a remote client across `ship:start`, `ship:complete`, `ship:failed`, and `ship:blocked`.

#### Acceptance Scenarios (US-007)

1. Given `RemoteServerClient` configured with a protected credential file and bound HTTPS origin. When invoked against valid HTTPS targets, `http://` URLs, mismatched origins, redirects, timeouts, and failing responses containing bearer tokens, then:
   - `pnpm vitest run src/adapters/http/remote-client.test.ts -t "FR-009: enforces HTTPS origin binding, redirect error, timeout, and error redaction"` exits 0
2. Given `ShipBridge` configured with a `RemoteServerClient` versus unconfigured local mode. When `ShipOrchestrator` emits lifecycle events, then:
   - `pnpm vitest run src/server/ship-bridge.test.ts -t "FR-010: routes remote run reports and notifications through RemoteServerClient"` exits 0

### US-008 CLI Phone-Home Wiring, Local Fallback, and Architecture Gates

Priority is P0. Implements FR-011 and FR-012.

Laptop operators run `gwrk plan` (`status`, `next`, `waves`, `critical`, `verify`, `sync`) and `gwrk ship`. When a remote server URL is configured, commands phone home via `RemoteServerClient` so laptop output and run records match `gwrk.gforge.ai`. When no remote server URL is configured, commands fall back cleanly to local SQLite with existing behavior preserved. All hexagonal architecture, hosted auth policy, build, lint, and ADR checks pass.

Independent test: run `gwrk plan` subcommands and `gwrk ship` wiring tests with a mocked remote server and without a remote server URL. Run `src/architecture.test.ts`, `src/domain/auth-policy.test.ts`, `src/server/auth-route-policy.test.ts`, `pnpm build`, `pnpm lint`, and `node dist/cli.js define adr --check`.

#### Acceptance Scenarios (US-008)

1. Given `gwrk plan` (`status`, `next`, `waves`, `critical`, `verify`, `sync`) and `gwrk ship` with a remote server configured versus unconfigured. When commands execute, then:
   - `pnpm vitest run src/commands/plan.remote.test.ts src/commands/ship.remote.test.ts -t "FR-011: uses RemoteServerClient when configured and falls back to local SQLite"` exits 0
2. Given all new domain, adapter, route, and CLI modules. When hosted route policy, hexagonal architecture, build, lint, and ADR gates execute, then:
   - `pnpm vitest run src/architecture.test.ts src/domain/auth-policy.test.ts src/server/auth-route-policy.test.ts && pnpm build && pnpm lint && node dist/cli.js define adr --check` exits 0

## 3. Functional Requirements

### FR-001 Extend `HOSTED_ROUTE_TABLE` and Method-Aware Route Classification

Fulfills: US-001.

Extend `HOSTED_ROUTE_TABLE` and `classifyHostedRoute` in `src/domain/auth-policy.ts` to register all hosted endpoints introduced by this feature with `authPolicy: "google_or_api_key"`, `publicRoutable: true`, `allowInteractiveRedirect: false`, `noStore: false`, and `corsAllowed: false`.

| Route ID | Path Pattern | Methods | Required Access | Browser CSRF |
|---|---|---|---|---|
| `api_projects` | `/api/projects` | `GET`, `HEAD` | `read` | `false` |
| `api_plan_features` | `/api/plan/features` | `GET`, `HEAD` | `read` | `false` |
| `api_plan_feature_detail` | `/api/plan/features/:featureId` | `GET`, `HEAD` | `read` | `false` |
| `api_plan_waves` | `/api/plan/waves` | `GET`, `HEAD` | `read` | `false` |
| `api_plan_critical` | `/api/plan/critical` | `GET`, `HEAD` | `read` | `false` |
| `api_plan_verify` | `/api/plan/verify` | `GET`, `HEAD` | `read` | `false` |
| `api_plan_sync` | `/api/plan/sync` | `POST` | `operate` | `true` |
| `api_decisions` | `/api/decisions` | `GET`, `HEAD` | `read` | `false` |
| `api_runs_list` | `/api/runs` | `GET`, `HEAD` | `read` | `false` |
| `api_runs_create` | `/api/runs` | `POST` | `operate` | `true` |

1. Update `classifyHostedRoute` to collect all route table entries matching `pathname` before checking `method`. Return `404 ROUTE_NOT_FOUND` when no entry matches `pathname`, return `405 METHOD_NOT_ALLOWED` when entries match `pathname` but none allow `method`, and return the entry matching both `pathname` and `method`. This ensures `GET /api/runs` classifies as `read` with `requiresCsrfForBrowser: false` while `POST /api/runs` classifies as `operate` with `requiresCsrfForBrowser: true`.
2. Reject `.` and `..` path segments (and percent-encoded slash or traversal segments) in `/api/plan/features/:featureId`, returning `404 ROUTE_NOT_FOUND`.
3. Keep `src/domain/auth-policy.ts` pure with zero Node I/O, framework, or ambient clock imports (`ADR-011`).

#### Error States (FR-001)

| Condition | Response or stderr | Code |
|---|---|---|
| Unregistered path under `/api/` | `ROUTE_NOT_FOUND` | HTTP 404 |
| Traversal segment `.` or `..` in `/api/plan/features/:featureId` | `ROUTE_NOT_FOUND` | HTTP 404 |
| Disallowed method (for example `DELETE /api/runs` or `POST /api/projects`) | `METHOD_NOT_ALLOWED` | HTTP 405 |
| Browser `POST` to `/api/plan/sync` or `/api/runs` missing valid Origin or CSRF token | `AUTH_ORIGIN_MISMATCH` or `AUTH_CSRF_INVALID` | HTTP 403 |

### FR-002 Pure Zod Request and Response Contracts in `src/domain/plan-api.ts`

Fulfills: US-001.

Create `src/domain/plan-api.ts` and re-export it from `src/domain/index.ts`. Keep the module pure with Zod and type-only imports (`ADR-011`). Define strict schemas and inferred TypeScript types for:

1. Portfolio (`GET /api/projects`): `PortfolioProjectSummarySchema` (`projectId`, `slug`, `name`, `repoSlug`, `trunkBranch`, `notificationPolicy`, `openInitiativeCount`, `totalInitiativeCount`, `openPrCount`, `proposedAdrCount`, `driftCount`, `activeAgentCount`) and `ProjectsResponseSchema` (`projects`).
2. Features list (`GET /api/plan/features`): `PlanStageFilterSchema` (`open`, `all`, `IN_PROGRESS`, `DEFINED`, `SPECIFIED`, `PLANNED`, `SHIPPED`, `CLOSED`), `PlanFeaturesQuerySchema` (`project`, `projectId`, `stage`, `q`), and `PlanFeaturesResponseSchema` (`projectId`, `features`, `lifecycleCounts`).
3. Initiative detail (`GET /api/plan/features/:featureId`): `GateMetadataSchema` (`path`, `exists`, `authored`, `latestExitCode`), `InitiativeTaskDetailSchema` (`id`, `title`, `status`, `sp`, `gate`), `InitiativePhaseDetailSchema` (`id`, `name`, `status`, `health`, `spEstimate`, `seq`, `tasks`), `CommitmentSummarySchema` (`kind`, `path`, `exists`), and `PlanFeatureDetailResponseSchema` (`projectId`, `feature`, `phases`, `commitments`, `openPrs`, `recentRuns`).
4. Plan solver and sync endpoints: `PlanWavesQuerySchema`, `PlanWavesResponseSchema`, `PlanCriticalResponseSchema`, `PlanVerifyResponseSchema`, `PlanSyncRequestSchema`, and `PlanSyncResponseSchema`.
5. Decisions (`GET /api/decisions`): `DecisionStatusFilterSchema` (`all`, `Proposed`, `Decided`), `DecisionsQuerySchema`, `DecisionRowSchema`, `DecisionIndexCheckSchema`, `DecisionCitationSummarySchema`, and `DecisionsResponseSchema`.
6. Runs (`GET /api/runs` and `POST /api/runs`): `RunsQuerySchema` (`project`, `projectId`, `feature`, `runId`, `limit`), `RunSummarySchema`, `RunDetailSchema` (with `logSnippet` capped at 4,096 characters), `RunsListResponseSchema`, `PostRunRequestSchema`, and `PostRunResponseSchema`.

#### Error States (FR-002)

| Condition | Response or stderr | Code |
|---|---|---|
| Invalid query parameter (such as unknown `stage`, non-integer `runId`, or `limit > 200`) | Zod validation failure mapped to structured error | HTTP 400 |
| Invalid `POST /api/runs` body (missing `featureId` or `command`, invalid `prUrl`, negative counts) | Zod validation failure mapped to structured error | HTTP 400 |

### FR-003 Pure `metadata-only` Notification Policy Helper

Fulfills: US-002.

Add a pure notification sanitization helper in `src/domain/slack-delivery.ts` (exported from `src/domain/index.ts` without colliding with the existing three-argument `applyNotificationPolicy` export in `src/domain/project-registry.ts`, or unifying both while preserving 100% backward compatibility for existing callers and tests).

1. When `notificationPolicy !== "metadata-only"`, return the payload untouched.
2. When `notificationPolicy === "metadata-only"`, produce a sanitized notification representation that strips:
   - raw `error` text and stack traces,
   - raw `gateResults` strings,
   - repository slugs (`repoSlug`), branch names (`branch`), and private artifact file paths (`specPath`, `planPath`),
   - private commit messages, PR titles, and per-repo detail fields inside `pulseReport` and `compressionReport`.
3. Under `metadata-only`, preserve safe operational metadata:
   - event `type` and lifecycle status label,
   - project slug (never full repo slug),
   - aggregate numeric counts (such as `phaseCount`, pulse repo count, compression totals),
   - safe links only when explicitly marked safe and non-leaking (for example, omitting private GitHub repo slugs and branch URLs when `notificationPolicy === "metadata-only"`, preserving only hosted portal origin links if provided).
4. Keep the function pure, deterministic, and free of I/O or ambient globals (`ADR-011`).

#### Error States (FR-003)

| Condition | Response or stderr | Code |
|---|---|---|
| `notificationPolicy` is `"metadata-only"` and payload contains raw error or private paths | Returns sanitized metadata-only payload with zero private substrings | N/A |
| `notificationPolicy` is `"full"` or `undefined` | Preserves original notification payload unchanged | N/A |

### FR-004 `GET /api/projects` Portfolio Route

Fulfills: US-003.

Implement `src/server/routes/projects.ts` exposing `GET /api/projects`.

1. In `hosted` transport, require a verified principal from `resolvePrincipal(request)` and return HTTP 401 `REMOTE_AUTH_REQUIRED` when absent.
2. Filter `registry.listProjects()` by evaluating `evaluateHttpProjectAccess` with `requiredAccess: "read"` for each candidate project. Never include projects where the principal lacks `viewer` or higher role or where the project runner policy disallows the active transport runner kind.
3. For each authorized project, compute counts strictly scoped to `project.projectId`:
   - `openInitiativeCount` and `totalInitiativeCount` from `collectProjectPlanSummary` (open equals `PLANNED + SPECIFIED + DEFINED + IN_PROGRESS`),
   - `openPrCount` from `listOpenPrs(project.projectId, db).length`,
   - `proposedAdrCount` by reading `.gwrk/decisions/index.md` inside the project's verified checkout (`0` when no decisions index exists, `null` when checkout is unavailable),
   - `driftCount` from `collectProjectPlanSummary` (`null` when unavailable),
   - `activeAgentCount` from `queue.getActiveCount(project.projectId)`.
4. Return `{ projects }` validated against `ProjectsResponseSchema`.

#### Error States (FR-004)

| Condition | Response or stderr | Code |
|---|---|---|
| Hosted request without verified principal | `{ ok: false, code: "REMOTE_AUTH_REQUIRED", error }` | HTTP 401 |
| Verified principal has zero authorized projects | `{ projects: [] }` with zero leaked projects | HTTP 200 |
| One project checkout is unavailable or has no `specs/` | Degrade `driftCount` and `proposedAdrCount` cleanly to `null` or `0` without failing other projects | HTTP 200 |

### FR-005 `/api/plan/*` Read and Sync Routes

Fulfills: US-004.

Implement `src/server/routes/plan.ts` exposing six endpoints, each enforcing `evaluateHttpProjectAccess` (`read` for `GET`, `operate` for `POST`) and resolving the project's verified checkout via `verifyEnrolledCheckout`:

1. `GET /api/plan/features`: lazily hydrate `PlanStore` via `hydratePlanStoreIfEmpty` when empty. Filter by `?stage=` (`all` default; `open` excludes `SHIPPED`, `DONE`, `VERIFIED`, `CLOSED`; or exact status match) and `?q=` (case-insensitive substring match on feature `id` or `name`). Return `{ projectId, features, lifecycleCounts }`.
2. `GET /api/plan/features/:featureId`: validate `:featureId` (reject `.`, `..`, path separators). Return HTTP 404 `FEATURE_NOT_FOUND` when the feature does not exist in the authorized project's `PlanStore`. Return Initiative metadata, ordered `phases` enriched with `tasks` from `specs/<featureId>/.gwrk/tasks.json` inside the verified checkout, `1:1` `gate` metadata per task (`path`, `exists`, `authored` true when `# AUTHORED` is present, `latestExitCode` from SQLite `gates` or `runs`, enforcing `AX-001` and `AX-002`), tracked `commitments` (`spec.md`, `plan.md`, `.gwrk/tasks.json`, `contracts/`, `gates/` inside verified checkout, enforcing `AX-003`), `openPrs` filtered to `:featureId`, and `recentRuns` from `listRuns(featureId, projectId, db)`.
3. `GET /api/plan/waves`: lazily hydrate if empty, run `PlanSolver.getRemainingWaves()` (or `getTopologicalWaves()` when `?all=true`), and return `{ projectId, all, waves }`.
4. `GET /api/plan/critical`: lazily hydrate if empty, run `PlanSolver.getCriticalPath()`, and return `{ projectId, path, warnings }`.
5. `GET /api/plan/verify`: lazily hydrate if empty, run `DriftDetector.verify(verifiedCheckoutRoot)` when a verified checkout exists, run `PlanSolver.getStatusInversions()`, and return `{ projectId, results, inversions, driftCount }`.
6. `POST /api/plan/sync`: require `operate` access and a verified checkout with `specs/`, invoke `syncPlanStoreFromCheckout(projectId, verifiedCheckoutRoot, db)`, and return `{ ok: true, projectId, sync }`.

#### Error States (FR-005)

| Condition | Response or stderr | Code |
|---|---|---|
| Missing hosted principal | `REMOTE_AUTH_REQUIRED` | HTTP 401 |
| Unauthorized project or viewer calling `POST /api/plan/sync` | `UNAUTHORIZED_USER`, `INSUFFICIENT_ROLE`, or `RUNNER_NOT_ALLOWED` | HTTP 403 |
| Unknown project selector or unknown `:featureId` | `UNKNOWN_PROJECT` or `FEATURE_NOT_FOUND` | HTTP 404 |
| Invalid query filter (`stage`, `all`) | `INVALID_REQUEST` | HTTP 400 |
| Dependency cycle in `waves` or `critical` | `{ ok: false, code: "PLAN_CYCLE_DETECTED", error }` | HTTP 409 |
| `POST /api/plan/sync` when verified checkout or `specs/` is unavailable | `{ ok: false, code: "CHECKOUT_UNAVAILABLE", error }` | HTTP 409 |

### FR-006 `GET /api/decisions` Route

Fulfills: US-005.

Implement `src/server/routes/decisions.ts` exposing `GET /api/decisions`.

1. Enforce `evaluateHttpProjectAccess` with `requiredAccess: "read"`.
2. Resolve `verifiedCheckoutRoot` via `verifyEnrolledCheckout`. Confine all reads strictly inside `verifiedCheckoutRoot` (`docs/decisions/` and `.gwrk/decisions/index.md`).
3. Parse the ADR corpus via `parseCorpus`, compute index rows via `buildIndex`, verify index freshness via `checkIndex`, and compute citation check summary via `checkCitations` (capped findings list for response safety).
4. Apply `?status=all|Proposed|Decided` filtering (default `all`). Match primary status prefix before `·` so partially superseded `Decided` ADRs match `Decided`.
5. Never mutate ADRs or index files on `GET` (`AX-004`).

#### Error States (FR-006)

| Condition | Response or stderr | Code |
|---|---|---|
| Missing hosted principal | `REMOTE_AUTH_REQUIRED` | HTTP 401 |
| Unauthorized project | `UNAUTHORIZED_USER` or `INSUFFICIENT_ROLE` | HTTP 403 |
| Unknown project selector | `UNKNOWN_PROJECT` | HTTP 404 |
| Invalid `status` query value | `INVALID_REQUEST` | HTTP 400 |
| Checkout unavailable or `docs/decisions/` absent | Return `{ projectId, rows: [], hash: null, indexCheck: { ok: true, divergent: [], message: null }, citationSummary: { ok: true, findingCount: 0, findings: [] } }` | HTTP 200 |

### FR-007 `GET /api/runs` and `POST /api/runs` Routes

Fulfills: US-006.

Implement `src/server/routes/runs.ts` exposing `GET /api/runs` (`read`) and `POST /api/runs` (`operate`).

1. `GET /api/runs` enforces `evaluateHttpProjectAccess` (`requiredAccess: "read"`).
   - Without `runId`: return recent runs strictly scoped to `decision.project.projectId`, optionally filtered by `?feature=`, ordered by `id DESC`, bounded by `?limit=` (default `50`, maximum `200`).
   - With `?runId=<id>`: query strictly within `projectScope(db, decision.project.projectId)`. Return HTTP 404 `RUN_NOT_FOUND` if the run does not exist or belongs to another project. Include `logSnippet`: when `log_file` points to a readable file confined within the verified checkout or project log directory, read the last 4,096 bytes and sanitize through `redactAuthText`; otherwise return `null`.
2. `POST /api/runs` enforces `evaluateHttpProjectAccess` (`requiredAccess: "operate"`) and validates the JSON body with `PostRunRequestSchema`.
   - Always force `project_id = decision.project.projectId` so callers cannot write runs into another project.
   - If `runId` is omitted, insert a new row via `recordRun` (or `startRun` when `status === "running"` and `finishedAt` is omitted) and return HTTP 201 `{ ok: true, runId, projectId }`.
   - If `runId` is provided, verify the existing run belongs to `projectScope(db, decision.project.projectId)` (return HTTP 404 `RUN_NOT_FOUND` otherwise), update via `finishRun`, and return HTTP 200 `{ ok: true, runId, projectId }`.
   - Persisted `prNumber` and `prUrl` values immediately satisfy `findOpenPr` and `listOpenPrs` for Slack merge lookup (`ADR-003`).

#### Error States (FR-007)

| Condition | Response or stderr | Code |
|---|---|---|
| Missing hosted principal | `REMOTE_AUTH_REQUIRED` | HTTP 401 |
| Viewer calling `POST /api/runs` or unauthorized project | `UNAUTHORIZED_USER` or `INSUFFICIENT_ROLE` | HTTP 403 |
| Unknown project or `runId` outside authorized project scope | `UNKNOWN_PROJECT` or `RUN_NOT_FOUND` | HTTP 404 |
| Malformed `PostRunRequestSchema` body or out-of-range `limit` | `INVALID_REQUEST` | HTTP 400 |

### FR-008 Server Route Wiring and `POST /api/notify` Privacy Enforcement

Fulfills: US-002, US-003, US-004, US-005, US-006.

1. Register `projectsRoutes`, `planRoutes`, `decisionsRoutes`, and `runsRoutes` in `src/server/index.ts`, wiring `routeAuthOptions`, `sharedDb`, `queue`, and `trackWork` (when running under blue/green slot mode).
2. Update `POST /api/notify` in `src/server/routes/notify.ts` so after `evaluateHttpProjectAccess` resolves `authorizedProject`, it runs the FR-003 notification policy helper with `authorizedProject.notificationPolicy` BEFORE constructing any `SlackMessage` via `MessageBuilder` and BEFORE calling `notifySlack`.
3. When `authorizedProject.notificationPolicy === "metadata-only"`, also sanitize the `payload` stored in the `notifySlack` event envelope so neither the Slack message blocks, fallback text, nor away-queue payload retain raw `error`, `gateResults`, branch names, repo slugs, or private artifact paths.

#### Error States (FR-008)

| Condition | Response or stderr | Code |
|---|---|---|
| Unauthorized or mismatched project on `POST /api/notify` | Existing `401`, `403`, or `404` denial before any Slack work | HTTP 401/403/404 |
| `authorizedProject.notificationPolicy === "metadata-only"` | Posts redacted metadata-only Slack message with zero private content | HTTP 200 |

### FR-009 Shared Outbound HTTPS `RemoteServerClient`

Fulfills: US-007.

Create `src/adapters/http/remote-client.ts` as the single shared outbound HTTP client for laptop CLI phone-home.

1. Validate every outbound target URL using `evaluateOutboundCredentialTarget` (`src/domain/auth-policy.ts`) and resolve bearer credentials via `HttpClientCredentialPort` (`createHttpClientCredentialProvider`):
   - Reject non-HTTPS target URLs when hosted credentials are bound (`HTTPS_REQUIRED`).
   - Reject any target URL whose origin differs from `boundOrigin` (`ORIGIN_MISMATCH`).
   - Reject malformed profiles (`PROFILE_INVALID`).
2. Issue `fetch` requests with `redirect: "error"` so zero credential-bearing redirects occur (`DEFAULT_HOSTED_SECURITY_POLICY.credentialBearingRedirects === 0`).
3. Enforce a bounded `AbortController` timeout defaulting to `DEFAULT_HOSTED_SECURITY_POLICY.remoteCliTimeoutSeconds * 1000` (clamped within `1..10` seconds per `ADR-008` and `HostedSecurityPolicySchema`).
4. Redact every thrown error message and diagnostic URL through `redactAuthText` and `redactAuthUrl` so `Authorization` headers, `gwrk_v1.*` tokens, JWTs, cookies, and secret query parameters never leak to stderr or logs.
5. Provide typed methods validating JSON responses against `src/domain/plan-api.ts` schemas: `getProjects`, `getPlanFeatures`, `getPlanFeatureDetail`, `getPlanWaves`, `getPlanCritical`, `getPlanVerify`, `syncPlan`, `getDecisions`, `listRuns`, `reportRun`, and `notify`.
6. Provide a shared config resolver (`resolveRemoteServerConfig`) reading explicit CLI flags (`--server-url`, `--credential-file`, `--credential-origin`), environment (`GWRK_SERVER_URL`, `GWRK_CREDENTIAL_FILE`, `GWRK_CREDENTIAL_ORIGIN`), or local/global config (`server.remoteUrl`, `server.credentialFile`, `server.credentialOrigin` added as optional fields to `GwrkConfigSchema.server` in `src/utils/config.ts`). Return `null` when no remote server URL is configured.

#### Error States (FR-009)

| Condition | Response or stderr | Code |
|---|---|---|
| Bound credential used with `http://` URL | Throws `RemoteClientError` with code `HTTPS_REQUIRED` and zero network I/O | N/A |
| Target URL origin differs from `boundOrigin` | Throws `RemoteClientError` with code `ORIGIN_MISMATCH` and zero network I/O | N/A |
| Server returns `3xx` redirect | `fetch` rejects under `redirect: "error"`; throws redacted `RemoteClientError` | N/A |
| Request exceeds bounded timeout | Aborts request and throws redacted `RemoteClientError` (`TIMEOUT`) | N/A |
| HTTP 4xx or 5xx error response or network error containing token text | Throws `RemoteClientError` with `redactAuthText` applied to message and URL | N/A |

### FR-010 `ShipBridge` Remote Server Phone-Home

Fulfills: US-007.

Update `ShipBridge` in `src/server/ship-bridge.ts` to accept an optional `remoteClient?: RemoteServerClient` (or options object containing `remoteClient`, `projectId`, `deviceId`, `hostname`).

1. When `remoteClient` is provided:
   - On `ship:start`: report run start to `remoteClient.reportRun` (`POST /api/runs` with `status: "running"`) and capture the returned remote `runId`.
   - On `ship:complete`: report run completion with `prNumber`, `prUrl`, `status: "completed"`, and telemetry via `remoteClient.reportRun`, and dispatch `review_ready` via `remoteClient.notify` (`POST /api/notify`) instead of calling `notifySlack` directly.
   - On `ship:failed` and `ship:blocked`: report terminal run failure via `remoteClient.reportRun` and dispatch `phase_fail` via `remoteClient.notify` instead of calling `notifySlack` directly.
   - On `define:spec:ready` and `define:plan:ready`: dispatch `define_spec_ready` and `define_plan_ready` via `remoteClient.notify` instead of calling `notifySlack` directly.
2. Catch and warn with `redactAuthText` on remote reporting errors so an unreachable hosted server never crashes or fails an otherwise-successful local `gwrk ship` run (`ADR-003`).
3. When `remoteClient` is absent, preserve existing local `notifySlack` behavior unchanged.

#### Error States (FR-010)

| Condition | Response or stderr | Code |
|---|---|---|
| Remote server unreachable or returns HTTP 5xx during `ShipBridge` event | Logs redacted warning via `warnCli` and keeps `ShipOrchestrator` running without throwing | N/A |
| Remote server returns `401` or `403` during `ShipBridge` event | Logs redacted warning with corrective hint without leaking credentials | N/A |

### FR-011 CLI Phone-Home Wiring for `gwrk plan` and `gwrk ship`

Fulfills: US-008.

1. Update `src/commands/plan.ts` for `status`, `next`, `waves`, `critical`, `verify`, and add `sync`:
   - Accept `--server-url <url>`, `--credential-file <path>`, `--credential-origin <origin>`, and `--project <selector>` options (plus `GWRK_SERVER_URL` and config resolution via `resolveRemoteServerConfig`).
   - When a remote server URL is configured, execute through `RemoteServerClient`: `status` calls `GET /api/plan/features`, `next` calls `GET /api/plan/waves` (Wave 1 ready items) or `GET /api/plan/features` ready projection, `waves` calls `GET /api/plan/waves`, `critical` calls `GET /api/plan/critical`, `verify` calls `GET /api/plan/verify`, and `sync` calls `POST /api/plan/sync`. Fail fast with exit code `1` and an actionable stderr hint (never silently falling back to stale local SQLite when an explicit remote URL fails).
   - When no remote server URL is configured, execute against local SQLite `PlanStore` (`sync` invokes `store.initFromSpecs(specsDir)`).
2. Update `src/commands/ship.ts` to resolve `RemoteServerClient` via `resolveRemoteServerConfig` and pass it into `ShipBridge` (and invoke best-effort remote `reportRun` on ship completion with `prNumber`, `prUrl`, `exitCode`, `durationS`, `gateResult`, `reviewVerdict`, and telemetry when configured), falling back cleanly to local SQLite (`startRun` and `finishRun`) when no remote server URL is configured.
3. Honor `ADR-004`: emit `[exit:N | Xs]` via `withSignal`, support `--json` and `--format json`, and emit actionable error-as-navigation messages on stderr.

#### Command Classification (FR-011)

| Command | Type | Side Effects | Format Support |
|---|---|---|---|
| `gwrk plan status` | `query` | None (remote HTTPS GET or local SQLite read) | Text and `--json` / `--format json` |
| `gwrk plan next` | `query` | None (remote HTTPS GET or local SQLite read) | Text and `--json` / `--format json` |
| `gwrk plan waves` | `query` | None (remote HTTPS GET or local SQLite read) | Text and `--json` / `--format json` |
| `gwrk plan critical` | `query` | None (remote HTTPS GET or local SQLite read) | Text and `--json` / `--format json` |
| `gwrk plan verify` | `query` | None (remote HTTPS GET or local SQLite read) | Text and `--json` / `--format json` |
| `gwrk plan sync` | `mutator` | Triggers `POST /api/plan/sync` remotely or `PlanStore.initFromSpecs` locally | Text and `--json` / `--format json` |
| `gwrk ship` | `mutator` | Ships phase, commits run manifest (`ADR-003`), reports run via `POST /api/runs` and `POST /api/notify` when remote configured | Text and existing ship output |

#### Error States (FR-011)

| Condition | Response or stderr | Code |
|---|---|---|
| Remote `gwrk plan` command fails auth (`401`/`403`) or origin check | Redacted error naming corrective `--credential-file` / `--credential-origin` or role grant | Exit 1 |
| Remote `gwrk plan` server unreachable or timed out | Redacted error with `--server-url` connectivity hint | Exit 1 |
| Local `gwrk plan` with empty SQLite graph (no remote URL configured) | Existing `No build plan data. Run 'gwrk plan seed' or 'gwrk plan init'.` message | Exit 1 |
| Remote phone-home fails during `gwrk ship` | Best-effort redacted warning on stderr; local ship exit code reflects actual build and gate outcome | Ship exit code |

### FR-012 Hexagonal Boundaries, Hosted Auth Policy, and Non-Goal Enforcement

Fulfills: US-008.

1. `src/domain/plan-api.ts`, `src/domain/auth-policy.ts`, and `src/domain/slack-delivery.ts` pass `src/architecture.test.ts` with zero adapter, filesystem, database, Fastify, or ambient clock imports (`ADR-011`).
2. `src/adapters/http/remote-client.ts` lives in `src/adapters/http/` and imports only `src/domain/`, `src/ports/`, and standard web fetch/abort primitives.
3. Every new hosted route in `src/server/index.ts` passes `src/domain/auth-policy.test.ts` and `src/server/auth-route-policy.test.ts` (`ADR-014`).
4. No changes are made to `scripts/build-portal.py`, `src/server/routes/portal-html.ts`, Slack `/gwrk plan features` or `/gwrk status <feature>` formatting (`058`), or GitHub issue discovery (`059`).
5. `pnpm build`, `pnpm lint`, and `node dist/cli.js define adr --check` pass with zero errors.

## 4. Technical Constraints

| ID | Constraint | Requirement |
|---|---|---|
| TC-001 | Air-gapped default | All unit and integration tests run offline against local fixtures, in-memory or temporary SQLite databases, and mocked `fetch` with zero runtime CDN fetches or telemetry |
| TC-002 | Fail-fast config | Missing hosted principal, invalid credential profile, mismatched origin, non-HTTPS credential target, or unauthorized project fails closed with zero side effects |
| TC-003 | TypeScript only | Strict ESM ES2022 TypeScript, zero `any` introductions, clean `pnpm build`, and zero Biome lint errors under `pnpm lint` |
| TC-004 | Hexagonal boundaries | `src/domain/` and `src/application/` pass `src/architecture.test.ts` with zero adapter or engine imports (`ADR-011`); `RemoteServerClient` lives in `src/adapters/http/remote-client.ts` |
| TC-005 | Hosted route and CSRF enforcement | Every new endpoint is declared in `HOSTED_ROUTE_TABLE` with `google_or_api_key`, browser CSRF on `POST`, and fail-closed `404`/`405` (`ADR-014`) |
| TC-006 | Outbound credential safety | `RemoteServerClient` enforces `evaluateOutboundCredentialTarget`, `redirect: "error"`, bounded `remoteCliTimeoutSeconds`, and `redactAuthText` (`ADR-008`, `ADR-014`) |
| TC-007 | Project isolation and privacy | Every route enforces `evaluateHttpProjectAccess` with zero cross-project leakage; `metadata-only` strips private errors, branches, repo slugs, and paths before Slack construction |
| TC-008 | Non-goal boundary | Zero edits to portal HTML/JS (`058`), Slack `/gwrk plan features` or `/gwrk status <feature>` formatting (`058`), or GitHub issues discovery (`059`) |

## 5. Testing Requirements

Every requirement MUST follow observed RED tests before GREEN implementation (`ADR-005`, `ADR-013`). All tests run offline.

| TR ID | Target File and Module | Behavioral Assertions |
|---|---|---|
| TR-001 | `src/domain/auth-policy.test.ts` (`HOSTED_ROUTE_TABLE`, `classifyHostedRoute`) | Verifies all 10 new route method classifications, `GET` versus `POST` split on `/api/runs`, `requiresCsrfForBrowser: true` on `POST /api/plan/sync` and `POST /api/runs`, `.`/`..` rejection on `/api/plan/features/:featureId`, and fail-closed `404`/`405` denials |
| TR-002 | `src/domain/plan-api.test.ts` (`src/domain/plan-api.ts`) | Verifies all Zod request and response schemas accept valid four-level payloads, enforce `logSnippet` and `limit` bounds, reject malformed inputs, and export through `src/domain/index.ts` |
| TR-003 | `src/domain/slack-delivery.test.ts` (`src/domain/slack-delivery.ts`) | Verifies `metadata-only` policy strips canary raw error text, `gateResults`, branch names, repo slugs, and `specPath`/`planPath` while preserving counts, lifecycle status, and safe links, and leaves `full` policy untouched |
| TR-004 | `src/server/routes/projects.test.ts` (`src/server/routes/projects.ts`) | Verifies `GET /api/projects` returns authorized portfolio summaries (`openInitiativeCount`, `totalInitiativeCount`, `openPrCount`, `proposedAdrCount`, `driftCount`, `activeAgentCount`), omits unauthorized projects, and returns `401` when hosted principal is missing |
| TR-005 | `src/server/routes/plan.test.ts` (`src/server/routes/plan.ts`) | Verifies `GET /api/plan/features` (`stage` and `q` filters), `GET /api/plan/features/:featureId` (Phases, Tasks, `1:1` Gate `# AUTHORED` metadata, Commitment paths, open PRs, recent runs, `404` unknown feature), `waves`, `critical`, `verify`, and `POST /api/plan/sync` (`operate` RBAC and viewer `403`) |
| TR-006 | `src/server/routes/decisions.test.ts` (`src/server/routes/decisions.ts`) | Verifies `GET /api/decisions` reads `.gwrk/decisions/index.md` and citation check summary, filters `status=all|Proposed|Decided`, enforces RBAC (`403`), stays read-only (`AX-004`), and degrades cleanly when decisions are absent |
| TR-007 | `src/server/routes/runs.test.ts` (`src/server/routes/runs.ts`) | Verifies `POST /api/runs` (`operate` RBAC, persists remote run and PR metadata for `findOpenPr` and `listOpenPrs`), `GET /api/runs` list and `?runId=` bounded redacted `logSnippet`, and `404` on cross-project `runId` |
| TR-008 | `src/server/routes/notify.test.ts` (`src/server/routes/notify.ts`) | Verifies `POST /api/notify` runs the `metadata-only` policy helper before `MessageBuilder` and `notifySlack`, blocking canary raw errors, repo slugs, branches, and private paths on private projects like `daybook` |
| TR-009 | `src/adapters/http/remote-client.test.ts` (`src/adapters/http/remote-client.ts`) | Verifies `RemoteServerClient` enforces `evaluateOutboundCredentialTarget` (`HTTPS_REQUIRED`, `ORIGIN_MISMATCH`), passes `redirect: "error"`, aborts on `remoteCliTimeoutSeconds`, redacts bearer tokens in errors with `redactAuthText`, and validates responses with Zod |
| TR-010 | `src/server/ship-bridge.test.ts`, `src/commands/plan.remote.test.ts`, `src/commands/ship.remote.test.ts` | Verifies `ShipBridge` routes run reports (`POST /api/runs`) and notifications (`POST /api/notify`) through `RemoteServerClient` when configured (with best-effort error handling), and verifies `gwrk plan` (`status`, `next`, `waves`, `critical`, `verify`, `sync`) and `gwrk ship` use `RemoteServerClient` when configured and fall back to local SQLite otherwise |
| TR-011 | `src/server/auth-route-policy.test.ts` and route isolation tests | Verifies end-to-end hosted server wiring in `src/server/index.ts`, browser CSRF on `POST /api/plan/sync` and `POST /api/runs`, `403` on unauthorized project across all new routes, and zero cross-project data leakage with overlapping feature slugs |
| TR-012 | `src/architecture.test.ts`, `pnpm build`, `pnpm lint`, `node dist/cli.js define adr --check` | Verifies `ADR-011` hexagonal purity of `src/domain/plan-api.ts` and `src/domain/slack-delivery.ts`, `ADR-014` route policy alignment, clean TypeScript build, zero Biome errors, and clean ADR citation check |

## 6. Coverage Matrix

| User Story | Functional Requirements | Tested by TR |
|---|---|---|
| US-001 | FR-001, FR-002 | TR-001, TR-002, TR-012 |
| US-002 | FR-003, FR-008 | TR-003, TR-008, TR-012 |
| US-003 | FR-004, FR-008 | TR-004, TR-011 |
| US-004 | FR-005, FR-008 | TR-005, TR-011 |
| US-005 | FR-006, FR-008 | TR-006, TR-011 |
| US-006 | FR-007, FR-008 | TR-007, TR-011 |
| US-007 | FR-009, FR-010 | TR-009, TR-010, TR-012 |
| US-008 | FR-011, FR-012 | TR-010, TR-011, TR-012 |
