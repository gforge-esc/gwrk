/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import fs from "node:fs";
import path from "node:path";
import {
  GapMatrixHeaderError,
  type GapMatrixRow,
  collectPhaseTestTargets,
  normalizeTestType,
  parseGapMatrixMarkdown,
  resolveGapMatrixRowTask,
} from "../domain/gap-matrix.js";
import { extractPlanTestFiles } from "../domain/test-generation.js";
import {
  getColocatedTestCandidates,
  isPolyglotSourceFile,
  isPolyglotTestFile,
} from "../domain/test-rules.js";
import { getTestExtension } from "../domain/toolchain.js";
import type { ProjectProfile } from "../domain/types.js";
import { isHollowGate, isUnauthoredGate } from "./gate-quality.js";
import type { Phase, Task } from "./state.js";
import {
  TEST_INVOCATION_VERBS,
  getLintCommand,
  getTestCommand,
} from "./toolchain-mapper.js";

// ─── GateBrief interfaces (ADR-005) ──────────────────────────────────────────
// The brief is a structured manifest of what needs gating.
// projectType enables future dispatch to different gate strategies (F014).

export interface GateBrief {
  feature: string;
  projectType: "gwrk-typescript"; // extensible via F014
  tasks: TaskBrief[];
}

interface TaskBrief {
  taskId: string;
  title: string;
  description: string;
  primaryFile: string | null;
  fileType:
    | "typescript"
    | "test"
    | "shell"
    | "markdown"
    | "json"
    | "config"
    | "unknown";
  identifiers: string[];
  doneWhenCommands: string[];
  contractRefs: string[];
}

// ─── Brief generation ────────────────────────────────────────────────────────

/**
 * generateGateBrief — produce a structured JSON brief for LLM gate authoring.
 *
 * This replaces the old generateGates() (ADR-005). The brief describes what
 * each task touches (files, types, identifiers) so the LLM agent can write
 * functional assertions. The brief is context for the LLM, not production gates.
 *
 * Returns the path to the written brief JSON file.
 */
export function generateGateBrief(
  featureDir: string,
  phases: Phase[],
  feature: string,
): string {
  const relativeFeatureDir = path.relative(process.cwd(), featureDir);
  const contractsDir = path.join(featureDir, "contracts");
  const contractFiles = fs.existsSync(contractsDir)
    ? fs
        .readdirSync(contractsDir)
        .filter((f) => f.endsWith(".md"))
        .map((f) => path.join("contracts", f))
    : [];

  const tasks: TaskBrief[] = phases.flatMap((phase) => {
    const doneWhenCommands: string[] = (phase.doneWhen ?? []).flatMap((dw) =>
      [...dw.matchAll(/`([^`]+)`/g)]
        .map((m) => m[1])
        .filter(
          (m) =>
            m.includes(" ") ||
            /^(pnpm|node|gwrk|curl|grep|cat|bash|jq|gh)\b/.test(m),
        ),
    );

    return phase.tasks.map((task) =>
      buildTaskBrief(task, doneWhenCommands, relativeFeatureDir, contractFiles),
    );
  });

  const brief: GateBrief = {
    feature,
    projectType: "gwrk-typescript",
    tasks,
  };

  // Write brief into the feature's .gwrk/ directory so agent sandboxes can read it.
  // /tmp/ is inaccessible from sandboxed agents (e.g., Gemini CLI restricts to workspace).
  const gwrkDir = path.join(featureDir, ".gwrk");
  if (!fs.existsSync(gwrkDir)) {
    fs.mkdirSync(gwrkDir, { recursive: true });
  }
  const briefPath = path.join(gwrkDir, "gate-brief.json");
  fs.writeFileSync(briefPath, JSON.stringify(brief, null, 2));
  return briefPath;
}

// ─── Task brief builder ──────────────────────────────────────────────────────

function buildTaskBrief(
  task: Task,
  doneWhenCommands: string[],
  relativeFeatureDir: string,
  contractFiles: string[],
): TaskBrief {
  const text = `${task.title} ${task.description ?? ""}`;

  // Resolve primary file
  const rawFile =
    text.match(
      /(?:src|tests|docs|scripts|packages|cmd|internal|pkg|crates|app|lib)\/[^\s),]+/,
    )?.[0] ??
    text.match(
      /\b([\w./-]+\.(?:ts|js|py|go|rs|sql|sh|yml|yaml|json|md))\b/,
    )?.[0] ??
    null;
  const primaryFile = rawFile?.replace(/[,;.]$/, "") ?? null;
  const resolvedFile =
    primaryFile &&
    ["plan.md", "spec.md", "data-model.md", "gap-analysis.md"].includes(
      primaryFile,
    )
      ? path.join(relativeFeatureDir, primaryFile)
      : primaryFile;

  // Determine file type
  const fileType = resolvedFile ? classifyFileType(resolvedFile) : "unknown";

  // Extract identifiers
  const identifiers = extractIdentifiers(task.description ?? "");

  // Match done-when commands relevant to this file
  const relevantDoneWhen = resolvedFile
    ? doneWhenCommands.filter((cmd) =>
        cmd.includes(path.basename(resolvedFile)),
      )
    : [];

  // Match contracts by file path or identifier
  const contractRefs = matchContracts(text, contractFiles);

  return {
    taskId: task.id,
    title: task.title,
    description: task.description ?? "",
    primaryFile: resolvedFile,
    fileType,
    identifiers,
    doneWhenCommands: relevantDoneWhen,
    contractRefs,
  };
}

function classifyFileType(filePath: string): TaskBrief["fileType"] {
  const ext = path.extname(filePath);
  if (isPolyglotTestFile(filePath)) return "test";
  if (isPolyglotSourceFile(filePath)) return "typescript";
  if (ext === ".sh") return "shell";
  if (ext === ".md") return "markdown";
  if (ext === ".json") return "json";
  if (ext === ".yml" || ext === ".yaml") return "config";
  return "unknown";
}

function matchContracts(text: string, contractFiles: string[]): string[] {
  const textLower = text.toLowerCase();
  return contractFiles.filter((cf) => {
    const contractName = path.basename(cf, ".md").toLowerCase();
    return textLower.includes(contractName);
  });
}

// ─── Identifier extraction (preserved from original) ─────────────────────────

function extractIdentifiers(description: string): string[] {
  const funcs = [...description.matchAll(/([a-zA-Z0-9_]{3,})\(/g)].map(
    (m) => m[1],
  );
  const ticked = [...description.matchAll(/`([a-zA-Z][a-zA-Z0-9_]{2,})`/g)]
    .map((m) => m[1])
    .filter((b) => !b.includes("/") && !b.includes(".") && !b.includes(" "));
  const schemas = [
    ...description.matchAll(
      /([a-zA-Z0-9_]+(?:Schema|Config|Type|Handler|Routes?))/g,
    ),
  ].map((m) => m[1]);

  return [...new Set([...ticked, ...schemas, ...funcs])];
}

// ─── Gate runner (preserved — still needed after agent writes gates) ──────────

export function generateRunner(gatesDir: string): void {
  const runnerPath = path.join(gatesDir, "run-all-gates.sh");

  const gateFiles = fs.existsSync(gatesDir)
    ? fs.readdirSync(gatesDir).filter((f) => /^T\d+-gate\.sh$/.test(f))
    : [];

  // No convention gate files → no runner. A runner over an empty glob ends on
  // `[ $FAILED -eq 0 ]` with TOTAL=0 and exits 0, handing every consumer
  // (the review PROMPTs, a human running it by hand) a vacuous pass. Consumers
  // all guard on `-f`, so absence degrades correctly; a lie does not.
  if (gateFiles.length === 0) {
    if (fs.existsSync(runnerPath)) fs.unlinkSync(runnerPath);
    return;
  }

  fs.writeFileSync(
    runnerPath,
    `#!/bin/bash
# Hard Gate Runner — runs all T*-gate.sh scripts sequentially
set -e

# Pre-flight: compilation gate must pass before individual gates
if [ -f "package.json" ]; then
    echo "▸ pnpm build (compile gate)..."
    if pnpm build > /dev/null 2>&1; then
        echo "✅ PASS"
    else
        echo "❌ FAIL — pnpm build failed. Fix TypeScript errors before shipping." >&2
        exit 1
    fi
elif [ -f "Cargo.toml" ]; then
    echo "▸ cargo check (compile gate)..."
    if cargo check > /dev/null 2>&1; then
        echo "✅ PASS"
    else
        echo "❌ FAIL — cargo check failed." >&2
        exit 1
    fi
elif [ -f "go.mod" ]; then
    echo "▸ go build ./... (compile gate)..."
    if go build ./... > /dev/null 2>&1; then
        echo "✅ PASS"
    else
        echo "❌ FAIL — go build failed." >&2
        exit 1
    fi
fi

PASSED=0; FAILED=0; TOTAL=0
GATES=$(ls "$(dirname "$0")"/T*-gate.sh 2>/dev/null | sort)
echo "────────────────────────────────────────"
echo "  GWRK HARD GATE RUNNER"
echo "────────────────────────────────────────"
for gate in $GATES; do
    TOTAL=$((TOTAL + 1))
    echo -n "▸ $(basename "$gate")... "
    if "$gate" > /dev/null 2>&1; then
        echo "✅ PASS"; PASSED=$((PASSED + 1))
    else
        echo "❌ FAIL"; FAILED=$((FAILED + 1))
    fi
done
echo "────────────────────────────────────────"
echo "  $PASSED passed, $FAILED failed / $TOTAL total"
echo "────────────────────────────────────────"
if [ "$TOTAL" -eq 0 ]; then
    echo "❌ FAIL — no T*-gate.sh found next to this runner; refusing to report a pass over zero gates." >&2
    exit 1
fi
[ $FAILED -eq 0 ]
`,
    { mode: 0o755 },
  );
}

// ─── Hollow Gate Linter (ADR-005) ────────────────────────────────────────────

const FUNCTIONAL_VERBS = [
  "pnpm build",
  "pnpm test",
  // Polyglot test harnesses (ADR-005 §11): vitest, jest, pytest, cargo test,
  // go test, node --test, make — so a legitimate non-vitest gate isn't hollow.
  ...TEST_INVOCATION_VERBS,
  "grep -q",
  "jq ",
  "curl ",
  "bash -n",
  "node ",
  "gwrk ",
];

/**
 * lintGateScript — detect hollow gates that violate ADR-005 gate quality rules.
 *
 * Returns an array of violation strings. Empty array = gate is valid.
 */
export function lintGateScript(content: string): string[] {
  const violations: string[] = [];
  const lines = content
    .split("\n")
    .filter((l) => !l.startsWith("#") && l.trim().length > 0);

  // Filter out set -euo pipefail and echo lines (boilerplate, not assertions)
  const assertionLines = lines.filter(
    (l) => !l.trim().startsWith("set ") && !l.trim().startsWith("echo "),
  );

  if (assertionLines.length === 0) {
    violations.push("no assertions (only boilerplate)");
    return violations;
  }

  // Check: test -f as sole assertion type
  const hasTestF = assertionLines.some((l) => /\btest\s+-f\b/.test(l));
  const hasFunctionalVerb = assertionLines.some((l) =>
    FUNCTIONAL_VERBS.some((verb) => l.includes(verb)),
  );

  if (hasTestF && !hasFunctionalVerb) {
    violations.push("test -f as sole assertion (hollow gate)");
  }

  // Check: no functional assertion verbs at all
  if (!hasFunctionalVerb && !hasTestF) {
    violations.push("no functional assertions found");
  }

  return violations;
}

/**
 * lintAllGates — scan all gate scripts in a directory and return violations.
 *
 * Returns a map of gate filename → violations. Only includes gates with violations.
 */
function lintAllGates(gatesDir: string): Map<string, string[]> {
  const violations = new Map<string, string[]>();

  if (!fs.existsSync(gatesDir)) return violations;

  const gateFiles = fs
    .readdirSync(gatesDir)
    .filter((f) => /^T\d+-gate\.sh$/.test(f));

  for (const file of gateFiles) {
    const content = fs.readFileSync(path.join(gatesDir, file), "utf-8");
    const issues = lintGateScript(content);
    if (issues.length > 0) {
      violations.set(file, issues);
    }
  }

  return violations;
}

// ─── Gap Matrix types and parser (ADR-005 §8) ────────────────────────────────

export { GapMatrixHeaderError, normalizeTestType };
export type { GapMatrixRow };

/** Outcome of a gate-generation pass with separate buckets per disposition. */
export interface GateGenResult {
  generated: number;
  inline: number;
  preserved: number;
  unmapped: number;
  unmappedRows: string[];
  skipped: number;
  invalidGateIds: string[];
}

/**
 * hasSubstantiveInlineGate — does this task already carry a real inline gate?
 *
 * runTaskGate resolves strategy 1 (the convention file `gates/<id>-gate.sh`)
 * BEFORE strategy 3 (the inline `gateScript`), so writing a generated file for a
 * task that already has an authored inline gate silently REPLACES the richer
 * gate with the weaker one — and gwrk then reports the weaker verdict. Mirrors
 * runTaskGate's own definition of "inline": a gateScript that does not resolve
 * to a file, is not a bare script path, and is neither hollow nor unauthored.
 */
function hasSubstantiveInlineGate(task: Task, featureDir: string): boolean {
  const gs = (task.gateScript ?? "").trim();
  if (!gs) return false;
  // Strategy 2 — gateScript names an existing file, so it is not inline.
  if (fs.existsSync(path.join(featureDir, gs))) return false;
  // A bare `.sh` path that merely does not exist yet is still not inline shell.
  if (!/[\n;&|]/.test(gs) && /^[\w./-]+\.sh$/.test(gs)) return false;
  return !isHollowGate(gs) && !isUnauthoredGate(gs);
}

/**
 * parseGapMatrix — read and parse a gap-matrix.md file.
 *
 * Delegates pure markdown parsing to `parseGapMatrixMarkdown`.
 * Returns [] when the file is absent or contains no gap-matrix table.
 * Throws GapMatrixHeaderError when a table is present but a required column is
 * missing — never returns a partial parse.
 */
export function parseGapMatrix(gapMatrixPath: string): GapMatrixRow[] {
  if (!fs.existsSync(gapMatrixPath)) {
    return [];
  }

  const content = fs.readFileSync(gapMatrixPath, "utf-8");
  return parseGapMatrixMarkdown(content);
}

/**
 * syncPhaseTestTargetsFromGapMatrix — merge behavioral gap-matrix test files
 * into each matching phase's `testTargets` array without duplicates.
 *
 * Returns true when any phase's `testTargets` array changed.
 */
export function syncPhaseTestTargetsFromGapMatrix(
  gapMatrixPath: string,
  phases: Phase[],
): boolean {
  if (!fs.existsSync(gapMatrixPath)) {
    return false;
  }

  const rows = parseGapMatrix(gapMatrixPath);
  if (rows.length === 0) {
    return false;
  }

  const collected = collectPhaseTestTargets(rows, phases);
  let changed = false;

  for (const phase of phases) {
    const extraTargets = collected.get(phase.id);
    if (!extraTargets || extraTargets.length === 0) continue;

    const existing = phase.testTargets ?? [];
    const seen = new Set(existing);
    const merged = [...existing];
    let phaseChanged = false;

    for (const target of extraTargets) {
      if (!seen.has(target)) {
        seen.add(target);
        merged.push(target);
        phaseChanged = true;
      }
    }

    if (phaseChanged) {
      phase.testTargets = merged;
      changed = true;
    }
  }

  return changed;
}

// ─── Deterministic vitest gate generation (ADR-005 §8) ───────────────────────

/**
 * generateDeterministicGates — produce deterministic gate scripts from a gap matrix.
 *
 * For each gap matrix row where testExists is true and testType is
 * unit/functional/integration/e2e, resolves the owning task by phase and
 * requirement ID and generates a profile-driven gate script.
 *
 * Respects # AUTHORED preservation and inline gate precedence, reporting
 * generated, inline, preserved, unmapped, and skipped counts separately.
 */
export function generateDeterministicGates(
  featureDir: string,
  gapMatrixPath: string,
  phases: Phase[],
  profile: ProjectProfile = { type: "unknown" },
): GateGenResult {
  const rows = parseGapMatrix(gapMatrixPath);
  const gatesDir = path.join(featureDir, "gates");

  const planPath = path.join(featureDir, "plan.md");
  const featurePlanTestFiles = fs.existsSync(planPath)
    ? extractPlanTestFiles(
        fs.readFileSync(planPath, "utf-8"),
        getTestExtension(profile),
      )
    : [];
  const phaseRefs =
    featurePlanTestFiles.length > 0
      ? phases.map((phase) => ({
          ...phase,
          planTestFiles: featurePlanTestFiles,
        }))
      : phases;

  if (!fs.existsSync(gatesDir)) {
    fs.mkdirSync(gatesDir, { recursive: true });
  }

  const validTaskIds = new Set<string>();
  const tasksById = new Map<string, Task>();
  for (const phase of phases) {
    for (const task of phase.tasks) {
      validTaskIds.add(task.id);
      tasksById.set(task.id, task);
    }
  }
  const invalidGateIds = new Set<string>();
  const unmappedRows: string[] = [];

  let generated = 0;
  let inline = 0;
  let preserved = 0;
  let unmapped = 0;
  let skipped = 0;

  // Group behavioral rows by resolved task ID to combine multiple AC assertions into one gate
  const gateGroups = new Map<string, GapMatrixRow[]>();
  for (const row of rows) {
    if (row.testType === "structural" || !row.testExists || !row.testFile) {
      skipped++;
      continue;
    }

    const resolvedGate = resolveGapMatrixRowTask(row, phaseRefs);
    if (!resolvedGate || !validTaskIds.has(resolvedGate)) {
      if (row.gate && !validTaskIds.has(row.gate)) {
        invalidGateIds.add(row.gate);
      } else if (resolvedGate && !validTaskIds.has(resolvedGate)) {
        invalidGateIds.add(resolvedGate);
      }
      unmapped++;
      unmappedRows.push(
        `${row.ac} (${row.testFile}, phase=${row.phase ?? "unspecified"})`,
      );
      continue;
    }

    // Never shadow an authored inline gate with a generated convention file.
    const ownerTask = tasksById.get(resolvedGate);
    if (ownerTask && hasSubstantiveInlineGate(ownerTask, featureDir)) {
      inline++;
      continue;
    }

    const existing = gateGroups.get(resolvedGate) ?? [];
    existing.push({ ...row, gate: resolvedGate });
    gateGroups.set(resolvedGate, existing);
  }

  for (const [gateId, gateRows] of gateGroups) {
    const gatePath = path.join(gatesDir, `${gateId}-gate.sh`);

    // Preserve PE-authored gates (# AUTHORED without gap-matrix marker).
    // LLM-authored gates (# GENERATED) are overwritable by deterministic vitest gates.
    // Gap-matrix generated gates (# Generated from gap-matrix.md) are always regenerated.
    if (fs.existsSync(gatePath)) {
      const existingContent = fs.readFileSync(gatePath, "utf-8");
      if (
        existingContent.includes("# AUTHORED") &&
        !existingContent.includes("# Generated from gap-matrix.md")
      ) {
        preserved += gateRows.length;
        continue;
      }
    }

    // Build vitest invocations — one per unique test file
    const fileGroups = new Map<string, string[]>();
    for (const row of gateRows) {
      if (!row.testFile) continue;
      const acList = fileGroups.get(row.testFile) ?? [];
      acList.push(row.ac);
      fileGroups.set(row.testFile, acList);
    }

    // Test assertions: run appropriate test command
    const testInvocations = [...fileGroups.entries()]
      .map(([file, acs]) => {
        const grepPattern = acs.join("|");
        const cmd = getTestCommand(profile, [file], grepPattern);
        if (cmd === null) {
          // Project declares no test toolchain → honest-fail rather than emit
          // a "null" invocation (ADR-005 §11 / §10.2.5).
          return `echo "FAIL: ${gateId} — no test toolchain configured (${file})" >&2; exit 1`;
        }
        return `${cmd} \\
  || { echo "FAIL: ${gateId} — test failed for ${file}" >&2; exit 1; }`;
      })
      .join("\n\n");

    // Lint assertions: appropriate linter on source files
    const sourceFiles = [...fileGroups.keys()]
      .map((testFile) => {
        let sourceFile = testFile.replace(
          /\.(?:test|spec)\.([cm]?[jt]sx?)$/,
          ".$1",
        );
        sourceFile = sourceFile.replace(/_test\.go$/, ".go");
        if (path.basename(sourceFile).startsWith("test_")) {
          sourceFile = path.join(
            path.dirname(sourceFile),
            path.basename(sourceFile).replace(/^test_/, ""),
          );
        }
        return sourceFile;
      })
      .filter((f) => fs.existsSync(path.resolve(f)));

    const lintCmd = getLintCommand(profile, sourceFiles);
    const lintInvocations = lintCmd
      ? `${lintCmd} \\
  || { echo "FAIL: ${gateId} — lint errors" >&2; exit 1; }`
      : "";

    const title =
      gateRows[0]?.criterion ?? `Gate ${gateId} — deterministic verification`;

    const gateContent = `#!/bin/bash
set -euo pipefail
# AUTHORED
# Gate: ${gateId} — ${title}
# Generated from gap-matrix.md (deterministic test gate)

# ── BEHAVIORAL: Tests must pass ──
${testInvocations}

# ── HYGIENE: Source files must lint clean ──
${lintInvocations || "# (no source files or no configured linter)"}

echo "PASS: ${gateId} — tests pass + lint clean"
`;

    fs.writeFileSync(gatePath, gateContent, { mode: 0o755 });
    generated += gateRows.length;
  }

  return {
    generated,
    inline,
    preserved,
    unmapped,
    unmappedRows,
    skipped,
    invalidGateIds: [...invalidGateIds],
  };
}

// ─── Filesystem-convention gate generation (FM-1/2/3 fallback) ───────────────

/**
 * discoverTestFile — given a source file path, check if a conventional
 * test file exists (foo.ts → foo.test.ts).
 *
 * Returns the test file path if found, null otherwise.
 */
export function discoverTestFile(sourceFile: string): string | null {
  if (!sourceFile) return null;

  // If the file IS a test file, return it directly
  if (isPolyglotTestFile(sourceFile)) {
    return fs.existsSync(sourceFile) ? sourceFile : null;
  }

  if (!isPolyglotSourceFile(sourceFile)) return null;

  const ext = path.extname(sourceFile);
  const defaultTestExt = [
    ".js",
    ".mjs",
    ".cjs",
    ".jsx",
    ".ts",
    ".mts",
    ".cts",
    ".tsx",
  ].includes(ext)
    ? `.test${ext}`
    : ext === ".py"
      ? ".py"
      : ext === ".go"
        ? "_test.go"
        : ext === ".rs"
          ? ".rs"
          : ".test.ts";

  for (const candidate of getColocatedTestCandidates(
    sourceFile,
    defaultTestExt,
  )) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

function formatTestInvocationForFile(testFile: string): string {
  if (testFile.endsWith(".py")) {
    return `pytest ${testFile}`;
  }
  if (testFile.endsWith("_test.go")) {
    const pkgDir = path.posix.dirname(testFile.replace(/\\/g, "/"));
    return `go test -v ./${pkgDir === "." ? "" : pkgDir}`;
  }
  if (testFile.endsWith(".rs")) {
    const stem = path.basename(testFile, ".rs");
    return `cargo test --test ${stem}`;
  }
  return `pnpm vitest run ${testFile} --reporter=verbose`;
}

/**
 * generateFilesystemGates — produce deterministic vitest gate scripts
 * from task descriptions WITHOUT requiring a gap matrix.
 *
 * For each task, extracts the primary file from the title/description,
 * checks if a corresponding .test.ts file exists, and generates a
 * vitest gate script.
 *
 * This is the fallback path when gap-matrix.md is unavailable (FM-1/2/3).
 * Respects # AUTHORED preservation — existing gates are never overwritten.
 *
 * Returns counts of generated and skipped gates.
 */
export function generateFilesystemGates(
  featureDir: string,
  phases: Phase[],
): GateGenResult {
  const gatesDir = path.join(featureDir, "gates");

  if (!fs.existsSync(gatesDir)) {
    fs.mkdirSync(gatesDir, { recursive: true });
  }

  let generated = 0;
  let skipped = 0;

  for (const phase of phases) {
    // Collect test files for this phase (for the test strategy gate)
    const phaseTestFiles: string[] = [];

    for (const task of phase.tasks) {
      const gatePath = path.join(gatesDir, `${task.id}-gate.sh`);

      // Preserve PE-authored gates
      if (fs.existsSync(gatePath)) {
        const existingContent = fs.readFileSync(gatePath, "utf-8");
        if (
          existingContent.includes("# AUTHORED") &&
          !existingContent.includes("# Generated from filesystem convention")
        ) {
          skipped++;
          continue;
        }
      }

      const text = `${task.title} ${task.description ?? ""}`;

      // Skip "test strategy" meta-tasks — handled separately below
      if (text.toLowerCase().includes("test strategy")) {
        continue;
      }

      // Extract primary file from task title/description
      const rawFile =
        text.match(
          /(?:src|tests|docs|scripts|packages|cmd|internal|pkg|crates|app|lib)\/[^\s),]+/,
        )?.[0] ??
        text.match(
          /\b([\w./-]+\.(?:ts|js|py|go|rs|sql|sh|yml|yaml|json|md))\b/,
        )?.[0] ??
        null;
      const primaryFile = rawFile?.replace(/[,;.]$/, "") ?? null;

      if (!primaryFile) {
        skipped++;
        continue;
      }

      // K.TO-BE §3: Validate file exists at generation time.
      // Catches hallucinated/stale filenames from task descriptions
      // before they become gates that fail at ship time.
      const featureProjectRoot = path.resolve(featureDir, "../..");
      const resolvedPrimary = fs.existsSync(primaryFile)
        ? primaryFile
        : path.join(featureProjectRoot, primaryFile);
      if (!fs.existsSync(resolvedPrimary)) {
        skipped++;
        continue;
      }

      // Discover corresponding test file
      const rawTestFile = discoverTestFile(resolvedPrimary);
      const testFile =
        rawTestFile && resolvedPrimary !== primaryFile
          ? path.relative(featureProjectRoot, rawTestFile).replace(/\\/g, "/")
          : rawTestFile;
      if (!testFile) {
        // No test file found — generate a file-existence gate as minimum
        const gateContent = `#!/bin/bash
set -euo pipefail
# AUTHORED
# Gate: ${task.id} — ${task.title}
# Generated from filesystem convention (no test file found)

test -f ${primaryFile} || { echo "FAIL: ${task.id} — file not found: ${primaryFile}" >&2; exit 1; }

echo "PASS: ${task.id} — ${task.title}"
`;
        fs.writeFileSync(gatePath, gateContent, { mode: 0o755 });
        generated++;
        continue;
      }

      // Track for phase test strategy gate
      if (!phaseTestFiles.includes(testFile)) {
        phaseTestFiles.push(testFile);
      }

      const testCmd = formatTestInvocationForFile(testFile);
      const gateContent = `#!/bin/bash
set -euo pipefail
# AUTHORED
# Gate: ${task.id} — ${task.title}
# Generated from filesystem convention (deterministic test gate)

test -f ${primaryFile} || { echo "FAIL: ${task.id} — file not found: ${primaryFile}" >&2; exit 1; }

${testCmd} \\
  || { echo "FAIL: ${task.id} — test failed for ${testFile}" >&2; exit 1; }

echo "PASS: ${task.id} — ${task.title}"
`;
      fs.writeFileSync(gatePath, gateContent, { mode: 0o755 });
      generated++;
    }

    // Generate test strategy gate (if phase has a test strategy task)
    const testStrategyTask = phase.tasks.find((t) =>
      t.title.toLowerCase().includes("test strategy"),
    );
    if (testStrategyTask && phaseTestFiles.length > 0) {
      const strategyGatePath = path.join(
        gatesDir,
        `${testStrategyTask.id}-gate.sh`,
      );

      // Preserve PE-authored gates
      if (fs.existsSync(strategyGatePath)) {
        const existingContent = fs.readFileSync(strategyGatePath, "utf-8");
        if (
          existingContent.includes("# AUTHORED") &&
          !existingContent.includes("# Generated from filesystem convention")
        ) {
          skipped++;
          continue;
        }
      }

      const testInvocations = phaseTestFiles
        .map(
          (f) =>
            `${formatTestInvocationForFile(f)} \\
  || { echo "FAIL: ${testStrategyTask.id} — ${f} failed" >&2; exit 1; }`,
        )
        .join("\n\n");

      const gateContent = `#!/bin/bash
set -euo pipefail
# AUTHORED
# Gate: ${testStrategyTask.id} — ${testStrategyTask.title}
# Generated from filesystem convention (deterministic vitest gate)

${testInvocations}

echo "PASS: ${testStrategyTask.id} — ${testStrategyTask.title}"
`;
      fs.writeFileSync(strategyGatePath, gateContent, { mode: 0o755 });
      generated++;
    }
  }

  return {
    generated,
    inline: 0,
    preserved: 0,
    unmapped: 0,
    unmappedRows: [],
    skipped,
    invalidGateIds: [],
  };
}
