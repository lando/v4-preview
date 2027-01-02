import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as DownloaderLayer from "@lando/http-client/downloader";
import { RequestPolicy, layerWith as httpLayerWith } from "@lando/http-client/live";
import * as Sources from "@lando/paths/config-sources";
import { ConfigService, Downloader } from "@lando/sdk/services";
import { Context, Effect, Layer } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { layerWith } from "../../src/services/config";
import { httpJsonFetch } from "../../src/services/json-fetch";
import { defaultFetchManifestBytes } from "../../src/update/manifest";

test("async metadata bridges use retained services without acquiring config again", async () => {
  // Given a retained config and HTTP transport, followed by an invalid source edit.
  const root = await mkdtemp(join(tmpdir(), "lando-retained-fetch-"));
  const file = join(root, "config.yml");
  await writeFile(file, "router:\n  httpPort: 8123\n");
  const acquisition = spyOn(Sources, "readGlobalConfigSources");
  const requests: string[] = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request.url);
      return HttpClientResponse.fromWeb(request, new Response("retained"));
    }),
  );
  const http = Layer.succeed(HttpClient.HttpClient, client);
  const runtime = Layer.mergeAll(
    layerWith({ env: {}, sources: { user: true, env: false }, rootOverrides: { userConfRoot: root } }),
    http,
    DownloaderLayer.layer.pipe(Layer.provide(http)),
  );
  try {
    // When both Promise bridges execute after the source becomes invalid.
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const config = yield* ConfigService;
        const downloader = yield* Downloader;
        yield* Effect.promise(() => writeFile(file, "router: [opaque-canary-late\n"));
        const json = yield* Effect.tryPromise({
          try: () => httpJsonFetch("https://retained.test/metadata", {}, client),
          catch: (cause) => cause,
        });
        const manifest = yield* Effect.tryPromise({
          try: () => defaultFetchManifestBytes("https://retained.test/manifest", downloader),
          catch: (cause) => cause,
        });
        return { json, manifest, port: (yield* config.get("router"))?.httpPort };
      }).pipe(Effect.provide(runtime)),
    );
    // Then both use the retained transport and no second snapshot observes the invalid file.
    expect(new TextDecoder().decode(result.json.bytes)).toBe("retained");
    expect(new TextDecoder().decode(result.manifest)).toBe("retained");
    expect(requests).toEqual(["https://retained.test/metadata", "https://retained.test/manifest"]);
    expect(result.port).toBe(8123);
    expect(acquisition).toHaveBeenCalledTimes(1);
  } finally {
    acquisition.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

const metadataUrl = "https://metadata.test/fixture";

test("JSON metadata rejects invalid limits and unsupported strict redirect clients before transfer", async () => {
  let calls = 0;
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      calls += 1;
      return HttpClientResponse.fromWeb(request, new Response());
    }),
  );
  for (const maxBytes of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(httpJsonFetch(metadataUrl, { maxBytes }, client)).rejects.toThrow(
      "nonnegative safe integer",
    );
  }
  await expect(httpJsonFetch(metadataUrl, { redirect: "error" }, client)).rejects.toThrow(
    "no-redirect policy",
  );
  const context = Context.make(RequestPolicy, { redirect: "error" });
  await expect(httpJsonFetch(metadataUrl, { redirect: "follow" }, client, context)).rejects.toThrow(
    "no-redirect policy",
  );
  expect(calls).toBe(0);
});

test("JSON metadata retains legacy status handling and accepts at or below the byte ceiling", async () => {
  const requests: string[] = [];
  const http = httpLayerWith({
    env: {},
    singleHop: true,
    fetch: Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        requests.push(String(input));
        if (String(input).endsWith("/redirect")) {
          return new Response(null, { status: 302, headers: { location: "/fixture" } });
        }
        return new Response("abc", { status: 404 });
      },
      { preconnect: fetch.preconnect },
    ),
  });
  const results = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const results = [];
      for (const options of [{}, { maxBytes: 3, redirect: "error" as const }, { maxBytes: 4 }]) {
        results.push(yield* Effect.promise(() => httpJsonFetch(metadataUrl, options, client)));
      }
      const strictContext = Context.make(RequestPolicy, { redirect: "error" });
      yield* Effect.promise(async () => {
        await expect(
          httpJsonFetch("https://metadata.test/redirect", { redirect: "follow" }, client, strictContext),
        ).rejects.toMatchObject({ reason: { cause: { reason: "policy" } } });
      });
      return results;
    }).pipe(Effect.provide(http)),
  );
  expect(requests).toEqual([metadataUrl, metadataUrl, metadataUrl, "https://metadata.test/redirect"]);
  expect(results).toEqual(
    Array.from({ length: 3 }, () => ({ status: 404, bytes: new TextEncoder().encode("abc") })),
  );
});

test("JSON metadata stops and cancels the body when streamed bytes exceed a false content length", async () => {
  let pulls = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array([1, 2]));
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const client = HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(request, new Response(body, { headers: { "content-length": "1" } })),
    ),
  );
  await expect(httpJsonFetch(metadataUrl, { maxBytes: 3 }, client)).rejects.toThrow(
    "exceeds the 3-byte limit",
  );
  expect(pulls).toBe(2);
  expect(cancelled).toBe(true);
});

test("bounded metadata owns the bytes across reused views and buffer growth", async () => {
  const backing = new Uint8Array(8192);
  let value = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        backing.fill(++value);
        controller.enqueue(backing.subarray(0, 2049));
        if (value === 3) controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const client = HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body))),
  );
  const { bytes } = await httpJsonFetch(metadataUrl, { maxBytes: Number.MAX_SAFE_INTEGER }, client);
  expect(bytes.length).toBe(6147);
  expect([bytes[0], bytes[2049], bytes[4098]]).toEqual([1, 2, 3]);
});
