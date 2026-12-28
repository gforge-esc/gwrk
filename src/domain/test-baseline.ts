/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

export interface BaselineFailureLike {
  file?: string;
  name?: string;
  message?: string;
}

export interface TestBaselineInput {
  failCount: number;
  failures?: readonly BaselineFailureLike[];
  output: string;
  lastGreenFailures?: number;
}

export interface TestBaselineAnalysis {
  failCount: number;
  sampleFiles: string[];
  moduleResolutionCount: number;
  warnings: string[];
}

const MODULE_RESOLUTION_PATTERN =
  /Cannot find package|Cannot find module|ERR_MODULE_NOT_FOUND|ModuleNotFoundError/i;

const FAIL_LINE_PATTERNS = [
  /^\s*(?:FAIL|FAILED)\s+([^\s>:]+\.[A-Za-z0-9]+)/,
  /^\s*×\s+([^\s>:]+\.[A-Za-z0-9]+)/,
];

function extractFailingFiles(
  failures: readonly BaselineFailureLike[],
  output: string,
  limit: number,
): string[] {
  const unique = new Set<string>();
  for (const failure of failures) {
    const file = failure.file?.trim();
    if (file) unique.add(file);
    if (unique.size >= limit) return [...unique];
  }
  for (const line of output.split("\n")) {
    for (const pattern of FAIL_LINE_PATTERNS) {
      const match = line.match(pattern);
      if (match?.[1]) {
        unique.add(match[1]);
        break;
      }
    }
    if (unique.size >= limit) break;
  }
  return [...unique];
}

function countModuleResolutionErrors(
  failures: readonly BaselineFailureLike[],
  output: string,
): number {
  let count = 0;
  for (const failure of failures) {
    const text = `${failure.name ?? ""} ${failure.message ?? ""}`;
    if (MODULE_RESOLUTION_PATTERN.test(text)) count += 1;
  }
  if (count > 0) return count;
  for (const line of output.split("\n")) {
    if (MODULE_RESOLUTION_PATTERN.test(line)) count += 1;
  }
  return count;
}

/**
 * Inspect baseline test failures to surface missing-package spikes and
 * sample failing files before TEST_GATE compares against the baseline (Issue #305).
 */
export function analyzeTestBaseline(
  input: TestBaselineInput,
): TestBaselineAnalysis {
  const failures = input.failures ?? [];
  const sampleFiles = extractFailingFiles(failures, input.output, 10);
  const moduleResolutionCount = countModuleResolutionErrors(
    failures,
    input.output,
  );
  const warnings: string[] = [];

  if (
    moduleResolutionCount >= 3 ||
    (input.failCount > 0 &&
      moduleResolutionCount > 0 &&
      moduleResolutionCount / input.failCount >= 0.5)
  ) {
    warnings.push(
      `baseline: ${moduleResolutionCount} failure(s) look like module-resolution errors. Check worktree.setup and installed packages.`,
    );
  }

  if (
    input.lastGreenFailures !== undefined &&
    input.failCount > input.lastGreenFailures
  ) {
    warnings.push(
      `baseline: ${input.failCount} failure(s) exceed trunk's last green count (${input.lastGreenFailures}).`,
    );
  } else if (input.failCount >= 10) {
    warnings.push(
      `baseline: ${input.failCount} pre-existing failure(s) is unusually high. Inspect failing files before trusting repo-wide regression checks.`,
    );
  }

  return {
    failCount: input.failCount,
    sampleFiles,
    moduleResolutionCount,
    warnings,
  };
}
