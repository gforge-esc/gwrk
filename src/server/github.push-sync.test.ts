/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { repositoryGitEnv } from "../adapters/git/process-env.js";
import { resolveProjectId } from "../adapters/git/project-id.js";
import { createSqliteProjectRegistryAdapter } from "../adapters/sqlite/index.js";
import { openDatabase } from "../db/index.js";
import { PlanStore } from "../engine/plan-store.js";
import type { GwrkConfig } from "../utils/config.js";
import { githubWebhookPlugin } from "./github.js";

const SECRET = "push-sync-webhook-secret";
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function sign(raw: Buffer, secret = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
}

function gitTestEnv(cwd: string, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...repositoryGitEnv(cwd),
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test Author",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test Author",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
    GIT_TERMINAL_PROMPT: "0",
    ...extra,
  };
}

function setupRepoWithBareRemote(
  baseDir: string,
  name: string,
  repoSlug: string,
  trunkBranch = "develop",
) {
  const bareDir = join(baseDir, `${name}-remote.git`);
  const checkoutDir = join(baseDir, `${name}-checkout`);
  const pusherDir = join(baseDir, `${name}-pusher`);
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(checkoutDir, { recursive: true });
  mkdirSync(pusherDir, { recursive: true });

  const canonicalBare = realpathSync(bareDir);
  execFileSync(
    "git",
    ["init", "--quiet", "--bare", `--initial-branch=${trunkBranch}`],
    { cwd: canonicalBare, env: gitTestEnv(canonicalBare) },
  );

  const remoteUrl = `https://github.com/${repoSlug}.git`;
  const insteadOfEnv = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${canonicalBare}.insteadOf`,
    GIT_CONFIG_VALUE_0: remoteUrl,
  };

  const canonicalCheckout = realpathSync(checkoutDir);
  execFileSync("git", ["init", "--quiet", `--initial-branch=${trunkBranch}`], {
    cwd: canonicalCheckout,
    env: gitTestEnv(canonicalCheckout),
  });
  execFileSync("git", ["remote", "add", "origin", remoteUrl], {
    cwd: canonicalCheckout,
    env: gitTestEnv(canonicalCheckout),
  });
  writeFileSync(join(canonicalCheckout, "README.md"), `# ${name}\n`);
  execFileSync("git", ["add", "README.md"], {
    cwd: canonicalCheckout,
    env: gitTestEnv(canonicalCheckout),
  });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", "seed"], {
    cwd: canonicalCheckout,
    env: gitTestEnv(canonicalCheckout),
  });
  execFileSync("git", ["push", "-q", "-u", "origin", trunkBranch], {
    cwd: canonicalCheckout,
    env: gitTestEnv(canonicalCheckout, insteadOfEnv),
  });

  const canonicalPusher = realpathSync(pusherDir);
  execFileSync(
    "git",
    ["clone", "-q", "--branch", trunkBranch, canonicalBare, canonicalPusher],
    { cwd: baseDir, env: gitTestEnv(baseDir) },
  );

  const pushSpec = (
    featureId: string,
    phaseTitle: string,
    sp: number,
  ): void => {
    const featureDir = join(canonicalPusher, "specs", featureId);
    mkdirSync(featureDir, { recursive: true });
    writeFileSync(join(featureDir, "spec.md"), `# Spec ${featureId}\n`);
    writeFileSync(
      join(featureDir, "plan.md"),
      `# Plan ${featureId}\n\n### Phase 1: ${phaseTitle} (${sp} SP)\n`,
    );
    execFileSync("git", ["add", "specs"], {
      cwd: canonicalPusher,
      env: gitTestEnv(canonicalPusher),
    });
    execFileSync(
      "git",
      ["-c", "commit.gpgsign=false", "commit", "-qm", `add ${featureId}`],
      { cwd: canonicalPusher, env: gitTestEnv(canonicalPusher) },
    );
    execFileSync("git", ["push", "-q", "origin", trunkBranch], {
      cwd: canonicalPusher,
      env: gitTestEnv(canonicalPusher),
    });
  };

  return {
    bareDir: canonicalBare,
    checkoutRoot: canonicalCheckout,
    projectId: resolveProjectId(canonicalCheckout),
    remoteUrl,
    insteadOfEnv,
    pushSpec,
  };
}

describe("FR-001 / US-001 / TR-001 / TR-011: GitHub trunk push webhook auto-sync", () => {
  it("FR-001: syncs PlanStore on enrolled trunk push", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-push-sync-"));
    tempDirs.push(tmp);
    const alpha = setupRepoWithBareRemote(tmp, "alpha", "org/alpha", "develop");
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      projectId: alpha.projectId,
      slug: "alpha",
      name: "Alpha",
      repoSlug: "org/alpha",
      trunkBranch: "develop",
      localRoot: alpha.checkoutRoot,
      mirrorPath: null,
      runnerPolicy: { allowedKinds: ["local", "hosted"] },
      slack: null,
      legacyProjectIds: [],
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    });

    // Push a new feature commitment to the remote trunk
    alpha.pushSpec("056-pushed-feature", "Webhook Sync Phase", 3);
    expect(new PlanStore(alpha.projectId, db).isEmpty()).toBe(true);

    const tracked: Promise<unknown>[] = [];
    const server = fastify();
    try {
      await githubWebhookPlugin(server, {
        config: { server: { githubWebhookSecret: SECRET } } as GwrkConfig,
        projectRoot: alpha.checkoutRoot,
        registry,
        ledger: { db, projectId: alpha.projectId },
        gitEnv: () => gitTestEnv(alpha.checkoutRoot, alpha.insteadOfEnv),
        trackWork: (p) => tracked.push(p),
      });

      const raw = Buffer.from(
        JSON.stringify({
          ref: "refs/heads/develop",
          deleted: false,
          repository: { full_name: "org/alpha" },
        }),
      );
      const res = await server.inject({
        method: "POST",
        url: "/webhook/github",
        headers: {
          "content-type": "application/json",
          "x-github-event": "push",
          "x-github-delivery": "push-del-1",
          "x-hub-signature-256": sign(raw),
        },
        payload: raw,
      });

      await Promise.allSettled(tracked);
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toMatchObject({
        status: "accepted",
        projectId: alpha.projectId,
        event: "push",
        branch: "develop",
      });
      expect(body.sync.added).toContain("056-pushed-feature");
      expect(body.sync.phasesInserted).toBe(1);

      const store = new PlanStore(alpha.projectId, db);
      expect(store.isEmpty()).toBe(false);
      expect(store.getPlanStatus().features.map((f) => f.id)).toEqual([
        "056-pushed-feature",
      ]);
    } finally {
      await server.close();
      db.close();
    }
  });

  it("FR-001: ignores non-trunk or unverified push without writes", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-push-ignore-"));
    tempDirs.push(tmp);
    const alpha = setupRepoWithBareRemote(tmp, "alpha", "org/alpha", "develop");
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      projectId: alpha.projectId,
      slug: "alpha",
      name: "Alpha",
      repoSlug: "org/alpha",
      trunkBranch: "develop",
      localRoot: alpha.checkoutRoot,
      mirrorPath: null,
      runnerPolicy: { allowedKinds: ["local", "hosted"] },
      slack: null,
      legacyProjectIds: [],
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    });
    const unverifiedDir = join(tmp, "unverified-checkout");
    mkdirSync(unverifiedDir, { recursive: true });
    const canonicalUnverified = realpathSync(unverifiedDir);
    execFileSync("git", ["init", "--quiet", "--initial-branch=main"], {
      cwd: canonicalUnverified,
      env: gitTestEnv(canonicalUnverified),
    });
    execFileSync(
      "git",
      ["remote", "add", "origin", "https://github.com/org/unverified.git"],
      { cwd: canonicalUnverified, env: gitTestEnv(canonicalUnverified) },
    );
    const unverifiedProjectId = resolveProjectId(canonicalUnverified);
    registry.enrollProject({
      projectId: unverifiedProjectId,
      slug: "unverified",
      name: "Unverified",
      repoSlug: "org/unverified",
      trunkBranch: "main",
      localRoot: canonicalUnverified,
      mirrorPath: null,
      runnerPolicy: { allowedKinds: ["local", "hosted"] },
      slack: null,
      legacyProjectIds: [],
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    });
    rmSync(canonicalUnverified, { recursive: true, force: true });

    const server = fastify();
    try {
      await githubWebhookPlugin(server, {
        config: { server: { githubWebhookSecret: SECRET } } as GwrkConfig,
        projectRoot: alpha.checkoutRoot,
        registry,
        ledger: { db, projectId: alpha.projectId },
        gitEnv: () => gitTestEnv(alpha.checkoutRoot, alpha.insteadOfEnv),
      });

      const cases = [
        {
          payload: {
            ref: "refs/heads/feat/not-trunk",
            deleted: false,
            repository: { full_name: "org/alpha" },
          },
          reason: "not_trunk_target",
        },
        {
          payload: {
            ref: "refs/heads/develop",
            deleted: true,
            repository: { full_name: "org/alpha" },
          },
          reason: "branch_deleted",
        },
        {
          payload: {
            ref: "refs/heads/main",
            deleted: false,
            repository: { full_name: "org/unenrolled" },
          },
          reason: "unenrolled_repository",
        },
        {
          payload: {
            ref: "refs/heads/main",
            deleted: false,
            repository: { full_name: "org/unverified" },
          },
          reason: "unverified_checkout",
        },
        {
          payload: {
            ref: "refs/heads/develop",
            deleted: false,
            repository: { full_name: "org/alpha" },
          },
          reason: "no_specs_directory",
        },
      ];

      for (const testCase of cases) {
        const raw = Buffer.from(JSON.stringify(testCase.payload));
        const res = await server.inject({
          method: "POST",
          url: "/webhook/github",
          headers: {
            "content-type": "application/json",
            "x-github-event": "push",
            "x-hub-signature-256": sign(raw),
          },
          payload: raw,
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({
          status: "ignored",
          reason: testCase.reason,
        });
      }

      expect(new PlanStore(alpha.projectId, db).isEmpty()).toBe(true);
      expect(new PlanStore(unverifiedProjectId, db).isEmpty()).toBe(true);
    } finally {
      await server.close();
      db.close();
    }
  });

  it("FR-001: rejects unsigned or invalid HMAC push", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-push-auth-"));
    tempDirs.push(tmp);
    const alpha = setupRepoWithBareRemote(tmp, "alpha", "org/alpha", "develop");
    alpha.pushSpec("056-blocked", "Blocked", 1);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      projectId: alpha.projectId,
      slug: "alpha",
      name: "Alpha",
      repoSlug: "org/alpha",
      trunkBranch: "develop",
      localRoot: alpha.checkoutRoot,
      mirrorPath: null,
      runnerPolicy: { allowedKinds: ["local", "hosted"] },
      slack: null,
      legacyProjectIds: [],
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    });

    const server = fastify();
    try {
      await githubWebhookPlugin(server, {
        config: { server: { githubWebhookSecret: SECRET } } as GwrkConfig,
        projectRoot: alpha.checkoutRoot,
        registry,
        ledger: { db, projectId: alpha.projectId },
        gitEnv: () => gitTestEnv(alpha.checkoutRoot, alpha.insteadOfEnv),
      });

      const raw = Buffer.from(
        JSON.stringify({
          ref: "refs/heads/develop",
          deleted: false,
          repository: { full_name: "org/alpha" },
        }),
      );

      const missingEvent = await server.inject({
        method: "POST",
        url: "/webhook/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": sign(raw),
        },
        payload: raw,
      });
      expect(missingEvent.statusCode).toBe(400);

      const badSig = await server.inject({
        method: "POST",
        url: "/webhook/github",
        headers: {
          "content-type": "application/json",
          "x-github-event": "push",
          "x-hub-signature-256": "sha256=deadbeef",
        },
        payload: raw,
      });
      expect(badSig.statusCode).toBe(401);
      expect(new PlanStore(alpha.projectId, db).isEmpty()).toBe(true);
    } finally {
      await server.close();
      db.close();
    }
  });

  it("FR-001 / TC-007: issues webhook never creates PlanStore Commitments", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-push-issues-"));
    tempDirs.push(tmp);
    const alpha = setupRepoWithBareRemote(tmp, "alpha", "org/alpha", "develop");
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      projectId: alpha.projectId,
      slug: "alpha",
      name: "Alpha",
      repoSlug: "org/alpha",
      trunkBranch: "develop",
      localRoot: alpha.checkoutRoot,
      mirrorPath: null,
      runnerPolicy: { allowedKinds: ["local", "hosted"] },
      slack: null,
      legacyProjectIds: [],
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    });

    const server = fastify();
    try {
      await githubWebhookPlugin(server, {
        config: { server: { githubWebhookSecret: SECRET } } as GwrkConfig,
        projectRoot: alpha.checkoutRoot,
        registry,
        ledger: { db, projectId: alpha.projectId },
      });

      const raw = Buffer.from(
        JSON.stringify({
          action: "opened",
          repository: { full_name: "org/alpha" },
          issue: {
            number: 9,
            title: "Track 056-issue-ticket",
            body: "External ticket",
            state: "open",
            html_url: "https://github.com/org/alpha/issues/9",
            created_at: "2026-12-29T00:00:00Z",
            closed_at: null,
            labels: [],
            user: { login: "operator" },
          },
        }),
      );
      const res = await server.inject({
        method: "POST",
        url: "/webhook/github",
        headers: {
          "content-type": "application/json",
          "x-github-event": "issues",
          "x-hub-signature-256": sign(raw),
        },
        payload: raw,
      });
      expect(res.statusCode).toBe(200);
      expect(new PlanStore(alpha.projectId, db).isEmpty()).toBe(true);
    } finally {
      await server.close();
      db.close();
    }
  });

  it("FR-013: isolates PlanStore data across projects", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-push-iso-"));
    tempDirs.push(tmp);
    const alpha = setupRepoWithBareRemote(tmp, "alpha", "org/alpha", "develop");
    const beta = setupRepoWithBareRemote(tmp, "beta", "org/beta", "main");
    alpha.pushSpec("001-shared", "Alpha Shared Phase", 2);
    beta.pushSpec("001-shared", "Beta Shared Phase", 7);

    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      projectId: alpha.projectId,
      slug: "alpha",
      name: "Alpha",
      repoSlug: "org/alpha",
      trunkBranch: "develop",
      localRoot: alpha.checkoutRoot,
      mirrorPath: null,
      runnerPolicy: { allowedKinds: ["local", "hosted"] },
      slack: null,
      legacyProjectIds: [],
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    });
    registry.enrollProject({
      projectId: beta.projectId,
      slug: "beta",
      name: "Beta",
      repoSlug: "org/beta",
      trunkBranch: "main",
      localRoot: beta.checkoutRoot,
      mirrorPath: null,
      runnerPolicy: { allowedKinds: ["local", "hosted"] },
      slack: null,
      legacyProjectIds: [],
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    });

    const server = fastify();
    try {
      await githubWebhookPlugin(server, {
        config: { server: { githubWebhookSecret: SECRET } } as GwrkConfig,
        projectRoot: alpha.checkoutRoot,
        registry,
        ledger: { db, projectId: alpha.projectId },
        gitEnv: () =>
          gitTestEnv(alpha.checkoutRoot, {
            GIT_CONFIG_COUNT: "2",
            GIT_CONFIG_KEY_0: `url.${alpha.bareDir}.insteadOf`,
            GIT_CONFIG_VALUE_0: alpha.remoteUrl,
            GIT_CONFIG_KEY_1: `url.${beta.bareDir}.insteadOf`,
            GIT_CONFIG_VALUE_1: beta.remoteUrl,
          }),
      });

      const alphaRaw = Buffer.from(
        JSON.stringify({
          ref: "refs/heads/develop",
          deleted: false,
          repository: { full_name: "org/alpha" },
        }),
      );
      const alphaRes = await server.inject({
        method: "POST",
        url: "/webhook/github",
        headers: {
          "content-type": "application/json",
          "x-github-event": "push",
          "x-hub-signature-256": sign(alphaRaw),
        },
        payload: alphaRaw,
      });
      expect(alphaRes.statusCode).toBe(200);
      expect(alphaRes.json().projectId).toBe(alpha.projectId);

      // Project A populated, Project B still untouched
      const storeA = new PlanStore(alpha.projectId, db);
      const storeB = new PlanStore(beta.projectId, db);
      expect(storeA.getPlanStatus().features[0]?.phases[0]?.name).toBe(
        "Alpha Shared Phase",
      );
      expect(storeB.isEmpty()).toBe(true);
    } finally {
      await server.close();
      db.close();
    }
  });
});
