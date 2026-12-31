/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runWithOutputScope } from "../adapters/cli/output-scope.js";
import { createConfiguredRemoteClient } from "../adapters/http/index.js";
import { PlanStore } from "../engine/plan-store.js";
import { createPlanCommand } from "./plan.js";

vi.mock("../adapters/http/index.js", () => ({
  createConfiguredRemoteClient: vi.fn(),
}));

const localInitFromSpecs = vi.fn().mockReturnValue({
  added: ["057-local"],
  skipped: [],
  phasesInserted: 2,
  pruned: [],
  reconciled: [],
});
const localGetPlanStatus = vi.fn().mockReturnValue({
  features: [
    {
      id: "057-local",
      name: "Local Feature",
      status: "IN_PROGRESS",
      sp_total: 3,
      phases: [
        {
          id: "057-local/phase-01",
          feature_id: "057-local",
          name: "Local Phase",
          status: "PLANNED",
          health: "GREEN",
          sp_estimate: 3,
          seq: 1,
        },
      ],
    },
  ],
  edges: [],
});

vi.mock("../engine/plan-store.js", () => ({
  PlanStore: vi.fn().mockImplementation(() => ({
    isEmpty: () => false,
    getPlanStatus: localGetPlanStatus,
    initFromSpecs: localInitFromSpecs,
    getSolver: async () => ({
      getReadyQueue: () => [
        {
          id: "057-local/phase-01",
          name: "Local Phase",
          sp_estimate: 3,
          status: "PLANNED",
        },
      ],
      getRemainingWaves: () => [
        [
          {
            id: "057-local/phase-01",
            name: "Local Phase",
            sp_estimate: 3,
            status: "PLANNED",
          },
        ],
      ],
      getTopologicalWaves: () => [
        [
          {
            id: "057-local/phase-01",
            name: "Local Phase",
            sp_estimate: 3,
            status: "PLANNED",
          },
        ],
      ],
      getCriticalPath: () => ({ path: [], warnings: [] }),
      getStatusInversions: () => [],
    }),
  })),
}));

vi.mock("../engine/drift-detector.js", () => ({
  DriftDetector: vi.fn().mockImplementation(() => ({
    verify: () => [
      { featureId: "057-local", phaseId: "phase-01", status: "CLEAN" },
    ],
  })),
}));

function makeRemoteMock() {
  return {
    getPlanFeatures: vi.fn().mockResolvedValue({
      projectId: "proj-alpha",
      features: [
        {
          id: "057-remote",
          name: "Remote Feature",
          status: "IN_PROGRESS",
          spTotal: 5,
          phases: [
            {
              id: "057-remote/phase-01",
              featureId: "057-remote",
              name: "Remote Phase",
              status: "IN_PROGRESS",
              health: "GREEN",
              spEstimate: 5,
              seq: 1,
            },
          ],
        },
      ],
      lifecycleCounts: {
        SHIPPED: 0,
        IN_PROGRESS: 1,
        DEFINED: 0,
        SPECIFIED: 0,
        PLANNED: 0,
        CLOSED: 0,
        total: 1,
      },
    }),
    getPlanWaves: vi.fn().mockResolvedValue({
      projectId: "proj-alpha",
      all: false,
      waves: [
        [
          {
            id: "057-remote/phase-01",
            featureId: "057-remote",
            name: "Remote Phase",
            spEstimate: 5,
          },
        ],
      ],
    }),
    getPlanCritical: vi.fn().mockResolvedValue({
      projectId: "proj-alpha",
      path: [
        {
          id: "057-remote/phase-01",
          featureId: "057-remote",
          name: "Remote Phase",
          spEstimate: 5,
        },
      ],
      warnings: [],
    }),
    getPlanVerify: vi.fn().mockResolvedValue({
      projectId: "proj-alpha",
      results: [
        { featureId: "057-remote", phaseId: "phase-01", status: "CLEAN" },
      ],
      inversions: [],
      driftCount: 0,
    }),
    syncPlan: vi.fn().mockResolvedValue({
      ok: true,
      projectId: "proj-alpha",
      sync: {
        added: ["057-remote"],
        skipped: [],
        phasesInserted: 1,
        pruned: [],
        reconciled: [],
      },
    }),
  };
}

async function runPlan(args: string[]) {
  let stdout = "";
  let stderr = "";
  const scope = {
    agentMode: false,
    stdout: (c: string) => {
      stdout += c;
    },
    stderr: (c: string) => {
      stderr += c;
    },
    exitCode: 0,
  };
  const program = new Command();
  program.addCommand(createPlanCommand());
  await runWithOutputScope(scope, async () => {
    try {
      await program.parseAsync(["node", "gwrk", "plan", ...args]);
    } catch {
      // CliExit handled via scope.exitCode
    }
  });
  return { stdout, stderr, exitCode: scope.exitCode };
}

describe("FR-011: uses RemoteServerClient when configured and falls back to local SQLite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("TR-010 US-008 routes plan status, next, waves, critical, verify, and sync through RemoteServerClient", async () => {
    const remote = makeRemoteMock();
    vi.mocked(createConfiguredRemoteClient).mockReturnValue({
      config: {
        serverUrl: "https://gwrk.gforge.ai",
        projectSelector: "alpha",
      },
      client: remote as never,
    });

    const statusOut = await runPlan([
      "status",
      "--server-url",
      "https://gwrk.gforge.ai",
      "--project",
      "alpha",
      "--json",
    ]);
    expect(statusOut.exitCode).toBe(0);
    expect(statusOut.stdout).toContain("057-remote");
    expect(statusOut.stderr).toMatch(/\[exit:0 \|/);
    expect(remote.getPlanFeatures).toHaveBeenCalledTimes(1);
    expect(PlanStore).not.toHaveBeenCalled();

    const nextOut = await runPlan(["next", "--json"]);
    expect(nextOut.exitCode).toBe(0);
    expect(nextOut.stdout).toContain("057-remote/phase-01");
    expect(remote.getPlanWaves).toHaveBeenCalled();

    const wavesOut = await runPlan(["waves", "--all", "--json"]);
    expect(wavesOut.exitCode).toBe(0);
    expect(remote.getPlanWaves).toHaveBeenCalledWith(
      expect.objectContaining({ all: true }),
    );

    const critOut = await runPlan(["critical", "--json"]);
    expect(critOut.exitCode).toBe(0);
    expect(remote.getPlanCritical).toHaveBeenCalledTimes(1);

    const verifyOut = await runPlan(["verify"]);
    expect(verifyOut.exitCode).toBe(0);
    expect(verifyOut.stdout).toContain("No drift");
    expect(remote.getPlanVerify).toHaveBeenCalledTimes(1);

    const syncOut = await runPlan(["sync", "--json"]);
    expect(syncOut.exitCode).toBe(0);
    expect(remote.syncPlan).toHaveBeenCalledTimes(1);
    expect(PlanStore).not.toHaveBeenCalled();
  });

  it("TR-010 US-008 fails fast with exit 1 and actionable stderr hint on remote error without falling back to local SQLite", async () => {
    const remoteClientModule = "../adapters/http/remote-client.js";
    const { RemoteClientError } = await import(remoteClientModule);
    const remote = makeRemoteMock();
    remote.getPlanFeatures.mockRejectedValue(
      new RemoteClientError(
        "HTTP_ERROR",
        "HTTP 403 unauthorized",
        "https://gwrk.gforge.ai/api/plan/features",
        403,
      ),
    );
    vi.mocked(createConfiguredRemoteClient).mockReturnValue({
      config: { serverUrl: "https://gwrk.gforge.ai" },
      client: remote as never,
    });

    const res = await runPlan([
      "status",
      "--server-url",
      "https://gwrk.gforge.ai",
    ]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/\[exit:1 \|/);
    expect(PlanStore).not.toHaveBeenCalled();
  });

  it("TR-010 US-008 falls back to local SQLite PlanStore when no remote server URL is configured", async () => {
    vi.mocked(createConfiguredRemoteClient).mockReturnValue(null);

    const statusOut = await runPlan(["status", "--json"]);
    expect(statusOut.exitCode).toBe(0);
    expect(statusOut.stdout).toContain("057-local");
    expect(localGetPlanStatus).toHaveBeenCalled();

    const syncOut = await runPlan(["sync", "--json"]);
    expect(syncOut.exitCode).toBe(0);
    expect(localInitFromSpecs).toHaveBeenCalled();
  });

  it("TR-010 FR-009 FR-011 supports --format json, redacts auth tokens in remote errors, and composes createConfiguredRemoteClient", async () => {
    const remoteClientModule = "../adapters/http/remote-client.js";
    const { RemoteClientError } = await import(remoteClientModule);
    const remote = makeRemoteMock();
    vi.mocked(createConfiguredRemoteClient).mockReturnValue({
      config: { serverUrl: "https://gwrk.gforge.ai", projectSelector: "alpha" },
      client: remote as never,
    });

    const formatted = await runPlan(["status", "--format", "json"]);
    expect(formatted.exitCode).toBe(0);
    expect(formatted.stdout).toContain("057-remote");

    const canary =
      "gwrk_v1.cred_plan_01.ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmno_0";
    remote.getPlanFeatures.mockRejectedValueOnce(
      new RemoteClientError(
        "ORIGIN_MISMATCH",
        `Origin mismatch Bearer ${canary}`,
        "https://gwrk.gforge.ai/api/plan/features",
      ),
    );
    const errRes = await runPlan([
      "status",
      "--server-url",
      "https://gwrk.gforge.ai",
    ]);
    expect(errRes.exitCode).toBe(1);
    expect(errRes.stderr).toContain("--credential-origin");
    expect(errRes.stderr).not.toContain(canary);
    expect(PlanStore).not.toHaveBeenCalled();

    const actualHttp = await vi.importActual<
      typeof import("../adapters/http/index.js")
    >("../adapters/http/index.js");
    expect(actualHttp.createConfiguredRemoteClient({ env: {} })).toBeNull();
    const configured = actualHttp.createConfiguredRemoteClient({
      flags: {
        serverUrl: "https://gwrk.gforge.ai",
        credentialOrigin: "https://gwrk.gforge.ai",
        project: "alpha",
      },
      env: {},
    });
    expect(configured).not.toBeNull();
    expect(configured?.config.serverUrl).toBe("https://gwrk.gforge.ai");
    expect(configured?.config.projectSelector).toBe("alpha");
    expect(configured?.client).toBeInstanceOf(actualHttp.RemoteServerClient);
  });

  it("uses config.project.githubRepo with no --project flag and prints --project hint on AMBIGUOUS_PROJECT_SELECTION (#377)", async () => {
    const { RemoteClientError } = await import(
      "../adapters/http/remote-client.js"
    );
    const remote = makeRemoteMock();
    vi.mocked(createConfiguredRemoteClient).mockReturnValue({
      config: {
        serverUrl: "https://gwrk.gforge.ai",
        projectSelector: "wisecodeai/daybook",
      },
      client: remote as never,
    });

    await runPlan(["status", "--json"]);
    await runPlan(["next", "--json"]);
    await runPlan(["waves", "--json"]);
    await runPlan(["critical", "--json"]);
    await runPlan(["verify", "--json"]);
    await runPlan(["sync", "--json"]);

    expect(remote.getPlanFeatures).toHaveBeenCalledWith(
      expect.objectContaining({ project: "wisecodeai/daybook" }),
    );
    expect(remote.getPlanWaves).toHaveBeenCalledWith(
      expect.objectContaining({ project: "wisecodeai/daybook" }),
    );
    expect(remote.getPlanCritical).toHaveBeenCalledWith(
      expect.objectContaining({ project: "wisecodeai/daybook" }),
    );
    expect(remote.getPlanVerify).toHaveBeenCalledWith(
      expect.objectContaining({ project: "wisecodeai/daybook" }),
    );
    expect(remote.syncPlan).toHaveBeenCalledWith({
      project: "wisecodeai/daybook",
    });

    remote.getPlanFeatures.mockRejectedValueOnce(
      new RemoteClientError(
        "HTTP_ERROR",
        "HTTP 400: Select one project explicitly.",
        "https://gwrk.gforge.ai/api/plan/features",
        400,
        "AMBIGUOUS_PROJECT_SELECTION",
      ),
    );
    const errRes = await runPlan(["status"]);
    expect(errRes.exitCode).toBe(1);
    expect(errRes.stderr).toContain("--project");
    expect(errRes.stderr).toContain("GWRK_PROJECT");
    expect(errRes.stderr).toContain("project.githubRepo");
  });
});
