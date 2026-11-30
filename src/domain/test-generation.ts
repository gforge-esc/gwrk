/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import path from "node:path";
import { isPolyglotTestFile } from "./test-rules.js";
import { getTestCommand, getTestExtension } from "./toolchain.js";
import type { ProjectProfile } from "./types.js";

interface ArtifactIntent {
  action: string;
  filePath?: string;
  content?: string;
}

export const GAP_MATRIX_COLUMNS = [
  "AC",
  "Acceptance Criterion",
  "Test Type",
  "Test File",
  "Test Exists",
  "Gate",
] as const;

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
): string[] {
  const matrix = `specs/${featureId}/gap-matrix.md`;
  const seen = new Set<string>();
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
      if (
        !isPolyglotTestFile(target, testExtension) ||
        !target.endsWith(testExtension)
      ) {
        throw new Error(
          `Test generation permits only ${testExtension} tests and the feature gap matrix.`,
        );
      }
      tests++;
    } else {
      const headers =
        intent.content
          .split("\n")
          .find((line) => line.includes("| AC") && line.includes("Test Type"))
          ?.split("|")
          .map((cell) => cell.trim().toLowerCase()) ?? [];
      if (
        GAP_MATRIX_COLUMNS.some(
          (column) => !headers.includes(column.toLowerCase()),
        )
      ) {
        throw new Error(
          "The gap matrix must include the canonical acceptance and test coverage columns.",
        );
      }
      const gateIndex = headers.indexOf("gate");
      for (const line of intent.content.split("\n")) {
        const gate = line.split("|")[gateIndex]?.trim() ?? "";
        if (/^phase[\s_-]*\d+$/i.test(gate)) {
          throw new Error(
            "A phase label is not a task gate. Leave Gate empty until task IDs exist.",
          );
        }
      }
    }
    seen.add(target);
  }
  if (tests === 0 || !seen.has(matrix)) {
    throw new Error(
      "Test generation requires test WRITE_FILE intents and the feature gap-matrix.md.",
    );
  }
  return [...seen];
}
