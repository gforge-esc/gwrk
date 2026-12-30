/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";

interface PlanLifecycleCounts {
  SHIPPED: number;
  IN_PROGRESS: number;
  DEFINED: number;
  SPECIFIED: number;
  PLANNED: number;
  CLOSED: number;
  total: number;
}

interface PlanPhaseSummary {
  id: string;
  featureId: string;
  name: string;
  spEstimate: number;
}

interface PlanStatusInversion {
  phaseId: string;
  blockedBy: string[];
}

interface PlanStatusSummary {
  lifecycleCounts: PlanLifecycleCounts;
  activePhases: PlanPhaseSummary[];
  readyQueue: PlanPhaseSummary[];
  statusInversions: PlanStatusInversion[];
  pendingProposalCount: number;
  driftCount: number | null;
}

interface PlanSyncCounts {
  added: string[];
  skipped: string[];
  phasesInserted: number;
  pruned: string[];
  reconciled: string[];
}

interface SlackMrkdwnSectionBlock {
  type: "section";
  text: {
    type: "mrkdwn";
    text: string;
  };
}

interface SlackOpenPrItem {
  featureId: string;
  phaseId: string | null;
  prNumber: number;
  prUrl: string | null;
}

interface SlackInitiativeSummaryItem {
  id: string;
  name: string;
  status: string;
  spTotal: number;
  shippedPhases: number;
  totalPhases: number;
}

interface SlackStatusInitiativesPreview {
  openInitiatives: readonly SlackInitiativeSummaryItem[];
  recentShippedIds: readonly string[];
}

interface SlackPlanFeaturesInput {
  stage: "open" | "all";
  features: readonly SlackInitiativeSummaryItem[];
  lifecycleCounts: PlanLifecycleCounts;
}

interface SlackFeaturePhaseItem {
  id: string;
  name: string;
  status: string;
  spEstimate: number;
}

interface SlackFeatureRunItem {
  id?: number;
  phaseId: string | null;
  agentBackend: string | null;
  exitCode: number | null;
  durationS: number | null;
  gateResult: string | null;
  reviewVerdict: string | null;
}

interface SlackFeatureStatusInput {
  resources: {
    cpuPercent: number;
    memPercent: number;
  };
  projectSlug?: string;
  feature: {
    id: string;
    name: string;
    status: string;
    spTotal: number;
  };
  phases: readonly SlackFeaturePhaseItem[];
  openPrs: readonly SlackOpenPrItem[];
  recentRuns: readonly SlackFeatureRunItem[];
  activeDispatch?: {
    phaseId: string;
    status: string;
  } | null;
  diskRunCount?: number;
  latestDiskRunFile?: string | null;
}

interface SlackStatusSnapshot {
  resources: {
    cpuPercent: number;
    memPercent: number;
  };
  project: {
    slug?: string;
    repoSlug?: string | null;
    trunkSha?: string;
  };
  judgment: {
    openPrs: SlackOpenPrItem[];
    pendingProposals: Array<{
      id: string;
      targetPhaseId: string;
      proposalType: string;
      detail: string | null;
    }>;
    unresolvedGateFailures: number | null;
  };
  plan: PlanStatusSummary | null;
  initiativesPreview?: SlackStatusInitiativesPreview;
  agentAndSignals: {
    activeDispatches: Array<{
      featureId: string;
      phaseId: string;
      status: string;
    }>;
    queuedCount: number;
    paused: boolean;
    lastHarvestAt: string | null;
    lastPolledAt: string | null;
    outboxPendingCount: number | null;
    outboxUncertainCount: number | null;
  };
}

interface SlackDriftItem {
  featureId?: string;
  phaseId?: string;
  status: "CLEAN" | "DRIFTED" | "MISSING_FROM_GRAPH" | "MISSING_FROM_SPECS";
  reason?: string;
}

interface SlackFormatOptions {
  metadataOnly: boolean;
  maxBlockChars?: number;
  portalOrigin?: string;
  projectSlug?: string;
}

interface SlackStatusModule {
  SLACK_MRKDWN_HARD_LIMIT: number;
  SLACK_MRKDWN_TARGET_LIMIT: number;
  SlackPlanSubcommandSchema: {
    safeParse: (v: unknown) => { success: boolean };
  };
  PlanStatusSummarySchema: {
    parse: (v: unknown) => PlanStatusSummary;
    safeParse: (v: unknown) => { success: boolean };
  };
  HarvestCursorSummarySchema: {
    safeParse: (v: unknown) => { success: boolean };
  };
  PlanSyncCountsSchema: {
    safeParse: (v: unknown) => { success: boolean };
  };
  clampMrkdwnLines: (
    header: string,
    lines: readonly string[],
    maxChars?: number,
  ) => string;
  formatSlackStatusBlocks: (
    snapshot: SlackStatusSnapshot,
    options: SlackFormatOptions,
  ) => SlackMrkdwnSectionBlock[];
  formatSlackPlanFeaturesBlocks: (
    input: SlackPlanFeaturesInput,
    options: SlackFormatOptions,
  ) => SlackMrkdwnSectionBlock[];
  formatSlackFeatureStatusBlocks: (
    input: SlackFeatureStatusInput,
    options: SlackFormatOptions,
  ) => SlackMrkdwnSectionBlock[];
  formatSlackPlanStatusBlocks: (
    summary: PlanStatusSummary,
    options: SlackFormatOptions,
  ) => SlackMrkdwnSectionBlock[];
  formatSlackPlanNextBlocks: (
    readyQueue: readonly PlanPhaseSummary[],
    options: SlackFormatOptions,
  ) => SlackMrkdwnSectionBlock[];
  formatSlackPlanWavesBlocks: (
    waves: ReadonlyArray<readonly PlanPhaseSummary[]>,
    options: SlackFormatOptions,
  ) => SlackMrkdwnSectionBlock[];
  formatSlackPlanCriticalBlocks: (
    input: {
      path: readonly PlanPhaseSummary[];
      warnings: readonly string[];
    },
    options: SlackFormatOptions,
  ) => SlackMrkdwnSectionBlock[];
  formatSlackPlanVerifyBlocks: (
    input: {
      checkoutVerified: boolean;
      drift: readonly SlackDriftItem[];
      statusInversions: readonly PlanStatusInversion[];
    },
    options: SlackFormatOptions,
  ) => SlackMrkdwnSectionBlock[];
  formatSlackPlanSyncBlocks: (
    sync: PlanSyncCounts,
    options: SlackFormatOptions,
  ) => SlackMrkdwnSectionBlock[];
}

const loadSlackStatus = (): Promise<SlackStatusModule> => {
  const specifier = "./slack-status.js";
  return import(specifier) as Promise<SlackStatusModule>;
};

function makeSnapshot(
  overrides?: Partial<SlackStatusSnapshot>,
): SlackStatusSnapshot {
  const readyQueue: PlanPhaseSummary[] = Array.from({ length: 8 }, (_, i) => ({
    id: `0${60 + i}-ready-feature/phase-01`,
    featureId: `0${60 + i}-ready-feature`,
    name: `Ready Phase Title ${i + 1}`,
    spEstimate: i + 2,
  }));
  return {
    resources: { cpuPercent: 12.34, memPercent: 45.67 },
    project: {
      slug: "gwrk",
      repoSlug: "org/secret-repo-canary",
      trunkSha: "a1b2c3d",
    },
    judgment: {
      openPrs: [
        {
          featureId: "056-canary-open-pr",
          phaseId: "phase-01",
          prNumber: 321,
          prUrl: "https://github.com/org/secret-repo-canary/pull/321",
        },
      ],
      pendingProposals: [
        {
          id: "prop-1",
          targetPhaseId: "056-canary-proposal/phase-02",
          proposalType: "STATUS_UPDATE",
          detail: "CANARY_PROPOSAL_DETAIL_SECRET",
        },
      ],
      unresolvedGateFailures: 2,
    },
    plan: {
      lifecycleCounts: {
        SHIPPED: 100,
        IN_PROGRESS: 2,
        DEFINED: 5,
        SPECIFIED: 3,
        PLANNED: 4,
        CLOSED: 1,
        total: 115,
      },
      activePhases: [
        {
          id: "056-canary-active/phase-01",
          featureId: "056-canary-active",
          name: "Canary Active Phase Title",
          spEstimate: 5,
        },
      ],
      readyQueue,
      statusInversions: [
        {
          phaseId: "055-canary-inverted/phase-02",
          blockedBy: ["055-canary-inverted/phase-01"],
        },
      ],
      pendingProposalCount: 1,
      driftCount: 3,
    },
    agentAndSignals: {
      activeDispatches: [
        {
          featureId: "056-canary-dispatch",
          phaseId: "phase-01",
          status: "running",
        },
      ],
      queuedCount: 2,
      paused: false,
      lastHarvestAt: "2026-12-29T10:00:00.000Z",
      lastPolledAt: "2026-12-29T10:05:00.000Z",
      outboxPendingCount: 1,
      outboxUncertainCount: 1,
    },
    ...overrides,
  };
}

describe("FR-007 / TR-007: Pure Slack status formatting and block caps", () => {
  it("validates domain constants and schemas including negative cases", async () => {
    const mod = await loadSlackStatus();
    expect(mod.SLACK_MRKDWN_HARD_LIMIT).toBe(3000);
    expect(mod.SLACK_MRKDWN_TARGET_LIMIT).toBe(2900);

    for (const sub of [
      "status",
      "next",
      "waves",
      "critical",
      "verify",
      "sync",
    ]) {
      expect(mod.SlackPlanSubcommandSchema.safeParse(sub).success).toBe(true);
    }
    expect(mod.SlackPlanSubcommandSchema.safeParse("delete").success).toBe(
      false,
    );

    expect(
      mod.PlanStatusSummarySchema.safeParse({
        lifecycleCounts: {
          SHIPPED: -1,
          IN_PROGRESS: 0,
          DEFINED: 0,
          SPECIFIED: 0,
          PLANNED: 0,
          CLOSED: 0,
          total: 0,
        },
        activePhases: [],
        readyQueue: [],
        statusInversions: [],
        pendingProposalCount: 0,
        driftCount: null,
      }).success,
    ).toBe(false);

    expect(
      mod.HarvestCursorSummarySchema.safeParse({
        lastPolledAt: "2026-12-29T10:05:00.000Z",
        lastTerminalAt: null,
        lastPrNumber: null,
        lastError: null,
      }).success,
    ).toBe(true);
    expect(
      mod.PlanSyncCountsSchema.safeParse({
        added: ["001-a"],
        skipped: [],
        phasesInserted: 2,
        pruned: [],
        reconciled: [],
      }).success,
    ).toBe(true);
  });

  it("FR-007: renders four ontology-ordered status sections with legacy prefix and top-5 ready cap", async () => {
    const { formatSlackStatusBlocks } = await loadSlackStatus();
    const blocks = formatSlackStatusBlocks(makeSnapshot(), {
      metadataOnly: false,
    });

    expect(blocks).toHaveLength(4);
    for (const block of blocks) {
      expect(block.type).toBe("section");
      expect(block.text.type).toBe("mrkdwn");
      expect(block.text.text.length).toBeLessThan(3000);
    }

    // Section 1: System Resources & Project (backward-compatible opening)
    expect(blocks[0].text.text).toMatch(
      /^\*System Resources:\* CPU 12\.3%, MEM 45\.7%/,
    );
    expect(blocks[0].text.text).toContain("gwrk");
    expect(blocks[0].text.text).toContain("a1b2c3d");

    // Section 2: Judgment
    expect(blocks[1].text.text).toMatch(/Judgment/i);
    expect(blocks[1].text.text).toContain("321");
    expect(blocks[1].text.text).toContain("2");

    // Section 3: Initiatives & Phases — compact rollup, top 5 ready cap, inversions, drift
    expect(blocks[2].text.text).toMatch(/Initiatives|Phases/i);
    expect(blocks[2].text.text).toContain("100");
    expect(blocks[2].text.text).toContain("056-canary-active/phase-01");
    expect(blocks[2].text.text).toContain("060-ready-feature/phase-01");
    expect(blocks[2].text.text).toContain("064-ready-feature/phase-01");
    expect(blocks[2].text.text).not.toContain("065-ready-feature/phase-01");
    expect(blocks[2].text.text).toContain("055-canary-inverted/phase-02");
    expect(blocks[2].text.text).toContain("3");

    // Section 4: Agent & Signals
    expect(blocks[3].text.text).toMatch(/Agent|Signals/i);
    expect(blocks[3].text.text).toContain("056-canary-dispatch");
    expect(blocks[3].text.text).toContain("2026-12-29T10:00:00.000Z");
    expect(blocks[3].text.text).toContain("2026-12-29T10:05:00.000Z");
  });

  it("FR-007: degrades gracefully when plan is null and operations counts are null", async () => {
    const { formatSlackStatusBlocks } = await loadSlackStatus();
    const blocks = formatSlackStatusBlocks(
      makeSnapshot({
        plan: null,
        judgment: {
          openPrs: [],
          pendingProposals: [],
          unresolvedGateFailures: null,
        },
        agentAndSignals: {
          activeDispatches: [],
          queuedCount: 0,
          paused: true,
          lastHarvestAt: null,
          lastPolledAt: null,
          outboxPendingCount: null,
          outboxUncertainCount: null,
        },
      }),
      { metadataOnly: false },
    );

    expect(blocks).toHaveLength(4);
    expect(blocks[2].text.text).toMatch(/empty|not initialized|sync/i);
    expect(blocks[3].text.text).toMatch(/paused/i);
    for (const block of blocks) {
      expect(block.text.text.length).toBeLessThan(3000);
    }
  });
});

describe("FR-009 / TR-009: Pure Slack plan formatters and 3000-char bounds", () => {
  it("FR-009: bounds every Slack mrkdwn block under 3000 chars", async () => {
    const mod = await loadSlackStatus();
    const manyLines = Array.from(
      { length: 120 },
      (_, i) =>
        `• 0${100 + i}-very-long-feature-slug-name/phase-01 — ${"x".repeat(40)}`,
    );
    const clamped = mod.clampMrkdwnLines("*Header*", manyLines);
    expect(clamped.length).toBeLessThan(3000);
    expect(clamped.length).toBeLessThanOrEqual(2900);
    expect(clamped).toMatch(/and \d+ more/i);

    const hugePhases: PlanPhaseSummary[] = Array.from(
      { length: 80 },
      (_, i) => ({
        id: `0${100 + i}-large-feature-slug/phase-01`,
        featureId: `0${100 + i}-large-feature-slug`,
        name: `Phase implementation title with detail number ${i + 1} ${"y".repeat(35)}`,
        spEstimate: (i % 5) + 1,
      }),
    );
    const hugeSummary: PlanStatusSummary = {
      lifecycleCounts: {
        SHIPPED: 120,
        IN_PROGRESS: 25,
        DEFINED: 30,
        SPECIFIED: 10,
        PLANNED: 15,
        CLOSED: 5,
        total: 205,
      },
      activePhases: hugePhases,
      readyQueue: hugePhases,
      statusInversions: hugePhases.slice(0, 30).map((p) => ({
        phaseId: p.id,
        blockedBy: [`${p.featureId}/phase-00`],
      })),
      pendingProposalCount: 12,
      driftCount: 18,
    };

    const allBlocks = [
      ...mod.formatSlackPlanStatusBlocks(hugeSummary, { metadataOnly: false }),
      ...mod.formatSlackPlanNextBlocks(hugePhases, { metadataOnly: false }),
      ...mod.formatSlackPlanWavesBlocks(
        [hugePhases.slice(0, 40), hugePhases.slice(40)],
        {
          metadataOnly: false,
        },
      ),
      ...mod.formatSlackPlanCriticalBlocks(
        {
          path: hugePhases,
          warnings: hugePhases.map((p) => `⚠️ ${p.id} has no SP estimate`),
        },
        { metadataOnly: false },
      ),
      ...mod.formatSlackPlanVerifyBlocks(
        {
          checkoutVerified: true,
          drift: hugePhases.map((p) => ({
            featureId: p.featureId,
            phaseId: p.id,
            status: "DRIFTED",
            reason: "Graph says SHIPPED but tasks.json has open tasks",
          })),
          statusInversions: hugeSummary.statusInversions,
        },
        { metadataOnly: false },
      ),
      ...mod.formatSlackPlanSyncBlocks(
        {
          added: hugePhases.map((p) => p.featureId),
          skipped: [],
          phasesInserted: 80,
          pruned: hugePhases.slice(0, 20).map((p) => `ghost-${p.featureId}`),
          reconciled: hugePhases
            .slice(0, 20)
            .map((p) => `${p.featureId}: PLANNED -> DEFINED`),
        },
        { metadataOnly: false },
      ),
    ];

    expect(allBlocks.length).toBeGreaterThanOrEqual(6);
    for (const block of allBlocks) {
      expect(block.text.text.length).toBeLessThan(3000);
    }
  });

  it("FR-009: formats verify checkout warning while preserving DB status inversions", async () => {
    const { formatSlackPlanVerifyBlocks } = await loadSlackStatus();
    const blocks = formatSlackPlanVerifyBlocks(
      {
        checkoutVerified: false,
        drift: [],
        statusInversions: [
          {
            phaseId: "010-demo/phase-02",
            blockedBy: ["010-demo/phase-01"],
          },
        ],
      },
      { metadataOnly: false },
    );
    const joined = blocks.map((b) => b.text.text).join("\n");
    expect(joined).toMatch(/verified checkout|checkout/i);
    expect(joined).toContain("010-demo/phase-02");
    expect(joined).toContain("010-demo/phase-01");
  });
});

describe("FR-008 / US-005 / TR-008: metadata-only redaction across status and plan formatters", () => {
  it("emits counts only and strips all identifying canaries under metadata-only", async () => {
    const mod = await loadSlackStatus();
    const snapshot = makeSnapshot();
    const canaries = [
      "secret-repo-canary",
      "a1b2c3d",
      "056-canary-open-pr",
      "321",
      "056-canary-proposal",
      "CANARY_PROPOSAL_DETAIL_SECRET",
      "056-canary-active",
      "Canary Active Phase Title",
      "060-ready-feature",
      "Ready Phase Title",
      "055-canary-inverted",
      "056-canary-dispatch",
      "056-canary-drift",
      "CANARY_DRIFT_REASON",
      "056-canary-sync-added",
      "056-canary-sync-pruned",
    ];

    const statusBlocks = mod.formatSlackStatusBlocks(snapshot, {
      metadataOnly: true,
    });
    const planStatusBlocks = mod.formatSlackPlanStatusBlocks(snapshot.plan!, {
      metadataOnly: true,
    });
    const planNextBlocks = mod.formatSlackPlanNextBlocks(
      snapshot.plan!.readyQueue,
      { metadataOnly: true },
    );
    const planWavesBlocks = mod.formatSlackPlanWavesBlocks(
      [snapshot.plan!.activePhases, snapshot.plan!.readyQueue],
      { metadataOnly: true },
    );
    const planCriticalBlocks = mod.formatSlackPlanCriticalBlocks(
      {
        path: snapshot.plan!.activePhases,
        warnings: ["⚠️ 056-canary-active/phase-01 has no SP estimate"],
      },
      { metadataOnly: true },
    );
    const planVerifyBlocks = mod.formatSlackPlanVerifyBlocks(
      {
        checkoutVerified: true,
        drift: [
          {
            featureId: "056-canary-drift",
            phaseId: "056-canary-drift/phase-01",
            status: "DRIFTED",
            reason: "CANARY_DRIFT_REASON",
          },
        ],
        statusInversions: snapshot.plan!.statusInversions,
      },
      { metadataOnly: true },
    );
    const planSyncBlocks = mod.formatSlackPlanSyncBlocks(
      {
        added: ["056-canary-sync-added"],
        skipped: ["056-canary-active"],
        phasesInserted: 4,
        pruned: ["056-canary-sync-pruned"],
        reconciled: ["056-canary-active: PLANNED -> DEFINED"],
      },
      { metadataOnly: true },
    );

    const serialized = JSON.stringify([
      ...statusBlocks,
      ...planStatusBlocks,
      ...planNextBlocks,
      ...planWavesBlocks,
      ...planCriticalBlocks,
      ...planVerifyBlocks,
      ...planSyncBlocks,
    ]);

    for (const canary of canaries) {
      expect(serialized).not.toContain(canary);
    }
    expect(statusBlocks[0].text.text).toMatch(
      /^\*System Resources:\* CPU 12\.3%, MEM 45\.7%/,
    );
    expect(statusBlocks[0].text.text).toContain("gwrk");
  });
});

describe("FR-002 / FR-003 / US-002 / TR-003: Feature 058 Slack plan features, feature status, and open-first status formatters", () => {
  const makeOpenInitiatives = (count: number): SlackInitiativeSummaryItem[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `0${60 + i}-canary-open-initiative-${i + 1}`,
      name: `Canary Open Initiative Title ${i + 1}`,
      status: i < 2 ? "IN_PROGRESS" : i < 6 ? "DEFINED" : "PLANNED",
      spTotal: (i + 1) * 3,
      shippedPhases: i % 2,
      totalPhases: 3,
    }));

  const makeLifecycleCounts = (
    overrides?: Partial<PlanLifecycleCounts>,
  ): PlanLifecycleCounts => ({
    SHIPPED: 40,
    IN_PROGRESS: 2,
    DEFINED: 4,
    SPECIFIED: 3,
    PLANNED: 5,
    CLOSED: 1,
    total: 55,
    ...overrides,
  });

  it("FR-003: formats plan features, feature detail, and open-first status with deep links and metadata-only redaction", async () => {
    const mod = await loadSlackStatus();

    // FR-002: SlackPlanSubcommandSchema accepts "features"
    expect(mod.SlackPlanSubcommandSchema.safeParse("features").success).toBe(
      true,
    );
    expect(mod.SlackPlanSubcommandSchema.safeParse("bogus").success).toBe(
      false,
    );

    // 1. formatSlackPlanFeaturesBlocks: 10-row cap + remainder + open catalog link
    const fourteenFeatures = makeOpenInitiatives(14);
    const openFeaturesBlocks = mod.formatSlackPlanFeaturesBlocks(
      {
        stage: "open",
        features: fourteenFeatures,
        lifecycleCounts: makeLifecycleCounts(),
      },
      {
        metadataOnly: false,
        portalOrigin: "https://gwrk.gforge.ai",
        projectSlug: "gwrk",
      },
    );
    expect(openFeaturesBlocks.length).toBeGreaterThanOrEqual(1);
    const openFeaturesText = openFeaturesBlocks
      .map((b) => b.text.text)
      .join("\n");
    for (const block of openFeaturesBlocks) {
      expect(block.type).toBe("section");
      expect(block.text.type).toBe("mrkdwn");
      expect(block.text.text.length).toBeLessThan(3000);
    }
    expect(openFeaturesText).toContain("060-canary-open-initiative-1");
    expect(openFeaturesText).toContain("069-canary-open-initiative-10");
    expect(openFeaturesText).not.toContain("070-canary-open-initiative-11");
    expect(openFeaturesText).toMatch(/and 4 more/i);
    expect(openFeaturesText).toContain(
      "https://gwrk.gforge.ai/?project=gwrk&view=initiatives&stage=open",
    );

    // stage=all catalog link
    const allFeaturesBlocks = mod.formatSlackPlanFeaturesBlocks(
      {
        stage: "all",
        features: fourteenFeatures.slice(0, 3),
        lifecycleCounts: makeLifecycleCounts(),
      },
      {
        metadataOnly: false,
        portalOrigin: "https://gwrk.gforge.ai",
        projectSlug: "gwrk",
      },
    );
    const allFeaturesText = allFeaturesBlocks
      .map((b) => b.text.text)
      .join("\n");
    expect(allFeaturesText).toContain(
      "https://gwrk.gforge.ai/?project=gwrk&view=initiatives&stage=all",
    );

    // 2. formatSlackFeatureStatusBlocks: legacy prefix, 6-phase cap, PR/run/dispatch, detail deep link
    const ninePhases: SlackFeaturePhaseItem[] = Array.from(
      { length: 9 },
      (_, i) => ({
        id: `058-canary-feature/phase-0${i + 1}`,
        name: `Canary Phase Title ${i + 1}`,
        status: i === 0 ? "SHIPPED" : i === 1 ? "IN_PROGRESS" : "DEFINED",
        spEstimate: i + 2,
      }),
    );
    const featureStatusInput: SlackFeatureStatusInput = {
      resources: { cpuPercent: 18.45, memPercent: 61.25 },
      projectSlug: "gwrk",
      feature: {
        id: "058-canary-feature",
        name: "Canary Secret Feature Title",
        status: "IN_PROGRESS",
        spTotal: 21,
      },
      phases: ninePhases,
      openPrs: [
        {
          featureId: "058-canary-feature",
          phaseId: "phase-02",
          prNumber: 412,
          prUrl: "https://github.com/org/private-canary-repo/pull/412",
        },
      ],
      recentRuns: [
        {
          id: 9012,
          phaseId: "phase-02",
          agentBackend: "agy",
          exitCode: 0,
          durationS: 84,
          gateResult: "PASS",
          reviewVerdict: "GO",
        },
      ],
      activeDispatch: {
        phaseId: "phase-02",
        status: "running",
      },
      diskRunCount: 4,
      latestDiskRunFile: "2026-12-29_ship_phase-02_secret.json",
    };
    const featureBlocks = mod.formatSlackFeatureStatusBlocks(
      featureStatusInput,
      {
        metadataOnly: false,
        portalOrigin: "https://gwrk.gforge.ai",
        projectSlug: "gwrk",
      },
    );
    expect(featureBlocks.length).toBeGreaterThanOrEqual(1);
    for (const block of featureBlocks) {
      expect(block.type).toBe("section");
      expect(block.text.type).toBe("mrkdwn");
      expect(block.text.text.length).toBeLessThan(3000);
    }
    expect(featureBlocks[0].text.text).toMatch(
      /^\*System Resources:\* CPU 18\.5%, MEM 61\.3%/,
    );
    const featureText = featureBlocks.map((b) => b.text.text).join("\n");
    expect(featureText).toContain("058-canary-feature");
    expect(featureText).toContain("IN_PROGRESS");
    expect(featureText).toContain("21");
    expect(featureText).toContain("058-canary-feature/phase-01");
    expect(featureText).toContain("058-canary-feature/phase-06");
    expect(featureText).not.toContain("058-canary-feature/phase-07");
    expect(featureText).toMatch(/and 3 more/i);
    expect(featureText).toContain("412");
    expect(featureText).toContain("GO");
    expect(featureText).toContain(
      "https://gwrk.gforge.ai/?project=gwrk&initiative=058-canary-feature",
    );

    // 3. formatSlackStatusBlocks: open-first top-5 Initiatives + hint + open catalog link
    const openStatusBlocks = mod.formatSlackStatusBlocks(
      makeSnapshot({
        initiativesPreview: {
          openInitiatives: makeOpenInitiatives(7),
          recentShippedIds: ["057-shipped-one", "056-shipped-two"],
        },
      }),
      {
        metadataOnly: false,
        portalOrigin: "https://gwrk.gforge.ai",
        projectSlug: "gwrk",
      },
    );
    expect(openStatusBlocks).toHaveLength(4);
    expect(openStatusBlocks[0].text.text).toMatch(
      /^\*System Resources:\* CPU 12\.3%, MEM 45\.7%/,
    );
    expect(openStatusBlocks[1].text.text).toMatch(/Judgment/i);
    expect(openStatusBlocks[2].text.text).toMatch(/Initiatives|Phases/i);
    expect(openStatusBlocks[3].text.text).toMatch(/Agent|Signals/i);
    expect(openStatusBlocks[2].text.text).toContain(
      "060-canary-open-initiative-1",
    );
    expect(openStatusBlocks[2].text.text).toContain(
      "064-canary-open-initiative-5",
    );
    expect(openStatusBlocks[2].text.text).not.toContain(
      "065-canary-open-initiative-6",
    );
    expect(openStatusBlocks[2].text.text).toMatch(/\/gwrk status /);
    expect(openStatusBlocks[2].text.text).toContain(
      "https://gwrk.gforge.ai/?project=gwrk&view=initiatives&stage=open",
    );

    // 4. formatSlackStatusBlocks: all-shipped fallback (3 most recent descending + stage=all link)
    const allShippedBlocks = mod.formatSlackStatusBlocks(
      makeSnapshot({
        plan: {
          lifecycleCounts: makeLifecycleCounts({
            SHIPPED: 57,
            IN_PROGRESS: 0,
            DEFINED: 0,
            SPECIFIED: 0,
            PLANNED: 0,
            CLOSED: 0,
            total: 57,
          }),
          activePhases: [],
          readyQueue: [],
          statusInversions: [],
          pendingProposalCount: 0,
          driftCount: 0,
        },
        initiativesPreview: {
          openInitiatives: [],
          recentShippedIds: [
            "054-shipped-older",
            "057-shipped-latest",
            "055-shipped-third",
            "056-shipped-second",
          ],
        },
      }),
      {
        metadataOnly: false,
        portalOrigin: "https://gwrk.gforge.ai",
        projectSlug: "gwrk",
      },
    );
    const shippedSection = allShippedBlocks[2].text.text;
    expect(shippedSection).toContain("057-shipped-latest");
    expect(shippedSection).toContain("056-shipped-second");
    expect(shippedSection).toContain("055-shipped-third");
    expect(shippedSection).not.toContain("054-shipped-older");
    expect(shippedSection.indexOf("057-shipped-latest")).toBeLessThan(
      shippedSection.indexOf("056-shipped-second"),
    );
    expect(shippedSection.indexOf("056-shipped-second")).toBeLessThan(
      shippedSection.indexOf("055-shipped-third"),
    );
    expect(shippedSection).toMatch(/\/gwrk status /);
    expect(shippedSection).toContain(
      "https://gwrk.gforge.ai/?project=gwrk&view=initiatives&stage=all",
    );

    // 5. metadata-only redaction across all three formatters with safe project-slug links
    const redactedPlanFeatures = mod.formatSlackPlanFeaturesBlocks(
      {
        stage: "open",
        features: fourteenFeatures,
        lifecycleCounts: makeLifecycleCounts(),
      },
      {
        metadataOnly: true,
        portalOrigin: "https://gwrk.gforge.ai",
        projectSlug: "gwrk",
      },
    );
    const redactedFeatureStatus = mod.formatSlackFeatureStatusBlocks(
      featureStatusInput,
      {
        metadataOnly: true,
        portalOrigin: "https://gwrk.gforge.ai",
        projectSlug: "gwrk",
      },
    );
    const redactedStatus = mod.formatSlackStatusBlocks(
      makeSnapshot({
        initiativesPreview: {
          openInitiatives: makeOpenInitiatives(7),
          recentShippedIds: ["057-shipped-canary"],
        },
      }),
      {
        metadataOnly: true,
        portalOrigin: "https://gwrk.gforge.ai",
        projectSlug: "gwrk",
      },
    );

    const redactedPlanFeaturesText = JSON.stringify(redactedPlanFeatures);
    const redactedFeatureStatusText = JSON.stringify(redactedFeatureStatus);
    const redactedStatusText = JSON.stringify(redactedStatus);

    for (const canary of [
      "060-canary-open-initiative-1",
      "Canary Open Initiative Title",
      "secret-repo-canary",
      "057-shipped-canary",
    ]) {
      expect(redactedPlanFeaturesText).not.toContain(canary);
      expect(redactedStatusText).not.toContain(canary);
    }
    for (const canary of [
      "058-canary-feature",
      "Canary Secret Feature Title",
      "Canary Phase Title",
      "private-canary-repo",
      "2026-12-29_ship_phase-02_secret.json",
    ]) {
      expect(redactedFeatureStatusText).not.toContain(canary);
    }

    // Safe project-slug deep links remain intact under metadata-only
    expect(redactedPlanFeaturesText).toContain(
      "https://gwrk.gforge.ai/?project=gwrk&view=initiatives&stage=open",
    );
    expect(redactedFeatureStatusText).toContain(
      "https://gwrk.gforge.ai/?project=gwrk&view=overview",
    );
    expect(redactedFeatureStatusText).not.toContain("initiative=");
    expect(redactedStatusText).toContain(
      "https://gwrk.gforge.ai/?project=gwrk&view=initiatives&stage=open",
    );
  });

  it("FR-003: omits links cleanly on invalid or missing portalOrigin and bounds oversized blocks under 3000 chars", async () => {
    const mod = await loadSlackStatus();

    const oversizedFeatures: SlackInitiativeSummaryItem[] = Array.from(
      { length: 40 },
      (_, i) => ({
        id: `0${100 + i}-oversized-initiative-slug`,
        name: `Very long initiative title ${i + 1} ${"z".repeat(140)}`,
        status: "IN_PROGRESS",
        spTotal: 13,
        shippedPhases: 1,
        totalPhases: 4,
      }),
    );
    const oversizedPhases: SlackFeaturePhaseItem[] = Array.from(
      { length: 25 },
      (_, i) => ({
        id: `058-oversized/phase-${String(i + 1).padStart(2, "0")}`,
        name: `Very long phase description ${i + 1} ${"w".repeat(180)}`,
        status: "DEFINED",
        spEstimate: 5,
      }),
    );

    const planFeaturesNoLink = mod.formatSlackPlanFeaturesBlocks(
      {
        stage: "open",
        features: oversizedFeatures,
        lifecycleCounts: makeLifecycleCounts({ total: 40, IN_PROGRESS: 40 }),
      },
      {
        metadataOnly: false,
        portalOrigin: "http://insecure.example.com",
        projectSlug: "gwrk",
      },
    );
    const featureStatusNoLink = mod.formatSlackFeatureStatusBlocks(
      {
        resources: { cpuPercent: 5, memPercent: 10 },
        projectSlug: "gwrk",
        feature: {
          id: "058-oversized",
          name: `Title ${"t".repeat(200)}`,
          status: "IN_PROGRESS",
          spTotal: 50,
        },
        phases: oversizedPhases,
        openPrs: [],
        recentRuns: [],
      },
      {
        metadataOnly: false,
        portalOrigin: "http://insecure.example.com",
        projectSlug: "gwrk",
      },
    );
    const statusNoLink = mod.formatSlackStatusBlocks(
      makeSnapshot({
        initiativesPreview: {
          openInitiatives: oversizedFeatures,
          recentShippedIds: [],
        },
      }),
      {
        metadataOnly: false,
        portalOrigin: undefined,
        projectSlug: "gwrk",
      },
    );

    const allBlocks = [
      ...planFeaturesNoLink,
      ...featureStatusNoLink,
      ...statusNoLink,
    ];
    for (const block of allBlocks) {
      expect(block.text.text.length).toBeLessThan(3000);
      expect(block.text.text).not.toContain("http://insecure.example.com");
      expect(block.text.text).not.toContain("<null|");
      expect(block.text.text).not.toContain("<undefined|");
    }
  });
});
