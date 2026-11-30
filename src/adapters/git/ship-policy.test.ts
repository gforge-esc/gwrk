/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveCheckoutShipPolicy } from "./ship-policy.js";

const roots: string[] = [];
function fixture() {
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
  git("checkout", "-b", "codex/approved-spec");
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
