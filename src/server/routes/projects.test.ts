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
import { recordRun } from "../../db/runs.js";
import { ProjectsResponseSchema } from "../../domain/plan-api.js";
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

function writeDecisionIndex(repoRoot: string, rows: string[]): void {
  const dir = join(repoRoot, ".gwrk", "decisions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "index.md"),
    [
      "# Architecture Decision Index",
      "> Generated from `docs/decisions/`",
      "",
      "| ADR | Scope | Status | Constraint |",
      "|---|---|---|---|",
      ...rows,
      "",
    ].join("\n"),
  );
}

describe("FR-004 / US-003 / TR-004: GET /api/projects portfolio route", () => {
  it("FR-004: returns authorized portfolio summaries with zero cross-project leaks", async () => {
    const projectsModule = "./projects.js";
    const { projectsRoutes } = await import(projectsModule);
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-projects-route-"));
    tempDirs.push(tmp);

    const alphaRoot = initGitRepo(join(tmp, "alpha"), "org/alpha");
    const betaRoot = initGitRepo(join(tmp, "beta"), "private/beta-secret");
    const alphaId = resolveProjectId(alphaRoot);
    const betaId = resolveProjectId(betaRoot);

    // Alpha specs + decision index with 2 Proposed and 1 Decided ADR
    mkdirSync(join(alphaRoot, "specs", "001-open-init"), { recursive: true });
    writeFileSync(
      join(alphaRoot, "specs", "001-open-init", "spec.md"),
      "# Spec 001\n",
    );
    writeDecisionIndex(alphaRoot, [
      "| ADR-001 | core | Decided | MUST keep gates |",
      "| ADR-002 | target | Proposed | MUST isolate domain |",
      "| ADR-003 | release | Proposed | MUST verify standby |",
    ]);

    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      projectId: alphaId,
      slug: "alpha",
      name: "Alpha",
      repoSlug: "org/alpha",
      trunkBranch: "main",
      notificationPolicy: "full",
      localRoot: alphaRoot,
      mirrorPath: null,
      runnerPolicy: { allowedKinds: ["local", "hosted"] },
      slack: null,
      legacyProjectIds: [],
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    });
    registry.enrollProject({
      projectId: betaId,
      slug: "beta-secret",
      name: "Beta Secret",
      repoSlug: "private/beta-secret",
      trunkBranch: "main",
      notificationPolicy: "metadata-only",
      localRoot: betaRoot,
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
      principalId: "iss:alpha-viewer",
      role: "viewer",
    });

    const alphaStore = new PlanStore(alphaId, db);
    alphaStore.addFeature({
      id: "001-open-init",
      name: "Open Initiative",
      status: "IN_PROGRESS",
      sp_total: 5,
    });
    alphaStore.addFeature({
      id: "002-shipped-init",
      name: "Shipped Initiative",
      status: "SHIPPED",
      sp_total: 3,
    });

    recordRun(
      {
        project_id: alphaId,
        feature_id: "001-open-init",
        phase_id: "phase-01",
        command: "ship",
        pr_number: 101,
        pr_url: "https://github.com/org/alpha/pull/101",
        status: "shipped",
      },
      db,
    );
    recordRun(
      {
        project_id: betaId,
        feature_id: "999-secret",
        phase_id: "phase-01",
        command: "ship",
        pr_number: 999,
        pr_url: "https://github.com/private/beta-secret/pull/999",
        status: "shipped",
      },
      db,
    );

    const queue = {
      getActiveCount: vi.fn((pid?: string) => (pid === alphaId ? 2 : 7)),
    };

    const server = fastify();
    try {
      await projectsRoutes(server, {
        registry,
        db,
        queue,
        transport: "hosted",
        resolvePrincipal: (req) => {
          const sub = req.headers["x-test-sub"];
          return typeof sub === "string"
            ? { principalType: "google_sub", principalId: sub }
            : undefined;
        },
      });

      const res = await server.inject({
        method: "GET",
        url: "/api/projects",
        headers: { "x-test-sub": "iss:alpha-viewer" },
      });
      expect(res.statusCode).toBe(200);
      const parsed = ProjectsResponseSchema.parse(res.json());
      expect(parsed.projects).toHaveLength(1);
      expect(parsed.projects[0]).toMatchObject({
        projectId: alphaId,
        slug: "alpha",
        name: "Alpha",
        repoSlug: "org/alpha",
        trunkBranch: "main",
        notificationPolicy: "full",
        openInitiativeCount: 1,
        totalInitiativeCount: 2,
        openPrCount: 1,
        proposedAdrCount: 2,
        activeAgentCount: 2,
      });
      expect(JSON.stringify(res.json())).not.toContain("beta-secret");

      // Principal with zero role bindings gets an empty list
      const zeroRes = await server.inject({
        method: "GET",
        url: "/api/projects",
        headers: { "x-test-sub": "iss:nobody" },
      });
      expect(zeroRes.statusCode).toBe(200);
      expect(ProjectsResponseSchema.parse(zeroRes.json())).toEqual({
        projects: [],
      });
    } finally {
      await server.close();
      db.close();
    }
  });

  it("FR-004: rejects unauthenticated hosted portfolio request with 401", async () => {
    const projectsModule = "./projects.js";
    const { projectsRoutes } = await import(projectsModule);
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-projects-unauth-"));
    tempDirs.push(tmp);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    const server = fastify();
    try {
      await projectsRoutes(server, {
        registry,
        db,
        transport: "hosted",
        resolvePrincipal: () => undefined,
      });
      const res = await server.inject({
        method: "GET",
        url: "/api/projects",
      });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({
        ok: false,
        code: "REMOTE_AUTH_REQUIRED",
      });
    } finally {
      await server.close();
      db.close();
    }
  });

  it("FR-004: degrades proposedAdrCount and driftCount cleanly when checkout or index is absent", async () => {
    const projectsModule = "./projects.js";
    const { countProposedAdrsFromCheckout } = await import(projectsModule);
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-projects-degrade-"));
    tempDirs.push(tmp);
    const cleanRoot = initGitRepo(join(tmp, "clean"), "org/clean");
    expect(countProposedAdrsFromCheckout(undefined)).toBeNull();
    expect(countProposedAdrsFromCheckout(cleanRoot)).toBe(0);

    // Project with disallowed hosted runner policy is omitted in hosted mode
    const localOnlyRoot = initGitRepo(join(tmp, "local-only"), "org/local");
    const localOnlyId = resolveProjectId(localOnlyRoot);
    const cleanId = resolveProjectId(cleanRoot);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      projectId: cleanId,
      slug: "clean",
      name: "Clean",
      repoSlug: "org/clean",
      trunkBranch: "main",
      localRoot: cleanRoot,
      mirrorPath: null,
      runnerPolicy: { allowedKinds: ["local", "hosted"] },
      slack: null,
      legacyProjectIds: [],
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    });
    registry.enrollProject({
      projectId: localOnlyId,
      slug: "local-only",
      name: "Local Only",
      repoSlug: "org/local",
      trunkBranch: "main",
      localRoot: localOnlyRoot,
      mirrorPath: null,
      runnerPolicy: { allowedKinds: ["local"] },
      slack: null,
      legacyProjectIds: [],
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    });
    for (const pid of [cleanId, localOnlyId]) {
      registry.setRoleBinding({
        projectId: pid,
        principalType: "google_sub",
        principalId: "iss:viewer",
        role: "viewer",
      });
    }

    const { projectsRoutes } = await import(projectsModule);
    const server = fastify();
    try {
      await projectsRoutes(server, {
        registry,
        db,
        transport: "hosted",
        resolvePrincipal: () => ({
          principalType: "google_sub",
          principalId: "iss:viewer",
        }),
      });
      const res = await server.inject({
        method: "GET",
        url: "/api/projects",
      });
      expect(res.statusCode).toBe(200);
      const parsed = ProjectsResponseSchema.parse(res.json());
      expect(parsed.projects).toHaveLength(1);
      expect(parsed.projects[0]).toMatchObject({
        projectId: cleanId,
        slug: "clean",
        notificationPolicy: "full",
        openInitiativeCount: 0,
        totalInitiativeCount: 0,
        proposedAdrCount: 0,
        driftCount: null,
      });
    } finally {
      await server.close();
      db.close();
    }
  });
});
