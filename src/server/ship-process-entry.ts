/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execSync } from "node:child_process";
import { basename } from "node:path";
import { ShipOrchestrator } from "../engine/ship-orchestrator.js";
import type { ShipProcessMessage, ShipProcessResult } from "./ship-process.js";

async function execute(
  request: ShipProcessMessage,
): Promise<ShipProcessResult> {
  const { setup, verificationEnv, ...config } = request;
  try {
    if (setup) {
      try {
        execSync(setup, {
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
          error: "Hosted worktree dependency setup failed",
        };
      }
    }
    const ship = new ShipOrchestrator({
      ...config,
      gitEnv: process.env,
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
