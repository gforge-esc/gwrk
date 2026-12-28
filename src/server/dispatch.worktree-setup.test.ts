/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Mock,
  type Mocked,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  createSqliteOperationsStoreAdapter,
  createSqliteProjectRegistryAdapter,
} from "../adapters/sqlite/index.js";
import { openDatabase } from "../db/index.js";
import { ShipOrchestrator } from "../engine/ship-orchestrator.js";
import type { WorkerExecutionPort } from "../ports/operations-port.js";
import type { GwrkConfig } from "../utils/config.js";
import { DispatchQueue } from "./dispatch.js";
import { SystemMonitor } from "./monitor.js";
import { SandboxManager } from "./sandbox.js";
import { launchShipProcess } from "./ship-process.js";

vi.mock("./monitor.js");
vi.mock("./sandbox.js");
vi.mock("./persistence.js");
vi.mock("./slack-notify.js");
vi.mock("../engine/ship-orchestrator.js", () => ({
  ShipOrchestrator: vi.fn(),
}));
vi.mock("../db/runs.js", () => ({
  startRun: vi.fn().mockReturnValue(42),
  finishRun: vi.fn(),
}));
vi.mock("./ship-process.js", async () => {
  const actual =
    await vi.importActual<typeof import("./ship-process.js")>(
      "./ship-process.js",
    );
  return {
    ...actual,
    launchShipProcess: vi.fn(),
  };
});

function writeProjectConfig(dir: string, name: string, setup?: string): void {
  const config: Record<string, unknown> = {
    project: { name },
  };
  if (setup !== undefined) {
    config.worktree = { setup };
  }
  writeFileSync(
    join(dir, ".gwrkrc.json"),
    `${JSON.stringify(config, null, 2)}\n`,
    "utf-8",
  );
}

describe("DispatchQueue per-project worktree.setup (Issue #312)", () => {
  let tempRoot: string;
  let serverRoot: string;
  let projectARoot: string;
  let projectBRoot: string;
  let projectCRoot: string;
  let mockMonitor: Mocked<SystemMonitor>;
  let mockSandbox: Mocked<SandboxManager>;

  const serverConfig: GwrkConfig = {
    project: { name: "gwrk-server" },
    agents: { define: "claude", implement: "claude" },
    worktree: { setup: "echo server-default-setup" },
    server: {
      port: 18790,
      host: "localhost",
      heartbeatIntervalMs: 1000,
      networkCheckIntervalMs: 1000,
    },
    parallelism: {
      local: { maxCpu: 80, maxMem: 80, minDiskGb: 10, maxClones: 2 },
      cloud: { maxConcurrent: 10 },
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    tempRoot = mkdtempSync(join(tmpdir(), "gwrk-issue-312-"));
    serverRoot = mkdtempSync(join(tempRoot, "server-"));
    projectARoot = mkdtempSync(join(tempRoot, "project-a-"));
    projectBRoot = mkdtempSync(join(tempRoot, "project-b-"));
    projectCRoot = mkdtempSync(join(tempRoot, "project-c-"));

    writeProjectConfig(serverRoot, "gwrk-server", "echo server-default-setup");
    writeProjectConfig(
      projectARoot,
      "alpha-repo",
      "pnpm install --frozen-lockfile",
    );
    writeProjectConfig(
      projectBRoot,
      "daybook",
      "bun install --frozen-lockfile",
    );
    writeProjectConfig(projectCRoot, "bare-repo");

    mockMonitor = new SystemMonitor() as Mocked<SystemMonitor>;
    mockMonitor.getMetrics = vi.fn().mockReturnValue({
      cpuPercent: 10,
      memPercent: 20,
      freeDiskGb: 50,
    });
    mockMonitor.canAcceptWork = vi.fn().mockReturnValue({ allowed: true });
    mockSandbox = new SandboxManager(serverRoot) as Mocked<SandboxManager>;
    mockSandbox.createSandbox.mockResolvedValue(join(tempRoot, "worktree"));
    mockSandbox.destroySandbox.mockResolvedValue(undefined);

    (SandboxManager as unknown as Mock).mockImplementation(() => mockSandbox);
    (ShipOrchestrator as unknown as Mock).mockImplementation(() => ({
      run: vi.fn().mockResolvedValue(0),
      getResult: vi.fn().mockReturnValue({
        stage: "DONE",
        prNumber: 77,
        prUrl: "https://github.com/org/repo/pull/77",
      }),
    }));
    (launchShipProcess as unknown as Mock).mockResolvedValue({
      exitCode: 0,
      prNumber: 77,
      prUrl: "https://github.com/org/repo/pull/77",
    });
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it("passes each project's own worktree.setup to launchShipProcess in durable worker mode", async () => {
    const db = openDatabase(":memory:");
    const store = createSqliteOperationsStoreAdapter({ db });
    const registry = createSqliteProjectRegistryAdapter({ db });

    const queue = new DispatchQueue(
      serverConfig,
      mockMonitor,
      mockSandbox,
      serverRoot,
      { db, projectId: "server-project" },
      undefined,
      { store, registry },
    );

    const worker = (
      queue as unknown as {
        createDefaultWorkerPort: () => WorkerExecutionPort;
      }
    ).createDefaultWorkerPort();

    await worker.launchPhaseShip({
      featureId: "001-alpha",
      phaseId: "phase-01",
      backend: "claude",
      projectRoot: projectARoot,
      trunkBranch: "develop",
      branchName: "feat/001-alpha",
    });

    await worker.launchPhaseShip({
      featureId: "005-daybook",
      phaseId: "phase-02",
      backend: "claude",
      projectRoot: projectBRoot,
      trunkBranch: "main",
      branchName: "feat/005-daybook",
    });

    await worker.launchPhaseShip({
      featureId: "009-bare",
      phaseId: "phase-01",
      backend: "claude",
      projectRoot: projectCRoot,
      trunkBranch: "main",
      branchName: "feat/009-bare",
    });

    expect(launchShipProcess).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        stateRoot: projectARoot,
        setup: "pnpm install --frozen-lockfile",
      }),
      expect.anything(),
    );
    expect(launchShipProcess).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        stateRoot: projectBRoot,
        setup: "bun install --frozen-lockfile",
      }),
      expect.anything(),
    );
    expect(launchShipProcess).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        stateRoot: projectCRoot,
        setup: undefined,
      }),
      expect.anything(),
    );

    db.close();
  });

  it("passes each project's own worktree.setup to createSandbox in runDispatch", async () => {
    const queue = new DispatchQueue(
      serverConfig,
      mockMonitor,
      mockSandbox,
      serverRoot,
    );

    const runDispatch = (
      queue as unknown as {
        runDispatch: (record: {
          id: string;
          featureId: string;
          phaseId: string;
          projectId: string;
          projectRoot: string;
          trunkBranch: string;
          backend: string;
          status: string;
          attempts: unknown[];
          createdAt: number;
          updatedAt: number;
        }) => Promise<void>;
      }
    ).runDispatch.bind(queue);

    await runDispatch({
      id: "disp-a",
      featureId: "001-alpha",
      phaseId: "phase-01",
      projectId: "proj-a",
      projectRoot: projectARoot,
      trunkBranch: "develop",
      backend: "claude",
      status: "queued",
      attempts: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    await runDispatch({
      id: "disp-b",
      featureId: "005-daybook",
      phaseId: "phase-02",
      projectId: "proj-b",
      projectRoot: projectBRoot,
      trunkBranch: "main",
      backend: "claude",
      status: "queued",
      attempts: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    await runDispatch({
      id: "disp-c",
      featureId: "009-bare",
      phaseId: "phase-01",
      projectId: "proj-c",
      projectRoot: projectCRoot,
      trunkBranch: "main",
      backend: "claude",
      status: "queued",
      attempts: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    expect(mockSandbox.createSandbox).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        projectRoot: projectARoot,
        setup: "pnpm install --frozen-lockfile",
      }),
    );
    expect(mockSandbox.createSandbox).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        projectRoot: projectBRoot,
        setup: "bun install --frozen-lockfile",
      }),
    );
    expect(mockSandbox.createSandbox).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        projectRoot: projectCRoot,
        setup: undefined,
      }),
    );
  });
});
