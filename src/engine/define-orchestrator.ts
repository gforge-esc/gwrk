/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import {
  logCliError,
  logCliOutput,
  warnCli,
} from "../adapters/cli/output-scope.js";
import { assertArtifactTargets } from "../adapters/filesystem/scoped-feature.js";
import {
  TestGenerationValidationError,
  extractPlanTestFiles,
  formatPhaseContractContext,
  formatTestGenerationRepairPrompt,
  mergePhaseRowsIntoGapMatrix,
  validateTestGenerationIntents,
} from "../domain/test-generation.js";
import { isPolyglotTestFile } from "../domain/test-rules.js";
import {
  getFormatCommand,
  getLintCommand,
  getTestExtension,
} from "../domain/toolchain.js";
import type { JsonIntent } from "../plugins/manifest.js";
import { WorkflowRuntime } from "../plugins/workflow-runtime.js";
import type { AgentTaskRequest } from "../ports/agent-port.js";
import { dryRun as dryRunFmt } from "../utils/format.js";
import {
  type GateGenResult,
  generateDeterministicGates,
  generateFilesystemGates,
  generateRunner,
  syncPhaseTestTargetsFromGapMatrix,
} from "../utils/gate-gen.js";
import { commitPaths } from "../utils/git.js";
import { extractPhaseSection } from "../utils/parser.js";
import { readRefsContent } from "../utils/read-refs.js";
import { loadTaskState, saveTaskState } from "../utils/state.js";
import {
  type DefineRunConfig,
  DefineStage,
  type DefineState,
  type StageResult,
} from "./define-types.js";
import { planToTasks } from "./plan-to-tasks.js";
import { detectProfile } from "./profile-detector.js";

type RoutedDefineConfig = DefineRunConfig &
  Pick<AgentTaskRequest, "effort" | "routeMode">;

export class DefineOrchestrator extends EventEmitter {
  private config: RoutedDefineConfig;
  private state: DefineState;
  private runtime: WorkflowRuntime;
  private testArtifactPaths: string[] = [];

  constructor(
    config: RoutedDefineConfig,
    state?: DefineState,
    runtime?: WorkflowRuntime,
  ) {
    super();
    this.config = config;
    this.runtime = runtime || new WorkflowRuntime();

    // Attempt to load existing state if not provided
    if (state) {
      this.state = state;
    } else {
      const persisted = this.loadPersistedState();
      this.state = persisted || this.initializeState();
    }
  }

  private loadPersistedState(): DefineState | undefined {
    const statePath = this.getStatePath();
    if (fs.existsSync(statePath)) {
      try {
        const content = fs.readFileSync(statePath, "utf-8");
        return JSON.parse(content) as DefineState;
      } catch (err) {
        warnCli(
          `Warning: Could not load persisted state from ${statePath}: ${err}`,
        );
      }
    }
    return undefined;
  }

  private initializeState(): DefineState {
    const featureDir = path.join(
      this.config.cwd,
      "specs",
      this.config.featureId,
    );
    const specPath = path.join(featureDir, "spec.md");
    const planPath = path.join(featureDir, "plan.md");
    const tasksPath = path.join(featureDir, ".gwrk", "tasks.json");

    let initialStage = DefineStage.SPECIFY;

    // Progression: Spec -> Plan -> DefineTests -> Tasks -> Checklist -> Analyze -> Done
    if (fs.existsSync(specPath)) {
      initialStage = DefineStage.PLAN;
      // Check if spec has content (not just a stub)
      const specContent = fs.readFileSync(specPath, "utf-8");
      if (
        specContent.includes("{{FEATURE_NUMBER}}") ||
        specContent.length < 100
      ) {
        initialStage = DefineStage.SPECIFY;
      } else if (fs.existsSync(planPath)) {
        initialStage = DefineStage.DEFINE_TESTS;

        // ADR-005 §8.4: Define tests must run before tasks
        // FR-027: Detect test files OR gap-matrix.md
        const gapMatrixPath = path.join(featureDir, "gap-matrix.md");
        const hasTestFiles = (() => {
          try {
            const srcDir = path.join(this.config.cwd, "src");
            if (!fs.existsSync(srcDir)) return false;
            const allFiles = fs.readdirSync(srcDir);
            return allFiles.some(
              (f) =>
                f.includes(this.config.featureId) &&
                (f.endsWith(".test.ts") || isPolyglotTestFile(f)),
            );
          } catch {
            return false;
          }
        })();

        if (fs.existsSync(gapMatrixPath) || hasTestFiles) {
          initialStage = DefineStage.PLAN_TO_TASKS;
          if (fs.existsSync(tasksPath)) {
            initialStage = DefineStage.CHECKLIST;
          }
        }
      }
    }

    return {
      stage: initialStage,
      featureId: this.config.featureId,
      startedAt: new Date().toISOString(),
      runId: `define-${this.config.featureId}-${Date.now()}`,
      backend: this.config.backend,
      refs: this.config.refs,
      reconcile: this.config.reconcile,
    };
  }

  private getStatePath(): string {
    return path.join(
      this.config.cwd,
      ".runs",
      `${this.config.featureId}_define.state`,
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

  private getNextStage(stage: DefineStage): DefineStage {
    const stages = [
      DefineStage.SPECIFY,
      DefineStage.PLAN,
      DefineStage.DEFINE_TESTS,
      DefineStage.PLAN_TO_TASKS,
      DefineStage.CHECKLIST,
      DefineStage.ANALYZE,
      DefineStage.DONE,
    ];
    const currentIndex = stages.indexOf(stage);
    if (currentIndex === -1) return DefineStage.DONE;
    return stages[currentIndex + 1] || DefineStage.DONE;
  }

  /**
   * Primary entry point for the orchestrator (WorkflowRuntime contract).
   * @param initialInput - Optional input for the starting stage (e.g. rework instructions)
   * @param options - Execution options
   */
  public async runLoop(
    initialInput?: string,
    options: {
      stopAfterOne?: boolean;
      onSpecified?: (observedModel?: string) => void;
    } = {},
  ): Promise<number> {
    if (!this.config.dryRun) {
      logCliOutput(
        `Starting Define Loop for ${this.config.featureId} at stage: ${this.state.stage}`,
      );
    }

    let currentInput = initialInput;

    while (this.state.stage !== DefineStage.DONE) {
      if (!this.config.dryRun) {
        this.persistState();
      }

      let result: StageResult;

      switch (this.state.stage) {
        case DefineStage.SPECIFY:
          result = await this.stageSpecify(currentInput, options.onSpecified);
          break;
        case DefineStage.PLAN:
          result = await this.stagePlan(currentInput);
          break;
        case DefineStage.DEFINE_TESTS:
          result = await this.stageDefineTests(currentInput);
          break;
        case DefineStage.PLAN_TO_TASKS:
          result = await this.stagePlanToTasks(currentInput);
          break;
        case DefineStage.CHECKLIST:
          result = await this.stageChecklist();
          break;
        case DefineStage.ANALYZE:
          result = await this.stageAnalyze();
          break;
        default:
          this.state.stage = DefineStage.DONE;
          continue;
      }

      // Input is only consumed by the first stage it hits
      currentInput = undefined;

      if (!result.success) {
        if (!this.config.dryRun) {
          logCliError(`Stage ${this.state.stage} failed: ${result.error}`);
        }
        return result.exitCode;
      }

      const next = result.nextStage || this.getNextStage(this.state.stage);

      if (!this.config.dryRun) {
        // Auto-commit define artifacts after each successful stage
        try {
          const stageName = this.state.stage.toLowerCase().replace(/_/g, "-");
          const message = `chore(${this.config.featureId}): define ${stageName}`;
          if (this.state.stage === DefineStage.PLAN) {
            const feature = path.join("specs", this.config.featureId);
            const outputs = ["plan.md", "data-model.md", "contracts"]
              .map((output) => path.join(feature, output))
              .filter((output) =>
                fs.existsSync(path.join(this.config.cwd, output)),
              );
            commitPaths(this.config.cwd, message, outputs);
          } else if (this.state.stage === DefineStage.DEFINE_TESTS) {
            commitPaths(this.config.cwd, message, this.testArtifactPaths);
          } else if (this.state.stage === DefineStage.SPECIFY) {
            const feature = path.join("specs", this.config.featureId);
            const outputs = ["spec.md", "checklists"]
              .map((file) => path.join(feature, file))
              .filter((file) =>
                fs.existsSync(path.join(this.config.cwd, file)),
              );
            commitPaths(this.config.cwd, message, outputs);
          } else {
            execSync("git add -A", { cwd: this.config.cwd });
            execSync(
              `git commit --author="$(git config user.name) <$(git config user.email)>" -m "${message}"`,
              {
                cwd: this.config.cwd,
                env: { ...process.env, GWRK_SHIP: "1" },
                stdio: "ignore",
              },
            );
          }
        } catch {
          // Non-fatal — nothing to commit or git not available
        }

        logCliOutput(`Transitioning: ${this.state.stage} -> ${next}`);
      }

      this.state.stage = next;

      if (options.stopAfterOne) {
        break;
      }
    }

    if (!this.config.dryRun) {
      this.persistState();
      // Clean up state on success if we reached DONE
      if (
        this.state.stage === DefineStage.DONE &&
        fs.existsSync(this.getStatePath())
      ) {
        fs.unlinkSync(this.getStatePath());
      }

      if (this.state.stage === DefineStage.DONE) {
        this.emit("plan:define:complete", {
          featureId: this.config.featureId,
          status: "DEFINED",
        });
      }
    }

    return 0;
  }

  /** Legacy run() for compatibility */
  public async run(): Promise<number> {
    return this.runLoop();
  }

  private getRefsContext(): string {
    if (!this.config.refs) return "";
    const resolvedRefs = path.resolve(this.config.refs);
    if (!fs.existsSync(resolvedRefs)) return "";

    try {
      const content = readRefsContent(resolvedRefs);
      return [
        `<reference_document source="${this.config.refs}" authority="primary">`,
        content,
        "</reference_document>",
        "",
        "CRITICAL: Use the reference document above as the authoritative source.",
      ].join("\n");
    } catch (err) {
      warnCli(`Warning: Could not read refs file ${resolvedRefs}: ${err}`);
      return "";
    }
  }

  private async stageSpecify(
    input?: string,
    onSpecified?: (observedModel?: string) => void,
  ): Promise<StageResult> {
    if (this.config.dryRun) {
      dryRunFmt("gwrk-specify", this.config.backend);
      return { success: true, exitCode: 0 };
    }

    logCliOutput("Stage: SPECIFY");
    try {
      const refs = this.getRefsContext();
      const prompt =
        input || `Create a NEW spec for feature ${this.config.featureId}`;
      const effectiveInput = refs ? `${refs}\n\n${prompt}` : prompt;

      const result = await this.runtime.executeWorkflow(
        "gwrk-specify",
        effectiveInput,
        {
          agent: this.config.backend,
          model: this.config.model,
          effort: this.config.effort,
          routeMode: this.config.routeMode,
          projectRoot: this.config.cwd,
          quiet: this.config.quiet ?? true,
          tolerant: this.config.tolerant,
        },
      );

      onSpecified?.(result.observedModel);
      logCliOutput(`  ${result.summary}`);
      return { success: true, exitCode: 0 };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, exitCode: 1, error: msg };
    }
  }

  private async stagePlan(input?: string): Promise<StageResult> {
    if (this.config.dryRun) {
      dryRunFmt("gwrk-plan", this.config.backend);
      return { success: true, exitCode: 0 };
    }

    logCliOutput("Stage: PLAN");
    try {
      const refs = this.getRefsContext();
      const prompt =
        input || `Plan implementation for feature ${this.config.featureId}`;
      const effectiveInput = refs ? `${refs}\n\n${prompt}` : prompt;

      const result = await this.runtime.executeWorkflow(
        "gwrk-plan",
        effectiveInput,
        {
          agent: this.config.backend,
          model: this.config.model,
          projectRoot: this.config.cwd,
          quiet: this.config.quiet ?? true,
          tolerant: this.config.tolerant,
        },
      );

      logCliOutput(`  ${result.summary}`);
      return { success: true, exitCode: 0 };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, exitCode: 1, error: msg };
    }
  }

  private async stageDefineTests(input?: string): Promise<StageResult> {
    if (this.config.dryRun) {
      dryRunFmt("gwrk-define-tests", this.config.backend);
      return { success: true, exitCode: 0 };
    }

    logCliOutput("Stage: DEFINE_TESTS");
    try {
      const profile = await detectProfile(this.config.cwd);
      const testExt = getTestExtension(profile);
      const refs = this.getRefsContext();
      const prompt =
        input || `Generate tests for feature ${this.config.featureId}`;
      const matrixPath = `specs/${this.config.featureId}/gap-matrix.md`;
      const matrixAbsPath = path.join(this.config.cwd, matrixPath);
      const existingGapMatrix = fs.existsSync(matrixAbsPath)
        ? fs.readFileSync(matrixAbsPath, "utf-8")
        : undefined;

      let planTestFiles: string[] = [];
      let phaseContract = "";
      if (this.config.targetPhase !== undefined) {
        const planPath = path.join(
          this.config.cwd,
          "specs",
          this.config.featureId,
          "plan.md",
        );
        const phaseSection =
          extractPhaseSection(planPath, this.config.targetPhase) ?? undefined;
        if (phaseSection) {
          planTestFiles = extractPlanTestFiles(phaseSection, testExt);
        }
        phaseContract = formatPhaseContractContext({
          featureId: this.config.featureId,
          phaseNumber: this.config.targetPhase,
          planTestFiles,
          phaseSection,
        });
      }

      const effectiveInput = [refs, prompt, phaseContract]
        .filter(Boolean)
        .join("\n\n");
      const validationContext = {
        fileExists: (relPath: string) =>
          fs.existsSync(path.join(this.config.cwd, relPath)),
        requirePhaseContracts: true,
        ...(this.config.targetPhase !== undefined
          ? { targetPhase: this.config.targetPhase }
          : {}),
        ...(planTestFiles.length > 0
          ? { expectedTestFiles: planTestFiles }
          : {}),
        ...(existingGapMatrix !== undefined ? { existingGapMatrix } : {}),
      };
      const targetPhaseNum = this.config.targetPhase;
      const transformIntents =
        targetPhaseNum !== undefined && existingGapMatrix !== undefined
          ? (intents: JsonIntent[]): JsonIntent[] =>
              intents.map((intent) => {
                if (
                  intent.action !== "WRITE_FILE" ||
                  intent.filePath !== matrixPath ||
                  typeof intent.content !== "string"
                ) {
                  return intent;
                }
                const merged = mergePhaseRowsIntoGapMatrix(
                  existingGapMatrix,
                  intent.content,
                  targetPhaseNum,
                );
                return merged !== null
                  ? { ...intent, content: merged }
                  : intent;
              })
          : undefined;

      const maxAttempts = 2;
      let attemptInput = effectiveInput;
      let lastValidationError: TestGenerationValidationError | undefined;
      let result:
        | Awaited<ReturnType<WorkflowRuntime["executeWorkflow"]>>
        | undefined;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let rejectedFiles: string[] = [];
        try {
          result = await this.runtime.executeWorkflow(
            "gwrk-define-tests",
            attemptInput,
            {
              agent: this.config.backend,
              model: this.config.model,
              projectRoot: this.config.cwd,
              profile,
              effort: this.config.effort,
              routeMode: this.config.routeMode,
              quiet: this.config.quiet ?? true,
              tolerant: false,
              artifactMode: "intents",
              ...(transformIntents ? { transformIntents } : {}),
              validateIntents: (intents) => {
                rejectedFiles = intents
                  .map((intent) => intent.filePath)
                  .filter(
                    (filePath): filePath is string =>
                      typeof filePath === "string" &&
                      filePath.length > 0 &&
                      filePath !== matrixPath,
                  );
                const paths = validateTestGenerationIntents(
                  intents,
                  this.config.featureId,
                  testExt,
                  validationContext,
                );
                assertArtifactTargets(this.config.cwd, paths);
              },
            },
          );
          break;
        } catch (err: unknown) {
          if (err instanceof TestGenerationValidationError) {
            lastValidationError = err;
            if (attempt < maxAttempts) {
              warnCli(
                `  ⚠ Test generation validation failed on attempt ${attempt}/${maxAttempts}; retrying with repair feedback (${err.errors.length} issue(s)).`,
              );
              attemptInput = formatTestGenerationRepairPrompt(
                effectiveInput,
                err.errors,
                rejectedFiles,
              );
              continue;
            }
            throw err;
          }
          if (lastValidationError) {
            const retryMsg = err instanceof Error ? err.message : String(err);
            throw new Error(
              `${lastValidationError.message} (repair retry failed: ${retryMsg})`,
            );
          }
          throw err;
        }
      }

      if (!result) {
        throw lastValidationError ?? new Error("Test generation failed.");
      }

      this.testArtifactPaths = validateTestGenerationIntents(
        result.intents,
        this.config.featureId,
        testExt,
        validationContext,
      );
      for (const artifact of this.testArtifactPaths) {
        if (!fs.existsSync(path.join(this.config.cwd, artifact))) {
          throw new Error(
            "Test generation did not apply its required artifacts.",
          );
        }
      }

      const testFiles = this.testArtifactPaths.filter(
        (artifact) => artifact !== matrixPath,
      );
      const hasProfileSignals = Boolean(
        profile.toolchain?.formatter ||
          profile.toolchain?.primary ||
          profile.stack?.language ||
          profile.stack?.languages?.length,
      );

      if (testFiles.length > 0 && hasProfileSignals) {
        const execOpts = {
          cwd: this.config.cwd,
          stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
          timeout: 60_000,
          env: {
            ...process.env,
            GIT_EDITOR: "true",
            EDITOR: "true",
            PAGER: "cat",
            CI: "true",
          },
        };

        const formatCmd = getFormatCommand(profile, testFiles);
        if (formatCmd) {
          try {
            execSync(formatCmd, execOpts);
          } catch (err: unknown) {
            const e = err as {
              stdout?: Buffer | string;
              stderr?: Buffer | string;
              message?: string;
            };
            const output =
              `${e.stderr?.toString() ?? ""}\n${e.stdout?.toString() ?? ""}`.trim() ||
              e.message ||
              String(err);
            const msg = `Generated test formatting failed (${formatCmd}) for ${testFiles.join(", ")}: ${output}`;
            logCliError(msg);
            return { success: false, exitCode: 1, error: msg };
          }
        }

        const lintCmd = getLintCommand(profile, testFiles);
        if (lintCmd) {
          try {
            execSync(lintCmd, execOpts);
          } catch (err: unknown) {
            const e = err as {
              stdout?: Buffer | string;
              stderr?: Buffer | string;
              message?: string;
            };
            const output =
              `${e.stderr?.toString() ?? ""}\n${e.stdout?.toString() ?? ""}`.trim() ||
              e.message ||
              String(err);
            const msg = `Generated test lint verification failed (${lintCmd}) for ${testFiles.join(", ")}: ${output}`;
            logCliError(msg);
            return { success: false, exitCode: 1, error: msg };
          }
        }
      }

      logCliOutput(`  ${result.summary}`);
      return { success: true, exitCode: 0 };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, exitCode: 1, error: msg };
    }
  }

  private async stagePlanToTasks(_input?: string): Promise<StageResult> {
    if (this.config.dryRun) {
      dryRunFmt("plan-to-tasks (deterministic)", "local");
      return { success: true, exitCode: 0 };
    }

    logCliOutput("Stage: PLAN_TO_TASKS");
    try {
      const featureDir = path.join(
        this.config.cwd,
        "specs",
        this.config.featureId,
      );

      const profile = await detectProfile(this.config.cwd);

      const state = planToTasks(featureDir, this.config.featureId, {
        reconcile: this.state.reconcile,
        profile,
      });
      const taskCount = state.phases.reduce(
        (sum, p) => sum + p.tasks.length,
        0,
      );
      logCliOutput(
        `  ✓ Generated ${state.phases.length} phase(s), ${taskCount} task(s) from plan.md (deterministic)`,
      );

      // ── Invalidate stale ship orchestrator state files ──
      try {
        const runsDir = path.join(this.config.cwd, ".runs");
        if (fs.existsSync(runsDir)) {
          const stateFiles = fs
            .readdirSync(runsDir)
            .filter(
              (f) =>
                f.startsWith(`${this.config.featureId}_phase-`) &&
                f.endsWith(".state"),
            );

          let cleaned = 0;
          for (const stateFile of stateFiles) {
            const stateFilePath = path.join(runsDir, stateFile);
            try {
              const savedState = JSON.parse(
                fs.readFileSync(stateFilePath, "utf-8"),
              );
              if (savedState.stage === "DONE") {
                const phaseId = savedState.phaseId;
                const phaseData = state.phases.find((p) => p.id === phaseId);
                if (phaseData?.tasks.some((t) => t.status === "open")) {
                  fs.unlinkSync(stateFilePath);
                  cleaned++;
                }
              }
            } catch {
              fs.unlinkSync(stateFilePath);
              cleaned++;
            }
          }
          if (cleaned > 0)
            logCliOutput(`  ✓ cleaned ${cleaned} stale ship state file(s)`);
        }
      } catch (cleanupErr) {
        warnCli(`  ⚠ state cleanup failed: ${cleanupErr}`);
      }

      // ── Deterministic gate generation ──
      try {
        const gapMatrixPath = path.join(featureDir, "gap-matrix.md");
        let gateResult: GateGenResult;

        if (fs.existsSync(gapMatrixPath)) {
          logCliOutput("  ▸ generating deterministic gates from gap-matrix.md");
          gateResult = generateDeterministicGates(
            featureDir,
            gapMatrixPath,
            state.phases,
            profile,
          );
          if (syncPhaseTestTargetsFromGapMatrix(gapMatrixPath, state.phases)) {
            saveTaskState(featureDir, state);
          }
        } else {
          logCliOutput(
            "  ▸ generating vitest gates from filesystem convention",
          );
          gateResult = generateFilesystemGates(featureDir, state.phases);
        }

        const gatesDir = path.join(featureDir, "gates");
        if (fs.existsSync(gatesDir)) generateRunner(gatesDir);

        logCliOutput(
          `  ✓ gates: ${gateResult.generated} generated, ${gateResult.inline} inline, ${gateResult.preserved} preserved, ${gateResult.unmapped} unmapped, ${gateResult.skipped} skipped`,
        );
        if (gateResult.invalidGateIds.length > 0) {
          warnCli(
            `  ⚠ gap-matrix Gate values matching no task id (no gate written): ${gateResult.invalidGateIds.join(", ")}`,
          );
        }
        if (gateResult.unmapped > 0) {
          const detail = gateResult.unmappedRows.join("; ");
          const msg = `Unmapped behavioral row(s) in gap-matrix.md (${gateResult.unmapped}): ${detail}. Align gap-matrix.md requirement IDs, Phase values, or plan.md tasks.`;
          logCliError(`  ✗ ${msg}`);
          return {
            success: false,
            exitCode: 1,
            error: msg,
          };
        }
      } catch (gateError) {
        // Deliberately fatal. A mis-authored or mis-parsed gap matrix generates
        // ZERO gates; downgrading that to a warning is how a feature ships with
        // no executable gates while define reports success.
        const msg =
          gateError instanceof Error ? gateError.message : String(gateError);
        logCliError(`  ✗ gate generation failed: ${msg}`);
        return {
          success: false,
          exitCode: 1,
          error: `gate generation failed: ${msg}`,
        };
      }

      return { success: true, exitCode: 0 };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, exitCode: 1, error: msg };
    }
  }

  private async stageChecklist(): Promise<StageResult> {
    if (this.config.dryRun) {
      dryRunFmt("gwrk-checklist", this.config.backend);
      return { success: true, exitCode: 0 };
    }

    logCliOutput("Stage: CHECKLIST");
    try {
      const result = await this.runtime.executeWorkflow(
        "gwrk-checklist",
        `Generate checklist for feature ${this.config.featureId}`,
        {
          agent: this.config.backend,
          model: this.config.model,
          projectRoot: this.config.cwd,
          quiet: this.config.quiet ?? true,
          tolerant: this.config.tolerant,
        },
      );

      logCliOutput(`  ${result.summary}`);
      return { success: true, exitCode: 0 };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      warnCli(`  Warning: CHECKLIST stage skipped or failed: ${msg}`);
      return { success: true, exitCode: 0 };
    }
  }

  private async stageAnalyze(): Promise<StageResult> {
    if (this.config.dryRun) {
      dryRunFmt("gwrk-analyze", this.config.backend);
      return { success: true, exitCode: 0 };
    }

    logCliOutput("Stage: ANALYZE");
    try {
      const result = await this.runtime.executeWorkflow(
        "gwrk-analyze",
        `Analyze consistency for feature ${this.config.featureId}`,
        {
          agent: this.config.backend,
          model: this.config.model,
          projectRoot: this.config.cwd,
          quiet: this.config.quiet ?? true,
          tolerant: this.config.tolerant,
        },
      );

      logCliOutput(`  ${result.summary}`);
      return { success: true, exitCode: 0 };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      warnCli(`  Warning: ANALYZE stage skipped or failed: ${msg}`);
      return { success: true, exitCode: 0 };
    }
  }
}
