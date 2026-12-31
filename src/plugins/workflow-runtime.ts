/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execSync } from "node:child_process";
import * as fs from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { logCliOutput, warnCli } from "../adapters/cli/output-scope.js";
import { resolveWorkflowPolicyScope } from "../domain/policy-selection.js";
import { testGenerationContext } from "../domain/test-generation.js";
import type { ProjectProfile } from "../domain/types.js";
import { IntentEngine, type IntentSummary } from "../engine/intent-engine.js";
import { detectProfile } from "../engine/profile-detector.js";
import { conditionPrompt } from "../engine/prompt-conditioner.js";
import {
  type TaskDispatch,
  type TaskResult,
  dispatchToAgent,
} from "../utils/agent.js";
import { resolveWorkflowPin } from "../utils/resolve-agent.js";
import { PluginLoader, PluginNotFoundError } from "./loader.js";
import type { JsonIntent, WorkflowManifest } from "./manifest.js";

/**
 * Extract a JSON object from raw agent output.
 *
 * Handles common agent output patterns:
 * 1. JSON wrapped in markdown code fences (```json ... ```)
 * 2. Multiple JSON blocks (takes the last one — agents often self-correct)
 * 3. Plain text mixed with JSON (ignores the plain text)
 */
export function extractJsonFromOutput(stdout: string): unknown {
  const trimmed = stdout.trim();

  // Step 0a: Unwrap a `--output-format stream-json` event stream.
  // Each line is a standalone JSON event (system / assistant / user / result);
  // the real contract lives in `structured_output` (when `--json-schema` is active)
  // or in the `result` string of the terminal {"type":"result"} event.
  const streamLines = trimmed.split("\n");
  if (streamLines.length > 1) {
    let lastResultPayload: string | undefined;
    let lastStructuredOutput: Record<string, unknown> | undefined;
    for (const raw of streamLines) {
      const line = raw.trim();
      if (!line.startsWith("{") || !line.endsWith("}")) continue;
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue; // not a complete JSON event line (prose, fragment) — ignore
      }
      if (evt && typeof evt === "object" && evt.type === "result") {
        if (
          evt.structured_output &&
          typeof evt.structured_output === "object"
        ) {
          lastStructuredOutput = evt.structured_output as Record<
            string,
            unknown
          >;
        }
        if (typeof evt.result === "string") {
          lastResultPayload = evt.result; // last wins (agent self-correction)
        }
      }
    }
    if (lastStructuredOutput !== undefined) {
      return lastStructuredOutput;
    }
    if (lastResultPayload !== undefined) {
      // Recurse into the payload and let any failure propagate — do NOT fall
      // back to brace-scanning the whole stream, which would match a wrapper
      // event's braces and mask the true failure (mirrors Step 0b's guard).
      return extractJsonFromOutput(lastResultPayload);
    }
  }

  // Step 0b: Unwrap a single `--output-format json` envelope, or return a
  // complete direct JSON object immediately when `type !== "result"` so
  // embedded markdown fences or unbalanced braces in string values never fall
  // through to Step 1 / Step 2.
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    let envelope: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        envelope = parsed as Record<string, unknown>;
      }
    } catch {
      // Not a single well-formed JSON value — fall through to fence/brace scan.
      envelope = undefined;
    }
    if (envelope) {
      if (envelope.type === "result") {
        if (
          envelope.structured_output &&
          typeof envelope.structured_output === "object"
        ) {
          return envelope.structured_output;
        }
        if (typeof envelope.result === "string") {
          return extractJsonFromOutput(envelope.result);
        }
      } else {
        return envelope;
      }
    }
  }

  // Step 1: Extract content from markdown code fences (```json ... ```)
  const fenceBlocks = [...stdout.matchAll(/```(?:json)?\s*\n?([\s\S]*?)```/g)];
  if (fenceBlocks.length > 0) {
    // Try each fenced block in reverse order (last = most likely final answer)
    for (let i = fenceBlocks.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(fenceBlocks[i][1].trim());
        if (typeof parsed === "object" && parsed !== null) {
          return parsed;
        }
      } catch {}
    }
  }

  // Step 2: Try to find bare JSON objects (no fences)
  // Use a balanced-brace approach: find substrings starting with { and ending with }
  // Work backwards from the end (last JSON block is most likely the final output)
  const lines = stdout.split("\n");
  let braceDepth = 0;
  let jsonEnd = -1;
  let jsonStart = -1;

  for (let i = lines.length - 1; i >= 0; i--) {
    for (let j = lines[i].length - 1; j >= 0; j--) {
      const ch = lines[i][j];
      if (ch === "}") {
        if (braceDepth === 0) jsonEnd = i;
        braceDepth++;
      } else if (ch === "{") {
        braceDepth--;
        if (braceDepth === 0) {
          jsonStart = i;
          break;
        }
      }
    }
    if (jsonStart !== -1) break;
  }

  if (jsonStart !== -1 && jsonEnd !== -1) {
    const candidate = lines.slice(jsonStart, jsonEnd + 1).join("\n");
    // Extract just the JSON object part
    const startIdx = candidate.indexOf("{");
    const endIdx = candidate.lastIndexOf("}");
    if (startIdx !== -1 && endIdx !== -1) {
      try {
        return JSON.parse(candidate.substring(startIdx, endIdx + 1));
      } catch {
        // Fall through to error
      }
    }
  }

  throw new Error("Expected JSON object in agent output");
}

/**
 * True when a WRITE_FILE intent would replace an existing file with strictly
 * less content — the signature of an agent that wrote the file natively and
 * then emitted an abbreviated/placeholder WRITE_FILE payload. A `null`
 * `existing` means the file doesn't exist yet, so the write is allowed.
 */
export function wouldShrinkExistingFile(
  existing: string | null,
  incoming: string,
): boolean {
  return existing !== null && incoming.length < existing.length;
}

interface WorkflowOptions {
  /** Intents are the sole artifact contract. Native/prose recovery is disabled. */
  artifactMode?: "intents";
  transformIntents?: (intents: JsonIntent[]) => JsonIntent[];
  validateIntents?: (intents: readonly JsonIntent[]) => void;
  profile?: ProjectProfile;
  /** Assessment requires structured output without mutation intents. */
  reportOnly?: boolean;
  recordedResult?: TaskResult;
  nativeOnly?: boolean;
  allowMissingPrompt?: boolean;
  dispatcher?: (task: TaskDispatch) => Promise<TaskResult>;
  featureDir?: string;
  taskType?: string;
  /** Router defaults apply only when the project has no qualified route. */
  routeDefaults?: { backend: string; model?: string; effort?: string };
  projectRoot?: string;
  /** Owning runner checkout that stores `.runs/models` discovery and evaluation evidence. */
  evidenceRoot?: string;
  agent?: string;
  model?: string;
  effort?: string;
  routeMode?: "pinned" | "provider-default";
  quiet?: boolean;
  tolerant?: boolean;
  /**
   * Optional write-scope allowlist. When set, WRITE_FILE intents targeting
   * paths outside this list are filtered with a warning. Paths are matched
   * as suffixes (e.g. "src/engine/foo.ts" matches intent path ending in that).
   * Test files (*.test.ts, *.spec.ts) and spec artifacts are always allowed.
   */
  allowedPaths?: string[];
}

/** Typed output contract for workflow agent responses. */
interface WorkflowOutput {
  summary?: string;
  intents: JsonIntent[];
}

interface WorkflowResult {
  output?: unknown;
  summary: string;
  intents: JsonIntent[];
  summaries: IntentSummary[];
  logPath?: string;
  taskResult?: TaskResult;
  observedModel?: string;
}

function normalizeObservedModel(value: string | undefined): string {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : "unknown";
}

/**
 * Validates a parsed object against a JSON Schema (lightweight structural check).
 * Checks required properties exist and top-level types match.
 * Throws if validation fails with a descriptive error.
 */
function validateAgainstSchema(
  data: unknown,
  schema: Record<string, unknown>,
  context: string,
): void {
  if (typeof data !== "object" || data === null) {
    throw new Error(
      `Workflow output failed schema constraint: ${context} — expected object, got ${typeof data}.`,
    );
  }

  const obj = data as Record<string, unknown>;

  // Check "type" constraint
  if (schema.type && schema.type !== "object") {
    throw new Error(
      `Workflow output failed schema constraint: ${context} — expected type '${schema.type}'.`,
    );
  }

  // Check "required" properties
  if (Array.isArray(schema.required)) {
    for (const prop of schema.required) {
      if (!(prop in obj)) {
        throw new Error(
          `Workflow output failed schema constraint: ${context} — missing required property '${prop}'.`,
        );
      }
    }
  }

  // Check "properties" type constraints
  if (schema.properties && typeof schema.properties === "object") {
    const propSchemas = schema.properties as Record<
      string,
      Record<string, unknown>
    >;
    for (const [key, propSchema] of Object.entries(propSchemas)) {
      if (key in obj && propSchema.type) {
        const value = obj[key];
        const expectedType = propSchema.type;
        if (expectedType === "array" && !Array.isArray(value)) {
          throw new Error(
            `Workflow output failed schema constraint: ${context} — property '${key}' expected array, got ${typeof value}.`,
          );
        }
        if (expectedType === "string" && typeof value !== "string") {
          throw new Error(
            `Workflow output failed schema constraint: ${context} — property '${key}' expected string, got ${typeof value}.`,
          );
        }
      }
    }
  }
}

/**
 * The WorkflowRuntime resolves and executes workflows (Layer 2.5).
 * It uses the JSON Intent Engine to decouple reasoning from mutation.
 */
export class WorkflowRuntime {
  private loader: PluginLoader;
  private intentEngine: IntentEngine;

  constructor(loader?: PluginLoader, intentEngine?: IntentEngine) {
    this.loader = loader || new PluginLoader();
    this.intentEngine = intentEngine || new IntentEngine();
  }

  /**
   * Resolves a workflow from built-ins or project-local overrides.
   * resolution order: .gwrk/plugins/workflows/ -> ~/.gwrk/plugins/workflows/
   */
  async resolveWorkflow(
    name: string,
    projectRoot?: string,
  ): Promise<WorkflowManifest> {
    const loader = projectRoot
      ? new PluginLoader({ projectDir: projectRoot })
      : this.loader;
    try {
      const plugin = await loader.resolvePlugin(name);
      if (plugin.manifest.type !== "workflow") {
        throw new Error(`Plugin '${name}' is not a workflow.`);
      }
      return plugin.manifest as WorkflowManifest;
    } catch (e) {
      if (e instanceof PluginNotFoundError) {
        throw new Error(`Workflow '${name}' not found.`);
      }
      throw e;
    }
  }

  async renderWorkflowPrompt(
    name: string,
    input: string,
    options: Pick<
      WorkflowOptions,
      "projectRoot" | "profile" | "nativeOnly" | "allowMissingPrompt"
    >,
  ) {
    const loader = options.projectRoot
      ? new PluginLoader({ projectDir: options.projectRoot })
      : this.loader;
    const permitMissingPrompt =
      options.nativeOnly && options.allowMissingPrompt;
    const plugin = await loader.resolvePlugin(name).catch((error) => {
      if (permitMissingPrompt && error instanceof PluginNotFoundError)
        return undefined;
      throw error;
    });
    const manifest = plugin?.manifest as WorkflowManifest | undefined;

    let basePrompt = "";
    if (plugin?.path) {
      const promptPath = path.resolve(
        plugin.path,
        manifest?.prompt || "PROMPT.md",
      );
      try {
        basePrompt = await readFile(promptPath, "utf8");
      } catch (error) {
        if (
          !permitMissingPrompt ||
          (error as NodeJS.ErrnoException).code !== "ENOENT"
        ) {
          throw new Error(
            `Workflow '${name}' is missing PROMPT.md in ${plugin.path}`,
            { cause: error },
          );
        }
      }
      const includes = /<!--\s*@include\s+([^\s]+)\s*-->/g;
      for (const match of [...basePrompt.matchAll(includes)]) {
        const includeTarget = path.resolve(path.dirname(promptPath), match[1]);
        const included = await readFile(includeTarget, "utf8");
        basePrompt = basePrompt.replace(match[0], () => included);
      }
    } else if (!permitMissingPrompt) {
      throw new Error(`Workflow '${name}' has no prompt directory.`);
    }

    const profile =
      options.profile ??
      (await detectProfile(options.projectRoot || process.cwd()));
    const conditionedPrompt =
      name === "gwrk-specify" ||
      name === "gwrk-define-tests" ||
      name === "gwrk-plan" ||
      name === "review-code-cli" ||
      name === "review-code-webapp"
        ? conditionPrompt(basePrompt, profile, { renderUnknownGuards: true })
        : conditionPrompt(basePrompt, profile);

    const userInput = `<user_input>\n${input}\n</user_input>`;
    const outputSchema = manifest?.outputSchema;
    const workflowPrompt =
      name === "gwrk-define-tests"
        ? `${conditionedPrompt}\n\n${testGenerationContext(profile)}`
        : conditionedPrompt;
    const template = options.nativeOnly
      ? workflowPrompt
      : `${workflowPrompt}\n\n<output_contract>\nYour output MUST be a single JSON object matching this schema:\n${JSON.stringify(outputSchema, null, 2)}\n</output_contract>`;

    return {
      template,
      userInput,
      stdin: [template, userInput].filter(Boolean).join("\n\n"),
      profile,
      manifest,
    };
  }

  /**
   * Executes a workflow by resolving its prompt, invoking an agent,
   * parsing the JSON intent output, and executing those intents.
   */
  async executeWorkflow(
    name: string,
    input: string,
    options: WorkflowOptions & { nativeOnly: true },
  ): Promise<WorkflowResult & { taskResult: TaskResult }>;
  async executeWorkflow(
    name: string,
    input: string,
    options?: WorkflowOptions,
  ): Promise<WorkflowResult>;
  async executeWorkflow(
    name: string,
    input: string,
    options: WorkflowOptions = {},
  ): Promise<WorkflowResult> {
    const projectRoot = options.projectRoot || process.cwd();

    if (options.nativeOnly && options.reportOnly) {
      throw new Error(
        "Native execution and report-only execution are mutually exclusive.",
      );
    }
    if (options.recordedResult && !options.reportOnly) {
      throw new Error("Recorded output requires report-only execution.");
    }
    const dispatcher = options.dispatcher ?? dispatchToAgent;
    const { template, userInput, stdin, profile, manifest } =
      await this.renderWorkflowPrompt(name, input, options);
    const outputSchema = manifest?.outputSchema;

    const definitionTask = [
      "gwrk-ontology-construct",
      "gwrk-architecture-assessment",
      "gwrk-define-tests",
      "gwrk-checklist",
      "gwrk-analyze",
    ].includes(name);
    const policyScope = resolveWorkflowPolicyScope(
      name,
      options.taskType ?? (definitionTask ? "define" : undefined),
    );
    const route = options.recordedResult
      ? undefined
      : resolveWorkflowPin(
          policyScope === "implementation" ? "implement" : policyScope,
          projectRoot,
          {
            agent: options.agent,
            model: options.model,
            effort: options.effort,
            routeMode: options.routeMode,
            evidenceRoot: options.evidenceRoot,
          },
        );
    if (route?.preflightBanner) logCliOutput(route.preflightBanner);
    const defaults = route ? undefined : options.routeDefaults;
    const selectedModel = route?.model ?? options.model ?? defaults?.model;
    const routeMode =
      route?.routeMode ??
      options.routeMode ??
      (selectedModel ? undefined : "provider-default");
    const effort =
      route?.effort ??
      options.effort ??
      (options.routeMode === "provider-default" ? undefined : defaults?.effort);
    const effectiveModel =
      routeMode === "provider-default" ? undefined : selectedModel;
    const task: TaskDispatch = {
      type: options.taskType ?? "workflow",
      stdin,
      promptParts: { template, userInput },
      profile,
      agent: route?.backend ?? options.agent ?? defaults?.backend,
      model: effectiveModel,
      ...(effort ? { effort } : {}),
      ...(routeMode ? { routeMode } : {}),
      env: effort ? { GWRK_EFFORT: effort } : undefined,
      featureDir: options.featureDir,
      workDir: projectRoot,
      workflow: name,
      quiet: options.quiet,
      outputSchema:
        !options.nativeOnly && manifest?.enforceOutputSchema
          ? outputSchema
          : undefined,
    };

    if (options.nativeOnly) {
      const taskResult = await dispatcher(task);
      return {
        summary: taskResult.unwrappedStdout ?? taskResult.stdout,
        intents: [],
        summaries: [],
        logPath: taskResult.logPath,
        taskResult,
        observedModel: normalizeObservedModel(taskResult.observedModel),
      };
    }

    // Baseline HEAD captured BEFORE dispatch so hasArtifacts() can detect
    // native work the agent committed during the run (which leaves a clean
    // working tree). `null` when this isn't a git repo / rev-parse fails.
    const headBefore = ((): string | null => {
      try {
        return execSync("git rev-parse HEAD", { cwd: projectRoot })
          .toString()
          .trim();
      } catch {
        return null;
      }
    })();

    const result = options.recordedResult ?? (await dispatcher(task));
    // Detect native artifacts (files the agent wrote directly). Used by both
    // the structured-output safety net and the FR-029 tolerant path below.
    // Counts BOTH uncommitted changes (dirty tree) AND commits the agent made
    // during the run (HEAD moved) — a committed artifact leaves a clean tree,
    // so a status-only check would miss native-writer work that was committed.
    const hasArtifacts = (): boolean => {
      try {
        const dirty =
          execSync("git status --porcelain", { cwd: projectRoot })
            .toString()
            .trim().length > 0;
        if (dirty) return true;
        if (headBefore !== null) {
          const headAfter = execSync("git rev-parse HEAD", { cwd: projectRoot })
            .toString()
            .trim();
          if (headAfter !== headBefore) return true;
        }
        return false;
      } catch {
        return false;
      }
    };

    if (result.timedOut) {
      throw new Error(
        `Workflow execution timed out: ${result.error ?? "incomplete turn"}. Partial artifacts do not establish completion.`,
      );
    }
    if (result.exitCode !== 0 || result.status === "failure") {
      // Safety net: Claude under --json-schema can exhaust its structured-output
      // retries (subtype "error_max_structured_output_retries", exit 1) AFTER
      // writing the deliverable files natively — the work is done, only the
      // report failed to serialize. If artifacts exist, recover it as
      // native-writer success rather than discarding the work.
      const exhaustedStructuredOutput = result.stdout.includes(
        "error_max_structured_output_retries",
      );
      if (
        options.artifactMode !== "intents" &&
        !options.reportOnly &&
        !result.timedOut &&
        result.exitCode !== 0 &&
        exhaustedStructuredOutput &&
        hasArtifacts()
      ) {
        warnCli(
          "[workflow-runtime] Agent exhausted structured-output retries but wrote artifacts natively — recovering as native success.",
        );
        return {
          summary:
            "Agent completed successfully (native execution; structured output not serialized)",
          intents: [],
          summaries: [],
          logPath: result.logPath,
          observedModel: normalizeObservedModel(result.observedModel),
        };
      }
      throw new Error(
        `Workflow execution failed with exit code ${result.exitCode || 1}: ${result.error ?? result.stderr}`,
      );
    }

    // Parse the JSON output from the agent
    let parsedOutput: unknown;
    try {
      parsedOutput =
        result.structuredOutput ??
        extractJsonFromOutput(result.unwrappedStdout ?? result.stdout);
    } catch (e) {
      // FR-029: Tolerate agents that do native work and return prose.
      // If the agent exited 0, treat prose output as synthetic success.
      // T019: Detect agent-native success by checking for committed artifacts
      if (
        options.artifactMode !== "intents" &&
        !options.reportOnly &&
        result.exitCode === 0 &&
        (result.nativeWriter || options.tolerant || hasArtifacts())
      ) {
        const preview = result.stdout.substring(0, 200).replace(/\n/g, " ");
        warnCli(
          `[workflow-runtime] Agent returned prose instead of JSON (tolerant mode). Preview: ${preview}…`,
        );
        return {
          summary:
            "Agent completed successfully (native execution, no JSON intents)",
          intents: [],
          summaries: [],
          logPath: result.logPath,
          observedModel: normalizeObservedModel(result.observedModel),
        };
      }
      // Truncate raw output in error — full output is in the log file
      const preview = result.stdout.substring(0, 200).replace(/\n/g, " ");
      throw new Error(
        `Workflow output failed schema constraint: ${(e as Error).message}. Preview: ${preview}… (see log file for full output)`,
      );
    }

    // FR-L25-001: Validate output against outputSchema
    if (!outputSchema)
      throw new Error(`Workflow '${name}' has no output schema.`);
    validateAgainstSchema(parsedOutput, outputSchema, name);

    // Type-narrow after schema validation
    const output = parsedOutput as WorkflowOutput;

    // Basic validation: must have intents and summary
    if (!output.intents || !Array.isArray(output.intents)) {
      throw new Error(
        `Workflow output failed schema constraint: Missing 'intents' array.`,
      );
    }

    if (options.reportOnly && output.intents.length > 0) {
      throw new Error("Report-only workflow cannot execute mutation intents.");
    }

    if (options.transformIntents) {
      output.intents = options.transformIntents(output.intents);
    }

    options.validateIntents?.(output.intents);

    // FR-L25-001: Filter direct FS edit attempts in RUN_COMMAND intents.
    // Agents sometimes emit redundant RUN_COMMAND intents with shell redirects
    // (> or tee) after already applying changes natively. These are not malicious —
    // they're the agent echoing its work. Filter them instead of throwing.
    output.intents = output.intents.filter((intent) => {
      if (options.artifactMode === "intents") return true;
      if (intent.action === "RUN_COMMAND" && intent.command) {
        if (
          intent.command.includes(">") ||
          intent.command.includes("tee") ||
          intent.command.includes(">>")
        ) {
          warnCli(
            "  ⚠ Filtered RUN_COMMAND intent with shell redirect — agent already applied changes natively.",
          );
          return false;
        }
      }
      // Guard: reject WRITE_FILE intents targeting tasks.json.
      // Review agents use native tools to update tasks.json before emitting their
      // final JSON payload. If we allow WRITE_FILE to execute afterward, it overwrites
      // the native changes with a potentially truncated string from the JSON output.
      if (
        intent.action === "WRITE_FILE" &&
        intent.filePath?.endsWith("tasks.json")
      ) {
        warnCli(
          "  ⚠ Filtered WRITE_FILE intent targeting tasks.json — agent already applied changes natively.",
        );
        return false;
      }

      // Guard: don't clobber a file the agent already wrote natively.
      // Agents with file tools (e.g. claude under --dangerously-skip-
      // permissions) sometimes write the file directly during the run, then
      // emit a WRITE_FILE intent whose `content` is an abbreviated summary or
      // a self-reference ("<full report — written to disk…>"). Executing that
      // would overwrite the real content with a placeholder. If the target
      // already exists and the intent carries less content than what's on
      // disk, keep the on-disk (native) version.
      if (intent.action === "WRITE_FILE" && intent.filePath) {
        const abs = path.resolve(projectRoot, intent.filePath);
        const existing = fs.existsSync(abs)
          ? fs.readFileSync(abs, "utf-8")
          : null;
        const incoming = intent.content ?? "";
        if (wouldShrinkExistingFile(existing, incoming)) {
          warnCli(
            `  ⚠ Kept the on-disk ${intent.filePath} — the agent wrote it directly and the WRITE_FILE intent had less content (${incoming.length} vs ${existing?.length} chars).`,
          );
          return false;
        }
      }

      // Guard: enforce write-scope allowlist when provided.
      // Plan-declared file paths define what a workflow is allowed to write.
      // Test files and spec artifacts are always allowed regardless of allowlist.
      if (
        intent.action === "WRITE_FILE" &&
        intent.filePath &&
        options.allowedPaths &&
        options.allowedPaths.length > 0
      ) {
        const fp = intent.filePath;
        const isTestFile =
          fp.endsWith(".test.ts") ||
          fp.endsWith(".spec.ts") ||
          fp.startsWith("tests/e2e/") ||
          fp.startsWith("e2e/");
        const isSpecArtifact =
          fp.startsWith("specs/") || fp.includes("gap-matrix");
        if (!isTestFile && !isSpecArtifact) {
          const inScope = options.allowedPaths.some(
            (allowed) => fp.endsWith(allowed) || fp.includes(allowed),
          );
          if (!inScope) {
            warnCli(
              `  ⚠ Filtered WRITE_FILE intent outside allowed scope: ${fp}`,
            );
            return false;
          }
        }
      }

      return true;
    });

    // Execute the intents natively
    const summaries = await this.intentEngine.executeIntents(
      output.intents,
      projectRoot,
    );
    if (
      options.artifactMode === "intents" &&
      summaries.some((summary) => summary.status !== "success")
    ) {
      throw new Error("Workflow artifact application failed.");
    }

    return {
      summary: output.summary || "Workflow completed successfully.",
      intents: output.intents,
      summaries,
      logPath: result.logPath,
      output: parsedOutput,
      observedModel: normalizeObservedModel(result.observedModel),
    };
  }
}
