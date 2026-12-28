/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

const GITHUB_OWNER_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
const GITHUB_REPO_PATTERN = /^[a-z0-9_.-]+$/;

/**
 * Normalize and validate a GitHub organization or user owner name.
 */
export function normalizeGitHubOwner(raw: string): string | null {
  const normalized = raw.trim().toLowerCase();
  if (!normalized || !GITHUB_OWNER_PATTERN.test(normalized)) {
    return null;
  }
  return normalized;
}

/**
 * Parse a GitHub `owner/repo` slug or SSH/HTTPS remote URL into lowercase `owner/repo`.
 */
export function parseGitHubRepoSlug(repoOrRemote: string): string | null {
  const trimmed = repoOrRemote.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("\\")) {
    return null;
  }

  let pathPart: string | null = null;
  const sshScp = trimmed.match(
    /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i,
  );
  if (sshScp) {
    pathPart = `${sshScp[1]}/${sshScp[2]}`;
  } else if (trimmed.includes("://")) {
    const urlMatch = trimmed.match(
      /^(?:https|ssh):\/\/(?:[^@/]+@)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i,
    );
    if (!urlMatch) return null;
    pathPart = `${urlMatch[1]}/${urlMatch[2]}`;
  } else {
    const slugMatch = trimmed.match(/^([^/\s]+)\/([^/\s]+?)(?:\.git)?$/);
    if (!slugMatch) return null;
    pathPart = `${slugMatch[1]}/${slugMatch[2]}`;
  }

  const [rawOwner, rawRepo] = pathPart.split("/");
  if (!rawOwner || !rawRepo) return null;
  const owner = normalizeGitHubOwner(rawOwner);
  const repo = rawRepo.toLowerCase();
  if (
    !owner ||
    repo === "." ||
    repo === ".." ||
    !GITHUB_REPO_PATTERN.test(repo)
  ) {
    return null;
  }
  return `${owner}/${repo}`;
}

/**
 * Extract the validated lowercase GitHub owner/org from a repo slug or remote URL.
 */
export function extractGitHubOwner(repoOrRemote: string): string | null {
  const slug = parseGitHubRepoSlug(repoOrRemote);
  if (!slug) return null;
  return slug.split("/")[0] ?? null;
}
