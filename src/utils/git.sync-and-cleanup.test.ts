/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  deleteRemoteBranchAtTipSync,
  getLastSuccessfulFetchAt,
  syncTrunkForHarvestAsync,
} from "./git.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

describe("deleteRemoteBranchAtTipSync (#376) and syncTrunkForHarvestAsync (#378)", () => {
  let root: string;
  let remote: string;
  let repo: string;
  let other: string;
  let initialSha: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-git-sync-cleanup-"));
    remote = path.join(root, "remote.git");
    repo = path.join(root, "repo");
    other = path.join(root, "other");
    fs.mkdirSync(repo, { recursive: true });
    git(root, "init", "--quiet", "--bare", remote);
    git(repo, "init", "--quiet", "--initial-branch=develop");
    git(repo, "remote", "add", "origin", remote);
    fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
    git(repo, "add", ".");
    git(repo, "-c", "commit.gpgsign=false", "commit", "-qm", "initial");
    initialSha = git(repo, "rev-parse", "HEAD");
    git(repo, "push", "--quiet", "-u", "origin", "develop");
    git(root, "clone", "--quiet", "-b", "develop", remote, other);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("deletes remote branch only when remote head matches expectedHeadSha", () => {
    git(repo, "push", "--quiet", "origin", "HEAD:refs/heads/feat/008");
    expect(deleteRemoteBranchAtTipSync(repo, "feat/008", initialSha)).toEqual({
      deleted: true,
    });
    expect(deleteRemoteBranchAtTipSync(repo, "feat/008", initialSha)).toEqual({
      deleted: false,
      reason: "missing",
    });

    // Simulate reused feature branch moving forward before late cleanup runs.
    git(repo, "push", "--quiet", "origin", "HEAD:refs/heads/feat/008");
    fs.writeFileSync(path.join(other, "b.txt"), "two\n");
    git(other, "add", ".");
    git(other, "-c", "commit.gpgsign=false", "commit", "-qm", "next phase");
    const movedSha = git(other, "rev-parse", "HEAD");
    git(other, "push", "--quiet", "--force", "origin", "HEAD:refs/heads/feat/008");

    expect(deleteRemoteBranchAtTipSync(repo, "feat/008", initialSha)).toEqual({
      deleted: false,
      reason: "tip_moved",
    });
    expect(git(remote, "rev-parse", "refs/heads/feat/008")).toBe(movedSha);
  });

  it("reports updated, already_current, dirty_working_tree, merge_failed, and fetch_failed", async () => {
    const currentRes = await syncTrunkForHarvestAsync(repo, "develop");
    expect(currentRes.status).toBe("already_current");
    expect(getLastSuccessfulFetchAt(repo)).not.toBeNull();

    fs.writeFileSync(path.join(other, "b.txt"), "upstream\n");
    git(other, "add", ".");
    git(other, "-c", "commit.gpgsign=false", "commit", "-qm", "upstream");
    const upstreamSha = git(other, "rev-parse", "HEAD");
    git(other, "push", "--quiet", "origin", "develop");

    const updatedRes = await syncTrunkForHarvestAsync(repo, "develop");
    expect(updatedRes).toMatchObject({
      status: "updated",
      previousCommit: initialSha,
      commit: upstreamSha,
    });

    // Dirty tree fails loudly instead of silently returning void.
    fs.writeFileSync(path.join(repo, "a.txt"), "dirty\n");
    const dirtyRes = await syncTrunkForHarvestAsync(repo, "develop");
    expect(dirtyRes).toMatchObject({
      status: "failed",
      reason: "dirty_working_tree",
      commit: upstreamSha,
    });
    git(repo, "checkout", "--", "a.txt");

    // Diverged trunk fails --ff-only merge loudly.
    fs.writeFileSync(path.join(repo, "local.txt"), "local\n");
    git(repo, "add", ".");
    git(repo, "-c", "commit.gpgsign=false", "commit", "-qm", "local commit");
    const localSha = git(repo, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(other, "remote2.txt"), "remote2\n");
    git(other, "add", ".");
    git(other, "-c", "commit.gpgsign=false", "commit", "-qm", "remote2");
    git(other, "push", "--quiet", "origin", "develop");
    const divergedRes = await syncTrunkForHarvestAsync(repo, "develop");
    expect(divergedRes).toMatchObject({
      status: "failed",
      reason: "merge_failed",
      commit: localSha,
    });

    // Broken remote reports fetch_failed with redacted message.
    git(
      repo,
      "remote",
      "set-url",
      "origin",
      path.join(root, "does-not-exist.git"),
    );
    const fetchFailRes = await syncTrunkForHarvestAsync(repo, "develop");
    expect(fetchFailRes).toMatchObject({
      status: "failed",
      reason: "fetch_failed",
      commit: localSha,
    });
  });
});
