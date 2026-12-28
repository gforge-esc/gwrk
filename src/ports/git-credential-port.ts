/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Resolves a scoped GitHub token for a specific lowercase GitHub owner/org.
 * Implementations must fail closed without falling back across organizations.
 */
export interface GitCredentialPort {
  resolveOrgToken(owner: string): string | null;
}
