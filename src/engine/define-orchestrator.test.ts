/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * @phase 1
 */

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

describe("FR-005: formats generated test files via ProjectProfile and rejects unformatted or lint-failing output", () => {
  const biomeBin = path.resolve("node_modules/.bin/biome");
  const featureId = "059-fixture";
  let repoDir: string;
  let binDir: string;
  let originalPath: string | undefined;

  function git(...args: string[]): string {
    return execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf-8",
    }).trim();
  }

  function installPnpmShim(mode: "real-biome" | "noop-format" | "fail-format"):
    void {
    const script = [
      "#!/bin/sh",
      'if [ "$1" = "biome" ]; then',
      "  shift",
      mode === "noop-format"
        ? '  if [ "$1" = "format" ]; then exit 0; fi'
        : mode === "fail-format"
          ? '  if [ "$1" = "format" ]; then echo "synthetic format failure" >&2; exit 1; fi'
          : "  :",
      `  exec "${biomeBin}" "$@"`,
      "fi",
      "exit 127",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(binDir, "pnpm"), script, { mode: 0o755 });
  }

  function createOrchestrator(): DefineOrchestrator {
    return new DefineOrchestrator(
      { featureId, backend: "agy", cwd: repoDir },
      {
        stage: DefineStage.DEFINE_TESTS,
        featureId,
        startedAt: new Date().toISOString(),
        runId: "define-tests-gate-fixture",
        backend: "agy",
      },
      new WorkflowRuntime(),
    );
  }

  beforeEach(() => {
    originalPath = process.env.PATH;
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "define-tests-gate-"));
    binDir = path.join(repoDir, ".test-bin");
    fs.mkdirSync(binDir, { recursive: true });
    installPnpmShim("real-biome");
    process.env.PATH = `${binDir}:${originalPath ?? ""}`;

    git("init", "-q");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "commit.gpgsign", "false");

    const workflowDir = path.join(
      repoDir,
      ".gwrk",
      "plugins",
      "workflows",
      "gwrk-define-tests",
    );
    fs.mkdirSync(workflowDir, { recursive: true });
    fs.writeFileSync(
      path.join(workflowDir, "manifest.yaml"),
      [
        "name: gwrk-define-tests",
        "type: workflow",
        "outputSchema:",
        "  type: object",
        "  required: [summary, intents]",
        "  properties:",
        "    summary:",
        "      type: string",
        "    intents:",
        "      type: array",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(workflowDir, "PROMPT.md"), "Test prompt");

    fs.writeFileSync(
      path.join(repoDir, ".gwrkrc.json"),
      JSON.stringify({
        project: {
          name: "fixture-ts",
          type: "pnpm-monorepo",
          stack: { language: "TypeScript", buildSystem: "pnpm" },
          toolchain: {
            primary: "biome",
            formatter: "biome",
            test: "vitest",
            testExtension: ".test.ts",
            sourceExtension: ".ts",
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(repoDir, "biome.json"),
      JSON.stringify({
        formatter: { enabled: true, indentStyle: "space", indentWidth: 2 },
        linter: { enabled: true, rules: { recommended: true } },
      }),
    );
    fs.mkdirSync(path.join(repoDir, "specs", featureId), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "README.md"), "seed\n");
    git("add", "README.md", ".gwrkrc.json", "biome.json");
    git("commit", "-qm", "Seed repo");
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    fs.rmSync(repoDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it("TR-005 / US-003: runs ProjectProfile formatter on generated tests and commits clean formatted output", async () => {
    const unformatted =
      "/** @phase 1 */\nexport const   value='unformatted';\n";
    const matrix = [
      "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
      "|---|---|---|---|---|---|---|",
      "| FR-005 | Format generated tests | unit | src/sample.test.ts | yes | | phase-01 |",
    ].join("\n");

    vi.mocked(agent.dispatchToAgent).mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({
        summary: "Generated unformatted phase 1 test",
        intents: [
          {
            action: "WRITE_FILE",
            filePath: "src/sample.test.ts",
            content: unformatted,
          },
          {
            action: "WRITE_FILE",
            filePath: `specs/${featureId}/gap-matrix.md`,
            content: matrix,
          },
        ],
      }),
      stderr: "",
      durationS: 1,
    });

    const commitsBefore = Number(git("rev-list", "--count", "HEAD"));
    const exitCode = await createOrchestrator().runLoop(undefined, {
      stopAfterOne: true,
    });

    expect(exitCode).toBe(0);
    const written = fs.readFileSync(
      path.join(repoDir, "src/sample.test.ts"),
      "utf-8",
    );
    expect(written).not.toBe(unformatted);
    expect(written).toContain('export const value = "unformatted";');
    expect(Number(git("rev-list", "--count", "HEAD"))).toBe(commitsBefore + 1);
    expect(git("show", "--format=", "--name-only", "HEAD")).toContain(
      "src/sample.test.ts",
    );
  });

  it("TR-005 / US-003: rejects non-formatting lint errors and refuses to commit", async () => {
    const lintBroken = [
      "/** @phase 1 */",
      "export function bad(): number {",
      "  debugger;",
      "  return 1;",
      "}",
      "",
    ].join("\n");
    const matrix = [
      "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
      "|---|---|---|---|---|---|---|",
      "| FR-005 | Reject lint errors | unit | src/lint-fail.test.ts | yes | | phase-01 |",
    ].join("\n");

    vi.mocked(agent.dispatchToAgent).mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({
        summary: "Generated lint-failing test",
        intents: [
          {
            action: "WRITE_FILE",
            filePath: "src/lint-fail.test.ts",
            content: lintBroken,
          },
          {
            action: "WRITE_FILE",
            filePath: `specs/${featureId}/gap-matrix.md`,
            content: matrix,
          },
        ],
      }),
      stderr: "",
      durationS: 1,
    });

    const commitsBefore = Number(git("rev-list", "--count", "HEAD"));
    const exitCode = await createOrchestrator().runLoop(undefined, {
      stopAfterOne: true,
    });

    expect(exitCode).toBe(1);
    expect(Number(git("rev-list", "--count", "HEAD"))).toBe(commitsBefore);
  });

  it("TR-005 / US-003: rejects unformatted files when formatter fails or leaves files unformatted and refuses to commit", async () => {
    const unformatted =
      "/** @phase 1 */\nexport const   stillMessy='bad';\n";
    const matrix = [
      "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
      "|---|---|---|---|---|---|---|",
      "| FR-005 | Reject unformatted tests | unit | src/unformatted.test.ts | yes | | phase-01 |",
    ].join("\n");

    const makeResponse = () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        summary: "Generated unformatted test",
        intents: [
          {
            action: "WRITE_FILE",
            filePath: "src/unformatted.test.ts",
            content: unformatted,
          },
          {
            action: "WRITE_FILE",
            filePath: `specs/${featureId}/gap-matrix.md`,
            content: matrix,
          },
        ],
      }),
      stderr: "",
      durationS: 1,
    });

    const commitsBefore = Number(git("rev-list", "--count", "HEAD"));

    installPnpmShim("noop-format");
    vi.mocked(agent.dispatchToAgent).mockResolvedValueOnce(makeResponse());
    expect(
      await createOrchestrator().runLoop(undefined, { stopAfterOne: true }),
    ).toBe(1);
    expect(Number(git("rev-list", "--count", "HEAD"))).toBe(commitsBefore);

    installPnpmShim("fail-format");
    vi.mocked(agent.dispatchToAgent).mockResolvedValueOnce(makeResponse());
    expect(
      await createOrchestrator().runLoop(undefined, { stopAfterOne: true }),
    ).toBe(1);
    expect(Number(git("rev-list", "--count", "HEAD"))).toBe(commitsBefore);
  });

  it("FR-004 / TR-004 / US-003: rejects Phase > 1 static imports of uncreated modules in stageDefineTests before writing or committing", async () => {
    const futureTest = [
      "/** @phase 2 */",
      'import { describe, expect, it } from "vitest";',
      'import { missingSymbol } from "./not-created-yet.js";',
      'describe.skip("FR-006", () => {',
      '  it("fails statically", () => expect(missingSymbol).toBeDefined());',
      "});",
      "",
    ].join("\n");
    const matrix = [
      "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
      "|---|---|---|---|---|---|---|",
      "| FR-006 | Future phase parser | unit | src/domain/future.test.ts | yes | | phase-02 |",
    ].join("\n");

    vi.mocked(agent.dispatchToAgent).mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({
        summary: "Invalid future-phase static import",
        intents: [
          {
            action: "WRITE_FILE",
            filePath: "src/domain/future.test.ts",
            content: futureTest,
          },
          {
            action: "WRITE_FILE",
            filePath: `specs/${featureId}/gap-matrix.md`,
            content: matrix,
          },
        ],
      }),
      stderr: "",
      durationS: 1,
    });

    const commitsBefore = Number(git("rev-list", "--count", "HEAD"));
    const exitCode = await createOrchestrator().runLoop(undefined, {
      stopAfterOne: true,
    });

    expect(exitCode).toBe(1);
    expect(
      fs.existsSync(path.join(repoDir, "src/domain/future.test.ts")),
    ).toBe(false);
    expect(Number(git("rev-list", "--count", "HEAD"))).toBe(commitsBefore);
  });
});
