/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../cli.js";
import pkg from "../../package.json" with { type: "json" };
import { installWorkstationRelease, readLatestRelease } from "../adapters/release/workstation-update.js";

vi.mock("../adapters/release/workstation-update.js", () => ({
  installWorkstationRelease: vi.fn(async () => {}),
  readLatestRelease: vi.fn(async () => ({ version: "99.0.0", tag: "cli-v99.0.0", archiveName: "gwrk-cli-v99.0.0.tgz" })),
  updateNotice: vi.fn(),
}));

async function invoke(args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(args, { stdout: chunk => { stdout += chunk; }, stderr: chunk => { stderr += chunk; } });
  return { stdout, stderr, code };
}

describe("gwrk update CLI", () => {
  beforeEach(() => vi.clearAllMocks());

  it("advertises update in root and command help", async () => {
    expect((await invoke(["--help"])).stdout).toMatch(/^\s+update\s+/m);
    const result = await invoke(["update", "--help"]);
    expect(result.stdout).toContain("--check");
    expect(result.stdout).toContain("GWRK_NO_UPDATE_CHECK=1");
  });

  it("checks globally without installing and emits JSON and an exit signal", async () => {
    const result = await invoke(["--format", "json", "update", "--check"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ latest: "99.0.0", available: true, updated: false });
    expect(result.stderr).toContain("[exit:0");
    expect(installWorkstationRelease).not.toHaveBeenCalled();
  });

  it("only updates on the explicit mutation command", async () => {
    const result = await invoke(["update"]);
    expect(result.code).toBe(0);
    expect(installWorkstationRelease).toHaveBeenCalledOnce();
    expect(result.stdout).toContain("Updated gwrk");
  });

  it.each([["update"], ["update", "--check"]])("shows the GitHub lookup as a step: %s %s", async (...args) => {
    const result = await invoke(args.filter(Boolean));
    expect(result.stderr).toMatch(/✓ Checking GitHub for the latest release \(\d+\.\ds\)/);
  });

  it("shows install steps on stderr and reports a cancelled update", async () => {
    vi.mocked(installWorkstationRelease).mockImplementationOnce(async (_current, _release, options) => {
      await options?.step?.("Downloading", async () => {});
      throw Object.assign(new Error("Update cancelled."), { exitCode: 130 });
    });
    const result = await invoke(["--format", "json", "update"]);
    expect(result.stderr).toMatch(/✓ Downloading \(\d+\.\ds\)/);
    expect(result.stderr).toContain("[exit:130");
    expect(result.stdout).toBe("");
  });

  it("repairs the currently promoted version on explicit request", async () => {
    vi.mocked(readLatestRelease).mockResolvedValueOnce({ version: pkg.version, tag: `cli-v${pkg.version}`, archiveName: `gwrk-cli-v${pkg.version}.tgz` });
    const result = await invoke(["update", "--repair"]);
    expect(result.code).toBe(0);
    expect(installWorkstationRelease).toHaveBeenCalledWith(pkg.version, expect.objectContaining({ version: pkg.version }), expect.objectContaining({ repair: true }));
    expect(result.stdout).toContain("Repaired gwrk");
  });

  it("rejects --check and --repair together", async () => {
    const result = await invoke(["update", "--check", "--repair"]);
    expect(result.code).toBe(2);
    expect(installWorkstationRelease).not.toHaveBeenCalled();
  });

  it("returns a nonzero signal when release lookup fails", async () => {
    vi.mocked(readLatestRelease).mockRejectedValueOnce(new Error("offline"));
    const result = await invoke(["update", "--check"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("offline");
    expect(result.stderr).toContain("[exit:1");
  });
});
