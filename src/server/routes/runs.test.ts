/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { repositoryGitEnv } from "../../adapters/git/process-env.js";
import { resolveProjectId } from "../../adapters/git/project-id.js";
import { createSqliteProjectRegistryAdapter } from "../../adapters/sqlite/index.js";
import { openDatabase } from "../../db/index.js";
import { findOpenPr, listOpenPrs, recordRun } from "../../db/runs.js";
import {
  PostRunResponseSchema,
  RUN_LOG_SNIPPET_MAX_CHARS,
  RunDetailResponseSchema,
  RunsListResponseSchema,
} from "../../domain/plan-api.js";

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

describe("FR-007 / US-006 / TR-007: GET and POST /api/runs routes", () => {
  it("FR-007: ingests remote runs and serves bounded redacted run detail", async () => {
    const runsModule = "./runs.js";
    const { runsRoutes } = await import(runsModule);
    const dbRunsModule = "../../db/runs.js";
    const { getProjectRunById, listProjectRuns } = await import(dbRunsModule);
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-runs-route-"));
    tempDirs.push(tmp);
    const alphaRoot = initGitRepo(join(tmp, "alpha"), "org/alpha");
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
      principalId: "iss:operator",
      role: "operator",
    });

    const server = fastify();
    try {
      await runsRoutes(server, {
        registry,
        db,
        transport: "hosted",
        resolvePrincipal: () => ({
          principalType: "google_sub",
          principalId: "iss:operator",
        }),
      });

      // 1. Start a remote running run (HTTP 201)
      const createRes = await server.inject({
        method: "POST",
        url: "/api/runs",
        payload: {
          project: "alpha",
          featureId: "057-remote",
          phaseId: "phase-03",
          command: "ship",
          status: "running",
          agentBackend: "agy",
          deviceId: "laptop-01",
          hostname: "macbook-pro",
        },
      });
      expect(createRes.statusCode).toBe(201);
      const created = PostRunResponseSchema.parse(createRes.json());
      expect(created.projectId).toBe(alphaId);

      // 2. Finish the run with PR metadata (HTTP 200) -> feeds findOpenPr and listOpenPrs
      const finishRes = await server.inject({
        method: "POST",
        url: "/api/runs",
        payload: {
          project: "alpha",
          runId: created.runId,
          featureId: "057-remote",
          phaseId: "phase-03",
          command: "ship",
          status: "completed",
          exitCode: 0,
          durationS: 145,
          prNumber: 412,
          prUrl: "https://github.com/org/alpha/pull/412",
          tokensIn: 2500,
          tokensOut: 900,
          costUsd: 0.42,
        },
      });
      expect(finishRes.statusCode).toBe(200);
      expect(PostRunResponseSchema.parse(finishRes.json()).runId).toBe(
        created.runId,
      );

      // Verify DB queries and Slack merge lookup resolution (ADR-003)
      expect(findOpenPr("057-remote", alphaId, "phase-03", db)).toEqual({
        pr_number: 412,
        pr_url: "https://github.com/org/alpha/pull/412",
      });
      expect(listOpenPrs(alphaId, db)).toEqual([
        expect.objectContaining({
          feature_id: "057-remote",
          phase_id: "phase-03",
          pr_number: 412,
        }),
      ]);
      expect(
        listProjectRuns(alphaId, { featureId: "057-remote", limit: 10 }, db),
      ).toHaveLength(1);
      expect(getProjectRunById(alphaId, created.runId, db)?.pr_number).toBe(
        412,
      );

      // 3. Seed a run with a large log file containing a canary secret inside checkout
      const canarySecret =
        "gwrk_v1.cred_log_01.ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmno_0";
      const logDir = join(alphaRoot, ".runs");
      mkdirSync(logDir, { recursive: true });
      const inRepoLog = join(logDir, "ship.log");
      writeFileSync(
        inRepoLog,
        `${"X".repeat(6000)}\nAuthorization: Bearer ${canarySecret}\nTAIL_MARKER\n`,
      );
      const loggedRunId = recordRun(
        {
          project_id: alphaId,
          feature_id: "057-remote",
          phase_id: "phase-03",
          command: "ship",
          log_file: inRepoLog,
          status: "failed",
          exit_code: 1,
        },
        db,
      );

      // 4. List runs via GET /api/runs
      const listRes = await server.inject({
        method: "GET",
        url: "/api/runs?project=alpha&feature=057-remote&limit=10",
      });
      expect(listRes.statusCode).toBe(200);
      const list = RunsListResponseSchema.parse(listRes.json());
      expect(list.runs.length).toBe(2);

      // 5. Inspect bounded redacted detail via GET /api/runs?runId=
      const detailRes = await server.inject({
        method: "GET",
        url: `/api/runs?project=alpha&runId=${loggedRunId}`,
      });
      expect(detailRes.statusCode).toBe(200);
      const detail = RunDetailResponseSchema.parse(detailRes.json());
      expect(detail.run.logSnippet).not.toBeNull();
      expect((detail.run.logSnippet ?? "").length).toBeLessThanOrEqual(
        RUN_LOG_SNIPPET_MAX_CHARS,
      );
      expect(detail.run.logSnippet).toContain("TAIL_MARKER");
      expect(detail.run.logSnippet).not.toContain(canarySecret);

      // 6. Confine log_file reads to verified checkout (escape path returns null)
      const outsideLog = join(tmp, "outside-secret.log");
      writeFileSync(outsideLog, "OUTSIDE_SECRET_CONTENT");
      const escapedRunId = recordRun(
        {
          project_id: alphaId,
          feature_id: "057-remote",
          command: "ship",
          log_file: outsideLog,
        },
        db,
      );
      const escapedRes = await server.inject({
        method: "GET",
        url: `/api/runs?project=alpha&runId=${escapedRunId}`,
      });
      expect(escapedRes.statusCode).toBe(200);
      expect(
        RunDetailResponseSchema.parse(escapedRes.json()).run.logSnippet,
      ).toBeNull();
    } finally {
      await server.close();
      db.close();
    }
  });

  it("FR-007: enforces operate RBAC on POST and prevents cross-project run access", async () => {
    const runsModule = "./runs.js";
    const { runsRoutes } = await import(runsModule);
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-runs-rbac-"));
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
      principalId: "iss:alpha-viewer",
      role: "viewer",
    });
    registry.setRoleBinding({
      projectId: alphaId,
      principalType: "google_sub",
      principalId: "iss:alpha-op",
      role: "operator",
    });

    const betaRunId = recordRun(
      {
        project_id: betaId,
        feature_id: "057-secret",
        command: "ship",
        status: "completed",
      },
      db,
    );

    const server = fastify();
    try {
      await runsRoutes(server, {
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

      // Unauthenticated -> 401
      const unauth = await server.inject({
        method: "GET",
        url: "/api/runs?project=alpha",
      });
      expect(unauth.statusCode).toBe(401);

      // Viewer denied POST /api/runs -> 403
      const viewerPost = await server.inject({
        method: "POST",
        url: "/api/runs",
        headers: { "x-test-sub": "iss:alpha-viewer" },
        payload: {
          project: "alpha",
          featureId: "057-remote",
          command: "ship",
        },
      });
      expect(viewerPost.statusCode).toBe(403);
      expect(viewerPost.json().code).toBe("INSUFFICIENT_ROLE");

      // Alpha operator requesting Beta's runId under project=alpha -> 404 RUN_NOT_FOUND
      const crossRead = await server.inject({
        method: "GET",
        url: `/api/runs?project=alpha&runId=${betaRunId}`,
        headers: { "x-test-sub": "iss:alpha-op" },
      });
      expect(crossRead.statusCode).toBe(404);
      expect(crossRead.json().code).toBe("RUN_NOT_FOUND");

      // Alpha operator attempting to overwrite Beta's runId -> 404 RUN_NOT_FOUND
      const crossWrite = await server.inject({
        method: "POST",
        url: "/api/runs",
        headers: { "x-test-sub": "iss:alpha-op" },
        payload: {
          project: "alpha",
          runId: betaRunId,
          featureId: "057-secret",
          command: "ship",
          status: "failed",
        },
      });
      expect(crossWrite.statusCode).toBe(404);
      expect(crossWrite.json().code).toBe("RUN_NOT_FOUND");

      // Invalid limit > 200 -> 400
      const badLimit = await server.inject({
        method: "GET",
        url: "/api/runs?project=alpha&limit=500",
        headers: { "x-test-sub": "iss:alpha-op" },
      });
      expect(badLimit.statusCode).toBe(400);

      // Malformed POST body -> 400
      const badBody = await server.inject({
        method: "POST",
        url: "/api/runs",
        headers: { "x-test-sub": "iss:alpha-op" },
        payload: {
          project: "alpha",
          featureId: "057-remote",
          command: "ship",
          prUrl: "file:///etc/passwd",
        },
      });
      expect(badBody.statusCode).toBe(400);

      // Strict schema rejects caller-supplied logFile -> 400
      const rejectedLogFile = await server.inject({
        method: "POST",
        url: "/api/runs",
        headers: { "x-test-sub": "iss:alpha-op" },
        payload: {
          project: "alpha",
          featureId: "057-remote",
          command: "ship",
          logFile: "/etc/passwd",
        },
      });
      expect(rejectedLogFile.statusCode).toBe(400);

      // Symlinked log_file inside checkout pointing outside returns null logSnippet
      const outsideTarget = join(tmp, "symlink-secret.log");
      writeFileSync(outsideTarget, "SYMLINK_SECRET_CONTENT");
      const linkDir = join(alphaRoot, ".runs");
      mkdirSync(linkDir, { recursive: true });
      const symlinkPath = join(linkDir, "escape.log");
      symlinkSync(outsideTarget, symlinkPath);
      const symlinkRunId = recordRun(
        {
          project_id: alphaId,
          feature_id: "057-remote",
          command: "ship",
          log_file: symlinkPath,
        },
        db,
      );
      const symlinkDetail = await server.inject({
        method: "GET",
        url: `/api/runs?project=alpha&runId=${symlinkRunId}`,
        headers: { "x-test-sub": "iss:alpha-op" },
      });
      expect(symlinkDetail.statusCode).toBe(200);
      expect(
        RunDetailResponseSchema.parse(symlinkDetail.json()).run.logSnippet,
      ).toBeNull();
    } finally {
      await server.close();
      db.close();
    }
  });

  it("FR-007: records completed single-shot POST /api/runs and tracks work for slot drains", async () => {
    const runsModule = "./runs.js";
    const { runsRoutes } = await import(runsModule);
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-runs-single-"));
    tempDirs.push(tmp);
    const alphaRoot = initGitRepo(join(tmp, "alpha"), "org/alpha");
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
      principalId: "iss:op",
      role: "operator",
    });

    const tracked: Promise<unknown>[] = [];
    const server = fastify();
    try {
      await runsRoutes(server, {
        registry,
        db,
        transport: "hosted",
        trackWork: (work: Promise<unknown>) => tracked.push(work),
        resolvePrincipal: () => ({
          principalType: "google_sub",
          principalId: "iss:op",
        }),
      });

      const res = await server.inject({
        method: "POST",
        url: "/api/runs",
        payload: {
          project: "alpha",
          featureId: "057-single",
          phaseId: "phase-03",
          command: "ship",
          status: "completed",
          exitCode: 0,
          durationS: 88,
          prNumber: 901,
          prUrl: "https://github.com/org/alpha/pull/901",
        },
      });
      expect(res.statusCode).toBe(201);
      const parsed = PostRunResponseSchema.parse(res.json());
      expect(parsed.projectId).toBe(alphaId);
      expect(tracked).toHaveLength(1);
      expect(findOpenPr("057-single", alphaId, "phase-03", db)).toEqual({
        pr_number: 901,
        pr_url: "https://github.com/org/alpha/pull/901",
      });
    } finally {
      await server.close();
      db.close();
    }
  });
});
