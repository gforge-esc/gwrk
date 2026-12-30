/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  architectureViolations,
  inspectArchitectureSource,
} from "../tests/helpers/architecture-boundary.js";
import { GwrkConfigSchema } from "./utils/config.js";

describe("FR-012 / TR-012: Hexagonal boundaries for Feature 057 domain and remote HTTP adapter", () => {
  it("TR-012 TC-004 keeps src/domain/plan-api.ts pure and exported from src/domain/index.ts", async () => {
    const filePath = path.resolve("src/domain/plan-api.ts");
    expect(fs.existsSync(filePath), "src/domain/plan-api.ts must exist").toBe(
      true,
    );
    const source = fs.readFileSync(filePath, "utf-8");

    expect(architectureViolations("domain/plan-api.ts", source)).toEqual([]);
    expect(
      architectureViolations("domain/plan-api.ts", `${source}\nDate.now();`),
    ).toContain("domain/plan-api.ts -> ambient:Date.now");
    expect(
      architectureViolations(
        "domain/plan-api.ts",
        `${source}\nimport fs from "node:fs";`,
      ),
    ).toContain("domain/plan-api.ts -> package:node:fs");
    expect(
      architectureViolations(
        "domain/plan-api.ts",
        `${source}\nimport fastify from "fastify";`,
      ),
    ).toContain("domain/plan-api.ts -> package:fastify");

    const domain = await import("./domain/index.js");
    expect(Object.keys(domain)).toEqual(
      expect.arrayContaining([
        "ProjectsResponseSchema",
        "PlanFeaturesResponseSchema",
        "PlanFeatureDetailResponseSchema",
        "DecisionsResponseSchema",
        "RunsListResponseSchema",
        "PostRunRequestSchema",
        "sanitizeNotifyPayloadForPolicy",
      ]),
    );
  });

  it("TR-012 TC-004 keeps src/domain/slack-delivery.ts and src/domain/auth-policy.ts pure", () => {
    for (const rel of ["domain/slack-delivery.ts", "domain/auth-policy.ts"]) {
      const source = fs.readFileSync(path.resolve("src", rel), "utf-8");
      expect(architectureViolations(rel, source)).toEqual([]);
    }
  });

  it.skip("TR-012 TC-004 restricts src/adapters/http/remote-client.ts to domain and ports imports only", () => {
    const filePath = path.resolve("src/adapters/http/remote-client.ts");
    expect(
      fs.existsSync(filePath),
      "src/adapters/http/remote-client.ts must exist",
    ).toBe(true);
    const source = fs.readFileSync(filePath, "utf-8");

    expect(
      architectureViolations("adapters/http/remote-client.ts", source),
    ).toEqual([]);

    const { imports } = inspectArchitectureSource(
      "adapters/http/remote-client.ts",
      source,
    );
    for (const entry of imports) {
      expect(entry.specifier, "no dynamic non-literal imports").not.toBeNull();
      const spec = entry.specifier ?? "";
      const isAllowed =
        spec.startsWith("../../domain/") || spec.startsWith("../../ports/");
      expect(
        isAllowed,
        `remote-client.ts may import only domain/ or ports/, found: ${spec}`,
      ).toBe(true);
    }
  });

  it.skip("TR-012 FR-009 extends GwrkConfigSchema.server with optional remote client fields", () => {
    const parsed = GwrkConfigSchema.parse({
      project: { name: "remote-test" },
      server: {
        port: 18790,
        host: "localhost",
        remoteUrl: "https://gwrk.gforge.ai",
        credentialFile: "/Users/test/.gwrk/cred",
        credentialOrigin: "https://gwrk.gforge.ai",
      },
    });

    expect(parsed.server.remoteUrl).toBe("https://gwrk.gforge.ai");
    expect(parsed.server.credentialFile).toBe("/Users/test/.gwrk/cred");
    expect(parsed.server.credentialOrigin).toBe("https://gwrk.gforge.ai");
  });
});
