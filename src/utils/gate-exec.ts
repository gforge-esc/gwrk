/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFile, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  hasRecognizedTestSummary,
  isIntegrationTestCommand,
  parseTestOutput,
} from "../engine/test-runner.js";
import {
  GATE_TIMEOUT_EXIT_CODE,
  describeGateTimeout,
  gateTimeoutMs,
} from "./gate-limit.js";
import { isHollowGate, isUnauthoredGate } from "./gate-quality.js";
import {
  GATE_MAX_BUFFER_BYTES,
  isMaxBufferError,
  runGate,
} from "./gate-runner.js";
import { logSleepRerun, sleptSince } from "./mac-sleep.js";

export { GATE_MAX_BUFFER_BYTES } from "./gate-runner.js";

/**
 * 026 — the ONE gate execution port. Every driver (`gwrk gate`, ship pre-flight /
 * TEST_GATE / CODE_REVIEW / post-flight, harvest reconciliation) verifies a task's
 * gate through this function, so the verdict is identical everywhere for the same
 * `task.gateScript` on the same checkout.
 *
 * A gate is resolved by three strategies, in order:
 *   1. convention file  `<featureDir>/gates/<task.id>-gate.sh`
 *   2. `gateScript` as a file path  `<featureDir>/<gateScript>`
 *   3. inline shell — the fenced `#### Done When` body (023 FR-001), run under
 *      `/bin/bash` with `set -e` so ANY failing command fails the gate. `pipefail`
 *      is deliberately omitted (a `producer | grep -q` assertion must not SIGPIPE-
 *      false-fail). Hollow (echo / `test -f` only) and unauthored placeholder gates
 *      are rejected as build failures BEFORE execution (FR-001), never run as a pass.
 */

export type GateStrategy =
  | "convention"
  | "file"
  | "inline"
  | "hollow"
  | "unauthored"
  | "missing";

export interface TaskGateResult {
  passed: boolean;
  exitCode: number;
  /** the gate was killed at its time limit; `output` starts with the reason */
  timedOut?: boolean;
  /** combined stdout + stderr (or the rejection reason for hollow/unauthored/missing) */
  output: string;
  strategy: GateStrategy;
  /** human label: "gates/<id>-gate.sh" | gateScript | "(inline) …60" | "(none)" */
  gatePath: string;
  /** first meaningful line of a failing inline gate — for NO-GO navigation */
  offendingLine?: string;
}

export async function runTaskGate(
  task: { id?: string; gateScript?: string },
  opts: {
    featureDir: string;
    cwd: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    maxBuffer?: number;
  },
): Promise<TaskGateResult> {
  const { featureDir, cwd, env, maxBuffer } = opts;
  const timeoutMs = opts.timeoutMs ?? gateTimeoutMs(cwd);

  // Strategy 1 — convention gate file.
  const conventionPath = task.id
    ? path.join(featureDir, "gates", `${task.id}-gate.sh`)
    : undefined;
  if (conventionPath && fs.existsSync(conventionPath)) {
    const r = await runGate(conventionPath, {
      cwd,
      env,
      timeoutMs,
      ...(maxBuffer !== undefined ? { maxBuffer } : {}),
    });
    return {
      passed: r.passed,
      exitCode: r.exitCode,
      ...(r.timedOut ? { timedOut: true } : {}),
      output: r.output,
      strategy: "convention",
      gatePath: `gates/${task.id}-gate.sh`,
    };
  }

  const gateScript = (task.gateScript ?? "").trim();
  if (!gateScript) {
    return {
      passed: false,
      exitCode: 1,
      output: `No gate defined for ${task.id ?? "phase verification"}`,
      strategy: "missing",
      gatePath: "(none)",
    };
  }

  // Strategy 2 — gateScript as a file path.
  const scriptPath = path.join(featureDir, gateScript);
  if (fs.existsSync(scriptPath)) {
    const r = await runGate(scriptPath, {
      cwd,
      env,
      timeoutMs,
      ...(maxBuffer !== undefined ? { maxBuffer } : {}),
    });
    return {
      passed: r.passed,
      exitCode: r.exitCode,
      ...(r.timedOut ? { timedOut: true } : {}),
      output: r.output,
      strategy: "file",
      gatePath: gateScript,
    };
  }

  // Strategy 3 — inline shell. Reject non-verification gates first (FR-001).
  const label = `(inline) ${gateScript.substring(0, 60)}`;
  if (isUnauthoredGate(gateScript)) {
    return {
      passed: false,
      exitCode: 1,
      output:
        "unauthored placeholder gate — no test was authored for this deliverable (FR-001)",
      strategy: "unauthored",
      gatePath: label,
    };
  }
  if (isHollowGate(gateScript)) {
    return {
      passed: false,
      exitCode: 1,
      output:
        "hollow gate (echo / test -f only) — not a functional assertion (FR-001, ADR-005 §10.2.5)",
      strategy: "hollow",
      gatePath: label,
    };
  }
  return runInlineGateAsync(gateScript, cwd, timeoutMs, label, env, maxBuffer);
}

const execFileAsync = promisify(execFile);

/**
 * Execute an inline gate script asynchronously under `bash -e` so the Node
 * event loop stays responsive during long-running post-merge gates (#379).
 */
export async function runInlineGateAsync(
  script: string,
  cwd: string,
  timeoutMs: number = gateTimeoutMs(cwd),
  label?: string,
  env?: NodeJS.ProcessEnv,
  maxBuffer: number = GATE_MAX_BUFFER_BYTES,
): Promise<TaskGateResult> {
  const { sleptMs, ...first } = await runInlineGateOnceAsync(
    script,
    cwd,
    timeoutMs,
    label,
    env,
    maxBuffer,
  );
  if (!sleptMs) return first;
  logSleepRerun(sleptMs);
  const { sleptMs: _again, ...second } = await runInlineGateOnceAsync(
    script,
    cwd,
    timeoutMs,
    label,
    env,
    maxBuffer,
  );
  return second;
}

async function runInlineGateOnceAsync(
  script: string,
  cwd: string,
  timeoutMs: number,
  label: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
  maxBuffer: number,
): Promise<TaskGateResult & { sleptMs?: number }> {
  const gatePath = label ?? `(inline) ${script.substring(0, 60)}`;
  const started = Date.now();
  try {
    const result = await execFileAsync(
      "/bin/bash",
      ["-c", `set -e\nexec 2>&1\n${script}`],
      {
        cwd,
        env,
        timeout: timeoutMs,
        maxBuffer,
        encoding: "utf-8",
        killSignal: "SIGKILL",
      },
    );
    const output = String(result.stdout ?? "");
    const invokesTest = script
      .split("\n")
      .some((l) => isIntegrationTestCommand(l));
    if (
      invokesTest &&
      hasRecognizedTestSummary(output) &&
      parseTestOutput(output).testsRun === 0
    ) {
      return {
        passed: false,
        exitCode: 1,
        output,
        strategy: "inline",
        gatePath,
        offendingLine:
          "liveness: a test command ran but executed 0 tests (ADR-005 §10.2.1)",
      };
    }
    return {
      passed: true,
      exitCode: 0,
      output,
      strategy: "inline",
      gatePath,
    };
  } catch (err: unknown) {
    const e = err as {
      code?: number | string;
      status?: number;
      killed?: boolean;
      signal?: NodeJS.Signals;
      stdout?: Buffer | string;
      stderr?: Buffer | string;
      message?: string;
    };
    const rawOutput =
      `${e.stdout?.toString() ?? ""}\n${e.stderr?.toString() ?? ""}`.trim();
    if (
      !isMaxBufferError(e) &&
      (e.code === "ETIMEDOUT" || (e.killed && e.signal === "SIGKILL"))
    ) {
      const sleptMs = sleptSince(started);
      return {
        ...(sleptMs ? { sleptMs } : {}),
        passed: false,
        timedOut: true,
        exitCode: GATE_TIMEOUT_EXIT_CODE,
        output: [describeGateTimeout(timeoutMs, rawOutput, sleptMs), rawOutput]
          .filter(Boolean)
          .join("\n"),
        strategy: "inline",
        gatePath,
      };
    }
    const exitCode =
      typeof e.code === "number"
        ? e.code
        : typeof e.status === "number"
          ? e.status
          : 1;
    const output = isMaxBufferError(e)
      ? [
          `Gate output exceeded maximum buffer limit (${maxBuffer} bytes)`,
          rawOutput,
        ]
          .filter(Boolean)
          .join("\n")
      : rawOutput;
    return {
      passed: false,
      exitCode,
      output,
      strategy: "inline",
      gatePath,
      offendingLine: firstMeaningfulLine(script),
    };
  }
}

/**
 * Execute an inline gate script under `bash -e`. Shared by `runTaskGate` and by
 * ship's phase-gate path so there is one inline executor. Pass iff exit 0.
 * A gate that times out because the Mac slept runs once more.
 */
export function runInlineGate(
  script: string,
  cwd: string,
  timeoutMs: number = gateTimeoutMs(cwd),
  label?: string,
  env?: NodeJS.ProcessEnv,
  maxBuffer: number = GATE_MAX_BUFFER_BYTES,
): TaskGateResult {
  const run = () =>
    runInlineGateOnce(script, cwd, timeoutMs, label, env, maxBuffer);
  const { sleptMs, ...first } = run();
  if (!sleptMs) return first;
  logSleepRerun(sleptMs);
  const { sleptMs: _again, ...second } = run();
  return second;
}

function runInlineGateOnce(
  script: string,
  cwd: string,
  timeoutMs: number,
  label: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
  maxBuffer: number,
): TaskGateResult & { sleptMs?: number } {
  const gatePath = label ?? `(inline) ${script.substring(0, 60)}`;
  const started = Date.now();
  try {
    const output = String(
      execSync(`set -e\nexec 2>&1\n${script}`, {
        cwd,
        env,
        stdio: "pipe",
        timeout: timeoutMs,
        maxBuffer,
        encoding: "utf-8",
        shell: "/bin/bash",
      }) ?? "",
    );
    // 027 — gate-invoked-test liveness. A gate exited 0, but if it INVOKED a test
    // runner whose RECOGNIZED summary reports 0 tests, that is a false green
    // (`make test:*` that ran nothing still exits 0). Fail it. Conservative:
    // only when a runner is invoked AND a recognized summary is present AND it
    // shows 0 tests — an opaque wrapper (no recognizable summary) is never
    // false-failed; a gate with no test invocation is untouched.
    const invokesTest = script
      .split("\n")
      .some((l) => isIntegrationTestCommand(l));
    if (
      invokesTest &&
      hasRecognizedTestSummary(output) &&
      parseTestOutput(output).testsRun === 0
    ) {
      return {
        passed: false,
        exitCode: 1,
        output,
        strategy: "inline",
        gatePath,
        offendingLine:
          "liveness: a test command ran but executed 0 tests (ADR-005 §10.2.1)",
      };
    }
    return {
      passed: true,
      exitCode: 0,
      output,
      strategy: "inline",
      gatePath,
    };
  } catch (err: unknown) {
    const e = err as {
      status?: number;
      code?: string;
      stdout?: Buffer | string;
      stderr?: Buffer | string;
      message?: string;
    };
    const rawOutput =
      `${e.stdout?.toString() ?? ""}\n${e.stderr?.toString() ?? ""}`.trim();
    // Not `signal`: a full buffer sets that too.
    if (e.code === "ETIMEDOUT") {
      const sleptMs = sleptSince(started);
      return {
        ...(sleptMs ? { sleptMs } : {}),
        passed: false,
        timedOut: true,
        exitCode: GATE_TIMEOUT_EXIT_CODE,
        output: [describeGateTimeout(timeoutMs, rawOutput, sleptMs), rawOutput]
          .filter(Boolean)
          .join("\n"),
        strategy: "inline",
        gatePath,
      };
    }
    const exitCode = typeof e.status === "number" ? e.status : 1;
    const output = isMaxBufferError(e)
      ? [
          `Gate output exceeded maximum buffer limit (${maxBuffer} bytes)`,
          rawOutput,
        ]
          .filter(Boolean)
          .join("\n")
      : rawOutput;
    return {
      passed: false,
      exitCode,
      output,
      strategy: "inline",
      gatePath,
      offendingLine: firstMeaningfulLine(script),
    };
  }
}

/** The first executable line of a gate (skipping blanks, comments, `set …`).
 * A cheap, side-effect-free stand-in for "the offending line" — good enough for
 * a NO-GO message, and it never re-runs the gate (important for Docker gates). */
function firstMeaningfulLine(script: string): string {
  const lines = script
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#") && !l.startsWith("set "));
  return lines[0] ?? script.trim();
}
