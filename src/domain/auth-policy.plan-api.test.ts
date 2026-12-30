/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import { classifyHostedRoute } from "./auth-policy.js";

describe("FR-001: classifies portfolio, plan, decisions, and runs routes with fail-closed policy", () => {
  it("TR-001 US-001 classifies all ten portfolio, plan, decisions, and runs route method pairs", () => {
    const readRoutes = [
      { routeId: "api_projects", path: "/api/projects" },
      { routeId: "api_plan_features", path: "/api/plan/features" },
      {
        routeId: "api_plan_feature_detail",
        path: "/api/plan/features/057-remote-phone-home-and-plan-api",
      },
      { routeId: "api_plan_waves", path: "/api/plan/waves?all=true" },
      { routeId: "api_plan_critical", path: "/api/plan/critical" },
      { routeId: "api_plan_verify", path: "/api/plan/verify" },
      { routeId: "api_decisions", path: "/api/decisions?status=Proposed" },
      { routeId: "api_runs_list", path: "/api/runs?feature=057-remote" },
    ] as const;

    for (const route of readRoutes) {
      for (const method of ["GET", "HEAD"] as const) {
        expect(
          classifyHostedRoute({ method, path: route.path }),
          `${method} ${route.path}`,
        ).toEqual({
          allowed: true,
          routeId: route.routeId,
          authPolicy: "google_or_api_key",
          requiredAccess: "read",
          publicRoutable: true,
          requiresCsrfForBrowser: false,
          allowInteractiveRedirect: false,
          noStore: false,
          corsAllowed: false,
        });
      }
    }

    const writeRoutes = [
      { routeId: "api_plan_sync", path: "/api/plan/sync" },
      { routeId: "api_runs_create", path: "/api/runs" },
    ] as const;

    for (const route of writeRoutes) {
      expect(
        classifyHostedRoute({ method: "POST", path: route.path }),
        `POST ${route.path}`,
      ).toEqual({
        allowed: true,
        routeId: route.routeId,
        authPolicy: "google_or_api_key",
        requiredAccess: "operate",
        publicRoutable: true,
        requiresCsrfForBrowser: true,
        allowInteractiveRedirect: false,
        noStore: false,
        corsAllowed: false,
      });
    }
  });

  it("TR-001 US-001 splits GET/HEAD and POST on /api/runs with distinct access and CSRF policies", () => {
    const listPolicy = classifyHostedRoute({
      method: "GET",
      path: "/api/runs",
    });
    const headPolicy = classifyHostedRoute({
      method: "HEAD",
      path: "/api/runs",
    });
    const createPolicy = classifyHostedRoute({
      method: "POST",
      path: "/api/runs",
    });

    expect(listPolicy).toMatchObject({
      allowed: true,
      routeId: "api_runs_list",
      requiredAccess: "read",
      requiresCsrfForBrowser: false,
    });
    expect(headPolicy).toMatchObject({
      allowed: true,
      routeId: "api_runs_list",
      requiredAccess: "read",
      requiresCsrfForBrowser: false,
    });
    expect(createPolicy).toMatchObject({
      allowed: true,
      routeId: "api_runs_create",
      requiredAccess: "operate",
      requiresCsrfForBrowser: true,
    });
  });

  it("TR-001 US-001 rejects dot, traversal, and percent-encoded segments in /api/plan/features/:featureId with 404", () => {
    const traversalPaths = [
      "/api/plan/features/.",
      "/api/plan/features/..",
      "/api/plan/features/%2e",
      "/api/plan/features/%2e%2e",
      "/api/plan/features/%2E%2E",
      "/api/plan/features/057%2fsecret",
      "/api/plan/features/057%5csecret",
      "/api/plan/features/057/extra",
      "/api/plan/unknown",
    ];

    for (const badPath of traversalPaths) {
      expect(
        classifyHostedRoute({ method: "GET", path: badPath }),
        badPath,
      ).toMatchObject({
        allowed: false,
        statusCode: 404,
        code: "ROUTE_NOT_FOUND",
      });
    }
  });

  it("TR-001 US-001 fails closed with 405 METHOD_NOT_ALLOWED on disallowed HTTP methods", () => {
    const disallowed = [
      { method: "POST", path: "/api/projects" },
      { method: "DELETE", path: "/api/projects" },
      { method: "POST", path: "/api/plan/features" },
      { method: "PUT", path: "/api/plan/features/057-remote" },
      { method: "POST", path: "/api/plan/waves" },
      { method: "DELETE", path: "/api/plan/critical" },
      { method: "PATCH", path: "/api/plan/verify" },
      { method: "GET", path: "/api/plan/sync" },
      { method: "HEAD", path: "/api/plan/sync" },
      { method: "POST", path: "/api/decisions" },
      { method: "DELETE", path: "/api/runs" },
      { method: "PUT", path: "/api/runs" },
      { method: "OPTIONS", path: "/api/runs" },
    ];

    for (const req of disallowed) {
      expect(
        classifyHostedRoute(req),
        `${req.method} ${req.path}`,
      ).toMatchObject({
        allowed: false,
        statusCode: 405,
        code: "METHOD_NOT_ALLOWED",
      });
    }
  });
});
