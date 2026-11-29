/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import fs from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { execCommand } from "../../../../utils/exec.js";
import { AgyAdapter } from "./adapter.js";

vi.mock("../../../../utils/exec.js");
vi.mock("node:fs/promises");

describe("AgyAdapter", () => {
  const adapter = new AgyAdapter();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("isAvailable", () => {
    it("returns true if agy is in PATH", async () => {
      vi.mocked(execCommand).mockResolvedValue({
        exitCode: 0,
        stdout: "/usr/local/bin/agy",
        stderr: "",
      });
      const available = await adapter.isAvailable();
      expect(available).toBe(true);
      expect(execCommand).toHaveBeenCalledWith("which", ["agy"]);
    });

    it("returns false if agy is not in PATH", async () => {
      vi.mocked(execCommand).mockResolvedValue({
        exitCode: 1,
        stdout: "",
        stderr: "agy not found",
      });
      const available = await adapter.isAvailable();
      expect(available).toBe(false);
    });
  });

  describe("probe", () => {
    it("rejects a quota failure even when the process exits zero", async () => {
      vi.mocked(execCommand).mockResolvedValue({
        exitCode: 0,
        stdout: JSON.stringify({
          event: "result",
          result: {
            status: "ERROR",
            response: "",
            error: "RESOURCE_EXHAUSTED: model capacity exhausted",
          },
        }),
        stderr: "",
      });
      expect(await adapter.probe()).toMatchObject({ status: "rate_limited" });
    });

    it("uses bounded headless invocation and requires the expected response", async () => {
      vi.mocked(execCommand).mockResolvedValue({
        exitCode: 0,
        stdout: JSON.stringify({
          event: "result",
          result: { status: "SUCCESS", response: "1" },
        }),
        stderr: "",
      });
      expect(await adapter.probe()).toMatchObject({ status: "available" });
      expect(execCommand).toHaveBeenCalledWith(
        "agy",
        expect.arrayContaining([
          "-p",
          "--print-timeout",
          "15s",
          "--output-format",
          "stream-json",
        ]),
        undefined,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    it("rejects an empty response", async () => {
      vi.mocked(execCommand).mockResolvedValue({
        exitCode: 0,
        stdout: "",
        stderr: "",
      });
      expect(await adapter.probe()).toMatchObject({ status: "unavailable" });
    });
  });

  describe("syncGovernance", () => {
    it("creates AGENTS.md with markers if it doesn't exist", async () => {
      vi.mocked(fs.readFile).mockRejectedValue(new Error("File not found"));
      vi.mocked(fs.writeFile).mockResolvedValue(undefined);

      const result = await adapter.syncGovernance("/project", "Rule 1\nRule 2");

      expect(result).toContain("<!-- gwrk:begin -->");
      expect(result).toContain("Rule 1\nRule 2");
      expect(result).toContain("<!-- gwrk:end -->");
      expect(fs.writeFile).toHaveBeenCalledWith(
        expect.stringContaining("AGENTS.md"),
        expect.any(String),
        "utf-8",
      );
    });

    it("updates existing markers in AGENTS.md", async () => {
      const existing =
        "# Header\n<!-- gwrk:begin -->\nOld Rules\n<!-- gwrk:end -->\nFooter";
      vi.mocked(fs.readFile).mockResolvedValue(existing);
      vi.mocked(fs.writeFile).mockResolvedValue(undefined);

      const result = await adapter.syncGovernance("/project", "New Rules");

      expect(result).toBe(
        "# Header\n<!-- gwrk:begin -->\nNew Rules\n<!-- gwrk:end -->\nFooter",
      );
    });
  });

  describe("dispatch", () => {
    it("formats headless CLI flags with stream-json output", async () => {
      const result = await adapter.dispatch({
        workflow: "plan",
        featureDir: "specs/001-cli-core",
        prompt: "Generate a plan",
        agent: "agy",
      });

      expect(adapter.emitsStreamJson).toBe(true);
      expect(result.command).toBe("agy");
      expect(result.args).toEqual([
        "-p",
        "/plan specs/001-cli-core Generate a plan",
        "--output-format",
        "stream-json",
        "--dangerously-skip-permissions",
      ]);
    });

    it("omits --model flag for legacy 1.5/2.0 model names (FR-004)", async () => {
      const result = await adapter.dispatch({
        prompt: "Test",
        model: "gemini-1.5-pro",
        agent: "agy",
      });

      expect(result.args).not.toContain("--model");
      expect(result.args).not.toContain("gemini-1.5-pro");
    });

    it("passes --model and --json-schema when Antigravity 2.0 model and outputSchema are provided", async () => {
      const schema = {
        type: "object",
        properties: { summary: { type: "string" } },
        required: ["summary"],
      };
      const result = await adapter.dispatch({
        prompt: "Implement T001",
        model: "gemini-4-argon-high",
        outputSchema: schema,
        env: { AGY_EFFORT: "high" },
        agent: "agy",
      });

      expect(result.args).toContain("--json-schema");
      expect(result.args).toContain(JSON.stringify(schema));
      expect(result.args).toContain("--model");
      expect(result.args).toContain("gemini-4-argon-high");
      expect(result.args).toContain("--effort");
      expect(result.args).toContain("high");
    });

    it("does not append positional 'false' token for write workflows", async () => {
      const result = await adapter.dispatch({
        workflow: "gwrk-implement",
        prompt: "Run unsandboxed",
        agent: "agy",
      });

      expect(result.args).not.toContain("--sandbox");
      expect(result.args).not.toContain("false");
    });

    it("serializes the complete prompt into one Antigravity input event", async () => {
      const prompt = "# Workflow Prompt\nRead spec.md";
      const stdin =
        '<user_input>\nKeep quoted "text" and \\ paths.\n</user_input>\n';
      const result = await adapter.dispatch({
        workflow: "gwrk-plan",
        prompt,
        stdin,
        model: "gemini-4-carbon-high",
        agent: "agy",
      });

      expect(result.args).toContain("--input-format");
      expect(result.args).not.toContain("-p");
      expect(result.args).toContain("gemini-4-carbon-high");
      expect(result.inputFormat).toBe("stream-json");
      expect(JSON.parse(result.stdin)).toEqual({
        event: "user",
        message: { content: `${prompt}\n\n${stdin}` },
      });
      expect(result.stdin.split("\n").filter(Boolean)).toHaveLength(1);
    });

    it("unwraps stream-json output and detects turn_limit in parseResult", () => {
      const stream = [
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "Partial" }] },
        }),
        JSON.stringify({
          type: "result",
          result: "Final Answer",
          structured_output: { ok: true },
          usage: { input_tokens: 100, output_tokens: 50 },
        }),
      ].join("\n");

      const parsed = adapter.parseResult(stream, "", 0);
      expect(parsed.unwrappedStdout).toBe("Final Answer");
      expect(parsed.structuredOutput).toEqual({ ok: true });
      expect(parsed.usage).toEqual({
        tokensIn: 100,
        tokensOut: 50,
        costUsd: undefined,
      });

      const turnLimit = adapter.parseResult(
        '{"type":"result","subtype":"error_max_turns"}',
        "",
        1,
      );
      expect(turnLimit.errorType).toBe("turn_limit");
    });
  });
  it("unwraps the observed Antigravity result event and rejects failed terminal status", () => {
    const adapter = new AgyAdapter();
    const stdout = JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        response: '{"summary":"Assessment","intents":[]}',
        usage: { input_tokens: 12, output_tokens: 8 },
      },
    });
    const result = adapter.parseResult(stdout, "", 0);
    expect(result.unwrappedStdout).toBe(
      '{"summary":"Assessment","intents":[]}',
    );
    expect(result.usage?.tokensIn).toBe(12);
    expect(
      adapter.parseResult(
        JSON.stringify({
          event: "result",
          result: { status: "FAILED", response: "Incomplete" },
        }),
        "",
        0,
      ).exitCode,
    ).toBe(1);
  });
  it("rejects a failed terminal without response even after a success payload", () => {
    const adapter = new AgyAdapter();
    const stdout = [
      { event: "result", result: { status: "SUCCESS", response: "GO" } },
      {
        event: "result",
        result: {
          status: "ERROR",
          error: "Your AI credits balance is too low to continue.",
        },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");

    expect(adapter.parseResult(stdout, "", 0)).toMatchObject({
      status: "failure",
      errorType: "rate_limit",
      exitCode: 1,
      unwrappedStdout: "GO",
    });
  });
  it.each(["", "Partial draft"])(
    "rejects print_timeout even with SUCCESS and response %j",
    (response) => {
      const stdout = JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          finished_reason: "print_timeout",
          response,
        },
      });
      expect(new AgyAdapter().parseResult(stdout, "", 0)).toMatchObject({
        exitCode: 1,
        rawExitCode: 0,
        status: "failure",
        terminalStatus: "failure",
        timedOut: true,
        error: expect.stringContaining("print_timeout"),
      });
    },
  );

  it("keeps a print timeout failed after a later success payload", () => {
    const stdout = [
      {
        event: "result",
        result: {
          status: "SUCCESS",
          finished_reason: "print_timeout",
          response: "Partial",
        },
      },
      { event: "result", result: { status: "SUCCESS", response: "GO" } },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
    expect(new AgyAdapter().parseResult(stdout, "", 0)).toMatchObject({
      status: "failure",
      terminalStatus: "failure",
      timedOut: true,
      exitCode: 1,
    });
  });

  it("forwards typed effort and records the observed model separately", async () => {
    const adapter = new AgyAdapter();
    const dispatch = await adapter.dispatch({
      effort: "high",
      prompt: "Run checks",
    });
    const [flag, value] = ["--effort", "high"];
    const flagIndex = dispatch.args.indexOf(flag);
    expect(flagIndex).toBeGreaterThanOrEqual(0);
    expect(dispatch.args[flagIndex + 1]).toBe(value);
    const stdout = [
      { event: "init", init: { model: "gemini-4-carbon-high" } },
      { event: "result", result: { status: "SUCCESS", response: "ok" } },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
    expect(adapter.parseResult(stdout, "", 0).observedModel).toBe(
      "gemini-4-carbon-high",
    );
  });
});
