/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  readReleaseInventory,
  sha256,
} from "../dist/adapters/release/inventory.js";
import {
  bootstrapWorkstationRelease,
  installWorkstationRelease,
} from "../dist/adapters/release/workstation-update.js";
import {
  buildWorkstationInstaller,
  packRelease,
} from "../scripts/release/build-linux-release.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "gwrk-workstation-proof-"));
try {
  const installer = join(root, "install-workstation.mjs");
  buildWorkstationInstaller(repo, installer);
  assert.match(
    execFileSync(process.execPath, [installer, "--help"], {
      cwd: root,
      encoding: "utf8",
    }),
    /native binding/,
  );

  const { version } = JSON.parse(
    await readFile(join(repo, "package.json"), "utf8"),
  );
  const tag = `cli-v${version}`;
  const archiveName = `gwrk-${tag}.tgz`;
  const archive = join(root, archiveName);
  await packRelease(repo, archive, root);
  const digest = await sha256(archive);
  const commitSha = "a".repeat(40);
  const manifest = {
    version,
    commitSha,
    builtAt: new Date().toISOString(),
    nodeVersion: "22.18.0",
    nodeAbi: "127",
    platform: "linux",
    arch: "x64",
    tarballSha256: digest,
    ...(await readReleaseInventory(repo)),
  };
  const archiveBytes = await readFile(archive);
  const home = join(root, "home");
  const release = { version, tag, archiveName };
  const download = async (url) => {
    if (url.endsWith(archiveName)) return archiveBytes;
    if (url.endsWith(".sha256"))
      return Buffer.from(`${digest}  ${archiveName}\n`);
    if (url.endsWith("release-manifest.json"))
      return Buffer.from(JSON.stringify(manifest));
    if (url.endsWith(`/commits/${tag}`))
      return Buffer.from(JSON.stringify({ sha: commitSha }));
    throw new Error(`Unexpected release request: ${url}`);
  };
  await bootstrapWorkstationRelease(release, {
    home,
    searchPath: "",
    download,
  });

  const project = join(root, "project");
  const feature = join(project, "specs/001-native-smoke");
  await mkdir(feature, { recursive: true });
  await mkdir(join(project, "src"));
  await writeFile(
    join(project, ".gwrkrc.json"),
    JSON.stringify({
      project: { name: "native-smoke" },
      agents: { define: "codex", implement: "codex" },
    }),
  );
  await writeFile(
    join(feature, "spec.md"),
    "# Native smoke test\n\nVerify the installed CLI.\n",
  );
  await writeFile(
    join(feature, "plan.md"),
    [
      "# Implementation Plan",
      "",
      "### Phase 1: Implement smoke test",
      "",
      "**Files (1):**",
      "- `src/smoke.js` — **create** — smoke implementation",
      "",
      "#### Done When",
      "```bash",
      "node --check src/smoke.js",
      "```",
      "",
    ].join("\n"),
  );
  await writeFile(
    join(project, "src/001-native-smoke.test.js"),
    'throw new Error("RED fixture");\n',
  );
  const env = {
    ...process.env,
    GWRK_HOME: home,
    GWRK_NO_UPDATE_CHECK: "1",
    GIT_AUTHOR_NAME: "GWRK Smoke Test",
    GIT_AUTHOR_EMAIL: "smoke@example.invalid",
    GIT_COMMITTER_NAME: "GWRK Smoke Test",
    GIT_COMMITTER_EMAIL: "smoke@example.invalid",
  };
  for (const [key] of Object.entries(env)) {
    if (
      key === "GIT_CONFIG_COUNT" ||
      /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key) ||
      [
        "GWRK_DIR",
        "GWRK_DB_PATH",
        "GWRK_RUNTIME_DIR",
        "GWRK_DEPLOY_SLOT",
      ].includes(key)
    )
      delete env[key];
  }
  const git = (args) =>
    execFileSync("git", args, { cwd: project, env, stdio: "pipe" });
  git(["init", "-q"]);
  git(["add", "."]);
  git(["commit", "-qm", "fixture"]);
  const launcher = join(home, "bin/gwrk");
  const cli = (args) =>
    execFileSync(launcher, args, {
      cwd: project,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  assert.equal(cli(["--version"]).trim(), version);
  assert.match(cli(["plan", "init"]), /Added: 1/);
  const status = JSON.parse(cli(["plan", "status", "--json"]));
  assert.equal(status.features[0].id, "001-native-smoke");
  assert.match(
    cli(["define", "tasks", "001", "--no-llm"]),
    /Generated 1 phase\(s\), 1 task\(s\)/,
  );
  assert.match(
    cli(["plan", "set", "001-native-smoke/phase-01", "--sp", "2"]),
    /Updated phase/,
  );
  assert.equal(
    JSON.parse(cli(["plan", "status", "--json"])).features[0].phases[0]
      .sp_estimate,
    2,
  );
  const installed = join(home, "releases", version);
  const binding = join(
    installed,
    "node_modules/better-sqlite3/build/Release/better_sqlite3.node",
  );
  await rename(binding, join(root, "removed-binding.node"));
  assert.throws(
    () => cli(["plan", "status", "--json"]),
    (error) =>
      error.status === 1 &&
      String(error.stderr).includes("gwrk update --repair"),
  );
  await installWorkstationRelease(version, release, {
    home,
    cli: join(installed, "dist/cli.js"),
    searchPath: join(home, "bin"),
    repair: true,
    download,
  });
  assert.equal(
    JSON.parse(cli(["plan", "status", "--json"])).features[0].phases[0]
      .sp_estimate,
    2,
  );
  console.log(
    `Verified cold workstation install, SQLite, plan init/status/set, define tasks and native binding repair on ${process.version} ${process.platform}/${process.arch}.`,
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
