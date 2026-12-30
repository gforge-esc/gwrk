/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import {
  closeSync,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type Database from "better-sqlite3";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { verifyEnrolledCheckout } from "../../adapters/git/project-id.js";
import {
  type RunRecord,
  finishRun,
  getProjectRunById,
  listProjectRuns,
  recordRun,
  startRun,
} from "../../db/runs.js";
import { redactAuthText } from "../../domain/auth-policy.js";
import {
  PostRunRequestSchema,
  PostRunResponseSchema,
  RUN_LOG_SNIPPET_MAX_CHARS,
  RunDetailResponseSchema,
  type RunSummary,
  RunsListResponseSchema,
  RunsQuerySchema,
} from "../../domain/plan-api.js";
import {
  type CommandAccessLevel,
  type RouteDenialCode,
  evaluateHttpProjectAccess,
} from "../../domain/slack-routing.js";
import type { ProjectRegistryPort } from "../../ports/store-port.js";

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

function isWithinRoot(root: string, target: string): boolean {
  const suffix = relative(root, target);
  return (
    suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix)
  );
}

function authorizeRunsRequest(
  request: FastifyRequest,
  requestedProject: string | undefined,
  requiredAccess: CommandAccessLevel,
  options?: RunsRoutesOptions,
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

function readBoundedRedactedLogSnippet(
  logFile: string | undefined,
  verifiedCheckoutRoot: string | undefined,
): string | null {
  if (!logFile || !verifiedCheckoutRoot) {
    return null;
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(verifiedCheckoutRoot);
  } catch {
    return null;
  }

  const candidatePath = isAbsolute(logFile)
    ? logFile
    : resolve(canonicalRoot, logFile);

  let resolvedLogPath: string;
  try {
    resolvedLogPath = realpathSync(candidatePath);
  } catch {
    return null;
  }

  if (!isWithinRoot(canonicalRoot, resolvedLogPath)) {
    return null;
  }

  let fd: number | undefined;
  try {
    fd = openSync(resolvedLogPath, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return null;
    }
    if (stat.size === 0) {
      return "";
    }

    // Read a 2x tail window before redaction so secrets spanning the 4 KiB cutoff are still stripped.
    const windowBytes = Math.min(stat.size, RUN_LOG_SNIPPET_MAX_CHARS * 2);
    const offset = stat.size - windowBytes;
    const buffer = Buffer.alloc(windowBytes);
    const bytesRead = readSync(fd, buffer, 0, windowBytes, offset);
    const raw = buffer.subarray(0, bytesRead).toString("utf-8");
    const redacted = redactAuthText(raw);
    return redacted.length > RUN_LOG_SNIPPET_MAX_CHARS
      ? redacted.slice(-RUN_LOG_SNIPPET_MAX_CHARS)
      : redacted;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore descriptor close errors on read-only log inspection.
      }
    }
  }
}

export async function runsRoutes(
  server: FastifyInstance,
  options?: RunsRoutesOptions,
): Promise<void> {
  server.get("/api/runs", async (request, reply) => {
    const requestedProject =
      readStringField(request.query, "projectId") ??
      readStringField(request.query, "project");
    const auth = authorizeRunsRequest(
      request,
      requestedProject,
      "read",
      options,
    );
    if (!auth.ok) {
      return reply.status(auth.status).send(auth.body);
    }

    const parsed = RunsQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        ok: false,
        code: "INVALID_REQUEST",
        error: parsed.error.issues.map((issue) => issue.message).join("; "),
      });
    }

    if (parsed.data.runId !== undefined) {
      const record = getProjectRunById(
        auth.projectId,
        parsed.data.runId,
        options?.db,
      );
      if (!record) {
        return reply.status(404).send({
          ok: false,
          code: "RUN_NOT_FOUND",
          error: "Run not found.",
        });
      }

      const logSnippet = readBoundedRedactedLogSnippet(
        record.log_file,
        auth.verifiedCheckoutRoot,
      );
      return reply.status(200).send(
        RunDetailResponseSchema.parse({
          projectId: auth.projectId,
          run: {
            ...toRunSummary(record),
            logSnippet,
          },
        }),
      );
    }

    const records = listProjectRuns(
      auth.projectId,
      {
        featureId: parsed.data.feature,
        limit: parsed.data.limit,
      },
      options?.db,
    );

    return reply.status(200).send(
      RunsListResponseSchema.parse({
        projectId: auth.projectId,
        runs: records.map(toRunSummary),
      }),
    );
  });

  server.post("/api/runs", async (request, reply) => {
    const requestedProject =
      readStringField(request.body, "projectId") ??
      readStringField(request.body, "project");
    const auth = authorizeRunsRequest(
      request,
      requestedProject,
      "operate",
      options,
    );
    if (!auth.ok) {
      return reply.status(auth.status).send(auth.body);
    }

    const parsed = PostRunRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        ok: false,
        code: "INVALID_REQUEST",
        error: parsed.error.issues.map((issue) => issue.message).join("; "),
      });
    }

    const data = parsed.data;

    const persistWork = Promise.resolve().then(() => {
      if (data.runId !== undefined) {
        const existing = getProjectRunById(
          auth.projectId,
          data.runId,
          options?.db,
        );
        if (!existing) {
          return { found: false as const };
        }

        finishRun(
          data.runId,
          {
            exit_code: data.exitCode,
            duration_s: data.durationS,
            gate_result: data.gateResult,
            review_verdict: data.reviewVerdict,
            finished_at: data.finishedAt,
            status: data.status,
            merge_commit_sha: data.mergeCommitSha,
            pr_number: data.prNumber,
            pr_url: data.prUrl,
            files_changed: data.filesChanged,
            lines_added: data.linesAdded,
            lines_deleted: data.linesDeleted,
            device_id: data.deviceId,
            hostname: data.hostname,
            tokens_in: data.tokensIn,
            tokens_out: data.tokensOut,
            cost_usd: data.costUsd,
          },
          options?.db,
        );
        return {
          found: true as const,
          statusCode: 200 as const,
          runId: data.runId,
        };
      }

      const runId =
        data.status === "running" && data.finishedAt === undefined
          ? startRun(
              {
                project_id: auth.projectId,
                feature_id: data.featureId,
                phase_id: data.phaseId,
                command: data.command,
                agent_backend: data.agentBackend,
                model: data.model,
                workflow: data.workflow,
                device_id: data.deviceId,
                hostname: data.hostname,
              },
              options?.db,
            )
          : recordRun(
              {
                project_id: auth.projectId,
                feature_id: data.featureId,
                phase_id: data.phaseId,
                command: data.command,
                agent_backend: data.agentBackend,
                model: data.model,
                workflow: data.workflow,
                attempt: data.attempt,
                started_at: data.startedAt,
                finished_at: data.finishedAt,
                exit_code: data.exitCode,
                duration_s: data.durationS,
                gate_result: data.gateResult,
                review_verdict: data.reviewVerdict,
                retry_reason: data.retryReason,
                files_changed: data.filesChanged,
                lines_added: data.linesAdded,
                lines_deleted: data.linesDeleted,
                pr_number: data.prNumber,
                pr_url: data.prUrl,
                status: data.status,
                merge_commit_sha: data.mergeCommitSha,
                device_id: data.deviceId,
                hostname: data.hostname,
                tokens_in: data.tokensIn,
                tokens_out: data.tokensOut,
                cost_usd: data.costUsd,
              },
              options?.db,
            );

      return {
        found: true as const,
        statusCode: 201 as const,
        runId,
      };
    });

    options?.trackWork?.(persistWork);
    const outcome = await persistWork;

    if (!outcome.found) {
      return reply.status(404).send({
        ok: false,
        code: "RUN_NOT_FOUND",
        error: "Run not found.",
      });
    }

    return reply.status(outcome.statusCode).send(
      PostRunResponseSchema.parse({
        ok: true,
        runId: outcome.runId,
        projectId: auth.projectId,
      }),
    );
  });
}
