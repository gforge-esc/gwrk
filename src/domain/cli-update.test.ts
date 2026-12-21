/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import {
  newerRelease,
  parseLatestRelease,
  shouldCheckForUpdate,
} from "./cli-update.js";

function release(version: string) {
  const tag = `cli-v${version}`;
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    assets: [
      `gwrk-${tag}.tgz`,
      `gwrk-${tag}.tgz.sha256`,
      "release-manifest.json",
    ].map((name) => ({ name, state: "uploaded" })),
  };
}

describe("workstation update policy", () => {
  it.each([
    ["1.6.0-beta.9", "1.6.0-beta.11", true],
    ["1.6.0-beta.11", "1.6.0-beta.9", false],
    ["1.6.0-beta.11", "1.6.0", true],
    ["1.6.0", "1.6.0-beta.12", false],
    ["1.6.0", "1.7.0-beta.1", true],
    ["1.6.0", "1.6.0", false],
  ])("compares %s with promoted %s", (current, latest, expected) => {
    expect(newerRelease(current, parseLatestRelease(release(latest)))).toBe(
      expected,
    );
  });

  it("rejects incomplete, draft, prerelease and unsupported release metadata", () => {
    for (const value of [
      { ...release("1.6.0-beta.12"), assets: [] },
      { ...release("1.6.0-beta.12"), draft: true },
      { ...release("1.6.0-beta.12"), prerelease: true },
      release("1.6.0-alpha.1"),
      release("../../bad"),
    ])
      expect(() => parseLatestRelease(value)).toThrow();
  });

  it("only checks automatically for interactive human CLI invocations", () => {
    const input = { interactive: true, args: ["status"], env: {} };
    expect(shouldCheckForUpdate(input)).toBe(true);
    expect(shouldCheckForUpdate({ ...input, interactive: false })).toBe(false);
    for (const args of [
      ["update"],
      ["server", "start"],
      ["--agent", "status"],
      ["--format", "json", "status"],
    ]) {
      expect(shouldCheckForUpdate({ ...input, args })).toBe(false);
    }
    for (const env of [
      { GWRK_NO_UPDATE_CHECK: "1" },
      { GWRK_AGENT: "1" },
      { CI: "true" },
      { GWRK_RUNTIME_DIR: "/run/gwrk" },
    ]) {
      expect(shouldCheckForUpdate({ ...input, env })).toBe(false);
    }
  });
});
