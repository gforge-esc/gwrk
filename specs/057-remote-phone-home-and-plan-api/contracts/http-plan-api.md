# HTTP Plan and Runs API Contracts

Define method signatures and isolation rules for all ten hosted endpoints in Feature 057. Every route honors `ADR-011` purity and `ADR-014` fail-closed auth. Blocked: none.

## Hosted Route Policy Extension

Source: `src/domain/auth-policy.ts` in Phase 1.

Register ten entries in `HOSTED_ROUTE_TABLE`. Every entry sets `authPolicy` to `"google_or_api_key"` and `publicRoutable` to `true`. Every entry sets `allowInteractiveRedirect` to `false`. Every entry also sets `noStore` and `corsAllowed` to `false`.

| Route ID | Path Pattern | Methods | Access and CSRF |
|---|---|---|---|
| `api_projects` | `/api/projects` | `GET`, `HEAD` | `read`, CSRF `false` |
| `api_plan_features` | `/api/plan/features` | `GET`, `HEAD` | `read`, CSRF `false` |
| `api_plan_feature_detail` | `/api/plan/features/:featureId` | `GET`, `HEAD` | `read`, CSRF `false` |
| `api_plan_waves` | `/api/plan/waves` | `GET`, `HEAD` | `read`, CSRF `false` |
| `api_plan_critical` | `/api/plan/critical` | `GET`, `HEAD` | `read`, CSRF `false` |
| `api_plan_verify` | `/api/plan/verify` | `GET`, `HEAD` | `read`, CSRF `false` |
| `api_plan_sync` | `/api/plan/sync` | `POST` | `operate`, CSRF `true` |
| `api_decisions` | `/api/decisions` | `GET`, `HEAD` | `read`, CSRF `false` |
| `api_runs_list` | `/api/runs` | `GET`, `HEAD` | `read`, CSRF `false` |
| `api_runs_create` | `/api/runs` | `POST` | `operate`, CSRF `true` |

Method-aware classification contract for `classifyHostedRoute`:

```typescript
export function classifyHostedRoute(input: {
  readonly method: string;
  readonly path: string;
}): HostedRouteClassification;
```

1. Collect `matching = HOSTED_ROUTE_TABLE.filter((entry) => entry.match(pathname))`.
2. When `matching.length === 0`, return `404` with `ROUTE_NOT_FOUND`.
3. Find `spec = matching.find((entry) => entry.methods.includes(method))`.
4. When `!spec`, return `405` with `METHOD_NOT_ALLOWED`.
5. For `api_plan_feature_detail`, match `^\/api\/plan\/features\/([^/]+)$`. Reject `.` or `..` segments with `404 ROUTE_NOT_FOUND`. Also reject percent-encoded `%2e` or `%2f` or `%5c` with `404 ROUTE_NOT_FOUND`.

## Portfolio Route Contract

Source: `src/server/routes/projects.ts` in Phase 2.

```typescript
export interface ProjectsRoutesOptions {
  registry?: ProjectRegistryPort;
  db?: Database.Database;
  queue?: Pick<DispatchQueue, "getActiveCount">;
  transport?: "trusted_local" | "hosted";
  localDefaultProjectId?: string;
  resolvePrincipal?: (request: FastifyRequest) =>
    | {
        principalType: "cli_token" | "google_sub";
        principalId: string;
      }
    | undefined;
}

export function countProposedAdrsFromCheckout(
  verifiedCheckoutRoot?: string,
): number | null;

export async function projectsRoutes(
  server: FastifyInstance,
  options?: ProjectsRoutesOptions,
): Promise<void>;
```

Behavior contract for `GET /api/projects`:

1. In `hosted` transport, require `principal = options?.resolvePrincipal?.(request)`. Return HTTP `401` with `REMOTE_AUTH_REQUIRED` when absent.
2. Evaluate `evaluateHttpProjectAccess` with `requiredAccess: "read"` for each enrolled project. Omit every project where the check fails.
3. Resolve `verifiedCheckoutRoot` via `verifyEnrolledCheckout` for each authorized project.
4. Compute metrics scoped to `project.projectId`:
   - `openInitiativeCount` equals `PLANNED + SPECIFIED + DEFINED + IN_PROGRESS` from `collectProjectPlanSummary`.
   - `totalInitiativeCount` equals `summary.lifecycleCounts.total` or `0` when empty.
   - `openPrCount` equals `listOpenPrs(project.projectId, options.db).length`.
   - `proposedAdrCount` reads `.gwrk/decisions/index.md` inside `verifiedCheckoutRoot`. It returns `0` when the index is absent and `null` when the checkout is unavailable.
   - `driftCount` comes from `collectProjectPlanSummary` or `null`.
   - `activeAgentCount` comes from `queue.getActiveCount(project.projectId)`.
5. Return HTTP `200` `{ projects }` validated against `ProjectsResponseSchema`.

## Build Plan Routes Contract

Source: `src/server/routes/plan.ts` in Phase 2.

```typescript
export interface PlanRoutesOptions {
  registry?: ProjectRegistryPort;
  db?: Database.Database;
  verifiedCheckoutRoot?: string;
  transport?: "trusted_local" | "hosted";
  localDefaultProjectId?: string;
  trackWork?: (work: Promise<unknown>) => void;
  resolvePrincipal?: (request: FastifyRequest) =>
    | {
        principalType: "cli_token" | "google_sub";
        principalId: string;
      }
    | undefined;
}

export async function planRoutes(
  server: FastifyInstance,
  options?: PlanRoutesOptions,
): Promise<void>;
```

Every endpoint enforces `evaluateHttpProjectAccess` (`read` on `GET` and `operate` on `POST`). Denials return HTTP `401` or `403` or `404`.

| Endpoint | Schema | Core Behavior | Error Codes |
|---|---|---|---|
| `GET /api/plan/features` | `PlanFeaturesQuerySchema` | Hydrate empty store and filter by `stage` and `q` | `400`, `401`, `403`, `404` |
| `GET /api/plan/features/:featureId` | `project` and `:featureId` | Return phases, tasks, gate `# AUTHORED` info, commitments, PRs, runs | `401`, `403`, `404` |
| `GET /api/plan/waves` | `PlanWavesQuerySchema` | Return `getTopologicalWaves` when `all=true` else `getRemainingWaves` | `400`, `401`, `403`, `404`, `409` |
| `GET /api/plan/critical` | `project` or `projectId` | Return `PlanSolver.getCriticalPath` | `401`, `403`, `404`, `409` |
| `GET /api/plan/verify` | `project` or `projectId` | Run `DriftDetector.verify` and `PlanSolver.getStatusInversions` | `401`, `403`, `404` |
| `POST /api/plan/sync` | `PlanSyncRequestSchema` | Run `syncPlanStoreFromCheckout` under `operate` access | `400`, `401`, `403`, `404`, `409` |

Detail rules for `GET /api/plan/features/:featureId`:

1. Validate `:featureId` against `/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/`. Return `404 FEATURE_NOT_FOUND` on invalid IDs or missing `PlanStore` rows.
2. Read `tasks.json` via `scopedFeaturePath(featureDir, ".gwrk", "tasks.json")`. Match phase IDs against both `${featureId}/phase-NN` and `phase-NN`.
3. Inspect each task's gate at `scopedFeaturePath(featureDir, "gates", "<taskId>-gate.sh")` for `exists` and `# AUTHORED`. Populate `latestExitCode` from `getAllGateResults(featureId, projectId, db)`.
4. Inspect tracked commitments inside the verified checkout: `spec.md` and `plan.md` and `.gwrk/tasks.json` plus `contracts/` and `gates/`.
5. Attach `openPrs` filtered to `featureId` from `listOpenPrs` and `recentRuns` from `listRuns`.

## Architecture Decisions Route Contract

Source: `src/server/routes/decisions.ts` in Phase 2.

```typescript
export interface DecisionsRoutesOptions {
  registry?: ProjectRegistryPort;
  verifiedCheckoutRoot?: string;
  transport?: "trusted_local" | "hosted";
  localDefaultProjectId?: string;
  resolvePrincipal?: (request: FastifyRequest) =>
    | {
        principalType: "cli_token" | "google_sub";
        principalId: string;
      }
    | undefined;
}

export async function decisionsRoutes(
  server: FastifyInstance,
  options?: DecisionsRoutesOptions,
): Promise<void>;
```

Behavior contract for `GET /api/decisions`:

1. Validate query with `DecisionsQuerySchema`. Invalid `status` returns `400 INVALID_REQUEST`.
2. Enforce `evaluateHttpProjectAccess` with `requiredAccess: "read"`.
3. Resolve `verifiedCheckoutRoot`. When the checkout or `docs/decisions` is absent, return HTTP `200` with empty `rows` and `hash: null`. Set both `indexCheck.ok` and `citationSummary.ok` to `true`.
4. Run read-only `parseCorpus` and `buildIndex` inside `verifiedCheckoutRoot`. Then run `checkIndex` and `checkCitations` without writing any file (`AX-004`).
5. Filter `index.rows` by primary status prefix before `·` when `status !== "all"`.
6. Return `{ projectId, rows, hash, indexCheck, citationSummary }` with `findings` capped at `100` items.

## Runs Ledger Queries and Routes Contract

Database queries in `src/db/runs.ts` (Phase 3):

```typescript
export function listProjectRuns(
  projectId: string,
  options?: { featureId?: string; limit?: number },
  db?: Database.Database,
): RunRecord[];

export function getProjectRunById(
  projectId: string,
  runId: number,
  db?: Database.Database,
): RunRecord | null;
```

Routes in `src/server/routes/runs.ts` (Phase 3):

```typescript
export interface RunsRoutesOptions {
  registry?: ProjectRegistryPort;
  db?: Database.Database;
  verifiedCheckoutRoot?: string;
  transport?: "trusted_local" | "hosted";
  localDefaultProjectId?: string;
  trackWork?: (work: Promise<unknown>) => void;
  resolvePrincipal?: (request: FastifyRequest) =>
    | {
        principalType: "cli_token" | "google_sub";
        principalId: string;
      }
    | undefined;
}

export async function runsRoutes(
  server: FastifyInstance,
  options?: RunsRoutesOptions,
): Promise<void>;
```

Behavior contract:

1. `GET /api/runs` validates query with `RunsQuerySchema` and enforces `read` access.
   - Without `runId`, call `listProjectRuns` and return HTTP `200` `RunsListResponseSchema`.
   - With `runId`, call `getProjectRunById`. Return HTTP `404 RUN_NOT_FOUND` when missing or owned by another project.
   - Resolve `log_file` inside `verifiedCheckoutRoot` via `realpathSync`. Read the trailing 4,096 bytes when readable and apply `redactAuthText`. Return `null` otherwise.
2. `POST /api/runs` validates body with `PostRunRequestSchema` and enforces `operate` access.
   - Force `project_id = decision.project.projectId`. Never accept `logFile` from remote clients.
   - Without `runId`, call `startRun` for `status === "running"` without `finishedAt` or call `recordRun` otherwise. Return HTTP `201` with `ok: true` and `runId` plus `projectId`.
   - With `runId`, check `getProjectRunById` and return `404 RUN_NOT_FOUND` if missing. Call `finishRun` and return HTTP `200` with `ok: true` and `runId` plus `projectId`.
   - Stored `prNumber` and `prUrl` values feed `findOpenPr` and `listOpenPrs` immediately (`ADR-003`).
