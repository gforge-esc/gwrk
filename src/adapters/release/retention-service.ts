/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Discovers the release the gwrk systemd unit runs now and the paths it is
// configured with. Same identity rule as rollback-release.sh. Reads only the
// MainPID command line, working directory and listed path variables. Errors
// never include process arguments or environment values.

import { execFile, execFileSync } from "node:child_process";
import { readFile, readlink, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  SERVICE_BUSY_STATES,
  SERVICE_PATH_VARIABLES,
  environmentPaths,
  identifyLaunch,
  parseSystemdShow,
  unitConfiguredPaths,
} from "../../domain/retention-policy.js";
import type {
  RunningService,
  RunningServicePort,
} from "../../ports/retention-port.js";

export interface ServiceProbe {
  effectiveEnvironment?(
    unit: string,
    user: string,
    group: string,
  ): Promise<string[]>;
  systemctl(args: readonly string[]): Promise<{ code: number; stdout: string }>;
  readProc(path: string): Promise<Buffer>;
  readlink(path: string): Promise<string>;
  realpath(path: string): Promise<string>;
}

const PROPERTIES = [
  "User",
  "Group",
  "LoadState",
  "ActiveState",
  "MainPID",
  "WorkingDirectory",
  "ReadWritePaths",
  "ReadOnlyPaths",
  "StateDirectory",
  "RuntimeDirectory",
];

const UNIT = /^[a-zA-Z0-9@_.-]+\.service$/;

export const nodeServiceProbe: ServiceProbe = {
  async effectiveEnvironment(unit, user, group) {
    const manager = "org.freedesktop.systemd1";
    const bus = (...args: string[]) =>
      execFileSync(
        "busctl",
        [
          "--system",
          "--json=short",
          "--no-pager",
          "--allow-interactive-authorization=no",
          "--timeout=5s",
          ...args,
        ],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 6000,
        },
      );
    const [unitPath] = JSON.parse(
      bus(
        "call",
        manager,
        "/org/freedesktop/systemd1",
        `${manager}.Manager`,
        "LoadUnit",
        "s",
        unit,
      ),
    ).data;
    const [environment, files, pass, unset] = bus(
      "get-property",
      manager,
      unitPath,
      `${manager}.Service`,
      "Environment",
      "EnvironmentFiles",
      "PassEnvironment",
      "UnsetEnvironment",
    )
      .trim()
      .split("\n")
      .map((line: string) => JSON.parse(line).data);
    const affectsPath = (entry: string) =>
      (SERVICE_PATH_VARIABLES as readonly string[]).includes(
        entry.split("=", 1)[0] ?? "",
      );
    // systemd applies file syntax, overrides and precedence. Never log its output.
    const output = execFileSync(
      "systemd-run",
      [
        "--system",
        "--pipe",
        "--wait",
        "--collect",
        "--quiet",
        "--no-ask-password",
        "--property=RuntimeMaxSec=10s",
        `--uid=${user}`,
        `--gid=${group}`,
        ...environment
          .filter(affectsPath)
          .map((entry: string) => `--setenv=${entry}`),
        ...files.map(
          ([file, optional]: [string, boolean]) =>
            `--property=EnvironmentFile=${optional ? "-" : ""}${file}`,
        ),
        ...pass
          .filter(affectsPath)
          .map((name: string) => `--property=PassEnvironment=${name}`),
        ...unset
          .filter(affectsPath)
          .map(
            (entry: string) =>
              `--property=UnsetEnvironment=${JSON.stringify(entry)}`,
          ),
        "--",
        "/usr/bin/env",
        "-0",
      ],
      { stdio: ["ignore", "pipe", "ignore"], timeout: 15000 },
    );
    return output.toString("utf8").split("\0").filter(affectsPath);
  },
  systemctl: (args) =>
    new Promise((resolve, reject) => {
      execFile(
        "systemctl",
        [...args],
        {
          timeout: 15_000,
          maxBuffer: 1024 * 1024,
          env: { LC_ALL: "C", PATH: process.env.PATH ?? "" },
        },
        (error, stdout) => {
          if (error && typeof error.code !== "number") return reject(error);
          resolve({
            code: error ? Number(error.code) : 0,
            stdout: String(stdout),
          });
        },
      );
    }),
  readProc: (path) => readFile(path),
  readlink: (path) => readlink(path),
  realpath: (path) => realpath(path),
};

const split = (buffer: Buffer) =>
  buffer
    .toString("utf8")
    .split("\0")
    .filter((part, index, all) => part !== "" || index < all.length - 1);

export function createSystemdServicePort(input: {
  unit: string;
  releaseRoot: string;
  probe?: ServiceProbe;
}): RunningServicePort {
  const { unit, releaseRoot } = input;
  if (unit.includes(",")) {
    const names = unit.split(",");
    if (
      names.length > 3 ||
      new Set(names).size !== names.length ||
      names.some((name) => !UNIT.test(name))
    ) {
      throw new Error("Choose at most three distinct systemd service names.");
    }
    const services = names.map((name) =>
      createSystemdServicePort({ ...input, unit: name }),
    );
    return {
      async discover() {
        const results = await Promise.all(
          services.map((service) => service.discover()),
        );
        return {
          releases: [...new Set(results.flatMap((result) => result.releases))],
          configuredPaths: [
            ...new Set(results.flatMap((result) => result.configuredPaths)),
          ],
        };
      },
    };
  }
  if (unit !== "none" && !UNIT.test(unit))
    throw new Error("Choose a valid systemd unit name, or none.");
  const probe = input.probe ?? nodeServiceProbe;
  const unidentified = (detail: string) =>
    new Error(
      `Could not identify the running service ${unit}: ${detail}. Retention stopped.`,
    );

  return {
    async discover(): Promise<RunningService> {
      if (unit === "none") return { releases: [], configuredPaths: [] };
      let shown: { code: number; stdout: string };
      try {
        shown = await probe.systemctl([
          "show",
          "--no-pager",
          `--property=${PROPERTIES.join(",")}`,
          unit,
        ]);
      } catch {
        throw unidentified("systemctl is unavailable");
      }
      if (shown.code !== 0) throw unidentified("systemctl show failed");
      const fields = parseSystemdShow(shown.stdout);
      if (fields.LoadState === "not-found")
        return { releases: [], configuredPaths: [] };
      if (fields.LoadState !== "loaded")
        throw unidentified(
          `unit load state is ${fields.LoadState ?? "unknown"}`,
        );
      const pid = fields.MainPID ?? "";
      if (!/^(0|[1-9]\d*)$/.test(pid)) throw unidentified("invalid MainPID");
      const paths = new Set(unitConfiguredPaths(fields));
      try {
        if (!probe.effectiveEnvironment) throw new Error("unavailable");
        const configured = await probe.effectiveEnvironment(
          unit,
          fields.User || "root",
          fields.Group || fields.User || "root",
        );
        if (
          configured.some((entry) => {
            const value = entry.slice(entry.indexOf("=") + 1);
            return value !== "" && !value.startsWith("/");
          })
        )
          throw new Error("relative path");
        for (const path of environmentPaths(configured)) paths.add(path);
      } catch {
        throw unidentified("effective configured paths could not be resolved");
      }
      const state = fields.ActiveState ?? "";
      if (pid === "0") {
        if ((SERVICE_BUSY_STATES as readonly string[]).includes(state))
          throw new Error(
            `Running service ${unit} is ${state} with no MainPID. Retention stopped.`,
          );
        return { releases: [], configuredPaths: [...paths].sort() };
      }

      const refuse = (what: string) =>
        new Error(
          `The running service ${unit} ${what}. Retention stopped before deletion.`,
        );
      let argv: string[];
      let environment: string[];
      let cwd: string;
      try {
        argv = split(await probe.readProc(`/proc/${pid}/cmdline`));
      } catch {
        throw refuse("process command could not be inspected");
      }
      const cli = argv[1];
      const cliRealpath = cli
        ? await probe.realpath(cli).catch(() => null)
        : null;
      const launch = identifyLaunch(
        argv,
        cliRealpath,
        join(releaseRoot, "releases"),
      );
      if (!launch.ok)
        throw refuse(`does not run a canonical release under ${releaseRoot}`);
      try {
        environment = split(await probe.readProc(`/proc/${pid}/environ`));
        cwd = await probe.readlink(`/proc/${pid}/cwd`);
      } catch {
        throw refuse("environment could not be inspected");
      }
      for (const path of environmentPaths(environment)) paths.add(path);
      if (cwd.startsWith("/")) paths.add(cwd);
      return { releases: [launch.version], configuredPaths: [...paths].sort() };
    },
  };
}
