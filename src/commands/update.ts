/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { Command } from "commander";
import { writeScopedStderr } from "../adapters/cli/output-scope.js";
import {
  installWorkstationRelease,
  readLatestRelease,
} from "../adapters/release/workstation-update.js";
import { newerRelease } from "../domain/cli-update.js";
import { resolveFormat } from "../utils/output.js";
import { createStepReporter } from "../utils/progress.js";
import { CommandError, withSignal } from "../utils/signal.js";

export function createUpdateCommand(current: string): Command {
  return new Command("update")
    .description(
      "Check for and install the latest verified workstation release",
    )
    .option(
      "--check",
      "Check for a newer promoted beta or GA release without installing",
    )
    .option(
      "--repair",
      "Reinstall and verify the native SQLite binding even when already current",
    )
    .addHelpText(
      "after",
      `
Examples:
  gwrk update --check
  gwrk update
  gwrk update --repair
  gwrk --format json update --check

The command checks GitHub Latest and never downgrades. Before activation it
verifies the archive checksum, manifest, package inventory and CLI runtime.
An update keeps the previous release and project data on disk.
It shows each step with its elapsed time. Ctrl-C cancels it safely.
Installations under ~/.gwrk (or GWRK_HOME) are supported on macOS and Linux.
Hosted runners use the production deployment workflow.

Interactive CLI commands check for updates at most daily and print a notice.
Set GWRK_NO_UPDATE_CHECK=1 to disable notices. Explicit checks still work.
`,
    )
    .action(
      async (opts: { check?: boolean; repair?: boolean }, command: Command) => {
        await withSignal("update", async () => {
          if (opts.check && opts.repair)
            throw new CommandError("Use either --check or --repair.", 2);
          const output = resolveFormat(command);
          const step = createStepReporter(
            writeScopedStderr,
            process.stderr.isTTY === true,
          );
          const release = await step(
            "Checking GitHub for the latest release",
            () => readLatestRelease(),
          );
          const available = newerRelease(current, release);
          const repair = Boolean(opts.repair) && current === release.version;
          if (opts.repair && !available && !repair)
            throw new CommandError(
              "GitHub Latest is older than this CLI. Refusing to downgrade.",
            );
          const install = !opts.check && (available || repair);
          if (install)
            await installWorkstationRelease(current, release, {
              ...(repair ? { repair: true } : {}),
              step,
            }).catch((error: Error & { exitCode?: number }) => {
              throw error.exitCode
                ? new CommandError(error.message, error.exitCode)
                : error;
            });
          const installed = install ? release.version : current;
          output.write(
            output.isJson
              ? {
                  installed,
                  latest: release.version,
                  available,
                  updated: installed !== current,
                  ...(opts.repair ? { repaired: repair } : {}),
                }
              : available
                ? opts.check
                  ? `gwrk ${release.version} is available (installed ${current}). Run gwrk update to install it.\n`
                  : `Updated gwrk from ${current} to ${installed}.\n`
                : repair
                  ? `Repaired gwrk ${current}.\n`
                  : `gwrk ${current} is up to date (Latest: ${release.version}).\n`,
          );
        });
      },
    );
}
