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

const { syncTrunkForHarvestAsyncMock } = vi.hoisted(() => ({
  syncTrunkForHarvestAsyncMock: vi.fn().mockResolvedValue({
    status: "updated",
    commit: "0123456789abcdef0123456789abcdef01234567",
    syncedAt: "2026-12-31T19:00:00.000Z",
  }),
}));

vi.mock("../../utils/git.js", async () => {
  const actual =
    await vi.importActual<typeof import("../../utils/git.js")>(
      "../../utils/git.js",
    );
  return {
    ...actual,
    syncTrunkForHarvestAsync: syncTrunkForHarvestAsyncMock,
  };
});
import { resolveProjectId } from "../../adapters/git/project-id.js";
import { createSqliteProjectRegistryAdapter } from "../../adapters/sqlite/index.js";
import { recordGateResult } from "../../db/gates.js";
import { openDatabase } from "../../db/index.js";
import { recordRun } from "../../db/runs.js";
import {
  PlanCriticalResponseSchema,
  PlanFeatureDetailResponseSchema,
  PlanFeaturesResponseSchema,
  PlanSyncResponseSchema,
  PlanVerifyResponseSchema,
  PlanWavesResponseSchema,
} from "../../domain/plan-api.js";
import { PlanStore } from "../../engine/plan-store.js";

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

function writeInitiativeFixture(repoRoot: string): void {
  const fDir = join(repoRoot, "specs", "010-alpha-api");
  mkdirSync(join(fDir, ".gwrk"), { recursive: true });
  mkdirSync(join(fDir, "gates"), { recursive: true });
  mkdirSync(join(fDir, "contracts"), { recursive: true });

  writeFileSync(join(fDir, "spec.md"), "# Spec 010-alpha-api\n");
  writeFileSync(
    join(fDir, "plan.md"),
    [
      "# Plan 010-alpha-api",
      "",
      "### Phase 1: Core Contracts (3 SP)",
      "### Phase 2: Route Wiring (5 SP)",
    ].join("\n"),
  );
  writeFileSync(join(fDir, "contracts", "http.md"), "# Contract\n");
  writeFileSync(
    join(fDir, "gates", "T001-gate.sh"),
    "#!/bin/bash\n# AUTHORED\nexit 0\n",
  );
  writeFileSync(
    join(fDir, "gates", "T002-gate.sh"),
    "#!/bin/bash\n# GENERATED\nexit 1\n",
  );
  writeFileSync(
    join(fDir, ".gwrk", "tasks.json"),
    JSON.stringify(
      {
        featureId: "010-alpha-api",
        createdAt: "2026-12-29T00:00:00.000Z",
        phases: [
          {
            id: "phase-01",
            title: "Core Contracts",
            sp_estimate: 3,
            tasks: [
              {
                id: "T001",
                title: "Create schema",
                description: "Schema",
                status: "completed",
                gateScript: "specs/010-alpha-api/gates/T001-gate.sh",
                sp: 2,
              },
              {
                id: "T002",
                title: "Add check",
                description: "Check",
                status: "open",
                gateScript: "specs/010-alpha-api/gates/T002-gate.sh",
                sp: 1,
              },
            ],
          },
        ],
      },
      null,
      2,
    ),
  );
}

describe("FR-005 / US-004 / TR-005: /api/plan/* read and sync routes", () => {
  it("FR-005: returns filtered features and ontology-aligned initiative detail", async () => {
    const planModule = "./plan.js";
    const { planRoutes } = await import(planModule);
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-plan-routes-detail-"));
    tempDirs.push(tmp);
    const alphaRoot = initGitRepo(join(tmp, "alpha"), "org/alpha");
    writeInitiativeFixture(alphaRoot);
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

    const store = new PlanStore(alphaId, db);
    store.initFromSpecs(join(alphaRoot, "specs"));
    store.addFeature({
      id: "001-done-work",
      name: "Done Work",
      status: "SHIPPED",
      sp_total: 2,
    });

    recordGateResult(
      {
        feature_id: "010-alpha-api",
        phase_id: "phase-01",
        task_id: "T001",
        gate_script: "specs/010-alpha-api/gates/T001-gate.sh",
        passed: 1,
        exit_code: 0,
        output: "PASS",
      },
      alphaId,
      db,
    );
    recordRun(
      {
        project_id: alphaId,
        feature_id: "010-alpha-api",
        phase_id: "phase-01",
        command: "ship",
        pr_number: 55,
        pr_url: "https://github.com/org/alpha/pull/55",
        status: "shipped",
        exit_code: 0,
      },
      db,
    );

    const server = fastify();
    try {
      await planRoutes(server, {
        registry,
        db,
        transport: "hosted",
        resolvePrincipal: () => ({
          principalType: "google_sub",
          principalId: "iss:viewer",
        }),
      });

      const openRes = await server.inject({
        method: "GET",
        url: "/api/plan/features?project=alpha&stage=open&q=ALPHA",
      });
      expect(openRes.statusCode).toBe(200);
      const openParsed = PlanFeaturesResponseSchema.parse(openRes.json());
      expect(openParsed.features.map((f) => f.id)).toEqual(["010-alpha-api"]);

      const badStage = await server.inject({
        method: "GET",
        url: "/api/plan/features?project=alpha&stage=INVALID",
      });
      expect(badStage.statusCode).toBe(400);

      const detailRes = await server.inject({
        method: "GET",
        url: "/api/plan/features/010-alpha-api?project=alpha",
      });
      expect(detailRes.statusCode).toBe(200);
      const detail = PlanFeatureDetailResponseSchema.parse(detailRes.json());
      expect(detail.feature.id).toBe("010-alpha-api");
      expect(detail.phases[0].tasks).toHaveLength(2);
      expect(detail.phases[0].tasks[0]).toMatchObject({
        id: "T001",
        gate: {
          exists: true,
          authored: true,
          latestExitCode: 0,
        },
      });
      expect(detail.phases[0].tasks[1]).toMatchObject({
        id: "T002",
        gate: {
          exists: true,
          authored: false,
          latestExitCode: null,
        },
      });
      expect(detail.commitments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "spec", exists: true }),
          expect.objectContaining({ kind: "plan", exists: true }),
          expect.objectContaining({ kind: "tasks", exists: true }),
          expect.objectContaining({ kind: "contracts", exists: true }),
          expect.objectContaining({ kind: "gates", exists: true }),
        ]),
      );
      expect(detail.openPrs).toHaveLength(1);
      expect(detail.openPrs[0].prNumber).toBe(55);
      expect(detail.recentRuns).toHaveLength(1);
    } finally {
      await server.close();
      db.close();
    }
  });

  it("FR-005: serves waves, critical, verify, and operator-gated sync", async () => {
    const planModule = "./plan.js";
    const { planRoutes } = await import(planModule);
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-plan-routes-solver-"));
    tempDirs.push(tmp);
    const alphaRoot = initGitRepo(join(tmp, "alpha"), "org/alpha");
    writeInitiativeFixture(alphaRoot);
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
    registry.setRoleBinding({
      projectId: alphaId,
      principalType: "google_sub",
      principalId: "iss:operator",
      role: "operator",
    });

    const server = fastify();
    try {
      await planRoutes(server, {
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

      const wavesRes = await server.inject({
        method: "GET",
        url: "/api/plan/waves?project=alpha",
        headers: { "x-test-sub": "iss:viewer" },
      });
      expect(wavesRes.statusCode).toBe(200);
      const waves = PlanWavesResponseSchema.parse(wavesRes.json());
      expect(waves.all).toBe(false);
      expect(waves.waves.length).toBeGreaterThanOrEqual(1);

      const criticalRes = await server.inject({
        method: "GET",
        url: "/api/plan/critical?project=alpha",
        headers: { "x-test-sub": "iss:viewer" },
      });
      expect(criticalRes.statusCode).toBe(200);
      expect(
        PlanCriticalResponseSchema.parse(criticalRes.json()).path.length,
      ).toBeGreaterThanOrEqual(1);

      const verifyRes = await server.inject({
        method: "GET",
        url: "/api/plan/verify?project=alpha",
        headers: { "x-test-sub": "iss:viewer" },
      });
      expect(verifyRes.statusCode).toBe(200);
      expect(PlanVerifyResponseSchema.parse(verifyRes.json()).projectId).toBe(
        alphaId,
      );

      // Viewer is denied POST /api/plan/sync
      const viewerSync = await server.inject({
        method: "POST",
        url: "/api/plan/sync",
        headers: { "x-test-sub": "iss:viewer" },
        payload: { project: "alpha" },
      });
      expect(viewerSync.statusCode).toBe(403);
      expect(viewerSync.json().code).toBe("INSUFFICIENT_ROLE");

      // Operator succeeds on POST /api/plan/sync and receives the synced commit
      const opSync = await server.inject({
        method: "POST",
        url: "/api/plan/sync",
        headers: { "x-test-sub": "iss:operator" },
        payload: { project: "alpha" },
      });
      expect(opSync.statusCode).toBe(200);
      const opSyncBody = PlanSyncResponseSchema.parse(opSync.json());
      expect(opSyncBody.ok).toBe(true);
      expect(opSyncBody.commit).toBe(
        "0123456789abcdef0123456789abcdef01234567",
      );
      expect(syncTrunkForHarvestAsyncMock).toHaveBeenCalled();

      // Trunk fetch failure is surfaced as 502 TRUNK_SYNC_FAILED (#378)
      syncTrunkForHarvestAsyncMock.mockResolvedValueOnce({
        status: "failed",
        reason: "fetch_failed",
        message: "fatal: Authentication failed",
        commit: "2620080989d8948e5b778ce4bb398eb603f0ac86",
      });
      const failedSync = await server.inject({
        method: "POST",
        url: "/api/plan/sync",
        headers: { "x-test-sub": "iss:operator" },
        payload: { project: "alpha" },
      });
      expect(failedSync.statusCode).toBe(502);
      expect(failedSync.json()).toMatchObject({
        ok: false,
        code: "TRUNK_SYNC_FAILED",
        reason: "fetch_failed",
      });

      // Dependency cycle returns 409 PLAN_CYCLE_DETECTED
      const store = new PlanStore(alphaId, db);
      store.addEdge({
        from_id: "010-alpha-api/phase-01",
        to_id: "010-alpha-api/phase-02",
        edge_type: "DEPENDS_ON",
      });
      store.addEdge({
        from_id: "010-alpha-api/phase-02",
        to_id: "010-alpha-api/phase-01",
        edge_type: "DEPENDS_ON",
      });
      const cycleRes = await server.inject({
        method: "GET",
        url: "/api/plan/waves?project=alpha",
        headers: { "x-test-sub": "iss:viewer" },
      });
      expect(cycleRes.statusCode).toBe(409);
      expect(cycleRes.json().code).toBe("PLAN_CYCLE_DETECTED");

      const criticalCycleRes = await server.inject({
        method: "GET",
        url: "/api/plan/critical?project=alpha",
        headers: { "x-test-sub": "iss:viewer" },
      });
      expect(criticalCycleRes.statusCode).toBe(409);
      expect(criticalCycleRes.json().code).toBe("PLAN_CYCLE_DETECTED");

      const badAllRes = await server.inject({
        method: "GET",
        url: "/api/plan/waves?project=alpha&all=maybe",
        headers: { "x-test-sub": "iss:viewer" },
      });
      expect(badAllRes.statusCode).toBe(400);
    } finally {
      await server.close();
      db.close();
    }
  });

  it("FR-005: enforces 403 cross-project RBAC and 404 unknown feature", async () => {
    const planModule = "./plan.js";
    const { planRoutes } = await import(planModule);
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-plan-routes-rbac-"));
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
      principalId: "iss:alpha-only",
      role: "operator",
    });

    const server = fastify();
    try {
      await planRoutes(server, {
        registry,
        db,
        transport: "hosted",
        resolvePrincipal: (req) =>
          req.headers["x-test-sub"] === "iss:alpha-only"
            ? { principalType: "google_sub", principalId: "iss:alpha-only" }
            : undefined,
      });

      const unauth = await server.inject({
        method: "GET",
        url: "/api/plan/features?project=alpha",
      });
      expect(unauth.statusCode).toBe(401);

      const crossProject = await server.inject({
        method: "GET",
        url: "/api/plan/features?project=beta",
        headers: { "x-test-sub": "iss:alpha-only" },
      });
      expect(crossProject.statusCode).toBe(403);

      const missingFeature = await server.inject({
        method: "GET",
        url: "/api/plan/features/999-missing?project=alpha",
        headers: { "x-test-sub": "iss:alpha-only" },
      });
      expect(missingFeature.statusCode).toBe(404);
      expect(missingFeature.json().code).toBe("FEATURE_NOT_FOUND");
    } finally {
      await server.close();
      db.close();
    }
  });
});
