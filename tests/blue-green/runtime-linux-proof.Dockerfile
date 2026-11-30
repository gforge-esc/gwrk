# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.

FROM node:22-bookworm@sha256:7702d8aa4d5910871692af4480eb3ba86f23047a6417a44d857d06c95d060d3f
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install --global pnpm@12.18.0 && pnpm install --prod --frozen-lockfile
COPY dist ./dist
COPY tests/blue-green/runtime-linux-proof*.mjs ./tests/blue-green/
CMD ["node", "tests/blue-green/runtime-linux-proof.mjs"]
