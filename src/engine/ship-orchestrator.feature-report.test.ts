/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ShipOrchestrator } from "./ship-orchestrator.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("ShipOrchestrator feature implementation report (054 TR-003)", () => {
  it("renders all five sections, preserves gwrk:pr marker, and writes feature-report.json", () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gwrk-054-report-"));
    tempDirs.push(cwd);

    const indexDir = path.join(cwd, ".gwrk", "decisions");
    fs.mkdirSync(indexDir, { recursive: true });
    fs.writeFileSync(
      path.join(indexDir, "index.md"),
      [
        "# Architecture Decision Index",
        "| ADR | Scope | Status | Constraint |",
        "|---|---|---|---|",
        "| ADR-011 | core | Decided | Domain MUST depend inward. |",
      ].join("\n"),
    );

    const orch = new ShipOrchestrator({
      cwd,
      featureId: "054-feature-implementation-report",
      phaseId: "phase-01",
      backend: "claude",
      maxIterations: 1,
      ciTimeout: 5,
    });

    const intern = orch as unknown as {
      buildPrBody: (
        title: string,
        carried: Array<{ id: string; gate?: string; review?: string }>,
        taskState: {
          phases: Array<{
            id: string;
            title?: string;
            tasks: Array<{ id: string; title: string; status: string }>;
          }>;
        },
        prNumber?: number,
      ) => string;
    };

    const body = intern.buildPrBody(
      "feat(054): Phase 1",
      [{ id: "phase-01", gate: "PASS", review: "GO" }],
      {
        phases: [
          {
            id: "phase-01",
            title: "Report builder",
            tasks: [
              { id: "T001", title: "Build pure report", status: "completed" },
            ],
          },
        ],
      },
      320,
    );

    expect(body).toContain("## Bottom line");
    expect(body).toContain("## Notable findings");
    expect(body).toContain("## Architectural decisions");
    expect(body).toContain("## Execution ledger");
    expect(body).toContain("## Deep links");
    expect(body).toContain("<!-- gwrk:pr ");
    expect(body).toContain("`ADR-011`");

    const reportPath = path.join(
      cwd,
      "specs",
      "054-feature-implementation-report",
      ".gwrk",
      "runs",
      "feature-report.json",
    );
    expect(fs.existsSync(reportPath)).toBe(true);
    const saved = JSON.parse(fs.readFileSync(reportPath, "utf-8"));
    expect(saved.schemaVersion).toBe(1);
    expect(saved.featureId).toBe("054-feature-implementation-report");
    expect(saved.adrStatus.maintained.map((a: { id: string }) => a.id)).toEqual(
      ["ADR-011"],
    );
  });
});
