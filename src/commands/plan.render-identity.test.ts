/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Command } from "commander";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const mocks = vi.hoisted(() => ({ render: vi.fn(async () => "Rendered"), adapter: vi.fn(), write: vi.fn() }));
vi.mock("../engine/plan-store.js", () => ({ PlanStore: vi.fn().mockImplementation(() => ({
  isEmpty: () => false, render: mocks.render,
})) }));
vi.mock("../adapters/sqlite/index.js", () => ({ createSqlitePlanStoreAdapter: mocks.adapter }));
vi.mock("../db/index.js", () => ({ getDb: () => "synthetic-db" }));
vi.mock("../utils/project-id.js", () => ({ resolveProjectId: () => "synthetic-id" }));
import { createPlanCommand } from "./plan.js";
let root: string;
let cwd: ReturnType<typeof vi.spyOn>;
let output: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "plan-identity-"));
  fs.writeFileSync(path.join(root, ".gwrkrc.json"), JSON.stringify({ project: { name: "Consumer Project" } }));
  cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  output = vi.spyOn(console, "log").mockImplementation(() => {});
  mocks.adapter.mockReturnValue({ renderToMarkdown: mocks.write });
  mocks.render.mockClear(); mocks.adapter.mockClear(); mocks.write.mockClear();
});
afterEach(() => { cwd.mockRestore(); output.mockRestore(); fs.rmSync(root, { recursive: true, force: true }); process.exitCode = 0; });
it("passes tracked project identity to stdout rendering", async () => {
  await new Command().addCommand(createPlanCommand()).parseAsync(["node", "test", "plan", "render", "--stdout"]);
  expect(mocks.render).toHaveBeenCalledWith("Consumer Project");
});
it("passes the same project identity to file rendering", async () => {
  await new Command().addCommand(createPlanCommand()).parseAsync(["node", "test", "plan", "render"]);
  expect(mocks.adapter).toHaveBeenCalledWith({ projectId: "synthetic-id", db: "synthetic-db", projectName: "Consumer Project" });
  expect(mocks.write).toHaveBeenCalledWith(path.join(root, "specs", "000-build-plan.md"));
});
it("uses the project folder when tracked identity is unavailable", async () => {
  fs.unlinkSync(path.join(root, ".gwrkrc.json"));
  await new Command().addCommand(createPlanCommand()).parseAsync(["node", "test", "plan", "render", "--stdout"]);
  expect(mocks.render).toHaveBeenCalledWith(path.basename(root));
});
