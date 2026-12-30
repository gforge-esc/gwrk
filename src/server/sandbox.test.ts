/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * @phase 4
 */

import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import { type Mock, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { SandboxManager } from "./sandbox.js";

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(),
  execSync: vi.fn(),
}));

vi.mock("node:fs", () => ({
  default: {
    existsSync: vi.fn(),
    mkdirSync: vi.fn(),
    readFileSync: vi.fn(),
    readdirSync: vi.fn(),
    realpathSync: vi.fn((p: string) => String(p)),
    rmSync: vi.fn(),
    writeFileSync: vi.fn(),
  },
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
  readFileSync: vi.fn(),
  readdirSync: vi.fn(),
  realpathSync: vi.fn((p: string) => String(p)),
  rmSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

const SandboxRecordSchema = z.object({
  id: z.string().min(1),
  workDir: z.string().min(1),
  featureId: z.string().min(1),
  createdAt: z.string().min(1),
});

function collectWorktreeCommands(): string[] {
  const syncCommands = (execSync as Mock).mock.calls.map((call) =>
    String(call[0]),
  );
  const fileCommands = (execFileSync as Mock).mock.calls
    .filter((call) => call[0] === "git" && Array.isArray(call[1]))
    .map((call) => `git ${(call[1] as string[]).join(" ")}`);
  return [...syncCommands, ...fileCommands].filter((cmd) =>
    cmd.startsWith("git worktree "),
  );
}

describe("SandboxManager (Git Worktree)", () => {
  let sandboxManager: SandboxManager;

  beforeEach(() => {
    vi.clearAllMocks();
    (fs.realpathSync as Mock).mockImplementation((p: string) => String(p));
    sandboxManager = new SandboxManager("/test/root");
    // Default: the ship branch does not exist yet → `git rev-parse --verify`
    // exits non-zero (throws), so createSandbox takes the `-b` (new-branch)
    // path. Tests that exercise re-ship override this.
    (execSync as Mock).mockImplementation((cmd: string) => {
      if (typeof cmd === "string" && cmd.includes("rev-parse --verify")) {
        throw new Error("fatal: unknown revision");
      }
      return "";
    });
  });

  it("FR-002: should create a git worktree sandbox", async () => {
    (fs.existsSync as Mock).mockReturnValue(false);

    const workDir = await sandboxManager.createSandbox({
      featureId: "005-parallel-dispatch",
      phaseId: "phase-01",
      taskId: "T1",
      backend: "gemini",
      projectRoot: "/test/root",
    });

    // Should create the sandbox directory in .runs/sandboxes/
    expect(workDir).toContain(".runs/sandboxes/005-parallel-dispatch-T1-");

    // Should have called git worktree add
    expect(execSync).toHaveBeenCalledWith(
      expect.stringContaining(
        "git worktree add -b sandbox/005-parallel-dispatch-T1-",
      ),
      expect.any(Object),
    );
  });

  it("TC-004: No Host Mutation - should not modify the host repository working tree", async () => {
    const workDir = await sandboxManager.createSandbox({
      featureId: "005-parallel-dispatch",
      phaseId: "phase-01",
      taskId: "T1",
      backend: "gemini",
      projectRoot: "/test/root",
    });

    expect(workDir).not.toBe("/test/root");
    expect(workDir).toContain(".runs/sandboxes/");
  });

  it("FR-002 / TR-002: should destroy a sandbox, push the branch, and create a PR if changes exist", async () => {
    const workDir = "/test/root/.runs/sandboxes/005-parallel-dispatch-T1-uuid";
    (fs.existsSync as Mock).mockReturnValue(true);

    // Mock git status --porcelain to return some changes
    (execSync as Mock).mockImplementation((cmd, _opts) => {
      if (cmd === "git status --porcelain") return "M file.ts";
      if (cmd === "git rev-parse --abbrev-ref HEAD")
        return "sandbox/005-parallel-dispatch-T1-uuid";
      return "";
    });

    await sandboxManager.destroySandbox(workDir, "005-parallel-dispatch");

    // Should have checked status
    expect(execSync).toHaveBeenCalledWith(
      "git status --porcelain",
      expect.objectContaining({ cwd: workDir }),
    );

    // Should have called git push
    expect(execSync).toHaveBeenCalledWith(
      "git push origin HEAD",
      expect.objectContaining({ cwd: workDir }),
    );

    // Should have called gh pr create
    expect(execSync).toHaveBeenCalledWith(
      expect.stringContaining(
        "gh pr create --base feature/005-parallel-dispatch-wip",
      ),
      expect.objectContaining({ cwd: workDir }),
    );

    // Should have called git worktree remove
    expect(execSync).toHaveBeenCalledWith(
      `git worktree remove --force ${workDir}`,
      expect.objectContaining({ cwd: "/test/root" }),
    );
  });

  it("FR-002 / TR-002: should destroy a sandbox without PR if no changes exist", async () => {
    const workDir = "/test/root/.runs/sandboxes/005-parallel-dispatch-T1-uuid";
    (fs.existsSync as Mock).mockReturnValue(true);

    // Mock git status --porcelain to return NO changes
    (execSync as Mock).mockImplementation((cmd, _opts) => {
      if (cmd === "git status --porcelain") return "";
      return "";
    });

    await sandboxManager.destroySandbox(workDir, "005-parallel-dispatch");

    // Should have checked status
    expect(execSync).toHaveBeenCalledWith(
      "git status --porcelain",
      expect.objectContaining({ cwd: workDir }),
    );

    // Should NOT have called git push
    expect(execSync).not.toHaveBeenCalledWith(
      "git push origin HEAD",
      expect.any(Object),
    );

    // Should have called git worktree remove
    expect(execSync).toHaveBeenCalledWith(
      `git worktree remove --force ${workDir}`,
      expect.objectContaining({ cwd: "/test/root" }),
    );
  });

  it("PR-5: runs the worktree.setup command inside the new worktree", async () => {
    (fs.existsSync as Mock).mockReturnValue(false);

    const workDir = await sandboxManager.createSandbox({
      featureId: "001-platform-foundation",
      phaseId: "phase-01",
      taskId: "T1",
      backend: "gemini",
      projectRoot: "/test/root",
      setup: "make worktree:init",
    });

    expect(execSync).toHaveBeenCalledWith(
      "make worktree:init",
      expect.objectContaining({ cwd: workDir }),
    );
  });

  it("Issue #305: auto-installs packages from bun.lock when worktree.setup is unset", async () => {
    (fs.existsSync as Mock).mockImplementation((target: string) => {
      return target.endsWith("/package.json") || target.endsWith("/bun.lock");
    });

    const workDir = await sandboxManager.createSandbox({
      featureId: "001-daybook",
      phaseId: "phase-01",
      taskId: "ship",
      backend: "claude",
      projectRoot: "/test/root",
    });

    expect(execSync).toHaveBeenCalledWith(
      "bun install --frozen-lockfile",
      expect.objectContaining({ cwd: workDir }),
    );
  });

  it("Issue #305: fails fast when package.json lacks node_modules, lockfile, and worktree.setup", async () => {
    (fs.existsSync as Mock).mockImplementation((target: string) => {
      return target.endsWith("/package.json");
    });

    await expect(
      sandboxManager.createSandbox({
        featureId: "001-missing-setup",
        phaseId: "phase-01",
        taskId: "ship",
        backend: "claude",
        projectRoot: "/test/root",
      }),
    ).rejects.toThrow(/worktree.*setup/i);
  });

  it("Issue #305: defers setup when hosted worker owns dependency installation", async () => {
    (fs.existsSync as Mock).mockImplementation((target: string) => {
      return target.endsWith("/package.json") || target.endsWith("/bun.lock");
    });

    await sandboxManager.createSandbox({
      featureId: "001-daybook",
      phaseId: "phase-01",
      taskId: "ship",
      backend: "claude",
      projectRoot: "/test/root",
      deferSetup: true,
    });

    expect(execSync).not.toHaveBeenCalledWith(
      "bun install --frozen-lockfile",
      expect.any(Object),
    );
  });

  it("does not fall back to HEAD when an explicit source fails", async () => {
    (fs.existsSync as Mock).mockReturnValue(false);
    (execSync as Mock).mockImplementation((command: string) => {
      if (command.includes("rev-parse")) throw new Error("missing ship branch");
      if (command.includes("git worktree add"))
        throw new Error("missing approved source");
      return "";
    });
    await expect(
      sandboxManager.createSandbox({
        featureId: "001-fixture",
        phaseId: "all",
        taskId: "ship",
        backend: "codex",
        projectRoot: "/test/root",
        baseBranch: "approved-source",
        branchName: "codex/001-fixture",
      }),
    ).rejects.toThrow(/explicit source/);
    const adds = (execSync as Mock).mock.calls
      .map((call) => String(call[0]))
      .filter((command) => command.includes("git worktree add"));
    expect(adds).toHaveLength(1);
    expect(adds[0]).toContain("approved-source");
  });

  it("PR-5: uses a custom base branch when provided", async () => {
    (fs.existsSync as Mock).mockReturnValue(false);

    await sandboxManager.createSandbox({
      featureId: "001-platform-foundation",
      phaseId: "phase-01",
      taskId: "T1",
      backend: "gemini",
      projectRoot: "/test/root",
      baseBranch: "develop",
    });

    expect(execSync).toHaveBeenCalledWith(
      expect.stringMatching(/git worktree add -b sandbox\/.+ .+ develop$/),
      expect.any(Object),
    );
  });

  it("PR-6: creates the worktree on a provided ship branch (feat/<feature>)", async () => {
    (fs.existsSync as Mock).mockReturnValue(false);

    await sandboxManager.createSandbox({
      featureId: "001-platform-foundation",
      phaseId: "all",
      taskId: "ship",
      backend: "claude",
      projectRoot: "/test/root",
      baseBranch: "develop",
      branchName: "feat/001-platform-foundation",
    });

    expect(execSync).toHaveBeenCalledWith(
      expect.stringMatching(
        /git worktree add -b feat\/001-platform-foundation \S+ develop$/,
      ),
      expect.any(Object),
    );
  });

  it("PR-6: re-ship checks out the existing ship branch into the worktree", async () => {
    (fs.existsSync as Mock).mockReturnValue(false);
    // Branch already exists → rev-parse --verify succeeds (no throw).
    (execSync as Mock).mockImplementation(() => "");

    await sandboxManager.createSandbox({
      featureId: "001-platform-foundation",
      phaseId: "all",
      taskId: "ship",
      backend: "claude",
      projectRoot: "/test/root",
      branchName: "feat/001-platform-foundation",
    });

    // Checked out into the worktree without -b (no new branch).
    expect(execSync).toHaveBeenCalledWith(
      expect.stringMatching(
        /git worktree add \S+ feat\/001-platform-foundation$/,
      ),
      expect.any(Object),
    );
    expect(execSync).not.toHaveBeenCalledWith(
      expect.stringContaining(
        "git worktree add -b feat/001-platform-foundation",
      ),
      expect.any(Object),
    );
  });

  it("Issue #180: fails with worktree collision details when branch is already checked out", async () => {
    (fs.existsSync as Mock).mockReturnValue(false);
    (execSync as Mock).mockImplementation((cmd: string) => {
      if (cmd.includes("git worktree list --porcelain")) {
        return (
          "worktree /test/root/.runs/sandboxes/stale-worktree\n" +
          "HEAD abcdef1234567890\n" +
          "branch refs/heads/feat/001-platform-foundation\n\n"
        );
      }
      return "";
    });

    await expect(
      sandboxManager.createSandbox({
        featureId: "001-platform-foundation",
        phaseId: "all",
        taskId: "ship",
        backend: "claude",
        projectRoot: "/test/root",
        branchName: "feat/001-platform-foundation",
      }),
    ).rejects.toThrow(
      /already checked out at '\/test\/root\/\.runs\/sandboxes\/stale-worktree'/,
    );

    expect(execSync).not.toHaveBeenCalledWith(
      expect.stringContaining(
        "git worktree add -b feat/001-platform-foundation",
      ),
      expect.any(Object),
    );
  });

  it("Issue #180: preserves underlying git error when existing branch checkout fails without running -b fallback", async () => {
    (fs.existsSync as Mock).mockReturnValue(false);
    (execSync as Mock).mockImplementation((cmd: string) => {
      if (cmd.startsWith("git worktree add ")) {
        throw new Error(
          "fatal: 'feat/001-platform-foundation' is already used by worktree at '/test/root'",
        );
      }
      return "";
    });

    await expect(
      sandboxManager.createSandbox({
        featureId: "001-platform-foundation",
        phaseId: "all",
        taskId: "ship",
        backend: "claude",
        projectRoot: "/test/root",
        branchName: "feat/001-platform-foundation",
      }),
    ).rejects.toThrow(/is already used by worktree at '\/test\/root'/);

    expect(execSync).not.toHaveBeenCalledWith(
      expect.stringContaining(
        "git worktree add -b feat/001-platform-foundation",
      ),
      expect.any(Object),
    );
  });

  it("PR-5: destroy with autoCommitPush=false only removes the worktree (ship owns the PR)", async () => {
    const workDir = "/test/root/.runs/sandboxes/f1-T1-uuid";
    (fs.existsSync as Mock).mockReturnValue(true);
    (execSync as Mock).mockImplementation((cmd: string) => {
      if (cmd === "git status --porcelain") return "M file.ts";
      return "";
    });

    await sandboxManager.destroySandbox(workDir, "f1", {
      autoCommitPush: false,
    });

    expect(execSync).not.toHaveBeenCalledWith(
      "git push origin HEAD",
      expect.any(Object),
    );
    expect(execSync).not.toHaveBeenCalledWith(
      expect.stringContaining("gh pr create"),
      expect.any(Object),
    );
    expect(execSync).toHaveBeenCalledWith(
      `git worktree remove --force ${workDir}`,
      expect.objectContaining({ cwd: "/test/root" }),
    );
  });

  it("PR-5: listSandboxes keeps hyphenated feature IDs intact", async () => {
    (execSync as Mock).mockReturnValue(
      "worktree /test/root/.runs/sandboxes/001-platform-foundation-T1-ab12cd34\n" +
        "branch refs/heads/sandbox/001-platform-foundation-T1-ab12cd34\n" +
        "\n",
    );

    const sandboxes = await sandboxManager.listSandboxes();

    expect(sandboxes).toHaveLength(1);
    expect(sandboxes[0].featureId).toBe("001-platform-foundation");
    expect(sandboxes[0].taskId).toBe("T1");
  });

  it("TC-005: should prune all gwrk worktrees", async () => {
    await sandboxManager.pruneSandboxes();

    expect(execSync).toHaveBeenCalledWith(
      "git worktree prune",
      expect.any(Object),
    );
  });

  it("US-002: should list all active sandboxes from worktree list", async () => {
    const mockWorktreeList =
      "worktree /test/root\n" +
      "branch refs/heads/main\n" +
      "\n" +
      "worktree /test/root/.runs/sandboxes/f1-T1-uuid\n" +
      "branch refs/heads/sandbox/f1-T1-uuid\n" +
      "\n";

    (execSync as Mock).mockReturnValue(mockWorktreeList);

    const sandboxes = await sandboxManager.listSandboxes();

    expect(sandboxes).toHaveLength(1);
    expect(sandboxes[0].featureId).toBe("f1");
    expect(sandboxes[0].taskId).toBe("T1");
    expect(sandboxes[0].status).toBe("running");
  });
});

describe.skip("FR-011: attaches detached worktree for main-checkout branch while preserving stale-sandbox collision error", () => {
  let sandboxManager: SandboxManager;
  let registryJson: string | null;

  beforeEach(() => {
    vi.clearAllMocks();
    registryJson = null;
    sandboxManager = new SandboxManager("/test/root");
    (fs.realpathSync as Mock).mockImplementation((p: string) => String(p));
    (fs.existsSync as Mock).mockImplementation((target: string) => {
      if (target.endsWith("sandbox-registry.json")) {
        return registryJson !== null;
      }
      return false;
    });
    (fs.readFileSync as Mock).mockImplementation((target: string) => {
      if (target.endsWith("sandbox-registry.json") && registryJson !== null) {
        return registryJson;
      }
      throw new Error(`ENOENT: ${target}`);
    });
    (fs.writeFileSync as Mock).mockImplementation(
      (target: string, content: string) => {
        if (target.endsWith("sandbox-registry.json")) {
          registryJson = content;
        }
      },
    );
  });

  it("US-007 / TR-010: attaches detached worktree via git worktree add --detach when branch is checked out in projectRoot, records sandbox, and runs setup", async () => {
    (execSync as Mock).mockImplementation((cmd: string) => {
      if (cmd.includes("git worktree list --porcelain")) {
        return (
          "worktree /test/root\n" +
          "HEAD abcdef1234567890\n" +
          "branch refs/heads/feat/059-closed-loop-stage-contracts\n\n"
        );
      }
      return "";
    });

    const workDir = await sandboxManager.createSandbox({
      featureId: "059-closed-loop-stage-contracts",
      phaseId: "phase-04",
      taskId: "ship",
      backend: "claude",
      projectRoot: "/test/root",
      branchName: "feat/059-closed-loop-stage-contracts",
      setup: "make worktree:init",
    });

    expect(workDir).toContain(
      "/test/root/.runs/sandboxes/059-closed-loop-stage-contracts-ship-",
    );
    const worktreeCmds = collectWorktreeCommands();
    expect(worktreeCmds).toContain(
      `git worktree add --detach ${workDir} feat/059-closed-loop-stage-contracts`,
    );
    expect(
      worktreeCmds.some((cmd) => cmd.includes("git worktree add -b")),
    ).toBe(false);

    expect(execSync).toHaveBeenCalledWith(
      "make worktree:init",
      expect.objectContaining({ cwd: workDir }),
    );

    expect(registryJson).not.toBeNull();
    const records = z
      .array(SandboxRecordSchema)
      .parse(JSON.parse(registryJson ?? "[]"));
    expect(records).toHaveLength(1);
    expect(records[0]?.workDir).toBe(workDir);
    expect(records[0]?.featureId).toBe("059-closed-loop-stage-contracts");
  });

  it("US-007 / TR-010: resolves symlinked projectRoot and worktree paths via realpathSync before detaching (macOS /var vs /private/var)", async () => {
    const symlinkManager = new SandboxManager("/var/folders/gwrk-repo");
    (fs.realpathSync as Mock).mockImplementation((p: string) => {
      const str = String(p);
      if (str === "/var/folders/gwrk-repo") {
        return "/private/var/folders/gwrk-repo";
      }
      return str;
    });
    (execSync as Mock).mockImplementation((cmd: string) => {
      if (cmd.includes("git worktree list --porcelain")) {
        return (
          "worktree /private/var/folders/gwrk-repo\n" +
          "HEAD abcdef1234567890\n" +
          "branch refs/heads/feat/059-closed-loop-stage-contracts\n\n"
        );
      }
      return "";
    });

    const workDir = await symlinkManager.createSandbox({
      featureId: "059-closed-loop-stage-contracts",
      phaseId: "phase-04",
      taskId: "ship",
      backend: "claude",
      projectRoot: "/var/folders/gwrk-repo",
      branchName: "feat/059-closed-loop-stage-contracts",
      deferSetup: true,
    });

    const worktreeCmds = collectWorktreeCommands();
    expect(worktreeCmds).toContain(
      `git worktree add --detach ${workDir} feat/059-closed-loop-stage-contracts`,
    );
    expect(execSync).not.toHaveBeenCalledWith(
      expect.stringContaining("install"),
      expect.any(Object),
    );
  });

  it("US-007 / TR-010 (negative): preserves Issue #180 collision error when another sandbox worktree owns the target branch", async () => {
    (execSync as Mock).mockImplementation((cmd: string) => {
      if (cmd.includes("git worktree list --porcelain")) {
        return (
          "worktree /test/root\n" +
          "HEAD 1111111111111111\n" +
          "branch refs/heads/develop\n\n" +
          "worktree /test/root/.runs/sandboxes/059-stale-sandbox\n" +
          "HEAD abcdef1234567890\n" +
          "branch refs/heads/feat/059-closed-loop-stage-contracts\n\n"
        );
      }
      return "";
    });

    await expect(
      sandboxManager.createSandbox({
        featureId: "059-closed-loop-stage-contracts",
        phaseId: "phase-04",
        taskId: "ship",
        backend: "claude",
        projectRoot: "/test/root",
        branchName: "feat/059-closed-loop-stage-contracts",
      }),
    ).rejects.toThrow(
      /already checked out at '\/test\/root\/\.runs\/sandboxes\/059-stale-sandbox'/,
    );

    const worktreeCmds = collectWorktreeCommands();
    expect(
      worktreeCmds.some((cmd) => cmd.startsWith("git worktree add")),
    ).toBe(false);
  });

  it("US-007 / TR-010 (negative): throws Failed to create git worktree without -b fallback when git worktree add --detach fails", async () => {
    (execSync as Mock).mockImplementation((cmd: string) => {
      if (cmd.includes("git worktree list --porcelain")) {
        return (
          "worktree /test/root\n" +
          "HEAD abcdef1234567890\n" +
          "branch refs/heads/feat/059-closed-loop-stage-contracts\n\n"
        );
      }
      if (cmd.startsWith("git worktree add --detach ")) {
        throw new Error(
          "fatal: invalid reference: feat/059-closed-loop-stage-contracts",
        );
      }
      return "";
    });

    await expect(
      sandboxManager.createSandbox({
        featureId: "059-closed-loop-stage-contracts",
        phaseId: "phase-04",
        taskId: "ship",
        backend: "claude",
        projectRoot: "/test/root",
        branchName: "feat/059-closed-loop-stage-contracts",
      }),
    ).rejects.toThrow(/Failed to create git worktree:.*invalid reference/);

    const worktreeCmds = collectWorktreeCommands();
    expect(
      worktreeCmds.filter((cmd) =>
        cmd.startsWith("git worktree add --detach "),
      ),
    ).toHaveLength(1);
    expect(
      worktreeCmds.some((cmd) => cmd.includes("git worktree add -b")),
    ).toBe(false);
  });

  it("US-007 / TR-010: destroys detached worktree cleanly via git worktree remove --force and removes its registry record", async () => {
    (execSync as Mock).mockImplementation((cmd: string) => {
      if (cmd.includes("git worktree list --porcelain")) {
        return (
          "worktree /test/root\n" +
          "HEAD abcdef1234567890\n" +
          "branch refs/heads/feat/059-closed-loop-stage-contracts\n\n"
        );
      }
      return "";
    });

    const workDir = await sandboxManager.createSandbox({
      featureId: "059-closed-loop-stage-contracts",
      phaseId: "phase-04",
      taskId: "ship",
      backend: "claude",
      projectRoot: "/test/root",
      branchName: "feat/059-closed-loop-stage-contracts",
    });

    (fs.existsSync as Mock).mockImplementation((target: string) => {
      if (target === workDir) return true;
      if (target.endsWith("sandbox-registry.json")) {
        return registryJson !== null;
      }
      return false;
    });

    await sandboxManager.destroySandbox(
      workDir,
      "059-closed-loop-stage-contracts",
      { autoCommitPush: false },
    );

    expect(collectWorktreeCommands()).toContain(
      `git worktree remove --force ${workDir}`,
    );
    const remaining = z
      .array(SandboxRecordSchema)
      .parse(JSON.parse(registryJson ?? "[]"));
    expect(remaining).toHaveLength(0);
  });
});
