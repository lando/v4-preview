import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DownloadRequest } from "@lando/sdk/schema";
import { Effect, Result, type Scope } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { makeDownloaderService } from "../src/downloader-service.ts";
import { RequestPolicy, layerWith } from "../src/live.ts";

const url = "https://download.test/artifact";
const memory = { url, destination: { kind: "memory" } } satisfies DownloadRequest;
const bytes = (value: string) => new TextEncoder().encode(value);

const fakeHttp = (response: () => Response) => {
  const calls: string[] = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      calls.push(request.url);
      return HttpClientResponse.fromWeb(request, response());
    }),
  );
  return { http, calls };
};

const withFile = async (
  check: (request: DownloadRequest, path: string, directory: string) => Promise<void>,
) => {
  const directory = await mkdtemp(join(tmpdir(), "lando-download-limit-"));
  const filename = "artifact";
  try {
    await check(
      { url, destination: { kind: "file", directory, filename } },
      join(directory, filename),
      directory,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(Effect.result(Effect.scoped(effect)));
const expectFailure = <A, E>(result: Result.Result<A, E>, tag: string) => {
  if (Result.isSuccess(result)) throw new Error(`Expected ${tag}, got success`);
  expect(result.failure).toMatchObject({ _tag: tag });
  return result.failure;
};

for (const kind of ["memory", "file"] as const) {
  test(`explicit byte cap cancels the ${kind} stream at the first excess chunk`, async () => {
    await withFile(async (file, path, directory) => {
      await writeFile(path, "existing");
      let pulls = 0;
      let cancels = 0;
      const { http, calls } = fakeHttp(
        () =>
          new Response(
            new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  pulls += 1;
                  controller.enqueue(bytes("ab"));
                  if (pulls === 3) controller.close();
                },
                cancel() {
                  cancels += 1;
                },
              },
              { highWaterMark: 0 },
            ),
          ),
      );
      const downloader = makeDownloaderService(http, undefined, { maxBytes: 3 });

      expectFailure(
        await run(downloader.download(kind === "file" ? file : memory)),
        "DownloadSizeMismatchError",
      );
      expect(calls).toEqual([url]);
      expect(pulls).toBe(2);
      expect(cancels).toBe(1);
      expect(await readFile(path, "utf8")).toBe("existing");
      expect(await readdir(directory)).toEqual(["artifact"]);
    });
  });
}

for (const { maxBytes, body } of [
  { maxBytes: 3, body: "abc" },
  { maxBytes: 0, body: "" },
]) {
  test(`accepts a body at the explicit ${maxBytes}-byte cap`, async () => {
    const { http, calls } = fakeHttp(() => new Response(body));
    const downloader = makeDownloaderService(http, undefined, { maxBytes });

    expect(await run(downloader.download(memory))).toMatchObject({
      _tag: "Success",
      success: { sizeBytes: maxBytes, fromCache: false },
    });
    expect(calls).toEqual([url]);
  });
}

for (const body of ["ab", "abcd", "abcdef"]) {
  test(`rejects a ${body.length}-byte body when exact size is 3 and cap is 5`, async () => {
    const { http, calls } = fakeHttp(() => new Response(body));
    const downloader = makeDownloaderService(http, undefined, { maxBytes: 5 });

    const error = expectFailure(
      await run(downloader.download({ ...memory, expectedSizeBytes: 3 })),
      "DownloadSizeMismatchError",
    );
    expect(error).toMatchObject({ expectedSizeBytes: 3, actualSizeBytes: body.length });
    expect(calls).toEqual([url]);
  });
}

test("invalid caps and incompatible exact sizes are rejected before GET", async () => {
  const { http, calls } = fakeHttp(() => new Response("unexpected"));
  for (const maxBytes of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    const downloader = makeDownloaderService(http, undefined, { maxBytes });
    expectFailure(await run(downloader.download(memory)), "DownloaderUnavailableError");
  }
  const downloader = makeDownloaderService(http, undefined, { maxBytes: 1 });
  expectFailure(
    await run(downloader.download({ ...memory, expectedSizeBytes: 2 })),
    "DownloaderUnavailableError",
  );
  expect(calls).toEqual([]);
});

test("verified cache hits must also satisfy the cap", async () => {
  await withFile(async (file, path, directory) => {
    const cached = "cached";
    await writeFile(path, cached);
    const { http, calls } = fakeHttp(() => new Response("unexpected"));
    const request = {
      ...file,
      expectedSha256: createHash("sha256").update(cached).digest("hex"),
      offline: true,
    };
    const exact = makeDownloaderService(http, undefined, { maxBytes: cached.length });
    const small = makeDownloaderService(http, undefined, { maxBytes: cached.length - 1 });

    expect(await run(exact.download(request))).toMatchObject({
      _tag: "Success",
      success: { fromCache: true, sizeBytes: cached.length },
    });
    expectFailure(await run(small.download(request)), "DownloadOfflineError");
    expect(calls).toEqual([]);
    expect(await readFile(path, "utf8")).toBe(cached);
    expect(await readdir(directory)).toEqual(["artifact"]);
  });
});

test("an unsupported client rejects explicit no-redirect before GET and retains legacy behavior", async () => {
  const { http, calls } = fakeHttp(() => new Response("legacy"));
  const restricted = makeDownloaderService(http, undefined, { redirect: "error" });

  expectFailure(await run(restricted.download(memory)), "DownloaderUnavailableError");
  expect(calls).toEqual([]);
  expect(await run(makeDownloaderService(http).download(memory))).toMatchObject({
    _tag: "Success",
    success: { sizeBytes: 6, fromCache: false },
  });
  expect(calls).toEqual([url]);
});

for (const redirect of ["explicit", "ambient", "unsupported", "legacy"] as const) {
  test(`built-in client honors ${redirect} redirect behavior`, async () => {
    const target = "https://mirror.test/artifact";
    const calls: string[] = [];
    const lookups: string[] = [];
    const fetchImpl = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: BunFetchRequestInit) => {
        expect(init?.redirect).toBe("manual");
        calls.push(String(input));
        if (String(input) === url) return new Response(null, { status: 302, headers: { location: target } });
        return new Response("verified");
      },
      { preconnect: fetch.preconnect },
    );
    const program = Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const downloader = makeDownloaderService(
        http,
        undefined,
        redirect === "explicit" || redirect === "unsupported" ? { redirect: "error" } : undefined,
      );
      return yield* downloader.download(memory);
    });
    const withPolicy =
      redirect === "ambient"
        ? program.pipe(Effect.provideService(RequestPolicy, { redirect: "error" }))
        : program;
    const result = await run(
      withPolicy.pipe(
        Effect.provide(
          layerWith({
            env: {},
            fetch: fetchImpl,
            ...(redirect === "unsupported" || redirect === "legacy" ? {} : { singleHop: true as const }),
            lookup: async (host) => {
              lookups.push(host);
              return ["192.0.2.1"];
            },
          }),
        ),
      ),
    );

    if (redirect === "unsupported") {
      expectFailure(result, "DownloaderUnavailableError");
      expect(calls).toEqual([]);
      expect(lookups).toEqual([]);
    } else if (redirect === "legacy") {
      expect(result).toMatchObject({ _tag: "Success", success: { sizeBytes: 8 } });
      expect(calls).toEqual([url, target]);
      expect(lookups).toContain("mirror.test");
    } else {
      expect(expectFailure(result, "DownloadFetchError")).toMatchObject({ reason: "redirect" });
      expect(calls).toEqual([url]);
      expect(lookups).not.toContain("mirror.test");
    }
  });
}
