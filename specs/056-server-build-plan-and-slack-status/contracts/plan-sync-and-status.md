# Plan Sync, Harvest Port, Webhook, Enroll, and HTTP Status Contracts

Define method-level signatures and error behavior for automatic Build Plan synchronization and enriched `GET /api/status` responses. Every read and write scopes strictly to the authorized `projectId`. Blocked: none.

## Harvest Execution Port Extension

Source: `src/ports/operations-port.ts` (Phase 1)
Adapter: `src/adapters/harvest/index.ts` (Phase 2)
Caller: `src/application/harvest/index.ts` (Phase 2)

```typescript
export interface HarvestExecutionPort {
  // Existing methods preserved unchanged.
  syncPlanFromTrunk?(input: {
    projectRoot: string;
    projectId: string;
    trunkBranch: string;
  }): Promise<void> | void;
}
```

Behavior contract:
1. `createHarvestExecutionAdapter` implements `syncPlanFromTrunk` by running `syncTrunkForHarvest(projectRoot, trunkBranch, resolveEnv(projectRoot))`. If `<projectRoot>/specs` exists inside the checkout boundary, it runs `new PlanStore(projectId, db).initFromSpecs(specsDir)`.
2. `createDurableHarvestService` invokes `executor.syncPlanFromTrunk` after a merged harvest succeeds through `git_sync`, `gate_verify`, and `learning_record`. It never calls `syncPlanFromTrunk` for `closed_unmerged` or `gate_failed` operations.
3. Any error thrown by `syncPlanFromTrunk` is caught inside `createDurableHarvestService` so committed harvest receipts, `slack_delivery`, and `branch_cleanup` are never reverted or blocked.

## Shared Server Plan Sync and Summary Helper

Source: `src/server/plan-sync.ts` (Phase 2)

```typescript
import type Database from "better-sqlite3";
import type { PlanStatusSummary, PlanSyncCounts } from "../domain/slack-status.js";
import type { PlanStore } from "../engine/plan-store.js";

export function hydratePlanStoreIfEmpty(
  projectId: string,
  verifiedCheckoutRoot?: string,
  db?: Database.Database,
): PlanStore;

export function syncPlanStoreFromCheckout(
  projectId: string,
  verifiedCheckoutRoot: string,
  db?: Database.Database,
): PlanSyncCounts | null;

export function readShortTrunkSha(
  verifiedCheckoutRoot?: string,
  env?: NodeJS.ProcessEnv,
): string | undefined;

export function collectProjectPlanSummary(
  projectId: string,
  verifiedCheckoutRoot?: string,
  db?: Database.Database,
): Promise<PlanStatusSummary | undefined>;
```

Behavior contract:
1. `hydratePlanStoreIfEmpty` creates `new PlanStore(projectId, db)`. Only when `store.isEmpty()` is true and `verifiedCheckoutRoot` resolves a valid `scopedSpecsDirectory(verifiedCheckoutRoot)`, it calls `store.initFromSpecs(specsDir)` inside a non-fatal `try/catch`. Populated stores are never overwritten.
2. `syncPlanStoreFromCheckout` validates `scopedSpecsDirectory(verifiedCheckoutRoot)`. It returns `null` when `specs/` does not exist, or returns `store.initFromSpecs(specsDir)` counts.
3. `readShortTrunkSha` runs `git rev-parse --short=7 HEAD` with bounded timeout (`5000ms`) and `repositoryGitEnv(verifiedCheckoutRoot)`, returning `undefined` on non-git or unavailable checkouts.
4. `collectProjectPlanSummary` calls `hydratePlanStoreIfEmpty`. When the store remains empty, it returns `undefined`. Otherwise it computes `lifecycleCounts`, `activePhases`, `readyQueue` (empty array on dependency cycle), `statusInversions`, `pendingProposalCount`, and `driftCount` (comparing `PlanStore` features and phases against `scanReadiness(specsDir)` when a verified checkout with `specs/` exists, or `null` when unavailable).

## GitHub Trunk Push Webhook Contract

Source: `src/server/github.ts` (Phase 2)

Route: `POST /webhook/github` with `X-GitHub-Event: push`

Execution order after raw-body `X-Hub-Signature-256` verification:

| Condition | HTTP Status | JSON Body |
|---|---|---|
| Missing `X-GitHub-Event` | `400` | `{ error: "Missing X-GitHub-Event" }` |
| Missing secret or invalid `X-Hub-Signature-256` | `401` | Existing HMAC denial with zero git or DB writes |
| Registry active and repository unenrolled | `200` | `{ status: "ignored", reason: "unenrolled_repository" }` |
| `payload.deleted === true` | `200` | `{ status: "ignored", reason: "branch_deleted" }` |
| `payload.ref !== "refs/heads/" + targetTrunkBranch` | `200` | `{ status: "ignored", reason: "not_trunk_target" }` |
| No verified checkout from `resolveEnrolledCheckout` | `200` | `{ status: "ignored", reason: "unverified_checkout" }` |
| Verified checkout has no `specs/` directory | `200` | `{ status: "ignored", reason: "no_specs_directory" }` |
| Valid trunk push with `specs/` | `200` | `{ status: "accepted", projectId, event: "push", branch: targetTrunkBranch, sync }` |
| Unexpected `initFromSpecs` error | `500` | `{ error: "Failed to sync build plan" }` |

Track asynchronous push sync promises in `inFlight` and `options.trackWork`. Preserve existing `issues` and `pull_request` handlers unchanged. `issues` deliveries never write to `PlanStore`.

## Project Enroll Auto-Hydration Contract

Source: `src/commands/project-enroll.ts` (Phase 2)

```typescript
export function enrollLocalRepository(
  options?: ProjectEnrollOptions & {
    cwd?: string;
    registry?: ProjectRegistryPort;
    db?: Database.Database;
  },
): EnrollRepositoryResult;
```

After `registry.enrollProject(...)` and role binding writes complete, resolve the verified checkout (`verifyEnrolledCheckout(enrolled, "mirrorPath") ?? verifyEnrolledCheckout(enrolled, "localRoot")`). When `scopedSpecsDirectory(verifiedCheckout)` exists, run `new PlanStore(enrolled.projectId, options.db).initFromSpecs(specsDir)`. Skip cleanly when `specs/` is absent. Preserve exit codes (`0`, `1`, `2`), `--format json` / `--json`, and `ADR-004` stderr signal.

## Open PR Query and Enriched HTTP Status Contract

Sources: `src/db/runs.ts`, `src/server/types.ts`, `src/server/routes/status.ts`, `src/server/index.ts` (Phase 3)

```typescript
// src/db/runs.ts
export interface OpenPrSummary {
  feature_id: string;
  phase_id: string | null;
  pr_number: number;
  pr_url: string | null;
}

export function listOpenPrs(
  projectId: string,
  db?: Database.Database,
): OpenPrSummary[];

// src/server/routes/status.ts
export interface StatusRoutesOptions {
  registry?: ProjectRegistryPort;
  operationsStore?: Pick<OperationsStorePort, "getOperationsStatus"> &
    Partial<Pick<OperationsStorePort, "getHarvestCursor">>;
  db?: Database.Database;
  verifiedCheckoutRoot?: string;
  clock?: ClockPort;
  transport?: "trusted_local" | "hosted";
  localDefaultProjectId?: string;
  resolvePrincipal?: (
    request: FastifyRequest,
  ) => { principalType: "cli_token" | "google_sub"; principalId: string } | undefined;
}

// src/server/types.ts (additive optional fields on SystemStatus)
export interface SystemStatus {
  projectId?: string;
  server: { /* unchanged */ };
  system: SystemResources;
  network: { status: NetworkStatus };
  dispatch: { /* unchanged */ };
  sandboxes: SandboxInfo[];
  operations?: DurableOperationsStatus;
  harvestCursor?: HarvestCursorSummary;
  plan?: PlanStatusSummary;
}
```

`statusRoutes` enforces `evaluateHttpProjectAccess` (`401`, `403`, `404`) before reading any plan, operations, or cursor state. `src/server/index.ts` passes `db: sharedDb` to `statusRoutes` and passes `db: sharedDb` and `operationsStore` to `startSlackApp`.
