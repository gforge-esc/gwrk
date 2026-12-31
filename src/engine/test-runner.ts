/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { type ExecSyncOptions, execSync } from "node:child_process";
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import type { TestFailure } from "../application/ship/index.js";
import { GATE_TIMEOUT_EXIT_CODE, testStallMs } from "../utils/gate-limit.js";
import {
  describeSleep,
  logSleepRerun,
  sleptSince,
} from "../utils/mac-sleep.js";
import { getTestCommand } from "../utils/toolchain-mapper.js";
import { type ProjectProfile, detectProfile } from "./profile-detector.js";

export interface TestRunResult {
  testsRun: number;
  passed: number;
  failed: number;
  /** testsRun > 0 — proves at least one assertion actually executed (liveness). */
  ran: boolean;
  exitCode: number;
  command: string;
  output: string;
  /** True when the project declares no test toolchain (`toolchain.test === null`)
   * — the caller treats this as a skip, not a `testsRun == 0` failure. */
  skipped?: boolean;
  executionError?: string;
  /** Set when the run was stopped, so its result says nothing about the code. */
  interruption?: TestInterruption;
  /** Completed Vitest suite-load failures, separate from executed assertions. */
  failedSuites?: number;
  /** Failing tests by name, when the runner reports them. */
  failures?: TestFailure[];
}

export interface TestInterruption {
  /** stalled: no test finished in time. timeout: the overall limit. killed: a signal from outside. */
  kind: "stalled" | "timeout" | "killed";
  elapsedMs: number;
  limitMs?: number;
  signal: string | null;
  exitStatus: number | null;
  /** How long the Mac slept during a run that stalled or hit its limit. */
  sleptMs?: number;
  /** Vitest files that started and did not finish. A blocked worker cannot send
   * its last updates, so the stuck test is `test` or a later one in the file. */
  stuck?: { file: string; test?: string }[];
  /** what completed before the stop, and the files that never started */
  partial?: { passed: number; failed: number; rest: string[] };
}

function pytestSummary(output: string): string | undefined {
  return output
    .split("\n")
    .reverse()
    .find((line) =>
      /^\s*(?:=+\s*)?\d+\s+(?:passed|failed|skipped|deselected|xfailed|xpassed|errors?)(?:\s|,).*\bin\s+[\d.]+s(?:\s*=+)?\s*$/.test(
        line,
      ),
    );
}

/**
 * Parse a test runner's textual output into executed counts. Supports vitest,
 * jest, pytest, and `node --test` (TAP). The key property (ADR-005 §10.2.1):
 * a suite that discovered nothing, or whose tests were all *cancelled* (e.g. a
 * before-hook threw), yields `testsRun: 0` — it must NOT read as "passed".
 */
export function parseTestOutput(output: string): {
  testsRun: number;
  passed: number;
  failed: number;
} {
  // node --test TAP summary: "# pass 3" / "# fail 0" (cancelled are NOT run)
  const nodePass = output.match(/^#\s*pass\s+(\d+)/m);
  const nodeFail = output.match(/^#\s*fail\s+(\d+)/m);
  if (nodePass || nodeFail) {
    const passed = nodePass ? Number.parseInt(nodePass[1], 10) : 0;
    const failed = nodeFail ? Number.parseInt(nodeFail[1], 10) : 0;
    return { testsRun: passed + failed, passed, failed };
  }

  // go test -json NDJSON events: {"Action":"pass","Test":"TestFoo"} / {"Action":"fail","Test":"TestBar"}
  const jsonLines = output
    .split("\n")
    .filter(
      (l) =>
        l.trim().startsWith("{") &&
        l.includes('"Action"') &&
        l.includes('"Test"'),
    );
  if (jsonLines.length > 0) {
    let passed = 0;
    let failed = 0;
    for (const line of jsonLines) {
      try {
        const parsed = JSON.parse(line) as { Action?: string; Test?: string };
        if (parsed.Test && parsed.Action === "pass") passed++;
        else if (parsed.Test && parsed.Action === "fail") failed++;
      } catch {
        // Ignore non-JSON lines
      }
    }
    if (passed > 0 || failed > 0) {
      return { testsRun: passed + failed, passed, failed };
    }
  }

  // go test verbose output: "--- PASS: TestFoo" / "--- FAIL: TestBar" or package "ok  pkg 0.01s"
  const goPassMatches = output.match(/^\s*---\s*PASS:/gm);
  const goFailMatches = output.match(/^\s*---\s*FAIL:/gm);
  if (goPassMatches || goFailMatches) {
    const passed = goPassMatches ? goPassMatches.length : 0;
    const failed = goFailMatches ? goFailMatches.length : 0;
    return { testsRun: passed + failed, passed, failed };
  }
  const goPkgOk = output.match(/^ok\s+\S+\s+[\d.]+s/gm);
  const goPkgFail = output.match(/^FAIL\s+\S+\s+[\d.]+s/gm);
  if (goPkgOk || goPkgFail) {
    const passed = goPkgOk ? goPkgOk.length : 0;
    const failed = goPkgFail ? goPkgFail.length : 0;
    return { testsRun: passed + failed, passed, failed };
  }

  // cargo test multi-binary output: "test result: ok. N passed; M failed; ..."
  const cargoResultLines = output
    .split("\n")
    .filter((l) => /^\s*test result:\s+(?:ok|FAILED)\./i.test(l));
  if (cargoResultLines.length > 0) {
    let passed = 0;
    let failed = 0;
    for (const line of cargoResultLines) {
      const pMatch = line.match(/(\d+)\s+passed/);
      const fMatch = line.match(/(\d+)\s+failed/);
      if (pMatch) passed += Number.parseInt(pMatch[1], 10);
      if (fMatch) failed += Number.parseInt(fMatch[1], 10);
    }
    return { testsRun: passed + failed, passed, failed };
  }

  // vitest/jest print a "Tests" summary line distinct from "Test Files".
  // Pytest has a separate terminal summary. Fixture logs are not summaries.
  const testsLine = output
    .split("\n")
    .reverse()
    .find((l) => /^\s*Tests[:\s]/.test(l) && !/Test\s+Files/.test(l));
  const scope = testsLine ?? pytestSummary(output) ?? "";

  const failedM = scope.match(/(\d+)\s+failed/);
  const passedM = scope.match(/(\d+)\s+passed/);
  const failed = failedM ? Number.parseInt(failedM[1], 10) : 0;
  const passed = passedM ? Number.parseInt(passedM[1], 10) : 0;
  return { testsRun: passed + failed, passed, failed };
}

/**
 * 027 — whether `output` contains a RECOGNIZED test-runner summary (node TAP
 * `# pass`/`# fail`, a vitest/jest `Tests` line, or a pytest-style `N passed`/
 * `N failed`). Used to make gate liveness conservative: only when a summary is
 * recognized do we trust `parseTestOutput`'s counts enough to fail on
 * `testsRun === 0`. Opaque output (no recognizable summary) returns false, so an
 * opaque wrapper is never false-failed on liveness.
 */
export function hasRecognizedTestSummary(output: string): boolean {
  if (/^#\s*(pass|fail)\s+\d+/m.test(output)) return true; // node --test TAP
  if (
    output
      .split("\n")
      .some((l) => /^\s*Tests[:\s]/.test(l) && !/Test\s+Files/.test(l))
  )
    return true; // vitest / jest
  if (pytestSummary(output)) return true;
  if (/^\s*test result:\s+(?:ok|FAILED)\./im.test(output)) return true;
  if (/^\s*---\s*(PASS|FAIL):/m.test(output)) return true; // go test -v
  if (/^(?:ok|FAIL)\s+\S+\s+[\d.]+s/m.test(output)) return true; // go test package summary
  if (
    /"Action"\s*:\s*"(?:pass|fail)"/.test(output) &&
    /"Test"\s*:/.test(output)
  )
    return true; // go test -json
  return false;
}

/**
 * Whether a shell command (e.g. a plan `Done-When` entry) is a runnable test
 * invocation that TEST_GATE should execute under liveness (ADR-005 §10.4).
 * Matches make test-targets and common harnesses; excludes build/lint/echo and
 * bare `test -f` existence checks.
 */
export function isIntegrationTestCommand(cmd: string): boolean {
  const c = cmd.trim();
  return [
    /\bmake\s+[\w:-]*test/, // make test, make test:auth, make integration-test
    /\bpytest\b/,
    /\bgo\s+test\b/,
    /\bcargo\s+test\b/,
    /\bnode\s+--test\b/,
    /\bvitest\b/,
    /\bjest\b/,
    /\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b/, // npm test / pnpm test (not `run build`)
  ].some((re) => re.test(c));
}

/**
 * Run the profile's test command over `files` and return structured results.
 * Never throws on test failure — a non-zero exit is captured and parsed.
 */
export async function runTests(
  cwd: string,
  files: string[],
  grepPattern?: string,
): Promise<TestRunResult> {
  const profile = await detectProfile(cwd);
  const command = getTestCommand(profile, files, grepPattern);
  if (command === null) {
    // No test toolchain declared → nothing to run (skip; ADR-005 §11 / 004 FR-023).
    return {
      testsRun: 0,
      passed: 0,
      failed: 0,
      ran: false,
      exitCode: 0,
      command: "",
      output: "",
      skipped: true,
    };
  }

  return executeTestCommand(
    command,
    { cwd, timeout: 300_000 },
    {
      format: getTestResultFormat(profile),
      vitest: { filters: files, grepPattern },
      stallMs: testStallMs(cwd),
    },
  );
}

/** A baseline may record finished load failures without claiming assertions ran. */
export interface TestExecutionPurpose {
  purpose?: "initial-baseline";
  format?: "vitest-json";
  vitest?: { filters: readonly string[]; grepPattern?: string };
  /** Stop a Vitest run when no test finishes for this long. */
  stallMs?: number;
  /** Extra time past a test's own timeout before it counts as stuck. */
  stallGraceMs?: number;
}

/** Unknown producers retain the strict legacy text path. */
export function getTestResultFormat(
  profile: Pick<ProjectProfile, "toolchain">,
): "vitest-json" | undefined {
  return profile.toolchain?.test === "vitest" && !profile.toolchain.testCommand
    ? "vitest-json"
    : undefined;
}

const artifactLimit = 16 * 1024 * 1024;
const countSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const vitestReportSchema = z.object({
  numTotalTestSuites: countSchema,
  numPassedTestSuites: countSchema,
  numFailedTestSuites: countSchema,
  numPendingTestSuites: countSchema,
  numTotalTests: countSchema,
  numPassedTests: countSchema,
  numFailedTests: countSchema,
  numPendingTests: countSchema,
  numTodoTests: countSchema,
  startTime: z.number().finite(),
  success: z.boolean(),
  testResults: z.array(
    z.object({
      name: z.string().min(1),
      status: z.enum(["passed", "failed"]),
      message: z.string(),
      startTime: z.number().finite(),
      endTime: z.number().finite(),
      assertionResults: z.array(
        z.object({
          status: z.enum(["passed", "failed", "skipped", "todo"]),
          // Shown to people and agents only, so a missing value is not an error.
          fullName: z.string().optional().catch(undefined),
          failureMessages: z.array(z.string()).optional().catch(undefined),
        }),
      ),
    }),
  ),
});

function readOwnedJson(file: string): unknown {
  if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink())
    throw new Error();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let data: unknown;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > artifactLimit)
      throw new Error();
    const bytes = Buffer.alloc(artifactLimit + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = readSync(fd, bytes, size, bytes.length - size, size);
      if (read === 0) break;
      size += read;
    }
    if (size > artifactLimit) throw new Error();
    data = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)),
    );
  } finally {
    closeSync(fd);
  }
  return data;
}

function readVitestArtifact(
  file: string,
  cwd: string,
): {
  testsRun: number;
  passed: number;
  failed: number;
  failedSuites: number;
  success: boolean;
  fileCount: number;
  failures?: TestFailure[];
} {
  const data = readOwnedJson(file);
  const report = vitestReportSchema.parse(data);
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let todo = 0;
  let failedSuites = 0;
  let failedFiles = 0;
  const names = new Set<string>();
  const failures: TestFailure[] = [];
  const root = realpathSync(cwd);
  for (const file of report.testResults) {
    if (names.has(file.name)) {
      throw new Error(`Duplicate Vitest test file entry: ${file.name}`);
    }
    if (file.endTime < file.startTime) {
      throw new Error(`Inverted timestamps for Vitest test file: ${file.name}`);
    }
    names.add(file.name);
    let assertionFailures = 0;
    const relative = path.relative(root, file.name);
    for (const assertion of file.assertionResults) {
      if (assertion.status === "passed") passed++;
      else if (assertion.status === "failed") {
        failed++;
        assertionFailures++;
        failures.push({
          file: relative,
          name: assertion.fullName ?? "(unnamed test)",
          message: stripVTControlCharacters(
            assertion.failureMessages?.join("\n") ?? "",
          ),
        });
      } else if (assertion.status === "skipped") skipped++;
      else todo++;
    }
    if (file.status === "failed") {
      failedFiles++;
      if (file.assertionResults.length === 0 && file.message.trim()) {
        failedSuites++;
        failures.push({
          file: relative,
          message: stripVTControlCharacters(file.message),
        });
      } else if (
        file.assertionResults.length > 0 &&
        file.assertionResults.every((a) => a.status === "skipped")
      ) {
        failedSuites++;
        const skippedNames = file.assertionResults
          .map((a) => a.fullName)
          .filter((name): name is string => Boolean(name))
          .join(", ");
        const hookReason = file.message.trim()
          ? stripVTControlCharacters(file.message.trim())
          : "";
        const message = hookReason
          ? skippedNames
            ? `a hook failed: ${hookReason} (skipped tests: ${skippedNames})`
            : `a hook failed: ${hookReason}`
          : skippedNames
            ? `a hook failed (skipped tests: ${skippedNames})`
            : "a hook failed";
        failures.push({
          file: relative,
          message,
        });
      } else if (file.message || assertionFailures === 0) {
        throw new Error(
          `Vitest artifact invariant failed for ${relative}: status is failed with assertionFailures=${assertionFailures}, skipped=${file.assertionResults.every((a) => a.status === "skipped")}, messageLength=${file.message.length}`,
        );
      }
    } else if (file.message || assertionFailures > 0) {
      throw new Error(
        `Vitest artifact invariant failed for ${relative}: status is ${file.status} with assertionFailures=${assertionFailures}, messageLength=${file.message.length}`,
      );
    }
  }
  if (report.numPassedTests !== passed) {
    throw new Error(
      `Vitest numPassedTests mismatch: reported=${report.numPassedTests}, counted=${passed}`,
    );
  }
  if (report.numFailedTests !== failed) {
    throw new Error(
      `Vitest numFailedTests mismatch: reported=${report.numFailedTests}, counted=${failed}`,
    );
  }
  if (report.numPendingTests !== skipped) {
    throw new Error(
      `Vitest numPendingTests mismatch: reported=${report.numPendingTests}, counted=${skipped}`,
    );
  }
  if (report.numTodoTests !== todo) {
    throw new Error(
      `Vitest numTodoTests mismatch: reported=${report.numTodoTests}, counted=${todo}`,
    );
  }
  if (report.numTotalTests !== passed + failed + skipped + todo) {
    throw new Error(
      `Vitest numTotalTests mismatch: reported=${report.numTotalTests}, counted=${passed + failed + skipped + todo}`,
    );
  }
  if (
    report.numTotalTestSuites !==
    report.numPassedTestSuites +
      report.numFailedTestSuites +
      report.numPendingTestSuites
  ) {
    throw new Error(
      `Vitest suite total mismatch: total=${report.numTotalTestSuites}, sum=${report.numPassedTestSuites + report.numFailedTestSuites + report.numPendingTestSuites}`,
    );
  }
  if (report.numTotalTestSuites < report.testResults.length) {
    throw new Error(
      `Vitest numTotalTestSuites (${report.numTotalTestSuites}) is less than testResults length (${report.testResults.length})`,
    );
  }
  if (report.numFailedTestSuites < failedFiles) {
    throw new Error(
      `Vitest numFailedTestSuites (${report.numFailedTestSuites}) is less than failedFiles (${failedFiles})`,
    );
  }
  if (failedFiles === 0 && report.numFailedTestSuites !== 0) {
    throw new Error(
      `Vitest reported ${report.numFailedTestSuites} failed suite(s) with 0 failed files`,
    );
  }
  if (report.success === (failed > 0 || failedFiles > 0)) {
    throw new Error(
      `Vitest success flag (${report.success}) conflicts with failed=${failed}, failedFiles=${failedFiles}`,
    );
  }
  return {
    testsRun: passed + failed,
    passed,
    failed,
    failedSuites,
    success: report.success,
    fileCount: report.testResults.length,
    ...(failures.length ? { failures } : {}),
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const completionSchema = z.object({
  reason: z.enum(["passed", "failed", "interrupted"]),
  unhandledErrorCount: countSchema,
  moduleCount: countSchema,
  startResolved: z.literal(true),
  closeResolved: z.literal(true),
});
const invocationSchema = z.object({
  filters: z.array(z.string()),
  grepPattern: z.string().optional(),
});

// Only public Vitest APIs and a public Vite config hook cross this boundary.
const vitestProducerSource = String.raw`
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const request = JSON.parse(readFileSync(process.argv[2], "utf8"));
process.chdir(request.cwd);
let context;
let closed = false;
let completion;
let endCount = 0;

// This process stays responsive while a worker is blocked, so it can stop the run.
const files = new Map();
const running = new Map();
let lastProgress;
const progress = () => { lastProgress = Date.now(); };
const entry = (module) => {
  const key = module.project.name + "\0" + module.moduleId;
  if (!files.has(key)) files.set(key, { file: module.moduleId });
  return files.get(key);
};
const testsOf = (module) => { try { return [...module.children.allTests()]; } catch { return []; } };
const pendingTest = (item) => item.module && testsOf(item.module).find((test) => test.result().state === "pending");
const ownTimeout = (test) => test?.options?.timeout ?? test?.task?.timeout;
const watch = {
  onTestRunStart(specifications) { for (const item of specifications) entry(item); },
  onTestModuleQueued(module) { Object.assign(entry(module), { started: true, module }); progress(); },
  onTestModuleCollected(module) { Object.assign(entry(module), { started: true, module }); progress(); },
  onTestModuleEnd(module) {
    const item = entry(module);
    const states = testsOf(module).map((test) => test.result().state);
    item.passed = states.filter((state) => state === "passed").length;
    item.failed = states.filter((state) => state === "failed").length;
    // A load or hook failure has no failed test to count, so that file runs again.
    item.done = item.failed > 0 || module.state() !== "failed";
    item.ended = true;
    progress();
  },
  onTestCaseReady(test) { running.set(test.id, test); progress(); },
  onTestCaseResult(test) { running.delete(test.id); progress(); },
  onHookStart: progress,
  onHookEnd: progress,
};
const stopRun = (kind) => {
  const items = [...files.values()];
  const stuck = items.filter((item) => item.started && !item.ended);
  const again = new Set(items.filter((item) => !item.done).map((item) => item.file));
  const stuckFiles = new Set(stuck.map((item) => item.file));
  const kept = items.filter((item) => item.done && ![...again].some((file) => item.file.startsWith(file)));
  const sum = (field) => kept.reduce((total, item) => total + item[field], 0);
  const named = new Map(stuck.map((item) => {
    const active = [...running.values()].find((test) => test.module.moduleId === item.file);
    return [item.file, { file: item.file, test: (active ?? pendingTest(item))?.fullName }];
  }));
  writeFileSync(request.stopFile, JSON.stringify({ kind, stuck: [...named.values()],
    partial: { passed: sum("passed"), failed: sum("failed"), rest: [...again].filter((file) => !stuckFiles.has(file)) } }));
  // Killing only this process would leave the blocked workers and their children running.
  const table = String(spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" }).stdout ?? "")
    .trim().split("\n").map((line) => line.trim().split(/\s+/).map(Number));
  const family = [process.pid];
  for (const parent of family) for (const [pid, ppid] of table) if (ppid === parent && !family.includes(pid)) family.push(pid);
  for (const pid of family.slice(1).reverse()) { try { process.kill(pid, "SIGKILL"); } catch {} }
  process.exit(request.stopExitCode);
};
if (request.limitMs) setTimeout(() => stopRun("timeout"), request.limitMs).unref();
const tickMs = Math.min(1000, request.stallMs);
let lastTick = Date.now();
if (request.stallMs) setInterval(() => {
  // A late tick means this process was suspended, as in a sleep. That time does not count.
  const gap = Date.now() - lastTick;
  lastTick += gap;
  if (gap > 3 * tickMs && lastProgress !== undefined) lastProgress = Math.min(lastTick, lastProgress + gap);
  if (lastProgress === undefined || endCount > 0) return;
  const configs = context?.projects.flatMap((project) => [project.config?.testTimeout, project.config?.hookTimeout]) ?? [];
  const active = [...files.values()].filter((item) => item.started && !item.ended).map(pendingTest);
  const own = [...configs, ...[...running.values(), ...active].map(ownTimeout)]
    .filter((ms) => Number.isFinite(ms) && ms > 0 && ms < 2147483647).map((ms) => ms + request.stallGraceMs);
  if (Date.now() - lastProgress > Math.max(request.stallMs, ...own)) stopRun("stalled");
}, tickMs).unref();

try {
  const requireProject = createRequire(join(process.cwd(), "package.json"));
  const { createVitest } = await import(pathToFileURL(requireProject.resolve("vitest/node")).href);
  const observer = { ...watch, onTestRunEnd(modules, errors, reason) {
    endCount++;
    completion = { reason, unhandledErrorCount: errors.length, moduleCount: modules.length };
  } };
  const reporting = { name: "gwrk-authoritative-vitest-results", enforce: "post", config(config) {
    const configured = config.test?.reporters;
    const reporters = configured == null ? [] : Array.isArray(configured) ? configured : [configured];
    config.test = { ...config.test, reporters: [...reporters, "verbose", ["json", { outputFile: request.reportFile }], observer] };
  } };
  context = await createVitest("test", { root: process.cwd(), run: true, watch: false,
    ...(request.grepPattern === undefined ? {} : { testNamePattern: request.grepPattern })
  }, { plugins: [reporting] });
  const shutdownFailures = [];
  const recordFailure = (error) => { shutdownFailures.push(error); throw error; };
  const registerClose = context.onClose.bind(context);
  context.onClose = (callback) => registerClose(function (...args) {
    let result;
    try { result = callback.apply(this, args); } catch (error) { return recordFailure(error); }
    return result && typeof result.then === "function" ? result.catch(recordFailure) : result;
  });
  const observedClose = new WeakSet();
  const observeClose = (target) => {
    if (observedClose.has(target)) return;
    observedClose.add(target);
    const close = target.close.bind(target);
    let observed;
    target.close = () => {
      if (!observed) {
        try { observed = close().catch(recordFailure); } catch (error) { return recordFailure(error); }
      }
      return observed;
    };
  };
  const observeProjectClose = () => {
    for (const project of new Set([...context.projects, context.getRootProject()])) {
      observeClose(project);
      // Vite settles environment failures too; observe their public plugin container promise.
      for (const environment of Object.values(project.vite.environments)) observeClose(environment.pluginContainer);
    }
  };
  observeProjectClose();
  await context.start(request.filters);
  observeProjectClose();
  await context.close();
  closed = true;
  if (shutdownFailures.length) throw shutdownFailures[0];
  if (endCount !== 1 || !completion) throw new Error("Missing unique Vitest run completion");
  writeFileSync(request.completionFile, JSON.stringify({ ...completion, startResolved: true, closeResolved: true }));
  if (process.exitCode == null) process.exitCode = completion.reason === "passed" ? 0 : 1;
} catch (error) {
  console.error("Vitest producer failed before completion", error);
  process.exitCode = 2;
} finally {
  if (context && !closed) {
    try { await context.close(); } catch (error) {
      console.error("Vitest producer cleanup failed", error);
      process.exitCode = 2;
    }
  }
}
`;

/** Run a test command. If it stops because the Mac slept, run it once more. */
export function executeTestCommand(
  command: string,
  options: ExecSyncOptions,
  purpose?: TestExecutionPurpose,
): TestRunResult {
  const first = executeTestCommandOnce(command, options, purpose);
  const sleptMs = first.interruption?.sleptMs;
  if (!sleptMs) return first;
  logSleepRerun(sleptMs);
  return executeTestCommandOnce(command, options, purpose);
}

/** Each explicit producer owns an isolated, single-use result artifact. */
function executeTestCommandOnce(
  command: string,
  options: ExecSyncOptions,
  purpose?: TestExecutionPurpose,
): TestRunResult {
  if (purpose?.format !== "vitest-json")
    return executeCapturedTestCommand(command, options, purpose);
  let directory: string | undefined;
  try {
    directory = mkdtempSync(path.join(tmpdir(), "gwrk-vitest-result-"));
    const artifact = path.join(directory, "result.json");
    closeSync(
      openSync(
        artifact,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o600,
      ),
    );
    const invocation = invocationSchema.parse(purpose.vitest);
    const completion = path.join(directory, "completion.json");
    closeSync(
      openSync(
        completion,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o600,
      ),
    );
    const producer = path.join(directory, "gwrk-vitest-producer.mjs");
    const request = path.join(directory, "request.json");
    const stop = path.join(directory, "stop.json");
    // The wrapper stops first, because it can name the test and end its workers.
    const limitMs =
      options.timeout && options.timeout > 5_000
        ? options.timeout - 2_000
        : undefined;
    writeFileSync(producer, vitestProducerSource, { mode: 0o600, flag: "wx" });
    writeFileSync(
      request,
      JSON.stringify({
        ...invocation,
        cwd:
          typeof options.cwd === "object"
            ? fileURLToPath(options.cwd)
            : path.resolve(options.cwd ?? process.cwd()),
        reportFile: artifact,
        completionFile: completion,
        stopFile: stop,
        stopExitCode: GATE_TIMEOUT_EXIT_CODE,
        limitMs,
        stallMs: purpose.stallMs,
        stallGraceMs: purpose.stallGraceMs ?? 30_000,
      }),
      { mode: 0o600, flag: "wx" },
    );
    const reported = `pnpm exec node ${shellQuote(producer)} ${shellQuote(request)}`;
    return executeCapturedTestCommand(reported, options, purpose, {
      report: artifact,
      completion,
      stop,
    });
  } catch {
    const executionError = "Vitest result artifact is unavailable or invalid";
    return {
      testsRun: 0,
      passed: 0,
      failed: 0,
      ran: false,
      exitCode: 1,
      command,
      output: `${executionError}\nCommand: ${command}`,
      executionError,
    };
  } finally {
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
}

const vitestRunBanner = /^[ \t]*RUN[ \t]+v\d+\.\d+\.\d+[^\n]*$/m;
const failedVitestSuites =
  /^[ \t]*[⎯─━-]*[ \t]*Failed Suites[ \t]+([1-9]\d*)[ \t]*[⎯─━-]*[ \t]*$/m;

function summaryTotal(
  text: string,
): { failed: number; total: number } | undefined {
  const match = text.match(/^(.+?)\s+\((\d+)\)$/);
  if (!match) return undefined;
  let total = 0;
  let failed = 0;
  const seen = new Set<string>();
  for (const part of match[1].split(/\s*\|\s*/)) {
    const count = part.match(/^(\d+) (failed|passed|skipped|todo)$/);
    if (!count || seen.has(count[2])) return undefined;
    seen.add(count[2]);
    total += Number(count[1]);
    if (count[2] === "failed") failed = Number(count[1]);
  }
  return total === Number(match[2]) ? { failed, total } : undefined;
}

function completedVitestLoadReport(
  output: string,
):
  | { failedSuites: number; counts: ReturnType<typeof parseTestOutput> }
  | undefined {
  const clean = stripVTControlCharacters(output).trim();
  if (!vitestRunBanner.test(clean)) return undefined;
  const failed = clean.match(failedVitestSuites);
  if (!failed) return undefined;
  // Only the observed terminal Vitest frame and known wrapper cleanup may end it.
  const terminal = clean.match(
    /^[ \t]*Test Files[ \t]+([^\n]+)\n[ \t]*Tests[ \t]+([^\n]+)\n[ \t]*Start at[ \t]+\d{2}:\d{2}:\d{2}\n[ \t]*Duration[ \t]+\d+(?:\.\d+)?(?:ms|s)[ \t]+\([^()\n]*\)\s*(?:\[gwrk heavy\] slot \d+ released\s*)?$(?![\s\S])/m,
  );
  if (
    !terminal ||
    terminal.index === undefined ||
    terminal.index < (failed.index ?? 0)
  )
    return undefined;
  const files = summaryTotal(terminal[1].trim());
  const tests =
    terminal[2].trim() === "no tests"
      ? { failed: 0, total: 0 }
      : summaryTotal(terminal[2].trim());
  const failedSuites = Number(failed[1]);
  if (!files || !tests || failedSuites > files.failed) return undefined;
  return { failedSuites, counts: parseTestOutput(`Tests ${terminal[2]}`) };
}

const stopSchema = z.object({
  kind: z.enum(["stalled", "timeout"]),
  stuck: z.array(z.object({ file: z.string(), test: z.string().optional() })),
  partial: z.object({
    passed: countSchema,
    failed: countSchema,
    rest: z.array(z.string()),
  }),
});

interface ProcessEnd {
  code?: string;
  signal: string | null;
  exitStatus: number | null;
  elapsedMs: number;
  limitMs?: number;
}

const seconds = (ms: number) =>
  ms < 1_000 ? `${ms / 1_000} s` : `${Math.round(ms / 1_000)} s`;

function describeEnd(end: ProcessEnd): string {
  return [
    `signal ${end.signal ?? "none"}`,
    `exit status ${end.exitStatus ?? "none"}`,
    `elapsed ${seconds(end.elapsedMs)}`,
    `limit ${end.limitMs === undefined ? "none" : seconds(end.limitMs)}`,
  ].join(", ");
}

const outsideSignals = ["SIGHUP", "SIGINT", "SIGKILL", "SIGTERM"];
const outsideStatuses = [129, 130, 137, 143];

/** Tell a stopped run from one that failed on its own. */
function findInterruption(
  end: ProcessEnd,
  stopFile?: string,
): TestInterruption | undefined {
  const { code, ...details } = end;
  if (stopFile && end.exitStatus === GATE_TIMEOUT_EXIT_CODE) {
    try {
      return { ...details, ...stopSchema.parse(readOwnedJson(stopFile)) };
    } catch {
      // No stop record, so the suite itself exited with this status.
    }
  }
  if (code === "ETIMEDOUT") return { ...details, kind: "timeout" };
  if (
    !code &&
    (outsideSignals.includes(end.signal ?? "") ||
      outsideStatuses.includes(end.exitStatus ?? 0))
  )
    return { ...details, kind: "killed" };
  return undefined;
}

function describeInterruption(
  interruption: TestInterruption,
  stallMs?: number,
): string {
  const what = {
    stalled: `Test run stalled: no test finished for at least ${seconds(stallMs ?? 0)} (gate.testStallSeconds in .gwrkrc.json)`,
    timeout: "Test run stopped at its time limit",
    killed: "Test run killed from outside",
  }[interruption.kind];
  const stuck = (interruption.stuck ?? []).map(({ file, test }) =>
    test ? `${file}, at or after "${test}"` : file,
  );
  return `${what}: ${describeEnd(interruption)}${stuck.length ? `. Unfinished: ${stuck.join("; ")}` : ""}${interruption.sleptMs ? `. ${describeSleep(interruption.sleptMs)}` : ""}`;
}

/** Capture process failure separately from completed assertion results. */
function executeCapturedTestCommand(
  command: string,
  options: ExecSyncOptions,
  purpose?: TestExecutionPurpose,
  artifact?: { report: string; completion: string; stop: string },
): TestRunResult {
  let output: string;
  let exitCode = 0;
  let executionError: string | undefined;
  let processError:
    | {
        status?: number | null;
        signal?: string | null;
        code?: string;
        message?: string;
      }
    | undefined;
  const started = Date.now();
  try {
    // Merge stderr before execution without introducing a wrapper subshell.
    output = execSync(`exec 2>&1\n${command}`, {
      ...options,
      stdio: "pipe",
      maxBuffer: 16 * 1024 * 1024,
      killSignal: "SIGKILL",
    }).toString();
  } catch (err: unknown) {
    const error = err as typeof processError & {
      stdout?: Buffer | string;
      stderr?: Buffer | string;
    };
    output =
      `${error?.stdout?.toString() ?? ""}\n${error?.stderr?.toString() ?? ""}`.trim();
    processError = error ?? {};
    exitCode = processError.status ?? 1;
  }

  const end: ProcessEnd = {
    code: processError?.code,
    signal: processError?.signal ?? null,
    exitStatus: processError ? (processError.status ?? null) : 0,
    elapsedMs: Date.now() - started,
    limitMs: options.timeout,
  };
  const interruption = processError && findInterruption(end, artifact?.stop);
  if (interruption) {
    if (interruption.kind !== "killed")
      interruption.sleptMs = sleptSince(started);
    executionError = describeInterruption(interruption, purpose?.stallMs);
    return {
      testsRun: 0,
      passed: 0,
      failed: 0,
      ran: false,
      exitCode: exitCode || 1,
      command,
      output: `${output}\n${executionError}\nCommand: ${command}`.trim(),
      executionError,
      interruption,
    };
  }

  if (artifact) {
    let failures: TestFailure[] | undefined;
    const interrupted =
      processError &&
      (processError.status == null ||
        processError.signal ||
        processError.code ||
        exitCode >= 128);
    if (interrupted)
      executionError = `Test runner interrupted before validated Vitest completion${end.code ? ` (${end.code})` : ""}: ${describeEnd(end)}`;
    else {
      try {
        const result = readVitestArtifact(
          artifact.report,
          options.cwd?.toString() ?? process.cwd(),
        );
        const completion = completionSchema.parse(
          readOwnedJson(artifact.completion),
        );
        if (completion.unhandledErrorCount !== 0) {
          throw new Error(
            `Vitest reported ${completion.unhandledErrorCount} unhandled error(s)`,
          );
        }
        if (completion.reason === "interrupted") {
          throw new Error("Vitest completion reason is interrupted");
        }
        if (completion.moduleCount !== result.fileCount) {
          throw new Error(
            `Vitest moduleCount mismatch: completion=${completion.moduleCount}, report=${result.fileCount}`,
          );
        }
        if (completion.reason !== (result.success ? "passed" : "failed")) {
          throw new Error(
            `Vitest completion reason (${completion.reason}) conflicts with report success (${result.success})`,
          );
        }
        if (exitCode !== (result.success ? 0 : 1)) {
          throw new Error(
            `Vitest exitCode (${exitCode}) conflicts with report success (${result.success})`,
          );
        }
        if (
          result.failedSuites > 0 &&
          purpose?.purpose !== "initial-baseline"
        ) {
          failures = result.failures;
          executionError =
            "Test runner has suite-load failures; verification requires executable tests";
        } else {
          const {
            success: _success,
            fileCount: _fileCount,
            ...counts
          } = result;
          return {
            ...counts,
            ran: counts.testsRun > 0,
            exitCode,
            command,
            output,
          };
        }
      } catch (err) {
        const detail =
          err instanceof Error && err.message.trim() ? `: ${err.message}` : "";
        executionError = `Vitest result artifact is unavailable, inconsistent, or incomplete: ${describeEnd(end)}${detail}`;
      }
    }
    return {
      testsRun: 0,
      passed: 0,
      failed: 0,
      ran: false,
      exitCode: exitCode || 1,
      command,
      output: `${output}\n${executionError}\nCommand: ${command}`.trim(),
      executionError,
      ...(failures ? { failures } : {}),
    };
  }

  let counts = parseTestOutput(output);
  let failedSuites: number | undefined;
  const completedLoadReport = completedVitestLoadReport(output);
  const cleanOutput = stripVTControlCharacters(output);
  const hasLoadFailures =
    vitestRunBanner.test(cleanOutput) && failedVitestSuites.test(cleanOutput);
  const noTests = /No test files found|no tests (?:ran|collected)/i.test(
    output,
  );
  if (
    processError &&
    (processError.status == null ||
      processError.signal ||
      processError.code ||
      exitCode >= 128)
  ) {
    executionError = `Test runner interrupted: ${processError.code ?? processError.message ?? `exit ${exitCode}`} (${describeEnd(end)})`;
  } else if (/^#\s*cancelled\s+[1-9]\d*/m.test(output)) {
    executionError = "Test runner cancelled tests before completion";
  } else if (hasLoadFailures) {
    if (
      purpose?.purpose === "initial-baseline" &&
      exitCode === 1 &&
      completedLoadReport
    ) {
      failedSuites = completedLoadReport.failedSuites;
      counts = completedLoadReport.counts;
    } else {
      executionError =
        "Test runner has suite-load failures; verification requires executable tests";
    }
  } else if (
    exitCode !== 0 &&
    (!hasRecognizedTestSummary(output) || counts.failed === 0) &&
    !noTests
  ) {
    executionError = `Test runner exited ${exitCode} without completed failing-test results`;
  } else if (!hasRecognizedTestSummary(output) && !noTests) {
    executionError = "Test runner produced no recognized terminal summary";
  }

  if (executionError) {
    output = `${output}\n${executionError}\nCommand: ${command}`.trim();
    return {
      testsRun: 0,
      passed: 0,
      failed: 0,
      ran: false,
      exitCode: exitCode || 1,
      command,
      output,
      executionError,
    };
  }
  return {
    ...counts,
    ran: counts.testsRun > 0,
    exitCode,
    command,
    output,
    ...(failedSuites === undefined ? {} : { failedSuites }),
  };
}
