/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { createHttpClientCredentialProvider } from "../auth/http-client-credential.js";
import {
  RemoteClientError,
  type RemoteClientErrorCode,
  RemoteServerClient,
  type RemoteServerClientOptions,
  type RemoteServerConfig,
  type ResolveRemoteServerConfigInput,
  resolveRemoteServerConfig,
} from "./remote-client.js";

export {
  RemoteClientError,
  RemoteServerClient,
  resolveRemoteServerConfig,
  type RemoteClientErrorCode,
  type RemoteServerClientOptions,
  type RemoteServerConfig,
  type ResolveRemoteServerConfigInput,
};

export interface CreateConfiguredRemoteClientInput
  extends ResolveRemoteServerConfigInput {
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface ConfiguredRemoteClient {
  readonly config: RemoteServerConfig;
  readonly client: RemoteServerClient;
}

export function createConfiguredRemoteClient(
  input: CreateConfiguredRemoteClientInput,
): ConfiguredRemoteClient | null {
  const config = resolveRemoteServerConfig(input);
  if (config === null) {
    return null;
  }

  const credentials = createHttpClientCredentialProvider({
    credentialFile: config.credentialFile,
    boundOrigin: config.credentialOrigin,
  });

  const client = new RemoteServerClient({
    baseUrl: config.serverUrl,
    credentials,
    ...(config.credentialOrigin !== undefined
      ? { boundOrigin: config.credentialOrigin }
      : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
  });

  return { config, client };
}
