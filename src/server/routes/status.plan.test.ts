/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { repositoryGitEnv } from "../../adapters/git/process-env.js";
import { resolveProjectId } from "../../adapters/git/project-id.js";
import { createSqliteProjectRegistryAdapter } from "../../adapters/sqlite/index.js";
import { openDatabase } from "../../db/index.js";
import type { EnrolledProject } from "../../domain/project-registry.js";
import { PlanStore } from "../../engine/plan-store.js";
import type {
  DurableOperationsStatus,
  HarvestCursor,
  OperationsStorePort,
} from "../../ports/operations-port.js";
import type { DispatchQueue } from "../dispatch.js";
import type { LifecycleMonitor } from "../lifecycle.js";
import type { SystemMonitor } from "../monitor.js";
import type { NetworkMonitor } from "../network.js";
import type { SandboxManager } from "../sandbox.js";
import { statusRoutes } from "./status.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function initGitRepo(dir: string, repoSlug: string): string {
  mkdirSync(dir, { recursive: true });
  const root = realpathSync(dir);
  const env = {
    ...repositoryGitEnv(root),
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  execFileSync("git", ["init", "--quiet", "--initial-branch=main"], {
    cwd: root,
    env,
  });
  execFileSync(
    "git",
    ["remote", "add", "origin", `https://github.com/${repoSlug}.git`],
    { cwd: root, env },
  );
  return root;
}

function writeFeature(
  repoRoot: string,
  featureId: string,
  phaseTitle: string,
  sp: number,
): void {
  const dir = join(repoRoot, "specs", featureId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "spec.md"), `# Spec ${featureId}\n`);
  writeFileSync(
    join(dir, "plan.md"),
    `# Plan ${featureId}\n\n### Phase 1: ${phaseTitle} (${sp} SP)\n`,
  );
}

function mockDeps() {
  const monitor = {
    getResources: vi
      .fn()
      .mockReturnValue({ cpuPercent: 11, memPercent: 22, diskFreeGb: 55 }),
  } as unknown as SystemMonitor;
  const lifecycle = {
    getStatus: vi.fn().mockReturnValue("ready"),
  } as unknown as LifecycleMonitor;
  const network = {
    getStatus: vi.fn().mockReturnValue("online"),
  } as unknown as NetworkMonitor;
  const queue = {
    getQueue: vi.fn().mockReturnValue({
      active: [],
      queued: [],
      throttled: false,
      paused: false,
    }),
    getQueueDepth: vi.fn().mockReturnValue(0),
    getActiveCount: vi.fn().mockReturnValue(0),
    getCompletedCount: vi.fn().mockReturnValue(1),
    getFailedCount: vi.fn().mockReturnValue(0),
  } as unknown as DispatchQueue;
  const sandbox = {
    listSandboxes: vi.fn().mockResolvedValue([]),
  } as unknown as SandboxManager;
  return { monitor, lifecycle, network, queue, sandbox };
}

function makeOpsStatus(projectId: string): DurableOperationsStatus {
  return {
    projectId,
    queue: {
      queuedCount: 1,
      activeCount: 0,
      oldestQueuedAt: "2026-12-29T09:50:00.000Z",
      staleLeasesReconciled: 0,
    },
    harvest: {
      lastCompletedAt: "2026-12-29T09:55:00.000Z",
      lastMergeCommitSha: "a".repeat(40),
      pendingOperations: 0,
      pendingStages: [],
      unresolvedGateFailures: 1,
      closedUnmergedCount: 0,
      blockedCleanups: 0,
    },
    delivery: {
      pendingCount: 2,
      uncertainCount: 1,
      failedCount: 0,
      telegram: { enabled: false, reason: "disabled_in_pilot" },
    },
    historical: {
      legacyUnverifiedRuns: 0,
      legacyUnverifiedDispatches: 0,
    },
  };
}

describe("FR-004 / FR-005 / US-002 / US-003 / TR-004 / TR-005 / TR-011: Enriched HTTP /api/status", () => {
  it("FR-004: lazily hydrates empty PlanStore on status read", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-status-lazy-"));
    tempDirs.push(tmp);
    const alphaRoot = initGitRepo(join(tmp, "alpha"), "org/alpha");
    writeFeature(alphaRoot, "001-lazy-http", "Lazy HTTP Phase", 4);
    const alphaId = resolveProjectId(alphaRoot);

    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      projectId: alphaId,
      slug: "alpha",
      name: "Alpha",
      repoSlug: "org/alpha",
      trunkBranch: "main",
      localRoot: alphaRoot,
      mirrorPath: null,
      runnerPolicy: { allowedKinds: ["local", "hosted"] },
      slack: null,
      legacyProjectIds: [],
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    });
    registry.setRoleBinding({
      projectId: alphaId,
      principalType: "google_sub",
      principalId: "iss:viewer",
      role: "viewer",
    });

    expect(new PlanStore(alphaId, db).isEmpty()).toBe(true);

    const { monitor, queue, sandbox, lifecycle, network } = mockDeps();
    const server = fastify();
    try {
      await statusRoutes(server, monitor, queue, sandbox, lifecycle, network, {
        registry,
        db,
        transport: "hosted",
        resolvePrincipal: () => ({
          principalType: "google_sub",
          principalId: "iss:viewer",
        }),
      } as Parameters<typeof statusRoutes>[6] & { db: typeof db });

      const res = await server.inject({
        method: "GET",
        url: "/api/status?project=alpha",
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.plan).toBeDefined();
      expect(body.plan.lifecycleCounts.total).toBe(1);
      expect(body.plan.readyQueue).toEqual([
        expect.objectContaining({
          id: "001-lazy-http/phase-01",
          featureId: "001-lazy-http",
          name: "Lazy HTTP Phase",
          spEstimate: 4,
        }),
      ]);
      expect(new PlanStore(alphaId, db).isEmpty()).toBe(false);
    } finally {
      await server.close();
      db.close();
    }
  });

  it("FR-005: returns plan summary and operations state while preserving legacy fields", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-status-enriched-"));
    tempDirs.push(tmp);
    const alphaRoot = initGitRepo(join(tmp, "alpha"), "org/alpha");
    writeFeature(alphaRoot, "001-disk-drift", "Disk Only", 2);
    const alphaId = resolveProjectId(alphaRoot);

    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    const project: EnrolledProject = registry.enrollProject({
      projectId: alphaId,
      slug: "alpha",
      name: "Alpha",
      repoSlug: "org/alpha",
      trunkBranch: "main",
      localRoot: alphaRoot,
      mirrorPath: null,
      runnerPolicy: { allowedKinds: ["local", "hosted"] },
      slack: null,
      legacyProjectIds: [],
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    });
    registry.setRoleBinding({
      projectId: project.projectId,
      principalType: "google_sub",
      principalId: "iss:viewer",
      role: "viewer",
    });

    const store = new PlanStore(alphaId, db);
    store.addFeature({
      id: "002-active",
      name: "002-active",
      status: "IN_PROGRESS",
      sp_total: 8,
    });
    store.addPhase({
      id: "002-active/phase-01",
      feature_id: "002-active",
      name: "Active Phase",
      status: "IN_PROGRESS",
      health: "CLEAN",
      sp_estimate: 3,
      seq: 1,
    });
    store.addPhase({
      id: "002-active/phase-02",
      feature_id: "002-active",
      name: "Inverted Shipped",
      status: "SHIPPED",
      health: "CLEAN",
      sp_estimate: 5,
      seq: 2,
    });
    store.addProposal({
      id: "p1",
      target_phase_id: "002-active/phase-01",
      proposal_type: "STATUS_UPDATE",
      detail: "Ship",
      source: "agent",
      status: "PENDING",
    });

    const cursor: HarvestCursor = {
      projectId: alphaId,
      lastPolledAt: "2026-12-29T10:05:00.000Z",
      lastTerminalAt: "2026-12-29T09:55:00.000Z",
      lastPrNumber: 42,
      lastError: null,
    };
    const operationsStore: Pick<OperationsStorePort, "getOperationsStatus"> &
      Pick<OperationsStorePort, "getHarvestCursor"> = {
      getOperationsStatus: vi.fn(() => makeOpsStatus(alphaId)),
      getHarvestCursor: vi.fn(() => cursor),
    };

    const { monitor, queue, sandbox, lifecycle, network } = mockDeps();
    const server = fastify();
    try {
      await statusRoutes(server, monitor, queue, sandbox, lifecycle, network, {
        registry,
        operationsStore,
        db,
        transport: "hosted",
        resolvePrincipal: (req) =>
          req.headers["x-test-sub"] === "iss:viewer"
            ? { principalType: "google_sub", principalId: "iss:viewer" }
            : undefined,
      } as Parameters<typeof statusRoutes>[6] & { db: typeof db });

      const res = await server.inject({
        method: "GET",
        url: "/api/status?project=alpha",
        headers: { "x-test-sub": "iss:viewer" },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();

      // Legacy fields preserved (TC-008)
      expect(body.server.status).toBe("running");
      expect(body.system).toEqual({
        cpuPercent: 11,
        memPercent: 22,
        diskFreeGb: 55,
      });
      expect(body.network.status).toBe("online");
      expect(body.dispatch.completedCount).toBe(1);
      expect(body.sandboxes).toEqual([]);

      // Enriched plan, operations, and harvestCursor
      expect(body.plan).toMatchObject({
        lifecycleCounts: {
          IN_PROGRESS: 1,
          total: 1,
        },
        activePhases: [
          expect.objectContaining({ id: "002-active/phase-01" }),
        ],
        statusInversions: [
          {
            phaseId: "002-active/phase-02",
            blockedBy: ["002-active/phase-01"],
          },
        ],
        pendingProposalCount: 1,
      });
      expect(body.plan.driftCount).toBeGreaterThanOrEqual(1);
      expect(body.operations.projectId).toBe(alphaId);
      expect(body.harvestCursor).toEqual({
        lastPolledAt: cursor.lastPolledAt,
        lastTerminalAt: cursor.lastTerminalAt,
        lastPrNumber: 42,
        lastError: null,
      });

      // Unauthenticated hosted request still returns 401 before touching plan/cursor
      const unauth = await server.inject({
        method: "GET",
        url: "/api/status?project=alpha",
      });
      expect(unauth.statusCode).toBe(401);
    } finally {
      await server.close();
      db.close();
    }
  });

  it("FR-005: scopes plan summary strictly to authorized projectId", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-status-iso-"));
    tempDirs.push(tmp);
    const alphaRoot = initGitRepo(join(tmp, "alpha"), "org/alpha");
    const betaRoot = initGitRepo(join(tmp, "beta"), "org/beta");
    const alphaId = resolveProjectId(alphaRoot);
    const betaId = resolveProjectId(betaRoot);

    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    for (const [id, slug, repo, root] of [
      [alphaId, "alpha", "org/alpha", alphaRoot],
      [betaId, "beta", "org/beta", betaRoot],
    ] as const) {
      registry.enrollProject({
        projectId: id,
        slug,
        name: slug,
        repoSlug: repo,
        trunkBranch: "main",
        localRoot: root,
        mirrorPath: null,
        runnerPolicy: { allowedKinds: ["local", "hosted"] },
        slack: null,
        legacyProjectIds: [],
        createdAt: "2026-12-29T00:00:00.000Z",
        updatedAt: "2026-12-29T00:00:00.000Z",
      });
    }
    registry.setRoleBinding({
      projectId: alphaId,
      principalType: "google_sub",
      principalId: "iss:alpha",
      role: "viewer",
    });

    const storeA = new PlanStore(alphaId, db);
    storeA.addFeature({
      id: "001-shared",
      name: "001-shared",
      status: "DEFINED",
      sp_total: 2,
    });
    storeA.addPhase({
      id: "001-shared/phase-01",
      feature_id: "001-shared",
      name: "Alpha Secret Phase",
      status: "PLANNED",
      health: "CLEAN",
      sp_estimate: 2,
      seq: 1,
    });

    const storeB = new PlanStore(betaId, db);
    storeB.addFeature({
      id: "001-shared",
      name: "001-shared",
      status: "IN_PROGRESS",
      sp_total: 9,
    });
    storeB.addPhase({
      id: "001-shared/phase-01",
      feature_id: "001-shared",
      name: "Beta Secret Phase",
      status: "IN_PROGRESS",
      health: "CLEAN",
      sp_estimate: 9,
      seq: 1,
    });

    const { monitor, queue, sandbox, lifecycle, network } = mockDeps();
    const server = fastify();
    try {
      await statusRoutes(server, monitor, queue, sandbox, lifecycle, network, {
        registry,
        db,
        transport: "hosted",
        resolvePrincipal: () => ({
          principalType: "google_sub",
          principalId: "iss:alpha",
        }),
      } as Parameters<typeof statusRoutes>[6] & { db: typeof db });

      const res = await server.inject({
        method: "GET",
        url: "/api/status?project=alpha",
      });
      expect(res.statusCode).toBe(200);
      const serialized = JSON.stringify(res.json());
      expect(serialized).toContain("Alpha Secret Phase");
      expect(serialized).not.toContain("Beta Secret Phase");

      // Requesting Beta with Alpha credentials -> 403
      const denied = await server.inject({
        method: "GET",
        url: "/api/status?project=beta",
      });
      expect(denied.statusCode).toBe(403);
    } finally {
      await server.close();
      db.close();
    }
  });
});
