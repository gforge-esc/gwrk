/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as outputScope from "../adapters/cli/output-scope.js";
import * as gateExec from "../utils/gate-exec.js";
import { loadTaskState, saveTaskState } from "../utils/state.js";
import { ShipOrchestrator } from "./ship-orchestrator.js";
import { ShipStage } from "./ship-types.js";

vi.mock("../utils/gate-exec.js");

const TIMEOUT_LINE =
  "TIMEOUT after 120 s (gate.timeoutSeconds in .gwrkrc.json). Last output: up";
const timedOut = {
  passed: false,
  timedOut: true,
  exitCode: 124,
  output: `${TIMEOUT_LINE}\nup`,
  strategy: "inline" as const,
  gatePath: "(inline) make test:db",
};
const longFailure = {
  passed: false,
  exitCode: 1,
  output: `SETUP-NOISE${"x".repeat(900)}REAL-CAUSE`,
  strategy: "inline" as const,
  gatePath: "(inline) make test:db",
};

describe("ship gate timeouts and failure output", () => {
  let cwd: string;
  let featureDir: string;
  let log: string[];
  // biome-ignore lint/suspicious/noExplicitAny: the test drives private stages
  let ship: any;

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-ship-timeout-"));
    featureDir = path.join(cwd, "specs", "001-x");
    fs.mkdirSync(path.join(featureDir, ".gwrk"), { recursive: true });
    saveTaskState(featureDir, {
      featureId: "001-x",
      createdAt: "2026-12-23T00:00:00.000Z",
      phases: [
        {
          id: "phase-01",
          title: "p",
          tasks: [
            {
              id: "T001",
              title: "t",
              description: "seed",
              status: "completed",
              gateScript: "make test:db",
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
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  const task = () => loadTaskState(featureDir).phases[0].tasks[0];
  const noFindings = () => ({
    all: new Set<string>(),
    reopened: new Set<string>(),
    descriptionOnly: new Set<string>(),
  });

  it("post-flight stops on a timeout and leaves the task alone", async () => {
    vi.mocked(gateExec.runTaskGate).mockResolvedValue(timedOut);
    await expect(ship.runPostFlightGates(featureDir)).rejects.toThrow(
      TIMEOUT_LINE,
    );
    expect(task()).toMatchObject({ status: "completed", description: "seed" });
    expect(log.join("\n")).toContain(TIMEOUT_LINE);
  });

  it("review gates stop on a timeout and leave the task alone", async () => {
    vi.mocked(gateExec.runTaskGate).mockResolvedValue(timedOut);
    await expect(ship.readVerdict(noFindings())).rejects.toThrow(TIMEOUT_LINE);
    expect(task()).toMatchObject({ status: "completed", description: "seed" });
    expect(log.join("\n")).not.toContain("Gate FAILED");
  });

  it("a review finding still counts when its gate times out", async () => {
    vi.mocked(gateExec.runTaskGate).mockResolvedValue(timedOut);
    const findings = noFindings();
    findings.all.add("T001");
    findings.reopened.add("T001");
    expect(await ship.readVerdict(findings)).toBe("NO-GO");
    expect(task().status).toBe("open");
    expect(task().description).toContain("REVIEW FINDING");
  });

  it("TEST_GATE stops on a phase gate timeout", async () => {
    vi.mocked(gateExec.runTaskGate).mockResolvedValue(timedOut);
    await expect(ship.runPhaseGate("make test:db")).rejects.toThrow(
      TIMEOUT_LINE,
    );
  });

  it("run() exits 124 with no iteration used and no DIAGNOSE", async () => {
    vi.mocked(gateExec.runTaskGate).mockResolvedValue(timedOut);
    ship.state.stage = ShipStage.TEST_GATE;
    ship.branchName = () => "main";
    const { execSync } = await import("node:child_process");
    execSync(
      "git init -q -b main && git -c user.name=t -c user.email=t@t.invalid -c commit.gpgsign=false commit -q --allow-empty -m init",
      { cwd },
    );
    ship.runIntegrationGate = async () => null;
    ship.getPhaseTestFiles = async () => [];
    ship.getPhaseGate = () => "make test:db";
    ship.stageDiagnose = vi.fn();
    const failed = vi.fn();
    ship.on("ship:failed", failed);

    expect(await ship.run()).toBe(124);
    expect(ship.stageDiagnose).not.toHaveBeenCalled();
    expect(ship.state.iteration).toBe(1);
    expect(ship.state.stage).toBe(ShipStage.TEST_GATE);
    expect(failed.mock.calls[0][0].error).toContain(TIMEOUT_LINE);
  });

  it.each(["runPostFlightGates", "readVerdict"])(
    "%s shows the end of a failure and names the full log",
    async (method) => {
      vi.mocked(gateExec.runTaskGate).mockResolvedValue(longFailure);
      await ship[method](
        method === "readVerdict" ? noFindings() : featureDir,
      );
      expect(task().status).toBe("open");
      expect(task().description).toContain("REAL-CAUSE");
      expect(task().description).toContain("characters before)");
      expect(task().description).not.toContain("SETUP-NOISE");

      const text = log.join("\n");
      expect(text).toContain("REAL-CAUSE");
      const file = text.match(/full output: (\S+)/)?.[1];
      expect(file).toBeDefined();
      expect(fs.readFileSync(path.resolve(cwd, file as string), "utf-8")).toBe(
        longFailure.output,
      );
    },
  );
});
