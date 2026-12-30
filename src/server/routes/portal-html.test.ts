/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  DecisionsResponseSchema,
  PlanFeatureDetailResponseSchema,
  PlanFeaturesResponseSchema,
  PlanVerifyResponseSchema,
  PlanWavesResponseSchema,
  ProjectsResponseSchema,
  RunDetailResponseSchema,
  RunsListResponseSchema,
} from "../../domain/plan-api.js";
import { LOGIN_ENTRY } from "./portal-html.js";

type Listener = (event: FakeEvent) => void;

interface FakeEvent {
  type: string;
  key?: string;
  target: FakeElement;
  defaultPrevented: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

class FakeElement {
  id: string;
  textContent: string;
  disabled: boolean;
  style: Record<string, string>;
  content = "";
  onclick: ((ev: FakeEvent) => void) | null = null;
  attributes: Map<string, string>;
  listeners: Map<string, Listener[]>;
  focused = false;

  constructor(
    id: string,
    opts: {
      textContent?: string;
      disabled?: boolean;
      display?: string;
      attrs?: Record<string, string>;
    } = {},
  ) {
    this.id = id;
    this.textContent = opts.textContent ?? "";
    this.disabled = opts.disabled ?? false;
    this.style = opts.display ? { display: opts.display } : {};
    this.attributes = new Map(Object.entries(opts.attrs ?? {}));
    this.listeners = new Map();
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  focus(): void {
    this.focused = true;
  }

  closest(_selector: string): FakeElement | null {
    return null;
  }

  click(): FakeEvent {
    const ev: FakeEvent = {
      type: "click",
      target: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    if (this.disabled) return ev;
    if (typeof this.onclick === "function") {
      this.onclick(ev);
    }
    for (const listener of this.listeners.get("click") ?? []) {
      listener(ev);
    }
    return ev;
  }
}

interface FetchCall {
  url: string;
  init?: RequestInit;
}

type FetchHandler = (
  url: string,
  init?: RequestInit,
) => Promise<{
  status: number;
  ok?: boolean;
  headers?: { get(name: string): string | null };
  json: () => Promise<unknown>;
  text: () => Promise<string>;
}>;

function extractMainScript(html: string): string {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    (m) => m[1],
  );
  const main = scripts.find(
    (src) => src.includes("checkSession") && src.includes("performLogout"),
  );
  if (!main) {
    throw new Error("Could not find main portal <script> inside LOGIN_ENTRY");
  }
  return main;
}

function makeResponse(
  status: number,
  body: unknown,
  opts: { rawText?: string; isJson?: boolean } = {},
) {
  const isJson = opts.isJson ?? true;
  const rawText =
    opts.rawText ?? (typeof body === "string" ? body : JSON.stringify(body));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "content-type"
          ? isJson
            ? "application/json"
            : "text/html"
          : null,
    },
    json: async () => {
      if (!isJson) {
        throw new SyntaxError(
          "Unexpected token '<', \"<html>...\" is not valid JSON",
        );
      }
      return body;
    },
    text: async () => rawText,
  };
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function mountPortalScript(fetchHandler: FetchHandler) {
  const elements = new Map<string, FakeElement>();
  const register = (el: FakeElement) => {
    elements.set(el.id, el);
    return el;
  };

  const splashCurtain = register(
    new FakeElement("splash-curtain", { attrs: { "data-dismissed": "false" } }),
  );
  const splashEnterBtn = register(new FakeElement("splash-enter-btn"));
  const replaySplashBtn = register(new FakeElement("replay-splash-btn"));
  const replaySplashIcon = register(new FakeElement("replay-splash-icon"));
  const brandHomeLink = register(new FakeElement("brand-home-link"));
  const statusFile = register(
    new FakeElement("statusline-file", { textContent: "~/home.ts" }),
  );
  const statusUser = register(
    new FakeElement("statusline-user", { textContent: "guest@gwrk" }),
  );
  const statusMode = register(
    new FakeElement("statusline-mode", { textContent: "dark" }),
  );
  const themeToggle = register(
    new FakeElement("theme-toggle", { textContent: "DARK" }),
  );
  const headerSignin = register(
    new FakeElement("header-signin-link", {
      textContent: "Sign in with Google",
      attrs: { href: "/oauth2/start" },
    }),
  );
  const heroSignin = register(
    new FakeElement("hero-signin-link", {
      textContent: "Sign in with Google",
      attrs: { href: "/oauth2/start" },
    }),
  );
  const navSessionTab = register(
    new FakeElement("nav-session-tab", {
      display: "none",
      attrs: { "data-view-btn": "session", "data-active": "false" },
    }),
  );
  const portalLogoutBtn = register(
    new FakeElement("portal-logout-btn", {
      textContent: "Sign Out",
      disabled: true,
    }),
  );
  const portalAuthBadge = register(
    new FakeElement("portal-auth-badge", { textContent: "SESSION" }),
  );
  const sessionOut = register(
    new FakeElement("session-json-out", {
      textContent: "Checking /api/auth/session...",
    }),
  );
  const logoutOut = register(
    new FakeElement("logout-json-out", { textContent: "Ready." }),
  );
  const probeSessionBtn = register(new FakeElement("probe-session-btn"));

  const viewButtons = [
    new FakeElement("view-btn-home", {
      attrs: { "data-view-btn": "home", "data-active": "true" },
    }),
    new FakeElement("view-btn-foxtrot", {
      attrs: { "data-view-btn": "foxtrot", "data-active": "false" },
    }),
    new FakeElement("view-btn-guides", {
      attrs: { "data-view-btn": "guides", "data-active": "false" },
    }),
    new FakeElement("view-btn-api", {
      attrs: { "data-view-btn": "api", "data-active": "false" },
    }),
    navSessionTab,
  ];
  const viewPanels = [
    new FakeElement("view-home", {
      attrs: { "data-view-panel": "home", "data-active": "true" },
    }),
    new FakeElement("view-foxtrot", {
      attrs: { "data-view-panel": "foxtrot", "data-active": "false" },
    }),
    new FakeElement("view-guides", {
      attrs: { "data-view-panel": "guides", "data-active": "false" },
    }),
    new FakeElement("view-api", {
      attrs: { "data-view-panel": "api", "data-active": "false" },
    }),
    new FakeElement("view-session", {
      attrs: { "data-view-panel": "session", "data-active": "false" },
    }),
  ];

  const metaScheme = new FakeElement("meta-color-scheme");
  metaScheme.content = "light dark";
  const docListeners = new Map<string, Listener[]>();

  const fetchCalls: FetchCall[] = [];
  const unhandledRejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  const locationObj = { hash: "", pathname: "/" };
  const windowObj: Record<string, unknown> = {
    location: locationObj,
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    scrollTo: () => {},
    addEventListener: () => {},
  };

  const documentObj = {
    getElementById: (id: string) => elements.get(id) ?? null,
    querySelector: (selector: string) =>
      selector === 'meta[name="color-scheme"]' ? metaScheme : null,
    querySelectorAll: (selector: string) => {
      if (selector === "[data-view-btn]") return viewButtons;
      if (selector === "[data-view-panel]") return viewPanels;
      return [];
    },
    addEventListener: (type: string, listener: Listener) => {
      const list = docListeners.get(type) ?? [];
      list.push(listener);
      docListeners.set(type, list);
    },
  };

  const context = vm.createContext({
    window: windowObj,
    document: documentObj,
    history: {
      pushState: (_s: unknown, _t: string, url: string) => {
        locationObj.hash = url;
      },
      replaceState: (_s: unknown, _t: string, url: string) => {
        if (url.startsWith("#")) {
          locationObj.hash = url;
        }
      },
    },
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
    fetch: (url: string, init?: RequestInit) => {
      fetchCalls.push({ url, init });
      return fetchHandler(url, init);
    },
    JSON,
    Promise,
    Error,
    setTimeout,
    clearTimeout,
  });

  const scriptSource = extractMainScript(LOGIN_ENTRY);
  vm.runInContext(scriptSource, context);

  return {
    splashCurtain,
    splashEnterBtn,
    replaySplashBtn,
    replaySplashIcon,
    brandHomeLink,
    statusFile,
    statusUser,
    statusMode,
    themeToggle,
    headerSignin,
    heroSignin,
    navSessionTab,
    portalLogoutBtn,
    portalAuthBadge,
    sessionOut,
    logoutOut,
    probeSessionBtn,
    viewButtons,
    viewPanels,
    windowObj,
    fetchCalls,
    unhandledRejections,
    cleanup: () => {
      process.off("unhandledRejection", onUnhandled);
    },
    activeView: () =>
      viewPanels
        .find((p) => p.getAttribute("data-active") === "true")
        ?.getAttribute("data-view-panel") ?? null,
  };
}

describe("generated portal client script behavior (LOGIN_ENTRY)", () => {
  it("enters authenticated UI state on initial GET /api/auth/session 200", async () => {
    const portal = mountPortalScript(async (url) => {
      if (url === "/api/auth/session") {
        return makeResponse(200, {
          ok: true,
          expiresAt: "2026-11-26T00:00:00.000Z",
          csrfToken: "csrf-initial-1",
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    try {
      await flushAsync();
      expect(portal.navSessionTab.style.display).toBe("inline-flex");
      expect(portal.portalLogoutBtn.disabled).toBe(false);
      expect(portal.portalAuthBadge.textContent).toBe("AUTHENTICATED");
      expect(portal.statusUser.textContent).toBe("operator@gwrk");
      expect(portal.headerSignin.textContent).toBe("Session");
      expect(portal.headerSignin.getAttribute("href")).toBe("#session");
      expect(typeof portal.headerSignin.onclick).toBe("function");
      expect(portal.heroSignin.textContent).toBe("Open Session");
      expect(portal.heroSignin.getAttribute("href")).toBe("#session");
      expect(typeof portal.heroSignin.onclick).toBe("function");
      expect(portal.unhandledRejections).toEqual([]);
    } finally {
      portal.cleanup();
    }
  });

  it("preserves authenticated UI, csrfToken, and retry on 403 AUTH_CSRF_INVALID logout", async () => {
    let logoutAttempt = 0;
    const portal = mountPortalScript(async (url, init) => {
      if (url === "/api/auth/session") {
        return makeResponse(200, {
          ok: true,
          expiresAt: "2026-11-26T00:00:00.000Z",
          csrfToken: "csrf-token-403",
        });
      }
      if (url === "/api/auth/logout" && init?.method === "POST") {
        logoutAttempt += 1;
        if (logoutAttempt === 1) {
          return makeResponse(403, {
            ok: false,
            code: "AUTH_CSRF_INVALID",
            error: "Invalid CSRF token",
          });
        }
        return makeResponse(200, { ok: true, proxyCleared: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    try {
      await flushAsync();
      portal.navSessionTab.click();
      expect(portal.activeView()).toBe("session");

      portal.portalLogoutBtn.click();
      await flushAsync();

      expect(portal.navSessionTab.style.display).toBe("inline-flex");
      expect(portal.portalLogoutBtn.disabled).toBe(false);
      expect(portal.portalAuthBadge.textContent).toBe("AUTHENTICATED");
      expect(portal.statusUser.textContent).toBe("operator@gwrk");
      expect(portal.headerSignin.textContent).toBe("Session");
      expect(portal.heroSignin.textContent).toBe("Open Session");
      expect(portal.activeView()).toBe("session");
      expect(portal.logoutOut.textContent).toMatch(/403/);
      expect(portal.logoutOut.textContent).toMatch(
        /retry|failed|AUTH_CSRF_INVALID/i,
      );

      // Retrying logout still sends the preserved X-Gwrk-Csrf-Token header
      portal.portalLogoutBtn.click();
      await flushAsync();
      const postCalls = portal.fetchCalls.filter(
        (c) => c.url === "/api/auth/logout",
      );
      expect(postCalls).toHaveLength(2);
      expect(
        (postCalls[1].init?.headers as Record<string, string>)[
          "X-Gwrk-Csrf-Token"
        ],
      ).toBe("csrf-token-403");
      expect(portal.navSessionTab.style.display).toBe("none");
      expect(portal.portalLogoutBtn.disabled).toBe(true);
      expect(portal.unhandledRejections).toEqual([]);
    } finally {
      portal.cleanup();
    }
  });

  it.each([
    { status: 500, body: { ok: false, code: "INTERNAL_ERROR" } },
    { status: 503, body: { ok: false, code: "AUTH_DEPENDENCY_UNAVAILABLE" } },
    { status: 503, body: { ok: true, proxyCleared: false } },
  ])(
    "preserves authenticated UI and retryability when logout returns $status ($body)",
    async ({ status, body }) => {
      const portal = mountPortalScript(async (url, init) => {
        if (url === "/api/auth/session") {
          return makeResponse(200, {
            ok: true,
            expiresAt: "2026-11-26T00:00:00.000Z",
            csrfToken: `csrf-${status}`,
          });
        }
        if (url === "/api/auth/logout" && init?.method === "POST") {
          return makeResponse(status, body);
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });
      try {
        await flushAsync();
        portal.navSessionTab.click();
        portal.portalLogoutBtn.click();
        await flushAsync();

        expect(portal.navSessionTab.style.display).toBe("inline-flex");
        expect(portal.portalLogoutBtn.disabled).toBe(false);
        expect(portal.portalAuthBadge.textContent).toBe("AUTHENTICATED");
        expect(portal.statusUser.textContent).toBe("operator@gwrk");
        expect(portal.headerSignin.textContent).toBe("Session");
        expect(portal.heroSignin.textContent).toBe("Open Session");
        expect(portal.activeView()).toBe("session");
        expect(portal.logoutOut.textContent).toContain(`HTTP ${status}`);
        expect(portal.logoutOut.textContent).toMatch(/retry|failed/i);
        expect(portal.unhandledRejections).toEqual([]);
      } finally {
        portal.cleanup();
      }
    },
  );

  it("handles non-JSON 502 error body on logout without clearing UI or throwing", async () => {
    const portal = mountPortalScript(async (url, init) => {
      if (url === "/api/auth/session") {
        return makeResponse(200, {
          ok: true,
          expiresAt: "2026-11-26T00:00:00.000Z",
          csrfToken: "csrf-502",
        });
      }
      if (url === "/api/auth/logout" && init?.method === "POST") {
        return makeResponse(502, "<html><body>502 Bad Gateway</body></html>", {
          isJson: false,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    try {
      await flushAsync();
      portal.navSessionTab.click();
      portal.portalLogoutBtn.click();
      await flushAsync();

      expect(portal.navSessionTab.style.display).toBe("inline-flex");
      expect(portal.portalLogoutBtn.disabled).toBe(false);
      expect(portal.portalAuthBadge.textContent).toBe("AUTHENTICATED");
      expect(portal.statusUser.textContent).toBe("operator@gwrk");
      expect(portal.activeView()).toBe("session");
      expect(portal.logoutOut.textContent).toMatch(/502|Bad Gateway|failed/i);
      expect(portal.unhandledRejections).toEqual([]);
    } finally {
      portal.cleanup();
    }
  });

  it("handles fetch network failure on logout without clearing UI or unhandled rejection", async () => {
    const portal = mountPortalScript(async (url, init) => {
      if (url === "/api/auth/session") {
        return makeResponse(200, {
          ok: true,
          expiresAt: "2026-11-26T00:00:00.000Z",
          csrfToken: "csrf-net",
        });
      }
      if (url === "/api/auth/logout" && init?.method === "POST") {
        throw new Error("network down");
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    try {
      await flushAsync();
      portal.navSessionTab.click();
      portal.portalLogoutBtn.click();
      await flushAsync();

      expect(portal.navSessionTab.style.display).toBe("inline-flex");
      expect(portal.portalLogoutBtn.disabled).toBe(false);
      expect(portal.portalAuthBadge.textContent).toBe("AUTHENTICATED");
      expect(portal.statusUser.textContent).toBe("operator@gwrk");
      expect(portal.activeView()).toBe("session");
      expect(portal.logoutOut.textContent).toMatch(
        /network down|failed|retry/i,
      );
      expect(portal.unhandledRejections).toEqual([]);
    } finally {
      portal.cleanup();
    }
  });

  it("on 401 logout, clears UI only when independent GET /api/auth/session confirms 401", async () => {
    let sessionCall = 0;
    const portal = mountPortalScript(async (url, init) => {
      if (url === "/api/auth/session") {
        sessionCall += 1;
        if (sessionCall === 1) {
          return makeResponse(200, {
            ok: true,
            expiresAt: "2026-11-26T00:00:00.000Z",
            csrfToken: "csrf-401-revoked",
          });
        }
        return makeResponse(401, { ok: false, code: "AUTH_SESSION_REVOKED" });
      }
      if (url === "/api/auth/logout" && init?.method === "POST") {
        return makeResponse(401, { ok: false, code: "AUTH_SESSION_REVOKED" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    try {
      await flushAsync();
      portal.navSessionTab.click();
      portal.portalLogoutBtn.click();
      await flushAsync();

      expect(sessionCall).toBe(2);
      expect(portal.navSessionTab.style.display).toBe("none");
      expect(portal.portalLogoutBtn.disabled).toBe(true);
      expect(portal.portalAuthBadge.textContent).toBe("UNAUTHENTICATED");
      expect(portal.statusUser.textContent).toBe("guest@gwrk");
      expect(portal.headerSignin.textContent).toBe("Sign in with Google");
      expect(portal.headerSignin.getAttribute("href")).toBe("/oauth2/start");
      expect(portal.headerSignin.onclick).toBeNull();
      expect(portal.heroSignin.textContent).toBe("Sign in with Google");
      expect(portal.heroSignin.getAttribute("href")).toBe("/oauth2/start");
      expect(portal.heroSignin.onclick).toBeNull();
      expect(portal.activeView()).toBe("home");

      // Subsequent click does not fire logout since csrfToken was cleared
      const countBefore = portal.fetchCalls.length;
      portal.portalLogoutBtn.click();
      await flushAsync();
      expect(portal.fetchCalls.length).toBe(countBefore);
      expect(portal.unhandledRejections).toEqual([]);
    } finally {
      portal.cleanup();
    }
  });

  it("on 401 logout, preserves authenticated UI and updates csrfToken if independent GET /api/auth/session returns 200", async () => {
    let sessionCall = 0;
    let logoutCall = 0;
    const portal = mountPortalScript(async (url, init) => {
      if (url === "/api/auth/session") {
        sessionCall += 1;
        return makeResponse(200, {
          ok: true,
          expiresAt: "2026-11-26T00:00:00.000Z",
          csrfToken: sessionCall === 1 ? "csrf-stale" : "csrf-refreshed-200",
        });
      }
      if (url === "/api/auth/logout" && init?.method === "POST") {
        logoutCall += 1;
        if (logoutCall === 1) {
          return makeResponse(401, { ok: false, code: "AUTH_REQUIRED" });
        }
        return makeResponse(200, { ok: true, proxyCleared: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    try {
      await flushAsync();
      portal.navSessionTab.click();
      portal.portalLogoutBtn.click();
      await flushAsync();

      expect(sessionCall).toBe(2);
      expect(portal.navSessionTab.style.display).toBe("inline-flex");
      expect(portal.portalLogoutBtn.disabled).toBe(false);
      expect(portal.portalAuthBadge.textContent).toBe("AUTHENTICATED");
      expect(portal.statusUser.textContent).toBe("operator@gwrk");
      expect(portal.activeView()).toBe("session");

      // Retry uses the refreshed csrfToken from the independent session check
      portal.portalLogoutBtn.click();
      await flushAsync();
      const postCalls = portal.fetchCalls.filter(
        (c) => c.url === "/api/auth/logout",
      );
      expect(postCalls).toHaveLength(2);
      expect(
        (postCalls[1].init?.headers as Record<string, string>)[
          "X-Gwrk-Csrf-Token"
        ],
      ).toBe("csrf-refreshed-200");
      expect(portal.navSessionTab.style.display).toBe("none");
      expect(portal.unhandledRejections).toEqual([]);
    } finally {
      portal.cleanup();
    }
  });

  it("clears authenticated UI and switches to home on confirmed 200 logout", async () => {
    const portal = mountPortalScript(async (url, init) => {
      if (url === "/api/auth/session") {
        return makeResponse(200, {
          ok: true,
          expiresAt: "2026-11-26T00:00:00.000Z",
          csrfToken: "csrf-confirmed",
        });
      }
      if (url === "/api/auth/logout" && init?.method === "POST") {
        return makeResponse(200, { ok: true, proxyCleared: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    try {
      await flushAsync();
      portal.navSessionTab.click();
      expect(portal.activeView()).toBe("session");

      portal.portalLogoutBtn.click();
      await flushAsync();

      expect(portal.navSessionTab.style.display).toBe("none");
      expect(portal.portalLogoutBtn.disabled).toBe(true);
      expect(portal.statusUser.textContent).toBe("guest@gwrk");
      expect(portal.headerSignin.textContent).toBe("Sign in with Google");
      expect(portal.headerSignin.getAttribute("href")).toBe("/oauth2/start");
      expect(portal.headerSignin.onclick).toBeNull();
      expect(portal.heroSignin.textContent).toBe("Sign in with Google");
      expect(portal.heroSignin.getAttribute("href")).toBe("/oauth2/start");
      expect(portal.heroSignin.onclick).toBeNull();
      expect(portal.portalAuthBadge.textContent).toBe("UNAUTHENTICATED");
      expect(portal.activeView()).toBe("home");
      expect(portal.logoutOut.textContent).toContain("HTTP 200");
      expect(portal.unhandledRejections).toEqual([]);
    } finally {
      portal.cleanup();
    }
  });

  it("ignores duplicate clicks while a logout request is already in-flight", async () => {
    let resolveLogout!: (value: ReturnType<typeof makeResponse>) => void;
    const portal = mountPortalScript(async (url, init) => {
      if (url === "/api/auth/session") {
        return makeResponse(200, {
          ok: true,
          expiresAt: "2026-11-26T00:00:00.000Z",
          csrfToken: "csrf-inflight",
        });
      }
      if (url === "/api/auth/logout" && init?.method === "POST") {
        return new Promise((resolve) => {
          resolveLogout = resolve;
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    try {
      await flushAsync();
      portal.navSessionTab.click();
      portal.portalLogoutBtn.click();
      portal.portalLogoutBtn.click();
      await flushAsync();

      const postCalls = portal.fetchCalls.filter(
        (c) => c.url === "/api/auth/logout",
      );
      expect(postCalls).toHaveLength(1);

      resolveLogout(makeResponse(500, { ok: false, code: "INTERNAL_ERROR" }));
      await flushAsync();
      expect(portal.portalLogoutBtn.disabled).toBe(false);
      expect(portal.unhandledRejections).toEqual([]);
    } finally {
      portal.cleanup();
    }
  });
});

describe("generated portal HTML API wire-contract integrity (LOGIN_ENTRY)", () => {
  it("preserves exact dispatch curl example with projectId from docs/site/api-reference.md", () => {
    const apiRef = readFileSync(
      path.resolve("docs/site/api-reference.md"),
      "utf-8",
    );
    expect(apiRef).toContain('"projectId":"my-project"');

    // Strip Sphinx Pygments spans to verify rendered text matches the documented curl JSON payload
    const plainText = LOGIN_ENTRY.replace(/<[^>]+>/g, "");
    expect(plainText).toContain(
      '{"projectId":"my-project","featureId":"001-my-feature","phaseId":"phase-01","backend":"agy"}',
    );
    expect(plainText).not.toContain('"workspaceId":"my-project"');
  });

  it("preserves exact OpenAPI wire identifiers without substituting workspaceId for projectId", () => {
    const rawOpenApi = readFileSync(
      path.resolve("docs/openapi/gwrk-openapi.yaml"),
      "utf-8",
    );
    const spec = parseYaml(rawOpenApi) as {
      components: { schemas: Record<string, unknown> };
    };

    const rawProjectIdCount = (rawOpenApi.match(/\bprojectId\b/g) ?? []).length;
    const rawWorkspaceIdCount = (rawOpenApi.match(/\bworkspaceId\b/g) ?? [])
      .length;
    expect(rawProjectIdCount).toBeGreaterThan(0);
    expect(rawWorkspaceIdCount).toBe(1);

    // Parameter table row for ProjectIdQuery
    expect(LOGIN_ENTRY).toContain("<tr><td><code>projectId</code></td>");
    expect(LOGIN_ENTRY).toContain("<tr><td><code>project</code></td>");

    // Raw YAML block inside OpenAPI view preserves source YAML verbatim
    const yamlMatch = LOGIN_ENTRY.match(
      /<summary class="oa-schema__summary"><code>Raw OpenAPI 3\.1 YAML \(docs\/openapi\/gwrk-openapi\.yaml\)<\/code><\/summary>\s*<pre class="oa-schema__pre"><code>([\s\S]*?)<\/code><\/pre>/,
    );
    expect(yamlMatch).not.toBeNull();
    expect(yamlMatch![1]).toContain("name: projectId");
    expect(yamlMatch![1]).toContain("projectId:\n          type: string");
    expect((yamlMatch![1].match(/\bprojectId\b/g) ?? []).length).toBe(
      rawProjectIdCount,
    );
    expect((yamlMatch![1].match(/\bworkspaceId\b/g) ?? []).length).toBe(
      rawWorkspaceIdCount,
    );

    // DispatchRequest JSON schema preserves both projectId and recipient.workspaceId
    const dispatchSchemaJson = JSON.stringify(
      spec.components.schemas.DispatchRequest,
      null,
      2,
    );
    expect(LOGIN_ENTRY).toContain(dispatchSchemaJson);

    // ADR-014 §2.2:37 table cell matches verbatim ADR-014 wording
    expect(LOGIN_ENTRY).toContain(
      "Atomically create or rotate credentials with project role bindings",
    );
  });

  it("includes Google OAuth login entry, reciprocal ecosystem links, and excludes real secrets, legacy prefixes, and unserved .html routes", () => {
    expect(LOGIN_ENTRY).toContain('href="/oauth2/start"');
    expect(LOGIN_ENTRY).toContain('href="https://github.com/gforge-esc/gwrk"');
    expect(LOGIN_ENTRY).toContain(
      'href="https://github.com/gforge-esc/gwrk/releases"',
    );
    expect(LOGIN_ENTRY).toContain(
      'href="https://github.com/gforge-esc/gwrk-plugins"',
    );
    expect(LOGIN_ENTRY).toContain(
      'href="https://github.com/gforge-esc/gwrk/blob/main/SUPPORT.md"',
    );
    expect(LOGIN_ENTRY).toContain('data-guide-target="getting-started"');
    expect(LOGIN_ENTRY).toContain('data-guide-target="agent-guide"');
    expect(LOGIN_ENTRY).not.toMatch(
      /CANARY|gwrk_ak_v1_|\bgwrk_v\d+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{8,}\b/,
    );
    expect(LOGIN_ENTRY).not.toMatch(
      /href="(?!https?:\/\/)[^"]*\.html(?:[#?][^"]*)?"/,
    );
    expect(LOGIN_ENTRY).not.toContain("/var/lib/gwrk/operator-keys/");
    expect(LOGIN_ENTRY).not.toContain("Cookie: __Host-gwrk_session");
  });
});

/* =========================================================================
 * Phase 3 (FR-008 / FR-009 / US-005 / US-006 / TR-008 / TR-009):
 * Full HTML-tree DOM harness parsing LOGIN_ENTRY inside Node vm
 * ========================================================================= */

const VOID_HTML_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const RAW_TEXT_HTML_TAGS = new Set(["script", "style"]);

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&apos;/gi, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function encodeHtmlText(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function encodeHtmlAttr(input: string): string {
  return encodeHtmlText(input).replace(/"/g, "&quot;");
}

interface DomEvent {
  type: string;
  key?: string;
  button?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  target: DomNode;
  currentTarget: DomNode | null;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

type DomListener = (event: DomEvent) => void;

class DomNode {
  readonly nodeType: number;
  parentNode: DomElement | null = null;

  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }

  get parentElement(): DomElement | null {
    return this.parentNode && this.parentNode.nodeType === 1
      ? this.parentNode
      : null;
  }
}

class DomText extends DomNode {
  data: string;

  constructor(data: string) {
    super(3);
    this.data = data;
  }

  get textContent(): string {
    return this.data;
  }

  set textContent(value: string) {
    this.data = String(value ?? "");
  }
}

class DomElement extends DomNode {
  readonly tagName: string;
  readonly nodeName: string;
  childNodes: DomNode[] = [];
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  listeners = new Map<string, DomListener[]>();
  onclick: ((ev: DomEvent) => void) | null = null;
  focused = false;
  private _value: string | null = null;

  constructor(tagName: string, nodeType = 1) {
    super(nodeType);
    this.tagName = tagName.toUpperCase();
    this.nodeName = this.tagName;
  }

  get children(): DomElement[] {
    return this.childNodes.filter(
      (n): n is DomElement => n instanceof DomElement,
    );
  }

  get firstChild(): DomNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): DomNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get firstElementChild(): DomElement | null {
    return this.children[0] ?? null;
  }

  get lastElementChild(): DomElement | null {
    const kids = this.children;
    return kids[kids.length - 1] ?? null;
  }

  get id(): string {
    return this.attributes.get("id") ?? "";
  }

  set id(value: string) {
    this.setAttribute("id", value);
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }

  set className(value: string) {
    this.setAttribute("class", value);
  }

  get classList() {
    const getTokens = () =>
      this.className
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
    const setTokens = (tokens: string[]) => {
      this.setAttribute("class", tokens.join(" "));
    };
    return {
      add: (...classes: string[]) => {
        const set = new Set(getTokens());
        for (const cls of classes) {
          if (cls) set.add(cls);
        }
        setTokens([...set]);
      },
      remove: (...classes: string[]) => {
        const removeSet = new Set(classes);
        setTokens(getTokens().filter((t) => !removeSet.has(t)));
      },
      contains: (cls: string) => getTokens().includes(cls),
      toggle: (cls: string, force?: boolean) => {
        const has = getTokens().includes(cls);
        const shouldHave = force ?? !has;
        if (shouldHave && !has) {
          setTokens([...getTokens(), cls]);
        } else if (!shouldHave && has) {
          setTokens(getTokens().filter((t) => t !== cls));
        }
        return shouldHave;
      },
    };
  }

  get dataset(): Record<string, string | undefined> {
    return new Proxy({} as Record<string, string | undefined>, {
      get: (_target, prop: string) => {
        const attr = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
        return this.attributes.get(attr);
      },
      set: (_target, prop: string, val: string) => {
        const attr = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
        this.setAttribute(attr, String(val));
        return true;
      },
    });
  }

  get href(): string {
    return this.attributes.get("href") ?? "";
  }

  set href(value: string) {
    this.setAttribute("href", value);
  }

  get type(): string {
    return this.attributes.get("type") ?? "";
  }

  set type(value: string) {
    this.setAttribute("type", value);
  }

  get name(): string {
    return this.attributes.get("name") ?? "";
  }

  set name(value: string) {
    this.setAttribute("name", value);
  }

  get content(): string {
    return this.attributes.get("content") ?? "";
  }

  set content(value: string) {
    this.setAttribute("content", value);
  }

  get disabled(): boolean {
    return this.attributes.has("disabled");
  }

  set disabled(value: boolean) {
    if (value) {
      this.attributes.set("disabled", "");
    } else {
      this.attributes.delete("disabled");
    }
  }

  get open(): boolean {
    return this.attributes.has("open");
  }

  set open(value: boolean) {
    if (value) {
      this.attributes.set("open", "");
    } else {
      this.attributes.delete("open");
    }
  }

  get hidden(): boolean {
    return this.attributes.has("hidden");
  }

  set hidden(value: boolean) {
    if (value) {
      this.attributes.set("hidden", "");
    } else {
      this.attributes.delete("hidden");
    }
  }

  get value(): string {
    if (this._value !== null) return this._value;
    return this.attributes.get("value") ?? "";
  }

  set value(val: string) {
    this._value = String(val ?? "");
  }

  get textContent(): string {
    return this.childNodes
      .map((child) =>
        child instanceof DomText
          ? child.data
          : child instanceof DomElement
            ? child.textContent
            : "",
      )
      .join("");
  }

  set textContent(value: string) {
    this.childNodes = [];
    const str = String(value ?? "");
    if (str.length > 0) {
      this.appendChild(new DomText(str));
    }
  }

  get innerText(): string {
    return this.textContent;
  }

  set innerText(value: string) {
    this.textContent = value;
  }

  get innerHTML(): string {
    return this.childNodes.map((child) => serializeDomNode(child)).join("");
  }

  set innerHTML(html: string) {
    this.childNodes = [];
    const parsed = parseHtmlNodes(String(html ?? ""));
    for (const child of parsed) {
      this.appendChild(child);
    }
  }

  getAttribute(name: string): string | null {
    const key = name.toLowerCase();
    return this.attributes.has(key) ? (this.attributes.get(key) ?? "") : null;
  }

  setAttribute(name: string, value: string): void {
    const key = name.toLowerCase();
    const str = String(value);
    this.attributes.set(key, str);
    if (key === "style") {
      for (const decl of str.split(";")) {
        const colonIdx = decl.indexOf(":");
        if (colonIdx === -1) continue;
        const prop = decl
          .slice(0, colonIdx)
          .trim()
          .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        const val = decl.slice(colonIdx + 1).trim();
        if (prop) this.style[prop] = val;
      }
    }
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name.toLowerCase());
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name.toLowerCase());
  }

  appendChild<T extends DomNode>(node: T): T {
    if (node instanceof DomElement && node.nodeType === 11) {
      const moving = [...node.childNodes];
      node.childNodes = [];
      for (const child of moving) {
        this.appendChild(child);
      }
      return node;
    }
    if (node.parentNode) {
      node.parentNode.removeChild(node);
    }
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }

  removeChild<T extends DomNode>(node: T): T {
    const idx = this.childNodes.indexOf(node);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      node.parentNode = null;
    }
    return node;
  }

  insertBefore<T extends DomNode>(node: T, refNode: DomNode | null): T {
    if (!refNode) return this.appendChild(node);
    const idx = this.childNodes.indexOf(refNode);
    if (idx === -1) return this.appendChild(node);
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.childNodes.splice(idx, 0, node);
    return node;
  }

  replaceChildren(...nodes: Array<DomNode | string>): void {
    this.childNodes = [];
    for (const item of nodes) {
      if (typeof item === "string") {
        this.appendChild(new DomText(item));
      } else {
        this.appendChild(item);
      }
    }
  }

  addEventListener(type: string, listener: DomListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: DomListener): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(listener);
    if (idx !== -1) list.splice(idx, 1);
  }

  matches(selector: string): boolean {
    return matchesSelectorList(this, selector);
  }

  closest(selector: string): DomElement | null {
    let cur: DomElement | null = this;
    while (cur && cur.nodeType === 1) {
      if (matchesSelectorList(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector(selector: string): DomElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): DomElement[] {
    const results: DomElement[] = [];
    const visit = (node: DomElement) => {
      for (const child of node.children) {
        if (matchesSelectorList(child, selector)) {
          results.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return results;
  }

  focus(): void {
    this.focused = true;
  }

  scrollIntoView(): void {}

  dispatchEvent(ev: Partial<DomEvent> & { type: string }): DomEvent {
    const event: DomEvent = {
      type: ev.type,
      key: ev.key,
      button: ev.button ?? 0,
      ctrlKey: ev.ctrlKey ?? false,
      metaKey: ev.metaKey ?? false,
      shiftKey: ev.shiftKey ?? false,
      altKey: ev.altKey ?? false,
      target: ev.target ?? this,
      currentTarget: this,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
      },
    };
    let cur: DomElement | null = this;
    while (cur) {
      event.currentTarget = cur;
      if (event.type === "click" && typeof cur.onclick === "function") {
        cur.onclick(event);
      }
      for (const listener of [...(cur.listeners.get(event.type) ?? [])]) {
        listener(event);
      }
      if (event.propagationStopped) break;
      cur = cur.parentNode;
    }
    return event;
  }

  click(): DomEvent {
    if (this.disabled) {
      return {
        type: "click",
        target: this,
        currentTarget: this,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.propagationStopped = true;
        },
      };
    }
    return this.dispatchEvent({ type: "click", button: 0 });
  }
}

function serializeDomNode(node: DomNode): string {
  if (node instanceof DomText) {
    return encodeHtmlText(node.data);
  }
  if (node instanceof DomElement) {
    const tag = node.tagName.toLowerCase();
    const attrs = [...node.attributes.entries()]
      .map(([k, v]) => (v === "" ? ` ${k}` : ` ${k}="${encodeHtmlAttr(v)}"`))
      .join("");
    if (VOID_HTML_TAGS.has(tag)) {
      return `<${tag}${attrs}>`;
    }
    const inner = node.childNodes.map((c) => serializeDomNode(c)).join("");
    return `<${tag}${attrs}>${inner}</${tag}>`;
  }
  return "";
}

function parseHtmlNodes(html: string): DomNode[] {
  const root = new DomElement("#fragment", 11);
  const stack: DomElement[] = [root];
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      stack[stack.length - 1].appendChild(
        new DomText(decodeHtmlEntities(html.slice(i))),
      );
      break;
    }
    if (lt > i) {
      stack[stack.length - 1].appendChild(
        new DomText(decodeHtmlEntities(html.slice(i, lt))),
      );
      i = lt;
    }

    if (html.startsWith("<!--", i)) {
      const endComment = html.indexOf("-->", i + 4);
      i = endComment === -1 ? len : endComment + 3;
      continue;
    }

    if (html.startsWith("<!", i) || html.startsWith("<?", i)) {
      const endDecl = html.indexOf(">", i + 2);
      i = endDecl === -1 ? len : endDecl + 1;
      continue;
    }

    if (html.startsWith("</", i)) {
      const endClose = html.indexOf(">", i + 2);
      const closeTag = html
        .slice(i + 2, endClose === -1 ? len : endClose)
        .trim()
        .toLowerCase();
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s].tagName.toLowerCase() === closeTag) {
          stack.length = s;
          break;
        }
      }
      i = endClose === -1 ? len : endClose + 1;
      continue;
    }

    const tagMatch = html.slice(i + 1).match(/^[a-zA-Z][a-zA-Z0-9:-]*/);
    if (!tagMatch) {
      stack[stack.length - 1].appendChild(new DomText("<"));
      i += 1;
      continue;
    }

    const tagLower = tagMatch[0].toLowerCase();
    const el = new DomElement(tagLower);
    let cursor = i + 1 + tagMatch[0].length;
    let selfClosing = false;

    while (cursor < len) {
      while (cursor < len && /\s/.test(html[cursor])) cursor += 1;
      if (cursor >= len) break;
      if (html.startsWith("/>", cursor)) {
        selfClosing = true;
        cursor += 2;
        break;
      }
      if (html[cursor] === ">") {
        cursor += 1;
        break;
      }
      const attrMatch = html.slice(cursor).match(/^[^\s=\/>"']+/);
      if (!attrMatch) {
        cursor += 1;
        continue;
      }
      const attrName = attrMatch[0].toLowerCase();
      cursor += attrName.length;
      while (cursor < len && /\s/.test(html[cursor])) cursor += 1;
      let attrValue = "";
      if (html[cursor] === "=") {
        cursor += 1;
        while (cursor < len && /\s/.test(html[cursor])) cursor += 1;
        const quote = html[cursor];
        if (quote === '"' || quote === "'") {
          cursor += 1;
          const endQuote = html.indexOf(quote, cursor);
          if (endQuote === -1) {
            attrValue = decodeHtmlEntities(html.slice(cursor));
            cursor = len;
          } else {
            attrValue = decodeHtmlEntities(html.slice(cursor, endQuote));
            cursor = endQuote + 1;
          }
        } else {
          const valMatch = html.slice(cursor).match(/^[^\s>]+/);
          if (valMatch) {
            const rawVal = valMatch[0].endsWith("/")
              ? valMatch[0].slice(0, -1)
              : valMatch[0];
            attrValue = decodeHtmlEntities(rawVal);
            cursor += rawVal.length;
          }
        }
      }
      el.setAttribute(attrName, attrValue);
    }

    stack[stack.length - 1].appendChild(el);
    i = cursor;

    if (RAW_TEXT_HTML_TAGS.has(tagLower) && !selfClosing) {
      const closePattern = new RegExp(`<\\/${tagLower}\\s*>`, "i");
      const rest = html.slice(i);
      const closeMatch = closePattern.exec(rest);
      if (closeMatch) {
        const rawBody = rest.slice(0, closeMatch.index);
        if (rawBody.length > 0) {
          el.appendChild(new DomText(rawBody));
        }
        i += closeMatch.index + closeMatch[0].length;
      } else {
        i = len;
      }
    } else if (!selfClosing && !VOID_HTML_TAGS.has(tagLower)) {
      stack.push(el);
    }
  }

  const result = [...root.childNodes];
  for (const child of result) {
    child.parentNode = null;
  }
  return result;
}

function matchesCompoundSelector(el: DomElement, compound: string): boolean {
  const trimmed = compound.trim();
  if (!trimmed || trimmed === "*") return true;
  let rest = trimmed;

  const tagMatch = rest.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  while (rest.length > 0) {
    if (rest.startsWith("#")) {
      const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
      if (!m || el.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith(".")) {
      const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m || !el.classList.contains(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith("[")) {
      const m = rest.match(
        /^\[([a-zA-Z0-9_:-]+)(?:([~^$*]?=)(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/,
      );
      if (!m) return false;
      const attrName = m[1].toLowerCase();
      const op = m[2];
      const expected = m[3] ?? m[4] ?? m[5] ?? "";
      if (!el.hasAttribute(attrName)) return false;
      if (op) {
        const actual = el.getAttribute(attrName) ?? "";
        if (op === "=" && actual !== expected) return false;
        if (op === "^=" && !actual.startsWith(expected)) return false;
        if (op === "$=" && !actual.endsWith(expected)) return false;
        if (op === "*=" && !actual.includes(expected)) return false;
      }
      rest = rest.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

function tokenizeComplexSelector(selector: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let bracketDepth = 0;
  let quote: string | null = null;

  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      current += ch;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      current += ch;
      continue;
    }
    if (bracketDepth === 0 && ch === ">") {
      if (current.trim()) tokens.push(current.trim());
      tokens.push(">");
      current = "";
      continue;
    }
    if (bracketDepth === 0 && /\s/.test(ch)) {
      if (current.trim()) tokens.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) tokens.push(current.trim());
  return tokens;
}

function matchesComplexSelector(el: DomElement, selector: string): boolean {
  const tokens = tokenizeComplexSelector(selector);
  if (tokens.length === 0) return false;
  if (!matchesCompoundSelector(el, tokens[tokens.length - 1])) return false;

  let idx = tokens.length - 2;
  let cur: DomElement | null = el;

  while (idx >= 0) {
    if (tokens[idx] === ">") {
      idx -= 1;
      if (idx < 0) return false;
      cur = cur?.parentElement ?? null;
      if (!cur || !matchesCompoundSelector(cur, tokens[idx])) return false;
      idx -= 1;
    } else {
      const targetSel = tokens[idx];
      let ancestor = cur?.parentElement ?? null;
      let matched = false;
      while (ancestor) {
        if (matchesCompoundSelector(ancestor, targetSel)) {
          cur = ancestor;
          matched = true;
          break;
        }
        ancestor = ancestor.parentElement;
      }
      if (!matched) return false;
      idx -= 1;
    }
  }
  return true;
}

function matchesSelectorList(el: DomElement, selectorList: string): boolean {
  return selectorList
    .split(",")
    .some((part) => matchesComplexSelector(el, part));
}

interface MountPortalDomOptions {
  initialUrl?: string;
  initialSessionStorage?: Record<string, string>;
  sessionStorageMode?: "memory" | "throwing" | "undefined";
  fetchHandler: FetchHandler;
}

function mountPortalDom(opts: MountPortalDomOptions) {
  const docRoot = new DomElement("#document", 9);
  for (const node of parseHtmlNodes(LOGIN_ENTRY)) {
    docRoot.appendChild(node);
  }

  const fetchCalls: FetchCall[] = [];
  const historyCalls: Array<{
    method: "pushState" | "replaceState";
    url: string;
  }> = [];
  const unhandledRejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  const parsedInitial = new URL(opts.initialUrl ?? "https://gwrk.gforge.ai/");
  const locationObj = {
    origin: parsedInitial.origin,
    protocol: parsedInitial.protocol,
    host: parsedInitial.host,
    hostname: parsedInitial.hostname,
    port: parsedInitial.port,
    pathname: parsedInitial.pathname,
    search: parsedInitial.search,
    hash: parsedInitial.hash,
    href: parsedInitial.href,
  };

  const updateLocation = (rawUrl: string) => {
    const next = new URL(rawUrl, locationObj.href);
    locationObj.origin = next.origin;
    locationObj.protocol = next.protocol;
    locationObj.host = next.host;
    locationObj.hostname = next.hostname;
    locationObj.port = next.port;
    locationObj.pathname = next.pathname;
    locationObj.search = next.search;
    locationObj.hash = next.hash;
    locationObj.href = next.href;
  };

  const historyObj = {
    pushState: (_s: unknown, _t: string, url?: string | URL | null) => {
      if (url !== undefined && url !== null) {
        const str = String(url);
        historyCalls.push({ method: "pushState", url: str });
        updateLocation(str);
      }
    },
    replaceState: (_s: unknown, _t: string, url?: string | URL | null) => {
      if (url !== undefined && url !== null) {
        const str = String(url);
        historyCalls.push({ method: "replaceState", url: str });
        updateLocation(str);
      }
    },
  };

  const sessionMap = new Map<string, string>(
    Object.entries(opts.initialSessionStorage ?? {}),
  );
  const sessionStorageObj =
    opts.sessionStorageMode === "undefined"
      ? undefined
      : opts.sessionStorageMode === "throwing"
        ? {
            getItem: () => {
              throw new Error("SecurityError: sessionStorage unavailable");
            },
            setItem: () => {
              throw new Error("SecurityError: sessionStorage unavailable");
            },
            removeItem: () => {
              throw new Error("SecurityError: sessionStorage unavailable");
            },
            clear: () => {
              throw new Error("SecurityError: sessionStorage unavailable");
            },
          }
        : {
            getItem: (key: string) => sessionMap.get(key) ?? null,
            setItem: (key: string, value: string) => {
              sessionMap.set(key, String(value));
            },
            removeItem: (key: string) => {
              sessionMap.delete(key);
            },
            clear: () => {
              sessionMap.clear();
            },
            get length() {
              return sessionMap.size;
            },
          };

  const localMap = new Map<string, string>();
  const localStorageObj = {
    getItem: (key: string) => localMap.get(key) ?? null,
    setItem: (key: string, value: string) => {
      localMap.set(key, String(value));
    },
    removeItem: (key: string) => {
      localMap.delete(key);
    },
  };

  const windowListeners = new Map<string, DomListener[]>();
  const clipboardWrites: string[] = [];
  const navigatorObj = {
    clipboard: {
      writeText: async (text: string) => {
        clipboardWrites.push(text);
      },
    },
  };

  const documentObj = {
    body: docRoot.querySelector("body") ?? docRoot,
    head: docRoot.querySelector("head") ?? docRoot,
    documentElement: docRoot.querySelector("html") ?? docRoot,
    getElementById: (id: string) => {
      const visit = (node: DomElement): DomElement | null => {
        for (const child of node.children) {
          if (child.id === id) return child;
          const found = visit(child);
          if (found) return found;
        }
        return null;
      };
      return visit(docRoot);
    },
    querySelector: (selector: string) => docRoot.querySelector(selector),
    querySelectorAll: (selector: string) => docRoot.querySelectorAll(selector),
    createElement: (tag: string) => new DomElement(tag),
    createTextNode: (data: string) => new DomText(data),
    createDocumentFragment: () => new DomElement("#fragment", 11),
    addEventListener: (type: string, listener: DomListener) => {
      docRoot.addEventListener(type, listener);
    },
    removeEventListener: (type: string, listener: DomListener) => {
      docRoot.removeEventListener(type, listener);
    },
  };

  const windowObj: Record<string, unknown> = {
    location: locationObj,
    history: historyObj,
    sessionStorage: sessionStorageObj,
    localStorage: localStorageObj,
    document: documentObj,
    navigator: navigatorObj,
    URL,
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    scrollTo: () => {},
    addEventListener: (type: string, listener: DomListener) => {
      const list = windowListeners.get(type) ?? [];
      list.push(listener);
      windowListeners.set(type, list);
    },
    removeEventListener: (type: string, listener: DomListener) => {
      const list = windowListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(listener);
      if (idx !== -1) list.splice(idx, 1);
    },
  };

  const fetchFn = (url: string, init?: RequestInit) => {
    fetchCalls.push({ url, init });
    return opts.fetchHandler(url, init);
  };
  windowObj.fetch = fetchFn;

  const context = vm.createContext({
    window: windowObj,
    document: documentObj,
    location: locationObj,
    history: historyObj,
    sessionStorage: sessionStorageObj,
    localStorage: localStorageObj,
    navigator: navigatorObj,
    fetch: fetchFn,
    URL,
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    JSON,
    Promise,
    Error,
    RegExp,
    Date,
    Array,
    Object,
    Map,
    Set,
    Math,
    Number,
    String,
    Boolean,
    parseInt,
    parseFloat,
    isNaN,
    setTimeout,
    clearTimeout,
  });

  const scriptSource = extractMainScript(LOGIN_ENTRY);
  vm.runInContext(scriptSource, context);

  return {
    document: documentObj,
    docRoot,
    window: windowObj,
    location: locationObj,
    historyCalls,
    sessionMap,
    fetchCalls,
    clipboardWrites,
    unhandledRejections,
    activePanel: () =>
      documentObj.querySelector('[data-view-panel][data-active="true"]'),
    cleanup: () => {
      process.off("unhandledRejection", onUnhandled);
    },
  };
}

function hasQueryLink(
  root: DomElement,
  expectedParams: Record<string, string>,
): boolean {
  const anchors = root.querySelectorAll("a");
  return anchors.some((a) => {
    const href = a.getAttribute("href") ?? "";
    if (!href || href.startsWith("#") || href.startsWith("http")) return false;
    let parsed: URL;
    try {
      parsed = new URL(href, "https://gwrk.gforge.ai");
    } catch {
      return false;
    }
    if (parsed.pathname !== "/") return false;
    return Object.entries(expectedParams).every(
      ([k, v]) => parsed.searchParams.get(k) === v,
    );
  });
}

function buildFeature057Mocks() {
  const projectsPayload = ProjectsResponseSchema.parse({
    projects: [
      {
        projectId: "proj-gwrk",
        slug: "gwrk",
        name: "gwrk Core",
        repoSlug: "gforge-esc/gwrk",
        trunkBranch: "main",
        notificationPolicy: "full",
        openInitiativeCount: 3,
        totalInitiativeCount: 12,
        openPrCount: 2,
        proposedAdrCount: 2,
        driftCount: 1,
        activeAgentCount: 1,
      },
      {
        projectId: "proj-alpha",
        slug: "alpha-ops",
        name: "Alpha Ops",
        repoSlug: null,
        trunkBranch: "develop",
        notificationPolicy: "metadata-only",
        openInitiativeCount: 1,
        totalInitiativeCount: 4,
        openPrCount: 0,
        proposedAdrCount: 0,
        driftCount: 0,
        activeAgentCount: 0,
      },
    ],
  });

  const openFeaturesPayload = PlanFeaturesResponseSchema.parse({
    projectId: "proj-gwrk",
    features: [
      {
        id: "058-portfolio-portal-ui-and-slack-deep-links",
        name: "Portfolio Portal UI and Slack Deep Links",
        status: "IN_PROGRESS",
        spTotal: 13,
        phases: [
          {
            id: "058-portfolio-portal-ui-and-slack-deep-links/phase-03",
            featureId: "058-portfolio-portal-ui-and-slack-deep-links",
            name: "Query Router and Level 0 and Level 1 UI",
            status: "IN_PROGRESS",
            health: "healthy",
            spEstimate: 5,
            seq: 3,
          },
        ],
      },
    ],
    lifecycleCounts: {
      SHIPPED: 9,
      IN_PROGRESS: 1,
      DEFINED: 1,
      SPECIFIED: 0,
      PLANNED: 1,
      CLOSED: 0,
      total: 12,
    },
  });

  const shippedFeaturesPayload = PlanFeaturesResponseSchema.parse({
    projectId: "proj-gwrk",
    features: [
      {
        id: "057-remote-phone-home-and-plan-api",
        name: "Remote Phone Home and Plan API",
        status: "SHIPPED",
        spTotal: 21,
        phases: [],
      },
    ],
    lifecycleCounts: {
      SHIPPED: 9,
      IN_PROGRESS: 1,
      DEFINED: 1,
      SPECIFIED: 0,
      PLANNED: 1,
      CLOSED: 0,
      total: 12,
    },
  });

  const wavesPayload = PlanWavesResponseSchema.parse({
    projectId: "proj-gwrk",
    all: false,
    waves: [
      [
        {
          id: "058-portfolio-portal-ui-and-slack-deep-links/phase-03",
          featureId: "058-portfolio-portal-ui-and-slack-deep-links",
          name: "Query Router and Level 0 and Level 1 UI",
          spEstimate: 5,
        },
      ],
    ],
  });

  const verifyPayload = PlanVerifyResponseSchema.parse({
    projectId: "proj-gwrk",
    results: [
      {
        featureId: "058-portfolio-portal-ui-and-slack-deep-links",
        phaseId: "058-portfolio-portal-ui-and-slack-deep-links/phase-03",
        status: "DRIFTED",
        reason: "tasks.json hash differs from synced graph",
      },
    ],
    inversions: [
      {
        phaseId: "058-portfolio-portal-ui-and-slack-deep-links/phase-04",
        blockedBy: ["058-portfolio-portal-ui-and-slack-deep-links/phase-03"],
      },
    ],
    driftCount: 1,
  });

  const allDecisionsPayload = DecisionsResponseSchema.parse({
    projectId: "proj-gwrk",
    rows: [
      {
        id: "ADR-013",
        scope: "Project architecture target",
        status: "Proposed",
        constraint:
          "Future implementation MUST follow the declared target rules after project adoption.",
      },
      {
        id: "ADR-014",
        scope: "Hosted origin authentication",
        status: "Decided",
        constraint:
          "Hosted HTTP origins MUST verify Google ID tokens or opaque API credential verifiers.",
      },
    ],
    hash: "6370f19748f67a67",
    indexCheck: {
      ok: true,
      divergent: [],
      message: null,
    },
    citationSummary: {
      ok: true,
      findingCount: 0,
      findings: [],
    },
  });

  const proposedDecisionsPayload = DecisionsResponseSchema.parse({
    ...allDecisionsPayload,
    rows: allDecisionsPayload.rows.filter((r) => r.status === "Proposed"),
  });

  const runsPayload = RunsListResponseSchema.parse({
    projectId: "proj-gwrk",
    runs: [
      {
        id: 14552,
        projectId: "proj-gwrk",
        featureId: "058-portfolio-portal-ui-and-slack-deep-links",
        phaseId: "phase-03",
        command: "gwrk ship",
        agentBackend: "agy",
        model: "gemini-neon",
        workflow: "gwrk-ship",
        attempt: 1,
        startedAt: "2026-12-29T23:00:00.000Z",
        finishedAt: "2026-12-29T23:05:00.000Z",
        exitCode: 0,
        durationS: 300,
        gateResult: "PASS",
        reviewVerdict: "GO",
        retryReason: null,
        filesChanged: 4,
        linesAdded: 210,
        linesDeleted: 12,
        prNumber: 288,
        prUrl: "https://github.com/gforge-esc/gwrk/pull/288",
        status: "open",
        mergeCommitSha: null,
        deviceId: "dev-1",
        hostname: "runner-1",
        tokensIn: 12000,
        tokensOut: 3400,
        costUsd: 0.14,
      },
      {
        id: 14551,
        projectId: "proj-gwrk",
        featureId: "058-portfolio-portal-ui-and-slack-deep-links",
        phaseId: "phase-02",
        command: "gwrk ship",
        agentBackend: "claude",
        model: "sonnet",
        workflow: "gwrk-ship",
        attempt: 1,
        startedAt: "2026-12-29T22:00:00.000Z",
        finishedAt: "2026-12-29T22:03:00.000Z",
        exitCode: 1,
        durationS: 180,
        gateResult: "FAIL",
        reviewVerdict: "NO-GO",
        retryReason: "gate failed",
        filesChanged: 2,
        linesAdded: 50,
        linesDeleted: 5,
        prNumber: null,
        prUrl: null,
        status: "failed",
        mergeCommitSha: null,
        deviceId: "dev-1",
        hostname: "runner-1",
        tokensIn: 8000,
        tokensOut: 2100,
        costUsd: 0.09,
      },
    ],
  });

  return {
    projectsPayload,
    openFeaturesPayload,
    shippedFeaturesPayload,
    wavesPayload,
    verifyPayload,
    allDecisionsPayload,
    proposedDecisionsPayload,
    runsPayload,
  };
}

function makeAuthenticatedFeature057Fetch(
  mocks: ReturnType<typeof buildFeature057Mocks>,
): FetchHandler {
  return async (rawUrl) => {
    const parsed = new URL(rawUrl, "https://gwrk.gforge.ai");
    if (parsed.pathname === "/api/auth/session") {
      return makeResponse(200, {
        ok: true,
        expiresAt: "2026-12-30T00:00:00.000Z",
        csrfToken: "csrf-058-portal",
      });
    }
    if (parsed.pathname === "/api/projects") {
      return makeResponse(200, mocks.projectsPayload);
    }
    if (parsed.pathname === "/api/plan/features") {
      const stage = parsed.searchParams.get("stage") ?? "all";
      return makeResponse(
        200,
        stage === "SHIPPED"
          ? mocks.shippedFeaturesPayload
          : mocks.openFeaturesPayload,
      );
    }
    if (parsed.pathname === "/api/plan/waves") {
      return makeResponse(200, mocks.wavesPayload);
    }
    if (parsed.pathname === "/api/plan/verify") {
      return makeResponse(200, mocks.verifyPayload);
    }
    if (parsed.pathname === "/api/decisions") {
      const status = parsed.searchParams.get("status") ?? "all";
      return makeResponse(
        200,
        status === "Proposed"
          ? mocks.proposedDecisionsPayload
          : mocks.allDecisionsPayload,
      );
    }
    if (parsed.pathname === "/api/runs") {
      return makeResponse(200, mocks.runsPayload);
    }
    throw new Error(`Unexpected fetch in Feature 057 mock: ${rawUrl}`);
  };
}

describe("FR-008 / US-005 / TR-008: Query-parameter router, splash auto-dismiss, and OAuth target preservation", () => {
  it("FR-008: routes query-param deep links, auto-dismisses splash, and preserves target across OAuth via sessionStorage", async () => {
    const mocks = buildFeature057Mocks();

    // 1. Unauthenticated deep link: splash dismisses synchronously before session check finishes,
    //    query is saved to sessionStorage, and sign-in gate with /oauth2/start renders.
    let resolveUnauthSession!: (value: ReturnType<typeof makeResponse>) => void;
    const unauthPortal = mountPortalDom({
      initialUrl:
        "https://gwrk.gforge.ai/?project=gwrk&view=initiatives&stage=open",
      fetchHandler: async (rawUrl) => {
        const parsed = new URL(rawUrl, "https://gwrk.gforge.ai");
        if (parsed.pathname === "/api/auth/session") {
          return new Promise((resolve) => {
            resolveUnauthSession = resolve;
          });
        }
        return makeResponse(401, { ok: false, code: "AUTH_REQUIRED" });
      },
    });
    try {
      const splash = unauthPortal.document.getElementById("splash-curtain");
      expect(splash?.getAttribute("data-dismissed")).toBe("true");

      resolveUnauthSession(
        makeResponse(401, { ok: false, code: "AUTH_REQUIRED" }),
      );
      await flushAsync();

      const savedQuery = unauthPortal.sessionMap.get("gwrk_post_auth_query");
      expect(savedQuery).toBeDefined();
      expect(savedQuery?.startsWith("?")).toBe(true);
      const savedParams = new URLSearchParams(savedQuery ?? "");
      expect(savedParams.get("project")).toBe("gwrk");
      expect(savedParams.get("view")).toBe("initiatives");
      expect(savedParams.get("stage")).toBe("open");

      const active = unauthPortal.activePanel();
      expect(active).not.toBeNull();
      const gateLink = active?.querySelector('a[href="/oauth2/start"]');
      expect(gateLink).not.toBeNull();
      expect(gateLink?.textContent).toMatch(/sign in with google/i);
      expect(unauthPortal.unhandledRejections).toEqual([]);
    } finally {
      unauthPortal.cleanup();
    }

    // 2. Post-OAuth return to bare /: restores gwrk_post_auth_query, clears key,
    //    updates URL via history.replaceState, and renders target Initiatives view.
    const restoredPortal = mountPortalDom({
      initialUrl: "https://gwrk.gforge.ai/",
      initialSessionStorage: {
        gwrk_post_auth_query: "?project=gwrk&view=initiatives&stage=open",
      },
      fetchHandler: makeAuthenticatedFeature057Fetch(mocks),
    });
    try {
      await flushAsync();

      expect(restoredPortal.sessionMap.has("gwrk_post_auth_query")).toBe(false);
      const splash = restoredPortal.document.getElementById("splash-curtain");
      expect(splash?.getAttribute("data-dismissed")).toBe("true");

      const restoredParams = new URLSearchParams(
        restoredPortal.location.search,
      );
      expect(restoredParams.get("project")).toBe("gwrk");
      expect(restoredParams.get("view")).toBe("initiatives");
      expect(restoredParams.get("stage")).toBe("open");
      expect(
        restoredPortal.historyCalls.some(
          (c) =>
            c.method === "replaceState" &&
            c.url.includes("project=gwrk") &&
            c.url.includes("view=initiatives"),
        ),
      ).toBe(true);

      const featuresCall = restoredPortal.fetchCalls.find((c) =>
        c.url.startsWith("/api/plan/features"),
      );
      expect(featuresCall).toBeDefined();
      expect(featuresCall?.init?.credentials).toBe("same-origin");

      const active = restoredPortal.activePanel();
      expect(active?.textContent).toContain(
        "058-portfolio-portal-ui-and-slack-deep-links",
      );
      expect(restoredPortal.unhandledRejections).toEqual([]);
    } finally {
      restoredPortal.cleanup();
    }

    // 3. Authenticated bare / with no query and no saved post-auth query:
    //    reveals nav-portfolio-tab without firing unsolicited /api/projects fetches.
    const bareAuthPortal = mountPortalDom({
      initialUrl: "https://gwrk.gforge.ai/",
      fetchHandler: makeAuthenticatedFeature057Fetch(mocks),
    });
    try {
      await flushAsync();
      const portfolioTab =
        bareAuthPortal.document.getElementById("nav-portfolio-tab");
      expect(portfolioTab).not.toBeNull();
      expect(portfolioTab?.style.display).not.toBe("none");
      expect(
        bareAuthPortal.fetchCalls.some((c) =>
          c.url.startsWith("/api/projects"),
        ),
      ).toBe(false);
      expect(bareAuthPortal.unhandledRejections).toEqual([]);
    } finally {
      bareAuthPortal.cleanup();
    }
  });

  it("FR-008: degrades safely when sessionStorage throws SecurityError or is unavailable", async () => {
    const throwingPortal = mountPortalDom({
      initialUrl: "https://gwrk.gforge.ai/?view=portfolio",
      sessionStorageMode: "throwing",
      fetchHandler: async () =>
        makeResponse(401, { ok: false, code: "AUTH_REQUIRED" }),
    });
    try {
      await flushAsync();
      const splash = throwingPortal.document.getElementById("splash-curtain");
      expect(splash?.getAttribute("data-dismissed")).toBe("true");
      const active = throwingPortal.activePanel();
      expect(active?.querySelector('a[href="/oauth2/start"]')).not.toBeNull();
      expect(throwingPortal.unhandledRejections).toEqual([]);
    } finally {
      throwingPortal.cleanup();
    }

    const undefinedStoragePortal = mountPortalDom({
      initialUrl: "https://gwrk.gforge.ai/",
      sessionStorageMode: "undefined",
      fetchHandler: makeAuthenticatedFeature057Fetch(buildFeature057Mocks()),
    });
    try {
      await flushAsync();
      const portfolioTab =
        undefinedStoragePortal.document.getElementById("nav-portfolio-tab");
      expect(portfolioTab).not.toBeNull();
      expect(portfolioTab?.style.display).not.toBe("none");
      expect(undefinedStoragePortal.unhandledRejections).toEqual([]);
    } finally {
      undefinedStoragePortal.cleanup();
    }
  });

  it("FR-008: clears malformed or unsafe gwrk_post_auth_query and falls back safely", async () => {
    const malformedQueries = [
      "https://evil.example/?view=portfolio",
      "?project=../../etc/passwd&view=overview",
      "?evil=1&javascript=alert(1)",
    ];

    for (const badQuery of malformedQueries) {
      const portal = mountPortalDom({
        initialUrl: "https://gwrk.gforge.ai/",
        initialSessionStorage: { gwrk_post_auth_query: badQuery },
        fetchHandler: makeAuthenticatedFeature057Fetch(buildFeature057Mocks()),
      });
      try {
        await flushAsync();
        expect(portal.sessionMap.has("gwrk_post_auth_query")).toBe(false);
        expect(
          portal.historyCalls.some(
            (c) =>
              c.url.includes("evil.example") ||
              c.url.includes("../") ||
              c.url.includes("javascript="),
          ),
        ).toBe(false);
        expect(
          portal.fetchCalls.some(
            (c) =>
              c.url.includes("etc/passwd") ||
              c.url.startsWith("/api/plan/features"),
          ),
        ).toBe(false);
        expect(portal.unhandledRejections).toEqual([]);
      } finally {
        portal.cleanup();
      }
    }
  });

  it("FR-008: ignores non-deep-link query params and preserves splash on bare root without session", async () => {
    const portal = mountPortalDom({
      initialUrl: "https://gwrk.gforge.ai/?utm_source=slack",
      fetchHandler: async () =>
        makeResponse(401, { ok: false, code: "AUTH_REQUIRED" }),
    });
    try {
      await flushAsync();
      const splash = portal.document.getElementById("splash-curtain");
      expect(splash?.getAttribute("data-dismissed")).toBe("false");
      expect(portal.sessionMap.has("gwrk_post_auth_query")).toBe(false);
      expect(portal.unhandledRejections).toEqual([]);
    } finally {
      portal.cleanup();
    }
  });

  it("FR-008: preserves all legacy public DOM IDs, adds nav-portfolio-tab, and loads zero external CDN assets", () => {
    const requiredIds = [
      "splash-curtain",
      "header-signin-link",
      "hero-signin-link",
      "nav-session-tab",
      "nav-portfolio-tab",
      "portal-logout-btn",
      "portal-auth-badge",
      "session-json-out",
      "logout-json-out",
      "statusline-user",
      "statusline-file",
      "statusline-mode",
      "theme-toggle",
    ];
    for (const id of requiredIds) {
      expect(LOGIN_ENTRY).toContain(`id="${id}"`);
    }

    // TC-001: Air-gapped default — zero external CDN scripts, stylesheets, or font imports
    expect(LOGIN_ENTRY).not.toMatch(/<script[^>]+src=["']https?:\/\//i);
    expect(LOGIN_ENTRY).not.toMatch(/<link[^>]+href=["']https?:\/\//i);
    expect(LOGIN_ENTRY).not.toMatch(/@import\s+url\(["']?https?:\/\//i);
  });
});

describe("FR-009 / US-006 / TR-009: Authenticated Level 0 Portfolio and Level 1 Project Workspace views", () => {
  it("FR-009: renders authenticated Level 0 Portfolio and Level 1 Project Workspace views from Feature 057 APIs", async () => {
    const mocks = buildFeature057Mocks();

    // Level 0 Portfolio (?view=portfolio)
    const l0 = mountPortalDom({
      initialUrl: "https://gwrk.gforge.ai/?view=portfolio",
      fetchHandler: makeAuthenticatedFeature057Fetch(mocks),
    });
    try {
      await flushAsync();
      const projectsCall = l0.fetchCalls.find((c) =>
        c.url.startsWith("/api/projects"),
      );
      expect(projectsCall).toBeDefined();
      expect(projectsCall?.init?.credentials).toBe("same-origin");

      const active = l0.activePanel();
      expect(active).not.toBeNull();
      const text = active?.textContent ?? "";
      expect(text).toMatch(/judgment/i);
      expect(text).toMatch(/open initiatives/i);
      expect(text).toMatch(/active agents/i);
      expect(text).toMatch(/enrolled projects/i);
      expect(text).toContain("gwrk");
      expect(text).toContain("gforge-esc/gwrk");
      expect(text).toContain("main");
      expect(text).toContain("alpha-ops");
      expect(text).toContain("metadata-only");
      expect(hasQueryLink(active!, { project: "gwrk", view: "overview" })).toBe(
        true,
      );
      expect(
        hasQueryLink(active!, { project: "alpha-ops", view: "overview" }),
      ).toBe(true);
      // Cross-Project Judgment queue deep links into gwrk
      expect(
        active!
          .querySelectorAll("a")
          .some((a) => (a.getAttribute("href") ?? "").includes("project=gwrk")),
      ).toBe(true);
      expect(l0.unhandledRejections).toEqual([]);
    } finally {
      l0.cleanup();
    }

    // Level 1 Overview (?project=gwrk&view=overview)
    const l1Overview = mountPortalDom({
      initialUrl: "https://gwrk.gforge.ai/?project=gwrk&view=overview",
      fetchHandler: makeAuthenticatedFeature057Fetch(mocks),
    });
    try {
      await flushAsync();
      for (const expectedPath of [
        "/api/projects",
        "/api/plan/features",
        "/api/decisions",
        "/api/runs",
      ]) {
        const call = l1Overview.fetchCalls.find((c) =>
          c.url.startsWith(expectedPath),
        );
        expect(call).toBeDefined();
        expect(call?.init?.credentials).toBe("same-origin");
      }

      const active = l1Overview.activePanel();
      expect(active).not.toBeNull();
      const workspaceNav = active?.querySelector(
        'nav[aria-label="Project workspace"]',
      );
      expect(workspaceNav).not.toBeNull();
      const currentTab = workspaceNav?.querySelector('[aria-current="page"]');
      expect(currentTab).not.toBeNull();
      expect(currentTab?.textContent).toMatch(/overview/i);

      const text = active?.textContent ?? "";
      expect(text).toContain("Portfolio");
      expect(text).toContain("gwrk");
      expect(text).toContain("058-portfolio-portal-ui-and-slack-deep-links");
      expect(text).toContain("ADR-013");
      expect(text).toContain("14552");
      expect(l1Overview.unhandledRejections).toEqual([]);
    } finally {
      l1Overview.cleanup();
    }

    // Level 1 Initiatives (?project=gwrk&view=initiatives&stage=open)
    const l1Initiatives = mountPortalDom({
      initialUrl:
        "https://gwrk.gforge.ai/?project=gwrk&view=initiatives&stage=open",
      fetchHandler: makeAuthenticatedFeature057Fetch(mocks),
    });
    try {
      await flushAsync();
      const featuresCall = l1Initiatives.fetchCalls.find((c) =>
        c.url.startsWith("/api/plan/features"),
      );
      expect(featuresCall).toBeDefined();
      expect(featuresCall?.init?.credentials).toBe("same-origin");
      const parsedUrl = new URL(featuresCall!.url, "https://gwrk.gforge.ai");
      expect(parsedUrl.searchParams.get("project")).toBe("gwrk");
      expect(parsedUrl.searchParams.get("stage")).toBe("open");

      const active = l1Initiatives.activePanel();
      expect(active).not.toBeNull();
      const workspaceNav = active?.querySelector(
        'nav[aria-label="Project workspace"]',
      );
      const currentTab = workspaceNav?.querySelector('[aria-current="page"]');
      expect(currentTab?.textContent).toMatch(/initiatives/i);

      expect(active?.querySelector("table")).not.toBeNull();
      expect(active?.querySelector("input")).not.toBeNull();
      expect(active?.textContent).toContain(
        "058-portfolio-portal-ui-and-slack-deep-links",
      );
      expect(active?.textContent).toContain("IN_PROGRESS");
      expect(active?.textContent).toMatch(/SHIPPED/);
      expect(
        hasQueryLink(active!, {
          project: "gwrk",
          initiative: "058-portfolio-portal-ui-and-slack-deep-links",
        }),
      ).toBe(true);

      // TC-007: Responsive @container card stacking CSS rule present in LOGIN_ENTRY
      expect(LOGIN_ENTRY).toMatch(/container-type\s*:\s*inline-size/i);
      expect(LOGIN_ENTRY).toMatch(/@container\s*\([^)]*640px[^)]*\)/i);
      expect(l1Initiatives.unhandledRejections).toEqual([]);
    } finally {
      l1Initiatives.cleanup();
    }

    // Level 1 Initiatives filtered stage & search query (?project=gwrk&view=initiatives&stage=SHIPPED&q=phone)
    const l1InitiativesFiltered = mountPortalDom({
      initialUrl:
        "https://gwrk.gforge.ai/?project=gwrk&view=initiatives&stage=SHIPPED&q=phone",
      fetchHandler: makeAuthenticatedFeature057Fetch(mocks),
    });
    try {
      await flushAsync();
      const featuresCall = l1InitiativesFiltered.fetchCalls.find((c) =>
        c.url.startsWith("/api/plan/features"),
      );
      expect(featuresCall).toBeDefined();
      const parsedUrl = new URL(featuresCall!.url, "https://gwrk.gforge.ai");
      expect(parsedUrl.searchParams.get("stage")).toBe("SHIPPED");
      expect(parsedUrl.searchParams.get("q")).toBe("phone");
      expect(l1InitiativesFiltered.activePanel()?.textContent).toContain(
        "057-remote-phone-home-and-plan-api",
      );
      expect(l1InitiativesFiltered.unhandledRejections).toEqual([]);
    } finally {
      l1InitiativesFiltered.cleanup();
    }

    // Level 1 Build Plan (?project=gwrk&view=plan)
    const l1Plan = mountPortalDom({
      initialUrl: "https://gwrk.gforge.ai/?project=gwrk&view=plan",
      fetchHandler: makeAuthenticatedFeature057Fetch(mocks),
    });
    try {
      await flushAsync();
      const wavesCall = l1Plan.fetchCalls.find((c) =>
        c.url.startsWith("/api/plan/waves"),
      );
      const verifyCall = l1Plan.fetchCalls.find((c) =>
        c.url.startsWith("/api/plan/verify"),
      );
      expect(wavesCall?.init?.credentials).toBe("same-origin");
      expect(verifyCall?.init?.credentials).toBe("same-origin");

      const active = l1Plan.activePanel();
      expect(active).not.toBeNull();
      const currentTab = active
        ?.querySelector('nav[aria-label="Project workspace"]')
        ?.querySelector('[aria-current="page"]');
      expect(currentTab?.textContent).toMatch(/plan/i);

      expect(
        hasQueryLink(active!, {
          project: "gwrk",
          initiative: "058-portfolio-portal-ui-and-slack-deep-links",
          phase: "phase-03",
        }),
      ).toBe(true);
      expect(active?.textContent).toContain("DRIFTED");
      expect(active?.textContent).toContain(
        "058-portfolio-portal-ui-and-slack-deep-links/phase-04",
      );
      expect(l1Plan.unhandledRejections).toEqual([]);
    } finally {
      l1Plan.cleanup();
    }

    // Level 1 Decisions (?project=gwrk&view=decisions&status=all)
    const l1Decisions = mountPortalDom({
      initialUrl:
        "https://gwrk.gforge.ai/?project=gwrk&view=decisions&status=all",
      fetchHandler: makeAuthenticatedFeature057Fetch(mocks),
    });
    try {
      await flushAsync();
      const decisionsCall = l1Decisions.fetchCalls.find((c) =>
        c.url.startsWith("/api/decisions"),
      );
      expect(decisionsCall?.init?.credentials).toBe("same-origin");

      const active = l1Decisions.activePanel();
      expect(active).not.toBeNull();
      const currentTab = active
        ?.querySelector('nav[aria-label="Project workspace"]')
        ?.querySelector('[aria-current="page"]');
      expect(currentTab?.textContent).toMatch(/decisions/i);

      const text = active?.textContent ?? "";
      expect(text).toContain("ADR-013");
      expect(text).toContain("ADR-014");
      expect(text).toContain("Proposed");
      expect(text).toContain("Decided");
      expect(text).toContain("/gwrk adr decide ADR-013");
      // AX-004: Zero UI buttons ratify ADRs or merge protected branches
      const forbiddenAction = active!
        .querySelectorAll("button")
        .find((b) => /ratify|approve adr|merge pr/i.test(b.textContent));
      expect(forbiddenAction).toBeUndefined();
      expect(l1Decisions.unhandledRejections).toEqual([]);
    } finally {
      l1Decisions.cleanup();
    }

    // Level 1 Signals (?project=gwrk&view=signals)
    const l1Signals = mountPortalDom({
      initialUrl: "https://gwrk.gforge.ai/?project=gwrk&view=signals",
      fetchHandler: makeAuthenticatedFeature057Fetch(mocks),
    });
    try {
      await flushAsync();
      const runsCall = l1Signals.fetchCalls.find((c) =>
        c.url.startsWith("/api/runs"),
      );
      expect(runsCall?.init?.credentials).toBe("same-origin");

      const active = l1Signals.activePanel();
      expect(active).not.toBeNull();
      const currentTab = active
        ?.querySelector('nav[aria-label="Project workspace"]')
        ?.querySelector('[aria-current="page"]');
      expect(currentTab?.textContent).toMatch(/signals/i);

      expect(active?.querySelector("table")).not.toBeNull();
      expect(active?.textContent).toContain("14552");
      expect(active?.textContent).toContain("agy");
      expect(
        hasQueryLink(active!, {
          project: "gwrk",
          initiative: "058-portfolio-portal-ui-and-slack-deep-links",
          run: "14552",
        }),
      ).toBe(true);
      expect(l1Signals.unhandledRejections).toEqual([]);
    } finally {
      l1Signals.cleanup();
    }
  });

  it("FR-009: escapes API-sourced HTML entities against XSS and blocks unsafe javascript: PR links", async () => {
    const base = buildFeature057Mocks();
    const xssProjects = ProjectsResponseSchema.parse({
      projects: [
        {
          ...base.projectsPayload.projects[0],
          name: '<img src=x onerror="window.__xss=1">Malicious & "Quoted"',
        },
      ],
    });
    const xssFeatures = PlanFeaturesResponseSchema.parse({
      ...base.openFeaturesPayload,
      features: [
        {
          ...base.openFeaturesPayload.features[0],
          name: "<script>window.__xss=2</script>Feature 'XSS'",
        },
      ],
    });
    const xssDecisions = DecisionsResponseSchema.parse({
      ...base.allDecisionsPayload,
      rows: [
        {
          ...base.allDecisionsPayload.rows[0],
          constraint:
            '<svg onload="window.__xss=3">Injected &lt;constraint&gt;',
        },
      ],
    });
    const xssRuns = RunsListResponseSchema.parse({
      ...base.runsPayload,
      runs: [
        {
          ...base.runsPayload.runs[0],
          prUrl: "javascript:alert(1)",
          retryReason: '<img src=x onerror="window.__xss=4">',
        },
      ],
    });

    const xssFetch: FetchHandler = async (rawUrl) => {
      const parsed = new URL(rawUrl, "https://gwrk.gforge.ai");
      if (parsed.pathname === "/api/auth/session") {
        return makeResponse(200, {
          ok: true,
          expiresAt: "2026-12-30T00:00:00.000Z",
          csrfToken: "csrf-xss",
        });
      }
      if (parsed.pathname === "/api/projects") {
        return makeResponse(200, xssProjects);
      }
      if (parsed.pathname === "/api/plan/features") {
        return makeResponse(200, xssFeatures);
      }
      if (parsed.pathname === "/api/decisions") {
        return makeResponse(200, xssDecisions);
      }
      if (parsed.pathname === "/api/runs") {
        return makeResponse(200, xssRuns);
      }
      return makeResponse(200, base.wavesPayload);
    };

    const routes = [
      "https://gwrk.gforge.ai/?view=portfolio",
      "https://gwrk.gforge.ai/?project=gwrk&view=initiatives&stage=open",
      "https://gwrk.gforge.ai/?project=gwrk&view=decisions&status=all",
      "https://gwrk.gforge.ai/?project=gwrk&view=signals",
    ];

    for (const url of routes) {
      const portal = mountPortalDom({
        initialUrl: url,
        fetchHandler: xssFetch,
      });
      try {
        await flushAsync();
        const active = portal.activePanel();
        expect(active).not.toBeNull();
        expect(active!.querySelectorAll("script")).toHaveLength(0);
        expect(
          active!
            .querySelectorAll("img")
            .filter((el) => el.hasAttribute("onerror")),
        ).toHaveLength(0);
        expect(
          active!
            .querySelectorAll("svg")
            .filter((el) => el.hasAttribute("onload")),
        ).toHaveLength(0);
        expect(
          active!
            .querySelectorAll("a")
            .filter((a) =>
              (a.getAttribute("href") ?? "")
                .trim()
                .toLowerCase()
                .startsWith("javascript:"),
            ),
        ).toHaveLength(0);
        expect(portal.unhandledRejections).toEqual([]);
      } finally {
        portal.cleanup();
      }
    }
  });

  it("FR-009: handles 401 session expiry, 403 role denial, 500/network failures, and empty states gracefully", async () => {
    // HTTP 401 mid-session on /api/projects -> saves query + renders /oauth2/start sign-in gate
    const expiredPortal = mountPortalDom({
      initialUrl: "https://gwrk.gforge.ai/?view=portfolio",
      fetchHandler: async (rawUrl) => {
        const parsed = new URL(rawUrl, "https://gwrk.gforge.ai");
        if (parsed.pathname === "/api/auth/session") {
          return makeResponse(200, {
            ok: true,
            expiresAt: "2026-12-30T00:00:00.000Z",
            csrfToken: "csrf-expiring",
          });
        }
        return makeResponse(401, { ok: false, code: "AUTH_REQUIRED" });
      },
    });
    try {
      await flushAsync();
      expect(expiredPortal.sessionMap.get("gwrk_post_auth_query")).toContain(
        "view=portfolio",
      );
      expect(
        expiredPortal.activePanel()?.querySelector('a[href="/oauth2/start"]'),
      ).not.toBeNull();
      expect(expiredPortal.unhandledRejections).toEqual([]);
    } finally {
      expiredPortal.cleanup();
    }

    // HTTP 403 role denial -> shows access denied notice without leaking other project slugs
    const deniedPortal = mountPortalDom({
      initialUrl:
        "https://gwrk.gforge.ai/?project=secret-proj&view=initiatives&stage=open",
      fetchHandler: async (rawUrl) => {
        const parsed = new URL(rawUrl, "https://gwrk.gforge.ai");
        if (parsed.pathname === "/api/auth/session") {
          return makeResponse(200, {
            ok: true,
            expiresAt: "2026-12-30T00:00:00.000Z",
            csrfToken: "csrf-403",
          });
        }
        return makeResponse(403, {
          ok: false,
          code: "FORBIDDEN",
          error: "Project role required",
        });
      },
    });
    try {
      await flushAsync();
      const active = deniedPortal.activePanel();
      expect(active).not.toBeNull();
      expect(active?.textContent).toMatch(
        /403|forbidden|denied|access|permission|role/i,
      );
      expect(active?.textContent).not.toContain("alpha-ops");
      expect(deniedPortal.unhandledRejections).toEqual([]);
    } finally {
      deniedPortal.cleanup();
    }

    // HTTP 500 and network failure -> shows recoverable error banner with Portfolio link
    for (const mode of ["500", "network"] as const) {
      const errorPortal = mountPortalDom({
        initialUrl: "https://gwrk.gforge.ai/?project=gwrk&view=plan",
        fetchHandler: async (rawUrl) => {
          const parsed = new URL(rawUrl, "https://gwrk.gforge.ai");
          if (parsed.pathname === "/api/auth/session") {
            return makeResponse(200, {
              ok: true,
              expiresAt: "2026-12-30T00:00:00.000Z",
              csrfToken: `csrf-${mode}`,
            });
          }
          if (mode === "network") {
            throw new Error("ECONNREFUSED");
          }
          return makeResponse(500, { ok: false, code: "INTERNAL_ERROR" });
        },
      });
      try {
        await flushAsync();
        const active = errorPortal.activePanel();
        expect(active).not.toBeNull();
        expect(active?.textContent).toMatch(
          /error|failed|500|ECONNREFUSED|unavailable/i,
        );
        expect(hasQueryLink(active!, { view: "portfolio" })).toBe(true);
        expect(errorPortal.unhandledRejections).toEqual([]);
      } finally {
        errorPortal.cleanup();
      }
    }

    // Empty state: zero authorized projects on Portfolio
    const emptyPortal = mountPortalDom({
      initialUrl: "https://gwrk.gforge.ai/?view=portfolio",
      fetchHandler: async (rawUrl) => {
        const parsed = new URL(rawUrl, "https://gwrk.gforge.ai");
        if (parsed.pathname === "/api/auth/session") {
          return makeResponse(200, {
            ok: true,
            expiresAt: "2026-12-30T00:00:00.000Z",
            csrfToken: "csrf-empty",
          });
        }
        return makeResponse(
          200,
          ProjectsResponseSchema.parse({ projects: [] }),
        );
      },
    });
    try {
      await flushAsync();
      const active = emptyPortal.activePanel();
      expect(active).not.toBeNull();
      expect(active?.textContent).toMatch(/no .*project|empty|0/i);
      expect(emptyPortal.unhandledRejections).toEqual([]);
    } finally {
      emptyPortal.cleanup();
    }
  });

  it("FR-008 / FR-009: cancels Initiatives search debounce timer on navigation and change without throwing or hijacking", async () => {
    const mocks = buildFeature057Mocks();
    const flushFakeAsync = async () => {
      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(0);
      }
    };

    // 1. Typing in #portal-initiatives-search then navigating to #home before 180ms
    vi.useFakeTimers();
    const homePortal = mountPortalDom({
      initialUrl:
        "https://gwrk.gforge.ai/?project=gwrk&view=initiatives&stage=open",
      fetchHandler: makeAuthenticatedFeature057Fetch(mocks),
    });
    try {
      await flushFakeAsync();
      const searchInput = homePortal.document.getElementById(
        "portal-initiatives-search",
      );
      expect(searchInput).not.toBeNull();
      const featuresCallsBefore = homePortal.fetchCalls.filter((c) =>
        c.url.startsWith("/api/plan/features"),
      ).length;

      searchInput!.value = "phone";
      searchInput!.dispatchEvent({ type: "input" });

      const homeBtn = homePortal.document.querySelector(
        '[data-view-btn="home"]',
      );
      expect(homeBtn).not.toBeNull();
      homeBtn!.click();
      expect(homePortal.activePanel()?.getAttribute("data-view-panel")).toBe(
        "home",
      );
      expect(homePortal.location.hash).toBe("#home");
      expect(homePortal.location.search).toBe("");

      await vi.advanceTimersByTimeAsync(250);
      await flushFakeAsync();

      expect(homePortal.activePanel()?.getAttribute("data-view-panel")).toBe(
        "home",
      );
      expect(homePortal.location.hash).toBe("#home");
      expect(homePortal.location.search).toBe("");
      expect(
        homePortal.fetchCalls.filter((c) =>
          c.url.startsWith("/api/plan/features"),
        ).length,
      ).toBe(featuresCallsBefore);
      expect(homePortal.unhandledRejections).toEqual([]);
    } finally {
      vi.useRealTimers();
      homePortal.cleanup();
    }

    // 2. Typing in #portal-initiatives-search then navigating to Portfolio (?view=portfolio) before 180ms
    vi.useFakeTimers();
    const portfolioPortal = mountPortalDom({
      initialUrl:
        "https://gwrk.gforge.ai/?project=gwrk&view=initiatives&stage=open",
      fetchHandler: makeAuthenticatedFeature057Fetch(mocks),
    });
    try {
      await flushFakeAsync();
      const searchInput = portfolioPortal.document.getElementById(
        "portal-initiatives-search",
      );
      expect(searchInput).not.toBeNull();
      const featuresCallsBefore = portfolioPortal.fetchCalls.filter((c) =>
        c.url.startsWith("/api/plan/features"),
      ).length;

      searchInput!.value = "phone";
      searchInput!.dispatchEvent({ type: "input" });

      const navPortfolio =
        portfolioPortal.document.getElementById("nav-portfolio-tab");
      expect(navPortfolio).not.toBeNull();
      navPortfolio!.click();
      await flushFakeAsync();

      await vi.advanceTimersByTimeAsync(250);
      await flushFakeAsync();

      expect(portfolioPortal.location.search).toBe("?view=portfolio");
      expect(
        portfolioPortal.fetchCalls.filter((c) =>
          c.url.startsWith("/api/plan/features"),
        ).length,
      ).toBe(featuresCallsBefore);
      expect(portfolioPortal.activePanel()?.textContent).toMatch(
        /enrolled projects/i,
      );
      expect(portfolioPortal.unhandledRejections).toEqual([]);
    } finally {
      vi.useRealTimers();
      portfolioPortal.cleanup();
    }

    // 3. Typing in #portal-initiatives-search then navigating to another workspace tab before 180ms
    vi.useFakeTimers();
    const tabPortal = mountPortalDom({
      initialUrl:
        "https://gwrk.gforge.ai/?project=gwrk&view=initiatives&stage=open",
      fetchHandler: makeAuthenticatedFeature057Fetch(mocks),
    });
    try {
      await flushFakeAsync();
      const searchInput = tabPortal.document.getElementById(
        "portal-initiatives-search",
      );
      expect(searchInput).not.toBeNull();
      const featuresCallsBefore = tabPortal.fetchCalls.filter((c) =>
        c.url.startsWith("/api/plan/features"),
      ).length;

      searchInput!.value = "phone";
      searchInput!.dispatchEvent({ type: "input" });

      const planTabLink = tabPortal
        .activePanel()
        ?.querySelector('a[href="/?project=gwrk&view=plan"]');
      expect(planTabLink).not.toBeNull();
      planTabLink!.click();
      await flushFakeAsync();

      await vi.advanceTimersByTimeAsync(250);
      await flushFakeAsync();

      expect(tabPortal.location.search).toBe("?project=gwrk&view=plan");
      const currentTab = tabPortal
        .activePanel()
        ?.querySelector('nav[aria-label="Project workspace"]')
        ?.querySelector('[aria-current="page"]');
      expect(currentTab?.textContent).toMatch(/plan/i);
      expect(
        tabPortal.fetchCalls.filter((c) =>
          c.url.startsWith("/api/plan/features"),
        ).length,
      ).toBe(featuresCallsBefore);
      expect(tabPortal.unhandledRejections).toEqual([]);
    } finally {
      vi.useRealTimers();
      tabPortal.cleanup();
    }

    // 4. Dispatching change cancels any pending input debounce timer (no duplicate fetch)
    vi.useFakeTimers();
    const changePortal = mountPortalDom({
      initialUrl:
        "https://gwrk.gforge.ai/?project=gwrk&view=initiatives&stage=open",
      fetchHandler: makeAuthenticatedFeature057Fetch(mocks),
    });
    try {
      await flushFakeAsync();
      const searchInput = changePortal.document.getElementById(
        "portal-initiatives-search",
      );
      expect(searchInput).not.toBeNull();
      const featuresCallsInitial = changePortal.fetchCalls.filter((c) =>
        c.url.startsWith("/api/plan/features"),
      ).length;

      searchInput!.value = "phone";
      searchInput!.dispatchEvent({ type: "input" });
      searchInput!.dispatchEvent({ type: "change" });
      await flushFakeAsync();

      const featuresCallsAfterChange = changePortal.fetchCalls.filter((c) =>
        c.url.startsWith("/api/plan/features"),
      ).length;
      expect(featuresCallsAfterChange).toBe(featuresCallsInitial + 1);

      await vi.advanceTimersByTimeAsync(250);
      await flushFakeAsync();

      expect(
        changePortal.fetchCalls.filter((c) =>
          c.url.startsWith("/api/plan/features"),
        ).length,
      ).toBe(featuresCallsAfterChange);
      expect(changePortal.location.search).toContain("q=phone");
      expect(changePortal.unhandledRejections).toEqual([]);
    } finally {
      vi.useRealTimers();
      changePortal.cleanup();
    }
  });

  it("FR-008: clears activeQueryRoute and invalidates in-flight renders when leaving query routes", async () => {
    const mocks = buildFeature057Mocks();

    // 1. Navigating from /?view=portfolio via #header-signin-link or #hero-signin-link to #session
    //    and clicking #probe-session-btn stays on #view-session without fetching /api/projects
    for (const triggerId of [
      "header-signin-link",
      "hero-signin-link",
    ] as const) {
      const portal = mountPortalDom({
        initialUrl: "https://gwrk.gforge.ai/?view=portfolio",
        fetchHandler: makeAuthenticatedFeature057Fetch(mocks),
      });
      try {
        await flushAsync();
        const projectsBefore = portal.fetchCalls.filter((c) =>
          c.url.startsWith("/api/projects"),
        ).length;
        expect(projectsBefore).toBe(1);

        const trigger = portal.document.getElementById(triggerId);
        expect(trigger).not.toBeNull();
        trigger!.click();
        expect(portal.activePanel()?.getAttribute("data-view-panel")).toBe(
          "session",
        );
        expect(portal.location.hash).toBe("#session");

        const probeBtn = portal.document.getElementById("probe-session-btn");
        expect(probeBtn).not.toBeNull();
        probeBtn!.click();
        await flushAsync();

        expect(
          portal.fetchCalls.filter((c) => c.url.startsWith("/api/projects"))
            .length,
        ).toBe(projectsBefore);
        expect(portal.activePanel()?.getAttribute("data-view-panel")).toBe(
          "session",
        );
        expect(portal.location.hash).toBe("#session");
        expect(portal.unhandledRejections).toEqual([]);
      } finally {
        portal.cleanup();
      }
    }

    // 2. Deferred /api/projects failure resolving after leaving /?view=portfolio for #home
    //    must not switch back to #view-portfolio
    let resolveProjects!: (value: ReturnType<typeof makeResponse>) => void;
    const inflightPortal = mountPortalDom({
      initialUrl: "https://gwrk.gforge.ai/?view=portfolio",
      fetchHandler: async (rawUrl) => {
        const parsed = new URL(rawUrl, "https://gwrk.gforge.ai");
        if (parsed.pathname === "/api/auth/session") {
          return makeResponse(200, {
            ok: true,
            expiresAt: "2026-12-30T00:00:00.000Z",
            csrfToken: "csrf-inflight-projects",
          });
        }
        if (parsed.pathname === "/api/projects") {
          return new Promise((resolve) => {
            resolveProjects = resolve;
          });
        }
        throw new Error(`Unexpected fetch: ${rawUrl}`);
      },
    });
    try {
      await flushAsync();
      expect(typeof resolveProjects).toBe("function");

      const homeBtn = inflightPortal.document.querySelector(
        '[data-view-btn="home"]',
      );
      expect(homeBtn).not.toBeNull();
      homeBtn!.click();
      expect(
        inflightPortal.activePanel()?.getAttribute("data-view-panel"),
      ).toBe("home");
      expect(inflightPortal.location.hash).toBe("#home");

      resolveProjects(
        makeResponse(500, {
          ok: false,
          code: "INTERNAL_ERROR",
          error: "Upstream unavailable",
        }),
      );
      await flushAsync();

      expect(
        inflightPortal.activePanel()?.getAttribute("data-view-panel"),
      ).toBe("home");
      expect(inflightPortal.location.hash).toBe("#home");
      expect(inflightPortal.unhandledRejections).toEqual([]);
    } finally {
      inflightPortal.cleanup();
    }
  });
});

/* =========================================================================
 * Phase 4 (FR-010 / US-007 / TR-010 / TC-007):
 * Authenticated Level 2 and Level 3 Initiative Detail and Run Log Viewer
 * ========================================================================= */

function buildFeature057InitiativeDetailMocks() {
  const featureDetailPayload = PlanFeatureDetailResponseSchema.parse({
    projectId: "proj-gwrk",
    feature: {
      id: "057-remote-phone-home",
      name: "Remote Phone Home and Plan API",
      status: "IN_PROGRESS",
      spTotal: 21,
      phases: [
        {
          id: "057-remote-phone-home/phase-01",
          featureId: "057-remote-phone-home",
          name: "Phase 1 Storage",
          status: "SHIPPED",
          health: "healthy",
          spEstimate: 5,
          seq: 1,
        },
        {
          id: "057-remote-phone-home/phase-02",
          featureId: "057-remote-phone-home",
          name: "Phase 2 HTTP Routes",
          status: "IN_PROGRESS",
          health: "healthy",
          spEstimate: 8,
          seq: 2,
        },
        {
          id: "057-remote-phone-home/phase-03",
          featureId: "057-remote-phone-home",
          name: "Phase 3 Auth Wiring",
          status: "DEFINED",
          health: "healthy",
          spEstimate: 5,
          seq: 3,
        },
        {
          id: "057-remote-phone-home/phase-04",
          featureId: "057-remote-phone-home",
          name: "Phase 4 Rollout",
          status: "PLANNED",
          health: "healthy",
          spEstimate: 3,
          seq: 4,
        },
      ],
    },
    phases: [
      {
        id: "057-remote-phone-home/phase-01",
        name: "Phase 1 Storage",
        status: "SHIPPED",
        health: "healthy",
        spEstimate: 5,
        seq: 1,
        tasks: [
          {
            id: "T001",
            title: "Create remote runs table",
            status: "completed",
            sp: 3,
            gate: {
              path: "specs/057-remote-phone-home/gates/T001-gate.sh",
              exists: true,
              authored: true,
              latestExitCode: 0,
            },
          },
        ],
      },
      {
        id: "057-remote-phone-home/phase-02",
        name: "Phase 2 HTTP Routes",
        status: "IN_PROGRESS",
        health: "healthy",
        spEstimate: 8,
        seq: 2,
        tasks: [
          {
            id: "T002",
            title: "Wire GET /api/plan/features detail route",
            status: "in_progress",
            sp: 5,
            gate: {
              path: "specs/057-remote-phone-home/gates/T002-gate.sh",
              exists: true,
              authored: true,
              latestExitCode: 1,
            },
          },
        ],
      },
      {
        id: "057-remote-phone-home/phase-03",
        name: "Phase 3 Auth Wiring",
        status: "DEFINED",
        health: "healthy",
        spEstimate: 5,
        seq: 3,
        tasks: [
          {
            id: "T003",
            title: "Add redacted run log snippet endpoint",
            status: "open",
            sp: 3,
            gate: {
              path: "specs/057-remote-phone-home/gates/T003-gate.sh",
              exists: false,
              authored: false,
              latestExitCode: null,
            },
          },
        ],
      },
      {
        id: "057-remote-phone-home/phase-04",
        name: "Phase 4 Rollout",
        status: "PLANNED",
        health: "healthy",
        spEstimate: 3,
        seq: 4,
        tasks: [],
      },
    ],
    commitments: [
      {
        kind: "spec",
        path: "specs/057-remote-phone-home/spec.md",
        exists: true,
      },
      {
        kind: "plan",
        path: "specs/057-remote-phone-home/plan.md",
        exists: true,
      },
      {
        kind: "tasks",
        path: "specs/057-remote-phone-home/tasks.json",
        exists: false,
      },
      {
        kind: "contracts",
        path: "specs/057-remote-phone-home/contracts",
        exists: true,
      },
      {
        kind: "gates",
        path: "specs/057-remote-phone-home/gates",
        exists: true,
      },
    ],
    openPrs: [
      {
        featureId: "057-remote-phone-home",
        phaseId: "phase-02",
        prNumber: 274,
        prUrl: "https://github.com/gforge-esc/gwrk/pull/274",
      },
    ],
    recentRuns: [
      {
        id: 14552,
        projectId: "proj-gwrk",
        featureId: "057-remote-phone-home",
        phaseId: "phase-02",
        command: "gwrk ship",
        agentBackend: "agy",
        model: "gemini-neon",
        workflow: "gwrk-ship",
        attempt: 1,
        startedAt: "2026-12-29T23:10:00.000Z",
        finishedAt: "2026-12-29T23:13:05.000Z",
        exitCode: 0,
        durationS: 185,
        gateResult: "PASS",
        reviewVerdict: "GO",
        retryReason: null,
        filesChanged: 5,
        linesAdded: 180,
        linesDeleted: 14,
        prNumber: 274,
        prUrl: "https://github.com/gforge-esc/gwrk/pull/274",
        status: "open",
        mergeCommitSha: null,
        deviceId: "dev-1",
        hostname: "runner-1",
        tokensIn: 9500,
        tokensOut: 2800,
        costUsd: 0.11,
      },
      {
        id: 14551,
        projectId: "proj-gwrk",
        featureId: "057-remote-phone-home",
        phaseId: "phase-01",
        command: "gwrk ship",
        agentBackend: "claude",
        model: "sonnet",
        workflow: "gwrk-ship",
        attempt: 1,
        startedAt: "2026-12-29T22:10:00.000Z",
        finishedAt: "2026-12-29T22:11:35.000Z",
        exitCode: 1,
        durationS: 95,
        gateResult: "FAIL",
        reviewVerdict: "NO-GO",
        retryReason: "T002 gate failed",
        filesChanged: 2,
        linesAdded: 40,
        linesDeleted: 8,
        prNumber: null,
        prUrl: null,
        status: "failed",
        mergeCommitSha: null,
        deviceId: "dev-1",
        hostname: "runner-1",
        tokensIn: 6200,
        tokensOut: 1900,
        costUsd: 0.08,
      },
    ],
  });

  const runDetail14552 = RunDetailResponseSchema.parse({
    projectId: "proj-gwrk",
    run: {
      ...featureDetailPayload.recentRuns[0],
      logSnippet:
        "[REDACTED] gate T001 passed\n[exit:0 | 185s] review verdict GO",
    },
  });

  const runDetail14551 = RunDetailResponseSchema.parse({
    projectId: "proj-gwrk",
    run: {
      ...featureDetailPayload.recentRuns[1],
      logSnippet: "T002 gate failed with exit 1\n[exit:1 | 95s]",
    },
  });

  return {
    featureDetailPayload,
    runDetail14552,
    runDetail14551,
  };
}

function findPhaseDetails(
  root: DomElement,
  phaseShortId: string,
  phaseName: string,
): DomElement | undefined {
  return root.querySelectorAll("details").find((d) => {
    const summaryText = d.querySelector("summary")?.textContent ?? "";
    if (summaryText.includes("14552") || summaryText.includes("14551")) {
      return false;
    }
    return (
      summaryText.includes(phaseName) || summaryText.includes(phaseShortId)
    );
  });
}

function findRunDetails(
  root: DomElement,
  runId: number,
): DomElement | undefined {
  return root.querySelectorAll("details").find((d) => {
    const summaryText = d.querySelector("summary")?.textContent ?? "";
    return summaryText.includes(String(runId));
  });
}

describe("FR-010 / US-007 / TR-010: Authenticated Level 2 and Level 3 Initiative Detail and Run Log Viewer", () => {
  it("FR-010: renders Level 2 and Level 3 Initiative detail with phases, 1:1 gates, commitments, and run log viewer", async () => {
    const baseMocks = buildFeature057Mocks();
    const detailMocks = buildFeature057InitiativeDetailMocks();

    const detailFetch: FetchHandler = async (rawUrl) => {
      const parsed = new URL(rawUrl, "https://gwrk.gforge.ai");
      if (parsed.pathname === "/api/auth/session") {
        return makeResponse(200, {
          ok: true,
          expiresAt: "2026-12-30T00:00:00.000Z",
          csrfToken: "csrf-058-l2-l3",
        });
      }
      if (parsed.pathname === "/api/projects") {
        return makeResponse(200, baseMocks.projectsPayload);
      }
      if (parsed.pathname === "/api/plan/features/057-remote-phone-home") {
        return makeResponse(200, detailMocks.featureDetailPayload);
      }
      if (parsed.pathname === "/api/runs") {
        const runId = parsed.searchParams.get("runId");
        if (runId === "14552") {
          return makeResponse(200, detailMocks.runDetail14552);
        }
        if (runId === "14551") {
          return makeResponse(200, detailMocks.runDetail14551);
        }
        return makeResponse(200, baseMocks.runsPayload);
      }
      throw new Error(`Unexpected fetch in Level 2/3 mock: ${rawUrl}`);
    };

    // 1. Deep-linked Initiative with short ?phase=phase-02 and ?run=14552
    const portal = mountPortalDom({
      initialUrl:
        "https://gwrk.gforge.ai/?project=gwrk&initiative=057-remote-phone-home&phase=phase-02&run=14552",
      fetchHandler: detailFetch,
    });
    try {
      await flushAsync();

      const splash = portal.document.getElementById("splash-curtain");
      expect(splash?.getAttribute("data-dismissed")).toBe("true");

      const featureCall = portal.fetchCalls.find((c) => {
        const u = new URL(c.url, "https://gwrk.gforge.ai");
        return (
          u.pathname === "/api/plan/features/057-remote-phone-home" &&
          u.searchParams.get("project") === "gwrk"
        );
      });
      expect(featureCall).toBeDefined();
      expect(featureCall?.init?.credentials).toBe("same-origin");

      const runCall14552 = portal.fetchCalls.find((c) => {
        const u = new URL(c.url, "https://gwrk.gforge.ai");
        return (
          u.pathname === "/api/runs" &&
          u.searchParams.get("project") === "gwrk" &&
          u.searchParams.get("runId") === "14552"
        );
      });
      expect(runCall14552).toBeDefined();
      expect(runCall14552?.init?.credentials).toBe("same-origin");

      const active = portal.activePanel();
      expect(active).not.toBeNull();
      const fullText = active?.textContent ?? "";

      // Initiative header: ID, name, lifecycle stage, total SP, open PR badge, CLI hint
      expect(fullText).toContain("057-remote-phone-home");
      expect(fullText).toContain("Remote Phone Home and Plan API");
      expect(fullText).toContain("IN_PROGRESS");
      expect(fullText).toContain("21");
      expect(fullText).toContain("274");
      expect(fullText).toContain("/gwrk status 057-remote-phone-home");
      expect(
        active?.querySelector(
          'a[href="https://github.com/gforge-esc/gwrk/pull/274"]',
        ),
      ).not.toBeNull();

      // Phases rendered as native <details> with auto-open and highlight semantics
      const phase1 = findPhaseDetails(active!, "phase-01", "Phase 1 Storage");
      const phase2 = findPhaseDetails(
        active!,
        "phase-02",
        "Phase 2 HTTP Routes",
      );
      const phase3 = findPhaseDetails(
        active!,
        "phase-03",
        "Phase 3 Auth Wiring",
      );
      const phase4 = findPhaseDetails(active!, "phase-04", "Phase 4 Rollout");
      expect(phase1).toBeDefined();
      expect(phase2).toBeDefined();
      expect(phase3).toBeDefined();
      expect(phase4).toBeDefined();

      // SHIPPED (phase-01) and PLANNED (phase-04) remain collapsed; IN_PROGRESS target (phase-02)
      // is auto-opened and highlighted; DEFINED (phase-03) is auto-opened without highlight.
      expect(phase1?.open).toBe(false);
      expect(phase1?.getAttribute("data-highlighted")).not.toBe("true");
      expect(phase2?.open).toBe(true);
      expect(phase2?.getAttribute("data-highlighted")).toBe("true");
      expect(phase3?.open).toBe(true);
      expect(phase3?.getAttribute("data-highlighted")).not.toBe("true");
      expect(phase4?.open).toBe(false);
      expect(phase4?.getAttribute("data-highlighted")).not.toBe("true");

      // Tasks and 1:1 Gate metadata (AX-001, AX-002, AX-006)
      expect(phase1?.textContent).toContain("T001");
      expect(phase1?.textContent).toContain("Create remote runs table");
      expect(phase1?.textContent).toContain(
        "specs/057-remote-phone-home/gates/T001-gate.sh",
      );
      expect(phase1?.textContent).toContain("# AUTHORED");
      expect(phase1?.textContent).toContain("EXIT 0");

      expect(phase2?.textContent).toContain("T002");
      expect(phase2?.textContent).toContain(
        "Wire GET /api/plan/features detail route",
      );
      expect(phase2?.textContent).toContain(
        "specs/057-remote-phone-home/gates/T002-gate.sh",
      );
      expect(phase2?.textContent).toContain("# AUTHORED");
      expect(phase2?.textContent).toContain("EXIT 1");

      expect(phase3?.textContent).toContain("T003");
      expect(phase3?.textContent).toContain(
        "Add redacted run log snippet endpoint",
      );
      expect(phase3?.textContent).toContain(
        "specs/057-remote-phone-home/gates/T003-gate.sh",
      );
      expect(phase3?.textContent).toContain("PENDING");
      expect(phase3?.textContent).not.toContain("# AUTHORED");
      expect(phase3?.textContent).toMatch(
        /missing|absent|not found|unauthored/i,
      );

      // Tracked Commitments (AX-003)
      for (const commitment of detailMocks.featureDetailPayload.commitments) {
        expect(fullText).toContain(commitment.path);
        expect(fullText.toLowerCase()).toContain(commitment.kind);
      }

      // Execution Runs rendered as native <details> with auto-open/highlight on ?run=14552
      const run14552 = findRunDetails(active!, 14552);
      const run14551 = findRunDetails(active!, 14551);
      expect(run14552).toBeDefined();
      expect(run14551).toBeDefined();
      expect(run14552?.open).toBe(true);
      expect(run14552?.getAttribute("data-highlighted")).toBe("true");
      expect(run14552?.textContent).toContain("agy");
      expect(run14552?.textContent).toContain("185");
      expect(run14552?.textContent).toContain("PASS");
      expect(run14552?.textContent).toContain("GO");

      const code14552 = run14552?.querySelector("pre code");
      expect(code14552).not.toBeNull();
      expect(code14552?.textContent).toContain("[REDACTED] gate T001 passed");

      expect(run14551?.open).toBe(false);
      expect(run14551?.getAttribute("data-highlighted")).not.toBe("true");
      expect(run14551?.textContent).toContain("claude");
      expect(run14551?.textContent).toContain("95");
      expect(run14551?.textContent).toContain("FAIL");
      expect(run14551?.textContent).toContain("NO-GO");

      // Expanding non-deep-linked run <details> fetches GET /api/runs?project=gwrk&runId=14551 on demand
      run14551!.open = true;
      run14551!.dispatchEvent({ type: "toggle" });
      await flushAsync();
      const hasRun14551Fetch = () =>
        portal.fetchCalls.some((c) => {
          const u = new URL(c.url, "https://gwrk.gforge.ai");
          return (
            u.pathname === "/api/runs" &&
            u.searchParams.get("project") === "gwrk" &&
            u.searchParams.get("runId") === "14551"
          );
        });
      if (!hasRun14551Fetch()) {
        run14551!.querySelector("summary")?.click();
        await flushAsync();
      }
      expect(hasRun14551Fetch()).toBe(true);
      const code14551 = run14551?.querySelector("pre code");
      expect(code14551).not.toBeNull();
      expect(code14551?.textContent).toContain("T002 gate failed with exit 1");

      // AX-004: Zero UI actions ratify ADRs or merge protected branches
      const forbiddenAction = active!
        .querySelectorAll("button, input[type='submit'], form")
        .find((el) =>
          /ratify|approve adr|merge pr|merge branch/i.test(el.textContent),
        );
      expect(forbiddenAction).toBeUndefined();
      expect(
        portal.fetchCalls.some((c) => {
          const method = (c.init?.method ?? "GET").toUpperCase();
          return method !== "GET" && method !== "HEAD";
        }),
      ).toBe(false);
      expect(portal.unhandledRejections).toEqual([]);
    } finally {
      portal.cleanup();
    }

    // 2. Full featureId/phase-NN matching on ?phase auto-opens and highlights a SHIPPED phase
    const fullPhasePortal = mountPortalDom({
      initialUrl:
        "https://gwrk.gforge.ai/?project=gwrk&initiative=057-remote-phone-home&phase=057-remote-phone-home%2Fphase-01",
      fetchHandler: detailFetch,
    });
    try {
      await flushAsync();
      const active = fullPhasePortal.activePanel();
      expect(active).not.toBeNull();
      const phase1 = findPhaseDetails(active!, "phase-01", "Phase 1 Storage");
      const phase2 = findPhaseDetails(
        active!,
        "phase-02",
        "Phase 2 HTTP Routes",
      );
      expect(phase1?.open).toBe(true);
      expect(phase1?.getAttribute("data-highlighted")).toBe("true");
      expect(phase2?.open).toBe(true);
      expect(phase2?.getAttribute("data-highlighted")).not.toBe("true");
      expect(fullPhasePortal.unhandledRejections).toEqual([]);
    } finally {
      fullPhasePortal.cleanup();
    }
  });

  it("FR-010: handles HTTP 404 initiative not found, unavailable/null run logs, empty sections, and 401/403 errors", async () => {
    const baseMocks = buildFeature057Mocks();
    const detailMocks = buildFeature057InitiativeDetailMocks();

    // 1. HTTP 404 on GET /api/plan/features/:featureId -> Initiative-not-found notice + link back to Initiatives
    const notFoundPortal = mountPortalDom({
      initialUrl:
        "https://gwrk.gforge.ai/?project=gwrk&initiative=999-missing-feature",
      fetchHandler: async (rawUrl) => {
        const parsed = new URL(rawUrl, "https://gwrk.gforge.ai");
        if (parsed.pathname === "/api/auth/session") {
          return makeResponse(200, {
            ok: true,
            expiresAt: "2026-12-30T00:00:00.000Z",
            csrfToken: "csrf-404",
          });
        }
        if (parsed.pathname === "/api/projects") {
          return makeResponse(200, baseMocks.projectsPayload);
        }
        return makeResponse(404, {
          ok: false,
          code: "NOT_FOUND",
          error: "Initiative not found",
        });
      },
    });
    try {
      await flushAsync();
      const active = notFoundPortal.activePanel();
      expect(active).not.toBeNull();
      expect(active?.textContent).toMatch(/not found|404|missing/i);
      expect(
        hasQueryLink(active!, {
          project: "gwrk",
          view: "initiatives",
          stage: "open",
        }),
      ).toBe(true);
      expect(notFoundPortal.unhandledRejections).toEqual([]);
    } finally {
      notFoundPortal.cleanup();
    }

    // 2. HTTP 404 and null logSnippet on GET /api/runs?runId= -> unavailable log fallback
    for (const runLogMode of ["404", "null"] as const) {
      const logUnavailablePortal = mountPortalDom({
        initialUrl:
          "https://gwrk.gforge.ai/?project=gwrk&initiative=057-remote-phone-home&run=14552",
        fetchHandler: async (rawUrl) => {
          const parsed = new URL(rawUrl, "https://gwrk.gforge.ai");
          if (parsed.pathname === "/api/auth/session") {
            return makeResponse(200, {
              ok: true,
              expiresAt: "2026-12-30T00:00:00.000Z",
              csrfToken: `csrf-log-${runLogMode}`,
            });
          }
          if (parsed.pathname === "/api/projects") {
            return makeResponse(200, baseMocks.projectsPayload);
          }
          if (parsed.pathname === "/api/plan/features/057-remote-phone-home") {
            return makeResponse(200, detailMocks.featureDetailPayload);
          }
          if (parsed.pathname === "/api/runs") {
            if (runLogMode === "404") {
              return makeResponse(404, {
                ok: false,
                code: "NOT_FOUND",
                error: "Run not found",
              });
            }
            return makeResponse(
              200,
              RunDetailResponseSchema.parse({
                projectId: "proj-gwrk",
                run: {
                  ...detailMocks.featureDetailPayload.recentRuns[0],
                  logSnippet: null,
                },
              }),
            );
          }
          return makeResponse(200, baseMocks.runsPayload);
        },
      });
      try {
        await flushAsync();
        const active = logUnavailablePortal.activePanel();
        expect(active).not.toBeNull();
        expect(active?.textContent).toContain("057-remote-phone-home");
        expect(active?.textContent).toMatch(
          /Log output unavailable for this run\./i,
        );
        expect(logUnavailablePortal.unhandledRejections).toEqual([]);
      } finally {
        logUnavailablePortal.cleanup();
      }
    }

    // 3. Empty phases, commitments, openPrs, and recentRuns render clean empty-section notices
    const emptyDetailPayload = PlanFeatureDetailResponseSchema.parse({
      projectId: "proj-gwrk",
      feature: {
        id: "059-empty-initiative",
        name: "Empty Initiative",
        status: "PLANNED",
        spTotal: 0,
        phases: [],
      },
      phases: [],
      commitments: [],
      openPrs: [],
      recentRuns: [],
    });
    const emptyPortal = mountPortalDom({
      initialUrl:
        "https://gwrk.gforge.ai/?project=gwrk&initiative=059-empty-initiative",
      fetchHandler: async (rawUrl) => {
        const parsed = new URL(rawUrl, "https://gwrk.gforge.ai");
        if (parsed.pathname === "/api/auth/session") {
          return makeResponse(200, {
            ok: true,
            expiresAt: "2026-12-30T00:00:00.000Z",
            csrfToken: "csrf-empty-detail",
          });
        }
        if (parsed.pathname === "/api/projects") {
          return makeResponse(200, baseMocks.projectsPayload);
        }
        if (parsed.pathname === "/api/plan/features/059-empty-initiative") {
          return makeResponse(200, emptyDetailPayload);
        }
        return makeResponse(200, baseMocks.runsPayload);
      },
    });
    try {
      await flushAsync();
      const active = emptyPortal.activePanel();
      expect(active).not.toBeNull();
      const text = active?.textContent ?? "";
      expect(text).toContain("059-empty-initiative");
      expect(text).toMatch(/no .*phase|empty/i);
      expect(text).toMatch(/no .*commitment|empty/i);
      expect(text).toMatch(/no .*run|empty/i);
      expect(text).not.toContain("undefined");
      expect(emptyPortal.unhandledRejections).toEqual([]);
    } finally {
      emptyPortal.cleanup();
    }

    // 4. HTTP 401 and 403 on Initiative detail preserve OAuth target and fail closed
    const unauthDetailPortal = mountPortalDom({
      initialUrl:
        "https://gwrk.gforge.ai/?project=gwrk&initiative=057-remote-phone-home&phase=phase-02",
      fetchHandler: async (rawUrl) => {
        const parsed = new URL(rawUrl, "https://gwrk.gforge.ai");
        if (parsed.pathname === "/api/auth/session") {
          return makeResponse(200, {
            ok: true,
            expiresAt: "2026-12-30T00:00:00.000Z",
            csrfToken: "csrf-401-detail",
          });
        }
        return makeResponse(401, { ok: false, code: "AUTH_REQUIRED" });
      },
    });
    try {
      await flushAsync();
      const saved = unauthDetailPortal.sessionMap.get("gwrk_post_auth_query");
      expect(saved).toContain("initiative=057-remote-phone-home");
      expect(
        unauthDetailPortal
          .activePanel()
          ?.querySelector('a[href="/oauth2/start"]'),
      ).not.toBeNull();
      expect(unauthDetailPortal.unhandledRejections).toEqual([]);
    } finally {
      unauthDetailPortal.cleanup();
    }

    const forbiddenDetailPortal = mountPortalDom({
      initialUrl:
        "https://gwrk.gforge.ai/?project=secret-proj&initiative=057-remote-phone-home",
      fetchHandler: async (rawUrl) => {
        const parsed = new URL(rawUrl, "https://gwrk.gforge.ai");
        if (parsed.pathname === "/api/auth/session") {
          return makeResponse(200, {
            ok: true,
            expiresAt: "2026-12-30T00:00:00.000Z",
            csrfToken: "csrf-403-detail",
          });
        }
        return makeResponse(403, {
          ok: false,
          code: "FORBIDDEN",
          error: "Project role required",
        });
      },
    });
    try {
      await flushAsync();
      const active = forbiddenDetailPortal.activePanel();
      expect(active).not.toBeNull();
      expect(active?.textContent).toMatch(
        /403|forbidden|denied|access|permission|role/i,
      );
      expect(active?.textContent).not.toContain("alpha-ops");
      expect(forbiddenDetailPortal.unhandledRejections).toEqual([]);
    } finally {
      forbiddenDetailPortal.cleanup();
    }
  });

  it("FR-010: escapes XSS payloads in Level 2 tasks, gates, commitments, PR links, and Level 3 run logSnippet", async () => {
    const baseMocks = buildFeature057Mocks();
    const detailMocks = buildFeature057InitiativeDetailMocks();

    const xssDetailPayload = PlanFeatureDetailResponseSchema.parse({
      ...detailMocks.featureDetailPayload,
      feature: {
        ...detailMocks.featureDetailPayload.feature,
        name: '<script>window.__xss=10</script>Remote & "Quoted"',
      },
      phases: [
        {
          ...detailMocks.featureDetailPayload.phases[1],
          name: '<img src=x onerror="window.__xss=11">Phase 2',
          tasks: [
            {
              ...detailMocks.featureDetailPayload.phases[1].tasks[0],
              title: '<svg onload="window.__xss=12">Task XSS',
              gate: {
                ...detailMocks.featureDetailPayload.phases[1].tasks[0].gate,
                path: "specs/<script>x</script>/T002-gate.sh",
              },
            },
          ],
        },
      ],
      commitments: [
        {
          kind: "spec",
          path: 'specs/<img src=x onerror="window.__xss=13">/spec.md',
          exists: true,
        },
      ],
      openPrs: [
        {
          featureId: "057-remote-phone-home",
          phaseId: "phase-02",
          prNumber: 274,
          prUrl: "javascript:alert(1)",
        },
      ],
    });

    const xssRunDetail = RunDetailResponseSchema.parse({
      projectId: "proj-gwrk",
      run: {
        ...detailMocks.featureDetailPayload.recentRuns[0],
        logSnippet:
          '<script>window.__xss=14</script><img src=x onerror="window.__xss=15"> & "quoted"',
      },
    });

    const portal = mountPortalDom({
      initialUrl:
        "https://gwrk.gforge.ai/?project=gwrk&initiative=057-remote-phone-home&phase=phase-02&run=14552",
      fetchHandler: async (rawUrl) => {
        const parsed = new URL(rawUrl, "https://gwrk.gforge.ai");
        if (parsed.pathname === "/api/auth/session") {
          return makeResponse(200, {
            ok: true,
            expiresAt: "2026-12-30T00:00:00.000Z",
            csrfToken: "csrf-xss-l2-l3",
          });
        }
        if (parsed.pathname === "/api/projects") {
          return makeResponse(200, baseMocks.projectsPayload);
        }
        if (parsed.pathname === "/api/plan/features/057-remote-phone-home") {
          return makeResponse(200, xssDetailPayload);
        }
        if (parsed.pathname === "/api/runs") {
          return makeResponse(200, xssRunDetail);
        }
        return makeResponse(200, baseMocks.runsPayload);
      },
    });
    try {
      await flushAsync();
      const active = portal.activePanel();
      expect(active).not.toBeNull();
      expect(active!.querySelectorAll("script")).toHaveLength(0);
      expect(
        active!
          .querySelectorAll("img")
          .filter((el) => el.hasAttribute("onerror")),
      ).toHaveLength(0);
      expect(
        active!
          .querySelectorAll("svg")
          .filter((el) => el.hasAttribute("onload")),
      ).toHaveLength(0);
      expect(
        active!
          .querySelectorAll("a")
          .filter((a) =>
            (a.getAttribute("href") ?? "")
              .trim()
              .toLowerCase()
              .startsWith("javascript:"),
          ),
      ).toHaveLength(0);

      const codeEl = active?.querySelector("pre code");
      expect(codeEl).not.toBeNull();
      expect(codeEl?.textContent).toContain("<script>window.__xss=14</script>");
      expect(portal.unhandledRejections).toEqual([]);
    } finally {
      portal.cleanup();
    }
  });

  it("FR-010: ignores stale in-flight run log responses after navigating away and avoids duplicate log fetches", async () => {
    const baseMocks = buildFeature057Mocks();
    const detailMocks = buildFeature057InitiativeDetailMocks();

    // 1. Stale in-flight GET /api/runs?runId=14552 returning 401 after navigating to #home does not hijack navigation
    let resolveRunLog!: (value: ReturnType<typeof makeResponse>) => void;
    const stalePortal = mountPortalDom({
      initialUrl:
        "https://gwrk.gforge.ai/?project=gwrk&initiative=057-remote-phone-home&run=14552",
      fetchHandler: async (rawUrl) => {
        const parsed = new URL(rawUrl, "https://gwrk.gforge.ai");
        if (parsed.pathname === "/api/auth/session") {
          return makeResponse(200, {
            ok: true,
            expiresAt: "2026-12-30T00:00:00.000Z",
            csrfToken: "csrf-stale-run",
          });
        }
        if (parsed.pathname === "/api/plan/features/057-remote-phone-home") {
          return makeResponse(200, detailMocks.featureDetailPayload);
        }
        if (parsed.pathname === "/api/runs") {
          return new Promise((resolve) => {
            resolveRunLog = resolve;
          });
        }
        return makeResponse(200, baseMocks.projectsPayload);
      },
    });
    try {
      await flushAsync();
      expect(typeof resolveRunLog).toBe("function");

      const homeBtn = stalePortal.document.querySelector(
        '[data-view-btn="home"]',
      );
      expect(homeBtn).not.toBeNull();
      homeBtn!.click();
      expect(stalePortal.activePanel()?.getAttribute("data-view-panel")).toBe(
        "home",
      );

      resolveRunLog(makeResponse(401, { ok: false, code: "AUTH_REQUIRED" }));
      await flushAsync();

      expect(stalePortal.activePanel()?.getAttribute("data-view-panel")).toBe(
        "home",
      );
      expect(stalePortal.location.hash).toBe("#home");
      expect(stalePortal.unhandledRejections).toEqual([]);
    } finally {
      stalePortal.cleanup();
    }

    // 2. Re-toggling an already-loaded run disclosure does not re-fetch /api/runs?runId=14552
    const dedupePortal = mountPortalDom({
      initialUrl:
        "https://gwrk.gforge.ai/?project=gwrk&initiative=057-remote-phone-home&run=14552",
      fetchHandler: async (rawUrl) => {
        const parsed = new URL(rawUrl, "https://gwrk.gforge.ai");
        if (parsed.pathname === "/api/auth/session") {
          return makeResponse(200, {
            ok: true,
            expiresAt: "2026-12-30T00:00:00.000Z",
            csrfToken: "csrf-dedupe-run",
          });
        }
        if (parsed.pathname === "/api/plan/features/057-remote-phone-home") {
          return makeResponse(200, detailMocks.featureDetailPayload);
        }
        if (parsed.pathname === "/api/runs") {
          return makeResponse(200, detailMocks.runDetail14552);
        }
        return makeResponse(200, baseMocks.projectsPayload);
      },
    });
    try {
      await flushAsync();
      const active = dedupePortal.activePanel();
      const run14552 = findRunDetails(active!, 14552);
      expect(run14552).toBeDefined();
      run14552!.open = false;
      run14552!.dispatchEvent({ type: "toggle" });
      run14552!.open = true;
      run14552!.dispatchEvent({ type: "toggle" });
      await flushAsync();

      const run14552Fetches = dedupePortal.fetchCalls.filter((c) => {
        const u = new URL(c.url, "https://gwrk.gforge.ai");
        return (
          u.pathname === "/api/runs" && u.searchParams.get("runId") === "14552"
        );
      });
      expect(run14552Fetches).toHaveLength(1);
      expect(dedupePortal.unhandledRejections).toEqual([]);
    } finally {
      dedupePortal.cleanup();
    }
  });
});
