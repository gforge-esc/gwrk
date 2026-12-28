/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import { buildGitHubDeepLinks } from "./github-links.js";

describe("buildGitHubDeepLinks (054 TR-002)", () => {
  it("normalizes SSH and HTTPS remotes into canonical GitHub iOS HTTPS deep links", () => {
    const ssh = buildGitHubDeepLinks({
      remoteUrl: "git@github.com:gforge-esc/gwrk.git",
      branch: "feat/054-feature-implementation-report",
      featureId: "054-feature-implementation-report",
      prNumber: 320,
    });
    expect(ssh).toEqual({
      repoUrl: "https://github.com/gforge-esc/gwrk",
      prUrl: "https://github.com/gforge-esc/gwrk/pull/320",
      prFilesUrl: "https://github.com/gforge-esc/gwrk/pull/320/files",
      specUrl:
        "https://github.com/gforge-esc/gwrk/blob/feat%2F054-feature-implementation-report/specs/054-feature-implementation-report/spec.md",
      planUrl:
        "https://github.com/gforge-esc/gwrk/blob/feat%2F054-feature-implementation-report/specs/054-feature-implementation-report/plan.md",
    });

    const https = buildGitHubDeepLinks({
      remoteUrl: "https://github.com/WiseCodeAI/daybook.git",
      branch: "codex/feat-1",
      featureId: "012-sync",
    });
    expect(https.repoUrl).toBe("https://github.com/wisecodeai/daybook");
    expect(https.prUrl).toBeUndefined();
    expect(https.prFilesUrl).toBeUndefined();
    expect(https.specUrl).toBe(
      "https://github.com/wisecodeai/daybook/blob/codex%2Ffeat-1/specs/012-sync/spec.md",
    );
  });

  it("rejects non-GitHub remotes and local filesystem paths with the contract error message", () => {
    for (const remoteUrl of [
      "/Users/gonzo/Code/gwrk",
      "https://gitlab.com/org/repo.git",
      "not a url",
    ]) {
      expect(() =>
        buildGitHubDeepLinks({
          remoteUrl,
          branch: "develop",
          featureId: "054-feature-implementation-report",
        }),
      ).toThrow("Cannot build GitHub deep links: invalid repository remote");
    }
  });
});
