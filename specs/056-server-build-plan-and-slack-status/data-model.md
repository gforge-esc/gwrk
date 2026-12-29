# Data Model: 056 Server Build Plan Auto-Sync, Ontology-Aligned Status, and Slack Plan Command

Reuse existing project-scoped SQLite tables with zero schema migrations. Define pure TypeScript and Zod domain structures in `src/domain/slack-status.ts` for Build Plan summaries, harvest cursor summaries, and Slack section blocks. Blocked: none.

## SQLite Storage Reuse (No Migration Required)

Feature 056 reads and writes existing composite-keyed SQLite tables introduced by `018-build-plan-orchestrator`, `048-project-identity-slack`, and `049-durable-dispatch-harvest`.

| Table | Access Pattern | Project Scope Key |
|---|---|---|
| `plan_features` | Upsert and prune via `PlanStore.initFromSpecs`; read via `PlanStore.getPlanStatus` | `(project_id, id)` |
| `plan_phases` | Upsert and prune via `PlanStore.initFromSpecs`; read via `PlanStore.getPlanStatus` | `(project_id, id)` |
| `plan_edges` | Read via `PlanStore.getPlanStatus` for `PlanSolver` | `(project_id, from_id, to_id, edge_type)` |
| `plan_proposals` | Read via `PlanStore.listProposals` filtered to `status = 'PENDING'` | `project_id` |
| `runs` | Read open unmerged PRs via `listOpenPrs(projectId, db?)` | `project_id IN (projectScope)` |
| `harvest_cursors` | Read via `OperationsStorePort.getHarvestCursor(projectId)` | `project_id` |
| `harvest_operations`, `harvest_stage_receipts`, `notification_outbox`, `dispatch_operations` | Summarized via `OperationsStorePort.getOperationsStatus(projectId)` | `project_id` |

### Open PR Query Contract (`src/db/runs.ts`)

```sql
SELECT r.feature_id, r.phase_id, r.pr_number, r.pr_url
FROM runs r
WHERE r.project_id IN (<projectScope>)
  AND r.pr_number IS NOT NULL
  AND (r.status IS NULL OR r.status NOT IN ('merged', 'closed'))
ORDER BY r.id DESC
```

`listOpenPrs(projectId, db?)` deduplicates rows in TypeScript by `(feature_id, phase_id ?? "")` keeping the newest `runs.id` per phase, and skips any `(feature_id, phase_id)` whose newest run has `status IN ('merged', 'closed')`.

## Pure Domain Schemas (`src/domain/slack-status.ts`)

`src/domain/slack-status.ts` imports only `zod` and sibling domain types. It never imports `@slack/types`, `node:fs`, `better-sqlite3`, or ambient clocks (`ADR-011`).

```typescript
import { z } from "zod";

export const SLACK_MRKDWN_HARD_LIMIT = 3000;
export const SLACK_MRKDWN_TARGET_LIMIT = 2900;

export const SlackPlanSubcommandSchema = z.enum([
  "status",
  "next",
  "waves",
  "critical",
  "verify",
  "sync",
]);
export type SlackPlanSubcommand = z.infer<typeof SlackPlanSubcommandSchema>;

export const PlanLifecycleCountsSchema = z.object({
  SHIPPED: z.number().int().nonnegative(),
  IN_PROGRESS: z.number().int().nonnegative(),
  DEFINED: z.number().int().nonnegative(),
  SPECIFIED: z.number().int().nonnegative(),
  PLANNED: z.number().int().nonnegative(),
  CLOSED: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
export type PlanLifecycleCounts = z.infer<typeof PlanLifecycleCountsSchema>;

export const PlanPhaseSummarySchema = z.object({
  id: z.string(),
  featureId: z.string(),
  name: z.string(),
  spEstimate: z.number().nonnegative(),
});
export type PlanPhaseSummary = z.infer<typeof PlanPhaseSummarySchema>;

export const PlanStatusInversionSchema = z.object({
  phaseId: z.string(),
  blockedBy: z.array(z.string()),
});
export type PlanStatusInversion = z.infer<typeof PlanStatusInversionSchema>;

export const PlanStatusSummarySchema = z.object({
  lifecycleCounts: PlanLifecycleCountsSchema,
  activePhases: z.array(PlanPhaseSummarySchema),
  readyQueue: z.array(PlanPhaseSummarySchema),
  statusInversions: z.array(PlanStatusInversionSchema),
  pendingProposalCount: z.number().int().nonnegative(),
  driftCount: z.number().int().nonnegative().nullable(),
});
export type PlanStatusSummary = z.infer<typeof PlanStatusSummarySchema>;

export const HarvestCursorSummarySchema = z.object({
  lastPolledAt: z.string(),
  lastTerminalAt: z.string().nullable(),
  lastPrNumber: z.number().int().nullable(),
  lastError: z.string().nullable(),
});
export type HarvestCursorSummary = z.infer<typeof HarvestCursorSummarySchema>;

export const PlanSyncCountsSchema = z.object({
  added: z.array(z.string()),
  skipped: z.array(z.string()),
  phasesInserted: z.number().int().nonnegative(),
  pruned: z.array(z.string()),
  reconciled: z.array(z.string()),
});
export type PlanSyncCounts = z.infer<typeof PlanSyncCountsSchema>;

export interface SlackMrkdwnSectionBlock {
  type: "section";
  text: {
    type: "mrkdwn";
    text: string;
  };
}
```

## Formatting Input Snapshots

```typescript
export interface SlackOpenPrItem {
  featureId: string;
  phaseId: string | null;
  prNumber: number;
  prUrl: string | null;
}

export interface SlackPendingProposalItem {
  id: string;
  targetPhaseId: string;
  proposalType: string;
  detail: string | null;
}

export interface SlackActiveDispatchItem {
  featureId: string;
  phaseId: string;
  status: string;
}

export interface SlackStatusSnapshot {
  resources: {
    cpuPercent: number;
    memPercent: number;
  };
  project: {
    slug?: string;
    repoSlug?: string | null;
    trunkSha?: string;
  };
  judgment: {
    openPrs: SlackOpenPrItem[];
    pendingProposals: SlackPendingProposalItem[];
    unresolvedGateFailures: number | null;
  };
  plan: PlanStatusSummary | null;
  agentAndSignals: {
    activeDispatches: SlackActiveDispatchItem[];
    queuedCount: number;
    paused: boolean;
    lastHarvestAt: string | null;
    lastPolledAt: string | null;
    outboxPendingCount: number | null;
    outboxUncertainCount: number | null;
  };
}

export interface SlackDriftItem {
  featureId?: string;
  phaseId?: string;
  status: "CLEAN" | "DRIFTED" | "MISSING_FROM_GRAPH" | "MISSING_FROM_SPECS";
  reason?: string;
}

export interface SlackFormatOptions {
  metadataOnly: boolean;
  maxBlockChars?: number;
}
```

## Privacy Redaction Rules (`metadata-only`)

| Field Group | `notificationPolicy: "full"` or unset | `notificationPolicy: "metadata-only"` |
|---|---|---|
| System resources and project | CPU, MEM, project slug, repo slug, 7-char trunk SHA | CPU, MEM, project slug only |
| Judgment | Open PR list, top pending proposals, gate failure count | Open PR count, pending proposal count, gate failure count |
| Initiatives and Phases | Lifecycle counts, active phase IDs and titles, top 5 ready phase IDs and SP, inversion pairs, drift count | Lifecycle counts, active count, ready count, inversion count, drift count |
| Agent and Signals | Active dispatch feature and phase list, queued count, pause state, timestamps, outbox counts | Active count, queued count, pause state, timestamps, outbox counts |
| `/gwrk plan` views | Feature IDs, phase IDs, titles, SP, drift reasons, sync item names | Aggregate counts, wave counts, critical path length and total SP, sync counts only |
