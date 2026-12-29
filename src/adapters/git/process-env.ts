/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import {
  createOrgTokenResolver,
  hasOrgSecretsDir,
  resolveProjectGitHubOwner,
} from "./org-token.js";

let localEnvKeys: string[] | undefined;

/**
 * Build a sanitized git environment for local repository commands that need no
 * remote credentials (such as `git worktree prune`).
 */
export function localRepositoryGitEnv(projectRoot: string): NodeJS.ProcessEnv {
  localEnvKeys ??= execFileSync("git", ["rev-parse", "--local-env-vars"], {
    cwd: projectRoot,
    encoding: "utf-8",
    env: { PATH: process.env.PATH },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5_000,
  })
    .trim()
    .split(/\r?\n/);

  const env = { ...process.env };
  for (const key of [...localEnvKeys, "GH_REPO"]) {
    Reflect.deleteProperty(env, key);
  }
  Reflect.deleteProperty(env, "GH_TOKEN");
  Reflect.deleteProperty(env, "GITHUB_TOKEN");
  return env;
}

export function repositoryGitEnv(projectRoot: string): NodeJS.ProcessEnv {
  const hasOrgDir = hasOrgSecretsDir(process.env.GWRK_SECRETS_DIR);
  const env = hasOrgDir
    ? localRepositoryGitEnv(projectRoot)
    : (() => {
        localEnvKeys ??= execFileSync(
          "git",
          ["rev-parse", "--local-env-vars"],
          {
            cwd: projectRoot,
            encoding: "utf-8",
            env: { PATH: process.env.PATH },
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 5_000,
          },
        )
          .trim()
          .split(/\r?\n/);
        const copy = { ...process.env };
        for (const key of [...localEnvKeys, "GH_REPO"]) {
          Reflect.deleteProperty(copy, key);
        }
        return copy;
      })();

  // When per-org tokens are configured on a hosted runner, strip ambient GitHub
  // tokens first and inject only the token matching this repository's owner.
  if (hasOrgDir) {
    const owner = resolveProjectGitHubOwner(projectRoot);
    if (owner) {
      const token = createOrgTokenResolver().resolveOrgToken(owner);
      if (token) {
        env.GH_TOKEN = token;
      }
    }
  }

  return env;
}
