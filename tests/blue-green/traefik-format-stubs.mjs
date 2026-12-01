/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import http from "node:http";
for (const [slot, port] of [
  ["blue", 18790],
  ["green", 18791],
]) {
  http
    .createServer((request, response) => {
      if (request.url === "/" && request.headers["x-forwarded-uri"]) {
        if (request.headers["x-proof-admission"] !== "allow")
          response.writeHead(403).end("admission denied");
        else
          response
            .writeHead(200, {
              "x-proof-admission-verified": "yes",
              "x-proof-admission-slot": slot,
            })
            .end();
        return;
      }
      response.setHeader("x-gwrk-deploy-slot", slot);
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          slot,
          admission: request.headers["x-proof-admission-verified"],
          admissionSlot: request.headers["x-proof-admission-slot"],
          authentication: request.headers["x-proof-auth-verified"],
        }),
      );
    })
    .listen(port, "127.0.0.1");
}
http
  .createServer((request, response) => {
    if (
      request.headers["x-forwarded-method"] !== "GET" ||
      request.headers["x-forwarded-uri"] !== "/api/proof"
    ) {
      response.writeHead(400).end("forwarded admission context missing");
      return;
    }
    if (request.url === "/auth") {
      if (request.headers["x-proof-auth"] !== "allow")
        response.writeHead(401).end("authentication denied");
      else response.writeHead(200, { "x-proof-auth-verified": "yes" }).end();
      return;
    }
    response.writeHead(404).end();
  })
  .listen(8083, "127.0.0.1");
