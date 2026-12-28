/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { fork } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ShipRunConfig } from "../domain/ship-types.js";
import { filterWorkerAuthEnvironment } from "../domain/worker-auth-environment.js";

export type ShipProcessRequest = ShipRunConfig & { setup?: string };
export type ShipProcessMessage = ShipProcessRequest & {
  verificationEnv: NodeJS.ProcessEnv;
  scopedGitToken?: string;
};
export type ShipProcessResult = {
  exitCode: number;
  prNumber?: number;
  prUrl?: string;
  error?: string;
};

const workerEntry = fileURLToPath(
  new URL("./ship-process-entry.js", import.meta.url),
);
export const hostedWholeSuiteTimeoutMs = 25 * 60_000;
const shipDeadlineMs = 90 * 60_000;

function shipResult(value: unknown): value is ShipProcessResult {
  if (value === null || typeof value !== "object") return false;
  const result = value as Partial<ShipProcessResult>;
  return (
    Number.isInteger(result.exitCode) &&
    (result.prNumber === undefined ||
      (Number.isSafeInteger(result.prNumber) && result.prNumber > 0)) &&
    (result.prUrl === undefined || typeof result.prUrl === "string") &&
    (result.error === undefined || typeof result.error === "string")
  );
}

const verificationToolchainKeys = [
  "PATH",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "CI",
  "COREPACK_HOME",
  "PNPM_HOME",
  "VITEST_MAX_FORKS",
  "VITEST_MIN_FORKS",
];

/** Keep blocking ship stages off the server loop that renews durable leases. */
export async function launchShipProcess(
  request: ShipProcessRequest,
  options: { env?: NodeJS.ProcessEnv; entry?: string; timeoutMs?: number } = {},
): Promise<ShipProcessResult> {
  const sourceEnv = options.env ?? process.env;
  const scopedGitToken = sourceEnv.GH_TOKEN;
  const workerEnv = filterWorkerAuthEnvironment(sourceEnv);
  const home = mkdtempSync(join(tmpdir(), "gwrk-ship-verification-"));
  const verificationEnv = Object.fromEntries(
    verificationToolchainKeys.map((key) => [key, workerEnv[key]]),
  );
  verificationEnv.HOME = home;
  verificationEnv.GWRK_HOME = join(home, ".gwrk");

  return new Promise<ShipProcessResult>((resolve, reject) => {
    const processGroup = process.platform !== "win32";
    const child = fork(options.entry ?? workerEntry, [], {
      cwd: request.cwd,
      execArgv: [],
      env: workerEnv,
      detached: processGroup,
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    let result: ShipProcessResult | undefined;
    let failure: Error | undefined;
    let terminationSent = false;

    const killGroup = () => {
      if (child.pid === undefined || terminationSent) return;
      try {
        if (processGroup) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      // SIGKILL already covered the process group. On macOS a second signal
      // can raise EPERM while its killed members are being reaped.
      terminationSent = true;
    };
    const timeoutMs = options.timeoutMs ?? shipDeadlineMs;
    const deadline = setTimeout(() => {
      failure = new Error(`Hosted ship worker timed out after ${timeoutMs} ms`);
      killGroup();
    }, timeoutMs);

    child.on("message", (message) => {
      if (!result && shipResult(message)) result = message;
    });
    child.on("error", (error) => {
      failure ??= error;
      killGroup();
    });
    child.once("close", (code, signal) => {
      clearTimeout(deadline);
      try {
        if (processGroup) killGroup();
      } catch (error) {
        reject(error);
        return;
      }
      if (failure) reject(failure);
      else if (code === 0 && result) resolve(result);
      else
        reject(
          new Error(
            `Hosted ship worker closed without a result (${signal ?? code})`,
          ),
        );
    });
    const message: ShipProcessMessage = {
      ...request,
      verificationEnv,
      ...(scopedGitToken ? { scopedGitToken } : {}),
    };
    child.send(message, (error) => {
      if (!error) return;
      failure ??= error;
      killGroup();
    });
  }).finally(() => rmSync(home, { recursive: true, force: true }));
}
