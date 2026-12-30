/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * @phase 3
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { runWithOutputScope } from "../adapters/cli/output-scope.js";
import { createConfiguredRemoteClient } from "../adapters/http/index.js";
import { getDb, getTestDb } from "../db/index.js";
import { finishRun, recordHistory } from "../db/runs.js";
import { PostRunRequestSchema } from "../domain/plan-api.js";
import { ShipOrchestrator } from "../engine/ship-orchestrator.js";
import { ShipBridge } from "../server/ship-bridge.js";
import { run } from "../utils/exec.js";
import { isWorkingTreeClean } from "../utils/git.js";
import { writeManifest } from "../utils/manifest.js";
import { createShipCommand } from "./ship.js";

vi.mock("../adapters/agents/index.js", () => ({
  createAgentPortAdapter: vi.fn().mockReturnValue({
    execute: vi.fn(),
    selectRoute: vi.fn().mockResolvedValue({
      backend: "agy",
      model: "gemini-2.5-pro",
      effectiveModel: "gemini-2.5-pro",
      adapterModel: "gemini-2.5-pro",
      useAdapterModelDefaults: false,
      effort: "medium",
      reason: "test route",
      fallbackUsed: false,
      modelFailoverUsed: false,
    }),
  }),
}));

vi.mock("../db/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db/index.js")>();
  return { ...actual, getDb: vi.fn() };
});

vi.mock("../adapters/http/index.js", () => ({
  createConfiguredRemoteClient: vi.fn(),
}));

vi.mock("../server/ship-bridge.js", () => ({
  ShipBridge: vi.fn().mockImplementation(() => ({
    flush: vi.fn().mockResolvedValue(undefined),
    getRemoteRunId: vi.fn().mockReturnValue(undefined),
  })),
}));

vi.mock("../engine/ship-orchestrator.js", () => ({
  ShipOrchestrator: vi.fn().mockImplementation(() => ({
    on: vi.fn(),
    run: vi.fn().mockResolvedValue(0),
    getResult: vi.fn().mockReturnValue({
      prNumber: 612,
      prUrl: "https://github.com/org/alpha/pull/612",
      gateResult: "pass",
      reviewVerdict: "GO",
      usage: { inputTokens: 800, outputTokens: 200, costUsd: 0.12 },
    }),
  })),
}));

vi.mock("../utils/setup-state.js", () => ({
  loadSetupState: vi.fn().mockReturnValue({}),
  isSetupComplete: vi.fn().mockReturnValue(true),
}));

vi.mock("../adapters/git/ship-policy.js", () => ({
  resolveCheckoutShipPolicy: ({ feature }: { feature: string }) => ({
    trunkBranch: "main",
    branchName: `feat/${feature}`,
    baseRef: "HEAD",
  }),
}));

vi.mock("../utils/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/config.js")>();
  return {
    ...actual,
    loadConfig: vi.fn().mockReturnValue({
      project: { name: "ship-remote-test" },
      agents: { define: "agy", implement: "agy" },
      server: { port: 18790, host: "localhost" },
    }),
  };
});

vi.mock("../db/runs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db/runs.js")>();
  return {
    ...actual,
    ensureCheckoutProjectId: vi.fn().mockReturnValue("proj-alpha"),
    startRun: vi.fn().mockReturnValue(77),
    finishRun: vi.fn(),
    recordHistory: vi.fn(),
    getFeatureRunTelemetry: vi.fn().mockReturnValue({
      tokensIn: 0,
      tokensOut: 0,
      totalTokens: 0,
      costUsd: 0,
      devices: [],
    }),
  };
});

vi.mock("../utils/git.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/git.js")>();
  return {
    ...actual,
    getCurrentBranch: vi.fn().mockReturnValue("feat/057-remote"),
    getCurrentCommit: vi.fn().mockReturnValue("abc1234"),
    getDiffStats: vi.fn().mockReturnValue({
      filesChanged: 2,
      linesAdded: 50,
      linesDeleted: 5,
    }),
    isWorkingTreeClean: vi.fn().mockReturnValue(true),
  };
});

vi.mock("../utils/manifest.js", () => ({
  generateRunId: vi.fn().mockReturnValue("manifest-057"),
  assembleDigest: vi.fn().mockReturnValue({}),
  writeManifest: vi.fn(),
}));

vi.mock("../utils/exec.js", () => ({
  run: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" }),
  runGate: vi.fn(),
}));

const tempDirs: string[] = [];

function createFeatureWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "gwrk-ship-remote-"));
  tempDirs.push(dir);
  const fDir = join(dir, "specs", "057-remote");
  mkdirSync(join(fDir, ".gwrk"), { recursive: true });
  mkdirSync(join(fDir, "gates"), { recursive: true });
  writeFileSync(join(fDir, "spec.md"), "# Spec 057\n");
  writeFileSync(
    join(fDir, "gates", "T001-gate.sh"),
    "#!/bin/bash\n# AUTHORED\nexit 0\n",
  );
  writeFileSync(
    join(fDir, ".gwrk", "tasks.json"),
    JSON.stringify({
      featureId: "057-remote",
      createdAt: "2026-12-29T00:00:00.000Z",
      phases: [
        {
          id: "phase-01",
          title: "Phase 1",
          sp_estimate: 2,
          tasks: [
            {
              id: "T001",
              title: "Do work",
              description: "Gate-verified task",
              status: "open",
              gateScript: "specs/057-remote/gates/T001-gate.sh",
              sp: 2,
            },
          ],
        },
      ],
    }),
  );
  return dir;
}

describe("FR-011: uses RemoteServerClient when configured and falls back to local SQLite", () => {
  let testDb: ReturnType<typeof getTestDb>;
  let cwdSpy: ReturnType<typeof vi.spyOn> | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    testDb = getTestDb();
    vi.mocked(getDb).mockReturnValue(testDb);
  });

  afterEach(() => {
    cwdSpy?.mockRestore();
    cwdSpy = undefined;
    testDb.close();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("TR-010 US-008 passes configured RemoteServerClient into ShipBridge and reports run best-effort", async () => {
    const cwd = createFeatureWorkspace();
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);

    const remoteClient = {
      reportRun: vi.fn().mockResolvedValue({
        ok: true,
        runId: 888,
        projectId: "proj-alpha",
      }),
      notify: vi.fn().mockResolvedValue({ ok: true }),
    };
    vi.mocked(createConfiguredRemoteClient).mockReturnValue({
      config: {
        serverUrl: "https://gwrk.gforge.ai",
        projectSelector: "alpha",
      },
      client: remoteClient as never,
    });

    let stderr = "";
    const scope = {
      agentMode: false,
      stdout: () => {},
      stderr: (c: string) => {
        stderr += c;
      },
      exitCode: 0,
    };
    const program = new Command();
    program.addCommand(createShipCommand());

    await runWithOutputScope(scope, async () => {
      try {
        await program.parseAsync([
          "node",
          "gwrk",
          "ship",
          "057-remote",
          "1",
          "--server-url",
          "https://gwrk.gforge.ai",
          "--project",
          "alpha",
        ]);
      } catch {
        // CliExit captured by scope
      }
    });

    expect(scope.exitCode).toBe(0);
    expect(ShipOrchestrator).toHaveBeenCalled();
    expect(ShipBridge).toHaveBeenCalledWith(
      expect.anything(),
      cwd,
      expect.objectContaining({ remoteClient }),
    );
    expect(remoteClient.reportRun).toHaveBeenCalledWith(
      expect.objectContaining({
        featureId: "057-remote",
        phaseId: "phase-01",
        command: "ship",
        prNumber: 612,
        prUrl: "https://github.com/org/alpha/pull/612",
      }),
    );
    expect(stderr).toMatch(/\[exit:0 \|/);
  });

  it("TR-010 US-008 succeeds locally with redacted warning when remote reportRun fails, and falls back when unconfigured", async () => {
    const cwd = createFeatureWorkspace();
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);

    const secret =
      "gwrk_v1.cred_ship_01.ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmno_0";
    const failingRemote = {
      reportRun: vi
        .fn()
        .mockRejectedValue(new Error(`Server unreachable Bearer ${secret}`)),
      notify: vi.fn().mockResolvedValue({ ok: true }),
    };
    vi.mocked(createConfiguredRemoteClient).mockReturnValueOnce({
      config: { serverUrl: "https://gwrk.gforge.ai" },
      client: failingRemote as never,
    });

    let stderr = "";
    const scope = {
      agentMode: false,
      stdout: () => {},
      stderr: (c: string) => {
        stderr += c;
      },
      exitCode: 0,
    };
    const program = new Command();
    program.addCommand(createShipCommand());
    await runWithOutputScope(scope, async () => {
      try {
        await program.parseAsync(["node", "gwrk", "ship", "057-remote", "1"]);
      } catch {
        // CliExit
      }
    });

    expect(scope.exitCode).toBe(0);
    expect(stderr).not.toContain(secret);

    // Unconfigured fallback passes no remoteClient
    vi.mocked(createConfiguredRemoteClient).mockReturnValueOnce(null);
    vi.mocked(ShipBridge).mockClear();
    const localScope = {
      agentMode: false,
      stdout: () => {},
      stderr: () => {},
      exitCode: 0,
    };
    const localProgram = new Command();
    localProgram.addCommand(createShipCommand());
    await runWithOutputScope(localScope, async () => {
      try {
        await localProgram.parseAsync([
          "node",
          "gwrk",
          "ship",
          "057-remote",
          "1",
        ]);
      } catch {
        // CliExit
      }
    });
    expect(localScope.exitCode).toBe(0);
    expect(ShipBridge).toHaveBeenCalledTimes(1);
    const thirdArg = vi.mocked(ShipBridge).mock.calls[0]?.[2] as
      | { remoteClient?: unknown }
      | undefined;
    expect(thirdArg?.remoteClient).toBeUndefined();
  });

  it("TR-010 US-008 passes ShipBridge remoteRunId to reportRun on success and omits runId when absent", async () => {
    const cwd = createFeatureWorkspace();
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);

    const remoteClient = {
      reportRun: vi.fn().mockResolvedValue({
        ok: true,
        runId: 501,
        projectId: "proj-alpha",
      }),
      notify: vi.fn().mockResolvedValue({ ok: true }),
    };
    vi.mocked(createConfiguredRemoteClient).mockReturnValue({
      config: {
        serverUrl: "https://gwrk.gforge.ai",
        projectSelector: "alpha",
      },
      client: remoteClient as never,
    });
    vi.mocked(ShipBridge).mockImplementationOnce(
      () =>
        ({
          flush: vi.fn().mockResolvedValue(undefined),
          getRemoteRunId: vi.fn().mockReturnValue(501),
        }) as unknown as ShipBridge,
    );

    const scopeWithRunId = {
      agentMode: false,
      stdout: () => {},
      stderr: () => {},
      exitCode: 0,
    };
    const programWithRunId = new Command();
    programWithRunId.addCommand(createShipCommand());
    await runWithOutputScope(scopeWithRunId, async () => {
      try {
        await programWithRunId.parseAsync([
          "node",
          "gwrk",
          "ship",
          "057-remote",
          "1",
          "--server-url",
          "https://gwrk.gforge.ai",
          "--project",
          "alpha",
        ]);
      } catch {
        // CliExit
      }
    });

    expect(scopeWithRunId.exitCode).toBe(0);
    expect(remoteClient.reportRun).toHaveBeenCalledTimes(1);
    expect(remoteClient.reportRun).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 501,
        featureId: "057-remote",
        phaseId: "phase-01",
        status: "shipped",
        exitCode: 0,
      }),
    );

    remoteClient.reportRun.mockClear();
    vi.mocked(ShipBridge).mockImplementationOnce(
      () =>
        ({
          flush: vi.fn().mockResolvedValue(undefined),
          getRemoteRunId: vi.fn().mockReturnValue(undefined),
        }) as unknown as ShipBridge,
    );

    const scopeWithoutRunId = {
      agentMode: false,
      stdout: () => {},
      stderr: () => {},
      exitCode: 0,
    };
    const programWithoutRunId = new Command();
    programWithoutRunId.addCommand(createShipCommand());
    await runWithOutputScope(scopeWithoutRunId, async () => {
      try {
        await programWithoutRunId.parseAsync([
          "node",
          "gwrk",
          "ship",
          "057-remote",
          "1",
          "--server-url",
          "https://gwrk.gforge.ai",
          "--project",
          "alpha",
        ]);
      } catch {
        // CliExit
      }
    });

    expect(scopeWithoutRunId.exitCode).toBe(0);
    expect(remoteClient.reportRun).toHaveBeenCalledTimes(1);
    const payload = remoteClient.reportRun.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect("runId" in payload).toBe(false);
  });

  it("TR-010 US-008 passes ShipBridge remoteRunId to reportRun on the failure catch path", async () => {
    const cwd = createFeatureWorkspace();
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);

    const remoteClient = {
      reportRun: vi.fn().mockResolvedValue({
        ok: true,
        runId: 502,
        projectId: "proj-alpha",
      }),
      notify: vi.fn().mockResolvedValue({ ok: true }),
    };
    vi.mocked(createConfiguredRemoteClient).mockReturnValue({
      config: {
        serverUrl: "https://gwrk.gforge.ai",
        projectSelector: "alpha",
      },
      client: remoteClient as never,
    });
    vi.mocked(ShipOrchestrator).mockImplementationOnce(
      () =>
        ({
          on: vi.fn(),
          run: vi.fn().mockResolvedValue(1),
          getResult: vi.fn().mockReturnValue({
            usage: { inputTokens: 300, outputTokens: 100, costUsd: 0.05 },
          }),
        }) as unknown as ShipOrchestrator,
    );
    vi.mocked(ShipBridge).mockImplementationOnce(
      () =>
        ({
          flush: vi.fn().mockResolvedValue(undefined),
          getRemoteRunId: vi.fn().mockReturnValue(502),
        }) as unknown as ShipBridge,
    );

    const scope = {
      agentMode: false,
      stdout: () => {},
      stderr: () => {},
      exitCode: 0,
    };
    const program = new Command();
    program.addCommand(createShipCommand());
    await runWithOutputScope(scope, async () => {
      try {
        await program.parseAsync([
          "node",
          "gwrk",
          "ship",
          "057-remote",
          "1",
          "--server-url",
          "https://gwrk.gforge.ai",
          "--project",
          "alpha",
        ]);
      } catch {
        // CliExit
      }
    });

    expect(scope.exitCode).toBe(1);
    expect(remoteClient.reportRun).toHaveBeenCalledTimes(1);
    expect(remoteClient.reportRun).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 502,
        featureId: "057-remote",
        phaseId: "phase-01",
        status: "failed",
        exitCode: 1,
      }),
    );
  });
});

// ─── Feature 059 Phase 3: Single Pre-CI Push & Post-CI Telemetry ────────────

const ShipHistoryMetadataSchema = z
  .object({
    command: z.literal("ship"),
    ciStatus: z.enum(["passed", "skipped", "failed"]),
    prNumber: z.number().int().positive(),
  })
  .passthrough();

async function invokeShipCli(args: string[]): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  let stdout = "";
  let stderr = "";
  const scope = {
    agentMode: false,
    stdout: (chunk: string) => {
      stdout += chunk;
    },
    stderr: (chunk: string) => {
      stderr += chunk;
    },
    exitCode: 0,
  };
  const program = new Command();
  program.addCommand(createShipCommand());
  await runWithOutputScope(scope, async () => {
    try {
      await program.parseAsync(["node", "gwrk", "ship", ...args]);
    } catch {
      // CliExit captured by scope
    }
  });
  return { exitCode: scope.exitCode, stdout, stderr };
}

describe.skip("FR-009: commits phase manifest pre-CI in a single push and removes post-CI evidence commit", () => {
  let testDb: ReturnType<typeof getTestDb>;
  let cwdSpy: ReturnType<typeof vi.spyOn> | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    testDb = getTestDb();
    vi.mocked(getDb).mockReturnValue(testDb);
    vi.mocked(isWorkingTreeClean).mockReturnValue(false);
    vi.mocked(finishRun).mockImplementation(() => undefined);
    vi.mocked(recordHistory).mockImplementation(() => 1);
    vi.mocked(run).mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    vi.mocked(writeManifest).mockImplementation(() => "");
    vi.mocked(createConfiguredRemoteClient).mockReturnValue(null);
  });

  afterEach(() => {
    vi.mocked(isWorkingTreeClean).mockReturnValue(true);
    cwdSpy?.mockRestore();
    cwdSpy = undefined;
    testDb.close();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("TR-009 / US-006: performs zero post-CI writeManifest calls and zero record ship evidence commits or pushes on passing native ship", async () => {
    const cwd = createFeatureWorkspace();
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);

    const remoteClient = {
      reportRun: vi.fn().mockResolvedValue({
        ok: true,
        runId: 901,
        projectId: "proj-alpha",
      }),
      notify: vi.fn().mockResolvedValue({ ok: true }),
    };
    vi.mocked(createConfiguredRemoteClient).mockReturnValue({
      config: {
        serverUrl: "https://gwrk.gforge.ai",
        projectSelector: "alpha",
      },
      client: remoteClient as never,
    });
    vi.mocked(ShipOrchestrator).mockImplementationOnce(
      () =>
        ({
          on: vi.fn(),
          run: vi.fn().mockResolvedValue(0),
          getResult: vi.fn().mockReturnValue({
            stage: "DONE",
            prNumber: 612,
            prUrl: "https://github.com/org/alpha/pull/612",
            gateResult: "PASS",
            reviewVerdict: "GO",
            ciStatus: "passed",
            usage: { inputTokens: 800, outputTokens: 200, costUsd: 0.12 },
          }),
        }) as unknown as ShipOrchestrator,
    );

    const cli = await invokeShipCli([
      "057-remote",
      "1",
      "--server-url",
      "https://gwrk.gforge.ai",
      "--project",
      "alpha",
    ]);

    expect(cli.exitCode).toBe(0);
    expect(cli.stderr).toMatch(/\[exit:0 \|/);
    expect(writeManifest).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();

    const gitCalls = vi
      .mocked(run)
      .mock.calls.filter(([cmd]) => cmd === "git");
    expect(gitCalls).toHaveLength(0);

    expect(finishRun).toHaveBeenCalledWith(
      77,
      expect.objectContaining({
        exit_code: 0,
        status: "shipped",
        gate_result: "PASS",
        review_verdict: "GO",
        pr_number: 612,
        pr_url: "https://github.com/org/alpha/pull/612",
      }),
    );

    expect(remoteClient.reportRun).toHaveBeenCalledTimes(1);
    const postedPayload = PostRunRequestSchema.parse(
      remoteClient.reportRun.mock.calls[0]?.[0],
    );
    expect(postedPayload).toMatchObject({
      featureId: "057-remote",
      phaseId: "phase-01",
      command: "ship",
      status: "shipped",
      gateResult: "PASS",
      reviewVerdict: "GO",
      prNumber: 612,
      prUrl: "https://github.com/org/alpha/pull/612",
    });
  });

  it("TR-009 / US-006 (negative): emits zero post-CI record ship evidence commits or pushes when native ship fails before PR_CI completes", async () => {
    const cwd = createFeatureWorkspace();
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);

    vi.mocked(ShipOrchestrator).mockImplementationOnce(
      () =>
        ({
          on: vi.fn(),
          run: vi.fn().mockResolvedValue(1),
          getResult: vi.fn().mockReturnValue({
            stage: "TEST_GATE",
            gateResult: "FAIL",
            reviewVerdict: undefined,
            ciStatus: undefined,
            usage: { inputTokens: 300, outputTokens: 100, costUsd: 0.05 },
          }),
        }) as unknown as ShipOrchestrator,
    );

    const cli = await invokeShipCli(["057-remote", "1"]);

    expect(cli.exitCode).toBe(1);
    expect(cli.stderr).toMatch(/\[exit:1 \|/);
    expect(writeManifest).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(finishRun).toHaveBeenCalledWith(
      77,
      expect.objectContaining({
        exit_code: 1,
      }),
    );
  });
});

describe.skip("FR-010: records post-CI telemetry in SQLite and POST /api/runs without git mutations", () => {
  let testDb: ReturnType<typeof getTestDb>;
  let cwdSpy: ReturnType<typeof vi.spyOn> | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    testDb = getTestDb();
    vi.mocked(getDb).mockReturnValue(testDb);
    vi.mocked(isWorkingTreeClean).mockReturnValue(false);
    vi.mocked(finishRun).mockImplementation(() => undefined);
    vi.mocked(recordHistory).mockImplementation(() => 1);
    vi.mocked(run).mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    vi.mocked(writeManifest).mockImplementation(() => "");
    vi.mocked(createConfiguredRemoteClient).mockReturnValue(null);
  });

  afterEach(() => {
    vi.mocked(isWorkingTreeClean).mockReturnValue(true);
    cwdSpy?.mockRestore();
    cwdSpy = undefined;
    testDb.close();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("TR-009 / US-006: updates SQLite runs with verdicts, records ciStatus and prNumber in history metadata, and posts strict PostRunRequestSchema payload", async () => {
    const cwd = createFeatureWorkspace();
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);

    const remoteClient = {
      reportRun: vi.fn().mockResolvedValue({
        ok: true,
        runId: 902,
        projectId: "proj-alpha",
      }),
      notify: vi.fn().mockResolvedValue({ ok: true }),
    };
    vi.mocked(createConfiguredRemoteClient).mockReturnValue({
      config: {
        serverUrl: "https://gwrk.gforge.ai",
        projectSelector: "alpha",
      },
      client: remoteClient as never,
    });
    vi.mocked(ShipOrchestrator).mockImplementationOnce(
      () =>
        ({
          on: vi.fn(),
          run: vi.fn().mockResolvedValue(0),
          getResult: vi.fn().mockReturnValue({
            stage: "DONE",
            prNumber: 745,
            prUrl: "https://github.com/org/alpha/pull/745",
            gateResult: "PASS",
            reviewVerdict: "GO",
            ciStatus: "skipped",
            usage: { inputTokens: 500, outputTokens: 150, costUsd: 0.09 },
          }),
        }) as unknown as ShipOrchestrator,
    );

    const cli = await invokeShipCli([
      "057-remote",
      "1",
      "--server-url",
      "https://gwrk.gforge.ai",
      "--project",
      "alpha",
    ]);

    expect(cli.exitCode).toBe(0);
    expect(run).not.toHaveBeenCalled();
    expect(writeManifest).not.toHaveBeenCalled();

    expect(finishRun).toHaveBeenCalledWith(
      77,
      expect.objectContaining({
        exit_code: 0,
        status: "shipped",
        gate_result: "PASS",
        review_verdict: "GO",
        pr_number: 745,
        pr_url: "https://github.com/org/alpha/pull/745",
        files_changed: 2,
        lines_added: 50,
        lines_deleted: 5,
        tokens_in: 500,
        tokens_out: 150,
        cost_usd: 0.09,
      }),
    );

    expect(recordHistory).toHaveBeenCalledTimes(1);
    const historyEntry = vi.mocked(recordHistory).mock.calls[0]?.[0];
    expect(historyEntry).toMatchObject({
      project_id: "proj-alpha",
      feature_id: "057-remote",
      run_id: 77,
      to_status: "completed",
    });
    const parsedMetadata = ShipHistoryMetadataSchema.parse(
      JSON.parse(historyEntry?.metadata ?? "{}"),
    );
    expect(parsedMetadata.command).toBe("ship");
    expect(parsedMetadata.ciStatus).toBe("skipped");
    expect(parsedMetadata.prNumber).toBe(745);

    expect(remoteClient.reportRun).toHaveBeenCalledTimes(1);
    const parsedRemote = PostRunRequestSchema.parse(
      remoteClient.reportRun.mock.calls[0]?.[0],
    );
    expect(parsedRemote).toMatchObject({
      featureId: "057-remote",
      phaseId: "phase-01",
      status: "shipped",
      gateResult: "PASS",
      reviewVerdict: "GO",
      prNumber: 745,
      prUrl: "https://github.com/org/alpha/pull/745",
    });
  });

  it("TR-009 / US-006 (negative): degrades with warning and keeps exit code 0 without git mutations when SQLite is read-only", async () => {
    const cwd = createFeatureWorkspace();
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);

    const readonlyErr = Object.assign(
      new Error("SQLITE_READONLY: attempt to write a readonly database"),
      { code: "SQLITE_READONLY" },
    );
    vi.mocked(finishRun).mockImplementationOnce(() => {
      throw readonlyErr;
    });
    vi.mocked(recordHistory).mockImplementationOnce(() => {
      throw readonlyErr;
    });

    const remoteClient = {
      reportRun: vi.fn().mockResolvedValue({
        ok: true,
        runId: 903,
        projectId: "proj-alpha",
      }),
      notify: vi.fn().mockResolvedValue({ ok: true }),
    };
    vi.mocked(createConfiguredRemoteClient).mockReturnValue({
      config: {
        serverUrl: "https://gwrk.gforge.ai",
        projectSelector: "alpha",
      },
      client: remoteClient as never,
    });
    vi.mocked(ShipOrchestrator).mockImplementationOnce(
      () =>
        ({
          on: vi.fn(),
          run: vi.fn().mockResolvedValue(0),
          getResult: vi.fn().mockReturnValue({
            stage: "DONE",
            prNumber: 746,
            prUrl: "https://github.com/org/alpha/pull/746",
            gateResult: "PASS",
            reviewVerdict: "GO",
            ciStatus: "passed",
          }),
        }) as unknown as ShipOrchestrator,
    );

    const cli = await invokeShipCli([
      "057-remote",
      "1",
      "--server-url",
      "https://gwrk.gforge.ai",
      "--project",
      "alpha",
    ]);

    expect(cli.exitCode).toBe(0);
    expect(cli.stderr).toMatch(/ledger|SQLITE_READONLY/i);
    expect(cli.stderr).toMatch(/\[exit:0 \|/);
    expect(remoteClient.reportRun).toHaveBeenCalledTimes(1);
    PostRunRequestSchema.parse(remoteClient.reportRun.mock.calls[0]?.[0]);
    expect(writeManifest).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("TR-009 / US-006 (negative): logs redacted warning and preserves SQLite telemetry without git commits when POST /api/runs fails", async () => {
    const cwd = createFeatureWorkspace();
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);

    const secretToken =
      "gwrk_v1.cred_phase3.SecretTokenValueForRedactionTest_123456";
    const failingRemote = {
      reportRun: vi
        .fn()
        .mockRejectedValue(
          new Error(`ETIMEDOUT posting /api/runs Bearer ${secretToken}`),
        ),
      notify: vi.fn().mockResolvedValue({ ok: true }),
    };
    vi.mocked(createConfiguredRemoteClient).mockReturnValue({
      config: {
        serverUrl: "https://gwrk.gforge.ai",
        projectSelector: "alpha",
      },
      client: failingRemote as never,
    });
    vi.mocked(ShipOrchestrator).mockImplementationOnce(
      () =>
        ({
          on: vi.fn(),
          run: vi.fn().mockResolvedValue(0),
          getResult: vi.fn().mockReturnValue({
            stage: "DONE",
            prNumber: 747,
            prUrl: "https://github.com/org/alpha/pull/747",
            gateResult: "PASS",
            reviewVerdict: "GO",
            ciStatus: "passed",
          }),
        }) as unknown as ShipOrchestrator,
    );

    const cli = await invokeShipCli([
      "057-remote",
      "1",
      "--server-url",
      "https://gwrk.gforge.ai",
      "--project",
      "alpha",
    ]);

    expect(cli.exitCode).toBe(0);
    expect(cli.stderr).toMatch(/warning|remote/i);
    expect(cli.stderr).not.toContain(secretToken);
    expect(cli.stderr).toMatch(/\[exit:0 \|/);

    expect(finishRun).toHaveBeenCalledWith(
      77,
      expect.objectContaining({
        exit_code: 0,
        status: "shipped",
        gate_result: "PASS",
        review_verdict: "GO",
        pr_number: 747,
      }),
    );
    expect(recordHistory).toHaveBeenCalledTimes(1);
    const parsedMetadata = ShipHistoryMetadataSchema.parse(
      JSON.parse(vi.mocked(recordHistory).mock.calls[0]?.[0]?.metadata ?? "{}"),
    );
    expect(parsedMetadata.ciStatus).toBe("passed");
    expect(parsedMetadata.prNumber).toBe(747);

    expect(writeManifest).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
});
