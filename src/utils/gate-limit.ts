/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import fs from "node:fs";
import path from "node:path";
import { DEFAULT_GATE_TIMEOUT_SECONDS, loadConfig } from "./config.js";

/** Exit code for a gate killed at its time limit, as in GNU `timeout`. */
export const GATE_TIMEOUT_EXIT_CODE = 124;

/** The gate time limit for a project. A project with no config gets the default. */
export function gateTimeoutMs(projectRoot: string): number {
  if (!fs.existsSync(path.join(projectRoot, ".gwrkrc.json"))) {
    return DEFAULT_GATE_TIMEOUT_SECONDS * 1000;
  }
  return loadConfig(projectRoot).gate.timeoutSeconds * 1000;
}

/** One line: the limit, the setting that changes it and the last output seen. */
export function describeGateTimeout(timeoutMs: number, output: string): string {
  const last = output.trim().split("\n").at(-1)?.trim();
  return `TIMEOUT after ${timeoutMs / 1000} s (gate.timeoutSeconds in .gwrkrc.json). Last output: ${last || "(none)"}`;
}

/** The end of a gate's output, where the cause of a failure is. */
export function outputTail(output: string, limit = 500): string {
  if (output.length <= limit) return output;
  return `... (${output.length - limit} characters before)\n${output.slice(-limit)}`;
}

/** A gate hit its time limit. No code change fixes that, so ship stops. */
export class GateTimeoutError extends Error {
  readonly exitCode = GATE_TIMEOUT_EXIT_CODE;
}
