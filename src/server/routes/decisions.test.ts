/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { repositoryGitEnv } from "../../adapters/git/process-env.js";
import { resolveProjectId } from "../../adapters/git/project-id.js";
import { createSqliteProjectRegistryAdapter } from "../../adapters/sqlite/index.js";
import { openDatabase } from "../../db/index.js";
import { DecisionsResponseSchema } from "../../domain/plan-api.js";
import { writeIndex } from "../../engine/adr-index.js";
import { parseCorpus } from "../../engine/adr-parser.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function initGitRepo(dir: string, repoSlug: string): string {
  mkdirSync(dir, { recursive: true });
  const root = realpathSync(dir);
  const env = {
    ...repositoryGitEnv(root),
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  execFileSync("git", ["init", "--quiet", "--initial-branch=main"], {
    cwd: root,
    env,
  });
  execFileSync(
    "git",
    ["remote", "add", "origin", `https://github.com/${repoSlug}.git`],
    { cwd: root, env },
  );
  return root;
}

async function writeAdrFixture(repoRoot: string): Promise<string> {
  const adrDir = join(repoRoot, "docs", "decisions");
  mkdirSync(adrDir, { recursive: true });
  writeFileSync(
    join(adrDir, "ADR-001-gates.md"),
    [
      "# ADR-001: Task Gates",
      "",
      "> **Status:** Decided",
      "> **Date:** 2026-10-01",
      "> **Decision:** Every task requires an executable gate.",
      "> **Constraint:** Every task MUST carry an executable gate script.",
      "> **Depends on:**",
      "> **Supersedes:**",
      "> **Author:** Owner · **Decision Scope:** core gates",
      "",
      "## Context",
      "Gates enforce verification.",
    ].join("\n"),
  );
  writeFileSync(
    join(adrDir, "ADR-002-storage.md"),
    [
      "# ADR-002: Storage Amendment",
      "",
      "> **Status:** Decided",
      "> **Date:** 2026-10-15",
      "> **Decision:** Store task state in tasks.json.",
      "> **Constraint:** Task state MUST be read from tasks.json.",
      "> **Depends on:** ADR-001",
      "> **Supersedes:** ADR-001 (storage only)",
      "> **Author:** Owner · **Decision Scope:** task storage",
      "",
      "## Context",
      "Supersedes storage part of ADR-001.",
    ].join("\n"),
  );
  writeFileSync(
    join(adrDir, "ADR-003-target.md"),
    [
      "# ADR-003: Target Architecture",
      "",
      "> **Status:** Proposed",
      "> **Date:** 2026-11-11",
      "> **Decision:** Adopt hexagonal target.",
      "> **Constraint:** Future code MUST isolate domain logic.",
      "> **Depends on:**",
      "> **Supersedes:**",
      "> **Author:** Owner · **Decision Scope:** architecture target",
      "",
      "## Context",
      "Proposed target awaiting ratification.",
    ].join("\n"),
  );

  const corpus = await parseCorpus(adrDir);
  return writeIndex(repoRoot, corpus);
}

describe("FR-006 / US-005 / TR-006: GET /api/decisions route", () => {
  it("FR-006: returns filtered ADR rows and citation summary", async () => {
    const decisionsModule = "./decisions.js";
    const { decisionsRoutes } = await import(decisionsModule);
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-decisions-route-"));
    tempDirs.push(tmp);
    const alphaRoot = initGitRepo(join(tmp, "alpha"), "org/alpha");
    const indexPath = await writeAdrFixture(alphaRoot);
    const indexBefore = readFileSync(indexPath, "utf-8");
    const alphaId = resolveProjectId(alphaRoot);

    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      projectId: alphaId,
      slug: "alpha",
      name: "Alpha",
      repoSlug: "org/alpha",
      trunkBranch: "main",
      localRoot: alphaRoot,
      mirrorPath: null,
      runnerPolicy: { allowedKinds: ["local", "hosted"] },
      slack: null,
      legacyProjectIds: [],
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    });
    registry.setRoleBinding({
      projectId: alphaId,
      principalType: "google_sub",
      principalId: "iss:viewer",
      role: "viewer",
    });

    const server = fastify();
    try {
      await decisionsRoutes(server, {
        registry,
        transport: "hosted",
        resolvePrincipal: () => ({
          principalType: "google_sub",
          principalId: "iss:viewer",
        }),
      });

      const allRes = await server.inject({
        method: "GET",
        url: "/api/decisions?project=alpha&status=all",
      });
      expect(allRes.statusCode).toBe(200);
      const all = DecisionsResponseSchema.parse(allRes.json());
      expect(all.rows.map((r) => r.id)).toEqual([
        "ADR-001",
        "ADR-002",
        "ADR-003",
      ]);
      expect(all.indexCheck.ok).toBe(true);
      expect(all.hash).toBeTruthy();

      const proposedRes = await server.inject({
        method: "GET",
        url: "/api/decisions?project=alpha&status=Proposed",
      });
      expect(proposedRes.statusCode).toBe(200);
      const proposed = DecisionsResponseSchema.parse(proposedRes.json());
      expect(proposed.rows.map((r) => r.id)).toEqual(["ADR-003"]);

      // Partially superseded Decided ADR-001 still matches status=Decided
      const decidedRes = await server.inject({
        method: "GET",
        url: "/api/decisions?project=alpha&status=Decided",
      });
      expect(decidedRes.statusCode).toBe(200);
      const decided = DecisionsResponseSchema.parse(decidedRes.json());
      expect(decided.rows.map((r) => r.id)).toEqual(["ADR-001", "ADR-002"]);
      expect(decided.rows[0].status).toContain("Decided");

      // Read-only invariant (AX-004)
      expect(readFileSync(indexPath, "utf-8")).toBe(indexBefore);

      const badStatus = await server.inject({
        method: "GET",
        url: "/api/decisions?project=alpha&status=Invalid",
      });
      expect(badStatus.statusCode).toBe(400);

      // Dangling ADR citation surfaces in citationSummary without mutating disk
      mkdirSync(join(alphaRoot, "src"), { recursive: true });
      const missingAdrId = ["ADR", "999"].join("-");
      writeFileSync(
        join(alphaRoot, "src", "example.ts"),
        `// cites ${missingAdrId} which does not exist\nexport const ok = true;\n`,
      );
      const citeRes = await server.inject({
        method: "GET",
        url: "/api/decisions?project=alpha",
      });
      expect(citeRes.statusCode).toBe(200);
      const cited = DecisionsResponseSchema.parse(citeRes.json());
      expect(cited.citationSummary.ok).toBe(false);
      expect(cited.citationSummary.findingCount).toBe(1);
      expect(cited.citationSummary.findings[0].assertion).toBe(1);
      expect(readFileSync(indexPath, "utf-8")).toBe(indexBefore);
    } finally {
      await server.close();
      db.close();
    }
  });

  it("FR-006: enforces RBAC and degrades cleanly when decisions are absent", async () => {
    const decisionsModule = "./decisions.js";
    const { decisionsRoutes } = await import(decisionsModule);
    const tmp = mkdtempSync(join(tmpdir(), "gwrk-decisions-empty-"));
    tempDirs.push(tmp);
    const alphaRoot = initGitRepo(join(tmp, "alpha"), "org/alpha");
    const alphaId = resolveProjectId(alphaRoot);

    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    const registry = createSqliteProjectRegistryAdapter({ db });
    registry.enrollProject({
      projectId: alphaId,
      slug: "alpha",
      name: "Alpha",
      repoSlug: "org/alpha",
      trunkBranch: "main",
      localRoot: alphaRoot,
      mirrorPath: null,
      runnerPolicy: { allowedKinds: ["local", "hosted"] },
      slack: null,
      legacyProjectIds: [],
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    });
    registry.setRoleBinding({
      projectId: alphaId,
      principalType: "google_sub",
      principalId: "iss:viewer",
      role: "viewer",
    });

    const server = fastify();
    try {
      await decisionsRoutes(server, {
        registry,
        transport: "hosted",
        resolvePrincipal: (req) => {
          const sub = req.headers["x-test-sub"];
          return typeof sub === "string"
            ? { principalType: "google_sub", principalId: sub }
            : undefined;
        },
      });

      const unauth = await server.inject({
        method: "GET",
        url: "/api/decisions?project=alpha",
      });
      expect(unauth.statusCode).toBe(401);

      const forbidden = await server.inject({
        method: "GET",
        url: "/api/decisions?project=alpha",
        headers: { "x-test-sub": "iss:outsider" },
      });
      expect(forbidden.statusCode).toBe(403);

      const emptyRes = await server.inject({
        method: "GET",
        url: "/api/decisions?project=alpha",
        headers: { "x-test-sub": "iss:viewer" },
      });
      expect(emptyRes.statusCode).toBe(200);
      expect(DecisionsResponseSchema.parse(emptyRes.json())).toEqual({
        projectId: alphaId,
        rows: [],
        hash: null,
        indexCheck: { ok: true, divergent: [], message: null },
        citationSummary: { ok: true, findingCount: 0, findings: [] },
      });
    } finally {
      await server.close();
      db.close();
    }
  });
});
