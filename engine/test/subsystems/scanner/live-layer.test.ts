import { describe, expect, test } from "bun:test";
import { ServiceName } from "@lando/sdk/schema";
import { UrlScanner } from "@lando/sdk/services";
import { Effect } from "effect";
import * as HttpClient from "effect/http/HttpClient";

import * as ProviderUrlScanner from "../../../src/subsystems/scanner/live.ts";
import { appId, asHttpClient, drive, httpStatus, requestSequence } from "./support.ts";

const web = ServiceName.make("web");

describe("ProviderUrlScanner.layer", () => {
  test("builds from an HttpClient alone and probes the URL it is given", async () => {
    // Given only an HTTP client, with no provider registry in context.
    const http = requestSequence([httpStatus(200)]);
    // When the production layer scans a supplied URL.
    const result = await drive(
      Effect.flatMap(UrlScanner, (scanner) =>
        scanner.scan(appId, { urls: [{ service: web, url: "https://web.one.test:38443/" }] }),
      ).pipe(
        Effect.provide(ProviderUrlScanner.layer),
        Effect.provideService(HttpClient.HttpClient, asHttpClient(http)),
      ),
    );
    // Then that URL, and only it, is requested.
    expect(http.requests.map(({ url }) => url)).toEqual(["https://web.one.test:38443/"]);
    expect(result.endpoints).toMatchObject([
      { service: web, url: "https://web.one.test:38443/", verdict: "ready" },
    ]);
  });
});
