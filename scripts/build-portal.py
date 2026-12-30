#!/usr/bin/env python3
"""Generate the gwrk.gforge.ai portal backed 100% by verbatim quotes and citations from:
- docs/product/FOXTROT-CHARLIE.md
- notes/Foxtrot Charlie Brutal (WISEcode Edit).pdf (images/lead-diagram.png)
- docs/product/WHAT_IS_GWRK.md
- docs/decisions/ADR-014-hosted-production-auth.md
- docs/openapi/gwrk-openapi.yaml

Navigation & Flow:
- `/` (no hash): Always shows the full-screen Splash (`gwrk-draft-logo.jpeg`) with ONLY `[Hit Enter]` in the corner.
- Pressing Enter or clicking `[Hit Enter]` transitions to `#home` (`HOME` — the public landing page, or if authenticated, shows the authenticated session banner and `SESSION` tab).
- Statusline matches gforge.ai's clean 3+3 WebTUI statusbar (`guest@gwrk | ~/home.ts | main` on left; `utf-8 | 1:1 | dark/light` on right).
"""
from __future__ import annotations

import base64
import json
import re
from html import unescape
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import parse_qsl, quote, unquote, urlsplit

import sphinx
import yaml

REPO_ROOT = Path(__file__).resolve().parent.parent
SPHINX_BUILD = REPO_ROOT / "docs/site/_build/html"
OPENAPI_YAML = REPO_ROOT / "docs/openapi/gwrk-openapi.yaml"
SPLASH_IMG = REPO_ROOT / "docs/site/_static/branding/gwrk-splash.jpg"
FLAMINGO_IMG = REPO_ROOT / "docs/site/_static/branding/gwrk-flamingo.jpg"
FAVICON_IMG = REPO_ROOT / "docs/site/_static/branding/gwrk-favicon-64.png"
PORTAL_TS_OUT = REPO_ROOT / "src/server/routes/portal-html.ts"
STATIC_PREVIEW_OUT = REPO_ROOT / "docs/site/_build/portal-preview.html"


def extract_sphinx_body(page_name: str) -> str:
    html_text = (SPHINX_BUILD / page_name).read_text(encoding="utf-8")
    m = re.search(
        r'<div class="documentwrapper">\s*<div class="bodywrapper">\s*<div class="body" role="main">(.*?)</div>\s*</div>\s*</div>',
        html_text,
        re.DOTALL,
    )
    if not m:
        raise RuntimeError(f"Could not extract body from {page_name}")
    body = m.group(1).strip()
    body = re.sub(r'<a class="headerlink"[^>]*>.*?</a>', "", body)
    return rewrite_guide_links(body, Path(page_name).stem)


GUIDE_SLUGS = (
    "index", "foxtrot-charlie", "getting-started", "agent-guide",
    "cli-reference", "hosted-architecture", "api-reference",
)


def rewrite_guide_links(body: str, current_slug: str) -> str:
    def rewrite(match: re.Match) -> str:
        href = unescape(match.group(1))
        url = urlsplit(href)
        if url.scheme or url.netloc:
            return match.group(0)
        if url.path.endswith(".html"):
            slug = url.path.removesuffix(".html")
            if slug not in GUIDE_SLUGS or url.query:
                raise RuntimeError(f"Unmapped guide reference in {current_slug}: {href}")
        elif not url.path and url.fragment:
            slug = current_slug
        else:
            return match.group(0)
        fragment = "/" + quote(unquote(url.fragment), safe="-_.~") if url.fragment else ""
        return f'href="#guide-{slug}{fragment}" data-guide-target="{slug}"'

    return re.sub(r'href="([^"]*)"', rewrite, body)


class PortalLinks(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.guides: dict[str, set[str]] = {}
        self.links: list[str] = []
        self.ids: set[str] = set()
        self.current_guide: str | None = None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values = dict(attrs)
        if values.get("id"):
            self.ids.add(values["id"])
        if tag == "article" and values.get("data-guide-panel"):
            self.current_guide = values["data-guide-panel"]
            self.guides[self.current_guide] = set()
        if self.current_guide and values.get("id"):
            self.guides[self.current_guide].add(values["id"])
        if tag == "a" and values.get("href"):
            self.links.append(values["href"])

    def handle_endtag(self, tag: str) -> None:
        if tag == "article":
            self.current_guide = None


ALLOWED_PORTAL_QUERY_KEYS = frozenset({
    "view",
    "project",
    "stage",
    "status",
    "initiative",
    "phase",
    "run",
})
KNOWN_PORTAL_ANCHORS = frozenset({
    "home",
    "foxtrot",
    "guides",
    "api",
    "session",
    "portfolio",
})


def validate_portal_links(html_doc: str) -> None:
    parsed = PortalLinks()
    parsed.feed(html_doc)
    for href in parsed.links:
        url = urlsplit(href)
        if url.scheme in ("http", "https") and url.netloc:
            continue
        if url.scheme or url.netloc:
            raise RuntimeError(f"Unsafe or unsupported link scheme: {href}")
        if url.path.endswith(".html"):
            raise RuntimeError(f"Unmapped guide reference: {href}")
        if href.startswith("#guide-"):
            slug, _, fragment = href.removeprefix("#guide-").partition("/")
            if slug not in parsed.guides:
                raise RuntimeError(f"Missing guide document: {href}")
            if fragment and unquote(fragment) not in parsed.guides[slug]:
                raise RuntimeError(f"Missing guide anchor: {href}")
            continue
        if url.path == "/oauth2/start" and not url.query and not url.fragment:
            continue
        if url.query:
            if url.path not in ("", "/"):
                raise RuntimeError(f"Unserved internal link: {href}")
            if url.fragment:
                raise RuntimeError(f"Portal query link must not include fragment: {href}")
            pairs = parse_qsl(url.query, keep_blank_values=True)
            if not pairs or any(k not in ALLOWED_PORTAL_QUERY_KEYS for k, _ in pairs):
                raise RuntimeError(f"Disallowed portal query parameter: {href}")
            continue
        if url.path:
            raise RuntimeError(f"Unserved internal link: {href}")
        if url.fragment and url.fragment not in parsed.ids and url.fragment not in KNOWN_PORTAL_ANCHORS:
            raise RuntimeError(f"Missing portal anchor: {href}")



PORTAL_APP_CSS = r"""
    /* =========================================================================
       AUTHENTICATED PORTFOLIO PORTAL (LEVEL 0 & LEVEL 1) — SOLARIZED TUI
       ========================================================================= */
    .portal-app-root {
      display: flex;
      flex-direction: column;
      gap: 1rem;
    }
    .portal-breadcrumbs {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.4rem;
      padding: 0.55rem 1rem;
      background: var(--bg1);
      border-bottom: 1px solid var(--border-subtle);
      font-size: 0.78rem;
      color: var(--fg1);
    }
    .portal-breadcrumbs a {
      color: var(--sol-cyan);
      text-decoration: none;
      font-weight: 700;
    }
    .portal-breadcrumbs a:hover,
    .portal-breadcrumbs a:focus-visible {
      color: var(--flamingo-hot);
      text-decoration: underline;
      outline: none;
    }
    .portal-url-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      padding: 0.45rem 1rem;
      background: var(--bg0);
      border-bottom: 1px solid var(--border-subtle);
      font-size: 0.75rem;
    }
    .portal-url-bar__code {
      color: var(--fg1);
      overflow-x: auto;
      white-space: nowrap;
      max-width: 100%;
    }
    .portal-workspace-nav {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.45rem;
      padding: 0.6rem 1rem;
      background: var(--bg1);
      border-bottom: 2px solid var(--border-subtle);
    }
    .portal-workspace-tab {
      font-family: var(--font-mono);
      font-size: 0.76rem;
      font-weight: 700;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      padding: 0.38rem 0.72rem;
      background: var(--bg0);
      color: var(--fg0);
      border: 1.5px solid var(--border-subtle);
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
    }
    .portal-workspace-tab:hover,
    .portal-workspace-tab:focus-visible {
      border-color: var(--flamingo-hot);
      color: var(--flamingo-hot);
      outline: 2px solid var(--flamingo-hot);
      outline-offset: 2px;
    }
    .portal-workspace-tab[aria-current="page"] {
      background: var(--flamingo-hot);
      color: #fff;
      border-color: var(--flamingo-hot);
      border-bottom-width: 3px;
      text-decoration: underline;
      text-underline-offset: 3px;
    }
    .portal-kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
      gap: 0.85rem;
    }
    .portal-kpi-card {
      background: var(--bg0);
      border: 1.5px solid var(--border-subtle);
      padding: 0.85rem 1rem;
      display: flex;
      flex-direction: column;
      gap: 0.3rem;
    }
    .portal-kpi-card__label {
      font-size: 0.72rem;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--fg1);
    }
    .portal-kpi-card__value {
      font-size: 1.65rem;
      font-weight: 800;
      color: var(--fg0);
      line-height: 1.1;
    }
    .portal-kpi-card__meta {
      font-size: 0.74rem;
      color: var(--sol-cyan);
    }
    .portal-project-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
      gap: 0.9rem;
    }
    .portal-project-card {
      background: var(--bg0);
      border: 1.5px solid var(--border-subtle);
      padding: 1rem;
      display: flex;
      flex-direction: column;
      gap: 0.65rem;
    }
    .portal-project-card__head {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: baseline;
      gap: 0.45rem;
    }
    .portal-project-card__title {
      font-size: 1rem;
      font-weight: 800;
      color: var(--fg0);
    }
    .portal-project-card__meta {
      font-size: 0.78rem;
      color: var(--fg1);
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
    }
    .portal-badge-row {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem;
      align-items: center;
    }
    .tui-badge--red { color: var(--sol-red); }
    .tui-badge--orange { color: var(--sol-orange); }
    .tui-badge--blue { color: var(--sol-blue); }
    .portal-switcher-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.5rem;
    }
    .portal-select,
    .portal-search-input {
      font-family: var(--font-mono);
      font-size: 0.8rem;
      padding: 0.38rem 0.6rem;
      background: var(--bg0);
      color: var(--fg0);
      border: 1.5px solid var(--border-subtle);
    }
    .portal-select:focus-visible,
    .portal-search-input:focus-visible {
      border-color: var(--flamingo-hot);
      outline: 2px solid var(--flamingo-hot);
      outline-offset: 1px;
    }
    .portal-filter-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.65rem;
      margin-bottom: 0.85rem;
    }
    .portal-filter-pills {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem;
    }
    .portal-pill {
      font-family: var(--font-mono);
      font-size: 0.72rem;
      font-weight: 700;
      padding: 0.28rem 0.58rem;
      background: var(--bg0);
      color: var(--fg1);
      border: 1px solid var(--border-subtle);
      text-decoration: none;
      text-transform: uppercase;
    }
    .portal-pill:hover,
    .portal-pill:focus-visible {
      border-color: var(--sol-cyan);
      color: var(--fg0);
      outline: none;
    }
    .portal-pill[data-active="true"] {
      background: var(--sol-cyan);
      color: #002b36;
      border-color: var(--sol-cyan);
    }
    .portal-table-wrap {
      overflow-x: auto;
      max-inline-size: 100%;
      container-type: inline-size;
    }
    .portal-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.82rem;
    }
    .portal-table thead th {
      position: sticky;
      inset-block-start: 0;
      z-index: 1;
      text-align: left;
      padding: 0.5rem 0.7rem;
      background: var(--bg1);
      color: var(--sol-cyan);
      border: 1px solid var(--border-subtle);
      text-transform: uppercase;
      font-size: 0.72rem;
      letter-spacing: 0.05em;
    }
    .portal-table td {
      padding: 0.5rem 0.7rem;
      border: 1px solid var(--border-subtle);
      color: var(--fg0);
      vertical-align: top;
    }
    .portal-table a {
      color: var(--sol-cyan);
      text-decoration: none;
      font-weight: 700;
    }
    .portal-table a:hover,
    .portal-table a:focus-visible {
      color: var(--flamingo-hot);
      text-decoration: underline;
    }
    @container (width < 640px) {
      .portal-table,
      .portal-table thead,
      .portal-table tbody,
      .portal-table tr,
      .portal-table th,
      .portal-table td {
        display: block;
      }
      .portal-table thead {
        display: none;
      }
      .portal-table tr {
        margin-block-end: 0.85rem;
        border: 1px solid var(--border-strong);
        background: var(--bg0);
        padding: 0.45rem 0.65rem;
      }
      .portal-table td {
        border: none;
        border-bottom: 1px dashed var(--border-subtle);
        padding: 0.35rem 0;
        display: flex;
        justify-content: space-between;
        gap: 0.75rem;
      }
      .portal-table td:last-child {
        border-bottom: none;
      }
      .portal-table td::before {
        content: attr(data-label);
        font-weight: 700;
        color: var(--sol-cyan);
        text-transform: uppercase;
        font-size: 0.7rem;
        flex-shrink: 0;
      }
    }
    .portal-waves-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
      gap: 0.85rem;
    }
    .portal-wave-col {
      background: var(--bg0);
      border: 1px solid var(--border-subtle);
      padding: 0.8rem;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .portal-wave-item {
      padding: 0.5rem 0.65rem;
      background: var(--bg1);
      border-left: 3px solid var(--sol-cyan);
      display: flex;
      flex-direction: column;
      gap: 0.2rem;
    }
    .portal-wave-item a {
      color: var(--fg0);
      text-decoration: none;
      font-weight: 700;
    }
    .portal-wave-item a:hover {
      color: var(--flamingo-hot);
    }
    .portal-overview-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
      gap: 0.9rem;
    }
    .portal-list {
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    .portal-list li {
      padding: 0.45rem 0.65rem;
      background: var(--bg0);
      border: 1px solid var(--border-subtle);
      font-size: 0.82rem;
    }
    .portal-list a {
      color: var(--sol-cyan);
      text-decoration: none;
      font-weight: 700;
    }
    .portal-list a:hover {
      color: var(--flamingo-hot);
      text-decoration: underline;
    }
    .portal-alert {
      padding: 1rem 1.2rem;
      background: var(--bg0);
      border: 2px solid var(--flamingo-hot);
      display: flex;
      flex-direction: column;
      gap: 0.65rem;
    }
    .portal-alert--warn {
      border-color: var(--sol-yellow);
    }
    .portal-empty {
      padding: 1rem;
      background: var(--bg0);
      border: 1px dashed var(--border-subtle);
      color: var(--fg1);
      font-size: 0.85rem;
    }
    .portal-detail-header {
      background: var(--bg0);
      border: 1.5px solid var(--border-subtle);
      padding: 0.95rem 1.05rem;
      display: flex;
      flex-direction: column;
      gap: 0.65rem;
    }
    .portal-detail-header__top {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: baseline;
      gap: 0.65rem;
    }
    .portal-detail-header__title {
      font-size: 1.1rem;
      font-weight: 800;
      color: var(--fg0);
    }
    .portal-detail-header__meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.5rem;
      font-size: 0.8rem;
      color: var(--fg1);
    }
    .portal-section {
      display: flex;
      flex-direction: column;
      gap: 0.55rem;
    }
    .portal-section__heading {
      font-size: 0.78rem;
      font-weight: 800;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      margin: 0;
    }
    .portal-details-list {
      display: flex;
      flex-direction: column;
      gap: 0.65rem;
    }
    .portal-details {
      background: var(--bg0);
      border: 1.5px solid var(--border-subtle);
    }
    .portal-details[data-highlighted="true"] {
      border-color: var(--flamingo-hot);
      box-shadow: inset 3px 0 0 var(--flamingo-hot);
    }
    .portal-details__summary {
      list-style: none;
      cursor: pointer;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.5rem;
      padding: 0.65rem 0.85rem;
      background: var(--bg1);
      font-size: 0.82rem;
      color: var(--fg0);
    }
    .portal-details__summary::-webkit-details-marker {
      display: none;
    }
    .portal-details__summary::before {
      content: "\25B8";
      display: inline-block;
      color: var(--sol-cyan);
      font-size: 0.85em;
      flex-shrink: 0;
    }
    .portal-details[open] > .portal-details__summary::before {
      transform: rotate(90deg);
    }
    .portal-details__summary:hover,
    .portal-details__summary:focus-visible {
      border-color: var(--flamingo-hot);
      outline: 2px solid var(--flamingo-hot);
      outline-offset: -2px;
    }
    .portal-details::details-content {
      interpolate-size: allow-keywords;
      overflow: clip;
      contain: layout;
    }
    .portal-details:not([open])::details-content {
      block-size: 0;
    }
    @media (prefers-reduced-motion: no-preference) {
      .portal-details__summary::before {
        transition: transform 0.18s ease;
      }
      .portal-details::details-content {
        transition: block-size, content-visibility, display;
        transition-duration: 0.22s;
        transition-timing-function: ease-in-out;
        transition-behavior: allow-discrete;
      }
    }
    .portal-details__body {
      padding: 0.8rem 0.9rem;
      border-top: 1px solid var(--border-subtle);
      display: flex;
      flex-direction: column;
      gap: 0.6rem;
    }
    .portal-meta-chip {
      font-size: 0.74rem;
      color: var(--fg1);
    }
    .portal-gate-cell {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
    }
    .portal-log-pre {
      margin: 0;
      padding: 0.75rem 0.9rem;
      background: var(--bg1);
      border: 1px solid var(--border-subtle);
      color: var(--fg0);
      font-family: var(--font-mono);
      font-size: 0.76rem;
      line-height: 1.45;
      overflow: auto;
      max-height: 24rem;
      white-space: pre-wrap;
      word-break: break-word;
    }
    @media (forced-colors: active) {
      .portal-workspace-tab[aria-current="page"] {
        border: 3px solid CanvasText;
      }
      .portal-details[data-highlighted="true"] {
        border: 3px solid Highlight;
      }
    }
"""


PORTAL_APP_JS = r"""
      var POST_AUTH_STORAGE_KEY = "gwrk_post_auth_query";
      var PROJECT_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
      var INITIATIVE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
      var PHASE_PARAM_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}(?:\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63})?$/;
      var RUN_ID_RE = /^[1-9][0-9]{0,15}$/;
      var WORKSPACE_TABS = ["overview", "initiatives", "plan", "decisions", "signals"];
      var STAGE_FILTERS = ["open", "all", "IN_PROGRESS", "DEFINED", "SPECIFIED", "PLANNED", "SHIPPED", "CLOSED"];
      var DECISION_STATUSES = ["all", "Proposed", "Decided"];
      var ALLOWED_QUERY_KEYS = {
        view: true,
        project: true,
        stage: true,
        status: true,
        q: true,
        initiative: true,
        phase: true,
        run: true
      };

      var navPortfolioTab = document.getElementById("nav-portfolio-tab");
      var portalAppRoot = document.getElementById("portal-app-root");
      var isAuthenticated = false;
      var activeQueryRoute = null;
      var activeRenderSeq = 0;
      var initiativesSearchTimer = null;

      function cancelInitiativesSearchTimer() {
        if (initiativesSearchTimer !== null) {
          clearTimeout(initiativesSearchTimer);
          initiativesSearchTimer = null;
        }
      }

      function clearActiveQueryRoute() {
        cancelInitiativesSearchTimer();
        activeQueryRoute = null;
        activeRenderSeq += 1;
      }

      function escapeHtml(value) {
        if (value === null || value === undefined) return "";
        return String(value)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }

      function safeExternalUrl(url) {
        if (typeof url !== "string") return null;
        var trimmed = url.trim();
        if (/^https?:\/\//i.test(trimmed)) return trimmed;
        return null;
      }

      function isValidProjectSlug(slug) {
        return typeof slug === "string" && PROJECT_SLUG_RE.test(slug) && slug.indexOf("..") === -1;
      }

      function isValidInitiativeId(id) {
        return typeof id === "string" && INITIATIVE_ID_RE.test(id);
      }

      function isValidPhaseParam(phase) {
        return typeof phase === "string" && PHASE_PARAM_RE.test(phase) && phase.indexOf("..") === -1;
      }

      function isValidRunId(runId) {
        return typeof runId === "string" && RUN_ID_RE.test(runId);
      }

      function getLocationSearch() {
        try {
          return window && window.location && typeof window.location.search === "string"
            ? window.location.search
            : "";
        } catch (e) {
          return "";
        }
      }

      function getLocationOrigin() {
        try {
          return window && window.location && typeof window.location.origin === "string"
            ? window.location.origin
            : "";
        } catch (e) {
          return "";
        }
      }

      function safeReadSessionStorage(key) {
        try {
          if (window && window.sessionStorage && typeof window.sessionStorage.getItem === "function") {
            return window.sessionStorage.getItem(key);
          }
          if (typeof sessionStorage !== "undefined" && sessionStorage && typeof sessionStorage.getItem === "function") {
            return sessionStorage.getItem(key);
          }
        } catch (e) {}
        return null;
      }

      function safeWriteSessionStorage(key, value) {
        try {
          if (window && window.sessionStorage && typeof window.sessionStorage.setItem === "function") {
            window.sessionStorage.setItem(key, value);
            return;
          }
          if (typeof sessionStorage !== "undefined" && sessionStorage && typeof sessionStorage.setItem === "function") {
            sessionStorage.setItem(key, value);
          }
        } catch (e) {}
      }

      function safeRemoveSessionStorage(key) {
        try {
          if (window && window.sessionStorage && typeof window.sessionStorage.removeItem === "function") {
            window.sessionStorage.removeItem(key);
            return;
          }
          if (typeof sessionStorage !== "undefined" && sessionStorage && typeof sessionStorage.removeItem === "function") {
            sessionStorage.removeItem(key);
          }
        } catch (e) {}
      }

      function parseSearchEntries(rawSearch) {
        if (typeof rawSearch !== "string" || !rawSearch || rawSearch.charAt(0) !== "?") {
          return null;
        }
        var pairs = [];
        try {
          if (typeof URLSearchParams === "function") {
            var sp = new URLSearchParams(rawSearch);
            sp.forEach(function (val, key) {
              pairs.push([key, val]);
            });
            return pairs;
          }
        } catch (e) {
          return null;
        }
        var body = rawSearch.slice(1);
        if (!body) return pairs;
        var parts = body.split("&");
        for (var i = 0; i < parts.length; i++) {
          if (!parts[i]) continue;
          var eq = parts[i].indexOf("=");
          try {
            var k = decodeURIComponent((eq === -1 ? parts[i] : parts[i].slice(0, eq)).replace(/\+/g, " "));
            var v = decodeURIComponent((eq === -1 ? "" : parts[i].slice(eq + 1)).replace(/\+/g, " "));
            pairs.push([k, v]);
          } catch (err) {
            return null;
          }
        }
        return pairs;
      }

      function parseQueryRoute(rawSearch, strictKeys) {
        var entries = parseSearchEntries(rawSearch);
        if (!entries || entries.length === 0) return null;
        var params = {};
        for (var i = 0; i < entries.length; i++) {
          var key = entries[i][0];
          var val = entries[i][1];
          if (strictKeys && !ALLOWED_QUERY_KEYS[key]) {
            return null;
          }
          if (params[key] === undefined) {
            params[key] = val;
          }
        }
        if (params.view === undefined && params.project === undefined && params.initiative === undefined) {
          return null;
        }

        var rawProject = params.project !== undefined ? String(params.project).trim() : null;
        if (rawProject !== null && !isValidProjectSlug(rawProject)) {
          return null;
        }

        var rawInitiative = params.initiative !== undefined ? String(params.initiative).trim() : null;
        if (rawInitiative !== null) {
          if (!rawProject || !isValidInitiativeId(rawInitiative)) return null;
          var rawPhase = params.phase !== undefined ? String(params.phase).trim() : null;
          var validPhase = rawPhase && isValidPhaseParam(rawPhase) ? rawPhase : null;
          var rawRun = params.run !== undefined ? String(params.run).trim() : null;
          var validRun = rawRun && isValidRunId(rawRun) ? rawRun : null;
          return {
            kind: "initiative",
            project: rawProject,
            view: null,
            stage: "open",
            status: "all",
            q: "",
            initiative: rawInitiative,
            phase: validPhase,
            run: validRun
          };
        }

        if (rawProject !== null) {
          var tab = params.view ? String(params.view).trim() : "overview";
          if (WORKSPACE_TABS.indexOf(tab) === -1) return null;
          var rawStage = params.stage ? String(params.stage).trim() : "open";
          var validStage = STAGE_FILTERS.indexOf(rawStage) !== -1 ? rawStage : "open";
          var rawStatus = params.status ? String(params.status).trim() : "all";
          var validStatus = DECISION_STATUSES.indexOf(rawStatus) !== -1 ? rawStatus : "all";
          var rawQ = params.q !== undefined ? String(params.q).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 200) : "";
          return {
            kind: "workspace",
            project: rawProject,
            view: tab,
            stage: validStage,
            status: validStatus,
            q: rawQ,
            initiative: null,
            phase: null,
            run: null
          };
        }

        if (params.view === "portfolio") {
          return {
            kind: "portfolio",
            project: null,
            view: "portfolio",
            stage: "open",
            status: "all",
            q: "",
            initiative: null,
            phase: null,
            run: null
          };
        }

        return null;
      }

      function serializeQueryRoute(route) {
        if (!route) return "?view=portfolio";
        if (route.kind === "portfolio") {
          return "?view=portfolio";
        }
        if (route.kind === "initiative") {
          var initParts = [
            "project=" + encodeURIComponent(route.project),
            "initiative=" + encodeURIComponent(route.initiative)
          ];
          if (route.phase) initParts.push("phase=" + encodeURIComponent(route.phase));
          if (route.run) initParts.push("run=" + encodeURIComponent(route.run));
          return "?" + initParts.join("&");
        }
        var wsParts = [
          "project=" + encodeURIComponent(route.project),
          "view=" + encodeURIComponent(route.view || "overview")
        ];
        if (route.view === "initiatives") {
          wsParts.push("stage=" + encodeURIComponent(route.stage || "open"));
          if (route.q) wsParts.push("q=" + encodeURIComponent(route.q));
        } else if (route.view === "decisions" && route.status && route.status !== "all") {
          wsParts.push("status=" + encodeURIComponent(route.status));
        }
        return "?" + wsParts.join("&");
      }

      function setPortalContent(html) {
        if (!portalAppRoot) return;
        portalAppRoot.innerHTML = html;
        bindPortalDynamicHandlers();
      }

      function updateStatuslineForRoute(route) {
        if (!statusFile || !route) return;
        if (route.kind === "portfolio") {
          statusFile.textContent = "~/portfolio";
        } else if (route.kind === "initiative") {
          statusFile.textContent = "~/" + route.project + "/" + route.initiative;
        } else {
          statusFile.textContent = "~/" + route.project + "/" + (route.view || "overview");
        }
      }

      function activatePortfolioPanel(route) {
        if (splashCurtain) splashCurtain.setAttribute("data-dismissed", "true");
        switchView("portfolio", false);
        updateStatuslineForRoute(route);
      }

      function renderCanonicalUrlBar(route) {
        var qs = serializeQueryRoute(route);
        var fullUrl = getLocationOrigin() ? getLocationOrigin() + "/" + qs : "/" + qs;
        return (
          '<div class="portal-url-bar">' +
            '<code class="portal-url-bar__code">' + escapeHtml(fullUrl) + '</code>' +
            '<button type="button" class="tui-btn" data-copy-url="' + escapeHtml(fullUrl) + '">Copy URL</button>' +
          '</div>'
        );
      }

      function renderAuthGate(route, message) {
        cancelInitiativesSearchTimer();
        var targetQuery = serializeQueryRoute(route);
        safeWriteSessionStorage(POST_AUTH_STORAGE_KEY, targetQuery);
        activatePortfolioPanel(route);
        var note = message || "Sign in with Google to open your requested workspace view.";
        setPortalContent(
          '<div class="tui-box tui-box--flamingo">' +
            '<div class="section-header">' +
              '<span>AUTHENTICATION REQUIRED // ADR-014 GOOGLE OIDC</span>' +
              '<span class="tui-badge tui-badge--magenta">SIGN IN</span>' +
            '</div>' +
            '<div class="section-body">' +
              '<div class="portal-alert">' +
                '<p>' + escapeHtml(note) + '</p>' +
                '<p style="font-size:0.8rem;color:var(--fg1)">Target preserved for post-login redirect: <code>/' + escapeHtml(targetQuery) + '</code></p>' +
                '<div class="hero-cta-row">' +
                  '<a href="/oauth2/start" class="tui-btn tui-btn--primary">Sign in with Google</a>' +
                  '<a href="#home" class="tui-btn" data-public-view="home">Public Home</a>' +
                '</div>' +
              '</div>' +
            '</div>' +
          '</div>'
        );
      }

      function renderAccessDenied(route) {
        cancelInitiativesSearchTimer();
        activatePortfolioPanel(route);
        setPortalContent(
          '<div class="tui-box tui-box--flamingo">' +
            '<div class="section-header">' +
              '<span>HTTP 403 // ACCESS DENIED</span>' +
              '<span class="tui-badge tui-badge--red">FORBIDDEN</span>' +
            '</div>' +
            '<div class="section-body">' +
              '<div class="portal-alert">' +
                '<p><strong>Access denied (HTTP 403).</strong> Your account does not hold a project role for the requested workspace.</p>' +
                '<div class="hero-cta-row">' +
                  '<a href="/?view=portfolio" class="tui-btn tui-btn--cyan">Return to Portfolio</a>' +
                '</div>' +
              '</div>' +
            '</div>' +
          '</div>'
        );
      }

      function renderRecoverableError(route, status, detail) {
        cancelInitiativesSearchTimer();
        activatePortfolioPanel(route);
        var label = status ? "HTTP " + status : "NETWORK ERROR";
        var msg = detail || "The portal API could not be reached.";
        setPortalContent(
          '<div class="tui-box tui-box--flamingo">' +
            '<div class="section-header">' +
              '<span>PORTAL API ERROR // ' + escapeHtml(label) + '</span>' +
              '<span class="tui-badge tui-badge--red">ERROR</span>' +
            '</div>' +
            '<div class="section-body">' +
              '<div class="portal-alert portal-alert--warn">' +
                '<p><strong>Request failed (' + escapeHtml(label) + '):</strong> ' + escapeHtml(msg) + '</p>' +
                '<div class="hero-cta-row">' +
                  '<a href="/?view=portfolio" class="tui-btn tui-btn--cyan">Return to Portfolio</a>' +
                '</div>' +
              '</div>' +
            '</div>' +
          '</div>'
        );
      }

      function apiGetJson(url) {
        try {
          return fetch(url, {
            method: "GET",
            credentials: "same-origin",
            headers: { "Accept": "application/json" }
          }).then(function (res) {
            return readResponseBody(res).then(function (parsed) {
              return {
                ok: res.status >= 200 && res.status < 300,
                status: res.status,
                data: parsed.data,
                raw: parsed.raw,
                error: null
              };
            });
          }).catch(function (err) {
            return {
              ok: false,
              status: 0,
              data: null,
              raw: "",
              error: err && err.message ? String(err.message) : "Network error"
            };
          });
        } catch (err) {
          return Promise.resolve({
            ok: false,
            status: 0,
            data: null,
            raw: "",
            error: err && err.message ? String(err.message) : "Network error"
          });
        }
      }

      function checkApiErrors(route, responses) {
        for (var i = 0; i < responses.length; i++) {
          if (responses[i] && responses[i].status === 401) {
            isAuthenticated = false;
            clearAuthenticatedUi(false);
            renderAuthGate(route, "Your session expired (HTTP 401). Sign in again to resume.");
            return true;
          }
        }
        for (var j = 0; j < responses.length; j++) {
          if (responses[j] && responses[j].status === 403) {
            renderAccessDenied(route);
            return true;
          }
        }
        for (var k = 0; k < responses.length; k++) {
          var r = responses[k];
          if (r && !r.ok) {
            var errMsg = r.error || (r.data && r.data.error ? r.data.error : (r.raw || "API unavailable"));
            renderRecoverableError(route, r.status, errMsg);
            return true;
          }
        }
        return false;
      }

      function stageBadgeClass(stage) {
        if (stage === "SHIPPED" || stage === "CLOSED") return "tui-badge--green";
        if (stage === "IN_PROGRESS") return "tui-badge--magenta";
        if (stage === "DEFINED") return "tui-badge--cyan";
        if (stage === "SPECIFIED") return "tui-badge--blue";
        return "tui-badge--gold";
      }

      function shortPhaseId(phaseId) {
        if (!phaseId) return "";
        var slash = String(phaseId).lastIndexOf("/");
        return slash !== -1 ? String(phaseId).slice(slash + 1) : String(phaseId);
      }

      function renderWorkspaceChrome(route, tabLabel, bodyHtml) {
        var encSlug = encodeURIComponent(route.project);
        var tabs = [
          { id: "overview", label: "Overview", href: "/?project=" + encSlug + "&view=overview" },
          { id: "initiatives", label: "Initiatives", href: "/?project=" + encSlug + "&view=initiatives&stage=open" },
          { id: "plan", label: "Build Plan", href: "/?project=" + encSlug + "&view=plan" },
          { id: "decisions", label: "Decisions", href: "/?project=" + encSlug + "&view=decisions" },
          { id: "signals", label: "Signals", href: "/?project=" + encSlug + "&view=signals" }
        ];
        var navLinks = tabs.map(function (t) {
          var currentAttr = route.kind === "workspace" && route.view === t.id ? ' aria-current="page"' : "";
          return '<a href="' + escapeHtml(t.href) + '" class="portal-workspace-tab"' + currentAttr + '>' + escapeHtml(t.label) + '</a>';
        }).join("");

        return (
          '<div class="tui-box tui-box--cyan">' +
            '<nav aria-label="Breadcrumb" class="portal-breadcrumbs">' +
              '<a href="/?view=portfolio">Portfolio</a>' +
              '<span>/</span>' +
              '<a href="/?project=' + escapeHtml(encSlug) + '&amp;view=overview">' + escapeHtml(route.project) + '</a>' +
              '<span>/</span>' +
              '<span>' + escapeHtml(tabLabel) + '</span>' +
            '</nav>' +
            renderCanonicalUrlBar(route) +
            '<nav aria-label="Project workspace" class="portal-workspace-nav">' + navLinks + '</nav>' +
            '<div class="section-body">' + bodyHtml + '</div>' +
          '</div>'
        );
      }

      function renderPortfolioView(route, seq) {
        setPortalContent('<div class="tui-box"><div class="section-body">Loading Portfolio...</div></div>');
        apiGetJson("/api/projects").then(function (res) {
          if (seq !== activeRenderSeq) return;
          if (checkApiErrors(route, [res])) return;

          var projects = (res.data && Array.isArray(res.data.projects)) ? res.data.projects : [];
          var totalJudgment = 0;
          var totalOpen = 0;
          var totalAgents = 0;
          var judgmentItems = [];

          for (var i = 0; i < projects.length; i++) {
            var p = projects[i];
            var openPrs = Number(p.openPrCount || 0);
            var proposedAdrs = Number(p.proposedAdrCount || 0);
            var driftCount = Number(p.driftCount || 0);
            totalJudgment += openPrs + proposedAdrs + driftCount;
            totalOpen += Number(p.openInitiativeCount || 0);
            totalAgents += Number(p.activeAgentCount || 0);

            var encSlug = encodeURIComponent(p.slug);
            if (openPrs > 0) {
              judgmentItems.push(
                '<li>' +
                  '<span class="tui-badge tui-badge--magenta">OPEN PR</span> ' +
                  '<strong>' + escapeHtml(p.slug) + '</strong>: ' + openPrs + ' open PR(s) awaiting review &mdash; ' +
                  '<a href="/?project=' + escapeHtml(encSlug) + '&amp;view=signals">Inspect Signals</a>' +
                '</li>'
              );
            }
            if (proposedAdrs > 0) {
              judgmentItems.push(
                '<li>' +
                  '<span class="tui-badge tui-badge--gold">PROPOSED ADR</span> ' +
                  '<strong>' + escapeHtml(p.slug) + '</strong>: ' + proposedAdrs + ' Proposed ADR(s) awaiting ratification &mdash; ' +
                  '<a href="/?project=' + escapeHtml(encSlug) + '&amp;view=decisions&amp;status=Proposed">Review Decisions</a>' +
                '</li>'
              );
            }
            if (driftCount > 0) {
              judgmentItems.push(
                '<li>' +
                  '<span class="tui-badge tui-badge--orange">DRIFT</span> ' +
                  '<strong>' + escapeHtml(p.slug) + '</strong>: ' + driftCount + ' plan drift finding(s) &mdash; ' +
                  '<a href="/?project=' + escapeHtml(encSlug) + '&amp;view=plan">Inspect Build Plan</a>' +
                '</li>'
              );
            }
          }

          var switcherOptions = '<option value="">Switch project...</option>' + projects.map(function (p) {
            return '<option value="' + escapeHtml(p.slug) + '">' + escapeHtml(p.slug) + ' (' + escapeHtml(p.name) + ')</option>';
          }).join("");

          var judgmentHtml = judgmentItems.length > 0
            ? '<ul class="portal-list">' + judgmentItems.join("") + '</ul>'
            : '<div class="portal-empty">No pending cross-project judgment items.</div>';

          var projectsHtml = "";
          if (projects.length === 0) {
            projectsHtml = '<div class="portal-empty">No enrolled projects available (0).</div>';
          } else {
            projectsHtml = '<div class="portal-project-grid">' + projects.map(function (p) {
              var encSlug = encodeURIComponent(p.slug);
              var policyBadge = p.notificationPolicy === "metadata-only"
                ? '<span class="tui-badge tui-badge--gold">metadata-only</span>'
                : '<span class="tui-badge tui-badge--cyan">full</span>';
              var driftBadge = p.driftCount === null || p.driftCount === undefined
                ? '<span class="tui-badge tui-badge--blue">DRIFT N/A</span>'
                : (p.driftCount > 0
                  ? '<span class="tui-badge tui-badge--orange">DRIFT ' + escapeHtml(p.driftCount) + '</span>'
                  : '<span class="tui-badge tui-badge--green">CLEAN</span>');
              return (
                '<article class="portal-project-card">' +
                  '<div class="portal-project-card__head">' +
                    '<div>' +
                      '<div class="portal-project-card__title">' + escapeHtml(p.name) + '</div>' +
                      '<div style="font-size:0.76rem;color:var(--sol-cyan)"><code>' + escapeHtml(p.slug) + '</code></div>' +
                    '</div>' +
                    '<div class="portal-badge-row">' + policyBadge + driftBadge + '</div>' +
                  '</div>' +
                  '<div class="portal-project-card__meta">' +
                    '<span>Repo: <code>' + escapeHtml(p.repoSlug || "local-only") + '</code></span>' +
                    '<span>Trunk: <code>' + escapeHtml(p.trunkBranch) + '</code></span>' +
                  '</div>' +
                  '<div class="portal-project-card__meta">' +
                    '<span>Open / Total: <strong>' + escapeHtml(p.openInitiativeCount) + ' / ' + escapeHtml(p.totalInitiativeCount) + '</strong></span>' +
                    '<span>Active Agents: <strong>' + escapeHtml(p.activeAgentCount) + '</strong></span>' +
                    '<span>Open PRs: <strong>' + escapeHtml(p.openPrCount) + '</strong></span>' +
                  '</div>' +
                  '<div class="hero-cta-row">' +
                    '<a href="/?project=' + escapeHtml(encSlug) + '&amp;view=overview" class="tui-btn tui-btn--cyan">Workspace</a>' +
                    '<a href="/?project=' + escapeHtml(encSlug) + '&amp;view=initiatives&amp;stage=open" class="tui-btn">Initiatives</a>' +
                    '<a href="/?project=' + escapeHtml(encSlug) + '&amp;view=decisions" class="tui-btn">Decisions</a>' +
                    '<a href="/?project=' + escapeHtml(encSlug) + '&amp;view=signals" class="tui-btn">Signals</a>' +
                  '</div>' +
                '</article>'
              );
            }).join("") + '</div>';
          }

          setPortalContent(
            '<div class="tui-box tui-box--flamingo">' +
              '<div class="section-header">' +
                '<span>PORTFOLIO // CROSS-PROJECT JUDGMENT &amp; ENROLLED PROJECTS</span>' +
                '<div class="portal-switcher-row">' +
                  '<label for="portal-project-switcher" style="font-size:0.72rem;color:var(--fg1)">PROJECT</label>' +
                  '<select id="portal-project-switcher" class="portal-select" aria-label="Project Switcher">' + switcherOptions + '</select>' +
                '</div>' +
              '</div>' +
              renderCanonicalUrlBar(route) +
              '<div class="section-body" style="display:flex;flex-direction:column;gap:1.1rem">' +
                '<div class="portal-kpi-grid">' +
                  '<div class="portal-kpi-card"><span class="portal-kpi-card__label">Judgment Queue</span><span class="portal-kpi-card__value">' + escapeHtml(totalJudgment) + '</span><span class="portal-kpi-card__meta">Open PRs, Proposed ADRs, Drift</span></div>' +
                  '<div class="portal-kpi-card"><span class="portal-kpi-card__label">Open Initiatives</span><span class="portal-kpi-card__value">' + escapeHtml(totalOpen) + '</span><span class="portal-kpi-card__meta">Active across portfolio</span></div>' +
                  '<div class="portal-kpi-card"><span class="portal-kpi-card__label">Active Agents</span><span class="portal-kpi-card__value">' + escapeHtml(totalAgents) + '</span><span class="portal-kpi-card__meta">Executing dispatches</span></div>' +
                  '<div class="portal-kpi-card"><span class="portal-kpi-card__label">Enrolled Projects</span><span class="portal-kpi-card__value">' + escapeHtml(projects.length) + '</span><span class="portal-kpi-card__meta">Authorized workspaces</span></div>' +
                '</div>' +
                '<div>' +
                  '<div class="tui-kicker" style="margin-bottom:0.45rem">CROSS-PROJECT JUDGMENT QUEUE (AX-004)</div>' +
                  judgmentHtml +
                '</div>' +
                '<div>' +
                  '<div class="tui-kicker" style="color:var(--sol-cyan);margin-bottom:0.45rem">ENROLLED PROJECTS</div>' +
                  projectsHtml +
                '</div>' +
              '</div>' +
            '</div>'
          );
        });
      }

      function renderOverviewTab(route, seq) {
        var encSlug = encodeURIComponent(route.project);
        setPortalContent(renderWorkspaceChrome(route, "Overview", '<div class="portal-empty">Loading project overview...</div>'));
        Promise.all([
          apiGetJson("/api/projects"),
          apiGetJson("/api/plan/features?project=" + encSlug + "&stage=open"),
          apiGetJson("/api/decisions?project=" + encSlug + "&status=Proposed"),
          apiGetJson("/api/runs?project=" + encSlug + "&limit=10")
        ]).then(function (results) {
          if (seq !== activeRenderSeq) return;
          for (var errIdx = 0; errIdx < results.length; errIdx++) {
            if (results[errIdx] && (results[errIdx].status === 401 || results[errIdx].status === 403)) {
              checkApiErrors(route, [results[errIdx]]);
              return;
            }
          }
          if (checkApiErrors(route, [results[0], results[1]])) return;
          if ((results[2] && !results[2].ok && results[2].status !== 404) || (results[3] && !results[3].ok && results[3].status !== 404)) {
            checkApiErrors(route, [results[2], results[3]]);
            return;
          }

          var projectsList = (results[0].data && Array.isArray(results[0].data.projects)) ? results[0].data.projects : [];
          var currentProj = null;
          for (var i = 0; i < projectsList.length; i++) {
            if (projectsList[i].slug === route.project || projectsList[i].projectId === route.project) {
              currentProj = projectsList[i];
              break;
            }
          }
          var featuresData = results[1].data || {};
          var features = Array.isArray(featuresData.features) ? featuresData.features : [];
          var counts = featuresData.lifecycleCounts || {};
          var decisionsData = results[2].data || {};
          var proposedRows = Array.isArray(decisionsData.rows) ? decisionsData.rows : [];
          var runsData = results[3].data || {};
          var recentRuns = Array.isArray(runsData.runs) ? runsData.runs : [];

          var openCount = currentProj ? currentProj.openInitiativeCount : features.length;
          var totalCount = currentProj ? currentProj.totalInitiativeCount : (counts.total || features.length);
          var activeAgents = currentProj ? currentProj.activeAgentCount : 0;
          var driftLabel = currentProj && currentProj.driftCount !== null && currentProj.driftCount !== undefined
            ? String(currentProj.driftCount)
            : "0";

          var featuresListHtml = features.length > 0
            ? '<ul class="portal-list">' + features.slice(0, 8).map(function (f) {
                return (
                  '<li>' +
                    '<a href="/?project=' + escapeHtml(encSlug) + '&amp;initiative=' + escapeHtml(encodeURIComponent(f.id)) + '">' + escapeHtml(f.id) + '</a> ' +
                    '<span class="tui-badge ' + stageBadgeClass(f.status) + '">' + escapeHtml(f.status) + '</span> ' +
                    '<div style="color:var(--fg1);font-size:0.78rem">' + escapeHtml(f.name) + ' (' + escapeHtml(f.spTotal) + ' SP)</div>' +
                  '</li>'
                );
              }).join("") + '</ul>'
            : '<div class="portal-empty">No open initiatives.</div>';

          var proposedHtml = proposedRows.length > 0
            ? '<ul class="portal-list">' + proposedRows.map(function (r) {
                return (
                  '<li>' +
                    '<strong>' + escapeHtml(r.id) + '</strong> ' +
                    '<span class="tui-badge tui-badge--gold">' + escapeHtml(r.status) + '</span> ' +
                    '<div>' + escapeHtml(r.scope) + '</div>' +
                    '<div style="font-size:0.75rem;color:var(--fg1)"><code>/gwrk adr decide ' + escapeHtml(r.id) + '</code></div>' +
                  '</li>'
                );
              }).join("") + '</ul>'
            : '<div class="portal-empty">No proposed ADRs awaiting judgment.</div>';

          var runsHtml = recentRuns.length > 0
            ? '<ul class="portal-list">' + recentRuns.map(function (run) {
                return (
                  '<li>' +
                    '<a href="/?project=' + escapeHtml(encSlug) + '&amp;initiative=' + escapeHtml(encodeURIComponent(run.featureId)) + '&amp;run=' + escapeHtml(encodeURIComponent(String(run.id))) + '">#' + escapeHtml(run.id) + '</a> ' +
                    '<span>' + escapeHtml(run.featureId) + '</span> ' +
                    '<span class="tui-badge tui-badge--cyan">' + escapeHtml(run.agentBackend || "agent") + '</span> ' +
                    '<span class="tui-badge ' + (run.gateResult === "PASS" ? "tui-badge--green" : "tui-badge--red") + '">' + escapeHtml(run.gateResult || "N/A") + '</span>' +
                  '</li>'
                );
              }).join("") + '</ul>'
            : '<div class="portal-empty">No recent runs recorded.</div>';

          var bodyHtml =
            '<div style="display:flex;flex-direction:column;gap:1.1rem">' +
              '<div class="portal-kpi-grid">' +
                '<div class="portal-kpi-card"><span class="portal-kpi-card__label">Open Initiatives</span><span class="portal-kpi-card__value">' + escapeHtml(openCount) + '</span><span class="portal-kpi-card__meta">of ' + escapeHtml(totalCount) + ' total</span></div>' +
                '<div class="portal-kpi-card"><span class="portal-kpi-card__label">Proposed ADRs</span><span class="portal-kpi-card__value">' + escapeHtml(proposedRows.length) + '</span><span class="portal-kpi-card__meta">Awaiting human judgment</span></div>' +
                '<div class="portal-kpi-card"><span class="portal-kpi-card__label">Recent Runs</span><span class="portal-kpi-card__value">' + escapeHtml(recentRuns.length) + '</span><span class="portal-kpi-card__meta">Active agents: ' + escapeHtml(activeAgents) + '</span></div>' +
                '<div class="portal-kpi-card"><span class="portal-kpi-card__label">Plan Drift</span><span class="portal-kpi-card__value">' + escapeHtml(driftLabel) + '</span><span class="portal-kpi-card__meta">' + escapeHtml(currentProj ? currentProj.notificationPolicy : "project") + '</span></div>' +
              '</div>' +
              '<div class="portal-overview-grid">' +
                '<div><div class="tui-kicker" style="margin-bottom:0.4rem">OPEN INITIATIVES</div>' + featuresListHtml + '</div>' +
                '<div><div class="tui-kicker" style="color:var(--sol-yellow);margin-bottom:0.4rem">PROPOSED ADRS (JUDGMENT)</div>' + proposedHtml + '</div>' +
                '<div><div class="tui-kicker" style="color:var(--sol-cyan);margin-bottom:0.4rem">RECENT SIGNALS</div>' + runsHtml + '</div>' +
              '</div>' +
            '</div>';

          setPortalContent(renderWorkspaceChrome(route, "Overview", bodyHtml));
        });
      }

      function renderInitiativesTab(route, seq) {
        var encSlug = encodeURIComponent(route.project);
        var stage = route.stage || "open";
        var apiUrl = "/api/plan/features?project=" + encSlug + "&stage=" + encodeURIComponent(stage);
        if (route.q) apiUrl += "&q=" + encodeURIComponent(route.q);

        setPortalContent(renderWorkspaceChrome(route, "Initiatives", '<div class="portal-empty">Loading initiatives...</div>'));
        apiGetJson(apiUrl).then(function (res) {
          if (seq !== activeRenderSeq) return;
          if (checkApiErrors(route, [res])) return;

          var data = res.data || {};
          var features = Array.isArray(data.features) ? data.features : [];
          var counts = data.lifecycleCounts || {};
          var openTotal = Number(counts.IN_PROGRESS || 0) + Number(counts.DEFINED || 0) + Number(counts.SPECIFIED || 0) + Number(counts.PLANNED || 0);

          var pillsHtml = STAGE_FILTERS.map(function (st) {
            var countVal = st === "open" ? openTotal : (st === "all" ? Number(counts.total || 0) : Number(counts[st] || 0));
            var href = "/?project=" + encSlug + "&view=initiatives&stage=" + encodeURIComponent(st);
            if (route.q) href += "&q=" + encodeURIComponent(route.q);
            var activeAttr = st === stage ? ' data-active="true"' : "";
            return '<a href="' + escapeHtml(href) + '" class="portal-pill"' + activeAttr + '>' + escapeHtml(st) + ' (' + escapeHtml(countVal) + ')</a>';
          }).join("");

          var tableHtml = "";
          if (features.length === 0) {
            tableHtml = '<div class="portal-empty">No initiatives match stage "' + escapeHtml(stage) + '"' + (route.q ? ' and query "' + escapeHtml(route.q) + '"' : '') + '.</div>';
          } else {
            var rowsHtml = features.map(function (f) {
              var phasesArr = Array.isArray(f.phases) ? f.phases : [];
              var shippedCount = phasesArr.filter(function (ph) { return ph.status === "SHIPPED"; }).length;
              var detailHref = "/?project=" + encSlug + "&initiative=" + encodeURIComponent(f.id);
              return (
                '<tr>' +
                  '<td data-label="Initiative"><a href="' + escapeHtml(detailHref) + '">' + escapeHtml(f.id) + '</a></td>' +
                  '<td data-label="Title">' + escapeHtml(f.name) + '</td>' +
                  '<td data-label="Stage"><span class="tui-badge ' + stageBadgeClass(f.status) + '">' + escapeHtml(f.status) + '</span></td>' +
                  '<td data-label="SP">' + escapeHtml(f.spTotal) + '</td>' +
                  '<td data-label="Phases">' + escapeHtml(shippedCount) + ' / ' + escapeHtml(phasesArr.length) + '</td>' +
                '</tr>'
              );
            }).join("");
            tableHtml =
              '<div class="portal-table-wrap" tabindex="0" role="region" aria-label="Initiatives catalog">' +
                '<table class="portal-table">' +
                  '<thead><tr><th>Initiative</th><th>Title</th><th>Stage</th><th>SP</th><th>Phases</th></tr></thead>' +
                  '<tbody>' + rowsHtml + '</tbody>' +
                '</table>' +
              '</div>';
          }

          var bodyHtml =
            '<div class="portal-filter-bar">' +
              '<div class="portal-filter-pills" role="group" aria-label="Stage filters">' + pillsHtml + '</div>' +
              '<input type="search" id="portal-initiatives-search" class="portal-search-input" value="' + escapeHtml(route.q || "") + '" placeholder="Search initiatives..." aria-label="Search initiatives">' +
            '</div>' +
            tableHtml;

          setPortalContent(renderWorkspaceChrome(route, "Initiatives", bodyHtml));
        });
      }

      function renderPlanTab(route, seq) {
        var encSlug = encodeURIComponent(route.project);
        setPortalContent(renderWorkspaceChrome(route, "Build Plan", '<div class="portal-empty">Loading build plan...</div>'));
        Promise.all([
          apiGetJson("/api/plan/waves?project=" + encSlug),
          apiGetJson("/api/plan/verify?project=" + encSlug)
        ]).then(function (results) {
          if (seq !== activeRenderSeq) return;
          if (checkApiErrors(route, results)) return;

          var wavesData = results[0].data || {};
          var waves = Array.isArray(wavesData.waves) ? wavesData.waves : [];
          var verifyData = results[1].data || {};
          var driftResults = Array.isArray(verifyData.results) ? verifyData.results : [];
          var inversions = Array.isArray(verifyData.inversions) ? verifyData.inversions : [];
          var driftCount = Number(verifyData.driftCount || 0);

          var wavesHtml = waves.length > 0
            ? '<div class="portal-waves-grid">' + waves.map(function (wave, idx) {
                var items = (Array.isArray(wave) ? wave : []).map(function (ph) {
                  var sp = shortPhaseId(ph.id);
                  var href = "/?project=" + encSlug + "&initiative=" + encodeURIComponent(ph.featureId) + "&phase=" + encodeURIComponent(sp);
                  return (
                    '<div class="portal-wave-item">' +
                      '<a href="' + escapeHtml(href) + '">' + escapeHtml(ph.id) + '</a>' +
                      '<div style="font-size:0.78rem;color:var(--fg1)">' + escapeHtml(ph.name) + ' &bull; ' + escapeHtml(ph.spEstimate) + ' SP</div>' +
                    '</div>'
                  );
                }).join("");
                return (
                  '<div class="portal-wave-col">' +
                    '<div class="tui-kicker" style="color:var(--sol-cyan)">WAVE ' + (idx + 1) + '</div>' +
                    (items || '<div class="portal-empty">Empty wave</div>') +
                  '</div>'
                );
              }).join("") + '</div>'
            : '<div class="portal-empty">No execution waves computed.</div>';

          var driftHtml = driftResults.length > 0
            ? '<ul class="portal-list">' + driftResults.map(function (item) {
                return (
                  '<li>' +
                    '<span class="tui-badge ' + (item.status === "CLEAN" ? "tui-badge--green" : "tui-badge--orange") + '">' + escapeHtml(item.status) + '</span> ' +
                    '<strong>' + escapeHtml(item.phaseId || item.featureId || "plan") + '</strong>' +
                    (item.reason ? ' &mdash; ' + escapeHtml(item.reason) : '') +
                  '</li>'
                );
              }).join("") + '</ul>'
            : '<div class="portal-empty">No drift discrepancies detected.</div>';

          var inversionsHtml = inversions.length > 0
            ? '<ul class="portal-list">' + inversions.map(function (inv) {
                var blockers = Array.isArray(inv.blockedBy) ? inv.blockedBy.join(", ") : "";
                return (
                  '<li>' +
                    '<span class="tui-badge tui-badge--red">INVERSION</span> ' +
                    '<strong>' + escapeHtml(inv.phaseId) + '</strong> blocked by <code>' + escapeHtml(blockers) + '</code>' +
                  '</li>'
                );
              }).join("") + '</ul>'
            : '<div class="portal-empty">No status inversions detected.</div>';

          var bodyHtml =
            '<div style="display:flex;flex-direction:column;gap:1.1rem">' +
              '<div><div class="tui-kicker" style="color:var(--sol-cyan);margin-bottom:0.45rem">EXECUTION WAVES</div>' + wavesHtml + '</div>' +
              '<div><div class="tui-kicker" style="color:var(--sol-orange);margin-bottom:0.45rem">DRIFT VERIFICATION (' + escapeHtml(driftCount) + ' DRIFTED)</div>' + driftHtml + '</div>' +
              '<div><div class="tui-kicker" style="color:var(--sol-red);margin-bottom:0.45rem">STATUS INVERSIONS</div>' + inversionsHtml + '</div>' +
            '</div>';

          setPortalContent(renderWorkspaceChrome(route, "Build Plan", bodyHtml));
        });
      }

      function renderDecisionsTab(route, seq) {
        var encSlug = encodeURIComponent(route.project);
        var statusFilter = route.status || "all";
        var apiUrl = "/api/decisions?project=" + encSlug + "&status=" + encodeURIComponent(statusFilter);

        setPortalContent(renderWorkspaceChrome(route, "Decisions", '<div class="portal-empty">Loading architecture decisions...</div>'));
        apiGetJson(apiUrl).then(function (res) {
          if (seq !== activeRenderSeq) return;
          if (checkApiErrors(route, [res])) return;

          var data = res.data || {};
          var rows = Array.isArray(data.rows) ? data.rows : [];
          var indexCheck = data.indexCheck || { ok: true, divergent: [], message: null };
          var citationSummary = data.citationSummary || { ok: true, findingCount: 0, findings: [] };

          var pillsHtml = DECISION_STATUSES.map(function (st) {
            var href = "/?project=" + encSlug + "&view=decisions" + (st === "all" ? "" : "&status=" + encodeURIComponent(st));
            var activeAttr = st === statusFilter ? ' data-active="true"' : "";
            return '<a href="' + escapeHtml(href) + '" class="portal-pill"' + activeAttr + '>' + escapeHtml(st) + '</a>';
          }).join("");

          var indexBadge = indexCheck.ok
            ? '<span class="tui-badge tui-badge--green">INDEX FRESH</span>'
            : '<span class="tui-badge tui-badge--orange">INDEX DIVERGENT</span>';
          var citationBadge = citationSummary.ok
            ? '<span class="tui-badge tui-badge--green">CITATIONS OK (0)</span>'
            : '<span class="tui-badge tui-badge--red">CITATIONS: ' + escapeHtml(citationSummary.findingCount) + ' FINDINGS</span>';

          var tableHtml = "";
          if (rows.length === 0) {
            tableHtml = '<div class="portal-empty">No architecture decisions match status "' + escapeHtml(statusFilter) + '".</div>';
          } else {
            var bodyRows = rows.map(function (row) {
              var isProposed = String(row.status || "").toLowerCase().indexOf("proposed") !== -1;
              var judgmentCell = isProposed
                ? '<code>/gwrk adr decide ' + escapeHtml(row.id) + '</code>'
                : '<span class="tui-badge tui-badge--green">Ratified</span>';
              return (
                '<tr>' +
                  '<td data-label="ADR"><strong>' + escapeHtml(row.id) + '</strong></td>' +
                  '<td data-label="Scope">' + escapeHtml(row.scope) + '</td>' +
                  '<td data-label="Status"><span class="tui-badge ' + (isProposed ? "tui-badge--gold" : "tui-badge--cyan") + '">' + escapeHtml(row.status) + '</span></td>' +
                  '<td data-label="Constraint">' + escapeHtml(row.constraint) + '</td>' +
                  '<td data-label="Judgment">' + judgmentCell + '</td>' +
                '</tr>'
              );
            }).join("");
            tableHtml =
              '<div class="portal-table-wrap" tabindex="0" role="region" aria-label="Architecture decisions">' +
                '<table class="portal-table">' +
                  '<thead><tr><th>ADR</th><th>Scope</th><th>Status</th><th>Constraint</th><th>Judgment (AX-004)</th></tr></thead>' +
                  '<tbody>' + bodyRows + '</tbody>' +
                '</table>' +
              '</div>';
          }

          var bodyHtml =
            '<div class="portal-filter-bar">' +
              '<div class="portal-filter-pills" role="group" aria-label="Decision status filters">' + pillsHtml + '</div>' +
              '<div class="portal-badge-row">' + indexBadge + citationBadge + (data.hash ? '<span class="cite-tag">hash: ' + escapeHtml(data.hash) + '</span>' : '') + '</div>' +
            '</div>' +
            (indexCheck.message ? '<div class="portal-empty" style="margin-bottom:0.75rem">' + escapeHtml(indexCheck.message) + '</div>' : '') +
            tableHtml;

          setPortalContent(renderWorkspaceChrome(route, "Decisions", bodyHtml));
        });
      }

      function renderSignalsTab(route, seq) {
        var encSlug = encodeURIComponent(route.project);
        setPortalContent(renderWorkspaceChrome(route, "Signals", '<div class="portal-empty">Loading execution signals...</div>'));
        apiGetJson("/api/runs?project=" + encSlug).then(function (res) {
          if (seq !== activeRenderSeq) return;
          if (checkApiErrors(route, [res])) return;

          var data = res.data || {};
          var runs = Array.isArray(data.runs) ? data.runs : [];

          var tableHtml = "";
          if (runs.length === 0) {
            tableHtml = '<div class="portal-empty">No execution runs recorded for this project.</div>';
          } else {
            var rowsHtml = runs.map(function (run) {
              var runHref = "/?project=" + encSlug + "&initiative=" + encodeURIComponent(run.featureId) + "&run=" + encodeURIComponent(String(run.id));
              var initHref = "/?project=" + encSlug + "&initiative=" + encodeURIComponent(run.featureId);
              var validPrUrl = safeExternalUrl(run.prUrl);
              var prCell = "-";
              if (run.prNumber && validPrUrl) {
                prCell = '<a href="' + escapeHtml(validPrUrl) + '" target="_blank" rel="noopener noreferrer">#' + escapeHtml(run.prNumber) + '</a>';
              } else if (run.prNumber) {
                prCell = '<span>#' + escapeHtml(run.prNumber) + '</span>';
              }
              var durCell = run.durationS !== null && run.durationS !== undefined ? escapeHtml(run.durationS) + "s" : "-";
              var retryNote = run.retryReason ? '<div style="font-size:0.72rem;color:var(--sol-orange)">' + escapeHtml(run.retryReason) + '</div>' : "";
              return (
                '<tr>' +
                  '<td data-label="Run"><a href="' + escapeHtml(runHref) + '">#' + escapeHtml(run.id) + '</a></td>' +
                  '<td data-label="Initiative"><a href="' + escapeHtml(initHref) + '">' + escapeHtml(run.featureId) + '</a>' + retryNote + '</td>' +
                  '<td data-label="Phase">' + escapeHtml(run.phaseId || "-") + '</td>' +
                  '<td data-label="Agent">' + escapeHtml(run.agentBackend || "-") + '</td>' +
                  '<td data-label="Exit">' + escapeHtml(run.exitCode !== null && run.exitCode !== undefined ? run.exitCode : "-") + '</td>' +
                  '<td data-label="Gate"><span class="tui-badge ' + (run.gateResult === "PASS" ? "tui-badge--green" : "tui-badge--red") + '">' + escapeHtml(run.gateResult || "-") + '</span></td>' +
                  '<td data-label="Review">' + escapeHtml(run.reviewVerdict || "-") + '</td>' +
                  '<td data-label="PR">' + prCell + '</td>' +
                  '<td data-label="Duration">' + durCell + '</td>' +
                '</tr>'
              );
            }).join("");
            tableHtml =
              '<div class="portal-table-wrap" tabindex="0" role="region" aria-label="Execution runs signals">' +
                '<table class="portal-table">' +
                  '<thead><tr><th>Run</th><th>Initiative</th><th>Phase</th><th>Agent</th><th>Exit</th><th>Gate</th><th>Review</th><th>PR</th><th>Duration</th></tr></thead>' +
                  '<tbody>' + rowsHtml + '</tbody>' +
                '</table>' +
              '</div>';
          }

          setPortalContent(renderWorkspaceChrome(route, "Signals", tableHtml));
        });
      }

      function matchesPhaseParam(phaseId, targetPhase, initiativeId) {
        if (!targetPhase || !phaseId) return false;
        var full = String(phaseId);
        var target = String(targetPhase);
        if (full === target) return true;
        if (shortPhaseId(full) === target) return true;
        if (initiativeId && (String(initiativeId) + "/" + full) === target) return true;
        return false;
      }

      function renderTaskGateCell(gate) {
        var g = gate || {};
        var pathText = g.path ? '<code>' + escapeHtml(g.path) + '</code>' : '<code>-</code>';
        var existsBadge = g.exists
          ? '<span class="tui-badge tui-badge--green">EXISTS</span>'
          : '<span class="tui-badge tui-badge--red">MISSING</span>';
        var authoredBadge = g.authored
          ? '<span class="tui-badge tui-badge--cyan"># AUTHORED</span>'
          : '<span class="tui-badge tui-badge--gold">UNAUTHORED</span>';
        var exitBadge = '<span class="tui-badge tui-badge--gold">PENDING</span>';
        if (g.latestExitCode === 0) {
          exitBadge = '<span class="tui-badge tui-badge--green">EXIT 0</span>';
        } else if (g.latestExitCode !== null && g.latestExitCode !== undefined) {
          exitBadge = '<span class="tui-badge tui-badge--red">EXIT ' + escapeHtml(g.latestExitCode) + '</span>';
        }
        return (
          '<div class="portal-gate-cell">' +
            '<div>' + pathText + '</div>' +
            '<div class="portal-badge-row">' + existsBadge + authoredBadge + exitBadge + '</div>' +
          '</div>'
        );
      }

      function loadRunLog(detailsEl, route, runId, seq) {
        if (!detailsEl || !route || !runId) return;
        var state = detailsEl.getAttribute("data-log-state");
        if (state === "loading" || state === "loaded") return;
        detailsEl.setAttribute("data-log-state", "loading");
        var logBox = detailsEl.querySelector("[data-run-log]");
        if (logBox) {
          logBox.innerHTML = '<div class="portal-empty">Loading redacted log snippet...</div>';
        }
        var url = "/api/runs?project=" + encodeURIComponent(route.project) + "&runId=" + encodeURIComponent(runId);
        apiGetJson(url).then(function (res) {
          if (seq !== activeRenderSeq) return;
          if (res.status === 401) {
            isAuthenticated = false;
            clearAuthenticatedUi(false);
            renderAuthGate(route, "Your session expired (HTTP 401). Sign in again to resume.");
            return;
          }
          if (res.status === 403) {
            renderAccessDenied(route);
            return;
          }
          var targetBox = detailsEl.querySelector("[data-run-log]");
          if (!targetBox) return;
          if (res.status === 404 || !res.ok) {
            detailsEl.setAttribute("data-log-state", res.status === 404 ? "loaded" : "error");
            targetBox.innerHTML = '<div class="portal-empty"><em>Log output unavailable for this run.</em></div>';
            return;
          }
          detailsEl.setAttribute("data-log-state", "loaded");
          var snippet = res.data && res.data.run ? res.data.run.logSnippet : null;
          if (snippet === null || snippet === undefined) {
            targetBox.innerHTML = '<div class="portal-empty"><em>Log output unavailable for this run.</em></div>';
            return;
          }
          targetBox.innerHTML = '<pre class="portal-log-pre"><code>' + escapeHtml(snippet) + '</code></pre>';
        });
      }

      function bindRunLogHandlers(route, seq) {
        if (!portalAppRoot || !route) return;
        var runDisclosures = portalAppRoot.querySelectorAll("details.portal-run-details[data-run-id]");
        runDisclosures.forEach(function (detailsEl) {
          var runId = detailsEl.getAttribute("data-run-id");
          if (!runId) return;
          detailsEl.addEventListener("toggle", function () {
            if (seq !== activeRenderSeq) return;
            if (detailsEl.open) {
              loadRunLog(detailsEl, route, runId, seq);
            }
          });
          if (detailsEl.open) {
            loadRunLog(detailsEl, route, runId, seq);
          }
        });
      }

      function renderInitiativeDetail(route, seq) {
        var encSlug = encodeURIComponent(route.project);
        var encFeature = encodeURIComponent(route.initiative);
        setPortalContent(
          renderWorkspaceChrome(route, route.initiative, '<div class="portal-empty">Loading initiative detail...</div>')
        );
        apiGetJson("/api/plan/features/" + encFeature + "?project=" + encSlug).then(function (res) {
          if (seq !== activeRenderSeq) return;
          if (res.status === 401 || res.status === 403) {
            checkApiErrors(route, [res]);
            return;
          }
          if (res.status === 404) {
            var notFoundHtml =
              '<div class="portal-alert portal-alert--warn">' +
                '<p><strong>Initiative not found (HTTP 404):</strong> <code>' + escapeHtml(route.initiative) + '</code> was not found in project <code>' + escapeHtml(route.project) + '</code>.</p>' +
                '<div class="hero-cta-row">' +
                  '<a href="/?project=' + escapeHtml(encSlug) + '&amp;view=initiatives&amp;stage=open" class="tui-btn tui-btn--cyan">Back to Initiatives</a>' +
                  '<a href="/?view=portfolio" class="tui-btn">Return to Portfolio</a>' +
                '</div>' +
              '</div>';
            setPortalContent(renderWorkspaceChrome(route, route.initiative, notFoundHtml));
            return;
          }
          if (checkApiErrors(route, [res])) return;

          var data = res.data || {};
          var feature = data.feature || {};
          var featureId = feature.id || route.initiative;
          var featureName = feature.name || "";
          var featureStatus = feature.status || "UNKNOWN";
          var featureSp = feature.spTotal !== null && feature.spTotal !== undefined ? feature.spTotal : 0;
          var phases = Array.isArray(data.phases) ? data.phases : [];
          var commitments = Array.isArray(data.commitments) ? data.commitments : [];
          var openPrs = Array.isArray(data.openPrs) ? data.openPrs : [];
          var recentRuns = Array.isArray(data.recentRuns) ? data.recentRuns : [];

          var prBadgesHtml = openPrs.length > 0
            ? openPrs.map(function (pr) {
                var validPrUrl = safeExternalUrl(pr.prUrl);
                var prLabel = "PR #" + pr.prNumber + (pr.phaseId ? " (" + shortPhaseId(pr.phaseId) + ")" : "");
                if (validPrUrl) {
                  return '<a href="' + escapeHtml(validPrUrl) + '" target="_blank" rel="noopener noreferrer" class="tui-badge tui-badge--magenta">' + escapeHtml(prLabel) + '</a>';
                }
                return '<span class="tui-badge tui-badge--magenta">' + escapeHtml(prLabel) + '</span>';
              }).join("")
            : '<span class="portal-meta-chip">No open PRs</span>';

          var headerHtml =
            '<div class="portal-detail-header">' +
              '<div class="portal-detail-header__top">' +
                '<div>' +
                  '<div class="portal-detail-header__title">' + escapeHtml(featureName || featureId) + '</div>' +
                  '<div style="font-size:0.78rem;color:var(--sol-cyan)"><code>' + escapeHtml(featureId) + '</code></div>' +
                '</div>' +
                '<div class="portal-badge-row">' +
                  '<span class="tui-badge ' + stageBadgeClass(featureStatus) + '">' + escapeHtml(featureStatus) + '</span>' +
                  '<span class="tui-badge tui-badge--blue">' + escapeHtml(featureSp) + ' SP</span>' +
                '</div>' +
              '</div>' +
              '<div class="portal-detail-header__meta">' +
                '<span>Open PRs:</span>' +
                '<div class="portal-badge-row">' + prBadgesHtml + '</div>' +
              '</div>' +
              '<div class="portal-detail-header__meta">' +
                '<span>CLI:</span> <code>/gwrk status ' + escapeHtml(featureId) + '</code>' +
                '<a href="/?project=' + escapeHtml(encSlug) + '&amp;view=initiatives&amp;stage=open" class="tui-btn">Back to Initiatives</a>' +
              '</div>' +
            '</div>';

          var phasesHtml = "";
          if (phases.length === 0) {
            phasesHtml = '<div class="portal-empty">No phases recorded for this initiative.</div>';
          } else {
            phasesHtml = '<div class="portal-details-list">' + phases.map(function (ph) {
              var tasks = Array.isArray(ph.tasks) ? ph.tasks : [];
              var isHighlighted = matchesPhaseParam(ph.id, route.phase, featureId);
              var isActive = ph.status === "IN_PROGRESS" || ph.status === "DEFINED";
              var openAttr = (isHighlighted || isActive) ? " open" : "";
              var highlightAttr = isHighlighted ? ' data-highlighted="true"' : "";
              var spVal = ph.spEstimate !== null && ph.spEstimate !== undefined ? ph.spEstimate : 0;

              var tasksBodyHtml = "";
              if (tasks.length === 0) {
                tasksBodyHtml = '<div class="portal-empty">No tasks recorded for this phase.</div>';
              } else {
                var taskRows = tasks.map(function (task) {
                  var taskSp = task.sp !== null && task.sp !== undefined ? task.sp : 0;
                  return (
                    '<tr>' +
                      '<td data-label="Task"><code>' + escapeHtml(task.id) + '</code></td>' +
                      '<td data-label="Title">' + escapeHtml(task.title) + '</td>' +
                      '<td data-label="Status"><span class="tui-badge ' + (task.status === "completed" ? "tui-badge--green" : (task.status === "in_progress" ? "tui-badge--magenta" : "tui-badge--gold")) + '">' + escapeHtml(task.status) + '</span></td>' +
                      '<td data-label="SP">' + escapeHtml(taskSp) + '</td>' +
                      '<td data-label="Gate (1:1)">' + renderTaskGateCell(task.gate) + '</td>' +
                    '</tr>'
                  );
                }).join("");
                tasksBodyHtml =
                  '<div class="portal-table-wrap" tabindex="0" role="region" aria-label="Tasks and gates for ' + escapeHtml(shortPhaseId(ph.id)) + '">' +
                    '<table class="portal-table">' +
                      '<thead><tr><th>Task</th><th>Title</th><th>Status</th><th>SP</th><th>Gate (1:1)</th></tr></thead>' +
                      '<tbody>' + taskRows + '</tbody>' +
                    '</table>' +
                  '</div>';
              }

              return (
                '<details class="portal-details" data-phase-id="' + escapeHtml(ph.id) + '"' + openAttr + highlightAttr + '>' +
                  '<summary class="portal-details__summary">' +
                    '<code>' + escapeHtml(shortPhaseId(ph.id)) + '</code>' +
                    '<strong>' + escapeHtml(ph.name) + '</strong>' +
                    '<span class="tui-badge ' + stageBadgeClass(ph.status) + '">' + escapeHtml(ph.status) + '</span>' +
                    '<span class="portal-meta-chip">' + escapeHtml(spVal) + ' SP</span>' +
                    '<span class="portal-meta-chip">' + escapeHtml(tasks.length) + ' task(s)</span>' +
                  '</summary>' +
                  '<div class="portal-details__body">' + tasksBodyHtml + '</div>' +
                '</details>'
              );
            }).join("") + '</div>';
          }

          var commitmentsHtml = "";
          if (commitments.length === 0) {
            commitmentsHtml = '<div class="portal-empty">No tracked commitments recorded for this initiative.</div>';
          } else {
            commitmentsHtml = '<ul class="portal-list">' + commitments.map(function (c) {
              var existsBadge = c.exists
                ? '<span class="tui-badge tui-badge--green">EXISTS</span>'
                : '<span class="tui-badge tui-badge--red">MISSING</span>';
              return (
                '<li>' +
                  '<span class="tui-badge tui-badge--blue">' + escapeHtml(c.kind) + '</span> ' +
                  '<code>' + escapeHtml(c.path) + '</code> ' +
                  existsBadge +
                '</li>'
              );
            }).join("") + '</ul>';
          }

          var displayRuns = recentRuns.slice();
          if (route.run) {
            var hasTargetRun = displayRuns.some(function (r) {
              return String(r.id) === String(route.run);
            });
            if (!hasTargetRun) {
              displayRuns.unshift({
                id: route.run,
                phaseId: null,
                agentBackend: null,
                durationS: null,
                exitCode: null,
                gateResult: null,
                reviewVerdict: null,
                retryReason: null
              });
            }
          }

          var runsHtml = "";
          if (displayRuns.length === 0) {
            runsHtml = '<div class="portal-empty">No execution runs recorded for this initiative.</div>';
          } else {
            runsHtml = '<div class="portal-details-list">' + displayRuns.map(function (run) {
              var runIdStr = String(run.id);
              var isHighlightedRun = Boolean(route.run && String(route.run) === runIdStr);
              var openAttr = isHighlightedRun ? " open" : "";
              var highlightAttr = isHighlightedRun ? ' data-highlighted="true"' : "";
              var durLabel = run.durationS !== null && run.durationS !== undefined ? String(run.durationS) + "s" : "-";
              var exitBadge = run.exitCode === 0
                ? '<span class="tui-badge tui-badge--green">EXIT 0</span>'
                : (run.exitCode !== null && run.exitCode !== undefined
                  ? '<span class="tui-badge tui-badge--red">EXIT ' + escapeHtml(run.exitCode) + '</span>'
                  : '<span class="tui-badge tui-badge--gold">EXIT -</span>');
              var gateBadge = run.gateResult === "PASS"
                ? '<span class="tui-badge tui-badge--green">PASS</span>'
                : (run.gateResult
                  ? '<span class="tui-badge tui-badge--red">' + escapeHtml(run.gateResult) + '</span>'
                  : '<span class="tui-badge tui-badge--gold">N/A</span>');
              var reviewBadge = run.reviewVerdict === "GO"
                ? '<span class="tui-badge tui-badge--green">GO</span>'
                : (run.reviewVerdict
                  ? '<span class="tui-badge tui-badge--orange">' + escapeHtml(run.reviewVerdict) + '</span>'
                  : '<span class="tui-badge tui-badge--blue">N/A</span>');
              var retryHtml = run.retryReason
                ? '<div style="font-size:0.78rem;color:var(--sol-orange)">Retry reason: ' + escapeHtml(run.retryReason) + '</div>'
                : "";
              var initialLogText = isHighlightedRun
                ? '<div class="portal-empty">Loading redacted log snippet...</div>'
                : '<div class="portal-empty">Expand to load redacted log snippet.</div>';
              return (
                '<details class="portal-details portal-run-details" data-run-id="' + escapeHtml(runIdStr) + '"' + openAttr + highlightAttr + '>' +
                  '<summary class="portal-details__summary">' +
                    '<strong>#' + escapeHtml(runIdStr) + '</strong>' +
                    '<span>' + escapeHtml(run.phaseId || "-") + '</span>' +
                    '<span class="tui-badge tui-badge--cyan">' + escapeHtml(run.agentBackend || "-") + '</span>' +
                    '<span class="portal-meta-chip">' + escapeHtml(durLabel) + '</span>' +
                    exitBadge +
                    gateBadge +
                    reviewBadge +
                  '</summary>' +
                  '<div class="portal-details__body">' +
                    retryHtml +
                    '<div class="portal-run-log" data-run-log="' + escapeHtml(runIdStr) + '">' + initialLogText + '</div>' +
                  '</div>' +
                '</details>'
              );
            }).join("") + '</div>';
          }

          var bodyHtml =
            '<div style="display:flex;flex-direction:column;gap:1.1rem">' +
              headerHtml +
              '<section class="portal-section" aria-labelledby="portal-phases-heading">' +
                '<h3 id="portal-phases-heading" class="portal-section__heading" style="color:var(--sol-cyan)">PHASES, TASKS &amp; 1:1 GATES (AX-001 / AX-002 / AX-006)</h3>' +
                phasesHtml +
              '</section>' +
              '<section class="portal-section" aria-labelledby="portal-commitments-heading">' +
                '<h3 id="portal-commitments-heading" class="portal-section__heading" style="color:var(--sol-yellow)">TRACKED COMMITMENTS (AX-003)</h3>' +
                commitmentsHtml +
              '</section>' +
              '<section class="portal-section" aria-labelledby="portal-runs-heading">' +
                '<h3 id="portal-runs-heading" class="portal-section__heading" style="color:var(--flamingo-hot)">EXECUTION RUNS &amp; REDACTED LOGS</h3>' +
                runsHtml +
              '</section>' +
            '</div>';

          setPortalContent(renderWorkspaceChrome(route, featureId, bodyHtml));
          bindRunLogHandlers(route, seq);
        });
      }

      function renderQueryRoute(route) {
        if (!route) return;
        cancelInitiativesSearchTimer();
        activeQueryRoute = route;
        activatePortfolioPanel(route);
        var seq = ++activeRenderSeq;

        if (route.kind === "portfolio") {
          renderPortfolioView(route, seq);
          return;
        }
        if (route.kind === "initiative") {
          renderInitiativeDetail(route, seq);
          return;
        }
        if (route.view === "overview") {
          renderOverviewTab(route, seq);
        } else if (route.view === "initiatives") {
          renderInitiativesTab(route, seq);
        } else if (route.view === "plan") {
          renderPlanTab(route, seq);
        } else if (route.view === "decisions") {
          renderDecisionsTab(route, seq);
        } else if (route.view === "signals") {
          renderSignalsTab(route, seq);
        }
      }

      function navigateQueryRoute(route, push) {
        if (!route) return;
        var targetUrl = "/" + serializeQueryRoute(route);
        try {
          if (push && history && history.pushState) {
            history.pushState(null, "", targetUrl);
          } else if (history && history.replaceState) {
            history.replaceState(null, "", targetUrl);
          }
        } catch (e) {}
        if (isAuthenticated) {
          renderQueryRoute(route);
        } else {
          renderAuthGate(route);
        }
      }

      function bindPortalDynamicHandlers() {
        if (!portalAppRoot) return;
        var switcher = portalAppRoot.querySelector("#portal-project-switcher");
        if (switcher) {
          switcher.addEventListener("change", function () {
            var val = switcher.value;
            if (isValidProjectSlug(val)) {
              navigateQueryRoute({
                kind: "workspace",
                project: val,
                view: "overview",
                stage: "open",
                status: "all",
                q: "",
                initiative: null,
                phase: null,
                run: null
              }, true);
            }
          });
        }
        var searchInput = portalAppRoot.querySelector("#portal-initiatives-search");
        if (searchInput && activeQueryRoute && activeQueryRoute.kind === "workspace" && activeQueryRoute.view === "initiatives") {
          var boundProject = activeQueryRoute.project;
          var triggerSearch = function () {
            cancelInitiativesSearchTimer();
            if (
              !activeQueryRoute ||
              activeQueryRoute.kind !== "workspace" ||
              activeQueryRoute.view !== "initiatives" ||
              activeQueryRoute.project !== boundProject
            ) {
              return;
            }
            var nextRoute = {
              kind: "workspace",
              project: boundProject,
              view: "initiatives",
              stage: activeQueryRoute.stage || "open",
              status: "all",
              q: String(searchInput.value || "").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 200),
              initiative: null,
              phase: null,
              run: null
            };
            navigateQueryRoute(nextRoute, false);
          };
          searchInput.addEventListener("change", triggerSearch);
          searchInput.addEventListener("input", function () {
            cancelInitiativesSearchTimer();
            initiativesSearchTimer = setTimeout(triggerSearch, 180);
          });
        }
        var copyBtns = portalAppRoot.querySelectorAll("[data-copy-url]");
        copyBtns.forEach(function (btn) {
          btn.addEventListener("click", function () {
            var url = btn.getAttribute("data-copy-url") || "";
            try {
              if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
                Promise.resolve(navigator.clipboard.writeText(url)).then(function () {
                  btn.textContent = "Copied";
                }).catch(function () {});
              }
            } catch (e) {}
          });
        });
      }

      if (portalAppRoot) {
        portalAppRoot.addEventListener("click", function (ev) {
          if (ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey || ev.button !== 0) return;
          var target = ev.target && typeof ev.target.closest === "function" ? ev.target.closest("a") : null;
          if (!target) return;
          var pubView = target.getAttribute("data-public-view");
          if (pubView) {
            ev.preventDefault();
            clearActiveQueryRoute();
            navigateView(pubView);
            return;
          }
          var href = target.getAttribute("href") || "";
          if (href.indexOf("/?") === 0 || href.indexOf("?") === 0) {
            var qs = href.indexOf("/?") === 0 ? href.slice(1) : href;
            var nextRoute = parseQueryRoute(qs, false);
            if (nextRoute) {
              ev.preventDefault();
              navigateQueryRoute(nextRoute, true);
            }
          }
        });
      }
"""


def main() -> None:
    splash_b64 = base64.b64encode(SPLASH_IMG.read_bytes()).decode("ascii")
    flamingo_b64 = base64.b64encode(FLAMINGO_IMG.read_bytes()).decode("ascii")
    favicon_b64 = base64.b64encode(FAVICON_IMG.read_bytes()).decode("ascii")
    openapi_spec = yaml.safe_load(OPENAPI_YAML.read_text(encoding="utf-8"))
    openapi_yaml_raw = (
        OPENAPI_YAML.read_text(encoding="utf-8")
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
    )

    foxtrot_charlie_html = extract_sphinx_body("foxtrot-charlie.html")

    sphinx_pages = {
        "index": ("00_OVERVIEW.md", extract_sphinx_body("index.html")),
        "foxtrot-charlie": ("01_FOXTROT-CHARLIE.md", foxtrot_charlie_html),
        "getting-started": ("02_GETTING-STARTED.md", extract_sphinx_body("getting-started.html")),
        "agent-guide": ("03_AGENT-GUIDE.md", extract_sphinx_body("agent-guide.html")),
        "cli-reference": ("04_CLI-GRAMMAR.md", extract_sphinx_body("cli-reference.html")),
        "hosted-architecture": ("05_ADR-014-SECURITY.md", extract_sphinx_body("hosted-architecture.html")),
        "api-reference": ("06_HTTP-ROUTES.md", extract_sphinx_body("api-reference.html")),
    }

    guide_nav_buttons = []
    guide_panels = []
    for idx, (slug, (tab_label, content)) in enumerate(sphinx_pages.items()):
        active_attr = ' data-active="true"' if idx == 0 else ""
        guide_nav_buttons.append(
            f'<button type="button" class="tui-subtab" data-guide-btn="{slug}"{active_attr}>{tab_label}</button>'
        )
        guide_panels.append(
            f'<article class="sphinx-article" id="guide-panel-{slug}" data-guide-panel="{slug}"{active_attr}>{content}</article>'
        )

    api_cards = []
    for route_path, methods_obj in openapi_spec.get("paths", {}).items():
        for method, op in methods_obj.items():
            m_upper = method.upper()
            summary = op.get("summary", "")
            desc = op.get("description", "").strip()
            tags = ", ".join(op.get("tags", []))
            sec_list = op.get("security", [])
            sec_badges = []
            if not sec_list:
                sec_badges.append('<span class="tui-badge tui-badge--cyan">PUBLIC</span>')
            else:
                for sec_item in sec_list:
                    for k in sec_item.keys():
                        sec_badges.append(f'<span class="tui-badge tui-badge--magenta">{k}</span>')
            params = op.get("parameters", [])
            param_rows = []
            for p in params:
                if "$ref" in p:
                    ref_name = p["$ref"].split("/")[-1]
                    p = openapi_spec["components"]["parameters"][ref_name]
                p_name = p.get("name", "")
                p_in = p.get("in", "")
                p_req = "required" if p.get("required") else "optional"
                p_desc = p.get("description", "")
                param_rows.append(
                    f"<tr><td><code>{p_name}</code></td><td>{p_in}</td><td>{p_req}</td><td>{p_desc}</td></tr>"
                )
            params_html = ""
            if param_rows:
                params_html = (
                    '<div class="oa-subhead">PARAMETERS</div>'
                    '<table class="tui-table"><thead><tr><th>Name</th><th>In</th><th>Req</th><th>Notes</th></tr></thead>'
                    f'<tbody>{"".join(param_rows)}</tbody></table>'
                )

            resp_rows = []
            for code, r_obj in op.get("responses", {}).items():
                r_desc = r_obj.get("description", "")
                code_cls = (
                    "oa-code--2xx"
                    if code.startswith("2")
                    else ("oa-code--3xx" if code.startswith("3") else "oa-code--4xx")
                )
                resp_rows.append(
                    f'<tr><td><span class="oa-status {code_cls}">{code}</span></td><td>{r_desc}</td></tr>'
                )
            resps_html = (
                '<div class="oa-subhead">RESPONSES</div>'
                '<table class="tui-table"><thead><tr><th>HTTP</th><th>Outcome</th></tr></thead>'
                f'<tbody>{"".join(resp_rows)}</tbody></table>'
            )

            api_cards.append(
                f"""
                <details class="oa-card" open>
                  <summary class="oa-card__summary">
                    <span class="oa-method oa-method--{method.lower()}">{m_upper}</span>
                    <code class="oa-path">{route_path}</code>
                    <span class="oa-title">{summary}</span>
                    <span class="oa-badges">{"".join(sec_badges)}</span>
                  </summary>
                  <div class="oa-card__body">
                    <div class="oa-tag">TAG // {tags}</div>
                    <p class="oa-desc">{desc}</p>
                    {params_html}
                    {resps_html}
                  </div>
                </details>
                """
            )

    schemas_html = []
    for s_name, s_obj in openapi_spec.get("components", {}).get("schemas", {}).items():
        s_json = json.dumps(s_obj, indent=2)
        schemas_html.append(
            f"""
            <details class="oa-schema">
              <summary class="oa-schema__summary"><code>components.schemas.{s_name}</code></summary>
              <pre class="oa-schema__pre"><code>{s_json}</code></pre>
            </details>
            """
        )

    ascii_wordmark = r"""   ██████╗ ██╗    ██╗██████╗ ██╗  ██╗    ██╗  ██╗    ██████╗ ███████╗ ██████╗ ██████╗  ██████╗ ███████╗
  ██╔════╝ ██║    ██║██╔══██╗██║ ██╔╝    ╚██╗██╔╝   ██╔════╝ ██╔════╝██╔═══██╗██╔══██╗██╔════╝ ██╔════╝
  ██║  ███╗██║ █╗ ██║██████╔╝█████╔╝      ╚███╔╝    ██║  ███╗█████╗  ██║   ██║██████╔╝██║  ███╗█████╗  
  ██║   ██║██║███╗██║██╔══██╗██╔═██╗      ██╔██╗    ██║   ██║██╔══╝  ██║   ██║██╔══██╗██║   ██║██╔══╝  
  ╚██████╔╝╚███╔███╔╝██║  ██║██║  ██╗    ██╔╝ ██╗   ╚██████╔╝██║     ╚██████╔╝██║  ██║╚██████╔╝███████╗
   ╚═════╝  ╚══╝╚══╝ ╚═╝  ╚═╝╚═╝  ╚═╝    ╚═╝  ╚═╝    ╚═════╝ ╚═╝      ╚═════╝ ╚═╝  ╚═╝ ╚═════╝ ╚══════╝"""

    html_doc = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light dark">
  <link rel="icon" type="image/png" sizes="64x64" href="data:image/png;base64,{favicon_b64}">
  <link rel="apple-touch-icon" href="data:image/png;base64,{favicon_b64}">
  <script>
    try {{
      var s = localStorage.getItem("color-scheme");
      if (s === "light" || s === "dark") {{
        document.querySelector('meta[name="color-scheme"]').content = s;
      }}
    }} catch (e) {{}}
  </script>
  <title>gwrk — gforge.ai</title>
  <style>
    :root {{
      color-scheme: light dark;
      --sol-base03: #002b36;
      --sol-base02: #073642;
      --sol-base01: #586e75;
      --sol-base00: #657b83;
      --sol-base0: #839496;
      --sol-base1: #93a1a1;
      --sol-base2: #eee8d5;
      --sol-base3: #fdf6e3;
      --sol-yellow: #b58900;
      --sol-orange: #cb4b16;
      --sol-red: #dc322f;
      --sol-magenta: #d33682;
      --sol-violet: #6c71c4;
      --sol-blue: #268bd2;
      --sol-cyan: #2aa198;
      --sol-green: #859900;

      --flamingo-hot: #ff2a85;
      --crown-gold: #f6c343;

      --bg0: var(--sol-base3);
      --bg1: var(--sol-base2);
      --bg2: #e4dec8;
      --fg0: var(--sol-base03);
      --fg1: var(--sol-base01);
      --fg2: var(--sol-base00);
      --border-strong: var(--sol-base01);
      --border-subtle: #c9c1a9;
      --surface-card: rgba(238, 232, 213, 0.94);
      --ascii-op: 0.14;
      --scrollbar-track: var(--sol-base2);
      --scrollbar-thumb: var(--sol-base01);

      @media (prefers-color-scheme: dark) {{
        --bg0: var(--sol-base03);
        --bg1: var(--sol-base02);
        --bg2: #0a404e;
        --fg0: var(--sol-base2);
        --fg1: var(--sol-base1);
        --fg2: var(--sol-base0);
        --border-strong: var(--sol-cyan);
        --border-subtle: #195466;
        --surface-card: rgba(7, 54, 66, 0.94);
        --ascii-op: 0.20;
        --scrollbar-track: var(--sol-base03);
        --scrollbar-thumb: var(--sol-base01);
      }}

      @supports (color: light-dark(white, black)) {{
        --bg0: light-dark(var(--sol-base3), var(--sol-base03));
        --bg1: light-dark(var(--sol-base2), var(--sol-base02));
        --bg2: light-dark(#e4dec8, #0a404e);
        --fg0: light-dark(var(--sol-base03), var(--sol-base2));
        --fg1: light-dark(var(--sol-base01), var(--sol-base1));
        --fg2: light-dark(var(--sol-base00), var(--sol-base0));
        --border-strong: light-dark(var(--sol-base01), var(--sol-cyan));
        --border-subtle: light-dark(#c9c1a9, #195466);
        --surface-card: light-dark(rgba(238, 232, 213, 0.94), rgba(7, 54, 66, 0.94));
        --scrollbar-track: light-dark(var(--sol-base2), var(--sol-base03));
        --scrollbar-thumb: light-dark(var(--sol-base01), var(--sol-base0));
      }}

      &:has(> head > meta[name="color-scheme"][content="dark"]) {{
        color-scheme: dark;
        --bg0: var(--sol-base03);
        --bg1: var(--sol-base02);
        --bg2: #0a404e;
        --fg0: var(--sol-base2);
        --fg1: var(--sol-base1);
        --fg2: var(--sol-base0);
        --border-strong: var(--sol-cyan);
        --border-subtle: #195466;
        --surface-card: rgba(7, 54, 66, 0.94);
      }}
      &:has(> head > meta[name="color-scheme"][content="light"]) {{
        color-scheme: light;
        --bg0: var(--sol-base3);
        --bg1: var(--sol-base2);
        --bg2: #e4dec8;
        --fg0: var(--sol-base03);
        --fg1: var(--sol-base01);
        --fg2: var(--sol-base00);
        --border-strong: var(--sol-base01);
        --border-subtle: #c9c1a9;
        --surface-card: rgba(238, 232, 213, 0.94);
      }}

      --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Courier New", monospace;
      accent-color: var(--flamingo-hot);
      scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);
    }}

    * {{
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }}

    html, body {{
      min-height: 100dvh;
      background-color: var(--bg0);
      color: var(--fg0);
      font-family: var(--font-mono);
      font-size: 15px;
      line-height: 1.55;
      overflow-x: hidden;
    }}

    ::selection {{
      background-color: var(--flamingo-hot);
      color: #fff;
    }}

    /* =========================================================================
       STAGE 1: FULL-SCREEN SPLASH (`gwrk-draft-logo.jpeg`)
       Only indication that there's more: `[Hit Enter]` in monospaced corner
       ========================================================================= */
    .splash-curtain {{
      position: fixed;
      inset: 0;
      z-index: 9999;
      background-color: #d81b60;
      background-image: url("data:image/jpeg;base64,{splash_b64}");
      background-size: cover;
      background-position: center center;
      background-repeat: no-repeat;
      cursor: pointer;
      user-select: none;
      transition: opacity 0.25s ease, visibility 0.25s ease;
    }}
    .splash-curtain[data-dismissed="true"] {{
      opacity: 0;
      visibility: hidden;
      pointer-events: none;
    }}
    .splash-enter-prompt {{
      position: absolute;
      right: clamp(1.25rem, 3.5vw, 2.5rem);
      bottom: clamp(1.25rem, 3.5dvh, 2.25rem);
      font-family: var(--font-mono);
      font-size: 0.95rem;
      font-weight: 700;
      letter-spacing: 0.08em;
      color: #fdf6e3;
      background: rgba(0, 43, 54, 0.82);
      border: 1px solid rgba(253, 246, 227, 0.75);
      padding: 0.4rem 0.8rem;
      cursor: pointer;
    }}
    .splash-enter-prompt:hover, .splash-enter-prompt:focus-visible {{
      background: rgba(0, 43, 54, 0.96);
      border-color: var(--crown-gold);
      color: var(--crown-gold);
      outline: none;
    }}

    /* =========================================================================
       STAGE 2 & 3: SOLARIZED TUI SHELL (`HOME` + DOCS + SIGNED-IN `SESSION`)
       ========================================================================= */
    .parallax-wordmark {{
      position: fixed;
      top: 4dvh;
      left: 0;
      right: 0;
      display: flex;
      justify-content: center;
      pointer-events: none;
      z-index: 0;
      opacity: var(--ascii-op);
      overflow: hidden;
    }}
    .parallax-wordmark__ascii {{
      font-family: var(--font-mono);
      font-size: clamp(0.45rem, 1.05vw, 0.92rem);
      line-height: 1.05;
      white-space: pre;
      background: linear-gradient(135deg, var(--flamingo-hot) 0%, var(--sol-magenta) 45%, var(--sol-cyan) 100%);
      -webkit-background-clip: text;
      background-clip: text;
      color: transparent;
      -webkit-text-fill-color: transparent;
      user-select: none;
    }}

    .tui-shell {{
      position: relative;
      z-index: 2;
      width: min(1180px, 95vw);
      margin: 0 auto;
      padding: clamp(1rem, 2.5dvh, 2rem) 0 4.5rem;
      display: flex;
      flex-direction: column;
      gap: 1.15rem;
    }}

    .tui-box {{
      background: var(--surface-card);
      border: 2px solid var(--border-subtle);
      position: relative;
      backdrop-filter: blur(6px);
    }}
    .tui-box--flamingo {{
      border-color: var(--flamingo-hot);
    }}
    .tui-box--cyan {{
      border-color: var(--sol-cyan);
    }}

    /* Top Masthead */
    .masthead {{
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      padding: 0.65rem 1rem;
      background: var(--bg1);
      border-bottom: 2px solid var(--border-subtle);
      position: sticky;
      top: 0;
      z-index: 30;
    }}
    .brand-cluster {{
      display: flex;
      align-items: center;
      gap: 0.6rem;
    }}
    .brand-favicon {{
      width: 28px;
      height: 28px;
      border-radius: 3px;
      border: 1px solid var(--flamingo-hot);
      background: #fff;
      object-fit: contain;
      cursor: pointer;
    }}
    .brand-link {{
      display: inline-flex;
      align-items: center;
      gap: 0.35ch;
      text-decoration: none;
      font-weight: 700;
      letter-spacing: 0.08em;
      color: var(--fg0);
    }}
    .brand-prompt {{
      color: var(--flamingo-hot);
      font-weight: 900;
    }}
    .brand-word {{
      color: var(--sol-cyan);
    }}
    .brand-cursor {{
      display: inline-block;
      width: 0.55ch;
      height: 1.1em;
      background: var(--flamingo-hot);
      vertical-align: text-bottom;
      animation: blink 1.1s step-end infinite;
    }}
    @keyframes blink {{
      0%, 100% {{ opacity: 1; }}
      50% {{ opacity: 0; }}
    }}

    .masthead-nav {{
      display: flex;
      align-items: center;
      gap: 0.45rem;
      flex-wrap: wrap;
    }}

    .tui-tab, .tui-btn {{
      font-family: var(--font-mono);
      font-size: 0.78rem;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      padding: 0.38rem 0.7rem;
      background: var(--bg0);
      color: var(--fg0);
      border: 1.5px solid var(--border-subtle);
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 0.4ch;
    }}
    .tui-tab:hover, .tui-btn:hover {{
      border-color: var(--flamingo-hot);
      color: var(--flamingo-hot);
    }}
    .tui-tab[data-active="true"] {{
      background: var(--flamingo-hot);
      color: #fff;
      border-color: var(--flamingo-hot);
    }}
    .tui-btn--primary {{
      background: var(--flamingo-hot);
      color: #fff !important;
      border-color: var(--flamingo-hot);
    }}
    .tui-btn--cyan {{
      border-color: var(--sol-cyan);
      color: var(--sol-cyan);
    }}

    .cite-tag {{
      display: inline-block;
      font-size: 0.72rem;
      color: var(--sol-cyan);
      font-family: var(--font-mono);
    }}

    .view-panel {{
      display: none;
      flex-direction: column;
      gap: 1.15rem;
    }}
    .view-panel[data-active="true"] {{
      display: flex;
    }}

    /* Home Hero: Verbatim Thesis + Flamingo Mascot */
    .hero-grid {{
      display: grid;
      grid-template-columns: 1.2fr 0.8fr;
      gap: 1.15rem;
      align-items: stretch;
    }}
    @media (max-width: 920px) {{
      .hero-grid {{
        grid-template-columns: 1fr;
      }}
    }}
    .hero-copy {{
      padding: 1.35rem;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 1rem;
    }}
    .tui-kicker {{
      font-size: 0.76rem;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--flamingo-hot);
    }}
    .hero-title {{
      font-size: clamp(1.35rem, 1rem + 1.4vw, 2.15rem);
      line-height: 1.2;
      color: var(--fg0);
      font-weight: 800;
    }}
    .hero-quote {{
      padding: 0.75rem 0.95rem;
      background: var(--bg1);
      border-left: 3px solid var(--flamingo-hot);
      font-size: 0.88rem;
      color: var(--fg0);
    }}
    .hero-cta-row {{
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.55rem;
    }}

    .flamingo-card {{
      padding: 1.1rem;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 0.75rem;
      background: var(--bg1);
    }}
    .flamingo-card__img-wrap {{
      background: #ffffff;
      border: 1.5px solid var(--flamingo-hot);
      padding: 0.5rem;
      display: flex;
      align-items: center;
      justify-content: center;
    }}
    .flamingo-card__img {{
      width: 100%;
      max-height: 270px;
      aspect-ratio: 1024 / 648;
      object-fit: contain;
      display: block;
    }}

    /* Exact Foxtrot Charlie Lead Diagram Card */
    .loop-card {{
      padding: 1.25rem;
      display: flex;
      flex-direction: column;
      gap: 1rem;
    }}
    .loop-svg-wrap {{
      width: 100%;
      overflow-x: auto;
      background: var(--bg0);
      border: 1px solid var(--border-subtle);
      padding: 1rem;
    }}
    .loop-svg {{
      width: 100%;
      min-width: 720px;
      height: auto;
      display: block;
      font-family: var(--font-mono);
    }}

    .section-header {{
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 0.5rem;
      padding: 0.6rem 1rem;
      background: var(--bg1);
      border-bottom: 1px solid var(--border-subtle);
      font-size: 0.8rem;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
    }}
    .section-body {{
      padding: 1.1rem;
    }}

    .tui-table {{
      width: 100%;
      border-collapse: collapse;
      font-size: 0.82rem;
    }}
    .tui-table th {{
      text-align: left;
      padding: 0.5rem 0.7rem;
      background: var(--bg1);
      color: var(--sol-cyan);
      border: 1px solid var(--border-subtle);
      text-transform: uppercase;
      font-size: 0.73rem;
      letter-spacing: 0.05em;
    }}
    .tui-table td {{
      padding: 0.5rem 0.7rem;
      border: 1px solid var(--border-subtle);
      color: var(--fg0);
      vertical-align: top;
    }}
    .tui-badge {{
      display: inline-block;
      padding: 0.1rem 0.45rem;
      font-size: 0.68rem;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      border: 1px solid currentColor;
    }}
    .tui-badge--green {{ color: var(--sol-green); }}
    .tui-badge--cyan {{ color: var(--sol-cyan); }}
    .tui-badge--magenta {{ color: var(--flamingo-hot); }}
    .tui-badge--gold {{ color: var(--sol-yellow); }}

    /* Foxtrot Charlie Public Article Reader */
    .fc-article-container {{
      max-width: 86ch;
      margin: 0 auto;
      padding: 1.5rem clamp(1rem, 3vw, 2.25rem);
      background: var(--bg0);
      border: 1px solid var(--border-subtle);
    }}
    .fc-article-container h1 {{
      font-size: clamp(1.25rem, 1rem + 1.1vw, 1.75rem);
      color: var(--flamingo-hot);
      border-bottom: 2px solid var(--flamingo-hot);
      padding-bottom: 0.4rem;
      margin: 1.4rem 0 0.8rem;
    }}
    .fc-article-container h1:first-of-type {{
      margin-top: 0;
    }}
    .fc-article-container h2 {{
      font-size: 1.1rem;
      color: var(--sol-cyan);
      border-bottom: 1px dashed var(--border-subtle);
      padding-bottom: 0.25rem;
      margin: 1.25rem 0 0.6rem;
    }}
    .fc-article-container h3 {{
      font-size: 0.95rem;
      color: var(--sol-yellow);
      margin: 1rem 0 0.4rem;
    }}
    .fc-article-container p, .fc-article-container li {{
      color: var(--fg0);
      font-size: 0.9rem;
      line-height: 1.65;
      margin-bottom: 0.7rem;
    }}
    .fc-article-container ul, .fc-article-container ol {{
      padding-left: 1.5rem;
      margin-bottom: 0.85rem;
    }}
    .fc-article-container hr {{
      border: none;
      border-top: 1px dashed var(--border-subtle);
      margin: 1.4rem 0;
    }}

    /* Sphinx Guides Layout */
    .guides-layout {{
      display: grid;
      grid-template-columns: 240px 1fr;
      gap: 1rem;
      padding: 1rem;
    }}
    @media (max-width: 860px) {{
      .guides-layout {{
        grid-template-columns: 1fr;
      }}
    }}
    .guides-sidebar {{
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
      background: var(--bg1);
      padding: 0.7rem;
      border: 1px solid var(--border-subtle);
      align-self: start;
    }}
    .guides-sidebar__title {{
      font-size: 0.73rem;
      font-weight: 700;
      color: var(--flamingo-hot);
      text-transform: uppercase;
      letter-spacing: 0.08em;
      margin-bottom: 0.3rem;
    }}
    .tui-subtab {{
      font-family: var(--font-mono);
      font-size: 0.75rem;
      text-align: left;
      padding: 0.42rem 0.6rem;
      background: var(--bg0);
      color: var(--fg1);
      border: 1px solid var(--border-subtle);
      cursor: pointer;
    }}
    .tui-subtab:hover {{
      border-color: var(--sol-cyan);
      color: var(--fg0);
    }}
    .tui-subtab[data-active="true"] {{
      border-left: 3px solid var(--flamingo-hot);
      color: var(--fg0);
      font-weight: 700;
      background: var(--bg2);
    }}

    .sphinx-article {{
      display: none;
      padding: 1.2rem;
      background: var(--bg0);
      border: 1px solid var(--border-subtle);
      overflow-x: auto;
    }}
    .sphinx-article[data-active="true"] {{
      display: block;
    }}
    .sphinx-article h1 {{
      font-size: 1.3rem;
      color: var(--flamingo-hot);
      border-bottom: 2px solid var(--border-subtle);
      padding-bottom: 0.35rem;
      margin-bottom: 0.8rem;
    }}
    .sphinx-article h2 {{
      font-size: 1.02rem;
      color: var(--sol-cyan);
      margin: 1.1rem 0 0.45rem;
      border-bottom: 1px dashed var(--border-subtle);
      padding-bottom: 0.2rem;
    }}
    .sphinx-article h3 {{
      font-size: 0.9rem;
      color: var(--sol-yellow);
      margin: 0.85rem 0 0.35rem;
    }}
    .sphinx-article p, .sphinx-article li {{
      color: var(--fg0);
      margin-bottom: 0.55rem;
      font-size: 0.86rem;
    }}
    .sphinx-article ul, .sphinx-article ol {{
      padding-left: 1.4rem;
      margin-bottom: 0.7rem;
    }}
    .sphinx-article pre {{
      background: var(--bg1);
      border: 1px solid var(--border-subtle);
      padding: 0.7rem;
      overflow-x: auto;
      margin: 0.6rem 0;
      font-size: 0.78rem;
    }}
    .sphinx-article code {{
      background: var(--bg1);
      padding: 0.1rem 0.3rem;
      border: 1px solid var(--border-subtle);
      font-size: 0.82em;
    }}
    .sphinx-article pre code {{
      border: none;
      padding: 0;
    }}
    .sphinx-article table {{
      width: 100%;
      border-collapse: collapse;
      margin: 0.7rem 0;
      font-size: 0.8rem;
    }}
    .sphinx-article th, .sphinx-article td {{
      border: 1px solid var(--border-subtle);
      padding: 0.42rem 0.6rem;
      text-align: left;
    }}
    .sphinx-article th {{
      background: var(--bg1);
      color: var(--sol-cyan);
    }}

    /* OpenAPI 3.1 Explorer */
    .oa-container {{
      padding: 1rem;
      display: flex;
      flex-direction: column;
      gap: 0.8rem;
    }}
    .oa-card {{
      border: 1px solid var(--border-subtle);
      background: var(--bg0);
    }}
    .oa-card__summary {{
      padding: 0.6rem 0.85rem;
      background: var(--bg1);
      cursor: pointer;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.6rem;
      list-style: none;
    }}
    .oa-method {{
      font-size: 0.72rem;
      font-weight: 800;
      padding: 0.15rem 0.5rem;
      color: #fff;
      min-width: 4.2rem;
      text-align: center;
    }}
    .oa-method--get {{ background: var(--sol-blue); }}
    .oa-method--post {{ background: var(--flamingo-hot); }}
    .oa-path {{
      font-weight: 700;
      color: var(--fg0);
      font-size: 0.86rem;
    }}
    .oa-title {{
      color: var(--fg1);
      font-size: 0.8rem;
      flex: 1 1 auto;
    }}
    .oa-badges {{
      display: inline-flex;
      gap: 0.3rem;
      flex-wrap: wrap;
    }}
    .oa-card__body {{
      padding: 0.85rem;
      border-top: 1px solid var(--border-subtle);
      display: flex;
      flex-direction: column;
      gap: 0.6rem;
    }}
    .oa-tag {{
      font-size: 0.7rem;
      color: var(--sol-cyan);
      letter-spacing: 0.06em;
      text-transform: uppercase;
    }}
    .oa-desc {{
      font-size: 0.84rem;
      color: var(--fg1);
      white-space: pre-line;
    }}
    .oa-subhead {{
      font-size: 0.72rem;
      font-weight: 700;
      color: var(--flamingo-hot);
      letter-spacing: 0.06em;
      margin-top: 0.2rem;
    }}
    .oa-status {{
      font-weight: 700;
      padding: 0.1rem 0.35rem;
    }}
    .oa-code--2xx {{ color: var(--sol-green); }}
    .oa-code--3xx {{ color: var(--sol-cyan); }}
    .oa-code--4xx {{ color: var(--flamingo-hot); }}

    .oa-schema {{
      border: 1px solid var(--border-subtle);
      background: var(--bg0);
    }}
    .oa-schema__summary {{
      padding: 0.45rem 0.7rem;
      cursor: pointer;
      background: var(--bg1);
      font-size: 0.78rem;
    }}
    .oa-schema__pre {{
      padding: 0.7rem;
      font-size: 0.76rem;
      overflow-x: auto;
    }}

    /* Signed-In Session Console */
    .console-grid {{
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 1rem;
      padding: 1rem;
    }}
    @media (max-width: 860px) {{
      .console-grid {{
        grid-template-columns: 1fr;
      }}
    }}
    .console-card {{
      background: var(--bg0);
      border: 1px solid var(--border-subtle);
      padding: 0.9rem;
      display: flex;
      flex-direction: column;
      gap: 0.6rem;
    }}
    .console-pre {{
      background: var(--bg1);
      border: 1px solid var(--border-subtle);
      padding: 0.7rem;
      font-size: 0.76rem;
      min-height: 7rem;
      max-height: 16rem;
      overflow: auto;
      white-space: pre-wrap;
    }}

    /* =========================================================================
       CLEAN GFORGE.AI STATUSLINE (3 items left, 3 items right)
       Left:  guest@gwrk | ~/home.ts | main
       Right: utf-8 | 1:1 | dark
       ========================================================================= */
    .home-hero__statusbar {{
      position: fixed;
      bottom: 0;
      left: 0;
      width: 100%;
      z-index: 40;
      padding: 0.38rem clamp(0.85rem, 3vw, 2rem);
      background: var(--bg1);
      border-top: 1px solid var(--border-subtle);
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 0.78rem;
      backdrop-filter: blur(8px);
    }}
    .home-hero__status-left,
    .home-hero__status-right {{
      display: inline-flex;
      align-items: center;
      gap: 0.45rem;
    }}
    .home-hero__status-text {{
      color: var(--fg1);
    }}
    .home-hero__status-sep {{
      color: var(--fg2);
      opacity: 0.7;
    }}
    .home-hero__status-branch {{
      color: var(--fg0);
      font-weight: 600;
    }}
    .home-hero__status-meta {{
      color: var(--fg1);
      letter-spacing: 0.06em;
      text-transform: uppercase;
    }}
    .home-hero__status-mode {{
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0.12rem 0.45rem;
      background: var(--bg0);
      border: 1px solid var(--border-subtle);
      font-size: 0.68rem;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      line-height: 1;
      color: var(--fg0);
    }}
{PORTAL_APP_CSS}
  </style>
</head>
<body>
  <!-- =======================================================================
       STAGE 1: FULL-SCREEN SPLASH (`gwrk-draft-logo.jpeg`)
       Only indication that there's more: `[Hit Enter]` in monospaced corner
       ======================================================================= -->
  <div
    class="splash-curtain"
    id="splash-curtain"
    role="dialog"
    aria-label="gwrk splash screen — Hit Enter to continue"
    data-dismissed="false"
  >
    <button
      type="button"
      class="splash-enter-prompt"
      id="splash-enter-btn"
      aria-label="Hit Enter"
    >[Hit Enter]</button>
  </div>

  <!-- ASCII Backdrop -->
  <div class="parallax-wordmark" aria-hidden="true">
    <pre class="parallax-wordmark__ascii">{ascii_wordmark}</pre>
  </div>

  <!-- =======================================================================
       STAGE 2 & 3: SOLARIZED TUI SHELL (`HOME` -> `FOXTROT CHARLIE` -> `GUIDES` -> `OPENAPI`)
       ======================================================================= -->
  <div class="tui-shell">
    <!-- Top Masthead -->
    <header class="masthead tui-box">
      <div class="brand-cluster">
        <img
          class="brand-favicon"
          src="data:image/png;base64,{favicon_b64}"
          alt="gwrk Flamingo Icon"
          width="28"
          height="28"
          title="Show Splash Screen"
          id="replay-splash-icon"
        >
        <a href="#home" class="brand-link" id="brand-home-link" aria-label="Go to home">
          <span class="brand-prompt">&gt;</span>
          <span class="brand-word">GWRK</span>
          <span class="brand-cursor" aria-hidden="true"></span>
        </a>
        <span class="tui-badge tui-badge--magenta">YOU BETTER GWRK!</span>
      </div>

      <nav class="masthead-nav" aria-label="Primary navigation">
        <button type="button" class="tui-tab" data-view-btn="home" data-active="true">HOME</button>
        <button type="button" class="tui-tab" data-view-btn="foxtrot">FOXTROT CHARLIE</button>
        <button type="button" class="tui-tab" data-view-btn="guides">GUIDES</button>
        <button type="button" class="tui-tab" data-view-btn="api">OPENAPI</button>
        <button type="button" class="tui-tab" data-view-btn="portfolio" id="nav-portfolio-tab" style="display:none">PORTFOLIO</button>
        <button type="button" class="tui-tab" data-view-btn="session" id="nav-session-tab" style="display:none">SESSION</button>
        <button type="button" class="tui-btn" id="theme-toggle" aria-label="Switch theme">DARK</button>
        <a href="/oauth2/start" class="tui-btn tui-btn--primary" id="header-signin-link">Sign in with Google</a>
      </nav>
    </header>

    <!-- =====================================================================
         VIEW 1: HOME (PUBLIC LANDING PAGE — 100% VERBATIM CITED)
         ===================================================================== -->
    <section class="view-panel" id="view-home" data-view-panel="home" data-active="true" aria-label="Home">
      <div class="hero-grid">
        <div class="tui-box tui-box--flamingo hero-copy">
          <div>
            <div class="tui-kicker">FOXTROT CHARLIE // DOCS/PRODUCT/FOXTROT-CHARLIE.MD</div>
            <h1 class="hero-title" style="margin-top:0.4rem">
              What gets built is 1,000% more important than how it gets built.
            </h1>
            <p style="font-size:0.88rem;color:var(--fg1);margin-top:0.35rem">
              <em>Not rhetorically. Literally.</em>
              <span class="cite-tag">[FOXTROT-CHARLIE.md:15-17]</span>
            </p>
          </div>

          <blockquote class="hero-quote">
            <strong>"The scarce resource in AI-assisted engineering isn't code generation — it's architectural judgment."</strong><br>
            <span style="font-size:0.84rem;color:var(--fg1)">
              gwrk is the automation of Foxtrot Charlie — an operating model built for outcomes, not ceremony.
            </span>
            <span class="cite-tag">[WHAT_IS_GWRK.md:17, 59]</span>
          </blockquote>

          <div class="hero-quote" style="border-left-color:var(--sol-cyan)">
            <strong>Mantra: Truth &rarr; Clarity &rarr; Throughput &rarr; Value</strong>
            <span class="cite-tag">[FOXTROT-CHARLIE.md:124-131]</span>
            <ul style="list-style:none;margin-top:0.35rem;font-size:0.84rem;color:var(--fg1)">
              <li>&bull; <strong>Discovery extracts truth.</strong></li>
              <li>&bull; <strong>Definition creates clarity.</strong></li>
              <li>&bull; <strong>Shipping creates throughput.</strong></li>
              <li>&bull; <strong>Delivery creates value.</strong></li>
            </ul>
          </div>

          <div class="hero-cta-row">
            <a href="/oauth2/start" class="tui-btn tui-btn--primary" id="hero-signin-link">
              Sign in with Google
            </a>
            <a href="#guide-getting-started" class="tui-btn tui-btn--cyan" data-guide-target="getting-started">
              Install &amp; Human Guide
            </a>
            <a href="#guide-agent-guide" class="tui-btn" data-guide-target="agent-guide">
              Consumer-Agent Guide
            </a>
            <button type="button" class="tui-btn" onclick="window.switchGwrkView('foxtrot')">
              Foxtrot Charlie
            </button>
            <button type="button" class="tui-btn" onclick="window.switchGwrkView('api')">
              OpenAPI 3.1
            </button>
            <button type="button" class="tui-btn" id="replay-splash-btn" title="Return to Splash">
              Splash
            </button>
          </div>
          <div class="hero-cta-row" aria-label="Repository and ecosystem links">
            <a href="https://github.com/gforge-esc/gwrk" class="tui-btn" target="_blank" rel="noopener noreferrer">
              GitHub Repository
            </a>
            <a href="https://github.com/gforge-esc/gwrk/releases" class="tui-btn" target="_blank" rel="noopener noreferrer">
              Releases
            </a>
            <a href="https://github.com/gforge-esc/gwrk-plugins" class="tui-btn" target="_blank" rel="noopener noreferrer">
              Plugin Registry
            </a>
            <a href="https://github.com/gforge-esc/gwrk/blob/main/SUPPORT.md" class="tui-btn" target="_blank" rel="noopener noreferrer">
              Support
            </a>
            <a href="https://github.com/gforge-esc/gwrk/blob/main/SECURITY.md" class="tui-btn" target="_blank" rel="noopener noreferrer">
              Security
            </a>
          </div>
        </div>

        <!-- Flamingo Mascot & Etymology (Verbatim from WHAT_IS_GWRK.md:219-233) -->
        <div class="tui-box tui-box--flamingo flamingo-card">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <span class="tui-kicker">DOCS/BRANDING/GWRK-FLAMINGO-FLAT.PNG</span>
            <span class="tui-badge tui-badge--magenta">YOU BETTER GWRK!</span>
          </div>
          <div class="flamingo-card__img-wrap">
            <img
              class="flamingo-card__img"
              src="data:image/jpeg;base64,{flamingo_b64}"
              alt="gwrk — You better gwrk!"
              width="560"
              height="354"
            >
          </div>
          <div style="font-size:0.8rem;color:var(--fg1)">
            <p>
              <strong>gwrk</strong> is pronounced <strong>"gwerk"</strong> — one syllable, rhymes with <em>work</em>. The name draws from the same well as <code>grep</code>, <code>sed</code>, <code>awk</code>, <code>gawk</code> — terse commands that do one thing ruthlessly well.
            </p>
            <p style="margin-top:0.35rem">
              <strong>The precision of GNU tooling</strong> meets the <strong>audacity of the runway</strong>. A flamingo stands on one leg in the mud and looks like it owns the place.
              <span class="cite-tag">[WHAT_IS_GWRK.md:221-232]</span>
            </p>
          </div>
        </div>
      </div>

      <!-- EXACT LEAD DIAGRAM FROM PAGE 1 OF FOXTROT CHARLIE PDF (ZERO EXTRA WORDS INSIDE BOXES) -->
      <div class="tui-box tui-box--cyan loop-card">
        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:0.5rem">
          <div>
            <span class="tui-kicker" style="color:var(--sol-cyan)">INTEGRATED LOOP: THE FOUR PILLARS IN MOTION [FOXTROT-CHARLIE.MD:372-378]</span>
            <h2 style="font-size:1.05rem;margin-top:0.2rem">
              Discovery &rarr; Definition &rarr; Shipping &rarr; Delivery &rarr; Back to Discovery
            </h2>
          </div>
          <span class="cite-tag">[Source: Foxtrot Charlie PDF Page 1 Lead Diagram]</span>
        </div>

        <div class="loop-svg-wrap" role="img" aria-label="Foxtrot Charlie Lead Diagram: Truth from Discovery -> Clarity from Definition -> Throughput from Shipping -> Value from Delivery -> back to Truth from Discovery.">
          <svg class="loop-svg" viewBox="0 0 980 280" xmlns="http://www.w3.org/2000/svg">
            <defs>
              <linearGradient id="fc-tui-box" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stop-color="#0a404e"/>
                <stop offset="100%" stop-color="#073642"/>
              </linearGradient>
              <marker id="fc-arrow-pink" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#ff2a85"/>
              </marker>
              <marker id="fc-arrow-cyan" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#2aa198"/>
              </marker>
            </defs>

            <!-- Curved Arch 1: Truth (top center 135, 125) -> Clarity (left center 255, 65) -->
            <path d="M 135 125 C 135 72, 185 65, 247 65" fill="none" stroke="#ff2a85" stroke-width="2.5" marker-end="url(#fc-arrow-pink)"/>

            <!-- Straight Arrow 2: Clarity (right center 475, 65) -> Throughput (left center 515, 65) -->
            <line x1="475" y1="65" x2="507" y2="65" stroke="#2aa198" stroke-width="2.5" marker-end="url(#fc-arrow-cyan)"/>

            <!-- Curved Arch 3: Throughput (right center 735, 65) -> Value (top center 845, 125) -->
            <path d="M 735 65 C 805 65, 845 72, 845 117" fill="none" stroke="#ff2a85" stroke-width="2.5" marker-end="url(#fc-arrow-pink)"/>

            <!-- Sweeping Bottom Return Curve 4: Value (bottom center 845, 215) -> Truth (bottom center 135, 215) -->
            <path d="M 845 215 C 845 268, 135 268, 135 223" fill="none" stroke="#2aa198" stroke-width="2.5" marker-end="url(#fc-arrow-cyan)"/>

            <!-- BOX 1: Truth from Discovery -->
            <rect x="25" y="125" width="220" height="90" rx="8" fill="url(#fc-tui-box)" stroke="#ff2a85" stroke-width="2.2"/>
            <text x="45" y="168" fill="#fdf6e3" font-size="22" font-weight="800">Truth</text>
            <text x="45" y="192" fill="#93a1a1" font-size="14">from <tspan fill="#ff2a85" font-weight="800">Discovery</tspan></text>

            <!-- BOX 2: Clarity from Definition -->
            <rect x="255" y="20" width="220" height="90" rx="8" fill="url(#fc-tui-box)" stroke="#268bd2" stroke-width="2.2"/>
            <text x="275" y="63" fill="#fdf6e3" font-size="22" font-weight="800">Clarity</text>
            <text x="275" y="87" fill="#93a1a1" font-size="14">from <tspan fill="#268bd2" font-weight="800">Definition</tspan></text>

            <!-- BOX 3: Throughput from Shipping -->
            <rect x="515" y="20" width="220" height="90" rx="8" fill="url(#fc-tui-box)" stroke="#b58900" stroke-width="2.2"/>
            <text x="535" y="63" fill="#fdf6e3" font-size="22" font-weight="800">Throughput</text>
            <text x="535" y="87" fill="#93a1a1" font-size="14">from <tspan fill="#b58900" font-weight="800">Shipping</tspan></text>

            <!-- BOX 4: Value from Delivery -->
            <rect x="735" y="125" width="220" height="90" rx="8" fill="url(#fc-tui-box)" stroke="#859900" stroke-width="2.2"/>
            <text x="755" y="168" fill="#fdf6e3" font-size="22" font-weight="800">Value</text>
            <text x="755" y="192" fill="#93a1a1" font-size="14">from <tspan fill="#859900" font-weight="800">Delivery</tspan></text>
          </svg>
        </div>

        <!-- THE FOUR PILLARS: 100% VERBATIM FROM FOXTROT-CHARLIE.MD -->
        <div style="overflow-x:auto">
          <table class="tui-table">
            <thead>
              <tr>
                <th>Pillar</th>
                <th>What It Answers (Verbatim)</th>
                <th>Operating Principles (Verbatim)</th>
                <th>Citation</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  <strong>Pillar 1: Discovery (Truth Extraction)</strong><br>
                  <span style="color:var(--flamingo-hot)">Extract truth. Don't wait for it.</span>
                </td>
                <td>"What progress is the customer trying to make, and what's blocking it?"</td>
                <td>
                  Messy truth &gt; clean narratives &bull; Direct exposure &gt; filtered reports &bull; Every insight maps to progress &bull; Rapid probes: prototypes, instrumentation, small tests &bull; Compress information: shared shorthand, simple truths
                </td>
                <td><span class="cite-tag">FOXTROT-CHARLIE.md:135-183</span></td>
              </tr>
              <tr>
                <td>
                  <strong>Pillar 2: Definition (Clarity &amp; Commitments)</strong><br>
                  <span style="color:var(--sol-blue)">Say what we will do, and when.</span>
                </td>
                <td>"What are we building, for whom, what is 'done', and when will it be completed?"</td>
                <td>
                  Specs and commitments are written artifacts, not conversations &bull; ACs describe testable behavior, not interpretation &bull; Internal Roadmap = The Commitment Spine &bull; Strong Definition eliminates 70% of rework
                </td>
                <td><span class="cite-tag">FOXTROT-CHARLIE.md:187-240</span></td>
              </tr>
              <tr>
                <td>
                  <strong>Pillar 3: Shipping (Execution &amp; Learning)</strong><br>
                  <span style="color:var(--sol-yellow)">Learn fast, fix fast.</span>
                </td>
                <td>"How do we build and ship well, and learn fast?"</td>
                <td>
                  Ship to learn &bull; Fast reds: surface problems early &bull; State &gt; story — tickets, tests, dashboards are truth &bull; QA + automation daily, not a phase &bull; No heroics; shipping is a reflex
                </td>
                <td><span class="cite-tag">FOXTROT-CHARLIE.md:244-282</span></td>
              </tr>
              <tr>
                <td>
                  <strong>Pillar 4: Delivery (Value Realization)</strong><br>
                  <span style="color:var(--sol-green)">Prove value, not activity.</span>
                </td>
                <td>"Did this create value in the real world, and how do we know?"</td>
                <td>
                  Shipped &ne; delivered &bull; Value = adoption + outcomes &bull; External Roadmap = Delivery's Trust Artifact &bull; Field-facing truth must match product reality &bull; Delivery produces value signal that becomes new Discovery truth
                </td>
                <td><span class="cite-tag">FOXTROT-CHARLIE.md:286-330</span></td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- FIVE OPERATING INVARIANTS & FAILURE MODES: 100% VERBATIM FROM FOXTROT-CHARLIE.MD -->
        <div style="overflow-x:auto">
          <table class="tui-table">
            <thead>
              <tr>
                <th>#</th>
                <th>Foxtrot Charlie Operating Invariants (Verbatim)</th>
                <th>Failure Modes &amp; Self-Correction (Verbatim)</th>
                <th>Citation</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td><strong>1</strong></td>
                <td><strong>Every initiative has a single accountable owner.</strong> No shared ownership. No rotating responsibility.</td>
                <td rowspan="5" style="vertical-align:middle">
                  When execution degrades, Foxtrot Charlie assumes <strong>one of three failures</strong>:<br><br>
                  &bull; <strong>Truth is missing</strong> &rarr; return to Discovery.<br>
                  &bull; <strong>Clarity is broken</strong> &rarr; rewrite commitments.<br>
                  &bull; <strong>Throughput is stalled</strong> &rarr; reduce batch size and ship.<br><br>
                  No new process is added. No ceremonies are created. The system tightens around reality.
                </td>
                <td rowspan="5" style="vertical-align:middle">
                  <span class="cite-tag">FOXTROT-CHARLIE.md:98-120</span><br><br>
                  <span class="cite-tag">FOXTROT-CHARLIE.md:334-346</span>
                </td>
              </tr>
              <tr>
                <td><strong>2</strong></td>
                <td><strong>Reality is expressed as state, not narrative.</strong> If it cannot be pointed to, it does not exist.</td>
              </tr>
              <tr>
                <td><strong>3</strong></td>
                <td><strong>All commitments exist as written artifacts.</strong> If it is not written, it is not committed.</td>
              </tr>
              <tr>
                <td><strong>4</strong></td>
                <td><strong>Shipping happens frequently enough to surface truth.</strong> Long cycles hide error. Short cycles reveal it.</td>
              </tr>
              <tr>
                <td><strong>5</strong></td>
                <td><strong>Value is measured in adoption or outcome, not effort.</strong> Activity without impact is noise.</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- FORTHCOMING ESSAY NOTE: ABSORB AND CASCADE -->
      <div class="tui-box" style="padding:1rem 1.25rem;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:0.75rem;border-color:var(--sol-yellow)">
        <div>
          <span class="tui-kicker" style="color:var(--sol-yellow)">FORTHCOMING ARTICLE</span>
          <div style="font-size:0.95rem;font-weight:700;margin-top:0.15rem">
            "Absorb and Cascade" — Running Foxtrot Charlie at WISEcode and in Personal Initiatives
          </div>
        </div>
        <button type="button" class="tui-btn" onclick="window.switchGwrkView('foxtrot')">
          Read Foxtrot Charlie &rarr;
        </button>
      </div>

      <!-- REFERENCE ARCHITECTURE: VERBATIM HEXAGONAL-FUNCTIONAL (ADR-011, ADR-013) & AUTH BOUNDARY (ADR-014) -->
      <div class="tui-box">
        <div class="section-header">
          <span>REFERENCE ARCHITECTURE // HEXAGONAL-FUNCTIONAL &amp; FROZEN PORTS</span>
          <span class="cite-tag">[.gwrk/architecture.md &bull; ADR-011 &bull; ADR-013 &bull; ADR-014]</span>
        </div>
        <div class="section-body" style="display:flex;flex-direction:column;gap:1rem;overflow-x:auto">
          <div class="loop-svg-wrap" role="img" aria-label="Hexagonal-Functional Architecture Dependency Diagram: Adapters depend inward on Application and Ports; Application depends inward on Ports and Domain; Ports depend inward on Domain; Domain has zero external imports.">
            <svg class="loop-svg" viewBox="0 0 980 185" xmlns="http://www.w3.org/2000/svg">
              <defs>
                <marker id="hex-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto">
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="#2aa198"/>
                </marker>
              </defs>
              <!-- Layer 4: Adapters -->
              <rect x="20" y="25" width="210" height="135" rx="6" fill="#073642" stroke="#b58900" stroke-width="2"/>
              <text x="35" y="52" fill="#b58900" font-size="11" font-weight="800">LAYER 4 // ADAPTERS</text>
              <text x="35" y="74" fill="#fdf6e3" font-size="14" font-weight="800">src/adapters/</text>
              <text x="35" y="96" fill="#93a1a1" font-size="11">Implements effects:</text>
              <text x="35" y="113" fill="#93a1a1" font-size="11">cli, server, sqlite, git,</text>
              <text x="35" y="130" fill="#93a1a1" font-size="11">agents, auth, toolchain</text>
              <text x="35" y="148" fill="#2aa198" font-size="10">[ADR-011 §2.1.4]</text>

              <line x1="230" y1="92" x2="262" y2="92" stroke="#2aa198" stroke-width="2.5" marker-end="url(#hex-arrow)"/>

              <!-- Layer 3: Application -->
              <rect x="270" y="25" width="210" height="135" rx="6" fill="#073642" stroke="#268bd2" stroke-width="2"/>
              <text x="285" y="52" fill="#268bd2" font-size="11" font-weight="800">LAYER 3 // APPLICATION</text>
              <text x="285" y="74" fill="#fdf6e3" font-size="14" font-weight="800">src/application/</text>
              <text x="285" y="96" fill="#93a1a1" font-size="11">Orchestrators &amp; use-case</text>
              <text x="285" y="113" fill="#93a1a1" font-size="11">services importing only</text>
              <text x="285" y="130" fill="#93a1a1" font-size="11">from domain/ and ports/</text>
              <text x="285" y="148" fill="#2aa198" font-size="10">[ADR-011 §2.1.3]</text>

              <line x1="480" y1="92" x2="512" y2="92" stroke="#2aa198" stroke-width="2.5" marker-end="url(#hex-arrow)"/>

              <!-- Layer 2: Ports -->
              <rect x="520" y="25" width="210" height="135" rx="6" fill="#073642" stroke="#2aa198" stroke-width="2"/>
              <text x="535" y="52" fill="#2aa198" font-size="11" font-weight="800">LAYER 2 // PORTS</text>
              <text x="535" y="74" fill="#fdf6e3" font-size="14" font-weight="800">src/ports/</text>
              <text x="535" y="96" fill="#93a1a1" font-size="11">Inbound &amp; outbound port</text>
              <text x="535" y="113" fill="#93a1a1" font-size="11">interfaces importing</text>
              <text x="535" y="130" fill="#93a1a1" font-size="11">only from src/domain/</text>
              <text x="535" y="148" fill="#2aa198" font-size="10">[ADR-011 §2.1.2]</text>

              <line x1="730" y1="92" x2="762" y2="92" stroke="#2aa198" stroke-width="2.5" marker-end="url(#hex-arrow)"/>

              <!-- Layer 1: Domain -->
              <rect x="770" y="25" width="190" height="135" rx="6" fill="#073642" stroke="#ff2a85" stroke-width="2.5"/>
              <text x="785" y="52" fill="#ff2a85" font-size="11" font-weight="800">LAYER 1 // DOMAIN</text>
              <text x="785" y="74" fill="#fdf6e3" font-size="14" font-weight="800">src/domain/</text>
              <text x="785" y="96" fill="#93a1a1" font-size="11">Pure domain types,</text>
              <text x="785" y="113" fill="#93a1a1" font-size="11">parsers, and solvers.</text>
              <text x="785" y="130" fill="#fdf6e3" font-size="11" font-weight="700">Zero external effects.</text>
              <text x="785" y="148" fill="#2aa198" font-size="10">[ADR-011 §2.1.1]</text>
            </svg>
          </div>

          <table class="tui-table">
            <thead>
              <tr>
                <th>Rule</th>
                <th>Hexagonal-Functional Target Rules (Verbatim)</th>
                <th>Citation</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td><strong>2.1</strong></td>
                <td>Domain policy MUST depend inward. Ports declare boundaries. Adapters implement effects. Composition wires dependencies.</td>
                <td><span class="cite-tag">.gwrk/architecture.md:15 &bull; ADR-013 §2.1</span></td>
              </tr>
              <tr>
                <td><strong>2.2</strong></td>
                <td>Domain code MUST NOT access external state. Isolate filesystem and network effects in adapters. Pass environment and clock values as inputs.</td>
                <td><span class="cite-tag">.gwrk/architecture.md:17 &bull; ADR-013 §2.2</span></td>
              </tr>
              <tr>
                <td><strong>2.3</strong></td>
                <td>Core operations MUST return explicit results without hidden mutable state. Equal inputs produce equal outputs. Test domain laws.</td>
                <td><span class="cite-tag">.gwrk/architecture.md:18 &bull; ADR-013 §2.3</span></td>
              </tr>
              <tr>
                <td><strong>2.4</strong></td>
                <td>Functions MUST separate policy from effects. Use one domain term per concept. Identify duplicate work and explicit error paths.</td>
                <td><span class="cite-tag">.gwrk/architecture.md:19 &bull; ADR-013 §2.4</span></td>
              </tr>
              <tr>
                <td><strong>2.5</strong></td>
                <td>Implementation MUST follow observed RED tests with GREEN execution evidence. Passing checks do not erase uncovered design defects.</td>
                <td><span class="cite-tag">.gwrk/architecture.md:20 &bull; ADR-013 §2.5</span></td>
              </tr>
            </tbody>
          </table>

          <table class="tui-table">
            <thead>
              <tr>
                <th>Frozen Port Interface (Verbatim)</th>
                <th>Responsibility (Verbatim)</th>
                <th>Adapter Boundary (Verbatim)</th>
                <th>Citation</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td><code>GoogleIdentityVerifierPort</code></td>
                <td>Verify RS256 Google ID tokens via JWKS and live allowlist</td>
                <td><code>src/adapters/auth/google-id-token.ts</code></td>
                <td><span class="cite-tag">ADR-014 §2.2:34</span></td>
              </tr>
              <tr>
                <td><code>CredentialCryptoPort</code></td>
                <td>Generate 32-byte secrets and compare SHA-256 verifiers in constant time</td>
                <td><code>src/adapters/auth/credential-crypto.ts</code></td>
                <td><span class="cite-tag">ADR-014 §2.2:35</span></td>
              </tr>
              <tr>
                <td><code>AuthStorePort</code></td>
                <td>Persist API credential verifiers, session digests and audit events</td>
                <td><code>src/adapters/sqlite/auth-store.ts</code></td>
                <td><span class="cite-tag">ADR-014 §2.2:36</span></td>
              </tr>
              <tr>
                <td><code>CredentialGrantAdminPort</code></td>
                <td>Atomically create or rotate credentials with project role bindings</td>
                <td><code>src/adapters/sqlite/auth-store.ts</code></td>
                <td><span class="cite-tag">ADR-014 §2.2:37</span></td>
              </tr>
              <tr>
                <td><code>BrowserCsrfPort</code></td>
                <td>Issue and verify session-bound browser CSRF tokens</td>
                <td><code>src/adapters/auth/browser-csrf.ts</code></td>
                <td><span class="cite-tag">ADR-014 §2.2:38</span></td>
              </tr>
              <tr>
                <td><code>ProxySessionLogoutPort</code></td>
                <td>Clear proxy cookies after origin digest revocation</td>
                <td><code>src/adapters/auth/proxy-logout.ts</code></td>
                <td><span class="cite-tag">ADR-014 §2.2:39</span></td>
              </tr>
              <tr>
                <td><code>HttpClientCredentialPort</code></td>
                <td>Attach origin-bound HTTPS credentials on remote CLI probes</td>
                <td><code>src/adapters/auth/http-client-credential.ts</code></td>
                <td><span class="cite-tag">ADR-014 §2.2:40</span></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- =====================================================================
         VIEW 2: FOXTROT CHARLIE (VERBATIM PUBLIC ARTICLE)
         ===================================================================== -->
    <section class="view-panel" id="view-foxtrot" data-view-panel="foxtrot" aria-label="Foxtrot Charlie Article">
      <div class="tui-box tui-box--flamingo">
        <div class="section-header">
          <span>DOCS/PRODUCT/FOXTROT-CHARLIE.MD // VERBATIM PUBLIC ARTICLE</span>
          <button type="button" class="tui-btn tui-btn--cyan" onclick="window.switchGwrkView('guides')">Sphinx Guides &rarr;</button>
        </div>
        <div class="section-body">
          <div class="fc-article-container">
            {foxtrot_charlie_html}
          </div>
        </div>
      </div>
    </section>

    <!-- =====================================================================
         VIEW 3: PUBLIC SPHINX GUIDES
         ===================================================================== -->
    <section class="view-panel" id="view-guides" data-view-panel="guides" aria-label="Sphinx Documentation Guides">
      <div class="tui-box tui-box--cyan">
        <div class="section-header">
          <span>SPHINX DOCUMENTATION // BUILT WITH SPHINX {sphinx.__version__} &amp; MYST-PARSER</span>
          <button type="button" class="tui-btn" onclick="window.switchGwrkView('api')">OpenAPI 3.1 &rarr;</button>
        </div>
        <div class="guides-layout">
          <aside class="guides-sidebar" aria-label="Sphinx Table of Contents">
            <div class="guides-sidebar__title">toctree // guides</div>
            {"".join(guide_nav_buttons)}
          </aside>
          <div class="guides-content">
            {"".join(guide_panels)}
          </div>
        </div>
      </div>
    </section>

    <!-- =====================================================================
         VIEW 4: PUBLIC OPENAPI 3.1 SPECIFICATION
         ===================================================================== -->
    <section class="view-panel" id="view-api" data-view-panel="api" aria-label="OpenAPI 3.1 Specification">
      <div class="tui-box tui-box--flamingo">
        <div class="section-header">
          <span>OPENAPI 3.1.0 // DOCS/OPENAPI/GWRK-OPENAPI.YAML</span>
          <span class="tui-badge tui-badge--cyan">ADR-014</span>
        </div>
        <div class="oa-container">
          {"".join(api_cards)}
          <div class="oa-subhead" style="margin-top:0.5rem">COMPONENT SCHEMAS (OPENAPI 3.1)</div>
          {"".join(schemas_html)}
          <details class="oa-schema">
            <summary class="oa-schema__summary"><code>Raw OpenAPI 3.1 YAML (docs/openapi/gwrk-openapi.yaml)</code></summary>
            <pre class="oa-schema__pre"><code>{openapi_yaml_raw}</code></pre>
          </details>
        </div>
      </div>
    </section>

    <!-- =====================================================================
         VIEW 5: SIGNED-IN SESSION LANDING PAGE
         ===================================================================== -->
    <section class="view-panel" id="view-session" data-view-panel="session" aria-label="Signed-In Session">
      <div class="tui-box tui-box--cyan">
        <div class="section-header">
          <span>SIGNED-IN SESSION // GOOGLE OIDC &amp; ORIGIN-FIRST LOGOUT</span>
          <span class="tui-badge tui-badge--green" id="portal-auth-badge">SESSION</span>
        </div>
        <div class="console-grid">
          <div class="console-card">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:0.5rem">
              <strong>1. Google Session (<code>GET /api/auth/session</code>)</strong>
              <button type="button" class="tui-btn tui-btn--cyan" id="probe-session-btn">Refresh Session</button>
            </div>
            <pre class="console-pre" id="session-json-out">Checking /api/auth/session...</pre>
          </div>

          <div class="console-card">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:0.5rem">
              <strong>2. Origin-First Logout (<code>POST /api/auth/logout</code>)</strong>
              <button type="button" class="tui-btn" id="portal-logout-btn" disabled>Sign Out</button>
            </div>
            <pre class="console-pre" id="logout-json-out">Ready.</pre>
          </div>
        </div>
      </div>
    </section>

    <!-- =====================================================================
         VIEW 6: AUTHENTICATED PORTFOLIO PORTAL (LEVEL 0 & LEVEL 1)
         ===================================================================== -->
    <section class="view-panel" id="view-portfolio" data-view-panel="portfolio" aria-label="Portfolio Portal">
      <div id="portal-app-root" class="portal-app-root"></div>
    </section>
  </div>

  <!-- =======================================================================
       CLEAN GFORGE.AI STATUSLINE (Exact 3+3 WebTUI structure from gforge.ai)
       Left:  guest@gwrk | ~/home.ts | main
       Right: utf-8 | 1:1 | dark
       ======================================================================= -->
  <footer class="home-hero__statusbar" aria-label="Statusline">
    <span class="home-hero__status-left">
      <span class="home-hero__status-text" id="statusline-user">guest@gwrk</span>
      <span aria-hidden="true" class="home-hero__status-sep">|</span>
      <span class="home-hero__status-text" id="statusline-file">~/home.ts</span>
      <span aria-hidden="true" class="home-hero__status-sep">|</span>
      <span class="home-hero__status-branch">main</span>
    </span>
    <span class="home-hero__status-right">
      <span class="home-hero__status-meta">utf-8</span>
      <span aria-hidden="true" class="home-hero__status-sep">|</span>
      <span class="home-hero__status-meta">1:1</span>
      <span aria-hidden="true" class="home-hero__status-sep">|</span>
      <span class="home-hero__status-mode" id="statusline-mode" aria-live="polite">dark</span>
    </span>
  </footer>

  <script>
    (function () {{
      var csrfToken = null;
      var splashCurtain = document.getElementById("splash-curtain");
      var splashEnterBtn = document.getElementById("splash-enter-btn");
      var replaySplashBtn = document.getElementById("replay-splash-btn");
      var replaySplashIcon = document.getElementById("replay-splash-icon");
      var brandHomeLink = document.getElementById("brand-home-link");
      var viewButtons = document.querySelectorAll("[data-view-btn]");
      var viewPanels = document.querySelectorAll("[data-view-panel]");
      var guideButtons = document.querySelectorAll("[data-guide-btn]");
      var guidePanels = document.querySelectorAll("[data-guide-panel]");
      var statusFile = document.getElementById("statusline-file");
      var statusUser = document.getElementById("statusline-user");
      var statusMode = document.getElementById("statusline-mode");

      function switchView(viewName, updateHash) {{
        viewButtons.forEach(function (btn) {{
          btn.setAttribute("data-active", btn.getAttribute("data-view-btn") === viewName ? "true" : "false");
        }});
        viewPanels.forEach(function (panel) {{
          panel.setAttribute("data-active", panel.getAttribute("data-view-panel") === viewName ? "true" : "false");
        }});
        if (statusFile) {{
          var map = {{
            home: "~/home.ts",
            foxtrot: "~/docs/foxtrot-charlie.md",
            guides: "~/docs/guides.md",
            api: "~/docs/openapi.yaml",
            session: "~/api/auth/session.ts",
            portfolio: "~/portfolio"
          }};
          statusFile.textContent = map[viewName] || "~/home.ts";
        }}
        if (updateHash !== false && history.replaceState) {{
          var hasSearch = getLocationSearch().length > 0;
          history.replaceState(null, "", (hasSearch ? "/#" : "#") + viewName);
        }}
        window.scrollTo({{ top: 0, behavior: "instant" }});
      }}
      function navigateView(viewName) {{
        if (viewName === "portfolio") {{
          navigateQueryRoute({{
            kind: "portfolio",
            project: null,
            view: "portfolio",
            stage: "open",
            status: "all",
            q: "",
            initiative: null,
            phase: null,
            run: null
          }}, true);
          return;
        }}
        clearActiveQueryRoute();
        var hasSearch = getLocationSearch().length > 0;
        var nextHash = "#" + viewName;
        if (hasSearch || window.location.hash !== nextHash) {{
          history.pushState(null, "", (hasSearch ? "/" : "") + nextHash);
        }}
        switchView(viewName, false);
        if (viewName === "guides") switchGuide("index");
      }}
      window.switchGwrkView = navigateView;

      function enterFromSplash() {{
        if (!splashCurtain) return;
        splashCurtain.setAttribute("data-dismissed", "true");
        navigateView("home");
      }}

      function showSplash() {{
        if (!splashCurtain) return;
        clearActiveQueryRoute();
        splashCurtain.setAttribute("data-dismissed", "false");
        if (history.replaceState) {{
          history.replaceState(null, "", window.location.pathname);
        }}
        if (splashEnterBtn) splashEnterBtn.focus();
      }}

      if (splashCurtain) {{
        splashCurtain.addEventListener("click", enterFromSplash);
      }}
      if (splashEnterBtn) {{
        splashEnterBtn.addEventListener("click", function (ev) {{
          ev.stopPropagation();
          enterFromSplash();
        }});
      }}
      if (replaySplashBtn) {{
        replaySplashBtn.addEventListener("click", showSplash);
      }}
      if (replaySplashIcon) {{
        replaySplashIcon.addEventListener("click", showSplash);
      }}
      if (brandHomeLink) {{
        brandHomeLink.addEventListener("click", function (ev) {{
          ev.preventDefault();
          navigateView("home");
        }});
      }}

      document.addEventListener("keydown", function (ev) {{
        if (splashCurtain && splashCurtain.getAttribute("data-dismissed") !== "true") {{
          if (ev.key === "Enter" || ev.key === " ") {{
            ev.preventDefault();
            enterFromSplash();
          }}
        }}
      }});

      function switchGuide(slug) {{
        guideButtons.forEach(function (btn) {{
          btn.setAttribute("data-active", btn.getAttribute("data-guide-btn") === slug ? "true" : "false");
        }});
        guidePanels.forEach(function (panel) {{
          panel.setAttribute("data-active", panel.getAttribute("data-guide-panel") === slug ? "true" : "false");
        }});
      }}

      viewButtons.forEach(function (btn) {{
        btn.addEventListener("click", function () {{
          navigateView(btn.getAttribute("data-view-btn"));
        }});
      }});

      function navigateGuide(slug, fragment, updateHash) {{
        var panel = Array.from(guidePanels).find(function (element) {{
          return element.getAttribute("data-guide-panel") === slug;
        }});
        if (!panel) return;
        switchView("guides", false);
        switchGuide(slug);
        var hash = "#guide-" + slug + (fragment ? "/" + encodeURIComponent(fragment) : "");
        if (updateHash !== false && window.location.hash !== hash) history.pushState(null, "", hash);
        if (fragment) {{
          var anchor = Array.from(panel.querySelectorAll("[id]")).find(function (element) {{
            return element.id === fragment;
          }});
          if (anchor) anchor.scrollIntoView({{ block: "start", behavior: "instant" }});
        }}
      }}

      guideButtons.forEach(function (btn) {{
        btn.addEventListener("click", function () {{
          navigateGuide(btn.getAttribute("data-guide-btn"), "", true);
        }});
      }});

      document.addEventListener("click", function (ev) {{
        var target = ev.target.closest("[data-guide-target]");
        if (target && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey && !ev.altKey && ev.button === 0) {{
          ev.preventDefault();
          var route = target.getAttribute("href").slice(7).split("/");
          navigateGuide(route[0], decodeURIComponent(route[1] || ""), true);
        }}
      }});

      // Two-state Solarized theme toggle matching gforge.ai
      var metaScheme = document.querySelector('meta[name="color-scheme"]');
      var themeBtn = document.getElementById("theme-toggle");
      var mql = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

      function currentResolvedScheme() {{
        var content = metaScheme ? metaScheme.content : "light dark";
        if (content === "dark" || content === "light") return content;
        return mql && mql.matches ? "dark" : "light";
      }}

      function updateThemeLabels() {{
        var cur = currentResolvedScheme();
        var next = cur === "dark" ? "LIGHT" : "DARK";
        if (themeBtn) themeBtn.textContent = next;
        if (statusMode) statusMode.textContent = cur;
      }}

      if (themeBtn && metaScheme) {{
        themeBtn.addEventListener("click", function () {{
          var sys = mql && mql.matches ? "dark" : "light";
          var target = currentResolvedScheme() === "dark" ? "light" : "dark";
          if (target === sys) {{
            try {{ localStorage.removeItem("color-scheme"); }} catch (e) {{}}
            metaScheme.content = "light dark";
          }} else {{
            try {{ localStorage.setItem("color-scheme", target); }} catch (e) {{}}
            metaScheme.content = target;
          }}
          updateThemeLabels();
        }});
      }}
      if (mql && mql.addEventListener) {{
        mql.addEventListener("change", updateThemeLabels);
      }}
      updateThemeLabels();

      function routeFromHash() {{
        var hash = (window.location.hash || "").replace(/^#/, "");
        if (["home", "foxtrot", "guides", "api", "session"].indexOf(hash) !== -1) {{
          if (splashCurtain) splashCurtain.setAttribute("data-dismissed", "true");
          switchView(hash, false);
          if (hash === "guides") switchGuide("index");
        }} else if (hash === "portfolio") {{
          if (splashCurtain) splashCurtain.setAttribute("data-dismissed", "true");
          navigateQueryRoute({{
            kind: "portfolio",
            project: null,
            view: "portfolio",
            stage: "open",
            status: "all",
            q: "",
            initiative: null,
            phase: null,
            run: null
          }}, false);
        }} else if (hash.indexOf("guide-") === 0) {{
          var route = hash.slice(6).split("/");
          if (splashCurtain) splashCurtain.setAttribute("data-dismissed", "true");
          var fragment;
          try {{ fragment = decodeURIComponent(route[1] || ""); }} catch (e) {{ fragment = ""; }}
          navigateGuide(route[0], fragment, false);
        }} else if (!hash && splashCurtain) {{
          splashCurtain.setAttribute("data-dismissed", "false");
        }}
      }}

{PORTAL_APP_JS}

      var initialQueryRoute = parseQueryRoute(getLocationSearch(), false);
      var explicitHash = /^#(home$|foxtrot$|guides$|api$|session$|portfolio$|guide-)/.test(window.location.hash || "");

      function handleLocationChange() {{
        var qRoute = parseQueryRoute(getLocationSearch(), false);
        if (qRoute) {{
          if (isAuthenticated) {{
            renderQueryRoute(qRoute);
          }} else {{
            renderAuthGate(qRoute);
          }}
          return;
        }}
        clearActiveQueryRoute();
        routeFromHash();
      }}

      window.addEventListener("popstate", handleLocationChange);
      window.addEventListener("hashchange", handleLocationChange);

      if (initialQueryRoute) {{
        activeQueryRoute = initialQueryRoute;
        activatePortfolioPanel(initialQueryRoute);
        setPortalContent('<div class="tui-box"><div class="section-body">Checking session...</div></div>');
      }} else {{
        routeFromHash();
      }}

      // Check `/api/auth/session`: if authenticated (e.g. returning from Google OAuth callback to `/`),
      // dismiss splash and show signed-in session state.
      var headerSignin = document.getElementById("header-signin-link");
      var heroSignin = document.getElementById("hero-signin-link");
      var navSessionTab = document.getElementById("nav-session-tab");
      var portalLogoutBtn = document.getElementById("portal-logout-btn");
      var portalAuthBadge = document.getElementById("portal-auth-badge");
      var sessionOut = document.getElementById("session-json-out");
      var logoutOut = document.getElementById("logout-json-out");

      var logoutInFlight = false;

      function applyAuthenticatedUi(token) {{
        csrfToken = token || null;
        isAuthenticated = true;
        if (navSessionTab) navSessionTab.style.display = "inline-flex";
        if (navPortfolioTab) navPortfolioTab.style.display = "inline-flex";
        if (portalAuthBadge) portalAuthBadge.textContent = "AUTHENTICATED";
        if (portalLogoutBtn) portalLogoutBtn.disabled = false;
        if (statusUser) statusUser.textContent = "operator@gwrk";
        if (headerSignin) {{
          headerSignin.textContent = "Session";
          headerSignin.setAttribute("href", "#session");
          headerSignin.onclick = function (e) {{
            e.preventDefault();
            clearActiveQueryRoute();
            switchView("session", true);
          }};
        }}
        if (heroSignin) {{
          heroSignin.textContent = "Open Session";
          heroSignin.setAttribute("href", "#session");
          heroSignin.onclick = function (e) {{
            e.preventDefault();
            clearActiveQueryRoute();
            switchView("session", true);
          }};
        }}
      }}

      function clearAuthenticatedUi(switchToHome) {{
        csrfToken = null;
        isAuthenticated = false;
        if (navSessionTab) navSessionTab.style.display = "none";
        if (navPortfolioTab) navPortfolioTab.style.display = "none";
        if (portalAuthBadge) portalAuthBadge.textContent = "UNAUTHENTICATED";
        if (portalLogoutBtn) portalLogoutBtn.disabled = true;
        if (statusUser) statusUser.textContent = "guest@gwrk";
        if (headerSignin) {{
          headerSignin.textContent = "Sign in with Google";
          headerSignin.setAttribute("href", "/oauth2/start");
          headerSignin.onclick = null;
        }}
        if (heroSignin) {{
          heroSignin.textContent = "Sign in with Google";
          heroSignin.setAttribute("href", "/oauth2/start");
          heroSignin.onclick = null;
        }}
        if (switchToHome) {{
          clearActiveQueryRoute();
          safeRemoveSessionStorage(POST_AUTH_STORAGE_KEY);
          switchView("home", true);
        }}
      }}

      function readResponseBody(res) {{
        if (typeof res.text === "function") {{
          return res.text().then(function (raw) {{
            var data = null;
            if (raw) {{
              try {{
                data = JSON.parse(raw);
              }} catch (e) {{
                data = null;
              }}
            }}
            return {{ status: res.status, data: data, raw: raw }};
          }});
        }}
        return res.json().then(function (data) {{
          return {{ status: res.status, data: data, raw: JSON.stringify(data) }};
        }}).catch(function () {{
          return {{ status: res.status, data: null, raw: "" }};
        }});
      }}

      function formatResultBody(result) {{
        if (result.data !== null) {{
          return JSON.stringify(result.data, null, 2);
        }}
        return result.raw || "(empty response)";
      }}

      function checkSession(autoEnterIfLoggedIn) {{
        fetch("/api/auth/session", {{
          method: "GET",
          credentials: "same-origin",
          headers: {{ "Accept": "application/json" }}
        }}).then(readResponseBody).then(function (result) {{
          if (sessionOut) {{
            sessionOut.textContent = "HTTP " + result.status + "\\n" + formatResultBody(result);
          }}
          if (result.status === 200 && result.data && result.data.ok) {{
            applyAuthenticatedUi(result.data.csrfToken);
            if (activeQueryRoute) {{
              renderQueryRoute(activeQueryRoute);
              return;
            }}
            if (autoEnterIfLoggedIn && !explicitHash) {{
              var savedQuery = safeReadSessionStorage(POST_AUTH_STORAGE_KEY);
              if (savedQuery !== null) {{
                safeRemoveSessionStorage(POST_AUTH_STORAGE_KEY);
                var restoredRoute = parseQueryRoute(savedQuery, true);
                if (restoredRoute) {{
                  if (splashCurtain) splashCurtain.setAttribute("data-dismissed", "true");
                  var canonicalUrl = "/" + serializeQueryRoute(restoredRoute);
                  try {{
                    if (history && history.replaceState) {{
                      history.replaceState(null, "", canonicalUrl);
                    }}
                  }} catch (e) {{}}
                  renderQueryRoute(restoredRoute);
                  return;
                }}
              }}
              if (splashCurtain) splashCurtain.setAttribute("data-dismissed", "true");
              switchView("guides", true);
            }}
          }} else if (activeQueryRoute) {{
            if (portalAuthBadge) portalAuthBadge.textContent = "UNAUTHENTICATED";
            renderAuthGate(activeQueryRoute);
          }} else if (!autoEnterIfLoggedIn && (result.status === 401 || result.status === 403)) {{
            clearAuthenticatedUi(false);
          }} else if (autoEnterIfLoggedIn) {{
            if (portalAuthBadge) portalAuthBadge.textContent = "UNAUTHENTICATED";
          }}
        }}).catch(function (err) {{
          if (activeQueryRoute) {{
            renderRecoverableError(activeQueryRoute, 0, err && err.message ? err.message : "Could not check session");
          }}
        }});
      }}

      function performLogout() {{
        if (!csrfToken || logoutInFlight) return;
        logoutInFlight = true;
        if (portalLogoutBtn) portalLogoutBtn.disabled = true;
        if (logoutOut) logoutOut.textContent = "Signing out...";
        fetch("/api/auth/logout", {{
          method: "POST",
          credentials: "same-origin",
          headers: {{
            "X-Gwrk-Csrf-Token": csrfToken
          }}
        }}).then(readResponseBody).then(function (result) {{
          var bodyText = formatResultBody(result);
          if (result.status === 200 && result.data && result.data.ok === true && result.data.proxyCleared !== false) {{
            if (logoutOut) {{
              logoutOut.textContent = "HTTP " + result.status + "\\n" + bodyText;
            }}
            clearAuthenticatedUi(true);
            return;
          }}
          if (result.status === 401) {{
            return fetch("/api/auth/session", {{
              method: "GET",
              credentials: "same-origin",
              headers: {{ "Accept": "application/json" }}
            }}).then(readResponseBody).then(function (sess) {{
              if (sessionOut) {{
                sessionOut.textContent = "HTTP " + sess.status + "\\n" + formatResultBody(sess);
              }}
              if (sess.status === 401) {{
                if (logoutOut) {{
                  logoutOut.textContent = "HTTP " + result.status + " (session confirmed inactive)\\n" + bodyText;
                }}
                clearAuthenticatedUi(true);
              }} else if (sess.status === 200 && sess.data && sess.data.ok) {{
                applyAuthenticatedUi(sess.data.csrfToken || csrfToken);
                if (logoutOut) {{
                  logoutOut.textContent = "Logout failed (HTTP " + result.status + "). Session remains active; please retry.\\n" + bodyText;
                }}
              }} else {{
                if (portalLogoutBtn) portalLogoutBtn.disabled = false;
                if (logoutOut) {{
                  logoutOut.textContent = "Logout failed (HTTP " + result.status + "). Session check returned HTTP " + sess.status + "; please retry.\\n" + bodyText;
                }}
              }}
            }}).catch(function (err) {{
              if (portalLogoutBtn) portalLogoutBtn.disabled = false;
              if (logoutOut) {{
                logoutOut.textContent = "Logout failed (HTTP " + result.status + "). Could not verify session (" + (err && err.message ? err.message : "network error") + "); please retry.";
              }}
            }});
          }}
          if (portalLogoutBtn) portalLogoutBtn.disabled = false;
          if (logoutOut) {{
            logoutOut.textContent = "Logout failed (HTTP " + result.status + "). Session remains active; please retry.\\n" + bodyText;
          }}
        }}).catch(function (err) {{
          if (portalLogoutBtn) portalLogoutBtn.disabled = false;
          if (logoutOut) {{
            logoutOut.textContent = "Logout failed (" + (err && err.message ? err.message : "network error") + "). Session remains active; please retry.";
          }}
        }}).then(function () {{
          logoutInFlight = false;
        }});
      }}

      var probeBtn = document.getElementById("probe-session-btn");
      if (probeBtn) {{
        probeBtn.addEventListener("click", function () {{
          checkSession(false);
        }});
      }}
      if (portalLogoutBtn) {{
        portalLogoutBtn.addEventListener("click", performLogout);
      }}

      checkSession(true);
    }})();
  </script>
</body>
</html>"""

    secret_match = re.search(
        r"CANARY|gwrk_ak_v1_|\bgwrk_v\d+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{8,}\b",
        html_doc,
    )
    if secret_match:
        raise RuntimeError(f"Secret, legacy prefix, or canary token remained in HTML: {secret_match.group(0)}")
    bad_html_link = re.search(r'href="(?!https?://)[^"]*\.html(?:[#?][^"]*)?"', html_doc)
    if bad_html_link:
        raise RuntimeError(f"Unserved relative .html href remained in portal HTML: {bad_html_link.group(0)}")
    external_cdn = re.search(
        r'<script[^>]+src=["\']https?://|<link[^>]+href=["\']https?://|@import\s+url\(["\']?https?://',
        html_doc,
        re.IGNORECASE,
    )
    if external_cdn:
        raise RuntimeError(f"External CDN asset not allowed in air-gapped portal HTML: {external_cdn.group(0)}")
    for required_token in [
        'href="/oauth2/start"',
        'href="https://github.com/gforge-esc/gwrk"',
        'href="https://github.com/gforge-esc/gwrk/releases"',
        'href="https://github.com/gforge-esc/gwrk-plugins"',
        'href="https://github.com/gforge-esc/gwrk/blob/main/SUPPORT.md"',
        'data-guide-target="getting-started"',
        'data-guide-target="agent-guide"',
        "projectId",
    ]:
        if required_token not in html_doc:
            raise RuntimeError(f"Missing required token in portal HTML: {required_token}")

    validate_portal_links(html_doc)
    STATIC_PREVIEW_OUT.write_text(html_doc, encoding="utf-8")

    ts_content = (
        "/* This Source Code Form is subject to the terms of the Mozilla Public\n"
        " * License, v. 2.0. If a copy of the MPL was not distributed with this\n"
        " * file, You can obtain one at https://mozilla.org/MPL/2.0/. */\n\n"
        f"export const LOGIN_ENTRY =\n  {json.dumps(html_doc)};\n"
    )
    PORTAL_TS_OUT.write_text(ts_content, encoding="utf-8")
    print(f"Generated {PORTAL_TS_OUT} ({len(html_doc)} bytes HTML)")


if __name__ == "__main__":
    main()
