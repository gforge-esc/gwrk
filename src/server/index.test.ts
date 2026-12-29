/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { repositoryGitEnv } from "../adapters/git/process-env.js";
import * as locks from "../adapters/server/instance-lock.js";
import {
  createSqliteOperationsStoreAdapter,
  createSqliteProjectRegistryAdapter,
} from "../adapters/sqlite/index.js";
import { openDatabase } from "../db/index.js";
import { computeProjectId } from "../domain/project-id.js";
import type { EnrolledProject } from "../domain/project-registry.js";
import { PlanStore } from "../engine/plan-store.js";
import type { WorkerExecutionPort } from "../ports/operations-port.js";
import type { GwrkConfig } from "../utils/config.js";
import { DispatchQueue } from "./dispatch.js";
import * as dockerUtils from "./docker.js";
import { HarvestWatcher } from "./harvest-watcher.js";
import { startServer } from "./index.js";
import { SystemMonitor } from "./monitor.js";
import { NetworkMonitor } from "./network.js";
import * as pidUtils from "./pid.js";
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

vi.mock("./sandbox.js", () => {
  return {
    SandboxManager: vi.fn().mockImplementation(() => mockSandbox),
  };
});

const mockConfig: GwrkConfig = {
  project: { name: "test" },
  agents: { define: "gemini", implement: "codex-cloud" },
  server: {
    githubWebhookSecret: "mock_secret",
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

describe("server bootstrap", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSandbox.checkDocker.mockResolvedValue(true);
  });

  it("serves standby HTTP without effects and promotes only through its private socket", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "slot-server-"));
    const runtimeDir = path.join(root, "blue");
    fs.mkdirSync(runtimeDir, { mode: 0o700 });
    const db = openDatabase({ dbPath: path.join(root, "ledger.db") });
    const releaseEffects = vi.fn();
    vi.spyOn(locks, "acquireInstanceLock").mockReturnValue({
      pid: process.pid,
      lockPath: "instance",
      release: vi.fn(),
    });
    vi.spyOn(locks, "acquireSharedLedgerLock").mockReturnValue({
      pid: process.pid,
      lockPath: "ledger",
      release: vi.fn(),
    });
    vi.spyOn(locks, "acquireEffectsLock").mockReturnValue({
      pid: process.pid,
      lockPath: "effects",
      release: releaseEffects,
    });
    const polling = vi
      .spyOn(SystemMonitor.prototype, "startPolling")
      .mockImplementation(() => {});
    const watcherStart = vi
      .spyOn(HarvestWatcher.prototype, "start")
      .mockImplementation(() => {});
    let network: NetworkMonitor | undefined;
    const networkStart = vi
      .spyOn(NetworkMonitor.prototype, "start")
      .mockImplementation(function (this: NetworkMonitor) {
        network = this;
      });
    const queueResume = vi.spyOn(DispatchQueue.prototype, "resume");
    const socketCommand = (action: string) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const socket = connect(path.join(runtimeDir, "deploy.sock"));
        let data = "";
        socket.on("error", reject);
        socket.on("connect", () =>
          socket.write(`${JSON.stringify({ action, deadlineMs: 1000 })}\n`),
        );
        socket.on("data", (chunk) => {
          data += chunk;
        });
        socket.on("end", () => resolve(JSON.parse(data)));
      });
    const server = await startServer(mockConfig, {
      handleSignals: false,
      deployment: { slot: "blue", runtimeDir, port: 0 },
      ledger: { db, projectId: "fixture" },
    });
    try {
      expect(polling).not.toHaveBeenCalled();
      expect(startSlackApp).not.toHaveBeenCalled();
      expect(mockSandbox.pruneSandboxes).not.toHaveBeenCalled();
      const rootResponse = await server.inject({ method: "GET", url: "/" });
      expect(await socketCommand("status")).toMatchObject({
        state: "standby",
        slot: "blue",
      });
      expect(rootResponse.headers["x-gwrk-deploy-slot"]).toBe("blue");
      const rejected = await server.inject({
        method: "POST",
        url: "/api/dispatch",
        payload: {},
      });
      expect(rejected.statusCode).toBe(503);
      expect(rejected.headers["retry-after"]).toBe("5");
      expect(
        fs.statSync(path.join(runtimeDir, "deploy.sock")).mode & 0o777,
      ).toBe(0o600);
      expect(await socketCommand("promote")).toMatchObject({
        ok: true,
        state: "active",
        slot: "blue",
      });
      expect(polling).toHaveBeenCalledOnce();
      let completeGitCheck!: (ok: boolean) => void;
      const gitCheck = new Promise<boolean>((resolve) => {
        completeGitCheck = resolve;
      });
      mockSandbox.checkGit.mockReturnValueOnce(gitCheck);
      network?.emit("network:up");
      const resumesBeforeDrain = queueResume.mock.calls.length;
      expect(await socketCommand("drain")).toMatchObject({
        ok: true,
        state: "drained",
      });
      expect(releaseEffects).toHaveBeenCalledOnce();
      completeGitCheck(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(queueResume).toHaveBeenCalledTimes(resumesBeforeDrain);

      expect(
        (
          await server.inject({
            method: "POST",
            url: "/api/notify",
            payload: {},
          })
        ).statusCode,
      ).toBe(503);
      expect(await socketCommand("resume")).toMatchObject({
        ok: true,
        state: "active",
      });
    } finally {
      await server.close();
      db.close();
      networkStart.mockRestore();
      queueResume.mockRestore();
      polling.mockRestore();
      watcherStart.mockRestore();
      vi.mocked(locks.acquireInstanceLock).mockRestore();
      vi.mocked(locks.acquireSharedLedgerLock).mockRestore();
      vi.mocked(locks.acquireEffectsLock).mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("should start the server and write PID", async () => {
    const server = await startServer(mockConfig, { handleSignals: false });
    expect(server).toBeDefined();

    expect(pidUtils.writePid).toHaveBeenCalledWith(process.pid);

    await server.close();
  });

  it("should respond to /health", async () => {
    const server = await startServer(mockConfig, { handleSignals: false });
    const response = await server.inject({
      method: "GET",
      url: "/health",
    });

    expect(response.statusCode).toBe(200);
    const json = response.json();
    expect(json.status).toBe("ok");
    expect(json.components.server.status).toBe("ok");

    await server.close();
  });

  it("T035: runs startup recovery before draining dispatches and wires operationsStore to status and health", async () => {
    const tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-server-index-")),
    );
    const repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const gitEnv = {
      ...repositoryGitEnv(repoDir),
      GIT_CONFIG_GLOBAL: os.devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Gwrk Test",
      GIT_AUTHOR_EMAIL: "gwrk-test@example.invalid",
      GIT_COMMITTER_NAME: "Gwrk Test",
      GIT_COMMITTER_EMAIL: "gwrk-test@example.invalid",
      GIT_TERMINAL_PROMPT: "0",
    };
    execFileSync("git", ["init", "--template=", "--initial-branch=main"], {
      cwd: repoDir,
      env: gitEnv,
      stdio: "ignore",
    });
    execFileSync(
      "git",
      ["remote", "add", "origin", "git@github.com:org/boot-order.git"],
      { cwd: repoDir, env: gitEnv, stdio: "ignore" },
    );
    const db = openDatabase({ dbPath: path.join(tmpDir, "gwrk.db") });
    vi.spyOn(HarvestWatcher.prototype, "start").mockImplementation(() => {});
    vi.spyOn(SystemMonitor.prototype, "isThrottled").mockReturnValue(false);

    try {
      const registry = createSqliteProjectRegistryAdapter({ db });
      const ops = createSqliteOperationsStoreAdapter({ db });
      const projectId = computeProjectId({
        projectRoot: repoDir,
        remoteOriginUrl: "git@github.com:org/boot-order.git",
        gitCommonDir: path.join(repoDir, ".git"),
      });
      const project: EnrolledProject = registry.enrollProject({
        projectId,
        slug: "boot-order",
        name: "Boot Order",
        repoSlug: "org/boot-order",
        trunkBranch: "main",
        localRoot: repoDir,
        mirrorPath: null,
        runnerPolicy: { allowedKinds: ["local"] },
        slack: {
          workspaceId: "T_BOOT",
          channelId: "C_BOOT",
          sharedChannel: false,
        },
        legacyProjectIds: [],
        createdAt: "2026-11-23T00:00:00.000Z",
        updatedAt: "2026-11-23T00:00:00.000Z",
      });

      // Seed one expired running dispatch (needs recoverOnStartup) and one accepted dispatch (needs drain)
      const stale = ops.acceptDispatch({
        projectId: project.projectId,
        featureId: "049-order",
        phaseId: "phase-01",
        backend: "claude",
        trunkBranch: "main",
        recipient: null,
        newOperationId: "disp-stale-order",
        nowIso: "2026-11-23T09:00:00.000Z",
      });
      ops.claimDispatchLease({
        operationId: stale.operationId,
        leaseOwner: "old-daemon",
        nowIso: "2026-11-23T09:00:01.000Z",
        leaseExpiresAt: "2026-11-23T09:05:00.000Z",
      });
      ops.acceptDispatch({
        projectId: project.projectId,
        featureId: "049-order",
        phaseId: "phase-02",
        backend: "claude",
        trunkBranch: "main",
        recipient: null,
        newOperationId: "disp-queued-order",
        nowIso: "2026-11-23T09:01:00.000Z",
      });

      const events: string[] = [];
      const worker: WorkerExecutionPort = {
        inspectRecoveredWork: async (input) => {
          events.push(`inspect:${input.operationId}`);
          return {
            workerState: "stopped",
            pullRequestLookup: "complete",
            openPullRequest: {
              operationId: input.operationId,
              prNumber: 12,
              prUrl: "https://github.com/org/boot-order/pull/12",
            },
            mergedPullRequest: null,
            completedManifestRunId: null,
            sandboxDir: null,
          };
        },
        launchPhaseShip: async (input) => {
          events.push(`launch:${input.phaseId}`);
          return { exitCode: 0, stderr: "" };
        },
        cleanupStaleSandbox: async () => {},
      };

      const server = await startServer(mockConfig, {
        handleSignals: false,
        projectRoot: tmpDir,
        ledger: { db, projectId: project.projectId },
        registry,
        operationsStore: ops,
        worker,
        clock: {
          nowIso: () => "2026-11-23T10:00:00.000Z",
          nowMs: () => Date.parse("2026-11-23T10:00:00.000Z"),
        },
        heartbeatIntervalMs: null,
      });

      try {
        await vi.waitFor(() => {
          expect(events).toContain("launch:phase-02");
        });
        expect(events[0]).toBe("inspect:disp-stale-order");
        expect(events.indexOf("inspect:disp-stale-order")).toBeLessThan(
          events.indexOf("launch:phase-02"),
        );

        const statusRes = await server.inject({
          method: "GET",
          url: `/api/status?projectId=${project.projectId}`,
        });
        expect(statusRes.statusCode).toBe(200);
        expect(statusRes.json().operations).toBeDefined();
        expect(statusRes.json().operations.projectId).toBe(project.projectId);

        const healthRes = await server.inject({
          method: "GET",
          url: "/api/health",
        });
        expect(healthRes.statusCode).toBe(200);
        expect(healthRes.json().outbox).toBeDefined();
        expect(healthRes.json().harvest).toBeDefined();
      } finally {
        await server.close();
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("TR-012 / FR-013: wires sharedDb into statusRoutes and passes db and operationsStore to startSlackApp", async () => {
    const tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-server-wire-")),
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
      ["remote", "add", "origin", "https://github.com/org/wired-index.git"],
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
        remoteOriginUrl: "https://github.com/org/wired-index.git",
        gitCommonDir: path.join(repoDir, ".git"),
      });
      registry.enrollProject({
        projectId,
        slug: "wired-index",
        name: "Wired Index",
        repoSlug: "org/wired-index",
        trunkBranch: "main",
        localRoot: repoDir,
        mirrorPath: null,
        runnerPolicy: { allowedKinds: ["local"] },
        slack: {
          workspaceId: "T_WIRE_IDX",
          channelId: "C_WIRE_IDX",
          sharedChannel: false,
        },
        legacyProjectIds: [],
        createdAt: "2026-12-29T00:00:00.000Z",
        updatedAt: "2026-12-29T00:00:00.000Z",
      });

      const store = new PlanStore(projectId, db);
      store.addFeature({
        id: "056-wired-index",
        name: "056-wired-index",
        status: "DEFINED",
        sp_total: 4,
      });
      store.addPhase({
        id: "056-wired-index/phase-01",
        feature_id: "056-wired-index",
        name: "Wired Index Phase",
        status: "PLANNED",
        health: "CLEAN",
        sp_estimate: 4,
        seq: 1,
      });
      ops.saveHarvestCursor({
        projectId,
        lastPolledAt: "2026-12-29T12:00:00.000Z",
        lastTerminalAt: "2026-12-29T11:55:00.000Z",
        lastPrNumber: 56,
        lastError: null,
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
        const body = statusRes.json();
        expect(body.plan).toBeDefined();
        expect(body.plan.readyQueue).toEqual([
          expect.objectContaining({ id: "056-wired-index/phase-01" }),
        ]);
        expect(body.harvestCursor).toEqual({
          lastPolledAt: "2026-12-29T12:00:00.000Z",
          lastTerminalAt: "2026-12-29T11:55:00.000Z",
          lastPrNumber: 56,
          lastError: null,
        });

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

  // TODO: ensureDocker is called inside Fastify's plugin chain, which swallows
  // the rejection. This test needs to be redesigned once Docker checks are moved
  // to a pre-flight guard before server.listen().
  it.todo("should fail to start if Docker is not available");
});
