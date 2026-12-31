/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { readFileSync, statSync } from "node:fs";
import type Database from "better-sqlite3";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  scopedFeatureDirectory,
  scopedFeaturePath,
} from "../../adapters/filesystem/scoped-feature.js";
import { repositoryGitEnv } from "../../adapters/git/process-env.js";
import { verifyEnrolledCheckout } from "../../adapters/git/project-id.js";
import { type GateResultRecord, getAllGateResults } from "../../db/gates.js";
import type { PlanFeature, PlanPhase } from "../../db/plan.js";
import { type RunRecord, listOpenPrs, listRuns } from "../../db/runs.js";
import {
  type CommitmentSummary,
  type InitiativePhaseDetail,
  type InitiativeTaskDetail,
  PlanCriticalResponseSchema,
  PlanFeatureDetailResponseSchema,
  type PlanFeatureSummary,
  PlanFeaturesQuerySchema,
  PlanFeaturesResponseSchema,
  PlanSyncRequestSchema,
  PlanSyncResponseSchema,
  PlanVerifyResponseSchema,
  PlanWavesQuerySchema,
  PlanWavesResponseSchema,
  type RunSummary,
} from "../../domain/plan-api.js";
import {
  type CommandAccessLevel,
  type RouteDenialCode,
  evaluateHttpProjectAccess,
} from "../../domain/slack-routing.js";
import type {
  PlanLifecycleCounts,
  PlanPhaseSummary,
} from "../../domain/slack-status.js";
import { DriftDetector } from "../../engine/drift-detector.js";
import { PlanSolver } from "../../engine/plan-solver.js";
import type { ProjectRegistryPort } from "../../ports/store-port.js";
import {
  detectDefaultBranch,
  syncTrunkForHarvestAsync,
} from "../../utils/git.js";
import {
  hydratePlanStoreIfEmpty,
  syncPlanStoreFromCheckout,
} from "../plan-sync.js";

const FEATURE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const OPEN_EXCLUDED_STATUSES = new Set([
  "SHIPPED",
  "DONE",
  "VERIFIED",
  "CLOSED",
]);
const AUTHORED_GATE_PATTERN = /^#\s*AUTHORED\b/m;
const RECENT_RUNS_LIMIT = 50;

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

interface RawTasksFile {
  phases?: Array<{
    id?: unknown;
    tasks?: Array<{
      id?: unknown;
      title?: unknown;
      status?: unknown;
      sp?: unknown;
    }>;
  }>;
}

function httpStatusForDenial(code: RouteDenialCode): number {
  switch (code) {
    case "REMOTE_AUTH_REQUIRED":
      return 401;
    case "UNAUTHORIZED_USER":
    case "INSUFFICIENT_ROLE":
    case "RUNNER_NOT_ALLOWED":
      return 403;
    case "UNKNOWN_PROJECT":
      return 404;
    default:
      return 400;
  }
}

function readStringField(source: unknown, key: string): string | undefined {
  if (!source || typeof source !== "object") {
    return undefined;
  }
  const value = (source as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function authorizePlanRequest(
  request: FastifyRequest,
  requestedProject: string | undefined,
  requiredAccess: CommandAccessLevel,
  options?: PlanRoutesOptions,
):
  | {
      ok: true;
      projectId: string;
      verifiedCheckoutRoot?: string;
    }
  | {
      ok: false;
      status: number;
      body: {
        ok: false;
        code: RouteDenialCode;
        error: string;
        candidateSlugs?: string[];
      };
    } {
  const enforceAccess = Boolean(
    options?.registry || options?.transport === "hosted",
  );

  if (!enforceAccess) {
    return {
      ok: true,
      projectId:
        requestedProject ?? options?.localDefaultProjectId ?? "default",
      verifiedCheckoutRoot: options?.verifiedCheckoutRoot,
    };
  }

  const projects = options?.registry?.listProjects() ?? [];
  const roles = projects.flatMap(
    (project) => options?.registry?.listRoleBindings(project.projectId) ?? [],
  );
  const decision = evaluateHttpProjectAccess({
    projects,
    roles,
    requestedProject,
    localDefaultProjectId: options?.localDefaultProjectId,
    transport: options?.transport ?? "trusted_local",
    principal: options?.resolvePrincipal?.(request),
    requiredAccess,
  });

  if (!decision.ok) {
    return {
      ok: false,
      status: httpStatusForDenial(decision.code),
      body: {
        ok: false,
        code: decision.code,
        error: decision.message,
        ...(decision.candidateSlugs
          ? { candidateSlugs: decision.candidateSlugs }
          : {}),
      },
    };
  }

  const verifiedCheckoutRoot =
    verifyEnrolledCheckout(decision.project, "mirrorPath") ??
    verifyEnrolledCheckout(decision.project, "localRoot");

  return {
    ok: true,
    projectId: decision.project.projectId,
    verifiedCheckoutRoot,
  };
}

function countLifecycleStatuses(
  features: ReadonlyArray<{ status: string }>,
): PlanLifecycleCounts {
  const counts: PlanLifecycleCounts = {
    SHIPPED: 0,
    IN_PROGRESS: 0,
    DEFINED: 0,
    SPECIFIED: 0,
    PLANNED: 0,
    CLOSED: 0,
    total: features.length,
  };

  for (const feature of features) {
    if (
      feature.status === "SHIPPED" ||
      feature.status === "DONE" ||
      feature.status === "VERIFIED"
    ) {
      counts.SHIPPED++;
    } else if (feature.status === "IN_PROGRESS") {
      counts.IN_PROGRESS++;
    } else if (feature.status === "DEFINED") {
      counts.DEFINED++;
    } else if (feature.status === "SPECIFIED") {
      counts.SPECIFIED++;
    } else if (feature.status === "CLOSED") {
      counts.CLOSED++;
    } else {
      counts.PLANNED++;
    }
  }

  return counts;
}

function toPhaseSummary(phase: PlanPhase): PlanPhaseSummary {
  return {
    id: phase.id,
    featureId: phase.feature_id,
    name: phase.name,
    spEstimate: phase.sp_estimate,
  };
}

function toFeatureSummary(
  feature: PlanFeature & { phases: PlanPhase[] },
): PlanFeatureSummary {
  return {
    id: feature.id,
    name: feature.name,
    status: feature.status,
    spTotal: feature.sp_total,
    phases: feature.phases.map((phase) => ({
      id: phase.id,
      featureId: phase.feature_id,
      name: phase.name,
      status: phase.status,
      health: phase.health,
      spEstimate: phase.sp_estimate,
      seq: phase.seq,
    })),
  };
}

function toRunSummary(record: RunRecord): RunSummary {
  return {
    id: record.id ?? 0,
    projectId: record.project_id ?? null,
    featureId: record.feature_id,
    phaseId: record.phase_id ?? null,
    command: record.command,
    agentBackend: record.agent_backend ?? null,
    model: record.model ?? null,
    workflow: record.workflow ?? null,
    attempt: record.attempt ?? null,
    startedAt: record.started_at ?? null,
    finishedAt: record.finished_at ?? null,
    exitCode: record.exit_code ?? null,
    durationS: record.duration_s ?? null,
    gateResult: record.gate_result ?? null,
    reviewVerdict: record.review_verdict ?? null,
    retryReason: record.retry_reason ?? null,
    filesChanged: record.files_changed ?? null,
    linesAdded: record.lines_added ?? null,
    linesDeleted: record.lines_deleted ?? null,
    prNumber: record.pr_number ?? null,
    prUrl: record.pr_url ?? null,
    status: record.status ?? null,
    mergeCommitSha: record.merge_commit_sha ?? null,
    deviceId: record.device_id ?? null,
    hostname: record.hostname ?? null,
    tokensIn: record.tokens_in ?? null,
    tokensOut: record.tokens_out ?? null,
    costUsd: record.cost_usd ?? null,
  };
}

function readTasksFile(featureDir?: string): RawTasksFile | null {
  if (!featureDir) {
    return null;
  }
  const tasksPath = scopedFeaturePath(featureDir, ".gwrk", "tasks.json");
  if (!tasksPath) {
    return null;
  }
  try {
    if (!statSync(tasksPath).isFile()) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(tasksPath, "utf-8"));
    return parsed && typeof parsed === "object"
      ? (parsed as RawTasksFile)
      : null;
  } catch {
    return null;
  }
}

function inspectGateFile(
  featureId: string,
  taskId: string,
  featureDir?: string,
): { path: string; exists: boolean; authored: boolean } {
  const displayPath = `specs/${featureId}/gates/${taskId}-gate.sh`;
  if (!featureDir) {
    return { path: displayPath, exists: false, authored: false };
  }
  const gatePath = scopedFeaturePath(featureDir, "gates", `${taskId}-gate.sh`);
  if (!gatePath) {
    return { path: displayPath, exists: false, authored: false };
  }
  try {
    if (!statSync(gatePath).isFile()) {
      return { path: displayPath, exists: false, authored: false };
    }
    const content = readFileSync(gatePath, "utf-8");
    return {
      path: displayPath,
      exists: true,
      authored: AUTHORED_GATE_PATTERN.test(content),
    };
  } catch {
    return { path: displayPath, exists: false, authored: false };
  }
}

function normalizeShortPhaseId(featureId: string, phaseId: string): string {
  const prefix = `${featureId}/`;
  return phaseId.startsWith(prefix) ? phaseId.slice(prefix.length) : phaseId;
}

function findGateExitCode(
  gateResults: readonly GateResultRecord[],
  featureId: string,
  phaseId: string,
  taskId: string,
): number | null {
  const shortPhaseId = normalizeShortPhaseId(featureId, phaseId);
  const matched = gateResults.find(
    (result) =>
      result.task_id === taskId &&
      (result.phase_id === phaseId ||
        result.phase_id === shortPhaseId ||
        normalizeShortPhaseId(featureId, result.phase_id) === shortPhaseId),
  );
  return matched ? matched.exit_code : null;
}

function buildPhaseDetails(
  featureId: string,
  phases: readonly PlanPhase[],
  tasksFile: RawTasksFile | null,
  gateResults: readonly GateResultRecord[],
  featureDir?: string,
): InitiativePhaseDetail[] {
  const rawPhases = Array.isArray(tasksFile?.phases) ? tasksFile.phases : [];

  return phases.map((phase) => {
    const shortPhaseId = normalizeShortPhaseId(featureId, phase.id);
    const matchedTaskPhase = rawPhases.find(
      (candidate) =>
        typeof candidate.id === "string" &&
        (candidate.id === phase.id ||
          candidate.id === shortPhaseId ||
          normalizeShortPhaseId(featureId, candidate.id) === shortPhaseId),
    );
    const rawTasks = Array.isArray(matchedTaskPhase?.tasks)
      ? matchedTaskPhase.tasks
      : [];

    const tasks: InitiativeTaskDetail[] = [];
    for (const rawTask of rawTasks) {
      if (typeof rawTask.id !== "string" || rawTask.id.length === 0) {
        continue;
      }
      const gateFile = inspectGateFile(featureId, rawTask.id, featureDir);
      const latestExitCode = findGateExitCode(
        gateResults,
        featureId,
        phase.id,
        rawTask.id,
      );
      const sp =
        typeof rawTask.sp === "number" &&
        Number.isFinite(rawTask.sp) &&
        rawTask.sp >= 0
          ? rawTask.sp
          : 0;
      const status =
        typeof rawTask.status === "string" && rawTask.status.length > 0
          ? rawTask.status
          : "open";
      const title =
        typeof rawTask.title === "string" ? rawTask.title : rawTask.id;

      tasks.push({
        id: rawTask.id,
        title,
        status,
        sp,
        gate: {
          ...gateFile,
          latestExitCode,
        },
      });
    }

    return {
      id: phase.id,
      name: phase.name,
      status: phase.status,
      health: phase.health,
      spEstimate: phase.sp_estimate,
      seq: phase.seq,
      tasks,
    };
  });
}

function inspectCommitments(
  featureId: string,
  featureDir?: string,
): CommitmentSummary[] {
  const checkPath = (kind: "file" | "dir", ...parts: string[]): boolean => {
    if (!featureDir) {
      return false;
    }
    const resolved = scopedFeaturePath(featureDir, ...parts);
    if (!resolved) {
      return false;
    }
    try {
      const stat = statSync(resolved);
      return kind === "file" ? stat.isFile() : stat.isDirectory();
    } catch {
      return false;
    }
  };

  return [
    {
      kind: "spec",
      path: `specs/${featureId}/spec.md`,
      exists: checkPath("file", "spec.md"),
    },
    {
      kind: "plan",
      path: `specs/${featureId}/plan.md`,
      exists: checkPath("file", "plan.md"),
    },
    {
      kind: "tasks",
      path: `specs/${featureId}/.gwrk/tasks.json`,
      exists: checkPath("file", ".gwrk", "tasks.json"),
    },
    {
      kind: "contracts",
      path: `specs/${featureId}/contracts`,
      exists: checkPath("dir", "contracts"),
    },
    {
      kind: "gates",
      path: `specs/${featureId}/gates`,
      exists: checkPath("dir", "gates"),
    },
  ];
}

export async function planRoutes(
  server: FastifyInstance,
  options?: PlanRoutesOptions,
): Promise<void> {
  server.get("/api/plan/features", async (request, reply) => {
    const requestedProject =
      readStringField(request.query, "projectId") ??
      readStringField(request.query, "project");
    const auth = authorizePlanRequest(
      request,
      requestedProject,
      "read",
      options,
    );
    if (!auth.ok) {
      return reply.status(auth.status).send(auth.body);
    }

    const parsed = PlanFeaturesQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        ok: false,
        code: "INVALID_REQUEST",
        error: parsed.error.issues.map((issue) => issue.message).join("; "),
      });
    }

    const store = hydratePlanStoreIfEmpty(
      auth.projectId,
      auth.verifiedCheckoutRoot,
      options?.db,
    );
    const planStatus = store.getPlanStatus();
    const lifecycleCounts = countLifecycleStatuses(planStatus.features);
    const queryNeedle = parsed.data.q?.trim().toLowerCase() ?? "";

    const filtered = planStatus.features.filter((feature) => {
      if (parsed.data.stage === "open") {
        if (OPEN_EXCLUDED_STATUSES.has(feature.status)) {
          return false;
        }
      } else if (parsed.data.stage !== "all") {
        if (feature.status !== parsed.data.stage) {
          return false;
        }
      }

      if (queryNeedle.length > 0) {
        const matchesId = feature.id.toLowerCase().includes(queryNeedle);
        const matchesName = feature.name.toLowerCase().includes(queryNeedle);
        if (!matchesId && !matchesName) {
          return false;
        }
      }

      return true;
    });

    return reply.status(200).send(
      PlanFeaturesResponseSchema.parse({
        projectId: auth.projectId,
        features: filtered.map(toFeatureSummary),
        lifecycleCounts,
      }),
    );
  });

  server.get<{ Params: { featureId: string } }>(
    "/api/plan/features/:featureId",
    async (request, reply) => {
      const requestedProject =
        readStringField(request.query, "projectId") ??
        readStringField(request.query, "project");
      const auth = authorizePlanRequest(
        request,
        requestedProject,
        "read",
        options,
      );
      if (!auth.ok) {
        return reply.status(auth.status).send(auth.body);
      }

      const featureId = request.params?.featureId ?? "";
      if (!FEATURE_ID_PATTERN.test(featureId)) {
        return reply.status(404).send({
          ok: false,
          code: "FEATURE_NOT_FOUND",
          error: "Feature not found.",
        });
      }

      const store = hydratePlanStoreIfEmpty(
        auth.projectId,
        auth.verifiedCheckoutRoot,
        options?.db,
      );
      const planStatus = store.getPlanStatus();
      const matchedFeature = planStatus.features.find(
        (feature) => feature.id === featureId,
      );
      if (!matchedFeature) {
        return reply.status(404).send({
          ok: false,
          code: "FEATURE_NOT_FOUND",
          error: `Feature '${featureId}' not found.`,
        });
      }

      const featureDir = auth.verifiedCheckoutRoot
        ? scopedFeatureDirectory(auth.verifiedCheckoutRoot, featureId)
        : undefined;
      const tasksFile = readTasksFile(featureDir);
      const gateResults = getAllGateResults(
        featureId,
        auth.projectId,
        options?.db,
      );
      const phases = buildPhaseDetails(
        featureId,
        matchedFeature.phases,
        tasksFile,
        gateResults,
        featureDir,
      );
      const commitments = inspectCommitments(featureId, featureDir);
      const openPrs = listOpenPrs(auth.projectId, options?.db)
        .filter((pr) => pr.feature_id === featureId)
        .map((pr) => ({
          featureId: pr.feature_id,
          phaseId: pr.phase_id,
          prNumber: pr.pr_number,
          prUrl: pr.pr_url,
        }));
      const recentRuns = listRuns(featureId, auth.projectId, options?.db)
        .filter((run) => typeof run.id === "number" && run.id > 0)
        .slice(0, RECENT_RUNS_LIMIT)
        .map(toRunSummary);

      return reply.status(200).send(
        PlanFeatureDetailResponseSchema.parse({
          projectId: auth.projectId,
          feature: toFeatureSummary(matchedFeature),
          phases,
          commitments,
          openPrs,
          recentRuns,
        }),
      );
    },
  );

  server.get("/api/plan/waves", async (request, reply) => {
    const requestedProject =
      readStringField(request.query, "projectId") ??
      readStringField(request.query, "project");
    const auth = authorizePlanRequest(
      request,
      requestedProject,
      "read",
      options,
    );
    if (!auth.ok) {
      return reply.status(auth.status).send(auth.body);
    }

    const parsed = PlanWavesQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        ok: false,
        code: "INVALID_REQUEST",
        error: parsed.error.issues.map((issue) => issue.message).join("; "),
      });
    }

    const store = hydratePlanStoreIfEmpty(
      auth.projectId,
      auth.verifiedCheckoutRoot,
      options?.db,
    );
    const planStatus = store.getPlanStatus();
    const allPhases = planStatus.features.flatMap((feature) => feature.phases);
    const solver = new PlanSolver(
      planStatus.features,
      allPhases,
      planStatus.edges,
    );
    const includeAll = parsed.data.all === "true";

    try {
      solver.validate();
      const rawWaves = includeAll
        ? solver.getTopologicalWaves()
        : solver.getRemainingWaves();
      const waves = rawWaves.map((wave) => wave.map(toPhaseSummary));
      return reply.status(200).send(
        PlanWavesResponseSchema.parse({
          projectId: auth.projectId,
          all: includeAll,
          waves,
        }),
      );
    } catch (error) {
      return reply.status(409).send({
        ok: false,
        code: "PLAN_CYCLE_DETECTED",
        error:
          error instanceof Error ? error.message : "Dependency cycle detected",
      });
    }
  });

  server.get("/api/plan/critical", async (request, reply) => {
    const requestedProject =
      readStringField(request.query, "projectId") ??
      readStringField(request.query, "project");
    const auth = authorizePlanRequest(
      request,
      requestedProject,
      "read",
      options,
    );
    if (!auth.ok) {
      return reply.status(auth.status).send(auth.body);
    }

    const store = hydratePlanStoreIfEmpty(
      auth.projectId,
      auth.verifiedCheckoutRoot,
      options?.db,
    );
    const planStatus = store.getPlanStatus();
    const allPhases = planStatus.features.flatMap((feature) => feature.phases);
    const solver = new PlanSolver(
      planStatus.features,
      allPhases,
      planStatus.edges,
    );

    try {
      const { path: criticalPath, warnings } = solver.getCriticalPath();
      return reply.status(200).send(
        PlanCriticalResponseSchema.parse({
          projectId: auth.projectId,
          path: criticalPath.map(toPhaseSummary),
          warnings,
        }),
      );
    } catch (error) {
      return reply.status(409).send({
        ok: false,
        code: "PLAN_CYCLE_DETECTED",
        error:
          error instanceof Error ? error.message : "Dependency cycle detected",
      });
    }
  });

  server.get("/api/plan/verify", async (request, reply) => {
    const requestedProject =
      readStringField(request.query, "projectId") ??
      readStringField(request.query, "project");
    const auth = authorizePlanRequest(
      request,
      requestedProject,
      "read",
      options,
    );
    if (!auth.ok) {
      return reply.status(auth.status).send(auth.body);
    }

    const store = hydratePlanStoreIfEmpty(
      auth.projectId,
      auth.verifiedCheckoutRoot,
      options?.db,
    );
    const planStatus = store.getPlanStatus();
    const allPhases = planStatus.features.flatMap((feature) => feature.phases);
    const solver = new PlanSolver(
      planStatus.features,
      allPhases,
      planStatus.edges,
    );
    const detector = new DriftDetector({
      features: planStatus.features,
      phases: allPhases,
    });

    const results = auth.verifiedCheckoutRoot
      ? detector.verify(auth.verifiedCheckoutRoot)
      : [];
    const inversions = solver.getStatusInversions();
    const driftCount = results.filter((item) => item.status !== "CLEAN").length;

    return reply.status(200).send(
      PlanVerifyResponseSchema.parse({
        projectId: auth.projectId,
        results,
        inversions,
        driftCount,
      }),
    );
  });

  server.post("/api/plan/sync", async (request, reply) => {
    const requestedProject =
      readStringField(request.body, "projectId") ??
      readStringField(request.body, "project");
    const auth = authorizePlanRequest(
      request,
      requestedProject,
      "operate",
      options,
    );
    if (!auth.ok) {
      return reply.status(auth.status).send(auth.body);
    }

    const parsed = PlanSyncRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        ok: false,
        code: "INVALID_REQUEST",
        error: parsed.error.issues.map((issue) => issue.message).join("; "),
      });
    }

    if (!auth.verifiedCheckoutRoot) {
      return reply.status(409).send({
        ok: false,
        code: "CHECKOUT_UNAVAILABLE",
        error: "Verified checkout is unavailable for plan sync.",
      });
    }

    const checkoutRoot = auth.verifiedCheckoutRoot;
    const trunkBranch =
      options?.registry?.getProject(auth.projectId)?.trunkBranch ??
      detectDefaultBranch(checkoutRoot, "develop");
    const syncWork = (async () => {
      const trunkSync = await syncTrunkForHarvestAsync(
        checkoutRoot,
        trunkBranch,
        repositoryGitEnv(checkoutRoot),
      );
      if (trunkSync.status === "failed") {
        return { trunkSync, sync: null };
      }
      const sync = syncPlanStoreFromCheckout(
        auth.projectId,
        checkoutRoot,
        options?.db,
      );
      return { trunkSync, sync };
    })();
    options?.trackWork?.(syncWork);
    const { trunkSync, sync } = await syncWork;

    if (trunkSync.status === "failed") {
      return reply
        .status(trunkSync.reason === "fetch_failed" ? 502 : 409)
        .send({
          ok: false,
          code: "TRUNK_SYNC_FAILED",
          reason: trunkSync.reason,
          error: trunkSync.message,
          commit: trunkSync.commit ?? null,
        });
    }

    if (!sync) {
      return reply.status(409).send({
        ok: false,
        code: "CHECKOUT_UNAVAILABLE",
        error: "Verified checkout has no specs directory for plan sync.",
      });
    }

    return reply.status(200).send(
      PlanSyncResponseSchema.parse({
        ok: true,
        projectId: auth.projectId,
        ...(trunkSync.commit ? { commit: trunkSync.commit } : {}),
        sync,
      }),
    );
  });
}
