import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSourceGitHttp } from "@lando/engine/runtime/source-git-http";
import { BuildSourceStore } from "@lando/engine/services/build-source-store";
import { layer as downloaderLayer } from "@lando/http-client/downloader";
import { layerWith } from "@lando/http-client/live";
import { NetworkTrust } from "@lando/http-client/network-trust";
import type { ResolvedNetworkTrust } from "@lando/sdk/network-trust";
import { ProcessRunner, type ProcessSpawnOptions, StateStore } from "@lando/sdk/services";
import { makeTestProcessRunner, withTestSources } from "@lando/source-acquisition/testing";
import { Effect, Layer } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { retainedSourceTransports } from "../../src/recipes/runtime-sources.ts";
import { baseEngineCompositionInputs, buildSourceStoreLayer } from "../../src/runtime/engine-composition.ts";

const commit = "a".repeat(40);
const proxy = "http://resolved-proxy.test:3128";
const pktLine = (line: string) => (Buffer.byteLength(line) + 4).toString(16).padStart(4, "0") + line;
const advertisedHead = [
  pktLine("# service=git-upload-pack\n"),
  "0000",
  pktLine(`${commit} HEAD\0symref=HEAD:refs/heads/main\n`),
  pktLine(`${commit} refs/heads/main\n`),
  "0000",
].join("");

for (const owner of ["landofile", "recipe"]) {
  for (const mode of ["public", "challenged", "foreign"]) {
    test(`${owner} Git HTTP uses the invocation network policy (${mode})`, async () => {
      const observed: ProcessSpawnOptions[] = [];
      const requests: { readonly url: string; readonly init?: RequestInit }[] = [];
      const runner = {
        ...makeTestProcessRunner(),
        run: (input: ProcessSpawnOptions) => {
          observed.push(input);
          return Effect.succeed({
            exitCode: 0,
            stdout: input.args?.includes("--get-url")
              ? "https://example.test/repo.git"
              : input.args?.includes("--get-urlmatch")
                ? "false"
                : `${commit}\tHEAD`,
            stderr: "",
          });
        },
      };
      const trust: ResolvedNetworkTrust = {
        proxy: { https: proxy, noProxy: [] },
        caPems: [],
        trustHost: true,
      };
      const fetchImpl = Object.assign(
        (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const url = String(input);
          requests.push({ url, ...(init === undefined ? {} : { init }) });
          const response =
            mode === "foreign" && url.startsWith("https://example.test/")
              ? new Response(null, {
                  status: 302,
                  headers: { location: "https://foreign.test/repo.git/info/refs" },
                })
              : mode !== "public"
                ? new Response("Credentials required", { status: 401 })
                : new Response(advertisedHead, {
                    headers: { "content-type": "application/x-git-upload-pack-advertisement" },
                  });
          Object.defineProperty(response, "url", { value: url });
          return Promise.resolve(response);
        },
        { preconnect: () => {} },
      );
      const transports = await Effect.runPromise(
        Effect.gen(function* () {
          if (owner === "recipe") return (yield* retainedSourceTransports()).transports;
          return baseEngineCompositionInputs.landofileSourcePorts(yield* HttpClient.HttpClient, undefined, {
            processRunner: runner,
            requestContext: yield* Effect.context<never>(),
            resolveNetworkTrust: async () => trust,
          }).sources;
        }).pipe(
          Effect.provideService(ProcessRunner, runner),
          Effect.provide(layerWith({ fetch: fetchImpl, systemCaPems: () => [] })),
          Effect.provideService(NetworkTrust, trust),
        ),
      );
      const resolve = transports.git?.resolve;
      if (resolve === undefined) throw new Error("composition must supply git ref resolution");
      const acquisition = resolve({
        url: "https://example.test/repo.git",
      });
      if (mode === "foreign") await expect(acquisition).rejects.toMatchObject({ kind: "auth" });
      else expect(await acquisition).toBe(commit);
      expect(requests.map(({ url }) => url)).toEqual([
        "https://example.test/repo.git/info/refs?service=git-upload-pack",
        ...(mode === "foreign" ? ["https://foreign.test/repo.git/info/refs"] : []),
      ]);
      expect(requests[0]?.init).toMatchObject({ proxy: { url: proxy } });
      const authenticated = observed.find((entry) => entry.args?.includes(`http.proxy=${proxy}`));
      if (mode === "challenged") {
        expect(authenticated?.args).toContain("http.followRedirects=false");
      } else {
        expect(observed).toHaveLength(0);
      }
    });
  }
}

test.each([
  ["EAI_AGAIN", true],
  ["ENOTFOUND", true],
  ["ECONNRESET", true],
  ["EPROTO", false],
])("a bundled Git %s transport failure is temporary: %p", async (code, transient) => {
  const failing = Object.assign(
    () => Promise.reject(Object.assign(new Error(`transport failed: ${code}`), { code })),
    { preconnect: () => {} },
  );
  const runner = { ...makeTestProcessRunner(), run: () => Effect.die("host Git must not run") };
  const transports = await Effect.runPromise(
    retainedSourceTransports().pipe(
      Effect.provideService(ProcessRunner, runner),
      Effect.provide(layerWith({ fetch: failing, env: {}, systemCaPems: () => [] })),
      Effect.provideService(NetworkTrust, { proxy: { noProxy: [] }, caPems: [], trustHost: true }),
    ),
  );
  const resolve = transports.transports.git?.resolve;
  if (resolve === undefined) throw new Error("composition must supply Git discovery");
  const error = await resolve({ url: "https://example.test/repo.git" }).catch((cause: unknown) => cause);
  expect(error).toMatchObject({ kind: "fetch-failed" });
  if (transient) expect(error).toMatchObject({ transient: true });
  else expect(error).not.toHaveProperty("transient");
});

test("HTTPS Git discovery refuses a redirect to plain HTTP before any credential fallback", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lando-git-redirect-"));
  const cert = join(directory, "cert.pem");
  const key = join(directory, "key.pem");
  let cleartextCalls = 0;
  let discoveryCalls = 0;
  let hostCalls = 0;
  const plaintext = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      cleartextCalls += 1;
      return new Response("Credentials required", { status: 401 });
    },
  });
  try {
    const generated = Bun.spawnSync([
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      key,
      "-out",
      cert,
    ]);
    expect(generated.exitCode, generated.stderr.toString()).toBe(0);
    const origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: Bun.file(cert), key: Bun.file(key) },
      fetch: ({ url }) => {
        discoveryCalls += 1;
        const target = new URL(url);
        target.protocol = "http:";
        target.port = String(plaintext.port);
        return new Response(null, { status: 302, headers: { location: target.href } });
      },
    });
    try {
      const runner = {
        ...makeTestProcessRunner(),
        run: () => {
          hostCalls += 1;
          return Effect.die("Git must not run after an HTTPS downgrade");
        },
      };
      const transports = await Effect.runPromise(
        retainedSourceTransports().pipe(
          Effect.provideService(ProcessRunner, runner),
          Effect.provide(layerWith({ env: {}, systemCaPems: () => [] })),
          Effect.provideService(NetworkTrust, {
            proxy: { noProxy: [] },
            caPems: [await Bun.file(cert).text()],
            trustHost: false,
          }),
        ),
      );
      const resolve = transports.transports.git?.resolve;
      if (resolve === undefined) throw new Error("composition must supply Git discovery");
      const error = await resolve({
        url: new URL("repo.git", origin.url).href,
      }).catch((cause: unknown) => cause);
      expect(error).toMatchObject({ kind: "fetch-failed" });
      expect(error).not.toHaveProperty("transient");
      expect(discoveryCalls).toBe(1);
      expect(cleartextCalls).toBe(0);
      expect(hostCalls).toBe(0);
    } finally {
      await origin.stop(true);
    }
  } finally {
    await plaintext.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});

test("cold build source metadata and tarballs use invocation network trust", async () => {
  const packageName = "lando-build-trust-fixture";
  const archive = await new Bun.Archive({
    "package/package.json": '{"name":"lando-build-trust-fixture"}',
  }).bytes();
  const integrity = `sha512-${new Bun.CryptoHasher("sha512").update(archive).digest("base64")}`;
  const tarball = "https://build-artifacts.test/fixture.tgz";
  const requested: Array<{ readonly url: URL; readonly proxy: unknown; readonly tls: unknown }> = [];
  const proxy = "http://proxy-for-this-build.test:3128";
  const fetchImpl = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = new URL(input instanceof Request ? input.url : input);
      requested.push({
        url,
        proxy: init && "proxy" in init ? init.proxy : undefined,
        tls: init && "tls" in init ? init.tls : undefined,
      });
      return Promise.resolve(
        url.href === tarball
          ? new Response(archive)
          : Response.json({
              versions: {
                "1.0.0": { dist: { tarball, integrity } },
              },
            }),
      );
    },
    { preconnect: () => {} },
  );
  const http = layerWith({ fetch: fetchImpl, systemCaPems: () => [] });
  const downloads = downloaderLayer.pipe(Layer.provideMerge(http));
  await withTestSources({}, ({ stateStore }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { session } = yield* BuildSourceStore;
        const leased = yield* session;
        yield* leased.acquireExactNpm({ name: packageName, version: "1.0.0" });
      }).pipe(
        Effect.provideService(NetworkTrust, {
          proxy: { https: proxy, noProxy: [] },
          caPems: ["build-root"],
          trustHost: false,
        }),
        Effect.provide(
          buildSourceStoreLayer.pipe(
            Layer.provide(Layer.merge(downloads, Layer.succeed(StateStore, stateStore))),
          ),
        ),
      ),
    ),
  );
  expect(requested.map(({ url }) => url.pathname)).toEqual([`/${packageName}`, "/fixture.tgz"]);
  for (const request of requested) {
    expect(request.proxy).toMatchObject({ url: proxy });
    expect(request.tls).toMatchObject({ ca: ["build-root"] });
  }
});

test("cancelling Git HTTP closes an unread body before its operation returns", async () => {
  const awaitingBody = Promise.withResolvers<void>();
  const cancel = new AbortController();
  let transportAborted = false;
  let finished = false;
  const fetchImpl = Object.assign(
    (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener(
                "abort",
                () => {
                  transportAborted = true;
                  controller.error(new Error("fixture network closed"));
                },
                { once: true },
              );
            },
          }),
        ),
      ),
    { preconnect: () => {} },
  );
  const client = await Effect.runPromise(
    HttpClient.HttpClient.pipe(Effect.provide(layerWith({ fetch: fetchImpl, systemCaPems: () => [] }))),
  );
  const operation = makeSourceGitHttp(client)(cancel.signal, async (request) => {
    const { body } = await request({ method: "GET", url: "https://fixture.test/info/refs", headers: {} });
    try {
      awaitingBody.resolve();
      await body[Symbol.asyncIterator]().next();
    } finally {
      finished = true;
    }
  });
  await awaitingBody.promise;
  cancel.abort();
  await expect(operation).rejects.toThrow();
  expect(transportAborted).toBe(true);
  expect(finished).toBe(true);
});
