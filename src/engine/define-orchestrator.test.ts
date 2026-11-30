/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DefineOrchestrator } from "./define-orchestrator.js";
import { DefineStage } from "./define-types.js";
import { WorkflowRuntime } from "../plugins/workflow-runtime.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as state from "../utils/state.js";
import * as agent from "../utils/agent.js";

// Mock only the lowest level boundaries
vi.mock("../utils/agent.js", async () => {
  const actual = await vi.importActual<any>("../utils/agent.js");
  return {
    ...actual,
    dispatchToAgent: vi.fn(),
  };
});

// We still mock loadTaskState for DEFINE_TESTS stage to avoid complex DB setup
vi.mock("../utils/state.js", () => ({
  loadTaskState: vi.fn(),
}));

describe("DefineOrchestrator (Integration)", () => {
  let tempDir: string;
  const config = {
    featureId: "014-plugin-system",
    backend: "gemini",
    cwd: "", // Will be set in beforeEach
  };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "define-orch-test-"));
    config.cwd = tempDir;

    // Set up mock workflows in builtins-like structure
    const workflowsDir = path.join(tempDir, ".gwrk", "plugins", "workflows");
    const workflows = ["gwrk-specify", "gwrk-plan", "gwrk-plan-to-tasks", "gwrk-analyze", "gwrk-define-tests"];
    
    for (const w of workflows) {
      const dir = path.join(workflowsDir, w);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "manifest.yaml"), `name: ${w}\ntype: workflow\noutputSchema:\n  type: object\n  required: [summary, intents]\n  properties:\n    summary:\n      type: string\n    intents:\n      type: array`);
      fs.writeFileSync(path.join(dir, "PROMPT.md"), `Prompt for ${w}`);
    }

    vi.mocked(agent.dispatchToAgent).mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        summary: "Mocked Success",
        intents: []
      }),
      stderr: "",
      durationS: 1,
      logPath: "mock.log"
    });

    vi.mocked(state.loadTaskState).mockReturnValue({
      featureId: "014-plugin-system",
      createdAt: new Date().toISOString(),
      phases: []
    });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it("should initialize with SPECIFY stage if no spec exists", () => {
    const orchestrator = new DefineOrchestrator(config);
    expect((orchestrator as any).state.stage).toBe(DefineStage.SPECIFY);
  });

  it("should initialize with PLAN stage if spec exists", () => {
    const featureDir = path.join(tempDir, "specs", config.featureId);
    fs.mkdirSync(featureDir, { recursive: true });
    fs.writeFileSync(path.join(featureDir, "spec.md"), "Spec content that is long enough to not be a stub and doesn't contain placeholders. ".repeat(3));

    const orchestrator = new DefineOrchestrator(config);
    expect((orchestrator as any).state.stage).toBe(DefineStage.PLAN);
  });

  it("commits only plan outputs in a worktree with unrelated changes", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: tempDir, encoding: "utf-8" }).trim();
    git("init", "-q");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "commit.gpgsign", "false");
    const featurePath = path.join("specs", config.featureId);
    const featureDir = path.join(tempDir, featurePath);
    fs.mkdirSync(featureDir, { recursive: true });
    fs.writeFileSync(path.join(featureDir, "spec.md"), "A complete specification for the planning fixture. ".repeat(4));
    git("add", featurePath);
    git("commit", "-q", "-m", "Seed plan fixture");
    fs.writeFileSync(path.join(tempDir, "staged.txt"), "Developer edit");
    git("add", "staged.txt");
    vi.mocked(agent.dispatchToAgent).mockImplementationOnce(async () => {
      fs.writeFileSync(path.join(featureDir, "plan.md"), "# Plan");
      fs.writeFileSync(path.join(featureDir, "data-model.md"), "# Data model");
      fs.mkdirSync(path.join(featureDir, "contracts"));
      fs.writeFileSync(path.join(featureDir, "contracts", "inputs.md"), "# Inputs");
      return { exitCode: 0, stdout: JSON.stringify({ summary: "Plan created", intents: [] }), stderr: "", durationS: 1, logPath: "mock.log" };
    });

    const orchestrator = new DefineOrchestrator(config);
    expect(await orchestrator.runLoop(undefined, { stopAfterOne: true })).toBe(0);
    expect(git("show", "--format=", "--name-only", "HEAD").split("\n").sort()).toEqual(
      ["contracts/inputs.md", "data-model.md", "plan.md"].map((file) => path.join(featurePath, file)),
    );
    expect(git("diff", "--cached", "--name-only")).toBe("staged.txt");
    expect(git("status", "--porcelain")).toContain("?? .gwrk/");
  });

  it("should transition through full lifecycle and persist state", async () => {
    // Create a plan.md so the deterministic parser can run
    const featureDir = path.join(tempDir, "specs", config.featureId);
    fs.mkdirSync(path.join(featureDir, ".gwrk"), { recursive: true });

    const orchestrator = new DefineOrchestrator(config);
    
    // Mock dispatchToAgent to also create plan.md after PLAN stage
    vi.mocked(agent.dispatchToAgent).mockImplementation(async (opts: any) => {
      if (opts.workflow === "gwrk-specify") {
        // SPECIFY stage creates spec.md
        fs.writeFileSync(path.join(featureDir, "spec.md"), "Spec content that is long enough to not be a stub. ".repeat(3));
      }
      if (opts.workflow === "gwrk-plan") {
        // PLAN stage creates plan.md with valid phase headings
        fs.writeFileSync(path.join(featureDir, "plan.md"), [
          "# Plan",
          "",
          "### Phase 1: Setup",
          "",
          "**Files (1):**",
          "- `src/setup.ts` (NEW: Create setup)",
          "",
        ].join("\n"));
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ summary: "Mocked Success", intents: opts.workflow === "gwrk-define-tests" ? [
          { action: "WRITE_FILE", filePath: "src/setup.test.ts", content: "test('TR-001',()=>expect(1).toBe(2));" },
          { action: "WRITE_FILE", filePath: `specs/${config.featureId}/gap-matrix.md`, content: "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate |\n|---|---|---|---|---|---|\n| TR-001 | Observable required behavior | unit | src/feature.test.ts | yes | T001 |" },
        ] : [] }),
        stderr: "",
        durationS: 1,
        logPath: "mock.log"
      };
    });

    await orchestrator.runLoop();

    expect(agent.dispatchToAgent).toHaveBeenCalledWith(expect.objectContaining({ workflow: "gwrk-specify" }));
    expect(agent.dispatchToAgent).toHaveBeenCalledWith(expect.objectContaining({ workflow: "gwrk-plan" }));
    // plan-to-tasks is deterministic — no agent dispatch
    expect(agent.dispatchToAgent).not.toHaveBeenCalledWith(expect.objectContaining({ workflow: "gwrk-plan-to-tasks" }));
    
    // Verify tasks.json was produced by the deterministic parser
    const tasksPath = path.join(featureDir, ".gwrk", "tasks.json");
    expect(fs.existsSync(tasksPath)).toBe(true);
    
    expect((orchestrator as any).state.stage).toBe(DefineStage.DONE);
  });

  it("should resume from persisted state file", async () => {
    // Create a valid plan.md for the deterministic parser
    const featureDir = path.join(tempDir, "specs", config.featureId);
    fs.mkdirSync(path.join(featureDir, ".gwrk"), { recursive: true });
    fs.writeFileSync(path.join(featureDir, "plan.md"), [
      "# Plan",
      "",
      "### Phase 1: Setup",
      "",
      "**Files (1):**",
      "- `src/setup.ts` (NEW: Create setup)",
      "",
    ].join("\n"));

    const statePath = path.join(tempDir, ".runs", `${config.featureId}_define.state`);
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify({
      stage: DefineStage.PLAN_TO_TASKS,
      featureId: config.featureId,
      startedAt: new Date().toISOString(),
      runId: "resumed-run",
      backend: config.backend
    }));

    const orchestrator = new DefineOrchestrator(config);
    expect((orchestrator as any).state.stage).toBe(DefineStage.PLAN_TO_TASKS);

    await orchestrator.runLoop();
    
    // Should NOT have called specify, plan, or define-tests
    expect(agent.dispatchToAgent).not.toHaveBeenCalledWith(expect.objectContaining({ workflow: "gwrk-specify" }));
    expect(agent.dispatchToAgent).not.toHaveBeenCalledWith(expect.objectContaining({ workflow: "gwrk-plan" }));
    expect(agent.dispatchToAgent).not.toHaveBeenCalledWith(expect.objectContaining({ workflow: "gwrk-define-tests" }));
    
    // plan-to-tasks is deterministic — no dispatchToAgent call
    // But tasks.json should have been produced
    const tasksPath = path.join(featureDir, ".gwrk", "tasks.json");
    expect(fs.existsSync(tasksPath)).toBe(true);
  });

  it("should fail and stop if a stage fails", async () => {
    vi.mocked(agent.dispatchToAgent).mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "Agent Error",
      durationS: 1
    });

    const orchestrator = new DefineOrchestrator(config);
    const exitCode = await orchestrator.runLoop();

    expect(exitCode).toBe(1);
    expect((orchestrator as any).state.stage).toBe(DefineStage.SPECIFY); // Stayed at failed stage
    
    // Verify state was persisted
    const statePath = path.join(tempDir, ".runs", `${config.featureId}_define.state`);
    expect(fs.existsSync(statePath)).toBe(true);
    const savedState = JSON.parse(fs.readFileSync(statePath, "utf-8"));
    expect(savedState.stage).toBe(DefineStage.SPECIFY);
  });
});
