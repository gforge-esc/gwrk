/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

export const PORTAL_PROJECT_SLUG_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const PORTAL_INITIATIVE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
export const PORTAL_PHASE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const PORTAL_RUN_ID_PATTERN = /^[1-9][0-9]{0,15}$/;

export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]",
  "::1",
]);

export type PortalStageParam = "open" | "all";
export type PortalDecisionStatusParam = "Proposed" | "Decided";

export interface InitiativesLinkOptions {
  readonly stage?: PortalStageParam;
}

export interface InitiativeDetailLinkOptions {
  readonly phase?: string | null;
  readonly run?: string | number | null;
}

export interface DecisionsLinkOptions {
  readonly status?: PortalDecisionStatusParam | null;
}

function hasWhitespaceOrControlChar(value: string): boolean {
  if (/\s/.test(value)) return true;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function normalizePortalOrigin(origin?: string | null): string | null {
  if (typeof origin !== "string" || origin.length === 0) {
    return null;
  }
  if (hasWhitespaceOrControlChar(origin)) {
    return null;
  }
  if (origin.includes("@") || origin.includes("?") || origin.includes("#")) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return null;
  }

  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.origin === "null"
  ) {
    return null;
  }

  if (parsed.protocol === "https:") {
    return parsed.hostname.length > 0 ? parsed.origin : null;
  }

  if (parsed.protocol === "http:") {
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
      ? parsed.origin
      : null;
  }

  return null;
}

export function isValidPortalProjectSlug(slug: string): boolean {
  if (typeof slug !== "string") return false;
  if (slug.includes("..") || slug.includes("/") || slug.includes("\\")) {
    return false;
  }
  return PORTAL_PROJECT_SLUG_PATTERN.test(slug);
}

export function isValidPortalInitiativeId(initiativeId: string): boolean {
  if (typeof initiativeId !== "string") return false;
  return PORTAL_INITIATIVE_ID_PATTERN.test(initiativeId);
}

export function isValidPortalPhaseId(phaseId: string): boolean {
  if (typeof phaseId !== "string") return false;
  return PORTAL_PHASE_ID_PATTERN.test(phaseId);
}

export function isValidPortalRunId(runId: string | number): boolean {
  if (typeof runId === "number") {
    return (
      Number.isSafeInteger(runId) &&
      runId >= 1 &&
      PORTAL_RUN_ID_PATTERN.test(String(runId))
    );
  }
  if (typeof runId === "string") {
    return PORTAL_RUN_ID_PATTERN.test(runId);
  }
  return false;
}

export function buildPortfolioUrl(origin?: string | null): string | null {
  const normalized = normalizePortalOrigin(origin);
  if (!normalized) return null;
  const params = new URLSearchParams([["view", "portfolio"]]);
  return `${normalized}/?${params.toString()}`;
}

export function buildProjectOverviewUrl(
  origin: string | null | undefined,
  projectSlug: string,
): string | null {
  const normalized = normalizePortalOrigin(origin);
  if (!normalized || !isValidPortalProjectSlug(projectSlug)) return null;
  const params = new URLSearchParams([
    ["project", projectSlug],
    ["view", "overview"],
  ]);
  return `${normalized}/?${params.toString()}`;
}

export function buildInitiativesUrl(
  origin: string | null | undefined,
  projectSlug: string,
  options?: InitiativesLinkOptions,
): string | null {
  const normalized = normalizePortalOrigin(origin);
  if (!normalized || !isValidPortalProjectSlug(projectSlug)) return null;
  const stage: PortalStageParam = options?.stage === "all" ? "all" : "open";
  const params = new URLSearchParams([
    ["project", projectSlug],
    ["view", "initiatives"],
    ["stage", stage],
  ]);
  return `${normalized}/?${params.toString()}`;
}

export function buildInitiativeDetailUrl(
  origin: string | null | undefined,
  projectSlug: string,
  initiativeId: string,
  options?: InitiativeDetailLinkOptions,
): string | null {
  const normalized = normalizePortalOrigin(origin);
  if (
    !normalized ||
    !isValidPortalProjectSlug(projectSlug) ||
    !isValidPortalInitiativeId(initiativeId)
  ) {
    return null;
  }

  const params = new URLSearchParams([
    ["project", projectSlug],
    ["initiative", initiativeId],
  ]);

  if (
    typeof options?.phase === "string" &&
    isValidPortalPhaseId(options.phase)
  ) {
    params.set("phase", options.phase);
  }

  if (
    options?.run !== null &&
    options?.run !== undefined &&
    isValidPortalRunId(options.run)
  ) {
    params.set("run", String(options.run));
  }

  return `${normalized}/?${params.toString()}`;
}

export function buildPlanUrl(
  origin: string | null | undefined,
  projectSlug: string,
): string | null {
  const normalized = normalizePortalOrigin(origin);
  if (!normalized || !isValidPortalProjectSlug(projectSlug)) return null;
  const params = new URLSearchParams([
    ["project", projectSlug],
    ["view", "plan"],
  ]);
  return `${normalized}/?${params.toString()}`;
}

export function buildDecisionsUrl(
  origin: string | null | undefined,
  projectSlug: string,
  options?: DecisionsLinkOptions,
): string | null {
  const normalized = normalizePortalOrigin(origin);
  if (!normalized || !isValidPortalProjectSlug(projectSlug)) return null;
  const params = new URLSearchParams([
    ["project", projectSlug],
    ["view", "decisions"],
  ]);

  if (options?.status === "Proposed" || options?.status === "Decided") {
    params.set("status", options.status);
  }

  return `${normalized}/?${params.toString()}`;
}

export function buildSignalsUrl(
  origin: string | null | undefined,
  projectSlug: string,
): string | null {
  const normalized = normalizePortalOrigin(origin);
  if (!normalized || !isValidPortalProjectSlug(projectSlug)) return null;
  const params = new URLSearchParams([
    ["project", projectSlug],
    ["view", "signals"],
  ]);
  return `${normalized}/?${params.toString()}`;
}
