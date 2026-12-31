/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * @phase 5
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { runWithOutputScope } from "../adapters/cli/output-scope.js";
import { validateTestGenerationIntents } from "../domain/test-generation.js";
import {
  WorkflowRuntime,
  extractJsonFromOutput,
} from "../plugins/workflow-runtime.js";
import * as agent from "../utils/agent.js";
import { ExecutionManifestSchema, loadManifests } from "../utils/manifest.js";
import { TaskStateSchema, loadTaskState, saveTaskState } from "../utils/state.js";
import { DefineOrchestrator } from "./define-orchestrator.js";
import { DefineStage } from "./define-types.js";
import { ShipOrchestrator } from "./ship-orchestrator.js";
import { ShipStage } from "./ship-types.js";
import { activatePhaseTests } from "./test-activator.js";

vi.mock("../utils/agent.js", async () => {
  const actual = await vi.importActual<typeof import("../utils/agent.js")>(
    "../utils/agent.js",
  );
  return {
    ...actual,
    dispatchToAgent: vi.fn(),
  };
});

const WorkflowIntentSchema = z.object({
  action: z.literal("WRITE_FILE"),
  filePath: z.string().min(1),
  content: z.string().min(1),
});

const WorkflowOutputSchema = z.object({
  summary: z.string().min(1),
  intents: z.array(WorkflowIntentSchema).min(2),
});

const ShipResultContractSchema = z.object({
  prNumber: z.number().int().positive().optional(),
  prUrl: z.string().optional(),
  stage: z.nativeEnum(ShipStage),
  gateResult: z.enum(["PASS", "FAIL"]).optional(),
  reviewVerdict: z.enum(["GO", "NO-GO"]).optional(),
  ciStatus: z.enum(["passed", "skipped", "failed"]).optional(),
});

// Build the skip wrapper token dynamically so phase activation regex passes on
// this test file never mutate embedded test fixture strings.
const DESCRIBE_SKIP = ["describe", "skip"].join(".");

describe("FR-013: offline closed-loop pipeline handoff contract (TR-011)", () => {
  const featureId = "059-handoff";
  const branchName = "feat/059-handoff";
  const biomeBin = path.resolve("node_modules/.bin/biome");
  const vitestBin = path.resolve("node_modules/.bin/vitest");
  const repoNodeModules = path.resolve("node_modules");

  let workspaceDir: string;
  let originDir: string;
  let repoDir: string;
  let binDir: string;
  let pushLogPath: string;
  let ghLogPath: string;
  let originalPath: string | undefined;

  function git(args: string[], cwd = repoDir): string {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf-8",
      env: {
        ...process.env,
        GIT_EDITOR: "true",
        EDITOR: "true",
      },
    }).trim();
  }

  function installShims(): void {
    const pnpmShim = [
      "#!/bin/sh",
      'if [ "$1" = "biome" ]; then',
      "  shift",
      `  exec "${biomeBin}" "$@"`,
      "fi",
      'if [ "$1" = "vitest" ]; then',
      "  shift",
      `  exec "${vitestBin}" "$@"`,
      "fi",
      'if [ "$1" = "exec" ]; then',
      "  shift",
      '  if [ "$1" = "biome" ]; then',
      "    shift",
      `    exec "${biomeBin}" "$@"`,
      "  fi",
      '  if [ "$1" = "vitest" ]; then',
      "    shift",
      `    exec "${vitestBin}" "$@"`,
      "  fi",
      '  exec "$@"',
      "fi",
      "exit 127",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(binDir, "pnpm"), pnpmShim, { mode: 0o755 });

    const ghShim = [
      "#!/bin/sh",
      `echo "$*" >> "${ghLogPath}"`,
      'if [ "$1" = "pr" ] && [ "$2" = "list" ]; then',
      "  exit 0",
      "fi",
      'if [ "$1" = "pr" ] && [ "$2" = "create" ]; then',
      '  echo "https://github.com/fixture/repo/pull/42"',
      "  exit 0",
      "fi",
      'if [ "$1" = "pr" ] && [ "$2" = "view" ]; then',
      '  case "$*" in',
      '    *"--json url"*) echo "https://github.com/fixture/repo/pull/42" ;;',
      '    *"--json body"*) echo "" ;;',
      "  esac",
      "  exit 0",
      "fi",
      'if [ "$1" = "pr" ] && [ "$2" = "edit" ]; then',
      "  exit 0",
      "fi",
      'if [ "$1" = "pr" ] && [ "$2" = "checks" ]; then',
      "  exit 0",
      "fi",
      "exit 0",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(binDir, "gh"), ghShim, { mode: 0o755 });
  }

  function installOriginPushHook(): void {
    const hookPath = path.join(originDir, "hooks", "post-receive");
    const hook = [
      "#!/bin/sh",
      `echo "PUSH" >> "${pushLogPath}"`,
      "while read oldrev newrev refname; do",
      `  echo "$oldrev $newrev $refname" >> "${pushLogPath}"`,
      "done",
      "",
    ].join("\n");
    fs.writeFileSync(hookPath, hook, { mode: 0o755 });
  }

  function createDefineOrchestrator(stage: DefineStage): DefineOrchestrator {
    return new DefineOrchestrator(
      { featureId, backend: "agy", cwd: repoDir },
      {
        stage,
        featureId,
        startedAt: new Date().toISOString(),
        runId: `handoff-${stage.toLowerCase()}`,
        backend: "agy",
      },
      new WorkflowRuntime(),
    );
  }

  beforeEach(() => {
    originalPath = process.env.PATH;
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-handoff-"));
    originDir = path.join(workspaceDir, "origin.git");
    repoDir = path.join(workspaceDir, "repo");
    binDir = path.join(workspaceDir, "bin");
    pushLogPath = path.join(workspaceDir, "origin-pushes.log");
    ghLogPath = path.join(workspaceDir, "gh-calls.log");

    fs.mkdirSync(originDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(pushLogPath, "", "utf-8");
    fs.writeFileSync(ghLogPath, "", "utf-8");

    installShims();
    process.env.PATH = `${binDir}:${originalPath ?? ""}`;

    git(["init", "--bare", "-q"], originDir);
    installOriginPushHook();

    git(["init", "-q", "-b", "develop"]);
    git(["config", "user.name", "Fixture"]);
    git(["config", "user.email", "fixture@example.invalid"]);
    git(["config", "commit.gpgsign", "false"]);
    git(["remote", "add", "origin", "https://github.com/fixture/repo.git"]);
    git([
      "config",
      `url.${originDir}.insteadOf`,
      "https://github.com/fixture/repo.git",
    ]);

    fs.writeFileSync(path.join(repoDir, ".gitignore"), "node_modules/\n.runs/\n");
    fs.symlinkSync(
      repoNodeModules,
      path.join(repoDir, "node_modules"),
      "dir",
    );
    fs.writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify(
        {
          name: "handoff-fixture",
          type: "module",
          private: true,
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(repoDir, "vitest.config.mjs"),
      [
        "export default {",
        "  test: {",
        '    include: ["src/**/*.test.ts"],',
        "    maxWorkers: 1,",
        "    minWorkers: 1,",
        "  },",
        "};",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repoDir, "biome.json"),
      JSON.stringify({
        formatter: { enabled: true, indentStyle: "space", indentWidth: 2 },
        linter: { enabled: true, rules: { recommended: true } },
      }),
    );
    fs.writeFileSync(
      path.join(repoDir, ".gwrkrc.json"),
      JSON.stringify({
        project: {
          name: "handoff-fixture",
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
    fs.writeFileSync(path.join(workflowDir, "PROMPT.md"), "Offline handoff prompt");

    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "src", "baseline.ts"),
      "export function computeBaseline(value: string): string {\n  return `baseline:${value}`;\n}\n",
    );

    const featureDir = path.join(repoDir, "specs", featureId);
    fs.mkdirSync(featureDir, { recursive: true });
    fs.writeFileSync(
      path.join(featureDir, "spec.md"),
      "# Feature 059 Offline Handoff Fixture\n\nComplete specification covering FR-001, FR-002, and FR-003.\n".repeat(
        3,
      ),
    );
    fs.writeFileSync(
      path.join(featureDir, "plan.md"),
      [
        "# Plan",
        "",
        "### Phase 1: Baseline Handoff",
        "",
        "#### Files",
        "- `src/core/phase1-worker.ts` (NEW: Implement FR-001 baseline handoff worker)",
        "",
        "### Phase 2: Deferred Handoff",
        "",
        "#### Files",
        "- `src/core/phase2-worker.ts` (NEW: Implement FR-002 deferred handoff worker)",
        "",
        "### Phase 3: Polyglot Portal Check",
        "",
        "#### Files",
        "- `src/core/phase3-portal.ts` (NEW: Implement FR-003 polyglot portal link integrity)",
        "",
      ].join("\n"),
    );

    git(["add", "-A"]);
    git(["commit", "-qm", "Seed offline handoff fixture"]);
    git(["push", "-u", "origin", "develop"]);
    git(["checkout", "-q", "-b", branchName]);
    fs.writeFileSync(pushLogPath, "", "utf-8");
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it(
    "TR-011 / US-008: completes direct JSON extraction, define tests formatting, define tasks gate mapping and testTargets sync, baseline pass, ACTIVATE_TESTS RED liveness, and single-push PR_CI offline",
    async () => {
      const fence = "`".repeat(3);
      const openBrace = String.fromCharCode(123);
      const embeddedFixtureNote = `${fence}ts\nconst broken = ${openBrace};\n${fence}`;

      const phase1Unformatted = [
        "/** @phase 1 */",
        'import { describe, expect, it } from "vitest";',
        'import { computeBaseline } from "./baseline.js";',
        "",
        `const   embeddedNote=${JSON.stringify(embeddedFixtureNote)};`,
        'describe("FR-001: baseline handoff", () => {',
        '  it("computes baseline value", () => {',
        '    expect(embeddedNote).toContain("broken");',
        '    expect(computeBaseline("ok")).toBe("baseline:ok");',
        "  });",
        "});",
        "",
      ].join("\n");

      const phase2Skipped = [
        "/** @phase 2 */",
        'import { describe, expect, it } from "vitest";',
        "",
        `${DESCRIBE_SKIP}("FR-002: deferred phase 2 handoff", () => {`,
        '  it("computes phase 2 value via dynamic import", async () => {',
        '    const mod = await import("./feature-v2.js");',
        '    expect(mod.computeV2("alpha")).toBe("v2:alpha");',
        "  });",
        "});",
        "",
      ].join("\n");

      const phase3Python = [
        "# @phase 3",
        "import pytest",
        "",
        '@pytest.mark.skip(reason="phase 3")',
        "def test_link_integrity():",
        "    assert True",
        "",
      ].join("\n");

      const gapMatrix = [
        "# Gap Matrix",
        "",
        "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
        "|---|---|---|---|---|---|---|",
        "| FR-001 | Baseline handoff check | unit | src/baseline.test.ts | yes | | phase-01 |",
        "| FR-002 | Deferred phase 2 handoff check | unit | src/feature-v2.test.ts | yes | | phase-02 |",
        "| FR-003 | Polyglot portal link integrity check | integration | tests/portal/test_link_integrity.py | yes | | phase-03 |",
        "| TR-012 | Structural placeholder row | structural | — | no | | phase-03 |",
        "",
      ].join("\n");

      const rawStdout = JSON.stringify({
        type: "handoff-direct",
        summary: `Generated closed-loop handoff tests with fence ${embeddedFixtureNote}`,
        intents: [
          {
            action: "WRITE_FILE",
            filePath: "src/baseline.test.ts",
            content: phase1Unformatted,
          },
          {
            action: "WRITE_FILE",
            filePath: "src/feature-v2.test.ts",
            content: phase2Skipped,
          },
          {
            action: "WRITE_FILE",
            filePath: "tests/portal/test_link_integrity.py",
            content: phase3Python,
          },
          {
            action: "WRITE_FILE",
            filePath: `specs/${featureId}/gap-matrix.md`,
            content: gapMatrix,
          },
        ],
      });

      // 1. Direct Step 0b JSON extraction with embedded fences and unbalanced braces (FR-001)
      const extracted = WorkflowOutputSchema.parse(
        extractJsonFromOutput(rawStdout),
      );
      expect(extracted.intents).toHaveLength(4);

      // 2. Pure domain validation accepts polyglot test + phase tags + skip + dynamic imports (FR-002, FR-004)
      const validatedTargets = validateTestGenerationIntents(
        extracted.intents,
        featureId,
        ".test.ts",
        {
          existingFiles: new Set(["src/baseline.ts"]),
          requirePhaseContracts: true,
        },
      );
      expect(validatedTargets).toEqual(
        expect.arrayContaining([
          "src/baseline.test.ts",
          "src/feature-v2.test.ts",
          "tests/portal/test_link_integrity.py",
          `specs/${featureId}/gap-matrix.md`,
        ]),
      );

      // 3. stageDefineTests applies intents, formats via ProjectProfile, checks lint, and commits (FR-005)
      vi.mocked(agent.dispatchToAgent).mockResolvedValueOnce({
        exitCode: 0,
        stdout: rawStdout,
        stderr: "",
        durationS: 1,
      });
      const defineTestsExit = await createDefineOrchestrator(
        DefineStage.DEFINE_TESTS,
      ).runLoop(undefined, { stopAfterOne: true });
      expect(defineTestsExit).toBe(0);

      const formattedPhase1 = fs.readFileSync(
        path.join(repoDir, "src", "baseline.test.ts"),
        "utf-8",
      );
      expect(formattedPhase1).not.toBe(phase1Unformatted);
      expect(formattedPhase1).toContain("const embeddedNote = ");
      expect(
        fs.existsSync(
          path.join(repoDir, "tests", "portal", "test_link_integrity.py"),
        ),
      ).toBe(true);

      // 4. stagePlanToTasks maps gates by phase + requirement ID, syncs testTargets, and prints separate counts (FR-006..008)
      const tasksStdout: string[] = [];
      const tasksStderr: string[] = [];
      const defineTasksExit = await runWithOutputScope(
        {
          agentMode: false,
          stdout: (chunk) => tasksStdout.push(chunk),
          stderr: (chunk) => tasksStderr.push(chunk),
        },
        () =>
          createDefineOrchestrator(DefineStage.PLAN_TO_TASKS).runLoop(
            undefined,
            { stopAfterOne: true },
          ),
      );
      expect(defineTasksExit, tasksStderr.join("")).toBe(0);

      const tasksOutput = tasksStdout.join("");
      expect(tasksOutput).toMatch(/\b3\s+generated\b/i);
      expect(tasksOutput).toMatch(/\b0\s+inline\b/i);
      expect(tasksOutput).toMatch(/\b0\s+preserved\b/i);
      expect(tasksOutput).toMatch(/\b0\s+unmapped\b/i);

      const featureDir = path.join(repoDir, "specs", featureId);
      const taskState = TaskStateSchema.parse(loadTaskState(featureDir));
      const phase1 = taskState.phases.find((p) => p.id === "phase-01");
      const phase2 = taskState.phases.find((p) => p.id === "phase-02");
      const phase3 = taskState.phases.find((p) => p.id === "phase-03");

      expect(phase1?.testTargets).toEqual(["src/baseline.test.ts"]);
      expect(phase2?.testTargets).toEqual(["src/feature-v2.test.ts"]);
      expect(phase3?.testTargets).toEqual([
        "tests/portal/test_link_integrity.py",
      ]);

      const gate1Path = path.join(featureDir, "gates", "T001-gate.sh");
      const gate2Path = path.join(featureDir, "gates", "T002-gate.sh");
      const gate3Path = path.join(featureDir, "gates", "T003-gate.sh");
      expect(fs.existsSync(gate1Path)).toBe(true);
      expect(fs.existsSync(gate2Path)).toBe(true);
      expect(fs.existsSync(gate3Path)).toBe(true);
      expect(fs.readFileSync(gate1Path, "utf-8")).toContain(
        "src/baseline.test.ts",
      );
      expect(fs.readFileSync(gate2Path, "utf-8")).toContain(
        "src/feature-v2.test.ts",
      );
      expect(fs.readFileSync(gate3Path, "utf-8")).toContain(
        "tests/portal/test_link_integrity.py",
      );

      // 5. Baseline suite stays green before Phase 2 activation
      const baselineOut = execFileSync(vitestBin, ["run"], {
        cwd: repoDir,
        encoding: "utf-8",
      });
      expect(baselineOut).toContain("baseline.test.ts");

      // 6. ACTIVATE_TESTS un-skips Phase 2 test and proves RED liveness before implementation
      const shipOrch = new ShipOrchestrator({
        featureId,
        phaseId: "phase-02",
        backend: "agy",
        selectedModel: "claude-sonnet-4-6",
        maxIterations: 2,
        ciTimeout: 30,
        cwd: repoDir,
        trunkBranch: "develop",
      });
      (shipOrch as unknown as { sleep: () => Promise<void> }).sleep = vi
        .fn()
        .mockResolvedValue(undefined);

      const activateStdout: string[] = [];
      const activateResult = await runWithOutputScope(
        {
          agentMode: false,
          stdout: (chunk) => activateStdout.push(chunk),
          stderr: () => {},
        },
        () =>
          (
            shipOrch as unknown as {
              stageActivateTests: () => Promise<{
                success: boolean;
                exitCode: number;
                error?: string;
              }>;
            }
          ).stageActivateTests(),
      );
      expect(activateResult.success, activateResult.error).toBe(true);
      expect(activateResult.exitCode).toBe(0);
      expect(activateStdout.join("")).toContain("activated 1 test file(s)");
      expect(activateStdout.join("")).toContain(
        "RED: 1 failing test(s) before implementation",
      );

      const activatedPhase2 = fs.readFileSync(
        path.join(repoDir, "src", "feature-v2.test.ts"),
        "utf-8",
      );
      expect(activatedPhase2).not.toContain(`${DESCRIBE_SKIP}(`);
      expect(activatedPhase2).toContain('describe("FR-002:');

      // 7. Implement Phase 2 module, verify GREEN and executable gate, and complete Phase 2 task
      fs.writeFileSync(
        path.join(repoDir, "src", "feature-v2.ts"),
        "export function computeV2(input: string): string {\n  return `v2:${input}`;\n}\n",
      );
      const greenOut = execFileSync(
        vitestBin,
        ["run", "src/feature-v2.test.ts"],
        {
          cwd: repoDir,
          encoding: "utf-8",
        },
      );
      expect(greenOut).toContain("feature-v2.test.ts");
      execFileSync("bash", [gate2Path], { cwd: repoDir, encoding: "utf-8" });

      if (phase2) {
        for (const task of phase2.tasks) {
          task.status = "completed";
        }
        saveTaskState(featureDir, taskState);
      }
      git(["add", "src/feature-v2.ts", `specs/${featureId}/.gwrk/tasks.json`]);
      git(["commit", "-qm", "feat(059-handoff): implement phase 2"]);

      // 8. PR_CI commits execution manifest pre-CI and pushes exactly once to bare origin (FR-009, FR-010)
      fs.writeFileSync(pushLogPath, "", "utf-8");
      fs.writeFileSync(ghLogPath, "", "utf-8");
      const internalState = (
        shipOrch as unknown as { state: Record<string, unknown> }
      ).state;
      internalState.stage = ShipStage.PR_CI;
      internalState.branchName = branchName;
      internalState.iteration = 1;
      internalState.gateResult = "PASS";
      internalState.reviewVerdict = "GO";

      const prCiResult = await (
        shipOrch as unknown as {
          stagePrCi: () => Promise<{
            success: boolean;
            exitCode: number;
            error?: string;
            nextStage?: ShipStage;
          }>;
        }
      ).stagePrCi();
      expect(prCiResult.success, prCiResult.error).toBe(true);
      expect(prCiResult.exitCode).toBe(0);
      expect(prCiResult.nextStage).toBe(ShipStage.DONE);

      const parsedShipResult = ShipResultContractSchema.parse(
        shipOrch.getResult(),
      );
      expect(parsedShipResult.prNumber).toBe(42);
      expect(parsedShipResult.gateResult).toBe("PASS");
      expect(parsedShipResult.reviewVerdict).toBe("GO");
      expect(parsedShipResult.ciStatus).toBe("passed");

      // Bare origin hook proves exactly one push reached origin
      const pushLines = fs
        .readFileSync(pushLogPath, "utf-8")
        .trim()
        .split("\n")
        .filter(Boolean);
      expect(pushLines.filter((line) => line === "PUSH")).toHaveLength(1);
      expect(
        pushLines.some((line) => line.includes(`refs/heads/${branchName}`)),
      ).toBe(true);

      // Pushed commit on origin carries the ExecutionManifest with verdicts and zero post-CI evidence commits
      const originTree = git(
        [
          `--git-dir=${originDir}`,
          "ls-tree",
          "-r",
          "--name-only",
          `refs/heads/${branchName}`,
        ],
        workspaceDir,
      ).split("\n");
      const manifestRelPath = originTree.find(
        (entry) =>
          entry.startsWith(`specs/${featureId}/.gwrk/runs/`) &&
          entry.endsWith(".json"),
      );
      expect(manifestRelPath).toBeDefined();

      const pushedManifestRaw = git(
        [
          `--git-dir=${originDir}`,
          "show",
          `refs/heads/${branchName}:${manifestRelPath}`,
        ],
        workspaceDir,
      );
      const pushedManifest = ExecutionManifestSchema.parse(
        JSON.parse(pushedManifestRaw),
      );
      expect(pushedManifest.feature).toBe(featureId);
      expect(pushedManifest.phase).toBe("phase-02");
      expect(pushedManifest.gateResult).toBe("PASS");
      expect(pushedManifest.reviewVerdict).toBe("GO");
      expect(pushedManifest.exitCode).toBe(0);

      expect(loadManifests(featureDir)).toHaveLength(1);

      const originCommitMessages = git(
        [
          `--git-dir=${originDir}`,
          "log",
          "--format=%s",
          `refs/heads/${branchName}`,
        ],
        workspaceDir,
      );
      expect(originCommitMessages).not.toMatch(/record ship evidence/i);
    },
    30_000,
  );

  it(
    "TR-011 / US-008: fails closed in stageDefineTests on missing phase tags, static future-phase imports, or lint errors without committing",
    async () => {
      const commitsBefore = Number(git(["rev-list", "--count", "HEAD"]));
      const matrix = [
        "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
        "|---|---|---|---|---|---|---|",
        "| FR-002 | Future module contract | unit | src/future-bad.test.ts | yes | | phase-02 |",
      ].join("\n");

      // Missing @phase 2 tag
      vi.mocked(agent.dispatchToAgent).mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          summary: "Missing phase tag",
          intents: [
            {
              action: "WRITE_FILE",
              filePath: "src/future-bad.test.ts",
              content: [
                'import { describe, expect, it } from "vitest";',
                `${DESCRIBE_SKIP}("FR-002", () => {`,
                '  it("checks", () => expect(1).toBe(1));',
                "});",
                "",
              ].join("\n"),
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
      const missingTagStderr: string[] = [];
      expect(
        await runWithOutputScope(
          {
            agentMode: false,
            stdout: () => {},
            stderr: (chunk) => missingTagStderr.push(chunk),
          },
          () =>
            createDefineOrchestrator(DefineStage.DEFINE_TESTS).runLoop(
              undefined,
              { stopAfterOne: true },
            ),
        ),
      ).toBe(1);
      expect(missingTagStderr.join("")).toContain("@phase 2");
      expect(Number(git(["rev-list", "--count", "HEAD"]))).toBe(commitsBefore);

      // Static import of uncreated Phase 2 module
      vi.mocked(agent.dispatchToAgent).mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          summary: "Static future import",
          intents: [
            {
              action: "WRITE_FILE",
              filePath: "src/future-bad.test.ts",
              content: [
                "/** @phase 2 */",
                'import { describe, expect, it } from "vitest";',
                'import { missingFn } from "./not-created-yet.js";',
                `${DESCRIBE_SKIP}("FR-002", () => {`,
                '  it("checks", () => expect(missingFn).toBeDefined());',
                "});",
                "",
              ].join("\n"),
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
      const staticImportStderr: string[] = [];
      expect(
        await runWithOutputScope(
          {
            agentMode: false,
            stdout: () => {},
            stderr: (chunk) => staticImportStderr.push(chunk),
          },
          () =>
            createDefineOrchestrator(DefineStage.DEFINE_TESTS).runLoop(
              undefined,
              { stopAfterOne: true },
            ),
        ),
      ).toBe(1);
      expect(staticImportStderr.join("")).toContain("./not-created-yet.js");
      expect(staticImportStderr.join("")).toContain("await import");
      expect(Number(git(["rev-list", "--count", "HEAD"]))).toBe(commitsBefore);

      // Non-formatting lint failure
      const lintMatrix = [
        "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
        "|---|---|---|---|---|---|---|",
        "| FR-001 | Lint check | unit | src/lint-broken.test.ts | yes | | phase-01 |",
      ].join("\n");
      vi.mocked(agent.dispatchToAgent).mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          summary: "Lint error in generated test",
          intents: [
            {
              action: "WRITE_FILE",
              filePath: "src/lint-broken.test.ts",
              content: [
                "/** @phase 1 */",
                "export function broken(): number {",
                "  debugger;",
                "  return 1;",
                "}",
                "",
              ].join("\n"),
            },
            {
              action: "WRITE_FILE",
              filePath: `specs/${featureId}/gap-matrix.md`,
              content: lintMatrix,
            },
          ],
        }),
        stderr: "",
        durationS: 1,
      });
      const lintStderr: string[] = [];
      expect(
        await runWithOutputScope(
          {
            agentMode: false,
            stdout: () => {},
            stderr: (chunk) => lintStderr.push(chunk),
          },
          () =>
            createDefineOrchestrator(DefineStage.DEFINE_TESTS).runLoop(
              undefined,
              { stopAfterOne: true },
            ),
        ),
      ).toBe(1);
      expect(lintStderr.join("")).toContain("noDebugger");
      expect(Number(git(["rev-list", "--count", "HEAD"]))).toBe(commitsBefore);
    },
    20_000,
  );

  it("TR-011 / US-008: fails loudly in stagePlanToTasks when a behavioral gap-matrix row cannot map to any task", async () => {
    const featureDir = path.join(repoDir, "specs", featureId);
    fs.writeFileSync(
      path.join(featureDir, "plan.md"),
      [
        "# Plan",
        "",
        "### Phase 1: Multi-Task Phase",
        "",
        "#### Files",
        "- `src/alpha.ts` (NEW: Implement FR-001 alpha)",
        "- `src/beta.ts` (NEW: Implement FR-002 beta)",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(featureDir, "gap-matrix.md"),
      [
        "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
        "|---|---|---|---|---|---|---|",
        "| FR-001 | Alpha behavior | unit | src/alpha.test.ts | yes | | phase-01 |",
        "| FR-099 | Orphan unmapped behavior | unit | src/orphan-handoff.test.ts | yes | | phase-01 |",
      ].join("\n"),
    );

    const stderrChunks: string[] = [];
    const exitCode = await runWithOutputScope(
      {
        agentMode: false,
        stdout: () => {},
        stderr: (chunk) => stderrChunks.push(chunk),
      },
      () =>
        createDefineOrchestrator(DefineStage.PLAN_TO_TASKS).runLoop(undefined, {
          stopAfterOne: true,
        }),
    );

    expect(exitCode).toBe(1);
    const stderr = stderrChunks.join("");
    expect(stderr).toContain("FR-099");
    expect(stderr).toContain("src/orphan-handoff.test.ts");
  });

  it("TR-011 / US-008: fails PR_CI cleanly when bare origin rejects push and leaves zero post-CI evidence commits", async () => {
    const featureDir = path.join(repoDir, "specs", featureId);
    fs.mkdirSync(path.join(featureDir, ".gwrk"), { recursive: true });
    saveTaskState(featureDir, {
      featureId,
      createdAt: "2026-12-30T00:00:00.000Z",
      phases: [
        {
          id: "phase-02",
          title: "Deferred Handoff",
          tasks: [
            {
              id: "T002",
              title: "Implement FR-002",
              description: "Deferred handoff",
              status: "completed",
              gateScript: "gates/T002-gate.sh",
            },
          ],
        },
      ],
    });
    git(["add", `specs/${featureId}/.gwrk/tasks.json`]);
    git(["commit", "-qm", "seed tasks for push failure check"]);

    // Reject pushes at bare origin via pre-receive hook
    fs.writeFileSync(
      path.join(originDir, "hooks", "pre-receive"),
      '#!/bin/sh\necho "remote rejected push" >&2\nexit 1\n',
      { mode: 0o755 },
    );
    fs.writeFileSync(pushLogPath, "", "utf-8");

    const shipOrch = new ShipOrchestrator({
      featureId,
      phaseId: "phase-02",
      backend: "agy",
      selectedModel: "claude-sonnet-4-6",
      maxIterations: 2,
      ciTimeout: 30,
      cwd: repoDir,
      trunkBranch: "develop",
    });
    const internalState = (
      shipOrch as unknown as { state: Record<string, unknown> }
    ).state;
    internalState.stage = ShipStage.PR_CI;
    internalState.branchName = branchName;
    internalState.iteration = 1;
    internalState.gateResult = "PASS";
    internalState.reviewVerdict = "GO";

    const prCiResult = await (
      shipOrch as unknown as {
        stagePrCi: () => Promise<{
          success: boolean;
          exitCode: number;
          error?: string;
        }>;
      }
    ).stagePrCi();

    expect(prCiResult.success).toBe(false);
    expect(prCiResult.exitCode).toBe(1);
    expect(fs.readFileSync(pushLogPath, "utf-8").trim()).toBe("");
    expect(git(["log", "--format=%s"])).not.toMatch(/record ship evidence/i);
  });

  it("Issue #363 E2E: rejects unlisted unskipped Phase 55 file, repairs into 3 declared plan files, syncs tasks.json, and activates tests", async () => {
    const p55FeatureId = "002-core-domain";
    const p55FeatureDir = path.join(repoDir, "specs", p55FeatureId);
    fs.mkdirSync(p55FeatureDir, { recursive: true });

    const readingsDir = path.join(repoDir, "packages/core/src/readings");
    fs.mkdirSync(readingsDir, { recursive: true });
    const declaredFiles = [
      "packages/core/src/readings/weekly-multiplier.test.ts",
      "packages/core/src/readings/range.test.ts",
      "packages/core/src/readings/team-week.test.ts",
    ];
    for (const file of declaredFiles) {
      fs.writeFileSync(
        path.join(repoDir, file),
        [
          "/** @phase 12 */",
          'import { describe, expect, it } from "vitest";',
          'describe("existing baseline", () => {',
          '  it("stays green", () => {',
          "    expect(1).toBe(1);",
          "  });",
          "});",
          "",
        ].join("\n"),
      );
    }

    fs.writeFileSync(
      path.join(p55FeatureDir, "spec.md"),
      "# Core Domain\n\nFR-055: Role rates adjust weekly multipliers, ranges, and team week totals.\n",
    );
    fs.writeFileSync(
      path.join(p55FeatureDir, "plan.md"),
      [
        "# Plan",
        "",
        "### Phase 55: Role Rates",
        "",
        "#### Files",
        "- `packages/core/src/readings/role-rates.ts` (MODIFY: apply role rates for FR-055)",
        "",
        "#### Done When",
        "```bash",
        `pnpm vitest run ${declaredFiles.join(" ")}`,
        "```",
        "",
      ].join("\n"),
    );

    const unlistedFile = "packages/core/src/readings/role-rates.test.ts";
    const badMatrix = [
      "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
      "|---|---|---|---|---|---|---|",
      `| FR-055 | Role rates | unit | ${unlistedFile} | yes | | phase-55 |`,
    ].join("\n");
    const goodMatrix = [
      "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
      "|---|---|---|---|---|---|---|",
      ...declaredFiles.map(
        (file) =>
          `| FR-055 | Role rates in ${path.basename(file)} | unit | ${file} | yes | | phase-55 |`,
      ),
    ].join("\n");

    vi.mocked(agent.dispatchToAgent)
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          summary: "Attempt 1 wrote unlisted file without skip wrapper",
          intents: [
            {
              action: "WRITE_FILE",
              filePath: unlistedFile,
              content:
                '/** @phase 55 */\nimport { expect, it } from "vitest";\nit("FR-055", () => expect(1).toBe(2));\n',
            },
            {
              action: "WRITE_FILE",
              filePath: `specs/${p55FeatureId}/gap-matrix.md`,
              content: badMatrix,
            },
          ],
        }),
        stderr: "",
        durationS: 1,
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          summary: "Attempt 2 updated all 3 declared files with skip wrappers",
          intents: [
            ...declaredFiles.map((file) => ({
              action: "WRITE_FILE",
              filePath: file,
              content: [
                "/** @phase 12 */",
                'import { describe, expect, it } from "vitest";',
                'describe("existing baseline", () => {',
                '  it("stays green", () => {',
                "    expect(1).toBe(1);",
                "  });",
                "});",
                "/** @phase 55 */",
                `${DESCRIBE_SKIP}("FR-055", () => {`,
                '  it("applies role rate", () => {',
                "    expect(1).toBe(2);",
                "  });",
                "});",
                "",
              ].join("\n"),
            })),
            {
              action: "WRITE_FILE",
              filePath: `specs/${p55FeatureId}/gap-matrix.md`,
              content: goodMatrix,
            },
          ],
        }),
        stderr: "",
        durationS: 1,
      });

    const defineTestsExit = await new DefineOrchestrator(
      {
        featureId: p55FeatureId,
        backend: "agy",
        cwd: repoDir,
        targetPhase: 55,
      },
      {
        stage: DefineStage.DEFINE_TESTS,
        featureId: p55FeatureId,
        startedAt: new Date().toISOString(),
        runId: "issue-363-define-tests",
        backend: "agy",
      },
      new WorkflowRuntime(),
    ).runLoop(undefined, { stopAfterOne: true });

    expect(defineTestsExit).toBe(0);
    expect(agent.dispatchToAgent).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(path.join(repoDir, unlistedFile))).toBe(false);

    const retryStdin = vi.mocked(agent.dispatchToAgent).mock.calls[1][0].stdin;
    expect(retryStdin).toContain("<validation_repair>");
    expect(retryStdin).toContain("not listed in plan.md");
    expect(retryStdin).toContain("skip wrapper");
    for (const file of declaredFiles) {
      expect(retryStdin).toContain(file);
    }

    const defineTasksExit = await new DefineOrchestrator(
      { featureId: p55FeatureId, backend: "agy", cwd: repoDir },
      {
        stage: DefineStage.PLAN_TO_TASKS,
        featureId: p55FeatureId,
        startedAt: new Date().toISOString(),
        runId: "issue-363-plan-to-tasks",
        backend: "agy",
      },
      new WorkflowRuntime(),
    ).runLoop(undefined, { stopAfterOne: true });

    expect(defineTasksExit).toBe(0);
    const taskState = TaskStateSchema.parse(loadTaskState(p55FeatureDir));
    const phase55 = taskState.phases.find((p) => p.id === "phase-55");
    expect(phase55).toBeDefined();
    expect(phase55?.testTargets).toEqual(declaredFiles);

    const activated = activatePhaseTests(repoDir, "phase-55", declaredFiles);
    expect(activated.activated).toBe(3);
    for (const file of declaredFiles) {
      const text = fs.readFileSync(path.join(repoDir, file), "utf-8");
      expect(text).not.toContain(`${DESCRIBE_SKIP}(`);
      expect(text).toContain('describe("FR-055"');
    }
  });
});
