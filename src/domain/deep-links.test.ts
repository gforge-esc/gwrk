/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";

interface DeepLinksModule {
  normalizePortalOrigin: (origin?: string | null) => string | null;
  isValidPortalProjectSlug: (slug: string) => boolean;
  isValidPortalInitiativeId: (initiativeId: string) => boolean;
  isValidPortalPhaseId: (phaseId: string) => boolean;
  isValidPortalRunId: (runId: string | number) => boolean;
  buildPortfolioUrl: (origin?: string | null) => string | null;
  buildProjectOverviewUrl: (
    origin: string | null | undefined,
    projectSlug: string,
  ) => string | null;
  buildInitiativesUrl: (
    origin: string | null | undefined,
    projectSlug: string,
    options?: { readonly stage?: "open" | "all" },
  ) => string | null;
  buildInitiativeDetailUrl: (
    origin: string | null | undefined,
    projectSlug: string,
    initiativeId: string,
    options?: {
      readonly phase?: string | null;
      readonly run?: string | number | null;
    },
  ) => string | null;
  buildPlanUrl: (
    origin: string | null | undefined,
    projectSlug: string,
  ) => string | null;
  buildDecisionsUrl: (
    origin: string | null | undefined,
    projectSlug: string,
    options?: { readonly status?: "Proposed" | "Decided" | null },
  ) => string | null;
  buildSignalsUrl: (
    origin: string | null | undefined,
    projectSlug: string,
  ) => string | null;
}

const loadDeepLinks = (): Promise<DeepLinksModule> => {
  const specifier = "./deep-links.js";
  return import(specifier) as Promise<DeepLinksModule>;
};

describe("FR-001 / US-001 / TR-001: Pure OAuth-safe portal deep-link builder", () => {
  it("FR-001: builds canonical OAuth-safe query-param deep links on root path", async () => {
    const mod = await loadDeepLinks();

    // HTTPS and loopback origins normalize without trailing slash
    expect(mod.normalizePortalOrigin("https://gwrk.gforge.ai")).toBe(
      "https://gwrk.gforge.ai",
    );
    expect(mod.normalizePortalOrigin("https://gwrk.gforge.ai/")).toBe(
      "https://gwrk.gforge.ai",
    );
    expect(mod.normalizePortalOrigin("https://gwrk.gforge.ai:8443/")).toBe(
      "https://gwrk.gforge.ai:8443",
    );
    expect(mod.normalizePortalOrigin("http://localhost:18790/")).toBe(
      "http://localhost:18790",
    );
    expect(mod.normalizePortalOrigin("http://127.0.0.1:18790")).toBe(
      "http://127.0.0.1:18790",
    );
    expect(mod.normalizePortalOrigin("http://[::1]:18790")).toBe(
      "http://[::1]:18790",
    );

    // All 7 canonical root-path query builders
    const httpsOrigin = "https://gwrk.gforge.ai/";
    const localOrigin = "http://localhost:18790";

    const builtUrls = [
      mod.buildPortfolioUrl(httpsOrigin),
      mod.buildPortfolioUrl(localOrigin),
      mod.buildProjectOverviewUrl(httpsOrigin, "gwrk"),
      mod.buildInitiativesUrl(httpsOrigin, "gwrk"),
      mod.buildInitiativesUrl(httpsOrigin, "gwrk", { stage: "open" }),
      mod.buildInitiativesUrl(httpsOrigin, "gwrk", { stage: "all" }),
      mod.buildInitiativeDetailUrl(
        httpsOrigin,
        "gwrk",
        "058-portfolio-portal-ui-and-slack-deep-links",
      ),
      mod.buildInitiativeDetailUrl(
        httpsOrigin,
        "gwrk",
        "058-portfolio-portal-ui-and-slack-deep-links",
        { phase: "phase-01", run: 14552 },
      ),
      mod.buildInitiativeDetailUrl(
        localOrigin,
        "my.project_01",
        "057-remote-phone-home",
        { run: "42" },
      ),
      mod.buildPlanUrl(httpsOrigin, "gwrk"),
      mod.buildDecisionsUrl(httpsOrigin, "gwrk"),
      mod.buildDecisionsUrl(httpsOrigin, "gwrk", { status: "Proposed" }),
      mod.buildDecisionsUrl(httpsOrigin, "gwrk", { status: "Decided" }),
      mod.buildSignalsUrl(httpsOrigin, "gwrk"),
    ];

    expect(builtUrls).toEqual([
      "https://gwrk.gforge.ai/?view=portfolio",
      "http://localhost:18790/?view=portfolio",
      "https://gwrk.gforge.ai/?project=gwrk&view=overview",
      "https://gwrk.gforge.ai/?project=gwrk&view=initiatives&stage=open",
      "https://gwrk.gforge.ai/?project=gwrk&view=initiatives&stage=open",
      "https://gwrk.gforge.ai/?project=gwrk&view=initiatives&stage=all",
      "https://gwrk.gforge.ai/?project=gwrk&initiative=058-portfolio-portal-ui-and-slack-deep-links",
      "https://gwrk.gforge.ai/?project=gwrk&initiative=058-portfolio-portal-ui-and-slack-deep-links&phase=phase-01&run=14552",
      "http://localhost:18790/?project=my.project_01&initiative=057-remote-phone-home&run=42",
      "https://gwrk.gforge.ai/?project=gwrk&view=plan",
      "https://gwrk.gforge.ai/?project=gwrk&view=decisions",
      "https://gwrk.gforge.ai/?project=gwrk&view=decisions&status=Proposed",
      "https://gwrk.gforge.ai/?project=gwrk&view=decisions&status=Decided",
      "https://gwrk.gforge.ai/?project=gwrk&view=signals",
    ]);

    // Every generated URL stays on root path `/` with zero hash and zero credentials
    for (const raw of builtUrls) {
      expect(raw).not.toBeNull();
      const parsed = new URL(raw as string);
      expect(parsed.pathname).toBe("/");
      expect(parsed.hash).toBe("");
      expect(parsed.username).toBe("");
      expect(parsed.password).toBe("");
    }
  });

  it("FR-001: rejects unsafe origins and excludes private repo slugs and secrets", async () => {
    const mod = await loadDeepLinks();

    const unsafeOrigins: Array<string | null | undefined> = [
      undefined,
      null,
      "",
      "   ",
      "not-a-url",
      "http://gwrk.gforge.ai",
      "http://example.com:8080",
      "http://192.168.1.25:18790",
      "https://user:secret-pass@gwrk.gforge.ai",
      "https://gwrk_tok_canary_secret@gwrk.gforge.ai",
      "http://user@localhost:18790",
      "https://gwrk.gforge.ai/portal",
      "https://gwrk.gforge.ai/?token=secret",
      "https://gwrk.gforge.ai/#home",
      " https://gwrk.gforge.ai ",
      "https://gwrk.gforge.ai\n",
      "https://gwrk.gforge.ai\r\n",
      "https://gwrk.gforge.ai\t",
      "https://gwrk.gforge.ai\u0000",
      "javascript:alert(1)",
      "ftp://gwrk.gforge.ai",
      "file:///etc/passwd",
    ];

    for (const badOrigin of unsafeOrigins) {
      expect(mod.normalizePortalOrigin(badOrigin)).toBeNull();
      expect(mod.buildPortfolioUrl(badOrigin)).toBeNull();
      expect(mod.buildProjectOverviewUrl(badOrigin, "gwrk")).toBeNull();
      expect(mod.buildInitiativesUrl(badOrigin, "gwrk")).toBeNull();
      expect(
        mod.buildInitiativeDetailUrl(badOrigin, "gwrk", "058-portal"),
      ).toBeNull();
      expect(mod.buildPlanUrl(badOrigin, "gwrk")).toBeNull();
      expect(mod.buildDecisionsUrl(badOrigin, "gwrk")).toBeNull();
      expect(mod.buildSignalsUrl(badOrigin, "gwrk")).toBeNull();
    }

    // Reject private repo slugs, traversal segments, and malformed project slugs
    const unsafeSlugs = [
      "",
      "org/private-secret-repo",
      "../escape",
      "proj..traversal",
      "proj/sub",
      "proj\\sub",
      ".hidden",
      "-leading-dash",
      "_leading-under",
      "a".repeat(65),
      "slug with spaces",
      "gwrk?token=secret",
    ];

    for (const badSlug of unsafeSlugs) {
      expect(mod.isValidPortalProjectSlug(badSlug)).toBe(false);
      expect(
        mod.buildProjectOverviewUrl("https://gwrk.gforge.ai", badSlug),
      ).toBeNull();
      expect(
        mod.buildInitiativesUrl("https://gwrk.gforge.ai", badSlug),
      ).toBeNull();
      expect(
        mod.buildInitiativeDetailUrl(
          "https://gwrk.gforge.ai",
          badSlug,
          "058-portal",
        ),
      ).toBeNull();
      expect(mod.buildPlanUrl("https://gwrk.gforge.ai", badSlug)).toBeNull();
      expect(
        mod.buildDecisionsUrl("https://gwrk.gforge.ai", badSlug),
      ).toBeNull();
      expect(
        mod.buildSignalsUrl("https://gwrk.gforge.ai", badSlug),
      ).toBeNull();
    }

    // Reject malformed required initiative IDs
    for (const badInitiative of [
      "",
      "../058",
      "058/phase-01",
      "058.dot",
      "-058-dash",
      "a".repeat(129),
      "058?token=secret",
    ]) {
      expect(mod.isValidPortalInitiativeId(badInitiative)).toBe(false);
      expect(
        mod.buildInitiativeDetailUrl(
          "https://gwrk.gforge.ai",
          "gwrk",
          badInitiative,
        ),
      ).toBeNull();
    }
  });

  it("FR-001: omits invalid optional phase, run, and status query params cleanly", async () => {
    const mod = await loadDeepLinks();

    expect(mod.isValidPortalProjectSlug("gwrk")).toBe(true);
    expect(mod.isValidPortalProjectSlug("alpha.1_beta-2")).toBe(true);
    expect(mod.isValidPortalInitiativeId("058-portal_v1")).toBe(true);
    expect(mod.isValidPortalPhaseId("phase-01")).toBe(true);
    expect(mod.isValidPortalPhaseId("../phase-01")).toBe(false);
    expect(mod.isValidPortalPhaseId("058/phase-01")).toBe(false);
    expect(mod.isValidPortalPhaseId("phase.01")).toBe(false);
    expect(mod.isValidPortalPhaseId("a".repeat(65))).toBe(false);

    expect(mod.isValidPortalRunId(1)).toBe(true);
    expect(mod.isValidPortalRunId(14552)).toBe(true);
    expect(mod.isValidPortalRunId("9999999999999999")).toBe(true);
    expect(mod.isValidPortalRunId(0)).toBe(false);
    expect(mod.isValidPortalRunId(-7)).toBe(false);
    expect(mod.isValidPortalRunId(1.5)).toBe(false);
    expect(mod.isValidPortalRunId(Number.NaN)).toBe(false);
    expect(mod.isValidPortalRunId("0")).toBe(false);
    expect(mod.isValidPortalRunId("01")).toBe(false);
    expect(mod.isValidPortalRunId("abc")).toBe(false);
    expect(mod.isValidPortalRunId("1".repeat(17))).toBe(false);

    // Invalid optional phase and run are omitted instead of throwing or polluting the URL
    expect(
      mod.buildInitiativeDetailUrl(
        "https://gwrk.gforge.ai",
        "gwrk",
        "058-portal",
        { phase: "../escape", run: "0" },
      ),
    ).toBe("https://gwrk.gforge.ai/?project=gwrk&initiative=058-portal");

    expect(
      mod.buildInitiativeDetailUrl(
        "https://gwrk.gforge.ai",
        "gwrk",
        "058-portal",
        { phase: "phase-02", run: -42 },
      ),
    ).toBe(
      "https://gwrk.gforge.ai/?project=gwrk&initiative=058-portal&phase=phase-02",
    );

    expect(
      mod.buildInitiativeDetailUrl(
        "https://gwrk.gforge.ai",
        "gwrk",
        "058-portal",
        { phase: "bad/phase", run: 77 },
      ),
    ).toBe(
      "https://gwrk.gforge.ai/?project=gwrk&initiative=058-portal&run=77",
    );

    // Invalid optional decision status is omitted cleanly
    expect(
      mod.buildDecisionsUrl("https://gwrk.gforge.ai", "gwrk", {
        status: "Superseded" as unknown as "Proposed",
      }),
    ).toBe("https://gwrk.gforge.ai/?project=gwrk&view=decisions");

    expect(
      mod.buildDecisionsUrl("https://gwrk.gforge.ai", "gwrk", {
        status: null,
      }),
    ).toBe("https://gwrk.gforge.ai/?project=gwrk&view=decisions");
  });
});
