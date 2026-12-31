/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { testsGenerateCommand } from "./tests-generate.js";
import { Command } from "commander";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const { mockExecuteWorkflow, mockLoadConfig, mockWriteManifest, mockGetDiffStats } = vi.hoisted(() => ({
  mockExecuteWorkflow: vi.fn(),
  mockLoadConfig: vi.fn().mockReturnValue({
    agents: {
      define: "mock-agent",
    },
  }),
  mockWriteManifest: vi.fn(),
  mockGetDiffStats: vi.fn().mockReturnValue({ filesChanged: 0, linesAdded: 0, linesDeleted: 0 }),
}));

vi.mock("../plugins/workflow-runtime.js", () => ({
  WorkflowRuntime: class {
    executeWorkflow = mockExecuteWorkflow;
  },
}));

vi.mock("../utils/config.js", () => ({
  loadConfig: mockLoadConfig,
}));

vi.mock("../db/runs.js", () => ({
  startRun: vi.fn().mockReturnValue(123),
  finishRun: vi.fn(),
}));

vi.mock("../utils/manifest.js", () => ({
  writeManifest: mockWriteManifest,
  generateRunId: vi.fn().mockReturnValue("mock-run-id"),
}));

vi.mock("../utils/git.js", () => ({
  getCurrentCommit: vi.fn().mockReturnValue("mock-commit"),
  getCurrentBranch: vi.fn().mockReturnValue("mock-branch"),
  getDiffStats: mockGetDiffStats,
}));

vi.mock("node:child_process", () => ({
  execSync: vi.fn().mockReturnValue(""),
}));

// Mock format.js to avoid messy output
vi.mock("../utils/format.js", () => ({
  banner: vi.fn(),
  blocked: vi.fn(),
  fail: vi.fn(),
  success: vi.fn(),
}));

describe("testsGenerateCommand", () => {
  let tempDir: string;
  let featureDir: string;
  let program: Command;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tests-gen-test-"));
    featureDir = path.join(tempDir, "specs", "test-feature");
    fs.mkdirSync(featureDir, { recursive: true });
    
    // Create required files (spec + plan only — tasks.json is NOT required)
    fs.writeFileSync(path.join(featureDir, "spec.md"), "# Spec");
    fs.writeFileSync(path.join(featureDir, "plan.md"), "# Plan");

    program = new Command();
    program.addCommand(testsGenerateCommand);

    vi.spyOn(process, "cwd").mockReturnValue(tempDir);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    mockExecuteWorkflow.mockReset();
    mockExecuteWorkflow.mockResolvedValue({
      summary: "Success",
      intents: [],
      summaries: [],
    });
    
    mockLoadConfig.mockClear().mockReturnValue({
      agents: {
        define: "mock-agent",
      },
    });
    
    mockWriteManifest.mockReset();
    mockGetDiffStats.mockReturnValue({ filesChanged: 0, linesAdded: 0, linesDeleted: 0 });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function generatedArtifacts() {
    const intents = [
      { action: "WRITE_FILE", filePath: "src/feature.test.ts", content: "test('TR-001', () => expect(1).toBe(2));" },
      { action: "WRITE_FILE", filePath: "specs/test-feature/gap-matrix.md", content: "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |\n|---|---|---|---|---|---|\n| TR-001 | Observable required behavior | unit | src/feature.test.ts | yes | T001 |" },
    ];
    for (const intent of intents) {
      const target = path.join(tempDir, intent.filePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, intent.content);
    }
    return { summary: "Success", intents, summaries: [] };
  }

  it("should dispatch the define-tests workflow", async () => {
    mockExecuteWorkflow.mockImplementation(async () => {
      // Simulate agent producing gap-matrix.md (output contract)
      fs.writeFileSync(path.join(featureDir, "gap-matrix.md"), "| AC | Test File |\n");
      return generatedArtifacts();
    });

    await program.parseAsync(["node", "test", "tests", "test-feature"]);

    expect(mockExecuteWorkflow).toHaveBeenCalledWith(
      "gwrk-define-tests",
      expect.stringContaining("Generate tests for feature test-feature"),
      expect.objectContaining({
        agent: "mock-agent",
        projectRoot: tempDir,
      })
    );
  });

  it("does NOT block on a pre-existing .gwrk/runs/ dir (left by define spec/plan)", async () => {
    // Simulate a feature that has been through `define spec`/`define plan`:
    // its .gwrk/runs/ execution-manifest dir exists, but no tests do yet.
    const runsDir = path.join(featureDir, ".gwrk", "runs");
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, "x_define plan_p00_claude.json"), "{}");
    mockExecuteWorkflow.mockImplementation(async () => {
      fs.writeFileSync(path.join(featureDir, "gap-matrix.md"), "| AC | Test File |\n");
      return generatedArtifacts();
    });

    // No --force: must proceed (not blocked) and dispatch the workflow.
    process.exitCode = 0;
    await program.parseAsync(["node", "test", "tests", "test-feature"]);

    expect(mockExecuteWorkflow).toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  it("STILL blocks (no --force) when real test artifacts exist (gap-matrix.md)", async () => {
    // A genuine test-stage artifact — the guard must still refuse without --force.
    fs.writeFileSync(path.join(featureDir, "gap-matrix.md"), "| AC | Test File |\n");

    process.exitCode = 0;
    try {
      await program.parseAsync(["node", "test", "tests", "test-feature"]);
    } catch {
      // withSignal may surface the CommandError; exitCode is the contract.
    }

    expect(process.exitCode).toBe(1);
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  it("US-019/FR-019: SHOULD write execution manifest after success", async () => {
    mockExecuteWorkflow.mockImplementation(async () => {
      fs.writeFileSync(path.join(featureDir, "gap-matrix.md"), "| AC | Test File |\n");
      return generatedArtifacts();
    });

    await program.parseAsync(["node", "test", "tests", "test-feature"]);

    expect(mockWriteManifest).toHaveBeenCalledWith(
      featureDir,
      expect.objectContaining({
        command: "define tests",
        feature: "test-feature",
      })
    );
  });

  it("US-026/FR-028: SHOULD pass quiet: true to WorkflowRuntime (Phase 12)", async () => {
    mockExecuteWorkflow.mockImplementation(async () => {
      fs.writeFileSync(path.join(featureDir, "gap-matrix.md"), "| AC | Test File |\n");
      return generatedArtifacts();
    });

    await program.parseAsync(["node", "test", "tests", "test-feature"]);

    expect(mockExecuteWorkflow).toHaveBeenCalledWith(
      "gwrk-define-tests",
      expect.anything(),
      expect.objectContaining({
        quiet: true,
      }),
    );
  });

  it("should fail if spec.md is missing", async () => {
    fs.unlinkSync(path.join(featureDir, "spec.md"));
    process.exitCode = 0;

    try {
      await program.parseAsync(["node", "test", "tests", "test-feature"]);
    } catch {
      // Expected
    }

    expect(process.exitCode).toBe(1);
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  it("preserves workflow failure when an old matching test file exists", async () => {
    fs.mkdirSync(path.join(tempDir, "src"));
    fs.writeFileSync(path.join(tempDir, "src/test-feature.test.ts"), "old test artifact");
    mockExecuteWorkflow.mockRejectedValueOnce(new Error("Synthetic interrupted generation"));
    await program.parseAsync(["node", "test", "tests", "test-feature", "1"]);
    expect(process.exitCode).toBe(1);
    expect(mockWriteManifest).not.toHaveBeenCalled();
  });

  it("Issue #363: injects <phase_contract> with target phase, skip rule, and plan test files", async () => {
    fs.writeFileSync(
      path.join(featureDir, "plan.md"),
      [
        "# Plan",
        "",
        "### Phase 55: Role Rates",
        "",
        "#### Done When",
        "```bash",
        "pnpm vitest run packages/core/src/readings/weekly-multiplier.test.ts packages/core/src/readings/range.test.ts packages/core/src/readings/team-week.test.ts",
        "```",
      ].join("\n"),
    );

    const target = "packages/core/src/readings/team-week.test.ts";
    const intents = [
      {
        action: "WRITE_FILE",
        filePath: target,
        content:
          "/** @phase 55 */\nimport { describe, expect, it } from 'vitest';\ndescribe.skip('FR-055', () => { it('works', () => expect(1).toBe(2)); });\n",
      },
      {
        action: "WRITE_FILE",
        filePath: "specs/test-feature/gap-matrix.md",
        content:
          "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |\n|---|---|---|---|---|---|---|\n| FR-055 | Role rate | unit | packages/core/src/readings/team-week.test.ts | yes | | phase-55 |",
      },
    ];
    for (const intent of intents) {
      const abs = path.join(tempDir, intent.filePath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, intent.content);
    }

    mockExecuteWorkflow.mockResolvedValueOnce({
      summary: "Phase 55 tests",
      intents,
      summaries: [],
    });

    process.exitCode = 0;
    await program.parseAsync(["node", "test", "tests", "test-feature", "55"]);

    expect(process.exitCode).toBe(0);
    expect(mockExecuteWorkflow).toHaveBeenCalledWith(
      "gwrk-define-tests",
      expect.stringContaining("<phase_contract>"),
      expect.anything(),
    );
    const inputArg = mockExecuteWorkflow.mock.calls[0][1] as string;
    expect(inputArg).toContain("Target phase: phase-55 (docblock tag: @phase 55)");
    expect(inputArg).toContain("MANDATORY");
    expect(inputArg).toContain("packages/core/src/readings/weekly-multiplier.test.ts");
    expect(inputArg).toContain("packages/core/src/readings/range.test.ts");
    expect(inputArg).toContain("packages/core/src/readings/team-week.test.ts");
  });
});
