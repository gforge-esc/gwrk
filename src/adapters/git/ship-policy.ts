/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import { resolveShipBranchPolicy } from "../../domain/ship-policy.js";

export function resolveCheckoutShipPolicy(input: {
  cwd: string;
  feature: string;
  trunkBranch?: string;
  branchPrefix?: string;
  baseRef?: string;
  preserveActiveBranch?: boolean;
}) {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: input.cwd,
      env: { ...process.env, GIT_CONFIG_COUNT: undefined },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const source = input.baseRef ?? "HEAD";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_./-]*$/.test(source))
    throw new Error("Invalid ship base ref");
  const baseRef = git("rev-parse", "--verify", `${source}^{commit}`);
  try {
    git("merge-base", "--is-ancestor", "HEAD", baseRef);
  } catch {
    throw new Error("Ship base must include approved HEAD source commits");
  }
  let trunkBranch = input.trunkBranch;
  if (!trunkBranch) {
    try {
      trunkBranch = git(
        "symbolic-ref",
        "--short",
        "refs/remotes/origin/HEAD",
      ).replace(/^origin\//, "");
    } catch {
      for (const candidate of ["develop", "main", "master"]) {
        try {
          git("show-ref", "--verify", `refs/heads/${candidate}`);
          trunkBranch = candidate;
          break;
        } catch {}
      }
    }
  }
  if (!trunkBranch)
    throw new Error(
      "No trunk branch found. Enroll this project with its trunk branch.",
    );
  git("cat-file", "-e", `${baseRef}:specs/${input.feature}/spec.md`);
  const policy = resolveShipBranchPolicy({ ...input, trunkBranch, baseRef });
  if (input.preserveActiveBranch) {
    const current = git("branch", "--show-current");
    if (current !== policy.trunkBranch && current !== policy.branchName) {
      throw new Error(
        "Active branch belongs to another task. Use --worktree to preserve it.",
      );
    }
  }
  git("check-ref-format", "--branch", policy.trunkBranch);
  git("check-ref-format", "--branch", policy.branchName);
  git("rev-parse", "--verify", `${policy.trunkBranch}^{commit}`);
  try {
    git("show-ref", "--verify", `refs/heads/${policy.branchName}`);
  } catch {
    return policy;
  }
  try {
    git("merge-base", "--is-ancestor", baseRef, policy.branchName);
  } catch {
    throw new Error(
      "Existing ship branch omits approved source commits. Reconcile it before shipping.",
    );
  }
  return policy;
}
