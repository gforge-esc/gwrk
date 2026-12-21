/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  type LatestRelease,
  newerRelease,
  parseLatestRelease,
} from "../../domain/cli-update.js";
import {
  type ReleaseManifest,
  validateReleaseManifest,
} from "../../domain/release-packaging.js";
import { gwrkHome } from "../config/paths.js";
import { readReleaseInventory, sha256 } from "./inventory.js";

const REPO = "gforge-esc/gwrk";
const API = `https://api.github.com/repos/${REPO}`;
const DOWNLOAD = `https://github.com/${REPO}/releases/download`;
const METADATA_LIMIT = 256 * 1024;
const ARCHIVE_LIMIT = 64 * 1024 * 1024;
const CHECK_TIMEOUT = 2000;
const CHECK_INTERVAL = 24 * 60 * 60 * 1000;
const PNPM_VERSION = "9.15.9";

async function fetchBytes(
  url: string,
  timeout: number,
  limit: number,
): Promise<Buffer> {
  const response = await fetch(url, {
    headers: { "User-Agent": "gwrk-release-check" },
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok || !response.body)
    throw new Error(`Release request failed (HTTP ${response.status}).`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > limit)
        throw new Error("Release asset exceeds its size limit.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}

export async function readLatestRelease(
  timeout = 10_000,
): Promise<LatestRelease> {
  return parseLatestRelease(
    JSON.parse(
      (
        await fetchBytes(`${API}/releases/latest`, timeout, METADATA_LIMIT)
      ).toString("utf8"),
    ),
  );
}

export async function updateNotice(
  current: string,
  home = gwrkHome(),
  now = Date.now(),
  latest = () => readLatestRelease(CHECK_TIMEOUT),
): Promise<string | undefined> {
  const cache = join(home, "update-check.json");
  try {
    const previous = JSON.parse(await readFile(cache, "utf8"));
    if (
      typeof previous.checkedAt === "number" &&
      previous.checkedAt <= now &&
      now - previous.checkedAt < CHECK_INTERVAL
    )
      return undefined;
  } catch {
    // A missing or corrupt cache must not prevent a check.
  }
  try {
    await mkdir(home, { recursive: true });
    const temporary = join(home, `.update-check-${randomUUID()}`);
    await writeFile(temporary, JSON.stringify({ checkedAt: now }), {
      flag: "wx",
      mode: 0o600,
    });
    try {
      await rename(temporary, cache);
    } finally {
      await rm(temporary, { force: true });
    }
    const release = await latest();
    if (newerRelease(current, release)) {
      return `gwrk ${release.version} is available (installed ${current}). Run gwrk update to install it.`;
    }
  } catch {
    // Offline, rate-limited or unwritable environments never block CLI work.
  }
  return undefined;
}

type Run = (command: string, args: string[], cwd: string) => string;

function subprocess(node: string): Run {
  return (command, args, cwd) =>
    execFileSync(command, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 180_000,
      maxBuffer: 8 * 1024 * 1024,
      env: {
        ...process.env,
        PATH: `${dirname(node)}${delimiter}${process.env.PATH ?? ""}`,
        CI: "true",
        GWRK_NO_UPDATE_CHECK: "1",
      },
    });
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function launcherText(node: string, cli: string): string {
  return `#!/bin/sh\nexec ${quote(node)} ${quote(cli)} "$@"\n`;
}

async function targetsLauncher(
  path: string,
  currentCli: string,
  node: string,
): Promise<boolean> {
  try {
    const target = await realpath(path);
    if (target === currentCli) return true;
    const info = await lstat(target);
    if (!info.isFile() || info.size > 4096) return false;
    const text = await readFile(target, "utf8");
    if (text === launcherText(node, currentCli)) return true;
    const legacy =
      /^#!\/bin\/sh\nexec ([A-Za-z0-9_./+-]+) ([A-Za-z0-9_./+-]+) "\$@"\n$/.exec(
        text,
      );
    return Boolean(
      legacy &&
        (await realpath(legacy[1])) === (await realpath(node)) &&
        (await realpath(legacy[2])) === currentCli,
    );
  } catch {
    return false;
  }
}

async function executableOnPath(
  searchPath: string,
): Promise<string | undefined> {
  for (const directory of searchPath.split(delimiter)) {
    const candidate = resolve(directory || ".", "gwrk");
    try {
      await access(candidate, constants.X_OK);
      if ((await lstat(await realpath(candidate))).isFile())
        return join(await realpath(dirname(candidate)), "gwrk");
    } catch {
      // Continue to the next PATH entry.
    }
  }
  return undefined;
}

async function replaceLauncher(
  path: string,
  node: string,
  cli: string,
): Promise<void> {
  const staging = await mkdtemp(join(dirname(path), ".gwrk-launcher-"));
  try {
    const temporary = join(staging, "gwrk");
    await writeFile(temporary, launcherText(node, cli), {
      mode: 0o755,
      flag: "wx",
    });
    await rename(temporary, path);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function aliasLauncher(path: string, canonical: string): Promise<void> {
  const staging = await mkdtemp(join(dirname(path), ".gwrk-launcher-"));
  try {
    const temporary = join(staging, "gwrk");
    await symlink(canonical, temporary);
    await rename(temporary, path);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function managedLaunchers(
  home: string,
  current: string,
  cli: string,
  node: string,
  searchPath: string,
) {
  const actualCli = await realpath(cli);
  const releases = await realpath(join(home, "releases")).catch(() => {
    throw new Error(
      "No managed workstation releases found. See https://gwrk.gforge.ai/#guide-getting-started.",
    );
  });
  const [directory, ...suffix] = relative(releases, actualCli).split("/");
  const generatedPrefix = `${current}-update-`;
  const generated =
    directory.startsWith(generatedPrefix) &&
    /^[a-f0-9-]{36}$/.test(directory.slice(generatedPrefix.length));
  const versionDirectory =
    directory === current || directory === `cli-v${current}` || generated;
  if (
    releases !== join(home, "releases") ||
    !versionDirectory ||
    !["dist/cli.js", "package/dist/cli.js"].includes(suffix.join("/"))
  ) {
    throw new Error(
      "This CLI is not a managed workstation release. Install using the workstation guide at https://gwrk.gforge.ai/#guide-getting-started.",
    );
  }
  const canonical = join(home, "bin/gwrk");
  if (
    (await lstat(dirname(canonical)).catch(() => undefined)) &&
    (await realpath(dirname(canonical))) !== dirname(canonical)
  ) {
    throw new Error("The managed launcher directory is a symlink.");
  }
  const active = await executableOnPath(searchPath);
  if (!active || !(await targetsLauncher(active, actualCli, node))) {
    throw new Error(
      "The gwrk launcher on PATH does not select this release. Check command -v gwrk.",
    );
  }
  if (await lstat(canonical).catch(() => undefined)) {
    if (!(await targetsLauncher(canonical, actualCli, node))) {
      throw new Error(
        "The managed gwrk launcher selects a different release. Resolve the PATH conflict before updating.",
      );
    }
  }
  return { canonical, active, actualCli, releases };
}

function validateArchive(archive: string, run: Run, cwd: string): void {
  const names = run("tar", ["-tzf", archive], cwd)
    .replace(/\n$/, "")
    .split("\n");
  const types = run("tar", ["-tvzf", archive], cwd)
    .replace(/\n$/, "")
    .split("\n");
  const seen = new Set<string>();
  for (const name of names) {
    const normalized = name.replace(/\/$/, "");
    const allowedRoot =
      /^(package|package\/(package\.json|pnpm-lock\.yaml|LICENSE|README\.md|dist|deploy)(\/.*)?)$/.test(
        normalized,
      );
    if (
      !allowedRoot ||
      !/^package(?:\/[A-Za-z0-9_.+-]+)*$/.test(normalized) ||
      normalized.split("/").some((part) => part === "." || part === "..") ||
      seen.has(normalized)
    ) {
      throw new Error("Release archive contains an unsafe or duplicate path.");
    }
    seen.add(normalized);
  }
  if (
    types.length !== names.length ||
    types.some((line) => !/^[-d]/.test(line))
  ) {
    throw new Error("Release archive contains a link or special file.");
  }
  for (const required of [
    "package/package.json",
    "package/pnpm-lock.yaml",
    "package/dist/cli.js",
  ]) {
    if (!seen.has(required))
      throw new Error(`Release archive is missing ${required}.`);
  }
}

async function verifyContents(
  root: string,
  manifest: ReleaseManifest,
): Promise<void> {
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const inventory = await readReleaseInventory(root);
  if (
    pkg.name !== "@gwrk/cli" ||
    pkg.version !== manifest.version ||
    inventory.lockfileSha256 !== manifest.lockfileSha256 ||
    !isDeepStrictEqual(inventory.plugins, manifest.plugins) ||
    !isDeepStrictEqual(inventory.migrations, manifest.migrations)
  ) {
    throw new Error("Release package inventory does not match its manifest.");
  }
}

function packageManager(run: Run, cwd: string): [string, string[]] {
  try {
    if (/^9\./.test(run("pnpm", ["--version"], cwd).trim()))
      return ["pnpm", []];
  } catch {
    // Try the pinned package manager below.
  }
  try {
    if (
      run("corepack", [`pnpm@${PNPM_VERSION}`, "--version"], cwd).trim() ===
      PNPM_VERSION
    ) {
      return ["corepack", [`pnpm@${PNPM_VERSION}`]];
    }
  } catch {
    // npm ships with the supported Node runtimes.
  }
  return ["npx", ["--yes", `pnpm@${PNPM_VERSION}`]];
}

function smokeTest(
  root: string,
  manifest: ReleaseManifest,
  node: string,
  run: Run,
): void {
  if (
    run(node, [join(root, "dist/cli.js"), "--version"], root).trim() !==
    manifest.version
  ) {
    throw new Error("Installed CLI version does not match the release.");
  }
  run(
    node,
    [
      "--input-type=module",
      "-e",
      'import Database from "better-sqlite3"; const db = new Database(":memory:"); if (db.prepare("SELECT 1 AS ok").get().ok !== 1) throw Error("SQLite smoke test failed"); db.close();',
    ],
    root,
  );
}

interface UpdateOptions {
  home?: string;
  cli?: string;
  node?: string;
  searchPath?: string;
  download?: (url: string, timeout: number, limit: number) => Promise<Buffer>;
  run?: Run;
}

export async function installWorkstationRelease(
  current: string,
  release: LatestRelease,
  options: UpdateOptions = {},
): Promise<void> {
  if (!newerRelease(current, release)) return;
  if (
    release.tag !== `cli-v${release.version}` ||
    release.archiveName !== `gwrk-${release.tag}.tgz`
  ) {
    throw new Error("Release identity does not match its version.");
  }
  if (process.env.GWRK_RUNTIME_DIR)
    throw new Error(
      "Hosted runners update through the production release workflow.",
    );
  const home = await realpath(options.home ?? gwrkHome()).catch(() => {
    throw new Error(
      "No managed workstation installation found. See https://gwrk.gforge.ai/#guide-getting-started.",
    );
  });
  const node = options.node ?? process.execPath;
  const cli =
    options.cli ?? fileURLToPath(new URL("../../cli.js", import.meta.url));
  const searchPath = options.searchPath ?? process.env.PATH ?? "";
  const run = options.run ?? subprocess(node);
  const download = options.download ?? fetchBytes;
  const { canonical, active, actualCli, releases } = await managedLaunchers(
    home,
    current,
    cli,
    node,
    searchPath,
  );
  const lock = join(home, ".workstation-update.lock");
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(
        `Another update may be running. Check ${lock} before retrying.`,
      );
    throw error;
  }
  let staging: string | undefined;
  try {
    // Recheck after acquiring the lock to avoid replacing a concurrent update.
    await managedLaunchers(home, current, actualCli, node, searchPath);
    staging = await mkdtemp(join(releases, ".update-"));
    const base = `${DOWNLOAD}/${release.tag}`;
    const [archiveBytes, checksumBytes, manifestBytes, commitBytes] =
      await Promise.all([
        download(`${base}/${release.archiveName}`, 60_000, ARCHIVE_LIMIT),
        download(
          `${base}/${release.archiveName}.sha256`,
          10_000,
          METADATA_LIMIT,
        ),
        download(`${base}/release-manifest.json`, 10_000, METADATA_LIMIT),
        download(`${API}/commits/${release.tag}`, 10_000, METADATA_LIMIT),
      ]);
    const result = validateReleaseManifest(
      JSON.parse(manifestBytes.toString("utf8")),
    );
    if (!result.ok) throw new Error("Invalid release manifest.");
    const manifest = result.value;
    const commit = JSON.parse(commitBytes.toString("utf8"));
    const archive = join(staging, release.archiveName);
    await writeFile(archive, archiveBytes, { flag: "wx", mode: 0o600 });
    const digest = await sha256(archive);
    if (
      manifest.version !== release.version ||
      commit.sha !== manifest.commitSha ||
      manifest.tarballSha256 !== digest ||
      checksumBytes.toString("utf8") !== `${digest}  ${release.archiveName}\n`
    ) {
      throw new Error("Release archive checksum or provenance mismatch.");
    }
    const candidate = join(staging, "release");
    await mkdir(candidate);
    validateArchive(archive, run, staging);
    run(
      "tar",
      [
        "-xzf",
        archive,
        "--no-same-owner",
        "--no-same-permissions",
        "--strip-components=1",
        "-C",
        candidate,
      ],
      staging,
    );
    await verifyContents(candidate, manifest);
    const [manager, prefix] = packageManager(run, candidate);
    run(
      manager,
      [...prefix, "install", "--prod", "--frozen-lockfile", "--ignore-scripts"],
      candidate,
    );
    run(manager, [...prefix, "rebuild", "better-sqlite3"], candidate);
    await verifyContents(candidate, manifest);
    await chmod(join(candidate, "dist/cli.js"), 0o755);
    await writeFile(join(candidate, "release-manifest.json"), manifestBytes, {
      flag: "wx",
    });
    smokeTest(candidate, manifest, node, run);
    // Preserve any existing version directory, including an interrupted installation.
    const versionPath = join(releases, release.version);
    const target = (await lstat(versionPath).catch(() => undefined))
      ? join(releases, `${release.version}-update-${randomUUID()}`)
      : versionPath;
    await rename(candidate, target);
    smokeTest(target, manifest, node, run);
    const nextCli = join(target, "dist/cli.js");
    await mkdir(dirname(canonical), { recursive: true });
    // Normalize a matching legacy PATH shim to the canonical launcher while it still selects the old CLI.
    if (active !== canonical) {
      if (!(await lstat(canonical).catch(() => undefined)))
        await replaceLauncher(canonical, node, actualCli);
      if (
        !(await targetsLauncher(active, actualCli, node)) ||
        !(await targetsLauncher(canonical, actualCli, node))
      ) {
        throw new Error("The gwrk launcher changed during update.");
      }
      await aliasLauncher(active, canonical);
    }
    if (!(await targetsLauncher(canonical, actualCli, node)))
      throw new Error("The gwrk launcher changed during update.");
    await replaceLauncher(canonical, node, nextCli);
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true });
    await rm(lock, { recursive: true, force: true });
  }
}
