/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as outputScope from "../adapters/cli/output-scope.js";
import { dispatchToAgent } from "../utils/agent.js";
import * as gateExec from "../utils/gate-exec.js";
import * as gateRunner from "../utils/gate-runner.js";
import { loadTaskState, saveTaskState } from "../utils/state.js";
import { ShipOrchestrator } from "./ship-orchestrator.js";
import { ShipStage } from "./ship-types.js";

vi.mock("../utils/agent.js", () => ({ dispatchToAgent: vi.fn() }));
vi.mock("../utils/gate-exec.js");
vi.mock("../utils/gate-runner.js");

const NAME = "widget kit > renders the empty state";
const failing = {
  failCount: 1,
  testsRun: 73,
  passed: 72,
  output: "Tests 1 failed | 72 passed",
  failures: [
    {
      file: "src/widget.test.ts",
      name: NAME,
      message:
        "AssertionError: expected 'a' to be 'b'\n    at src/outside.test.ts:4:2",
    },
  ],
};
const passing = { failCount: 0, testsRun: 73, passed: 73, output: "" };

// #306: a failed TEST_GATE left the tasks closed and recorded nothing, so
// DIAGNOSE had no context and the retry changed no code.
describe("TEST_GATE failure context", () => {
  let cwd: string;
  let featureDir: string;
  let log: string[];
  // biome-ignore lint/suspicious/noExplicitAny: the test drives private stages
  let ship: any;

  beforeEach(() => {
    vi.clearAllMocks();
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-gate-context-"));
    featureDir = path.join(cwd, "specs", "001-x");
    fs.mkdirSync(path.join(featureDir, ".gwrk"), { recursive: true });
    fs.mkdirSync(path.join(featureDir, "gates"), { recursive: true });
    fs.writeFileSync(path.join(featureDir, "gates", "T001-gate.sh"), "true\n");
    fs.mkdirSync(path.join(cwd, "src"));
    for (const f of ["widget", "outside"])
      fs.writeFileSync(path.join(cwd, "src", `${f}.test.ts`), "");
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      '{"devDependencies":{"vitest":"3","typescript":"5"}}',
    );
    fs.writeFileSync(path.join(cwd, "tsconfig.json"), "{}");
    saveTaskState(featureDir, {
      featureId: "001-x",
      createdAt: "2026-12-26T00:00:00.000Z",
      phases: [
        {
          id: "phase-01",
          title: "p",
          tasks: [
            {
              id: "T001",
              title: "Build src/widget.test.ts",
              description: "seed",
              status: "completed",
              gateScript: "gates/T001-gate.sh",
            },
          ],
        },
      ],
    } as never);
    log = [];
    vi.spyOn(outputScope, "logCliOutput").mockImplementation((m) => {
      log.push(String(m));
    });
    vi.mocked(dispatchToAgent).mockResolvedValue({
      exitCode: 0,
      stdout: "FIX: src/outside.test.ts — repair it",
      stderr: "",
    } as never);
    ship = new ShipOrchestrator({
      cwd,
      featureId: "001-x",
      phaseId: "phase-01",
      backend: "claude",
      maxIterations: 5,
    } as never);
    ship.runTestSuite = vi.fn(async () => failing);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  const task = () => loadTaskState(featureDir).phases[0].tasks[0];

  it("reopens the task with the failing test's name and message", async () => {
    expect((await ship.stageTestGate()).nextStage).toBe(ShipStage.DIAGNOSE);
    expect(task().status).toBe("open");
    expect(task().description).toContain("seed");
    expect(task().description).toContain(NAME);
    expect(task().description).toContain("expected 'a' to be 'b'");
    expect(log.join("\n")).toContain(NAME);
  });

  it("gives DIAGNOSE and the retry the failure, even when the task gate passes", async () => {
    await ship.stageTestGate();
    await ship.stageDiagnose();
    expect(vi.mocked(dispatchToAgent).mock.calls[0][0].prompt).toContain(NAME);

    vi.mocked(gateRunner.runGate).mockResolvedValue({ passed: true } as never);
    ship.runNativeWorkflow = vi.fn(async () => ({ exitCode: 1 }));
    await ship.stageImplement();
    expect(ship.runNativeWorkflow.mock.calls[0][1]).toContain(NAME);
  });

  it("keeps failure and diagnosis text out of the phase's test scope", async () => {
    const before = await ship.getPhaseTestFiles();
    expect(before).toEqual(["src/widget.test.ts"]);
    await ship.stageTestGate();
    await ship.stageDiagnose();
    expect(task().description).toContain("src/outside.test.ts");
    expect(await ship.getPhaseTestFiles()).toEqual(before);
  });

  it("replaces the last record on a repeat failure and removes it on a pass", async () => {
    await ship.stageTestGate();
    await ship.stageTestGate();
    expect(task().description?.split(NAME)).toHaveLength(2);
    ship.runTestSuite = async () => passing;
    expect((await ship.stageTestGate()).nextStage).toBe(ShipStage.CODE_REVIEW);
    expect(task().description).toBe("seed");
  });

  it("limits the size of the record and says what it left out", async () => {
    ship.runTestSuite = async () => ({
      ...failing,
      failCount: 40,
      failures: Array.from({ length: 40 }, (_, i) => ({
        file: "src/widget.test.ts",
        name: `t${i}`,
        message: "x".repeat(5_000),
      })),
    });
    await ship.stageTestGate();
    expect(task().description?.length).toBeLessThan(6_000);
    expect(task().description).toContain("30 more");
  });

  it("falls back to the end of the output when no test names were captured", async () => {
    ship.runTestSuite = async () => ({
      ...failing,
      failures: undefined,
      output: `${"noise\n".repeat(200)}REAL-CAUSE`,
    });
    await ship.stageTestGate();
    expect(task().description).toContain("REAL-CAUSE");
  });

  it("records a repo-wide regression", async () => {
    ship.state.fullSuiteBaseline = 0;
    ship.runTestSuite = async (files: string[]) =>
      files.length ? passing : failing;
    await ship.stageTestGate();
    expect(task()).toMatchObject({ status: "open" });
    expect(task().description).toContain(NAME);
  });

  it("records a failed Done-When gate", async () => {
    ship.getPhaseTestFiles = async () => [];
    ship.getPhaseGate = () => "make check";
    vi.mocked(gateExec.runTaskGate).mockResolvedValue({
      passed: false,
      exitCode: 1,
      output: "GATE-CAUSE",
      strategy: "inline",
      gatePath: "(inline) make check",
    });
    await ship.stageTestGate();
    expect(task().description).toContain("GATE-CAUSE");
  });

  it("records a suite that ran no tests", async () => {
    ship.getPhaseGate = () => null;
    ship.runTestSuite = async () => ({ ...passing, testsRun: 0, passed: 0 });
    await ship.stageTestGate();
    expect(task().status).toBe("open");
    expect(task().description).toContain("0 tests");
  });

  it("records a test file that failed to load", async () => {
    ship.runTestSuite = async () => ({
      ...passing,
      executionError: "suite-load failures",
      output: "Cannot find module './gone'",
    });
    await ship.stageTestGate();
    expect(task().description).toContain("Cannot find module './gone'");
  });

  it("does not reopen tasks for an error in the runner itself", async () => {
    ship.runTestSuite = async () => ({
      ...passing,
      executionError: "Test runner interrupted: ENOBUFS",
      output: "partial",
    });
    await ship.stageTestGate();
    expect(task()).toMatchObject({ status: "completed", description: "seed" });
  });

  it("DIAGNOSE calls missing context a gwrk fault and names the gate", async () => {
    ship.handleNoGo("TEST_GATE");
    await ship.stageDiagnose();
    expect(log.join("\n")).toMatch(/TEST_GATE failed.*gwrk fault/);
    expect(dispatchToAgent).not.toHaveBeenCalled();
  });
});
