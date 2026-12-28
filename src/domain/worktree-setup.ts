/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

export interface WorktreeSetupFacts {
  configuredSetup?: string;
  hasPackageJson?: boolean;
  hasNodeModules?: boolean;
  hasBunLock?: boolean;
  hasPnpmLock?: boolean;
  hasNpmLock?: boolean;
  hasYarnLock?: boolean;
}

export type WorktreeSetupDecision =
  | { status: "configured"; command: string }
  | { status: "auto"; command: string }
  | { status: "ready" }
  | { status: "missing-setup"; message: string };

/**
 * Determine how to provision dependencies in a fresh ship worktree before
 * baseline tests execute (Issue #305).
 */
export function resolveAutoWorktreeSetup(
  facts: WorktreeSetupFacts,
): WorktreeSetupDecision {
  const configured = facts.configuredSetup?.trim();
  if (configured) {
    return { status: "configured", command: configured };
  }

  if (!facts.hasPackageJson || facts.hasNodeModules) {
    return { status: "ready" };
  }

  if (facts.hasBunLock) {
    return { status: "auto", command: "bun install --frozen-lockfile" };
  }
  if (facts.hasPnpmLock) {
    return { status: "auto", command: "pnpm install --frozen-lockfile" };
  }
  if (facts.hasNpmLock) {
    return { status: "auto", command: "npm ci" };
  }
  if (facts.hasYarnLock) {
    return { status: "auto", command: "yarn install --frozen-lockfile" };
  }

  return {
    status: "missing-setup",
    message:
      'Worktree has package.json without node_modules or a recognized lockfile. Set worktree.setup ("worktree": { "setup": "<install command>" }) in .gwrkrc.json before shipping.',
  };
}
