/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import path from "node:path/posix";
import { GAP_MATRIX_COLUMNS } from "./test-generation.js";

export type GapMatrixTestType =
  | "unit"
  | "functional"
  | "integration"
  | "e2e"
  | "structural";

export interface GapMatrixRow {
  ac: string;
  criterion: string;
  testType: GapMatrixTestType;
  testFile: string | null;
  testExists: boolean;
  gate: string | null;
  phase: string | null;
}

export interface GapMatrixTaskRef {
  id: string;
  phaseId?: string;
  title: string;
  description?: string;
}

export interface GapMatrixPhaseRef {
  id: string;
  tasks: readonly GapMatrixTaskRef[];
  doneWhen?: readonly string[];
  testTargets?: readonly string[];
  planTestFiles?: readonly string[];
}

/** Thrown when a gap-matrix table exists but lacks a required column. Fatal by
 *  design — a silently mis-parsed matrix generates no gates and reports success. */
export class GapMatrixHeaderError extends Error {
  constructor(
    readonly header: string[],
    readonly missing: string[],
  ) {
    super(
      `unrecognized gap-matrix header — missing required column(s): ${missing.join(", ")}\n` +
        `    got:      | ${header.join(" | ")} |\n` +
        `    expected: | ${GAP_MATRIX_COLUMNS.join(" | ")} |  (extra columns are allowed, in any order)`,
    );
    this.name = "GapMatrixHeaderError";
  }
}

const PHASE_ID_RE = /^(?:phase[\s_-]*)?0*([1-9]\d*)$/i;
const REQUIREMENT_ID_RE = /\b(FR|TR|US|TC)-(\d+)([a-z]?)\b/gi;
const BEHAVIORAL_TEST_TYPES = [
  "unit",
  "functional",
  "integration",
  "e2e",
] as const;

function stripBackticks(raw: string): string {
  return raw
    .trim()
    .replace(/^`+|`+$/g, "")
    .trim();
}

/** Split a markdown table row into cells, preserving empty cells. */
function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/** A `|---|:--:|---|` separator row. */
function isSeparatorRow(trimmed: string): boolean {
  return /^\|[\s:|-]*\|?$/.test(trimmed) && trimmed.includes("-");
}

/** Normalize a gap-matrix `Phase` cell onto canonical `phase-NN`. */
export function normalizePhaseId(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = stripBackticks(raw);
  if (!trimmed || trimmed === "-" || trimmed === "—") return null;
  const match = trimmed.match(PHASE_ID_RE);
  if (!match) return null;
  const num = Number.parseInt(match[1], 10);
  if (!Number.isFinite(num) || num <= 0) return null;
  return `phase-${String(num).padStart(2, "0")}`;
}

/**
 * normalizeTestType — map an authored Test Type cell onto the canonical enum.
 *
 * Authored matrices use compound and decorated values (`unit + gate`,
 * `gate + integration`, `` `[integration]` ``). The first recognized behavioral
 * type wins. A cell naming no behavioral type (bare `gate`, empty, a restated
 * header) is `structural`.
 */
export function normalizeTestType(raw: string): GapMatrixTestType {
  const tokens = raw
    .toLowerCase()
    .replace(/[`*[\]()]/g, "")
    .split(/[+,/]/)
    .map((t) => t.trim())
    .filter(Boolean);

  for (const token of tokens) {
    if ((BEHAVIORAL_TEST_TYPES as readonly string[]).includes(token)) {
      return token as GapMatrixTestType;
    }
  }
  return "structural";
}

/**
 * parseGapMatrixMarkdown — pure parser for `gap-matrix.md` content.
 *
 * Resolves required columns and optional `Phase` column by name (case-insensitive).
 * Returns [] when no gap-matrix table is present.
 * Throws GapMatrixHeaderError when a table is present but lacks a required column.
 */
export function parseGapMatrixMarkdown(content: string): GapMatrixRow[] {
  const lines = content.split(/\r?\n/);

  const headerIdx = lines.findIndex(
    (line) => line.includes("| AC") && line.includes("Test Type"),
  );
  if (headerIdx === -1) return [];

  const header = splitTableRow(lines[headerIdx]);
  const columnIndex = new Map<string, number>();
  const missing: string[] = [];

  for (const col of GAP_MATRIX_COLUMNS) {
    const idx = header.findIndex((h) => h.toLowerCase() === col.toLowerCase());
    if (idx === -1) missing.push(col);
    else columnIndex.set(col, idx);
  }
  if (missing.length > 0) {
    throw new GapMatrixHeaderError(header, missing);
  }

  const phaseColIdx = header.findIndex((h) => h.toLowerCase() === "phase");
  const at = (cells: string[], col: string): string =>
    cells[columnIndex.get(col) as number] ?? "";
  const orNull = (value: string): string | null => {
    const clean = stripBackticks(value);
    return clean === "" || clean === "—" || clean === "-" ? null : clean;
  };

  const rows: GapMatrixRow[] = [];
  for (const line of lines.slice(headerIdx + 1)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    if (isSeparatorRow(trimmed)) continue;

    const cells = splitTableRow(line);
    if (cells.length !== header.length) continue;
    if (cells.every((c, i) => c.toLowerCase() === header[i].toLowerCase())) {
      continue;
    }

    rows.push({
      ac: at(cells, "AC"),
      criterion: at(cells, "Acceptance Criterion"),
      testType: normalizeTestType(at(cells, "Test Type")),
      testFile: orNull(at(cells, "Test File")),
      testExists: /^(?:✅|yes|true)$/i.test(at(cells, "Test Exists")),
      gate: orNull(at(cells, "Gate")),
      phase:
        phaseColIdx >= 0 ? normalizePhaseId(cells[phaseColIdx] ?? "") : null,
    });
  }

  return rows;
}

/** Extract unique FR/TR/US/TC requirement IDs (including letter sub-IDs) in order. */
export function extractRequirementIds(text: string): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];

  for (const match of text.matchAll(REQUIREMENT_ID_RE)) {
    const normalized = `${match[1].toUpperCase()}-${match[2]}${match[3].toLowerCase()}`;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      ids.push(normalized);
    }
  }

  return ids;
}

function extractTaskFilePaths(task: GapMatrixTaskRef): string[] {
  const text = `${task.title} ${task.description ?? ""}`;
  const files = new Set<string>();

  for (const match of text.matchAll(
    /(?:src|tests|docs|scripts|packages|cmd|internal|pkg|crates|app|lib)\/[^\s),`'"<>]+/g,
  )) {
    files.add(match[0].replace(/[,;.:]+$/, "").replace(/\\/g, "/"));
  }

  for (const match of text.matchAll(
    /\b([\w./-]+\.(?:[cm]?[jt]sx?|sql|sh|yml|yaml|json|md|py|go|rs))\b/g,
  )) {
    files.add(match[1].replace(/[,;.:]+$/, "").replace(/\\/g, "/"));
  }

  return [...files];
}

function deriveSourceCandidates(testFile: string): {
  sourcePaths: string[];
  testStem: string;
} {
  const normalized = testFile.replace(/\\/g, "/");
  const candidates = new Set<string>();

  const jsTsSource = normalized.replace(
    /\.(?:test|spec)\.([cm]?[jt]sx?)$/,
    ".$1",
  );
  if (jsTsSource !== normalized) candidates.add(jsTsSource);

  const goSource = normalized.replace(/_test\.go$/, ".go");
  if (goSource !== normalized) candidates.add(goSource);

  const pySuffixSource = normalized.replace(/_test\.py$/, ".py");
  if (pySuffixSource !== normalized) candidates.add(pySuffixSource);

  const baseName = path.basename(normalized);
  if (baseName.startsWith("test_") && baseName.endsWith(".py")) {
    const dir = path.dirname(normalized);
    const pyPrefixSource =
      dir === "."
        ? baseName.replace(/^test_/, "")
        : path.join(dir, baseName.replace(/^test_/, ""));
    candidates.add(pyPrefixSource);
  }

  const rsSource = normalized.replace(/_test\.rs$/, ".rs");
  if (rsSource !== normalized) candidates.add(rsSource);

  const testStem = baseName
    .replace(/\.(?:test|spec)\.([cm]?[jt]sx?)$/, "")
    .replace(/_test\.(?:go|py|rs)$/, "")
    .replace(/^test_/, "")
    .replace(/\.(?:[cm]?[jt]sx?|py|go|rs)$/, "");

  return { sourcePaths: [...candidates], testStem };
}

function taskMatchesTestFileDirect(
  task: GapMatrixTaskRef,
  normalizedTestFile: string,
): boolean {
  const text = `${task.title} ${task.description ?? ""}`.replace(/\\/g, "/");
  return text.includes(normalizedTestFile);
}

function taskMatchesSourcePath(
  task: GapMatrixTaskRef,
  sourcePaths: readonly string[],
): boolean {
  if (sourcePaths.length === 0) return false;
  const taskFiles = extractTaskFilePaths(task);
  return taskFiles.some((file) => sourcePaths.includes(file));
}

function taskMatchesSourceStem(
  task: GapMatrixTaskRef,
  testStem: string,
): boolean {
  if (!testStem) return false;
  const taskFiles = extractTaskFilePaths(task);
  return taskFiles.some((file) => {
    const stem = path.basename(file).replace(/\.([cm]?[jt]sx?|py|go|rs)$/, "");
    return stem !== path.basename(file) && stem === testStem;
  });
}

function resolveInPhaseScope(
  row: GapMatrixRow,
  scopePhases: readonly GapMatrixPhaseRef[],
  rowReqIds: readonly string[],
  normalizedTestFile: string | null,
  derived: { sourcePaths: string[]; testStem: string } | null,
  allowPhaseFallback: boolean,
): string | null {
  const tasks = scopePhases.flatMap((phase) => phase.tasks);

  // Priority 1a: requirement ID match against task title or description.
  if (rowReqIds.length > 0) {
    const reqSet = new Set(rowReqIds);
    const matchingTasks = tasks.filter((task) => {
      const taskIds = extractRequirementIds(
        `${task.title} ${task.description ?? ""}`,
      );
      return taskIds.some((id) => reqSet.has(id));
    });

    if (matchingTasks.length === 1) {
      return matchingTasks[0].id;
    }
    if (matchingTasks.length > 1) {
      if (normalizedTestFile) {
        const direct = matchingTasks.find((task) =>
          taskMatchesTestFileDirect(task, normalizedTestFile),
        );
        if (direct) return direct.id;
      }
      if (derived) {
        const exactSource = matchingTasks.find((task) =>
          taskMatchesSourcePath(task, derived.sourcePaths),
        );
        if (exactSource) return exactSource.id;

        const stemMatch = matchingTasks.find((task) =>
          taskMatchesSourceStem(task, derived.testStem),
        );
        if (stemMatch) return stemMatch.id;
      }
      return matchingTasks[0].id;
    }
  }

  // Priority 2: direct test file path mention in task title or description.
  if (normalizedTestFile) {
    const directTask = tasks.find((task) =>
      taskMatchesTestFileDirect(task, normalizedTestFile),
    );
    if (directTask) return directTask.id;
  }

  // Priority 3: derived source path match, then normalized stem match.
  if (derived) {
    const exactSourceTask = tasks.find((task) =>
      taskMatchesSourcePath(task, derived.sourcePaths),
    );
    if (exactSourceTask) return exactSourceTask.id;

    const stemTask = tasks.find((task) =>
      taskMatchesSourceStem(task, derived.testStem),
    );
    if (stemTask) return stemTask.id;
  }

  // Priority 1b: requirement ID match against owning phase doneWhen references.
  if (rowReqIds.length > 0) {
    const reqSet = new Set(rowReqIds);
    for (const phase of scopePhases) {
      if (phase.tasks.length === 0 || !phase.doneWhen?.length) continue;
      const doneWhenIds = extractRequirementIds(phase.doneWhen.join(" "));
      if (doneWhenIds.some((id) => reqSet.has(id))) {
        return phase.tasks[0].id;
      }
    }
  }

  // Priority 4: unambiguous phase fallback when row.phase matched this phase.
  if (allowPhaseFallback && scopePhases.length === 1) {
    const phase = scopePhases[0];
    if (phase.tasks.length === 1) {
      return phase.tasks[0].id;
    }
    if (
      normalizedTestFile &&
      phase.tasks.length > 0 &&
      (phase.testTargets?.some(
        (target) => target.replace(/\\/g, "/") === normalizedTestFile,
      ) ||
        phase.planTestFiles?.some(
          (target) => target.replace(/\\/g, "/") === normalizedTestFile,
        ) ||
        phase.doneWhen?.some((entry) =>
          entry.replace(/\\/g, "/").includes(normalizedTestFile),
        ))
    ) {
      return phase.tasks[0].id;
    }
  }

  return null;
}

/**
 * resolveGapMatrixRowTask — deterministically map a gap-matrix row to a task ID.
 *
 * Explicit `row.gate` is returned verbatim so callers can validate it against
 * known task IDs. Empty gates resolve within the row's matched phase first
 * before searching other phases.
 */
export function resolveGapMatrixRowTask(
  row: GapMatrixRow,
  phases: readonly GapMatrixPhaseRef[],
): string | null {
  if (row.gate) {
    return row.gate;
  }

  const rowReqIds = extractRequirementIds(`${row.ac} ${row.criterion}`);
  const normalizedTestFile = row.testFile
    ? row.testFile.replace(/\\/g, "/")
    : null;
  const derived = normalizedTestFile
    ? deriveSourceCandidates(normalizedTestFile)
    : null;

  const matchedPhase = row.phase
    ? phases.find((phase) => phase.id === row.phase)
    : undefined;

  if (matchedPhase) {
    const inPhase = resolveInPhaseScope(
      row,
      [matchedPhase],
      rowReqIds,
      normalizedTestFile,
      derived,
      true,
    );
    if (inPhase) return inPhase;

    const otherPhases = phases.filter((phase) => phase.id !== matchedPhase.id);
    if (otherPhases.length === 0) return null;
    return resolveInPhaseScope(
      row,
      otherPhases,
      rowReqIds,
      normalizedTestFile,
      derived,
      false,
    );
  }

  return resolveInPhaseScope(
    row,
    phases,
    rowReqIds,
    normalizedTestFile,
    derived,
    false,
  );
}

/**
 * collectPhaseTestTargets — derive per-phase behavioral test target lists
 * from parsed gap-matrix rows without duplicates in deterministic order.
 */
export function collectPhaseTestTargets(
  rows: readonly GapMatrixRow[],
  phases: readonly GapMatrixPhaseRef[],
): Map<string, string[]> {
  const validPhaseIds = new Set(phases.map((phase) => phase.id));
  const taskPhaseById = new Map<string, string>();
  for (const phase of phases) {
    for (const task of phase.tasks) {
      taskPhaseById.set(task.id, phase.id);
    }
  }

  const result = new Map<string, string[]>();

  for (const row of rows) {
    if (row.testType === "structural" || !row.testExists || !row.testFile) {
      continue;
    }

    let ownerPhase: string | null = null;
    if (
      row.phase &&
      (validPhaseIds.size === 0 || validPhaseIds.has(row.phase))
    ) {
      ownerPhase = row.phase;
    } else {
      const taskId = resolveGapMatrixRowTask(row, phases);
      if (taskId) {
        ownerPhase = taskPhaseById.get(taskId) ?? null;
      }
    }

    if (!ownerPhase) continue;

    let targets = result.get(ownerPhase);
    if (!targets) {
      targets = [];
      result.set(ownerPhase, targets);
    }
    if (!targets.includes(row.testFile)) {
      targets.push(row.testFile);
    }
  }

  return result;
}
