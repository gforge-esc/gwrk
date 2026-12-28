/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { parseGitHubRepoSlug } from "./github-org.js";

export interface GitHubDeepLinksInput {
  remoteUrl: string;
  branch: string;
  featureId: string;
  prNumber?: number;
}

export interface GitHubDeepLinks {
  repoUrl: string;
  prUrl?: string;
  prFilesUrl?: string;
  specUrl: string;
  planUrl: string;
}

function encodeBranchRef(branch: string): string {
  return encodeURIComponent(branch);
}

/**
 * Build canonical HTTPS GitHub deep links compatible with GitHub iOS Universal Links.
 */
export function buildGitHubDeepLinks(
  input: GitHubDeepLinksInput,
): GitHubDeepLinks {
  const slug = parseGitHubRepoSlug(input.remoteUrl);
  if (!slug) {
    throw new Error(
      "Cannot build GitHub deep links: invalid repository remote",
    );
  }
  const repoUrl = `https://github.com/${slug}`;
  const ref = encodeBranchRef(input.branch.trim() || "develop");
  const feature = encodeURIComponent(input.featureId.trim());
  const prUrl =
    input.prNumber !== undefined && input.prNumber > 0
      ? `${repoUrl}/pull/${input.prNumber}`
      : undefined;
  const prFilesUrl = prUrl ? `${prUrl}/files` : undefined;

  return {
    repoUrl,
    ...(prUrl ? { prUrl } : {}),
    ...(prFilesUrl ? { prFilesUrl } : {}),
    specUrl: `${repoUrl}/blob/${ref}/specs/${feature}/spec.md`,
    planUrl: `${repoUrl}/blob/${ref}/specs/${feature}/plan.md`,
  };
}
