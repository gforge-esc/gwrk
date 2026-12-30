/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * @phase 1
 */

import os from "node:os";
import { describe, expect, it } from "vitest";
import * as toolchain from "./toolchain.js";
import type { ProjectProfile } from "./types.js";

const { resolveBuildCommand } = toolchain;

const profile = { type: "fixture" } as ProjectProfile;
const node = { hasPackageJson: true, hasPackageBuildScript: true };

describe("Build command from supplied manifest facts", () => {
  it("prefers explicit commands, including an explicit opt-out", () => {
    expect(
      resolveBuildCommand({ ...profile, toolchain: { build: null } }, node),
    ).toBeNull();
    expect(
      resolveBuildCommand({ ...profile, toolchain: { build: "make" } }, node),
    ).toBe("make");
  });

  it("applies package-manager precedence and preserves the Node manifest boundary", () => {
    expect(
      resolveBuildCommand(profile, {
        ...node,
        hasPnpmLock: true,
        hasYarnLock: true,
      }),
    ).toBe("pnpm build");
    expect(resolveBuildCommand(profile, { ...node, hasYarnLock: true })).toBe(
      "yarn build",
    );
    expect(resolveBuildCommand(profile, node)).toBe("npm run build");
    expect(
      resolveBuildCommand(profile, {
        hasPackageJson: true,
        hasCargoToml: true,
      }),
    ).toBeNull();
  });

  it("infers Rust and Go independently of the current directory", () => {
    const cwd = process.cwd();
    try {
      for (const location of [cwd, os.tmpdir()]) {
        process.chdir(location);
        expect(
          resolveBuildCommand(profile, { hasCargoToml: true, hasGoMod: true }),
        ).toBe("cargo build");
        expect(resolveBuildCommand(profile, { hasGoMod: true })).toBe(
          "go build ./...",
        );
        expect(resolveBuildCommand(profile)).toBeNull();
      }
    } finally {
      process.chdir(cwd);
    }
  });
});

describe("FR-005: formats generated test files via ProjectProfile and rejects unformatted or lint-failing output", () => {
  type GetFormatCommandFn = (
    profile: ProjectProfile,
    files: string[],
  ) => string | null;

  function requireGetFormatCommand(): GetFormatCommandFn {
    const fn = (
      toolchain as unknown as { getFormatCommand?: GetFormatCommandFn }
    ).getFormatCommand;
    expect(typeof fn).toBe("function");
    return fn as GetFormatCommandFn;
  }

  it("TR-005 / US-003: returns null for empty file lists and node-test profiles without a formatter or primary linter", () => {
    const getFormatCommand = requireGetFormatCommand();

    expect(
      getFormatCommand(
        {
          type: "pnpm-monorepo",
          stack: { language: "TypeScript" },
          toolchain: { primary: "biome", formatter: "biome" },
        },
        [],
      ),
    ).toBeNull();

    expect(
      getFormatCommand(
        {
          type: "javascript",
          stack: { language: "JavaScript" },
          toolchain: { test: "node-test" },
        },
        ["src/sample.test.mjs"],
      ),
    ).toBeNull();
  });

  it("TR-005 / US-003: resolves Biome, Prettier, Black, Rustfmt, Gofmt, and Ruff format commands from ProjectProfile", () => {
    const getFormatCommand = requireGetFormatCommand();

    expect(
      getFormatCommand(
        {
          type: "pnpm-monorepo",
          stack: { language: "TypeScript" },
          toolchain: { primary: "biome", formatter: "biome" },
        },
        ["src/a.test.ts", "src/b.test.ts"],
      ),
    ).toBe(
      "pnpm biome format --write src/a.test.ts src/b.test.ts --no-errors-on-unmatched",
    );

    expect(
      getFormatCommand(
        {
          type: "pnpm-monorepo",
          stack: { language: "TypeScript" },
        },
        ["src/a.test.ts"],
      ),
    ).toBe(
      "pnpm biome format --write src/a.test.ts --no-errors-on-unmatched",
    );

    expect(
      getFormatCommand(
        {
          type: "javascript",
          stack: { language: "JavaScript" },
          toolchain: { formatter: "prettier", test: "node-test" },
        },
        ["src/a.test.mjs"],
      ),
    ).toBe("npx prettier --write src/a.test.mjs");

    expect(
      getFormatCommand(
        {
          type: "python",
          stack: { language: "Python" },
          toolchain: { formatter: "black" },
        },
        ["tests/test_a.py"],
      ),
    ).toBe("black tests/test_a.py");

    expect(
      getFormatCommand(
        {
          type: "python",
          stack: { language: "Python" },
          toolchain: { primary: "ruff" },
        },
        ["tests/test_a.py"],
      ),
    ).toBe("ruff format tests/test_a.py");

    expect(
      getFormatCommand(
        {
          type: "rust",
          stack: { language: "Rust" },
        },
        ["tests/integration.rs"],
      ),
    ).toBe("rustfmt tests/integration.rs");

    expect(
      getFormatCommand(
        {
          type: "go",
          stack: { language: "Go" },
        },
        ["cmd/runner_test.go"],
      ),
    ).toBe("gofmt -w cmd/runner_test.go");
  });

  it("TR-005 / US-003: produces deterministic outputs for equal inputs", () => {
    const getFormatCommand = requireGetFormatCommand();
    const tsProfile: ProjectProfile = {
      type: "pnpm-monorepo",
      stack: { language: "TypeScript" },
      toolchain: { primary: "biome", formatter: "biome" },
    };
    const first = getFormatCommand(tsProfile, ["src/x.test.ts"]);
    const second = getFormatCommand(tsProfile, ["src/x.test.ts"]);
    expect(first).toBe(second);
  });
});
