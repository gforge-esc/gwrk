/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processStart } from "../../utils/process-identity.js";
import { readReleaseInventory } from "./inventory.js";
import {
  bootstrapWorkstationRelease,
  installWorkstationRelease,
  updateNotice,
} from "./workstation-update.js";

const current = "1.6.0-beta.11";
const version = "1.6.0-beta.12";
const tag = `cli-v${version}`;
const release = { version, tag, archiveName: `gwrk-${tag}.tgz` };
const commitSha = "a".repeat(40);

describe("workstation update", () => {
  let root: string;
  let home: string;
  let oldCli: string;
  let launcher: string;
  let alias: string;
  let archiveBytes: Buffer;
  let manifestBytes: Buffer;
  let checksumBytes: Buffer;
  let download: ReturnType<typeof vi.fn>;
  let run: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "gwrk-update-test-"));
    home = join(root, "home");
    oldCli = join(home, "releases", current, "package/dist/cli.js");
    launcher = join(home, "bin/gwrk");
    alias = join(root, "path/gwrk");
    for (const directory of [
      join(home, "releases", current, "package/dist"),
      join(home, "bin"),
      join(root, "path"),
    ]) {
      await mkdir(directory, { recursive: true });
    }
    await writeFile(oldCli, `console.log("${current}");\n`, { mode: 0o755 });
    await writeFile(
      launcher,
      `#!/bin/sh\nexec ${process.execPath} ${oldCli} "$@"\n`,
      { mode: 0o755 },
    );
    await writeFile(alias, await readFile(launcher), { mode: 0o755 });
    await writeFile(join(home, "config.json"), "project state");

    const pack = join(root, "package");
    for (const directory of ["dist/plugins/builtins", "dist/db/migrations"]) {
      await mkdir(join(pack, directory), { recursive: true });
    }
    await writeFile(
      join(pack, "package.json"),
      JSON.stringify({ name: "@gwrk/cli", version }),
    );
    await writeFile(join(pack, "pnpm-lock.yaml"), "lockfile");
    await writeFile(join(pack, "dist/cli.js"), `console.log("${version}");\n`);
    await writeFile(join(pack, "dist/db/migrations/001-test.sql"), "SELECT 1;");
    const archive = join(root, release.archiveName);
    execFileSync("tar", ["-czf", archive, "-C", root, "package"]);
    archiveBytes = await readFile(archive);
    const digest = createHash("sha256").update(archiveBytes).digest("hex");
    checksumBytes = Buffer.from(`${digest}  ${release.archiveName}\n`);
    manifestBytes = Buffer.from(
      JSON.stringify({
        version,
        commitSha,
        builtAt: "2026-12-20T00:00:00.000Z",
        nodeVersion: "22.18.0",
        nodeAbi: "127",
        platform: "linux",
        arch: "x64",
        tarballSha256: digest,
        ...(await readReleaseInventory(pack)),
      }),
    );
    download = vi.fn(async (url: string) => {
      if (url.endsWith(release.archiveName)) return archiveBytes;
      if (url.endsWith(".sha256")) return checksumBytes;
      if (url.endsWith("release-manifest.json")) return manifestBytes;
      if (url.endsWith(`/commits/${tag}`))
        return Buffer.from(JSON.stringify({ sha: commitSha }));
      throw new Error("Unexpected URL");
    });
    run = vi.fn((command: string, args: string[], cwd: string) => {
      if (command === "npm") return "";
      if (command === "pnpm") return args[0] === "--version" ? "9.15.9" : "";
      if (command === process.execPath && args[0] === "--input-type=module")
        return "";
      return execFileSync(command, args, { cwd, encoding: "utf8" });
    });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const options = () => ({
    home,
    cli: oldCli,
    searchPath: `${join(root, "path")}${delimiter}${join(home, "bin")}`,
    download,
    run,
  });

  it("installs a verified release and atomically activates the canonical and legacy PATH launchers", async () => {
    await installWorkstationRelease(current, release, options());
    expect(
      execFileSync(alias, ["--version"], { encoding: "utf8" }).trim(),
    ).toBe(version);
    expect(
      execFileSync(launcher, ["--version"], { encoding: "utf8" }).trim(),
    ).toBe(version);
    expect(await realpath(alias)).toBe(await realpath(launcher));
    expect(await readFile(oldCli, "utf8")).toContain(current);
    expect(await readFile(join(home, "config.json"), "utf8")).toBe(
      "project state",
    );
    expect(run).toHaveBeenCalledWith(
      "pnpm",
      ["install", "--prod", "--frozen-lockfile", "--ignore-scripts"],
      expect.any(String),
    );
    expect(run).toHaveBeenCalledWith(
      "npm",
      [
        "--prefix",
        expect.stringContaining("node_modules/better-sqlite3"),
        "run",
        "install",
      ],
      expect.any(String),
    );
  });

  it("installs from an empty home and verifies the native package before activation", async () => {
    const freshHome = join(root, "fresh-home");
    await bootstrapWorkstationRelease(release, {
      home: freshHome,
      searchPath: "",
      download,
      run,
    });
    const freshLauncher = join(freshHome, "bin/gwrk");
    expect(
      execFileSync(freshLauncher, ["--version"], { encoding: "utf8" }).trim(),
    ).toBe(version);
    expect(run).toHaveBeenCalledWith(
      "npm",
      [
        "--prefix",
        expect.stringContaining("node_modules/better-sqlite3"),
        "run",
        "install",
      ],
      expect.any(String),
    );
  });

  it("uses the pinned pnpm through npm when the host pnpm is newer and Corepack is absent", async () => {
    const original = run.getMockImplementation()!;
    run.mockImplementation((command, args, cwd) => {
      if (command === "pnpm" && args[0] === "--version") return "12.18.0";
      if (command === "corepack") throw new Error("not installed");
      if (command === "npx") return "";
      return original(command, args, cwd);
    });
    await bootstrapWorkstationRelease(release, {
      home: join(root, "newer-pnpm"),
      searchPath: "",
      download,
      run,
    });
    expect(run).toHaveBeenCalledWith(
      "npx",
      [
        "--yes",
        "pnpm@9.15.9",
        "install",
        "--prod",
        "--frozen-lockfile",
        "--ignore-scripts",
      ],
      expect.any(String),
    );
    expect(run).toHaveBeenCalledWith(
      "npm",
      [
        "--prefix",
        expect.stringContaining("node_modules/better-sqlite3"),
        "run",
        "install",
      ],
      expect.any(String),
    );
  });

  it("repairs the same release without replacing its existing package directory", async () => {
    await installWorkstationRelease(current, release, options());
    const existingCli = join(home, "releases", version, "dist/cli.js");
    const previous = await readFile(existingCli, "utf8");
    await installWorkstationRelease(version, release, {
      ...options(),
      cli: existingCli,
      repair: true,
    });
    expect(
      execFileSync(alias, ["--version"], { encoding: "utf8" }).trim(),
    ).toBe(version);
    expect(await readFile(existingCli, "utf8")).toBe(previous);
    expect(await readFile(launcher, "utf8")).toContain(`${version}-update-`);
  });

  it("bootstrap repairs a managed legacy launcher and preserves the old release", async () => {
    const packageRoot = join(home, "releases", current, "package");
    await writeFile(
      join(packageRoot, "package.json"),
      JSON.stringify({ name: "@gwrk/cli", version: current }),
    );
    await bootstrapWorkstationRelease(release, options());
    expect(execFileSync(alias, [], { encoding: "utf8" }).trim()).toBe(version);
    expect(await readFile(oldCli, "utf8")).toContain(current);
  });

  it("does not activate a fresh install when the native runtime check fails", async () => {
    const freshHome = join(root, "broken-home");
    const original = run.getMockImplementation()!;
    run.mockImplementation((command, args, cwd) => {
      if (command === process.execPath && args[0] === "--input-type=module")
        throw new Error("Native binding missing");
      return original(command, args, cwd);
    });
    await expect(
      bootstrapWorkstationRelease(release, {
        home: freshHome,
        searchPath: "",
        download,
        run,
      }),
    ).rejects.toThrow("Native binding missing");
    await expect(readFile(join(freshHome, "bin/gwrk"))).rejects.toThrow();
  });

  it("rejects checksum mismatch before archive extraction and keeps the launcher", async () => {
    checksumBytes = Buffer.from("invalid");
    await expect(
      installWorkstationRelease(current, release, options()),
    ).rejects.toThrow("checksum");
    expect(run).not.toHaveBeenCalled();
    expect(execFileSync(alias, [], { encoding: "utf8" }).trim()).toBe(current);
  });

  it("preserves the running release if the dependency install fails and permits retry", async () => {
    const original = run.getMockImplementation()!;
    run.mockImplementation((command, args, cwd) => {
      if (command === "pnpm" && args[0] === "install")
        throw new Error("install failed");
      return original(command, args, cwd);
    });
    await expect(
      installWorkstationRelease(current, release, options()),
    ).rejects.toThrow("install failed");
    expect(execFileSync(alias, [], { encoding: "utf8" }).trim()).toBe(current);
    run.mockImplementation(original);
    await installWorkstationRelease(current, release, options());
    expect(execFileSync(alias, [], { encoding: "utf8" }).trim()).toBe(version);
  });

  it("refuses a checksum-matched archive containing symlinks before extracting it", async () => {
    const packageRoot = join(root, "package");
    await symlink(oldCli, join(packageRoot, "dist/unsafe"));
    const archive = join(root, release.archiveName);
    execFileSync("tar", ["-czf", archive, "-C", root, "package"]);
    archiveBytes = await readFile(archive);
    const digest = createHash("sha256").update(archiveBytes).digest("hex");
    checksumBytes = Buffer.from(`${digest}  ${release.archiveName}\n`);
    manifestBytes = Buffer.from(
      JSON.stringify({
        ...JSON.parse(manifestBytes.toString()),
        tarballSha256: digest,
      }),
    );
    await expect(
      installWorkstationRelease(current, release, options()),
    ).rejects.toThrow("link or special file");
    expect(run.mock.calls.some(([, args]) => args.includes("-xzf"))).toBe(
      false,
    );
    expect(execFileSync(alias, [], { encoding: "utf8" }).trim()).toBe(current);
  });

  it("refuses a mismatching PATH launcher without downloading", async () => {
    await writeFile(alias, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await expect(
      installWorkstationRelease(current, release, options()),
    ).rejects.toThrow("launcher on PATH");
    expect(download).not.toHaveBeenCalled();
  });

  it("updates the documented symlink installation when it is first on PATH", async () => {
    await rm(launcher);
    await symlink(oldCli, launcher);
    await installWorkstationRelease(current, release, {
      ...options(),
      searchPath: join(home, "bin"),
    });
    expect(execFileSync(launcher, [], { encoding: "utf8" }).trim()).toBe(
      version,
    );
  });

  it("keeps the launcher if the new CLI fails its runtime check", async () => {
    const original = run.getMockImplementation()!;
    run.mockImplementation((command, args, cwd) => {
      if (command === process.execPath && args[0] === "--input-type=module")
        throw new Error("SQLite smoke test failed");
      return original(command, args, cwd);
    });
    await expect(
      installWorkstationRelease(current, release, options()),
    ).rejects.toThrow("SQLite smoke test failed");
    expect(execFileSync(alias, [], { encoding: "utf8" }).trim()).toBe(current);
  });

  it("refuses concurrent installation without downloading or changing the launcher", async () => {
    await mkdir(join(home, ".workstation-update.lock"));
    await expect(
      installWorkstationRelease(current, release, options()),
    ).rejects.toThrow("Another update may be running");
    expect(download).not.toHaveBeenCalled();
    expect(execFileSync(alias, [], { encoding: "utf8" }).trim()).toBe(current);
  });

  it("clears a dead update's lock and staging folder, but not a live one's", async () => {
    const lock = join(home, ".workstation-update.lock");
    const staging = join(home, "releases/.update-abc123");
    await mkdir(lock);
    await mkdir(staging);
    const owner = join(lock, "owner.json");
    const started = processStart(process.pid);
    await writeFile(owner, JSON.stringify({ pid: process.pid, started }));
    await expect(
      installWorkstationRelease(current, release, options()),
    ).rejects.toThrow(`Another update is running (process ${process.pid})`);
    expect(await readdir(join(home, "releases"))).toContain(".update-abc123");
    await writeFile(owner, JSON.stringify({ pid: process.pid, started: "x" }));
    await installWorkstationRelease(current, release, options());
    expect(execFileSync(alias, [], { encoding: "utf8" }).trim()).toBe(version);
    expect(await readdir(home)).not.toContain(".workstation-update.lock");
    expect(await readdir(join(home, "releases"))).not.toContain(
      ".update-abc123",
    );
  });

  it("clears an old lock that names no owner", async () => {
    const lock = join(home, ".workstation-update.lock");
    await mkdir(lock);
    await utimes(lock, new Date(0), new Date(0));
    await installWorkstationRelease(current, release, options());
    expect(execFileSync(alias, [], { encoding: "utf8" }).trim()).toBe(version);
  });

  it("cancels on a signal, cleans up and keeps the launcher", async () => {
    const original = run.getMockImplementation()!;
    run.mockImplementation((command, args, cwd) => {
      if (command === "pnpm" && args[0] === "install")
        process.emit("SIGINT", "SIGINT");
      return original(command, args, cwd);
    });
    const before = process.listenerCount("SIGINT");
    await expect(
      installWorkstationRelease(current, release, options()),
    ).rejects.toMatchObject({ exitCode: 130 });
    expect(process.listenerCount("SIGINT")).toBe(before);
    expect(execFileSync(alias, [], { encoding: "utf8" }).trim()).toBe(current);
    expect(await readdir(home)).not.toContain(".workstation-update.lock");
    expect(await readdir(join(home, "releases"))).toEqual([current]);
  });

  it("gives npm the real SQLite path, so its prebuilt download can start", async () => {
    const original = run.getMockImplementation()!;
    let real = "";
    run.mockImplementation((command, args, cwd) => {
      if (command === "pnpm" && args[0] === "install") {
        real = join(cwd, "node_modules/.pnpm/better-sqlite3");
        execFileSync("mkdir", ["-p", real]);
        execFileSync("ln", [
          "-s",
          real,
          join(cwd, "node_modules/better-sqlite3"),
        ]);
      }
      return original(command, args, cwd);
    });
    await installWorkstationRelease(current, release, options());
    const npm = run.mock.calls.find(([command]) => command === "npm");
    expect(npm?.[1][1]).toMatch(/node_modules\/\.pnpm\/better-sqlite3$/);
  });

  it("does not overwrite an existing candidate directory", async () => {
    const existing = join(home, "releases", version);
    await mkdir(existing);
    await writeFile(join(existing, "marker"), "keep");
    await installWorkstationRelease(current, release, options());
    expect(await readFile(join(existing, "marker"), "utf8")).toBe("keep");
    expect(execFileSync(alias, [], { encoding: "utf8" }).trim()).toBe(version);
  });

  it("notifies once per day and tolerates offline failures", async () => {
    const latest = vi.fn(async () => release);
    expect(await updateNotice(current, home, 1000, latest)).toContain(
      "gwrk update",
    );
    expect(await updateNotice(current, home, 2000, latest)).toBeUndefined();
    expect(latest).toHaveBeenCalledTimes(1);
    expect(
      await updateNotice(current, home, 1000 + 86400000, latest),
    ).toContain(version);
    const offline = vi.fn(async () => {
      throw new Error("offline");
    });
    expect(
      await updateNotice(current, home, 1000 + 2 * 86400000, offline),
    ).toBeUndefined();
    expect(
      await updateNotice(current, home, 2000 + 2 * 86400000, offline),
    ).toBeUndefined();
    expect(offline).toHaveBeenCalledTimes(1);
  });
});
