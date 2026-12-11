import { describe, expect, test } from "bun:test";
import { AbsolutePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { makeLandoPluginContext } from "../../src/plugins/context.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";

const run = <A, E>(effect: Effect.Effect<A, E, never>): Promise<A> => Effect.runPromise(effect);

describe("LandoPluginContext", () => {
  test("plugin context supplies pluginId and a host HttpClient that completes requests", async () => {
    const sources = new Map<string, Uint8Array>([
      ["https://plugin-context.test/ping", new TextEncoder().encode("pong")],
    ]);
    const httpClient = HttpClient.make((request, url) =>
      Effect.gen(function* () {
        const body = sources.get(url.href) ?? sources.get(request.url);
        if (body === undefined) {
          return yield* Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, cause: "unserved" }),
            }),
          );
        }
        return HttpClientResponse.fromWeb(
          request,
          new Response(new TextDecoder().decode(body), { status: 200 }),
        );
      }),
    );
    const ctx = makeLandoPluginContext({
      id: "plugin-http",
      stateStore: makeTestStateStore().service,
      pluginStateRoot: AbsolutePath.make("/tmp/lando-plugin-context/plugin-http"),
      httpClient,
    });

    expect(ctx.managedFiles.pluginId).toBe("plugin-http");
    const body = await run(
      Effect.gen(function* () {
        const response = yield* ctx.httpClient.get("https://plugin-context.test/ping");
        return yield* response.text;
      }),
    );
    expect(body).toBe("pong");
  });
});
