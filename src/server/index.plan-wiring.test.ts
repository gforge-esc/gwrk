/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { repositoryGitEnv } from "../adapters/git/process-env.js";
import {
  createSqliteOperationsStoreAdapter,
  createSqliteProjectRegistryAdapter,
} from "../adapters/sqlite/index.js";
import { openDatabase } from "../db/index.js";
import { computeProjectId } from "../domain/project-id.js";
import { PlanStore } from "../engine/plan-store.js";
import type { GwrkConfig } from "../utils/config.js";
import { HarvestWatcher } from "./harvest-watcher.js";
import { startServer } from "./index.js";
import { SystemMonitor } from "./monitor.js";
import { startSlackApp } from "./slack.js";

vi.mock("./docker.js", () => ({
  ensureDocker: vi.fn().mockResolvedValue({ installed: true, running: true }),
}));

vi.mock("./pid.js", () => ({
  writePid: vi.fn(),
  readPid: vi.fn(),
  removePid: vi.fn(),
  isPidRunning: vi.fn(),
}));

vi.mock("./slack.js", () => ({
  isSlackConnected: vi.fn().mockResolvedValue(true),
  getSlackApp: vi.fn().mockReturnValue({
    client: { auth: { test: vi.fn().mockResolvedValue({ ok: true }) } },
  }),
  startSlackApp: vi.fn().mockResolvedValue(undefined),
  stopSlackApp: vi.fn().mockResolvedValue(undefined),
}));

const mockSandbox = {
  checkDocker: vi.fn().mockResolvedValue(true),
  checkGit: vi.fn().mockResolvedValue(true),
  pauseAll: vi.fn().mockResolvedValue(undefined),
  unpauseAll: vi.fn().mockResolvedValue(undefined),
  listSandboxes: vi.fn().mockResolvedValue([]),
  pruneSandboxes: vi.fn().mockResolvedValue(undefined),
};

vi.mock("./sandbox.js", () => ({
  SandboxManager: vi.fn().mockImplementation(() => mockSandbox),
}));

const mockConfig: GwrkConfig = {
  project: { name: "wiring-test" },
  agents: { define: "gemini", implement: "codex-cloud" },
  server: {
    githubWebhookSecret: "wiring-secret",
    port: 0,
    host: "localhost",
    heartbeatIntervalMs: 1000,
    networkCheckIntervalMs: 1000,
  },
  parallelism: {
    local: { maxCpu: 80, maxMem: 80, minDiskGb: 10, maxClones: 2 },
    cloud: { maxConcurrent: 10 },
  },
};

describe.skip("FR-013 / TR-012: Server wiring of sharedDb and operationsStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("wires sharedDb into statusRoutes and passes db and operationsStore to startSlackApp", async () => {
    const tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-server-plan-wire-")),
    );
    const repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const gitEnv = {
      ...repositoryGitEnv(repoDir),
      GIT_CONFIG_GLOBAL: os.devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    };
    execFileSync("git", ["init", "--quiet", "--initial-branch=main"], {
      cwd: repoDir,
      env: gitEnv,
    });
    execFileSync(
      "git",
      ["remote", "add", "origin", "https://github.com/org/wired.git"],
      { cwd: repoDir, env: gitEnv },
    );

    const db = openDatabase({ dbPath: path.join(tmpDir, "gwrk.db") });
    vi.spyOn(HarvestWatcher.prototype, "start").mockImplementation(() => {});
    vi.spyOn(SystemMonitor.prototype, "isThrottled").mockReturnValue(false);

    try {
      const registry = createSqliteProjectRegistryAdapter({ db });
      const ops = createSqliteOperationsStoreAdapter({ db });
      const projectId = computeProjectId({
        projectRoot: repoDir,
        remoteOriginUrl: "https://github.com/org/wired.git",
        gitCommonDir: path.join(repoDir, ".git"),
      });
      registry.enrollProject({
        projectId,
        slug: "wired",
        name: "Wired",
        repoSlug: "org/wired",
        trunkBranch: "main",
        localRoot: repoDir,
        mirrorPath: null,
        runnerPolicy: { allowedKinds: ["local"] },
        slack: {
          workspaceId: "T_WIRE",
          channelId: "C_WIRE",
          sharedChannel: false,
        },
        legacyProjectIds: [],
        createdAt: "2026-12-29T00:00:00.000Z",
        updatedAt: "2026-12-29T00:00:00.000Z",
      });

      const store = new PlanStore(projectId, db);
      store.addFeature({
        id: "056-wired",
        name: "056-wired",
        status: "DEFINED",
        sp_total: 3,
      });
      store.addPhase({
        id: "056-wired/phase-01",
        feature_id: "056-wired",
        name: "Wired Phase",
        status: "PLANNED",
        health: "CLEAN",
        sp_estimate: 3,
        seq: 1,
      });

      const server = await startServer(mockConfig, {
        handleSignals: false,
        projectRoot: tmpDir,
        ledger: { db, projectId },
        registry,
        operationsStore: ops,
        heartbeatIntervalMs: null,
      });

      try {
        const statusRes = await server.inject({
          method: "GET",
          url: `/api/status?projectId=${projectId}`,
        });
        expect(statusRes.statusCode).toBe(200);
        expect(statusRes.json().plan).toBeDefined();
        expect(statusRes.json().plan.readyQueue).toEqual([
          expect.objectContaining({ id: "056-wired/phase-01" }),
        ]);

        expect(startSlackApp).toHaveBeenCalledWith(
          expect.objectContaining({
            db,
            operationsStore: ops,
          }),
        );
      } finally {
        await server.close();
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
