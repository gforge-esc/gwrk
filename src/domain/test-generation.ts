/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import path from "node:path";
import { isPolyglotTestFile } from "./test-rules.js";
import { getTestCommand, getTestExtension } from "./toolchain.js";
import type { ProjectProfile } from "./types.js";

export interface ArtifactIntent {
  action: string;
  filePath?: string;
  content?: string;
}

export class TestGenerationValidationError extends Error {
  readonly errors: readonly string[];

  constructor(errors: readonly string[]) {
    const normalized = errors.filter((entry) => entry.trim().length > 0);
    const list =
      normalized.length > 0
        ? normalized
        : ["Test generation validation failed."];
    const message =
      list.length === 1
        ? list[0]
        : [
            `Test generation validation failed (${list.length} issues):`,
            ...list.map((entry, idx) => `${idx + 1}. ${entry}`),
          ].join("\n");
    super(message);
    this.name = "TestGenerationValidationError";
    this.errors = list;
  }
}

export interface TestGenerationValidationContext {
  /** Relative paths already present in the repository checkout. */
  existingFiles?: ReadonlySet<string>;
  /** Optional pure predicate alternative to existingFiles. */
  fileExists?: (relPath: string) => boolean;
  /** Enforce @phase N tags, Phase > 1 skip wrappers, and dynamic imports. */
  requirePhaseContracts?: boolean;
  /** Targeted phase number for single-phase runs (e.g. 55). */
  targetPhase?: number;
  /** Declared test file paths extracted from plan.md for the active phase. */
  expectedTestFiles?: readonly string[];
  /** Existing feature gap-matrix.md content used to reject dropped non-target phases. */
  existingGapMatrix?: string;
}

export const GAP_MATRIX_COLUMNS = [
  "AC",
  "Acceptance Criterion",
  "Test Type",
  "Test File",
  "Test Exists",
  "Gate",
] as const;

const PHASE_VALUE_RE = /^(?:phase[\s_-]*)?0*([1-9]\d*)$/i;
const PHASE_TAG_RE = /@phase\s+0*([1-9]\d*)\b/gi;
const SKIP_WRAPPER_RE =
  /\b(?:describe|it|test)\.skip\b|@(?:pytest\.mark|unittest)\.skip\b|#\[ignore\b|\bt\.Skip\b/;
const STATIC_IMPORT_FROM_RE =
  /(?:^|\n)[ \t]*import\s+(?:type\s+)?[^;'"`()]*?\s+from\s+["'](\.[^"']+)["']/g;
const STATIC_IMPORT_SIDE_EFFECT_RE =
  /(?:^|\n)[ \t]*import\s+["'](\.[^"']+)["']/g;
const STATIC_REEXPORT_FROM_RE =
  /(?:^|\n)[ \t]*export\s+(?:type\s+)?(?:\*|\{[^;]*?\})\s+from\s+["'](\.[^"']+)["']/g;

function splitMarkdownRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function isSeparatorRow(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

function parsePhaseNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "-" || trimmed === "—") return null;
  const match = trimmed.match(PHASE_VALUE_RE);
  if (!match) return Number.NaN;
  return Number.parseInt(match[1], 10);
}

function stripBackticks(value: string): string {
  return value.trim().replace(/^`+|`+$/g, "");
}

function extractPhaseTags(content: string): Set<number> {
  const tags = new Set<number>();
  for (const match of content.matchAll(PHASE_TAG_RE)) {
    tags.add(Number.parseInt(match[1], 10));
  }
  return tags;
}

function extractStaticRelativeImports(content: string): string[] {
  const specifiers: string[] = [];
  for (const pattern of [
    STATIC_IMPORT_FROM_RE,
    STATIC_IMPORT_SIDE_EFFECT_RE,
    STATIC_REEXPORT_FROM_RE,
  ]) {
    for (const match of content.matchAll(pattern)) {
      if (match[1]) specifiers.push(match[1]);
    }
  }
  return specifiers;
}

function resolveImportCandidates(
  testFilePath: string,
  specifier: string,
): string[] {
  const dir = path.posix.dirname(testFilePath);
  const resolved = path.posix.normalize(path.posix.join(dir, specifier));
  if (resolved === ".." || resolved.startsWith("../")) {
    return [];
  }
  const candidates = new Set<string>([resolved]);

  if (resolved.endsWith(".js")) {
    const stem = resolved.slice(0, -3);
    for (const ext of [".ts", ".tsx", ".mts", ".cts", ".jsx", ".mjs"]) {
      candidates.add(`${stem}${ext}`);
    }
  } else if (resolved.endsWith(".jsx")) {
    const stem = resolved.slice(0, -4);
    candidates.add(`${stem}.tsx`);
    candidates.add(`${stem}.ts`);
  } else if (resolved.endsWith(".mjs")) {
    const stem = resolved.slice(0, -4);
    candidates.add(`${stem}.mts`);
    candidates.add(`${stem}.ts`);
  } else if (resolved.endsWith(".cjs")) {
    const stem = resolved.slice(0, -4);
    candidates.add(`${stem}.cts`);
    candidates.add(`${stem}.ts`);
  } else if (!path.posix.extname(resolved)) {
    for (const suffix of [
      ".ts",
      ".tsx",
      ".js",
      ".jsx",
      ".mjs",
      ".cjs",
      "/index.ts",
      "/index.tsx",
      "/index.js",
      "/index.mjs",
    ]) {
      candidates.add(`${resolved}${suffix}`);
    }
  }

  return [...candidates];
}

const RESERVED_PATH_SEGMENTS = new Set([
  ".git",
  ".gwrk",
  ".runs",
  "node_modules",
]);
const MAX_PHASE_PLAN_CHARS = 12_000;
const PLAN_PATH_TOKEN_RE =
  /`([^`\s]+\/[^`\s]+\.[A-Za-z0-9]+)`|(?:^|[\s"'(=:])([A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]+)/gm;

function normalizeRelativePosixPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/[,;.:)]+$/, "");
}

/**
 * Extract declared test file paths from a phase plan section.
 * Covers Files lists, Test Strategy tables, and Done When commands.
 */
export function extractPlanTestFiles(
  phaseSection: string,
  testExtension: string,
): string[] {
  const seen = new Set<string>();
  const results: string[] = [];

  for (const match of phaseSection.matchAll(PLAN_PATH_TOKEN_RE)) {
    const raw = match[1] ?? match[2];
    if (!raw) continue;
    const candidate = normalizeRelativePosixPath(raw);
    if (!candidate || candidate.startsWith("/")) continue;
    const parts = candidate.split("/");
    if (parts.some((part) => !part || part === ".." || part === ".")) continue;
    if (parts[0] === "specs") continue;
    if (parts.some((part) => RESERVED_PATH_SEGMENTS.has(part))) continue;
    if (!isPolyglotTestFile(candidate, testExtension)) continue;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    results.push(candidate);
  }

  return results;
}

/**
 * Build a phase-scoped contract block injected into gwrk-define-tests prompts.
 */
export function formatPhaseContractContext(options: {
  featureId: string;
  phaseNumber?: number;
  planTestFiles?: readonly string[];
  phaseSection?: string;
}): string {
  const { featureId, phaseNumber, planTestFiles = [], phaseSection } = options;
  if (phaseNumber === undefined && planTestFiles.length === 0) {
    return "";
  }

  const lines: string[] = ["<phase_contract>"];
  lines.push(`Feature: ${featureId}`);
  if (phaseNumber !== undefined) {
    const padded = String(phaseNumber).padStart(2, "0");
    lines.push(
      `Target phase: phase-${padded} (docblock tag: @phase ${phaseNumber})`,
    );
    if (phaseNumber > 1) {
      lines.push(
        `Skip wrapper requirement: MANDATORY. Phase ${phaseNumber} is after Phase 1. Wrap every new Phase ${phaseNumber} test block in a skip wrapper (describe.skip, it.skip, test.skip, @pytest.mark.skip, @unittest.skip, #[ignore], or t.Skip) so baseline runs stay green. Do not expect new Phase ${phaseNumber} tests to fail before activation; gwrk ship activates them later.`,
      );
    } else {
      lines.push(
        "Skip wrapper requirement: Phase 1 tests run active (unskipped) so they fail before implementation.",
      );
    }
    lines.push(
      `Gap matrix preservation: keep all existing phases in specs/${featureId}/gap-matrix.md. For large matrices, emit only Phase ${phaseNumber} rows in a canonical gap-matrix table and the runner will merge them into the existing file without dropping other phases.`,
    );
  }

  if (planTestFiles.length > 0) {
    lines.push("Declared plan test files:");
    for (const file of planTestFiles) {
      lines.push(`- ${file}`);
    }
    lines.push(
      "Use ONLY these declared plan test file paths. Do not invent unlisted test files. Preserve existing passing tests when updating an existing file.",
    );
  }

  if (phaseSection?.trim()) {
    const trimmed = phaseSection.trim();
    const bounded =
      trimmed.length > MAX_PHASE_PLAN_CHARS
        ? `${trimmed.slice(0, MAX_PHASE_PLAN_CHARS)}\n[truncated]`
        : trimmed;
    lines.push("<phase_plan>");
    lines.push(bounded);
    lines.push("</phase_plan>");
  }

  lines.push("</phase_contract>");
  return lines.join("\n");
}

interface ParsedGapMatrixTable {
  headerIdx: number;
  endIdx: number;
  headers: string[];
  acIndex: number;
  phaseIndex: number;
  rows: Array<{
    lineIdx: number;
    rawLine: string;
    cells: string[];
    ac: string;
    phaseNum: number | null;
  }>;
}

function parseCanonicalGapMatrixTables(
  markdown: string,
): ParsedGapMatrixTable[] {
  const lines = markdown.split(/\r?\n/);
  const tables: ParsedGapMatrixTable[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]?.trim() ?? "";
    if (!line.startsWith("|")) {
      i++;
      continue;
    }
    const headers = splitMarkdownRow(line).map((h) => h.toLowerCase());
    if (
      GAP_MATRIX_COLUMNS.some((col) => !headers.includes(col.toLowerCase()))
    ) {
      i++;
      continue;
    }
    const acIndex = headers.indexOf("ac");
    const phaseIndex = headers.indexOf("phase");
    const headerIdx = i;
    const rows: ParsedGapMatrixTable["rows"] = [];
    let j = i + 1;
    while (j < lines.length) {
      const rowLine = lines[j] ?? "";
      if (!rowLine.trim().startsWith("|")) break;
      const cells = splitMarkdownRow(rowLine);
      if (!isSeparatorRow(cells)) {
        const ac = cells[acIndex] ?? "";
        const phaseNum =
          phaseIndex >= 0 ? parsePhaseNumber(cells[phaseIndex] ?? "") : null;
        rows.push({ lineIdx: j, rawLine: rowLine, cells, ac, phaseNum });
      }
      j++;
    }
    tables.push({
      headerIdx,
      endIdx: j,
      headers,
      acIndex,
      phaseIndex,
      rows,
    });
    i = j;
  }

  return tables;
}

function formatMatrixRowForHeaders(
  rowCells: readonly string[],
  sourceHeaders: readonly string[],
  targetHeaders: readonly string[],
): string {
  const byHeader = new Map<string, string>();
  sourceHeaders.forEach((header, idx) => {
    byHeader.set(header, rowCells[idx] ?? "");
  });
  const mapped = targetHeaders.map((header) => byHeader.get(header) ?? "");
  return `| ${mapped.join(" | ")} |`;
}

/**
 * Merge a pure single-phase gap-matrix delta into an existing multi-phase
 * gap-matrix.md without dropping any non-target phases or sections.
 * Returns null when the incoming matrix already spans multiple phases or
 * contains no target-phase rows, leaving truncation checks to reject it.
 */
export function mergePhaseRowsIntoGapMatrix(
  existingMatrix: string,
  incomingMatrix: string,
  targetPhase: number,
): string | null {
  const existingTables = parseCanonicalGapMatrixTables(existingMatrix);
  const incomingTables = parseCanonicalGapMatrixTables(incomingMatrix);
  if (existingTables.length === 0 || incomingTables.length === 0) {
    return null;
  }

  const targetTable = existingTables[existingTables.length - 1];
  if (targetTable.phaseIndex < 0) {
    return null;
  }

  const incomingEntries = incomingTables.flatMap((table) =>
    table.rows.map((row) => ({ table, row })),
  );
  if (incomingEntries.length === 0) {
    return null;
  }
  if (incomingEntries.some(({ row }) => row.phaseNum !== targetPhase)) {
    return null;
  }

  const lines = existingMatrix.split(/\r?\n/);
  const removeIndices = new Set<number>();
  for (const table of existingTables) {
    for (const row of table.rows) {
      if (row.phaseNum === targetPhase) {
        removeIndices.add(row.lineIdx);
      }
    }
  }

  const formattedNewRows = incomingEntries.map(({ table, row }) =>
    table.headers.length === targetTable.headers.length &&
    table.headers.every((h, idx) => h === targetTable.headers[idx])
      ? row.rawLine
      : formatMatrixRowForHeaders(
          row.cells,
          table.headers,
          targetTable.headers,
        ),
  );

  const output: string[] = [];
  for (let idx = 0; idx < lines.length; idx++) {
    if (idx === targetTable.endIdx) {
      output.push(...formattedNewRows);
    }
    if (!removeIndices.has(idx)) {
      output.push(lines[idx]);
    }
  }
  if (targetTable.endIdx >= lines.length) {
    output.push(...formattedNewRows);
  }
  return output.join("\n");
}

/**
 * Append a structured repair directive after a validation failure.
 */
export function formatTestGenerationRepairPrompt(
  originalInput: string,
  errors: readonly string[],
  rejectedFiles: readonly string[],
): string {
  const lines: string[] = [originalInput, "", "<validation_repair>"];
  lines.push(
    "Your previous test generation output failed validation and was not applied.",
  );
  lines.push("Validation errors:");
  errors.forEach((error, idx) => {
    lines.push(`${idx + 1}. ${error}`);
  });
  if (rejectedFiles.length > 0) {
    lines.push("Rejected test files from attempt 1:");
    for (const file of rejectedFiles) {
      lines.push(`- ${file}`);
    }
  }
  lines.push("Repair instructions:");
  lines.push("- Fix every listed validation error.");
  lines.push(
    "- Keep the required @phase N docblock tag on every phase test file.",
  );
  lines.push(
    "- Wrap tests for phases after Phase 1 in a skip wrapper (describe.skip, it.skip, test.skip, @pytest.mark.skip, @unittest.skip, #[ignore], or t.Skip).",
  );
  lines.push(
    "- Use dynamic await import(...) inside skipped test bodies for uncreated future-phase modules.",
  );
  lines.push(
    "- Emit only declared plan test files (when listed) plus the feature gap-matrix.md.",
  );
  lines.push(
    "- Return one complete JSON object with summary and full WRITE_FILE content intents.",
  );
  lines.push("</validation_repair>");
  return lines.join("\n");
}

export function testGenerationContext(profile: ProjectProfile): string {
  const command = getTestCommand(profile, ["<test-files>"]);
  return [
    "<test_toolchain>",
    `Test command: ${command ?? "No test runner configured. Stop and request configuration."}`,
    `Test filename suffix: ${getTestExtension(profile)}`,
    "Use the selected project's existing harness. Add no framework or dependencies.",
    "The runner applies WRITE_FILE intents. Do not write files or commit through native tools.",
    "</test_toolchain>",
  ].join("\n");
}

/** Validate the whole batch before the runner applies any file changes. */
export function validateTestGenerationIntents(
  intents: readonly ArtifactIntent[],
  featureId: string,
  testExtension: string,
  context?: TestGenerationValidationContext,
): string[] {
  const matrix = `specs/${featureId}/gap-matrix.md`;
  const seen = new Set<string>();
  const testContents = new Map<string, string>();
  let matrixContent: string | undefined;
  let tests = 0;

  for (const intent of intents) {
    const target = intent.filePath;
    if (
      intent.action !== "WRITE_FILE" ||
      !target ||
      path.posix.isAbsolute(target) ||
      /^[A-Za-z]:/.test(target) ||
      target.includes("\\") ||
      target.includes("\0") ||
      target
        .split("/")
        .some((part) => part === ".." || part === "." || !part) ||
      target.split("/").some((part) => RESERVED_PATH_SEGMENTS.has(part)) ||
      seen.has(target) ||
      typeof intent.content !== "string" ||
      !intent.content.trim()
    )
      throw new TestGenerationValidationError([
        "Test generation requires unique relative WRITE_FILE artifacts with content.",
      ]);
    if (target !== matrix) {
      if (!isPolyglotTestFile(target, testExtension)) {
        throw new TestGenerationValidationError([
          `Test generation rejected non-test artifact '${target}': expected a recognized test file (${testExtension} or polyglot test) or the feature gap matrix.`,
        ]);
      }
      testContents.set(target, intent.content);
      tests++;
    } else {
      matrixContent = intent.content;
    }
    seen.add(target);
  }
  if (tests === 0 || !matrixContent) {
    throw new TestGenerationValidationError([
      "Test generation requires test WRITE_FILE intents and the feature gap-matrix.md.",
    ]);
  }

  const lines = matrixContent.split(/\r?\n/);
  const headerIdx = lines.findIndex(
    (line) => line.includes("| AC") && line.includes("Test Type"),
  );
  const headers =
    headerIdx >= 0
      ? splitMarkdownRow(lines[headerIdx]).map((cell) => cell.toLowerCase())
      : [];
  if (
    GAP_MATRIX_COLUMNS.some((column) => !headers.includes(column.toLowerCase()))
  ) {
    throw new TestGenerationValidationError([
      "The gap matrix must include the canonical acceptance and test coverage columns.",
    ]);
  }

  const errors: string[] = [];
  const acIndex = headers.indexOf("ac");
  const testFileIndex = headers.indexOf("test file");
  const gateIndex = headers.indexOf("gate");
  const phaseIndex = headers.indexOf("phase");
  const hasPhaseColumn = phaseIndex >= 0;
  const enforcePhaseContracts =
    hasPhaseColumn ||
    context?.requirePhaseContracts === true ||
    context?.targetPhase !== undefined;
  const filePhases = new Map<string, Set<number>>();

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (!trimmed.includes("|")) break;
    const cells = splitMarkdownRow(trimmed);
    if (isSeparatorRow(cells)) continue;

    const ac = cells[acIndex] ?? "";
    if (!ac) {
      errors.push(
        `Gap matrix row ${i + 1} has an empty AC value. Every row must specify a requirement ID.`,
      );
      continue;
    }

    const gate = cells[gateIndex] ?? "";
    if (/^phase[\s_-]*\d+$/i.test(gate)) {
      errors.push(
        "A phase label is not a task gate. Leave Gate empty until task IDs exist.",
      );
    }

    if (hasPhaseColumn) {
      const phaseRaw = cells[phaseIndex] ?? "";
      const phaseNum = parsePhaseNumber(phaseRaw);
      if (Number.isNaN(phaseNum)) {
        errors.push(
          `Invalid Phase value '${phaseRaw}' in gap-matrix.md for AC '${ac}'. Expected a positive phase such as phase-01.`,
        );
      } else if (phaseNum !== null) {
        const testFile = stripBackticks(cells[testFileIndex] ?? "");
        if (testFile && testFile !== "-" && testFile !== "—") {
          let assigned = filePhases.get(testFile);
          if (!assigned) {
            assigned = new Set<number>();
            filePhases.set(testFile, assigned);
          }
          assigned.add(phaseNum);
        }
      }
    }
  }

  if (context?.targetPhase !== undefined && context.existingGapMatrix) {
    const existingTables = parseCanonicalGapMatrixTables(
      context.existingGapMatrix,
    );
    const incomingTables = parseCanonicalGapMatrixTables(matrixContent);
    const existingNonTargetRows = new Set<string>();
    const existingNonTargetPhases = new Set<number>();
    for (const table of existingTables) {
      for (const row of table.rows) {
        if (
          row.phaseNum !== null &&
          !Number.isNaN(row.phaseNum) &&
          row.phaseNum !== context.targetPhase
        ) {
          existingNonTargetPhases.add(row.phaseNum);
          if (row.ac.trim()) {
            existingNonTargetRows.add(`${row.phaseNum}::${row.ac.trim()}`);
          }
        }
      }
    }

    const incomingNonTargetRows = new Set<string>();
    const incomingNonTargetPhases = new Set<number>();
    for (const table of incomingTables) {
      for (const row of table.rows) {
        if (
          row.phaseNum !== null &&
          !Number.isNaN(row.phaseNum) &&
          row.phaseNum !== context.targetPhase
        ) {
          incomingNonTargetPhases.add(row.phaseNum);
          if (row.ac.trim()) {
            incomingNonTargetRows.add(`${row.phaseNum}::${row.ac.trim()}`);
          }
        }
      }
    }

    const missingPhases = [...existingNonTargetPhases]
      .filter((phase) => !incomingNonTargetPhases.has(phase))
      .sort((a, b) => a - b);
    let droppedRows = 0;
    for (const key of existingNonTargetRows) {
      if (!incomingNonTargetRows.has(key)) droppedRows++;
    }
    if (missingPhases.length > 0 || droppedRows > 0) {
      const missingLabel =
        missingPhases.length > 0
          ? missingPhases
              .map((phase) => `phase-${String(phase).padStart(2, "0")}`)
              .join(", ")
          : "none";
      errors.push(
        `gap-matrix.md dropped existing phase(s) [${missingLabel}] (${droppedRows} non-target row(s) missing). Single-phase define tests runs must preserve all non-target phase rows (or emit only Phase ${context.targetPhase} rows for merging).`,
      );
    }
  }

  if (context?.expectedTestFiles && context.expectedTestFiles.length > 0) {
    const expectedNormalized = context.expectedTestFiles.map(
      normalizeRelativePosixPath,
    );
    const expectedSet = new Set(expectedNormalized);
    const expectedList = expectedNormalized.join(", ");
    for (const target of testContents.keys()) {
      if (!expectedSet.has(target)) {
        errors.push(
          `Test file '${target}' is not listed in plan.md for this phase. Use the declared plan test file(s): ${expectedList}.`,
        );
      }
    }
  }

  if (enforcePhaseContracts) {
    const hasFileExistenceOracle =
      context?.existingFiles !== undefined || context?.fileExists !== undefined;
    const checkFileExists = (relPath: string): boolean =>
      Boolean(
        context?.existingFiles?.has(relPath) ||
          context?.fileExists?.(relPath) ||
          seen.has(relPath),
      );
    const targetPhase = context?.targetPhase;

    for (const [target, content] of testContents) {
      const assignedPhases = filePhases.get(target);
      const foundTags = extractPhaseTags(content);

      if (targetPhase !== undefined) {
        if (!foundTags.has(targetPhase)) {
          errors.push(
            `Test file '${target}' is missing required '@phase ${targetPhase}' docblock tag for phase-${String(targetPhase).padStart(2, "0")}.`,
          );
        }
        const existsAlready = Boolean(
          context?.existingFiles?.has(target) || context?.fileExists?.(target),
        );
        for (const tag of foundTags) {
          if (tag === targetPhase) continue;
          if (assignedPhases?.has(tag)) continue;
          if (tag < targetPhase && existsAlready) continue;
          errors.push(
            `Test file '${target}' has mismatched '@phase ${tag}' tag; expected @phase ${targetPhase}.`,
          );
        }

        if (targetPhase > 1) {
          if (!SKIP_WRAPPER_RE.test(content)) {
            errors.push(
              `Test file '${target}' targets a phase after Phase 1 and must wrap future-phase tests in a skip wrapper (describe.skip, it.skip, test.skip, @pytest.mark.skip, @unittest.skip, #[ignore], or t.Skip).`,
            );
          }

          if (hasFileExistenceOracle) {
            const staticImports = extractStaticRelativeImports(content);
            for (const specifier of staticImports) {
              const candidates = resolveImportCandidates(target, specifier);
              if (!candidates.some(checkFileExists)) {
                errors.push(
                  `Test file '${target}' uses static top-level import '${specifier}' for an uncreated future-phase module. Use dynamic await import("${specifier}") inside the skipped test body instead.`,
                );
              }
            }
          }
        }
        continue;
      }

      if (!assignedPhases || assignedPhases.size === 0) continue;

      const sortedPhases = [...assignedPhases].sort((a, b) => a - b);

      for (const expectedPhase of sortedPhases) {
        if (!foundTags.has(expectedPhase)) {
          errors.push(
            `Test file '${target}' is missing required '@phase ${expectedPhase}' docblock tag for phase-${String(expectedPhase).padStart(2, "0")}.`,
          );
        }
      }
      for (const tag of foundTags) {
        if (!assignedPhases.has(tag)) {
          const expectedList = sortedPhases
            .map((phase) => `@phase ${phase}`)
            .join(", ");
          errors.push(
            `Test file '${target}' has mismatched '@phase ${tag}' tag; expected ${expectedList}.`,
          );
        }
      }

      const hasFuturePhase = sortedPhases.some((phase) => phase > 1);
      if (hasFuturePhase) {
        if (!SKIP_WRAPPER_RE.test(content)) {
          errors.push(
            `Test file '${target}' targets a phase after Phase 1 and must wrap future-phase tests in a skip wrapper (describe.skip, it.skip, test.skip, @pytest.mark.skip, @unittest.skip, #[ignore], or t.Skip).`,
          );
        }

        if (hasFileExistenceOracle) {
          const staticImports = extractStaticRelativeImports(content);
          for (const specifier of staticImports) {
            const candidates = resolveImportCandidates(target, specifier);
            if (!candidates.some(checkFileExists)) {
              errors.push(
                `Test file '${target}' uses static top-level import '${specifier}' for an uncreated future-phase module. Use dynamic await import("${specifier}") inside the skipped test body instead.`,
              );
            }
          }
        }
      }
    }
  }

  if (errors.length > 0) {
    throw new TestGenerationValidationError(errors);
  }

  return [...seen];
}
