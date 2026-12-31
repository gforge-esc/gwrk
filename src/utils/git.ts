/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { logCliError, warnCli } from "../adapters/cli/output-scope.js";
import { redactAuthText } from "../domain/auth-policy.js";

const COMMIT_SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
let cachedExecFileAsync:
  | ((
      file: string,
      args: readonly string[],
      options: {
        cwd?: string;
        env?: NodeJS.ProcessEnv;
        encoding?: "utf-8";
        timeout?: number;
        maxBuffer?: number;
      },
    ) => Promise<{ stdout: string; stderr: string }>)
  | null = null;
function execFileAsync(
  file: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    encoding?: "utf-8";
    timeout?: number;
    maxBuffer?: number;
  },
): Promise<{ stdout: string; stderr: string }> {
  if (!cachedExecFileAsync) {
    cachedExecFileAsync = promisify(
      execFile,
    ) as unknown as typeof cachedExecFileAsync;
  }
  return cachedExecFileAsync?.(file, args, options) as Promise<{
    stdout: string;
    stderr: string;
  }>;
}
const lastSuccessfulFetchByRepo = new Map<string, string>();

export type TrunkSyncFailureReason =
  | "not_git_repo"
  | "dirty_working_tree"
  | "fetch_failed"
  | "merge_failed";

export type TrunkSyncResult =
  | {
      status: "updated" | "already_current" | "no_remote";
      commit: string;
      previousCommit?: string;
      syncedAt: string;
    }
  | {
      status: "failed";
      reason: TrunkSyncFailureReason;
      message: string;
      commit?: string;
    };

export interface DeleteRemoteBranchResult {
  deleted: boolean;
  reason?: "missing" | "tip_moved" | "error";
}

function resolveGitDir(repoPath: string): string | null {
  const dotGit = path.join(repoPath, ".git");
  try {
    const stat = fs.lstatSync(dotGit);
    if (stat.isDirectory()) return dotGit;
    if (stat.isFile()) {
      const content = fs.readFileSync(dotGit, "utf-8");
      const match = content.match(/^gitdir:\s*(.+)\s*$/m);
      if (!match) return null;
      return path.resolve(repoPath, match[1].trim());
    }
  } catch {
    return null;
  }
  return null;
}

export function recordSuccessfulFetch(
  repoPath: string,
  timestamp: string = new Date().toISOString(),
): void {
  lastSuccessfulFetchByRepo.set(path.resolve(repoPath), timestamp);
}

export function getLastSuccessfulFetchAt(repoPath: string): string | null {
  const cached = lastSuccessfulFetchByRepo.get(path.resolve(repoPath));
  if (cached) return cached;
  const gitDir = resolveGitDir(repoPath);
  if (!gitDir) return null;
  const fetchHead = path.join(gitDir, "FETCH_HEAD");
  try {
    const stat = fs.statSync(fetchHead);
    return stat.mtime.toISOString();
  } catch {
    return null;
  }
}

function extractRedactedGitError(err: unknown): string {
  const e = err as {
    stderr?: Buffer | string;
    stdout?: Buffer | string;
    message?: string;
  };
  const stderr = e.stderr?.toString().trim() ?? "";
  const stdout = e.stdout?.toString().trim() ?? "";
  const raw = stderr || stdout || e.message || String(err);
  const firstMeaningful =
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? raw;
  return redactAuthText(firstMeaningful).slice(0, 400);
}

function nonInteractiveGitEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...(env ?? process.env),
    GIT_TERMINAL_PROMPT: "0",
  };
}

function parseRemoteHeadSha(output: string, branch: string): string | null {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  if (lines.length !== 1) return null;
  const [sha, ref] = lines[0].split(/\s+/);
  if (!sha || !COMMIT_SHA_RE.test(sha) || ref !== `refs/heads/${branch}`) {
    return null;
  }
  return sha.toLowerCase();
}

/**
 * Auto-detects the default branch of a repository.
 * If an override is provided, it is returned immediately.
 * Tries `git symbolic-ref refs/remotes/origin/HEAD` first.
 * Then falls back to checking if 'main', 'master', or 'trunk' exist.
 */
export function detectDefaultBranch(
  repoPath: string,
  override?: string,
): string {
  if (override) return override;

  try {
    const stdout = execFileSync(
      "git",
      ["symbolic-ref", "refs/remotes/origin/HEAD"],
      { cwd: repoPath, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const ref = stdout.toString().trim();
    return ref.split("/").pop() ?? "main";
  } catch (_e) {
    // Fallback: list local branches and look for main/master/trunk
    const stdout = execFileSync(
      "git",
      ["branch", "--format=%(refname:short)"],
      {
        cwd: repoPath,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const branches = stdout
      .toString()
      .split("\n")
      .map((b) => b.replace(/^\*\s*/, "").trim())
      .filter(Boolean);

    if (branches.includes("main")) return "main";
    if (branches.includes("master")) return "master";
    if (branches.includes("trunk")) return "trunk";

    throw new Error(
      `Cannot detect default branch for ${repoPath}. Use --branch <name>`,
    );
  }
}

/**
 * Gets raw git log output formatted for parsing.
 */
export function gitLog(repoPath: string): string {
  return execFileSync(
    "git",
    ["log", "--all", "--numstat", "--date=iso-strict", "--format=%H|%aI"],
    { cwd: repoPath, encoding: "utf-8", maxBuffer: 50 * 1024 * 1024 },
  ).toString();
}

/**
 * Gets a set of commit hashes reachable from the given branch.
 */
export function gitMainCommits(repoPath: string, branch: string): Set<string> {
  try {
    const stdout = execFileSync("git", ["rev-list", branch], {
      cwd: repoPath,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return new Set(stdout.toString().split("\n").filter(Boolean));
  } catch (_e) {
    return new Set();
  }
}

/**
 * Lists all branch names in the repository.
 */
export function gitBranches(repoPath: string): string[] {
  const stdout = execFileSync(
    "git",
    ["branch", "-a", "--format=%(refname:short)"],
    {
      cwd: repoPath,
      encoding: "utf-8",
    },
  );
  return stdout
    .toString()
    .split("\n")
    .map((b) => b.replace(/^\*\s*/, "").trim())
    .filter(Boolean);
}

/**
 * Counts total lines of code at a specific ref using git archive.
 * This is significantly faster than checking out or ls-tree for large repos.
 */
export function gitLineCount(repoPath: string, ref: string): number {
  try {
    // Use git archive piped to wc -l to count lines of all files at the ref.
    // We filter for common text files to avoid binary noise if possible,
    // or just count everything if we want a raw metric.
    const stdout = execFileSync(
      "bash",
      ["-c", `git archive ${ref} | tar -xO | wc -l`],
      { cwd: repoPath, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return Number.parseInt(stdout.toString().trim(), 10) || 0;
  } catch (_e) {
    return 0;
  }
}

/**
 * Counts total lines of code added in draft/feature branches that are not merged into defaultBranch.
 */
export function gitDraftLineCount(
  repoPath: string,
  defaultBranch: string,
): number {
  try {
    // Get all branches except the default
    const stdout = execFileSync(
      "git",
      ["branch", "--format=%(refname:short)"],
      {
        cwd: repoPath,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const branches = stdout
      .toString()
      .split("\n")
      .map((b) => b.trim())
      .filter((b) => b && b !== defaultBranch);
    let totalDraftLines = 0;

    for (const branch of branches) {
      try {
        // diff --shortstat main...feature
        const diffOut = execFileSync(
          "git",
          ["diff", "--shortstat", `${defaultBranch}...${branch}`],
          {
            cwd: repoPath,
            encoding: "utf-8",
            stdio: ["ignore", "pipe", "pipe"],
          },
        );

        // Output looks like: " 2 files changed, 10 insertions(+), 2 deletions(-)"
        const insertionsMatch = diffOut.toString().match(/(\d+)\s+insertion/);
        if (insertionsMatch?.[1]) {
          totalDraftLines += Number.parseInt(insertionsMatch[1], 10);
        }
      } catch (e) {
        // diff might fail if branch has no history in common, etc. Just skip.
      }
    }

    return totalDraftLines;
  } catch (_e) {
    return 0;
  }
}

/**
 * Gets the current commit hash (HEAD).
 */
export function getCurrentCommit(
  repoPath: string,
  env?: NodeJS.ProcessEnv,
): string {
  try {
    const stdout = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoPath,
      env,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return stdout.trim();
  } catch (_e) {
    return "unknown";
  }
}

/**
 * Gets the current branch name.
 */
export function getCurrentBranch(
  repoPath: string,
  env?: NodeJS.ProcessEnv,
): string {
  try {
    const stdout = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: repoPath,
      env,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return stdout.trim();
  } catch (_e) {
    return "unknown";
  }
}

/**
 * Gets diff stats between two refs (or between a ref and its parent if only one is provided).
 */
export function getDiffStats(
  repoPath: string,
  ref: string,
  env?: NodeJS.ProcessEnv,
): { filesChanged: number; linesAdded: number; linesDeleted: number } {
  try {
    const stdout = execFileSync("git", ["diff", "--shortstat", ref], {
      cwd: repoPath,
      env,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output = stdout.toString().trim();
    if (!output) {
      return { filesChanged: 0, linesAdded: 0, linesDeleted: 0 };
    }

    // Output looks like: " 2 files changed, 10 insertions(+), 2 deletions(-)"
    const filesMatch = output.match(/(\d+)\s+file/);
    const insertionsMatch = output.match(/(\d+)\s+insertion/);
    const deletionsMatch = output.match(/(\d+)\s+deletion/);

    return {
      filesChanged: filesMatch ? Number.parseInt(filesMatch[1], 10) : 0,
      linesAdded: insertionsMatch ? Number.parseInt(insertionsMatch[1], 10) : 0,
      linesDeleted: deletionsMatch ? Number.parseInt(deletionsMatch[1], 10) : 0,
    };
  } catch (_e) {
    return { filesChanged: 0, linesAdded: 0, linesDeleted: 0 };
  }
}

/**
 * Checks if the working tree is dirty (has uncommitted changes).
 */
export async function isDirty(
  repoPath: string,
  env?: NodeJS.ProcessEnv,
): Promise<boolean> {
  try {
    const stdout = execFileSync("git", ["status", "--porcelain"], {
      cwd: repoPath,
      env,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return stdout.trim().length > 0;
  } catch (_e) {
    return true; // Assume dirty on error for safety
  }
}

/**
 * Creates a new branch from a base branch.
 */
export async function createBranch(
  repoPath: string,
  branchName: string,
  baseBranch = "develop",
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  // Cold start: on a fresh repo the base branch (develop) may not exist on the
  // remote yet. Bootstrap it from the current HEAD so the first ship isn't
  // blocked by "couldn't find remote ref develop".
  const remoteHasBase =
    execFileSync("git", ["ls-remote", "--heads", "origin", baseBranch], {
      cwd: repoPath,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    })
      .toString()
      .trim().length > 0;

  if (!remoteHasBase) {
    execFileSync("git", ["push", "origin", `HEAD:refs/heads/${baseBranch}`], {
      cwd: repoPath,
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
  }

  // Ensure base branch is fetched and up to date
  execFileSync("git", ["fetch", "origin", baseBranch], {
    cwd: repoPath,
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });

  // Create branch from baseBranch but do NOT track it as upstream.
  // The upstream should be origin/<branchName>, not origin/develop.
  // gitPush() sets the correct upstream on first push via -u.
  execFileSync(
    "git",
    ["checkout", "-b", branchName, "--no-track", `origin/${baseBranch}`],
    {
      cwd: repoPath,
      env,
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
}

/**
 * Syncs the current branch with a target branch (e.g., develop).
 */
export async function syncBranch(
  repoPath: string,
  targetBranch = "develop",
): Promise<void> {
  execFileSync("git", ["fetch", "origin", targetBranch], {
    cwd: repoPath,
    stdio: ["ignore", "ignore", "pipe"],
  });

  execFileSync("git", ["merge", `origin/${targetBranch}`], {
    cwd: repoPath,
    stdio: ["ignore", "ignore", "pipe"],
  });
}

/**
 * Fetches origin/<baseBranch> and fast-forwards the local checkout when clean
 * on baseBranch, or updates the local baseBranch ref otherwise. Returns a
 * structured status and logs redacted failure details instead of swallowing errors.
 */
export async function syncTrunkForHarvestAsync(
  repoPath: string,
  baseBranch = "develop",
  env?: NodeJS.ProcessEnv,
): Promise<TrunkSyncResult> {
  if (!fs.existsSync(path.join(repoPath, ".git"))) {
    return {
      status: "failed",
      reason: "not_git_repo",
      message: "Directory is not a git repository",
    };
  }
  const gitEnv = nonInteractiveGitEnv(env);
  const execOpts = {
    cwd: repoPath,
    env: gitEnv,
    encoding: "utf-8" as const,
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  };

  let beforeSha: string | undefined;
  try {
    beforeSha = (
      await execFileAsync("git", ["rev-parse", "HEAD"], execOpts)
    ).stdout.trim();
  } catch {
    beforeSha = undefined;
  }

  try {
    const remoteUrl = (
      await execFileAsync("git", ["remote", "get-url", "origin"], execOpts)
    ).stdout.trim();
    if (!remoteUrl) {
      return {
        status: "no_remote",
        commit: beforeSha ?? "",
        syncedAt: new Date().toISOString(),
      };
    }
  } catch {
    return {
      status: "no_remote",
      commit: beforeSha ?? "",
      syncedAt: new Date().toISOString(),
    };
  }

  try {
    await execFileAsync(
      "git",
      ["fetch", "--no-tags", "origin", baseBranch],
      execOpts,
    );
  } catch (err) {
    const message = extractRedactedGitError(err);
    warnCli(
      `Trunk fetch failed for ${repoPath} (origin/${baseBranch}): ${message}`,
    );
    return {
      status: "failed",
      reason: "fetch_failed",
      message,
      ...(beforeSha ? { commit: beforeSha } : {}),
    };
  }

  let current = "";
  try {
    current = (
      await execFileAsync(
        "git",
        ["rev-parse", "--abbrev-ref", "HEAD"],
        execOpts,
      )
    ).stdout.trim();
  } catch (err) {
    const message = extractRedactedGitError(err);
    warnCli(`Trunk branch lookup failed for ${repoPath}: ${message}`);
    return {
      status: "failed",
      reason: "merge_failed",
      message,
      ...(beforeSha ? { commit: beforeSha } : {}),
    };
  }

  if (current === baseBranch) {
    try {
      const statusOut = (
        await execFileAsync("git", ["status", "--porcelain"], execOpts)
      ).stdout.trim();
      if (statusOut.length > 0) {
        const message = "Working tree has uncommitted changes";
        warnCli(`Trunk update skipped for ${repoPath}: ${message}`);
        return {
          status: "failed",
          reason: "dirty_working_tree",
          message,
          ...(beforeSha ? { commit: beforeSha } : {}),
        };
      }
    } catch (err) {
      const message = extractRedactedGitError(err);
      warnCli(`Trunk clean check failed for ${repoPath}: ${message}`);
      return {
        status: "failed",
        reason: "dirty_working_tree",
        message,
        ...(beforeSha ? { commit: beforeSha } : {}),
      };
    }

    try {
      await execFileAsync(
        "git",
        ["merge", "--ff-only", `origin/${baseBranch}`],
        execOpts,
      );
    } catch (err) {
      const message = extractRedactedGitError(err);
      warnCli(
        `Trunk fast-forward failed for ${repoPath} (${baseBranch}): ${message}`,
      );
      return {
        status: "failed",
        reason: "merge_failed",
        message,
        ...(beforeSha ? { commit: beforeSha } : {}),
      };
    }
  } else {
    try {
      await execFileAsync(
        "git",
        ["fetch", "--no-tags", "origin", `${baseBranch}:${baseBranch}`],
        execOpts,
      );
    } catch (err) {
      const message = extractRedactedGitError(err);
      warnCli(
        `Trunk ref update failed for ${repoPath} (${baseBranch}): ${message}`,
      );
      return {
        status: "failed",
        reason: "merge_failed",
        message,
        ...(beforeSha ? { commit: beforeSha } : {}),
      };
    }
  }

  let afterSha = beforeSha ?? "";
  try {
    afterSha = (
      await execFileAsync(
        "git",
        ["rev-parse", current === baseBranch ? "HEAD" : baseBranch],
        execOpts,
      )
    ).stdout.trim();
  } catch {
    // Keep beforeSha fallback when rev-parse fails after update.
  }

  const syncedAt = new Date().toISOString();
  recordSuccessfulFetch(repoPath, syncedAt);
  const status =
    beforeSha && afterSha && beforeSha !== afterSha
      ? "updated"
      : "already_current";
  return {
    status,
    commit: afterSha,
    ...(beforeSha ? { previousCommit: beforeSha } : {}),
    syncedAt,
  };
}

/**
 * Synchronous variant of syncTrunkForHarvestAsync for legacy callers and tests.
 * Reports failures with redacted logs instead of swallowing errors.
 */
export function syncTrunkForHarvest(
  repoPath: string,
  baseBranch = "develop",
  env?: NodeJS.ProcessEnv,
): TrunkSyncResult {
  if (!fs.existsSync(path.join(repoPath, ".git"))) {
    return {
      status: "failed",
      reason: "not_git_repo",
      message: "Directory is not a git repository",
    };
  }
  const gitEnv = nonInteractiveGitEnv(env);
  const options = {
    cwd: repoPath,
    env: gitEnv,
    encoding: "utf-8" as const,
    stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  };

  let beforeSha: string | undefined;
  try {
    beforeSha = execFileSync("git", ["rev-parse", "HEAD"], options).trim();
  } catch {
    beforeSha = undefined;
  }

  try {
    const remoteUrl = execFileSync(
      "git",
      ["remote", "get-url", "origin"],
      options,
    ).trim();
    if (!remoteUrl) {
      return {
        status: "no_remote",
        commit: beforeSha ?? "",
        syncedAt: new Date().toISOString(),
      };
    }
  } catch {
    return {
      status: "no_remote",
      commit: beforeSha ?? "",
      syncedAt: new Date().toISOString(),
    };
  }

  try {
    execFileSync("git", ["fetch", "--no-tags", "origin", baseBranch], options);
  } catch (err) {
    const message = extractRedactedGitError(err);
    warnCli(
      `Trunk fetch failed for ${repoPath} (origin/${baseBranch}): ${message}`,
    );
    return {
      status: "failed",
      reason: "fetch_failed",
      message,
      ...(beforeSha ? { commit: beforeSha } : {}),
    };
  }

  const current = getCurrentBranch(repoPath, gitEnv);
  if (current === baseBranch) {
    if (!isWorkingTreeClean(repoPath, gitEnv)) {
      const message = "Working tree has uncommitted changes";
      warnCli(`Trunk update skipped for ${repoPath}: ${message}`);
      return {
        status: "failed",
        reason: "dirty_working_tree",
        message,
        ...(beforeSha ? { commit: beforeSha } : {}),
      };
    }
    try {
      execFileSync(
        "git",
        ["merge", "--ff-only", `origin/${baseBranch}`],
        options,
      );
    } catch (err) {
      const message = extractRedactedGitError(err);
      warnCli(
        `Trunk fast-forward failed for ${repoPath} (${baseBranch}): ${message}`,
      );
      return {
        status: "failed",
        reason: "merge_failed",
        message,
        ...(beforeSha ? { commit: beforeSha } : {}),
      };
    }
  } else {
    try {
      execFileSync(
        "git",
        ["fetch", "--no-tags", "origin", `${baseBranch}:${baseBranch}`],
        options,
      );
    } catch (err) {
      const message = extractRedactedGitError(err);
      warnCli(
        `Trunk ref update failed for ${repoPath} (${baseBranch}): ${message}`,
      );
      return {
        status: "failed",
        reason: "merge_failed",
        message,
        ...(beforeSha ? { commit: beforeSha } : {}),
      };
    }
  }

  let afterSha = beforeSha ?? "";
  try {
    afterSha = execFileSync(
      "git",
      ["rev-parse", current === baseBranch ? "HEAD" : baseBranch],
      options,
    ).trim();
  } catch {
    // Keep beforeSha fallback.
  }

  const syncedAt = new Date().toISOString();
  recordSuccessfulFetch(repoPath, syncedAt);
  const status =
    beforeSha && afterSha && beforeSha !== afterSha
      ? "updated"
      : "already_current";
  return {
    status,
    commit: afterSha,
    ...(beforeSha ? { previousCommit: beforeSha } : {}),
    syncedAt,
  };
}

export async function isCommitAncestorAsync(
  repoPath: string,
  ancestorSha: string,
  descendantRef: string,
  env?: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (!COMMIT_SHA_RE.test(ancestorSha)) return false;
  try {
    await execFileAsync(
      "git",
      ["merge-base", "--is-ancestor", ancestorSha, descendantRef],
      {
        cwd: repoPath,
        env: nonInteractiveGitEnv(env),
        timeout: 10_000,
      },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks if the working tree is clean.
 */
export function isWorkingTreeClean(
  repoPath: string,
  env?: NodeJS.ProcessEnv,
): boolean {
  try {
    const stdout = execFileSync("git", ["status", "--porcelain"], {
      cwd: repoPath,
      env,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return stdout.trim() === "";
  } catch (_e) {
    return false;
  }
}

/**
 * Stages and commits specific files.
 */
export function commitFiles(
  repoPath: string,
  files: string[],
  message: string,
  options?: { skipHooks?: boolean; env?: NodeJS.ProcessEnv },
): void {
  try {
    // Stage files
    execFileSync("git", ["add", ...files], {
      cwd: repoPath,
      env: options?.env,
      stdio: ["ignore", "ignore", "pipe"],
    });

    // Commit
    const commitArgs = ["commit", "-m", message];
    if (options?.skipHooks) {
      commitArgs.push("--no-verify");
    }
    execFileSync("git", commitArgs, {
      cwd: repoPath,
      env: options?.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    // If there's nothing to commit, git commit will exit with non-zero
    // but that's not necessarily an error we want to fail on.
    const err = e as { stderr?: Buffer | string; stdout?: Buffer | string };
    const stderr = err.stderr?.toString() || "";
    const stdout = err.stdout?.toString() || "";
    const combined = `${stderr} ${stdout}`;
    if (
      combined.includes("nothing to commit") ||
      combined.includes("no changes added to commit") ||
      combined.includes("working tree clean")
    ) {
      return;
    }
    throw e;
  }
}

/**
 * Commit ONLY the given paths. Used by define subcommands to record the
 * execution manifest they just wrote.
 *
 * This replaced a `git add -A` version, which committed the caller's entire
 * working tree under a "…execution manifest" message. Every real
 * `gwrk define spec` / `define plan` therefore swept up whatever else the
 * developer had uncommitted — observed twice, absorbing unrelated source edits
 * into commits nobody authored. `--no-verify` made it worse by skipping the
 * hooks that might have objected.
 *
 * Staging is scoped and the hooks now run, matching what `ship.ts` already does
 * (`git add <manifestDir>`). No-op when the given paths have nothing to stage,
 * so an unrelated dirty tree neither blocks nor joins the commit.
 */
export function commitPaths(
  repoPath: string,
  message: string,
  paths: string[],
): void {
  if (paths.length === 0) return;
  try {
    execFileSync("git", ["add", "--", ...paths], {
      cwd: repoPath,
      stdio: ["ignore", "ignore", "pipe"],
    });
    const staged = execFileSync(
      "git",
      ["diff", "--cached", "--name-only", "--", ...paths],
      { cwd: repoPath, encoding: "utf-8" },
    ).trim();
    if (!staged) return;
    const identity = (key: string) =>
      execFileSync("git", ["config", key], {
        cwd: repoPath,
        encoding: "utf-8",
      }).trim();
    const author = `${identity("user.name")} <${identity("user.email")}>`;
    execFileSync(
      "git",
      ["commit", "--only", "--author", author, "-m", message, "--", ...paths],
      { cwd: repoPath, stdio: ["ignore", "ignore", "pipe"] },
    );
  } catch (e) {
    const err = e as { stderr?: Buffer | string; stdout?: Buffer | string };
    const stderr = err.stderr?.toString() || "";
    const stdout = err.stdout?.toString() || "";
    const combined = `${stderr} ${stdout}`;
    if (
      combined.includes("nothing to commit") ||
      combined.includes("working tree clean")
    ) {
      return;
    }
    // Non-fatal — warn but don't fail the define command
    warnCli(`Warning: post-define commit failed: ${combined.trim()}`);
  }
}

/**
 * Pushes the current branch to origin.
 */
export function gitPush(repoPath: string, remote = "origin"): void {
  const branch = getCurrentBranch(repoPath);
  // Always use -u to set upstream to origin/<branch> (not origin/develop).
  execFileSync("git", ["push", "-u", remote, branch], {
    cwd: repoPath,
    stdio: ["ignore", "ignore", "pipe"],
  });
}

/**
 * Deletes a branch from origin only if the remote ref still points at expectedHeadSha.
 * Uses --force-with-lease to protect reused feature branches from concurrent pushes.
 */
export function deleteRemoteBranchAtTipSync(
  repoPath: string,
  branch: string,
  expectedHeadSha: string,
  remote = "origin",
  env?: NodeJS.ProcessEnv,
): DeleteRemoteBranchResult {
  if (!COMMIT_SHA_RE.test(expectedHeadSha)) {
    warnCli(
      `Skipping remote branch cleanup for ${branch}: invalid expected head SHA`,
    );
    return { deleted: false, reason: "error" };
  }
  const gitEnv = nonInteractiveGitEnv(env);
  const readTip = (): { found: boolean; sha: string | null } => {
    try {
      const output = execFileSync(
        "git",
        [
          "ls-remote",
          "--exit-code",
          "--heads",
          "--",
          remote,
          `refs/heads/${branch}`,
        ],
        {
          cwd: repoPath,
          env: gitEnv,
          encoding: "utf-8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 30_000,
        },
      );
      const parsed = parseRemoteHeadSha(output, branch);
      return { found: parsed !== null, sha: parsed };
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 2) {
        return { found: false, sha: null };
      }
      throw err;
    }
  };

  try {
    const current = readTip();
    if (!current.found || !current.sha) {
      return { deleted: false, reason: "missing" };
    }
    if (current.sha !== expectedHeadSha.toLowerCase()) {
      warnCli(
        `Skipping remote branch cleanup for ${branch}: remote head ${current.sha} moved past merged head ${expectedHeadSha}`,
      );
      return { deleted: false, reason: "tip_moved" };
    }
    try {
      execFileSync(
        "git",
        [
          "push",
          `--force-with-lease=refs/heads/${branch}:${expectedHeadSha}`,
          "--",
          remote,
          `:refs/heads/${branch}`,
        ],
        {
          cwd: repoPath,
          env: gitEnv,
          stdio: ["ignore", "ignore", "pipe"],
          timeout: 30_000,
        },
      );
      return { deleted: true };
    } catch (pushErr) {
      try {
        const latest = readTip();
        if (!latest.found || !latest.sha) {
          return { deleted: false, reason: "missing" };
        }
        if (latest.sha !== expectedHeadSha.toLowerCase()) {
          warnCli(
            `Skipping remote branch cleanup for ${branch}: remote head ${latest.sha} moved past merged head ${expectedHeadSha}`,
          );
          return { deleted: false, reason: "tip_moved" };
        }
      } catch {
        // Fall through to log the push error below.
      }
      const cleanMsg = extractRedactedGitError(pushErr);
      logCliError(
        `Failed to delete remote branch ${branch} (non-fatal): ${cleanMsg}`,
      );
      return { deleted: false, reason: "error" };
    }
  } catch (e: unknown) {
    const cleanMsg = extractRedactedGitError(e);
    logCliError(
      `Failed to delete remote branch ${branch} (non-fatal): ${cleanMsg}`,
    );
    return { deleted: false, reason: "error" };
  }
}

/**
 * Deletes a branch from origin.
 */
export function deleteRemoteBranch(
  repoPath: string,
  branch: string,
  remote = "origin",
  env?: NodeJS.ProcessEnv,
): void {
  try {
    execFileSync("git", ["push", remote, "--delete", branch], {
      cwd: repoPath,
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
  } catch (e: unknown) {
    // Log error but don't fail, as per FR-H08
    const cleanMsg = extractRedactedGitError(e);
    logCliError(
      `Failed to delete remote branch ${branch} (non-fatal): ${cleanMsg}`,
    );
  }
}
