/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

export function permitsStandby(method: string, url: string): boolean {
  const path = url.split("?")[0];
  if (path.startsWith("/auth/") || path.startsWith("/api/auth/")) return true;
  return (
    ["GET", "HEAD"].includes(method) &&
    (path === "/" ||
      path === "/health" ||
      path.startsWith("/health/") ||
      path === "/status" ||
      path.startsWith("/status/") ||
      path === "/api/health" ||
      path === "/api/status")
  );
}

export type DeployState =
  | "standby"
  | "promoting"
  | "active"
  | "draining"
  | "drained";
export interface DeployCommand {
  action: "status" | "promote" | "drain" | "resume";
  deadlineMs?: number;
}
interface RuntimeDependencies {
  acquire(): { release(): void };
  start(recover: boolean): Promise<void>;
  pause(): Promise<void>;
  version: string;
  slot?: "blue" | "green";
}
export class DeployRuntime {
  private state: DeployState = "standby";
  private ownership?: { release(): void };
  private changing = false;
  constructor(private readonly deps: RuntimeDependencies) {}
  status() {
    return {
      ok: true,
      state: this.state === "promoting" ? "draining" : this.state,
      slot: this.deps.slot,
      ready: ["standby", "active", "drained"].includes(this.state),
      version: this.deps.version,
      ownsEffects: Boolean(this.ownership),
    };
  }
  admitsEffects() {
    return this.state === "active";
  }
  async command(input: DeployCommand) {
    if (input.action === "status") return this.status();
    if (this.changing)
      return { ...this.status(), ok: false, error: "transition_in_progress" };
    this.changing = true;
    let restoring = false;
    try {
      if (input.action === "promote" || input.action === "resume") {
        if (this.state === "active") return this.status();
        const priorState = this.state;
        const acquired = !this.ownership;
        this.ownership ??= this.deps.acquire();
        this.state = "promoting";
        try {
          await this.deps.start(true);
        } catch (error) {
          this.state = priorState;
          if (acquired) {
            this.ownership?.release();
            this.ownership = undefined;
          }
          throw error;
        }
        this.state = "active";
        return this.status();
      }
      if (input.action !== "drain")
        return { ...this.status(), ok: false, error: "unknown_action" };
      if (!this.ownership) {
        this.state = "drained";
        return this.status();
      }
      const deadlineMs = input.deadlineMs ?? 30000;
      if (
        !Number.isInteger(deadlineMs) ||
        deadlineMs < 1 ||
        deadlineMs > 600000
      )
        return { ...this.status(), ok: false, error: "invalid_deadline" };
      this.state = "draining";
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.deps.pause(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error("drain_deadline")),
              deadlineMs,
            );
          }),
        ]);
      } catch (error) {
        restoring = true;
        void Promise.resolve()
          .then(() => this.deps.start(false))
          .then(() => {
            this.state = "active";
          })
          .catch(() => {
            this.state = "draining";
          })
          .finally(() => {
            this.changing = false;
          });
        return {
          ...this.status(),
          ok: false,
          error: error instanceof Error ? error.message : "drain_failed",
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
      this.ownership.release();
      this.ownership = undefined;
      this.state = "drained";
      return this.status();
    } catch (error) {
      return {
        ...this.status(),
        ok: false,
        error: error instanceof Error ? error.message : "transition_failed",
      };
    } finally {
      if (!restoring) this.changing = false;
    }
  }
}

export function assertPrivateRuntimeDir(runtimeDir: string) {
  const parent = lstatSync(runtimeDir);
  if (
    !parent.isDirectory() ||
    parent.isSymbolicLink() ||
    parent.uid !== process.getuid?.() ||
    (parent.mode & 0o027) !== 0
  )
    throw new Error(
      "Control socket requires a private runtime directory owned by the service user",
    );
}

export async function listenDeployControl(
  runtimeDir: string,
  runtime: DeployRuntime,
  ownsInstanceLock = false,
) {
  assertPrivateRuntimeDir(runtimeDir);
  const socketPath = join(runtimeDir, "deploy.sock");
  try {
    const existing = lstatSync(socketPath);
    if (
      !ownsInstanceLock ||
      !existing.isSocket() ||
      existing.uid !== process.getuid?.()
    )
      throw new Error("Control socket already exists");
    unlinkSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setTimeout(610000, () => socket.destroy());
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
      if (data.length > 4096) {
        socket.destroy();
        return;
      }
      const end = data.indexOf("\n");
      if (end < 0) return;
      socket.pause();
      void (async () => {
        try {
          const command = JSON.parse(data.slice(0, end)) as DeployCommand;
          if (
            !command ||
            !["status", "promote", "drain", "resume"].includes(command.action)
          )
            throw new Error("invalid_command");
          socket.end(`${JSON.stringify(await runtime.command(command))}\n`);
        } catch {
          socket.end(
            `${JSON.stringify({ ...runtime.status(), ok: false, error: "invalid_command" })}\n`,
          );
        }
      })();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      try {
        chmodSync(socketPath, 0o600);
        resolve();
      } catch (error) {
        server.close();
        reject(error);
      }
    });
  });
  return async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    try {
      unlinkSync(socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  };
}

export class RuntimeActivity {
  private readonly pending = new Set<Promise<unknown>>();
  track(work: Promise<unknown>) {
    const pending = Promise.resolve(work);
    this.pending.add(pending);
    void pending.then(
      () => this.pending.delete(pending),
      () => this.pending.delete(pending),
    );
  }
  async idle() {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
}
