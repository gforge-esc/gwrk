/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { gwrkHome } from "../adapters/config/paths.js";
import {
  bootstrapWorkstationRelease,
  readLatestRelease,
} from "../adapters/release/workstation-update.js";
import { createStepReporter } from "../utils/progress.js";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(`Usage: node install-workstation.mjs [--help]

Install or repair the latest promoted GWRK workstation release under GWRK_HOME
(default ~/.gwrk). The installer verifies the release archive and manifest.
It builds and tests the SQLite native binding using this Node runtime.
An existing launcher and project data are preserved until verification passes.

After installation, add the GWRK home bin directory to PATH. Future releases
can be installed with gwrk update. Use Node 20 or newer on macOS or Linux.`);
} else if (args.length) {
  console.error("Unknown argument. Run node install-workstation.mjs --help.");
  process.exitCode = 2;
} else {
  try {
    const release = await readLatestRelease();
    console.log(`Installing verified gwrk ${release.version}...`);
    await bootstrapWorkstationRelease(release, {
      step: createStepReporter(
        (chunk) => process.stderr.write(chunk),
        process.stderr.isTTY === true,
      ),
    });
    console.log(
      `Installed gwrk ${release.version}. Add ${gwrkHome()}/bin to PATH, then run gwrk --version.`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = (error as { exitCode?: number }).exitCode ?? 1;
  }
}
