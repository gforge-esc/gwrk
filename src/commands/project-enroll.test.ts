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
import { repositoryGitEnv } from "../adapters/git/process-env.js";
import { createSqliteProjectRegistryAdapter } from "../adapters/sqlite/index.js";
import { openDatabase } from "../db/index.js";
import { PlanStore } from "../engine/plan-store.js";
import {
  createProjectEnrollCommand,
  enrollLocalRepository,
} from "./project-enroll.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function initEnrollRepo(dir: string, repoSlug: string): string {
  mkdirSync(dir, { recursive: true });
  const root = realpathSync(dir);
  const env = {
    ...repositoryGitEnv(root),
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  execFileSync("git", ["init", "--quiet", "--initial-branch=develop"], {
    cwd: root,
    env,
  });
  execFileSync(
    "git",
    ["remote", "add", "origin", `https://github.com/${repoSlug}.git`],
    { cwd: root, env },
  );
  return root;
}

describe.skip("FR-002 / US-002 / TR-002: Automatic PlanStore hydration on gwrk project enroll", () => {
  it("FR-002: hydrates PlanStore during enroll when specs exists", () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-enroll-plan-"));
    tempDirs.push(tmp);
    const repo = initEnrollRepo(join(tmp, "alpha"), "org/alpha");
    const featureDir = join(repo, "specs", "001-enrolled-plan");
    mkdirSync(featureDir, { recursive: true });
    writeFileSync(join(featureDir, "spec.md"), "# Spec 001\n");
    writeFileSync(
      join(featureDir, "plan.md"),
      "# Plan 001\n\n### Phase 1: Foundation (3 SP)\n\n### Phase 2: Delivery (5 SP)\n",
    );

    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    try {
      const result = enrollLocalRepository({
        path: repo,
        slug: "alpha",
        registry,
        db,
      } as Parameters<typeof enrollLocalRepository>[0] & {
        db: typeof db;
      });

      expect(result.project.slug).toBe("alpha");
      const store = new PlanStore(result.project.projectId, db);
      expect(store.isEmpty()).toBe(false);
      const plan = store.getPlanStatus();
      expect(plan.features.map((f) => f.id)).toEqual(["001-enrolled-plan"]);
      expect(plan.features[0]?.phases).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("FR-002: skips PlanStore hydration cleanly when specs is absent", () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-enroll-nospecs-"));
    tempDirs.push(tmp);
    const repo = initEnrollRepo(join(tmp, "bare-specs"), "org/bare-specs");
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    try {
      const result = enrollLocalRepository({
        path: repo,
        slug: "bare-specs",
        registry,
        db,
      } as Parameters<typeof enrollLocalRepository>[0] & {
        db: typeof db;
      });

      expect(result.project.slug).toBe("bare-specs");
      const store = new PlanStore(result.project.projectId, db);
      expect(store.isEmpty()).toBe(true);
    } finally {
      db.close();
    }
  });

  it("FR-002: preserves CommandError exit 1 on missing checkout and ADR-004 CLI metadata", () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-enroll-missing-"));
    tempDirs.push(tmp);
    expect(() =>
      enrollLocalRepository({ path: join(tmp, "does-not-exist") }),
    ).toThrow(/Path does not exist/);

    const cmd = createProjectEnrollCommand();
    const help = cmd.helpInformation();
    expect(help).toContain("--format");
    expect(help).toContain("--json");
  });
});
