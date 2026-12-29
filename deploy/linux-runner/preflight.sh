#!/usr/bin/env bash
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/credentials.sh"

[[ "$(uname -s)" == Linux && "$(id -u)" != 0 && "$(id -un)" == gwrk && "$(id -gn)" == gwrk ]] ||
  fail "Run preflight as the dedicated Linux gwrk user and group."
[[ -w "${GWRK_HOME:?Set GWRK_HOME.}" && -w "${GWRK_RUNTIME_DIR:?Set GWRK_RUNTIME_DIR.}" ]] ||
  fail "The gwrk user needs write access to the state and runtime directories."
[[ -n "${GWRK_RELEASE_ROOT:-}" && -n "${GWRK_SECRETS_DIR:-}" && -n "${GWRK_PILOT_REPO:-}" ]] ||
  fail "Set the release, secrets and pilot repository paths."
[[ "${GWRK_PILOT_REPO_URL:-}" =~ ^https://github\.com/[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$ ]] ||
  fail "Set a credential-free HTTPS GitHub repository URL."
[[ "${GWRK_APPROVED_AGENT:-}" =~ ^[a-z][a-z0-9-]*$ ]] ||
  fail "Set the approved agent plugin ID."
probe=${GWRK_AGENT_PROBE:?Set GWRK_AGENT_PROBE.}
[[ "$probe" == /* && -f "$probe" && ! -L "$probe" && -x "$probe" &&
   "$(stat -c '%u' -- "$probe")" == 0 ]] || fail "Install a root-owned headless agent probe."
probe_mode=$(stat -c '%a' -- "$probe")
(( (8#$probe_mode & 8#022) == 0 )) || fail "The headless agent probe must be read-only to the service user."

[[ -z "${TELEGRAM_BOT_TOKEN+x}${TELEGRAM_CHAT_ID+x}" ]] ||
  fail "Remove Telegram variables from the hosted service."
[[ -n "${GWRK_AUTH_MODE:-}" ]] || fail "Set GWRK_AUTH_MODE."
[[ "${GWRK_AUTH_MODE}" == "hosted" ]] || fail "GWRK_AUTH_MODE must be hosted."
[[ -n "${GWRK_AUTH_PUBLIC_ORIGIN:-}" ]] || fail "Set GWRK_AUTH_PUBLIC_ORIGIN."
[[ -n "${GWRK_AUTH_GOOGLE_CLIENT_ID:-}" ]] || fail "Set GWRK_AUTH_GOOGLE_CLIENT_ID."
[[ -n "${GWRK_AUTH_GOOGLE_ALLOWLIST_FILE:-}" ]] || fail "Set GWRK_AUTH_GOOGLE_ALLOWLIST_FILE."
[[ -n "${GWRK_AUTH_CSRF_HMAC_FILE:-}" ]] || fail "Set GWRK_AUTH_CSRF_HMAC_FILE."
[[ "${GWRK_LISTEN_HOST:-}" == "127.0.0.1" ]] || fail "Hosted runner requires loopback bind GWRK_LISTEN_HOST=127.0.0.1."

for command in node git gh flock timeout; do
  command -v "$command" >/dev/null || fail "Install $command before starting the runner."
done
validate_origin_auth_files
load_runner_credentials

timeout --kill-after=2s 20s node --input-type=module - <<'NODE'
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

const env = process.env;
try {
  if (Number(process.versions.node.split(".")[0]) < 22) throw new Error("Node.js 22 or newer is required.");
  const releaseRoot = realpathSync(env.GWRK_RELEASE_ROOT);
  const active = realpathSync(env.GWRK_RELEASE_PATH || join(releaseRoot, "current"));
  const stateRoot = realpathSync(env.GWRK_HOME);
  const runtimeRoot = realpathSync(env.GWRK_RUNTIME_DIR);
  const secretsRoot = realpathSync(env.GWRK_SECRETS_DIR);
  const repo = realpathSync(env.GWRK_PILOT_REPO);
  const isInside = (root, path) => {
    const rel = relative(root, path);
    return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith("../");
  };
  if (!isInside(join(releaseRoot, "releases"), active) || !isInside(join(stateRoot, "repos"), repo)) {
    throw new Error("Keep the active release and pilot checkout under their configured roots.");
  }
  if ((env.GWRK_DIR && realpathSync(env.GWRK_DIR) !== stateRoot) ||
      (env.GWRK_DB_PATH && env.GWRK_DB_PATH !== join(stateRoot, "gwrk.db"))) {
    throw new Error("Keep the execution ledger in the configured state directory.");
  }
  const fromRelease = (relPath) => {
    const fullPath = join(active, "dist", relPath);
    if (!existsSync(fullPath)) throw new Error(`Missing release module: ${relPath}`);
    return pathToFileURL(fullPath).href;
  };
  const { resolveHostedAuthConfig } = await import(fromRelease("domain/hosted-auth-config.js"));
  const { validateRunnerLayout } = await import(fromRelease("domain/release-packaging.js"));
  const { AgentBackendRegistry } = await import(fromRelease("plugins/agent-registry.js"));
  const { PluginLoader } = await import(fromRelease("plugins/loader.js"));
  const { loadConfig } = await import(fromRelease("utils/config.js"));
  for (const overlayPath of [join(repo, ".gwrkrc.local.json"), join(stateRoot, "config.json")]) {
    if (existsSync(overlayPath)) {
      try {
        JSON.parse(readFileSync(overlayPath, "utf8"));
      } catch {
        throw new Error("Configuration error: invalid JSON in configuration overlay.");
      }
    }
  }
  let config;
  try {
    config = loadConfig(repo);
  } catch {
    throw new Error("Configuration error: invalid project configuration.");
  }
  if (env.GWRK_DEPLOY_SLOT === "blue" || env.GWRK_DEPLOY_SLOT === "green") {
    const port = Number(env.GWRK_LISTEN_PORT);
    if (port !== (env.GWRK_DEPLOY_SLOT === "blue" ? 18790 : 18791)) {
      throw new Error("Deployment slot and loopback port do not match.");
    }
    config.server.port = port;
  }
  const hostedAuth = resolveHostedAuthConfig({
    environment: env,
    auth: config.server.auth,
  });
  if (!hostedAuth.ok) {
    throw new Error(`Hosted auth configuration denied (${hostedAuth.error.code}: ${hostedAuth.error.field}).`);
  }
  if (hostedAuth.value.mode !== "hosted") {
    throw new Error("Hosted auth configuration denied (AUTH_CONFIG_INVALID: mode).");
  }
  const names = ["agent-credential"];
  if (existsSync(join(secretsRoot, "github-orgs"))) {
    names.push("github-orgs");
  } else {
    names.push("pilot-git-credential");
  }
  if (existsSync(join(secretsRoot, "github-webhook-secret"))) {
    names.push("github-webhook-secret");
  }
  if (env.GWRK_SLACK_ENABLED === "1") names.push("slack-bot-token", "slack-app-token");
  const layout = validateRunnerLayout({
    releaseRoot, stateRoot, runtimeRoot, secretsRoot,
    listenHost: config.server.host,
    listenPort: config.server.port,
    telegramEnabled: Boolean(env.TELEGRAM_BOT_TOKEN || env.TELEGRAM_CHAT_ID),
    credentialPaths: [
      ...names.map(name => realpathSync(join(secretsRoot, name))),
      hostedAuth.value.googleAllowlistFile,
      hostedAuth.value.csrfHmacKeyFile,
    ],
  }, ["/root", "/home", "/Users"]);
  if (!layout.ok) throw new Error(layout.errors.join("\n"));
  if (config.server.host !== env.GWRK_LISTEN_HOST || config.server.port !== Number(env.GWRK_LISTEN_PORT)) {
    throw new Error("Match the private bind in the project config and runner environment.");
  }
  const approved = env.GWRK_APPROVED_AGENT;
  const registry = config.agents.registry ?? {};
  const candidates = [config.agents.define, config.agents.implement, ...Object.keys(registry), ...(config.agents.fallbackOrder ?? [])];
  if (candidates.some(candidate => candidate !== approved) ||
      config.agents.fallbackOrder?.length !== 1 || registry[approved]?.type !== "local-cli" || registry[approved]?.maxConcurrent !== 1 ||
      config.parallelism.local.maxClones !== 1) {
    throw new Error("Configure one approved local agent backend and one worker.");
  }
  const backend = await new AgentBackendRegistry(new PluginLoader()).getAgentBackend(approved);
  if (!(await backend.isAvailable())) throw new Error(`Approved agent backend '${approved}' is unavailable. Install its worker executable before starting the runner.`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
NODE

cd -- "$GWRK_PILOT_REPO"
origin=$(git config --get remote.origin.url) || fail "Set the pilot checkout origin."
[[ "$origin" == "$GWRK_PILOT_REPO_URL" ]] || fail "Pilot checkout origin does not match the approved repository."
slug=${GWRK_PILOT_REPO_URL#https://github.com/}
slug=${slug%.git}
pilot_owner=${slug%%/*}
pilot_owner=${pilot_owner,,}
if [[ -d "$GWRK_SECRETS_DIR/github-orgs" && ! -L "$GWRK_SECRETS_DIR/github-orgs" ]]; then
  pilot_gh_token=$(read_org_credential "$pilot_owner") || fail "Missing org credential for $pilot_owner."
else
  pilot_gh_token="${GH_TOKEN:-}"
fi
GH_TOKEN="$pilot_gh_token" timeout --kill-after=2s 20s git ls-remote --exit-code "$GWRK_PILOT_REPO_URL" HEAD >/dev/null 2>&1 ||
  fail "Could not read HEAD from the pilot Git repository."
GH_TOKEN="$pilot_gh_token" timeout --kill-after=2s 20s gh api --hostname github.com --method GET --silent "repos/$slug/commits?per_page=1" >/dev/null 2>&1 ||
  fail "Pilot Git authentication failed. Refresh the scoped credential."
unset pilot_gh_token
timeout --kill-after=2s 30s "$probe" "$GWRK_APPROVED_AGENT" >/dev/null 2>&1 ||
  fail "The approved agent failed its bounded headless credential probe."
printf 'Linux runner preflight passed.\n'
