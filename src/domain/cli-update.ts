/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { z } from "zod";

const versionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.(0|[1-9]\d*))?$/;
const releaseSchema = z.object({
  tag_name: z.string(),
  draft: z.literal(false),
  prerelease: z.literal(false),
  assets: z.array(z.object({ name: z.string(), state: z.string() })),
});

export interface LatestRelease {
  tag: string;
  version: string;
  archiveName: string;
}

function versionParts(version: string): bigint[] {
  const match = versionPattern.exec(version);
  if (!match) throw new Error(`Unsupported CLI version: ${version}`);
  const stage = { alpha: 0n, beta: 1n, rc: 2n }[match[4]] ?? 3n;
  return [
    BigInt(match[1]),
    BigInt(match[2]),
    BigInt(match[3]),
    stage,
    BigInt(match[5] ?? 0),
  ];
}

export function parseLatestRelease(input: unknown): LatestRelease {
  const parsed = releaseSchema.safeParse(input);
  if (!parsed.success)
    throw new Error("GitHub Latest is not a published release.");
  const { tag_name: tag, assets } = parsed.data;
  const version = tag.slice("cli-v".length);
  if (
    !tag.startsWith("cli-v") ||
    !versionPattern.test(version) ||
    /-(alpha|rc)\./.test(version)
  ) {
    throw new Error("GitHub Latest is not a supported beta or GA CLI release.");
  }
  const archiveName = `gwrk-${tag}.tgz`;
  for (const name of [
    archiveName,
    `${archiveName}.sha256`,
    "release-manifest.json",
  ]) {
    if (
      assets.filter(
        (asset) => asset.name === name && asset.state === "uploaded",
      ).length !== 1
    ) {
      throw new Error(`Latest release is missing its verified asset: ${name}`);
    }
  }
  return { tag, version, archiveName };
}

export function newerRelease(current: string, latest: LatestRelease): boolean {
  const installed = versionParts(current);
  const available = versionParts(latest.version);
  for (const [index, part] of available.entries()) {
    if (part !== installed[index]) return part > installed[index];
  }
  return false;
}

export function shouldCheckForUpdate(input: {
  interactive: boolean;
  args: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
}): boolean {
  const { interactive, args, env } = input;
  return (
    interactive &&
    !env.CI &&
    env.GWRK_NO_UPDATE_CHECK !== "1" &&
    env.GWRK_AGENT !== "1" &&
    !env.GWRK_RUNTIME_DIR &&
    !args.some(
      (arg) =>
        ["update", "server", "--agent", "--format"].includes(arg) ||
        arg.startsWith("--format="),
    )
  );
}
