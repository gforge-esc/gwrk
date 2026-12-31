/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * @phase 1
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { validateTestGenerationIntents } from "../domain/test-generation.js";
import { DefineOrchestrator } from "../engine/define-orchestrator.js";
import { DefineStage } from "../engine/define-types.js";
import { WorkflowRuntime } from "./workflow-runtime.js";

describe("consumer test generation contract", () => {
  let root: string;
  const feature = "001-consumer";
  const profile = {
    type: "javascript",
    stack: { language: "JavaScript" },
    toolchain: {
      test: "node-test" as const,
      testExtension: ".test.mjs",
      sourceExtension: ".mjs",
    },
  };
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-consumer-tests-"));
    const env = { ...process.env };
    env.GIT_CONFIG_COUNT = undefined;
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, env });
    git("init", "-q");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(root, "seed"), "synthetic");
    git("add", "seed");
    git("commit", "-qm", "Seed");
    const plugin = path.join(root, ".gwrk/plugins/workflows/gwrk-define-tests");
    fs.cpSync(
      new URL("./builtins/workflows/gwrk-define-tests", import.meta.url),
      plugin,
      { recursive: true },
    );
    fs.mkdirSync(path.join(root, "specs", feature), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".gwrkrc.json"),
      JSON.stringify({
        project: {
          name: "synthetic",
          type: "javascript",
          stack: profile.stack,
          toolchain: profile.toolchain,
        },
      }),
    );
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const success = (stdout: string) => ({
    exitCode: 0,
    status: "success" as const,
    stdout,
    stderr: "",
    durationS: 0,
  });
  const options = () =>
    ({
      projectRoot: root,
      profile,
      artifactMode: "intents",
      tolerant: true,
    }) as const;

  it("renders only the consumer harness and one runner-applied artifact contract", async () => {
    const rendered = await new WorkflowRuntime().renderWorkflowPrompt(
      "gwrk-define-tests",
      "Synthetic requirement",
      { projectRoot: root, profile },
    );
    expect(rendered.template).toContain("node --test");
    expect(rendered.template).toContain(".test.mjs");
    expect(rendered.template).not.toMatch(
      /pnpm|vitest|fastify|\.test\.ts|git add|git commit/i,
    );
    expect(rendered.template).toContain(
      "The runner applies WRITE_FILE intents",
    );
  });

  it("rejects prose success even with native artifacts in intent-only mode", async () => {
    fs.writeFileSync(path.join(root, "old.test.mjs"), "old artifact");
    await expect(
      new WorkflowRuntime().executeWorkflow("gwrk-define-tests", "tests", {
        ...options(),
        dispatcher: async () => success("Tests completed successfully"),
      }),
    ).rejects.toThrow(/schema|JSON/i);
  });

  it("does not recover a failed structured result from partial test artifacts", async () => {
    fs.writeFileSync(path.join(root, "partial.test.mjs"), "partial");
    await expect(
      new WorkflowRuntime().executeWorkflow("gwrk-define-tests", "tests", {
        ...options(),
        dispatcher: async () => ({
          ...success("error_max_structured_output_retries"),
          exitCode: 1,
        }),
      }),
    ).rejects.toThrow(/exit code 1/);
  });

  it("rejects an explicit timeout even when the terminal payload claims success", async () => {
    await expect(
      new WorkflowRuntime().executeWorkflow("gwrk-define-tests", "tests", {
        ...options(),
        dispatcher: async () => ({
          ...success(
            JSON.stringify({ summary: "Contradictory success", intents: [] }),
          ),
          timedOut: true,
        }),
      }),
    ).rejects.toThrow(/timeout|timed out/i);
  });

  it("validates a caller's artifact policy before writing any intent", async () => {
    const target = "src/production.mjs";
    await expect(
      new WorkflowRuntime().executeWorkflow("gwrk-define-tests", "tests", {
        ...options(),
        validateIntents: () => {
          throw Error("Only test artifacts permitted");
        },
        dispatcher: async () =>
          success(
            JSON.stringify({
              summary: "Rejected",
              intents: [
                {
                  action: "WRITE_FILE",
                  filePath: target,
                  content: "unapproved",
                },
              ],
            }),
          ),
      }),
    ).rejects.toThrow("Only test artifacts permitted");
    expect(fs.existsSync(path.join(root, target))).toBe(false);
  });

  it("applies a real Node .mjs RED test without installing a framework", async () => {
    const result = await new WorkflowRuntime().executeWorkflow(
      "gwrk-define-tests",
      "tests",
      {
        ...options(),
        dispatcher: async () =>
          success(
            JSON.stringify({
              summary: "Synthetic RED test",
              intents: [
                {
                  action: "WRITE_FILE",
                  filePath: "tests/domain.test.mjs",
                  content:
                    "import test from 'node:test'; import assert from 'node:assert/strict'; test('TR-001 synthetic unmet behavior',()=>assert.equal(1,2));",
                },
                {
                  action: "WRITE_FILE",
                  filePath: `specs/${feature}/gap-matrix.md`,
                  content:
                    "| Requirement | Test |\n| TR-001 | tests/domain.test.mjs |",
                },
              ],
            }),
          ),
      },
    );
    expect(result.intents).toHaveLength(2);
    const run = spawnSync(
      process.execPath,
      ["--test", "tests/domain.test.mjs"],
      { cwd: root, encoding: "utf8" },
    );
    expect(run.status).toBe(1);
    expect(run.stdout).toContain("ERR_ASSERTION");
    expect(fs.existsSync(path.join(root, "package-lock.json"))).toBe(false);
  });

  it("does not declare DEFINE_TESTS complete without required test and matrix artifacts", async () => {
    const runtime = {
      executeWorkflow: async () => ({
        summary: "No deliverables",
        intents: [],
        summaries: [],
      }),
    } as unknown as WorkflowRuntime;
    const orch = new DefineOrchestrator(
      { featureId: feature, backend: "agy", cwd: root },
      {
        stage: DefineStage.DEFINE_TESTS,
        featureId: feature,
        startedAt: new Date().toISOString(),
        runId: "synthetic",
        backend: "agy",
      },
      runtime,
    );
    expect(await orch.runLoop(undefined, { stopAfterOne: true })).toBe(1);
  });

  it.each([
    [{ action: "RUN_COMMAND", command: "echo unsafe" }],
    [
      {
        action: "WRITE_FILE",
        filePath: "src/source.mjs",
        content: "source mutation",
      },
    ],
    [
      {
        action: "WRITE_FILE",
        filePath: "../outside.test.mjs",
        content: "outside",
      },
    ],
    [
      {
        action: "WRITE_FILE",
        filePath: ".git/hooks/unsafe.test.mjs",
        content: "reserved",
      },
    ],
    [
      {
        action: "WRITE_FILE",
        filePath: "tests/alone.test.mjs",
        content: "missing matrix",
      },
    ],
  ])(
    "rejects incomplete or unapproved artifact batches before application",
    (...intents) => {
      expect(() =>
        validateTestGenerationIntents(intents, feature, ".test.mjs"),
      ).toThrow();
    },
  );

  it("commits only specification artifacts and preserves unrelated staged work", async () => {
    const env = { ...process.env };
    env.GIT_CONFIG_COUNT = undefined;
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
    fs.writeFileSync(
      path.join(root, "personal-note.txt"),
      "unrelated synthetic work",
    );
    git("add", "personal-note.txt");
    const runtime = {
      executeWorkflow: async () => {
        fs.writeFileSync(
          path.join(root, "specs", feature, "spec.md"),
          "# Synthetic approved specification",
        );
        return { summary: "Spec written", intents: [], summaries: [] };
      },
    } as unknown as WorkflowRuntime;
    const orch = new DefineOrchestrator(
      { featureId: feature, backend: "agy", cwd: root },
      {
        stage: DefineStage.SPECIFY,
        featureId: feature,
        startedAt: new Date().toISOString(),
        runId: "synthetic",
        backend: "agy",
      },
      runtime,
    );
    expect(await orch.runLoop(undefined, { stopAfterOne: true })).toBe(0);
    expect(git("show", "--format=", "--name-only", "HEAD")).toBe(
      `specs/${feature}/spec.md`,
    );
    expect(git("diff", "--cached", "--name-only")).toBe("personal-note.txt");
  });
});

describe("FR-003: prompt requires phase tags, future-phase skip wrappers, dynamic imports, and consistent gap-matrix phases", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-prompt-contract-"));
    const plugin = path.join(root, ".gwrk/plugins/workflows/gwrk-define-tests");
    fs.cpSync(
      new URL("./builtins/workflows/gwrk-define-tests", import.meta.url),
      plugin,
      { recursive: true },
    );
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("TR-003 / US-003: requires @phase N tags, multi-language future-phase skip wrappers, dynamic imports, and canonical gap-matrix phases", async () => {
    const nodeProfile = {
      type: "javascript",
      stack: { language: "JavaScript" },
      toolchain: {
        test: "node-test" as const,
        testExtension: ".test.mjs",
        sourceExtension: ".mjs",
      },
    };

    const rendered = await new WorkflowRuntime().renderWorkflowPrompt(
      "gwrk-define-tests",
      "Generate tests for feature 059-fixture phase p01",
      { projectRoot: root, profile: nodeProfile },
    );

    expect(rendered.template).toMatch(/@phase\s+N/i);
    expect(rendered.template).toMatch(/describe\.skip|it\.skip/);
    expect(rendered.template).toContain("test.skip");
    expect(rendered.template).toContain("Phase 1 tests run active");
    expect(rendered.template).toContain("<phase_contract>");
    expect(rendered.template).toContain("gwrk ship");
    expect(rendered.template).toContain("@pytest.mark.skip");
    expect(rendered.template).toContain("#[ignore]");
    expect(rendered.template).toContain("t.Skip");
    expect(rendered.template).toContain("await import(");
    expect(rendered.template).toMatch(/FR-###|FR-\d/);
    expect(rendered.template).toMatch(/TR-###|TR-\d/);
    expect(rendered.template).toMatch(/US-###|US-\d/);
    expect(rendered.template).toMatch(/TC-###|TC-\d/);
    expect(rendered.template).toContain("phase-01");
    expect(rendered.template).toContain("phase-02");
    expect(rendered.template).not.toMatch(
      /pnpm|vitest|fastify|\.test\.ts|git add|git commit/i,
    );
  });

  it("TR-003 / US-003: keeps PROMPT.md harness-isolated when rendered for a Python profile", async () => {
    const pythonProfile = {
      type: "python",
      stack: { language: "Python" },
      toolchain: {
        test: "pytest" as const,
        testExtension: ".py",
        sourceExtension: ".py",
      },
    };

    const rendered = await new WorkflowRuntime().renderWorkflowPrompt(
      "gwrk-define-tests",
      "Generate tests for feature 059-fixture phase p01",
      { projectRoot: root, profile: pythonProfile },
    );

    expect(rendered.template).toContain("pytest");
    expect(rendered.template).toMatch(/@phase\s+N/i);
    expect(rendered.template).toContain("@pytest.mark.skip");
    expect(rendered.template).toContain("await import(");
    expect(rendered.template).not.toMatch(
      /pnpm|vitest|fastify|\.test\.ts|git add|git commit/i,
    );
  });
});
