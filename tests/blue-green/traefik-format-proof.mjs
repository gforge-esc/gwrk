/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const deploymentRoot = path.resolve(process.argv[2] ?? repository);
const deploymentDirectory = path.join(deploymentRoot, "deploy/blue-green");
const gatewayBasename = execFileSync(
  "python3",
  [
    "-B",
    "-c",
    `
import importlib.util, pathlib, sys
location = pathlib.Path(sys.argv[1]) / 'bootstrap-host.py'
spec = importlib.util.spec_from_file_location('proof_bootstrap', location)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
print(pathlib.Path(module.CONFIG['gatewayFile']).name)
`,
    deploymentDirectory,
  ],
  { encoding: "utf8", timeout: 10000 },
).trim();
assert.ok(
  gatewayBasename && path.basename(gatewayBasename) === gatewayBasename,
);
const traefikImage =
  "traefik:v3.7.18@sha256:9c437ac4f09ce6f4980a8544902d3475fdf70a1a7c578729581d2535dfa7d635";
const nodeImage =
  "node:22-bookworm@sha256:7702d8aa4d5910871692af4480eb3ba86f23047a6417a44d857d06c95d060d3f";
const proofId = `gwrk-traefik-format-${randomUUID()}`;
const network = `${proofId}-net`;
const proxy = `${proofId}-proxy`;
const stubs = `${proofId}-stubs`;
const directory = await fs.mkdtemp(
  path.join(os.tmpdir(), "gwrk-traefik-format-"),
);
const containers = [];
let networkCreated = false;
let cleaned = false;
const docker = (args, timeout = 30000) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const config = {
  http: {
    routers: {
      root: {
        entryPoints: ["web"],
        rule: "Path(`/`)",
        service: "origin",
        middlewares: ["security"],
      },
      app: {
        entryPoints: ["web"],
        rule: "PathPrefix(`/api`)",
        service: "origin",
        middlewares: ["login-forward-auth", "authentication", "security"],
      },
    },
    middlewares: {
      "login-forward-auth": {
        forwardAuth: {
          address: "http://127.0.0.1:18790/",
          authResponseHeaders: [
            "X-Proof-Admission-Verified",
            "X-Proof-Admission-Slot",
          ],
        },
      },
      authentication: {
        forwardAuth: {
          address: "http://127.0.0.1:8083/auth",
          authResponseHeaders: ["X-Proof-Auth-Verified"],
        },
      },
      security: {
        headers: { customResponseHeaders: { "X-Proof-Security": "preserved" } },
      },
    },
    services: {
      origin: {
        loadBalancer: { servers: [{ url: "http://127.0.0.1:18790" }] },
      },
    },
  },
};
const initialBody = `${JSON.stringify(config)}\n`;
await fs.writeFile(path.join(directory, "dynamic.json"), initialBody);
const allowed = { "x-proof-admission": "allow", "x-proof-auth": "allow" };
async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  const errors = [];
  for (const container of containers.reverse()) {
    try {
      docker(["rm", "--force", container], 15000);
    } catch (error) {
      if (!error.stderr?.includes("No such container")) errors.push(error);
    }
  }
  if (networkCreated) {
    try {
      docker(["network", "rm", network], 15000);
    } catch (error) {
      if (!error.stderr?.includes("not found")) errors.push(error);
    }
  }
  await fs.rm(directory, { recursive: true, force: true });
  if (errors.length)
    throw new AggregateError(errors, "Owned proof resource cleanup failed");
}
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  process.once(signal, () => {
    void cleanup().finally(() => process.exit(code));
  });
}
async function waitFor(check, description, deadlineMs = 15000) {
  const deadline = Date.now() + deadlineMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${description} timed out: ${JSON.stringify(last)}`);
}
try {
  for (const image of [traefikImage, nodeImage]) {
    try {
      docker(["image", "inspect", image]);
    } catch {
      docker(["pull", image], 180000);
    }
  }
  docker(["network", "create", "--label", `gwrk.proof=${proofId}`, network]);
  networkCreated = true;
  containers.push(stubs);
  docker([
    "run",
    "--detach",
    "--name",
    stubs,
    "--label",
    `gwrk.proof=${proofId}`,
    "--network",
    network,
    "--network-alias",
    "proof-stubs",
    "--publish",
    "127.0.0.1::8000",
    "--mount",
    `type=bind,source=${fileURLToPath(new URL("./traefik-format-stubs.mjs", import.meta.url))},target=/proof.mjs,readonly`,
    nodeImage,
    "node",
    "/proof.mjs",
  ]);
  containers.push(proxy);
  docker([
    "run",
    "--detach",
    "--name",
    proxy,
    "--label",
    `gwrk.proof=${proofId}`,
    "--network",
    `container:${stubs}`,
    "--mount",
    `type=bind,source=${directory},target=/etc/traefik/dynamic,readonly`,
    traefikImage,
    "--entrypoints.web.address=:8000",
    "--providers.file.directory=/etc/traefik/dynamic",
    "--providers.file.watch=true",
    "--providers.providersthrottleduration=100ms",
    "--ping=true",
    "--ping.entrypoint=web",
    "--log.level=DEBUG",
    "--global.checknewversion=false",
    "--global.sendanonymoususage=false",
  ]);
  const binding = docker(["port", stubs, "8000/tcp"]);
  assert.match(binding, /^127\.0\.0\.1:\d+$/);
  const base = `http://${binding}`;
  const request = (url, headers = {}) =>
    fetch(`${base}${url}`, { headers, signal: AbortSignal.timeout(1500) });
  await waitFor(
    async () => (await request("/ping")).status === 200,
    "Traefik startup",
  );
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const jsonResponse = await request("/api/proof", allowed);
  assert.equal(
    jsonResponse.status,
    404,
    "Pinned Traefik should ignore the .json file; a configured route returns 200",
  );
  console.log(
    JSON.stringify({
      phase: "RED",
      format: ".json",
      status: jsonResponse.status,
      expectedConfiguredStatus: 200,
    }),
  );

  await fs.rename(
    path.join(directory, "dynamic.json"),
    path.join(directory, "dynamic.yaml"),
  );
  assert.equal(
    await fs.readFile(path.join(directory, "dynamic.yaml"), "utf8"),
    initialBody,
  );
  async function verifySlot(slot) {
    await waitFor(async () => {
      const response = await request("/api/proof", allowed);
      return response.status === 200 && (await response.json()).slot === slot;
    }, `${slot} file-provider route`);
    const rootResponse = await request("/");
    assert.equal(rootResponse.status, 200);
    assert.equal(rootResponse.headers.get("x-gwrk-deploy-slot"), slot);
    assert.equal((await rootResponse.json()).slot, slot);
    const anonymous = await request("/api/proof");
    assert.equal(anonymous.status, 403);
    assert.equal(await anonymous.text(), "admission denied");
    const unauthenticated = await request("/api/proof", {
      "x-proof-admission": "allow",
    });
    assert.equal(unauthenticated.status, 401);
    assert.equal(await unauthenticated.text(), "authentication denied");
    const authenticated = await request("/api/proof", allowed);
    assert.equal(authenticated.status, 200);
    assert.equal(authenticated.headers.get("x-gwrk-deploy-slot"), slot);
    assert.equal(authenticated.headers.get("x-proof-security"), "preserved");
    assert.deepEqual(await authenticated.json(), {
      slot,
      admission: "yes",
      admissionSlot: slot,
      authentication: "yes",
    });
  }
  await verifySlot("blue");
  console.log(
    JSON.stringify({
      phase: "GREEN",
      format: ".yaml",
      bodyUnchanged: true,
      slot: "blue",
      admissionStatus: 403,
      authStatus: 401,
      authorizedStatus: 200,
    }),
  );
  const configuredFile = path.join(directory, gatewayBasename);
  if (gatewayBasename !== "dynamic.yaml")
    await fs.rename(path.join(directory, "dynamic.yaml"), configuredFile);
  const beforeSwitch = JSON.parse(await fs.readFile(configuredFile, "utf8"));
  execFileSync(
    "python3",
    [
      "-B",
      "-c",
      `
import pathlib, sys
sys.path.insert(0, sys.argv[1])
from host import Host
instance = Host.__new__(Host)
instance.gateway = pathlib.Path(sys.argv[2])
instance.switch('green')
`,
      deploymentDirectory,
      configuredFile,
    ],
    { encoding: "utf8", timeout: 10000 },
  );
  const afterSwitch = JSON.parse(await fs.readFile(configuredFile, "utf8"));
  const expected = structuredClone(beforeSwitch);
  expected.http.services.origin.loadBalancer.servers = [
    { url: "http://127.0.0.1:18791" },
  ];
  expected.http.middlewares["login-forward-auth"].forwardAuth.address =
    "http://127.0.0.1:18791/";
  assert.deepEqual(afterSwitch, expected);
  console.log(
    JSON.stringify({
      phase: "production-switch",
      gatewayBasename,
      actualHostSwitch: true,
    }),
  );
  await verifySlot("green");
  console.log(
    JSON.stringify({
      phase: "GREEN",
      atomicDirectoryWatch: true,
      actualHostSwitch: true,
      gatewayBasename,
      slot: "green",
      admissionStatus: 403,
      authStatus: 401,
      authorizedStatus: 200,
      traefikImage,
    }),
  );
} catch (error) {
  for (const container of containers) {
    try {
      console.error(docker(["logs", container]));
    } catch {}
  }
  throw error;
} finally {
  await cleanup();
}
