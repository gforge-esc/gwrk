/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * @phase 4
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ShipOrchestrator } from "../../engine/ship-orchestrator.js";
import { resolveCheckoutShipPolicy } from "./ship-policy.js";

const roots: string[] = [];
function fixture(onMain = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ship-policy-"));
  roots.push(root);
  const env = { ...process.env, GIT_CONFIG_COUNT: undefined };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "trunk",
  );
  if (!onMain) git("checkout", "-b", "codex/approved-spec");
  fs.mkdirSync(path.join(root, "specs", "001-fixture"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "specs", "001-fixture", "spec.md"),
    "synthetic requirements",
  );
  git("add", "specs");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "approved spec",
  );
  return { root, git };
}
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});
describe("consumer ship policy", () => {
  it("starts from approved HEAD while targeting enrolled main and codex branches", () => {
    const { root, git } = fixture();
    const policy = resolveCheckoutShipPolicy({
      cwd: root,
      feature: "001-fixture",
      trunkBranch: "main",
      branchPrefix: "codex/",
    });
    expect(policy).toMatchObject({
      trunkBranch: "main",
      branchName: "codex/001-fixture",
      baseRef: git("rev-parse", "HEAD"),
    });
    expect(git("branch", "--show-current")).toBe("codex/approved-spec");
  });
  it("preserves an active feature worker unless isolation was requested", () => {
    const { root, git } = fixture();
    expect(() =>
      resolveCheckoutShipPolicy({
        cwd: root,
        feature: "001-fixture",
        trunkBranch: "main",
        branchPrefix: "codex/",
        preserveActiveBranch: true,
      }),
    ).toThrow(/--worktree/);
    expect(git("branch", "--show-current")).toBe("codex/approved-spec");
  });
  it("reuses a compatible existing feature branch from trunk without a remote", async () => {
    const { root, git } = fixture(true);
    git("branch", "codex/001-fixture");
    const policy = resolveCheckoutShipPolicy({
      cwd: root,
      feature: "001-fixture",
      trunkBranch: "main",
      branchPrefix: "codex/",
      preserveActiveBranch: true,
    });
    const ship = new ShipOrchestrator({
      ...policy,
      cwd: root,
      featureId: "001-fixture",
      phaseId: "phase-01",
      backend: "codex",
      maxIterations: 1,
      ciTimeout: 1,
    });
    const stage = ship as unknown as {
      stageBranchSetup(): Promise<{ success: boolean }>;
      captureTestBaseline(): Promise<void>;
      ensurePushable(): null;
    };
    vi.spyOn(stage, "captureTestBaseline").mockResolvedValue(undefined);
    vi.spyOn(stage, "ensurePushable").mockReturnValue(null);
    expect((await stage.stageBranchSetup()).success).toBe(true);
    expect(git("branch", "--show-current")).toBe("codex/001-fixture");
    expect(git("rev-parse", "HEAD")).toBe(policy.baseRef);
  });
  it("does not take an existing branch from another worktree", async () => {
    const { root, git } = fixture(true);
    git("branch", "codex/001-fixture");
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "ship-other-worker-"));
    roots.push(other);
    git("worktree", "add", other, "codex/001-fixture");
    const policy = resolveCheckoutShipPolicy({
      cwd: root,
      feature: "001-fixture",
      trunkBranch: "main",
      branchPrefix: "codex/",
      preserveActiveBranch: true,
    });
    const ship = new ShipOrchestrator({
      ...policy,
      cwd: root,
      featureId: "001-fixture",
      phaseId: "phase-01",
      backend: "codex",
      maxIterations: 1,
      ciTimeout: 1,
    });
    const stage = ship as unknown as {
      stageBranchSetup(): Promise<{ success: boolean }>;
      captureTestBaseline(): Promise<void>;
      ensurePushable(): null;
    };
    vi.spyOn(stage, "captureTestBaseline").mockResolvedValue(undefined);
    vi.spyOn(stage, "ensurePushable").mockReturnValue(null);
    expect((await stage.stageBranchSetup()).success).toBe(false);
    expect(git("branch", "--show-current")).toBe("main");
    expect(
      execFileSync("git", ["branch", "--show-current"], {
        cwd: other,
        env: { ...process.env, GIT_CONFIG_COUNT: undefined },
        encoding: "utf8",
      }).trim(),
    ).toBe("codex/001-fixture");
  });
  it("rejects stale trunk that omits approved source commits", () => {
    const { root } = fixture();
    expect(() =>
      resolveCheckoutShipPolicy({
        cwd: root,
        feature: "001-fixture",
        trunkBranch: "main",
        branchPrefix: "codex/",
        baseRef: "main",
      }),
    ).toThrow(/source|HEAD|approved/i);
  });
  it.each(["missing", "--all", "main;echo unsafe"])(
    "rejects invalid source %s",
    (baseRef) => {
      const { root } = fixture();
      expect(() =>
        resolveCheckoutShipPolicy({
          cwd: root,
          feature: "001-fixture",
          trunkBranch: "main",
          branchPrefix: "codex/",
          baseRef,
        }),
      ).toThrow();
    },
  );
});

type WorktreeShipPolicyInput = Parameters<
  typeof resolveCheckoutShipPolicy
>[0] & {
  worktree?: boolean;
};

const ShipBranchPolicySchema = z.object({
  trunkBranch: z.string().min(1),
  branchName: z.string().min(1),
  baseRef: z.string().min(1),
});

function resolvePolicyWithWorktree(input: WorktreeShipPolicyInput) {
  return resolveCheckoutShipPolicy(
    input as Parameters<typeof resolveCheckoutShipPolicy>[0],
  );
}

function worktreeBranchSpecFixture(feature = "059-fixture") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ship-policy-wt-"));
  roots.push(root);
  const env = { ...process.env, GIT_CONFIG_COUNT: undefined };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  git("init", "-b", "develop");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "develop base",
  );
  git("checkout", "-b", `feat/${feature}`);
  fs.mkdirSync(path.join(root, "specs", feature), { recursive: true });
  fs.writeFileSync(
    path.join(root, "specs", feature, "spec.md"),
    `# Feature ${feature}\n`,
  );
  git("add", "specs");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "add feature spec on ship branch",
  );
  git("checkout", "develop");
  return { root, git, developSha: git("rev-parse", "HEAD") };
}

describe.skip("FR-012: validates specs/<feature>/spec.md on target branch ref when worktree mode is enabled", () => {
  it("US-007 / TR-010: accepts spec.md on refs/heads/<branchName> when worktree is true and baseRef on develop lacks the spec", () => {
    const { root, git, developSha } = worktreeBranchSpecFixture("059-fixture");

    const policy = resolvePolicyWithWorktree({
      cwd: root,
      feature: "059-fixture",
      trunkBranch: "develop",
      branchPrefix: "feat/",
      worktree: true,
    });

    const parsed = ShipBranchPolicySchema.parse(policy);
    expect(parsed).toEqual({
      trunkBranch: "develop",
      branchName: "feat/059-fixture",
      baseRef: developSha,
    });
    expect(git("branch", "--show-current")).toBe("develop");
  });

  it("US-007 / TR-010 (negative): rejects missing spec.md on baseRef when worktree is false even if refs/heads/<branchName> has the spec", () => {
    const { root } = worktreeBranchSpecFixture("059-fixture");

    expect(() =>
      resolvePolicyWithWorktree({
        cwd: root,
        feature: "059-fixture",
        trunkBranch: "develop",
        branchPrefix: "feat/",
        worktree: false,
      }),
    ).toThrow();
  });

  it("US-007 / TR-010 (negative): rejects worktree target branch carrying spec.md when it does not descend from baseRef", () => {
    const { root, git } = worktreeBranchSpecFixture("059-fixture");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "advance develop past feature branch",
    );

    expect(() =>
      resolvePolicyWithWorktree({
        cwd: root,
        feature: "059-fixture",
        trunkBranch: "develop",
        branchPrefix: "feat/",
        worktree: true,
      }),
    ).toThrow(/omits approved source commits|ancestor|spec\.md/i);
  });

  it("US-007 / TR-010 (negative): rejects worktree policy when neither baseRef nor target branch ref contains specs/<feature>/spec.md", () => {
    const { root } = worktreeBranchSpecFixture("059-fixture");

    expect(() =>
      resolvePolicyWithWorktree({
        cwd: root,
        feature: "059-missing-feature",
        trunkBranch: "develop",
        branchPrefix: "feat/",
        worktree: true,
      }),
    ).toThrow();
  });
});
