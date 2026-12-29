/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import type Database from "better-sqlite3";
import { scopedSpecsDirectory } from "../adapters/filesystem/scoped-feature.js";
import { repositoryGitEnv } from "../adapters/git/process-env.js";
import type {
  PlanLifecycleCounts,
  PlanPhaseSummary,
  PlanStatusSummary,
  PlanSyncCounts,
} from "../domain/slack-status.js";
import { PlanSolver } from "../engine/plan-solver.js";
import { PlanStore } from "../engine/plan-store.js";
import { scanReadiness } from "../engine/readiness-scanner.js";

const DEFINITION_RANK: Record<string, number> = {
  PLANNED: 0,
  SPECIFIED: 1,
  DEFINED: 2,
};

const TERMINAL_PHASE_STATUSES = new Set([
  "DONE",
  "SHIPPED",
  "VERIFIED",
  "CLOSED",
]);

function toPhaseSummary(phase: {
  id: string;
  feature_id: string;
  name: string;
  sp_estimate: number;
}): PlanPhaseSummary {
  return {
    id: phase.id,
    featureId: phase.feature_id,
    name: phase.name,
    spEstimate: phase.sp_estimate,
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

function computeDriftCount(
  features: ReadonlyArray<{
    id: string;
    status: string;
    phases: ReadonlyArray<{ id: string; status: string; seq: number }>;
  }>,
  specsDir: string,
): number | null {
  try {
    const readiness = scanReadiness(specsDir);
    let driftCount = 0;

    const graphById = new Map(features.map((f) => [f.id, f]));
    const diskIds = new Set(readiness.map((r) => r.featureId));

    for (const disk of readiness) {
      const graphFeature = graphById.get(disk.featureId);
      if (!graphFeature) {
        driftCount++;
        continue;
      }

      const graphRank = DEFINITION_RANK[graphFeature.status];
      const diskRank = DEFINITION_RANK[disk.status];
      if (
        graphRank !== undefined &&
        diskRank !== undefined &&
        diskRank > graphRank
      ) {
        driftCount++;
      }

      if (disk.phases.length > 0) {
        const diskPhaseIds = new Set(
          disk.phases.map(
            (p) =>
              `${disk.featureId}/phase-${String(p.number).padStart(2, "0")}`,
          ),
        );
        const graphPhaseIds = new Set(graphFeature.phases.map((p) => p.id));

        for (const diskPhaseId of diskPhaseIds) {
          if (!graphPhaseIds.has(diskPhaseId)) {
            driftCount++;
          }
        }
        for (const graphPhase of graphFeature.phases) {
          if (!diskPhaseIds.has(graphPhase.id)) {
            driftCount++;
          }
        }
      }

      if (disk.hasTasks) {
        const shippedSeqs = new Set(disk.shippedPhaseSeqs ?? []);
        for (const graphPhase of graphFeature.phases) {
          if (
            TERMINAL_PHASE_STATUSES.has(graphPhase.status) &&
            !shippedSeqs.has(graphPhase.seq)
          ) {
            driftCount++;
          }
        }
      }
    }

    for (const feature of features) {
      if (feature.id.startsWith("F")) continue;
      if (!diskIds.has(feature.id)) {
        driftCount++;
      }
    }

    return driftCount;
  } catch {
    return null;
  }
}

export function hydratePlanStoreIfEmpty(
  projectId: string,
  verifiedCheckoutRoot?: string,
  db?: Database.Database,
): PlanStore {
  const store = new PlanStore(projectId, db);
  if (!store.isEmpty() || !verifiedCheckoutRoot) {
    return store;
  }

  const specsDir = scopedSpecsDirectory(verifiedCheckoutRoot);
  if (!specsDir) {
    return store;
  }

  try {
    store.initFromSpecs(specsDir);
  } catch {
    // Non-fatal on read paths: degrade gracefully if specs cannot be parsed.
  }
  return store;
}

export function syncPlanStoreFromCheckout(
  projectId: string,
  verifiedCheckoutRoot: string,
  db?: Database.Database,
): PlanSyncCounts | null {
  const specsDir = scopedSpecsDirectory(verifiedCheckoutRoot);
  if (!specsDir) {
    return null;
  }

  const store = new PlanStore(projectId, db);
  return store.initFromSpecs(specsDir);
}

export function readShortTrunkSha(
  verifiedCheckoutRoot?: string,
  env?: NodeJS.ProcessEnv,
): string | undefined {
  if (!verifiedCheckoutRoot) {
    return undefined;
  }

  try {
    const stdout = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], {
      cwd: verifiedCheckoutRoot,
      env: env ?? repositoryGitEnv(verifiedCheckoutRoot),
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    });
    const sha = stdout.trim();
    return sha.length > 0 ? sha : undefined;
  } catch {
    return undefined;
  }
}

export async function collectProjectPlanSummary(
  projectId: string,
  verifiedCheckoutRoot?: string,
  db?: Database.Database,
): Promise<PlanStatusSummary | undefined> {
  const store = hydratePlanStoreIfEmpty(projectId, verifiedCheckoutRoot, db);
  if (store.isEmpty()) {
    return undefined;
  }

  const status = store.getPlanStatus();
  const allPhases = status.features.flatMap((f) => f.phases);
  const solver = new PlanSolver(status.features, allPhases, status.edges);

  const lifecycleCounts = countLifecycleStatuses(status.features);
  const activePhases = allPhases
    .filter((p) => p.status === "IN_PROGRESS")
    .map(toPhaseSummary);

  let readyQueue: PlanPhaseSummary[] = [];
  try {
    solver.validate();
    readyQueue = solver.getReadyQueue().map(toPhaseSummary);
  } catch {
    readyQueue = [];
  }

  const statusInversions = solver.getStatusInversions();
  const pendingProposalCount = store
    .listProposals()
    .filter((p) => p.status === "PENDING").length;

  const specsDir = verifiedCheckoutRoot
    ? scopedSpecsDirectory(verifiedCheckoutRoot)
    : undefined;
  const driftCount = specsDir
    ? computeDriftCount(status.features, specsDir)
    : null;

  return {
    lifecycleCounts,
    activePhases,
    readyQueue,
    statusInversions,
    pendingProposalCount,
    driftCount,
  };
}
