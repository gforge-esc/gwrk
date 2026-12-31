/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { z } from "zod";
import {
  PlanLifecycleCountsSchema,
  PlanPhaseSummarySchema,
  PlanStatusInversionSchema,
  PlanSyncCountsSchema,
} from "./slack-status.js";

export const RUN_LOG_SNIPPET_MAX_CHARS = 4096 as const;
export const RUNS_LIST_DEFAULT_LIMIT = 50 as const;
export const RUNS_LIST_MAX_LIMIT = 200 as const;
export const DECISION_FINDINGS_MAX_ITEMS = 100 as const;

export const NotificationPolicySchema = z.enum(["full", "metadata-only"]);
export type NotificationPolicy = z.infer<typeof NotificationPolicySchema>;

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
export type PortfolioProjectSummary = z.infer<
  typeof PortfolioProjectSummarySchema
>;

export const ProjectsResponseSchema = z.object({
  projects: z.array(PortfolioProjectSummarySchema),
});
export type ProjectsResponse = z.infer<typeof ProjectsResponseSchema>;

export const RunsQuerySchema = z.object({
  project: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  feature: z.string().min(1).optional(),
  runId: z.coerce.number().int().positive().optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(RUNS_LIST_MAX_LIMIT)
    .default(RUNS_LIST_DEFAULT_LIMIT),
});
export type RunsQuery = z.infer<typeof RunsQuerySchema>;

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
export type RunSummary = z.infer<typeof RunSummarySchema>;

export const RunDetailSchema = RunSummarySchema.extend({
  logSnippet: z.string().max(RUN_LOG_SNIPPET_MAX_CHARS).nullable(),
});
export type RunDetail = z.infer<typeof RunDetailSchema>;

export const RunsListResponseSchema = z.object({
  projectId: z.string().min(1),
  runs: z.array(RunSummarySchema),
});
export type RunsListResponse = z.infer<typeof RunsListResponseSchema>;

export const RunDetailResponseSchema = z.object({
  projectId: z.string().min(1),
  run: RunDetailSchema,
});
export type RunDetailResponse = z.infer<typeof RunDetailResponseSchema>;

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
export type PostRunRequest = z.infer<typeof PostRunRequestSchema>;

export const PostRunResponseSchema = z.object({
  ok: z.literal(true),
  runId: z.number().int().positive(),
  projectId: z.string().min(1),
});
export type PostRunResponse = z.infer<typeof PostRunResponseSchema>;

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
export type PlanStageFilter = z.infer<typeof PlanStageFilterSchema>;

export const PlanFeaturesQuerySchema = z.object({
  project: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  stage: PlanStageFilterSchema.default("all"),
  q: z.string().optional(),
});
export type PlanFeaturesQuery = z.infer<typeof PlanFeaturesQuerySchema>;

export const PlanFeaturePhaseRowSchema = z.object({
  id: z.string().min(1),
  featureId: z.string().min(1),
  name: z.string(),
  status: z.string().min(1),
  health: z.string(),
  spEstimate: z.number().nonnegative(),
  seq: z.number().int().nonnegative(),
});
export type PlanFeaturePhaseRow = z.infer<typeof PlanFeaturePhaseRowSchema>;

export const PlanFeatureSummarySchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  status: z.string().min(1),
  spTotal: z.number().nonnegative(),
  phases: z.array(PlanFeaturePhaseRowSchema),
});
export type PlanFeatureSummary = z.infer<typeof PlanFeatureSummarySchema>;

export const PlanFeaturesResponseSchema = z.object({
  projectId: z.string().min(1),
  features: z.array(PlanFeatureSummarySchema),
  lifecycleCounts: PlanLifecycleCountsSchema,
});
export type PlanFeaturesResponse = z.infer<typeof PlanFeaturesResponseSchema>;

export const GateMetadataSchema = z.object({
  path: z.string().min(1),
  exists: z.boolean(),
  authored: z.boolean(),
  latestExitCode: z.number().int().nullable(),
});
export type GateMetadata = z.infer<typeof GateMetadataSchema>;

export const InitiativeTaskDetailSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  status: z.string().min(1),
  sp: z.number().nonnegative(),
  gate: GateMetadataSchema,
});
export type InitiativeTaskDetail = z.infer<typeof InitiativeTaskDetailSchema>;

export const InitiativePhaseDetailSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  status: z.string().min(1),
  health: z.string(),
  spEstimate: z.number().nonnegative(),
  seq: z.number().int().nonnegative(),
  tasks: z.array(InitiativeTaskDetailSchema),
});
export type InitiativePhaseDetail = z.infer<typeof InitiativePhaseDetailSchema>;

export const CommitmentSummarySchema = z.object({
  kind: z.enum(["spec", "plan", "tasks", "contracts", "gates"]),
  path: z.string().min(1),
  exists: z.boolean(),
});
export type CommitmentSummary = z.infer<typeof CommitmentSummarySchema>;

export const OpenPrItemSchema = z.object({
  featureId: z.string().min(1),
  phaseId: z.string().nullable(),
  prNumber: z.number().int().positive(),
  prUrl: z.string().nullable(),
});
export type OpenPrItem = z.infer<typeof OpenPrItemSchema>;

export const PlanFeatureDetailResponseSchema = z.object({
  projectId: z.string().min(1),
  feature: PlanFeatureSummarySchema,
  phases: z.array(InitiativePhaseDetailSchema),
  commitments: z.array(CommitmentSummarySchema),
  openPrs: z.array(OpenPrItemSchema),
  recentRuns: z.array(RunSummarySchema),
});
export type PlanFeatureDetailResponse = z.infer<
  typeof PlanFeatureDetailResponseSchema
>;

export const PlanWavesQuerySchema = z.object({
  project: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  all: z.enum(["true", "false"]).optional(),
});
export type PlanWavesQuery = z.infer<typeof PlanWavesQuerySchema>;

export const PlanWavesResponseSchema = z.object({
  projectId: z.string().min(1),
  all: z.boolean(),
  waves: z.array(z.array(PlanPhaseSummarySchema)),
});
export type PlanWavesResponse = z.infer<typeof PlanWavesResponseSchema>;

export const PlanCriticalResponseSchema = z.object({
  projectId: z.string().min(1),
  path: z.array(PlanPhaseSummarySchema),
  warnings: z.array(z.string()),
});
export type PlanCriticalResponse = z.infer<typeof PlanCriticalResponseSchema>;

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
export type PlanDriftItem = z.infer<typeof PlanDriftItemSchema>;

export const PlanVerifyResponseSchema = z.object({
  projectId: z.string().min(1),
  results: z.array(PlanDriftItemSchema),
  inversions: z.array(PlanStatusInversionSchema),
  driftCount: z.number().int().nonnegative(),
});
export type PlanVerifyResponse = z.infer<typeof PlanVerifyResponseSchema>;

export const PlanSyncRequestSchema = z
  .object({
    project: z.string().min(1).optional(),
    projectId: z.string().min(1).optional(),
  })
  .strict();
export type PlanSyncRequest = z.infer<typeof PlanSyncRequestSchema>;

export const PlanSyncResponseSchema = z.object({
  ok: z.literal(true),
  projectId: z.string().min(1),
  commit: z.string().min(1).optional(),
  sync: PlanSyncCountsSchema,
});
export type PlanSyncResponse = z.infer<typeof PlanSyncResponseSchema>;

export const DecisionStatusFilterSchema = z.enum([
  "all",
  "Proposed",
  "Decided",
]);
export type DecisionStatusFilter = z.infer<typeof DecisionStatusFilterSchema>;

export const DecisionsQuerySchema = z.object({
  project: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  status: DecisionStatusFilterSchema.default("all"),
});
export type DecisionsQuery = z.infer<typeof DecisionsQuerySchema>;

export const DecisionRowSchema = z.object({
  id: z.string().min(1),
  scope: z.string(),
  status: z.string().min(1),
  constraint: z.string(),
});
export type DecisionRow = z.infer<typeof DecisionRowSchema>;

export const DecisionIndexCheckSchema = z.object({
  ok: z.boolean(),
  divergent: z.array(z.string()),
  message: z.string().nullable(),
});
export type DecisionIndexCheck = z.infer<typeof DecisionIndexCheckSchema>;

export const DecisionCitationFindingSchema = z.object({
  file: z.string().min(1),
  line: z.number().int().positive(),
  assertion: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  message: z.string().min(1),
});
export type DecisionCitationFinding = z.infer<
  typeof DecisionCitationFindingSchema
>;

export const DecisionCitationSummarySchema = z.object({
  ok: z.boolean(),
  findingCount: z.number().int().nonnegative(),
  findings: z
    .array(DecisionCitationFindingSchema)
    .max(DECISION_FINDINGS_MAX_ITEMS),
});
export type DecisionCitationSummary = z.infer<
  typeof DecisionCitationSummarySchema
>;

export const DecisionsResponseSchema = z.object({
  projectId: z.string().min(1),
  rows: z.array(DecisionRowSchema),
  hash: z.string().nullable(),
  indexCheck: DecisionIndexCheckSchema,
  citationSummary: DecisionCitationSummarySchema,
});
export type DecisionsResponse = z.infer<typeof DecisionsResponseSchema>;
