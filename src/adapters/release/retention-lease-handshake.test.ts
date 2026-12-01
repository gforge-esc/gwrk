/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  spawn: undefined as undefined | (() => unknown),
  close: undefined as undefined | (() => Promise<void>),
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: () => fixture.spawn?.(),
}));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  open: async () => ({ fd: 101, close: () => fixture.close?.() }),
}));
import { acquireFlockLease } from "./retention-lock.js";

afterEach(() => vi.useRealTimers());

describe("run lease acquisition handshake", () => {
  it("recognizes contention when the child exits while the parent descriptor closes", async () => {
    vi.useFakeTimers();
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      kill: vi.fn(),
      exitCode: null as number | null,
    });
    let closeObserved!: () => void;
    const closing = new Promise<void>((resolve) => {
      closeObserved = resolve;
    });
    fixture.spawn = () => child;
    fixture.close = async () => {
      child.exitCode = 75;
      child.emit("exit", 75);
      child.stdin.destroy();
      child.stdout.destroy();
      closeObserved();
    };
    const acquisition = expect(
      acquireFlockLease("/controlled-lease"),
    ).resolves.toBeNull();
    void acquisition.catch(() => {});
    await closing;
    await vi.runAllTimersAsync();
    await acquisition;
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("returns a release callback after an early successful handshake", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      kill: vi.fn(),
    });
    fixture.spawn = () => child;
    fixture.close = async () => {
      child.stdout.write("held\n");
    };
    child.stdin.once("finish", () => {
      child.emit("exit", 0);
      child.stdin.destroy();
      child.stdout.destroy();
    });
    const release = await acquireFlockLease("/controlled-lease");
    expect(release).toBeTypeOf("function");
    await release?.();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("captures a spawn error emitted while the parent descriptor closes", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      kill: vi.fn(),
    });
    fixture.spawn = () => child;
    fixture.close = async () => {
      child.emit("error", new Error("private provider detail"));
      child.stdin.destroy();
      child.stdout.destroy();
    };
    await expect(acquireFlockLease("/controlled-lease")).rejects.toThrow(
      "Run lease could not be acquired.",
    );
  });
});
