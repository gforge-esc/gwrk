/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "./index.js";
import { recordRun } from "./runs.js";

interface OpenPrSummary {
  feature_id: string;
  phase_id: string | null;
  pr_number: number;
  pr_url: string | null;
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skip("FR-005 / FR-007 / FR-013: Project-scoped listOpenPrs query", () => {
  it("deduplicates by feature/phase, excludes merged or closed latest runs, and isolates projects", async () => {
    const runsMod = (await import("./runs.js")) as unknown as {
      listOpenPrs?: (
        projectId: string,
        db?: Database.Database,
      ) => OpenPrSummary[];
    };
    expect(typeof runsMod.listOpenPrs).toBe("function");

    const tmp = mkdtempSync(join(tmpdir(), "gwrk-open-prs-"));
    tempDirs.push(tmp);
    const db = openDatabase({ dbPath: join(tmp, "gwrk.db") });
    try {
      // Older open PR superseded by newer open PR for same feature/phase
      recordRun(
        {
          feature_id: "056-open",
          phase_id: "phase-01",
          project_id: "proj-alpha",
          command: "ship",
          status: "open",
          pr_number: 10,
          pr_url: "https://github.com/org/alpha/pull/10",
        },
        db,
      );
      recordRun(
        {
          feature_id: "056-open",
          phase_id: "phase-01",
          project_id: "proj-alpha",
          command: "ship",
          status: "open",
          pr_number: 11,
          pr_url: "https://github.com/org/alpha/pull/11",
        },
        db,
      );

      // Earlier open PR followed by merged run for same feature/phase -> excluded
      recordRun(
        {
          feature_id: "055-merged",
          phase_id: "phase-01",
          project_id: "proj-alpha",
          command: "ship",
          status: "open",
          pr_number: 20,
          pr_url: "https://github.com/org/alpha/pull/20",
        },
        db,
      );
      recordRun(
        {
          feature_id: "055-merged",
          phase_id: "phase-01",
          project_id: "proj-alpha",
          command: "ship",
          status: "merged",
          pr_number: 20,
          pr_url: "https://github.com/org/alpha/pull/20",
        },
        db,
      );

      // Closed PR -> excluded
      recordRun(
        {
          feature_id: "054-closed",
          phase_id: "phase-01",
          project_id: "proj-alpha",
          command: "ship",
          status: "closed",
          pr_number: 30,
          pr_url: "https://github.com/org/alpha/pull/30",
        },
        db,
      );

      // Project Beta open PR with same feature/phase -> must not leak into Alpha
      recordRun(
        {
          feature_id: "056-open",
          phase_id: "phase-01",
          project_id: "proj-beta",
          command: "ship",
          status: "open",
          pr_number: 99,
          pr_url: "https://github.com/org/beta/pull/99",
        },
        db,
      );

      const alphaPrs = runsMod.listOpenPrs!("proj-alpha", db);
      expect(alphaPrs).toEqual([
        {
          feature_id: "056-open",
          phase_id: "phase-01",
          pr_number: 11,
          pr_url: "https://github.com/org/alpha/pull/11",
        },
      ]);

      const betaPrs = runsMod.listOpenPrs!("proj-beta", db);
      expect(betaPrs).toEqual([
        {
          feature_id: "056-open",
          phase_id: "phase-01",
          pr_number: 99,
          pr_url: "https://github.com/org/beta/pull/99",
        },
      ]);
    } finally {
      db.close();
    }
  });
});
