/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync, execSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  logCliError,
  logCliOutput,
  warnCli,
  writeScopedStdout,
} from "../adapters/cli/output-scope.js";
import {
  resolveReviewPlugin,
  validatePhaseScope,
} from "../plugins/review-plugin.js";

import {
  type TestFailure,
  buildDiagnosisPrompt,
  describeTestFailures,
  extractFixLines,
  extractOpenTaskErrors,
  hasTestGateFailure,
  outputEnd,
  recordTestGateFailure,
  stripTestGateFailure,
} from "../application/ship/index.js";
import {
  buildFeatureImplementationReport,
  parseDecisionIndexRows,
  renderFeatureReportMarkdown,
} from "../domain/feature-report.js";
import { buildGitHubDeepLinks } from "../domain/github-links.js";
import { analyzeTestBaseline } from "../domain/test-baseline.js";
import { WorkflowRuntime } from "../plugins/workflow-runtime.js";
import {
  type TaskDispatch,
  type TaskResult,
  dispatchToAgent,
} from "../utils/agent.js";
import { loadDevice } from "../utils/device.js";
import { extractFilePaths } from "../utils/file-extract.js";
import { type TaskGateResult, runTaskGate } from "../utils/gate-exec.js";
import {
  GATE_TIMEOUT_EXIT_CODE,
  GateTimeoutError,
  TestRunStoppedError,
  outputTail,
  testStallMs,
} from "../utils/gate-limit.js";
import { getPhaseVerificationGate } from "../utils/gate-quality.js";
import { runGate } from "../utils/gate-runner.js";
import {
  getCurrentBranch,
  getCurrentCommit,
  getDiffStats,
  isDirty,
  syncBranch,
} from "../utils/git.js";
import {
  describeSleep,
  logSleepRerun,
  sleptSince,
} from "../utils/mac-sleep.js";
import {
  assembleDigest,
  generateRunId,
  writeManifest,
} from "../utils/manifest.js";
import { startProgress } from "../utils/progress.js";
import {
  type Phase,
  type Task,
  loadTaskState,
  saveTaskState,
} from "../utils/state.js";
import { SUITE_LOCK_ENV, withSuiteLock } from "../utils/suite-lock.js";
import {
  discoverTestsForSources,
  listTestsTree,
} from "../utils/test-discovery.js";
import {
  getBuildCommand,
  getSourceExtension,
  getTestCommand,
  getTestExtension,
} from "../utils/toolchain-mapper.js";
import { appendFinding, findingsPath } from "./findings-ledger.js";
import { detectProfile } from "./profile-detector.js";
import { parseReturnedVerdict } from "./returned-verdict.js";
import {
  type ShipCiStatus,
  type ShipRunConfig,
  ShipStage,
  type ShipStageResult,
  type ShipState,
} from "./ship-types.js";
import { activatePhaseTests } from "./test-activator.js";
import {
  type TestRunResult,
  executeTestCommand,
  getTestResultFormat,
  isIntegrationTestCommand,
} from "./test-runner.js";

/**
 * Start the progress indicator shared by both spinner wrappers. Animates on a
 * terminal, heartbeats once a minute when stdout is redirected to a log.
 */
function startStageProgress(label: string) {
  return startProgress({
    label,
    write: (chunk) => writeScopedStdout(chunk),
    isTTY: process.stdout.isTTY === true,
    indent: "    ",
    frameMs: 150,
    formatElapsed: (seconds) => `${seconds}s`,
  });
}

/**
 * Run a synchronous blocking operation with a visible spinner.
 * Clears the spinner line on completion and prints the result.
 */
function withSpinner<T>(label: string, fn: () => T): T {
  const start = Date.now();
  const progress = startStageProgress(label);
  const settle = (mark: string) => {
    progress.stop();
    const elapsed = Math.floor((Date.now() - start) / 1000);
    writeScopedStdout(`    ${mark} ${label} (${elapsed}s)\n`);
  };

  try {
    const result = fn();
    settle("✓");
    return result;
  } catch (err) {
    settle("✗");
    throw err;
  }
}

/**
 * `withSpinner` for an awaited operation. Needed once the CI wait became async
 * to accommodate retry backoff — the sync version would resolve the promise
 * instantly and clear the spinner before the work finished.
 */
async function withSpinnerAsync<T>(
  label: string,
  fn: () => Promise<T>,
): Promise<T> {
  const start = Date.now();
  const progress = startStageProgress(label);
  const settle = (mark: string) => {
    progress.stop();
    const elapsed = Math.floor((Date.now() - start) / 1000);
    writeScopedStdout(`    ${mark} ${label} (${elapsed}s)\n`);
  };

  try {
    const result = await fn();
    settle("✓");
    return result;
  } catch (err) {
    settle("✗");
    throw err;
  }
}

/**
 * One phase carried by a pull request, as recorded in its body marker.
 *
 * `gate`/`review` are absent for phases recovered from a pre-marker PR title,
 * where the verdicts were never written down. Absent means "not recorded" —
 * never "passed".
 */
interface PrPhaseRecord {
  id: string;
  gate?: "PASS" | "FAIL";
  review?: "GO" | "NO-GO";
}

/** Machine-readable span marker, invisible in rendered markdown. */
const PR_MARKER = /<!-- gwrk:pr (.*?) -->/;

/**
 * The marker a review agent appends to a task description to record a blocking
 * finding — `REVIEW FAIL (code): …` / `REVIEW FAIL (uat): …`, the format the
 * review PROMPT.md files ask for.
 */
const REVIEW_FAIL_MARKER = "REVIEW FAIL (";

/** How many `REVIEW FAIL (` blocks a description carries. */
function countReviewFailBlocks(description: string | undefined): number {
  if (!description) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = description.indexOf(REVIEW_FAIL_MARKER, from);
    if (at === -1) return count;
    count++;
    from = at + REVIEW_FAIL_MARKER.length;
  }
}

/**
 * What a review dispatch raised, and through which channel it raised it.
 *
 * `revertSourceMutations()` discards everything the agent wrote except
 * tasks.json, so tasks.json holds every channel the agent has. Two exist:
 *
 * - **status flip** (`reopened`) — `completed` → `open`. What the VERDICT
 *   CHANNEL block in the scope context asks for.
 * - **description-only** (`descriptionOnly`) — a `REVIEW FAIL (` block appended
 *   while the status stayed put. What all four missed NO-GOs actually did, and
 *   what a status-only detector reads as silence.
 *
 * The verdict consults `all` and does not care which channel carried it; the
 * split exists so the console line can name the mechanism, since "the agent
 * ignored the prompt" and "the agent followed it" are different bugs.
 */
export interface ReviewFindings {
  /** Tasks the agent moved `completed` → `open` during this dispatch. */
  reopened: Set<string>;
  /**
   * Tasks that gained a `REVIEW FAIL (` block during this dispatch while their
   * status stayed where it was. Disjoint from `reopened`.
   */
  descriptionOnly: Set<string>;
  /** The union of both channels. This is what a verdict reads. */
  all: Set<string>;
}

/** A dispatch that raised nothing — also the shape returned on a read failure. */
function noReviewFindings(): ReviewFindings {
  return {
    reopened: new Set<string>(),
    descriptionOnly: new Set<string>(),
    all: new Set<string>(),
  };
}

/**
 * Errors that are GitHub's problem, not a verdict about the code.
 *
 * Run #2631 finished everything — both reviews, the PR, CI green in 9s — then
 * exited 1 on GitHub's own 502-class GraphQL error. These are worth another
 * attempt; a CI verdict never is, because retrying it doubles the wait and can
 * mask a genuine red.
 */
const TRANSIENT_GH_PATTERNS = [
  /Something went wrong while executing your query/i, // GraphQL 502-class
  /\bHTTP (50[0234])\b/, // 500/502/503/504
  /\b(Bad Gateway|Service Unavailable|Gateway Time-?out)\b/i,
  /secondary rate limit/i,
  /API rate limit exceeded/i,
  /\b(ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE)\b/,
  /socket hang up/i,
  /\bserver error\b/i,
];

function isTransientGhError(message: string): boolean {
  return TRANSIENT_GH_PATTERNS.some((re) => re.test(message));
}

/**
 * The environment failing, not the agent failing.
 *
 * A review that reports NO-GO is a verdict and must stand; retrying it would
 * re-roll a red into a green. A review that never got to report anything was
 * interrupted, and is worth another attempt. These patterns name the second
 * case only, so nothing here may match ordinary agent prose.
 *
 * Run #5471 lost 029 phase-03 to the first entry: the Mac slept on battery
 * 8m45s into CODE_REVIEW, having already committed IMPLEMENT and passed both
 * post-flight gates.
 */
const TRANSIENT_AGENT_PATTERNS = [
  /computer went to sleep/i, // host suspended mid-response
  /\b(ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE)\b/,
  /socket hang up/i,
  /connection (reset|closed) by peer/i,
  /\bHTTP (50[0234])\b/,
  /\b(Bad Gateway|Service Unavailable|Gateway Time-?out)\b/i,
  /\b(overloaded_error|rate_limit_error)\b/i,
];

function isTransientAgentFailure(result: {
  stdout?: string;
  stderr?: string;
}): boolean {
  const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  return TRANSIENT_AGENT_PATTERNS.some((re) => re.test(text));
}

/** Attempts after the first before a transient dispatch is allowed to fail. */
const AGENT_RETRY_DELAYS_MS = [5_000, 15_000, 30_000];

/**
 * `gh pr checks` exits 1 with this when the PR has no check runs at all. On a
 * PR created seconds ago that means "not registered yet", not "none exist".
 */
const CHECKS_ABSENT = /\bno checks reported\b/i;

/**
 * `gh pr checks --required` exits 1 with this when the base branch carries no
 * protection rule. A configuration fact, knowable immediately, never a race.
 */
const NO_REQUIRED_CHECKS = /\bno required checks reported\b/i;

/** How many times to re-query before accepting that a PR has no checks. */
const ABSENCE_POLL_ATTEMPTS = 8;

/** Delay between absence re-queries. Eight of these span two minutes. */
const ABSENCE_POLL_MS = 15_000;

/**
 * The agent's answer, whatever channel the adapter wrapped it in.
 *
 * ClaudeAdapter runs with `--output-format stream-json` unconditionally, so its
 * stdout is newline-delimited JSON events and the prose sits inside the
 * trailing `result` event. codex and agy write prose directly. A caller that
 * scans stdout for a line prefix sees nothing at all under stream-json, so
 * unwrap first and fall back to the raw text.
 */
import { unwrapStreamJson } from "../ports/agent-port.js";

function agentAnswerText(stdout: string): string {
  return unwrapStreamJson(stdout).text;
}

/** `phase-04` → `4`. */
function phaseNumOf(phaseId: string): string {
  return phaseId.replace("phase-", "").replace(/^0+/, "") || "0";
}

/**
 * Name the phases a PR carries: `Phase 4`, `Phases 1–4` when contiguous,
 * `Phases 1, 3, 4` when a merge or a skip broke the run.
 */
function prPhaseLabel(phases: PrPhaseRecord[]): string {
  const nums = phases
    .map((p) => Number(phaseNumOf(p.id)))
    .sort((a, b) => a - b);
  if (nums.length === 1) return `Phase ${nums[0]}`;
  const contiguous = nums.every((n, i) => i === 0 || n === nums[i - 1] + 1);
  return contiguous
    ? `Phases ${nums[0]}–${nums[nums.length - 1]}`
    : `Phases ${nums.join(", ")}`;
}

/**
 * Recover a span from a PR body written before the marker existed, so
 * upgrading gwrk mid-feature extends that PR instead of restarting its count.
 */
function inferSpanFromBody(body: string): PrPhaseRecord[] {
  const range = body.match(/Phases\s+(\d+)\s*[–-]\s*(\d+)/);
  if (range) {
    const [from, to] = [Number(range[1]), Number(range[2])];
    return Array.from({ length: to - from + 1 }, (_, i) => ({
      id: `phase-${String(from + i).padStart(2, "0")}`,
    }));
  }
  const list = body.match(/Phases\s+([\d,\s]+)/);
  if (list) {
    return list[1]
      .split(",")
      .map((n) => n.trim())
      .filter(Boolean)
      .map((n) => ({ id: `phase-${n.padStart(2, "0")}` }));
  }
  const single = body.match(/Phase\s+(\d+)/);
  return single ? [{ id: `phase-${single[1].padStart(2, "0")}` }] : [];
}

type ShipOrchestratorConfig = ShipRunConfig & {
  gitEnv?: NodeJS.ProcessEnv;
  verificationEnv?: NodeJS.ProcessEnv;
  explicitBackend?: string;
};

export class ShipOrchestrator extends EventEmitter {
  private config: ShipOrchestratorConfig;
  private state: ShipState;

  constructor(config: ShipOrchestratorConfig, state?: ShipState) {
    super();
    this.config = config;
    if (state) {
      this.state = state;
    } else {
      this.state = this.initializeState();
    }
  }

  private childOptions() {
    return {
      cwd: this.config.cwd,
      ...(this.config.gitEnv ? { env: this.config.gitEnv } : {}),
    };
  }

  private verificationOptions() {
    return {
      ...this.childOptions(),
      ...(this.config.verificationEnv
        ? { env: this.config.verificationEnv }
        : {}),
    };
  }

  private initializeState(): ShipState {
    return {
      stage: ShipStage.BRANCH_SETUP,
      iteration: 1,
      featureId: this.config.featureId,
      phaseId: this.config.phaseId,
      startedAt: new Date().toISOString(),
      runId: `ship-${this.config.featureId}-${Date.now()}`,
      backend: this.config.backend,
      failureContext: null,
    };
  }

  /** The branch to ship on. Defaults to feat/<featureId>. */
  private branchName(): string {
    return this.config.branchName ?? `feat/${this.config.featureId}`;
  }

  private getStatePath(): string {
    // State lives under stateRoot (defaults to cwd) so a worktree ship can keep
    // crash-recovery state in the primary checkout, surviving worktree teardown.
    return path.join(
      this.config.stateRoot ?? this.config.cwd,
      ".runs",
      `${this.config.featureId}_${this.config.phaseId}.state`,
    );
  }

  private persistState(): void {
    const statePath = this.getStatePath();
    const runsDir = path.dirname(statePath);
    if (!fs.existsSync(runsDir)) {
      fs.mkdirSync(runsDir, { recursive: true });
    }
    fs.writeFileSync(statePath, JSON.stringify(this.state, null, 2), "utf-8");
  }

  /** Expose final state for DB write-back by CLI wrapper. */
  public getResult(): {
    prNumber?: number;
    prUrl?: string;
    stage: ShipStage;
    gateResult?: "PASS" | "FAIL";
    reviewVerdict?: "GO" | "NO-GO";
    ciStatus?: ShipCiStatus;
    usage?: ShipState["usage"];
  } {
    return {
      prNumber: this.state.prNumber,
      prUrl: this.state.prUrl,
      stage: this.state.stage,
      gateResult: this.state.gateResult,
      reviewVerdict: this.state.reviewVerdict,
      ciStatus: this.state.ciStatus,
      usage: this.state.usage,
    };
  }

  public async run(): Promise<number> {
    const phaseNum = this.config.phaseId
      .replace("phase-", "")
      .replace(/^0+/, "");
    logCliOutput(
      `\n▸ ship ${this.config.featureId} Phase ${phaseNum} (Iteration ${this.state.iteration}/${this.config.maxIterations})`,
    );

    this.emit("ship:start", {
      featureId: this.config.featureId,
      phaseId: this.config.phaseId,
      runId: this.state.runId,
      backend: this.config.backend,
    });

    // Pre-flight branch verification for state resumptions
    if (
      this.state.stage !== ShipStage.BRANCH_SETUP &&
      this.state.stage !== ShipStage.DONE &&
      this.state.stage !== ShipStage.CIRCUIT_BREAK
    ) {
      const branchName = this.branchName();
      const currentBranch = getCurrentBranch(
        this.config.cwd,
        this.config.gitEnv,
      );
      const isDetachedOnTarget =
        currentBranch === "HEAD" && this.state.branchName === branchName;
      if (currentBranch !== branchName && !isDetachedOnTarget) {
        logCliOutput(
          `  ⚠ Resuming from state but currently on ${currentBranch}. Checking out ${branchName}...`,
        );
        try {
          execSync(`git checkout ${branchName}`, {
            ...this.childOptions(),
            stdio: "ignore",
          });
        } catch (err: unknown) {
          logCliError(
            `  ✗ Failed to checkout ${branchName}. Please checkout manually and retry.`,
          );
          return 1;
        }
      }
    }

    while (
      this.state.stage !== ShipStage.DONE &&
      this.state.stage !== ShipStage.CIRCUIT_BREAK
    ) {
      this.persistState();

      this.emit("ship:stage", {
        featureId: this.config.featureId,
        phaseId: this.config.phaseId,
        stage: this.state.stage,
        iteration: this.state.iteration,
      });

      let result: ShipStageResult;
      try {
        result = await this.runStage(this.state.stage);
      } catch (err: unknown) {
        if (!(err instanceof GateTimeoutError)) throw err;
        // The stage stays in the state file, so a re-run resumes at this gate.
        this.state.gateResult = "FAIL";
        result = {
          success: false,
          exitCode: err.exitCode,
          error: err.message,
        };
      }

      if (!result.success) {
        logCliOutput(
          `  \x1b[31m✗ ${this.state.stage}\x1b[0m — ${result.error}`,
        );
        this.emit("ship:failed", {
          featureId: this.config.featureId,
          phaseId: this.config.phaseId,
          stage: this.state.stage,
          error: result.error,
        });
        return result.exitCode;
      }

      if (result.nextStage) {
        this.state.stage = result.nextStage;
      } else {
        // Linear progression by default
        this.state.stage = this.getNextStage(this.state.stage);
      }
    }

    this.persistState();

    if (this.state.stage === ShipStage.DONE) {
      const sp_actual = this.calculateSpActual();
      const duration_ms = Date.now() - new Date(this.state.startedAt).getTime();

      const eventData = {
        featureId: this.config.featureId,
        phaseId: this.config.phaseId,
        sp_actual,
        duration_ms,
        evidence: `Completed via gwrk ship (Run ID: ${this.state.runId})`,
      };

      this.emit("plan:ship:complete", eventData);
      this.emit("ship:complete", eventData);

      // State file exists for crash recovery during a run. Once complete,
      // it's stale — delete it so the next invocation starts fresh.
      try {
        fs.unlinkSync(this.getStatePath());
      } catch {
        /* already gone */
      }

      return 0;
    }

    return 1;
  }

  private async runStage(stage: ShipStage): Promise<ShipStageResult> {
    switch (stage) {
      case ShipStage.BRANCH_SETUP:
        return this.stageBranchSetup();
      case ShipStage.ACTIVATE_TESTS:
        return this.stageActivateTests();
      case ShipStage.IMPLEMENT:
        return this.stageImplement();
      case ShipStage.BUILD_CHECK:
        return this.stageBuildCheck();
      case ShipStage.TEST_GATE:
        return this.stageTestGate();
      case ShipStage.DIAGNOSE:
        return this.stageDiagnose();
      case ShipStage.CODE_REVIEW:
        return this.stageCodeReview();
      case ShipStage.UAT_REVIEW:
        return this.stageUatReview();
      case ShipStage.PR_CI:
        return this.stagePrCi();
      default:
        throw new Error(`Unknown stage: ${stage}`);
    }
  }

  private calculateSpActual(): number {
    try {
      const featureDir = path.join(
        this.config.cwd,
        "specs",
        this.config.featureId,
      );
      const taskState = loadTaskState(featureDir);
      const phase = taskState.phases.find((p) => p.id === this.config.phaseId);
      if (!phase) return 0;
      return phase.tasks
        .filter((t) => t.status === "completed")
        .reduce((sum, t) => sum + (t.sp || 0), 0);
    } catch (e) {
      return 0;
    }
  }

  private async executeReviewWorkflow(
    workflowName: string,
    prompt: string,
  ): Promise<ShipStageResult> {
    const featureDir = path.join(
      this.config.cwd,
      "specs",
      this.config.featureId,
    );

    // 1. Snapshot tasks.json before review
    const beforeState = loadTaskState(featureDir);

    try {
      const result = await this.runNativeWorkflow(
        workflowName,
        prompt,
        "review",
      );
      if (result.status === "failure" || result.exitCode !== 0) {
        return {
          success: false,
          exitCode: result.exitCode || 1,
          error: `${workflowName} agent failed: ${result.errorType ?? result.exitCode}`,
        };
      }

      // 2. Post-dispatch validation (Snapshot-Diff-Revert)
      validatePhaseScope(
        this.config.cwd,
        this.config.featureId,
        this.config.phaseId,
        beforeState,
      );

      // 3. Discard review agent's source file mutations BEFORE reading verdict.
      //    Review agents in YOLO mode can modify source files (fixing imports,
      //    reformatting, etc.). These edits are often incomplete and can break
      //    the build. We revert first so gates run against the implementer's
      //    clean build, not a build contaminated by review agent edits.
      //    We preserve tasks.json (carries verdict state) but restore everything else.
      this.revertSourceMutations();

      // 4. Determine verdict from gates (not agent edits).
      //    Gate authority is one-way (ADR-007 §2.1 + 028 correction): a green gate
      //    closes a task the reviewer raised no finding against, and never a task
      //    it reproduced a defect on.
      //
      //    Advisory is not the same as discarded. Source mutations were just
      //    reverted, so tasks.json is the review agent's only surviving
      //    channel — through either door: a task it moved completed → open, or
      //    a `REVIEW FAIL (` block it appended and left on a completed task.
      //    Compute both before readVerdict, which rewrites the same file.
      const reviewFindings = this.detectReviewReopens(featureDir, beforeState);
      // Record every finding in the append-only ledger BEFORE readVerdict runs.
      // Ordering is load-bearing at both ends: after the revert, so this
      // dispatch's entries cannot be thrown away by it; before readVerdict, so
      // they are on disk even if gate execution later throws.
      this.recordFindings(featureDir, workflowName, reviewFindings);
      // 5. The returned JSON verdict, last and one-way (FR-010). It runs AFTER
      //    the gate + re-open computation on purpose: evidence is computed
      //    first and in full, and the agent's word is only ever allowed to
      //    tighten the result it arrived at.
      const verdict = this.ratchetOnReturnedVerdict(
        await this.readVerdict(reviewFindings),
        result.unwrappedStdout ?? result.stdout,
      );
      this.state.reviewVerdict = verdict;
      logCliOutput(
        `    ${workflowName}: ${verdict === "GO" ? "\x1b[32mGO\x1b[0m" : "\x1b[31mNO-GO\x1b[0m"}`,
      );

      if (verdict === "GO") {
        return { success: true, exitCode: 0 };
      }
      return this.handleNoGo(workflowName);
    } catch (err: unknown) {
      if (err instanceof GateTimeoutError) throw err;
      const rawMsg = err instanceof Error ? err.message : String(err);
      const msg = rawMsg.length > 300 ? `${rawMsg.substring(0, 300)}…` : rawMsg;
      logCliError(`  ${workflowName} dispatch error: ${msg}`);
      return {
        success: false,
        exitCode: 1,
        error: `${workflowName} dispatch failed: ${msg}`,
      };
    }
  }

  private getNextStage(stage: ShipStage): ShipStage {
    const stages = [
      ShipStage.BRANCH_SETUP,
      ShipStage.ACTIVATE_TESTS,
      ShipStage.IMPLEMENT,
      ShipStage.BUILD_CHECK,
      ShipStage.TEST_GATE,
      ShipStage.CODE_REVIEW,
      ShipStage.UAT_REVIEW,
      ShipStage.PR_CI,
      ShipStage.DONE,
    ];
    const currentIndex = stages.indexOf(stage);
    return stages[currentIndex + 1] || ShipStage.DONE;
  }

  /**
   * Refuse to start work that PR_CI could not push.
   *
   * PR_CI pushes at the very end, so a stale remote branch used to surface only
   * after the implement, code-review and UAT agents had all run — a rejected
   * `git push` discarding ~20 minutes of work. Every input is known now.
   *
   * Behind-only is recoverable and recovered here (fast-forward). Diverged is
   * not: choosing between the two histories is the operator's call, so stop and
   * say exactly what to run.
   *
   * @returns a failing stage result to abort with, or null to continue.
   */
  private ensurePushable(
    branchName: string,
    localRef: string = branchName,
  ): ShipStageResult | null {
    const remoteRef = `refs/remotes/origin/${branchName}`;
    const git = (cmd: string) =>
      execSync(cmd, { ...this.childOptions(), encoding: "utf-8" }).trim();

    try {
      // Refresh the remote-tracking ref explicitly; the ambient one may predate
      // another machine's push. A missing remote branch is the normal
      // first-ship case, so a failure here is not fatal.
      try {
        git(`git fetch origin +refs/heads/${branchName}:${remoteRef} --quiet`);
      } catch {
        /* no such remote branch, or offline — fall through to the check */
      }

      try {
        git(`git rev-parse --verify --quiet ${remoteRef}`);
      } catch {
        return null; // No remote counterpart: the first push creates it.
      }

      const behind = Number(
        git(`git rev-list --count ${localRef}..origin/${branchName}`) || "0",
      );
      if (behind === 0) return null;

      const ahead = Number(
        git(`git rev-list --count origin/${branchName}..${localRef}`) || "0",
      );

      if (ahead === 0) {
        logCliOutput(
          `  Branch ${branchName} is ${behind} commit(s) behind origin — fast-forwarding`,
        );
        git(`git merge --ff-only origin/${branchName}`);
        return null;
      }

      return {
        success: false,
        exitCode: 1,
        error: `Branch ${branchName} has diverged from origin/${branchName} (${ahead} local, ${behind} remote). PR_CI could not push, so the run is stopping now instead of after the agents have run.\n  Reconcile first, then re-run:\n    git merge origin/${branchName}        # keep both histories\n    git push origin --delete ${branchName} # or discard the stale remote branch`,
      };
    } catch (err: unknown) {
      // The check itself failing must not block a ship — PR_CI still guards the
      // push. Say so rather than proceeding silently.
      warnCli(
        `  ⚠ Could not compare ${branchName} with origin: ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
  }

  private async stageBranchSetup(): Promise<ShipStageResult> {
    logCliOutput("  ▸ BRANCH_SETUP");
    // FR-002: Dirty tree fail fast
    if (await isDirty(this.config.cwd, this.config.gitEnv)) {
      return {
        success: false,
        exitCode: 1,
        error: "Dirty working tree — commit or stash before shipping",
      };
    }

    const branchName = this.branchName();
    const currentBranch = getCurrentBranch(this.config.cwd, this.config.gitEnv);

    // Preserve the branch already assigned to this checkout.
    if (currentBranch === branchName) {
      logCliOutput(`  Branch ${branchName} — already checked out`);
      const pushable = this.ensurePushable(branchName);
      if (pushable) return pushable;
      this.state.branchName = branchName;
      if (this.state.iteration === 1) await this.captureTestBaseline();
      return { success: true, exitCode: 0 };
    }

    // Detached worktree: keep HEAD detached and check pushability against HEAD.
    if (currentBranch === "HEAD") {
      logCliOutput(
        `  Detached HEAD — shipping directly to ${branchName} without branch checkout`,
      );
      const pushable = this.ensurePushable(branchName, "HEAD");
      if (pushable) return pushable;
      this.state.branchName = branchName;
      if (this.state.iteration === 1) await this.captureTestBaseline();
      return { success: true, exitCode: 0 };
    }

    try {
      try {
        execFileSync(
          "git",
          [
            "checkout",
            "-b",
            branchName,
            "--no-track",
            this.config.baseRef ?? "HEAD",
          ],
          {
            ...this.childOptions(),
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (
          !message.includes("already exists") ||
          currentBranch !== (this.config.trunkBranch ?? "develop")
        )
          throw error;
        execFileSync(
          "git",
          [
            "merge-base",
            "--is-ancestor",
            this.config.baseRef ?? "HEAD",
            branchName,
          ],
          {
            ...this.childOptions(),
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        execFileSync("git", ["checkout", branchName], {
          ...this.childOptions(),
          stdio: ["ignore", "pipe", "pipe"],
        });
      }
      // Check stale remote history before dispatch.
      const pushable = this.ensurePushable(branchName);
      if (pushable) return pushable;
      this.state.branchName = branchName;
      if (this.state.iteration === 1) await this.captureTestBaseline();
      return { success: true, exitCode: 0 };
    } catch (err: unknown) {
      if (err instanceof GateTimeoutError) throw err;
      const msg = err instanceof Error ? err.message : String(err);

      return {
        success: false,
        exitCode: 1,
        error: `Failed to create feature branch: ${msg}`,
      };
    }
  }

  /**
   * ACTIVATE_TESTS: Un-skip phase-tagged tests before IMPLEMENT.
   * Tests generated by `define tests` for future phases use it.skip()
   * with a @phase N docblock. This stage activates tests for the
   * current phase so the agent sees them as RED (not skipped).
   */
  private async stageActivateTests(): Promise<ShipStageResult> {
    logCliOutput("  ▸ ACTIVATE_TESTS");
    const testFiles = await this.getPhaseTestFiles();
    if (testFiles.length === 0) {
      logCliOutput("  ⏭ no phase-scoped test files found");
      return { success: true, exitCode: 0 };
    }

    const { activated, files } = activatePhaseTests(
      this.config.cwd,
      this.config.phaseId,
      testFiles,
    );

    if (activated > 0) {
      logCliOutput(
        `  ✓ activated ${activated} test file(s): ${files.join(", ")}`,
      );
      try {
        execSync(
          `git add ${files.join(" ")} && git commit --author="$(git config user.name) <$(git config user.email)>" -m "chore: activate ${this.config.phaseId} tests"`,
          {
            ...this.childOptions(),
            stdio: "pipe",
            env: { ...(this.config.gitEnv ?? process.env), GWRK_SHIP: "1" },
          },
        );
      } catch {
        // Not fatal — files may already be tracked or no changes
      }

      // RED evidence (ADR-005 §10.2.3): the tests just activated for this phase
      // MUST fail before IMPLEMENT — that's what proves they exercise the
      // not-yet-built behavior. Recorded here as the precondition for a
      // meaningful GREEN at TEST_GATE.
      const red = await this.runTestSuite(files);
      if (red.executionError) {
        this.state.testExecutionFailure = red.output;
        return { success: false, exitCode: 1, error: red.executionError };
      }
      if (red.testsRun === 0) {
        // Liveness (ADR-005 §10.2.1): a test that never ran cannot be RED. A
        // suite that discovered nothing or all-cancelled must NO-GO here — not
        // pass vacuously — so the same hole TEST_GATE closes can't sneak in
        // through ACTIVATE_TESTS.
        logCliOutput(
          "  ✗ ACTIVATE_TESTS: activated tests executed 0 tests — cannot establish RED (ADR-005 §10.2.1)",
        );
        return {
          success: false,
          exitCode: 1,
          error:
            "Activated phase tests ran 0 tests — RED cannot be established (a test that cannot run cannot verify)",
        };
      }
      if (red.testsRun > 0 && red.failCount === 0) {
        logCliOutput(
          "  ✗ ACTIVATE_TESTS: activated tests PASS before implementation — not RED (ADR-005 §10.2.3)",
        );
        return {
          success: false,
          exitCode: 1,
          error:
            "Activated phase tests are not RED (they pass before implementation) — a test that cannot fail cannot verify",
        };
      }
      logCliOutput(
        `  ✓ RED: ${red.failCount} failing test(s) before implementation (${red.testsRun} ran)`,
      );
    } else {
      logCliOutput("  ⏭ all tests already active");
    }

    return { success: true, exitCode: 0 };
  }

  /**
   * Post-flight gate verification. Re-runs gates for all completed tasks
   * in the current phase. If any fail, re-opens the task and returns a
   * failure result. Returns null if all gates pass.
   */
  private async runPostFlightGates(
    featureDir: string,
  ): Promise<ShipStageResult | null> {
    const postFlightState = loadTaskState(featureDir);
    const postFlightPhase = postFlightState.phases.find(
      (p: Phase) => p.id === this.config.phaseId,
    );
    if (!postFlightPhase) return null;

    let reopenedCount = 0;
    let timeout: GateTimeoutError | undefined;
    // 026: a fenced Done-When compiles the same gateScript onto every task in a
    // phase — run each distinct gate once.
    const gateCache = new Map<string, TaskGateResult>();
    for (const task of postFlightPhase.tasks) {
      if (task.status !== "completed" || !task.gateScript) continue;

      // 026: one shared runner (convention file → gateScript-as-path → inline
      // `set -e`; hollow/unauthored rejected), identical to `gwrk gate`.
      let result = gateCache.get(task.gateScript);
      if (!result) {
        result = await runTaskGate(task, {
          featureDir,
          ...this.verificationOptions(),
        });
        gateCache.set(task.gateScript, result);
      }
      const gateLabel = result.gatePath;

      if (result.timedOut) {
        timeout ??= this.gateTimeout(task.id, result);
      } else if (!result.passed) {
        task.status = "open";
        task.completedAt = undefined;
        reopenedCount++;
        const tail = outputTail(result.output);
        logCliOutput(`  ✗ post-flight FAIL: ${task.id} — ${gateLabel}`);
        logCliOutput(`    output: ${tail}`);
        this.logFullGateOutput(task.id, result.output);
        const failNote = `\n\nPOST-FLIGHT GATE FAIL: ${gateLabel} exited non-zero.\n  OUTPUT: ${tail}`;
        task.description = (task.description || "") + failNote;
      } else {
        logCliOutput(`  ✓ post-flight PASS: ${task.id}`);
      }
    }
    if (reopenedCount > 0) {
      saveTaskState(featureDir, postFlightState);
      logCliOutput(
        `  ⚠ ${reopenedCount} task(s) failed post-flight gates${timeout ? "" : " — will retry"}`,
      );
      if (timeout) throw timeout;
      return {
        success: false,
        exitCode: 1,
        error: `Post-flight gate verification failed: ${reopenedCount} task(s) re-opened`,
      };
    }
    if (timeout) throw timeout;
    return null;
  }

  /**
   * Log a gate that hit its time limit and build the error that stops the run.
   * The task is left as it was: a timeout says nothing about the code.
   */
  private gateTimeout(id: string, result: TaskGateResult): GateTimeoutError {
    const reason = result.output.split("\n", 1)[0];
    logCliOutput(`  ✗ ${id} (${result.gatePath}): ${reason}`);
    this.logFullGateOutput(id, result.output);
    return new GateTimeoutError(`gate for ${id}: ${reason}`);
  }

  /** Save a failed gate's whole output beside the run state and name the file. */
  private logFullGateOutput(id: string, output: string): void {
    const file = path.join(
      path.dirname(this.getStatePath()),
      "gates",
      `${this.state.runId}-${this.state.stage}-i${this.state.iteration}-${id}.log`,
    );
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, output, "utf-8");
      logCliOutput(`    full output: ${file}`);
    } catch (err: unknown) {
      warnCli(
        `    ⚠ Could not save gate output: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  private async stageImplement(): Promise<ShipStageResult> {
    // FR-003: Pre-flight gate check
    const featureDir = path.join(
      this.config.cwd,
      "specs",
      this.config.featureId,
    );
    const taskState = loadTaskState(featureDir);
    const phase = taskState.phases.find(
      (p: Phase) => p.id === this.config.phaseId,
    );

    if (!phase) {
      return {
        success: false,
        exitCode: 1,
        error: `Phase ${this.config.phaseId} not found`,
      };
    }

    const openTasks = phase.tasks.filter((t: Task) => t.status === "open");
    if (openTasks.length === 0) {
      return { success: true, exitCode: 0, nextStage: ShipStage.BUILD_CHECK };
    }

    // A passing task gate cannot clear a review finding or a failed TEST_GATE.
    const tasksToDispatch = [];
    let repairRequired = false;
    for (const task of openTasks) {
      if (
        /^REVIEW(?:\/GATE DIVERGENCE| FINDING| FAIL)\b/m.test(
          task.description ?? "",
        ) ||
        hasTestGateFailure(task.description)
      ) {
        tasksToDispatch.push(task);
        repairRequired = true;
        continue;
      }
      const gatePath = path.join(featureDir, task.gateScript);
      if (fs.existsSync(gatePath)) {
        const gateResult = await runGate(gatePath, this.verificationOptions());
        if (gateResult.passed) {
          logCliOutput(`  ✓ pre-flight PASS: ${task.id}`);
          // Mark task as completed in state
          task.status = "completed";
          task.completedAt = new Date().toISOString();
        } else {
          tasksToDispatch.push(task);
        }
      } else {
        tasksToDispatch.push(task);
      }
    }

    if (tasksToDispatch.length === 0) {
      saveTaskState(featureDir, taskState);

      // POST-FLIGHT on pre-flight auto-complete path.
      // Pre-flight gates may be hollow (test -f) and auto-complete tasks
      // that haven't been implemented. Re-verify with full gate execution.
      const postFlightResult = await this.runPostFlightGates(featureDir);
      if (postFlightResult) return postFlightResult;

      return { success: true, exitCode: 0, nextStage: ShipStage.BUILD_CHECK };
    }

    try {
      const isRetry = repairRequired || this.state.iteration > 1;
      const prompt = isRetry
        ? this.buildRetryPrompt(tasksToDispatch)
        : this.buildInitialPrompt(tasksToDispatch);
      const taskIds = tasksToDispatch.map((t) => t.id).join(", ");
      logCliOutput(
        `  ▸ IMPLEMENT  ${isRetry ? `retry (${this.state.iteration}/${this.config.maxIterations})` : `${tasksToDispatch.length} task(s) (${taskIds})`}`,
      );
      const result = await this.runNativeWorkflow(
        "gwrk-implement",
        prompt,
        "implement",
      );

      if (result.exitCode === 0 && result.status !== "failure") {
        // Checkpoint: commit implementation work BEFORE code review.
        // revertSourceMutations() does `git checkout -- .` to undo review
        // agent edits. Without this commit, it wipes the implementation too.
        try {
          const porcelain = execSync("git status --porcelain", {
            ...this.childOptions(),
            encoding: "utf-8",
          }).trim();
          if (porcelain) {
            const phaseNum = this.config.phaseId
              .replace("phase-", "")
              .replace(/^0+/, "");
            execSync("git add -A", this.childOptions());
            execSync(
              `git commit --author="$(git config user.name) <$(git config user.email)>" -m "feat(${this.config.featureId}): implement Phase ${phaseNum}"`,
              {
                ...this.childOptions(),
                env: { ...(this.config.gitEnv ?? process.env), GWRK_SHIP: "1" },
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
            logCliOutput("    ✓ implementation committed");
          }
        } catch (commitErr: unknown) {
          warnCli(
            `    ⚠ Could not commit implementation: ${commitErr instanceof Error ? commitErr.message : commitErr}`,
          );
          // Non-fatal: proceed to code review with uncommitted changes
        }

        // POST-FLIGHT GATE VERIFICATION
        const postFlightResult = await this.runPostFlightGates(featureDir);
        if (postFlightResult) {
          // Post-flight failure → retry via same path as review NO-GO
          return this.handleNoGo("IMPLEMENT");
        }

        return { success: true, exitCode: 0 };
      }
      return {
        success: false,
        exitCode: result.exitCode || 1,
        error: `Agent implementation failed: ${result.errorType || "unknown"}`,
      };
    } catch (err: unknown) {
      if (err instanceof GateTimeoutError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      logCliError(`  IMPLEMENT dispatch error: ${msg}`);
      return {
        success: false,
        exitCode: 1,
        error: `IMPLEMENT dispatch failed: ${msg}`,
      };
    }
  }

  /**
   * BUILD_CHECK: Hard gate that verifies TypeScript compilation.
   * Runs after IMPLEMENT and before TEST_GATE. If `pnpm build` fails,
   * the iteration retries — preventing broken builds from reaching review.
   */
  private async stageBuildCheck(afterSleep = false): Promise<ShipStageResult> {
    logCliOutput("  ▸ BUILD_CHECK");

    // Resolve the project's build command from its profile/toolchain (ADR-005
    // §11 / 004 FR-022). null = no build toolchain (cold-start Node phase, or an
    // explicit toolchain.build:null) → skip the gate rather than assume pnpm.
    const profile = await detectProfile(this.config.cwd);
    const buildCommand = getBuildCommand(profile, this.config.cwd);
    if (!buildCommand) {
      logCliOutput("  ✓ build skipped (no build toolchain)");
      return { success: true, exitCode: 0, nextStage: ShipStage.TEST_GATE };
    }

    const started = Date.now();
    try {
      execSync(buildCommand, {
        ...this.verificationOptions(),
        stdio: "pipe",
        timeout: 60_000, // 60s — build should never take longer
      });
      logCliOutput("  ✓ build passed");
      return { success: true, exitCode: 0, nextStage: ShipStage.TEST_GATE };
    } catch (err: unknown) {
      // Capture both streams — tools write build errors to stdout as often as
      // stderr, and an empty capture leaves DIAGNOSE with nothing to work with.
      const e = err as { code?: string; stdout?: Buffer; stderr?: Buffer };
      const combined =
        `${e.stdout?.toString() ?? ""}\n${e.stderr?.toString() ?? ""}`.trim();
      if (e.code === "ETIMEDOUT") {
        const sleptMs = sleptSince(started);
        if (sleptMs && !afterSleep) {
          logSleepRerun(sleptMs);
          return this.stageBuildCheck(true);
        }
        throw new GateTimeoutError(
          `build stopped at its 60 s limit: ${buildCommand}${sleptMs ? `. ${describeSleep(sleptMs)}` : ""}\n${outputTail(combined)}`,
        );
      }
      const lastLines =
        combined.split("\n").slice(-15).join("\n") ||
        "(no build output captured)";
      logCliOutput(`  ✗ build FAILED:\n${lastLines}`);

      // Re-open tasks so the retry agent has work to do
      const featureDir = path.join(
        this.config.cwd,
        "specs",
        this.config.featureId,
      );
      const taskState = loadTaskState(featureDir);
      const phase = taskState.phases.find(
        (p: Phase) => p.id === this.config.phaseId,
      );
      if (phase) {
        for (const task of phase.tasks) {
          if (task.status === "completed") {
            task.status = "open";
            task.completedAt = undefined;
            task.description =
              `${task.description || ""}\n\nBUILD_CHECK FAILED:\n${lastLines}`.trim();
          }
        }
        saveTaskState(featureDir, taskState);
      }
      return this.handleNoGo("BUILD_CHECK");
    }
  }

  /**
   * TEST_GATE: Baseline comparison test verification.
   * Only triggers NO-GO if tests got WORSE than the baseline captured
   * at BRANCH_SETUP. Pre-existing RED tests don't block unrelated work.
   */
  private async stageTestGate(): Promise<ShipStageResult> {
    const result = await this.verifyPhaseTests();
    if (result.nextStage === ShipStage.CODE_REVIEW)
      this.updatePhaseTasks((task) => {
        if (!hasTestGateFailure(task.description)) return false;
        task.description = stripTestGateFailure(task.description);
        return true;
      });
    return result;
  }

  /** Change the phase's tasks and save them if any changed. */
  private updatePhaseTasks(change: (task: Task) => boolean): void {
    const featureDir = path.join(
      this.config.cwd,
      "specs",
      this.config.featureId,
    );
    try {
      const taskState = loadTaskState(featureDir);
      const phase = taskState?.phases.find(
        (p: Phase) => p.id === this.config.phaseId,
      );
      if (phase?.tasks.map(change).some(Boolean))
        saveTaskState(featureDir, taskState);
    } catch (err: unknown) {
      warnCli(
        `    ⚠ Could not update the phase's tasks: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Fail TEST_GATE with its cause on the phase's tasks. Without that, the tasks
   * stay closed, DIAGNOSE has nothing to read and the retry changes no code.
   */
  private failTestGate(summary: string, output: string): ShipStageResult {
    const detail = stripVTControlCharacters(output);
    logCliOutput(`  ✗ TEST_GATE: ${summary}\n${detail}`);
    this.updatePhaseTasks((task) => {
      task.status = "open";
      task.completedAt = undefined;
      task.description = recordTestGateFailure(
        task.description,
        summary,
        detail,
      );
      return true;
    });
    return this.handleNoGo("TEST_GATE");
  }

  private async verifyPhaseTests(): Promise<ShipStageResult> {
    logCliOutput("  ▸ TEST_GATE");
    this.state.testExecutionFailure = undefined;

    // ADR-005 §10.4 — a phase's integration Done-When targets (e.g. `make
    // test:auth`) run here under liveness, before the file-mapped suite.
    const integrationNoGo = await this.runIntegrationGate();
    if (integrationNoGo) return integrationNoGo;

    const phaseTestFiles = await this.getPhaseTestFiles();

    // ADR-005 §10.2.1 — Liveness: when a phase maps to test files, those tests
    // MUST actually execute and pass. A suite that discovered nothing or whose
    // tests all cancelled (testsRun === 0) is a FAIL, never "no regression".
    if (phaseTestFiles.length > 0) {
      logCliOutput(`    scoped to: ${phaseTestFiles.join(", ")}`);
      const r = await this.runTestSuite(phaseTestFiles);
      if (r.executionError) return this.rejectTestExecution(r);
      if (r.skipped) {
        logCliOutput("  ✓ tests skipped (no test toolchain)");
        return { success: true, exitCode: 0, nextStage: ShipStage.CODE_REVIEW };
      }
      if (r.testsRun === 0) {
        // The profile runner found no tests. Before NO-Going on liveness, check
        // whether the phase has an authored Done-When gate. A phase can map a
        // test file whose real runner is NOT the profile default — e.g. a
        // node:test suite run in Docker via `make test:db`, which `pnpm vitest
        // run` reports as 0 tests. The gate carries the correct runner, so run
        // it (parity with `gwrk gate`) rather than false-NO-Going a green phase.
        // If there is no authored gate, 0 tests is a genuine liveness fail.
        const phaseGate = this.getPhaseGate();
        if (phaseGate) {
          const gate = await this.runPhaseGate(phaseGate);
          if (gate.passed) {
            logCliOutput(
              `  ✓ TEST_GATE: Done-When gate passed (${this.config.phaseId}) — profile runner found 0 tests; verified via the phase gate`,
            );
            return {
              success: true,
              exitCode: 0,
              nextStage: ShipStage.CODE_REVIEW,
            };
          }
          return this.failTestGate(
            `Done-When gate failed for ${this.config.phaseId} ('${gate.offendingLine ?? gate.gatePath}')`,
            outputEnd(gate.output),
          );
        }
        return this.failTestGate(
          "phase tests executed 0 tests (none discovered / all cancelled) — not a pass",
          outputEnd(r.output),
        );
      }
      if (r.failCount > 0) {
        return this.failTestGate(
          `${r.failCount} failing test(s) in phase suite (${r.testsRun} ran)`,
          describeTestFailures(r.failures, r.failCount, r.output),
        );
      }
      logCliOutput(
        `  ✓ tests: ${r.passed} passed, 0 failed (${r.testsRun} ran)`,
      );

      const regression = await this.checkFullSuiteRegression();
      if (regression) return regression;

      return { success: true, exitCode: 0, nextStage: ShipStage.CODE_REVIEW };
    }

    // 025 Fix B (FR-004) — a test-less phase is a gate-only phase (schema /
    // migration / config): its verification IS its Done-When gate, not a test
    // runner. The canonical `#### Done When` fenced block compiles onto
    // task.gateScript (NOT phase.doneWhen, which is empty for the fenced form),
    // so read the phase's real gate from the compiled task state. Run it under
    // `set -e` (gate.ts:276 shape) and pass iff exit 0 — an honest verification
    // that replaces the weak no-regression baseline for gate-only phases.
    // Liveness (testsRun > 0) is NOT applied: a config gate asserts by exit code,
    // not test count. A test-less phase with NO real gate keeps the baseline pass
    // below (strengthen, never weaken).
    const phaseGate = this.getPhaseGate();
    if (phaseGate) {
      const gate = await this.runPhaseGate(phaseGate);
      if (gate.passed) {
        logCliOutput(
          `  ✓ TEST_GATE: Done-When gate passed (${this.config.phaseId})`,
        );
        return { success: true, exitCode: 0, nextStage: ShipStage.CODE_REVIEW };
      }
      return this.failTestGate(
        `Done-When gate failed for ${this.config.phaseId} ('${gate.offendingLine ?? gate.gatePath}')`,
        outputEnd(gate.output),
      );
    }

    const wholeSuite = await this.runTestSuite(phaseTestFiles);
    if (wholeSuite.skipped) {
      logCliOutput("  ✓ tests skipped (no test toolchain)");
      return { success: true, exitCode: 0, nextStage: ShipStage.CODE_REVIEW };
    }
    if (wholeSuite.executionError) return this.rejectTestExecution(wholeSuite);
    const { failCount, output } = wholeSuite;
    const baseline = this.state.testBaseline ?? 0;

    if (failCount === 0) {
      logCliOutput("  ✓ tests passed (0 failures)");
      return { success: true, exitCode: 0, nextStage: ShipStage.CODE_REVIEW };
    }
    if (failCount <= baseline) {
      logCliOutput(
        `  ✓ tests: ${failCount} failure(s) — baseline was ${baseline}, no regression`,
      );
      return { success: true, exitCode: 0, nextStage: ShipStage.CODE_REVIEW };
    }

    const regressionCount = failCount - baseline;
    return this.failTestGate(
      `${regressionCount} new failure(s) (${failCount} total, baseline ${baseline})`,
      describeTestFailures(wholeSuite.failures, failCount, output),
    );
  }

  /**
   * Run a phase's integration Done-When targets (e.g. `make test:auth`) as
   * executional gates under liveness (ADR-005 §10.4). A target that fails or
   * executes 0 tests is a NO-GO — an opaque wrapper that hides its structured
   * counts honest-fails rather than false-passing. Returns null when there are
   * no such targets or all pass.
   */
  private async runIntegrationGate(): Promise<ShipStageResult | null> {
    let doneWhen: string[] = [];
    try {
      const featureDir = path.join(
        this.config.cwd,
        "specs",
        this.config.featureId,
      );
      const taskState = loadTaskState(featureDir);
      const phase = taskState.phases.find(
        (p: Phase) => p.id === this.config.phaseId,
      );
      doneWhen = phase?.doneWhen ?? [];
    } catch {
      return null;
    }
    const commands = doneWhen.filter(isIntegrationTestCommand);
    if (commands.length === 0) return null;

    for (const cmd of commands) {
      logCliOutput(`    integration: ${cmd}`);
      const result = executeTestCommand(cmd, {
        ...this.verificationOptions(),
        timeout: 300_000,
      });
      this.stopOnInterruption(result);
      if (result.executionError) return this.rejectTestExecution(result);
      const { testsRun, passed, failed } = result;
      if (testsRun === 0) {
        return this.failTestGate(
          `integration target ran 0 tests (\`${cmd}\`) — liveness fail (ADR-005 §10.2.1)`,
          outputEnd(result.output),
        );
      }
      if (failed > 0) {
        return this.failTestGate(
          `${failed} failing in integration target \`${cmd}\` (${testsRun} ran)`,
          describeTestFailures(result.failures, failed, result.output),
        );
      }
      logCliOutput(
        `  ✓ integration: ${cmd} — ${passed} passed (${testsRun} ran)`,
      );
    }
    return null;
  }

  /** The current phase's executable verification gate, or null (see
   * {@link getPhaseVerificationGate}). Reads the compiled task state: the real
   * gate lives in task.gateScript (the fenced `#### Done When`), with a fallback
   * to prose-bullet phase.doneWhen. Null on any load failure. */
  private getPhaseGate(): string | null {
    try {
      const featureDir = path.join(
        this.config.cwd,
        "specs",
        this.config.featureId,
      );
      const taskState = loadTaskState(featureDir);
      const phase = taskState.phases.find(
        (p: Phase) => p.id === this.config.phaseId,
      );
      return phase ? getPhaseVerificationGate(phase) : null;
    } catch {
      return null;
    }
  }

  private async runPhaseGate(gateScript: string): Promise<TaskGateResult> {
    const result = await runTaskGate(
      { gateScript },
      {
        featureDir: path.join(this.config.cwd, "specs", this.config.featureId),
        ...this.verificationOptions(),
      },
    );
    if (result.timedOut) throw this.gateTimeout(this.config.phaseId, result);
    return result;
  }

  /** Run test suite, return failure count and output.
   *  When phaseTestFiles are available, runs only those files instead of
   *  the full suite. This prevents cross-phase RED test contamination.
   */
  private async runTestSuite(
    phaseTestFiles?: string[],
    initialBaseline = false,
  ): Promise<{
    failCount: number;
    testsRun: number;
    passed: number;
    output: string;
    skipped?: boolean;
    executionError?: string;
    failures?: TestFailure[];
  }> {
    const profile = await detectProfile(this.config.cwd);

    // Resolve the profile's test command. `null` = project declares no test
    // toolchain → skip (ADR-005 §11); the TEST_GATE stage turns this into a
    // GO-with-message rather than a testsRun==0 failure (Phase 05).
    const scoped = phaseTestFiles && phaseTestFiles.length > 0;
    const resolved = scoped
      ? getTestCommand(profile, phaseTestFiles)
      : getTestCommand(profile, []);
    if (resolved === null) {
      return {
        failCount: 0,
        testsRun: 0,
        passed: 0,
        output: "(no test toolchain — skipped)",
        skipped: true,
      };
    }
    let command = resolved;
    if (!scoped) {
      // Whole-suite run: drop the empty file list the mapper leaves behind.
      if (command.includes("vitest run")) command = "pnpm vitest run";
      else if (command.includes("jest")) command = "npx jest";
    }

    const format = getTestResultFormat(profile);
    const execute = (filters: string[], env?: NodeJS.ProcessEnv) => {
      const options = this.verificationOptions();
      return executeTestCommand(
        command,
        {
          ...options,
          ...(env ? { env: { ...(options.env ?? process.env), ...env } } : {}),
          // Include the verification wrapper's bounded 300-second capacity wait.
          timeout: scoped ? 360_000 : this.wholeSuiteLimitMs(Boolean(format)),
        },
        {
          purpose: initialBaseline ? "initial-baseline" : undefined,
          format,
          vitest: { filters },
          stallMs: format && testStallMs(this.config.cwd),
        },
      );
    };
    const runAll = (env?: NodeJS.ProcessEnv) =>
      this.finishStalledRun(execute(phaseTestFiles ?? [], env), (filters) =>
        execute(filters, env),
      );

    let result: TestRunResult;
    // The hosted worker has its own deadline, which has no room for a wait.
    if (scoped || this.config.wholeSuiteTimeoutMs) result = runAll();
    else {
      result = await withSuiteLock(
        this.config.cwd,
        {
          onWait: ({ pid, label }) =>
            logCliOutput(
              `    waiting for another repo-wide test run: process ${pid}, ${label}`,
            ),
        },
        async (held) => {
          const started = Date.now();
          const whole = runAll(held ? { [SUITE_LOCK_ENV]: "1" } : undefined);
          if (initialBaseline) this.state.fullSuiteMs = Date.now() - started;
          return whole;
        },
      );
    }
    return {
      failCount: result.failed + (result.failedSuites ?? 0),
      testsRun: result.testsRun,
      passed: result.passed,
      output: result.output,
      executionError: result.executionError,
      failures: result.failures,
    };
  }

  /**
   * The last-resort limit for a repo-wide run. A watched run stops on a stall
   * long before this. Any other runner gets three times its baseline time.
   */
  private wholeSuiteLimitMs(watched: boolean): number {
    if (this.config.wholeSuiteTimeoutMs) return this.config.wholeSuiteTimeoutMs;
    if (watched) return 1_800_000;
    return Math.max(600_000, 3 * (this.state.fullSuiteMs ?? 0));
  }

  /**
   * Finish a stalled run once: the stuck files alone, then the files that never
   * ran. A second stall, a time limit or an outside kill stops the ship.
   */
  private finishStalledRun(
    first: TestRunResult,
    execute: (filters: string[]) => TestRunResult,
  ): TestRunResult {
    const stall = first.interruption;
    if (stall?.kind !== "stalled" || !stall.stuck?.length || !stall.partial) {
      this.stopOnInterruption(first);
      return first;
    }
    logCliOutput(`  ⚠ ${first.executionError}`);
    this.logFullGateOutput("test-run-stalled", first.output);

    const total = { ...first, ...stall.partial, output: "" };
    const stuck = stall.stuck.map(({ file }) => file);
    for (const [label, files] of [
      ["stuck file(s) alone", stuck],
      ["file(s) the stall left unrun", stall.partial.rest],
    ] as const) {
      if (files.length === 0) continue;
      logCliOutput(`    rerunning ${files.length} ${label}`);
      const rerun = execute([...files]);
      this.stopOnInterruption(rerun);
      if (rerun.executionError) return rerun;
      total.passed += rerun.passed;
      total.failed += rerun.failed + (rerun.failedSuites ?? 0);
      total.output += `${rerun.output}\n`;
      total.failures = [...(total.failures ?? []), ...(rerun.failures ?? [])];
    }
    logCliOutput(
      `  ⚠ the stall did not repeat. Look for a missing time limit in: ${stuck.join(", ")}`,
    );
    return {
      ...total,
      testsRun: total.passed + total.failed,
      ran: total.passed + total.failed > 0,
      exitCode: total.failed > 0 ? 1 : 0,
      executionError: undefined,
      interruption: undefined,
    };
  }

  /** A stopped run says nothing about the code, so no agent gets it to fix. */
  private stopOnInterruption(result: TestRunResult): void {
    if (!result.interruption) return;
    this.logFullGateOutput("test-run", result.output);
    const baseline = this.state.fullSuiteMs;
    throw new TestRunStoppedError(
      `${result.executionError}${baseline ? `. The repo-wide suite took ${Math.round(baseline / 1000)} s at ship start` : ""}`,
      result.interruption.kind === "killed" ? 1 : GATE_TIMEOUT_EXIT_CODE,
    );
  }

  private rejectTestExecution(result: {
    executionError?: string;
    output: string;
    failures?: TestFailure[];
  }): ShipStageResult {
    this.state.testExecutionFailure = result.output;
    // A test file that cannot load is a code fault. Any other runner error is
    // not known to be one, so the tasks stay closed and only DIAGNOSE sees it.
    if (/suite-load failures/.test(result.executionError ?? ""))
      return this.failTestGate(
        result.executionError ?? "",
        describeTestFailures(
          result.failures,
          result.failures?.length ?? 0,
          result.output,
        ),
      );
    logCliOutput(`  ✗ TEST_GATE: ${result.executionError}\n${result.output}`);
    return this.handleNoGo("TEST_GATE");
  }

  /**
   * Extract test file paths from the current phase's task descriptions.
   * Returns paths like "src/commands/research.test.ts" found in task
   * titles/descriptions. Falls back to filesystem convention (co-located .test.ts).
   */
  private async getPhaseTestFiles(): Promise<string[]> {
    try {
      const profile = await detectProfile(this.config.cwd);
      const testExt = getTestExtension(profile);
      const sourceExt = getSourceExtension(profile);

      const featureDir = path.join(
        this.config.cwd,
        "specs",
        this.config.featureId,
      );
      const taskState = loadTaskState(featureDir);
      const phase = taskState.phases.find(
        (p: Phase) => p.id === this.config.phaseId,
      );
      if (!phase) return [];

      const mentionedTests: string[] = [];
      const sourceFiles: string[] = [];

      for (const task of phase.tasks) {
        const text = `${task.title} ${stripTestGateFailure(task.description)}`;
        for (const filePath of extractFilePaths(text)) {
          if (filePath.endsWith(testExt)) {
            mentionedTests.push(filePath);
          } else if (
            filePath.endsWith(sourceExt) ||
            filePath.endsWith(".js") ||
            filePath.endsWith(".ts")
          ) {
            sourceFiles.push(filePath);
          }
        }
      }

      // Discover covering tests: existing mentions, co-located, AND out-of-tree
      // tests/ suites (matched by source basename) — so the liveness gate can
      // actually run tests that live outside the source tree.
      return discoverTestsForSources({
        sourceFiles,
        mentionedTests,
        testExt,
        fileExists: (rel) => fs.existsSync(path.join(this.config.cwd, rel)),
        testsTreeFiles: listTestsTree(this.config.cwd),
        declaredTargets: phase.testTargets ?? [],
      });
    } catch {
      return [];
    }
  }

  /** Snapshot test failure count before IMPLEMENT touches anything. */
  private async captureTestBaseline(): Promise<void> {
    logCliOutput("  ▸ capturing test baseline...");
    const phaseTestFiles = await this.getPhaseTestFiles();
    if (phaseTestFiles.length > 0) {
      logCliOutput(`    scoped to: ${phaseTestFiles.join(", ")}`);
    }
    this.state.testBaseline = undefined;
    this.state.fullSuiteBaseline = undefined;
    const scoped = await this.runTestSuite(phaseTestFiles, true);
    if (scoped.executionError) {
      this.state.testExecutionFailure = scoped.output;
      throw new Error(scoped.output);
    }
    const { failCount } = scoped;
    this.state.testBaseline = failCount;
    logCliOutput(`  ✓ baseline: ${failCount} pre-existing failure(s)`);
    if (failCount > 0) {
      this.logBaselineDiagnostics(
        analyzeTestBaseline({
          failCount,
          failures: scoped.failures,
          output: scoped.output,
        }),
      );
    }

    // A second, whole-repo baseline. TEST_GATE compares against it to catch a
    // break this phase caused outside its own scope. With no scope the run
    // above already covered the repo, so reuse it rather than paying twice.
    if (phaseTestFiles.length === 0) {
      this.state.fullSuiteBaseline = failCount;
      return;
    }
    const whole = await this.runTestSuite([], true).catch((err: unknown) => {
      this.state.testBaseline = undefined;
      throw err;
    });
    if (whole.executionError) {
      this.state.testBaseline = undefined;
      this.state.testExecutionFailure = whole.output;
      throw new Error(whole.output);
    }
    this.state.fullSuiteBaseline = whole.skipped ? 0 : whole.failCount;
    logCliOutput(
      `  ✓ baseline: ${this.state.fullSuiteBaseline} pre-existing failure(s) repo-wide`,
    );
    if (!whole.skipped && whole.failCount > 0) {
      this.logBaselineDiagnostics(
        analyzeTestBaseline({
          failCount: whole.failCount,
          failures: whole.failures,
          output: whole.output,
        }),
      );
    }
  }

  private logBaselineDiagnostics(
    analysis: ReturnType<typeof analyzeTestBaseline>,
  ): void {
    if (analysis.sampleFiles.length > 0) {
      logCliOutput(
        `    failing files (first ${analysis.sampleFiles.length}): ${analysis.sampleFiles.join(", ")}`,
      );
    }
    for (const warning of analysis.warnings) {
      logCliOutput(`  ⚠ ${warning}`);
    }
  }

  /**
   * Catch a break the phase caused outside the suites it maps to.
   *
   * TEST_GATE's scoped run is the phase's own signal. CI is the repo's. A phase
   * that edits a shared file can pass the first and fail the second, and the run
   * only discovers it after PR_CI has pushed and waited on GitHub.
   *
   * 029 phase-02 added `todayLocal` to adr-scaffold.ts and imported it in
   * adr.ts, breaking a factory mock in adr-dispatch.test.ts. That file belongs
   * to phase-03, so the phase-02 gate never ran it: 69 passed at the gate, one
   * failed in CI.
   *
   * Only failures this phase INTRODUCED count. A suite already red when the
   * phase started is the branch's problem, and holding the phase for it would
   * make every phase after a breakage unshippable.
   *
   * Returns a NO-GO result, or null when there is no regression.
   */
  private async checkFullSuiteRegression(): Promise<ShipStageResult | null> {
    const baseline = this.state.fullSuiteBaseline;
    if (baseline === undefined) return null;

    const whole = await this.runTestSuite([]);
    if (whole.executionError) return this.rejectTestExecution(whole);
    if (whole.skipped || whole.testsRun === 0) return null;
    if (whole.failCount <= baseline) {
      logCliOutput(
        `  ✓ repo-wide: ${whole.failCount} failure(s), baseline ${baseline} — no regression outside the phase`,
      );
      return null;
    }

    const introduced = whole.failCount - baseline;
    logCliOutput(
      "    The phase's own tests pass. CI runs everything and would fail on these.",
    );
    return this.failTestGate(
      `${introduced} new failure(s) outside this phase's suites (${whole.failCount} repo-wide, baseline ${baseline})${baseline ? ". The list can include failures from before this phase" : ""}`,
      describeTestFailures(whole.failures, whole.failCount, whole.output),
    );
  }

  private async stageCodeReview(): Promise<ShipStageResult> {
    logCliOutput("  ▸ CODE_REVIEW");
    const plugin = await resolveReviewPlugin(this.config.cwd);

    // Scope code review to THIS phase's tasks only.
    // Without this, the review agent evaluates ALL code in the feature,
    // re-opens completed tasks from earlier phases, and creates an infinite
    // loop: pre-flight passes → no implement → review re-opens → circuit break.
    const featureDir = path.join(
      this.config.cwd,
      "specs",
      this.config.featureId,
    );
    const taskState = loadTaskState(featureDir);
    const phase = taskState.phases.find(
      (p: Phase) => p.id === this.config.phaseId,
    );
    const phaseTasks =
      phase?.tasks
        .map((t: Task) => `${t.id}: ${t.title} [${t.status}]`)
        .join("\n- ") || "No tasks";

    const steps = plugin.steps.code
      .filter((s) => !s.skip)
      .map((s) => `- ${s.title}: ${s.description}`)
      .join("\n");

    const scopedPrompt = [
      `Phase ${this.config.phaseId} Code Review`,
      "",
      `SCOPE CONSTRAINT: Only evaluate code changes made for THIS phase's tasks (${this.config.phaseId}).`,
      "Do NOT touch tasks belonging to any OTHER phase — not their status, not their descriptions.",
      "For a task in an earlier phase with issues: note it in your summary only, and leave its status alone.",
      "",
      // The verdict channel, stated where the agent cannot miss it. This block is
      // appended after PROMPT.md, so it is the last thing the agent reads — which is
      // why its predecessor ("note them in your summary but do NOT change its
      // status", unqualified by phase) silently disabled code review as a gate.
      // Every task in the current phase is `completed` by the time review runs, so
      // that sentence read as "never re-open anything" and four blocking findings
      // across runs #2727/#2728 were written down, committed, and discarded.
      `VERDICT CHANNEL: when you find a blocking defect in a task of THIS phase (${this.config.phaseId}),`,
      'set that task\'s status to "open" in tasks.json and append a REVIEW FAIL note.',
      "That status flip IS your NO-GO. The orchestrator reads it — not your prose, not your commit",
      "subject, not the verdict field of your JSON. A finding left on a completed task is discarded and",
      "the phase advances to UAT as if you had approved it.",
      "This holds even when the task's gate passes: a green gate over a defect you reproduced is a gate",
      "coverage hole, and re-opening the task is how you report it.",
      "",
      "Review Steps:",
      steps,
      "",
      "Phase tasks:",
      `- ${phaseTasks}`,
    ].join("\n");

    return this.executeReviewWorkflow(plugin.codeReviewWorkflow, scopedPrompt);
  }

  private async stageUatReview(): Promise<ShipStageResult> {
    logCliOutput("  ▸ UAT_REVIEW");
    const plugin = await resolveReviewPlugin(this.config.cwd);

    // Scope UAT prompt to phase-specific user stories.
    const featureDir = path.join(
      this.config.cwd,
      "specs",
      this.config.featureId,
    );
    const taskState = loadTaskState(featureDir);
    const phase = taskState.phases.find(
      (p: Phase) => p.id === this.config.phaseId,
    );
    const doneWhen = phase?.doneWhen?.join("\n- ") || "All tasks pass gates";

    const steps = plugin.steps.uat
      .filter((s) => !s.skip)
      .map((s) => `- ${s.title}: ${s.description}`)
      .join("\n");

    const scopedPrompt = [
      `Phase ${this.config.phaseId} UAT Review`,
      "",
      "SCOPE CONSTRAINT: Only evaluate user stories and requirements addressed by THIS phase.",
      "",
      "Review Steps:",
      steps,
      "",
      "Done When:",
      `- ${doneWhen}`,
    ].join("\n");

    return this.executeReviewWorkflow(plugin.uatReviewWorkflow, scopedPrompt);
  }

  /**
   * Findings the review agent registered during this run, by channel.
   *
   * `revertSourceMutations()` throws away everything the agent wrote except
   * tasks.json, so tasks.json is where a review agent registers a defect. Two
   * channels are read, and both are diffed against the pre-dispatch snapshot
   * rather than trusting the current file alone:
   *
   * - a task moved `completed` → `open` (a task already open before review
   *   carries no verdict — nobody may have implemented it yet);
   * - a `REVIEW FAIL (` block newly appended to a task's description (one
   *   already on disk belongs to an earlier iteration and must not re-fire).
   *
   * The description diff is **count-based, not presence-based**. Presence would
   * re-fire on the earlier iteration's block forever; a count also fires
   * correctly when a second finding lands on a description that already carried
   * one, which is the ordinary shape of iteration 2 of a NO-GO loop.
   */
  private detectReviewReopens(
    featureDir: string,
    beforeState: { phases: Phase[] },
  ): ReviewFindings {
    try {
      const after = loadTaskState(featureDir);
      const before = beforeState.phases.find(
        (p: Phase) => p.id === this.config.phaseId,
      );
      const now = after.phases.find((p: Phase) => p.id === this.config.phaseId);
      if (!before || !now) return noReviewFindings();

      const wasById = new Map<string, Task>(
        before.tasks.map((t: Task) => [t.id, t] as [string, Task]),
      );

      const findings = noReviewFindings();
      for (const task of now.tasks) {
        const was = wasById.get(task.id);
        if (task.status === "open" && was?.status === "completed") {
          findings.reopened.add(task.id);
        } else if (
          countReviewFailBlocks(task.description) >
          countReviewFailBlocks(was?.description)
        ) {
          // The agent wrote the defect down and left the status alone — the
          // exact shape of the four findings that reached GO anyway.
          findings.descriptionOnly.add(task.id);
        }
      }
      findings.all = new Set([
        ...findings.reopened,
        ...findings.descriptionOnly,
      ]);
      return findings;
    } catch {
      // An unreadable tasks.json is readVerdict's problem to report, not ours.
      return noReviewFindings();
    }
  }

  /**
   * Write every finding this dispatch raised into the append-only ledger.
   *
   * tasks.json is the channel the agent has; it is not a store of record. Its
   * `description` is rewritten wholesale by every later agent, and twice that
   * rewrite deleted a live finding outright (`48c3ea6`, `5b29881`). The ledger
   * is the copy that a later rewrite cannot reach — see
   * {@link appendFinding}.
   *
   * `text` is the description as it stands after the dispatch, which is where
   * the agent's own `REVIEW FAIL (` block lives. A status-flip finding on a
   * task with an empty description gets a synthesised line instead: an empty
   * `text` fails `FindingSchema`, and refusing to record a real finding because
   * the agent left the description blank would be the exact silence this
   * feature exists to remove.
   */
  private recordFindings(
    featureDir: string,
    workflowName: string,
    findings: ReviewFindings,
  ): void {
    if (findings.all.size === 0) return;

    const taskState = loadTaskState(featureDir);
    const phase = taskState.phases.find(
      (p: Phase) => p.id === this.config.phaseId,
    );
    const byId = new Map<string, Task>(
      (phase?.tasks ?? []).map((t: Task) => [t.id, t] as [string, Task]),
    );
    const stage = workflowName.includes("uat") ? "uat-review" : "code-review";
    const recordedAt = new Date().toISOString();

    for (const taskId of findings.all) {
      const description = byId.get(taskId)?.description?.trim();
      appendFinding(featureDir, {
        taskId,
        phaseId: this.config.phaseId,
        stage,
        text:
          description ||
          `REVIEW FINDING (${taskId}): raised by ${workflowName} with no description recorded.`,
        recordedAt,
      });
    }
  }

  /**
   * Read the verdict from task state after a review dispatch.
   *
   * NOT "any open task → NO-GO", which this comment used to claim and the code
   * has never done — a task can be open because nobody has implemented it yet.
   * The verdict comes from what this run can establish: each task's gate, and
   * the tasks the review agent re-opened. NO-GO if a gate fails, if a re-opened
   * task's gate passes anyway (a coverage hole), or if a re-opened task has no
   * gate at all. Otherwise GO.
   *
   * "Re-opened" is read through {@link ReviewFindings}, which carries both
   * channels a review agent has: the status flip the prompt asks for, and a
   * `REVIEW FAIL (` block appended to a description with the status left alone.
   * Every branch below consults `findings.all`; the `reopened`/`descriptionOnly`
   * split only decides which mechanism the console line names.
   */
  private async readVerdict(
    findings: ReviewFindings = noReviewFindings(),
  ): Promise<"GO" | "NO-GO"> {
    const featureDir = path.join(
      this.config.cwd,
      "specs",
      this.config.featureId,
    );
    const taskState = loadTaskState(featureDir);
    const phase = taskState.phases.find(
      (p: Phase) => p.id === this.config.phaseId,
    );
    if (!phase) return "NO-GO";

    if (findings.descriptionOnly.size > 0) {
      logCliOutput(
        `    ⚠ ${findings.descriptionOnly.size} finding(s) arrived as a REVIEW FAIL block with the task status left unchanged: ${[...findings.descriptionOnly].join(", ")}`,
      );
    }

    // Gate-driven verdict: run gates directly, don't trust agent edits.
    // Gate authority is one-way — see the "one-way" callout in
    // src/plugins/builtins/reviews/review-code-{cli,webapp}/PROMPT.md Step 2.
    // (The old citation here, "gates are truth, tasks.json status is bookkeeping",
    // was the doctrine that let a green gate close a reproduced defect.)
    // 026: run each task's gate through the shared runner. An INLINE gateScript
    // now actually executes — previously it was `join`ed to a path that never
    // exists and skipped, so the verdict was a vacuous GO for every real phase.
    // A shared phase gate runs once.
    let failedCount = 0;
    const divergentTasks: string[] = [];
    const ungatedFindings: string[] = [];
    const timedOutFindings: string[] = [];
    let timeout: GateTimeoutError | undefined;
    const gateCache = new Map<string, TaskGateResult>();
    for (const task of phase.tasks) {
      // Read before anything can `continue` past it. The gateless skip below
      // used to sit ABOVE this read, so a finding on a task with no gate — the
      // one case where review is the only verdict there will ever be — fell
      // into a vacuous GO.
      const hasFinding = findings.all.has(task.id);
      const mechanism = findings.descriptionOnly.has(task.id)
        ? "REVIEW FAIL block appended, status left unchanged"
        : "re-opened by review";

      if (!task.gateScript) {
        // No gate means no mechanical baseline, so the reviewer's judgement is
        // the only verdict this task will ever get. Skipping the task outright
        // — as this loop used to — threw that judgement away and returned a
        // vacuous GO. Common whenever a phase expresses Done-When as fenced
        // prose instead of per-task gates.
        if (hasFinding) {
          logCliOutput(
            `    ⚠ REVIEW FINDING: ${task.id} — ${mechanism}, and no gate covers it`,
          );
          ungatedFindings.push(task.id);
          // Materialise the finding as a status the rest of the loop can see:
          // DIAGNOSE only collects error context from OPEN tasks, so a
          // description-only finding left `completed` would be a NO-GO whose
          // cause the next stage never reads.
          task.status = "open";
          task.completedAt = undefined;
          task.description =
            `${task.description || ""}\n\nREVIEW FINDING (${task.id}, no gate, ${mechanism}):\nThe review agent raised a finding on this task and it has no gateScript, so nothing mechanical can confirm or refute the finding. Read the REVIEW FAIL note above, fix it, and add a gate that would catch it before completing.`.trim();
        }
        continue;
      }

      let gateResult = gateCache.get(task.gateScript);
      if (!gateResult) {
        gateResult = await runTaskGate(task, {
          featureDir,
          ...this.verificationOptions(),
        });
        gateCache.set(task.gateScript, gateResult);
      }
      if (gateResult.passed) {
        if (hasFinding) {
          // Green gate over a defect the reviewer reproduced. Completing the
          // task here is exactly what shipped 005 Phase 1 with a live bug while
          // the console read GO. Keep the finding: a passing gate covering a
          // review finding means the GATE has a coverage hole, and this is the
          // only moment the system can know that.
          logCliOutput(
            `    ⚠ REVIEW/GATE DIVERGENCE: ${task.id} — gate PASSES but review raised a finding (${mechanism})`,
          );
          divergentTasks.push(task.id);
          // Same reason as the gateless branch: the finding has to be visible
          // to DIAGNOSE, and a green gate must never close a task a reviewer
          // reproduced a defect on (ADR-007, one-way).
          task.status = "open";
          task.completedAt = undefined;
          task.description =
            `${task.description || ""}\n\nREVIEW/GATE DIVERGENCE (${task.id}, gate: ${task.gateScript}, ${mechanism}):\nThe review agent raised a finding on this task and its gate still passes, so the gate does not cover what review found. Add a test that fails on it, then fix, before completing.`.trim();
        } else if (task.status !== "completed") {
          task.status = "completed";
          task.completedAt = new Date().toISOString();
        }
      } else if (gateResult.timedOut) {
        timeout ??= this.gateTimeout(task.id, gateResult);
        if (hasFinding) {
          // The finding is real work whatever the gate would have said.
          timedOutFindings.push(task.id);
          task.status = "open";
          task.completedAt = undefined;
          task.description =
            `${task.description || ""}\n\nREVIEW FINDING (${task.id}, gate timed out, ${mechanism}):\nThe review agent raised a finding on this task and its gate hit the time limit, so the gate neither confirms nor refutes it. Fix what review found. Do not change code to address the timeout.`.trim();
        }
      } else {
        const tail = outputTail(gateResult.output);
        logCliOutput(`    ⚠ Gate FAILED: ${task.id} (${gateResult.gatePath})`);
        logCliOutput(`      exit: ${gateResult.exitCode}`);
        logCliOutput(`      output: ${tail}`);
        this.logFullGateOutput(task.id, gateResult.output);
        task.status = "open";
        task.completedAt = undefined;
        // Inject gate output so DIAGNOSE can analyze the failure
        task.description =
          `${task.description || ""}\n\nPOST-FLIGHT GATE FAIL (${task.id}, gate: ${task.gateScript}):\nexit: ${gateResult.exitCode}\n${tail}`.trim();
        failedCount++;
      }
    }

    // Persist reconciled state
    saveTaskState(featureDir, taskState);

    if (divergentTasks.length > 0) {
      this.state.reviewGateDivergence = divergentTasks;
      logCliOutput(
        `    ✗ ${divergentTasks.length} task(s) pass their gate but carry a review finding: ${divergentTasks.join(", ")}`,
      );
      logCliOutput(
        "      Treating as NO-GO. A green gate over a review finding is a gate coverage hole, not a cleared finding.",
      );
      return "NO-GO";
    }

    if (ungatedFindings.length > 0) {
      logCliOutput(
        `    ✗ ${ungatedFindings.length} task(s) carry a review finding with no gate to check them: ${ungatedFindings.join(", ")}`,
      );
      logCliOutput(
        "      Treating as NO-GO. An ungated task's review IS its verdict — there is nothing else to consult.",
      );
      return "NO-GO";
    }

    if (timedOutFindings.length > 0) {
      logCliOutput(
        `    ✗ ${timedOutFindings.length} task(s) carry a review finding and their gate timed out: ${timedOutFindings.join(", ")}`,
      );
      return "NO-GO";
    }

    if (timeout) throw timeout;

    if (failedCount > 0) {
      this.state.gateResult = "FAIL";
      const openTasks = phase.tasks.filter((t: Task) => t.status === "open");
      logCliOutput(
        `    ${openTasks.length} task(s) re-opened: ${openTasks.map((t) => t.id).join(", ")}`,
      );
      for (const task of openTasks) {
        if (task.description) {
          const firstLine = task.description.split("\n")[0].trim();
          logCliOutput(`      ${task.id}: ${firstLine}`);
        }
      }
      return "NO-GO";
    }
    this.state.gateResult = "PASS";
    return "GO";
  }

  /**
   * Let the review agent's returned JSON verdict tighten the computed one, and
   * only tighten it (FR-010).
   *
   * `computed` is what {@link readVerdict} established from evidence this run
   * can check: gates it ran itself, and findings the agent left in tasks.json.
   * That stays authoritative. The returned verdict is consulted afterwards for
   * the single case evidence cannot reach — run #2728 iteration 2, where the
   * agent said NO-GO in its structured output, wrote nothing to tasks.json, and
   * every gate passed. Before this, that verdict was read by nobody and the
   * console printed GO over it.
   *
   * The one-way shape is TC-006 and it is permanent. It is enforced upstream in
   * {@link parseReturnedVerdict}'s `"NO-GO" | undefined` return type rather than
   * by the early return below — a returned GO is not "ignored here", it is not
   * expressible. This function cannot loosen `computed` because it has nothing
   * to loosen it with.
   *
   * A parse that finds nothing returns `computed` untouched, and the parser
   * never throws, so unreadable agent output is not a new way for a run to die
   * (TC-002).
   */
  private ratchetOnReturnedVerdict(
    computed: "GO" | "NO-GO",
    stdout: string,
  ): "GO" | "NO-GO" {
    if (parseReturnedVerdict(stdout) !== "NO-GO") return computed;

    // Name the source, whichever way `computed` landed. When it is already
    // NO-GO the returned verdict changes nothing, but it is a second signal
    // saying the same thing — and an operator reading the log is better off
    // knowing the agent agreed than inferring it from a re-opened task alone.
    logCliOutput(
      '    ✗ RETURNED VERDICT: the review agent returned "verdict": "NO-GO" in its structured output',
    );
    if (computed === "NO-GO") return computed;

    // This is the one NO-GO with no failing gate and no re-opened task behind
    // it, so without this line there is nothing for an operator to act on.
    logCliOutput(
      "      Treating as NO-GO. Gates passed and no task carries a finding, so this verdict rests on the agent's returned output alone — read its summary for what it found.",
    );
    return "NO-GO";
  }

  /**
   * Discard source file mutations left by review agents.
   *
   * Review agents in YOLO mode can modify source files during review
   * (fixing imports, reformatting, removing non-null assertions, etc.).
   * These edits are often incomplete and can break the build.
   *
   * Strategy: `git checkout -- .` restores all tracked files to HEAD,
   * then re-apply tasks.json from disk (it was already saved by
   * validatePhaseScope and carries the verdict state we need).
   */
  private revertSourceMutations(): void {
    const featureDir = path.join(
      this.config.cwd,
      "specs",
      this.config.featureId,
    );
    const tasksJsonPath = path.join(featureDir, ".gwrk", "tasks.json");
    const ledgerPath = findingsPath(featureDir);

    // Snapshot tasks.json — this carries the review verdict and must be preserved
    let tasksJsonContent: string | null = null;
    try {
      tasksJsonContent = fs.readFileSync(tasksJsonPath, "utf-8");
    } catch {
      // No tasks.json to preserve — proceed with full restore
    }

    // Snapshot the findings ledger for the same reason, through the same
    // mechanism. `.gwrk/findings.jsonl` is not git-ignored, so while untracked
    // it is precisely what the `git clean -fd` below deletes — and the entries
    // at risk are EARLIER iterations', already on disk when this dispatch
    // reverts. Losing them would reintroduce D3 through a different door.
    let ledgerContent: string | null = null;
    try {
      ledgerContent = fs.readFileSync(ledgerPath, "utf-8");
    } catch {
      // No ledger yet — nothing recorded on this feature so far
    }

    try {
      // Restore all tracked files to HEAD state
      execSync("git checkout -- .", {
        ...this.childOptions(),
        stdio: ["ignore", "pipe", "pipe"],
      });

      // Remove any untracked files the review agent created
      execSync("git clean -fd --exclude=.runs/", {
        ...this.childOptions(),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      // Non-fatal: if git restore fails, the pre-commit hook will catch issues
      warnCli(
        `    ⚠ Could not revert review mutations: ${err instanceof Error ? err.message : err}`,
      );
      return;
    }

    // Restore tasks.json with review verdict state
    if (tasksJsonContent) {
      fs.writeFileSync(tasksJsonPath, tasksJsonContent, "utf-8");
    }

    // Restore the ledger. `git clean -fd` can take the whole `.gwrk/` directory
    // when nothing tracked remains in it, so recreate the parent before writing.
    if (ledgerContent) {
      fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
      fs.writeFileSync(ledgerPath, ledgerContent, "utf-8");
    }
  }

  /**
   * Render the PR body for every phase the PR carries, and append the span
   * marker the next phase reads back.
   *
   * Task checkboxes come from tasks.json, and each phase reports the verdicts
   * actually recorded for it — a phase recovered from a pre-marker PR says so
   * rather than borrowing this phase's GO.
   */
  private buildPrBody(
    title: string,
    carried: PrPhaseRecord[],
    taskState: { phases: Phase[] },
    prNumber?: number,
  ): string {
    const sections = carried
      .map((rec) => {
        const phase = taskState.phases.find((p: Phase) => p.id === rec.id);
        const tasks =
          phase?.tasks
            .map(
              (t: Task) =>
                `- [${t.status === "completed" ? "x" : " "}] ${t.title}`,
            )
            .join("\n") || "- See tasks.json for task list";
        const heading = phase?.title
          ? `### Phase ${phaseNumOf(rec.id)} — ${phase.title}`
          : `### Phase ${phaseNumOf(rec.id)}`;
        return `${heading}\n${tasks}\n\nGates: ${rec.gate ?? "not recorded"} · Review: ${rec.review ?? "not recorded"}`;
      })
      .join("\n\n");

    const preamble =
      carried.length > 1
        ? `Shipped by one \`gwrk ship\` run. Each phase below landed on this branch in sequence; this PR carries all ${carried.length}.`
        : "Shipped by `gwrk ship`.";

    const marker = `<!-- gwrk:pr ${JSON.stringify({ phases: carried })} -->`;

    // Gather structured feature report inputs (Spec 054 FR-001..FR-006)
    const remoteUrl = this.readOriginRemoteUrl();
    const branch = this.config.branchName ?? `feat/${this.config.featureId}`;
    const deepLinks = remoteUrl
      ? buildGitHubDeepLinks({
          remoteUrl,
          branch,
          featureId: this.config.featureId,
          prNumber,
        })
      : {
          repoUrl: "https://github.com/unknown/unknown",
          ...(prNumber
            ? {
                prUrl: `https://github.com/unknown/unknown/pull/${prNumber}`,
                prFilesUrl: `https://github.com/unknown/unknown/pull/${prNumber}/files`,
              }
            : {}),
          specUrl: `https://github.com/unknown/unknown/blob/${encodeURIComponent(branch)}/specs/${encodeURIComponent(this.config.featureId)}/spec.md`,
          planUrl: `https://github.com/unknown/unknown/blob/${encodeURIComponent(branch)}/specs/${encodeURIComponent(this.config.featureId)}/plan.md`,
        };

    const indexPath = path.join(
      this.config.cwd,
      ".gwrk",
      "decisions",
      "index.md",
    );
    let adrRows: ReturnType<typeof parseDecisionIndexRows> = [];
    try {
      if (fs.existsSync(indexPath)) {
        adrRows = parseDecisionIndexRows(fs.readFileSync(indexPath, "utf-8"));
      }
    } catch {
      adrRows = [];
    }

    const totalCommits = this.readFeatureCommitCount();
    const startedMs = Date.parse(this.state.startedAt ?? "");
    const durationMs = Number.isFinite(startedMs)
      ? Math.max(0, Date.now() - startedMs)
      : undefined;

    const notableFindings: string[] = [];
    try {
      const fPath = findingsPath(
        path.join(this.config.cwd, "specs", this.config.featureId),
      );
      if (fs.existsSync(fPath)) {
        const lines = fs
          .readFileSync(fPath, "utf-8")
          .split("\n")
          .filter(Boolean);
        for (const line of lines.slice(-5)) {
          const parsed = JSON.parse(line) as { text?: string };
          if (parsed.text) {
            notableFindings.push(parsed.text.split("\n")[0].slice(0, 180));
          }
        }
      }
    } catch {
      // Optional ledger — omit missing/corrupt lines
    }

    const passingGates = carried.filter((r) => r.gate === "PASS").length;
    const gateSummary =
      carried.length > 0
        ? `${passingGates}/${carried.length} phases passed`
        : "not recorded";
    const latestReview = carried[carried.length - 1]?.review;
    const verdict = latestReview === "GO" ? "GO" : (latestReview ?? "GO");

    const report = buildFeatureImplementationReport({
      featureId: this.config.featureId,
      verdict,
      gateSummary,
      generatedAt: new Date().toISOString(),
      phasesCompleted: carried.map((c) => c.id),
      totalCommits,
      durationMs,
      notableFindings,
      adrRows,
      deepLinks,
    });

    // Persist structured JSON report under specs/<feature>/.gwrk/runs/feature-report.json (ADR-003)
    try {
      const runsDir = path.join(
        this.config.cwd,
        "specs",
        this.config.featureId,
        ".gwrk",
        "runs",
      );
      fs.mkdirSync(runsDir, { recursive: true });
      fs.writeFileSync(
        path.join(runsDir, "feature-report.json"),
        `${JSON.stringify(report, null, 2)}\n`,
        "utf-8",
      );
    } catch {
      // Non-fatal in minimal test fixtures
    }

    const phaseDetails = `${preamble}\n\n${sections}`;
    return renderFeatureReportMarkdown(title, report, marker, phaseDetails);
  }

  private readOriginRemoteUrl(): string | null {
    try {
      const url = execFileSync(
        "git",
        ["config", "--get", "remote.origin.url"],
        {
          cwd: this.config.cwd,
          encoding: "utf-8",
          ...(this.config.gitEnv ? { env: this.config.gitEnv } : {}),
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 5_000,
        },
      ).trim();
      return url || null;
    } catch {
      return null;
    }
  }

  private readFeatureCommitCount(): number | undefined {
    try {
      const base = this.config.trunkBranch ?? "develop";
      const out = execFileSync(
        "git",
        ["rev-list", "--count", `${base}..HEAD`],
        {
          cwd: this.config.cwd,
          encoding: "utf-8",
          ...(this.config.gitEnv ? { env: this.config.gitEnv } : {}),
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 5_000,
        },
      ).trim();
      const count = Number.parseInt(out, 10);
      return Number.isInteger(count) && count >= 0 ? count : undefined;
    } catch {
      return undefined;
    }
  }

  /** Overridable in tests so the backoff does not slow the suite. */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Run a `gh pr checks` query, retrying only GitHub's own transient failures.
   *
   * Backoff is short because the caller is `--watch`, which already blocks for
   * minutes; the point is to survive a blip, not to wait out an outage.
   */
  private async checksWithRetry(
    prNumber: string,
    required: boolean,
  ): Promise<string> {
    const delays = [3000, 10000, 30000];
    let attempt = 0;

    for (;;) {
      try {
        return execSync(
          `gh pr checks "${prNumber}" --watch${required ? " --required" : ""} --interval 30`,
          {
            ...this.childOptions(),
            encoding: "utf-8",
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!isTransientGhError(msg) || attempt >= delays.length) throw err;
        const wait = delays[attempt];
        attempt++;
        logCliOutput(
          `    ⚠ GitHub returned a transient error — retrying in ${wait / 1000}s (${attempt}/${delays.length})`,
        );
        await this.sleep(wait);
      }
    }
  }

  /**
   * Block until the PR's CI is green, distinguishing three failures `gh pr
   * checks` reports through the same exit code:
   *
   *   absence      no check runs exist yet        → re-query
   *   none required  base branch is unprotected   → wait on ALL checks
   *   red          a check reported failure       → throw
   *
   *   required → absent? → re-query → none required? → ALL → none at all? → skip
   *
   * Absence is a race, not a verdict. PR_CI queries seconds after creating the
   * PR, before GitHub has registered the first run, and `--watch` exits rather
   * than waiting for one to appear. Only the last rung skips, and it says so.
   *
   * Widening a guard to treat absence as skippable would be worse than failing:
   * gwrk would green-light every PR whose checks are slow to register, which is
   * the vacuous-green class 026/027 exist to close.
   */
  private async waitForChecks(prNumber: string): Promise<void> {
    const check = (required: boolean) =>
      this.checksWithRetry(prNumber, required);

    for (let attempt = 1; ; attempt++) {
      try {
        await withSpinnerAsync("waiting for required CI", () => check(true));
        this.state.ciStatus = "passed";
        return;
      } catch (requiredErr: unknown) {
        const msg =
          requiredErr instanceof Error
            ? requiredErr.message
            : String(requiredErr);

        if (NO_REQUIRED_CHECKS.test(msg)) {
          logCliOutput(
            "    No required checks on the base branch — waiting on all checks instead.",
          );
          logCliOutput(
            "      (Add branch protection to make the required-check gate meaningful.)",
          );
          break;
        }

        // Anything else that is not absence is a real verdict.
        if (!CHECKS_ABSENT.test(msg)) {
          this.state.ciStatus = "failed";
          throw requiredErr;
        }

        if (attempt >= ABSENCE_POLL_ATTEMPTS) {
          logCliOutput(
            `    Still no check runs after ${attempt} queries — waiting on all checks instead.`,
          );
          break;
        }

        logCliOutput(
          `    No check runs registered yet — re-querying in ${ABSENCE_POLL_MS / 1000}s (${attempt}/${ABSENCE_POLL_ATTEMPTS}).`,
        );
        await this.sleep(ABSENCE_POLL_MS);
      }
    }

    try {
      await withSpinnerAsync("waiting for CI", () => check(false));
      this.state.ciStatus = "passed";
    } catch (anyErr: unknown) {
      const msg = anyErr instanceof Error ? anyErr.message : String(anyErr);
      if (CHECKS_ABSENT.test(msg)) {
        logCliOutput("  No CI checks configured — skipping CI wait.");
        this.state.ciStatus = "skipped";
        return;
      }
      this.state.ciStatus = "failed";
      throw anyErr; // Re-throw real CI failures
    }
  }

  private async stagePrCi(): Promise<ShipStageResult> {
    logCliOutput("  ▸ PR_CI");
    const branchName = this.state.branchName;
    const specName = this.config.featureId;

    // Write pre-PR execution manifest so the PR commit carries it for remote harvest.
    // Fail closed before committing or pushing so partial state never reaches origin (FR-009).
    try {
      const featureDir = path.join(
        this.config.cwd,
        "specs",
        this.config.featureId,
      );
      if (fs.existsSync(featureDir)) {
        const finishedAt = new Date().toISOString();
        const durationS = Math.max(
          0,
          Math.round(
            (Date.now() - new Date(this.state.startedAt).getTime()) / 1000,
          ),
        );
        const gitCommit =
          getCurrentCommit(this.config.cwd, this.config.gitEnv) || "unknown";
        const gitBranch =
          branchName ||
          getCurrentBranch(this.config.cwd, this.config.gitEnv) ||
          "unknown";
        const diff = getDiffStats(
          this.config.cwd,
          `${gitCommit}~1`,
          this.config.gitEnv,
        ) ?? { filesChanged: 0, linesAdded: 0, linesDeleted: 0 };
        const phaseNum = this.config.phaseId
          .replace("phase-", "")
          .replace(/^0+/, "");
        const device = loadDevice();
        let digest: string[] = [];
        try {
          digest =
            assembleDigest(
              path.join(
                this.config.cwd,
                ".runs",
                `${this.config.featureId}_p${phaseNum}.events`,
              ),
            ) ?? [];
        } catch {
          digest = [];
        }

        writeManifest(featureDir, {
          runId: generateRunId(
            this.state.startedAt,
            "ship",
            this.config.phaseId,
          ),
          feature: this.config.featureId,
          phase: this.config.phaseId,
          command: "ship",
          agent: this.config.backend,
          model: this.config.selectedModel || "unknown",
          ...(device?.id ? { deviceId: device.id } : {}),
          ...(device?.hostname ? { hostname: device.hostname } : {}),
          ...(this.state.usage ? { usage: this.state.usage } : {}),
          startedAt: this.state.startedAt,
          finishedAt,
          durationS,
          exitCode: 0,
          attempt: this.state.iteration,
          gateResult: this.state.gateResult ?? "PASS",
          reviewVerdict: this.state.reviewVerdict ?? "GO",
          filesChanged: diff.filesChanged,
          linesAdded: diff.linesAdded,
          linesDeleted: diff.linesDeleted,
          gitCommit,
          gitBranch,
          digest,
        });
      }
    } catch (manifestErr: unknown) {
      const msg =
        manifestErr instanceof Error
          ? manifestErr.message
          : String(manifestErr);
      return {
        success: false,
        exitCode: 1,
        error: `Pre-PR execution manifest write failed: ${msg}`,
      };
    }

    // ── Git housekeeping: commit any uncommitted changes and push ──
    // Review agents may modify files via native tools without committing.
    // The orchestrator must own this boundary deterministically.
    const isDetachedHead =
      getCurrentBranch(this.config.cwd, this.config.gitEnv) === "HEAD";
    try {
      const porcelain = execSync("git status --porcelain", {
        ...this.childOptions(),
        encoding: "utf-8",
      }).trim();

      if (porcelain) {
        const changeCount = porcelain.split("\n").length;
        logCliOutput(`    committing ${changeCount} change(s)`);
        execSync("git add -A", this.childOptions());
        const phaseNum = this.config.phaseId
          .replace("phase-", "")
          .replace(/^0+/, "");
        withSpinner("running pre-commit checks", () =>
          execSync(
            `git commit -m "chore(${this.config.featureId}): pre-PR cleanup (Phase ${phaseNum})"`,
            {
              ...this.childOptions(),
              env: { ...(this.config.gitEnv ?? process.env), GWRK_SHIP: "1" },
              stdio: ["ignore", "pipe", "pipe"],
            },
          ),
        );
      }

      // Always push — branch may not be on remote yet, or have unpushed commits
      const pushTarget = branchName ?? this.branchName();
      const pushRefspec = isDetachedHead
        ? `HEAD:refs/heads/${pushTarget}`
        : pushTarget;
      withSpinner(`pushing ${pushTarget}`, () =>
        execSync(`git push -u origin ${pushRefspec}`, {
          ...this.childOptions(),
          stdio: ["ignore", "pipe", "pipe"],
        }),
      );

      // Update local ref after a detached push only when no worktree owns it.
      if (isDetachedHead && pushTarget) {
        let worktreeListOutput = "";
        try {
          worktreeListOutput = String(
            execSync("git worktree list --porcelain", {
              ...this.childOptions(),
              encoding: "utf-8",
              stdio: ["ignore", "pipe", "pipe"],
            }) ?? "",
          );
        } catch {
          worktreeListOutput = "";
        }
        const targetRef = `refs/heads/${pushTarget}`;
        let ownedByWorktree = false;
        for (const block of worktreeListOutput.split("\n\n")) {
          for (const line of block.trim().split("\n")) {
            if (line.trim() === `branch ${targetRef}`) {
              ownedByWorktree = true;
              break;
            }
          }
          if (ownedByWorktree) break;
        }
        if (!ownedByWorktree) {
          execSync(`git update-ref ${targetRef} HEAD`, {
            ...this.childOptions(),
            stdio: ["ignore", "pipe", "pipe"],
          });
        }
      }
    } catch (gitErr: unknown) {
      const msg = gitErr instanceof Error ? gitErr.message : String(gitErr);
      return {
        success: false,
        exitCode: 1,
        error: `Pre-PR git housekeeping failed: ${msg}`,
      };
    }

    try {
      // Check for existing PR
      const prListRaw = withSpinner("checking for existing PR", () =>
        execSync(
          `gh pr list --head "${branchName}" --base "${this.config.trunkBranch ?? "develop"}" --json number --jq '.[0].number'`,
          { ...this.childOptions(), encoding: "utf-8" },
        ).trim(),
      );

      let prNumber =
        prListRaw !== "null" && prListRaw !== "" ? prListRaw : null;

      // ── PR identity ──
      // `gwrk ship <feature>` ships every open phase on one branch (FR-013)
      // and runs PR_CI per phase, so phases 2..N land on the PR phase 1 opened.
      // The contract scopes the PR to the RUN (contracts/pr.md), so reusing it
      // is right — but its title and body must name every phase it carries,
      // not just whichever phase created it.
      //
      // The span lives in a body marker rather than ShipState: state is
      // per-phase (.runs/<feature>_<phase>.state) and cannot cross phases, and
      // reading it back off the PR also survives crash-resume and the
      // re-minting that follows a mid-feature merge closing the previous PR.
      const featureDir = path.join(
        this.config.cwd,
        "specs",
        this.config.featureId,
      );
      const taskState = loadTaskState(featureDir);
      const formattedSpec = specName.replace(/^\d+-/, "");

      // PR_CI is only reached once the gate passed and both reviews returned
      // GO, and both fields are overwritten on every attempt — so these are
      // this phase's real, current verdicts.
      const thisPhase: PrPhaseRecord = {
        id: this.config.phaseId,
        gate: this.state.gateResult ?? "PASS",
        review: this.state.reviewVerdict ?? "GO",
      };

      let carried: PrPhaseRecord[] = [];
      if (prNumber) {
        let existingBody = "";
        try {
          existingBody = execSync(
            `gh pr view ${prNumber} --json body --jq '.body'`,
            { ...this.childOptions(), encoding: "utf-8" },
          ).trim();
        } catch {
          /* best-effort — an unreadable body just restarts the span */
        }
        const marker = existingBody.match(PR_MARKER);
        if (marker) {
          try {
            carried = JSON.parse(marker[1]).phases ?? [];
          } catch {
            /* corrupt marker — fall back to the title */
          }
        }
        if (carried.length === 0) carried = inferSpanFromBody(existingBody);
      }
      // Re-shipping a phase updates its record rather than double-listing it.
      carried = carried.filter((p) => p.id !== thisPhase.id);
      carried.push(thisPhase);
      carried.sort(
        (a, b) => Number(phaseNumOf(a.id)) - Number(phaseNumOf(b.id)),
      );

      const prTitle = `feat(${formattedSpec}): ${prPhaseLabel(carried)}`;
      const parsedPrNumber = prNumber ? Number(prNumber) : undefined;
      const prBody = this.buildPrBody(
        prTitle,
        carried,
        taskState,
        parsedPrNumber,
      );
      const prBodyPath = path.join("/tmp", `gwrk-pr-body-${Date.now()}.md`);
      fs.writeFileSync(prBodyPath, prBody, "utf-8");

      if (prNumber) {
        // Keep the PR honest about its contents as each phase lands.
        try {
          withSpinner(
            `updating PR #${prNumber} → ${prPhaseLabel(carried)}`,
            () =>
              execSync(
                `gh pr edit ${prNumber} --title "${prTitle}" --body-file "${prBodyPath}"`,
                { ...this.childOptions(), encoding: "utf-8" },
              ),
          );
        } catch (editErr: unknown) {
          // A stale title is not worth failing a green phase over.
          const editMsg =
            editErr instanceof Error ? editErr.message : String(editErr);
          warnCli(`    ⚠ Could not update PR #${prNumber}: ${editMsg}`);
        }
      }

      if (!prNumber) {
        let createOutput: string;
        try {
          const headFlag =
            isDetachedHead && branchName ? ` --head "${branchName}"` : "";
          createOutput = withSpinner("creating PR", () =>
            execSync(
              `gh pr create --title "${prTitle}" --body-file "${prBodyPath}" --base "${this.config.trunkBranch ?? "develop"}"${headFlag}`,
              { ...this.childOptions(), encoding: "utf-8" },
            ),
          );
        } catch (createErr: unknown) {
          const createMsg =
            createErr instanceof Error ? createErr.message : String(createErr);
          if (
            createMsg.includes("No commits between") ||
            createMsg.includes("same as base branch")
          ) {
            logCliOutput("    No diff between branches. No merge performed.");
            return { success: true, exitCode: 0, nextStage: ShipStage.DONE };
          }
          throw createErr;
        }

        const match = createOutput.match(/pull\/(\d+)/);
        if (match) {
          prNumber = match[1];
        }
      }

      if (prNumber) {
        this.state.prNumber = Number(prNumber);
        this.state.prUrl = "";
        try {
          this.state.prUrl = execSync(
            `gh pr view ${prNumber} --json url --jq '.url'`,
            { ...this.childOptions(), encoding: "utf-8" },
          ).trim();
        } catch {
          /* best-effort URL resolution */
        }
        logCliOutput(`    PR #${prNumber} ready`);
        // gh pr checks blocks until finished, returning non-zero if failed.
        // If no required checks are configured, treat as pass.
        await this.waitForChecks(prNumber);
        return { success: true, exitCode: 0, nextStage: ShipStage.DONE };
      }

      return {
        success: false,
        exitCode: 1,
        error: "Could not determine PR number.",
      };
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        success: false,
        exitCode: 1,
        error: `PR/CI step failed: ${msg}`,
      };
    }
  }

  /**
   * Build the prompt for a first-attempt implementation.
   */
  private buildInitialPrompt(tasks: Task[]): string {
    const featureDir = path.join(
      this.config.cwd,
      "specs",
      this.config.featureId,
    );
    const planPath = path.join(featureDir, "plan.md");
    let planContext = "";

    if (fs.existsSync(planPath)) {
      try {
        const plan = fs.readFileSync(planPath, "utf-8");
        if (plan) {
          const phaseNum = this.config.phaseId
            .replace("phase-", "")
            .replace(/^0+/, "");
          const phaseRegex = new RegExp(
            `### Phase ${phaseNum}[:\\s].*?(?=### Phase|$)`,
            "s",
          );
          const phaseSection = plan.match(phaseRegex)?.[0] || "";
          if (phaseSection) {
            planContext = `\n\nIMPLEMENTATION PLAN (from plan.md):\n${phaseSection}`;
          }
        }
      } catch {
        // plan.md unreadable — proceed without plan context
      }
    }

    const taskList = tasks
      .map((t) => `- ${t.id}: ${t.title}\n  ${t.description}`)
      .join("\n");

    return [
      `Phase ${this.config.phaseId} Implementation`,
      "",
      "CRITICAL CONSTRAINTS:",
      "1. ONLY modify files explicitly listed in the plan below as (Modify) or (New).",
      "2. For (Modify) files: ADD to the existing code. Do NOT delete or rewrite existing exports, functions, or imports.",
      "3. For (New) files: Create the file from scratch.",
      "4. After ALL changes, run the project's build and fix any compilation errors (BUILD_CHECK enforces this).",
      "5. Run the project's test command on the relevant test files to verify your changes (TEST_GATE enforces this).",
      "",
      `Tasks:\n${taskList}`,
      planContext,
    ].join("\n");
  }

  /**
   * Build a targeted prompt for retry after NO-GO review.
   * Extracts structured feedback (WHERE/FIX) from task descriptions
   * and constrains the agent to edit only those specific files.
   */
  private buildRetryPrompt(tasks: Task[]): string {
    const fixes: string[] = [];

    for (const task of tasks) {
      const desc = task.description || "";

      // Extract WHERE field — the file the review flagged
      const whereMatch = desc.match(/WHERE:\s*(\S+)/);
      const fixMatch = desc.match(/FIX:\s*(.+?)(?:\n|$)/);

      if (whereMatch) {
        fixes.push(
          `## ${task.id}: ${task.title}\n**FILE TO EDIT:** ${whereMatch[1]}\n${fixMatch ? `**WHAT TO FIX:** ${fixMatch[1].trim()}\n` : ""}**FULL REVIEW FEEDBACK:**\n${desc}`,
        );
      } else {
        // No structured WHERE — pass through with constraint reminder
        fixes.push(`## ${task.id}: ${task.title}\n` + `**FEEDBACK:**\n${desc}`);
      }
    }

    return [
      `Phase ${this.config.phaseId} — RETRY (Iteration ${this.state.iteration}/${this.config.maxIterations})`,
      "",
      "CONSTRAINT: This is a RETRY after a gate or code review returned NO-GO.",
      "Do NOT re-implement files from scratch. Only edit the SPECIFIC files",
      "mentioned in the feedback below. If the feedback says a TEST file",
      "is broken, fix the TEST file — do not rewrite the source file.",
      "",
      ...fixes,
    ].join("\n");
  }

  private handleNoGo(stage: string): ShipStageResult {
    this.state.noGoStage = stage;
    this.state.iteration++;
    if (this.state.iteration > this.config.maxIterations) {
      // FR-007: Circuit breaker
      this.state.stage = ShipStage.CIRCUIT_BREAK;
      this.state.failureContext = {
        openTasks: [], // Should populate from state
        lastVerdict: "NO-GO",
        iterationTimeline: [], // Should populate
        digest: assembleDigest(
          path.join(
            this.config.cwd,
            ".runs",
            `${this.config.featureId}_p${this.config.phaseId.replace("phase-", "")}.events`,
          ),
        ),
      };
      this.emit("ship:blocked", {
        featureId: this.config.featureId,
        phaseId: this.config.phaseId,
        reason: `Circuit breaker tripped after ${this.config.maxIterations} iterations`,
      });
      return {
        success: false,
        exitCode: 1,
        error: `Circuit breaker tripped after ${this.config.maxIterations} iterations`,
      };
    }

    // Route through DIAGNOSE before retrying IMPLEMENT.
    // DIAGNOSE uses a thinking model to analyze the error and produce
    // targeted fix instructions, preventing blind retry loops.
    logCliOutput(
      `  ↻ NO-GO → DIAGNOSE → IMPLEMENT (${this.state.iteration}/${this.config.maxIterations})`,
    );
    return { success: true, exitCode: 0, nextStage: ShipStage.DIAGNOSE };
  }

  /**
   * DIAGNOSE: Thinking-model analysis of gate failures before retry.
   *
   * When BUILD_CHECK or TEST_GATE fails, the implement agent retries blind —
   * it sees the error text appended to task descriptions but lacks the analytical
   * capacity to reason about root causes (missing imports, type mismatches,
   * circular dependencies). This stage dispatches a thinking model to:
   *
   * 1. Read the error output from the failed gate
   * 2. Read the relevant source files mentioned in the errors
   * 3. Produce a targeted, actionable fix plan (not code — instructions)
   * 4. Inject those instructions into task descriptions for the retry
   *
   * The thinking model is NOT given tool access — it reasons only, it doesn't edit.
   * The implement agent then executes the fix with full tool access.
   */
  private async stageDiagnose(): Promise<ShipStageResult> {
    logCliOutput("  ▸ DIAGNOSE");
    const featureDir = path.join(
      this.config.cwd,
      "specs",
      this.config.featureId,
    );
    const taskState = loadTaskState(featureDir);
    const phase = taskState.phases.find(
      (p: Phase) => p.id === this.config.phaseId,
    );

    if (!phase) {
      // No phase data — skip diagnosis, proceed to implement
      return { success: true, exitCode: 0, nextStage: ShipStage.IMPLEMENT };
    }

    // Collect error context from open tasks (appended by BUILD_CHECK/TEST_GATE)
    const errorContext = extractOpenTaskErrors(phase.tasks);
    if (this.state.testExecutionFailure)
      errorContext.push(
        `TEST RUNNER EXECUTION FAILED:\n${this.state.testExecutionFailure}`,
      );

    if (errorContext.length === 0) {
      logCliOutput(
        `    ⚠ ${this.state.noGoStage ?? "a gate"} failed but recorded no context for DIAGNOSE. That is a gwrk fault, not evidence about the code. The retry runs without a diagnosis`,
      );
      return { success: true, exitCode: 0, nextStage: ShipStage.IMPLEMENT };
    }

    // Run a fresh build/test to capture current error state
    let currentErrors = "";
    try {
      const diagProfile = await detectProfile(this.config.cwd);
      const buildCmd = getBuildCommand(diagProfile, this.config.cwd);
      if (buildCmd) {
        execSync(buildCmd, {
          ...this.childOptions(),
          stdio: "pipe",
          timeout: 60_000,
        });
      }
      // Build passes now? Some iteration may have partially fixed things.
      // Still run diagnosis on test failures if any.
    } catch (err: unknown) {
      const stderr =
        (err as { stderr?: Buffer })?.stderr?.toString().trim() || "";
      currentErrors = stderr;
    }

    const diagnosisPrompt = buildDiagnosisPrompt(errorContext, currentErrors);

    try {
      // Dispatch to thinking model — no tool access, reasoning only
      const result = await dispatchToAgent({
        agent: this.config.backend,
        prompt: diagnosisPrompt,
        featureDir: `specs/${this.config.featureId}`,
        workDir: this.config.cwd,
        backendProjectRoot: this.config.stateRoot ?? this.config.cwd,
        quiet: true,
      });

      const diagnosis = result.unwrappedStdout ?? result.stdout;
      if (result.exitCode === 0 && diagnosis) {
        const fixLines = extractFixLines(diagnosis);

        if (fixLines.length > 0) {
          const fixBlock = `\n\nDIAGNOSIS (iteration ${this.state.iteration}):\n${fixLines.join("\n")}`;
          logCliOutput(
            `    ✓ diagnosis produced ${fixLines.length} fix instruction(s)`,
          );

          // Inject fix instructions into open task descriptions
          for (const task of phase.tasks) {
            if (task.status === "open") {
              task.description = `${task.description || ""}${fixBlock}`.trim();
            }
          }
          saveTaskState(featureDir, taskState);
        } else {
          logCliOutput("    ⚠ diagnosis produced no FIX: lines");
        }
      } else {
        logCliOutput(
          `    ⚠ diagnosis dispatch failed (exit ${result.exitCode}), proceeding to IMPLEMENT anyway`,
        );
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logCliOutput(
        `    ⚠ diagnosis error: ${msg}, proceeding to IMPLEMENT anyway`,
      );
    }

    // Always proceed to IMPLEMENT — diagnosis is advisory, not blocking
    return { success: true, exitCode: 0, nextStage: ShipStage.IMPLEMENT };
  }

  private async runNativeWorkflow(
    workflow: string,
    input: string,
    taskType: "implement" | "review",
  ): Promise<TaskResult> {
    const { taskResult } = await new WorkflowRuntime().executeWorkflow(
      workflow,
      input,
      {
        projectRoot: this.config.cwd,
        evidenceRoot: this.config.stateRoot,
        agent:
          taskType === "review"
            ? (this.config.explicitReviewBackend ?? this.config.explicitBackend)
            : this.config.explicitBackend,
        model:
          taskType === "review"
            ? this.config.explicitReviewBackend
              ? this.config.reviewModel
              : undefined
            : this.config.explicitBackend
              ? this.config.selectedModel
              : undefined,
        effort:
          taskType === "review"
            ? this.config.explicitReviewBackend
              ? this.config.reviewEffort
              : undefined
            : this.config.explicitBackend
              ? this.config.selectedEffort
              : undefined,
        routeDefaults: {
          backend:
            taskType === "review"
              ? (this.config.reviewBackend ?? this.config.backend)
              : this.config.backend,
          model:
            taskType === "review"
              ? this.config.reviewModel
              : this.config.selectedModel,
          effort:
            taskType === "review"
              ? this.config.reviewEffort
              : this.config.selectedEffort,
        },
        featureDir: `specs/${this.config.featureId}`,
        taskType,
        nativeOnly: true,
        allowMissingPrompt: true,
        dispatcher: (task) => {
          const explicit =
            taskType === "review"
              ? (this.config.explicitReviewBackend ??
                this.config.explicitBackend)
              : this.config.explicitBackend;
          const model =
            taskType === "review"
              ? this.config.explicitReviewBackend
                ? this.config.reviewModel
                : undefined
              : this.config.explicitBackend
                ? this.config.selectedModel
                : undefined;
          if (
            explicit &&
            (task.agent !== explicit || (model && task.model !== model))
          ) {
            throw new Error(
              "Explicit ship route changed before dispatch. Refusing fallback.",
            );
          }
          return this.dispatchWithFailback(task);
        },
        quiet: true,
      },
    );
    return taskResult;
  }

  /**
   * Dispatch with the Router-selected model when provided; otherwise the backend
   * runs with its own default model.
   */
  private async dispatchWithFailback(task: TaskDispatch): Promise<TaskResult> {
    logCliOutput(
      `    Agent requested backend: ${task.agent}, model: ${task.model ?? "default"}`,
    );

    // 2. Dispatch — run the agent in the ship working tree (cwd), not
    // process.cwd(). Identical for the primary checkout; under worktree-isolated
    // shipping this points the agent at the per-feature worktree.
    //
    // Retry only what the environment broke. An agent that ran and returned a
    // verdict is answered once; an agent the host suspended or the network cut
    // off never answered at all, and failing the phase on that discards work
    // every earlier stage already proved good.
    const dispatch = {
      ...task,
      workDir: task.workDir ?? this.config.cwd,
      backendProjectRoot: this.config.stateRoot ?? this.config.cwd,
    };

    let result = await dispatchToAgent(dispatch);

    for (
      let attempt = 0;
      result.exitCode !== 0 &&
      isTransientAgentFailure(result) &&
      attempt < AGENT_RETRY_DELAYS_MS.length;
      attempt++
    ) {
      const wait = AGENT_RETRY_DELAYS_MS[attempt];
      logCliOutput(
        `    ⚠ agent dispatch interrupted by the environment — retrying in ${wait / 1000}s (${attempt + 1}/${AGENT_RETRY_DELAYS_MS.length})`,
      );
      await this.sleep(wait);
      result = await dispatchToAgent(dispatch);
    }

    logCliOutput(
      `    Agent dispatched backend: ${dispatch.agent}, observed model: ${result.observedModel ?? "unreported"}`,
    );

    if (result.usage) {
      const prev = this.state.usage ?? {};
      const inTok = (prev.inputTokens ?? 0) + (result.usage.tokensIn ?? 0);
      const outTok = (prev.outputTokens ?? 0) + (result.usage.tokensOut ?? 0);
      this.state.usage = {
        inputTokens: inTok,
        outputTokens: outTok,
        totalTokens: inTok + outTok,
        ...(result.usage.costUsd !== undefined || prev.costUsd !== undefined
          ? { costUsd: (prev.costUsd ?? 0) + (result.usage.costUsd ?? 0) }
          : {}),
      };
    }

    return result;
  }
}
