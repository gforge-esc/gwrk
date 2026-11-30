/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

export interface ShipBranchPolicy {
  trunkBranch: string;
  branchName: string;
  baseRef: string;
}

export function resolveShipBranchPolicy(input: {
  feature: string;
  trunkBranch: string;
  branchPrefix?: string;
  baseRef: string;
}): ShipBranchPolicy {
  const branchName = `${input.branchPrefix ?? "feat/"}${input.feature}`;
  if (
    ![branchName, input.trunkBranch].every((ref) =>
      /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(ref),
    )
  )
    throw new Error("Invalid ship branch policy");
  if (branchName === input.trunkBranch)
    throw new Error("Ship branch must differ from trunk");
  return { trunkBranch: input.trunkBranch, branchName, baseRef: input.baseRef };
}
