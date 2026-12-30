/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * @phase 2
 */

import { describe, expect, it } from "vitest";
import { z } from "zod";

type GapMatrixTestType =
  | "unit"
  | "functional"
  | "integration"
  | "e2e"
  | "structural";

interface GapMatrixRow {
  ac: string;
  criterion: string;
  testType: GapMatrixTestType;
  testFile: string | null;
  testExists: boolean;
  gate: string | null;
  phase: string | null;
}

interface GapMatrixTaskRef {
  id: string;
  phaseId: string;
  title: string;
  description?: string;
}

interface GapMatrixPhaseRef {
  id: string;
  tasks: readonly GapMatrixTaskRef[];
  doneWhen?: readonly string[];
  testTargets?: readonly string[];
}

interface GapMatrixDomainModule {
  normalizePhaseId: (raw: string | null | undefined) => string | null;
  normalizeTestType: (raw: string) => GapMatrixTestType;
  parseGapMatrixMarkdown: (content: string) => GapMatrixRow[];
  extractRequirementIds: (text: string) => string[];
  resolveGapMatrixRowTask: (
    row: GapMatrixRow,
    phases: readonly GapMatrixPhaseRef[],
  ) => string | null;
  collectPhaseTestTargets: (
    rows: readonly GapMatrixRow[],
    phases: readonly GapMatrixPhaseRef[],
  ) => Map<string, string[]>;
}

const GapMatrixRowSchema = z.object({
  ac: z.string(),
  criterion: z.string(),
  testType: z.enum(["unit", "functional", "integration", "e2e", "structural"]),
  testFile: z.string().nullable(),
  testExists: z.boolean(),
  gate: z.string().nullable(),
  phase: z
    .string()
    .regex(/^phase-\d{2}$/)
    .nullable(),
});

async function loadGapMatrixModule(): Promise<GapMatrixDomainModule> {
  const mod = (await import(
    "./gap-matrix.js"
  )) as unknown as Partial<GapMatrixDomainModule>;
  expect(typeof mod.normalizePhaseId).toBe("function");
  expect(typeof mod.normalizeTestType).toBe("function");
  expect(typeof mod.parseGapMatrixMarkdown).toBe("function");
  expect(typeof mod.extractRequirementIds).toBe("function");
  expect(typeof mod.resolveGapMatrixRowTask).toBe("function");
  expect(typeof mod.collectPhaseTestTargets).toBe("function");
  return mod as GapMatrixDomainModule;
}

describe.skip("FR-006: pure gap-matrix parsing, phase normalization, and task resolution (TR-006)", () => {
  it("TR-006 / US-004: normalizes Phase cell variants to canonical phase-NN and returns null for empty or invalid values", async () => {
    const { normalizePhaseId } = await loadGapMatrixModule();

    expect(normalizePhaseId("phase-01")).toBe("phase-01");
    expect(normalizePhaseId("phase-1")).toBe("phase-01");
    expect(normalizePhaseId("Phase 1")).toBe("phase-01");
    expect(normalizePhaseId("1")).toBe("phase-01");
    expect(normalizePhaseId("phase-02")).toBe("phase-02");
    expect(normalizePhaseId("Phase 02")).toBe("phase-02");
    expect(normalizePhaseId("2")).toBe("phase-02");
    expect(normalizePhaseId("12")).toBe("phase-12");

    expect(normalizePhaseId("")).toBeNull();
    expect(normalizePhaseId("-")).toBeNull();
    expect(normalizePhaseId("—")).toBeNull();
    expect(normalizePhaseId(null)).toBeNull();
    expect(normalizePhaseId(undefined)).toBeNull();
    expect(normalizePhaseId("0")).toBeNull();
    expect(normalizePhaseId("phase-0")).toBeNull();
    expect(normalizePhaseId("-1")).toBeNull();
    expect(normalizePhaseId("next-sprint")).toBeNull();
    expect(normalizePhaseId("2, 3")).toBeNull();
  });

  it("TR-006 / US-004: normalizes canonical, compound, decorated, and non-behavioral Test Type cells", async () => {
    const { normalizeTestType } = await loadGapMatrixModule();

    expect(normalizeTestType("unit")).toBe("unit");
    expect(normalizeTestType("functional")).toBe("functional");
    expect(normalizeTestType("integration")).toBe("integration");
    expect(normalizeTestType("e2e")).toBe("e2e");
    expect(normalizeTestType("structural")).toBe("structural");
    expect(normalizeTestType("unit + gate")).toBe("unit");
    expect(normalizeTestType("gate + integration")).toBe("integration");
    expect(normalizeTestType("`[e2e]`")).toBe("e2e");
    expect(normalizeTestType("gate")).toBe("structural");
    expect(normalizeTestType("")).toBe("structural");
  });

  it("TR-006 / US-004: parses gap-matrix markdown with case-insensitive Phase column and validates row shapes", async () => {
    const { parseGapMatrixMarkdown } = await loadGapMatrixModule();

    const markdown = [
      "# Gap Matrix",
      "",
      "| AC | Acceptance Criterion | phase | Test Type | Test File | Test Exists | Gate |",
      "|---|---|---|---|---|---|---|",
      "| FR-006 | Resolve by phase and ID | Phase 2 | unit | src/domain/gap-matrix.test.ts | yes |  |",
      "| FR-007 | Sync testTargets | 2 | integration | src/engine/define-orchestrator.test.ts | ✅ | T007 |",
      "| TR-012 | Architecture check | — | structural | — | ❌ | — |",
      "| AC | Acceptance Criterion | phase | Test Type | Test File | Test Exists | Gate |",
      "| US-004 | Repeated header survives | phase-1 | functional | tests/portal/test_portal.py | true |  |",
      "",
      "| Foreign | Table |",
      "|---|---|",
      "| ignore | me |",
    ].join("\n");

    const rows = GapMatrixRowSchema.array().parse(
      parseGapMatrixMarkdown(markdown),
    );

    expect(rows).toEqual([
      {
        ac: "FR-006",
        criterion: "Resolve by phase and ID",
        testType: "unit",
        testFile: "src/domain/gap-matrix.test.ts",
        testExists: true,
        gate: null,
        phase: "phase-02",
      },
      {
        ac: "FR-007",
        criterion: "Sync testTargets",
        testType: "integration",
        testFile: "src/engine/define-orchestrator.test.ts",
        testExists: true,
        gate: "T007",
        phase: "phase-02",
      },
      {
        ac: "TR-012",
        criterion: "Architecture check",
        testType: "structural",
        testFile: null,
        testExists: false,
        gate: null,
        phase: null,
      },
      {
        ac: "US-004",
        criterion: "Repeated header survives",
        testType: "functional",
        testFile: "tests/portal/test_portal.py",
        testExists: true,
        gate: null,
        phase: "phase-01",
      },
    ]);

    expect(parseGapMatrixMarkdown("# No table here\n")).toEqual([]);
  });

  it("TR-006 / US-004: throws a header error when a gap-matrix table omits a required canonical column", async () => {
    const { parseGapMatrixMarkdown } = await loadGapMatrixModule();

    const missingGateHeader = [
      "| AC | Acceptance Criterion | Test Type | Test File | Test Exists |",
      "|---|---|---|---|---|",
      "| FR-006 | Missing Gate column | unit | src/domain/gap-matrix.test.ts | yes |",
    ].join("\n");

    expect(() => parseGapMatrixMarkdown(missingGateHeader)).toThrow(/Gate/i);
  });

  it("TR-006 / US-004: extracts FR-###, TR-###, US-###, and TC-### IDs including sub-IDs without duplicates", async () => {
    const { extractRequirementIds } = await loadGapMatrixModule();

    expect(
      extractRequirementIds(
        "Implements FR-006, TR-006, US-006a, TC-007 and repeats FR-006",
      ),
    ).toEqual(["FR-006", "TR-006", "US-006a", "TC-007"]);
    expect(extractRequirementIds("Plain prose with no requirement ID")).toEqual(
      [],
    );
  });

  it("TR-006 / US-004: resolves empty Gate rows in priority order within phase scope first and returns null when unmapped", async () => {
    const { resolveGapMatrixRowTask } = await loadGapMatrixModule();

    const phases: GapMatrixPhaseRef[] = [
      {
        id: "phase-01",
        tasks: [
          {
            id: "T001",
            phaseId: "phase-01",
            title: "Implement src/core/parser.ts",
            description: "Handles FR-006 in phase 1",
          },
          {
            id: "T002",
            phaseId: "phase-01",
            title: "Implement cmd/runner/status.go",
            description: "Go runner status handler",
          },
        ],
        doneWhen: ["Verify US-004a baseline"],
      },
      {
        id: "phase-02",
        tasks: [
          {
            id: "T003",
            phaseId: "phase-02",
            title: "Create src/domain/gap-matrix.ts",
            description: "Implements FR-006 and TC-007 pure resolution",
          },
          {
            id: "T004",
            phaseId: "phase-02",
            title: "Update src/utils/gate-gen.ts",
            description:
              "Direct coverage in tests/portal/test_link_integrity.py",
          },
        ],
        doneWhen: ["Verify TR-006 phase 2 gates"],
        testTargets: ["src/checks/targeted-only.test.ts"],
      },
      {
        id: "phase-03",
        tasks: [
          {
            id: "T005",
            phaseId: "phase-03",
            title: "Create src/engine/single-owner.ts",
            description: "Sole task in phase 3",
          },
        ],
      },
    ];

    // Explicit Gate is returned verbatim for caller validation against validTaskIds.
    expect(
      resolveGapMatrixRowTask(
        {
          ac: "FR-006",
          criterion: "Explicit bogus gate",
          testType: "unit",
          testFile: "src/any.test.ts",
          testExists: true,
          gate: "T999",
          phase: "phase-02",
        },
        phases,
      ),
    ).toBe("T999");

    // Priority 1 + phase scoping: FR-006 exists in phase-01 and phase-02; phase-02 wins.
    expect(
      resolveGapMatrixRowTask(
        {
          ac: "FR-006",
          criterion: "Unrelated test filename",
          testType: "unit",
          testFile: "src/contracts/alpha-check.test.ts",
          testExists: true,
          gate: null,
          phase: "phase-02",
        },
        phases,
      ),
    ).toBe("T003");

    // Priority 1: TC-007 in criterion matches T003 description.
    expect(
      resolveGapMatrixRowTask(
        {
          ac: "US-004",
          criterion: "Enforces TC-007 gate contract",
          testType: "unit",
          testFile: "src/checks/completely-different.test.ts",
          testExists: true,
          gate: null,
          phase: "phase-02",
        },
        phases,
      ),
    ).toBe("T003");

    // Priority 2: direct testFile mention in task description.
    expect(
      resolveGapMatrixRowTask(
        {
          ac: "US-005",
          criterion: "Portal test mention",
          testType: "integration",
          testFile: "tests/portal/test_link_integrity.py",
          testExists: true,
          gate: null,
          phase: "phase-02",
        },
        phases,
      ),
    ).toBe("T004");

    // Priority 3: polyglot Go _test.go derived source path.
    expect(
      resolveGapMatrixRowTask(
        {
          ac: "US-009",
          criterion: "Go runner checks",
          testType: "unit",
          testFile: "cmd/runner/status_test.go",
          testExists: true,
          gate: null,
          phase: "phase-01",
        },
        phases,
      ),
    ).toBe("T002");

    // Priority 4: single-task unambiguous phase fallback.
    expect(
      resolveGapMatrixRowTask(
        {
          ac: "FR-090",
          criterion: "Single task phase",
          testType: "unit",
          testFile: "src/unrelated-name.test.ts",
          testExists: true,
          gate: null,
          phase: "phase-03",
        },
        phases,
      ),
    ).toBe("T005");

    // Negative path: unmapped behavioral row returns null.
    expect(
      resolveGapMatrixRowTask(
        {
          ac: "FR-999",
          criterion: "Orphan behavioral row",
          testType: "unit",
          testFile: "src/orphan.test.ts",
          testExists: true,
          gate: null,
          phase: "phase-02",
        },
        phases,
      ),
    ).toBeNull();
  });

  it("TR-006 / US-004: satisfies deterministic pure domain law (equal inputs produce equal outputs without mutation)", async () => {
    const { parseGapMatrixMarkdown, resolveGapMatrixRowTask } =
      await loadGapMatrixModule();

    const markdown = [
      "| AC | Acceptance Criterion | Test Type | Test File | Test Exists | Gate | Phase |",
      "|---|---|---|---|---|---|---|",
      "| FR-006 | Deterministic parse | unit | src/domain/gap-matrix.test.ts | yes | | phase-02 |",
    ].join("\n");
    const phases: GapMatrixPhaseRef[] = [
      {
        id: "phase-02",
        tasks: [
          {
            id: "T001",
            phaseId: "phase-02",
            title: "Create src/domain/gap-matrix.ts",
            description: "Implements FR-006",
          },
        ],
      },
    ];

    const firstRows = parseGapMatrixMarkdown(markdown);
    const secondRows = parseGapMatrixMarkdown(markdown);
    expect(firstRows).toEqual(secondRows);
    expect(resolveGapMatrixRowTask(firstRows[0], phases)).toBe(
      resolveGapMatrixRowTask(secondRows[0], phases),
    );
  });
});

describe.skip("FR-007: pure phase testTargets collection from gap-matrix rows (TR-006, TR-007)", () => {
  it("TR-007 / US-004: maps behavioral testFiles by row.phase or resolved task phase without duplicates", async () => {
    const { collectPhaseTestTargets } = await loadGapMatrixModule();

    const phases: GapMatrixPhaseRef[] = [
      {
        id: "phase-01",
        tasks: [
          {
            id: "T001",
            phaseId: "phase-01",
            title: "Create src/alpha.ts",
            description: "FR-001",
          },
        ],
      },
      {
        id: "phase-02",
        tasks: [
          {
            id: "T002",
            phaseId: "phase-02",
            title: "Create src/domain/gap-matrix.ts",
            description: "FR-006",
          },
        ],
      },
    ];

    const rows: GapMatrixRow[] = [
      {
        ac: "FR-001",
        criterion: "Resolved via task phase when row.phase is null",
        testType: "unit",
        testFile: "src/alpha.test.ts",
        testExists: true,
        gate: "T001",
        phase: null,
      },
      {
        ac: "FR-006",
        criterion: "Explicit phase-02 target",
        testType: "unit",
        testFile: "src/domain/gap-matrix.test.ts",
        testExists: true,
        gate: null,
        phase: "phase-02",
      },
      {
        ac: "US-004",
        criterion: "Duplicate target in phase-02",
        testType: "unit",
        testFile: "src/domain/gap-matrix.test.ts",
        testExists: true,
        gate: null,
        phase: "phase-02",
      },
      {
        ac: "FR-007",
        criterion: "Polyglot target in phase-02",
        testType: "integration",
        testFile: "tests/portal/test_portal.py",
        testExists: true,
        gate: null,
        phase: "phase-02",
      },
    ];

    const collected = collectPhaseTestTargets(rows, phases);
    expect(collected.get("phase-01")).toEqual(["src/alpha.test.ts"]);
    expect(collected.get("phase-02")).toEqual([
      "src/domain/gap-matrix.test.ts",
      "tests/portal/test_portal.py",
    ]);
  });

  it("TR-007 / US-004: excludes structural rows, testExists === false rows, null testFiles, and unmapped phaseless rows", async () => {
    const { collectPhaseTestTargets } = await loadGapMatrixModule();

    const phases: GapMatrixPhaseRef[] = [
      {
        id: "phase-02",
        tasks: [
          {
            id: "T001",
            phaseId: "phase-02",
            title: "Create src/domain/gap-matrix.ts",
            description: "FR-006",
          },
        ],
      },
    ];

    const rows: GapMatrixRow[] = [
      {
        ac: "TR-012",
        criterion: "Structural row excluded",
        testType: "structural",
        testFile: "src/architecture.test.ts",
        testExists: true,
        gate: null,
        phase: "phase-02",
      },
      {
        ac: "FR-008",
        criterion: "Deferred row excluded",
        testType: "unit",
        testFile: "src/deferred.test.ts",
        testExists: false,
        gate: null,
        phase: "phase-02",
      },
      {
        ac: "FR-009",
        criterion: "Null testFile excluded",
        testType: "unit",
        testFile: null,
        testExists: true,
        gate: null,
        phase: "phase-02",
      },
      {
        ac: "FR-999",
        criterion: "Phaseless unmapped row excluded",
        testType: "unit",
        testFile: "src/orphan.test.ts",
        testExists: true,
        gate: null,
        phase: null,
      },
    ];

    const collected = collectPhaseTestTargets(rows, phases);
    expect([...collected.entries()]).toEqual([]);
  });
});

describe.skip("FR-014: domain barrel re-exports pure gap-matrix helpers", () => {
  it("FR-014 / TR-006: re-exports all gap-matrix pure helpers from src/domain/index.ts", async () => {
    const domain = (await import("./index.js")) as Record<string, unknown>;

    for (const symbol of [
      "normalizePhaseId",
      "normalizeTestType",
      "parseGapMatrixMarkdown",
      "extractRequirementIds",
      "resolveGapMatrixRowTask",
      "collectPhaseTestTargets",
    ]) {
      expect(typeof domain[symbol]).toBe("function");
    }
  });
});
