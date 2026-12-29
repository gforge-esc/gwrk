/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOrgTokenResolver, hasOrgSecretsDir } from "./org-token.js";
import { localRepositoryGitEnv } from "./process-env.js";

const tempDirs: string[] = [];
function makeSecretsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "gwrk-org-tokens-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("createOrgTokenResolver", () => {
  it("returns null when github-orgs directory does not exist (legacy/workstation fallback)", () => {
    const secretsDir = makeSecretsDir();
    expect(hasOrgSecretsDir(secretsDir)).toBe(false);
    const resolver = createOrgTokenResolver({ secretsDir });
    expect(resolver.resolveOrgToken("gforge-esc")).toBeNull();
  });

  it("loads distinct tokens per org without cross-org fallback", () => {
    const secretsDir = makeSecretsDir();
    const orgDir = join(secretsDir, "github-orgs");
    mkdirSync(orgDir, { mode: 0o750 });
    writeFileSync(join(orgDir, "gforge-esc"), "tok_gforge_123\n", {
      mode: 0o640,
    });
    writeFileSync(join(orgDir, "dgonzo"), "tok_dgonzo_456\n", { mode: 0o640 });
    chmodSync(join(orgDir, "gforge-esc"), 0o640);
    chmodSync(join(orgDir, "dgonzo"), 0o640);

    expect(hasOrgSecretsDir(secretsDir)).toBe(true);
    const resolver = createOrgTokenResolver({ secretsDir });
    expect(resolver.resolveOrgToken("gforge-esc")).toBe("tok_gforge_123");
    expect(resolver.resolveOrgToken("dgonzo")).toBe("tok_dgonzo_456");
    expect(() => resolver.resolveOrgToken("wisecodeai")).toThrow(
      /github-orgs\/wisecodeai/,
    );
  });

  it("rejects symlinks, empty files, whitespace, and placeholder tokens", () => {
    const secretsDir = makeSecretsDir();
    const orgDir = join(secretsDir, "github-orgs");
    mkdirSync(orgDir, { mode: 0o750 });
    const target = join(secretsDir, "other-secret");
    writeFileSync(target, "tok_target\n");
    symlinkSync(target, join(orgDir, "symorg"));
    writeFileSync(join(orgDir, "emptyorg"), "   \n");
    writeFileSync(join(orgDir, "sampleorg"), "replace-with-token\n");

    const resolver = createOrgTokenResolver({ secretsDir });
    expect(() => resolver.resolveOrgToken("symorg")).toThrow(/symlink/i);
    expect(() => resolver.resolveOrgToken("emptyorg")).toThrow(/nonempty/i);
    expect(() => resolver.resolveOrgToken("sampleorg")).toThrow(
      /placeholder|sample/i,
    );
  });

  it("localRepositoryGitEnv strips GitHub tokens without requiring an org token file", () => {
    const secretsDir = makeSecretsDir();
    mkdirSync(join(secretsDir, "github-orgs"), { mode: 0o750 });
    const repoDir = makeSecretsDir();
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync(
      "git",
      ["remote", "add", "origin", "https://github.com/pilot-test/probe.git"],
      { cwd: repoDir, stdio: "ignore" },
    );
    vi.stubEnv("GWRK_SECRETS_DIR", secretsDir);
    vi.stubEnv("GH_TOKEN", "ambient-gh-token");
    vi.stubEnv("GITHUB_TOKEN", "ambient-github-token");
    vi.stubEnv("GH_REPO", "pilot-test/probe");

    const env = localRepositoryGitEnv(repoDir);
    expect(env).not.toHaveProperty("GH_TOKEN");
    expect(env).not.toHaveProperty("GITHUB_TOKEN");
    expect(env).not.toHaveProperty("GH_REPO");
  });
});
