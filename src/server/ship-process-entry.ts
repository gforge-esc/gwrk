/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { resolveAutoWorktreeSetup } from "../domain/worktree-setup.js";
import { ShipOrchestrator } from "../engine/ship-orchestrator.js";
import type { ShipProcessMessage, ShipProcessResult } from "./ship-process.js";

async function execute(
  request: ShipProcessMessage,
): Promise<ShipProcessResult> {
  const { setup, verificationEnv, scopedGitToken, ...config } = request;
  try {
    const hasFile = (name: string) => existsSync(join(config.cwd, name));
    const setupDecision = resolveAutoWorktreeSetup({
      configuredSetup: setup,
      hasPackageJson: hasFile("package.json"),
      hasNodeModules: hasFile("node_modules"),
      hasBunLock: hasFile("bun.lock") || hasFile("bun.lockb"),
      hasPnpmLock: hasFile("pnpm-lock.yaml"),
      hasNpmLock: hasFile("package-lock.json"),
      hasYarnLock: hasFile("yarn.lock"),
    });
    if (setupDecision.status === "missing-setup") {
      return { exitCode: 1, error: setupDecision.message };
    }
    if (
      setupDecision.status === "configured" ||
      setupDecision.status === "auto"
    ) {
      try {
        execSync(setupDecision.command, {
          cwd: config.cwd,
          env: {
            ...process.env,
            GWRK_SANDBOX_ID: basename(config.cwd),
            GWRK_SANDBOX_DIR: config.cwd,
            GWRK_FEATURE_ID: config.featureId,
          },
          stdio: ["ignore", "inherit", "inherit"],
          timeout: 300_000,
        });
      } catch {
        return {
          exitCode: 1,
          error:
            setupDecision.status === "auto"
              ? `Automatic worktree setup ("${setupDecision.command}") failed`
              : "Hosted worktree dependency setup failed",
        };
      }
    }
    const gitEnv: NodeJS.ProcessEnv = scopedGitToken
      ? { ...process.env, GH_TOKEN: scopedGitToken }
      : process.env;
    const ship = new ShipOrchestrator({
      ...config,
      gitEnv,
      verificationEnv,
    });
    const exitCode = await ship.run();
    const { prNumber, prUrl } = ship.getResult();
    return { exitCode, prNumber, prUrl };
  } catch (error) {
    return {
      exitCode: 1,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

process.once("message", (request: ShipProcessMessage) => {
  void execute(request).then((result) => {
    process.send?.(result, (error) => {
      if (error) process.exitCode = 1;
      if (process.connected) process.disconnect();
    });
  });
});
