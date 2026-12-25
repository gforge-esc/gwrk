/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { processStart } from "../../utils/process-identity.js";

/** Older releases write no owner. Their steps cannot add up to this long. */
const OWNERLESS_STALE_MS = 30 * 60 * 1000;

interface Owner {
  pid: number;
  started: string;
}

async function readOwner(lock: string): Promise<Owner | undefined> {
  try {
    const owner = JSON.parse(await readFile(join(lock, "owner.json"), "utf8"));
    return Number.isSafeInteger(owner.pid) && owner.pid > 0 && owner.started
      ? owner
      : undefined;
  } catch {
    return undefined;
  }
}

/** Why the lock still counts, or undefined when its update has ended. */
async function activeReason(lock: string): Promise<string | undefined> {
  const owner = await readOwner(lock);
  if (owner)
    return processStart(owner.pid) === owner.started
      ? `Another update is running (process ${owner.pid}).`
      : undefined;
  const info = await stat(lock).catch(() => undefined);
  if (!info || Date.now() - info.mtimeMs > OWNERLESS_STALE_MS) return undefined;
  return `Another update may be running. If none is, remove ${lock} and retry.`;
}

/** Take the update lock, clearing one whose process has ended. */
export async function acquireUpdateLock(
  lock: string,
): Promise<() => Promise<void>> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await mkdir(lock, { mode: 0o700 });
      await writeFile(
        join(lock, "owner.json"),
        JSON.stringify({
          pid: process.pid,
          started: processStart(process.pid),
        }),
        { mode: 0o600 },
      );
      return () => rm(lock, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const reason = await activeReason(lock);
    if (reason) throw new Error(reason);
    // Rename first, so only one waiting update clears the old lock.
    const old = `${lock}.${randomUUID()}`;
    if (
      await rename(lock, old).then(
        () => true,
        () => false,
      )
    )
      await rm(old, { recursive: true, force: true });
  }
  throw new Error(`Could not take the update lock ${lock}. Retry the update.`);
}
