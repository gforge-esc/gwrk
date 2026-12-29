/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { expect, it, vi } from "vitest";
import { DeployRuntime } from "./deploy-runtime.js";

it("starts standby and holds effects ownership only while promoted", async () => {
  const release = vi.fn();
  const start = vi.fn().mockResolvedValue(undefined);
  const pause = vi.fn().mockResolvedValue(undefined);
  const runtime = new DeployRuntime({
    acquire: () => ({ release }),
    start,
    pause,
    version: "fixture",
  });
  expect(runtime.status()).toMatchObject({ state: "standby", ready: true });
  expect(start).not.toHaveBeenCalled();
  expect(await runtime.command({ action: "promote" })).toMatchObject({
    ok: true,
    state: "active",
  });
  expect(
    await runtime.command({ action: "drain", deadlineMs: 100 }),
  ).toMatchObject({ ok: true, state: "drained" });
  expect(release).toHaveBeenCalledOnce();
  expect(await runtime.command({ action: "resume" })).toMatchObject({
    state: "active",
  });
});

it("retains ownership and resumes intake on drain deadline without cancelling work", async () => {
  const release = vi.fn();
  const start = vi.fn().mockResolvedValue(undefined);
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const runtime = new DeployRuntime({
    acquire: () => ({ release }),
    start,
    pause: () => pending,
    version: "fixture",
  });
  await runtime.command({ action: "promote" });
  expect(
    await runtime.command({ action: "drain", deadlineMs: 5 }),
  ).toMatchObject({ ok: false, state: "draining" });
  expect(release).not.toHaveBeenCalled();
  expect(start).toHaveBeenLastCalledWith(false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  finish();
  await pending;
  expect(runtime.status().state).toBe("active");
  expect(release).not.toHaveBeenCalled();
});

it("does not start effects when ownership acquisition fails", async () => {
  const start = vi.fn();
  const runtime = new DeployRuntime({
    acquire: () => {
      throw new Error("busy");
    },
    start,
    pause: vi.fn(),
    version: "fixture",
  });
  expect(await runtime.command({ action: "promote" })).toMatchObject({
    ok: false,
    state: "standby",
  });
  expect(start).not.toHaveBeenCalled();
});

it("waits for old transport shutdown before restoring a timed-out drain", async () => {
  let stopped!: () => void;
  const transportStopped = new Promise<void>((resolve) => {
    stopped = resolve;
  });
  const release = vi.fn();
  const restart = vi.fn();
  const runtime = new DeployRuntime({
    acquire: () => ({ release }),
    version: "fixture",
    pause: () => transportStopped,
    start: async (recover) => {
      if (!recover) {
        await transportStopped;
        restart();
      }
    },
  });
  await runtime.command({ action: "promote" });
  expect(
    await runtime.command({ action: "drain", deadlineMs: 5 }),
  ).toMatchObject({ ok: false, state: "draining", ownsEffects: true });
  expect(restart).not.toHaveBeenCalled();
  expect(runtime.admitsEffects()).toBe(false);
  expect(await runtime.command({ action: "resume" })).toMatchObject({
    ok: false,
    error: "transition_in_progress",
  });
  stopped();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(runtime.admitsEffects()).toBe(true);
  expect(restart).toHaveBeenCalledOnce();
  expect(release).not.toHaveBeenCalled();
});

it("rolls back state and newly acquired ownership when promote start throws", async () => {
  const release = vi.fn();
  const start = vi
    .fn()
    .mockRejectedValueOnce(new Error("missing org token"))
    .mockResolvedValueOnce(undefined);
  const runtime = new DeployRuntime({
    acquire: () => ({ release }),
    start,
    pause: vi.fn(),
    version: "fixture",
  });
  expect(await runtime.command({ action: "promote" })).toMatchObject({
    ok: false,
    state: "standby",
    ownsEffects: false,
    error: "missing org token",
  });
  expect(release).toHaveBeenCalledOnce();
  expect(await runtime.command({ action: "promote" })).toMatchObject({
    ok: true,
    state: "active",
    ownsEffects: true,
  });
});
