/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as outputScope from "../adapters/cli/output-scope.js";
import { dispatchToAgent } from "../utils/agent.js";
import { saveTaskState } from "../utils/state.js";
import { ShipOrchestrator } from "./ship-orchestrator.js";
import { ShipStage } from "./ship-types.js";
import { executeTestCommand } from "./test-runner.js";

vi.mock("../utils/agent.js", () => ({ dispatchToAgent: vi.fn() }));
vi.mock("./profile-detector.js", () => ({
  detectProfile: async () => ({
    type: "nodejs",
    toolchain: { test: "vitest" },
  }),
}));
vi.mock("./test-runner.js", async (original) => ({
  ...(await original<typeof import("./test-runner.js")>()),
  executeTestCommand: vi.fn(),
}));

const base = { command: "x", output: "out", exitCode: 0, ran: true };
const passed = (n: number, failed = 0) => ({
  ...base,
  testsRun: n + failed,
  passed: n,
  failed,
});
const stopped = (kind: "stalled" | "timeout" | "killed") => ({
  ...base,
  testsRun: 0,
  passed: 0,
  failed: 0,
  ran: false,
  exitCode: 124,
  executionError: `Test run ${kind}: signal none, exit status 124`,
  interruption: {
    kind,
    elapsedMs: 1,
    signal: null,
    exitStatus: 124,
    ...(kind === "stalled"
      ? {
          stuck: [{ file: "/r/b.test.ts", test: "hangs" }],
          partial: { passed: 10, failed: 1, rest: ["/r/c.test.ts"] },
        }
      : {}),
  },
});

describe("ship when a test run does not finish", () => {
  let cwd: string;
  let log: string[];
  // biome-ignore lint/suspicious/noExplicitAny: the test drives private stages
  let ship: any;
  const run = vi.mocked(executeTestCommand);

  beforeEach(() => {
    run.mockReset();
    vi.mocked(dispatchToAgent).mockReset();
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-ship-stall-"));
    const featureDir = path.join(cwd, "specs", "001-x");
    fs.mkdirSync(path.join(featureDir, ".gwrk"), { recursive: true });
    saveTaskState(featureDir, {
      featureId: "001-x",
      createdAt: "2026-12-24T00:00:00.000Z",
      phases: [
        {
          id: "phase-01",
          title: "p",
          tasks: [
            {
              id: "T001",
              title: "t",
              description: "d",
              status: "completed",
              gateScript: "make test",
            },
          ],
        },
      ],
    } as never);
    log = [];
    vi.spyOn(outputScope, "logCliOutput").mockImplementation((m) => {
      log.push(String(m));
    });
    ship = new ShipOrchestrator({
      cwd,
      featureId: "001-x",
      phaseId: "phase-01",
      backend: "claude",
      maxIterations: 3,
    } as never);
    ship.getPhaseTestFiles = async () => ["a.test.ts"];
    ship.runIntegrationGate = async () => null;
    ship.state.fullSuiteBaseline = 1;
    ship.branchName = () => "b";
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const filters = () => run.mock.calls.map((c) => c[2]?.vitest?.filters);

  it("reruns the stuck file alone, then the tests that never ran", async () => {
    run
      .mockReturnValueOnce(passed(3))
      .mockReturnValueOnce(stopped("stalled"))
      .mockReturnValueOnce(passed(2))
      .mockReturnValueOnce(passed(5));
    const result = await ship.stageTestGate();
    expect(result.nextStage).toBe(ShipStage.CODE_REVIEW);
    expect(filters().slice(2)).toEqual([["/r/b.test.ts"], ["/r/c.test.ts"]]);
    expect(log.join("\n")).toContain("/r/b.test.ts");
  });
  it("still catches a regression found by the rerun", async () => {
    run
      .mockReturnValueOnce(passed(3))
      .mockReturnValueOnce(stopped("stalled"))
      .mockReturnValueOnce(passed(2, 1))
      .mockReturnValueOnce(passed(5));
    expect((await ship.stageTestGate()).nextStage).toBe(ShipStage.DIAGNOSE);
  });
  it.each(["timeout", "killed", "stalled"] as const)(
    "stops the ship on %s without DIAGNOSE or IMPLEMENT",
    async (kind) => {
      run.mockReturnValueOnce(passed(3)).mockReturnValue(stopped(kind));
      const stages: string[] = [];
      const original = ship.runStage.bind(ship);
      ship.runStage = (stage: string) => {
        stages.push(stage);
        return original(stage);
      };
      ship.state.stage = ShipStage.TEST_GATE;
      vi.spyOn(
        await import("../utils/git.js"),
        "getCurrentBranch",
      ).mockReturnValue("b");
      expect(await ship.run()).toBe(kind === "killed" ? 1 : 124);
      expect(stages).toEqual([ShipStage.TEST_GATE]);
      expect(dispatchToAgent).not.toHaveBeenCalled();
      expect(ship.state.iteration).toBe(1);
      expect(ship.state.testExecutionFailure).toBeUndefined();
      expect(log.join("\n")).toContain("exit status 124");
      // One recovery attempt for a stall, none for the others.
      expect(run).toHaveBeenCalledTimes(kind === "stalled" ? 3 : 2);
    },
  );
  it("stops when an integration target times out", async () => {
    ship.runIntegrationGate =
      ShipOrchestrator.prototype["runIntegrationGate" as never];
    const file = path.join(cwd, "specs", "001-x");
    const { loadTaskState } = await import("../utils/state.js");
    const state = loadTaskState(file);
    state.phases[0].doneWhen = ["make test"];
    saveTaskState(file, state);
    run.mockReturnValue(stopped("timeout"));
    await expect(ship.stageTestGate()).rejects.toThrow(/exit status 124/);
  });
});
