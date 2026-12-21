/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { Command } from "commander";
import {
  installWorkstationRelease,
  readLatestRelease,
} from "../adapters/release/workstation-update.js";
import { newerRelease } from "../domain/cli-update.js";
import { resolveFormat } from "../utils/output.js";
import { withSignal } from "../utils/signal.js";

export function createUpdateCommand(current: string): Command {
  return new Command("update")
    .description(
      "Check for and install the latest verified workstation release",
    )
    .option(
      "--check",
      "Check for a newer promoted beta or GA release without installing",
    )
    .addHelpText(
      "after",
      `
Examples:
  gwrk update --check
  gwrk update
  gwrk --format json update --check

The command checks GitHub Latest and never downgrades. Before activation it
verifies the archive checksum, manifest, package inventory and CLI runtime.
An update keeps the previous release and project data on disk.
Installations under ~/.gwrk (or GWRK_HOME) are supported on macOS and Linux.
Hosted runners use the production deployment workflow.

Interactive CLI commands check for updates at most daily and print a notice.
Set GWRK_NO_UPDATE_CHECK=1 to disable notices. Explicit checks still work.
`,
    )
    .action(async (opts: { check?: boolean }, command: Command) => {
      await withSignal("update", async () => {
        const output = resolveFormat(command);
        const release = await readLatestRelease();
        const available = newerRelease(current, release);
        if (available && !opts.check)
          await installWorkstationRelease(current, release);
        const installed = available && !opts.check ? release.version : current;
        output.write(
          output.isJson
            ? {
                installed,
                latest: release.version,
                available,
                updated: installed !== current,
              }
            : available
              ? opts.check
                ? `gwrk ${release.version} is available (installed ${current}). Run gwrk update to install it.\n`
                : `Updated gwrk from ${current} to ${installed}.\n`
              : `gwrk ${current} is up to date (Latest: ${release.version}).\n`,
        );
      });
    });
}
