/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import { resolveAutoWorktreeSetup } from "./worktree-setup.js";

describe("resolveAutoWorktreeSetup (Issue #305)", () => {
  it("keeps an explicit configured worktree.setup command", () => {
    expect(
      resolveAutoWorktreeSetup({
        configuredSetup: "make worktree:init",
        hasPackageJson: true,
        hasNodeModules: false,
        hasBunLock: true,
      }),
    ).toEqual({ status: "configured", command: "make worktree:init" });
  });

  it("auto-selects bun install --frozen-lockfile when bun.lock or bun.lockb exists", () => {
    expect(
      resolveAutoWorktreeSetup({
        hasPackageJson: true,
        hasNodeModules: false,
        hasBunLock: true,
      }),
    ).toEqual({ status: "auto", command: "bun install --frozen-lockfile" });
  });

  it("auto-selects pnpm, npm, and yarn install commands from lockfiles", () => {
    expect(
      resolveAutoWorktreeSetup({
        hasPackageJson: true,
        hasNodeModules: false,
        hasPnpmLock: true,
      }),
    ).toEqual({ status: "auto", command: "pnpm install --frozen-lockfile" });
    expect(
      resolveAutoWorktreeSetup({
        hasPackageJson: true,
        hasNodeModules: false,
        hasNpmLock: true,
      }),
    ).toEqual({ status: "auto", command: "npm ci" });
    expect(
      resolveAutoWorktreeSetup({
        hasPackageJson: true,
        hasNodeModules: false,
        hasYarnLock: true,
      }),
    ).toEqual({ status: "auto", command: "yarn install --frozen-lockfile" });
  });

  it("fails fast with a message naming worktree.setup when package.json lacks lockfile and node_modules", () => {
    const result = resolveAutoWorktreeSetup({
      hasPackageJson: true,
      hasNodeModules: false,
    });
    expect(result.status).toBe("missing-setup");
    if (result.status === "missing-setup") {
      expect(result.message).toContain("worktree.setup");
      expect(result.message).toContain(".gwrkrc.json");
    }
  });

  it("returns ready when node_modules exists or there is no package.json", () => {
    expect(
      resolveAutoWorktreeSetup({
        hasPackageJson: true,
        hasNodeModules: true,
        hasBunLock: true,
      }),
    ).toEqual({ status: "ready" });
    expect(
      resolveAutoWorktreeSetup({
        hasPackageJson: false,
        hasNodeModules: false,
      }),
    ).toEqual({ status: "ready" });
  });
});
