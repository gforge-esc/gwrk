/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { architectureViolations } from "../tests/helpers/architecture-boundary.js";

describe("FR-013 / US-008 / TR-012 / TC-004: Hexagonal boundaries for Feature 056", () => {
  it("keeps src/domain/slack-status.ts pure and exported from src/domain/index.ts", async () => {
    const statusPath = path.resolve("src/domain/slack-status.ts");
    expect(
      fs.existsSync(statusPath),
      "src/domain/slack-status.ts must exist",
    ).toBe(true);
    const source = fs.readFileSync(statusPath, "utf-8");

    expect(architectureViolations("domain/slack-status.ts", source)).toEqual(
      [],
    );
    expect(
      architectureViolations(
        "domain/slack-status.ts",
        `${source}\nDate.now();`,
      ),
    ).toContain("domain/slack-status.ts -> ambient:Date.now");
    expect(
      architectureViolations(
        "domain/slack-status.ts",
        `${source}\nimport fs from "node:fs";`,
      ),
    ).toContain("domain/slack-status.ts -> package:node:fs");
    expect(
      architectureViolations(
        "domain/slack-status.ts",
        `${source}\nimport type { KnownBlock } from "@slack/types";`,
      ),
    ).toContain("domain/slack-status.ts -> package:@slack/types");
    expect(
      architectureViolations(
        "domain/slack-status.ts",
        `${source}\nimport Database from "better-sqlite3";`,
      ),
    ).toContain("domain/slack-status.ts -> package:better-sqlite3");

    const domain = await import("./domain/index.js");
    expect(Object.keys(domain)).toEqual(
      expect.arrayContaining([
        "SLACK_MRKDWN_HARD_LIMIT",
        "SLACK_MRKDWN_TARGET_LIMIT",
        "SlackPlanSubcommandSchema",
        "PlanLifecycleCountsSchema",
        "PlanPhaseSummarySchema",
        "PlanStatusInversionSchema",
        "PlanStatusSummarySchema",
        "HarvestCursorSummarySchema",
        "PlanSyncCountsSchema",
        "clampMrkdwnLines",
        "formatSlackStatusBlocks",
        "formatSlackPlanStatusBlocks",
        "formatSlackPlanNextBlocks",
        "formatSlackPlanWavesBlocks",
        "formatSlackPlanCriticalBlocks",
        "formatSlackPlanVerifyBlocks",
        "formatSlackPlanSyncBlocks",
      ]),
    );
  });

  it("declares optional HarvestExecutionPort.syncPlanFromTrunk with type-only inward port imports", () => {
    const portFile = "ports/operations-port.ts";
    const absPortPath = path.resolve("src", portFile);
    const source = fs.readFileSync(absPortPath, "utf-8");
    expect(architectureViolations(portFile, source)).toEqual([]);

    const program = ts.createProgram([absPortPath], {
      noEmit: true,
      skipLibCheck: true,
      strictNullChecks: true,
    });
    const checker = program.getTypeChecker();
    const ast = program.getSourceFile(absPortPath);
    expect(ast).toBeDefined();
    if (!ast) throw new Error("Missing operations-port.ts AST");

    const decl = ast.statements.find(
      (node) =>
        ts.isInterfaceDeclaration(node) &&
        node.name.text === "HarvestExecutionPort",
    );
    expect(decl).toBeDefined();
    if (!decl || !ts.isInterfaceDeclaration(decl)) {
      throw new Error("Missing HarvestExecutionPort");
    }

    const memberNames = checker
      .getTypeAtLocation(decl)
      .getProperties()
      .map((s) => s.name);
    expect(memberNames).toContain("syncPlanFromTrunk");

    const syncProp = checker
      .getTypeAtLocation(decl)
      .getProperty("syncPlanFromTrunk");
    expect(syncProp).toBeDefined();
    expect(Boolean(syncProp && (syncProp.flags & ts.SymbolFlags.Optional))).toBe(
      true,
    );
  });

  it("keeps src/application/harvest/index.ts free of engine, db, and filesystem imports", () => {
    const harvestPath = path.resolve("src/application/harvest/index.ts");
    const source = fs.readFileSync(harvestPath, "utf-8");
    expect(
      architectureViolations("application/harvest/index.ts", source),
    ).toEqual([]);
  });
});
