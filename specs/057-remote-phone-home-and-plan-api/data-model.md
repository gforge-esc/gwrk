# Data Model

Feature 057 reuses the existing SQLite schema in `gwrk.db` with zero new migrations. It adds pure Zod contracts in `src/domain/plan-api.ts` and three optional remote fields on `GwrkConfigSchema.server`. Blocked: none.

## SQLite Storage Reuse

All HTTP routes and remote run writes use existing project-scoped tables in `gwrk.db`. Every query resolves canonical and alias IDs through `projectScope(conn, projectId)` in `src/db/project-registry.ts`.

| Table | Migration | Role in Feature 057 | Access |
|---|---|---|---|
| `projects` | `001`, `014` | Enrolled registry, policy, and checkout roots | Read |
| `project_aliases` | `014` | Legacy project ID resolution inside `projectScope` | Read |
| `project_role_bindings` | `014` | Principal role checks via `evaluateHttpProjectAccess` | Read |
| `plan_features` | `004`, `014` | Level 1 Initiatives for portfolio and plan routes | Read and sync |
| `plan_phases` | `004`, `014` | Level 2 Phases for detail and solver routes | Read and sync |
| `plan_edges` | `004`, `014` | Dependency edges for waves and critical path | Read |
| `plan_proposals` | `004`, `014` | Pending proposal counts for plan summaries | Read |
| `gate_results` | `005`, `014` | Latest per-task gate exit codes | Read |
| `runs` | `001`, `010`, `014` | Level 3 runs, remote ingest, and open PR lookup | Read and write |

### `runs` Column Mapping

| SQLite Column | API JSON Field | Direction | Notes |
|---|---|---|---|
| `id` | `id` or `runId` | Read and update key | Auto-increment integer primary key |
| `project_id` | `projectId` | Read and server-forced | Forced to `decision.project.projectId` on `POST` |
| `feature_id` | `featureId` | Read and write | Required on `POST /api/runs` |
| `phase_id` | `phaseId` | Read and write | Nullable `phase-NN` string |
| `command` | `command` | Read and write | Required command label such as `ship` |
| `agent_backend` | `agentBackend` | Read and write | Nullable backend ID (`agy`, `claude`, `codex`) |
| `model` | `model` | Read and write | Nullable model string |
| `workflow` | `workflow` | Read and write | Nullable workflow string |
| `attempt` | `attempt` | Read and write | Positive integer defaulting to `1` |
| `started_at` | `startedAt` | Read and write | ISO-8601 or SQLite timestamp |
| `finished_at` | `finishedAt` | Read and write | Nullable ISO-8601 timestamp |
| `exit_code` | `exitCode` | Read and write | Nullable integer in `0..255` |
| `duration_s` | `durationS` | Read and write | Nullable non-negative number |
| `gate_result` | `gateResult` | Read and write | Nullable gate summary |
| `review_verdict` | `reviewVerdict` | Read and write | Nullable review verdict |
| `retry_reason` | `retryReason` | Read and write | Nullable retry explanation |
| `files_changed` | `filesChanged` | Read and write | Nullable non-negative integer |
| `lines_added` | `linesAdded` | Read and write | Nullable non-negative integer |
| `lines_deleted` | `linesDeleted` | Read and write | Nullable non-negative integer |
| `log_file` | `logSnippet` | Server-read only | Confined tail read capped at 4,096 bytes and redacted |
| `pr_number` | `prNumber` | Read and write | Positive integer feeding `findOpenPr` and `listOpenPrs` |
| `pr_url` | `prUrl` | Read and write | Valid `http` or `https` URL |
| `status` | `status` | Read and write | Lifecycle state such as `running` or `completed` |
| `merge_commit_sha` | `mergeCommitSha` | Read and write | Nullable commit SHA |
| `device_id` | `deviceId` | Read and write | Nullable workstation ID |
| `hostname` | `hostname` | Read and write | Nullable workstation hostname |
| `tokens_in` | `tokensIn` | Read and write | Nullable non-negative integer |
| `tokens_out` | `tokensOut` | Read and write | Nullable non-negative integer |
| `cost_usd` | `costUsd` | Read and write | Nullable non-negative number |

## Pure Domain Zod Schemas

`src/domain/plan-api.ts` reuses four schemas from `src/domain/slack-status.ts`:

- `PlanLifecycleCountsSchema`
- `PlanPhaseSummarySchema`
- `PlanStatusInversionSchema`
- `PlanSyncCountsSchema`

### Constants and Bounds

| Constant | Value | Purpose |
|---|---|---|
| `RUN_LOG_SNIPPET_MAX_CHARS` | `4096` | Upper bound for `RunDetailSchema.logSnippet` |
| `RUNS_LIST_DEFAULT_LIMIT` | `50` | Default `GET /api/runs` page size |
| `RUNS_LIST_MAX_LIMIT` | `200` | Maximum `GET /api/runs` page size |
| `DECISION_FINDINGS_MAX_ITEMS` | `100` | Response cap for `DecisionCitationSummarySchema.findings` |

### Portfolio Schemas

```typescript
export const NotificationPolicySchema = z.enum(["full", "metadata-only"]);

export const PortfolioProjectSummarySchema = z.object({
  projectId: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  repoSlug: z.string().nullable(),
  trunkBranch: z.string().min(1),
  notificationPolicy: NotificationPolicySchema,
  openInitiativeCount: z.number().int().nonnegative(),
  totalInitiativeCount: z.number().int().nonnegative(),
  openPrCount: z.number().int().nonnegative(),
  proposedAdrCount: z.number().int().nonnegative().nullable(),
  driftCount: z.number().int().nonnegative().nullable(),
  activeAgentCount: z.number().int().nonnegative(),
});

export const ProjectsResponseSchema = z.object({
  projects: z.array(PortfolioProjectSummarySchema),
});
```

### Build Plan Schemas

```typescript
export const PlanStageFilterSchema = z.enum([
  "open",
  "all",
  "IN_PROGRESS",
  "DEFINED",
  "SPECIFIED",
  "PLANNED",
  "SHIPPED",
  "CLOSED",
]);

export const PlanFeaturesQuerySchema = z.object({
  project: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  stage: PlanStageFilterSchema.default("all"),
  q: z.string().optional(),
});

export const PlanFeaturePhaseRowSchema = z.object({
  id: z.string().min(1),
  featureId: z.string().min(1),
  name: z.string(),
  status: z.string().min(1),
  health: z.string(),
  spEstimate: z.number().nonnegative(),
  seq: z.number().int().nonnegative(),
});

export const PlanFeatureSummarySchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  status: z.string().min(1),
  spTotal: z.number().nonnegative(),
  phases: z.array(PlanFeaturePhaseRowSchema),
});

export const PlanFeaturesResponseSchema = z.object({
  projectId: z.string().min(1),
  features: z.array(PlanFeatureSummarySchema),
  lifecycleCounts: PlanLifecycleCountsSchema,
});

export const GateMetadataSchema = z.object({
  path: z.string().min(1),
  exists: z.boolean(),
  authored: z.boolean(),
  latestExitCode: z.number().int().nullable(),
});

export const InitiativeTaskDetailSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  status: z.string().min(1),
  sp: z.number().nonnegative(),
  gate: GateMetadataSchema,
});

export const InitiativePhaseDetailSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  status: z.string().min(1),
  health: z.string(),
  spEstimate: z.number().nonnegative(),
  seq: z.number().int().nonnegative(),
  tasks: z.array(InitiativeTaskDetailSchema),
});

export const CommitmentSummarySchema = z.object({
  kind: z.enum(["spec", "plan", "tasks", "contracts", "gates"]),
  path: z.string().min(1),
  exists: z.boolean(),
});

export const OpenPrItemSchema = z.object({
  featureId: z.string().min(1),
  phaseId: z.string().nullable(),
  prNumber: z.number().int().positive(),
  prUrl: z.string().nullable(),
});

export const PlanFeatureDetailResponseSchema = z.object({
  projectId: z.string().min(1),
  feature: PlanFeatureSummarySchema,
  phases: z.array(InitiativePhaseDetailSchema),
  commitments: z.array(CommitmentSummarySchema),
  openPrs: z.array(OpenPrItemSchema),
  recentRuns: z.array(RunSummarySchema),
});

export const PlanWavesQuerySchema = z.object({
  project: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  all: z.enum(["true", "false"]).optional(),
});

export const PlanWavesResponseSchema = z.object({
  projectId: z.string().min(1),
  all: z.boolean(),
  waves: z.array(z.array(PlanPhaseSummarySchema)),
});

export const PlanCriticalResponseSchema = z.object({
  projectId: z.string().min(1),
  path: z.array(PlanPhaseSummarySchema),
  warnings: z.array(z.string()),
});

export const PlanDriftItemSchema = z.object({
  featureId: z.string().optional(),
  phaseId: z.string().optional(),
  status: z.enum([
    "CLEAN",
    "DRIFTED",
    "MISSING_FROM_GRAPH",
    "MISSING_FROM_SPECS",
  ]),
  reason: z.string().optional(),
});

export const PlanVerifyResponseSchema = z.object({
  projectId: z.string().min(1),
  results: z.array(PlanDriftItemSchema),
  inversions: z.array(PlanStatusInversionSchema),
  driftCount: z.number().int().nonnegative(),
});

export const PlanSyncRequestSchema = z
  .object({
    project: z.string().min(1).optional(),
    projectId: z.string().min(1).optional(),
  })
  .strict();

export const PlanSyncResponseSchema = z.object({
  ok: z.literal(true),
  projectId: z.string().min(1),
  sync: PlanSyncCountsSchema,
});
```

### Architecture Decisions Schemas

```typescript
export const DecisionStatusFilterSchema = z.enum([
  "all",
  "Proposed",
  "Decided",
]);

export const DecisionsQuerySchema = z.object({
  project: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  status: DecisionStatusFilterSchema.default("all"),
});

export const DecisionRowSchema = z.object({
  id: z.string().min(1),
  scope: z.string(),
  status: z.string().min(1),
  constraint: z.string(),
});

export const DecisionIndexCheckSchema = z.object({
  ok: z.boolean(),
  divergent: z.array(z.string()),
  message: z.string().nullable(),
});

export const DecisionCitationFindingSchema = z.object({
  file: z.string().min(1),
  line: z.number().int().positive(),
  assertion: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  message: z.string().min(1),
});

export const DecisionCitationSummarySchema = z.object({
  ok: z.boolean(),
  findingCount: z.number().int().nonnegative(),
  findings: z.array(DecisionCitationFindingSchema).max(100),
});

export const DecisionsResponseSchema = z.object({
  projectId: z.string().min(1),
  rows: z.array(DecisionRowSchema),
  hash: z.string().nullable(),
  indexCheck: DecisionIndexCheckSchema,
  citationSummary: DecisionCitationSummarySchema,
});
```

### Runs Schemas

```typescript
export const RunsQuerySchema = z.object({
  project: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  feature: z.string().min(1).optional(),
  runId: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const RunSummarySchema = z.object({
  id: z.number().int().positive(),
  projectId: z.string().nullable(),
  featureId: z.string().min(1),
  phaseId: z.string().nullable(),
  command: z.string().min(1),
  agentBackend: z.string().nullable(),
  model: z.string().nullable(),
  workflow: z.string().nullable(),
  attempt: z.number().int().nonnegative().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  durationS: z.number().nonnegative().nullable(),
  gateResult: z.string().nullable(),
  reviewVerdict: z.string().nullable(),
  retryReason: z.string().nullable(),
  filesChanged: z.number().int().nonnegative().nullable(),
  linesAdded: z.number().int().nonnegative().nullable(),
  linesDeleted: z.number().int().nonnegative().nullable(),
  prNumber: z.number().int().positive().nullable(),
  prUrl: z.string().nullable(),
  status: z.string().nullable(),
  mergeCommitSha: z.string().nullable(),
  deviceId: z.string().nullable(),
  hostname: z.string().nullable(),
  tokensIn: z.number().int().nonnegative().nullable(),
  tokensOut: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
});

export const RunDetailSchema = RunSummarySchema.extend({
  logSnippet: z.string().max(4096).nullable(),
});

export const RunsListResponseSchema = z.object({
  projectId: z.string().min(1),
  runs: z.array(RunSummarySchema),
});

export const RunDetailResponseSchema = z.object({
  projectId: z.string().min(1),
  run: RunDetailSchema,
});

export const PostRunRequestSchema = z
  .object({
    project: z.string().min(1).optional(),
    projectId: z.string().min(1).optional(),
    runId: z.number().int().positive().optional(),
    featureId: z.string().min(1),
    phaseId: z.string().min(1).optional(),
    command: z.string().min(1),
    agentBackend: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    workflow: z.string().min(1).optional(),
    attempt: z.number().int().min(1).optional(),
    startedAt: z.string().min(1).optional(),
    finishedAt: z.string().min(1).optional(),
    exitCode: z.number().int().min(0).max(255).optional(),
    durationS: z.number().nonnegative().optional(),
    gateResult: z.string().optional(),
    reviewVerdict: z.string().optional(),
    retryReason: z.string().optional(),
    filesChanged: z.number().int().nonnegative().optional(),
    linesAdded: z.number().int().nonnegative().optional(),
    linesDeleted: z.number().int().nonnegative().optional(),
    prNumber: z.number().int().positive().optional(),
    prUrl: z
      .string()
      .url()
      .refine((u) => u.startsWith("https://") || u.startsWith("http://"), {
        message: "prUrl must use http or https scheme",
      })
      .optional(),
    status: z.string().min(1).optional(),
    mergeCommitSha: z.string().min(1).optional(),
    deviceId: z.string().min(1).optional(),
    hostname: z.string().min(1).optional(),
    tokensIn: z.number().int().nonnegative().optional(),
    tokensOut: z.number().int().nonnegative().optional(),
    costUsd: z.number().nonnegative().optional(),
  })
  .strict();

export const PostRunResponseSchema = z.object({
  ok: z.literal(true),
  runId: z.number().int().positive(),
  projectId: z.string().min(1),
});
```

## Config Schema Extension

Add three optional fields under `GwrkConfigSchema.server` in `src/utils/config.ts`:

```typescript
remoteUrl: z.string().min(1).optional(),
credentialFile: z.string().min(1).optional(),
credentialOrigin: z.string().min(1).optional(),
```

These values belong in `.gwrkrc.local.json` or `~/.gwrk/config.json`. Never commit secrets into `.gwrkrc.json`. Leaving scheme checks to `evaluateOutboundCredentialTarget` keeps local commands working while making sure `RemoteServerClient` fails closed with `HTTPS_REQUIRED` or `PROFILE_INVALID`.
