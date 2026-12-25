/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import { spawn } from "node:child_process";

export class UpdateCancelledError extends Error {
  readonly exitCode = 130;
  constructor() {
    super("Update cancelled. The installed release was not changed.");
    this.name = "UpdateCancelledError";
  }
}

/**
 * Run one update step without blocking, so progress and Ctrl-C keep working.
 * The step gets its own process group, so stopping it also stops a compiler.
 */
export function runStep(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    maxOutput: number;
    signal: AbortSignal;
  },
): Promise<string> {
  const { cwd, env, timeoutMs, maxOutput, signal } = options;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new UpdateCancelledError());
    const child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const name = [command, ...args].join(" ");
    let stdout = "";
    let stderr = "";
    let failure: Error | undefined;
    const stop = (reason: Error) => {
      failure ??= reason;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // The group has already ended.
      }
    };
    const cancel = () => stop(new UpdateCancelledError());
    const timer = setTimeout(
      () =>
        stop(new Error(`Timed out after ${timeoutMs / 1000} seconds: ${name}`)),
      timeoutMs,
    );
    const guard = () => {
      if (stdout.length + stderr.length > maxOutput)
        stop(new Error(`Too much output: ${name}`));
    };
    signal.addEventListener("abort", cancel, { once: true });
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
      guard();
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
      guard();
    });
    child.once("error", (error) => {
      failure ??= error;
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      if (failure) return reject(failure);
      if (code === 0) return resolve(stdout);
      const detail = (stderr.trim() || stdout.trim()).slice(-2000);
      reject(new Error(`Command failed: ${name}\n${detail}`));
    });
  });
}
