/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  extractGitHubOwner,
  normalizeGitHubOwner,
} from "../../domain/github-org.js";
import type { GitCredentialPort } from "../../ports/git-credential-port.js";

const PLACEHOLDER_TOKENS = [
  "placeholder",
  "changeme",
  "replace",
  "example.invalid",
];

function orgSecretsDir(secretsDir: string): string {
  return path.join(secretsDir, "github-orgs");
}

/**
 * Return true when `<secretsDir>/github-orgs` exists as a real directory.
 */
export function hasOrgSecretsDir(secretsDir: string | undefined): boolean {
  if (!secretsDir) return false;
  const dir = orgSecretsDir(secretsDir);
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Resolve the lowercase GitHub owner/org from a checkout's `origin` remote URL.
 */
export function resolveProjectGitHubOwner(projectRoot: string): string | null {
  try {
    const origin = execFileSync(
      "git",
      ["config", "--get", "remote.origin.url"],
      {
        cwd: projectRoot,
        encoding: "utf-8",
        env: { PATH: process.env.PATH },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5_000,
      },
    ).trim();
    return extractGitHubOwner(origin);
  } catch {
    return null;
  }
}

/**
 * Create a fail-closed per-org token resolver backed by `<GWRK_SECRETS_DIR>/github-orgs/<owner>`.
 * When the `github-orgs` directory is absent, returns `null` so legacy or workstation
 * environments continue to work unchanged.
 */
export function createOrgTokenResolver(
  options: { secretsDir?: string } = {},
): GitCredentialPort {
  const secretsDir = options.secretsDir ?? process.env.GWRK_SECRETS_DIR;

  return {
    resolveOrgToken(rawOwner: string): string | null {
      if (!secretsDir || !hasOrgSecretsDir(secretsDir)) {
        return null;
      }
      const owner = normalizeGitHubOwner(rawOwner);
      if (!owner) {
        throw new Error(
          `Invalid GitHub organization name "${rawOwner}". Expected lowercase alphanumeric/hyphen slug.`,
        );
      }
      const tokenPath = path.join(orgSecretsDir(secretsDir), owner);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(tokenPath);
      } catch {
        throw new Error(
          `Missing GitHub org token file at ${tokenPath} (github-orgs/${owner}). Add a fine-grained PAT for org "${owner}" before running GitHub operations.`,
        );
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(
          `Invalid GitHub org token file at ${tokenPath}: symlinks and special files are not allowed.`,
        );
      }
      const value = fs.readFileSync(tokenPath, "utf-8").replace(/\r?\n$/, "");
      if (!value || /\s/.test(value)) {
        throw new Error(
          `Invalid GitHub org token file at ${tokenPath}: credential must be one nonempty token with no whitespace.`,
        );
      }
      const lower = value.toLowerCase();
      if (PLACEHOLDER_TOKENS.some((marker) => lower.includes(marker))) {
        throw new Error(
          `Invalid GitHub org token file at ${tokenPath}: replace the sample placeholder credential.`,
        );
      }
      return value;
    },
  };
}
