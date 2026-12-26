/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

export interface TestFailure {
  file: string;
  /** Absent when the file itself failed to load. */
  name?: string;
  message: string;
}

const MAX_FAILURES = 10;
const MAX_LINES = 8;
const MAX_CHARS = 4_000;
const START = "TEST_GATE FAILED:";
const END = "END TEST_GATE FAILED";
const RECORD = new RegExp(`\\n*^${START}[\\s\\S]*?^${END}$`, "gm");
const DIAGNOSIS = /\n*^DIAGNOSIS \(iteration \d+\):(?:\nFIX:.*)*/gm;

export function hasTestGateFailure(description = ""): boolean {
  return description.search(RECORD) !== -1;
}

/**
 * Remove recorded failures and the fixes proposed for them. The files they name
 * are not the phase's own, so they must not widen its test scope.
 */
export function stripTestGateFailure(description = ""): string {
  return description.replace(RECORD, "").replace(DIAGNOSIS, "").trim();
}

/** Record a failure on a task description, in place of the previous one. */
export function recordTestGateFailure(
  description: string | undefined,
  summary: string,
  detail: string,
): string {
  const kept = (description ?? "").replace(RECORD, "").trim();
  // The indent keeps test output from matching the markers that start a line.
  const body = detail.replace(/^/gm, "  ");
  return `${kept}\n\n${START} ${summary}\n${body}\n${END}`.trim();
}

/** Name each failing test with the first lines of its message, within a limit. */
export function describeTestFailures(
  failures: TestFailure[] | undefined,
  failCount: number,
  output: string,
): string {
  if (!failures?.length) return outputEnd(output);
  const shown = failures.slice(0, MAX_FAILURES).map(({ file, name, message }) =>
    [
      `${file}${name ? ` > ${name}` : " (failed to load)"}`,
      ...message
        .trim()
        .split("\n")
        .slice(0, MAX_LINES)
        .map((line) => `  ${line.slice(0, 300)}`),
    ]
      .join("\n")
      .slice(0, MAX_CHARS / MAX_FAILURES),
  );
  const more = failCount - shown.length;
  if (more > 0) shown.push(`${more} more failing test(s) not shown`);
  return shown.join("\n");
}

/** The end of a command's output, where the cause usually is. */
export function outputEnd(output: string): string {
  return (
    output.trim().split("\n").slice(-20).join("\n").slice(-MAX_CHARS) ||
    "(no output captured)"
  );
}
