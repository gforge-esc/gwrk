# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

FROM node:22-bookworm@sha256:7702d8aa4d5910871692af4480eb3ba86f23047a6417a44d857d06c95d060d3f
WORKDIR /candidate
RUN npm install --global pnpm@9.15.9
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile --ignore-scripts && pnpm rebuild better-sqlite3
COPY dist ./dist
COPY deploy ./deploy
COPY LICENSE README.md ./
COPY scripts/release/build-linux-release.mjs ./scripts/release/
COPY tests/blue-green/native-installer-proof.mjs ./tests/blue-green/
RUN --mount=type=tmpfs,target=/proof,size=3221225472 GWRK_NATIVE_PROOF_TMP=/proof node tests/blue-green/native-installer-proof.mjs > /tmp/native-installer-proof.json
CMD ["cat", "/tmp/native-installer-proof.json"]
