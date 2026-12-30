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

export interface TestGenerationValidationContext {
  /** Relative paths already present in the repository checkout. */
  existingFiles?: ReadonlySet<string>;
  /** Optional pure predicate alternative to existingFiles. */
  fileExists?: (relPath: string) => boolean;
  /** Enforce @phase N tags, Phase > 1 skip wrappers, and dynamic imports. */
  requirePhaseContracts?: boolean;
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
      target
        .split("/")
        .some((part) =>
          [".git", ".gwrk", ".runs", "node_modules"].includes(part),
        ) ||
      seen.has(target) ||
      typeof intent.content !== "string" ||
      !intent.content.trim()
    )
      throw new Error(
        "Test generation requires unique relative WRITE_FILE artifacts with content.",
      );
    if (target !== matrix) {
      if (!isPolyglotTestFile(target, testExtension)) {
        throw new Error(
          `Test generation rejected non-test artifact '${target}': expected a recognized test file (${testExtension} or polyglot test) or the feature gap matrix.`,
        );
      }
      testContents.set(target, intent.content);
      tests++;
    } else {
      matrixContent = intent.content;
    }
    seen.add(target);
  }
  if (tests === 0 || !matrixContent) {
    throw new Error(
      "Test generation requires test WRITE_FILE intents and the feature gap-matrix.md.",
    );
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
    throw new Error(
      "The gap matrix must include the canonical acceptance and test coverage columns.",
    );
  }

  const acIndex = headers.indexOf("ac");
  const testFileIndex = headers.indexOf("test file");
  const gateIndex = headers.indexOf("gate");
  const phaseIndex = headers.indexOf("phase");
  const hasPhaseColumn = phaseIndex >= 0;
  const enforcePhaseContracts =
    hasPhaseColumn || context?.requirePhaseContracts === true;
  const filePhases = new Map<string, Set<number>>();

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (!trimmed.includes("|")) break;
    const cells = splitMarkdownRow(trimmed);
    if (isSeparatorRow(cells)) continue;

    const ac = cells[acIndex] ?? "";
    if (!ac) {
      throw new Error(
        `Gap matrix row ${i + 1} has an empty AC value. Every row must specify a requirement ID.`,
      );
    }

    const gate = cells[gateIndex] ?? "";
    if (/^phase[\s_-]*\d+$/i.test(gate)) {
      throw new Error(
        "A phase label is not a task gate. Leave Gate empty until task IDs exist.",
      );
    }

    if (hasPhaseColumn) {
      const phaseRaw = cells[phaseIndex] ?? "";
      const phaseNum = parsePhaseNumber(phaseRaw);
      if (Number.isNaN(phaseNum)) {
        throw new Error(
          `Invalid Phase value '${phaseRaw}' in gap-matrix.md for AC '${ac}'. Expected a positive phase such as phase-01.`,
        );
      }
      if (phaseNum !== null) {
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

  if (enforcePhaseContracts) {
    const hasFileExistenceOracle =
      context?.existingFiles !== undefined || context?.fileExists !== undefined;
    const checkFileExists = (relPath: string): boolean =>
      Boolean(
        context?.existingFiles?.has(relPath) ||
          context?.fileExists?.(relPath) ||
          seen.has(relPath),
      );

    for (const [target, content] of testContents) {
      const assignedPhases = filePhases.get(target);
      if (!assignedPhases || assignedPhases.size === 0) continue;

      const sortedPhases = [...assignedPhases].sort((a, b) => a - b);
      const foundTags = extractPhaseTags(content);

      for (const expectedPhase of sortedPhases) {
        if (!foundTags.has(expectedPhase)) {
          throw new Error(
            `Test file '${target}' is missing required '@phase ${expectedPhase}' docblock tag for phase-${String(expectedPhase).padStart(2, "0")}.`,
          );
        }
      }
      for (const tag of foundTags) {
        if (!assignedPhases.has(tag)) {
          const expectedList = sortedPhases
            .map((phase) => `@phase ${phase}`)
            .join(", ");
          throw new Error(
            `Test file '${target}' has mismatched '@phase ${tag}' tag; expected ${expectedList}.`,
          );
        }
      }

      const hasFuturePhase = sortedPhases.some((phase) => phase > 1);
      if (hasFuturePhase) {
        if (!SKIP_WRAPPER_RE.test(content)) {
          throw new Error(
            `Test file '${target}' targets a phase after Phase 1 and must wrap future-phase tests in a skip wrapper (describe.skip, it.skip, test.skip, @pytest.mark.skip, @unittest.skip, #[ignore], or t.Skip).`,
          );
        }

        if (hasFileExistenceOracle) {
          const staticImports = extractStaticRelativeImports(content);
          for (const specifier of staticImports) {
            const candidates = resolveImportCandidates(target, specifier);
            if (!candidates.some(checkFileExists)) {
              throw new Error(
                `Test file '${target}' uses static top-level import '${specifier}' for an uncreated future-phase module. Use dynamic await import("${specifier}") inside the skipped test body instead.`,
              );
            }
          }
        }
      }
    }
  }

  return [...seen];
}
