/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import {
  extractGitHubOwner,
  normalizeGitHubOwner,
  parseGitHubRepoSlug,
} from "./github-org.js";

describe("github-org domain parsing", () => {
  it("normalizes valid lowercase GitHub owner names and rejects invalid ones", () => {
    expect(normalizeGitHubOwner("gforge-esc")).toBe("gforge-esc");
    expect(normalizeGitHubOwner("DGonzo")).toBe("dgonzo");
    expect(normalizeGitHubOwner("wisecodeai")).toBe("wisecodeai");
    expect(normalizeGitHubOwner("../evil")).toBeNull();
    expect(normalizeGitHubOwner("-leading")).toBeNull();
    expect(normalizeGitHubOwner("has/slash")).toBeNull();
    expect(normalizeGitHubOwner("")).toBeNull();
  });

  it("extracts owner and repo slug from slugs, HTTPS, SSH, and git+ssh remotes", () => {
    expect(extractGitHubOwner("gforge-esc/gwrk")).toBe("gforge-esc");
    expect(
      extractGitHubOwner("https://github.com/WiseCodeAI/daybook.git"),
    ).toBe("wisecodeai");
    expect(extractGitHubOwner("git@github.com:dgonzo/personal-app.git")).toBe(
      "dgonzo",
    );
    expect(
      extractGitHubOwner("ssh://git@github.com/gforge-esc/gwrk-plugins.git"),
    ).toBe("gforge-esc");
    expect(parseGitHubRepoSlug("git@github.com:WiseCodeAI/daybook.git")).toBe(
      "wisecodeai/daybook",
    );
  });

  it("rejects non-GitHub hosts, local paths, and malformed remotes", () => {
    expect(extractGitHubOwner("https://gitlab.com/org/repo.git")).toBeNull();
    expect(extractGitHubOwner("git@bitbucket.org:org/repo.git")).toBeNull();
    expect(extractGitHubOwner("/local/path/to/repo")).toBeNull();
    expect(extractGitHubOwner("https://github.com/../escape/repo")).toBeNull();
  });
});
