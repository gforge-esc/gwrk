/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import fs from "node:fs";
import { HarvestWatcher } from "/app/dist/server/harvest-watcher.js";
import { startServer } from "/app/dist/server/index.js";
if (process.env.GWRK_DEPLOY_SLOT === "blue") {
  HarvestWatcher.prototype.runCheck = async () => {
    const base = "/tmp/gwrk-slot-synthetic";
    if (fs.existsSync(`${base}/work-finished`)) return;
    fs.writeFileSync(`${base}/work-started`, "synthetic harvest started");
    await new Promise((resolve) => {
      const timer = setInterval(() => {
        if (fs.existsSync(`${base}/release-work`)) {
          clearInterval(timer);
          resolve();
        }
      }, 10);
    });
    fs.writeFileSync(`${base}/work-finished`, "synthetic harvest completed");
  };
}
const config = {
  project: { name: "Synthetic Slot" },
  agents: { define: "agy", implement: "agy" },
  server: {
    port: Number(process.env.GWRK_LISTEN_PORT),
    host: "127.0.0.1",
    heartbeatIntervalMs: 1000,
    networkCheckIntervalMs: 1000,
  },
  parallelism: {
    local: { maxCpu: 80, maxMem: 80, minDiskGb: 1, maxClones: 1 },
    cloud: { maxConcurrent: 1 },
  },
};
const server = await startServer(config, {
  handleSignals: false,
  projectRoot: "/tmp/gwrk-slot-synthetic/repo",
  useProjectRegistry: true,
  transport: "trusted_local",
});
process.on("SIGTERM", () => {
  void server.close().then(() => process.exit(0));
});
