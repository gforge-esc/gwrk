/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type Database from "better-sqlite3";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { verifyEnrolledCheckout } from "../../adapters/git/project-id.js";
import { listOpenPrs } from "../../db/runs.js";
import {
  type PortfolioProjectSummary,
  ProjectsResponseSchema,
} from "../../domain/plan-api.js";
import { evaluateHttpProjectAccess } from "../../domain/slack-routing.js";
import type { ProjectRegistryPort } from "../../ports/store-port.js";
import type { DispatchQueue } from "../dispatch.js";
import { collectProjectPlanSummary } from "../plan-sync.js";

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

function isWithinRoot(root: string, target: string): boolean {
  const suffix = relative(root, target);
  return (
    suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix)
  );
}

/**
 * Counts ADR rows whose primary status is `Proposed` from `.gwrk/decisions/index.md`
 * confined inside `verifiedCheckoutRoot`.
 * Returns `null` when the checkout is unavailable or traversal is detected,
 * and `0` when the checkout has no decision index.
 */
export function countProposedAdrsFromCheckout(
  verifiedCheckoutRoot?: string,
): number | null {
  if (!verifiedCheckoutRoot) {
    return null;
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(verifiedCheckoutRoot);
  } catch {
    return null;
  }

  const candidateIndexPath = join(
    canonicalRoot,
    ".gwrk",
    "decisions",
    "index.md",
  );

  let resolvedIndexPath: string;
  try {
    resolvedIndexPath = realpathSync(candidateIndexPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return 0;
    }
    return null;
  }

  if (!isWithinRoot(canonicalRoot, resolvedIndexPath)) {
    return null;
  }

  let content: string;
  try {
    if (!statSync(resolvedIndexPath).isFile()) {
      return 0;
    }
    content = readFileSync(resolvedIndexPath, "utf-8");
  } catch {
    return null;
  }

  let proposedCount = 0;
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("| ADR-")) {
      continue;
    }
    const cells = line
      .replace(/^\s*\|/, "")
      .replace(/\|\s*$/, "")
      .split("|")
      .map((cell) => cell.trim());
    if (cells.length < 3) {
      continue;
    }
    const primaryStatus = cells[2].split("·")[0]?.trim() ?? "";
    if (primaryStatus === "Proposed") {
      proposedCount++;
    }
  }

  return proposedCount;
}

export async function projectsRoutes(
  server: FastifyInstance,
  options?: ProjectsRoutesOptions,
): Promise<void> {
  server.get("/api/projects", async (request, reply) => {
    const transport = options?.transport ?? "trusted_local";
    const principal = options?.resolvePrincipal?.(request);

    if (transport === "hosted" && !principal?.principalId) {
      return reply.status(401).send({
        ok: false,
        code: "REMOTE_AUTH_REQUIRED",
        error: "Hosted access requires a verified principal.",
      });
    }

    const allProjects = options?.registry?.listProjects() ?? [];
    const authorizedSummaries: PortfolioProjectSummary[] = [];

    for (const project of allProjects) {
      const roles =
        options?.registry?.listRoleBindings(project.projectId) ?? [];
      const decision = evaluateHttpProjectAccess({
        projects: [project],
        roles,
        requestedProject: project.projectId,
        localDefaultProjectId: options?.localDefaultProjectId,
        transport,
        principal,
        requiredAccess: "read",
      });

      if (!decision.ok) {
        continue;
      }

      const verifiedCheckoutRoot =
        verifyEnrolledCheckout(project, "mirrorPath") ??
        verifyEnrolledCheckout(project, "localRoot");

      const planSummary = await collectProjectPlanSummary(
        project.projectId,
        verifiedCheckoutRoot,
        options?.db,
      );

      const openInitiativeCount = planSummary
        ? planSummary.lifecycleCounts.PLANNED +
          planSummary.lifecycleCounts.SPECIFIED +
          planSummary.lifecycleCounts.DEFINED +
          planSummary.lifecycleCounts.IN_PROGRESS
        : 0;
      const totalInitiativeCount = planSummary?.lifecycleCounts.total ?? 0;
      const openPrCount = listOpenPrs(project.projectId, options?.db).length;
      const proposedAdrCount =
        countProposedAdrsFromCheckout(verifiedCheckoutRoot);
      const driftCount = planSummary ? planSummary.driftCount : null;
      const activeAgentCount = options?.queue
        ? options.queue.getActiveCount(project.projectId)
        : 0;

      authorizedSummaries.push({
        projectId: project.projectId,
        slug: project.slug,
        name: project.name,
        repoSlug: project.repoSlug,
        trunkBranch: project.trunkBranch,
        notificationPolicy: project.notificationPolicy ?? "full",
        openInitiativeCount,
        totalInitiativeCount,
        openPrCount,
        proposedAdrCount,
        driftCount,
        activeAgentCount,
      });
    }

    return reply.status(200).send(
      ProjectsResponseSchema.parse({
        projects: authorizedSummaries,
      }),
    );
  });
}
