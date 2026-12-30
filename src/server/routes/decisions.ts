/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import fs from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { resolveAdrPathInCheckout } from "../../adapters/filesystem/adr-checkout.js";
import { verifyEnrolledCheckout } from "../../adapters/git/project-id.js";
import {
  DECISION_FINDINGS_MAX_ITEMS,
  DecisionsQuerySchema,
  DecisionsResponseSchema,
} from "../../domain/plan-api.js";
import {
  type RouteDenialCode,
  evaluateHttpProjectAccess,
} from "../../domain/slack-routing.js";
import { checkCitations } from "../../engine/adr-check.js";
import { buildIndex, checkIndex } from "../../engine/adr-index.js";
import { parseCorpus } from "../../engine/adr-parser.js";
import type { ProjectRegistryPort } from "../../ports/store-port.js";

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

function authorizeDecisionsRequest(
  request: FastifyRequest,
  requestedProject: string | undefined,
  options?: DecisionsRoutesOptions,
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
    requiredAccess: "read",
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

function emptyDecisionsPayload(projectId: string) {
  return DecisionsResponseSchema.parse({
    projectId,
    rows: [],
    hash: null,
    indexCheck: { ok: true, divergent: [], message: null },
    citationSummary: { ok: true, findingCount: 0, findings: [] },
  });
}

async function resolveConfinedDecisionsDir(
  canonicalCheckout: string,
): Promise<string | null> {
  const candidate = path.join(canonicalCheckout, "docs", "decisions");
  const exists = await fs.lstat(candidate).then(
    () => true,
    () => false,
  );
  if (!exists) {
    return null;
  }

  try {
    const resolved = await resolveAdrPathInCheckout(
      canonicalCheckout,
      candidate,
    );
    const stat = await fs.stat(resolved);
    return stat.isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

export async function decisionsRoutes(
  server: FastifyInstance,
  options?: DecisionsRoutesOptions,
): Promise<void> {
  server.get("/api/decisions", async (request, reply) => {
    const requestedProject =
      readStringField(request.query, "projectId") ??
      readStringField(request.query, "project");
    const auth = authorizeDecisionsRequest(request, requestedProject, options);
    if (!auth.ok) {
      return reply.status(auth.status).send(auth.body);
    }

    const parsed = DecisionsQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        ok: false,
        code: "INVALID_REQUEST",
        error: parsed.error.issues.map((issue) => issue.message).join("; "),
      });
    }

    if (!auth.verifiedCheckoutRoot) {
      return reply.status(200).send(emptyDecisionsPayload(auth.projectId));
    }

    const canonicalCheckout = await fs
      .realpath(auth.verifiedCheckoutRoot)
      .catch(() => null);
    if (!canonicalCheckout) {
      return reply.status(200).send(emptyDecisionsPayload(auth.projectId));
    }

    const decisionsDir = await resolveConfinedDecisionsDir(canonicalCheckout);
    if (!decisionsDir) {
      return reply.status(200).send(emptyDecisionsPayload(auth.projectId));
    }

    const dirEntries = await fs
      .readdir(decisionsDir, { withFileTypes: true })
      .catch(() => []);
    for (const entry of dirEntries) {
      if (!/^ADR-\d{3}-.*\.md$/.test(entry.name)) {
        continue;
      }
      await resolveAdrPathInCheckout(
        canonicalCheckout,
        path.join(decisionsDir, entry.name),
      );
    }

    const indexPath = path.join(
      canonicalCheckout,
      ".gwrk",
      "decisions",
      "index.md",
    );
    const hasIndexFile = await fs.lstat(indexPath).then(
      () => true,
      () => false,
    );
    if (hasIndexFile) {
      await resolveAdrPathInCheckout(canonicalCheckout, indexPath);
    }

    const records = await parseCorpus(decisionsDir);

    const index = buildIndex(records);
    const indexCheck = await checkIndex(canonicalCheckout, records);
    const findings = await checkCitations(
      canonicalCheckout,
      records,
      canonicalCheckout,
    );

    const statusFilter = parsed.data.status;
    const filteredRows =
      statusFilter === "all"
        ? index.rows
        : index.rows.filter((row) => {
            const primary = row.status.split("·")[0]?.trim() ?? "";
            return primary === statusFilter;
          });

    return reply.status(200).send(
      DecisionsResponseSchema.parse({
        projectId: auth.projectId,
        rows: filteredRows,
        hash: index.hash,
        indexCheck,
        citationSummary: {
          ok: findings.length === 0,
          findingCount: findings.length,
          findings: findings.slice(0, DECISION_FINDINGS_MAX_ITEMS),
        },
      }),
    );
  });
}
