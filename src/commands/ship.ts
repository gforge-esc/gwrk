/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { Command } from "commander";
import { createAgentPortAdapter } from "../adapters/agents/index.js";
import { InvalidAgentRegistryError } from "../adapters/agents/registry-loader.js";
import {
  logCliError,
  logCliOutput,
  setCliExitCode,
  warnCli,
  writeScopedStderr,
  writeScopedStdout,
} from "../adapters/cli/output-scope.js";
import { resolveCheckoutShipPolicy } from "../adapters/git/ship-policy.js";
import { createConfiguredRemoteClient } from "../adapters/http/index.js";
import type { RemoteServerClient } from "../adapters/http/remote-client.js";
import { stripTestGateFailure } from "../application/ship/index.js";
import { getDb, getDbPath } from "../db/index.js";
import { createProjectRegistry } from "../db/project-registry.js";
import {
  finishRun as dbFinishRun,
  recordHistory as dbRecordHistory,
  startRun as dbStartRun,
  ensureCheckoutProjectId,
  getFeatureRunTelemetry,
  resolveCheckoutProjectId,
} from "../db/runs.js";
import { redactAuthText } from "../domain/auth-policy.js";
import type { PostRunRequest } from "../domain/plan-api.js";
import type { EnrolledProject } from "../domain/project-registry.js";
import { evaluateMultiPhaseContinuation } from "../domain/ship-budget.js";
import {
  isPolyglotSourceFile,
  isPolyglotTestFile,
} from "../domain/test-rules.js";
import { PlanStore } from "../engine/plan-store.js";
import { detectProfile } from "../engine/profile-detector.js";
import { ShipOrchestrator } from "../engine/ship-orchestrator.js";
import type { ShipStage, ShipState } from "../engine/ship-types.js";
import { extractFilePaths } from "../utils/file-extract.js";
import { getPhaseVerificationGate } from "../utils/gate-quality.js";
import { listTestsTree, phaseHasTests } from "../utils/test-discovery.js";
import { getTestExtension } from "../utils/toolchain-mapper.js";

import { ShipBridge } from "../server/ship-bridge.js";
import { type TaskResult, dispatchToAgent } from "../utils/agent.js";
import { type AgentBackendId, loadConfig } from "../utils/config.js";
import { loadDevice } from "../utils/device.js";
import { run } from "../utils/exec.js";
import {
  banner,
  blocked,
  color,
  dryRun as dryRunFmt,
  fail,
  success,
} from "../utils/format.js";
import { getCurrentCommit, getDiffStats } from "../utils/git.js";
import {
  type TaskState,
  TaskStateSchema,
  loadTaskState,
  saveTaskState,
} from "../utils/state.js";

import type { SelectedAgentRoute } from "../ports/agent-port.js";
import { SandboxManager } from "../server/sandbox.js";
import { resolveProjectId } from "../utils/project-id.js";
import { pillarBackend } from "../utils/resolve-agent.js";
import { resolveFeature } from "../utils/resolve-feature.js";
import { isSetupComplete, loadSetupState } from "../utils/setup-state.js";
import { CommandError, withSignal } from "../utils/signal.js";

const { GREEN, DIM, RESET, YELLOW, RED } = color;

function loadShipProject(cwd: string): {
  ledger: ReturnType<typeof getDb> | null;
  projectId: string;
} {
  try {
    const ledger = getDb();
    return { ledger, projectId: ensureCheckoutProjectId(cwd, ledger) };
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : null;
    const accessFailure =
      typeof code === "string" &&
      (/^SQLITE_(?:CANTOPEN|READONLY|PERM)(?:_|$)/.test(code) ||
        ["EACCES", "EPERM", "ENOENT", "ENOTDIR", "EISDIR", "EROFS"].includes(
          code,
        ));
    if (!accessFailure) throw error;
    warnCli(`${YELLOW}⚠${RESET} Ship ledger unavailable: ${error}`);
    return { ledger: null, projectId: resolveProjectId(cwd) };
  }
}

// Best-effort ledger writes. The runs ledger is write-through metrics, NOT the
// ship→harvest handoff — harvest correlates via the GitHub PR/branch and
// backfills its own run row. So a ledger failure (e.g. a worktree/remote runner
// without a writable DB) must never fail an otherwise-successful ship.
function startRun(...args: Parameters<typeof dbStartRun>): number {
  try {
    return dbStartRun(...args);
  } catch (e) {
    warnCli(`${YELLOW}⚠${RESET} ledger startRun skipped: ${e}`);
    return -1;
  }
}
function finishRun(...args: Parameters<typeof dbFinishRun>): void {
  if (args[0] === -1) return;
  try {
    dbFinishRun(...args);
  } catch (e) {
    warnCli(`${YELLOW}⚠${RESET} ledger finishRun skipped: ${e}`);
  }
}
function recordHistory(...args: Parameters<typeof dbRecordHistory>): void {
  try {
    dbRecordHistory(...args);
  } catch (e) {
    warnCli(`${YELLOW}⚠${RESET} ledger recordHistory skipped: ${e}`);
  }
}

async function reportShipRunBestEffort(
  remoteClient: Pick<RemoteServerClient, "reportRun"> | undefined,
  body: PostRunRequest,
): Promise<void> {
  if (!remoteClient) return;
  try {
    await remoteClient.reportRun(body);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    warnCli(redactAuthText(`Warning: remote ship run report failed: ${msg}`));
  }
}

function readEnrolledProject(cwd: string): EnrolledProject | null {
  try {
    if (fs.existsSync(getDbPath())) {
      const connection = new Database(getDbPath(), {
        readonly: true,
        fileMustExist: true,
      });
      try {
        return createProjectRegistry(connection, () => {}).getProject(
          resolveCheckoutProjectId(cwd, connection),
        );
      } finally {
        connection.close();
      }
    }
  } catch (error) {
    warnCli(`Ship enrollment unavailable: ${error}`);
  }
  return null;
}

function gitShowFromRef(
  cwd: string,
  ref: string,
  relPath: string,
): string | null {
  try {
    return execFileSync("git", ["show", `${ref}:${relPath}`], {
      cwd,
      env: { ...process.env, GIT_CONFIG_COUNT: undefined },
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

function listSpecFeaturesFromRef(cwd: string, ref: string): string[] {
  try {
    const out = execFileSync("git", ["ls-tree", "--name-only", ref, "specs/"], {
      cwd,
      env: { ...process.env, GIT_CONFIG_COUNT: undefined },
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return out
      .split("\n")
      .map((line) => line.trim().replace(/^specs\//, ""))
      .filter(Boolean);
  } catch {
    return [];
  }
}

function matchFeatureInEntries(
  featureInput: string,
  entries: string[],
): string | null {
  if (entries.includes(featureInput)) return featureInput;
  const isNumericInput = /^\d+$/.test(featureInput);
  const matches = entries.filter((entry) => {
    if (entry.startsWith(`${featureInput}-`) || entry === featureInput) {
      return true;
    }
    if (isNumericInput) {
      const entryNumeric = entry.match(/^(\d+)/);
      if (entryNumeric?.[1].startsWith(featureInput)) {
        return true;
      }
    }
    return false;
  });
  return matches.length === 1 ? matches[0] : null;
}

function listPrefixBranchRefs(
  cwd: string,
  branchPrefix: string,
  featureInput: string,
): string[] {
  try {
    const out = execFileSync(
      "git",
      [
        "for-each-ref",
        "--format=%(refname)",
        `refs/heads/${branchPrefix}${featureInput}*`,
      ],
      {
        cwd,
        env: { ...process.env, GIT_CONFIG_COUNT: undefined },
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return out
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function resolveFeatureFromTargetRef(
  cwd: string,
  featureInput: string,
  candidateRefs: string[],
): { feature: string; ref: string } | null {
  for (const ref of new Set(candidateRefs.filter(Boolean))) {
    if (gitShowFromRef(cwd, ref, `specs/${featureInput}/spec.md`) !== null) {
      return { feature: featureInput, ref };
    }
    const entries = listSpecFeaturesFromRef(cwd, ref);
    const matched = matchFeatureInEntries(featureInput, entries);
    if (
      matched &&
      gitShowFromRef(cwd, ref, `specs/${matched}/spec.md`) !== null
    ) {
      return { feature: matched, ref };
    }
  }
  return null;
}

function loadTaskStateFromGitRef(
  cwd: string,
  feature: string,
  ref: string,
): TaskState | null {
  const rawContent = gitShowFromRef(
    cwd,
    ref,
    `specs/${feature}/.gwrk/tasks.json`,
  );
  if (rawContent === null) return null;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawContent);
  } catch {
    logCliError(
      `Task state error in ${ref}:specs/${feature}/.gwrk/tasks.json: invalid JSON`,
    );
    throw new CommandError(
      `Task state error in ${ref}:specs/${feature}/.gwrk/tasks.json: invalid JSON`,
      1,
    );
  }
  const validated = TaskStateSchema.safeParse(parsedJson);
  if (!validated.success) {
    logCliError(
      `Task state error in ${ref}:specs/${feature}/.gwrk/tasks.json: ${validated.error.message}`,
    );
    throw new CommandError(
      `Task state error in ${ref}:specs/${feature}/.gwrk/tasks.json: ${validated.error.message}`,
      1,
    );
  }
  return validated.data;
}

function shipModel(
  route: SelectedAgentRoute,
  legacy: boolean,
): string | undefined {
  if (legacy) {
    return route.useAdapterModelDefaults ? route.effectiveModel : route.model;
  }
  return route.useAdapterModelDefaults
    ? (route.adapterModel ?? undefined)
    : route.model;
}

/**
 * Ship a single phase through the full lifecycle.
 * Returns the exit code (0 = success, non-zero = failure).
 */
async function shipPhase(
  featureInput: string,
  phase: string,
  backend: AgentBackendId,
  opts: Record<string, string | boolean | undefined>,
  cwd: string,
  overrides: {
    stateRoot?: string;
    branchName?: string;
    trunkBranch?: string;
    baseRef?: string;
    reviewBackend?: string;
    explicitReviewBackend?: string;
    projectId: string;
    ledger: ReturnType<typeof getDb> | null;
    selectedEffort?: string;
    reviewModel?: string;
    reviewEffort?: string;
    remoteClient?: Pick<RemoteServerClient, "reportRun" | "notify">;
    remoteProject?: string;
  },
  selectedModel?: string,
): Promise<number> {
  // Resolve prefix: "003" → "003-slack"
  const feature = resolveFeature(featureInput, cwd);
  const scriptPath = path.join(cwd, "scripts/dev/work-until-done.sh");
  // Normalize: accept "02", "2", or "phase-02" — scripts expect bare number
  const normalizedPhase = phase.replace(/^phase-/, "");
  const phaseId = `phase-${normalizedPhase.padStart(2, "0")}`;
  const featureDir = path.join(cwd, "specs", feature);

  // CRITICAL: Validate feature exists before ANY side effects.
  const specFile = path.join(featureDir, "spec.md");
  if (!fs.existsSync(specFile)) {
    const specsDir = path.join(cwd, "specs");
    const available = fs.existsSync(specsDir)
      ? fs
          .readdirSync(specsDir)
          .filter((d) => {
            const fp = path.join(specsDir, d);
            return (
              fs.statSync(fp).isDirectory() &&
              fs.existsSync(path.join(fp, "spec.md"))
            );
          })
          .map((d) => `    ${d}`)
          .join("\n")
      : "    (none)";
    logCliError(
      `\n  Feature spec not found: specs/${feature}/spec.md\n  Available features:\n${available}\n`,
    );
    return 1;
  }

  // FR-008: Pre-flight check for test files
  let taskState: TaskState | undefined;
  try {
    taskState = loadTaskState(featureDir);
  } catch (err) {
    // If we can't load state, proceed (might be a new feature)
  }

  if (taskState) {
    const phaseData = taskState.phases.find((p) => p.id === phaseId);

    if (phaseData) {
      const files: string[] = [];
      for (const task of phaseData.tasks) {
        files.push(
          ...extractFilePaths(
            `${task.title} ${stripTestGateFailure(task.description)}`,
          ),
        );
      }

      // FR-008 (ADR-005 §10.2.4): existence-based, profile-aware discovery.
      const profile = await detectProfile(cwd);
      const testExt = getTestExtension(profile);
      const mentionedTests = files.filter((f) =>
        isPolyglotTestFile(f, testExt),
      );
      const sourceFiles = files.filter((f) => isPolyglotSourceFile(f, testExt));
      const hasTests = phaseHasTests({
        sourceFiles,
        mentionedTests,
        testExt,
        fileExists: (rel) => fs.existsSync(path.join(cwd, rel)),
        testsTreeFiles: listTestsTree(cwd),
        declaredTargets: phaseData.testTargets ?? [],
      });

      if (!hasTests) {
        // 025 Path A — gate-only phase: a phase whose verification is an
        // executable Done-When gate (schema / migration / config), not a unit
        // test. The canonical `#### Done When` fenced block compiles onto
        // task.gateScript (NOT phase.doneWhen, which is empty for the fenced
        // form), so read the phase's real gate from the compiled task state —
        // hollow/unauthored placeholder gates do not count. If a real gate
        // exists it is verified there (honest per 023/024), so pre-flight must
        // not hard-block on "no test files". The block is preserved for a source
        // phase that declares neither a test nor a real gate.
        const isGateOnly = getPhaseVerificationGate(phaseData) !== null;
        if (isGateOnly) {
          logCliOutput(
            `  ✓ ${phaseId}: gate-only phase — verified by Done-When gate, no unit test required`,
          );
        } else {
          blocked(`[BLOCKED] No test files found for ${phaseId}`);
          throw new CommandError(`No test files found for ${phaseId}`, 1);
        }
      }
    }
  }

  const startedAt = new Date().toISOString();
  const startCommit = getCurrentCommit(cwd);
  const runDevice = loadDevice();

  const runId = overrides.ledger
    ? startRun({
        project_id: overrides.projectId,
        feature_id: feature,
        phase_id: phaseId,
        command: "ship",
        agent_backend: backend,
        model: selectedModel,
        workflow: "work-until-done",
        device_id: runDevice?.id,
        hostname: runDevice?.hostname,
      })
    : -1;

  banner("ship", {
    Feature: feature,
    Phase: phase,
    Agent: backend,
    Model: selectedModel || "default",
    "Max Iter": opts.maxIterations as string,
    "CI Timeout": `${opts.ciTimeout}m`,
    "Run ID": `${runId}`,
    Orchestrator: opts.legacy ? "bash (legacy)" : "TypeScript",
  });

  const startTime = Date.now();
  let exitCode = 0;
  let orchestrator: ShipOrchestrator | undefined;
  let bridge: ShipBridge | undefined;

  try {
    if (opts.legacy) {
      await run(scriptPath, [feature, normalizedPhase], {
        cwd,
        env: {
          ...process.env,
          APPROVAL_MODE: "yolo",
          MAX_ITERATIONS: opts.maxIterations as string,
          CI_TIMEOUT: opts.ciTimeout as string,
          AGENT_BACKEND: backend,
          GEMINI_MODEL: selectedModel,
        },
        stdio: "inherit",
      });
    } else {
      // FR-008: Crash recovery — load state if exists
      const statePath = path.join(cwd, ".runs", `${feature}_${phaseId}.state`);
      let existingState: ShipState | undefined;
      if (fs.existsSync(statePath)) {
        try {
          existingState = JSON.parse(fs.readFileSync(statePath, "utf-8"));
          // Iteration count is a circuit breaker for THIS invocation, not a
          // persistent counter. A new `gwrk ship` gets a fresh breaker.
          // Stage is preserved for crash recovery; iteration is not.
          if (existingState) existingState.iteration = 1;
          logCliOutput(`  🔄 Resuming from state: ${existingState?.stage}`);
        } catch (err) {
          warnCli(`  ⚠️ Corrupt state file — starting fresh: ${err}`);
        }
      }

      // Manual override for testing/emergency
      if (opts.resumeFrom && existingState) {
        existingState.stage = opts.resumeFrom as ShipStage;
      }

      const gwrkConfig = loadConfig(cwd);
      orchestrator = new ShipOrchestrator(
        {
          featureId: feature,
          phaseId: phaseId,
          backend,
          explicitBackend:
            typeof opts.agent === "string" ? opts.agent : undefined,
          maxIterations: Number.parseInt(opts.maxIterations as string),
          ciTimeout: Number.parseInt(opts.ciTimeout as string),
          cwd,
          // Worktree mode: crash-recovery state lives in the primary checkout
          // (survives worktree teardown); the branch is the per-feature ship
          // branch created for the worktree.
          stateRoot: overrides.stateRoot,
          branchName: overrides.branchName,
          trunkBranch: overrides.trunkBranch,
          baseRef: overrides.baseRef,
          reviewBackend: overrides.reviewBackend,
          explicitReviewBackend: overrides.explicitReviewBackend,
          dryRun: !!opts.dryRun,
          selectedModel,
          selectedEffort: overrides.selectedEffort,
          reviewModel: overrides.reviewModel,
          reviewEffort: overrides.reviewEffort,
        },
        existingState,
      );

      // Wire events to bridge for Slack notifications or remote phone-home
      bridge = new ShipBridge(orchestrator, cwd, {
        ...(overrides.remoteClient
          ? { remoteClient: overrides.remoteClient }
          : {}),
        projectId: overrides.remoteProject ?? overrides.projectId,
        ...(runDevice?.id ? { deviceId: runDevice.id } : {}),
        ...(runDevice?.hostname ? { hostname: runDevice.hostname } : {}),
      });

      if (overrides.ledger) {
        const planStore = new PlanStore(overrides.projectId, overrides.ledger);
        orchestrator.on("plan:ship:complete", (event) => {
          planStore.handleShipComplete(event);
        });
      }

      exitCode = await orchestrator.run();
      if (exitCode !== 0) {
        throw new Error(`ShipOrchestrator failed with exit code ${exitCode}`);
      }

      // Record ship metrics (write-through). Harvest does NOT depend on this —
      // it correlates the merge via the GitHub PR/branch and backfills its row.
      const result = orchestrator.getResult();
      const durationS = Math.round((Date.now() - startTime) / 1000);
      const stats = getDiffStats(cwd, startCommit);
      finishRun(runId, {
        exit_code: 0,
        duration_s: durationS,
        status: "shipped",
        ...(result.gateResult !== undefined
          ? { gate_result: result.gateResult }
          : {}),
        ...(result.reviewVerdict !== undefined
          ? { review_verdict: result.reviewVerdict }
          : {}),
        ...(result.prNumber ? { pr_number: result.prNumber } : {}),
        ...(result.prUrl ? { pr_url: result.prUrl } : {}),
        ...(result.usage?.inputTokens !== undefined
          ? { tokens_in: result.usage.inputTokens }
          : {}),
        ...(result.usage?.outputTokens !== undefined
          ? { tokens_out: result.usage.outputTokens }
          : {}),
        ...(result.usage?.costUsd !== undefined
          ? { cost_usd: result.usage.costUsd }
          : {}),
        files_changed: stats.filesChanged,
        lines_added: stats.linesAdded,
        lines_deleted: stats.linesDeleted,
      });
      await bridge?.flush?.();
      const remoteRunId = bridge?.getRemoteRunId?.();
      await reportShipRunBestEffort(overrides.remoteClient, {
        ...(overrides.remoteProject
          ? { project: overrides.remoteProject }
          : { projectId: overrides.projectId }),
        ...(remoteRunId !== undefined ? { runId: remoteRunId } : {}),
        featureId: feature,
        phaseId,
        command: "ship",
        agentBackend: backend,
        ...(selectedModel ? { model: selectedModel } : {}),
        workflow: "work-until-done",
        startedAt,
        finishedAt: new Date().toISOString(),
        exitCode: 0,
        durationS: Math.max(0, durationS),
        status: "shipped",
        ...(typeof result.prNumber === "number" && result.prNumber > 0
          ? { prNumber: result.prNumber }
          : {}),
        ...(typeof result.prUrl === "string" &&
        (result.prUrl.startsWith("https://") ||
          result.prUrl.startsWith("http://"))
          ? { prUrl: result.prUrl }
          : {}),
        ...(result.gateResult !== undefined
          ? { gateResult: result.gateResult }
          : {}),
        ...(result.reviewVerdict !== undefined
          ? { reviewVerdict: result.reviewVerdict }
          : {}),
        ...(result.usage?.inputTokens !== undefined &&
        result.usage.inputTokens >= 0
          ? { tokensIn: result.usage.inputTokens }
          : {}),
        ...(result.usage?.outputTokens !== undefined &&
        result.usage.outputTokens >= 0
          ? { tokensOut: result.usage.outputTokens }
          : {}),
        ...(result.usage?.costUsd !== undefined && result.usage.costUsd >= 0
          ? { costUsd: result.usage.costUsd }
          : {}),
        filesChanged: Math.max(0, stats.filesChanged),
        linesAdded: Math.max(0, stats.linesAdded),
        linesDeleted: Math.max(0, stats.linesDeleted),
        ...(runDevice?.id ? { deviceId: runDevice.id } : {}),
        ...(runDevice?.hostname ? { hostname: runDevice.hostname } : {}),
      });
      success("ship", durationS, runId);
    }

    // Legacy path success
    if (opts.legacy) {
      const durationS = Math.round((Date.now() - startTime) / 1000);
      const stats = getDiffStats(cwd, startCommit);
      finishRun(runId, {
        exit_code: 0,
        duration_s: durationS,
        status: "shipped",
        files_changed: stats.filesChanged,
        lines_added: stats.linesAdded,
        lines_deleted: stats.linesDeleted,
      });
      await reportShipRunBestEffort(overrides.remoteClient, {
        ...(overrides.remoteProject
          ? { project: overrides.remoteProject }
          : { projectId: overrides.projectId }),
        featureId: feature,
        phaseId,
        command: "ship",
        agentBackend: backend,
        ...(selectedModel ? { model: selectedModel } : {}),
        workflow: "work-until-done",
        startedAt,
        finishedAt: new Date().toISOString(),
        exitCode: 0,
        durationS: Math.max(0, durationS),
        status: "shipped",
        filesChanged: Math.max(0, stats.filesChanged),
        linesAdded: Math.max(0, stats.linesAdded),
        linesDeleted: Math.max(0, stats.linesDeleted),
        ...(runDevice?.id ? { deviceId: runDevice.id } : {}),
        ...(runDevice?.hostname ? { hostname: runDevice.hostname } : {}),
      });
      success("ship", durationS, runId);
    }
  } catch (err: unknown) {
    const durationS = Math.round((Date.now() - startTime) / 1000);
    const stats = getDiffStats(cwd, startCommit);
    exitCode =
      err instanceof Error &&
      "code" in err &&
      typeof (err as { code?: unknown }).code === "number"
        ? (err as { code: number }).code
        : 1;
    const failedResult = orchestrator?.getResult();
    const failedUsage = failedResult?.usage;
    finishRun(runId, {
      exit_code: exitCode,
      duration_s: durationS,
      status: "failed",
      ...(failedResult?.gateResult !== undefined
        ? { gate_result: failedResult.gateResult }
        : {}),
      ...(failedResult?.reviewVerdict !== undefined
        ? { review_verdict: failedResult.reviewVerdict }
        : {}),
      ...(failedResult?.prNumber ? { pr_number: failedResult.prNumber } : {}),
      ...(failedResult?.prUrl ? { pr_url: failedResult.prUrl } : {}),
      ...(failedUsage?.inputTokens !== undefined
        ? { tokens_in: failedUsage.inputTokens }
        : {}),
      ...(failedUsage?.outputTokens !== undefined
        ? { tokens_out: failedUsage.outputTokens }
        : {}),
      ...(failedUsage?.costUsd !== undefined
        ? { cost_usd: failedUsage.costUsd }
        : {}),
      files_changed: stats.filesChanged,
      lines_added: stats.linesAdded,
      lines_deleted: stats.linesDeleted,
    });
    await bridge?.flush?.();
    const remoteRunId = bridge?.getRemoteRunId?.();
    await reportShipRunBestEffort(overrides.remoteClient, {
      ...(overrides.remoteProject
        ? { project: overrides.remoteProject }
        : { projectId: overrides.projectId }),
      ...(remoteRunId !== undefined ? { runId: remoteRunId } : {}),
      featureId: feature,
      phaseId,
      command: "ship",
      agentBackend: backend,
      ...(selectedModel ? { model: selectedModel } : {}),
      workflow: "work-until-done",
      startedAt,
      finishedAt: new Date().toISOString(),
      exitCode: Math.max(0, Math.min(255, exitCode)),
      durationS: Math.max(0, durationS),
      status: "failed",
      ...(typeof failedResult?.prNumber === "number" &&
      failedResult.prNumber > 0
        ? { prNumber: failedResult.prNumber }
        : {}),
      ...(typeof failedResult?.prUrl === "string" &&
      (failedResult.prUrl.startsWith("https://") ||
        failedResult.prUrl.startsWith("http://"))
        ? { prUrl: failedResult.prUrl }
        : {}),
      ...(failedResult?.gateResult !== undefined
        ? { gateResult: failedResult.gateResult }
        : {}),
      ...(failedResult?.reviewVerdict !== undefined
        ? { reviewVerdict: failedResult.reviewVerdict }
        : {}),
      ...(failedUsage?.inputTokens !== undefined && failedUsage.inputTokens >= 0
        ? { tokensIn: failedUsage.inputTokens }
        : {}),
      ...(failedUsage?.outputTokens !== undefined &&
      failedUsage.outputTokens >= 0
        ? { tokensOut: failedUsage.outputTokens }
        : {}),
      ...(failedUsage?.costUsd !== undefined && failedUsage.costUsd >= 0
        ? { costUsd: failedUsage.costUsd }
        : {}),
      filesChanged: Math.max(0, stats.filesChanged),
      linesAdded: Math.max(0, stats.linesAdded),
      linesDeleted: Math.max(0, stats.linesDeleted),
      ...(runDevice?.id ? { deviceId: runDevice.id } : {}),
      ...(runDevice?.hostname ? { hostname: runDevice.hostname } : {}),
    });
    logCliError(
      `\n  Error: ${err instanceof Error ? err.message : String(err)}`,
    );
    fail("ship", exitCode, durationS, runId);
  }

  // Record final ship telemetry in local SQLite history without git mutations (FR-009, FR-010).
  if (overrides.ledger) {
    const finalResult = orchestrator?.getResult();
    recordHistory({
      project_id: overrides.projectId,
      feature_id: feature,
      run_id: runId,
      from_status: "open",
      to_status: exitCode === 0 ? "completed" : "open",
      metadata: JSON.stringify({
        command: "ship",
        ...(finalResult?.ciStatus !== undefined
          ? { ciStatus: finalResult.ciStatus }
          : {}),
        ...(typeof finalResult?.prNumber === "number" &&
        finalResult.prNumber > 0
          ? { prNumber: finalResult.prNumber }
          : {}),
      }),
    });
  }

  return exitCode;
}

/**
 * FR-014: Check if a phase should be skipped because all tasks are terminal.
 * Terminal statuses: "completed" or "cancelled".
 */
function isPhaseComplete(phaseData: TaskState["phases"][number]): boolean {
  return phaseData.tasks.every(
    (t) => t.status === "completed" || t.status === "cancelled",
  );
}

/**
 * FR-019: Direct agent dispatch via plugin facade (ADR-006).
 * Used when WUD orchestrator is not needed (e.g., single-task dispatch, testing).
 */
export async function dispatchPhaseWork(
  feature: string,
  phase: string,
  backend: AgentBackendId,
  workflow: string,
): Promise<TaskResult> {
  return dispatchToAgent({
    agent: backend,
    workflow,
    featureDir: `specs/${feature}`,
    prompt: `Phase ${phase}`,
  });
}

/**
 * gwrk ship — The Shipping Pillar (Throughput)
 *
 * Full autonomous lifecycle: branch → implement → review → PR → CI → done.
 * Phase is optional — when omitted, ships all phases of the feature sequentially.
 */
/** Statuses that mean a phase is finished, matching the plan solver. */
const TERMINAL_PLAN_STATUSES = new Set([
  "DONE",
  "SHIPPED",
  "VERIFIED",
  "CLOSED",
]);

/**
 * Selected phases that the build plan already records as finished.
 *
 * `gwrk ship <feature>` with no phase argument selects from tasks.json, whose
 * completion flags a `define tasks` regeneration can wipe. When that happens a
 * shipped phase reads as open and is rebuilt for nothing — 005-dashboard-api
 * spent ~20 minutes re-implementing phase 02 and opened a PR with zero source
 * changes. Reporting the overlap lets the caller stop instead.
 *
 * A phase the graph has never heard of is not drift: features that were never
 * seeded must still be shippable.
 *
 * @param phases phase numbers as selected from tasks.json, e.g. ["2", "03"]
 * @param graphStatuses phase id → plan status, e.g. "005-x/phase-02" → "SHIPPED"
 * @returns the conflicting phase ids, in selection order
 */
export function findShippedDrift(
  featureId: string,
  phases: string[],
  graphStatuses: Map<string, string>,
): string[] {
  const drift: string[] = [];
  for (const phase of phases) {
    const id = `${featureId}/phase-${phase.padStart(2, "0")}`;
    const status = graphStatuses.get(id);
    if (status && TERMINAL_PLAN_STATUSES.has(status)) drift.push(id);
  }
  return drift;
}

export const createShipCommand = () =>
  new Command("ship")
    .description("Ship: autonomous branch→implement→review→PR→CI loop")
    .addHelpText(
      "after",
      `
Type: mutator
Mutates: git branches, task state, execution manifests
Format: use gwrk --format json for structured output
Exit codes:
  0: All phases shipped successfully
  1: Phase failed or feature not found
  2: Usage error

Examples:
  gwrk ship 001 1
  gwrk ship 001-cli-core --dry-run
  gwrk ship 001 --agent claude
`,
    )
    .argument("<feature>", "Feature ID")
    .argument("[phase]", "Phase number (omit to ship all phases)")
    .option("--dry-run", "Dry run mode")
    .option("--max-iterations <n>", "Max implement→review cycles", "3")
    .option(
      "--max-tokens <n>",
      "Stop uninterrupted multi-phase ship after exceeding this feature token budget",
    )
    .option("--ci-timeout <n>", "CI wait timeout in minutes", "30")
    .option(
      "--agent <agent>",
      "Override the default agent (e.g., agy, claude, codex)",
    )
    .option("--review-agent <agent>", "Explicit independent review backend")
    .option("--review-model <model>", "Explicit review model")
    .option(
      "--base-ref <ref>",
      "Starting source ref including approved HEAD commits (default HEAD)",
    )
    .option("--format <format>", "Output format (json)")

    .option("--legacy", "Use legacy bash ship loop (work-until-done.sh)")
    .option(
      "--resume-from <stage>",
      "Resume from a specific stage (BRANCH_SETUP, IMPLEMENT, etc.)",
    )
    .option("--force", "Force ship even if phase is already complete")
    .option(
      "--worktree",
      "Ship in an isolated git worktree (enables running features in parallel without collision)",
    )
    .option("--server-url <url>", "Hosted gwrk server base URL")
    .option("--credential-file <path>", "Path to private API credential file")
    .option(
      "--credential-origin <origin>",
      "Bound HTTPS origin for client credential",
    )
    .option("--project <selector>", "Project slug, ID, repository, or alias")
    .action(
      async (
        featureArg: string,
        phase: string | undefined,
        opts: Record<string, string | boolean | undefined>,
      ) => {
        await withSignal("ship", async () => {
          const cwd = process.cwd();
          const config = loadConfig(cwd);
          const remoteConfigured = createConfiguredRemoteClient({
            flags: {
              serverUrl:
                typeof opts.serverUrl === "string" ? opts.serverUrl : undefined,
              credentialFile:
                typeof opts.credentialFile === "string"
                  ? opts.credentialFile
                  : undefined,
              credentialOrigin:
                typeof opts.credentialOrigin === "string"
                  ? opts.credentialOrigin
                  : undefined,
              project:
                typeof opts.project === "string" ? opts.project : undefined,
            },
            env: process.env,
            config,
          });

          // Resolve webhook for cloud fallback (Phase 3 / T012)
          const webhookUrl =
            process.env.SLACK_WEBHOOK_URL || config.project.slack?.webhookUrl;
          if (webhookUrl) {
            // Webhook configured, will be used by ShipBridge via notifySlack
          }

          const conventions = config.project.conventions;
          let enrolledLoaded = false;
          let enrolled: EnrolledProject | null = null;
          const getEnrolled = (): EnrolledProject | null => {
            if (!enrolledLoaded) {
              enrolledLoaded = true;
              enrolled = readEnrolledProject(cwd);
            }
            return enrolled;
          };
          const configuredBranchPrefix = (): string =>
            (getEnrolled() as { branchPrefix?: string } | null)?.branchPrefix ??
            (typeof conventions === "object"
              ? conventions.branchPrefix
              : undefined) ??
            "feat/";

          // Resolve prefix (e.g. "011" → "011-harvest"), falling back to target
          // branch git refs when --worktree ships from a checkout without specs/.
          let feature: string | undefined;
          let targetSpecRef: string | undefined;
          try {
            feature = resolveFeature(featureArg, cwd);
          } catch {
            if (opts.worktree) {
              const branchPrefix = configuredBranchPrefix();
              const candidates = [
                ...(typeof opts.baseRef === "string" && opts.baseRef.trim()
                  ? [opts.baseRef.trim()]
                  : []),
                `refs/heads/${branchPrefix}${featureArg}`,
                ...(/^\d+$/.test(featureArg)
                  ? listPrefixBranchRefs(cwd, branchPrefix, featureArg)
                  : []),
              ];
              const resolved = resolveFeatureFromTargetRef(
                cwd,
                featureArg,
                candidates,
              );
              if (resolved) {
                feature = resolved.feature;
                targetSpecRef = resolved.ref;
              }
            }
          }

          if (!feature) {
            logCliError(`Feature not found: specs/${featureArg}`);
            throw new CommandError(
              `Feature not found: specs/${featureArg}. Run 'gwrk project specs' to list available features.`,
              1,
            );
          }

          // Validate feature exists before any work
          const featureSpecDir = path.join(cwd, "specs", feature);
          const hasLocalSpec =
            fs.existsSync(featureSpecDir) &&
            fs.existsSync(path.join(featureSpecDir, "spec.md"));
          if (!hasLocalSpec && !targetSpecRef && opts.worktree) {
            const branchPrefix = configuredBranchPrefix();
            const candidates = [
              ...(typeof opts.baseRef === "string" && opts.baseRef.trim()
                ? [opts.baseRef.trim()]
                : []),
              `refs/heads/${branchPrefix}${feature}`,
            ];
            const resolved = resolveFeatureFromTargetRef(
              cwd,
              feature,
              candidates,
            );
            if (resolved) {
              targetSpecRef = resolved.ref;
            }
          }
          if (!hasLocalSpec && !targetSpecRef) {
            logCliError(`Feature not found: specs/${feature}`);
            throw new CommandError(
              `Feature not found: specs/${feature}. Run 'gwrk project specs' to list available features.`,
              1,
            );
          }

          // FR-022: Workstation setup pre-flight check.
          // Dry-run previews routing without dispatching work.
          const setupState = loadSetupState();
          if (!opts.dryRun && !isSetupComplete(setupState)) {
            blocked("Run gwrk init first");
            throw new CommandError("Run gwrk init first", 1);
          }

          // Determine which phases to ship
          let phases: string[];
          const specDir = path.join(cwd, "specs", feature);
          const localTasksPath = path.join(specDir, ".gwrk", "tasks.json");
          let taskState: TaskState;
          let tasksLoadedFromRef = false;
          if (!fs.existsSync(localTasksPath) && opts.worktree) {
            const branchPrefix = configuredBranchPrefix();
            const refCandidates = [
              ...(targetSpecRef ? [targetSpecRef] : []),
              ...(typeof opts.baseRef === "string" && opts.baseRef.trim()
                ? [opts.baseRef.trim()]
                : []),
              `refs/heads/${branchPrefix}${feature}`,
            ];
            let refState: TaskState | null = null;
            for (const ref of new Set(refCandidates)) {
              refState = loadTaskStateFromGitRef(cwd, feature, ref);
              if (refState) break;
            }
            if (refState) {
              taskState = refState;
              tasksLoadedFromRef = true;
            } else {
              taskState = loadTaskState(specDir);
            }
          } else {
            taskState = loadTaskState(specDir);
          }

          if (phase) {
            const phaseNumber = phase.replace(/^phase-/, "");
            const phaseId = `phase-${phaseNumber.padStart(2, "0")}`;
            const phaseData = taskState.phases.find((p) => p.id === phaseId);

            // --force: always clear stale orchestrator state, regardless of task status
            if (opts.force && !opts.dryRun) {
              const statePath = path.join(
                cwd,
                ".runs",
                `${feature}_${phaseId}.state`,
              );
              if (fs.existsSync(statePath)) {
                fs.unlinkSync(statePath);
              }
            }

            if (phaseData && isPhaseComplete(phaseData) && !opts.dryRun) {
              if (!opts.force) {
                logCliError(
                  `${YELLOW}⚠${RESET} Phase ${phase} is already complete. Use --force to re-ship.`,
                );
                setCliExitCode(1);
                return;
              }
              // Reopen tasks
              for (const t of phaseData.tasks) {
                t.status = "open";
              }
              if (!tasksLoadedFromRef) {
                saveTaskState(specDir, taskState);
                // Commit the reset so the orchestrator sees a clean working tree
                execSync(
                  `git add ${specDir}/.gwrk/tasks.json && git commit --author="$(git config user.name) <$(git config user.email)>" -m "chore(${feature}): reset phase ${phase} tasks for re-ship"`,
                  {
                    cwd,
                    env: { ...process.env, GWRK_SHIP: "1" },
                    stdio: "pipe",
                  },
                );
              }
              logCliOutput(
                `${YELLOW}⚠${RESET} Force mode: resetting Phase ${phase} tasks to open`,
              );
            }
            phases = [phaseNumber];
          } else {
            const allPhases = taskState.phases.map((p) =>
              p.id.replace("phase-", ""),
            );

            // FR-014: Skip phases where all tasks are terminal (completed or cancelled)
            phases = allPhases.filter((phaseNum) => {
              const phaseId = `phase-${phaseNum.padStart(2, "0")}`;
              const phaseData = taskState.phases.find((p) => p.id === phaseId);
              if (!phaseData) return true;
              if (isPhaseComplete(phaseData) && !opts.dryRun) {
                if (opts.force) {
                  const statePath = path.join(
                    cwd,
                    ".runs",
                    `${feature}_${phaseId}.state`,
                  );
                  if (fs.existsSync(statePath)) {
                    fs.unlinkSync(statePath);
                  }
                  for (const t of phaseData.tasks) {
                    t.status = "open";
                  }
                  if (!tasksLoadedFromRef) {
                    saveTaskState(specDir, taskState);
                    // Commit the reset so the orchestrator sees a clean working tree
                    execSync(
                      `git add ${specDir}/.gwrk/tasks.json && git commit --author="$(git config user.name) <$(git config user.email)>" -m "chore(${feature}): reset phase ${phaseNum} tasks for re-ship"`,
                      {
                        cwd,
                        env: { ...process.env, GWRK_SHIP: "1" },
                        stdio: "pipe",
                      },
                    );
                  }
                  logCliOutput(
                    `${YELLOW}⚠${RESET} Force mode: resetting Phase ${phaseNum} tasks to open`,
                  );
                  return true;
                }
                logCliOutput(
                  `  ⏭  Phase ${phaseNum}: all tasks complete — skipping`,
                );
                return false;
              }
              return true;
            });

            if (phases.length === 0) {
              logCliOutput(
                `${GREEN}✓${RESET} All phases complete for ${feature} — nothing to ship`,
              );
              return;
            }

            logCliOutput(
              `${GREEN}▶${RESET} Shipping feature ${feature}: ${phases.length} phases${DIM} (${phases.map((p) => `P${p}`).join(", ")})${RESET}`,
            );
          }

          const enrolledProject = getEnrolled();
          const branchPolicy = resolveCheckoutShipPolicy({
            cwd,
            feature,
            trunkBranch: enrolledProject?.trunkBranch,
            branchPrefix:
              (enrolledProject as { branchPrefix?: string } | null)
                ?.branchPrefix ??
              (typeof conventions === "object"
                ? conventions.branchPrefix
                : undefined),
            baseRef: opts.baseRef as string | undefined,
            preserveActiveBranch: !opts.worktree && !opts.dryRun,
            worktree: Boolean(opts.worktree),
          });
          if (
            opts.legacy &&
            (opts.reviewAgent ||
              opts.reviewModel ||
              opts.baseRef ||
              branchPolicy.trunkBranch !== "develop" ||
              branchPolicy.branchName !== `feat/${feature}`)
          ) {
            throw new CommandError(
              "Independent review, source refs and consumer branch policy require native ship",
              2,
            );
          }
          if (opts.reviewModel && !opts.reviewAgent) {
            throw new CommandError("--review-model requires --review-agent", 2);
          }
          const agentPort = createAgentPortAdapter({ projectRoot: cwd });
          const explicitBackend = opts.agent as string | undefined;
          const routeContext = { feature, language: "typescript", taskSP: 1 };
          const implementationRoute = {
            type: "implement" as const,
            explicitBackend,
            resolveDispatchModel: !opts.legacy,
            useAmbientModelDefaults:
              !opts.legacy && explicitBackend !== undefined,
            legacyModelDefault:
              opts.legacy && explicitBackend !== undefined
                ? process.env.GEMINI_MODEL
                : undefined,
            requireRegistry: explicitBackend === undefined,
            historyMode:
              explicitBackend === undefined
                ? ("quota-tiebreak" as const)
                : undefined,
            backendEligibility: opts.legacy
              ? ("script-owned" as const)
              : explicitBackend === undefined
                ? undefined
                : ("installed" as const),
          };

          if (opts.dryRun) {
            try {
              const implementation = await agentPort.selectRoute({
                ...implementationRoute,
                projectId: resolveCheckoutProjectId(cwd),
                preview: true,
              });
              const { adapterModel } = implementation;
              const previewModel = opts.legacy
                ? shipModel(implementation, true)
                : adapterModel === null
                  ? "default"
                  : adapterModel;
              if (typeof opts.reviewAgent === "string") {
                const review = await agentPort.selectRoute({
                  ...routeContext,
                  type: "review",
                  explicitBackend: opts.reviewAgent,
                  explicitModel: opts.reviewModel as string | undefined,
                  resolveDispatchModel: true,
                  useAmbientModelDefaults: true,
                  backendEligibility: "installed",
                  preview: true,
                });
                logCliOutput(
                  `  Review requested backend: ${opts.reviewAgent}, selected backend: ${review.backend}, model: ${shipModel(review, false) ?? "default"}`,
                );
              }
              const provisional = explicitBackend === undefined;
              const label = provisional
                ? "Provisional route with"
                : "Would build with";
              logCliOutput(
                `  🤖 ${label} backend: ${implementation.backend}, model: ${previewModel ?? implementation.model}, effort: ${implementation.effort ?? "default"} (router: ${implementation.reason})`,
              );
              if (provisional) {
                logCliOutput(
                  "  Live quota checks can change the backend and model.",
                );
              }
            } catch (error) {
              if (error instanceof InvalidAgentRegistryError) throw error;
              logCliOutput(
                `  🤖 Could not select an implementation route: ${error}`,
              );
            }
            if (opts.worktree) {
              dryRunFmt(
                `create worktree .runs/sandboxes/${feature}-ship-<uuid> on ${branchPolicy.branchName} (source ${branchPolicy.baseRef}, target ${branchPolicy.trunkBranch})${
                  config.worktree?.setup
                    ? `; run "${config.worktree.setup}"`
                    : ""
                }`,
              );
            }
            const scriptPath = path.join(cwd, "scripts/dev/work-until-done.sh");
            for (const p of phases) {
              dryRunFmt(`${scriptPath} ${feature} ${p}`);
            }
            return;
          }

          const { ledger, projectId } = loadShipProject(cwd);

          // tasks.json and the plan graph are two records of the same fact and
          // can disagree — regenerating tasks.json wipes completion flags, so
          // shipped phases read as open and get rebuilt for nothing. Neither is
          // authoritative enough to overrule the other (the graph's SHIPPED is
          // promoted from ship-run existence, not a passing gate), so surface
          // the conflict instead of silently believing one side.
          if (!phase && !opts.force && ledger) {
            try {
              const graphStatuses = new Map<string, string>(
                new PlanStore(projectId, ledger)
                  .getPlanStatus()
                  .features.flatMap((f) =>
                    f.phases.map((p) => [p.id, p.status] as [string, string]),
                  ),
              );
              const drift = findShippedDrift(feature, phases, graphStatuses);
              if (drift.length > 0) {
                logCliError(
                  `${YELLOW}⚠${RESET} tasks.json and the build plan disagree about ${drift.length} phase(s):`,
                );
                for (const id of drift) {
                  logCliError(
                    `    ${id}: graph=${graphStatuses.get(id)}, tasks.json=open`,
                  );
                }
                logCliError(
                  "  Shipping would re-implement work the plan already records as shipped.",
                );
                logCliError("  Resolve, then re-run:");
                logCliError(
                  `    gwrk ship ${feature} <phase>   # ship one phase explicitly, bypassing selection`,
                );
                logCliError(
                  "    …or mark the tasks completed in tasks.json if the graph is right",
                );
                logCliError(
                  `    …or gwrk ship ${feature} --force   # if tasks.json is right and the graph is stale`,
                );
                throw new CommandError(
                  `Refusing to re-ship ${drift.length} phase(s) the build plan records as shipped`,
                  1,
                );
              }
            } catch (driftErr) {
              // A missing/empty graph must not block shipping — only a real
              // conflict does.
              if (driftErr instanceof CommandError) throw driftErr;
            }
          }

          // Ship each phase sequentially — stop on first failure.
          const shipStartTime = Date.now();
          let finalExitCode = 0;

          // --worktree: isolate the whole feature in a git worktree so multiple
          // features can ship in parallel without colliding on the working tree.
          // The orchestrator runs in the worktree (git/build/test/agent), keeps
          // crash-recovery state in the primary checkout, and ships on the
          // feature branch. Phases stay sequential within the feature.
          let shipCwd = cwd;
          let overrides: {
            stateRoot?: string;
            branchName?: string;
            trunkBranch?: string;
            baseRef?: string;
          } = { ...branchPolicy };
          let sandbox: SandboxManager | undefined;
          let worktreeDir: string | undefined;
          const shipBranch = branchPolicy.branchName;

          if (opts.worktree) {
            sandbox = new SandboxManager(cwd);
            logCliOutput(
              `  ▸ creating worktree for ${feature} (${shipBranch})`,
            );
            worktreeDir = await sandbox.createSandbox({
              featureId: feature,
              phaseId: "all",
              taskId: "ship",
              backend: pillarBackend(
                config,
                "implement",
                opts.agent as string,
              ) as AgentBackendId,
              projectRoot: cwd,
              baseBranch: branchPolicy.baseRef,
              branchName: shipBranch,
              setup: config.worktree?.setup,
            });
            shipCwd = worktreeDir;
            overrides = { ...branchPolicy, stateRoot: cwd };
            logCliOutput(`  ✓ worktree ready: ${worktreeDir}`);
          }

          try {
            for (const p of phases) {
              const phaseContext = {
                ...routeContext,
                projectId,
                ledgerAvailable: ledger !== null,
                runId: `ship-${feature}-${Date.now()}`,
                phase: `phase-${p.padStart(2, "0")}`,
              };
              const implementation = await agentPort.selectRoute({
                ...phaseContext,
                ...implementationRoute,
                includeReviewModel: true,
              });
              logCliOutput(
                `  🤖 Router selected backend: ${implementation.backend} (${implementation.reason})`,
              );
              const review =
                typeof opts.reviewAgent === "string"
                  ? await agentPort.selectRoute({
                      ...phaseContext,
                      type: "review",
                      explicitBackend: opts.reviewAgent,
                      explicitModel: opts.reviewModel as string | undefined,
                      resolveDispatchModel: true,
                      useAmbientModelDefaults: true,
                      backendEligibility: "installed",
                    })
                  : undefined;
              if (review)
                logCliOutput(
                  `  Review requested backend: ${opts.reviewAgent}, selected backend: ${review.backend}, model: ${shipModel(review, false) ?? "default"}`,
                );
              const selectedModel = shipModel(
                implementation,
                Boolean(opts.legacy),
              );
              const exitCode = await shipPhase(
                feature,
                p,
                implementation.backend,
                opts,
                shipCwd,
                {
                  ...overrides,
                  projectId,
                  ledger,
                  selectedEffort: implementation.effort,
                  reviewBackend: review?.backend,
                  explicitReviewBackend: opts.reviewAgent as string | undefined,
                  reviewModel: review
                    ? shipModel(review, false)
                    : (implementation.reviewModel ??
                      (!opts.legacy && implementation.useAdapterModelDefaults
                        ? selectedModel
                        : undefined)),
                  reviewEffort: review
                    ? review.effort
                    : implementation.reviewEffort,
                  remoteClient: remoteConfigured?.client,
                  remoteProject: remoteConfigured?.config.projectSelector,
                },
                selectedModel,
              );
              const maxTokens = opts.maxTokens
                ? Number.parseInt(String(opts.maxTokens), 10)
                : undefined;
              let tokensUsedSoFar = 0;
              if (maxTokens && Number.isFinite(maxTokens) && ledger) {
                try {
                  const tel = getFeatureRunTelemetry(
                    feature,
                    projectId,
                    undefined,
                    ledger,
                  );
                  tokensUsedSoFar = tel?.totalTokens ?? 0;
                } catch {
                  tokensUsedSoFar = 0;
                }
              }
              const continuation = evaluateMultiPhaseContinuation({
                phaseId: `phase-${p.padStart(2, "0")}`,
                exitCode,
                tokensUsedSoFar,
                maxTokens,
              });
              if (continuation.action === "stop") {
                if (exitCode === 0) {
                  warnCli(`  ⚠ ${continuation.message}`);
                }
                finalExitCode = exitCode !== 0 ? exitCode : 1;
                break;
              }
            }
          } finally {
            if (sandbox && worktreeDir) {
              logCliOutput(`  ▸ removing worktree ${worktreeDir}`);
              // Ship owns commit/push/PR via PR_CI — destroy only removes the tree.
              await sandbox.destroySandbox(worktreeDir, feature, {
                autoCommitPush: false,
                teardown: config.worktree?.teardown,
              });
            }
          }

          const totalDurationS = Math.round(
            (Date.now() - shipStartTime) / 1000,
          );

          // FR-015/T008: Agent-Native exit wrapper on stderr
          writeScopedStderr(`[exit:${finalExitCode} | ${totalDurationS}s]\n`);

          // FR-015/T009: JSON output mode
          if (opts.format === "json") {
            const output = {
              feature,
              phase: phase || "all",
              exitCode: finalExitCode,
              durationS: totalDurationS,
              runId: `ship-${feature}`,
            };
            writeScopedStdout(`${JSON.stringify(output)}\n`);
          }

          if (finalExitCode !== 0) {
            setCliExitCode(finalExitCode);
          }
        });
      },
    );

export const shipCommand = createShipCommand();
