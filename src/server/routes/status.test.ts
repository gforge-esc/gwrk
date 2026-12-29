/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import {
  existsSync,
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
import { createServerFixture } from "../../../tests/helpers/server-fixture.js";
import { repositoryGitEnv } from "../../adapters/git/process-env.js";
import { resolveProjectId } from "../../adapters/git/project-id.js";
import { createSqliteProjectRegistryAdapter } from "../../adapters/sqlite/index.js";
import { openDatabase } from "../../db/index.js";
import type {
  EnrolledProject,
  ProjectRoleBinding,
} from "../../domain/project-registry.js";
import { PlanStore } from "../../engine/plan-store.js";
import type {
  DurableOperationsStatus,
  HarvestCursor,
  OperationsStorePort,
} from "../../ports/operations-port.js";
import type { ProjectRegistryPort } from "../../ports/store-port.js";
import type { DispatchQueue } from "../dispatch.js";
import type { LifecycleMonitor } from "../lifecycle.js";
import type { SystemMonitor } from "../monitor.js";
import type { NetworkMonitor } from "../network.js";
import type { SandboxManager } from "../sandbox.js";
import type { DispatchRecord, SandboxInfo } from "../types.js";
import { statusRoutes } from "./status.js";

const alphaProject: EnrolledProject = {
  projectId: "proj-alpha",
  slug: "alpha",
  name: "Alpha",
  repoSlug: "org/alpha",
  trunkBranch: "main",
  localRoot: "/repos/alpha",
  mirrorPath: "/mirrors/alpha",
  runnerPolicy: { allowedKinds: ["local", "hosted"] },
  slack: {
    workspaceId: "W1",
    channelId: "C-ALPHA",
    sharedChannel: false,
  },
  legacyProjectIds: [],
  createdAt: "2026-11-18T00:00:00.000Z",
  updatedAt: "2026-11-18T00:00:00.000Z",
};

const betaProject: EnrolledProject = {
  projectId: "proj-beta",
  slug: "beta",
  name: "Beta",
  repoSlug: "org/beta",
  trunkBranch: "release",
  localRoot: "/repos/beta",
  mirrorPath: null,
  runnerPolicy: { allowedKinds: ["local", "hosted"] },
  slack: {
    workspaceId: "W1",
    channelId: "C-BETA",
    sharedChannel: false,
  },
  legacyProjectIds: [],
  createdAt: "2026-11-18T00:00:00.000Z",
  updatedAt: "2026-11-18T00:00:00.000Z",
};

function makeRegistry(
  projects: EnrolledProject[],
  roles: ProjectRoleBinding[] = [],
): ProjectRegistryPort {
  return {
    enrollProject: (p) => p,
    getProject: (id) =>
      projects.find((p) => p.projectId === id || p.slug === id) ?? null,
    findByRepoSlug: (slug) => projects.find((p) => p.repoSlug === slug) ?? null,
    findByLocalRoot: (root) =>
      projects.find((p) => p.localRoot === root) ?? null,
    listBySlackChannel: () => [],
    listProjects: () => projects,
    setRoleBinding: () => {},
    listRoleBindings: (projectId) =>
      roles.filter((r) => r.projectId === projectId),
    getFeatureThread: () => null,
    bindFeatureThread: (t) => t,
    getActionReceipt: () => null,
    claimActionReceipt: () => true,
    completeActionReceipt: () => true,
    close: () => {},
  };
}

describe("status routes (FR-003, FR-004, FR-005, FR-006, TR-020)", () => {
  it("responds with status when the sandbox inventory is empty", async () => {
    const fixture = await createServerFixture("routes", { routes: ["status"] });
    try {
      const response = await fixture.app.inject({
        method: "GET",
        url: "/api/status",
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();

      expect(body.server.status).toBe("running");
      expect(body.server.lifecycle).toBe("ready");
      expect(body.server.pid).toBe(process.pid);
      expect(body.sandboxes).toEqual([]);
      expect(body.system.cpuPercent).toBeDefined();
      expect(body.system.memPercent).toBeDefined();
      expect(body.system.diskFreeGb).toBeDefined();
      expect(body.network.status).toBeDefined();
    } finally {
      await fixture.close();
    }
    expect(fixture.db.open).toBe(false);
    expect(existsSync(fixture.projectRoot)).toBe(false);
  });

  it("TR-020: filters dispatch counts and sandboxes by authorized projectId and denies unauthorized, unauthenticated, or ambiguous requests", async () => {
    const alphaDispatch: DispatchRecord = {
      id: "disp-alpha-1",
      projectId: "proj-alpha",
      featureId: "048-shared",
      phaseId: "phase-01",
      backend: "claude",
      status: "running",
      branchName: "feat/048-shared-phase-01",
      projectRoot: "/mirrors/alpha",
      trunkBranch: "main",
      workDir: "/mirrors/alpha/.runs/sandboxes/048-shared-ship-aaa11111",
      attempts: [],
      tasks: [],
      createdAt: "2026-11-18T00:00:00.000Z",
    };
    const betaDispatch: DispatchRecord = {
      id: "disp-beta-1",
      projectId: "proj-beta",
      featureId: "048-shared",
      phaseId: "phase-01",
      backend: "agy",
      status: "running",
      branchName: "feat/048-shared-phase-01",
      projectRoot: "/repos/beta",
      trunkBranch: "release",
      workDir: "/repos/beta/.runs/sandboxes/048-shared-ship-bbb22222",
      attempts: [],
      tasks: [],
      createdAt: "2026-11-18T00:00:00.000Z",
    };

    const monitor = {
      getResources: vi
        .fn()
        .mockReturnValue({ cpuPercent: 10, memPercent: 20, diskFreeGb: 50 }),
    } as unknown as SystemMonitor;
    const lifecycle = {
      getStatus: vi.fn().mockReturnValue("ready"),
    } as unknown as LifecycleMonitor;
    const network = {
      getStatus: vi.fn().mockReturnValue("online"),
    } as unknown as NetworkMonitor;

    const queue = {
      getQueue: vi.fn((projectId?: string) => ({
        active:
          projectId === "proj-alpha"
            ? [alphaDispatch]
            : projectId === "proj-beta"
              ? [betaDispatch]
              : [alphaDispatch, betaDispatch],
        queued: [],
        throttled: false,
        paused: false,
      })),
      getQueueDepth: vi.fn((projectId?: string) =>
        projectId === "proj-alpha" ? 2 : projectId === "proj-beta" ? 5 : 7,
      ),
      getActiveCount: vi.fn((projectId?: string) =>
        projectId === "proj-alpha" ? 1 : projectId === "proj-beta" ? 3 : 4,
      ),
      getCompletedCount: vi.fn((projectId?: string) =>
        projectId === "proj-alpha" ? 4 : projectId === "proj-beta" ? 9 : 13,
      ),
      getFailedCount: vi.fn((projectId?: string) =>
        projectId === "proj-alpha" ? 0 : projectId === "proj-beta" ? 2 : 2,
      ),
    } as unknown as DispatchQueue;

    const allSandboxes: SandboxInfo[] = [
      {
        projectId: "proj-alpha",
        workDir: "/mirrors/alpha/.runs/sandboxes/048-shared-ship-aaa11111",
        taskId: "ship",
        featureId: "048-shared",
        phaseId: "phase-01",
        backend: "claude",
        status: "running",
        startedAt: "2026-11-18T00:00:00.000Z",
      },
      {
        workDir: "/repos/beta/.runs/sandboxes/048-shared-ship-bbb22222",
        taskId: "ship",
        featureId: "048-shared",
        phaseId: "phase-01",
        backend: "agy",
        status: "running",
        startedAt: "2026-11-18T00:00:00.000Z",
      },
    ];
    const sandbox = {
      listSandboxes: vi.fn().mockResolvedValue(allSandboxes),
    } as unknown as SandboxManager;

    const registry = makeRegistry(
      [alphaProject, betaProject],
      [
        {
          projectId: "proj-alpha",
          principalType: "google_sub",
          principalId: "iss:alpha-viewer",
          role: "viewer",
        },
      ],
    );

    const hostedServer = fastify();
    await statusRoutes(
      hostedServer,
      monitor,
      queue,
      sandbox,
      lifecycle,
      network,
      {
        registry,
        transport: "hosted",
        resolvePrincipal: (req) => {
          const verified = req.headers["x-verified-test-sub"];
          return typeof verified === "string"
            ? { principalType: "google_sub", principalId: verified }
            : undefined;
        },
      },
    );

    const localServer = fastify();
    await statusRoutes(
      localServer,
      monitor,
      queue,
      sandbox,
      lifecycle,
      network,
      {
        registry,
        transport: "trusted_local",
      },
    );

    try {
      // Authorized Alpha viewer sees only Alpha counts and sandboxes
      const alphaRes = await hostedServer.inject({
        method: "GET",
        url: "/api/status?projectId=proj-alpha",
        headers: { "x-verified-test-sub": "iss:alpha-viewer" },
      });
      expect(alphaRes.statusCode).toBe(200);
      const alphaBody = alphaRes.json();
      expect(alphaBody.projectId).toBe("proj-alpha");
      expect(alphaBody.dispatch).toEqual({
        queueDepth: 2,
        activeCount: 1,
        completedCount: 4,
        failedCount: 0,
        paused: false,
      });
      expect(alphaBody.sandboxes).toHaveLength(1);
      expect(alphaBody.sandboxes[0].workDir).toContain("/mirrors/alpha/");

      // Alpha viewer trying to read Beta -> 403
      const forbiddenBeta = await hostedServer.inject({
        method: "GET",
        url: "/api/status?projectId=proj-beta",
        headers: { "x-verified-test-sub": "iss:alpha-viewer" },
      });
      expect(forbiddenBeta.statusCode).toBe(403);
      expect(forbiddenBeta.json().code).toBe("UNAUTHORIZED_USER");

      // Unauthenticated hosted request (even with spoofed headers) -> 401
      const unauth = await hostedServer.inject({
        method: "GET",
        url: "/api/status?projectId=proj-alpha",
        headers: { "x-forwarded-user": "iss:alpha-viewer" },
      });
      expect(unauth.statusCode).toBe(401);
      expect(unauth.json().code).toBe("REMOTE_AUTH_REQUIRED");

      // Ambiguous request with two enrolled projects and no selector -> 400
      const ambiguous = await localServer.inject({
        method: "GET",
        url: "/api/status",
      });
      expect(ambiguous.statusCode).toBe(400);
      expect(ambiguous.json().code).toBe("AMBIGUOUS_PROJECT_SELECTION");
    } finally {
      await hostedServer.close();
      await localServer.close();
    }
  });

  it("TR-020 regression: excludes another project's active sandbox even when it lives under the daemon checkout's .runs/sandboxes directory", async () => {
    const alphaDispatch: DispatchRecord = {
      id: "disp-alpha-1",
      projectId: "proj-alpha",
      featureId: "048-shared",
      phaseId: "phase-01",
      backend: "claude",
      status: "running",
      branchName: "feat/048-shared-phase-01",
      projectRoot: "/repos/alpha",
      trunkBranch: "main",
      workDir: "/repos/alpha/.runs/sandboxes/048-shared-ship-aaa11111",
      attempts: [],
      tasks: [],
      createdAt: "2026-11-18T00:00:00.000Z",
    };
    const betaDispatch: DispatchRecord = {
      id: "disp-beta-1",
      projectId: "proj-beta",
      featureId: "048-shared",
      phaseId: "phase-01",
      backend: "agy",
      status: "running",
      branchName: "feat/048-shared-phase-01",
      projectRoot: "/repos/beta",
      trunkBranch: "release",
      // Real SandboxManager creates worktrees under daemonRoot/.runs/sandboxes/
      workDir: "/repos/alpha/.runs/sandboxes/048-shared-ship-bbb22222",
      attempts: [],
      tasks: [],
      createdAt: "2026-11-18T00:00:00.000Z",
    };

    const monitor = {
      getResources: vi
        .fn()
        .mockReturnValue({ cpuPercent: 10, memPercent: 20, diskFreeGb: 50 }),
    } as unknown as SystemMonitor;
    const lifecycle = {
      getStatus: vi.fn().mockReturnValue("ready"),
    } as unknown as LifecycleMonitor;
    const network = {
      getStatus: vi.fn().mockReturnValue("online"),
    } as unknown as NetworkMonitor;
    const queue = {
      getQueue: vi.fn((projectId?: string) => ({
        active:
          projectId === "proj-alpha"
            ? [alphaDispatch]
            : projectId === "proj-beta"
              ? [betaDispatch]
              : [alphaDispatch, betaDispatch],
        queued: [],
        throttled: false,
        paused: false,
      })),
      getQueueDepth: vi.fn().mockReturnValue(0),
      getActiveCount: vi.fn().mockReturnValue(1),
      getCompletedCount: vi.fn().mockReturnValue(0),
      getFailedCount: vi.fn().mockReturnValue(0),
    } as unknown as DispatchQueue;

    // SandboxManager.listSandboxes() does NOT populate projectId
    const allSandboxes: SandboxInfo[] = [
      {
        workDir: "/repos/alpha/.runs/sandboxes/048-shared-ship-aaa11111",
        taskId: "ship",
        featureId: "048-shared",
        phaseId: "phase-01",
        backend: "claude",
        status: "running",
        startedAt: "2026-11-18T00:00:00.000Z",
      },
      {
        workDir: "/repos/alpha/.runs/sandboxes/048-shared-ship-bbb22222",
        taskId: "ship",
        featureId: "048-shared",
        phaseId: "phase-01",
        backend: "agy",
        status: "running",
        startedAt: "2026-11-18T00:00:00.000Z",
      },
    ];
    const sandbox = {
      listSandboxes: vi.fn().mockResolvedValue(allSandboxes),
    } as unknown as SandboxManager;

    const registry = makeRegistry(
      [alphaProject, betaProject],
      [
        {
          projectId: "proj-alpha",
          principalType: "google_sub",
          principalId: "iss:alpha-viewer",
          role: "viewer",
        },
        {
          projectId: "proj-beta",
          principalType: "google_sub",
          principalId: "iss:beta-viewer",
          role: "viewer",
        },
      ],
    );

    const server = fastify();
    await statusRoutes(server, monitor, queue, sandbox, lifecycle, network, {
      registry,
      transport: "hosted",
      resolvePrincipal: (req) => {
        const verified = req.headers["x-verified-test-sub"];
        return typeof verified === "string"
          ? { principalType: "google_sub", principalId: verified }
          : undefined;
      },
    });

    try {
      const alphaRes = await server.inject({
        method: "GET",
        url: "/api/status?projectId=proj-alpha",
        headers: { "x-verified-test-sub": "iss:alpha-viewer" },
      });
      expect(alphaRes.statusCode).toBe(200);
      expect(alphaRes.json().sandboxes).toEqual([
        expect.objectContaining({
          workDir: "/repos/alpha/.runs/sandboxes/048-shared-ship-aaa11111",
        }),
      ]);

      const betaRes = await server.inject({
        method: "GET",
        url: "/api/status?projectId=proj-beta",
        headers: { "x-verified-test-sub": "iss:beta-viewer" },
      });
      expect(betaRes.statusCode).toBe(200);
      expect(betaRes.json().sandboxes).toEqual([
        expect.objectContaining({
          workDir: "/repos/alpha/.runs/sandboxes/048-shared-ship-bbb22222",
        }),
      ]);
    } finally {
      await server.close();
    }
  });

  it("T033: includes project-scoped DurableOperationsStatus with queue age, last harvest, pending stages, outbox lag, gate failures and legacy counts", async () => {
    const alphaOps: DurableOperationsStatus = {
      projectId: "proj-alpha",
      queue: {
        queuedCount: 2,
        activeCount: 1,
        oldestQueuedAt: "2026-11-23T11:55:00.000Z",
        staleLeasesReconciled: 1,
      },
      harvest: {
        lastCompletedAt: "2026-11-23T11:40:00.000Z",
        lastMergeCommitSha: "a".repeat(40),
        pendingOperations: 1,
        pendingStages: [
          {
            operationId: "harv-alpha-1",
            featureId: "049-shared",
            phaseId: "phase-01",
            stage: "slack_delivery",
            status: "uncertain",
          },
        ],
        unresolvedGateFailures: 1,
        closedUnmergedCount: 2,
        blockedCleanups: 1,
      },
      delivery: {
        pendingCount: 1,
        uncertainCount: 1,
        failedCount: 0,
        telegram: { enabled: false, reason: "disabled_in_pilot" },
      },
      historical: {
        legacyUnverifiedRuns: 3,
        legacyUnverifiedDispatches: 4,
      },
    };
    const betaOps: DurableOperationsStatus = {
      projectId: "proj-beta",
      queue: {
        queuedCount: 0,
        activeCount: 0,
        oldestQueuedAt: null,
        staleLeasesReconciled: 0,
      },
      harvest: {
        lastCompletedAt: null,
        lastMergeCommitSha: null,
        pendingOperations: 0,
        pendingStages: [],
        unresolvedGateFailures: 0,
        closedUnmergedCount: 1,
        blockedCleanups: 0,
      },
      delivery: {
        pendingCount: 0,
        uncertainCount: 0,
        failedCount: 0,
        telegram: { enabled: false, reason: "disabled_in_pilot" },
      },
      historical: {
        legacyUnverifiedRuns: 0,
        legacyUnverifiedDispatches: 0,
      },
    };

    const getOperationsStatus = vi.fn((projectId: string) =>
      projectId === "proj-alpha" ? alphaOps : betaOps,
    );
    const operationsStore = {
      getOperationsStatus,
    } as unknown as Pick<OperationsStorePort, "getOperationsStatus">;

    const monitor = {
      getResources: vi
        .fn()
        .mockReturnValue({ cpuPercent: 10, memPercent: 20, diskFreeGb: 50 }),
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
      getCompletedCount: vi.fn().mockReturnValue(0),
      getFailedCount: vi.fn().mockReturnValue(0),
    } as unknown as DispatchQueue;
    const sandbox = {
      listSandboxes: vi.fn().mockResolvedValue([]),
    } as unknown as SandboxManager;

    const registry = makeRegistry(
      [alphaProject, betaProject],
      [
        {
          projectId: "proj-alpha",
          principalType: "google_sub",
          principalId: "iss:alpha-viewer",
          role: "viewer",
        },
        {
          projectId: "proj-beta",
          principalType: "google_sub",
          principalId: "iss:beta-viewer",
          role: "viewer",
        },
      ],
    );

    const server = fastify();
    await statusRoutes(server, monitor, queue, sandbox, lifecycle, network, {
      registry,
      operationsStore,
      transport: "hosted",
      resolvePrincipal: (req) => {
        const sub = req.headers["x-verified-test-sub"];
        return typeof sub === "string"
          ? { principalType: "google_sub", principalId: sub }
          : undefined;
      },
    });

    try {
      const alphaRes = await server.inject({
        method: "GET",
        url: "/api/status?project=alpha",
        headers: { "x-verified-test-sub": "iss:alpha-viewer" },
      });
      expect(alphaRes.statusCode).toBe(200);
      expect(getOperationsStatus).toHaveBeenCalledWith("proj-alpha");
      expect(alphaRes.json().operations).toEqual(alphaOps);

      const betaRes = await server.inject({
        method: "GET",
        url: "/api/status?project=beta",
        headers: { "x-verified-test-sub": "iss:beta-viewer" },
      });
      expect(betaRes.statusCode).toBe(200);
      expect(getOperationsStatus).toHaveBeenCalledWith("proj-beta");
      expect(betaRes.json().operations).toEqual(betaOps);

      // Unauthorized access still rejected without leaking operations
      getOperationsStatus.mockClear();
      const denied = await server.inject({
        method: "GET",
        url: "/api/status?project=beta",
        headers: { "x-verified-test-sub": "iss:alpha-viewer" },
      });
      expect(denied.statusCode).toBe(403);
      expect(getOperationsStatus).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });
});

describe("status routes plan hydration, enrichment, and isolation (FR-004, FR-005, FR-013, TR-004, TR-005, TR-011)", () => {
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

  function writeSpecFixture(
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

  function createMockDeps() {
    const monitor = {
      getResources: vi
        .fn()
        .mockReturnValue({ cpuPercent: 12, memPercent: 24, diskFreeGb: 48 }),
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
      getCompletedCount: vi.fn().mockReturnValue(2),
      getFailedCount: vi.fn().mockReturnValue(0),
    } as unknown as DispatchQueue;
    const sandbox = {
      listSandboxes: vi.fn().mockResolvedValue([]),
    } as unknown as SandboxManager;
    return { monitor, lifecycle, network, queue, sandbox };
  }

  function makeOps(projectId: string): DurableOperationsStatus {
    return {
      projectId,
      queue: {
        queuedCount: 1,
        activeCount: 0,
        oldestQueuedAt: "2026-12-29T10:00:00.000Z",
        staleLeasesReconciled: 0,
      },
      harvest: {
        lastCompletedAt: "2026-12-29T10:02:00.000Z",
        lastMergeCommitSha: "b".repeat(40),
        pendingOperations: 0,
        pendingStages: [],
        unresolvedGateFailures: 0,
        closedUnmergedCount: 0,
        blockedCleanups: 0,
      },
      delivery: {
        pendingCount: 0,
        uncertainCount: 0,
        failedCount: 0,
        telegram: { enabled: false, reason: "disabled_in_pilot" },
      },
      historical: {
        legacyUnverifiedRuns: 0,
        legacyUnverifiedDispatches: 0,
      },
    };
  }

  it("FR-004: lazily hydrates empty PlanStore on status read", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-status-fr004-"));
    tempDirs.push(tmp);
    const alphaRoot = initGitRepo(join(tmp, "alpha"), "org/alpha");
    const emptyRoot = initGitRepo(join(tmp, "empty"), "org/empty");
    writeSpecFixture(alphaRoot, "001-lazy-read", "Lazy Phase", 3);
    const alphaId = resolveProjectId(alphaRoot);
    const emptyId = resolveProjectId(emptyRoot);

    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    for (const [projectId, slug, repoSlug, localRoot] of [
      [alphaId, "alpha", "org/alpha", alphaRoot],
      [emptyId, "empty", "org/empty", emptyRoot],
    ] as const) {
      registry.enrollProject({
        projectId,
        slug,
        name: slug,
        repoSlug,
        trunkBranch: "main",
        localRoot,
        mirrorPath: null,
        runnerPolicy: { allowedKinds: ["local", "hosted"] },
        slack: null,
        legacyProjectIds: [],
        createdAt: "2026-12-29T00:00:00.000Z",
        updatedAt: "2026-12-29T00:00:00.000Z",
      });
      registry.setRoleBinding({
        projectId,
        principalType: "google_sub",
        principalId: "iss:viewer",
        role: "viewer",
      });
    }

    const { monitor, queue, sandbox, lifecycle, network } = createMockDeps();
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
      });

      // Empty PlanStore hydrates lazily from verified checkout specs/
      const firstRes = await server.inject({
        method: "GET",
        url: "/api/status?project=alpha",
      });
      expect(firstRes.statusCode).toBe(200);
      expect(firstRes.json().plan.lifecycleCounts.total).toBe(1);
      expect(firstRes.json().plan.readyQueue).toEqual([
        expect.objectContaining({
          id: "001-lazy-read/phase-01",
          name: "Lazy Phase",
          spEstimate: 3,
        }),
      ]);

      // Already-populated store skips re-hydration on subsequent reads
      writeSpecFixture(alphaRoot, "002-disk-only", "Disk Only", 5);
      const secondRes = await server.inject({
        method: "GET",
        url: "/api/status?project=alpha",
      });
      expect(secondRes.statusCode).toBe(200);
      expect(secondRes.json().plan.lifecycleCounts.total).toBe(1);
      expect(secondRes.json().plan.driftCount).toBeGreaterThanOrEqual(1);

      // Project with no specs/ degrades cleanly and omits plan
      const emptyRes = await server.inject({
        method: "GET",
        url: "/api/status?project=empty",
      });
      expect(emptyRes.statusCode).toBe(200);
      expect(emptyRes.json().plan).toBeUndefined();
      expect(emptyRes.json().server.status).toBe("running");
    } finally {
      await server.close();
      db.close();
    }
  });

  it("FR-005: returns plan summary and operations state while preserving legacy fields", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-status-fr005-"));
    tempDirs.push(tmp);
    const alphaRoot = initGitRepo(join(tmp, "alpha"), "org/alpha");
    const cycleRoot = initGitRepo(join(tmp, "cycle"), "org/cycle");
    writeSpecFixture(alphaRoot, "001-drift-spec", "Drift Phase", 2);
    const alphaId = resolveProjectId(alphaRoot);
    const cycleId = resolveProjectId(cycleRoot);

    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    for (const [projectId, slug, repoSlug, localRoot] of [
      [alphaId, "alpha", "org/alpha", alphaRoot],
      [cycleId, "cycle", "org/cycle", cycleRoot],
    ] as const) {
      registry.enrollProject({
        projectId,
        slug,
        name: slug,
        repoSlug,
        trunkBranch: "main",
        localRoot,
        mirrorPath: null,
        runnerPolicy: { allowedKinds: ["local", "hosted"] },
        slack: null,
        legacyProjectIds: [],
        createdAt: "2026-12-29T00:00:00.000Z",
        updatedAt: "2026-12-29T00:00:00.000Z",
      });
      registry.setRoleBinding({
        projectId,
        principalType: "google_sub",
        principalId: "iss:viewer",
        role: "viewer",
      });
    }

    const store = new PlanStore(alphaId, db);
    store.addFeature({
      id: "002-work",
      name: "002-work",
      status: "IN_PROGRESS",
      sp_total: 6,
    });
    store.addPhase({
      id: "002-work/phase-01",
      feature_id: "002-work",
      name: "Active Work",
      status: "IN_PROGRESS",
      health: "CLEAN",
      sp_estimate: 2,
      seq: 1,
    });
    store.addPhase({
      id: "002-work/phase-02",
      feature_id: "002-work",
      name: "Premature Shipped",
      status: "SHIPPED",
      health: "CLEAN",
      sp_estimate: 4,
      seq: 2,
    });
    store.addProposal({
      id: "prop-1",
      target_phase_id: "002-work/phase-01",
      proposal_type: "STATUS_UPDATE",
      detail: "Ready to ship",
      source: "agent",
      status: "PENDING",
    });

    // Seed a dependency cycle in cycleId to verify cycle-safe fallback
    const cycleStore = new PlanStore(cycleId, db);
    cycleStore.addFeature({
      id: "010-a",
      name: "010-a",
      status: "DEFINED",
      sp_total: 2,
    });
    cycleStore.addFeature({
      id: "011-b",
      name: "011-b",
      status: "DEFINED",
      sp_total: 2,
    });
    cycleStore.addPhase({
      id: "010-a/phase-01",
      feature_id: "010-a",
      name: "Cycle A",
      status: "PLANNED",
      health: "CLEAN",
      sp_estimate: 2,
      seq: 1,
    });
    cycleStore.addPhase({
      id: "011-b/phase-01",
      feature_id: "011-b",
      name: "Cycle B",
      status: "PLANNED",
      health: "CLEAN",
      sp_estimate: 2,
      seq: 1,
    });
    cycleStore.addEdge({
      from_id: "010-a/phase-01",
      to_id: "011-b/phase-01",
      edge_type: "DEPENDS_ON",
    });
    cycleStore.addEdge({
      from_id: "011-b/phase-01",
      to_id: "010-a/phase-01",
      edge_type: "DEPENDS_ON",
    });

    const alphaCursor: HarvestCursor = {
      projectId: alphaId,
      lastPolledAt: "2026-12-29T10:15:00.000Z",
      lastTerminalAt: "2026-12-29T10:10:00.000Z",
      lastPrNumber: 77,
      lastError: null,
    };
    const getOperationsStatus = vi.fn((projectId: string) =>
      makeOps(projectId),
    );
    const getHarvestCursor = vi.fn((projectId: string) =>
      projectId === alphaId ? alphaCursor : null,
    );

    const { monitor, queue, sandbox, lifecycle, network } = createMockDeps();
    const server = fastify();
    try {
      await statusRoutes(server, monitor, queue, sandbox, lifecycle, network, {
        registry,
        operationsStore: { getOperationsStatus, getHarvestCursor },
        db,
        transport: "hosted",
        resolvePrincipal: (req) => {
          const sub = req.headers["x-test-sub"];
          return typeof sub === "string"
            ? { principalType: "google_sub", principalId: sub }
            : undefined;
        },
      });

      const okRes = await server.inject({
        method: "GET",
        url: "/api/status?project=alpha",
        headers: { "x-test-sub": "iss:viewer" },
      });
      expect(okRes.statusCode).toBe(200);
      const body = okRes.json();
      expect(body.server.status).toBe("running");
      expect(body.system).toEqual({
        cpuPercent: 12,
        memPercent: 24,
        diskFreeGb: 48,
      });
      expect(body.network.status).toBe("online");
      expect(body.dispatch.completedCount).toBe(2);
      expect(body.sandboxes).toEqual([]);
      expect(body.plan).toMatchObject({
        lifecycleCounts: { IN_PROGRESS: 1, total: 1 },
        activePhases: [expect.objectContaining({ id: "002-work/phase-01" })],
        statusInversions: [
          {
            phaseId: "002-work/phase-02",
            blockedBy: ["002-work/phase-01"],
          },
        ],
        pendingProposalCount: 1,
      });
      expect(body.plan.driftCount).toBeGreaterThanOrEqual(1);
      expect(body.operations.projectId).toBe(alphaId);
      expect(body.harvestCursor).toEqual({
        lastPolledAt: alphaCursor.lastPolledAt,
        lastTerminalAt: alphaCursor.lastTerminalAt,
        lastPrNumber: 77,
        lastError: null,
      });

      // Dependency cycle falls back to empty readyQueue without failing HTTP 200
      const cycleRes = await server.inject({
        method: "GET",
        url: "/api/status?project=cycle",
        headers: { "x-test-sub": "iss:viewer" },
      });
      expect(cycleRes.statusCode).toBe(200);
      expect(cycleRes.json().plan.readyQueue).toEqual([]);
      expect(cycleRes.json().plan.lifecycleCounts.total).toBe(2);
      expect(cycleRes.json().harvestCursor).toBeUndefined();

      // Hosted 401, 403, and 404 denials execute before touching plan/operations/cursor
      getOperationsStatus.mockClear();
      getHarvestCursor.mockClear();
      const unauth = await server.inject({
        method: "GET",
        url: "/api/status?project=alpha",
      });
      expect(unauth.statusCode).toBe(401);

      const forbidden = await server.inject({
        method: "GET",
        url: "/api/status?project=alpha",
        headers: { "x-test-sub": "iss:stranger" },
      });
      expect(forbidden.statusCode).toBe(403);

      const unknown = await server.inject({
        method: "GET",
        url: "/api/status?project=nonexistent",
        headers: { "x-test-sub": "iss:viewer" },
      });
      expect(unknown.statusCode).toBe(404);
      expect(getOperationsStatus).not.toHaveBeenCalled();
      expect(getHarvestCursor).not.toHaveBeenCalled();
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
    for (const [projectId, slug, repoSlug, localRoot] of [
      [alphaId, "alpha", "org/alpha", alphaRoot],
      [betaId, "beta", "org/beta", betaRoot],
    ] as const) {
      registry.enrollProject({
        projectId,
        slug,
        name: slug,
        repoSlug,
        trunkBranch: "main",
        localRoot,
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
      name: "Alpha Scoped Phase",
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
      sp_total: 7,
    });
    storeB.addPhase({
      id: "001-shared/phase-01",
      feature_id: "001-shared",
      name: "Beta Scoped Phase",
      status: "IN_PROGRESS",
      health: "CLEAN",
      sp_estimate: 7,
      seq: 1,
    });

    const { monitor, queue, sandbox, lifecycle, network } = createMockDeps();
    const server = fastify();
    try {
      await statusRoutes(server, monitor, queue, sandbox, lifecycle, network, {
        registry,
        operationsStore: {
          getOperationsStatus: (projectId) => makeOps(projectId),
          getHarvestCursor: (projectId) => ({
            projectId,
            lastPolledAt:
              projectId === alphaId
                ? "2026-12-29T11:00:00.000Z"
                : "2026-12-29T12:00:00.000Z",
            lastTerminalAt: null,
            lastPrNumber: projectId === alphaId ? 10 : 99,
            lastError: null,
          }),
        },
        db,
        transport: "hosted",
        resolvePrincipal: () => ({
          principalType: "google_sub",
          principalId: "iss:alpha",
        }),
      });

      const res = await server.inject({
        method: "GET",
        url: "/api/status?project=alpha",
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(JSON.stringify(body)).toContain("Alpha Scoped Phase");
      expect(JSON.stringify(body)).not.toContain("Beta Scoped Phase");
      expect(body.operations.projectId).toBe(alphaId);
      expect(body.harvestCursor.lastPrNumber).toBe(10);
    } finally {
      await server.close();
      db.close();
    }
  });

  it("FR-013: isolates PlanStore data across projects", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-status-fr013-"));
    tempDirs.push(tmp);
    const alphaRoot = initGitRepo(join(tmp, "alpha"), "org/alpha");
    const betaRoot = initGitRepo(join(tmp, "beta"), "org/beta");
    const alphaId = resolveProjectId(alphaRoot);
    const betaId = resolveProjectId(betaRoot);

    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    for (const [projectId, slug, repoSlug, localRoot, sub] of [
      [alphaId, "alpha", "org/alpha", alphaRoot, "iss:alpha"],
      [betaId, "beta", "org/beta", betaRoot, "iss:beta"],
    ] as const) {
      registry.enrollProject({
        projectId,
        slug,
        name: slug,
        repoSlug,
        trunkBranch: "main",
        localRoot,
        mirrorPath: null,
        runnerPolicy: { allowedKinds: ["local", "hosted"] },
        slack: null,
        legacyProjectIds: [],
        createdAt: "2026-12-29T00:00:00.000Z",
        updatedAt: "2026-12-29T00:00:00.000Z",
      });
      registry.setRoleBinding({
        projectId,
        principalType: "google_sub",
        principalId: sub,
        role: "viewer",
      });
    }

    const storeA = new PlanStore(alphaId, db);
    storeA.addFeature({
      id: "001-shared",
      name: "001-shared",
      status: "DEFINED",
      sp_total: 1,
    });
    storeA.addPhase({
      id: "001-shared/phase-01",
      feature_id: "001-shared",
      name: "Alpha Isolated Phase",
      status: "PLANNED",
      health: "CLEAN",
      sp_estimate: 1,
      seq: 1,
    });

    const storeB = new PlanStore(betaId, db);
    storeB.addFeature({
      id: "001-shared",
      name: "001-shared",
      status: "IN_PROGRESS",
      sp_total: 8,
    });
    storeB.addPhase({
      id: "001-shared/phase-01",
      feature_id: "001-shared",
      name: "Beta Isolated Phase",
      status: "IN_PROGRESS",
      health: "CLEAN",
      sp_estimate: 8,
      seq: 1,
    });

    const { monitor, queue, sandbox, lifecycle, network } = createMockDeps();
    const server = fastify();
    try {
      await statusRoutes(server, monitor, queue, sandbox, lifecycle, network, {
        registry,
        db,
        transport: "hosted",
        resolvePrincipal: (req) => {
          const sub = req.headers["x-test-sub"];
          return typeof sub === "string"
            ? { principalType: "google_sub", principalId: sub }
            : undefined;
        },
      });

      const alphaRes = await server.inject({
        method: "GET",
        url: "/api/status?project=alpha",
        headers: { "x-test-sub": "iss:alpha" },
      });
      expect(alphaRes.statusCode).toBe(200);
      expect(JSON.stringify(alphaRes.json())).toContain("Alpha Isolated Phase");
      expect(JSON.stringify(alphaRes.json())).not.toContain(
        "Beta Isolated Phase",
      );

      const betaRes = await server.inject({
        method: "GET",
        url: "/api/status?project=beta",
        headers: { "x-test-sub": "iss:beta" },
      });
      expect(betaRes.statusCode).toBe(200);
      expect(JSON.stringify(betaRes.json())).toContain("Beta Isolated Phase");
      expect(JSON.stringify(betaRes.json())).not.toContain(
        "Alpha Isolated Phase",
      );
    } finally {
      await server.close();
      db.close();
    }
  });
});
