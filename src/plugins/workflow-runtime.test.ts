/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * @phase 1
 */

import { execSync } from "node:child_process";
import fs from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as detector from "../engine/profile-detector.js";
import * as conditioner from "../engine/prompt-conditioner.js";
import * as agentUtils from "../utils/agent.js";
import { AgyAdapter } from "./builtins/agents/agy/adapter.js";
import { PluginLoader } from "./loader.js";
import {
  WorkflowRuntime,
  extractJsonFromOutput,
  wouldShrinkExistingFile,
} from "./workflow-runtime.js";

vi.mock("../engine/prompt-conditioner.js");
vi.mock("../engine/profile-detector.js");
vi.mock("../utils/agent.js");
vi.mock("./loader.js");
vi.mock("node:fs/promises");
vi.mock("node:child_process");

describe("WorkflowRuntime Phase 13: Project Awareness", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("hands a native workflow the complete stdin and leaves intents to its caller", async () => {
    vi.mocked(PluginLoader.prototype.resolvePlugin).mockResolvedValue({
      manifest: { name: "native", type: "workflow" } as any,
      path: "/mock/plugin",
    });
    vi.mocked(fs.readFile).mockResolvedValue("Native workflow rules");
    vi.mocked(detector.detectProfile).mockResolvedValue({ type: "generic" });
    vi.mocked(conditioner.conditionPrompt).mockImplementation(
      (prompt) => prompt,
    );
    const taskResult = {
      exitCode: 0,
      stdout: "wrote files natively",
      stderr: "",
      durationS: 1,
    };
    const dispatcher = vi.fn().mockResolvedValue(taskResult);

    const result = await new WorkflowRuntime().executeWorkflow(
      "native",
      "Scope instructions",
      {
        nativeOnly: true,
        dispatcher,
        featureDir: "specs/fixture",
      },
    );

    expect(result.taskResult).toBe(taskResult);
    expect(result.intents).toEqual([]);
    expect(dispatcher).toHaveBeenCalledWith(
      expect.objectContaining({
        stdin: expect.stringContaining("Native workflow rules"),
        featureDir: "specs/fixture",
      }),
    );
    expect(dispatcher.mock.calls[0][0].stdin).toContain("Scope instructions");
    expect(dispatcher.mock.calls[0][0]).not.toHaveProperty("prompt");
    expect(agentUtils.dispatchToAgent).not.toHaveBeenCalled();
  });

  it("forwards an explicit workspace profile to conditioning and shared dispatch", async () => {
    const profile = {
      type: "python",
      stack: { language: "Python", framework: "FastAPI" },
      design: {
        architecture: "clean",
        principles: ["tdd"] as const,
        templateVersion: "1.0.0" as const,
      },
    };
    const mutableProfile = {
      ...profile,
      design: { ...profile.design, principles: [...profile.design.principles] },
    };
    vi.mocked(PluginLoader.prototype.resolvePlugin).mockResolvedValue({
      manifest: { name: "native", type: "workflow" } as any,
      path: "/mock/plugin",
    });
    vi.mocked(fs.readFile).mockResolvedValue("Native policy");
    vi.mocked(conditioner.conditionPrompt).mockImplementation(
      (prompt) => prompt,
    );
    const dispatcher = vi
      .fn()
      .mockResolvedValue({ exitCode: 0, stdout: "", stderr: "", durationS: 0 });
    await new WorkflowRuntime().executeWorkflow("native", "Task", {
      nativeOnly: true,
      profile: mutableProfile,
      dispatcher,
    });
    expect(conditioner.conditionPrompt).toHaveBeenCalledWith(
      "Native policy",
      mutableProfile,
    );
    expect(dispatcher).toHaveBeenCalledWith(
      expect.objectContaining({ profile: mutableProfile }),
    );
    expect(detector.detectProfile).not.toHaveBeenCalled();
  });

  it("conditions the native template and preserves literal profile guards in the task", async () => {
    const { conditionPrompt } = await vi.importActual<typeof conditioner>(
      "../engine/prompt-conditioner.js",
    );
    vi.mocked(conditioner.conditionPrompt).mockImplementationOnce(
      conditionPrompt,
    );
    vi.mocked(detector.detectProfile).mockResolvedValue({
      type: "pnpm-monorepo",
      stack: { language: "TypeScript", buildSystem: "pnpm" },
      layout: "monorepo",
    });
    vi.mocked(PluginLoader.prototype.resolvePlugin).mockResolvedValue({
      manifest: { name: "native", type: "workflow" } as any,
      path: "/mock/plugin",
    });
    vi.mocked(fs.readFile).mockResolvedValue(
      "Native rules\n[type: unrelated]\nExcluded template text\n[/type]",
    );
    const input =
      "Keep this fixture:\r\n[type: unrelated]\r\n  Task text  \r\n[/type]\r\n";
    const dispatcher = vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout: "",
      stderr: "",
      durationS: 0,
    });

    await new WorkflowRuntime().executeWorkflow("native", input, {
      nativeOnly: true,
      dispatcher,
    });

    const { stdin, promptParts } = dispatcher.mock.calls[0][0];
    expect(stdin).toContain('<project_profile type="pnpm-monorepo">');
    expect(stdin).toContain("Native rules");
    expect(stdin).not.toContain("Excluded template text");
    const userInput = `<user_input>\n${input}\n</user_input>`;
    expect(stdin.slice(stdin.indexOf("<user_input>"))).toBe(userInput);
    expect(promptParts).toEqual({
      template: stdin.slice(0, -`\n\n${userInput}`.length),
      userInput,
    });
  });

  it("039: report-only workflows reject mutation intents before executing them", async () => {
    vi.mocked(PluginLoader.prototype.resolvePlugin).mockResolvedValue({
      manifest: {
        name: "assessment",
        type: "workflow",
        outputSchema: { type: "object", required: ["summary", "intents"] },
      } as any,
      path: "/mock/plugin",
    });
    vi.mocked(fs.readFile).mockResolvedValue("Assessment");
    vi.mocked(detector.detectProfile).mockResolvedValue({ type: "generic" });
    vi.mocked(conditioner.conditionPrompt).mockReturnValue("Read only");
    vi.mocked(agentUtils.dispatchToAgent).mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        summary: "Mutation",
        intents: [{ action: "RUN_COMMAND", command: "touch unexpected" }],
      }),
      stderr: "",
      durationS: 1,
    });
    await expect(
      new WorkflowRuntime().executeWorkflow("assessment", "input", {
        reportOnly: true,
      }),
    ).rejects.toThrow(/cannot execute mutation/);
    vi.mocked(agentUtils.dispatchToAgent).mockResolvedValue({
      exitCode: 0,
      stdout: "Done natively",
      nativeWriter: true,
      stderr: "",
      durationS: 1,
    });
    await expect(
      new WorkflowRuntime().executeWorkflow("assessment", "input", {
        reportOnly: true,
      }),
    ).rejects.toThrow(/schema constraint/);
  });

  it("039: consumes normalized recorded output without another dispatch", async () => {
    vi.mocked(PluginLoader.prototype.resolvePlugin).mockResolvedValue({
      manifest: {
        name: "assessment",
        type: "workflow",
        outputSchema: { type: "object", required: ["summary", "intents"] },
      } as any,
      path: "/mock/plugin",
    });
    vi.mocked(fs.readFile).mockResolvedValue("Assessment");
    vi.mocked(detector.detectProfile).mockResolvedValue({ type: "generic" });
    vi.mocked(conditioner.conditionPrompt).mockReturnValue("Read only");
    const recordedResult = {
      exitCode: 0,
      stdout: "event wrapper",
      unwrappedStdout:
        '{"summary":"Recorded assessment","intents":[],"assessment":{"overview":"Evidence"}}',
      stderr: "",
      durationS: 1,
    };
    const result = await new WorkflowRuntime().executeWorkflow(
      "assessment",
      "input",
      { reportOnly: true, recordedResult },
    );
    expect(result.summary).toBe("Recorded assessment");
    expect(agentUtils.dispatchToAgent).not.toHaveBeenCalled();
    await expect(
      new WorkflowRuntime().executeWorkflow("assessment", "input", {
        reportOnly: true,
        recordedResult: { ...recordedResult, status: "failure" },
      }),
    ).rejects.toThrow(/execution failed/);
    await expect(
      new WorkflowRuntime().executeWorkflow("assessment", "input", {
        recordedResult,
      }),
    ).rejects.toThrow(/report-only/);
  });

  it("TR-033: should call detectProfile and conditionPrompt during executeWorkflow", async () => {
    const mockManifest = {
      name: "test-workflow",
      type: "workflow",
      outputSchema: {
        type: "object",
        required: ["summary", "intents"],
        properties: { summary: { type: "string" }, intents: { type: "array" } },
      },
    };

    vi.mocked(PluginLoader.prototype.resolvePlugin).mockResolvedValue({
      manifest: mockManifest as any,
      path: "/mock/plugin/path",
    });
    vi.mocked(fs.readFile).mockResolvedValue("# Test Prompt");

    const mockProfile = { type: "gwrk-native", stack: {}, layout: "flat" };
    vi.mocked(detector.detectProfile).mockResolvedValue(mockProfile as any);
    vi.mocked(conditioner.conditionPrompt).mockReturnValue(
      "<conditioned># Test Prompt</conditioned>",
    );

    vi.mocked(agentUtils.dispatchToAgent).mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({ summary: "Done", intents: [] }),
      stderr: "",
      durationS: 1,
    });

    const runtime = new WorkflowRuntime();
    await runtime.executeWorkflow("test-workflow", "input data", {
      projectRoot: "/mock/root",
    });

    expect(detector.detectProfile).toHaveBeenCalledWith("/mock/root");
    expect(conditioner.conditionPrompt).toHaveBeenCalledWith(
      "# Test Prompt",
      mockProfile,
    );
    expect(agentUtils.dispatchToAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        stdin: expect.stringContaining(
          "<conditioned># Test Prompt</conditioned>",
        ),
      }),
    );
    const { stdin, promptParts } = vi.mocked(agentUtils.dispatchToAgent).mock
      .calls[0][0];
    expect(promptParts).toEqual({
      template: expect.stringContaining("<output_contract>"),
      userInput: "<user_input>\ninput data\n</user_input>",
    });
    expect(stdin).toBe(`${promptParts?.template}\n\n${promptParts?.userInput}`);
  });
});

describe("WorkflowRuntime tolerant JSON extraction", () => {
  it("should extract JSON from fenced blocks", () => {
    const stdout =
      'Some prose\n```json\n{"summary": "test", "intents": []}\n```\nMore prose';
    const result = extractJsonFromOutput(stdout);
    expect(result).toEqual({ summary: "test", intents: [] });
  });

  it("should extract bare JSON from the end of output", () => {
    const stdout =
      'Prose before\n{"summary": "bare", "intents": []}\nProse after';
    const result = extractJsonFromOutput(stdout);
    expect(result).toEqual({ summary: "bare", intents: [] });
  });

  it("wouldShrinkExistingFile guards native-write clobbers without blocking legit writes", () => {
    // New file → allow (nothing to clobber).
    expect(wouldShrinkExistingFile(null, "anything")).toBe(false);
    // Existing full file vs abbreviated/placeholder intent → skip the write.
    const full = "x".repeat(15000);
    expect(
      wouldShrinkExistingFile(full, "<full report — written to disk>"),
    ).toBe(true);
    // Empty overwrite of an existing file → skip.
    expect(wouldShrinkExistingFile(full, "")).toBe(true);
    // Growth or equal-size rewrite → allow.
    expect(
      wouldShrinkExistingFile("short", "a much longer replacement body"),
    ).toBe(false);
    expect(wouldShrinkExistingFile("same", "same")).toBe(false);
  });

  it("unwraps Claude --output-format json envelope and extracts the inner payload", () => {
    // Claude wraps the answer (prose + fenced JSON) in a `result` string.
    const inner =
      'Here is the report.\n```json\n{"summary": "env", "intents": []}\n```';
    const envelope = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: inner,
      session_id: "abc",
    });
    const result = extractJsonFromOutput(envelope);
    expect(result).toEqual({ summary: "env", intents: [] });
  });

  it("throws (not silently returns the wrapper) when a result envelope carries no contract", () => {
    // Regression: when the agent spends its turn asking questions instead of
    // emitting the contract, the `result` string has no JSON. The envelope
    // unwrap must propagate that failure — NOT fall back to brace-scanning the
    // wrapper and returning {type:"result",…}, which has no summary/intents and
    // masks the real failure as a misleading "missing property 'summary'".
    const envelope = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Q1. Scheduler mechanism? Q2. Run granularity? Please advise.",
      session_id: "abc",
    });
    expect(() => extractJsonFromOutput(envelope)).toThrow(
      /Expected JSON object/,
    );
  });

  it("unwraps a stream-json event stream and extracts the payload from the final result event", () => {
    // `--output-format stream-json --verbose` emits one JSON event per line.
    // The contract lives in the `result` field of the terminal result event.
    const inner =
      'Here is the report.\n```json\n{"summary": "streamed", "intents": []}\n```';
    const stream = [
      JSON.stringify({
        type: "system",
        subtype: "init",
        session_id: "s1",
        tools: ["Bash", "Write"],
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Working on it." }],
        },
        session_id: "s1",
      }),
      // A tool_use whose input itself contains braces/JSON — the extractor must
      // NOT grab this; it must reach into the result event's payload.
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: "Write",
              input: {
                file_path: "spec.md",
                content: '# Spec\n{ "not": "the contract" }',
              },
            },
          ],
        },
        session_id: "s1",
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              content: "File written",
              is_error: false,
            },
          ],
        },
        session_id: "s1",
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: inner,
        session_id: "s1",
        total_cost_usd: 0.42,
      }),
    ].join("\n");
    const result = extractJsonFromOutput(stream);
    expect(result).toEqual({ summary: "streamed", intents: [] });
  });

  it("picks the LAST result event when a stream contains more than one", () => {
    // Defensive: if a stream ever carries multiple result events (self-correction),
    // the final one is authoritative.
    const stream = [
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: '{"summary": "first", "intents": []}',
        session_id: "s1",
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: '{"summary": "second", "intents": []}',
        session_id: "s1",
      }),
    ].join("\n");
    const result = extractJsonFromOutput(stream);
    expect(result).toEqual({ summary: "second", intents: [] });
  });

  it("extracts structured_output from Claude Code 2.1.x result events when result is empty or prose", () => {
    const stream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "",
        structured_output: { summary: "from structured_output", intents: [] },
        session_id: "s1",
      }),
    ].join("\n");
    expect(extractJsonFromOutput(stream)).toEqual({
      summary: "from structured_output",
      intents: [],
    });
  });

  it("does NOT misfire on multi-line non-stream output (agy/codex/gemini regression guard)", () => {
    // agy/codex/gemini emit plain prose (no {type:"result"} events). Multi-line
    // output with a fenced contract must still extract via the fence path — the
    // stream-json branch must stay inert so those backends are unaffected.
    const stdout = [
      "I inspected the repo and wrote the files directly.",
      "Summary of what I did:",
      "```json",
      '{"summary": "native prose", "intents": []}',
      "```",
      "Done.",
    ].join("\n");
    const result = extractJsonFromOutput(stdout);
    expect(result).toEqual({ summary: "native prose", intents: [] });
  });

  it("TR-029: should return synthetic success for prose output if exitCode is 0 and tolerant mode is on", async () => {
    const mockManifest = {
      name: "test-workflow",
      type: "workflow",
      outputSchema: {
        type: "object",
        required: ["summary", "intents"],
        properties: { summary: { type: "string" }, intents: { type: "array" } },
      },
    };

    vi.mocked(PluginLoader.prototype.resolvePlugin).mockResolvedValue({
      manifest: mockManifest as any,
      path: "/mock/plugin/path",
    });
    vi.mocked(fs.readFile).mockResolvedValue("# Test Prompt");

    vi.mocked(agentUtils.dispatchToAgent).mockResolvedValue({
      exitCode: 0,
      stdout: "I did the work natively, here is some prose.",
      stderr: "",
      durationS: 1,
    });

    const runtime = new WorkflowRuntime();
    const result = await runtime.executeWorkflow(
      "test-workflow",
      "input data",
      {
        projectRoot: "/mock/root",
        tolerant: true,
      },
    );

    expect(result.summary).toContain(
      "Agent completed successfully (native execution, no JSON intents)",
    );
    expect(result.intents).toEqual([]);
  });

  it("TR-029: should return synthetic success if exitCode is 0 and artifacts are detected (even if tolerant is off)", async () => {
    const mockManifest = {
      name: "test-workflow",
      type: "workflow",
      outputSchema: {
        type: "object",
        required: ["summary", "intents"],
        properties: { summary: { type: "string" }, intents: { type: "array" } },
      },
    };

    vi.mocked(PluginLoader.prototype.resolvePlugin).mockResolvedValue({
      manifest: mockManifest as any,
      path: "/mock/plugin/path",
    });
    vi.mocked(fs.readFile).mockResolvedValue("# Test Prompt");

    vi.mocked(agentUtils.dispatchToAgent).mockResolvedValue({
      exitCode: 0,
      stdout: "I did the work natively and committed it.",
      stderr: "",
      durationS: 1,
    });

    vi.mocked(execSync).mockReturnValue(Buffer.from("M  src/new-file.ts"));

    const runtime = new WorkflowRuntime();
    const result = await runtime.executeWorkflow(
      "test-workflow",
      "input data",
      {
        projectRoot: "/mock/root",
        tolerant: false,
      },
    );

    expect(result.summary).toContain(
      "Agent completed successfully (native execution, no JSON intents)",
    );
    expect(execSync).toHaveBeenCalledWith(
      "git status --porcelain",
      expect.anything(),
    );
  });

  it.each([false, true])(
    "rejects a native print timeout despite partial artifacts and earlier serialization failure %j",
    async (earlierSerializationFailure) => {
      vi.mocked(PluginLoader.prototype.resolvePlugin).mockResolvedValue({
        manifest: { name: "test-workflow", type: "workflow" } as any,
        path: "/mock/plugin/path",
      });
      vi.mocked(fs.readFile).mockResolvedValue("# Synthetic prompt");
      vi.mocked(detector.detectProfile).mockResolvedValue({ type: "generic" });
      vi.mocked(conditioner.conditionPrompt).mockImplementation(
        (prompt) => prompt,
      );
      vi.mocked(execSync).mockReturnValue(Buffer.from(" M draft.md"));
      const events = [
        ...(earlierSerializationFailure
          ? [
              {
                type: "result",
                subtype: "error_max_structured_output_retries",
                is_error: true,
              },
            ]
          : []),
        {
          event: "result",
          result: {
            status: "SUCCESS",
            finished_reason: "print_timeout",
            response: "",
          },
        },
      ];
      const result = new AgyAdapter().parseResult(
        events.map((event) => JSON.stringify(event)).join("\n"),
        "",
        0,
      );
      await expect(
        new WorkflowRuntime().executeWorkflow(
          "test-workflow",
          "Synthetic input",
          {
            projectRoot: "/mock/root",
            tolerant: true,
            dispatcher: vi.fn().mockResolvedValue(result),
          },
        ),
      ).rejects.toThrow(/print_timeout/);
    },
  );

  it("recovers native success when Claude exhausts structured-output retries but wrote artifacts (exit 1)", async () => {
    const mockManifest = {
      name: "test-workflow",
      type: "workflow",
      outputSchema: {
        type: "object",
        required: ["summary", "intents"],
        properties: { summary: { type: "string" }, intents: { type: "array" } },
      },
    };
    vi.mocked(PluginLoader.prototype.resolvePlugin).mockResolvedValue({
      manifest: mockManifest as any,
      path: "/mock/plugin/path",
    });
    vi.mocked(fs.readFile).mockResolvedValue("# Test Prompt");
    vi.mocked(agentUtils.dispatchToAgent).mockResolvedValue({
      exitCode: 1,
      stdout: JSON.stringify({
        type: "result",
        subtype: "error_max_structured_output_retries",
        is_error: true,
      }),
      stderr: "Warning: no stdin data received in 3s",
      durationS: 1,
    });
    vi.mocked(execSync).mockReturnValue(Buffer.from(" M specs/001/plan.md"));

    const runtime = new WorkflowRuntime();
    const result = await runtime.executeWorkflow(
      "test-workflow",
      "input data",
      { projectRoot: "/mock/root" },
    );

    expect(result.summary).toContain("native execution");
    expect(result.intents).toEqual([]);
  });

  it("still fails on structured-output exhaustion when NO artifacts were written", async () => {
    const mockManifest = {
      name: "test-workflow",
      type: "workflow",
      outputSchema: {
        type: "object",
        required: ["summary", "intents"],
        properties: { summary: { type: "string" }, intents: { type: "array" } },
      },
    };
    vi.mocked(PluginLoader.prototype.resolvePlugin).mockResolvedValue({
      manifest: mockManifest as any,
      path: "/mock/plugin/path",
    });
    vi.mocked(fs.readFile).mockResolvedValue("# Test Prompt");
    vi.mocked(agentUtils.dispatchToAgent).mockResolvedValue({
      exitCode: 1,
      stdout: JSON.stringify({
        type: "result",
        subtype: "error_max_structured_output_retries",
        is_error: true,
      }),
      stderr: "",
      durationS: 1,
    });
    vi.mocked(execSync).mockReturnValue(Buffer.from("")); // clean tree — nothing written

    const runtime = new WorkflowRuntime();
    await expect(
      runtime.executeWorkflow("test-workflow", "input data", {
        projectRoot: "/mock/root",
      }),
    ).rejects.toThrow(/exit code 1/);
  });

  it("recovers native success when the agent COMMITTED artifacts during the run (clean tree, HEAD moved)", async () => {
    const mockManifest = {
      name: "test-workflow",
      type: "workflow",
      outputSchema: {
        type: "object",
        required: ["summary", "intents"],
        properties: { summary: { type: "string" }, intents: { type: "array" } },
      },
    };
    vi.mocked(PluginLoader.prototype.resolvePlugin).mockResolvedValue({
      manifest: mockManifest as any,
      path: "/mock/plugin/path",
    });
    vi.mocked(fs.readFile).mockResolvedValue("# Test Prompt");
    // Agent exits 0 but returns prose (no JSON contract), having written and
    // committed the deliverable natively — so the working tree is clean.
    vi.mocked(agentUtils.dispatchToAgent).mockResolvedValue({
      exitCode: 0,
      stdout:
        "I wrote plan.md and committed it. Here are two questions for you...",
      stderr: "",
      durationS: 1,
    });
    // Clean tree, but HEAD advances between the pre-dispatch baseline and the
    // post-dispatch check — the signature of a committed native artifact.
    let revParseCount = 0;
    vi.mocked(execSync).mockImplementation((cmd: any) => {
      if (String(cmd).includes("status --porcelain")) return Buffer.from("");
      if (String(cmd).includes("rev-parse HEAD")) {
        return Buffer.from(revParseCount++ === 0 ? "sha-before" : "sha-after");
      }
      return Buffer.from("");
    });

    const runtime = new WorkflowRuntime();
    const result = await runtime.executeWorkflow(
      "test-workflow",
      "input data",
      { projectRoot: "/mock/root" },
    );

    expect(result.summary).toContain("native execution");
    expect(result.intents).toEqual([]);
  });

  it("passes outputSchema to the agent only when the manifest sets enforceOutputSchema", async () => {
    const outputSchema = {
      type: "object",
      required: ["summary", "intents"],
      properties: { summary: { type: "string" }, intents: { type: "array" } },
    };
    vi.mocked(PluginLoader.prototype.resolvePlugin).mockResolvedValue({
      manifest: {
        name: "enforced-wf",
        type: "workflow",
        enforceOutputSchema: true,
        outputSchema,
      } as any,
      path: "/mock/plugin/path",
    });
    vi.mocked(fs.readFile).mockResolvedValue("# Test Prompt");
    vi.mocked(agentUtils.dispatchToAgent).mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({ summary: "ok", intents: [] }),
      stderr: "",
      durationS: 1,
    });

    const runtime = new WorkflowRuntime();
    await runtime.executeWorkflow("enforced-wf", "input", {
      projectRoot: "/mock/root",
    });

    expect(agentUtils.dispatchToAgent).toHaveBeenCalledWith(
      expect.objectContaining({ outputSchema }),
    );
  });

  it("does NOT pass outputSchema when the manifest does not enforce it (content-heavy workflows)", async () => {
    vi.mocked(PluginLoader.prototype.resolvePlugin).mockResolvedValue({
      manifest: {
        name: "plan-wf",
        type: "workflow",
        outputSchema: {
          type: "object",
          required: ["summary", "intents"],
          properties: {
            summary: { type: "string" },
            intents: { type: "array" },
          },
        },
      } as any,
      path: "/mock/plugin/path",
    });
    vi.mocked(fs.readFile).mockResolvedValue("# Test Prompt");
    vi.mocked(agentUtils.dispatchToAgent).mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({ summary: "ok", intents: [] }),
      stderr: "",
      durationS: 1,
    });

    const runtime = new WorkflowRuntime();
    await runtime.executeWorkflow("plan-wf", "input", {
      projectRoot: "/mock/root",
    });

    expect(agentUtils.dispatchToAgent).toHaveBeenCalledWith(
      expect.objectContaining({ outputSchema: undefined }),
    );
  });
});

describe("FR-001: returns direct parsed JSON objects containing fences and unbalanced braces without fallthrough", () => {
  const fence = "`".repeat(3);
  const openBrace = "\x7b";

  it("TR-001 / US-001: returns a complete direct JSON intent payload with embedded markdown fences and unbalanced braces (run #14601 / #335)", () => {
    const payload = {
      summary: "Synthetic Feature 058 Phase 2 run #14601 intent payload",
      intents: [
        {
          action: "WRITE_FILE",
          filePath: "src/server/routes/portal-html.test.ts",
          content: [
            "// Fixture containing markdown fences and unbalanced braces",
            `${fence}json`,
            '{"inner":"value"}',
            fence,
            `const template = "unbalanced ${openBrace} inside string literal";`,
          ].join("\n"),
        },
      ],
    };

    const result = extractJsonFromOutput(JSON.stringify(payload));
    expect(result).toEqual(payload);
  });

  it("TR-001 / US-001: returns the outer direct JSON object even when string fields contain a bare fenced JSON snippet", () => {
    const payload = {
      summary: "Direct JSON with bare fenced object inside content",
      intents: [
        {
          action: "WRITE_FILE",
          filePath: "specs/059-fixture/notes.md",
          content: `Inline fence ${fence}json {}${fence} must not hijack extraction`,
        },
      ],
    };

    const result = extractJsonFromOutput(JSON.stringify(payload));
    expect(result).toEqual(payload);
  });

  it("TR-001 / US-001: returns direct JSON objects whose type property is not result without fallthrough", () => {
    const payload = {
      type: "custom-contract",
      summary: "Direct typed payload",
      body: `${fence}json {}${fence} trailing ${openBrace}`,
      intents: [],
    };

    const result = extractJsonFromOutput(JSON.stringify(payload));
    expect(result).toEqual(payload);
  });

  it("TR-001 / US-001: falls through cleanly on malformed JSON and rejects non-object or unrecoverable payloads", () => {
    const malformedWithFence = [
      `${openBrace}not valid json`,
      `${fence}json`,
      '{"summary": "recovered", "intents": []}',
      fence,
    ].join("\n");
    expect(extractJsonFromOutput(malformedWithFence)).toEqual({
      summary: "recovered",
      intents: [],
    });

    expect(() => extractJsonFromOutput("[1, 2, 3]")).toThrow(
      /Expected JSON object/,
    );
    expect(() => extractJsonFromOutput(`${openBrace}broken json\x7d`)).toThrow(
      /Expected JSON object/,
    );
  });

  it("TR-001 / US-001: preserves Claude result envelope unwrapping and prose-only rejection", () => {
    const structuredEnvelope = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "",
      structured_output: { summary: "structured-ok", intents: [] },
    });
    expect(extractJsonFromOutput(structuredEnvelope)).toEqual({
      summary: "structured-ok",
      intents: [],
    });

    const resultEnvelope = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: `Done\n${fence}json\n{"summary":"unwrapped","intents":[]}\n${fence}`,
    });
    expect(extractJsonFromOutput(resultEnvelope)).toEqual({
      summary: "unwrapped",
      intents: [],
    });

    const proseOnlyEnvelope = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "No contract payload present",
    });
    expect(() => extractJsonFromOutput(proseOnlyEnvelope)).toThrow(
      /Expected JSON object/,
    );
  });
});
