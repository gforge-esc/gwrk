/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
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
import type { StepReporter } from "../../utils/progress.js";
import { gwrkHome } from "../config/paths.js";
import { readReleaseInventory, sha256 } from "./inventory.js";
import { acquireUpdateLock } from "./update-lock.js";
import { UpdateCancelledError, runStep } from "./update-process.js";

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

type Run = (
  command: string,
  args: string[],
  cwd: string,
) => string | Promise<string>;

function subprocess(node: string, signal: AbortSignal): Run {
  return (command, args, cwd) =>
    runStep(command, args, {
      cwd,
      signal,
      timeoutMs: 180_000,
      maxOutput: 8 * 1024 * 1024,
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

function parseLauncherText(
  text: string,
): { node: string; cli: string } | undefined {
  const match =
    /^#!\/bin\/sh\nexec ('(?:[^']|'\\'')*'|[A-Za-z0-9_./+-]+) ('(?:[^']|'\\'')*'|[A-Za-z0-9_./+-]+) "\$@"\n$/.exec(
      text,
    );
  if (!match) return undefined;
  const decode = (token: string) =>
    token.startsWith("'") ? token.slice(1, -1).replaceAll("'\\''", "'") : token;
  return { node: decode(match[1]), cli: decode(match[2]) };
}

async function launcherReference(
  path: string,
): Promise<{ cli: string; node?: string } | undefined> {
  try {
    const target = await realpath(path);
    if (target.endsWith("/dist/cli.js")) return { cli: target };
    const info = await lstat(target);
    if (!info.isFile() || info.size > 4096) return undefined;
    const parsed = parseLauncherText(await readFile(target, "utf8"));
    if (!parsed || !parsed.cli.startsWith("/") || !parsed.node.startsWith("/"))
      return undefined;
    return { cli: await realpath(parsed.cli), node: parsed.node };
  } catch {
    return undefined;
  }
}

async function targetsLauncher(
  path: string,
  currentCli: string,
  node: string,
): Promise<boolean> {
  const reference = await launcherReference(path);
  if (!reference || reference.cli !== currentCli) return false;
  if (!reference.node || reference.node === node) return true;
  try {
    return (await realpath(reference.node)) === (await realpath(node));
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

function managedCli(releases: string, cli: string, current: string): boolean {
  const [directory, ...suffix] = relative(releases, cli).split("/");
  const generatedPrefix = `${current}-update-`;
  const generated =
    directory.startsWith(generatedPrefix) &&
    /^[a-f0-9-]{36}$/.test(directory.slice(generatedPrefix.length));
  return (
    (directory === current || directory === `cli-v${current}` || generated) &&
    ["dist/cli.js", "package/dist/cli.js"].includes(suffix.join("/"))
  );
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
  if (
    releases !== join(home, "releases") ||
    !managedCli(releases, actualCli, current)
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

async function validateArchive(
  archive: string,
  run: Run,
  cwd: string,
): Promise<void> {
  const names = (await run("tar", ["-tzf", archive], cwd))
    .replace(/\n$/, "")
    .split("\n");
  const types = (await run("tar", ["-tvzf", archive], cwd))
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

async function packageManager(
  run: Run,
  cwd: string,
): Promise<[string, string[]]> {
  try {
    if ((await run("pnpm", ["--version"], cwd)).trim() === PNPM_VERSION)
      return ["pnpm", []];
  } catch {
    // Try the pinned package manager below.
  }
  try {
    if (
      (
        await run("corepack", [`pnpm@${PNPM_VERSION}`, "--version"], cwd)
      ).trim() === PNPM_VERSION
    ) {
      return ["corepack", [`pnpm@${PNPM_VERSION}`]];
    }
  } catch {
    // npm ships with the supported Node runtimes.
  }
  return ["npx", ["--yes", `pnpm@${PNPM_VERSION}`]];
}

async function smokeTest(
  root: string,
  manifest: ReleaseManifest,
  node: string,
  run: Run,
): Promise<void> {
  if (
    (await run(node, [join(root, "dist/cli.js"), "--version"], root)).trim() !==
    manifest.version
  ) {
    throw new Error("Installed CLI version does not match the release.");
  }
  await run(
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
  repair?: boolean;
  download?: (url: string, timeout: number, limit: number) => Promise<Buffer>;
  run?: Run;
  /** Shows each step while it runs. */
  step?: StepReporter;
}

type ManagedLaunchers = Awaited<ReturnType<typeof managedLaunchers>>;

function assertReleaseIdentity(release: LatestRelease): void {
  if (
    release.tag !== `cli-v${release.version}` ||
    release.archiveName !== `gwrk-${release.tag}.tgz`
  ) {
    throw new Error("Release identity does not match its version.");
  }
  if (process.env.GWRK_RUNTIME_DIR) {
    throw new Error(
      "Hosted runners update through the production release workflow.",
    );
  }
}

async function activateManagedLaunchers(
  launchers: ManagedLaunchers,
  oldNode: string,
  node: string,
  nextCli: string,
): Promise<void> {
  const { canonical, active, actualCli } = launchers;
  await mkdir(dirname(canonical), { recursive: true });
  // Point matching legacy launchers at the canonical launcher before changing its release.
  if (active !== canonical) {
    if (!(await lstat(canonical).catch(() => undefined)))
      await replaceLauncher(canonical, oldNode, actualCli);
    if (
      !(await targetsLauncher(active, actualCli, oldNode)) ||
      !(await targetsLauncher(canonical, actualCli, oldNode))
    ) {
      throw new Error("The gwrk launcher changed during update.");
    }
    await aliasLauncher(active, canonical);
  }
  if (!(await targetsLauncher(canonical, actualCli, oldNode)))
    throw new Error("The gwrk launcher changed during update.");
  await replaceLauncher(canonical, node, nextCli);
}

async function publishWorkstationRelease(
  release: LatestRelease,
  input: {
    home: string;
    releases: string;
    node: string;
    run?: Run;
    step?: StepReporter;
    download: (url: string, timeout: number, limit: number) => Promise<Buffer>;
    recheck: () => Promise<void>;
    activate: (cli: string) => Promise<void>;
  },
): Promise<void> {
  const { home, releases, node, download, recheck, activate } = input;
  const step: StepReporter = input.step ?? ((_label, job) => job());
  const unlock = await acquireUpdateLock(
    join(home, ".workstation-update.lock"),
  );
  const cancel = new AbortController();
  const onSignal = () => cancel.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const name of signals) process.on(name, onSignal);
  const run = input.run ?? subprocess(node, cancel.signal);
  const checkCancelled = () => {
    if (cancel.signal.aborted) throw new UpdateCancelledError();
  };
  const cancelled = new Promise<never>((_resolve, reject) => {
    cancel.signal.addEventListener(
      "abort",
      () => reject(new UpdateCancelledError()),
      { once: true },
    );
  });
  cancelled.catch(() => {});
  let staging: string | undefined;
  try {
    await recheck();
    // This process has the lock, so any staging folder is from a dead update.
    for (const name of await readdir(releases))
      if (/^\.update-[A-Za-z0-9]{6}$/.test(name))
        await rm(join(releases, name), { recursive: true, force: true });
    staging = await mkdtemp(join(releases, ".update-"));
    const base = `${DOWNLOAD}/${release.tag}`;
    const [archiveBytes, checksumBytes, manifestBytes, commitBytes] =
      await step(`Downloading gwrk ${release.version}`, () =>
        Promise.race([
          cancelled,
          Promise.all([
            download(`${base}/${release.archiveName}`, 60_000, ARCHIVE_LIMIT),
            download(
              `${base}/${release.archiveName}.sha256`,
              10_000,
              METADATA_LIMIT,
            ),
            download(`${base}/release-manifest.json`, 10_000, METADATA_LIMIT),
            download(`${API}/commits/${release.tag}`, 10_000, METADATA_LIMIT),
          ]),
        ]),
      );
    const root = staging;
    const candidate = join(root, "release");
    const manifest = await step("Verifying the release", async () => {
      const result = validateReleaseManifest(
        JSON.parse(manifestBytes.toString("utf8")),
      );
      if (!result.ok) throw new Error("Invalid release manifest.");
      const commit = JSON.parse(commitBytes.toString("utf8"));
      const archive = join(root, release.archiveName);
      await writeFile(archive, archiveBytes, { flag: "wx", mode: 0o600 });
      const digest = await sha256(archive);
      if (
        result.value.version !== release.version ||
        commit.sha !== result.value.commitSha ||
        result.value.tarballSha256 !== digest ||
        checksumBytes.toString("utf8") !== `${digest}  ${release.archiveName}\n`
      ) {
        throw new Error("Release archive checksum or provenance mismatch.");
      }
      await mkdir(candidate);
      await validateArchive(archive, run, root);
      await run(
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
        root,
      );
      await verifyContents(candidate, result.value);
      return result.value;
    });
    await step("Installing dependencies", async () => {
      const [manager, prefix] = await packageManager(run, candidate);
      checkCancelled();
      await run(
        manager,
        [
          ...prefix,
          "install",
          "--prod",
          "--frozen-lockfile",
          "--ignore-scripts",
        ],
        candidate,
      );
    });
    // Run only the pinned native dependency's install script on the launcher runtime.
    await step("Setting up SQLite (can take a minute)", async () => {
      const sqlite = join(candidate, "node_modules/better-sqlite3");
      // Through pnpm's symlink the prebuilt download cannot start, and the
      // script compiles SQLite from source instead.
      const real = await realpath(sqlite).catch(() => sqlite);
      await run("npm", ["--prefix", real, "run", "install"], candidate);
    });
    const target = await step("Checking the new release", async () => {
      await verifyContents(candidate, manifest);
      await chmod(join(candidate, "dist/cli.js"), 0o755);
      await writeFile(join(candidate, "release-manifest.json"), manifestBytes, {
        flag: "wx",
      });
      await smokeTest(candidate, manifest, node, run);
      checkCancelled();
      // Preserve any existing version directory, including an interrupted installation.
      const versionPath = join(releases, release.version);
      const path = (await lstat(versionPath).catch(() => undefined))
        ? join(releases, `${release.version}-update-${randomUUID()}`)
        : versionPath;
      await rename(candidate, path);
      await smokeTest(path, manifest, node, run);
      return path;
    });
    checkCancelled();
    await activate(join(target, "dist/cli.js"));
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true });
    await unlock();
    for (const name of signals) process.off(name, onSignal);
  }
}

export async function installWorkstationRelease(
  current: string,
  release: LatestRelease,
  options: UpdateOptions = {},
): Promise<void> {
  if (
    !newerRelease(current, release) &&
    !(options.repair && current === release.version)
  )
    return;
  assertReleaseIdentity(release);
  const home = await realpath(options.home ?? gwrkHome()).catch(() => {
    throw new Error(
      "No managed workstation installation found. See https://gwrk.gforge.ai/#guide-getting-started.",
    );
  });
  const node = options.node ?? process.execPath;
  const cli =
    options.cli ?? fileURLToPath(new URL("../../cli.js", import.meta.url));
  const searchPath = options.searchPath ?? process.env.PATH ?? "";
  const launchers = await managedLaunchers(
    home,
    current,
    cli,
    node,
    searchPath,
  );
  await publishWorkstationRelease(release, {
    home,
    releases: launchers.releases,
    node,
    run: options.run,
    step: options.step,
    download: options.download ?? fetchBytes,
    recheck: async () => {
      await managedLaunchers(
        home,
        current,
        launchers.actualCli,
        node,
        searchPath,
      );
    },
    activate: (nextCli) =>
      activateManagedLaunchers(launchers, node, node, nextCli),
  });
}

async function existingInstallation(path: string, releases: string) {
  const reference = await launcherReference(path);
  if (!reference) return undefined;
  try {
    const pkg = JSON.parse(
      await readFile(
        join(dirname(dirname(reference.cli)), "package.json"),
        "utf8",
      ),
    );
    if (
      pkg.name !== "@gwrk/cli" ||
      typeof pkg.version !== "string" ||
      !managedCli(releases, reference.cli, pkg.version)
    )
      return undefined;
    return { ...reference, version: pkg.version };
  } catch {
    return undefined;
  }
}

export async function bootstrapWorkstationRelease(
  release: LatestRelease,
  options: UpdateOptions = {},
): Promise<void> {
  assertReleaseIdentity(release);
  const requestedHome = options.home ?? gwrkHome();
  await mkdir(requestedHome, { recursive: true, mode: 0o700 });
  const home = await realpath(requestedHome);
  const releases = join(home, "releases");
  const bin = join(home, "bin");
  for (const directory of [releases, bin]) {
    await mkdir(directory, { recursive: true });
    if ((await realpath(directory)) !== directory)
      throw new Error(
        `Managed installation directory is a symlink: ${directory}`,
      );
  }
  const node = options.node ?? process.execPath;
  const searchPath = options.searchPath ?? process.env.PATH ?? "";
  const canonical = join(bin, "gwrk");
  const active = await executableOnPath(searchPath);
  const canonicalExists = Boolean(
    await lstat(canonical).catch(() => undefined),
  );
  const previous = canonicalExists
    ? await existingInstallation(canonical, releases)
    : active
      ? await existingInstallation(active, releases)
      : undefined;
  if (canonicalExists && !previous)
    throw new Error(
      "The managed launcher does not select a recognized workstation installation.",
    );
  if (
    previous &&
    previous.version !== release.version &&
    !newerRelease(previous.version, release)
  ) {
    throw new Error(
      "The installed workstation release is newer than GitHub Latest.",
    );
  }
  const oldNode = previous?.node ?? node;
  let launchers: ManagedLaunchers | undefined;
  if (previous) {
    const selectedPath =
      active && (await targetsLauncher(active, previous.cli, oldNode))
        ? searchPath
        : bin;
    launchers = await managedLaunchers(
      home,
      previous.version,
      previous.cli,
      oldNode,
      selectedPath,
    );
  }
  const recheck = async () => {
    if (launchers && previous) {
      if (!(await targetsLauncher(launchers.active, previous.cli, oldNode)))
        throw new Error("The gwrk launcher changed during installation.");
    } else if (await lstat(canonical).catch(() => undefined)) {
      throw new Error("The managed launcher changed during installation.");
    }
  };
  await publishWorkstationRelease(release, {
    home,
    releases,
    node,
    run: options.run,
    step: options.step,
    download: options.download ?? fetchBytes,
    recheck,
    activate: async (nextCli) => {
      await recheck();
      if (launchers)
        await activateManagedLaunchers(launchers, oldNode, node, nextCli);
      else await replaceLauncher(canonical, node, nextCli);
    },
  });
}
