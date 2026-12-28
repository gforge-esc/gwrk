/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { launchShipProcess } from "./ship-process.js";

const scratch: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const path of scratch.splice(0))
    rmSync(path, { recursive: true, force: true });
});

function fixture(source: string) {
  const cwd = mkdtempSync(join(tmpdir(), "gwrk-ship-process-"));
  scratch.push(cwd);
  const entry = join(cwd, "worker.cjs");
  writeFileSync(entry, source);
  return {
    entry,
    request: {
      cwd,
      featureId: "053-hosted-write-acceptance",
      phaseId: "phase-01",
      backend: "agy",
      maxIterations: 2,
      ciTimeout: 30,
    },
  };
}

it("keeps the lease timer running while a ship process blocks itself", async () => {
  const { entry, request } = fixture(`
    process.on('message', () => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 180);
      process.send({ exitCode: 0, prNumber: 251 }, () => process.disconnect());
    });
  `);
  let heartbeats = 0;
  const timer = setInterval(() => {
    heartbeats++;
  }, 15);
  try {
    const result = await launchShipProcess(request, {
      entry,
      timeoutMs: 5000,
      env: process.env,
    });
    expect(result).toEqual({ exitCode: 0, prNumber: 251 });
    expect(heartbeats).toBeGreaterThan(3);
  } finally {
    clearInterval(timer);
  }
});

it.skipIf(process.platform === "win32").each(["timeout", "reported failure"])(
  "terminates leftover worker processes after %s",
  async (outcome) => {
    const { entry, request } = fixture(`
    const { spawn } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    process.on('message', ({ verificationEnv }) => {
      writeFileSync('verification-home', verificationEnv.HOME);
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
        { stdio: 'ignore' });
      writeFileSync('descendant.pid', String(child.pid));
      child.unref();
      ${
        outcome === "timeout"
          ? "setInterval(() => {}, 1000);"
          : "process.send({ exitCode: 1, error: 'baseline timed out' }, () => process.disconnect());"
      }
    });
  `);
    const realKill = process.kill.bind(process);
    let groupSignals = 0;
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid < 0 && signal === "SIGKILL" && ++groupSignals > 1) {
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      }
      return realKill(pid, signal);
    });
    const run = launchShipProcess(request, { entry, timeoutMs: 1800 });
    if (outcome === "timeout") await expect(run).rejects.toThrow("timed out");
    else
      await expect(run).resolves.toEqual({
        exitCode: 1,
        error: "baseline timed out",
      });
    expect(groupSignals).toBe(1);
    const home = readFileSync(join(request.cwd, "verification-home"), "utf8");
    expect(existsSync(home)).toBe(false);
    const pid = Number(
      readFileSync(join(request.cwd, "descendant.pid"), "utf8"),
    );
    await expect
      .poll(() => {
        try {
          process.kill(pid, 0);
          return (
            process.platform === "linux" &&
            readFileSync(`/proc/${pid}/stat`, "utf8")
              .split(") ")[1]
              ?.startsWith("Z ")
          );
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === "ESRCH";
        }
      })
      .toBe(true);
  },
);

it("strips GitHub tokens from worker and verification envs while passing scopedGitToken for git", async () => {
  const { entry, request } = fixture(`
    const { existsSync, writeFileSync } = require('node:fs');
    const { join } = require('node:path');
    process.on('message', ({ verificationEnv: env, scopedGitToken }) => {
      const filtered = !process.env.GWRK_AUTH_TEST &&
        !process.env.GITHUB_WEBHOOK_SECRET &&
        !process.env.GH_TOKEN &&
        !process.env.GITHUB_TOKEN;
      const scoped = scopedGitToken === 'outbound-fixture';
      const isolated = env.HOME !== process.env.HOME &&
        existsSync(env.HOME) && env.GWRK_HOME === join(env.HOME, '.gwrk') &&
        env.CI === 'true' && env.VITEST_MAX_FORKS === '2' &&
        !env.GWRK_RUNTIME_DIR && !env.GWRK_DB_PATH &&
        !env.GWRK_AGENT_CREDENTIAL_FILE && !env.GH_TOKEN && !env.GITHUB_TOKEN &&
        !env.GIT_CONFIG_COUNT && !env.SLACK_BOT_TOKEN;
      writeFileSync('verification-home', env.HOME);
      process.send({ exitCode: filtered && scoped && isolated ? 0 : 1 }, () => process.disconnect());
    });
  `);
  await expect(
    launchShipProcess(request, {
      entry,
      timeoutMs: 5000,
      env: {
        ...process.env,
        GH_TOKEN: "outbound-fixture",
        GITHUB_TOKEN: "outbound-github-fixture",
        GWRK_AUTH_TEST: "inbound-fixture",
        GWRK_RUNTIME_DIR: "/hosted-runtime",
        GWRK_DB_PATH: "/hosted-data/live.db",
        GWRK_AGENT_CREDENTIAL_FILE: "/hosted-credentials/provider",
        GIT_CONFIG_COUNT: "1",
        SLACK_BOT_TOKEN: "slack-fixture",
        CI: "true",
        VITEST_MAX_FORKS: "2",
        GITHUB_WEBHOOK_SECRET: "inbound-fixture",
      },
    }),
  ).resolves.toEqual({ exitCode: 0 });
  const home = readFileSync(join(request.cwd, "verification-home"), "utf8");
  expect(existsSync(home)).toBe(false);
});

it("preserves a failed result for the durable ledger", async () => {
  const { entry, request } = fixture(`
    process.on('message', () => {
      process.send({ exitCode: 1, error: 'phase gate failed' }, () => process.disconnect());
    });
  `);
  await expect(
    launchShipProcess(request, { entry, timeoutMs: 5000 }),
  ).resolves.toEqual({ exitCode: 1, error: "phase gate failed" });
});
