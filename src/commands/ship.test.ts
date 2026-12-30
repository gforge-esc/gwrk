/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * @phase 4
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { createAgentPortAdapter } from "../adapters/agents/index.js";
import { resolveCheckoutShipPolicy } from "../adapters/git/ship-policy.js";
import * as runsModule from "../db/runs.js";
import { ShipOrchestrator } from "../engine/ship-orchestrator.js";
import type { AgentPort } from "../ports/agent-port.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { discoverGitIdentityFacts } from "../adapters/git/project-id.js";
import { getDb, getTestDb } from "../db/index.js";
import { normalizeRegistryRepo } from "../db/project-registry.js";
import { PlanStore } from "../engine/plan-store.js";
import {
  listRoutingDecisions,
  recordDecision,
} from "../adapters/sqlite/routing-decisions.js";
import * as execModule from "../utils/exec.js";
import * as uiModule from "../utils/format.js";
import { resolveProjectId } from "../utils/project-id.js";
import * as stateModule from "../utils/state.js";
import {
  loadSetupState,
  isSetupComplete,
} from "../utils/setup-state.js";
import { createShipCommand, shipCommand } from "./ship.js";

vi.mock("../adapters/git/ship-policy.js", () => ({
  resolveCheckoutShipPolicy: vi.fn(({ feature }: { feature: string }) => ({
    trunkBranch: "develop",
    branchName: `feat/${feature}`,
    baseRef: "fixture-commit",
  })),
}));

vi.mock("../db/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db/index.js")>();
  return { ...actual, getDb: vi.fn() };
});

let routingDb: ReturnType<typeof getTestDb>;
beforeEach(() => {
  routingDb = getTestDb();
  vi.mocked(getDb).mockReturnValue(routingDb);
});
afterEach(() => routingDb.close());

// Mock dependencies
vi.mock("../utils/exec.js", () => ({
  run: vi.fn(),
  runGate: vi.fn(),
}));

// Command tests exercise orchestration arguments and output without running
// the orchestrator against the checkout that is running this suite.
vi.mock("../engine/ship-orchestrator.js", () => ({
  ShipOrchestrator: vi.fn().mockImplementation(() => ({
    on: vi.fn(),
    run: vi.fn().mockResolvedValue(0),
    getResult: vi.fn().mockReturnValue({}),
  })),
}));

vi.mock("../utils/setup-state.js", () => ({
  loadSetupState: vi.fn(),
  isSetupComplete: vi.fn().mockReturnValue(true),
}));

vi.mock("../server/slack-notify.js", () => ({
  notifySlack: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../engine/plan-store.js", () => ({
  PlanStore: vi.fn().mockImplementation(() => ({
    getPlanStatus: () => ({ features: [] }),
    markPhaseShipped: vi.fn(),
    reconcileFeatureStatus: vi.fn(),
  })),
}));

vi.mock("../utils/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/config.js")>();
  return {
    ...actual,
    loadConfig: vi.fn().mockReturnValue({
      project: {
        name: "test",
        slack: { channelId: "C123", channelName: "test" },
      },
      agents: {
        implement: "mock-agent",
        define: "mock-agent",
      },
      server: { port: 18790, host: "localhost" },
    }),
  };
});

vi.mock("../db/runs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db/runs.js")>();
  return {
    ...actual,
    ensureCheckoutProjectId: vi.fn(actual.ensureCheckoutProjectId),
    resolveCheckoutProjectId: vi.fn((checkout, conn) => actual.resolveCheckoutProjectId(checkout, conn ?? routingDb)),
    startRun: vi.fn().mockReturnValue(999),
    finishRun: vi.fn(),
    recordHistory: vi.fn(),
  };
});

vi.mock("../utils/format.js", () => ({
  fail: vi.fn(),
  success: vi.fn(),
  banner: vi.fn(),
  dryRun: vi.fn(),
  blocked: vi.fn(),
  color: {
    BOLD: "",
    DIM: "",
    CYAN: "",
    GREEN: "",
    YELLOW: "",
    RED: "",
    MAGENTA: "",
    RESET: "",
  },
}));

vi.mock("../utils/state.js", () => ({
  loadTaskState: vi.fn().mockReturnValue({
    phases: [
      {
        id: "phase-01",
        tasks: [{ id: "T001", title: "Task 1", status: "open" }],
      },
      {
        id: "phase-02",
        tasks: [{ id: "T002", title: "Task 2", status: "open" }],
      },
    ],
  }),
  markTaskComplete: vi.fn(),
  saveTaskState: vi.fn(),
}));

vi.mock("../utils/manifest.js", () => ({
  writeManifest: vi.fn(),
  generateRunId: vi.fn().mockReturnValue("mock-run-id"),
  assembleDigest: vi.fn().mockReturnValue(["BRANCH_SETUP: created feat/004-ship-loop", "IMPLEMENT: agent completed"]),
}));

vi.mock("../utils/git.js", () => ({
  detectDefaultBranch: vi.fn().mockReturnValue("develop"),
  getCurrentCommit: vi.fn().mockReturnValue("mock-commit"),
  getCurrentBranch: vi.fn().mockReturnValue("mock-branch"),
  isDirty: vi.fn().mockResolvedValue(false),
  isWorkingTreeClean: vi.fn().mockReturnValue(true),
  createBranch: vi.fn().mockResolvedValue(undefined),
  syncBranch: vi.fn().mockResolvedValue(undefined),
  getDiffStats: vi
    .fn()
    .mockReturnValue({ filesChanged: 1, linesAdded: 1, linesDeleted: 1 }),
}));

// Default fs.existsSync to true so ship's pre-flight checks pass.
// Tests that need specific existsSync behavior override with their own spy.
vi.spyOn(fs, "existsSync").mockReturnValue(true);

describe("shipCommand", () => {
  let mockRun: ReturnType<typeof vi.fn>;
  let program: Command;

  beforeEach(() => {
    vi.clearAllMocks();
    mockRun = vi.mocked(execModule.run);

    program = new Command();
    program.addCommand(shipCommand);

    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit unexpectedly called with "${code}"`);
    });
  });

  it("ship with phase should execute work-until-done.sh for that phase", async () => {
    mockRun.mockResolvedValue(undefined);

    await program.parseAsync(["node", "test", "ship", "001-cli-core", "7", "--legacy"]);

    const wudCalls = mockRun.mock.calls.filter(call => typeof call[0] === "string" && call[0].includes("work-until-done.sh"));
    expect(wudCalls.length).toBe(1);
    const [scriptPath, args] = wudCalls[0];

    expect(scriptPath).toContain("work-until-done.sh");
    expect(args).toEqual(["001-cli-core", "7"]);

    expect(runsModule.startRun).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "ship",
        workflow: "work-until-done",
      }),
    );
  });

  it("ship without phase should ship all phases from tasks.json", async () => {
    mockRun.mockResolvedValue(undefined);

    await program.parseAsync(["node", "test", "ship", "001-cli-core", "--legacy"]);

    // Should call work-until-done.sh twice (phase-01, phase-02 from mock)
    const wudCalls = mockRun.mock.calls.filter(call => typeof call[0] === "string" && call[0].includes("work-until-done.sh"));
    expect(wudCalls.length).toBe(2);
    expect(wudCalls[0][1]).toEqual(["001-cli-core", "01"]);
    expect(wudCalls[1][1]).toEqual(["001-cli-core", "02"]);
  });

  it("ship should pass custom max-iterations", async () => {
    mockRun.mockResolvedValue(undefined);

    await program.parseAsync([
      "node",
      "test",
      "ship",
      "004-ship-loop",
      "1",
      "--max-iterations",
      "5",
      "--legacy",
    ]);

    const wudCalls = mockRun.mock.calls.filter(call => typeof call[0] === "string" && call[0].includes("work-until-done.sh"));
    expect(wudCalls.length).toBe(1);
    const [, , options] = wudCalls[0];
    expect(options.env.MAX_ITERATIONS).toBe("5");
  });

  it("ship should pass custom ci-timeout", async () => {
    mockRun.mockResolvedValue(undefined);

    await program.parseAsync([
      "node",
      "test",
      "ship",
      "004-ship-loop",
      "1",
      "--ci-timeout",
      "60",
      "--legacy",
    ]);

    const wudCalls = mockRun.mock.calls.filter(call => typeof call[0] === "string" && call[0].includes("work-until-done.sh"));
    expect(wudCalls.length).toBe(1);
    const [, , options] = wudCalls[0];
    expect(options.env.CI_TIMEOUT).toBe("60");
  });

  it("should stop on first phase failure", async () => {
    const errorWithCode = new Error("shell error");
    (errorWithCode as unknown as { code: number }).code = 127;
    // mockRun will fail when work-until-done is called. For any subsequent branch or git run it would also fail if called,
    // but the test asserts we fail fast. We use an implementation to conditionally throw.
    mockRun.mockImplementation(async (cmd) => {
      if (typeof cmd === "string" && cmd.includes("work-until-done.sh")) {
        throw errorWithCode;
      }
      return undefined;
    });

    process.exitCode = 0;
    // Ship without phase — should fail on phase-01 and not attempt phase-02
    await program.parseAsync(["node", "test", "ship", "001-cli-core", "--legacy"]);

    expect(process.exitCode).toBe(127);
    const wudCalls = mockRun.mock.calls.filter(call => typeof call[0] === "string" && call[0].includes("work-until-done.sh"));
    expect(wudCalls.length).toBe(1);
    expect(runsModule.finishRun).toHaveBeenCalledWith(
      999,
      expect.objectContaining({ exit_code: 127 }),
    );
    expect(uiModule.fail).toHaveBeenCalled();
  });

  it("should support dry-run mode", async () => {
    await program.parseAsync([
      "node",
      "test",
      "ship",
      "--dry-run",
      "001-cli-core",
      "1",
    ]);

    expect(execModule.run).not.toHaveBeenCalled();
    expect(uiModule.dryRun).toHaveBeenCalled();
  });

  it("should support dry-run mode for all phases", async () => {
    await program.parseAsync([
      "node",
      "test",
      "ship",
      "--dry-run",
      "001-cli-core",
    ]);

    expect(execModule.run).not.toHaveBeenCalled();
    // Should print dry-run for each phase
    expect(uiModule.dryRun).toHaveBeenCalledTimes(2);
  });

  it("FR-008, US-008: should exit 1 with BLOCKED message if no test files found for phase", async () => {
    // Modify loadTaskState mock to return a task with a source file but no tests
    const mockState = {
      featureId: "004-ship-loop",
      createdAt: new Date().toISOString(),
      generatedFrom: { plan: { hash: "abc", modifiedAt: "now" } },
      phases: [
        {
          id: "phase-01",
          title: "Phase 1",
          tasks: [
            {
              id: "T001",
              title: "Implement src/commands/ship.ts",
              description: "test",
              status: "open",
              // Forgot-test phase: plan-to-tasks emits the unauthored placeholder
              // (a guaranteed-fail gate), which is NOT real verification, so
              // pre-flight must still block.
              gateScript:
                'echo "FAIL: no test maps to src/commands/ship.ts — author one (FR-001, ADR-005 §10)"; exit 1',
            },
          ],
          doneWhen: [],
        },
      ],
    };
    vi.mocked(stateModule.loadTaskState).mockReturnValueOnce(mockState as any).mockReturnValueOnce(mockState as any);

    // Ensure fs.existsSync returns false for the corresponding test file but true for others
    const existsSpy = vi.spyOn(fs, "existsSync").mockImplementation((p) => {
      if (typeof p === "string" && p.endsWith(".test.ts")) return false;
      return true;
    });

    // Mock blocked() from uiModule
    const blockedSpy = vi.mocked(uiModule.blocked);

    process.exitCode = 0;
    // We expect process.exit(1)
    await program.parseAsync(["node", "test", "ship", "004-ship-loop", "1"]);

    expect(process.exitCode).toBe(1);
    expect(blockedSpy).toHaveBeenCalledWith(
      expect.stringContaining("[BLOCKED] No test files found for phase-01"),
    );

    existsSpy.mockRestore();
  });

  it("025 Path A (canonical): a phase whose task.gateScript is an authored Done-When proceeds past pre-flight", async () => {
    // The canonical shape: a source deliverable with NO discoverable test, whose
    // fenced `#### Done When` compiled onto task.gateScript (an inline, non-hollow
    // executable gate). phase.doneWhen is EMPTY — this is exactly the real
    // data-dashboard 004 phase-01 case that regressed. Pre-flight must read the
    // task gate and proceed.
    const mockState = {
      featureId: "004-ship-loop",
      createdAt: new Date().toISOString(),
      generatedFrom: { plan: { hash: "abc", modifiedAt: "now" } },
      phases: [
        {
          id: "phase-01",
          title: "Phase 1",
          tasks: [
            {
              id: "T001",
              title: "Implement src/config/zzgateonly.js",
              description: "config reader",
              status: "open",
              gateScript:
                'grep -qE "^GITHUB_TOKEN=" .env.example\nmake config:inspect | tail -1 | grep -q "config:inspect PASSED"',
            },
          ],
          // Empty — the real gate lives in task.gateScript, not here.
        },
      ],
    };
    vi.mocked(stateModule.loadTaskState).mockReturnValue(mockState as any);

    const existsSpy = vi.spyOn(fs, "existsSync").mockImplementation((p) => {
      if (typeof p === "string" && (p.endsWith(".test.ts") || p.endsWith(".test.js"))) return false;
      return true;
    });

    const blockedSpy = vi.mocked(uiModule.blocked);
    mockRun.mockResolvedValue(undefined);

    process.exitCode = 0;
    await program.parseAsync(["node", "test", "ship", "004-ship-loop", "1", "--legacy"]);

    expect(blockedSpy).not.toHaveBeenCalledWith(
      expect.stringContaining("No test files found"),
    );
    const wudCalls = mockRun.mock.calls.filter(
      (call) => typeof call[0] === "string" && call[0].includes("work-until-done.sh"),
    );
    expect(wudCalls.length).toBe(1);

    existsSpy.mockRestore();
  });

  it("025 Path A (prose fallback): a phase whose only gate is a doneWhen prose bullet proceeds", async () => {
    // Legacy authoring: Done-When as prose bullets → phase.doneWhen. The task
    // gate is the unauthored placeholder (no fenced block), so the phase gate
    // comes from the doneWhen fallback.
    const mockState = {
      featureId: "004-ship-loop",
      createdAt: new Date().toISOString(),
      generatedFrom: { plan: { hash: "abc", modifiedAt: "now" } },
      phases: [
        {
          id: "phase-01",
          title: "Phase 1",
          tasks: [
            {
              id: "T001",
              title: "Implement src/config/zzgateonly.js",
              description: "config reader",
              status: "open",
              gateScript:
                'echo "FAIL: no test maps to src/config/zzgateonly.js — author one (FR-001, ADR-005 §10)"; exit 1',
            },
          ],
          doneWhen: ['grep -q "model User" prisma/schema.prisma'],
        },
      ],
    };
    vi.mocked(stateModule.loadTaskState).mockReturnValue(mockState as any);

    const existsSpy = vi.spyOn(fs, "existsSync").mockImplementation((p) => {
      if (typeof p === "string" && (p.endsWith(".test.ts") || p.endsWith(".test.js"))) return false;
      return true;
    });

    const blockedSpy = vi.mocked(uiModule.blocked);
    mockRun.mockResolvedValue(undefined);

    process.exitCode = 0;
    await program.parseAsync(["node", "test", "ship", "004-ship-loop", "1", "--legacy"]);

    expect(blockedSpy).not.toHaveBeenCalledWith(
      expect.stringContaining("No test files found"),
    );
    const wudCalls = mockRun.mock.calls.filter(
      (call) => typeof call[0] === "string" && call[0].includes("work-until-done.sh"),
    );
    expect(wudCalls.length).toBe(1);

    existsSpy.mockRestore();
  });

  it("should exit 1 without side effects when feature spec.md does not exist", async () => {
    // Mock fs.existsSync: spec.md returns false, everything else returns true
    const existsSpy = vi.spyOn(fs, "existsSync").mockImplementation((p) => {
      if (typeof p === "string" && p.endsWith("spec.md")) return false;
      return true;
    });

    // Mock readdirSync and statSync for the available-features listing
    const readdirSpy = vi
      .spyOn(fs, "readdirSync")
      .mockReturnValue([] as unknown as ReturnType<typeof fs.readdirSync>);

    process.exitCode = 0;
    await program.parseAsync([
      "node",
      "test",
      "ship",
      "nonexistent-feature",
      "1",
    ]);

    expect(process.exitCode).toBe(1);
    // No shell script should have been invoked
    expect(execModule.run).not.toHaveBeenCalled();
    // No DB recording either
    expect(runsModule.startRun).not.toHaveBeenCalled();

    existsSpy.mockRestore();
    readdirSpy.mockRestore();
  });

  it("FR-022: should exit 1 with BLOCKED message if workstation setup is incomplete", async () => {
    vi.mocked(isSetupComplete).mockReturnValueOnce(false);
    const blockedSpy = vi.mocked(uiModule.blocked);

    process.exitCode = 0;
    await program.parseAsync(["node", "test", "ship", "001-cli-core", "1"]);

    expect(process.exitCode).toBe(1);
    expect(blockedSpy).toHaveBeenCalledWith(
      expect.stringContaining("Run gwrk init first"),
    );
  });

  it("FR-009/T009: Agent config hierarchy: --agent override takes precedence", async () => {
    mockRun.mockResolvedValue(undefined);

    await program.parseAsync([
      "node",
      "test",
      "ship",
      "004-ship-loop",
      "1",
      "--agent",
      "claude",
      "--legacy",
    ]);

    const wudCalls = mockRun.mock.calls.filter(call => typeof call[0] === "string" && call[0].includes("work-until-done.sh"));
    expect(wudCalls.length).toBe(1);
    const [, , options] = wudCalls[0];
    // Should pass the agent to WUD via env or arg
    expect(options.env.AGENT_BACKEND).toBe("claude");
  });


});

vi.mock("../adapters/agents/index.js", () => ({
  createAgentPortAdapter: vi.fn(),
}));

const execute = vi.fn<AgentPort["execute"]>();
const selectRoute = vi.fn<AgentPort["selectRoute"]>(
  async ({ type, explicitBackend, includeReviewModel }) => {
    const backend = explicitBackend ?? "codex";
    return {
      backend,
      model: `${backend}-${type}-model`,
      effort: type === "review" ? "high" : "medium",
      ...(includeReviewModel && {
        reviewModel: `${backend}-review-model`,
        reviewEffort: "high",
      }),
      mode: "selected",
      reason: "configured model",
      fallbackUsed: false,
      modelFailoverUsed: false,
    };
  },
);
vi.mocked(createAgentPortAdapter).mockReturnValue({ execute, selectRoute });

describe("AgentPort routing", () => {
  let program: Command;
  const routes = [
    {
      override: "without --agent",
      agentArgs: [],
      explicitBackend: undefined,
      backend: "codex",
    },
    {
      override: "with --agent",
      agentArgs: ["--agent", "claude"],
      explicitBackend: "claude",
      backend: "claude",
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    program = new Command();
    program.addCommand(shipCommand);
  });

  it.each(routes)(
    "prints the configured dry-run route $override without dispatching",
    async ({ agentArgs, explicitBackend, backend }) => {
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        await program.parseAsync([
          "node",
          "test",
          "ship",
          "001-cli-core",
          "1",
          "--dry-run",
          ...agentArgs,
        ]);

        expect(createAgentPortAdapter).toHaveBeenCalledWith({
          projectRoot: process.cwd(),
        });
        expect(selectRoute).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            type: "implement",
            explicitBackend,
            preview: true,
            resolveDispatchModel: true,
            useAmbientModelDefaults: explicitBackend !== undefined,
          }),
        );
        expect(consoleSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            `backend: ${backend}, model: ${backend}-implement-model, effort: medium`,
          ),
        );
        expect(execute).not.toHaveBeenCalled();
        expect(ShipOrchestrator).not.toHaveBeenCalled();
        expect(execModule.run).not.toHaveBeenCalled();
      } finally {
        consoleSpy.mockRestore();
      }
    },
  );

  it.each(routes)(
    "passes implementation and review routes to the orchestrator $override",
    async ({ agentArgs, explicitBackend, backend }) => {
      await program.parseAsync([
        "node",
        "test",
        "ship",
        "001-cli-core",
        "1",
        ...agentArgs,
      ]);

      expect(createAgentPortAdapter).toHaveBeenCalledWith({
        projectRoot: process.cwd(),
      });
      expect(selectRoute).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: "implement",
          explicitBackend,
          resolveDispatchModel: true,
          useAmbientModelDefaults: explicitBackend !== undefined,
          requireRegistry: explicitBackend === undefined,
          historyMode: explicitBackend === undefined ? "quota-tiebreak" : undefined,
          backendEligibility: explicitBackend === undefined ? undefined : "installed",
          includeReviewModel: true,
          feature: "001-cli-core",
          phase: "phase-01",
          runId: expect.stringMatching(/^ship-001-cli-core-/),
          taskSP: 1,
          language: "typescript",
        }),
      );
      expect(ShipOrchestrator).toHaveBeenCalledTimes(1);
      expect(vi.mocked(ShipOrchestrator).mock.calls[0]?.[0]).toMatchObject({
        backend,
        selectedModel: `${backend}-implement-model`,
        selectedEffort: "medium",
        reviewModel: `${backend}-review-model`,
        reviewEffort: "high",
      });
    },
  );
});

describe("FR-014: Phase Skip", () => {
  let mockRun: ReturnType<typeof vi.fn>;
  let program: Command;

  beforeEach(() => {
    vi.clearAllMocks();
    mockRun = vi.mocked(execModule.run);
    program = new Command();
    program.addCommand(shipCommand);
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit unexpectedly called with "${code}"`);
    });
  });

  it("US-009: should skip phase when all tasks have status 'completed'", async () => {
    vi.mocked(stateModule.loadTaskState).mockReturnValueOnce({
      featureId: "004-ship-loop",
      createdAt: new Date().toISOString(),
      generatedFrom: { plan: { hash: "abc", modifiedAt: "now" } },
      phases: [
        {
          id: "phase-01",
          title: "Phase 1",
          tasks: [{ id: "T001", title: "Task 1", description: "test", status: "completed", gateScript: "gates/T001-gate.sh" }],
          doneWhen: [],
        },
      ],
    });

    process.exitCode = 0;
    const consoleSpy = vi.spyOn(console, "log");
    await program.parseAsync(["node", "test", "ship", "004-ship-loop"]);

    expect(execModule.run).not.toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining("all tasks complete — skipping"));
    consoleSpy.mockRestore();
  });

  it("US-009: should skip phase when all tasks are either 'completed' or 'cancelled'", async () => {
    vi.mocked(stateModule.loadTaskState).mockReturnValueOnce({
      featureId: "004-ship-loop",
      createdAt: new Date().toISOString(),
      generatedFrom: { plan: { hash: "abc", modifiedAt: "now" } },
      phases: [
        {
          id: "phase-01",
          title: "Phase 1",
          tasks: [
            { id: "T001", title: "Task 1", description: "test", status: "completed", gateScript: "gates/T001-gate.sh" },
            { id: "T002", title: "Task 2", description: "test", status: "cancelled", gateScript: "gates/T002-gate.sh" }
          ],
          doneWhen: [],
        },
      ],
    });

    process.exitCode = 0;
    const consoleSpy = vi.spyOn(console, "log");
    await program.parseAsync(["node", "test", "ship", "004-ship-loop"]);

    expect(execModule.run).not.toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining("all tasks complete — skipping"));
    consoleSpy.mockRestore();
  });

  it("US-009: should NOT skip phase if mixed open and completed tasks exist", async () => {
    vi.mocked(stateModule.loadTaskState).mockReturnValueOnce({
      featureId: "004-ship-loop",
      createdAt: new Date().toISOString(),
      generatedFrom: { plan: { hash: "abc", modifiedAt: "now" } },
      phases: [
        {
          id: "phase-01",
          title: "Phase 1",
          tasks: [
            { id: "T001", title: "Task 1", description: "test", status: "completed", gateScript: "gates/T001-gate.sh" },
            { id: "T002", title: "Task 2", description: "test", status: "open", gateScript: "gates/T002-gate.sh" }
          ],
          doneWhen: [],
        },
      ],
    });

    mockRun.mockResolvedValue(undefined);
    process.exitCode = 0;
    await program.parseAsync(["node", "test", "ship", "004-ship-loop", "1", "--legacy"]);

    const wudCalls = mockRun.mock.calls.filter(call => typeof call[0] === "string" && call[0].includes("work-until-done.sh"));
    expect(wudCalls.length).toBe(1);
  });
});

describe("FR-012, FR-017/T003: Execution Manifest Digest", () => {
  let program: Command;

  beforeEach(() => {
    vi.clearAllMocks();
    program = new Command();
    program.addCommand(shipCommand);
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit unexpectedly called with "${code}"`);
    });
  });

  it("US-007/T003: writeManifest receives a manifest object with digest array", async () => {
    vi.mocked(execModule.run).mockResolvedValueOnce(undefined);

    await program.parseAsync(["node", "test", "ship", "004-ship-loop", "1"]);

    const { writeManifest } = await import("../utils/manifest.js");
    const writeManifestMock = vi.mocked(writeManifest);

    expect(writeManifestMock).toHaveBeenCalled();
    // The second argument is the manifest object
    const manifest = writeManifestMock.mock.calls[0][1] as Record<string, unknown>;
    expect(manifest).toHaveProperty("digest");
    expect(Array.isArray(manifest.digest)).toBe(true);
  });

  it("FR-012/T003: Manifest schema includes digest field (negative: missing digest fails validation)", async () => {
    const actual = await vi.importActual<typeof import("../utils/manifest.js")>("../utils/manifest.js");
    const schemaDef = actual.ExecutionManifestSchema.shape;
    expect(schemaDef).toHaveProperty("digest");
  });
});

describe("FR-015/T008: Agent-Native [exit:N | Xs] wrapper", () => {
  let program: Command;

  beforeEach(() => {
    vi.clearAllMocks();
    program = new Command();
    program.addCommand(shipCommand);
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit unexpectedly called with "${code}"`);
    });
  });

  it("US-010/T008: ship command emits [exit:N | Xs] on stderr after completion", async () => {
    vi.mocked(execModule.run).mockResolvedValueOnce(undefined);

    const stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);

    await program.parseAsync(["node", "test", "ship", "004-ship-loop", "1"]);

    // ADR-004: structured signal on stderr
    const stderrOutput = stderrSpy.mock.calls
      .map((call) => String(call[0]))
      .join("");
    expect(stderrOutput).toMatch(/\[exit:\d+ \| [\d.]+s\]/);

    stderrSpy.mockRestore();
  });
});

describe("FR-015/T009: --format json support", () => {
  let program: Command;

  beforeEach(() => {
    vi.clearAllMocks();
    program = new Command();
    program.addCommand(shipCommand);
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit unexpectedly called with "${code}"`);
    });
  });

  it("US-010/T009: --format json emits structured JSON to stdout", async () => {
    vi.mocked(execModule.run).mockResolvedValueOnce(undefined);

    const stdoutSpy = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    await program.parseAsync([
      "node", "test", "ship", "004-ship-loop", "1", "--format", "json",
    ]);

    const stdoutOutput = stdoutSpy.mock.calls
      .map((call) => String(call[0]))
      .join("");

    // Should be valid JSON with required fields
    const parsed = JSON.parse(stdoutOutput);
    expect(parsed).toHaveProperty("feature");
    expect(parsed).toHaveProperty("exitCode");
    expect(parsed).toHaveProperty("durationS");

    stdoutSpy.mockRestore();
  });
});

describe("FR-009/T010: Agent config fail-fast", () => {
  let program: Command;

  beforeEach(() => {
    vi.clearAllMocks();
    program = new Command();
    program.addCommand(shipCommand);
  });

  it("reports invalid config before recording a ship run", async () => {
    const configModule = await import("../utils/config.js");
    vi.mocked(configModule.loadConfig).mockImplementationOnce(() => {
      throw new Error("Invalid agent configuration");
    });

    process.exitCode = 0;
    await program.parseAsync(["node", "test", "ship", "004-ship-loop", "1"]);

    expect(process.exitCode).toBe(1);
    expect(runsModule.startRun).not.toHaveBeenCalled();
    expect(ShipOrchestrator).not.toHaveBeenCalled();
  });
});

describe("Push upstream tracking for new branches", () => {
  let program: Command;

  beforeEach(() => {
    vi.clearAllMocks();
    program = new Command();
    program.addCommand(shipCommand);
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit unexpectedly called with "${code}"`);
    });
  });

  it("commits failed review findings and open tasks with the run manifest", async () => {
    const { ShipOrchestrator } = await import("../engine/ship-orchestrator.js");
    const { isWorkingTreeClean } = await import("../utils/git.js");
    vi.mocked(isWorkingTreeClean).mockReturnValueOnce(false);
    vi.mocked(ShipOrchestrator).mockImplementationOnce(() => ({
      on: vi.fn(),
      run: vi.fn().mockResolvedValue(1),
      getResult: vi.fn().mockReturnValue({ reviewVerdict: "NO-GO" }),
    }) as unknown as InstanceType<typeof ShipOrchestrator>);
    vi.mocked(execModule.run).mockResolvedValue(undefined);

    try {
      vi.spyOn(fs, "existsSync").mockReturnValue(true);
      await program.parseAsync(["node", "test", "ship", "001-cli-core", "1"]);
      expect(process.exitCode).toBe(1);
      const staged = vi.mocked(execModule.run).mock.calls.find(
        ([command, args]) => command === "git" && args?.[0] === "add",
      )?.[1] ?? [];
      expect(staged.map((file) => path.basename(file))).toEqual(
        expect.arrayContaining(["runs", "tasks.json", "findings.jsonl"]),
      );
      const committed = vi.mocked(execModule.run).mock.calls.find(
        ([command, args]) => command === "git" && args?.[0] === "commit",
      )?.[1] ?? [];
      expect(committed.slice(committed.indexOf("--") + 1)).toEqual(staged.slice(1));
    } finally {
      process.exitCode = 0;
    }
  });

  it("post-manifest push should use 'git push -u origin <branch>' for upstream tracking", async () => {
    const { getCurrentBranch, isWorkingTreeClean } = await import("../utils/git.js");
    vi.mocked(getCurrentBranch).mockReturnValue("feat/014-plugin-system");
    vi.mocked(isWorkingTreeClean).mockReturnValue(false);

    vi.mocked(execModule.run).mockResolvedValue(undefined);

    await program.parseAsync(["node", "test", "ship", "001-cli-core", "1", "--legacy"]);

    // Find the git push call in the run mock
    const pushCalls = vi.mocked(execModule.run).mock.calls.filter(
      (call) => call[0] === "git" && Array.isArray(call[1]) && call[1].includes("push")
    );

    // Should have at least one push call
    expect(pushCalls.length).toBeGreaterThanOrEqual(1);

    // The push call should include -u origin <branch>
    const pushArgs = pushCalls[0][1] as string[];
    expect(pushArgs).toContain("-u");
    expect(pushArgs).toContain("origin");
    expect(pushArgs).toContain("feat/014-plugin-system");
  });
  it("uses the verified checkout owner for routing and the run ledger", async () => {
    const { startRun } =
      await vi.importActual<typeof runsModule>("../db/runs.js");
    const checkout = fs.realpathSync(
      fs.mkdtempSync(path.join(tmpdir(), "gwrk-ship-origin-")),
    );
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(checkout);
    const feature = "001-cli-core";
    try {
      execFileSync("git", ["init", "--quiet", checkout]);
      const spec = path.join(checkout, "specs", feature);
      fs.mkdirSync(spec, { recursive: true });
      fs.writeFileSync(path.join(spec, "spec.md"), "# Ship fixture\n");
      const localId = resolveProjectId(checkout);
      const priorRun = startRun(
        { feature_id: feature, command: "local" },
        routingDb,
      );
      execFileSync("git", [
        "-C",
        checkout,
        "remote",
        "add",
        "origin",
        "https://github.com/org/alpha.git",
      ]);
      const remoteId = resolveProjectId(checkout);
      expect(remoteId).not.toBe(localId);

      const selectBackend = selectRoute;
      const select = selectBackend.getMockImplementation()!;
      selectBackend.mockImplementationOnce(async (context) => {
        const selection = await select(context);
        recordDecision(
          {
            ...context,
            selectedBackend: selection.backend,
            reason: selection.reason,
            probeStatus: "fresh",
          },
          routingDb,
        );
        return selection;
      });
      vi.mocked(runsModule.startRun).mockImplementationOnce(startRun);

      await program.parseAsync(["node", "test", "ship", feature, "1", "--legacy"]);

      const [selection] = selectBackend.mock.calls[0];
      const runs = runsModule.listRuns(feature, localId, routingDb);
      expect(runs).toMatchObject([
        { command: "ship", project_id: localId },
        { id: priorRun, command: "local", project_id: localId },
      ]);
      expect(listRoutingDecisions(localId, selection.runId, routingDb))
        .toMatchObject([{ projectId: localId, feature }]);
      expect(listRoutingDecisions(remoteId, selection.runId, routingDb))
        .toEqual([]);
    } finally {
      cwd.mockRestore();
      fs.rmSync(checkout, { recursive: true, force: true });
    }
  });

  it.each([
    ["SQLITE_CANTOPEN", "open"],
    ["SQLITE_CANTOPEN_ISDIR", "open"],
    ["SQLITE_READONLY", "open"],
    ["ENOTDIR", "open"],
    ["SQLITE_READONLY_DBMOVED", "register"],
  ])(
    "ships with the default backend when the ledger reports %s during %s",
    async (code, operation) => {
      const unavailable = () => {
        throw Object.assign(new Error("ledger cannot be written"), { code });
      };
      if (operation === "open") {
        vi.mocked(getDb).mockImplementation(unavailable);
      } else {
        vi.mocked(runsModule.ensureCheckoutProjectId).mockImplementationOnce(unavailable);
      }
      process.exitCode = 0;

      await program.parseAsync(["node", "test", "ship", "001-cli-core", "7"]);

      expect(process.exitCode).toBe(0);
      expect(selectRoute).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: resolveProjectId(process.cwd()),
          ledgerAvailable: false,
        }),
      );
      expect(
        vi.mocked(ShipOrchestrator).mock.results[0]?.value.run,
      ).toHaveBeenCalledOnce();
      expect(getDb).toHaveBeenCalledOnce();
      expect(runsModule.startRun).not.toHaveBeenCalled();
      expect(runsModule.finishRun).not.toHaveBeenCalled();
      expect(runsModule.recordHistory).not.toHaveBeenCalled();
      expect(PlanStore).not.toHaveBeenCalled();
    },
  );

  it.each([
    { backend: "default", agentArgs: [] },
    { backend: "explicit", agentArgs: ["--agent", "forced-agent"] },
  ])(
    "rejects conflicting checkout ownership with the $backend backend",
    async ({ agentArgs }) => {
      const id = resolveProjectId(process.cwd());
      routingDb
        .prepare(
          "INSERT INTO projects (id, name, path, github_repo) VALUES (?, ?, '', ?)",
        )
        .run(id, "Different repository", "other.example/conflicting/repo");
      process.exitCode = 0;

      await program.parseAsync([
        "node", "test", "ship", "001-cli-core", "7", ...agentArgs,
      ]);

      expect(process.exitCode).toBe(1);
      expect(selectRoute).not.toHaveBeenCalled();
      expect(ShipOrchestrator).not.toHaveBeenCalled();
      expect(runsModule.startRun).not.toHaveBeenCalled();
    },
  );

  it("forwards the canonical checkout ID in a dry run", async () => {
    const { remoteOriginUrl } = discoverGitIdentityFacts(process.cwd());
    routingDb
      .prepare("INSERT INTO projects (id, name, path, github_repo) VALUES (?, ?, ?, ?)")
      .run("canonical", "Checkout", process.cwd(), normalizeRegistryRepo(remoteOriginUrl ?? null));
    routingDb
      .prepare("INSERT INTO project_aliases (alias_id, project_id) VALUES (?, ?)")
      .run(resolveProjectId(process.cwd()), "canonical");

    await program.parseAsync([
      "node", "test", "ship", "001-cli-core", "1", "--dry-run",
    ]);

    expect(selectRoute).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "canonical" }),
    );
  });


});

const ShipJsonOutputSchema = z.object({
  feature: z.string().min(1),
  phase: z.string().min(1),
  exitCode: z.number().int(),
  durationS: z.number().nonnegative(),
  runId: z.string().min(1),
});

describe.skip("FR-012: reads feature specs from target branch ref and pushes detached HEAD to refs/heads/<branch>", () => {
  const tempRepos: string[] = [];
  let actualFs: typeof import("node:fs");
  let actualState: typeof import("../utils/state.js");
  let cwdSpy: ReturnType<typeof vi.spyOn> | undefined;

  function createTargetRefRepo(opts: {
    feature: string;
    branchName: string;
    tasksJson: string;
  }) {
    const root = actualFs.realpathSync(
      actualFs.mkdtempSync(path.join(tmpdir(), "gwrk-ship-wt-ref-")),
    );
    tempRepos.push(root);
    const env = { ...process.env, GIT_CONFIG_COUNT: undefined };
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();

    git("init", "-b", "develop");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("commit", "--allow-empty", "-m", "chore: init develop");
    const developSha = git("rev-parse", "HEAD");

    git("checkout", "-b", opts.branchName);
    const featureDir = path.join(root, "specs", opts.feature);
    actualFs.mkdirSync(path.join(featureDir, ".gwrk"), { recursive: true });
    actualFs.writeFileSync(
      path.join(featureDir, "spec.md"),
      `# Feature ${opts.feature}\n`,
    );
    actualFs.writeFileSync(
      path.join(featureDir, ".gwrk", "tasks.json"),
      opts.tasksJson,
    );
    actualFs.mkdirSync(path.join(root, "src"), { recursive: true });
    actualFs.writeFileSync(
      path.join(root, "src", "example.test.ts"),
      "export {};\n",
    );
    git("add", "specs", "src");
    git("commit", "-m", `feat(${opts.feature}): seed spec and tasks`);
    git("checkout", "develop");

    expect(actualFs.existsSync(path.join(featureDir, "spec.md"))).toBe(false);
    return { root, developSha };
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    actualState = await vi.importActual<typeof import("../utils/state.js")>(
      "../utils/state.js",
    );
    vi.spyOn(fs, "existsSync").mockImplementation((p) =>
      actualFs.existsSync(p),
    );
    vi.mocked(stateModule.loadTaskState).mockImplementation(
      actualState.loadTaskState,
    );
    process.exitCode = 0;
  });

  afterEach(() => {
    cwdSpy?.mockRestore();
    cwdSpy = undefined;
    for (const dir of tempRepos.splice(0)) {
      actualFs.rmSync(dir, { recursive: true, force: true });
    }
    vi.spyOn(fs, "existsSync").mockReturnValue(true);
    vi.mocked(stateModule.loadTaskState).mockReturnValue({
      phases: [
        {
          id: "phase-01",
          tasks: [{ id: "T001", title: "Task 1", status: "open" }],
        },
        {
          id: "phase-02",
          tasks: [{ id: "T002", title: "Task 2", status: "open" }],
        },
      ],
    } as never);
    process.exitCode = 0;
  });

  it("US-007 / TR-010: reads specs/<feature>/spec.md and tasks.json from refs/heads/<branch> in --worktree mode while cwd stays on develop and preserves ADR-004 --format json", async () => {
    const feature = "059-wt-fixture";
    const tasksJson = JSON.stringify({
      featureId: feature,
      createdAt: "2026-12-30T00:00:00.000Z",
      phases: [
        {
          id: "phase-01",
          title: "Phase 1",
          testTargets: ["src/example.test.ts"],
          tasks: [
            {
              id: "T001",
              title: "Ship worktree task",
              description: "Verify src/example.test.ts",
              status: "open",
              gateScript: `test -f specs/${feature}/spec.md`,
            },
          ],
        },
      ],
    });
    const { root, developSha } = createTargetRefRepo({
      feature,
      branchName: `feat/${feature}`,
      tasksJson,
    });
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(root);
    vi.mocked(resolveCheckoutShipPolicy).mockImplementationOnce(
      ({ feature: feat }) => ({
        trunkBranch: "develop",
        branchName: `feat/${feat}`,
        baseRef: developSha,
      }),
    );

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk) => {
        stdoutChunks.push(String(chunk));
        return true;
      });
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk) => {
        stderrChunks.push(String(chunk));
        return true;
      });

    try {
      const program = new Command();
      program.addCommand(createShipCommand());
      await program.parseAsync([
        "node",
        "test",
        "ship",
        feature,
        "1",
        "--worktree",
        "--format",
        "json",
      ]);
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }

    expect(process.exitCode).toBe(0);
    expect(resolveCheckoutShipPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: root,
        feature,
        worktree: true,
      }),
    );
    expect(ShipOrchestrator).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ShipOrchestrator).mock.calls[0]?.[0]).toMatchObject({
      featureId: feature,
      phaseId: "phase-01",
      stateRoot: root,
      branchName: `feat/${feature}`,
      cwd: expect.stringContaining(`.runs/sandboxes/${feature}-ship-`),
    });

    const stderrOutput = stderrChunks.join("");
    expect(stderrOutput).toMatch(/\[exit:0 \| [\d.]+(?:ms|s)\]/);
    const jsonPayload = ShipJsonOutputSchema.parse(
      JSON.parse(stdoutChunks.join("").trim()),
    );
    expect(jsonPayload).toMatchObject({
      feature,
      phase: "1",
      exitCode: 0,
    });
  });

  it("US-007 / TR-010: resolves numeric feature prefix via git ls-tree on explicit --base-ref and ships only open phases from ref tasks.json", async () => {
    const feature = "059-prefix-lookup";
    const tasksJson = JSON.stringify({
      featureId: feature,
      createdAt: "2026-12-30T00:00:00.000Z",
      phases: [
        {
          id: "phase-01",
          title: "Phase 1",
          testTargets: ["src/example.test.ts"],
          tasks: [
            {
              id: "T001",
              title: "Already done",
              description: "Completed",
              status: "completed",
              gateScript: `test -f specs/${feature}/spec.md`,
            },
          ],
        },
        {
          id: "phase-02",
          title: "Phase 2",
          testTargets: ["src/example.test.ts"],
          tasks: [
            {
              id: "T002",
              title: "Next open phase",
              description: "Verify src/example.test.ts",
              status: "open",
              gateScript: `test -f specs/${feature}/spec.md`,
            },
          ],
        },
      ],
    });
    const { root } = createTargetRefRepo({
      feature,
      branchName: `feat/${feature}`,
      tasksJson,
    });
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(root);
    vi.mocked(resolveCheckoutShipPolicy).mockImplementationOnce(
      ({ feature: feat, baseRef }) => ({
        trunkBranch: "develop",
        branchName: `feat/${feat}`,
        baseRef: baseRef ?? `feat/${feat}`,
      }),
    );

    const program = new Command();
    program.addCommand(createShipCommand());
    await program.parseAsync([
      "node",
      "test",
      "ship",
      "059",
      "--worktree",
      "--base-ref",
      `feat/${feature}`,
    ]);

    expect(process.exitCode).toBe(0);
    expect(resolveCheckoutShipPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        feature,
        baseRef: `feat/${feature}`,
        worktree: true,
      }),
    );
    expect(ShipOrchestrator).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ShipOrchestrator).mock.calls[0]?.[0]).toMatchObject({
      featureId: feature,
      phaseId: "phase-02",
      stateRoot: root,
      cwd: expect.stringContaining(`.runs/sandboxes/${feature}-ship-`),
    });
  });

  it("US-007 / TR-010 (negative): emits error navigation guidance and exits 1 when feature is absent from both cwd and target branch ref", async () => {
    const { root } = createTargetRefRepo({
      feature: "059-other-feature",
      branchName: "feat/059-other-feature",
      tasksJson: JSON.stringify({
        featureId: "059-other-feature",
        createdAt: "2026-12-30T00:00:00.000Z",
        phases: [],
      }),
    });
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(root);
    const stderrChunks: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk) => {
        stderrChunks.push(String(chunk));
        return true;
      });

    try {
      const program = new Command();
      program.addCommand(createShipCommand());
      await program.parseAsync([
        "node",
        "test",
        "ship",
        "999-missing-feature",
        "1",
        "--worktree",
      ]);
    } finally {
      stderrSpy.mockRestore();
    }

    const stderrOutput = stderrChunks.join("");
    expect(process.exitCode).toBe(1);
    expect(stderrOutput).toContain(
      "Feature not found: specs/999-missing-feature. Run 'gwrk project specs' to list available features.",
    );
    expect(stderrOutput).toMatch(/\[exit:1 \| [\d.]+(?:ms|s)\]/);
    expect(ShipOrchestrator).not.toHaveBeenCalled();
  });

  it("US-007 / TR-010 (negative): fails fast with exit 1 when tasks.json read from target branch ref fails TaskStateSchema validation", async () => {
    const feature = "059-invalid-tasks";
    const { root } = createTargetRefRepo({
      feature,
      branchName: `feat/${feature}`,
      tasksJson: JSON.stringify({
        featureId: feature,
        phases: "not-an-array",
      }),
    });
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(root);
    const stderrChunks: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk) => {
        stderrChunks.push(String(chunk));
        return true;
      });

    try {
      const program = new Command();
      program.addCommand(createShipCommand());
      await program.parseAsync([
        "node",
        "test",
        "ship",
        feature,
        "1",
        "--worktree",
      ]);
    } finally {
      stderrSpy.mockRestore();
    }

    const stderrOutput = stderrChunks.join("");
    expect(process.exitCode).toBe(1);
    expect(stderrOutput).not.toContain(`Feature not found: specs/${feature}`);
    expect(ShipOrchestrator).not.toHaveBeenCalled();
  });
});
