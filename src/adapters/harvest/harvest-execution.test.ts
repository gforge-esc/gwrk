/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../../db/index.js";
import { PlanStore } from "../../engine/plan-store.js";
import { repositoryGitEnv } from "../git/process-env.js";
import { createHarvestExecutionAdapter } from "./index.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function gitTestEnv(cwd: string, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...repositoryGitEnv(cwd),
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test Author",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test Author",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
    GIT_TERMINAL_PROMPT: "0",
    ...extra,
  };
}

function setupCheckoutAndBareRemote(baseDir: string, trunkBranch = "main") {
  const bareDir = realpathSync(
    mkdirSync(join(baseDir, "remote.git"), { recursive: true }) ??
      join(baseDir, "remote.git"),
  );
  execFileSync(
    "git",
    ["init", "--quiet", "--bare", `--initial-branch=${trunkBranch}`],
    { cwd: bareDir, env: gitTestEnv(bareDir) },
  );

  const remoteUrl = "https://github.com/org/harvest-adapter.git";
  const insteadOf = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${bareDir}.insteadOf`,
    GIT_CONFIG_VALUE_0: remoteUrl,
  };

  const checkoutDir = realpathSync(
    mkdirSync(join(baseDir, "checkout"), { recursive: true }) ??
      join(baseDir, "checkout"),
  );
  execFileSync("git", ["init", "--quiet", `--initial-branch=${trunkBranch}`], {
    cwd: checkoutDir,
    env: gitTestEnv(checkoutDir),
  });
  execFileSync("git", ["remote", "add", "origin", remoteUrl], {
    cwd: checkoutDir,
    env: gitTestEnv(checkoutDir),
  });
  writeFileSync(join(checkoutDir, "README.md"), "# seed\n");
  execFileSync("git", ["add", "README.md"], {
    cwd: checkoutDir,
    env: gitTestEnv(checkoutDir),
  });
  execFileSync(
    "git",
    ["-c", "commit.gpgsign=false", "commit", "-qm", "seed"],
    { cwd: checkoutDir, env: gitTestEnv(checkoutDir) },
  );
  execFileSync("git", ["push", "-q", "-u", "origin", trunkBranch], {
    cwd: checkoutDir,
    env: gitTestEnv(checkoutDir, insteadOf),
  });

  const pusherDir = join(baseDir, "pusher");
  execFileSync(
    "git",
    ["clone", "-q", "--branch", trunkBranch, bareDir, pusherDir],
    { cwd: baseDir, env: gitTestEnv(baseDir) },
  );

  const pushFeature = (featureId: string) => {
    const featureDir = join(pusherDir, "specs", featureId);
    mkdirSync(featureDir, { recursive: true });
    writeFileSync(join(featureDir, "spec.md"), `# Spec ${featureId}\n`);
    writeFileSync(
      join(featureDir, "plan.md"),
      `# Plan ${featureId}\n\n### Phase 1: Ship (2 SP)\n`,
    );
    execFileSync("git", ["add", "specs"], {
      cwd: pusherDir,
      env: gitTestEnv(pusherDir),
    });
    execFileSync(
      "git",
      ["-c", "commit.gpgsign=false", "commit", "-qm", `add ${featureId}`],
      { cwd: pusherDir, env: gitTestEnv(pusherDir) },
    );
    execFileSync("git", ["push", "-q", "origin", trunkBranch], {
      cwd: pusherDir,
      env: gitTestEnv(pusherDir),
    });
  };

  return { checkoutDir, insteadOf, pushFeature };
}

describe("FR-003 / TR-003: HarvestExecutionAdapter.syncPlanFromTrunk", () => {
  it("FR-003: fast-forwards trunk with scoped gitEnv and populates PlanStore", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-harvest-exec-sync-"));
    tempDirs.push(tmp);
    const { checkoutDir, insteadOf, pushFeature } =
      setupCheckoutAndBareRemote(tmp);
    pushFeature("056-harvested-feature");

    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    try {
      const adapter = createHarvestExecutionAdapter({
        db,
        gitEnv: () => gitTestEnv(checkoutDir, insteadOf),
      }) as ReturnType<typeof createHarvestExecutionAdapter> & {
        syncPlanFromTrunk?: (input: {
          projectRoot: string;
          projectId: string;
          trunkBranch: string;
        }) => Promise<void> | void;
      };

      expect(typeof adapter.syncPlanFromTrunk).toBe("function");
      await adapter.syncPlanFromTrunk!({
        projectRoot: checkoutDir,
        projectId: "proj-harvest-adapter",
        trunkBranch: "main",
      });

      const store = new PlanStore("proj-harvest-adapter", db);
      expect(store.isEmpty()).toBe(false);
      expect(store.getPlanStatus().features.map((f) => f.id)).toEqual([
        "056-harvested-feature",
      ]);
    } finally {
      db.close();
    }
  });

  it("FR-003: skips cleanly with zero PlanStore writes when specs directory is absent", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-harvest-exec-nospecs-"));
    tempDirs.push(tmp);
    const { checkoutDir, insteadOf } = setupCheckoutAndBareRemote(tmp);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    try {
      const adapter = createHarvestExecutionAdapter({
        db,
        gitEnv: () => gitTestEnv(checkoutDir, insteadOf),
      }) as ReturnType<typeof createHarvestExecutionAdapter> & {
        syncPlanFromTrunk?: (input: {
          projectRoot: string;
          projectId: string;
          trunkBranch: string;
        }) => Promise<void> | void;
      };

      expect(typeof adapter.syncPlanFromTrunk).toBe("function");
      await adapter.syncPlanFromTrunk!({
        projectRoot: checkoutDir,
        projectId: "proj-nospecs",
        trunkBranch: "main",
      });

      expect(new PlanStore("proj-nospecs", db).isEmpty()).toBe(true);
    } finally {
      db.close();
    }
  });
});
